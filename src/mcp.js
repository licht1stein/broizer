// `broizer mcp`: the per-agent MCP shim (stdio). Thin by design: it connects
// to the machine's daemon over the Unix socket (starting the daemon if it is
// not running), registers this project, registers the tools declared in
// core/tools.js, and turns daemon pushes into MCP notifications (also
// declared there) so new comments reach the agent without polling.
import { agentLabel } from './core/agents.js';
import { spawn } from 'node:child_process';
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
  const child = spawn(process.execPath, [CLI, 'daemon', '--quiet'], { detached: true, stdio: 'ignore', env: process.env });
  child.unref();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await sleep(100);
    try { return await connectUnix(sock); } catch (e) { if (Date.now() > deadline) throw new Error('could not start the broizer daemon: ' + e.message); }
  }
}

export async function runShim({ agent: agentOpt, root: rootOpt, onPin, transport, stdio = false } = {}) {
  const root = rootOpt || P.projectRoot();
  const cfg = P.projectConfig(root);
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
        'The browser tool drives a Playwright browser (or, with `tab`, the human\'s own tab when allowed). Target elements by text/role/label directly or by ref; every action returns the settled page (compact snapshot or just the changes). ' +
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
      const hello = await d.call('hello', { root, name: cfg.name, origins: cfg.origins, strictOrigins: cfg.strictOrigins, agent: agentName(), client: lowLevel.getClientVersion() || null });
      d.on('push', (e, data) => onPush(e, data).catch(() => {}));
      // Daemon restarted or crashed: reconnect (restarting it if needed) while the client is here.
      d.on('close', () => { daemon = null; if (!stopping) setTimeout(() => { if (!stopping) ensure().catch(() => {}); }, 1000); });
      daemon = d;
      // Anything that arrived while we were disconnected gets announced now.
      if (hello) {
        const r = await d.call('pins.list', { status: 'pending' }).catch(() => ({ pins: [] }));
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
