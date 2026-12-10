// End-to-end test of the browser extension (npm run smoke:extension):
//   the real daemon + an MCP agent + Chromium with extension/ loaded unpacked
//   (new headless), playing the human. No bookmarklet, no script tag:
//   - the overlay appears on a routed localhost page by itself; a comment
//     reaches the agent; its reply shows live in the page
//   - the same on a page served with a strict Content-Security-Policy
//   - a page with its own <script> tag keeps one overlay
//   - live updates still arrive after the service worker is stopped
//   - the agent drives the tab with trusted input after opt-in
//     (event.isTrusted in the page) and gets a screenshot; switching control
//     off detaches the debugger
//   - SPA navigation, reload, back/forward, a second tab, a localhost page no
//     project claims (only on request), the popup
// Needs a Chromium that honours --load-extension (branded Chrome 137+ does
// not); BROIZER_CHROME points at it. Skips (exit 0) without one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ROOT, CLI, sleep, cleanups, freePort, child, until, agent, project, tmp, findChrome } from './lib.mjs';
import { EXTENSION_ID } from '../../src/core/policy.js';

const SHOTS = process.env.BROIZER_SCREENSHOTS;
const step = (m) => console.log('✓ ' + m);
const work = tmp('broizer-ext-');
const home = path.join(work, 'home');
const port = await freePort();
const env = { BROIZER_HOME: home, BROIZER_PORT: String(port), BROIZER_HEADLESS: '1', NO_COLOR: '1' };
const base = `http://127.0.0.1:${port}`;
const EXT_DIR = path.join(ROOT, 'extension');

// The "app": one page, served on several ports (each its own origin).
const APP_JS = `
window.events = [];
addEventListener('pageshow', (e) => { if (e.persisted) window.fromBfcache = true; });
const rec = (e) => window.events.push({ type: e.type, trusted: e.isTrusted, key: e.key, value: e.target.value });
addEventListener('DOMContentLoaded', () => {
  document.querySelector('#buy').addEventListener('click', (e) => { rec(e); document.querySelector('#out').textContent = 'bought'; });
  const name = document.querySelector('#name');
  for (const t of ['keydown', 'input']) name.addEventListener(t, rec);
  document.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); window.events.push({ type: 'submit', trusted: e.isTrusted }); });
  document.querySelector('#spa').addEventListener('click', (e) => { e.preventDefault(); history.pushState({}, '', '/cart'); document.querySelector('h1').textContent = 'Cart'; });
});`;
const page = ({ scriptTag = false } = {}) => `<!doctype html><html><head><meta charset="utf-8"><title>Shop</title><script src="/app.js"></script>
${scriptTag ? `<script src="${base}/t.js" data-broizer></script>` : ''}
<style>body{font:16px system-ui;margin:40px}button,input{font:inherit;padding:8px 14px;margin:6px 0}</style></head>
<body><h1>Shop</h1><p class="lede">Everything you need, nothing you do not.</p>
<form><input id="name" placeholder="Your name"> <button type="button" id="buy" data-testid="buy">Buy now</button></form>
<p><a href="/cart" id="spa">Go to cart</a> · <a href="/other" id="other">Other page</a></p><p id="out"></p></body></html>`;
function app(p, { csp = false, scriptTag = false } = {}) {
  const s = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/app.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(APP_JS); }
    if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (url.pathname.startsWith('/api/') || url.pathname.endsWith('.png')) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{}'); }
    const h = { 'content-type': 'text/html; charset=utf-8' };
    // Strict: only this origin's scripts, no inline, and the page may not talk to anything else (the daemon included).
    if (csp) h['content-security-policy'] = "default-src 'self'; script-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'";
    res.writeHead(200, h);
    res.end(page({ scriptTag }));
  });
  cleanups.push(() => s.close());
  return new Promise((r) => s.listen(p, '127.0.0.1', () => r(s)));
}

