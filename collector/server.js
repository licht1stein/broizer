// The telltale collector: one small HTTP server that
//   - serves the browser client        GET  <prefix>/telltale.js
//   - receives browser events          POST <prefix>            (also <prefix>/events)
//   - lets the page show pin replies   GET  <prefix>/pins?ids=a,b
//   - exposes MCP (streamable HTTP)         <prefix>/mcp
//   - exposes a plain HTTP agent API   <prefix>/api/...
//   - optionally reverse-proxies an app and injects the client into HTML.

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Store, UNTRUSTED_NOTICE } from './store.js';
import { createMcpServer } from './mcp.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CLIENT_PATH = path.join(HERE, '..', 'client', 'telltale.js');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const MAX_BODY = 512 * 1024;

const hostnameOf = (hostHeader) => {
  if (!hostHeader) return '';
  if (hostHeader.startsWith('[')) return hostHeader.slice(0, hostHeader.indexOf(']') + 1);
  return hostHeader.split(':')[0].toLowerCase();
};

export function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Insert `tag` as early as possible in an HTML document: right after <head>,
// else after <html>, else after the doctype, else at the very start.
export function injectHtml(html, tag) {
  if (html.includes('data-telltale') || /\/__telltale\/telltale\.js/.test(html.slice(0, 20000))) return html;
  for (const re of [/<head(?:\s[^>]*)?>/i, /<html(?:\s[^>]*)?>/i, /<!doctype[^>]*>/i]) {
    const m = re.exec(html);
    if (m) return html.slice(0, m.index + m[0].length) + tag + html.slice(m.index + m[0].length);
  }
  return tag + html;
}

export function scriptTag({ prefix = '/__telltale', token, attrs = {} } = {}) {
  const a = { 'data-telltale': '', 'data-endpoint': prefix, ...attrs };
  if (token) a['data-token'] = token;
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const attrStr = Object.entries(a).map(([k, v]) => (v === '' ? ` ${k}` : ` ${k}="${esc(v)}"`)).join('');
  return `<script src="${esc(prefix)}/telltale.js"${attrStr}></script>`;
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body), ...extra });
  res.end(body);
}

function decompress(buf, encoding) {
  const e = String(encoding || '').toLowerCase().trim();
  if (!e || e === 'identity') return buf;
  if (e === 'gzip' || e === 'x-gzip') return zlib.gunzipSync(buf);
  if (e === 'deflate') {
    try { return zlib.inflateSync(buf); } catch { return zlib.inflateRawSync(buf); }
  }
  if (e === 'br') return zlib.brotliDecompressSync(buf);
  throw new Error('unsupported content-encoding: ' + e);
}

