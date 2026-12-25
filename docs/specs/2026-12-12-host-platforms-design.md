# Hosts on Linux, macOS and Windows: design

**Date:** 2026-12-12
**Status:** Built and shipped with release 0.3.14 (2026-12-14); the addenda
§10 to §13 say what was built and measured. On 2026-12-12 the maintainer
chose native Windows hosts as the goal, with macOS hosts after it, and asked
to start with phase 1 (§6) on the branch `feat/host-platforms`.
**Builds on:**
- the [measurement of 2026-12-12](../messungen/messung-2026-12-12-windows-psmux.md),
  cited as M1 to M18
- the [overall design](2026-07-25-agentbridge-design.md), §8.2 (how a command
  reaches the host)
- the [default socket spec](2026-10-25-standard-socket-design.md)

## 1. Goal

The app connects over SSH to hosts that run Linux, macOS or Windows. On each
of them it does what it does on Linux today:
- list the sessions;
- show each agent's status;
- open terminals that survive a lost connection;
- start and end sessions.

Agents run where the sources and the toolchain are. A Windows app is
built on Windows and a Mac app on macOS, so WSL alone is not enough
(maintainer, 2026-12-12).

"Done" for a system means an acceptance run on a real host of that system.
Where a system behaves differently, the difference is named in the
guide; the app does not promise parity it has not measured.

## 2. What the measurements showed

| System | Multiplexer | Main findings |
| --- | --- | --- |
| Linux | tmux | Unchanged. |
| macOS 26 (x86_64) | tmux from Homebrew; not installed on the test Mac yet | `base64 -d` works. The SSH `PATH` lacks Homebrew. There is no `/proc`, so the attach wrapper fails before it prints its line, and opening a terminal fails by construction (not yet run on a Mac with tmux). |
| Windows 11 | psmux 3.4.0 (MIT, ConPTY, tmux command language) | Sessions survive the end of the SSH session and a killed client (M1 to M3). There is one server per session, so pane IDs restart in each session (M4). Most of the app's tmux command forms work (M5), but there is no `#{client_uid}` and `list-commands -F` ignores the format. `attach-session` works by name, not by `$id` and not inside `if-shell` (M16). `claude agents --json` over SSH reports the agent with its pid (M14), and the pane process is the agent's parent (M15). PowerShell costs about 0.5 s per start (M10). psmux crosses the UAC boundary (M17). Today the app tells a Windows host that base64 is missing (M18). |

## 3. Architecture: one core, three seams

Most of the app stays one implementation for every system:
- the SSH transport, sign-in, host keys and reconnecting
- the interface, the terminal and the settings
- the status model, including the parsing of `claude agents --json`
- the Android app

What differs is split along three seams:

| Seam | Linux | macOS | Windows |
| --- | --- | --- | --- |
| **Host shell**: how a command line is built | `remote::build` (`sh`, base64 prelude) | same as Linux | new (§3.1) |
| **Host facts**: process identity, the pane's agent, parent pids, folder listing, path rule, `PATH`, socket folder, host check and its messages | today's code (`/proc`) | new: `ps` instead of `/proc`, Homebrew paths, macOS messages | new: process tree, drive paths, psmux check, check for an account without administrator rights |
| **Multiplexer**: session list, binding, attach, history | tmux | tmux | psmux (§3.3) |

Today `commands.rs` and `commands/inventory.rs` use the concrete tmux types
(`TmuxClient`, `OwnTmuxClient`, `BindingQuery`, `InventoryQuery`,
`SocketBinding`, `TmuxSocket`) on about 34 lines. Step 1c (§6) puts the
seams in as traits, with the Linux code as their only implementation. The
Linux command lines must stay byte for byte the same. The existing tests and
an acceptance run on both Linux VMs prove that.

Phase 2 built Windows without the traits: each command branches after the
probe instead (§10.1).

### 3.1 Host shell on Windows

This shell has to meet three conditions:
- No host data can change a command, by construction, as with
  `remote::build` today. `cmd.exe` has no such quoting, so lines that cmd
  parses may only carry fixed words and numbers.
- A status round gives one exec at most 1 s (`commands/inventory.rs`), and
  one psmux call alone takes about 0.1 s.
- It works whatever `DefaultShell` the host's sshd has (cmd, PowerShell or a
  bash). A line that starts with `powershell …` meets this; for Windows
  PowerShell 5.1 that was measured (report, finding 37).

These are the candidates. Phase 2 measures them first, and the result
decides:
1. **A long-lived PowerShell process per host** that reads base64-coded
   argument lists from stdin and runs psmux with them. It starts once
   instead of per command. It holds one SSH channel all the time (V1 of the
   overall design: `MaxSessions` 10).
2. **psmux control mode** (`-C`, `%begin`/`%end` framing), if it covers the
   queries.
3. **A restricted alphabet.** The poll path sends only fixed words, numbers
   and generated names (`[a-z0-9_]`) through cmd. Anything a user typed,
   such as a folder path, goes through `powershell -EncodedCommand` (0.5 s,
   rare).

**Measured on 2026-12-12**
([report](../messungen/messung-2026-12-12-windows-command-layer.md), elevated
login, cmd as the default shell):
- **Injection:** Only the worker carried all 26 test arguments unchanged
  to a program's argv.
  - A cmd line changed `%VAR%`, quotes and trailing backslashes.
  - PowerShell ends a `'…'` literal at a typographic quote. A script that
    holds values as literals is not safe, so values must reach PowerShell as
    base64.
  - Into psmux, a title value was neither split at `;` nor expanded. psmux
    read a value that starts with `-` as an option, though, so such values
    must be refused.
  - A batch shim (`.cmd`, `.bat`) would bring cmd back, so the worker
    starts only `.exe` files.
