// Playwright sessions (imperative shell). Named sessions open implicitly on
// the first goto (as in Wire). Every page gets the broizer client injected
// with a per-session token, so the human can comment on the page the agent is
// driving and press Stop on the "agent is driving" strip.
//
// One act() call = validate (pure) -> run (src/browser/run.js) -> follow
// popups -> settle -> present the page (pure, src/core/snapshot.js: budgeted
// snapshot or a diff against the last one).
import fs from 'node:fs';
import crypto from 'node:crypto';
import { ACTIONS, normalizeArgs, check, describeTarget } from '../core/actions.js';
import * as S from '../core/snapshot.js';
import { scrubString } from '../core/scrub.js';
import { RUN, ActionError } from './run.js';
import { selectProvider } from '../core/config.js';
import { PROVIDERS, findChrome } from './providers.js';

export { findChrome };

// Playwright's own Chromium: what `broizer install --browser` downloads when
// there is no system Chrome (always the case on Linux arm64, e.g. a DGX Spark).
export async function bundledChromium(exists = fs.existsSync) {
  try {
    const p = (await import('playwright-core')).chromium.executablePath();
    return p && exists(p) ? p : null;
  } catch { return null; }
}

// Any browser we can drive: a system Chrome first, else Playwright's.
export const browserPath = async (env = process.env) => findChrome(env) || bundledChromium();

export async function loadChromium() {
  try {
    return (await import('playwright-core')).chromium;
  } catch {
    throw new Error('Browser control needs Playwright. Run `broizer install --browser` (installs playwright-core and, if no Chrome is found, Chromium).');
  }
}

const hasDisplay = (env = process.env) => process.platform === 'darwin' || process.platform === 'win32' || !!env.DISPLAY || !!env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const firstLine = (e) => String(e?.message || e).split('\n')[0].replace(/^\w+\.\w+: /, '');


export class Browsers {
  // initScript(sessionName, token) -> JS injected into every page
  // pinsFor(url) -> open pins on that page
  constructor({ initScript, pinsFor = () => [], onState = () => {}, allowRunCode = false, launch = null, env = process.env, ownBase = () => '', providers = PROVIDERS } = {}) {
    this.sessions = new Map();
    this.providers = providers;   // src/browser/providers.js; injectable for tests
    this.ownBase = ownBase;   // () => the daemon's own origin; the page client's traffic to it is not the site's traffic
    this.initScript = initScript;
    this.pinsFor = pinsFor;
    this.onState = onState;
    this.allowRunCode = allowRunCode;
    this.launch = launch;
    this.env = env;
  }

  // token -> session name, for the daemon's HTTP auth
  tokens() {
    return new Map([...this.sessions.values()].map((s) => [s.token, s.name]));
  }

  list() {
    return [...this.sessions.values()].map((s) => ({
      name: s.name, project: s.project, headless: s.headless, paused: s.paused, agent: s.agent, crashed: !!s.crashed,
      ...(s.provider !== 'local' ? { provider: s.provider, ...(s.liveView ? { live_view: s.liveView } : {}) } : {}),
      tabs: s.context && !s.crashed ? s.context.pages().map((p, i) => ({ index: i, url: p.url(), current: p === s.page })) : [],
      // A live view is available; the human gets its URL (with the token) from
      // this command, never from here (agents read this list).
      view: `broizer view --session ${s.name}`,
    }));
  }

