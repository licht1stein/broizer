// Same tasks, three agent browsers. Each flow is what a careful agent would do
// with that tool: read refs out of the previous response, call the next tool,
// and confirm the goal from what the tool returned. We count tool calls,
// response characters (tokens ~ chars/4) and wall time.
//
//   cd bench && npm i && node run.mjs [--only T1,T3] [--tools broizer,pw,cd] [--debug]
// broizer must be installed (npm i -g) with its daemon running.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const DEBUG = argv.includes('--debug');
const ONLY = opt('--only')?.split(',');
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const LAB = process.env.LAB_URL || 'http://localhost:4555/lab.html';
const TI = 'https://the-internet.herokuapp.com';

const SERVERS = {
  broizer: { command: process.env.BROIZER_BIN || 'broizer', args: ['mcp'], cwd: HERE },
  pw: { command: path.join(HERE, 'node_modules/.bin/playwright-mcp'), args: ['--headless', '--isolated', '--executable-path', CHROME] },
  cd: { command: path.join(HERE, 'node_modules/.bin/chrome-devtools-mcp'), args: ['--headless', '--isolated', '--executablePath', CHROME, '--no-page-id-routing', '--workspace', HERE] },
};
const TOOLS = (opt('--tools') || 'broizer,pw,cd').split(',');

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The ref/uid of `role "name…"` in a snapshot, in either dialect.
function ref(t, role, name = '') {
  const n = `"[^"\\n]*${esc(name)}[^"\\n]*"`;
  const m = new RegExp(`${esc(role)} ${n}[^\\n]*\\[ref=([^\\]]+)\\]`).exec(t) || new RegExp(`uid=(\\S+) ${esc(role)} ${n}`).exec(t);
  if (!m) throw new Error(`no ${role} "${name}" in the response`);
  return m[1];
}

// Inside the bench dir: Playwright MCP only reads files under its roots.
const uploadFile = path.join(HERE, '.upload-sample.txt');
fs.writeFileSync(uploadFile, 'hello from the bench\n');

