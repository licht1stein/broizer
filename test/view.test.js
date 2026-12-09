// broizer view: pure helpers, route auth, ticket binding, and newest-frame-only
// delivery to a stalled reader (no browser: a fake session and CDP session).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { connectUnix } from '../src/rpc.js';
import { toViewport, remapMods, keyText, toCdp, inputBatch, Latest, newViewToken, MOD } from '../src/core/cast.js';
import { authorizeView } from '../src/core/policy.js';
import { daemon, tmpDir, post, until } from './helpers.js';

test('core/cast: coordinates, modifiers, key text, CDP mapping, batches', () => {
  assert.deepEqual(toViewport(0, 0, { width: 1280, height: 800 }), { x: 0, y: 0 });
  assert.deepEqual(toViewport(1, 1, { width: 1280, height: 800 }), { x: 1279, y: 799 });
  assert.deepEqual(toViewport(0.5, 0.25, { width: 1001, height: 401 }), { x: 500, y: 100 });
  assert.deepEqual(toViewport(-3, 9), { x: 0, y: 799 }, 'clamped into the viewport');
  assert.deepEqual(toViewport('x', null), { x: 0, y: 0 });

  assert.equal(remapMods(MOD.meta, { viewerMac: true }), MOD.ctrl, 'Cmd on a Mac viewer is Ctrl in a Linux browser');
  assert.equal(remapMods(MOD.meta | MOD.shift, { viewerMac: true, remoteMac: true }), MOD.meta | MOD.shift, 'Mac to Mac: unchanged');
  assert.equal(remapMods(MOD.meta, { viewerMac: false }), MOD.meta);
  assert.equal(remapMods(99), 15);

  assert.equal(keyText('a', 0), 'a');
  assert.equal(keyText('A', MOD.shift), 'A');
  assert.equal(keyText('a', MOD.ctrl), '', 'a shortcut, not text');
  assert.equal(keyText('@', MOD.alt), '@', 'AltGr / Option characters still type');
  assert.equal(keyText('Enter', 0), '\r');
  assert.equal(keyText('Backspace', 0), '');
  assert.equal(keyText('😀', 0), '😀');

  const vp = { viewport: { width: 1280, height: 800 } };
  const [[m, click]] = toCdp({ type: 'mouse', action: 'down', x: 0.5, y: 0.5, button: 'left', buttons: 1, clicks: 2 }, vp).cdp;
  assert.equal(m, 'Input.dispatchMouseEvent');
  assert.deepEqual(click, { type: 'mousePressed', x: 639.5, y: 399.5, button: 'left', buttons: 1, clickCount: 2, modifiers: 0 });
  assert.equal(toCdp({ type: 'mouse', action: 'move', x: 0, y: 0 }, vp).cdp[0][1].button, 'none');
  assert.equal(toCdp({ type: 'wheel', x: 0, y: 0, dy: 1e9 }, vp).cdp[0][1].deltaY, 5000);
  const key = (e) => toCdp({ type: 'key', ...e }).cdp[0][1];
  assert.deepEqual(key({ action: 'down', key: 'g', code: 'KeyG', keyCode: 71 }), { type: 'keyDown', key: 'g', code: 'KeyG', windowsVirtualKeyCode: 71, nativeVirtualKeyCode: 71, modifiers: 0, autoRepeat: false, location: 0, text: 'g', unmodifiedText: 'g' });
  assert.equal(key({ action: 'down', key: 'Backspace', code: 'Backspace', keyCode: 8 }).type, 'rawKeyDown');
  assert.equal(key({ action: 'down', key: 'Enter', code: 'Enter', keyCode: 13 }).text, '\r');
  assert.equal(key({ action: 'down', key: 'a', code: 'KeyA', keyCode: 65, mods: MOD.ctrl }).text, undefined);
  assert.equal(key({ action: 'down', key: 'a', code: 'KeyA', keyCode: 65, mods: MOD.meta }).modifiers, MOD.meta);
  assert.equal(toCdp({ type: 'key', action: 'down', key: 'a', code: 'KeyA', mods: MOD.meta }, { viewerMac: true }).cdp[0][1].modifiers, MOD.ctrl);
  assert.equal(key({ action: 'up', key: 'g', code: 'KeyG', keyCode: 71 }).type, 'keyUp');
  assert.deepEqual(toCdp({ type: 'text', text: 'pasted' }).cdp, [['Input.insertText', { text: 'pasted' }]]);
  assert.deepEqual(toCdp({ type: 'nav', action: 'reload' }), { nav: { action: 'reload' } });
  assert.deepEqual(toCdp({ type: 'nav', action: 'goto', url: 'http://localhost:3000/a' }), { nav: { action: 'goto', url: 'http://localhost:3000/a' } });
  for (const bad of [null, { type: 'cdp', method: 'Runtime.evaluate' }, { type: 'mouse', action: 'drag' }, { type: 'key', action: 'down' }, { type: 'text', text: 'x'.repeat(10001) },
    { type: 'nav', action: 'goto', url: 'javascript:alert(1)' }, { type: 'nav', action: 'goto', url: 'file:///etc/passwd' }, { type: 'nav', action: 'close' }]) {
    assert.throws(() => toCdp(bad), Error, JSON.stringify(bad));
  }

  assert.deepEqual(inputBatch({ type: 'text', text: 'a' }), [{ type: 'text', text: 'a' }], 'one event');
  assert.equal(inputBatch({ events: [{ type: 'nav', action: 'back' }, { type: 'nav', action: 'back' }] }).length, 2);
  assert.throws(() => inputBatch({}), /no input/);
  assert.throws(() => inputBatch({ events: Array(65).fill({ type: 'nav', action: 'back' }) }), /at most 64/);

  assert.match(newViewToken(crypto.randomBytes), /^bz_view_[A-Za-z0-9_-]{43}$/);
});

