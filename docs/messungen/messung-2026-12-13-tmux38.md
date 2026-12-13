# Measurement: upstream tmux 3.8 and 3.8a

As of 2026-12-13. On tmux 3.8 and 3.8a, the app's tmux paths give the same
results as on 3.6:
- the numeric inventory;
- the session binding;
- the confirmed open;
- the titles;
- the default socket;
- the start folder.

So `MeasuredVersion` admits both, each only for its exact `tmux -V` answer
(`tmux 3.8\n`, `tmux 3.8a\n`). This follows plan Z3.1
(`docs/plans/2026-12-09-z3-1-tmux-versions.md` §2). The difference: the
measurement ran on a fresh CI runner itself instead of a container in it.

## Setup

- **Workflow:** `.github/workflows/tmux-versions.yml`, run
  [49159618638](https://github.com/ITBrain258/aidevbridge/actions/runs/49159618638)
  on pull request #144, one job per version.
- **Runner:** GitHub's `ubuntu-24.04` image 20261129.29.1. The image's own
  tmux package was removed first, and the job checked that no other `tmux`
  was left.
- **Source:** the release archives `tmux-3.8.tar.gz` (SHA-256
  `e79c699c7e949dccd0a4a125e17b8d1261e311b16979dbc8eb34542f3966d82e`) and
  `tmux-3.8a.tar.gz` (SHA-256
  `fabf29af2d69e2760f3d07aed912f281907290a25ec4459e31e4b8cff154d0c9`), as
  GitHub lists them for the releases. `sha256sum -c` checked each before the
  build.
- **Build:** `./configure --prefix=/usr/local`, then `make` and
  `make install`. cc 13.3.0, libevent 2.1.12-stable, ncurses 6.4.20240113.
  - **Binaries:** 3.8 is 1 603 632 bytes, SHA-256
    `b4338a07981a2d6e008578059050cf91e43e086929630358937a4df365766669`. 3.8a
    is 1 608 024 bytes, SHA-256
    `643d3e8e90a2dc9b3cbb428fca3398ab8fac5245e560932607956cc01e324470`.
  - **`tmux -V`** answers with the bytes `74 6d 75 78 20 33 2e 38 0a` and
    `74 6d 75 78 20 33 2e 38 61 0a`.
- **SSH:** the runner's own sshd, with a key made for the run, as in
  `ci.yml`. An SSH command found `/usr/local/bin/tmux` and got exactly
  `tmux 3.8` and `tmux 3.8a`.

## Results

1. **The inventory and binding helper passes.**
   `scripts/m1-tmux-inventory.py` ran with the built binary, its version and
   its SHA-256. Its inventory matrix and its session binding cases each ended
   with exit 0 on both versions. The helper stops at the first case that
   differs from the measured classes (`require`).
2. **The start folder behaves as on 3.6.** `cwd-format-measure.sh` (from
   the 2026-10-26 measurement) gives the same rows as on 3.6 for every
   folder in the forms `verdoppelt` and `app`. `app` is the form the app
   sends. Only two raw controls differ, and those are what the app escapes:
   - the raw `#(touch MARK)` ran its job on 3.8;
   - the raw `trail#` lost its last `#`.

   `cwd-semicolon-measure.sh` (2026-11-16) gives the same eight results as
   on 3.6. 3.8a gives the same as 3.8 in both.
3. **The whole suite passes against 3.8 and 3.8a.** That is 821 unit tests,
   plus these live suites over SSH against the built tmux:

   | Suite | Passed |
   | --- | --- |
   | `integration_commands` | 26 of 26 |
   | `integration_default_socket` | 2 of 2 |
   | `integration_tmux` | 6 of 6 |
   | `integration_transport` | 8 of 8 |
   | `integration_pty` | 4 of 4 |
   | `integration_status_title` | 1 of 1 |
   | `integration_preflight` | 2 of 2 |

   The confirmed open registers its client, so the client flags of 3.8 are
   in the known list. `acceptance_vm` was ignored: it needs an account with a
   password, which the runner does not have.
4. **The stall test passes on Linux with 3.8.**
   `a_stalled_session_does_not_take_the_whole_connection_down` failed on the
   test Mac with 3.8 (MacPorts): only 77 946 of the 1 048 576 window bytes
   arrived. Here it passes on both versions, so that failure comes from the
   Mac, not from tmux 3.8. It stays open for macOS.

## What the app does with it

Every `match` on `MeasuredVersion` decides the new versions one by one:

| Question | 3.8, 3.8a | Evidence |
| --- | --- | --- |
| Command envelope | `DirectDisplay`, as 3.3a/3.4/3.6 | helper, live suites |
| Confirmed open and pane identity | yes | `integration_commands` |
| Default socket | yes, as 3.3a and 3.6 | `integration_default_socket` |
| OSC 8 links (`-T hyperlinks`) | no | not measured with the app's window |

3.7 and its letters stay unmeasured.

## Not covered

- **The acceptance suite** (password account, IPC). It ran on the test Mac
  with 3.8 by name (11 of 11) and runs on the VMs before a release.
- **Links over OSC 8 with 3.8.**
- **3.8 from a distribution package.** A package can answer `tmux -V`
  differently, as Ubuntu's 3.6a answers `tmux 3.6`, and is then unmeasured.

## Raw data

The raw data of each job are in `fixtures/tmux-38-2026-12-13/<version>/`:
- `build.txt`, `ssh-tmux.txt` and `configure.txt` (the output of `configure`);
- the helper's records (`m1-*.jsonl`, `m1-exit.txt`);
- the start folder results (`cwd-*.txt`);
- the test log (`cargo-test.txt`, colour codes removed).