  // provider: the `provider` argument of the opening call; config: the
  // project's "browser" block (.broizer.json). See src/browser/providers.js.
  async open(name, { project, headless, agent, ownerId = null, token, provider, config } = {}) {
    const sel = selectProvider(config, provider);
    if (sel.error) throw new Error(sel.error);
    const local = sel.name === 'local';
    // headed/headless is ours to choose only for a browser we launch here
    const hl = local ? headless ?? (this.env.BROIZER_HEADLESS ? this.env.BROIZER_HEADLESS !== '0' : !hasDisplay(this.env))
      : sel.name === 'kernel' ? sel.options.headless ?? false : null;
    if (local && !hl && !this.launch && !hasDisplay(this.env)) {
      throw new Error('a headed browser needs a display, and this daemon has none (no DISPLAY/WAYLAND_DISPLAY: it was probably auto-started by an MCP client with a trimmed environment). Restart it from your desktop session (`broizer stop && broizer daemon`, or `broizer install`), or drop headless:false.');
    }
    const chromium = {
      launch: this.launch || (async (opts) => (await loadChromium()).launch(opts)),
      connectOverCDP: async (...a) => (await loadChromium()).connectOverCDP(...a),
    };
    const lease = await this.providers[sel.name]({ headless: hl, env: this.env, options: sel.options, chromium });
    const { browser, owned } = lease;
    const notes = lease.note ? [lease.note] : [];
    // bypassCSP so the injected client works on any site. Someone else's
    // browser gets a context of its own too, so CSP is bypassed there as well
    // and closing the session closes exactly what it opened. (Its default
    // context was not usable: with Playwright 1.65 and Chromium 158 a goto in
    // it timed out while the tab loaded fine, so broizer does not offer it.)
    let context;
    try {
      context = await browser.newContext({ bypassCSP: true, viewport: { width: 1280, height: 800 }, acceptDownloads: true });
    } catch (e) {
      await browser.close().catch(() => {});
      await lease.release?.().catch(() => {});
      throw owned ? e : new Error(`the attached browser would not open a separate context for broizer: ${firstLine(e)}`);
    }
    // A browser we did not launch lacks our --disable-features flag (see
    // providers.js local): without this, Chrome blocks the overlay's calls
    // from public pages to the daemon on 127.0.0.1 (Local Network Access).
    if (!local) await context.grantPermissions(['local-network-access']).catch(() => {});
    const prev = this.sessions.get(name);
    const s = prev || { name, logs: [], logCursor: 0, viewCursor: 0, requests: [], reqCursor: 0, dialog: { accept: true }, dialogs: [], shown: new WeakMap() };
    Object.assign(s, { project, agent, ownerId: ownerId || s.ownerId || null, headless: hl, browser, context, page: null, paused: false, crashed: null, closing: false, token: token || s.token || crypto.randomBytes(18).toString('base64url') });
    Object.assign(s, { provider: sel.name, providerOptions: sel.options, owned, liveView: lease.liveView || null, remoteId: lease.id || null, release: lease.release || null, openNotes: notes });
    await context.addInitScript({ content: this.initScript(name, s.token) });
    context.on('page', (p) => this.attach(s, p));
    s.page = await context.newPage();
    // Headless or not decides whether the agent cursor is animated; an
    // attached browser tells us in its user agent.
    if (s.headless === null) {
      const cdp = await browser.newBrowserCDPSession().catch(() => null);
      s.headless = /HeadlessChrome/.test((await cdp?.send('Browser.getVersion').catch(() => null))?.userAgent || 'HeadlessChrome');
      await cdp?.detach().catch(() => {});
    }
    browser.on('disconnected', () => {
      if (s.closing) return;
      // Crashed or closed by the human: the next action reopens it at the same
      // url, or, for a browser broizer did not start, says it is gone.
      s.crashed = { url: s.lastUrl || null, at: Date.now() };
      this.onState();
    });
    this.sessions.set(name, s);
    this.onState();
    return s;
  }

