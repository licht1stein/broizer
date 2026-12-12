// The browser extension: its pure logic (extension/lib/logic.js), the daemon's
// policy and routes for it, and the gates on the package (t.js copy, manifest).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { connectUnix } from '../src/rpc.js';
import { authorize, actingOrigin, pairExtension, extensionToken, extensionIds, extensionIdOf, EXTENSION_ID, PAGE_HEADER } from '../src/core/policy.js';
import { extensionPlan, EXTENSION_STEPS } from '../src/core/init.js';
import { landingPage } from '../src/landing.js';
import * as L from '../extension/lib/logic.js';
import { ROOT, daemon, tmpDir, pinEvent, post, until } from './helpers.js';

const EXT = `chrome-extension://${EXTENSION_ID}`;
const SECRET = 'test-secret-123';
const TOKEN = extensionToken(SECRET, EXTENSION_ID);

// ------------------------------------------------------------- package gates
test('extension/t.js is the page script, byte for byte (Chrome will not follow a symlink out of the extension)', () => {
  const a = fs.readFileSync(path.join(ROOT, 'client', 't.js'));
  const b = fs.readFileSync(path.join(ROOT, 'extension', 't.js'));
  assert.ok(a.equals(b), 'extension/t.js differs from client/t.js: run `broizer extension` (or cp client/t.js extension/t.js)');
});

test('manifest: the fixed key gives the id the daemon pairs with; permissions stay narrow', () => {
  const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  const der = Buffer.from(m.key, 'base64');
  const id = [...crypto.createHash('sha256').update(der).digest('hex').slice(0, 32)].map((h) => String.fromCharCode(97 + parseInt(h, 16))).join('');
  assert.equal(id, EXTENSION_ID);
  assert.equal(m.manifest_version, 3);
  assert.deepEqual(m.permissions.sort(), ['activeTab', 'debugger', 'scripting', 'storage'], 'a new permission needs a reason in extension/background.js');
  assert.deepEqual(m.host_permissions.sort(), ['http://127.0.0.1/*', 'http://localhost/*', 'https://localhost/*']);
  assert.ok(!JSON.stringify(m).includes('<all_urls>'));
  assert.equal(m.externally_connectable, undefined, 'no web page or other extension may message us');
  for (const f of [m.background.service_worker, ...m.content_scripts.flatMap((c) => c.js), m.action.default_popup, m.options_ui.page, ...Object.values(m.icons), 't.js', 'page.js', 'lib/logic.js']) assert.ok(fs.existsSync(path.join(ROOT, 'extension', f)), f);
});

test('broizer extension: plan and steps', () => {
  assert.deepEqual(extensionPlan({ dir: '/r/extension', stateDir: '/s', inSync: true, writable: false }), { dir: '/r/extension', copy: null, note: null });
  assert.equal(extensionPlan({ dir: '/r/extension', stateDir: '/s', inSync: false, writable: true }).copy, 'here');
  const ro = extensionPlan({ dir: '/nix/store/x/extension', stateDir: '/s', inSync: false, writable: false });
  assert.deepEqual([ro.dir, ro.copy], ['/s/extension', 'state']);
  const steps = EXTENSION_STEPS('/r/extension');
  assert.equal(steps.length, 3);
  assert.match(steps[1], /Load unpacked.*\/r\/extension/);
});

test('landing page offers the extension next to the bookmarklet', () => {
  const page = landingPage({ base: 'http://127.0.0.1:7717', secret: 's', version: '1', projects: [], agents: [], pins: 0, sessions: [] });
  assert.match(page, /Chrome extension/);
  assert.match(page, /broizer extension/);
  assert.match(page, /javascript:/);
  assert.match(landingPage({ base: 'http://127.0.0.1:7717', secret: 's', version: '1', projects: [], agents: [], pins: 0, sessions: [], extension: true }), /connected/);
});

// -------------------------------------------------------------------- policy
test('policy: the extension token works only from the extension (or a header-less GET of its worker)', () => {
  const ids = extensionIds('');
  assert.deepEqual(ids, [EXTENSION_ID]);
  assert.deepEqual(extensionIds(`x, ${'b'.repeat(32)}`), [EXTENSION_ID, 'b'.repeat(32)], 'BROIZER_EXTENSION_IDS adds well-formed ids only');
  assert.equal(extensionIdOf(EXT), EXTENSION_ID);
  assert.equal(extensionIdOf('https://evil.test'), null);
  const a = (origin, key) => authorize({ origin, key, secret: SECRET, extensions: ids });
  assert.deepEqual(a(EXT, TOKEN), { ok: true, via: 'extension', ext: EXTENSION_ID });
  assert.equal(a(undefined, TOKEN).via, 'extension');
  assert.equal(a('https://evil.test', TOKEN).ok, false, 'a web page that somehow learnt the token gets nothing');
  assert.equal(a('http://localhost:3000', TOKEN).ok, false, 'not even a localhost page');
  assert.equal(a(`chrome-extension://${'c'.repeat(32)}`, TOKEN).ok, false, 'nor another extension');
  assert.equal(a(`chrome-extension://${'c'.repeat(32)}`, undefined).ok, false, 'another extension without a key is like any foreign page');
  assert.notEqual(extensionToken('other-secret', EXTENSION_ID), TOKEN, 'a new install key retires the token');
  assert.equal(authorize({ origin: EXT, key: TOKEN, secret: SECRET }).ok, false, 'no allowed ids, no extension');
});

