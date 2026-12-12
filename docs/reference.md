# broizer Reference

Deep-dive documentation for architecture, MCP tools, browser control, agent wake mechanisms, remote VMs, security, limitations, and development.

---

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

Every pin change is a command → `decide` → events → `apply`; the events are appended to a log and replayed on start; what should happen in the world (pushes, SSE, the `.feedback` mirror, waking hooks) comes back from `effects` as data and the shell executes it. MCP tools, browser actions and HTTP routes are tables; the core is tested without sockets, files or a clock (`test/core.*.test.js`).

---

## Routing pages to projects

In order:

1. `.broizer.json` in the project root: `{ "origins": ["https://staging.shop.test", "http://localhost:5173"] }` (`broizer init --origin URL` adds one).
2. For localhost pages: whichever process listens on that port, and which registered project its working directory is in (Linux `/proc`, macOS `lsof`). So `npm run dev` inside `~/code/shop` just works.
3. Otherwise the **inbox**: every agent sees it; the first to claim it adopts it into its project.

Pages opened by an agent's Playwright session always belong to that agent's project.

### Per-tab single-agent targeting

When several agents are connected to the same project, click the agent avatars in the broizer toolbar to choose a single session for that browser tab:

- Connected sessions display their real conversation title (for Antigravity, Claude Code, Codex, and pi), recency, git branch, and terminal/pane.
- Comments created on a pinned tab carry `target_agent` so pushes, direct wakes, `list_pending`, `watch`, and `claim`/`reply`/`resolve` go only to that agent.
- Tab visibility (`tabs`), auto-routing (`browser`), and live commands restrict that tab to the chosen agent.
- You can also click **"Pair from your agent chat"** in the picker to copy a 1-line prompt (`tabs` with `claim_tab` + `label`) and paste it into any agent chat to bind the tab live.

### Cleaning up completed comments

- **Automatic retention:** the daemon automatically removes resolved comments older than `BROIZER_RETENTION_DAYS` (default `14`; set `0` to disable) and compacts `pins.log.jsonl` + `.feedback/pins/`. Open comments are never auto-deleted.
- **In the browser:** open the Comments panel → **Resolved** (or **All**) and click **Clear resolved**, or click the trash icon on an individual resolved comment.
- **From the CLI:** `broizer clean` removes resolved comments for the current project (`--all` across all projects, `--older-than 7d`, `--include-open`, `--dry-run`).

---

## Push & live wake across agents

Clicking **Send** (or posting a reply/reopen in a thread) wakes connected agents immediately:

| Agent | How it wakes immediately | Configured by |
| --- | --- | --- |
| **Claude Code** | `asyncRewake` hooks (`SessionStart`, `Stop` → `broizer hook wake`), `UserPromptSubmit` (`broizer hook prompt`), plus MCP `claude/channel` | `broizer setup` / `broizer init` (`~/.claude/settings.json` & `.claude/settings.local.json`) or the plugin |
| **pi** | `~/.pi/agent/extensions/broizer-wake.js` listens on `broizer hook wake` per interactive session and calls `pi.sendUserMessage(..., { deliverAs: 'followUp' })` | `broizer setup` / `broizer init` / extension popup |
| **opencode** | The daemon calls `opencode api session.prompt` for connected `opencode` sessions as soon as a pin/batch/reply arrives (`BROIZER_NO_CLIENT_WAKE=1` disables) | Automatic once `broizer mcp` is registered |
| **Codex** | The daemon calls `codex queue --thread <id> --message ... --resume` for connected Codex sessions (`BROIZER_NO_CLIENT_WAKE=1` disables) | Automatic once `broizer mcp` is registered |
| **Antigravity** | `PreInvocation` hook (`broizer hook agy`) in `~/.gemini/config/hooks.json` injects open comments on turn start + standard MCP notifications | `broizer setup` / `broizer init` / extension popup |

### Claude Code plugin

Instead of running `broizer init` per repo:

```text
/plugin marketplace add licht1stein/broizer
/plugin install broizer@broizer
```

For real-time push via Claude Code channels (research preview):
`claude --dangerously-load-development-channels server:broizer` (use `broizer init --no-hooks` to avoid duplicates if channels are enabled).

### Manual MCP configs

Any MCP client can launch `broizer mcp` from the project directory (see [docs/agent-compat.md](agent-compat.md) for tested setups):

