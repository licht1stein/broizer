// The broizer daemon: one per machine, always on. An imperative shell: it
// owns the sockets, the HTTP server, the store and the browsers, and asks the
// pure core (src/core/*) what to do.
//   HTTP on 127.0.0.1:<port>  for browsers: serves t.js, takes comments and
//                             logs, streams live updates (SSE), relays
//                             commands to tabs the human lets the agent drive
//   Unix socket (0600)        for agents: `broizer mcp` shims connect here,
//                             register their project, get pins pushed
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openStore, newId } from './store.js';
import * as Pins from './core/pins.js';
import { routeOrigin, registerProject, normalizeOrigin, isLoopbackOrigin, portOf, pageKey, pickBrowserTarget, resolvePlaywrightSession } from './core/routing.js';
import { UNTRUSTED_NOTICE, KEY_HEADER, hostAllowed, authorize, authorizeView, viewerOrigin, corsHeaders, tabClaimAllowed, uniqueName, safeEqual } from './core/policy.js';
import { PAGE_HEADER, extensionIds, extensionToken, pairExtension, actingOrigin } from './core/policy.js';
import { inputBatch, toCdp } from './core/cast.js';
import { isAlarming } from './core/telemetry.js';
import { cwdForPort, cachedCwdForPort } from './sys/ports.js';
import { installedAgents as defaultInstalledAgents, launchAgent as defaultLaunchAgent, inspectGlobalMcp as defaultInspectMcp, setupGlobalMcp as defaultSetupMcp } from './sys/launch.js';
import { wakeClient as defaultWakeClient } from './sys/wake.js';
import { resolveAgentSummary as defaultResolveSummary } from './sys/sessions.js';
import { agentLabel, launchPrompt, cleanLabel, cleanSummary, sortAgentDetails } from './core/agents.js';
import { pushWakeMessage } from './core/tools.js';
import { Browsers } from './browser/session.js';
import { Views } from './browser/cast.js';
import { browserConfig } from './core/config.js';
import { listenUnix } from './rpc.js';
import * as P from './paths.js';
import { landingPage } from './landing.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CLIENT_PATH = path.join(HERE, '..', 'client', 't.js');
export const VIEW_PATH = path.join(HERE, '..', 'client', 'view.html');
export const VERSION = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version;
const MAX_BODY = 512 * 1024;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function readBody(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > max) { reject(new HttpError(413, 'body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new HttpError(400, 'invalid JSON')); }
    });
    req.on('error', reject);
  });
}

// SSE tickets: EventSource can't send the key header, so a keyed page trades
// it for a ticket bound to its origin, tab and session.
const sign = (secret, s) => crypto.createHmac('sha256', secret).update(s).digest('base64url');
const makeTicket = (secret, o) => { const body = Buffer.from(JSON.stringify(o)).toString('base64url'); return body + '.' + sign(secret, body); };
const readTicket = (secret, t) => {
  const [body, mac] = String(t || '').split('.');
  if (!body || !safeEqual(mac, sign(secret, body))) return null;
  try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
};

