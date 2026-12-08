// Snapshot shaping: compaction, budget, scoped expansion, grep, diff.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as S from '../src/core/snapshot.js';
import { ROOT } from './helpers.js';

const WIKI = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'wiki-main.yaml'), 'utf8');
const refs = (text) => new Set([...text.matchAll(/\[ref=([a-z0-9]+)\]/g)].map((m) => m[1]));

test('compact drops noise but keeps every actionable ref', () => {
  const y = [
    '- generic [active] [ref=e1]:',
    '  - link "Jump" [ref=e2] [cursor=pointer]:',
    '    - /url: "#b"',
    '  - generic [ref=e3]:',
    '    - heading "Login" [level=2] [ref=e4]',
    '    - generic [ref=e5]: Username',
    '    - generic [ref=e6] [cursor=pointer]: Click me',
    '    - textbox "Username" [ref=e7]',
  ].join('\n');
  assert.equal(S.compact(y), [
    '- link "Jump" [ref=e2]:',
    '  - /url: "#b"',
    '- heading "Login" [level=2] [ref=e4]',
    '- text: Username',
    '- generic [ref=e6]: Click me',
    '- textbox "Username" [ref=e7]',
  ].join('\n'));
  const c = S.compact(WIKI);
  assert.ok(c.length < WIKI.length * 0.8, 'real page shrinks');
  const interactive = (t) => new Set([...t.matchAll(/- (?:link|button|textbox|searchbox|checkbox|combobox)[^\n]*\[ref=([a-z0-9]+)\]/g)].map((m) => m[1]));
  for (const r of interactive(WIKI)) assert.ok(refs(c).has(r), `interactive ref ${r} survives compaction`);
});

test('budget: fits, keeps the outline, collapsed nodes keep their ref', () => {
  const nodes = S.parse(S.compact(WIKI));
  for (const max of [1500, 4000, 8000]) {
    const b = S.budget(nodes, max);
    const out = S.render(b.nodes).join('\n');
    assert.ok(out.length <= max * 1.15, `${out.length} <= ~${max}`);
    assert.ok(b.collapsed > 0);
    for (const line of out.split('\n').filter((l) => / \[\+\d+/.test(l) && /\[ref=/.test(l))) assert.match(line, /\[ref=[a-z0-9]+\] .*\[\+\d+/);
    assert.match(out, /searchbox "Search Wikipedia"/, 'top-level controls stay visible');
  }
  const small = S.parse('- button "A" [ref=e1]');
  assert.deepEqual(S.budget(small, 100).nodes, small, 'small pages pass through');
});

test('subtree and grep find what the budget hid', () => {
  const nodes = S.parse(S.compact(WIKI));
  const b = S.render(S.budget(nodes, 1500).nodes).join('\n');
  const collapsed = /\[ref=([a-z0-9]+)\] \[\+(\d+)/.exec(b);
  const sub = S.subtree(nodes, collapsed[1]);
  assert.equal(S.render(sub).filter((l) => !l.trim().startsWith('- /url:')).length, Number(collapsed[2]) + 1, 'expansion shows exactly the hidden lines (plus link URLs)');
  assert.equal(S.subtree(nodes, 'e999999'), null);
  const g = S.grep(nodes, 'Search Wikipedia');
  assert.ok(g.hits >= 1);
  assert.match(S.render(g.nodes).join('\n'), /searchbox "Search Wikipedia"/);
  // a label's small parent comes along (table row: header + value)
  const row = S.parse('- table [ref=e1]:\n  - row [ref=e2]:\n    - rowheader "Born" [ref=e3]\n    - cell "10 December 1815" [ref=e4]\n  - row [ref=e5]:\n    - rowheader "Died" [ref=e6]');
  assert.match(S.render(S.grep(row, '^- rowheader "Born"').nodes).join('\n'), /10 December 1815/);
});

test('diff shows changes with context; present picks same/diff/full', () => {
  const a = '- heading "Todo" [ref=e1]\n- list [ref=e2]:\n  - listitem [ref=e3]: one\n- button "Add" [ref=e9]';
  const b = '- heading "Todo" [ref=e1]\n- list [ref=e2]:\n  - listitem [ref=e3]: one\n  - listitem [ref=e4]: two\n- button "Add" [ref=e9]';
  const d = S.diff(a, b);
  assert.equal(d.added, 1);
  assert.equal(d.removed, 0);
  assert.equal(d.text, '  - list [ref=e2]:\n+   - listitem [ref=e4]: two');
  assert.equal(S.present({ prev: { url: 'u', text: a }, url: 'u', text: a }).mode, 'same');
  const big = Array.from({ length: 40 }, (_, i) => `- button "B${i}" [ref=e${i + 10}]`).join('\n');
  assert.equal(S.present({ prev: { url: 'u', text: big }, url: 'u', text: big + '\n- alert [ref=e99]: Saved' }).mode, 'diff');
  assert.equal(S.present({ prev: { url: 'u', text: a }, url: 'v', text: b }).mode, 'full', 'new url: full snapshot');
  assert.equal(S.present({ prev: null, url: 'u', text: b }).mode, 'full');
});

test('property: diff counts match a multiset difference', () => {
  let x = 7;
  const r = () => ((x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (let k = 0; k < 200; k++) {
    const pool = Array.from({ length: 8 }, (_, i) => `- item ${i}`);
    const A = Array.from({ length: Math.floor(r() * 12) }, () => pool[Math.floor(r() * 8)]);
    const B = Array.from({ length: Math.floor(r() * 12) }, () => pool[Math.floor(r() * 8)]);
    const d = S.diff(A.join('\n'), B.join('\n'));
    // LCS length = |A| - removed = |B| - added
    assert.equal(A.length - d.removed, B.length - d.added);
  }
});

test('textView budgets and greps text', () => {
  const raw = 'Ada Lovelace\n\n  Born   10 December 1815 \nDied 27 November 1852\n' + 'x '.repeat(5000);
  assert.match(S.textView(raw, { grep: 'born', around: 0 }), /^ {3}2: Born 10 December 1815$/);
  assert.equal(S.textView(raw, { grep: 'born' }), '   1- Ada Lovelace\n   2: Born 10 December 1815\n   3- Died 27 November 1852', 'one line of context by default, grep-style markers');
  assert.match(S.textView(raw, { max: 100 }), /more chars; use grep/);
  assert.match(S.textView(raw, { grep: 'zzz' }), /matched none/);
});

test('formatPage names the resource behind "Failed to load resource"', () => {
  const out = S.formatPage({ url: 'http://localhost:5173/', snapshot: '', errors: [
    { type: 'console', level: 'error', text: 'Failed to load resource: the server responded with a status of 404 (Not Found)', source: 'http://localhost:5173/favicon.ico' },
    { type: 'console', level: 'error', text: 'Saving failed', source: 'http://localhost:5173/app.js' },
  ] });
  assert.match(out, /404 \(Not Found\) \(http:\/\/localhost:5173\/favicon\.ico\)/);
  assert.match(out, /- \[error\] Saving failed\n?/);
  assert.doesNotMatch(out, /Saving failed \(/, 'other messages keep their text');
});
