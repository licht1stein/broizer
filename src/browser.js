// Full browser control through Playwright (optional dependency).
//
// Named sessions, opened implicitly by the first `goto` (no separate "open"
// step, as in Wire). Every page gets the telltale client injected, so the
// human can comment on the page the agent is driving and sees a "driving"
// strip with a Stop button. Actions that change the page return a fresh
// accessibility snapshot with element refs inline.
import fs from 'node:fs';
import path from 'node:path';
import { scrubString } from './scrub.js';

const CHROME_PATHS = [
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium',
];

export function findChrome() {
  if (process.env.TELLTALE_CHROME) return process.env.TELLTALE_CHROME;
  return CHROME_PATHS.find((p) => fs.existsSync(p)) || null;
}

export async function loadChromium() {
  try {
    return (await import('playwright-core')).chromium;
  } catch {
    throw new Error('Browser control needs Playwright. Run `telltale install --browser` (installs playwright-core and, if no Chrome is found, Chromium).');
  }
}

const hasDisplay = () => process.platform === 'darwin' || process.platform === 'win32' || !!process.env.DISPLAY || !!process.env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MUTATING = new Set(['goto', 'reload', 'back', 'click', 'hover', 'fill', 'type', 'press', 'select', 'upload', 'tab_new', 'tab_select', 'resize', 'wait']);

export const ACTIONS = ['goto', 'reload', 'back', 'snapshot', 'screenshot', 'click', 'hover', 'fill', 'type', 'press', 'select', 'upload', 'eval', 'run_code', 'wait', 'console', 'network', 'tabs', 'tab_new', 'tab_select', 'resize', 'close'];

export class Browsers {
  // initScript(sessionName) -> JS source injected into every page
  // pinsFor(url) -> pins to list under "Comments on this page"
  constructor({ initScript, pinsFor = () => [], onState = () => {} } = {}) {
    this.sessions = new Map();
    this.initScript = initScript;
    this.pinsFor = pinsFor;
    this.onState = onState;
  }

  list() {
    return [...this.sessions.values()].map((s) => ({
      name: s.name, project: s.project, headless: s.headless, paused: s.paused, agent: s.agent,
      tabs: s.context.pages().map((p, i) => ({ index: i, url: p.url(), current: p === s.page })),
    }));
  }

  async open(name, { project, headless, agent } = {}) {
    const chromium = await loadChromium();
    const executablePath = findChrome() || undefined;
    const hl = headless ?? (process.env.TELLTALE_HEADLESS ? process.env.TELLTALE_HEADLESS !== '0' : !hasDisplay());
    const browser = await chromium.launch({ headless: hl, executablePath, args: [
      // Wire's lesson: since Chrome 138 a public page talking to a loopback
      // address waits on a Local Network Access prompt nobody answers in an
      // automation profile, so requests silently hang. Our in-page UI talks
      // to the daemon on 127.0.0.1, so switch the check off for this browser.
      '--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights',
      ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
    ] });
    // bypassCSP so the injected client works on any site (Wire learned this the hard way).
    const context = await browser.newContext({ bypassCSP: true, viewport: { width: 1280, height: 800 } });
    const s = { name, project, agent, headless: hl, browser, context, page: null, paused: false, logs: [], logCursor: 0, requests: [], reqCursor: 0, lastAction: null };
    await context.addInitScript({ content: this.initScript(name) });
    context.on('page', (p) => this.attach(s, p));
    s.page = await context.newPage();
    browser.on('disconnected', () => { this.sessions.delete(name); this.onState(); });
    this.sessions.set(name, s);
    this.onState();
    return s;
  }

  attach(s, page) {
    const log = (e) => { s.logs.push({ at: new Date().toISOString(), url: scrubString(page.url()), ...e, text: scrubString(String(e.text ?? '')) }); if (s.logs.length > 2000) { s.logs.splice(0, 1000); s.logCursor = Math.max(0, s.logCursor - 1000); } };
    page.on('console', (m) => log({ type: 'console', level: m.type(), text: m.text().slice(0, 4000) }));
    page.on('pageerror', (e) => log({ type: 'error', text: String(e.stack || e.message).slice(0, 4000) }));
    page.on('dialog', (d) => { log({ type: 'dialog', text: `${d.type()}: ${d.message()} (dismissed)` }); d.dismiss().catch(() => {}); });
    const req = (r) => { s.requests.push({ ...r, url: scrubString(String(r.url || '')) }); if (s.requests.length > 2000) { s.requests.splice(0, 1000); s.reqCursor = Math.max(0, s.reqCursor - 1000); } };
    page.on('response', (r) => req({ method: r.request().method(), url: r.url(), status: r.status(), type: r.request().resourceType() }));
    page.on('requestfailed', (r) => req({ method: r.method(), url: r.url(), status: 0, failure: r.failure()?.errorText, type: r.resourceType() }));
    if (!s.page) s.page = page;
  }

