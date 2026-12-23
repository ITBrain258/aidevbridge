# Remove an old host key in the app: design

Date: 2026-12-19. Roadmap item Z3.8, decision E9b ("remove an old host key
on the desktop in the app; rewrite the `known_hosts` shared with OpenSSH,
with a backup as `ssh-keygen -R` makes"). It is also the prerequisite for
the deferred wildcards (`docs/stand.md` point 14).

## 1. Goal

After a server was set up again, the app refuses its new key as a changed
key, and today the only way on is `ssh-keygen -R` in a terminal. With this
change the notice of the failed connection offers "Remove old key…". After
a confirmation the app removes the host's entries from `known_hosts`,
keeps the file as it was in `known_hosts.old`, and connects again; a
saved password host, which starts no attempt without its password, asks
for it first, and the first-run form sends the password typed into it
again. The new key then gets the usual host key question with its fingerprint. The
app never trusts the new key by itself.

## 2. Reference

`ssh-keygen -R` was measured on throwaway files with OpenSSH 10.6p2 and
OpenSSH for Windows 9.5p2:
[measurement](../messungen/messung-2026-12-19-ssh-keygen-remove.md).

## 3. What is removed

The removal takes the positive lines that make `known_hosts::lookup` count
the host as seen, so that the next connection cannot be refused by such a
line again (a `@revoked` line of the same type can still refuse it, see
below):

- every line without one of the two markers (`@revoked`,
  `@cert-authority`) whose host field names the host as `lookup` reads
  it: a literal name in a comma list (ASCII case-insensitive), a hashed
  name, `[host]:port` for a port other than 22. A line whose first field
  is another word with `@` (`@x,host`, `@revoked,host`) is no entry:
  `lookup` skips it as OpenSSH does, and it stays (measurement of
  2026-12-20, `docs/messungen/messung-2026-12-20-openssh-invalid-marker.md`);
- of any key type, with a readable key or not;
- the whole line, other names in its list included, as `ssh-keygen -R`
  does.

Everything else stays byte for byte:

- comments and blank lines;
- `@revoked` and `@cert-authority` lines: a revocation must not disappear
  by a click;
- lines that name the host only by a pattern (`192.0.2.3*`). `ssh-keygen
  -R` removes them, but the app does not evaluate patterns (wildcards are
  deferred), so they never make it refuse, and they cover other hosts too.
  When wildcards come, this rule is to be decided again;
- lines of other hosts and ports, broken ones included. OpenSSH 10.6p2
  refuses to rewrite a file with a line it cannot read; the app does not
  need to read those lines and keeps them as they are;
- line ends (LF or CRLF), a missing final newline, and bytes that are not
  UTF-8.

A `@revoked` line for the host stays, and it can still refuse the host
afterwards: one for exactly the presented key always, and one of the
presented type any new key of that type, because `lookup` counts it as an
entry (stricter than OpenSSH). §6 says what the user then sees.

## 4. How the file is written

1. Under the app's writer lock (`known_hosts::WRITERS`), remove the
   temporary copies an aborted run left beside `known_hosts` and
   `known_hosts.old` (older than ten minutes, the pattern of
   `settings::create_temp_beside`), then read the file as bytes. A
   missing file has nothing to remove.
2. Work out the new content. If no line goes, write nothing and make no
   backup.
3. Write `known_hosts.old` with the complete previous content, durably
   (`settings::replace_durably`). It replaces an older `known_hosts.old`,
   as `ssh-keygen -R` does. If that fails, stop: `known_hosts` stays
   untouched.
4. Replace `known_hosts` the same way. Right before the rename, read the
   file again; if its content is no longer what step 1 read (OpenSSH or a
   second instance wrote meanwhile), give up and report it: the user tries
   again. The writer lock covers only this process; this check makes the
   window with other processes small, as small as `ssh-keygen -R` leaves
   it.
5. If `known_hosts` is a symbolic link, the app changes nothing and says
   to use `ssh-keygen -R`: a rename would replace the link with a file.
6. On Unix the new file gets mode 0600 (the temporary file's), stricter
   than the usual 0644; OpenSSH accepts both. On Windows it takes the
   permissions of the `.ssh` folder, as a file OpenSSH creates there.

## 5. The command

`forget_host_key { hostname, port }` returns `{ removed }`, the number of
lines removed. It removes only for a host whose changed key the app refused
in this run (`AppState::changed_host_keys`): a web view that runs foreign
script cannot clear an entry first and then answer the question for a new
key itself. The mark is used up by a removal and stays after 0 or an
error. Desktop only: on Android it fails; there removing and adding
the host forgets the key (Android spec 2026-10-27, addendum of
2026-11-13). The host name is checked as a saved host's is
(`known_hosts::is_acceptable_hostname`); the port must not be 0. The call goes through `logged` into the log file
(`forget_host_key` with the result, never the host name).

It takes host name and port, not a saved host's ID: the error box of the
first start connects a host that is not saved yet. The gate above, that
the backend refused a changed key for that host first, came after the
review: without it a web view running foreign script could clear an entry
and then answer the question for a new key itself.

## 6. Where it appears

- `connect_host` reports a changed key (`HostKeyDecision::Mismatch`) with
  a code of its own, `host_key_changed`. `host_key_rejected` stays for a
  key the user did not confirm and for the control connection that meets
  another key than the terminal connection's (`PairIdentityRejected`). The
  reconnect series stops at both, as before: neither is a network error.
- A `Mismatch` caused by a `@revoked` line is no changed key, and removing
  the host's lines cannot help, because the removal keeps that line.
  `known_hosts::refusal` tells three reasons apart; the same reason also
  comes back when the file changed while the question was open
  (`Confirmation::Changed`). Only `Changed` keeps `host_key_changed`, the
  mark and the button. The other two keep `host_key_rejected`, get no mark
  (an older one goes) and a message of their own:
  - `RevokedKey`, a `@revoked` line covers the presented key: "The host key
    of {host} is marked as revoked in known_hosts (a @revoked line), so
    aidevbridge refuses it. Someone may be intercepting the connection. If
    the server really uses this key again, remove that line by hand."
  - `RevocationLine`, a `@revoked` line of the presented type for another
    key would still refuse it after the removal, whatever else the file
    holds for the host (`lookup` counts it as an entry, stricter than
    OpenSSH, which asks): "known_hosts holds a @revoked line for {host}
    with another key of this type. aidevbridge reads it as an entry for the
    host, so it refuses this key, and removing the host's entries would not
    change that. If you're sure the server's key is right, edit known_hosts
    by hand."
- The notice of the failed host in the sidebar, for `host_key_changed`,
  gets a "Remove old key…" button next to Retry. It opens a confirmation
  bar in the notice, like the one before Remove host:
  - question: "Remove the old host key of {host}?"
  - note: "Only if you know the server was set up again. aidevbridge keeps
    the old entries in known_hosts.old, and the next connection shows the
    new key's fingerprint to compare."
  - buttons: Cancel (focused first) and Remove key.
- On "Remove key": the command runs. With `removed` ≥ 1 the app connects
  again, as Retry does, and the host key question appears. With 0 the
  notice says "known_hosts has no entry for {host} that aidevbridge can
  remove. …", with the host as `known_hosts` names it, and the button
  goes. An error stays in the notice with its text and the button. The
  host goes from failed to failed, which nothing else announces, so both
  results are announced in the live region. Another saved host with the same
  name and port (another user, say) that was refused too loses its button
  after a removal, because its entries are gone as well: its notice says
  that the old key was removed and to connect again. A removal in the "Add
  host" overlay does not do this: the button of such a saved host then
  answers to connect first.
- The first start gets the same button and bar: in the error box under a
  suggestion and under the form's error. The focus stays on "Remove key"
  while the call runs.
- While the call runs, no connection starts, neither to the host in the
  sidebar nor anywhere in the first start: it would still read the old key,
  be refused, and the next removal would find nothing.
- Not on Android, and not in the notice of the control connection.
- The desktop message for a changed key names the button first and keeps
  `ssh-keygen -R` as the other way: "… If you're sure, choose Remove old
  key and compare the new key's fingerprint when aidevbridge asks (or
  remove the entry from ~/.ssh/known_hosts with ssh-keygen -R
  "{host}")." The text stays true
  where the message appears without the button (Details, Copy
  diagnostics).

## 7. The question after a removal

The question's first sentence says that a new key is expected on the first
connection. Right after a removal that is wrong: the user expects a new
key because the server changed. The backend remembers, until the app
quits, the hosts whose key it removed, and `HostKeyRequest` carries
`after_removal: true` for them. The question then says instead: "You
removed the old key of this host. Trust this key only if its fingerprint
is the one the server shows now." The mark goes when a key for the host
is saved. A line that names other hosts too goes whole (§3), so their
literal names get the mark as well.

## 8. Text that changes

- SECURITY.md: the app no longer only appends to `known_hosts`; it removes
  a host's lines on request, with the backup.
- docs/guide/data.md ("only appends"), docs/guide/hosts.md (the new
  button), docs/guide/limits.md if it names `ssh-keygen -R`.
- The doc comments of `WRITERS`, `forget_host`, `forget_host_key_path`,
  `changed_host_key_message` and their tests.
- CHANGELOG [Unreleased] ### Added; `docs/stand.md`; the roadmap.

## 9. Tests

- Removal: every row of §3 on its own, the result read back with `lookup`
  (never `Mismatch` from a line without a marker for the host), CRLF and a
  missing final newline, a byte that is not UTF-8, nothing to remove (no
  write, no `.old`), the backup byte for byte, a failing backup (nothing
  changed), a file changed between read and rename (nothing changed), a
  symbolic link (nothing changed, where the system allows links).
- Command: desktop path, Android refusal, a bad host name, port 0.
- `classify_connect_error`: `Mismatch` gives `host_key_changed`, `Unknown`
  still `host_key_rejected`.
- Frontend: the button only for `host_key_changed`, the bar and its focus,
  connect after `removed` ≥ 1, the text for 0 and for an error, no button
  on Android, the question's other sentence with `after_removal`.

## 10. Decisions beyond E9b

Made by me, to report to the maintainer:

1. Alias lines go whole, as with `ssh-keygen -R`.
2. Pattern lines stay (§3).
3. A broken line of another host does not block the removal (§3).
4. A symbolic link is not rewritten (§4).
5. A code of its own, `host_key_changed` (§6).
6. The other sentence in the question after a removal (§7).
7. Host name and port rather than a saved host's ID (§5).
8. The removal only after a refused changed key of this run (§5), added
   after the review.
9. The other names on a removed alias line get the question's other
   sentence too (§7).
10. Old temporary copies beside `known_hosts` go with the next removal
    (§4).
11. A revoked key gets its own message and no button (§6), added after the
    second review.
12. Lines with an invalid marker are skipped as in OpenSSH and kept by the
    removal (§3), and a key refused only by a revocation line gets its own
    message and no button (§6); both measured and added on 2026-12-20.
