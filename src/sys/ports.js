// I/O edge: which directory is the process listening on a TCP port running
// in? (Linux: /proc, macOS: lsof.) Used to route localhost pages to projects.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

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

// Memoize lookups for a few seconds: a page load fires several requests.
export function cachedCwdForPort(lookup = cwdForPort, { ttlMs = 3000, now = Date.now } = {}) {
  const cache = new Map();
  return (port) => {
    const hit = cache.get(port);
    if (hit && now() - hit.at < ttlMs) return hit.cwd;
    const cwd = port ? lookup(port) : null;
    cache.set(port, { cwd, at: now() });
    return cwd;
  };
}
