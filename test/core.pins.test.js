// The pin reducer: table-driven transitions plus property-based checks over
// random command sequences (seeded, so failures reproduce).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as Pins from '../src/core/pins.js';

const T0 = Date.parse('2026-12-07T12:00:00Z');
let n = 0;
const ctx = (now = T0) => ({ now, newId: (p) => `${p}_${String(++n).padStart(8, '0')}` });
const run = (state, cmd, now = T0) => {
  const d = Pins.decide(state, cmd, ctx(now));
  return { ...d, state: d.events.reduce(Pins.apply, state) };
};
const create = (state, over = {}, now = T0) => run(state, { type: 'create', fields: { comment: 'c', url: 'http://localhost:3000/', ...over.fields }, origin: over.origin || 'http://localhost:3000', project: 'project' in over ? over.project : '/p/a', pageKey: 'http://localhost:3000/' }, now);

test('transitions (table)', () => {
  let s = Pins.initialState();
  const a = create(s); s = a.state;
  const id = a.id;
  const cases = [
    [{ type: 'claim', id, agent: 'x', leaseSeconds: 60 }, null, 'claimed'],
    [{ type: 'claim', id, agent: 'y' }, /claimed by x/, 'claimed'],
    [{ type: 'resolve', id, agent: 'y' }, /only that agent/, 'claimed'],
    [{ type: 'release', id, agent: 'y' }, /not claimed by y/, 'claimed'],
    [{ type: 'reply', id, agent: 'x', message: '' }, /message is required/, 'claimed'],
    [{ type: 'reply', id, agent: 'x', message: 'q?' }, null, 'claimed'],
    [{ type: 'release', id, agent: 'x' }, null, 'pending'],
    [{ type: 'reopen', id }, /not resolved/, 'pending'],
    [{ type: 'resolve', id, agent: 'y', note: 'done' }, null, 'resolved'],
    [{ type: 'claim', id, agent: 'x' }, /already resolved/, 'resolved'],
    [{ type: 'resolve', id, agent: 'x' }, /already resolved/, 'resolved'],
    [{ type: 'reopen', id, by: 'You' }, null, 'pending'],
    [{ type: 'claim', id: 'p_nope0000', agent: 'x' }, /no such pin/, 'pending'],
    [{ type: 'bogus' }, /unknown command/, 'pending'],
  ];
  for (const [cmd, err, status] of cases) {
    const r = run(s, cmd);
    if (err) { assert.match(r.error, err, JSON.stringify(cmd)); assert.equal(r.events.length, 0); }
    else { assert.equal(r.error, undefined, JSON.stringify(cmd)); s = r.state; }
    assert.equal(Pins.get(s, id, T0).status, status, JSON.stringify(cmd));
  }
  assert.deepEqual(Pins.get(s, id, T0).thread.map((t) => t.kind || t.from), ['human', 'claimed', 'agent', 'released', 'agent', 'resolved', 'reopened']);
});

test('leases expire by the clock passed in, not by a timer', () => {
  let s = create(Pins.initialState()).state;
  const id = s.order[0];
  s = run(s, { type: 'claim', id, agent: 'x', leaseSeconds: 60 }).state;
  assert.equal(Pins.get(s, id, T0 + 59_000).status, 'claimed');
  assert.equal(Pins.get(s, id, T0 + 60_000).status, 'pending');
  assert.ok(!run(s, { type: 'claim', id, agent: 'y' }, T0 + 30_000).events.length);
  assert.ok(run(s, { type: 'claim', id, agent: 'y' }, T0 + 61_000).events.length);
});

test('claim without id: own project first, then the inbox; inbox claim adopts', () => {
  let s = Pins.initialState();
  s = create(s, { project: null, fields: { comment: 'stray' } }).state;
  s = create(s, { project: '/p/a', fields: { comment: 'mine' } }).state;
  s = create(s, { project: '/p/b', fields: { comment: 'theirs' } }).state;
  const r = run(s, { type: 'claim', agent: 'x', project: '/p/a' });
  assert.equal(Pins.get(r.state, r.id, T0).comment, 'mine');
  const r2 = run(r.state, { type: 'claim', agent: 'x', project: '/p/a' });
  assert.equal(Pins.get(r2.state, r2.id, T0).project, '/p/a', 'inbox pin adopted');
  assert.match(run(r2.state, { type: 'claim', agent: 'x', project: '/p/a' }).error, /no pending/);
});

