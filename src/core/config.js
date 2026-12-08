// Pure configuration resolution. Callers pass in what the world looks like
// (env, platform, home, uid, a file-exists probe); nothing here reads it.
import path from 'node:path';

export const DEFAULT_PORT = 7717;

// -> { stateDir, socket, port }
export function resolvePaths({ env = {}, platform = 'linux', home = '/', uid = null, exists = () => false } = {}) {
  const stateDir = env.BROIZER_HOME
    ? path.resolve(env.BROIZER_HOME)
    : platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'broizer')
      : path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'broizer');
  // The systemd service and an agent started without a login session must
  // agree on the socket: fall back to /run/user/<uid> when XDG_RUNTIME_DIR is unset.
  const run = env.XDG_RUNTIME_DIR || (uid != null && exists(`/run/user/${uid}`) ? `/run/user/${uid}` : null);
  const socket = env.BROIZER_SOCKET
    || (env.BROIZER_HOME ? path.join(stateDir, 'agent.sock') : run ? path.join(run, 'broizer', 'agent.sock') : path.join(stateDir, 'agent.sock'));
  const port = env.BROIZER_PORT === undefined || env.BROIZER_PORT === '' ? DEFAULT_PORT : Number(env.BROIZER_PORT);
  return { stateDir, socket, port };
}

// The project an agent works in: the nearest dir with .git or .broizer.json.
export function findProjectRoot(start, exists) {
  let dir = path.resolve(start);
  for (;;) {
    if (exists(path.join(dir, '.git')) || exists(path.join(dir, '.broizer.json'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return path.resolve(start);
    dir = up;
  }
}

// .broizer.json -> normalized project config.
export function projectConfig(raw, root) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  return {
    name: typeof cfg.name === 'string' && cfg.name ? cfg.name : path.basename(root),
    origins: Array.isArray(cfg.origins) ? cfg.origins.filter((o) => typeof o === 'string') : [],
    strictOrigins: cfg.strictOrigins === true,
  };
}

// BROIZER_CHROME_ARGS="--window-position=0,0 --force-device-scale-factor=2"
// -> extra flags for the Chrome that Playwright sessions launch (HiDPI,
// Wayland, proxies, window placement for recordings).
export function chromeArgs(env = {}) {
  return String(env.BROIZER_CHROME_ARGS || '').split(/\s+/).filter(Boolean);
}