- **Speed:** One exec over a warm connection costs about 0.1 s. A psmux
  call through cmd costs about 0.2 s, a PowerShell start 0.66 s. A round
  with 8 sessions:
  - 2.0 s with one cmd exec after another;
  - 1.5 s through the worker, one call after another;
  - about 0.2 s for the psmux calls inside one warm PowerShell when they
    start together.
- **Line length:** cmd caps `-EncodedCommand` at about 3000 characters of
  script.
- **Hung calls:** Win32-OpenSSH does not end a command when its channel goes
  away. Only the worker can end a hung psmux call on the host.
- **Worker pitfalls:** Under Windows PowerShell 5.1 over SSH, the worker has
  to read stdin through `$input`. `[Console]::OpenStandardInput()` sees only
  the first line, and such a worker outlives its connection.
- **Control mode does not fit the poll.** A control client reaches only its
  own session's server and answers a target in another session with its own
  data. It also counts as attached and keeps sending pane output.
- **An account without admin rights** (a second machine, key login;
  findings 23 to 31 of the report): everything above held except the
  process table.
  - **WMI:** It refuses such an account over SSH. The refusal takes about
    5.8 s, longer than the poll budget.
  - **Toolhelp:** `CreateToolhelp32Snapshot` gives the pid, parent pid and
    program of every process without WMI. `QueryFullProcessImageNameW`
    adds the full path of the account's own processes. The larger type
    no longer fits cmd's line and has to come through stdin (findings 32
    and 33).
  - **psmux path:** winget puts psmux at a different path for each kind of
    account, so the app finds it through the `PATH`.
- **PowerShell as the default shell** (the second machine; findings 34 to
  39 of the report):
  - sshd runs each command as `powershell.exe -c "<line>"`, so each exec
    costs about 1 s more than under cmd.
  - A cmd line becomes PowerShell code: `$(…)` runs inside `"…"`, and an
    unquoted `;` or `|` starts another command. psmux IDs such as `$16`
    and `@1` vanish, and `#{…}` starts a comment.
  - The worker ran unchanged inside it, with the same deadlines, bytes and
    psmux values as under cmd.

**Changed on 2026-12-24:** the worker's line is
`powershell -NoProfile -NonInteractive -Command -`. PowerShell then runs
standard input statement by statement: first the script as plain text, in one
block, then one `Invoke-Request '<base64>'` per request. Nothing on the line
or in the script is encoded, so the host's virus protection can read what
runs. Only the values of a request are base64, for the reason above. The
worker still ends with its connection, or once the program it runs has ended.

**Recommendation: candidate 1, the worker.** psmux runs one server per
session, so the poll calls psmux N+1 times. Only the worker handles that
safely and in time.
- **Requests:** It starts each program with a command line quoted for
  `CommandLineToArgvW`, so no value is parsed as code.
- **Bytes:** It copies raw bytes.
- **Deadlines:** It ends calls at their deadline.
- **Process table:** It could read it through Toolhelp without starting a
  new PowerShell, for an account without admin rights too. With
  `QueryFullProcessImageNameW`, that gives what the Linux code reads: the
  executable path of each child and grandchild of a pane, and the parent
  pid (report, finding 32). The measured worker only starts programs.
- **Nothing installed:** The script goes over the connection each time, and
  nothing is installed on the host (§8). Toolhelp through `Add-Type` would
  compile with temporary files in the account's `%TEMP%`, which it removes
  again (report, finding 24).

What it needs:
- an exec channel with stdin in the transport;
- one channel per host;
- 2.2–4.2 s at the start of each connection, and 0.6–1.0 s more if it
  compiles Toolhelp then. Together that can reach the 5 s poll budget.

The constant probes stay plain cmd lines. Before this is decided (§9), these
are still to be measured:
- another `DefaultShell`, PowerShell 7 or a bash, and the probes through
  russh under a PowerShell one (it was measured through the OpenSSH client);
- a password login of an account without administrator rights (its key
  login was measured);
- Toolhelp inside the worker, and under Constrained Language Mode, which is
  expected to block `Add-Type`;
- concurrent exec channels over one russh connection.

### 3.2 Host facts

Each fact has one implementation per system behind the seam:

| Fact | Linux (today) | macOS | Windows |
| --- | --- | --- | --- |
| Identity of the attach wrapper (`tmux/attach_confirmation.rs`) | `/proc/$$/stat`, `/proc/<pid>/status`, `/proc/<pid>/fd/0` | `ps -o` fields; start time only to the second, so the proof needs a new design | psmux has no `client_uid` (M5); new design |
| Agent of a pane (`status/title.rs`) | `/proc/<pid>/exe` of children and grandchildren | `ps` | the executable path of each child and grandchild of `#{pane_pid}`, planned from Toolhelp with `QueryFullProcessImageNameW` in the worker (report, findings 32 and 33), because WMI refuses an account without admin rights; the name match has to handle `\`, `.exe` and case. `#{pane_current_command}` (M8, M13) names the foreground program too |
| Parent pid for Claude rows (`status.rs`) | `/proc/<pid>/status` | `ps -o ppid=` | parent pid from the process table (planned: Toolhelp in the worker), cached per pid. The row's pid was the pane's `claude.exe` (report, finding 32) |
| Folder listing (`remote/dirs.rs`) | POSIX script | same | new |
| Path rule (`settings::is_absolute_remote_path`) | leading `/` | same | drive letter or UNC |
| `PATH` for tmux and Claude | `~/.local/bin` prepended | plus `/opt/homebrew/bin`, `/usr/local/bin`, `/opt/local/bin` | user `PATH` from the profile (it worked over SSH). winget puts psmux at a different path for an account without admin rights, so it is found by name |
| Socket folder | `${TMUX_TMPDIR:-/tmp}` | to be measured (`TMPDIR` is set there) | psmux namespace in `~\.psmux` |
| Host check and messages | `preflight.rs` | Homebrew message | psmux, account rights |

