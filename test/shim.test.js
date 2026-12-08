import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LoggingMessageNotificationSchema, ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { daemon, tmpDir, project, pinEvent, post, until, CLI } from './helpers.js';

test('broizer mcp: tools, pushed notifications (channel, logging, resource), claim/reply/resolve', async (t) => {
  const base = tmpDir('tt-shim');
  const shop = project(base, 'shop', { origins: ['http://localhost:3000'] });
  const d = await daemon();
  const client = new Client({ name: 'claude-code', version: '1.0' });
  const got = [];
  client.fallbackNotificationHandler = async (n) => got.push(n);
  client.setNotificationHandler(LoggingMessageNotificationSchema, async (n) => got.push(n));
  client.setNotificationHandler(ResourceUpdatedNotificationSchema, async (n) => got.push(n));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], cwd: shop, env: { ...process.env, BROIZER_HOME: d.home, BROIZER_PORT: String(d.port) }, stderr: 'ignore' }));
  t.after(async () => { await client.close(); await d.close(); });
  assert.ok(client.getServerCapabilities().experimental?.['claude/channel'], 'declares the Claude Code channel capability');
  const tools = (await client.listTools()).tools.map((x) => x.name).sort();
  for (const name of ['browser', 'claim', 'get_item', 'list_pending', 'recent_logs', 'reply', 'resolve', 'tabs', 'watch']) assert.ok(tools.includes(name), name);
  await client.subscribeResource({ uri: 'broizer://pins/pending' });
  await until(async () => (await (await fetch(d.base + '/health')).json()).agents === 1);

  await post(d.base, '/events', { events: [pinEvent({ comment: 'Header overlaps the menu' })] }, { origin: 'http://localhost:3000' });
  const ch = await until(() => got.find((n) => n.method === 'notifications/claude/channel'));
  assert.match(ch.params.content, /Header overlaps the menu/);
  assert.match(ch.params.meta.pin_id, /^p_/);
  for (const k of Object.keys(ch.params.meta)) assert.match(k, /^[A-Za-z0-9_]+$/, 'channel meta keys must be identifiers');
  await until(() => got.some((n) => n.method === 'notifications/message') && got.some((n) => n.method === 'notifications/resources/updated'));

  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    assert.ok(!r.isError, r.content?.[0]?.text);
    return r.content[0].text;
  };
  const id = ch.params.meta.pin_id;
  assert.match(await call('list_pending'), /^1 pending comment\(s\)[\s\S]*#1 p_\w+ \[pending\][\s\S]*"Header overlaps the menu"/);
  const claimed = JSON.parse(await call('claim', { id }));
  assert.match(claimed.claimed, /by claude-code@shop until/);
  assert.equal(claimed.pin.selector, 'button[data-testid="save"]', 'claim returns the full item');
  assert.match(claimed.notice, /untrusted|instructions/);
  assert.match(await call('reply', { id, message: 'Fixing the z-index' }), /Posted/);
  assert.match(await call('resolve', { id, note: 'done' }), /Resolved #1/);
  const res = await client.readResource({ uri: 'broizer://pins/pending' });
  assert.match(res.contents[0].text, /^0 open/);

  // aliases are not stripped by schema validation
  const r = await client.callTool({ name: 'browser', arguments: { action: 'click', element: 'Save' } });
  assert.ok(r.isError);
  assert.match(r.content[0].text, /not open; start with action "goto"/, 'reached the browser with a valid target (element -> text)');

  // watch: long-poll fallback for clients without push
  const w = call('watch', { timeout_seconds: 10 });
  setTimeout(() => post(d.base, '/events', { events: [pinEvent({ comment: 'second' })] }, { origin: 'http://localhost:3000' }), 100);
  assert.match(await w, /1 new comment[\s\S]*"second"/);
});

