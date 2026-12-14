# Measurement: process facts on macOS for the bound path

As of 2026-12-13. Phase 3b gives a macOS host the bound path of a Linux
host (host platforms spec 2026-12-12 §12). Three of its scripts read
`/proc`:
- the attach confirmation;
- the agent of a pane;
- the parent of a Claude row.

This report measures the macOS sources that replace `/proc`, and then the
live suites with those scripts on the test Mac.

**Host:** the test Mac of the
[macOS host measurement](messung-2026-12-13-macos-host.md): macOS 26.7.3,
x86_64, zsh, tmux 3.8 from MacPorts, Claude Code 2.1.346.

**Isolation:** only the own sockets `abtest_mac_*`. Their servers, socket
files and temporary folders were removed after every run.

The scripts and their output, with `<user>` and `<host>` for the account
and the machine, are in `fixtures/macos-processes-2026-12-13/`.

## Sources

1. **`lsof` gives fd 0 and the executable, as `/proc` does.**
   (`mac-3b.out`, `mac-3b-txt.out`)
   - **fd 0:** `lsof -a -p <pid> -d 0 -Fn -n -P -w` printed the terminal of
     a tmux client's fd 0 (`n/dev/ttys002`) in 38 to 55 ms.
   - **Executable:** `lsof -a -d txt -p <pids> -Fpn -n -P -w` lists the
     executable first for each process, then the libraries and caches it
     maps. For Claude Code that was
     `/Users/<user>/.local/share/claude/versions/2.1.346`, the resolved path
     that `/proc/<pid>/exe` gives on Linux. One call for all processes took
     38 ms.
   - **`comm` is not that path.** `ps -o comm=` gives the path the program
     was started with: `/Users/<user>/.local/bin/claude` for Claude Code,
     `fakeclaude` for a `sleep` started with `exec -a fakeclaude`. `lsof`
     gave `/bin/sleep` for the latter. Claude Code sets its own process
     name to its version (`ucomm` `2.1.346`).
2. **`lstart` depends on the time zone.** In the same second, `ps -o
   lstart=` printed `21:24:44` with the account's settings and `20:24:44`
   with `TZ=UTC`. `LC_ALL=C TZ=UTC date -j -u -f '%a %b %e %T %Y'` turns it
   into seconds since the epoch. This works for a one-digit day too, once
   the trailing spaces are dropped (`mac-3b-checks.txt`, point 1). The
   client row's `client_created` was the same second (`1797193497`).
3. **Terminal device and state come from `ps`.**
   - `ps -o tdev=` printed `16/2`, the major and minor number of
     `/dev/ttys002`. A process without a terminal shows `??` there
     (`mac-3b-checks.txt`, point 2).
   - `ps -o stat=` begins with the state letter (`Ss+`).
   - `ps -o uid=,ruid=,svuid=` gives the three uids.
4. **`ps -p` with pids that ended** prints the rows of the remaining ones
   and exits with 0. Only when none is left does it exit with 1
   (`mac-3b-checks.txt`, point 3).
5. **zsh leaves one line in tmux's history when it starts.** With its
   `PROMPT_SP` (on by default), a pane that just started under zsh has
   `history_size` 1, a line of spaces. Under `/bin/sh`, or zsh with
   `no_prompt_sp`, it has 0 (`mac-3b-checks.txt`, point 5). The app took
   that line for a history and sent it ahead of the screen on opening. Since
   this change, a history of blank lines only counts as no history, on every
   system. `PROMPT_SP` belongs to zsh, not to macOS, but the tmux 3.6 VM
   has no zsh, so a Linux host with zsh was not measured.
6. **macOS kills a copy of its own programs outside their folder.** A copy
   of `/bin/bash` ended with exit 137 before it ran. Signed again ad hoc
   (`codesign -f -s -`), it ran (`mac-3b-checks.txt`, point 4). Only the
   live title test copies programs: on the Mac its dummy agents are signed
   copies of `/bin/bash`, because `/bin/sh` there only starts bash or zsh,
   so a copy of it runs as `/bin/bash`.

## Live suites on the Mac

With the macOS scripts of §12 and `AIDEVBRIDGE_TEST_HOST_MACOS=1`, one suite
after another (`-j 2`):

| Suite | Names only (phase 3a) | Bound (this change) |
| --- | --- | --- |
| `integration_commands` | 20 of 26 | 25 of 26 |
| `integration_status_title` | 0 of 1 (`/proc`) | 1 of 1 |
| `integration_default_socket` | 1 of 2 | 2 of 2 |
| `integration_tmux` | 6 of 6 | 6 of 6 |
| `integration_transport` | 8 of 8 | 8 of 8 |
| `integration_pty` | 4 of 4 | 4 of 4 |
| `integration_preflight` | 2 of 2 | 2 of 2 |
| `acceptance_vm` | 11 of 11 | 11 of 11 (without the password and agent branches) |
| `integration_claude_status` (new) | | 1 of 1 |

- **The bound tests now pass.** The bound open with its attach
  confirmation, the history and ending by numeric identity pass on the Mac.
  So do the agent recognition through `lsof` (Codex directly below the
  shell, and below `node` as npm installs it) and the default socket.
- **Claude's status comes through.** The new test
  `integration_claude_status` starts Claude Code in a session of its own,
  trusts its throwaway folder and polls. That reads Claude's report and the
  parents of its rows through `ps`. The session got its own status about
  1 s after the folder was trusted (`waiting`, "dialog open", in the run
  that printed it). The test needs `AIDEVBRIDGE_TEST_CLAUDE=1`, and it
  leaves its folder as a trusted entry in the account's `~/.claude.json`.
- **The stall test still fails.**
  `a_stalled_session_does_not_take_the_whole_connection_down` fails as in
  phase 3a, at its precondition. Only 495 469 of the 1 048 576 window bytes
  arrived before the output went silent. So the silence came from a source
  that ran dry, not from the closed window, and the guard the test checks
  never ran. Whether the guard works on macOS is therefore not shown either
  way. On Linux with tmux 3.8 the test passes
  ([tmux 3.8 measurement](messung-2026-12-13-tmux38.md), point 4), so the
  short flood is the Mac's, not tmux 3.8's. It stays open.
- **The first run of the title test failed** because its own helper counted
  children through `/proc`, and its dummy was a copy of `/bin/sh`. Both have
  a macOS form now (point 6).
- **The first run of `integration_commands`** failed the fresh-session
  history test (point 5).

## Not measured

- **A replaced executable.** What `lsof` shows for an executable replaced
  while it runs. On Linux that is the "(deleted)" suffix.
- **Apple silicon,** and with it Homebrew. Homebrew's formula gives
  tmux 3.8a and has bottles for Apple silicon only (formulae.brew.sh,
  2026-12-13). A build of 3.8a from the release archive answers
  `tmux 3.8a`, a measured version, but a Homebrew build was not measured.
- **Claude's status on Linux with the new test.** The Linux scripts are
  unchanged, and the test ran on the Mac only.
