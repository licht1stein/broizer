// `broizer view` (imperative shell): a live picture of a Playwright session's
// current tab for the human, and their mouse and keyboard back into it.
//   frames  CDP Page.startScreencast on the session's current page, only while
//           at least one viewer is connected; each viewer gets the newest frame
//           (core/cast.js Latest) and Chrome is acked after a write completes,
//           so a slow viewer slows the screencast instead of filling memory
//   input   CDP Input.dispatch*Event / insertText on the same page; the overlay
//           is part of that page, so comments and Stop work with no extra code
//   follow  the session's current page changes on popups, tab_select and the
//           crash/reopen path; sync() (on every session state change and a
//           short timer while someone watches) moves the screencast along
import crypto from 'node:crypto';
import { newViewToken, toCdp, Latest, SCREENCAST, VIEWPORT } from '../core/cast.js';

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const hash = (token) => crypto.createHash('sha256').update(token).digest('base64url').slice(0, 22);

export class Views {
  // browsers: the Browsers instance; cdpFor(s, page) -> CDP session (tests inject a fake)
  constructor(browsers, { log = () => {}, cdpFor = (s, page) => s.context.newCDPSession(page), every = 500 } = {}) {
    this.browsers = browsers;
    this.log = log;
    this.cdpFor = cdpFor;
    this.every = every;
    this.keys = new Map();    // session name -> { s, token }  (s: the session object the token was minted for)
    this.casts = new Map();   // session name -> caster
  }

  // The session object while it is open, else null. A closed and reopened
  // session is a new object, so its old token and viewers lapse with it.
  live(name, s) {
    const cur = this.browsers.sessions.get(name);
    return cur && (!s || cur === s) ? cur : null;
  }

  // Mint (or return) the view token of an open session. Kept in memory only.
  token(name) {
    const s = this.live(name);
    if (!s) return null;
    let k = this.keys.get(name);
    if (!k || k.s !== s) { k = { s, token: newViewToken(crypto.randomBytes) }; this.keys.set(name, k); }
    return k.token;
  }

  // token -> session name, for policy.authorizeView; drops lapsed tokens
  tokens() {
    const out = new Map();
    for (const [name, k] of this.keys) {
      if (this.live(name, k.s)) out.set(k.token, name);
      else this.keys.delete(name);
    }
    return out;
  }

  // Binds tickets to this token, so a ticket dies with its session.
  tokenHash(name) {
    const k = this.keys.get(name);
    return k && this.live(name, k.s) ? hash(k.token) : null;
  }

  has(name) { return !!this.casts.get(name)?.viewers.size; }

  // A viewer's event stream. -> detach()
  watch(name, res) {
    let c = this.casts.get(name);
    if (!c) {
      c = { name, s: this.live(name), viewers: new Set(), page: null, cdp: null, gen: 0, unacked: null, meta: '', timer: null, frames: 0 };
      this.casts.set(name, c);
      c.timer = setInterval(() => this.sync(c), this.every);
      c.timer.unref?.();
    }
    const v = { res, slot: new Latest() };
    c.viewers.add(v);
    res.write(': broizer view\n\n');
    if (c.meta) res.write(sse('meta', JSON.parse(c.meta)));
    this.log(`viewer connected to session ${name} (${c.viewers.size} watching)`);
    this.sync(c);
    return () => {
      if (!c.viewers.delete(v)) return;
      this.log(`viewer left session ${name}`);
      // Its unfinished write may have been the one Chrome waits for.
      this.ack(c);
      if (!c.viewers.size) this.end(c);
    };
  }

  // Follow the session: closed -> tell viewers and end; crashed -> pause;
  // current page changed -> move the screencast; then refresh the meta line.
  syncAll() { for (const c of this.casts.values()) this.sync(c); }

  // Fire-and-forget from timers and state changes: never an unhandled rejection.
  sync(c) { return this.follow(c).catch((e) => this.log(`view: ${String(e.message || e).split('\n')[0]}`)); }

  async follow(c) {
    const s = this.live(c.name, c.s);
    if (!s) {
      for (const v of c.viewers) { v.res.write(sse('closed', { session: c.name })); v.res.end(); }
      c.viewers.clear();
      return this.end(c);
    }
    const page = s.crashed || !s.page || s.page.isClosed() ? null : s.page;
    if (page !== c.page) await this.start(c, s, page);
    await this.sendMeta(c, s, page);
  }

