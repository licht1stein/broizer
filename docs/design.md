# broizer design: Go daemon, pluggable browsers, cloud brain

Status: settled design, ready to implement. Written 2026-12-09.
Audience: a coding agent (or person) building this on another machine from this file alone. Read it top to bottom once, then work phase by phase (section 14).

The current implementation is the Node/TypeScript daemon in this repository (src/, client/, bench/, test/). It keeps working and is the reference until the Go version passes every acceptance test in section 14. File references below are to that code.

---

## 1. Goals and non-goals

### Goals

1. **One static Go binary** (`broizer`) for daemon, CLI, MCP shim, connector, viewer and share. No Node needed to run it. Startup in milliseconds, small memory.
2. **Pluggable browsers.** A provider launches or finds a browser and returns a DevTools protocol endpoint plus an optional live-view URL. Providers: local Chrome/Chromium, attach to any debugging URL, Kernel (kernel.sh), and the extension relay (your real tabs).
3. **Cloud daemon plus thin connectors.** The daemon (the "brain": comments, threads, sessions, MCP endpoint, agent wakes) can live in the cloud at one stable URL. Next to each browser runs a connector that dials out. Local-only mode stays: the same daemon on your own machine.
4. **Live view** for browsers on a VM: `broizer view` serves a viewer page (screencast frames in, input events out) with a per-session token.
5. **Open one hole per session** with an embedded tailcat: `broizer share`.
6. **Easy install:** `npm i -g broizer`, esbuild-style (wrapper package plus per-platform packages that carry the binary).
7. **No regression.** Same MCP tools and names, same page overlay, same state files. The benchmark T1 to T8 (bench/, results in docs/benchmarks.md) is the regression gate.

### Non-goals

- Rewriting the in-page overlay (client/t.js stays TypeScript/JavaScript, one dependency-free file).
- Rewriting the engine on day one. The engine is playwright-go behind an interface; chromedp can replace it later (section 6.2).
- A hosted multi-tenant SaaS (accounts, billing). The cloud daemon is self-hosted for one owner first.
- The Chrome extension itself. It is just one more connector/provider; its design lives on the design Page and is out of scope for the phases here, except for the wire protocol it must speak (section 8).
- Windows support in the first release (macOS and Linux first).
- Rust. It is leaner but slower to iterate on and buys little for a socket-and-protocol daemon.

### Why Go

- One static binary, easy cross-compilation, fast startup, low memory, good concurrency for sockets and websockets.
- The Playwright bindings and the Tailscale libraries (including tailcat) are Go.
- The bugs so far were logic bugs, not language bugs. The payoff is mostly installs and footprint, which is why the benchmark must not regress.

---

## 2. Architecture

### 2.1 Processes and roles

One binary, several roles:

| Role | Command | Runs where | Owns |
| --- | --- | --- | --- |
| Daemon (brain) | `broizer daemon` | your machine (local mode) or a cloud host | store, core (decide/apply/effects), agent socket, MCP endpoint, wakes, connector hub |
| Connector | `broizer connect` | next to each browser (laptop, VM) | provider, engine, snapshots/diffs/grep, page-facing HTTP on loopback |
| MCP shim | `broizer mcp` | where the agent runs | stdio MCP server, bridges to the daemon (Unix socket or remote HTTP) |
| Viewer | `broizer view` | with the connector | screencast page, input forwarding |
| Share | `broizer share` | with the connector or daemon | one tailcat hole per session |

In local mode `broizer daemon` starts a connector in the same process and joins it to the hub through an in-memory pipe, so there is one code path (the wire protocol, section 8) for local and cloud.

### 2.2 Overview (cloud mode)

```mermaid
flowchart LR
  subgraph Laptop["Your laptop"]
    CH["Chrome: your real tabs"]
    EXT["Extension connector - later"]
  end
  subgraph VM["Cloud VM (or any host)"]
    BR[Browser: Chromium]
    CN[broizer connect]
    DEVS["dev server :3000"]
  end
  subgraph Cloud["Cloud daemon: one stable URL"]
    HUB["connector hub - WSS"]
    CORE["core: decide, apply, effects"]
    ST[("store: pins.log + events")]
    MCPH["MCP endpoint - streamable HTTP"]
    WK["webhook / wake dispatcher"]
  end
  AG1[Hermes]
  AG2[Grok Bot]
  AG3["Claude Code via broizer mcp"]
  CN -- "outbound WSS, token" --> HUB
  EXT -- "outbound WSS, token" --> HUB
  CN -- "CDP, loopback only" --> BR
  EXT -- "chrome.debugger" --> CH
  HUB --> CORE --> ST
  CORE --> MCPH
  CORE --> WK
  MCPH --> AG1
  MCPH --> AG2
  WK -. "signed webhook" .-> AG1
  AG3 -- "stdio shim, Unix socket or HTTP" --> MCPH
```

### 2.3 Inside one connector

```mermaid
flowchart TB
  subgraph Connector["broizer connect"]
    PROV["Provider: Acquire returns Lease"]
    ENG["Engine: playwright-go, later chromedp"]
    SNAP["snapshot: compact, budget, diff, grep"]
    ACT["action table: resolve target, wait settle, present"]
    HTTP["page-facing HTTP 127.0.0.1:7717: t.js, events, live SSE"]
    VIEW["viewer: screencast + input"]
    WIRE["wire client: WSS to daemon"]
  end
  PROV -- "CDP URL + live view" --> ENG
  ENG --> ACT --> SNAP
  ACT --> WIRE
  HTTP --> WIRE
  VIEW --> ENG
```

Rules that fall out of this picture:

- **Heavy work stays in the connector.** Snapshots, diffs, grep, budgeting and screenshots are produced next to the browser; only compact results cross the wire. The cost of the cloud split is one round trip per action.
- **The overlay protocol does not change.** The page script still talks HTTP to 127.0.0.1:7717 (routes in src/daemon.js ROUTES). In the new design that listener belongs to the connector, which relays to the daemon over the wire. So client/t.js, bookmarklet and script tag keep working unchanged, and a page never needs to reach the cloud.
- **No inbound ports** on the laptop or VM. The raw debugging port is never exposed (section 11).

