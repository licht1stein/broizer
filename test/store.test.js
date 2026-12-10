// The store shell: append-only log + replay, legacy import, mirror, telemetry.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../src/store.js';
import { tmpDir, project, pinEvent } from './helpers.js';

const pk = (u) => u;
function setup() {
  const base = tmpDir('tt-store');
  let t = Date.parse('2026-12-07T12:00:00Z');
  const clock = { now: () => t, advance: (s) => (t += s * 1000) };
  const store = openStore(path.join(base, 'data'), { now: clock.now });
  return { base, store, clock };
}

test('ingest numbers pins per origin, scrubs, keeps telemetry apart', () => {
  const { store } = setup();
  const a = store.ingest([pinEvent({ comment: 'one ?token=abc123' }), { type: 'console', level: 'error', text: 'x', tab: 't_test' }], { origin: 'http://localhost:3000', pageKey: pk });
  const b = store.ingest([pinEvent()], { origin: 'http://localhost:3000', pageKey: pk });
  const c = store.ingest([pinEvent()], { origin: 'http://localhost:4000', pageKey: pk });
  assert.equal(a.accepted, 2);
  assert.deepEqual([a.pins[0].number, b.pins[0].number, c.pins[0].number], [1, 2, 1]);
  assert.doesNotMatch(a.pins[0].comment, /abc123/);
  assert.equal(store.ingest([{ type: 'bogus' }], { pageKey: pk }).rejected, 1);
  assert.equal(store.recent({}).length, 1);
  assert.ok(a.effects.some((e) => e.kind === 'agents' && e.event === 'pin.created'));
});

test('the log is the truth: restart replays it; corrupt lines are skipped', () => {
  const { base, store, clock } = setup();
  const [pin] = store.ingest([pinEvent()], { origin: 'http://localhost:3000', project: '/p/a', pageKey: pk }).pins;
  assert.ok(store.dispatch({ type: 'claim', id: pin.id, agent: 'x', leaseSeconds: 60 }).ok);
  clock.advance(1);
  assert.ok(store.dispatch({ type: 'reply', id: pin.id, agent: 'x', message: 'on it' }).ok);
  const log = path.join(base, 'data', 'pins.log.jsonl');
  fs.appendFileSync(log, '{not json\n');
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(lines.length, 4);
  assert.deepEqual(lines.slice(0, 3).map((l) => JSON.parse(l).type), ['created', 'claimed', 'replied']);
  const again = openStore(path.join(base, 'data'), { now: clock.now });
  assert.deepEqual(again.get(pin.id), store.get(pin.id));
  assert.equal(again.get(pin.id).status, 'claimed');
  clock.advance(120);
  assert.equal(again.get(pin.id).status, 'pending', 'lease expiry needs no write');
});

test('imports a 0.2 store (one JSON per pin) once', () => {
  const base = tmpDir('tt-legacy');
  const dir = path.join(base, 'data', 'pins');
  fs.mkdirSync(dir, { recursive: true });
  const old = { id: 'p_legacy0001', origin: 'http://localhost:3000', number: 4, status: 'pending', comment: 'old', created_at: '2026-12-01T10:00:00.000Z', thread: [{ at: '2026-12-01T10:00:00.000Z', from: 'human', author: 'You', message: 'old' }] };
  fs.writeFileSync(path.join(dir, old.id + '.json'), JSON.stringify(old));
  const s = openStore(path.join(base, 'data'));
  assert.equal(s.get(old.id).comment, 'old');
  const [next] = s.ingest([pinEvent()], { origin: 'http://localhost:3000', pageKey: pk }).pins;
  assert.equal(next.number, 5, 'numbering continues');
  assert.equal(openStore(path.join(base, 'data')).list({ status: 'all' }).length, 2, 'not imported twice');
});

test('mirror writes .feedback/ in the project root', () => {
  const { base, store } = setup();
  const root = project(base, 'shop');
  const [pin] = store.ingest([pinEvent({ comment: 'mirror me' })], { origin: 'http://localhost:3000', project: root, pageKey: pk }).pins;
  const dir = path.join(root, '.feedback');
  assert.ok(fs.existsSync(path.join(dir, 'pins', pin.id + '.json')));
  assert.match(fs.readFileSync(path.join(dir, 'PENDING.md'), 'utf8'), /mirror me/);
  assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /^\*$/m);
  store.dispatch({ type: 'resolve', id: pin.id, agent: 'x', note: 'done' });
  assert.match(fs.readFileSync(path.join(dir, 'PENDING.md'), 'utf8'), /Nothing open/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'pins', pin.id + '.json'), 'utf8')).status, 'resolved');
});

test('ingest: comments sent together become one push, but stay separate pins', () => {
  const { store } = setup();
  const batch = (index) => ({ id: 'b_abc123', size: 3, index });
  const r = store.ingest([1, 2, 3].map((i) => pinEvent({ comment: `c${i}`, batch: batch(i) })), { origin: 'http://localhost:3000', project: '/p/shop', pageKey: pk });
  assert.equal(r.pins.length, 3);
  assert.deepEqual(r.pins.map((p) => [p.number, p.batch.index]), [[1, 1], [2, 2], [3, 3]]);
  const pushes = r.effects.filter((e) => e.kind === 'agents');
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].event, 'pin.batch');
  assert.deepEqual(pushes[0].data.pins.map((p) => p.comment), ['c1', 'c2', 'c3']);
  assert.equal(r.effects.filter((e) => e.kind === 'wake').length, 1);
  assert.equal(r.effects.filter((e) => e.kind === 'pages').length, 3);
  // each pin has its own thread: claim and resolve one, the others stay open
  store.dispatch({ type: 'claim', id: r.pins[0].id, agent: 'x' });
  store.dispatch({ type: 'resolve', id: r.pins[0].id, agent: 'x' });
  assert.deepEqual(store.list({ status: 'open' }).map((p) => p.comment), ['c2', 'c3']);
  // a forged batch tag is dropped
  const f = store.ingest([pinEvent({ batch: { id: '../x', size: 9, index: 1 } })], { origin: 'http://localhost:3000', pageKey: pk });
  assert.equal(f.pins[0].batch, null);
});

test('prune compacts pins.log.jsonl, deletes mirrored pin files, and survives reload', () => {
  const { base, store, clock } = setup();
  const root = project(base, 'shop');
  const [p1, p2] = store.ingest([pinEvent({ comment: 'done one' }), pinEvent({ comment: 'keep open' })], { origin: 'http://localhost:3000', project: root, pageKey: pk }).pins;
  store.dispatch({ type: 'claim', id: p1.id, agent: 'a' });
  store.dispatch({ type: 'resolve', id: p1.id, agent: 'a', note: 'fixed' });
  const log = path.join(base, 'data', 'pins.log.jsonl');
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 4);
  assert.ok(fs.existsSync(path.join(root, '.feedback', 'pins', `${p1.id}.json`)));

  const r = store.dispatch({ type: 'prune', status: 'resolved', scope: 'project', project: root });
  assert.equal(r.ok, true);
  assert.deepEqual(r.removed, [p1.id]);
  assert.ok(!fs.existsSync(path.join(root, '.feedback', 'pins', `${p1.id}.json`)), 'mirrored resolved pin file deleted');
  assert.ok(fs.existsSync(path.join(root, '.feedback', 'pins', `${p2.id}.json`)), 'open pin file kept');
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1, 'pins.log.jsonl compacted to surviving pins');

  const reloaded = openStore(path.join(base, 'data'), { now: clock.now });
  assert.deepEqual(reloaded.list({ status: 'all' }).map((p) => p.id), [p2.id]);
});
