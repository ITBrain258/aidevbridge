# Measurement: what an open and a status poll cost on the host

On 2026-12-23, to find out whether the way behind the tiles can get better
without changing the tiles. Host: the tmux 3.6 VM (192.0.2.20), a throwaway
account, bash as login shell. App: debug builds of main at `539c687` (before)
and of the change to `remote::build` (after), driven in the real window.
Commands per open and per poll:
[`fixtures/open-and-poll-2026-12-23/`](fixtures/open-and-poll-2026-12-23/).

## Opening a terminal took two seconds, most of it for unpacking

The time of the `open_terminal` call, eight sessions one after the other,
nothing else going on:

| Connection | Before | After |
| --- | --- | --- |
| Local network | 1.7 to 2.3 s, median 2.1 s | 0.4 to 0.6 s, median 0.5 s |
| 20 ms more in each direction | 3.0 to 3.5 s, median 3.2 s | 1.8 to 2.0 s, median 1.9 s |

A proxy between app and host showed that the app waits for the host about
100 ms after every command, although tmux answers within about 10 ms. TCP was
not the reason: through a relay on the host that acknowledges and sends at
once, an open took as long.

The reason was the encoding. Every argument travelled as
`A7=$(printf %s '…' | base64 -d)`, and each of these starts three processes.
The same line on the host itself (`encoding.sh`, three rounds):

| Line | Time |
| --- | --- |
| `tmux -V` alone | 12 to 17 ms |
| with 22 arguments, each decoded on its own | 235 to 237 ms |
| with the same 22 arguments, not encoded | 12 to 14 ms |

An open runs ten commands of its own with 5 to 24 arguments, one after the
other: 1.9 s in all before, 0.4 s after.

## The poll kept the host busy all the time

The app asks every connected host about every two seconds. With eight
sessions one round is six commands:

| Command | Before | After |
| --- | --- | --- |
| tmux version | 121 ms | 37 ms |
| sessions of the app's socket | 309 ms | 46 ms |
| sessions of the default socket | 297 ms | 45 ms |
| path of the default socket | 89 ms | 39 ms |
| titles and programs of the panes | 465 ms | 259 ms |
| `claude agents --json` (not installed in this account) | 54 ms | 48 ms |
| **One round** | **1.3 s** | **0.5 s** |

These are the times the commands ran, not processor time. They include about
10 ms for the wrapper script that noted them.

## The change

All arguments of a command share one base64 payload, which one constant
script unpacks. The rule of the design (§8.2) stays: no value stands in the
line unencoded. The checks before and after an attach stay too; only their
price changes.

Checked: the arguments arrive byte for byte in dash, bash and busybox on the
host, and in unit tests that run real shells on Linux and macOS in CI; the
live suites against this host (`integration_commands` 26 of 26,
`integration_preflight` 2 of 2, the acceptance suite 11 of 11).

The same evening the live suites (60 tests a host) passed on all three hosts,
with the change on top of russh 0.67.1. One command line with 22 arguments
(`before-after.sh`, three rounds):

| Host | Login shell | Before | After | `tmux -V` alone |
| --- | --- | --- | --- | --- |
| tmux 3.3a, Linux | bash | 90 to 100 ms | 11 to 12 ms | 6 to 7 ms |
| tmux 3.6, Linux | bash | 186 to 201 ms | 21 to 31 ms | 15 to 16 ms |
| tmux 3.8, macOS | zsh | 281 to 307 ms | 54 to 62 ms | 36 to 39 ms |

Not checked: the time of a whole open on the hosts with tmux 3.3a and macOS,
and a login shell other than bash and zsh on a real host. Windows hosts do not
use this encoding.

## What is left

- With a slow connection the number of commands counts, not their price: ten
  round trips one after the other. Fewer would mean to touch the checks that
  prove which session the terminal is attached to.
- The titles and programs of the panes are now the most expensive part of a
  poll: a few processes for every pane.
- Terminals that flood the app at the same time were looked at, but the
  numbers say nothing: they came from an unoptimized build with the devtools
  open.