### 2.4 Flows

Comment to agent:

```mermaid
sequenceDiagram
  participant H as Human
  participant P as Page overlay (t.js)
  participant C as Connector
  participant D as Daemon
  participant A as Agent
  H->>P: C, click, type, Enter (drafts D1..D3)
  H->>P: Send (3)
  P->>C: POST /events (batch)
  C->>D: page.events (WSS)
  Note over D: decide, append to pins.log, effects as data
  D-->>C: ui.push pin updates (SSE to page)
  D-->>A: MCP notification / webhook / hook wake (one push for the batch)
  A->>D: claim, reply, resolve (MCP tools)
  D-->>C: ui.push (page shows "is on it", reply, check)
  H->>P: reply in thread
  P->>C: POST /pins/{id}/reply
  C->>D: ui.action reply
  D-->>A: wake with reply text + agent's last question
```

Agent drives a browser:

```mermaid
sequenceDiagram
  participant A as Agent
  participant D as Daemon
  participant C as Connector
  participant E as Engine
  participant B as Browser
  A->>D: tools/call browser {action: click, text: "Pay"}
  D->>D: scope check (drive), pick connector for project/session
  D->>C: cmd {id, action, args}
  C->>E: Do(action)
  E->>B: CDP / Playwright
  B-->>E: settled
  C->>C: snapshot, diff or budget, add comments + errors
  C-->>D: cmd.result {id, ok, page text}
  D-->>A: result
```

---

## 3. Components and Go package layout

Single Go module (module name chosen at implementation; examples use `broizer` as the import root). Go 1.23 or newer.

```text
cmd/broizer/main.go           CLI entry, subcommand dispatch
internal/
  core/                       PURE: no I/O, no clock, no randomness (inject them)
    pins/                     State, Command, Event, Decide, Apply, Effects, PublicPin   (port of src/core/pins.js)
    policy/                   origin checks, tab ownership, tickets                        (src/core/policy.js)
    routing/                  origin -> project                                            (src/core/routing.js)
    scrub/                    secret redaction                                             (src/core/scrub.js)
    telemetry/                console/error/network window                                 (src/core/telemetry.js)
    snapshot/                 parse, compact, budget, subtree, grep, diff, present         (src/core/snapshot.js)
    actions/                  the browser action table + arg normalisation                 (src/core/actions.js)
    tools/                    the MCP tool table + formatters                              (src/core/tools.js)
    agents/ mirror/ config/   agent names, .feedback mirror files, path/config resolution  (src/core/agents.js, mirror.js, config.js)
  store/                      event log on disk, replay at start, telemetry file, mirror writer   (src/store.js)
  wire/                       connector protocol types + codec (section 8)
  daemon/                     HTTP + WSS hub, agent Unix socket RPC, effects executor, wake waiters   (src/daemon.js, src/rpc.js)
  mcp/                        stdio shim, remote HTTP MCP endpoint, channel/notification pushes       (src/mcp.js)
  hooks/                      `broizer hook prompt|wake` (Claude Code)                                (src/cli.js hook)
  engine/                     Engine interface (section 6.2)
    pwgo/                     playwright-go implementation                                            (src/browser/session.js, run.js)
    cdp/                      chromedp implementation (later, optional)
  provider/                   Provider interface (6.1)
    local/ attach/ kernel/ extension/
  connector/                  `broizer connect`: provider+engine+page HTTP+wire client
  view/                       `broizer view`: screencast viewer + embedded viewer page
  share/                      `broizer share`: embedded tailcat
  install/                    login service (systemd user unit / launchd agent), browser install  (src/cli.js install)
client/
  t.js                        page overlay, unchanged, embedded with go:embed
npm/                          packaging (section 15)
bench/                        existing benchmark, reused unchanged
test/                         existing Node tests stay as reference; Go tests live beside packages
```

Dependency rule: `core/*` imports nothing outside the standard library. Everything with I/O sits above it and receives time, ids and file access as parameters. Keep the existing discipline: MCP tools, browser actions and HTTP routes are **tables**, so adding one is a table row.

---

## 4. Key interfaces (Go sketches)

These are the contracts. Names may be adjusted; the shapes should not change without updating this file.

### 4.1 Provider

```go
package provider

// A Provider launches or finds a browser and returns a DevTools protocol endpoint.
type Provider interface {
	Name() string // "local", "attach", "kernel", "extension"
	Acquire(ctx context.Context, req Request) (*Lease, error)
}

type Request struct {
	Project  string // project root, for naming and profiles
	Session  string // session name, one browser per project by default
	Headless *bool  // nil: headed when a display exists
	Profile  string // "" or "clean": throwaway profile; otherwise a profile dir (your own profile)
	Args     []string
	Options  map[string]string // provider-specific, from config
}

type Lease struct {
	CDPURL      string // ws:// or http:// DevTools endpoint; never leaves the connector
	LiveViewURL string // optional: provider's own live view (Kernel); empty if none
	Owned       bool   // true: Release terminates the browser
	Meta        map[string]string
	Release     func(ctx context.Context) error
}
```

| Provider | Acquire does | LiveViewURL |
| --- | --- | --- |
| local | finds system Chrome/Chromium (`BROIZER_CHROME` overrides), starts it with `--remote-debugging-port=0` bound to 127.0.0.1 and a profile (clean temp dir, or your own profile dir), reads the endpoint from the process | none (use `broizer view`) |
| attach | uses a given debugging URL (`http://host:9222` or `ws://...`), for example a browser in a VM reached through a tunnel; never launches or kills | none |
| kernel | creates a session through Kernel's API and returns its debugging URL and live view | Kernel's live view (non-headless sessions only) |
| extension | not a CDP URL: the extension is a connector of its own that drives real tabs through chrome.debugger; the provider hands the engine a tab-scoped CDP-over-wire channel | none |