export async function startDaemon(opts = {}) {
  const home = P.ensureDir(opts.home || P.stateDir());
  const port = opts.port ?? P.port();
  const sock = opts.socket || P.socketPath();
  const secret = opts.secret || P.secret();
  const now = opts.now || Date.now;
  const iso = () => new Date(now()).toISOString();
  const log = opts.log || ((...a) => console.error('[broizer]', ...a));
  const store = openStore(path.join(home, 'data'), { mirror: opts.mirror !== false, now });

  // ------------------------------------------------------------ state
  const projectsFile = path.join(home, 'projects.json');
  let projects = [];
  try { projects = JSON.parse(fs.readFileSync(projectsFile, 'utf8')); } catch {}
  const cwdFor = cachedCwdForPort(opts.cwdForPort || cwdForPort, { now });
  const getInstalledAgents = opts.installedAgents || defaultInstalledAgents;
  const doLaunchAgent = opts.launchAgent || defaultLaunchAgent;
  const doInspectMcp = opts.inspectMcp || ((a) => defaultInspectMcp({ installed: a }));
  const doSetupMcp = opts.setupMcp || ((a) => defaultSetupMcp({ installed: a }));
  const doWakeClient = opts.wakeClient || defaultWakeClient;
  const doResolveSummary = opts.resolveSummary || defaultResolveSummary;
  const agents = new Set(); // agent connections (role mcp)
  const tabs = new Map(); // tab id -> { id, origin, url, title, project, control, session }
  const sse = new Set(); // { origin, tab, send(msg), end() }: a page's /live stream, or a tab watched through the extension's hub
  const hubs = new Map(); // extension hub id -> { res, clients: Set } (one stream for all the extension's tabs)
  const extIds = opts.extensionIds || extensionIds(process.env.BROIZER_EXTENSION_IDS);
  const cmds = new Map(); // live-tab command id -> { resolve, reject, timer, origin }
  const waiters = new Map(); // hook session id -> { project, resolve }
  const woken = new Map(); // hook session id -> Pins.wakeMark (what it has heard)
  let baseUrl = '';

  const route = (origin) => routeOrigin(projects, origin, origin && isLoopbackOrigin(origin) ? cwdFor(portOf(origin)) : null);
  const sessionProject = (name) => (name && browsers.sessions.get(name)?.project) || null;
  const initScript = (session, token) => `window.__BROIZER_CONFIG = ${JSON.stringify({ base: baseUrl, k: token, session, capture: 'pins' })};\n` + fs.readFileSync(CLIENT_PATH, 'utf8');
  const browsers = new Browsers({
    initScript,
    ownBase: () => baseUrl,
    pinsFor: (url) => store.list({ status: 'open', pageKey: pageKey(url), limit: 1000 }),
    onState: () => { broadcastAgents(); views.syncAll(); },
    allowRunCode: opts.allowRunCode ?? process.env.BROIZER_ALLOW_RUN_CODE === '1',
    launch: opts.launch,
  });
  // broizer view: live picture + input for a session, behind its own token.
  const views = new Views(browsers, { log, cdpFor: opts.cdpFor });

  // ------------------------------------------------- effects (pushes)
  const agentNames = (project) => [...agents].filter((c) => c.meta && (!project || c.meta.project === project)).map((c) => c.meta.agent);
  function refreshSummaries(project = null) {
    const t = now();
    for (const c of agents) {
      const m = c.meta;
      if (!m || (project && m.project !== project)) continue;
      if (!m.pid && !m.sessionId && !m.conversationId) continue;
      if (t - (m.summaryAtMs || 0) < 5000) continue;
      m.summaryAtMs = t;
      try {
        const s = doResolveSummary({ client: m.client || String(m.agent || '').split('@')[0], pid: m.pid, sessionId: m.conversationId || m.sessionId, root: m.project });
        if (!s) continue;
        if (s.conversationId) m.conversationId = s.conversationId;
        if (s.title) m.title = cleanSummary(s.title, 64);
        if (s.preview) m.preview = cleanSummary(s.preview, 80);
        if (s.lastUserInputAt) m.lastUserInputAt = s.lastUserInputAt;
      } catch {}
    }
  }
  const agentDetailsFor = (project, tabId = null) => {
    const pinnedAgent = (tabId && tabs.get(tabId)?.targetAgent) || null;
    refreshSummaries(pinnedAgent ? null : project);
    return sortAgentDetails(
      [...agents]
        .filter((c) => c.meta && (!project || c.meta.project === project || (pinnedAgent && c.meta.agent === pinnedAgent)))
        .map((c) => ({
          agent: c.meta.agent,
          label: c.meta.label || null,
          title: c.meta.title || null,
          preview: c.meta.preview || null,
          branch: c.meta.branch || null,
          subdir: c.meta.subdir || null,
          terminal: c.meta.terminal || null,
          pid: c.meta.pid || null,
          since: c.meta.since || null,
          lastActiveAt: c.meta.lastActiveAt || null,
          lastUserInputAt: c.meta.lastUserInputAt || null,
          lastAction: c.meta.lastAction || null,
          lastTab: c.meta.lastTab || null,
        })),
      { tabId, targetAgent: pinnedAgent }
    );
  };
  const hookMatcher = (client) => {
    const want = client ? agentLabel(typeof client === 'string' ? client : client.name) : null;
    return want ? (target) => agentLabel(String(target || '').split('@')[0]) === want : () => false;
  };
  const toAgents = (project, event, data, targetAgent = null) => {
    const msg = pushWakeMessage(event, data);
    const woke = new Set();
    for (const c of agents) {
      if (!c.meta) continue;
      if (targetAgent) { if (c.meta.agent !== targetAgent) continue; }
      else if (project && c.meta.project !== project) continue;
      c.push(event, data);
      if (!msg) continue;
      const client = agentLabel(c.meta.client?.name || String(c.meta.agent || '').split('@')[0]);
      const key = `${client}\0${c.meta.project}\0${c.meta.sessionId || ''}`;
      if (woke.has(key)) continue;
      woke.add(key);
      Promise.resolve(doWakeClient({ client, root: c.meta.project, sessionId: c.meta.sessionId || null, message: msg })).catch(() => {});
    }
  };
  const toPages = (origin, msg) => {
    for (const s of sse) if (!origin || s.origin === origin) s.send(msg);
  };
  const toTab = (tabId, origin, msg) => {
    for (const s of sse) if (s.tab === tabId && s.origin === origin) s.send(msg);
  };
  const agentsMsg = (tab, origin, projectOverride = undefined) => {
    const project = projectOverride !== undefined ? projectOverride : (tabs.get(tab)?.project || route(origin));
    const details = agentDetailsFor(project, tab);
    return { type: 'agents', agents: [...new Set(details.map((d) => d.agent))], agentDetails: details };
  };
  function broadcastAgents(projectFilter = null) {
    for (const s of sse) {
      if (projectFilter) {
        const p = tabs.get(s.tab)?.project || route(s.origin);
        if (p !== projectFilter) continue;
      }
      s.send(agentsMsg(s.tab, s.origin));
    }
  }
  const lastTouchBroadcast = new Map();
  function touchAgent(conn, action, tabId = null, immediate = false) {
    if (!conn?.meta || conn.meta.role !== 'mcp') return;
    conn.meta.lastActiveAt = iso();
    if (action) conn.meta.lastAction = String(action).slice(0, 60);
    if (tabId) conn.meta.lastTab = tabId;
    const t = now();
    const prev = lastTouchBroadcast.get(conn.meta.id) || 0;
    if (immediate || t - prev >= 1000) {
      lastTouchBroadcast.set(conn.meta.id, t);
      broadcastAgents(conn.meta.project);
    }
  }
  const sseClient = (res, origin, tab) => ({ origin, tab, send: (msg) => res.write(`data: ${JSON.stringify(msg)}\n\n`), end: () => res.end() });
  // What a waiting hook session has not heard yet: new comments and the human's
  // replies/reopens on threads it knows (the answer to the agent's question).
  const unseen = (sid, project, opts) => Pins.wakeItems(store.state, woken.get(sid), project, now(), opts);
  const deliver = (sid, items) => woken.set(sid, Pins.markDelivered(woken.get(sid), store.state, items));
  function wake(project, targetAgent = null) {
    for (const [sid, w] of waiters) {
      if (project && w.project !== project) continue;
      if (targetAgent && w.agent && w.agent !== targetAgent) continue;
      if (targetAgent && !w.agent && (!w.matchTarget || !w.matchTarget(targetAgent))) continue;
      const items = unseen(sid, w.project, { agent: w.agent, matchTarget: w.matchTarget });
      if (!Pins.hasItems(items)) continue;
      waiters.delete(sid);
      deliver(sid, items);
      w.resolve(items);
    }
  }
  const EFFECTS = {
    pages: (e) => toPages(e.origin, e.msg),
    agents: (e) => toAgents(e.project, e.event, e.data, e.targetAgent || null),
    wake: (e) => wake(e.project, e.targetAgent || null),
  };
  const execute = (effects) => { for (const e of effects) EFFECTS[e.kind]?.(e); };

  // --------------------------------------------------------- HTTP side
  const send = (res, status, obj, origin) => {
    const b = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(b), ...corsHeaders(origin) });
    res.end(b);
  };
  const hasSse = (tab) => [...sse].some((s) => s.tab === tab);

  // Each route: [method, pattern, handler(ctx, match)] ; ctx = { req, res, url, body, origin, auth, project }
  // `open` routes skip the origin check (static and status endpoints).
  const ROUTES = [
    ['GET', /^\/$/, ({ res, cors }) => {
      const b = landingPage({ base: baseUrl, secret, version: VERSION, projects, agents: [...agents].filter((c) => c.meta).map((c) => c.meta), pins: store.list({ status: 'open' }).length, sessions: browsers.list(), extension: hubs.size > 0 });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' });
      res.end(b);
    }, { open: true }],
    ['GET', /^\/(?:t|broizer)\.js$/, ({ res, cors }) => {
      const b = fs.readFileSync(CLIENT_PATH);
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'content-length': b.length, ...corsHeaders(cors) });
      res.end(b);
    }, { open: true }],
    ['GET', /^\/health$/, ({ res, cors }) => send(res, 200, { ok: true, name: 'broizer', version: VERSION, agents: agentNames().length }, cors), { open: true }],

    ['POST', /^\/events$/, ({ res, body, origin, auth, project, cors }) => {
      const events = (Array.isArray(body?.events) ? body.events : []).map((e) => (e && typeof e === 'object' ? { ...e, session: auth.session || null } : e));
      const o = origin || normalizeOrigin(events[0]?.page || '');
      const out = store.ingest(events, { origin: o, project: project ?? route(o), pageKey });
      for (const pin of out.pins) log(`#${pin.number} new comment on ${pin.url} -> ${pin.project ? path.basename(pin.project) : 'inbox'}${pin.target_agent ? ` (only ${pin.target_agent})` : ''}${pin.batch ? ` (${pin.batch.index} of ${pin.batch.size} sent together)` : ''}`);
      execute(out.effects);
      const errs = out.events.filter(isAlarming);
      const errTab = errs[0]?.tab ? tabs.get(errs[0].tab) : null;
      if (errs.length && out.events[0]?.project) toAgents(out.events[0].project, 'page.errors', { events: errs }, errTab?.targetAgent || null);
      send(res, 200, { accepted: out.accepted, rejected: out.rejected, pins: out.pins.map(Pins.publicPin) }, cors);
    }],
    ['GET', /^\/pins$/, ({ res, origin, cors }) => send(res, 200, { pins: origin ? store.list({ status: 'all', origin, limit: 1000 }).map(Pins.publicPin) : [] }, cors)],
    ['POST', /^\/pins\/clear$/, ({ res, body, origin, cors }) => {
      if (!origin) return send(res, 400, { error: 'origin is required' }, cors);
      const olderThanMs = body?.older_than != null ? Pins.parseDurationMs(body.older_than) : null;
      if (body?.older_than != null && olderThanMs === null) return send(res, 400, { error: 'invalid older_than duration' }, cors);
      const ids = body?.id ? [String(body.id)] : null;
      const r = store.dispatch({ type: 'prune', status: 'resolved', origin, ids, olderThanMs });
      if (!r.ok) return send(res, 400, { ok: false, error: r.error }, cors);
      execute(r.effects);
      if (r.removed.length) log(`cleared ${r.removed.length} resolved comment(s) on ${origin}`);
      send(res, 200, { ok: true, removed: r.removed.length, ids: r.removed }, cors);
    }],
    ['POST', /^\/pins\/(p_[a-z0-9]+)\/(reply|resolve|reopen)$/, ({ res, body, origin, cors }, [, id, verb]) => {
      const pin = store.get(id);
      if (!pin || pin.origin !== origin) return send(res, 404, { error: 'no such pin' }, cors);
      const cmd = { reply: { type: 'reply', id, from: 'human', agent: 'You', message: body?.message }, resolve: { type: 'resolve', id, agent: 'You', by: 'human' }, reopen: { type: 'reopen', id } }[verb];
      const r = store.dispatch(cmd);
      execute(r.effects);
      send(res, r.ok ? 200 : 409, { ok: r.ok, error: r.error, pin: Pins.publicPin(r.pin) }, cors);
    }],
    ['POST', /^\/tabs\/([A-Za-z0-9_:-]{4,80})$/, ({ res, body, origin, auth, cors }, [, id]) => {
      const prev = tabs.get(id);
      if (!tabClaimAllowed(prev, origin)) return send(res, 409, { error: 'tab id belongs to another origin' }, cors);
      const t = { ...(prev || { id }), origin, url: String(body?.url || prev?.url || ''), title: String(body?.title || prev?.title || '').slice(0, 200), session: auth.session || null };
      if (typeof body?.control === 'boolean' && !t.session && t.control !== body.control) {
        t.control = body.control;
        log(`tab ${t.id} (${t.url}) ${t.control ? 'lets agents drive' : 'stopped agent control'}`);
      }
      if (body && 'target_agent' in body) {
        const nextTarget = !t.session && typeof body.target_agent === 'string' && body.target_agent.trim() ? body.target_agent.trim().slice(0, 120) : null;
        if ((t.targetAgent || null) !== nextTarget) {
          t.targetAgent = nextTarget;
          log(`tab ${t.id} (${t.url}) ${t.targetAgent ? `pinned to ${t.targetAgent}` : 'open to all agents'}`);
        }
      }
      t.project = sessionProject(t.session) || route(origin);
      if (t.session) { t.control = false; t.extension = false; t.targetAgent = null; }
      else t.extension = auth.via === 'extension'; // real input and screenshots when the human lets agents drive
      t.seenAt = now();
      tabs.set(id, t);
      const details = agentDetailsFor(t.project, t.id);
      send(res, 200, { ok: true, control: !!t.control, target_agent: t.targetAgent || null, agents: [...new Set(details.map((d) => d.agent))], agentDetails: details }, cors);
    }],
    // (a screenshot from the extension comes back here: a bigger body than events, for the extension only)
    ['POST', /^\/cmd\/(c_[a-z0-9]+)$/, ({ res, body, origin, cors }, [, id]) => {
      const c = cmds.get(id);
      if (!c || c.origin !== origin) return send(res, 404, { error: 'no such command' }, cors);
      cmds.delete(id);
      clearTimeout(c.timer);
      body?.ok ? c.resolve(body.result) : c.reject(new Error(body?.error || 'command failed in the page'));
      send(res, 200, { ok: true }, cors);
    }, { maxBody: 16 * 1024 * 1024 }],
    ['POST', /^\/sessions\/([A-Za-z0-9_.-]+)\/(stop|resume)$/, ({ res, origin, auth, cors }, [, name, verb]) => {
      // Only the session's own pages carry its token.
      if (auth.session !== name) return send(res, 403, { error: 'only pages of that browser session can stop it' }, cors);
      const ok = browsers.stop(name, verb === 'stop');
      if (ok) log(`session ${name} ${verb === 'stop' ? 'stopped' : 'resumed'} by the human`);
      send(res, ok ? 200 : 404, { ok }, cors);
    }],
    ['POST', /^\/ticket$/, ({ res, body, origin, auth, cors }) => send(res, 200, { ticket: makeTicket(secret, { o: origin, t: String(body?.tab || ''), s: auth.session || null }) }, cors)],
    ['GET', /^\/live$/, ({ req, res, url, origin, auth, cors }) => {
      const tab = url.searchParams.get('tab') || '';
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', ...corsHeaders(cors) });
      res.write(': broizer\n\n');
      const client = sseClient(res, origin, tab);
      sse.add(client);
      const project = tabs.get(tab)?.project || sessionProject(auth.session) || route(origin);
      client.send(agentsMsg(tab, origin, project));
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(ping); sse.delete(client); });
    }, { ticket: true }],

    // The browser extension (extension/). Pairing: an allowed extension id
    // (the browser sets its Origin) gets its token; nothing else does, and
    // there are no CORS headers, so no web page can read the answer.
    ['POST', /^\/ext\/pair$/, ({ req, res }) => {
      const p = pairExtension({ origin: req.headers.origin, allowed: extIds });
      if (!p.ok) return send(res, 403, { error: p.reason });
      log(`browser extension ${p.id} paired`);
      send(res, 200, { token: extensionToken(secret, p.id), version: VERSION, base: baseUrl });
    }, { open: true }],
    // One stream for all the extension's tabs (an MV3 worker would otherwise
    // hold one connection per tab, and Chrome allows 6 per host): every
    // message names its tab. Tabs join with /ext/watch.
    ['GET', /^\/ext\/live$/, ({ req, res }) => {
      const id = newId('h');
      const hub = { res, clients: new Set() };
      hubs.set(id, hub);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify({ type: 'hub', hub: id, version: VERSION })}\n\n`);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(ping); for (const c of hub.clients) sse.delete(c); hubs.delete(id); });
    }, { ext: 'hub' }],
    ['POST', /^\/ext\/watch$/, ({ res, body, origin }) => {
      const hub = hubs.get(String(body?.hub || ''));
      const tab = String(body?.tab || '');
      if (!hub) return send(res, 404, { error: 'no such hub (reconnect /ext/live)' });
      if (!/^[A-Za-z0-9_:-]{4,80}$/.test(tab) || !tabClaimAllowed(tabs.get(tab), origin)) return send(res, 409, { error: 'tab id belongs to another origin' });
      for (const c of hub.clients) if (c.tab === tab) { hub.clients.delete(c); sse.delete(c); }
      if (body?.on === false) return send(res, 200, { ok: true });
      const c = { origin, tab, send: (msg) => hub.res.write(`data: ${JSON.stringify({ tab, msg })}\n\n`) };
      hub.clients.add(c);
      sse.add(c);
      c.send(agentsMsg(tab, origin));
      send(res, 200, { ok: true });
    }],
    // What the toolbar shows for a page: does the daemon route it to a project,
    // who listens, what projects are known, and which agent CLIs are installed.
    ['GET', /^\/ext\/site$/, ({ res, origin }) => {
      const root = origin ? route(origin) : null;
      const known = projects
        .filter((p) => p && p.root)
        .map((p) => ({ name: p.name || path.basename(p.root), root: p.root }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.root.localeCompare(b.root));
      const installed = getInstalledAgents();
      const availableAgents = installed.map(({ id, label }) => ({ id, label }));
      let unconfiguredAgents = [];
      try {
        const mcp = doInspectMcp(installed);
        const seen = new Set();
        for (const g of (mcp?.plan || [])) {
          if (g.skipped || !g.changed || seen.has(g.agent)) continue;
          seen.add(g.agent);
          const meta = installed.find((a) => a.id === g.agent);
          unconfiguredAgents.push({ id: g.agent, label: meta ? meta.label : g.label });
        }
      } catch {}
      send(res, 200, {
        origin: origin || null,
        project: root ? projects.find((p) => p.root === root)?.name || path.basename(root) : null,
        projectRoot: root || null,
        projects: known,
        availableAgents,
        unconfiguredAgents,
        agents: origin ? [...new Set(agentNames(root))] : [],
        open: origin ? store.list({ status: 'open', origin, limit: 1000 }).length : 0,
        version: VERSION,
        base: baseUrl,
      });
    }, { ext: 'hub' }],
    // One-click MCP install from the extension popup: register broizer in the
    // global MCP config of every detected coding agent. Extension-only.
    ['POST', /^\/ext\/setup-mcp$/, ({ res }) => {
      const r = doSetupMcp(getInstalledAgents());
      if (!r?.ok) return send(res, r?.status || 500, { ok: false, error: r?.error || 'could not configure MCP' });
      const names = (r.configured || []).map((x) => x.label);
      if (names.length) log(`configured broizer MCP for ${names.join(', ')}`);
      send(res, 200, {
        ok: true,
        configured: (r.configured || []).map(({ id, label }) => ({ id, label })),
        already: (r.already || []).map(({ id, label }) => ({ id, label })),
        skipped: (r.skipped || []).map(({ id, label, reason }) => ({ id, label, reason })),
      });
    }, { ext: 'hub' }],
    // Start an installed, allowlisted agent CLI in a new terminal window for a
    // registered project, with an initial prompt summarizing broizer + open tasks.
    // Extension-only; never reachable from web pages.
    ['POST', /^\/ext\/launch$/, ({ res, body, origin }) => {
      const targetRoot = body?.project ? String(body.project) : (origin ? route(origin) : null);
      const proj = targetRoot ? projects.find((p) => p && p.root === targetRoot) : null;
      const openPins = proj ? store.list({ status: 'open', scope: 'mine', project: proj.root, limit: 20 }) : [];
      const openTabs = proj ? [...tabs.values()].filter((t) => hasSse(t.id) && !t.session && t.project === proj.root) : [];
      const prompt = proj ? launchPrompt({ project: proj.name || path.basename(proj.root), origin, pins: openPins, tabs: openTabs }) : '';
      const r = doLaunchAgent({ agentId: body?.agent, projectRoot: targetRoot, projects, installed: getInstalledAgents(), prompt });
      if (!r.ok) return send(res, r.status || 400, { ok: false, error: r.error });
      log(`launched ${r.label} in ${r.project} (${r.terminal})${openPins.length ? ` with ${openPins.length} open comment(s)` : ''}`);
      send(res, 200, r);
    }, { ext: 'hub' }],

    // broizer view. The page is static and holds no secret: the view token
    // comes in the URL fragment (never sent to a server, never in a log) and
    // goes out in the key header. These routes take nothing but that token.
    ['GET', /^\/view$/, ({ res }) => {
      const b = fs.readFileSync(VIEW_PATH);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': b.length, 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
      res.end(b);
    }, { open: true }],
    ['POST', /^\/view\/ticket$/, ({ res, view }) => send(res, 200, { session: view.session, ticket: makeTicket(secret, { k: 'view', s: view.session, h: views.tokenHash(view.session), x: now() + 60000 }) }), { view: true }],
    ['GET', /^\/view\/live$/, ({ req, res, view }) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      const detach = views.watch(view.session, res);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(ping); detach(); });
    }, { view: 'ticket' }],
    ['POST', /^\/view\/input$/, async ({ res, body, view }) => {
      let events;
      try { events = inputBatch(body); events.forEach((e) => toCdp(e)); } catch (e) { return send(res, 400, { error: e.message }); }
      try { send(res, 200, await views.input(view.session, events, { viewerMac: !!body?.mac })); } catch (e) { send(res, 409, { error: String(e.message || e).split('\n')[0] }); }
    }, { view: true }],
  ];

  // Who may use a /view route: the view token in the header (ticket for the
  // event stream, which EventSource opens without headers).
  function viewAuth(req, url, flags, body) {
    if (flags.view !== 'ticket') return authorizeView({ origin: req.headers.origin, host: req.headers.host, key: req.headers[KEY_HEADER], tokens: views.tokens(), wanted: body?.session ? String(body.session) : undefined });
    if (!viewerOrigin(req.headers.origin, req.headers.host)) return { ok: false, reason: 'the viewer only works from its own page' };
    const t = readTicket(secret, url.searchParams.get('ticket'));
    if (!t || t.k !== 'view' || !(t.x > now())) return { ok: false, reason: 'bad or expired ticket' };
    const h = views.tokenHash(t.s);
    if (!h || !safeEqual(h, t.h)) return { ok: false, reason: `session ${t.s} is not open any more` };
    return { ok: true, session: t.s };
  }

  async function onHttp(req, res) {
    const url = new URL(req.url, 'http://x');
    const rawOrigin = req.headers.origin;
    if (!hostAllowed(req.headers.host)) return send(res, 421, { error: 'unexpected Host header' });
    if (req.method === 'OPTIONS') { res.writeHead(204, { ...corsHeaders(rawOrigin), 'access-control-max-age': '600' }); return res.end(); }
    let m = null;
    const hit = ROUTES.find(([method, re]) => method === req.method && (m = re.exec(url.pathname)));
    if (!hit) return send(res, 404, { error: 'not found' }, rawOrigin);
    const [, , handler, flags = {}] = hit;
    if (flags.open) return handler({ req, res, url, cors: rawOrigin }, m);
    // A bigger body only from the extension (screenshots), checked before it is read.
    const big = flags.maxBody && extIds.some((id) => safeEqual(req.headers[KEY_HEADER], extensionToken(secret, id)));
    const body = req.method === 'POST' ? await readBody(req, big ? flags.maxBody : MAX_BODY) : null;
    if (flags.view) {
      const v = viewAuth(req, url, flags, body);
      if (!v.ok) return send(res, 403, { error: v.reason });
      return handler({ req, res, url, body, view: v }, m);
    }
    let key = req.headers[KEY_HEADER] || '';
    let auth = authorize({ origin: rawOrigin, key, secret, sessions: browsers.tokens(), extensions: extIds });
    if (flags.ticket && url.searchParams.get('ticket')) {
      const t = readTicket(secret, url.searchParams.get('ticket'));
      auth = t && t.o === normalizeOrigin(rawOrigin || '') && t.t === url.searchParams.get('tab') ? { ok: true, via: 'ticket', session: t.s } : { ok: false, reason: 'bad ticket' };
    }
    if (!auth.ok) return send(res, 403, { error: `origin not allowed (${auth.reason}; use the bookmarklet from ${baseUrl})` }, rawOrigin);
    if (flags.ext && auth.via !== 'extension') return send(res, 403, { error: 'only the broizer browser extension may use this' }, rawOrigin);
    const origin = actingOrigin({ auth, origin: rawOrigin, page: req.headers[PAGE_HEADER], bodyOrigin: body?.origin });
    if (auth.via === 'extension' && !origin && flags.ext !== 'hub') return send(res, 400, { error: `the extension must name the page (${PAGE_HEADER})` });
    return handler({ req, res, url, body, origin, cors: rawOrigin, auth, project: auth.session ? sessionProject(auth.session) : undefined }, m);
  }

  // Send a command to a human's tab that has "let agents drive" switched on.
  function liveCmd(tabId, action, args, agent) {
    const t = tabs.get(tabId);
    if (!t || !hasSse(tabId)) return Promise.reject(new Error(`tab ${tabId} is not connected (is the page open with broizer loaded?)`));
    if (t.session) return Promise.reject(new Error(`tab ${tabId} belongs to Playwright session "${t.session}" — pass session: "${t.session}" instead of tab`));
    if (t.targetAgent && agent && t.targetAgent !== agent) return Promise.reject(new Error(`tab ${tabId} is pinned to ${t.targetAgent} by the human (not ${agent})`));
    if (!t.control) return Promise.reject(new Error(`the human has not allowed agent control on tab ${tabId}; ask them to switch on "Let agents drive" in the broizer toolbar or extension popup (do not open a separate Playwright browser unless they ask)`));
    const id = newId('c');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cmds.delete(id); reject(new Error(`tab ${tabId} did not answer "${action}" within 15 s`)); }, 15000);
      cmds.set(id, { resolve, reject, timer, origin: t.origin });
      // Only to streams of the tab's own origin: a stream that names another origin's tab id gets nothing.
      for (const s of sse) if (s.tab === tabId && s.origin === t.origin) s.send({ type: 'cmd', id, action, args, agent });
    });
  }

  // -------------------------------------------------------- agent side
  const pinCommand = { 'pins.claim': 'claim', 'pins.release': 'release', 'pins.resolve': 'resolve', 'pins.reply': 'reply' };
  const METHODS = {
    hello(p, conn) {
      const root = path.resolve(String(p.root || ''));
      const cfg = p.config || {};
      projects = registerProject(projects, { root, name: p.name, origins: p.origins || cfg.origins || [], strictOrigins: !!(p.strictOrigins ?? cfg.strictOrigins) }, iso());
      try { fs.writeFileSync(projectsFile, JSON.stringify(projects, null, 2)); } catch {}
      const proj = projects.find((x) => x.root === root);
      // Comments left on this project's origins before it was known sit in the inbox.
      const adopted = store.dispatch({ type: 'adopt', project: root, origins: proj.origins });
      if (adopted.events.length) { log(`${proj.name}: adopted ${adopted.events.length} comment(s) from the inbox`); execute(adopted.effects); }
      const role = p.role || 'mcp';
      const wanted = p.agent || `agent@${proj.name}`;
      conn.meta = {
        id: newId('a'), project: root, name: proj.name,
        agent: role === 'mcp' ? uniqueName(agentNames(), wanted) : wanted,
        client: p.client || null, sessionId: p.sessionId ? String(p.sessionId) : null,
        conversationId: p.sessionId ? String(p.sessionId) : null,
        label: cleanLabel(p.label),
        title: cleanSummary(p.title, 64),
        preview: cleanSummary(p.preview, 80),
        lastUserInputAt: typeof p.lastUserInputAt === 'string' && p.lastUserInputAt ? p.lastUserInputAt : null,
        branch: typeof p.branch === 'string' && p.branch.trim() ? p.branch.trim().slice(0, 60) : null,
        subdir: typeof p.subdir === 'string' && p.subdir.trim() ? p.subdir.trim().slice(0, 60) : null,
        terminal: typeof p.terminal === 'string' && p.terminal.trim() ? p.terminal.trim().slice(0, 60) : null,
        pid: Number.isInteger(p.pid) ? p.pid : null,
        since: iso(), connectedAtMs: now(), summaryAtMs: p.title ? now() : 0,
        lastActiveAt: null, lastAction: null, lastTab: null, role,
      };
      conn.browser = browserConfig(p.browser ?? cfg.browser);   // the project's browser provider (.broizer.json)
      if (role === 'mcp') {
        agents.add(conn);
        conn.once('close', () => { agents.delete(conn); lastTouchBroadcast.delete(conn.meta.id); broadcastAgents(conn.meta.project); });
        log(`${conn.meta.agent}${conn.meta.label ? ` (${conn.meta.label})` : ''} connected (${root})`);
        broadcastAgents(conn.meta.project);
      }
      return { project: proj, agent: conn.meta.agent, base: baseUrl, script: `${baseUrl}/t.js`, version: VERSION, open: store.list({ status: 'pending', scope: 'mine', project: root }).length };
    },
    'agent.rename'(p, conn) {
      if (conn.meta && p.agent) {
        conn.meta.agent = uniqueName(agentNames().filter((n) => n !== conn.meta.agent), String(p.agent));
      }
      if (conn.meta && 'label' in p) {
        conn.meta.label = cleanLabel(p.label);
      }
      if (conn.meta) broadcastAgents(conn.meta.project);
      return { agent: conn.meta?.agent, label: conn.meta?.label || null };
    },
    info: () => {
      refreshSummaries();
      return {
        version: VERSION, pid: process.pid, base: baseUrl, socket: sock, home,
        projects, agents: [...agents].map((c) => c.meta),
        tabs: [...tabs.values()].filter((t) => hasSse(t.id) && !t.session).map(({ id, url, title, project, control, session, targetAgent }) => ({ id, url, title, project, control: !!control, session, ...(targetAgent ? { target_agent: targetAgent } : {}) })),
        sessions: browsers.list(), open_pins: store.list({ status: 'open', limit: 1000 }).length, resolved_pins: store.list({ status: 'resolved', limit: 1000 }).length, inbox: store.list({ status: 'pending', scope: 'inbox', limit: 1000 }).length,
      };
    },
    'pins.list': (p, conn) => {
      const role = conn.meta?.role;
      const agent = role === 'mcp' ? conn.meta.agent : null;
      const matchTarget = role === 'hook' ? hookMatcher(conn.meta?.client) : null;
      if (!p.silent && conn.meta && now() - (conn.meta.connectedAtMs || 0) >= 3000) touchAgent(conn, 'checked comments');
      return { notice: UNTRUSTED_NOTICE, pins: store.list({ status: p.status || 'pending', scope: p.scope || 'mine', project: conn.meta?.project || null, agent, matchTarget, limit: p.limit }) };
    },
    'pins.prune'(p, conn) {
      const cmd = {
        type: 'prune',
        status: p.status || 'resolved',
        scope: p.scope || (p.project ? 'project' : 'all'),
        project: p.project ?? (p.scope === 'project' ? conn.meta?.project || null : null),
        origin: p.origin || null,
        ids: Array.isArray(p.ids) ? p.ids : null,
        olderThanMs: typeof p.olderThanMs === 'number' ? p.olderThanMs : null,
      };
      if (p.dry) {
        const d = Pins.decide(store.state, cmd, { now: now() });
        if (d.error) return { ok: false, error: d.error, removed: 0, ids: [] };
        return { ok: true, removed: (d.removed || []).length, ids: d.removed || [], dry: true };
      }
      const r = store.dispatch(cmd);
      if (!r.ok) return { ok: false, error: r.error, removed: 0, ids: [] };
      execute(r.effects);
      if (r.removed.length) log(`cleaned ${r.removed.length} comment(s)`);
      return { ok: true, removed: r.removed.length, ids: r.removed };
    },
    'pins.get'(p, conn) {
      const it = store.item(p.id, { context: p.context });
      if (!it) throw new Error('no such pin: ' + p.id);
      touchAgent(conn, `read #${it.pin.number}`);
      return { notice: UNTRUSTED_NOTICE, ...it };
    },
    'logs.recent': (p, conn) => {
      touchAgent(conn, 'read logs', p.tab || null);
      return { notice: UNTRUSTED_NOTICE, events: store.recent({ kinds: p.kinds, level: p.level, since: p.since, tab: p.tab, project: p.all ? undefined : conn.meta?.project || null, limit: p.limit || 50 }) };
    },
    'tabs.list': (p, conn) => {
      const project = conn.meta?.project || null;
      const myId = conn.meta?.id || null;
      const myAgent = conn.meta?.role === 'mcp' ? conn.meta.agent : null;
      let changedMeta = false;
      if (myAgent && typeof p.label === 'string') {
        const nextLabel = cleanLabel(p.label);
        if ((conn.meta.label || null) !== nextLabel) {
          conn.meta.label = nextLabel;
          changedMeta = true;
        }
      }
      let claimedTab = null;
      if (myAgent && p.claim_tab) {
        const want = String(p.claim_tab).trim();
        let target = null;
        if (want === 'current' || want === 'auto' || p.claim_tab === true) {
          const candidates = [...tabs.values()].filter((t) => hasSse(t.id) && !t.session && (t.project === project || !t.project));
          if (candidates.length === 1) target = candidates[0];
          else if (!candidates.length) throw new Error('no connected browser tab found for this project');
          else throw new Error(`several tabs are open (${candidates.map((x) => x.id).join(', ')}); pass the specific tab id in claim_tab`);
        } else {
          target = tabs.get(want);
          if (!target || !hasSse(target.id)) throw new Error(`tab ${want} is not connected`);
          if (target.session) throw new Error(`tab ${want} belongs to Playwright session "${target.session}" and cannot be bound`);
        }
        target.targetAgent = myAgent;
        claimedTab = target.id;
        changedMeta = true;
        log(`tab ${target.id} (${target.url}) paired with ${myAgent}${conn.meta.label ? ` (${conn.meta.label})` : ''}`);
        toTab(target.id, target.origin, { type: 'target', target_agent: myAgent, label: conn.meta.label || null });
        if (target.project && target.project !== project) toTab(target.id, target.origin, agentsMsg(target.id, target.origin));
      }
      if (myAgent && p.release_tab) {
        const target = tabs.get(String(p.release_tab).trim());
        if (target && hasSse(target.id) && (!target.targetAgent || target.targetAgent === myAgent)) {
          target.targetAgent = null;
          changedMeta = true;
          log(`tab ${target.id} (${target.url}) unbound by ${myAgent}`);
          toTab(target.id, target.origin, { type: 'target', target_agent: null });
        }
      }
      touchAgent(conn, claimedTab ? 'paired tab' : 'checked tabs', claimedTab, changedMeta);
      return {
        ...(myAgent ? { your_agent: myAgent } : {}),
        ...(conn.meta?.label ? { label: conn.meta.label } : {}),
        ...(claimedTab ? { claimed_tab: claimedTab } : {}),
        // Human / extension tabs only; Playwright sessions have their own list below.
        tabs: [...tabs.values()]
          .filter((t) => hasSse(t.id) && !t.session && (p.all || (myAgent && t.targetAgent === myAgent) || ((t.project === project || !t.project) && (!t.targetAgent || !myAgent))))
          .map(({ id, url, title, control, extension, targetAgent }) => ({ id, url, title, control: !!control, ...(extension ? { extension: true } : {}), ...(targetAgent ? { target_agent: targetAgent } : {}) })),
        // A provider's live view link carries its token: agents learn that one
        // exists, the human reads the link from `broizer status` (design 7.2).
        sessions: browsers.list().filter((s) => p.all || s.project === project).map((s) => ({
          ...(s.live_view ? { ...s, live_view: 'shown to the human by `broizer status`' } : s),
          ...(myId ? { yours: browsers.sessions.get(s.name)?.ownerId === myId } : {}),
        })),
      };
    },
    async browser(p, conn) {
      const me = conn.meta || {};
      const liveAgentIds = new Set([...agents].map((c) => c.meta?.id).filter(Boolean));
      const sessList = [...browsers.sessions.values()].map((s) => ({ name: s.name, ownerId: s.ownerId || null }));
      const { name, hasOwnSession } = resolvePlaywrightSession({
        explicit: p.session,
        defaultName: me.name || 'default',
        ownerId: me.id || null,
        sessions: sessList,
        liveAgentIds,
      });
      const openTabs = [...tabs.values()].filter((t) => hasSse(t.id));
      const picked = pickBrowserTarget({
        tab: p.tab,
        session: p.session,
        provider: p.args?.provider,
        headless: p.args?.headless,
        action: p.action,
        url: p.args?.url,
        project: me.project || null,
        agent: me.agent || null,
        openTabs,
        hasSession: hasOwnSession,
      });
      if (picked.kind === 'need_control') {
        throw new Error(`the human already has this project open via the broizer extension (tab ${picked.tab.id}: ${picked.tab.url || picked.tab.origin}) with "Let agents drive" off; ask them to switch on "Let agents drive this tab" in the extension popup or toolbar instead of spawning Playwright (or pass session: "playwright" if a separate browser is explicitly wanted)`);
      }
      if (picked.kind === 'tab') {
        touchAgent(conn, p.action || 'drove tab', picked.tab);
        const result = await liveCmd(picked.tab, p.action, p.args || {}, me.agent);
        if (result?.image) return { text: String(result.text || ''), image: String(result.image) }; // a screenshot (extension)
        return { text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) };
      }
      touchAgent(conn, p.action || 'browser');
      return browsers.act(name, p.action, p.args || {}, { project: me.project || null, agent: me.agent, ownerId: me.id || null, browser: conn.browser });
    },
    // `broizer view`: the human's CLI asks for a session's viewer URL. Not a
    // tool, and refused on agent and hook connections: a view token lets its
    // holder watch and type into the session, so it goes to the human only.
    'view.open'(p, conn) {
      if (conn.meta && conn.meta.role !== 'cli') throw new Error('viewer URLs are for the human: run `broizer view` in a terminal');
      const sessions = browsers.list().map(({ name, project, paused, crashed, agent, tabs: t }) => ({ name, project, paused, crashed, agent, url: t.find((x) => x.current)?.url || '' }));
      const name = p.session ? String(p.session) : sessions.length === 1 ? sessions[0].name : null;
      const token = name && views.token(name);
      if (!token) return { sessions, error: p.session ? `no open browser session named ${p.session}` : sessions.length ? 'several sessions are open; pick one with --session' : 'no browser session is open (an agent opens one with its first browser goto)' };
      return { session: name, url: `${baseUrl}/view#s=${encodeURIComponent(name)}&t=${token}`, sessions };
    },
    'hook.wait'(p, conn) {
      // One waiter per hook session id; a newer one supersedes the older.
      const sid = String(p.session || conn.meta?.id || newId('s'));
      const project = path.resolve(String(p.root || conn.meta?.project || ''));
      const waitAgent = conn.meta?.role === 'mcp' ? conn.meta.agent : null;
      const matchTarget = waitAgent ? null : hookMatcher(p.client || conn.meta?.client);
      if (!woken.has(sid)) woken.set(sid, Pins.wakeMark(store.state));
      waiters.get(sid)?.resolve({ superseded: true });
      waiters.delete(sid);
      // Comments that arrived while this session was busy wake it at once.
      const missed = unseen(sid, project, { agent: waitAgent, matchTarget });
      if (Pins.hasItems(missed)) { deliver(sid, missed); return missed; }
      return new Promise((resolve) => {
        const timer = setTimeout(() => { if (waiters.get(sid) === w) waiters.delete(sid); resolve({ timeout: true }); }, Math.min(Number(p.timeout_ms) || 3600000, 86400000));
        const w = { project, agent: waitAgent, matchTarget, resolve: (v) => { clearTimeout(timer); resolve(v); } };
        waiters.set(sid, w);
        conn.once('close', () => { if (waiters.get(sid) === w) waiters.delete(sid); clearTimeout(timer); });
      });
    },
  };
  for (const [method, type] of Object.entries(pinCommand)) {
    METHODS[method] = (p, conn) => {
      const me = conn.meta || {};
      const r = store.dispatch({ type, id: p.id, agent: p.agent || me.agent, leaseSeconds: p.lease_seconds, project: me.project || null, note: p.note, message: p.message });
      if (r.ok && r.pin) touchAgent(conn, `${type} #${r.pin.number}`);
      execute(r.effects);
      return { ok: r.ok, error: r.error, pin: r.pin };
    };
  }
  const onAgent = async (method, p, conn) => {
    const fn = METHODS[method];
    if (!fn) throw new Error('unknown method ' + method);
    return fn(p, conn);
  };

  // ------------------------------------------------------------ start
  const server = http.createServer((req, res) => onHttp(req, res).catch((e) => {
    if (!(e instanceof HttpError)) log('error:', e.message);
    if (!res.headersSent) send(res, e.status || 500, { error: e instanceof HttpError ? e.message : 'internal error' }, req.headers.origin);
  }));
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
  const info = { pid: process.pid, port: actualPort, base: baseUrl, socket: sock, version: VERSION, started_at: iso() };
  const infoPath = path.join(home, 'daemon.json');
  fs.writeFileSync(infoPath, JSON.stringify(info, null, 2), { mode: 0o600 });

  // Automatic retention cleanup for old resolved comments (default 14 days; 0 disables).
  const rawRetention = opts.retentionDays ?? (process.env.BROIZER_RETENTION_DAYS !== undefined && process.env.BROIZER_RETENTION_DAYS !== '' ? Number(process.env.BROIZER_RETENTION_DAYS) : Pins.RETENTION_DEFAULT_DAYS);
  const retentionDays = Number.isFinite(rawRetention) && rawRetention > 0 ? rawRetention : 0;
  const runAutoPrune = () => {
    if (!retentionDays) return;
    const r = store.dispatch({ type: 'prune', status: 'resolved', olderThanMs: retentionDays * 86_400_000 });
    if (r.ok && r.removed.length) {
      execute(r.effects);
      log(`auto-cleaned ${r.removed.length} resolved comment(s) older than ${retentionDays}d`);
    }
  };
  runAutoPrune();
  const pruneTimer = retentionDays ? setInterval(runAutoPrune, 3_600_000) : null;
  pruneTimer?.unref?.();

  return {
    ...info, store, browsers, views, tabs, secret,
    get projects() { return projects; },
    route,
    async close() {
      if (pruneTimer) clearInterval(pruneTimer);
      for (const s of sse) s.end?.();
      for (const h of hubs.values()) h.res.end();
      for (const c of agents) c.socket.destroy();
      views.closeAll();
      await browsers.closeAll();
      await new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
      unix.destroyAll();
      await new Promise((r) => unix.close(() => r()));
      try { fs.unlinkSync(sock); } catch {}
      try { if (JSON.parse(fs.readFileSync(infoPath, 'utf8')).pid === process.pid) fs.unlinkSync(infoPath); } catch {}
    },
  };
}