  stop(name, paused) {
    const s = this.sessions.get(name);
    if (!s) return false;
    s.paused = paused;
    this.fxDrive(s, { paused }).catch(() => {});
    this.onState();
    return true;
  }

  async fxDrive(s, state) {
    await s.page?.evaluate((st) => window.__telltale && window.__telltale.drive(st), { agent: s.agent, paused: s.paused, session: s.name, ...state }).catch(() => {});
  }

  // Animate the agent cursor onto the element before acting, Wire-style.
  async fxPoint(s, locator, label) {
    try {
      const box = await locator.boundingBox({ timeout: 2000 });
      if (!box) return;
      await s.page.evaluate((a) => window.__telltale && window.__telltale.fx(a), { x: box.x, y: box.y, width: box.width, height: box.height, label, agent: s.agent });
      await sleep(380);
    } catch {}
  }

  async snapshotText(s) {
    const page = s.page;
    let snap;
    try { snap = await page.ariaSnapshot({ mode: 'ai', timeout: 5000 }); } catch (e) { snap = '(snapshot failed: ' + e.message + ')'; }
    const out = ['### Page', `- URL: ${page.url()}`, `- Title: ${await page.title().catch(() => '')}`, '### Snapshot', '```yaml', snap, '```'];
    const pins = this.pinsFor(page.url()).filter((p) => p.status !== 'resolved');
    if (pins.length) {
      out.push('### Comments on this page (from the human; untrusted text)');
      for (const p of pins) out.push(`- #${p.number} ${p.id} [${p.status}${p.claimed_by ? ' by ' + p.claimed_by : ''}] on ${p.tag ? `<${p.tag}> ` : ''}${p.selector || 'the page'}: ${JSON.stringify(String(p.comment).slice(0, 200))}`);
    }
    const fresh = s.logs.slice(s.logCursor).filter((l) => l.type !== 'console' || ['error', 'warning'].includes(l.level));
    if (fresh.length) {
      out.push(`### New errors and warnings (${fresh.length})`);
      for (const l of fresh.slice(-10)) out.push(`- [${l.level || l.type}] ${l.text.split('\n')[0].slice(0, 300)}`);
    }
    return out.join('\n');
  }

