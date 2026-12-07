// Agent/host facts (pure): when the Claude Code wake hook may wait, client
// names, and which node path to write into services and .mcp.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import { wakeMode, agentLabel, stableNode } from '../src/core/agents.js';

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
