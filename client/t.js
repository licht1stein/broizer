/*! broizer page client: Figma-style comments for coding agents, plus the
 *  "agent is driving" strip and agent cursor. One dependency-free file, served
 *  by the local daemon:  <script src="http://127.0.0.1:7717/t.js"></script>
 *  (or the bookmarklet on any site). It does nothing unless a page loads it.
 *  Press C (or the comment button), click or drag anywhere, write, Cmd/Ctrl+Enter.
 *  data-* options on the script tag: data-capture ("pins,console,errors,network"),
 *  data-console-levels, data-ui="false", data-hotkey="false", data-enabled="false".
 */
(function broizer() {
  'use strict';

  var VERSION = '0.2.0';
  var REDACTED = '[REDACTED]';

  // ------------------------------------------------------------ scrubbing
  // Mirrors collector/scrub.js (the collector scrubs again on receipt).
  var SECRET_PARAM = /^(?:access[_-]?token|id[_-]?token|refresh[_-]?token|token|auth|authorization|api[_-]?key|apikey|key|secret|client[_-]?secret|password|passwd|pwd|session|sessionid|session[_-]?id|sid|signature|sig|x-amz-signature|x-amz-credential|x-amz-security-token|code|state|jwt|bearer|cookie|csrf|xsrf|otp)$/i;
  var PATTERNS = [
    [/\b(authorization|proxy-authorization)\s*[:=]\s*("?)(?:bearer|basic|token|digest)?\s*[^\s",;]+\2/gi, '$1: ' + REDACTED],
    [/\bbearer\s+[A-Za-z0-9\-._~+/]{8,}=*/gi, 'Bearer ' + REDACTED],
    [/\b(set-cookie|cookie)\s*:\s*[^\n]+/gi, '$1: ' + REDACTED],
    [/\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, REDACTED],
    [/\b(?:sk|pk|rk)-(?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}/g, REDACTED],
    [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
    [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
    [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED],
    [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
    [/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED],
    [/\bglpat-[A-Za-z0-9_-]{20,}/g, REDACTED],
    [/(["']?\b(?:password|passwd|pwd|secret|client_secret|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token)\b["']?\s*[:=]\s*)(["']?)[^\s"'&,;}]+\2/gi, '$1$2' + REDACTED + '$2'],
    [/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1' + REDACTED + '@']
  ];

  function scrubQuery(qs) {
    return qs.split('&').map(function (pair) {
      var i = pair.indexOf('=');
      if (i < 0) return pair;
      var name = pair.slice(0, i);
      try { name = decodeURIComponent(name.replace(/\+/g, ' ')); } catch (e) {}
      return SECRET_PARAM.test(name) ? pair.slice(0, i + 1) + REDACTED : pair;
    }).join('&');
  }

  function scrubString(s) {
    if (typeof s !== 'string' || !s) return s;
    var out = s.replace(/((?:[a-z][a-z0-9+.-]*:\/\/|\/)[^\s"'<>?#]*)(\?[^\s"'<>#]*)?(#[^\s"'<>]*)?/gi, function (m, base, q, frag) {
      var r = base;
      if (q) r += '?' + scrubQuery(q.slice(1));
      if (frag) r += frag.indexOf('=') >= 0 ? '#' + scrubQuery(frag.slice(1)) : frag;
      return r;
    });
    for (var i = 0; i < PATTERNS.length; i++) out = out.replace(PATTERNS[i][0], PATTERNS[i][1]);
    return out;
  }

  function cap(s, n) {
    s = String(s == null ? '' : s);
    return s.length > n ? s.slice(0, n) + '\u2026[+' + (s.length - n) + ']' : s;
  }

  var isErr = function (v) {
    return v instanceof Error || (!!v && typeof v === 'object' && typeof v.message === 'string' && typeof v.stack === 'string');
  };

  // Render one console argument as text, safely (cycles, DOM nodes, errors).
  function formatArg(a, depth) {
    depth = depth || 0;
    if (a === null) return 'null';
    if (a === undefined) return 'undefined';
    var t = typeof a;
    if (t === 'string') return a;
    if (t === 'number' || t === 'boolean' || t === 'bigint' || t === 'symbol') return String(a);
    if (t === 'function') return '[function ' + (a.name || 'anonymous') + ']';
    if (isErr(a)) return (a.name || 'Error') + ': ' + a.message + (a.stack ? '\n' + a.stack : '');
    if (typeof Element !== 'undefined' && a instanceof Element) {
      return '<' + a.tagName.toLowerCase() + (a.id ? '#' + a.id : '') + (typeof a.className === 'string' && a.className ? '.' + a.className.trim().split(/\s+/).join('.') : '') + '>';
    }
    var seen = [];
    try {
      return JSON.stringify(a, function (k, v) {
        if (typeof v === 'bigint') return String(v);
        if (typeof v === 'function') return '[function]';
        if (v && typeof v === 'object') {
          if (seen.indexOf(v) >= 0) return '[Circular]';
          seen.push(v);
          if (typeof Element !== 'undefined' && v instanceof Element) return formatArg(v);
          if (isErr(v)) return formatArg(v);
        }
        return v;
      });
    } catch (e) {
      return Object.prototype.toString.call(a);
    }
  }

  // What a human calls the element a comment is on: 'button “Upgrade to Pro”',
  // not 'button[data-testid="upgrade"]' (the selector stays in the tooltip).
  var KIND = { a: 'link', button: 'button', input: 'field', textarea: 'field', select: 'menu', img: 'image', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', p: 'text', li: 'item', label: 'label', nav: 'menu', svg: 'icon' };
  function elementLabel(d) {
    d = d || {};
    var tag = String(d.tag || '').toLowerCase(), a = d.attrs || {};
    var kind = KIND[tag] || (a.role ? String(a.role) : tag);
    var t = String(d.text || a['aria-label'] || a.placeholder || a.alt || a.name || '').replace(/\s+/g, ' ').trim();
    if (t.length > 32) t = t.slice(0, 31).trim() + '\u2026';
    var base = t ? (kind ? kind + ' ' : '') + '\u201c' + t + '\u201d' : (kind || d.selector || '');
    return d.region ? 'area in ' + base : base;
  }

  var helpers = { version: VERSION, scrubString: scrubString, formatArg: formatArg, cap: cap, elementLabel: elementLabel };

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    if (typeof module === 'object' && module.exports) module.exports = helpers;
    return;
  }
  if (window.__broizer && window.__broizer.installed) return;
  // Injected before the document exists (e.g. a Playwright init script): start once it does.
  if (!document.documentElement) { document.addEventListener('DOMContentLoaded', broizer, { once: true }); return; }
  if (!/^https?:$/.test(location.protocol)) return; // about:blank, file:, extensions
  if (window.top !== window && !(window.__BROIZER_CONFIG)) return; // top document only (Playwright pages are configured explicitly)

  // ---------------------------------------------------------------- config
  var G = window.__BROIZER_CONFIG || {};
  try { delete window.__BROIZER_CONFIG; } catch (e) { window.__BROIZER_CONFIG = undefined; }
  var script = document.currentScript || document.querySelector('script[data-broizer]');
  var ds = (script && script.dataset) || {};
  if (ds.enabled === 'false') return;
  var src = script && script.src ? script.src : '';
  var base = G.base || '';
  // The key (install key from the bookmarklet, or a per-session token in
  // Playwright pages) travels in a header only: never in a URL, where the page
  // could read it back from performance.getEntries().
  var key = G.k || ds.key || '';
  try {
    if (!base) base = src ? new URL(src).origin : 'http://127.0.0.1:7717';
  } catch (e) { base = base || 'http://127.0.0.1:7717'; }
  if (script && key && script.parentNode) { script.removeAttribute('data-key'); script.parentNode.removeChild(script); }
  var SESSION = G.session || '';
  var capture = String(G.capture || ds.capture || 'pins,console,errors,network').split(',').map(function (s) { return s.trim(); });
  var has = function (k) { return capture.indexOf(k) >= 0; };
  var levels = String(ds.consoleLevels || 'log,info,warn,error').split(',');
  var keyHeaders = function (h) { h = h || {}; if (key) h['x-broizer-key'] = key; return h; };

  var tab;
  try { tab = sessionStorage.getItem('broizer:tab'); } catch (e) {}
  if (!tab) {
    tab = 't_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    try { sessionStorage.setItem('broizer:tab', tab); } catch (e) {}
  }
  var seq = 0;
  var origFetch = window.fetch ? window.fetch.bind(window) : null;
  var busy = false;
  var state = { installed: true, version: VERSION, tab: tab, base: base, session: SESSION };
  window.__broizer = state;

  var LOOP = { 'localhost': 1, '127.0.0.1': 1, '[::1]': 1, '0.0.0.0': 1 };
  var normOrigin = function (u) {
    try { var x = new URL(u, location.href); return x.protocol + '//' + (LOOP[x.hostname] ? 'localhost' : x.hostname) + (x.port ? ':' + x.port : ''); } catch (e) { return ''; }
  };
  var pageKey = function () { return normOrigin(location.href) + location.pathname; };
  var isOwnUrl = function (u) { try { return new URL(u, location.href).origin === new URL(base).origin; } catch (e) { return false; } };

  function api(method, path, body) {
    if (!origFetch) return Promise.reject(new Error('no fetch'));
    busy = true;
    var p = origFetch(base + path, body === undefined ? { credentials: 'omit', headers: keyHeaders() } : { method: method, credentials: 'omit', keepalive: JSON.stringify(body).length < 60000, headers: keyHeaders({ 'content-type': 'text/plain;charset=UTF-8' }), body: JSON.stringify(body) });
    busy = false;
    return p.then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j; }); });
  }

  // ----------------------------------------------------------------- queue
  var queue = [];
  var timer = null;
  var dropped = 0;
  function push(ev, now) {
    ev.ts = new Date().toISOString();
    ev.tab = tab;
    ev.seq = ++seq;
    if (SESSION) ev.session = SESSION;
    if (!ev.page) ev.page = scrubString(location.href);
    var s = JSON.stringify(ev);
    if (s.length > 8000) ['message', 'stack', 'body', 'html', 'text'].forEach(function (k) { if (typeof ev[k] === 'string') ev[k] = cap(ev[k], 2000); });
    queue.push(ev);
    while (queue.length > 500) { queue.shift(); dropped++; }
    if (now) return flush();
    if (!timer) timer = setTimeout(function () { timer = null; flush().catch(function () {}); }, 1500);
    return Promise.resolve();
  }
  function flush(beacon) {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!queue.length) return Promise.resolve({});
    var batch = queue.splice(0, 100);
    var body = { events: batch, dropped: dropped };
    dropped = 0;
    if (beacon && key) {
      // sendBeacon can't carry the key header; keepalive fetch survives pagehide too
      try { origFetch(base + '/events', { method: 'POST', credentials: 'omit', keepalive: true, headers: keyHeaders({ 'content-type': 'text/plain;charset=UTF-8' }), body: JSON.stringify(body) }).catch(function () {}); return Promise.resolve({}); } catch (e) {}
    } else if (beacon && navigator.sendBeacon) {
      try { if (navigator.sendBeacon(base + '/events', new Blob([JSON.stringify(body)], { type: 'text/plain;charset=UTF-8' }))) return Promise.resolve({}); } catch (e) {}
    }
    return api('POST', '/events', body).then(function (r) { if (queue.length) flush().catch(function () {}); return r; }, function (e) {
      var pins = batch.filter(function (x) { return x.type === 'pin'; });
      if (pins.length) queue = pins.concat(queue);
      throw e;
    });
  }
  state.flush = function () { return flush(); };
  window.addEventListener('pagehide', function () { flush(true).catch(function () {}); });

  // --------------------------------------------------------------- capture
  function nav(kind) {
    push({ type: 'nav', kind: kind, title: cap(document.title, 200), viewport: { width: innerWidth, height: innerHeight }, user_agent: navigator.userAgent });
    if (typeof registerTab === 'function') registerTab();
  }
  if (has('console') || has('errors') || has('network')) nav('load');
  ['pushState', 'replaceState'].forEach(function (m) {
    var orig = history[m];
    if (typeof orig !== 'function') return;
    history[m] = function () { var r = orig.apply(this, arguments); try { nav(m); onRoute(); } catch (e) {} return r; };
  });
  window.addEventListener('popstate', function () { nav('popstate'); onRoute(); });

  if (has('console')) levels.forEach(function (level) {
    var orig = console[level];
    if (typeof orig !== 'function') return;
    console[level] = function () {
      if (!busy) {
        busy = true;
        try {
          var args = Array.prototype.slice.call(arguments, 0, 10).map(function (a) { return cap(formatArg(a), 2000); });
          push({ type: 'console', level: level, message: cap(args.join(' '), 4000) });
        } catch (e) {}
        busy = false;
      }
      return orig.apply(this, arguments);
    };
  });
  if (has('errors')) {
    window.addEventListener('error', function (e) {
      var t = e.target;
      if (t && t !== window && t.tagName) { push({ type: 'error', kind: 'resource', message: 'failed to load ' + t.tagName.toLowerCase(), url: scrubString(t.src || t.href || '') }); return; }
      push({ type: 'error', kind: 'error', message: cap(e.message || 'error', 2000), source: scrubString(e.filename || ''), line: e.lineno, column: e.colno, stack: e.error && e.error.stack ? cap(String(e.error.stack), 4000) : '' });
    }, true);
    window.addEventListener('unhandledrejection', function (e) {
      var r = e.reason;
      push({ type: 'error', kind: 'unhandledrejection', message: cap(isErr(r) ? r.name + ': ' + r.message : formatArg(r), 2000), stack: r && r.stack ? cap(String(r.stack), 4000) : '' });
    });
  }
  if (has('network')) {
    if (origFetch) window.fetch = function (input, init) {
      var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      var url = typeof input === 'string' ? input : input && input.url ? input.url : String(input);
      var t0 = Date.now();
      var p = origFetch.apply(window, arguments);
      if (busy || isOwnUrl(url)) return p;
      return p.then(function (res) {
        if (!res.ok) push({ type: 'network', api: 'fetch', method: method, url: scrubString(new URL(url, location.href).href), status: res.status, duration_ms: Date.now() - t0 });
        return res;
      }, function (err) {
        if (!(err && err.name === 'AbortError')) push({ type: 'network', api: 'fetch', method: method, url: scrubString(String(url)), status: 0, error: cap(String(err && err.message || err), 300) });
        throw err;
      });
    };
    if (window.XMLHttpRequest) {
      var XP = XMLHttpRequest.prototype, oOpen = XP.open, oSend = XP.send;
      XP.open = function (m, u) { this.__tt = { method: String(m || 'GET').toUpperCase(), url: String(u) }; return oOpen.apply(this, arguments); };
      XP.send = function () {
        var x = this, meta = x.__tt, t0 = Date.now(), aborted = false;
        if (meta && !isOwnUrl(meta.url)) {
          x.addEventListener('abort', function () { aborted = true; });
          x.addEventListener('loadend', function () {
            if (aborted || (x.status > 0 && x.status < 400)) return;
            push({ type: 'network', api: 'xhr', method: meta.method, url: scrubString(new URL(meta.url, location.href).href), status: x.status, duration_ms: Date.now() - t0 });
          });
        }
        return oSend.apply(this, arguments);
      };
    }
  }

  // ------------------------------------------------------ element details
  var cssEsc = function (s) { return window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&'); };
  function selectorFor(node) {
    if (!(node instanceof Element)) return '';
    if (node === document.body) return 'body';
    if (node.id && document.querySelectorAll('#' + cssEsc(node.id)).length === 1) return '#' + cssEsc(node.id);
    var attrs = ['data-testid', 'data-test', 'data-cy', 'name', 'aria-label'];
    for (var i = 0; i < attrs.length; i++) {
      var v = node.getAttribute(attrs[i]);
      if (v) {
        var sel = node.tagName.toLowerCase() + '[' + attrs[i] + '="' + v.replace(/"/g, '\\"') + '"]';
        try { if (document.querySelectorAll(sel).length === 1) return sel; } catch (e) {}
      }
    }
    var parts = [], cur = node;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && cur !== document.body) {
      if (cur.id) { parts.unshift('#' + cssEsc(cur.id)); break; }
      var part = cur.tagName.toLowerCase(), par = cur.parentElement;
      if (par) {
        var tg = cur.tagName, same = Array.prototype.filter.call(par.children, function (c) { return c.tagName === tg; });
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      cur = cur.parentElement;
    }
    return parts.join(' > ') || 'body';
  }
  function componentsFor(el) {
    try {
      for (var n = el; n; n = n.parentElement) {
        for (var k in n) if (k.indexOf('__reactFiber$') === 0) {
          var out = [], src = null;
          for (var f = n[k], i = 0; f && i < 200 && out.length < 12; f = f.return, i++) {
            var t = f.type, nm = typeof t === 'function' ? (t.displayName || t.name) : t && typeof t === 'object' ? (t.displayName || (t.render && (t.render.displayName || t.render.name))) : null;
            if (nm && out[out.length - 1] !== nm) out.push(nm);
            if (!src && f._debugSource) src = { file: f._debugSource.fileName, line: f._debugSource.lineNumber };
          }
          return { framework: 'react', components: out, source: src };
        }
        if (n.__vueParentComponent) {
          var vs = [];
          for (var c = n.__vueParentComponent; c && vs.length < 12; c = c.parent) { var tt = c.type || {}; var vn = tt.name || tt.__name; if (vn) vs.push(vn); }
          return { framework: 'vue', components: vs, source: n.__vueParentComponent.type && n.__vueParentComponent.type.__file ? { file: n.__vueParentComponent.type.__file } : null };
        }
      }
    } catch (e) {}
    return null;
  }
  function describe(el) {
    var r = el.getBoundingClientRect();
    var secret = el.tagName === 'INPUT' && /password/i.test(el.type || '');
    var a = {};
    ['id', 'class', 'role', 'name', 'type', 'href', 'alt', 'aria-label', 'data-testid', 'placeholder'].forEach(function (k) { var v = el.getAttribute(k); if (v) a[k] = cap(v, 200); });
    var cs = getComputedStyle(el), st = {};
    ['display', 'position', 'color', 'background-color', 'font-size', 'font-weight', 'margin', 'padding', 'width', 'height'].forEach(function (k) { st[k] = cs.getPropertyValue(k); });
    return {
      selector: selectorFor(el), tag: el.tagName.toLowerCase(), attrs: a, styles: st, component: componentsFor(el),
      text: secret ? '' : cap(String(el.innerText || el.value || '').replace(/\s+/g, ' ').trim(), 300),
      html: cap(secret ? '' : el.outerHTML || '', 1500),
      rect: { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), width: Math.round(r.width), height: Math.round(r.height) }
    };
  }

  state.selectorFor = selectorFor;
  state.pin = function (comment, el) { return createPin(comment, el || null, null, null); };

  // ------------------------------------------------------------- live link
  var es = null;
  var pins = {}; // id -> pin (this origin)
  var agentsOnline = [];
  var control = false;
  try { control = sessionStorage.getItem('broizer:control') === '1'; } catch (e) {}
  function registerTab() {
    api('POST', '/tabs/' + tab, { url: scrubString(location.href), title: cap(document.title, 200), session: SESSION || null, control: SESSION ? undefined : control }).then(function (r) { if (r.agents) setAgents(r.agents); }, function () {});
  }
  function connectLive() {
    if (!window.EventSource) return;
    // EventSource can't send headers: trade the key for a ticket bound to this
    // origin and tab (useless to anyone else, so fine in a URL).
    if (key && !G.ticket) {
      api('POST', '/ticket', { tab: tab }).then(function (r) { G.ticket = r.ticket; connectLive(); }, function () { setConn(false); setTimeout(connectLive, 5000); });
      return;
    }
    es = new EventSource(base + '/live?tab=' + encodeURIComponent(tab) + (G.ticket ? '&ticket=' + encodeURIComponent(G.ticket) : ''));
    es.onopen = function () { setConn(true); registerTab(); loadPins(); };
    es.onerror = function () { setConn(false); };
    es.onmessage = function (m) {
      var msg;
      try { msg = JSON.parse(m.data); } catch (e) { return; }
      if (msg.type === 'pin') upsert(msg.pin, msg.event);
      else if (msg.type === 'agents') setAgents(msg.agents || []);
      else if (msg.type === 'cmd') runCmd(msg);
    };
  }
  function loadPins() {
    api('GET', '/pins').then(function (r) { (r.pins || []).forEach(function (p) { upsert(p, 'load'); }); }, function () {});
  }

  // ===================================================================== UI
  if (!has('pins') || ds.ui === 'false') return;

  var HOST_ID = '__broizer-host';
  var host = document.createElement('div');
  host.id = HOST_ID;
  host.setAttribute('data-broizer-ui', '');
  host.style.cssText = 'position:fixed;inset:0 auto auto 0;width:0;height:0;z-index:2147483646;';
  var shadow = host.attachShadow({ mode: 'closed' });

  var ICON = {
    comment: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3c4.97 0 9 3.58 9 8s-4.03 8-9 8c-1.3 0-2.54-.24-3.66-.68L3 20l1.3-4.2A7.6 7.6 0 0 1 3 11c0-4.42 4.03-8 9-8z"/></svg>',
    list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/></svg>',
    wheel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M5 3l14 9-6 1.5L10 20z"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5.5 11.5L12 5l6.5 6.5"/></svg>',
    undo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/></svg>',
    cursor: '<svg viewBox="0 0 24 24"><path d="M4 2.5l15 8.2-6.6 1.6-3 6.6z" fill="currentColor" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>'
  };

  shadow.innerHTML = '<style>' + [
    ':host{all:initial}',
    '*{box-sizing:border-box}',
    '.ui,.layer{--bg:#ffffff;--bg2:#f4f4f6;--fg:#17171c;--muted:#6e6e7a;--line:rgba(17,17,26,.10);--accent:#7c5cff;--accent2:#6a48ff;--amber:#f59e0b;--green:#16a34a;--shadow:0 10px 30px rgba(17,17,26,.16),0 2px 6px rgba(17,17,26,.08);',
    'font:13px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--fg);-webkit-font-smoothing:antialiased}',
    '@media (prefers-color-scheme:dark){.ui,.layer{--bg:#1c1c22;--bg2:#26262e;--fg:#f2f2f5;--muted:#9d9dab;--line:rgba(255,255,255,.10);--shadow:0 12px 34px rgba(0,0,0,.55),0 2px 6px rgba(0,0,0,.35)}}',
    'button{font:inherit;color:inherit;border:0;background:none;cursor:pointer;padding:0}',
    'svg{width:18px;height:18px;display:block}',
    /* toolbar */
    '.tb{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);display:flex;align-items:center;gap:2px;padding:5px;border-radius:14px;background:var(--bg);box-shadow:var(--shadow);border:1px solid var(--line);animation:up .35s cubic-bezier(.2,.9,.3,1.2)}',
    '.tb button{height:34px;min-width:34px;padding:0 9px;border-radius:10px;display:flex;align-items:center;gap:6px;color:var(--muted);transition:background .15s,color .15s}',
    '.tb button:hover{background:var(--bg2);color:var(--fg)}.tb button.on{background:var(--accent);color:#fff}',
    '.tb .sep{width:1px;height:20px;background:var(--line);margin:0 4px}',
    '.tb .count{font-weight:600;font-variant-numeric:tabular-nums}',
    '.kbd{font:11px ui-monospace,Menlo,monospace;padding:1px 5px;border-radius:5px;background:var(--bg2);color:var(--muted)}.on .kbd{background:rgba(255,255,255,.22);color:#fff}',
    '.presence{display:flex;align-items:center;padding:0 6px 0 4px}.presence .av{width:24px;height:24px;font-size:10px;margin-left:-6px;border:2px solid var(--bg)}.presence .av:first-child{margin-left:0}',
    '.dot{width:7px;height:7px;border-radius:50%;background:#a1a1aa;margin:0 6px}.dot.live{background:var(--green);box-shadow:0 0 0 3px rgba(22,163,74,.18)}',
    /* avatars */
    '.av{flex:none;width:26px;height:26px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:11px;color:#fff;letter-spacing:.02em}',
    /* pins */
    '.layer{position:fixed;inset:0;pointer-events:none}',
    '.pin{position:fixed;left:0;top:0;width:30px;height:30px;margin:-30px 0 0 0;border-radius:50% 50% 50% 4px;background:var(--accent);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:12px;box-shadow:0 4px 12px rgba(17,17,26,.28);border:2px solid #fff;pointer-events:auto;cursor:pointer;transform-origin:0 100%;animation:drop .38s cubic-bezier(.2,1.4,.4,1);transition:background .25s,opacity .25s,box-shadow .2s;will-change:transform}',
    '.pin:hover{box-shadow:0 6px 18px rgba(17,17,26,.35)}',
    '.pin.claimed{background:var(--amber)}.pin.claimed::after{content:"";position:absolute;inset:-6px;border-radius:inherit;border:2px solid var(--amber);opacity:.6;animation:ring 1.6s ease-out infinite}',
    '.pin.resolved{background:var(--green);opacity:.55}.pin.active{box-shadow:0 0 0 4px rgba(124,92,255,.35),0 6px 18px rgba(17,17,26,.35)}',
    '.pin.draft{background:var(--accent2)}',
    '.region{position:fixed;left:0;top:0;border:2px dashed var(--accent);background:rgba(124,92,255,.08);border-radius:6px;pointer-events:none}',
    '.hover-box{position:fixed;display:none;border:2px solid var(--accent);border-radius:5px;background:rgba(124,92,255,.08);box-shadow:0 0 0 4px rgba(124,92,255,.12);pointer-events:none;transition:all .08s}',
    '.drag{position:fixed;display:none;border:1.5px solid var(--accent);background:rgba(124,92,255,.10);border-radius:6px;pointer-events:none}',
    /* bubble */
    '.bubble{position:fixed;width:320px;max-width:calc(100vw - 16px);background:var(--bg);border:1px solid var(--line);border-radius:14px;box-shadow:var(--shadow);pointer-events:auto;animation:pop .22s cubic-bezier(.2,.9,.3,1.15);overflow:hidden}',
    '.bh{display:flex;align-items:center;gap:8px;padding:9px 10px 8px 12px;border-bottom:1px solid var(--line)}',
    '.bh .t{flex:1;min-width:0;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.bh .t span{color:var(--muted);font-weight:400}',
    '.ib{width:28px;height:28px;border-radius:8px;display:flex;align-items:center;justify-content:center;color:var(--muted)}.ib:hover{background:var(--bg2);color:var(--fg)}.ib.ok:hover{color:var(--green)}',
    '.msgs{max-height:300px;overflow:auto;padding:4px 0}',
    '.m{display:flex;gap:9px;padding:8px 12px}.m.new{animation:fade .5s ease}',
    '.m .b{min-width:0;flex:1}.m .n{font-weight:600}.m .n time{font-weight:400;color:var(--muted);margin-left:6px;font-size:12px}',
    '.m .x{white-space:pre-wrap;word-wrap:break-word;margin-top:1px}',
    '.sys{display:flex;align-items:center;gap:6px;padding:4px 12px 4px 47px;color:var(--muted);font-size:12px}.sys.new{animation:fade .5s ease}.sys i{width:6px;height:6px;border-radius:50%;background:var(--amber)}.sys.resolved i{background:var(--green)}',
    '.comp{display:flex;align-items:flex-end;gap:6px;padding:8px 8px 8px 12px;border-top:1px solid var(--line)}',
    '.comp textarea{flex:1;resize:none;border:0;outline:0;background:transparent;color:var(--fg);font:inherit;min-height:20px;max-height:140px;padding:5px 0}',
    '.comp textarea::placeholder{color:var(--muted)}',
    '.post{width:30px;height:30px;border-radius:50%;background:var(--accent);color:#fff;display:flex;align-items:center;justify-content:center;opacity:.35;transition:opacity .15s,transform .15s}.post.ready{opacity:1}.post.ready:hover{transform:scale(1.06)}',
    '.post svg{width:16px;height:16px}',
    '.hint{padding:0 12px 8px;color:var(--muted);font-size:11px}',
    /* preview */
    '.preview{position:fixed;max-width:260px;padding:8px 10px;border-radius:10px;background:var(--bg);border:1px solid var(--line);box-shadow:var(--shadow);pointer-events:none;animation:fade .15s ease}',
    '.preview b{display:block;font-size:12px;margin-bottom:2px}.preview .muted{color:var(--muted);font-size:12px}',
    /* panel */
    '.panel{position:fixed;top:12px;right:12px;bottom:12px;width:340px;max-width:calc(100vw - 24px);background:var(--bg);border:1px solid var(--line);border-radius:16px;box-shadow:var(--shadow);display:flex;flex-direction:column;transform:translateX(calc(100% + 24px));transition:transform .3s cubic-bezier(.2,.9,.3,1);pointer-events:auto}',
    '.panel.open{transform:none}',
    '.ph{display:flex;align-items:center;gap:8px;padding:12px 10px 10px 16px}.ph h3{all:unset;flex:1;font-weight:700;font-size:15px}',
    '.seg{display:flex;margin:0 14px 8px;padding:3px;border-radius:10px;background:var(--bg2)}.seg button{flex:1;height:28px;border-radius:8px;color:var(--muted);font-weight:600}.seg button.on{background:var(--bg);color:var(--fg);box-shadow:0 1px 3px rgba(0,0,0,.12)}',
    '.list{flex:1;overflow:auto;padding:4px 8px 10px}',
    '.it{display:flex;gap:10px;padding:10px 8px;border-radius:10px;cursor:pointer;transition:background .12s}.it:hover{background:var(--bg2)}',
    '.it .num{flex:none;width:24px;height:24px;border-radius:50% 50% 50% 3px;background:var(--accent);color:#fff;font-weight:700;font-size:11px;display:flex;align-items:center;justify-content:center}',
    '.it .num.claimed{background:var(--amber)}.it .num.resolved{background:var(--green)}',
    '.it .c{min-width:0;flex:1}.it .c .x{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
    '.it .meta{color:var(--muted);font-size:12px;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.chip{display:inline-flex;align-items:center;gap:4px;padding:0 7px;height:18px;border-radius:999px;font-size:11px;font-weight:600;background:var(--bg2);color:var(--muted)}.chip.claimed{background:rgba(245,158,11,.16);color:#b45309}.chip.resolved{background:rgba(22,163,74,.14);color:var(--green)}',
    '.empty{padding:30px 16px;text-align:center;color:var(--muted)}',
    /* drive strip + agent cursor */
    '.strip{position:fixed;top:10px;left:50%;transform:translate(-50%,-140%);visibility:hidden;display:flex;align-items:center;gap:10px;padding:6px 6px 6px 12px;border-radius:12px;background:#17171c;color:#f2f2f5;box-shadow:0 10px 30px rgba(0,0,0,.35);transition:transform .35s cubic-bezier(.2,.9,.3,1.1),visibility 0s .35s;pointer-events:auto;font-weight:500;white-space:nowrap}',
    '.ui.acting,.ui.acting *{pointer-events:none!important}',
    '.strip.show{transform:translate(-50%,0);visibility:visible;transition:transform .35s cubic-bezier(.2,.9,.3,1.1)}.strip .pulse{width:8px;height:8px;border-radius:50%;background:#34d399;box-shadow:0 0 0 0 rgba(52,211,153,.6);animation:pulse 1.6s infinite}',
    '.strip.paused .pulse{background:#f59e0b;animation:none}.strip .what{color:#a1a1aa;max-width:38vw;overflow:hidden;text-overflow:ellipsis}',
    '.strip button{height:28px;padding:0 12px;border-radius:8px;background:rgba(255,255,255,.12);font-weight:600}.strip button:hover{background:rgba(255,255,255,.2)}.strip button.stop{background:#ef4444;color:#fff}.strip button.stop:hover{background:#dc2626}',
    '.spin{width:12px;height:12px;border-radius:50%;border:2px solid rgba(255,255,255,.25);border-top-color:#fff;animation:spin .7s linear infinite;display:none}.busy .spin{display:block}',
    '.acur{position:fixed;left:0;top:0;pointer-events:none;transition:transform .42s cubic-bezier(.3,.7,.2,1),opacity .3s;opacity:0;color:#7c5cff;filter:drop-shadow(0 2px 4px rgba(0,0,0,.3))}',
    '.acur svg{width:22px;height:22px}.acur .tag{position:absolute;left:16px;top:18px;padding:2px 8px;border-radius:999px;background:#7c5cff;color:#fff;font-size:11px;font-weight:600;white-space:nowrap}',
    '.aring{position:fixed;border:2px solid #7c5cff;border-radius:6px;box-shadow:0 0 0 4px rgba(124,92,255,.18);pointer-events:none;opacity:0;transition:all .3s ease}',
    '.ripple{position:fixed;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;background:rgba(124,92,255,.5);pointer-events:none;animation:rip .6s ease-out forwards}',
    '.toast{position:fixed;z-index:3;left:50%;bottom:72px;transform:translateX(-50%);padding:8px 12px;border-radius:10px;background:#17171c;color:#fff;box-shadow:var(--shadow);animation:up .25s ease;pointer-events:none}',
    '@keyframes drop{0%{transform:scale(.2) rotate(-20deg);opacity:0}100%{transform:none;opacity:1}}',
    '@keyframes pop{0%{transform:scale(.94) translateY(4px);opacity:0}100%{transform:none;opacity:1}}',
    '@keyframes up{0%{transform:translate(-50%,10px);opacity:0}100%{transform:translate(-50%,0);opacity:1}}',
    '@keyframes fade{0%{opacity:0;transform:translateY(3px)}100%{opacity:1;transform:none}}',
    '@keyframes ring{0%{transform:scale(.9);opacity:.7}100%{transform:scale(1.35);opacity:0}}',
    '@keyframes pulse{0%{box-shadow:0 0 0 0 rgba(52,211,153,.6)}70%{box-shadow:0 0 0 8px rgba(52,211,153,0)}100%{box-shadow:0 0 0 0 rgba(52,211,153,0)}}',
    '@keyframes spin{to{transform:rotate(360deg)}}',
    '@keyframes rip{to{transform:scale(4);opacity:0}}',
    '@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}'
  ].join('') + '</style>' +
    '<div class="ui">' +
    '<div class="layer"><div class="hover-box"></div><div class="drag"></div><div class="pins"></div></div>' +
    '<div class="strip"><span class="pulse"></span><span class="who"></span><span class="what"></span><span class="spin"></span><button class="sbtn"></button></div>' +
    '<div class="aring"></div><div class="acur">' + ICON.cursor + '<span class="tag"></span></div>' +
    '<div class="panel"><div class="ph"><h3>Comments</h3><button class="ib pclose" title="Close">' + ICON.close + '</button></div>' +
    '<div class="seg"><button data-f="open" class="on">Open</button><button data-f="resolved">Resolved</button><button data-f="all">All</button></div><div class="list"></div></div>' +
    '<div class="tb"><button class="bc" title="Comment (C)">' + ICON.comment + '<span class="kbd">C</span></button>' +
    '<button class="bl" title="All comments">' + ICON.list + '<span class="count">0</span></button><span class="sep"></span>' +
    '<span class="dot" title="broizer daemon"></span><span class="presence"></span>' +
    (SESSION ? '' : '<button class="bd" title="Let agents drive this tab">' + ICON.wheel + '</button>') + '</div>' +
    '</div>';

  var $ = function (s) { return shadow.querySelector(s); };
  var E = {
    ui: $('.ui'), layer: $('.layer'), pinsLayer: $('.pins'), hover: $('.hover-box'), drag: $('.drag'), tb: $('.tb'), bc: $('.bc'), bl: $('.bl'), count: $('.count'),
    dot: $('.dot'), presence: $('.presence'), bd: $('.bd'), panel: $('.panel'), list: $('.list'), strip: $('.strip'), who: $('.who'), what: $('.what'), sbtn: $('.sbtn'),
    acur: $('.acur'), atag: $('.acur .tag'), aring: $('.aring')
  };
  var ui = { commenting: false, openId: null, draft: null, filter: 'open', panel: false, markers: {}, els: {}, seen: {} };

  var mount = function () { if (!host.isConnected) (document.body || document.documentElement).appendChild(host); };
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
  new MutationObserver(function () { if (!host.isConnected) mount(); }).observe(document.documentElement, { childList: true, subtree: false });
  var ours = function (n) { return n === host; };

  // cursor style lives in the page (the comment cursor must apply to page elements)
  var curStyle = document.createElement('style');
  curStyle.id = '__broizer-cursor';
  curStyle.textContent = 'html[data-broizer-commenting],html[data-broizer-commenting] *{cursor:url("data:image/svg+xml,' +
    encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28"><path d="M3 25V12a9 9 0 1 1 9 9H3z" fill="#7c5cff" stroke="#fff" stroke-width="2"/><path d="M9 11.5h7M9 15h4.5" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/></svg>') +
    '") 3 25,crosshair!important;user-select:none!important}';

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function hue(s) { var h = 0; for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360; return h; }
  function avatar(name, human) {
    var a = el('span', 'av');
    if (human) { a.textContent = 'You'.charAt(0); a.style.background = '#3f3f46'; return a; }
    var parts = String(name || 'agent').split('@')[0].split(/[-_\s.]+/).filter(Boolean);
    a.textContent = ((parts[0] || 'a').charAt(0) + (parts[1] || '').charAt(0)).toUpperCase();
    a.style.background = 'hsl(' + hue(String(name)) + ' 62% 52%)';
    a.title = name;
    return a;
  }
  function ago(iso) {
    var s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
    return s < 45 ? 'now' : s < 3600 ? Math.round(s / 60) + 'm' : s < 86400 ? Math.round(s / 3600) + 'h' : Math.round(s / 86400) + 'd';
  }
  function toast(msg) {
    var t = el('div', 'toast', msg);
    E.ui.appendChild(t);
    setTimeout(function () { t.remove(); }, 2200);
  }
  function setConn(on) { E.dot.classList.toggle('live', on); E.dot.title = on ? 'Connected to broizer' : 'broizer daemon not reachable at ' + base; }
  function setAgents(list) {
    agentsOnline = list;
    E.presence.textContent = '';
    list.slice(0, 3).forEach(function (n) { E.presence.appendChild(avatar(n)); });
    E.presence.title = list.length ? list.join(', ') + ' listening' : 'No agent connected';
  }

  // ------------------------------------------------------- comment mode
  function setCommenting(on) {
    ui.commenting = on;
    E.bc.classList.toggle('on', on);
    if (on) {
      document.documentElement.setAttribute('data-broizer-commenting', '');
      if (!curStyle.isConnected) (document.head || document.documentElement).appendChild(curStyle);
      // Pressing C with the pointer already on the target: outline it now, not on the next move.
      var t0 = lastPt && under(lastPt.x, lastPt.y);
      if (t0 && t0 !== document.body && !ours(t0)) boxTo(E.hover, t0.getBoundingClientRect());
    }
    else { document.documentElement.removeAttribute('data-broizer-commenting'); E.hover.style.display = 'none'; }
  }
  function under(x, y) {
    var prev = host.style.display;
    host.style.display = 'none';
    var t = document.elementFromPoint(x, y);
    host.style.display = prev;
    return t && t !== document.documentElement ? t : document.body;
  }
  function boxTo(node, r) { node.style.display = 'block'; node.style.left = r.left + 'px'; node.style.top = r.top + 'px'; node.style.width = r.width + 'px'; node.style.height = r.height + 'px'; }

  var down = null;
  var lastPt = null;
  document.addEventListener('pointermove', function (e) {
    lastPt = { x: e.clientX, y: e.clientY };
    if (!ui.commenting || ours(e.target)) return;
    if (down) {
      var dx = e.clientX - down.x, dy = e.clientY - down.y;
      if (Math.abs(dx) + Math.abs(dy) > 6) down.dragging = true;
      if (down.dragging) { E.hover.style.display = 'none'; boxTo(E.drag, { left: Math.min(e.clientX, down.x), top: Math.min(e.clientY, down.y), width: Math.abs(dx), height: Math.abs(dy) }); }
      return;
    }
    var t = under(e.clientX, e.clientY);
    if (t && t !== document.body) boxTo(E.hover, t.getBoundingClientRect()); else E.hover.style.display = 'none';
  }, true);
  var swallow = function (e) { if (ui.commenting && !ours(e.target)) { e.preventDefault(); e.stopPropagation(); if (e.stopImmediatePropagation) e.stopImmediatePropagation(); } };
  document.addEventListener('pointerdown', function (e) { if (!ui.commenting || ours(e.target) || e.button !== 0) return; swallow(e); down = { x: e.clientX, y: e.clientY }; }, true);
  ['mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu'].forEach(function (t) { document.addEventListener(t, swallow, true); });
  document.addEventListener('pointerup', function (e) {
    if (!ui.commenting || !down || ours(e.target)) { down = null; return; }
    swallow(e);
    var d = down;
    down = null;
    E.drag.style.display = 'none';
    if (d.dragging) {
      var r = { left: Math.min(e.clientX, d.x), top: Math.min(e.clientY, d.y), right: Math.max(e.clientX, d.x), bottom: Math.max(e.clientY, d.y) };
      var t = under((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      while (t && t !== document.body) { var b = t.getBoundingClientRect(); if (b.left <= r.left && b.top <= r.top && b.right >= r.right && b.bottom >= r.bottom) break; t = t.parentElement; }
      startDraft(t || document.body, r.left, r.top, { w: r.right - r.left, h: r.bottom - r.top });
    } else startDraft(under(e.clientX, e.clientY), e.clientX, e.clientY, null);
  }, true);

  function anchorFor(t, x, y, reg) {
    var b = t.getBoundingClientRect();
    var a = { selector: selectorFor(t), fx: b.width ? (x - b.left) / b.width : 0, fy: b.height ? (y - b.top) / b.height : 0, x: Math.round(x + scrollX), y: Math.round(y + scrollY) };
    var region = reg ? { fw: b.width ? reg.w / b.width : 0, fh: b.height ? reg.h / b.height : 0, w: Math.round(reg.w), h: Math.round(reg.h) } : null;
    return { anchor: a, region: region };
  }

  function startDraft(t, x, y, reg) {
    setCommenting(false);
    closeBubble();
    var ar = anchorFor(t, x, y, reg);
    ui.draft = { id: '__draft', number: '', status: 'draft', anchor: ar.anchor, region: ar.region, page_key: pageKey(), thread: [], _el: t };
    ui.els.__draft = t;
    renderMarkers();
    openBubble('__draft');
  }

  function createPin(comment, target, anchor, region) {
    var t = target || document.body;
    var ar = anchor ? { anchor: anchor, region: region } : anchorFor(t, t.getBoundingClientRect().left + 8, t.getBoundingClientRect().top + 8, null);
    var d = describe(t);
    var id = 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    var ev = { type: 'pin', id: id, comment: cap(comment, 4000), url: scrubString(location.href), title: cap(document.title, 200), anchor: ar.anchor, region: ar.region, viewport: { width: innerWidth, height: innerHeight, dpr: window.devicePixelRatio || 1 } };
    for (var k in d) ev[k] = d[k];
    try { var sel = String(window.getSelection()); if (sel) ev.selection = cap(sel, 500); } catch (e) {}
    push(ev);
    return flush().then(function (r) { (r.pins || []).forEach(function (p) { upsert(p, 'created'); }); return id; });
  }

  // ------------------------------------------------------------ markers
  function pinsHere() {
    var pk = pageKey(), out = [];
    for (var id in pins) if (pins[id].page_key === pk && (ui.filter !== 'open' || pins[id].status !== 'resolved' || ui.openId === id)) out.push(pins[id]);
    if (ui.draft) out.push(ui.draft);
    return out;
  }
  function locate(p) {
    var a = p.anchor || {};
    var t = ui.els[p.id];
    if (!t || !t.isConnected) { t = null; try { t = a.selector ? document.querySelector(a.selector) : null; } catch (e) {} ui.els[p.id] = t; }
    if (t) {
      var b = t.getBoundingClientRect();
      if (b.width || b.height) return { x: b.left + (a.fx || 0) * b.width, y: b.top + (a.fy || 0) * b.height, w: p.region ? p.region.fw * b.width : 0, h: p.region ? p.region.fh * b.height : 0 };
    }
    return { x: (a.x || 0) - scrollX, y: (a.y || 0) - scrollY, w: p.region ? p.region.w : 0, h: p.region ? p.region.h : 0 };
  }
  function renderMarkers() {
    var want = {};
    pinsHere().forEach(function (p) {
      want[p.id] = 1;
      var m = ui.markers[p.id];
      if (!m) {
        m = { pin: el('div', 'pin'), region: p.region ? el('div', 'region') : null };
        if (m.region) E.pinsLayer.appendChild(m.region);
        E.pinsLayer.appendChild(m.pin);
        m.pin.addEventListener('click', function (e) { e.stopPropagation(); ui.openId === p.id ? closeBubble() : openBubble(p.id); });
        m.pin.addEventListener('mouseenter', function () { showPreview(p.id); });
        m.pin.addEventListener('mouseleave', hidePreview);
        ui.markers[p.id] = m;
      }
      var cur = p.id === '__draft' ? ui.draft : pins[p.id];
      m.pin.className = 'pin ' + (cur.status || '') + (ui.openId === p.id ? ' active' : '');
      if (cur.status === 'resolved') m.pin.innerHTML = ICON.check;
      else if (cur.status === 'claimed' && cur.claimed_by) m.pin.textContent = avatar(cur.claimed_by).textContent;
      else m.pin.textContent = cur.number || '';
    });
    for (var id in ui.markers) if (!want[id]) { ui.markers[id].pin.remove(); if (ui.markers[id].region) ui.markers[id].region.remove(); delete ui.markers[id]; }
    position();
  }
  function position() {
    for (var id in ui.markers) {
      var p = id === '__draft' ? ui.draft : pins[id];
      if (!p) continue;
      var at = locate(p), m = ui.markers[id];
      m.pin.style.left = Math.round(at.x) + 'px'; m.pin.style.top = Math.round(at.y) + 'px';
      m.at = at;
      if (m.region) { m.region.style.left = Math.round(at.x) + 'px'; m.region.style.top = Math.round(at.y) + 'px'; m.region.style.width = at.w + 'px'; m.region.style.height = at.h + 'px'; }
    }
    if (ui.openId && ui.bubble && ui.markers[ui.openId]) placeBubble();
  }
  var raf = 0;
  var schedule = function () { if (!raf) raf = requestAnimationFrame(function () { raf = 0; position(); }); };
  window.addEventListener('scroll', schedule, true);
  window.addEventListener('resize', schedule);
  new MutationObserver(schedule).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style'] });

  function showPreview(id) {
    hidePreview();
    if (ui.openId === id || id === '__draft') return;
    var p = pins[id], m = ui.markers[id];
    if (!p || !m || !m.at) return;
    var v = el('div', 'preview');
    var last = (p.thread || []).filter(function (t) { return t.from !== 'system'; }).slice(-1)[0];
    v.appendChild(el('b', '', '#' + p.number + ' · ' + (p.status === 'claimed' ? (p.claimed_by + ' is on it') : p.status === 'resolved' ? 'Resolved' : 'Open')));
    v.appendChild(el('div', '', cap(p.comment, 120)));
    if (last && last.from !== 'human') v.appendChild(el('div', 'muted', last.author + ': ' + cap(last.message, 80)));
    v.style.left = Math.min(innerWidth - 270, m.at.x + 36) + 'px';
    v.style.top = Math.max(8, m.at.y - 34) + 'px';
    E.ui.appendChild(v);
    ui.preview = v;
  }
  function hidePreview() { if (ui.preview) { ui.preview.remove(); ui.preview = null; } }

  // ------------------------------------------------------------- bubble
  function closeBubble() {
    if (ui.bubble) ui.bubble.remove();
    ui.bubble = null;
    var was = ui.openId;
    ui.openId = null;
    if (was === '__draft') { ui.draft = null; delete ui.els.__draft; }
    renderMarkers();
  }
  function placeBubble() {
    var m = ui.markers[ui.openId];
    if (!m || !m.at) return;
    var w = ui.bubble.offsetWidth || 320, h = ui.bubble.offsetHeight || 160;
    var x = m.at.x + 40, y = m.at.y - 30;
    if (x + w > innerWidth - 8) x = Math.max(8, m.at.x - w - 12);
    y = Math.max(8, Math.min(innerHeight - h - 8, y));
    ui.bubble.style.left = x + 'px';
    ui.bubble.style.top = y + 'px';
  }
  function message(t, fresh) {
    if (t.from === 'system') {
      var s = el('div', 'sys ' + (t.kind || '') + (fresh ? ' new' : ''));
      s.appendChild(el('i'));
      s.appendChild(el('span', '', t.message + ' · ' + ago(t.at)));
      return s;
    }
    var m = el('div', 'm' + (fresh ? ' new' : ''));
    m.appendChild(avatar(t.author, t.from === 'human'));
    var b = el('div', 'b');
    var n = el('div', 'n', t.from === 'human' ? 'You' : t.author);
    var tm = el('time', '', ago(t.at));
    n.appendChild(tm);
    b.appendChild(n);
    b.appendChild(el('div', 'x', t.message));
    m.appendChild(b);
    return m;
  }
  function openBubble(id) {
    hidePreview();
    if (ui.bubble) ui.bubble.remove();
    if (ui.openId === '__draft' && id !== '__draft') { ui.draft = null; }
    ui.openId = id;
    var p = id === '__draft' ? ui.draft : pins[id];
    var b = el('div', 'bubble');
    var hd = el('div', 'bh');
    var title = el('div', 't', id === '__draft' ? 'New comment ' : '#' + p.number + ' ');
    var sel = p.selector || (p.anchor && p.anchor.selector) || '';
    var info = id === '__draft' && ui.els.__draft ? describe(ui.els.__draft) : p;
    var lab = el('span', '', elementLabel({ tag: info.tag, attrs: info.attrs, text: info.text, selector: sel, region: p.region }) || sel);
    lab.title = sel;
    title.appendChild(lab);
    hd.appendChild(title);
    if (id !== '__draft') {
      var rb = el('button', 'ib ok');
      rb.innerHTML = p.status === 'resolved' ? ICON.undo : ICON.check;
      rb.title = p.status === 'resolved' ? 'Reopen' : 'Resolve';
      rb.addEventListener('click', function () { api('POST', '/pins/' + p.id + '/' + (p.status === 'resolved' ? 'reopen' : 'resolve'), {}).then(function (r) { upsert(r.pin, 'human'); }, function (e) { toast(e.message); }); });
      hd.appendChild(rb);
    }
    var cb = el('button', 'ib');
    cb.innerHTML = ICON.close;
    cb.title = 'Close (Esc)';
    cb.addEventListener('click', closeBubble);
    hd.appendChild(cb);
    b.appendChild(hd);
    var msgs = el('div', 'msgs');
    (p.thread || []).forEach(function (t) { msgs.appendChild(message(t, false)); });
    if (id !== '__draft') ui.seen[id] = (p.thread || []).length;
    if (msgs.childNodes.length) b.appendChild(msgs);
    var comp = el('div', 'comp');
    var ta = el('textarea');
    ta.rows = 1;
    ta.placeholder = id === '__draft' ? 'Add a comment for your agent' : 'Reply';
    var post = el('button', 'post');
    post.innerHTML = ICON.send;
    post.title = 'Post (⌘/Ctrl+Enter)';
    comp.appendChild(ta);
    comp.appendChild(post);
    b.appendChild(comp);
    if (id === '__draft') b.appendChild(el('div', 'hint', '⌘/Ctrl+Enter to post · Esc to cancel'));
    var grow = function () { ta.style.height = 'auto'; ta.style.height = Math.min(140, ta.scrollHeight) + 'px'; post.classList.toggle('ready', !!ta.value.trim()); };
    var submit = function () {
      var text = ta.value.trim();
      if (!text) return;
      if (id === '__draft') {
        var d = ui.draft;
        ui.draft = null;
        ui.openId = null;
        b.remove();
        ui.bubble = null;
        delete ui.els.__draft;
        createPin(text, d._el, d.anchor, d.region).then(function (pid) { renderMarkers(); openBubble(pid); }, function () { toast('Could not reach broizer at ' + base); });
        renderMarkers();
      } else {
        ta.value = '';
        grow();
        api('POST', '/pins/' + p.id + '/reply', { message: text }).then(function (r) { upsert(r.pin, 'human'); }, function (e) { toast(e.message); });
      }
    };
    ta.addEventListener('input', grow);
    ta.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
      if (e.key === 'Escape') { e.preventDefault(); closeBubble(); }
    });
    ['keyup', 'keypress'].forEach(function (t) { ta.addEventListener(t, function (e) { e.stopPropagation(); }); });
    post.addEventListener('click', submit);
    E.ui.appendChild(b);
    ui.bubble = b;
    ui.msgs = msgs;
    renderMarkers();
    placeBubble();
    setTimeout(function () { ta.focus(); msgs.scrollTop = msgs.scrollHeight; }, 30);
  }
  function refreshBubble(id) {
    if (ui.openId !== id || !ui.bubble) return;
    var p = pins[id];
    var seen = ui.seen[id] || 0;
    var msgs = ui.msgs;
    if (!msgs.isConnected) { ui.bubble.insertBefore(msgs, ui.bubble.querySelector('.comp')); }
    (p.thread || []).slice(seen).forEach(function (t) { msgs.appendChild(message(t, true)); });
    ui.seen[id] = (p.thread || []).length;
    msgs.scrollTop = msgs.scrollHeight;
    var rb = ui.bubble.querySelector('.ib.ok');
    if (rb) { rb.innerHTML = p.status === 'resolved' ? ICON.undo : ICON.check; rb.title = p.status === 'resolved' ? 'Reopen' : 'Resolve'; }
    placeBubble();
  }

  // -------------------------------------------------------------- panel
  function renderPanel() {
    var all = [], open = 0, res = 0;
    for (var id in pins) { all.push(pins[id]); if (pins[id].status === 'resolved') res++; else open++; }
    E.count.textContent = String(open);
    var segs = shadow.querySelectorAll('.seg button');
    segs[0].textContent = 'Open ' + open;
    segs[1].textContent = 'Resolved ' + res;
    if (!ui.panel) return;
    var list = all.filter(function (p) { return ui.filter === 'all' || (ui.filter === 'resolved' ? p.status === 'resolved' : p.status !== 'resolved'); })
      .sort(function (a, b) { return a.created_at < b.created_at ? 1 : -1; });
    E.list.textContent = '';
    if (!list.length) { E.list.appendChild(el('div', 'empty', ui.filter === 'resolved' ? 'Nothing resolved yet.' : 'No open comments. Press C and click anything.')); return; }
    list.forEach(function (p) {
      var it = el('div', 'it');
      it.appendChild(el('div', 'num ' + p.status, String(p.number)));
      var c = el('div', 'c');
      c.appendChild(el('div', 'x', p.comment));
      var meta = el('div', 'meta');
      var chip = el('span', 'chip ' + p.status, p.status === 'claimed' ? p.claimed_by : p.status === 'resolved' ? 'Resolved' : 'Open');
      meta.appendChild(chip);
      var replies = (p.thread || []).filter(function (t) { return t.from !== 'system'; }).length - 1;
      var path = ''; try { path = new URL(p.url).pathname; } catch (e) {}
      meta.appendChild(document.createTextNode('  ' + (replies > 0 ? replies + (replies === 1 ? ' reply · ' : ' replies · ') : '') + path + ' · ' + ago(p.created_at)));
      c.appendChild(meta);
      it.appendChild(c);
      it.addEventListener('click', function () { jump(p); });
      E.list.appendChild(it);
    });
  }
  function jump(p) {
    if (p.page_key !== pageKey()) { location.href = p.url; return; }
    var t = ui.els[p.id] || (function () { try { return document.querySelector(p.anchor && p.anchor.selector); } catch (e) { return null; } })();
    if (t && t.scrollIntoView) t.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (ui.filter === 'open' && p.status === 'resolved') ui.filter = 'all';
    setTimeout(function () { renderMarkers(); openBubble(p.id); }, 250);
  }
  function togglePanel(on) {
    ui.panel = on === undefined ? !ui.panel : on;
    E.panel.classList.toggle('open', ui.panel);
    E.bl.classList.toggle('on', ui.panel);
    renderPanel();
  }
  shadow.querySelectorAll('.seg button').forEach(function (b) {
    b.addEventListener('click', function () {
      ui.filter = b.getAttribute('data-f');
      shadow.querySelectorAll('.seg button').forEach(function (x) { x.classList.toggle('on', x === b); });
      renderPanel();
      renderMarkers();
    });
  });
  $('.pclose').addEventListener('click', function () { togglePanel(false); });

  // ----------------------------------------------------------- updates
  function upsert(p, event) {
    if (!p) return;
    var prev = pins[p.id];
    if (prev && (prev.rev || 0) > (p.rev || 0)) return; // an older copy arriving late
    pins[p.id] = p;
    if (event === 'created' && (!prev)) ui.seen[p.id] = ui.openId === p.id ? (p.thread || []).length : 0;
    if (prev && prev.status !== p.status && p.status === 'claimed' && event !== 'load') toast(p.claimed_by + ' picked up #' + p.number);
    if (prev && prev.status !== 'resolved' && p.status === 'resolved' && event !== 'load' && event !== 'human') toast('#' + p.number + ' resolved by ' + p.resolved_by);
    renderMarkers();
    renderPanel();
    refreshBubble(p.id);
  }
  function onRoute() { closeBubble(); ui.els = {}; renderMarkers(); }

  // --------------------------------------------------------- toolbar
  E.bc.addEventListener('click', function () { closeBubble(); setCommenting(!ui.commenting); });
  E.bl.addEventListener('click', function () { togglePanel(); });
  if (E.bd) {
    E.bd.addEventListener('click', function () {
      control = !control;
      try { sessionStorage.setItem('broizer:control', control ? '1' : ''); } catch (e) {}
      E.bd.classList.toggle('on', control);
      registerTab();
      drive({ live: control });
      toast(control ? 'Agents may now drive this tab' : 'Agent control off');
    });
    E.bd.classList.toggle('on', control);
  }
  var typing = function (t) { return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)); };
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      if (ui.bubble) { closeBubble(); return; }
      if (ui.commenting) { setCommenting(false); return; }
      if (ui.panel) togglePanel(false);
      return;
    }
    if (ds.hotkey === 'false' || e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || ours(e.target)) return;
    if (e.key === 'c' || e.key === 'C') { e.preventDefault(); closeBubble(); setCommenting(!ui.commenting); }
  }, true);

  // --------------------------------------------- driving: strip + cursor
  var dstate = { agent: '', action: null, paused: false, live: control };
  var fxTimer = 0;
  function fxHide(ms) { clearTimeout(fxTimer); fxTimer = setTimeout(function () { E.acur.style.opacity = '0'; E.aring.style.opacity = '0'; }, ms); }
  function drive(st) {
    var wasActing = !!dstate.action;
    for (var k in st) dstate[k] = st[k];
    // The action is over (and the page may have changed under the cursor):
    // don't leave the agent cursor pointing at where the element used to be.
    if (wasActing && !dstate.action) fxHide(700);
    var showIt = !!(SESSION || dstate.live);
    E.strip.classList.toggle('show', showIt);
    E.strip.classList.toggle('paused', !!dstate.paused);
    E.strip.classList.toggle('busy', !!dstate.action && !dstate.paused);
    // While the agent acts, our strip, toolbar and pins must not take its clicks
    // (Playwright would wait 15 s for an element covered by the strip).
    E.ui.classList.toggle('acting', !!dstate.action && !dstate.paused);
    var who = dstate.agent || (agentsOnline[0] || 'Agent');
    E.who.textContent = dstate.paused ? 'Stopped' : SESSION ? who + ' is driving' : 'Agents may drive this tab';
    E.what.textContent = dstate.paused ? 'the agent will ask before continuing' : dstate.action ? (dstate.label || dstate.action) + '…' : '';
    E.sbtn.textContent = dstate.paused ? 'Resume' : 'Stop';
    E.sbtn.className = 'sbtn' + (dstate.paused ? '' : ' stop');
  }
  E.sbtn.addEventListener('click', function () {
    if (SESSION) {
      var resume = !!dstate.paused;
      api('POST', '/sessions/' + encodeURIComponent(SESSION) + '/' + (resume ? 'resume' : 'stop'), {}).then(function () { drive({ paused: !resume }); }, function (e) { toast(e.message); });
    } else if (E.bd) E.bd.click();
  });
  state.drive = drive;

  function fx(a) {
    var cx = a.x + a.width / 2, cy = a.y + a.height / 2;
    E.acur.style.opacity = '1';
    E.acur.style.transform = 'translate(' + Math.round(cx) + 'px,' + Math.round(cy) + 'px)';
    E.atag.textContent = (a.agent || dstate.agent || 'agent').split('@')[0] + (a.label ? ' · ' + a.label : '');
    boxTo(E.aring, { left: a.x - 3, top: a.y - 3, width: a.width + 6, height: a.height + 6 });
    E.aring.style.opacity = '1';
    if (a.label === 'click') setTimeout(function () { var r = el('div', 'ripple'); r.style.left = cx + 'px'; r.style.top = cy + 'px'; E.ui.appendChild(r); setTimeout(function () { r.remove(); }, 700); }, 400);
    fxHide(2600);
  }
  state.fx = fx;
  drive({});

  // ------------------------------------ live-tab control (synthetic events)
  var refs = {};
  var refN = 0;
  var ROLE = { A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', IMG: 'img', NAV: 'navigation', MAIN: 'main', HEADER: 'banner', FOOTER: 'contentinfo', FORM: 'form', DIALOG: 'dialog', UL: 'list', OL: 'list', LI: 'listitem', TABLE: 'table', LABEL: 'label' };
  function roleOf(n) {
    var r = n.getAttribute('role');
    if (r) return r;
    if (/^H[1-6]$/.test(n.tagName)) return 'heading';
    if (n.tagName === 'INPUT') { var t = (n.type || 'text').toLowerCase(); return t === 'checkbox' ? 'checkbox' : t === 'radio' ? 'radio' : t === 'submit' || t === 'button' ? 'button' : t === 'range' ? 'slider' : 'textbox'; }
    if (n.tagName === 'A' && !n.hasAttribute('href')) return null;
    return ROLE[n.tagName] || (n.isContentEditable && n.parentElement && !n.parentElement.isContentEditable ? 'textbox' : null);
  }
  function nameOf(n) {
    var l = n.getAttribute('aria-label') || n.getAttribute('alt') || n.getAttribute('title') || n.getAttribute('placeholder');
    if (!l && n.id) { var lab = document.querySelector('label[for="' + cssEsc(n.id) + '"]'); if (lab) l = lab.textContent; }
    if (!l && n.tagName !== 'INPUT' && n.tagName !== 'SELECT') l = n.innerText || n.textContent;
    return cap(String(l || '').replace(/\s+/g, ' ').trim(), 80);
  }
  function visible(n) { var r = n.getBoundingClientRect(); if (!r.width && !r.height) return false; var s = getComputedStyle(n); return s.visibility !== 'hidden' && s.display !== 'none'; }
  function snapshot() {
    refs = {};
    refN = 0;
    var lines = ['- document "' + cap(document.title, 80) + '" (' + location.href + ')'];
    (function walk(n, depth) {
      for (var c = n.firstElementChild; c; c = c.nextElementSibling) {
        if (c === host || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(c.tagName) || !visible(c)) continue;
        var role = roleOf(c);
        if (role) {
          var id = 'e' + (++refN);
          refs[id] = c;
          var extra = '';
          if (role === 'heading') extra += ' [level=' + c.tagName.charAt(1) + ']';
          if (role === 'textbox' && 'value' in c) extra += ': ' + JSON.stringify(cap(/password/i.test(c.type || '') ? '••••' : c.value || '', 80));
          if (role === 'checkbox' || role === 'radio') extra += c.checked ? ' [checked]' : '';
          if (c.disabled) extra += ' [disabled]';
          var nm = role === 'list' || role === 'form' || role === 'main' || role === 'navigation' ? '' : nameOf(c);
          lines.push(new Array(depth + 2).join('  ') + '- ' + role + (nm ? ' ' + JSON.stringify(nm) : '') + extra + ' [ref=' + id + ']');
          if (/^(button|link|textbox|combobox|heading|img|checkbox|radio|slider)$/.test(role)) continue;
          walk(c, depth + 1);
        } else {
          var own = '';
          for (var t = c.firstChild; t; t = t.nextSibling) if (t.nodeType === 3) own += t.textContent;
          own = own.replace(/\s+/g, ' ').trim();
          if (own && /^(P|SPAN|DIV|TD|TH|DT|DD|STRONG|EM|SMALL|CODE)$/.test(c.tagName) && !c.firstElementChild) lines.push(new Array(depth + 2).join('  ') + '- text ' + JSON.stringify(cap(own, 120)));
          walk(c, depth);
        }
      }
    })(document.body, 0);
    return lines.join('\n');
  }
  function refEl(r) {
    var n = refs[String(r || '').replace(/^\[?ref=/, '').replace(/\]$/, '')];
    if (!n || !n.isConnected) throw new Error('unknown or stale ref ' + r + '; take a new snapshot');
    return n;
  }
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  function point(n, label, agent) {
    n.scrollIntoView({ block: 'center', inline: 'center' });
    var b = n.getBoundingClientRect();
    fx({ x: b.left, y: b.top, width: b.width, height: b.height, label: label, agent: agent });
    return sleep(420);
  }
  function setValue(n, v) {
    var proto = n.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : n.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(n, v); else n.value = v; // React-friendly
    n.dispatchEvent(new Event('input', { bubbles: true }));
    n.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function mouse(n, type) {
    var b = n.getBoundingClientRect();
    var o = { bubbles: true, cancelable: true, composed: true, view: window, clientX: b.left + b.width / 2, clientY: b.top + b.height / 2, button: 0 };
    n.dispatchEvent(type.indexOf('pointer') === 0 && window.PointerEvent ? new PointerEvent(type, o) : new MouseEvent(type, o));
  }
  function key(n, k) {
    ['keydown', 'keypress', 'keyup'].forEach(function (t) { n.dispatchEvent(new KeyboardEvent(t, { key: k, bubbles: true, cancelable: true })); });
    if (k === 'Enter' && n.form && n.tagName === 'INPUT') { if (n.form.requestSubmit) n.form.requestSubmit(); else n.form.submit(); }
  }
  var CMDS = {
    snapshot: function () { return snapshot(); },
    click: function (a, ag) { var n = refEl(a.ref); return point(n, 'click', ag).then(function () { ['pointerdown', 'mousedown', 'pointerup', 'mouseup'].forEach(function (t) { mouse(n, t); }); n.click(); if (n.focus) n.focus(); return sleep(150).then(snapshot); }); },
    hover: function (a, ag) { var n = refEl(a.ref); return point(n, 'hover', ag).then(function () { ['pointerover', 'mouseover', 'mouseenter', 'mousemove'].forEach(function (t) { mouse(n, t); }); return snapshot(); }); },
    fill: function (a, ag) { var n = refEl(a.ref); return point(n, 'type', ag).then(function () { n.focus(); setValue(n, String(a.text || '')); if (a.submit) key(n, 'Enter'); return sleep(100).then(snapshot); }); },
    type: function (a, ag) {
      var n = a.ref ? refEl(a.ref) : document.activeElement || document.body;
      return (a.ref ? point(n, 'type', ag) : Promise.resolve()).then(function () {
        n.focus && n.focus();
        String(a.text || '').split('').forEach(function (ch) { n.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true })); if ('value' in n) setValue(n, (n.value || '') + ch); n.dispatchEvent(new KeyboardEvent('keyup', { key: ch, bubbles: true })); });
        if (a.submit) key(n, 'Enter');
        return sleep(100).then(snapshot);
      });
    },
    press: function (a) { key(document.activeElement || document.body, String(a.key || 'Enter')); return sleep(100).then(snapshot); },
    select: function (a, ag) { var n = refEl(a.ref); return point(n, 'select', ag).then(function () { var v = [].concat(a.value)[0]; var opt = Array.prototype.find.call(n.options, function (o) { return o.value === v || o.textContent.trim() === v; }); setValue(n, opt ? opt.value : v); return snapshot(); }); },
    eval: function (a) { var f = new Function('return (' + a.code + ')')(); return Promise.resolve(typeof f === 'function' ? f() : f).then(function (v) { try { return JSON.stringify(v, null, 2); } catch (e) { return String(v); } }); },
    goto: function (a) { setTimeout(function () { location.href = a.url; }, 50); return 'navigating to ' + a.url + '; take a snapshot once it loads'; }
  };
  function runCmd(msg) {
    var reply = function (ok, val) { api('POST', '/cmd/' + msg.id, ok ? { ok: true, result: val } : { ok: false, error: String(val && val.message || val) }).catch(function () {}); };
    if (!control) return reply(false, 'agent control is off in this tab');
    var f = CMDS[msg.action];
    if (!f) return reply(false, 'action "' + msg.action + '" is not available in a live tab (available: ' + Object.keys(CMDS).join(', ') + '); use a Playwright session for it');
    drive({ agent: msg.agent, action: msg.action, label: msg.action });
    Promise.resolve().then(function () { return f(msg.args || {}, msg.agent); }).then(function (v) { drive({ action: null }); reply(true, v); }, function (e) { drive({ action: null }); reply(false, e); });
  }

  // Small page API (handy for tests, demos and devtools).
  state.ui = {
    comment: setCommenting,
    panel: togglePanel,
    open: function (id) { jump(pins[id]); },
    control: function (on) { if (E.bd && !!on !== control) E.bd.click(); return control; },
    agentCursor: function () { return E.acur.style.opacity === '1'; },
    pins: function () { return Object.keys(pins).map(function (id) { var p = pins[id]; return { id: id, number: p.number, status: p.status, claimed_by: p.claimed_by, thread: (p.thread || []).length }; }); }
  };

  if (SESSION) drive({});
  connectLive();
})();