  async start(c, s, page) {
    const gen = ++c.gen;
    this.stopCast(c);
    c.page = page;
    if (!page) return;
    try {
      const cdp = await this.cdpFor(s, page);
      if (gen !== c.gen) { cdp.detach?.().catch(() => {}); return; }
      c.cdp = cdp;
      cdp.on('Page.screencastFrame', (f) => this.frame(c, cdp, f));
      const vp = page.viewportSize() || VIEWPORT;
      await cdp.send('Page.startScreencast', { ...SCREENCAST, maxWidth: vp.width, maxHeight: vp.height });
    } catch (e) {
      // The page went away while we attached (navigation to a crash, close):
      // the next sync tries again on whatever is current then.
      if (gen === c.gen) { c.page = null; c.cdp = null; }
      this.log(`view: screencast on ${c.name} failed: ${String(e.message || e).split('\n')[0]}`);
    }
  }

  stopCast(c) {
    const cdp = c.cdp;
    c.cdp = null;
    c.unacked = null;
    if (cdp) {
      cdp.send('Page.stopScreencast').catch(() => {});
      cdp.detach?.().catch(() => {});
    }
  }

  end(c) {
    clearInterval(c.timer);
    c.gen++;
    this.stopCast(c);
    c.page = null;
    if (this.casts.get(c.name) === c) this.casts.delete(c.name);
  }

  frame(c, cdp, f) {
    if (cdp !== c.cdp) return;
    c.frames++;
    c.unacked = f.sessionId;
    const md = f.metadata || {};
    const line = sse('frame', { d: f.data, w: md.deviceWidth, h: md.deviceHeight });
    for (const v of c.viewers) { const x = v.slot.offer(line); if (x) this.write(c, v, x); }
  }

  write(c, v, line) {
    v.res.write(line, () => {
      // Written to the socket: Chrome may send the next frame now. The fastest
      // viewer paces the screencast; slower ones get the newest frame when free.
      this.ack(c);
      const next = v.slot.done();
      if (next && c.viewers.has(v)) this.write(c, v, next);
    });
  }

  ack(c) {
    if (c.unacked === null || !c.cdp) return;
    const id = c.unacked;
    c.unacked = null;
    c.cdp.send('Page.screencastFrameAck', { sessionId: id }).catch(() => {});
  }

  async sendMeta(c, s, page) {
    const pages = s.context && !s.crashed ? s.context.pages() : [];
    const m = {
      session: c.name, agent: s.agent || null, paused: !!s.paused, crashed: !!s.crashed,
      url: page ? page.url() : s.crashed?.url || '', title: page ? await page.title().catch(() => '') : '',
      tab: page ? pages.indexOf(page) : -1, tabs: pages.length, viewport: page?.viewportSize() || VIEWPORT,
      mac: process.platform === 'darwin',
    };
    const key = JSON.stringify(m);
    if (key === c.meta) return;
    c.meta = key;
    for (const v of c.viewers) v.res.write(sse('meta', m));
  }

  // The human's input. No lock: the agent may be acting at the same time; Stop
  // in the overlay is how the human keeps it out.
  async input(name, events, { viewerMac = false } = {}) {
    const s = this.live(name);
    if (!s) throw new Error(`session ${name} is not open`);
    if (s.crashed || !s.page || s.page.isClosed()) throw new Error(`session ${name} has no page right now (the browser may be restarting)`);
    const page = s.page;
    const opts = { viewport: page.viewportSize() || VIEWPORT, viewerMac, remoteMac: process.platform === 'darwin' };
    const cmds = events.map((e) => toCdp(e, opts)); // all or nothing: validate the batch first
    const c = this.casts.get(name);
    let cdp = c && c.page === page && c.cdp;
    let own = null;
    for (const cmd of cmds) {
      if (cmd.nav) { await this.nav(page, cmd.nav); continue; }
      if (!cdp) cdp = own = await this.cdpFor(s, page);
      for (const [method, params] of cmd.cdp) await cdp.send(method, params);
    }
    own?.detach?.().catch(() => {});
    if (c) setTimeout(() => this.sync(c), 150);
    return { ok: true, n: events.length };
  }

  async nav(page, n) {
    const o = { waitUntil: 'commit', timeout: 15000 };
    const go = n.action === 'back' ? page.goBack(o) : n.action === 'forward' ? page.goForward(o) : n.action === 'reload' ? page.reload(o) : page.goto(n.url, o);
    await go.catch(() => {});
  }

  closeAll() {
    for (const c of [...this.casts.values()]) { for (const v of c.viewers) v.res.end(); c.viewers.clear(); this.end(c); }
    this.keys.clear();
  }
}
