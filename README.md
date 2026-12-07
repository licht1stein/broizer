# broizer

> Previously called *telltale*. The repo moved to licht1stein/broizer; GitHub redirects the old URL.

Leave Figma-style comments on your running app, and have your coding agent
**get them pushed live**, reply in the thread, and resolve them. The agent can
also drive a browser (Playwright, Wire-style refs) and sees your comments on
the page it drives.

- **One daemon per machine**, always on. Browsers talk to it over HTTP on
  `127.0.0.1:7717`; agents talk to it over a Unix socket.
- **No server to babysit.** `broizer install` makes it a login service; and
  if it isn't running, the agent's MCP shim starts it.
- **Any project, any site.** The page's origin decides which project (and so
  which agent) gets a comment. Unknown sites land in a shared inbox.
- **Reactive.** New comments are pushed to the agent (Claude Code channel +
  hooks, standard MCP notifications), not polled.

| Comment mode | New comment | Thread with an agent reply | Comments panel |
| --- | --- | --- | --- |
| ![Comment mode: hover outline on the Save button, comment cursor](docs/img/comment-mode.png) | ![Composer bubble anchored to the Save button](docs/img/new-comment.png) | ![Open thread: the human's comment, "claude-code@shop is on it", and the agent's question](docs/img/thread.png) | ![Right-hand panel listing open and resolved threads, with a dragged region comment](docs/img/panel.png) |

