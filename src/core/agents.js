// Facts about the agent CLIs and the machine broizer is launched from. Pure:
// callers pass the environment and a path resolver.
import path from 'node:path';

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
  'antigravity': 'antigravity',
  'antigravity-client': 'antigravity',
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

// Allowlisted coding agent CLIs the extension popup can launch in a project.
// Checked in order; each entry lists the binary names to probe on PATH.
export const KNOWN_AGENTS = [
  { id: 'claude', label: 'Claude Code', bins: ['claude'] },
  { id: 'codex', label: 'Codex', bins: ['codex'] },
  { id: 'opencode', label: 'opencode', bins: ['opencode'] },
  { id: 'pi', label: 'pi', bins: ['pi'] },
  { id: 'antigravity', label: 'Antigravity', bins: ['agy', 'antigravity'] },
];

export function detectAgents(which = () => null) {
  const found = [];
  for (const a of KNOWN_AGENTS) {
    for (const bin of a.bins) {
      const resolved = which(bin);
      if (resolved) { found.push({ id: a.id, label: a.label, bin, path: resolved }); break; }
    }
  }
  return found;
}

const LINUX_TERMINALS = [
  'ghostty', 'kitty', 'alacritty', 'wezterm', 'foot',
  'konsole', 'gnome-terminal', 'xfce4-terminal', 'x-terminal-emulator', 'xterm',
];

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const asQuote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

function terminalArgs(name, cwd, cmd) {
  switch (name) {
    case 'ghostty': return [`--working-directory=${cwd}`, '-e', ...cmd];
    case 'kitty': return ['--directory', cwd, ...cmd];
    case 'alacritty': return ['--working-directory', cwd, '-e', ...cmd];
    case 'wezterm': return ['start', '--cwd', cwd, '--', ...cmd];
    case 'foot': return ['--working-directory', cwd, ...cmd];
    case 'konsole': return ['--workdir', cwd, '-e', ...cmd];
    case 'gnome-terminal': return [`--working-directory=${cwd}`, '--', ...cmd];
    case 'xfce4-terminal': return [`--working-directory=${cwd}`, '-x', ...cmd];
    default: return ['-e', ...cmd];
  }
}

// Pick a terminal emulator and build { bin, args, cwd, terminal } to run `cmd`
// interactively in `cwd`. Pure: caller supplies platform, env and `which`.
export function planTerminal({ cmd, cwd, platform = 'linux', env = {}, which = () => null }) {
  const override = String(env.BROIZER_TERMINAL || '').trim();
  if (platform === 'darwin') {
    const low = override.toLowerCase();
    if (!override || low === 'terminal' || low === 'terminal.app') {
      const line = `cd ${shQuote(cwd)} && ${cmd.map(shQuote).join(' ')}`;
      return { ok: true, terminal: 'Terminal', bin: 'osascript', args: ['-e', 'tell application "Terminal"', '-e', 'activate', '-e', `do script ${asQuote(line)}`, '-e', 'end tell'], cwd };
    }
    if (low === 'iterm' || low === 'iterm2') {
      const line = `cd ${shQuote(cwd)} && ${cmd.map(shQuote).join(' ')}`;
      return { ok: true, terminal: 'iTerm', bin: 'osascript', args: ['-e', 'tell application "iTerm"', '-e', 'activate', '-e', `create window with default profile command ${asQuote(line)}`, '-e', 'end tell'], cwd };
    }
    const resolved = which(override);
    if (!resolved) return { ok: false, error: `BROIZER_TERMINAL "${override}" was not found on PATH` };
    const name = path.basename(resolved);
    return { ok: true, terminal: name, bin: resolved, args: terminalArgs(name, cwd, cmd), cwd };
  }

  if (override) {
    const resolved = which(override);
    if (!resolved) return { ok: false, error: `BROIZER_TERMINAL "${override}" was not found on PATH` };
    const name = path.basename(resolved);
    return { ok: true, terminal: name, bin: resolved, args: terminalArgs(name, cwd, cmd), cwd };
  }

  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return { ok: false, error: 'no display (DISPLAY / WAYLAND_DISPLAY is unset); start the agent in a terminal yourself' };
  }

  const candidates = [String(env.TERMINAL || '').trim(), ...LINUX_TERMINALS].filter(Boolean);
  for (const c of candidates) {
    const resolved = which(c);
    if (!resolved) continue;
    const name = path.basename(resolved);
    return { ok: true, terminal: name, bin: resolved, args: terminalArgs(name, cwd, cmd), cwd };
  }
  return { ok: false, error: 'no terminal emulator found (set BROIZER_TERMINAL)' };
}

// Validate a launch request from the extension popup and plan the spawn.
// Only allowlisted installed agents and registered projects are accepted.
export function planAgentLaunch({ agentId, projectRoot, projects = [], installed = [], platform = 'linux', env = {}, which = () => null }) {
  const id = String(agentId || '').trim();
  const known = KNOWN_AGENTS.find((a) => a.id === id);
  if (!known) return { ok: false, status: 400, error: `unknown agent "${id}"` };
  const agent = installed.find((a) => a.id === id);
  if (!agent) return { ok: false, status: 404, error: `${known.label} is not installed on this machine` };
  const root = String(projectRoot || '').trim();
  if (!root) return { ok: false, status: 400, error: 'choose a registered project first' };
  const proj = projects.find((p) => p && p.root === root);
  if (!proj) return { ok: false, status: 404, error: 'project is not registered with broizer' };
  const term = planTerminal({ cmd: [agent.path], cwd: proj.root, platform, env, which });
  if (!term.ok) return { ok: false, status: 503, error: term.error };
  return { ok: true, agent, project: { name: proj.name || path.basename(proj.root), root: proj.root }, spawn: term };
}
