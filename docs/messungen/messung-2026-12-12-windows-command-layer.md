# Measurement: the command layer for Windows hosts

As of 2026-12-12. The host platforms spec (§3.1) names candidates for how the
app builds commands on a Windows host. Phase 2 has to measure them before one
is chosen. This report measures them, together with the attach line of psmux.

**Setup.** The same Windows 11 PC as in the
[psmux report](messung-2026-12-12-windows-psmux.md) (build 26300), reached
over `localhost`:
- **SSH server:** Win32-OpenSSH 9.5, `DefaultShell` not set, so `cmd.exe`
  runs every command.
- **Login:** a key of an account in the Administrators group. That login runs
  with High Mandatory Level, so **every result here is for an elevated
  login**. The app will need an account without administrator rights (finding
  17 of the psmux report), and that account was not measured.
- **Software:** psmux 3.4.0, Windows PowerShell 5.1. Python 3.15 ran only as
  a test tool: an argv echo that prints its arguments as base64 of UTF-8
  JSON, so no code page can change them on the way back.
- **Isolation:** every psmux call used the namespace `-L abtest_wcl`.

There were two clients:
- **OpenSSH client:** `ssh` with a new connection per call. This one is
  needed for the long-lived worker, which reads stdin.
- **russh:** the app's own transport, over one warm connection, as the app
  holds it. Its probe ran as a test that was not committed.

The scripts and the console output, with placeholders, are in
`fixtures/windows-command-layer-2026-12-12/`. Timings over the OpenSSH client
carry a connection setup of about 0.67 s. The tables below therefore use the
russh numbers where both exist.

## The candidates

| Name | What runs on the host |
| --- | --- |
| **B: cmd line** | a plain command line such as `psmux -L ns list-panes …`, parsed by cmd |
| **A: PowerShell per call** | `powershell -NoProfile -NonInteractive -EncodedCommand <base64>` for each psmux call. In A the script calls psmux with `&`. In A2 it starts psmux through `ProcessStartInfo` with a ready command line, without a shell |
| **C: PowerShell per round** | one `-EncodedCommand` that runs every psmux call of a status round |
| **D: worker** | one long-lived `powershell -EncodedCommand` per connection. It reads one request per line on stdin (base64 of JSON: program, command line, deadline) and answers one line (base64 of JSON: exit code, stdout, stderr). It starts each program through `ProcessStartInfo` |
| **E: control mode** | `psmux -C attach -t =name` with requests on stdin, answers in `%begin`/`%end` blocks |

For A2, C and D, the command line of a program follows the rules of
`CommandLineToArgvW` (`winquote` in `harness.py`).

## Results

### Injection

1. **Only D carries every argument unchanged.** All 26 arguments went
   through B, A, A2 and D to the argv echo:
   - shell characters of cmd and sh;
   - `%PATH%`, `!PATH!` and `^`;
   - embedded `"` and `\"`;
   - a trailing `\`, with and without a space before it;
   - `$env:…`, `` `$( … ) ``, `#{session_name}`, `--%` and `@args`;
   - typographic quotes;
   - an empty string;
   - `ä✳日本`.

   | Candidate | Arguments changed |
   | --- | --- |
   | B, each argument in `"…"` | 7: `%PATH%`, `x" & echo INJECTED & "`, embedded `"` or `\"`, a trailing `\`, and a trailing `\` after a space (twice) |
   | B, quoted for `CommandLineToArgvW` | 5: `%PATH%`, `x" & …`, `feat\|x$(id)`, `a^b` and `a<b`. cmd parses the line before the program does |
   | A, PowerShell's `&` | 8: the empty string, the three with an embedded `"`, `--%`, the typographic quotes, and a trailing `\` after a space (twice) |
   | A2, `ProcessStartInfo` | 1: `‘;echo INJECTED;’` |
   | D, worker | 0 |

   These rounds end at the argv of the echo. Finding 4 follows the values
   on into psmux.
2. **PowerShell ends a `'…'` literal at a typographic quote.** U+2018 and
   U+2019 count as single quotes in PowerShell's parser. A script that puts
   a value into a `'…'` literal is not safe if it doubles only `'`. That is
   why A2 failed. D passes for a different reason: it never parses a value as
   script text. Whatever builds PowerShell text has to carry each value as
   base64 and decode it on the host, as `remote::build` does for sh.
