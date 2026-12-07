// Playwright-backed browser control through the daemon (skipped without
// playwright-core or a Chrome/Chromium on the machine).
import test from 'node:test';
import assert from 'node:assert/strict';
import { findChrome } from '../src/browser.js';
import { connectUnix } from '../src/rpc.js';
import { startDemo } from '../examples/serve.mjs';
import { daemon, tmpDir, project, post, until } from './helpers.js';

let hasPlaywright = true;
try { await import('playwright-core'); } catch { hasPlaywright = false; }
const skip = !hasPlaywright ? 'playwright-core not installed' : !findChrome() ? 'no Chrome/Chromium found' : false;

test('browser: goto/snapshot refs, click/fill by ref, eval, console, screenshot, human pins, Stop', { skip, timeout: 60000 }, async (t) => {
  process.env.TELLTALE_HEADLESS = '1';
  const root = project(tmpDir('tt-browser'), 'shop');
  const d = await daemon();
  const demo = await startDemo(0, '127.0.0.1', d.base);
  const url = `http://localhost:${demo.address().port}/`;
  const a = await connectUnix(d.socket);
  t.after(async () => { a.close(); await d.close(); demo.close(); });
  await a.call('hello', { root, agent: 'claude@shop' });
  const b = (action, args = {}) => a.call('browser', { action, args });

  // a human comment already on the page shows up in the agent's snapshot
  await post(d.base, '/events', { events: [{ type: 'pin', comment: 'Make Save wider', url, selector: 'button[data-testid="save"]', tab: 't_h' }] }, { origin: new URL(url).origin });

  const nav = await b('goto', { url });
  assert.match(nav.text, /### Page\n- URL: http:\/\/localhost/);
  assert.match(nav.text, /button "Save changes" \[ref=e\d+\]/);
  assert.match(nav.text, /### Comments on this page[\s\S]*Make Save wider/);
  const ref = (re, text) => re.exec(text)[1];
  const box = ref(/textbox "Display name" \[ref=(e\d+)\]/, nav.text);
  await b('fill', { ref: box, text: 'Grace' });
  assert.match((await b('eval', { code: '() => document.querySelector("[name=display_name]").value' })).text, /Grace/);
  const clicked = await b('click', { ref: ref(/button "console.error" \[ref=(e\d+)\]/, nav.text) });
  assert.match(clicked.text, /New errors and warnings[\s\S]*Saving failed/);
  assert.doesNotMatch(clicked.text, /should-be-scrubbed/, 'console text is scrubbed');
  const shot = await b('screenshot');
  assert.ok(shot.image && Buffer.from(shot.image, 'base64').subarray(1, 4).toString() === 'PNG');
  await assert.rejects(b('click', {}), /needs a ref/);

  // pins created inside the agent's session belong to the agent's project
  const pushed = [];
  a.on('push', (e, x) => pushed.push([e, x]));
  await b('eval', { code: '() => window.__telltale.pin("From the session", document.querySelector("h1"))' });
  const [, created] = await until(() => pushed.find(([e]) => e === 'pin.created'));
  assert.equal(created.pin.project, root);

  // the human presses Stop on the strip
  assert.equal((await post(d.base, '/sessions/shop/stop', {}, { origin: new URL(url).origin })).status, 200);
  await assert.rejects(b('snapshot'), /pressed Stop/);
  await post(d.base, '/sessions/shop/resume', {}, { origin: new URL(url).origin });
  assert.match((await b('snapshot')).text, /### Snapshot/);
  assert.equal((await a.call('tabs.list', {})).sessions[0].name, 'shop');
  await b('close');
});