test('core/cast: Latest keeps one write in flight and only the newest held frame', () => {
  const l = new Latest();
  assert.equal(l.offer('f1'), 'f1', 'idle: write at once');
  assert.equal(l.offer('f2'), null, 'busy: held');
  assert.equal(l.offer('f3'), null);
  assert.equal(l.offer('f4'), null);
  assert.equal(l.dropped, 2, 'f2 and f3 were dropped, not queued');
  assert.equal(l.done(), 'f4', 'when the write finishes, the newest goes next');
  assert.equal(l.done(), null);
  assert.equal(l.busy, false);
  assert.equal(l.offer('f5'), 'f5');
});

test('policy: authorizeView takes only a view token, from the viewer\'s own origin', () => {
  const tokens = new Map([['bz_view_A', 'shop'], ['bz_view_B', 'blog']]);
  const host = '127.0.0.1:7717';
  assert.deepEqual(authorizeView({ host, key: 'bz_view_A', tokens }), { ok: true, session: 'shop' });
  assert.deepEqual(authorizeView({ origin: 'http://127.0.0.1:7717', host, key: 'bz_view_A', tokens }), { ok: true, session: 'shop' });
  assert.equal(authorizeView({ host, tokens }).ok, false, 'no token');
  assert.equal(authorizeView({ host, key: 'test-secret-123', tokens }).ok, false, 'the install key is not a view token');
  assert.equal(authorizeView({ origin: 'http://localhost:3000', host, key: 'bz_view_A', tokens }).ok, false, 'a loopback page is not the viewer');
  assert.equal(authorizeView({ origin: 'https://evil.test', host, key: 'bz_view_A', tokens }).ok, false);
  assert.match(authorizeView({ host, key: 'bz_view_A', tokens, wanted: 'blog' }).reason, /another session/);
});

// A Playwright session as Views sees it, with a fake CDP session per page.
function fakeSession(d, name, { url = 'http://localhost:3000/' } = {}) {
  const cdp = Object.assign(new EventEmitter(), { sent: [], acks: 0, async send(method, params) { this.sent.push([method, params]); if (method === 'Page.screencastFrameAck') this.acks++; return {}; }, async detach() {} });
  const page = { viewportSize: () => ({ width: 1280, height: 800 }), isClosed: () => false, url: () => url, title: async () => 'Demo', goBack: async () => {}, goForward: async () => {}, reload: async () => {}, goto: async () => {} };
  const s = { name, project: null, headless: true, paused: false, agent: `claude@${name}`, crashed: null, token: 'page-token-' + name, page, context: { pages: () => [page] } };
  d.browsers.sessions.set(name, s);
  d.cdps.set(page, cdp);
  return { s, page, cdp };
}
async function viewDaemon(t) {
  const cdps = new Map();
  const d = await daemon({ cdpFor: (s, page) => cdps.get(page) });
  d.cdps = cdps;
  t.after(() => d.close());
  return d;
}
const mint = async (d, session) => { const c = await connectUnix(d.socket); const r = await c.call('view.open', { session }); c.close(); return r; };
const viewKey = (url) => new URLSearchParams(new URL(url).hash.slice(1)).get('t');
const rawGet = (d, path, headers = {}) => new Promise((resolve) => http.get({ host: '127.0.0.1', port: d.port, path, headers }, (res) => resolve(res)));

