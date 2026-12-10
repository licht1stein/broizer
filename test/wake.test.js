// Imperative wake bridges (OpenCode + Codex) tested with injected exec and temp session logs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { wakeOpencode, findCodexThread, wakeCodex, wakeClient } from '../src/sys/wake.js';
import { connectUnix } from '../src/rpc.js';
import { daemon, tmpDir, project, pinEvent, post } from './helpers.js';

test('wakeOpencode: lists sessions, picks the matching project session, and sends session.prompt', async () => {
  const calls = [];
  const exec = async (bin, args) => {
    calls.push([bin, args]);
    if (args[1] === 'session.list') {
      return {
        stdout: JSON.stringify({
          data: [
            { id: 'ses_other', location: { directory: '/p/other' }, time: { viewed: 999 } },
            { id: 'ses_target', location: { directory: '/p/shop' }, time: { updated: 50, viewed: 80 } },
          ],
        }),
      };
    }
    return { stdout: '{"data":{"id":"msg_1"}}' };
  };
  const r = await wakeOpencode({ root: '/p/shop', message: 'New comment #1', exec, which: () => '/usr/bin/opencode' });
  assert.deepEqual(r, { ok: true, session: 'ses_target' });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], [
    '/usr/bin/opencode',
    ['api', 'session.prompt', '--param', 'sessionID=ses_target', '--data', JSON.stringify({ text: 'New comment #1' })],
  ]);

  // Direct sessionId skips session.list altogether.
  calls.length = 0;
  const direct = await wakeOpencode({ root: '/p/shop', sessionId: 'ses_direct', message: 'Direct', exec, which: () => '/usr/bin/opencode' });
  assert.deepEqual(direct, { ok: true, session: 'ses_direct' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [
    '/usr/bin/opencode',
    ['api', 'session.prompt', '--param', 'sessionID=ses_direct', '--data', JSON.stringify({ text: 'Direct' })],
  ]);

  const miss = await wakeOpencode({ root: '/p/unknown', message: 'hi', exec, which: () => '/usr/bin/opencode' });
  assert.equal(miss.ok, false);
  assert.match(miss.why, /no matching session/);
});

test('findCodexThread + wakeCodex: finds latest thread for cwd and runs codex queue --resume', async () => {
  const home = tmpDir('tt-codex-wake');
  const day = path.join(home, '.codex', 'sessions', '2026', '12', '10');
  fs.mkdirSync(day, { recursive: true });
  const oldFile = path.join(day, 'rollout-1.jsonl');
  const newFile = path.join(day, 'rollout-2.jsonl');
  const otherFile = path.join(day, 'rollout-3.jsonl');
  fs.writeFileSync(oldFile, JSON.stringify({ type: 'session_meta', payload: { id: 'uuid-old', cwd: '/p/shop' } }) + '\n');
  fs.utimesSync(oldFile, 1000, 1000);
  fs.writeFileSync(newFile, JSON.stringify({ type: 'session_meta', payload: { id: 'uuid-new', cwd: '/p/shop/' } }) + '\n');
  fs.utimesSync(newFile, 2000, 2000);
  fs.writeFileSync(otherFile, JSON.stringify({ type: 'session_meta', payload: { id: 'uuid-other', cwd: '/p/other' } }) + '\n');
  fs.utimesSync(otherFile, 3000, 3000);

  assert.equal(findCodexThread({ root: '/p/shop', home, env: {} }), 'uuid-new');
  assert.equal(findCodexThread({ root: '/p/shop', home, env: { CODEX_THREAD_ID: 'uuid-env' } }), 'uuid-env');
  assert.equal(findCodexThread({ root: '/p/none', home, env: {} }), null);

  const calls = [];
  const exec = async (bin, args) => { calls.push([bin, args]); return { stdout: '' }; };
  const r = await wakeCodex({ root: '/p/shop', message: 'New comment #2', home, env: {}, exec, which: () => '/usr/bin/codex' });
  assert.deepEqual(r, { ok: true, thread: 'uuid-new' });
  assert.deepEqual(calls, [['/usr/bin/codex', ['queue', '--thread', 'uuid-new', '--message', 'New comment #2', '--resume']]]);

  calls.length = 0;
  const direct = await wakeCodex({ root: '/p/none', sessionId: 'uuid-direct', message: 'Direct', home, env: {}, exec, which: () => '/usr/bin/codex' });
  assert.deepEqual(direct, { ok: true, thread: 'uuid-direct' });
  assert.deepEqual(calls, [['/usr/bin/codex', ['queue', '--thread', 'uuid-direct', '--message', 'Direct', '--resume']]]);
});

test('wakeClient: respects BROIZER_NO_CLIENT_WAKE=1 and ignores clients that wake via hooks', async () => {
  assert.deepEqual(await wakeClient({ client: 'opencode', root: '/p', message: 'hi', env: { BROIZER_NO_CLIENT_WAKE: '1' } }), { ok: false, why: 'disabled' });
  assert.deepEqual(await wakeClient({ client: 'claude-code', root: '/p', message: 'hi', env: {} }), { ok: false, why: 'not needed' });
});

test('daemon wakes connected opencode/codex agents directly on comment send and reply (deduped per session)', async (t) => {
  const woke = [];
  const d = await daemon({ wakeClient: async (w) => { woke.push(w); return { ok: true }; } });
  t.after(() => d.close());
  const root = project(tmpDir('tt-dwake'), 'shop', { origins: ['http://localhost:3000'] });

  const oc1 = await connectUnix(d.socket);
  const oc2 = await connectUnix(d.socket);
  const cx = await connectUnix(d.socket);
  t.after(() => { oc1.close(); oc2.close(); cx.close(); });
  await oc1.call('hello', { root, name: 'shop', origins: ['http://localhost:3000'], agent: 'opencode@shop', client: { name: 'opencode' } });
  await oc2.call('hello', { root, name: 'shop', origins: ['http://localhost:3000'], agent: 'opencode@shop', client: { name: 'opencode' } });
  await cx.call('hello', { root, name: 'shop', origins: ['http://localhost:3000'], agent: 'codex@shop', client: { name: 'codex-mcp-client' }, sessionId: 'uuid-codex-1' });

  const ev = await post(d.base, '/events', { events: [pinEvent({ comment: 'Fix header alignment' })] }, { origin: 'http://localhost:3000' });
  assert.equal(ev.status, 200);
  // 2 opencode connections without distinct sessionId deduplicate to 1 wake; codex gets 1 wake with its sessionId.
  assert.equal(woke.length, 2);
  assert.equal(woke[0].client, 'opencode');
  assert.equal(woke[0].root, root);
  assert.equal(woke[0].sessionId, null);
  assert.match(woke[0].message, /Fix header alignment/);
  assert.equal(woke[1].client, 'codex');
  assert.equal(woke[1].sessionId, 'uuid-codex-1');

  // Human reply in the thread also wakes connected agents.
  woke.length = 0;
  const pinId = ev.body.pins[0].id;
  await post(d.base, `/pins/${pinId}/reply`, { message: 'Center it horizontally' }, { origin: 'http://localhost:3000' });
  assert.equal(woke.length, 2);
  assert.match(woke[0].message, /Center it horizontally/);
});
