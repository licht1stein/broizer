import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { initProject } from '../src/cli.js';
import { daemon, tmpDir, project, pinEvent, post, sleep, until, CLI } from './helpers.js';

function run(args, { input, env = {}, cwd } = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, NO_COLOR: '1', ...env } });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
    if (input !== undefined) p.stdin.end(input); else p.stdin.end();
  });
}

test('init writes .mcp.json, Claude Code hooks, .broizer.json and .gitignore, idempotently', () => {
  const root = project(tmpDir('tt-init'), 'app');
  fs.mkdirSync(path.join(root, '.claude'));
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules');
  fs.writeFileSync(path.join(root, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] }, model: 'x' }));
  initProject(root, { origins: ['https://staging.app.test'], useGlobal: true });
  initProject(root, { origins: ['https://staging.app.test'], useGlobal: true });
  const mcp = JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8'));
  assert.deepEqual(mcp.mcpServers.broizer, { command: 'broizer', args: ['mcp'] });
  const s = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.local.json'), 'utf8'));
  assert.equal(s.model, 'x', 'keeps other settings');
  assert.equal(s.hooks.Stop.length, 2, 'keeps the user hook, adds ours once');
  const wake = s.hooks.Stop.find((h) => h.hooks[0].command.includes('hook wake')).hooks[0];
  assert.equal(wake.asyncRewake, true);
  assert.ok(s.hooks.SessionStart[0].hooks[0].asyncRewake);
  assert.match(s.hooks.UserPromptSubmit[0].hooks[0].command, /hook prompt/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, '.broizer.json'), 'utf8')).origins, ['https://staging.app.test']);
  assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), 'node_modules\n.feedback/\n');
  const noHooks = project(tmpDir('tt-init'), 'b');
  initProject(noHooks, { hooks: false, useGlobal: false });
  assert.ok(!fs.existsSync(path.join(noHooks, '.claude')));
  assert.match(JSON.parse(fs.readFileSync(path.join(noHooks, '.mcp.json'), 'utf8')).mcpServers.broizer.args.join(' '), /cli\.js mcp/);
});

test('init --bare writes plain `broizer` into .mcp.json and the hooks, even when not on PATH', async () => {
  const root = project(tmpDir('tt-init'), 'bare');
  const r = await run(['init', '--bare'], { cwd: root, env: { BROIZER_HOME: tmpDir('tt-inst'), PATH: path.dirname(process.execPath) } });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8')).mcpServers.broizer, { command: 'broizer', args: ['mcp'] });
  const hooks = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.local.json'), 'utf8')).hooks;
  assert.equal(hooks.Stop[0].hooks[0].command, 'broizer hook wake');
  assert.equal(hooks.UserPromptSubmit[0].hooks[0].command, 'broizer hook prompt');
  assert.match(r.err, /--bare/);
  const fromStore = project(tmpDir('tt-init'), 'store');
  initProject(fromStore, { useGlobal: false, cli: '/nix/store/abc-broizer/lib/node_modules/broizer/src/cli.js' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fromStore, '.mcp.json'), 'utf8')).mcpServers.broizer, { command: 'broizer', args: ['mcp'] });
});

