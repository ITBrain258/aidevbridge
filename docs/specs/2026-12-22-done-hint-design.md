# "Done" hint in the waiting lane: Design

**Status:** proposal of 2026-12-22, not built. The roadmap decided the hint
and its place (E9e, Z4.2: a hint in the waiting lane, no sixth state); the
points under "To decide" are open, and one measurement is missing (§5).

## 1. Purpose

An agent that has finished its work shows "Idle", like one that never got a
task. Whoever runs several agents finds out by looking through the list. The
hint names the sessions that finished since they were last looked at.

## 2. When a session counts as done

- The app saw it Busy in this run of the app, and the next current status is
  Idle. "Current" is the rule of the waiting lane (`StatusCurrent` in
  `src/state/attention.ts`): a stale or kept value is no observation, so work
  that ends during an outage counts once the host answers again.
- Not from Waiting to Idle: that is the user's own answer, a "No" or Esc.
- Not from Busy to Unknown or Ended: the agent may have crashed or been
  closed, and "done" would be a guess.
- Not while the user is looking: the session's tile has the focus and the
  window is in front.

It ends when the session is opened or its tile gets the focus, when it turns
Busy or Waiting again, when it ends, and with the app. Nothing is stored.

## 3. Display

- In the waiting lane, below the waiting rows, under a line of its own,
  "Finished". The rows are those of the waiting sessions, with the time since
  the end and without a reason. A click opens the session as there.
- Waiting stays first: the lane shows at most five rows, and waiting sessions
  take them before finished ones.
- The lane also appears when only finished sessions are left; its head then
  says "Finished" and carries neither the diamond nor the color of Waiting.
- The state in the session row and in the tile stays "Idle".

## 4. What stays as it is

- The window title, the taskbar and the Dock icon count and announce only
  waiting sessions. Ctrl+Shift+A jumps only to these.
- The app opens no tile by itself.
- The status sources and the poll do not change; the hint is derived from
  what the app already knows.

## 5. Missing measurement

Whether an agent shows Idle for a moment in the middle of its work. It would
make the row appear and vanish again and push the host list up and down. Known
is one case: Grok shows Idle while a command runs in the background
([guide](../guide/agents.md)). To measure on a host, with a poll every 2 s:
one longer task with several tool calls each in Claude Code and Codex, and the
time between an Idle and the next Busy without a new prompt.

If such gaps occur, a session counts as done only after it has been Idle for
longer than the longest gap measured.

## 6. To decide

1. The word: "Finished" (proposed), "Done" or "Ready".
2. Whether Grok takes part, with the known false Idle. Proposed: no.
3. Whether a screen reader hears it. Proposed: no, as long as there is no
   setting for it; the lane can be read at any time.

## 7. Tests

- Unit tests next to those of `updateSeenWaiting`: every transition of §2,
  the outage, the reconnect, the focused tile.
- `src/views/sidebar.test.ts`: the order, the five rows, the head without
  waiting sessions, the focus when a row vanishes.
- One view of the interface check (`scripts/ui-check/`) with both groups.
