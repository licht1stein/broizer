# broizer design: stay on Node, make the cloud VM case good

Status (2026-12-09): phases 0 to 4 and the Chrome extension are built and merged; sections 4 to 6 describe them as designed, and the README is the reference for how they behave. Still ahead: remote agents (7.1), a split daemon (7.3) and the extension as a full browser provider (7.4).
An earlier design proposed a Go rewrite with a cloud daemon; section 1 says why it was dropped.

## 1. Decisions

| Decision | Why |
| --- | --- |
| **No Go rewrite.** The Node daemon stays. | Measured on aarch64 Linux: the daemon is ready in 63 ms at 64 MB. playwright-go still ships a Node driver (131 MB on disk, about 360 ms to start, 134 MB resident), so "one static binary, no Node" only arrives with a second engine that has to rebuild Playwright's targeting and snapshot. |
| **The daemon stays next to the browser.** No daemon/connector split, no wire protocol, no hub. | One process owns pins, sessions and the page-facing HTTP, so there is nothing to keep in sync. The split is only needed when daemon and browser must live on different machines; nothing near-term needs that. |
| **The near use case is an agent on a cloud VM** (section 3). | It needs two new things, a live view and an easy tunnel. Everything else already works. |
| **Grok, Hermes and other remote agents come later**, through a remote MCP endpoint on the same daemon (section 7). | It is one more transport over the existing method table. Three rules (7.2) keep that door open at no cost now. |
| **The development environment is a Nix flake with direnv.** | Pinned Node 22, Chromium and tailcat; the browser tests no longer depend on what the machine has installed. |

### One daemon, three ways to use it

The plain local setup stays the default and the reference. Cloud VMs and remote agents are added around the same daemon; none of them forks a code path inside it.

| Setup | Daemon | Agent reaches it by | Human reaches it by | Status |
| --- | --- | --- | --- | --- |
| **Local** (laptop or workstation, any MCP agent) | on that machine | stdio shim, Unix socket | own browser, `127.0.0.1:7717` | works today; must keep working unchanged after every phase |
| **Cloud VM** (agent in the VM, or outside with its commands forwarded in) | in the VM | the same stdio shim | a browser tunnelled or proxied to the VM's loopback, same address | phases 1 and 2 |
| **Remote agent** (Hermes, Grok Bot) | wherever the browser is, local or guest | remote MCP over HTTP with a project token; webhook wakes | as above | later (7.1) |

Rule for every phase: `npm test`, `npm run smoke` and the benchmark run in the local setup, with no VM and no Nix required to use broizer. The Nix package and module are an extra way to install, next to `npm i -g`.

### Goals

1. An agent on a cloud VM drives a browser there; the human on a laptop watches it live, takes over, comments, and the agent is woken.
2. One command to open the tunnel, no account and no inbound port.
3. Browsers are pluggable enough to attach to an existing one or use Kernel.
4. No regression: same MCP tools, same overlay, same state files. Benchmark T1 to T8 (docs/benchmarks.md) is still the gate for anything that touches the browser path.

### Non-goals (for now)

- A cloud-hosted daemon, connectors, pairing, device tokens.
- A second engine, Windows, accounts or billing.

---

## 2. Development environment

`flake.nix` gives a dev shell with Node 22, Chromium (Linux only; nixpkgs has none for macOS, where system Chrome is used) and tailcat. It sets `BROIZER_CHROME` (what the daemon and unit tests use) and `CHROME` (what test/smoke reads). `.envrc` is `use flake`.

```bash
direnv allow        # once; or: nix develop
npm ci
npm test            # 84 tests
npm run smoke       # end to end with headless Chromium
```

Checked on aarch64 Linux inside the shell: 84 of 84 unit tests and the smoke test pass.

`broizer hook wake` exits at once when `CLAUDE_CODE_ENTRYPOINT` is not `cli`. The hook tests set the variable explicitly (phase 0, done), so the suite passes from a terminal and from inside a headless agent session alike.

---

## 3. The cloud VM case

### 3.1 Setup

Everything that thinks or drives is on the VM. The laptop only holds a tunnel and a normal browser.

```mermaid
flowchart LR
  subgraph VM["Cloud VM"]
    AG["agent (Claude Code, Codex, ...)"]
    SH["broizer mcp (stdio shim)"]
    D["broizer daemon 127.0.0.1:7717<br/>pins, sessions, overlay HTTP, /view"]
    BR["Chromium, headless"]
    DEV["dev server :3000"]
    TS["tunnel: broizer share (tailcat) or sshd"]
  end
  subgraph Laptop
    TC["tunnel: broizer share --connect or ssh -L"]
    CH["your Chrome"]
  end
  AG --> SH -- "Unix socket" --> D
  D -- "Playwright" --> BR
  BR --> DEV
  TS --- D
  TS --- DEV
  TC -- "outbound from both sides" --- TS
  CH -- "127.0.0.1:7717/view: watch, take over" --> TC
  CH -- "localhost:3000 + overlay: comment" --> TC
```