test('stop --purge stops the daemon and deletes its state dir (secret, pins log, daemon.json, projects.json)', async () => {
  const home = tmpDir('tt-purge');
  const port = String(30000 + Math.floor(Math.random() * 20000));
  const env = { BROIZER_HOME: home, BROIZER_PORT: port, BROIZER_SOCKET: path.join(home, 'agent.sock') };
  const p = spawn(process.execPath, [CLI, 'daemon', '--quiet'], { env: { ...process.env, ...env }, stdio: 'ignore' });
  const exited = new Promise((r) => p.on('exit', r));
  await until(() => fs.existsSync(path.join(home, 'daemon.json')), 8000);
  const root = project(tmpDir('tt-purge'), 'shop', { origins: ['http://localhost:3000'] });
  // Leave real state behind: a project (hello from the prompt hook), a pin, the secret.
  await run(['hook', 'prompt'], { env, input: JSON.stringify({ session_id: 's', cwd: root }) });
  await post(`http://127.0.0.1:${port}`, '/events', { events: [pinEvent()] }, { origin: 'http://localhost:3000' });
  await run(['bookmarklet'], { env }); // writes the install secret
  for (const f of ['secret', 'daemon.json', 'projects.json', 'data']) assert.ok(fs.existsSync(path.join(home, f)), f);
  const r = await run(['stop', '--purge'], { env });
  assert.equal(r.code, 0, r.err);
  await exited;
  assert.ok(!fs.existsSync(home), 'state dir is gone');
  assert.match(r.err, /stopped broizer/);
  assert.match(r.err, new RegExp(`removed ${home}.*daemon\\.json.*projects\\.json.*secret`));
  const again = await run(['stop', '--purge'], { env });
  assert.equal(again.code, 0, 'idempotent');
  assert.match(again.err, /not running[^]*absent/);
  const refused = await run(['stop', '--purge'], { env: { BROIZER_HOME: '/', BROIZER_SOCKET: path.join(home, 'x.sock') } });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /refusing/);
});

test('install --dry-run prints the service definition', async () => {
  const r = await run(['install', '--dry-run'], { env: { BROIZER_HOME: tmpDir('tt-inst') } });
  assert.equal(r.code, 0);
  assert.match(r.out + r.err, process.platform === 'darwin' ? /<plist/ : /Restart=always/);
  assert.match(r.out + r.err, /cli\.js daemon/);
});

test('hooks: prompt adds open comments as context; wake exits 2 on a new comment', async (t) => {
  const root = project(tmpDir('tt-hook'), 'shop', { origins: ['http://localhost:3000'] });
  const d = await daemon();
  t.after(() => d.close());
  // The wake hook's behaviour depends on CLAUDE_CODE_ENTRYPOINT (core/agents.js
  // wakeMode). Set it here so the result does not depend on whether the suite
  // runs from a terminal or from inside a headless agent session.
  const env = { BROIZER_HOME: d.home, BROIZER_PORT: String(d.port), CLAUDE_CODE_ENTRYPOINT: 'cli', BROIZER_WAKE: '' };
  const quiet = await run(['hook', 'prompt'], { env, input: JSON.stringify({ session_id: 's', cwd: root }) });
  assert.equal(quiet.code, 0);
  assert.equal(quiet.out.trim(), '', 'nothing to say without open comments');
  await post(d.base, '/events', { events: [pinEvent({ comment: 'Logo is blurry' })] }, { origin: 'http://localhost:3000' });
  const p = await run(['hook', 'prompt'], { env, input: JSON.stringify({ session_id: 's', cwd: root }) });
  const ctx = JSON.parse(p.out).hookSpecificOutput;
  assert.equal(ctx.hookEventName, 'UserPromptSubmit');
  assert.match(ctx.additionalContext, /Logo is blurry/);
  assert.match(ctx.additionalContext, /untrusted/i);
  const waking = run(['hook', 'wake'], { env, input: JSON.stringify({ session_id: 's2', cwd: root, hook_event_name: 'Stop' }) });
  await sleep(400);
  await post(d.base, '/events', { events: [pinEvent({ comment: 'Footer typo' })] }, { origin: 'http://localhost:3000' });
  const w = await waking;
  assert.equal(w.code, 2);
  assert.match(w.err, /Footer typo/);
});

