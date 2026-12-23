# Measurement: does an agent show Idle in the middle of its work?

On 2026-12-23, for the hint on finished sessions
([spec](../specs/2026-12-22-done-hint-design.md), §5). A session counts as
finished when Idle follows Busy. If an agent showed Idle between two steps of
one task, its row would come and go and push the host list up and down.

Host: the tmux 3.6 VM (192.0.2.20). Each agent ran in a session of its own on
a tmux server of its own. Scripts and results are in
[`fixtures/finished-hint-2026-12-23/`](fixtures/finished-hint-2026-12-23/);
every line is a change of the status, with the milliseconds since the start.
The host name in the results is replaced.

## Claude Code 2.1.357 (Haiku 5.5)

Source: the row of the own process in `claude agents --json`, the source the
app reads, about four times a second. The app itself asks every 2 seconds.

| Task | Busy from | Idle from | Idle in between |
| --- | --- | --- | --- |
| Seven tool calls in a row | 4.9 s | 28.2 s | none |
| `sleep 12` in the background; the turn ends at once, the answer follows when the command is done | 30.2 s | 44.4 s | none: Busy while only the command ran |
| A subagent with two commands, then own calls | 4.9 s | 30.2 s | none |
| Eight tool calls with a sentence before each | 31.9 s | 50.3 s | none |

After the last task the status was watched for another 46 and 50 seconds and
stayed Idle.

Two earlier runs count for nothing here: a permission prompt stopped them
(`claude-blocked-1.txt`, `claude-blocked-2.txt`). They show Busy, then
Waiting, and no Idle before it.

## Codex (start screen: 0.179.0)

Source: the pane title, about eight times a second. The spinner is written as
`*` in the results.

- One task with six commands and an answer: Busy from 11.2 s to 46.3 s, no
  Idle in between.
- **Right after the start, before any prompt, Codex shows its spinner for
  about 0.9 seconds.** A poll that falls into it sees Busy and then Idle, so a
  Codex that was only just started can count as finished. A session started in
  the app is open in the focused tile and does not count while the window is
  in front.

## Result

No waiting time is needed: a session counts as finished with the first Idle
after Busy.

## Not measured

- Gaps shorter than the interval of the samples.
- Longer tasks, other models, compaction, hooks, and an agent on macOS or
  Windows. One run per task.
- Grok. It is known to show Idle while a command runs in the background
  ([guide](../guide/agents.md)), so it takes no part.
