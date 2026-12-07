// Which project does a page belong to?
//   1. an origin listed in a project's .telltale.json ("origins")
//   2. a localhost origin whose port is served by a process running inside a
//      project (Linux: /proc, macOS: lsof), e.g. the Vite server you started
//      in ~/code/app routes to ~/code/app
//   3. otherwise: the inbox, which any agent can claim from
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0']);

export function normalizeOrigin(o) {
  try {
    const u = new URL(o);
    const host = LOOPBACK.has(u.hostname) ? 'localhost' : u.hostname;
    return `${u.protocol}//${host}${u.port ? ':' + u.port : ''}`;
  } catch {
    return null;
  }
}

export const isLoopbackOrigin = (o) => {
  try { return LOOPBACK.has(new URL(o).hostname); } catch { return false; }
};

function linuxPidForPort(port) {
  const inodes = new Set();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10 || cols[3] !== '0A') continue;
      if (parseInt(cols[1].split(':')[1], 16) === port) inodes.add(cols[9]);
    }
  }
  if (!inodes.size) return null;
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    let fds;
    try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      try {
        const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
        if (m && inodes.has(m[1])) return Number(pid);
      } catch {}
    }
  }
  return null;
}

export function cwdForPort(port) {
  try {
    if (process.platform === 'linux') {
      const pid = linuxPidForPort(port);
      return pid ? fs.readlinkSync(`/proc/${pid}/cwd`) : null;
    }
    if (process.platform === 'darwin') {
      const pid = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', timeout: 2000 }).trim().split('\n')[0];
      if (!pid) return null;
      const out = execFileSync('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn'], { encoding: 'utf8', timeout: 2000 });
      const line = out.split('\n').find((l) => l.startsWith('n'));
      return line ? line.slice(1) : null;
    }
  } catch {}
  return null;
}

export class Router {
  constructor({ file, cwdForPort: lookup = cwdForPort } = {}) {
    this.file = file;
    this.lookup = lookup;
    this.projects = new Map(); // root -> { root, name, origins: [] }
    this.cache = new Map(); // port -> { cwd, at }
    if (file) {
      try {
        for (const p of JSON.parse(fs.readFileSync(file, 'utf8'))) this.projects.set(p.root, p);
      } catch {}
    }
  }

  register({ root, name, origins = [] }) {
    const prev = this.projects.get(root) || {};
    const p = { root, name: name || path.basename(root), origins: [...new Set([...(origins || []).map(normalizeOrigin).filter(Boolean)])], seen_at: new Date().toISOString() };
    if (!origins.length && prev.origins) p.origins = prev.origins;
    this.projects.set(root, p);
    this.save();
    return p;
  }

  save() {
    if (!this.file) return;
    try { fs.writeFileSync(this.file, JSON.stringify([...this.projects.values()], null, 2)); } catch {}
  }

  // Returns a project root or null (inbox).
  route(origin) {
    const norm = normalizeOrigin(origin);
    if (!norm) return null;
    for (const p of this.projects.values()) if (p.origins.includes(norm)) return p.root;
    if (!isLoopbackOrigin(origin)) return null;
    const port = Number(new URL(origin).port || (origin.startsWith('https') ? 443 : 80));
    let hit = this.cache.get(port);
    if (!hit || Date.now() - hit.at > 3000) {
      hit = { cwd: this.lookup(port), at: Date.now() };
      this.cache.set(port, hit);
    }
    if (!hit.cwd) return null;
    let best = null;
    for (const p of this.projects.values()) {
      const r = p.root.endsWith(path.sep) ? p.root : p.root + path.sep;
      if ((hit.cwd === p.root || hit.cwd.startsWith(r)) && (!best || p.root.length > best.length)) best = p.root;
    }
    return best;
  }
}