// ---------------------------------------------------------------- tasks
// Each task: goal check on the final response + one flow per tool.
const TASKS = [
  {
    id: 'T1', name: 'Wikipedia: search "Ada Lovelace", read her birth date', expect: /10 December 1815/,
    broizer: async (c) => {
      await c('browser', { action: 'goto', url: 'https://en.wikipedia.org/wiki/Main_Page', headless: true });
      await c('browser', { action: 'fill', role: 'searchbox', value: 'Ada Lovelace', submit: true });
      return c('browser', { action: 'text', grep: 'Born' });
    },
    pw: async (c) => {
      await c('browser_navigate', { url: 'https://en.wikipedia.org/wiki/Main_Page' });
      const s = await c('browser_snapshot', {});
      await c('browser_type', { element: 'Search', target: ref(s, 'searchbox', 'Search'), text: 'Ada Lovelace', submit: true });
      return c('browser_find', { text: 'Born' });
    },
    cd: async (c) => {
      await c('navigate_page', { type: 'url', url: 'https://en.wikipedia.org/wiki/Main_Page' });
      const s = await c('take_snapshot', {});
      await c('fill', { uid: ref(s, 'searchbox', 'Search'), value: 'Ada Lovelace' });
      await c('press_key', { key: 'Enter' });
      return c('evaluate_script', { function: `() => [...document.querySelectorAll('.infobox tr')].map(r => r.innerText).find(t => /^Born/.test(t))` });
    },
  },
  {
    id: 'T2', name: 'Log in (tomsmith), confirm, log out', expect: /logged out/i,
    broizer: async (c) => {
      await c('browser', { action: 'goto', url: TI + '/login', headless: true });
      const r = await c('browser', { action: 'fill', fields: [{ label: 'Username', value: 'tomsmith' }, { label: 'Password', value: 'SuperSecretPassword!' }], submit: true });
      if (!/secure area/.test(r)) throw new Error('not logged in');
      return c('browser', { action: 'click', text: 'Logout' });
    },
    pw: async (c) => {
      await c('browser_navigate', { url: TI + '/login' });
      let s = await c('browser_snapshot', {});
      await c('browser_fill_form', { fields: [
        { name: 'Username', type: 'textbox', target: ref(s, 'textbox', 'Username'), value: 'tomsmith' },
        { name: 'Password', type: 'textbox', target: ref(s, 'textbox', 'Password'), value: 'SuperSecretPassword!' }] });
      await c('browser_click', { element: 'Login', target: ref(s, 'button', 'Login') });
      s = await c('browser_snapshot', {});
      if (!/secure area/.test(s)) throw new Error('not logged in');
      await c('browser_click', { element: 'Logout', target: ref(s, 'link', 'Logout') });
      return c('browser_snapshot', {});
    },
    cd: async (c) => {
      await c('navigate_page', { type: 'url', url: TI + '/login' });
      const s = await c('take_snapshot', {});
      await c('fill_form', { elements: [{ uid: ref(s, 'textbox', 'Username'), value: 'tomsmith' }, { uid: ref(s, 'textbox', 'Password'), value: 'SuperSecretPassword!' }] });
      const r = await c('click', { uid: ref(s, 'button', 'Login'), includeSnapshot: true });
      if (!/secure area/.test(r)) throw new Error('not logged in');
      return c('click', { uid: ref(r, 'link', 'Logout'), includeSnapshot: true });
    },
  },
  {
    id: 'T3', name: 'Link opens a new tab; read its heading', expect: /New Window/,
    broizer: async (c) => {
      await c('browser', { action: 'goto', url: TI + '/windows', headless: true });
      return c('browser', { action: 'click', text: 'Click Here' });
    },
    pw: async (c) => {
      await c('browser_navigate', { url: TI + '/windows' });
      const s = await c('browser_snapshot', {});
      await c('browser_click', { element: 'Click Here', target: ref(s, 'link', 'Click Here') });
      await c('browser_tabs', { action: 'select', index: 1 });
      return c('browser_snapshot', {});
    },
    cd: async (c) => {
      await c('navigate_page', { type: 'url', url: TI + '/windows' });
      const s = await c('take_snapshot', {});
      await c('click', { uid: ref(s, 'link', 'Click Here') });
      let id;
      for (let i = 0; i < 3 && !id; i++) { // the new tab shows up a beat later
        id = /^(\d+):.*windows\/new/m.exec(await c('list_pages', {}))?.[1];
        if (!id) await new Promise((r) => setTimeout(r, 500));
      }
      await c('select_page', { pageId: Number(id) });
      return c('take_snapshot', {});
    },
  },
  {
    id: 'T4', name: 'Upload a file', expect: /File Uploaded!/,
    broizer: async (c) => {
      await c('browser', { action: 'goto', url: TI + '/upload', headless: true });
      await c('browser', { action: 'upload', filepath: uploadFile });
      return c('browser', { action: 'click', role: 'button', name: 'Upload' });
    },
    pw: async (c) => {
      await c('browser_navigate', { url: TI + '/upload' });
      const s = await c('browser_snapshot', {});
      await c('browser_click', { element: 'file input', target: ref(s, 'button', 'Choose File') });
      await c('browser_file_upload', { paths: [uploadFile] });
      await c('browser_click', { element: 'Upload', target: ref(s, 'button', 'Upload') });
      return c('browser_snapshot', {});
    },
    cd: async (c) => {
      await c('navigate_page', { type: 'url', url: TI + '/upload' });
      const s = await c('take_snapshot', {});
      await c('upload_file', { uid: ref(s, 'button', 'Choose File'), filePaths: [uploadFile] });
      return c('click', { uid: ref(s, 'button', 'Upload'), includeSnapshot: true });
    },
  },
  {
    id: 'T5', name: 'Accept a confirm, answer a prompt "hello"', expect: /You entered: hello/,
    broizer: async (c) => {
      await c('browser', { action: 'goto', url: TI + '/javascript_alerts', headless: true });
      const r = await c('browser', { action: 'click', text: 'Click for JS Confirm' });
      if (!/You clicked: Ok/.test(r)) throw new Error('confirm not accepted');
      return c('browser', { action: 'click', text: 'Click for JS Prompt', prompt_text: 'hello' });
    },
    pw: async (c) => {
      await c('browser_navigate', { url: TI + '/javascript_alerts' });
      let s = await c('browser_snapshot', {});
      await c('browser_click', { element: 'confirm', target: ref(s, 'button', 'Click for JS Confirm') });
      await c('browser_handle_dialog', { accept: true });
      s = await c('browser_snapshot', {});
      if (!/You clicked: Ok/.test(s)) throw new Error('confirm not accepted');
      await c('browser_click', { element: 'prompt', target: ref(s, 'button', 'Click for JS Prompt') });
      await c('browser_handle_dialog', { accept: true, promptText: 'hello' });
      return c('browser_snapshot', {});
    },
    cd: async (c) => {
      await c('navigate_page', { type: 'url', url: TI + '/javascript_alerts' });
      let s = await c('take_snapshot', {});
      await c('click', { uid: ref(s, 'button', 'Click for JS Confirm') });
      await c('handle_dialog', { action: 'accept' });
      s = await c('take_snapshot', {});
      if (!/You clicked: Ok/.test(s)) throw new Error('confirm not accepted');
      await c('click', { uid: ref(s, 'button', 'Click for JS Prompt') });
      await c('handle_dialog', { action: 'accept', promptText: 'hello' });
      return c('take_snapshot', {});
    },
  },
  {
    id: 'T6', name: 'TodoMVC (React SPA): add 2, complete 1, filter Active', expect: /Walk dog/, reject: /Buy milk/,
    broizer: async (c) => {
      await c('browser', { action: 'goto', url: 'https://todomvc.com/examples/react/dist/', headless: true });
      await c('browser', { action: 'fill', placeholder: 'What needs to be done?', value: 'Buy milk', submit: true });
      await c('browser', { action: 'fill', placeholder: 'What needs to be done?', value: 'Walk dog', submit: true });
      await c('browser', { action: 'check', text: 'Buy milk' }); // the row's checkbox
      return c('browser', { action: 'click', role: 'link', name: 'Active' });
    },
    pw: async (c) => {
      await c('browser_navigate', { url: 'https://todomvc.com/examples/react/dist/' });
      let s = await c('browser_snapshot', {});
      const box = ref(s, 'textbox');
      await c('browser_type', { element: 'new todo', target: box, text: 'Buy milk', submit: true });
      await c('browser_type', { element: 'new todo', target: box, text: 'Walk dog', submit: true });
      s = await c('browser_snapshot', {});
      await c('browser_click', { element: 'toggle Buy milk', target: toggleRef(s, 'Buy milk') });
      await c('browser_click', { element: 'Active', target: ref(s, 'link', 'Active') });
      return c('browser_snapshot', {});
    },
    cd: async (c) => {
      await c('navigate_page', { type: 'url', url: 'https://todomvc.com/examples/react/dist/' });
      let s = await c('take_snapshot', {});
      const box = ref(s, 'textbox');
      await c('fill', { uid: box, value: 'Buy milk' });
      await c('press_key', { key: 'Enter' });
      await c('fill', { uid: box, value: 'Walk dog' });
      s = await c('press_key', { key: 'Enter', includeSnapshot: true });
      await c('click', { uid: toggleRef(s, 'Buy milk') });
      return c('click', { uid: ref(s, 'link', 'Active'), includeSnapshot: true });
    },
  },
  {
    id: 'T7', name: 'Slow content: Start, wait for "Hello World!"', expect: /Hello World!/,
    broizer: async (c) => {
      await c('browser', { action: 'goto', url: TI + '/dynamic_loading/1', headless: true });
      await c('browser', { action: 'click', role: 'button', name: 'Start' });
      return c('browser', { action: 'wait', text: 'Hello World!' });
    },
    pw: async (c) => {
      await c('browser_navigate', { url: TI + '/dynamic_loading/1' });
      const s = await c('browser_snapshot', {});
      await c('browser_click', { element: 'Start', target: ref(s, 'button', 'Start') });
      await c('browser_wait_for', { text: 'Hello World!' });
      return c('browser_snapshot', {});
    },
    cd: async (c) => {
      await c('navigate_page', { type: 'url', url: TI + '/dynamic_loading/1' });
      const s = await c('take_snapshot', {});
      await c('click', { uid: ref(s, 'button', 'Start') });
      return c('wait_for', { text: ['Hello World!'] });
    },
  },
  {
    id: 'T8', name: 'Click a button inside a cross-origin iframe', expect: /Frame clicked/,
    broizer: async (c) => {
      await c('browser', { action: 'goto', url: LAB, headless: true });
      return c('browser', { action: 'click', text: 'Frame button' });
    },
    pw: async (c) => {
      await c('browser_navigate', { url: LAB });
      const s = await c('browser_snapshot', {});
      await c('browser_click', { element: 'Frame button', target: ref(s, 'button', 'Frame button') });
      return c('browser_snapshot', {});
    },
    cd: async (c) => {
      await c('navigate_page', { type: 'url', url: LAB });
      const s = await c('take_snapshot', {});
      return c('click', { uid: ref(s, 'button', 'Frame button'), includeSnapshot: true });
    },
  },
];

