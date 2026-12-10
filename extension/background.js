// broizer extension: the service worker. The only part that talks to the
// daemon (http://127.0.0.1:<port>), so pages never see a key, a page's CSP
// cannot block it, and Chrome's Local Network Access prompt never fires (an
// extension with a host permission is exempt). Content scripts reach it over
// a long-lived port; it knows each page by the origin Chrome reports for that
// port, never by anything the page says.
//
// Live updates survive this worker being stopped (MV3 stops idle workers):
//   - pages send a heartbeat on their port, which keeps the worker awake while
//     a tab shows broizer;
//   - when it is stopped anyway, every port disconnects, each page reconnects
//     (which starts the worker again), the worker reopens its one stream to
//     the daemon and tells each page "open" again, and the page reloads its
//     pins (GET /pins): claims, replies and resolves made meanwhile show up.
// Nothing here relies on worker memory surviving: settings live in
// chrome.storage, the pairing token in storage.session.
//
// Permissions (manifest.json cannot hold comments, so here), each the narrowest that works:
//   activeTab        the toolbar button / popup / shortcut may start broizer on
//                    the current tab of any site, for that tab only, with no
//                    install-time access to all sites
//   scripting        to inject content.js and t.js into that tab (and to
//                    register a content script for a site the human made "always on")
//   storage          the port, per-site on/off (local) and the pairing token
//                    (session: memory only, not readable by content scripts)
//   debugger         real input and screenshots in a tab, attached only while
//                    the human has "Let agents drive" on in that tab; Chrome
//                    shows its "is debugging this browser" bar the whole time
//   host http://127.0.0.1/*      the daemon (any port), from this worker only
//   host http(s)://localhost/*   start by itself on your dev servers when the
//                    daemon routes them to a project (asked per page, see "boot")
//   optional host http(s)://*/*  requested for one origin at a time, inside the
//                    click on "Show automatically on this site"
// Not asked for: tabs (activeTab gives the URL when it matters), <all_urls>,
// webNavigation, cookies, offscreen.
import * as L from './lib/logic.js';

const S = {
  port: L.DEFAULT_PORT,
  base: L.baseFor(L.DEFAULT_PORT),
  sites: {}, // origin -> 'on' | 'off' (missing: automatic)
  lastAgent: null,
  token: null,
  down: null, // why the daemon was unreachable last time (null: it answered)
  version: null,
  hub: null, // id of our stream (/ext/live) once the daemon said hello
  hubAbort: null,
  hubRetry: 0,
  hubTimer: 0,
  pages: new Map(), // runtime.Port -> { port, tabId, origin, url, tab, pins: Map, control }
  tabState: new Map(), // chrome tab id -> 'running' | 'foreign' (page has its own broizer)
  forced: new Map(), // chrome tab id -> origin the human switched broizer on for (toolbar, shortcut)
  attached: new Set(), // chrome tab ids with chrome.debugger attached by us
  detachTimers: new Map(),
};
self.__broizer = S; // inspectable from DevTools (and the end-to-end test)

// ------------------------------------------------------------- settings
const ready = (async () => {
  const s = await chrome.storage.local.get({ port: L.DEFAULT_PORT, sites: {}, lastAgent: null });
  S.port = L.validPort(s.port) ? Number(s.port) : L.DEFAULT_PORT;
  S.base = L.baseFor(S.port);
  S.sites = s.sites || {};
  S.lastAgent = s.lastAgent || null;
  const v = await chrome.storage.session.get({ token: null, tokenBase: null, attached: [], forced: {}, tabState: {} });
  if (v.tokenBase === S.base) S.token = v.token;
  for (const id of v.attached) S.attached.add(id);
  for (const [id, o] of Object.entries(v.forced)) S.forced.set(Number(id), o);
  for (const [id, st] of Object.entries(v.tabState)) S.tabState.set(Number(id), st);
  // A worker restarted while a tab was attached: if no page claims it soon, let it go.
  for (const id of S.attached) scheduleDetachCheck(id);
})();
const saveSession = () => chrome.storage.session.set({ attached: [...S.attached], forced: Object.fromEntries(S.forced), tabState: Object.fromEntries(S.tabState) }).catch(() => {});

