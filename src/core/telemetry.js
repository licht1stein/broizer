// Page telemetry (console, errors, network, navigation): pure normalization
// and queries over an in-memory window. The shell appends to events.jsonl.
import { scrubValue } from './scrub.js';

export const EVENT_TYPES = new Set(['pin', 'console', 'error', 'network', 'nav']);
export const LOG_KINDS = ['console', 'error', 'network'];
export const MAX_WINDOW = 5000;

const clampInt = (v, lo, hi, d) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};

// Split a batch from a page into pin payloads and telemetry events, scrubbed.
// -> { pins: [fields], events: [event], rejected }
export function normalizeBatch(raw, { origin, project, at, newId }) {
  const list = Array.isArray(raw) ? raw.slice(0, 500) : [];
  const out = { pins: [], events: [], rejected: 0 };
  for (const r of list) {
    if (!r || typeof r !== 'object' || !EVENT_TYPES.has(r.type)) { out.rejected++; continue; }
    const ev = scrubValue(r);
    delete ev.token;
    delete ev.k;
    if (r.type === 'pin') { out.pins.push(ev); continue; }
    out.events.push({ ...ev, id: newId('e'), received_at: at, origin: origin || ev.origin || null, project: project || null });
  }
  return out;
}

export const appendWindow = (window, events, max = MAX_WINDOW) => {
  const next = window.concat(events);
  return next.length > max ? next.slice(next.length - max) : next;
};

export function query(events, { kinds, level, since, origin, origins, tab, project, limit = 50 } = {}) {
  const ks = new Set(kinds && kinds.length ? kinds : LOG_KINDS);
  return events
    .filter((e) => ks.has(e.type)
      && (!since || e.received_at > since)
      && (!origin || e.origin === origin)
      && (!origins || origins.includes(e.origin))
      && (!tab || e.tab === tab)
      && (project === undefined || e.project === project)
      && (!level || e.type !== 'console' || e.level === level))
    .slice(-clampInt(limit, 1, 1000, 50));
}

// The same-tab logs that preceded a pin.
export const contextFor = (events, pin, n = 25) =>
  pin && pin.tab
    ? events.filter((e) => e.tab === pin.tab && LOG_KINDS.includes(e.type) && e.received_at <= pin.created_at).slice(-clampInt(n, 0, 200, 25))
    : [];

// Errors worth pushing to agents right away.
export const isAlarming = (e) => e.type === 'error' || (e.type === 'network' && e.status >= 500);
