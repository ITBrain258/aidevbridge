# Fixtures: the OSC 8 fix measured (2026-12-12)

These belong to the addendum of
[the measurement](../../messung-2026-12-12-umbrochene-links.md).

## Recordings

`tmux-3.6/`: the bytes tmux 3.6 sent to a client in a pty of 80 × 24 with
`TERM=xterm-256color`. The pane had printed two links the way Claude Code
breaks them at 80 columns (`printer.sh`).
- `byname-plain.bin`, `byname-linked.bin`: the attach by name, without and
  with `-T hyperlinks`.
- `guarded-app-plain.bin`, `guarded-app-linked.bin`: the guarded attach of
  the own socket inside the wrapper, without and with `-T hyperlinks`. The
  wrapper's `W` line at the start is cut off: it named the test host's
  process, user and terminal.
- **Not here:** the recordings of the default socket's form. They show
  tmux's status line with the host's name, so they stay in `docs/lokal/`.

## Scripts

They run on the test host, in `/tmp/abtest_20261212_osc8`:
- `setup.sh <socket>` starts a server with one session running
  `printer.sh`, prepared like the app's own socket, and prints the pane's
  identity.
- `run.sh <socket> <name> <linefile>` records the command line in
  `<linefile>` for 3 s with `capcmd.py` and lists the clients meanwhile.
- `capcmd.py <out> <secs> <rows> <cols> <linefile>` runs a command line
  through `sh` in a pty of a fixed size and records every byte. It answers
  no terminal queries.
- `count.sh` counts the OSC 8 openings per recording.

The guarded command lines came from the app's own builders; they hold the
pane's identity, so they are not kept.

## Analysis

Locally:
- `cmp.py <plain> <linked>` strips OSC 8, and a `W` line if there is one,
  and compares the rest byte for byte.
- `replay.mjs <bin> <rows> <src/terminal-links.ts>` replays a recording in
  `@xterm/headless` 6.0.0 (folder in `XTERM_HEADLESS`). For every run of
  cells with a link it asks the app's `linkShowsTarget`, then again after
  the rows scrolled into the scrollback. It reads xterm internals, for this
  measurement only.
