// Pure decisions for the broizer extension: no chrome.* in here, so Node tests
// it (test/extension.test.js) and the service worker imports it as a module.

export const DEFAULT_PORT = 7717;
export const KEY_HEADER = 'x-broizer-key';
export const PAGE_HEADER = 'x-broizer-page';
export const baseFor = (port) => `http://127.0.0.1:${Number(port) || DEFAULT_PORT}`;
export const validPort = (p) => Number.isInteger(Number(p)) && Number(p) >= 1 && Number(p) <= 65535;

const LOOP = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);
export function originOf(url) {
  try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.origin : null; } catch { return null; }
}
export const isLocal = (origin) => { try { return LOOP.has(new URL(origin).hostname); } catch { return false; } };
// Same normalisation as the daemon (src/core/routing.js): pins are keyed by it.
export function normOrigin(o) {
  try {
    const u = new URL(o);
    if (!/^https?:$/.test(u.protocol)) return null;
    return `${u.protocol}//${LOOP.has(u.hostname) ? 'localhost' : u.hostname}${u.port ? ':' + u.port : ''}`;
  } catch { return null; }
}
export const pageKey = (url) => { try { const u = new URL(url); return normOrigin(u.origin) + u.pathname; } catch { return null; } };

// Pages no extension may script (Chrome refuses them anyway; say so instead of failing).
const STORE = /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)(\/|$)/;
export const canRun = (url) => !!originOf(url) && !STORE.test(String(url));

// Should broizer start on this page by itself?
//   pref: the human's setting for the site: 'on' (always), 'off' (never), undefined (automatic)
//   routed: the daemon routes the origin to a project (null: unknown, the daemon is down)
//   forced: the human asked for it in this tab (toolbar button, popup, shortcut)
// -> { start, why }
export function autoStart({ url, base, pref, routed, forced }) {
  const origin = originOf(url);
  if (!origin || !canRun(url)) return { start: false, why: 'not-web' };
  if (normOrigin(origin) === normOrigin(base)) return { start: false, why: 'daemon-page' }; // the landing page and /view are the daemon's own
  if (forced) return { start: true, why: 'forced' };
  if (pref === 'off') return { start: false, why: 'off' };
  if (pref === 'on') return { start: true, why: 'always' };
  if (routed) return { start: true, why: 'routed' };
  return { start: false, why: 'not-routed' };
}

// Should opening the toolbar popup start broizer on this tab automatically?
// Only when the daemon routes the page to a known project (and it is not
// already running or owned by the page itself). Unrouted sites stay untouched
// until the human clicks "Start on this page".
export function popupAutoStart({ url, base, routed, state }) {
  const origin = originOf(url);
  if (!origin || !canRun(url)) return false;
  if (normOrigin(origin) === normOrigin(base)) return false;
  return !!routed && !state;
}

// The popup's "automatically on this site" switch: what it shows, and the
// preference that flipping it stores (undefined: back to automatic).
export const siteAuto = ({ pref, routed }) => pref === 'on' || (pref !== 'off' && !!routed);
export const nextPref = ({ on, routed }) => (on ? (routed ? undefined : 'on') : routed ? 'off' : undefined);

// A host permission pattern for one origin ("Always on here" on a non-local site).
export const originPattern = (origin) => { const o = originOf(origin); return o ? `${o}/*` : null; };

// What a content script may ask the daemon for, through the worker: exactly
// what client/t.js calls. Not /ext/* (the worker's own), not /ticket, /live
// (the worker holds the one stream), not /sessions (Playwright pages only).
const PAGE_ROUTES = [
  ['POST', /^\/events$/],
  ['GET', /^\/pins$/],
  ['POST', /^\/pins\/p_[a-z0-9]+\/(?:reply|resolve|reopen)$/],
  ['POST', /^\/tabs\/[A-Za-z0-9_:-]{4,80}$/],
  ['POST', /^\/cmd\/c_[a-z0-9]+$/],
];
export const pageRouteAllowed = (method, path) => typeof path === 'string' && PAGE_ROUTES.some(([m, re]) => m === method && re.test(path));
export const validTab = (tab) => typeof tab === 'string' && /^[A-Za-z0-9_:-]{4,80}$/.test(tab);

