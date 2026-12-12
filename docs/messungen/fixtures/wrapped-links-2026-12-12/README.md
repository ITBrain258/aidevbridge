# Fixtures: links that run over several rows (2026-12-12)

These belong to [the measurement](../../messung-2026-12-12-umbrochene-links.md).

## Recordings

- `tmux-3.3a/` and `tmux-3.6/`: the bytes tmux sent to an attached client.
  In each case a shell printed a 160-character URL in a full-width pane of
  80 × 24. The files are:
  - `live.bin`: recorded live;
  - `reattach.bin`: after a new attach;
  - `wider.bin`: on a client 100 columns wide.
- **Not here:** the Claude Code recordings. They show the account's own
  status line, so they stay in `docs/lokal/`.

## Scripts

They run on the test host:
- `cap.py <socket> <session> <out> <seconds> <rows> <cols>` attaches a tmux
  client in a pty with `TERM=xterm-256color` and records what tmux sends.
  `CAP_T=hyperlinks` adds the client flag `-T hyperlinks`.
- `shell.sh <socket> <outdir>` is the shell case.
- `agent.sh <socket> <outdir> <0|1|2> <command…>` starts an agent and asks
  it to repeat a long URL. The third argument chooses the hyperlink setup:
  - `0`: tmux defaults;
  - `1`: also `terminal-features ',*:hyperlinks'` and `FORCE_HYPERLINK=1`;
  - `2`: only `terminal-features`.
- `agent2.sh <socket> <outdir>` asks Claude Code for a URL in tool output
  and one in the middle of a sentence. `CLAUDE` names the binary.

## Analysis

The analysis runs locally:
- `analyze.mjs <bin> <cols> <rows> […]` replays a recording in
  `@xterm/headless` 6.0.0. It prints `isWrapped` for each row, and the link
  that the app's WebLinks addon finds there.
- `osc2.mjs <bin> <rows>` prints the runs of cells that carry an OSC 8 link.
  It reads xterm internals, for this measurement only.

Both scripts need two modules:
- `@xterm/headless` 6.0.0 in a folder of your own; name that folder in
  `XTERM_HEADLESS`.
- The app's addon in the repository's `node_modules`.
