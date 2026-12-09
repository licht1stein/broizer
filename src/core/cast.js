// Pure parts of `broizer view`: the view token, turning a viewer's input
// events into CDP commands, and the newest-frame-only policy for slow viewers.
// The imperative side (screencast, SSE, Playwright) is src/browser/cast.js.

export const VIEW_TOKEN_PREFIX = 'bz_view_';
export const newViewToken = (randomBytes) => VIEW_TOKEN_PREFIX + randomBytes(32).toString('base64url');

export const MAX_BATCH = 64;          // input events per POST
export const MAX_TEXT = 10000;        // characters per paste
export const SCREENCAST = { format: 'jpeg', quality: 60, everyNthFrame: 1 };
export const VIEWPORT = { width: 1280, height: 800 }; // what Browsers.open sets; used when a page reports none

// CDP modifier bits (Input.dispatch*Event `modifiers`).
export const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
const BUTTONS = new Set(['none', 'left', 'middle', 'right']);
const NAV = new Set(['back', 'forward', 'reload', 'goto']);

const num = (v, lo, hi, dflt = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};
const mods = (m) => num(m, 0, 15) | 0;

// The viewer sends positions as fractions of the picture (0..1), so it never
// needs to know the viewport or the device pixel ratio; the daemon scales them
// to the page's CSS pixels here.
export function toViewport(fx, fy, vp = VIEWPORT) {
  const w = vp?.width || VIEWPORT.width;
  const h = vp?.height || VIEWPORT.height;
  return { x: Math.round(num(fx, 0, 1) * (w - 1) * 100) / 100, y: Math.round(num(fy, 0, 1) * (h - 1) * 100) / 100 };
}

// A Mac viewer means Cmd for shortcuts; a Linux or Windows browser means Ctrl.
// Swap Meta for Ctrl when the two differ, so Cmd+A selects all in the page.
export function remapMods(m, { viewerMac = false, remoteMac = false } = {}) {
  m = mods(m);
  if (viewerMac && !remoteMac && m & MOD.meta && !(m & MOD.ctrl)) return (m & ~MOD.meta) | MOD.ctrl;
  return m;
}

// The text a key produces in the page. Only printable keys and Enter carry
// text; with Ctrl or Meta held a key is a shortcut, never text (Ctrl+A must
// select, not type "a"). Alt stays allowed: it is AltGr / Option on many layouts.
export function keyText(key, m) {
  if (m & (MOD.ctrl | MOD.meta)) return '';
  if (key === 'Enter') return '\r';
  return [...String(key || '')].length === 1 ? key : '';
}

// One viewer event -> { cdp: [[method, params], ...] } or { nav: {...} }.
// Throws on anything malformed: the viewer is trusted to type, not to send
// arbitrary CDP.
export function toCdp(ev, { viewport, viewerMac, remoteMac } = {}) {
  if (!ev || typeof ev !== 'object') throw new Error('input event must be an object');
  switch (ev.type) {
    case 'mouse': {
      const type = { move: 'mouseMoved', down: 'mousePressed', up: 'mouseReleased' }[ev.action];
      if (!type) throw new Error('mouse action must be move, down or up');
      const button = BUTTONS.has(ev.button) ? ev.button : (type === 'mouseMoved' ? 'none' : 'left');
      const { x, y } = toViewport(ev.x, ev.y, viewport);
      return { cdp: [['Input.dispatchMouseEvent', { type, x, y, button, buttons: num(ev.buttons, 0, 31) | 0, clickCount: type === 'mouseMoved' ? 0 : num(ev.clicks, 1, 3, 1) | 0, modifiers: remapMods(ev.mods, { viewerMac, remoteMac }) }]] };
    }
    case 'wheel': {
      const { x, y } = toViewport(ev.x, ev.y, viewport);
      return { cdp: [['Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: num(ev.dx, -5000, 5000), deltaY: num(ev.dy, -5000, 5000), modifiers: remapMods(ev.mods, { viewerMac, remoteMac }) }]] };
    }
    case 'key': {
      if (ev.action !== 'down' && ev.action !== 'up') throw new Error('key action must be down or up');
      const key = String(ev.key ?? '').slice(0, 32);
      const code = String(ev.code ?? '').slice(0, 32);
      if (!key) throw new Error('key event needs a key');
      const m = remapMods(ev.mods, { viewerMac, remoteMac });
      const text = ev.action === 'down' ? keyText(key, m) : '';
      const kc = num(ev.keyCode, 0, 255) | 0;
      const p = { type: ev.action === 'up' ? 'keyUp' : text ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: kc, nativeVirtualKeyCode: kc, modifiers: m, autoRepeat: !!ev.repeat, location: num(ev.location, 0, 3) | 0 };
      if (text) Object.assign(p, { text, unmodifiedText: text });
      return { cdp: [['Input.dispatchKeyEvent', p]] };
    }
    case 'text': {
      const text = String(ev.text ?? '');
      if (!text) throw new Error('text event needs text');
      if (text.length > MAX_TEXT) throw new Error(`text is longer than ${MAX_TEXT} characters`);
      return { cdp: [['Input.insertText', { text }]] };
    }
    case 'nav': {
      if (!NAV.has(ev.action)) throw new Error('nav action must be back, forward, reload or goto');
      if (ev.action !== 'goto') return { nav: { action: ev.action } };
      let u;
      try { u = new URL(String(ev.url || '').trim()); } catch { u = null; }
      // Only web pages: no javascript:, file: or chrome: through the viewer.
      if (!u || !/^https?:$/.test(u.protocol)) throw new Error('goto needs an http(s) URL');
      return { nav: { action: 'goto', url: u.href } };
    }
    default: throw new Error('unknown input type ' + JSON.stringify(ev.type));
  }
}

// Validate a POST body: one event or { events: [...] }.
export function inputBatch(body) {
  const events = Array.isArray(body?.events) ? body.events : body && body.type ? [body] : [];
  if (!events.length) throw new Error('no input events');
  if (events.length > MAX_BATCH) throw new Error(`at most ${MAX_BATCH} events per request`);
  return events;
}

// Frames for one viewer: at most one write in flight and one frame held back.
// A newer frame replaces the held one (the older is dropped, never queued), so
// a stalled reader costs one frame of memory and the picture it gets when it
// recovers is the newest.
export class Latest {
  constructor() { this.busy = false; this.held = null; this.dropped = 0; }
  // -> the frame to write now, or null when it is held
  offer(frame) {
    if (!this.busy) { this.busy = true; return frame; }
    if (this.held !== null) this.dropped++;
    this.held = frame;
    return null;
  }
  // The write finished -> the next frame to write, or null (idle again)
  done() {
    const next = this.held;
    this.held = null;
    if (next === null) this.busy = false;
    return next;
  }
}
