# Measurement: `known_hosts` lines with an invalid marker, and a host known only by a revocation

Date: 2026-12-20. Measured to settle an open point of `docs/stand.md` row 14,
found in the review of "Remove old key" (Z3.8). The app read a line whose
first field starts with an unknown `@` word, such as `@revoked,host`, as a
plain entry. OpenSSH's source skips such a line. Before the app changed,
the measurement had to show what OpenSSH really does.

## Setup

- Clients: OpenSSH_10.6p2 (MSYS2) and OpenSSH_for_Windows_9.5p2.
- Target: the Linux test host at 192.0.2.20, which presents an ED25519 key.
- Each case connects with a throwaway known_hosts file and these options:
  `-v -o BatchMode=yes -o StrictHostKeyChecking=yes
  -o UserKnownHostsFile=<file> -o GlobalKnownHostsFile=NUL
  -o HostKeyAlgorithms=ssh-ed25519`. The remote command is `echo connected`.
  Only the lines about markers, host keys and the outcome are kept.
- `ssh-keygen -F` and `-R` of both versions ran on one throwaway file. That
  file has an `@x,` line, an `@revoked,` line, a plain line for the host and
  a line for another host. No host was contacted for this part.
- The other key is a public ED25519 key from the app's own tests.
- Raw output:
  - [fixtures/openssh-invalid-marker-2026-12-20/ssh-output.txt](fixtures/openssh-invalid-marker-2026-12-20/ssh-output.txt)
  - [fixtures/openssh-invalid-marker-2026-12-20/ssh-output-revocation-of-another-key.txt](fixtures/openssh-invalid-marker-2026-12-20/ssh-output-revocation-of-another-key.txt)
  - [fixtures/openssh-invalid-marker-2026-12-20/ssh-keygen-output.txt](fixtures/openssh-invalid-marker-2026-12-20/ssh-keygen-output.txt)

## Result

Both versions behave alike in every case:

| known_hosts | What OpenSSH does |
| --- | --- |
| `@x,192.0.2.20 ssh-ed25519 <host's key>` | "invalid marker", line skipped: "No ED25519 host key is known", refused under strict checking |
| `@revoked,192.0.2.20 ssh-ed25519 <host's key>` | the same: skipped, the key is neither trusted nor revoked |
| `@x,` and `@revoked,` with another key | the same: skipped, no "has changed" |
| `@REVOKED 192.0.2.20 …`, then the plain line | the first line skipped as an invalid marker; the plain line matches, connected |
| `@revoked 192.0.2.20 …` (the real marker), then the plain line | "REVOKED HOST KEY DETECTED", refused |
| only `@revoked 192.0.2.20 ssh-ed25519 <other key>` | "No ED25519 host key is known": the host counts as unknown, which would mean a question without strict checking |
| `ssh-keygen -F 192.0.2.20` | lists only the plain line |
| `ssh-keygen -R 192.0.2.20` | "invalid line" for the two marker lines, "is not a valid known_hosts file", and the file is not rewritten |

A marker counts only when the first field is exactly `@revoked` or
`@cert-authority`, case included. Any other first field starting with `@`
makes the whole line invalid. That line is skipped for trust, for
revocation and for the "has changed" check.

## What the app does now

- `known_hosts::lookup` skips a line whose first field starts with `@` but
  is not one of the two markers, as OpenSSH does.
  - This closes a gap: `@revoked,host KEY` used to make KEY trusted without
    a question.
  - `@x,host OLD` no longer refuses a new key; the user gets the host key
    question, where OpenSSH would ask too.
- `key_types_for` already left out every line starting with `@`.
- "Remove old key" leaves such a line alone, since it is no entry. It does
  not refuse to rewrite the file, unlike `ssh-keygen -R`. The app keeps
  every line it does not remove byte for byte (design 2026-12-19 §3).
- A host known only by a `@revoked` line of the presented type for another
  key stays refused. This is stricter than OpenSSH, which counts the host
  as unknown, as the last connect row shows. It is older than Z3.8 and was
  not changed here.
  - The refusal now has a message of its own.
  - It offers no "Remove old key", because the removal keeps `@revoked`
    lines and so cannot help.
  - Whether the app should follow OpenSSH here and ask instead is left to
    the maintainer.