// --------------------------------------------------------------- daemon
// The token lives in storage.session, which content scripts cannot read.
async function pair() {
  const r = await fetch(S.base + '/ext/pair', { method: 'POST' });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `pairing refused (HTTP ${r.status})`);
  S.token = j.token;
  S.version = j.version;
  await chrome.storage.session.set({ token: S.token, tokenBase: S.base });
}

// -> { ok, status, json } ; throws only when the daemon cannot be reached.
async function daemon(path, { method = 'GET', body, page } = {}, again = true) {
  try {
    if (!S.token) await pair();
    const headers = { [L.KEY_HEADER]: S.token };
    if (page) headers[L.PAGE_HEADER] = page;
    if (body !== undefined) headers['content-type'] = 'text/plain;charset=UTF-8';
    const r = await fetch(S.base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'omit' });
    const json = await r.json().catch(() => ({}));
    if (r.status === 403 && again && /extension|origin not allowed/.test(json.error || '')) { S.token = null; return daemon(path, { method, body, page }, false); } // the daemon's key changed: pair again
    setDown(null);
    return { ok: r.ok, status: r.status, json };
  } catch (e) {
    setDown(e.message.includes('fetch') ? `nothing answers on ${S.base}` : e.message);
    throw new Error(`broizer is not running at ${S.base} (start it: broizer install, or broizer daemon)`);
  }
}
function setDown(why) {
  if (S.down === why) return;
  S.down = why;
  for (const id of new Set([...S.pages.values()].map((p) => p.tabId))) updateBadge(id);
}

// ---------------------------------------------- the live stream (one hub)
async function ensureHub() {
  if (S.hubAbort || ![...S.pages.values()].some((p) => p.tab)) return;
  clearTimeout(S.hubTimer);
  const ctl = new AbortController();
  S.hubAbort = ctl;
  try {
    if (!S.token) await pair();
    const r = await fetch(S.base + '/ext/live', { headers: { [L.KEY_HEADER]: S.token }, signal: ctl.signal });
    if (r.status === 403) S.token = null;
    if (!r.ok) throw new Error('HTTP ' + r.status);
    setDown(null);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const f = L.sseFrames(buf + dec.decode(value, { stream: true }));
      buf = f.rest;
      for (const data of f.events) { try { onHub(JSON.parse(data)); } catch {} }
    }
  } catch (e) {
    if (!ctl.signal.aborted) setDown(`nothing answers on ${S.base}`);
  } finally {
    if (S.hubAbort === ctl) S.hubAbort = null;
    S.hub = null;
    for (const p of S.pages.values()) if (p.tab) post(p, { t: 'down' });
    if (!ctl.signal.aborted && [...S.pages.values()].some((p) => p.tab)) S.hubTimer = setTimeout(ensureHub, Math.min(10000, 500 * 2 ** S.hubRetry++));
  }
}
function onHub(m) {
  if (m.type === 'hub') {
    S.hub = m.hub;
    S.hubRetry = 0;
    S.version = m.version || S.version;
    for (const p of S.pages.values()) if (p.tab) watch(p);
    return;
  }
  for (const p of S.pages.values()) {
    if (p.tab !== m.tab || !m.msg) continue;
    if (m.msg.type === 'pin') { track(p, [m.msg.pin]); }
    post(p, { t: 'msg', msg: m.msg });
  }
}
async function watch(p) {
  try {
    const r = await daemon('/ext/watch', { method: 'POST', body: { hub: S.hub, tab: p.tab }, page: p.origin });
    post(p, r.ok ? { t: 'open' } : { t: 'down' });
  } catch { post(p, { t: 'down' }); }
}
function resetHub() {
  S.hubAbort?.abort();
  S.hubAbort = null;
  S.hub = null;
  ensureHub();
}
const post = (p, msg) => { try { p.port.postMessage(msg); } catch {} };

