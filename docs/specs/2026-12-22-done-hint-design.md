# Finished sessions in the waiting lane: Design

**Status:** built on 2026-12-23. The roadmap decided the hint and its place
(E9e, Z4.2: a hint in the waiting lane, no sixth state); the maintainer
approved it on 2026-12-23 and asked for a picture as calm and clear as
possible, with nothing changed about the tiles. The proposal of 2026-12-22
called it the "done" hint. §5 has the measurement, §6 what was decided.

## 1. Purpose

An agent that has finished its work shows "Idle", like one that never got a
task. Whoever runs several agents finds out by looking through the list. The
hint names the sessions that finished since they were last looked at.

## 2. When a session counts as finished

- The app saw it Busy in this run of the app, and the next current status is
  Idle. "Current" is the rule of the waiting lane (`StatusCurrent` in
  `src/state/attention.ts`): a stale or kept value is no observation, so work
  that ends during an outage counts once the host answers again.
- Not from Waiting to Idle: that is the user's own answer, a "No" or Esc.
- Not from Busy to Unknown or Ended: the agent may have crashed or been
  closed, and "finished" would be a guess.
- Not while the user is looking: the session's tile has the focus and the
  window is in front.
- Not in Grok, whose Idle can be false (§5).

It ends when the session is opened or its tile gets the focus, when the
window comes to the front with that tile focused, when the session turns Busy
or Waiting again, when it ends, with "Clear", and with the app. Nothing is
stored. When the window comes to the front, the row stays for another second,
and as long as the pointer or the focus is in the card: if it left at once,
the click that brings the window to the front would hit what moves up, such as
"Disconnect".

The memory belongs to one session. After a restart of the tmux server another
session can have the same name and ID; it inherits nothing. A session renamed
in tmux drops out, as its waiting time does.

"Finished" says that the agent stopped working, not that it succeeded: Idle
also follows an error and an interrupt. So there is no check mark and no
green.

## 3. Display

- A second group in the card of the waiting lane, below the waiting rows and
  a line: an outline tray, "Finished", the count and "Clear". Neutral
  colours; amber stays the sign that somebody is needed.
- A row has one line, as high as a session row: host initials, name, and the
  time since the app first saw Idle. A waiting row has two, with the reason.
  The tooltip has the full name, the host and the time of day.
- The newest first: nobody is blocked by these sessions, and the fresh result
  is the one looked for. Waiting stays oldest first.
- Both groups share the five rows, and the waiting ones take theirs first.
  The head and "+n more" stay even when no row is left for the group. While
  the pointer or the focus is in the card, the group keeps the rows it has.
  A new waiting session still appears at once above them and moves them down:
  hiding it would be worse.
- "Clear" empties the group; a finished session of a host that is away right
  now is not shown and stays. Without "Clear" only opening a session would
  take it off the list, and opening adds a tile.
- The card also appears when only finished sessions are left, without the
  diamond, the tint and the shortcut.
- Collapsed sidebar: a second, neutral count below the waiting one. It
  expands the sidebar and focuses the first finished row; it opens nothing.
- A row of either group now also names its host for a screen reader; the
  initials are hidden from it.
- The state in the session row and in the tile stays "Idle".

## 4. What stays as it is

- The tiles, their arrangement and their heads.
- The window title, the taskbar and the Dock icon count and announce only
  waiting sessions. Ctrl+Shift+A jumps only to these, and quick open keeps
  its order.
- The app opens no tile by itself.
- The status sources and the poll do not change; the hint is derived from
  what the app already knows.

## 5. Measurement

Claude Code and Codex showed no Idle in the middle of a task
([report](../messungen/messung-2026-12-23-finished-hint.md)), so a session
counts with the first Idle, without a waiting time. Known limits:

- Grok shows Idle while a command runs in the background
  ([guide](../guide/agents.md)). It is recognized by the reason the backend
  gives (`GROK_IDLE_REASON`).
- Codex shows its spinner for about 0.9 seconds right after its start. If a
  poll falls into it, a Codex without any task can appear as finished.

## 6. Decisions

1. The word is "Finished".
2. Grok takes no part.
3. A screen reader hears it, politely and once: "docs-site finished", or
   "3 finished" for several at once, in one sentence with a session that
   starts waiting in the same poll. The proposal said no. But the row
   appears without any action of the user, and what appears on its own has to
   reach someone who cannot see it (WCAG 2.2, 4.1.3 Status Messages).

## 7. Tests

- `src/state/attention.test.ts`: every transition of §2, the outage, the
  focused tile. `attention.contract.test.ts` checks the reason of Grok
  against the Rust source.
- `src/views/announcements.test.ts`: the sentences, both sockets in one
  poll, what "Clear" leaves alone.
- `src/views/sidebar.test.ts`, `sidebar-rail.test.ts`: the order, the five
  rows, the head without waiting sessions, "Clear", the focus.
- `src/main.test.ts`: from the poll to the lane, the window in front and in
  the background, the announcement.
- The interface check (`scripts/ui-check/`): both groups at three widths, and
  names, contrast and contrast mode of the lane and the icon rail.
