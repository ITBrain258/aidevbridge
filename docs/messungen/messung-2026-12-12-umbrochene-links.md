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
- **Files:** the scripts and the shell recordings are in
  [`fixtures/wrapped-links-2026-12-12/`](fixtures/wrapped-links-2026-12-12/).
  The Claude Code recordings show the account's own status line, so they
  stay out of the repository.
- **Not covered:** the recording client answered no terminal queries, and
  the app's own attach forms were not used (see result 6).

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
   - **Where Claude Code breaks:** every break inside a URL sat at the right
     edge of its region, whatever character came next. That edge is column 80
     in the answer and in the tool output. In the echo of the prompt it is
     column 79, and the row ends with a space. A URL that does not fit the
     rest of a row may first move whole to the next row.
3. **Claude Code sends these links as OSC 8 hyperlinks, under tmux too.**
   - **Each piece carries the full URL.** `FORCE_HYPERLINK` is not needed.
   - **tmux 3.6 drops them unless the client has a feature.** It stores the
     link, but sends it only to a client with the terminal feature
     `hyperlinks`. tmux's default `terminal-features` give `xterm*` no
     hyperlinks, and a recording with those defaults held no OSC 8.
   - **For the app this is inferred, not measured.** tmux can also learn
     features from a terminal's answers to its queries. xterm.js 6 answers
     DA2 but not XTVERSION, and the reported symptom fits a client without
     OSC 8.
   - **With the feature, xterm received OSC 8** for:
     - the answer text,
     - the output of a tool,
     - a URL with hyphens in the middle of a sentence. It broke at the right
       edge, between `here` and `/final`.

     Two ways turned the feature on: the server option
     `terminal-features ',*:hyperlinks'`, or the client flag
     `tmux -T hyperlinks attach`.
   - **The pieces add up to the URL exactly.** In each case:
     - the cells of every piece carry the full URL;
     - the indent carries none;
     - the pieces in their order spell the URL exactly.
   - **Only the final screen was checked.** While the answer streamed, Claude
     Code sent links with a cut-off target and replaced them later. It is
     not measured whether a row that scrolls into the history while the
     answer streams keeps such a cut-off target.
4. **xterm 6 turns OSC 8 into one link per row.** This is in
   `OscLinkProvider`, which has a TODO for the other rows.
   - **What works:** the pointer on any piece gives the full URL.
   - **The underline:** only the row under the pointer is underlined.
   - **The check fails:** the app's check `linkShowsTarget` in
     `src/terminal.ts` compares the URL with the visible text of that one
     row. So with OSC 8 turned on as it is, every Ctrl+click on a wrapped
     link would open the confirmation, not the link.
5. **OSC 8 by tmux version.**
   - **3.3a keeps no OSC 8.** `capture-pane -e` returns the text without
     the link, so there is nothing to forward. A client with
     `-T hyperlinks` attaches there without an error.
   - **3.6 keeps it in `capture-pane -e`,** so a restored history would keep
     its links.
6. **Both ways need tmux 3.2 or later.**
   - **What tmux's `CHANGES` file says:** the `-T` flag and the
     `terminal-features` option came with tmux 3.2, and OSC 8 support with
     3.4.
   - **The client flag:** the app accepts tmux 3.0, so `-T` would break the
     attach on 3.0 and 3.1 unless it is sent only where it is known to work.
   - **The server option:** tmux 3.3a accepts
     `set -as terminal-features ',xterm-256color:hyperlinks'` with exit code
     0 and ignores the feature.
   - **Measured only in a plain form:** `-T` was used with a plain `attach`,
     not with the app's guarded `if-shell` call, and not with `-E` on the
     default socket.
7. **Codex was not measured.** The test host's Codex 0.93 refused the
   configured model. Its echo of the prompt broke a URL after `-` and after
   `/`: one row held only `test/`. That echo carried no OSC 8.

## What follows

- **Where the fix lies:** the bug is in output that the program breaks
  itself, not in tmux or in the history restore.
- **The exact way is OSC 8.** It needs three things:
  - the app's client asks tmux for `hyperlinks`, only on tmux versions where
    that is measured. The first step is to measure this in the app's real
    attach forms;
  - `linkShowsTarget` accepts a link whose pieces over several rows spell
    its target exactly;
  - the confirmation stays for every other case, for example a piece that
    reads as a complete but different address.
- **Its limit:** it helps only where tmux carries OSC 8, which is 3.4 or
  later; 3.6 is measured. The underline stays per row, as in xterm.
- **Hosts without OSC 8 need a guess:** on tmux 3.3a, and with programs that
  send no OSC 8, the only way is to guess the continuation from the text.
  - **What helps the guess:** Claude Code's breaks all sat at the right edge
    of their region, so it can ask for a row that is full.
  - **What it can get wrong:** it can still join a URL with the next row's
    first word, when a URL ends exactly at the edge and the next row starts
    with an indented word.
  - **Codex:** it broke its echo at `-` and `/`, so a guess that asks for a
    full row would not catch those breaks.

