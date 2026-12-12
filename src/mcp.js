// `broizer mcp`: the per-agent MCP shim (stdio). Thin by design: it connects
// to the machine's daemon over the Unix socket (starting the daemon if it is
// not running), registers this project, registers the tools declared in
// core/tools.js, and turns daemon pushes into MCP notifications (also
// declared there) so new comments reach the agent without polling.
import { agentLabel, cleanLabel, formatSessionTerminal } from './core/agents.js';
import { resolveAgentSummary } from './sys/sessions.js';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SubscribeRequestSchema, UnsubscribeRequestSchema, SetLevelRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import fs from 'node:fs';
import { connectUnix } from './rpc.js';
import * as P from './paths.js';
import { TOOLS, UNTRUSTED, schemaOf, failure, notificationsFor, pinLine, pinRow, wakeText, replyLine, awaitingItem } from './core/tools.js';

export { pinLine, UNTRUSTED, wakeText, replyLine, awaitingItem };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, 'cli.js');
const VERSION = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Connect to the daemon; start it (detached) if nobody is listening.
// A client launched with a trimmed environment (MCP clients often pass only
// HOME/PATH) computes a different socket than the daemon's; the daemon's
// daemon.json in the state dir names the real one.
const advertisedSocket = () => {
  try { return JSON.parse(fs.readFileSync(path.join(P.stateDir(), 'daemon.json'), 'utf8')).socket || null; } catch { return null; }
};

// Start the daemon so that it outlives this process. Under a systemd user
// manager it gets its own transient unit: a caller that runs inside a unit with
// KillMode=control-group (some VM bridges run every forwarded command in one; so does a
// login session with KillUserProcesses) would otherwise take the daemon and its
// browser down when it exits. Anywhere else, or if that fails: a detached child.
function startDaemon(sock) {
  const argv = [process.execPath, CLI, 'daemon', '--quiet'];
  const uid = process.getuid?.();
  const run = process.env.XDG_RUNTIME_DIR || (uid != null ? `/run/user/${uid}` : null);
  if (process.platform === 'linux' && process.env.BROIZER_NO_SYSTEMD !== '1' && run && fs.existsSync(path.join(run, 'systemd', 'private'))) {
    const unit = 'broizer-daemon-' + crypto.createHash('sha256').update(sock).digest('hex').slice(0, 10);
    const keep = Object.keys(process.env).filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)).map((k) => `--setenv=${k}`);
    const r = spawnSync('systemd-run', ['--user', '--quiet', '--collect', '--no-block', `--unit=${unit}`, '--description=broizer daemon (started on demand)', ...keep, '--', ...argv],
      { stdio: 'ignore', timeout: 5000, env: { ...process.env, XDG_RUNTIME_DIR: run } });
    if (r.status === 0) return;
  }
  const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: 'ignore', env: process.env });
  child.unref();
}

export async function connectDaemon({ autostart = true, timeoutMs = 6000 } = {}) {
  const sock = P.socketPath();
  for (const s of [...new Set([sock, advertisedSocket()].filter(Boolean))]) {
    try {
      return await connectUnix(s);
    } catch (e) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(e.code)) throw e;
    }
  }
  if (!autostart) throw Object.assign(new Error('broizer daemon is not running'), { code: 'ENOENT' });
  startDaemon(sock);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await sleep(100);
    try { return await connectUnix(sock); } catch (e) { if (Date.now() > deadline) throw new Error('could not start the broizer daemon: ' + e.message); }
  }
}

