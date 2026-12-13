# Measurement: the gaps between Linux, macOS and Windows hosts

As of 2026-12-13. A neutral review of the host platforms work named the
facts that the next steps depend on. This report measures them before any
design:
- the macOS sources for each field of the attach confirmation's `/proc`
  stamp;
- the client row of tmux 3.8;
- the keychain over SSH;
- psmux 3.4.0's handling of the start folder and of targets.

The hosts:
- **Test Mac:** macOS 26.7.3, x86_64, tmux 3.8 from MacPorts, the same
  machine as in the [macOS host measurement](messung-2026-12-13-macos-host.md).
- **Windows test host:** the standard account (Medium integrity level)
  with psmux 3.4.0, cmd as the SSH default shell.
- **Linux VMs:** tmux 3.6 and 3.3a, for one comparison only.

**Isolation:** Every run used its own sockets or namespaces:
`abtest_mac_m2`, `abtest_w_m2`, `abtest_w_m3` and `abtest_20261213_m2`.
Their servers, socket files, folders and temporary files were removed
afterwards. On the Mac, one keychain item was to be written and deleted
again; the keychain refused the write, so nothing was written.

The scripts and their console output, with `<user>`, `<std>` and `<host>`
for the accounts and machines, are in `fixtures/platform-gaps-2026-12-13/`.

## Results on the Mac

1. **Every field of the `/proc` stamp has a macOS source, but three are
   coarser or different.** `WRAPPER` and `PROCESS` in
   `tmux/attach_confirmation.rs` read five facts. On the Mac, `ps` (in
   `/bin`, so on the bare SSH `PATH`) has a keyword for each
   (`mac-facts.out`):

   | Fact on Linux | Linux source | macOS source | Difference |
   | --- | --- | --- | --- |
   | start time | `/proc/<pid>/stat` field 22, clock ticks since boot | `ps -o lstart=` with `LC_ALL=C`, for example `Sun Dec 13 18:08:46 2026` | whole seconds only |
   | user | the `Uid:` line, all four the same | `ps -o uid=,ruid=,svuid=` | no file system uid |
   | terminal device | `stat` field 7 (`tty_nr`) | `ps -o tdev=`, for example `16/1` | major/minor text, not a number |
   | terminal of fd 0 | `readlink /proc/<pid>/fd/0` | the wrapper's own `tty` prints `/dev/ttys001`; `ps -o tty=` prints the controlling terminal `ttys001` | `ps` gives the controlling terminal, not fd 0; `lsof -d 0` was not measured |
   | process state | `stat` field 3, one letter | `ps -o stat=`, for example `Ss+` | the first letter is the state |

   `/bin/sh` is bash 3.2.57. `exec` keeps the pid (`before=22353`,
   `after=22353`). `ps -A -o pid=,ppid=,comm=` lists the whole process
   table (526 rows), and the pane's `sleep` shows as a child of the pane's
   pid.

2. **tmux 3.8 gives the attach confirmation's whole client row.** A client
   attached through a wrapper in a PTY gave all 17 fields of `J_FORMAT`
   (`mac-client.out`):

   ```
   J|22498|1797181836|22520|1797181838|$0|@0|%0|22499|1|1|0|0|0|/dev/ttys001|501|attached,focused
   ```

   - The flags `attached,focused` are in `parse_clients`'s allowlist.
   - `client_uid` is set.
   - `client_pid` 22520 is the wrapper's pid, which `ps` now shows as
     `tmux` after the `exec`.
   - `client_created` 1797181838 is 17:10:38 UTC, the second that
     `ps -o lstart=` gives for that process (18:10:38 local time).

   **One field fails today's parser:** `client_tty` is `/dev/ttys001`, and
   `fn tty` accepts only `/dev/pts/<n>`.

3. **The client row alone proves less than the `/proc` stamp.** The row
   carries pid, terminal, uid and the creation second. The stamp also
   proves:
   - that real, effective and saved uid are the same;
   - that the process is not a zombie;
   - the terminal device number;
   - the start time to the clock tick.

   So dropping the stamp gives up more than a check against a reused pid,
   and a design that drops it has to say which of these it no longer
   checks.

4. **A pane title still arrives on tmux 3.8.** With `allow-set-title on`,
   an OSC 2 title set by the program in the pane reached `#{pane_title}`
   (`codex-measure`). `#{pane_current_command}` says `bash`, because
   `/bin/sh` is bash.