Kernel facts verified from its docs: `POST https://api.onkernel.com/browsers` with a bearer API key creates a browser; the response carries `cdp_ws_url` (CDP) and `browser_live_view_url` (only for non-headless browsers). The delete/teardown call and session timeout options must be checked in the Kernel API reference when implementing (`Open questions`).

Provider selection: per project in config, or per session with `--browser <name>` (CLI) or the optional `provider` argument of the `browser` tool's first `goto`.

### 4.2 Engine

The engine owns everything that needs a live page: target resolution (ref, text, role+name, label, placeholder, selector), iframes (also cross-origin), auto-waiting, uploads, dialogs, popups. The action table (`core/actions`) stays engine-independent.

```go
package engine

type Engine interface {
	Name() string // "playwright-go", "chromedp"
	Connect(ctx context.Context, cdpURL string, opt Options) (Browser, error)
}

type Options struct {
	InitScripts []string // t.js bootstrap, injected into every page and frame
	Bindings    map[string]func(source PageRef, payload string) string // optional page->connector channel
	BypassCSP   bool     // automation profile only
}

type Browser interface {
	Pages() []Page
	NewPage(ctx context.Context) (Page, error)
	OnPopup(func(Page))
	Close(ctx context.Context) error
}

type Page interface {
	ID() string
	URL() string
	Do(ctx context.Context, a actions.Action) (actions.Result, error) // goto, click, fill, upload, wait, dialog, eval, ...
	AriaSnapshot(ctx context.Context) (string, error)  // YAML with [ref=eN] handles (AI mode)
	Screenshot(ctx context.Context, o ShotOptions) ([]byte, error)
	Console() []ConsoleEntry  // since last read
	Network() []NetEntry
	Screencast(ctx context.Context, o CastOptions) (<-chan Frame, error) // for broizer view
	Input(ctx context.Context, ev InputEvent) error                      // for broizer view
	Close(ctx context.Context) error
}
```

Settle rule (keep): every page-changing action waits for load plus a short DOM-quiet window, then returns the page (`snapshot.Present`: compact ARIA snapshot or diff, your open comments, new console errors, notes).

### 4.3 Connector

```go
package connector

// Connector binds one provider+engine to a daemon over the wire protocol.
type Connector interface {
	Run(ctx context.Context) error // dial out, authenticate, serve commands; reconnect with resume
	ID() string
	Capabilities() []string // "drive", "view", "pages"
}

// Transport is the wire (section 8). Two implementations: WebSocket, and an in-memory pipe for local mode.
type Transport interface {
	Send(ctx context.Context, m wire.Message) error
	Recv(ctx context.Context) (wire.Message, error)
	Close() error
}
```

### 4.4 Store and core

```go
package pins // core, pure

type Command struct { Type string; ID, Agent, Message, Note, Project string; Lease time.Duration /* ... one field per command in src/core/pins.js */ }
type Event   struct { Type string; At time.Time; ID string; Raw json.RawMessage } // created, claimed, released, replied, resolved, adopted, reopened
type State   struct { Order []string; Pins map[string]*Pin /* ... */ }

func Decide(s State, c Command, now time.Time, newID func(string) string) (events []Event, reply Reply)
func Apply(s State, e Event) State
func Effects(s State, e Event) []Effect // data: push to agents, SSE to pages, mirror files, wake hooks
func Replay(events []Event) State
```

```go
package store // imperative shell

type Store interface {
	Dispatch(c pins.Command) (Result, []pins.Effect) // decide -> append -> apply
	Ingest(events []PageEvent, ctx IngestContext) (IngestResult, []pins.Effect) // comments + telemetry from pages
	Get(id string) (*pins.Pin, bool)
	List(q ListQuery) []pins.Pin
	Item(id string, contextN int) (*Item, bool) // pin + thread + same-tab logs before it
	Recent(q LogQuery) []telemetry.Event
	Close() error
}
```

State on disk is **unchanged** (README, "Where things live"): `pins.log.jsonl` (append-only events, replayed at start), `events.jsonl` (telemetry, rotated at 10 MB), `projects.json`, `secret`, `daemon.json`, per-project `.feedback/` mirror. A Go daemon must open an existing TS state directory and see the same pins.

---

## 5. Component responsibilities (summary)

| Component | Owns | Does not own |
| --- | --- | --- |
| core | decisions, state transitions, effects as data, snapshot shaping, tables | files, sockets, time, randomness |
| store | the log, replay, mirror, telemetry window | decisions |
| daemon | agent socket, MCP HTTP, connector hub, effect execution, wake waiters, tokens | browsers, page DOM |
| connector | provider lease, engine, page-facing HTTP, snapshots, viewer | comment state |
| engine | page interaction and waiting | policy, routing |
| provider | getting a CDP endpoint | interaction |

---

## 6. Engine decision

### 6.1 Options

| Option | What it is | Keeps | Costs |
| --- | --- | --- | --- |
| playwright-go | Go bindings that start Playwright's Node driver as a subprocess | auto-wait, iframes, uploads, dialogs, popups, ARIA snapshot | still ships Node plus the driver (downloaded at install), so not one self-contained binary |
| Direct DevTools via chromedp | talk to Chrome over CDP, no Node | single static binary, lower footprint | auto-wait, iframes (also cross-origin), uploads, dialogs, role/name targeting and the ARIA snapshot with refs must be rebuilt |
| Middle path | playwright-go first, swap the engine later behind the interface | fastest route to parity, a safe swap point | two implementations to maintain if the swap happens |

### 6.2 Decision

**Middle path.** Build playwright-go first behind the `engine.Engine` interface; keep chromedp as a later drop-in. Benchmark T1 to T8 is the regression gate for both. Expect the swap to pay off in install size and startup, not in speed.

