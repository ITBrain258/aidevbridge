# Measurement: input beside endless output

On 2026-12-24, to find out where a key waits while another tile floods
(point 35 of the [status page](../stand.md)). Host: the tmux 3.6 VM
(192.0.2.20) in the local network, load about 1 on 16 cores. App: debug
builds of `d4c5a5e` (before) and of the change to the output pump (after) in
the real window, driven through the DevTools protocol, with timestamps added
in the backend and in the page.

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
- **The devtools window makes it ten times worse.** That is why the numbers
  of 2026-12-23 were so high. A released build has no devtools.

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

## Not measured

- A released build. All builds were debug builds with the DevTools protocol
  attached, which costs time as well.
- macOS, Windows and Android as the computer the app runs on, and a slow
  connection.
- Yesterday's worst case, 18 of 30 commands not within 20 s, did not come
  back with one flooding tile. The host had a load of 18 then.