test('effects are data: who hears about what', () => {
  let s = Pins.initialState();
  const c = create(s); s = c.state;
  const kinds = (e, st) => Pins.effects(e, st, T0).map((x) => x.kind + (x.event ? ':' + x.event : ''));
  assert.deepEqual(kinds(c.events[0], s), ['pages', 'agents:pin.created', 'wake', 'mirror']);
  const cl = run(s, { type: 'claim', id: c.id, agent: 'x' });
  assert.deepEqual(kinds(cl.events[0], cl.state), ['pages', 'mirror'], 'agent actions do not echo to agents');
  const rep = run(cl.state, { type: 'reply', id: c.id, from: 'human', agent: 'You', message: 'hi' });
  assert.deepEqual(kinds(rep.events[0], rep.state), ['pages', 'wake', 'agents:pin.updated', 'mirror'], 'a human reply wakes waiting hooks like a new comment does');
  const page = Pins.effects(c.events[0], s, T0)[0].msg.pin;
  assert.equal(page.project, undefined, 'pages never see local paths');
});

// ---------------------------------------------------------- properties

function rng(seed) {
  let x = seed >>> 0 || 1;
  return () => ((x ^= x << 13), (x ^= x >>> 17), (x ^= x << 5), (x >>> 0) / 2 ** 32);
}

test('property: any command sequence keeps the invariants, and replay == state', () => {
  for (let seed = 1; seed <= 150; seed++) {
    const r = rng(seed);
    const pick = (xs) => xs[Math.floor(r() * xs.length)];
    let s = Pins.initialState();
    let now = T0;
    const log = [];
    for (let step = 0; step < 60; step++) {
      now += Math.floor(r() * 120_000);
      const id = s.order.length && r() < 0.9 ? pick(s.order) : 'p_missing00';
      const agent = pick(['a', 'b', 'c']);
      const cmd = pick([
        () => ({ type: 'create', fields: { comment: 'x' + step, id: r() < 0.2 && s.order.length ? s.order[0] : undefined }, origin: pick(['http://localhost:1', 'https://x.test']), project: pick([null, '/p/a', '/p/b']), pageKey: 'k' }),
        () => ({ type: 'claim', id: r() < 0.3 ? undefined : id, agent, project: pick(['/p/a', '/p/b']), leaseSeconds: pick([10, 60, 600]) }),
        () => ({ type: 'release', id, agent }),
        () => ({ type: 'reply', id, agent, message: r() < 0.1 ? '' : 'm' }),
        () => ({ type: 'resolve', id, agent, by: pick(['agent', 'human']) }),
        () => ({ type: 'reopen', id }),
      ])();
      const d = Pins.decide(s, cmd, ctx(now));
      assert.ok(d.error ? d.events.length === 0 : d.events.length === 1, 'a command yields an error xor events');
      log.push(...d.events);
      const before = d.events[0] && s.pins[d.events[0].id]?.rev;
      s = d.events.reduce(Pins.apply, s);
      if (before) assert.equal(s.pins[d.events[0].id].rev, before + 1, 'every applied event bumps the pin rev');
    }
    assert.deepEqual(Pins.replay(log), s, `seed ${seed}: replaying the log rebuilds the state`);
    const ids = new Set(s.order);
    assert.equal(ids.size, s.order.length, 'ids are unique');
    const byOrigin = {};
    for (const id of s.order) {
      const p = Pins.get(s, id, now);
      const key = p.origin + '#' + p.number;
      assert.ok(!byOrigin[key], `seed ${seed}: numbers are unique per origin`);
      byOrigin[key] = 1;
      assert.ok(['pending', 'claimed', 'resolved'].includes(p.status));
      if (p.status === 'claimed') assert.ok(p.claimed_by && Date.parse(p.lease_until) > now, 'a live claim has an owner and a future lease');
      if (p.status === 'resolved') assert.ok(p.resolved_by && !p.lease_until);
      assert.equal(p.thread[0].from, 'human', 'threads start with the human comment');
      assert.ok(p.thread.length <= 200);
    }
  }
});

