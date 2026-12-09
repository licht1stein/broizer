// `broizer share`: runs the tailcat binary (never embedded, never downloaded)
// with what core/share.js plans. The tunnel address is a secret: it is printed
// once to this terminal and never written to a file, the daemon or its log.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import * as P from './paths.js';
import { DEFAULT_PORT } from './core/config.js';
import {
  parseShareArgs, checkVersion, tailcatHelp, serveArgv, forwardArgv, addressFromJson, serveText,
  localUrls, sshLine, identityArgv, findNodeKey, portBusyText, redact, SHARE_HELP,
} from './core/share.js';

const TAILCAT = 'tailcat';

// -> { ok: true, version } | { ok: false, lines }
function tailcatReady() {
  const r = spawnSync(TAILCAT, ['--version'], { encoding: 'utf8', timeout: 10000 });
  if (r.error) return { ok: false, lines: tailcatHelp({ found: r.error.code !== 'ENOENT' }) };
  const v = checkVersion(`${r.stdout} ${r.stderr}`);
  return v.ok ? v : { ok: false, lines: tailcatHelp({ found: true, version: v.version }) };
}

// The running daemon's port, from daemon.json (else the configured port), if /health answers.
async function daemonPort() {
  const ports = [];
  try { ports.push(JSON.parse(fs.readFileSync(path.join(P.stateDir(), 'daemon.json'), 'utf8')).port); } catch {}
  ports.push(P.port());
  for (const port of new Set(ports.filter(Number.isInteger))) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
      if ((await r.json()).name === 'broizer') return port;
    } catch {}
  }
  return null;
}

const portFree = (port) => new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
});

// Run tailcat until it exits or we are interrupted. Its stderr is passed on with
// any address removed; onStdoutLine sees stdout line by line.
function runTailcat(argv, { ui, onStdoutLine = () => {} }) {
  return new Promise((resolve) => {
    const child = spawn(TAILCAT, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
    const lines = (stream, fn) => {
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { fn(buf.slice(0, i)); buf = buf.slice(i + 1); }
      });
      stream.on('end', () => { if (buf) fn(buf); });
    };
    lines(child.stdout, onStdoutLine);
    lines(child.stderr, (l) => { if (l.trim() && !/listening (with|on) .*address/i.test(l)) ui.say(ui.dim('  tailcat: ' + redact(l))); });
    let stopping = false;
    const stop = () => { stopping = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 3000).unref(); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    child.on('error', (e) => { ui.say(`  ${ui.red('✗')} tailcat: ${e.message}`); resolve(1); });
    child.on('close', (code, signal) => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      // A terminal Ctrl-C reaches tailcat too (same process group), maybe before our handler runs.
      if (stopping || signal || code === 0 || code === 130) { ui.say(`  ${ui.dim('tunnel closed')}`); resolve(0); } else { ui.say(`  ${ui.red('✗')} tailcat exited (${code})`); resolve(code || 1); }
    });
  });
}

// -> exit code
export async function cmdShare(argv, ui) {
  const { say, bold, dim, red, yellow, green } = ui;
  const fail = (msg, code = 1) => { say(`  ${red('✗')} ${msg}`); return code; };
  let o;
  try { o = parseShareArgs(argv); } catch (e) {
    if (!e.usage) throw e;
    fail(e.message);
    say(SHARE_HELP.map((l) => '    ' + dim(l)).join('\n'));
    return 2;
  }
  if (o.mode === 'help') { say('\n' + SHARE_HELP.map((l) => '  ' + l).join('\n') + '\n'); return 0; }

  if (o.mode === 'ssh') {
    const port = o.port || (await daemonPort()) || P.port();
    say(`  Run this on your laptop (same port numbers on both sides), then open http://127.0.0.1:${port}/`);
    console.log(sshLine({ host: o.host, daemonPort: port, apps: o.apps }));
    return 0;
  }

  const tc = tailcatReady();
  if (!tc.ok) { fail(tc.lines[0]); for (const l of tc.lines.slice(1)) say('    ' + l); return 1; }

  if (o.mode === 'identity') {
    const list = spawnSync(TAILCAT, ['genkey', '--list'], { encoding: 'utf8' });
    const r = spawnSync(TAILCAT, identityArgv(list.stdout), { encoding: 'utf8' });
    const key = findNodeKey(r.stdout) || findNodeKey(r.stderr);
    if (!key) return fail('tailcat did not report a client key' + (r.stderr ? ': ' + redact(r.stderr.trim()) : ''));
    console.log(key);
    say(`  ${dim('This machine\'s tailcat client key (tailcat keeps it as "client-default"; `tailcat forward` uses it).')}`);
    say(`  ${dim('On the machine with the daemon:')} broizer share --allow ${key}${o.apps.length ? '' : ' [--app PORT]...'}`);
    return 0;
  }

  if (o.mode === 'connect') {
    const port = o.port || DEFAULT_PORT;
    const plan = { addr: o.addr, daemonPort: port, apps: o.apps };
    for (const p of [port, ...o.apps]) if (!(await portFree(p))) return fail(portBusyText(p, port));
    say(`  ${green('●')} forwarding ${[port, ...o.apps.filter((p) => p !== port)].join(', ')} from the other side ${dim('(Ctrl-C to stop)')}`);
    for (const u of localUrls(plan)) say(`    ${dim(u.label.padEnd(8))}${u.url}${u.note ? dim('  ' + u.note) : ''}`);
    say(`  ${dim('The tunnel address is visible in this machine\'s process list while it runs.')}`);
    return runTailcat(forwardArgv(plan), { ui });
  }

  // serve
  const port = await daemonPort();
  if (!port) return fail(`broizer is not running here (no answer on 127.0.0.1:${P.port()}). Start it first: ${bold('broizer daemon')} or ${bold('broizer install')}.`);
  let shown = false;
  say(`  ${dim(`starting tailcat for ${[port, ...o.apps.filter((p) => p !== port)].join(', ')} …`)}`);
  return runTailcat(serveArgv({ daemonPort: port, apps: o.apps, allow: o.allow }), {
    ui,
    onStdoutLine: (line) => {
      const addr = addressFromJson(line);
      if (!addr || shown) return;
      shown = true;
      const t = serveText({ addr, daemonPort: port, apps: o.apps, allow: o.allow });
      say(`\n  ${green('●')} ${bold('sharing')} 127.0.0.1:${port}${o.apps.length ? ' and ' + o.apps.join(', ') : ''} ${dim('(Ctrl-C to stop)')}\n`);
      say(`  ${dim('address')}   ${t.address}`);
      say(`  ${dim('laptop')}    ${t.connect}`);
      say(`  ${dim('or')}        ${t.plain}\n`);
      say(`  ${yellow('!')} ${t.warning}`);
      say(`  ${dim(t.allow)}\n`);
    },
  });
}