### 3.3 Multiplexer on Windows (psmux)

- **Identity:** A server belongs to one session. The binding keys on the
  session ID plus that session's server `#{pid}`/`#{start_time}`. A pane is
  `(session, pane)`, never a bare `%N`. Targets are `=name` or `$id`; the
  form `$id:%N` does not exist (M4).
- **Attach:** By `=name` only. The race check moves after the attach: the
  app attaches, then confirms the client in `list-clients -F` and the
  binding, and detaches if the binding changed in between. The app already
  confirms after attaching (`confirm_attached_binding`).
- **Inventory:** There is no namespace-wide snapshot, because one server
  answers a call without a target (M4). The list is read per session, and a
  change in between shows as a changed list, as today.
- **Version gate:** psmux reports `#{version}` as its own version, `3.4.0`.
  The app recognizes psmux by `psmux -V` before any tmux version check, and
  it unlocks only measured psmux versions, as `MeasuredVersion` does for
  tmux.
- **Options:** `-g` reaches one session's server (M5). The app sets
  `status off` and `allow-set-title on` per session.
- **Terminal modes:** psmux also switches on the alternate screen, mouse
  modes, focus events and win32-input-mode (`ESC[?9001h`).
  `terminal-overrides ",*:smcup@:rmcup@"` removes the alternate screen, as
  on tmux (command layer report, finding 18).
- **Detach:** `detach-client -s` takes the bare name. With `=name` it fails
  and the client stays attached. Whether the bare name also matches a prefix
  is not measured yet.
- **End of an attach:** The attach line exits with 0 both after a detach and
  after `kill-session`. So the app learns why it ended from the session
  list, not from the exit code.

## 4. Host detection (phase 1)

### 4.1 Probe

Detection runs before any other command of the host check (step 1a), and
from step 1b on once per connection (§4.3):
1. `uname -sr`. If it exits with 0, the app reads its last non-empty line on
   standard output. That line starts with:
   - `Linux `: the system is Linux. If the release contains `microsoft`, in
     any case, it is Linux in WSL: WSL 1 ends in `-Microsoft`, WSL 2 in
     `-microsoft-standard-WSL2`.
   - `Darwin `: the system is macOS.
   - `MINGW`, `MSYS` or `CYGWIN`: the system is Windows. Under cmd and
     PowerShell, `uname` answers `MINGW64_NT-…` as soon as Git's Unix tools
     are on the `PATH` (measured 2026-12-12). The same holds when a Git Bash
     or MSYS2 shell is the default shell.
   - anything else: another Unix, which keeps today's behaviour.

   The last line is read because a shell startup file may print before it,
   as `preflight.rs` handles for `tmux -V`.
2. Otherwise `cmd.exe /c ver`. If its standard output contains
   `Microsoft Windows [`, the system is Windows. The line says `cmd.exe` and
   not `cmd` because over Win32-OpenSSH with cmd as the default shell,
   `cmd /c ver` fails with "'ver\"' is not recognized", while `cmd.exe /c ver`
   and `ver` answer (measured 2026-12-12). With PowerShell as the default
   shell, `cmd.exe /c ver` answers over SSH as well, and `uname -sr` fails
   after 2–4 s (report, findings 34 and 35).
3. Otherwise the system is unknown, which keeps today's behaviour.

These two lines are the only command lines that do not come from
`remote::build`. They carry no data, and they have to run before the app
knows which shell answers. A test pins them as constants.

The cost is one extra exec on Linux and macOS and two on Windows, per host
check.

The SSH banner (`OpenSSH_for_Windows_…`, readable through russh's
`Session::remote_sshid`) is not used. The probe decides, and the banner
does not tell macOS from Linux.

### 4.2 Messages

Messages follow the pattern of the UX spec §10: what happened, then what to
do. They start in lower case, like the other reasons of the host check, which
puts "Cannot continue: " in front of them.

- **Windows, blocking:** "this is a Windows host. aidevbridge works with Linux
  hosts for now; support for Windows hosts is in the works." The message does
  not point to WSL: a Linux system in WSL with its own SSH server should work
  as a host, but that has not been measured.
- **macOS, blocking (until phase 3a, §11.3):** "this is a macOS host.
  aidevbridge doesn't support macOS hosts yet: it can't open terminals
  there." The tool probes
  still run there, so the rows show what the host has. The attach check reads
  `/proc` (`tmux/attach_confirmation.rs`, `WRAPPER` under `set -e`), so on
  macOS a list would show but no terminal would open. On the test Mac
  (macOS 26.6.2), the wrapper's first lines exit with 1 and
  "/proc/<pid>/stat: No such file or directory" before the wrapper prints its
  line (measured 2026-12-12, without tmux).
- **Linux, WSL, other Unix and unknown:** as today.

The host check shows the system as its first row, "Operating system —
Linux", with a tick when the system does not block. An unknown system gets no
row, since a tick before "not recognized" would read as a contradiction. On
Windows the app does not send the POSIX probes at all, so their three rows
are left out instead of showing three crosses. The list behind "What gets
checked" names the system first.

### 4.3 Per connection

Step 1b:
- `HostConnection::platform` runs the probe once per connection and keeps
  the answer; a failed probe keeps nothing, so the next caller asks again.
  The host check and the session list use the same answer.
