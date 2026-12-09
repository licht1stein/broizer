// Providers and session lifecycle without a real browser: fake Playwright
// objects, and a fake Kernel API on loopback.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { Browsers } from '../src/browser/session.js';
import { PROVIDERS } from '../src/browser/providers.js';

// Just enough of Browser/BrowserContext/Page for open, close and a crash.
function fakeBrowser(log, { newContext = true, ua = 'Mozilla/5.0 HeadlessChrome/158' } = {}) {
  const ev = new EventEmitter();
  const mkContext = (tag) => {
    const pages = [];
    const ctx = {
      pages: () => pages.filter((p) => !p.closed),
      addInitScript: async ({ content }) => { log.push(`${tag}.init`); ctx.script = content; },
      on() {}, off() {},
      grantPermissions: async (perms) => log.push(`${tag}.grant ${perms}`),
      newPage: async () => {
        const p = { closed: false, on() {}, url: () => 'about:blank', isClosed: () => p.closed, evaluate: async () => 'Mozilla/5.0 HeadlessChrome/158', close: async () => { p.closed = true; log.push(`${tag}.page.close`); } };
        pages.push(p);
        return p;
      },
      close: async () => log.push(`${tag}.close`),
    };
    return ctx;
  };
  const own = mkContext('default');
  own.newPage(); // a tab the human already had open
  return {
    ev, own,
    on: (e, f) => ev.on(e, f),
    contexts: () => [own],
    newBrowserCDPSession: async () => ({ send: async (m) => (m === 'Browser.getVersion' ? { userAgent: ua } : {}), detach: async () => {} }),
    newContext: async (o) => { if (!newContext) throw new Error('Target.createBrowserContext: Not allowed'); log.push(`newContext bypassCSP=${o.bypassCSP}`); return mkContext('ctx'); },
    close: async () => log.push('browser.close'),
  };
}

const make = (providers, opts = {}) => new Browsers({ initScript: (n, t) => `/* ${n} ${t} */`, providers: { ...PROVIDERS, ...providers }, env: { BROIZER_HEADLESS: '1' }, ownBase: () => 'http://127.0.0.1:7717', ...opts });
const attachCfg = { provider: 'attach', url: 'http://127.0.0.1:9222' };

test('local: owned, closing the session closes the browser; a crash reopens it', async () => {
  const log = [];
  let launches = 0;
  const b = make({ local: async ({ headless }) => { launches++; log.push(`launch headless=${headless}`); return { browser: fakeBrowser(log), owned: true }; } });
  const s = await b.open('shop', {});
  assert.equal(s.provider, 'local');
  assert.deepEqual(Object.keys(b.list()[0]), ['name', 'project', 'headless', 'paused', 'agent', 'crashed', 'tabs', 'view'], 'local sessions list as before');
  s.browser.ev.emit('disconnected');
  assert.ok(s.crashed);
  await b.open('shop', { provider: s.provider, config: s.providerOptions }); // what act does on the next action
  assert.equal(launches, 2);
  assert.equal((await b.act('shop', 'close')).text, 'closed session shop');
  assert.deepEqual(log.filter((l) => /close/.test(l)), ['browser.close'], 'only the browser is closed, as before');
  assert.ok(!log.some((l) => /grant/.test(l)), 'local launches keep their flag instead');
});

test('attach: not owned; own context with bypassCSP; close leaves the browser; a dead one is not reopened', async () => {
  const log = [];
  let browser;
  const b = make({ attach: async ({ options }) => { log.push(`attach ${options.url}`); browser = fakeBrowser(log); return { browser, owned: false }; } });
  const s = await b.open('shop', { config: attachCfg });
  assert.equal(s.owned, false);
  assert.equal(s.headless, true, 'headless read from the browser\'s user agent');
  assert.ok(log.includes('newContext bypassCSP=true'));
  assert.ok(log.includes('ctx.init'), 'init script on the new context');
  assert.ok(log.includes('ctx.grant local-network-access'), 'the overlay may reach the daemon on loopback');
  assert.deepEqual(b.list()[0].provider, 'attach');
  await b.act('shop', 'close');
  assert.deepEqual(log.filter((l) => /close/.test(l)), ['ctx.close', 'browser.close'], 'closes its context, then disconnects');
  assert.equal(browser.own.pages().length, 1, 'the human\'s tab is untouched');

  // the browser dies under an open session
  const s2 = await b.open('shop', { config: attachCfg });
  s2.browser.ev.emit('disconnected');
  await assert.rejects(b.act('shop', 'snapshot'), /is gone: it was closed or crashed\. broizer did not start that browser, so it cannot reopen it/);
  assert.equal(b.sessions.size, 0, 'the next goto attaches anew');
  await assert.rejects(b.act('shop', 'snapshot'), /is not open; start with action "goto"/);
});

test('attach: headed is read from the browser; a browser that refuses a context of ours is disconnected, not used', async () => {
  const b = make({ attach: async () => ({ browser: fakeBrowser([], { ua: 'Mozilla/5.0 Chrome/158' }), owned: false }) });
  assert.equal((await b.open('shop', { config: attachCfg })).headless, false);
  const log = [];
  const b2 = make({ attach: async () => ({ browser: fakeBrowser(log, { newContext: false }), owned: false }) });
  await assert.rejects(b2.open('x', { config: attachCfg }), /the attached browser would not open a separate context for broizer: Not allowed/);
  assert.deepEqual(log, ['browser.close'], 'disconnected; the browser\'s own tabs untouched');
  assert.equal(b2.sessions.size, 0);
});

