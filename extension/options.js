// Options: the daemon's port, and the sites that are always on.
const $ = (s) => document.querySelector(s);
const send = (m) => chrome.runtime.sendMessage(m);

function show(r) {
  $('#port').value = r.port;
  $('#status').textContent = !r.ok ? r.error
    : !r.up ? `Not running on ${r.base}: start it with "broizer install" (login service) or "broizer daemon".`
    : r.paired ? `Connected to broizer v${r.version} on ${r.base}.` : `broizer v${r.version} on ${r.base} refused pairing: ${r.error}`;
  $('#status').className = r.up && r.paired ? '' : 'warn';
  const list = $('#sites');
  list.textContent = '';
  const on = Object.entries(r.sites || {});
  if (!on.length) list.innerHTML = '<li class="muted">None yet.</li>';
  for (const [origin, pref] of on) {
    const li = document.createElement('li');
    const s = document.createElement('span');
    s.textContent = `${origin} (${pref === 'on' ? 'always' : 'never'})`;
    const b = document.createElement('button');
    b.className = 'ghost';
    b.textContent = 'Reset';
    b.addEventListener('click', async () => {
      await send({ type: 'site', origin });
      if (pref === 'on') chrome.permissions.remove({ origins: [origin + '/*'] }).catch(() => {});
      show(await send({ type: 'settings' }));
    });
    li.append(s, b);
    list.append(li);
  }
}

$('#id').textContent = chrome.runtime.id;
$('#save').addEventListener('click', async () => { $('#status').textContent = 'Connecting…'; show(await send({ type: 'settings', port: $('#port').value })); });
send({ type: 'settings' }).then(show);