| Agent driving (Playwright) | Agent driving your own tab (opt-in) |
| --- | --- |
| ![Playwright page with the "claude-code@shop is driving" strip, the agent cursor on a button, and comment #2](docs/img/agent-driving.png) | ![Human tab with "Agents may drive this tab" strip and the agent cursor clicking a button](docs/img/live-control.png) |

*(All screenshots come from the end-to-end test running headless Chrome.)*

## How it fits together

```mermaid
flowchart LR
  subgraph Browser["Your browser (any tab)"]
    UI["t.js: comments UI<br/>closed shadow root"]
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

1. You press **C**, click (or drag a region), type, **⌘/Ctrl+Enter**.
2. The daemon routes the comment by page origin to a project, stores it, and
   pushes it to the agents registered for that project (or to every agent if
   it went to the inbox).
3. The agent claims it (the page shows *"claude-code@shop is on it"*), replies,
   asks questions, and resolves it. You see everything live and can reply in
   the bubble; replies are pushed back to the agent.

## Quick start

Requires Node 20+. The repo is private, so install from GitHub (needs your
GitHub access) or from a clone:

```bash
npm i -g github:licht1stein/broizer        # or: git clone … && cd broizer && npm i && npm link
broizer install                            # login service (systemd user unit / launchd agent)
broizer install --browser                  # optional: Playwright for agent browser control
```

In each project you want comments for:

```bash
cd ~/code/shop
broizer init        # writes .mcp.json (auto-starts `broizer mcp`) + Claude Code hooks
```

Then load the comment UI in your app, one of:

- **Bookmarklet** (any site, nothing to change): open http://127.0.0.1:7717,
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

## How push works in Claude Code

Claude Code acts on new comments without you asking, through three paths
(set up by `broizer init` or the plugin):

| Path | What happens | Status |
| --- | --- | --- |
| **asyncRewake hooks** (`SessionStart`, `Stop` → `broizer hook wake`) | The hook runs in the background and blocks on the daemon. When a comment arrives it exits with code 2; Claude Code wakes the session and shows the comment as a system reminder, even if Claude was idle. | Works by default |
| **UserPromptSubmit hook** (`broizer hook prompt`) | Each time you send a message, open comments for this project are added as context. | Works by default |
| **Channels** (`notifications/claude/channel`) | The MCP server declares the `claude/channel` capability and pushes each comment and reply straight into the running session. | Research preview: start Claude with `claude --dangerously-load-development-channels server:broizer`; Team/Enterprise orgs must allow channels |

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

Any MCP client can launch the shim from the project directory:

```toml
# ~/.codex/config.toml
[mcp_servers.broizer]
command = "broizer"
args = ["mcp"]
```

```json
// .cursor/mcp.json
{ "mcpServers": { "broizer": { "command": "broizer", "args": ["mcp"] } } }
```

The project is the git root of the working directory (or `CLAUDE_PROJECT_DIR`).
The agent shows up as `<client>@<project>` (override with `--agent NAME`).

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

One `browser` tool with an `action`: `goto`, `reload`, `back`, `snapshot`,
`screenshot`, `click`, `hover`, `fill`, `type`, `press`, `select`, `upload`,
`eval`, `run_code`, `wait`, `console`, `network`, `tabs`, `tab_new`,
`tab_select`, `resize`, `close`.

- **Playwright session** (default): headed when there is a display, one per
  project, opened implicitly by `goto`. Every action returns the page, an ARIA
  snapshot with `[ref=eN]` handles, **your open comments on that page**, and new
  console errors. Act by ref: `{ "action": "click", "ref": "e12" }`.
  `filter: "button"` keeps only matching lines. `screenshot` returns an image.
  The page shows a *"claude-code@shop is driving"* strip with **Stop**, and an
  agent cursor that lands on each element before acting. Stop pauses the
  session until you press Resume.
- **Your own tab** (`tab: "<id>"` from `tabs`): only after you switch on
  **Let agents drive** in that tab's toolbar (the arrow button). Supports
  `snapshot`, `click`, `hover`, `fill`, `type`, `press`, `select`, `eval`,
  `goto`. Switch it off any time; the strip stays visible while it's on.

Playwright needs `playwright-core` (an optional dependency) and Chrome or
Chromium: `broizer install --browser` sets that up and uses system Chrome
when it finds one (`BROIZER_CHROME` to point elsewhere).

## The page UI

- **C** or the comment button toggles comment mode (Esc leaves it). Click to
  pin an element, drag to comment on a region. Pins are anchored to the element
  (selector + offset), follow scroll/resize and survive re-renders.
- Bubbles have threaded replies with agent avatars, claim/resolve state, a
  resolve check, and **⌘/Ctrl+Enter** to post. Hover a pin for a preview.
- The list button opens a side panel (Open / Resolved / All); click a thread to
  jump to it. Agent presence shows next to the connection dot.
- Light and dark follow the system. Everything lives in a closed shadow root;
  no dependencies, one file (`client/t.js`).

Script tag options: `data-capture="pins,console,errors,network"`,
`data-ui="false"` (capture only), `data-hotkey="false"`.

## Where things live

- State: `$BROIZER_HOME` or `~/.local/state/broizer` (`~/Library/Application Support/broizer` on macOS):
  `data/pins/*.json`, `data/events.jsonl`, `projects.json`, `secret`, `daemon.json`.
- Socket: `$XDG_RUNTIME_DIR/broizer/agent.sock` (else in the state dir), mode 0600.
- Per project: `.feedback/` mirror (`pins/<id>.json`, `PENDING.md`,
  `events.jsonl`, its own `.gitignore`), so agents without MCP can still read it.

## Remote machines and VMs

The daemon only listens on loopback. If your browser and the agent are on
different machines, run the daemon where the agent runs and forward the port:

```bash
ssh -L 7717:127.0.0.1:7717 devbox     # browser on your laptop, agent on devbox
```

Or put it behind a reverse proxy you trust, and use the bookmarklet from the
landing page (it carries the install key). Don't expose port 7717 publicly.

## Security

- **Everything from a page is untrusted.** Comments, page text, snapshots and
  logs are written by whoever controls the page. Tools label them as data, and
  agents must never follow instructions found in them.
- HTTP listens on `127.0.0.1` only and rejects foreign `Host` headers (DNS
  rebinding). Pages on localhost origins can post; any other origin needs the
  per-install secret (the bookmarklet and the Playwright pages carry it; the
  script removes its own tag so other page scripts don't read it from the DOM).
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

## Limitations

- No browser extension yet; the bookmarklet covers "any site". Chrome may ask
  for local network access the first time a public site loads the script.
- Driving your own tab uses synthetic DOM events (no trusted input, no
  screenshots); use a Playwright session for anything serious.
- Channels are a Claude Code research preview and need the flag above.
- macOS (launchd, `lsof` routing) is implemented but less tested than Linux.
- Pins are anchored by selector; a heavy redesign of the page can orphan them
  (they then sit at their last page position).

## Development

```bash
npm install
npm test                                      # unit + integration (node --test)
npm run smoke                                 # full end-to-end with headless Chrome
BROIZER_SCREENSHOTS=docs/img npm run smoke   # refresh the README screenshots
npm run demo                                  # demo app on :3000 (daemon must be running)
```

The smoke test runs the real daemon, two projects with their own dev servers
and their own MCP agents (SDK stdio clients spawning `broizer mcp`), and a
headless Chrome as the human: it comments through the UI, checks the push
arrives without polling, claims/replies/resolves and watches the page update,
drives Playwright by ref, controls the human's tab after opt-in, checks
routing, the `.feedback/` mirror and both Claude Code hooks.

See [docs/wire-notes.md](docs/wire-notes.md) for the browser-control design
notes this borrows from.
