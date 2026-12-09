// Browser providers: how a session gets its browser. A table, next to the
// session code (src/browser/session.js), not a layer above it.
//
//   provider({ headless, env, options, chromium }) -> { browser, owned, liveView?, note?, release? }
//
// browser   a Playwright Browser; the session makes its own context in it
// owned     true: broizer started it and closing the session ends it
//           (and a crashed one is started again). false: someone else's
//           browser; closing only closes what broizer opened in it, and a dead
//           one is not brought back.
// liveView  a URL where a human can watch (Kernel); shown by `broizer status`, never to agents
// note      one line for the first result of the session
// release   extra teardown after the browser is closed (delete a cloud browser)
//
// options are the project's (core/config.js browserConfig). Which provider a
// session uses, and the loopback rule, are decided in core/config.js
// selectProvider; each provider re-checks the URL it connects to anyway.
import fs from 'node:fs';
import { chromeArgs, attachUrlProblem, isLoopbackUrl } from '../core/config.js';

const CHROME_PATHS = [
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium',
];

export function findChrome(env = process.env, exists = fs.existsSync) {
  if (env.BROIZER_CHROME) return env.BROIZER_CHROME;
  return CHROME_PATHS.find((p) => exists(p)) || null;
}

const firstLine = (e) => String(e?.message || e).split('\n')[0].replace(/^\w+\.\w+: /, '');

// Launch Chrome/Chromium on this machine (the default; what broizer always did).
async function local({ headless, env, chromium }) {
  const browser = await chromium.launch({
    headless,
    executablePath: findChrome(env) || undefined,
    args: [
      // Wire's lesson: since Chrome 138 a public page talking to a loopback
      // address waits on a Local Network Access prompt nobody answers in an
      // automation profile. Our in-page UI talks to the daemon on 127.0.0.1.
      '--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights',
      ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
      ...chromeArgs(env),
    ],
  });
  return { browser, owned: true };
}

// A browser someone else started with --remote-debugging-port, on loopback
// (or tunnelled to it). Never launched, never killed.
async function attach({ options, chromium }) {
  const bad = attachUrlProblem(options.url);
  if (bad) throw new Error(bad);
  let browser;
  try {
    browser = await chromium.connectOverCDP(options.url, { timeout: 15000 });
  } catch (e) {
    throw new Error(`could not attach to the browser at ${options.url}: ${firstLine(e)}. Is a Chrome/Chromium running there with --remote-debugging-port (and, for a browser on another machine, is the tunnel up)?`);
  }
  return { browser, owned: false };
}

// Kernel (kernel.sh): a browser in Kernel's cloud. API as documented on
// 2026-12-09 (base https://api.onkernel.com, bearer API key):
//   POST /browsers { headless, timeout_seconds } -> 200 { session_id, cdp_ws_url,
//     browser_live_view_url (non-headless only), ... }
//     https://www.kernel.sh/docs/api-reference/browsers/create-a-browser-session
//   DELETE /browsers/{id_or_name} -> 204
//     https://www.kernel.sh/docs/api-reference/browsers/delete-a-browser-session-by-id-or-name
//   timeout_seconds: inactivity before Kernel ends the browser (CDP and live
//   view connections count as activity); default 60, min 10, max 259200.
// cdp_ws_url and browser_live_view_url carry a JWT: the CDP one never leaves
// this function (not logged, not in errors); the live view goes to `broizer status`
// for the human, as the design asks.
// BROIZER_KERNEL_API overrides the base URL (tests). It is read from the
// daemon's environment only, never from .broizer.json, which could otherwise
// send the key anywhere.
export const KERNEL_API = 'https://api.onkernel.com';
async function kernel({ env, options, chromium }) {
  const keyEnv = options.apiKeyEnv || 'KERNEL_API_KEY';
  const key = env[keyEnv];
  if (!key) throw new Error(`the kernel provider needs a Kernel API key in ${keyEnv} in the broizer daemon's environment (restart the daemon with it set).`);
  const api = String(env.BROIZER_KERNEL_API || KERNEL_API).replace(/\/+$/, '');
  const auth = { authorization: `Bearer ${key}` };
  const call = (method, p, body) => fetch(api + p, { method, headers: body ? { ...auth, 'content-type': 'application/json' } : auth, body: body && JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  const why = async (r) => `HTTP ${r.status}${await r.text().then((t) => ': ' + t.replace(/\s+/g, ' ').slice(0, 200)).catch(() => '')}`;

  let r;
  try {
    r = await call('POST', '/browsers', { headless: options.headless ?? false, ...(options.timeoutSeconds ? { timeout_seconds: options.timeoutSeconds } : {}) });
  } catch (e) { throw new Error(`could not reach the Kernel API: ${firstLine(e)}`); }
  if (!r.ok) throw new Error(`Kernel did not create a browser (${await why(r)})`);
  const made = await r.json().catch(() => ({}));
  const id = made.session_id;
  const release = async () => {
    if (!id) return;
    const d = await call('DELETE', `/browsers/${encodeURIComponent(id)}`);
    if (!d.ok && d.status !== 404) throw new Error(`Kernel did not delete browser ${id} (${await why(d)})`);
  };
  // Only Kernel's own authenticated wss:// URL (or loopback) may be dialled.
  const cdp = made.cdp_ws_url;
  let okUrl = false;
  try { okUrl = new URL(cdp).protocol === 'wss:' || isLoopbackUrl(cdp); } catch {}
  if (!id || !okUrl) {
    await release().catch(() => {});
    throw new Error('the Kernel API answered without a session_id or a wss:// cdp_ws_url');
  }
  let browser;
  try {
    browser = await chromium.connectOverCDP(cdp, { timeout: 30000 });
  } catch (e) {
    await release().catch(() => {});
    throw new Error(`could not connect to Kernel browser ${id}: ${firstLine(e).split(cdp).join('<cdp url>')}`);
  }
  const liveView = made.browser_live_view_url || null;
  return {
    browser, owned: true, liveView, release, id,
    note: `browser: Kernel ${id}${liveView ? ' (live view: the human gets the link from `broizer status`)' : ''}. The page overlay runs in Kernel's cloud, where this daemon's 127.0.0.1 is out of reach, so comments and the Stop strip are not available on these pages; driving works as usual.`,
  };
}

export const PROVIDERS = { local, attach, kernel };