test('adopt: inbox pins on a newly registered project\'s origins move to it (and only those)', () => {
  let s = Pins.initialState();
  const a = create(s, { project: null }); s = a.state;                                   // inbox, :3000
  const b = create(s, { project: null, origin: 'http://localhost:4000' }); s = b.state; // inbox, other origin
  const c = create(s, { project: '/p/other' }); s = c.state;                            // already routed
  const r = run(s, { type: 'resolve', id: a.id, agent: 'x' }); // resolved pins stay put
  const d = create(r.state, { project: null }); s = d.state;
  const out = run(s, { type: 'adopt', project: '/p/a', origins: ['http://localhost:3000'] });
  assert.deepEqual(out.events.map((e) => [e.type, e.id]), [['adopted', d.id]]);
  assert.equal(out.state.pins[d.id].project, '/p/a');
  assert.equal(out.state.pins[a.id].project, null);
  assert.equal(out.state.pins[b.id].project, null);
  assert.equal(out.state.pins[c.id].project, '/p/other');
  assert.deepEqual(Pins.effects(out.events[0], out.state, T0).map((e) => e.kind).sort(), ['mirror', 'pages', 'wake']);
  assert.deepEqual(run(out.state, { type: 'adopt', project: '/p/a', origins: ['http://localhost:3000'] }).events, [], 'idempotent');
  assert.match(Pins.decide(s, { type: 'adopt', origins: [] }, ctx()).error, /project/);
  assert.deepEqual(Pins.replay([...[a, b, c].flatMap((x) => x.events), ...r.events, ...d.events, ...out.events]).pins[d.id].project, '/p/a', 'replays');
});

// ------------------------------------------------------ batches (sent together)

test('batch: only a well-formed batch of 2+ survives (pages are untrusted)', () => {
  const cases = [
    [{ id: 'b_abc123', size: 3, index: 2 }, { id: 'b_abc123', size: 3, index: 2 }],
    [{ id: 'b_abc123', size: 3, index: 9 }, { id: 'b_abc123', size: 3, index: 3 }], // index clamped into 1..size
    [{ id: 'b_abc123', size: 1, index: 1 }, null], // a lone comment is not a batch
    [{ id: 'b_abc123', size: 5000, index: 1 }, { id: 'b_abc123', size: 50, index: 1 }],
    [{ id: 'nope', size: 3, index: 1 }, null],
    [{ id: 'b_ABC', size: 3, index: 1 }, null],
    ['b_abc123', null],
    [null, null],
  ];
  for (const [input, want] of cases) assert.deepEqual(Pins.cleanBatch(input), want, JSON.stringify(input));
  const s = create(Pins.initialState(), { fields: { batch: { id: 'b_abc123', size: 2, index: 1 } } }).state;
  assert.deepEqual(Pins.get(s, s.order[0], T0).batch, { id: 'b_abc123', size: 2, index: 1 });
  assert.deepEqual(Pins.publicPin(Pins.get(s, s.order[0], T0)).batch, { id: 'b_abc123', size: 2, index: 1 });
  const plain = create(Pins.initialState()).state;
  assert.equal(Pins.get(plain, plain.order[0], T0).batch, null);
});

test('batch: effects coalesce into one push and one wake per project', () => {
  let s = Pins.initialState();
  const fx = [];
  const mk = (fields, project) => {
    const r = create(s, { fields, project });
    s = r.state;
    fx.push(...r.events.flatMap((e) => Pins.effects(e, s, T0)));
    return r.id;
  };
  const batch = (index) => ({ batch: { id: 'b_abc123', size: 3, index } });
  const [a, b, c] = [mk(batch(1), '/p/shop'), mk(batch(2), '/p/shop'), mk(batch(3), '/p/shop')];
  const lone = mk({}, '/p/shop');
  const other = mk({}, '/p/admin');
  const out = Pins.coalesce(fx);
  const pushes = out.filter((e) => e.kind === 'agents');
  assert.deepEqual(pushes.map((e) => e.event), ['pin.batch', 'pin.created', 'pin.created']);
  assert.deepEqual(pushes[0].data.pins.map((p) => p.id), [a, b, c], 'one push lists all three, in order');
  assert.equal(pushes[0].project, '/p/shop');
  assert.equal(pushes[1].data.pin.id, lone);
  assert.equal(pushes[2].data.pin.id, other);
  assert.deepEqual(out.filter((e) => e.kind === 'wake').map((e) => e.project), ['/p/shop', '/p/admin'], 'one wake per project');
  assert.equal(out.filter((e) => e.kind === 'pages').length, 5, 'every pin still reaches the page on its own');
  assert.deepEqual(Pins.coalesce([]), []);
});

