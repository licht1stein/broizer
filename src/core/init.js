// What `broizer init` writes, computed from what is already there. Pure:
//   planInit({ existing, cmd, hooks, origins, pi }) -> [{ file, json? , text? }]
// existing: { mcp, settings, config, gitignore, piMcp } (parsed JSON / text or null)
// pi: the text of pi/broizer.js when the Pi coding agent is in use (it reads
// .pi/mcp.json, and shows the model no MCP notifications: the extension pushes).

// The command init writes into .mcp.json and the hooks. Pure:
//   initCommand({ bare, cli, node, onPath }) -> { cmd, why }
// The bare name `broizer` (as the plugin writes it) wins when asked for, when
// this CLI lives in the Nix store (a store path is garbage-collected after an
// upgrade, and does not exist on the other side when the agent's commands are
// forwarded into a VM by name), or when it is on PATH anyway.
// Otherwise the absolute node + cli.js, so a git checkout works without a
// global install.
const NIX_STORE = /^\/nix\/store\//;
const INIT_COMMAND = [
  [(o) => o.bare, '--bare'],
  [(o) => NIX_STORE.test(o.cli || ''), 'installed from the Nix store'],
  [(o) => o.onPath, 'broizer is on PATH'],
];
export function initCommand({ bare = false, cli, node, onPath = false }) {
  const o = { bare, cli, onPath };
  const hit = INIT_COMMAND.find(([when]) => when(o));
  return hit ? { cmd: ['broizer'], why: hit[1] } : { cmd: [node, cli], why: 'not on PATH: absolute path to this checkout' };
}

const isOurs = (h) => /\bhook (wake|prompt)\b/.test(String(h.command || ''));

export const PI_COMMAND_LINE = /^const BROIZER = .*$/m;

export function planInit({ existing = {}, cmd, hooks = true, origins = [], pi = null }) {
  const out = [];
  const mcp = { ...(existing.mcp || {}) };
  mcp.mcpServers = { ...(mcp.mcpServers || {}), broizer: { command: cmd[0], args: [...cmd.slice(1), 'mcp'] } };
  out.push({ file: '.mcp.json', json: mcp });

  if (hooks) {
    const s = { ...(existing.settings || {}) };
    const all = { ...(s.hooks || {}) };
    const hookCmd = (sub) => [...cmd, 'hook', sub].map((x) => (/\s/.test(x) ? JSON.stringify(x) : x)).join(' ');
    const put = (event, entry) => { all[event] = [...(all[event] || []).filter((g) => !(g.hooks || []).some(isOurs)), entry]; };
    const wake = { hooks: [{ type: 'command', command: hookCmd('wake'), asyncRewake: true, timeout: 86400 }] };
    put('SessionStart', wake);
    put('Stop', wake);
    put('UserPromptSubmit', { hooks: [{ type: 'command', command: hookCmd('prompt'), timeout: 5 }] });
    s.hooks = all;
    out.push({ file: '.claude/settings.local.json', json: s });
  }

  if (pi) {
    const m = { ...(existing.piMcp || {}) };
    m.mcpServers = { ...(m.mcpServers || {}), broizer: { command: cmd[0], args: [...cmd.slice(1), 'mcp'] } };
    out.push({ file: '.pi/mcp.json', json: m });
    if (hooks) out.push({ file: '.pi/extensions/broizer.js', text: pi.replace(PI_COMMAND_LINE, () => `const BROIZER = ${JSON.stringify(cmd)};`) });
  }

  if (origins.length) {
    const cfg = { ...(existing.config || {}) };
    cfg.origins = [...new Set([...(cfg.origins || []), ...origins])];
    out.push({ file: '.broizer.json', json: cfg });
  }

  const gi = existing.gitignore;
  if (typeof gi === 'string' && !/^\.feedback\/?$/m.test(gi)) out.push({ file: '.gitignore', text: gi + (gi.endsWith('\n') || !gi ? '' : '\n') + '.feedback/\n' });
  return out;
}

// `broizer extension`: which directory to load unpacked. Chrome only loads
// files inside the extension directory (it refuses a symlink to
// client/t.js), so extension/t.js is a copy of the page script, kept equal by
// a test. Pure:
//   extensionPlan({ dir, stateDir, inSync, writable }) -> { dir, copy: 'here' | 'state' | null, note }
// inSync: extension/t.js equals client/t.js; writable: the package dir is
// writable (a clone, an npm global), not the Nix store.
export function extensionPlan({ dir, stateDir, inSync, writable }) {
  if (inSync) return { dir, copy: null, note: null };
  if (writable) return { dir, copy: 'here', note: 'updated extension/t.js from client/t.js (reload the extension in chrome://extensions)' };
  return { dir: `${stateDir}/extension`, copy: 'state', note: 'the installed copy is read-only and out of date: using a fresh copy in the state dir' };
}

export const EXTENSION_STEPS = (dir) => [
  'Open chrome://extensions (Chrome, Chromium, Edge, Brave) and switch on Developer mode (top right).',
  `Click "Load unpacked" and choose ${dir}`,
  'Pin broizer from the puzzle-piece menu. Your localhost apps get the overlay by themselves; anywhere else, click the broizer button (or Alt+Shift+B).',
];
