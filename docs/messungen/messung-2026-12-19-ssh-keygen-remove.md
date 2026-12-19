# Measurement: what `ssh-keygen -R` removes from `known_hosts`

Date: 2026-12-19. Roadmap item Z3.8 (remove an old host key in the app,
decision E9b), which takes `ssh-keygen -R` as its model.

## Setup

- ssh-keygen of OpenSSH_10.6p2 (MSYS2) and ssh-keygen.exe of
  OpenSSH_for_Windows_9.5p2, on throwaway files in a scratch folder. No
  host was contacted.
- The keys are a public ed25519 key from the app's own fingerprint test and
  an ECDSA key made for this measurement and thrown away. Host names are
  documentation addresses.
- Each case: write the file, run `ssh-keygen -R <host> -f <file>`, record
  the output, the file afterwards, and whether `<file>.old` is byte for
  byte the content before.
- Raw output, keys shortened to their first characters:
  [fixtures/ssh-keygen-remove-2026-12-19/ssh-keygen-remove.txt](fixtures/ssh-keygen-remove-2026-12-19/ssh-keygen-remove.txt).

## Result

Both versions alike, unless the table says otherwise:

| Case | What `ssh-keygen -R` does |
| --- | --- |
| A plain line for the host | removed |
| An alias line `build,192.0.2.30` | removed whole, `build` included |
| `[192.0.2.30]:2222` when removing `192.0.2.30` | kept (another port is another host) |
| `-R "[192.0.2.30]:2222"` | removes only that line |
| Hashed lines (`ssh-keygen -H`) | the host's hashed lines removed, the others kept |
| A pattern line `192.0.2.3*` | removed (it matches the host) |
| `@revoked` and `@cert-authority` lines for the host | kept |
| Comments | kept |
| The host's own line with a broken key | removed |
| A broken line of another host (a DSA key, which 10.x no longer reads) | 10.6p2: "not a valid known_hosts file", nothing changed, exit 1. 9.5p2: removed the host's line, kept the others |
| CRLF line ends, no final newline | rewritten; the result ends with a newline (10.6p2 `\n`, 9.5p2 `\r\n`) |
| Nothing to remove | "Host … not found", file untouched, no `.old` |
| `.old` | written whenever something is removed: byte for byte the content before, replacing an older `.old` |

## What follows for the app

The design is in
[2026-12-19-remove-old-host-key-design.md](../specs/2026-12-19-remove-old-host-key-design.md).
In short: the app removes the host's plain lines as `ssh-keygen -R` does,
alias lines whole, and keeps the backup in `known_hosts.old`. It differs in
three points:

- Pattern lines stay: the app does not read patterns (wildcards are
  deferred), so they never make it refuse, and they cover other hosts too.
- A broken line of another host does not stop the removal: the app keeps
  every other line byte for byte and does not need to read it.
- Line ends and a missing final newline stay as they were.
