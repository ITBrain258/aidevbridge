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
  17 of the psmux report). Such an account was measured later on a second
  machine (findings 23 to 31).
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

   Both CIM rows hold for an admin login only. An account without admin
   rights gets "Access denied" from WMI over SSH (finding 23).

8. **A status round with N sessions needs N+1 psmux calls.** psmux runs one
   server per session (psmux report, finding 4), so every session costs a
   `list-panes`.

   | Round | 1 session | 4 sessions | 8 sessions |
   | --- | --- | --- | --- |
   | B, one exec after another | 470 ms | 1083 ms | 2028 ms |
   | C, one `-EncodedCommand` (russh probe) | 1181 ms | 1484 ms | fails: "The command line is too long." (finding 29) |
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

## A second machine and an account without admin rights

**Setup.** A second Windows 11 Pro machine, reached over the LAN. It is a
freshly installed VM with the same build 26300, 4 logical CPUs and 3.9 GB
RAM.
- **SSH server:** Win32-OpenSSH 9.5, installed as the optional feature.
  `DefaultShell` is not set, so cmd.exe runs every command.
- **Accounts:** Both log in by key.
  - **Admin account:** the account from the installation. It is in the
    Administrators group and runs with High Mandatory Level over SSH.
  - **Standard account:** a new account, in the Users group only. It runs
    with Medium Mandatory Level, and its token has no Administrators group.
- **Software:** psmux 3.4.0 through winget at user scope, once per account,
  and Windows PowerShell 5.1. At first there was no Python. Claude Code
  (finding 32) and Python (finding 36) came later, for the admin account
  only.
- **Client:** only the OpenSSH client, with a new connection per call. The
  connection setup cost 0.44–0.45 s there.
- **Observer:** The admin account counted leftover processes through WMI,
  because the standard account gets no WMI (finding 23). Everything else ran
  as the account named.

Three things were not repeated:
- **The 26 arguments of finding 1 for the standard account:** The standard
  account has no Python for the argv echo. The admin account ran them later
  (finding 36). The rules of cmd and `CommandLineToArgvW` do not depend on
  the account.
- **`claude agents --json` for the standard account:** Claude Code was
  installed later for the admin account only (finding 32).
- **The russh probe.**

The output is in `results-second-machine.txt` in the fixtures. The new
scripts are `nonadmin.py`, `toolhelp.py`, `agentcheck.py`, `agentwait.py`
and `agentwait2.py`.

23. **WMI refuses the standard account over SSH.**
    - **Measured:** As the standard account, `Get-CimInstance
      Win32_Process` and `Get-WmiObject Win32_Process` both failed with
      "Access denied". On the same machine, the same query as the admin
      account returned 157 processes in 465 ms.
    - **Slow refusal:** The refusal came after 5.84 s and 5.86 s, in two
      runs. That is longer than the whole poll budget
      (`STATUS_POLL_TIMEOUT`, 5 s), so trying CIM first and falling back
      would use up the round.
    - **Likely cause:** Both accounts' SSH tokens carry
      `NT AUTHORITY\NETWORK`. By default, WMI's namespace security grants
      Remote Enable to Administrators only. That would explain the refusal,
      but the namespace security was not changed to test it.
    - **Only key logins:** The standard account was measured with a key
      login only. A password login of the admin account carried `NETWORK`
      too, so a password login of the standard account would probably be
      refused as well. That was not measured.
    - **`Get-Process`:** It works for the standard account and lists 142
      processes. It shows a path for only 10 of them, presumably the
      account's own; their owners were not checked. Windows PowerShell 5.1
      gives no parent pid.
    - **Affected:** The CIM rows of finding 7 hold for an admin login only.
      So does the process tree through `Win32_Process` (psmux report,
      finding 15).
24. **Toolhelp reads the process table without WMI.**
    `CreateToolhelp32Snapshot`, compiled through `Add-Type`, worked for both
    accounts:
    - **Content:** the pid, parent pid and program name of every process,
      other accounts' processes included (156 and 157 processes).
    - **Cost:** `Add-Type` took 1.03 s as the standard account and 0.56 s
      as the admin account, once per PowerShell. After that, a snapshot took
      3–12 ms.
    - **Pane to program:** For both accounts, it found the `PING.EXE` typed
      into a pane as a child of `#{pane_pid}`.
    - **Missing:** Toolhelp itself gives neither the command line nor the
      full path. Two more calls give both for the account's own processes
      (finding 32).
    - **Temporary files:** During the compile, `Add-Type` created 8 files in
      the account's `%TEMP%` (`.cs`, `.cmdline`, `.dll`, `.out`, `.err` and
      `.tmp`). None was left afterwards.
    - **Language mode:** It was FullLanguage. Constrained Language Mode,
      which managed machines may impose, is expected to block `Add-Type`.
      That was not measured.

    The compile fits the worker, which pays it once per connection, but not a
    new PowerShell per round.
