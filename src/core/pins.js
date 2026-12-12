// Pin (comment thread) state, event-sourced and pure.
//
//   decide(state, command, { now, newId }) -> { events, error?, id? }
//   apply(state, event)                    -> state
//   effects(event, stateAfter, now)        -> effects as data (see below)
//
// Events are the only thing persisted (append-only log); the state is a fold
// of apply() over them. Time and ids come in through decide()'s context, so
// replaying the log is deterministic.

export const LEASE_DEFAULT = 600;
export const RETENTION_DEFAULT_DAYS = 14;
const MAX_TEXT = 4000;
const MAX_THREAD = 200;
const ID_RE = /^p_[a-z0-9]{6,40}$/;

// Parse a human duration like "7d", "24h", "30m", "60s" (or plain days) -> ms.
export function parseDurationMs(input) {
  if (input === null || input === undefined || input === '') return null;
  if (typeof input === 'number') return Number.isFinite(input) && input >= 0 ? input : null;
  const s = String(input).trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|m|min|mins|h|hr|hrs|d|day|days|w|wk|wks)?$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 0) return null;
  const unit = m[2] || 'd';
  const mult = unit === 'ms' ? 1
    : unit.startsWith('s') ? 1000
    : unit.startsWith('m') ? 60_000
    : unit.startsWith('h') ? 3_600_000
    : unit.startsWith('w') ? 7 * 86_400_000
    : 86_400_000;
  return Math.round(n * mult);
}

export const initialState = () => ({ pins: {}, order: [] });

const clampInt = (v, lo, hi, d) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
const iso = (ms) => new Date(ms).toISOString();
const text = (s) => String(s ?? '').slice(0, MAX_TEXT);

// Comments sent together from one page action carry { id, size, index }.
// Pages are untrusted, so only a well-formed one with 2+ comments survives.
export const BATCH_ID_RE = /^b_[a-z0-9]{4,40}$/;
export function cleanBatch(b) {
  if (!b || typeof b !== 'object' || !BATCH_ID_RE.test(b.id)) return null;
  const size = clampInt(b.size, 1, 50, 1);
  return size > 1 ? { id: b.id, size, index: clampInt(b.index, 1, size, 1) } : null;
}

// ------------------------------------------------------------------ reads

// What a page may see of a pin: no local paths, no other projects' data.
export const publicPin = (p) => p && {
  id: p.id, number: p.number, status: p.status, comment: p.comment, url: p.url, page_key: p.page_key, selector: p.selector, tag: p.tag,
  anchor: p.anchor, region: p.region, text: p.text, batch: p.batch || null, target_agent: p.target_agent || null, created_at: p.created_at, claimed_by: p.claimed_by, resolved_by: p.resolved_by, thread: p.thread, session: p.session || null, rev: p.rev || 0,
};

// Effective status: a claim whose lease ran out is pending again.
export function view(pin, now) {
  if (!pin) return null;
  const expired = pin.status === 'claimed' && pin.lease_until && Date.parse(pin.lease_until) <= now;
  const status = expired ? 'pending' : pin.status;
  return { ...pin, status, claimed_by: status === 'claimed' ? pin.claimed_by : null, lease_until: status === 'claimed' ? pin.lease_until : null };
}

export const get = (state, id, now) => view(state.pins[id], now);

// Thread entries that mean "the human did something": a message or a reopen.
const humanEntry = (t) => t.from === 'human' || (t.from === 'system' && t.kind === 'reopened');
const spoken = (p) => (p.thread || []).filter((t) => t.from !== 'system');
export const activity = (p) => (p.thread || []).filter(humanEntry);
export function isAwaiting(p) {
  const said = spoken(p);
  const last = said[said.length - 1];
  return !!last && last.from === 'human' && said.some((t) => t.from === 'agent');
}

const STATUS = {
  pending: (p) => p.status === 'pending',
  claimed: (p) => p.status === 'claimed',
  resolved: (p) => p.status === 'resolved',
  open: (p) => p.status !== 'resolved',
  all: () => true,
  // a human answered (or reopened) and the agent has not spoken since
  awaiting: (p) => p.status !== 'resolved' && isAwaiting(p),
};
const SCOPE = {
  all: () => true,
  project: (p, project) => p.project === project,
  inbox: (p) => !p.project,
  mine: (p, project) => p.project === project || !p.project,
};

