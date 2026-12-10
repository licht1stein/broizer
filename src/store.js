// Imperative shell around the pure pin core: an append-only event log on disk,
// replayed through the reducer at start, plus the page telemetry window and
// the per-project .feedback/ mirror.
//
//   <stateDir>/data/pins.log.jsonl   pin events (created/claimed/replied/...)
//   <stateDir>/data/events.jsonl     console / error / network / nav (rotated at 10 MB)
//   <project>/.feedback/             mirror for agents without MCP and humans
import nodeFs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as Pins from './core/pins.js';
import * as T from './core/telemetry.js';
import { mirrorFiles } from './core/mirror.js';

export const newId = (prefix) => prefix + '_' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const ROTATE_AT = 10 * 1024 * 1024;

const readLines = (fs, file) => {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return []; }
};
const parse = (l) => { try { return JSON.parse(l); } catch { return null; } };

export function openStore(dir, { now = Date.now, id = newId, mirror = true, fs = nodeFs } = {}) {
  dir = path.resolve(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logFile = path.join(dir, 'pins.log.jsonl');
  const eventsFile = path.join(dir, 'events.jsonl');
  const append = (file, items) => items.length && fs.appendFileSync(file, items.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });

  let state = Pins.replay(readLines(fs, logFile).map(parse).filter(Boolean));
  // One-time import of 0.2 stores (one JSON file per pin).
  const legacy = path.join(dir, 'pins');
  if (!state.order.length && fs.existsSync(legacy)) {
    const imported = fs.readdirSync(legacy).filter((f) => f.endsWith('.json')).map((f) => parse(fs.readFileSync(path.join(legacy, f), 'utf8'))).filter((p) => p && p.id)
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
      .map((pin) => ({ type: 'created', at: pin.created_at, pin }));
    append(logFile, imported);
    state = Pins.replay(imported);
  }
  let window = readLines(fs, eventsFile).slice(-T.MAX_WINDOW).map(parse).filter(Boolean);

  const iso = () => new Date(now()).toISOString();

  function writeMirror(root, changedIds, removedIds = []) {
    if (!mirror || !root) return;
    try {
      const fb = path.join(root, '.feedback');
      const fresh = !fs.existsSync(path.join(fb, 'pins'));
      if (fresh && !changedIds.length && removedIds.length) return;
      fs.mkdirSync(path.join(fb, 'pins'), { recursive: true });
      for (const rid of removedIds) {
        try { fs.unlinkSync(path.join(fb, 'pins', `${rid}.json`)); } catch {}
      }
      const changed = changedIds.map((x) => Pins.get(state, x, now())).filter(Boolean);
      const open = Pins.list(state, { status: 'open', scope: 'project', project: root, limit: 1000 }, now());
      for (const f of mirrorFiles({ changed, open, at: iso(), fresh })) {
        const file = path.join(fb, f.rel);
        const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
        fs.writeFileSync(tmp, f.content);
        fs.renameSync(tmp, file);
      }
    } catch {}
  }

  function compact() {
    const lines = Pins.compactEvents(state).map((e) => JSON.stringify(e)).join('\n');
    const tmp = `${logFile}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, lines ? lines + '\n' : '', { mode: 0o600 });
    fs.renameSync(tmp, logFile);
  }

  // Run a pin command: decide, persist, fold, execute the mirror effect, and
  // hand the remaining effects (pushes) back to the caller.
  function dispatch(command) {
    const t = now();
    const d = Pins.decide(state, command, { now: t, newId: id });
    if (d.error) return { ok: false, error: d.error, pin: command.id ? Pins.get(state, command.id, t) : null, effects: [] };
    if (!d.events.length) return { ok: true, pin: null, removed: d.removed || [], events: [], effects: [] };
    const pruned = d.events.some((e) => e.type === 'pruned');
    state = d.events.reduce(Pins.apply, state);
    if (pruned) compact();
    else append(logFile, d.events);
    const effects = d.events.flatMap((e) => Pins.effects(e, state, t));
    for (const e of effects) {
      if (e.kind !== 'mirror') continue;
      if (e.removed) writeMirror(e.root, [], e.removed);
      else writeMirror(e.root, d.id ? [d.id] : d.events.map((ev) => ev.id).filter(Boolean));
    }
    return { ok: true, pin: d.id ? Pins.get(state, d.id, t) : null, removed: d.removed || [], events: d.events, effects: effects.filter((e) => e.kind !== 'mirror') };
  }

  function rotate() {
    try { if (fs.statSync(eventsFile).size > ROTATE_AT) fs.renameSync(eventsFile, eventsFile.replace(/\.jsonl$/, '.1.jsonl')); } catch {}
  }

  return {
    dir,
    get state() { return state; },
    get: (pid) => Pins.get(state, pid, now()),
    list: (q) => Pins.list(state, q, now()),
    dispatch,
    // A batch from a page: telemetry is appended, pins go through the reducer.
    ingest(batch, { origin, project, pageKey }) {
      const at = iso();
      const b = T.normalizeBatch(batch, { origin, project, at, newId: id });
      if (b.events.length) {
        append(eventsFile, b.events);
        rotate();
        window = T.appendWindow(window, b.events);
        if (project && mirror) try { fs.mkdirSync(path.join(project, '.feedback'), { recursive: true }); append(path.join(project, '.feedback', 'events.jsonl'), b.events); } catch {}
      }
      const created = b.pins.map((fields) => dispatch({ type: 'create', fields, origin, project, pageKey: pageKey(fields.url) }));
      return {
        accepted: b.events.length + created.length,
        rejected: b.rejected,
        pins: created.map((r) => r.pin),
        events: b.events,
        effects: Pins.coalesce(created.flatMap((r) => r.effects)),
      };
    },
    recent: (q) => T.query(window, q),
    item(pid, { context = 25 } = {}) {
      const pin = Pins.get(state, pid, now());
      return pin ? { pin, context: T.contextFor(window, pin, context) } : null;
    },
  };
}
