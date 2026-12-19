# Measurement: OpenSSH and a host key of another type

As of 2026-12-19. When `known_hosts` lists a host with a key of one type and
the server presents a key of another type, OpenSSH refuses the connection as
a changed key, with the same warning as for a different key of the same
type. It does not ask as on a first contact. Measured with OpenSSH 10.6p2
(Git for Windows) and OpenSSH for Windows 9.5p2 (Windows' own client)
against a Linux test host with OpenSSH 10.2, which has an RSA, an ECDSA and
an ed25519 host key.

This is the rule the app takes over in train D, item Z3.12 of the
[roadmap after 0.3.16](../plans/2026-12-19-roadmap-after-0.3.16.md). Until
then the app asked as on a first contact, with one more sentence naming the
known type (`SECURITY.md`, the limit "A known host that presents a key of
another type gets the first-contact question").

## Setup

- **Host keys:** read with `ssh-keyscan -t rsa,ecdsa,ed25519` from the host.
- **known_hosts:** a throwaway file per case, with exactly one line:
  - `kh_ed_only`: the host's own ed25519 key;
  - `kh_ed_other`: another ed25519 key, made for the test with
    `ssh-keygen -t ed25519`;
  - `kh_rsa_only`: the host's own RSA key.
- **Client options:** `-F /dev/null`, `GlobalKnownHostsFile=/dev/null`,
  `UpdateHostKeys=no` and `CheckHostIP=no`, so that only the one file
  counts. `HostKeyAlgorithms` forces the type the server presents, which is
  what someone in the middle does who has only a key of another type.
  `PreferredAuthentications=none`: the host key check comes first, and no
  sign-in is tried.
- **Checking:** `StrictHostKeyChecking=yes` with `BatchMode=yes`, where a new
  host fails with "No … host key is known" and a changed one with the
  warning; then the default `ask` with standard input from `/dev/null`.

## Results

| known_hosts | Presented type | OpenSSH 10.6p2 | OpenSSH for Windows 9.5p2 |
| --- | --- | --- | --- |
| the host's ed25519 key | ed25519 | accepted (then sign-in refused) | accepted (then sign-in refused) |
| another ed25519 key | ed25519 | changed key, refused | changed key, refused |
| the host's RSA key | ed25519 | changed key, refused | changed key, refused |
| the host's RSA key | ECDSA | changed key, refused | changed key, refused |

- "Changed key" is the full warning "REMOTE HOST IDENTIFICATION HAS
  CHANGED!", with "Offending RSA key in …:1" for the line of the other type,
  then "Host key verification failed.", exit code 255.
- With the default `StrictHostKeyChecking=ask` the RSA case ends the same
  way: "Host key for … has changed and you have requested strict checking."
  An empty file, for comparison, gives no warning; there OpenSSH wanted to
  ask and had no terminal.
- The raw output is in
  [fixtures/openssh-other-key-type-2026-12-19/ssh-output.txt](fixtures/openssh-other-key-type-2026-12-19/ssh-output.txt).

### Lines OpenSSH cannot read

A second round, after the review of the change, with one line per file that
OpenSSH may not read, and the server presenting ed25519:

| known_hosts line | OpenSSH 10.6p2 | OpenSSH for Windows 9.5p2 |
| --- | --- | --- |
| `ssh-dss` with a key in the wire form of DSA | new host | changed key, refused |
| `ssh-rsa AAAAgarbage` (a broken key) | new host | new host |
| `ssh-foo` (an unknown type) | new host | new host |
| `1024 35 1234567890` (an SSH1 line) | new host | new host |

"New host" is "No ED25519 host key is known for … and you have requested
strict checking": OpenSSH skips a line it cannot read and would ask.
OpenSSH 10 no longer reads DSA keys; 9.5 still does and counts the line.
Raw output:
[fixtures/openssh-other-key-type-2026-12-19/ssh-output-unreadable-lines.txt](fixtures/openssh-other-key-type-2026-12-19/ssh-output-unreadable-lines.txt).

Two more cases, with both clients alike:

- A broken key of the presented type (`ssh-ed25519 AAAAgarbage`, ed25519
  forced): new host. OpenSSH skips a broken line whatever its type.
- `ssh-rsa AAAAgarbage` with the host key algorithms left to the client:
  `parse error in hostkeys file`, the server presents ed25519, new host. The
  broken line does not put RSA first.

Raw output:
[fixtures/openssh-other-key-type-2026-12-19/ssh-output-unreadable-same-type.txt](fixtures/openssh-other-key-type-2026-12-19/ssh-output-unreadable-same-type.txt).

In all three fixture files the host's address is replaced by `192.0.2.20`,
the account by `user`, the fingerprints of its keys by
`SHA256:<… key of the host>` and the folder of the throwaway files by
`<scratch>`.

## What follows for the app

- `known_hosts::lookup` counts a plain line for the host of another type as
  an entry for the host when its key can be read: it decodes as a key of a
  type russh knows, and the type inside is the line's. A presented key that
  matches no line of its own type is then `Mismatch`, refused without a
  question. A line that cannot be read does not count, as in OpenSSH 10,
  and neither does a DSA line, which russh would read: the app follows
  OpenSSH 10 there, unlike 9.5. Such a line does not put its type first in
  the negotiation either (`key_types_for`).
- A line of the presented type counts whatever its key, also a broken one:
  stricter than OpenSSH, so that the refusal of a changed key never depends
  on what russh reads.
- "Readable" means: one of the plain key types OpenSSH 10 reads (ed25519,
  ECDSA P-256, P-384 and P-521, RSA, and the two security-key types), and
  the key decodes as one of that type. russh read every such key tried
  (RSA of 1024 and 8192 bits, ECDSA P-256, P-384 and P-521,
  `sk-ssh-ed25519@openssh.com`). It also reads a few keys OpenSSH 10
  refuses, such as RSA under 1024 bits; such a line counts, which is
  stricter. A line with a certificate type does not count: `known_hosts`
  holds plain keys, and a CA's key sits under `@cert-authority`. What
  OpenSSH does with a certificate in a plain line was not measured.
- A `@revoked` line of another type does not count: OpenSSH judges a change
  by the plain lines only (`check_hostkeys_by_key_or_type` in `hostfile.c`
  skips lines with another marker).
- The negotiation still asks the server for the known types first
  (`host_key_order`), as OpenSSH does (`order_hostkeyalgs`), so a server that
  still has its known key presents it.
- A host known only by its RSA key, whose server signs with it only as
  `ssh-rsa` (SHA-1) and has a key of another type, is now refused as well.
  OpenSSH 8.8 and newer does the same, because it no longer offers `ssh-rsa`
  at all. Its user removes the old line and confirms the new key once.

Not measured: certificates (`@cert-authority`), which the app does not
support, and hosts behind a jump host.
