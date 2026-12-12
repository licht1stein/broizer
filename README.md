# broizer

Leave Figma-style comments on your running web app, and have your coding agent
**get them pushed live**, reply in the thread, and resolve them. The agent can
also drive a browser, sees your comments on the page it drives, and you can
watch it work and step in.

- **Comment on any page.** A Chrome extension (or a bookmarklet, or one script
  tag) puts a draggable bottom-right pill on the page. Press **C**, click or drag
  an element, type, and send comments together.
- **Pushed, not polled.** Clicking **Send** immediately wakes idle agents across
  Claude Code (`asyncRewake` hooks + channels), `pi` (live wake extension),
  `opencode` (`session.prompt`), Codex (`codex queue --resume`), and
  Antigravity (`PreInvocation` hook + MCP notifications).
- **Visible co-worker presence.** When an agent claims, replies to, or resolves a
  comment, its cursor clicks the pin, a pulsing spotlight wraps the element it is
  working on, and replies type live at human speed (~90+ WPM).
- **Any project, any site.** The page's origin decides which project, and so
  which agent, gets a comment. Unknown sites land in a shared inbox.
- **Browser control built in.** One `browser` tool that prefers your connected
  extension tab (when "Let agents drive" is on), keeps Playwright sessions
  isolated per agent when multiple agents work side-by-side, and returns the
  settled diff after every action — about half the calls and a third of the
  tokens of comparable MCP servers ([benchmarks](docs/benchmarks.md)).
- **Local by default.** One small daemon on `127.0.0.1`, started on demand.
  Nothing leaves your machine.

Status: early (0.3). It works and is tested end to end, but commands, tool
schemas and file formats may still change between versions.

## Demo