### 3.2 What already works

With ports 7717 and 3000 forwarded to the laptop under the **same numbers**:

- The app at `localhost:3000` in your Chrome, with the overlay (script tag or bookmarklet), posts comments to `127.0.0.1:7717`, which is the VM's daemon.
- Routing needs no config: the daemon looks up who listens on port 3000 **on the VM**, and that is the dev server in the project.
- Push, claim, reply, resolve, the `.feedback` mirror and the wake hooks all run on the VM as today.
- The `Host` check passes, because the forwarded request still says `127.0.0.1:7717`.

Same port numbers are a rule, not a convenience: the daemon bakes `http://127.0.0.1:<port>` into the bookmarklet and the init script, and routing matches the page's port against the VM's listeners. If a port must differ, list the origin in `.broizer.json`.

### 3.3 What is missing

| Gap | Fix | Phase |
| --- | --- | --- |
| The agent's browser is headless on the VM; you cannot see it or step in. | `broizer view` | 2 |
| A tunnel needs SSH access and the right `-L` line; managed sandboxes have no inbound SSH at all. | `broizer share` | 4 |
| There is no way to install broizer into a NixOS guest. | flake package and NixOS module | 1 |
| The agent can only use a browser the daemon launches. | providers: `attach`, `kernel` | 3 |

### 3.4 NixOS guests and cloned VM images

Two things matter when the VM is a NixOS guest restored from a shared image or snapshot:

- **Install with the flake.** `packages.default` is broizer with Playwright and, on Linux, a Chromium default. `nixosModules.default` (`services.broizer.enable`) installs both system-wide and starts nothing at boot: the agent's MCP shim starts the daemon on first use. See [docs/nix.md](nix.md).
- **Never bake daemon state into an image.** Clones of one image or RAM snapshot would share the install key, tokens, pins and browser. An image build that ran broizer must end with `broizer stop --purge` (the module also ships it as `broizer-bake-stop`), and the daemon must not be running when a RAM snapshot is taken. The purge belongs to the image build only: a "stop" hook that the VM tool repeats in live guests would delete people's comments (seen in testing). A cold Chromium start on the first `goto` in a fresh clone is accepted.

When the agent runs outside the VM and its commands are forwarded in (over SSH or a similar bridge), forward `broizer` itself: the stdio shim and the hooks then talk to the daemon inside. Write the bare command with `broizer init --bare`, and let `CLAUDE_CODE_ENTRYPOINT` through, or the wake hook cannot tell a headless run from an interactive one. The daemon must not live in the forwarded command's process group or control group (the shim starts it in its own systemd user unit), or it dies with every agent session. Tested on a real x86-64 host; results and limits (memory, suspend and resume) are in [docs/nix.md](nix.md).

---

## 4. `broizer view` (phase 2)

A viewer page served by the daemon on the port it already has, so one forwarded port covers overlay, landing page and view.

### 4.1 Behaviour

- `broizer view [--session NAME]` prints `http://127.0.0.1:7717/view#s=<session>&t=<token>`. The `tabs` tool and `broizer status` show that a view is available, never the token.
- The page shows the session's current tab as a live picture, its URL, back and reload, and which agent is driving. It follows the session when the agent switches tabs.
- Mouse, wheel and keyboard go to the page. The overlay is part of the page, so comments, the driving strip and **Stop** work inside the viewer with no extra code.
- The human may act at any time; there is no lock. Stop is how you keep the agent out.

### 4.2 Mechanics

- **Frames:** `context.newCDPSession(page)`, then `Page.startScreencast` (JPEG, quality 60, capped to the viewport), acking each frame. Spike result in headless Chromium at 1280x800: frames arrive, about 9 KB each on a simple page.
- **Transport: SSE out, POST in. No WebSocket.** Frames go out as base64 on an event stream, input comes in as small POSTs. This keeps the daemon dependency-free and reuses the ticket scheme `/live` already has. Base64 costs a third more bytes, which is fine at these sizes.
- **Slow clients:** keep only the newest frame per viewer; when the stream is not writable, drop instead of queueing. Ack to Chrome only after the frame is written, so Chrome slows down too.
- **Input:** `Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`, `Input.insertText` for paste. Coordinates are scaled from the picture to the viewport. The spike confirmed a forwarded click lands; keyboard is unverified and is the first thing to test.
- **Idle cost:** the screencast runs only while at least one viewer is connected.

### 4.3 Routes (new rows in `ROUTES`, src/daemon.js)

