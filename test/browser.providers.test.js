// Providers against real browsers: `attach` to a Chromium started separately
// with a debugging port, and (with KERNEL_API_KEY only) a real Kernel browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { browserPath } from '../src/browser/session.js';
import { connectUnix } from '../src/rpc.js';
import { startDemo } from '../examples/serve.mjs';
import { daemon, tmpDir, project, until } from './helpers.js';

let hasPlaywright = true;
try { await import('playwright-core'); } catch { hasPlaywright = false; }
const chrome = hasPlaywright ? await browserPath() : null;
const skip = !hasPlaywright ? 'playwright-core not installed' : !chrome ? 'no Chrome/Chromium found (broizer install --browser)' : false;

// A Chromium nobody but this test owns: headless, temp profile, a free
// debugging port on loopback. --no-sandbox as Playwright's own launches use.
async function externalChromium(t) {
  const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${tmpDir('tt-ext-chrome')}`,
    '--no-first-run', '--no-default-browser-check', '--no-sandbox', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => proc.kill('SIGKILL'));
  const ws = await new Promise((resolve, reject) => {
    let err = '';
    proc.stderr.on('data', (d) => { err += d; const m = /DevTools listening on (ws:\S+)/.exec(err); if (m) resolve(m[1]); });
    proc.once('exit', (c) => reject(new Error(`chromium exited (${c}): ${err.slice(0, 500)}`)));
  });
  const url = `http://127.0.0.1:${new URL(ws).port}`;
  const alive = async () => proc.exitCode === null && proc.signalCode === null && (await fetch(url + '/json/version').then((r) => r.ok).catch(() => false));
  const targets = async () => (await (await fetch(url + '/json/list')).json()).filter((x) => x.type === 'page');
  return { proc, url, alive, targets };
}

async function setup(t, browser) {
  process.env.BROIZER_HEADLESS = '1';
  const root = project(tmpDir('tt-prov'), 'shop', { browser });
  const d = await daemon();
  const demo = await startDemo(0, '127.0.0.1', d.base);
  const origin = `http://localhost:${demo.address().port}`;
  const a = await connectUnix(d.socket);
  t.after(async () => { a.close(); await d.close(); demo.close(); });
  await a.call('hello', { root, agent: 'claude@shop', browser });
  const b = (action, args = {}, session) => a.call('browser', { action, args, session });
  return { d, a, b, origin };
}

test('attach: drive a separately started Chromium; close leaves it running; a killed one is not reopened', { skip, timeout: 90000 }, async (t) => {
  const ext = await externalChromium(t);
  const { d, a, b, origin } = await setup(t, { provider: 'attach', url: ext.url });
  const before = (await ext.targets()).length;

  const nav = await b('goto', { url: origin + '/lab.html' });
  assert.match(nav.text, /### Page\n- URL: http:\/\/localhost:\d+\/lab\.html/);
  const s = d.browsers.sessions.get('shop');
  assert.equal(s.provider, 'attach');
  assert.equal(s.owned, false);
  assert.equal(s.headless, true, 'headless, read from the attached browser');

  // the same actions as with a launched browser
  const filled = await b('fill', { label: 'Email', text: 'ada@example.com' });
  assert.match(filled.text, /### Snapshot changes|no changes/);
  assert.match((await b('click', { role: 'button', name: 'Sign up' })).text, /Signed up ada@example.com/);
  assert.match((await b('snapshot')).text, /### Snapshot[\s\S]*button "Sign up" \[ref=e\d+\]/);
  assert.match((await b('click', { text: 'Delete account' })).text, /dialog: confirm "Really delete\?" -> accepted/);
  assert.match((await b('click', { text: 'Frame button' })).text, /found in frame/);

  // the overlay's init script ran, with this session's token
  const overlay = JSON.parse((await b('eval', { code: '() => ({ on: !!(window.__broizer && window.__broizer.installed), session: window.__broizer && window.__broizer.session })' })).text.split('\n').slice(1).join('\n'));
  assert.deepEqual(overlay, { on: true, session: 'shop' });
  assert.match((await b('tabs')).text, /^browser: attach\n\* \[0\] http:\/\/localhost/);
  assert.equal((await a.call('tabs.list', {})).sessions[0].provider, 'attach');
  assert.equal((await ext.targets()).length, before + 1, 'one tab of ours in the external browser');
  // the provider argument is honoured only by the call that opens a session
  assert.match((await b('goto', { url: origin + '/', provider: 'local' })).text, /provider=local ignored: session "shop" already runs on attach/);

  await b('close');
  assert.equal(await ext.alive(), true, 'the external browser is still running');
  assert.equal((await ext.targets()).length, before, 'our tab is gone, the browser\'s own is not');

  // attach again, then the browser dies: a clear error, no reopen
  await b('goto', { url: origin + '/' });
  ext.proc.kill('SIGKILL');
  await until(() => d.browsers.sessions.get('shop')?.crashed, 8000);
  await assert.rejects(b('snapshot'), /attached to \(http:\/\/127\.0\.0\.1:\d+\) is gone: it was closed or crashed\. broizer did not start that browser, so it cannot reopen it/);
  await assert.rejects(b('goto', { url: origin + '/' }), /could not attach to the browser at http:\/\/127\.0\.0\.1:\d+/);
});

// Real Kernel: needs a key; skipped (not failed) without one.
const kernelSkip = skip || (!process.env.KERNEL_API_KEY && 'KERNEL_API_KEY not set');
test('kernel: a real Kernel browser is created, driven, shown in tabs and deleted', { skip: kernelSkip, timeout: 120000 }, async (t) => {
  const { d, b } = await setup(t, { provider: 'kernel', headless: false, timeoutSeconds: 120 });
  d.browsers.env = process.env;
  const nav = await b('goto', { url: 'https://example.com/' });
  assert.match(nav.text, /Example Domain/);
  assert.match(nav.text, /browser: Kernel \S+/);
  const s = d.browsers.sessions.get('shop');
  const kt = (await b('tabs')).text;
  assert.match(kt, /^browser: kernel; live view: the human gets the link from `broizer status`/);
  assert.doesNotMatch(kt, /https:\/\/[^\s]*live/);   // the link carries Kernel's token: not for agents
  const id = s.remoteId;
  await b('close');
  const api = String(process.env.BROIZER_KERNEL_API || 'https://api.onkernel.com').replace(/\/+$/, '');
  const r = await fetch(`${api}/browsers/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${process.env.KERNEL_API_KEY}` } });
  assert.equal(r.status, 404, 'deleted on the Kernel side');
});