- The session list asks for it before `tmux -V`. On Linux this costs one
  exec per connection, and every further list starts with `tmux -V` as
  before.
- A Windows host fails the list with the code `windows_host`, a macOS host
  with `macos_host`. The sidebar names the system in the box of the list. It
  leaves out "Retry", because the connection keeps the system it found.
  "New session" is blocked with its own reason, in the sidebar and on every
  other way to it.
- The same check (`platform_gate`) runs before the status poll, the folder
  list, a new folder, a new session, opening a terminal and ending a
  session. So neither system gets a tmux or POSIX line, not even before the
  first list has answered. A failed poll
  marks the status stale and leaves the list's code in place. A refused
  `create_session` carries the code as its kind, and the frontend blocks from
  then on.
- Not built: the system next to the name of every host. The row has little
  room at 240 px, and a "Linux" on every row says little. The host check
  shows the system, and a Windows or macOS host says so in its box.

The result is not stored in `settings.toml`, because a host can change its
system.

## 5. Security

- **Windows account:** On a Windows host, the SSH account for the app
  should not be an administrator (M9, M17). With an administrator account,
  any process of that user without administrator rights can run commands
  with full rights through psmux, without a UAC prompt. The host check
  reads the token's integrity level (`whoami /groups`). At
  `High Mandatory Level` it warns with that explanation, and the host can
  be saved and used. The maintainer chose the warning over a block on
  2026-12-14; from 2026-12-13 to then, the check and every other command
  refused such a login (§10.5).
- **Phase 1:** It adds no new path for host data into a command line. The
  two probe lines are constants.

## 6. Phases

| Step | Content | Delivery |
| --- | --- | --- |
| 0 | This spec and the [plan](../plans/2026-12-12-host-platforms.md) | docs in the branch |
| 1a | Probe (§4.1) and messages in the host check (§4.2) | PR |
| 1b | Probe per connection, session list messages, the system in the interface (§4.3) | PR |
| 1c | Seams as traits, Linux byte for byte unchanged (§3) | PR, possibly several |
| 2 | Windows: measure the host shell (§3.1), then the psmux backend (§3.3), the Windows facts (§3.2) and the host check with the account rule (§5). Acceptance on the Windows PC over `localhost`, with an account without administrator rights. | spec addendum after the measurement, then PRs |
| 3 | macOS: `PATH`, `ps` facts, the attach identity, the socket folder, a guide (Remote Login, full disk access for remote users, keychain for Claude Code). Acceptance on the test Mac, which needs Homebrew and tmux there. | measurement, then PRs |
| 4 | README, first run text ("Linux host"), a guide per system, changelog, release | PR |

## 7. Tests

- **Unit tests:** scripted transports, as in `preflight.rs`. Every probe
  answer gets a test: Linux, WSL, macOS, Windows under cmd and under
  PowerShell, shell noise before the `uname` line, an unknown system, and
  both probes failing.
- **Linux stays the same:** the existing tests pin the command lines. For
  step 1c, an acceptance run on both Linux VMs.
- **Live:** a Windows PC over `localhost`
  and the test Mac, with their own sockets and namespaces only.

## 8. Not in scope

- A Zellij backend. Its command model differs from tmux, and the
  measurements favour psmux.
- tmux under MSYS2 or Cygwin. TUIs with native Windows programs are
  unreliable there.
- A helper program that the app installs on the host. The README says
  nothing is installed on the hosts.
- Status from screen contents (roadmap §6).

## 9. Open decisions

1. **psmux bugs:** whether to report the two attach failures (M16) to the
   psmux project, under the maintainer's account.
2. **Test Mac:** installing Homebrew and tmux on it for phase 3.
3. **CI:** whether macOS and Windows runners with an SSH server can carry
   live tests. This is not checked yet.
4. **The roadmap:** where these phases go. The proposal is a train of their
   own after train 3.
5. **The command layer on Windows:** the worker (§3.1) is recommended. A
   PowerShell `DefaultShell` was measured on a Windows test machine and
   removed again (report, findings 34 to 39).

## 10. What phase 2 built (addendum of 2026-12-13)

Windows hosts work through psmux since the branch `feat/host-platforms-1c`.
This section records what was built and where it differs from §3.

### 10.1 A branch per command instead of traits

Each command that reaches a host asks `inventory::is_windows` after the
probe of §4.3 and sends a Windows host to `commands/windows.rs`: the session
list, the status poll, the folder list, a new folder, a new session,
opening a terminal, ending a session and the host check. The Linux code
paths are not touched, so their command lines stay byte for byte the same
without a trait in between. Most of the tmux types do not fit Windows
anyway: a Windows session has no numeric binding (§10.3).

`platform_gate` still refuses a Windows host. No command of a Windows host
reaches it; a tmux or POSIX line that did would be a mistake of the app.
macOS stays blocked as in §4.2; phase 3a lifts that block (§11).

### 10.2 Host shell

The worker of §3.1 runs once per connection on an exec channel that stays
open (`RusshTransport::open_stream`), in the slot `HostConnection::worker`,
and is replaced when it ended or the control connection changed.

- **Time:** starting it took 2 to 7 s, so a start gets at least 15 s, even
  for a status poll of 5 s; that one poll takes longer once. Every request
  gets the time left of its command, reckoned when it is its turn: the
  worker answers one request at a time. A caller whose time runs out before
  its turn writes nothing and leaves the worker usable.
- **Refused script (2026-12-25):** a line of its own after the script ends
  the shell unless the script has run to its end. Otherwise a shell whose
  script the host refused waits for input, and the app for its deadline.
  The reason then stands for 15 s on that control connection, and no command
  starts a shell meanwhile: the status poll would hand the refused script to
  the host's virus protection every 2 s.
