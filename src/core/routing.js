// Which project does a page belong to? Pure: the caller supplies the
// registered projects and, for localhost pages, the working directory of the
// process listening on that port (see src/sys/ports.js).
//   1. an origin listed in a project's .broizer.json ("origins")
//   2. a localhost origin served by a process whose cwd is inside a project
//      (the deepest matching project wins), unless that project is strict
//   3. otherwise null: the inbox, which any agent can claim from
import path from 'node:path';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0']);

export function normalizeOrigin(o) {
  try {
    const u = new URL(o);
    if (!/^https?:$/.test(u.protocol)) return null;
    const host = LOOPBACK.has(u.hostname) ? 'localhost' : u.hostname;
    return `${u.protocol}//${host}${u.port ? ':' + u.port : ''}`;
  } catch {
    return null;
  }
}

export const isLoopbackOrigin = (o) => {
  try { return LOOPBACK.has(new URL(o).hostname); } catch { return false; }
};

export const portOf = (o) => {
  try { const u = new URL(o); return Number(u.port || (u.protocol === 'https:' ? 443 : 80)); } catch { return null; }
};

// "origin + path" identifies a page for pins (query and hash ignored).
export const pageKey = (url) => {
  try { const u = new URL(url); return normalizeOrigin(u.origin) + u.pathname; } catch { return null; }
};

const inside = (dir, root) => dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

// projects: [{ root, origins: [normalized], strictOrigins? }], cwd: string|null
export function routeOrigin(projects, origin, cwd = null) {
  const norm = normalizeOrigin(origin);
  if (!norm) return null;
  const deepest = (ps) => ps.filter((p) => cwd && inside(cwd, p.root)).sort((a, b) => b.root.length - a.root.length)[0];
  // Several projects can list the same origin (git worktrees, a moved or
  // renamed checkout): the one serving the port wins, else the latest seen.
  const listed = projects.filter((p) => (p.origins || []).includes(norm));
  if (listed.length) return (deepest(listed) || listed.reduce((a, b) => (String(b.seen_at || '') >= String(a.seen_at || '') ? b : a))).root;
  if (!isLoopbackOrigin(origin) || !cwd) return null;
  const best = deepest(projects);
  return best && !best.strictOrigins ? best.root : null;
}

// Registering a project: merge with what we knew, keep known origins when the
// new registration lists none.
export function registerProject(projects, { root, name, origins = [], strictOrigins = false }, at) {
  const prev = projects.find((p) => p.root === root);
  const norm = [...new Set((origins || []).map(normalizeOrigin).filter(Boolean))];
  const next = { root, name: name || path.basename(root), origins: norm.length ? norm : prev?.origins || [], strictOrigins: !!strictOrigins, seen_at: at };
  return [...projects.filter((p) => p.root !== root), next];
}

export const LIVE_TAB_ACTIONS = new Set([
  'snapshot', 'text', 'click', 'hover', 'fill', 'type', 'press', 'select', 'eval', 'screenshot', 'goto', 'back', 'reload',
]);

// Resolve which Playwright session name belongs to an agent connection so two
// agents in the same project never collide on one browser or hijack each
// other's extension-vs-Playwright routing. Pure:
//   sessions: [{ name, ownerId }]
//   liveAgentIds: Set<string>
export function resolvePlaywrightSession({ explicit, defaultName = 'default', ownerId = null, sessions = [], liveAgentIds = new Set() } = {}) {
  const clean = (s) => String(s || 'default').replace(/[^A-Za-z0-9_.-]/g, '-') || 'default';
  const byName = new Map(sessions.map((s) => [s.name, s]));
  if (explicit) {
    const name = clean(explicit);
    return { name, hasOwnSession: byName.has(name) };
  }
  if (ownerId) {
    const mine = sessions.find((s) => s.ownerId === ownerId);
    if (mine) return { name: mine.name, hasOwnSession: true };
  }
  const base = clean(defaultName);
  const existing = byName.get(base);
  const ownedByOtherLive = !!(existing && existing.ownerId && existing.ownerId !== ownerId && liveAgentIds.has(existing.ownerId));
  if (!ownedByOtherLive) {
    // Without an ownerId (legacy direct calls), treat an existing default
    // session as ours; with an ownerId, an orphaned session from a gone agent
    // must NOT hijack a new agent away from the human's extension tab.
    return { name: base, hasOwnSession: !ownerId && !!existing };
  }
  let i = 2;
  while (byName.has(`${base}-${i}`)) i++;
  return { name: `${base}-${i}`, hasOwnSession: false };
}

// Decide whether a `browser` tool call should drive a human's connected tab or
// a Playwright session. Pure:
//   - explicit `tab` -> always that tab
//   - explicit `session` / `provider` / `headless`, or an already-open Playwright session owned by this agent -> Playwright
//   - otherwise, if this project has a connected human tab (matching url origin on `goto`):
//       - `control: true` and a live-tab action -> drive that tab automatically (extension tabs first)
//       - `extension: true` and `control: false` -> ask the human to enable "Let agents drive"
//         instead of silently spawning Playwright Chromium
//   - otherwise -> Playwright
export function pickBrowserTarget({ tab, session, provider, headless, action, url, project, agent = null, openTabs = [], hasSession = false }) {
  if (tab) return { kind: 'tab', tab };
  if (session || provider || headless !== undefined || hasSession) return { kind: 'playwright' };
  if (!project) return { kind: 'playwright' };
  const targetOrigin = action === 'goto' && url ? normalizeOrigin(url) : null;
  const projectTabs = openTabs.filter((t) => t && !t.session && ((agent && t.targetAgent === agent) || (t.project === project && (!t.targetAgent || !agent))) && (!targetOrigin || t.origin === targetOrigin));
  if (!projectTabs.length) return { kind: 'playwright' };
  const rank = (list) => [...list].sort((a, b) => (Number(!!b.extension) - Number(!!a.extension)) || ((b.seenAt || 0) - (a.seenAt || 0)));
  const drivable = rank(projectTabs.filter((t) => t.control));
  if (drivable.length && LIVE_TAB_ACTIONS.has(action)) return { kind: 'tab', tab: drivable[0].id, auto: true };
  const extTabs = rank(projectTabs.filter((t) => t.extension && !t.control));
  if (extTabs.length && LIVE_TAB_ACTIONS.has(action)) return { kind: 'need_control', tab: extTabs[0] };
  return { kind: 'playwright' };
}
