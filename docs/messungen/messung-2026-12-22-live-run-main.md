# Measurement: live run of main before 0.3.19

On 2026-12-22, main at `6249732` ran against all four test hosts, and a
debug build of it ran as an isolated app instance against each of them. main
then held everything merged after 0.3.18 (PR #167 to #183). The release adds
the version, the license selections, texts and pictures to it, no code.

Result lines of every test binary:
[`fixtures/live-run-2026-12-22/results.txt`](fixtures/live-run-2026-12-22/results.txt).

## The test suites

The full run is everything `cargo test --locked --all` runs, in three groups
at the same time, each with a test socket of its own. The acceptance run is
`cargo test --locked --test acceptance_vm -- --include-ignored
--test-threads=1`.

| Host | Full run | Acceptance |
| --- | --- | --- |
| tmux 3.6 VM (192.0.2.20) | 956 passed | 11 of 11 |
| tmux 3.3a VM (192.0.2.10) | 956 passed | 11 of 11 |
| Mac, Intel, tmux 3.8 (MacPorts) | 956 passed | 11 of 11 |
| Windows host, psmux 3.4.0 | `integration_winhost` 2 of 2, as an administrator and as a standard account | not run |

- **No failure and no repeat.** The admission failure seen once on the Mac on
  2026-12-20 did not come back; this time at most four tests ran against the
  Mac at once.
- **Skipped, but counted as passed:** the sign-in by password (none was
  configured) and by ssh-agent (the service is stopped on the test PC), the
  RSA key, the status of a real Claude Code, and `integration_winhost` in the
  runs against the other hosts.

## Sessions of other devices, in the app window

PR #181 and #183 had not run on a host before. The app ran on the Windows
development PC with its own settings folder and stand-ins for both of its
sockets, driven over the Chrome DevTools Protocol. The "other device" was an
SSH command that changed sessions on those sockets. The times are from the
end of that command to the row in the list.

| Step | tmux 3.6 VM | tmux 3.3a VM | Mac | Windows host |
| --- | --- | --- | --- | --- |
| A session starts on the own socket | 2.4 s, 2.9 s | 2.1 s | 4.2 s | 4.1 s |
| Right after it, one starts on the default socket | 11.9 s, 12.1 s | 11.6 s | 14.4 s | not read there |
| The session open in a tile is renamed and another one starts | tile and focus stay | tile and focus stay | tile and focus stay | tile and focus stay |
| The default server ends and a new one starts with another session | 8.0 s, 10.2 s | 8.7 s | 11.9 s | not read there |

- **The second row is the slow case:** the list loads at most every 10 s, and
  the first session had just used that up.
- **After the rename** the list kept the old name and did not show the new
  session, because a list that would close a tile is not written. "Reload
  sessions" brings both; that is the design (note 31 in
  [`stand.md`](../stand.md)), and this run did not press it.
- **No error** was visible in any step.
- The tmux 3.6 VM ran twice. In the first run the script itself counted two
  hidden, empty message bars as errors; the second counts only visible ones.

## What the run leaves open

- The app window on macOS and Android, a real screen reader and a real
  Windows contrast theme.
- Two real devices with the app: the other device was a command, not an app.
- The status of a running agent: the weekly check found the words of Claude
  Code 2.1.355 and Codex 0.179.0 unchanged, but no agent was started.
- `~/.ssh/config` suggestions (PR #174) in the window: they need no host and
  were compared with `ssh -G` when they were built.

Afterwards the test sockets were removed on all hosts; no other session or
socket was there. The PC's `known_hosts` and the stored window position were
put back byte for byte.
