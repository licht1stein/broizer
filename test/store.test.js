import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../src/store.js';
import { tmpDir, project, pinEvent } from './helpers.js';

function setup() {
  const base = tmpDir('tt-store');
  let t = Date.parse('2026-12-07T12:00:00Z');
  const clock = { now: () => t, advance: (s) => (t += s * 1000) };
  const store = new Store(path.join(base, 'data'), { now: clock.now });
  return { base, store, clock };
}

test('ingest numbers pins per origin, scrubs and starts a thread', () => {
  const { store } = setup();
  const a = store.ingest([pinEvent({ comment: 'one ?token=abc123' }), { type: 'console', level: 'error', args: ['x'] }], { origin: 'http://localhost:3000' });
  const b = store.ingest([pinEvent()], { origin: 'http://localhost:3000' });
  const c = store.ingest([pinEvent()], { origin: 'http://localhost:4000' });
  assert.equal(a.accepted, 2);
  assert.equal(a.pins[0].number, 1);
  assert.equal(b.pins[0].number, 2);
  assert.equal(c.pins[0].number, 1);
  assert.equal(a.pins[0].status, 'pending');
  assert.equal(a.pins[0].thread[0].from, 'human');
  assert.doesNotMatch(a.pins[0].comment, /abc123/);
  assert.equal(store.ingest([{ type: 'bogus' }], {}).rejected, 1);
});

test('claim lease, conflict, expiry, release, reply, resolve, reopen', () => {
  const { store, clock } = setup();
  const [pin] = store.ingest([pinEvent()], { origin: 'http://localhost:3000', project: '/p/a' }).pins;
  const c = store.claim({ id: pin.id, agent: 'claude@a', leaseSeconds: 60, project: '/p/a' });
  assert.ok(c.ok);
  assert.equal(c.pin.status, 'claimed');
  assert.equal(c.pin.thread.at(-1).message, 'claude@a is on it');
  assert.match(store.claim({ id: pin.id, agent: 'codex@a' }).error, /claimed by claude@a/);
  clock.advance(61);
  assert.equal(store.get(pin.id).status, 'pending', 'expired lease is pending again');
  assert.ok(store.claim({ id: pin.id, agent: 'codex@a' }).ok);
  assert.ok(store.release({ id: pin.id, agent: 'codex@a' }).ok);
  assert.ok(store.reply({ id: pin.id, agent: 'codex@a', message: 'which page?' }).ok);
  const r = store.resolve({ id: pin.id, agent: 'codex@a', note: 'fixed' });
  assert.equal(r.pin.status, 'resolved');
  assert.match(store.claim({ id: pin.id, agent: 'x' }).error, /already resolved/);
  assert.equal(store.reopen({ id: pin.id }).pin.status, 'pending');
});

test('scopes: project, inbox, mine; inbox claim adopts the pin', () => {
  const { store, clock } = setup();
  store.ingest([pinEvent({ comment: 'a' })], { origin: 'http://localhost:3000', project: '/p/a' });
  clock.advance(1);
  store.ingest([pinEvent({ comment: 'b' })], { origin: 'http://localhost:4000', project: '/p/b' });
  clock.advance(1);
  const [inbox] = store.ingest([pinEvent({ comment: 'stray' })], { origin: 'https://example.com', project: null }).pins;
  assert.deepEqual(store.list({ scope: 'mine', project: '/p/a' }).map((p) => p.comment), ['a', 'stray']);
  assert.deepEqual(store.list({ scope: 'inbox' }).map((p) => p.comment), ['stray']);
  // claim without id prefers the agent's own project
  assert.equal(store.claim({ agent: 'x', project: '/p/a' }).pin.comment, 'a');
  const adopted = store.claim({ id: inbox.id, agent: 'x', project: '/p/b' });
  assert.equal(adopted.pin.project, '/p/b');
  assert.deepEqual(store.list({ scope: 'inbox' }), []);
});

test('mirror writes .feedback/ in the project root and survives restart', () => {
  const { base, store } = setup();
  const root = project(base, 'shop');
  const [pin] = store.ingest([pinEvent({ comment: 'mirror me' })], { origin: 'http://localhost:3000', project: root }).pins;
  const dir = path.join(root, '.feedback');
  assert.ok(fs.existsSync(path.join(dir, 'pins', pin.id + '.json')));
  assert.match(fs.readFileSync(path.join(dir, 'PENDING.md'), 'utf8'), /mirror me/);
  assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /^\*$/m);
  const again = new Store(path.join(base, 'data'));
  assert.equal(again.get(pin.id).comment, 'mirror me');
});