3. **cmd cannot carry data.** `%VAR%` is expanded even inside `"…"`. `^`,
   `<` and `|` work outside quotes. No quoting is right for both cmd and
   `CommandLineToArgvW`. A cmd line can carry only fixed words, numbers and
   names the app generated from a safe alphabet.
   - **Batch shims:** For the same reason the worker may start only `.exe`
     files. A `.cmd` or `.bat` brings cmd back. On this PC `claude` and
     `psmux` both resolve to an `.exe`.
4. **psmux reads a value that starts with `-` as an option.** The 26 values
   plus 11 for psmux's own parser went through the worker into
   `select-pane -t =inj1 -T <value>`, and `#{pane_title}` was read back as
   raw bytes. The 11 were `x;`, `;`, `x\;`, `a;b`, `#{session_name}`,
   `#(echo INJECTED)`, `#[fg=red]x`, `=inj1`, `-t`, `##` and a tab.
   - **Exact:** 35 of 37 came back unchanged. psmux neither split at `;`
     nor expanded `#{…}` or `#(…)` in a title.
   - **Empty value:** The empty value left the default title, the machine
     name.
   - **`-t`:** psmux read the value `-t` as an option. The title stayed
     unchanged, and the exit code was still 0.

   Values that start with `-` therefore have to be refused, or kept out of
   places where psmux looks for options. Whether psmux honours `--` was not
   measured.

### Bytes

5. **psmux writes UTF-8, and cmd passes it unchanged.** The pane title
   `✳ Claude äß 日本` was set through a cmd line and read back byte-exact by
   B, by A2 when it copies the raw bytes, and by D.
6. **PowerShell's `StandardOutput.ReadToEnd()` breaks it.** It decodes with
   the console's OEM code page, and `✳` came back as `Ô£`. Every reader has to
   copy the raw bytes (`BaseStream`), or set `StandardOutputEncoding` to UTF-8.

### Latency over a warm russh connection

7. **Every exec costs about 0.1 s before psmux runs.** Medians of 10 calls
   after a first one:

   | Command | Median |
   | --- | --- |
   | empty exec (`rem`) | 114 ms |
   | `cmd.exe /c ver` | 176 ms |
   | `psmux -V` | 215 ms |
   | B: `list-panes` of one session | 203 ms |
   | B: `list-sessions` | 233 ms |
   | A: empty PowerShell | 657 ms |
   | A2: one psmux call | 964 ms |
   | `claude agents --json` | 459 ms |
   | process table through CIM, in a new PowerShell | 1176 ms |
   | the same, the third query inside one PowerShell | 171 ms (inside the script) |

8. **A status round with N sessions needs N+1 psmux calls.** psmux runs one
   server per session (psmux report, finding 4), so every session costs a
   `list-panes`.

   | Round | 1 session | 4 sessions | 8 sessions |
   | --- | --- | --- | --- |
   | B, one exec after another | 470 ms | 1083 ms | 2028 ms |
   | C, one `-EncodedCommand` | 1181 ms | 1484 ms | fails: "The command line is too long." |
   | D, one call after another (OpenSSH client) | 368 ms | 840 ms | 1500 ms |

9. **cmd caps `-EncodedCommand` at about 3000 characters of script.** cmd
   accepts lines up to 8191 characters, and `-EncodedCommand` grows the
   script 2.7 times (UTF-16, then base64).
   - **Over russh:** C with 9 calls failed there; the length of that line was
     not recorded.
   - **In `extra.py`:** A script with each of the 9 calls written out twice
     was 20770 characters. With the arguments in an array and one function,
     the same work took 5442.
10. **Calls started together are much faster.** Inside one warm PowerShell,
   the psmux calls of a round took:

   | Calls | One after another | Started together |
   | --- | --- | --- |
   | 2 | 177–201 ms | 97–112 ms |
   | 5 | 395–397 ms | 155–169 ms |
   | 9 | 723–840 ms | 195–227 ms |

   The worker could start its calls this way, but that was not measured
   in the worker itself. Concurrent exec channels over one connection were
   not measured either, see "Still open".

