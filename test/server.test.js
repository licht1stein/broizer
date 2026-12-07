import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startCollector, pinEvent, postEvents, tmpDir, ROOT } from './helpers.js';

const parse = (res) => JSON.parse(res.content[0].text);

async function mcpHttp(url, headers = {}) {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  return client;
}

test('serves the client script and health', async (t) => {
  const c = await startCollector();
  t.after(() => c.close());
  const js = await fetch(c.url + '/__telltale/telltale.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
  assert.match(await js.text(), /telltale browser client/);
  const h = await (await fetch(c.url + '/__telltale/health')).json();
  assert.equal(h.ok, true);
});

test('ingest: accepts text/plain JSON batches, returns pin ids, writes .feedback', async (t) => {
  const c = await startCollector();
  t.after(() => c.close());
  const r = await postEvents(c.url, [pinEvent(), { type: 'console', level: 'error', message: 'x', tab: 't_test' }]);
  assert.equal(r.status, 200);
  assert.equal(r.body.accepted, 2);
  assert.equal(r.body.pins.length, 1);
  assert.ok(fs.existsSync(path.join(c.store.dir, 'pins', r.body.pins[0] + '.json')));
});

test('ingest: origin policy (loopback ok, foreign origin refused, allow-list honoured)', async (t) => {
  const c = await startCollector();
  const d = await startCollector({ allowOrigins: ['https://app.example.test'] });
  t.after(() => Promise.all([c.close(), d.close()]));
  assert.equal((await postEvents(c.url, [pinEvent()], { origin: 'http://localhost:3000' })).status, 200);
  assert.equal((await postEvents(c.url, [pinEvent()], { origin: 'https://evil.example' })).status, 403);
  assert.equal((await postEvents(d.url, [pinEvent()], { origin: 'https://app.example.test' })).status, 200);
  assert.equal((await postEvents(d.url, [pinEvent()], { origin: 'http://localhost:3000' })).status, 403);
  const pre = await fetch(c.url + '/__telltale', { method: 'OPTIONS', headers: { origin: 'http://localhost:5173' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'http://localhost:5173');
});

test('DNS rebinding guard: non-loopback Host is refused', async (t) => {
  const c = await startCollector();
  t.after(() => c.close());
  const http = await import('node:http');
  const status = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: c.port, path: '/__telltale/health', headers: { host: 'attacker.example:7777' } }, (res) => { res.resume(); resolve(res.statusCode); });
  });
  assert.equal(status, 421);
});

test('token: required on ingest, page pin lookup, API and MCP', async (t) => {
  const c = await startCollector({ token: 's3cret-token' });
  t.after(() => c.close());
  assert.equal((await postEvents(c.url, [pinEvent()])).status, 401);
  const ok = await fetch(c.url + '/__telltale', { method: 'POST', body: JSON.stringify({ token: 's3cret-token', events: [pinEvent()] }) });
  assert.equal(ok.status, 200);
  assert.equal((await fetch(c.url + '/__telltale/api/pins')).status, 401);
  assert.equal((await fetch(c.url + '/__telltale/api/pins', { headers: { authorization: 'Bearer s3cret-token' } })).status, 200);
  await assert.rejects(mcpHttp(c.url + '/__telltale/mcp'));
  const client = await mcpHttp(c.url + '/__telltale/mcp', { authorization: 'Bearer s3cret-token' });
  assert.equal(parse(await client.callTool({ name: 'list_pending', arguments: {} })).count, 1);
  await client.close();
});

test('agent endpoints refuse browser-originated requests', async (t) => {
  const c = await startCollector();
  t.after(() => c.close());
  assert.equal((await fetch(c.url + '/__telltale/api/pins', { headers: { origin: 'http://localhost:3000' } })).status, 403);
  assert.equal((await fetch(c.url + '/__telltale/api/pins', { headers: { 'sec-fetch-site': 'same-origin' } })).status, 403);
  assert.equal((await fetch(c.url + '/__telltale/mcp', { method: 'POST', headers: { origin: 'http://127.0.0.1:' + c.port }, body: '{}' })).status, 403);
});

test('page pin lookup returns status and replies for known ids only', async (t) => {
  const c = await startCollector();
  t.after(() => c.close());
  const { body } = await postEvents(c.url, [pinEvent(), pinEvent({ comment: 'second' })]);
  await c.store.reply({ id: body.pins[0], agent: 'alice', message: 'On it' });
  const r = await (await fetch(c.url + '/__telltale/pins?ids=' + body.pins[0])).json();
  assert.equal(r.pins.length, 1);
  assert.equal(r.pins[0].replies[0].message, 'On it');
});