test('batch: the same batch id in two projects is two pushes; a batch of one is a plain created', () => {
  const pin = (id, project, batch) => ({ id, project, batch });
  const fx = [
    { kind: 'agents', project: '/a', event: 'pin.created', data: { pin: pin('p_1', '/a', { id: 'b_xxxx1', size: 2, index: 1 }) } },
    { kind: 'agents', project: null, event: 'pin.created', data: { pin: pin('p_2', null, { id: 'b_xxxx1', size: 2, index: 2 }) } },
  ];
  const out = Pins.coalesce(fx);
  assert.deepEqual(out.map((e) => e.event), ['pin.created', 'pin.created']);
  assert.equal(out[0].data.pin.id, 'p_1');
});

// ------------------------------------------------ replies wake the agent

test('wake: a human reply on a claimed thread reaches a session that already knows the pin', () => {
  let s = Pins.initialState();
  const c = create(s, { project: '/p/shop', fields: { comment: 'i want a different icon' } }); s = c.state;
  let mark = Pins.wakeMark(s); // the session starts waiting with the pin already known
  assert.equal(Pins.hasItems(Pins.wakeItems(s, mark, '/p/shop', T0)), false, 'nothing new yet');
  // agent claims and asks a question in the thread: that is the agent talking, no wake
  s = run(s, { type: 'claim', id: c.id, agent: 'claude-code@shop' }).state;
  s = run(s, { type: 'reply', id: c.id, agent: 'claude-code@shop', message: 'Which lucide icon do you want?' }).state;
  assert.equal(Pins.hasItems(Pins.wakeItems(s, mark, '/p/shop', T0)), false);
  assert.deepEqual(Pins.list(s, { status: 'awaiting', scope: 'project', project: '/p/shop' }, T0), [], 'the human has not answered yet');
  // the human answers
  const rep = run(s, { type: 'reply', id: c.id, from: 'human', agent: 'You', message: 'any' });
  s = rep.state;
  assert.ok(Pins.effects(rep.events[0], s, T0).some((e) => e.kind === 'wake' && e.project === '/p/shop'), 'the reply asks the daemon to wake hooks of the pin\'s project');
  const items = Pins.wakeItems(s, mark, '/p/shop', T0);
  assert.equal(items.pins.length, 0, 'not a new comment');
  assert.equal(items.replies.length, 1);
  assert.deepEqual([items.replies[0].pin.id, items.replies[0].messages, items.replies[0].asked], [c.id, ['any'], 'Which lucide icon do you want?']);
  assert.deepEqual(Pins.list(s, { status: 'awaiting', scope: 'project', project: '/p/shop' }, T0).map((p) => p.id), [c.id]);
  // delivered once: the next wait is quiet; another project never hears it
  mark = Pins.markDelivered(mark, s, items);
  assert.equal(Pins.hasItems(Pins.wakeItems(s, mark, '/p/shop', T0)), false, 'delivered once');
  assert.equal(Pins.hasItems(Pins.wakeItems(s, Pins.wakeMark(Pins.initialState()), '/p/admin', T0)), false);
  assert.equal(Pins.hasItems(Pins.wakeItems(s, { ...mark, replies: { [c.id]: 1 } }, '/p/admin', T0)), false, 'other projects do not');
  // a second answer wakes again; the agent answering clears "awaiting"
  const again = run(s, { type: 'reply', id: c.id, from: 'human', agent: 'You', message: 'or the star' }).state;
  assert.deepEqual(Pins.wakeItems(again, mark, '/p/shop', T0).replies[0].messages, ['or the star']);
  const answered = run(again, { type: 'reply', id: c.id, agent: 'claude-code@shop', message: 'Using Star.' }).state;
  assert.deepEqual(Pins.list(answered, { status: 'awaiting', scope: 'project', project: '/p/shop' }, T0), []);
  // reopening a resolved comment is news too
  let r = run(answered, { type: 'resolve', id: c.id, agent: 'claude-code@shop', note: 'done' }).state;
  const mark2 = Pins.markDelivered(mark, r, Pins.wakeItems(r, mark, '/p/shop', T0));
  r = run(r, { type: 'reopen', id: c.id, by: 'You' }).state;
  assert.deepEqual(Pins.wakeItems(r, mark2, '/p/shop', T0).replies[0].messages, ['reopened the comment']);
});