### The worker (D)

11. **Windows PowerShell 5.1 reads only the first line from
    `[Console]::OpenStandardInput()` over Win32-OpenSSH.**
    `[Console]::In`, `-InputFormat Text` and 1-byte reads all stalled after
    line one. The host's `$input` enumerator and pwsh 7 read every line.
    Started without SSH, the same 5.1 script read its second line too. The
    worker reads `$input`.
12. **A PowerShell that reads console stdin outlives its connection.**
    - **Found:** Eight PowerShell 5.1 processes blocked on console stdin.
      They came from the first worker attempts and the stdin trials, and
      one of them was started locally, without SSH.
    - **How long:** Some were still running almost an hour after they had
      started, long after their ssh clients had ended.
    - **Stopped:** All of them by PID, six in the middle of the runs and the
      last two (the `[Console]::In` and the 1-byte trials) at the end. With
    `$input`, no worker was left 3 s after the client was killed.
13. **A cold start costs about 3 s. After that, a call costs about 0.14 s.**
    The worker was ready 3.0 s after the connection, or 3.5 s with the
    connection setup. A call to
    `psmux -V` took 135 ms, a `list-panes` 141 ms, and `claude agents --json`
    475 ms.
14. **The worker ends a hung child at its deadline and keeps running.** A
    `ping -n 30` with a deadline of 2 s returned code −1 after 2.37 s. The
    next call answered in 135 ms.

### Processes after an exec ends

15. **Win32-OpenSSH does not end a command whose channel goes away.**
    - **Background child:** A `start "" /b ping -n 601` from an exec that
      ended normally was gone after 5 s. This matches finding 2 of the psmux
      report.
    - **Foreground command, client killed:** A `ping -n 603` whose ssh
      client was killed was still running after 150 s. It was then stopped
      by PID.
    - **Through russh:** A deadline with the connection still open, a closed
      connection and an aborted transport each left their `ping` running.
      Each was checked once, after 2–3 s.

    A psmux call that hangs past its deadline would keep running on the
    host. Only a parent on the host, such as the worker, can end it.

### Control mode (E)

16. **Control mode answers in about 5 ms, but it does not fit the poll.**
    - **Speed:** A `list-panes` answered in 4.7–7 ms, and every answer
      carried its `P|…` line.
    - **One server only:** A control client reaches only the server of its
      own session. On a client attached to `s1`, `list-panes -t =s2`
      returned `s1`'s pane, with no error. A poll would need one channel per
      session, and the channels of the terminals come out of the same
      `MaxSessions`.
    - **Attached flag:** The control client counts as attached
      (`#{session_attached}` 1), and the session list would show that.
    - **Pane output:** Pane output keeps arriving as `%output` lines.
      `refresh-client -f no-output` is accepted with an empty block, but the
      lines keep coming.
    - **Window size:** It stayed 120x30 with the control client attached.

### The attach line

17. **`psmux -L ns attach -t =name` works as the terminal's command
    line.** It ran through the app's PTY path (`open_attach_pending`) at
    120x30:
    - **Start:** The first output came after 84 ms. It was a full repaint
      (`ESC[H`, `ESC[2J`), with no text before the first escape and no
      `ESC[3J`.
    - **Resize:** A resize to 100x40 made the window 100x39 and brought a
      new repaint.
    - **Input and mouse:** Typed input came back. A mouse wheel in SGR
      encoding put the pane into copy mode.
    - **Connection drop:** When the connection dropped while attached, no
      client and no `psmux.exe` of that attach was left after 3 s.
18. **psmux switches more terminal modes on than tmux does for the app.**
    Without options it sends:
    - the alternate screen (`ESC[?1049h`);
    - mouse modes 1000, 1002, 1003 and 1006;
    - bracketed paste and focus events;
    - Windows Terminal's win32-input-mode (`ESC[?9001h`);
    - OSC sequences.

    `set -t <session> -ga terminal-overrides ",*:smcup@:rmcup@"` took away
    the alternate screen, as on tmux. The win32-input-mode and the mouse
    modes stayed.
