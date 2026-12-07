import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { listenUnix, connectUnix } from '../src/rpc.js';
import { tmpDir } from './helpers.js';

test('unix socket: mode 0600, calls, errors, pushes', async () => {
  const file = path.join(tmpDir('tt-rpc'), 'agent.sock');
  const srv = await listenUnix(file, async (method, params, conn) => {
    if (method === 'echo') { setTimeout(() => conn.push('hello', { n: 1 }), 5); return params; }
    throw new Error('nope');
  });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const c = await connectUnix(file);
  const pushed = new Promise((r) => c.once('push', (e, d) => r([e, d])));
  assert.deepEqual(await c.call('echo', { a: 1 }), { a: 1 });
  assert.deepEqual(await pushed, ['hello', { n: 1 }]);
  await assert.rejects(c.call('other'), /nope/);
  c.close?.();
  srv.destroyAll();
  await new Promise((r) => srv.close(r));
});

test('unix socket: a stale socket file is replaced, a live one is refused', async () => {
  const file = path.join(tmpDir('tt-rpc'), 'agent.sock');
  // leave a stale socket file behind
  const stale = net.createServer().listen(file);
  await new Promise((r) => stale.once('listening', r));
  await new Promise((r) => { stale.close(r); });
  fs.writeFileSync(file + '.x', '');
  if (!fs.existsSync(file)) fs.writeFileSync(file, ''); // close() unlinks on some platforms
  const srv = await listenUnix(file, async () => 1);
  await assert.rejects(listenUnix(file, async () => 1), /already listening/);
  srv.destroyAll();
  await new Promise((r) => srv.close(r));
});
