# Measurement: input right after a terminal opens on a Windows host

On 2026-12-25, for point 38 of the [status page](../stand.md): when does
psmux 3.4.0 throw input away, and how can the app tell that it is over? Host:
the Windows test host (Windows 11, build 26300, a standard account, cmd as
sshd's default shell) in the local network. No app: `ssh -tt` with
`psmux -L <own namespace> attach -t "=<name>"`, the output with timestamps.

## What the client does

psmux's client asks the terminal for its colours when it starts and reads the
console input until the answers are complete: at least 75 ms without new input
after the first answer, at most 500 ms in all. It keeps only the colours, so
keys that arrive meanwhile are gone. Read in the source of psmux 3.4.0
(`query_host_terminal_colors` in `src/platform.rs`). Right after that it turns
mouse reports and bracketed paste on.

The output of one attach, in milliseconds after `ssh` started:

| Time | Output |
| --- | --- |
| 469 | `ESC[?9001h ESC[?1004h`, from the Windows console itself |
| 520 | the questions: `ESC]4;0;?` to `ESC]4;15;?`, `ESC[?996n` |
| 596 | `ESC[?1003;1006h ESC[?2004h`: the client reads keys from here on |
| 616 | the first screen |

The question that ends the wait (`ESC[c`) does not reach the terminal: the
Windows console answers it itself. The questions for the 16 colours do reach
it, and xterm.js answers them.

## When input arrives

Four sessions at a time, 30 attaches, one line of text and Enter in each,
read back with `capture-pane`:

| Sent | Arrived whole | Lost |
| --- | --- | --- |
| 0 ms after the first output | 0 | 5 |
| 40 ms | 0 | 5 |
| 80 ms | 0 | 5 |
| 120 ms | 5 | 0 |
| 200 ms | 5 | 0 |
| at `ESC[?2004h` | 5 | 0 |

`ESC[?2004h` came 113 to 193 ms after the first output. Input that comes
during the wait makes it longer.

## What follows

- A fixed delay would be a guess about the host's speed. `ESC[?2004h` is the
  sign, and xterm.js knows it as a mode.
- The app holds typed input until then. xterm.js's answers go out at once,
  for psmux waits for them.
- Without the sign, the input goes out ten seconds after the first output.
  That output is the Windows console's own, and psmux may still be starting.

Not measured: other versions of psmux and of Windows, and a slow connection.
