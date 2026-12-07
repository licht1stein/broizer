// I/O edge for configuration: reads the real environment and filesystem and
// hands them to the pure resolvers in core/config.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolvePaths, findProjectRoot, projectConfig as normalizeConfig } from './core/config.js';

export { DEFAULT_PORT } from './core/config.js';

const world = () => ({ env: process.env, platform: process.platform, home: os.homedir(), uid: process.getuid?.() ?? null, exists: fs.existsSync });

export const stateDir = () => resolvePaths(world()).stateDir;
export const socketPath = () => resolvePaths(world()).socket;
export const port = () => resolvePaths(world()).port;

export function ensureDir(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode });
  try { fs.chmodSync(dir, mode); } catch {}
  return dir;
}

// Per-install secret: browser writes from non-localhost origins (the
// bookmarklet on any website) must carry it.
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

// Project root for an agent: Claude's project dir, else the git root above cwd.
export const projectRoot = (start = process.env.CLAUDE_PROJECT_DIR || process.cwd()) => findProjectRoot(start, fs.existsSync);

export function projectConfig(root) {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(path.join(root, '.broizer.json'), 'utf8')); } catch {}
  return normalizeConfig(raw, root);
}
