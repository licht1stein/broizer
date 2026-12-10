// Helpers for the end-to-end smoke test: ports, child processes, a tiny CDP
// client (the "human" browser), and MCP stdio agents.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LoggingMessageNotificationSchema, ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CLI = path.join(ROOT, 'src', 'cli.js');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const cleanups = [];

export function freePort() {
  return new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
}

export async function findChrome() {
  for (const c of [process.env.CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']) if (c && fs.existsSync(c)) return c;
  try { return execFileSync('which', ['google-chrome'], { encoding: 'utf8' }).trim(); } catch {}
  // No system Chrome (Linux arm64): Playwright's downloaded Chromium.
  try { const p = (await import('playwright-core')).chromium.executablePath(); if (p && fs.existsSync(p)) return p; } catch {}
  return null;
}

export function child(cmd, args, opts = {}) {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  p.out = '';
  p.stdout.on('data', (d) => (p.out += d));
  p.stderr.on('data', (d) => (p.out += d));
  cleanups.push(() => p.kill('SIGTERM'));
  return p;
}

export async function until(fn, ms = 8000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await sleep(60);
  }
}

export async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } };
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, (msg) => (msg.error ? rej(new Error(method + ': ' + msg.error.message)) : res(msg.result))); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('page: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  const key = async (k, code, vk, modifiers = 0, text) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers, text });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers });
  };
  const click = async (x, y) => { for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); };
  const shot = async (file) => { const { data } = await send('Page.captureScreenshot', { format: 'png' }); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.from(data, 'base64')); };
  return { send, evaluate, key, click, shot, close: () => ws.close() };
}

export async function humanBrowser(work, width = 1280, height = 820, profile = 'human-chrome') {
  const chrome = await findChrome();
  if (!chrome) return null;
  const port = await freePort();
  const p = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--hide-scrollbars', `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(work, profile)}`, `--window-size=${width},${height}`, 'about:blank'], { stdio: 'ignore' });
  cleanups.push(() => p.kill('SIGKILL'));
  const targets = await until(async () => { try { const t = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); return t.some((x) => x.type === 'page') && t; } catch { return null; } }, 10000, 'chrome');
  const page = await cdp(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  cleanups.push(() => page.close());
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
  return page;
}

// An MCP agent: the SDK client spawning `broizer mcp` in a project dir,
// recording every pushed notification.
export async function agent(name, cwd, env) {
  const client = new Client({ name, version: '1.0' });
  const pushed = [];
  client.fallbackNotificationHandler = async (n) => { pushed.push({ method: n.method, params: n.params, at: Date.now() }); };
  client.setNotificationHandler(LoggingMessageNotificationSchema, async (n) => { pushed.push({ method: n.method, params: n.params, at: Date.now() }); });
  client.setNotificationHandler(ResourceUpdatedNotificationSchema, async (n) => { pushed.push({ method: n.method, params: n.params, at: Date.now() }); });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], cwd, env: { ...process.env, BROIZER_NO_CLIENT_WAKE: '1', ...env }, stderr: 'pipe' }));
  cleanups.push(() => client.close());
  const call = async (tool, args = {}) => {
    const r = await client.callTool({ name: tool, arguments: args });
    const text = r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    if (r.isError) throw new Error(`${tool}: ${text}`);
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { text, json, content: r.content };
  };
  return { client, pushed, call };
}

export function project(base, name, extra = {}) {
  const dir = path.join(base, name);
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  if (extra.config) fs.writeFileSync(path.join(dir, '.broizer.json'), JSON.stringify(extra.config));
  return dir;
}

export const tmp = (p = 'broizer-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
