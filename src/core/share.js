// `broizer share`: a tailcat tunnel to this daemon. Pure: argument parsing,
// port lists, tailcat argv, version check, address shape and the text the
// command prints. The shell (src/share.js) runs tailcat and the checks.
//
// tailcat flags relied on (checked against v0.8.0):
//   tailcat --version                                  -> "v0.8.0"
//   tailcat serve --json --key=new [--log] [--allow=K,...] P1,P2
//       stdout: {"listenAddr":"tc..."} once ready; stderr: progress
//   tailcat forward ADDR P1 P2                         same local port numbers
//   tailcat genkey --list | genkey --client --key=client-default | printpub
import { DEFAULT_PORT } from './config.js';

export const MIN_TAILCAT = '0.8.0';
export const TAILCAT_HOME = 'https://github.com/tailscale/tailcat';


const ADDRESS = /^tc[A-Za-z0-9_-]{38,8190}$/;
const ADDRESS_ANYWHERE = /tc[A-Za-z0-9_-]{38,8190}/g;
const NODEKEY = /^nodekey:[0-9a-f]{64}$/;
const NODEKEY_ANYWHERE = /nodekey:[0-9a-f]{64}/;

export const validAddress = (a) => typeof a === 'string' && ADDRESS.test(a);
export const validNodeKey = (k) => typeof k === 'string' && NODEKEY.test(k);
export const findNodeKey = (text) => (String(text || '').match(NODEKEY_ANYWHERE) || [null])[0];

// tailcat prints its own address on stderr; nothing it says may repeat it.
export const redact = (text) => String(text).replace(ADDRESS_ANYWHERE, 'tc…(address hidden)');

export function parseVersion(text) {
  const m = /v?(\d+)\.(\d+)\.(\d+)/.exec(String(text || ''));
  return m ? m.slice(1, 4).map(Number) : null;
}

// -> { ok, version, reason? }
export function checkVersion(text, min = MIN_TAILCAT) {
  const v = parseVersion(text), want = parseVersion(min);
  if (!v) return { ok: false, version: null, reason: 'unknown' };
  for (let i = 0; i < 3; i++) {
    if (v[i] > want[i]) break;
    if (v[i] < want[i]) return { ok: false, version: v.join('.'), reason: 'old' };
  }
  return { ok: true, version: v.join('.') };
}

export function tailcatHelp({ found, version } = {}) {
  const what = !found ? 'tailcat is not on PATH.' : version ? `tailcat ${version} is too old.` : 'could not read the tailcat version.';
  return [
    `${what} broizer share needs tailcat ${MIN_TAILCAT} or newer (tested with ${MIN_TAILCAT}).`,
    'Nix: it is in this repo\'s dev shell (nix develop), or: nix profile install nixpkgs#tailcat',
    `Otherwise: a release binary from ${TAILCAT_HOME}/releases`,
    'broizer never downloads it for you.',
  ];
}

// A TCP port number, nothing else: no Unix socket paths, no services, no ranges.
export function parsePort(s) {
  const v = String(s ?? '');
  if (v.startsWith('/') || v.startsWith('unix:') || v.includes('/')) throw usage(`"${v}" looks like a Unix socket; share only forwards TCP ports (the agent socket has no authentication and is never shared)`);
  if (!/^\d{1,5}$/.test(v) || +v < 1 || +v > 65535) throw usage(`"${v}" is not a TCP port number (1-65535)`);
  return +v;
}

function usage(msg) {
  const e = new Error(msg);
  e.usage = true;
  return e;
}

export const SHARE_HELP = [
  'broizer share [--app PORT]... [--allow NODEKEY]...   on the machine with the daemon: serve it over tailcat',
  'broizer share --connect ADDR [--port PORT] [--app PORT]...   on your laptop: forward the same ports here',
  'broizer share --via ssh HOST [--app PORT]...         print the matching ssh -L line instead',
  'broizer share --identity                             print this machine\'s tailcat key, for --allow on the other side',
];

