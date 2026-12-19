# Measurement: what Shift+Enter should send

As of 2026-12-19. The maintainer reported that Shift+Enter in a session sends
the message, where a native terminal starts a new line (`docs/stand.md`
point 26). xterm.js 6.0.0 encodes Enter as CR whether Shift is held or not,
so an agent sees a plain Enter. This report measures the two candidates for
Shift+Enter on the test hosts: `ESC CR` (the sequence Claude Code's own
`/terminal-setup` binds to Shift+Enter) and a line feed (`LF`, what Ctrl+J
sends).

**Result:** both start a new line in Claude Code and Codex. Elsewhere they
differ, and neither is harmless in every program. The maintainer chose
`ESC CR` everywhere on 2026-12-19. psmux 3.4.0 drops the ESC of an `ESC CR`
when other bytes come before it in the same write; the app therefore sends
`ESC CR` as an input of its own (finding 4).

## Setup

- **Hosts:**
  - **Linux VM, tmux 3.6:** Ubuntu 26.04.1, bash 5.3.9, nano 8.7.1, vi
    (vim.tiny), Claude Code 2.1.353, Codex 0.93.0.
  - **Linux VM, tmux 3.3a:** Debian 12, bash 5.2.15.
  - **Test Mac, tmux 3.8:** macOS 26.7.3 x86_64, tmux from MacPorts,
    zsh 5.9 in its emacs keymap, Claude Code 2.1.346.
  - **Windows test host:** a standard account, cmd as the SSH default
    shell, psmux 3.4.0, Windows PowerShell 5.1 with PSReadLine 2.0.0,
    Claude Code 2.1.346.
- **Path:** the measurement typed through a real client attached over
  `ssh -tt`, as the app attaches: `tmux -L <socket> attach -t <session>`
  with `TERM=xterm-256color`, and `psmux -L <namespace> attach -t "=<name>"`
  on Windows. It did not use the app's window.
- **Payloads:** each was one `printf` into the client's input, so one write.
  "Alone" below means the sequence was a write of its own, with the text
  before and after it in separate writes.
- **Isolation:** own sockets and namespaces (`abtest_20261219_se`) and
  throwaway folders. The servers, socket files, folders and editor files
  were removed afterwards. The sessions of other people on the tmux 3.6 VM
  were not touched.

The scripts and the captured screens are in
`fixtures/shift-enter-2026-12-19/`, with `<user>`, `<std>`, `<machine>` and
`<host>` for the accounts and machines.

## Results

1. **tmux passes all three sequences unchanged** (`bytes.txt`). A pane in
   raw mode read `78 1b 0d 79` for `x ESC CR y`, `78 0a 79` for `x LF y` and
   `78 0d 79` for `x CR y`. That holds on tmux 3.3a (escape-time 500), 3.6
   and 3.8 (escape-time 10), all with `extended-keys off`.
2. **Claude Code and Codex start a new line on both.**
   - **Claude Code:** `zeile eins ESC CR zeile zwei` left two lines in the
     prompt, unsent, on the tmux 3.6 VM, on the Mac (tmux 3.8) and on the
     Windows host (psmux). `LF` did the same on the tmux 3.6 VM.
   - **Codex:** the same for both sequences on the tmux 3.6 VM.
3. **Other programs differ** (each sequence sent alone):

   | Program | `ESC CR` | `LF` |
   | --- | --- | --- |
   | bash 5.3 (5.2 for `ESC CR`) | nothing: the line stays, nothing runs | runs the line, like Enter |
   | zsh 5.9 (Mac) | a second line in the same command; Enter runs both | not measured (zsh binds Ctrl+J to accept-line) |
   | nano 8.7.1 | "Unbindable key: M-^M"; the text stays | runs Justify, which reflows the paragraph; the next text lands on a new line |
   | vi (vim.tiny), insert mode | leaves insert mode; the next letters are not inserted (normal mode reads them as commands) | a new line |
   | PowerShell 5.1 under psmux | nothing: the line stays | not measured |
   | cmd under psmux | runs the line, like Enter | not measured |

   In bash, `ESC CR` is unbound, and emacs mode stays on (`set -o`).
   psmux hands `ESC CR` to a Windows program as Alt+Enter
   (`windows-psmux.txt`). PSReadLine 2.0.0 does nothing with Alt+Enter, and
   cmd treats it as Enter.
