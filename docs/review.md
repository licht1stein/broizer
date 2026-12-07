# broizer review (v0.2.0 at 1e6f09a → v0.3.0)

A critical read of the code as it stood before the refactor, as if someone
else had written it. Line numbers refer to commit `1e6f09a`. Each finding has
a severity (**H** high, **M** medium, **L** low) and its status after the
refactor in this branch (**fixed**, **mitigated**, **open**).

## Architecture boundaries and state ownership

| # | Sev | Where | Finding | Status |
|---|---|---|---|---|
| A1 | M | `src/store.js:63-108`, `:153-221` | `Store` mixes the domain rules (numbering, claims, leases, thread, resolve/reopen) with fs writes (`savePin`, mirror, events file) in the same methods. Rules can't be tested without a temp dir and a clock, and every transition rewrites a whole pin file. | fixed: pure `core/pins.js` (commands → events, `apply(state, event)`), store is a thin event log + replay |
| A2 | M | `src/store.js:44-53`, `:124-127` | State is "one JSON file per pin, rewritten on every change". No history, no audit trail of who claimed/resolved, and a crash mid-update can leave a pin and the mirror disagreeing. | fixed: append-only `pins.log.jsonl` replayed through the reducer on start |
| A3 | M | `src/daemon.js:54-337` | `startDaemon` is a 280-line closure that owns HTTP parsing, policy (origin/key checks), routing, push fan-out, SSE, live-tab RPC, hook waiters and the socket protocol. Policy decisions are inline `if`s inside I/O handlers. | fixed: policy in `core/policy.js` (pure); HTTP `ROUTES`, socket `METHODS` and an `EFFECTS` executor as tables in `daemon.js`; fan-out is computed by `core/pins.effects` as data |
| A4 | M | `src/routing.js:70-117` | `Router` does fs persistence, caching with the wall clock and `/proc` scanning together; the actual decision (origin → project) is a few pure lines buried inside. | fixed: `core/routing.js` pure `routeOrigin(projects, origin, cwd)`; `/proc` lookup + cache in `sys/ports.js` |
| A5 | L | `src/paths.js:10-24` | Path resolution reads `process.env`/`process.platform`/fs at call time from everywhere, so the same function answers differently in tests and in the shim. | fixed: `core/config.js` `resolvePaths({env, platform, home, uid, exists})` |
| A6 | L | `src/mcp.js:161-231` | Tool definitions, daemon calls and output shaping are interleaved imperative registrations. | fixed: `core/tools.js` declarative table, one generic registrar |
| A7 | L | `src/browser.js:157-222` | Browser actions are one big `switch` inside `act`, with arg validation, effects (cursor animation) and output formatting mixed in. | fixed: `core/actions.js` declares each action (target, mutates, stays, doc) and normalizes args; `browser/run.js` is a `RUN` table of Playwright calls; formatting in `core/snapshot.js` |

## Concurrency (leases, socket, multiple agents)

| # | Sev | Where | Finding | Status |
|---|---|---|---|---|
| C1 | **H** | `src/daemon.js:234`, `src/mcp.js:98` | Agent identity is the display name `<client>@<project>`. Two Claude Code sessions in the same project are both `claude-code@shop`, so a claim by one does not stop the other (same "agent"), and either can resolve the other's work. | fixed: the daemon gives every connection a unique agent id; duplicate names get `#2`, `#3` |
| C2 | **H** | `src/daemon.js:152`, `src/cli.js` hook wake | `hook.wait` only resolves for pins created *after* the wait starts. Comments left while Claude was busy (between Stop hooks) never wake it; they only show up on the next user prompt. | fixed: waits resolve immediately with open pins this session hasn't been woken for |
| C3 | M | `src/daemon.js:152` | A new pin wakes *every* waiting session of the project at once. Fine with leases, but each gets the full pin and starts on it. | mitigated: the wake text says "claim it first; if the claim fails someone else has it" |
| C4 | L | `src/store.js:165-190` | Lease expiry is evaluated lazily in `view()` (good) but `claim()` without id iterates in creation order across project + inbox and silently skips conflicts; the result doesn't say a claim was skipped. | fixed: pure `nextClaimable`, error lists who holds what |
| C5 | L | `src/rpc.js:55-63` | Requests on one connection run concurrently (each `await handler`), so responses can come back out of order. The client matches by id, so it is correct, but a slow `browser` call doesn't block `pins.list`: good, keep. | ok (documented) |

## Failure modes