  attach(s, page) {
    const log = (e) => {
      s.logs.push({ at: new Date().toISOString(), url: scrubString(page.url()), ...e, text: scrubString(String(e.text ?? '')).slice(0, 4000) });
      if (s.logs.length > 2000) { s.logs.splice(0, 1000); s.logCursor = Math.max(0, s.logCursor - 1000); s.viewCursor = Math.max(0, s.viewCursor - 1000); }
    };
    page.on('console', (m) => (this.ownBase() && String(m.location()?.url || '').startsWith(this.ownBase())) || log({ type: 'console', level: m.type(), text: m.text(), source: scrubString(m.location()?.url || '') }));
    page.on('pageerror', (e) => log({ type: 'error', text: String(e.stack || e.message) }));
    page.on('dialog', (d) => {
      const pol = s.callDialog || s.dialog;
      const answer = d.type() === 'prompt' ? (pol.prompt_text ?? d.defaultValue()) : undefined;
      s.dialogs.push(`${d.type()} ${JSON.stringify(scrubString(d.message()).slice(0, 200))} -> ${pol.accept ? 'accepted' : 'dismissed'}${pol.accept && answer !== undefined ? ` with ${JSON.stringify(answer)}` : ''}`);
      (pol.accept ? d.accept(answer) : d.dismiss()).catch(() => {});
    });
    const req = (r) => {
      const own = this.ownBase();
      if (own && String(r.url || '').startsWith(own)) return;   // broizer's own /live, /events, t.js: not the agent's business (and carries a ticket)
      s.requests.push({ ...r, url: scrubString(String(r.url || '')) });
      if (s.requests.length > 2000) { s.requests.splice(0, 1000); s.reqCursor = Math.max(0, s.reqCursor - 1000); }
    };
    page.on('response', (r) => req({ method: r.request().method(), url: r.url(), status: r.status(), type: r.request().resourceType() }));
    page.on('requestfailed', (r) => req({ method: r.method(), url: r.url(), status: 0, failure: r.failure()?.errorText, type: r.resourceType() }));
    page.on('close', () => { if (s.page === page) { const left = s.context.pages().filter((p) => p !== page); s.page = left[left.length - 1] || null; } });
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
    await s.page?.evaluate((st) => window.__broizer && window.__broizer.drive(st), { agent: s.agent, paused: s.paused, session: s.name, ...state }).catch(() => {});
  }

  // Animate the agent cursor onto the element (headed only: nobody watches headless).
  async fxPoint(s, locator, label) {
    if (s.headless) return;
    try {
      const box = await locator.boundingBox({ timeout: 1000 });
      if (!box) return;
      await s.page.evaluate((a) => window.__broizer && window.__broizer.fx(a), { x: box.x, y: box.y, width: box.width, height: box.height, label, agent: s.agent });
      await sleep(300);
    } catch {}
  }

  // Load state, then a short quiet window with no DOM mutations (max 1.5 s).
  async settle(page) {
    const quiet = () => page.evaluate(() => new Promise((res) => {
      let t;
      const done = () => { mo.disconnect(); clearTimeout(t); clearTimeout(max); res(); };
      const mo = new MutationObserver(() => { clearTimeout(t); t = setTimeout(done, 150); });
      const max = setTimeout(done, 1500);
      t = setTimeout(done, 150);
      mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    }));
    for (let i = 0; i < 2; i++) {
      await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
      try { await quiet(); return; } catch {} // navigated mid-wait: wait for the new document
    }
  }

  async snapshotText(page) {
    for (let i = 0; ; i++) {
      try {
        return S.compact(await page.ariaSnapshot({ mode: 'ai', timeout: 8000 }));
      } catch (e) {
        if (i >= 2) return `(snapshot failed: ${firstLine(e)})`;
        await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
      }
    }
  }

  // A locator for a target, with useful errors instead of 15 s timeouts.
  // scope: a Page or a Frame (both have the getBy* family)
  base(scope, t) {
    switch (t.by) {
      case 'ref': return scope.locator(`aria-ref=${t.ref}`);
      case 'role': return scope.getByRole(t.role, t.name ? { name: t.name, exact: t.exact } : {});
      case 'label': return scope.getByLabel(t.label, { exact: t.exact });
      case 'placeholder': return scope.getByPlaceholder(t.placeholder);
      case 'selector': return scope.locator(t.selector);
      default: return scope.getByText(t.text, { exact: t.exact });
    }
  }