test('view routes: only the session\'s own view token opens them', async (t) => {
  const d = await viewDaemon(t);
  const shop = fakeSession(d, 'shop');
  fakeSession(d, 'blog');
  const page = await fetch(d.base + '/view');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /connect-src 'self'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');

  const A = await mint(d, 'shop');
  const B = await mint(d, 'blog');
  assert.match(A.url, new RegExp(`^${d.base}/view#s=shop&t=bz_view_`));
  const ta = viewKey(A.url), tb = viewKey(B.url);
  assert.notEqual(ta, tb);
  assert.equal(viewKey((await mint(d, 'shop')).url), ta, 'asking again gives the same token while the session lives');
  assert.match((await mint(d, 'nope')).error, /no open browser session named nope/);
  assert.match((await mint(d)).error, /several sessions/);
  assert.deepEqual((await mint(d)).sessions.map((s) => s.name), ['shop', 'blog']);

  const input = { session: 'shop', events: [{ type: 'mouse', action: 'down', x: 0.5, y: 0.5, button: 'left', buttons: 1 }] };
  assert.equal((await post(d.base, '/view/ticket', { session: 'shop' })).status, 403, 'no token');
  assert.equal((await post(d.base, '/view/ticket', { session: 'shop' }, { 'x-broizer-key': 'test-secret-123' })).status, 403, 'install key alone');
  assert.equal((await post(d.base, '/view/input', input, { 'x-broizer-key': 'test-secret-123' })).status, 403, 'install key alone cannot type');
  assert.equal((await post(d.base, '/view/input', input, { origin: 'http://localhost:3000' })).status, 403, 'a loopback origin alone cannot type');
  assert.equal((await post(d.base, '/view/input', input, { 'x-broizer-key': shop.s.token })).status, 403, 'the page\'s session token is not a view token');
  assert.equal((await post(d.base, '/view/input', input, { 'x-broizer-key': tb })).status, 403, 'token of another session');
  assert.equal((await post(d.base, `/view/input?k=${ta}`, input)).status, 403, 'never from the URL');
  assert.equal((await post(d.base, '/view/input', input, { 'x-broizer-key': ta, origin: 'https://evil.test' })).status, 403, 'not from another page');
  const ok = await post(d.base, '/view/input', input, { 'x-broizer-key': ta, origin: d.base });
  assert.equal(ok.status, 200);
  assert.deepEqual(shop.cdp.sent.at(-1), ['Input.dispatchMouseEvent', { type: 'mousePressed', x: 639.5, y: 399.5, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 }]);
  assert.equal((await post(d.base, '/view/input', { session: 'shop', events: [{ type: 'cdp', method: 'Runtime.evaluate' }] }, { 'x-broizer-key': ta })).status, 400);
  // the view token opens only /view: elsewhere it is nobody
  assert.equal((await post(d.base, '/sessions/shop/stop', {}, { origin: 'http://localhost:3000', 'x-broizer-key': ta })).status, 403);
  assert.equal((await post(d.base, '/events', { events: [] }, { origin: 'https://app.test', 'x-broizer-key': ta })).status, 403);
  // DNS rebinding guard holds for /view too
  const st = await new Promise((r) => http.get({ host: '127.0.0.1', port: d.port, path: '/view', headers: { host: 'attacker.test' } }, (res) => { res.resume(); r(res.statusCode); }));
  assert.equal(st, 421);

  // agents never see a token: not in info, tabs, or as a method they may call
  const a = await connectUnix(d.socket);
  t.after(() => a.close());
  await a.call('hello', { root: tmpDir('tt-view'), agent: 'claude@shop' });
  await assert.rejects(a.call('view.open', { session: 'shop' }), /for the human/);
  const seen = JSON.stringify([await a.call('info', {}), await a.call('tabs.list', { all: true })]);
  assert.ok(!seen.includes(ta) && !seen.includes('bz_view_'), 'no token in agent-facing output');
  assert.match(seen, /broizer view --session shop/, 'but they can say a view is available');

  // closing the session drops its token
  d.browsers.sessions.delete('shop');
  assert.equal((await post(d.base, '/view/ticket', { session: 'shop' }, { 'x-broizer-key': ta })).status, 403);
});

