// Imperative shell for discovering installed coding agent CLIs, opening one
// in a new terminal window, and inspecting/writing their global MCP configs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn as defaultSpawn } from 'node:child_process';
import { detectAgents, planAgentLaunch, stableNode } from '../core/agents.js';
import { initCommand, planGlobalAgentConfigs } from '../core/init.js';

const CLI_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.js');

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return !fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

// Pure-JS PATH lookup (no shelling out to `which`).
export function findOnPath(cmd, pathEnv = process.env.PATH || '') {
  const s = String(cmd || '').trim();
  if (!s) return null;
  if (s.includes(path.sep)) return isExecutable(s) ? s : null;
  for (const dir of String(pathEnv || '').split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, s);
    if (isExecutable(full)) return full;
  }
  return null;
}

// macOS launchd and Linux systemd user services often run with a stripped PATH
// (/usr/bin:/bin) that omits Homebrew, ~/.local/bin, ~/.opencode/bin, etc.
// Append standard user/Homebrew bin dirs after env.PATH so daemon-side agent
// discovery, MCP setup, and wake bridges always find installed CLIs.
export function defaultSearchPath({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  const extras = platform === 'darwin'
    ? [
        '/opt/homebrew/bin',
        '/opt/homebrew/sbin',
        '/usr/local/bin',
        path.join(home, '.local', 'bin'),
        path.join(home, '.opencode', 'bin'),
        path.join(home, '.bun', 'bin'),
        path.join(home, '.npm-global', 'bin'),
        path.join(home, '.cargo', 'bin'),
        path.join(home, '.nix-profile', 'bin'),
      ]
    : [
        path.join(home, '.local', 'bin'),
        path.join(home, '.opencode', 'bin'),
        path.join(home, '.bun', 'bin'),
        path.join(home, '.npm-global', 'bin'),
        path.join(home, '.cargo', 'bin'),
        path.join(home, '.nix-profile', 'bin'),
        '/usr/local/bin',
      ];
  const seen = new Set();
  const out = [];
  for (const d of [...String(env.PATH || '').split(path.delimiter), ...extras]) {
    if (!d || seen.has(d)) continue;
    seen.add(d);
    out.push(d);
  }
  return out.join(path.delimiter);
}

export function installedAgents({ env = process.env, home = os.homedir(), platform = process.platform, strictPath = false } = {}) {
  const search = strictPath ? (env.PATH || '') : defaultSearchPath({ env, home, platform });
  return detectAgents((b) => findOnPath(b, search));
}

export function defaultBroizerCmd({ bare = false, cli = CLI_PATH, env = process.env, home = os.homedir(), platform = process.platform, execPath = process.execPath } = {}) {
  const search = defaultSearchPath({ env, home, platform });
  const realOrNull = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  const pathDirs = search.split(path.delimiter).filter(Boolean);
  const { node } = stableNode({ execPath, pathDirs, resolve: realOrNull });
  const broizerBin = findOnPath('broizer', search);
  // On macOS, GUI apps (Antigravity, Cursor, OpenCode, Claude Desktop) often
  // omit /opt/homebrew/bin from PATH. Use the stable Homebrew/usr-local path
  // for global user configs unless --bare was requested.
  if (!bare && platform === 'darwin' && broizerBin && !/^\/nix\/store\//.test(broizerBin)) {
    return { cmd: [broizerBin], why: 'stable macOS path (works in GUI apps and launchd)' };
  }
  return initCommand({ bare, cli, node, onPath: !!broizerBin });
}

export function inspectGlobalMcp({ home = os.homedir(), env = process.env, platform = process.platform, installed, cmd, bare = false } = {}) {
  const resolved = cmd ? { cmd, why: 'explicit' } : defaultBroizerCmd({ bare, env, home, platform });
  const avail = installed ?? installedAgents({ env, home, platform });
  const readAbs = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
  const plan = planGlobalAgentConfigs({ installed: avail, home, env, cmd: resolved.cmd, readFile: readAbs });
  return { cmd: resolved.cmd, why: resolved.why, plan };
}

export function setupGlobalMcp({ home = os.homedir(), env = process.env, platform = process.platform, installed, cmd, bare = false, dry = false } = {}) {
  const { cmd: usedCmd, why, plan } = inspectGlobalMcp({ home, env, platform, installed, cmd, bare });
  const configured = [];
  const already = [];
  const skipped = [];
  for (const g of plan) {
    if (g.skipped) {
      skipped.push({ id: g.agent, label: g.label, file: g.file, reason: g.reason });
      continue;
    }
    if (!g.changed) {
      already.push({ id: g.agent, label: g.label, file: g.file });
      continue;
    }
    if (!dry) {
      fs.mkdirSync(path.dirname(g.file), { recursive: true });
      fs.writeFileSync(g.file, g.text);
    }
    configured.push({ id: g.agent, label: g.label, file: g.file });
  }
  return { ok: true, cmd: usedCmd, why, plan, configured, already, skipped };
}

export function launchAgent({
  agentId,
  projectRoot,
  projects = [],
  prompt = '',
  env = process.env,
  platform = process.platform,
  spawn = defaultSpawn,
  which = (b) => findOnPath(b, defaultSearchPath({ env, platform })),
  installed,
} = {}) {
  const avail = installed || detectAgents(which);
  const plan = planAgentLaunch({ agentId, projectRoot, projects, installed: avail, prompt, platform, env, which });
  if (!plan.ok) return plan;
  if (!fs.existsSync(plan.project.root)) {
    return { ok: false, status: 404, error: `project directory does not exist: ${plan.project.root}` };
  }
  try {
    const childEnv = { ...env, PATH: defaultSearchPath({ env, platform }) };
    const child = spawn(plan.spawn.bin, plan.spawn.args, { cwd: plan.spawn.cwd, env: childEnv, detached: true, stdio: 'ignore' });
    child.on?.('error', () => {});
    child.unref?.();
    return {
      ok: true,
      agent: plan.agent.id,
      label: plan.agent.label,
      project: plan.project.name,
      root: plan.project.root,
      terminal: plan.spawn.terminal,
      pid: child.pid || null,
    };
  } catch (e) {
    return { ok: false, status: 500, error: String(e?.message || e) };
  }
}
