// Playwright-backed browser control through the daemon (skipped without
// playwright-core or a Chrome/Chromium on the machine).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { browserPath } from '../src/browser/session.js';
import { connectUnix } from '../src/rpc.js';
import { startDemo } from '../examples/serve.mjs';
import { daemon, tmpDir, project, post, until } from './helpers.js';

let hasPlaywright = true;
try { await import('playwright-core'); } catch { hasPlaywright = false; }
const skip = !hasPlaywright ? 'playwright-core not installed' : !(await browserPath()) ? 'no Chrome/Chromium found (broizer install --browser)' : false;

async function setup(t) {
  process.env.BROIZER_HEADLESS = '1';
  const root = project(tmpDir('tt-browser'), 'shop');
  const d = await daemon();
  const demo = await startDemo(0, '127.0.0.1', d.base);
  const origin = `http://localhost:${demo.address().port}`;
  const a = await connectUnix(d.socket);
  t.after(async () => { a.close(); await d.close(); demo.close(); });
  await a.call('hello', { root, agent: 'claude@shop' });
  const b = (action, args = {}) => a.call('browser', { action, args });
  return { d, a, b, root, origin };
}
const ref = (re, text) => {
  const m = re.exec(text);
  assert.ok(m, `no match for ${re} in:\n${text}`);
  return m[1];
};

