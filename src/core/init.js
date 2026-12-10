// What `broizer init` writes, computed from what is already there. Pure:
//   planInit({ existing, cmd, hooks, origins }) -> [{ file, json? , text? }]
// existing: { mcp, settings, config, gitignore } (parsed JSON / text or null)
import path from 'node:path';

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

export function planInit({ existing = {}, cmd, hooks = true, origins = [] }) {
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

  if (origins.length) {
    const cfg = { ...(existing.config || {}) };
    cfg.origins = [...new Set([...(cfg.origins || []), ...origins])];
    out.push({ file: '.broizer.json', json: cfg });
  }

  const gi = existing.gitignore;
  if (typeof gi === 'string' && !/^\.feedback\/?$/m.test(gi)) out.push({ file: '.gitignore', text: gi + (gi.endsWith('\n') || !gi ? '' : '\n') + '.feedback/\n' });
  return out;
}

// Upsert [mcp_servers.broizer] in Codex's ~/.codex/config.toml while keeping
// all other sections, comments and extra keys inside the section intact.
export function upsertCodexToml(existingText, cmd) {
  const commandLine = `command = ${JSON.stringify(cmd[0])}`;
  const argsLine = `args = ${JSON.stringify([...cmd.slice(1), 'mcp'])}`;
  const approvalLine = 'default_tools_approval_mode = "approve"';
  const block = ['[mcp_servers.broizer]', commandLine, argsLine, approvalLine];
  if (!existingText || !String(existingText).trim()) return block.join('\n') + '\n';

  const normalized = String(existingText).replace(/\r\n/g, '\n');
  const lines = normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n');
  const start = lines.findIndex((l) => /^\s*\[mcp_servers\.broizer\]\s*(?:#.*)?$/.test(l));
  if (start < 0) {
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    if (lines.length) lines.push('');
    return [...lines, ...block].join('\n') + '\n';
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) { end = i; break; }
  }
  const body = lines.slice(start + 1, end);
  const trailing = [];
  while (body.length && !body[body.length - 1].trim()) trailing.unshift(body.pop());
  const kept = body.filter((l) => !/^\s*(?:command|args|default_tools_approval_mode)\s*=/.test(l));
  const nextSection = [lines[start], commandLine, argsLine, approvalLine, ...kept, ...trailing];
  return [...lines.slice(0, start), ...nextSection, ...lines.slice(end)].join('\n') + '\n';
}

// Where each named coding agent stores its global MCP configuration.
export function globalConfigTarget({ agentId, home, env = {} }) {
  const xdg = String(env.XDG_CONFIG_HOME || '').trim() || path.join(home, '.config');
  switch (agentId) {
    case 'claude': return { id: 'claude', label: 'Claude Code', file: path.join(home, '.claude.json'), format: 'json' };
    case 'codex': return { id: 'codex', label: 'Codex', file: path.join(home, '.codex', 'config.toml'), format: 'toml' };
    case 'opencode': return { id: 'opencode', label: 'opencode', file: path.join(xdg, 'opencode', 'opencode.json'), format: 'json' };
    case 'pi': return { id: 'pi', label: 'pi', file: path.join(home, '.pi', 'agent', 'mcp.json'), format: 'json' };
    case 'antigravity': return { id: 'antigravity', label: 'Antigravity', file: path.join(home, '.gemini', 'config', 'mcp_config.json'), format: 'json' };
    default: return null;
  }
}

// Plan global MCP config updates for every detected agent CLI. Pure: caller
// passes `installed` (from detectAgents) and `readFile(file) -> string | null`.
export function planGlobalAgentConfigs({ installed = [], home, env = {}, cmd, readFile = () => null }) {
  const out = [];
  const args = [...cmd.slice(1), 'mcp'];
  for (const a of installed) {
    const target = globalConfigTarget({ agentId: a.id, home, env });
    if (!target) continue;
    const raw = readFile(target.file);
    if (target.format === 'toml') {
      const text = upsertCodexToml(raw, cmd);
      out.push({ agent: target.id, label: target.label, file: target.file, text, changed: text !== raw });
      continue;
    }
    let data = {};
    if (raw !== null && raw.trim()) {
      try { data = JSON.parse(raw); } catch {
        out.push({ agent: target.id, label: target.label, file: target.file, skipped: true, reason: 'existing file is not valid JSON' });
        continue;
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        out.push({ agent: target.id, label: target.label, file: target.file, skipped: true, reason: 'existing JSON is not an object' });
        continue;
      }
    }
    if (target.id === 'claude') {
      data = { ...data, mcpServers: { ...(data.mcpServers || {}), broizer: { type: 'stdio', command: cmd[0], args } } };
    } else if (target.id === 'opencode') {
      const mcp = { ...(data.mcp || {}) };
      mcp.servers = { ...(mcp.servers || {}), broizer: { type: 'local', command: [...cmd, 'mcp'] } };
      data = { ...data, mcp };
    } else {
      // pi (~/.pi/agent/mcp.json) and Antigravity (~/.gemini/config/mcp_config.json)
      data = { ...data, mcpServers: { ...(data.mcpServers || {}), broizer: { command: cmd[0], args } } };
    }
    const text = JSON.stringify(data, null, 2) + '\n';
    out.push({ agent: target.id, label: target.label, file: target.file, json: data, text, changed: text !== raw });
  }
  return out;
}

const GLOBAL_AGENT_IDS = ['claude', 'codex', 'opencode', 'pi', 'antigravity'];

// Remove [mcp_servers.broizer] (and any [mcp_servers.broizer.*] subtables) from
// Codex's config.toml, leaving all other sections and comments intact.
export function removeCodexToml(existingText) {
  if (!existingText || !String(existingText).trim()) return { text: existingText || '', changed: false };
  const normalized = String(existingText).replace(/\r\n/g, '\n');
  const lines = normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n');
  const out = [];
  let skipping = false;
  let changed = false;
  for (const line of lines) {
    if (/^\s*\[/.test(line)) {
      if (/^\s*\[mcp_servers\.broizer(?:\.[^\]]+)?\]\s*(?:#.*)?$/.test(line)) {
        skipping = true;
        changed = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) out.push(line);
  }
  if (!changed) return { text: existingText, changed: false };
  if (lines[0] && lines[0].trim()) while (out.length && !out[0].trim()) out.shift();
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return { text: out.length ? out.join('\n') + '\n' : '', changed: true };
}

// Plan removal of broizer's MCP entries across every known agent's global config.
export function planRemoveGlobalAgentConfigs({ home, env = {}, readFile = () => null }) {
  const out = [];
  for (const id of GLOBAL_AGENT_IDS) {
    const target = globalConfigTarget({ agentId: id, home, env });
    if (!target) continue;
    const raw = readFile(target.file);
    if (raw === null || !raw.trim()) continue;
    if (target.format === 'toml') {
      const r = removeCodexToml(raw);
      out.push({ agent: target.id, label: target.label, file: target.file, text: r.text, changed: r.changed });
      continue;
    }
    let data;
    try { data = JSON.parse(raw); } catch {
      out.push({ agent: target.id, label: target.label, file: target.file, skipped: true, reason: 'existing file is not valid JSON' });
      continue;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
    let changed = false;
    if (target.id === 'opencode') {
      if (data.mcp?.servers && Object.prototype.hasOwnProperty.call(data.mcp.servers, 'broizer')) {
        const servers = { ...data.mcp.servers };
        delete servers.broizer;
        data = { ...data, mcp: { ...data.mcp, servers } };
        changed = true;
      }
    } else if (data.mcpServers && Object.prototype.hasOwnProperty.call(data.mcpServers, 'broizer')) {
      const mcpServers = { ...data.mcpServers };
      delete mcpServers.broizer;
      data = { ...data, mcpServers };
      changed = true;
    }
    out.push({ agent: target.id, label: target.label, file: target.file, json: data, text: changed ? JSON.stringify(data, null, 2) + '\n' : raw, changed });
  }
  return out;
}

// Plan removal of project-local broizer MCP entry (.mcp.json) and Claude Code
// hooks (.claude/settings.local.json) when present.
export function planRemoveProjectInit({ existing = {} }) {
  const out = [];
  const mcp = existing.mcp;
  if (mcp && typeof mcp === 'object' && mcp.mcpServers && Object.prototype.hasOwnProperty.call(mcp.mcpServers, 'broizer')) {
    const mcpServers = { ...mcp.mcpServers };
    delete mcpServers.broizer;
    const restKeys = Object.keys(mcp).filter((k) => k !== 'mcpServers');
    if (!restKeys.length && !Object.keys(mcpServers).length) out.push({ file: '.mcp.json', remove: true });
    else out.push({ file: '.mcp.json', json: { ...mcp, mcpServers } });
  }
  const settings = existing.settings;
  if (settings && typeof settings === 'object' && settings.hooks && typeof settings.hooks === 'object') {
    let changed = false;
    const nextHooks = {};
    for (const [ev, list] of Object.entries(settings.hooks)) {
      if (!Array.isArray(list)) { nextHooks[ev] = list; continue; }
      const kept = list.filter((g) => !(g?.hooks || []).some(isOurs));
      if (kept.length !== list.length) changed = true;
      if (kept.length) nextHooks[ev] = kept;
    }
    if (changed) {
      const next = { ...settings };
      if (Object.keys(nextHooks).length) next.hooks = nextHooks;
      else delete next.hooks;
      if (!Object.keys(next).length) out.push({ file: '.claude/settings.local.json', remove: true });
      else out.push({ file: '.claude/settings.local.json', json: next });
    }
  }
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
