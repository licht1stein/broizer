import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { initProject } from '../src/cli.js';
import { defaultSearchPath, defaultBroizerCmd } from '../src/sys/launch.js';
import { connectUnix } from '../src/rpc.js';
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
  const fakeHome = tmpDir('tt-init-home');
  const r = await run(['init', '--bare'], { cwd: root, env: { HOME: fakeHome, XDG_CONFIG_HOME: path.join(fakeHome, '.config'), BROIZER_HOME: tmpDir('tt-inst'), PATH: path.dirname(process.execPath) } });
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

test('init detects installed agents (claude, codex, opencode, pi, agy) and updates their global configs; --no-global skips them', async () => {
  const root = project(tmpDir('tt-init-global'), 'app');
  const fakeHome = tmpDir('tt-init-global-home');
  const fakeXdg = path.join(fakeHome, '.config');
  const binDir = tmpDir('tt-init-global-bin');
  for (const name of ['claude', 'codex', 'opencode', 'pi', 'agy']) {
    const f = path.join(binDir, name);
    fs.writeFileSync(f, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  // Seed pre-existing configs to verify preservation.
  fs.writeFileSync(path.join(fakeHome, '.claude.json'), JSON.stringify({ otherSetting: true }));
  fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'model = "o3"\n');
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'config'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.gemini', 'config', 'mcp_config.json'), '');
  fs.writeFileSync(path.join(fakeHome, '.gemini', 'config', 'hooks.json'), JSON.stringify({ keep: { PreInvocation: [{ type: 'command', command: 'echo keep' }] } }));

  const env = { HOME: fakeHome, XDG_CONFIG_HOME: fakeXdg, BROIZER_HOME: tmpDir('tt-inst-g'), PATH: `${binDir}:${path.dirname(process.execPath)}` };

  // --no-global leaves every global config untouched.
  const skipped = await run(['init', '--bare', '--no-global'], { cwd: root, env });
  assert.equal(skipped.code, 0, skipped.err);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fakeHome, '.claude.json'), 'utf8')), { otherSetting: true });
  assert.ok(!fs.existsSync(path.join(fakeHome, '.pi', 'agent', 'mcp.json')));

  // Default init writes all 5 global configs and is idempotent.
  const r = await run(['init', '--bare'], { cwd: root, env });
  assert.equal(r.code, 0, r.err);
  const claude = JSON.parse(fs.readFileSync(path.join(fakeHome, '.claude.json'), 'utf8'));
  assert.equal(claude.otherSetting, true);
  assert.deepEqual(claude.mcpServers.broizer, { type: 'stdio', command: 'broizer', args: ['mcp'] });
  const codex = fs.readFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'utf8');
  assert.match(codex, /model = "o3"[\s\S]*\[mcp_servers\.broizer\][\s\S]*command = "broizer"[\s\S]*default_tools_approval_mode = "approve"/);
  const opencode = JSON.parse(fs.readFileSync(path.join(fakeXdg, 'opencode', 'opencode.json'), 'utf8'));
  assert.deepEqual(opencode.mcp.servers.broizer, { type: 'local', command: ['broizer', 'mcp'] });
  const pi = JSON.parse(fs.readFileSync(path.join(fakeHome, '.pi', 'agent', 'mcp.json'), 'utf8'));
  assert.deepEqual(pi.mcpServers.broizer, { command: 'broizer', args: ['mcp'] });
  const agy = JSON.parse(fs.readFileSync(path.join(fakeHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
  assert.deepEqual(agy.mcpServers.broizer, { command: 'broizer', args: ['mcp'] });
  const claudeHooks = JSON.parse(fs.readFileSync(path.join(fakeHome, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claudeHooks.hooks.Stop[0].hooks[0].asyncRewake, true);
  assert.ok(fs.existsSync(path.join(fakeHome, '.pi', 'agent', 'extensions', 'broizer-wake.js')), 'pi wake extension installed');
  const agyHooks = JSON.parse(fs.readFileSync(path.join(fakeHome, '.gemini', 'config', 'hooks.json'), 'utf8'));
  assert.ok(agyHooks.keep, 'existing Antigravity hooks preserved');
  assert.equal(agyHooks.broizer.PreInvocation[0].command, 'broizer hook agy');

  const again = await run(['init', '--bare'], { cwd: root, env });
  assert.equal(again.code, 0, again.err);
  assert.match(again.err, /already set/);
  assert.equal(fs.readFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'utf8'), codex);

  // `broizer uninstall` removes broizer from all 5 global configs and project .mcp.json / hooks, preserving user data.
  const un = await run(['uninstall'], { cwd: root, env });
  assert.equal(un.code, 0, un.err);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fakeHome, '.claude.json'), 'utf8')), { otherSetting: true, mcpServers: {} });
  assert.equal(fs.readFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'utf8'), 'model = "o3"\n');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fakeXdg, 'opencode', 'opencode.json'), 'utf8')), { mcp: { servers: {} } });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fakeHome, '.pi', 'agent', 'mcp.json'), 'utf8')), { mcpServers: {} });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fakeHome, '.gemini', 'config', 'mcp_config.json'), 'utf8')), { mcpServers: {} });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fakeHome, '.claude', 'settings.json'), 'utf8')), {});
  assert.ok(!fs.existsSync(path.join(fakeHome, '.pi', 'agent', 'extensions', 'broizer-wake.js')), 'pi wake extension removed');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fakeHome, '.gemini', 'config', 'hooks.json'), 'utf8')), { keep: { PreInvocation: [{ type: 'command', command: 'echo keep' }] } });
  assert.ok(!fs.existsSync(path.join(root, '.mcp.json')), 'empty .mcp.json removed');
  assert.ok(!fs.existsSync(path.join(root, '.claude', 'settings.local.json')), 'empty settings.local.json removed');

  const unAgain = await run(['uninstall'], { cwd: root, env });
  assert.equal(unAgain.code, 0, unAgain.err);
  assert.match(unAgain.err, /no broizer MCP config found/);
});

