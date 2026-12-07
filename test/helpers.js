import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createCollector } from '../collector/server.js';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export function tmpDir(name = 'tt') {
  return fs.mkdtempSync(path.join(os.tmpdir(), name + '-'));
}

export async function startCollector(opts = {}) {
  const c = createCollector({ port: 0, dir: path.join(tmpDir(), '.feedback'), log: () => {}, ...opts });
  await c.listen();
  return c;
}

// Load the browser client in a bare VM (no window/document): it then only
// exports its pure helpers (scrubbing, formatting).
export function loadClientHelpers() {
  const code = fs.readFileSync(path.join(ROOT, 'client', 'telltale.js'), 'utf8');
  const module = { exports: {} };
  vm.runInNewContext(code, { module, URL, JSON, console });
  return module.exports;
}

export const pinEvent = (over = {}) => ({
  type: 'pin',
  comment: 'Button label is cut off',
  url: 'http://127.0.0.1:3000/settings',
  selector: 'button[data-testid="save"]',
  tag: 'button',
  text: 'Sav',
  tab: 't_test',
  ...over,
});

export async function postEvents(base, events, headers = {}) {
  const r = await fetch(base + '/__telltale', { method: 'POST', headers: { 'content-type': 'text/plain', ...headers }, body: JSON.stringify({ events }) });
  return { status: r.status, body: await r.json() };
}