export function cleanTarget(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? text(s).slice(0, 120) : null;
}

const matchesRecipient = (p, agent, matchTarget) => {
  if (!p.target_agent) return true;
  if (agent) return p.target_agent === agent;
  if (matchTarget) return !!matchTarget(p.target_agent);
  return true;
};

export function list(state, { status = 'pending', scope = 'all', project = null, origin, pageKey, agent = null, matchTarget = null, limit = 100 } = {}, now) {
  const byStatus = STATUS[status] || STATUS.pending;
  const byScope = SCOPE[scope] || SCOPE.all;
  return state.order
    .map((id) => view(state.pins[id], now))
    .filter((p) => byStatus(p) && ((agent && p.target_agent === agent) || byScope(p, project)) && (!origin || p.origin === origin) && (!pageKey || p.page_key === pageKey) && matchesRecipient(p, agent, matchTarget))
    .slice(0, clampInt(limit, 1, 1000, 100));
}

export const nextNumber = (state, origin) =>
  1 + state.order.reduce((n, id) => (state.pins[id].origin === origin ? Math.max(n, state.pins[id].number) : n), 0);

// Oldest claimable pin for a project: its own first, then the inbox.
export const nextClaimable = (state, project, now, agent = null) =>
  list(state, { status: 'pending', scope: 'mine', project, agent, limit: 1000 }, now).sort((a, b) => !a.project - !b.project)[0] || null;

// -------------------------------------------------------------- commands

const fail = (error) => ({ events: [], error });
const one = (event, extra = {}) => ({ events: [event], ...extra });