test('stop --purge stops the daemon and deletes its state dir (secret, pins log, daemon.json, projects.json)', async (t) => {
  const home = tmpDir('tt-purge');
  const userHome = tmpDir('tt-purge-user');
  const port = String(30000 + Math.floor(Math.random() * 20000));
  const env = { HOME: userHome, BROIZER_HOME: home, BROIZER_PORT: port, BROIZER_SOCKET: path.join(home, 'agent.sock') };
  const p = spawn(process.execPath, [CLI, 'daemon', '--quiet'], { env: { ...process.env, ...env }, stdio: 'ignore' });
  t.after(() => { try { p.kill('SIGKILL'); } catch {} });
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
  const refused = await run(['stop', '--purge'], { env: { HOME: userHome, BROIZER_HOME: '/', BROIZER_SOCKET: path.join(home, 'x.sock') } });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /refusing/);
});

test('install --dry-run prints the service definition with PATH', async () => {
  const r = await run(['install', '--dry-run'], { env: { BROIZER_HOME: tmpDir('tt-inst') } });
  assert.equal(r.code, 0);
  assert.match(r.out + r.err, process.platform === 'darwin' ? /<plist[\s\S]*<key>PATH<\/key>/ : /Restart=always[\s\S]*Environment="PATH=/);
  assert.match(r.out + r.err, /cli\.js daemon/);
});

test('defaultSearchPath + defaultBroizerCmd: includes macOS Homebrew/user bin dirs and resolves stable macOS path', () => {
  const macPath = defaultSearchPath({ env: { PATH: '/usr/bin:/bin' }, home: '/Users/ada', platform: 'darwin' });
  assert.match(macPath, /\/opt\/homebrew\/bin/);
  assert.match(macPath, /\/Users\/ada\/\.local\/bin/);
  assert.match(macPath, /\/Users\/ada\/\.opencode\/bin/);

  const fakeBin = tmpDir('tt-mac-bin');
  const broizerBin = path.join(fakeBin, 'broizer');
  fs.writeFileSync(broizerBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const resolved = defaultBroizerCmd({ env: { PATH: fakeBin }, home: '/Users/ada', platform: 'darwin' });
  assert.deepEqual(resolved.cmd, [broizerBin], 'macOS uses stable absolute broizer path so GUI apps find it without shell PATH');
  const bare = defaultBroizerCmd({ bare: true, env: { PATH: fakeBin }, home: '/Users/ada', platform: 'darwin' });
  assert.deepEqual(bare.cmd, ['broizer'], '--bare still forces bare broizer');
});

test('setup --dry-run prints the service definition and detected MCP configs without writing them', async () => {
  const fakeHome = tmpDir('tt-setup-home');
  const binDir = tmpDir('tt-setup-bin');
  for (const name of ['claude', 'pi', 'agy']) fs.writeFileSync(path.join(binDir, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const env = { HOME: fakeHome, XDG_CONFIG_HOME: path.join(fakeHome, '.config'), BROIZER_HOME: tmpDir('tt-setup-st'), PATH: `${binDir}:${path.dirname(process.execPath)}` };
  const r = await run(['setup', '--dry-run', '--bare'], { env });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out + r.err, process.platform === 'darwin' ? /<plist/ : /Restart=always/);
  assert.match(r.err, /Claude Code.*would update/);
  assert.match(r.err, /pi.*would update/);
  assert.match(r.err, /Antigravity.*would update/);
  assert.ok(!fs.existsSync(path.join(fakeHome, '.claude.json')), 'dry-run does not write global configs');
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

  // Antigravity PreInvocation hook: injects open comments on invocationNum 0, skips mid-turn steps.
  const agy0 = await run(['hook', 'agy'], { env, cwd: root, input: JSON.stringify({ event: 'PreInvocation', invocationNum: 0 }) });
  assert.equal(agy0.code, 0);
  const agyOut = JSON.parse(agy0.out);
  assert.match(agyOut.injectSteps[0].systemMessage.systemMessage, /Logo is blurry/);
  const agy1 = await run(['hook', 'agy'], { env, cwd: root, input: JSON.stringify({ event: 'PreInvocation', invocationNum: 1 }) });
  assert.equal(agy1.code, 0);
  assert.deepEqual(JSON.parse(agy1.out), {});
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

test('clean CLI, POST /pins/clear, and retention auto-prune remove old resolved comments cleanly', async (t) => {
  const rootA = project(tmpDir('tt-clean'), 'shop', { origins: ['http://localhost:3000'] });
  const rootB = project(tmpDir('tt-clean'), 'blog', { origins: ['http://localhost:4000'] });
  const d = await daemon();
  t.after(() => d.close());
  const env = { BROIZER_HOME: d.home, BROIZER_PORT: String(d.port) };

  // Register both projects with their origins (as broizer mcp does).
  const c = await connectUnix(d.socket);
  t.after(() => c.close());
  await c.call('hello', { root: rootA, name: 'shop', origins: ['http://localhost:3000'], agent: 'a@shop' });
  await c.call('hello', { root: rootB, name: 'blog', origins: ['http://localhost:4000'], agent: 'b@blog' });

  const evA = await post(d.base, '/events', { events: [pinEvent({ comment: 'A done' }), pinEvent({ comment: 'A open' })] }, { origin: 'http://localhost:3000' });
  const evB = await post(d.base, '/events', { events: [pinEvent({ comment: 'B done', url: 'http://localhost:4000/' })] }, { origin: 'http://localhost:4000' });
  const [aDone, aOpen] = evA.body.pins;
  const [bDone] = evB.body.pins;
  await post(d.base, `/pins/${aDone.id}/resolve`, {}, { origin: 'http://localhost:3000' });
  await post(d.base, `/pins/${bDone.id}/resolve`, {}, { origin: 'http://localhost:4000' });

  // Dry run reports count without deleting.
  const dry = await run(['clean', '--dry-run'], { cwd: rootA, env });
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.err, /would remove 1 resolved/);
  assert.equal(d.store.list({ status: 'resolved' }).length, 2);

  // `broizer clean` in rootA only removes rootA's resolved comment, leaving rootA open and rootB resolved intact.
  const cleanA = await run(['clean'], { cwd: rootA, env });
  assert.equal(cleanA.code, 0, cleanA.err);
  assert.match(cleanA.err, /cleaned 1 resolved/);
  assert.deepEqual(d.store.list({ status: 'all' }).map((p) => p.id), [aOpen.id, bDone.id]);

  // POST /pins/clear clears resolved comments for its own origin only.
  const cleared = await post(d.base, '/pins/clear', {}, { origin: 'http://localhost:4000' });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.removed, 1);
  assert.deepEqual(cleared.body.ids, [bDone.id]);
  assert.deepEqual(d.store.list({ status: 'all' }).map((p) => p.id), [aOpen.id]);

  // Offline clean (--include-open --all) works even when the daemon is not running.
  await d.close();
  const offline = await run(['clean', '--all', '--include-open'], { cwd: rootA, env });
  assert.equal(offline.code, 0, offline.err);
  assert.match(offline.err, /cleaned 1 comment/);

  // Auto-prune on daemon startup removes resolved comments older than retentionDays, keeping recent ones and open ones.
  const oldHome = tmpDir('tt-retention');
  let clock = Date.parse('2026-11-01T00:00:00Z');
  const d1 = await daemon({ home: oldHome, now: () => clock, retentionDays: 0 });
  const r1 = await post(d1.base, '/events', { events: [pinEvent({ comment: 'ancient done' }), pinEvent({ comment: 'ancient open' })] }, { origin: 'http://localhost:3000' });
  await post(d1.base, `/pins/${r1.body.pins[0].id}/resolve`, {}, { origin: 'http://localhost:3000' });
  clock += 20 * 86_400_000;
  const r2 = await post(d1.base, '/events', { events: [pinEvent({ comment: 'fresh done' })] }, { origin: 'http://localhost:3000' });
  await post(d1.base, `/pins/${r2.body.pins[0].id}/resolve`, {}, { origin: 'http://localhost:3000' });
  await d1.close();

  const d2 = await daemon({ home: oldHome, now: () => clock + 86_400_000, retentionDays: 14 });
  t.after(() => d2.close());
  assert.deepEqual(d2.store.list({ status: 'all' }).map((p) => p.comment), ['ancient open', 'fresh done']);
});