// ---------------------------------------------------------------- pages
chrome.runtime.onConnect.addListener((port) => {
  const s = port.sender || {};
  const origin = L.originOf(s.origin || s.url);
  if (port.name !== 'broizer-page' || !s.tab || s.frameId !== 0 || !origin) return port.disconnect();
  const p = { port, tabId: s.tab.id, origin, url: s.url, tab: null, pins: new Map(), control: false };
  S.pages.set(port, p);
  port.onMessage.addListener((m) => ready.then(() => onPage(p, m)).catch(() => {}));
  port.onDisconnect.addListener(() => {
    S.pages.delete(port);
    if (p.tab && S.hub) daemon('/ext/watch', { method: 'POST', body: { hub: S.hub, tab: p.tab, on: false }, page: p.origin }).catch(() => {});
    if (S.attached.has(p.tabId)) scheduleDetachCheck(p.tabId);
    if (![...S.pages.values()].some((x) => x.tab)) { S.hubAbort?.abort(); S.hubAbort = null; S.hub = null; }
  });
});

async function onPage(p, m) {
  if (m.t === 'req') {
    // Exactly the routes client/t.js uses; the daemon learns the origin from Chrome, not from the page.
    if (!L.pageRouteAllowed(m.method, m.path)) return post(p, { t: 'res', id: m.id, ok: false, status: 403, json: { error: 'not a page route' } });
    try {
      const r = await daemon(m.path, { method: m.method, body: m.body, page: p.origin });
      post(p, { t: 'res', id: m.id, ok: r.ok, status: r.status, json: r.json });
      observe(p, m, r);
    } catch (e) {
      post(p, { t: 'res', id: m.id, ok: false, status: 0, json: { error: e.message } });
    }
    return;
  }
  if (m.t === 'live') {
    if (!L.validTab(m.tab)) return;
    p.tab = m.tab;
    if (S.hub) watch(p); else ensureHub();
    return;
  }
  if (m.t === 'input') {
    try { post(p, { t: 'res', id: m.id, ok: true, json: await realInput(p, m.cmd || {}) }); } catch (e) { post(p, { t: 'res', id: m.id, error: String(e.message || e) }); }
    return;
  }
  // 'ping': the heartbeat; receiving it is what keeps this worker awake.
}

// What the worker learns from the traffic it relays: pins (for the badge),
// the page's URL (SPA navigations) and its "let agents drive" switch.
function observe(p, m, r) {
  if (!r.ok) return;
  const j = r.json || {};
  if (m.path === '/pins') { p.pins.clear(); track(p, j.pins || []); }
  else if (m.path === '/events') track(p, j.pins || []);
  else if (m.path.startsWith('/pins/')) track(p, [j.pin]);
  else if (m.path.startsWith('/tabs/')) {
    if (m.body?.url) p.url = m.body.url;
    if (typeof m.body?.control === 'boolean') setControl(p, !!j.control);
    updateBadge(p.tabId);
  }
}
function track(p, pins) {
  for (const pin of pins) if (pin?.id && (p.pins.get(pin.id)?.rev || 0) <= (pin.rev || 0)) p.pins.set(pin.id, pin);
  updateBadge(p.tabId);
}

function updateBadge(tabId) {
  const pages = [...S.pages.values()].filter((p) => p.tabId === tabId);
  if (!pages.length) return;
  const count = pages.reduce((n, p) => n + L.openCount(p.pins.values(), p.url), 0);
  const b = L.badge({ count, control: pages.some((p) => p.control), down: !!S.down });
  chrome.action.setBadgeText({ tabId, text: b.text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: b.color }).catch(() => {});
  chrome.action.setTitle({ tabId, title: b.title }).catch(() => {});
}

