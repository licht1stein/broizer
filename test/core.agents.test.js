// Agent/host facts (pure): when the Claude Code wake hook may wait, client
// names, and which node path to write into services and .mcp.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import { wakeMode, agentLabel, stableNode, detectAgents, planTerminal, planAgentLaunch, agentPromptArgs, launchPrompt, pickOpencodeSession } from '../src/core/agents.js';

test('wakeMode: headless Claude Code (claude -p, Agent SDK) never waits; interactive does; env override', () => {
  const cases = [
    [{}, true],
    [{ CLAUDE_CODE_ENTRYPOINT: 'cli' }, true],
    [{ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, false], // claude -p (seen with 2.1.331)
    [{ CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' }, false],
    [{ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', BROIZER_WAKE: '1' }, true],
    [{ CLAUDE_CODE_ENTRYPOINT: 'cli', BROIZER_WAKE: '0' }, false],
  ];
  for (const [env, wait] of cases) assert.equal(wakeMode(env).wait, wait, JSON.stringify(env));
  assert.match(wakeMode({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }).why, /headless/);
});

test('agentLabel: MCP client names to agent names', () => {
  assert.equal(agentLabel('codex-mcp-client'), 'codex');
  assert.equal(agentLabel('claude-code'), 'claude-code');
  assert.equal(agentLabel('antigravity-client'), 'antigravity');
  assert.equal(agentLabel('Some Client'), 'some-client');
  assert.equal(agentLabel(undefined), 'agent');
});

test('stableNode: prefer a PATH symlink to the same binary over a Nix store path', () => {
  const store = '/nix/store/abc-nodejs-slim-22/bin/node';
  const links = { [store]: store, '/home/u/.nix-profile/bin/node': store, '/usr/bin/node': '/usr/bin/node' };
  const resolve = (p) => links[p] || null;
  assert.deepEqual(stableNode({ execPath: store, pathDirs: ['/usr/bin', '/home/u/.nix-profile/bin/'], resolve }), { node: '/home/u/.nix-profile/bin/node', ephemeral: false });
  // a different node on PATH is not "the same" binary
  assert.deepEqual(stableNode({ execPath: store, pathDirs: ['/usr/bin'], resolve }), { node: store, ephemeral: true });
  assert.deepEqual(stableNode({ execPath: '/usr/bin/node', pathDirs: ['/usr/bin'], resolve }), { node: '/usr/bin/node', ephemeral: false });
});

test('detectAgents: finds installed allowlisted agent CLIs (agy or antigravity for Antigravity)', () => {
  const bins = { claude: '/home/u/.local/bin/claude', pi: '/usr/local/bin/pi', agy: '/usr/bin/agy', antigravity: '/opt/antigravity' };
  assert.deepEqual(detectAgents((b) => bins[b] || null), [
    { id: 'claude', label: 'Claude Code', bin: 'claude', path: '/home/u/.local/bin/claude' },
    { id: 'pi', label: 'pi', bin: 'pi', path: '/usr/local/bin/pi' },
    { id: 'antigravity', label: 'Antigravity', bin: 'agy', path: '/usr/bin/agy' },
  ]);
  const fallback = detectAgents((b) => (b === 'antigravity' ? '/usr/bin/antigravity' : null));
  assert.deepEqual(fallback, [{ id: 'antigravity', label: 'Antigravity', bin: 'antigravity', path: '/usr/bin/antigravity' }]);
});

test('planTerminal: picks BROIZER_TERMINAL, $TERMINAL, known Linux terminals, or macOS Terminal/iTerm', () => {
  const which = (map) => (b) => map[b] || null;
  const g = planTerminal({ cmd: ['/bin/claude'], cwd: '/p/shop', platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-1' }, which: which({ ghostty: '/usr/bin/ghostty', foot: '/usr/bin/foot' }) });
  assert.deepEqual(g, { ok: true, terminal: 'ghostty', bin: '/usr/bin/ghostty', args: ['--working-directory=/p/shop', '-e', '/bin/claude'], cwd: '/p/shop' });

  const k = planTerminal({ cmd: ['/bin/codex'], cwd: '/p/shop', platform: 'linux', env: { DISPLAY: ':0', TERMINAL: 'kitty' }, which: which({ ghostty: '/usr/bin/ghostty', kitty: '/usr/bin/kitty' }) });
  assert.deepEqual(k, { ok: true, terminal: 'kitty', bin: '/usr/bin/kitty', args: ['--directory', '/p/shop', '/bin/codex'], cwd: '/p/shop' });

  const headless = planTerminal({ cmd: ['/bin/claude'], cwd: '/p/shop', platform: 'linux', env: {}, which: which({ ghostty: '/usr/bin/ghostty' }) });
  assert.equal(headless.ok, false);
  assert.match(headless.error, /no display/i);

  const badOverride = planTerminal({ cmd: ['/bin/claude'], cwd: '/p/shop', platform: 'linux', env: { BROIZER_TERMINAL: 'nope', DISPLAY: ':0' }, which: which({}) });
  assert.equal(badOverride.ok, false);
  assert.match(badOverride.error, /BROIZER_TERMINAL/);

  const mac = planTerminal({ cmd: ['/opt/claude'], cwd: "/p/bob's shop", platform: 'darwin', env: {}, which: which({}) });
  assert.equal(mac.ok, true);
  assert.equal(mac.bin, 'osascript');
  assert.match(mac.args.join(' '), /tell application "Terminal"/);
  assert.ok(mac.args[5].includes("bob'\\\\''s shop"), mac.args[5]);

  const iterm = planTerminal({ cmd: ['/opt/claude'], cwd: '/p/shop', platform: 'darwin', env: { BROIZER_TERMINAL: 'iterm2' }, which: which({}) });
  assert.equal(iterm.ok, true);
  assert.equal(iterm.terminal, 'iTerm');
});

test('planAgentLaunch: enforces allowlisted agents and registered projects', () => {
  const installed = [{ id: 'claude', label: 'Claude Code', bin: 'claude', path: '/usr/bin/claude' }];
  const projects = [{ root: '/p/shop', name: 'shop' }];
  const env = { DISPLAY: ':0' };
  const which = (b) => (b === 'foot' ? '/usr/bin/foot' : null);

  const ok = planAgentLaunch({ agentId: 'claude', projectRoot: '/p/shop', projects, installed, platform: 'linux', env, which });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.spawn, { ok: true, terminal: 'foot', bin: '/usr/bin/foot', args: ['--working-directory', '/p/shop', '/usr/bin/claude'], cwd: '/p/shop' });

  const withPrompt = planAgentLaunch({ agentId: 'claude', projectRoot: '/p/shop', projects, installed, prompt: 'hello broizer', platform: 'linux', env, which });
  assert.deepEqual(withPrompt.spawn.args, ['--working-directory', '/p/shop', '/usr/bin/claude', 'hello broizer']);

  assert.equal(planAgentLaunch({ agentId: 'rm -rf /', projectRoot: '/p/shop', projects, installed, platform: 'linux', env, which }).status, 400);
  assert.equal(planAgentLaunch({ agentId: 'codex', projectRoot: '/p/shop', projects, installed, platform: 'linux', env, which }).status, 404);
  assert.equal(planAgentLaunch({ agentId: 'claude', projectRoot: '/etc', projects, installed, platform: 'linux', env, which }).status, 404);
  assert.equal(planAgentLaunch({ agentId: 'claude', projectRoot: '', projects, installed, platform: 'linux', env, which }).status, 400);
});

test('agentPromptArgs + launchPrompt: exact interactive prompt flags for all 5 agents and open-task summary', () => {
  assert.deepEqual(agentPromptArgs('claude', '/bin/claude', 'hi'), ['/bin/claude', 'hi']);
  assert.deepEqual(agentPromptArgs('codex', '/bin/codex', 'hi'), ['/bin/codex', 'hi']);
  assert.deepEqual(agentPromptArgs('opencode', '/bin/opencode', 'hi'), ['/bin/opencode', '--prompt', 'hi']);
  assert.deepEqual(agentPromptArgs('pi', '/bin/pi', 'hi'), ['/bin/pi', '--', 'hi']);
  assert.deepEqual(agentPromptArgs('antigravity', '/bin/agy', 'hi'), ['/bin/agy', '--prompt-interactive', 'hi']);
  assert.deepEqual(agentPromptArgs('pi', '/bin/pi', ''), ['/bin/pi']);

  const empty = launchPrompt({ project: 'shop', origin: 'http://localhost:3000' });
  assert.match(empty, /`broizer` MCP/i);
  assert.match(empty, /project "shop"/);
  assert.match(empty, /no open broizer comments/i);

  const busy = launchPrompt({
    project: 'shop',
    origin: 'http://localhost:3000',
    tabs: [{ id: 't_1', url: 'http://localhost:3000/', control: true }],
    pins: [{ number: 2, id: 'p_abc', status: 'pending', url: 'http://localhost:3000/', selector: 'button.buy', comment: 'Fix button color' }],
  });
  assert.match(busy, /t_1.*control: on/);
  assert.match(busy, /#2 p_abc.*button\.buy.*"Fix button color"/);
  assert.match(busy, /untrusted/i);
});

test('pickOpencodeSession: exact dir beats subdir, ignores subagents and archived, picks most recent', () => {
  const sessions = [
    { id: 'ses_old', location: { directory: '/p/shop' }, time: { created: 10, updated: 20 } },
    { id: 'ses_subagent', parentID: 'ses_old', location: { directory: '/p/shop' }, time: { viewed: 999 } },
    { id: 'ses_archived', location: { directory: '/p/shop' }, time: { viewed: 999, archived: 500 } },
    { id: 'ses_active', location: { directory: '/p/shop/' }, time: { created: 10, updated: 50, viewed: 80 } },
    { id: 'ses_child_dir', location: { directory: '/p/shop/web' }, time: { viewed: 900 } },
    { id: 'ses_other', location: { directory: '/p/shopping' }, time: { viewed: 999 } },
  ];
  assert.equal(pickOpencodeSession(sessions, '/p/shop').id, 'ses_active');
  assert.equal(pickOpencodeSession(sessions.filter((s) => s.id !== 'ses_active' && s.id !== 'ses_old'), '/p/shop').id, 'ses_child_dir');
  assert.equal(pickOpencodeSession(sessions, '/p/missing'), null);
});