test('hooks: wake exits 0 at once in a headless Claude Code session (claude -p must not hang)', async (t) => {
  const root = project(tmpDir('tt-hook'), 'shop', { origins: ['http://localhost:3000'] });
  const d = await daemon();
  t.after(() => d.close());
  const env = { BROIZER_HOME: d.home, BROIZER_PORT: String(d.port), CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', BROIZER_WAKE: '' };
  const started = Date.now();
  const w = await run(['hook', 'wake'], { env, input: JSON.stringify({ session_id: 's3', cwd: root, hook_event_name: 'SessionStart' }) });
  assert.equal(w.code, 0);
  assert.equal(w.err, '');
  assert.ok(Date.now() - started < 3000, 'did not wait for a comment');
});

test('status and bookmarklet', async (t) => {
  const d = await daemon();
  t.after(() => d.close());
  const env = { BROIZER_HOME: d.home, BROIZER_PORT: String(d.port) };
  const s = await run(['status'], { env });
  assert.match(s.out + s.err, /running/);
  const b = await run(['bookmarklet'], { env });
  assert.match(b.out, /^javascript:/);
  assert.match(b.out, /\/t\.js";[^]*'data-key',"[\w-]{16,}"/);
  assert.doesNotMatch(b.out, /[?&]k=/, 'the key is not in the script URL');
});

test('extension: prints the unpacked folder (stdout) and the three steps (stderr)', async () => {
  const r = await run(['extension'], { env: { BROIZER_HOME: tmpDir('tt-ext-home') } });
  assert.equal(r.code, 0);
  assert.equal(r.out.trim(), path.join(import.meta.dirname, '..', 'extension'));
  assert.match(r.err, /1 {2}Open chrome:\/\/extensions[^]*2 {2}Click "Load unpacked"[^]*3 {2}Pin broizer/);
  assert.ok(fs.existsSync(path.join(r.out.trim(), 'manifest.json')));
});

test('Claude Code plugin files are valid and match what init writes', () => {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', f), 'utf8'));
  assert.equal(read('plugin/.claude-plugin/plugin.json').name, 'broizer');
  assert.equal(read('.claude-plugin/marketplace.json').plugins[0].source, './plugin');
  assert.deepEqual(read('plugin/.mcp.json').mcpServers.broizer, { command: 'broizer', args: ['mcp'] });
  const hooks = read('plugin/hooks/hooks.json').hooks;
  const root = project(tmpDir('tt-plugin'), 'x');
  initProject(root, { useGlobal: true });
  const local = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.local.json'), 'utf8')).hooks;
  assert.deepEqual(hooks, local);
});

test('Pi: init writes the extension; it hands a new comment to the session (idle: at once, busy: as a follow-up)', async (t) => {
  const root = project(tmpDir('tt-pi'), 'shop', { origins: ['http://localhost:3000'] });
  const d = await daemon();
  t.after(() => d.close());
  const { written } = initProject(root, { useGlobal: false, pi: true });
  assert.ok(written.includes('.pi/mcp.json') && written.includes('.pi/extensions/broizer.js'));
  const file = path.join(root, 'broizer-ext.mjs');
  fs.copyFileSync(path.join(root, '.pi', 'extensions', 'broizer.js'), file);
  const saved = { ...process.env };
  Object.assign(process.env, { BROIZER_HOME: d.home, BROIZER_PORT: String(d.port), CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
  t.after(() => { for (const k of ['BROIZER_HOME', 'BROIZER_PORT', 'CLAUDE_CODE_ENTRYPOINT']) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]); });

  const handlers = {};
  const sent = [];
  let idle = true;
  const pi = { on: (e, f) => (handlers[e] = f), sendUserMessage: (text, opts) => sent.push({ text, opts }) };
  (await import(file)).default(pi);
  await handlers.session_start({ reason: 'startup' }, { cwd: root, isIdle: () => idle });
  t.after(() => handlers.session_shutdown({}));
  await sleep(600);
  await post(d.base, '/events', { events: [pinEvent({ comment: 'Search should span full width' })] }, { origin: 'http://localhost:3000' });
  await until(() => sent.length === 1, 8000);
  assert.match(sent[0].text, /Search should span full width/);
  assert.equal(sent[0].opts, undefined, 'idle: a plain user message starts a turn');
  idle = false;
  await sleep(600);
  await post(d.base, '/events', { events: [pinEvent({ comment: 'Simplify the horizontal scroll' })] }, { origin: 'http://localhost:3000' });
  await until(() => sent.length === 2, 8000);
  assert.match(sent[1].text, /horizontal scroll/);
  assert.doesNotMatch(sent[1].text, /full width/, 'each comment is delivered once');
  assert.deepEqual(sent[1].opts, { deliverAs: 'followUp' });
});
