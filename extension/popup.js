// The toolbar popup. On pages routed to a known project, opening it ensures
// broizer is active on the tab. On unrouted pages, it stays out of the way
// until you click "Start on this page (inbox)". Also lets you launch an
// installed agent CLI in a new terminal window for the routed (or chosen) project.
import * as L from './lib/logic.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const send = (m) => chrome.runtime.sendMessage(m);
let tab = null;
let st = null;
let launchNote = null; // { ok, text }
let mcpNote = null; // { ok, text }
let chosenProject = null;
let chosenAgent = null;

$('#opts').addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });

const tabInfo = () => tab && { id: tab.id, url: tab.url, incognito: tab.incognito };

async function load(start) {
  // (#tab=<id> points it at a given tab: how the end-to-end test opens it)
  const pinned = Number(new URLSearchParams(location.hash.slice(1)).get('tab'));
  [tab] = pinned ? [await chrome.tabs.get(pinned)] : await chrome.tabs.query({ active: true, currentWindow: true });
  st = await send({ type: 'popup', tab: tabInfo(), start });
  render();
}

function copyable(cmd) { return `<pre title="Click to copy">${esc(cmd)}</pre>`; }

function renderMcpSetup() {
  if (!st.daemon.up) return '';
  const missing = st.unconfiguredAgents || [];
  if (!missing.length && !mcpNote) return '';
  const names = missing.map((a) => a.label).join(', ');
  const body = missing.length
    ? `<p class="muted">broizer MCP is not added yet for ${esc(names)}.</p><p><button id="setup-mcp">Install MCP (${missing.length})</button></p>`
    : '';
  const msg = mcpNote ? `<p class="launch-msg ${mcpNote.ok ? 'ok' : 'warn'}">${esc(mcpNote.text)}</p>` : '';
  return `<section><h2>MCP setup</h2>${body}${msg}</section>`;
}