test('policy: pairing only for allowed extension ids; the page header only for the extension', () => {
  assert.deepEqual(pairExtension({ origin: EXT }), { ok: true, id: EXTENSION_ID });
  assert.equal(pairExtension({ origin: 'https://evil.test' }).ok, false);
  assert.equal(pairExtension({ origin: undefined }).ok, false, 'a non-browser client must not get it by just asking');
  assert.equal(pairExtension({ origin: `chrome-extension://${'d'.repeat(32)}` }).ok, false);
  const ext = { ok: true, via: 'extension' };
  assert.equal(actingOrigin({ auth: ext, origin: EXT, page: 'http://127.0.0.1:3000' }), 'http://localhost:3000');
  assert.equal(actingOrigin({ auth: ext, origin: EXT, page: 'chrome://settings' }), null);
  assert.equal(actingOrigin({ auth: ext, origin: EXT }), null);
  for (const via of ['loopback', 'key', 'direct', 'session', 'ticket']) {
    assert.equal(actingOrigin({ auth: { ok: true, via }, origin: 'https://evil.test', page: 'http://localhost:3000' }), 'https://evil.test', `${via}: the header is ignored`);
  }
});

// -------------------------------------------------------------------- routes
const ext = (headers = {}) => ({ origin: EXT, 'x-broizer-key': TOKEN, ...headers });

test('HTTP /ext/pair: the extension gets its token; a web page gets nothing it could read', async (t) => {
  const d = await daemon();
  t.after(() => d.close());
  const ok = await post(d.base, '/ext/pair', {}, { origin: EXT });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.token, TOKEN);
  for (const origin of ['https://evil.test', 'http://localhost:3000', 'null', `chrome-extension://${'e'.repeat(32)}`]) {
    const r = await fetch(d.base + '/ext/pair', { method: 'POST', headers: { origin } });
    assert.equal(r.status, 403, origin);
    assert.equal(r.headers.get('access-control-allow-origin'), null, `no CORS for ${origin}`);
  }
  assert.equal((await fetch(d.base + '/ext/pair', { method: 'POST' })).status, 403, 'no Origin: no token');
  // A page cannot even send the page header cross-origin: the preflight does not allow it.
  const pre = await fetch(d.base + '/pins', { method: 'OPTIONS', headers: { origin: 'https://evil.test', 'access-control-request-headers': PAGE_HEADER } });
  assert.doesNotMatch(pre.headers.get('access-control-allow-headers') || '', new RegExp(PAGE_HEADER));
});

test('HTTP: the extension acts for the page Chrome names; nobody else can borrow that', async (t) => {
  const d = await daemon();
  t.after(() => d.close());
  const shop = { [PAGE_HEADER]: 'http://localhost:3000' };
  const { body } = await post(d.base, '/events', { events: [pinEvent({ comment: 'via the extension' })] }, ext(shop));
  assert.equal(body.pins.length, 1);
  const mine = await (await fetch(d.base + '/pins', { headers: { 'x-broizer-key': TOKEN, ...shop } })).json(); // a worker GET has no Origin
  assert.equal(mine.pins[0].comment, 'via the extension');
  assert.equal((await post(d.base, '/events', { events: [pinEvent()] }, ext())).status, 400, 'the extension must name its page');
  // a keyed web page that adds the header still acts as itself
  const evil = { origin: 'https://evil.test', 'x-broizer-key': SECRET, ...shop };
  assert.equal((await (await fetch(d.base + '/pins', { headers: evil })).json()).pins.length, 0, 'install key + page header: its own origin only');
  assert.equal((await post(d.base, `/pins/${body.pins[0].id}/resolve`, {}, evil)).status, 404);
  // the extension routes refuse everyone else, also holders of the install key
  for (const h of [{ origin: 'http://localhost:3000' }, { origin: 'https://evil.test', 'x-broizer-key': SECRET }, { 'x-broizer-key': SECRET }, { origin: 'https://evil.test', 'x-broizer-key': TOKEN }]) {
    assert.equal((await fetch(d.base + '/ext/site', { headers: { ...h, ...shop } })).status, 403, JSON.stringify(h));
  }
  const site = await (await fetch(d.base + '/ext/site', { headers: { 'x-broizer-key': TOKEN, ...shop } })).json();
  assert.equal(site.origin, 'http://localhost:3000');
  assert.equal(site.project, null);
  assert.equal(site.projectRoot, null);
  assert.ok(Array.isArray(site.projects));
  assert.ok(Array.isArray(site.availableAgents));
  assert.equal(site.open, 1);
});

