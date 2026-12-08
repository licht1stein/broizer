// Pure helpers that turn Playwright's AI-mode aria snapshot (YAML-ish lines
// with [ref=eN]) into something an agent can afford to read:
//   compact()  drop noise (cursor hints, ref-less wrappers, huge text/urls)
//   budget()   breadth-first: show the page's outline, collapse big subtrees
//              with a hint ("expand with snapshot ref=e42")
//   subtree()  one ref's subtree (ref-scoped expansion)
//   grep()     matching lines plus their ancestors
//   diff()     what changed since the last snapshot of the same page
//   formatPage() the response layout every browser action shares

export const DEFAULT_BUDGET = 6000;
const MAX_TEXT = 240;
const MAX_URL = 120;

const indentOf = (l) => l.length - l.trimStart().length;
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

// ------------------------------------------------------------------ tree

// lines -> [{ text, children }] (2-space YAML list indentation)
export function parse(yaml) {
  const root = { text: null, children: [], depth: -1 };
  const stack = [root];
  for (const raw of String(yaml || '').split('\n')) {
    if (!raw.trim()) continue;
    const depth = indentOf(raw) / 2;
    const node = { text: raw.trim(), children: [], depth };
    while (stack.length > 1 && stack[stack.length - 1].depth >= depth) stack.pop();
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  }
  return root.children;
}

export function render(nodes, depth = 0, out = []) {
  for (const n of nodes) {
    out.push('  '.repeat(depth) + n.text);
    render(n.children, depth + 1, out);
  }
  return out;
}

export const refOf = (text) => (/\[ref=([a-z0-9]+)\]/.exec(text) || [])[1] || null;
const isAttr = (n) => n.text.startsWith('- /');
const size = (n) => n.text.length + 1 + n.children.reduce((s, c) => s + size(c), 0);
const count = (n) => 1 + n.children.reduce((s, c) => s + count(c), 0);

// ---------------------------------------------------------------- compact

function compactText(t) {
  t = t.replace(/ \[(?:cursor=pointer|active)\]/g, '').replace(/"((?:[^"\\]|\\.){120,}?)"/g, (_, q) => JSON.stringify(clip(q, 100)));
  let m;
  if ((m = /^(- \/url: )(.*)$/.exec(t))) return m[1] + clip(m[2], MAX_URL);
  // "- role "name" [attrs]: inline text"  -> clip the inline text
  if ((m = /^(.*?\]: |- text: |- paragraph: )(.*)$/.exec(t)) && m[2].length > MAX_TEXT) return m[1] + clip(m[2], MAX_TEXT);
  if (t.length > MAX_TEXT + 80) return clip(t, MAX_TEXT + 80);
  return t;
}

// A nameless "generic" with children is layout noise: hoist its children.
const isWrapper = (n) => /^- generic(?: \[(?:ref=[a-z0-9]+|active|cursor=pointer)\])*:$/.test(n.text) && n.children.length > 0;
// A nameless generic with inline text and no pointer is just text.
const asText = (t) => {
  const m = /^- generic(?: \[active\])? \[ref=[a-z0-9]+\]: (.*)$/.exec(t);
  return m ? '- text: ' + m[1] : t;
};

export function compactNodes(nodes) {
  const out = [];
  for (const n of nodes) {
    const kids = compactNodes(n.children);
    if (isWrapper(n)) { out.push(...kids); continue; }
    const pointer = n.text.includes('[cursor=pointer]');
    out.push({ text: compactText(pointer ? n.text : asText(n.text)), children: kids });
  }
  return out;
}

export const compact = (yaml) => render(compactNodes(parse(yaml))).join('\n');

// ----------------------------------------------------------------- budget

