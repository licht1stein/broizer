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
  assert.match(await js.text(), /broizer/);
  assert.equal((await post(d.base, '/events', { events: [pinEvent()] }, LOCAL)).status, 200, 'loopback origin ok');
  const r127 = await fetch(d.base + '/pins', { headers: { origin: 'http://127.0.0.1:3000' } });
  assert.equal(r127.headers.get('access-control-allow-origin'), 'http://127.0.0.1:3000', 'CORS echoes the exact origin, not the normalized one');
  assert.equal((await post(d.base, '/events', { events: [pinEvent()] }, { origin: 'https://evil.test' })).status, 403);
  assert.equal((await post(d.base, '/events', { events: [pinEvent()] }, { origin: 'null' })).status, 403);
  assert.equal((await post(d.base, '/events', { events: [pinEvent({ url: 'https://app.test/' })] }, { origin: 'https://app.test', 'x-broizer-key': 'test-secret-123' })).status, 200, 'non-loopback with key (header) ok');
  assert.equal((await post(d.base, '/events?k=test-secret-123', { events: [pinEvent({ url: 'https://app.test/' })] }, { origin: 'https://app.test' })).status, 403, 'the key is never accepted from a URL');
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
  await post(d.base, '/events', { events: [pinEvent({ comment: 'stray', url: 'https://x.test/' })] }, { origin: 'https://x.test', 'x-broizer-key': 'test-secret-123' });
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
  // A comment that lands while the session is busy (no waiter) wakes the next wait at once.
  await post(d.base, '/events', { events: [pinEvent({ comment: 'while busy' })] }, LOCAL);
  assert.deepEqual((await a.call('hook.wait', { session: 's1', root: shop, timeout_ms: 2000 })).pins.map((p) => p.comment), ['while busy']);
  assert.deepEqual(await a.call('hook.wait', { session: 's1', root: shop, timeout_ms: 50 }), { timeout: true }, 'each pin wakes a session once');
});

test('socket: agent names are unique identities (two Claude sessions in one project)', async (t) => {
  const shop = project(tmpDir('tt-dup'), 'shop', { origins: ['http://localhost:3000'] });
  const d = await daemon();
  t.after(() => d.close());
  const a = await connectUnix(d.socket);
  const b = await connectUnix(d.socket);
  t.after(() => { a.close(); b.close(); });
  assert.equal((await a.call('hello', { root: shop, agent: 'claude-code@shop' })).agent, 'claude-code@shop');
  assert.equal((await b.call('hello', { root: shop, agent: 'claude-code@shop' })).agent, 'claude-code@shop#2');
  const { body } = await post(d.base, '/events', { events: [pinEvent()] }, LOCAL);
  const id = body.pins[0].id;
  assert.ok((await a.call('pins.claim', { id })).ok);
  const r = await b.call('pins.claim', { id });
  assert.equal(r.ok, false, 'the second session cannot take over the first one\'s claim');
  assert.match(r.error, /claimed by claude-code@shop until/);
  assert.equal((await b.call('pins.resolve', { id })).ok, false);
});

