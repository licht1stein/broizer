// End-to-end smoke test, run with `npm run smoke`.
//  1. start the demo app (tiny static server)
//  2. start the real CLI in proxy mode in front of it
//  3. fetch a page through the proxy and check the script was injected
//  4. POST sample events like the browser would
//  5. if Chrome is installed: load the page headless, trigger console/network/
//     error events and create a pin through the real UI (mouse + keyboard via CDP)
//  6. read everything back via MCP (HTTP and stdio, using the SDK client)
//     and straight from the .feedback directory
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startDemo } from '../../examples/serve.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'collector', 'cli.js');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'telltale-smoke-'));
const dir = path.join(work, '.feedback');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (m) => console.log('\u2713 ' + m);
const cleanups = [];

async function freePort() {
  const net = await import('node:net');
  return new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
}

function findChrome() {
  for (const c of [process.env.CHROME, 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    if (!c) continue;
    try { execFileSync('which', [c], { stdio: 'ignore' }); return c; } catch {}
  }
  return null;
}

// Minimal CDP client over Node's built-in WebSocket.
async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, (msg) => (msg.error ? reject(new Error(method + ': ' + msg.error.message)) : resolve(msg.result)));
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evaluate = async (expr) => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.value;
  return { send, evaluate, close: () => ws.close() };
}

async function shot(page, name) {
  const out = process.env.TELLTALE_SCREENSHOTS;
  if (!out) return;
  fs.mkdirSync(out, { recursive: true });
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(out, name), Buffer.from(data, 'base64'));
}

