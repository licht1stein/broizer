// broizer extension, page side. Runs in the extension's isolated world of a
// top-level page: on localhost by itself (manifest), on "always on" sites
// (registered), anywhere after the toolbar button or shortcut (injected).
// It asks the worker whether to start, then runs client/t.js (extension/t.js,
// the same file) in this same world with a transport instead of fetch: every
// request, the live stream and real input go through a port to the worker.
// No key ever reaches the page, and the page's own scripts cannot reach this
// world (nor the overlay's closed shadow root).
(() => {
  if (globalThis.__broizerExt || window.top !== window) return;
  const ext = (globalThis.__broizerExt = { state: null });
  const alive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };

  // ------------------------------------------------------ port to the worker
  let port = null;
  let seq = 0;
  let retry = 0;
  let beat = 0;
  let live = null; // { tab, h: { open, error, message } } once t.js connects
  const pending = new Map();

  function connect() {
    if (port) return port;
    if (!alive()) return null; // the extension was reloaded or removed: this copy is orphaned
    try { port = chrome.runtime.connect({ name: 'broizer-page' }); } catch { return null; }
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(() => {
      // The worker was stopped (idle, update, crash) or the page went into the
      // back/forward cache. Fail what is in flight, show "disconnected", and
      // come back: connecting starts the worker again.
      port = null;
      clearInterval(beat);
      for (const p of pending.values()) p.reject(new Error('the broizer extension restarted; try again'));
      pending.clear();
      if (live) { live.h.error(); setTimeout(reconnect, Math.min(5000, 100 * 2 ** retry++)); }
    });
    // A message every 20 s keeps the worker awake while this page shows broizer.
    beat = setInterval(() => { try { port && port.postMessage({ t: 'ping' }); } catch {} }, 20000);
    if (live) port.postMessage({ t: 'live', tab: live.tab });
    return port;
  }
  const reconnect = () => { if (live && !port && !document.hidden) connect(); };
  // a hidden tab comes back when it is shown; a page restored from the bfcache at once
  document.addEventListener('visibilitychange', reconnect);
  addEventListener('pageshow', (e) => { if (e.persisted) reconnect(); });

  function call(msg) {
    return new Promise((resolve, reject) => {
      const p = connect();
      if (!p) return reject(new Error('the broizer extension was reloaded; reload this page'));
      const id = ++seq;
      pending.set(id, { resolve, reject });
      p.postMessage({ ...msg, id });
    });
  }
  function onMessage(m) {
    if (m.t === 'res') {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error)); else p.resolve(m);
    } else if (m.t === 'open') { retry = 0; live && live.h.open(); }
    else if (m.t === 'down') live && live.h.error();
    else if (m.t === 'msg') live && live.h.message(m.msg);
    else if (m.t === 'control') ui()?.control(!!m.on); // the popup's switch, or Chrome's debugging bar was closed
  }

  // What client/t.js calls instead of fetch / EventSource (its `T`).
  const transport = {
    api: (method, path, body) => call({ t: 'req', method, path, body }).then((r) => {
      if (!r.ok) throw new Error((r.json && r.json.error) || 'HTTP ' + r.status);
      return r.json;
    }),
    live: (tab, h) => {
      live = { tab, h };
      if (port) port.postMessage({ t: 'live', tab }); else connect();
    },
    // -> result, or null when the worker has no debugger for this tab (t.js then uses synthetic events)
    input: (cmd) => call({ t: 'input', cmd }).then((r) => (r.json === undefined ? null : r.json)),
  };

  // ------------------------------------------------------------ starting
  const ui = () => (window.__broizer && window.__broizer.ui) || null;
  const report = (state) => { ext.state = state; chrome.runtime.sendMessage({ type: 'state', state }).catch(() => {}); };

  async function start(base) {
    if (ext.state) return;
    // The page already has broizer (script tag, bookmarklet, an agent's
    // Playwright page): its overlay is in the DOM. One is enough.
    if (document.querySelector('[data-broizer-ui]')) return report('foreign');
    ext.state = 'starting';
    window.__BROIZER_CONFIG = { base, capture: 'pins,errors', transport };
    try { await chrome.runtime.sendMessage({ type: 'inject' }); } catch { ext.state = null; return; }
    if (!(window.__broizer && window.__broizer.installed)) return report('foreign'); // t.js found another overlay first
    report('running');
    captureLogs();
    // An open extension port keeps a page out of the back/forward cache
    // (EmbedderExtensionMessaging). Close it once t.js has flushed on pagehide
    // (its listener was added first, so it runs first); pageshow reconnects.
    addEventListener('pagehide', () => {
      if (!port) return;
      const p = port;
      port = null;
      clearInterval(beat);
      try { p.disconnect(); } catch {}
    });
    // SPA navigations: the page's pushState happens in its own world, out of
    // t.js's reach here; the Navigation API reports it to every world.
    // (Back/forward fire popstate, which t.js already handles.)
    if (window.navigation) {
      navigation.addEventListener('currententrychange', (e) => { if (e.navigationType === 'push' || e.navigationType === 'replace') window.__broizer.route(); });
    } else {
      let href = location.href;
      setInterval(() => { if (location.href !== href) { href = location.href; window.__broizer.route(); } }, 1000);
    }
  }

  // The page's console, uncaught errors and failed requests: t.js cannot see
  // them from this world, so page.js runs in the page's world and hands each
  // one over as a DOM event. Only log entries are taken (the page can forge
  // these, as it can write its own console), batched like t.js does.
  const LOG_FIELDS = ['level', 'kind', 'message', 'source', 'line', 'column', 'stack', 'api', 'method', 'url', 'status', 'duration_ms', 'error'];
  function captureLogs() {
    const queue = [];
    let timer = 0;
    const flush = () => {
      clearTimeout(timer);
      timer = 0;
      const batch = queue.splice(0, 100);
      if (batch.length) transport.api('POST', '/events', { events: batch }).catch(() => {});
    };
    document.addEventListener('__broizer:log', (e) => {
      let ev;
      try { ev = JSON.parse(e.detail); } catch { return; }
      if (!ev || !['console', 'error', 'network'].includes(ev.type) || queue.length >= 200) return;
      const out = { type: ev.type, ts: new Date().toISOString(), tab: window.__broizer.tab, page: location.href };
      for (const k of LOG_FIELDS) if (ev[k] !== undefined && ev[k] !== null) out[k] = typeof ev[k] === 'number' ? ev[k] : String(ev[k]).slice(0, 4000);
      queue.push(out);
      if (!timer) timer = setTimeout(flush, 1500);
    });
    addEventListener('pagehide', flush); // before the port closes (registered first)
    chrome.runtime.sendMessage({ type: 'logs' }).catch(() => {});
  }

  chrome.runtime.onMessage.addListener((m, _sender, reply) => {
    if (m && m.type === 'start') { start(m.base); reply({ state: ext.state || 'starting' }); }
    else if (m && m.type === 'comment' && ui()) { ui().comment(!ui().mode()); reply({ ok: true }); }
  });
  chrome.runtime.sendMessage({ type: 'boot' }).then((r) => { if (r && r.start) start(r.base); }, () => {});
})();
