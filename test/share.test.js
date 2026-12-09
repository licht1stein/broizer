// broizer share: the pure planner, and the CLI against a fake tailcat (no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  parseShareArgs, parsePort, checkVersion, validAddress, validNodeKey, redact, serveArgv, forwardArgv, addressFromJson,
  serveText, localUrls, sshLine, identityArgv, findNodeKey, portList, tailcatHelp,
} from '../src/core/share.js';
import { daemon, tmpDir, sleep, until, CLI } from './helpers.js';

const ADDR = 'tc' + 'A1b2C3d4_-'.repeat(6);
const KEY = 'nodekey:' + 'ab'.repeat(32);

test('share planner: arguments', () => {
  assert.deepEqual(parseShareArgs([]), { mode: 'serve', apps: [], allow: [] });
  assert.deepEqual(parseShareArgs(['--app', '3000', '--app', '5173,3000', '--allow', KEY]), { mode: 'serve', apps: [3000, 5173], allow: [KEY] });
  assert.deepEqual(parseShareArgs(['--connect', ADDR, '--app', '3000']), { mode: 'connect', addr: ADDR, apps: [3000], allow: [] });
  assert.deepEqual(parseShareArgs(['--via', 'ssh', 'vm', '--port', '7800']), { mode: 'ssh', host: 'vm', port: 7800, apps: [], allow: [] });
  assert.equal(parseShareArgs(['--identity']).mode, 'identity');
  assert.equal(parseShareArgs(['--help']).mode, 'help');
  for (const [argv, re] of [
    [['--app', '/run/user/1000/broizer/agent.sock'], /Unix socket/],
    [['--app', 'unix:agent.sock'], /Unix socket/],
    [['--app', '70000'], /not a TCP port/],
    [['--app', '0'], /not a TCP port/],
    [['--app', '3000-3010'], /not a TCP port/],
    [['--app', 'ssh'], /not a TCP port/],
    [['--app'], /needs a value/],
    [['--connect', 'tcshort'], /not a tailcat address/],
    [['--connect', ADDR + ' x'], /not a tailcat address/],
    [['--allow', 'nodekey:xyz'], /node key/],
    [['--connect', ADDR, '--allow', KEY], /only applies when serving/],
    [['--port', '7800'], /--port is for/],
    [['--via', 'scp', 'vm'], /only knows "ssh"/],
    [['--via', 'ssh', '-oProxyCommand=x'], /not an ssh host/],
    [['--connect', ADDR, '--via', 'ssh', 'vm'], /do not go together/],
    [['--bogus'], /unknown argument/],
  ]) assert.throws(() => parseShareArgs(argv), (e) => e.usage && re.test(e.message), argv.join(' '));
  assert.equal(parsePort('7717'), 7717);
});

