// The telltale daemon: one per machine, always on.
//   HTTP on 127.0.0.1:<port>  for browsers: serves t.js, takes comments and
//                             logs, streams live updates (SSE), relays
//                             commands to tabs the human lets the agent drive
//   Unix socket (0600)        for agents: `telltale mcp` shims connect here,
//                             register their project, get pins pushed
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store, UNTRUSTED_NOTICE, newId } from './store.js';
import { Router, isLoopbackOrigin, normalizeOrigin } from './routing.js';
import { Browsers } from './browser.js';
import { listenUnix } from './rpc.js';
import * as P from './paths.js';
import { landingPage } from './landing.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CLIENT_PATH = path.join(HERE, '..', 'client', 't.js');
export const VERSION = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MAX_BODY = 512 * 1024;

const hostOf = (h) => (h ? (h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0].toLowerCase()) : '');
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(Object.assign(new Error('invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

// What a page may see of a pin: no local paths, no other projects' data.
const publicPin = (p) => p && {
  id: p.id, number: p.number, status: p.status, comment: p.comment, url: p.url, page_key: p.page_key, selector: p.selector, tag: p.tag,
  anchor: p.anchor, region: p.region, text: p.text, created_at: p.created_at, claimed_by: p.claimed_by, resolved_by: p.resolved_by, thread: p.thread, session: p.session || null,
};

export async function startDaemon(opts = {}) {
  const home = P.ensureDir(opts.home || P.stateDir());
  const port = opts.port ?? P.port();
  const sock = opts.socket || P.socketPath();
  const secret = opts.secret || P.secret();
  const log = opts.log || ((...a) => console.error('[telltale]', ...a));
  const store = new Store(path.join(home, 'data'), { mirror: opts.mirror !== false });
  const router = new Router({ file: path.join(home, 'projects.json'), cwdForPort: opts.cwdForPort });
  const agents = new Set(); // agent connections
  const tabs = new Map(); // tab id -> { id, origin, url, title, project, control, session, sse }
  const sse = new Set(); // { res, origin, tab }
  const cmds = new Map(); // live-tab command id -> { resolve, reject, timer }
  const waiters = new Map(); // claude session id -> { resolve }
  let baseUrl = '';

  const initScript = (session) => `window.__TELLTALE_CONFIG = ${JSON.stringify({ base: baseUrl, k: secret, session, capture: 'pins' })};\n` + fs.readFileSync(CLIENT_PATH, 'utf8');
  const pageKey = (u) => { try { const x = new URL(u); return normalizeOrigin(x.origin) + x.pathname; } catch { return null; } };
  const browsers = new Browsers({
    initScript,
    pinsFor: (url) => store.list({ status: 'open' }).filter((p) => p.page_key === pageKey(url)),
    onState: () => broadcastAgents(),
  });

  // ------------------------------------------------------------ pushes

  const agentNames = (project) => [...agents].filter((c) => c.meta && (!project || c.meta.project === project)).map((c) => c.meta.agent);
  const toAgents = (pin, event, data) => {
    for (const c of agents) if (c.meta && (!pin.project || c.meta.project === pin.project)) c.push(event, data);
  };
  const toPages = (origin, msg) => {
    const line = `data: ${JSON.stringify(msg)}\n\n`;
    for (const s of sse) if (!origin || s.origin === origin) s.res.write(line);
  };
  const pinChanged = (pin, event, by) => {
    toPages(pin.origin, { type: 'pin', pin: publicPin(pin), event });
    if (by !== 'agent') toAgents(pin, 'pin.updated', { pin, event });
  };
  function broadcastAgents() {
    for (const s of sse) {
      const project = tabs.get(s.tab)?.project || router.route(s.origin);
      s.res.write(`data: ${JSON.stringify({ type: 'agents', agents: [...new Set(agentNames(project))] })}\n\n`);
    }
  }

  // --------------------------------------------------------- HTTP side

  const originOk = (req, url, body) => {
    const o = req.headers.origin;
    if (!o) return true; // not a cross-origin browser request
    if (o === 'null') return false;
    if (isLoopbackOrigin(o)) return true;
    return safeEqual(url.searchParams.get('k') || body?.k || '', secret);
  };
  const cors = (req) => (req.headers.origin && req.headers.origin !== 'null'
    ? { 'access-control-allow-origin': req.headers.origin, vary: 'Origin', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type', 'access-control-allow-private-network': 'true' }
    : {});
  const json = (res, status, obj, req) => {
    const b = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(b), ...(req ? cors(req) : {}) });
    res.end(b);
  };

  async function onHttp(req, res) {
    const url = new URL(req.url, 'http://x');
    if (!LOOPBACK_HOSTS.has(hostOf(req.headers.host))) return json(res, 421, { error: 'unexpected Host header' });
    const route = url.pathname;
    if (req.method === 'OPTIONS') { res.writeHead(204, { ...cors(req), 'access-control-max-age': '600' }); return res.end(); }

    if (req.method === 'GET' && route === '/') {
      const b = landingPage({ base: baseUrl, secret, version: VERSION, projects: [...router.projects.values()], agents: [...agents].filter((c) => c.meta).map((c) => c.meta), pins: store.list({ status: 'open' }).length, sessions: browsers.list() });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' });
      return res.end(b);
    }
    if (req.method === 'GET' && (route === '/t.js' || route === '/telltale.js')) {
      const b = fs.readFileSync(CLIENT_PATH);
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'content-length': b.length, ...cors(req) });
      return res.end(b);
    }
    if (req.method === 'GET' && route === '/health') return json(res, 200, { ok: true, name: 'telltale', version: VERSION, agents: agentNames().length }, req);

    let body = null;
    if (req.method === 'POST') {
      try { body = await readJson(req); } catch (e) { return json(res, e.status || 400, { error: e.message }, req); }
    }
    if (!originOk(req, url, body)) return json(res, 403, { error: 'origin not allowed (non-localhost pages need the install key; use the bookmarklet from ' + baseUrl + ')' }, req);
    const origin = normalizeOrigin(req.headers.origin || body?.origin || '') || null;

    if (req.method === 'POST' && route === '/events') {
      const events = Array.isArray(body?.events) ? body.events : [];
      // Pages in an agent's Playwright session belong to that agent's project.
      const sessionName = events.find((e) => e && e.session)?.session;
      const project = (sessionName && browsers.sessions.get(sessionName)?.project) || router.route(origin || events[0]?.page || '');
      for (const e of events) if (e && e.type === 'pin') e.page_key = pageKey(e.url);
      const out = store.ingest(events, { origin: origin || normalizeOrigin(events[0]?.page || ''), project });
      for (const pin of out.pins) {
        log(`#${pin.number} new comment on ${pin.url} -> ${pin.project ? path.basename(pin.project) : 'inbox'}`);
        toAgents(pin, 'pin.created', { pin });
        toPages(pin.origin, { type: 'pin', pin: publicPin(pin), event: 'created' });
        for (const [sid, w] of waiters) if (!pin.project || w.project === pin.project) { waiters.delete(sid); w.resolve({ pins: [pin] }); }
      }
      const errs = out.events.filter((e) => e.type === 'error' || (e.type === 'network' && e.status >= 500));
      if (errs.length && project) for (const c of agents) if (c.meta?.project === project) c.push('page.errors', { events: errs });
      return json(res, 200, { accepted: out.accepted, rejected: out.rejected, pins: out.pins.map(publicPin) }, req);
    }
    if (req.method === 'GET' && route === '/pins') {
      return json(res, 200, { pins: origin ? store.list({ status: 'all', origin }).map(publicPin) : [] }, req);
    }
    let m;
    if (req.method === 'POST' && (m = /^\/pins\/(p_[a-z0-9]+)\/(reply|resolve|reopen)$/.exec(route))) {
      const pin = store.get(m[1]);
      if (!pin || pin.origin !== origin) return json(res, 404, { error: 'no such pin' }, req);
      const r = m[2] === 'reply' ? store.reply({ id: pin.id, from: 'human', agent: 'You', message: body?.message })
        : m[2] === 'resolve' ? store.resolve({ id: pin.id, agent: 'You', by: 'human' })
        : store.reopen({ id: pin.id });
      if (r.ok) pinChanged(r.pin, m[2], 'human');
      return json(res, r.ok ? 200 : 409, { ok: r.ok, error: r.error, pin: publicPin(r.pin) }, req);
    }
    if (req.method === 'POST' && (m = /^\/tabs\/([A-Za-z0-9_:-]{4,80})$/.exec(route))) {
      const t = tabs.get(m[1]) || { id: m[1] };
      Object.assign(t, { origin, url: String(body?.url || t.url || ''), title: String(body?.title || t.title || '').slice(0, 200), session: body?.session || t.session || null });
      if (typeof body?.control === 'boolean') {
        t.control = body.control;
        log(`tab ${t.id} (${t.url}) ${t.control ? 'lets agents drive' : 'stopped agent control'}`);
      }
      t.project = (t.session && browsers.sessions.get(t.session)?.project) || router.route(origin);
      tabs.set(t.id, t);
      return json(res, 200, { ok: true, control: !!t.control, agents: agentNames(t.project) }, req);
    }
    if (req.method === 'POST' && (m = /^\/cmd\/(c_[a-z0-9]+)$/.exec(route))) {
      const c = cmds.get(m[1]);
      if (!c || c.origin !== origin) return json(res, 404, { error: 'no such command' }, req);
      cmds.delete(m[1]);
      clearTimeout(c.timer);
      body?.ok ? c.resolve(body.result) : c.reject(new Error(body?.error || 'command failed in the page'));
      return json(res, 200, { ok: true }, req);
    }
    if (req.method === 'POST' && (m = /^\/sessions\/([A-Za-z0-9_.-]+)\/(stop|resume)$/.exec(route))) {
      const ok = browsers.stop(m[1], m[2] === 'stop');
      if (ok) log(`session ${m[1]} ${m[2] === 'stop' ? 'stopped' : 'resumed'} by the human`);
      return json(res, ok ? 200 : 404, { ok }, req);
    }
    if (req.method === 'GET' && route === '/live') {
      const tab = url.searchParams.get('tab') || '';
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', ...cors(req) });
      res.write(': telltale\n\n');
      const client = { res, origin, tab };
      sse.add(client);
      const t = tabs.get(tab);
      const project = t?.project || router.route(origin);
      res.write(`data: ${JSON.stringify({ type: 'agents', agents: [...new Set(agentNames(project))] })}\n\n`);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(ping); sse.delete(client); const tt = tabs.get(tab); if (tt && !hasSse(tab)) tt.gone_at = Date.now(); });
      return;
    }
    return json(res, 404, { error: 'not found' }, req);
  }
  const hasSse = (tab) => [...sse].some((s) => s.tab === tab);

  // Send a command to a human's tab that has "let agents drive" switched on.
  function liveCmd(tabId, action, args, agent) {
    const t = tabs.get(tabId);
    if (!t || !hasSse(tabId)) return Promise.reject(new Error(`tab ${tabId} is not connected (is the page open with telltale loaded?)`));
    if (!t.control) return Promise.reject(new Error(`the human has not allowed agent control on tab ${tabId}; ask them to switch on "Let agents drive" in the telltale toolbar, or use a Playwright session (omit "tab")`));
    const id = newId('c');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cmds.delete(id); reject(new Error(`tab ${tabId} did not answer "${action}" within 15 s`)); }, 15000);
      cmds.set(id, { resolve, reject, timer, origin: t.origin });
      for (const s of sse) if (s.tab === tabId) s.res.write(`data: ${JSON.stringify({ type: 'cmd', id, action, args, agent })}\n\n`);
    });
  }

  // -------------------------------------------------------- agent side

  async function onAgent(method, p, conn) {
    const me = conn.meta || {};
    const project = me.project || null;
    switch (method) {
      case 'hello': {
        const root = path.resolve(String(p.root || ''));
        const proj = router.register({ root, name: p.name, origins: p.origins || [] });
        conn.meta = { id: newId('a'), project: root, name: proj.name, agent: p.agent || `agent@${proj.name}`, client: p.client || null, since: new Date().toISOString(), role: p.role || 'mcp' };
        if (conn.meta.role === 'mcp') {
          agents.add(conn);
          conn.once('close', () => { agents.delete(conn); broadcastAgents(); });
          log(`${conn.meta.agent} connected (${root})`);
          broadcastAgents();
        }
        return { project: proj, base: baseUrl, script: `${baseUrl}/t.js`, version: VERSION, open: store.list({ status: 'pending', scope: 'mine', project: root }).length };
      }
      case 'agent.rename':
        if (conn.meta && p.agent) { conn.meta.agent = String(p.agent); broadcastAgents(); }
        return { agent: conn.meta?.agent };
      case 'info':
        return {
          version: VERSION, pid: process.pid, base: baseUrl, socket: sock, home,
          projects: [...router.projects.values()], agents: [...agents].map((c) => c.meta),
          tabs: [...tabs.values()].filter((t) => hasSse(t.id)).map(({ id, url, title, project: pr, control, session }) => ({ id, url, title, project: pr, control: !!control, session })),
          sessions: browsers.list(), open_pins: store.list({ status: 'open' }).length, inbox: store.list({ status: 'pending', scope: 'inbox' }).length,
        };
      case 'pins.list':
        return { notice: UNTRUSTED_NOTICE, pins: store.list({ status: p.status || 'pending', scope: p.scope || 'mine', project, limit: p.limit }) };
      case 'pins.get': {
        const it = store.item(p.id, { context: p.context });
        if (!it) throw new Error('no such pin: ' + p.id);
        return { notice: UNTRUSTED_NOTICE, ...it };
      }
      case 'pins.claim':
      case 'pins.release':
      case 'pins.resolve':
      case 'pins.reply': {
        const agent = p.agent || me.agent;
        const r = method === 'pins.claim' ? store.claim({ id: p.id, agent, leaseSeconds: p.lease_seconds, project })
          : method === 'pins.release' ? store.release({ id: p.id, agent })
          : method === 'pins.resolve' ? store.resolve({ id: p.id, agent, note: p.note })
          : store.reply({ id: p.id, agent, message: p.message });
        if (r.ok) pinChanged(r.pin, method.slice(5), 'agent');
        return r;
      }
      case 'logs.recent': {
        let evs = store.recent({ kinds: p.kinds, level: p.level, since: p.since, tab: p.tab, limit: 1000 });
        if (!p.all) evs = evs.filter((e) => e.project === project);
        return { notice: UNTRUSTED_NOTICE, events: evs.slice(-(p.limit || 50)) };
      }
      case 'tabs.list':
        return {
          tabs: [...tabs.values()].filter((t) => hasSse(t.id) && (p.all || t.project === project || !t.project)).map(({ id, url, title, control, session }) => ({ id, url, title, control: !!control, session })),
          sessions: browsers.list().filter((s) => p.all || s.project === project),
        };
      case 'browser': {
        const agent = me.agent;
        if (p.tab) {
          const result = await liveCmd(p.tab, p.action, p.args || {}, agent);
          return { text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) };
        }
        const name = String(p.session || me.name || 'default').replace(/[^A-Za-z0-9_.-]/g, '-');
        return browsers.act(name, p.action, p.args || {}, { project, agent });
      }
      case 'hook.wait': {
        // One waiter per Claude session: a newer one supersedes the older.
        const sid = String(p.session || conn.meta?.id || newId('s'));
        waiters.get(sid)?.resolve({ superseded: true });
        return new Promise((resolve) => {
          const w = { project: path.resolve(String(p.root || project || '')), resolve: (v) => { clearTimeout(timer); resolve(v); } };
          const timer = setTimeout(() => { if (waiters.get(sid) === w) waiters.delete(sid); resolve({ timeout: true }); }, Math.min(Number(p.timeout_ms) || 3600000, 86400000));
          waiters.set(sid, w);
          conn.once('close', () => { if (waiters.get(sid) === w) waiters.delete(sid); clearTimeout(timer); });
        });
      }
      default:
        throw new Error('unknown method ' + method);
    }
  }

  // ------------------------------------------------------------ start

  const server = http.createServer((req, res) => onHttp(req, res).catch((e) => { log('error:', e.message); if (!res.headersSent) json(res, 500, { error: 'internal error' }); }));
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const actualPort = server.address().port;
  baseUrl = `http://127.0.0.1:${actualPort}`;
  let unix;
  try {
    unix = await listenUnix(sock, onAgent);
  } catch (e) {
    server.close();
    throw e;
  }
  const info = { pid: process.pid, port: actualPort, base: baseUrl, socket: sock, version: VERSION, started_at: new Date().toISOString() };
  const infoPath = path.join(home, 'daemon.json');
  fs.writeFileSync(infoPath, JSON.stringify(info, null, 2), { mode: 0o600 });

  return {
    ...info, store, router, browsers, tabs, secret,
    async close() {
      for (const s of sse) s.res.end();
      for (const c of agents) c.socket.destroy();
      await browsers.closeAll();
      await new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
      unix.destroyAll();
      await new Promise((r) => unix.close(() => r()));
      try { fs.unlinkSync(sock); } catch {}
      try { if (JSON.parse(fs.readFileSync(infoPath, 'utf8')).pid === process.pid) fs.unlinkSync(infoPath); } catch {}
    },
  };
}