- **Outcome:** a request whose answer is lost leaves the worker unusable
  and is `outcome_unknown` for a new session and a new folder, as on Linux.
  A program missing from the `PATH` is its own error.
- **Own operations:** besides starting programs, the worker answers four
  requests itself: the process table (Toolhelp), the folders of a path, the
  ready drives, and a new folder. The folder answers use the line protocol
  of `remote::dirs`, so the same parser reads both systems.
- **Environment:** every program it starts gets `PSMUX_NO_WARM=1` (§10.3).

### 10.3 psmux

- **List:** one `list-sessions -F` reaches every session's server of the
  namespace and gives session ID, name, server, the active pane's pid,
  whether it is dead, its program and its title. With no server the list
  is empty.
- **No binding:** pane IDs restart in each server, so a Windows session
  has no numeric binding. The list sends no server and no pane, the status
  rows key on the session ID, and a terminal opens a session by name,
  `psmux -L <namespace> attach -t "=<name>"`. The attach confirmation of
  §3.3 is not built; a Linux session opened by name has none either.
- **History:** none on open. The capture needs a pane ID, as on Linux
  (UX spec §5.6).
- **Options:** set once when the app creates a session: no status line,
  the program's title, the history size and no alternate screen. Setting
  them at each open appended to `terminal-overrides` every time.
- **Size:** a resize of the terminal reaches the session's window within
  0.1 s. The window has one row less than the terminal, also with the
  status line off: 120x29 for 120x30, 100x39 for 100x40. Where that row
  goes is not measured.
- **Names:** the tmux allowlist, and no leading `-`, which psmux reads as
  an option. A name that is taken is refused before `new-session`.
- **Folder:** psmux 3.4.0 starts a session in the profile folder, without
  an error, when `-c` names a folder that does not exist. The app reads the
  folder first and refuses a missing one.
- **Standby server:** without `PSMUX_NO_WARM=1`, the first new session left
  psmux's standby server (`__warm__`) running for good in the namespace,
  with two shells holding that session's folder. The folder could not be
  removed, `kill-session -t __warm__` did not end the standby, and a
  standard account could not end it with `taskkill` over SSH. psmux also
  starts a session from the standby by typing a `cd` into a waiting shell.
  Creating a session takes about 0.5 s without it.
- **Version gate:** only psmux 3.4.0 is unlocked. An untested version
  shows as "<version> (psmux)" in the list's version line and blocks the
  host check and a new session.

### 10.4 Facts, folders and paths

- **Claude status:** `claude agents --json` through the worker, bound to
  the session whose active pane is an ancestor of Claude's pid in the
  Toolhelp table, with `status::apply_cli` as on Linux. Claude reports a
  session only once its folder is trusted. The title source of
  `status/title.rs` (Codex, Grok) is not wired for Windows, so their rows
  stay unknown.
- **Folders:** the tree keeps its root `/` on every host. On a Windows host
  the root lists the ready drives as `C:/`, a name no POSIX folder can
  have, and the tree turns it into the node `C:\`. Folders with the Hidden
  or System attribute count as hidden.
- **Paths:** `winhost::path` in the backend and `src/state/remote-path.ts`
  in the frontend hold the rules: a drive or a share is absolute, `\`
  joins, and a Windows folder name may not hold `\ / : * ? " < > |`, end in
  a dot or a space, or be a device name. The settings keep stored Windows
  folders. Paths compare with case, unlike Windows.

### 10.5 Host check

A Windows host passes the system row. The worker asks for psmux and the
account's rights instead of the tool probes; the check shows a row for
each. It blocks when psmux is missing, untested or unreadable. When the
account has administrator rights, or its rights cannot be read, the row
shows a warning, and the warning's sentence appears below the list
(`PreflightReportDto.warning`); "Save host" stays (§5).

The rights come from `whoami /groups /fo csv /nh`: the mandatory label's
SID, `S-1-16-<level>`, since its name is in the host's language. At High
(12288) or above the check warns, and so it does when no label can be
read. Measured on the Windows test host: the admin account's SSH login
has High, the standard account's Medium (8192).

From 2026-12-13 to 2026-12-14 the check blocked such an account, and every
other command refused it (`commands::windows::allowed_worker`). Since the
maintainer's decision of 2026-12-14 only the host check reads the rights,
once, and no command refuses a login for them.

### 10.6 Measured on 2026-12-13

On the Windows test host (cmd as the default shell), as the admin account
and as a standard account:
- the first poll after connecting, with the probe and the worker start,
  took 2.5 to 6 s, and the next 0.05 to 0.4 s;
- a new session took 0.5 s, a list 0.1 to 0.4 s and an attach 0.03 s;
- host check, folders, new folder, new session in it, list, open, input,
  resize, poll, a disconnect with the session listed again after the new
  connect, and end all passed, and no psmux process was left afterwards;
- as the admin account, a Claude started in a session went from "unknown"
  to "waiting (dialog open)";
- the host check blocked the admin account and passed the standard one.

On both Linux VMs (tmux 3.6 and 3.3a), the live suites and the acceptance
suite passed with these changes.

