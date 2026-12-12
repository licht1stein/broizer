// Pure core: routing, policy, config, init plan, action args, tools, telemetry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOrigin, isLoopbackOrigin, routeOrigin, registerProject, pageKey, pickBrowserTarget, resolvePlaywrightSession } from '../src/core/routing.js';
import { authorize, uniqueName, tabClaimAllowed, hostAllowed, corsHeaders } from '../src/core/policy.js';
import { resolvePaths, findProjectRoot, projectConfig, chromeArgs, purgePlan } from '../src/core/config.js';
import { planInit, planGlobalAgentConfigs, planRemoveGlobalAgentConfigs, planRemoveProjectInit, upsertCodexToml, removeCodexToml, initCommand } from '../src/core/init.js';
import { normalizeArgs, targetOf, check, cleanRef, ACTION_NAMES } from '../src/core/actions.js';
import { notificationsFor, pushWakeMessage, pinRow, schemaOf, TOOLS } from '../src/core/tools.js';
import { normalizeBatch, query, contextFor, appendWindow } from '../src/core/telemetry.js';
import { mirrorFiles } from '../src/core/mirror.js';
import { cleanLabel, cleanSummary, extractSessionFromFds, parseClaudeSessionTitle, parseCodexSessionTitle, parsePiSessionTitle, parseAntigravityHistory, formatSessionTerminal, sortAgentDetails } from '../src/core/agents.js';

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

test('pickBrowserTarget: prefers drivable extension tab, refuses Playwright when extension tab has control off, allows explicit session', () => {
  const proj = '/w/shop';
  const extOff = { id: 't_ext1', project: proj, origin: 'http://localhost:3000', url: 'http://localhost:3000/', extension: true, control: false, seenAt: 10 };
  const extOn = { ...extOff, control: true, seenAt: 20 };
  const scriptOff = { id: 't_scr1', project: proj, origin: 'http://localhost:3000', url: 'http://localhost:3000/', extension: false, control: false, seenAt: 15 };
  const scriptOn = { ...scriptOff, control: true, seenAt: 25 };

  // Drivable extension tab is auto-selected when tab is omitted.
  assert.deepEqual(pickBrowserTarget({ action: 'snapshot', project: proj, openTabs: [scriptOn, extOn] }), { kind: 'tab', tab: 't_ext1', auto: true });
  assert.deepEqual(pickBrowserTarget({ action: 'goto', url: 'http://localhost:3000/cart', project: proj, openTabs: [extOn] }), { kind: 'tab', tab: 't_ext1', auto: true });
  // goto to a different origin does not hijack the project's app tab.
  assert.deepEqual(pickBrowserTarget({ action: 'goto', url: 'https://example.com/', project: proj, openTabs: [extOn] }), { kind: 'playwright' });

  // Extension tab open with control: false blocks silent Playwright spawning.
  const need = pickBrowserTarget({ action: 'snapshot', project: proj, openTabs: [extOff] });
  assert.equal(need.kind, 'need_control');
  assert.equal(need.tab.id, 't_ext1');

  // Script-tag tab with control: false still allows Playwright (unchanged legacy behavior).
  assert.deepEqual(pickBrowserTarget({ action: 'goto', url: 'http://localhost:3000/', project: proj, openTabs: [scriptOff] }), { kind: 'playwright' });

  // Explicit session / provider / headless / existing Playwright session bypasses auto-tab selection.
  assert.deepEqual(pickBrowserTarget({ action: 'snapshot', session: 'playwright', project: proj, openTabs: [extOff] }), { kind: 'playwright' });
  assert.deepEqual(pickBrowserTarget({ action: 'snapshot', headless: true, project: proj, openTabs: [extOff] }), { kind: 'playwright' });
  assert.deepEqual(pickBrowserTarget({ action: 'snapshot', project: proj, openTabs: [extOff], hasSession: true }), { kind: 'playwright' });
  assert.deepEqual(pickBrowserTarget({ action: 'snapshot', tab: 't_ext1', project: proj, openTabs: [extOff] }), { kind: 'tab', tab: 't_ext1' });

  // Per-tab targetAgent: only the selected agent auto-drives or sees need_control; other agents ignore that tab.
  const pinnedOn = { ...extOn, id: 't_pin1', targetAgent: 'antigravity@shop#2' };
  const pinnedOff = { ...extOff, id: 't_pin2', targetAgent: 'antigravity@shop#2' };
  assert.deepEqual(pickBrowserTarget({ action: 'snapshot', project: proj, agent: 'antigravity@shop#2', openTabs: [pinnedOn] }), { kind: 'tab', tab: 't_pin1', auto: true });
  assert.deepEqual(pickBrowserTarget({ action: 'snapshot', project: proj, agent: 'antigravity@shop', openTabs: [pinnedOn] }), { kind: 'playwright' });
  assert.equal(pickBrowserTarget({ action: 'snapshot', project: proj, agent: 'antigravity@shop#2', openTabs: [pinnedOff] }).kind, 'need_control');
  assert.deepEqual(pickBrowserTarget({ action: 'snapshot', project: proj, agent: 'antigravity@shop', openTabs: [pinnedOff] }), { kind: 'playwright' });
});

