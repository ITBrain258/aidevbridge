# AgentBridge local patch to russh 0.67.1

This directory preserves the published russh 0.67.1 source, with local
channel-close, channel-end observation, manual receive window and
authentication reply changes. It
is not a new upstream release. Original copyright notices and the Apache-2.0
package license remain intact; the local changes use the same license.
Every changed upstream file starts with a two-line notice (Apache-2.0
section 4(b)); most changed blocks also carry a marker comment
(`AgentBridge local patch` or `AgentBridge local modifications`). The complete
list of changed and added files is under "Changed files" below. `LICENSE-APACHE` supplies the standard
license text, which the published crate does not include as a separate file.

Upstream repository: <https://github.com/Eugeny/russh> (formerly
warp-tech/russh, which redirects there).
The published `.cargo_vcs_info.json` records commit
`44cdd087752f990b02e32ed6558c39050d3bc715`, subdirectory `russh`, the commit
of the tag `v0.67.1`.
The published `.crate` archive (`https://static.crates.io/crates/russh/russh-0.67.1.crate`)
has SHA-256 `40833aaf5f9a97e05238fc541e7439389c61588b5b9249bc74bf93e13821b50f`,
the checksum of the crates.io index. It holds 99 files, 1,538,670 bytes;
all of them are in this directory, unchanged except the documented source
modifications. `UPSTREAM-SHA256SUMS` records the unmodified archive files.
The manifest itself has SHA-256
`238bf1ed61d1cf9e1cd020540c5884291df7e3e545c9c1d14765fc1ac09e7249`.
The copied upstream `Cargo.lock` remains an upstream artifact; the workspace's
root `Cargo.lock` controls AgentBridge builds.

On 2026-10-30 the patch moved from 0.63.2 to 0.65.0. The local changes were
merged three-way with `git merge-file` (this directory at 0.63.2, the
published 0.63.2, verified against the earlier `UPSTREAM-SHA256SUMS`, and the
published 0.65.0). Eight of the nine changed files had upstream changes too;
six blocks conflicted, each one where both sides only added lines, and keep
both: in `src/client/mod.rs` the `ChannelWindowCredit` message next to
`HostKeysProve`/`SendGlobalRequest`, the `priority_sender` field and its
constructor value next to `agent_session_binding`, and the test includes next
to upstream's new tests; in `src/client/encrypted.rs` the local `manual`
binding before upstream's `#[allow(clippy::collapsible_if)]`, twice. 0.65.0
fixes three client advisories (GHSA-3hm4-p7h4-rvwp, GHSA-4p9f-7p9m-5vfg,
GHSA-fw5c-8223-6h42; see SECURITY.md), and upstream #788 keeps a session usable
when a signer fails after PK_OK. None of upstream's changes makes a local
change unnecessary: Close handling, the end observer, the manual receive
window and the authentication replies have no upstream equivalent in 0.65.0.

`src/tests/channel_end_observer.rs` now also names the `Handle` fields
`priority_sender` and `agent_session_binding`: it had not compiled since the
manual receive window (2026-10-21) added the first, because the vendored tests
did not run in the app's CI then.

On 2026-11-05 the patch moved from 0.65.0 to 0.65.1 the same way (this
directory at 0.65.0, the published 0.65.0, verified against the earlier
`UPSTREAM-SHA256SUMS`, and the published 0.65.1). Upstream changed 17 files;
only `src/client/mod.rs` is also one of the nine locally changed files, and it
merged without conflict, its local hunks line for line as before. 0.65.1
fixes the two low advisories of 2026-11-03: for GHSA-9264-jvgf-6w2f the
client's `kex_done` runs only after `check_server_key` accepted the server,
for GHSA-736f-c93q-9fwx the agent server checks again after a confirmation
whether it was locked or the key removed (see SECURITY.md). It also accepts
ECDSA host key signatures with zero-padded scalars, rejects a too short packet
under an EtM MAC by its real minimum, makes the agent client treat a FAILURE
reply to lock, unlock, removal and extension requests as an error, keeps the
comment of a public key file in `load_public_key`, and lets the server handle
a wrong `first_kex_packet_follows` guess under strict kex. The manifest drops
the `compat-0_14` feature of `generic-array` and no longer enables the default
features of the optional `aws-lc-rs`, which the app does not use. None of
these changes makes a local change unnecessary. Upstream's
`tests/test_window_adjust.rs` and `tests/auth_signer_failure.rs` use the 0.65
server API now and compile as published.