// Open comments on this page (the toolbar badge).
export function openCount(pins, url) {
  const k = pageKey(url);
  let n = 0;
  for (const p of pins) if (p && p.status !== 'resolved' && p.page_key === k) n++;
  return n;
}
export function badge({ count = 0, control = false, down = false }) {
  if (down) return { text: '!', color: '#a1a1aa', title: 'broizer: the daemon is not running' };
  return {
    text: count ? String(count > 99 ? '99+' : count) : control ? '•' : '',
    color: control ? '#f59e0b' : '#7c5cff',
    title: `broizer${count ? `: ${count} open comment${count === 1 ? '' : 's'} on this page` : ''}${control ? ' · agents may drive this tab' : ''}`,
  };
}

// Server-sent events from a fetch body (service workers have no EventSource).
// -> { events: [data, ...], rest } ; comments (": ping") are dropped.
export function sseFrames(buf) {
  const parts = String(buf).replace(/\r\n/g, '\n').split('\n\n');
  const rest = parts.pop();
  const events = [];
  for (const part of parts) {
    const data = part.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, ''));
    if (data.length) events.push(data.join('\n'));
  }
  return { events, rest };
}

// ------------------------------------------------------- real input (CDP)
// Key names as agents send them ("Enter", "Control+A") -> Input.dispatchKeyEvent params.
const NAMED = {
  Enter: [13, 'Enter', '\r'], Tab: [9, 'Tab'], Escape: [27, 'Escape'], Backspace: [8, 'Backspace'], Delete: [46, 'Delete'],
  ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'], ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'],
  Home: [36, 'Home'], End: [35, 'End'], PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'], Insert: [45, 'Insert'],
  Space: [32, 'Space', ' '], ' ': [32, 'Space', ' '],
  Shift: [16, 'ShiftLeft'], Control: [17, 'ControlLeft'], Alt: [18, 'AltLeft'], Meta: [91, 'MetaLeft'],
};
for (let i = 1; i <= 12; i++) NAMED['F' + i] = [111 + i, 'F' + i];
const ALIAS = { Esc: 'Escape', Return: 'Enter', Del: 'Delete', Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight', Ctrl: 'Control', Cmd: 'Meta', Command: 'Meta', Option: 'Alt', Spacebar: 'Space' };
const MOD = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

function keyDef(name) {
  const k = ALIAS[name] || name;
  if (NAMED[k]) { const [vk, code, text] = NAMED[k]; return { key: k === 'Space' ? ' ' : k, code, vk, text }; }
  if (k.length === 1) {
    const up = k.toUpperCase();
    const code = /[A-Z]/.test(up) ? 'Key' + up : /[0-9]/.test(k) ? 'Digit' + k : '';
    return { key: k, code, vk: /[A-Z0-9]/.test(up) ? up.charCodeAt(0) : 0, text: k };
  }
  return null;
}

// "Control+Shift+A" -> [keyDown..., keyUp...] ; throws on an unknown key.
export function keyEvents(spec) {
  const parts = String(spec || '').split('+').map((s) => s.trim()).filter(Boolean);
  if (String(spec).endsWith('++')) parts.push('+');
  if (!parts.length) throw new Error('press needs a key, e.g. "Enter" or "Control+A"');
  const defs = parts.map((p) => { const d = keyDef(p); if (!d) throw new Error(`unknown key "${p}"`); return d; });
  const main = defs.pop();
  let modifiers = 0;
  const down = [], up = [];
  for (const m of defs) {
    if (!MOD[m.key]) throw new Error(`"${m.key}" is not a modifier (use Control, Shift, Alt or Meta)`);
    modifiers |= MOD[m.key];
    down.push({ type: 'rawKeyDown', key: m.key, code: m.code, windowsVirtualKeyCode: m.vk, modifiers });
    up.unshift({ type: 'keyUp', key: m.key, code: m.code, windowsVirtualKeyCode: m.vk, modifiers: 0 });
  }
  // With Control/Alt/Meta held a key types nothing (shortcuts); Shift only changes the character.
  const text = modifiers & (MOD.Control | MOD.Alt | MOD.Meta) ? undefined : modifiers & MOD.Shift && main.text && main.text.length === 1 ? main.text.toUpperCase() : main.text;
  // (Control+A reports key "a", as a keyboard does; Shift+a reports "A")
  const key = main.key.length !== 1 ? main.key : text || (modifiers & MOD.Shift ? main.key.toUpperCase() : main.key.toLowerCase());
  down.push({ type: text ? 'keyDown' : 'rawKeyDown', key, code: main.code, windowsVirtualKeyCode: main.vk, modifiers, ...(text ? { text, unmodifiedText: text } : {}) });
  up.unshift({ type: 'keyUp', key, code: main.code, windowsVirtualKeyCode: main.vk, modifiers });
  return [...down, ...up];
}

// Typing text key by key (keydown, keypress, input, keyup per character, as a person would).
export function typeEvents(text) {
  const out = [];
  for (const ch of String(text ?? '')) {
    if (ch === '\n') { out.push(...keyEvents('Enter')); continue; }
    const d = keyDef(ch) || { key: ch, code: '', vk: 0 };
    out.push({ type: 'keyDown', key: ch, code: d.code, windowsVirtualKeyCode: d.vk, text: ch, unmodifiedText: ch });
    out.push({ type: 'keyUp', key: ch, code: d.code, windowsVirtualKeyCode: d.vk });
  }
  return out;
}

// Per-character delays (ms before each character) imitating a fluent 90-125 WPM
// human typist: triangular jitter, snappy double-letters, light pauses at word
// boundaries and punctuation, and a total-time cap so long inputs never time out.
export function typingDelays(text, { rng = Math.random, maxTotalMs = 7000 } = {}) {
  const chars = Array.isArray(text) ? text : [...String(text ?? '')];
  if (!chars.length) return [];
  const raw = [0];
  let total = 0;
  for (let i = 1; i < chars.length; i++) {
    const ch = chars[i], prev = chars[i - 1];
    const jitter = (rng() + rng()) / 2; // centered triangular 0..1
    let ms = 62 + jitter * 76; // ~100 ms mean (~120 WPM base)
    if (ch === prev) ms *= 0.72;
    else if (ch === ' ') ms += 14 + rng() * 24;
    else if (/[.,!?;:\n]/.test(ch)) ms += 24 + rng() * 44;
    else if (/[a-z]/.test(prev) && /[A-Z0-9@#$%^&*()_+\-=[\]{}|\\/<>]/.test(ch)) ms += 12 + rng() * 22;
    if (rng() < 0.06) ms += 35 + rng() * 55;
    raw.push(ms);
    total += ms;
  }
  const scale = total > maxTotalMs ? maxTotalMs / total : 1;
  return raw.map((ms, i) => (i === 0 ? 0 : Math.max(1, Math.round(ms * scale))));
}

export const clickEvents = (x, y) => [
  { type: 'mouseMoved', x, y, button: 'none' },
  { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 },
  { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 },
];

// The live-tab eval contract (same as client/t.js): an expression, or a
// function that is called; promises are awaited; the result as JSON text.
export const evalExpression = (code) => `(async () => { const __v = (${code}\n); const __r = typeof __v === 'function' ? await __v() : await __v; try { return JSON.stringify(__r, null, 2); } catch (e) { return String(__r); } })()`;