test('resolvePlaywrightSession: isolates Playwright sessions per agent connection so extension and Playwright never confuse each other', () => {
  const live = new Set(['a_1', 'a_2']);
  const sessions = [{ name: 'shop', ownerId: 'a_1' }];

  // Agent 1 (owner of Playwright "shop") stays bound to "shop".
  assert.deepEqual(resolvePlaywrightSession({ defaultName: 'shop', ownerId: 'a_1', sessions, liveAgentIds: live }), { name: 'shop', hasOwnSession: true });

  // Agent 2 in the same project does NOT get hijacked into Agent 1's Playwright session:
  // hasOwnSession is false (so pickBrowserTarget prefers the extension tab) and its fallback name is isolated ("shop-2").
  assert.deepEqual(resolvePlaywrightSession({ defaultName: 'shop', ownerId: 'a_2', sessions, liveAgentIds: live }), { name: 'shop-2', hasOwnSession: false });

  // If Agent 1 disconnected (orphaned session), Agent 2 still sees hasOwnSession: false
  // so it prefers the human's extension tab rather than silently jumping into an old Playwright window.
  assert.deepEqual(resolvePlaywrightSession({ defaultName: 'shop', ownerId: 'a_2', sessions, liveAgentIds: new Set(['a_2']) }), { name: 'shop', hasOwnSession: false });

  // Explicit session always targets that exact session.
  assert.deepEqual(resolvePlaywrightSession({ explicit: 'shop', defaultName: 'shop', ownerId: 'a_2', sessions, liveAgentIds: live }), { name: 'shop', hasOwnSession: true });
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

test('upsertCodexToml: appends, updates in place, preserves other sections/keys, and is idempotent', () => {
  const fresh = upsertCodexToml(null, ['broizer']);
  assert.equal(fresh, '[mcp_servers.broizer]\ncommand = "broizer"\nargs = ["mcp"]\ndefault_tools_approval_mode = "approve"\n');

  const existing = '# comment\nmodel = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other"\n';
  const appended = upsertCodexToml(existing, ['/usr/bin/node', '/r/cli.js']);
  assert.match(appended, /# comment\nmodel = "gpt-5"\n\n\[mcp_servers\.other\]\ncommand = "other"\n\n\[mcp_servers\.broizer\]\ncommand = "\/usr\/bin\/node"\nargs = \["\/r\/cli\.js","mcp"\]\ndefault_tools_approval_mode = "approve"\n/);

  const withCustom = '[mcp_servers.broizer]\ncommand = "old"\nargs = ["old"]\nstartup_timeout_sec = 30\n\n[mcp_servers.broizer.env]\nFOO = "bar"\n';
  const updated = upsertCodexToml(withCustom, ['broizer']);
  assert.equal(updated, '[mcp_servers.broizer]\ncommand = "broizer"\nargs = ["mcp"]\ndefault_tools_approval_mode = "approve"\nstartup_timeout_sec = 30\n\n[mcp_servers.broizer.env]\nFOO = "bar"\n');
  assert.equal(upsertCodexToml(updated, ['broizer']), updated, 'idempotent');
});

test('planGlobalAgentConfigs: plans all 5 named agents (MCP + live wake), preserves existing keys, handles empty and invalid JSON safely', () => {
  const installed = [
    { id: 'claude', label: 'Claude Code' },
    { id: 'codex', label: 'Codex' },
    { id: 'opencode', label: 'opencode' },
    { id: 'pi', label: 'pi' },
    { id: 'antigravity', label: 'Antigravity' },
  ];
  const files = {
    '/h/.claude.json': JSON.stringify({ numStartups: 5, mcpServers: { keep: { command: 'k' } } }),
    '/h/.claude/settings.json': JSON.stringify({ theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }),
    '/h/.codex/config.toml': 'model = "o3"\n',
    '/xdg/opencode/opencode.json': JSON.stringify({ theme: 'dark', mcp: {} }),
    '/h/.gemini/config/mcp_config.json': '', // 0-byte file (as Antigravity creates by default)
    '/h/.gemini/config/hooks.json': JSON.stringify({ other: { PreInvocation: [{ type: 'command', command: 'echo hi' }] } }),
  };
  const plan = planGlobalAgentConfigs({ installed, home: '/h', env: { XDG_CONFIG_HOME: '/xdg' }, cmd: ['broizer'], readFile: (f) => (f in files ? files[f] : null) });
  const byFile = Object.fromEntries(plan.map((p) => [p.file, p]));
  assert.deepEqual(Object.keys(byFile).sort(), [
    '/h/.claude.json',
    '/h/.claude/settings.json',
    '/h/.codex/config.toml',
    '/h/.gemini/config/hooks.json',
    '/h/.gemini/config/mcp_config.json',
    '/h/.pi/agent/extensions/broizer-wake.js',
    '/h/.pi/agent/mcp.json',
    '/xdg/opencode/opencode.json',
  ]);
  assert.deepEqual(byFile['/h/.claude.json'].json.mcpServers.broizer, { type: 'stdio', command: 'broizer', args: ['mcp'] });
  assert.equal(byFile['/h/.claude.json'].json.numStartups, 5);
  assert.ok(byFile['/h/.claude.json'].json.mcpServers.keep);
  assert.equal(byFile['/h/.claude/settings.json'].kind, 'wake');
  assert.equal(byFile['/h/.claude/settings.json'].json.theme, 'dark');
  assert.equal(byFile['/h/.claude/settings.json'].json.hooks.Stop.length, 2);
  assert.equal(byFile['/h/.claude/settings.json'].json.hooks.Stop[1].hooks[0].asyncRewake, true);
  assert.match(byFile['/h/.codex/config.toml'].text, /model = "o3"[\s\S]*\[mcp_servers\.broizer\]/);
  assert.deepEqual(byFile['/xdg/opencode/opencode.json'].json.mcp.servers.broizer, { type: 'local', command: ['broizer', 'mcp'] });
  assert.equal(byFile['/xdg/opencode/opencode.json'].json.theme, 'dark');
  assert.deepEqual(byFile['/h/.pi/agent/mcp.json'].json.mcpServers.broizer, { command: 'broizer', args: ['mcp'] });
  assert.equal(byFile['/h/.pi/agent/extensions/broizer-wake.js'].kind, 'wake');
  assert.match(byFile['/h/.pi/agent/extensions/broizer-wake.js'].text, /pi\.sendUserMessage/);
  assert.deepEqual(byFile['/h/.gemini/config/mcp_config.json'].json.mcpServers.broizer, { command: 'broizer', args: ['mcp'] });
  assert.equal(byFile['/h/.gemini/config/hooks.json'].kind, 'wake');
  assert.ok(byFile['/h/.gemini/config/hooks.json'].json.other, 'other Antigravity hooks preserved');
  assert.equal(byFile['/h/.gemini/config/hooks.json'].json.broizer.PreInvocation[0].command, 'broizer hook agy');

  // Second run reports changed: false for every entry.
  const written = Object.fromEntries(plan.map((p) => [p.file, p.text]));
  const second = planGlobalAgentConfigs({ installed, home: '/h', env: { XDG_CONFIG_HOME: '/xdg' }, cmd: ['broizer'], readFile: (f) => written[f] ?? null });
  assert.ok(second.every((p) => !p.changed && !p.skipped));

  // Unparseable existing JSON is skipped rather than clobbered.
  const bad = planGlobalAgentConfigs({ installed: [{ id: 'opencode', label: 'opencode' }], home: '/h', env: { XDG_CONFIG_HOME: '/xdg' }, cmd: ['broizer'], readFile: () => '{ // comment' });
  assert.equal(bad[0].skipped, true);
  assert.match(bad[0].reason, /valid JSON/);
});

test('removeCodexToml + planRemoveGlobalAgentConfigs + planRemoveProjectInit: clean round-trip preserving other config', () => {
  const baseToml = 'model = "o3"\n\n[mcp_servers.other]\ncommand = "other"\n';
  const withBroizer = upsertCodexToml(baseToml, ['broizer']);
  assert.deepEqual(removeCodexToml(withBroizer), { text: baseToml, changed: true });
  assert.deepEqual(removeCodexToml(baseToml), { text: baseToml, changed: false });
  const withSub = '[mcp_servers.broizer]\ncommand = "broizer"\n\n[mcp_servers.broizer.env]\nA = "1"\n\n[mcp_servers.keep]\ncommand = "k"\n';
  assert.deepEqual(removeCodexToml(withSub), { text: '[mcp_servers.keep]\ncommand = "k"\n', changed: true });

  const files = {
    '/h/.claude.json': JSON.stringify({ numStartups: 5, mcpServers: { keep: { command: 'k' }, broizer: { type: 'stdio', command: 'broizer', args: ['mcp'] } } }),
    '/h/.claude/settings.json': JSON.stringify({ theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }, { hooks: [{ type: 'command', command: 'broizer hook wake' }] }] } }),
    '/h/.codex/config.toml': withBroizer,
    '/xdg/opencode/opencode.json': JSON.stringify({ theme: 'dark', mcp: { servers: { keep: { type: 'local', command: ['k'] }, broizer: { type: 'local', command: ['broizer', 'mcp'] } } } }),
    '/h/.pi/agent/mcp.json': JSON.stringify({ mcpServers: { broizer: { command: 'broizer', args: ['mcp'] } } }),
    '/h/.pi/agent/extensions/broizer-wake.js': '// Managed by broizer\n',
    '/h/.gemini/config/mcp_config.json': JSON.stringify({ mcpServers: { broizer: { command: 'broizer', args: ['mcp'] } } }),
    '/h/.gemini/config/hooks.json': JSON.stringify({ other: { PreInvocation: [] }, broizer: { PreInvocation: [{ type: 'command', command: 'broizer hook agy' }] } }),
  };
  const removed = planRemoveGlobalAgentConfigs({ home: '/h', env: { XDG_CONFIG_HOME: '/xdg' }, readFile: (f) => files[f] ?? null });
  const byFile = Object.fromEntries(removed.map((r) => [r.file, r]));
  assert.ok(Object.values(byFile).every((r) => r.changed));
  assert.deepEqual(byFile['/h/.claude.json'].json, { numStartups: 5, mcpServers: { keep: { command: 'k' } } });
  assert.deepEqual(byFile['/h/.claude/settings.json'].json, { theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } });
  assert.equal(byFile['/h/.codex/config.toml'].text, baseToml);
  assert.deepEqual(byFile['/xdg/opencode/opencode.json'].json, { theme: 'dark', mcp: { servers: { keep: { type: 'local', command: ['k'] } } } });
  assert.deepEqual(byFile['/h/.pi/agent/mcp.json'].json, { mcpServers: {} });
  assert.equal(byFile['/h/.pi/agent/extensions/broizer-wake.js'].remove, true);
  assert.deepEqual(byFile['/h/.gemini/config/mcp_config.json'].json, { mcpServers: {} });
  assert.deepEqual(byFile['/h/.gemini/config/hooks.json'].json, { other: { PreInvocation: [] } });

  // Project-local cleanup: removes empty files created solely for broizer, keeps user entries in shared files.
  const onlyOurs = planRemoveProjectInit({
    existing: {
      mcp: { mcpServers: { broizer: { command: 'broizer', args: ['mcp'] } } },
      settings: { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'broizer hook wake' }] }] } },
    },
  });
  assert.deepEqual(onlyOurs, [{ file: '.mcp.json', remove: true }, { file: '.claude/settings.local.json', remove: true }]);

  const shared = planRemoveProjectInit({
    existing: {
      mcp: { mcpServers: { keep: { command: 'k' }, broizer: { command: 'broizer', args: ['mcp'] } } },
      settings: { model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }, { hooks: [{ type: 'command', command: 'broizer hook wake' }] }] } },
    },
  });
  assert.deepEqual(shared[0].json, { mcpServers: { keep: { command: 'k' } } });
  assert.deepEqual(shared[1].json, { model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } });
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

