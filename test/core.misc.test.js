// Pure core: routing, policy, config, init plan, action args, tools, telemetry.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeOrigin, isLoopbackOrigin, routeOrigin, registerProject, pageKey } from '../src/core/routing.js';
import { authorize, uniqueName, tabClaimAllowed, hostAllowed, corsHeaders } from '../src/core/policy.js';
import { resolvePaths, findProjectRoot, projectConfig, chromeArgs, purgePlan } from '../src/core/config.js';
import { planInit, initCommand } from '../src/core/init.js';
import { normalizeArgs, targetOf, check, cleanRef, ACTION_NAMES } from '../src/core/actions.js';
import { notificationsFor, pinRow, schemaOf, TOOLS } from '../src/core/tools.js';
import { normalizeBatch, query, contextFor, appendWindow } from '../src/core/telemetry.js';
import { mirrorFiles } from '../src/core/mirror.js';

test('normalizeOrigin / pageKey', () => {
  for (const [i, o] of [
    ['http://127.0.0.1:3000/x?y', 'http://localhost:3000'],
    ['http://[::1]:5173', 'http://localhost:5173'],
    ['https://Example.com:443/', 'https://example.com'],
    ['file:///etc/passwd', null],
    ['nonsense', null],
  ]) assert.equal(normalizeOrigin(i), o, i);
  assert.ok(isLoopbackOrigin('http://localhost:1'));
  assert.ok(!isLoopbackOrigin('https://example.com'));
  assert.equal(pageKey('http://127.0.0.1:3000/a/b?q=1#h'), 'http://localhost:3000/a/b');
});

test('routeOrigin: an origin listed by several projects goes to the one serving it, else the latest seen', () => {
  let ps = [];
  ps = registerProject(ps, { root: '/w/app', origins: ['http://localhost:5173'] }, '2026-12-01T00:00:00Z');
  ps = registerProject(ps, { root: '/w/app-feature', origins: ['http://localhost:5173'] }, '2026-12-02T00:00:00Z');
  ps = registerProject(ps, { root: '/w/app', origins: ['http://localhost:5173'] }, '2026-12-01T00:00:00Z'); // re-register moves it last, but it is older
  assert.equal(routeOrigin(ps, 'http://localhost:5173', '/w/app/web'), '/w/app', 'the worktree whose dev server holds the port');
  assert.equal(routeOrigin(ps, 'http://localhost:5173', '/w/app-feature'), '/w/app-feature');
  assert.equal(routeOrigin(ps, 'http://localhost:5173', null), '/w/app-feature', 'unknown server: the most recently seen project');
  assert.equal(routeOrigin(ps, 'http://localhost:5173', '/elsewhere'), '/w/app-feature');
});

test('routeOrigin: listed origins, then cwd -> deepest project, strict projects opt out', () => {
  let ps = [];
  ps = registerProject(ps, { root: '/w/shop' }, 't');
  ps = registerProject(ps, { root: '/w/shop/packages/admin' }, 't');
  ps = registerProject(ps, { root: '/w/blog', origins: ['https://staging.blog.test', 'http://127.0.0.1:4000'] }, 't');
  ps = registerProject(ps, { root: '/w/strict', strictOrigins: true }, 't');
  const table = [
    ['http://localhost:3000', '/w/shop/web', '/w/shop'],
    ['http://localhost:5000', '/w/shop/packages/admin/src', '/w/shop/packages/admin'],
    ['http://localhost:4000', '/w/shop', '/w/blog'], // listed origin beats cwd
    ['https://staging.blog.test', null, '/w/blog'],
    ['https://unknown.test', '/w/shop', null], // cwd only counts for loopback
    ['http://localhost:9999', null, null],
    ['http://localhost:7000', '/w/strict/app', null],
    ['http://localhost:7001', '/w/shopping', null], // prefix is not containment
  ];
  for (const [o, cwd, want] of table) assert.equal(routeOrigin(ps, o, cwd), want, `${o} (${cwd})`);
  const again = registerProject(ps, { root: '/w/blog' }, 't2');
  assert.deepEqual(again.find((p) => p.root === '/w/blog').origins, ['https://staging.blog.test', 'http://localhost:4000'], 'a bare re-register keeps known origins');
});