test('HTTP /ext/site + /ext/launch: extension-only; launches installed allowlisted agent in a registered project', async (t) => {
  const launched = [];
  const installed = [{ id: 'claude', label: 'Claude Code', bin: 'claude', path: '/usr/bin/claude' }, { id: 'antigravity', label: 'Antigravity', bin: 'agy', path: '/usr/bin/agy' }];
  const d = await daemon({
    installedAgents: () => installed,
    launchAgent: ({ agentId, projectRoot, projects, prompt }) => {
      const proj = projects.find((p) => p.root === projectRoot);
      const agent = installed.find((a) => a.id === agentId);
      if (!agent) return { ok: false, status: 400, error: `unknown agent "${agentId}"` };
      if (!proj) return { ok: false, status: 404, error: 'project is not registered with broizer' };
      launched.push({ agentId, projectRoot, prompt });
      return { ok: true, agent: agent.id, label: agent.label, project: proj.name, root: proj.root, terminal: 'ghostty', pid: 4242 };
    },
  });
  t.after(() => d.close());
  const shopRoot = tmpDir('tt-launch-shop');
  const a = await connectUnix(d.socket);
  t.after(() => a.close());
  await a.call('hello', { root: shopRoot, name: 'shop', agent: 'claude-code@shop', origins: ['http://localhost:3000'] });
  await post(d.base, '/events', { events: [pinEvent({ comment: 'Header button misaligned' })] }, ext({ [PAGE_HEADER]: 'http://localhost:3000' }));

  // Non-extension callers are refused.
  for (const h of [{ origin: 'http://localhost:3000' }, { origin: 'https://evil.test', 'x-broizer-key': SECRET }, { 'x-broizer-key': SECRET }]) {
    assert.equal((await post(d.base, '/ext/launch', { agent: 'claude', project: shopRoot }, h)).status, 403, JSON.stringify(h));
  }

  // /ext/site reports routed projectRoot, registered projects, and installed agents (also without a page header).
  const routed = await (await fetch(d.base + '/ext/site', { headers: { 'x-broizer-key': TOKEN, [PAGE_HEADER]: 'http://localhost:3000' } })).json();
  assert.equal(routed.project, 'shop');
  assert.equal(routed.projectRoot, shopRoot);
  assert.deepEqual(routed.availableAgents, [{ id: 'claude', label: 'Claude Code' }, { id: 'antigravity', label: 'Antigravity' }]);
  assert.deepEqual(routed.projects, [{ name: 'shop', root: shopRoot }]);
  const noPage = await (await fetch(d.base + '/ext/site', { headers: { 'x-broizer-key': TOKEN } })).json();
  assert.equal(noPage.project, null);
  assert.deepEqual(noPage.projects, [{ name: 'shop', root: shopRoot }]);

  // Launch using the page's routed project (project omitted).
  const r1 = await post(d.base, '/ext/launch', { agent: 'antigravity' }, ext({ [PAGE_HEADER]: 'http://localhost:3000' }));
  assert.equal(r1.status, 200);
  assert.equal(r1.body.label, 'Antigravity');
  assert.equal(r1.body.project, 'shop');
  assert.equal(r1.body.terminal, 'ghostty');

  // Launch using explicit registered project (unrouted page).
  const r2 = await post(d.base, '/ext/launch', { agent: 'claude', project: shopRoot }, ext({ [PAGE_HEADER]: 'https://example.com' }));
  assert.equal(r2.status, 200);
  assert.deepEqual(launched.map(({ agentId, projectRoot }) => ({ agentId, projectRoot })), [{ agentId: 'antigravity', projectRoot: shopRoot }, { agentId: 'claude', projectRoot: shopRoot }]);
  assert.match(launched[0].prompt, /`broizer` MCP/i);
  assert.match(launched[0].prompt, /Header button misaligned/);

  // Unknown agent and unregistered project are rejected.
  assert.equal((await post(d.base, '/ext/launch', { agent: 'sh', project: shopRoot }, ext())).status, 400);
  assert.equal((await post(d.base, '/ext/launch', { agent: 'claude', project: '/tmp/unregistered' }, ext())).status, 404);
});

test('HTTP /ext/setup-mcp: extension-only; reports unconfigured agents and writes MCP configs on click', async (t) => {
  let done = false;
  const installed = [{ id: 'claude', label: 'Claude Code', bin: 'claude', path: '/usr/bin/claude' }, { id: 'pi', label: 'pi', bin: 'pi', path: '/usr/bin/pi' }];
  const d = await daemon({
    installedAgents: () => installed,
    inspectMcp: () => ({
      plan: [
        { agent: 'claude', label: 'Claude Code', file: '/h/.claude.json', changed: !done },
        { agent: 'pi', label: 'pi', file: '/h/.pi/agent/mcp.json', changed: false },
      ],
    }),
    setupMcp: () => {
      done = true;
      return { ok: true, configured: [{ id: 'claude', label: 'Claude Code' }], already: [{ id: 'pi', label: 'pi' }], skipped: [] };
    },
  });
  t.after(() => d.close());

  for (const h of [{ origin: 'http://localhost:3000' }, { origin: 'https://evil.test', 'x-broizer-key': SECRET }, { 'x-broizer-key': SECRET }]) {
    assert.equal((await post(d.base, '/ext/setup-mcp', {}, h)).status, 403, JSON.stringify(h));
  }

  const before = await (await fetch(d.base + '/ext/site', { headers: { 'x-broizer-key': TOKEN } })).json();
  assert.deepEqual(before.unconfiguredAgents, [{ id: 'claude', label: 'Claude Code' }]);

  const setup = await post(d.base, '/ext/setup-mcp', {}, ext());
  assert.equal(setup.status, 200);
  assert.deepEqual(setup.body.configured, [{ id: 'claude', label: 'Claude Code' }]);

  const after = await (await fetch(d.base + '/ext/site', { headers: { 'x-broizer-key': TOKEN } })).json();
  assert.deepEqual(after.unconfiguredAgents, []);
});

// The hub: one stream for all the extension's tabs.
function hub(d) {
  const got = [];
  let id = null;
  const req = http.get({ host: '127.0.0.1', port: d.port, path: '/ext/live', headers: { 'x-broizer-key': TOKEN } }, (res) => {
    res.on('data', (c) => {
      got.push(...L.sseFrames(String(c)).events.map((e) => JSON.parse(e)));
      id = id || got.find((m) => m.type === 'hub')?.hub;
    });
  });
  return { got, req, id: () => id };
}

