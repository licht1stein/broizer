# Agent compatibility

Tested on 2026-12-07 on an NVIDIA DGX Spark (Ubuntu 24.04.4, aarch64,
Node 22.23.2 from Nix), broizer 0.3.0 + the fixes below, daemon running as a
systemd user service, headless Playwright Chromium 159 (linux-arm64).

Test project: a one-page app on `http://127.0.0.1:5181` (name field, Greet
button, output paragraph) with `.broizer.json` listing that origin. Comments
were posted to the daemon's `/events` endpoint the way the page script does;
the comment UI itself is covered by `npm run smoke`, which also passes on that machine.

Each agent was asked to (a) list and read the open comment, (b) open the page
with the `browser` tool, fill the name, click Greet, read the result and take a
screenshot, (c) claim, reply to and resolve the comment.

## Results

| | Comments read | Browser control | Claim / reply / resolve | Push / wake |
| --- | --- | --- | --- | --- |
| **Claude Code** 2.1.331, interactive | ✅ | ✅ 5 calls, 12 s | ✅ | ✅ wake hook: idle session woke on a new comment, fixed the code and resolved it (28 s); ✅ Channels: comment arrived as `← broizer: New comment #6…`, handled in 29 s |
| **Claude Code** 2.1.331, `claude -p` | ✅ | ✅ | ✅ 9 broizer calls, 17 s | n/a (headless; the wake hook now skips itself, see below) |
| **opencode** 2.4.1, `opencode run` (xai/grok-4.3) | ✅ | ✅ | ✅ 11 broizer calls, 28 s | n/a (no MCP push in `run`; use `watch` or `--on-pin`) |
| **Codex** 0.172.0, `codex exec` | ✅ | ✅ | ✅ 10 calls, all completed | n/a |

Codex note: the Codex login on the test machine had expired (refresh token already used),
so Codex was driven by a scripted stand-in for the Responses API
(`model_providers.fake`, `wire_api = "responses"`) that issues the same tool
calls a model would. That exercises Codex's real MCP client, tool naming
(`mcp__broizer/…`), schemas and approval logic, but not a real model's choices.
Re-run with a real model after `codex login`.

opencode note: the default model (Claude via the Claude Agent provider) was
refused with a region error and the Z.AI plan was over its 5-hour quota, so
the run used `xai/grok-4.3`. opencode calls MCP tools through its code-mode
`execute` tool (`tools.broizer.browser({...})`); broizer's argument aliases
(`value`/`text`, `label`, `text` targets) made every call land first try.

## Bugs found and fixed

| Symptom | Cause | Fix |
| --- | --- | --- |
| `claude -p` in a project set up by `broizer init` hung until killed | Claude Code waits for `SessionStart` hooks before a headless run, even `asyncRewake` ones; `broizer hook wake` waits for the next comment (up to 23 h) | The wake hook exits at once when `CLAUDE_CODE_ENTRYPOINT` is not `cli` (headless / Agent SDK). `BROIZER_WAKE=1` / `0` overrides. Pure rule in `src/core/agents.js` |
| `codex exec` refused `browser`, `claim`, `reply`, `resolve`: *MCP tool call requires approval, but approval policy is never* | Codex auto-approves only read-only MCP tools | Setup snippets (`broizer init`, README) add `default_tools_approval_mode = "approve"` |
| Agent shown as `codex-mcp-client@proj` | Codex's MCP client name | Known client names map to agent names (`codex@proj`) |
| The first comment on a new project landed in the inbox | Routing by `.broizer.json` only knows projects whose agent has connected once | On `hello`, open inbox comments on the project's origins are adopted (new `adopt` command / `adopted` event, pure; wakes the project's hooks) |
| Browser tests skipped and `npm run smoke` failed (*needs Chrome*) on Linux arm64; `install --browser` downloaded Chromium again every time | Only system Chrome paths were checked; Google Chrome does not exist for Linux arm64 | `browserPath()` falls back to Playwright's downloaded Chromium |
| systemd unit pointed at `/nix/store/<hash>-nodejs…/bin/node` | `process.execPath` is the resolved store path, which a Nix upgrade or GC deletes | Unit, launchd plist and `.mcp.json` use the `node` on PATH that resolves to the same binary (e.g. `~/.nix-profile/bin/node`); `install` warns if only a store path is available |

## Setup per agent

Install once per machine:

```bash
git clone git@github.com:licht1stein/broizer.git && cd broizer && npm i && npm link
broizer install --browser      # systemd user unit (or launchd) + Playwright Chromium
```

### Claude Code

```bash
cd ~/code/shop && broizer init --origin http://localhost:5173
# writes .mcp.json, .claude/settings.local.json (hooks) and .broizer.json
claude                                   # approve the broizer server once
claude -p "…" --mcp-config .mcp.json --allowedTools mcp__broizer   # headless
claude --dangerously-load-development-channels server:broizer       # Channels
```

Interactive Claude asks to trust the folder (it has hooks) and to enable the
project MCP server, once each. With Channels on, you can drop the hooks
(`broizer init --no-hooks`) to avoid seeing each comment twice.

### Codex

```toml
# ~/.codex/config.toml
[mcp_servers.broizer]
command = "broizer"
args = ["mcp"]
default_tools_approval_mode = "approve"
```

Or per run: `codex exec -c 'mcp_servers.broizer.command="broizer"' -c 'mcp_servers.broizer.args=["mcp"]' -c 'mcp_servers.broizer.default_tools_approval_mode="approve"' "…"`.

### opencode

```bash
cd ~/code/shop && opencode mcp add broizer -- broizer mcp
```

which writes (opencode 2.x format):

```json
{ "mcp": { "servers": { "broizer": { "type": "local", "command": ["broizer", "mcp"] } } } }
```

`opencode run --auto "…"` then has `tools.broizer.*`. (`opencode mcp list`
printed "No MCP servers configured" for this project config even though `run`
loaded it.)

## Things to know

- `broizer` starts with `#!/usr/bin/env node`, so the agent's PATH picks the
  Node. On the test machine, zsh login shells get `/usr/bin/node` 18 while Nix's Node 22
  is only on bash's PATH. `status` and `mcp` did start on 18, but 0.3.0
  declares Node ≥ 20 and is only tested there. If in doubt, put the full node
  path in the MCP config (`"command": "/path/to/node", "args": ["/path/to/broizer/src/cli.js", "mcp"]`).
- An MCP-started daemon has no `DISPLAY`; on a headless box keep sessions
  headless (the default without a display) or run the daemon as the service.
- Screenshots are returned inline as images; `filepath` also saves them.