function collectSessionInfo(root) {
  let branch = null;
  try {
    const r = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 300, stdio: ['ignore', 'pipe', 'ignore'] });
    if (r.status === 0) {
      const b = String(r.stdout || '').trim();
      if (b && b !== 'HEAD') branch = b.slice(0, 60);
      else if (b === 'HEAD') {
        const s = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 300, stdio: ['ignore', 'pipe', 'ignore'] });
        if (s.status === 0 && s.stdout.trim()) branch = s.stdout.trim().slice(0, 20);
      }
    }
  } catch {}
  let subdir = null;
  try {
    const rel = path.relative(root, process.cwd());
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) subdir = rel.slice(0, 60);
  } catch {}
  let tty = '';
  if (process.platform === 'linux' && process.ppid) {
    try {
      const link = fs.readlinkSync(`/proc/${process.ppid}/fd/0`);
      if (/^\/dev\/(pts\/|tty)/.test(link)) tty = link;
    } catch {}
  }
  let tmux = '';
  if (process.env.TMUX && process.env.TMUX_PANE) {
    try {
      const r = spawnSync('tmux', ['display-message', '-p', '-t', process.env.TMUX_PANE, '#S:#W'], { encoding: 'utf8', timeout: 250, stdio: ['ignore', 'pipe', 'ignore'] });
      if (r.status === 0) tmux = String(r.stdout || '').trim().slice(0, 48);
    } catch {}
  }
  return {
    branch,
    subdir,
    terminal: formatSessionTerminal({ env: process.env, tty, tmux }),
    pid: process.ppid || process.pid,
    label: cleanLabel(process.env.BROIZER_LABEL),
  };
}

