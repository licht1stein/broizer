// Server-side secret scrubbing. The browser client scrubs too (see
// client/telltale.js), but the collector never trusts that it did: every
// string that reaches disk goes through scrubValue() first.

export const REDACTED = '[REDACTED]';

// Query/form parameter names whose values are always redacted.
const SECRET_PARAM =
  /^(?:access[_-]?token|id[_-]?token|refresh[_-]?token|token|auth|authorization|api[_-]?key|apikey|key|secret|client[_-]?secret|password|passwd|pwd|session|sessionid|session[_-]?id|sid|signature|sig|x-amz-signature|x-amz-credential|x-amz-security-token|code|state|jwt|bearer|cookie|csrf|xsrf|otp)$/i;

const PATTERNS = [
  // Authorization headers / bearer tokens in free text.
  [/\b(authorization|proxy-authorization)\s*[:=]\s*("?)(?:bearer|basic|token|digest)?\s*[^\s",;]+\2/gi, '$1: ' + REDACTED],
  [/\bbearer\s+[A-Za-z0-9\-._~+/]{8,}=*/gi, 'Bearer ' + REDACTED],
  // Cookie / Set-Cookie headers.
  [/\b(set-cookie|cookie)\s*:\s*[^\n]+/gi, '$1: ' + REDACTED],
  // JWTs.
  [/\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, REDACTED],
  // Well-known key shapes.
  [/\b(?:sk|pk|rk)-(?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, REDACTED],
  // key=value / "key": "value" pairs with secret-looking keys.
  [/(["']?\b(?:password|passwd|pwd|secret|client_secret|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token)\b["']?\s*[:=]\s*)(["']?)[^\s"'&,;}]+\2/gi, '$1$2' + REDACTED + '$2'],
  // user:password@ in URLs.
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1' + REDACTED + '@'],
];

function scrubQuery(qs) {
  return qs
    .split('&')
    .map((pair) => {
      const i = pair.indexOf('=');
      if (i < 0) return pair;
      let name = pair.slice(0, i);
      try { name = decodeURIComponent(name.replace(/\+/g, ' ')); } catch {}
      return SECRET_PARAM.test(name) ? pair.slice(0, i + 1) + REDACTED : pair;
    })
    .join('&');
}

// Redact secret query parameters and fragment tokens in every URL-ish
// substring (absolute URLs and relative paths with a query string).
function scrubUrls(s) {
  return s.replace(/((?:[a-z][a-z0-9+.-]*:\/\/|\/)[^\s"'<>?#]*)(\?[^\s"'<>#]*)?(#[^\s"'<>]*)?/gi, (m, base, q, frag) => {
    let out = base;
    if (q) out += '?' + scrubQuery(q.slice(1));
    if (frag) out += frag.includes('=') ? '#' + scrubQuery(frag.slice(1)) : frag;
    return out;
  });
}

export function scrubString(s) {
  if (typeof s !== 'string' || s.length === 0) return s;
  let out = scrubUrls(s);
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

export function scrubUrl(u) {
  return scrubString(u);
}

const SECRET_KEY = /^(?:authorization|cookie|set-cookie|password|passwd|secret|token|access_token|refresh_token|id_token|api_key|apikey|x-api-key|client_secret)$/i;

// Deep-scrub any JSON value, truncating long strings and huge collections.
export function scrubValue(v, opts = {}, depth = 0) {
  const maxString = opts.maxString ?? 8000;
  const maxItems = opts.maxItems ?? 200;
  if (depth > 8) return '[depth]';
  if (typeof v === 'string') {
    const s = scrubString(v);
    return s.length > maxString ? s.slice(0, maxString) + `…[+${s.length - maxString} chars]` : s;
  }
  if (Array.isArray(v)) {
    const arr = v.slice(0, maxItems).map((x) => scrubValue(x, opts, depth + 1));
    if (v.length > maxItems) arr.push(`[+${v.length - maxItems} items]`);
    return arr;
  }
  if (v && typeof v === 'object') {
    const out = {};
    let n = 0;
    for (const k of Object.keys(v)) {
      if (n++ >= maxItems) { out['…'] = `[+${Object.keys(v).length - maxItems} keys]`; break; }
      out[k] = SECRET_KEY.test(k) && v[k] != null && v[k] !== '' ? REDACTED : scrubValue(v[k], opts, depth + 1);
    }
    return out;
  }
  return v;
}