const COMMANDS = {
  // fields: the scrubbed pin payload from the page; ctx: origin, project, pageKey
  create(state, c, { now, newId }) {
    const id = typeof c.fields.id === 'string' && ID_RE.test(c.fields.id) && !state.pins[c.fields.id] ? c.fields.id : newId('p');
    const at = iso(now);
    const { type: _t, id: _i, token: _k, ...fields } = c.fields;
    const pin = {
      ...fields,
      id,
      origin: c.origin || null,
      project: c.project || null,
      page_key: c.pageKey || null,
      comment: text(fields.comment),
      batch: cleanBatch(fields.batch),
      target_agent: cleanTarget(fields.target_agent),
      number: nextNumber(state, c.origin || null),
      status: 'pending',
      created_at: at,
      claimed_by: null,
      lease_until: null,
      resolved_by: null,
      resolved_at: null,
      thread: [{ at, from: 'human', author: 'You', message: text(fields.comment) }],
    };
    return one({ type: 'created', at, pin }, { id });
  },

  claim(state, c, { now }) {
    if (!c.agent) return fail('agent is required');
    const target = c.id ? get(state, c.id, now) : nextClaimable(state, c.project, now, c.agent);
    if (!target) return fail(c.id ? 'no such pin: ' + c.id : 'no pending comments');
    if (target.status === 'resolved') return fail('pin is already resolved');
    if (target.target_agent && target.target_agent !== c.agent) return fail(`pin is addressed to ${target.target_agent}`);
    if (target.status === 'claimed' && target.claimed_by !== c.agent) return fail(`pin is claimed by ${target.claimed_by} until ${target.lease_until}`);
    const lease = clampInt(c.leaseSeconds, 10, 86400, LEASE_DEFAULT);
    return one({ type: 'claimed', at: iso(now), id: target.id, agent: c.agent, until: iso(now + lease * 1000), renew: target.status === 'claimed', adopt: !target.project && c.project ? c.project : null }, { id: target.id });
  },

  release(state, c, { now }) {
    const p = get(state, c.id, now);
    if (!p) return fail('no such pin: ' + c.id);
    if (p.status !== 'claimed' || p.claimed_by !== c.agent) return fail('pin is not claimed by ' + c.agent);
    return one({ type: 'released', at: iso(now), id: p.id, agent: c.agent }, { id: p.id });
  },

  reply(state, c, { now }) {
    const p = get(state, c.id, now);
    if (!p) return fail('no such pin: ' + c.id);
    if (!c.message || !String(c.message).trim()) return fail('message is required');
    const from = c.from === 'human' ? 'human' : 'agent';
    if (from === 'agent' && p.target_agent && c.agent && p.target_agent !== c.agent) return fail(`pin is addressed to ${p.target_agent}`);
    return one({ type: 'replied', at: iso(now), id: p.id, from, author: c.agent || (from === 'human' ? 'You' : 'agent'), message: text(c.message) }, { id: p.id });
  },

  resolve(state, c, { now }) {
    const p = get(state, c.id, now);
    if (!p) return fail('no such pin: ' + c.id);
    if (!c.agent) return fail('agent is required');
    if (p.status === 'resolved') return fail('pin is already resolved');
    const by = c.by === 'human' ? 'human' : 'agent';
    if (by === 'agent' && p.target_agent && p.target_agent !== c.agent) return fail(`pin is addressed to ${p.target_agent}`);
    if (by === 'agent' && p.status === 'claimed' && p.claimed_by !== c.agent) return fail(`pin is claimed by ${p.claimed_by}; only that agent can resolve it until ${p.lease_until}`);
    return one({ type: 'resolved', at: iso(now), id: p.id, agent: c.agent, by, note: text(c.note) }, { id: p.id });
  },

  // A project just registered (an agent started there): comments left on its
  // origins before anyone knew the project sat in the inbox; move the open
  // ones over. c.origins are normalized origins from its .broizer.json.
  adopt(state, c, { now }) {
    if (!c.project) return fail('project is required');
    const origins = new Set(c.origins || []);
    const at = iso(now);
    const events = list(state, { status: 'open', scope: 'inbox', limit: 1000 }, now)
      .filter((p) => origins.has(p.origin))
      .map((p) => ({ type: 'adopted', at, id: p.id, project: c.project }));
    return { events };
  },

  reopen(state, c, { now }) {
    const p = get(state, c.id, now);
    if (!p) return fail('no such pin: ' + c.id);
    if (p.status !== 'resolved') return fail('pin is not resolved');
    return one({ type: 'reopened', at: iso(now), id: p.id, by: c.by || 'You' }, { id: p.id });
  },

  // Remove completed (or selected) comments from state and log.
  // Defaults to status: 'resolved' so open work is never deleted accidentally.
  prune(state, c, { now }) {
    const status = c.status || 'resolved';
    if (!STATUS[status]) return fail('unknown status: ' + status);
    const byStatus = STATUS[status];
    const byScope = SCOPE[c.scope || 'all'] || SCOPE.all;
    const onlyIds = Array.isArray(c.ids) && c.ids.length ? new Set(c.ids) : null;
    const cutoff = typeof c.olderThanMs === 'number' && Number.isFinite(c.olderThanMs) && c.olderThanMs > 0
      ? now - c.olderThanMs
      : null;
    const ids = [];
    const byOrigin = {};
    const byProject = {};
    for (const id of state.order) {
      const p = view(state.pins[id], now);
      if (!p) continue;
      if (onlyIds && !onlyIds.has(id)) continue;
      if (!byStatus(p)) continue;
      if (!byScope(p, c.project || null)) continue;
      if (c.origin && p.origin !== c.origin) continue;
      if (cutoff !== null) {
        const ts = Date.parse(p.resolved_at || p.created_at || '');
        if (!Number.isFinite(ts) || ts > cutoff) continue;
      }
      ids.push(id);
      if (p.origin) (byOrigin[p.origin] ||= []).push(id);
      if (p.project) (byProject[p.project] ||= []).push(id);
    }
    if (!ids.length) return { events: [], removed: [] };
    return one({ type: 'pruned', at: iso(now), ids, byOrigin, byProject }, { removed: ids });
  },
};

export const COMMAND_NAMES = Object.keys(COMMANDS);

export function decide(state, command, ctx) {
  const fn = COMMANDS[command.type];
  if (!fn) return fail('unknown command ' + command.type);
  return fn(state, command, ctx);
}

// ---------------------------------------------------------------- events

const say = (at, kind, author, message) => ({ at, from: 'system', kind, author, message });
const pushThread = (pin, ...entries) => [...(pin.thread || []), ...entries].slice(-MAX_THREAD);

