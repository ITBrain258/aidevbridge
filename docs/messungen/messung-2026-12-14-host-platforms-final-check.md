# Measurement: final check of macOS and Windows hosts

As of 2026-12-14, after release 0.3.14. The maintainer asked for a final
check of the macOS and Windows host support before the next release: run
everything again, name what is weak, and fix what a measurement shows to be
wrong. This report holds the runs, the six findings that led to a change,
and what stays open.

The hosts:
- **Linux VMs:** tmux 3.3a and tmux 3.6.
- **Test Mac:** macOS 26.7.3, x86_64, tmux 3.8 from MacPorts.
- **Windows test host:** psmux 3.4.0, cmd as the SSH default shell, a
  standard account with Claude Code and an administrator account.
- **Development PC:** Windows 11 with Windows PowerShell 5.1, for the
  worker's local tests.

**Isolation:** every run used its own sockets or namespaces (`abtest_*`).
Their servers, socket files and folders were removed afterwards. The socket
folders of the three Unix hosts were compared before and after; the sessions
of other people on the tmux 3.6 VM were not touched.

**Changes on the hosts:** on the Windows test host the psmux package folder
was taken out of the standard account's user `PATH` three times and put back
byte for byte each time (`windows-path.txt`). Each Claude run left a trust
entry for a throwaway folder in the account's Claude Code settings
(`.claude.json`), on the Mac and on the Windows host; these stay. The app
run also left its conversation with Claude Code under the Windows account's
`.claude\projects`, which was removed again, as was the folder the run had
made.

The scripts and their output, with `<user>`, `<std>`, `<admin>`,
`<machine>` and `<host>` for the accounts and machines, are in
`fixtures/host-platforms-final-2026-12-14/`.

## The runs before any change

At `c8c5854`, release 0.3.14 plus one docs commit (`live-runs-before.txt`):

| Host | Seven live suites | Acceptance | Claude status |
| --- | --- | --- | --- |
| Linux VM, tmux 3.3a | 49 of 49 | 11 of 11 | not run |
| Linux VM, tmux 3.6 | 49 of 49 | 11 of 11 | not run |
| Test Mac, tmux 3.8 | 48 of 49: the stall test failed | 11 of 11 | 1 of 1, "idle" |
| Windows, standard account | 2 of 2 | not for Windows | "idle" |
| Windows, administrator account | 2 of 2 | not for Windows | not run |

The runs on the tmux 3.3a VM are the ones missing since phases 3b and 4:
the VM could not be reached then. On the Windows host, Claude's status
"idle" was seen for the first time; before, only "waiting".

The acceptance suite's password and ssh-agent sign-ins did not run: no
password is kept for the test accounts, and the agent service of the
development PC was not started.

## Findings that led to a change

### 1. Windows: a program installed after the connection began was never found

The worker (`winhost/worker.ps1`) looked a program up once and kept the
answer, also a miss, for the life of the connection. It searched the `PATH`
its shell got when sshd started it. The host guide says: fix what is missing
on the host and choose "Check again"; the connection stays open meanwhile.
That did not work for psmux, and Claude Code installed later stayed without
a status until the next connection.

- With the script of 0.3.14 over SSH as `<std>`: started while psmux was off
  the `PATH`, the worker answered `missing`, and again `missing` after the
  folder was back (`windows-path.txt`). Locally, a program copied into a
  `PATH` folder after a miss stayed `missing`, and so did one that only the
  registry's `PATH` names (`worker-path-local.txt`).
- The change: a miss is not kept; the worker searches the `PATH` folders
  for `<name>.exe` itself, and after a miss it adds the folders the registry
  names by now to its own `PATH`, once per change of the registry value. A
  path it remembers is checked before it is used.
- With the changed script over SSH: psmux was found on the next request
  after the folder was back (93 ms), and a program the worker started found
  it too. A miss cost 14 ms for the round trip, as before.
- In the app (`app-run.txt`): the host check said "psmux is not installed on
  this host, or not on the PATH of its SSH sessions"; after the folder was
  back, "Check again" on the same connection said "wintest is ready".