test('HTTP /ext/live + /ext/watch: tabs share one stream; pins, agents and drive commands reach the right tab', async (t) => {
  const d = await daemon();
  t.after(() => d.close());
  const a = await connectUnix(d.socket);
  t.after(() => a.close());
  await a.call('hello', { root: tmpDir('tt-ext'), agent: 'claude-code@shop', origins: ['http://localhost:3000'] });
  const h = hub(d);
  t.after(() => h.req.destroy());
  await until(() => h.id());
  const shop = { [PAGE_HEADER]: 'http://localhost:3000' };
  const blog = { [PAGE_HEADER]: 'http://localhost:4000' };
  assert.equal((await post(d.base, '/ext/watch', { hub: 'h_nope', tab: 't_shop1' }, ext(shop))).status, 404);
  assert.equal((await post(d.base, '/ext/watch', { hub: h.id(), tab: 't_shop1' }, ext(shop))).status, 200);
  assert.equal((await post(d.base, '/ext/watch', { hub: h.id(), tab: 't_blog1' }, ext(blog))).status, 200);
  await until(() => h.got.some((m) => m.tab === 't_shop1' && m.msg.type === 'agents' && m.msg.agents.includes('claude-code@shop')));
  await post(d.base, '/events', { events: [pinEvent({ comment: 'shop only' })] }, ext(shop));
  await until(() => h.got.some((m) => m.tab === 't_shop1' && m.msg.type === 'pin' && m.msg.pin.comment === 'shop only'));
  assert.ok(!h.got.some((m) => m.tab === 't_blog1' && m.msg.type === 'pin'), 'pins go to their origin\'s tabs only');
  // a tab id another origin registered cannot be watched (and so not driven)
  assert.equal((await post(d.base, '/tabs/t_shop1', { url: 'http://localhost:3000/', control: true }, ext(shop))).status, 200);
  assert.equal((await post(d.base, '/ext/watch', { hub: h.id(), tab: 't_shop1' }, ext(blog))).status, 409);
  assert.equal(d.tabs.get('t_shop1').extension, true);
  const tabs = await a.call('tabs.list', {});
  assert.equal(tabs.tabs.find((x) => x.id === 't_shop1').extension, true, 'agents see that this tab has real input');
  // drive: omitting `tab` refuses Playwright while control is off, and auto-routes to the extension tab once control is on
  await post(d.base, '/tabs/t_shop1', { url: 'http://localhost:3000/', control: false }, ext(shop));
  await assert.rejects(a.call('browser', { action: 'snapshot' }), /Let agents drive/);
  await post(d.base, '/tabs/t_shop1', { url: 'http://localhost:3000/', control: true }, ext(shop));
  const autoSnap = a.call('browser', { action: 'snapshot' });
  const autoCmd = await until(() => h.got.find((m) => m.tab === 't_shop1' && m.msg.type === 'cmd' && m.msg.action === 'snapshot'));
  await post(d.base, `/cmd/${autoCmd.msg.id}`, { ok: true, result: '- document "Shop"' }, ext(shop));
  assert.equal((await autoSnap).text, '- document "Shop"');

  // drive: explicit `tab` and screenshot coming back as an image
  const res = a.call('browser', { tab: 't_shop1', action: 'screenshot' });
  const cmd = await until(() => h.got.find((m) => m.tab === 't_shop1' && m.msg.type === 'cmd' && m.msg.action === 'screenshot'));
  const png = Buffer.alloc(700 * 1024, 7).toString('base64'); // bigger than the 512 KB event limit
  assert.equal((await post(d.base, `/cmd/${cmd.msg.id}`, { ok: true, result: { text: 'shot' } }, ext(blog))).status, 404, 'only the tab\'s origin answers');
  const big = await fetch(d.base + `/cmd/${cmd.msg.id}`, { method: 'POST', headers: { origin: 'http://localhost:3000' }, body: JSON.stringify({ ok: true, result: { image: png } }) }).catch(() => ({ status: 413 }));
  assert.equal(big.status, 413, 'the big body is for the extension only; a page keeps the 512 KB limit');
  assert.equal((await post(d.base, `/cmd/${cmd.msg.id}`, { ok: true, result: { text: '### Screenshot', image: png } }, ext(shop))).status, 200);
  const r = await res;
  assert.equal(r.text, '### Screenshot');
  assert.equal(r.image.length, png.length);
  // unwatch
  await post(d.base, '/ext/watch', { hub: h.id(), tab: 't_shop1', on: false }, ext(shop));
  await assert.rejects(a.call('browser', { tab: 't_shop1', action: 'snapshot' }), /not connected/);
});