// The checkbox on the same row as a todo label: the ref/uid on the nearest
// checkbox line above the label.
function toggleRef(t, label) {
  const lines = t.split('\n');
  const i = lines.findIndex((l) => l.includes(label) && !/textbox/.test(l));
  for (let j = i; j >= 0 && j > i - 6; j--) {
    const m = /checkbox[^\n]*\[ref=([^\]]+)\]/.exec(lines[j]) || /uid=(\S+) checkbox/.exec(lines[j]);
    if (m) return m[1];
  }
  throw new Error('no checkbox next to ' + label);
}

// ---------------------------------------------------------------- runner
async function connect(tool) {
  const cl = new Client({ name: 'bench', version: '1' });
  await cl.connect(new StdioClientTransport({ ...SERVERS[tool], stderr: 'ignore' }));
  const schema = JSON.stringify((await cl.listTools()).tools).length;
  return { cl, schema };
}

async function runTask(cl, tool, task) {
  const m = { calls: 0, chars: 0, ms: 0, errors: 0 };
  const call = async (name, args) => {
    m.calls++;
    const t0 = Date.now();
    const r = await cl.callTool({ name, arguments: args }, undefined, { timeout: 90000 });
    m.ms += Date.now() - t0;
    const text = r.content.map((c) => c.text || (c.type === 'image' ? '[image]' : '')).join('\n');
    m.chars += text.length;
    if (r.isError) m.errors++;
    if (DEBUG) console.error(`--- ${tool} ${task.id} ${name} ${JSON.stringify(args).slice(0, 120)} -> ${text.length} chars ${Date.now() - t0} ms\n${text.slice(0, 700)}`);
    return text;
  };
  const t0 = Date.now();
  try {
    const last = await task[tool](call);
    m.ok = task.expect.test(last) && !(task.reject && task.reject.test(last));
    if (!m.ok) m.why = 'goal not visible in the final response';
  } catch (e) { m.ok = false; m.why = e.message.slice(0, 160); }
  m.wall = Date.now() - t0;
  return m;
}