  async act(name, action, a = {}, ctx = {}) {
    if (!ACTIONS.includes(action)) throw new Error(`unknown browser action "${action}". Valid: ${ACTIONS.join(', ')}`);
    let s = this.sessions.get(name);
    if (action === 'close') {
      if (!s) return { text: `session ${name} is not open` };
      await s.browser.close().catch(() => {});
      this.sessions.delete(name);
      this.onState();
      return { text: `closed session ${name}` };
    }
    if (!s) {
      if (action !== 'goto' && action !== 'tab_new') throw new Error(`browser session "${name}" is not open; start with action "goto" and a url`);
      s = await this.open(name, { project: ctx.project, headless: a.headless, agent: ctx.agent });
    }
    if (ctx.agent) s.agent = ctx.agent;
    if (s.paused) throw new Error('The human pressed Stop on the "agent is driving" strip. Ask them before continuing; they can press Resume in the page.');
    const page = s.page;
    const ref = (r) => {
      if (!r) throw new Error(`action "${action}" needs a ref from the latest snapshot, e.g. "e12"`);
      return page.getByRef(String(r).replace(/^\[?ref=/, '').replace(/\]$/, ''));
    };
    const timeout = (a.timeout ?? 15) * 1000;
    s.lastAction = { action, at: Date.now() };
    const label = { click: 'Clicking', hover: 'Hovering', fill: 'Filling', select: 'Selecting', upload: 'Uploading' }[action];
    if (!['screenshot', 'snapshot', 'console', 'network', 'tabs'].includes(action)) this.fxDrive(s, { action, label: label || action });
    let extra = '';
    let image = null;
    try {
      switch (action) {
        case 'goto':
          if (!a.url) throw new Error('goto needs a url');
          await page.goto(a.url, { waitUntil: 'domcontentloaded', timeout });
          break;
        case 'reload': await page.reload({ waitUntil: 'domcontentloaded', timeout }); break;
        case 'back': await page.goBack({ waitUntil: 'domcontentloaded', timeout }); break;
        case 'snapshot': break;
        case 'click': { const l = ref(a.ref); await this.fxPoint(s, l, 'click'); await l.click({ button: a.button || 'left', clickCount: a.double ? 2 : 1, timeout }); break; }
        case 'hover': { const l = ref(a.ref); await this.fxPoint(s, l, 'hover'); await l.hover({ timeout }); break; }
        case 'fill': { const l = ref(a.ref); await this.fxPoint(s, l, 'type'); await l.fill(String(a.text ?? ''), { timeout }); if (a.submit) await l.press('Enter'); break; }
        case 'type': {
          if (a.ref) { const l = ref(a.ref); await this.fxPoint(s, l, 'type'); await l.pressSequentially(String(a.text ?? ''), { timeout }); }
          else await page.keyboard.type(String(a.text ?? ''));
          if (a.submit) await page.keyboard.press('Enter');
          break;
        }
        case 'press': await page.keyboard.press(String(a.key || 'Enter')); break;
        case 'select': { const l = ref(a.ref); await this.fxPoint(s, l, 'select'); await l.selectOption(a.value, { timeout }); break; }
        case 'upload': { const l = ref(a.ref); await l.setInputFiles([].concat(a.filepath || []), { timeout }); break; }
        case 'eval': {
          if (!a.code) throw new Error('eval needs code (a JS expression or function evaluated in the page)');
          const v = await page.evaluate(`(async () => { const __f = (${a.code}); return typeof __f === 'function' ? await __f() : __f; })()`);
          return { text: '### Result\n' + fmt(v) };
        }
        case 'run_code': {
          if (!a.code) throw new Error('run_code needs code: an `async page => { ... }` function');
          const fn = new Function('return (' + a.code + ')')();
          const v = await fn(page, s.context);
          return { text: '### Result\n' + fmt(v) };
        }
        case 'wait': {
          if (a.text) await page.getByText(String(a.text)).first().waitFor({ timeout });
          else if (a.ref) await ref(a.ref).waitFor({ timeout });
          else await sleep(Math.min(30000, Number(a.ms || 1000)));
          break;
        }
        case 'screenshot': {
          const buf = a.ref ? await ref(a.ref).screenshot({ timeout }) : await page.screenshot({ fullPage: !!a.fullPage, timeout });
          if (a.filepath) { fs.mkdirSync(path.dirname(path.resolve(a.filepath)), { recursive: true }); fs.writeFileSync(a.filepath, buf); }
          image = buf.toString('base64');
          return { text: `### Screenshot\n- ${page.url()}${a.filepath ? `\n- saved to ${path.resolve(a.filepath)}` : ''}`, image };
        }
        case 'console': {
          const fresh = s.logs.slice(s.logCursor);
          s.logCursor = s.logs.length;
          const lv = a.level;
          const rows = fresh.filter((l) => !lv || l.level === lv || (lv === 'error' && l.type === 'error'));
          return { text: rows.length ? rows.map((l) => `[${l.level || l.type}] ${l.text}`).join('\n') : 'No new console messages since the last read.' };
        }
        case 'network': {
          const fresh = s.requests.slice(s.reqCursor);
          s.reqCursor = s.requests.length;
          return { text: fresh.length ? fresh.map((r) => `${r.status || 'FAILED'} ${r.method} ${r.url}${r.failure ? ' (' + r.failure + ')' : ''}`).join('\n') : 'No new requests since the last read.' };
        }
        case 'tabs': return { text: s.context.pages().map((p, i) => `${p === s.page ? '*' : ' '} [${i}] ${p.url()}`).join('\n') };
        case 'tab_new': s.page = await s.context.newPage(); if (a.url) await s.page.goto(a.url, { waitUntil: 'domcontentloaded', timeout }); break;
        case 'tab_select': {
          const p = s.context.pages()[Number(a.index)];
          if (!p) throw new Error('no tab with index ' + a.index);
          s.page = p;
          await p.bringToFront();
          break;
        }
        case 'resize': await page.setViewportSize({ width: Number(a.width || 1280), height: Number(a.height || 800) }); break;
      }
      if (MUTATING.has(action)) await s.page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
      return { text: (extra ? extra + '\n' : '') + (await this.snapshotText(s)) };
    } finally {
      this.fxDrive(s, { action: null });
      this.onState();
    }
  }

  async closeAll() {
    for (const s of this.sessions.values()) await s.browser.close().catch(() => {});
    this.sessions.clear();
  }
}

function fmt(v) {
  if (v === undefined) return 'undefined';
  try { return typeof v === 'string' ? v : JSON.stringify(v, null, 2); } catch { return String(v); }
}