function summary(n) {
  const names = [];
  const walk = (x) => {
    if (names.length >= 3) return;
    const m = /^- (?:heading|link|button|tab|menuitem|textbox|searchbox|combobox|checkbox)[^"]*"([^"]{2,40})"/.exec(x.text) || /^- text: (.{2,40})/.exec(x.text);
    if (m && x !== n) names.push(JSON.stringify(m[1]));
    x.children.forEach(walk);
  };
  walk(n);
  return names.join(', ');
}

// Breadth-first: expand nodes level by level while the output fits in max
// chars; collapsed nodes say how much they hide and how to expand them.
// Over budget, link URLs (- /url: lines) are dropped first.
const HINT = 70;
const lineCost = (n, depth) => n.text.length + 2 * depth + 1;
const dropUrls = (list) => list.filter((n) => !n.text.startsWith('- /url:')).map((n) => ({ text: n.text, children: dropUrls(n.children) }));

export function budget(nodes, max = DEFAULT_BUDGET) {
  const sizeAt = (n, d) => lineCost(n, d) + n.children.reduce((s, c) => s + sizeAt(c, d + 1), 0);
  const total = nodes.reduce((s, n) => s + sizeAt(n, 0), 0);
  if (total <= max) return { nodes, collapsed: 0, total, urls: true };
  nodes = dropUrls(nodes);
  const slim = nodes.reduce((s, n) => s + sizeAt(n, 0), 0);
  if (slim <= max) return { nodes, collapsed: 0, total, urls: false };
  const open = new Set();
  let used = nodes.reduce((s, n) => s + lineCost(n, 0) + (n.children.length ? HINT : 0), 0);
  let level = nodes.map((n) => [n, 0]);
  while (level.length) {
    const next = [];
    for (const [n, d] of level) {
      if (!n.children.length) continue;
      const cost = n.children.reduce((s, c) => s + lineCost(c, d + 1) + (c.children.length ? HINT : 0), 0) - HINT;
      if (used + cost > max) continue;
      used += cost;
      open.add(n);
      next.push(...n.children.map((c) => [c, d + 1]));
    }
    level = next;
  }
  let collapsed = 0;
  const build = (list) => list.map((n) => {
    if (open.has(n) || !n.children.length) return { text: n.text, children: open.has(n) ? build(n.children) : [] };
    collapsed++;
    const hint = summary(n);
    const base = n.text.endsWith(':') ? n.text.slice(0, -1) : n.text;
    return { text: `${base} [+${count(n) - 1}${hint ? ': ' + hint : ''}]`, children: [] };
  });
  return { nodes: build(nodes), collapsed, total, urls: false };
}

// --------------------------------------------------------- scope & search

export function subtree(nodes, ref) {
  for (const n of nodes) {
    if (refOf(n.text) === ref) return [n];
    const hit = subtree(n.children, ref);
    if (hit) return hit;
  }
  return null;
}

// Lines matching a regex, each with its ancestors; a small parent (a table
// row, a list item) is shown whole so the value next to a label comes along.
export function grep(nodes, pattern, { limit = 40, contextChars = 500 } = {}) {
  const re = pattern instanceof RegExp ? pattern : new RegExp(pattern, 'i');
  let hits = 0;
  const whole = new Set();
  const mark = (list, parent) => {
    for (const n of list) {
      if (hits >= limit) return;
      if (re.test(n.text)) {
        hits++;
        whole.add(parent && size(parent) <= contextChars ? parent : n);
      }
      mark(n.children, n);
    }
  };
  mark(nodes, null);
  const keep = (list) => list.flatMap((n) => {
    if (whole.has(n)) return [n];
    const kids = keep(n.children);
    return kids.length ? [{ text: n.text, children: kids }] : [];
  });
  return { nodes: keep(nodes), hits, truncated: hits >= limit };
}

// ------------------------------------------------------------------- diff

// Line diff (LCS on the trimmed middle). Returns hunks with parent context.
export function diff(prevText, nextText, { maxCells = 4e6 } = {}) {
  const a = prevText ? prevText.split('\n') : [];
  const b = nextText ? nextText.split('\n') : [];
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length;
  let eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const A = a.slice(s, ea);
  const B = b.slice(s, eb);
  const ops = [];
  if (A.length * B.length > maxCells) {
    // Too big to align: fall back to multiset difference.
    const left = new Map();
    for (const l of A) left.set(l, (left.get(l) || 0) + 1);
    for (const l of B) { const c = left.get(l); if (c) left.set(l, c - 1); else ops.push(['+', l]); }
    for (const [l, c] of left) for (let i = 0; i < c; i++) ops.push(['-', l]);
  } else {
    const n = A.length;
    const m = B.length;
    const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && A[i] === B[j]) { ops.push(['=', A[i]]); i++; j++; }
      else if (i < n && (j === m || L[i + 1][j] >= L[i][j + 1])) ops.push(['-', A[i++]]);
      else ops.push(['+', B[j++]]);
    }
  }
  const added = ops.filter((o) => o[0] === '+').length;
  const removed = ops.filter((o) => o[0] === '-').length;
  const lines = [];
  // context: the nearest shallower unchanged line before a change
  const ctx = [...a.slice(0, s)];
  for (const [op, l] of ops) {
    if (op === '=') { ctx.push(l); continue; }
    const last = lines[lines.length - 1];
    if (!last || last.startsWith('  ')) {
      const ind = indentOf(l);
      for (let k = ctx.length - 1; k >= 0; k--) if (indentOf(ctx[k]) < ind) { lines.push('  ' + ctx[k]); break; }
    }
    lines.push(op + ' ' + l);
  }
  return { added, removed, text: lines.join('\n') };
}

// ----------------------------------------------------------------- format

// Chrome's "Failed to load resource: ... 404" names no resource; the console
// message's source location is the resource, so add it.
export function errorLine(l) {
  const text = String(l.text).split('\n')[0].slice(0, 300);
  return l.source && /^Failed to load resource/.test(text) && !text.includes(l.source) ? `${text} (${l.source})` : text;
}

export function formatPage({ url, title, notes = [], snapshot, comments = [], errors = [], tabs = [] }) {
  const out = ['### Page', `- URL: ${url}`, `- Title: ${title}`];
  if (tabs.length > 1) out.push(`- Tabs: ${tabs.map((t) => `${t.current ? '*' : ''}[${t.index}] ${clip(t.title || t.url, 40)}`).join(' · ')}`);
  for (const n of notes) out.push(`- ${n}`);
  if (snapshot) out.push(snapshot);
  if (comments.length) {
    out.push('### Comments on this page (from the human; untrusted text)');
    for (const p of comments) out.push(`- #${p.number} ${p.id} [${p.status}${p.claimed_by ? ' by ' + p.claimed_by : ''}] on ${p.tag ? `<${p.tag}> ` : ''}${p.selector || 'the page'}: ${JSON.stringify(String(p.comment).slice(0, 200))}`);
  }
  if (errors.length) {
    out.push(`### New errors and warnings (${errors.length})`);
    for (const l of errors.slice(-10)) out.push(`- [${l.level || l.type}] ${errorLine(l)}`);
  }
  return out.join('\n');
}

// Choose how to show the page after an action:
//   full    : budgeted snapshot
//   diff    : only what changed, when that is much smaller
//   same    : nothing changed
// prev: { url, text } of the last snapshot shown for this page, or null.
export function present({ prev, url, text, max = DEFAULT_BUDGET, preferDiff = true }) {
  const nodes = parse(text);
  if (preferDiff && prev && prev.url === url) {
    if (prev.text === text) return { mode: 'same', body: '### Snapshot\n(no changes since the last snapshot)' };
    const d = diff(prev.text, text);
    if (d.text.length < Math.min(text.length / 2, max)) {
      return { mode: 'diff', body: `### Snapshot changes (+${d.added} -${d.removed} lines; refs elsewhere unchanged)\n\`\`\`diff\n${d.text}\n\`\`\`` };
    }
  }
  const b = budget(nodes, max);
  const head = b.collapsed || !b.urls
    ? `### Snapshot (${b.total} chars, trimmed to ~${max}: ${b.collapsed ? `${b.collapsed} sections collapsed as [+lines: names; ref=…], ` : ''}link URLs omitted. Expand with snapshot ref=…, search with grep=…)`
    : '### Snapshot';
  return { mode: 'full', body: `${head}\n\`\`\`yaml\n${render(b.nodes).join('\n')}\n\`\`\`` };
}

// Visible text, budgeted, optionally grepped (grep-style: `12: hit`, `13- context`).
// One line of context by default: labels and values often sit on adjacent
// lines (an infobox "Born" row, a form label and its error).
export function textView(raw, { grep: pattern, max = 4000, around = 1 } = {}) {
  const lines = String(raw || '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (pattern) {
    const re = new RegExp(pattern, 'i');
    const hits = new Set();
    const keep = new Set();
    lines.forEach((l, i) => { if (re.test(l)) { hits.add(i); for (let k = Math.max(0, i - around); k <= Math.min(lines.length - 1, i + around); k++) keep.add(k); } });
    if (!keep.size) return `grep ${JSON.stringify(pattern)} matched none of ${lines.length} lines`;
    const out = [...keep].sort((x, y) => x - y)
      .map((i) => (hits.has(i) ? `${String(i + 1).padStart(4)}: ${clip(lines[i], 600)}` : `${String(i + 1).padStart(4)}- ${clip(lines[i], 120)}`)).join('\n');
    return out.length > max ? out.slice(0, max) + `\n… (truncated at ${max} chars)` : out;
  }
  const all = lines.join('\n');
  return all.length > max ? all.slice(0, max) + `\n… (${all.length - max} more chars; use grep=… or ref=… to narrow, or max=…)` : all;
}