export function createCollector(opts = {}) {
  const o = {
    host: '127.0.0.1',
    port: 7777,
    dir: '.feedback',
    prefix: '/__telltale',
    proxy: null,
    token: null,
    allowOrigins: [],
    onPin: null,
    onPinAlways: false,
    relaxCsp: false,
    injectAttrs: {},
    log: (...a) => console.error('[telltale]', ...a),
    ...opts,
  };
  o.prefix = '/' + String(o.prefix).replace(/^\/+|\/+$/g, '');
  const store = o.store || new Store(o.dir);
  const upstream = o.proxy ? new URL(o.proxy) : null;
  const loopbackBind = LOOPBACK_HOSTS.has(o.host);
  const allowOrigins = new Set((o.allowOrigins || []).map((x) => x.replace(/\/+$/, '')));
  const clientSource = () => fs.readFileSync(CLIENT_PATH);

  // ----------------------------------------------------------- guards

  // DNS-rebinding guard: when bound to loopback, only answer to loopback names.
  const hostOk = (req) => !loopbackBind || LOOPBACK_HOSTS.has(hostnameOf(req.headers.host));

  // Browser endpoints: same-origin, an allow-listed origin, or (when no list
  // is configured) any loopback origin. Requests without Origin (curl,
  // sendBeacon same-origin in some browsers) are allowed.
  const originOk = (req) => {
    const origin = req.headers.origin;
    if (!origin || origin === 'null') return !origin;
    let u;
    try { u = new URL(origin); } catch { return false; }
    if (u.host === req.headers.host) return true;
    if (allowOrigins.size) return allowOrigins.has(u.origin) || allowOrigins.has('*');
    return LOOPBACK_HOSTS.has(u.hostname) || LOOPBACK_HOSTS.has('[' + u.hostname + ']');
  };

  const corsHeaders = (req) => {
    const origin = req.headers.origin;
    if (!origin || !originOk(req)) return {};
    return { 'access-control-allow-origin': origin, vary: 'Origin', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
  };

  // Agent endpoints (MCP + /api) must never be driven by a web page, not even
  // the proxied app itself: refuse anything that looks like a browser fetch.
  const notFromBrowser = (req) => {
    if (req.headers.origin) return false;
    const site = req.headers['sec-fetch-site'];
    return !site || site === 'none';
  };

  const tokenFrom = (req, url, bodyToken) => {
    const auth = req.headers.authorization || '';
    if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '');
    return url.searchParams.get('t') || bodyToken || req.headers['x-telltale-token'] || '';
  };
  const tokenOk = (req, url, bodyToken) => !o.token || safeEqual(tokenFrom(req, url, bodyToken), o.token);

  // ----------------------------------------------------------- hooks

  const runOnPin = (pins) => {
    if (!o.onPin || !pins.length) return;
    if (!o.onPinAlways && store.hasActiveWatcher()) {
      o.log(`pin ${pins[0].id}: an agent is watching, skipping --on-pin`);
      return;
    }
    const p = pins[0];
    // Only ids and paths go into the environment; never the page-controlled
    // comment, so a pin cannot smuggle shell syntax into the hook.
    const env = {
      ...process.env,
      TELLTALE_PIN_ID: p.id,
      TELLTALE_PIN_COUNT: String(pins.length),
      TELLTALE_PIN_FILE: path.join(store.pinsDir, p.id + '.json'),
      TELLTALE_DIR: store.dir,
      TELLTALE_PENDING_FILE: path.join(store.dir, 'PENDING.md'),
    };
    try {
      const child = spawn(o.onPin, { shell: true, env, stdio: 'ignore' });
      child.on('error', (e) => o.log('on-pin failed:', e.message));
      child.unref();
    } catch (e) {
      o.log('on-pin failed:', e.message);
    }
  };

  // ---------------------------------------------------------- routes

  async function handleOwn(req, res, url) {
    const sub = url.pathname.slice(o.prefix.length) || '/';
    const cors = corsHeaders(req);

    if (!hostOk(req)) return sendJson(res, 421, { error: 'unexpected Host header' });

    if (req.method === 'OPTIONS') {
      if (!originOk(req)) return sendJson(res, 403, { error: 'origin not allowed' });
      res.writeHead(204, { ...cors, 'access-control-max-age': '600' });
      return res.end();
    }

    // --- browser-facing
    if (req.method === 'GET' && sub === '/telltale.js') {
      const body = clientSource();
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'content-length': body.length, 'x-content-type-options': 'nosniff', ...cors });
      return res.end(body);
    }
    if (req.method === 'GET' && sub === '/health') {
      return sendJson(res, 200, { ok: true, name: 'telltale', dir: store.dir, proxy: upstream ? upstream.origin : null }, cors);
    }
    if (req.method === 'POST' && (sub === '/' || sub === '/events')) {
      if (!originOk(req)) return sendJson(res, 403, { error: 'origin not allowed' });
      let parsed;
      try {
        parsed = JSON.parse((await readBody(req)).toString('utf8') || 'null');
      } catch (e) {
        return sendJson(res, e.status || 400, { error: e.status ? e.message : 'invalid JSON' }, cors);
      }
      const events = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.events) ? parsed.events : parsed && parsed.type ? [parsed] : null;
      if (!events) return sendJson(res, 400, { error: 'expected {events:[...]}' }, cors);
      if (!tokenOk(req, url, parsed && parsed.token)) return sendJson(res, 401, { error: 'bad token' }, cors);
      const result = store.appendEvents(events, { origin: req.headers.origin || null });
      if (result.pins.length) {
        o.log(`pin ${result.pins.map((p) => p.id).join(', ')} on ${result.pins[0].url || '?'}`);
        runOnPin(result.pins);
      }
      return sendJson(res, 200, { accepted: result.accepted, rejected: result.rejected, pins: result.pins.map((p) => p.id) }, cors);
    }
    if (req.method === 'GET' && sub === '/pins') {
      // Only pins the caller already knows the id of (the page keeps its own ids).
      if (!originOk(req)) return sendJson(res, 403, { error: 'origin not allowed' });
      if (!tokenOk(req, url)) return sendJson(res, 401, { error: 'bad token' }, cors);
      const ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean).slice(0, 100);
      const pins = ids.map((id) => store.readPin(id)).filter(Boolean).map((p) => ({
        id: p.id, status: p.effective_status, comment: p.comment, selector: p.selector, url: p.url, created_at: p.created_at,
        claimed_by: p.effective_status === 'claimed' ? p.claimed_by : null, replies: p.replies || [],
      }));
      return sendJson(res, 200, { pins }, cors);
    }

    // --- agent-facing
    if (sub === '/mcp' || sub.startsWith('/api/')) {
      if (!notFromBrowser(req)) return sendJson(res, 403, { error: 'agent endpoints are not available to web pages' });
      if (!tokenOk(req, url)) return sendJson(res, 401, { error: 'bad token' });
      if (sub === '/mcp') return handleMcp(req, res);
      return handleApi(req, res, url, sub.slice(4));
    }
    return sendJson(res, 404, { error: 'not found' }, cors);
  }

  async function handleMcp(req, res) {
    let body;
    if (req.method === 'POST') {
      try {
        body = JSON.parse((await readBody(req, 4 * 1024 * 1024)).toString('utf8'));
      } catch {
        return sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
      }
    }
    // Stateless: a fresh MCP server per request, all sharing one Store.
    const server = createMcpServer(store, { defaultAgent: o.defaultAgent });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      o.log('mcp error:', e.message);
      if (!res.headersSent) sendJson(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  }

  async function handleApi(req, res, url, route) {
    const q = Object.fromEntries(url.searchParams);
    const wrap = (data) => ({ notice: UNTRUSTED_NOTICE, ...data });
    if (req.method === 'GET' && route === '/pins') {
      return sendJson(res, 200, wrap({ pins: store.listPins({ status: q.status || 'pending', urlContains: q.url_contains, limit: q.limit || 50 }) }));
    }
    let m;
    if (req.method === 'GET' && (m = /^\/pins\/([a-z0-9_]+)$/.exec(route))) {
      const item = store.getItem(m[1], { context: q.context || 25 });
      return item ? sendJson(res, 200, wrap(item)) : sendJson(res, 404, { error: 'no such pin' });
    }
    if (req.method === 'GET' && route === '/logs') {
      const kinds = q.kinds ? q.kinds.split(',') : undefined;
      return sendJson(res, 200, wrap({ events: store.recentLogs({ kinds, level: q.level, since: q.since, urlContains: q.url_contains, tab: q.tab, limit: q.limit || 50 }) }));
    }
    if (req.method === 'GET' && route === '/watch') {
      const ac = new AbortController();
      req.on('close', () => ac.abort());
      const r = await store.waitForPins({ since: q.since, timeoutMs: Math.min(600, Number(q.timeout) || 60) * 1000, signal: ac.signal, agent: q.agent });
      return sendJson(res, 200, wrap(r));
    }
    if (req.method === 'POST' && ['/claim', '/release', '/resolve', '/reply'].includes(route)) {
      let b;
      try { b = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { return sendJson(res, 400, { error: 'invalid JSON' }); }
      const agent = b.agent || o.defaultAgent;
      const r =
        route === '/claim' ? await store.claim({ id: b.id, agent, leaseSeconds: b.lease_seconds })
        : route === '/release' ? await store.release({ id: b.id, agent })
        : route === '/resolve' ? await store.resolve({ id: b.id, agent, note: b.note })
        : await store.reply({ id: b.id, agent, message: b.message });
      return sendJson(res, r.ok ? 200 : 409, r);
    }
    return sendJson(res, 404, { error: 'not found' });
  }

  // ------------------------------------------------------------ proxy

  const injectTag = () => scriptTag({ prefix: o.prefix, token: o.token, attrs: o.injectAttrs });

  function upstreamUrl(reqUrl) {
    const base = upstream.pathname.replace(/\/+$/, '');
    return new URL(base + reqUrl, upstream.origin);
  }

  function forwardHeaders(req) {
    const h = { ...req.headers };
    h.host = upstream.host;
    h['x-forwarded-host'] = req.headers.host || '';
    h['x-forwarded-proto'] = 'http';
    h['x-forwarded-for'] = req.socket.remoteAddress || '';
    if (h.origin && req.headers.host && h.origin.endsWith('://' + req.headers.host)) h.origin = upstream.origin;
    if (h.referer && req.headers.host) h.referer = h.referer.replace('://' + req.headers.host, '://' + upstream.host);
    return h;
  }

  function proxy(req, res) {
    const target = upstreamUrl(req.url);
    const headers = forwardHeaders(req);
    const wantsHtml = req.method === 'GET' && /text\/html|\*\/\*/.test(String(req.headers.accept || ''));
    if (wantsHtml) headers['accept-encoding'] = 'gzip, deflate, br';
    const mod = target.protocol === 'https:' ? https : http;
    const preq = mod.request(target, { method: req.method, headers }, (pres) => {
      const h = { ...pres.headers };
      const proxyOrigin = 'http://' + (req.headers.host || `${o.host}:${o.port}`);
      if (h.location) h.location = String(h.location).replace(upstream.origin, proxyOrigin);
      if (h['set-cookie']) h['set-cookie'] = [].concat(h['set-cookie']).map((c) => c.replace(/;\s*domain=[^;]*/gi, ''));
      if (o.relaxCsp) {
        delete h['content-security-policy'];
        delete h['content-security-policy-report-only'];
      }
      const isHtml = /^text\/html/i.test(String(h['content-type'] || '')) && req.method !== 'HEAD' && ![204, 304].includes(pres.statusCode);
      if (!isHtml) {
        res.writeHead(pres.statusCode, pres.statusMessage, h);
        pres.pipe(res);
        return;
      }
      const chunks = [];
      pres.on('data', (c) => chunks.push(c));
      pres.on('error', () => res.destroy());
      pres.on('end', () => {
        let body = Buffer.concat(chunks);
        try {
          body = Buffer.from(injectHtml(decompress(body, h['content-encoding']).toString('utf8'), injectTag()), 'utf8');
          delete h['content-encoding'];
          delete h.etag;
          delete h['transfer-encoding'];
          h['content-length'] = body.length;
          h['cache-control'] = 'no-store';
        } catch (e) {
          o.log('could not inject into', req.url, e.message);
        }
        res.writeHead(pres.statusCode, pres.statusMessage, h);
        res.end(body);
      });
    });
    preq.on('error', (e) => {
      if (res.headersSent) return res.destroy();
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`telltale: upstream ${upstream.origin} is not answering (${e.code || e.message})\n`);
    });
    req.pipe(preq);
  }

  // WebSocket passthrough (HMR etc.).
  function proxyUpgrade(req, socket, head) {
    const target = upstreamUrl(req.url);
    const secure = target.protocol === 'https:';
    const port = Number(target.port) || (secure ? 443 : 80);
    const up = secure ? tls.connect({ host: target.hostname, port, servername: target.hostname }) : net.connect({ host: target.hostname, port });
    up.on(secure ? 'secureConnect' : 'connect', () => {
      const h = forwardHeaders(req);
      let raw = `${req.method} ${target.pathname}${target.search} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(h)) for (const vv of [].concat(v)) raw += `${k}: ${vv}\r\n`;
      up.write(raw + '\r\n');
      if (head && head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  }

  // ----------------------------------------------------------- server

  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { return sendJson(res, 400, { error: 'bad url' }); }
    if (url.pathname === o.prefix || url.pathname.startsWith(o.prefix + '/')) {
      handleOwn(req, res, url).catch((e) => {
        o.log('error:', e.message);
        if (!res.headersSent) sendJson(res, e.status || 500, { error: e.status ? e.message : 'internal error' });
      });
      return;
    }
    if (upstream) return proxy(req, res);
    if (req.method === 'GET' && url.pathname === '/') {
      const body = `telltale collector\n\nAdd to your app:\n  ${scriptTag({ prefix: `http://${req.headers.host}${o.prefix}`, token: o.token })}\n\nOr run with --proxy <app-url> to inject it automatically.\nMCP: http://${req.headers.host}${o.prefix}/mcp\n`;
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end(body);
    }
    sendJson(res, 404, { error: 'not found (no --proxy configured)' });
  });
  const tunnels = new Set();
  server.on('upgrade', (req, socket, head) => {
    if (!upstream || req.url.startsWith(o.prefix)) return socket.destroy();
    tunnels.add(socket);
    socket.on('close', () => tunnels.delete(socket));
    proxyUpgrade(req, socket, head);
  });

  return {
    server,
    store,
    options: o,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(o.port, o.host, () => {
          const addr = server.address();
          this.port = addr.port;
          this.url = `http://${o.host.includes(':') ? '[' + o.host + ']' : o.host}:${addr.port}`;
          resolve(this);
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        for (const s of tunnels) s.destroy();
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}
