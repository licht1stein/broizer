// End-to-end smoke test (npm run smoke):
//   daemon (real CLI) + two projects with their own dev servers and their own
//   MCP agent (SDK stdio clients spawning `broizer mcp`) + a headless Chrome
//   playing the human. Checks routing, pushed notifications (no polling),
//   claim/reply/resolve reflected live in the page, Playwright browser control
//   with refs and the human's pins in the snapshot, live-tab control, hooks.
// BROIZER_SCREENSHOTS=docs/img npm run smoke  refreshes the README images.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, CLI, sleep, cleanups, freePort, child, until, humanBrowser, agent, project, tmp } from './lib.mjs';

const SHOTS = process.env.BROIZER_SCREENSHOTS;
const step = (m) => console.log('\u2713 ' + m);
const work = tmp('broizer-smoke-');
const home = path.join(work, 'home');
const port = await freePort();
const env = { BROIZER_HOME: home, BROIZER_PORT: String(port), BROIZER_HEADLESS: '1', NO_COLOR: '1' };
const base = `http://127.0.0.1:${port}`;
const shot = async (page, name) => { if (SHOTS) await page.shot(path.join(SHOTS, name)); };

async function main() {
  // --- daemon
  const daemon = child(process.execPath, [CLI, 'daemon'], { env: { ...process.env, ...env } });
  await until(() => daemon.out.includes('running'), 8000, 'daemon');
  globalThis.__daemonOut = () => daemon.out;
  step(`daemon up: ${base}, socket ${path.join(home, 'agent.sock')} (mode ${(fs.statSync(path.join(home, 'agent.sock')).mode & 0o777).toString(8)})`);

  // --- two projects, each with a dev server
  const projA = project(work, 'shop');
  const projB = project(work, 'admin', { config: { origins: [] } });
  const portA = await freePort();
  const portB = await freePort();
  fs.writeFileSync(path.join(projB, '.broizer.json'), JSON.stringify({ origins: [`http://localhost:${portB}`] }));
  const serve = (cwd, p) => child(process.execPath, [path.join(ROOT, 'examples', 'serve.mjs'), String(p)], { cwd, env: { ...process.env, BROIZER_BASE: base } });
  const devA = serve(projA, portA); // routed by "which process serves this port" (cwd inside shop/)
  const devB = serve(work, portB); // routed by .broizer.json origins
  await until(() => devA.out.includes('demo app') && devB.out.includes('demo app'), 5000, 'dev servers');

  // --- agents
  const A = await agent('claude-code', projA, env);
  const B = await agent('codex', projB, env);
  await A.client.subscribeResource({ uri: 'broizer://pins/pending' });
  await until(async () => (await (await fetch(base + '/health')).json()).agents === 2, 5000, 'agents registered');
  step('two agents connected through `broizer mcp` (shop: claude-code, admin: codex)');

  // --- the human comments
  const page = await humanBrowser(work);
  assert.ok(page, 'needs Chrome for the smoke test');
  await page.send('Page.navigate', { url: `http://localhost:${portA}/` });
  await until(() => page.evaluate('!!(window.__broizer && window.__broizer.ui) && document.readyState === "complete"'), 8000, 'client');
  await sleep(400);
  const box = await page.evaluate('(() => { const r = document.querySelector("[data-testid=save]").getBoundingClientRect(); return { x: r.left + r.width * 0.7, y: r.top + r.height / 2 }; })()');
  await page.key('c', 'KeyC', 67, 0, 'c');
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
  await sleep(150);
  await shot(page, 'comment-mode.png');
  await page.click(box.x, box.y);
  await sleep(200);
  await page.send('Input.insertText', { text: 'The Save label is cut off. Make the button wide enough for "Save changes".' });
  await shot(page, 'new-comment.png');
  const t0 = Date.now();
  await page.key('Enter', 'Enter', 13, 2);
  const pushed = await until(() => A.pushed.find((n) => n.method === 'notifications/claude/channel'), 5000, 'channel push to agent A');
  const pinId = pushed.params.meta.pin_id;
  step(`human pinned the Save button via comment mode; agent A got notifications/claude/channel in ${pushed.at - t0} ms (no polling): ${pushed.params.content.slice(0, 90)}…`);
  assert.ok(A.pushed.some((n) => n.method === 'notifications/message'), 'logging notification');
  assert.ok(A.pushed.some((n) => n.method === 'notifications/resources/updated'), 'resource updated');
  await sleep(300);
  assert.equal(B.pushed.filter((n) => n.method === 'notifications/claude/channel').length, 0, 'agent B must not get shop pins');
  step('also pushed as MCP logging + resources/updated; agent B (other project) got nothing');

  // --- agent works the pin, page updates live
  const claim = await A.call('claim', { id: pinId });
  assert.equal(claim.json.pin.claimed_by, 'claude-code@shop');
  await until(async () => (await page.evaluate('window.__broizer.ui.pins()')).some((p) => p.id === pinId && p.status === 'claimed'), 3000, 'claimed in page');
  const item = await A.call('get_item', { id: pinId });
  assert.equal(item.json.pin.selector, 'button[data-testid="save"]');
  await A.call('reply', { id: pinId, message: 'On it. Should it match the Cancel button height too?' });
  await until(async () => (await page.evaluate('window.__broizer.ui.pins()')).find((p) => p.id === pinId).thread >= 3, 3000, 'reply in page');
  await sleep(500);
  await shot(page, 'thread.png');
  step('agent claimed (page shows "claude-code@shop is on it") and replied; the thread updated live in the open bubble');

  // human answers in the bubble -> pushed back to the agent
  await page.send('Input.insertText', { text: 'Yes, same height please.' });
  await page.key('Enter', 'Enter', 13, 2);
  const back = await until(() => A.pushed.find((n) => n.method === 'notifications/claude/channel' && n.params.meta?.event === 'reply'), 4000, 'human reply pushed');
  step(`human replied in the bubble; pushed to the agent: ${back.params.content.slice(0, 70)}…`);
  await A.call('resolve', { id: pinId, note: 'Set min-width: 140px on .save and matched the Cancel height.' });
  await until(async () => (await page.evaluate('window.__broizer.ui.pins()')).find((p) => p.id === pinId).status === 'resolved', 3000, 'resolved in page');
  step('agent resolved; the marker turned into a green check');

  // a second, region comment that stays open (for the panel and the Playwright snapshot)
  const card = await page.evaluate('(() => { const r = document.querySelectorAll(".card")[1].getBoundingClientRect(); return { x: r.left + 12, y: r.top + 50, x2: r.right - 30, y2: r.top + 120 }; })()');
  await page.key('Escape', 'Escape', 27);
  await page.key('c', 'KeyC', 67, 0, 'c');
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: card.x, y: card.y, button: 'left', clickCount: 1 });
  for (let i = 1; i <= 6; i++) await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: card.x + ((card.x2 - card.x) * i) / 6, y: card.y + ((card.y2 - card.y) * i) / 6, buttons: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: card.x2, y: card.y2, button: 'left', clickCount: 1 });
  await sleep(200);
  await page.send('Input.insertText', { text: 'These buttons feel cramped; add more spacing between them.' });
  await page.key('Enter', 'Enter', 13, 2);
  const second = await until(() => A.pushed.filter((n) => n.method === 'notifications/claude/channel' && n.params.meta?.number === '2')[0], 4000, 'region pin push');
  await page.key('Escape', 'Escape', 27);
  await page.evaluate('window.__broizer.ui.panel(true)');
  await sleep(450);
  await shot(page, 'panel.png');
  await page.evaluate('window.__broizer.ui.panel(false)');
  step('dragged a region for comment #2; the comments panel lists open and resolved threads');

  // --- Playwright browser control by the agent
  const nav = await A.call('browser', { action: 'goto', url: `http://localhost:${portA}/` });
  assert.match(nav.text, /### Snapshot/);
  assert.match(nav.text, /button "console.error" \[ref=e\d+\]/);
  assert.match(nav.text, /Comments on this page[\s\S]*#2 .*cramped/, 'snapshot lists the human comment');
  const ref = /button "console.error" \[ref=(e\d+)\]/.exec(nav.text)[1];
  step(`agent: browser goto -> snapshot with refs and the human's open comment #2 (Playwright, headless)`);
  const clicked = await A.call('browser', { action: 'click', ref });
  assert.match(clicked.text, /New errors and warnings[\s\S]*Saving failed/);
  const shotR = await A.call('browser', { action: 'screenshot' });
  const img = shotR.content.find((c) => c.type === 'image');
  assert.ok(img && img.data.length > 1000);
  if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'agent-driving.png'), Buffer.from(img.data, 'base64'));
  const filtered = await A.call('browser', { action: 'snapshot', filter: 'button' });
  assert.match(filtered.text, /### Snapshot matching \/button\/i[\s\S]*button "Save changes"/);
  step(`agent clicked ${ref} by ref (console error came back inline), took a screenshot (image content) and filtered a snapshot`);
  const status = spawn(process.execPath, [CLI, 'status'], { env: { ...process.env, ...env } });
  let st = '';
  status.stderr.on('data', (d) => (st += d));
  await new Promise((r) => status.on('close', r));
  assert.match(st, /browser\s+shop/);

  // --- live-tab control of the human's own tab
  await page.evaluate('window.__broizer.ui.control(true)');
  await sleep(300);
  const tabs = await A.call('tabs');
  const human = tabs.json.tabs.find((t) => t.control);
  assert.ok(human, 'human tab with control on');
  const snap = await A.call('browser', { tab: human.id, action: 'snapshot' });
  const liveRef = /button "fetch → 404" \[ref=(e\d+)\]/.exec(snap.text)[1];
  await A.call('browser', { tab: human.id, action: 'fill', ref: /textbox[^\n]*\[ref=(e\d+)\]/.exec(snap.text)[1], text: 'Grace' });
  assert.equal(await page.evaluate('document.querySelector("[name=display_name]").value'), 'Grace');
  await A.call('browser', { tab: human.id, action: 'click', ref: liveRef });
  await sleep(1700);
  const logs = await A.call('recent_logs', { kinds: ['network'] });
  assert.match(logs.text, /404 GET http:\/\/[^\s]*\/api\/missing/);
  assert.doesNotMatch(logs.text, /abc123/);
  await shot(page, 'live-control.png');
  await page.evaluate('window.__broizer.ui.control(false)');
  await assert.rejects(A.call('browser', { tab: human.id, action: 'snapshot' }), /not allowed agent control|agent control is off/);
  step('human switched on "Let agents drive": agent filled the input and clicked by ref in the human tab (404 captured, token scrubbed); switched off -> refused');

  // --- routing by .broizer.json origins: project B
  await page.send('Page.navigate', { url: `http://127.0.0.1:${portB}/` });
  await until(() => page.evaluate('!!(window.__broizer && window.__broizer.ui)'), 8000, 'client on B');
  await page.evaluate('window.__broizer.pin("Admin header is misaligned", document.querySelector("h1"))');
  const bPush = await until(() => B.pushed.find((n) => n.method === 'notifications/claude/channel'), 4000, 'push to B');
  assert.ok(!A.pushed.some((n) => n.params?.meta?.pin_id === bPush.params.meta.pin_id), 'A did not get B\'s pin');
  step('a pin on the admin app (matched by .broizer.json origins) went only to agent B');

  // --- .feedback mirror
  const mirror = path.join(projA, '.feedback');
  assert.ok(fs.existsSync(path.join(mirror, 'pins', pinId + '.json')));
  assert.match(fs.readFileSync(path.join(mirror, 'PENDING.md'), 'utf8'), /cramped/);
  step('.feedback/ mirror written in the shop project (pins/, PENDING.md, events.jsonl)');

  // --- Claude Code hooks: init, prompt context, asyncRewake wake
  const init = spawn(process.execPath, [CLI, 'init'], { cwd: projA, env: { ...process.env, ...env } });
  await new Promise((r) => init.on('close', r));
  const mcpJson = JSON.parse(fs.readFileSync(path.join(projA, '.mcp.json'), 'utf8'));
  assert.ok(mcpJson.mcpServers.broizer.args.includes('mcp'));
  const settings = JSON.parse(fs.readFileSync(path.join(projA, '.claude', 'settings.local.json'), 'utf8'));
  assert.equal(settings.hooks.Stop[0].hooks[0].asyncRewake, true);
  const runHook = (which, input) => new Promise((resolve) => {
    const h = spawn(process.execPath, [CLI, 'hook', which], { env: { ...process.env, ...env } });
    let out = '', err = '';
    h.stdout.on('data', (d) => (out += d));
    h.stderr.on('data', (d) => (err += d));
    h.on('close', (code) => resolve({ code, out, err }));
    h.stdin.end(JSON.stringify(input));
  });
  const prompt = await runHook('prompt', { session_id: 's1', cwd: projA, hook_event_name: 'UserPromptSubmit' });
  assert.match(JSON.parse(prompt.out).hookSpecificOutput.additionalContext, /cramped/);
  const waking = runHook('wake', { session_id: 's1', cwd: projA, hook_event_name: 'Stop' });
  await sleep(500);
  await fetch(base + '/events', { method: 'POST', headers: { origin: `http://localhost:${portA}` }, body: JSON.stringify({ events: [{ type: 'pin', comment: 'Footer link is broken', url: `http://localhost:${portA}/`, tab: 't_x' }] }) });
  const woke = await waking;
  assert.equal(woke.code, 2);
  assert.match(woke.err, /Footer link is broken/);
  step('broizer init wrote .mcp.json + hooks; UserPromptSubmit hook adds open comments; the asyncRewake hook exited 2 with the new comment (wakes an idle Claude)');

  console.log('\nsmoke test passed');
}

main().then(
  async () => { for (const c of cleanups.reverse()) try { await c(); } catch {} process.exit(0); },
  async (e) => { console.error('\nsmoke test FAILED:', e); if (globalThis.__daemonOut) console.error('--- daemon output ---\n' + globalThis.__daemonOut()); for (const c of cleanups.reverse()) try { await c(); } catch {} process.exit(1); }
);
