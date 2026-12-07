import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LoggingMessageNotificationSchema, ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { normalizeBrowserArgs, filterText } from '../src/mcp.js';
import { daemon, tmpDir, project, pinEvent, post, until, CLI } from './helpers.js';

test('Wire-style argument aliases and snapshot filter', () => {
  assert.deepEqual(normalizeBrowserArgs({ action: 'fill', element: 'e3', value: 'hi' }), { action: 'fill', ref: 'e3', text: 'hi' });
  assert.deepEqual(normalizeBrowserArgs({ action: 'select', ref: 'e1', values: ['a'] }), { action: 'select', ref: 'e1', value: ['a'] });
  assert.deepEqual(normalizeBrowserArgs({ selector: '[ref=e9]' }).ref, '[ref=e9]');
  assert.equal(normalizeBrowserArgs({ function: '() => 1' }).code, '() => 1');
  assert.equal(normalizeBrowserArgs({ full_page: true }).fullPage, true);
  const f = filterText('- a\n- button "Save" [ref=e2]\n- b', 'save');
  assert.match(f, /2: - button "Save"/);
  assert.match(filterText('- a', 'zzz'), /matched none/);
});

test('telltale mcp: tools, pushed notifications (channel, logging, resource), claim/reply/resolve', async (t) => {
  const base = tmpDir('tt-shim');
  const shop = project(base, 'shop', { origins: ['http://localhost:3000'] });
  const d = await daemon();
  const client = new Client({ name: 'claude-code', version: '1.0' });
  const got = [];
  client.fallbackNotificationHandler = async (n) => got.push(n);
  client.setNotificationHandler(LoggingMessageNotificationSchema, async (n) => got.push(n));
  client.setNotificationHandler(ResourceUpdatedNotificationSchema, async (n) => got.push(n));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], cwd: shop, env: { ...process.env, TELLTALE_HOME: d.home, TELLTALE_PORT: String(d.port) }, stderr: 'ignore' }));
  t.after(async () => { await client.close(); await d.close(); });
  assert.ok(client.getServerCapabilities().experimental?.['claude/channel'], 'declares the Claude Code channel capability');
  const tools = (await client.listTools()).tools.map((x) => x.name).sort();
  for (const name of ['browser', 'claim', 'get_item', 'list_pending', 'recent_logs', 'reply', 'resolve', 'tabs', 'watch']) assert.ok(tools.includes(name), name);
  await client.subscribeResource({ uri: 'telltale://pins/pending' });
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
    return JSON.parse(r.content[0].text);
  };
  const id = ch.params.meta.pin_id;
  assert.equal((await call('list_pending')).pins.length, 1);
  assert.equal((await call('claim', { id })).pin.claimed_by, 'claude-code@shop');
  await call('reply', { id, message: 'Fixing the z-index' });
  assert.equal((await call('resolve', { id, note: 'done' })).pin.status, 'resolved');
  const res = await client.readResource({ uri: 'telltale://pins/pending' });
  assert.match(res.contents[0].text, /"pins": \[\]/);

  // watch: long-poll fallback for clients without push
  const w = call('watch', { timeout_seconds: 10 });
  setTimeout(() => post(d.base, '/events', { events: [pinEvent({ comment: 'second' })] }, { origin: 'http://localhost:3000' }), 100);
  assert.equal((await w).pins[0].comment, 'second');
});
