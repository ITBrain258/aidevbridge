# Notification for a waiting session: Design

**Status:** built on 2026-12-23. The maintainer approved it the same day on
one condition: it can disturb, so it is an option and off by default.
Replaces "kein Toast" in UX spec 2026-10-11 §2 for whoever turns it on.

## 1. Purpose

Whoever works in another window learns from the flashing taskbar that some
session waits. The notification says which one, and on which host.

## 2. Behavior

- Setting: Settings → General → "Notify when a session starts waiting"
  (`ui.notify_waiting` in `settings.toml`), off by default and when the field
  is missing. Windows only; other systems do not show the switch.
- It appears when a session starts to wait while the window is not in front:
  the moment at which the taskbar flashes, and by the same rule. A status
  that is stale for a while, an outage or a reconnect does not repeat it.
- One notification at a time. It names every session that started to wait
  since the window was last in front and still waits: "train-eval is waiting"
  with the host below, or "3 sessions are waiting" with their names and hosts.
  When one of them goes on, the text changes without a new banner. A
  notification that the user has dismissed comes back only with a new session.
- A prompt that follows within one status query (about 2 s) of an answer counts
  as the same waiting, as for the taskbar.
- Several running windows of the app each have their own.
- Silent. Do not disturb and the other notification settings of Windows
  apply as for any app.
- It goes when the window comes to the front, when none of its sessions waits
  any more, and when the app ends. Windows drops it at a restart.
- A click brings the window to the front. It opens no session: the waiting
  lane is at the top of the sidebar, and `Ctrl+Shift+A` jumps to the session.
- Nothing about finished sessions (spec 2026-12-22): those are no reason to
  interrupt anyone.

**The session of the focused tile counts too.** Until now neither the taskbar
nor the live region reported it, even with the window in the background, so
the agent one had just been working with was the one that waited unnoticed.
The README promised otherwise. The rule is now that of the finished sessions:
nobody looks at a tile whose window is not in front.

## 3. Implementation

- `src/views/announcements.ts` decides; the command `waiting_notification`
  (`src-tauri/src/notification.rs`) shows or removes. The calls go out one
  after the other, so that a removal cannot overtake its notification.
- No new crate: `windows` in the version Tauri uses, with the features
  `UI_Notifications` and `Data_Xml_Dom`. The plugin
  `tauri-plugin-notification` would bring further crates and a permission for
  the WebView.
- Names come from the host. They are set as text nodes in a fixed XML
  document, without control, invisible and bidi characters; a longer text is
  cut at 120 characters and ends in "…". In this XML an attribute can carry a link that a click opens,
  past `commands::validate_link`.
- An error leaves a `command_failed` line in the log file, without the text.

## 4. Measured (Windows 11, 2026-12-23, debug build)

Identity for the test: a Start menu entry with `System.AppUserModel.ID` set to
the identifier from `tauri.conf.json`, as the templates of the setup EXE and
the MSI set it (read in the source of `tauri-cli` 2.12.4).

| Case | Result |
|---|---|
| Without the Start menu entry | no banner, and no error either |
| With it | banner "New notification from aidevbridge", with the title and the text; `<b>&` appears as typed, a bidi character is gone |
| Mouse click on the banner, window minimized | window restored and in front |
| Mouse click in the notification center 9 s later | window restored, but behind the open notification center |
| Click in the notification center after the app was killed | nothing happens |

With a real Claude Code session (tmux 3.6 on Linux) that asks for a
permission, window minimized: the notification came with the status, also for
the session of the focused tile. It left after the click, after the answer on
the host and with the app's end. With the window in front none came. While the
status is stale ("As of"), it stays until the next current one.

The last line of the table is why the app removes its notification when it ends. After a
crash one can stay until it is dismissed or Windows restarts.

Not tested: the installed setup EXE and MSI, Windows 10, and an app started
without a Start menu entry on purpose (ZIP, setup with `/NS`): there the
switch has no effect.