// ------------------------------------------------ driving: chrome.debugger
// Attached only while the human has "Let agents drive" on in that tab, and
// detached the moment it goes off, the tab closes, the page leaves (no page in
// the tab claims control within a few seconds), or the human cancels Chrome's
// "is debugging this browser" bar.
async function setControl(p, on) {
  p.control = on;
  if (on) { clearTimeout(S.detachTimers.get(p.tabId)); await attach(p.tabId); } else if (![...S.pages.values()].some((x) => x.tabId === p.tabId && x.control)) await detach(p.tabId);
  updateBadge(p.tabId);
}
async function attach(tabId) {
  if (S.attached.has(tabId)) return true;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    // ours from before a worker restart (a stale record), or someone else's: see if commands work
    try { await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: '1' }); } catch { return false; }
  }
  S.attached.add(tabId);
  saveSession();
  return true;
}
async function detach(tabId) {
  clearTimeout(S.detachTimers.get(tabId));
  if (!S.attached.has(tabId)) return;
  S.attached.delete(tabId);
  saveSession();
  await chrome.debugger.detach({ tabId }).catch(() => {});
}
function scheduleDetachCheck(tabId) {
  clearTimeout(S.detachTimers.get(tabId));
  S.detachTimers.set(tabId, setTimeout(() => {
    if (![...S.pages.values()].some((p) => p.tabId === tabId && p.control)) detach(tabId);
  }, 5000));
}
chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  if (!tabId) return;
  S.attached.delete(tabId);
  saveSession();
  // The human closed Chrome's debugging bar: that is a Stop. Switch control off in the page too.
  if (reason === 'canceled_by_user') for (const p of S.pages.values()) if (p.tabId === tabId && p.control) post(p, { t: 'control', on: false });
});
chrome.tabs.onRemoved.addListener((tabId) => {
  S.tabState.delete(tabId);
  if (S.forced.delete(tabId)) saveSession();
  if (S.attached.has(tabId)) { S.attached.delete(tabId); saveSession(); }
});

const cdp = (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function typeReal(tabId, text) {
  const chars = [...String(text ?? '')];
  const delays = L.typingDelays(chars);
  for (let i = 0; i < chars.length; i++) {
    if (delays[i] > 0) await sleep(delays[i]);
    const ch = chars[i];
    if (ch === '\n' || /^[\x20-\x7e]$/.test(ch)) {
      for (const e of L.typeEvents(ch)) await cdp(tabId, 'Input.dispatchKeyEvent', e);
    } else {
      await cdp(tabId, 'Input.insertText', { text: ch });
    }
  }
}
// One real input step for the page's driving command (client/t.js `real`).
// -> result, or null: no debugger (the page then uses synthetic events).
async function realInput(p, c) {
  if (!p.control) throw new Error('agent control is off in this tab');
  if (!(await attach(p.tabId))) return null;
  const tabId = p.tabId;
  const num = (v) => { const n = Number(v); if (!Number.isFinite(n)) throw new Error('bad coordinates'); return n; };
  switch (c.type) {
    case 'click': for (const e of L.clickEvents(num(c.x), num(c.y))) await cdp(tabId, 'Input.dispatchMouseEvent', e); return true;
    case 'move': await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: num(c.x), y: num(c.y), button: 'none' }); return true;
    case 'fill':
      for (const e of L.keyEvents('Backspace')) await cdp(tabId, 'Input.dispatchKeyEvent', e);
      if (c.text) await typeReal(tabId, c.text);
      return true;
    case 'type':
      await typeReal(tabId, c.text);
      return true;
    case 'press': for (const e of L.keyEvents(c.key)) await cdp(tabId, 'Input.dispatchKeyEvent', e); return true;
    case 'eval': {
      const r = await cdp(tabId, 'Runtime.evaluate', { expression: L.evalExpression(c.code), awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'eval failed');
      return r.result?.value === undefined ? 'undefined' : r.result.value;
    }
    case 'screenshot': {
      const { data } = await cdp(tabId, 'Page.captureScreenshot', { format: 'png' });
      return { text: `### Screenshot\n- ${p.url} (the human's tab, as they see it)`, image: data };
    }
    default: throw new Error('unknown input ' + c.type);
  }
}

// ------------------------------------------------- starting on a page
// content.js asks "boot" when it loads (on localhost by itself; on "always on"
// sites through a registered script; anywhere after a toolbar click).
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  ready.then(() => onMessage(m, sender)).then(reply, (e) => reply({ error: String(e.message || e) }));
  return true;
});

