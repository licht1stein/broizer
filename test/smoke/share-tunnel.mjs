// Opt-in: a real tailcat tunnel through Tailscale's DERP relays (needs network
// and tailcat >= 0.8.0 on PATH, e.g. inside `nix develop`).
//   BROIZER_TUNNEL_TEST=1 node --test test/smoke/share-tunnel.mjs
// Both ends run on this one machine, so the forward maps a different local
// port (the user-facing `share --connect` refuses that on purpose; it is
// checked here too: it finds the daemon's port taken).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { daemon, until, CLI } from '../helpers.js';

const ADDRESS = /tc[A-Za-z0-9_-]{38,8190}/;
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
function start(cmd, args, env = {}) {
  const p = spawn(cmd, args, { env: { ...process.env, NO_COLOR: '1', ...env } });
  const r = { p, out: '', err: '' };
  p.stdout.on('data', (d) => (r.out += d));
  p.stderr.on('data', (d) => (r.err += d));
  r.done = new Promise((resolve) => p.on('close', (code) => resolve(code)));
  return r;
}

test('share: /health through a real tailcat tunnel', { skip: !process.env.BROIZER_TUNNEL_TEST && 'set BROIZER_TUNNEL_TEST=1', timeout: 90000 }, async (t) => {
  const logged = [];
  const d = await daemon({ log: (...a) => logged.push(a.join(' ')) });
  t.after(() => d.close());
  const env = { BROIZER_HOME: d.home, BROIZER_PORT: String(d.port), BROIZER_SOCKET: path.join(d.home, 'agent.sock') };

  const share = start(process.execPath, [CLI, 'share'], env);
  t.after(() => share.p.kill('SIGINT'));
  await until(() => /secret/.test(share.err) || share.p.exitCode !== null, 45000);
  const addr = (share.err.match(/address\s+(tc\S+)/) || [])[1];
  assert.ok(addr && ADDRESS.test(addr), 'share printed an address:\n' + share.err.replace(ADDRESS, '<addr>'));

  // The user-facing connect keeps the same port and so refuses here (the daemon has it).
  const same = start(process.execPath, [CLI, 'share', '--connect', addr, '--port', String(d.port)]);
  assert.equal(await same.done, 1);
  assert.match(same.err, /already in use/);

  const local = await freePort();
  const fwd = start('tailcat', ['forward', addr, `${local}:${d.port}`]);
  t.after(() => fwd.p.kill('SIGKILL')); // tailcat forward can outlive SIGTERM with a connection open
  let health;
  await until(async () => {
    try { health = await (await fetch(`http://127.0.0.1:${local}/health`, { signal: AbortSignal.timeout(5000) })).json(); return true; } catch { return false; }
  }, 45000);
  assert.equal(health.name, 'broizer');

  // A foreign Host header is refused through the tunnel as it is locally.
  const foreign = await new Promise((resolve) => {
    const s = net.connect(local, '127.0.0.1', () => s.end('GET /health HTTP/1.1\r\nHost: attacker.test\r\nConnection: close\r\n\r\n'));
    let b = '';
    s.on('data', (x) => (b += x));
    s.on('close', () => resolve(b.split(' ')[1]));
  });
  assert.equal(foreign, '421');

  // Ctrl-C closes the tunnel; the address never reached the daemon or its files.
  share.p.kill('SIGINT');
  assert.equal(await share.done, 0);
  assert.ok(!logged.join('\n').includes(addr), 'not in the daemon log');
  for (const f of fs.readdirSync(d.home, { recursive: true })) {
    const file = path.join(d.home, f);
    if (fs.statSync(file).isFile()) assert.ok(!fs.readFileSync(file, 'utf8').includes(addr), `${f} does not contain the address`);
  }
  const after = await fetch(`http://127.0.0.1:${local}/health`, { signal: AbortSignal.timeout(8000) }).then(() => 'reached', () => 'refused');
  assert.equal(after, 'refused', 'the tunnel is closed');
});