| # | Sev | Where | Finding | Status |
|---|---|---|---|---|
| F1 | M | `src/mcp.js:107` | Daemon restart: the shim reconnects after 1 s, but pushes during the gap are lost and the agent isn't told about pins created meanwhile. | fixed: on reconnect the shim announces open pins it hasn't announced |
| F2 | M | `src/browser.js:71`, `:139-140` | Browser crash/closed window deletes the session; the next action fails with "session not open; start with goto", losing the URL. | fixed: any action re-opens the session at its last URL and says so |
| F3 | M | `src/browser.js:114` | Navigation mid-action: `ariaSnapshot` throws "Execution context was destroyed" and the agent gets `(snapshot failed: …)`. | fixed: settle + one retry after the navigation commits |
| F4 | M | `src/browser.js:148`, `:165` | A stale or wrong ref yields Playwright's 20-line timeout message after 15 s. | fixed: refs are checked first (fast fail) with "ref e12 is not in the current page" plus a fresh snapshot |
| F5 | M | `src/browser.js:81` | Dialogs are always dismissed, so the agent can't accept a `confirm()` or answer a `prompt()`; and it is only visible via `console`. | fixed: `dialog: "accept" | "dismiss"` (+ `prompt_text`) on the acting call; the result reports the dialog |
| F6 | M | `src/browser.js:69,85` | A click that opens a popup/new tab leaves the agent on the old tab without telling it. | fixed: the session follows popups opened by the last action and reports the tab switch |
| F7 | L | `src/browser.js:223` | Only `domcontentloaded` (3 s) after actions: SPA route changes and XHR-rendered content often aren't in the returned snapshot yet. | fixed: settle = load state + DOM quiet window (bounded) |
| F8 | L | `src/rpc.js:37-45` | Stale socket check is fine; but if the daemon dies without unlinking, a shim racing two autostarts can spawn two daemons; the second exits on EADDRINUSE (port) only after binding the socket check. | ok: second daemon sees the live socket and exits 0 (verified) |

## Security

