# Measurement: input beside endless output

On 2026-12-24, to find out where a key waits while another tile floods
(point 35 of the [status page](../stand.md)). Host: the tmux 3.6 VM
(192.0.2.20) in the local network, load about 1 on 16 cores. App: debug
builds in the real window, driven through the DevTools protocol, with
timestamps added in the backend and in the page. "Before" is `d4c5a5e` in half
of the runs and the changed build with the new rule switched off in the other
half, in all runs with three flooding tiles and in those of output that comes
in one go; "after" is the changed build.

One tile runs `yes` with lines of 140 characters. 30 single keys go into
another tile, one every 200 ms. "Shown" is the moment xterm.js has worked off
the echo.

## Result

| Key to shown | Before: median, p90, maximum | After |
| --- | --- | --- |
| nothing else going on | 19, 37, 55 ms | 17, 25, 41 ms |
| one tile floods | 189, 388, 741 ms (4 runs) | 40, 76, 164 ms (5 runs) |
| one tile floods, devtools window open | 2.2, 3.2, 3.8 s (2 runs) | 35, 47, 63 ms (2 runs) |
| three tiles flood | the window froze, see below (3 runs) | 148, 336, 466 ms (3 runs) |

The flooding tile itself was 2.5 to 6.3 s behind before and is about 25 ms
behind after (median of each run). No key was lost, doubled or out of order in
any finished run.

**Three flooding tiles froze the window before.** None of the three runs was
done after 100 s. In the one watched every five seconds, the backend sent
72,000 events in 30 s, up to 61,000 of them waited in the page, the page
answered a simple question after up to 20 s, and the last six keys were still
not sent 55 s after they were typed. After the change the page answered in
12 to 75 ms, and about 800 events were enough for the whole run.

## Where the time went

- **Not in the backend.** The lock on the terminals and the write to the
  host took a few milliseconds, at most 10 in any run. The suspicion of
  2026-12-23, that `forward` holds the locks while it sends, was wrong:
  sending only queues a message.
- **In the number of events.** tmux sends the flood in small pieces: beside one
  flooding tile half of them had less than 90 bytes, and 120 to 255 came a
  second. Every piece was an event of its own, with its own script in the
  page and its own `ack_output` call. A processor profile of the page showed 70 % of the time in the browser's own
  code and 18 % in `fetch`, and next to nothing in the terminal's parser.
- **The page fell behind.** Beside one flooding tile 500 to 1230 events waited
  in xterm.js, together at most 473 KB. The brake counts bytes and starts at 1 MiB, so it never
  took hold.
- **The devtools window makes it ten times worse.** Debug builds open it, a
  released build has none. The runs of 2026-12-23 had it open.

## The change

From two unacknowledged events on, the pump leaves new output in the
channel's queue, which joins small packets to one chunk. It goes on with the
next ack, or after 100 ms without one. A flood then takes about 50 events a
second instead of about 200, at the same number of bytes.

- **100 ms at most,** because a page may rest: an app in the background on
  Android sends no acks. A fixed limit would have ended its terminals after
  30 s (`STALL_TIMEOUT`). As before, only the bytes decide that.
- **A single key is not held back:** its echo is one event.
- **Compared:** with four events instead of two a key took 62 to 64 ms (2
  runs). A pause of 16 ms between events on top brought nothing (1 run).

## A Mac as the host

The same measurement on the same day against the Mac (Intel, macOS 26.7.4,
tmux 3.8), old and new rule in turn, both in the changed build. A Mac's tmux
sends larger pieces, up to 32 KB, and three to four times as many bytes.

| Key to shown: median, p90, maximum | Before | After |
| --- | --- | --- |
| nothing else going on | 14, 24, 37 ms (7 runs) | 14, 24, 65 ms (8 runs) |
| one tile floods | 360, 1060, 2385 ms (7 runs) | 187, 500, 2028 ms (8 runs) |
| three tiles flood | 9.6, 13.8, 14.9 s (2 runs) | 305, 671, 1371 ms (3 runs) |

- **The gain with one flooding tile is smaller than on Linux.** A large part
  of the rest is the time until the host sends the echo.
- **Pauses are left, and they are not explained.** In some runs the page got
  no output for a while, although the app went on sending. The longest pause
  of each of 9 runs was 126 to 846 ms before and 108 to 1365 ms after. The four
  longest ones after the change (0.9 to 1.4 s) all came in the first series of
  runs; later the longest one was 512 ms after and 846 ms before. Two
  variants, four events or 30 ms instead of 100 ms, had pauses of up to
  0.65 s (2 runs each).
- **Typed text:** in the last pair of runs with one flooding tile and in two
  runs with three after the change, the host's screen was compared in full,
  and every key had arrived once and in order. In the other runs only what the
  page sent was compared.
- **Left out:** the key times of three runs, because the script counted an
  answer of the terminal as keys, and of a third run before with three
  flooding tiles, because its events did not pair.
- The 61 live tests passed on the Mac, among them the one that fills the byte
  window with a page that never acknowledges. The sign-ins by password, agent
  and RSA key were skipped.

## A Windows host

Windows 11 with psmux 3.4.0, one run each, one tile with an endless `for` loop
of cmd: a key took 35, 41, 49 ms before and 35, 45, 61 ms after (median, p90,
maximum), and 18 and 19 ms (median) with nothing else going on. psmux sends
the changes of the screen, not the raw output: 0.04 MB/s in about 60 events a
second. The page keeps up with that, so the new rule changes nothing there.

The byte window holds as well (`integration_winhost`): with a page that never
acknowledges, the output stopped after 1,048,540 of 1,048,576 bytes on this
host and after 1,038,152 on a GitHub runner, went on with the
acknowledgement, and on the runner the terminal then took input.

Ctrl+C ended neither the loop nor `ping -t` in such a session, with psmux
alone as well. That has nothing to do with this change: sshd starts a command
with Ctrl+C ignored, every child inherits it, and psmux 3.4.0 hands it on to
the programs of a session. psmux fixed it after 3.4.0 (its issue 812). With
the inherited state cleared before `new-session`, Ctrl+C ended `ping -t` at
once; the app does that for the sessions it creates.

## Output that comes in one go

A terminal on its own, from the key to the last byte written (median of each
run):

| Output | Before (2 runs) | After (2 runs) |
| --- | --- | --- |
| `seq 1 2000` | 59, 44 ms | 59, 53 ms |
| a colored listing, 30 KB | 108, 78 ms | 98, 74 ms |
| a page in `less` | 18, 13 ms | 18, 14 ms |

The runs differ more from each other than the two rules do, so no slowdown
shows.

## Replaced runs

The first run with three flooding tiles and the new rule, and the one with
four events, are not in the table. They showed medians of 482 and 622 ms and
single keys of up to 3.5 s in the flood, and without a flood 146 and 158 ms
and up to 9.1 s. The likely reason is the script: it also counted what the
flooding tiles sent, so a key could be matched with the call of the next one.
The raw data was not kept, so this is not proven. The three runs in the table
were made after the correction. Other runs whose keys and events did not pair
were dropped and repeated.

## Not measured

- A released build. All builds were debug builds with the DevTools protocol
  attached, which costs time as well.
- macOS and Android as the device the app runs on, and a slow connection.
- The output of a real agent.
- Yesterday's worst case, 18 of 30 commands not within 20 s, did not come
  back with one flooding tile. The host had a load of 18 then.
