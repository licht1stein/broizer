// The toolbar popup. Opening it is the "one click": broizer starts on the
// current page (activeTab lets us, for this tab only). It shows whether the
// daemon runs, which project the page goes to, who listens, and the two
// switches: automatically on this site, and let agents drive this tab.
import * as L from './lib/logic.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const send = (m) => chrome.runtime.sendMessage(m);
let tab = null;
let st = null;

$('#opts').addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });

async function load(start) {
  // (#tab=<id> points it at a given tab: how the end-to-end test opens it)
  const pinned = Number(new URLSearchParams(location.hash.slice(1)).get('tab'));
  [tab] = pinned ? [await chrome.tabs.get(pinned)] : await chrome.tabs.query({ active: true, currentWindow: true });
  st = await send({ type: 'popup', tab: tab && { id: tab.id, url: tab.url, incognito: tab.incognito }, start });
  render();
}

function copyable(cmd) { return `<pre title="Click to copy">${esc(cmd)}</pre>`; }

function render() {
  $('#base').textContent = st.base.replace('http://', '');
  $('#dot').className = 'dot ' + (st.daemon.up ? 'up' : 'down');
  $('#dot').title = st.daemon.up ? 'broizer daemon is running' : 'broizer daemon is not running';
  $('#ver').textContent = st.daemon.up && st.daemon.version ? 'v' + st.daemon.version : '';
  const out = [];
  if (!st.daemon.up) {
    out.push(`<section><h2>Daemon not running</h2><p>Nothing answers on <code>${esc(st.base)}</code>${st.daemon.error && !/nothing answers/.test(st.daemon.error) ? ` (${esc(st.daemon.error)})` : ''}. Start it in a terminal:</p>
      ${copyable('broizer install')}<p class="muted">runs it now and at every login, or for this session only:</p>${copyable('broizer daemon')}
      <p class="muted">Another port? Set it in <a href="#" class="opt">Options</a>.</p><p><button id="retry">Try again</button></p></section>`);
  }
  if (!st.canRun) {
    out.push(`<section><h2>This page</h2><p class="muted">Chrome does not let extensions run on this page. Open a website or your app.</p></section>`);
  } else if (st.origin === new URL(st.base).origin) {
    out.push(`<section><h2>This page</h2><p class="muted">This is the broizer daemon's own page.</p></section>`);
  } else {
    const where = st.project ? `<span class="proj">${esc(st.project)}</span>` : st.daemon.up ? '<span class="muted">the inbox (no project claims this site; any agent can pick it up)</span>' : '<span class="muted">unknown until the daemon runs</span>';
    const agents = (st.agents || []).length ? `<div class="agents">${st.agents.map((a) => `<span class="agent">${esc(a)}</span>`).join('')}</div>` : `<div class="muted">${st.daemon.up ? 'No agent listening' : ''}</div>`;
    const state = st.state === 'foreign' ? '<p class="warn">This page loads broizer itself (script tag, bookmarklet or an agent\'s browser), so the extension stays out of the way.</p>'
      : st.state === 'running' ? `<p class="muted">On this page${st.open ? ` · ${st.open} open comment${st.open === 1 ? '' : 's'} on the site` : ''}. Press <b>C</b> to comment.</p>` : '';
    out.push(`<section><h2>This page</h2><div class="site">${esc(st.origin)}</div><div>Comments go to ${where}</div>${agents}${state}</section>`);
    const autoNote = st.incognito ? 'Not remembered in incognito windows' : st.project && st.pref !== 'off' ? 'On: the daemon routes this site to a project' : st.local ? 'Localhost pages of your projects get it by themselves' : 'Asks Chrome for access to this site only';
    out.push(`<section>
      <label class="row"><span class="txt">Show automatically on this site<small>${esc(autoNote)}</small></span><input type="checkbox" class="sw" id="auto" ${st.auto ? 'checked' : ''} ${st.incognito ? 'disabled' : ''}></label>
      <label class="row"><span class="txt">Let agents drive this tab<small>${st.control ? (st.attached ? 'Real clicks and keys; Chrome shows a "debugging" bar. Off stops it.' : 'On (synthetic events: Chrome did not allow the debugger)') : 'Real clicks, typing and screenshots, only while this is on'}</small></span><input type="checkbox" class="sw drive" id="drive" ${st.control ? 'checked' : ''} ${st.state === 'running' && st.daemon.up ? '' : 'disabled'}></label>
    </section>`);
  }
  $('#main').innerHTML = out.join('');
  for (const pre of document.querySelectorAll('pre')) pre.addEventListener('click', () => navigator.clipboard.writeText(pre.textContent).then(() => { pre.title = 'Copied'; }));
  for (const a of document.querySelectorAll('.opt')) a.addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });
  $('#retry')?.addEventListener('click', () => load(true));
  $('#auto')?.addEventListener('change', onAuto);
  $('#drive')?.addEventListener('change', async (e) => {
    e.target.disabled = true;
    const r = await send({ type: 'control', tabId: tab.id, on: e.target.checked });
    if (r && r.ok) { st.control = r.control; st.attached = r.attached; }
    render();
  });
}

function onAuto(e) {
  const on = e.target.checked;
  const pref = L.nextPref({ on, routed: !!st.project });
  const pattern = L.originPattern(st.origin);
  // Chrome only grants a site permission inside the click, so ask before anything else.
  const ask = on && pref === 'on' && !st.local ? chrome.permissions.request({ origins: [pattern] }) : Promise.resolve(true);
  ask.then(async (granted) => {
    if (!granted) { e.target.checked = false; return; }
    await send({ type: 'site', origin: st.origin, pref });
    if (!on && !st.local && pref === undefined) chrome.permissions.remove({ origins: [pattern] }).catch(() => {});
    st.pref = pref;
    st.auto = L.siteAuto({ pref, routed: !!st.project });
    render();
  });
}

load(true).catch((e) => { $('#main').innerHTML = `<p class="warn">${esc(e.message)}</p>`; });