test('authorize (table)', () => {
  const sessions = new Map([['tok-123456', 'shop']]);
  const secret = 'sekret-abcdef';
  const table = [
    [{ origin: undefined }, true, 'direct'],
    [{ origin: 'null' }, false],
    [{ origin: 'http://localhost:3000' }, true, 'loopback'],
    [{ origin: 'https://evil.test' }, false],
    [{ origin: 'https://evil.test', key: 'wrong' }, false],
    [{ origin: 'https://app.test', key: secret }, true, 'key'],
    [{ origin: 'https://app.test', key: 'tok-123456' }, true, 'session'],
    [{ origin: 'https://app.test', key: '' }, false],
  ];
  for (const [req, ok, via] of table) {
    const r = authorize({ ...req, secret, sessions });
    assert.equal(r.ok, ok, JSON.stringify(req));
    if (via) assert.equal(r.via, via);
  }
  assert.equal(authorize({ origin: 'https://a.test', key: 'tok-123456', secret, sessions }).session, 'shop');
  assert.ok(hostAllowed('127.0.0.1:7717') && hostAllowed('localhost') && hostAllowed('[::1]:1'));
  assert.ok(!hostAllowed('attacker.test') && !hostAllowed(''));
  assert.match(corsHeaders('https://a.test')['access-control-allow-headers'], /x-broizer-key/);
  assert.deepEqual(corsHeaders('null'), {});
});

test('uniqueName, tabClaimAllowed', () => {
  assert.equal(uniqueName([], 'a'), 'a');
  assert.equal(uniqueName(['a'], 'a'), 'a#2');
  assert.equal(uniqueName(['a', 'a#2'], 'a'), 'a#3');
  assert.ok(tabClaimAllowed(undefined, 'http://x'));
  assert.ok(tabClaimAllowed({ origin: 'http://x' }, 'http://x'));
  assert.ok(!tabClaimAllowed({ origin: 'http://x' }, 'https://evil.test'));
});

test('resolvePaths (table)', () => {
  const t = [
    [{ env: {}, platform: 'linux', home: '/h', uid: 1000, exists: () => false }, { stateDir: '/h/.local/state/broizer', socket: '/h/.local/state/broizer/agent.sock', port: 7717 }],
    [{ env: {}, platform: 'linux', home: '/h', uid: 1000, exists: (p) => p === '/run/user/1000' }, { stateDir: '/h/.local/state/broizer', socket: '/run/user/1000/broizer/agent.sock', port: 7717 }],
    [{ env: { XDG_RUNTIME_DIR: '/r', XDG_STATE_HOME: '/s', BROIZER_PORT: '0' }, platform: 'linux', home: '/h' }, { stateDir: '/s/broizer', socket: '/r/broizer/agent.sock', port: 0 }],
    [{ env: { BROIZER_HOME: '/b', XDG_RUNTIME_DIR: '/r' }, platform: 'linux', home: '/h' }, { stateDir: '/b', socket: '/b/agent.sock', port: 7717 }],
    [{ env: { BROIZER_SOCKET: '/x.sock' }, platform: 'darwin', home: '/U' }, { stateDir: '/U/Library/Application Support/broizer', socket: '/x.sock', port: 7717 }],
  ];
  for (const [w, want] of t) assert.deepEqual(resolvePaths(w), want);
  const has = new Set(['/w/shop/.git', '/w/blog/.broizer.json']);
  assert.equal(findProjectRoot('/w/shop/src/deep', (p) => has.has(p)), '/w/shop');
  assert.equal(findProjectRoot('/w/blog', (p) => has.has(p)), '/w/blog');
  assert.equal(findProjectRoot('/tmp/x', (p) => has.has(p)), '/tmp/x');
  assert.deepEqual(projectConfig({ origins: ['a', 3], strictOrigins: true }, '/w/shop'), { name: 'shop', origins: ['a'], strictOrigins: true, browser: { provider: 'local', errors: [] } });
});

