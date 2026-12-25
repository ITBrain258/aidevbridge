# Preview of the waiting question: Design

**Status:** proposal of 2026-12-25, nothing built. The roadmap decided the
direction (E9f, Z4.1): first a preview that only reads; answering from the
waiting lane is a decision of its own. §7 has the questions for the
maintainer, §6 what has to be measured before anything is built.

## 1. Purpose

A row of the waiting lane says why a session waits, for example "permission
prompt". It does not say what the agent asks. Whoever has several agents
waiting opens one terminal after the other to find out which question is
urgent, and each open adds a tile. The preview shows the question without
opening anything.

## 2. Behavior

Proposed: a card beside the sidebar, only on demand.

```text
┌ WAITING · 2 ───────── Ctrl+Shift+A ┐
│ ED  docs-site                  12m │  ┌ docs-site on edge-01 ───────────────┐
│     permission prompt              │──│ …                                   │
│ GP  train-eval                  3m │  │ Bash command                        │
│     input needed                   │  │   npm run build                     │
└────────────────────────────────────┘  │ Do you want to proceed?             │
                                        │ ❯ 1. Yes                            │
                                        │   2. No                             │
                                        ├─────────────────────────────────────┤
                                        │ Click: open as a new terminal · …   │
                                        └─────────────────────────────────────┘
```

- It opens when the pointer or the keyboard focus rests on a waiting row for
  0.4 s, so walking through the lane with the arrow keys does not read a
  screen per row. There is one card at a time.
- It shows the end of the session's screen as it is: without the empty lines
  at the bottom, the last 16 lines, with "…" above them when there is more.
  Plain text in the terminal font, without colors. A long line wraps: a
  command that is cut off could look harmless.
- The head has the full session name and the host. The foot has what a click
  and Ctrl+click on the row do. Today the row's tooltip says all this; it
  would lie over the card, so a waiting row loses it.
- It closes when the pointer has left the row and the card, with Esc, with a
  click on the row, and when the session no longer waits or its status is no
  longer current. After Esc or a click it stays closed until the pointer or
  the focus has left that row: the sidebar builds its rows anew with every
  change and puts the focus back, which must not open the card again.
- The pointer may move into the card, for example to scroll (WCAG 2.2,
  1.4.13). The card counts as part of the lane, so the order of the rows
  stays fixed meanwhile, as it does today under the pointer.
- If the screen cannot be read, the card says so. It never shows an older
  text in its place.
- Nothing in the card can be clicked. A click on the row opens the terminal
  as today, and the question is answered there.

Not part of it: finished sessions, quick open, the collapsed sidebar, the
Windows notification, and touch, where a tap opens the session at once. So
Android has no preview.

## 3. No interpretation

The app does not look for the question in the text. Each agent draws its
dialogs differently and changes them with new versions, and the app counts
only measured forms ([roadmap](../plans/2026-11-23-fahrplan.md), "Status aus
dem Bildschirminhalt"). A wrongly picked line would be worse than none. The
last lines as they are cannot be wrong, only too few.

The status does not depend on the preview: a session waits because its
status source says so, never because of its screen.

## 4. Reading

- **When:** once when the card opens, and again after each status poll while
  it stays open. Without a card the app reads no screen, so the poll does not
  become heavier.
- **Linux and macOS:** one tmux call on the control connection. It first
  prints the server's process ID and start time and the session ID, then
  `capture-pane -p`, which without `-S` and `-E` gives the visible screen. If
  one of the values differs from the row's, the app drops the answer.
  `tmux/history.rs` is no help here: it reads the history and leaves the
  visible part out.
- **Which pane:** the target is the session ID, which stands for the active
  pane of the active window, the one the status comes from as well. The pane
  ID the app has of a session is no target: it dates from the last load of the
  list, and after a change of the window the old pane still exists, so the
  card would show the wrong screen.
- **No numeric identity** (on Linux and macOS, a session marked as
  unverified): no card, and the row keeps its tooltip.
- **Windows:** `capture-pane -p -t "=<name>"` through the host shell. In
  psmux a pane ID is not unique as soon as there are several sessions, and
  the capture then returned nothing
  ([measurement](../messungen/messung-2026-12-12-windows-psmux.md)); the
  session name and the session ID work.
- **Sessions on tmux's default socket:** the same way. The call only reads,
  sets nothing and attaches no client.
- **Limits:** 5 s per read, as for a poll, one read per host at a time, and
  at most 64 KiB. An answer for a card that has closed is dropped.
- **Text from the host:** control, invisible and bidi characters are removed,
  as in the notification (`notification.rs`), and the page sets it as text,
  never as HTML.
- **Nothing is kept:** the text is gone when the card closes. It goes into no
  file, no log and no notification.

## 5. What stays as it is

- The rows of the waiting lane: text, height, order and the time. Without
  pointing at one, the sidebar looks as today, apart from the row's tooltip.
- The tiles; the preview opens and moves none.
- Status sources, the poll, the window title, the taskbar and
  Ctrl+Shift+A.
- The app writes nothing to a session (`send-keys`). An answer from the lane
  would be a new way to write, and a blind Enter confirms "Yes" in Claude
  Code.
- No new dependency.

`docs/guide/data.md` gets a sentence: when you point at a waiting session,
the app reads its visible screen. `PRIVACY.md` already names the terminal
contents among what the app exchanges with a host; its list of commands gets
the same addition.

## 6. To measure before building

With sessions of our own, on the test hosts:

1. Real questions of Claude Code and Codex (a command, an edit with a long
   diff, a choice, a plan) at 80, 120 and 200 columns: do 16 lines hold the
   question and what it is about?
2. Text with box lines, wide characters and wrapped lines, with and without
   `-J`.
3. A pane in tmux's copy mode, a session that nobody has attached, and one
   with several windows and panes whose active one changes after the list was
   loaded.
4. The time of one read beside the poll, in the local network and on a slow
   connection.
5. psmux with several sessions, and tmux on macOS.

If point 1 fails, the number of lines changes, not the rule of §3.

## 7. Questions for the maintainer

| | Question | Options | Recommendation |
|---|---|---|---|
| 1 | Where does the question appear? | **a)** in a card on pointing at the row; **b)** in the row, in place of the reason; **c)** nowhere, the lane stays as it is | **a**. For b the app would have to pick one line, against §3, and it would read every waiting session's screen with each poll. |
| 2 | With the terminal's colors? | **a)** plain text; **b)** colors | **a** at first. Colors help with a diff, but need a second way to draw terminal output. |
| 3 | Also for sessions on tmux's default socket? | **a)** yes; **b)** only the app's own | **a**: the app already shows them as waiting. |
| 4 | A switch in the settings? | **a)** no; **b)** yes | **a**: nothing is read or shown before you point at a row. |

## 8. Tests

- Rust: the command for both kinds of host, the comparison of the identity,
  the last lines, the limit, and text with control and bidi characters. With
  a real tmux: the active pane after a change of the window.
- `src/views/waiting-lane.test.ts` for the card: opening after the delay by
  pointer and by focus, each way to close it, no second opening when the
  sidebar is drawn again, the fixed order while the pointer is in the card, a
  late answer for a closed card, a failed read, no read without a card.
- The interface check (`scripts/ui-check/`): the card in all themes, at a
  narrow window, with contrast and names.
- The window run: a waiting session, its question in the card, no new tile.
- By ear, with a screen reader: whether the card is read after the row, and
  only once.