test('HTTP agent API: list, get, claim, resolve', async (t) => {
  const c = await startCollector();
  t.after(() => c.close());
  const { body } = await postEvents(c.url, [pinEvent()]);
  const id = body.pins[0];
  const list = await (await fetch(c.url + '/__telltale/api/pins')).json();
  assert.match(list.notice, /untrusted/);
  assert.equal(list.pins[0].id, id);
  const post = (route, b) => fetch(c.url + '/__telltale/api/' + route, { method: 'POST', body: JSON.stringify(b) });
  assert.equal((await post('claim', { agent: 'curl-agent' })).status, 200);
  assert.equal((await post('claim', { id, agent: 'other' })).status, 409);
  assert.equal((await post('resolve', { id, agent: 'curl-agent', note: 'done' })).status, 200);
  assert.equal((await (await fetch(c.url + '/__telltale/api/pins/' + id)).json()).pin.status, 'resolved');
});

test('MCP over streamable HTTP: full pin workflow plus watch and logs', async (t) => {
  const c = await startCollector();
  t.after(() => c.close());
  const client = await mcpHttp(c.url + '/__telltale/mcp');
  t.after(() => client.close());
  const names = (await client.listTools()).tools.map((x) => x.name).sort();
  assert.deepEqual(names, ['claim', 'get_item', 'list_pending', 'recent_logs', 'release', 'reply', 'resolve', 'watch']);

  const watching = client.callTool({ name: 'watch', arguments: { timeout_seconds: 10 } });
  await new Promise((r) => setTimeout(r, 300));
  await postEvents(c.url, [{ type: 'network', method: 'POST', url: '/api/save', status: 500, tab: 't_test' }, pinEvent()]);
  const w = parse(await watching);
  assert.equal(w.timed_out, false);
  const id = w.pins[0].id;

  assert.equal(parse(await client.callTool({ name: 'list_pending', arguments: {} })).count, 1);
  const claimed = parse(await client.callTool({ name: 'claim', arguments: { agent: 'mcp-a' } }));
  assert.equal(claimed.pin.id, id);
  const denied = await client.callTool({ name: 'claim', arguments: { id, agent: 'mcp-b' } });
  assert.equal(denied.isError, true);
  const item = parse(await client.callTool({ name: 'get_item', arguments: { id } }));
  assert.match(item.notice, /untrusted/i);
  assert.equal(item.context[0].status, 500);
  const logs = parse(await client.callTool({ name: 'recent_logs', arguments: { kinds: ['network'] } }));
  assert.equal(logs.count, 1);
  await client.callTool({ name: 'reply', arguments: { id, agent: 'mcp-a', message: 'Fixing the label width' } });
  const res = parse(await client.callTool({ name: 'resolve', arguments: { id, agent: 'mcp-a', note: 'Done' } }));
  assert.equal(res.pin.status, 'resolved');
});

test('MCP over stdio shares the same .feedback directory', async (t) => {
  const dir = path.join(tmpDir(), '.feedback');
  const c = await startCollector({ dir });
  t.after(() => c.close());
  const { body } = await postEvents(c.url, [pinEvent()]);
  const client = new Client({ name: 'stdio-test', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'collector', 'cli.js'), 'mcp', '--dir', dir, '--agent', 'stdio-agent'] }));
  t.after(() => client.close());
  const list = parse(await client.callTool({ name: 'list_pending', arguments: {} }));
  assert.equal(list.pins[0].id, body.pins[0]);
  const claim = parse(await client.callTool({ name: 'claim', arguments: {} }));
  assert.equal(claim.pin.claimed_by, 'stdio-agent');
  assert.equal(c.store.readPin(body.pins[0]).claimed_by, 'stdio-agent');
});

test('--on-pin runs with pin env vars, and is skipped while an agent watches', async (t) => {
  const dir = tmpDir();
  const outFile = path.join(dir, 'hook.txt');
  const c = await startCollector({ onPin: `echo "$TELLTALE_PIN_ID $TELLTALE_PIN_COUNT" >> ${JSON.stringify(outFile)}` });
  t.after(() => c.close());
  const { body } = await postEvents(c.url, [pinEvent({ comment: '$(touch /tmp/telltale-pwned) `id`' })]);
  for (let i = 0; i < 50 && !fs.existsSync(outFile); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(fs.readFileSync(outFile, 'utf8').trim(), body.pins[0] + ' 1');

  const watch = c.store.waitForPins({ timeoutMs: 3000, pollMs: 50 });
  await postEvents(c.url, [pinEvent()]);
  await watch;
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fs.readFileSync(outFile, 'utf8').trim().split('\n').length, 1);
});