  async locate(s, t, timeout, notes) {
    const page = s.page;
    if (t.by === 'ref') {
      const loc = this.base(page, t);
      if (!(await loc.count().catch(() => 0))) throw new ActionError(`ref ${t.ref} is not on the page any more (the page changed since that snapshot). Use a ref from the snapshot below, or target by text/role/label.`);
      return loc;
    }
    const all = this.base(page, t);
    let vis = all.filter({ visible: true });
    // Poll the page and its iframes (same- or cross-origin) together, so a
    // target inside a frame is found at once instead of after the page wait.
    const inFrames = async () => {
      for (const f of page.frames()) {
        if (f === page.mainFrame()) continue;
        const loc = this.base(f, t).filter({ visible: true });
        const k = await loc.count().catch(() => 0);
        if (k) return { loc, k, url: f.url() };
      }
      return null;
    };
    let n = 0;
    const deadline = Date.now() + Math.min(timeout, 5000);
    for (;;) {
      n = await vis.count();
      if (n) break;
      const hit = await inFrames();
      if (hit) {
        if (hit.k > 1) notes.push(`${hit.k} elements in a frame match ${describeTarget(t)}; used the first`);
        notes.push(`found in frame ${hit.url}`);
        return hit.loc.first();
      }
      if (Date.now() > deadline) throw new ActionError(`no visible element matches ${describeTarget(t)}${await all.count() ? ` (${await all.count()} hidden ones do)` : ''}.`);
      await sleep(100);
    }
    if (n > 1 && t.by === 'text' && !t.exact) {
      const exact = this.base(page, { ...t, exact: true }).filter({ visible: true });
      const m = await exact.count();
      if (m >= 1) { vis = exact; n = m; }
    }
    if (n > 1) notes.push(`${n} elements match ${describeTarget(t)}; used the first (pass a ref to pick another)`);
    return vis.first();
  }

  // The page as the agent sees it after an action.
  async view(s, { full = false, max, notes = [], body } = {}) {
    const page = s.page;
    const url = page.url();
    let snapshot = body;
    if (!snapshot) {
      const text = await this.snapshotText(page);
      const p = S.present({ prev: full ? null : s.shown.get(page), url, text, max: max || S.DEFAULT_BUDGET });
      s.shown.set(page, { url, text });
      snapshot = p.body;
    }
    const errors = s.logs.slice(s.viewCursor).filter((l) => l.type === 'error' || (l.type === 'console' && ['error', 'warning'].includes(l.level)));
    s.viewCursor = s.logs.length;
    const pages = s.context.pages();
    return {
      text: S.formatPage({
        url, title: await page.title().catch(() => ''), notes,
        tabs: pages.map((p, i) => ({ index: i, url: p.url(), title: '', current: p === page })),
        snapshot,
        comments: this.pinsFor(url).filter((p) => p.status !== 'resolved'),
        errors,
      }),
    };
  }