4. **psmux 3.4.0 drops the ESC of an `ESC CR` that follows other bytes of
   the same write.**
   A PowerShell script in a psmux pane recorded the console key events
   (`key-events.ps1`, `windows-psmux.txt`):
   - **Bytes before the ESC:** `f ESC CR` and `a ESC CR b` came out as
     `F, Enter` and `A, Enter, B`. That is a plain Enter, which in Claude
     Code would send the message.
   - **ESC first:** `ESC CR` and `ESC CR h` came out as `Alt+Enter` and
     `Alt+Enter, H`.
   - **Separate writes:** `m`, `ESC CR`, `n` with 50 ms between them gave
     `M, Alt+Enter, N`. With 10 ms gaps (five times) and 2 ms gaps (five
     times) it gave the same ten times out of ten.
   - **Without psmux:** over plain `ssh -tt`, `a ESC CR b` in one write gave
     `A, Alt+Enter, B`. So psmux drops the ESC, not sshd or the console.
   - **Other sequences after a letter:** `a ESC b` gave `A, Alt+B`, and
     `a ESC [A` gave `A, UpArrow`. Only `ESC CR` lost its ESC.

   Until now the app joined small inputs that waited behind a send still in
   flight, so `ESC CR` could follow a typed letter in one write. It now goes
   out as an input of its own, neither joined to the input before it nor to
   the input after it.
5. **Two harness effects, not caused by the sequences:**
   - **nano and vi with everything in one write:** when the text after the
     sequence came in the same write, it was lost in nano and the screen in
     vi stayed the same. Sent alone, as above, the text arrived.
   - **The `cho` in bash:** `echo A1 ESC CR echo B1` followed by Ctrl+C and
     a command in one write ended in "Command 'cho' not found". The same
     happened without any ESC (`b2` in `linux-tmux36.txt`). It comes from
     the Ctrl+C sent in the same write as the text after it. Sent
     separately (`b3`, `sh6`), bash stayed intact.

## The app's window

A debug build of this branch ran as an isolated instance on the Windows
development PC (WebView2), connected to the Windows test host. The key
events came over the Chrome DevTools Protocol (`Input.dispatchKeyEvent`),
each press right after the other (`app-window.txt`):
- **Shift+Enter after typed letters:** `a, b, Shift+Enter, c`, then
  `d, Shift+Enter`, then five times `e, f, g, Shift+Enter, h`. All seven
  Shift+Enter presses reached the psmux pane as Alt+Enter, none as a plain
  Enter.
- **Plain Enter** still arrived as Enter.
- **Claude Code** in a tile: "zeile eins", Shift+Enter and "zeile zwei"
  left two lines in the prompt, unsent.

The host key the instance had to trust was removed from the PC's
`known_hosts` afterwards, which is byte for byte as before.

## What the app does now

- **Shift+Enter** (main or numpad Enter, Shift only) sends `ESC CR` through
  the path of typed input. Alt, Meta or AltGr with it, and an input method
  composition, leave Enter to xterm.js; Ctrl+Shift+Enter stays an app chord
  and sends nothing, as before. xterm gets `false` for
  keydown, keypress and keyup alike, so its keypress path sends no CR.
- **`ESC CR` as its own input:** from Shift+Enter, and from xterm's own
  Alt+Enter, which sends the same bytes.
- **Settings → Shortcuts** lists Shift+Enter under "Inside a terminal".

## What stays open

- **Not measured:** a physical keyboard (the window check used CDP key
  events), WKWebView and Android, Codex on the Mac and on Windows,
  PowerShell 7, zsh with a vi keymap, fish, Apple silicon.
- **psmux can still join writes.** Separate sends arrived separately in
  every try here, but nothing stops a slow network or sshd from handing
  psmux two of them in one read. Then Shift+Enter acts as Enter, as it did
  before this change. The input typed before the terminal attached also
  goes out as one write.
- **psmux upstream:** the dropped ESC is a psmux bug that could be reported
  there; that is the maintainer's call.
- **Changes on the hosts:**
  - **Claude Code updated itself** from 2.1.346 to 2.1.353 on the Mac and
    for the Windows standard account when it started for this measurement.
  - **Trust entries:** the Claude runs left one trust entry each for a
    throwaway folder in the account's Claude Code settings, on the Mac, on
    the Windows host and on the tmux 3.6 VM. These stay, and so does the
    Claude Code project folder named after the throwaway folder on the
    tmux 3.6 VM.
  - **Codex:** its session file on the tmux 3.6 VM was removed.