In the app itself (a debug build with its own settings, driven through the
WebView's DevTools protocol), as the standard account: the first run with
the host key question, a host check with three ticks, Save host, the
folder tree from the profile folder up to the drives, a new session in it,
a command and its output, closing and opening the terminal again,
Disconnect and Connect with the session listed again, and End session. The
same host with the admin account stopped at the host check with its
reason. Below the prompt one row of the terminal stays empty, the row
psmux does not use.

Once, as the standard account, the worker ended after a list that took
7 s, and the next start ended at once. Repeated runs did not show it again,
and the cause is not known.

On 2026-12-14, with the warning in place of the block (§5, PR #146), the
live suite passed on the Windows test host:
- as the standard account, with Claude: Claude's status "waiting (dialog
  open)";
- as the admin account: the poll, the list and the folders worked before
  any host check, and the host check warned with the reason and blocked
  nothing.

### 10.7 Still open

- The attach confirmation and detach of §3.3.
- The history when a terminal opens, and ending a session by its ID. The
  [gaps measurement](../messungen/messung-2026-12-13-platform-gaps.md)
  found that psmux 3.4.0 captures and ends a session by `$id` or `=name`,
  without a pane ID, and takes the `-c` folder literally, also with `#(…)`.
- The title status of Codex and Grok on Windows, and Claude's status
  "busy" seen live on Windows; "idle" was seen on 2026-12-14 (§13).
- A password login without administrator rights; Windows PowerShell as
  the default shell with the finished commands.
- A Windows column in the hand acceptance (`docs/abnahme-handarbeit.md`),
  checked by hand with keyboard and screen reader, and the Claude status
  in the app.

## 11. What phase 3a built (addendum of 2026-12-13)

Since the branch `feat/host-platforms-3-macos`, macOS hosts work on the
tmux paths, with less than Linux offers: by name only (§11.2). This section
records what was built and where it differs from §3.2 and §4.2. The
measurement is in
[messung-2026-12-13-macos-host.md](../messungen/messung-2026-12-13-macos-host.md).

### 11.1 `PATH` in front of every line

An SSH command on the test Mac gets `PATH=/usr/bin:/bin:/usr/sbin:/sbin`
(macOS 26.7.3, zsh as the login shell), so it finds no tmux from Homebrew or
MacPorts. Once the connection knows the host runs macOS, the app puts
`platform::MACOS_PATH` in front of every line:

```sh
PATH="${PATH:-/usr/bin:/bin}:/opt/homebrew/bin:/usr/local/bin:/opt/local/bin"; export PATH;
```

- **Where:** in `CommandTransport` for every command, and in front of the
  terminal's attach line, by name and bound. The probe of §4.1 goes out
  without it.
- **Order:** the folders come after the `PATH` the command has, so the
  system's own programs keep their place.
- **Other systems:** the prefix is empty on Linux, WSL, other Unix systems
  and unknown ones, so their lines stay byte for byte the same. Hermetic
  tests send the same commands to a Linux and a macOS host and compare the
  lines one by one.

### 11.2 Names only

Superseded by phase 3b (§12): since then a macOS host binds its sessions as
a Linux host does. What follows is the state of phase 3a.

A macOS host lists and opens its sessions by name, whatever its tmux version
(`HostPlatform::binds_sessions`). Three parts of a bound session read
`/proc`, which macOS does not have:
- the attach confirmation (`tmux/attach_confirmation.rs`);
- the agent of a pane (`status/title.rs`);
- the parent pid of a Claude row (`status.rs`).

With a measured version (3.0, 3.3a, 3.4, 3.6), a Mac would otherwise get
bound rows, and every open of them would fail closed.

What a macOS host goes without, the same as a Linux host with an unmeasured
tmux:
- the history when a terminal opens;
- the numeric identity for ending a session;
- titles and the Claude status (the poll stops after `tmux -V`);
- sessions on the default socket (it shows only its version).

The test Mac has tmux 3.8 from MacPorts, which is unmeasured anyway.

The rows carry `unmeasured_tmux_version` and the reason "tmux version is not
a measured 3.0/3.3a/3.4/3.6 inventory". On a Mac with a measured version
that reason is not accurate; phase 3b replaces it.

The attach identity for macOS (§3.2: `ps -o` fields, a start time to the
second) needs a design of its own and is phase 3b. Until then, names only
replaces the block of §4.2.

### 11.3 Host check

- The system row passes on macOS, and the tool probes decide, as on Linux.
- Without tmux the message is: "tmux is not installed on this Mac (need >=
  3.0). Install it with Homebrew (brew install tmux) or MacPorts (sudo port
  install tmux)". Homebrew's installer stops on an Intel Mac ("Homebrew on
  macOS is only supported on Apple Silicon processors!", measured
  2026-12-13), so the message names MacPorts too.
- The code `macos_host` of §4.3 is gone from the backend and the frontend,
  together with its three texts.

### 11.4 Measured on 2026-12-13

See the [measurement](../messungen/messung-2026-12-13-macos-host.md). In
short: the app's own paths work on the test Mac. That covers the list, a new
session, opening a terminal by name, input and output, a resize, ending a
session, folders, the host check and the PTY and transport suites. Every
failing live test needs a binding, `/proc` or a Linux `/tmp`.

### 11.5 Still open

- Phase 3b: the attach identity, the history, ending by numeric identity,
  titles and the Claude status on macOS. Designed and built in §12.
- The texts of phase 4: decided and changed on 2026-12-14.
- Apple silicon: `/opt/homebrew/bin` is untested, because the test Mac is
  an Intel Mac.
- Claude Code on the Mac: installed on 2026-12-13, and its status measured
  in §12.7. The login keychain is locked over SSH, also inside tmux;
  Claude Code's docs say it then keeps the login in
  `~/.claude/.credentials.json`.
- A run of the app itself against the Mac, and the hand acceptance.

## 12. Design of phase 3b (addendum of 2026-12-13)

Phase 3b gives a macOS host the bound path of a Linux host:
- the confirmed open;
- the history when a terminal opens;
- ending a session by its numeric identity;
- titles and the agent status;
- sessions on the default socket.