// argv (after "share") -> { mode: 'serve'|'connect'|'ssh'|'identity'|'help', apps, allow, addr?, host?, port? }
// Throws errors with .usage set.
export function parseShareArgs(argv) {
  const out = { mode: 'serve', apps: [], allow: [] };
  const a = [...argv];
  const value = (name) => {
    const v = a.shift();
    if (v === undefined || v.startsWith('--')) throw usage(`${name} needs a value`);
    return v;
  };
  while (a.length) {
    const arg = a.shift();
    if (arg === '--app') for (const p of value('--app').split(',')) out.apps.push(parsePort(p));
    else if (arg === '--allow') {
      for (const k of value('--allow').split(',')) {
        if (!validNodeKey(k)) throw usage(`--allow takes a tailcat node key (nodekey: and 64 hex digits, from \`broizer share --identity\` on the other side), not "${k}"`);
        out.allow.push(k);
      }
    } else if (arg === '--connect') { out.mode = setMode(out.mode, 'connect'); out.addr = value('--connect'); }
    else if (arg === '--via') {
      const how = value('--via');
      if (how !== 'ssh') throw usage(`--via only knows "ssh", not "${how}"`);
      out.mode = setMode(out.mode, 'ssh');
      out.host = value('--via ssh');
    } else if (arg === '--port') out.port = parsePort(value('--port'));
    else if (arg === '--identity') out.mode = setMode(out.mode, 'identity');
    else if (arg === '--help' || arg === '-h' || arg === 'help') out.mode = 'help';
    else throw usage(`unknown argument "${arg}"`);
  }
  if (out.mode === 'help') return out;
  if (out.mode === 'connect' && !validAddress(out.addr)) throw usage('that is not a tailcat address (it starts with "tc"; copy it whole from `broizer share` on the other side)');
  if (out.mode === 'ssh' && (!out.host || out.host.startsWith('-') || /\s/.test(out.host))) throw usage(`"${out.host}" is not an ssh host`);
  if (out.allow.length && out.mode !== 'serve') throw usage('--allow only applies when serving (plain `broizer share`)');
  if (out.port && out.mode === 'serve') throw usage('--port is for --connect and --via; when serving, the running daemon\'s port is used');
  if (out.mode === 'identity' && out.apps.length) throw usage('--identity takes no ports');
  out.apps = [...new Set(out.apps)];
  out.allow = [...new Set(out.allow)];
  return out;
}

function setMode(cur, next) {
  if (cur !== 'serve' && cur !== next) throw usage(`--${cur === 'ssh' ? 'via' : cur} and --${next === 'ssh' ? 'via' : next} do not go together`);
  return next;
}

// Daemon first, then the app ports, without repeats.
export const portList = (daemonPort, apps = []) => [...new Set([daemonPort, ...apps])];

export function serveArgv({ daemonPort, apps = [], allow = [] }) {
  return ['serve', '--json', '--key=new', '--log', ...(allow.length ? ['--allow=' + allow.join(',')] : []), portList(daemonPort, apps).join(',')];
}

export const forwardArgv = ({ addr, daemonPort, apps = [] }) => ['forward', addr, ...portList(daemonPort, apps).map(String)];

// The {"listenAddr": ...} line `tailcat serve --json` writes once ready.
export function addressFromJson(line) {
  try {
    const a = JSON.parse(line).listenAddr;
    return validAddress(a) ? a : null;
  } catch { return null; }
}

const appFlags = (apps) => apps.map((p) => ` --app ${p}`).join('');
const portFlag = (p) => (p === DEFAULT_PORT ? '' : ` --port ${p}`);

// What `broizer share` prints once tailcat is ready. The only place the address appears.
export function serveText({ addr, daemonPort, apps = [], allow = [] }) {
  return {
    address: addr,
    connect: `broizer share --connect ${addr}${portFlag(daemonPort)}${appFlags(apps)}`,
    plain: `tailcat forward ${forwardArgv({ addr, daemonPort, apps }).slice(1).join(' ')}`,
    warning: 'The address is a secret: whoever has it reaches this daemon (and the listed ports) as if local. Send it privately; Ctrl-C closes the tunnel and the address dies with it.',
    allow: allow.length ? `Only ${allow.length === 1 ? 'this key is' : 'these keys are'} let in: ${allow.join(', ')}` : 'Any holder of the address is let in. To pin a laptop: run `broizer share --identity` there, then restart here with --allow <its key>.',
  };
}

export function localUrls({ daemonPort, apps = [] }) {
  const base = `http://127.0.0.1:${daemonPort}`;
  return [
    { label: 'broizer', url: base + '/', note: 'landing page, bookmarklet' },
    ...apps.filter((p) => p !== daemonPort).map((p) => ({ label: 'app', url: `http://localhost:${p}/`, note: '' })),
    { label: 'viewer', url: base + '/view', note: 'if `broizer view` is available on the other side' },
  ];
}

export function sshLine({ host, daemonPort, apps = [] }) {
  return ['ssh', '-N', ...portList(daemonPort, apps).flatMap((p) => ['-L', `${p}:127.0.0.1:${p}`]), host].join(' ');
}

// `tailcat genkey --list` output -> the argv that prints this machine's client key.
// Client modes (forward) load the key named client-default on their own, so
// that is the one to create and report.
export function identityArgv(listOutput) {
  const names = String(listOutput || '').split(/\s+/).filter(Boolean);
  return names.includes('client-default') ? ['printpub'] : ['genkey', '--client', '--key=client-default'];
}

export function portBusyText(port, daemonPort) {
  return `local port ${port} is already in use` + (port === daemonPort
    ? ' (a local broizer daemon? `broizer stop` it first, or the tunnel would not reach the remote one)'
    : ' (stop what listens there first)') +
    '. share keeps the same port numbers on both sides on purpose: the daemon bakes http://127.0.0.1:<port> into the bookmarklet and the page script, and routing matches the page\'s port.';
}