The choice between these ways is stand.md point 24.

## Addendum: the OSC 8 way, measured

The maintainer chose the OSC 8 way the same day. It was measured with the
change on its branch, on both hosts, each run with its own sockets.
- **Setup:**
  - **The pane:** a script printed two links the way Claude Code breaks
    them at 80 columns. One ran over two rows, as in an answer; one over
    three rows, as in tool output. Every piece carried the full target as
    OSC 8.
  - **The attach forms:** the app's three forms ran in a pty with
    `TERM=xterm-256color`, each without and with `-T hyperlinks`:
    - by name (`set -g status off ; attach -t =<name>`);
    - the guarded attach of the own socket, inside the wrapper;
    - the guarded `attach-session -E` of the default socket. A second own
      socket stood in for the default one.

    The two guarded command lines came from the app's own builders.
  - **Files:** the scripts and four recordings are in
    [`fixtures/wrapped-links-fix-2026-12-12/`](fixtures/wrapped-links-fix-2026-12-12/).
- **3.6, OSC 8:** without `-T`, no form received OSC 8. With it, every
  form received each piece with its full target.
  - **Link ids:** tmux gives every piece an id of its own (`id=tmux1`,
    `id=tmux2`, …), also two pieces of the same target.
- **3.6, the other bytes:**
  - **Own socket, both forms:** with OSC 8 stripped, the recording with
    `-T` equals the one without, byte for byte.
  - **Default socket form:** its first recording without `-T` differed in
    one cursor move. Two more of each, with the clock of the status line
    masked, matched the recordings with `-T`.
- **3.6, the client:** `list-clients` showed the same flags with and
  without `-T`; only `client_termfeatures` gained `hyperlinks`. Both
  guarded forms printed the wrapper's `W` line.
- **3.3a:** a client with `-T hyperlinks` attached by name without an
  error. It got no feature and no OSC 8, and its recording equaled the one
  without. The app sends no `-T` there.
- **Which opens get `-T`:** only the bound attach, on the own and on the
  default socket: a tile that holds its session's binding from a list.
  - **From the code, not measured per path:** the open from the list, a
    tile restored at start and a new session all mount after a list wrote
    the binding.
  - **By name:** a tile without a binding attaches by name and stays
    without `-T`. That attach sends no command on the control connection,
    and the version query should not make it send one.
  - **Cost:** one more command on the control connection per bound open,
    within the open's deadline.
- **The check in the frontend:** the recordings with `-T` were replayed in
  `@xterm/headless` 6.0.0, and so were the Claude Code recordings of this
  note.
  - **How it was asked:** `linkShowsTarget` (`src/terminal-links.ts`) was
    asked for every run of cells with a link, with the range xterm reports.
  - **The result:** every piece passed, also after its rows had scrolled
    into the scrollback. That is 5 of 5 in each recording with `-T`, and 2
    of 2, 2 of 2 and 8 of 8 in the Claude Code ones.
  - **The rows around the link:** before its first character the first row
    holds only a space, a bracket or a quote, and after its last character
    the last row only a space, a bracket, a quote or closing punctuation.
    Only rows inside the buffer count, and at most 1024 of them per link.
    The replays above were run again with these rules and gave the same
    results.
  - **The tooltip:** it names the full target whenever the hovered row
    alone does not show it, also for a link that opens at once. Links of
    other programs now arrive on 3.6 too, such as `file:` from
    `ls --hyperlink`; xterm makes no link of a target that is not http(s),
    and the tooltip checks the scheme a second time.
  - **A known limit:** a later row that reads like a host name without a
    scheme, such as `bank.example/login` under `https://evil.example/`,
    still opens at once. The first row shows the real host.
- **Live tests:** the suites `integration_commands` and
  `integration_default_socket` passed on both hosts with the change.
  - **The new test:** `a_bound_open_receives_osc8_links_on_tmux_36_only`
    found OSC 8 in tmux's redraw on 3.6 and none on 3.3a.
  - **The W/J confirmation:** the bound opens of both suites go through it,
    on 3.6 now with `-T`.
  - **A test that did not pass at first:** on 3.3a,
    `a_stalled_session_does_not_take_the_whole_connection_down` failed in
    the first full run and in a run of its own right after. It opens by
    name, a path the change leaves as it was. Then it passed three times
    with the backend of `main` and three times with the change. In the run
    that failed alone, only 79 % of the ack window arrived before the
    silence: above the test's threshold of 75 %, but the window may never
    have closed, so the guard had nothing to report.
- **Not covered:**
  - **Terminal queries:** the recording client answered none. tmux asked
    with DA2 and XTVERSION, and xterm.js answers only DA2.
  - **tmux 3.4:** no host had it, so the app sends no `-T` there yet.
  - **The restored history:** its rows come from `capture-pane -e`, not
    from the attach; on 3.6 they keep their links (result 5), but the
    check was not run on them.
  - **The app window:** a Ctrl+click there is a check by hand.
