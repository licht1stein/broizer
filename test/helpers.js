import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../src/daemon.js';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CLI = path.join(ROOT, 'src', 'cli.js');

export function tmpDir(name = 'tt') {
  return fs.mkdtempSync(path.join(os.tmpdir(), name + '-'));
}

// A project dir that looks like a git checkout.
export function project(base, name, config) {
  const dir = path.join(base, name);
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  if (config) fs.writeFileSync(path.join(dir, '.broizer.json'), JSON.stringify(config));
  return dir;
}

// A daemon on an ephemeral port with its own state dir and socket.
export async function daemon(opts = {}) {
  const home = opts.home || tmpDir('tt-home');
  const d = await startDaemon({ home, port: 0, socket: path.join(home, 'agent.sock'), secret: 'test-secret-123', log: () => {}, cwdForPort: () => null, retentionDays: 0, wakeClient: () => Promise.resolve({ ok: false, why: 'test' }), ...opts });
  d.home = home;
  return d;
}

// Load the browser client in a bare VM (no window/document): it then only
// exports its pure helpers (scrubbing, formatting).
export function loadClientHelpers() {
  const code = fs.readFileSync(path.join(ROOT, 'client', 't.js'), 'utf8');
  const module = { exports: {} };
  vm.runInNewContext(code, { module, URL, JSON, console });
  return module.exports;
}

export const pinEvent = (over = {}) => ({
  type: 'pin',
  comment: 'Button label is cut off',
  url: 'http://localhost:3000/settings',
  selector: 'button[data-testid="save"]',
  tag: 'button',
  text: 'Sav',
  tab: 't_test',
  ...over,
});

export async function post(base, route, body, headers = {}) {
  const r = await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(25);
  }
}