Risk to check first (phase 1, day 1): the current code gets its refs from `page.ariaSnapshot({ mode: 'ai' })` (src/browser/session.js line 183). Confirm the playwright-go release you pin exposes an equivalent (or can call the driver's underlying snapshot-for-AI method). If it does not, add a thin call through the driver's protocol channel, or fall back to a CDP accessibility-tree snapshot that emits the same `[ref=eN]` format. Do not start phase 2 before this is settled.

---

## 7. Configuration and CLI

### 7.1 Files

| File | Scope | Format | Notes |
| --- | --- | --- | --- |
| `.broizer.json` | project root | JSON (unchanged) | `name`, `origins`, `strictOrigins`, new: `browser` |
| `config.toml` | global, in the config dir (`~/.config/broizer`, macOS `~/Library/Application Support/broizer`) | TOML | daemon, connector, providers, share |
| state dir | global | as today | `$BROIZER_HOME` or `~/.local/state/broizer` (macOS: `~/Library/Application Support/broizer`) |

Project file:

```json
{
  "name": "shop",
  "origins": ["http://localhost:3000", "https://staging.shop.test"],
  "strictOrigins": true,
  "browser": { "provider": "attach", "url": "http://127.0.0.1:9222" }
}
```

Global file:

```toml
[daemon]
listen   = "127.0.0.1:7717"        # page-facing is the connector's; this is the hub/MCP listener in cloud mode
public   = "https://broizer.example.org"   # what agents and connectors dial in cloud mode (optional)
webhooks = true

[connector]
daemon = "local"                   # "local" (in-process) or "wss://broizer.example.org"
# token comes from the pairing step, stored in the state dir with mode 0600, never in this file

[browser]
default = "local"

[browser.local]
chrome  = ""                       # empty: autodetect, BROIZER_CHROME overrides
profile = "clean"                  # "clean" or a profile dir
args    = []

[browser.attach]
url = ""

[browser.kernel]
api_key_env = "KERNEL_API_KEY"     # the key itself is read from the environment
headless    = false                # live view needs a non-headless browser

[share]
derp = "default"                   # or a URL of your own DERP map
```

Precedence: CLI flag, then environment, then project file, then global file, then defaults. Existing environment variables keep working (`BROIZER_HOME`, `BROIZER_SOCKET`, `BROIZER_PORT`, `BROIZER_CHROME`, `BROIZER_CHROME_ARGS`, `BROIZER_ALLOW_RUN_CODE`).

### 7.2 Commands

Existing, same behaviour (src/cli.js): `install [--browser]`, `init`, `status`, `stop`, `bookmarklet`, `snippet`, `daemon`, `mcp [--agent NAME] [--on-pin CMD]`, `hook prompt|wake`, `uninstall`.

New:

| Command | Does |
| --- | --- |
| `broizer daemon [--listen ADDR] [--public URL]` | as today; with `--public` also serves the connector hub and remote MCP |
| `broizer connect [--daemon URL] [--browser NAME]` | run a connector next to a browser; dials out, reconnects with resume |
| `broizer pair` | on the daemon: print a one-time pairing code (10 min, single use) |
| `broizer connect --pair CODE` | exchange the code for a device token, stored 0600 |
| `broizer token new --project NAME --scope read,comment,drive` | mint a project token for an agent; shown once |
| `broizer token list|revoke` | manage tokens |
| `broizer browser providers` | list providers and whether each is usable here |
| `broizer mcp --remote URL --token T` | stdio shim that bridges to a remote daemon |
| `broizer mcp --browser NAME` | default provider for this agent's sessions |
| `broizer view [--session NAME]` | serve the live viewer, print its URL (token in the URL fragment) |
| `broizer share [--view] [--app PORT]` | open one tailcat hole per session, print the address |
| `broizer share --connect ADDR` | on the other side: forward to a local port |

---

## 8. Wire protocol: daemon and connector

Transport: WebSocket (`wss://<daemon>/v1/connect`), text frames, one JSON object per frame. The connector always dials out. Local mode uses the same messages over an in-memory pipe. The agent-socket protocol (newline-delimited JSON-RPC, src/rpc.js) is separate and unchanged.

### 8.1 Envelope

```json
{ "v": 1, "type": "cmd", "id": "m_01", "seq": 42, "ts": "2026-12-09T10:00:00Z", "body": { } }
```

- `v`: protocol version; the daemon refuses a connector whose major differs.
- `id`: unique per message; `cmd.result` echoes the `id` of its `cmd`.
- `seq`: set by the sender on messages that must survive a reconnect (`ui.push`, `cmd`); the receiver acknowledges the highest `seq` it has handled.
- Max frame: 8 MiB (same as the socket protocol). Larger payloads (screenshots) are sent in chunks (`blob.chunk`) or by reference with a short TTL.

### 8.2 Messages

Connector to daemon:

| type | body | Meaning |
| --- | --- | --- |
| `hello` | `connector_id, token, version, provider, capabilities[], origins[], resume{last_seq}` | first frame; authenticates |
| `page.events` | `origin, tab, session, events[]` | comments and telemetry relayed from the page (the old POST /events) |
| `ui.action` | `origin, verb: reply or resolve or reopen, pin_id, message?` | human actions from the bubble |
| `tab.update` | `tab{id, url, title, control, session}` | tab registry (the old POST /tabs/:id) |
| `session.control` | `session, verb: stop or resume` | the Stop button |
| `cmd.result` | `ok, result?, error?` | answer to a `cmd` |
| `ack` | `seq` | highest handled `seq` |
| `ping` | | keepalive every 20 s |

Daemon to connector:

| type | body | Meaning |
| --- | --- | --- |
| `welcome` | `connector_id, daemon_version, resume{ok, from_seq}, config{projects, routing}` | accepts the hello |
| `cmd` | `action, args, tab?, session?, agent, deadline_ms` | run a browser action (or a live-tab command) |
| `cmd.cancel` | `id` | agent gave up or the human pressed Stop |
| `ui.push` | `scope{origin or tab}, msg` | pin updates, agents list, driving strip, for the page's SSE |
| `ticket` | `ticket` | short-lived HMAC SSE ticket for a page (origin, tab, session bound) |
| `bye` | `reason` | going away (revoked, shutdown) |

### 8.3 Behaviour

- **Resume.** On reconnect the connector sends `resume.last_seq`. The daemon replays `ui.push` messages after it from a bounded buffer, or answers `resume.ok=false` and the connector refetches the pin list (comments themselves live in the store, so nothing is lost).
- **Idempotency.** Pins carry client-generated ids (same format as today); repeating a `page.events` batch changes nothing.
- **Commands.** A `cmd` has a deadline. If the connector is offline the daemon fails the tool call at once with a clear message ("browser connector offline since T"); it never queues drive commands.
- **Backpressure.** One in-flight `cmd` per browser session (actions are serial, as today); different sessions run in parallel.
- **Keepalive.** `ping` every 20 s both ways; three misses closes and reconnects with jittered backoff (1 s up to 30 s).
- **Compact results.** `cmd.result.result` is the same text the `browser` tool returns today (formatted page), already budgeted by the connector.

### 8.4 Tokens and auth

| Token | Prefix | Used by | How made | Stored |
| --- | --- | --- | --- | --- |
| Install key | (file `secret`) | local pages, bookmarklet | created at first start | state dir, 0600; sent only in `x-broizer-key`, never in a URL |
| Device token | `bz_dev_` | connector to daemon | `broizer pair` then `connect --pair` | daemon: SHA-256 hash; connector: state dir, 0600; rotatable and revocable |
| Project token | `bz_prj_` | agent to MCP HTTP | `broizer token new` | daemon: SHA-256 hash; shown once; scopes `read`, `comment`, `drive` |
| Webhook secret | `whsec_` | daemon to agent webhook | per route | daemon, encrypted at rest; HMAC with timestamp |
| SSE ticket | (HMAC) | page live stream | `ticket` message or `POST /ticket` | none; short-lived, bound to origin, tab and session |
| Session token | `bz_ses_` | Playwright pages | per browser session | memory; only it can Stop or Resume that session |
| View token | `bz_view_` | viewer page | `broizer view` | memory; per session, expiring, carried in the URL fragment (never sent to a server in a request line) and presented as a header or WebSocket subprotocol |

Generate tokens with 32 random bytes, base64url. Compare in constant time. Log only the prefix and last 4 characters.

---

## 9. MCP tool surface

**Keep every existing tool and name** (README "Agent tools"; src/core/tools.js). The Go version registers them from the same table.

| Tool | Does | Scope |
| --- | --- | --- |
| `list_pending` | open comments for this project + inbox (`status`: pending, open, awaiting, claimed, resolved, all; `scope`; `limit`) | read |
| `get_item` | one comment with thread, element details, console/network events around it | read |
| `claim` / `release` | take a comment (10 min lease, renew by claiming again) or give it back | comment |
| `reply` | answer in the thread (live in the page) | comment |
| `resolve` | mark done with a note | comment |
| `recent_logs` | console errors, failed requests, navigations captured by the page script | read |
| `watch` | block until the next comment or human reply (fallback when push is unavailable) | read |
| `tabs` | your open tabs (and whether you allowed control) and the agent's browser sessions | read |
| `browser` | drive a browser (one tool, an `action` enum) | drive |

`browser` actions (unchanged): `goto, back, reload, snapshot, text, click, hover, fill, type, press, select, check, upload, wait, dialog, eval, screenshot, console, network, tabs, tab_new, tab_select, tab_close, resize, close`, and `run_code` (off unless `BROIZER_ALLOW_RUN_CODE=1`). Targets: `ref`, `text`, `role`+`name`, `label`, `placeholder`, `selector`. New optional argument: `provider` (only honoured on the call that opens a session).

Behaviour to preserve exactly (these are what the benchmark measures): implicit open by `goto`; settled page returned after every page-changing action; snapshot budget (about 6000 chars, DEFAULT_BUDGET in src/core/snapshot.js) with link URLs dropped first and sections collapsed to `[+N lines: names; ref=...]`; diff instead of full snapshot when the URL did not change; stale ref fails at once with a fresh snapshot; dialogs accepted by default and reported; a click that opens a tab follows it; crashed browser reopens at its last URL; own-tab control only after the human switches it on; page text labelled as untrusted data.

Transports:

- **Local:** `broizer mcp` is a stdio shim that talks to the daemon over the Unix socket (mode 0600, `$XDG_RUNTIME_DIR/broizer/agent.sock`), starting the daemon if it is not running. Same `hello` and method names as src/daemon.js METHODS.
- **Remote:** the daemon serves streamable HTTP MCP at `/mcp` with `Authorization: Bearer bz_prj_...`. `broizer mcp --remote URL --token T` bridges stdio to it for clients that only speak stdio.
- **Push:** keep the Claude Code channel (`notifications/claude/channel`), `notifications/resources/updated` for `broizer://pins/pending`, `resources/list_changed`, and a `notifications/message` line per comment; asyncRewake hooks (`broizer hook wake`) and `watch` stay. For agents that cannot hold a connection (Hermes) the daemon POSTs a signed webhook per batch or reply, coalesced; one wake per batch.

Use the official MCP Go SDK (verify the current module path and version when starting). The tool descriptions and schemas must be byte-for-byte the same as today unless a benchmark shows a saving; the schema size is measured (10,151 chars per session today, docs/benchmarks.md).

---

## 10. Overlay (client/t.js)

Unchanged and embedded with `go:embed`. It is served from the connector's page-facing listener at `/t.js` and `/broizer.js` (also served by the daemon in local mode). Keep: closed shadow root, batching by default, drafts D1..Dn, Send (N), collapsible pill, markers, H to hide, driving strip with Stop, the comment-target lock while a comment box is open (last commit), per-origin collapse state in localStorage. The only change needed is none: the HTTP routes it uses (`/events, /pins, /pins/:id/{reply,resolve,reopen}, /tabs/:id, /cmd/:id, /sessions/:name/{stop,resume}, /ticket, /live`) keep their paths and shapes; the connector implements them (daemon.js ROUTES is the spec).

---

## 11. Security

1. **Never expose the raw debugging port.** CDP gives full control of the browser. Providers bind it to 127.0.0.1 (or use a provider's own authenticated URL); the connector is the only client; nothing in this design forwards or proxies raw CDP over the network. `attach` to a remote browser must go through an SSH tunnel or a tailcat hole that terminates on the connector's host, never on a public interface.
2. **Everything from a page is untrusted.** Comments, page text, snapshots and logs are data. Tools label them as data; webhook toolsets stay narrow.
3. **Connectors dial out.** No inbound port on laptops or VMs. The daemon rejects a connector without a valid device token, and revoking the token closes its socket (`bye`).
4. **Scopes.** Project tokens have `read`, `comment`, `drive` separately, and are bound to a project's origins. Drive commands name a session or tab that must belong to the token's project.
5. **Own tabs.** Agents drive your tab only while you have switched that on; Stop revokes at once. Keep the armed state in memory, not only in storage a page or another process can edit.
6. **Local listener hardening (keep).** Loopback only, foreign `Host` headers rejected (DNS rebinding), keys only in the `x-broizer-key` header (a `?k=` query is rejected), SSE ticket bound to origin, tab and session, tab ids bound to the origin that registered them, the agent socket mode 0600.
7. **Redaction.** Secrets in URLs, headers and console text are redacted in the page and again in the daemon before storage (`core/scrub`, with the same tests as test/scrub.test.js).
8. **Viewer.** `broizer view` serves only on loopback or through a share hole; the per-session view token is required for the page and the WebSocket; it expires and is revoked when the session ends. Input forwarding is blocked while the human has pressed Stop for the agent, and the viewer shows who is in control.
9. **Share address is a secret.** Treat the tailcat address (`tcXXXX...`) like a password: anyone holding it may be able to dial the hole. Print it once, never log it, never put it in a URL that a page can read, and still require the application-level token (view token or device token) behind it, so a leaked address alone gets no access. One hole per session, closed when the session ends. (Assumption to verify: tailcat's address carries the connection metadata a peer needs. See open questions.)
10. **run_code stays off** unless `BROIZER_ALLOW_RUN_CODE=1`. The automation browser runs with CSP bypass and local-network checks off so the overlay can reach the connector; it is a separate automation profile, not your everyday browser (local provider with a clean profile by default).
11. **Cloud daemon.** TLS only (terminate in front or use autocert); rate-limit auth failures; store hashed tokens; encrypt webhook secrets; never store cookies, CDP traffic, full DOMs or long-lived screenshots.

---

## 12. Live view, VM and laptop setups, share

### 12.1 `broizer view`

The connector asks the engine for CDP screencast frames (`Page.startScreencast`, JPEG, acked frame by frame) and accepts input events (`Input.dispatchMouseEvent`, `dispatchKeyEvent`, wheel). It serves a small viewer page, embedded with `go:embed`, at `/view`, with a WebSocket at `/view/ws`. The overlay is part of the page, so comments work in the viewer. The viewer shows the agent's cursor, a Stop button, and who is in control. Frames are dropped, not queued, when the client is slow. Alternatives, only when needed: a full desktop stream (noVNC or WebRTC) when DevTools is required; forwarding the app to the laptop and using your own Chrome.

### 12.2 VM and laptop combo

The agent runs on a cloud VM. The VM's dev server is forwarded to the laptop as localhost:3000. The agent drives the laptop's real Chrome through a connector on the laptop; the human sees it live, with Stop, and comments wake the agent.

```mermaid
sequenceDiagram
  participant V as VM: agent + dev server :3000
  participant S as broizer share / tailcat
  participant L as Laptop: connector + Chrome
  participant D as Daemon (cloud)
  V->>S: broizer share --app 3000
  S-->>V: tcXXXX address (secret)
  V-->>L: you pass the address (paste, chat)
  L->>S: broizer share --connect tcXXXX (forward 3000 to localhost:3000)
  L->>D: connector dials out (WSS)
  V->>D: agent calls browser (MCP)
  D->>L: cmd click, snapshot ...
  L-->>D: settled page, compact result
  D-->>V: result
  Note over L: human sees Chrome live, Stop in the strip
  L->>D: comment batch / reply
  D-->>V: wake with the comment
```

Notes: the laptop must be awake; the project config lists the forwarded origin (`http://localhost:3000`) because comments are routed by origin; the dev server and the agent are on the VM, the browser is on the laptop, the daemon is in the cloud.

### 12.3 `broizer share` with an embedded tailcat

Facts from the tailcat README: an open-source Tailscale tool; point-to-point WireGuard tunnels over Tailscale's data plane without its control plane; no Tailscale account, no root, no change to routing or DNS; `tailcat serve 3000` prints a short `tcXXXX` address, `tailcat forward <addr> 3000` makes it a local port; it can serve Unix sockets; it uses DERP relays (the free rate-limited ones, or your own) and goes peer to peer when NAT traversal works; it is importable as a Go library.

Design: embed the library so `broizer share` opens **one hole per session**:

- `broizer share` serves the daemon's agent socket or the connector's viewer/page port, prints the address once, and closes the hole when the session ends or on Ctrl-C.
- `broizer share --connect ADDR` forwards it to a local port on the other side.
- Tailscale and plain SSH tunnels stay valid alternatives (`--via ssh` prints the `ssh -L` line instead). Default is tailcat because it needs no account or root and punches only the hole you ask for.
- The default DERP relays are rate-limited; support `share.derp` pointing at your own DERP map.

---

## 13. Migration from the TS daemon

Strategy: port bottom-up, **pure core first, with golden vectors from the TS code**, then shells. The TS code stays in the tree as the reference and as the test oracle until phase 8.

| TS file | Go destination | What to port | Check |
| --- | --- | --- | --- |
| src/core/pins.js | core/pins | decide, apply, effects, publicPin, wakeMark, replay; event JSON shapes | test/core.pins.test.js as golden cases; replay of a real pins.log.jsonl equals TS state; property test replay == state |
| src/core/snapshot.js | core/snapshot | parse, compact, budget, subtree, grep, diff, present, textView | test/core.snapshot.test.js with test/fixtures/wiki-main.yaml |
| src/core/actions.js | core/actions | the ACTIONS table, arg aliases, normalizeArgs, tool description generator | same description text |
| src/core/tools.js | core/tools | TOOLS table, formatters (pinLine, replyLine, wakeText, itemView) | test/shim.test.js |
| src/core/policy.js, routing.js, scrub.js, telemetry.js, agents.js, mirror.js, config.js, init.js | core/* | straight ports | test/core.misc.test.js, test/scrub.test.js |
| src/store.js | store | append-only log, replay, legacy 0.2 import, telemetry window and rotation, mirror writer | test/store.test.js |
| src/rpc.js | daemon (socket) | newline-delimited JSON-RPC, safe socket bind (refuse live, replace stale, mode 0600) | test/rpc.test.js |
| src/daemon.js | daemon | ROUTES (HTTP, now served by the connector, relayed over the wire), METHODS (socket RPC), effects executor, hook.wait waiters, tickets | test/daemon.test.js |
| src/mcp.js | mcp | stdio shim, notifications, channel push, --on-pin | test/shim.test.js |
| src/browser/run.js, session.js | engine/pwgo, connector | RUN table (per action), session lifecycle, popup/dialog handling, driving strip hooks | test/browser.test.js, bench |
| src/cli.js, src/paths.js, src/sys/ports.js, src/landing.js | cmd/broizer, install, daemon | commands, login service, port-to-project lookup (/proc, lsof), landing page | test/cli.test.js |
| client/t.js | client/t.js | **no port**; embed | test/smoke/e2e.mjs |
| bench/ | bench/ | no port; point it at the Go binary | docs/benchmarks.md |

Compatibility promises: same state directory and file formats, same socket path and protocol, same HTTP routes for the overlay, same MCP tool names and schemas, same .broizer.json, same Claude Code hooks and plugin (`plugin/` keeps calling `broizer`). The Go binary must read and continue a TS-written state directory. Cut-over is `broizer stop` followed by starting the Go binary; downgrade works because the log format is unchanged.

Do not carry over: the Node-only pieces (`npm link` install path, optional playwright-core dependency) once `npm` packaging (phase 7) ships.

---

## 14. Phases, deliverables and acceptance tests

Order is by risk and dependency: both remote paths need the provider layer and remote attach, so they come first, together with the biggest unknown (playwright-go). The pure core port comes next because it is mechanical and testable against golden data.

### The benchmark gate

Run `bench/run.mjs` against the Go binary (`--tools broizer`) and compare with the TS baseline in docs/benchmarks.md (broizer 0.3.0, medians of 3, system Chrome headless, Linux). "Match or beat" means:

| Measure | Rule |
| --- | --- |
| Success | 24 of 24 (3 runs x 8 tasks) |
| Tool calls | per task no more than TS: T1 3, T2 3, T3 2, T4 3, T5 3, T6 5, T7 3, T8 2 (total 24) |
| Response characters | per task no more than TS: T1 12,132, T2 3,738, T3 1,234, T4 1,941, T5 1,920, T6 6,760, T7 1,489, T8 1,275 (total 30,489) |
| Tool schema per session | no more than 10,151 characters |
| Machine time | median of 3 total no more than the TS total measured on the same machine on the same day (28.0 s in the recorded run; re-measure the TS baseline, since seconds depend on the machine) |

Calls and characters are deterministic and must not regress at all. Record the results in docs/benchmarks.md as a new column and commit them.

### Phase 1: engine, providers, remote attach (the riskiest part first)

Deliverables: `engine.Engine` interface; playwright-go implementation; `provider.Provider` with `local` and `attach`; the actions table and snapshot logic needed by `browser`; a minimal `broizer mcp` in direct mode (no daemon) exposing only `browser`; `broizer browser providers`.
Acceptance:
- playwright-go exposes or can be made to emit the `[ref=eN]` ARIA snapshot (the day-1 check in section 6.2); if not, the fallback is implemented.
- Bench T1 to T8 pass the gate with the `local` provider.
- Bench T1 to T8 pass with the `attach` provider against a Chrome started separately with remote debugging, including one run where it sits behind an SSH tunnel.
- A killed browser reopens at its last URL on the next action.

### Phase 2: pure core port

Deliverables: `core/*` packages, `store`.
Acceptance: golden vectors from the TS tests pass; replaying a real `pins.log.jsonl` from the TS daemon yields identical public pins (compare JSON); property test replay == state; snapshot tests including the large Wikipedia fixture produce byte-identical budgeted output.

### Phase 3: local daemon parity

Deliverables: daemon (HTTP for the overlay, Unix socket RPC), connector in-process over the in-memory wire, stdio MCP shim with all tools, hooks, install/init/status/stop, landing page, `.feedback` mirror, embedded overlay.
Acceptance: Go versions of test/daemon, shim, rpc, cli, browser tests pass; `node test/smoke/e2e.mjs` passes against the Go binary unchanged (comment, claim, question, reply, resolve, mirror, routing by cwd, batch push, wake); bench gate again with all tools registered (schema size included); an existing TS state directory opens and continues.

### Phase 4: remote wire, cloud daemon, connectors

Deliverables: `wire` package; WebSocket hub; `broizer pair`, `connect --pair`, tokens (`token new/list/revoke`); remote MCP at `/mcp`; `mcp --remote` bridge; webhook wake with HMAC and coalescing; resume protocol.
Acceptance: connector on one host, daemon on another, an agent on a third (or three local processes behind a TLS proxy); drop the network for 30 s mid-session: connector reconnects, comments made meanwhile arrive, pin states match on both sides; a revoked device token disconnects at once; a project token without `drive` cannot call `browser`; bench T1 to T8 pass over the remote loop and the extra latency per action is recorded in docs/benchmarks.md (no gate, but report it; the cost of one round trip per action is expected).

### Phase 5: Kernel provider

Deliverables: `provider/kernel` (create session, return CDP URL and live view, release); config and `--browser kernel`.
Acceptance: with a real API key, a session is created, bench T1, T2, T3 and T8 pass through it, the live view URL is shown in `tabs` output, and teardown is verified on the Kernel side. Without a key the test is skipped, not failed.

### Phase 6: `broizer view`

Deliverables: screencast viewer, input forwarding, view token, Stop interaction.
Acceptance: open the viewer from another machine through an SSH tunnel; watch an agent run T6; take over (type and click) while the agent is paused; the overlay and a comment work inside the viewer; a request without the token gets 401; frames are dropped under a throttled connection without the page freezing.

### Phase 7: `broizer share` with embedded tailcat

Deliverables: `share` package, `share --connect`, one hole per session, closed on session end.
Acceptance: two machines on different networks, no Tailscale account: the address is printed once; the viewer or the VM dev server is reachable through it; the hole closes when the session ends (a second connect fails); the address never appears in logs; with the application token missing the viewer still refuses.

### Phase 8: npm packaging and cut-over

Deliverables: the npm layout in section 15; release workflow producing per-platform binaries; `broizer install` works from the npm-installed binary; README and plugin updated; TS daemon marked legacy.
Acceptance: on a clean macOS arm64 and a clean Linux x64 machine, `npm i -g broizer` from a packed tarball gives a working `broizer` (`broizer --version`, `install`, `init`, one comment end to end) without Go and without a project node_modules; bench gate on both; the first publish is done by the owner with his npm account.

### Phase 9 (optional): chromedp engine

Deliverables: `engine/cdp` implementing the same interface (role/name targeting, iframes including cross-origin, uploads, dialogs, auto-wait, ARIA snapshot with refs).
Acceptance: bench gate with `--engine cdp`; success 24 of 24; a binary with no Node dependency. Ship it only if it beats playwright-go on install size and startup without losing a task.

### Later: Chrome extension connector

Out of scope here. It speaks the same wire protocol (section 8) as another connector kind and is specified on the design Page.

---

## 15. npm packaging (esbuild style)

```text
broizer                       wrapper package: bin/broizer (a small JS launcher), postinstall check
  optionalDependencies:
    @broizer/darwin-arm64     contains bin/broizer (the Go binary)
    @broizer/darwin-x64
    @broizer/linux-x64
    @broizer/linux-arm64
```

- Each platform package sets `os` and `cpu` in its package.json, so npm installs only the matching one.
- The wrapper's launcher resolves the platform package with `require.resolve` and runs the binary with the same arguments (`spawnSync` with `stdio: inherit`); a postinstall step may replace the launcher with a hard link to the binary for zero startup cost, as esbuild does, and falls back to the launcher when that fails.
- If no platform package is present (`--no-optional`, unsupported platform) the launcher prints a clear message and the fallback download URL; it never silently downloads.
- Versions of all packages move together; the wrapper pins exact versions of the platform packages.
- The Playwright driver is not in the npm packages: `broizer install --browser` downloads it (playwright-go's install step) and uses system Chrome when found.
- Build with `CGO_ENABLED=0` and cross-compile; sign and notarize macOS binaries before publish.
- **The first publish is done by the owner with his npm account.** The implementer prepares the packages, runs `npm pack` for each, tests them from tarballs, and stops before `npm publish`. The @broizer scope needs an npm organisation (open question).

---

## 16. Open questions

1. **ARIA snapshot in playwright-go.** Does the pinned playwright-go release expose the AI-mode snapshot with refs? If not, which fallback (driver channel call or CDP accessibility tree emitting the same format)? Answer on day 1 of phase 1.
2. **Playwright driver footprint.** What does playwright-go's driver download weigh, and where does it live? This sets the real install-size benefit of a later chromedp engine.
3. **Kernel details.** Teardown call, session timeouts, pricing and whether the live view is usable as an iframe in the viewer. Read the Kernel API reference; do not guess endpoints.
4. **tailcat address as a bearer secret.** Confirm from its code or docs that holding the address is what lets a peer connect, and whether serve can restrict peers further.
5. **tailcat DERP limits.** The free relays are rate-limited: enough for a screencast, or run our own DERP? Measure with `broizer view`.
6. **Who hosts the cloud daemon** (your own VPS first, or a multi-tenant service), and TLS (autocert vs a proxy in front).
7. **Hermes and idle agents.** Does Hermes honour a long `watch` call? Webhook runs get a narrow toolset until the route is edited (see the design Page).
8. **Wire details to settle while building:** screenshot transfer (chunks vs short-TTL URLs), the resume buffer size, one connector per user or several (which one gets a drive command).
9. **npm scope.** Is the @broizer npm organisation available? If not, use unscoped platform names.
10. **Migration of TS state with an open pin batch** during cut-over: expected to be fine because the log format is unchanged; verify with a live cutover rehearsal.
11. **Windows** after the first release.
12. **MCP Go SDK.** Confirm it supports server-initiated notifications and the Claude Code channel capability; if not, wrap the lower-level transport.

---

## 17. Where to start (checklist for the implementing agent)

1. Read src/core/*.js, src/daemon.js, src/mcp.js, src/browser/run.js and test/*.test.js; run `npm test` and `node test/smoke/e2e.mjs` to see the reference behaviour.
2. Run the TS benchmark on your machine to get a same-day baseline.
3. Do the day-1 playwright-go check (section 6.2).
4. Work through phases 1 to 8 in order; keep every phase's tests green before the next.
5. Commit per phase. Update docs/benchmarks.md with the Go numbers as soon as phase 1 passes.