async function onMessage(m, sender) {
  const tabId = sender.tab?.id;
  // Content scripts run in web pages; the popup and options are our own pages (they may be in a tab too).
  const fromPage = !String(sender.url || '').startsWith(chrome.runtime.getURL('')) && !!sender.tab;
  switch (m?.type) {
    case 'boot': {
      if (!fromPage || sender.frameId !== 0) return { start: false };
      const origin = L.originOf(sender.url);
      const forced = S.forced.get(tabId) === origin;
      const pref = sender.tab.incognito ? undefined : S.sites[origin];
      let routed = null;
      if (!forced && pref === undefined && L.canRun(sender.url) && L.originOf(sender.url) !== L.originOf(S.base)) routed = await site(origin).then((x) => !!x.project, () => null);
      const d = L.autoStart({ url: sender.url, base: S.base, pref, routed, forced });
      return { start: d.start, why: d.why, base: S.base };
    }
    case 'inject':
      if (!fromPage) return { ok: false };
      await chrome.scripting.executeScript({ target: { tabId, frameIds: [sender.frameId] }, files: ['t.js'] });
      return { ok: true };
    case 'logs': // the page-world log capture (page.js); extension scripts are not subject to the page's CSP
      if (!fromPage) return { ok: false };
      await chrome.scripting.executeScript({ target: { tabId, frameIds: [sender.frameId] }, files: ['page.js'], world: 'MAIN' });
      return { ok: true };
    case 'state':
      if (fromPage && sender.frameId === 0) { S.tabState.set(tabId, m.state); saveSession(); }
      return { ok: true };
    // ---- from the popup / options page (extension pages, not content scripts)
    case 'popup': return fromPage ? null : popup(m.tab, !!m.start);
    case 'start': return fromPage ? null : startTab(m.tab);
    case 'launch': return fromPage ? null : launchAgent(m);
    case 'setupMcp': return fromPage ? null : setupMcp();
    case 'site': return fromPage ? null : setSite(m.origin, m.pref);
    case 'control': return fromPage ? null : control(m.tabId, !!m.on);
    case 'settings': return fromPage ? null : settings(m);
    default: return null;
  }
}

// Is the daemon there at all (no pairing needed)?
async function health() {
  try {
    const r = await fetch(S.base + '/health');
    const j = await r.json();
    if (j.name !== 'broizer') throw new Error(`something else answers on ${S.base}`);
    S.version = j.version;
    setDown(null);
    return { up: true, version: j.version };
  } catch (e) {
    setDown(e.message.includes('fetch') ? `nothing answers on ${S.base}` : e.message);
    return { up: false, error: S.down };
  }
}
const site = async (origin) => { const r = await daemon('/ext/site', origin ? { page: origin } : {}); if (!r.ok) throw new Error(r.json.error); S.version = r.json.version; return r.json; };

// The human asked for broizer in this tab: start it now, and again after
// reloads while the tab stays on this site (activeTab lasts that long).
async function forceStart(tab) {
  const origin = L.originOf(tab.url);
  if (!origin || !L.canRun(tab.url)) return false;
  S.forced.set(tab.id, origin);
  saveSession();
  const ok = await chrome.tabs.sendMessage(tab.id, { type: 'start', base: S.base }, { frameId: 0 }).then((r) => !!r, () => false);
  if (!ok) await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, files: ['content.js'] }); // content.js boots, sees "forced", starts
  return true;
}
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'loading' && S.tabState.delete(tabId)) saveSession(); // a new document: it reports again
  if (info.status !== 'complete' || !S.forced.has(tabId)) return;
  ready.then(() => {
    if (L.originOf(tab.url) !== S.forced.get(tabId)) { S.forced.delete(tabId); saveSession(); return; } // left the site (or we may no longer see it)
    chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['content.js'] }).catch(() => {});
  });
});

// Keyboard shortcut: start broizer here; pressed again, toggle comment mode.
chrome.commands.onCommand.addListener((name, tab) => {
  if (name !== 'start' || !tab) return;
  ready.then(async () => {
    if (S.tabState.get(tab.id) === 'running') return chrome.tabs.sendMessage(tab.id, { type: 'comment' }, { frameId: 0 }).catch(() => {});
    forceStart(tab).catch(() => {});
  });
});

async function startTab(tab) {
  if (!tab?.id) return { ok: false, state: null };
  await forceStart(tab).catch(() => {});
  for (let i = 0; i < 20 && !S.tabState.get(tab.id); i++) await new Promise((r) => setTimeout(r, 50));
  return { ok: true, state: S.tabState.get(tab.id) || null };
}

