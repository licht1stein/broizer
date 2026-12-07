/*! telltale browser client: pins + console/errors/failed requests for coding agents.
 *  One dependency-free file. It does nothing unless a page includes it:
 *    <script src="/__telltale/telltale.js" data-telltale></script>
 *  Options (data-* attributes on that <script> tag):
 *    data-endpoint        collector base URL (default: the folder the script came from)
 *    data-token           shared token, if the collector was started with --token
 *    data-capture         comma list of pins,console,errors,network (default all)
 *    data-console-levels  default "log,info,warn,error" (add "debug" if wanted)
 *    data-network-bodies  "true" to attach up to 2 KB of failed response bodies
 *    data-ui              "false" for headless capture (no toolbar, no picker)
 *    data-hotkey          "false" to disable Alt+Shift+T (toggle picking)
 *    data-session         free-form label stored with every event
 *    data-position        bottom-right (default) | bottom-left | top-right | top-left
 *    data-enabled         "false" to ship the tag but keep it inert
 *  Some ideas and code (closed shadow root, selector strategy, beacon posting)
 *  come from the Wire browser strip by the same author.
 */
(function () {
  'use strict';

  var VERSION = '0.1.0';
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

  var api = { version: VERSION, scrubString: scrubString, formatArg: formatArg, cap: cap };

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    if (typeof module === 'object' && module.exports) module.exports = api;
    return;
  }
  if (window.__telltale && window.__telltale.installed) return;

  // ---------------------------------------------------------------- config
  var script = document.currentScript || document.querySelector('script[data-telltale]');
  var ds = (script && script.dataset) || {};
  if (ds.enabled === 'false') return;
  var src = script && script.src ? script.src : location.href;
  var endpoint;
  try {
    endpoint = ds.endpoint ? new URL(ds.endpoint, src).href : src.replace(/\/telltale(\.min)?\.js(\?.*)?$/, '');
    if (endpoint === src) endpoint = new URL('/__telltale', location.href).href;
  } catch (e) {
    endpoint = '/__telltale';
  }
  endpoint = endpoint.replace(/\/+$/, '');
  var token = ds.token || '';
  if (!token) {
    try { token = new URL(src).searchParams.get('t') || ''; } catch (e) {}
  }
  var capture = (ds.capture || 'pins,console,errors,network').split(',').map(function (s) { return s.trim(); });
  var has = function (k) { return capture.indexOf(k) >= 0; };
  var levels = (ds.consoleLevels || 'log,info,warn,error').split(',').map(function (s) { return s.trim(); });
  var cfg = {
    endpoint: endpoint,
    session: ds.session || '',
    networkBodies: ds.networkBodies === 'true',
    ui: ds.ui !== 'false' && has('pins'),
    hotkey: ds.hotkey !== 'false',
    position: ds.position || 'bottom-right',
    flushMs: 2000,
    maxEvent: 8000,
    maxQueue: 500,
    maxBatchBytes: 60000
  };

  var tab = 't_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  var seq = 0;
  var origFetch = window.fetch ? window.fetch.bind(window) : null;
  var origConsole = {};
  var busy = false; // re-entrancy guard: never capture our own activity

  var state = { installed: true, version: VERSION, config: cfg, tab: tab, dropped: 0 };
  window.__telltale = state;

  var isOwnUrl = function (u) {
    try { return new URL(u, location.href).href.indexOf(endpoint) === 0; } catch (e) { return false; }
  };
  var pageUrl = function () { return scrubString(location.href); };

  // ----------------------------------------------------------------- queue
  var queue = [];
  var timer = null;

  function shrink(ev) {
    var s = JSON.stringify(ev);
    if (s.length <= cfg.maxEvent) return ev;
    ['message', 'stack', 'body', 'html', 'text'].forEach(function (k) {
      if (typeof ev[k] === 'string') ev[k] = cap(ev[k], Math.floor(cfg.maxEvent / 4));
    });
    if (ev.args) ev.args = ev.args.slice(0, 5).map(function (a) { return cap(a, 500); });
    return ev;
  }

  function scrubDeep(v) {
    if (typeof v === 'string') return scrubString(v);
    if (Array.isArray(v)) return v.map(scrubDeep);
    if (v && typeof v === 'object') {
      var o = {};
      for (var k in v) if (Object.prototype.hasOwnProperty.call(v, k)) o[k] = scrubDeep(v[k]);
      return o;
    }
    return v;
  }

  function push(ev, now) {
    ev.ts = new Date().toISOString();
    ev.tab = tab;
    ev.seq = ++seq;
    if (cfg.session) ev.session = cfg.session;
    if (!ev.page) ev.page = pageUrl();
    ev = shrink(scrubDeep(ev));
    queue.push(ev);
    while (queue.length > cfg.maxQueue) {
      var i = -1;
      for (var j = 0; j < queue.length; j++) if (queue[j].type !== 'pin') { i = j; break; }
      queue.splice(i < 0 ? 0 : i, 1);
      state.dropped++;
    }
    if (now) quiet();
    else if (!timer) timer = setTimeout(function () { timer = null; quiet(); }, cfg.flushMs);
    return ev;
  }

  var retries = 0;
  // Internal flushes must never surface as unhandled rejections: we capture
  // those ourselves, which would loop.
  function quiet(useBeacon) { flush(useBeacon).catch(function () {}); }
  function flush(useBeacon) {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!queue.length) return Promise.resolve();
    var batch = [];
    var bytes = 0;
    while (queue.length && batch.length < 100) {
      var size = JSON.stringify(queue[0]).length;
      if (batch.length && bytes + size > cfg.maxBatchBytes) break;
      bytes += size;
      batch.push(queue.shift());
    }
    var payload = { events: batch, v: VERSION };
    if (token) payload.token = token;
    if (state.dropped) { payload.dropped = state.dropped; state.dropped = 0; }
    var body = JSON.stringify(payload);
    var url = endpoint;
    var after = function () { if (queue.length) quiet(useBeacon); };
    if (useBeacon && navigator.sendBeacon) {
      try {
        if (navigator.sendBeacon(url, new Blob([body], { type: 'text/plain;charset=UTF-8' }))) { after(); return Promise.resolve(); }
      } catch (e) {}
    }
    if (!origFetch) return Promise.resolve();
    busy = true;
    var p = origFetch(url, { method: 'POST', body: body, keepalive: body.length < 60000, credentials: 'omit', headers: { 'content-type': 'text/plain;charset=UTF-8' } });
    busy = false;
    return p.then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      retries = 0;
      return res.json().catch(function () { return {}; });
    }).then(function (r) {
      after();
      return r;
    }, function (err) {
      // Keep pins for a retry; drop logs so a dead collector can't pile up memory.
      var pins = batch.filter(function (e) { return e.type === 'pin'; });
      if (pins.length && retries < 5) {
        retries++;
        queue = pins.concat(queue);
        setTimeout(function () { quiet(); }, 1000 * retries);
      }
      throw err;
    });
  }

  window.addEventListener('pagehide', function () { quiet(true); });
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') quiet(true); });

  // --------------------------------------------------------------- capture
  function navEvent(kind) {
    push({
      type: 'nav', kind: kind, title: cap(document.title, 200), referrer: scrubString(document.referrer || ''),
      viewport: { width: innerWidth, height: innerHeight, dpr: window.devicePixelRatio || 1 },
      user_agent: navigator.userAgent
    });
  }
  navEvent('load');
  ['pushState', 'replaceState'].forEach(function (m) {
    var orig = history[m];
    if (typeof orig !== 'function') return;
    history[m] = function () {
      var r = orig.apply(this, arguments);
      try { navEvent(m); } catch (e) {}
      return r;
    };
  });
  window.addEventListener('popstate', function () { navEvent('popstate'); });

  if (has('console')) {
    levels.forEach(function (level) {
      var orig = console[level];
      if (typeof orig !== 'function') return;
      origConsole[level] = orig;
      console[level] = function () {
        if (!busy) {
          busy = true;
          try {
            var args = Array.prototype.slice.call(arguments, 0, 10).map(function (a) { return cap(formatArg(a), 2000); });
            push({ type: 'console', level: level, message: cap(args.join(' '), 4000), args: args });
          } catch (e) {}
          busy = false;
        }
        return orig.apply(this, arguments);
      };
    });
  }

  if (has('errors')) {
    window.addEventListener('error', function (e) {
      var t = e.target;
      if (t && t !== window && t.tagName) {
        // Resource load failure (img/script/link), seen only in capture phase.
        push({ type: 'error', kind: 'resource', message: 'failed to load ' + t.tagName.toLowerCase(), url: scrubString(t.src || t.href || ''), tag: t.tagName.toLowerCase() });
        return;
      }
      push({
        type: 'error', kind: 'error', message: cap(e.message || (e.error && e.error.message) || 'error', 2000),
        source: scrubString(e.filename || ''), line: e.lineno, column: e.colno,
        stack: e.error && e.error.stack ? cap(String(e.error.stack), 4000) : ''
      });
    }, true);
    window.addEventListener('unhandledrejection', function (e) {
      var r = e.reason;
      push({
        type: 'error', kind: 'unhandledrejection',
        message: cap(r instanceof Error ? (r.name + ': ' + r.message) : formatArg(r), 2000),
        stack: r && r.stack ? cap(String(r.stack), 4000) : ''
      });
    });
  }

  if (has('network')) {
    if (origFetch) {
      window.fetch = function (input, init) {
        var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        var url = typeof input === 'string' ? input : input && input.url ? input.url : String(input);
        var started = Date.now();
        var own = busy || isOwnUrl(url);
        var p = origFetch.apply(window, arguments);
        if (own) return p;
        return p.then(function (res) {
          if (!res.ok) {
            var ev = { type: 'network', api: 'fetch', method: method, url: scrubString(new URL(url, location.href).href), status: res.status, status_text: res.statusText, duration_ms: Date.now() - started };
            if (cfg.networkBodies) {
              res.clone().text().then(function (t) { ev.body = cap(t, 2000); push(ev); }, function () { push(ev); });
            } else push(ev);
          }
          return res;
        }, function (err) {
          if (!(err && err.name === 'AbortError')) {
            push({ type: 'network', api: 'fetch', method: method, url: scrubString(String(url)), status: 0, error: cap(String(err && err.message || err), 500), duration_ms: Date.now() - started });
          }
          throw err;
        });
      };
    }
    if (window.XMLHttpRequest) {
      var XP = XMLHttpRequest.prototype;
      var origOpen = XP.open;
      var origSend = XP.send;
      XP.open = function (method, url) {
        this.__tt = { method: String(method || 'GET').toUpperCase(), url: String(url) };
        return origOpen.apply(this, arguments);
      };
      XP.send = function () {
        var xhr = this;
        var meta = xhr.__tt;
        if (meta && !isOwnUrl(meta.url)) {
          var started = Date.now();
          var aborted = false;
          xhr.addEventListener('abort', function () { aborted = true; });
          xhr.addEventListener('loadend', function () {
            if (aborted || (xhr.status > 0 && xhr.status < 400)) return;
            var ev = { type: 'network', api: 'xhr', method: meta.method, url: scrubString(new URL(meta.url, location.href).href), status: xhr.status, status_text: xhr.statusText || '', duration_ms: Date.now() - started };
            if (xhr.status === 0) ev.error = 'network error or CORS';
            if (cfg.networkBodies && (xhr.responseType === '' || xhr.responseType === 'text')) {
              try { ev.body = cap(xhr.responseText, 2000); } catch (e) {}
            }
            push(ev);
          });
        }
        return origSend.apply(this, arguments);
      };
    }
  }

  // ------------------------------------------------------ element details
  var esc = function (s) {
    return window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  };

  function selectorFor(node) {
    if (!(node instanceof Element)) return '';
    if (node.id && document.querySelectorAll('#' + esc(node.id)).length === 1) return '#' + esc(node.id);
    var attrs = ['data-testid', 'data-test', 'data-cy', 'data-qa', 'name', 'aria-label'];
    for (var i = 0; i < attrs.length; i++) {
      var v = node.getAttribute && node.getAttribute(attrs[i]);
      if (v) {
        var sel = node.tagName.toLowerCase() + '[' + attrs[i] + '="' + v.replace(/"/g, '\\"') + '"]';
        try { if (document.querySelectorAll(sel).length === 1) return sel; } catch (e) {}
      }
    }
    var parts = [];
    var cur = node;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      if (cur.id) { parts.unshift('#' + esc(cur.id)); break; }
      var part = cur.tagName.toLowerCase();
      var parent = cur.parentElement;
      if (parent) {
        var tag = cur.tagName;
        var same = Array.prototype.filter.call(parent.children, function (c) { return c.tagName === tag; });
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }

  // Best-effort component stack. React: fiber keys on DOM nodes (dev builds
  // keep component names; React <=18 also has _debugSource). Vue 3:
  // __vueParentComponent.
  function componentsFor(el) {
    var out = { framework: null, components: [], source: null };
    try {
      var node = el;
      var fiber = null;
      while (node && !fiber) {
        for (var k in node) {
          if (k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0) { fiber = node[k]; break; }
        }
        node = node.parentElement;
      }
      if (fiber) {
        out.framework = 'react';
        for (var f = fiber, n = 0; f && n < 200 && out.components.length < 15; f = f.return, n++) {
          var t = f.type;
          var name = null;
          if (typeof t === 'function') name = t.displayName || t.name;
          else if (t && typeof t === 'object') {
            name = t.displayName || (t.render && (t.render.displayName || t.render.name)) || (t.type && (t.type.displayName || t.type.name));
          }
          if (name && out.components[out.components.length - 1] !== name) out.components.push(name);
          if (!out.source && f._debugSource) out.source = { file: f._debugSource.fileName, line: f._debugSource.lineNumber, column: f._debugSource.columnNumber };
        }
        return out;
      }
      for (node = el; node; node = node.parentElement) {
        if (node.__vueParentComponent) {
          out.framework = 'vue';
          for (var c = node.__vueParentComponent; c && out.components.length < 15; c = c.parent) {
            var tt = c.type || {};
            var nm = tt.name || tt.__name || (tt.__file ? tt.__file.split('/').pop() : null);
            if (nm) out.components.push(nm);
            if (!out.source && tt.__file) out.source = { file: tt.__file };
          }
          return out;
        }
      }
    } catch (e) {}
    return out.framework ? out : null;
  }

  function describe(el) {
    var r = el.getBoundingClientRect();
    var isSecret = el.tagName === 'INPUT' && /password/i.test(el.type || '');
    var text = isSecret ? '' : cap(String(el.innerText || el.value || el.textContent || '').replace(/\s+/g, ' ').trim(), 300);
    var html = cap(el.outerHTML || '', 1500);
    if (isSecret) html = html.replace(/\svalue="[^"]*"/i, ' value="' + REDACTED + '"');
    var a = {};
    ['id', 'class', 'role', 'name', 'type', 'href', 'src', 'alt', 'title', 'aria-label', 'data-testid', 'placeholder'].forEach(function (k) {
      var v = el.getAttribute(k);
      if (v) a[k] = cap(v, 300);
    });
    var cs = window.getComputedStyle ? getComputedStyle(el) : null;
    var styles = {};
    if (cs) ['display', 'position', 'color', 'background-color', 'font-family', 'font-size', 'font-weight', 'line-height', 'margin', 'padding', 'border', 'opacity', 'z-index'].forEach(function (k) {
      styles[k] = cs.getPropertyValue(k);
    });
    return {
      selector: selectorFor(el),
      tag: el.tagName.toLowerCase(),
      text: text,
      html: html,
      attrs: a,
      styles: styles,
      rect: { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), width: Math.round(r.width), height: Math.round(r.height), viewport_x: Math.round(r.left), viewport_y: Math.round(r.top) },
      component: componentsFor(el)
    };
  }

  // ------------------------------------------------------------ pin store
  var LS_KEY = 'telltale:pins';
  function myPins() {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || '[]'); } catch (e) { return []; }
  }
  function rememberPin(id) {
    try {
      var ids = myPins().filter(function (x) { return x !== id; });
      ids.push(id);
      localStorage.setItem(LS_KEY, JSON.stringify(ids.slice(-50)));
    } catch (e) {}
  }

  function newPinId() {
    return 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  // Public: send a pin. `el` optional (page-level comment when omitted).
  function sendPin(comment, el, extra) {
    var id = newPinId();
    var ev = {
      type: 'pin', id: id, comment: cap(comment || '', 4000), url: pageUrl(), title: cap(document.title, 200),
      viewport: { width: innerWidth, height: innerHeight, dpr: window.devicePixelRatio || 1, scroll_x: Math.round(scrollX), scroll_y: Math.round(scrollY) },
      user_agent: navigator.userAgent
    };
    if (el && el instanceof Element) {
      var d = describe(el);
      for (var k in d) ev[k] = d[k];
    }
    if (extra) for (var x in extra) ev[x] = extra[x];
    rememberPin(id);
    push(ev, false);
    return flush(false).then(function () { return id; });
  }

  state.pin = sendPin;
  state.flush = function () { return flush(false); };
  state.scrub = scrubString;
  state.selectorFor = selectorFor;

  if (!cfg.ui) return;

  // -------------------------------------------------------------------- UI
  var HOST_ID = '__telltale-host';
  var host = document.createElement('div');
  host.id = HOST_ID;
  host.setAttribute('data-telltale-ui', '');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
  var shadow = host.attachShadow({ mode: 'closed' });
  var pos = cfg.position.split('-');
  var vEdge = pos[0] === 'top' ? 'top' : 'bottom';
  var hEdge = pos[1] === 'left' ? 'left' : 'right';

  shadow.innerHTML =
    '<style>' +
    ':host,*{box-sizing:border-box}' +
    '.ui{all:initial;font:500 12px/1.3 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;color:#f4f4f5}' +
    '.bar{position:fixed;' + vEdge + ':12px;' + hEdge + ':12px;display:flex;align-items:center;gap:6px;padding:5px;border-radius:999px;background:rgba(24,24,27,.94);box-shadow:0 2px 12px rgba(0,0,0,.35);pointer-events:auto;backdrop-filter:blur(8px)}' +
    '.dot{width:8px;height:8px;border-radius:50%;background:#a78bfa;margin:0 2px 0 6px}.dot.on{background:#34d399}' +
    'button{font:inherit;color:inherit;cursor:pointer;height:26px;padding:0 10px;border:1px solid rgba(255,255,255,.14);border-radius:999px;background:rgba(255,255,255,.06)}' +
    'button:hover{background:rgba(255,255,255,.14)}button.on,button.primary{background:#7c3aed;border-color:#8b5cf6;color:#fff}' +
    '.hl{position:fixed;display:none;pointer-events:none;border:2px solid #8b5cf6;background:rgba(139,92,246,.12);border-radius:3px}' +
    '.tip{position:fixed;display:none;pointer-events:none;max-width:60vw;padding:3px 6px;border-radius:4px;background:#18181b;color:#e4e4e7;font:11px/1.2 ui-monospace,Menlo,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '.pop,.panel{position:fixed;display:none;pointer-events:auto;width:320px;max-width:calc(100vw - 16px);padding:10px;border-radius:10px;background:#18181b;border:1px solid rgba(255,255,255,.12);box-shadow:0 8px 30px rgba(0,0,0,.45)}' +
    '.sel{font:11px/1.3 ui-monospace,Menlo,monospace;color:#a1a1aa;word-break:break-all;margin-bottom:6px}' +
    'textarea{width:100%;min-height:72px;resize:vertical;padding:7px;border-radius:6px;border:1px solid rgba(255,255,255,.18);background:#09090b;color:#f4f4f5;font:13px/1.4 ui-sans-serif,system-ui,sans-serif}' +
    'textarea:focus{outline:2px solid #8b5cf6;outline-offset:0}' +
    '.row{display:flex;justify-content:flex-end;gap:6px;margin-top:8px;align-items:center}.hint{flex:1;color:#71717a;font-size:11px}' +
    '.panel{' + vEdge + ':52px;' + hEdge + ':12px;max-height:60vh;overflow:auto}' +
    '.item{padding:8px 0;border-top:1px solid rgba(255,255,255,.08)}.item:first-of-type{border-top:0}' +
    '.st{display:inline-block;padding:1px 6px;border-radius:999px;font-size:10px;text-transform:uppercase;letter-spacing:.04em;background:#3f3f46;margin-right:6px}' +
    '.st.claimed{background:#a16207}.st.resolved{background:#15803d}' +
    '.msg{margin-top:4px;color:#d4d4d8;white-space:pre-wrap}.rep{margin:4px 0 0 10px;padding-left:8px;border-left:2px solid #8b5cf6;color:#c4b5fd;white-space:pre-wrap}' +
    '.toast{position:fixed;' + vEdge + ':14px;' + hEdge + ':110px;display:none;padding:6px 10px;border-radius:6px;background:#18181b;border:1px solid rgba(255,255,255,.12)}' +
    '</style>' +
    '<div class="ui">' +
    '<div class="hl"></div><div class="tip"></div>' +
    '<div class="bar"><span class="dot"></span><button class="pick" title="Pick an element (Alt+Shift+T)">Pin</button><button class="list" title="Your pins">0</button></div>' +
    '<div class="pop"><div class="sel"></div><textarea placeholder="What should change here?"></textarea>' +
    '<div class="row"><span class="hint">\u2318/Ctrl+Enter to send</span><button class="cancel">Cancel</button><button class="primary send">Send</button></div></div>' +
    '<div class="panel"></div><div class="toast"></div>' +
    '</div>';

  var $ = function (s) { return shadow.querySelector(s); };
  var el = {
    hl: $('.hl'), tip: $('.tip'), bar: $('.bar'), dot: $('.dot'), pick: $('.pick'), list: $('.list'),
    pop: $('.pop'), sel: $('.sel'), ta: $('textarea'), send: $('.send'), cancel: $('.cancel'), panel: $('.panel'), toast: $('.toast')
  };
  var ui = { armed: false, target: null, panelOpen: false, poll: null };

  var mount = function () { if (!host.isConnected) document.documentElement.appendChild(host); };
  mount();
  new MutationObserver(mount).observe(document.documentElement, { childList: true });

  var ours = function (n) { return n === host || (n instanceof Element && n.id === HOST_ID); };

  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.style.display = 'block';
    clearTimeout(ui.toastT);
    ui.toastT = setTimeout(function () { el.toast.style.display = 'none'; }, 2200);
  }

  function hideHl() { el.hl.style.display = 'none'; el.tip.style.display = 'none'; }
  function showHl(t) {
    var r = t.getBoundingClientRect();
    el.hl.style.display = 'block';
    el.hl.style.left = r.left + 'px'; el.hl.style.top = r.top + 'px';
    el.hl.style.width = r.width + 'px'; el.hl.style.height = r.height + 'px';
    el.tip.textContent = selectorFor(t);
    el.tip.style.display = 'block';
    el.tip.style.left = Math.max(0, r.left) + 'px';
    el.tip.style.top = (r.top > 24 ? r.top - 22 : r.bottom + 4) + 'px';
  }

  function setArmed(on) {
    ui.armed = on;
    el.pick.classList.toggle('on', on);
    el.dot.classList.toggle('on', on);
    el.pick.textContent = on ? 'Picking\u2026' : 'Pin';
    if (!on && !ui.target) hideHl();
  }

  function openPop(t) {
    ui.target = t;
    setArmed(false);
    showHl(t);
    el.sel.textContent = selectorFor(t);
    var r = t.getBoundingClientRect();
    var w = Math.min(320, innerWidth - 16);
    var left = Math.min(Math.max(8, r.left), innerWidth - w - 8);
    var top = r.bottom + 8;
    if (top + 170 > innerHeight) top = Math.max(8, r.top - 178);
    el.pop.style.left = left + 'px';
    el.pop.style.top = top + 'px';
    el.pop.style.display = 'block';
    el.ta.value = '';
    setTimeout(function () { el.ta.focus(); }, 0);
  }

  function closePop() {
    el.pop.style.display = 'none';
    ui.target = null;
    hideHl();
  }

  function submit() {
    var text = el.ta.value.trim();
    if (!text || !ui.target) return;
    var t = ui.target;
    var selection = '';
    try { selection = cap(String(window.getSelection()), 500); } catch (e) {}
    closePop();
    sendPin(text, t, selection ? { selection: selection } : null).then(function () {
      toast('Pin sent');
      updateCount();
    }, function () {
      toast('Could not reach telltale; will retry');
    });
  }

  function updateCount() { el.list.textContent = String(myPins().length); }
  updateCount();

  function renderPanel(pins) {
    el.panel.textContent = '';
    if (!pins.length) {
      el.panel.textContent = 'No pins from this browser yet.';
      return;
    }
    pins.slice().reverse().forEach(function (p) {
      var it = document.createElement('div');
      it.className = 'item';
      var st = document.createElement('span');
      st.className = 'st ' + p.status;
      st.textContent = p.status + (p.claimed_by ? ' \u00b7 ' + p.claimed_by : '');
      it.appendChild(st);
      var sel = document.createElement('span');
      sel.className = 'sel';
      sel.textContent = p.selector || p.url || '';
      it.appendChild(sel);
      var msg = document.createElement('div');
      msg.className = 'msg';
      msg.textContent = p.comment;
      it.appendChild(msg);
      (p.replies || []).forEach(function (r) {
        var rep = document.createElement('div');
        rep.className = 'rep';
        rep.textContent = (r.agent || r.from) + ': ' + r.message;
        it.appendChild(rep);
      });
      el.panel.appendChild(it);
    });
  }

  function refreshPanel() {
    var ids = myPins();
    if (!ids.length || !origFetch) return renderPanel([]);
    busy = true;
    var p = origFetch(endpoint + '/pins?ids=' + encodeURIComponent(ids.join(',')) + (token ? '&t=' + encodeURIComponent(token) : ''), { credentials: 'omit' });
    busy = false;
    p.then(function (r) { return r.json(); }).then(function (d) { renderPanel(d.pins || []); }, function () { el.panel.textContent = 'Could not reach telltale at ' + endpoint; });
  }

  function togglePanel() {
    ui.panelOpen = !ui.panelOpen;
    el.panel.style.display = ui.panelOpen ? 'block' : 'none';
    clearInterval(ui.poll);
    if (ui.panelOpen) {
      refreshPanel();
      ui.poll = setInterval(refreshPanel, 5000);
    }
  }

  el.pick.addEventListener('click', function () { closePop(); setArmed(!ui.armed); });
  el.list.addEventListener('click', togglePanel);
  el.send.addEventListener('click', submit);
  el.cancel.addEventListener('click', closePop);
  el.ta.addEventListener('keydown', function (e) {
    e.stopPropagation();
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
    if (e.key === 'Escape') { e.preventDefault(); closePop(); }
  });
  ['keyup', 'keypress', 'input'].forEach(function (t) { el.ta.addEventListener(t, function (e) { e.stopPropagation(); }); });

  document.addEventListener('mousemove', function (e) {
    if (!ui.armed) return;
    var t = e.target;
    if (!(t instanceof Element) || ours(t)) return hideHl();
    showHl(t);
  }, true);

  // While picking, swallow the press/click so the page does not react.
  var swallow = function (e) {
    if (!ui.armed || ours(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
  };
  // (Not touchstart/touchend: cancelling those would suppress the tap's click.)
  ['pointerdown', 'mousedown', 'pointerup', 'mouseup'].forEach(function (t) {
    document.addEventListener(t, swallow, { capture: true, passive: false });
  });
  document.addEventListener('click', function (e) {
    if (!ui.armed || ours(e.target)) return;
    swallow(e);
    if (e.target instanceof Element) openPop(e.target);
  }, true);

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && ui.armed) setArmed(false);
    if (cfg.hotkey && e.altKey && e.shiftKey && e.code === 'KeyT') {
      e.preventDefault();
      closePop();
      setArmed(!ui.armed);
    }
  }, true);
})();
