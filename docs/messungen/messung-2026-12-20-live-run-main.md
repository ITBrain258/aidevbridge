# Measurement: live run of main before 0.3.18

On 2026-12-20, main at `2490b76` ran against all four test hosts, and a
debug build of it ran as an isolated app instance against the tmux 3.6 VM.
main then held everything not yet released after 0.3.17:
- train B (tmux 3.5a to 3.7c admitted);
- train D: the log file (Z3.10), a host key of another type (Z3.12) and
  "Remove old key" (Z3.8);
- PR #160 (lines with an invalid marker, and the refusal reasons).

Raw results: [`fixtures/live-run-2026-12-20/`](fixtures/live-run-2026-12-20/).

## The test suites

The full run is `cargo test --locked --all -j 2 -- --test-threads=4`. The
acceptance run is `cargo test --locked --test acceptance_vm --
--include-ignored --test-threads=1`.

| Host | Full run | Acceptance |
| --- | --- | --- |
| tmux 3.6 VM (192.0.2.20) | 952 passed | 11 of 11 |
| tmux 3.3a VM (192.0.2.10) | 952 passed | 11 of 11 |
| Mac, Intel, tmux 3.8 (MacPorts) | first run 906 passed, 1 failed; second run 952 passed | 11 of 11 |
| Windows host, psmux 3.4.0 | `integration_winhost` 2 of 2, as an administrator and as a standard account | not run |

- **The failure on the Mac:** in the first full run,
  `a_bound_open_at_another_size_restores_every_line_exactly_once` got "The
  SSH command failed (admission, unavailable)." while four tests ran at
  once. The SSH server did not open another channel. The test passed alone,
  and in a second full run (`--no-fail-fast`) every test passed. The first
  run had stopped after that test binary, so it ran fewer tests. The
  failure was seen once and is not explained.
- **Skipped, but counted as passed:**
  - the password sign-in, because no password was configured;
  - the ssh-agent sign-in, because the agent service on the test PC is
    stopped;
  - the RSA key;
  - `integration_winhost` in the runs against the other hosts, which have
    no Windows variables.
- **On the Windows host,** the first try as the standard account failed
  because of the runner: the folder variable was given with forward
  slashes, and the test compares the path it built with backslashes. It
  left an empty test folder, which was removed. The repeat with backslashes
  passed for both accounts.
- **Afterwards:**
  - on all hosts the test sockets, one leftover test session on the Mac and
    the test folder were removed;
  - the other sockets on the hosts were not touched.

## The app

A debug build of `2490b76` ran on the Windows development PC with its own
settings folder (empty, so the first run showed), its own tmux socket and
a stand-in for the default socket, driven over the Chrome DevTools Protocol.
- **known_hosts:** the PC's `~/.ssh/known_hosts` and `known_hosts.old` were
  copied aside first and restored byte for byte at the end (same SHA-256).
- **A changed key** was simulated by editing the local line, never the
  VM's host key.

| Step | known_hosts for the VM | Result |
| --- | --- | --- |
| First run, form | ed25519 line with another key, plus the real RSA and ECDSA lines | Refused: "The host key of … has changed", with "Remove old key…" under the form. The confirmation bar took the focus on Cancel. "Remove key" removed all three lines and wrote the previous file to `known_hosts.old`. The app connected again, and the question said "You removed the old key of this host". The fingerprint was the server's. "Trust and continue" appended one line; the host check passed and the host was saved. |
| Sidebar, Z3.12 | only a readable ECDSA P-384 key, a type the server does not have | Refused as changed, with "Remove old key…" in the host's notice. Remove key, the question with the same note, Trust: connected, one ed25519 line appended. |
| Sidebar | the real line plus `@revoked` for the same key | Refused: "… is marked as revoked in known_hosts (a @revoked line) … remove that line by hand". No "Remove old key". |
| Sidebar | only `@revoked` with another ed25519 key | Refused: "known_hosts holds a @revoked line for … with another key of this type …". No "Remove old key". |
| Sidebar | only `@revoked,<host>` with another key (an invalid marker) | The line counts for nothing: the usual first question ("This is expected the first time you connect"). Reject: not connected, nothing written. |

Two more observations:
- **A known key of another type that the server also has decides the
  algorithm.** With only the VM's real ECDSA P-256 line, the app connected
  without a question. It moves known types to the front, as OpenSSH does
  (`host_key_order`), so the server presented that key. The refusal of
  Z3.12 therefore applies only when the server cannot present the listed
  type with an algorithm the app puts first: it lacks the type, or it signs
  an RSA key only as `ssh-rsa`. The second row uses P-384, which the VM
  lacks.
- **The log file:**
  - it recorded each connection under its own ID (`h0` to `h7`) with the
    codes `host_key_changed` and `host_key_rejected`, and nothing else
    about the host;
  - on each connection that got through it also recorded `socket_failed
    command=poll_status socket=own code=other`, because the own socket had
    no server yet. The
    poll counts a missing server it cannot prove as a failed poll, never as
    an empty list (`commands/inventory.rs`, `poll_socket`). The sidebar
    showed "No sessions". A new user's log will hold that line until the
    first session exists.

## What the run leaves open

- **OSC 8 links with tmux 3.5a to 3.7c:** on the CI runner the link test
  ran against these versions too, but there it only checks that no link
  arrives: the app does not ask them for links (`tmux/inventory.rs`).
- **The admission failure on the Mac,** seen once under four parallel tests.
- **The first-run suggestion** for a host from `~/.ssh/config`: the test
  PC has no such file, so only the form was shown.