test('share planner: tailcat argv, address, version', () => {
  assert.deepEqual(portList(7717, [3000, 7717, 5173]), [7717, 3000, 5173]);
  assert.deepEqual(serveArgv({ daemonPort: 7717, apps: [3000] }), ['serve', '--json', '--key=new', '--log', '7717,3000']);
  assert.deepEqual(serveArgv({ daemonPort: 7800, allow: [KEY, KEY.replace('ab', 'cd')] }), ['serve', '--json', '--key=new', '--log', `--allow=${KEY},${KEY.replace('ab', 'cd')}`, '7800']);
  assert.deepEqual(forwardArgv({ addr: ADDR, daemonPort: 7717, apps: [3000] }), ['forward', ADDR, '7717', '3000']);
  assert.equal(addressFromJson(JSON.stringify({ listenAddr: ADDR })), ADDR);
  assert.equal(addressFromJson('{"listenAddr":"nope"}'), null);
  assert.equal(addressFromJson('# Selected relay'), null);
  assert.ok(validAddress(ADDR));
  assert.ok(!validAddress('tcp://127.0.0.1:1'));
  assert.ok(validNodeKey(KEY));
  assert.equal(findNodeKey(`# wrote file\n${KEY}\n`), KEY);
  assert.equal(redact(`listening with new address: ${ADDR} on tcp`), 'listening with new address: tc…(address hidden) on tcp');
  assert.deepEqual(identityArgv(''), ['genkey', '--client', '--key=client-default']);
  assert.deepEqual(identityArgv('client-default\ndefault\n'), ['printpub']);
  assert.deepEqual(checkVersion('v0.8.0'), { ok: true, version: '0.8.0' });
  assert.ok(checkVersion('tailcat v0.10.1').ok);
  assert.ok(checkVersion('v1.0.0').ok);
  assert.deepEqual(checkVersion('v0.4.0'), { ok: false, version: '0.4.0', reason: 'old' });
  assert.deepEqual(checkVersion('flag provided but not defined: -version'), { ok: false, version: null, reason: 'unknown' });
  assert.match(tailcatHelp({ found: false }).join('\n'), /not on PATH[^]*0\.8\.0[^]*nixpkgs#tailcat[^]*releases[^]*never downloads/);
  assert.match(tailcatHelp({ found: true, version: '0.4.0' })[0], /0\.4\.0 is too old/);
});

test('share planner: printed instructions', () => {
  const t = serveText({ addr: ADDR, daemonPort: 7717, apps: [3000] });
  assert.equal(t.connect, `broizer share --connect ${ADDR} --app 3000`);
  assert.equal(t.plain, `tailcat forward ${ADDR} 7717 3000`);
  assert.match(t.warning, /secret/);
  assert.match(t.allow, /--identity/);
  assert.equal(serveText({ addr: ADDR, daemonPort: 7800, apps: [] }).connect, `broizer share --connect ${ADDR} --port 7800`, 'a non-default daemon port travels along');
  assert.match(serveText({ addr: ADDR, daemonPort: 7717, allow: [KEY] }).allow, new RegExp(KEY));
  assert.deepEqual(localUrls({ daemonPort: 7717, apps: [3000] }).map((u) => u.url), ['http://127.0.0.1:7717/', 'http://localhost:3000/', 'http://127.0.0.1:7717/view']);
  assert.match(localUrls({ daemonPort: 7717 }).at(-1).note, /broizer view/);
  assert.equal(sshLine({ host: 'me@vm', daemonPort: 7717, apps: [3000] }), 'ssh -N -L 7717:127.0.0.1:7717 -L 3000:127.0.0.1:3000 me@vm');
});

// ------------------------------------------------------------------ CLI

// A stand-in tailcat on PATH: logs its argv (and pid), prints what the real
// v0.8.0 prints, and stays up like the real one.
function fakeTailcat({ version = 'v0.8.0' } = {}) {
  const dir = tmpDir('tt-tc');
  const log = path.join(dir, 'argv.log');
  fs.writeFileSync(path.join(dir, 'tailcat'), `#!/bin/sh
echo "$$ $*" >> '${log}'
case "$1" in
  --version) echo '${version}' ;;
  serve) echo '# Selected bootstrap relay region 303, Frankfurt' >&2
         echo '# Server listening with new address: ${ADDR}' >&2
         echo 'note ${ADDR}' >&2
         echo '{"listenAddr":"${ADDR}"}'
         exec sleep 30 ;;
  forward) echo "# forwarding 127.0.0.1:$3" >&2; exec sleep 30 ;;
  genkey) [ "$2" = --list ] && exit 0; echo '# wrote file' >&2; echo '${KEY}' ;;
  printpub) echo '${KEY}' ;;
esac
`, { mode: 0o755 });
  return { dir, path: dir + path.delimiter + process.env.PATH, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => { const [pid, ...a] = l.split(' '); return { pid: +pid, argv: a.join(' ') }; }) : []) };
}

function start(args, env = {}) {
  const p = spawn(process.execPath, [CLI, 'share', ...args], { env: { ...process.env, NO_COLOR: '1', ...env } });
  const r = { p, out: '', err: '' };
  p.stdout.on('data', (d) => (r.out += d));
  p.stderr.on('data', (d) => (r.err += d));
  r.done = new Promise((resolve) => p.on('close', (code) => resolve(code)));
  return r;
}
const run = async (args, env) => { const r = start(args, env); r.code = await r.done; return r; };

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