| # | Sev | Where | Finding | Status |
|---|---|---|---|---|
| S1 | **H** | `client/t.js:127,151,340`, `src/daemon.js:69` | The install secret travels as `?k=` on every fetch/SSE URL. Page scripts can read those URLs from `performance.getEntriesByType('resource')`. In Playwright sessions the agent visits arbitrary sites, so **any site the agent opens learned the machine key** and could post comments (prompt injection into agents) later from anywhere. | fixed: keys travel only in the `x-broizer-key` header (`?k=` is rejected); SSE uses a short HMAC ticket bound to origin + tab + session from `POST /ticket`; Playwright pages get a per-session token that only works for that session (and can only Stop/Resume it); the bookmarklet passes the key in a `data-key` attribute that t.js removes |
| S2 | M | `src/daemon.js:172-178` | `POST /tabs/:id` lets any allowed origin overwrite another tab's record (origin, control flag) if it knows the id. | fixed: a tab id is bound to the origin that created it |
| S3 | M | `src/browser.js:182-186` | `run_code` evaluates agent-supplied code with `new Function` **inside the daemon process** (full Node: fs, child_process via `process`). Any process of the same user can already do that via the 0600 socket, so it isn't an escalation, but a prompt-injected agent gets daemon-level power. | mitigated: disabled unless `BROIZER_ALLOW_RUN_CODE=1`; the declarative actions cover what it was used for |
| S4 | M | design | Any localhost page (including a malicious dev dependency's dev server) can post pins, which are then pushed into agents. That is by design (no setup for localhost) but it's a prompt-injection channel. | mitigated: every agent-facing text is fenced as untrusted, pins carry origin, `.broizer.json` `"strictOrigins": true` makes unlisted localhost origins go to the inbox |
| S5 | L | `src/browser.js:66` | `bypassCSP` for the whole automation context, and LNA checks off: a page in the agent's browser can call loopback services. Accepted (separate profile, Wire made the same call) but undocumented risk. | documented |
| S6 | L | `src/daemon.js:100-106` | Requests without `Origin` are accepted as "direct" (curl, local processes). Same-user trust; browsers always send Origin on cross-origin POSTs, so a page can't use this path. | ok (kept) |
| S7 | L | `src/browser.js:121-124` | Snapshot text and eval results are not scrubbed (console/network are). | fixed: snapshot/eval/text output goes through `scrubString` |

## API ergonomics for agents

| # | Sev | Where | Finding | Status |
|---|---|---|---|---|
| E1 | **H** | `src/mcp.js:214-224` | The Wire-style argument aliases (`element`, `selector`, `function`, `value`…) never work: the zod object schema **strips unknown keys before** `normalizeBrowserArgs` runs. | fixed: aliases are part of the schema (passthrough) and tested through the MCP client |
| E2 | **H** | `src/browser.js:224` | Every page-changing action returns the *full* snapshot. On real sites (Wikipedia article: ~60 k chars) that is the bulk of the agent's tokens. | fixed: unchanged page → diff only; large snapshots are budgeted (collapsed long text/lists, with `ref`-scoped expansion); `text` action for reading |
| E3 | M | `src/browser.js` | Acting needs a ref from a snapshot, so "click Sign in" always costs a snapshot first. | fixed: target by `ref`, or `text`/`role`+`name`/`selector`, with auto-wait |
| E4 | M | `src/browser.js` | Forms cost one call per field. | fixed: `fill` takes `fields: [{ref|label, value}]` and `submit` |
| E5 | L | `src/mcp.js:161-206` | Claim/resolve return the full pin (thread, element html…), inflating tokens. | fixed: compact pin summaries; `get_item` for detail |
| E6 | L | `src/browser.js` | No way to read text without the ARIA tree (fact extraction). | fixed: `text` action (page or ref), budgeted |

## Dead code and clutter

| # | Sev | Where | Finding | Status |
|---|---|---|---|---|
| D1 | L | `src/store.js:99` | `lines.filter((e) => e.type !== 'pin' \|\| true)` is a no-op. | removed |
| D2 | L | `src/scrub.js:64-66` | `scrubUrl` is an alias nobody needs. | removed |
| D3 | L | `src/paths.js:50-56` | `infoFile`/`readInfo` unused by the daemon (it writes `daemon.json` itself). | removed |
| D4 | L | `src/browser.js:151` | `s.lastAction` written, never read. | removed |
| D5 | L | `src/mcp.js:78` | `hello` result stored, never used. | removed |
| D6 | L | `src/scrub.js:2` | Comment points at `client/broizer.js` (doesn't exist). | fixed |

## Found by testing on the box (real sites, real install)

Not visible in the code read; each came from running the installed package
against real pages, the benchmark (`docs/benchmarks.md`) or the human flows.

| # | Sev | Finding | Status |
|---|---|---|---|
| R1 | **H** | An MCP client that starts `broizer mcp` with a trimmed environment (the SDK passes only HOME/PATH/…) computes a different socket than the daemon (no `XDG_RUNTIME_DIR`) and auto-starts a second daemon, which then fails on the port. | fixed: the shim also tries the socket named in the daemon's `daemon.json` |
| R2 | **H** | A daemon auto-started by such a client has no `DISPLAY`, so `headless:false` died with Playwright's "Target page, context or browser has been closed". | fixed: a clear error saying why and how to restart it (`broizer stop`, new) |
| R3 | **H** | A `target=_blank` link opens its tab after the click had settled; the *next* call (even a `goto`) then switched to that tab, so the agent silently worked on the wrong page. | fixed: clicks on such links wait for the tab; `goto/back/reload/tab_*` never switch (they report a background tab instead) |
| R4 | **H** | CORS echoed the normalized origin (`localhost`) to a `127.0.0.1` page, so the browser dropped every response ("Failed to fetch"). Found by the smoke test. | fixed: echo the raw Origin; test added |
| R5 | M | Page UI race: the human's reply POST response (status *claimed*) could land after the SSE update for the agent's resolve, putting the pin back to "on it" (1 in 5 headed runs). | fixed: pins carry `rev` (bumped by every applied event); the page drops older copies |
| R6 | M | Targets inside iframes were only searched after the 5 s wait on the main page (T8: 5.3 s for one click). | fixed: page and frames are polled together (0.3 s) |
| R7 | M | `upload` without a target refused pages with a hidden drop-zone input next to the real one ("2 file inputs"). | fixed: the only visible file input is used |
| R8 | L | `check` needed the checkbox ref; unlabeled row checkboxes (TodoMVC) cost a snapshot read. | fixed: `check text="Buy milk"` finds the single checkbox in that row |
| R9 | L | `text grep="Born"` returned "Born Augusta Ada Byron" but the date sits on the next line. | fixed: one line of context by default (`around=N`) |
| R10 | L | `hook.wait` used a timestamp for "pins since the wait began"; pins created in the same millisecond were missed (flaky test). | fixed: a pin-count index |

## Kept as is (on purpose)

- One always-on daemon + thin stdio shim; Unix socket for agents, HTTP+SSE for pages.
- SSE rather than WebSocket for page pushes: no dependency, auto-reconnect, one direction.
- Playwright in-process rather than a CLI per call (Wire measured 0.5–1 s per spawn).
