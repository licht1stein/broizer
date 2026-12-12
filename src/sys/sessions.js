// Best-effort local session/conversation title lookup for connected coding
// agents (Antigravity, Claude Code, Codex, pi). Reads only the agent's own
// local session metadata files on disk; never throws or blocks for long.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  agentLabel,
  cleanSummary,
  extractSessionFromFds,
  parseAntigravityHistory,
  parseClaudeSessionTitle,
  parseCodexSessionTitle,
  parsePiSessionTitle,
} from '../core/agents.js';
import { findOnPath, defaultSearchPath } from './launch.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeTimestamp(v) {
  if (!v) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v).toISOString();
  const s = String(v).trim();
  if (!s) return null;
  // SQLite/Go format: "2026-12-12 23:05:46.742433984+00:00" -> ISO
  const norm = s.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d{1,3})\d*)?([+-]\d{2}:\d{2}|Z)?$/, (_, d, t, ms, tz) => `${d}T${t}${ms ? '.' + ms.padEnd(3, '0') : ''}${tz || 'Z'}`);
  const ms = Date.parse(norm);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function readHeadTail(file, maxBytes = 65536) {
  let fd;
  try {
    const st = fs.statSync(file);
    if (st.size <= maxBytes * 2) return fs.readFileSync(file, 'utf8');
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(maxBytes);
    const tail = Buffer.alloc(maxBytes);
    fs.readSync(fd, head, 0, maxBytes, 0);
    fs.readSync(fd, tail, 0, maxBytes, Math.max(0, st.size - maxBytes));
    return head.toString('utf8') + '\n' + tail.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

function readTail(file, maxBytes = 256 * 1024) {
  let fd;
  try {
    const st = fs.statSync(file);
    if (st.size <= maxBytes) return fs.readFileSync(file, 'utf8');
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(maxBytes);
    fs.readSync(fd, buf, 0, maxBytes, Math.max(0, st.size - maxBytes));
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

export function openFdsOf(pid, { platform = process.platform, env = process.env } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return [];
  if (platform === 'linux') {
    const dir = `/proc/${pid}/fd`;
    let entries;
    try { entries = fs.readdirSync(dir); } catch { return []; }
    const out = [];
    for (const f of entries) {
      try { out.push(fs.readlinkSync(path.join(dir, f))); } catch {}
    }
    return out;
  }
  if (platform === 'darwin') {
    const lsof = findOnPath('lsof', defaultSearchPath({ env })) || '/usr/sbin/lsof';
    try {
      const r = spawnSync(lsof, ['-Fn', '-p', String(pid)], { encoding: 'utf8', timeout: 400, stdio: ['ignore', 'pipe', 'ignore'] });
      if (r.status !== 0 || !r.stdout) return [];
      return r.stdout.split('\n').filter((l) => l.startsWith('n/')).map((l) => l.slice(1));
    } catch {
      return [];
    }
  }
  return [];
}

export function lookupAntigravitySummary(conversationId, { home = os.homedir(), env = process.env } = {}) {
  const id = String(conversationId || '').trim();
  if (!UUID_RE.test(id)) return null;
  const dir = path.join(home, '.gemini', 'antigravity-cli');
  const dbPath = path.join(dir, 'conversation_summaries.db');
  if (fs.existsSync(dbPath)) {
    const sqlite = findOnPath('sqlite3', defaultSearchPath({ env, home }));
    if (sqlite) {
      try {
        const sql = `SELECT title, preview, last_user_input_time FROM conversation_summaries WHERE conversation_id = '${id}' LIMIT 1;`;
        const r = spawnSync(sqlite, ['-readonly', '-json', dbPath, sql], { encoding: 'utf8', timeout: 400, stdio: ['ignore', 'pipe', 'ignore'] });
        if (r.status === 0 && r.stdout && r.stdout.trim()) {
          const rows = JSON.parse(r.stdout);
          const row = Array.isArray(rows) ? rows[0] : null;
          if (row) {
            const title = cleanSummary(row.title || '', 64) || cleanSummary(row.preview || '', 64);
            const preview = cleanSummary(row.preview || '', 80);
            const lastUserInputAt = normalizeTimestamp(row.last_user_input_time);
            if (title || lastUserInputAt) {
              return { title, preview: preview && preview !== title ? preview : null, lastUserInputAt };
            }
          }
        }
      } catch {}
    }
  }
  const histPath = path.join(dir, 'history.jsonl');
  if (fs.existsSync(histPath)) {
    const h = parseAntigravityHistory(readTail(histPath), id);
    if (h.title || h.lastUserInputAt) return h;
  }
  return null;
}

function findClaudeSessionFile(sessionId, root, home) {
  if (!sessionId) return null;
  const base = path.join(home, '.claude', 'projects');
  if (!fs.existsSync(base)) return null;
  if (root) {
    const enc = String(root).replace(/[^A-Za-z0-9]/g, '-');
    const direct = path.join(base, enc, `${sessionId}.jsonl`);
    if (fs.existsSync(direct)) return direct;
  }
  try {
    for (const d of fs.readdirSync(base)) {
      const cand = path.join(base, d, `${sessionId}.jsonl`);
      if (fs.existsSync(cand)) return cand;
    }
  } catch {}
  return null;
}

function findCodexSessionFile(sessionId, home) {
  if (!sessionId) return null;
  const base = path.join(home, '.codex', 'sessions');
  if (!fs.existsSync(base)) return null;
  let found = null;
  const walk = (dir, depth) => {
    if (found || depth > 4) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl') && e.name.includes(sessionId)) { found = full; return; }
    }
  };
  walk(base, 0);
  return found;
}

export function resolveAgentSummary({ client, pid, sessionId, root, home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const kind = agentLabel(typeof client === 'string' ? client : client?.name);
  const fds = pid ? openFdsOf(pid, { platform, env }) : [];
  const fromFd = extractSessionFromFds(fds);

  const agyId = (fromFd?.kind === 'antigravity' && fromFd.id) || (kind === 'antigravity' && UUID_RE.test(String(sessionId || '')) ? String(sessionId) : null);
  if (agyId) {
    const s = lookupAntigravitySummary(agyId, { home, env });
    if (s) return { conversationId: agyId, ...s };
    return { conversationId: agyId, title: null, preview: null, lastUserInputAt: null };
  }

  const claudeFile = (fromFd?.kind === 'claude' && fromFd.file) || (kind === 'claude-code' ? findClaudeSessionFile(sessionId, root, home) : null);
  if (claudeFile) {
    const p = parseClaudeSessionTitle(readHeadTail(claudeFile));
    return { conversationId: fromFd?.id || sessionId || null, title: p.title, preview: null, lastUserInputAt: normalizeTimestamp(p.lastUserInputAt) };
  }

  const codexFile = (fromFd?.kind === 'codex' && fromFd.file) || (kind === 'codex' ? findCodexSessionFile(sessionId, home) : null);
  if (codexFile) {
    const p = parseCodexSessionTitle(readHeadTail(codexFile));
    return { conversationId: fromFd?.id || sessionId || null, title: p.title, preview: null, lastUserInputAt: normalizeTimestamp(p.lastUserInputAt) };
  }

  if (fromFd?.kind === 'pi' && fromFd.file) {
    const p = parsePiSessionTitle(readHeadTail(fromFd.file));
    return { conversationId: fromFd.id || null, title: p.title, preview: null, lastUserInputAt: normalizeTimestamp(p.lastUserInputAt) };
  }

  return null;
}