| Route | Auth | Does |
| --- | --- | --- |
| `GET /view` | open | the viewer page (static, no secrets in it) |
| `POST /view/ticket` | view token in `x-broizer-key` | returns a short SSE ticket bound to that session |
| `GET /view/live?ticket=` | ticket | event stream: `frame`, `meta` (url, title, tab, agent, paused) |
| `POST /view/input` | view token | one input event, or a small batch |

### 4.4 Token

`bz_view_` plus 32 random bytes, per session, kept in memory, dropped when the session closes. It travels in the URL fragment, so it never appears in a request line or a log. It is a separate token from the install key and the session token: it can watch and type into that one session and nothing else.

### 4.5 Code

New `src/browser/cast.js` (screencast and input for a session, about 150 lines), new `client/view.html` (one file, no dependencies), four route rows. Nothing in the pure core changes.

### 4.6 Acceptance

- Unit: route auth (no token 403, wrong session 403), ticket binding, frame dropping with a stalled reader.
- Smoke: open the viewer in a second headless browser, see a frame, click a button through it and read the result with the agent's `snapshot`; type into a field; leave a comment through the viewer and see the push.
- By hand: through `ssh -L 7717:127.0.0.1:7717`, watch an agent run bench T6, press Stop, take over, Resume.

---

## 5. `broizer share` (phase 4)

One command per side, wrapping the `tailcat` binary. tailcat (0.8.0 in nixpkgs, so the dev shell has it) makes a point-to-point WireGuard tunnel with no account, no root and only outbound connections, which also fits sandboxes that allow no inbound SSH.

### 5.1 Behaviour

| Command | Runs | Prints |
| --- | --- | --- |
| VM: `broizer share [--app PORT]...` | `tailcat serve 7717[,PORT...]` as a child, until Ctrl-C | the `tc...` address once, the exact command for the other side, and the viewer URLs of open sessions |
| Laptop: `broizer share --connect ADDR [--app PORT]...` | `tailcat forward ADDR 7717 [PORT...]` | the local URLs (landing page, app, viewer) |
| Either: `broizer share --via ssh HOST` | nothing | the matching `ssh -L` line |

- Shell out, do not embed: tailcat's command line has changed between releases (0.4.0 and 0.8.0 differ), so the wrapper pins a minimum version and checks it at start. When the binary is missing, say how to get it.
- The laptop side needs broizer only for convenience; `tailcat forward ADDR 7717 3000` alone is enough, and the VM side prints that line.

### 5.2 Security

- **The address is a secret.** Whoever holds it reaches the daemon's port as if local. Print it once, never log it.
- The daemon's landing page carries the install key (for the bookmarklet), so the tunnel's holder can comment as you. That is intended: the tunnel is you. It is also why the address must be treated as a password.
- **Never serve the agent socket.** It has no authentication beyond file mode 0600. `share` only takes TCP ports.
- tailcat has an `--allow` flag at the tunnel layer; use it to pin the laptop's key when the flow allows (check its exact form when building).
- The view token still applies behind the tunnel.

### 5.3 Acceptance

Two machines on different networks, no Tailscale account: `share` on one, `--connect` on the other, then comment on the forwarded app and get the push; open the viewer; Ctrl-C closes the hole and a new connect fails. The address is absent from the daemon log. Missing or too-old tailcat gives a clear message.

---

## 6. Browser providers (phase 3)

A provider answers one question: how does this session get a browser. `Browsers` already takes an injectable `launch` (src/browser/session.js), so this is a table next to it, not a new layer.

```js
// src/browser/providers.js: name -> ({ headless, env, options }) => { browser, owned, liveView? }
export const PROVIDERS = {
  local,    // today's behaviour: chromium.launch with system or Nix Chromium
  attach,   // chromium.connectOverCDP(url); never launches, never kills (owned: false)
  kernel,   // create a Kernel session over its API, connectOverCDP to it, delete it on close
};
```

- **Selection:** `.broizer.json` `"browser": { "provider": "attach", "url": "http://127.0.0.1:9222" }`, or the optional `provider` argument on the `goto` that opens a session. Default `local`.
- **Never expose a debugging port.** `attach` takes loopback URLs or a provider's own authenticated URL. A browser elsewhere is reached through a tunnel that ends on the daemon's loopback.
- **`attach` to a real profile** cannot set `bypassCSP` on a context that already exists. The overlay then loads only where the site's CSP allows it; say so in the result instead of failing silently.
- **Kernel:** its API returns a CDP URL and, for non-headless sessions, its own live view URL; show that in `tabs`. The teardown call and timeouts must be read from Kernel's API reference when building.
- **Viewer:** works for `attach` and `kernel` too, since it only needs a CDP session on the page.

Acceptance: bench T1 to T8 pass the existing numbers with `local`; they pass with `attach` against a Chromium started separately with `--remote-debugging-port`; a killed attached browser gives a clear error (it cannot be reopened); Kernel runs T1, T2, T3 and T8 with a key and is skipped without one.