5. **tmux needs `TERM` to attach.** In the first try the SSH command had no
   `TERM`. The attach then failed with "open terminal failed: terminal does
   not support clear", and no client registered
   (`mac-client-first-try.txt`). The app's terminal sends its own terminal
   type, and its attach passed in the acceptance suite. This only concerns
   measurement scripts. The tmux part of `mac-facts.out` is such a first
   try too: it read the pane with `-t =m2` (result 7), and its attach had
   no `TERM`. `mac-client.sh` repeats both.

6. **The login keychain is locked over SSH, also inside tmux.** The
   maintainer was logged in at the console (`stat -f %Su /dev/console`
   gave the account). Even so, `security show-keychain-info` and
   `security add-generic-password` failed with exit 36, "User interaction
   is not allowed". The same happened in a pane of a tmux server started
   over SSH, which is how the app starts a session. Claude Code was not
   installed, so its own behaviour was not measured. Its
   [authentication docs](https://code.claude.com/docs/en/authentication)
   name this case: "When the Keychain rejects the write, such as when it's
   locked in an SSH session, Claude Code stores your login in
   `~/.claude/.credentials.json` with file mode `0600` instead." So the
   keychain is not expected to block a Mac host, but a guide should
   mention the file.

7. **`-t =<name>` as a pane target is not a tmux 3.8 change.** For
   `display-message -t =m2`, the pane fields came back empty on tmux 3.8.
   They did on 3.6 and 3.3a too (`linux-pane-target.out`), while `m2` and
   `=m2:` worked on all three.

## Results on Windows

8. **psmux 3.4.0 takes the start folder literally.** Four folders in the
   standard account's profile were each given to
   `new-session -c <folder>`:
   - `abtest_cwd_#(mkdir abtest_pwn_hash)`
   - `abtest_cwd_#{session_name}`
   - `abtest_cwd_semi;`
   - `abtest_cwd_plain`

   In every session, `#{pane_current_path}` and the shell's own `cd`
   showed the exact folder. No `abtest_pwn_hash` folder appeared
   (`windows-psmux.out`), so the `#(…)` did not run.

   The arguments went through `ProcessStartInfo.Arguments`, each in double
   quotes, as the worker passes them (`winhost/argv.rs`); none held a
   quote or a trailing backslash. So passing the folder to `-c` unchanged
   (`winhost/psmux.rs`) is safe on psmux 3.4.0. The version gate keeps
   the app on that version.

9. **psmux finds a session by name and by ID, also for capture and kill.**
   `capture-pane`, `display-message` and `kill-session` accepted `=name`,
   the bare name, `=name:` and the session's `$id`
   (`windows-psmux.out`, `windows-psmux-id.out`).
   - A `$id` that does not exist gave "no server running on session
     '<namespace>__$3'" for capture and display, and "can't find session"
     for kill.
   - Session IDs counted up across the namespace (`$40` to `$44`), so an ID
     is not handed out again right away.
   - So the history when a terminal opens and ending a session by ID do
     not need a pane ID on Windows. Spec §10.3 assumed that the capture
     needs one.

10. **Without an attached client, `list-clients` is empty** (exit 0). A
    client row of psmux, which the attach confirmation of spec §3.3 would
    read, was not measured: it needs a PTY on the Windows host.

11. **WMI refuses the standard account over SSH.** `Get-CimInstance
    Win32_Process` failed with "Access denied", as the worker already
    expects; it reads the Toolhelp snapshot instead (`winhost/worker.ps1`).

## Versions upstream

12. psmux 3.4.0 (2026-10-13) is psmux's newest release. Before it, a new
    release came about every month (3.3.4 in April to 3.3.8 in August).
    tmux 3.8a came out on 2026-12-09.

## What follows

- **macOS phase 3b:** a `ps` version of `WRAPPER` and `PROCESS` works
  field for field. It changes four things:
  - start times compare to the second;
  - there is no file system uid;
  - terminals are `/dev/ttys<n>`;
  - fd 0 needs `lsof`, which is not measured yet.

  A version that trusts the client row alone loosens the check (result 3).
  Both are designs for the maintainer to choose from (spec §11.5).
- **Windows:** the history when a terminal opens, and ending a session by
  its ID, can be built with the session ID alone (result 9).
- **psmux `-c`:** no change on 3.4.0. Measure the same four folders again
  before any newer psmux version is unlocked.
- **Claude Code on a Mac host:** expected to work through the credentials
  file. This is checked once Claude Code is installed and logged in on the
  test Mac, which needs the maintainer's login.
- **Still needs the maintainer:** Claude Code on the test Mac, and Claude
  Code for the standard account on the Windows host (the Claude status of
  an account without administrator rights).