test('view tickets are bound to their session and die with it', async (t) => {
  const d = await viewDaemon(t);
  fakeSession(d, 'shop');
  fakeSession(d, 'blog');
  const ta = viewKey((await mint(d, 'shop')).url);
  const r = await post(d.base, '/view/ticket', { session: 'shop' }, { 'x-broizer-key': ta });
  assert.equal(r.status, 200);
  assert.equal((await post(d.base, '/view/ticket', { session: 'blog' }, { 'x-broizer-key': ta })).status, 403, 'a token does not buy a ticket for another session');
  const ticket = encodeURIComponent(r.body.ticket);
  assert.equal((await rawGet(d, '/view/live')).statusCode, 403, 'no ticket');
  assert.equal((await rawGet(d, '/view/live?ticket=' + ticket.replace(/^./, 'x'))).statusCode, 403, 'tampered');
  assert.equal((await rawGet(d, '/live?tab=t_x&ticket=' + ticket, { origin: 'http://localhost:3000' })).statusCode, 403, 'a view ticket is not a page ticket');
  assert.equal((await rawGet(d, '/view/live?ticket=' + ticket, { origin: 'https://evil.test' })).statusCode, 403, 'not from another page');
  const res = await rawGet(d, '/view/live?ticket=' + ticket);
  assert.equal(res.statusCode, 200);
  let got = '';
  res.on('data', (c) => (got += c));
  await until(() => /event: meta\ndata: .*"session":"shop"/.test(got));
  assert.match(got, /"agent":"claude@shop"/);
  // the session closes: the viewer is told, the stream ends, the ticket is dead
  d.browsers.sessions.delete('shop');
  d.views.syncAll();
  await until(() => /event: closed/.test(got));
  assert.equal((await rawGet(d, '/view/live?ticket=' + ticket)).statusCode, 403);
});

test('view frames: a stalled reader gets the newest frame, not a backlog; Chrome is acked only as frames are written', async (t) => {
  const d = await viewDaemon(t);
  const { cdp } = fakeSession(d, 'shop');
  const ta = viewKey((await mint(d, 'shop')).url);
  const { body } = await post(d.base, '/view/ticket', { session: 'shop' }, { 'x-broizer-key': ta });
  const res = await rawGet(d, '/view/live?ticket=' + encodeURIComponent(body.ticket));
  let got = '';
  res.setEncoding('utf8');
  res.on('data', (c) => (got += c));
  await until(() => cdp.sent.some(([m]) => m === 'Page.startScreencast'), 4000);
  assert.deepEqual(cdp.sent.find(([m]) => m === 'Page.startScreencast')[1], { format: 'jpeg', quality: 60, everyNthFrame: 1, maxWidth: 1280, maxHeight: 800 }, 'JPEG, quality 60, capped to the viewport');
  res.pause(); // the viewer stops reading: socket buffers fill up
  const N = 400, big = 'A'.repeat(96 * 1024);
  for (let i = 1; i <= N; i++) {
    cdp.emit('Page.screencastFrame', { data: `F${i}F` + big, sessionId: i, metadata: { deviceWidth: 1280, deviceHeight: 800 } });
    await new Promise((r) => setImmediate(r)); // like Chrome: frames keep coming while the reader is stuck
  }
  await new Promise((r) => setTimeout(r, 200));
  const acked = cdp.acks;
  assert.ok(acked < N / 2, `stalled: Chrome is not acked for frames still waiting (${acked} of ${N} acked)`);
  res.resume();
  await until(() => got.includes(`"d":"F${N}F`), 8000);
  const frames = (got.match(/event: frame/g) || []).length;
  assert.ok(frames < N, `frames were dropped, not queued (${frames} of ${N} delivered)`);
  assert.ok(got.lastIndexOf(`"d":"F${N}F`) > got.lastIndexOf(`"d":"F${N - 1}F`), 'the last one delivered is the newest');
  await until(() => cdp.acks > acked, 2000);
  // the last viewer leaving stops the screencast
  res.destroy();
  await until(() => cdp.sent.some(([m]) => m === 'Page.stopScreencast'), 2000);
  assert.equal(d.views.has('shop'), false);
});