Three parts of that path read `/proc` (§11.2). Each gets a macOS variant
that reads the same facts from `ps` and `lsof`, and that prints the same
lines, so the Rust parsers stay the same. The Linux scripts stay byte for
byte the same. The facts are in the
[gaps measurement](../messungen/messung-2026-12-13-platform-gaps.md) and the
[phase 3b measurement](../messungen/messung-2026-12-13-macos-processes.md).

### 12.1 Which source a host gets

`HostConnection` derives a `ProcessFacts` from the probed system:
- `Ps` on macOS;
- `Proc` everywhere else, also while the system is unknown, which is today's
  behaviour.

The attach confirmation, the details script of `status/title.rs` and the
parent query of `status.rs` pick their script by it.
`HostPlatform::binds_sessions` becomes true for macOS once all three have
their variant.

### 12.2 The attach confirmation

`WRAPPER` and `PROCESS` print `W|…` and `P|…` with the same fields. On macOS
they read each one from another source:

| Field | Linux | macOS |
| --- | --- | --- |
| start | `/proc/<pid>/stat` field 22, clock ticks since boot | `ps -o lstart=` with `LC_ALL=C TZ=UTC`, turned into seconds since the epoch by `date -j -u -f '%a %b %e %T %Y'` |
| uid | the `Uid:` line, all four the same | `ps -o uid=,ruid=,svuid=`, all three the same |
| terminal device | `stat` field 7 | `ps -o tdev=` (`16/2`) as `major * 2^24 + minor`, the macOS `dev_t`; `??` (no terminal) fails |
| terminal of fd 0 | `readlink /proc/<pid>/fd/0` | `lsof -a -p <pid> -d 0 -Fn -n -P -w`, exactly one `n` line |
| state | `stat` field 3 | the first letter of `ps -o stat=` |

- **Environment.** Only the `ps` and `date` calls get `LC_ALL=C TZ=UTC`.
  The local time zone shifts `lstart` (measured), and both scripts must turn
  the same moment into the same number. The wrapper does not export them, so
  the tmux client it becomes keeps the session's locale.
- **Terminal names.** A macOS terminal is `/dev/ttys` and at least three
  digits (`ttys002`); three digits may start with a zero. The W and J
  parsers take the terminal form of the host's `ProcessFacts`, so a Linux
  host still accepts only `/dev/pts/<n>`. The form travels with the nonce
  into the PTY layer's `WrapperStream`.
- **`client_created`** stays unchecked, as on Linux. It matched `lstart` in
  the measurement, but the client registers after the wrapper's stamp, so it
  is no proof.
- **New programs on the host.** `ps`, `lsof` and `date` are in `/bin`,
  `/usr/sbin` and `/bin`, so on the bare SSH `PATH`. They come with macOS.

**What this checks less than on Linux.** The start time has whole seconds
instead of clock ticks. A pid reused by another process of the same account,
on the same terminal and within the same second would pass. macOS gives
out pids in order up to 99999, so that would take a whole round of pids
within that second. Everything else on the list of the gaps measurement
(point 3) is still checked:
- the uids are the same (macOS has no file system uid);
- the process is not a zombie;
- the terminal device;
- the terminal of fd 0.