export async function runShim({ agent: agentOpt, root: rootOpt, onPin, transport, stdio = false } = {}) {
  const root = rootOpt || P.projectRoot();
  const cfg = P.projectConfig(root);
  const sessionInfo = collectSessionInfo(root);
  let daemon = null;
  const subscribed = new Set();
  const announced = new Set(); // pin ids this agent has been told about

  const server = new McpServer(
    { name: 'broizer', version: VERSION },
    {
      capabilities: { resources: { subscribe: true, listChanged: true }, logging: {}, experimental: { 'claude/channel': {} } },
      instructions:
        'broizer relays comments a human leaves on web pages (Figma-style pins anchored to elements) and lets you drive a browser. ' +
        'New comments arrive by themselves as <channel source="broizer" ...> events, as resource updates on broizer://pins/pending, or via hooks; you can also call list_pending or watch. ' +
        'Workflow: claim (returns the full item), fix, then resolve with a one-line note; reply to ask the human something (they see it live). ' +
        'The browser tool prefers the human\'s connected extension tab (check `tabs`; auto-selected when "Let agents drive" is on). If their extension tab is open with control off, ask them to switch on "Let agents drive" rather than spawning a separate Playwright browser. Target elements by text/role/label/selector or by ref; every action returns the settled page. ' +
        'When multiple agents are connected, you can pass `label` (a short 2-4 word task name) and/or `claim_tab` to `tabs` so the human can identify your session or bind a specific tab exclusively to you. ' +
        UNTRUSTED,
    }
  );
  const lowLevel = server.server;
  const agentName = () => agentOpt || process.env.BROIZER_AGENT || `${agentLabel(lowLevel.getClientVersion()?.name)}@${cfg.name}`;

  // Execute notification effects (data from core/tools.js).
  const notify = async (list) => { for (const n of list) await lowLevel.notification(n).catch(() => {}); };
  function runOnPin(p) {
    if (!onPin) return;
    const child = spawn(onPin, { shell: true, stdio: 'ignore', env: { ...process.env, BROIZER_PIN_ID: p.id, BROIZER_PIN_NUMBER: String(p.number), BROIZER_PIN_URL: String(p.url || ''), BROIZER_PROJECT: root } });
    child.on('error', () => {});
    child.unref();
  }
  async function onPush(event, data) {
    if (event === 'pin.created') {
      if (announced.has(data.pin.id)) return;
      announced.add(data.pin.id);
      runOnPin(data.pin);
    }
    if (event === 'pin.batch') {
      data = { ...data, pins: data.pins.filter((p) => !announced.has(p.id)) };
      if (!data.pins.length) return;
      for (const p of data.pins) { announced.add(p.id); runOnPin(p); }
      if (data.pins.length === 1) { event = 'pin.created'; data = { pin: data.pins[0] }; }
    }
    await notify(notificationsFor(event, data, { subscribed }));
  }

  let stopping = false;
  let connecting = null;
  async function ensure() {
    if (daemon && !daemon.closed) return daemon;
    if (connecting) return connecting;
    connecting = (async () => {
      const d = await connectDaemon();
      const sessionId = process.env.ANTIGRAVITY_CONVERSATION_ID || process.env.CLAUDE_SESSION_ID || process.env.CODEX_THREAD_ID || process.env.OPENCODE_SESSION_ID || null;
      const clientInfo = lowLevel.getClientVersion() || null;
      const summary = resolveAgentSummary({ client: clientInfo, pid: sessionInfo.pid, sessionId, root }) || {};
      const hello = await d.call('hello', {
        root, name: cfg.name, origins: cfg.origins, strictOrigins: cfg.strictOrigins, browser: cfg.browser,
        agent: agentName(), client: clientInfo, sessionId: summary.conversationId || sessionId,
        ...sessionInfo,
        title: summary.title || null,
        preview: summary.preview || null,
        lastUserInputAt: summary.lastUserInputAt || null,
      });
      d.on('push', (e, data) => onPush(e, data).catch(() => {}));
      // Daemon restarted or crashed: reconnect (restarting it if needed) while the client is here.
      d.on('close', () => { daemon = null; if (!stopping) setTimeout(() => { if (!stopping) ensure().catch(() => {}); }, 1000); });
      daemon = d;
      // Anything that arrived while we were disconnected gets announced now.
      if (hello) {
        const r = await d.call('pins.list', { status: 'pending', silent: true }).catch(() => ({ pins: [] }));
        for (const p of r.pins) if (!announced.has(p.id) && wasConnected) await onPush('pin.created', { pin: p });
        for (const p of r.pins) announced.add(p.id);
      }
      wasConnected = true;
      return d;
    })();
    try { return await connecting; } finally { connecting = null; }
  }
  let wasConnected = false;
  const call = async (method, params) => (await ensure()).call(method, params);

  lowLevel.setRequestHandler(SubscribeRequestSchema, async (req) => { subscribed.add(req.params.uri); return {}; });
  lowLevel.setRequestHandler(UnsubscribeRequestSchema, async (req) => { subscribed.delete(req.params.uri); return {}; });
  lowLevel.setRequestHandler(SetLevelRequestSchema, async () => ({}));

  server.registerResource('pending', 'broizer://pins/pending', { title: 'Open comments for this project', mimeType: 'text/plain' }, async (uri) => {
    const r = await call('pins.list', { status: 'open' });
    return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: `${r.pins.length} open comment(s). ${UNTRUSTED}\n${r.pins.map(pinRow).join('\n')}` }] };
  });
  server.registerResource('pin', new ResourceTemplate('broizer://pins/{id}', { list: undefined }), { title: 'One comment thread', mimeType: 'application/json' }, async (uri, { id }) => {
    const r = await call('pins.get', { id });
    return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(r, null, 2) }] };
  });

  // Register the declarative tool table.
  const ctx = { root, pid: process.pid };
  for (const t of TOOLS) {
    server.registerTool(t.name, { description: t.description, inputSchema: schemaOf(t), annotations: t.readOnly ? { readOnlyHint: true } : undefined }, async (args) => {
      try {
        const r = await call(t.method, t.params ? t.params(args, ctx) : args);
        const next = t.then?.(r);
        const extra = next ? await call(next.method, next.params).catch(() => null) : undefined;
        return t.format(r, args, extra);
      } catch (e) {
        return failure(e.message || String(e));
      }
    });
  }

  // Connect early, so pushes flow as soon as the session starts.
  lowLevel.oninitialized = () => {
    ensure().then((d) => { if (!agentOpt) d.call('agent.rename', { agent: agentName() }).catch(() => {}); }).catch((e) => process.stderr.write(`broizer: ${e.message}\n`));
  };
  const stop = () => { if (stopping) return; stopping = true; daemon?.close(); };
  lowLevel.onclose = stop;
  if (stdio) {
    // The client went away (stdin closed): exit instead of lingering.
    process.stdin.once('end', () => { stop(); setTimeout(() => process.exit(0), 50); });
  }
  await server.connect(transport);
  return { server, ensure, root, stop };
}