25. **winget needs two registrations for an account that never logged on at
    the console.**
    - **At first:** The standard account had no `winget`. App Installer is
      presumably registered at an account's first console logon, and this
      account had only logged on over SSH.
    - **First registration:**
      `Add-AppxPackage -RegisterByFamilyName -MainPackage Microsoft.DesktopAppInstaller_8wekyb3d8bbwe`
      over SSH made `winget` available.
    - **The source:** `winget install` then failed with `0x8a15000f` ("Data
      required by the source is missing"). Its log shows why: adding the
      source package failed with `0x80073D19` ("An error occurred because a
      user was logged off"). A key login over SSH could not add a new
      package.
    - **Second registration:** The same call for
      `Microsoft.Winget.Source_8wekyb3d8bbwe` registered the source package,
      which was already on the machine. The admin account's winget had used
      the same version; which install put it there was not determined. After
      that, the install worked.
    - **Open:** whether the second registration also works on a machine
      where no account has run winget yet.
26. **psmux lies at a different path, depending on whether winget could make
    links.** One install of each kind was measured:
    - **Admin account:** winget made links for `psmux`, `pmux` and `tmux` in
      `%LOCALAPPDATA%\Microsoft\WinGet\Links` and put that folder on the
      user `PATH`.
    - **Standard account:** It made no links, and the `Links` folder does
      not exist. Instead it put the package folder itself
      (`…\WinGet\Packages\marlocarlo.psmux_Microsoft.Winget.Source_8wekyb3d8bbwe`)
      on the user `PATH`.
    - **Why:** Symbolic links need admin rights or Developer Mode, which
      fits. winget's own reason was not looked up.

    For both accounts, `where psmux` found psmux in a new SSH connection, and
    the worker started it by name. The app has to find psmux through the
    `PATH`, not at a fixed path.
27. **Everything else behaved as with the admin login on the first
    machine:**
    - **Sessions:** A session started in one connection was there 5 s later
      in a new connection, for both accounts.
    - **Bytes:** The title `✳ Claude äß 日本` came back byte for byte
      through B, A2 and D (findings 5 and 6).
    - **Values into psmux:** Through the worker, 35 of the 37 values of
      finding 4 came back exact. The same two did not: the empty value left
      the machine name, and psmux read `-t` as an option.
    - **Worker:** A hung `ping` ended at its 2 s deadline with code −1 after
      2.23 s. The next call answered in 77 ms. No worker was left 3 s after
      its client was killed (findings 12 and 14).
    - **Leftovers:** The background child was gone after 5 s. The
      foreground command whose client was killed still ran after 150 s and
      was stopped by PID (finding 15).
    - **Control mode:** It answered in 3–4.7 ms (finding 16).
      - On a client attached to `s1`, `-t =s2` answered with `s1`'s pane.
      - `%output` kept coming after `no-output`.
      - The window stayed 120x30.
    - **Status line:** It is set per session's server (finding 19).
    - **Attach line:** Through `ssh -tt` it exited with 0 after
      `detach-client` (0.58 s) and after `kill-session` (0.81 s)
      (finding 21).
28. **The rights make no visible difference in speed.** The table uses the
    same harness over the OpenSSH client. Each value comes from one run:
    - **B, A and C:** a new connection per call, minus an empty exec (0.44–0.45 s
      on the second machine, 0.67 s on the first). One call is a median of 7,
      a round a median of 3.
    - **D:** timed inside the open channel, with nothing subtracted. The
      exception is the cold start, from which the empty exec is subtracted.

    | | First machine, admin | Second machine, admin | Second machine, standard |
    | --- | --- | --- | --- |
    | B: one `list-panes` | 27 ms | 42 ms | 45 ms |
    | A: one PowerShell with one psmux call | 663 ms | 1276 ms | 1097 ms |
    | C: one round, 1 / 4 / 8 sessions | 1030 / 1281 / 2032 ms | 1274 / 1449 / 1730 ms | 1327 / 1418 / 1623 ms |
    | D: cold start | 3036 ms | 4153 ms | 2184 ms |
    | D: one call | 141 ms | 64 ms | 62 ms |
    | D: one round, 1 / 4 / 8 sessions | 368 / 840 / 1500 ms | 156 / 365 / 720 ms | 164 / 363 / 617 ms |
    | process table through CIM, inside PowerShell | 548 ms | 311 ms | refused after 5861 ms |

    - **Between the accounts:** On the second machine the two accounts are
      close. The exception is the cold start, measured once each, which
      spread from 2.2 s to 4.2 s.
    - **Between the machines:** The machines differ in hardware, load and
      network (localhost against LAN). The first column only places the
      numbers.
    - **Calls started together:** Inside one warm PowerShell, 9 psmux calls
      of the standard account took 324–351 ms one after another and
      158–182 ms started together. On the first machine (finding 10) they
      took 723–840 ms and 195–227 ms.
29. **C with 8 sessions fits cmd's line when the script is short.** The
    harness's C script for 8 sessions has 1484 characters, which make 4014
    on the command line. On the second machine it returned all 9 answers.
    On the first machine the same script ran over the OpenSSH client in
    2032 ms; only the time was recorded there, not the answers. The failure
    in finding 8 came from the russh probe's longer script (finding 9).
30. **psmux's control mode writes a full log.** Each control client writes
    `~\.psmux\cc_debug.log` in the account's profile. It holds:
    - the SSH client's address and port;
    - the session name;
    - one line per request and one per answer, with the answer in full,
      pane titles included.

    It was there on both machines, about 5.7 KB after these runs. The attach
    line writes `ssh_input.log` (psmux report): the SSH variables, console
    modes and resizes. No typed input was in it. No other log appeared in
    `~\.psmux`.
31. **Clean-up on the second machine:**
    - **Processes:** No process of either account was left: no psmux, no
      `ping`, and no PowerShell with `-EncodedCommand`.
    - **Warm server:** A second `nonadmin.py` run of the standard account,
      after its clean-up, left a `__warm__` server
      (`server -s __warm__ … --spawner <pid>`). The admin account's clean-up
      did not reach it, because each account has its own `~\.psmux`.
      `kill-server` as the standard account answered "no server running",
      and 3 s later the server was gone. Whether `kill-server` ended it or it
      ended by itself was not determined.
    - **Markers:** Both accounts keep the markers of finding 22 in their
      `~\.psmux`.
32. **The agent of a pane without WMI.** The Toolhelp type got two more
    calls, each on a handle with `PROCESS_QUERY_LIMITED_INFORMATION`:
    `QueryFullProcessImageNameW` for the full path, and
    `NtQueryInformationProcess` with class 60 for the command line. Claude
    Code 2.1.346 was installed for the admin account only, through its native
    installer, so the Claude rows below hold for the admin account only.
    - **Claude in a pane:** typed into the pane's cmd. Toolhelp found
      `claude.exe` as the only child of `#{pane_pid}`. Its full path was
      `C:\Users\<user>\.local\bin\claude.exe` and its command line
      `claude`. The installer puts a full copy of `versions\2.1.346` there,
      with the same size and no link, and the process ran from that copy.
    - **The standard account:** For its `PING.EXE` in a pane, the same calls
      gave `C:\Windows\System32\PING.EXE` and the command line
      `ping  -n 60 127.0.0.1`, which cmd rebuilt with two spaces.
    - **Cost:** 6–7 ms for the path and command line of one process. The
      compile took 0.69 s (admin) and 0.76 s (standard), a snapshot
      12–14 ms.
    - **The row of `claude agents --json`:** Once the trust dialog was
      answered, the list held the pane's Claude with `kind=interactive`,
      `status=idle` and the pid of its `claude.exe`. That process's parent
      was `#{pane_pid}`, checked through CIM as the admin account. This is
      the binding `status.rs` uses.
    - **At the trust dialog:** While Claude showed the folder trust dialog,
      `claude agents --json` did not list it, at 12 s and at 30 s, although
      `#{pane_current_command}` already said `claude`. Whether Claude does
      the same on Linux was not checked.
    - **Clean-up:** `kill-session` ended the pane's `claude.exe` each time;
      none was left afterwards. The Claude that got past the trust dialog
      had written `~\.claude\sessions\<pid>.json`. After `kill-session`
      that file was gone at the next look, and `claude agents --json` no
      longer listed it.
33. **With these calls, the type no longer fits cmd's line.** The script
    then has 3172 characters, 8514 on the line as `-EncodedCommand`, over
    cmd's limit of 8191. cmd refused it with "The command line is too
    long." Through stdin (`powershell -Command -`) the same script ran.
    `toolhelp.py`'s script, with 1649 characters, still fit. So the type
    has to reach the host through stdin, as the worker's requests do.

## PowerShell as the default shell

**Setup.** The second machine, later the same day.
- **The change:** As the admin account, `DefaultShell` in
  `HKLM\SOFTWARE\OpenSSH` was set to Windows PowerShell 5.1
  (`…\WindowsPowerShell\v1.0\powershell.exe`), with no other value and no
  sshd restart. It was deleted again after the runs. Before and after, the
  key held no value.
- **Python:** For the argument rounds, Python 3.15 was installed for the
  admin account through winget at user scope. The standard account has no
  Python, so those rounds ran as the admin account only.
- **Client:** the OpenSSH client only, with a new connection per call.
  russh was not used.

The output is in `results-default-shell.txt` in the fixtures. The new
scripts are `probes.py`, `inject26.py`, `inject_detail.py`, `light_ps.py`
and `ids_ps.py`.

34. **sshd runs each command as `powershell.exe -c "<line>"`.** The parent
    of a command's PowerShell was
    `"c:\windows\system32\windowspowershell\v1.0\powershell.exe" -c "<line>"`;
    under cmd it was `"c:\windows\system32\cmd.exe" /c "<line>"`. So every
    exec starts a PowerShell first. An empty exec with the connection setup
    took 1.33 s (admin) and 1.55 s (standard), against 0.44 s and 0.45 s
    under cmd.
35. **Detection still finds Windows.** Each line over a new connection, one
    run each:

    | Line | cmd | PowerShell |
    | --- | --- | --- |
    | `uname -sr` | fails, 0.44–0.46 s | fails, 2.0 s (admin) and 4.0 s (standard) |
    | `cmd.exe /c ver` | `Microsoft Windows [Version …]`, 0.42–0.48 s | the same, 1.56–1.64 s |
    | `cmd /c ver` | fails ("'ver\"' is not recognized") | answers |
    | `ver` | answers | fails |
    | `echo %OS%` | `Windows_NT` | `%OS%` |

    Both probe lines together took 3.6 s (admin) and 5.6 s (standard),
    against about 0.9 s under cmd, each with two connection setups. The
    transport's default deadline for an exec is 15 s. Step 1b detects once
    per connection, though, and if the status poll asks first, the poll's
    5 s budget applies, which the standard account's time comes close to or
    exceeds.
36. **A B line becomes PowerShell code.** The 26 arguments of finding 1
    went through each candidate, first under cmd on this machine, then under
    PowerShell. Under cmd every candidate changed the same values as in
    finding 1.

    | Candidate | Changed under cmd | Changed under PowerShell |
    | --- | --- | --- |
    | B, each argument in `"…"` | 7 | 11 |
    | B, quoted for `CommandLineToArgvW` | 5 | 13 |
    | A, PowerShell's `&` | 8 | 8 |
    | A2, `ProcessStartInfo` | 1 | 1 |
    | D, worker | 0 | 0 |

    Under PowerShell, B did this to the values, in both forms unless named:
    - **Code ran:** In `"feat|x$(id)"`, PowerShell evaluated the
      subexpression `$(id)`. It looked for a command `id`, found none
      (stderr), and passed `feat|x` to the echo. In the second form, an
      unquoted `|` or `;` ended the echo's arguments, and PowerShell tried
      to run `x$(id)` and `colon` as commands. A command of that name would
      have run.
    - **Expanded or escaped:** `$env:USERNAME` reached the echo as the
      account's name. `` `$(echo INJECTED) `` lost its backtick, PowerShell's
      escape character, and nothing ran.
    - **Lost:** the empty string and `--%`. In the second form also
      `#{session_name}`, which PowerShell reads as a comment, and `@args`,
      a splat.
    - **Stopped the line with a parse error:** an embedded `"` (two
      values), `x" & echo INJECTED & "` and the typographic `“…”`, which
      PowerShell reads as quotes. In the second form also `tail\`; its
      backslash most likely escaped the closing quote that sshd puts around
      the line.
    - **Trailing backslashes in the first form:** `with space\` reached the
      echo as `with space"` and `two words\\` as `two words\`, as under cmd.

    The word INJECTED never appeared outside the echo's answer. None of the
    values that carry it used a form PowerShell evaluates inside `"…"`: the
    two with `"` or `“…”` failed to parse, `a';echo INJECTED;'` and
    `‘;echo INJECTED;’` arrived exact, and `` `$(echo INJECTED) `` lost only
    its backtick. `$(id)` shows that such a form runs. A, A2 and D are
    unchanged, because their values travel as base64, inside
    `-EncodedCommand` or on stdin.

    **psmux IDs in such a line:** sshd's form `powershell.exe -c "<line>"`
    was rebuilt on the host with `ProcessStartInfo`, under cmd as the
    default shell, so not through sshd itself (`ids_ps.py`). An unquoted
    `$16` (a session ID) and `@1` (a window ID) reached the echo as
    nothing, as a variable and a splat. An unquoted `#{pane_id}` turned the
    rest of the line into a comment. `%1`, `=s1`, `12345`, a generated name
    and `-t` arrived exact, and in `'…'` so did `$16`, `@1` and
    `#{pane_id}`. Under cmd `'` is no quote character, so no quoting fits
    both shells.
37. **The worker works unchanged.** Its line `powershell … -EncodedCommand …`
    now runs inside the default shell's PowerShell, a second PowerShell in
    the same channel. The requests on stdin reached it through the outer
    one. For both accounts:
    - A child at its 2 s deadline was ended after 2.2 s, and the next call
      answered.
    - After the client was killed, no PowerShell with the worker's line was
      left, the outer one included.

    As the admin account also:
    - The pane title `✳ Claude äß 日本` came back exact through B, A2 and D.
    - 35 of 37 values went into psmux unchanged, with the same two
      exceptions as in finding 4.
38. **Speed:** each exec pays for the PowerShell start. The harness ran as
    in finding 28. The baseline it subtracts now holds a PowerShell start.

    | | Admin, cmd | Admin, PowerShell | Standard, cmd | Standard, PowerShell |
    | --- | --- | --- | --- | --- |
    | Empty exec, subtracted below | 0.44 s | 1.33 s | 0.45 s | 1.55 s |
    | B: one `list-panes` | 42 ms | 273 ms | 45 ms | 135 ms |
    | A: one PowerShell with one psmux call | 1276 ms | 1565 ms | 1097 ms | 1419 ms |
    | C: one round, 1 / 4 / 8 sessions | 1274 / 1449 / 1730 ms | 1270 / 1347 / 1461 ms | 1327 / 1418 / 1623 ms | 1273 / 1510 / 1835 ms |
    | D: cold start | 4153 ms | 2120 ms | 2184 ms | 1997 ms |
    | D: one call | 64 ms | 57 ms | 62 ms | 62 ms |
    | D: one round, 1 / 4 / 8 sessions | 156 / 365 / 720 ms | 122 / 321 / 589 ms | 164 / 363 / 617 ms | 160 / 323 / 620 ms |
    | process table through CIM, inside PowerShell | 311 ms | 287 ms | refused after 5861 ms | refused after 5907 ms |

    - **B and A:** The empty exec grew by 0.9–1.1 s, the cost of the
      PowerShell start. Every B or A exec pays it, on top of the rows
      above. A round with 8 sessions in 9 B execs would take about
      11–12 s, more than twice the poll budget. That is an estimate from these rows,
      not a measured round.
    - **D:** Once it runs, the worker is as fast as under cmd. Its cold
      start comes on top of an empty exec that already holds one PowerShell
      start.
39. **Everything else behaved as under cmd:**
    - **Control mode:** 3–4 ms per call. A client asked for another session
      answered with its own session's pane (finding 16).
    - **`status off`:** set per session's server (finding 19).
    - **The attach through `ssh -tt`:** it exited with 0 after
      `detach-client` and after `kill-session` (finding 21).
    - **Leftovers:** A background child started with
      `Start-Process -NoNewWindow` was gone 5 s after its exec ended. The
      `ping` of a killed client still ran after 150 s and was stopped by PID
      (finding 15).
    - **Calls started together:** 9 psmux calls inside one warm PowerShell
      took 355–401 ms one after another and 162–177 ms started together
      (finding 10).
    - **The panes:** A psmux server started through this default shell ran
      its panes in PowerShell, `#{pane_current_command}` = `powershell`.
      Under cmd they ran cmd.
    - **Clean-up:** No process of either account was left. The value was
      deleted, and the key held no value again.

## What this means for §3.1 of the spec

- **D, the worker, is the only candidate that meets the conditions of
  §3.1.** For the third, any `DefaultShell`, Windows PowerShell 5.1 was
  measured: the worker ran unchanged inside it (finding 37). PowerShell 7
  and a bash as the default shell were not measured.
  - No value is parsed by cmd or PowerShell (finding 1), and in psmux
    titles no value was split or expanded (finding 4). psmux's own option
    parser still needs a rule: no value that starts with `-`.
  - A round with 8 sessions fits the budget: 1.5 s one call after another
    (finding 8), plus 0.5 s for `claude agents --json`. If the worker starts
    the calls together, the round could take about 0.2 s. That number comes
    from one warm PowerShell, not from the worker (finding 10).
  - It is the only candidate that can end a hung psmux call on the host
    (findings 14 and 15).
  - It could read the process table without a new PowerShell. The measured
    worker only starts programs, so this would be an extension:
    - **Through CIM, for an admin login only:** 171 ms against 1176 ms in a
      new PowerShell (finding 7). WMI refuses an account without admin
      rights over SSH, and the refusal takes longer than the poll budget
      (finding 23).
    - **Through Toolhelp, for any account:** The worker would compile it
      once per connection and then take a snapshot in milliseconds
      (finding 24). With `QueryFullProcessImageNameW` it gives what
      `status/title.rs` reads on Linux: the executable path of each child
      and grandchild, plus the parent pid (finding 32). The command line
      is readable too, but the Linux code never reads command lines. The
      larger type has to come through stdin (finding 33).
  - **It also works for an account without admin rights** (findings 23 to
    28), apart from the process table through CIM.
  - **psmux by name:** It starts `psmux` by name, and the account's `PATH`
    finds it wherever winget put it (finding 26).
- **What D costs:**
  - The transport needs an exec channel with stdin, which it does not have
    today.
  - D holds one channel per host.
  - D pays 2.2–4.2 s once per connection (findings 13 and 28), and another
    0.6–1.0 s if it compiles Toolhelp then (finding 24). Together that can
    reach the 5 s poll budget. Under PowerShell as the default shell the
    cold start was 2.0–2.1 s on top of an empty exec of 1.3–1.6 s
    (finding 38).
- **B stays for fixed lines only:** the probe `cmd.exe /c ver`, and perhaps
  the first list while the worker starts. That list would use session IDs
  and generated names only. Under PowerShell as the default shell a B line
  is PowerShell code (finding 36), and each exec costs about 1 s more
  (finding 38). There `$` and `@` in psmux IDs vanish and `#` starts a
  comment, so such a line could carry no session ID unless the app knows
  the shell. From about two sessions up, a first list through B would also
  take longer than the worker's start (an estimate from finding 38).
- **A and C need a different form:** values as base64 decoded on the host,
  `$ProgressPreference = 'SilentlyContinue'` against the CLIXML progress
  records on stderr, and raw bytes. C also has to stay under cmd's line cap.
  That makes them a fallback, not the main path.
- **E is out** (finding 16).

## Still open

- **Other default shells:** PowerShell 7 and a bash (Git Bash, MSYS2) as
  `DefaultShell`. Windows PowerShell 5.1 was measured (findings 34 to 39),
  through the OpenSSH client only: `preflight::check` through russh under
  it is still open.
- **Accounts without admin rights:**
  - a password login (finding 23 covers key logins only);
  - the 26 arguments of finding 1 (finding 36 ran them as the admin
    account);
  - `claude agents --json` and a Claude tree (finding 32 covers the admin
    account only). Claude Code would have to be installed and logged in
    for the standard account;
  - winget on a machine where no account has run it yet (finding 25).
- **Toolhelp in the worker:** It ran in a new PowerShell per call, not
  inside the worker. Also open (findings 24 and 32):
  - Constrained Language Mode, which is expected to block `Add-Type`;
  - Codex, whose npm launcher is `node`: whether its `codex.exe` shows as a
    grandchild of the pane;
  - a pane shell other than cmd, such as PowerShell.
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
  Claude Code versions other than 2.1.346, the version on both machines.