test('wake: a comment created after the session started is one item, never also a reply', () => {
  let s = Pins.initialState();
  const mark = Pins.wakeMark(s);
  const c = create(s, { project: '/p/shop' }); s = c.state;
  const items = Pins.wakeItems(s, mark, '/p/shop', T0);
  assert.deepEqual([items.pins.length, items.replies.length], [1, 0]);
  const m2 = Pins.markDelivered(mark, s, items);
  assert.equal(Pins.hasItems(Pins.wakeItems(s, m2, '/p/shop', T0)), false);
  const r = run(s, { type: 'reply', id: c.id, from: 'human', agent: 'You', message: 'also this' }).state;
  assert.equal(Pins.wakeItems(r, m2, '/p/shop', T0).replies.length, 1, 'a later reply on it does wake');
});

test('parseDurationMs + prune + compactEvents + wakeItems across pruning', () => {
  assert.equal(Pins.parseDurationMs('7d'), 7 * 86_400_000);
  assert.equal(Pins.parseDurationMs('24h'), 24 * 3_600_000);
  assert.equal(Pins.parseDurationMs('30m'), 30 * 60_000);
  assert.equal(Pins.parseDurationMs('10s'), 10_000);
  assert.equal(Pins.parseDurationMs('2w'), 14 * 86_400_000);
  assert.equal(Pins.parseDurationMs('14'), 14 * 86_400_000);
  assert.equal(Pins.parseDurationMs('bogus'), null);

  let s = Pins.initialState();
  const old = create(s, { project: '/p/a', origin: 'http://localhost:3000', fields: { comment: 'old done' } }, T0); s = old.state;
  s = run(s, { type: 'resolve', id: old.id, agent: 'x', note: 'fixed' }, T0 + 1000).state;
  const fresh = create(s, { project: '/p/a', origin: 'http://localhost:3000', fields: { comment: 'recent done' } }, T0 + 10 * 86_400_000); s = fresh.state;
  s = run(s, { type: 'resolve', id: fresh.id, agent: 'x', note: 'fixed' }, T0 + 10 * 86_400_000 + 1000).state;
  const open = create(s, { project: '/p/a', origin: 'http://localhost:3000', fields: { comment: 'still open' } }, T0); s = open.state;
  const other = create(s, { project: '/p/b', origin: 'http://localhost:4000', fields: { comment: 'other done' } }, T0); s = other.state;
  s = run(s, { type: 'resolve', id: other.id, agent: 'x' }, T0 + 1000).state;

  const mark = Pins.wakeMark(s);
  const nowLater = T0 + 15 * 86_400_000;

  // Prune resolved older than 7d: removes old and other, keeps recent resolved and old open.
  const p1 = run(s, { type: 'prune', olderThanMs: 7 * 86_400_000 }, nowLater);
  assert.deepEqual(p1.removed, [old.id, other.id]);
  const fx = Pins.effects(p1.events[0], p1.state, nowLater);
  assert.deepEqual(fx.filter((e) => e.kind === 'pages').map((e) => [e.origin, e.msg]), [
    ['http://localhost:3000', { type: 'pruned', ids: [old.id] }],
    ['http://localhost:4000', { type: 'pruned', ids: [other.id] }],
  ]);
  assert.deepEqual(fx.filter((e) => e.kind === 'mirror').map((e) => [e.root, e.removed]), [
    ['/p/a', [old.id]],
    ['/p/b', [other.id]],
  ]);
  s = p1.state;
  assert.deepEqual(s.order, [fresh.id, open.id]);

  // Compacted snapshot replays to the exact same state (including rev).
  assert.deepEqual(Pins.replay(Pins.compactEvents(s)), s);

  // Even after pruning shrank state.order, a newly created pin still wakes the earlier wakeMark!
  const after = create(s, { project: '/p/a', origin: 'http://localhost:3000', fields: { comment: 'new after prune' } }, nowLater);
  const items = Pins.wakeItems(after.state, mark, '/p/a', nowLater);
  assert.deepEqual(items.pins.map((p) => p.id), [after.id]);
});