async function browserPart(pageUrl) {
  const chrome = findChrome();
  if (!chrome) { console.log('- Chrome not found, skipping the real-browser part'); return null; }
  const port = await freePort();
  const proc = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(work, 'chrome')}`, '--window-size=1200,900', 'about:blank'], { stdio: 'ignore' });
  cleanups.push(() => proc.kill('SIGKILL'));
  let targets;
  for (let i = 0; i < 100; i++) {
    try { targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); if (targets.some((t) => t.type === 'page')) break; } catch {}
    await sleep(100);
  }
  const page = await cdp(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  cleanups.push(() => page.close());
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Page.navigate', { url: pageUrl });
  for (let i = 0; i < 100 && !(await page.evaluate('!!(window.__telltale && document.readyState === "complete")')); i++) await sleep(100);
  assert.equal(await page.evaluate('window.__telltale.version'), '0.1.0');
  step('Chrome loaded the page through the proxy and telltale started');

  for (const id of ['log-error', 'fetch-404', 'xhr-500', 'throw', 'reject']) await page.evaluate(`document.getElementById('${id}').click()`);
  await sleep(300);
  await page.evaluate('window.__telltale.flush()');

  // Real UI: hotkey to arm, mouse click on the Save button, type, Ctrl+Enter.
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: 1 | 8, key: 'T', code: 'KeyT', windowsVirtualKeyCode: 84 });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 1 | 8, key: 'T', code: 'KeyT', windowsVirtualKeyCode: 84 });
  const box = await page.evaluate('(() => { const r = document.querySelector("[data-testid=save]").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()');
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await page.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
  }
  await sleep(150);
  assert.equal(await page.evaluate('document.activeElement && document.activeElement.id'), '__telltale-host', 'comment box focused inside the shadow root');
  await page.send('Input.insertText', { text: 'The Save label is cut off, make the button wide enough for "Save changes".' });
  await shot(page, 'pin-popover.png');
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: 2, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  let ids = [];
  for (let i = 0; i < 50 && !ids.length; i++) { ids = JSON.parse(await page.evaluate('localStorage.getItem("telltale:pins") || "[]"')); await sleep(100); }
  assert.equal(ids.length, 1, 'pin created via the UI');
  const clickedThrough = await page.evaluate('document.activeElement === document.querySelector("[data-testid=save]")');
  assert.equal(clickedThrough, false, 'the page did not receive the picking click');
  step(`pinned the Save button through the real UI (hotkey, mouse click, typing, Ctrl+Enter): ${ids[0]}`);
  return { page, pinId: ids[0] };
}

async function main() {
  const appPort = await freePort();
  const tlPort = await freePort();
  const app = await startDemo(appPort);
  cleanups.push(() => { app.closeAllConnections(); app.close(); });

  const proc = spawn(process.execPath, [CLI, '--proxy', `http://127.0.0.1:${appPort}`, '--port', String(tlPort), '--dir', dir], { stdio: ['ignore', 'ignore', 'pipe'] });
  cleanups.push(() => proc.kill());
  let log = '';
  proc.stderr.on('data', (d) => (log += d));
  for (let i = 0; i < 100 && !log.includes('telltale collector on'); i++) await sleep(50);
  assert.match(log, /telltale collector on/);
  const base = `http://127.0.0.1:${tlPort}`;
  step(`collector running in proxy mode: ${base} -> http://127.0.0.1:${appPort}`);

  const html = await (await fetch(base + '/', { headers: { accept: 'text/html' } })).text();
  assert.match(html, /<head><script src="\/__telltale\/telltale\.js" data-telltale/);
  assert.match(html, /telltale demo/);
  step('HTML fetched through the proxy has the script injected after <head>');
  const script = await fetch(base + '/__telltale/telltale.js');
  assert.equal(script.status, 200);

  const posted = await (await fetch(base + '/__telltale', {
    method: 'POST',
    headers: { 'content-type': 'text/plain', origin: base },
    body: JSON.stringify({ events: [
      { type: 'console', level: 'error', message: 'curl says hi with Bearer abcdefghijklmnop', tab: 't_curl', page: base + '/' },
      { type: 'pin', comment: 'Sample pin posted by the smoke test', url: base + '/', selector: 'h1', tag: 'h1', text: 'telltale demo', tab: 't_curl' },
    ] }),
  })).json();
  assert.equal(posted.accepted, 2);
  step(`posted sample events: ${JSON.stringify(posted)}`);

  const browser = await browserPart(base + '/');

  // MCP over HTTP
  const http = new Client({ name: 'smoke-http', version: '0' });
  await http.connect(new StreamableHTTPClientTransport(new URL(base + '/__telltale/mcp')));
  const call = async (c, name, args = {}) => JSON.parse((await c.callTool({ name, arguments: args })).content[0].text);
  const pending = await call(http, 'list_pending');
  const expectPins = browser ? 2 : 1;
  assert.equal(pending.count, expectPins);
  step(`MCP/HTTP list_pending: ${pending.pins.map((p) => `${p.id} "${p.comment.slice(0, 40)}"`).join('; ')}`);

  const logs = await call(http, 'recent_logs', { limit: 100 });
  assert.doesNotMatch(JSON.stringify(logs), /abcdefghijklmnop|abc123|should-be-scrubbed/);
  if (browser) {
    const kinds = new Set(logs.events.map((e) => `${e.type}:${e.kind || e.level || e.api || ''}`));
    for (const k of ['console:error', 'network:fetch', 'network:xhr', 'error:error', 'error:unhandledrejection']) assert.ok(kinds.has(k), 'missing ' + k + ' in ' + [...kinds]);
  }
  step(`MCP/HTTP recent_logs: ${logs.count} events, secrets scrubbed`);

  // MCP over stdio, as a second agent
  const stdio = new Client({ name: 'smoke-stdio', version: '0' });
  await stdio.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', '--dir', dir] }));
  if (browser) {
    const claimed = await call(stdio, 'claim', { id: browser.pinId, agent: 'stdio-agent' });
    assert.equal(claimed.pin.claimed_by, 'stdio-agent');
    const item = await call(stdio, 'get_item', { id: browser.pinId });
    assert.equal(item.pin.selector, 'button[data-testid="save"]');
    assert.equal(item.pin.tag, 'button');
    assert.ok(item.pin.rect.width > 0);
    assert.ok(item.context.length >= 5, 'context logs from the same tab');
    const denied = await http.callTool({ name: 'claim', arguments: { id: browser.pinId, agent: 'http-agent' } });
    assert.equal(denied.isError, true);
    step(`MCP/stdio claim + get_item: selector ${item.pin.selector}, ${item.context.length} context events; second agent's claim refused`);
    await call(stdio, 'resolve', { id: browser.pinId, agent: 'stdio-agent', note: 'Set min-width on .save' });
    const shown = await browser.page.evaluate(`fetch('/__telltale/pins?ids=${browser.pinId}').then(r => r.json())`);
    assert.equal(shown.pins[0].status, 'resolved');
    assert.equal(shown.pins[0].replies[0].message, 'Set min-width on .save');
    step('resolved from stdio; the page sees status "resolved" and the agent note');
    if (process.env.TELLTALE_SCREENSHOTS) {
      const vp = await browser.page.evaluate('({ w: innerWidth, h: innerHeight })');
      await browser.page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: vp.w - 30, y: vp.h - 30, button: 'left', clickCount: 1 });
      await browser.page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: vp.w - 30, y: vp.h - 30, button: 'left', clickCount: 1 });
      await sleep(500);
      await shot(browser.page, 'pins-panel.png');
    }
  } else {
    const c = await call(stdio, 'claim', { agent: 'stdio-agent' });
    assert.equal(c.pin.claimed_by, 'stdio-agent');
    step('MCP/stdio claim worked');
  }

  // .feedback directory, for agents without MCP
  const files = fs.readdirSync(path.join(dir, 'pins')).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, expectPins);
  const lines = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n');
  const pendingMd = fs.readFileSync(path.join(dir, 'PENDING.md'), 'utf8');
  assert.match(pendingMd, /Sample pin posted by the smoke test/);
  step(`.feedback: ${files.length} pin files, ${lines.length} events.jsonl lines, PENDING.md lists open pins`);

  await http.close();
  await stdio.close();
  console.log('\nsmoke test passed');
}

main().then(
  () => { for (const c of cleanups.reverse()) try { c(); } catch {} process.exit(0); },
  (e) => { console.error('\nsmoke test FAILED:', e); for (const c of cleanups.reverse()) try { c(); } catch {} process.exit(1); }
);