test('browser: refs, targets by text/label, diff, errors, pins, Stop', { skip, timeout: 60000 }, async (t) => {
  const { d, a, b, root, origin } = await setup(t);
  const url = origin + '/';
  await post(d.base, '/events', { events: [{ type: 'pin', comment: 'Make Save wider', url, selector: 'button[data-testid="save"]', tab: 't_h' }] }, { origin });

  const nav = await b('goto', { url });
  assert.match(nav.text, /### Page\n- URL: http:\/\/localhost/);
  assert.match(nav.text, /button "Save changes" \[ref=e\d+\]/);
  assert.match(nav.text, /### Comments on this page[\s\S]*Make Save wider/);
  assert.doesNotMatch(nav.text, /\[cursor=pointer\]/, 'compact snapshot');
  const filled = await b('fill', { label: 'Display name', text: 'Grace' });
  assert.match(filled.text, /### Snapshot changes|no changes/, 'second look at the same page is a diff');
  assert.match((await b('eval', { code: '() => document.querySelector("[name=display_name]").value' })).text, /Grace/);
  const clicked = await b('click', { text: 'console.error' });
  assert.match(clicked.text, /New errors and warnings[\s\S]*Saving failed/);
  assert.doesNotMatch(clicked.text, /should-be-scrubbed/, 'console text is scrubbed');
  await b('goto', { url: origin + '/' });   // leaving the page aborts the client's /live stream
  const net = await b('network');
  assert.match(net.text, /GET http:\/\/localhost/, 'the site\'s own requests are listed');
  assert.doesNotMatch(net.text, new RegExp(d.base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'broizer\'s own client traffic is not in the network log');
  const shot = await b('screenshot');
  assert.ok(shot.image && Buffer.from(shot.image, 'base64').subarray(1, 4).toString() === 'PNG');
  await assert.rejects(b('click', {}), /needs a target/);
  await assert.rejects(b('click', { text: 'No such button' }), /no visible element matches text "No such button"[\s\S]*### Snapshot/);
  await assert.rejects(b('run_code', { code: 'async (page) => 1' }), /run_code is off/);

  // pins created inside the agent's session belong to the agent's project
  const pushed = [];
  a.on('push', (e, x) => pushed.push([e, x]));
  await b('eval', { code: '() => window.__broizer.pin("From the session", document.querySelector("h1"))' });
  const [, created] = await until(() => pushed.find(([e]) => e === 'pin.created'));
  assert.equal(created.pin.project, root);
  assert.equal(created.pin.session, 'shop');

  // the page never sees the install key or the session token in a URL
  const urls = (await b('eval', { code: '() => performance.getEntriesByType("resource").map((e) => e.name).join(" ")' })).text;
  assert.doesNotMatch(urls, /test-secret-123|[?&]k=/);
  assert.doesNotMatch(urls, new RegExp([...d.browsers.tokens().keys()][0]));

  // the human presses Stop on the strip (their page carries the session token)
  const token = [...d.browsers.tokens().keys()][0];
  assert.equal((await post(d.base, '/sessions/shop/stop', {}, { origin, 'x-broizer-key': token })).status, 200);
  await assert.rejects(b('snapshot'), /pressed Stop/);
  await post(d.base, '/sessions/shop/resume', {}, { origin, 'x-broizer-key': token });
  assert.match((await b('snapshot')).text, /### Snapshot/);
  assert.equal((await a.call('tabs.list', {})).sessions[0].name, 'shop');
  await b('close');
});

test('browser: forms, upload, dialogs, popups, slow content, SPA routes, iframes, stale refs, crash', { skip, timeout: 90000 }, async (t) => {
  const { d, b, origin } = await setup(t);
  const nav = await b('goto', { url: origin + '/lab.html' });
  const file = path.join(tmpDir('tt-up'), 'avatar.png');
  fs.writeFileSync(file, 'png');

  // one call fills a whole form (text, select, checkbox, file) and submits
  const r = await b('fill', { fields: [{ label: 'Email', value: 'ada@example.com' }, { label: 'Plan', value: 'pro' }, { label: 'I agree', value: true }, { label: 'Avatar', value: file }] });
  assert.doesNotMatch(r.text, /Error/);
  const done = await b('click', { role: 'button', name: 'Sign up' });
  assert.match(done.text, /Signed up ada@example.com on pro \(terms ok\) with avatar.png/);

  // upload without a target: the only file input
  await b('upload', { filepath: file });

  // dialogs: accepted by default and reported; dismiss per call; prompt text
  assert.match((await b('click', { text: 'Delete account' })).text, /dialog: confirm "Really delete\?" -> accepted[\s\S]*Deleted/);
  assert.match((await b('click', { text: 'Delete account', dialog: 'dismiss' })).text, /-> dismissed[\s\S]*Kept/);
  assert.match((await b('click', { text: 'Rename', prompt_text: 'Grace' })).text, /Name: Grace/);

  // slow content: the click settles; wait for text; then read it
  await b('click', { text: 'Load report' });
  const waited = await b('wait', { text: '42', timeout: 5 });
  assert.match(waited.text, /42/);
  assert.match((await b('text', { grep: 'Total' })).text, /Total\s*42/);

  // SPA client routing
  assert.match((await b('click', { text: 'About' })).text, /About view/);
  assert.match((await b('back')).text, /Home view/);

  // cross-origin iframe content has refs and can be clicked
  const snap = await b('snapshot');
  const frameBtn = ref(/button "Frame button" \[ref=(f\d+e\d+)\]/, snap.text);
  assert.match((await b('click', { ref: frameBtn })).text, /Frame clicked/);
  assert.match((await b('click', { text: 'Frame clicked' })).text, /found in frame http:\/\/127\.0\.0\.1/, 'text targets reach into iframes');

  // popup: followed automatically
  const pop = await b('click', { text: 'Open help' });
  assert.match(pop.text, /opened a new tab; now controlling it/);
  assert.match(pop.text, /Save changes/);
  assert.match((await b('tab_select', { index: 0 })).text, /\*\[0\] http:\/\/localhost:\d+\/lab\.html/);
  // target=_blank link: its tab opens a beat after the click; still followed
  assert.match((await b('click', { text: 'Widget docs' })).text, /opened a new tab; now controlling it[\s\S]*Frame button/);
  // and back to the lab
  assert.doesNotMatch((await b('tab_select', { index: 0 })).text, /opened a new tab/);
  // check by the row's text: the unlabeled checkbox next to "Walk dog"
  assert.match((await b('check', { text: 'Walk dog' })).text, /checkbox \[checked\]/);
  await assert.rejects(b('check', { text: 'Load report' }), /not a checkbox[\s\S]*### Snapshot/);

  // stale ref: fast, helpful error with a fresh snapshot
  const t0 = Date.now();
  await assert.rejects(b('click', { ref: 'e99999' }), /not on the page any more[\s\S]*### Snapshot/);
  assert.ok(Date.now() - t0 < 5000, 'no 15 s timeout');

  // snapshot ref= and grep=
  const navRef = ref(/navigation \[ref=(e\d+)\]/, (await b('snapshot')).text);
  const scoped = (await b('snapshot', { ref: navRef })).text;
  assert.match(scoped, /### Snapshot of e\d+[\s\S]*link "About"/);
  assert.doesNotMatch(scoped, /Sign up/);
  assert.match((await b('snapshot', { grep: 'Sign up' })).text, /button "Sign up"/);

  // the browser dies: the next action reopens it where it was
  const s = d.browsers.sessions.get('shop');
  await s.browser.close();
  await until(() => s.crashed);
  const back = await b('snapshot');
  assert.match(back.text, /reopened at http:\/\/localhost:\d+\/lab\.html/);
  await b('close');
});

test('browser: fill submit:true submits from a select, checkbox or file input too', { skip, timeout: 60000 }, async (t) => {
  const { b, origin } = await setup(t);
  await b('goto', { url: origin + '/lab.html' });
  const sub = await b('fill', { fields: [{ label: 'Email', value: 'bob@example.com' }, { label: 'I agree', value: true }, { label: 'Plan', value: 'pro' }], submit: true });
  assert.match(sub.text, /Signed up bob@example.com on pro \(terms ok\)/);
});

test('browser: the agent can click what sits under its own "is driving" strip', { skip, timeout: 60000 }, async (t) => {
  const { b, origin } = await setup(t);
  await b('goto', { url: origin + '/lab.html' });
  await b('eval', { code: `() => { const n = document.createElement('button'); n.textContent = 'Under the strip'; n.onclick = () => (n.textContent = 'Clicked under'); n.style.cssText = 'position:fixed;top:14px;left:50%;transform:translateX(-50%);width:420px;height:30px;z-index:10'; document.body.appendChild(n); }` });
  const t0 = Date.now();
  const r = await b('click', { text: 'Under the strip', timeout: 4 });
  assert.match(r.text, /Clicked under/);
  assert.ok(Date.now() - t0 < 3500, 'no wait for the covered element');
});

test('browser: the agent cursor leaves soon after the action ends (the page may have changed under it)', { skip, timeout: 60000 }, async (t) => {
  const { b, origin } = await setup(t);
  await b('goto', { url: origin + '/lab.html' });
  const probe = (end) => `async () => { const B = window.__broizer; B.drive({ action: 'click' }); B.fx({ x: 20, y: 20, width: 40, height: 20, label: 'click' });
    ${end ? "B.drive({ action: null });" : ''} await new Promise((r) => setTimeout(r, 1000)); return B.ui.agentCursor(); }`;
  assert.match((await b('eval', { code: probe(false) })).text, /true/, 'still pointing while the action runs');
  assert.match((await b('eval', { code: probe(true) })).text, /false/, 'gone 0.7 s after the action ended');
});

test('view: a second browser watches the session and drives it with mouse and keyboard; follows popups and a crash', { skip, timeout: 120000 }, async (t) => {
  const { d, a, b, origin } = await setup(t);
  await b('goto', { url: origin + '/lab.html' });
  const r = await a.call('tabs.list', {});
  assert.equal(r.sessions[0].view, 'broizer view --session shop', 'agents learn that a view exists ...');
  assert.doesNotMatch(JSON.stringify(r), /bz_view_/, '... never its token');
  const cli = await connectUnix(d.socket);
  const { url } = await cli.call('view.open', {});
  cli.close();

  const { chromium } = await import('playwright-core');
  const vb = await chromium.launch({ headless: true, executablePath: await browserPath() });
  t.after(() => vb.close());
  const vctx = await vb.newContext({ viewport: { width: 1000, height: 720 } });
  const v = await vctx.newPage();
  await v.goto(url);
  await v.waitForFunction(() => window.__view.frames > 0, null, { timeout: 10000 });
  assert.equal(new URL(v.url()).hash, '', 'the token leaves the address bar');
  await v.waitForFunction(() => window.__view.meta && /lab\.html/.test(window.__view.meta.url) && window.__view.meta.agent === 'claude@shop');

  const P = () => d.browsers.sessions.get('shop').page;
  const val = (sel) => P().evaluate((s) => document.querySelector(s).value, sel);
  // agent page CSS px -> a point on the viewer's picture
  const toViewer = async (sel) => {
    const box = await P().locator(sel).boundingBox();
    const rc = await v.evaluate(() => window.__view.rect());
    const vp = P().viewportSize();
    return { x: rc.x + ((box.x + box.width / 2) / vp.width) * rc.width, y: rc.y + ((box.y + box.height / 2) / vp.height) * rc.height };
  };
  const clickIn = async (sel) => { const p = await toViewer(sel); await v.mouse.click(p.x, p.y); };

  // click focuses the field; typing, Backspace, a shortcut (select all), Tab and Enter all land
  await clickIn('[name=email]');
  await until(() => P().evaluate(() => document.activeElement?.name === 'email'));
  await v.keyboard.type('ada@example.coX');
  await v.keyboard.press('Backspace');
  await v.keyboard.type('m');
  await until(async () => (await val('[name=email]')) === 'ada@example.com', 5000);
  await v.keyboard.press('Control+A');
  await v.keyboard.type('Grace@Example.com');
  await until(async () => (await val('[name=email]')) === 'Grace@Example.com', 5000);
  await v.keyboard.press('Tab');
  await until(() => P().evaluate(() => document.activeElement?.name === 'plan'));
  await v.keyboard.press('Shift+Tab');
  await until(() => P().evaluate(() => document.activeElement?.name === 'email'));
  await v.keyboard.press('Enter');
  await until(() => P().evaluate(() => /Signed up/.test(document.getElementById('result').textContent)), 5000);
  assert.match((await b('snapshot')).text, /Signed up Grace@Example\.com on free/, 'Enter submitted the form; the agent reads the result');

  // a button click through the picture (the dialog it opens is the session's to answer)
  await clickIn('#confirm');
  await until(() => P().evaluate(() => document.getElementById('dialog-out').textContent === 'Deleted'));

  // paste: the viewer's clipboard goes in as text
  await vctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: d.base });
  await clickIn('[name=email]');
  await v.keyboard.press('Control+A');
  await v.evaluate(() => navigator.clipboard.writeText('pasted@example.com'));
  await v.keyboard.press('Control+V');
  await until(async () => (await val('[name=email]')) === 'pasted@example.com', 5000);

  // wheel scrolls the page
  await P().evaluate(() => { document.body.style.minHeight = '4000px'; });
  const mid = await v.evaluate(() => { const r = window.__view.rect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await v.mouse.move(mid.x, mid.y);
  await v.mouse.wheel(0, 600);
  await until(() => P().evaluate(() => window.scrollY > 100), 5000);

  // the viewer's own controls: go to a URL, back
  await v.fill('#url', origin + '/index.html');
  await v.press('#url', 'Enter');
  await until(() => /index\.html/.test(P().url()), 8000);
  await v.waitForFunction(() => /index\.html/.test(window.__view.meta.url));
  await v.click('#back');
  await until(() => /lab\.html/.test(P().url()), 8000);

  // follows the session: a popup the agent opens, then tab_select back
  await b('click', { text: 'Open help' });
  await v.waitForFunction(() => /index\.html/.test(window.__view.meta.url) && window.__view.meta.tabs === 2 && window.__view.meta.tab === 1, null, { timeout: 8000 });
  const before = await v.evaluate(() => window.__view.frames);
  await b('tab_select', { index: 0 });
  await v.waitForFunction(() => /lab\.html/.test(window.__view.meta.url) && window.__view.meta.tab === 0, null, { timeout: 8000 });
  await v.waitForFunction((n) => window.__view.frames > n, before, { timeout: 8000 });

  // the browser crashes and the agent's next action reopens it: the picture comes back
  const s = d.browsers.sessions.get('shop');
  await s.browser.close();
  await v.waitForFunction(() => window.__view.meta.crashed === true, null, { timeout: 8000 });
  await b('snapshot');
  const n0 = await v.evaluate(() => window.__view.frames);
  await v.waitForFunction((n) => !window.__view.meta.crashed && /lab\.html/.test(window.__view.meta.url) && window.__view.frames > n, n0, { timeout: 10000 });
  await clickIn('#confirm');
  await until(() => P().evaluate(() => document.getElementById('dialog-out').textContent === 'Deleted'), 5000);

  // the agent closes the session: the viewer says so, and its link is dead
  await b('close');
  await v.waitForFunction(() => window.__view.state === 'closed', null, { timeout: 8000 });
  assert.match(await v.textContent('#msg'), /closed this browser session/);
  await v.reload();
  await v.waitForFunction(() => window.__view.state === 'denied');
  assert.match(await v.textContent('#msg'), /not open|does not work/);
});