test('target_agent: scopes list, claim, reply, resolve, effects, coalesce, and wakeItems to one agent', () => {
  let s = Pins.initialState();
  const mark = Pins.wakeMark(s);
  const openAll = create(s, { project: '/p/a', origin: 'http://localhost:3000', fields: { comment: 'anyone' } }); s = openAll.state;
  const forTwo = create(s, { project: '/p/a', origin: 'http://localhost:3000', fields: { comment: 'only #2', target_agent: 'antigravity@a#2' } }); s = forTwo.state;

  assert.equal(Pins.publicPin(Pins.get(s, forTwo.id, T0)).target_agent, 'antigravity@a#2');
  assert.deepEqual(Pins.list(s, { status: 'pending', scope: 'project', project: '/p/a', agent: 'antigravity@a' }, T0).map((p) => p.id), [openAll.id]);
  assert.deepEqual(Pins.list(s, { status: 'pending', scope: 'project', project: '/p/a', agent: 'antigravity@a#2' }, T0).map((p) => p.id), [openAll.id, forTwo.id]);

  // Explicit claim / reply / resolve by another agent are refused; target agent succeeds.
  assert.match(Pins.decide(s, { type: 'claim', id: forTwo.id, agent: 'antigravity@a' }, { now: T0 }).error, /addressed to antigravity@a#2/);
  assert.match(Pins.decide(s, { type: 'reply', id: forTwo.id, agent: 'antigravity@a', message: 'hi' }, { now: T0 }).error, /addressed to antigravity@a#2/);
  assert.match(Pins.decide(s, { type: 'resolve', id: forTwo.id, agent: 'antigravity@a', note: 'done' }, { now: T0 }).error, /addressed to antigravity@a#2/);
  // Unaddressed claim for #1 picks openAll (skipping forTwo).
  assert.equal(Pins.decide(s, { type: 'claim', project: '/p/a', agent: 'antigravity@a' }, { now: T0 }).id, openAll.id);
  const claimedTwo = run(s, { type: 'claim', id: forTwo.id, agent: 'antigravity@a#2' });
  assert.equal(claimedTwo.id, forTwo.id);

  // Effects carry targetAgent and coalesce keeps distinct targets separate.
  const fxTwo = Pins.effects(forTwo.events[0], s, T0);
  assert.equal(fxTwo.find((e) => e.kind === 'agents').targetAgent, 'antigravity@a#2');
  assert.equal(fxTwo.find((e) => e.kind === 'wake').targetAgent, 'antigravity@a#2');
  const b1 = create(s, { project: '/p/a', origin: 'http://localhost:3000', fields: { comment: 'b1', batch: { id: 'b_same1', size: 2, index: 1 }, target_agent: 'antigravity@a#2' } });
  const b2 = create(b1.state, { project: '/p/a', origin: 'http://localhost:3000', fields: { comment: 'b2', batch: { id: 'b_same1', size: 2, index: 2 }, target_agent: 'antigravity@a#2' } });
  const coalesced = Pins.coalesce([...Pins.effects(b1.events[0], b2.state, T0), ...Pins.effects(b2.events[0], b2.state, T0)]);
  const agentFx = coalesced.filter((e) => e.kind === 'agents');
  assert.equal(agentFx.length, 1);
  assert.equal(agentFx[0].event, 'pin.batch');
  assert.equal(agentFx[0].targetAgent, 'antigravity@a#2');

  // wakeItems filters targeted pins per waiter.
  assert.deepEqual(Pins.wakeItems(s, mark, '/p/a', T0, { agent: 'antigravity@a' }).pins.map((p) => p.id), [openAll.id]);
  assert.deepEqual(Pins.wakeItems(s, mark, '/p/a', T0, { agent: 'antigravity@a#2' }).pins.map((p) => p.id), [openAll.id, forTwo.id]);
  assert.deepEqual(Pins.wakeItems(s, mark, '/p/a', T0).pins.map((p) => p.id), [openAll.id], 'anonymous hook does not wake for single-agent targeted pins');
});