test('share CLI: no daemon, bad port, bad address, missing or old tailcat', async (t) => {
  const tc = fakeTailcat();
  const home = tmpDir('tt-share');
  const env = { BROIZER_HOME: home, BROIZER_PORT: String(await freePort()), BROIZER_SOCKET: path.join(home, 'a.sock'), PATH: tc.path };
  const none = await run([], env);
  assert.equal(none.code, 1);
  assert.match(none.err, /not running here/);
  for (const [args, re] of [[['--app', '99999'], /not a TCP port/], [['--app', '/tmp/agent.sock'], /Unix socket/], [['--connect', 'tc123'], /not a tailcat address/]]) {
    const r = await run(args, env);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.err, re);
  }
  assert.ok(!tc.calls().some((c) => /serve|forward/.test(c.argv)), 'nothing was started');

  const d = await daemon();
  t.after(() => d.close());
  const denv = { BROIZER_HOME: d.home, BROIZER_PORT: String(await freePort()) };
  const missing = await run([], { ...denv, PATH: tmpDir('tt-empty') });
  assert.equal(missing.code, 1);
  assert.match(missing.err, /tailcat is not on PATH[^]*0\.8\.0[^]*nix profile install nixpkgs#tailcat/);
  const missingConnect = await run(['--connect', ADDR], { PATH: tmpDir('tt-empty') });
  assert.match(missingConnect.err, /not on PATH/);
  const old = await run([], { ...denv, PATH: fakeTailcat({ version: 'v0.4.0' }).path });
  assert.equal(old.code, 1);
  assert.match(old.err, /0\.4\.0 is too old/);
});

test('share CLI: serves the daemon port read from daemon.json, prints the address once, Ctrl-C stops tailcat', async (t) => {
  const tc = fakeTailcat();
  const d = await daemon();
  t.after(() => d.close());
  // BROIZER_PORT points elsewhere: the port must come from the running daemon.
  const s = start(['--app', '3000', '--allow', KEY], { BROIZER_HOME: d.home, BROIZER_PORT: String(await freePort()), PATH: tc.path });
  await until(() => /Any holder|let in/.test(s.err), 8000);
  await sleep(100);
  const serve = tc.calls().find((c) => c.argv.startsWith('serve'));
  assert.equal(serve.argv, `serve --json --key=new --log --allow=${KEY} ${d.port},3000`);
  assert.equal(s.err.split(ADDR).length - 1, 3, 'the address block (address, broizer command, tailcat command) is printed once; tailcat\'s own lines are redacted');
  assert.match(s.err, new RegExp(`broizer share --connect ${ADDR} --port ${d.port} --app 3000`));
  assert.match(s.err, new RegExp(`tailcat forward ${ADDR} ${d.port} 3000`));
  assert.match(s.err, /address hidden/);
  assert.match(s.err, /secret/);
  s.p.kill('SIGINT');
  assert.equal(await s.done, 0);
  assert.throws(() => process.kill(serve.pid, 0), 'tailcat is gone');
  for (const f of fs.readdirSync(d.home, { recursive: true })) {
    const file = path.join(d.home, f);
    if (fs.statSync(file).isFile()) assert.ok(!fs.readFileSync(file, 'utf8').includes(ADDR), `${f} does not contain the address`);
  }
});

test('share CLI: --connect uses the same port numbers and refuses a taken one; --via ssh; --identity', async (t) => {
  const tc = fakeTailcat();
  const d = await daemon();
  t.after(() => d.close());
  const busy = await run(['--connect', ADDR, '--port', String(d.port)], { PATH: tc.path });
  assert.equal(busy.code, 1);
  assert.match(busy.err, new RegExp(`local port ${d.port} is already in use[^]*broizer stop`));
  const [port, app] = [await freePort(), await freePort()];
  const c = start(['--connect', ADDR, '--port', String(port), '--app', String(app)], { PATH: tc.path });
  await until(() => tc.calls().some((x) => x.argv.startsWith('forward')), 8000);
  await until(() => /process list/.test(c.err));
  assert.equal(tc.calls().find((x) => x.argv.startsWith('forward')).argv, `forward ${ADDR} ${port} ${app}`);
  assert.match(c.err, new RegExp(`http://127\\.0\\.0\\.1:${port}/[^]*http://localhost:${app}/[^]*http://127\\.0\\.0\\.1:${port}/view[^]*broizer view`));
  c.p.kill('SIGTERM');
  assert.equal(await c.done, 0);

  const ssh = await run(['--via', 'ssh', 'me@vm', '--port', '7717', '--app', '3000']);
  assert.equal(ssh.code, 0);
  assert.equal(ssh.out.trim(), 'ssh -N -L 7717:127.0.0.1:7717 -L 3000:127.0.0.1:3000 me@vm');

  const id = await run(['--identity'], { PATH: tc.path });
  assert.equal(id.code, 0);
  assert.equal(id.out.trim(), KEY);
  assert.match(id.err, new RegExp(`broizer share --allow ${KEY}`));
  assert.ok(tc.calls().some((x) => x.argv === 'genkey --client --key=client-default'));
});