The maintainer accepted this weaker check on 2026-12-14 (PR #145).

### 12.3 The agent of a pane

On macOS, `DETAILS_SCRIPT` reads the children and grandchildren of each
pane from one `ps -A -o pid=,ppid=` table. It reads their executables from
one `lsof -a -d txt -p <pids> -Fpn -n -P -w` call, taking the first `txt`
line per process. That is the kernel's path of the executable, like
`/proc/<pid>/exe`. Measured:
- Claude Code shows as `…/.local/share/claude/versions/2.1.346`, which
  `agent_named` already knows;
- a `sleep` started with the name `fakeclaude` shows as `/bin/sleep`.

`ps -o comm=` would give the name the program was started with, which a
process chooses itself, so the script does not use it. The `T`, `C`, `G` and
`K` lines stay the same. What `lsof` shows for an executable replaced while
it runs is not measured. On Linux that is the "(deleted)" suffix that
`agent_named` strips.

### 12.4 The parent of a Claude row

`parents_command` reads `ps -o pid=,ppid= -p <list>`. Its lines have the
`<pid> <ppid>` shape of the Linux `awk` output. A pid that has ended is
missing from the output, as on Linux.

### 12.5 Unchanged

These are the same on both systems:
- the socket path script (`client.rs`), since `pwd -P` resolves macOS's
  `/tmp` to `/private/tmp`;
- the history (`capture-pane` on the bound pane);
- ending a session by numeric identity;
- the default socket guards;
- `claude agents --json`.

The live suites show whether that holds.

### 12.6 Tests and acceptance

- **Hermetic tests:**
  - a macOS host sends the macOS scripts;
  - a Linux host sends the same lines as before;
  - the W and J parsers take `ttys` only with `Ps`, and `pts` only with
    `Proc`;
  - the macOS details script is parsed into the same `PaneDetails`.
- **Live:** the Mac suites with tmux 3.8, `AIDEVBRIDGE_TEST_HOST_MACOS=1`,
  every remaining failure explained. Then Linux live and acceptance on both
  VMs.
- **Claude status on the Mac:** Claude Code's first run is completed once on
  the test Mac, as on the Windows host.

### 12.7 Measured on 2026-12-13

See the
[phase 3b measurement](../messungen/messung-2026-12-13-macos-processes.md).
In short, every live suite passes on the test Mac with tmux 3.8, except the
stall test, which also failed by name in phase 3a and passes on Linux with
3.8. That covers the bound open, the history, ending by numeric identity,
the agent of a pane, the default socket and the acceptance suite. A new
live test, `integration_claude_status` (`AIDEVBRIDGE_TEST_CLAUDE=1`), got
Claude's status for a session through the poll on the Mac.

Two findings changed more than the macOS scripts:
- **History of blank lines.** zsh's `PROMPT_SP` leaves one line of spaces in
  tmux's history when a pane starts. A history of blank lines only now
  counts as no history (`tmux/history.rs`), on every system.
- **The live title test.** On the Mac its dummy agents are signed copies of
  `/bin/bash`, and its helper counts children through `ps`.

On 2026-12-14, the app itself ran against the test Mac. It was a debug
build of the release head, with its own settings, driven through the
WebView's DevTools protocol. It went through:
- the first run, with the new texts and the host key question;
- the host check: macOS, tmux 3.8, base64 and the socket folder, all
  ticked;
- Save host, and the folder tree of "New session" with the Mac's folders;
- a new session, whose terminal opened with the prompt in its first row,
  without an empty line above it;
- 60 lines of output;
- Claude Code started in a throwaway folder: the session's status went
  from Unknown to Idle and Busy;
- closing and reopening the terminal;
- End session, after which no tmux server was left.

Claude was then ended over SSH, since Ctrl+C sent through the DevTools
protocol did not reach it. Killed that way, it left its mouse tracking and
its theme reports (mode 2031) on in the pane, so after the reopen a wheel
turn and a theme report reached the shell as text.

A second run the same day, without an agent, checked the history. In a new
session, 80 lines of output went past the screen. The app's tmux has
`mouse on`, so the wheel opened tmux's copy mode (`[0/28]`). Shift+PageUp,
which scrolls xterm itself, showed only two rows above the screen. After
closing and reopening, Shift+PageUp showed the command line and the lines
from the first one on above the screen: the `capture-pane` history of the
opening.

### 12.8 Still open

- The stall test on macOS: settled on 2026-12-14 (§13). tmux hands a
  client only part of a pane's output, and the test's flood was too small
  for that on a Mac.
- What `lsof` shows for an executable replaced while it runs.
- Apple silicon and Homebrew's tmux 3.8a. Homebrew's installer stops on an
  Intel Mac (measured 2026-12-13), so the test Mac has MacPorts.
- A password or ssh-agent login on the Mac; the runs used a key file.

## 13. Final check (addendum of 2026-12-14)

After release 0.3.14 everything ran again on all four test hosts, also on
the tmux 3.3a VM that could not be reached for phases 3b and 4. The
[report](../messungen/messung-2026-12-14-host-platforms-final-check.md) has
the runs and the figures. Six findings changed the code, five in the app
and one in a test (PR #148, shipped with 0.3.15):

- **Worker, finding a program (§10.2).** The worker no longer keeps a miss.
  It searches the `PATH` folders for `<name>.exe` itself. After a miss it
  adds the folders that the registry's machine and user `PATH` name by now
  to its own `PATH`, which the programs it starts inherit. A program
  installed while the connection is open is so found on the next request,
  which "Check again" in the host check needs.
- **Worker, output of an ended program (§10.2).** One wait of two seconds
  for both outputs, in place of one after the other. Four seconds were more
  than the three the app waits past a deadline, so a child that kept the
  outputs open cost the worker. This may be the worker that "ended after a
  list that took 7 s" in §10.6: `claude agents --json` has four seconds
  there. It was not reproduced with Claude Code. The worker still ends the
  program only, not its children: ending the tree could end a psmux server
  that a timed-out `new-session` had just started.
- **macOS tools by path (§12.2 to §12.4).** The macOS scripts name
  `/bin/ps`, `/bin/date`, `/usr/sbin/lsof` and `/usr/bin/hexdump`.
  Another `date` earlier on the account's `PATH` does not know `-j`.
  `tmux` and `claude` still come from the `PATH` of §11.1.
- **Pane details on macOS (§12.3).** One `awk` over the process table for
  all panes, and one `hexdump` with a second `awk` for all executables;
  the lines are the same. The shell picks a pane's lines by splitting at
  line ends and not with here-documents, which the shell of macOS reads
  from a temp file. The read has one second. Sixteen panes with four
  processes each take 0.41 to 0.47 s on the test Mac; the script of 0.3.14
  took 1.7 to 2.2 s.
- **Host check, socket folder.** `${TMUX_TMPDIR:-/tmp}` without `TMPDIR`:
  tmux does not use it, and macOS sets it for every SSH command.
- **The stall test (§12.8).** It floods 256 ack windows. With it the stall
  guard was seen on the Mac, and on tmux 3.3a and 3.6 as before.

In the app itself, against the Windows test host: the first run with psmux
off the account's `PATH`, "Check again" after it was back, and the steps
of §10.6 with Claude's status "Idle".

`HostPlatform::binds_sessions` in §11.2 and §12.1 is `process_facts()` in
the code.

Read in the code and not changed, since no measurement shows a failure:
the worker's own operations have no time limit on the host; a caller waits
for the worker's slot without its own deadline; the worker's start takes
only `READY` as its first line; a Windows session's options are set only
when it is created. The report lists them.

## 14. Early input (addendum of 2026-12-25)

psmux's client throws away what is typed until it has the terminal's colours
([measurement](../messungen/messung-2026-12-25-psmux-early-input.md)).
`open_terminal` therefore answers with `input_waits_for_bracketed_paste`,
which is true for a Windows host. The page keeps typed input in the buffer it
already has for the time before the attach, until the output has turned
bracketed paste on, or for ten seconds after the first output without that
sign: the first output is the Windows console's own, and psmux may still be
starting then. xterm.js's answers to the program's questions do not wait, for psmux
waits for them. A paste in that time is dropped, as before the attach.
