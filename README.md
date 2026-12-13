# broizer

**Work side-by-side with your coding agents directly on your live web app.**

> **AI agent?** Start here → **[FOR_AGENTS.md](FOR_AGENTS.md)** (how to install, configure, and use broizer).

Leave Figma-style comments anywhere on your page — your agent gets them pushed live with the exact element, styles, console errors, and failed requests, replies in the thread, fixes the code, and can drive your browser right in front of you.

https://github.com/user-attachments/assets/d66fd6d1-544d-454c-8fe7-2f070003bef4

---

## Why humans & agents love broizer

- **Point, don't describe.** Press **C**, click any element (or drag a box), leave several comments, and hit **Send**. No more screenshots, copying selectors, or explaining *"the second button inside the settings card"*.
- **Like working with a co-worker.** Comments wake your agent immediately — no polling, no switching back to the terminal. Watch its cursor click your pin, spotlight the element it's working on, type questions or replies live, and check it off when done.
- **Let agents drive *your* browser — safely.** Toggle **Let agents drive** to let an agent click, type, and verify fixes inside your real logged-in tab, with a live cursor and a red **Stop** button always one click away. Uses **~2× fewer tool calls and ~3× fewer tokens** than Playwright MCP or Chrome DevTools MCP ([benchmarks](docs/benchmarks.md)).
- **Built for multi-agent workflows.** Auto-configures **Claude Code**, **Codex**, **opencode**, **pi**, and **Antigravity** (plus Cursor and any MCP client). Running several chats on the same project? Click the avatars in the toolbar to pick the exact chat for that tab — by its real conversation title.
- **Local daemon, scrubbed by default.** One tiny daemon on `127.0.0.1` — no broizer cloud or accounts. Tokens, cookies, and API keys in URLs, headers, and logs are redacted automatically before anything reaches your agent.

| Drop several comments, send together | Live threaded replies on the page | Agent driving your tab (opt-in) |
| --- | --- | --- |
| ![Draft pins and Send button](docs/img/batch-drafts.png) | ![Thread with agent reply](docs/img/thread.png) | ![Agent driving human tab](docs/img/extension-driving.png) |

---

## Get started in 60 seconds

Requires Node 20+ on macOS or Linux.

### 1. Install & set up

```bash
brew install licht1stein/tap/broizer       # macOS / Linux (Homebrew)
broizer setup                              # starts the local daemon + registers MCP for all detected agents
```

<details>
<summary>Other install methods (npm, Nix, optional Playwright)</summary>

```bash
# npm
npm i -g github:licht1stein/broizer && broizer setup

# Nix (includes Playwright + Chromium on Linux; see docs/nix.md for NixOS)
nix profile install github:licht1stein/broizer && broizer setup

# Optional: also install Playwright for standalone agent browsers
broizer setup --browser
```

</details>

### 2. Load the Chrome extension

```bash
broizer extension
```

Open `chrome://extensions` (Chrome, Chromium, Edge, Brave), enable **Developer mode**, click **Load unpacked**, and select the printed folder.

*(Prefer no extension? Open `http://127.0.0.1:7717` for a zero-install bookmarklet, or run `broizer snippet` for a single `<script>` tag.)*

### 3. Collaborate

Open your local web app — the `broizer` pill appears automatically:

1. Press **C**, click anything (or drag a region), type your note, press **Enter**. Add as many as you like.
2. Hit **Send** (`⌘/Ctrl+Shift+Enter`) — your coding agent wakes up immediately and gets to work.
3. Reply right in the bubble if it asks a question, or click the arrow icon to **Let agents drive** that tab.

---

## Everyday cheatsheet

**In the browser**
- **`C`** — toggle comment mode
- **`Enter`** — save draft (keep clicking to batch more) · **`Shift+Enter`** — newline
- **`⌘/Ctrl + Shift + Enter`** — send all drafts together
- **`H`** — hide / show comment markers
- **Click the agent avatars** — choose a single chat session for that tab (or copy a 1-line pair prompt)

**In the terminal**
- `broizer setup` — install daemon service + configure all detected coding agents
- `broizer init` — add `.broizer.json` / `.mcp.json` / hooks in the current project
- `broizer status` — see connected agents (with chat titles), tabs, and browser sessions
- `broizer clean` — clear completed comments (also auto-pruned after 14 days)
- `broizer view` / `broizer share` — watch headless agent browsers or tunnel from a remote VM
- `broizer uninstall` — cleanly remove the service and MCP entries

---

## Learn more

- **[Guide for AI Agents](FOR_AGENTS.md)** — point your coding agent here to install, configure, and use broizer
- **[Full Reference](docs/reference.md)** — architecture, all MCP tools & browser actions, remote VMs (`broizer share` / `broizer view`), security model, limitations, and development
- **[Benchmarks](docs/benchmarks.md)** — broizer vs Playwright MCP vs Chrome DevTools MCP
- **[Agent Compatibility](docs/agent-compat.md)** — Claude Code, Codex, opencode, pi, Antigravity, Cursor
- **[Nix & NixOS](docs/nix.md)** — flake package and NixOS module

## License

[Apache License 2.0](LICENSE) · Copyright 2026 Mykhaylo Bilyanskyy