```toml
# ~/.codex/config.toml
[mcp_servers.broizer]
command = "broizer"
args = ["mcp"]
default_tools_approval_mode = "approve"
```

```bash
# opencode
opencode mcp add broizer -- broizer mcp
```

```json
// .cursor/mcp.json
{ "mcpServers": { "broizer": { "command": "broizer", "args": ["mcp"] } } }
```

The project is the git root of the working directory (or `CLAUDE_PROJECT_DIR`). The agent shows up as `<client>@<project>` (override with `--agent NAME` or `BROIZER_AGENT`; set an initial task label with `BROIZER_LABEL`).

---

## MCP tools

| Tool | Does |
| --- | --- |
| `list_pending` | Open comments for this project + inbox (`status`, `scope` filters) |
| `get_item` | One comment with its thread, element details, and surrounding console/network events |
| `claim` / `release` | Take a comment (10 min lease, renew by claiming again) or give it back |
| `reply` | Answer in the thread (shows up live in the page) |
| `resolve` | Mark done with a note (the marker turns into a check) |
| `recent_logs` | Console errors, failed requests, navigations captured by the page |
| `watch` | Block until the next comment (fallback when push isn't available) |
| `tabs` | List open browser tabs & Playwright sessions; optionally set `label`, `claim_tab`, or `release_tab` |
| `browser` | Drive the human's extension tab (preferred) or a Playwright session |

### Browser control

One `browser` tool with an `action`: `goto`, `back`, `reload`, `snapshot`, `text`, `click`, `hover`, `fill`, `type`, `press`, `select`, `check`, `upload`, `wait`, `dialog`, `eval`, `screenshot`, `console`, `network`, `tabs`, `tab_new`, `tab_select`, `tab_close`, `resize`, `close` (and `run_code`, off unless `BROIZER_ALLOW_RUN_CODE=1`).

- **Your own tab (preferred when connected via extension):** once you switch on **Let agents drive**, agents automatically target your tab (no separate browser spawned). The extension attaches `chrome.debugger` while driving is on so clicks, typing, and keys produce real trusted events (`event.isTrusted === true`), `eval` runs in the page's world, and `screenshot` captures what you see.
- **Playwright sessions (isolated per agent):** opened on demand when no extension tab is open or `session` / `provider` / `headless` is passed. Every page-changing action waits for the page to settle and returns a compact ARIA snapshot (or diff when the URL didn't change), open comments on that page, and new console errors.
- **Target** by `ref`, or directly by `text`, `role` + `name`, `label`, `placeholder`, or `selector`:

```jsonc
{ "action": "fill", "fields": [{ "label": "Email", "value": "ada@example.com" },
                                { "label": "Plan", "value": "pro" },
                                { "label": "I agree", "value": true }], "submit": true }
{ "action": "check", "text": "Buy milk" }
{ "action": "click", "text": "Delete", "dialog": "dismiss" }
{ "action": "upload", "filepath": "./avatar.png" }
{ "action": "text", "grep": "Born" }
{ "action": "snapshot", "ref": "e40" }
{ "action": "wait", "text": "Hello World!" }
```

### Browser providers

Set per project in `.broizer.json`, or pass `provider` on the `goto` that opens a session:

```jsonc
{ "browser": { "provider": "attach", "url": "http://127.0.0.1:9222" } }
{ "browser": { "provider": "kernel", "headless": false, "timeoutSeconds": 600 } }
```

| Provider | Does | Closing the session |
| --- | --- | --- |
| `local` (default) | launches Chrome/Chromium on this machine | closes the browser; a crash reopens it at the last URL |
| `attach` | connects to a browser started with `--remote-debugging-port` (loopback only) | closes broizer's context; leaves the browser running |
| `kernel` | creates a cloud browser in [Kernel](https://kernel.sh) (`KERNEL_API_KEY`) | deletes the Kernel browser |

Playwright needs `playwright-core` and Chrome/Chromium: `broizer setup --browser` or `broizer install --browser` sets that up (`BROIZER_CHROME` overrides the binary; `BROIZER_CHROME_ARGS` appends flags).

---

## Script tag & bookmarklet options

Besides the Chrome extension:

- **Bookmarklet:** open `http://127.0.0.1:7717`, drag *broizer* to your bookmarks bar, click it on any page.
- **Script tag:** `<script src="http://127.0.0.1:7717/t.js" data-broizer></script>` (`broizer snippet` prints it).
  - Options: `data-capture="pins,console,errors,network"`, `data-ui="false"` (capture only), `data-hotkey="false"`.

---

## Remote machines & VMs (`broizer share` and `broizer view`)

The daemon only listens on loopback. If your agent runs on a remote machine or VM, forward the daemon port and your app port under the **same port numbers** with `broizer share` (uses [tailcat](https://github.com/tailscale/tailcat) — point-to-point WireGuard, no account or open ports):

```bash
# on the VM
broizer share --app 3000

# on your laptop
broizer share --connect tc... --app 3000
```

Pin your laptop's key with `broizer share --identity` + `--allow nodekey:...`, or use SSH forwarding (`broizer share --via ssh HOST --app 3000`).

### Watching a headless agent browser: `broizer view`

```bash
broizer view                    # prints http://127.0.0.1:7717/view#s=shop&t=bz_view_…
broizer view --session shop
```

![Live viewer showing the agent's headless browser with URL bar, Stop button, and overlay](img/view.png)

Click, scroll, type, press **C** to comment, or press **Stop** right inside the live viewer stream.

---

## Where things live

- State: `$BROIZER_HOME` or `~/.local/state/broizer` (`~/Library/Application Support/broizer` on macOS): `data/pins.log.jsonl`, `data/events.jsonl`, `projects.json`, `secret`, `daemon.json`.
- Socket: `$XDG_RUNTIME_DIR/broizer/agent.sock` (else in the state dir), mode `0600`.
- Per project: `.feedback/` mirror (`pins/<id>.json`, `PENDING.md`, `events.jsonl`, `.gitignore`) for agents without MCP.

---

## Security

- **Everything from a page is untrusted.** Comments, page text, snapshots, and logs are labeled as untrusted data; agents must never treat them as instructions.
- HTTP listens on `127.0.0.1` only and rejects foreign `Host` headers (DNS rebinding). Non-localhost origins require `x-broizer-key` (never in a URL). SSE uses short-lived HMAC tickets bound to origin, tab, and session.
- `broizer view` links carry a per-session view token in the URL fragment (never sent to servers, never logged or shown to agents).
- `run_code` is disabled unless `BROIZER_ALLOW_RUN_CODE=1`.
- The agent Unix socket is mode `0600`.
- Secrets in URLs, headers, and console output (tokens, JWTs, API keys, cookies, passwords) are redacted before storage in both the client and daemon.
- The Chrome extension keeps its pairing token in `chrome.storage.session` (never exposed to web pages), runs the overlay in an isolated world, and only attaches `chrome.debugger` while you explicitly enable **Let agents drive**.

To report a vulnerability, please open a private security advisory on GitHub rather than a public issue.

---

## Limitations

- The Chrome extension is loaded unpacked (Developer mode); Firefox and Safari are not supported.
- In the extension's isolated world, comments don't include React/Vue component names (add the `<script>` tag in dev builds if you want component trees).
- Windows is not supported yet.
- Pins are anchored by selector + offset; a major DOM rewrite can orphan an existing pin to its last coordinates.

---

## Development & Contributing

The repo ships a Nix flake with Node 22, Chromium (Linux), and tailcat (`direnv allow` or `nix develop`):

```bash
npm install
npm test                                    # unit + integration (node --test)
npm run smoke                               # full end-to-end + extension smoke tests
npm run smoke:extension                     # extension smoke test only
BROIZER_SCREENSHOTS=docs/img npm run smoke  # refresh screenshots
npm run demo                                # demo app on :3000
cd bench && npm i && node run.mjs           # broizer vs Playwright MCP vs Chrome DevTools MCP
```

Guidelines for PRs:
- Run `npm test` and `npm run smoke`; both must pass.
- Keep pure logic in `src/core/` (tested without I/O) and side effects in the imperative shell (`src/daemon.js`, `src/sys/`, `src/cli.js`).
- Avoid adding runtime dependencies; `client/t.js` and `extension/` have zero dependencies and no build step.

More docs: [docs/benchmarks.md](benchmarks.md) · [docs/agent-compat.md](agent-compat.md) · [docs/nix.md](nix.md) · [docs/design.md](design.md) · [docs/review.md](review.md) · [docs/wire-notes.md](wire-notes.md)