  async act(name, action, raw = {}, ctx = {}) {
    const a = normalizeArgs(action, raw);
    const bad = check(action, a);
    if (bad) throw new Error(bad);
    let s = this.sessions.get(name);
    const notes = [];
    if (action === 'close') {
      if (!s) return { text: `session ${name} is not open` };
      const problem = await this.teardown(s);
      this.sessions.delete(name);
      this.onState();
      return { text: `closed session ${name}${problem ? ` (${problem})` : ''}` };
    }
    if (s?.crashed && !s.owned) {
      // Not ours to start again: say so, and let the next goto attach anew.
      this.sessions.delete(name);
      this.onState();
      throw new Error(`the browser session "${name}" was attached to (${s.providerOptions?.url || s.provider}) is gone: it was closed or crashed. broizer did not start that browser, so it cannot reopen it. Start it again (with --remote-debugging-port) and use goto to attach anew.`);
    }
    if (s?.crashed) {
      const url = s.crashed.url;
      await s.release?.().catch(() => {});
      await this.open(name, { project: s.project, headless: s.headless, agent: ctx.agent || s.agent, ownerId: ctx.ownerId || s.ownerId || null, token: s.token, provider: s.provider, config: s.providerOptions });
      if (url && action !== 'goto') await s.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
      notes.push(`the browser had closed or crashed; reopened${url && action !== 'goto' ? ' at ' + url : ''}`);
    }
    if (!s) {
      if (action !== 'goto' && action !== 'tab_new') throw new Error(`browser session "${name}" is not open; start with action "goto" and a url`);
      s = await this.open(name, { project: ctx.project, headless: a.headless, agent: ctx.agent, ownerId: ctx.ownerId || null, provider: a.provider, config: ctx.browser });
    } else if (a.provider && a.provider !== s.provider) {
      notes.push(`provider=${a.provider} ignored: session "${name}" already runs on ${s.provider} (close it first to switch)`);
    }
    if (s.openNotes?.length) { notes.push(...s.openNotes); s.openNotes = []; }
    if (ctx.agent) s.agent = ctx.agent;
    if (ctx.ownerId) s.ownerId = ctx.ownerId;
    if (s.paused) throw new Error('The human pressed Stop on the "agent is driving" strip. Ask them before continuing; they can press Resume in the page.');
    if (!s.page || s.page.isClosed()) s.page = s.context.pages().slice(-1)[0] || (await s.context.newPage());

    const spec = ACTIONS[action];
    const timeout = Math.min(120, a.timeout ?? 15) * 1000;
    const opened = [];
    let expectPopup = false;
    const onPage = (p) => opened.push(p);
    s.context.on('page', onPage);
    s.dialogs = [];
    s.callDialog = a.dialog || a.prompt_text !== undefined ? { accept: a.dialog !== 'dismiss', prompt_text: a.prompt_text } : null;
    if (spec.mutates) await this.fxDrive(s, { action, label: spec.label || action });
    const self = this;
    const rctx = {
      session: s,
      get page() { return s.page; },
      timeout,
      allowRunCode: this.allowRunCode,
      base: (t) => self.base(s.page, t),
      locate: async (t, fx) => { const l = await self.locate(s, t, timeout, notes); if (fx) await self.fxPoint(s, l, fx); return l; },
      switchTo: (p) => { s.page = p; },
      expectPopup: () => { expectPopup = true; },
      snapshotText: () => self.snapshotText(s.page),
      view: (o = {}) => self.view(s, { ...o, notes: [...notes, ...(o.notes || [])] }),
    };
    try {
      let out;
      try {
        out = await RUN[action](rctx, a);
      } catch (e) {
        if (e instanceof ActionError) {
          const v = await this.view(s, { full: true, notes });
          throw new Error(`${e.message}\n\n${v.text}`);
        }
        const msg = firstLine(e);
        const hint = /Timeout/.test(msg) ? ` (waited ${timeout / 1000} s; is it covered, disabled or off-screen? Try another target or pass timeout)` : '';
        throw new Error(`${action} failed: ${msg}${hint}`);
      }
      if (out && out.text !== undefined && !spec.mutates) return out;
      // Settle first: a popup's "page" event can arrive just after the click resolves.
      if (spec.mutates) await this.settle(s.page);
      if (expectPopup && !opened.length) await s.context.waitForEvent('page', { timeout: 5000 }).catch(() => {});
      if (opened.length && !spec.stays) {
        const p = opened[opened.length - 1];
        s.page = p;
        await this.settle(p);
        notes.push(`the action opened a new tab; now controlling it (tab ${s.context.pages().indexOf(p)}; tab_select index=0 goes back)`);
      } else if (opened.length && action !== 'tab_new') {
        notes.push(`a new tab opened in the background (tab ${s.context.pages().indexOf(opened[opened.length - 1])}; tab_select to switch)`);
      }
      if (s.dialogs.length) notes.push(...s.dialogs.map((d) => 'dialog: ' + d));
      if (out && out.text !== undefined) return out;
      return await this.view(s, { notes });
    } finally {
      s.context.off('page', onPage);
      s.callDialog = null;
      try { s.lastUrl = s.page?.url(); } catch {}
      if (spec.mutates) this.fxDrive(s, { action: null });
      this.onState();
    }
  }

  // Ends a session. An owned browser is closed (and a cloud one deleted);
  // someone else's keeps running: broizer closes its own context there (its
  // tabs and popups), then disconnects. -> a problem worth reporting | null
  async teardown(s) {
    s.closing = true;
    if (s.owned === false) await s.context?.close().catch(() => {});
    await s.browser?.close().catch(() => {});
    try { await s.release?.(); } catch (e) { return firstLine(e); }
    return null;
  }

  async closeAll() {
    for (const s of this.sessions.values()) await this.teardown(s);
    this.sessions.clear();
  }
}