function renderLauncher() {
  if (!st.daemon.up) return '';
  const hasProjects = !!(st.projectRoot || (st.projects && st.projects.length));
  if (!hasProjects) return '';
  const avail = st.availableAgents || [];
  if (!avail.length) {
    return st.projectRoot
      ? `<section><h2>Start an agent</h2><p class="muted">No supported agent CLI found on PATH (claude, codex, opencode, pi, agy).</p></section>`
      : '';
  }
  const pickAgent = chosenAgent && avail.some((a) => a.id === chosenAgent)
    ? chosenAgent
    : (st.lastAgent && avail.some((a) => a.id === st.lastAgent) ? st.lastAgent : avail[0].id);
  const agentOpts = avail.map((a) => `<option value="${esc(a.id)}" ${a.id === pickAgent ? 'selected' : ''}>${esc(a.label)}</option>`).join('');
  let projRow = '';
  let heading = 'Start an agent';
  if (st.projectRoot) {
    heading = `Start an agent in ${esc(st.project)}`;
  } else {
    const projs = st.projects || [];
    const pickProj = chosenProject && projs.some((p) => p.root === chosenProject) ? chosenProject : projs[0].root;
    const projOpts = projs.map((p) => `<option value="${esc(p.root)}" title="${esc(p.root)}" ${p.root === pickProj ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
    projRow = `<div class="launch-row"><select id="project-pick" aria-label="Project">${projOpts}</select></div>`;
  }
  const msg = launchNote ? `<p class="launch-msg ${launchNote.ok ? 'ok' : 'warn'}">${esc(launchNote.text)}</p>` : '';
  return `<section><h2>${heading}</h2><div class="launch-col">${projRow}<div class="launch-row"><select id="agent-pick" aria-label="Agent">${agentOpts}</select><button id="launch">Start</button></div></div>${msg}</section>`;
}

function render() {
  $('#base').textContent = st.base.replace('http://', '');
  $('#dot').className = 'dot ' + (st.daemon.up ? 'up' : 'down');
  $('#dot').title = st.daemon.up ? 'broizer daemon is running' : 'broizer daemon is not running';
  $('#ver').textContent = st.daemon.up && st.daemon.version ? 'v' + st.daemon.version : '';
  const out = [];
  if (!st.daemon.up) {
    out.push(`<section><h2>Daemon not running</h2><p>Nothing answers on <code>${esc(st.base)}</code>${st.daemon.error && !/nothing answers/.test(st.daemon.error) ? ` (${esc(st.daemon.error)})` : ''}. Install the daemon and wire MCP for your agents in one command:</p>
      ${copyable('brew install licht1stein/tap/broizer && broizer setup')}<p class="muted">Already installed? Run <code>broizer setup</code> (or <code>broizer daemon</code> for this session only).</p>
      <p class="muted">Another port? Set it in <a href="#" class="opt">Options</a>.</p><p><button id="retry">Try again</button></p></section>`);
  }
  if (!st.canRun) {
    out.push(`<section><h2>This page</h2><p class="muted">Chrome does not let extensions run on this page. Open a website or your app.</p></section>`);
  } else if (st.origin === new URL(st.base).origin) {
    out.push(`<section><h2>This page</h2><p class="muted">This is the broizer daemon's own page.</p></section>`);
  } else {
    const where = st.project ? `<span class="proj">${esc(st.project)}</span>` : st.daemon.up ? '<span class="muted">the inbox (no project claims this site)</span>' : '<span class="muted">unknown until the daemon runs</span>';
    const agents = (st.agents || []).length
      ? `<div class="agents">${st.agents.map((a) => `<span class="agent">${esc(a)}</span>`).join('')}</div>`
      : `<div class="muted">${st.daemon.up ? 'No agent listening yet — start an agent in this project (or restart it after <code>broizer setup</code>)' : ''}</div>`;
    const state = st.state === 'foreign' ? '<p class="warn">This page loads broizer itself (script tag, bookmarklet or an agent\'s browser), so the extension stays out of the way.</p>'
      : st.state === 'running' ? `<p class="muted">On this page${st.open ? ` · ${st.open} open comment${st.open === 1 ? '' : 's'} on the site` : ''}. Press <b>C</b> to comment.</p>`
      : st.daemon.up ? `<p><button id="start-page" class="ghost">${st.project ? 'Start on this page' : 'Start on this page (inbox)'}</button></p>` : '';
    out.push(`<section><h2>This page</h2><div class="site">${esc(st.origin)}</div><div>Comments go to ${where}</div>${agents}${state}</section>`);
  }
  const mcpSetup = renderMcpSetup();
  if (mcpSetup) out.push(mcpSetup);
  const launcher = renderLauncher();
  if (launcher) out.push(launcher);
  if (st.canRun && st.origin !== new URL(st.base).origin) {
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
  $('#setup-mcp')?.addEventListener('click', onSetupMcp);
  $('#start-page')?.addEventListener('click', onStartPage);
  $('#project-pick')?.addEventListener('change', (e) => { chosenProject = e.target.value; });
  $('#agent-pick')?.addEventListener('change', (e) => { chosenAgent = e.target.value; });
  $('#launch')?.addEventListener('click', onLaunch);
  $('#auto')?.addEventListener('change', onAuto);
  $('#drive')?.addEventListener('change', async (e) => {
    e.target.disabled = true;
    const r = await send({ type: 'control', tabId: tab.id, on: e.target.checked });
    if (r && r.ok) { st.control = r.control; st.attached = r.attached; }
    render();
  });
}

async function onSetupMcp(e) {
  const btn = e.target;
  btn.disabled = true;
  btn.textContent = 'Installing…';
  const r = await send({ type: 'setupMcp' });
  if (r && r.ok) {
    const added = (r.configured || []).map((a) => a.label);
    const skipped = (r.skipped || []).map((a) => `${a.label} (${a.reason})`);
    const parts = [];
    if (added.length) parts.push(`Added MCP for ${added.join(', ')}. Restart them to pick it up.`);
    else parts.push('All detected agents already have broizer MCP.');
    if (skipped.length) parts.push(`Skipped: ${skipped.join(', ')}.`);
    mcpNote = { ok: !skipped.length, text: parts.join(' ') };
    await load(false);
    return;
  }
  mcpNote = { ok: false, text: r?.error || 'Could not configure MCP' };
  render();
}

async function onStartPage(e) {
  e.target.disabled = true;
  e.target.textContent = 'Starting…';
  await send({ type: 'start', tab: tabInfo() });
  await load(false);
}

async function onLaunch(e) {
  const btn = e.target;
  const agent = $('#agent-pick')?.value;
  const project = st.projectRoot || $('#project-pick')?.value;
  if (!agent || !project) return;
  chosenAgent = agent;
  if (!st.projectRoot) chosenProject = project;
  btn.disabled = true;
  btn.textContent = 'Starting…';
  const r = await send({ type: 'launch', agent, project, origin: st.origin });
  if (r && r.ok) {
    launchNote = { ok: true, text: `Started ${r.label} in ${r.project} (${r.terminal})` };
    st.lastAgent = agent;
    setTimeout(() => { load(false).catch(() => {}); }, 2500);
  } else {
    launchNote = { ok: false, text: r?.error || 'Could not start agent' };
  }
  render();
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
    if (on && !st.state) {
      const started = await send({ type: 'start', tab: tabInfo() });
      if (started?.state) st.state = started.state;
    }
    st.pref = pref;
    st.auto = L.siteAuto({ pref, routed: !!st.project });
    render();
  });
}

load(true).catch((e) => { $('#main').innerHTML = `<p class="warn">${esc(e.message)}</p>`; });
