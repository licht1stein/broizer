// The page at http://127.0.0.1:<port>/ : status, the bookmarklet, the snippet.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function bookmarklet(base, secret) {
  // The key rides in a data attribute that t.js removes at once, never in the
  // script URL (pages can list the URLs they loaded).
  return `javascript:(function(){if(window.__broizer)return;var s=document.createElement('script');s.src=${JSON.stringify(base + '/t.js')};s.setAttribute('data-broizer','');s.setAttribute('data-key',${JSON.stringify(secret)});document.documentElement.appendChild(s)})()`;
}

// The extension, when it is there, does what the bookmarklet does on every
// page load by itself (and gets past strict CSPs and Chrome's local network
// prompt), so it comes first.
const extensionCard = (connected) => `<div class="card"><h2>Chrome extension${connected ? '<span class="pill ok">connected</span>' : '<span class="pill">recommended</span>'}</h2>
<p>${connected ? 'The broizer extension is talking to this daemon. Your localhost apps get the overlay by themselves; elsewhere click its toolbar button (or Alt+Shift+B).' : 'No click on every page load, works on sites with a strict Content-Security-Policy, no local network prompt, no key in a bookmark, and real clicks and screenshots when you let an agent drive your tab. Load it unpacked:'}</p>
${connected ? '' : '<pre>broizer extension      # prints the folder and the three steps</pre><p class="muted">chrome://extensions → Developer mode → Load unpacked → that folder. It pairs with this daemon by itself.</p>'}</div>`;

export function landingPage({ base, secret, version, projects, agents, pins, sessions, extension = false }) {
  const bm = bookmarklet(base, secret);
  const tag = `<script src="${base}/t.js" data-broizer></script>`;
  const rows = (items, fn, empty) => (items.length ? items.map(fn).join('') : `<li class="muted">${empty}</li>`);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>broizer</title><style>
:root{--bg:#fafafa;--fg:#18181b;--muted:#71717a;--card:#fff;--line:#e4e4e7;--accent:#7c5cff}
@media (prefers-color-scheme:dark){:root{--bg:#0b0b0e;--fg:#f4f4f5;--muted:#a1a1aa;--card:#15151a;--line:#27272a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 ui-sans-serif,system-ui,-apple-system,sans-serif}
main{max-width:760px;margin:0 auto;padding:48px 20px}
h1{font-size:28px;margin:0 0 4px;letter-spacing:-.02em}h1 span{display:inline-block;width:12px;height:12px;border-radius:50% 50% 50% 0;background:var(--accent);margin-right:10px;transform:rotate(-45deg)}
.sub{color:var(--muted);margin:0 0 28px}.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px 20px;margin:14px 0}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:0 0 10px}
ul{list-style:none;margin:0;padding:0}li{padding:6px 0;border-top:1px solid var(--line)}li:first-child{border-top:0}
code,pre{font:13px/1.5 ui-monospace,Menlo,monospace}pre{background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:10px 12px;overflow:auto;margin:8px 0 0}
.bm{display:inline-flex;align-items:center;gap:8px;padding:9px 16px;border-radius:999px;background:var(--accent);color:#fff;text-decoration:none;font-weight:600;box-shadow:0 4px 14px rgba(124,92,255,.35)}
.pill.ok{color:#16a34a;border-color:#16a34a}.muted{color:var(--muted)}.pill{display:inline-block;padding:1px 8px;border-radius:999px;background:var(--bg);border:1px solid var(--line);font-size:12px;margin-left:6px}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}.stat{font-size:26px;font-weight:700}
</style></head><body><main>
<h1><span></span>broizer</h1><p class="sub">Comment on any page; your coding agents pick it up. Daemon v${esc(version)} on <code>${esc(base)}</code>.</p>
<div class="grid"><div class="card"><h2>Agents</h2><div class="stat">${agents.length}</div></div><div class="card"><h2>Open comments</h2><div class="stat">${pins}</div></div><div class="card"><h2>Browser sessions</h2><div class="stat">${sessions.length}</div></div></div>
${extensionCard(extension)}
<div class="card"><h2>Any website, without the extension</h2><p>Drag this to your bookmarks bar, then click it on any page to start commenting:</p>
<p><a class="bm" href="${esc(bm)}" onclick="event.preventDefault();alert('Drag me to the bookmarks bar.')">💬 broizer</a></p>
<p class="muted">It carries this machine's key, which lets non-localhost pages talk to the daemon. Don't share it.</p></div>
<div class="card"><h2>Your app (localhost)</h2><p>Add one tag in dev builds:</p><pre>${esc(tag)}</pre></div>
<div class="card"><h2>Connected agents</h2><ul>${rows(agents, (a) => `<li>${esc(a.agent)}<span class="pill">${esc(a.name)}</span></li>`, 'None yet. In a project: <code>broizer init</code>, then start Claude Code.')}</ul></div>
<div class="card"><h2>Projects</h2><ul>${rows(projects, (p) => `<li>${esc(p.name)} <span class="muted">${esc(p.root)}</span>${(p.origins || []).map((o) => `<span class="pill">${esc(o)}</span>`).join('')}</li>`, 'None yet.')}</ul></div>
</main></body></html>`;
}