test('mixed extension tab + Playwright session: two agents in the same project stay cleanly separated', async (t) => {
  const d = await daemon();
  t.after(() => d.close());
  const root = tmpDir('tt-mixed');
  const agentPw = await connectUnix(d.socket);
  const agentExt = await connectUnix(d.socket);
  t.after(() => { agentPw.close(); agentExt.close(); });
  const hPw = await agentPw.call('hello', { root, name: 'shop', agent: 'claude@shop', origins: ['http://localhost:3000'] });
  await agentExt.call('hello', { root, name: 'shop', agent: 'opencode@shop', origins: ['http://localhost:3000'] });
  const pwOwnerId = [...d.browsers.sessions.values()].length ? null : d.projects.length && null;
  void pwOwnerId;

  // Connect a real extension tab (drivable) on http://localhost:3000.
  const h = hub(d);
  t.after(() => h.req.destroy());
  await until(() => h.id());
  const shop = { [PAGE_HEADER]: 'http://localhost:3000' };
  await post(d.base, '/ext/watch', { hub: h.id(), tab: 't_ext1' }, ext(shop));
  await post(d.base, '/tabs/t_ext1', { url: 'http://localhost:3000/', control: true }, ext(shop));

  // Simulate an open Playwright session ("shop") owned by agentPw (plus its internal overlay tab t_pw1).
  const pwToken = 'pw-session-token-123';
  const pwOwner = (await agentPw.call('info', {})).agents.find((x) => x.agent === 'claude@shop').id;
  d.browsers.sessions.set('shop', {
    name: 'shop', project: root, agent: 'claude@shop', ownerId: pwOwner,
    headless: true, paused: false, crashed: null, provider: 'local', token: pwToken,
    context: { pages: () => [{ url: () => 'http://localhost:3000/pw' }] },
    page: null,
  });
  const pwLive = http.get({ host: '127.0.0.1', port: d.port, path: '/live?tab=t_pw1', headers: { origin: 'http://localhost:3000', 'x-broizer-key': pwToken } }, () => {});
  t.after(() => pwLive.destroy());
  await post(d.base, '/tabs/t_pw1', { url: 'http://localhost:3000/pw', control: true }, { origin: 'http://localhost:3000', 'x-broizer-key': pwToken });
  await until(() => d.tabs.has('t_pw1'));
  assert.equal(d.tabs.get('t_pw1').session, 'shop');
  assert.equal(d.tabs.get('t_pw1').control, false, 'Playwright overlay tab never marks human control');

  // 1. tabs.list separates human extension tabs from Playwright sessions and flags ownership (`yours`).
  const listForExt = await agentExt.call('tabs.list', {});
  const listForPw = await agentPw.call('tabs.list', {});
  assert.deepEqual(listForExt.tabs.map((x) => x.id), ['t_ext1'], 'Playwright internal overlay tab is excluded from tabs[]');
  assert.equal(listForExt.sessions[0].name, 'shop');
  assert.equal(listForExt.sessions[0].yours, false);
  assert.equal(listForPw.sessions[0].yours, true);

  // 2. Passing the Playwright overlay tab id as `tab` gives a clear redirect error.
  await assert.rejects(agentExt.call('browser', { tab: 't_pw1', action: 'snapshot' }), /belongs to Playwright session "shop"/);

  // 3. agentExt (does NOT own Playwright "shop") auto-routes to the extension tab t_ext1 — NOT agentPw's Playwright session!
  const extSnap = agentExt.call('browser', { action: 'snapshot' });
  const extCmd = await until(() => h.got.find((m) => m.tab === 't_ext1' && m.msg.type === 'cmd' && m.msg.action === 'snapshot'));
  await post(d.base, `/cmd/${extCmd.msg.id}`, { ok: true, result: '- document "Extension Tab"' }, ext(shop));
  assert.equal((await extSnap).text, '- document "Extension Tab"');

  // 4. agentExt calling `close` does NOT close agentPw's Playwright session "shop".
  const closeRes = await agentExt.call('browser', { action: 'close' });
  assert.match(closeRes.text, /session shop-2 is not open/);
  assert.ok(d.browsers.sessions.has('shop'), 'agentPw Playwright session is still intact');

  // 5. agentPw calling `snapshot` stays on its Playwright session (not diverted to the extension tab).
  const pwCalls = [];
  const origAct = d.browsers.act.bind(d.browsers);
  d.browsers.act = async (name, action, args, ctx) => { pwCalls.push({ name, action, ownerId: ctx.ownerId }); return { text: `pw:${name}:${action}` }; };
  t.after(() => { d.browsers.act = origAct; });
  assert.equal((await agentPw.call('browser', { action: 'snapshot' })).text, 'pw:shop:snapshot');
  assert.deepEqual(pwCalls, [{ name: 'shop', action: 'snapshot', ownerId: pwOwner }]);
  void hPw;
});

