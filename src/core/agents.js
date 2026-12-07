// Facts about the agent CLIs and the machine broizer is launched from. Pure:
// callers pass the environment and a path resolver.

// Should the Claude Code wake hook (`broizer hook wake`, asyncRewake) wait for
// comments? Claude Code waits for SessionStart hooks before a headless run
// (`claude -p`, the Agent SDK: CLAUDE_CODE_ENTRYPOINT=sdk-*) even when they are
// async, so a waiting hook hangs it until the timeout. Interactive sessions
// (entrypoint "cli") are where waking makes sense. BROIZER_WAKE=1|0 overrides.
export function wakeMode(env = {}) {
  if (env.BROIZER_WAKE === '0') return { wait: false, why: 'BROIZER_WAKE=0' };
  if (env.BROIZER_WAKE === '1') return { wait: true, why: 'BROIZER_WAKE=1' };
  const ep = env.CLAUDE_CODE_ENTRYPOINT;
  if (ep && ep !== 'cli') return { wait: false, why: `headless Claude Code session (entrypoint ${ep})` };
  return { wait: true, why: 'interactive' };
}

// MCP clientInfo.name -> the short name people know the agent by.
const CLIENT_NAMES = {
  'codex-mcp-client': 'codex',
  'claude-code': 'claude-code',
  'opencode': 'opencode',
};
export const agentLabel = (clientName) => {
  const n = String(clientName || 'agent').replace(/\s+/g, '-').toLowerCase();
  return CLIENT_NAMES[n] || n;
};

// The node binary to write into a service unit / .mcp.json. process.execPath is
// already resolved (on Nix it is /nix/store/<hash>-nodejs-…/bin/node, which a
// garbage collection or an upgrade deletes); prefer a `node` on PATH that
// resolves to the same binary (e.g. ~/.nix-profile/bin/node, a Homebrew or nvm
// symlink), which keeps working across upgrades.
//   resolve(p) -> real path or null
export function stableNode({ execPath, pathDirs = [], resolve = () => null }) {
  const real = resolve(execPath) || execPath;
  const same = pathDirs.map((d) => `${d.replace(/\/+$/, '')}/node`).find((c) => c !== execPath && resolve(c) === real);
  const node = same || execPath;
  return { node, ephemeral: /^\/nix\/store\//.test(node) };
}
