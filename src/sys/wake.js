// Imperative wake bridges for MCP clients that do not wake an idle turn on
// standard MCP notifications (OpenCode, Codex). Best-effort and non-blocking:
// failures are ignored so they never disrupt the MCP shim.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pickOpencodeSession } from '../core/agents.js';
import { findOnPath, defaultSearchPath } from './launch.js';

const execFileAsync = promisify(execFile);

export async function wakeOpencode({ root, sessionId = null, message, env = process.env, exec = execFileAsync, which = (b) => findOnPath(b, defaultSearchPath({ env })) } = {}) {
  const bin = which('opencode');
  if (!bin || !message || (!sessionId && !root)) return { ok: false, why: 'missing' };
  let id = sessionId ? String(sessionId).trim() : '';
  if (!id) {
    let listed;
    try {
      const r = await exec(bin, ['api', 'session.list'], { env, timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
      listed = JSON.parse(String(r.stdout || '{}'));
    } catch (e) {
      return { ok: false, why: 'list failed: ' + (e?.message || e) };
    }
    const session = pickOpencodeSession(listed?.data || [], root);
    if (!session) return { ok: false, why: 'no matching session' };
    id = session.id;
  }
  try {
    await exec(bin, ['api', 'session.prompt', '--param', `sessionID=${id}`, '--data', JSON.stringify({ text: message })], { env, timeout: 10000 });
    return { ok: true, session: id };
  } catch (e) {
    return { ok: false, why: 'prompt failed: ' + (e?.message || e) };
  }
}

// Find the most recent Codex session UUID whose recorded cwd matches `root`.
export function findCodexThread({ root, home = os.homedir(), env = process.env } = {}) {
  if (env.CODEX_THREAD_ID) return String(env.CODEX_THREAD_ID).trim();
  const base = path.join(home, '.codex', 'sessions');
  if (!root || !fs.existsSync(base)) return null;
  const norm = (p) => String(p || '').replace(/\/+$/, '');
  const want = norm(root);
  const files = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        try { files.push({ full, mtime: fs.statSync(full).mtimeMs }); } catch {}
      }
    }
  };
  walk(base, 0);
  files.sort((a, b) => b.mtime - a.mtime);
  for (const f of files.slice(0, 30)) {
    try {
      const fd = fs.openSync(f.full, 'r');
      const buf = Buffer.alloc(4096);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const first = buf.toString('utf8', 0, n).split('\n')[0];
      const j = JSON.parse(first);
      if (j?.type === 'session_meta' && j?.payload?.id && norm(j?.payload?.cwd) === want) {
        return String(j.payload.id);
      }
    } catch {}
  }
  return null;
}

export async function wakeCodex({ root, sessionId = null, message, home = os.homedir(), env = process.env, exec = execFileAsync, which = (b) => findOnPath(b, defaultSearchPath({ env, home })) } = {}) {
  const bin = which('codex');
  if (!bin || !message || (!sessionId && !root)) return { ok: false, why: 'missing' };
  const thread = (sessionId && String(sessionId).trim()) || findCodexThread({ root, home, env });
  if (!thread) return { ok: false, why: 'no matching thread' };
  try {
    await exec(bin, ['queue', '--thread', thread, '--message', message, '--resume'], { env, timeout: 10000 });
    return { ok: true, thread };
  } catch (e) {
    return { ok: false, why: 'queue failed: ' + (e?.message || e) };
  }
}

export function wakeClient({ client, root, sessionId = null, message, env = process.env } = {}) {
  if (!message || env.BROIZER_NO_CLIENT_WAKE === '1' || env.BROIZER_WAKE === '0') return Promise.resolve({ ok: false, why: 'disabled' });
  if (client === 'opencode') return wakeOpencode({ root, sessionId, message, env });
  if (client === 'codex') return wakeCodex({ root, sessionId, message, env });
  return Promise.resolve({ ok: false, why: 'not needed' });
}