On 2026-11-23 the patch moved from 0.65.1 to 0.65.4 the same way (this
directory at 0.65.1, the published 0.65.1, verified against the earlier
`UPSTREAM-SHA256SUMS`, and the published 0.65.4). Upstream changed 19 files;
four of them are also locally changed. `src/client/mod.rs` merged without
conflict. The other three conflicted at one place each, and for one reason:
upstream added `Encrypted::close_from_peer` in `src/session.rs`, whose body is
line for line the local `remote_close`, and calls it from the same two places
in `src/client/encrypted.rs` and `src/server/encrypted.rs`. The resolution
takes upstream's function and drops `remote_close`. So the pending-data case of
the Close change (reply to a received Close at once and drop unsent data) is
upstream now; the rest of the Close change stays, because upstream still
drops a Close that answers a local Close after the local Close removed the
channel entry (see below). The removal criteria of the patch report are
therefore not met.

0.65.4 fixes six advisories, three of them in client code (see SECURITY.md):
GHSA-ppq4-8rhp-9xrq (medium; the client queued a reply for every
USERAUTH_FAILURE and CHANNEL_OPEN_FAILURE, also for ones that answer nothing),
GHSA-66vf-xq4p-pg7q (the server's host key and its signature must be of the
negotiated host key algorithm) and GHSA-7qgr-cjxw-6vjf
(CHANNEL_OPEN_CONFIRMATION and CHANNEL_OPEN_FAILURE are only accepted for an
open that is still pending). GHSA-m6v5-wqxv-mffh is the server side of the
pending-data case above; its client side, reachable through `Handle::data`
or `Session::data`, was already covered by the local `remote_close`.
GHSA-vfx7-2c3m-7fq5 and GHSA-v3vc-7662-5hv7 are in agent server code, which
the app does not use. Upstream also takes `rsa` 0.10.0, `pkcs1` 0.8.0 and
`ssh-key` 0.7.0-rc.12 (the RSA key types are now `rsa::PrivateKey` and
`rsa::PublicKey`), drops `generic-array` 1 (MAC key lengths are const
generics, and MAC verification uses the `digest` crate's `verify_slice`),
checks that an RSA signature in a `hostkeys-prove-00@openssh.com` reply uses
an allowed hash, answers an unknown global request only if it wants a reply,
and sends a server's banner on the first authentication request. With
`ssh-key` 0.7.0-rc.12 a certificate key used as a CA key no longer parses
(upstream's test in `src/keys/key.rs` follows that). None of these changes makes another local
change unnecessary. One local test changed: since upstream ignores
CHANNEL_OPEN_FAILURE for an established channel and queues no reply for it,
`src/tests/channel_end_observer.rs` now checks the removed route only for a
pending open, and a new case checks that the failure ends nothing on an
established channel.

On 2026-12-06 the patch moved from 0.65.4 to 0.66.0 the same way (this
directory at 0.65.4, the published 0.65.4, verified against the earlier
`UPSTREAM-SHA256SUMS`, and the published 0.66.0). Upstream changed 50 files
and added 5; five of the changed ones are also locally changed
(`src/client/encrypted.rs`, `src/client/mod.rs`, `src/lib_inner.rs`,
`src/server/encrypted.rs`, `src/server/session.rs`), and all five merged
without conflict. In all five, `Decode` reads from a `Decoder` instead of a
byte slice (`ssh-encoding` 0.4.0-rc.2), and the RSA code is gated by
`key-rsa` instead of `rsa`. Three of them change more, none of it at a local
change: `src/server/encrypted.rs` carries the server half of the
GHSA-x27v-4rm5-89m6 fix (a certificate login needs a user certificate) and
computes a length with `remaining_len()` instead of `offset_from`;
`src/client/mod.rs` adds `Handle::authenticate_publickey_direct`, and
`authenticate_openssh_cert` takes a `PrivateKeyWithHashAlg`;
`src/client/encrypted.rs` writes the new direct public key request and signs a
certificate login with the key's hash algorithm. The new
`authenticate_publickey_direct` waits through the locally patched
`wait_recv_reply`, so it too reports a session that ends before the reply as
`Error::RecvError`. russh 0.66.1 (2026-12-05) adds only a server API
(`server::start_stream`) and changes tests; the app stays on 0.66.0.

0.66.0 fixes two advisories (see SECURITY.md): GHSA-x27v-4rm5-89m6 (high;
certificate roles were not checked, so a client could accept a user
certificate as the server's host key, and a server a host certificate for a
login) and GHSA-x28r-6p66-v6mv (agent server). Neither is reachable in the
app: its `check_server_key` refuses every certificate, and it runs neither a
server nor an agent server. 0.66.0 also puts the algorithms behind features
(the app names the features it uses in `src-tauri/Cargo.toml` and keeps the
algorithm set of 0.65.4, tested in `transport::russh_transport`), negotiates
the cipher separately for each direction, lets certificate authentication take
the hash algorithm, adds the post-quantum hybrid key exchanges
`mlkem768nistp256-sha256`, `mlkem1024nistp384-sha384` and
`sntrup761x25519-sha512` and ML-DSA hybrid keys (all behind features the app
leaves off), lists `ssh-dss` only with the DSA feature, and takes `ssh-key`
0.7.0-rc.13. russh and russh-util no longer enable Tokio's
`rt-multi-thread`; the app enables it in its own `tokio` dependency. None of
these changes makes a local change unnecessary.

On 2026-12-23 the patch moved from 0.66.0 to 0.67.1 the same way (this
directory at 0.66.0, the published 0.66.0, verified against the earlier
`UPSTREAM-SHA256SUMS`, and the published 0.67.1; 0.67.0 was yanked). Upstream
changed 36 files and added 4; all nine locally changed files are among them,
and 16 blocks in six files conflicted. Most of them keep both sides. Three
upstream changes needed a decision:

- **Read-paced receive window.** russh no longer refills a channel's window
  when data arrives but when the application takes the data out of the
  `Channel`. That does not replace the local manual window: the app takes
  terminal data out at once and queues it, and only what its own reader
  consumed may open the window again. So a manual channel is exempt:
  `Session::return_read_window` ignores read events for it (also the one a
  dropped read half sends), and arriving data goes through `consume_window`
  instead of upstream's `data_received`.
- **A channel queue of its own.** Upstream replaces the Tokio channel by a
  queue that joins consecutive data in one slot. The number of packets
  therefore no longer bounds what a peer can queue, only the window does.
  `consume_window` used to let the window saturate at zero and pass the data
  on; now it refuses data beyond the window, as `data_queued` does for every
  other channel.
  A message can also be larger than a packet now; the app splits it again
  where it relied on that (`pty_output.rs`, `owned_operations/stream.rs`).
- **One sender.** The new queue's sender cannot be cloned. Where the local
  change cloned it to end a route before its last message
  (CHANNEL_OPEN_FAILURE), `ChannelRef::into_sender` now takes it out, which
  drops the end writer at the same moment. The two test cases about raw
  sender clones lost that part, because no such clone can exist.

0.67.1 fixes eight advisories in `russh` (see SECURITY.md). Two reach the app:
GHSA-m769-ww2m-fh88 (medium; the default handler accepted every channel a
server opened and never freed it; it now rejects them, and the number of
channels is limited) and GHSA-2g9f-8rqf-xc75 (low; on a rekey the client now
compares the host key with the accepted one, and the app keeps that default).
Upstream also no longer offers the Diffie-Hellman groups 15 to 18 by default,
because of the cost for a server; the app names them itself (`kex_order` in
`src-tauri/src/transport/russh_transport.rs`). It asks for the releases
`ssh-key` 0.7 and `ssh-encoding` 0.4.1 instead of pre-releases; the app's
`Cargo.lock` has 0.7.1 and 0.4.3.
None of upstream's changes makes a local change unnecessary.

Validation on 2026-11-05 (Rust 1.97.1, Windows): a byte-identical copy of
this directory in a temporary workspace, with the production features
(`cargo test -p russh --lib --tests --no-default-features --features
ring,flate2,rsa -- --test-threads=4`), unchanged. 231 library tests passed,
among them the 10 Close and 15 end-observer cases of this patch, and all 35
integration tests in 15 targets, among them upstream's window-adjust and
signer-failure tests. `.github/workflows/vendored.yml` runs the same command
on Linux. The app's 730 tests passed against the patched 0.65.1,
including the loopback tests named below for the manual window and the
authentication replies (`--test-threads=4`). The move to 0.65.0 on
2026-10-30 was validated the same way, with the two upstream test files
adapted to the 0.65.0 server API in the test copy only.

Validation on 2026-11-23 (Rust 1.97.1, Windows), the same way: 244 library
tests passed, among them the 10 Close and 16 end-observer cases of this
patch and upstream's new tests for the six advisories, and all 35
integration tests in 15 targets; `.github/workflows/vendored.yml` passed 257
library tests on Linux. The app's 803 tests passed against the patched
0.65.4 (`--test-threads=4`), including the loopback tests named below; the
live tests against a test host did not run in it. Since upstream's
`close_from_peer`, the Close cases for a received Close with unsent data and
for a remote-initiated Close pass on upstream code alone; the cases for the
acknowledgement of a local Close (`close_patch_local_close_ack_*`,
`close_patch_deferred_local_close_*`) and
`end_patch_close_requires_established_or_retained_ack_route` still check the
local gate.

Validation on 2026-12-06 (Rust 1.97.1, Windows), the same way, with the
features of `src-tauri/Cargo.toml`: 247 library tests passed, among them the
Close and end-observer cases of this patch, and all integration tests,
among them upstream's new `tests/test_cert_role.rs` for GHSA-x27v. The app's
799 tests passed against the patched 0.66.0 (`--test-threads=4`), including
the loopback tests named below.

Validation on 2026-12-23 (Rust 1.97.1, Windows), the same way: 273 library
tests passed, among them the Close and end-observer cases of this patch and
two new ones for the manual window, and all 46 integration tests. Without
the exemption and the refusal described above, the two new cases fail. The
app's 874 library tests passed against the patched 0.67.1 (`--test-threads=4`),
including the loopback tests named below, and the live tests and the
acceptance suite against hosts with tmux 3.3a and 3.6 (Linux) and 3.8 (macOS).

The local change retains a one-bit expected-Close state in an existing
`ChannelRef` after local Close. Only Close may use this state; ordinary channel
messages still require an established encrypted channel. A received Close
replies immediately when needed and removes channel state, including unsent
outbound data, instead of waiting for further peer window space; since 0.65.4
upstream's `close_from_peer` does that part, which was the local
`remote_close` before. Local Close/EOF/flush behavior remains unchanged. The
local change touches no cryptographic code, algorithm, dependency version or
feature; the features the app requests are chosen in `src-tauri/Cargo.toml`.

Packet-dispatch regressions are in `src/tests/channel_close_patch.rs`, included
by both the client and server test modules. For the reason, exact scope,
validation status and eventual removal criteria, see
[`russh-channel-close-patch.md`](../../docs/reviews/2026-09-11-neutral/russh-channel-close-patch.md);
it describes the patch on 0.63.2, where `Encrypted::remote_close` was still
local.

The 2026-09-12 addition provides a sender-free `ChannelEndObserver` for locally
opened client channels. Validated EOF, exit status (including zero), exit signal
and accepted Close become sticky before bounded message delivery; Close is also
recorded before reply bookkeeping. Session termination is recorded before
shutdown/termination callbacks, on local or received disconnect, and on Session
drop. Dropping the unique dispatcher route is visible on its own. A short synchronous admission gate shares the same
mutex; observers retain neither a channel sender nor a Session. Common inbound
and server constructors explicitly provide `None`, not a liveness assertion.
Existing channel messages, handlers and Close acknowledgements are preserved.
After an accepted OpenFailure removes a route, only its queue sender is kept
for final message delivery; the rest of the unique ChannelRef is dropped before
that send can wait on a full queue. The gate in front of it is upstream's: since 0.65.4
it accepts OpenFailure only for an open that is still pending
(`is_pending_channel_open`).

Direct regressions are in `src/tests/channel_end_observer.rs`, included only in
the existing client test module. The vendored change only provides the
observer. AgentBridge's PTY owner consumes it in
`src-tauri/src/transport/russh_transport/owned_operations.rs`, and the bound
W/J attach confirmation (`src-tauri/src/tmux/attach_confirmation.rs`) builds on
that owner. Current status is tracked in [`docs/stand.md`](../../docs/stand.md).

The 2026-10-21 addition gives locally opened client session channels an
optional manual receive window, so that a terminal's output reaches the peer's
window only as fast as the application consumes it. Upstream enlarged every
channel's window when data arrived (since 0.67 when the application takes the
data out, see above); under unbounded output (`yes`, a large
`cat`) the application's bounded output queue then overflowed and the terminal
channel ended. `Handle::channel_open_session_manual_window(window)` opens a
session channel that advertises `window` instead of `Config::window_size` and
returns a `WindowCredit` with it. For such a channel, received `CHANNEL_DATA`
and `CHANNEL_EXTENDED_DATA` only reduce the receive window; upstream's
`WINDOW_ADJUST` is skipped, and data beyond the window is dropped. The application returns consumed bytes
with `WindowCredit::credit`, which never blocks or awaits: credit accumulates
in a shared counter until at least a quarter of the window or 32 KiB is
pending, whichever is less. Only then does one `Msg::ChannelWindowCredit` go
to the session over its existing unbounded priority queue, which is not held
back by pending outbound data; at most one is outstanding per channel. The
session sends one `WINDOW_ADJUST` for the whole pending amount, capped so that
the window never exceeds its advertised size, and nothing for a channel that
has already closed. Every other channel keeps the automatic window byte for
byte: `channel_open_session` and the other channel types still advertise
`Config::window_size`, and channels the peer opens and the whole server side
are unchanged.

Changed for it: `src/channels/{mod.rs,channel_ref.rs}`,
`src/client/{mod.rs,session.rs,encrypted.rs}`, `src/session.rs` and the
re-export in `src/lib_inner.rs`; new: `src/channels/window_credit.rs`. Since
0.67.1 `src/tests/manual_window.rs` covers the accounting. AgentBridge's
loopback tests against a real russh server cover the rest, in `src-tauri/src/transport/russh_transport/operation_tests.rs`
(`operation_flooded_pty_*`, `operation_unread_flood_*`,
`operation_finite_flood_*`, `operation_second_pty_*`,
`operation_eight_flooding_ptys_*`, `operation_exec_keeps_russhs_own_window`).
The PTY owner opens its channels with it in
`src-tauri/src/transport/russh_transport/owned_operations.rs` and returns
credit when the terminal's output queue (`pty_output.rs`) hands a chunk to its
reader.

The 2026-10-22 addition changes what the client's authentication calls return
when the session ends before the server answers. Upstream turns the closed
reply channel into `AuthResult::Failure` with an empty method set, which reads
like a server refusal with no remaining methods; a server that disconnects
after too many attempts, or a dropped network, then looked like "method not
offered". The password, `none`, public key and certificate calls now return
`Error::RecvError`, as upstream's keyboard-interactive wait already does; the
signer-based calls (`authenticate_publickey_with`,
`authenticate_certificate_with`, `authenticate_gssapi_with_mic`) return a
`SendError`, as they do when sending to the closed session fails. Replies the
server actually sent are unchanged, including an empty method list.

Changed for it: `src/client/mod.rs`. No vendored test covers it.
AgentBridge's loopback test against a real russh server does, in
`src-tauri/src/transport/russh_transport/connect_tests.rs`
(`a_session_ending_during_password_auth_is_a_connection_error`).

## Changed files

Compared with the published 0.67.1 archive, these upstream files are modified;
each starts with the two-line notice:

- `src/channels/channel_ref.rs`
- `src/channels/mod.rs`
- `src/client/encrypted.rs`
- `src/client/mod.rs`
- `src/client/session.rs`
- `src/lib_inner.rs` (re-exports `ChannelEndObserver`, `ChannelEndSnapshot` and
  `WindowCredit`)
- `src/server/encrypted.rs`
- `src/server/session.rs`
- `src/session.rs` (since 0.65.4 only for the manual receive window)

These files are added:

- `src/channels/end_observer.rs`
- `src/channels/window_credit.rs`
- `src/tests/channel_close_patch.rs`
- `src/tests/channel_end_observer.rs`
- `src/tests/manual_window.rs`
- `AGENTBRIDGE-PATCH.md`, `LICENSE-APACHE` and `UPSTREAM-SHA256SUMS`

All other files are byte-identical with the published archive.
