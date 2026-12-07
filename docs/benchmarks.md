# Benchmarks: broizer vs Playwright MCP vs Chrome DevTools MCP

Same eight tasks, driven through each server's stdio MCP interface by
`bench/run.mjs`. Each flow is what a careful agent would do with that tool:
read refs out of the previous response, call the next tool, and confirm the
goal **from what the tool returned** (no peeking at the browser). Fresh
server per task (browser start-up included in the first call).

- broizer 0.3.0 (installed with `npm i -g`, daemon in the foreground)
- @playwright/mcp 0.0.86 (Playwright 1.66 alpha), `--headless --isolated`
- chrome-devtools-mcp 1.15.0, `--headless --isolated --no-page-id-routing --workspace bench/`
- System Chrome, headless, Linux box; 2026-12-07; medians of 3 runs.
- Sites: en.wikipedia.org, the-internet.herokuapp.com, todomvc.com (React),
  and the local lab page (`examples/demo/lab.html`, iframe on the other
  loopback name = cross-origin).

Cells: **tool calls / response characters / seconds** (tokens ≈ chars / 4).

| Task | broizer calls / chars / s | Playwright MCP | Chrome DevTools MCP |
|---|---|---|---|
| T1 Wikipedia: search "Ada Lovelace", read her birth date | 3 / 12,132 / 2.2 | 4 / 73,438 / 2.3 | 5 / 47,157 / 2.7 |
| T2 Log in (tomsmith), confirm, log out | 3 / 3,738 / 4.6 | 7 / 5,672 / 5.4 | 5 / 4,123 / 5.2 |
| T3 Link opens a new tab; read its heading | 2 / 1,234 / 3.3 | 5 / 2,276 / 3.9 | 7 / 1,775 / 3.8 |
| T4 Upload a file | 3 / 1,941 / 3.3 | 6 / 3,419 / 4.3 | 4 / 2,319 / 3.8 |
| T5 Accept a confirm, answer a prompt "hello" | 3 / 1,920 / 3.1 | 8 / 5,565 / 4.1 | 8 / 3,923 / 3.2 |
| T6 TodoMVC (React SPA): add 2, complete 1, filter Active | 5 / 6,760 / 2.6 | 8 / 9,934 / 4.3 | 8 / 7,203 / 3.5 |
| T7 Slow content: Start, wait for "Hello World!" | 3 / 1,489 / 8.2 | 5 / 3,068 / 8.0 | 4 / 2,233 / 3.5 |
| T8 Click a button inside a cross-origin iframe | 2 / 1,275 / 0.8 | 4 / 3,358 / 1.0 | 3 / 2,568 / 0.9 |
| **Total** | **24 / 30,489 (~7,622 tok) / 28.0** | **47 / 106,730 (~26,683 tok) / 33.2** | **44 / 71,301 (~17,825 tok) / 26.6** |
| Success (3 runs × 8 tasks) | 24/24 | 24/24 | 24/24 |
| Tool schema sent each session | 10,151 chars | 21,199 chars | 29,831 chars |

## What the numbers say

- **Calls: 24 vs 47 / 44.** Every call is a model round trip in a real
  agent (seconds of think time each, not counted above), so this is the
  number that dominates wall time. broizer's acting calls return the settled
  page (or a diff), so there's no separate "snapshot to see what happened";
  targets by text/label/role remove the "snapshot to find a ref" call; dialogs,
  popups and uploads need no extra modal-handling calls.
- **Tokens: ~7.6k vs ~26.7k / ~17.8k.** The Wikipedia task is the outlier: a
  raw article snapshot is ~270k chars (Playwright MCP's `browser_snapshot` of
  the main page alone is ~70k); broizer budgets it to ~6k and `text grep`
  pulls the fact. On small pages the gap is diffs vs full snapshots.
- **Schema: 10k vs 21k / 30k chars** sent once per session.
- **Machine time** is a wash (28 s vs 33 s / 27 s). T7 is dominated by the
  page's own 5 s load; Chrome DevTools MCP's `wait_for` returned at once
  there because it matches the hidden element that page ships in its DOM.

## Notes on fairness

- Baseline flows use each tool's best features: Playwright MCP
  `browser_fill_form`, `browser_type submit`, `browser_find`; DevTools
  `fill_form`, `includeSnapshot: true` on actions, `evaluate_script` to read
  the infobox instead of a 270k snapshot.
- Playwright MCP action results link to a snapshot file rather than inlining
  it, so its flows call `browser_snapshot` where an agent needs to see the page.
- Upload files live under `bench/` (both baselines restrict file roots).
- DevTools needed a retry on `list_pages` for the new tab (it appears a beat
  after the click); those calls are counted.
- Running the bench found broizer bugs that were then fixed (see
  `docs/review.md` R1–R9): popups from `target=_blank`, late popups hijacking a
  `goto`, a 5 s wait before searching iframes, hidden drop-zone file inputs,
  grep without context, checkboxes without a label.

## Human-comment flows (real install)

Global install, two projects (`npm create vite` React app on
`localhost:5173`, a static site on `127.0.0.1:8088` via `python -m
http.server`), `broizer init` in both, one `broizer mcp` agent per project, a
human in Chrome (Playwright) — 5 headed runs on a real X display and 3
headless, all passing:

- comment via **C** + click + Ctrl+Enter → pushed to the right project's
  agent in ~10 ms; the other agent gets nothing (routed by the serving
  process's cwd);
- claim shows "on it" in the page, the agent's question appears in the
  bubble, the human's answer is pushed back, resolve turns the marker green;
- `.feedback/` mirror written in the project;
- the agent's own browser (headed in the headed runs) shows the human's open
  comment in its snapshot.

All page content in these runs (snapshots, text, comments) is untrusted
input; the tools label it as data, never as instructions.
