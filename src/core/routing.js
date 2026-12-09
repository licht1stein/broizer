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

// An agent asked to open `url` without naming a tab or a session: is the page
// already open in one of the human's own tabs? Pure.
//   tabs: [{ id, url, control }] (connected tabs the agent may see)
//   -> { tab, same, control } | null
// The tab showing that very page wins over one on the same site; among equals,
// one the human lets agents drive wins.
export function humanTabFor(tabs, url) {
  const key = pageKey(url);
  const origin = normalizeOrigin(url);
  if (!origin) return null;
  const rank = (t) => (pageKey(t.url) === key ? 2 : 0) + (t.control ? 1 : 0);
  const best = tabs.filter((t) => normalizeOrigin(t.url) === origin).sort((a, b) => rank(b) - rank(a))[0];
  return best ? { tab: best.id, same: pageKey(best.url) === key, control: !!best.control } : null;
}