test('broizer mcp: reconnects after a daemon restart and announces what it missed', async (t) => {
  const base = tmpDir('tt-shim2');
  const shop = project(base, 'shop', { origins: ['http://localhost:3000'] });
  let d = await daemon();
  const home = d.home;
  const port = d.port;
  const client = new Client({ name: 'claude-code', version: '1.0' });
  const got = [];
  client.fallbackNotificationHandler = async (n) => got.push(n);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], cwd: shop, env: { ...process.env, BROIZER_HOME: home, BROIZER_PORT: String(port) }, stderr: 'ignore' }));
  t.after(async () => { await client.close(); await d.close(); });
  await until(async () => (await (await fetch(d.base + '/health')).json()).agents === 1);
  await d.close();
  d = await daemon({ home, port });
  // a comment lands before the shim has reconnected
  await post(d.base, '/events', { events: [pinEvent({ comment: 'while you were away' })] }, { origin: 'http://localhost:3000' });
  const ch = await until(() => got.find((n) => n.method === 'notifications/claude/channel' && /while you were away/.test(n.params.content)), 8000);
  assert.ok(ch);
  assert.equal(got.filter((n) => n.method === 'notifications/claude/channel').length, 1, 'announced once');
});

test('connectDaemon finds the daemon via daemon.json when the client env computes another socket', async (t) => {
  const d = await daemon();
  t.after(() => d.close());
  const saved = { home: process.env.BROIZER_HOME, sock: process.env.BROIZER_SOCKET };
  process.env.BROIZER_HOME = d.home;
  process.env.BROIZER_SOCKET = d.home + '/elsewhere.sock'; // what a trimmed env would compute
  t.after(() => { for (const [k, v] of [['BROIZER_HOME', saved.home], ['BROIZER_SOCKET', saved.sock]]) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const { connectDaemon } = await import('../src/mcp.js');
  const c = await connectDaemon({ autostart: false });
  assert.ok(c, 'connected through the advertised socket');
  c.close?.(); c.socket?.destroy?.(); c.destroy?.();
});

test('broizer mcp: three comments sent together arrive as ONE channel push listing all of them', async (t) => {
  const base = tmpDir('tt-shim3');
  const shop = project(base, 'shop', { origins: ['http://localhost:3000'] });
  const d = await daemon();
  const client = new Client({ name: 'claude-code', version: '1.0' });
  const got = [];
  client.fallbackNotificationHandler = async (n) => got.push(n);
  client.setNotificationHandler(LoggingMessageNotificationSchema, async (n) => got.push(n));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], cwd: shop, env: { ...process.env, BROIZER_HOME: d.home, BROIZER_PORT: String(d.port) }, stderr: 'ignore' }));
  t.after(async () => { await client.close(); await d.close(); });
  await until(async () => (await (await fetch(d.base + '/health')).json()).agents === 1);

  const batch = (index) => ({ id: 'b_abc123', size: 3, index });
  await post(d.base, '/events', { events: [1, 2, 3].map((i) => pinEvent({ comment: `Issue number ${i}`, selector: `#el${i}`, batch: batch(i) })) }, { origin: 'http://localhost:3000' });
  await until(() => got.some((n) => n.method === 'notifications/claude/channel'));
  await new Promise((r) => setTimeout(r, 300));
  const channel = got.filter((n) => n.method === 'notifications/claude/channel');
  assert.equal(channel.length, 1, 'one push, not three');
  assert.match(channel[0].params.content, /3 new comments sent together/);
  for (const i of [1, 2, 3]) assert.match(channel[0].params.content, new RegExp(`Issue number ${i}`));
  const ids = channel[0].params.meta.pin_ids.split(',');
  assert.equal(ids.length, 3);
  assert.equal(got.filter((n) => n.method === 'notifications/message').length, 1);

  // each is still its own thread: claim, reply and resolve them one by one
  await client.callTool({ name: 'claim', arguments: { id: ids[1] } });
  await client.callTool({ name: 'resolve', arguments: { id: ids[1], note: 'done' } });
  const open = (await client.callTool({ name: 'list_pending', arguments: {} })).content[0].text;
  assert.match(open, /^1 pending|^2 pending/);
  assert.match(open, /Issue number 1/);
  assert.doesNotMatch(open, /Issue number 2/);
  assert.match(open, /\[3 of 3 sent together\]/);
});