async function launchAgent(m) {
  try {
    const r = await daemon('/ext/launch', {
      method: 'POST',
      body: { agent: m.agent, project: m.project || undefined },
      page: m.origin || undefined,
    });
    if (r.ok && m.agent) {
      S.lastAgent = String(m.agent);
      chrome.storage.local.set({ lastAgent: S.lastAgent }).catch(() => {});
    }
    return { ok: r.ok, status: r.status, ...r.json };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

async function setupMcp() {
  try {
    const r = await daemon('/ext/setup-mcp', { method: 'POST', body: {} });
    return { ok: r.ok, status: r.status, ...r.json };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

async function popup(tab, start) {
  const url = tab?.url || '';
  const origin = L.originOf(url);
  const out = { base: S.base, port: S.port, origin, local: origin ? L.isLocal(origin) : false, canRun: L.canRun(url), incognito: !!tab?.incognito, pref: origin ? S.sites[origin] : undefined, state: S.tabState.get(tab?.id) || null, lastAgent: S.lastAgent, projects: [], availableAgents: [], unconfiguredAgents: [] };
  out.daemon = await health();
  if (out.daemon.up) {
    try {
      const s = await site(origin && out.canRun ? origin : null);
      Object.assign(out, { project: s.project, projectRoot: s.projectRoot || null, projects: s.projects || [], availableAgents: s.availableAgents || [], unconfiguredAgents: s.unconfiguredAgents || [], agents: s.agents || [], open: s.open || 0 });
    } catch (e) { out.daemon = { up: false, error: e.message }; }
  }
  if (start && L.popupAutoStart({ url, base: S.base, routed: !!out.project, state: out.state })) {
    const r = await startTab(tab);
    out.state = r.state;
  }
  out.control = [...S.pages.values()].some((p) => p.tabId === tab?.id && p.control);
  out.attached = S.attached.has(tab?.id);
  out.auto = L.siteAuto({ pref: out.pref, routed: !!out.project });
  return out;
}

// "Always on here" for a non-local origin uses a registered content script
// (the popup has already obtained the host permission for it).
async function setSite(origin, pref) {
  origin = L.originOf(origin);
  if (!origin) return { ok: false };
  if (pref === 'on' || pref === 'off') S.sites[origin] = pref; else delete S.sites[origin];
  await chrome.storage.local.set({ sites: S.sites });
  const id = 'site:' + origin;
  await chrome.scripting.unregisterContentScripts({ ids: [id] }).catch(() => {});
  if (pref === 'on' && !L.isLocal(origin)) {
    await chrome.scripting.registerContentScripts([{ id, matches: [L.originPattern(origin)], js: ['content.js'], runAt: 'document_idle', persistAcrossSessions: true }]);
  }
  return { ok: true, pref: S.sites[origin] };
}

// The popup's "Let agents drive this tab": the page's own switch is the one
// truth (it tells the daemon, and its strip shows it), so flip that.
async function control(tabId, on) {
  const pages = [...S.pages.values()].filter((p) => p.tabId === tabId && p.tab);
  if (!pages.length) return { ok: false, error: 'broizer is not running on this page' };
  for (const p of pages) post(p, { t: 'control', on });
  for (let i = 0; i < 40 && pages.some((p) => p.control !== on); i++) await new Promise((r) => setTimeout(r, 50));
  return { ok: true, control: pages.some((p) => p.control), attached: S.attached.has(tabId) };
}

async function settings(m) {
  if (m.port !== undefined) {
    if (!L.validPort(m.port)) return { ok: false, error: 'a port is a number from 1 to 65535' };
    S.port = Number(m.port);
    S.base = L.baseFor(S.port);
    S.token = null;
    await chrome.storage.local.set({ port: S.port });
    resetHub();
  }
  const h = await health();
  if (h.up) { try { if (!S.token) await pair(); } catch (e) { return { ok: true, base: S.base, port: S.port, up: true, paired: false, error: e.message, sites: S.sites }; } }
  return { ok: true, base: S.base, port: S.port, ...h, paired: !!S.token, sites: S.sites };
}
