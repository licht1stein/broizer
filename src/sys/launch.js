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

export function installedAgents({ env = process.env } = {}) {
  return detectAgents((b) => findOnPath(b, env.PATH));
}

export function defaultBroizerCmd({ bare = false, cli = CLI_PATH, env = process.env, execPath = process.execPath } = {}) {
  const realOrNull = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  const pathDirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  const { node } = stableNode({ execPath, pathDirs, resolve: realOrNull });
  return initCommand({ bare, cli, node, onPath: !!findOnPath('broizer', env.PATH) });
}

export function inspectGlobalMcp({ home = os.homedir(), env = process.env, installed, cmd, bare = false } = {}) {
  const resolved = cmd ? { cmd, why: 'explicit' } : defaultBroizerCmd({ bare, env });
  const avail = installed ?? installedAgents({ env });
  const readAbs = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
  const plan = planGlobalAgentConfigs({ installed: avail, home, env, cmd: resolved.cmd, readFile: readAbs });
  return { cmd: resolved.cmd, why: resolved.why, plan };
}

export function setupGlobalMcp({ home = os.homedir(), env = process.env, installed, cmd, bare = false, dry = false } = {}) {
  const { cmd: usedCmd, why, plan } = inspectGlobalMcp({ home, env, installed, cmd, bare });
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
  which = (b) => findOnPath(b, env.PATH),
  installed,
} = {}) {
  const avail = installed || detectAgents(which);
  const plan = planAgentLaunch({ agentId, projectRoot, projects, installed: avail, prompt, platform, env, which });
  if (!plan.ok) return plan;
  if (!fs.existsSync(plan.project.root)) {
    return { ok: false, status: 404, error: `project directory does not exist: ${plan.project.root}` };
  }
  try {
    const child = spawn(plan.spawn.bin, plan.spawn.args, { cwd: plan.spawn.cwd, env, detached: true, stdio: 'ignore' });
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