async function main() {
  const chrome = process.env.BROIZER_CHROME || (await findChrome());
  if (!chrome) { console.log('- skipped: no Chrome/Chromium (set BROIZER_CHROME)'); return; }
  const { chromium } = await import('playwright-core');

  // --- daemon, a project with three origins, its agent
  const daemon = child(process.execPath, [CLI, 'daemon'], { env: { ...process.env, BROIZER_NO_CLIENT_WAKE: '1', ...env } });
  await until(() => daemon.out.includes('running'), 8000, 'daemon');
  const [pA, pCsp, pTag, pFree] = [await freePort(), await freePort(), await freePort(), await freePort()];
  const shop = project(work, 'shop', { config: { origins: [`http://localhost:${pA}`, `http://localhost:${pCsp}`, `http://localhost:${pTag}`] } });
  await app(pA);
  await app(pCsp, { csp: true });
  await app(pTag, { scriptTag: true });
  await app(pFree); // a localhost app no project claims
  const A = await agent('claude-code', shop, env);
  await until(async () => (await (await fetch(base + '/health')).json()).agents === 1, 5000, 'agent');
  step(`daemon on ${base}, agent claude-code@shop; app on :${pA}, strict CSP on :${pCsp}, script tag on :${pTag}, unrouted on :${pFree}`);

  // --- Chromium with the extension
  const ctx = await chromium.launchPersistentContext(path.join(work, 'profile'), {
    executablePath: chrome, headless: true, viewport: { width: 1280, height: 800 },
    ignoreDefaultArgs: ['--disable-back-forward-cache'], // Playwright turns the bfcache off; the human's Chrome has it
    args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`],
  });
  cleanups.push(() => ctx.close());
  let sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent('serviceworker', { timeout: 10000 }).catch(() => null));
  if (!sw) { console.log(`- skipped: ${chrome} did not load the unpacked extension (branded Chrome 137+ ignores --load-extension; use Chromium)`); return; }
  const id = new URL(sw.url()).host;
  assert.equal(id, EXTENSION_ID, 'the manifest key fixes the id the daemon pairs with');
  ctx.on('serviceworker', (w) => { sw = w; });

  // Options: point it at this daemon's port; it pairs by itself.
  const opt = await ctx.newPage();
  await opt.goto(`chrome-extension://${id}/options.html`);
  await opt.fill('#port', String(port));
  await opt.click('#save');
  await opt.waitForFunction(() => /Connected to broizer/.test(document.querySelector('#status').textContent), null, { timeout: 8000 })
    .catch(async (e) => { throw new Error(`options page says: ${await opt.textContent('#status')} (${e.message})`); });
  await opt.close();
  assert.match(daemon.out, new RegExp(`browser extension ${EXTENSION_ID} paired`));
  step(`extension ${id} loaded; options set port ${port}; paired with the daemon (no key copied)`);

  // The overlay runs in the extension's isolated world: reach it there.
  const human = ctx.pages()[0] || (await ctx.newPage());
  const iso = await isolated(ctx, human);

  // --- 1. routed localhost page: overlay by itself, comment -> agent -> reply live
  await human.goto(`http://localhost:${pA}/`);
  await human.waitForSelector('[data-broizer-ui]', { state: 'attached', timeout: 8000 });
  assert.equal(await human.evaluate(() => typeof window.__broizer), 'undefined', 'nothing in the page\'s own world');
  assert.equal(await human.evaluate(() => !!document.querySelector('script[src*="t.js"]')), false, 'no script tag, no bookmarklet');
  await until(() => iso('!!(window.__broizer && window.__broizer.installed)'), 5000, 'overlay in the isolated world');
  await until(() => iso('document.readyState === "complete"'), 5000, 'page loaded');
  const buy = await human.locator('#buy').boundingBox();
  await human.keyboard.press('c');
  await human.mouse.click(buy.x + buy.width / 2, buy.y + buy.height / 2);
  await sleep(250);
  await human.keyboard.type('Make "Buy now" stand out more.');
  await human.keyboard.press('Enter');
  await human.keyboard.press('Control+Shift+Enter');
  const pushed = await until(() => A.pushed.find((n) => n.method === 'notifications/claude/channel'), 6000, 'push to the agent');
  const pinId = pushed.params.meta.pin_id;
  assert.match(pushed.params.content, /Buy now/);
  const item = await A.call('get_item', { id: pinId });
  assert.equal(item.json.pin.selector, '#buy');
  await A.call('claim', { id: pinId });
  await A.call('reply', { id: pinId, message: 'Bolder colour, or a bigger button?' });
  await until(async () => (await iso(`window.__broizer.ui.pins().find((p) => p.id === ${JSON.stringify(pinId)})`))?.thread >= 3, 5000, 'reply in the page');
  const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url && t.url.startsWith(u)).id, `http://localhost:${pA}/`);
  await until(async () => (await sw.evaluate((t) => chrome.action.getBadgeText({ tabId: t }), tabId)) === '1', 4000, 'badge');
  // logs: the page's console, uncaught errors and failed requests (page.js in the page's world), failed resources (t.js)
  await human.evaluate(() => { console.error('hello from the page console'); setTimeout(() => { throw new Error('boom-from-the-page'); }); fetch('/api/missing').catch(() => {}); const i = new Image(); i.src = '/missing.png'; document.body.append(i); });
  const logs = await until(async () => { const t = (await A.call('recent_logs', {})).text; return /boom-from-the-page/.test(t) && /hello from the page console/.test(t) && /404 GET [^ ]*\/api\/missing/.test(t) && /failed to load img/.test(t) && t; }, 6000, 'page logs in recent_logs')
    .catch(async (e) => { throw new Error(e.message + ': ' + (await A.call('recent_logs', {})).text); });
  step(`routed localhost page: overlay appeared by itself; comment pushed to the agent; claim + reply showed live; toolbar badge "1"; recent_logs has the page's console, uncaught error, failed fetch and failed image (${logs.split('\n').length - 1} entries)`);

  // --- 2. strict CSP page
  await human.goto(`http://localhost:${pCsp}/`);
  await until(() => iso('!!(window.__broizer && window.__broizer.installed)').catch(() => false), 8000, 'overlay on the CSP page');
  const blocked = await human.evaluate((b) => fetch(b + '/health').then(() => 'reached', () => 'blocked'), base);
  assert.equal(blocked, 'blocked', 'the page itself may not talk to the daemon (connect-src \'self\')');
  const cspPin = await iso('window.__broizer.pin("Too much whitespace under the title", document.querySelector("h1"))');
  const p2 = await until(() => A.pushed.find((n) => n.method === 'notifications/claude/channel' && n.params.meta?.pin_id === cspPin), 6000, 'CSP push');
  await A.call('reply', { id: cspPin, message: 'Trimmed the margin.' });
  await until(async () => (await iso(`window.__broizer.ui.pins().find((p) => p.id === ${JSON.stringify(cspPin)})`))?.thread >= 2, 5000, 'reply on the CSP page');
  await human.evaluate(() => console.warn('console on the CSP page'));
  await until(async () => /console on the CSP page/.test((await A.call('recent_logs', {})).text), 5000, 'console capture under the strict CSP');
  step(`strict CSP page (connect-src 'self', the page cannot reach the daemon): overlay up, comment #${p2.params.meta.number} pushed, reply live, console captured`);

  // --- 3. a page with its own script tag: one overlay
  await human.goto(`http://localhost:${pTag}/`);
  await human.waitForFunction(() => window.__broizer && window.__broizer.installed, null, { timeout: 8000 });
  await until(() => iso('globalThis.__broizerExt && globalThis.__broizerExt.state').catch(() => null), 5000, 'content script decided');
  assert.equal(await iso('globalThis.__broizerExt.state'), 'foreign', 'the extension stays out');
  assert.equal(await iso('!!window.__broizer'), false);
  assert.equal(await human.evaluate(() => document.querySelectorAll('[data-broizer-ui]').length), 1, 'exactly one overlay');
  step('page with its own <script> tag: one overlay (the page\'s); the extension stepped back');

  // --- 4. live updates after the service worker is stopped
  await human.goto(`http://localhost:${pA}/`);
  await until(() => iso('!!(window.__broizer && window.__broizer.installed)').catch(() => false), 8000, 'overlay again');
  await sleep(500);
  await sw.evaluate(() => { self.__generation = 'before'; });
  await stopWorker(ctx, human, id);
  // the page notices (its port closes), reconnects, and that starts a new worker instance
  await until(async () => (await sw.evaluate(() => self.__generation).catch(() => 'gone')) === undefined, 8000, 'a new worker instance');
  await A.call('reply', { id: pinId, message: 'Went with a bolder colour (sent after the worker stopped).' });
  await until(async () => (await iso(`window.__broizer.ui.pins().find((p) => p.id === ${JSON.stringify(pinId)})`))?.thread >= 4, 10000, 'reply after the worker stopped');
  await A.call('resolve', { id: pinId, note: 'bolder colour' });
  await until(async () => (await iso(`window.__broizer.ui.pins().find((p) => p.id === ${JSON.stringify(pinId)})`))?.status === 'resolved', 6000, 'resolve live');
  step('stopped the service worker (Target.closeTarget): the page reconnected, a new worker reopened the stream, the reply and the resolve arrived live');

  // --- 5. driving with real input
  const tabs = await A.call('tabs');
  const mine = tabs.json.tabs.find((t) => t.url.startsWith(`http://localhost:${pA}/`));
  assert.ok(mine && mine.extension, 'agents see the tab and that it has the extension');
  await assert.rejects(A.call('browser', { tab: mine.id, action: 'snapshot' }), /not allowed agent control/);
  await assert.rejects(A.call('browser', { action: 'snapshot' }), /Let agents drive/, 'omitting tab does not silently spawn Playwright when an extension tab is open');
  // the popup (pointed at this tab) shows the project and the agent, and has the switch
  const pop = await ctx.newPage();
  await pop.goto(`chrome-extension://${id}/popup.html#tab=${tabId}`);
  await pop.waitForSelector('#drive', { timeout: 8000 });
  if (SHOTS) { await pop.setViewportSize({ width: 320, height: 420 }); await pop.screenshot({ path: path.join(SHOTS, 'extension-popup.png'), fullPage: true }); }
  assert.match(await pop.textContent('main'), /shop/);
  assert.match(await pop.textContent('main'), /claude-code@shop/);
  await pop.click('#drive');
  await until(async () => (await sw.evaluate((t) => self.__broizer.attached.has(t), tabId)), 5000, 'debugger attached');
  await pop.close();
  await human.bringToFront();
  assert.equal(await iso('window.__broizer.ui.control(true)'), true, 'the page\'s own switch is on (control(true) only reads it when it is)');
  // Omitting `tab` now routes automatically to the human's extension tab (no Playwright spawned).
  const snap = await A.call('browser', { action: 'snapshot' });
  assert.equal((await A.call('tabs')).json.sessions.length, 0, 'no Playwright session was spawned');
  const ref = (re) => re.exec(snap.text)?.[1];
  const buyRef = ref(/button "Buy now" \[ref=(e\d+)\]/);
  const nameRef = ref(/textbox "Your name"[^\n]*\[ref=(e\d+)\]/);
  assert.ok(buyRef && nameRef, snap.text);
  await A.call('browser', { action: 'click', text: 'Buy now' });
  await A.call('browser', { tab: mine.id, action: 'fill', ref: nameRef, text: 'Ada' });
  await A.call('browser', { tab: mine.id, action: 'type', ref: nameRef, text: '!' });
  await A.call('browser', { tab: mine.id, action: 'press', key: 'Enter' });
  const ev = await human.evaluate(() => window.events);
  assert.equal(await human.textContent('#out'), 'bought');
  assert.equal(await human.inputValue('#name'), 'Ada!');
  const click = ev.find((e) => e.type === 'click');
  assert.equal(click.trusted, true, 'the click is a real one (event.isTrusted)');
  assert.ok(ev.filter((e) => e.type === 'input').every((e) => e.trusted), 'typed input is trusted');
  assert.ok(ev.some((e) => e.type === 'keydown' && e.key === '!' && e.trusted), 'keystrokes are trusted');
  assert.ok(ev.some((e) => e.type === 'submit' && e.trusted), 'Enter submitted the form, trusted');
  const evald = await A.call('browser', { tab: mine.id, action: 'eval', code: '() => window.events.length' });
  assert.match(evald.text, /^\d+$/, 'eval runs in the page\'s own world (window.events is the page\'s)');
  const shot = await A.call('browser', { tab: mine.id, action: 'screenshot' });
  const img = shot.content.find((c) => c.type === 'image');
  assert.ok(img && Buffer.from(img.data, 'base64').subarray(1, 4).toString() === 'PNG', 'a PNG screenshot');
  if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'extension-driving.png'), Buffer.from(img.data, 'base64'));
  step(`agent drove the tab after opt-in (popup switch): click, fill, type, press all event.isTrusted === true; eval in the page world; screenshot ${Math.round(img.data.length * 0.75 / 1024)} KB PNG`);

  // switching off (the page's own Stop) detaches at once
  await iso('window.__broizer.ui.control(false)');
  await until(async () => !(await sw.evaluate((t) => self.__broizer.attached.has(t), tabId)), 5000, 'debugger detached');
  await assert.rejects(A.call('browser', { tab: mine.id, action: 'click', ref: buyRef }), /not allowed agent control/);
  step('switched control off in the page: debugger detached, the agent is refused again');

  // --- 6. SPA navigation, reload, back/forward, a second tab
  await human.click('#spa');
  await until(async () => (await A.call('tabs')).json.tabs.some((t) => t.id === mine.id && t.url.endsWith('/cart')), 4000, 'SPA url reaches the daemon');
  await human.reload();
  await until(() => iso('!!(window.__broizer && window.__broizer.installed)').catch(() => false), 8000, 'overlay after reload');
  await human.goto(`http://localhost:${pA}/other`);
  await until(() => iso('!!(window.__broizer && window.__broizer.installed)').catch(() => false), 8000, 'overlay on /other');
  const bf = await ctx.newCDPSession(human);
  let bfReasons = null;
  bf.on('Page.backForwardCacheNotUsed', (e) => { bfReasons = e.notRestoredExplanations.map((x) => x.reason).join(', '); });
  await bf.send('Page.enable');
  await human.goBack({ waitUntil: 'commit' }); // a bfcache restore fires no load event
  await until(() => iso('!!(window.__broizer && window.__broizer.installed)').catch(() => false), 8000, 'overlay after back');
  assert.equal(await human.evaluate(() => window.fromBfcache), true, `back should restore from the bfcache (an open extension port would block it): ${bfReasons}`);
  const restored = 'restored from the back/forward cache, port reconnected';
  const second = await ctx.newPage();
  const iso2 = await isolated(ctx, second);
  await second.goto(`http://localhost:${pA}/cart`);
  await until(() => iso2('!!(window.__broizer && window.__broizer.installed)').catch(() => false), 8000, 'overlay in a second tab');
  const third = await iso2('window.__broizer.pin("Second tab comment", document.querySelector("h1"))');
  await until(async () => (await iso('window.__broizer.ui.pins()')).some((p) => p.id === third), 6000, 'the first tab sees the second tab\'s comment live');
  await second.close();
  step(`SPA pushState reached the daemon; reload, /other and back (${restored}) keep the overlay; a second tab's comment shows live in the first`);

  // --- 7. a localhost page no project claims: popup stays out of the way until clicked
  await human.goto(`http://localhost:${pFree}/`);
  await until(() => iso('globalThis.__broizerExt ? true : false').catch(() => false), 5000, 'content script there');
  await sleep(600);
  assert.equal(await human.evaluate(() => !!document.querySelector('[data-broizer-ui]')), false, 'not routed: no overlay by itself');
  const freeTab = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url && t.url.startsWith(u)).id, `http://localhost:${pFree}/`);
  const pop2 = await ctx.newPage();
  await pop2.goto(`chrome-extension://${id}/popup.html#tab=${freeTab}`);
  await pop2.waitForSelector('#start-page', { timeout: 8000 });
  assert.match(await pop2.textContent('main'), /inbox/);
  await sleep(400);
  assert.equal(await human.evaluate(() => !!document.querySelector('[data-broizer-ui]')), false, 'opening the popup on an unrouted page must not inject the overlay');
  // Clicking "Start on this page (inbox)" activates it on demand.
  await pop2.click('#start-page');
  await human.waitForSelector('[data-broizer-ui]', { state: 'attached', timeout: 8000 });
  await pop2.close();
  step('unrouted localhost page: no overlay even when opening the popup; clicking "Start on this page (inbox)" starts it');

  const landing = await (await fetch(base + '/')).text();
  assert.match(landing, /Chrome extension<span class="pill ok">connected/);
  step('landing page shows the extension as connected');
}