test('HTTP: tab ids are bound to their origin; SSE tickets; session-only stop', async (t) => {
  const d = await daemon();
  t.after(() => d.close());
  await post(d.base, '/tabs/t_bound1', { url: 'http://localhost:3000/', control: true }, LOCAL);
  assert.equal((await post(d.base, '/tabs/t_bound1', { url: 'https://evil.test/' }, { origin: 'https://evil.test', 'x-broizer-key': 'test-secret-123' })).status, 409);
  assert.equal(d.tabs.get('t_bound1').origin, 'http://localhost:3000');
  // keyed pages trade the key for a ticket bound to origin + tab
  const k = { origin: 'https://app.test', 'x-broizer-key': 'test-secret-123' };
  const { body } = await post(d.base, '/ticket', { tab: 't_app01' }, k);
  const sse = (pathq, origin) => new Promise((r) => http.get({ host: '127.0.0.1', port: d.port, path: pathq, headers: { origin } }, (res) => { r(res.statusCode); res.destroy(); }));
  assert.equal(await sse('/live?tab=t_app01', 'https://app.test'), 403, 'no ticket, no stream');
  assert.equal(await sse('/live?tab=t_app01&ticket=' + encodeURIComponent(body.ticket), 'https://app.test'), 200);
  assert.equal(await sse('/live?tab=t_other&ticket=' + encodeURIComponent(body.ticket), 'https://app.test'), 403, 'ticket is bound to the tab');
  assert.equal(await sse('/live?tab=t_app01&ticket=' + encodeURIComponent(body.ticket), 'https://evil.test'), 403, 'ticket is bound to the origin');
  assert.equal((await post(d.base, '/sessions/shop/stop', {}, LOCAL)).status, 403, 'only the session\'s pages can press Stop');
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

test('socket: comments left before a project is known are adopted when its agent says hello', async (t) => {
  const base = tmpDir('tt-adopt');
  const shop = project(base, 'shop', { origins: ['http://localhost:3000'] });
  const d = await daemon();
  t.after(() => d.close());
  const r = await post(d.base, '/events', { events: [pinEvent({ comment: 'early bird' })] }, LOCAL);
  assert.equal(r.status, 200);
  const a = await connectUnix(d.socket);
  t.after(() => a.close());
  const h = await a.call('hello', { root: shop, agent: 'claude-code@shop', origins: ['http://localhost:3000'] });
  assert.equal(h.open, 1);
  const pins = (await a.call('pins.list', { scope: 'mine' })).pins;
  assert.equal(pins[0].project, shop, 'no longer in the inbox');
  assert.equal((await a.call('info', {})).inbox, 0);
  await until(() => fs.existsSync(path.join(shop, '.feedback', 'PENDING.md')));
});

test('socket: goto for a page the human has open in a tab they let agents drive works in that tab, and stays there', async (t) => {
  const d = await daemon();
  t.after(() => d.close());
  const a = await connectUnix(d.socket);
  t.after(() => a.close());
  await a.call('hello', { root: tmpDir('tt-p') });
  const got = [];
  const req = http.get({ host: '127.0.0.1', port: d.port, path: '/live?tab=t_mine1', headers: LOCAL }, (res) => res.on('data', (c) => got.push(String(c))));
  t.after(() => req.destroy());
  await until(() => got.length);
  await post(d.base, '/tabs/t_mine1', { url: 'http://localhost:3000/seminars', control: true }, LOCAL);
  const cmds = () => [...got.join('').matchAll(/"type":"cmd","id":"(c_[a-z0-9]+)","action":"([a-z_]+)"/g)].map((m) => ({ id: m[1], action: m[2] }));
  const answer = async (n, result) => { const c = await until(() => cmds()[n]); await post(d.base, `/cmd/${c.id}`, { ok: true, result }, LOCAL); return c; };

  const same = a.call('browser', { action: 'goto', args: { url: 'http://127.0.0.1:3000/seminars' } });
  assert.equal((await answer(0, '- heading "Seminars" [ref=e1]')).action, 'snapshot', 'already on that page: look, do not reload');
  const r = await same;
  assert.match(r.text, /human's own tab t_mine1/);
  assert.match(r.text, /ref=e1/);

  const click = a.call('browser', { action: 'click', args: { ref: 'e1' } });
  assert.equal((await answer(1, 'clicked')).action, 'click', 'the next action without a tab goes to the same tab');
  assert.equal((await click).text, 'clicked');

  const other = a.call('browser', { action: 'goto', args: { url: 'http://localhost:3000/other' } });
  assert.equal((await answer(2, 'navigating')).action, 'goto', 'another page of the site: navigate the tab');
  await other;
});

test('socket: inbox comments on a localhost page are adopted by the project that serves it', async (t) => {
  const shop = project(tmpDir('tt-adopt2'), 'shop');
  const d = await daemon({ cwdForPort: (port) => (port === 3000 ? shop : null) });
  t.after(() => d.close());
  await post(d.base, '/events', { events: [pinEvent({ comment: 'before the agent' })] }, LOCAL);
  const a = await connectUnix(d.socket);
  t.after(() => a.close());
  const h = await a.call('hello', { root: shop, agent: 'pi@shop' });
  assert.equal(h.open, 1);
  assert.equal((await a.call('pins.list', { status: 'pending', scope: 'project' })).pins[0].project, shop);
});
