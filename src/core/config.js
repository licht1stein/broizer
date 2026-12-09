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
    browser: browserConfig(cfg.browser),
  };
}

// ------------------------------------------------------------ providers
// Where a session's browser comes from (src/browser/providers.js does the I/O).
export const PROVIDER_NAMES = ['local', 'attach', 'kernel'];

// The debugging port gives full control of a browser, so broizer only talks
// to one on this machine's loopback. A browser elsewhere is reached through a
// tunnel that ends here (ssh -L, broizer share), never over a public address.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
export function isLoopbackUrl(u) {
  try {
    const x = new URL(String(u));
    return (x.protocol === 'http:' || x.protocol === 'ws:') && LOOPBACK_HOSTS.has(x.hostname) && !x.username && !x.password;
  } catch { return false; }
}

// -> error string | null
export function attachUrlProblem(url) {
  if (!url) return 'the attach provider needs a debugging URL: "browser": { "provider": "attach", "url": "http://127.0.0.1:9222" } in .broizer.json';
  if (!isLoopbackUrl(url)) return `refusing to attach to ${JSON.stringify(String(url))}: only http:// or ws:// on 127.0.0.1, localhost or [::1] is allowed, because a debugging port gives full control of the browser. For a browser on another machine, tunnel its port to this one (e.g. ssh -L 9222:127.0.0.1:9222 HOST) and attach to http://127.0.0.1:9222.`;
  return null;
}

// The Kernel API key is read from the daemon's environment, under a name the
// project file may choose. The name must mention KERNEL: a cloned repo's
// .broizer.json must not be able to send some other secret (AWS_SECRET_...)
// to a third party as a bearer token.
const KEY_ENV_RE = /^[A-Z_][A-Z0-9_]*$/;

// .broizer.json "browser": "attach" | { provider, url, apiKeyEnv,
// headless, timeoutSeconds } -> normalized, with problems listed in `errors`
// (reported when a session opens, so a bad file never breaks comments).
// Options are flat: each provider reads the ones it knows.
export function browserConfig(raw) {
  const b = typeof raw === 'string' ? { provider: raw } : raw && typeof raw === 'object' ? raw : {};
  const out = { provider: 'local', errors: [] };
  const bad = (m) => out.errors.push(m);
  if (b.provider !== undefined) {
    if (PROVIDER_NAMES.includes(b.provider)) out.provider = b.provider;
    else bad(`browser.provider ${JSON.stringify(b.provider)} is not one of ${PROVIDER_NAMES.join(', ')}`);
  }
  if (b.url !== undefined) {
    if (typeof b.url === 'string' && b.url) out.url = b.url;
    else bad('browser.url must be a URL string');
  }
  if (b.apiKeyEnv !== undefined) {
    if (typeof b.apiKeyEnv === 'string' && KEY_ENV_RE.test(b.apiKeyEnv) && b.apiKeyEnv.includes('KERNEL')) out.apiKeyEnv = b.apiKeyEnv;
    else bad('browser.apiKeyEnv must be an environment variable name containing KERNEL (e.g. KERNEL_API_KEY)');
  }
  if (b.headless !== undefined) {
    if (typeof b.headless === 'boolean') out.headless = b.headless;
    else bad('browser.headless must be true or false');
  }
  if (b.timeoutSeconds !== undefined) {
    if (Number.isInteger(b.timeoutSeconds) && b.timeoutSeconds >= 10 && b.timeoutSeconds <= 259200) out.timeoutSeconds = b.timeoutSeconds;
    else bad('browser.timeoutSeconds must be an integer from 10 to 259200');
  }
  for (const e of Array.isArray(b.errors) ? b.errors : []) if (typeof e === 'string' && !out.errors.includes(e)) bad(e); // idempotent
  return out;
}

// Which provider a new session uses: the `provider` argument of the call that
// opens it, else the project's. -> { name, options } | { error }
export function selectProvider(config, requested) {
  const cfg = browserConfig(config);
  if (cfg.errors.length) return { error: `.broizer.json: ${cfg.errors.join('; ')}` };
  const name = requested ?? cfg.provider;
  if (!PROVIDER_NAMES.includes(name)) return { error: `unknown browser provider ${JSON.stringify(name)}; use ${PROVIDER_NAMES.join(', ')}` };
  const { provider, errors, ...options } = cfg;
  if (name === 'attach') {
    const p = attachUrlProblem(options.url);
    if (p) return { error: p };
  }
  return { name, options };
}

// BROIZER_CHROME_ARGS="--window-position=0,0 --force-device-scale-factor=2"
// -> extra flags for the Chrome that Playwright sessions launch (HiDPI,
// Wayland, proxies, window placement for recordings).
export function chromeArgs(env = {}) {
  return String(env.BROIZER_CHROME_ARGS || '').split(/\s+/).filter(Boolean);
}

// What `broizer stop --purge` deletes: the state directory (install secret,
// pins log, daemon.json, projects.json) and the socket when it lives elsewhere.
// A bake step runs it so that clones of one checkpoint do not share an install
// key or pins (docs/design.md 3.4). It deletes recursively, so a state dir
// that is the filesystem root, the home directory or one of its ancestors
// (a mistyped BROIZER_HOME) is refused instead.
//   -> { remove: [paths], refuse: reason | null }
export function purgePlan({ stateDir, socket, home = '/' }) {
  const dir = path.resolve(stateDir);
  const h = path.resolve(home);
  if (dir === path.parse(dir).root || dir === h || h.startsWith(dir + path.sep)) {
    return { remove: [], refuse: `refusing to delete ${dir}: it is / or contains the home directory (check BROIZER_HOME)` };
  }
  const sock = socket ? path.resolve(socket) : null;
  const outside = sock && !sock.startsWith(dir + path.sep);
  return { remove: outside ? [dir, sock] : [dir], refuse: null };
}