[![Watch the broizer demo (1:23, 1080p with audio)](docs/img/demo-poster.png)](https://github.com/licht1stein/broizer/raw/main/docs/demo.mp4)

*[Watch the full 1080p demo with audio (`docs/demo.mp4`, 1:23)](https://github.com/licht1stein/broizer/raw/main/docs/demo.mp4) — recorded live against a real broizer daemon, overlay, and MCP agent (`node examples/record-demo.mjs`).*

### Screenshots

| Comment mode | New comment | Thread with an agent reply | Comments panel |
| --- | --- | --- | --- |
| ![Comment mode: hover outline on the Save button, comment cursor](docs/img/comment-mode.png) | ![Composer bubble anchored to the Save button](docs/img/new-comment.png) | ![Open thread: the human's comment, "claude-code@shop is on it", and the agent's question](docs/img/thread.png) | ![Right-hand panel listing open and resolved threads, with a dragged region comment](docs/img/panel.png) |

| Agent driving (Playwright) | Agent driving your own tab (opt-in) |
| --- | --- |
| ![Playwright page with the "claude-code@shop is driving" strip, the agent cursor on a button, and comment #2](docs/img/agent-driving.png) | ![Human tab with "Agents may drive this tab" strip and the agent cursor clicking a button](docs/img/live-control.png) |

| Several comments, one Send | Control cluster, expanded | Collapsed to the `broizer` pill | Agent driving, collapsed (Stop stays on the pill) |
| --- | --- | --- | --- |
| ![Three draft pins D1–D3, the third one's composer open (Enter saves it), a "Send (3)" button with its shortcut in the top-right cluster and "3 unsent comments · click anywhere to add more" under it](docs/img/batch-drafts.png) | ![Top-right control cluster: broizer pill, comment, list with count, agent avatar, "let agents drive"](docs/img/cluster-expanded.png) | ![The cluster collapsed into a small broizer pill with an open-comments badge](docs/img/cluster-collapsed.png) | ![Collapsed pill with the pulsing "agent is driving" dot, a badge and a red Stop button](docs/img/driving-collapsed.png) |

| Markers shown (small, 55 % opaque, beside their element) | Markers hidden (H or the eye button) |
| --- | --- |
| ![Three open comments as small translucent markers next to the card title, the Save button and the name field](docs/img/markers-shown.png) | ![The same page with the markers hidden, the eye button in the cluster struck through](docs/img/markers-hidden.png) |

*(All screenshots come from the end-to-end test running headless Chrome.)*

## How it fits together

```mermaid
flowchart LR
  subgraph Browser["Your browser (any tab)"]
    UI["comments UI (t.js)<br/>via extension, bookmarklet or script tag"]
  end
  subgraph PW["Playwright session (optional)"]
    PWP["agent-driven page<br/>same UI + driving strip"]
  end
  subgraph D["broizer daemon (one per machine)"]
    HTTP["HTTP 127.0.0.1:7717<br/>/t.js /events /live (SSE)"]
    R["router<br/>origin → project"]
    S[("pins + events<br/>~/.local/state/broizer")]
    SOCK["Unix socket 0600<br/>JSON-RPC + pushes"]
  end
  subgraph A1["Claude Code in ~/code/shop"]
    M1["broizer mcp (stdio shim)"]
  end
  subgraph A2["Codex / Cursor in ~/code/admin"]
    M2["broizer mcp"]
  end
  UI -- "comment" --> HTTP
  HTTP -- "SSE: replies, claims, resolves" --> UI
  HTTP --> R --> S
  S -. "mirror" .-> F[".feedback/ in the project"]
  SOCK <--> M1
  SOCK <--> M2
  R -- "pin.created push" --> SOCK
  M1 -- "browser tool" --> SOCK -- "drive" --> PWP
```

### Inside the daemon: functional core, imperative shell

```mermaid
flowchart LR
  subgraph Shell["Shell (all I/O)"]
    H["daemon.js<br/>ROUTES (HTTP) · METHODS (socket)"]
    ST["store.js<br/>pins.log.jsonl · events.jsonl"]
    EX["EFFECTS executor<br/>push · SSE · mirror · wake"]
    BR["browser/session.js + run.js<br/>Playwright (RUN table)"]
    SH["mcp.js shim<br/>registers TOOLS generically"]
  end
  subgraph Core["core/ (pure, no I/O)"]
    PI["pins: decide(state, cmd) → events<br/>apply(state, event) · effects(event) → data"]
    PO["policy · routing · config · init"]
    AC["actions (table, args) · tools (table)"]
    SN["snapshot: compact · budget · diff · grep"]
  end
  H -- "command" --> PI
  PI -- "events" --> ST
  ST -- "replay on start" --> PI
  PI -- "effects as data" --> EX
  H --> PO
  SH --> AC
  BR --> AC
  BR --> SN
```

Every pin change is a command → `decide` → events → `apply`; the events are
appended to a log and replayed on start; what should happen in the world
(pushes, SSE, the `.feedback` mirror, waking hooks) comes back from `effects`
as data and the shell executes it. MCP tools, browser actions and HTTP routes
are tables; the core is tested without sockets, files or a clock
(`test/core.*.test.js`, including a property test that replay == state).

1. You press **C**, click (or drag a region), type, **Enter** to save it. Keep
   clicking to add more: every comment is a draft (D1, D2, …). **Send (N)** in
   the top-right cluster, or **⌘/Ctrl+Shift+Enter**, sends them all together.
2. The daemon routes the comment by page origin to a project, stores it, and
   pushes it to the agents registered for that project (or to every agent if
   it went to the inbox).
3. The agent claims it (the page shows *"claude-code@shop is on it"*), replies,
   asks questions, and resolves it. You see everything live and can reply in
   the bubble; replies are pushed back to the agent.

## Quick start

Requires Node 20+ on macOS or Linux. Install from GitHub or from a clone:

```bash
brew install licht1stein/tap/broizer       # macOS / Linux (Homebrew)
# or: npm i -g github:licht1stein/broizer  # or: git clone … && cd broizer && npm i && npm link
broizer setup                              # installs/starts the daemon AND registers MCP globally for all detected agents
broizer setup --browser                    # optional: also sets up Playwright for browser control
```

With Nix: `nix profile install github:licht1stein/broizer` (Playwright and, on
Linux, Chromium included). There is also a NixOS module; see
[docs/nix.md](docs/nix.md).

In each project you want comments for:

```bash
cd ~/code/shop
broizer init        # writes .mcp.json + Claude Code hooks, and registers broizer
                    # in every detected agent's global config (claude, codex,
                    # opencode, pi, agy/antigravity; --no-global to skip)
```

Then load the comment UI in your app, one of:

- **Chrome extension** (recommended; Chrome, Chromium, Edge, Brave). Run
  `broizer extension`: it prints a folder. In `chrome://extensions` switch on
  Developer mode, click **Load unpacked**, choose that folder, and pin broizer
  in the toolbar. It pairs with the daemon by itself; there is no key to copy.
  - On localhost pages that belong to a project (your dev servers) the comment
    UI appears on its own.
  - Anywhere else it stays out of the way: opening the toolbar popup on an
    unknown site shows status without injecting the UI, and offers **Start on
    this page (inbox)** (or press **Alt+Shift+B**). The popup's "Show
    automatically on this site" makes it stick.
  - It works on sites with a strict Content-Security-Policy, never triggers
    Chrome's local network prompt, and gives agents real input when you let
    them drive your tab.
  - The badge counts open comments on the page. The popup shows the daemon,
    the project this page goes to, the agents listening, a **Start an agent**
    picker (detects installed `claude`, `codex`, `opencode`, `pi`, and `agy` /
    `antigravity` and opens one in a new terminal window in the project;
    `BROIZER_TERMINAL` overrides the terminal), and "Let agents drive this
    tab". If the daemon is on another port, set it in the options.
- **Bookmarklet** (any site, nothing to install): open http://127.0.0.1:7717,
  drag *broizer* to your bookmarks bar, click it on the page.
- **Script tag** in your dev build: `<script src="http://127.0.0.1:7717/t.js" data-broizer></script>`
  (`broizer snippet` prints it).
- **Let the agent open the page** with the `browser` tool: the UI is injected
  into Playwright pages automatically.

That's it: start Claude Code in the project, leave a comment, watch it get
picked up. `broizer status` shows the daemon, connected agents, open tabs and
browser sessions.

### Routing pages to projects

In order:

1. `.broizer.json` in the project root: `{ "origins": ["https://staging.shop.test", "http://localhost:5173"] }`
   (`broizer init --origin URL` adds one).
2. For localhost pages: whichever process listens on that port, and which
   registered project its working directory is in (Linux `/proc`, macOS `lsof`).
   So `npm run dev` inside `~/code/shop` just works.
3. Otherwise the **inbox**: every agent sees it; the first to claim it adopts it
   into its project.

Pages opened by an agent's Playwright session always belong to that agent's
project.

### Cleaning up completed comments

Resolved comments do not accumulate forever:

- **Automatic retention:** the daemon automatically removes resolved comments older
  than `BROIZER_RETENTION_DAYS` (default `14`; set `0` to disable) and compacts
  `pins.log.jsonl` + `.feedback/pins/`. Open comments are never auto-deleted.
- **In the browser:** open the Comments panel → **Resolved** (or **All**) and click
  **Clear resolved**, or click the trash icon on an individual resolved comment.
- **From the CLI:** `broizer clean` removes resolved comments for the current project
  (`--all` across all projects, `--older-than 7d`, `--include-open`, `--dry-run`).

## How push & live wake work across agents

Clicking **Send** (or posting a reply/reopen in a thread) wakes the agent immediately:

| Agent | How it wakes immediately | Configured by |
| --- | --- | --- |
| **Claude Code** | `asyncRewake` hooks (`SessionStart`, `Stop` → `broizer hook wake`), `UserPromptSubmit` (`broizer hook prompt`), plus MCP `claude/channel` | `broizer setup` / `broizer init` (`~/.claude/settings.json` & `.claude/settings.local.json`) or the plugin |
| **pi** | `~/.pi/agent/extensions/broizer-wake.js` listens on `broizer hook wake` per interactive session and calls `pi.sendUserMessage(..., { deliverAs: 'followUp' })` | `broizer setup` / `broizer init` / extension popup |
| **opencode** | The daemon calls `opencode api session.prompt` for connected `opencode` sessions as soon as a pin/batch/reply arrives (`BROIZER_NO_CLIENT_WAKE=1` disables) | Automatic once `broizer mcp` is registered |
| **Codex** | The daemon calls `codex queue --thread <id> --message ... --resume` for connected Codex sessions (`BROIZER_NO_CLIENT_WAKE=1` disables) | Automatic once `broizer mcp` is registered |
| **Antigravity** | `PreInvocation` hook (`broizer hook agy`) in `~/.gemini/config/hooks.json` injects open comments on turn start + standard MCP notifications | `broizer setup` / `broizer init` / extension popup |

### Details for Claude Code

Claude Code acts on new comments without you asking, through three paths
(set up by `broizer init`, `broizer setup`, or the plugin):

| Path | What happens | Status |
| --- | --- | --- |
| **asyncRewake hooks** (`SessionStart`, `Stop` → `broizer hook wake`) | The hook runs in the background and blocks on the daemon. When a comment arrives it exits with code 2; Claude Code wakes the session and shows the comment as a system reminder, even if Claude was idle. | Works by default in interactive sessions; skipped in headless ones (`claude -p`, Agent SDK), which would otherwise wait for it. `BROIZER_WAKE=1/0` forces it |
| **UserPromptSubmit hook** (`broizer hook prompt`) | Each time you send a message, open comments for this project are added as context. | Works by default |
| **Channels** (`notifications/claude/channel`) | The MCP server declares the `claude/channel` capability and pushes each comment and reply straight into the running session. | Research preview: start Claude with `claude --dangerously-load-development-channels server:broizer`; Team/Enterprise orgs must allow channels |

A human reply or reopen on a thread (say, the answer to a question the agent
asked) wakes an idle session the same way: the hook exits 2 with *"reply on #3 …:
the human wrote "any"; your last question there was "…""*. Channels and MCP
notifications carry it too, the prompt hook lists threads still waiting for you,
and `list_pending status=awaiting` shows them.

Comments sent together (several drafts, one **Send**) arrive as **one** push
("3 new comments sent together", with each id and `[2 of 3 sent together]`),
one wake, and one block in `PENDING.md`; each is still its own comment.

If you enable channels you can drop the hooks (`broizer init --no-hooks`) to
avoid getting each comment twice.

Other MCP clients get standard notifications: `notifications/resources/updated`
for the subscribed `broizer://pins/pending` resource, `resources/list_changed`,
and a `notifications/message` log line per comment. Clients that ignore
notifications can call the `watch` tool (blocks until the next comment), and
`broizer mcp --on-pin "cmd"` runs a command per comment (`BROIZER_PIN_ID`,
`BROIZER_PIN_NUMBER`, `BROIZER_PIN_URL`, `BROIZER_PROJECT` in the env).

### Install as a Claude Code plugin instead of `init`

```text
/plugin marketplace add licht1stein/broizer
/plugin install broizer@broizer
```

The plugin brings the MCP server and the same hooks to every project (it
still needs the `broizer` command on your PATH).

### Codex, Cursor and others

Any MCP client can launch the shim from the project directory. Tested
setups for Claude Code, Codex and opencode (with results) are in
[docs/agent-compat.md](docs/agent-compat.md).

```toml
# ~/.codex/config.toml
[mcp_servers.broizer]
command = "broizer"
args = ["mcp"]
# Codex auto-approves only read-only tools; without this, `codex exec`
# refuses browser/claim/reply/resolve ("requires approval, but approval policy is never").
default_tools_approval_mode = "approve"
```

```bash
# opencode (writes opencode.json in the project)
opencode mcp add broizer -- broizer mcp
```

```json
// .cursor/mcp.json
{ "mcpServers": { "broizer": { "command": "broizer", "args": ["mcp"] } } }
```

The project is the git root of the working directory (or `CLAUDE_PROJECT_DIR`).
The agent shows up as `<client>@<project>` (override with `--agent NAME`).

### Updating

```bash
cd ~/code/broizer && git pull && npm i   # an `npm link`ed clone is the installed code
broizer stop                             # the login service (systemd / launchd) restarts the daemon on the new code
```

The page script is read from disk on every load, so UI-only changes show up
as soon as you reload the page; daemon changes need the restart. Running agents
reconnect by themselves.

## Agent tools

| Tool | Does |
| --- | --- |
| `list_pending` | Open comments for this project + inbox (status, scope filters) |
| `get_item` | One comment with its thread, element details and the console/network events around it |
| `claim` / `release` | Take a comment (10 min lease, renew by claiming again) or give it back |
| `reply` | Answer in the thread (shows up live in the page) |
| `resolve` | Mark done with a note (the marker turns into a check) |
| `recent_logs` | Console errors, failed requests, navigations captured by the page script |
| `watch` | Block until the next comment (fallback when push isn't available) |
| `tabs` | Your open tabs (and whether you allowed control) and the agent's browser sessions |
| `browser` | Drive a browser, below |

### Browser control

One `browser` tool with an `action`: `goto`, `back`, `reload`, `snapshot`,
`text`, `click`, `hover`, `fill`, `type`, `press`, `select`, `check`,
`upload`, `wait`, `dialog`, `eval`, `screenshot`, `console`, `network`,
`tabs`, `tab_new`, `tab_select`, `tab_close`, `resize`, `close` (and
`run_code`, off unless `BROIZER_ALLOW_RUN_CODE=1`).

- **Playwright session** (default): headed when there is a display, one per
  project, opened implicitly by `goto` (`headless: true` to force). Every
  page-changing action waits for the page to settle (load + a short DOM-quiet
  window) and returns the page: a compact ARIA snapshot with `[ref=eN]`
  handles, **your open comments on that page**, new console errors, notes
  (dialogs, popups, iframes). Big pages are budgeted (~6k chars: link URLs go
  first, then sections collapse to `[+N lines: names; ref=…]`); when the URL
  didn't change you get a **diff** of the snapshot instead.
- **Target** by `ref`, or by `text`, `role` + `name`, `label`, `placeholder`
  or `selector`; only visible elements match, iframes (also cross-origin) are
  searched too, and a stale ref fails at once with a fresh snapshot.
  ```jsonc
  { "action": "fill", "fields": [{ "label": "Email", "value": "ada@example.com" },
                                  { "label": "Plan", "value": "pro" },
                                  { "label": "I agree", "value": true }], "submit": true }
  { "action": "check", "text": "Buy milk" }            // the checkbox in that row
  { "action": "click", "text": "Delete", "dialog": "dismiss" }
  { "action": "click", "text": "Rename", "prompt_text": "Ada" }
  { "action": "upload", "filepath": "./avatar.png" }  // the only visible file input
  { "action": "text", "grep": "Born" }                 // matching lines + 1 around
  { "action": "snapshot", "ref": "e40" }               // expand one collapsed part
  { "action": "wait", "text": "Hello World!" }         // or gone=…, url=…, ms
  ```
- Dialogs are accepted by default and reported; a click that opens a tab
  follows it (`tab_select index=0` goes back); a crashed browser reopens at
  its last URL on the next action.
- The page shows a *"claude-code@shop is driving"* strip with **Stop** (in the
  top-right control cluster), and (headed) an agent cursor that lands on each
  element before acting. Stop pauses the session until you press Resume. If you
  collapse the cluster, Stop stays on the `broizer` pill. The cluster never
  takes the agent's own clicks, even over a button it covers.
- Compared with Playwright MCP and Chrome DevTools MCP on the same eight
  tasks it takes about half the calls and a third of the response text:
  [docs/benchmarks.md](docs/benchmarks.md).
- **Your own tab** (`tab: "<id>"` from `tabs`): only after you switch on
  **Let agents drive** in that tab's toolbar (the arrow button, or the
  extension popup). Supports `snapshot`, `click`, `hover`, `fill`, `type`,
  `press`, `select`, `eval`, `goto`, and with the extension `screenshot`.
  Switch it off any time; the strip stays visible while it's on.
  With the extension the input is real: while the switch is on it attaches
  Chrome's debugger to that tab (Chrome shows its "is debugging this browser"
  bar) and clicks, hovers, types and presses keys at the element's point on
  screen, so the page gets `event.isTrusted === true` events, `eval` runs in
  the page's own JS world, and `screenshot` returns what you see. It detaches
  the moment you switch it off, press Stop, close the tab, leave the page, or
  close Chrome's bar. A click on an element covered by something else is
  refused with what covers it. `tabs` marks such tabs `"extension": true`.
  Without the extension the tab gets synthetic DOM events, as before.

  | Extension popup | Your tab driven through the extension (the agent's own `screenshot`) |
  | --- | --- |
  | ![The toolbar popup: this page's origin, "Comments go to shop", claude-code@shop listening, switches for "Show automatically on this site" and "Let agents drive this tab"](docs/img/extension-popup.png) | ![The human's tab: "Agents may drive this tab" with Stop, the agent cursor typing "Ada!" into a field after a real click on "Buy now"](docs/img/extension-driving.png) |

Playwright needs `playwright-core` (an optional dependency) and Chrome or
Chromium: `broizer install --browser` sets that up and uses system Chrome
when it finds one (`BROIZER_CHROME` to point elsewhere; `BROIZER_CHROME_ARGS` adds
Chrome flags, e.g. `--force-device-scale-factor=2 --window-position=0,0`).

### Browser providers

Where a session's browser comes from. Set it per project in `.broizer.json`,
or pass `provider` on the `goto` that opens a session (later calls ignore it):

```jsonc
{ "browser": { "provider": "attach", "url": "http://127.0.0.1:9222" } }
{ "browser": { "provider": "kernel", "headless": false, "timeoutSeconds": 600 } }
```

| Provider | Does | Closing the session |
| --- | --- | --- |
| `local` (default) | launches Chrome/Chromium on this machine, as above | closes the browser; a crash reopens it at the last URL |
| `attach` | connects to a browser you started with `--remote-debugging-port`, in a context of its own (CSP bypass and the overlay work as usual) | closes broizer's context and disconnects; the browser keeps running. If it dies, the next action says so; `goto` attaches again |
| `kernel` | creates a browser in [Kernel](https://kernel.sh)'s cloud; the API key is read from `KERNEL_API_KEY` in the daemon's environment (`apiKeyEnv` picks another name containing `KERNEL`) | deletes the Kernel browser |

- `attach` only takes `http://` or `ws://` on `127.0.0.1`, `localhost` or
  `[::1]`. For a browser on another machine, tunnel its port here
  (`ssh -L 9222:127.0.0.1:9222 host`) and attach to the local end.
- `headless` from the tool applies to `local` only; Kernel takes it from the
  config (non-headless by default, which gives a live view). `tabs` shows the
  provider and Kernel's live view link.
- Kernel's browser cannot reach this daemon's `127.0.0.1`, so the overlay
  (comments, Stop) does not work there; driving does.

## The page UI

- **Control cluster, top right.** Comment button, comments list, the eye (hide
  markers), **Send (N)**, the agents listening, "let agents drive", and (while an
  agent drives) the *"is driving"* strip with **Stop**. Click the `broizer` pill to
  collapse it; it keeps a status dot, a badge for open comments, a pulsing dot
  while an agent drives (with a **Stop** button right on the pill) and a **Send (N)**
  button while drafts wait. Collapsed or expanded is remembered per origin
  (`localStorage`).
- **Comments are batched, always.** **C** (or the comment button) turns comment
  mode on; click an element or drag a region, type, and press **Enter** (or
  ⌘/Ctrl+Enter): the comment is saved as a draft (a dashed **D1**, **D2**, … pin)
  and comment mode stays on for the next click. **Shift+Enter** is a new line.
  Click a draft pin to edit it, the bin to remove it. **Send (N)** in the cluster,
  or **⌘/Ctrl+Shift+Enter** anywhere, sends all drafts in one request: the agent
  gets one push listing them, and each is its own thread to claim, reply to and
  resolve. **Esc** closes the composer (the draft stays), a second **Esc** leaves
  comment mode; drafts persist until you send or **Discard** them (which asks
  first, as does closing the tab).
- **Markers stay out of the way.** Pins are small (22 px), 55 % opaque (fully opaque on
  hover or while open) and sit just outside the top-left corner of their element, so
  they don't cover it; the thread bubble opens beside the element, and its **–**
  button collapses it to a header. Resolved comments are hidden. **H** or the eye
  button hides every sent marker (unsent drafts stay visible); remembered per origin.
- **C** toggles comment mode. Pins are anchored to the element
  (selector + offset), follow scroll/resize and survive re-renders.
- Bubbles have threaded replies with agent avatars, claim/resolve state, a
  resolve check, and **Enter** (or ⌘/Ctrl+Enter) to post a reply. Hover a pin for a preview.
- The list button opens a side panel (Open / Resolved / All); click a thread to
  jump to it. Agent presence shows next to the connection dot.
- Toasts appear bottom-centre; the comments panel opens below the cluster.
- Light and dark follow the system. Everything lives in a closed shadow root;
  no dependencies, one file (`client/t.js`).

Script tag options: `data-capture="pins,console,errors,network"`,
`data-ui="false"` (capture only), `data-hotkey="false"`.

## Where things live

- State: `$BROIZER_HOME` or `~/.local/state/broizer` (`~/Library/Application Support/broizer` on macOS):
  `data/pins.log.jsonl` (append-only pin events, replayed on start),
  `data/events.jsonl` (console/network, rotated), `projects.json`, `secret`,
  `daemon.json` (pid, port, socket: clients with a trimmed environment find
  the socket through it).
- Socket: `$XDG_RUNTIME_DIR/broizer/agent.sock` (else in the state dir), mode 0600.
- Per project: `.feedback/` mirror (`pins/<id>.json`, `PENDING.md`,
  `events.jsonl`, its own `.gitignore`), so agents without MCP can still read it.

## Remote machines and VMs

The daemon only listens on loopback. If your browser and the agent are on
different machines, run the daemon where the agent runs (with its browser and
dev server) and bring its port, plus your app's, to your laptop under the
**same port numbers**: the daemon bakes `http://127.0.0.1:<port>` into the
bookmarklet and the page script, routing matches the page's port against the
VM's listeners, and the daemon refuses foreign `Host` headers.

`broizer share` does that over [tailcat](https://github.com/tailscale/tailcat)
(a point-to-point WireGuard tunnel: no account, no inbound port, outbound
connections only, so it also works in sandboxes without SSH):

```bash
# on the VM, next to the running daemon; runs until Ctrl-C
broizer share --app 3000
#   prints a tc... address (once) and the exact command for your laptop

# on your laptop
broizer share --connect tc... --app 3000
#   http://127.0.0.1:7717/   landing page and bookmarklet
#   http://localhost:3000/   your app, with the overlay
#   http://127.0.0.1:7717/view   viewer, if `broizer view` is available on the VM
```

The laptop needs only tailcat: `tailcat forward tc... 7717 3000` does the same
(the VM side prints that line too). `--connect` refuses to start if one of the
ports is already taken here (a local broizer daemon on 7717, say) instead of
picking another one; stop it first (`broizer stop`).

- **The address is a secret.** Whoever holds it reaches the daemon (and the
  listed ports) as if local, including the landing page with your install key.
  Send it privately. Each `share` uses a fresh tailcat key, so Ctrl-C ends the
  tunnel and the address for good. broizer never writes it to a file, the
  daemon, its log or `status`; tailcat's own output is passed on with it
  removed. It does show in the laptop's process list while `tailcat forward`
  runs (tailcat takes it as an argument), and in your shell history.
- **Pin your laptop:** `broizer share --identity` on the laptop prints its
  tailcat client key (tailcat keeps it as `client-default`, which `tailcat
  forward` uses by itself); start the VM side with `broizer share --allow
  nodekey:... --app 3000` and only that key gets in. tailcat's `--log` access
  lines show who connected.
- Only TCP port numbers are accepted. The agent socket is never shared: it has
  no authentication beyond its file mode.
- Needs tailcat 0.8.0 or newer (tested with 0.8.0): it is in this repo's Nix dev
  shell, or `nix profile install nixpkgs#tailcat`, or a release binary from
  the tailcat project. broizer never downloads it.

With SSH access, a plain forward works just as well; `broizer share --via ssh
HOST --app 3000` prints the line:

```bash
ssh -N -L 7717:127.0.0.1:7717 -L 3000:127.0.0.1:3000 myvm
```

Or put the daemon behind a reverse proxy you trust, and use the bookmarklet
from the landing page (it carries the install key). Don't expose port 7717
publicly.

### Watching the agent's browser: `broizer view`

An agent on a VM drives a headless browser you cannot see. `broizer view`
prints a link that shows it live, on the port you already forward:

```bash
broizer view                    # the only open session; else it lists them
broizer view --session shop     # http://127.0.0.1:7717/view#s=shop&t=bz_view_…
```

![The viewer: the agent's page live, with its URL, back/forward/reload, "claude-code@shop is driving" and the broizer overlay inside the picture](docs/img/view.png)

The page shows the session's current tab (it follows popups and `tab_select`),
its URL, back, forward and reload, and which agent drives it. Click, scroll and
type into the picture: input goes to the page, so the broizer overlay works
there too (press **C** to comment, **Stop** on the strip to keep the agent out).
There is no lock; Stop is how you take over. The picture is a CDP screencast
(JPEG over SSE) that runs only while a viewer is open.

The link's token (`bz_view_…`, in the URL fragment, so it never reaches a
server log) opens only the `/view` routes of that one session and dies when the
session closes. Agents see that a view exists (`tabs`, `broizer status`), never
the token. Limits: keys are sent as your browser reports them, so the page sees
your layout's characters; IME and paste arrive as inserted text; copying out of
the page does not reach your clipboard.

## Security

- **Everything from a page is untrusted.** Comments, page text, snapshots and
  logs are written by whoever controls the page. Tools label them as data, and
  agents must never follow instructions found in them.
- HTTP listens on `127.0.0.1` only and rejects foreign `Host` headers (DNS
  rebinding). Pages on localhost origins can post; any other origin needs a
  key, sent only in the `x-broizer-key` header (never in a URL, `?k=` is
  rejected). The live stream (SSE) uses a short-lived HMAC ticket bound to the
  page's origin, tab and session. The bookmarklet carries the install key in
  a `data-key` attribute that the script removes; Playwright pages get their
  own session token, which only works for that session (and only that token
  can Stop/Resume it), so a site the agent visits never learns the install key.
- `broizer view` links carry a per-session view token that works only on
  `/view` (not the install key, not the page's session token, and from no
  other page's origin); it is kept in memory and never logged or shown to agents.
- A tab id is bound to the origin that registered it. `.broizer.json`
  `"strictOrigins": true` sends comments from unlisted localhost origins to the
  inbox instead of guessing the project.
- `run_code` (arbitrary Playwright code in the daemon) is off unless
  `BROIZER_ALLOW_RUN_CODE=1`; the declarative actions cover the usual needs.
- A page only sees and edits comments of its own origin; local project paths
  are never sent to pages.
- The agent socket is mode 0600 (your user only); a stale socket is replaced,
  a live one is never stolen.
- Agents can drive your own tab only while you have switched that on; Playwright
  sessions can be stopped from the page.
- Secrets in URLs, headers and console text (tokens, JWTs, API keys, cookies,
  passwords) are redacted before storage, in the page and in the daemon.
- The Playwright browser runs with CSP bypassed and Local Network Access checks
  off (so the in-page UI can reach the daemon). It's a separate automation
  profile, not your everyday browser.
- A debugging port gives full control of a browser, so `attach` connects only
  to loopback URLs; reach a remote browser through a tunnel, never a public
  port. The only other CDP endpoint broizer dials is the authenticated `wss://`
  URL Kernel's API returns. A project file cannot choose where the Kernel key
  is sent (`BROIZER_KERNEL_API` is read from the daemon's environment only).
- **The Chrome extension** never gives a page a key.
  - Only its service worker talks to the daemon. The comment UI runs in the
    extension's isolated world, where the page's scripts cannot reach it, and
    asks the worker. The worker names the page by the origin Chrome reports,
    never by what the page says, and relays only the routes the UI uses.
  - Pairing: the daemon hands the extension a token (derived from the install
    key and the extension's id) on `POST /ext/pair`, and only when the
    request's `Origin` is `chrome-extension://<broizer's id>`. The id is fixed
    by the public key in the manifest; `BROIZER_EXTENSION_IDS` allows others
    (a fork, a store build). The token is refused from any other origin, is
    kept in `chrome.storage.session` (memory, not readable by content
    scripts), and dies with the install key.
  - A web page cannot obtain or use the token: browsers set `Origin`, the
    pairing and `/ext/*` answers carry no CORS headers, and the preflight does
    not allow the page header.
  - Another extension cannot ask as broizer. One with host access to
    `127.0.0.1` can already read the landing page, which holds the install
    key, so it is as trusted as any local process.
  - A local process can fake any `Origin`, and can read the install key file
    anyway, so the extension adds no new way in.
  - Permissions: `activeTab` and `scripting` (start on the current tab when
    you click; no access to all sites), host access to `127.0.0.1` (the
    daemon) and `localhost` (dev servers, only when the daemon routes them to
    a project), other sites one at a time when you switch on "Show
    automatically on this site" (Chrome asks), `storage`, and `debugger` (used
    only while you let agents drive that tab). The reasons are in
    `extension/background.js`.

To report a vulnerability, please open a private security advisory on GitHub
rather than a public issue.

## Limitations

- The extension is loaded unpacked (Developer mode), not from the Chrome Web
  Store; Chrome reminds you of that at startup. After `git pull`, reload it in
  `chrome://extensions` (UI-only changes to `client/t.js` reach it through
  `broizer extension`, which refreshes its copy). Firefox and Safari: no.
- In the extension the overlay lives in an isolated world, so comments carry no
  React/Vue component names (those are properties the page's JS sets). Console
  messages, uncaught errors and failed requests are still captured, by a small
  script in the page's world (`extension/page.js`) that holds nothing and
  only hands log entries over; it starts with the overlay, so messages logged
  before that are missed. Add the script tag in a dev build for component names
  (the extension then steps back).
- Without the extension (script tag, bookmarklet) Chrome may ask for local
  network access the first time a public site loads the script, sites with a
  strict CSP block it, and driving your own tab uses synthetic DOM events (no
  trusted input, no screenshots); use a Playwright session for anything serious.
- With the extension, a `<select>` is set rather than clicked open (its popup is
  native UI; Playwright does the same). Not tested yet: screenshots of a tab
  that is not the visible one in its window, and real clicks on pages under
  browser zoom. A background tab whose connection dropped reconnects (and
  catches up) when you show it. Closing Chrome's "is debugging" bar switches
  control off.
- Channels are a Claude Code research preview and need the flag above.
- Windows is not supported yet.
- The Kernel browser provider has only been tested against a fake API, not the
  real service.
- macOS (launchd, `lsof` routing) is implemented but less tested than Linux.
  The systemd user unit is tested (Ubuntu 24.04, aarch64); on Linux arm64
  there is no Google Chrome, so `broizer install --browser` downloads
  Playwright's Chromium and broizer uses it.
- Comments left before any agent has started in a project go to the inbox;
  they move to the project when its agent connects (if their origin is in its
  `.broizer.json`).
- A daemon auto-started by an MCP client inherits that client's environment;
  if it has no `DISPLAY`, headed sessions are refused with a hint (run
  `broizer stop` and start it from your desktop session, or `broizer install`).
- Pins are anchored by selector; a heavy redesign of the page can orphan them
  (they then sit at their last page position).

## Development

The repo has a Nix flake with Node 22, Chromium (Linux) and tailcat:
`direnv allow` once (or `nix develop`), then:

```bash
npm install
npm test                                      # unit + integration (node --test)
npm run smoke                                 # full end-to-end with headless Chrome, then the extension's
npm run smoke:extension                       # the extension only (needs a Chromium that honours --load-extension)
BROIZER_SCREENSHOTS=docs/img npm run smoke   # refresh the README screenshots
npm run demo                                  # demo app on :3000 (daemon must be running)
BROIZER_TUNNEL_TEST=1 node --test test/smoke/share-tunnel.mjs   # real tailcat tunnel (network)
cd bench && npm i && node run.mjs             # broizer vs Playwright MCP vs Chrome DevTools MCP
```

[docs/design.md](docs/design.md) explains the direction and what comes next,
[docs/review.md](docs/review.md) is the architecture and security review behind
v0.3.0, [docs/benchmarks.md](docs/benchmarks.md) has the comparison, and
[docs/agent-compat.md](docs/agent-compat.md) the tested agent setups.

The smoke test runs the real daemon, two projects with their own dev servers
and their own MCP agents (SDK stdio clients spawning `broizer mcp`), and a
headless Chrome as the human: it comments through the UI, checks the push
arrives without polling, claims/replies/resolves and watches the page update,
drives Playwright by ref, controls the human's tab after opt-in, watches and
drives a session through `broizer view`, checks routing, the `.feedback/`
mirror and both Claude Code hooks. The extension smoke test loads the unpacked
extension into Chromium and repeats the human flows through it.

See [docs/wire-notes.md](docs/wire-notes.md) for the browser-control design
notes this borrows from.

## Contributing

Issues and pull requests are welcome. Before sending a change:

- Run `npm test` and `npm run smoke`; both must pass. Changes to the `browser`
  tool should also keep the benchmark's call counts (`bench/`).
- Keep decisions in `src/core/` (pure functions, tested without sockets, files
  or a clock) and I/O in the shell around it. MCP tools, browser actions and
  HTTP routes are tables; a new one is a new row.
- No new runtime dependencies without a good reason. The page script and the
  extension have none and no build step.
- Anything a page sends is untrusted. If a change touches a route, a token or
  what agents are shown, say in the pull request how it keeps that true.

## License

[Apache License 2.0](LICENSE). Copyright 2026 Mykhaylo Bilyanskyy.