const APPLY = {
  created: (pins, e) => ({ ...pins, [e.pin.id]: { ...e.pin, rev: e.pin.rev || 1 } }),
  claimed: (pins, e, p) => ({
    ...pins,
    [e.id]: {
      ...p,
      status: 'claimed', claimed_by: e.agent, claimed_at: e.at, lease_until: e.until,
      claim_count: (p.claim_count || 0) + (e.renew ? 0 : 1),
      project: p.project || e.adopt || null,
      thread: e.renew ? p.thread : pushThread(p, say(e.at, 'claimed', e.agent, `${e.agent} is on it`)),
    },
  }),
  released: (pins, e, p) => ({ ...pins, [e.id]: { ...p, status: 'pending', lease_until: null, thread: pushThread(p, say(e.at, 'released', e.agent, `${e.agent} let it go`)) } }),
  replied: (pins, e, p) => ({ ...pins, [e.id]: { ...p, thread: pushThread(p, { at: e.at, from: e.from, author: e.author, message: e.message }) } }),
  resolved: (pins, e, p) => ({
    ...pins,
    [e.id]: {
      ...p,
      status: 'resolved', lease_until: null, resolved_by: e.agent, resolved_at: e.at, resolution: e.note,
      thread: pushThread(p, ...(e.note ? [{ at: e.at, from: e.by, author: e.agent, message: e.note }] : []), say(e.at, 'resolved', e.agent, `Resolved by ${e.agent}`)),
    },
  }),
  adopted: (pins, e, p) => ({ ...pins, [e.id]: { ...p, project: p.project || e.project } }),
  reopened: (pins, e, p) => ({
    ...pins,
    [e.id]: { ...p, status: 'pending', resolved_by: null, resolved_at: null, claimed_by: null, lease_until: null, thread: pushThread(p, say(e.at, 'reopened', e.by, `Reopened by ${e.by}`)) },
  }),
};

export function apply(state, e) {
  if (e && e.type === 'pruned') {
    const drop = new Set(Array.isArray(e.ids) ? e.ids : []);
    if (!drop.size) return state;
    const pins = {};
    const order = [];
    for (const id of state.order) {
      if (drop.has(id)) continue;
      if (state.pins[id]) { pins[id] = state.pins[id]; order.push(id); }
    }
    return { pins, order };
  }
  const fn = APPLY[e && e.type];
  if (!fn) return state; // unknown/corrupt events are ignored on replay
  if (e.type === 'created') {
    if (state.pins[e.pin.id]) return state;
    return { pins: fn(state.pins, e), order: [...state.order, e.pin.id] };
  }
  const p = state.pins[e.id];
  if (!p) return state;
  // rev counts applied events, so pages can drop an out-of-order older copy
  // (a slow POST response arriving after a newer SSE update).
  const pins = fn(state.pins, e, p);
  return { ...state, pins: { ...pins, [e.id]: { ...pins[e.id], rev: (p.rev || 1) + 1 } } };
}

export const replay = (events, state = initialState()) => events.reduce(apply, state);

// Snapshot surviving pins as minimal `created` events so pins.log.jsonl can be
// compacted after pruning without losing any thread or revision history.
export const compactEvents = (state) => state.order
  .map((id) => state.pins[id])
  .filter(Boolean)
  .map((pin) => ({ type: 'created', at: pin.created_at, pin }));

// --------------------------------------------------------------- effects

// What should happen in the world after an event, as data. The daemon's shell
// executes these (socket pushes, SSE writes, file mirror, waking hooks).
//   { kind: 'agents', project, event, data }   push to agent connections of a project (null: all)
//   { kind: 'pages', origin, msg }             SSE to tabs of an origin
//   { kind: 'mirror', root }                   rewrite <root>/.feedback
//   { kind: 'wake', project }                  resolve hook waiters
// An adopted pin wakes its new project's hooks (it was only in the inbox).
export function effects(e, state, now) {
  if (e.type === 'pruned') {
    return [
      ...Object.entries(e.byOrigin || {}).map(([origin, ids]) => ({ kind: 'pages', origin, msg: { type: 'pruned', ids } })),
      ...Object.entries(e.byProject || {}).map(([root, removed]) => ({ kind: 'mirror', root, removed })),
    ];
  }
  const id = e.type === 'created' ? e.pin.id : e.id;
  const pin = get(state, id, now);
  if (!pin) return [];
  const verb = { created: 'created', claimed: 'claim', released: 'release', replied: 'reply', resolved: 'resolve', reopened: 'reopen', adopted: 'adopt' }[e.type];
  const byHuman = e.type === 'reopened' || (e.type === 'replied' && e.from === 'human') || (e.type === 'resolved' && e.by === 'human');
  const targetAgent = pin.target_agent || null;
  return [
    { kind: 'pages', origin: pin.origin, msg: { type: 'pin', pin: publicPin(pin), event: verb } },
    ...(e.type === 'created' ? [{ kind: 'agents', project: pin.project, targetAgent, event: 'pin.created', data: { pin } }, { kind: 'wake', project: pin.project, targetAgent }] : []),
    ...(e.type === 'adopted' || byHuman ? [{ kind: 'wake', project: pin.project, targetAgent }] : []),
    ...(byHuman ? [{ kind: 'agents', project: pin.project, targetAgent, event: 'pin.updated', data: { pin, event: verb } }] : []),
    ...(pin.project ? [{ kind: 'mirror', root: pin.project }] : []),
  ];
}