---

## 7. Later, and how the door stays open

### 7.1 Remote agents (Grok, Hermes)

What they need, when the time comes:

1. **Remote MCP** at `/mcp` on the same daemon: streamable HTTP, `Authorization: Bearer bz_prj_...`. A project token maps to a registered project and to scopes `read`, `comment`, `drive`. Each tool gets a scope column in the `TOOLS` table.
2. **Webhook wakes** for agents that cannot hold a connection: one signed POST (HMAC with a timestamp) per batch or reply, as one more entry in the `EFFECTS` executor.
3. **Reachability:** the daemon still listens on loopback. A remote agent reaches `/mcp` through a `share` hole or a reverse proxy with TLS. Moving the daemon itself to a public host is a separate, later decision.

None of this is built now.

### 7.2 Rules that keep it cheap

1. **Everything an agent can do is a row in `METHODS` and `TOOLS`** that reads identity from `conn.meta` (`project`, `agent`). No method may look at the socket or assume the caller is a local process. A second transport then only has to fill `conn.meta` from a token.
2. **No tool may require the agent to share a filesystem with the daemon.** Screenshots already return image content; `filepath` stays an optional extra. The `.feedback` mirror and the hooks are Claude Code conveniences, not the interface.
3. **Views and viewer URLs are returned to the human, not the agent.** A remote agent holding a view token could drive around its own scope.

### 7.3 Daemon and browser on different machines

Only if a real need shows up (an agent on the VM driving the laptop's Chrome with trusted input, or one brain for several machines). The earlier design's connector protocol had gaps that must be closed first: replies for page requests (`POST /events` returns pins, reply and resolve return 409s), a project identity that is not a local path, who adds open comments to browser results, and which machine gets a drive command. Until then, "agent on the VM, your own tab on the laptop" already works through the tunnel with the existing opt-in tab control (synthetic events).

### 7.4 Chrome extension: next steps

The extension is built (README, "Quick start" and "Security"): overlay without a bookmarklet, all daemon traffic through its service worker, pairing without a key, and real input plus screenshots through `chrome.debugger` when the human lets agents drive a tab.

Two steps remain, in this order:

1. **Same snapshot in tab mode.** Build the tab snapshot from `Accessibility.getFullAXTree` over the existing debugger channel and pass it through `core/snapshot.js`, so a human's tab gets the same refs, text and role targeting, and budgets as an agent session.
2. **The tab as a browser provider.** Let the extension relay CDP so the daemon's Playwright attaches to the real tab. This needs a small WebSocket server in the daemon, session multiplexing for iframes and workers, and care around popups, viewport changes and a second overlay. Consent stays the per-tab switch.

---

## 8. Phases

| Phase | Deliverable | Gate |
| --- | --- | --- |
| 0 (done) | Flake and direnv. Make the hook tests independent of the caller's `CLAUDE_CODE_ENTRYPOINT`. | `npm test` and `npm run smoke` pass from any shell |
| 1 (done) | **Nix package and NixOS module** (3.4): `packages.default`; a module with Chromium, on-demand start and the bake-stop command. `init --bare` writes the bare `broizer` command. | `nix build` on x86-64 and ARM Linux. The packaged binary starts a daemon and drives Chromium on both; `stop --purge` leaves no state |
| 2 (done) | `broizer view` | 4.6 |
| 3 (done; Kernel against a fake API only) | providers `local`, `attach`, `kernel` | section 6, bench gate |
| 4 (done) | `broizer share` | 5.3 |
| done | Chrome extension | README; `npm run smoke:extension` |
| later | remote MCP and webhooks; split daemon; extension as a provider | sections 7.1 to 7.4 |

Benchmark gate, unchanged from docs/benchmarks.md: 24 of 24, calls per task no higher, schema no larger than the last recorded size plus what a phase states it adds (10,151 in docs/benchmarks.md was already stale: 10,269 measured on 2026-12-09 before providers, 10,333 after, the 64 being the optional `provider` argument). Response characters are compared against a baseline run **the same day**, because the bench reads live sites.

---

## 9. Open questions

2. **Guest memory:** measure Chromium plus the daemon plus a real app, and state the minimum in the module.
3. **Firefox and Zen:** does the overlay work there (3.4)?
4. **Does the agent need to drive your own laptop Chrome with real input?** If yes, 7.3 or 7.4 moves up.
5. **Viewer keyboard:** layouts, IME and clipboard through `Input.dispatchKeyEvent`; test early.
6. **Relayed paths:** the viewer through a `share` tunnel runs over tailcat, whose default relays are rate-limited. Measure it.
7. **Kernel:** teardown, timeouts, and whether its live view can sit in an iframe.
