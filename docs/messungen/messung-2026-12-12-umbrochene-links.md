# Measurement: links that run over several rows

As of 2026-12-12. The maintainer reported that a link which runs over several
rows of a session is underlined only in its top row. Ctrl+click then opens
only the part in that row, not the whole link.

## Setup

- **Hosts:** two test hosts, `192.0.2.10` with tmux 3.3a (Debian 12) and
  `192.0.2.20` with tmux 3.6 (Ubuntu 26.04).
- **Isolation:** each run used its own socket `abtest_<date>_link<n>`. Its
  server was ended afterwards, and its dead socket file was removed.
- **Pane setup, as in the app:** a full-width window of 80 × 24 (once
  80 × 30), with `status off` and the app's
  `terminal-overrides ',*:smcup@:rmcup@'`.
- **Recording:** a tmux client attached in a pty with
  `TERM=xterm-256color`, the same TERM as the app's PTY request. Every byte
  tmux sent to it was recorded.
- **Replay:** the recordings ran through `@xterm/headless` 6.0.0, the core
  version the app uses, and through the app's WebLinks addon 0.12.0. Which
  cells carry an OSC 8 link was read from xterm's internal buffer, for the
  measurement only.
- **Agent:** Claude Code 2.1.346 with the Haiku model on the 3.6 host. The
  prompts asked it to:
  - repeat an `example.com` URL of 140 to 160 characters,
  - run `echo <url>`,
  - put a URL with many hyphens in the middle of a sentence.
- **Kept locally:** the scripts, the recordings and the screen dumps are in
  `docs/lokal/`. The recordings show the account's own status line, so they
  stay out of the repository.

## Results

1. **Soft wraps arrive intact.** A shell printed a 160-character URL in a
   full-width pane. It was checked on both tmux versions in three cases:
   - live,
   - after a reattach,
   - on a client 100 columns wide.

   In every case xterm marked the continuation row as `isWrapped`, and the
   addon found the whole URL. So for a soft wrap in a full-width pane, tmux
   lets the outer terminal do the wrap. The history restore uses
   `capture-pane -J`, so xterm wraps those lines itself.
2. **Claude Code breaks the line itself.** This is the reported bug.
   - **How it looks:** the answer row ends with a piece of the URL. The next
     row starts with an indent, then the rest. The indent is two spaces
     after `●` and five under a tool result's `⎿`.
   - **What xterm and the addon do:** xterm gets two separate rows (`isWrapped`
     false), and the addon finds only the first piece: 78 of 140 characters.
   - **Where Claude Code breaks:** in the middle of a word at the right edge,
     and also after `-` or before `/`. The echo of the prompt broke after
     `wrap-` and left that row one column short.
3. **Claude Code sends these links as OSC 8 hyperlinks, under tmux too.**
   - **Each piece carries the full URL.** `FORCE_HYPERLINK` is not needed.
   - **tmux 3.6 drops them today.** It stores the link, but sends it only to
     a client with the terminal feature `hyperlinks`. The app's client lacks
     that feature: tmux's default `terminal-features` give `xterm*` no
     hyperlinks. A recording with today's settings held no OSC 8.
   - **With the feature, xterm received OSC 8** for:
     - the answer text,
     - the output of a tool,
     - a URL in the middle of a sentence,
     - a break before `/`.

     Two ways turned the feature on: the server option
     `terminal-features ',*:hyperlinks'`, or the client flag
     `tmux -T hyperlinks attach`.
   - **The pieces add up to the URL exactly.** In each case:
     - the cells of every piece carry the full URL;
     - the indent carries none;
     - the pieces in their order spell the URL exactly.
4. **xterm 6 turns OSC 8 into one link per row.** This is in
   `OscLinkProvider`, which has a TODO for the other rows.
   - **What works:** the pointer on any piece gives the full URL.
   - **The underline:** only the row under the pointer is underlined.
   - **The check fails:** the app's check `linkShowsTarget` in
     `src/terminal.ts` compares the URL with the visible text of that one
     row. So with OSC 8 turned on as it is, every Ctrl+click on a wrapped
     link would open the confirmation, not the link.
5. **OSC 8 by tmux version.**
   - **3.3a drops OSC 8 entirely.** `capture-pane -e` returns the text
     without the link. Attaching with `-T hyperlinks` works but brings
     nothing.
   - **3.6 keeps it in `capture-pane -e`,** so a restored history would keep
     its links.
6. **Both ways need tmux 3.2 or later.**
   - **The client flag:** `-T` exists only since tmux 3.2. The app accepts
     tmux 3.0, so the flag would break the attach on 3.0 and 3.1 unless it
     is sent only where it is known to work.
   - **The server option:** `terminal-features` also exists since 3.2. tmux
     3.3a accepts `set -as terminal-features ',xterm-256color:hyperlinks'`
     with exit code 0 and ignores the feature.
7. **Codex was not measured.** The test host's Codex 0.93 refused the
   configured model. Its echo of the prompt broke a URL after `-` and after
   `/`: one row held only `test/`. That echo carried no OSC 8.

## What follows

- **Where the fix lies:** the bug is in output that the program breaks
  itself, not in tmux or in the history restore.
- **The exact way is OSC 8.** It needs three things:
  - the app's client asks tmux for `hyperlinks`, only on tmux versions where
    that is measured;
  - `linkShowsTarget` accepts a link whose pieces over several rows spell
    its target exactly;
  - the confirmation stays for every other case, for example a piece that
    reads as a complete but different address.
- **Its limit:** it helps only where tmux carries OSC 8, which is 3.4 or
  later; 3.6 is measured. The underline stays per row, as in xterm.
- **Hosts without OSC 8 need a guess:** on tmux 3.3a, and with programs that
  send no OSC 8, the only way is to guess the continuation from the text.
  That guess can join a URL with the next row's first word, for example
  when a URL ends at the right edge and the next row starts with an
  indented word.

The choice between these ways is stand.md point 24.