test('pushWakeMessage: formats wake messages for new pins, batches, and human replies/reopens; ignores resolve/other', () => {
  const pin = {
    id: 'p_1', number: 4, url: 'http://localhost:3000/', selector: 'h1', comment: 'Fix title', status: 'claimed', claimed_by: 'opencode@shop',
    thread: [
      { from: 'human', message: 'Fix title' },
      { from: 'agent', message: 'Which color?' },
      { from: 'human', message: 'Use blue instead' },
    ],
  };
  assert.match(pushWakeMessage('pin.created', { pin }), /#4 p_1.*"Fix title"/);
  assert.match(pushWakeMessage('pin.batch', { pins: [pin, { ...pin, id: 'p_2', number: 5, comment: 'Fix nav' }] }), /#4 p_1[\s\S]*#5 p_2/);
  assert.match(pushWakeMessage('pin.updated', { pin, event: 'reply' }), /reply on #4 p_1.*Use blue instead.*Which color\?/i);
  assert.match(pushWakeMessage('pin.updated', { pin, event: 'reopen' }), /reply on #4 p_1.*reopened the comment/i);
  assert.equal(pushWakeMessage('pin.updated', { pin, event: 'resolve' }), null);
  assert.equal(pushWakeMessage('page.errors', { events: [] }), null);
});

test('cleanLabel, formatSessionTerminal, sortAgentDetails: session identity & ranking', () => {
  assert.equal(cleanLabel('  Loom   Mutator  UI  '), 'Loom Mutator UI');
  assert.equal(cleanLabel('   '), null);
  assert.equal(formatSessionTerminal({ env: { TERM_PROGRAM: 'ghostty', HC_TERMINAL_ID: 't29' } }), 'ghostty t29');
  assert.equal(formatSessionTerminal({ env: { TMUX_PANE: '%55' }, tmux: 'dev:web' }), 'tmux dev:web');
  assert.equal(formatSessionTerminal({ env: { TERM_PROGRAM: 'iTerm.app' }, tty: '/dev/ttys004' }), 'iterm ttys004');
  assert.equal(formatSessionTerminal({ env: { ZELLIJ_SESSION_NAME: 'work' } }), 'zellij work');

  const sorted = sortAgentDetails([
    { agent: 'a#1', since: '2026-12-10T10:00:00Z', lastActiveAt: null, lastUserInputAt: '2026-12-10T10:05:00Z', lastTab: null },
    { agent: 'a#2', since: '2026-12-12T10:00:00Z', lastActiveAt: null, lastUserInputAt: '2026-12-12T23:00:00Z', lastTab: null },
    { agent: 'a#3', since: '2026-12-11T10:00:00Z', lastActiveAt: '2026-12-12T22:00:00Z', lastUserInputAt: null, lastTab: 't_other' },
    { agent: 'a#4', since: '2026-12-10T09:00:00Z', lastActiveAt: '2026-12-12T21:00:00Z', lastUserInputAt: null, lastTab: 't_here' },
  ], { tabId: 't_here' });
  assert.deepEqual(sorted.map((x) => x.agent), ['a#4', 'a#2', 'a#3', 'a#1']);
});

test('session title parsers: Antigravity, Claude Code, Codex, and pi', () => {
  assert.equal(cleanSummary('  # "Fix the header"  '), 'Fix the header');
  assert.deepEqual(extractSessionFromFds(['/dev/pts/1', '/home/u/.gemini/antigravity-cli/presence/b1afbbd5-502e-4cb0-8488-bf87d559643a.lock']), { kind: 'antigravity', id: 'b1afbbd5-502e-4cb0-8488-bf87d559643a' });
  assert.deepEqual(extractSessionFromFds(['/home/u/.claude/projects/-home-u-app/9d7e4793-cee9-4e13-a001-ad5d05386763.jsonl']), { kind: 'claude', id: '9d7e4793-cee9-4e13-a001-ad5d05386763', file: '/home/u/.claude/projects/-home-u-app/9d7e4793-cee9-4e13-a001-ad5d05386763.jsonl' });
  assert.deepEqual(extractSessionFromFds(['/home/u/.codex/sessions/2026/12/05/rollout-abc.jsonl']).kind, 'codex');
  assert.deepEqual(extractSessionFromFds(['/home/u/.pi/agent/sessions/--app--/2026_abc.jsonl']).kind, 'pi');

  const claudeLog = [
    JSON.stringify({ type: 'user', timestamp: '2026-12-12T20:00:00Z', message: { content: 'Fix login redirect bug' } }),
    JSON.stringify({ type: 'custom-title', customTitle: 'Login Redirect Fix' }),
  ].join('\n');
  assert.deepEqual(parseClaudeSessionTitle(claudeLog), { title: 'Login Redirect Fix', lastUserInputAt: '2026-12-12T20:00:00Z' });

  const codexLog = [
    JSON.stringify({ type: 'response_item', timestamp: '2026-12-12T19:00:00Z', payload: { role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions' }] } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-12T19:01:00Z', payload: { type: 'user_message', message: 'Refactor checkout totals' } }),
  ].join('\n');
  assert.deepEqual(parseCodexSessionTitle(codexLog), { title: 'Refactor checkout totals', lastUserInputAt: '2026-12-12T19:01:00Z' });

  const piLog = [
    JSON.stringify({ type: 'message', timestamp: '2026-12-12T18:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'Polish dark mode contrast' }] } }),
  ].join('\n');
  assert.deepEqual(parsePiSessionTitle(piLog), { title: 'Polish dark mode contrast', lastUserInputAt: '2026-12-12T18:00:00Z' });

  const agyHist = [
    JSON.stringify({ display: 'Build rolling design deck', timestamp: 1797110000000, conversationId: 'b1afbbd5-502e-4cb0-8488-bf87d559643a' }),
    JSON.stringify({ display: 'add transducers too', timestamp: 1797116745333, conversationId: 'b1afbbd5-502e-4cb0-8488-bf87d559643a' }),
  ].join('\n');
  assert.deepEqual(parseAntigravityHistory(agyHist, 'b1afbbd5-502e-4cb0-8488-bf87d559643a'), {
    title: 'Build rolling design deck',
    preview: 'add transducers too',
    lastUserInputAt: new Date(1797116745333).toISOString(),
  });
});