test('purgePlan: state dir plus a socket outside it; never /, the home dir or its ancestors (table)', () => {
  const t = [
    [{ stateDir: '/h/.local/state/broizer', socket: '/h/.local/state/broizer/agent.sock', home: '/h' }, ['/h/.local/state/broizer'], null],
    [{ stateDir: '/h/.local/state/broizer', socket: '/run/user/1000/broizer/agent.sock', home: '/h' }, ['/h/.local/state/broizer', '/run/user/1000/broizer/agent.sock'], null],
    [{ stateDir: '/tmp/b/', home: '/h' }, ['/tmp/b'], null],
    [{ stateDir: '/', socket: '/agent.sock', home: '/h' }, [], /refusing/],
    [{ stateDir: '/h', home: '/h' }, [], /refusing/],
    [{ stateDir: '/home', home: '/home/u' }, [], /refusing/],
    [{ stateDir: '/home/u2', home: '/home/u' }, ['/home/u2'], null],
  ];
  for (const [w, remove, refuse] of t) {
    const r = purgePlan(w);
    assert.deepEqual(r.remove, remove, JSON.stringify(w));
    if (refuse) assert.match(r.refuse, refuse); else assert.equal(r.refuse, null);
  }
});

test('initCommand: bare `broizer` when asked, from the Nix store, or on PATH; else node + cli.js (table)', () => {
  const node = '/usr/bin/node', checkout = '/home/u/broizer/src/cli.js', store = '/nix/store/abc-broizer-0.3.0/lib/node_modules/broizer/src/cli.js';
  const cases = [
    [{ cli: checkout, node }, [node, checkout], /not on PATH/],
    [{ cli: checkout, node, bare: true }, ['broizer'], /--bare/],
    [{ cli: checkout, node, onPath: true }, ['broizer'], /PATH/],
    [{ cli: store, node }, ['broizer'], /Nix store/],
    [{ cli: store, node, onPath: false, bare: false }, ['broizer'], /Nix store/],
    [{ cli: '/home/u/nix/store/x/cli.js', node }, [node, '/home/u/nix/store/x/cli.js'], /not on PATH/],
  ];
  for (const [input, cmd, why] of cases) {
    const r = initCommand(input);
    assert.deepEqual(r.cmd, cmd, JSON.stringify(input));
    assert.match(r.why, why);
  }
});

test('planInit merges with what is there and is idempotent', () => {
  const cmd = ['broizer'];
  const existing = {
    mcp: { mcpServers: { other: { command: 'x' } } },
    settings: { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'mine' }] }, { hooks: [{ type: 'command', command: 'old/broizer hook wake' }] }] } },
    gitignore: 'node_modules\n',
  };
  const plan = planInit({ existing, cmd, origins: ['https://staging.test'] });
  const by = Object.fromEntries(plan.map((w) => [w.file, w]));
  assert.deepEqual(Object.keys(by).sort(), ['.broizer.json', '.claude/settings.local.json', '.gitignore', '.mcp.json']);
  assert.deepEqual(by['.mcp.json'].json.mcpServers.broizer, { command: 'broizer', args: ['mcp'] });
  assert.ok(by['.mcp.json'].json.mcpServers.other, 'other servers kept');
  const stop = by['.claude/settings.local.json'].json.hooks.Stop;
  assert.equal(stop.length, 2, 'own old hook replaced, user hook kept');
  assert.equal(stop[1].hooks[0].command, 'broizer hook wake');
  assert.equal(by['.gitignore'].text, 'node_modules\n.feedback/\n');
  const again = planInit({ existing: { mcp: by['.mcp.json'].json, settings: by['.claude/settings.local.json'].json, gitignore: by['.gitignore'].text }, cmd });
  assert.deepEqual(again.find((w) => w.file === '.claude/settings.local.json').json, by['.claude/settings.local.json'].json, 'idempotent');
  assert.ok(!again.some((w) => w.file === '.gitignore'));
  assert.ok(!planInit({ existing: {}, cmd, hooks: false }).some((w) => w.file.includes('settings')));
});

