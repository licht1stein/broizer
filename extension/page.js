// broizer extension, in the page's own JS world: the logs the overlay cannot
// see from its isolated world (console messages, uncaught errors, failed
// fetch/XHR), as the page script captures them (client/t.js). It holds
// nothing: each entry goes to the overlay's world as a DOM event with a JSON
// string, and from there to the daemon (scrubbed again on receipt). The page
// can read and forge these events; that changes nothing, since a page writes
// its own console anyway, and the overlay's side accepts log entries only.
(() => {
  if (window.__broizerLogs) return;
  Object.defineProperty(window, '__broizerLogs', { value: true });
  const EVENT = '__broizer:log';
  const cap = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…[+' + (s.length - n) + ']' : s; };
  const fmt = (a) => {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return `${a.name}: ${a.message}${a.stack ? '\n' + a.stack : ''}`;
    if (a instanceof Element) return '<' + a.tagName.toLowerCase() + (a.id ? '#' + a.id : '') + '>';
    const seen = new WeakSet();
    try { return JSON.stringify(a, (k, v) => (typeof v === 'bigint' ? String(v) : typeof v === 'function' ? '[function]' : v && typeof v === 'object' ? (seen.has(v) ? '[Circular]' : (seen.add(v), v)) : v)) ?? String(a); } catch { return Object.prototype.toString.call(a); }
  };
  let busy = false;
  const emit = (ev) => {
    if (busy) return;
    busy = true;
    try { document.dispatchEvent(new CustomEvent(EVENT, { detail: JSON.stringify(ev) })); } catch {}
    busy = false;
  };
  for (const level of ['log', 'info', 'warn', 'error']) {
    const orig = console[level];
    if (typeof orig !== 'function') continue;
    console[level] = function (...args) {
      if (!busy) emit({ type: 'console', level, message: cap(args.slice(0, 10).map((a) => cap(fmt(a), 2000)).join(' '), 4000) });
      return orig.apply(this, args);
    };
  }
  addEventListener('error', (e) => {
    if (e.target && e.target !== window) return; // failed resources: the overlay sees those itself
    emit({ type: 'error', kind: 'error', message: cap(e.message || 'error', 2000), source: e.filename || '', line: e.lineno, column: e.colno, stack: e.error && e.error.stack ? cap(e.error.stack, 4000) : '' });
  }, true);
  addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    emit({ type: 'error', kind: 'unhandledrejection', message: cap(r instanceof Error ? `${r.name}: ${r.message}` : fmt(r), 2000), stack: r && r.stack ? cap(r.stack, 4000) : '' });
  });
  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      const url = typeof input === 'string' ? input : input && input.url ? input.url : String(input);
      const t0 = Date.now();
      return origFetch.apply(this, arguments).then((res) => {
        if (!res.ok) emit({ type: 'network', api: 'fetch', method, url: new URL(url, location.href).href, status: res.status, duration_ms: Date.now() - t0 });
        return res;
      }, (err) => {
        if (!(err && err.name === 'AbortError')) emit({ type: 'network', api: 'fetch', method, url: String(url), status: 0, error: cap(String((err && err.message) || err), 300) });
        throw err;
      });
    };
  }
  if (window.XMLHttpRequest) {
    const XP = XMLHttpRequest.prototype;
    const open = XP.open;
    const send = XP.send;
    XP.open = function (m, u) { this.__bzlog = { method: String(m || 'GET').toUpperCase(), url: String(u) }; return open.apply(this, arguments); };
    XP.send = function () {
      const meta = this.__bzlog;
      const t0 = Date.now();
      let aborted = false;
      if (meta) {
        this.addEventListener('abort', () => { aborted = true; });
        this.addEventListener('loadend', () => {
          if (aborted || (this.status > 0 && this.status < 400)) return;
          emit({ type: 'network', api: 'xhr', method: meta.method, url: new URL(meta.url, location.href).href, status: this.status, duration_ms: Date.now() - t0 });
        });
      }
      return send.apply(this, arguments);
    };
  }
})();