### 2. Windows: an ended program could cost the worker

At a program's deadline the worker ends it and collects its output. It
waited up to two seconds for standard output and then up to two more for
standard error. A child of the program that lives on keeps both open, so
the answer came four seconds past the deadline. The app waits three seconds
past the deadline, then takes the worker for lost and starts a new one.

- Reproduced locally with `cmd /c "ping -n 8 127.0.0.1"` and a limit of
  0.7 s: the answer came after 5.6 s, the app's wait ends at 3.7 s
  (`worker-wait.txt`).
- The change: one wait of two seconds for both outputs. The same request
  then answers between 2.6 and 3.7 s, which a test asserts.
- Spec §10.6 records a worker that "ended after a list that took 7 s", cause
  unknown. `claude agents --json` has a limit of 4 s in that list, and
  4 s + 3 s is the app's wait. This fits, but that case was not reproduced
  with Claude Code itself.

Not changed: the worker ends the program only, not its children. Ending
the whole tree could also end a psmux server that a timed-out
`psmux new-session` had just started.

### 3. macOS: the stall test's premise, and the guard measured on a Mac

`a_stalled_session_does_not_take_the_whole_connection_down` floods a pane,
never acknowledges, and expects the stall guard to end only that session
after 30 seconds. On the Mac it stopped at its own premise: in two runs,
224,120 and 108,728 bytes arrived, of the 1,048,576 the ack window holds,
so the window never closed.

The cause is tmux, not the app. A plain OpenSSH client that reads at full
speed got (`stall-flood.txt`):

| Flood in the pane | Mac, tmux 3.8 | Linux, tmux 3.6 | Linux, tmux 3.3a |
| --- | --- | --- | --- |
| 4 MiB | 94,036 bytes (141,417 in an earlier run) | 1,751,281 bytes | 1,747,331 bytes |
| endless, client reads 8 s | 1.66 MB, about 0.2 MB per second | 77.6 MB | 2.65 MB |
| 64 MiB | 1.20 MB, while the flood ran for 5 s | not run | not run |

tmux hands a client only part of what a pane prints quickly, and on the Mac
a much smaller part. The figures differ between runs (in an earlier run the
3.3a VM delivered 45 MB in 8 s), so they show the size of the effect, not a
rate to rely on. While a flood runs, the Mac delivers about 0.2 MB per
second; the test's four windows were over before one window had arrived.

- The change is in the test only: it floods 256 windows. The flood ends by
  itself, after about 30 s on the Mac and 5 to 7 s on Linux.
- With it the test passed on all three hosts (`stall-test.txt`): 1,044,099
  bytes collected on the Mac, 1,021,498 with tmux 3.3a and 1,020,442 with
  3.6. On each, the guard reported the flooded session as lost after its
  30 seconds, and a new session could then be created on the host.

So the guard against a stalled session works with a macOS host. Its code is
the app's own and the same for every host.

One more test, `ack_backpressure_actually_stalls_and_then_resumes`, passes
on the Mac without proving that the window closed there: it only bounds the
total from above. It was left as it is.

### 4. macOS: `date`, `ps` and `lsof` were found through the account's `PATH`

The macOS scripts of the attach confirmation, the pane details and the
Claude parents called `ps`, `date` and `lsof` by name. An account whose
startup files put another `date` first, as GNU coreutils' `gnubin` folder
does, would get a `date` that does not know `-j`.

- On the test Mac the three are `/bin/ps`, `/bin/date` and `/usr/sbin/lsof`,
  and an SSH command's `PATH` is `/usr/bin:/bin:/usr/sbin:/sbin`
  (`mac-checks.txt`).
- With a foreign `date` first on the `PATH`, the wrapper's line
  `date -j -u -f … +%s` ended with exit 1; `/bin/date` gave the start
  second. The wrapper runs under `set -e`, so it would end before its line,
  and every open of a session with a numeric identity would fail with the
  hint about a shell that prints text.
- The change: the macOS scripts name `/bin/ps`, `/bin/date`, `/usr/sbin/lsof`
  and `/usr/bin/hexdump`. The Linux scripts are unchanged.