test('open refuses a bad config before touching a browser', async () => {
  const b = make({ attach: async () => assert.fail('must not attach') });
  await assert.rejects(b.open('shop', { config: { provider: 'attach', url: 'http://10.1.2.3:9222' } }), /refusing to attach[\s\S]*tunnel/);
  await assert.rejects(b.open('shop', { config: { provider: 'attach' } }), /needs a debugging URL/);
  await assert.rejects(b.open('shop', { provider: 'nope' }), /unknown browser provider/);
  await assert.rejects(PROVIDERS.attach({ options: { url: 'http://example.com:9222' }, chromium: {} }), /refusing to attach/, 'the provider re-checks');
});

// ------------------------------------------------------------- Kernel
async function fakeKernel(reply) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      const [status, json] = reply(req);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(json === undefined ? '' : JSON.stringify(json));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { calls, api: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}
const CDP = 'wss://proxy.example.onkernel.com:8443/browser/cdp?jwt=SECRETJWT';
const LIVE = 'https://proxy.example.onkernel.com:8443/browser/live?jwt=LIVEJWT';
const created = (over = {}) => [200, { session_id: 'k_123', cdp_ws_url: CDP, browser_live_view_url: LIVE, headless: false, timeout_seconds: 60, ...over }];

test('kernel: create over the API, connect to its CDP URL, live view in tabs, delete on close', async (t) => {
  const k = await fakeKernel((req) => (req.method === 'POST' ? created() : [204]));
  t.after(k.close);
  const log = [];
  let dialled;
  const chromium = { connectOverCDP: async (u) => { dialled = u; return fakeBrowser(log); } };
  const env = { KERNEL_API_KEY: 'sk_test_key', BROIZER_KERNEL_API: k.api, BROIZER_HEADLESS: '1' };
  const b = make({ kernel: (o) => PROVIDERS.kernel({ ...o, chromium }) }, { env });
  const s = await b.open('shop', { provider: 'kernel', config: { timeoutSeconds: 600 } });
  assert.equal(dialled, CDP);
  assert.deepEqual(k.calls[0], { method: 'POST', url: '/browsers', auth: 'Bearer sk_test_key', body: { headless: false, timeout_seconds: 600 } });
  assert.equal(s.owned, true);
  assert.equal(s.headless, false, 'from the project config, not the tool argument');
  assert.deepEqual(b.list()[0].live_view, LIVE);
  assert.match(s.openNotes[0], /Kernel k_123 \(live view: the human gets the link from `broizer status`\)[\s\S]*comments and the Stop strip are not available/);
  assert.ok(!JSON.stringify(b.list()).includes('SECRETJWT'), 'the CDP URL is not listed');
  assert.equal((await b.act('shop', 'close')).text, 'closed session shop');
  assert.deepEqual(k.calls[1], { method: 'DELETE', url: '/browsers/k_123', auth: 'Bearer sk_test_key', body: null });
});

test('kernel: no key, API errors, a non-wss CDP URL, and a failed connect (deleted again; no secrets in errors)', async (t) => {
  const chromium = { connectOverCDP: async () => { throw new Error(`browserType.connectOverCDP: WebSocket error: ${CDP} 403`); } };
  await assert.rejects(PROVIDERS.kernel({ env: {}, options: {}, chromium }), /needs a Kernel API key in KERNEL_API_KEY/);
  await assert.rejects(PROVIDERS.kernel({ env: {}, options: { apiKeyEnv: 'WORK_KERNEL_KEY' }, chromium }), /in WORK_KERNEL_KEY/);

  let mode = 'denied';
  const k = await fakeKernel((req) => (req.method === 'DELETE' ? [204] : mode === 'denied' ? [401, { message: 'bad key' }] : mode === 'http' ? created({ cdp_ws_url: 'ws://203.0.113.9:9222/x' }) : created()));
  t.after(k.close);
  const env = { KERNEL_API_KEY: 'sk_live_dont_print', BROIZER_KERNEL_API: k.api + '/' };
  const run = () => PROVIDERS.kernel({ env, options: {}, chromium });
  const msg = async () => { try { await run(); } catch (e) { return e.message; } assert.fail('should throw'); };

  const denied = await msg();
  assert.match(denied, /Kernel did not create a browser \(HTTP 401: \{"message":"bad key"\}\)/);
  mode = 'http';
  assert.match(await msg(), /without a session_id or a wss:\/\/ cdp_ws_url/);
  assert.equal(k.calls.at(-1).method, 'DELETE', 'a browser we will not use is deleted');
  mode = 'ok';
  const failed = await msg();
  assert.match(failed, /could not connect to Kernel browser k_123: WebSocket error: <cdp url> 403/);
  assert.equal(k.calls.at(-1).method, 'DELETE');
  for (const m of [denied, failed]) { assert.doesNotMatch(m, /sk_live_dont_print|SECRETJWT/); }
});