19. **The status line is set per session's server.**
    - **Default:** It is on, and a 120x30 client got a 120x29 window.
    - **Turned off:** After `set -t s4 -g status off`, `show` and `#{status}`
      reported off, and the unattached window was 120x30. Another session's
      server still had it on.
    - **Open:** One run turned it off with `-g` before attaching, and the
      attached window was still 120x29. Whether a status line was painted
      there was not checked. The psmux report removed the status line with
      `set -t cc status off`, without `-g`.
20. **`detach-client` takes a bare name.**
    - `detach-client -s =att1` failed with `no session 'abtest_wcl__=att1'`,
      and the client stayed attached.
    - `detach-client -s att2` closed the PTY channel after 270 ms. Its last
      bytes reset the mouse, bracketed paste, focus and win32-input modes.
    - **Open:** Whether a bare name in `detach-client -s` also matches a
      prefix was not measured. The app relies on `=name` for an exact
      match.
21. **The end of an attach does not say why it ended.** Through
    `ssh -tt`, the attach line exited with 0 after `detach-client` and with 0
    after `kill-session`. Neither printed a message.

### Clean-up

22. **What was left on the host:**
    - No session and no psmux process of `abtest_wcl`, and no test `ping`.
      The round trip of finding 4 had started a new warm server, which a
      last `kill-server` in the namespace ended. No PowerShell with
      `-EncodedCommand` was left.
    - psmux keeps a 16-byte and an 18-byte marker per namespace in
      `~\.psmux\instances` and `~\.psmux\killed`. Those of `abtest_wcl` are
      still there, and so is one of `abtest_win` from the first spike, which
      that report missed. They were left alone, because what psmux does with
      them is not known.

## What this means for §3.1 of the spec

- **D, the worker, is the only candidate that meets the first two
  conditions of §3.1.** The third, any `DefaultShell`, is expected because
  its line starts with `powershell`, but it was not measured.
  - No value is parsed by cmd or PowerShell (finding 1), and in psmux
    titles no value was split or expanded (finding 4). psmux's own option
    parser still needs a rule: no value that starts with `-`.
  - A round with 8 sessions fits the budget: 1.5 s one call after another
    (finding 8), plus 0.5 s for `claude agents --json`. If the worker starts
    the calls together, the round could take about 0.2 s. That number comes
    from one warm PowerShell, not from the worker (finding 10).
  - It is the only candidate that can end a hung psmux call on the host
    (findings 14 and 15).
  - It could read the process table without a new PowerShell (171 ms against
    1176 ms, finding 7). The measured worker only starts programs, so this
    would be an extension.
- **What D costs:**
  - The transport needs an exec channel with stdin, which it does not have
    today.
  - D holds one channel per host.
  - D pays about 3 s once per connection.
- **B stays for fixed lines only:** the probe `cmd.exe /c ver`, and perhaps
  the first list while the worker starts. That list would use session IDs
  and generated names only.
- **A and C need a different form:** values as base64 decoded on the host,
  `$ProgressPreference = 'SilentlyContinue'` against the CLIXML progress
  records on stderr, and raw bytes. C also has to stay under cmd's line cap.
  That makes them a fallback, not the main path.
- **E is out** (finding 16).

## Still open

- **Another default shell:** a `DefaultShell` of PowerShell, the case B is
  most exposed to, with both probe lines and `preflight::check` measured
  again. This needs the maintainer's go, because it changes HKLM.
- **Accounts:** an account without administrator rights, for psmux, for the
  process table through CIM, and for the worker.
- **Concurrent exec channels over one russh connection,** which B would
  need for a round with 8 sessions. The run was stopped by the client's
  memory guard.
- **The worker through russh:** it ran only through the OpenSSH client.
  Still to be seen: an exec channel with stdin in the app's transport, and
  whether the worker sees EOF when its channel closes while the connection
  stays.
- **Through russh:** the long check of a deadline exec with the connection
  open, a control client next to a larger PTY client, and whether an
  attached session with `status off` paints a status line. The same run
  did not finish.
- **psmux and Claude Code versions:** psmux versions other than 3.4.0, and
  `claude agents --json` with Claude panes in psmux sessions.