// Several pins created by one page action (same batch id, same project) reach
// the agent as ONE push, and one wake per project; a lone pin is unchanged.
//   { kind: 'agents', project, targetAgent, event: 'pin.batch', data: { batch, pins } }
export function coalesce(list) {
  const out = [];
  const batches = new Map();
  for (const e of list) {
    const pin = e.kind === 'agents' && e.event === 'pin.created' ? e.data.pin : null;
    if (pin && pin.batch) {
      const targetAgent = e.targetAgent || pin.target_agent || null;
      const key = `${e.project}\0${targetAgent || ''}\0${pin.batch.id}`;
      const hit = batches.get(key);
      if (hit) { hit.data.pins.push(pin); continue; }
      const g = { kind: 'agents', project: e.project, targetAgent, event: 'pin.batch', data: { batch: pin.batch.id, pins: [pin] } };
      batches.set(key, g);
      out.push(g);
      continue;
    }
    if (e.kind === 'wake' && out.some((o) => o.kind === 'wake' && o.project === e.project && (o.targetAgent || null) === (e.targetAgent || null))) continue;
    out.push(e);
  }
  return out.map((e) => (e.event === 'pin.batch' && e.data.pins.length === 1 ? { kind: 'agents', project: e.project, targetAgent: e.targetAgent || null, event: 'pin.created', data: { pin: e.data.pins[0] } } : e));
}

// ------------------------------------------------------------ wake hooks
// A Claude Code session waits (asyncRewake hook) for two kinds of news, each
// delivered once per session: new comments, and the human's replies or
// reopens on comments the session already knows (e.g. the answer to a question
// the agent asked in the thread). `mark` is that session's memory, plain data:
//   { since: pin count when it first waited, seen: [pin ids], replies: { id: activity count heard } }

export const wakeMark = (state) => ({ known: [...state.order], seen: [], replies: Object.fromEntries(state.order.map((id) => [id, activity(state.pins[id]).length])) });

const toMessage = (t) => (t.from === 'system' ? 'reopened the comment' : t.message);
const agentBefore = (p, t) => {
  const i = (p.thread || []).indexOf(t);
  return [...(p.thread || []).slice(0, i)].reverse().find((x) => x.from === 'agent') || null;
};

// -> { pins: [new comments], replies: [{ pin, messages, asked }] }
export function wakeItems(state, mark, project, now, opts = {}) {
  const agent = typeof opts === 'string' ? opts : (opts?.agent || null);
  const matchTarget = typeof opts === 'object' && opts?.matchTarget ? opts.matchTarget : (!agent ? () => false : null);
  const seen = new Set([...(mark.known || []), ...(mark.seen || [])]);
  const pins = list(state, { status: 'pending', scope: 'mine', project, agent, matchTarget, limit: 1000 }, now).filter((p) => !seen.has(p.id));
  const fresh = new Set(pins.map((p) => p.id));
  const replies = [];
  for (const id of state.order) {
    const pin = get(state, id, now);
    if (!pin || fresh.has(id) || pin.project !== project || mark.replies[id] === undefined) continue;
    if (!matchesRecipient(pin, agent, matchTarget)) continue;
    const news = activity(pin).slice(mark.replies[id]);
    if (!news.length) continue;
    replies.push({ pin, messages: news.map(toMessage), asked: (agentBefore(pin, news[0]) || {}).message || null });
  }
  return { pins, replies };
}

export const markDelivered = (mark, state, items) => ({
  ...mark,
  seen: [...mark.seen, ...items.pins.map((p) => p.id)],
  replies: { ...mark.replies, ...Object.fromEntries([...items.pins, ...items.replies.map((r) => r.pin)].map((p) => [p.id, activity(state.pins[p.id]).length])) },
});

export const hasItems = (items) => items.pins.length + items.replies.length > 0;
