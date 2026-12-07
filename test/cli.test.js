import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { initProject } from '../src/cli.js';
import { daemon, tmpDir, project, pinEvent, post, sleep, CLI } from './helpers.js';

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
  const env = { BROIZER_HOME: d.home, BROIZER_PORT: String(d.port) };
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