// Evaluate in the extension's isolated world of a page (where the overlay lives).
async function isolated(ctx, page) {
  const cdp = await ctx.newCDPSession(page);
  const contexts = new Map();
  cdp.on('Runtime.executionContextCreated', ({ context }) => { if (context.auxData?.type === 'isolated' && context.name === 'broizer' && context.auxData.isDefault === false) contexts.set(context.id, context); });
  cdp.on('Runtime.executionContextDestroyed', ({ executionContextId }) => contexts.delete(executionContextId));
  cdp.on('Runtime.executionContextsCleared', () => contexts.clear());
  await cdp.send('Runtime.enable');
  return async (expr) => {
    const main = page.mainFrame();
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const ctxs = [...contexts.values()].filter((c) => c.auxData.frameId === frameTree.frame.id);
    if (!ctxs.length) throw new Error('no broizer world in ' + main.url());
    const r = await cdp.send('Runtime.evaluate', { expression: expr, contextId: ctxs[ctxs.length - 1].id, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
}

// Stop the extension's service worker the way Chrome does when it is idle.
async function stopWorker(ctx, page, id) {
  const cdp = await ctx.newCDPSession(page);
  const { targetInfos } = await cdp.send('Target.getTargets');
  const t = targetInfos.find((x) => x.type === 'service_worker' && x.url.startsWith(`chrome-extension://${id}/`));
  assert.ok(t, 'the worker target');
  await cdp.send('Target.closeTarget', { targetId: t.targetId });
  await cdp.detach();
}

main().then(
  () => { for (const c of cleanups.reverse()) { try { c(); } catch {} } console.log('\nextension smoke test passed'); process.exit(0); },
  (e) => { console.error('\nFAILED:', e.stack || e); for (const c of cleanups.reverse()) { try { c(); } catch {} } process.exit(1); },
);
