# Measurement: upstream tmux 3.5a, 3.6a, 3.6b and 3.7 to 3.7c

As of 2026-12-19. On tmux 3.5a, 3.6a, 3.6b, 3.7, 3.7a, 3.7b and 3.7c, the
app's tmux paths give the same results as on 3.6 and 3.8:
- the numeric inventory;
- the session binding;
- the confirmed open and the history;
- the titles and Claude's status;
- the default socket;
- the start folder in the form the app sends.

So `MeasuredVersion` admits all seven, each only for its exact `tmux -V`
answer, such as `tmux 3.5a\n` or `tmux 3.7c\n`. This is train B of the
[roadmap after 0.3.16](../plans/2026-12-19-roadmap-after-0.3.16.md). It
follows plan Z3.1 (`docs/plans/2026-12-09-z3-1-tmux-versions.md` §2) in the
form of the 3.8 measurement (`messung-2026-12-13-tmux38.md`): on a fresh CI
runner, not in a container.

## Setup

- **Workflow:** `.github/workflows/tmux-versions.yml` on pull request #156,
  one job per version. Two runs:
  - [50501516916](https://github.com/ITBrain258/aidevbridge/actions/runs/50501516916)
    with the code of `main`, which lists these versions by name only;
  - [50503581547](https://github.com/ITBrain258/aidevbridge/actions/runs/50503581547)
    on `f67a0fc`, which admits them. The raw data are from this run.
- **Runner:** GitHub's `ubuntu-24.04` image 20261129.29.1. The image's own
  tmux package was removed first, and the job checked that no other `tmux`
  was left.
- **Source:** the release archives, each checked with `sha256sum -c` before
  the build. The digests are those GitHub lists for the release assets.
  GitHub lists none for 3.5a; its digest is that of the download, and the
  same as that of `tmux_3.5a.orig.tar.gz` in Debian's `tmux_3.5a-3.dsc`.

  | Archive | SHA-256 |
  | --- | --- |
  | `tmux-3.5a.tar.gz` | `16216bd0877170dfcc64157085ba9013610b12b082548c7c9542cc0103198951` |
  | `tmux-3.6a.tar.gz` | `b6d8d9c76585db8ef5fa00d4931902fa4b8cbe8166f528f44fc403961a3f3759` |
  | `tmux-3.6b.tar.gz` | `390759d25fdba016887ec982b808927e637070fd7d03a8021f8ef3102b9ae3c7` |
  | `tmux-3.7.tar.gz` | `2344f191501b8a73eb71dd6c5fd5dcf8c765f5066f34ab46f04b3013dc7bc1a5` |
  | `tmux-3.7a.tar.gz` | `8ee44ce951182845fd57ad12dd6f27fb677b1afb900e2e84df4798112ed0dbf0` |
  | `tmux-3.7b.tar.gz` | `87f2e99e3b685973f2ca002ffd6ed7e51a5744f7009daae5a15670b6d532db96` |
  | `tmux-3.7c.tar.gz` | `7c60cae9a0e25288e2e24750aafc9e8800fc7fd4555e447e1b29ee4201cfb3bf` |

- **Build:** `./configure --prefix=/usr/local`, then `make` and
  `make install`. cc 13.3.0, libevent 2.1.12-stable, ncurses 6.4.20240113.

  | Version | Binary bytes | Binary SHA-256 | `tmux -V` bytes |
  | --- | --- | --- | --- |
  | 3.5a | 1 193 488 | `874c7d01544f86dbdcddc444ec29635702e881921a8194d848f78d260a6600da` | `74 6d 75 78 20 33 2e 35 61 0a` |
  | 3.6a | 1 281 192 | `4571d04e6fd84b71c43770b8cb5bdb7bc8c4ac6e74b531b970b510b032cabe3f` | `74 6d 75 78 20 33 2e 36 61 0a` |
  | 3.6b | 1 281 192 | `c29054839e49a80f432bd02520f1a9cf0c696946d5f9a75294c41421fd6c7e7e` | `74 6d 75 78 20 33 2e 36 62 0a` |
  | 3.7 | 1 377 552 | `ee34c2cfc6a7c5002f6378b4e2f59c1ea7d8531d45516fb02e18cd4bf3f7b858` | `74 6d 75 78 20 33 2e 37 0a` |
  | 3.7a | 1 377 560 | `a5046c9421f2c5f7b5346069837e120d6ab5787ffaa58614c4340e694f2b85f4` | `74 6d 75 78 20 33 2e 37 61 0a` |
  | 3.7b | 1 377 560 | `032198096ed82c1473b41c62a2ee83f16d9796a3f6a26f6830637591c24418a7` | `74 6d 75 78 20 33 2e 37 62 0a` |
  | 3.7c | 1 377 560 | `970f7f67970ab60ffac67157bf116c906c67ba27296ae52c42a1ff0d5589faed` | `74 6d 75 78 20 33 2e 37 63 0a` |

- **SSH:** the runner's own sshd, with a key made for the run, as in
  `ci.yml`. An SSH command found `/usr/local/bin/tmux` and got exactly the
  version of the job.
- **Control:** 3.8 and 3.8a ran again in both runs and passed. Their
  binaries have the same SHA-256 as in the 3.8 measurement, so the build on
  this image is reproducible.

## Results

1. **The inventory and binding helper passes.**
   `scripts/m1-tmux-inventory.py` ran with the built binary, its version and
   its SHA-256. Its inventory matrix and its session binding cases each ended
   with exit 0 on all seven versions, in both runs. The helper stops at the
   first case that differs from the measured classes (`require`).
2. **The start folder behaves as on 3.6 and 3.8 in the app's form.**
   `cwd-format-measure.sh` (from the 2026-10-26 measurement) gives the same
   rows as on 3.8 for every folder in the forms `verdoppelt` and `app`. `app`
   is the form the app sends. Of the raw controls, only `trail#` differs, and
   the app escapes it:
   - on 3.5a, 3.6a and 3.6b the raw `trail#` keeps its last `#`, as on 3.6;
   - on 3.7 to 3.7c it loses it, as on 3.8.

   The raw `#(touch MARK)` ran its job on every version, as on 3.8.
   `cwd-semicolon-measure.sh` (2026-11-16) gives the same eight results as
   on 3.8 on all seven versions.
3. **Without the admission, exactly the bound paths fail.** In the first
   run the code of `main` listed these versions by name. On every version
   the same six live tests failed, and only those. Each needs a numerically
   bound row:
   - four bound opens in `integration_commands` (fresh session, history,
     another size, OSC 8);
   - ending the last session by its numeric identity;
   - the default socket without a server.
4. **With the admission, the whole suite passes against all seven
   versions.** That is 830 unit tests, plus these live suites over SSH
   against the built tmux:

   | Suite | Passed |
   | --- | --- |
   | `integration_commands` | 26 of 26 |
   | `integration_default_socket` | 2 of 2 |
   | `integration_tmux` | 6 of 6 |
   | `integration_transport` | 8 of 8 |
   | `integration_pty` | 4 of 4 |
   | `integration_status_title` | 1 of 1 |
   | `integration_claude_status` | 1 of 1 |
   | `integration_preflight` | 2 of 2 |

   The confirmed open registers its client, so the client flags of each
   version are in the known list. `integration_status_title` reads a title
   that the program in the pane sets, so the option `allow-set-title` that
   3.5 added does not stop it with the app's server options (plan Z3.1 §1).
   `acceptance_vm` was ignored: it needs an account with a password, which
   the runner does not have.

5. **The packages of six distributions answer with a measured version.**
   A job per container image installed the distribution's tmux and recorded
   the exit code, the answer and the standard error of `tmux -V` (run
   [50507649564](https://github.com/ITBrain258/aidevbridge/actions/runs/50507649564)).
   Each exited with 0 and nothing on standard error, and its bytes are one
   line:

   | Image | Package | `tmux -V` |
   | --- | --- | --- |
   | `debian:13` (trixie) | `tmux 3.5a-3` | `tmux 3.5a` |
   | `ubuntu:24.04` (24.04.5) | `tmux 3.4-1ubuntu0.3` | `tmux 3.4` |
   | `ubuntu:26.04` (26.04.1) | `tmux 3.6a-2ubuntu0.3` | `tmux 3.6` |
   | `fedora:44` | `tmux-3.8-2.fc44` | `tmux 3.8` |
   | `alpine:latest` (3.25) | `tmux-3.8a-r0` | `tmux 3.8a` |
   | `archlinux:latest` | `tmux 3.8_a-1` | `tmux 3.8a` |

   Only Debian 13's 3.5a is new to the app; the other answers were measured
   before. Fedora 44 ships 3.8, not the 3.7 the roadmap assumed. Only the
   answer was read: the suites ran against the upstream builds of the same
   releases, not against these packages. An earlier run of the job
   ([50505242914](https://github.com/ITBrain258/aidevbridge/actions/runs/50505242914))
   gave the same answers but recorded neither exit code nor standard error.

## What the app does with it

Every `match` on `MeasuredVersion` decides the new versions one by one, as
for 3.8:

| Question | 3.5a, 3.6a, 3.6b, 3.7 to 3.7c | Evidence |
| --- | --- | --- |
| Command envelope | `DirectDisplay`, as 3.3a to 3.8a | helper, live suites |
| Confirmed open and pane identity | yes | `integration_commands` |
| Default socket | yes, as 3.3a, 3.6 and 3.8 | `integration_default_socket` |
| OSC 8 links (`-T hyperlinks`) | no | not measured with the app's window |

One list in a macro generates the enum, `MeasuredVersion::ALL` and `name`;
`ALL` feeds both version matches and the reason of a list by name, so a
version added to the enum cannot be left out of them. 3.5 and 3.2a stay
unmeasured and serve as the unmeasured examples in the tests.

## Not covered

- **The acceptance suite** (password account, IPC). It runs on the test
  VMs before a release.
- **Links over OSC 8** with these versions.
- **Packages of distributions beyond their answer.** A package can carry
  patches that its release has not; the suites did not run against one.
  Other distributions and older releases of these were not asked.
- **macOS** with these versions.

## Raw data

The raw data of each job are in `fixtures/tmux-newest-2026-12-19/<version>/`:
- `build.txt`, `ssh-tmux.txt` and `configure.txt` (the output of `configure`);
- the helper's records (`m1-*.jsonl`, `m1-exit.txt`);
- the start folder results (`cwd-*.txt`);
- the test log (`cargo-test.txt`, colour codes removed).

The answers of the distribution packages are in
`fixtures/tmux-newest-2026-12-19/packages.txt`.
