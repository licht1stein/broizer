# Notes on Wire's browser control (what telltale borrowed)

Wire is an earlier agent workspace project whose browser tool felt right to
agents and to the human watching. This is a short read of how it worked,
written from its code and design notes, so telltale could copy the good parts.
It contains no code, hostnames or credentials from that project.

## The agent-facing tool

- **One tool, an `action` enum.** A single `browser` tool with actions such as
  `goto`, `reload`, `go_back`, `snapshot`, `screenshot`, `click`, `hover`,
  `fill`, `type`, `press`, `select`, `upload`, `eval`, `run_code`, `resize`,
  `tab_new`/`tab_select`, `console`, `network_log`, `close`. One schema keeps
  the model's choices simple and the docs in one place.
- **Refs from an accessibility snapshot.** Every page is described as an ARIA
  snapshot in YAML with `[ref=eN]` handles; actions target refs, not CSS.
- **Every action answers with the new state.** Acting returns the page URL,
  title and a fresh snapshot inline, so the agent rarely needs a separate
  "look" call and never acts on a stale ref list.
- **Implicit open.** There is no `open` action. The first `goto` opens the
  session, so the agent can't get the order wrong.
- **`filter`.** A regex keeps only matching snapshot lines, numbered, and says
  explicitly when nothing matched (instead of returning an empty string that
  reads like a broken page).
- **Argument aliases.** Models keep guessing other names (`element`/`selector`
  for `ref`, `function`/`expression` for `code`, `value` for `text` on fill,
  `values` for `select`, `filename`/`path`, `full_page`). Wire measured these
  at roughly one call in eight and simply accepted them.
- **Validate before acting.** Unknown actions or missing args fail with a clear
  message before anything runs (its CLI backend printed a usage banner and
  exited 0 on bad input, which looked like success).
- **Sessions per conversation**, named after the conversation, with the
  "headed" preference kept separate from the observed state, and an activity
  record (open/closed, last action, URL, title).

## The human-facing UI

- **A browser panel with states**: idle, live, and working, with an
  "agent is driving" strip and a progress sweep while an action runs.
- **Screenshots inline** in the chat, not just file paths.
- **An in-page strip** injected into headed sessions: closed shadow root (page
  CSS can't leak in, and every event from it retargets to one host element),
  mounted on `documentElement` because init scripts run before `<body>`,
  re-mounted by a MutationObserver when SPAs replace the tree, and a per-session
  token on its callbacks.

## Runtime lessons

- **`bypassCSP` at context creation**, so injected UI can call home on sites
  with strict CSP; it survives navigations.
- **Local Network Access.** Since Chrome 138 a public page calling a loopback
  address waits for a permission prompt nobody answers in automation; requests
  hang silently. A launch flag
  (`--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights`)
  is the only fix.
- **Use `127.0.0.1`, not `localhost`,** for the callback URL: Chromium tries
  `::1` first and the server listened on IPv4 only.
- **Spawning a CLI per call is slow.** Wire drove Playwright through
  `@playwright/cli`, which costs a Node spawn (about 0.5 to 1 s) per action and
  has no init-script flag, so persistent in-page UI needed workarounds.

## What telltale took

| Wire idea | In telltale |
| --- | --- |
| one `browser` tool, action enum, implicit open on `goto` | same (`src/mcp.js`, `src/browser.js`) |
| snapshot with refs returned after every action | same, plus the human's open comments on that page and new console errors |
| `filter` with an explicit no-match message | same |
| argument aliases | same list (`normalizeBrowserArgs`) |
| validate before acting | zod schema + clear errors ("needs a ref from the latest snapshot") |
| per-conversation sessions | one session per project (named after it), shared with the pins on that page |
| "agent is driving" strip, working state | in-page strip with Stop/Resume, a busy spinner, and an animated agent cursor that lands on each element before acting |
| inline screenshots | `screenshot` returns MCP image content |
| closed shadow root, mount on `documentElement`, re-mount | same |
| `bypassCSP`, LNA launch flag, `127.0.0.1` | same |

## What telltale does differently

- **Playwright as a library inside the daemon**, not a CLI per call: no spawn
  cost, real `addInitScript` (the comment UI and strip are on every page from
  the first paint), and console/network listeners that stay attached.
- **Live push to the page** (SSE): Wire had no server-to-page channel, so its
  strip couldn't show live agent status. telltale's strip, pins and threads
  update live.
- **The human's own tab can be driven too**, but only after they switch on
  "Let agents drive" in that tab; the strip stays visible with a Stop button
  while it is on.
