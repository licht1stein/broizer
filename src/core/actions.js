// Declarative description of every browser action: what it needs, whether it
// changes the page, how its arguments are spelled. The Playwright shell
// (src/browser/run.js) implements `run` for each; the MCP tool description and
// argument normalization are generated from this table.

// target: how an element may be named (any one of):
//   ref "e12" (from a snapshot) · text "Sign in" · role "button" + name "Sign in"
//   label "Email" · placeholder "Search" · selector "css=…"
// stays: the action never follows a tab it happens to open (a late popup
// from an earlier click is reported, not switched to).
export const ACTIONS = {
  goto: { mutates: true, stays: true, args: 'url', label: 'Opening', live: true, doc: 'open a url (starts the session)' },
  back: { mutates: true, stays: true, label: 'Going back', doc: 'history back' },
  reload: { mutates: true, stays: true, label: 'Reloading', doc: 'reload' },
  snapshot: { doc: 'page outline with refs; ref=… expands one element, grep=… searches it', live: true },
  text: { doc: 'visible text of the page or one element (target); grep=… keeps matching lines', live: false },
  click: { mutates: true, target: 'required', textIs: 'target', label: 'Clicking', live: true, doc: 'click an element (double, button)' },
  hover: { mutates: true, target: 'required', textIs: 'target', label: 'Hovering', live: true, doc: 'hover an element' },
  fill: { mutates: true, target: 'fields', textIs: 'value', label: 'Filling', live: true, doc: 'set a field (text/value), or many: fields=[{ref|label|…, value}]; works for inputs, selects, checkboxes; submit=true presses Enter' },
  type: { mutates: true, target: 'optional', textIs: 'value', label: 'Typing', live: true, doc: 'type keystrokes into the focused or targeted element' },
  press: { mutates: true, target: 'optional', label: 'Pressing', live: true, doc: 'press a key (key="Enter", "Control+A")' },
  select: { mutates: true, target: 'required', textIs: 'value', label: 'Selecting', live: true, doc: 'choose option(s) in a <select> (value)' },
  check: { mutates: true, target: 'required', textIs: 'target', label: 'Checking', doc: 'check (or checked=false: uncheck) a checkbox/radio, or the one in a row/label given by its text' },
  upload: { mutates: true, target: 'optional', textIs: 'target', label: 'Uploading', doc: 'attach file(s) (filepath) to a file input or to whatever opens a file chooser; without a target, the only file input on the page' },
  wait: { mutates: true, target: 'optional', textIs: 'target', doc: 'wait for text/target to appear, gone=… to disappear, url=… (glob) to match, or ms' },
  dialog: { doc: 'policy for alert/confirm/prompt: accept=true|false, prompt_text; applies until changed (default: accept)' },
  eval: { doc: 'run a JS expression or function in the page, return JSON', live: true },
  run_code: { doc: 'async (page, context) => … with full Playwright (only when BROIZER_ALLOW_RUN_CODE=1)' },
  screenshot: { target: 'optional', textIs: 'target', doc: 'PNG of the page (fullPage) or one element; filepath saves it' },
  console: { doc: 'console messages since the last read (level)' },
  network: { doc: 'requests since the last read (failed=true: only failures)' },
  tabs: { doc: 'list tabs' },
  tab_new: { mutates: true, stays: true, args: 'url', doc: 'open a new tab (url) and switch to it' },
  tab_select: { mutates: true, stays: true, doc: 'switch tab (index)' },
  tab_close: { mutates: true, stays: true, doc: 'close a tab (index, default current)' },
  resize: { mutates: true, doc: 'viewport width/height' },
  close: { doc: 'close the browser session' },
};

export const ACTION_NAMES = Object.keys(ACTIONS);
export const LIVE_ACTIONS = ACTION_NAMES.filter((a) => ACTIONS[a].live);

const REF_RE = /^\[?(?:ref=)?(f?\d*e\d+)\]?$/;
export const cleanRef = (r) => {
  const m = REF_RE.exec(String(r ?? '').trim());
  return m ? m[1] : null;
};

