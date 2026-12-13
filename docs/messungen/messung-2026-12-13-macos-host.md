# Measurement: a macOS host with tmux, and the live suites against it

As of 2026-12-13. This is the measurement behind phase 3a of the host
platforms spec ([§11](../specs/2026-12-12-host-platforms-design.md)): what an
SSH command finds on a Mac, and which of the app's paths work there once
tmux is on its `PATH`.

The test Mac:
- **System:** macOS 26.7.3 (build 25G342, `uname -sr` answers
  `Darwin 25.6.0`), x86_64, zsh as the account's login shell.
- **SSH server:** the Mac's own OpenSSH (Remote Login), reached over the LAN
  with a test key.
- **Installed for this measurement:** the Xcode Command Line Tools 26.6 (with
  `softwareupdate`), MacPorts 2.12.7 (the signed and notarized package) and
  tmux 3.8 from MacPorts (`port install tmux`, with jemalloc, libevent,
  libutf8proc, ncurses, openssl, openssl3 and zlib).
- **Isolation:** every test ran on its own sockets `abtest_mac_*`. Their
  servers and socket files, and the folders the tests left behind, were
  removed afterwards. No other socket was on the Mac.

The scripts and the console output, with `<user>` for the account and
`<host>` for the address, are in `fixtures/macos-host-2026-12-13/`.

## Results

1. **Homebrew does not install on an Intel Mac.** Its installer stops with
   "Homebrew on macOS is only supported on Apple Silicon processors!"
   (`homebrew-install.txt`), and nothing gets installed. MacPorts installs
   tmux on both kinds of Mac. So the host check names both package managers
   when tmux is missing.
2. **An SSH command does not find tmux.** Its `PATH` is
   `/usr/bin:/bin:/usr/sbin:/sbin` (`facts.out`), and MacPorts puts tmux in
   `/opt/local/bin` (Homebrew uses `/opt/homebrew/bin` on Apple silicon and
   `/usr/local/bin` on Intel). With the app's `MACOS_PATH` in front,
   `command -v tmux` finds `/opt/local/bin/tmux`.
3. **The tools the app's lines need are there.** `base64 -d` decodes,
   `printf`, `mktemp` and `mkdir` work, and the folder scripts of
   `remote/dirs.rs` are POSIX.
4. **The socket folder follows `/tmp`.** `TMPDIR` is set to a folder below
   `/var/folders`, but tmux does not use it. `TMUX_TMPDIR` is not set, so
   the sockets are in `/tmp/tmux-<uid>/`. `/tmp` is a link to
   `private/tmp`, so tmux names them `/private/tmp/tmux-501/<name>`, for
   example in "no server running on …". The app recognizes that message
   there: `a_socket_without_a_server_lists_no_sessions` passed.
5. **There is no `/proc`.** `ps -o pid=,ppid=,uid=,ruid=,svuid=,stat=,tty=,lstart=,comm=`
   answers with all fields. Its start time has second resolution, and
   `comm` is a bare name. `lsof -a -p <pid> -d txt -Fn` gives the
   executable's path, and `tty` without a terminal prints "not a tty". These
   are the facts phase 3b would build the attach identity on.
6. **tmux 3.8 is not a measured version.** On it, the app lists by name only,
   on a Mac as on Linux. Phase 3a keeps a Mac at names only even with a
   measured version (spec §11.2).
7. **A folder below `/tmp` comes back under `/private/tmp`.** A session
   started in `/tmp/x` reports `#{pane_current_path}` as `/private/tmp/x`.
   The app reads neither `#{pane_current_path}` nor `#{session_path}`. The
   tmux suite's test now starts from
   the physical path (`pwd -P`), which on Linux is the same path as before.
8. **No Claude Code on the Mac.** `command -v claude` finds nothing, so the
   status could not be checked.

## The live suites against the Mac

The suites ran with `AIDEVBRIDGE_TEST_HOST_MACOS=1`, so the tests' own lines
also get the app's `PATH` (`tests/common`, `LiveHost`). Without that
variable, the lines of a run against Linux are unchanged.

| Suite | Result | Failures and why |
| --- | --- | --- |
| `integration_commands` | 20 of 26 | Five tests need a bound row: names only. `a_stalled_session_does_not_take_the_whole_connection_down`: see below. |
| `integration_default_socket` | 1 of 2 | The poll of an unbound host is not complete: names only. |
| `integration_preflight` | 2 of 2 | After the test accepted macOS where the variable says so. |
| `integration_tmux` | 6 of 6 | After the start folder test used the physical path (result 7). |
| `integration_pty` | 4 of 4 | |
| `integration_status_title` | 0 of 1 | The title script reads `/proc` (`status/title.rs`); the app does not call it on macOS. |
| `integration_transport` | 8 of 8 | |
| `acceptance_vm` | 11 of 11 | Without the password branch (no password configured) and without the ssh-agent branch (the agent service is off on the test PC). |

The acceptance suite takes its commands through real IPC. That covers the
session lifecycle with a resize, the folder list with a link, a denied and a
missing folder, two terminals beyond the stall timeout and the seven sign-in
failures.

**The stall test.** It floods a terminal nobody acknowledges with 4 MiB
(`yes … | head -c`) and expects the 1 MiB ack window to fill. On the Mac
only 75,757, 268,797, 75,317 and 77,946 bytes arrived in four runs, then
silence (`live-suites.txt`, `live-reruns.txt`). On the Linux VMs about
99.9 % of the window arrives. The pump waited for data, not at the brake, so
the test's own check stops it before the stall guard can run. The guard
itself was not shown to fail:
- `ack_backpressure_actually_stalls_and_then_resumes` passed on the Mac;
- `two_terminals_on_one_host_survive_beyond_the_stall_timeout` passed too.

A likely cause is that tmux drops output for a client that falls behind and
draws the screen again later, and that the Mac's terminal path falls behind
sooner. That is not measured. The test stays as it is.

## Linux after the change

The same build ran against both Linux VMs, without the new variable:
- **tmux 3.6 VM:** all seven live suites green, and `acceptance_vm` 11/11.
- **tmux 3.3a VM:** `acceptance_vm` 11/11, and six suites green. In the
  first full run of `integration_commands`, the stall test waited in vain
  for the guard's report (25 of 26). The log of that run kept only the
  failing line, not the byte count, so whether the window had filled is
  not known. Two runs of that test alone and a second full run (26 of 26)
  passed, with 97 to 99 % of the window arriving. On Linux the app's lines
  take the same path as before (the prefix is empty). The failure was seen
  once and is not explained.

## What the measurement leaves open

- Apple silicon, where Homebrew installs to `/opt/homebrew/bin`.
- Claude Code over SSH on a Mac, and the keychain.
- A password login on the Mac, and the ssh-agent branch.
- The app itself against the Mac, and the hand acceptance.
