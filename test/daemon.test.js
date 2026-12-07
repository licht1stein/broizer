import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { connectUnix } from '../src/rpc.js';
import { daemon, tmpDir, project, pinEvent, post, until } from './helpers.js';

const LOCAL = { origin: 'http://localhost:3000' };

test('HTTP: Host check, origin policy, install key, script, health', async (t) => {
  const d = await daemon();
  t.after(() => d.close());
  assert.equal((await fetch(d.base + '/health')).status, 200);
  const js = await fetch(d.base + '/t.js');
  assert.match(js.headers.get('content-type'), /javascript/);
  assert.match(await js.text(), /telltale/);
  assert.equal((await post(d.base, '/events', { events: [pinEvent()] }, LOCAL)).status, 200, 'loopback origin ok');
  assert.equal((await post(d.base, '/events', { events: [pinEvent()] }, { origin: 'https://evil.test' })).status, 403);
  assert.equal((await post(d.base, '/events', { events: [pinEvent()] }, { origin: 'null' })).status, 403);
  assert.equal((await post(d.base, '/events?k=test-secret-123', { events: [pinEvent({ url: 'https://app.test/' })] }, { origin: 'https://app.test' })).status, 200, 'non-loopback with key ok');
  // DNS rebinding: a foreign Host header is refused
  const status = await new Promise((r) => http.get({ host: '127.0.0.1', port: d.port, path: '/health', headers: { host: 'attacker.test' } }, (res) => { res.resume(); r(res.statusCode); }));
  assert.equal(status, 421);
  const land = await (await fetch(d.base + '/')).text();
  assert.match(land, /javascript:/, 'landing page has the bookmarklet');
});

test('HTTP: pins are scoped to the page origin; human reply/resolve/reopen', async (t) => {
  const d = await daemon();
  t.after(() => d.close());
  const { body } = await post(d.base, '/events', { events: [pinEvent()] }, LOCAL);
  const id = body.pins[0].id;
  assert.equal(body.pins[0].project, undefined, 'local paths are not exposed to pages');
  const mine = await (await fetch(d.base + '/pins', { headers: LOCAL })).json();
  assert.equal(mine.pins.length, 1);
  const other = await (await fetch(d.base + '/pins', { headers: { origin: 'http://localhost:4000' } })).json();
  assert.equal(other.pins.length, 0);
  assert.equal((await post(d.base, `/pins/${id}/reply`, { message: 'hi' }, { origin: 'http://localhost:4000' })).status, 404, 'other origins cannot touch it');
  assert.equal((await post(d.base, `/pins/${id}/reply`, { message: 'more detail' }, LOCAL)).body.pin.thread.length, 2);
  assert.equal((await post(d.base, `/pins/${id}/resolve`, {}, LOCAL)).body.pin.status, 'resolved');
  assert.equal((await post(d.base, `/pins/${id}/reopen`, {}, LOCAL)).body.pin.status, 'pending');
});

test('SSE pushes pin updates to pages of that origin', async (t) => {
  const d = await daemon();
  t.after(() => d.close());
  const got = [];
  const req = http.get({ host: '127.0.0.1', port: d.port, path: '/live?tab=t_test1', headers: LOCAL }, (res) => res.on('data', (c) => got.push(String(c))));
  t.after(() => req.destroy());
  await until(() => got.join('').includes('"agents"'));
  await post(d.base, '/events', { events: [pinEvent({ comment: 'live!' })] }, LOCAL);
  await until(() => got.join('').includes('live!'));
});