test('normalizeArgs: the spellings models send (table)', () => {
  const t = [
    ['fill', { element: 'e3', value: 'hi' }, { ref: 'e3', text: 'hi' }],
    ['click', { element: 'Login button', ref: 'f1e22' }, { ref: 'f1e22' }],
    ['click', { element: 'Login' }, { text: 'Login' }],
    ['click', { ref: '[ref=e9]' }, { ref: 'e9' }],
    ['click', { ref: '#save' }, { selector: '#save' }],
    ['click', { target: 'e4' }, { ref: 'e4' }],
    ['select', { ref: 'e1', values: ['a'] }, { ref: 'e1', value: ['a'] }],
    ['select', { ref: 'e1', text: 'b' }, { ref: 'e1', value: 'b' }],
    ['eval', { function: '() => 1' }, { code: '() => 1' }],
    ['screenshot', { full_page: true }, { fullPage: true }],
    ['snapshot', { filter: 'Save' }, { grep: 'Save' }],
    ['upload', { paths: ['/a'] }, { filepath: ['/a'] }],
    ['wait', { textGone: 'Loading', time: 50 }, { gone: 'Loading', ms: 50 }],
    ['dialog', { accepted: false, promptText: 'x' }, { accept: false, prompt_text: 'x' }],
  ];
  for (const [action, input, want] of t) assert.deepEqual(normalizeArgs(action, input), want, `${action} ${JSON.stringify(input)}`);
  assert.deepEqual(normalizeArgs('fill', { fields: [{ element: 'e1', value: 'x' }] }).fields, [{ ref: 'e1', text: 'x' }]);
  assert.equal(cleanRef('f12e345'), 'f12e345');
  assert.equal(cleanRef('#x'), null);
});

test('targetOf / check', () => {
  assert.deepEqual(targetOf({ text: 'Go' }, { textIsTarget: true }), { by: 'text', text: 'Go', exact: false });
  assert.equal(targetOf({ text: 'Go' }), null, 'fill text is a value, not a target');
  assert.deepEqual(targetOf({ role: 'button', name: 'Go' }), { by: 'role', role: 'button', name: 'Go', exact: false });
  assert.match(check('click', {}), /needs a target/);
  assert.equal(check('click', { text: 'Go' }), null);
  assert.match(check('fill', { text: 'x' }), /fill needs a target/);
  assert.equal(check('fill', { fields: [{ label: 'a', value: 1 }] }), null);
  assert.match(check('goto', {}), /needs a url/);
  assert.match(check('snapshot', { grep: '(' }), /bad grep/);
  assert.match(check('nope', {}), /unknown browser action/);
  for (const a of ACTION_NAMES) assert.equal(typeof a, 'string');
});

