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
  const daemon = child(process.execPath, [CLI, 'daemon'], { env: { ...process.env, BROIZER_NO_CLIENT_WAKE: '1', ...env } });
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
  assert.equal(await page.evaluate('window.__broizer.ui.selector("button.save")'), 'button[data-testid="save"]', 'test ids still win');
  assert.equal(await page.evaluate('window.__broizer.ui.selector("p.row")'), 'p.row', 'a class that is unique on the page beats a positional chain');
  assert.match(await page.evaluate('window.__broizer.ui.selector("div.card")'), /:nth-of-type|^#/, 'a class shared with other elements does not identify one');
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
  await page.key('Enter', 'Enter', 13, 0); // Enter saves the comment as a draft ...
  await sleep(300);
  assert.equal(await page.evaluate('window.__broizer.ui.drafts().length'), 1, 'Enter saves a draft');
  assert.equal(await page.evaluate('window.__broizer.ui.mode()'), true, '... and comment mode stays on for the next click');
  assert.match(await page.evaluate('window.__broizer.ui.sendLabel()'), /Send \(1\)/, 'the Send button counts it');
  await sleep(300);
  assert.equal(A.pushed.filter((n) => n.method === 'notifications/claude/channel').length, 0, 'nothing is sent by saving');
  await page.key('Enter', 'Enter', 13, 10); // Ctrl+Shift+Enter sends everything
  const pushed = await until(() => A.pushed.find((n) => n.method === 'notifications/claude/channel'), 5000, 'channel push to agent A');
  const pinId = pushed.params.meta.pin_id;
  await page.evaluate(`window.__broizer.ui.open(${JSON.stringify(pinId)})`); // the thread bubble, to follow the agent live
  await sleep(500);
  assert.equal(pushed.params.meta.count, undefined, 'a single comment is a plain push, not a batch');
  assert.equal(await page.evaluate('window.__broizer.ui.mode()'), false, 'after Send, comment mode is off and the drafts are gone');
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
  assert.equal(await page.evaluate('window.__broizer.ui.workboxes()'), 1, 'claimed issue shows active work spotlight');
  assert.equal(await page.evaluate('window.__broizer.ui.agentCursor()'), true, 'agent cursor points at the claimed issue');
  const item = await A.call('get_item', { id: pinId });
  assert.equal(item.json.pin.selector, 'button[data-testid="save"]');
  await A.call('reply', { id: pinId, message: 'On it. Should it match the Cancel button height too?' });
  await until(async () => (await page.evaluate('window.__broizer.ui.pins()')).find((p) => p.id === pinId).thread >= 3, 3000, 'reply in page');
  await sleep(500);
  await shot(page, 'thread.png');
  step('agent claimed (page shows "claude-code@shop is on it") and replied; the thread updated live in the open bubble');

  // human answers in the bubble -> pushed back to the agent
  await page.send('Input.insertText', { text: 'Yes, same height please.' });
  await page.key('Enter', 'Enter', 13, 0); // plain Enter posts a reply
  const back = await until(() => A.pushed.find((n) => n.method === 'notifications/claude/channel' && n.params.meta?.event === 'reply'), 4000, 'human reply pushed');
  step(`human replied in the bubble; pushed to the agent: ${back.params.content.slice(0, 70)}…`);
  await A.call('resolve', { id: pinId, note: 'Set min-width: 140px on .save and matched the Cancel height.' });
  await until(async () => (await page.evaluate('window.__broizer.ui.pins()')).find((p) => p.id === pinId).status === 'resolved', 3000, 'resolved in page');
  assert.equal(await page.evaluate('window.__broizer.ui.workboxes()'), 0, 'resolved issue clears active work spotlight');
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
  await page.key('Enter', 'Enter', 13, 0);
  await sleep(200);
  const sendBtn = await page.evaluate('window.__broizer.ui.rect("send")');
  assert.ok(sendBtn.visible, 'the Send button is always in the cluster');
  await page.click(sendBtn.cx, sendBtn.cy); // ... or click Send (1)
  const second = await until(() => A.pushed.filter((n) => n.method === 'notifications/claude/channel' && n.params.meta?.number === '2')[0], 4000, 'region pin push');
  await page.key('Escape', 'Escape', 27);
  await page.evaluate('window.__broizer.ui.panel(true)');
  await sleep(450);
  await shot(page, 'panel.png');
  await page.evaluate('window.__broizer.ui.panel(false)');
  step('dragged a region for comment #2; the comments panel lists open and resolved threads');

  // --- the control cluster (top right) and batch comments
  await sleep(2400); // let the "resolved" toast go before the screenshots
  const ui = (expr) => page.evaluate(`window.__broizer.ui.${expr}`);
  const rect = (n) => ui(`rect(${JSON.stringify(n)})`);
  const clickOn = async (n) => { const r = await rect(n); assert.ok(r && r.visible, `${n} is visible`); await page.click(r.cx, r.cy); await sleep(150); };
  const cl = await rect('cluster');
  assert.ok(cl.x + cl.width > 1280 - 30 && cl.y + cl.height > 800 - 30, 'the cluster sits in the bottom-right corner by default');
  await shot(page, 'cluster-expanded.png');
  await clickOn('pill');
  assert.equal(await ui('isCollapsed()'), true);
  assert.equal(await page.evaluate('localStorage.getItem("broizer:collapsed")'), '1', 'collapsed state is remembered for this origin');
  const small = await rect('cluster');
  assert.ok(small.width < 200, `collapsed cluster is a small pill (${Math.round(small.width)}px)`);
  await shot(page, 'cluster-collapsed.png');
  await clickOn('pill');
  assert.equal(await ui('isCollapsed()'), false);

  const els = await page.evaluate('(() => [".card h2", "[data-testid=save]", "[name=display_name]"].map(q => { const r = document.querySelector(q).getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height / 2 }; }))()');
  const words = ['Heading is too tight to the card', 'Save button needs more contrast', 'Name field should be wider'];
  const channelPushes = () => A.pushed.filter((n) => n.method === 'notifications/claude/channel').length;
  const pushesBefore = channelPushes();
  await page.key('Escape', 'Escape', 27); // close the open thread bubble
  const addDraft = async (i, save = true) => {
    await page.click(els[i].x, els[i].y);
    await sleep(150);
    await page.send('Input.insertText', { text: words[i] });
    if (save) { await page.key('Enter', 'Enter', 13, 0); await sleep(120); }
  };
  await page.key('c', 'KeyC', 67, 0, 'c');
  await addDraft(0);
  await addDraft(1);
  await addDraft(2, false); // the third one's composer stays open for the screenshot
  assert.equal(await ui('mode()'), true, 'comment mode stays on after each comment');
  assert.deepEqual((await ui('drafts()')).map((d) => [d.number, d.text]), words.map((w, i) => [i + 1, w]));
  assert.match(await ui('sendLabel()'), /Send \(3\)/, 'the Send button shows the counter');
  assert.equal((await ui('markerStyle("' + (await ui('drafts()'))[0].id + '")')).text, 'D1', 'draft pins are D1, D2, ... so they never collide with real pin numbers');
  await sleep(400);
  assert.equal(channelPushes(), pushesBefore, 'drafts stay in the page until you send');
  await shot(page, 'batch-drafts.png');
  await page.key('Enter', 'Enter', 13, 0);
  await sleep(200);
  assert.equal(await rect('bubble'), null, 'Enter saved it and closed the composer');
  assert.equal(await ui('mode()'), true);
  // edit draft 1, remove draft 2
  await clickOn('draft1');
  await page.send('Input.insertText', { text: ' (edited)' });
  await page.key('Enter', 'Enter', 13, 0);
  await clickOn('draft2');
  await clickOn('trash');
  assert.deepEqual((await ui('drafts()')).map((d) => [d.number, d.text]), [[1, words[0] + ' (edited)'], [2, words[2]]], 'drafts can be edited and removed; numbering follows');
  // Esc closes the bubble, Esc again leaves the mode; nothing is lost silently
  await page.key('Escape', 'Escape', 27);
  await page.key('Escape', 'Escape', 27);
  assert.equal(await ui('mode()'), false);
  assert.equal((await ui('drafts()')).length, 2, 'leaving the mode keeps the drafts');
  await clickOn('discard');
  await clickOn('keep');
  assert.equal((await ui('drafts()')).length, 2, 'discard asks first; Keep leaves them alone');
  await clickOn('discard');
  await clickOn('discard');
  assert.equal((await ui('drafts()')).length, 0, 'confirmed discard removes them');
  assert.equal(channelPushes(), pushesBefore, 'nothing was sent');

  // locked target: once a click opens the comment box, moving the mouse must not
  // re-target the outline, and the draft marker and box stay put
  {
    const outline = async () => {
      const d = await page.send('DOM.getDocument', { depth: -1, pierce: true });
      const find = (n) => {
        const i = n.attributes ? n.attributes.indexOf('class') : -1;
        if (i >= 0 && n.attributes[i + 1].split(' ').includes('hover-box')) return n;
        for (const c of [...(n.children || []), ...(n.shadowRoots || [])]) { const f = find(c); if (f) return f; }
        return null;
      };
      const h = find(d.root);
      const a = (await page.send('DOM.getAttributes', { nodeId: h.nodeId })).attributes;
      const st = a[a.indexOf('style') + 1] || '';
      const shown = !/display:\s*none/.test(st);
      if (!shown) return null;
      const m = (await page.send('DOM.getBoxModel', { nodeId: h.nodeId })).model.border;
      return [m[0], m[1], m[2] - m[0], m[5] - m[1]].map(Math.round);
    };
    const box = async (sel) => page.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; })()`);
    const move = async (x, y) => { await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }); await sleep(150); };
    const near = (a, b, what) => assert.ok(a && b && a.every((v, i) => Math.abs(v - b[i]) <= 1), `${what}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    const save = await box('[data-testid=save]');
    const others = [await box('h1'), await box('h2'), await box('[data-testid=cancel]')];
    await page.key('c', 'KeyC', 67, 0, 'c');
    await move(save.cx, save.cy);
    near(await outline(), [save.l, save.t, save.w, save.h], 'hover outlines the element under the pointer');
    await page.click(save.cx, save.cy);
    await sleep(200);
    await sleep(500); // let the draft marker's drop-in animation (0.38 s, a scale) finish before measuring it
    const locked = await outline();
    near(locked, [save.l, save.t, save.w, save.h], 'after the click the outline is on the clicked element');
    const bubble0 = await rect('bubble'), d10 = await rect('draft1');
    assert.ok(bubble0 && d10, 'the comment box and the draft marker are open');
    for (const o of [...others, { cx: 30, cy: 780 }, { cx: 1200, cy: 60 }]) {
      await move(o.cx, o.cy);
      near(await outline(), locked, 'moving the mouse does not move the outline off the clicked element');
      const b = await rect('bubble'), m = await rect('draft1');
      near([b.x, b.y, b.width, b.height], [bubble0.x, bubble0.y, bubble0.width, bubble0.height], 'the comment box stays put');
      near([m.x, m.y], [d10.x, d10.y], 'the draft marker stays put');
    }
    // across broizer's own UI (the top-right cluster) and the comment box itself
    for (const n of ['cluster', 'bubble']) {
      const r = await rect(n);
      await move(r.cx, r.cy);
      near(await outline(), locked, `the outline stays on the clicked element while the pointer is over the ${n}`);
      const b = await rect('bubble');
      near([b.x, b.y, b.width, b.height], [bubble0.x, bubble0.y, bubble0.width, bubble0.height], `the comment box stays put over the ${n}`);
    }
    // a click elsewhere on the page does not re-target the open draft either
    await page.click(others[2].cx, others[2].cy);
    await sleep(150);
    assert.equal((await ui('drafts()')).length, 1, 'a click while the comment box is open adds no new draft');
    near(await outline(), locked, 'a click elsewhere does not move the outline');
    const b1 = await rect('bubble');
    near([b1.x, b1.y], [bubble0.x, bubble0.y], 'a click elsewhere does not move the comment box');
    // scroll: the outline, marker and box follow the element
    await page.evaluate('window.scrollTo(0, 120)');
    await sleep(300);
    const saveS = await box('[data-testid=save]');
    near(await outline(), [saveS.l, saveS.t, saveS.w, saveS.h], 'on scroll the outline follows the clicked element');
    await page.evaluate('window.scrollTo(0, 0)');
    await sleep(300);
    near(await outline(), locked, 'scrolling back puts it back');
    await shot(page, 'locked-target.png');
    // Esc cancels the empty draft: hover highlighting resumes from where the pointer is
    await move(others[0].cx, others[0].cy);
    await page.key('Escape', 'Escape', 27);
    await sleep(200);
    assert.equal((await ui('drafts()')).length, 0);
    assert.equal(await ui('mode()'), true, 'Esc closed the box; comment mode stays on');
    near(await outline(), [others[0].l, others[0].t, others[0].w, others[0].h], 'after cancelling, the outline is back on the element under the pointer');
    await move(save.cx, save.cy);
    near(await outline(), [save.l, save.t, save.w, save.h], 'hover highlighting follows the pointer again');
    // Enter saves a draft: the box closes and hover highlighting resumes too
    await page.click(save.cx, save.cy);
    await sleep(150);
    await page.send('Input.insertText', { text: 'locked' });
    await move(others[1].cx, others[1].cy);
    near(await outline(), [save.l, save.t, save.w, save.h], 'still locked while typing');
    await page.key('Enter', 'Enter', 13, 0);
    await sleep(200);
    near(await outline(), [others[1].l, others[1].t, others[1].w, others[1].h], 'after saving the draft, hover highlighting resumes');
    await page.key('Escape', 'Escape', 27);
    await clickOn('discard');
    if ((await ui('drafts()')).length) await clickOn('discard');
    assert.equal((await ui('drafts()')).length, 0);
    assert.equal(await ui('mode()'), false);
    step('locked target: with the comment box open, mouse moves (page, cluster, the box) and clicks do not move the outline, draft marker or box; scroll follows the element; hover resumes after Esc / Enter');
  }

  // now three comments sent with one shortcut: ONE push listing all three
  await page.key('c', 'KeyC', 67, 0, 'c');
  for (let i = 0; i < 3; i++) await addDraft(i);
  await page.key('Enter', 'Enter', 13, 10); // Ctrl+Shift+Enter
  const batchPush = await until(() => A.pushed.find((n) => n.method === 'notifications/claude/channel' && n.params.meta?.count === '3'), 5000, 'batch push');
  await sleep(400);
  assert.equal(channelPushes(), pushesBefore + 1, 'one push for three comments');
  for (const w of words) assert.ok(batchPush.params.content.includes(w), w);
  assert.match(batchPush.params.content, /3 new comments sent together/);
  const batchIds = batchPush.params.meta.pin_ids.split(',');
  assert.equal(await ui('mode()'), false, 'sending leaves comment mode');
  assert.equal((await ui('drafts()')).length, 0);
  assert.equal((await ui('pins()')).filter((p) => batchIds.includes(p.id)).length, 3, 'the page shows three real pins now');
  const listed = await A.call('list_pending');
  assert.match(listed.text, /\[1 of 3 sent together\]/);
  // markers: small, semi-transparent, outside the element they point at; H hides and shows them
  await page.key('Escape', 'Escape', 27);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 640, y: 760 });
  await sleep(2500); // the "Sent" toast goes first
  const saveBox = await page.evaluate('(() => { const r = document.querySelector("[data-testid=save]").getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; })()');
  const pinBox = await rect(`pin:${batchIds[1]}`);
  const style = await ui(`markerStyle(${JSON.stringify(batchIds[1])})`);
  assert.ok(style.opacity > 0.4 && style.opacity <= 0.6, `marker is semi-transparent (${style.opacity})`);
  assert.ok(style.width <= 24, `marker is small (${style.width}px)`);
  const overlaps = pinBox.x < saveBox.r - 1 && pinBox.x + pinBox.width > saveBox.l + 1 && pinBox.y < saveBox.b - 1 && pinBox.y + pinBox.height > saveBox.t + 1;
  assert.equal(overlaps, false, 'the marker sits beside the Save button, not on it');
  await shot(page, 'markers-shown.png');
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pinBox.cx, y: pinBox.cy });
  await sleep(400);
  assert.equal((await ui(`markerStyle(${JSON.stringify(batchIds[1])})`)).opacity, 1, 'full opacity on hover');
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 640, y: 760 });
  await page.key('h', 'KeyH', 72, 0, 'h');
  await sleep(300);
  assert.equal(await ui('hidden()'), true, 'H hides the markers');
  assert.equal((await ui(`markerStyle(${JSON.stringify(batchIds[1])})`)).display, 'none');
  assert.equal(await page.evaluate('localStorage.getItem("broizer:markers")'), 'hidden', 'remembered per origin');
  await sleep(2400);
  await shot(page, 'markers-hidden.png');
  await clickOn('eye');
  assert.equal(await ui('hidden()'), false, 'the eye button shows them again');
  assert.notEqual((await ui(`markerStyle(${JSON.stringify(batchIds[1])})`)).display, 'none');
  // each comment is its own thread
  await A.call('claim', { id: batchIds[0] });
  await A.call('reply', { id: batchIds[0], message: 'Looking at the heading first.' });
  await A.call('resolve', { id: batchIds[0], note: 'tightened the spacing' });
  assert.equal((await A.call('get_item', { id: batchIds[1] })).json.pin.status, 'pending', 'resolving one leaves the others open');
  for (const id of batchIds.slice(1)) { await A.call('claim', { id }); await A.call('resolve', { id, note: 'done' }); }
  await until(async () => (await ui('pins()')).filter((p) => batchIds.includes(p.id)).every((p) => p.status === 'resolved'), 3000, 'batch resolved in page');
  step('batch: three comments dropped in a row (mode stays on), edited and removed one, discard asks first; sent with Ctrl+Shift+Enter as ONE push; markers are small, semi-transparent and hideable; each is its own thread; control cluster top-right collapses to a pill and the state is remembered');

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
  // the cluster never blocks the agent's own clicks, expanded or collapsed
  await A.call('browser', { action: 'eval', code: `(() => { document.body.insertAdjacentHTML('beforeend', '<button id="under" style="position:fixed;bottom:14px;right:14px;z-index:1;width:84px;height:28px" onclick="window.__hits=(window.__hits||0)+1">Under it</button>'); return 1; })()` });
  await A.call('browser', { action: 'click', text: 'Under it' });
  await A.call('browser', { action: 'eval', code: 'window.__broizer.ui.collapse(true)' });
  assert.match((await A.call('browser', { action: 'eval', code: 'JSON.stringify(window.__broizer.ui.rect("stop"))' })).text, /"visible":true/, 'Stop is on the collapsed pill while the agent drives');
  await A.call('browser', { action: 'click', text: 'Under it' });
  assert.match((await A.call('browser', { action: 'eval', code: 'window.__hits' })).text, /2/, 'both clicks reached the page under the cluster');
  await A.call('browser', { action: 'eval', code: 'document.getElementById("under").remove()' });
  const shotC = (await A.call('browser', { action: 'screenshot' })).content.find((c) => c.type === 'image');
  if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'driving-collapsed.png'), Buffer.from(shotC.data, 'base64'));
  await A.call('browser', { action: 'eval', code: 'window.__broizer.ui.collapse(false)' });
  const filtered = await A.call('browser', { action: 'snapshot', filter: 'button' });
  assert.match(filtered.text, /### Snapshot matching \/button\/i[\s\S]*button "Save changes"/);
  step(`agent clicked ${ref} by ref (console error came back inline), took a screenshot (image content) and filtered a snapshot; clicks on a button hidden under the broizer cluster (expanded and collapsed) still land`);
  const status = spawn(process.execPath, [CLI, 'status'], { env: { ...process.env, ...env } });
  let st = '';
  status.stderr.on('data', (d) => (st += d));
  await new Promise((r) => status.on('close', r));
  assert.match(st, /browser\s+shop/);
  assert.match(st, /watch: broizer view --session shop/, 'status says a view is available ...');
  assert.doesNotMatch(st, /bz_view_/, '... and never shows its token');

  // --- broizer view: the human watches the agent's headless browser and takes over
  const viewCmd = spawn(process.execPath, [CLI, 'view', '--session', 'shop'], { env: { ...process.env, ...env } });
  let viewUrl = '';
  viewCmd.stdout.on('data', (d) => (viewUrl += d));
  await new Promise((r) => viewCmd.on('close', r));
  viewUrl = viewUrl.trim();
  assert.match(viewUrl, new RegExp(`^${base}/view#s=shop&t=bz_view_[A-Za-z0-9_-]{43}$`));
  assert.doesNotMatch(JSON.stringify((await A.call('tabs')).json), /bz_view_/, 'the agent\'s tabs never carry the token');
  const viewer = await humanBrowser(work, 1100, 760, 'viewer-chrome');
  await viewer.send('Page.navigate', { url: viewUrl });
  await until(() => viewer.evaluate('window.__view && window.__view.frames > 2'), 10000, 'frames in the viewer');
  assert.equal(await viewer.evaluate('location.hash'), '', 'the token left the address bar');
  // agent page CSS px -> the same spot on the viewer's picture
  const viaViewer = async (x, y) => {
    const rc = await viewer.evaluate('window.__view.rect()');
    return { x: rc.x + (x / 1280) * rc.width, y: rc.y + (y / 800) * rc.height };
  };
  const agentRect = async (expr) => JSON.parse(/\{[\s\S]*\}/.exec((await A.call('browser', { action: 'eval', code: `(() => { const r = ${expr}; return { cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; })()` })).text)[0]);
  const clickVia = async (r) => { const p = await viaViewer(r.cx, r.cy); await viewer.click(p.x, p.y); };
  const typeVia = async (s) => { for (const ch of s) await viewer.key(ch, /[a-z]/i.test(ch) ? 'Key' + ch.toUpperCase() : '', ch.toUpperCase().charCodeAt(0), /[A-Z]/.test(ch) ? 8 : 0, ch); };
  // a click
  await A.call('browser', { action: 'eval', code: `(() => { document.body.insertAdjacentHTML('beforeend', '<button id="vbtn" style="position:fixed;left:40px;bottom:40px;z-index:5" onclick="this.textContent=\\'Clicked through the viewer\\'">Viewer target</button>'); return 1; })()` });
  await clickVia(await agentRect('document.getElementById("vbtn").getBoundingClientRect()'));
  await until(async () => /Clicked through the viewer/.test((await A.call('browser', { action: 'snapshot', grep: 'viewer' })).text), 5000, 'click through the viewer');
  // typing: select all, type, Backspace
  await clickVia(await agentRect('document.querySelector("[name=display_name]").getBoundingClientRect()'));
  await viewer.key('a', 'KeyA', 65, 2); // Ctrl+A
  await typeVia('Grace Hopperr');
  await viewer.key('Backspace', 'Backspace', 8, 0);
  await until(async () => /textbox "Display name"[^\n]*Grace Hopper(?!r)/.test((await A.call('browser', { action: 'snapshot', grep: 'Display name' })).text), 5000, 'typed through the viewer');
  await shot(viewer, 'view.png');
  step('broizer view: the URL (token in the fragment) opened in a second browser; frames arrive; a click and typing (Ctrl+A, text, Backspace) went through and the agent\'s snapshot shows them');
  // a comment through the viewer: C, click the Save button, write, Enter (draft), Ctrl+Shift+Enter (send)
  const commentsBefore = A.pushed.filter((n) => n.method === 'notifications/claude/channel').length;
  await clickVia({ cx: 1200, cy: 780 }); // out of the name field first, or C types a "c" into it
  await viewer.key('c', 'KeyC', 67, 0, 'c');
  await until(async () => /true/.test((await A.call('browser', { action: 'eval', code: 'window.__broizer.ui.mode()' })).text), 4000, 'comment mode through the viewer');
  await clickVia(await agentRect('document.querySelector("[data-testid=save]").getBoundingClientRect()'));
  await sleep(300);
  await viewer.send('Input.insertText', { text: 'Seen through the viewer: Save is too close to Cancel.' });
  await viewer.key('Enter', 'Enter', 13, 0);
  await sleep(200);
  await viewer.key('Enter', 'Enter', 13, 10);
  const viaPush = await until(() => A.pushed.filter((n) => n.method === 'notifications/claude/channel').slice(commentsBefore).find((n) => /Seen through the viewer/.test(n.params.content)), 6000, 'comment pushed from the viewer');
  const viaPin = (await A.call('get_item', { id: viaPush.params.meta.pin_id })).json.pin;
  assert.equal(viaPin.selector, 'button[data-testid="save"]', 'pinned on the element clicked through the viewer');
  await A.call('claim', { id: viaPin.id });
  await A.call('resolve', { id: viaPin.id, note: 'smoke' });
  step(`comment through the viewer: C, click, text, Enter, Ctrl+Shift+Enter -> pin #${viaPin.number} on the Save button pushed to the agent`);
  // Stop in the page's overlay, pressed through the viewer, keeps the agent out; Resume lets it back
  await A.call('browser', { action: 'eval', code: 'window.__broizer.ui.collapse(true)' }); // the pill's Stop has a test hook (rect)
  const stopR = await agentRect('window.__broizer.ui.rect("stop")');
  await clickVia(stopR);
  await until(() => viewer.evaluate('window.__view.meta && window.__view.meta.paused === true'), 5000, 'viewer shows Stopped');
  await assert.rejects(A.call('browser', { action: 'snapshot' }), /pressed Stop/);
  await clickVia(stopR);
  await until(() => viewer.evaluate('window.__view.meta.paused === false'), 5000, 'viewer shows driving again');
  assert.match((await A.call('browser', { action: 'snapshot' })).text, /### Snapshot/);
  await A.call('browser', { action: 'eval', code: 'window.__broizer.ui.collapse(false)' });
  viewer.close();
  step('Stop on the overlay, clicked through the viewer, refused the agent\'s next action (viewer showed "Stopped"); Resume through the viewer let it continue');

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
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 640, y: 700 });
  await sleep(150);
  await shot(page, 'live-control.png');
  await clickOn('pill');
  assert.equal(await ui('isCollapsed()'), true);
  await clickOn('stop'); // one click on the collapsed pill's Stop switches agent control off
  await sleep(300);
  assert.ok(!(await A.call('tabs')).json.tabs.some((t) => t.control), 'Stop on the collapsed pill turned agent control off');
  await page.send('Page.reload');
  await until(() => page.evaluate('!!(window.__broizer && window.__broizer.ui) && document.readyState === "complete"'), 8000, 'client after reload');
  await sleep(300);
  assert.equal(await ui('isCollapsed()'), true, 'collapsed survives a reload');
  await ui('collapse(false)');
  await page.evaluate('window.__broizer.ui.control(false)');
  await assert.rejects(A.call('browser', { tab: human.id, action: 'snapshot' }), /not allowed agent control|agent control is off/);
  step('human switched on "Let agents drive": agent filled the input and clicked by ref in the human tab (404 captured, token scrubbed); Stop worked from the collapsed pill and the collapsed state survived a reload; switched off -> refused');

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
  const initHome = path.join(path.dirname(projA), 'init-home');
  fs.mkdirSync(initHome, { recursive: true });
  const init = spawn(process.execPath, [CLI, 'init'], { cwd: projA, env: { ...process.env, ...env, HOME: initHome, XDG_CONFIG_HOME: path.join(initHome, '.config') } });
  await new Promise((r) => init.on('close', r));
  const mcpJson = JSON.parse(fs.readFileSync(path.join(projA, '.mcp.json'), 'utf8'));
  assert.ok(mcpJson.mcpServers.broizer.args.includes('mcp'));
  const settings = JSON.parse(fs.readFileSync(path.join(projA, '.claude', 'settings.local.json'), 'utf8'));
  assert.equal(settings.hooks.Stop[0].hooks[0].asyncRewake, true);
  const runHook = (which, input) => new Promise((resolve) => {
    // Interactive Claude Code: the wake hook waits only there (core/agents.js
    // wakeMode), whatever session this smoke test itself runs in.
    const h = spawn(process.execPath, [CLI, 'hook', which], { env: { ...process.env, ...env, CLAUDE_CODE_ENTRYPOINT: 'cli', BROIZER_WAKE: '' } });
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
  const waking2 = runHook('wake', { session_id: 's2', cwd: projA, hook_event_name: 'Stop' });
  await sleep(500);
  await fetch(base + '/events', { method: 'POST', headers: { origin: `http://localhost:${portA}` }, body: JSON.stringify({ events: [1, 2].map((i) => ({ type: 'pin', comment: `Batch item ${i}`, url: `http://localhost:${portA}/`, tab: 't_x', batch: { id: 'b_hooktest', size: 2, index: i } })) }) });
  const woke2 = await waking2;
  assert.equal(woke2.code, 2);
  assert.match(woke2.err, /2 new comments[\s\S]*Batch item 1[\s\S]*Batch item 2/);
  step('broizer init wrote .mcp.json + hooks; UserPromptSubmit hook adds open comments; the asyncRewake hook exited 2 with the new comment (wakes an idle Claude)');

  console.log('\nsmoke test passed');
}

main().then(
  async () => { for (const c of cleanups.reverse()) try { await c(); } catch {} process.exit(0); },
  async (e) => { console.error('\nsmoke test FAILED:', e); if (globalThis.__daemonOut) console.error('--- daemon output ---\n' + globalThis.__daemonOut()); for (const c of cleanups.reverse()) try { await c(); } catch {} process.exit(1); }
);
