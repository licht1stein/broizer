import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Store } from '../collector/store.js';
import { tmpDir, pinEvent, ROOT } from './helpers.js';

const fresh = (opts) => new Store(path.join(tmpDir(), '.feedback'), opts);

test('appendEvents writes JSONL, one file per pin, PENDING.md and a .gitignore', () => {
  const s = fresh();
  const r = s.appendEvents([pinEvent(), { type: 'console', level: 'error', message: 'boom', tab: 't_test' }, { type: 'bogus' }]);
  assert.equal(r.accepted, 2);
  assert.equal(r.rejected, 1);
  assert.equal(r.pins.length, 1);
  const lines = fs.readFileSync(path.join(s.dir, 'events.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const pin = JSON.parse(fs.readFileSync(path.join(s.dir, 'pins', r.pins[0].id + '.json'), 'utf8'));
  assert.equal(pin.status, 'pending');
  assert.equal(pin.comment, 'Button label is cut off');
  assert.match(fs.readFileSync(path.join(s.dir, 'PENDING.md'), 'utf8'), new RegExp(r.pins[0].id));
  assert.match(fs.readFileSync(path.join(s.dir, '.gitignore'), 'utf8'), /^\*$/m);
});

test('client-supplied pin ids are kept when valid, replaced when not', () => {
  const s = fresh();
  const a = s.appendEvents([pinEvent({ id: 'p_abc123def' }), pinEvent({ id: '../../etc/passwd' })]);
  assert.equal(a.pins[0].id, 'p_abc123def');
  assert.match(a.pins[1].id, /^p_[a-z0-9]+$/);
  const dup = s.appendEvents([pinEvent({ id: 'p_abc123def' })]);
  assert.notEqual(dup.pins[0].id, 'p_abc123def');
});

test('claim: one owner at a time, re-claim extends, lease expiry frees it', async () => {
  let now = Date.parse('2026-12-07T10:00:00Z');
  const s = fresh({ now: () => now });
  const [pin] = s.appendEvents([pinEvent()]).pins;

  const a = await s.claim({ agent: 'alice', leaseSeconds: 60 });
  assert.equal(a.ok, true);
  assert.equal(a.pin.id, pin.id);
  assert.equal(a.pin.claimed_by, 'alice');

  const b = await s.claim({ id: pin.id, agent: 'bob' });
  assert.equal(b.ok, false);
  assert.match(b.error, /claimed by alice/);
  assert.equal((await s.claim({ agent: 'bob' })).ok, false, 'no other pending pins');
  assert.equal(s.listPins().length, 0);

  now += 30_000;
  const again = await s.claim({ id: pin.id, agent: 'alice', leaseSeconds: 60 });
  assert.equal(again.ok, true);
  assert.equal(again.pin.lease_until, new Date(now + 60_000).toISOString());

  now += 61_000;
  assert.equal(s.readPin(pin.id).effective_status, 'pending');
  assert.equal(s.listPins().length, 1);
  const c = await s.claim({ agent: 'bob' });
  assert.equal(c.ok, true);
  assert.equal(c.pin.claimed_by, 'bob');
  assert.equal(c.pin.claim_count, 2);
});

test('resolve: only the claimant may resolve; replies accumulate', async () => {
  const s = fresh();
  const [pin] = s.appendEvents([pinEvent()]).pins;
  await s.claim({ id: pin.id, agent: 'alice' });
  assert.equal((await s.resolve({ id: pin.id, agent: 'bob', note: 'x' })).ok, false);
  assert.equal((await s.reply({ id: pin.id, agent: 'alice', message: 'Which button?' })).ok, true);
  const r = await s.resolve({ id: pin.id, agent: 'alice', note: 'Widened the button' });
  assert.equal(r.ok, true);
  assert.equal(r.pin.effective_status, 'resolved');
  assert.equal(r.pin.replies.length, 2);
  assert.equal((await s.resolve({ id: pin.id, agent: 'alice' })).ok, false, 'double resolve');
  assert.doesNotMatch(fs.readFileSync(path.join(s.dir, 'PENDING.md'), 'utf8'), new RegExp(pin.id));
});

test('release returns a pin to pending', async () => {
  const s = fresh();
  const [pin] = s.appendEvents([pinEvent()]).pins;
  await s.claim({ id: pin.id, agent: 'alice' });
  assert.equal((await s.release({ id: pin.id, agent: 'bob' })).ok, false);
  assert.equal((await s.release({ id: pin.id, agent: 'alice' })).ok, true);
  assert.equal(s.readPin(pin.id).effective_status, 'pending');
});

test('getItem includes same-tab logs that came before the pin', () => {
  const s = fresh();
  s.appendEvents([{ type: 'console', level: 'error', message: 'other tab', tab: 't_other' }, { type: 'network', status: 500, url: '/api/save', method: 'POST', tab: 't_test' }]);
  const [pin] = s.appendEvents([pinEvent()]).pins;
  s.appendEvents([{ type: 'console', level: 'log', message: 'after', tab: 't_test' }]);
  const item = s.getItem(pin.id);
  assert.equal(item.context.length, 1);
  assert.equal(item.context[0].status, 500);
});

test('recentLogs filters by kind, level and tab', () => {
  const s = fresh();
  s.appendEvents([
    { type: 'console', level: 'warn', message: 'w', tab: 'a' },
    { type: 'console', level: 'error', message: 'e', tab: 'a' },
    { type: 'error', message: 'uncaught', tab: 'b' },
    { type: 'network', status: 404, url: '/x', tab: 'b' },
    pinEvent(),
  ]);
  assert.equal(s.recentLogs().length, 4);
  assert.equal(s.recentLogs({ kinds: ['network'] }).length, 1);
  assert.equal(s.recentLogs({ kinds: ['console'], level: 'error' }).length, 1);
  assert.equal(s.recentLogs({ tab: 'b' }).length, 2);
  assert.equal(s.recentLogs({ limit: 1 })[0].type, 'network');
});

test('secrets are scrubbed before reaching disk', () => {
  const s = fresh();
  s.appendEvents([{ type: 'network', url: 'https://x.test/a?token=SECRET123', headers: { authorization: 'Bearer SECRET123' }, tab: 'a' }]);
  assert.doesNotMatch(fs.readFileSync(path.join(s.dir, 'events.jsonl'), 'utf8'), /SECRET123/);
});

test('waitForPins resolves when a pin arrives and registers a watcher meanwhile', async () => {
  const s = fresh();
  const p = s.waitForPins({ timeoutMs: 5000, pollMs: 50 });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.hasActiveWatcher(), true);
  s.appendEvents([pinEvent()]);
  const r = await p;
  assert.equal(r.timed_out, false);
  assert.equal(r.pins.length, 1);
  assert.equal(s.hasActiveWatcher(), false);
  const t = await s.waitForPins({ timeoutMs: 150, pollMs: 50 });
  assert.equal(t.timed_out, true);
});

test('concurrent claims from separate processes: exactly one wins', async () => {
  const s = fresh();
  const [pin] = s.appendEvents([pinEvent()]).pins;
  const code = `import { Store } from ${JSON.stringify(path.join(ROOT, 'collector', 'store.js'))};
    const s = new Store(process.argv[1]);
    const r = await s.claim({ id: process.argv[2], agent: 'agent-' + process.pid });
    process.stdout.write(JSON.stringify({ ok: r.ok }));`;
  const run = () => new Promise((resolve, reject) => {
    const ch = spawn(process.execPath, ['--input-type=module', '-e', code, s.dir, pin.id]);
    let out = '';
    ch.stdout.on('data', (d) => (out += d));
    ch.on('error', reject);
    ch.on('close', () => resolve(JSON.parse(out)));
  });
  const results = await Promise.all(Array.from({ length: 6 }, run));
  assert.equal(results.filter((r) => r.ok).length, 1);
});