const results = {};
let lab;
if (!ONLY || ONLY.includes('T8')) {
  const { startDemo } = await import('../examples/serve.mjs');
  lab = await startDemo(Number(new URL(LAB).port), '127.0.0.1');
}
// A fresh server per task, so one task's leftovers (a stuck modal, extra
// tabs) can't fail the next. Browser start-up is paid on the first call.
for (const tool of TOOLS) {
  results[tool] = { tasks: {} };
  for (const task of TASKS) {
    if (ONLY && !ONLY.includes(task.id)) continue;
    const { cl, schema } = await connect(tool);
    results[tool].schema = schema;
    const r = await runTask(cl, tool, task);
    results[tool].tasks[task.id] = r;
    console.log(`${tool.padEnd(8)} ${task.id} ${r.ok ? 'ok  ' : 'FAIL'} calls=${r.calls} chars=${r.chars} ms=${r.wall}${r.why ? ' (' + r.why + ')' : ''}`);
    if (tool === 'broizer') await cl.callTool({ name: 'browser', arguments: { action: 'close' } }).catch(() => {});
    await cl.close();
  }
}
lab?.close();
fs.writeFileSync(path.join(HERE, 'results.json'), JSON.stringify({ at: new Date().toISOString(), tasks: TASKS.map(({ id, name }) => ({ id, name })), results }, null, 2));