// The spellings models actually send (Wire's lesson) -> one shape.
export function normalizeArgs(action, raw = {}) {
  const a = { ...raw };
  const take = (to, ...from) => { for (const f of from) if (a[to] === undefined && a[f] !== undefined) { a[to] = a[f]; delete a[f]; } };
  take('code', 'function', 'expression', 'fn', 'func', 'script', 'js');
  take('filepath', 'filename', 'path', 'file', 'files', 'paths');
  take('fullPage', 'full_page', 'fullpage');
  take('selector', 'css');
  take('grep', 'filter', 'pattern', 'search', 'find');
  take('prompt_text', 'promptText');
  // Playwright-MCP style: element is a human description next to a ref; or a ref itself.
  if (a.element !== undefined) {
    if (a.ref === undefined && cleanRef(a.element)) a.ref = a.element;
    else if (a.ref === undefined && a.text === undefined && ACTIONS[action]?.textIs === 'target') a.text = a.element;
    delete a.element;
  }
  take('ref', 'target');
  if (a.ref !== undefined) {
    const r = cleanRef(a.ref);
    if (r) a.ref = r;
    else { if (a.selector === undefined) a.selector = a.ref; delete a.ref; }
  }
  const spec = ACTIONS[action] || {};
  if (spec.textIs === 'value') take('text', 'value', 'values', 'option', 'options');
  if (action === 'select') { if (a.value === undefined && a.text !== undefined) a.value = a.text; delete a.text; }
  if (action === 'wait') { take('gone', 'textGone', 'text_gone'); take('ms', 'time', 'seconds_ms'); if (a.time_seconds !== undefined) { a.ms = a.time_seconds * 1000; delete a.time_seconds; } }
  if (action === 'dialog') take('accept', 'accepted');
  if (Array.isArray(a.fields)) a.fields = a.fields.map((f) => normalizeArgs('fill', f));
  return a;
}

// -> { by, ... } | null ; textIsTarget: whether `text` names the element
export function targetOf(a, { textIsTarget = false } = {}) {
  if (a.ref) return { by: 'ref', ref: a.ref };
  if (a.role) return { by: 'role', role: a.role, name: a.name, exact: !!a.exact };
  if (a.label) return { by: 'label', label: a.label, exact: !!a.exact };
  if (a.placeholder) return { by: 'placeholder', placeholder: a.placeholder };
  if (a.selector) return { by: 'selector', selector: a.selector };
  if (textIsTarget && a.text !== undefined && a.text !== '') return { by: 'text', text: String(a.text), exact: !!a.exact };
  return null;
}

export const describeTarget = (t) => !t ? 'nothing'
  : t.by === 'ref' ? `ref ${t.ref}`
  : t.by === 'role' ? `${t.role}${t.name ? ` "${t.name}"` : ''}`
  : t.by === 'selector' ? `selector ${t.selector}`
  : `${t.by} "${t[t.by]}"`;

// Validate an action call before touching the browser. -> error string | null
export function check(action, a) {
  const spec = ACTIONS[action];
  if (!spec) return `unknown browser action "${action}". Valid: ${ACTION_NAMES.join(', ')}`;
  const t = targetOf(a, { textIsTarget: spec.textIs === 'target' });
  if (spec.target === 'required' && !t) return `${action} needs a target: ref (from a snapshot), text, role+name, label, placeholder or selector`;
  if (spec.target === 'fields' && !t && !(Array.isArray(a.fields) && a.fields.length)) return 'fill needs a target (ref, label, role+name, placeholder or selector) and text, or fields=[{label|ref|…, value}]';
  if (spec.args === 'url' && action === 'goto' && !a.url) return 'goto needs a url';
  if (action === 'eval' && !a.code) return 'eval needs code: a JS expression or function evaluated in the page';
  if (action === 'run_code' && !a.code) return 'run_code needs code: async (page, context) => { ... }';
  if (action === 'press' && !a.key) return 'press needs a key, e.g. "Enter" or "Control+A"';
  if (action === 'upload' && !a.filepath) return 'upload needs filepath (one path or a list)';
  if (action === 'tab_select' && a.index === undefined) return 'tab_select needs an index (see the tabs line in any result)';
  if (a.grep !== undefined) { try { new RegExp(a.grep); } catch (e) { return 'bad grep regex: ' + e.message; } }
  return null;
}

export const toolDescription = () => ACTION_NAMES.map((n) => `${n}: ${ACTIONS[n].doc}`).join('; ');

// Per-character delays (ms before each character) imitating a fluent 90-125 WPM
// human typist for headed/live sessions.
export function typingDelays(text, { rng = Math.random, maxTotalMs = 7000 } = {}) {
  const chars = Array.isArray(text) ? text : [...String(text ?? '')];
  if (!chars.length) return [];
  const raw = [0];
  let total = 0;
  for (let i = 1; i < chars.length; i++) {
    const ch = chars[i], prev = chars[i - 1];
    const jitter = (rng() + rng()) / 2;
    let ms = 62 + jitter * 76;
    if (ch === prev) ms *= 0.72;
    else if (ch === ' ') ms += 14 + rng() * 24;
    else if (/[.,!?;:\n]/.test(ch)) ms += 24 + rng() * 44;
    else if (/[a-z]/.test(prev) && /[A-Z0-9@#$%^&*()_+\-=[\]{}|\\/<>]/.test(ch)) ms += 12 + rng() * 22;
    if (rng() < 0.06) ms += 35 + rng() * 55;
    raw.push(ms);
    total += ms;
  }
  const scale = total > maxTotalMs ? maxTotalMs / total : 1;
  return raw.map((ms, i) => (i === 0 ? 0 : Math.max(1, Math.round(ms * scale))));
}
