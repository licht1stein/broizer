// Where the daemon lives on this machine. Everything can be overridden with
// TELLTALE_HOME (one directory for state + socket), which the tests use.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_PORT = 7717;

export function stateDir() {
  if (process.env.TELLTALE_HOME) return path.resolve(process.env.TELLTALE_HOME);
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'telltale');
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'telltale');
}

export function socketPath() {
  if (process.env.TELLTALE_SOCKET) return process.env.TELLTALE_SOCKET;
  if (process.env.TELLTALE_HOME) return path.join(stateDir(), 'agent.sock');
  // Same path for the systemd service and for agents started without a login
  // session environment (XDG_RUNTIME_DIR unset but /run/user/<uid> present).
  const run = process.env.XDG_RUNTIME_DIR || (process.getuid && fs.existsSync(`/run/user/${process.getuid()}`) ? `/run/user/${process.getuid()}` : null);
  if (run) return path.join(run, 'telltale', 'agent.sock');
  return path.join(stateDir(), 'agent.sock');
}

export function port() {
  const p = process.env.TELLTALE_PORT;
  return p === undefined || p === '' ? DEFAULT_PORT : Number(p);
}

export function ensureDir(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode });
  try { fs.chmodSync(dir, mode); } catch {}
  return dir;
}

// Per-install secret: browser writes from non-localhost origins (bookmarklet
// on any website, Playwright pages) must carry it.
export function secret() {
  const file = path.join(ensureDir(stateDir()), 'secret');
  try {
    const s = fs.readFileSync(file, 'utf8').trim();
    if (s) return s;
  } catch {}
  const s = crypto.randomBytes(18).toString('base64url');
  fs.writeFileSync(file, s + '\n', { mode: 0o600 });
  return s;
}

export function infoFile() {
  return path.join(stateDir(), 'daemon.json');
}

export function readInfo() {
  try { return JSON.parse(fs.readFileSync(infoFile(), 'utf8')); } catch { return null; }
}

// Project root for an agent: Claude's project dir, else the git root above cwd.
export function projectRoot(start = process.env.CLAUDE_PROJECT_DIR || process.cwd()) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git')) || fs.existsSync(path.join(dir, '.telltale.json'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return path.resolve(start);
    dir = up;
  }
}

export function projectConfig(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, '.telltale.json'), 'utf8')); } catch { return {}; }
}
