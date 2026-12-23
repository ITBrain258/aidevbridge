# Hand acceptance

What the automatic tests cannot check: questions of perception such as
colours, the mouse and bracketed paste, whether the window freezes under
sustained load, what happens on screen when the connection drops hard and when
it reconnects, and whether status and attention arrive correctly. Add to that
the real Windows clipboard, keyboard and scaling, standby and network changes,
screen readers and contrast themes. For these, a person has to sit in front of
the real window once.

The list stays short: only what `src-tauri/tests/acceptance_vm.rs` and the
frontend tests structurally cannot reach. Commands, sign-in branches, TOFU and
the session flow are covered by `acceptance_vm.rs`. The
[window run](../CONTRIBUTING.md#the-window-run) drives the app window by
itself: the lost connection and the reconnect of section 5 when the host
closes it, the status and the waiting lane, the moving and maximizing of tiles,
a changed host key and a restart. It does not judge how something looks, and
it does not cover the real clipboard, standby, the mouse with other programs,
or a network that goes away without a word.

## Prerequisites

- The release EXE (`npm run build:app`, then `target/release/aidevbridge.exe`)
  or `npm run tauri dev`. Both open a real WebView2 window, not a browser tab.
- A reachable test host with expendable test sessions. Do not end agent
  sessions that do real work. `192.0.2.10` (tmux 3.3a) and `192.0.2.20`
  (tmux 3.6) stand here and in the log for the project's two test VMs
  (placeholders per RFC 5737).
- For the connection loss (section 5), a way to cut the route to the VM for a
  short time, for example a firewall rule for its IP or disconnecting the VM's
  network adapter. Quitting the app is not a connection loss.
- For sections 5 and 6, a host with a key file or ssh-agent and no passphrase
  (it heals itself), and if possible a password host as well.
- For section 2, a host with `set -g mouse on` in `~/.tmux.conf`, for example
  192.0.2.20 (tmux 3.6), and a second Windows program to paste into, for
  example Notepad.
- Windows scaling at 100, 125 and 150 % (Settings → System → Display) for
  sections 1 and 2.
- To spare your own `settings.toml` and the socket `agentbridge`, start a
  debug build with `AIDEVBRIDGE_SETTINGS_DIR` and `AIDEVBRIDGE_TMUX_SOCKET`
  (UX spec §9.3). Such a test instance takes over no old settings, unless
  `AIDEVBRIDGE_LEGACY_SETTINGS_DIR` names an old test folder (absolute path,
  with a `settings.toml` in it as in `%APPDATA%\agentbridge\`). The release
  build ignores all three.

## Where to record the result

In the log at the end: one row per run with date, person and build (version
and commit from Settings → About, "Copy version info"; the brand in the foot
of the sidebar opens that section), each section marked passed or deviating.
A finding that blocks the release also goes into the open points of
[`docs/stand.md`](stand.md).

---

## 1. Colours and display

**What to do:** Under Settings → Appearance, switch through the six
themes (Graphite, Slate, Midnight, Mocha, Plum, Pine) and the seven
accents. The app has only dark variants and does not follow the Windows
theme. A theme brings its own accent and its own terminal colours; pick
another accent, change the theme and see that the accent stays, then click
the swatch with the dot and see that the next theme brings its own again.
In a shell, print the 16 colours once per theme. For each variant, look at
the sidebar, the tile grid, the terminal
text, the status pills, search matches (Ctrl+Shift+F), the TOFU prompt
(provoke it as in section 7) and the connection loss (section 5). Turn on a
Windows contrast theme once (Settings → Accessibility → Contrast themes). At
100, 125 and 150 % scaling, look at the terminal menu (right click),
Settings → Terminal, and the buttons, pills and chips.

**What you must see:** Text is readable on every background. The terminal
background and the xterm palette match the interface; no element stays stuck
in another variant. The small window on each theme card shows the colours
that theme then has. In every theme the 16 colours can be told apart and
read on the terminal background. Search matches can be made out in all 42
variants. Danger
buttons stay recognizable with a red accent too (warning symbol), and
"Connecting" does not look connected with a green accent either. In the
contrast theme the focus is drawn solid and the selection (tab, session,
colour swatch, theme card) dashed, both in the system colour Highlight;
the line of the sidebar handle stays visible. At every scaling the menu,
switches, steppers and segmented controls sit cleanly and uncut, and text
sits optically centred in buttons, pills and chips (E-10, `text-box-trim`).
Descenders (g, j, p, y) and brackets in host and session names, in the
directory tree and in the tile heads are complete; long names end with "…"
in the sidebar and in narrow tile heads (five or more tiles, three in a row).

**Where to record:** Column "Colours": the variants and scalings checked and
whether anything was unreadable or misaligned, with the screenshot path if one
was taken.

## 2. Mouse and clipboard

**What to do:**

- Focus a tile with a click; maximize a tile with its button and restore it.
- Select with the mouse in the terminal, copy with Ctrl+C and paste into
  Notepad; with no selection, press Ctrl+C in a running `sleep 100`. Paste
  text from Notepad into the terminal with Ctrl+V, Ctrl+Shift+V and
  Shift+Insert. Ctrl+Shift+C and Ctrl+Insert copy as well.
- Right-click in the terminal, work the menu with the arrow keys, Enter and
  Esc, and choose "Paste" once; open it once with the keyboard's menu key.
  Under Settings → Terminal, set "Right click" to "Copy/Paste", right-click
  once with and once without a selection, then set it back to "Menu".
- Turn on "Copy on select" and select. Then press the mouse button in the
  terminal, switch windows with Alt+Tab in the middle of the drag and release
  there.
- On the host with `mouse on`, drag without Shift, then with Shift.
- Type AltGr characters (`@ € \ { } [ ] | ~`) while a selection exists in the
  terminal.
- Minimize the window for over 30 s while an agent works; afterwards the
  display is right and the tile is there without a rebuild.
- Print a link with `echo https://example.org`, hover over it, click once,
  then click with Ctrl.
- Use the search (Ctrl+Shift+F): type, ↑ and ↓, "Aa", ✕; click the counter
  once, keep typing, press Enter and Esc; once in a narrow tile (five or more
  tiles, three in a row).
- Turn Ctrl+mouse wheel over a terminal notch by notch, zoom once with the
  touchpad; Ctrl+mouse wheel over the sidebar too.
- Drag the handle on the right edge of the sidebar to its stop and reset it
  with a double click, with so many hosts that the list scrolls.
- Try to select text in the lock strip of a tile and in the key folder hint
  in the host form.

**What you must see:**

- Every action responds at once and unambiguously. The selection looks as in
  any other terminal (one contiguous block, no cut-off lines).
- Ctrl+C with a selection copies, clears the selection and sends nothing to
  the terminal; without a selection it interrupts `sleep`. Pasting never asks
  for permission. Every copy shows "Copied" briefly in the tile head, and a
  screen reader (Narrator) announces it.
- Right-click never shows the browser menu, and on `mouse on` hosts no tmux
  menu on top of it; the menu appears although the app intercepts the right
  `mouseup`. At 100, 125 and 150 % it lies fully inside the window and shows
  a focus ring; the menu key opens it at a sensible place. "Copy/Paste"
  copies when there is a selection and pastes otherwise.
- Copy on select copies on release. After Alt+Tab in the middle of a drag the
  clipboard stays unchanged.
- `mouse on`: dragging selects in tmux, and on release the text is in the
  Windows clipboard. Shift+drag selects locally, and the menu there says
  "Shift+drag selects text while a program uses the mouse".
- On a host with `mouse on`, dragging selects in tmux and copies on release
  (chip "Copied"). A Ctrl+C right after that finds no selection in the
  terminal and goes to the shell as ^C (UX spec §6.1/§6.4). Judge whether
  that gets in the way in daily use.
- With a selection in place, the AltGr characters reach the terminal just the
  same; the typing itself triggers no new "Copied".
- The link shows the Windows tooltip "Ctrl+click to open"; a click without
  Ctrl does nothing, Ctrl+click opens the default browser.
- The search shows "n/m" or "No results"; after the click on the counter,
  typing, Enter and Esc still go to the search. The bar fits into the narrow
  tile.
- Ctrl+mouse wheel changes the font by exactly one step per notch, at 100,
  125 and 150 %; touchpad zoom works the same. The page itself never zooms,
  not over the sidebar either.
- The sidebar list scrolls. Dragging the handle selects no text, the pointer
  stays the double arrow (`col-resize`), and the line is easy to see on
  hover. The toolbar of each host stays on one line at 208 and 240 px, with
  and without a scrollbar.
- The lock strip cannot be selected, on purpose; the key folder hint can.

**Where to record:** Column "Mouse".

## 3. Bracketed Paste

**What to do:** Put multi-line text on the clipboard, for example a small
shell script of three or four lines, at least one of them indented. Paste it
with Ctrl+V into a running terminal, once into a plain shell (`bash`), once
into a program that handles bracketed paste itself (for example a Python
REPL, `nano` or `vim`). Once more through "Paste" in the right-click menu.

**What you must see:** The text arrives as one contiguous block and is not
run line by line. In the program with bracketed paste it does not upset the
editor's indentation and completion.

**Where to record:** Column "Bracketed Paste": which program, whether the text
arrived as a block.

## 4. Window minimized for more than 10 minutes under continuous output

**What to do:** Open a session and start continuous output that runs for at
least 10 minutes (for example `yes | pv -L 200k` or
`while true; do date; sleep 0.2; done`). Minimize the window, do not close
it, wait at least 10 minutes, then restore it.

**What you must see:** The app responds at once after the restore, without
freezing for several seconds; Windows never reports "Not responding" in the
meantime (you can check this in Task Manager). The terminal shows the current
state of the output. If the tile lost its channel while the window was
minimized, it shows "Reconnecting…" briefly after the restore and reattaches
with its history without a click; the lock strip "Disconnected" does not
appear. The memory of `aidevbridge.exe` and the WebView2 processes has not
grown several times over after the 10 minutes (a rough check of the
backpressure from design spec 2026-07-25 §9.1 under a real minimize).

**Where to record:** Column "Sustained load": memory before and after, whether
a freeze occurred.

## 5. Hard connection loss

**What to do:** On the host with a key file or ssh-agent, open a session, type
something, then cut the route to the VM hard. Not through "Disconnect" in the
interface; `acceptance_vm.rs` and `integration_commands.rs` cover that
intended path. Then keep typing in the terminal and leave the route cut for at
least five minutes. If you have one, repeat with the password host.

**What you must see:** The app does not freeze; other tiles and the sidebar
stay usable, no unhandled error dialog. The status pills show "As of HH:MM"
instead of the last value. Within a few seconds the quiet line
"Reconnecting live updates…" stands under the host row, not a box. After
about a minute without an answer at the latest (SSH keepalive every 15 s), it
says "Reconnecting…" there, and every tile of the host shows "Reconnecting…"
in its head instead of the lock strip; input is locked, and the terminal's
row count stays the same. The attempts run after 2, 5, 15, 30 and 60 s (each
±20 %). After the fifth failure the host shows "Connection failed" with
"Retry", and the tiles show the lock strip "Disconnected" with "Reconnect".
The password host does not try on its own: within a few seconds the box
"Live updates stopped" with "Restore updates" appears, and when the terminal
connection ends, "Connection failed" with "Retry" at once and the lock strip
on the tiles.

**Where to record:** Column "Connection loss": how long until "Reconnecting…"
and until the end of the attempts, whether the app stayed usable.

<a id="6-wiederverbinden"></a>
## 6. Reconnecting

**What to do:**

- Repeat section 5 and restore the route while the host shows
  "Reconnecting…"; click nothing. Once, bring the window to the foreground
  right after restoring the route.
- After the end of the attempts (section 5), restore the route and choose
  "Retry" in the sidebar or "Reconnect" in the tile. On the password host the
  first "Retry" shows the password field; enter the password and choose
  "Retry" again.
- Cut only the control: on the VM, end the sshd process of the control
  connection (as in section 9, step 6), once on the key or agent host, once
  on the password host.
- Send the computer into standby with open tiles for at least 10 minutes and
  wake it; once, switch the Wi-Fi or the VPN.
- On a connected password host, change a connection detail and choose "Save"
  while saving fails (for example with a read-only `settings.toml`;
  Settings → About shows the path). Then choose "Save" again without the
  protection.
- Work for at least one working day with running terminals.

**What you must see:**

- The key or agent host reconnects without a click, at the next attempt or at
  once when the window gets the focus or the network is back. Its tiles
  reattach with their history (scroll up: the old output is there, no line
  twice) and keep the focus. After the first successful query the pills show
  current values again; no restart of the app is needed.
- "Retry" and "Reconnect" give a working connection; creating a new session
  or opening an existing one succeeds. With a password or passphrase the
  matching prompt appears. A dead tile stays recognizable as lost or can be
  closed, and never looks alive without being so.
- Control only: on the key or agent host the line
  "Reconnecting live updates…" stands under the host row, not a box;
  terminals stay usable, and after a few seconds the values are current
  again. On the password host the box "Live updates stopped" with
  "Restore updates" appears.
- After standby and a network change the same without a click: connected, the
  history readable (M2 gate).
- The failed save names the file and the cause; connection and tiles stay
  untouched. At the second "Save" the host disconnects, keeps its tiles and
  asks for the password in the sidebar.
- Over the working day no connection message appears in the host row as long
  as the terminal runs.

**Where to record:** Column "Reconnecting".

## 7. Keyboard only, with TOFU

**What to do:** Put the mouse away. Connect the host with Tab and Enter,
provoke a TOFU prompt (remove the entry from a copy of `known_hosts`, never
from the original) and, with the prompt open, tab through the dialog.
Then switch between the tiles with Ctrl+Shift+1 to 9 and Ctrl+Shift+↑/↓, move
one with Ctrl+Shift+PageUp/PageDown, jump to the next waiting session with
Ctrl+Shift+A and open the settings with Ctrl+,: there the arrow keys, Home and
End change the section; toggle a switch once with Space and once with Enter.
Next:

- Ctrl+Shift+P: type, choose with ↑ and ↓, Enter. Ctrl+Shift+N, and in the
  dialog go with Tab over the up to five "Recent" entries.
- In the terminal, on a German keyboard, type `@ € \ { } [ ] | ~` with AltGr,
  then press Ctrl+= Ctrl+- and Ctrl+0, and last Ctrl+, (opens the settings;
  close them with Esc). Press Ctrl+= and Ctrl+- once with the focus in the
  sidebar too.
- Outside the terminal, also in an input field, press F5, Ctrl+R and
  Ctrl+Shift+R; in the terminal, Ctrl+R. If the keyboard has media keys for
  Back, Forward or Refresh, press them.
- Close the app and start it again.

**What you must see:** Behind the dialog no element gets the focus. Escape or
"Reject" closes it, and the focus returns to where it started. The shortcuts
reach the tile with that number, and no character appears in the terminal.
A switch changes exactly once per press. All AltGr characters reach the
terminal; Ctrl+= Ctrl+- Ctrl+0 and Ctrl+, produce no input there, Ctrl+= and
Ctrl+- change only the font of the terminals and never zoom the page, not
with the focus in the sidebar either. F5, Ctrl+R and Ctrl+Shift+R reload
nothing outside the terminal; in the terminal Ctrl+R starts the reverse
search of the shell. Media keys trigger nothing. Note whether the five
"Recent" entries get in the way as separate tab stops. After the restart,
window size and position are as before, key and agent hosts connect, their
tiles come back, and password hosts stay offline.

**Where to record:** Column "Keyboard".

## 8. Status and attention

**What to do:** On the test host, start one expendable session each with
Claude Code and Codex by hand (Grok not for now, decision of 2026-10-23), set
up to ask before they act as in section 9, and let each agent work once, wait
for an approval and rest; at least one of them on a host with tmux 3.6
(192.0.2.20). Put the window in the background now and then. Collapse a host
with a waiting session in the sidebar, at 208 and 240 px width. Finally, end
an agent and close a pane.

**What you must see:** The pill in the session row and in the tile head shows
Busy, Waiting and Idle with shape and word, and the tooltip names the reason.
Only "Waiting" is tinted (and "Ended"); "Busy" carries blue dots, "Idle" a
grey diamond, both on a neutral surface. The row of the focused tile shows
the sign of its status to the left of its buttons. On tmux 3.6 the session
opens without delay, accepts input and shows a status instead of "Unknown".
After the agent ends it says "Unknown", after the pane ends "Ended". The
window title counts the waiting sessions, at the first wait the taskbar
flashes a few times, and Ctrl+Shift+A jumps there. The collapsed host shows
"1 waiting" in place of the state pill, and its name stays readable next to
it. The session list does not change by itself while this happens; only a
session started elsewhere, for example on the phone, appears in it within
about 12 seconds. At the
top of the sidebar the waiting lane, a card with the head "Waiting for you"
and the number of waiting sessions, lists the waiting sessions, oldest first,
with wait time and reason; it opens no tile by itself. At 208 px width only
the shortcut Ctrl+Shift+A is missing from the head; title and number stay.
With two hosts expanded, each shows its toolbar, and "New session",
"Reload sessions" and "Disconnect" act on their own host without one of its
rows being clicked first. "Disconnect" has a green border and green text
while the host shows "Online", and only then: while "Connecting…" the button
already says "Disconnect" but does not light up, and "Connect" is a quiet
button.

**Where to record:** Column "Status": agent and version, which states arrived
correctly.

<a id="9-m1-tor"></a>
## 9. M1 gate

Once before the tag `v0.2.0`, with two people: one at the window, one on the
VMs over SSH (only watching, except in step 6). The conditions are in the
[MVP spec](specs/2026-09-05-mvp-und-statuspunkt-design.md) §3.4 with the
addenda of 2026-09-13 and 2026-09-14, for the grid (steps 3, 4 and 10 to 12)
in the [grid spec](specs/2026-10-19-dynamisches-raster-design.md) §10.2. Last
measured on 2026-10-23: Claude Code 2.1.309, Codex 0.163.0 and 0.164.0
([measurement](messungen/messung-2026-10-23-agentversionen.md)); step 1
records the versions on the day of the gate. Grok is not part of the gate for
now (the maintainer's decision of 2026-10-23). API errors cannot be triggered
at the window; for them the error measurements of 2026-09-12 apply (not in
the public repository).

**Preparation**

- A fresh release EXE from the current `main`; version and commit from the
  sidebar into the log.
- Connect both VMs: `192.0.2.10` (tmux 3.3a) and `192.0.2.20` (tmux 3.6).
- For step 10, add a third host entry: `192.0.2.20` a second time under the
  name `m1-drei` (the app asks whether a second entry for the same connection
  is wanted), with a key or ssh-agent; a password host would stay offline at
  the restart in step 10. Connect the entry only in step 10: it shares the
  tmux server with `192.0.2.20`, and once connected it would show the same
  sessions a second time and count waiting sessions twice.
- Keep a clock with seconds in view, for example the taskbar clock
  (Settings → Personalization → Taskbar).
- Create thirteen sessions through "New session", working directory `/tmp`,
  and start the agent by hand in the agent sessions. Each new session opens a
  tile; if "New session" shows the limit notice instead of the dialog, close
  tiles first:

  | Host | Flood | Agents |
  |---|---|---|
  | 192.0.2.10 | `m1-f1`, `m1-f2` | `m1-claude1` (`claude`), `m1-codex1` (`codex`) |
  | 192.0.2.20 | `m1-f3` to `m1-f9` | `m1-claude2` (`claude`), `m1-codex` (`codex`) |

  `m1-f5` is `m1-drei`'s own session: it lives on the same tmux server,
  but it is opened only in step 10 and only through `m1-drei`. `m1-f6` to
  `m1-f9` are needed only from step 10: with them 192.0.2.20 shows eight
  tiles.

  Start the agents so that they ask before they act: `claude --permission-mode
  default` and `codex -a on-request`. An auto mode approves commands by
  itself, and there is nothing to wait for.
- Before step 3, close all other tiles; after that, every click opens one
  more tile.

**Steps**

1. **Claude states.** In `m1-claude1`: "Run
   `sleep 20 && touch /tmp/m1-probe && echo fertig` with Bash."
   Approve. Then refuse the same request with "No", approve it a third time
   and press Esc during the work. (Without `touch`, Claude Code 2.1.309 runs
   the command without asking.)
   Expected: Busy while thinking, Waiting at every approval, Busy during
   `sleep`, Idle after the end, after "No" and after Esc. The pill in the
   session row and in the tile head the same, and the tooltip names the
   reason. Over SSH, `claude agents --json` and the pane content are recorded
   with timestamps; from them follows the signal delay of the agent, separate
   from the app.
2. **Approval with the tile closed.** In `m1-claude1`: "Run these one at a
   time with Bash: `sleep 15 && touch /tmp/m1-a`,
   `sleep 15 && touch /tmp/m1-b`, `touch /tmp/m1-c`." Give the first
   approval, close the tile, put the window in the background.
   Expected: at the second approval the session row shows Waiting, the window
   title counts it, the taskbar flashes a few times, Ctrl+Shift+A jumps there.
   Approve, close the tile again; at the third approval the same.
3. **BEL and resize.** In `m1-f1`: `printf '\a'`. In `m1-f2`:
   `bash -c 'trap "echo WINCH" WINCH; while :; do sleep 1 & wait $!; done'`
   (in the interactive shell itself `sleep` would run as a foreground group of
   its own, and the signal would never arrive). Only `m1-f1` and `m1-f2` are
   open. Switch between the tiles with Ctrl+Shift+1 and 2 and by click, then
   maximize `m1-f2` and restore it, then open `m1-f3` and close it again.
   Expected: BEL changes no status. On switching, no "WINCH" appears in
   `m1-f2`; one each on maximizing, on restoring, and on opening and closing
   `m1-f3`, because the size of the tile changes then (grid spec 2026-10-19
   §4.5). Then end the loop with Ctrl+C.
4. **Four flooding tiles.** In `m1-claude2`: "Write a 40-line poem about
   lighthouses and save it as `/tmp/m1-gedicht.txt`."
   Right after that, open `m1-f3` and `m1-f4` by click (`m1-f1` and `m1-f2`
   are still open from step 3) and start `yes` in all four flood tiles.
   Expected: the session row of `m1-claude2` jumps to Waiting and stands at
   the top of the waiting lane as soon as Claude asks for approval; note the
   time to the second. Over SSH it is compared with the time from
   `claude agents --json`, with the clock offset of the VMs taken out.
   Target: within 4 s. The window stays usable. Then end `yes` in all four
   tiles with Ctrl+C and answer Claude with "No".
5. **Codex.** Give `m1-codex1` and `m1-codex` a small task each, in
   `m1-codex` one that needs approval: "Create `/var/tmp/m1-codex-probe.txt`
   with the content ok, with a single shell command." If available, briefly
   start `opencode` or `agy` in a flood session.
   Expected: Codex Unknown before the first task, Busy during the work,
   Waiting at the approval, Idle after that; `opencode` and `agy` Unknown
   with a reason.
6. **Control failure.** Over SSH, the sshd process of the app's control
   connection on 192.0.2.20 is ended on purpose; it is shown to the person at
   the window first.
   Expected: the pills of the host show "As of hh:mm", list and terminals
   stay, typing in a tile still works. With a key or ssh-agent only the quiet
   line "Reconnecting live updates…" stands under the host row, not a box;
   without a click the control is back after a few seconds, and after the
   first query the values are right again. Only after five failed attempts,
   and at once on a password host, does the box "Live updates stopped" with
   "Restore updates" appear.
7. **Recreated under the same name.** In `m1-f3`:
   `tmux -L agentbridge kill-session -t m1-f4 && tmux -L agentbridge new-session -d -s m1-f4`.
   Expected: the tile of `m1-f4` does not live on: lock strip
   "This session has ended on the host", without Reconnect, no tmux client on
   the new session. The old row `m1-f4` shows Ended until the list is read again,
   which happens by itself: at once for the entry of the tile, after the
   channel loss, and within about 12 seconds for another entry of the same
   host. Then `m1-f4` stands there as a new session, without the old status.
8. **Restart.** In `m1-claude1`, end Claude with `/exit`, then start `claude`
   again. End the shell in `m1-f1` with `exit`. Close the app, start it again
   and connect both hosts.
   Expected: Unknown after ending, Idle after the restart, Ended for `m1-f1`;
   after the app restart the status is back.
9. **No monitoring process.** Over SSH, during the run and after
   "Disconnect", `ps` on both hosts checks that no process of the app stays on
   the VM between the queries and after disconnecting.
10. **Nine tiles.** Connect both hosts and the entry `m1-drei` and close all
    open tiles. On 192.0.2.20 open eight tiles: `m1-f3`, `m1-f4`, `m1-f6` to
    `m1-f9`, `m1-claude2` and `m1-codex`; and `m1-f5` through `m1-drei`.
    Restart the app (connect a password host by hand after that; its tiles
    then appear in their place).
    Expected: all nine open in their order, no refusal, no "Capacity", no
    tile closes. Of the eight tiles of 192.0.2.20 at most four open at once;
    the others show "Opening…" briefly until their turn comes. A click on
    `m1-f5` in the list of 192.0.2.20, the ninth tile of this host, shows the
    notice at the per-host limit ("… already shows 8 terminals, the limit per
    host."); a tenth choice on another entry (for example `m1-codex` through
    `m1-drei`) shows the one at the total limit ("9 terminals are open, the
    limit."). Both neutral, nothing closes.
11. **Swap and maximize.** In two tiles of the same size start
    `bash -c 'trap "echo WINCH" WINCH; while :; do sleep 1 & wait $!; done'`
    (see step 3), swap the two by dragging the head, then maximize a tile and
    bring it back. Over SSH, before and after the swap, the VMs run
    `tmux -L agentbridge list-clients -F '#{client_tty} #{client_created}'`.
    Expected: on the swap no "WINCH" appears in either of the two (no
    `resize_terminal`), and `list-clients` shows the same clients before and
    after the swap (no new `open_terminal`); maximizing and bringing back
    without "Capacity".
12. **M2 wake-up with nine tiles, eight of them on one host.** Put the laptop
    into standby for 10 minutes, with the nine tiles from step 10 (eight on
    192.0.2.20, one through `m1-drei`).
    Expected: all tiles reattach, without a lock strip and without
    "Capacity"; while the tiles of 192.0.2.20 attach one after another, the
    waiting ones briefly show "Reconnecting…" or "Opening…".

Finally, end the `m1-*` sessions through "End session…", then remove the
entry `m1-drei` and delete the probe files (`/tmp/m1-*`,
`/var/tmp/m1-codex-probe.txt`).

| Step | Result | Note |
|---|---|---|
| Date, build, versions (Claude, Codex, tmux) | | |
| 1 Claude states | | |
| 2 Closed tile | | |
| 3 BEL and resize | | |
| 4 Four flooding tiles | | |
| 5 Codex | | |
| 6 Control failure | | |
| 7 Recreated under the same name | | |
| 8 Restart | | |
| 9 No monitoring process | | |
| 10 Nine tiles | | |
| 11 Swap and maximize | | |
| 12 M2 wake-up | | |

<a id="10-änderungen-aus-dem-code-review-vom-2610"></a>
## 10. Changes from the code review of 2026-10-26

Once before the next tag, on the build with all changes from the
[implementation plan](plans/2026-10-26-review-umsetzung.md). What tests do not
show: the console with real permissions and a real CSP, input while a
terminal opens, the messages at the window, and two windows on one
`settings.toml`.

**Preparation**

- For step 1, a debug build with the frontend embedded:
  `npm run tauri build -- --debug --no-bundle`. It uses `csp`, not `devCsp`,
  and opens the devtools by itself. For the other steps, the release package
  from `npm run build:windows`, except where the test instance is required
  (last bullet).
- A test host with tmux 3.3a or 3.6, for example 192.0.2.20, with a key or
  ssh-agent. For step 3, a session with an agent that asks before it acts
  (see section 9), and a host with noticeable latency.
- For steps 6 and 7 and the optional part of step 10, a test instance with
  its own `AIDEVBRIDGE_SETTINGS_DIR` (absolute path, see Prerequisites), so
  that your own `settings.toml` stays untouched. The test instance must be a
  debug build, for example the one from step 1: the release build ignores
  `AIDEVBRIDGE_SETTINGS_DIR` (`settings_dir_override` in
  `src-tauri/src/settings.rs`) and would write the test hosts into the real
  `settings.toml`.

**Steps**

1. **Permissions and CSP.** In the debug build with the console open: open a
   terminal with WebGL and type, use the search, change the colour theme,
   open and close all dialogs (Add host, Edit host, New session, Settings),
   answer a TOFU prompt, use "Choose file…" in the authentication menu for a
   key file, open a link with Ctrl+click, then close tiles and dialogs.
   Ctrl+Shift+I closes and opens the devtools.
   Expected: no CSP violation, no "not allowed", no unhandled rejection in the
   console.
2. **Title and taskbar.** Let a session become waiting while the window has
   no focus.
   Expected: the window title reads "(1) aidevbridge", the taskbar flashes
   a few times, and the focus ends the flashing early; when nobody waits any
   more, the title reads "aidevbridge" again.
3. **Input while opening.** On the host with latency, open a session and at
   once type `echo hallo` and Enter; once use the emoji panel (Win+.) or an
   IME while the tile opens. Right after another click, paste a multi-line
   text, for example the two lines `echo eins` and `echo zwei`, once with
   Ctrl+V and once through the right click. After attaching, paste more than
   64 KiB. Then open a waiting Claude session from the waiting lane and type
   at once.
   Expected: every typed character arrives exactly once, in the typed order.
   A paste before attaching does not arrive, and none of its lines runs;
   after attaching, the shell pastes the same text as a block without running
   it. The large paste arrives complete. From the waiting lane the keys land
   in the prompt of the agent after the redraw. This case is the maintainer's
   veto point (U5): if the buffered input gets in the way there, the
   maintainer decides whether it stays.
4. **Refused agent signature** (only with suitable hardware). Empty the agent
   (`ssh-add -D`), load only a FIDO key (sk-ed25519), connect with sign-in
   through the agent and do not touch the key; alternatively, on macOS, only
   `ssh-add -c <key>` and refuse the confirmation.
   Expected: "Secure signing failed. Try again or choose another
   authentication method." instead of "Host not reachable…" and no further
   confirmation prompt. Second case (since 0.2.7): also load a second key,
   authorized on the host, without confirmation; after the refused first
   signature the app signs in with the second one.
   Counter-check: with a confirmed signature the host connects, and an
   unreachable host still reports "Host not reachable".
5. **Host names.** In the host dialog, save `user@host`, `a b` and `*` as host
   names one after another, then change an existing host to `user@host`.
   Expected: each time "This host name can't be used. Enter only the host
   name or address, without a user name, spaces or any of , * ? ! [ ] | @ #
   / or backslash."; nothing is saved, the old entry stays, and
   `~/.ssh/known_hosts` is unchanged. A DNS name, an IPv4 and an IPv6 address
   (also link-local with `%<interface>`) connect as before.
6. **Saving and two windows.** Drag the sidebar and zoom with Ctrl+mouse
   wheel. Then start the test instance twice, add host X in one and host Y in
   the other, quit both and start one again.
   Expected: dragging and zooming without stutter. Both hosts are there, and
   there is no `settings.toml.*.tmp` in the folder of the `settings.toml`.
7. **ssh_config.** In the test instance without hosts, create a
   `~/.ssh/config` with an `IdentityFile` in quotes whose path contains a
   space (for example `"C:\Users\Max Muster\.ssh\id_ed25519"`), a line with
   two patterns (`Host lab1 lab2`) and a `Match` block after it, and open the
   first run.
   Expected: suggestions for `lab1` and `lab2`; the values from the `Match`
   block end up with none of the hosts before it; the suggestion with the
   path connects.
8. **`#` in the start folder.** On the host, run `mkdir -p ~/C#Project` and
   create a new session there. Optionally also
   `mkdir '/tmp/#(cd;touch zz_cwd_marker)'` and a session there.
   Expected: `pwd` shows `…/C#Project` or exactly the second folder, and
   `ls ~/zz_cwd_marker` finds nothing.
9. **Rekey.** Keep a session open for several hours or more than 1 GB of
   output. Optional; a loopback test covers the rekey with the same key.
   Expected: the connection holds, input and output keep running.
10. **Smoke test.** Connect, a list with own sessions and "tmux sessions",
    open a session of the default socket, an error banner with
    "Copy details" and "Dismiss", let the host reconnect, many openings on one
    host up to the capacity notice. Optionally, in the test instance, add a
    host with the display name `a{message}`, make `settings.toml` read-only
    and remove the host.
    Expected: everything as before, the tiles reattach after the reconnect;
    the message reads "Could not remove 'a{message}': …" with the name
    verbatim.
11. **CI and release.** After the push: CI green on Windows, Ubuntu and
    macOS, the workflow "Audit" green. Before the next tag, start
    `packages.yml` once by hand with **release**. At the tag: the run replaces
    no file, the build provenance step shows one attestation per attached
    file, and
    `gh attestation verify <file> --repo ITBrain258/aidevbridge --signer-workflow ITBrain258/aidevbridge/.github/workflows/packages.yml --source-ref refs/tags/v<version>`
    reports "Verification succeeded!" for the ZIP and the DMG.
12. **License pages.** In the folder `licenses` of the ZIP, the installer and
    the app.
    Expected: `crypto-bigint-0.7.10-LICENSE-MIT.txt`,
    `ctutils-0.4.6-LICENSE-MIT.txt` and `tokio-1.53.3-LICENSE.txt` are there,
    and `index.html` names these versions.

On macOS, once a Mac is available: Web Inspector without CSP errors,
ssh-agent through `SSH_AUTH_SOCK`, Dock and window title, saving without
stutter.

| Step | Result | Note |
|---|---|---|
| Date, build, test host (tmux) | | |
| 1 Permissions and CSP | | |
| 2 Title and taskbar | | |
| 3 Input while opening (U5) | | |
| 4 Refused agent signature | | |
| 5 Host names | | |
| 6 Saving and two windows | | |
| 7 ssh_config | | |
| 8 `#` in the start folder | | |
| 9 Rekey | | |
| 10 Smoke test | | |
| 11 CI and release | | |
| 12 License pages | | |
| macOS | | |

<a id="11-änderungen-aus-dem-code-review-vom-0311"></a>
## 11. Changes from the code review of 2026-11-03

Once on the packages of 0.2.7, which carry these changes (they shipped first
in 0.2.6, summary under 0.2.6 in the [changelog](../CHANGELOG.md)); the
maintainer approved the release before this acceptance. What tests do not
show: the banner at the real window, typing over a real connection, what tmux
really passes on with `set-clipboard on` and `allow-passthrough on`, and where
macOS stores the data of the app. A test with faked time covers the cap of the
poll interval when the clock is set back; at the window you would hit the case
only by chance, because the clock would have to jump exactly during a query.

**Preparation**

- The test instance from §10 (debug build with its own
  `AIDEVBRIDGE_SETTINGS_DIR`), here also with its own
  `AIDEVBRIDGE_TMUX_SOCKET`, so that step 3 changes only the test socket.
- A test host with tmux 3.3a or 3.6, for example 192.0.2.20, with a key or
  ssh-agent and at least ten expendable sessions; for step 2 the host with
  noticeable latency from §10.

**Steps**

1. **An error under a notice.** Open nine tiles (or eight on one host). Then
   produce an error banner as in the optional part of §10 step 10: add
   another host without a tile, make `settings.toml` read-only and remove this
   host. After that, click another session that is not shown yet, so that the
   limit notice appears. Do this three times, and close the notice a
   different way each time: wait 6 s, click into a tile, "Dismiss" on the
   notice. Finally remove the write protection.
   Expected: the limit notice replaces the error while it is shown. When it
   closes, the error is back (for example "Could not remove …"), together
   with "Copy details". Only "Dismiss" on the error closes the banner.
2. **Typing over latency.** On the host with noticeable latency, hold a key
   down in a shell for two seconds and type a sentence fast; for comparison,
   the same with `ssh` in Windows Terminal.
   Expected: the characters appear as evenly as with OpenSSH, not in bursts
   per packet round trip.
3. **OSC 52 from programs.** Checks the new description in `SECURITY.md` and
   `guide/limits.md`; the app itself does not change here. On the host,
   `tmux -L <test-socket> show -s set-clipboard` first shows `external`. In
   Notepad, copy the word `vorher`. In a tile of the test instance, run
   `printf '\033]52;c;%s\a' "$(printf hallo | base64)"` and paste in
   Notepad. Then set `tmux -L <test-socket> set -g set-clipboard on` on the
   host and repeat the command with the focus on the window. Copy `vorher`
   once more and start the command with `sleep 5;` in front of it while
   another window is in the foreground. Then reset with
   `tmux -L <test-socket> set -g set-clipboard external` and, with the focus,
   check the version wrapped in tmux's passthrough:
   `printf '\033Ptmux;\033\033]52;c;%s\a\033\\' "$(printf hallo | base64)"`,
   once with `allow-passthrough off`
   (`tmux -L <test-socket> show -gw allow-passthrough`), once after
   `tmux -L <test-socket> set -g allow-passthrough on`, each time after a
   freshly copied `vorher`. Finally,
   `tmux -L <test-socket> set -g allow-passthrough off`. If you have a host
   with tmux 3.2a (Ubuntu 22.04), you can check the wrapped version there
   with `set-clipboard off` too.
   Expected: with `external`, `vorher` stays in the clipboard. With `on`,
   `hallo` is in it when the window has the focus, and without the focus
   `vorher` stays; the app never asks for permission. The wrapped version
   leaves `vorher` in place with `allow-passthrough off` and puts `hallo` in
   with `allow-passthrough on` despite `external`, on tmux 3.2a also with
   `set-clipboard off`. If that differs, the description is wrong.
4. **CI.** In the pull request of the branch, then in `main`.
   Expected: the workflow "Vendored russh" runs, because the pull request
   contains its file, and is green, as is CI with the job `licenses`. The
   pull request template applies only from `main`: a new pull request after
   the merge gets it as its description.
5. **Storage locations on macOS**, once a Mac is available. `PRIVACY.md`
   says "The app stores nothing anywhere else"; for macOS that is measured
   only after a start without a connection, in CI on Apple silicon and Intel
   (2026-11-05, PR #31), not with connections and use. On a Mac without an
   earlier installation (or after deleting the folders from `PRIVACY.md`),
   install the DMG of the pull request (preview from `packages.yml`), start
   the app for the first time, add a host, open a terminal, move the window
   and quit the app. Then run
   `ls -d ~/Library/*/io.github.itbrain258.aidevbridge*` and look
   explicitly for
   `~/Library/Preferences/io.github.itbrain258.aidevbridge.plist`,
   `~/Library/Saved Application State/io.github.itbrain258.aidevbridge.savedState`
   and `~/Library/HTTPStorages/io.github.itbrain258.aidevbridge`.
   Expected: only the locations from `PRIVACY.md` (`Application Support`,
   `WebKit`, `Caches`) and `~/.ssh/known_hosts`. If another one shows up,
   bring `PRIVACY.md`, `SECURITY.md` and `guide/data.md` up to date together,
   with the location and the way to delete it.

| Step | Result | Note |
|---|---|---|
| Date, build, test host (tmux) | | |
| 1 An error under a notice | | |
| 2 Typing over latency | | |
| 3 OSC 52 from programs | | |
| 4 CI | | |
| 5 Storage locations on macOS | | |

## 12. Combined list: first run, sidebar and status display

Everything from the specs of 2026-11-14 and 2026-11-15 that is still open at
the window, in one list and ordered by risk: first the new first run (never
run against a real host yet, and it asks for keys and passwords), then the
places from 0.3.5 where a click could hit the wrong host or a waiting agent
could be missed, last display and reading aloud. So far all of this has been
checked only in the headless browser against sample data
([status](stand.md), points 17 to 19). The blocks can be accepted one by one;
if you have little time, take A and B.

The older sections 1 to 11 stay as they are. Block E names what is still
open from them and from point 7 of the status.

**Preparation**

- A build that carries the first run: 0.3.6 or a debug build of `main` after
  pull request #61.
- For block A, an instance without saved hosts: a debug build with its own
  `AIDEVBRIDGE_SETTINGS_DIR` (see Prerequisites), and a test host that is not
  in `~/.ssh/known_hosts` yet. If it is already there, the host key prompt
  does not appear; `ssh-keygen -R <host>` removes it. Since Z3.8
  (2026-12-19) the desktop app removes a changed key itself ("Remove old
  key" in the notice); this block still needs a host the file does not know
  at all.
- For A2, a host without tmux on which tmux can be installed afterwards, for
  example a fresh VM or a container with sshd. Do not remove tmux on a host
  with running sessions.
- For A3, a key that is not in `authorized_keys` on the test host, once as a
  file and once as the only key in the ssh-agent.
- For A5 and A6, the host from A2 or a dedicated test account whose
  `~/.bashrc` can be changed safely. Not the account your own sessions run
  under: as long as the line is there, it disturbs every app there, and `scp`
  and `rsync` too.
- For block B, two connected hosts with expendable sessions, among them at
  least six with a waiting agent (or staged, as in section 8), and a running
  agent that switches between working and waiting.
- For block C, an Android phone and, if available, a tablet with the APK of
  the same build.
- For block D, Windows scaling at 100, 125 and 150 %, a Windows contrast
  theme and Narrator.

**A. First run (new, first-run spec 2026-11-15 §10)**

1. **First start against a real host.** Start the instance without hosts,
   press "Connect …" under "Suggested hosts" or enter the host through
   "Add a host manually".
   Expected: the host key prompt shows the sentence "This is expected the
   first time you connect …" under the fingerprint. After accepting, it shows
   "Checking …", then "… is ready" with three lines (tmux, base64, socket
   folder). "Save host" puts the host into the sidebar, and "New session"
   under it opens the first session.
2. **"Check again" after installing tmux.** Connect to the host without tmux,
   install tmux on the host, then "Check again".
   Expected: before, it says "… is not ready yet", "Check again" has the
   focus, "Save host" is missing. After, it says "… is ready", without a new
   connection and without asking again for a passphrase or password.
3. **A key the host does not accept.** Connect once with the key file, once
   with the ssh-agent.
   Expected: with the file "The server didn't accept this key for this user.
   …", with ssh-agent "The server didn't accept any key from ssh-agent for
   this user. …". Neither message claims that the host is unreachable.
4. **"Edit details" after a typed password.** On a suggestion without a key
   that ssh-agent cannot sign in, type a wrong password into the field
   "Or enter the password for …", connect, then choose "Edit details" on the
   error message.
   Expected: the form carries host, user and port of the suggestion. There is
   no password in it, and "Password" is not chosen as the authentication
   method.

5. **The shell writes to standard output.** Put `echo hello` as the first
   line into the `~/.bashrc` of the test account (`ssh <host> true` then
   prints `hello`). Connect once with the instance without hosts, and once
   choose "Reload sessions" on a host that is already saved. Then remove the
   line and choose "Check again" (first run) or "Retry" (saved host).
   Expected: the host check stops with "Cannot continue: this host's shell
   prints text before every SSH command (it starts with "hello") …". In the
   sidebar, instead of the list, it says "This host's shell prints text on
   every SSH command …". After the removal both run through.
   As long as the line is there, do not press "New session": the session is
   created, and the app cannot show it (measured at the command cores on
   2026-11-16,
   [measurement](messungen/messung-2026-11-16-shell-ausgabe-und-listenfrist.md)).
6. **The shell writes only to standard error.** The same place with
   `echo warn >&2`. Then remove the line.
   Expected: the host check runs through. The sessions are in the list with
   their names, their status is "Unknown", and the tooltip names the shell as
   the reason. Measured at the command cores on 2026-11-16 (the same
   measurement): such a session can be opened and ended; "New session" and
   ending the last session report an unconfirmed outcome although both
   happen; a host without a session shows the notice about the shell instead
   of an empty list. Note what the window makes of this.

**B. The right host and the waiting agent (0.3.5, both specs of 2026-11-14)**

1. **Toolbars with several expanded hosts.** Expand two hosts and focus a
   tile of one of them. On the other, without clicking one of its rows first:
   "Reload sessions", "New session" and, through `⋯`, "Disconnect". Once with
   the mouse, once with the keyboard (Tab into the bar, arrow keys).
   Expected: every action hits the host on whose bar it was triggered. The
   other one stays connected and keeps its tiles.
2. **Status with running agents.** Let an agent work, ask and finish.
   Expected: the change between Busy, Waiting and Idle can be seen at a
   glance in the list and in the tile head, also in a narrow tile that shows
   only the sign.
3. **Collapsed sidebar.** Collapse the sidebar, then disconnect a host and
   bring a session to waiting.
   Expected: both appear in the icon rail. The tooltips are readable.
4. **Waiting lane.** Drag the sidebar to 208, 240 and 320 px; let more than
   five sessions wait.
   Expected: the head of the lane stays readable at every width, and from the
   sixth waiting session on it says "+n more".
5. **Backgrounds with live tiles.** Under Appearance, switch through the four
   new backgrounds while tiles show output and one of them is scrolled and
   has a selection.
   Expected: the tiles do not change their size; scroll position and
   selection stay.

**C. Phone and tablet**

1. **First session by finger.** On the phone, save a host fresh and tap
   "New session" under it.
   Expected: the button can be hit with a finger, and the dialog opens for
   this host.
2. **Tablet, not compact.** Open the app on the tablet in landscape.
   Expected: the icon rail stands next to the touch bar, and neither covers
   the other.

**D. Display and reading aloud**

1. **Scaling 100, 125 and 150 %.**
   Expected: the shapes on the corners of the initials in the icon rail and
   the signs in the pills are sharp; the brand in the sidebar foot and the
   number in the head of the waiting lane are centred.
2. **Windows contrast theme.**
   Expected: the host of the focused tile has a dashed outline; the brand, the
   waiting counter, the pills and the head of the lane are readable without
   their fills. Known and not a finding: filled signs drop out, so in the row
   of the focused tile only "Idle" and "Unknown" stay visible.
3. **Narrator.** Go through the first run, the sidebar and Appearance.
   Expected: read aloud are the sentence of the host key prompt, the heading
   with the result of the host check, the sentence under "Show tmux
   sessions", the names of the buttons in the icon rail, the switches under
   Appearance, the status in the row of the focused tile, and the head of the
   waiting lane. Under Appearance, each theme is read with the accent it
   brings ("Mocha", then "Accent color: Orange"), and each swatch with its
   name; the theme's own says "(theme default)".

**E. Still open from the older sections**

No new step, only the pointer, so that nothing is listed twice:

- Sections 1 to 8 at the real window: real keyboard, right click, scaling on
  the real screen, standby and network change, the colour themes; and
  sections 10 and 11.
- From the UI v2 gate: WebGL under 10 minutes of flooding (section 4),
  keyboard in the fingerprint and session dialogs (section 7). The density
  with twenty sessions under four hosts has been given up as a goal (status,
  point 18).
- The second computer: installation from the README only, sign-in with
  `id_rsa`, ed25519 and password, a session started by hand with status,
  uninstallation.

| Step | Result | Note |
|---|---|---|
| Date, build, test hosts (tmux), device | | |
| A1 First start | | |
| A2 Check again | | |
| A3 Refused key | | |
| A4 Edit details | | |
| A5 Shell writes to standard output | | |
| A6 Shell writes to standard error | | |
| B1 Toolbars | | |
| B2 Status with running agents | | |
| B3 Collapsed sidebar | | |
| B4 Waiting lane | | |
| B5 Backgrounds | | |
| C1 First session on the phone | | |
| C2 Tablet | | |
| D1 Scaling | | |
| D2 Contrast theme | | |
| D3 Narrator | | |

---

## Log

| Date | Person | Build | Colours | Mouse | Bracketed Paste | Sustained load | Connection loss | Reconnecting | Keyboard | Status | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-10-12 | automated run (window acceptance over CDP, not a hand acceptance) | 0.1.2, debug build of 2026-10-12 (code after the last round of fixes) | partly: 125 % on the real screen, 100/150 % emulated; contrast mode (emulated) and full descenders passed; 14 themes not checked | partly: Shift+drag + Ctrl+C puts the text into the Windows clipboard (read with PowerShell) and sends no ^C; dragging also copies into the Windows clipboard through tmux, with "Copied"; right click not checked | passed: Ctrl+V and Shift+Insert paste bracketed, also text from the Windows clipboard (set with PowerShell); nothing run | not checked | not checked | partly: a restart restores host, tile with history, layout and sidebar; a session that no longer exists gives an empty place without a banner; real standby not checked | partly: Ctrl+Shift+P/N, Ctrl+",", Ctrl+=/0, F5 outside the terminal passed; AltGr characters `@ € \ { [ ] } \| ~` with a selection in place (as Ctrl+Alt events over CDP) arrive and copy nothing; real keyboard not checked | partly: host "Online" for about 35 min without a false alarm, tmux clock ran | Test instance isolated (own `settings.toml`, sockets `abtest_20261012_w1`/`_w2`). Real keyboard, right click, 100/150 % on the real screen, standby, VPN change and screen reader stay hand acceptance. Ctrl+C right after dragging on a host with `mouse on` goes to the shell as ^C (UX spec §6.1/§6.4) — judge in daily use. |
| 2026-10-23 | automated run of the M1 gate (CDP and SSH, not a hand acceptance) | 0.2.0, debug build of 43e41d5, step 7 again with 861e434 | not checked | not checked | not checked | partly: four tiles with `yes`, window usable | partly: control connection ended on purpose (M1 gate step 6), no network loss | not checked | not checked | passed over CDP: Claude Code 2.1.309, Codex 0.164.0, agy 1.4.6; Busy, Waiting, Idle, Unknown, Ended; window title, waiting lane, Ctrl+Shift+A; taskbar flash not visible | M1 gate steps 1 to 11 passed, step 7 after a fix; step 12 (M2) open. Report: [messung-2026-10-23-m1-tor.md](messungen/messung-2026-10-23-m1-tor.md). |
| 2026-10-24 (reported) | maintainer, at the device | build of 2026-10-23 | not reported | passed: real mouse | not reported | not reported | not reported | passed: M2, 10 minutes standby, connected without a click, history readable, also with 8 + 1 tiles | passed: real keyboard | passed: taskbar flash; box "Live updates stopped" after five failed control repairs | Rest of the M1 gate at the window and step 12 (M2) passed; with that the M1 and M2 gates are passed. |
| | | | | | | | | | | | |
