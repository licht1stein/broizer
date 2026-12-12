/*! broizer page client: Figma-style comments for coding agents, plus the
 *  "agent is driving" strip and agent cursor. One dependency-free file, served
 *  by the local daemon:  <script src="http://127.0.0.1:7717/t.js"></script>
 *  (or the bookmarklet on any site). It does nothing unless a page loads it.
 *  Press C (or the comment button), click or drag anywhere (as many times as you
 *  like: each is a draft pin, Enter saves it), then Send (Cmd/Ctrl+Shift+Enter).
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
  // One overlay per page. The browser extension runs this file in its own JS
  // world (a window flag is not shared), so the shadow host in the DOM is the mark.
  if (document.querySelector('[data-broizer-ui]')) return;

  // ---------------------------------------------------------------- config
  var G = window.__BROIZER_CONFIG || {};
  try { delete window.__BROIZER_CONFIG; } catch (e) { window.__BROIZER_CONFIG = undefined; }
  // The browser extension hands in a transport: its service worker talks to the
  // daemon (no key in the page, no page CSP or local-network prompt in the
  // way) and, while agents may drive, gives real input. Its config is all there is.
  var T = G.transport || null;
  var script = T ? null : document.currentScript || document.querySelector('script[data-broizer]');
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
    if (T) return T.api(method, path, body);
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
    if (T) beacon = false; // the extension's worker outlives the page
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
  // The extension sees the page's own pushState from its world through the Navigation API and calls this.
  state.route = function () { nav('navigate'); onRoute(); };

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
    // a class that is unique on the page beats a positional chain (p.lede, not main > p:nth-of-type(3));
    // generated names (CSS-module hashes, emotion/styled ids) are skipped: they change on every build
    var cls = (node.getAttribute('class') || '').split(/\s+/);
    for (var c = 0; c < cls.length; c++) {
      if (!/^[A-Za-z][\w-]{1,30}$/.test(cls[c]) || /_[A-Za-z0-9]{5,}$|^(?:css|sc|jsx|svelte|astro|emotion)-/i.test(cls[c])) continue;
      var csel = node.tagName.toLowerCase() + '.' + cssEsc(cls[c]);
      try { if (document.querySelectorAll(csel).length === 1) return csel; } catch (e) {}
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
  var agentMeta = {}; // agent name -> { agent, label, branch, subdir, terminal, pid, since, lastActiveAt, lastAction, lastTab }
  var control = false;
  var targetAgent = '';
  try { control = sessionStorage.getItem('broizer:control') === '1'; } catch (e) {}
  try { targetAgent = sessionStorage.getItem('broizer:target') || ''; } catch (e) {}
  function registerTab() {
    api('POST', '/tabs/' + tab, {
      url: scrubString(location.href),
      title: cap(document.title, 200),
      session: SESSION || null,
      control: SESSION ? undefined : control,
      target_agent: SESSION ? null : (targetAgent || null)
    }).then(function (r) { if (r.agents) setAgents(r.agents, r.agentDetails); }, function () {});
  }
  function liveOpen() { setConn(true); registerTab(); loadPins(); }
  function liveMsg(msg) {
    if (msg.type === 'pin') upsert(msg.pin, msg.event);
    else if (msg.type === 'pruned') removePins(msg.ids || []);
    else if (msg.type === 'agents') setAgents(msg.agents || [], msg.agentDetails);
    else if (msg.type === 'target') {
      if (msg.target_agent && msg.label) {
        agentMeta[msg.target_agent] = Object.assign({}, agentMeta[msg.target_agent] || { agent: msg.target_agent }, { label: msg.label });
      }
      setTargetAgent(msg.target_agent || '', true, { skipRegister: true });
      toast(msg.target_agent ? ('Paired this tab with ' + (msg.label || displayName(msg.target_agent))) : 'This tab is now open to all agents');
    }
    else if (msg.type === 'cmd') runCmd(msg);
  }
  function connectLive() {
    // (the extension's worker holds one stream for all tabs and reconnects; open again means "reload the pins")
    if (T) { T.live(tab, { open: liveOpen, error: function () { setConn(false); }, message: liveMsg }); return; }
    if (!window.EventSource) return;
    // EventSource can't send headers: trade the key for a ticket bound to this
    // origin and tab (useless to anyone else, so fine in a URL).
    if (key && !G.ticket) {
      api('POST', '/ticket', { tab: tab }).then(function (r) { G.ticket = r.ticket; connectLive(); }, function () { setConn(false); setTimeout(connectLive, 5000); });
      return;
    }
    es = new EventSource(base + '/live?tab=' + encodeURIComponent(tab) + (G.ticket ? '&ticket=' + encodeURIComponent(G.ticket) : ''));
    es.onopen = liveOpen;
    es.onerror = function () { setConn(false); };
    es.onmessage = function (m) {
      var msg;
      try { msg = JSON.parse(m.data); } catch (e) { return; }
      liveMsg(msg);
    };
  }
  function loadPins() {
    api('GET', '/pins').then(function (r) {
      var list = r.pins || [];
      var keep = {};
      list.forEach(function (p) { keep[p.id] = 1; upsert(p, 'load'); });
      var gone = [];
      for (var id in pins) if (!keep[id]) gone.push(id);
      if (gone.length) removePins(gone);
    }, function () {});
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
    chev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg>',
    eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    eyeoff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M17.9 17.9A10.6 10.6 0 0 1 12 19c-6.4 0-10-7-10-7a18 18 0 0 1 4.1-4.9M9.9 5.2A9.7 9.7 0 0 1 12 5c6.4 0 10 7 10 7a18 18 0 0 1-2.2 3.2M1 1l22 22M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>',
    minus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 12h12"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>',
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
    /* control cluster: bottom right by default, draggable anywhere (saved per origin); collapses into a "broizer" pill */
    '.cl{position:fixed;bottom:14px;right:14px;z-index:2;display:flex;flex-direction:column-reverse;align-items:flex-end;gap:8px;max-width:calc(100vw - 24px);animation:fade .25s ease}',
    '.cl.at-top{flex-direction:column}.cl.at-left{align-items:flex-start}.cl.dragging{animation:none;user-select:none}',
    '.tb{display:flex;align-items:center;gap:2px;padding:3px;border-radius:12px;background:var(--bg);box-shadow:var(--shadow);border:1px solid var(--line);pointer-events:auto}',
    '.tb button{height:30px;min-width:30px;padding:0 8px;border-radius:9px;display:flex;align-items:center;gap:6px;color:var(--muted);transition:background .15s,color .15s}',
    '.tb button:hover{background:var(--bg2);color:var(--fg)}.tb button.on{background:var(--accent);color:#fff}',
    '.tb .sep{width:1px;height:18px;background:var(--line);margin:0 3px}',
    '.tb .count{font-weight:600;font-variant-numeric:tabular-nums}',
    '.tools{display:flex;align-items:center;gap:2px}.cl.collapsed .tools{display:none}',
    '.tb button.pill{padding:0 7px 0 8px;gap:6px;color:var(--fg);font-weight:700;letter-spacing:.01em;cursor:grab;touch-action:none}.cl.dragging .tb button.pill{cursor:grabbing}.tb button.pill svg{width:14px;height:14px;color:var(--muted);transition:transform .2s}.cl.collapsed .pill svg{transform:rotate(180deg)}',
    '.cl.collapsed.cm .tb button.pill{background:var(--accent);color:#fff}.cl.collapsed.cm .pill svg{color:#fff}',
    '.bdg{display:none;min-width:16px;height:16px;padding:0 4px;border-radius:8px;font-size:10px;font-weight:700;line-height:16px;text-align:center;color:#fff}.bdg.open{background:var(--accent)}.bdg.dr{background:var(--amber)}',
    '.cl.collapsed .bdg.show{display:inline-block}',
    '.agd{display:none;width:7px;height:7px;border-radius:50%;background:#34d399;animation:pulse 1.6s infinite}.cl.collapsed.drv .agd{display:block}.cl.paused .agd{background:var(--amber);animation:none}',
    '.minis{display:none;align-items:center;gap:4px;margin-left:2px}.cl.collapsed .minis{display:flex}',
    '.tb button.mini{height:26px;min-width:0;padding:0 10px;border-radius:8px;font-size:12px;font-weight:600;display:none}',
    '.tb button.mini.stop{background:#ef4444;color:#fff}.tb button.mini.stop:hover{background:#dc2626;color:#fff}.tb button.mini.stop.resume{background:var(--bg2);color:var(--fg)}',
    '.tb button.mini.send{background:var(--accent);color:#fff}.tb button.mini.send:hover{background:var(--accent2);color:#fff}',
    '.cl.drv .tb button.mini.stop,.cl.hasdrafts .tb button.mini.send{display:block}',
    '.db{display:none;align-items:center;gap:6px;padding:4px 4px 4px 12px;border-radius:12px;background:var(--bg);border:1px solid var(--line);box-shadow:var(--shadow);pointer-events:auto;font-weight:500;max-width:100%}',
    '.cl:not(.collapsed) .db.show{display:flex;animation:fade .2s ease}.db .t{color:var(--muted);margin-right:4px}.db .t b{color:var(--fg)}',
    '.db button{height:28px;padding:0 10px;border-radius:8px;font-weight:600;color:var(--muted);display:flex;align-items:center;gap:6px}.db button:hover{background:var(--bg2);color:var(--fg)}',
    '.db button.dd.danger{background:#ef4444;color:#fff}',
    '.tb button.sendall{padding:0 10px;background:var(--accent);color:#fff;font-weight:600;white-space:nowrap}.tb button.sendall:hover{background:var(--accent2);color:#fff}.tb button.sendall .kbd{background:rgba(255,255,255,.22);color:#fff}',
    '.tb button.sendall:disabled{background:var(--bg2);color:var(--muted);cursor:default;opacity:.7}.tb button.sendall:disabled .kbd{background:var(--line);color:var(--muted)}',
    '.tb button.bh.off{color:var(--amber)}',
    '.kbd{font:11px ui-monospace,Menlo,monospace;padding:1px 5px;border-radius:5px;background:var(--bg2);color:var(--muted)}.on .kbd{background:rgba(255,255,255,.22);color:#fff}',
    '.presence{display:flex;align-items:center;padding:0 5px!important;min-width:0!important;gap:4px!important}.presence:empty{display:none}.tb button.presence.pinned{background:rgba(124,92,255,.14);color:var(--fg);box-shadow:inset 0 0 0 1px rgba(124,92,255,.45)}',
    '.presence .av{width:24px;height:24px;font-size:10px;margin-left:-6px;border:2px solid var(--bg);transition:opacity .15s,transform .15s}.presence .av:first-child{margin-left:0}',
    '.presence .av.sel{position:relative;z-index:1;box-shadow:0 0 0 2px var(--accent)}.presence .av.dim{opacity:.28;filter:grayscale(.6)}.presence .av.off{border-style:dashed;opacity:.75}',
    '.presence .more{font-size:11px;font-weight:700;color:var(--muted);margin-left:1px}',
    '.apick{display:none;flex-direction:column;width:336px;max-width:calc(100vw - 24px);padding:6px;border-radius:12px;background:var(--bg);border:1px solid var(--line);box-shadow:var(--shadow);pointer-events:auto;animation:fade .15s ease}',
    '.cl:not(.collapsed) .apick.open{display:flex}',
    '.apick .aph{padding:4px 8px 6px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}',
    '.apick .aplist{display:flex;flex-direction:column;gap:1px;max-height:280px;overflow-y:auto;scrollbar-width:thin}',
    '.apick button.ap{display:flex;align-items:center;gap:9px;width:100%;padding:6px 8px;border-radius:8px;text-align:left;color:var(--fg);transition:background .12s}',
    '.apick button.ap:hover{background:var(--bg2)}.apick button.ap.on{background:rgba(124,92,255,.12)}',
    '.apick button.ap .info{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}',
    '.apick button.ap .row1{display:flex;align-items:baseline;gap:6px;min-width:0}',
    '.apick button.ap .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}',
    '.apick button.ap .sub{font-size:11px;color:var(--muted);flex:none}',
    '.apick button.ap .meta{font-size:11px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.apick button.ap .chk{width:15px;height:15px;color:var(--accent);opacity:0;flex:none}.apick button.ap.on .chk{opacity:1}',
    '.apick .avw{position:relative;flex:none}.apick .avw .live{position:absolute;right:-1px;bottom:-1px;width:8px;height:8px;border-radius:50%;background:var(--green);border:1.5px solid var(--bg)}',
    '.apick .av{width:24px;height:24px;font-size:10px}',
    '.apick .allav{width:24px;height:24px;border-radius:50%;background:var(--bg2);color:var(--muted);display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;flex:none}',
    '.apick .apfoot{margin-top:6px;padding-top:6px;border-top:1px solid var(--line)}',
    '.apick button.pair{display:flex;flex-direction:column;gap:2px;width:100%;padding:7px 9px;border-radius:8px;text-align:left;background:var(--bg2);color:var(--fg);transition:background .12s}',
    '.apick button.pair:hover{background:rgba(124,92,255,.16)}.apick button.pair b{font-size:12px;font-weight:600;color:var(--accent)}.apick button.pair span{font-size:11px;color:var(--muted)}',
    '.dot{width:7px;height:7px;border-radius:50%;background:#a1a1aa;margin:0 6px}.dot.live{background:var(--green);box-shadow:0 0 0 3px rgba(22,163,74,.18)}',
    /* avatars */
    '.av{flex:none;width:26px;height:26px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:11px;color:#fff;letter-spacing:.02em}',
    /* pins */
    '.layer{position:fixed;inset:0;pointer-events:none}',
    '.pin{position:fixed;left:0;top:0;width:22px;height:22px;margin:-22px 0 0 -22px;border-radius:50% 50% 4px 50%;background:var(--accent);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:10px;box-shadow:0 2px 8px rgba(17,17,26,.25);border:1.5px solid #fff;pointer-events:auto;cursor:pointer;opacity:.55;transform-origin:100% 100%;animation:drop .38s cubic-bezier(.2,1.4,.4,1);transition:background .25s,opacity .15s,box-shadow .2s;will-change:transform}',
    '.pin:hover,.pin.active{opacity:1}.pin:hover{box-shadow:0 4px 14px rgba(17,17,26,.35)}',
    '.pin.claimed{background:var(--amber);opacity:.75}.pin.claimed::after{content:"";position:absolute;inset:-5px;border-radius:inherit;border:2px solid var(--amber);opacity:.6;animation:ring 1.6s ease-out infinite}',
    '.pin.resolved{background:var(--green);opacity:.4}.pin.active{box-shadow:0 0 0 4px rgba(124,92,255,.3),0 4px 14px rgba(17,17,26,.35)}',
    '.pin.draft{background:var(--bg);color:var(--accent);border:1.5px dashed var(--accent);opacity:.9;font-size:9px;letter-spacing:-.02em}',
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
    '.bubble.min .msgs,.bubble.min .comp,.bubble.min .hint{display:none}.bubble.min .bh{border-bottom:0}',
    /* preview */
    '.preview{position:fixed;max-width:260px;padding:8px 10px;border-radius:10px;background:var(--bg);border:1px solid var(--line);box-shadow:var(--shadow);pointer-events:none;animation:fade .15s ease}',
    '.preview b{display:block;font-size:12px;margin-bottom:2px}.preview .muted{color:var(--muted);font-size:12px}',
    /* panel */
    '.panel{position:fixed;top:var(--pt,12px);right:12px;bottom:var(--pb,calc(var(--ch,44px) + 26px));width:340px;max-width:calc(100vw - 24px);background:var(--bg);border:1px solid var(--line);border-radius:16px;box-shadow:var(--shadow);display:flex;flex-direction:column;transform:translateX(calc(100% + 24px));transition:transform .3s cubic-bezier(.2,.9,.3,1);pointer-events:auto}',
    '.panel.open{transform:none}',
    '.ph{display:flex;align-items:center;gap:8px;padding:12px 10px 10px 16px}.ph h3{all:unset;flex:1;font-weight:700;font-size:15px}',
    '.pclear{display:none;height:26px;padding:0 9px;border-radius:8px;font-size:12px;font-weight:600;color:var(--muted);background:var(--bg2);transition:background .12s,color .12s}.pclear.show{display:inline-flex;align-items:center;gap:4px}.pclear:hover{background:rgba(239,68,68,.14);color:#ef4444}',
    '.seg{display:flex;margin:0 14px 8px;padding:3px;border-radius:10px;background:var(--bg2)}.seg button{flex:1;height:28px;border-radius:8px;color:var(--muted);font-weight:600}.seg button.on{background:var(--bg);color:var(--fg);box-shadow:0 1px 3px rgba(0,0,0,.12)}',
    '.list{flex:1;overflow:auto;padding:4px 8px 10px}',
    '.it{display:flex;align-items:flex-start;gap:10px;padding:10px 8px;border-radius:10px;cursor:pointer;transition:background .12s}.it:hover{background:var(--bg2)}',
    '.it .del{flex:none;width:24px;height:24px;border-radius:7px;display:flex;align-items:center;justify-content:center;color:var(--muted);opacity:0;transition:opacity .12s,background .12s,color .12s}.it:hover .del{opacity:1}.it .del:hover{background:rgba(239,68,68,.14);color:#ef4444}.it .del svg{width:14px;height:14px}',
    '.it .num{flex:none;width:24px;height:24px;border-radius:50% 50% 50% 3px;background:var(--accent);color:#fff;font-weight:700;font-size:11px;display:flex;align-items:center;justify-content:center}',
    '.it .num.claimed{background:var(--amber)}.it .num.resolved{background:var(--green)}',
    '.it .c{min-width:0;flex:1}.it .c .x{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
    '.it .meta{color:var(--muted);font-size:12px;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.chip{display:inline-flex;align-items:center;gap:4px;padding:0 7px;height:18px;border-radius:999px;font-size:11px;font-weight:600;background:var(--bg2);color:var(--muted)}.chip.claimed{background:rgba(245,158,11,.16);color:#b45309}.chip.resolved{background:rgba(22,163,74,.14);color:var(--green)}',
    '.empty{padding:30px 16px;text-align:center;color:var(--muted)}',
    /* drive strip + agent cursor */
    '.strip{display:none;align-items:center;gap:10px;padding:6px 6px 6px 12px;border-radius:12px;background:#17171c;color:#f2f2f5;box-shadow:0 10px 30px rgba(0,0,0,.35);pointer-events:auto;font-weight:500;white-space:nowrap;max-width:100%}',
    '.ui.acting,.ui.acting *{pointer-events:none!important}',
    '.cl:not(.collapsed) .strip.show{display:flex;animation:fade .25s ease}.strip .pulse{width:8px;height:8px;border-radius:50%;background:#34d399;box-shadow:0 0 0 0 rgba(52,211,153,.6);animation:pulse 1.6s infinite}',
    '.strip.paused .pulse{background:#f59e0b;animation:none}.strip .who{overflow:hidden;text-overflow:ellipsis}.strip .what{color:#a1a1aa;max-width:28vw;overflow:hidden;text-overflow:ellipsis}',
    '.strip button{height:28px;padding:0 12px;border-radius:8px;background:rgba(255,255,255,.12);font-weight:600}.strip button:hover{background:rgba(255,255,255,.2)}.strip button.stop{background:#ef4444;color:#fff}.strip button.stop:hover{background:#dc2626}',
    '.spin{width:12px;height:12px;border-radius:50%;border:2px solid rgba(255,255,255,.25);border-top-color:#fff;animation:spin .7s linear infinite;display:none}.busy .spin{display:block}',
    '.acur{position:fixed;left:0;top:0;z-index:4;pointer-events:none;transition:transform .42s cubic-bezier(.22,.85,.3,1),opacity .28s;opacity:0;color:#7c5cff;filter:drop-shadow(0 3px 6px rgba(0,0,0,.35))}',
    '.acur svg{width:24px;height:24px}.acur .tag{position:absolute;left:18px;top:18px;padding:3px 9px;border-radius:999px;background:#7c5cff;color:#fff;font-size:11px;font-weight:700;white-space:nowrap;box-shadow:0 3px 10px rgba(0,0,0,.22)}',
    '.aring{position:fixed;z-index:3;border:2.5px solid #7c5cff;border-radius:8px;background:rgba(124,92,255,.10);box-shadow:0 0 0 5px rgba(124,92,255,.22),0 6px 20px rgba(124,92,255,.18);pointer-events:none;opacity:0;transition:all .28s ease}',
    '.workbox{position:fixed;z-index:2;pointer-events:none;transition:left .2s ease,top .2s ease,width .2s ease,height .2s ease}',
    '.workbox.boxed{z-index:1;border:2px solid var(--amber);border-radius:8px;background:rgba(245,158,11,.08);box-shadow:0 0 0 4px rgba(245,158,11,.16),0 4px 18px rgba(245,158,11,.16);animation:workpulse 2.2s ease-in-out infinite}',
    '.worktag{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;background:var(--amber);color:#17171c;font-size:11px;font-weight:700;line-height:1.4;white-space:nowrap;box-shadow:0 2px 10px rgba(245,158,11,.35),0 1px 4px rgba(0,0,0,.18);animation:workpulse 2.2s ease-in-out infinite}',
    '.workbox.boxed .worktag{position:absolute;left:-2px;top:-24px;animation:none;box-shadow:0 2px 8px rgba(0,0,0,.2)}',
    '.worktag i{width:6px;height:6px;border-radius:50%;background:#17171c;animation:pulse 1.5s infinite}',
    '.typing-caret{display:inline-block;width:2px;height:1em;background:var(--accent);margin-left:1px;vertical-align:-2px;animation:blink .7s steps(1) infinite}',
    '.ripple{position:fixed;z-index:4;width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:50%;background:rgba(124,92,255,.55);pointer-events:none;animation:rip .6s ease-out forwards}.ripple.ok{background:rgba(22,163,74,.6)}',
    '.toast{position:fixed;z-index:3;left:50%;bottom:24px;transform:translateX(-50%);padding:8px 12px;border-radius:10px;background:#17171c;color:#fff;box-shadow:var(--shadow);animation:up .25s ease;pointer-events:none}',
    '@keyframes drop{0%{transform:scale(.2) rotate(-20deg);opacity:0}100%{transform:none;opacity:1}}',
    '@keyframes pop{0%{transform:scale(.94) translateY(4px);opacity:0}100%{transform:none;opacity:1}}',
    '@keyframes down{0%{transform:translateY(-10px);opacity:0}100%{transform:none;opacity:1}}',
    '@keyframes up{0%{transform:translate(-50%,10px);opacity:0}100%{transform:translate(-50%,0);opacity:1}}',
    '@keyframes fade{0%{opacity:0;transform:translateY(3px)}100%{opacity:1;transform:none}}',
    '@keyframes ring{0%{transform:scale(.9);opacity:.7}100%{transform:scale(1.35);opacity:0}}',
    '@keyframes pulse{0%{box-shadow:0 0 0 0 rgba(52,211,153,.6)}70%{box-shadow:0 0 0 8px rgba(52,211,153,0)}100%{box-shadow:0 0 0 0 rgba(52,211,153,0)}}',
    '@keyframes workpulse{0%,100%{box-shadow:0 0 0 4px rgba(245,158,11,.16),0 4px 18px rgba(245,158,11,.14)}50%{box-shadow:0 0 0 7px rgba(245,158,11,.26),0 6px 22px rgba(245,158,11,.24)}}',
    '@keyframes blink{0%,49%{opacity:1}50%,100%{opacity:0}}',
    '@keyframes spin{to{transform:rotate(360deg)}}',
    '@keyframes rip{to{transform:scale(4);opacity:0}}',
    '@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}'
  ].join('') + '</style>' +
    '<div class="ui">' +
    '<div class="layer"><div class="hover-box"></div><div class="drag"></div><div class="pins"></div></div>' +
    '<div class="aring"></div><div class="acur">' + ICON.cursor + '<span class="tag"></span></div>' +
    '<div class="panel"><div class="ph"><h3>Comments</h3><button class="pclear" title="Remove all resolved comments on this site">Clear resolved</button><button class="ib pclose" title="Close">' + ICON.close + '</button></div>' +
    '<div class="seg"><button data-f="open" class="on">Open</button><button data-f="resolved">Resolved</button><button data-f="all">All</button></div><div class="list"></div></div>' +
    '<div class="cl"><div class="tb">' +
    '<button class="pill" title="Click to collapse / expand \u00b7 drag to move"><span class="dot" title="broizer daemon"></span><span class="pl">broizer</span><span class="agd" title="An agent is driving"></span><span class="bdg open" title="Open comments"></span><span class="bdg dr" title="Unsent drafts"></span>' + ICON.chev + '</button>' +
    '<span class="minis"><button class="mini stop" title="Stop the agent"></button><button class="mini send"></button></span>' +
    '<span class="tools"><span class="sep"></span><button class="bc" title="Comment (C)">' + ICON.comment + '<span class="kbd">C</span></button>' +
    '<button class="bl" title="All comments">' + ICON.list + '<span class="count">0</span></button>' +
    '<button class="bh" title="Hide / show comment markers (H)">' + ICON.eye + '</button><span class="sep"></span>' +
    '<button class="sendall" disabled title="Send all comments together"></button><span class="sep"></span>' +
    '<button class="presence" type="button"></button>' +
    (SESSION ? '' : '<button class="bd" title="Let agents drive this tab">' + ICON.wheel + '</button>') + '</span></div>' +
    '<div class="apick"></div>' +
    '<div class="strip"><span class="pulse"></span><span class="who"></span><span class="what"></span><span class="spin"></span><button class="sbtn"></button></div>' +
    '<div class="db"><span class="t"></span><button class="dk">Keep</button><button class="dd">Discard</button></div></div>' +
    '</div>';

  var $ = function (s) { return shadow.querySelector(s); };
  var E = {
    ui: $('.ui'), layer: $('.layer'), pinsLayer: $('.pins'), hover: $('.hover-box'), drag: $('.drag'), tb: $('.tb'), bc: $('.bc'), bl: $('.bl'), count: $('.count'),
    dot: $('.dot'), presence: $('.presence'), apick: $('.apick'), bd: $('.bd'), panel: $('.panel'), pclear: $('.pclear'), list: $('.list'), strip: $('.strip'), who: $('.who'), what: $('.what'), sbtn: $('.sbtn'),
    acur: $('.acur'), atag: $('.acur .tag'), aring: $('.aring'),
    cl: $('.cl'), pill: $('.pill'), bopen: $('.bdg.open'), bdr: $('.bdg.dr'), mstop: $('.mini.stop'), msend: $('.mini.send'),
    db: $('.db'), dbt: $('.db .t'), dk: $('.db .dk'), dd: $('.db .dd'), bh: $('.bh'), send: $('.sendall')
  };
  var ui = { commenting: false, openId: null, drafts: [], confirm: false, filter: 'open', panel: false, picker: false, markers: {}, els: {}, seen: {} };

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
  function hue(s) {
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul ? Math.imul(h, 16777619) : ((h * 16777619) | 0); }
    return ((h >>> 0) * 137) % 360;
  }
  function displayName(name) {
    var d = name && agentMeta[name];
    return (d && (d.label || d.title)) || name || '';
  }
  function shortHandle(name) {
    var raw = String(name || '');
    var m = /(#\d+)$/.exec(raw);
    return m ? m[1] : raw.split('@')[0];
  }
  function copyText(str) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(str).catch(function () { fallbackCopy(str); });
    }
    fallbackCopy(str);
    return Promise.resolve();
  }
  function fallbackCopy(str) {
    try {
      var ta = document.createElement('textarea');
      ta.value = str;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    } catch (e) {}
  }
  function avatar(name, human) {
    var a = el('span', 'av');
    if (human) { a.textContent = 'You'.charAt(0); a.style.background = '#3f3f46'; return a; }
    var raw = String(name || 'agent');
    var numM = /#(\d+)$/.exec(raw);
    var parts = raw.split('@')[0].split(/[-_\s.]+/).filter(Boolean);
    a.textContent = numM ? ((parts[0] || 'a').charAt(0) + numM[1]).toUpperCase() : ((parts[0] || 'a').charAt(0) + (parts[1] || '').charAt(0)).toUpperCase();
    a.style.background = 'hsl(' + hue(raw) + ' 62% 52%)';
    a.title = displayName(raw) !== raw ? (displayName(raw) + ' (' + raw + ')') : raw;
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
  function agentSubtitle(d, offline) {
    if (offline) return 'offline';
    if (!d) return '';
    var bits = [];
    if (d.lastActiveAt) {
      var act = ago(d.lastActiveAt);
      if (d.lastTab === tab) bits.push('this tab');
      bits.push((d.lastAction || 'active') + (act === 'now' ? ' \u00b7 now' : ' ' + act + ' ago'));
    } else if (d.lastUserInputAt) {
      var ch = ago(d.lastUserInputAt);
      bits.push('chatted ' + (ch === 'now' ? 'just now' : ch + ' ago'));
    } else if (d.since) {
      var sc = ago(d.since);
      bits.push('connected ' + (sc === 'now' ? 'just now' : sc + ' ago'));
    }
    if (d.branch) bits.push(d.branch);
    if (d.subdir) bits.push(d.subdir);
    if (d.terminal) bits.push(d.terminal);
    return bits.join(' \u00b7 ');
  }
  function renderPresence() {
    var list = agentsOnline.slice();
    E.presence.textContent = '';
    E.presence.classList.toggle('pinned', !!targetAgent);
    var shown = list.slice(0, 4);
    if (targetAgent && shown.indexOf(targetAgent) < 0) shown = [targetAgent].concat(shown.slice(0, 3));
    shown.forEach(function (n) {
      var a = avatar(n);
      if (targetAgent) {
        if (n === targetAgent) a.classList.add(list.indexOf(n) >= 0 ? 'sel' : 'off');
        else a.classList.add('dim');
      }
      E.presence.appendChild(a);
    });
    if (list.length > 4) E.presence.appendChild(el('span', 'more', '+' + (list.length - 4)));
    var targetDisp = displayName(targetAgent);
    E.presence.title = targetAgent
      ? 'Talking only to ' + targetDisp + (targetDisp !== targetAgent ? ' (' + targetAgent + ')' : '') + (list.indexOf(targetAgent) < 0 ? ' (offline)' : '') + ' on this tab \u00b7 click to change'
      : list.length ? list.map(displayName).join(', ') + ' listening \u00b7 click to talk to one agent on this tab' : 'No agent connected';
    if (ui.picker) renderPicker();
  }
  function renderPicker() {
    E.apick.textContent = '';
    E.apick.appendChild(el('div', 'aph', 'Talk to on this tab'));
    var listBox = el('div', 'aplist');
    var addRow = function (name, title, sub, meta, avNode, active, recentlyActive) {
      var b = el('button', 'ap' + (active ? ' on' : ''));
      b.type = 'button';
      var avw = el('span', 'avw');
      avw.appendChild(avNode);
      if (recentlyActive) avw.appendChild(el('span', 'live'));
      b.appendChild(avw);
      var info = el('span', 'info');
      var r1 = el('span', 'row1');
      r1.appendChild(el('span', 'nm', title));
      if (sub) r1.appendChild(el('span', 'sub', sub));
      info.appendChild(r1);
      if (meta) info.appendChild(el('span', 'meta', meta));
      b.appendChild(info);
      var chk = el('span', 'chk');
      chk.innerHTML = ICON.check;
      b.appendChild(chk);
      b.addEventListener('click', function (ev) {
        ev.stopPropagation();
        setTargetAgent(active && name ? '' : name);
      });
      listBox.appendChild(b);
    };
    addRow('', 'All agents', agentsOnline.length ? String(agentsOnline.length) : '', 'Broadcast comments and control to every agent', el('span', 'allav', '*'), !targetAgent, false);
    var names = agentsOnline.slice();
    if (targetAgent && names.indexOf(targetAgent) < 0) names.unshift(targetAgent);
    names.forEach(function (n) {
      var offline = agentsOnline.indexOf(n) < 0;
      var d = agentMeta[n] || null;
      var heading = d && (d.label || d.title);
      var title = heading || n;
      var sub = heading ? shortHandle(n) : (offline ? 'offline' : '');
      var meta = agentSubtitle(d, offline);
      var lastTs = Math.max(d && d.lastActiveAt ? Date.parse(d.lastActiveAt) || 0 : 0, d && d.lastUserInputAt ? Date.parse(d.lastUserInputAt) || 0 : 0);
      var recent = !offline && lastTs > 0 && (Date.now() - lastTs) < 300000;
      addRow(n, title, sub, meta, avatar(n), targetAgent === n, recent);
      var rowBtn = listBox.lastChild;
      if (rowBtn && (heading || (d && d.preview))) {
        rowBtn.title = [heading, d && d.preview, n].filter(Boolean).join(' \u00b7 ');
      }
    });
    E.apick.appendChild(listBox);
    if (!SESSION) {
      var foot = el('div', 'apfoot');
      var pair = el('button', 'pair');
      pair.type = 'button';
      var pb = el('b', '', 'Not sure which one? Pair from your agent chat');
      var ps = el('span', '', 'Click to copy a 1-line prompt for this tab (' + tab + ')');
      pair.appendChild(pb);
      pair.appendChild(ps);
      pair.addEventListener('click', function (ev) {
        ev.stopPropagation();
        var prompt = 'Bind broizer to this tab: call broizer tabs with claim_tab: "' + tab + '" and label: "<short task name>"';
        copyText(prompt).then(function () {
          pb.textContent = 'Copied! Paste into the agent chat you want';
          ps.textContent = prompt;
          toast('Copied pair prompt \u00b7 paste it in your agent chat');
        });
      });
      foot.appendChild(pair);
      E.apick.appendChild(foot);
    }
  }
  function togglePicker(on) {
    ui.picker = on === undefined ? !ui.picker : !!on;
    if (ui.picker && !agentsOnline.length && !targetAgent) ui.picker = false;
    E.apick.classList.toggle('open', ui.picker);
    E.presence.setAttribute('aria-expanded', String(ui.picker));
    if (ui.picker) { renderPicker(); registerTab(); }
  }
  function setTargetAgent(name, silent, opts) {
    opts = opts || {};
    targetAgent = name ? String(name) : '';
    try {
      if (targetAgent) sessionStorage.setItem('broizer:target', targetAgent);
      else sessionStorage.removeItem('broizer:target');
    } catch (e) {}
    togglePicker(false);
    renderPresence();
    updateCluster();
    if (typeof drive === 'function') drive({});
    if (!opts.skipRegister) registerTab();
    if (!silent) toast(targetAgent ? 'Talking only to ' + displayName(targetAgent) + ' on this tab' : 'Talking to all agents on this tab');
  }
  function setAgents(list, details) {
    agentsOnline = list || [];
    if (Array.isArray(details)) {
      var next = {};
      details.forEach(function (d) { if (d && d.agent) next[d.agent] = d; });
      agentMeta = next;
    }
    renderPresence();
    if (typeof drive === 'function') drive({});
  }

  // ------------------------------------------------------- comment mode
  function setCommenting(on) {
    ui.commenting = on;
    E.bc.classList.toggle('on', on);
    E.cl.classList.toggle('cm', on);
    updateCluster();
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

  // While a draft's comment box is open, the target is locked to the clicked
  // element: no hover re-targeting. The outline (and the draft marker and box,
  // via position()) only follow scroll, resize and layout changes.
  var lockedDraft = function () { return !!(ui.bubble && isDraft(ui.openId) && draftOf(ui.openId)); };
  function showLocked() {
    var d = draftOf(ui.openId);
    var t = d && ui.els[d.id];
    if (d && d.region) { var at = locate(d); boxTo(E.hover, { left: at.x, top: at.y, width: at.w, height: at.h }); }
    else if (t && t.isConnected && t !== document.body) boxTo(E.hover, t.getBoundingClientRect());
    else E.hover.style.display = 'none';
  }
  function hoverUnderPointer() {
    var t = lastPt && under(lastPt.x, lastPt.y);
    if (t && t !== document.body && !ours(t)) boxTo(E.hover, t.getBoundingClientRect()); else E.hover.style.display = 'none';
  }

  var down = null;
  var lastPt = null;
  document.addEventListener('pointermove', function (e) {
    lastPt = { x: e.clientX, y: e.clientY };
    if (!ui.commenting || ours(e.target)) return;
    if (lockedDraft()) { showLocked(); return; } // the comment box is open: the outline stays on the clicked element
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
    // A draft's comment box is open: a click on the page does not re-target it
    // (Esc or Enter, then the next click, starts another comment).
    if (lockedDraft()) { if (ui.commenting) showLocked(); return; }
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

  // ----------------------------------------------------------- drafts
  // Comment mode stays on while you add comments: each click or drag drops a
  // numbered draft pin (D1, D2, ...); nothing is sent until Send (Cmd/Ctrl+Shift+Enter).
  var isDraft = function (id) { return typeof id === 'string' && id.indexOf('__d') === 0; };
  var draftOf = function (id) { return ui.drafts.filter(function (d) { return d.id === id; })[0] || null; };
  var getPin = function (id) { return isDraft(id) ? draftOf(id) : pins[id]; };
  var ready = function () { return ui.drafts.filter(function (d) { return d.text.trim(); }); };
  var draftSeq = 0;
  function renumber() { ui.drafts.forEach(function (d, i) { d.number = i + 1; }); }
  function dropDraft(id) {
    ui.drafts = ui.drafts.filter(function (d) { return d.id !== id; });
    delete ui.els[id];
    ui.confirm = false;
    renumber();
  }
  function startDraft(t, x, y, reg) {
    // an untouched (empty) draft is not worth keeping when you click elsewhere
    ui.drafts.filter(function (d) { return !d.text.trim(); }).forEach(function (d) { dropDraft(d.id); });
    closeBubble();
    var ar = anchorFor(t, x, y, reg);
    var d = { id: '__d' + (++draftSeq), number: 0, status: 'draft', text: '', anchor: ar.anchor, region: ar.region, page_key: pageKey(), thread: [], _el: t };
    ui.drafts.push(d);
    ui.els[d.id] = t;
    renumber();
    renderMarkers();
    openBubble(d.id);
    updateCluster();
  }

  function buildPin(comment, target, anchor, region, batch) {
    var t = target || document.body;
    var ar = anchor ? { anchor: anchor, region: region } : anchorFor(t, t.getBoundingClientRect().left + 8, t.getBoundingClientRect().top + 8, null);
    var d = describe(t);
    var id = 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    var ev = { type: 'pin', id: id, comment: cap(comment, 4000), url: scrubString(location.href), title: cap(document.title, 200), anchor: ar.anchor, region: ar.region, viewport: { width: innerWidth, height: innerHeight, dpr: window.devicePixelRatio || 1 } };
    if (batch) ev.batch = batch;
    if (targetAgent && !SESSION) ev.target_agent = targetAgent;
    for (var k in d) ev[k] = d[k];
    try { var sel = String(window.getSelection()); if (sel) ev.selection = cap(sel, 500); } catch (e) {}
    return ev;
  }
  function createPin(comment, target, anchor, region) {
    var ev = buildPin(comment, target, anchor, region);
    push(ev);
    return flush().then(function (r) { (r.pins || []).forEach(function (p) { upsert(p, 'created'); }); return ev.id; });
  }
  // All drafts with text go out in ONE request, tagged as a batch so the
  // agent gets a single push listing them (each stays its own thread).
  function sendDrafts() {
    var list = ready();
    if (!list.length || ui.sending) return;
    ui.sending = true;
    var bid = list.length > 1 ? 'b_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) : null;
    var evs = list.map(function (d, i) {
      var t = d._el && d._el.isConnected ? d._el : null;
      return buildPin(d.text.trim(), t, d.anchor, d.region, bid ? { id: bid, size: list.length, index: i + 1 } : null);
    });
    evs.forEach(function (ev) { push(ev); });
    flush().then(function (r) {
      var made = r.pins || [];
      made.forEach(function (p) { upsert(p, 'created'); });
      ui.sending = false;
      closeBubble();
      ui.drafts.slice().forEach(function (d) { dropDraft(d.id); });
      ui.confirm = false;
      setCommenting(false);
      renderMarkers();
      updateCluster();
      try { localStorage.setItem('broizer:tip', '1'); } catch (e) {}
      updateCluster();
      var toWho = targetAgent ? ' to ' + displayName(targetAgent) : (agentsOnline.length > 1 ? ' to ' + agentsOnline.length + ' agents' : agentsOnline.length ? ' to ' + displayName(agentsOnline[0]) : '');
      toast('Sent ' + made.length + ' comment' + (made.length === 1 ? '' : 's') + toWho);
    }, function () {
      ui.sending = false;
      var ids = {};
      evs.forEach(function (ev) { ids[ev.id] = 1; });
      queue = queue.filter(function (q) { return !ids[q.id]; });
      toast('Could not reach broizer at ' + base + '. Your drafts are kept.');
    });
  }
  function discardDrafts() {
    closeBubble();
    ui.drafts.slice().forEach(function (d) { dropDraft(d.id); });
    ui.confirm = false;
    renderMarkers();
    updateCluster();
  }

  // ------------------------------------------------------------ markers
  function pinsHere() {
    var pk = pageKey(), out = [];
    for (var id in pins) if (pins[id].page_key === pk && (ui.filter !== 'open' || pins[id].status !== 'resolved' || ui.openId === id)) out.push(pins[id]);
    ui.drafts.forEach(function (d) { if (d.page_key === pk) out.push(d); });
    return out;
  }
  function locate(p) {
    var a = p.anchor || {};
    var t = ui.els[p.id];
    if (!t || !t.isConnected) { t = null; try { t = a.selector ? document.querySelector(a.selector) : null; } catch (e) {} ui.els[p.id] = t; }
    if (t) {
      var b = t.getBoundingClientRect();
      if (b.width || b.height) return { x: b.left + (a.fx || 0) * b.width, y: b.top + (a.fy || 0) * b.height, w: p.region ? p.region.fw * b.width : 0, h: p.region ? p.region.fh * b.height : 0, rect: b.width * b.height < 0.4 * innerWidth * innerHeight ? b : null };
    }
    return { x: (a.x || 0) - scrollX, y: (a.y || 0) - scrollY, w: p.region ? p.region.w : 0, h: p.region ? p.region.h : 0 };
  }
  function renderMarkers() {
    var want = {};
    pinsHere().forEach(function (p) {
      want[p.id] = 1;
      var m = ui.markers[p.id];
      if (!m) {
        m = { pin: el('div', 'pin'), region: p.region ? el('div', 'region') : null, work: null };
        if (m.region) E.pinsLayer.appendChild(m.region);
        E.pinsLayer.appendChild(m.pin);
        m.pin.addEventListener('click', function (e) { e.stopPropagation(); ui.openId === p.id ? closeBubble() : openBubble(p.id); });
        m.pin.addEventListener('mouseenter', function () { showPreview(p.id); });
        m.pin.addEventListener('mouseleave', hidePreview);
        ui.markers[p.id] = m;
      }
      var cur = getPin(p.id);
      m.pin.className = 'pin ' + (cur.status || '') + (ui.openId === p.id ? ' active' : '');
      if (cur.status === 'resolved') m.pin.innerHTML = ICON.check;
      else if (cur.status === 'claimed' && cur.claimed_by) m.pin.textContent = avatar(cur.claimed_by).textContent;
      else m.pin.textContent = cur.status === 'draft' ? 'D' + cur.number : cur.number || '';
      if (cur.status === 'claimed' && !isDraft(p.id)) {
        if (!m.work) {
          m.work = el('div', 'workbox');
          var wt = el('div', 'worktag');
          wt.appendChild(el('i'));
          wt.appendChild(el('span', 'wl'));
          m.work.appendChild(wt);
          E.pinsLayer.insertBefore(m.work, m.pin);
        }
        var who = String(cur.claimed_by || 'Agent').split('@')[0];
        m.work.querySelector('.wl').textContent = who + ' \u00b7 working on #' + cur.number;
      } else if (m.work) {
        m.work.remove();
        m.work = null;
      }
    });
    for (var id in ui.markers) if (!want[id]) { ui.markers[id].pin.remove(); if (ui.markers[id].region) ui.markers[id].region.remove(); if (ui.markers[id].work) ui.markers[id].work.remove(); delete ui.markers[id]; }
    position();
  }
  function position() {
    for (var id in ui.markers) {
      var p = getPin(id);
      if (!p) continue;
      var at = locate(p), m = ui.markers[id];
      // sit just outside the element's top-left corner instead of on top of it (big targets keep the click point)
      var box = { l: at.x, t: at.y, r: at.x, b: at.y };
      var px = at.x, py = at.y;
      if (at.rect && !p.region) { px = at.rect.left; py = at.rect.top; box = { l: at.rect.left, t: at.rect.top, r: at.rect.right, b: at.rect.bottom }; }
      else if (p.region) box = { l: at.x, t: at.y, r: at.x + at.w, b: at.y + at.h };
      px = Math.max(24, px); if (py < 24 && box.b > 0) py = 24;
      m.pin.style.left = Math.round(px) + 'px'; m.pin.style.top = Math.round(py) + 'px';
      var hide = ui.hidden && !isDraft(id) && ui.openId !== id;
      m.pin.style.display = hide ? 'none' : '';
      if (m.region) m.region.style.display = hide ? 'none' : '';
      if (m.work) {
        var bw = box.r - box.l, bh = box.b - box.t;
        var hasBox = (at.rect || p.region) && (bw >= 36 || bh >= 36) && bw > 0 && bh > 0;
        m.work.style.display = hide ? 'none' : '';
        m.work.classList.toggle('boxed', !!hasBox);
        if (hasBox) {
          m.work.style.left = Math.round(box.l - 4) + 'px';
          m.work.style.top = Math.round(box.t - 4) + 'px';
          m.work.style.width = Math.round(bw + 8) + 'px';
          m.work.style.height = Math.round(bh + 8) + 'px';
        } else {
          m.work.style.left = Math.round(px + 6) + 'px';
          m.work.style.top = Math.round(py - 22) + 'px';
          m.work.style.width = '';
          m.work.style.height = '';
        }
      }
      m.at = { x: px, y: py, w: at.w, h: at.h, box: box };
      if (m.region) { m.region.style.left = Math.round(at.x) + 'px'; m.region.style.top = Math.round(at.y) + 'px'; m.region.style.width = at.w + 'px'; m.region.style.height = at.h + 'px'; }
    }
    if (ui.openId && ui.bubble && ui.markers[ui.openId]) placeBubble();
    if (lockedDraft()) showLocked();
  }
  var raf = 0;
  var schedule = function () { if (!raf) raf = requestAnimationFrame(function () { raf = 0; position(); }); };
  window.addEventListener('scroll', schedule, true);
  window.addEventListener('resize', schedule);
  new MutationObserver(schedule).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style'] });

  function showPreview(id) {
    hidePreview();
    if (ui.openId === id || isDraft(id)) return;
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

  // Shared 90+ WPM variable-cadence typing schedule (used for both live agent
  // comment typing in bubbles and synthetic form typing).
  function typingDelays(chars, maxMs) {
    var capMs = maxMs || 7000, raw = [0], total = 0;
    for (var i = 1; i < chars.length; i++) {
      var ch = chars[i], prev = chars[i - 1], jitter = (Math.random() + Math.random()) / 2;
      var ms = 62 + jitter * 76;
      if (ch === prev) ms *= 0.72;
      else if (ch === ' ') ms += 14 + Math.random() * 24;
      else if (/[.,!?;:\n]/.test(ch)) ms += 24 + Math.random() * 44;
      else if (/[a-z]/.test(prev) && /[A-Z0-9@#$%^&*()_+\-=[\]{}|\\/<>]/.test(ch)) ms += 12 + Math.random() * 22;
      if (Math.random() < 0.06) ms += 35 + Math.random() * 55;
      raw.push(ms); total += ms;
    }
    var scale = total > capMs ? capMs / total : 1;
    return raw.map(function (ms, idx) { return idx === 0 ? 0 : Math.max(1, Math.round(ms * scale)); });
  }
  var activeTypeFinish = [];
  function finishTyping() {
    var fns = activeTypeFinish.splice(0);
    fns.forEach(function (fn) { try { fn(); } catch (e) {} });
  }
  function typeIntoEl(node, fullText, onDone) {
    var chars = Array.from(String(fullText || ''));
    if (chars.length <= 1) { node.textContent = String(fullText || ''); if (onDone) onDone(); return; }
    var delays = typingDelays(chars, 2600);
    var txt = document.createTextNode('');
    var caret = el('span', 'typing-caret');
    node.textContent = '';
    node.appendChild(txt);
    node.appendChild(caret);
    var idx = 0, timer = 0, done = false;
    var finish = function () {
      if (done) return;
      done = true;
      clearTimeout(timer);
      txt.data = String(fullText || '');
      if (caret.isConnected) caret.remove();
      if (ui.msgs && ui.msgs.isConnected) ui.msgs.scrollTop = ui.msgs.scrollHeight;
      if (ui.bubble && ui.openId) placeBubble();
      if (onDone) onDone();
    };
    activeTypeFinish.push(finish);
    (function step() {
      if (done || !node.isConnected) { finish(); return; }
      txt.data += chars[idx++];
      if (ui.msgs && ui.msgs.isConnected) ui.msgs.scrollTop = ui.msgs.scrollHeight;
      if (idx >= chars.length) { finish(); return; }
      timer = setTimeout(step, delays[idx]);
    })();
  }

  // ------------------------------------------------------------- bubble
  function closeBubble() {
    finishTyping();
    if (ui.bubble) ui.bubble.remove();
    ui.bubble = null;
    var was = ui.openId;
    ui.openId = null;
    if (isDraft(was) && draftOf(was) && !draftOf(was).text.trim()) dropDraft(was); // nothing typed: nothing to keep
    if (ui.commenting) hoverUnderPointer(); // unlocked: hover highlighting resumes from where the pointer is
    renderMarkers();
    updateCluster();
  }
  function placeBubble() {
    var m = ui.markers[ui.openId];
    if (!m || !m.at) return;
    var w = ui.bubble.offsetWidth || 320, h = ui.bubble.offsetHeight || 160;
    // beside the element (right, else left, else below), so it does not sit on what you are commenting on
    var bx = m.at.box || { l: m.at.x, t: m.at.y, r: m.at.x, b: m.at.y };
    var x = bx.r + 14, y = bx.t - 8;
    if (x + w > innerWidth - 8) {
      x = bx.l - w - 14;
      if (x < 8) { x = Math.max(8, Math.min(innerWidth - w - 8, bx.l)); y = bx.b + 12; if (y + h > innerHeight - 8) y = bx.t - h - 12; }
    }
    y = Math.max(8, Math.min(innerHeight - h - 8, y));
    ui.bubble.style.left = x + 'px';
    ui.bubble.style.top = y + 'px';
  }
  function message(t, fresh, animate, onDone) {
    if (t.from === 'system') {
      var s = el('div', 'sys ' + (t.kind || '') + (fresh ? ' new' : ''));
      s.appendChild(el('i'));
      s.appendChild(el('span', '', t.message + ' · ' + ago(t.at)));
      if (onDone) onDone();
      return s;
    }
    var m = el('div', 'm' + (fresh ? ' new' : ''));
    m.appendChild(avatar(t.author, t.from === 'human'));
    var b = el('div', 'b');
    var n = el('div', 'n', t.from === 'human' ? 'You' : t.author);
    var tm = el('time', '', ago(t.at));
    n.appendChild(tm);
    b.appendChild(n);
    var body = el('div', 'x', animate ? '' : t.message);
    b.appendChild(body);
    m.appendChild(b);
    if (animate) typeIntoEl(body, t.message, onDone);
    else if (onDone) onDone();
    return m;
  }
  function openBubble(id, opts) {
    opts = opts || {};
    finishTyping();
    hidePreview();
    if (ui.bubble) ui.bubble.remove();
    var prev = ui.openId;
    if (isDraft(prev) && prev !== id && draftOf(prev) && !draftOf(prev).text.trim()) dropDraft(prev); // an empty draft is not kept
    ui.openId = id;
    var draft = isDraft(id);
    var p = getPin(id);
    var b = el('div', 'bubble');
    var hd = el('div', 'bh');
    var title = el('div', 't', draft ? (ui.drafts.length > 1 ? 'Comment ' + p.number + ' ' : 'New comment ') : '#' + p.number + ' ');
    var sel = p.selector || (p.anchor && p.anchor.selector) || '';
    var info = draft && ui.els[id] && ui.els[id].isConnected ? describe(ui.els[id]) : p;
    var lab = el('span', '', elementLabel({ tag: info.tag, attrs: info.attrs, text: info.text, selector: sel, region: p.region }) || sel);
    lab.title = sel;
    title.appendChild(lab);
    hd.appendChild(title);
    if (draft) {
      var tb = el('button', 'ib');
      tb.innerHTML = ICON.trash;
      tb.title = 'Remove this draft';
      tb.addEventListener('click', function () { var was = id; closeBubble(); dropDraft(was); renderMarkers(); updateCluster(); });
      hd.appendChild(tb);
    } else {
      var rb = el('button', 'ib ok');
      rb.innerHTML = p.status === 'resolved' ? ICON.undo : ICON.check;
      rb.title = p.status === 'resolved' ? 'Reopen' : 'Resolve';
      rb.addEventListener('click', function () { api('POST', '/pins/' + p.id + '/' + (p.status === 'resolved' ? 'reopen' : 'resolve'), {}).then(function (r) { upsert(r.pin, 'human'); }, function (e) { toast(e.message); }); });
      hd.appendChild(rb);
      var delb = el('button', 'ib delpin');
      delb.innerHTML = ICON.trash;
      delb.title = 'Delete resolved comment';
      delb.style.display = p.status === 'resolved' ? '' : 'none';
      delb.addEventListener('click', function () { clearResolved(p.id); });
      hd.appendChild(delb);
    }
    var mb = el('button', 'ib');
    mb.innerHTML = ICON.minus;
    mb.title = 'Collapse / expand this thread';
    mb.addEventListener('click', function () { ui.bubbleMin = !ui.bubbleMin; b.classList.toggle('min', ui.bubbleMin); placeBubble(); });
    hd.appendChild(mb);
    b.classList.toggle('min', !!ui.bubbleMin);
    var cb = el('button', 'ib');
    cb.innerHTML = ICON.close;
    cb.title = draft ? 'Close, keep the draft (Esc)' : 'Close (Esc)';
    cb.addEventListener('click', closeBubble);
    hd.appendChild(cb);
    b.appendChild(hd);
    var msgs = el('div', 'msgs');
    var thread = p.thread || [];
    var animIdx = opts.animateLast ? thread.length - 1 : -1;
    thread.forEach(function (t, i) {
      var anim = i === animIdx && t.from === 'agent';
      msgs.appendChild(message(t, anim, anim, anim ? opts.onTyped : null));
    });
    if (animIdx < 0 && opts.onTyped) opts.onTyped();
    if (!draft) ui.seen[id] = thread.length;
    if (msgs.childNodes.length) b.appendChild(msgs);
    var comp = el('div', 'comp');
    var ta = el('textarea');
    ta.rows = 1;
    ta.placeholder = draft ? ('Comment for ' + (targetAgent ? displayName(targetAgent) : 'your agent') + ' (Enter to save)') : 'Reply (Enter to post)';
    if (draft) ta.value = p.text;
    var post = el('button', 'post');
    post.innerHTML = ICON.send;
    post.title = draft ? 'Save comment (Enter)' : 'Post reply (Enter)';
    comp.appendChild(ta);
    comp.appendChild(post);
    b.appendChild(comp);
    if (draft) b.appendChild(el('div', 'hint', 'Enter saves it \u00b7 Shift+Enter new line \u00b7 click elsewhere to add another \u00b7 \u2318/Ctrl+Shift+Enter sends all'));
    var grow = function () {
      ta.style.height = 'auto';
      ta.style.height = Math.min(140, ta.scrollHeight) + 'px';
      if (draft) p.text = ta.value;
      post.classList.toggle('ready', !!ta.value.trim());
      if (draft) updateCluster();
    };
    var submit = function () {
      var text = ta.value.trim();
      if (draft) { if (!text) return; p.text = ta.value; closeBubble(); return; } // saved as a draft; comment mode stays on for the next click
      if (!text) return;
      ta.value = '';
      grow();
      api('POST', '/pins/' + p.id + '/reply', { message: text }).then(function (r) { upsert(r.pin, 'human'); }, function (e) { toast(e.message); });
    };
    ta.addEventListener('input', grow);
    ta.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && e.shiftKey) { e.preventDefault(); if (draft) p.text = ta.value; sendDrafts(); return; }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
      if (e.key === 'Escape') { e.preventDefault(); closeBubble(); }
    });
    ['keyup', 'keypress'].forEach(function (t) { ta.addEventListener(t, function (e) { e.stopPropagation(); }); });
    post.addEventListener('click', submit);
    E.ui.appendChild(b);
    ui.bubble = b;
    ui.msgs = msgs;
    renderMarkers();
    placeBubble();
    setTimeout(function () { if (!opts.noFocus) ta.focus(); msgs.scrollTop = msgs.scrollHeight; }, 30);
    if (lockedDraft()) showLocked(); // the outline shows the draft's element, not whatever was hovered last
  }
  function refreshBubble(id, opts) {
    opts = opts || {};
    if (ui.openId !== id || !ui.bubble) { if (opts.onTyped) opts.onTyped(); return; }
    var p = pins[id];
    var seen = ui.seen[id] || 0;
    var msgs = ui.msgs;
    if (!msgs.isConnected) { ui.bubble.insertBefore(msgs, ui.bubble.querySelector('.comp')); }
    var added = (p.thread || []).slice(seen);
    if (added.length) finishTyping();
    var lastAgentIdx = -1;
    if (opts.animate) added.forEach(function (t, i) { if (t.from === 'agent') lastAgentIdx = i; });
    added.forEach(function (t, i) {
      var anim = i === lastAgentIdx;
      msgs.appendChild(message(t, true, anim, anim ? opts.onTyped : null));
    });
    if (lastAgentIdx < 0 && opts.onTyped) opts.onTyped();
    ui.seen[id] = (p.thread || []).length;
    msgs.scrollTop = msgs.scrollHeight;
    var rb = ui.bubble.querySelector('.ib.ok');
    if (rb) { rb.innerHTML = p.status === 'resolved' ? ICON.undo : ICON.check; rb.title = p.status === 'resolved' ? 'Reopen' : 'Resolve'; }
    var delb = ui.bubble.querySelector('.ib.delpin');
    if (delb) delb.style.display = p.status === 'resolved' ? '' : 'none';
    placeBubble();
  }

  function removePins(ids) {
    if (!ids || !ids.length) return;
    var drop = {};
    ids.forEach(function (id) {
      drop[id] = 1;
      delete pins[id];
      delete ui.els[id];
      delete ui.seen[id];
    });
    if (ui.openId && drop[ui.openId]) closeBubble();
    renderMarkers();
    renderPanel();
  }
  function clearResolved(id) {
    api('POST', '/pins/clear', id ? { id: id } : {}).then(function (r) {
      removePins((r && r.ids && r.ids.length) ? r.ids : (id ? [id] : []));
      if (r && r.removed) toast(id ? 'Deleted resolved comment' : ('Cleared ' + r.removed + ' resolved comment' + (r.removed === 1 ? '' : 's')));
    }, function (e) { toast(e.message); });
  }

  // -------------------------------------------------------------- panel
  function renderPanel() {
    var all = [], open = 0, res = 0;
    for (var id in pins) { all.push(pins[id]); if (pins[id].status === 'resolved') res++; else open++; }
    E.count.textContent = String(open);
    updateCluster();
    var segs = shadow.querySelectorAll('.seg button');
    segs[0].textContent = 'Open ' + open;
    segs[1].textContent = 'Resolved ' + res;
    if (E.pclear) {
      E.pclear.classList.toggle('show', res > 0 && ui.filter !== 'open');
      E.pclear.textContent = 'Clear resolved (' + res + ')';
    }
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
      if (p.target_agent) {
        meta.appendChild(document.createTextNode(' '));
        meta.appendChild(el('span', 'chip', 'to ' + p.target_agent));
      }
      var replies = (p.thread || []).filter(function (t) { return t.from !== 'system'; }).length - 1;
      var path = ''; try { path = new URL(p.url).pathname; } catch (e) {}
      meta.appendChild(document.createTextNode('  ' + (replies > 0 ? replies + (replies === 1 ? ' reply · ' : ' replies · ') : '') + path + ' · ' + ago(p.created_at)));
      c.appendChild(meta);
      it.appendChild(c);
      if (p.status === 'resolved') {
        var del = el('button', 'del');
        del.innerHTML = ICON.trash;
        del.title = 'Delete resolved comment';
        del.addEventListener('click', function (ev) { ev.stopPropagation(); clearResolved(p.id); });
        it.appendChild(del);
      }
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
  if (E.pclear) E.pclear.addEventListener('click', function () { clearResolved(); });

  // ----------------------------------------------------------- updates
  var choreoSeq = 0;
  function humanBusyElsewhere(pinId) {
    if (ui.openId && isDraft(ui.openId)) return true;
    if (ui.bubble && ui.openId !== pinId) {
      var ta = ui.bubble.querySelector('textarea');
      if (ta && ta.value.trim()) return true;
    }
    return false;
  }
  function scrollPinIntoView(p) {
    var t = ui.els[p.id];
    if (!t || !t.isConnected) return;
    var r = t.getBoundingClientRect();
    if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) {
      try { t.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) {}
    }
  }
  function markerRect(id) {
    var m = ui.markers[id];
    if (!m || !m.pin || m.pin.style.display === 'none') return null;
    var r = m.pin.getBoundingClientRect();
    return r.width || r.height ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
  }
  function pointAtBubble(agent, label) {
    if (!ui.bubble || !ui.bubble.isConnected) return;
    var r = ui.bubble.getBoundingClientRect();
    fx({ x: r.left + 20, y: r.bottom - 52, width: Math.max(40, r.width - 40), height: 32, agent: agent, label: label, noRing: true });
  }
  function clickResolveBtn(agent, num) {
    if (!ui.bubble || !ui.bubble.isConnected) return;
    var rb = ui.bubble.querySelector('.ib.ok');
    if (!rb) return;
    var r = rb.getBoundingClientRect();
    fx({ x: r.left, y: r.top, width: r.width, height: r.height, agent: agent, label: 'resolved #' + num, click: true, ok: true });
  }
  // Co-worker choreography: when an agent claims, replies to, or resolves a pin
  // on this page, glide its cursor to the pin, click it open, and type its
  // comments live in the bubble.
  function choreographAgentPin(p, kind, prevThreadLen) {
    if (p.page_key !== pageKey() || humanBusyElsewhere(p.id)) return;
    var seq = ++choreoSeq;
    var thread = p.thread || [];
    var added = thread.slice(prevThreadLen || 0);
    var agentMsgs = added.filter(function (t) { return t.from === 'agent'; });
    var who = (agentMsgs.length && agentMsgs[agentMsgs.length - 1].author) || p.claimed_by || p.resolved_by || 'Agent';
    scrollPinIntoView(p);
    var alreadyOpen = ui.openId === p.id && ui.bubble && ui.bubble.isConnected;

    if (kind === 'claimed') {
      var mr = markerRect(p.id);
      if (mr) fx({ x: mr.x, y: mr.y, width: mr.width, height: mr.height, agent: who, label: 'taking #' + p.number, click: true });
      if (!alreadyOpen) {
        setTimeout(function () { if (choreoSeq !== seq || humanBusyElsewhere(p.id) || !pins[p.id]) return; openBubble(p.id, { noFocus: true }); }, mr ? 420 : 0);
      }
      return;
    }

    if (kind === 'replied' && agentMsgs.length) {
      if (alreadyOpen) {
        pointAtBubble(who, 'commenting');
        refreshBubble(p.id, { animate: true });
      } else {
        var mr2 = markerRect(p.id);
        if (mr2) fx({ x: mr2.x, y: mr2.y, width: mr2.width, height: mr2.height, agent: who, label: 'commenting on #' + p.number, click: true });
        setTimeout(function () {
          if (choreoSeq !== seq || humanBusyElsewhere(p.id) || !pins[p.id]) return;
          openBubble(p.id, { noFocus: true, animateLast: true });
          setTimeout(function () { if (choreoSeq === seq) pointAtBubble(who, 'commenting'); }, 120);
        }, mr2 ? 420 : 0);
      }
      return;
    }

    if (kind === 'resolved') {
      var afterNote = function () {
        if (choreoSeq !== seq) return;
        setTimeout(function () { if (choreoSeq === seq) clickResolveBtn(who, p.number); }, 180);
      };
      if (alreadyOpen) {
        if (agentMsgs.length) pointAtBubble(who, 'resolving #' + p.number);
        refreshBubble(p.id, { animate: agentMsgs.length > 0, onTyped: afterNote });
      } else {
        var mr3 = markerRect(p.id);
        if (mr3) fx({ x: mr3.x, y: mr3.y, width: mr3.width, height: mr3.height, agent: who, label: 'resolving #' + p.number, click: true });
        setTimeout(function () {
          if (choreoSeq !== seq || humanBusyElsewhere(p.id) || !pins[p.id]) return;
          openBubble(p.id, { noFocus: true, animateLast: agentMsgs.length > 0, onTyped: afterNote });
        }, mr3 ? 420 : 0);
      }
    }
  }
  function upsert(p, event) {
    if (!p) return;
    var prev = pins[p.id];
    if (prev && (prev.rev || 0) > (p.rev || 0)) return; // an older copy arriving late
    var prevLen = prev ? (prev.thread || []).length : 0;
    pins[p.id] = p;
    if (event === 'created' && (!prev)) ui.seen[p.id] = ui.openId === p.id ? (p.thread || []).length : 0;
    var live = event !== 'load' && event !== 'human' && event !== 'created';
    var becameClaimed = !!(live && prev && prev.status !== 'claimed' && p.status === 'claimed');
    var becameResolved = !!(live && prev && prev.status !== 'resolved' && p.status === 'resolved');
    var hasNewAgentReply = !!(live && (p.thread || []).slice(prevLen).some(function (t) { return t.from === 'agent'; }));
    if (becameClaimed) toast(p.claimed_by + ' picked up #' + p.number);
    if (becameResolved) toast('#' + p.number + ' resolved by ' + p.resolved_by);
    renderMarkers();
    renderPanel();
    if (becameResolved) choreographAgentPin(p, 'resolved', prevLen);
    else if (hasNewAgentReply) choreographAgentPin(p, 'replied', prevLen);
    else if (becameClaimed) { refreshBubble(p.id); choreographAgentPin(p, 'claimed', prevLen); }
    else refreshBubble(p.id);
  }
  function onRoute() { closeBubble(); ui.els = {}; renderMarkers(); }

  // ------------------------------------------------- control cluster
  // Top-right: toolbar, driving strip and draft bar in one place. It collapses
  // into a "broizer" pill (remembered per origin); the pill keeps a Stop button
  // while an agent drives and a Send N button while drafts wait.
  var COLLAPSE_KEY = 'broizer:collapsed';
  var POS_KEY = 'broizer:pos';
  var pos = { ax: 'right', ay: 'bottom', dx: 14, dy: 14 };
  try {
    var savedPos = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
    if (savedPos && (savedPos.ax === 'left' || savedPos.ax === 'right') && (savedPos.ay === 'top' || savedPos.ay === 'bottom')) {
      pos = { ax: savedPos.ax, ay: savedPos.ay, dx: Math.max(8, Number(savedPos.dx) || 14), dy: Math.max(8, Number(savedPos.dy) || 14) };
    }
  } catch (e) {}
  function applyPos() {
    var r = E.cl.getBoundingClientRect();
    var maxX = Math.max(8, window.innerWidth - (r.width || 160) - 8);
    var maxY = Math.max(8, window.innerHeight - (r.height || 40) - 8);
    var dx = Math.min(Math.max(8, pos.dx), maxX);
    var dy = Math.min(Math.max(8, pos.dy), maxY);
    E.cl.style.left = pos.ax === 'left' ? dx + 'px' : 'auto';
    E.cl.style.right = pos.ax === 'right' ? dx + 'px' : 'auto';
    E.cl.style.top = pos.ay === 'top' ? dy + 'px' : 'auto';
    E.cl.style.bottom = pos.ay === 'bottom' ? dy + 'px' : 'auto';
    E.cl.classList.toggle('at-top', pos.ay === 'top');
    E.cl.classList.toggle('at-left', pos.ax === 'left');
    E.ui.style.setProperty('--pt', pos.ax === 'right' && pos.ay === 'top' ? 'calc(var(--ch, 44px) + ' + (dy + 12) + 'px)' : '12px');
    E.ui.style.setProperty('--pb', pos.ax === 'right' && pos.ay === 'bottom' ? 'calc(var(--ch, 44px) + ' + (dy + 12) + 'px)' : '12px');
  }
  var suppressPillClick = false;
  E.pill.addEventListener('pointerdown', function (e) {
    if (e.button !== 0) return;
    var sx = e.clientX, sy = e.clientY, r = E.cl.getBoundingClientRect(), moved = false;
    var onMove = function (ev) {
      var mx = ev.clientX - sx, my = ev.clientY - sy;
      if (!moved && Math.hypot(mx, my) < 5) return;
      if (!moved) { moved = true; E.cl.classList.add('dragging'); }
      var cr = E.cl.getBoundingClientRect();
      var left = Math.min(Math.max(8, r.left + mx), Math.max(8, window.innerWidth - cr.width - 8));
      var top = Math.min(Math.max(8, r.top + my), Math.max(8, window.innerHeight - cr.height - 8));
      E.cl.style.left = left + 'px'; E.cl.style.right = 'auto';
      E.cl.style.top = top + 'px'; E.cl.style.bottom = 'auto';
      E.cl.classList.toggle('at-top', top + cr.height / 2 < window.innerHeight / 2);
      E.cl.classList.toggle('at-left', left + cr.width / 2 < window.innerWidth / 2);
    };
    var onUp = function () {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
      if (!moved) return;
      E.cl.classList.remove('dragging');
      suppressPillClick = true;
      setTimeout(function () { suppressPillClick = false; }, 0);
      var cr = E.cl.getBoundingClientRect();
      var ax = cr.left + cr.width / 2 < window.innerWidth / 2 ? 'left' : 'right';
      var ay = cr.top + cr.height / 2 < window.innerHeight / 2 ? 'top' : 'bottom';
      pos = {
        ax: ax,
        ay: ay,
        dx: Math.round(ax === 'left' ? cr.left : window.innerWidth - cr.right),
        dy: Math.round(ay === 'top' ? cr.top : window.innerHeight - cr.bottom)
      };
      try { localStorage.setItem(POS_KEY, JSON.stringify(pos)); } catch (err) {}
      applyPos();
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
  });
  window.addEventListener('resize', applyPos);
  var tipDone = function () { try { return localStorage.getItem('broizer:tip') === '1'; } catch (e) { return true; } };
  ui.hidden = false;
  try { ui.hidden = localStorage.getItem('broizer:markers') === 'hidden'; } catch (e) {}
  // H / the eye button hides the sent comments' markers (unsent drafts stay visible); remembered per origin
  function setHidden(on) {
    ui.hidden = !!on;
    try { localStorage.setItem('broizer:markers', ui.hidden ? 'hidden' : 'shown'); } catch (e) {}
    if (ui.hidden && ui.openId && !isDraft(ui.openId)) closeBubble();
    hidePreview();
    renderMarkers();
    updateCluster();
    toast(ui.hidden ? 'Comment markers hidden \u00b7 press H to show' : 'Comment markers shown');
  }
  var collapsed = false;
  try { collapsed = localStorage.getItem(COLLAPSE_KEY) === '1'; } catch (e) {}
  function setCollapsed(on, remember) {
    collapsed = !!on;
    if (collapsed && ui.picker) togglePicker(false);
    if (remember !== false) { try { localStorage.setItem(COLLAPSE_KEY, collapsed ? '1' : '0'); } catch (e) {} }
    E.cl.classList.toggle('collapsed', collapsed);
    E.pill.setAttribute('aria-expanded', String(!collapsed));
    updateCluster();
  }
  function updateCluster() {
    var n = ready().length;
    var open = 0;
    for (var id in pins) if (pins[id].status !== 'resolved') open++;
    E.cl.classList.toggle('hasdrafts', n > 0);
    E.bopen.textContent = String(open);
    E.bopen.classList.toggle('show', open > 0);
    E.bdr.textContent = String(n);
    E.bdr.classList.toggle('show', n > 0);
    var mac = /Mac|iPhone|iPad/.test(navigator.platform);
    E.msend.textContent = 'Send (' + n + ')';
    E.send.disabled = n === 0;
    E.send.innerHTML = 'Send (' + n + ') <span class="kbd">' + (mac ? '\u2318\u21e7\u21b5' : 'Ctrl+Shift+\u21b5') + '</span>';
    E.send.title = n ? 'Send all ' + n + ' comment' + (n === 1 ? '' : 's') + ' to ' + (targetAgent ? displayName(targetAgent) : 'your agent') + ' together' : 'Nothing to send yet: press C and click anything';
    var word = n === 1 ? '1 unsent comment' : n + ' unsent comments';
    var tip = !tipDone();
    E.db.classList.toggle('show', n > 0 || ui.commenting || ui.confirm || tip);
    E.dk.style.display = ui.confirm ? '' : 'none';
    E.dd.style.display = n > 0 ? '' : 'none';
    E.dd.classList.toggle('danger', ui.confirm);
    E.dd.textContent = ui.confirm ? 'Discard ' + n : 'Discard';
    E.dbt.innerHTML = '';
    if (ui.confirm) E.dbt.appendChild(document.createTextNode('Discard ' + word + '?'));
    else if (n > 0) { E.dbt.appendChild(el('b', '', word)); E.dbt.appendChild(document.createTextNode(' \u00b7 click anywhere to add more, then Send')); }
    else if (ui.commenting) E.dbt.textContent = 'Click anything or drag a region \u00b7 Enter saves it \u00b7 add as many as you like';
    else E.dbt.textContent = 'Press C, click anything, Enter. Add several, then Send them together.';
    E.bh.innerHTML = ui.hidden ? ICON.eyeoff : ICON.eye;
    E.bh.classList.toggle('off', !!ui.hidden);
    E.bh.title = ui.hidden ? 'Show comment markers (H)' : 'Hide comment markers (H)';
    var h = E.cl.offsetHeight;
    if (h) E.ui.style.setProperty('--ch', h + 'px');
  }
  E.pill.addEventListener('click', function () { if (suppressPillClick) return; setCollapsed(!collapsed); });
  E.dk.addEventListener('click', function () { ui.confirm = false; updateCluster(); });
  E.dd.addEventListener('click', function () { if (ui.confirm) discardDrafts(); else { ui.confirm = true; updateCluster(); } });
  E.send.addEventListener('click', sendDrafts);
  E.bh.addEventListener('click', function () { setHidden(!ui.hidden); });
  E.msend.addEventListener('click', sendDrafts);
  E.bc.addEventListener('click', function () { closeBubble(); setCommenting(!ui.commenting); });
  E.bl.addEventListener('click', function () { togglePanel(); });
  E.presence.addEventListener('click', function (ev) { ev.stopPropagation(); togglePicker(); });
  document.addEventListener('click', function (ev) { if (ui.picker && !ours(ev.target)) togglePicker(false); }, true);
  shadow.addEventListener('click', function (ev) { if (ui.picker && !E.apick.contains(ev.target) && !E.presence.contains(ev.target)) togglePicker(false); });
  if (E.bd) {
    E.bd.addEventListener('click', function () {
      control = !control;
      try { sessionStorage.setItem('broizer:control', control ? '1' : ''); } catch (e) {}
      E.bd.classList.toggle('on', control);
      registerTab();
      drive({ live: control });
      toast(control ? (targetAgent ? displayName(targetAgent) + ' may now drive this tab' : 'Agents may now drive this tab') : 'Agent control off');
    });
    E.bd.classList.toggle('on', control);
  }
  // leaving the page would lose unsent drafts: let the browser ask first
  window.addEventListener('beforeunload', function (e) { if (ready().length) { e.preventDefault(); e.returnValue = ''; } });
  if (typeof ResizeObserver === 'function') new ResizeObserver(function () { var h = E.cl.offsetHeight; if (h) E.ui.style.setProperty('--ch', h + 'px'); }).observe(E.cl);
  setCollapsed(collapsed, false);
  applyPos();
  var typing = function (t) { return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)); };
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      if (ui.picker) { togglePicker(false); return; }
      if (ui.confirm) { ui.confirm = false; updateCluster(); return; }
      if (ui.bubble) { closeBubble(); return; }
      if (ui.commenting) { setCommenting(false); return; }
      if (ui.panel) togglePanel(false);
      return;
    }
    // focus inside our own shadow root (a clicked toolbar button) is not "typing"; a textarea is
    var typingHere = typing(e.target) || (ours(e.target) && typing(shadow.activeElement));
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && e.shiftKey && ready().length) { e.preventDefault(); sendDrafts(); return; }
    if (ds.hotkey === 'false' || e.metaKey || e.ctrlKey || e.altKey || typingHere) return;
    if (e.key === 'c' || e.key === 'C') { e.preventDefault(); closeBubble(); setCommenting(!ui.commenting); }
    if (e.key === 'h' || e.key === 'H') { e.preventDefault(); setHidden(!ui.hidden); }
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
    E.cl.classList.toggle('drv', showIt);
    E.cl.classList.toggle('paused', !!dstate.paused);
    E.strip.classList.toggle('paused', !!dstate.paused);
    E.strip.classList.toggle('busy', !!dstate.action && !dstate.paused);
    // While the agent acts, our strip, toolbar and pins must not take its clicks
    // (Playwright would wait 15 s for an element covered by the strip).
    E.ui.classList.toggle('acting', !!dstate.action && !dstate.paused);
    var who = dstate.agent || (agentsOnline[0] || 'Agent');
    E.who.textContent = dstate.paused ? 'Stopped' : SESSION ? displayName(who) + ' is driving' : (targetAgent ? displayName(targetAgent) + ' may drive this tab' : 'Agents may drive this tab');
    E.what.textContent = dstate.paused ? 'the agent will ask before continuing' : dstate.action ? (dstate.label || dstate.action) + '…' : '';
    E.sbtn.textContent = dstate.paused ? 'Resume' : 'Stop';
    E.sbtn.className = 'sbtn' + (dstate.paused ? '' : ' stop');
    E.mstop.textContent = dstate.paused ? 'Resume' : 'Stop';
    E.mstop.title = dstate.paused ? 'Let the agent continue' : 'Stop the agent';
    E.mstop.className = 'mini stop' + (dstate.paused ? ' resume' : '');
  }
  var onStop = function () {
    if (SESSION) {
      var resume = !!dstate.paused;
      api('POST', '/sessions/' + encodeURIComponent(SESSION) + '/' + (resume ? 'resume' : 'stop'), {}).then(function () { drive({ paused: !resume }); }, function (e) { toast(e.message); });
    } else if (E.bd) E.bd.click();
  };
  E.sbtn.addEventListener('click', onStop);
  E.mstop.addEventListener('click', onStop);
  state.drive = drive;

  function fx(a) {
    var cx = a.x + a.width / 2, cy = a.y + a.height / 2;
    var agentName = a.agent || dstate.agent || 'agent';
    var col = a.ok ? '#16a34a' : 'hsl(' + hue(String(agentName)) + ' 66% 52%)';
    E.acur.style.color = col;
    E.atag.style.background = col;
    E.acur.style.opacity = '1';
    E.acur.style.transform = 'translate(' + Math.round(cx) + 'px,' + Math.round(cy) + 'px)';
    E.atag.textContent = agentName.split('@')[0] + (a.label ? ' \u00b7 ' + a.label : '');
    if (a.noRing) {
      E.aring.style.opacity = '0';
    } else {
      boxTo(E.aring, { left: a.x - 4, top: a.y - 4, width: a.width + 8, height: a.height + 8 });
      E.aring.style.borderColor = col;
      E.aring.style.opacity = '1';
    }
    if (a.click || a.label === 'click') {
      setTimeout(function () {
        var r = el('div', 'ripple' + (a.ok ? ' ok' : ''));
        r.style.left = cx + 'px'; r.style.top = cy + 'px';
        E.ui.appendChild(r);
        setTimeout(function () { r.remove(); }, 700);
      }, 400);
    }
    // While a browser action is in flight, keep the spotlight lit until drive({ action: null }) fades it.
    if (dstate.action) clearTimeout(fxTimer);
    else fxHide(2600);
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
    if (!l && n.labels && n.labels.length) l = n.labels[0].textContent;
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
  function matchStr(hay, needle, exact) {
    var h = String(hay || '').replace(/\s+/g, ' ').trim();
    var q = String(needle || '').replace(/\s+/g, ' ').trim();
    if (!q) return false;
    return exact ? h === q : h.toLowerCase().indexOf(q.toLowerCase()) >= 0;
  }
  function targetEl(a, allowText) {
    if (a.ref) return refEl(a.ref);
    if (a.selector) {
      var list = document.querySelectorAll(a.selector);
      for (var i = 0; i < list.length; i++) if (!host.contains(list[i]) && visible(list[i])) return list[i];
      throw new Error('no visible element matches selector ' + a.selector);
    }
    var exact = !!a.exact, want = a.label || a.placeholder || a.name || (allowText ? a.text : '');
    if (a.role || want) {
      var all = document.body ? document.body.querySelectorAll('*') : [];
      var exactHit = null, subHit = null;
      for (var j = 0; j < all.length; j++) {
        var el = all[j];
        if (host.contains(el) || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName) || !visible(el)) continue;
        if (a.placeholder) {
          if (matchStr(el.placeholder, a.placeholder, true)) { exactHit = el; break; }
          if (!exact && !subHit && matchStr(el.placeholder, a.placeholder, false)) subHit = el;
          continue;
        }
        var r = roleOf(el);
        if (a.label) {
          if (!/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !el.isContentEditable) continue;
          if (matchStr(nameOf(el), a.label, true)) { exactHit = el; break; }
          if (!exact && !subHit && matchStr(nameOf(el), a.label, false)) subHit = el;
          continue;
        }
        if (a.role) {
          if (r !== a.role) continue;
          if (!want) { exactHit = el; break; }
          if (matchStr(nameOf(el), want, true)) { exactHit = el; break; }
          if (!exact && !subHit && matchStr(nameOf(el), want, false)) subHit = el;
          continue;
        }
        if (r && !/^(list|form|main|navigation)$/.test(r)) {
          if (matchStr(nameOf(el), want, true)) { exactHit = el; break; }
          if (!exact && !subHit && matchStr(nameOf(el), want, false)) subHit = el;
        }
      }
      if (exactHit || subHit) return exactHit || subHit;
      if (allowText && a.text) {
        for (var k = 0; k < all.length; k++) {
          var el2 = all[k];
          if (host.contains(el2) || el2.firstElementChild || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el2.tagName) || !visible(el2)) continue;
          if (matchStr(el2.textContent, a.text, exact)) return el2;
        }
      }
      throw new Error('no visible element matching target; take a snapshot and pass ref');
    }
    throw new Error('target required (ref, text, label, role, placeholder or selector)');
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
  // Real (trusted) input: with the browser extension, while agents may drive,
  // its worker clicks and types through chrome.debugger at the element's point
  // on screen. Resolves null without it: then synthetic DOM events, as always.
  function real(n, type, extra) {
    if (!(T && T.input)) return Promise.resolve(null);
    var c = { type: type };
    if (n) {
      var b = n.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2, hit = under(x, y);
      // a real click lands on whatever is on top (Playwright refuses too)
      if (hit && hit !== n && !n.contains(hit) && !hit.contains(n)) return Promise.reject(new Error('the element is covered by ' + selectorFor(hit) + ' at that point; scroll, close it, or act on that instead'));
      c.x = x; c.y = y;
    }
    for (var k in extra) c[k] = extra[k];
    return T.input(c);
  }
  var editable = function (n) { return n.isContentEditable || n.tagName === 'TEXTAREA' || (n.tagName === 'INPUT' && !/^(checkbox|radio|file|range|color|submit|button|reset|image)$/i.test(n.type || '')); };
  function selectAll(n) { try { if (n.select) n.select(); else { var r = document.createRange(); r.selectNodeContents(n); var s = getSelection(); s.removeAllRanges(); s.addRange(r); } } catch (e) {} }
  function typeSynthetic(n, str, replace) {
    var chars = Array.from(String(str || '')), delays = typingDelays(chars);
    if (replace) setValue(n, '');
    return chars.reduce(function (p, ch, idx) {
      return p.then(function () { return delays[idx] > 0 ? sleep(delays[idx]) : null; }).then(function () {
        n.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
        if ('value' in n) setValue(n, (n.value || '') + ch);
        n.dispatchEvent(new KeyboardEvent('keyup', { key: ch, bubbles: true }));
      });
    }, Promise.resolve());
  }
  var enter = function (n) { return real(null, 'press', { key: 'Enter' }).then(function (r) { if (r === null) key(n, 'Enter'); }); };
  var CMDS = {
    snapshot: function () { return snapshot(); },
    text: function (a) {
      var t = ((document.body && document.body.innerText) || '').trim();
      if (a.grep) {
        try {
          var re = new RegExp(a.grep, 'i'), ls = t.split('\n'), keep = [], around = Number(a.around || 0);
          for (var i = 0; i < ls.length; i++) if (re.test(ls[i])) for (var j = Math.max(0, i - around); j <= Math.min(ls.length - 1, i + around); j++) if (keep.indexOf(j) < 0) keep.push(j);
          t = keep.map(function (idx) { return ls[idx]; }).join('\n');
        } catch (e) {}
      }
      return t.slice(0, Number(a.max) || 6000);
    },
    click: function (a, ag) { var n = targetEl(a, true); return point(n, 'click', ag).then(function () { return real(n, 'click'); }).then(function (r) { if (r === null) { ['pointerdown', 'mousedown', 'pointerup', 'mouseup'].forEach(function (t) { mouse(n, t); }); n.click(); if (n.focus) n.focus(); } return sleep(150).then(snapshot); }); },
    hover: function (a, ag) { var n = targetEl(a, true); return point(n, 'hover', ag).then(function () { return real(n, 'move'); }).then(function (r) { if (r === null) ['pointerover', 'mouseover', 'mouseenter', 'mousemove'].forEach(function (t) { mouse(n, t); }); return snapshot(); }); },
    fill: function (a, ag) {
      var n = targetEl(a, false), text = String(a.text || '');
      return point(n, 'type', ag).then(function () {
        n.focus();
        if (!editable(n) || !(T && T.input)) return null;
        selectAll(n); // typing replaces what is there
        return real(null, 'fill', { text: text });
      }).then(function (r) {
        if (r === null) return editable(n) ? typeSynthetic(n, text, true) : setValue(n, text);
      }).then(function () { if (a.submit) return enter(n); }).then(function () { return sleep(100).then(snapshot); });
    },
    type: function (a, ag) {
      var hasTarget = !!(a.ref || a.selector || a.label || a.placeholder || a.role || a.name);
      var n = hasTarget ? targetEl(a, false) : document.activeElement || document.body;
      return (hasTarget ? point(n, 'type', ag) : Promise.resolve()).then(function () {
        n.focus && n.focus();
        return real(null, 'type', { text: String(a.text || '') });
      }).then(function (r) {
        if (r === null) return typeSynthetic(n, String(a.text || ''), false);
      }).then(function () { if (a.submit) return enter(n); }).then(function () { return sleep(100).then(snapshot); });
    },
    press: function (a) { return real(null, 'press', { key: String(a.key || 'Enter') }).then(function (r) { if (r === null) key(document.activeElement || document.body, String(a.key || 'Enter')); return sleep(100).then(snapshot); }); },
    // a <select> is set, not clicked (its popup is native UI; Playwright does the same)
    select: function (a, ag) { var n = targetEl(a, false); return point(n, 'select', ag).then(function () { var v = [].concat(a.value)[0]; var opt = Array.prototype.find.call(n.options, function (o) { return o.value === v || o.textContent.trim() === v; }); setValue(n, opt ? opt.value : v); return snapshot(); }); },
    eval: function (a) { return real(null, 'eval', { code: String(a.code) }).then(function (r) { if (r !== null) return r; var f = new Function('return (' + a.code + ')')(); return Promise.resolve(typeof f === 'function' ? f() : f).then(function (v) { try { return JSON.stringify(v, null, 2); } catch (e) { return String(v); } }); }); },
    screenshot: function () { return real(null, 'screenshot', {}).then(function (r) { if (r === null) throw new Error('screenshots of your own tab need the broizer browser extension; use a Playwright session (pass session: "playwright")'); return r; }); },
    goto: function (a) { if (a.url && a.url === location.href) return snapshot(); setTimeout(function () { location.href = a.url; }, 50); return 'navigating to ' + a.url + '; take a snapshot once it loads'; },
    back: function () { setTimeout(function () { history.back(); }, 50); return 'going back; take a snapshot once it loads'; },
    reload: function () { setTimeout(function () { location.reload(); }, 50); return 'reloading ' + location.href + '; take a snapshot once it loads'; }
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
    mode: function () { return ui.commenting; },
    hidden: function () { return !!ui.hidden; },
    sendLabel: function () { return E.send.textContent + (E.send.disabled ? ' [disabled]' : ''); },
    markerStyle: function (id) { var m = ui.markers[id]; if (!m) return null; var cs = getComputedStyle(m.pin); return { opacity: +cs.opacity, width: parseFloat(cs.width), display: cs.display, text: m.pin.textContent }; },
    isCollapsed: function () { return collapsed; },
    selector: function (n) { var e = typeof n === 'string' ? document.querySelector(n) : n; return e ? selectorFor(e) : null; },
    rect: function (name) {
      var n = { send: E.send, eye: E.bh, discard: E.dd, keep: E.dk, pill: E.pill, stop: E.mstop, strip: E.strip, cluster: E.cl, minisend: E.msend, panel: E.panel, bubble: ui.bubble, trash: ui.bubble && ui.bubble.querySelector('.ib'), comment: E.bc, list: E.bl, drive: E.bd, presence: E.presence, picker: E.apick, clear: E.pclear, resolved: shadow.querySelector('.seg button[data-f="resolved"]'), reply: ui.bubble && ui.bubble.querySelector('textarea') }[name];
      var pm = /^pin:(.+)$/.exec(name);
      if (pm) n = ui.markers[pm[1]] && ui.markers[pm[1]].pin;
      var m = /^draft(\d+)$/.exec(name);
      if (m) { var dd = ui.drafts[m[1] - 1]; n = dd && ui.markers[dd.id] && ui.markers[dd.id].pin; }
      if (!n) return null;
      var r = n.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2, visible: r.width > 0 && r.height > 0 && getComputedStyle(n).display !== 'none' };
    },
    collapse: function (on) { setCollapsed(on === undefined ? !collapsed : on); return collapsed; },
    drafts: function () { return ui.drafts.map(function (d) { return { id: d.id, number: d.number, text: d.text }; }); },
    send: sendDrafts,
    control: function (on) { if (E.bd && !!on !== control) E.bd.click(); return control; },
    target: function (name) { if (name !== undefined) setTargetAgent(name || '', true); return targetAgent || null; },
    agentCursor: function () { return E.acur.style.opacity === '1'; },
    workboxes: function () { return Object.keys(ui.markers).filter(function (id) { return ui.markers[id].work && ui.markers[id].work.style.display !== 'none'; }).length; },
    pins: function () { return Object.keys(pins).map(function (id) { var p = pins[id]; return { id: id, number: p.number, status: p.status, claimed_by: p.claimed_by, thread: (p.thread || []).length }; }); }
  };

  if (SESSION) drive({});
  connectLive();
})();