GNU coreutils themselves were not installed on the test Mac; the foreign
`date` was a stand-in that rejects `-j` as GNU `date` does.

### 5. macOS: reading the pane details took longer than its second

The app reads the title and the programs of each session's active pane on
a socket in one command that has one second. If it runs out, the status that comes from
titles (Codex, Grok) keeps its last value, marked stale; Claude's status
has its own source.

The macOS script started three processes for every program of a pane and
two `awk` per process to walk the process table. On the test Mac, with
panes whose shell runs a child with three children (`mac-details.txt`):

| Panes | Script of 0.3.14 | Changed script |
| --- | --- | --- |
| 4 | 0.46 to 0.47 s | 0.14 to 0.16 s |
| 8 | 0.88 to 0.96 s | 0.21 to 0.23 s |
| 12 | 1.33 to 1.49 s | 0.30 to 0.31 s |
| 16 | 1.75 to 1.93 s | 0.41 to 0.47 s |

The script of 0.3.14 varied between runs: an earlier run of the same day
gave 0.96 to 1.15 s for eight panes and 1.99 to 2.18 s for sixteen
(`mac-details-first.txt`). So with 0.3.14 the read ran out of time from
about eight such panes on, before the time of the SSH command itself.

- The change: one `awk` walks the process table for all panes; one
  `hexdump` writes all executables, a byte per line, and a second `awk`
  puts each path together, cut to the 4097 bytes of the Linux script and
  marked when it ends in `/codex`; the shell picks each pane's lines by
  splitting the two lists at line ends. Per pane, only the title is still
  read by a process of its own.
- The output is the same byte for byte, compared on the same panes: a pane
  without a child, an executable under a path with a space, one whose path
  ends in `/codex` (with the `K` line of a Codex settings file), one under
  a path with non-ASCII letters, a title longer than its limit, a UTF-8
  title, a shell with a child and grandchildren, and a pane whose process
  is gone.
- A new test runs the script itself on a Mac against a shell with a child
  and a grandchild. CI ran it on its macOS runner, which is Apple silicon,
  and it passed there.
- The first version of the change picked a pane's lines with
  here-documents (`mac-details-first.txt`, 0.53 to 0.58 s for sixteen
  panes). `/bin/sh` of macOS and zsh read a here-document from a regular
  file, dash from a pipe, so that version needed a temp folder it can write
  to, which the script of 0.3.14 did not. A reader of the changes pointed
  this out. The version without them gives the same output under
  `/bin/sh`, bash, dash and zsh as `sh`. With `TMPDIR` naming a folder
  that does not exist, both versions printed every line, so the shell falls
  back to another folder; a Mac without any temp folder it can write to
  was not produced.

Seen on the way: `lsof` writes the non-ASCII bytes of a path as `\xc3\xb6`.
The agent is known by the file name of its executable, so only an agent
whose file name itself has such letters would be missed. And macOS ends a
copy of a system program such as `/bin/sleep` when it starts outside its
place, so the comparison used a small program of its own.

More than 16 panes were not measured.

### 6. Host check: the socket folder was the wrong one with `TMPDIR` set

The host check tested `${TMUX_TMPDIR:-${TMPDIR:-/tmp}}` for a writable
socket folder. tmux takes `TMUX_TMPDIR` or `/tmp` and never `TMPDIR`
(`tmux.c`, `make_label`), and the app's own socket path, the host check's
text and the host guide say the same.

- With `TMPDIR` set to another folder, tmux 3.3a, 3.6 and 3.8 made their
  socket under `/tmp` (`tmpdir-probe.txt`).
- macOS sets `TMPDIR` for every SSH command; the two Linux VMs do not. So
  on a Mac the check tested a folder tmux never uses.
- The change: the check tests `${TMUX_TMPDIR:-/tmp}`.

No host with an unwritable `/tmp` was at hand; the wrong answer itself was
not provoked.

## The runs after the changes

At `b7540ac` (`live-runs-after.txt`):