test('per-tab target_agent: with three connected agents, comments and tab control go only to the chosen one', async (t) => {
  const d = await daemon();
  t.after(() => d.close());
  const root = tmpDir('tt-target3');
  const pushes = { a1: [], a2: [], a3: [] };
  const a1 = await connectUnix(d.socket);
  const a2 = await connectUnix(d.socket);
  const a3 = await connectUnix(d.socket);
  a1.on('push', (ev, data) => pushes.a1.push({ ev, data }));
  a2.on('push', (ev, data) => pushes.a2.push({ ev, data }));
  a3.on('push', (ev, data) => pushes.a3.push({ ev, data }));
  t.after(() => { a1.close(); a2.close(); a3.close(); });
  const h1 = await a1.call('hello', { root, name: 'shop', agent: 'antigravity@shop', origins: ['http://localhost:3000'] });
  const h2 = await a2.call('hello', { root, name: 'shop', agent: 'antigravity@shop', origins: ['http://localhost:3000'] });
  const h3 = await a3.call('hello', { root, name: 'shop', agent: 'antigravity@shop', origins: ['http://localhost:3000'] });
  assert.deepEqual([h1.agent, h2.agent, h3.agent], ['antigravity@shop', 'antigravity@shop#2', 'antigravity@shop#3']);

  const h = hub(d);
  t.after(() => h.req.destroy());
  await until(() => h.id());
  const shop = { [PAGE_HEADER]: 'http://localhost:3000' };
  await post(d.base, '/ext/watch', { hub: h.id(), tab: 't_only2' }, ext(shop));
  const reg = await post(d.base, '/tabs/t_only2', { url: 'http://localhost:3000/', control: true, target_agent: 'antigravity@shop#2' }, ext(shop));
  assert.equal(reg.status, 200);
  assert.equal(reg.body.target_agent, 'antigravity@shop#2');

  // 1. Only agent #2 sees the pinned tab in tabs.list (unless all: true).
  assert.deepEqual((await a1.call('tabs.list', {})).tabs, []);
  assert.deepEqual((await a3.call('tabs.list', {})).tabs, []);
  const t2 = (await a2.call('tabs.list', {})).tabs;
  assert.equal(t2.length, 1);
  assert.equal(t2[0].id, 't_only2');
  assert.equal(t2[0].target_agent, 'antigravity@shop#2');

  // 2. Only agent #2 can drive the pinned tab; #1 and #3 are rejected explicitly.
  await assert.rejects(a1.call('browser', { tab: 't_only2', action: 'snapshot' }), /pinned to antigravity@shop#2/);
  await assert.rejects(a3.call('browser', { tab: 't_only2', action: 'snapshot' }), /pinned to antigravity@shop#2/);
  const snap2 = a2.call('browser', { action: 'snapshot' });
  const cmd2 = await until(() => h.got.find((m) => m.tab === 't_only2' && m.msg.type === 'cmd' && m.msg.action === 'snapshot'));
  assert.equal(cmd2.msg.agent, 'antigravity@shop#2');
  await post(d.base, `/cmd/${cmd2.msg.id}`, { ok: true, result: '- document "Only #2"' }, ext(shop));
  assert.equal((await snap2).text, '- document "Only #2"');

  // 3. A comment targeted to #2 pushes ONLY to #2, shows up ONLY in #2's pins.list, and refuses claim from #1/#3.
  const sent = await post(d.base, '/events', { events: [pinEvent({ comment: 'fix header', target_agent: 'antigravity@shop#2' })] }, ext(shop));
  const pid = sent.body.pins[0].id;
  assert.equal(sent.body.pins[0].target_agent, 'antigravity@shop#2');
  await until(() => pushes.a2.some((p) => p.ev === 'pin.created' && p.data.pin.id === pid));
  assert.equal(pushes.a1.length, 0, 'agent #1 receives no push');
  assert.equal(pushes.a3.length, 0, 'agent #3 receives no push');
  assert.equal((await a1.call('pins.list', {})).pins.length, 0);
  assert.equal((await a3.call('pins.list', {})).pins.length, 0);
  assert.deepEqual((await a2.call('pins.list', {})).pins.map((p) => p.id), [pid]);
  assert.equal((await a1.call('pins.claim', { id: pid })).ok, false);
  assert.equal((await a3.call('pins.claim', { id: pid })).ok, false);
  assert.equal((await a2.call('pins.claim', { id: pid })).ok, true);

  // 4. Human reply on that pin pushes ONLY to #2.
  await post(d.base, `/pins/${pid}/reply`, { message: 'make it bold' }, ext(shop));
  await until(() => pushes.a2.some((p) => p.ev === 'pin.updated' && p.data.pin.id === pid));
  assert.equal(pushes.a1.length, 0);
  assert.equal(pushes.a3.length, 0);

  // 5. Clearing target_agent opens the tab back up to all three agents.
  await post(d.base, '/tabs/t_only2', { url: 'http://localhost:3000/', control: true, target_agent: null }, ext(shop));
  assert.deepEqual((await a1.call('tabs.list', {})).tabs.map((x) => x.id), ['t_only2']);
  assert.deepEqual((await a3.call('tabs.list', {})).tabs.map((x) => x.id), ['t_only2']);

  // 6. Agent-side pairing: #3 calls tabs({ claim_tab, label }), pushing live `target` + labeled `agentDetails` to the tab.
  const pairRes = await a3.call('tabs.list', { claim_tab: 't_only2', label: 'Loom Mutator UI' });
  assert.equal(pairRes.claimed_tab, 't_only2');
  assert.equal(pairRes.your_agent, 'antigravity@shop#3');
  assert.equal(pairRes.label, 'Loom Mutator UI');
  const targetMsg = await until(() => h.got.find((m) => m.tab === 't_only2' && m.msg.type === 'target' && m.msg.target_agent === 'antigravity@shop#3'));
  assert.equal(targetMsg.msg.label, 'Loom Mutator UI');
  const detailsMsg = await until(() => h.got.find((m) => m.tab === 't_only2' && m.msg.type === 'agents' && m.msg.agentDetails?.[0]?.label === 'Loom Mutator UI'));
  assert.equal(detailsMsg.msg.agentDetails[0].agent, 'antigravity@shop#3');
  assert.equal(detailsMsg.msg.agentDetails[0].lastTab, 't_only2');
  // Now only #3 sees the tab; releasing it pushes target_agent: null.
  assert.deepEqual((await a1.call('tabs.list', {})).tabs, []);
  await a3.call('tabs.list', { release_tab: 't_only2' });
  await until(() => h.got.find((m) => m.tab === 't_only2' && m.msg.type === 'target' && m.msg.target_agent === null));
  assert.deepEqual((await a1.call('tabs.list', {})).tabs.map((x) => x.id), ['t_only2']);
});

test('daemon resolves live chat titles for connected agents and ignores silent reconnect pins.list', async (t) => {
  const summaries = {
    101: { conversationId: 'c1', title: 'Old Clojure Tests', lastUserInputAt: '2026-12-10T14:00:00.000Z' },
    202: { conversationId: 'c2', title: 'Browser Embedding Models', lastUserInputAt: '2026-12-12T23:05:00.000Z' },
  };
  const d = await daemon({ resolveSummary: ({ pid }) => summaries[pid] || null });
  t.after(() => d.close());
  const root = tmpDir('tt-titles');
  const a1 = await connectUnix(d.socket);
  const a2 = await connectUnix(d.socket);
  t.after(() => { a1.close(); a2.close(); });
  await a1.call('hello', { root, name: 'shop', agent: 'antigravity@shop', origins: ['http://localhost:3000'], pid: 101 });
  await a2.call('hello', { root, name: 'shop', agent: 'antigravity@shop', origins: ['http://localhost:3000'], pid: 202 });
  // Silent startup/reconnect pins.list must NOT mark either agent as active.
  await a1.call('pins.list', { status: 'pending', silent: true });
  await a2.call('pins.list', { status: 'pending', silent: true });

  const h = hub(d);
  t.after(() => h.req.destroy());
  await until(() => h.id());
  const shop = { [PAGE_HEADER]: 'http://localhost:3000' };
  await post(d.base, '/ext/watch', { hub: h.id(), tab: 't_tit1' }, ext(shop));
  const reg = await post(d.base, '/tabs/t_tit1', { url: 'http://localhost:3000/', control: true }, ext(shop));
  assert.equal(reg.status, 200);
  assert.equal(reg.body.agentDetails.length, 2);
  // Most recently chatted-in conversation (#2) ranks first, with its real title and null lastActiveAt.
  assert.equal(reg.body.agentDetails[0].agent, 'antigravity@shop#2');
  assert.equal(reg.body.agentDetails[0].title, 'Browser Embedding Models');
  assert.equal(reg.body.agentDetails[0].lastActiveAt, null);
  assert.equal(reg.body.agentDetails[1].agent, 'antigravity@shop');
  assert.equal(reg.body.agentDetails[1].title, 'Old Clojure Tests');
  assert.equal(reg.body.agentDetails[1].lastActiveAt, null);
});

test('HTTP: a /live stream that names another origin\'s tab gets none of its commands', async (t) => {
  const d = await daemon();
  t.after(() => d.close());
  const a = await connectUnix(d.socket);
  t.after(() => a.close());
  await a.call('hello', { root: tmpDir('tt-p2') });
  const got = { own: '', other: '' };
  const listen = (origin, k) => http.get({ host: '127.0.0.1', port: d.port, path: '/live?tab=t_victim1', headers: { origin } }, (res) => res.on('data', (c) => (got[k] += c)));
  const r1 = listen('http://localhost:3000', 'own');
  const r2 = listen('http://localhost:4000', 'other');
  t.after(() => { r1.destroy(); r2.destroy(); });
  await until(() => got.own && got.other);
  await post(d.base, '/tabs/t_victim1', { url: 'http://localhost:3000/', control: true }, { origin: 'http://localhost:3000' });
  const res = a.call('browser', { tab: 't_victim1', action: 'fill', args: { ref: 'e1', text: 'secret' } });
  const id = await until(() => /"type":"cmd","id":"(c_[a-z0-9]+)"/.exec(got.own)?.[1]);
  assert.doesNotMatch(got.other, /"type":"cmd"/);
  await post(d.base, `/cmd/${id}`, { ok: true, result: 'ok' }, { origin: 'http://localhost:3000' });
  await res;
});

// --------------------------------------------------------------- pure logic
test('logic: when broizer starts by itself', () => {
  const base = 'http://127.0.0.1:7717';
  const s = (o) => L.autoStart({ base, ...o });
  assert.deepEqual(s({ url: 'http://localhost:5173/', routed: true }), { start: true, why: 'routed' });
  assert.deepEqual(s({ url: 'http://localhost:5173/', routed: false }), { start: false, why: 'not-routed' }, 'a localhost page no project claims: only when asked');
  assert.deepEqual(s({ url: 'http://localhost:5173/', routed: null }), { start: false, why: 'not-routed' }, 'daemon down: nothing to route to');
  assert.deepEqual(s({ url: 'http://localhost:5173/', routed: true, pref: 'off' }), { start: false, why: 'off' });
  assert.deepEqual(s({ url: 'https://example.com/', pref: 'on' }), { start: true, why: 'always' });
  assert.deepEqual(s({ url: 'https://example.com/', pref: 'off', forced: true }), { start: true, why: 'forced' }, 'the toolbar button always works');
  assert.equal(s({ url: 'http://localhost:7717/', forced: true }).why, 'daemon-page');
  assert.equal(s({ url: 'http://127.0.0.1:7717/view#t=x', routed: true }).why, 'daemon-page');
  assert.equal(s({ url: 'chrome://extensions', forced: true }).why, 'not-web');
  assert.equal(s({ url: 'https://chromewebstore.google.com/detail/x', forced: true }).why, 'not-web');

  // Opening the popup auto-starts only on routed pages (never on unknown sites).
  assert.equal(L.popupAutoStart({ url: 'https://staging.shop.test/', base, routed: true, state: null }), true);
  assert.equal(L.popupAutoStart({ url: 'http://localhost:5173/', base, routed: true, state: 'running' }), false);
  assert.equal(L.popupAutoStart({ url: 'http://localhost:5173/', base, routed: true, state: 'foreign' }), false);
  assert.equal(L.popupAutoStart({ url: 'http://localhost:5173/', base, routed: false, state: null }), false);
  assert.equal(L.popupAutoStart({ url: 'https://example.com/', base, routed: false, state: null }), false);
  assert.equal(L.popupAutoStart({ url: 'http://127.0.0.1:7717/', base, routed: true, state: null }), false);
  assert.equal(L.popupAutoStart({ url: 'chrome://newtab', base, routed: true, state: null }), false);
});

test('logic: the site switch', () => {
  assert.equal(L.siteAuto({ routed: true }), true);
  assert.equal(L.siteAuto({ routed: true, pref: 'off' }), false);
  assert.equal(L.siteAuto({ routed: false, pref: 'on' }), true);
  assert.equal(L.nextPref({ on: false, routed: true }), 'off');
  assert.equal(L.nextPref({ on: true, routed: true }), undefined, 'back to automatic');
  assert.equal(L.nextPref({ on: true, routed: false }), 'on');
  assert.equal(L.nextPref({ on: false, routed: false }), undefined);
  assert.equal(L.originPattern('https://staging.shop.test/'), 'https://staging.shop.test/*');
  assert.equal(L.originPattern('http://localhost:5173/x'), 'http://localhost:5173/*');
});

test('logic: a content script reaches only the routes t.js uses', () => {
  for (const [m, p] of [['POST', '/events'], ['GET', '/pins'], ['POST', '/pins/p_abc123/reply'], ['POST', '/tabs/t_lx9a1b2c3'], ['POST', '/cmd/c_x1']]) assert.ok(L.pageRouteAllowed(m, p), p);
  for (const [m, p] of [['POST', '/ext/pair'], ['GET', '/ext/live'], ['POST', '/ext/watch'], ['POST', '/ext/launch'], ['POST', '/ext/setup-mcp'], ['POST', '/ticket'], ['GET', '/live'], ['POST', '/sessions/shop/stop'], ['GET', '/'], ['POST', '/pins/p_1/delete'], ['GET', '/events'], ['POST', '/events/../ext/pair']]) assert.ok(!L.pageRouteAllowed(m, p), p);
});

test('logic: badge counts open comments on this page', () => {
  const pins = [
    { id: 'a', status: 'pending', page_key: 'http://localhost:3000/' },
    { id: 'b', status: 'claimed', page_key: 'http://localhost:3000/' },
    { id: 'c', status: 'resolved', page_key: 'http://localhost:3000/' },
    { id: 'd', status: 'pending', page_key: 'http://localhost:3000/other' },
  ];
  assert.equal(L.openCount(pins, 'http://127.0.0.1:3000/?q=1#x'), 2);
  assert.deepEqual(L.badge({ count: 2 }), { text: '2', color: '#7c5cff', title: 'broizer: 2 open comments on this page' });
  assert.equal(L.badge({ count: 0, control: true }).text, '•');
  assert.equal(L.badge({ count: 120 }).text, '99+');
  assert.equal(L.badge({ count: 3, down: true }).text, '!');
});

test('logic: server-sent events from a fetch body', () => {
  const a = L.sseFrames('data: {"a":1}\n\n: ping\n\ndata: {"b"');
  assert.deepEqual(a.events, ['{"a":1}']);
  const b = L.sseFrames(a.rest + ':2}\r\n\r\n');
  assert.deepEqual(b.events, ['{"b":2}']);
  assert.equal(b.rest, '');
});

test('logic: keys and typing as CDP input events', () => {
  const enter = L.keyEvents('Enter');
  assert.deepEqual(enter.map((e) => [e.type, e.key, e.windowsVirtualKeyCode, e.text]), [['keyDown', 'Enter', 13, '\r'], ['keyUp', 'Enter', 13, undefined]]);
  const ca = L.keyEvents('Control+A');
  assert.deepEqual(ca.map((e) => [e.type, e.key, e.modifiers]), [['rawKeyDown', 'Control', 2], ['rawKeyDown', 'a', 2], ['keyUp', 'a', 2], ['keyUp', 'Control', 0]]);
  assert.equal(ca[1].text, undefined, 'a shortcut types nothing');
  const sa = L.keyEvents('Shift+a');
  assert.equal(sa[1].text, 'A');
  assert.equal(L.keyEvents('Esc')[0].key, 'Escape');
  assert.equal(L.keyEvents('ArrowDown')[0].windowsVirtualKeyCode, 40);
  assert.throws(() => L.keyEvents('Hyper'), /unknown key/);
  assert.throws(() => L.keyEvents('a+b'), /not a modifier/);
  assert.throws(() => L.keyEvents(''), /press needs a key/);
  const typed = L.typeEvents('Hi!\n');
  assert.deepEqual(typed.filter((e) => e.type === 'keyDown').map((e) => e.text), ['H', 'i', '!', '\r']);
  assert.equal(typed.find((e) => e.key === 'H').code, 'KeyH');
  assert.deepEqual(L.clickEvents(10, 20).map((e) => e.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
});

test('logic: typingDelays imitates a 90+ WPM human typist with variable cadence and a cap on long text', () => {
  assert.deepEqual(L.typingDelays(''), []);
  assert.deepEqual(L.typingDelays('a'), [0]);
  // Deterministic PRNG for reproducible rhythm checks.
  let seed = 42;
  const rng = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000);
  const sample = 'Hello world! Checking that fluent typing feels natural and lively.';
  const delays = L.typingDelays(sample, { rng });
  assert.equal(delays.length, sample.length);
  assert.equal(delays[0], 0);
  const totalMs = delays.reduce((a, b) => a + b, 0);
  const wpm = (sample.length / 5) / (totalMs / 60000);
  assert.ok(wpm >= 90 && wpm <= 150, `expected 90-150 WPM, got ${wpm.toFixed(1)} WPM (${totalMs} ms)`);
  assert.ok(new Set(delays.slice(1)).size > 10, 'intervals vary between letters');
  // Double letters are quicker than punctuation transitions (same constant rng).
  const flat = () => 0.5;
  assert.ok(L.typingDelays('ll', { rng: flat })[1] < L.typingDelays('a.', { rng: flat })[1]);
  // Long paragraphs stay capped within maxTotalMs so live commands never time out.
  const longText = 'word '.repeat(80);
  const longTotal = L.typingDelays(longText, { rng, maxTotalMs: 5000 }).reduce((a, b) => a + b, 0);
  assert.ok(longTotal <= 5100, `long text exceeded cap: ${longTotal} ms`);
});

test('logic: eval keeps the live-tab contract (expression or function, awaited, JSON)', async () => {
  const run = (code) => new Function('return ' + L.evalExpression(code))();
  assert.equal(await run('1 + 1'), '2');
  assert.equal(await run('() => ({ a: [1] })'), '{\n  "a": [\n    1\n  ]\n}');
  assert.equal(await run('async () => "x"'), '"x"');
  assert.equal(await run('Promise.resolve(3) // a trailing comment'), '3');
});