test('socket: two projects get only their own pins; inbox goes to everyone; claim adopts', async (t) => {
  const base = tmpDir('tt-two');
  const shop = project(base, 'shop');
  const blog = project(base, 'blog');
  const d = await daemon({ cwdForPort: (p) => (p === 3000 ? path.join(shop, 'web') : null) });
  t.after(() => d.close());
  const a = await connectUnix(d.socket);
  const b = await connectUnix(d.socket);
  t.after(() => { a.close(); b.close(); });
  await a.call('hello', { root: shop, agent: 'claude@shop' });
  await b.call('hello', { root: blog, agent: 'codex@blog', origins: ['http://localhost:4000'] });
  const pa = [], pb = [];
  a.on('push', (e, x) => pa.push([e, x]));
  b.on('push', (e, x) => pb.push([e, x]));
  await post(d.base, '/events', { events: [pinEvent({ comment: 'shop pin' })] }, { origin: 'http://127.0.0.1:3000' });
  await post(d.base, '/events', { events: [pinEvent({ comment: 'blog pin', url: 'http://localhost:4000/' })] }, { origin: 'http://localhost:4000' });
  await post(d.base, '/events?k=test-secret-123', { events: [pinEvent({ comment: 'stray', url: 'https://x.test/' })] }, { origin: 'https://x.test' });
  await until(() => pa.length >= 2 && pb.length >= 2);
  assert.deepEqual(pa.map(([, x]) => x.pin.comment), ['shop pin', 'stray']);
  assert.deepEqual(pb.map(([, x]) => x.pin.comment), ['blog pin', 'stray']);
  const list = await a.call('pins.list', {});
  assert.match(list.notice, /untrusted/i);
  const stray = list.pins.find((p) => p.comment === 'stray');
  const c = await b.call('pins.claim', { id: stray.id });
  assert.equal(c.pin.project, blog);
  assert.ok(!(await a.call('pins.list', {})).pins.some((p) => p.id === stray.id), 'adopted pin leaves the other agent\'s view');
  const info = await a.call('info', {});
  assert.equal(info.agents.length, 2);
  assert.ok(fs.existsSync(path.join(shop, '.feedback', 'PENDING.md')));
});

test('socket: hook.wait resolves on a new pin, newer waiter supersedes, timeout', async (t) => {
  const base = tmpDir('tt-wait');
  const shop = project(base, 'shop', { origins: ['http://localhost:3000'] });
  const d = await daemon();
  t.after(() => d.close());
  const a = await connectUnix(d.socket);
  t.after(() => a.close());
  await a.call('hello', { root: shop, role: 'hook' });
  const first = a.call('hook.wait', { session: 's1', root: shop });
  const second = a.call('hook.wait', { session: 's1', root: shop });
  assert.deepEqual(await first, { superseded: true });
  await post(d.base, '/events', { events: [pinEvent({ comment: 'wake up' })] }, LOCAL);
  assert.equal((await second).pins[0].comment, 'wake up');
  assert.deepEqual(await a.call('hook.wait', { session: 's2', root: shop, timeout_ms: 50 }), { timeout: true });
});

test('socket: live-tab commands need the human to switch control on', async (t) => {
  const d = await daemon();
  t.after(() => d.close());
  const a = await connectUnix(d.socket);
  t.after(() => a.close());
  await a.call('hello', { root: tmpDir('tt-p') });
  const got = [];
  const req = http.get({ host: '127.0.0.1', port: d.port, path: '/live?tab=t_tab01', headers: LOCAL }, (res) => res.on('data', (c) => got.push(String(c))));
  t.after(() => req.destroy());
  await until(() => got.length);
  await post(d.base, '/tabs/t_tab01', { url: 'http://localhost:3000/', title: 'x', control: false }, LOCAL);
  await assert.rejects(a.call('browser', { tab: 't_tab01', action: 'snapshot' }), /not allowed agent control/);
  await post(d.base, '/tabs/t_tab01', { url: 'http://localhost:3000/', control: true }, LOCAL);
  const res = a.call('browser', { tab: 't_tab01', action: 'snapshot' });
  const cmd = await until(() => { const m = /"type":"cmd","id":"(c_[a-z0-9]+)"/.exec(got.join('')); return m && m[1]; });
  assert.equal((await post(d.base, `/cmd/${cmd}`, { ok: true, result: '- button "Go" [ref=e1]' }, { origin: 'http://localhost:9999' })).status, 404, 'only the tab\'s origin can answer');
  await post(d.base, `/cmd/${cmd}`, { ok: true, result: '- button "Go" [ref=e1]' }, LOCAL);
  assert.match((await res).text, /ref=e1/);
});