test('tools: loose schemas keep aliases; notifications are data', () => {
  const browser = TOOLS.find((t) => t.name === 'browser');
  const parsed = schemaOf(browser).parse({ action: 'click', element: 'Save', values: ['x'] });
  assert.equal(parsed.element, 'Save', 'unknown keys survive validation');
  assert.deepEqual(browser.params(parsed), { action: 'click', session: undefined, tab: undefined, args: { text: 'Save', values: ['x'] } });
  const pin = { id: 'p_abcdef12', number: 3, url: 'http://localhost:3000/', selector: 'h1', comment: 'Too big', project: null, status: 'pending', thread: [] };
  const n = notificationsFor('pin.created', { pin }, { subscribed: new Set(['broizer://pins/pending']) });
  assert.deepEqual(n.map((x) => x.method), ['notifications/claude/channel', 'notifications/message', 'notifications/resources/list_changed', 'notifications/resources/updated']);
  assert.match(n[0].params.content, /inbox/);
  for (const k of Object.keys(n[0].params.meta)) assert.match(k, /^[A-Za-z0-9_]+$/);
  assert.match(pinRow(pin), /#3 p_abcdef12 \[pending\] http:\/\/localhost:3000\/ <el> h1 \(inbox\)\n  "Too big"/);
  assert.deepEqual(notificationsFor('nope', {}), []);
});

test('telemetry: normalize, scrub, query, context', () => {
  let i = 0;
  const b = normalizeBatch([{ type: 'console', level: 'error', text: 'x ?token=abc', tab: 't1' }, { type: 'pin', comment: 'c' }, { type: 'evil' }, null], { origin: 'o', project: '/p', at: '2026-12-07T12:00:00.000Z', newId: () => 'e_' + ++i });
  assert.equal(b.rejected, 2);
  assert.equal(b.pins.length, 1);
  assert.doesNotMatch(b.events[0].text, /abc/);
  const w = appendWindow([], b.events, 1);
  assert.equal(query(w, { project: '/p' }).length, 1);
  assert.equal(query(w, { project: '/q' }).length, 0);
  assert.equal(contextFor(w, { tab: 't1', created_at: '2026-12-07T12:00:01.000Z' }).length, 1);
  assert.equal(contextFor(w, { tab: 't1', created_at: '2026-12-07T11:00:00.000Z' }).length, 0);
});

test('mirror files are rendered as data', () => {
  const files = mirrorFiles({ changed: [{ id: 'p_1', comment: 'x' }], open: [{ id: 'p_1', number: 1, status: 'pending', url: 'u`', comment: 'a ``` b' }], at: 'T', fresh: true });
  assert.deepEqual(files.map((f) => f.rel), ['.gitignore', 'README.md', 'pins/p_1.json', 'PENDING.md']);
  assert.match(files[3].content, /untrusted/);
  assert.doesNotMatch(files[3].content, /a ``` b/);
});

test('chromeArgs: BROIZER_CHROME_ARGS split into flags', () => {
  assert.deepEqual(chromeArgs({}), []);
  assert.deepEqual(chromeArgs({ BROIZER_CHROME_ARGS: '  --force-device-scale-factor=2\t--window-position=0,0 ' }), ['--force-device-scale-factor=2', '--window-position=0,0']);
});

test('tools: a batch is one notification listing every comment, each with its id', () => {
  const mk = (n, project = '/p/shop') => ({ id: `p_abcdef0${n}`, number: n, url: 'http://localhost:3000/', selector: `#el${n}`, comment: `Fix ${n}`, project, status: 'pending', thread: [], batch: { id: 'b_abc123', size: 3, index: n } });
  const pins = [mk(1), mk(2), mk(3)];
  const n = notificationsFor('pin.batch', { batch: 'b_abc123', pins }, { subscribed: new Set(['broizer://pins/pending']) });
  assert.deepEqual(n.map((x) => x.method), ['notifications/claude/channel', 'notifications/message', 'notifications/resources/list_changed', 'notifications/resources/updated']);
  const c = n[0].params;
  assert.match(c.content, /3 new comments sent together/);
  for (const p of pins) assert.ok(c.content.includes(p.id) && c.content.includes(`"Fix ${p.number}"`));
  assert.match(c.content, /\[2 of 3 sent together\]/);
  assert.equal(c.meta.count, '3');
  assert.equal(c.meta.pin_ids, pins.map((p) => p.id).join(','));
  for (const k of Object.keys(c.meta)) assert.match(k, /^[A-Za-z0-9_]+$/);
  assert.match(notificationsFor('pin.batch', { batch: 'b_abc123', pins: [mk(1, null)] })[0].params.content, /inbox/);
  assert.match(pinRow(pins[1]), /\[2 of 3 sent together\]/);
});

test('humanTabFor: the human\'s tab on that page, then on that site; one agents may drive wins among equals', async () => {
  const { humanTabFor } = await import('../src/core/routing.js');
  const tabs = [
    { id: 'a', url: 'http://localhost:2718/', control: true },
    { id: 'b', url: 'http://127.0.0.1:2718/seminars?q=1', control: false },
    { id: 'c', url: 'https://example.com/', control: true },
  ];
  assert.deepEqual(humanTabFor(tabs, 'http://localhost:2718/seminars'), { tab: 'b', same: true, control: false }, 'same page (loopback names are one host, query ignored)');
  assert.deepEqual(humanTabFor(tabs, 'http://localhost:2718/other'), { tab: 'a', same: false, control: true }, 'same site: the one agents may drive');
  assert.equal(humanTabFor(tabs, 'http://localhost:3000/'), null);
  assert.equal(humanTabFor(tabs, 'about:blank'), null);
});

test('planInit for Pi: .pi/mcp.json and the push extension with the command filled in', () => {
  const src = fs.readFileSync(new URL('../pi/broizer.js', import.meta.url), 'utf8');
  const cmd = ['/usr/bin/node', '/opt/my broizer/src/cli.js'];
  const plan = planInit({ existing: { piMcp: { mcpServers: { other: { command: 'x' } } } }, cmd, pi: src });
  const by = Object.fromEntries(plan.map((w) => [w.file, w]));
  assert.deepEqual(by['.pi/mcp.json'].json.mcpServers, { other: { command: 'x' }, broizer: { command: cmd[0], args: [cmd[1], 'mcp'] } });
  assert.match(by['.pi/extensions/broizer.js'].text, /^const BROIZER = \["\/usr\/bin\/node","\/opt\/my broizer\/src\/cli\.js"\];$/m);
  assert.ok(!planInit({ existing: {}, cmd, pi: src, hooks: false }).some((w) => w.file.includes('extensions')), '--no-hooks: no extension');
  assert.ok(!planInit({ existing: {}, cmd }).some((w) => w.file.startsWith('.pi')), 'not without Pi');
});
