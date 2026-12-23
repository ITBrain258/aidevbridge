# Log file (Z3.10)

As of 2026-12-19. Train D of the
[roadmap after 0.3.16](../plans/2026-12-19-roadmap-after-0.3.16.md), item
Z3.10 of the [roadmap of 2026-11-23](../plans/2026-11-23-fahrplan.md).

## 1. Why

Today the app keeps no record of what went wrong. Its few `eprintln!` lines
go nowhere in the Windows release build, which has no console, and the
frontend shows an error only while its tile or dialog is open. A bug report
from someone else therefore has nothing to go on beyond what they remember.

## 2. Fixed by the maintainer (E12, 2026-11-23)

- **Where:** in the folder of `settings.toml`.
- **How much:** two files of at most 1 MB each, rotated by size.
- **What:** only host IDs and error codes. No host names (point 5).
- **How:** an own writer with `std` only; no new crate.

## 3. Decided by the author

### 3.1 Files

- `aidevbridge.log` next to `settings.toml`, and `aidevbridge.log.1` for
  the previous one. Before a line would make `aidevbridge.log` larger than
  1 MiB (1 048 576 bytes), the app renames it to `aidevbridge.log.1`,
  replacing an older one, and starts a new file. So the two files together
  never exceed 2 MiB.
- The folder is the one `settings::settings_path()` resolves, including its
  override for test instances (`AIDEVBRIDGE_SETTINGS_DIR` in debug builds).
  The writer starts in `setup`, after Android's data folder is known. Unit
  tests never start it, so they write no file.
- On Android the file lies in the app's private storage, where only the app
  can read it. It is written there too, so that the same code runs; a way to
  share it is not part of this spec.
- Settings → About already shows the path of `settings.toml`; the guides
  point there to find the log file. The page gets no row of its own.

### 3.2 Lines

One event per line, ASCII only:

```text
2026-12-19T14:03:22.123Z command_failed command=connect_host host=h0 code=host_unreachable
```

- The time is UTC with milliseconds, from the system clock.
- Then the event name, then `key=value` fields.
- **Field values are closed sets.** The writer takes every value but the
  host as a `&'static str`, so only text written in the source can reach
  the file: event names, command names, codes, the app version and the
  names of the operating system and the processor. Two values are made at
  run time from fixed parts: `repeated=` is a number, and a panic's `at=`
  is the source file and its line. A file of this repository is written with
  its path from the repository's root, which tells files with the same name
  apart; of an absolute path (another crate, the standard library), which can
  name a folder of the machine that built the app, only the file's name is
  written. If anything but `A-Z a-z 0-9 _ . - /` is in it, it reads `?`. A
  code that arrives as a `String` (`SessionError.kind`) is matched against
  its fixed list first and logged as `other` if it is not on it.
- **A host is written only in the exact form of a host ID:** `h` and digits
  for a connection (`next_host_id`), or `host_` and 16 hex digits for a
  saved host (`new_host_id`). Anything else reads `host=?`. A host name, a
  path, a user name or a message can therefore not reach the file, even
  through a mistake at a call site.

### 3.3 Events

| Event | Fields | When |
| --- | --- | --- |
| `start` | `version`, `os`, `arch` | the writer starts |
| `settings_migration` | `result` (`copied`, `failed`) | the desktop migration at start moved or failed to move `settings.toml` |
| `command_failed` | `host` if the command names one, `command`, `code` | a Tauri command returns an error |
| `connected` | `host` | `connect_host` succeeds |
| `disconnected` | `host` | `disconnect_host` succeeds |
| `socket_failed` | `host`, `command`, `socket` (`own`, `default`), `code` | `list_sessions` or `poll_status` succeeds, but one socket could not be read |
| `sessions_unverified` | `host`, `socket`, `code` | a socket's sessions are listed by name only: `unmeasured_tmux_version`, `shell_output`, or `unsupported_version` (default socket) |
| `preflight_blocked` | `host`, `platform` | the host check succeeds but reports a blocking problem |
| `control_state` | `host`, `state` | the control connection changes state (`ready`, `degraded`, `reconnecting`, `authentication_required`) |
| `transport_lost` | `host` | the terminal connection of a host is lost |
| `known_hosts_write_failed` | none | a new host key could not be saved to `known_hosts` |
| `panic` | `at` (`file:line` of the source) | a thread panics |

- `code` is the code the frontend gets: `ConnectError.code`,
  `OperationErrorDto.code`, or `SessionError.kind`. About half the commands
  (hosts, keys, settings, terminal input, the directory picker) return
  plain text; they log `code=text`, and the text itself is never logged.
  Giving them codes is a change of its own.
- The failures that arrive inside a successful answer or as an event (the
  rows from `socket_failed` on) carry fixed codes too, so they are logged.
- A panic logs the source file and line only, not its message, which can
  hold data.
- Beyond host IDs and error codes (E12), the file holds more closed sets:
  the app's version and the system it runs on (`start`), connects and
  disconnects with their times, the control connection's state, the kind
  of system of a host whose check is blocked, and the source line of a
  panic. They are what places a run of errors in a connection and a build.
  The documents name each of them.
### 3.4 Repetitions

Polling commands fail every few seconds while a host is away. A line of
the four failure events a poll repeats (`command_failed`, `socket_failed`,
`sessions_unverified`, `preflight_blocked`) is written at most once a
minute for the same event, command, host and code; the next one written
for it carries `repeated=<n>`, the number of lines left out in between.
This keeps such a run from pushing older lines out of the 2 MiB. The other
events say what changed and are always written: holding one back would
leave an old state as the last line.

The writer remembers at most 256 such lines; past that it forgets those
older than a minute, and if that is not enough, all, with their counts.
A line that failed to write is remembered as not yet written.
The count of the end of a run is written only with the next line of the
same kind, so it can be lost.

### 3.5 Failure

Logging never fails a command and never panics. If the folder cannot be
determined, no log starts. A line that cannot be written is lost; it does
not count as written, so the next line of the same kind is written and
counts it.

Each line opens the file, appends and closes it, so a deleted file or a
second instance leaves no stale handle. If the full file cannot become
`aidevbridge.log.1` (another program holds one of them open, say), the line
is lost and the next line tries again: the size limit holds, and neither
file loses what it holds. If the full file is gone by then, because another
instance rotated it a moment before, a new file starts.

On Linux and macOS the folder is made for the owner only (0700), as for
`settings.toml`, and the file has mode 0600: a new one from the start, an
existing one with other rights from the next line on.

Writes are synchronous under one lock; a line is short, and the polls run
seconds apart. The panic hook tries the lock for up to 100 ms instead of
waiting for it: a panic inside the writer, which holds the lock, loses its
line instead of waiting for itself.

## 4. Not part of this

- The log output of russh and other crates (the `log` facade). Their lines
  can name hosts and addresses; binding them is a decision of its own.
- Events of the frontend.
- Sending the file anywhere. Nothing leaves the device; the user attaches
  it to a bug report if they want to.

## 5. Documents

`PRIVACY.md` and `docs/guide/data.md` name the file, where it is and what it
holds. The bug report template asks for it. `docs/stand.md` point 5 and the
CHANGELOG record the change.
