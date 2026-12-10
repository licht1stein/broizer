// Imperative shell for discovering installed coding agent CLIs and opening one
// in a new terminal window in a registered project directory.
import fs from 'node:fs';
import path from 'node:path';
import { spawn as defaultSpawn } from 'node:child_process';
import { detectAgents, planAgentLaunch } from '../core/agents.js';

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

export function launchAgent({
  agentId,
  projectRoot,
  projects = [],
  env = process.env,
  platform = process.platform,
  spawn = defaultSpawn,
  which = (b) => findOnPath(b, env.PATH),
  installed,
} = {}) {
  const avail = installed || detectAgents(which);
  const plan = planAgentLaunch({ agentId, projectRoot, projects, installed: avail, platform, env, which });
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