| Host | Seven live suites | Acceptance | Claude status |
| --- | --- | --- | --- |
| Linux VM, tmux 3.3a | 49 of 49 | 11 of 11 | not run |
| Linux VM, tmux 3.6 | 49 of 49 | 11 of 11 | not run |
| Test Mac, tmux 3.8 | 49 of 49 | 11 of 11 | 1 of 1, "idle" after 0.9 s |
| Windows, standard account | 2 of 2 | not for Windows | "idle" |
| Windows, administrator account | 2 of 2 | not for Windows | not run |

The last change, the pane details script without here-documents
(`c9ad4b4`, finding 5), touches only the macOS script. After it the seven
live suites ran again on the test Mac, 49 of 49; the other figures of the
table are those of `b7540ac`.

On the Windows host the first poll, which starts the worker, took 2.3 s and
the second 42 ms; a new session 0.53 s, a list 0.09 to 0.40 s, opening a
terminal 27 ms. The runs before the changes gave the same times within
their spread.

On the development PC: `cargo fmt`, `cargo clippy -D warnings` and the whole
hermetic suite (835 unit tests and the integration tests without a host)
passed at `b7540ac`; after `c9ad4b4`, the first two and the tests of the
status module again.

The app itself ran in its real window against the Windows test host
(`app-run.txt`): the first run with psmux missing and "Check again" after
it was back, Save host, the folder tree with the drives, a new folder, a
new session, Claude's status "Idle" and "Unknown" after Claude ended,
closing and reopening the terminal, End session; and the host check of the
administrator account with its warning and "Save host" still offered.

## Not measured, and open

- **Apple silicon and Homebrew's tmux.** The new script test runs on CI's
  Apple silicon runner; a host with Apple silicon was not connected.
- **A password or ssh-agent sign-in** on a Mac or a Windows host in this
  check.
- **"Busy" on Windows in the app:** not seen in this run, the answer came
  between two reads. The app run of 0.3.14 on the Mac saw it.
- **Folders that macOS guards** (Documents, Desktop, Downloads): an SSH
  command on the test Mac listed them. Whether "Allow full disk access for
  remote users" is on there was not read, so this says nothing about a Mac
  where it is off.
- **`base64 -d` on a macOS before 13:** the test Mac has 26.7.3.
- **The hand acceptance** with keyboard and screen reader on both systems.

Read in the code during this check and not acted on, since no measurement
shows a failure:

- The worker's own operations (folders, drives, a new folder, the process
  table) have no time limit on the host. A folder on a share that does not
  answer, or a slow first compile of the process table reader, would make
  the app give up and restart the worker.
- Claude's status on Windows needs `claude.exe` on the `PATH` of the
  account's SSH sessions; a `claude.cmd` is not used.
- A caller waits for the worker's slot without its own deadline while a
  worker starts.
- The worker's start takes only `READY` as its first line. With PowerShell
  as sshd's default shell, a profile that prints would make every start
  fail; that shell is unmeasured (spec §10.7).
- The session options of a Windows session are set when it is created and
  not again when it is opened.
- A Windows host has no history above the screen, no attach confirmation
  and no Codex or Grok status (spec §10.7).

A second reader saw only the code changes up to `b7540ac`, after they were
made, and found no defect; the script of `c9ad4b4` was measured and not
read by another. Besides the here-documents of finding 5 it noted:

- A program that is missing is now searched on every request for it, so on
  a Windows host without Claude Code every status read walks the `PATH`
  and reads it from the registry. Measured on the development PC, whose
  registry names 23 folders: a repeated miss takes 4 to 9 ms, and took 2 to
  3 ms while the miss was kept (`worker-miss.txt`). Not measured: a `PATH`
  folder on a share that does not answer, which would hold up each of
  these reads, where it held up one before.
- The test of finding 2 allows the answer three seconds past the limit and
  the worker waits two, so a loaded CI machine has one second to spare.
- Not measured: with `TMUX_TMPDIR` naming a folder that does not exist,
  newer tmux may fall back to `/tmp` while the host check reports the
  folder as not writable. That was so before this check.
