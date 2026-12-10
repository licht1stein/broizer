// Imperative wake bridges (OpenCode + Codex) tested with injected exec and temp session logs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { wakeOpencode, findCodexThread, wakeCodex, wakeClient } from '../src/sys/wake.js';
import { tmpDir } from './helpers.js';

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
});

test('wakeClient: respects BROIZER_NO_CLIENT_WAKE=1 and ignores clients that wake via hooks', async () => {
  assert.deepEqual(await wakeClient({ client: 'opencode', root: '/p', message: 'hi', env: { BROIZER_NO_CLIENT_WAKE: '1' } }), { ok: false, why: 'disabled' });
  assert.deepEqual(await wakeClient({ client: 'claude-code', root: '/p', message: 'hi', env: {} }), { ok: false, why: 'not needed' });
});
