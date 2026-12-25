//! Tauri commands and the byte bridge to the WebView.
//!
//! Security model (spec 2026-07-25 §8.3): the WebView gets only these
//! semantic commands, no `ssh_exec(cmd)` and no raw command line. Every
//! remote command line is built only by `remote::build`, here through
//! `TmuxClient` and `Transport::exec`.
//!
//! Each `#[tauri::command]` is a thin wrapper on purpose: it unpacks
//! `State`/`AppHandle`, fills in defaults and calls an `_impl` function of
//! the same name (or its `_tagged_impl` form). That function knows only
//! `&Arc<AppState>` and, where needed, a sink (`OutputSink`,
//! `HostKeyRequestSink`), and no Tauri type. Integration tests call these
//! functions directly, without a running Tauri application
//! (`tests/integration_commands.rs`). Only the wrappers themselves have no
//! automatic test: unpacking `State`, filling in defaults, building the
//! `PaneIdentity`, and the local network request in `connect_host`.

use crate::connection::{
    CommandTransport, ConnectionEvents, ControlStateEvent, HostConnection, PairIdentityRejected,
    TerminalTransportLostEvent, COMMAND_TIMEOUT, SESSION_WALK_TIMEOUT,
};
use crate::settings::{self, AuthKind, HostEntry};
use crate::ssh::known_hosts::{self, HostKeyDecision};
use crate::ssh::{AuthError, AuthMethod};
use crate::tmux::attach_confirmation::{
    absolute_probe, named_probe, parse_clients, process_command, registered_with_process,
    registration_ready, verify_process, SocketBinding, Unverified,
};
use crate::tmux::inventory::{
    InventoryOutcome, MeasuredVersion, PaneId, ServerIdentity, SessionId, WindowId,
};
use crate::tmux::session_binding::PaneIdentity;
use crate::tmux::{
    ClientFeatures, CreateOutcome, OwnSocket, OwnTmuxClient, ServerAbsent, SocketKind, TmuxClient,
    TmuxSocket, DEFAULT_SOCKET_NAME,
};
use crate::transport::connect_control::{
    ConnectControl, ConnectError as ConnectFailure, ConnectLimits,
};
use crate::transport::operation_control::{ExecError, ExecReason, OperationControl};
use crate::transport::{HostKeyPolicy, HostSpec, PtyHandle, Transport};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
#[cfg(test)]
use tokio::sync::mpsc;
use tokio::sync::{oneshot, Notify};

/// Spec 2026-07-25 §5.1: up to five attempts, then an error.
const MAX_NAME_ATTEMPTS: u32 = 5;

/// How long `TofuPolicy::decide` waits for an answer from `respond_host_key`
/// before an unanswered host key counts as refused (TOFU, spec 2026-07-25
/// §8.1). 60 seconds: while `decide` waits, the SSH handshake itself hangs
/// BEFORE authentication (`check_server_key` runs in the handshake; see
/// `RusshTransport::connect_prepared_with`). OpenSSH's
/// server-side `LoginGraceTime` (default 120 s) drops such a connection by
/// itself when the whole handshake takes longer. 60 s leaves a wide margin,
/// so that a user who agrees right at the limit does not get an accepted key
/// on a connection that is already dead.
const HOST_KEY_PROMPT_TIMEOUT: Duration = Duration::from_secs(60);

const MAX_CONNECT_ATTEMPTS: usize = 32;

enum HostSlot {
    Pending {
        control: ConnectControl,
        expiry: oneshot::Sender<()>,
    },
    Building {
        control: ConnectControl,
        _expiry: oneshot::Sender<()>,
    },
    Ready(Arc<HostConnection>),
}

impl HostSlot {
    fn ready(&self) -> Option<Arc<HostConnection>> {
        match self {
            Self::Ready(transport) => Some(transport.clone()),
            _ => None,
        }
    }

    fn control(&self) -> Option<&ConnectControl> {
        match self {
            Self::Pending { control, .. } | Self::Building { control, .. } => Some(control),
            Self::Ready(_) => None,
        }
    }
}

struct PendingHostKey {
    sender: oneshot::Sender<bool>,
    control: ConnectControl,
    deadline: tokio::time::Instant,
}

/// Credit window of the ack backpressure (spec 2026-07-25 §9.1), on purpose
/// well above the channel's SSH window (`pty_output::WINDOW`, 384 KiB) and far
/// below xterm.js's `DISCARD_WATERMARK` of 50 MB (V31): the aim is that the
/// renderer never comes near the discard limit, not to use up the limit.
/// 1 MiB lets ordinary bursts through without constant ack round trips at a
/// normal pace.
///
/// `pub`, not only crate-internal: the integration test
/// `ack_backpressure_actually_stalls_and_then_resumes` in
/// `tests/integration_commands.rs` derives its flood size AND its expected
/// value from this constant instead of repeating fixed numbers. If the window
/// changes, the test follows it instead of checking something other than
/// intended.
pub const ACK_WINDOW_BYTES: u64 = 1 << 20;

/// From this many unacknowledged events on, the pump lets output gather before
/// it sends the next one (`AckGate::pace`). An event costs the page several
/// milliseconds however small it is, and tmux sends a flood in pieces of about
/// 100 bytes, faster than the page works them off: hundreds of events, with
/// three flooding tiles tens of thousands, piled up in the page below
/// `ACK_WINDOW_BYTES`, and input in every other tile waited behind them
/// (`docs/messungen/messung-2026-12-24-input-beside-flood.md`).
const PACED_EVENTS: usize = 2;

/// At most this long the pump lets output gather. After that it goes on
/// without an ack, so a page that rests for a while (an app in the background)
/// is still held only by `ACK_WINDOW_BYTES` and `STALL_TIMEOUT`.
const PACE_LIMIT: Duration = Duration::from_millis(100);

/// How long the pump waits for credit before it closes the terminal as
/// stalled.
///
/// The value is a CHARACTERIZATION, not a measurement. It fires only when a
/// chunk gets no room in the window for this long. A slow but progressing
/// renderer restarts the limit with every chunk that goes through, because
/// `wait_for_room_cancel_or_stall` sets it up per CALL (see
/// `wait_for_room_cancel_or_stall_budget_is_per_call_not_per_session`); an
/// ack that frees too little room for the waiting chunk does not restart it.
/// Known legitimate delay: xterm.js's `setTimeout` processing, in the order of
/// milliseconds to a few seconds, inferred from the library's architecture,
/// not measured. If the guard fires in a manual run without a real stall,
/// raise THIS CONSTANT; do not remove the guard.
///
/// Lower bound: the integration tests (`tests/integration_commands.rs`) run
/// against this real value, not an injected one. Several tests there flood
/// the ack window on purpose and then watch the pump over windows from a few
/// hundred milliseconds to several seconds (for example
/// `ack_backpressure_actually_stalls_and_then_resumes`,
/// `a_stalled_session_does_not_take_the_whole_connection_down`). Lowering it
/// well below about 15 s starts to race these windows: the guard could then
/// close a session that the test still meant to check as "held back on
/// purpose, but healthy".
///
/// `pub`, not only crate-internal, for the same reason as `ACK_WINDOW_BYTES`
/// above: `a_stalled_session_does_not_take_the_whole_connection_down` derives
/// its wait from THIS constant (`STALL_TIMEOUT + 30s`) instead of repeating a
/// fixed number. If the limit changes, the test follows it instead of running
/// into a limit that has nothing to do with the guard any more.
pub const STALL_TIMEOUT: Duration = Duration::from_secs(30);

/// UX spec §5.6: deadline of the optional history capture when opening.
const HISTORY_TIMEOUT: Duration = Duration::from_secs(2);

/// UX spec §5.6, remaining time: this much of the open's deadline must be left
/// after the capture's deadline.
const HISTORY_RESERVE: Duration = Duration::from_millis(300);

/// UX spec §5.6: at most this much history; older lines are dropped.
const HISTORY_MAX_BYTES: usize = 2 * 1024 * 1024;

/// UX spec §5.6: size of the history chunks in `terminal://output`.
const HISTORY_CHUNK_BYTES: usize = 32 * 1024;

/// State of the running application. Held in an `Arc` (not directly in
/// Tauri's own `manage`/`State` lifetime), so that the pump (`TerminalPump`)
/// can hold a `'static` (weak) reference to it without depending on an
/// `AppHandle`. That keeps the `_impl` functions free of Tauri and so
/// testable outside a running application.
pub struct AppState {
    /// The app's own socket for all tmux calls of this state. In production
    /// `settings::default_socket()`, replaceable in a debug build (see
    /// `from_env`). Tests set their own socket through `with_own_socket`, so
    /// that a test run against the same VM does not collide with another
    /// user's sessions on the production socket. As an `OwnSocket` it is never
    /// the default socket (default socket spec 2026-10-25 §6.1).
    pub own_socket: OwnSocket,
    /// The user's default socket: only read, and attached to only through the
    /// guard. In the product `default`; tests point it to a test socket with
    /// `with_default_socket_name`, so that no automatic test touches the real
    /// one (default socket spec 2026-10-25 §6.1).
    pub default_socket: TmuxSocket,
    // The same short synchronous lock reserves, publishes and removes attempts.
    // No network, channel cleanup or file IO is awaited while it is held.
    hosts: std::sync::Mutex<HashMap<String, HostSlot>>,
    terminals: std::sync::Mutex<TerminalRegistry>,
    next_host_id: AtomicU64,
    next_generation: AtomicU64,
    // Short synchronous mutations only; response resolution is serialized
    // against cancellation through ConnectControl. No lock spans an await.
    pending_host_key: std::sync::Mutex<HashMap<u64, PendingHostKey>>,
    next_request_id: AtomicU64,
    /// The hosts (`known_hosts::host_token`) whose old key "Remove old key"
    /// removed in this run (`hosts::forget_host_key`): their next host key
    /// question says so instead of "expected the first time" (design
    /// 2026-12-19 §7). An entry goes when a key for the host is saved.
    removed_host_keys: std::sync::Mutex<std::collections::HashSet<String>>,
    /// The hosts (as in `removed_host_keys`) the TOFU policy refused in this
    /// run because `known_hosts` holds another key for them. Only for these
    /// does `hosts::forget_host_key` remove anything: a web view that runs
    /// foreign script cannot clear a host's entry before the app has refused
    /// its key (design 2026-12-19 §5). An entry goes with the removal, when
    /// the host's key is accepted as known, and when a key for it is saved.
    changed_host_keys: std::sync::Mutex<std::collections::HashSet<String>>,
}

impl Default for AppState {
    fn default() -> Self {
        Self::with_own_socket(settings::default_socket())
    }
}

/// The name under which `removed_host_keys` keeps a host: its `known_hosts`
/// name, lowercased as `known_hosts::lookup` compares names.
fn removed_key_name(host: &str, port: u16) -> String {
    known_hosts::host_token(host, port).to_ascii_lowercase()
}

/// Locks one of the registries (`hosts`, `terminals`, `pending_host_key`),
/// also after a panic under that lock. With `lock().unwrap()`, every command
/// that needs the registry would fail after such a panic until the app
/// restarts, disconnecting and closing included. The changes under these
/// locks are a few inserts, removals or assignments without an `await` (see
/// the fields above); a panic in between leaves at worst a stale entry that
/// the next teardown or connect attempt replaces. `settings.rs` and
/// `local_network.rs` treat their locks the same way.
fn registry<T>(mutex: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl AppState {
    /// State of the running app (`lib.rs`): the own socket from
    /// `settings::app_socket()`, in a debug build possibly from
    /// `AIDEVBRIDGE_TMUX_SOCKET` (UX spec §9.3, written for the old name
    /// `AGENTBRIDGE_TMUX_SOCKET`), and the default socket's name from
    /// `settings::default_socket_name()`. A name that is set but invalid
    /// aborts the start instead of silently landing on the production socket;
    /// the debug build has a console window for the message.
    ///
    /// Not `Default` on purpose: the unit tests build their state with
    /// `AppState::default()` and must not depend on the environment.
    pub fn from_env() -> Self {
        let own = settings::app_socket().unwrap_or_else(|error| panic!("{error}"));
        let default = settings::default_socket_name().unwrap_or_else(|error| panic!("{error}"));
        // If both pointed to the same server, its sessions would be listed
        // twice.
        assert_ne!(
            own, default,
            "the own and the default tmux socket must differ"
        );
        Self::with_own_socket(own).with_default_socket_name(default)
    }

    /// A state on the given own tmux socket; panics if the name is not a
    /// plain own socket name. Tests pass a socket of their own, so that runs
    /// against a VM do not collide with a user's sessions on the same machine.
    pub fn with_own_socket(own_socket: String) -> Self {
        Self {
            own_socket: OwnSocket::new(own_socket).unwrap_or_else(|error| panic!("{error}")),
            default_socket: TmuxSocket::default_named(DEFAULT_SOCKET_NAME),
            hosts: std::sync::Mutex::new(HashMap::new()),
            terminals: std::sync::Mutex::new(TerminalRegistry::default()),
            next_host_id: AtomicU64::new(0),
            next_generation: AtomicU64::new(0),
            pending_host_key: std::sync::Mutex::new(HashMap::new()),
            removed_host_keys: std::sync::Mutex::new(std::collections::HashSet::new()),
            changed_host_keys: std::sync::Mutex::new(std::collections::HashSet::new()),
            next_request_id: AtomicU64::new(0),
        }
    }

    /// The default socket under another name. `from_env` passes
    /// `settings::default_socket_name()` (`default`, or the debug override
    /// `AIDEVBRIDGE_TMUX_DEFAULT_SOCKET`); tests pass a test socket.
    pub fn with_default_socket_name(mut self, name: String) -> Self {
        self.default_socket = TmuxSocket::default_named(name);
        self
    }

    /// The own socket as a socket for reading.
    pub fn own_tmux_socket(&self) -> TmuxSocket {
        TmuxSocket::own(&self.own_socket)
    }

    /// The socket for reading for `kind`.
    pub fn tmux_socket(&self, kind: SocketKind) -> TmuxSocket {
        match kind {
            SocketKind::App => self.own_tmux_socket(),
            SocketKind::Default => self.default_socket.clone(),
        }
    }

    /// The finished connection to `host_id`; `None` if the host is unknown or
    /// only reserved. The `hosts` lock covers only the lookup and is free
    /// again on return, so the caller may await with the `Arc`. Code that has
    /// to check more under the same lock (together with `terminals`, say)
    /// reads `hosts` directly.
    fn ready_host(&self, host_id: &str) -> Option<Arc<HostConnection>> {
        let hosts = registry(&self.hosts);
        hosts.get(host_id).and_then(HostSlot::ready)
    }

    /// For tests and diagnosis only: whether a finished connection is kept for
    /// `host_id`.
    pub async fn has_host(&self, host_id: &str) -> bool {
        self.ready_host(host_id).is_some()
    }

    /// For tests and diagnosis only: whether an open PTY channel is kept for
    /// `(host_id, session)` on the own socket.
    pub async fn has_terminal(&self, host_id: &str, session: &str) -> bool {
        registry(&self.terminals).contains_key(&session_key(host_id, SocketKind::App, session))
    }

    /// Notes the names whose old key was removed (`removed_host_keys`):
    /// `known_hosts` names (`known_hosts::host_token`), lowercased, as
    /// `known_hosts::Removed` lists them.
    pub(crate) fn note_host_keys_removed(&self, names: &[String]) {
        registry(&self.removed_host_keys).extend(names.iter().cloned());
    }

    /// Whether the old key of `host` on `port` was removed and no new key has
    /// been saved since (`removed_host_keys`).
    fn host_key_was_removed(&self, host: &str, port: u16) -> bool {
        registry(&self.removed_host_keys).contains(&removed_key_name(host, port))
    }

    /// A key for the host was saved: it is neither "removed" nor "changed"
    /// any more (`removed_host_keys`, `changed_host_keys`).
    fn host_key_saved(&self, host: &str, port: u16) {
        registry(&self.removed_host_keys).remove(&removed_key_name(host, port));
        registry(&self.changed_host_keys).remove(&removed_key_name(host, port));
    }

    /// Notes that the key of `host` on `port` was refused as changed
    /// (`changed_host_keys`).
    pub(crate) fn note_host_key_changed(&self, host: &str, port: u16) {
        registry(&self.changed_host_keys).insert(removed_key_name(host, port));
    }

    /// Takes the mark of a refused changed key (`changed_host_keys`): true if
    /// it was there. `hosts::forget_host_key` asks before it removes and
    /// puts the mark back if nothing went.
    pub(crate) fn take_host_key_changed(&self, host: &str, port: u16) -> bool {
        registry(&self.changed_host_keys).remove(&removed_key_name(host, port))
    }

    /// Registers the response channel awaited asynchronously by the policy.
    fn register_host_key_request(
        &self,
        control: ConnectControl,
        deadline: tokio::time::Instant,
    ) -> (u64, oneshot::Receiver<bool>) {
        let id = self.next_request_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        registry(&self.pending_host_key).insert(
            id,
            PendingHostKey {
                sender: tx,
                control,
                deadline,
            },
        );
        (id, rx)
    }

    /// Removes a request without answering it. `HostKeyRequestGuard` calls
    /// this when a prompt ends for any reason (answered, expired, cancelled,
    /// not delivered). A `respond_host_key` that arrives later for the same
    /// `id` no longer finds the entry and gets an error (see
    /// `respond_host_key_impl`).
    fn forget_host_key_request(&self, id: u64) {
        registry(&self.pending_host_key).remove(&id);
    }

    /// For `respond_host_key_impl`: `true` if a waiting request was found and
    /// answered; `false` if `id` is unknown (already answered, expired or
    /// cancelled), its deadline has passed or its connect attempt has ended.
    fn resolve_host_key_request(&self, id: u64, accept: bool) -> bool {
        // Bind first: the guard of this lookup drops at the end of the `let`,
        // before `with_active` locks the same mutex again. A `match` or
        // `if let` on `registry(..)` would keep the guard alive as a
        // scrutinee temporary to the end of the expression
        // (`clippy::significant_drop_in_scrutinee`, enabled in `lib.rs`).
        let control = registry(&self.pending_host_key)
            .get(&id)
            .map(|p| p.control.clone());
        let Some(control) = control else { return false };
        control
            .with_active(|| {
                let pending = registry(&self.pending_host_key).remove(&id);
                pending.is_some_and(|pending| {
                    tokio::time::Instant::now() < pending.deadline
                        && pending.sender.send(accept).is_ok()
                })
            })
            .unwrap_or(false)
    }
}

/// Pending reservations expire even if their IPC response never reaches a view.
pub fn begin_connect_impl(state: &Arc<AppState>) -> Result<String, ConnectError> {
    begin_connect_with_limits(state, ConnectLimits::default())
}

fn begin_connect_with_limits(
    state: &Arc<AppState>,
    limits: ConnectLimits,
) -> Result<String, ConnectError> {
    let control = ConnectControl::new(limits);
    let deadline = control.deadline();
    let (expiry, ended) = oneshot::channel();
    let host_id;
    {
        let mut hosts = registry(&state.hosts);
        if hosts
            .values()
            .filter(|slot| slot.control().is_some())
            .count()
            >= MAX_CONNECT_ATTEMPTS
        {
            return Err(ConnectError {
                code: "connect_capacity",
                message: "Too many connection attempts are already pending.".into(),
            });
        }
        host_id = next_host_id(&state.next_host_id);
        hosts.insert(host_id.clone(), HostSlot::Pending { control, expiry });
    }
    let weak = Arc::downgrade(state);
    let expired_id = host_id.clone();
    tauri::async_runtime::spawn(async move {
        tokio::select! {
            _ = ended => return,
            _ = tokio::time::sleep_until(deadline) => {},
        }
        if let Some(state) = weak.upgrade() {
            let mut hosts = registry(&state.hosts);
            if hosts
                .get(&expired_id)
                .is_some_and(|slot| slot.control().is_some())
            {
                if let Some(slot) = hosts.remove(&expired_id) {
                    if let Some(control) = slot.control() {
                        // Record the elapsed total budget before releasing the
                        // attempt; expiry is distinct from a user cancellation.
                        let _ = control.with_active(|| ());
                    }
                }
            }
        }
    });
    Ok(host_id)
}

struct ConnectAttempt {
    state: Arc<AppState>,
    host_id: String,
    control: ConnectControl,
    published: bool,
}

impl ConnectAttempt {
    fn take(state: &Arc<AppState>, host_id: String) -> Result<Self, ConnectError> {
        let control = {
            let mut hosts = registry(&state.hosts);
            if !matches!(hosts.get(&host_id), Some(HostSlot::Pending { .. })) {
                return Err(ConnectError {
                    code: "connect_cancelled",
                    message: "Connection attempt is no longer available.".into(),
                });
            }
            let Some(HostSlot::Pending { control, expiry }) = hosts.remove(&host_id) else {
                unreachable!()
            };
            control.with_active(|| ()).map_err(connect_failure)?;
            hosts.insert(
                host_id.clone(),
                HostSlot::Building {
                    control: control.clone(),
                    _expiry: expiry,
                },
            );
            control
        };
        Ok(Self {
            state: state.clone(),
            host_id,
            control,
            published: false,
        })
    }

    fn publish(&mut self, transport: Arc<HostConnection>) -> Result<String, ConnectError> {
        let mut hosts = registry(&self.state.hosts);
        if !matches!(hosts.get(&self.host_id), Some(HostSlot::Building { .. })) {
            return Err(connect_failure(
                self.control
                    .with_active(|| ())
                    .err()
                    .unwrap_or(ConnectFailure::Cancelled),
            ));
        }
        self.control
            .with_active(|| {
                transport.start_monitor();
                hosts.insert(self.host_id.clone(), HostSlot::Ready(transport));
                self.published = true;
                self.host_id.clone()
            })
            .map_err(connect_failure)
    }
}

impl Drop for ConnectAttempt {
    fn drop(&mut self) {
        if self.published {
            return;
        }
        let mut hosts = registry(&self.state.hosts);
        self.control.cancel();
        hosts.remove(&self.host_id);
    }
}

/// An open PTY channel and its ack window. `generation` settles the reopen
/// race (see `owns_current_entry`): when `close_terminal` closes a session
/// and `open_terminal` creates a new entry for the same key right after, the
/// still running pump of the OLD entry must not tear the NEW entry out of the
/// map during its own cleanup.
///
/// `cancel` wakes a pump that waits in `AckGate::wait_for_room` or in
/// `rx.recv()` when ITS entry is removed (`close_terminal`, `kill_session`,
/// `disconnect_host` or a replacing `open_terminal`). Without this signal
/// `wait_for_room` waits for an `ack()` that never comes for a removed
/// session, and the pump (with its `AckGate`, sink and channel output) stays
/// until the stall guard fires (`STALL_TIMEOUT`). On purpose NOT part of
/// `AckGate` itself: the backpressure (credit bookkeeping, the chain up to
/// the SSH window) stays unchanged; the cancel signal only steers the pump
/// from outside (see `wait_for_room_cancel_or_stall`).
struct OpenTerminal {
    open_id: String,
    // `Arc`, not `PtyHandle` directly: `send_input_tagged_impl` and
    // `resize_terminal_tagged_impl` need a reference from this map that
    // outlives the `state.terminals` lock, WITHOUT removing the entry (it
    // stays open). An `Arc::clone()` is cheap and is taken while the lock is
    // held; the lock drops right after, and the actual `write()`/`resize()`
    // runs entirely without it (see the comment before `send_input_impl`).
    // `PtyHandle::request_close` takes `&self`, so `close_entry` can close
    // the channel through the `Arc` even while a send or resize still holds
    // a second clone.
    pty: Arc<PtyHandle>,
    ack: Arc<AckGate>,
    cancel: Arc<Notify>,
    generation: u64,
}

/// Stops forwarding and hands cleanup to the existing bounded channel owner.
/// Returning here does not claim a remote close acknowledgement.
fn close_entry(entry: OpenTerminal) {
    entry.cancel.notify_one();
    entry.pty.request_close();
}

#[derive(Default)]
struct TerminalRegistry {
    open: HashMap<String, OpenTerminal>,
    pending: HashMap<String, PendingTerminal>,
}

struct PendingTerminal {
    generation: u64,
    control: OperationControl,
    open_id: String,
}

impl std::ops::Deref for TerminalRegistry {
    type Target = HashMap<String, OpenTerminal>;
    fn deref(&self) -> &Self::Target {
        &self.open
    }
}

impl std::ops::DerefMut for TerminalRegistry {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.open
    }
}

/// Owns the local intent before channel_open_session can send anything.
/// Close, Kill, replacement and Disconnect invalidate this same generation.
struct TerminalAttempt {
    state: Arc<AppState>,
    key: String,
    generation: u64,
    control: OperationControl,
}

impl TerminalAttempt {
    fn reserve(
        state: &Arc<AppState>,
        host_id: &str,
        socket: SocketKind,
        session: &str,
        open_id: &str,
        host: &Arc<HostConnection>,
    ) -> Result<Self, String> {
        let key = session_key(host_id, socket, session);
        let generation = state.next_generation.fetch_add(1, Ordering::Relaxed);
        let control = OperationControl::new(COMMAND_TIMEOUT);
        {
            let mut terms = registry(&state.terminals);
            let hosts = registry(&state.hosts);
            let current = hosts.get(host_id).and_then(HostSlot::ready);
            if !current.is_some_and(|current| Arc::ptr_eq(&current, host)) {
                return Err("host disconnected during terminal setup".into());
            }
            if !terms.pending.contains_key(&key)
                && terms
                    .pending
                    .keys()
                    .filter(|key| belongs_to_host(key, host_id))
                    .count()
                    >= 4
            {
                return Err("too many terminal setups are already pending for this host".into());
            }
            if let Some(pending) = terms.pending.insert(
                key.clone(),
                PendingTerminal {
                    generation,
                    control: control.clone(),
                    open_id: open_id.into(),
                },
            ) {
                pending.control.cancel();
            }
            if let Some(entry) = terms.remove(&key) {
                close_entry(entry);
            }
        }
        Ok(Self {
            state: state.clone(),
            key,
            generation,
            control,
        })
    }
}

impl Drop for TerminalAttempt {
    fn drop(&mut self) {
        let mut terms = registry(&self.state.terminals);
        if terms
            .pending
            .get(&self.key)
            .is_some_and(|pending| pending.generation == self.generation)
        {
            terms.pending.remove(&self.key);
            self.control.cancel();
        }
    }
}

fn invalidate_terminal(terms: &mut TerminalRegistry, key: &str, open_id: Option<&str>) {
    if terms
        .pending
        .get(key)
        .is_some_and(|pending| open_id.is_none_or(|id| pending.open_id == id))
    {
        if let Some(pending) = terms.pending.remove(key) {
            pending.control.cancel();
        }
    }
    if terms
        .get(key)
        .is_some_and(|entry| open_id.is_none_or(|id| entry.open_id == id))
    {
        if let Some(entry) = terms.remove(key) {
            close_entry(entry);
        }
    }
}

/// Outcome of a credit wait in the pump. Three values, not `bool`: "got no
/// credit" has two causes with different meanings, an intended removal of
/// the session (`Cancelled`, the entry is already gone) and a renderer that
/// no longer acknowledges (`Stalled`, the entry still exists and has to be
/// removed). The pump ends on both; its cleanup in `TerminalPump::run` tells
/// them apart by whether it still owns the entry (`owns_current_entry`).
#[derive(Debug, PartialEq, Eq)]
enum PumpDecision {
    /// Credit granted AND reserved: send on.
    Proceed,
    /// Cancel signal: one of the intended close paths (see
    /// `OutputSink::connection_lost`) has already removed the entry from the
    /// map. NOTHING reserved.
    Cancelled,
    /// Time limit: the chunk got no room within `stall_timeout`. NOTHING
    /// reserved.
    Stalled,
}

/// Waits for credit (`AckGate::wait_for_room`), for a cancel signal and for
/// the stall limit at the same time.
///
/// On `Cancelled` and `Stalled` NOTHING was reserved: `wait_for_room` checks
/// for room and reserves in the same poll, with no `await` in between, so a
/// dropped `wait_for_room` future has reserved nothing. `Notify::notified()`
/// and `tokio::time::sleep` can be dropped safely at any point.
///
/// `stall_timeout` is a PARAMETER, not a constant read here, so that the unit
/// tests (`commands/tests.rs`) can use short values instead of waiting thirty
/// seconds, and so that the per-call meaning shows in the signature.
///
/// The pump calls it (`TerminalPump::forward`); the unit tests check that it
/// returns on a cancel and on a stall instead of waiting forever.
async fn wait_for_room_cancel_or_stall(
    ack: &AckGate,
    cancel: &Notify,
    len: u64,
    stall_timeout: Duration,
) -> PumpDecision {
    tokio::select! {
        _ = ack.wait_for_room(len) => PumpDecision::Proceed,
        _ = cancel.notified() => PumpDecision::Cancelled,
        _ = tokio::time::sleep(stall_timeout) => PumpDecision::Stalled,
    }
}

/// Builds the map key for `(host_id, socket, session)`.
///
/// `host_id` is only ever `next_host_id`'s own output (`format!("h{n}")`, an
/// `h` and digits), so it cannot contain a `:`, and THAT is what
/// `belongs_to_host` below relies on.
///
/// `session` can be any string. tmux itself replaces `.` and `:` in session
/// names with `_` (spec 2026-07-25 V13, `tmux/names.rs`), but the names of
/// sessions created outside the app come from the host, and every terminal
/// command takes the name back from the WebView, checked only for emptiness
/// and control characters. The key stays unique for any string all the same,
/// because that depends only on the FIRST part: `belongs_to_host` cuts
/// `host_id` and the separator off the front and looks no further. A `:` in
/// a session name stays in the rest and cannot match another pair.
///
/// The separator itself is what keeps two DIFFERENT pairs from colliding
/// under plain concatenation, such as ("h1", "23") and ("h12", "3").
///
/// The socket stands between host and name (default socket spec 2026-10-25
/// §5): sessions of the same name can exist on the own and on the default
/// socket. Its identifier (`app`/`default`) contains no separator, and the
/// name stays the rest.
fn session_key(host_id: &str, socket: SocketKind, session: &str) -> String {
    format!("{host_id}:{}:{session}", socket.as_str())
}

/// Whether `key` (as built by `session_key`) belongs to `host_id`; used by
/// `disconnect_host_impl` to find all terminals of a host and by
/// `TerminalAttempt::reserve` to count a host's pending opens. Checks the
/// separator explicitly, so that `host_id` "h1" does not match a session of
/// `host_id` "h10", as a bare `key.starts_with(host_id)` would (see the unit
/// tests).
fn belongs_to_host(key: &str, host_id: &str) -> bool {
    key.strip_prefix(host_id)
        .and_then(|rest| rest.strip_prefix(':'))
        .is_some()
}

/// Hands out `host_id`s of the form `h<n>`, ascending and unique within one
/// run of the application. Not persisted (a constraint: no local database for
/// session state); the lasting identifier of a configured host lives in
/// `settings::HostEntry::id`, not here.
fn next_host_id(counter: &AtomicU64) -> String {
    let n = counter.fetch_add(1, Ordering::Relaxed);
    format!("h{n}")
}

/// Whether the pump that just ended (`my_generation`) still owns the map entry
/// it wants to clean up. `current_generation` is `None` when there is no entry
/// at all any more (already closed elsewhere; nothing to do then either). A
/// pure decision function without map access on purpose, so that the race
/// argument stays unit-testable without a `PtyHandle`, which cannot be built
/// without an SSH channel.
fn owns_current_entry(current_generation: Option<u64>, my_generation: u64) -> bool {
    current_generation == Some(my_generation)
}

/// The text the WebView shows for a failed connection attempt.
///
/// `AuthError::user_message()` has a carefully worded message for each
/// variant, tested to be pairwise distinct; this is its only production
/// caller. `e.to_string()` gives only the short display text
/// ("passphrase required"). The loss would cost most for `AgentUnavailable`:
/// on Windows its message names the PowerShell command that Windows 11 needs,
/// because the ssh-agent service is disabled there by default.
///
/// `downcast_ref` instead of a text comparison: authentication returns
/// `Result<(), AuthError>`, and the transport turns it into an
/// `anyhow::Error` with `?`, without `.context()`, so the variant stays in
/// the error. `anyhow::Error::downcast_ref` also finds it behind a
/// `.context()` layer, so a context added later does not break this (see
/// `auth_error_message_survives_context_and_falls_back_for_other_errors`).
///
/// A DELIBERATE trade, not a side effect: `user_message()` returns
/// `&'static str`, so the detail that `KeyUnreadable(detail)`,
/// `AgentUnavailable(detail)` and the other variants carry is LOST here: the
/// failed path, the operating system error, the method that was tried.
/// `e.to_string()` would have passed it on. The log file has only the
/// error's code (log file spec 2026-12-19 §3.2), so it holds no detail
/// either. The message is better for the user and worse for a bug report;
/// only once there is a place for it (a detail field in the DTO) is it worth
/// carrying the detail as well.
fn auth_error_message(e: &anyhow::Error) -> String {
    match e.downcast_ref::<AuthError>() {
        Some(auth) => auth.user_message().to_string(),
        None => e.to_string(),
    }
}

/// Typed error of `connect_host` (MVP spec §4.8). Error types of a
/// `#[tauri::command]` with `serde::Serialize` arrive in the WebView as a
/// plain object (`{ code, message }`), not as a bare string. The same pattern
/// as `SessionError` below, for the same purpose: the sidebar has to tell
/// "passphrase required" from "wrong password" to show the right input field
/// (`buildHostNotice` in `sidebar.ts`), without matching the English message
/// text from `auth.rs`. Matching prose that this backend writes itself would
/// break silently at the next change of wording (see the doc comment of
/// `SessionError` for the same rule).
///
/// `message` is the readable error message; `code` comes IN ADDITION, not as
/// a replacement. The host key texts are in UX spec §10; the frontend reads
/// only the codes.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ConnectError {
    pub code: &'static str,
    pub message: String,
}

impl ConnectError {
    /// For errors that arise before any classification of the sign-in (the
    /// home directory cannot be found, `known_hosts` is unreadable, say):
    /// the same code that `classify_connect_error` gives an error that is NOT
    /// an `AuthError`.
    fn other(message: impl Into<String>) -> Self {
        Self {
            code: "other",
            message: message.into(),
        }
    }
}

fn connect_failure(error: ConnectFailure) -> ConnectError {
    let code = match error {
        ConnectFailure::Cancelled => "connect_cancelled",
        ConnectFailure::DeadlineExceeded
        | ConnectFailure::NetworkTimeout
        | ConnectFailure::AuthTimeout
        | ConnectFailure::TofuTimeout => "connect_timeout",
        ConnectFailure::PreparationBusy | ConnectFailure::NetworkCapacity => "connect_capacity",
        ConnectFailure::PreparationFailed
        | ConnectFailure::ResolverFailed
        | ConnectFailure::AlreadyActive => "other",
    };
    ConnectError {
        code,
        message: error.to_string(),
    }
}

/// The message for a changed host key (`Mismatch`, UX spec §10). On the
/// desktop the notice offers "Remove old key" beside it
/// (`hosts::forget_host_key`, design 2026-12-19 §6); the message names that
/// and, for a file the app does not rewrite, `ssh-keygen -R`. Android has no
/// `ssh-keygen` and no access to the file; there the app forgets the key
/// when the user removes the host (`remove_host_impl`, Android spec
/// 2026-10-27, the addendum on forgetting host keys), and the message says
/// exactly that.
fn changed_host_key_message(host: &str, android: bool) -> String {
    if android {
        format!(
            "The host key of {host} has changed. Someone may be intercepting the connection \
             — or the server was reinstalled. If you're sure, remove the host in aidevbridge, \
             add it again and compare the new key's fingerprint before you trust it."
        )
    } else {
        format!(
            "The host key of {host} has changed. Someone may be intercepting the connection \
             — or the server was reinstalled. If you're sure, choose Remove old key and \
             compare the new key's fingerprint when aidevbridge asks (or remove the entry \
             from ~/.ssh/known_hosts with ssh-keygen -R \"{host}\")."
        )
    }
}

/// `classify_connect_error` for an attempt of `policy`, with the cases it
/// cannot see in the decision alone: a key refused because of a `@revoked`
/// line (`known_hosts::Refusal`) is refused as `Mismatch` too, but it is no
/// changed key. It keeps `host_key_rejected`, so that the notice offers no
/// "Remove old key", which would remove valid lines and still refuse the key
/// (design 2026-12-19 §6), and a message of its own. The reasons of the
/// attempt itself (cancel, deadlines) still come first.
fn classify_refusal(e: &anyhow::Error, policy: &TofuPolicy, host: &str) -> ConnectError {
    let refusal = *policy.refusal.lock().unwrap();
    let message = match refusal {
        _ if e.downcast_ref::<ConnectFailure>().is_some() => None,
        Some(known_hosts::Refusal::RevokedKey) => Some(format!(
            "The host key of {host} is marked as revoked in known_hosts (a @revoked line), so \
             aidevbridge refuses it. Someone may be intercepting the connection. If the server \
             really uses this key again, remove that line by hand."
        )),
        Some(known_hosts::Refusal::RevocationLine) => Some(format!(
            "known_hosts holds a @revoked line for {host} with another key of this type. \
             aidevbridge reads it as an entry for the host, so it refuses this key, and \
             removing the host's entries would not change that. If you're sure the server's key \
             is right, edit known_hosts by hand."
        )),
        Some(known_hosts::Refusal::Changed) | None => None,
    };
    match message {
        Some(message) => ConnectError {
            code: "host_key_rejected",
            message,
        },
        None => classify_connect_error(e, policy.last_decision(), host),
    }
}

/// Classifies a failed connect attempt as a `ConnectError` (MVP spec §4.8):
/// `message` is the readable error message (`connect_host_with_known_hosts`,
/// the wrapper around `connect_host_core` below, still hands out only
/// `message` for its existing callers), and `code` comes in addition.
///
/// After the reasons of the attempt itself (cancel, deadlines, capacity),
/// `host_key_decision` is checked before the sign-in errors: a host key that
/// the TOFU policy refused is NOT an `AuthError` (the connection fails before
/// any sign-in attempt, see `TofuPolicy` and
/// `RusshTransport::connect_prepared_with`) and so needs a message of its
/// own, written here. Both texts are in UX spec §10; the code is
/// `host_key_rejected` for a key the user did not confirm and
/// `host_key_changed` for a changed one (design 2026-12-19 §6).
///
/// `host` is the name `known_hosts` keeps the host under
/// (`known_hosts::host_token`: the host on port 22, otherwise `[host]:port`),
/// because that is the name under which the user looks for the old entry to
/// remove. It is read only for `Mismatch`; a caller that passes no decision
/// names no host.
fn classify_connect_error(
    e: &anyhow::Error,
    host_key_decision: Option<HostKeyDecision>,
    host: &str,
) -> ConnectError {
    if let Some(error) = e.downcast_ref::<ConnectFailure>() {
        return connect_failure(*error);
    }
    match host_key_decision {
        Some(HostKeyDecision::Unknown) => ConnectError {
            code: "host_key_rejected",
            message: "The host key wasn't confirmed, so aidevbridge didn't connect.".to_string(),
        },
        // A code of its own: on the desktop the notice then offers "Remove
        // old key" (design 2026-12-19 §6).
        Some(HostKeyDecision::Mismatch) => ConnectError {
            code: "host_key_changed",
            message: changed_host_key_message(host, cfg!(target_os = "android")),
        },
        // `Known` (the key was in `known_hosts` already, or the user accepted
        // it) and `None` (the connection failed BEFORE any TOFU decision, in
        // the TCP connect, say) are both NOT a refused host key: the error
        // then belongs to the sign-in classification below.
        Some(HostKeyDecision::Known) | None => {
            let message = auth_error_message(e);
            let code = match e.downcast_ref::<AuthError>() {
                Some(AuthError::PassphraseRequired) | Some(AuthError::PassphraseWrong) => {
                    "passphrase_required"
                }
                Some(AuthError::PasswordWrong) => "password_required",
                Some(AuthError::HostUnreachable) => "host_unreachable",
                Some(AuthError::MethodNotOffered(_))
                | Some(AuthError::MultiFactorRequired(_))
                | Some(AuthError::KeyUnreadable(_))
                | Some(AuthError::LegacyPemUnreadable)
                | Some(AuthError::SigningFailed)
                | Some(AuthError::AgentUnavailable(_))
                | Some(AuthError::AgentNoIdentities(_)) => "auth_rejected",
                None => "other",
            };
            ConnectError { code, message }
        }
    }
}

/// DTO from the WebView. `key_path: None` means "no explicit key path given"
/// and, without a password, is read as the ssh-agent (see
/// `resolve_auth_method`), not as a guessed default path: a guess would be a
/// silent assumption about user data that this DTO does not carry.
///
/// `passphrase`/`password` here and in `RepairAuthDto` are the only ways
/// `AuthMethod::Password` and `AuthMethod::Key { passphrase: Some(..) }` come
/// from the WebView. They are deserialized straight into `Zeroizing<String>`
/// (spec 2026-07-25 §8.5, the `serde` feature of `zeroize`, see the comment
/// in Cargo.toml), so from deserialization on the secret is in no plain
/// `String` any more.
///
/// What this does NOT mean, so that the question does not come back: Tauri
/// deserializes command arguments from an ALREADY built `serde_json::Value`
/// (`src/ipc/command.rs` in the `tauri` crate), so before that the plain text
/// lives in that value's `String`, and in the window anyway in immutable
/// JavaScript strings that nobody can overwrite. A complete fix would need a
/// `Raw` payload path of its own past the JSON parser; that is out of
/// proportion to the gain while the string in the WebView before it is
/// unprotected anyway. `Zeroizing` covers the longest and most travelled part
/// of the secret's life (connection setup, the way through several layers),
/// not the first millisecond.
///
/// NO `#[derive(Debug)]` on this type (see the hand-written `Debug` of
/// `AuthMethod` in `ssh/auth.rs` for the same reason): a derived `Debug`
/// would not redact anything here.
#[derive(serde::Deserialize)]
pub struct HostSpecDto {
    pub hostname: String,
    pub port: u16,
    pub user: String,
    pub key_path: Option<String>,
    #[serde(default)]
    pub passphrase: Option<zeroize::Zeroizing<String>>,
    #[serde(default)]
    pub password: Option<zeroize::Zeroizing<String>>,
}

/// Picks the `AuthMethod` from the raw DTO fields, for `connect_host_core`
/// and `repair_control_impl`. A pure function of its own, so that the
/// precedence rule is testable without any connection (spec 2026-07-25 §13,
/// level 1: unit tests without I/O).
///
/// Precedence: `key_path` BEFORE `password`. A user who filled in both
/// fields (while switching the form, say) clearly means key authentication
/// when a key path is set; otherwise `password` would mix two form branches
/// that exclude each other. `passphrase` makes sense only with `key_path`
/// (spec 2026-07-25 §8.4): without `key_path` it is silently dropped, never
/// taken for a password.
fn resolve_auth_method(
    key_path: Option<String>,
    passphrase: Option<zeroize::Zeroizing<String>>,
    password: Option<zeroize::Zeroizing<String>>,
) -> AuthMethod {
    match key_path {
        Some(p) => AuthMethod::Key {
            path: PathBuf::from(p),
            passphrase,
        },
        None => match password {
            Some(pw) => AuthMethod::Password(pw),
            None => AuthMethod::Agent,
        },
    }
}

/// Payload of `terminal://output`. `bytes` stays `Vec<u8>`, never `String`:
/// decoding each chunk on its own would break a multi-byte character that a
/// chunk boundary cuts, while xterm.js's stateful UTF-8 decoder joins the
/// halves (spec 2026-07-25 §9.1). Without `serde_bytes`, serde serializes
/// `Vec<u8>` as a JSON array of raw byte values, not as text; that already is
/// the "no decoding" property, and no extra mechanism is needed (see
/// `output_event_round_trips_bytes_exactly_even_across_a_split_utf8_boundary`).
#[derive(Clone, serde::Serialize)]
pub struct OutputEvent {
    pub host_id: String,
    pub session: String,
    pub bytes: Vec<u8>,
    pub open_id: String,
}

/// Abstraction over "deliver a chunk to the WebView", so that the pump and
/// the ack brake are testable without a running Tauri application. The
/// production implementation is `AppHandle` (below); tests supply
/// channel-based collectors.
///
/// `send` returns `false` when no further delivery is possible (the
/// counterpart of `AppHandle::emit(..).is_err()`); the pump then ends.
pub trait OutputSink: Send + Sync + 'static {
    fn send(&self, host_id: &str, session: &str, bytes: Vec<u8>) -> bool;

    /// Reports that a terminal connection ended WITHOUT an intended close
    /// having removed the entry from `state.terminals` first. The intended
    /// close paths are `close_terminal_impl`, `kill_session_impl`,
    /// `disconnect_host_impl` and a replacing `open_terminal` for the same
    /// key. Called only where the pump (`TerminalPump`), during its own
    /// cleanup, finds that it still owns the map entry (`owns_current_entry`)
    /// and the host is still connected. All four intended close paths remove
    /// the entry BEFORE that point, so `owns_current_entry` is already
    /// `false` and this call does not happen. An intended close therefore
    /// never produces this signal by construction, not through an extra case
    /// that could be forgotten.
    ///
    /// Default implementation: a no-op, the same pattern as
    /// `HostKeyRequestSink::notify_persist_failed`. Test sinks that do not
    /// care about this event need not implement it.
    fn connection_lost(&self, _host_id: &str, _session: &str) {}

    fn send_open(&self, host_id: &str, session: &str, _open_id: &str, bytes: Vec<u8>) -> bool {
        self.send(host_id, session, bytes)
    }

    fn connection_lost_open(&self, host_id: &str, session: &str, _open_id: &str) {
        self.connection_lost(host_id, session);
    }
}

impl OutputSink for AppHandle {
    fn send(&self, host_id: &str, session: &str, bytes: Vec<u8>) -> bool {
        self.send_open(host_id, session, "", bytes)
    }

    fn send_open(&self, host_id: &str, session: &str, open_id: &str, bytes: Vec<u8>) -> bool {
        self.emit(
            "terminal://output",
            OutputEvent {
                host_id: host_id.to_string(),
                session: session.to_string(),
                bytes,
                open_id: open_id.into(),
            },
        )
        .is_ok()
    }

    fn connection_lost(&self, host_id: &str, session: &str) {
        self.connection_lost_open(host_id, session, "");
    }

    fn connection_lost_open(&self, host_id: &str, session: &str, open_id: &str) {
        let _ = self.emit(
            "terminal://connection-lost",
            ConnectionLostEvent {
                host_id: host_id.to_string(),
                session: session.to_string(),
                open_id: open_id.into(),
            },
        );
    }
}

/// Payload of `terminal://connection-lost`; see the doc comment of
/// `OutputSink::connection_lost` for how it differs from an intended close.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ConnectionLostEvent {
    pub host_id: String,
    pub session: String,
    pub open_id: String,
}

/// Pure credit bookkeeping for the ack backpressure (spec 2026-07-25 §9.1).
/// Free of async and Tauri types on purpose, so that it is unit-testable
/// without a runtime. `in_flight` counts bytes already sent to the WebView
/// but not yet acknowledged through `ack_output`.
#[derive(Debug)]
struct AckWindow {
    capacity: u64,
    in_flight: u64,
    /// The unacknowledged bytes of each event, the oldest first.
    events: VecDeque<u64>,
}

impl AckWindow {
    fn new(capacity: u64) -> Self {
        Self {
            capacity,
            in_flight: 0,
            events: VecDeque::new(),
        }
    }

    /// Whether `len` more bytes may be sent without exceeding the window, OR
    /// the window is empty right now. The second case is the way out for a
    /// single chunk larger than the whole window: without it no ack could
    /// ever make enough room, and the pump would hang forever.
    fn has_room(&self, len: u64) -> bool {
        self.in_flight == 0 || self.in_flight + len <= self.capacity
    }

    fn reserve(&mut self, len: u64) {
        self.in_flight += len;
        self.events.push_back(len);
    }

    /// Saturating: an oversized or repeated ack from the renderer must never
    /// let `in_flight` underflow. That would wreck the bookkeeping for the
    /// rest of the session (a panic in a debug build, a wrapped count in a
    /// release build).
    fn release(&mut self, mut len: u64) {
        self.in_flight = self.in_flight.saturating_sub(len);
        while let Some(oldest) = self.events.front_mut() {
            if *oldest > len {
                *oldest -= len;
                break;
            }
            len -= *oldest;
            self.events.pop_front();
        }
    }

    #[cfg(test)]
    fn in_flight(&self) -> u64 {
        self.in_flight
    }
}

/// Async wrapper around `AckWindow`: blocks the pump until there is enough
/// room, woken by `ack_output`.
///
/// Assumes that at most ONE task calls `wait_for_room` at a time, which holds
/// because there is exactly one pump per open terminal and one `AckGate` per
/// terminal. `notify_one()` stores a wake-up if `ack()` runs before the pump
/// waits at all (see the Tokio docs on `Notify::notify_one`); that closes the
/// lost wake-up race for a single waiter. A second waiter on the same
/// `AckGate` at the same time would NOT be served fairly (`notify_one` wakes
/// any one, not necessarily the one that needs least); that is outside this
/// module's use, so it is left unsolved on purpose.
struct AckGate {
    window: std::sync::Mutex<AckWindow>,
    notify: Notify,
}

impl AckGate {
    fn new(capacity: u64) -> Self {
        Self {
            window: std::sync::Mutex::new(AckWindow::new(capacity)),
            notify: Notify::new(),
        }
    }

    /// Blocks until `len` more bytes may be sent, then reserves them. This is
    /// the actual brake: while the pump waits here, it does not call
    /// `rx.recv()` again; the channel's output queue (`pty_output`) is not
    /// drained, its bytes are not credited back to the SSH window, and the
    /// other side stops at the window limit (`WINDOW`). The remote
    /// `tmux attach` process blocks; the backpressure reaches all the way to
    /// it (spec 2026-07-25 §9.1).
    async fn wait_for_room(&self, len: u64) {
        loop {
            {
                let mut w = self.window.lock().unwrap();
                if w.has_room(len) {
                    w.reserve(len);
                    return;
                }
            }
            self.notify.notified().await;
        }
    }

    /// Waits until fewer than `PACED_EVENTS` events are unacknowledged, at most
    /// `PACE_LIMIT`. The pump calls it BEFORE it takes the next chunk: until
    /// then the output stays in the channel's queue (`pty_output`), which joins
    /// small packets to one chunk. A wake-up used up here is not missing in
    /// `wait_for_room`, which looks at the window before it waits.
    async fn pace(&self) {
        let fewer_events = async {
            while self.window.lock().unwrap().events.len() >= PACED_EVENTS {
                self.notify.notified().await;
            }
        };
        let _ = tokio::time::timeout(PACE_LIMIT, fewer_events).await;
    }

    /// Called by `ack_output`: frees `len` bytes and wakes a waiting pump.
    fn ack(&self, len: u64) {
        self.window.lock().unwrap().release(len);
        self.notify.notify_one();
    }
}

/// Payload of `hostkey://request`: asks the user whether to trust a host key
/// not known so far (TOFU, spec 2026-07-25 §8.1). `fingerprint` is already
/// the SHA256 fingerprint in the format of `ssh-keygen -lf`, NEVER the raw
/// base64 key, which nobody compares by hand.
///
/// `expires_at_unix_ms` mirrors the backend's monotonic deadline of this
/// request for the countdown in the WebView. Whether an acceptance still
/// counts, the backend always checks against the monotonic deadline itself;
/// a wall clock that was set differently does not extend it.
#[derive(Debug, Clone, serde::Serialize)]
pub struct HostKeyRequest {
    pub request_id: u64,
    pub host: String,
    pub port: u16,
    pub key_type: String,
    pub fingerprint: String,
    pub expires_at_unix_ms: u64,
    /// The user removed the host's old key in this run ("Remove old key"):
    /// the question then does not call the key expected on a first
    /// connection (design 2026-12-19 §7).
    pub after_removal: bool,
}

/// Abstraction over "report a host key prompt to the WebView", the same
/// pattern as `OutputSink` above and for the same reason: `TofuPolicy`
/// (below) has to stay testable without a running Tauri application.
/// `request` returns `false` when no delivery is possible (no WebView
/// reachable any more); `TofuPolicy::decide` treats that like any other
/// missing answer: refusal, never acceptance.
pub trait HostKeyRequestSink: Send + Sync + 'static {
    fn request(&self, req: &HostKeyRequest) -> bool;

    fn request_closed(&self, _event: &HostKeyRequestClosed) {}

    fn control_state(&self, _event: ControlStateEvent) {}

    fn terminal_transport_lost(&self, _event: TerminalTransportLostEvent) {}

    /// Reports that a host key the user already accepted could NOT be saved to
    /// `known_hosts` (an `eprintln!` alone would be invisible in a packaged
    /// application without a console). The connection of THIS one
    /// acceptance goes on (`decide` still returns `true`); the event only
    /// tells the user that the next connection to this host will ask again,
    /// instead of leaving them puzzled by a prompt repeated without comment.
    ///
    /// Default implementation: a no-op. Test sinks that do not care about
    /// this event (`commands/tofu_tests.rs`, `commands/connect_tests.rs`)
    /// need not implement it.
    fn notify_persist_failed(&self, _host: &str, _port: u16, _message: &str) {}
}

impl HostKeyRequestSink for AppHandle {
    fn request(&self, req: &HostKeyRequest) -> bool {
        self.emit("hostkey://request", req.clone()).is_ok()
    }

    fn request_closed(&self, event: &HostKeyRequestClosed) {
        let _ = self.emit("hostkey://request-closed", event.clone());
    }

    fn control_state(&self, event: ControlStateEvent) {
        crate::event_log::event(
            "control_state",
            Some(&event.host_id),
            &[("state", event.state.name())],
        );
        let _ = self.emit("control://state", event);
    }

    fn terminal_transport_lost(&self, event: TerminalTransportLostEvent) {
        crate::event_log::event("transport_lost", Some(&event.host_id), &[]);
        let _ = self.emit("terminal://transport-lost", event);
    }

    /// `host` is the host's name, so the log file gets only that it failed.
    fn notify_persist_failed(&self, host: &str, port: u16, message: &str) {
        crate::event_log::event("known_hosts_write_failed", None, &[]);
        let _ = self.emit(
            "hostkey://persist-failed",
            HostKeyPersistFailure {
                host: host.to_string(),
                port,
                message: message.to_string(),
            },
        );
    }
}

struct ConnectionEventSink(Arc<dyn HostKeyRequestSink>);

impl ConnectionEvents for ConnectionEventSink {
    fn control_state(&self, event: ControlStateEvent) {
        self.0.control_state(event);
    }
    fn terminal_transport_lost(&self, event: TerminalTransportLostEvent) {
        self.0.terminal_transport_lost(event);
    }
}

/// Payload of `hostkey://persist-failed`; see the doc comment of
/// `HostKeyRequestSink::notify_persist_failed`.
#[derive(Debug, Clone, serde::Serialize)]
pub struct HostKeyPersistFailure {
    pub host: String,
    pub port: u16,
    pub message: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct HostKeyRequestClosed {
    pub request_id: u64,
    pub expires_at_unix_ms: u64,
    pub reason: &'static str,
}

struct HostKeyRequestGuard {
    state: Arc<AppState>,
    sink: Arc<dyn HostKeyRequestSink>,
    deadline: tokio::time::Instant,
    event: HostKeyRequestClosed,
}

impl Drop for HostKeyRequestGuard {
    fn drop(&mut self) {
        if self.event.reason == "cancelled" && tokio::time::Instant::now() >= self.deadline {
            self.event.reason = "expired";
        }
        self.state.forget_host_key_request(self.event.request_id);
        self.sink.request_closed(&self.event);
    }
}

/// Known keys are accepted and mismatches rejected without prompting. Unknown
/// keys wait asynchronously under the same cancellation owner as the connect.
struct TofuPolicy {
    known_hosts_text: String,
    known_hosts_path: PathBuf,
    state: Arc<AppState>,
    sink: Arc<dyn HostKeyRequestSink>,
    prompt_timeout: Duration,
    control: ConnectControl,
    last_decision: std::sync::Mutex<Option<HostKeyDecision>>,
    /// Why the key was refused, for a `Mismatch` (`known_hosts::refusal`):
    /// only `Changed` is a changed key, see `classify_refusal`.
    refusal: std::sync::Mutex<Option<known_hosts::Refusal>>,
}

impl TofuPolicy {
    #[cfg(test)]
    fn new(
        known_hosts_text: String,
        known_hosts_path: PathBuf,
        state: Arc<AppState>,
        sink: Arc<dyn HostKeyRequestSink>,
        prompt_timeout: Duration,
    ) -> Self {
        Self::with_control(
            known_hosts_text,
            known_hosts_path,
            state,
            sink,
            prompt_timeout,
            ConnectControl::new(ConnectLimits {
                tofu: prompt_timeout,
                ..ConnectLimits::default()
            }),
        )
    }

    fn with_control(
        known_hosts_text: String,
        known_hosts_path: PathBuf,
        state: Arc<AppState>,
        sink: Arc<dyn HostKeyRequestSink>,
        prompt_timeout: Duration,
        control: ConnectControl,
    ) -> Self {
        Self {
            known_hosts_text,
            known_hosts_path,
            state,
            sink,
            prompt_timeout,
            control,
            last_decision: std::sync::Mutex::new(None),
            refusal: std::sync::Mutex::new(None),
        }
    }

    /// The trust decision, rather than the original lookup alone. Accepted
    /// Unknown must not hide a later password/signature/deadline error.
    fn last_decision(&self) -> Option<HostKeyDecision> {
        *self.last_decision.lock().unwrap()
    }

    /// Notes why the key was refused. Only a changed key marks the host for
    /// "Remove old key" (`AppState::changed_host_keys`); for the other
    /// reasons removing entries cannot let the key in, the notice offers no
    /// button, and an older mark goes.
    fn refused(&self, host: &str, port: u16, refusal: known_hosts::Refusal) {
        *self.refusal.lock().unwrap() = Some(refusal);
        if refusal == known_hosts::Refusal::Changed {
            self.state.note_host_key_changed(host, port);
        } else {
            self.state.take_host_key_changed(host, port);
        }
    }
}

#[async_trait::async_trait]
impl HostKeyPolicy for TofuPolicy {
    fn known_key_types(&self, host: &str, port: u16) -> Vec<String> {
        known_hosts::key_types_for(&self.known_hosts_text, host, port)
    }

    async fn decide(&self, host: &str, port: u16, key_type: &str, key_b64: &str) -> bool {
        let decision = known_hosts::lookup(&self.known_hosts_text, host, port, key_type, key_b64);
        *self.last_decision.lock().unwrap() = Some(decision);
        match decision {
            HostKeyDecision::Mismatch => self.refused(
                host,
                port,
                known_hosts::refusal(&self.known_hosts_text, host, port, key_type, key_b64),
            ),
            HostKeyDecision::Known => {
                self.state.take_host_key_changed(host, port);
            }
            HostKeyDecision::Unknown => {}
        }
        if decision != HostKeyDecision::Unknown {
            return self
                .control
                .with_active(|| decision == HostKeyDecision::Known)
                .unwrap_or(false);
        }
        let fingerprint = match known_hosts::fingerprint(key_b64) {
            Ok(value) => value,
            Err(_) => return false,
        };
        let deadline = self
            .control
            .tofu_deadline()
            .min(tokio::time::Instant::now() + self.prompt_timeout);
        let expires_at_unix_ms = std::time::SystemTime::now()
            .checked_add(deadline.saturating_duration_since(tokio::time::Instant::now()))
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0);
        let registered = self.control.with_active(|| {
            self.state
                .register_host_key_request(self.control.clone(), deadline)
        });
        let Ok((id, receiver)) = registered else {
            return false;
        };
        let mut guard = HostKeyRequestGuard {
            state: self.state.clone(),
            sink: self.sink.clone(),
            deadline,
            event: HostKeyRequestClosed {
                request_id: id,
                expires_at_unix_ms,
                reason: "cancelled",
            },
        };
        let request = HostKeyRequest {
            request_id: id,
            host: host.to_string(),
            port,
            key_type: key_type.to_string(),
            fingerprint,
            expires_at_unix_ms,
            after_removal: self.state.host_key_was_removed(host, port),
        };
        if !self.sink.request(&request) {
            guard.event.reason = "unavailable";
            return false;
        }
        let accepted = match self.control.wait_for_tofu_until(deadline, receiver).await {
            Ok(Ok(value)) => {
                guard.event.reason = "answered";
                value
            }
            _ => {
                if tokio::time::Instant::now() >= deadline {
                    guard.event.reason = "expired";
                }
                false
            }
        };
        drop(guard);
        if !accepted {
            return false;
        }
        *self.last_decision.lock().unwrap() = Some(HostKeyDecision::Known);

        // File work must never block a Tokio worker or the synchronous answer
        // command. Admission stays bounded even if an accepted attempt is later
        // cancelled while a filesystem operation is still in progress.
        static PERSIST_SLOTS: std::sync::OnceLock<Arc<tokio::sync::Semaphore>> =
            std::sync::OnceLock::new();
        let slots = PERSIST_SLOTS
            .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(8)))
            .clone();
        let path = self.known_hosts_path.clone();
        let (owned_host, owned_type, owned_key) =
            (host.to_string(), key_type.to_string(), key_b64.to_string());
        let launched = self
            .control
            .with_active(|| match slots.try_acquire_owned() {
                Ok(permit) => Some(tokio::task::spawn_blocking(move || {
                    let _permit = permit;
                    known_hosts::append_if_still_unknown(
                        &path,
                        &owned_host,
                        port,
                        &owned_type,
                        &owned_key,
                    )
                })),
                Err(_) => None,
            });
        // The file is read again before the entry is written (point 15 of
        // the review of 2026-11-10): if it lists the host with another key
        // by now, the trusted key is a changed key after all and the
        // connection is refused as one. A failed read or write keeps the
        // connection, as the user trusted the key, and is reported.
        let persisted = match launched {
            Ok(Some(job)) => match self.control.wait_total(job).await {
                Ok(Ok(result)) => result,
                Ok(Err(_)) => Err(anyhow::anyhow!("Host key persistence worker failed.")),
                // The attempt was cancelled or ran out of time while the file
                // was read and written: it ends as such
                // (`classify_connect_error` reads the cancellation first).
                // The worker may still save the key the user trusted.
                Err(_) => return false,
            },
            Ok(None) => Err(anyhow::anyhow!(
                "Too many host key writes are already pending."
            )),
            Err(_) => return false,
        };
        match persisted {
            Ok(known_hosts::Confirmation::Changed(refusal)) => {
                *self.last_decision.lock().unwrap() = Some(HostKeyDecision::Mismatch);
                self.refused(host, port, refusal);
                return false;
            }
            Ok(known_hosts::Confirmation::Appended | known_hosts::Confirmation::AlreadyKnown) => {
                self.state.host_key_saved(host, port);
            }
            Err(error) => self
                .sink
                .notify_persist_failed(host, port, &format!("{error:#}")),
        }
        true
    }
}

/// Returns a seeded `StdRng` for `new_session_name`. On purpose NOT
/// `rand::rng()` (`ThreadRng`): `ThreadRng` holds thread-local `Rc` state and
/// so is not `Send`. Held across an `.await` (the awaits in
/// `create_session_with_retry`), it would make the whole `async fn` future
/// non-`Send`, and Tauri's `generate_handler!` requires `Send` futures for
/// every async command (otherwise compiling fails). `StdRng` carries no
/// thread-local state and is `Send`. The quality of the seed hardly matters
/// here: the 24 random bits of `new_session_name` only avoid collisions, they
/// are not about security, and `create_session_with_retry` handles a real
/// collision anyway.
fn seed_rng() -> rand::rngs::StdRng {
    use rand::SeedableRng;
    static SALT: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let salt = SALT.fetch_add(1, Ordering::Relaxed);
    rand::rngs::StdRng::seed_from_u64(nanos ^ salt.wrapping_mul(0x9E37_79B9_7F4A_7C15))
}

/// Tries up to `max_attempts` random session names until `create_session`
/// does NOT answer `DuplicateName` (spec 2026-07-25 §5.1). Takes
/// `t: &dyn Transport` rather than a concrete transport, and
/// `rng: &mut impl rand::Rng` rather than a fixed source, on purpose: so the
/// function stays unit-testable with a scripted `Transport` and a seeded RNG
/// (see `commands/tests.rs`), in the same pattern as the tests of
/// `tmux::client`.
///
/// `prepare_server` is NOT in here on purpose: the caller runs it once
/// before. As part of the loop, every test script would have to carry four
/// more commands for the server options, and a failure there could no longer
/// be told apart from a name collision.
async fn create_session_with_retry(
    client: &OwnTmuxClient,
    t: &dyn Transport,
    rng: &mut impl rand::Rng,
    cwd: &str,
    max_attempts: u32,
) -> anyhow::Result<String> {
    for _ in 0..max_attempts {
        let name = crate::tmux::new_session_name(rng);
        match client.create_session(t, &name, cwd).await? {
            CreateOutcome::Created => return Ok(name),
            CreateOutcome::DuplicateName => continue,
        }
    }
    anyhow::bail!("could not find a free session name after {max_attempts} attempts (all collided)")
}

// ---------------------------------------------------------------------
// _impl functions: the actual logic, free of Tauri and so testable without
// a running application (see the module docs above).
// ---------------------------------------------------------------------

/// Reads `known_hosts` for `connect_host_impl` and `repair_control_impl`. A
/// testable function of its own (the same pattern as `settings::load_from`,
/// see its doc comment): those two read the real file in the SSH folder
/// (`paths::ssh_dir`) and so cannot be tested with a prepared file; this
/// function can.
///
/// A missing file gives empty content: every host is then `Unknown` and
/// triggers the host key prompt (see `TofuPolicy`), not `Known`. EVERY OTHER
/// read error (permissions, broken UTF-8, ...) is passed on, NOT swallowed
/// with `unwrap_or_default()`: an unreadable file would otherwise look like
/// an empty one, and a key that really changed would be treated as
/// `Unknown` (a friendly first-contact prompt) instead of `Mismatch`
/// (refused as a possible MITM, without a prompt), which is exactly the
/// case `known_hosts` is there to prevent.
async fn read_known_hosts_text(path: &Path) -> Result<String, String> {
    // Cancelling an async filesystem wrapper cannot stop an OS read that has
    // started. Keep admission occupied until the actual worker releases it.
    static READ_SLOTS: std::sync::OnceLock<Arc<tokio::sync::Semaphore>> =
        std::sync::OnceLock::new();
    let permit = READ_SLOTS
        .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(8)))
        .clone()
        .try_acquire_owned()
        .map_err(|_| "Too many known-host file reads are already pending.".to_string())?;
    let owned_path = path.to_path_buf();
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        std::fs::read_to_string(owned_path)
    })
    .await
    .map_err(|error| format!("known-host file reader failed: {error}"))?;
    match result {
        Ok(text) => Ok(text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("could not read {}: {e}", path.display())),
    }
}

/// The message for a host name that `known_hosts::is_acceptable_hostname`
/// refuses. It does not repeat the value: that can contain line breaks or
/// control characters, and the user sees it in the dialog anyway. Instead it
/// names the most common cause, a user name typed in along with the host.
const HOSTNAME_REFUSED: &str = "This host name can't be used. Enter only the host name or \
     address, without a user name, spaces or any of , * ? ! [ ] | @ # / or backslash.";

fn usable_hostname(hostname: &str) -> Result<(), &'static str> {
    if known_hosts::is_acceptable_hostname(hostname) {
        Ok(())
    } else {
        Err(HOSTNAME_REFUSED)
    }
}

/// `local_network` is the result of the permission request that Android 17
/// needs for hosts on the local network (`local_network::prepare`); outside
/// Android always `Gate::Open`.
pub async fn connect_host_impl(
    state: &Arc<AppState>,
    sink: Arc<dyn HostKeyRequestSink>,
    host_id: String,
    spec: HostSpecDto,
    local_network: crate::local_network::Gate,
) -> Result<String, ConnectError> {
    let mut attempt = ConnectAttempt::take(state, host_id)?;
    let known_hosts_path = crate::paths::ssh_dir()
        .ok_or_else(|| ConnectError::other("could not determine home directory"))?
        .join("known_hosts");
    let known_hosts_text = attempt
        .control
        .wait_total(read_known_hosts_text(&known_hosts_path))
        .await
        .map_err(connect_failure)?
        .map_err(ConnectError::other)?;
    connect_host_core(
        state,
        &mut attempt,
        spec,
        known_hosts_text,
        known_hosts_path,
        sink,
        HOST_KEY_PROMPT_TIMEOUT,
        local_network,
    )
    .await
}

/// Existing integration callers supply isolated known-host text/path explicitly.
/// They use the same reservation/ownership path; product IPC must reserve first.
pub async fn connect_host_with_known_hosts(
    state: &Arc<AppState>,
    spec: HostSpecDto,
    known_hosts_text: String,
    known_hosts_path: PathBuf,
    sink: Arc<dyn HostKeyRequestSink>,
    prompt_timeout: Duration,
) -> Result<String, String> {
    let limits = ConnectLimits {
        tofu: prompt_timeout,
        ..ConnectLimits::default()
    };
    let id = begin_connect_with_limits(state, limits).map_err(|error| error.message)?;
    let mut attempt = ConnectAttempt::take(state, id).map_err(|error| error.message)?;
    connect_host_core(
        state,
        &mut attempt,
        spec,
        known_hosts_text,
        known_hosts_path,
        sink,
        prompt_timeout,
        crate::local_network::Gate::Open,
    )
    .await
    .map_err(|error| error.message)
}

// Eight parameters: the tests pass `known_hosts`, the deadline of the host
// key prompt and the result of the local network request one by one.
#[allow(clippy::too_many_arguments)]
async fn connect_host_core(
    state: &Arc<AppState>,
    attempt: &mut ConnectAttempt,
    spec: HostSpecDto,
    known_hosts_text: String,
    known_hosts_path: PathBuf,
    sink: Arc<dyn HostKeyRequestSink>,
    prompt_timeout: Duration,
    local_network: crate::local_network::Gate,
) -> Result<String, ConnectError> {
    // Before any name resolution and TCP connect: a name that can never be a
    // host name must reach neither the resolver nor the host key prompt,
    // after which `format_entry` would write it raw into `known_hosts`.
    // Every new connection runs through here; a repair uses the `HostSpec`
    // of the existing connection.
    usable_hostname(&spec.hostname).map_err(ConnectError::other)?;
    // Before `spec` is taken apart: the message for a changed host key names
    // the host under its name in `known_hosts`.
    let host = known_hosts::host_token(&spec.hostname, spec.port);
    let target = (spec.hostname.clone(), spec.port);
    let host_spec = HostSpec {
        hostname: spec.hostname,
        port: spec.port,
        user: spec.user,
    };
    let method = resolve_auth_method(spec.key_path, spec.passphrase, spec.password);
    let policy = Arc::new(TofuPolicy::with_control(
        known_hosts_text,
        known_hosts_path,
        state.clone(),
        sink.clone(),
        prompt_timeout,
        attempt.control.clone(),
    ));
    let result = HostConnection::connect(
        attempt.host_id.clone(),
        host_spec,
        method,
        policy.clone(),
        attempt.control.clone(),
        Arc::new(ConnectionEventSink(sink)),
    )
    .await;
    // Without the permission, Android 17 blocks the way into the local
    // network, but not the way through a VPN. If the TCP connection was up,
    // a host key arrived or the host refused the connection, the way was
    // open: an error after that (the host key prompt, the sign-in) has
    // another cause, and the app does not ask again for this host until it
    // quits (Android spec 2026-10-27, the addendum on target SDK 37 and the
    // local network).
    let reached = match &result {
        Ok(_) => true,
        Err(error) => {
            policy.last_decision().is_some()
                || attempt.control.tcp_connected()
                || crate::local_network::host_answered(error)
        }
    };
    if reached && local_network == crate::local_network::Gate::Denied {
        crate::local_network::note_reached(&target.0, target.1);
    }
    match result {
        Ok(transport) => attempt.publish(transport),
        Err(error) if error.is::<PairIdentityRejected>() => Err(ConnectError {
            code: "host_key_rejected",
            message: error.to_string(),
        }),
        Err(error) => {
            let classified = classify_refusal(&error, &policy, &host);
            Err(local_network.explain(classified, reached))
        }
    }
}

/// Error of `create_session`, STRUCTURED instead of plain text.
///
/// The reason is a rule, not a preference: the frontend has to tell "this
/// name is taken" from every other failure, and the only alternative would be
/// matching prose that this backend writes, a coupling that breaks silently
/// at the next change of wording.
///
/// Where the line runs: matching tmux's OWN error texts here in the Rust code
/// is allowed and common in the project (`client.rs` matches
/// "duplicate session"). What is not allowed is matching, in the frontend,
/// text that this backend writes itself.
///
/// `message` stays the raw text, for "Copy diagnostics", not for the first
/// line the user reads.
#[derive(Debug, Clone, serde::Serialize)]
pub struct SessionError {
    /// Exactly five values: `"duplicate"`, `"outcome_unknown"`,
    /// `"shell_stdout"` (nothing created, the shell writes to standard
    /// output), `"windows_host"` (nothing created: a tmux line reached a
    /// Windows host, which `inventory::platform_gate` refuses) and
    /// `"other"`.
    pub kind: String,
    pub message: String,
}

impl SessionError {
    fn operation(transport: &CommandTransport, error: &anyhow::Error) -> Self {
        let error = operation_error(transport, error);
        Self {
            kind: if error.code == "outcome_unknown" {
                "outcome_unknown"
            } else {
                "other"
            }
            .into(),
            message: error.message,
        }
    }
    fn other(message: impl Into<String>) -> Self {
        Self {
            kind: "other".into(),
            message: message.into(),
        }
    }
    fn duplicate(message: impl Into<String>) -> Self {
        Self {
            kind: "duplicate".into(),
            message: message.into(),
        }
    }
    fn shell_stdout(message: impl Into<String>) -> Self {
        Self {
            kind: SHELL_STDOUT.into(),
            message: message.into(),
        }
    }
}

/// The code a command's error gives the log file (log file spec 2026-12-19
/// §3.3): the code the frontend reads, as text from the source, never the
/// message.
pub(crate) trait LoggedError {
    fn log_code(&self) -> &'static str;
}

impl LoggedError for ConnectError {
    fn log_code(&self) -> &'static str {
        self.code
    }
}

impl LoggedError for OperationErrorDto {
    fn log_code(&self) -> &'static str {
        self.code
    }
}

impl LoggedError for SessionError {
    /// `kind` is a `String`; only its five values are written.
    fn log_code(&self) -> &'static str {
        match self.kind.as_str() {
            "duplicate" => "duplicate",
            "outcome_unknown" => "outcome_unknown",
            SHELL_STDOUT => SHELL_STDOUT,
            "windows_host" => "windows_host",
            _ => "other",
        }
    }
}

/// A command whose error is plain text: the text can hold a host name or a
/// path, so only that it failed is written.
impl LoggedError for String {
    fn log_code(&self) -> &'static str {
        "text"
    }
}

/// Passes a command's result through and writes `command_failed` to the log
/// file when it is an error (log file spec 2026-12-19 §3.3).
pub(crate) fn logged<T, E: LoggedError>(
    command: &'static str,
    host: Option<&str>,
    result: Result<T, E>,
) -> Result<T, E> {
    if let Err(error) = &result {
        crate::event_log::event(
            "command_failed",
            host,
            &[("command", command), ("code", error.log_code())],
        );
    }
    result
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct OperationErrorDto {
    pub code: &'static str,
    pub message: String,
    pub control_generation: u64,
}

impl std::fmt::Display for OperationErrorDto {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.message.fmt(f)
    }
}

/// The request that follows an operation whose outcome is unknown.
const REFRESH_SESSION_LIST: &str = "Refresh the session list before trying again.";

fn operation_error(transport: &CommandTransport, error: &anyhow::Error) -> OperationErrorDto {
    let code = if transport.unknown_outcome() {
        "outcome_unknown"
    } else {
        match error.downcast_ref::<ExecError>().map(|error| error.reason) {
            Some(ExecReason::Timeout) => "command_timeout",
            Some(ExecReason::Cancelled) => "command_cancelled",
            Some(ExecReason::Capacity) => "command_capacity",
            Some(ExecReason::Unavailable | ExecReason::Transport) => "control_unavailable",
            Some(ExecReason::OutputLimit | ExecReason::MissingExitStatus) => "incomplete_result",
            _ => "other",
        }
    };
    let message = if code == "outcome_unknown" {
        format!("The remote operation may have taken effect, but its final outcome could not be confirmed. {REFRESH_SESSION_LIST} {error}")
    } else {
        error.to_string()
    };
    OperationErrorDto {
        code,
        message,
        control_generation: transport.generation,
    }
}

/// Host data that goes into a remote command line (`cwd`, `path`, session
/// names) is checked at the command boundary, in the `commands` module. The
/// "absolute path" rule comes from spec 2026-07-25 §8.2 and is checked here
/// (and for `cwd` once more in `create_command`), not in `remote::build`:
/// that only asserts against NUL bytes (`encode_prelude`) and an empty argv,
/// and a panic there leaves the Tauri `invoke` hanging forever instead of
/// giving the WebView an `Err(...)`. `cwd` reaches the host as the argument
/// of `tmux new-session -c` through `remote::build`. `build` keeps its
/// asserts as programming invariants: it has many callers, but only a
/// handful of places feed it host data at all (instead of hard-wired
/// literals such as `"git"`).
///
/// A path is acceptable when it is absolute (starts with `/`) and holds no
/// control character: a NUL would silently cut the value short in the shell
/// (see `remote::command`), a line break would break the line-based protocol
/// of `list_directories`, and any other control character (ESC, say) has no
/// legitimate reason to be in a file path.
///
/// The rule lives in one place, `settings::is_absolute_remote_path`:
/// `settings.rs` needs it for the stored directories (`HostDirs`) and does not
/// know `commands.rs`, so this function calls that one.
pub fn is_acceptable_remote_path(p: &str) -> bool {
    settings::is_absolute_remote_path(p)
}

/// `name`: `None` gives a generated name, with retries. `Some(n)` gives
/// exactly this name, ONCE, without a retry.
///
/// The missing retry is the actual decision: `create_session_with_retry`
/// answers `DuplicateName` with a new RANDOM name. If a user's name went
/// through that loop, a taken name would silently give an `ab_xxxxxx`
/// session instead of a message: the user would get something other than
/// they asked for, and not learn about it.
pub async fn create_session_impl(
    state: &Arc<AppState>,
    host_id: String,
    cwd: String,
    name: Option<String>,
) -> Result<String, SessionError> {
    let deadline = tokio::time::Instant::now() + COMMAND_TIMEOUT;
    // Trimmed BEFORE the check, and a name that is empty after trimming
    // counts as "no name": `list_session_names` trims every line and drops
    // empty ones (`client.rs`). A name with leading or trailing spaces would
    // be listed differently from how it was created, and a name of only
    // spaces would vanish from every list.
    let wanted = name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty());

    // BEFORE `prepare_server`, and not by chance: `prepare_server` sets
    // `exit-empty off`, and only a SUCCESSFUL `new-session` sets it back in
    // the same command chain. A name refused here is a final error without
    // a retry; had `prepare_server` run before, the server would be left
    // with `exit-empty off` and would no longer go away by itself after its
    // last session.
    //
    // The check belongs HERE TOO, not only in the form: the frontend is not
    // trusted, and the promise "a session name is only a name" holds for
    // EVERY way one comes into being.
    if let Some(n) = &wanted {
        if !crate::tmux::session_name_is_acceptable(n) {
            return Err(SessionError::other(format!(
                "{}: {n:?}",
                crate::tmux::SESSION_NAME_RULE
            )));
        }
    }

    // BEFORE the host lookup, so that this error branch stays reachable
    // without a connection (see the unit tests). `cwd` goes through
    // `remote::build` as the argument of `tmux new-session -c`, and its
    // `assert!` catches only NUL bytes (a panic would leave the `invoke`
    // hanging); the rule "absolute path without control characters"
    // (spec 2026-07-25 §8.2) is checked here and in `create_command`.
    let posix_cwd = is_acceptable_remote_path(&cwd);
    if !posix_cwd && !crate::winhost::path::is_absolute(&cwd) {
        return Err(SessionError::other(
            "working directory must be an absolute path without control characters",
        ));
    }
    // Also before `prepare_server`, for the same reason as the name above.
    if crate::tmux::start_directory_ends_in_separator(&cwd) {
        return Err(SessionError::other(
            crate::tmux::START_DIRECTORY_SEPARATOR_RULE,
        ));
    }

    let host = state
        .ready_host(&host_id)
        .ok_or_else(|| SessionError::other("host not connected"))?;

    let client = OwnTmuxClient::new(&state.own_socket);
    let transport = host.command(deadline);
    match inventory::is_windows(&host, &transport).await {
        Ok(true) => {
            return windows::create_session(state, &host, &transport, &cwd, wanted, deadline).await
        }
        Ok(false) => {}
        // The probe itself failed: nothing was created.
        Err(error) => return Err(SessionError::other(error.message)),
    }
    // A Windows path on a host that is not Windows.
    if !posix_cwd {
        return Err(SessionError::other(
            "working directory must be an absolute path without control characters",
        ));
    }
    // Before anything of tmux, as in the list: the probe tells the system,
    // and with it whether each line needs `platform::MACOS_PATH` in front
    // (host platforms spec 2026-12-12 §4.3).
    inventory::platform_gate(&host, &transport)
        .await
        .map_err(|error| match error.code {
            inventory::WINDOWS_HOST => SessionError {
                kind: error.code.into(),
                message: error.message,
            },
            // The probe itself failed: nothing was created.
            _ => SessionError::other(error.message),
        })?;
    // If the shell writes to standard output, tmux would create the session,
    // but its confirmation would be unreadable and no list would show it
    // (`SHELL_STDOUT`); every further attempt would create one more. The
    // frontend blocks creating only when its last session list reported
    // this, and that list can be missing: right after connecting, or after a
    // list error of another kind. So the backend itself asks the host, before
    // `prepare_server` for the same reason as for the name above. If that
    // query fails, nothing has been created; an unknown outcome of the query
    // touches no session.
    let answer = transport
        .exec_with_deadline(&client.version_command(), COMMAND_TIMEOUT)
        .await
        .map_err(|e| SessionError::other(e.to_string()))?;
    let noise = ShellNoise::of(&VersionAnswer::from_response(&answer));
    if let Some(noise @ ShellNoise::Text(_)) = &noise {
        return Err(SessionError::shell_stdout(shell_output_message(
            noise, None,
        )));
    }
    // Messages or empty lines from the shell do not block a create: on an
    // empty host it is the only way to a first session. They do keep tmux's
    // confirmation unreadable, and the error then says why.
    let create_error = |e: &anyhow::Error| {
        name_the_shell_after_create(SessionError::operation(&transport, e), noise.as_ref(), e)
    };
    // Run every time, not once and cached: more robust against a tmux server
    // that died between two `create_session` calls (spec 2026-07-25, V21b),
    // at the cost of four extra round trips per call. The downside: the
    // window in which `exit-empty` is off until a `new-session` succeeds (see
    // below) opens again on EVERY call, not only on the first per host.
    client
        .prepare_server(&transport, settings::default_history())
        .await
        .map_err(|e| SessionError::operation(&transport, &e))?;

    // From here on `exit-empty` is "off", and only a SUCCESSFUL `new-session`
    // sets it back in the same command chain. So EVERY way back from here has
    // to set it right itself; hence the shared evaluation below instead of an
    // earlier `return`, also for the more common branch with a GENERATED name
    // (`name: null`).
    let outcome = match wanted {
        None => {
            let mut rng = seed_rng();
            create_session_with_retry(&client, &transport, &mut rng, &cwd, MAX_NAME_ATTEMPTS)
                .await
                .map_err(|e| create_error(&e))
        }
        Some(wanted) => match client.create_session(&transport, &wanted, &cwd).await {
            Ok(CreateOutcome::Created) => Ok(wanted),
            Ok(CreateOutcome::DuplicateName) => Err(SessionError::duplicate(format!(
                "a session named {wanted:?} already exists on this host"
            ))),
            Err(e) => Err(create_error(&e)),
        },
    };

    if outcome.is_err() && transport.can_cleanup() {
        // Without this call the server would stay up even after its last
        // session, against the promise in the comment of `prepare_server`,
        // and visibly so after "End session". A failure while setting it
        // back must not replace the message to the user: that one matters
        // more.
        //
        // Pinned on a scripted host:
        // `duplicate_name_does_not_hide_an_unconfirmed_restore_mutation`
        // (`commands/terminal_ownership_tests.rs`) runs this call after a
        // duplicate name and checks its outcome and the command count, and
        // `restore_exit_empty_sets_the_option_back_to_on` checks the command
        // line. No LIVE test reads the option afterwards: it is global to the
        // server, and the parallel live tests on that server each switch it
        // off for a moment in `prepare_server`, so a probe would measure its
        // neighbours too (see the note in
        // `a_duplicate_user_name_is_an_end_error_not_a_silent_replacement`,
        // `tests/integration_commands.rs`). This ONE shared error exit keeps
        // the call in one place instead of two.
        if let Err(cleanup) = client.restore_exit_empty(&transport).await {
            if transport.unknown_outcome() {
                let original = outcome.as_ref().err().unwrap();
                let mut error = SessionError::operation(&transport, &cleanup);
                error.message = format!("{} Cleanup outcome: {}", original.message, error.message);
                return Err(error);
            }
        }
    }
    outcome
}

/// What the page has to know about a terminal that has opened.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct OpenedTerminal {
    /// Keys count only once the terminal's output has turned bracketed paste
    /// on. psmux's client asks the terminal for its colours when it starts
    /// and throws away everything else it reads until it has the answers, for
    /// up to 500 ms; right after that it turns bracketed paste on (psmux
    /// 3.4.0, `query_host_terminal_colors`).
    pub input_waits_for_bracketed_paste: bool,
}

/// Opens by name, without a binding and so without history (UX spec §5.6);
/// the command itself goes through `open_terminal_tagged_impl`.
pub async fn open_terminal_impl<S: OutputSink>(
    state: &Arc<AppState>,
    sink: S,
    host_id: String,
    session: String,
    cols: u16,
    rows: u16,
) -> Result<OpenedTerminal, String> {
    let open_id = format!(
        "internal-{}",
        state.next_generation.fetch_add(1, Ordering::Relaxed)
    );
    open_terminal_tagged_impl(
        state,
        sink,
        host_id,
        SocketKind::App,
        session,
        cols,
        rows,
        open_id,
        None,
    )
    .await
}

/// The tag that marks the attach wrapper's `W` line for one terminal
/// open: 32 lowercase hex digits from 128 random bits. It is not a secret
/// (the host gets it as an argument of the wrapper); it only has to differ
/// between opens. `rand::random` uses `ThreadRng`, unlike `seed_rng`: the
/// generator never leaves `rand::random`, so nothing non-`Send` is held
/// across an `.await`.
fn fresh_attach_nonce() -> String {
    format!("{:032x}", rand::random::<u128>())
}

/// What the client of a bound attach asks tmux for, from the installed
/// `tmux -V` ([`ClientFeatures::for_installed`]), asked at every such open.
/// A failed or unexpected answer attaches without `-T`: OSC 8 links then
/// arrive as plain text. An attach by name always goes without: it needs no
/// command on the control connection, and this answer should not make it
/// need one.
async fn client_features(
    commands: &CommandTransport,
    socket: &TmuxSocket,
    control: &OperationControl,
) -> ClientFeatures {
    let version = commands
        .exec_with_deadline(
            &TmuxClient::new(socket).version_command(),
            remaining_control(control),
        )
        .await;
    ClientFeatures::for_installed(
        version
            .ok()
            .and_then(|result| MeasuredVersion::from_response(&result)),
    )
}

fn remaining_control(control: &OperationControl) -> Duration {
    control
        .deadline()
        .saturating_duration_since(tokio::time::Instant::now())
}

/// tmux did not confirm the attach although there was time left. Measured on
/// a real host (`messung-2026-11-16-shell-ausgabe-und-listenfrist.md`,
/// section 1): if the shell prints only when it has a terminal (`[ -t 1 ]`
/// in `~/.bashrc`), the host check and the list notice nothing, and opening
/// fails exactly here. The frontend recognizes the text
/// (`SHELL_TERMINAL_ERRORS` in `grid.ts`) and names the shell as a possible
/// cause.
pub(crate) const ATTACH_NOT_CONFIRMED: &str = "attach wrapper was not confirmed";

/// After the deadline ran out or a cancel, the message reads differently, and
/// the frontend keeps its general sentence: other causes are possible then,
/// such as a startup file that waits for input.
fn attach_not_confirmed(control: &OperationControl) -> String {
    if control.is_cancelled() || remaining_control(control).is_zero() {
        "the terminal setup ended before tmux confirmed the attach".into()
    } else {
        ATTACH_NOT_CONFIRMED.into()
    }
}

async fn open_confirmed_pty(
    host: &Arc<HostConnection>,
    socket: &TmuxSocket,
    selected: PaneIdentity,
    cols: u16,
    rows: u16,
    control: OperationControl,
) -> Result<crate::transport::PtyHandle, String> {
    let commands = host.command_sharing(control.clone());
    let named = commands
        .exec_with_deadline(
            &named_probe(socket.name(), selected).map_err(|error| error.to_string())?,
            remaining_control(&control),
        )
        .await
        .map_err(|error| error.to_string())?;
    let absolute = commands
        .exec_with_deadline(
            &absolute_probe(&named, selected).map_err(|error| error.to_string())?,
            remaining_control(&control),
        )
        .await
        .map_err(|error| error.to_string())?;
    let binding = SocketBinding::from_responses(&named, &absolute, selected, socket.kind())
        .map_err(|error| error.to_string())?;
    let features = client_features(&commands, socket, &control).await;
    let facts = host.process_facts();
    let nonce = fresh_attach_nonce();
    let attach = binding
        .attach_command(&nonce, features, facts)
        .map_err(|error| error.to_string())?;
    let attach = format!("{}{attach}", host.command_prefix());
    let pending = host
        .terminal()
        .open_attach_pending(attach, cols, rows, control.clone(), Some((&nonce, facts)))
        .await
        .map_err(|error| error.to_string())?;
    let wrapper = pending
        .wait_wrapper()
        .await
        .ok_or_else(|| attach_not_confirmed(&control))?;
    let process = commands
        .exec_with_deadline(
            &process_command(&wrapper, facts),
            remaining_control(&control),
        )
        .await
        .map_err(|error| error.to_string())?;
    verify_process(&process, &wrapper).map_err(|error| error.to_string())?;
    const J_ATTEMPTS: u32 = 64;
    const J_GAP: Duration = Duration::from_millis(20);
    let mut registered = false;
    for attempt in 0..J_ATTEMPTS {
        let leftover = remaining_control(&control);
        if leftover.is_zero() {
            break;
        }
        let clients = commands
            .exec_with_deadline(&binding.clients_command(), leftover)
            .await
            .map_err(|error| error.to_string())?;
        let rows =
            parse_clients(&clients, wrapper.pid, facts).map_err(|error| error.to_string())?;
        if registration_ready(registered_with_process(&rows, &wrapper, selected, &process))
            .map_err(|error| error.to_string())?
        {
            registered = true;
            break;
        }
        if attempt + 1 == J_ATTEMPTS {
            break;
        }
        let gap = J_GAP.min(remaining_control(&control));
        if gap.is_zero() {
            break;
        }
        tokio::time::sleep(gap).await;
    }
    if !registered {
        return Err("attach wrapper was not a registered client".into());
    }
    confirm_attached_binding(&commands, &binding, selected.session_id, || {
        remaining_control(&control)
    })
    .await?;
    Ok(pending.confirm())
}

/// The most rounds of reads the check after attaching makes, as long as only
/// the server's session list changed in between.
const CONFIRM_ATTEMPTS: u32 = 4;

/// After attaching, reads in this order: the session list, the session's
/// resolution, the inventory, the resolution again and the list again. If
/// meanwhile a session is created or ends elsewhere on the same server, that
/// changes only the list, not the chosen binding; the check then reads again
/// (`messung-2026-10-25-m31-abnahme.md`, its first finding). Every other
/// difference is final.
async fn confirm_attached_binding(
    commands: &dyn Transport,
    binding: &SocketBinding,
    session: SessionId,
    remaining: impl Fn() -> Duration,
) -> Result<(), String> {
    let list = binding.query().list_command();
    let resolve = binding.query().resolve_command(session);
    let inventory = binding.query().inventory().command();
    let mut attempt = 1;
    loop {
        let mut results = Vec::with_capacity(5);
        for line in [&list, &resolve, &inventory, &resolve, &list] {
            results.push(
                commands
                    .exec_with_deadline(line, remaining())
                    .await
                    .map_err(|error| error.to_string())?,
            );
        }
        let results: [_; 5] = results
            .try_into()
            .unwrap_or_else(|_| unreachable!("five reads"));
        match binding.confirm_inventory(&results) {
            Err(Unverified::ListingChanged)
                if attempt < CONFIRM_ATTEMPTS && !remaining().is_zero() =>
            {
                attempt += 1;
            }
            outcome => return outcome.map_err(|error| error.to_string()),
        }
    }
}

/// Where `open_terminal` gets the history from (UX spec §5.6): only the pane
/// ID from the session binding leads to a capture. The deadline is a field,
/// so that the tests need not wait the full two seconds.
#[derive(Debug, Clone, Copy)]
struct HistoryRequest {
    pane_id: u32,
    timeout: Duration,
}

/// UX spec §5.6, remaining time: the capture's deadline if MORE than this
/// deadline plus `HISTORY_RESERVE` is left of the open's; otherwise `None`
/// (open without history). So the capture's deadline always ends before the
/// open's: `CommandTransport::execute` gives the capture an operation of its
/// own with the shorter deadline, whose expiry does not touch the open's,
/// and the reserve stays for publishing. Without this check, a capture
/// shortly before the end would run on the open's operation itself, and its
/// expiry would then make the publishing fail. One thing stays as it is: if
/// the capture's own deadline runs out during the channel open and the
/// channel open's answer is still missing 2 s later, the exec aborts the
/// control connection like any command with a deadline (UX spec §5.1, the
/// addendum on the deadline during a channel open; the `ExecPhase::Open`
/// handling in `owned_operations.rs`); the terminal opens all the same.
fn history_budget(remaining: Duration, timeout: Duration) -> Option<Duration> {
    (remaining > timeout.saturating_add(HISTORY_RESERVE)).then_some(timeout)
}

/// Answer of `kill_session` on the default socket: the app ends nothing
/// there (default socket spec 2026-10-25 §3, §6.5).
pub const FOREIGN_SESSION: &str = "foreign_session";

/// Answer of `open_terminal` on the default socket without a numeric binding:
/// there the app attaches only through the guard (default socket spec
/// 2026-10-25 §6.4).
pub const FOREIGN_UNBOUND: &str = "foreign_unbound";

/// UX spec §5.6: history only with the pane ID from the session binding.
fn history_request_for(selected: Option<PaneIdentity>) -> Option<HistoryRequest> {
    selected.map(|selected| HistoryRequest {
        pane_id: selected.pane_id.0,
        timeout: HISTORY_TIMEOUT,
    })
}

/// The `_impl` of the command `open_terminal`. With `selected` (the numeric
/// binding from `list_sessions`) it attaches with confirmation and delivers
/// the pane's history (UX spec §5.6); without a binding it opens by name,
/// only on the own socket, and without history.
#[allow(clippy::too_many_arguments)]
pub async fn open_terminal_tagged_impl<S: OutputSink>(
    state: &Arc<AppState>,
    sink: S,
    host_id: String,
    socket: SocketKind,
    session: String,
    cols: u16,
    rows: u16,
    open_id: String,
    selected: Option<PaneIdentity>,
) -> Result<OpenedTerminal, String> {
    let history = history_request_for(selected);
    open_terminal_with_history(
        state, sink, host_id, socket, session, cols, rows, open_id, selected, history,
    )
    .await
}

/// Reads the history over the control connection: one single optional tmux
/// call as part of this open (UX spec §5.6). It shares the open's operation,
/// so a `close_terminal` cancels it too. The caller makes sure with
/// `history_budget` that its own, shorter deadline leaves that operation
/// untouched.
///
/// Every error, every deadline overrun and every unexpected answer means
/// "without history"; opening does not fail on it. A failed command on a
/// usable transport does not change the control state. Invalid UTF-8 is
/// unexpected too: `stdout` would then be only a lossy conversion of the
/// bytes.
///
/// A known limit, accepted for now: a raw answer above the exec limit of
/// 4 MiB fails as `OutputLimit` and so drops the WHOLE history, instead of
/// keeping the newest 2 MiB as `prepare_history` does.
async fn capture_history(
    host: &Arc<HostConnection>,
    socket: &TmuxSocket,
    request: HistoryRequest,
    rows: u16,
    control: OperationControl,
) -> Option<Vec<u8>> {
    let argv = crate::tmux::history::history_command(socket, request.pane_id);
    let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
    let result = host
        .command_sharing(control)
        .exec_with_deadline(&crate::remote::build(&argv), request.timeout)
        .await
        .ok()?;
    if result.code != 0 || !result.utf8_valid {
        return None;
    }
    crate::tmux::history::prepare_history(&result.stdout, rows, HISTORY_MAX_BYTES)
}

#[allow(clippy::too_many_arguments)]
async fn open_terminal_with_history<S: OutputSink>(
    state: &Arc<AppState>,
    sink: S,
    host_id: String,
    socket: SocketKind,
    session: String,
    cols: u16,
    rows: u16,
    open_id: String,
    selected: Option<PaneIdentity>,
    history: Option<HistoryRequest>,
) -> Result<OpenedTerminal, String> {
    // On purpose not the allowlist of `create_session_impl`
    // (`tmux::session_name_is_acceptable`); that one checks only names typed
    // for `create_session`. Sessions created outside the app may carry
    // characters the allowlist refuses (punctuation, non-ASCII) and must
    // still open. `remote::build` carries any other string safely; refusing
    // control characters (NUL among them) keeps its NUL assert from
    // panicking, which would hang the `invoke`. The empty name (no name at
    // all, V13) is refused too.
    if session.is_empty() || session.chars().any(char::is_control) {
        return Err("invalid session name".into());
    }
    if open_id.is_empty()
        || open_id.len() > 128
        || !open_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err("invalid terminal opening identifier".into());
    }
    // On the default socket only through the guard, so only with a binding;
    // by name the app attaches only on its own socket.
    if socket == SocketKind::Default && selected.is_none() {
        return Err(FOREIGN_UNBOUND.into());
    }
    let tmux_socket = state.tmux_socket(socket);
    let host = state
        .ready_host(&host_id)
        .ok_or_else(|| "host not connected".to_string())?;
    // A Windows host attaches through psmux, by name (host platforms spec
    // 2026-12-12 §3.3). Before the reservation, so a refused name leaves no
    // terminal entry behind.
    let commands = host.command(tokio::time::Instant::now() + COMMAND_TIMEOUT);
    let windows_line = if inventory::is_windows(&host, &commands)
        .await
        .map_err(|error| error.message)?
    {
        Some(windows::attach_line(state, &session)?)
    } else {
        None
    };
    let opened = OpenedTerminal {
        input_waits_for_bracketed_paste: windows_line.is_some(),
    };
    // A Windows session has no pane ID the history could come from; the
    // capture line is a tmux line besides. A Linux session opened by name
    // opens without history too (UX spec §5.6).
    let history = if windows_line.is_some() {
        None
    } else {
        history
    };
    // The probe before the attach line: it tells whether the line needs
    // `platform::MACOS_PATH` in front (host platforms spec 2026-12-12 §4.3).
    if windows_line.is_none() {
        inventory::platform_gate(
            &host,
            &host.command(tokio::time::Instant::now() + COMMAND_TIMEOUT),
        )
        .await
        .map_err(|error| error.message)?;
    }
    let attempt = TerminalAttempt::reserve(state, &host_id, socket, &session, &open_id, &host)?;
    let mut pty = if let Some(line) = windows_line {
        host.terminal()
            .open_attach_pending(line, cols, rows, attempt.control.clone(), None)
            .await
            .map_err(|error| error.to_string())?
            .confirm()
    } else if let Some(selected) = selected {
        open_confirmed_pty(
            &host,
            &tmux_socket,
            selected,
            cols,
            rows,
            attempt.control.clone(),
        )
        .await?
    } else if host.command_prefix().is_empty() {
        host.terminal()
            .open_attach_controlled(
                &state.own_socket,
                &session,
                cols,
                rows,
                attempt.control.clone(),
            )
            .await
            .map_err(|error| error.to_string())?
    } else {
        // The same attach line, with the macOS `PATH` in front.
        let line = format!(
            "{}{}",
            host.command_prefix(),
            crate::transport::russh_transport::attach_command_line(&state.own_socket, &session)
        );
        host.terminal()
            .open_attach_pending(line, cols, rows, attempt.control.clone(), None)
            .await
            .map_err(|error| error.to_string())?
            .confirm()
    };
    // UX spec §5.6: the capture comes after the confirmed attach. The attach
    // brings the window to the tile's size, and tmux moves lines between
    // history and screen as it does (measured with tmux 3.6: from 24 to 40
    // rows it takes 16 from the history, from 40 to 12 it pushes 28 into
    // it). Captured before, those lines would appear twice or be missing, at
    // every maximize and restore. Until then the redraw waits in the channel,
    // not yet forwarded. The price: what is printed between the redraw
    // and the capture appears twice, and meanwhile the channel buffer fills
    // without a reader. Without enough remaining time (UX spec §5.6) the
    // terminal opens without history.
    let history = history.and_then(|request| {
        history_budget(remaining_control(&attempt.control), request.timeout)
            .map(|timeout| HistoryRequest { timeout, ..request })
    });
    let history = match history {
        Some(request) => {
            capture_history(&host, &tmux_socket, request, rows, attempt.control.clone()).await
        }
        None => None,
    };
    let rx = pty.take_output();
    let pty = Arc::new(pty);
    let ack = Arc::new(AckGate::new(ACK_WINDOW_BYTES));
    let cancel = Arc::new(Notify::new());
    let generation = attempt.generation;
    let key = attempt.key.clone();
    let pump = TerminalPump {
        state: Arc::downgrade(state),
        sink,
        host_id: host_id.clone(),
        session,
        key: key.clone(),
        open_id: open_id.clone(),
        generation,
        ack: ack.clone(),
        cancel: cancel.clone(),
        history,
        rx,
    };
    // Register the pump and publish under the same gate used by invalidation.
    // A scheduled pump cannot emit before it finds this exact live entry.
    let publication = {
        let mut terms = registry(&state.terminals);
        let hosts = registry(&state.hosts);
        let current = hosts.get(&host_id).and_then(HostSlot::ready);
        if current.is_some_and(|current| Arc::ptr_eq(&current, &host))
            && terms
                .pending
                .get(&key)
                .is_some_and(|pending| pending.generation == generation)
        {
            attempt
                .control
                .with_active(|| {
                    host.start_pump(pump.run())
                        .map_err(|error| error.to_string())?;
                    terms.pending.remove(&key);
                    terms.insert(
                        key,
                        OpenTerminal {
                            pty: pty.clone(),
                            ack,
                            cancel,
                            generation,
                            open_id,
                        },
                    );
                    Ok(())
                })
                .map_err(|error| error.to_string())
                .and_then(|result| result)
        } else {
            Err("terminal setup was cancelled or replaced".into())
        }
    };
    if publication.is_err() {
        pty.request_close();
    }
    publication.map(|()| opened)
}

struct TerminalPump<S> {
    state: std::sync::Weak<AppState>,
    sink: S,
    host_id: String,
    session: String,
    key: String,
    open_id: String,
    generation: u64,
    ack: Arc<AckGate>,
    cancel: Arc<Notify>,
    /// Prepared history of this open (UX spec §5.6); `None` without one.
    history: Option<Vec<u8>>,
    rx: crate::transport::russh_transport::PtyOutputReceiver,
}

impl<S: OutputSink> TerminalPump<S> {
    async fn run(mut self) {
        // UX spec §5.6: the history is the FIRST `terminal://output` events
        // of this `open_id`, in chunks of at most 32 KiB. This one task keeps
        // the order itself: it reads from `rx` only afterwards, and until
        // then the bounded channel holds the channel data back as under any
        // backpressure. A return value of `open_terminal` would race this
        // pump instead.
        let mut open = true;
        if let Some(history) = self.history.take() {
            for chunk in history.chunks(HISTORY_CHUNK_BYTES) {
                if !self.forward(chunk.to_vec()).await {
                    open = false;
                    break;
                }
            }
        }
        while open {
            let bytes = tokio::select! {
                biased;
                _ = self.cancel.notified() => break,
                bytes = async {
                    self.ack.pace().await;
                    self.rx.recv().await
                } => match bytes { Some(bytes) => bytes, None => break },
            };
            open = self.forward(bytes).await;
        }
        if let Some(state) = self.state.upgrade() {
            let mut terms = registry(&state.terminals);
            let hosts = registry(&state.hosts);
            if owns_current_entry(
                terms.get(&self.key).map(|entry| entry.generation),
                self.generation,
            ) {
                if let Some(entry) = terms.remove(&self.key) {
                    close_entry(entry);
                }
                if hosts.get(&self.host_id).and_then(HostSlot::ready).is_some() {
                    self.sink
                        .connection_lost_open(&self.host_id, &self.session, &self.open_id);
                }
            }
        }
    }

    /// Sends one chunk to the WebView, the same way for history and channel
    /// data: first credit in the ack window (with the cancel signal and the
    /// stall guard), then only while the entry still belongs to this open and
    /// the host is connected. `false` ends the pump; the cleanup in `run`
    /// follows.
    async fn forward(&self, bytes: Vec<u8>) -> bool {
        match wait_for_room_cancel_or_stall(
            &self.ack,
            &self.cancel,
            bytes.len() as u64,
            STALL_TIMEOUT,
        )
        .await
        {
            PumpDecision::Proceed => {}
            PumpDecision::Cancelled | PumpDecision::Stalled => return false,
        }
        let Some(state) = self.state.upgrade() else {
            return false;
        };
        let terms = registry(&state.terminals);
        let hosts = registry(&state.hosts);
        terms
            .get(&self.key)
            .is_some_and(|entry| entry.generation == self.generation)
            && hosts.get(&self.host_id).and_then(HostSlot::ready).is_some()
            && self
                .sink
                .send_open(&self.host_id, &self.session, &self.open_id, bytes)
    }
}
// `send_input_tagged_impl` and `resize_terminal_tagged_impl` must NOT hold
// the `state.terminals` guard across `pty.write(..).await` or
// `pty.resize(..).await`. A guard held in a PLAIN `let` binding up to the
// end of the function (not the scrutinee of an `if let`, `while let` or
// `match`) slips past `clippy::significant_drop_in_scrutinee`, hence this
// note.
// While this lock is held, NO other terminal operation can run on ANY
// session: `open_terminal`, `close_terminal`, `send_input`/`resize_terminal`
// on every other session, even `ack_output_impl`.
//
// The ack backpressure (spec 2026-07-25 §9.1) is not what makes this
// dangerous: SSH flow control is separate PER DIRECTION (RFC 4254), so a
// starved server-to-client window (our unacknowledged output) does not hold
// up the client-to-server window (our input). A check against a test VM
// agreed: on a flooded session that was never acknowledged, `send_input_impl`
// returned at once. The real danger is more general: `pty.write()` and
// `pty.resize()` are network I/O (SSH channel writes) and can block for
// OTHER reasons, such as a hanging or degraded connection or a full TCP send
// window on the shared socket. If `state.terminals` were still locked then,
// EVERY other terminal operation on EVERY session would block, so the fix
// below is right whatever the trigger.
//
// The fix: ONLY an `Arc::clone()` of the `PtyHandle` leaves the block in
// which the lock is held; the `MutexGuard` `terms` drops at the block's end,
// BEFORE the `.await`. That needs `OpenTerminal::pty: Arc<PtyHandle>` instead
// of a bare `PtyHandle` (see the comment there): `PtyHandle` is not `Clone`,
// as it owns the channel's output receiver and input writer.
pub async fn send_input_impl(
    state: &Arc<AppState>,
    host_id: String,
    session: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    send_input_tagged_impl(state, host_id, SocketKind::App, session, bytes, None).await
}

pub async fn send_input_tagged_impl(
    state: &Arc<AppState>,
    host_id: String,
    socket: SocketKind,
    session: String,
    bytes: Vec<u8>,
    open_id: Option<String>,
) -> Result<(), String> {
    let key = session_key(&host_id, socket, &session);
    let pty = {
        let terms = registry(&state.terminals);
        terms
            .get(&key)
            .filter(|entry| open_id.as_ref().is_none_or(|id| entry.open_id == *id))
            .map(|entry| entry.pty.clone())
            .ok_or_else(|| "no terminal open for this session".to_string())?
    };
    pty.write(&bytes).await.map_err(|e| e.to_string())
}

/// The same shape and the same fix as `send_input_tagged_impl` right above;
/// see the comment before `send_input_impl`.
pub async fn resize_terminal_tagged_impl(
    state: &Arc<AppState>,
    host_id: String,
    socket: SocketKind,
    session: String,
    cols: u16,
    rows: u16,
    open_id: Option<String>,
) -> Result<(), String> {
    let key = session_key(&host_id, socket, &session);
    let pty = {
        let terms = registry(&state.terminals);
        terms
            .get(&key)
            .filter(|entry| open_id.as_ref().is_none_or(|id| entry.open_id == *id))
            .map(|entry| entry.pty.clone())
            .ok_or_else(|| "no terminal open for this session".to_string())?
    };
    pty.resize(cols, rows).await.map_err(|e| e.to_string())
}

/// `byte_count` is INCREMENTAL (the size of the chunk just processed), NOT
/// cumulative over the whole session, matching
/// `term.write(chunk, () => invoke('ack', …))` in spec 2026-07-25 §9.1: one
/// call per `write()` callback, with the length of that one chunk. A frontend
/// that sent the cumulative sum instead would drain `in_flight` too fast and
/// silently switch the brake off. No test here can see that;
/// `src/terminal.test.ts` pins it.
pub async fn ack_output_impl(
    state: &Arc<AppState>,
    host_id: String,
    session: String,
    byte_count: u32,
) -> Result<(), String> {
    ack_output_tagged_impl(state, host_id, SocketKind::App, session, byte_count, None)
}

pub fn ack_output_tagged_impl(
    state: &Arc<AppState>,
    host_id: String,
    socket: SocketKind,
    session: String,
    byte_count: u32,
    open_id: Option<String>,
) -> Result<(), String> {
    let key = session_key(&host_id, socket, &session);
    let terms = registry(&state.terminals);
    // No entry: the channel is already gone (pump, close, kill, disconnect).
    // An ack that trails in from the WebView's `write()` callback is then no
    // error, the same idempotence as in `disconnect_host_impl`.
    if let Some(entry) = terms
        .get(&key)
        .filter(|entry| open_id.as_ref().is_none_or(|id| entry.open_id == *id))
    {
        entry.ack.ack(byte_count as u64);
    }
    Ok(())
}

/// Cancels pending opens and published output for this session. The tagged
/// renderer path affects only its own opening; session-level callers explicitly
/// invalidate the current local intent. Remote tmux processes keep running.
pub async fn close_terminal_impl(
    state: &Arc<AppState>,
    host_id: String,
    session: String,
) -> Result<(), String> {
    close_terminal_tagged_impl(state, host_id, SocketKind::App, session, None)
}

pub fn close_terminal_tagged_impl(
    state: &Arc<AppState>,
    host_id: String,
    socket: SocketKind,
    session: String,
    open_id: Option<String>,
) -> Result<(), String> {
    let key = session_key(&host_id, socket, &session);
    invalidate_terminal(&mut registry(&state.terminals), &key, open_id.as_deref());
    Ok(())
}

/// Ends the tmux session on the host: the session itself, with everything
/// running in it. The counterpart of `close_terminal_impl`, which closes ONLY
/// the view.
///
/// **One of the four intended close paths**, and so a case for the invariant
/// at `OutputSink::connection_lost`: the entry is removed and the channel
/// closed BEFORE `kill-session` runs. Otherwise the attach channel would die
/// on the server while the pump still owns its entry; it would report
/// `connection-lost`, and the user would get a "lost its connection" banner
/// on a session they just ended themselves.
///
/// The remote command must succeed or report this exact target absent.
/// Then a successful list query must confirm its absence. Errors in either
/// operation stay errors; a failed verification never means an empty host.
pub async fn kill_session_impl(
    state: &Arc<AppState>,
    host_id: String,
    socket: SocketKind,
    session: String,
    session_id: Option<u32>,
    server_pid: Option<u32>,
    server_start_time: Option<u64>,
) -> Result<(), String> {
    // Before anything else: no terminal entry and no tmux call for a session
    // of the default socket (default socket spec 2026-10-25 §6.5).
    if socket == SocketKind::Default {
        return Err(FOREIGN_SESSION.into());
    }
    // The check after a bound kill walks through all sessions once
    // (`tmux -V`, then 2N+3 commands); the kill itself keeps
    // `COMMAND_TIMEOUT`.
    let deadline = tokio::time::Instant::now() + SESSION_WALK_TIMEOUT;
    // The same exception from the allowlist as in
    // `open_terminal_with_history`: sessions created outside the app may
    // carry characters the allowlist refuses and must still be possible to
    // end; only control characters and the empty name are refused here.
    if session.is_empty() || session.chars().any(|c| c.is_control()) {
        return Err("invalid session name".into());
    }

    let host = state
        .ready_host(&host_id)
        .ok_or_else(|| "host not connected".to_string())?;
    let transport = host.command(deadline);
    if inventory::is_windows(&host, &transport)
        .await
        .map_err(|error| error.message)?
    {
        let key = session_key(&host_id, socket, &session);
        invalidate_terminal(&mut registry(&state.terminals), &key, None);
        return windows::kill_session(state, &host, &transport, &session, deadline).await;
    }
    // The system before the first tmux line (host platforms spec 2026-12-12
    // §4.3).
    inventory::platform_gate(&host, &transport)
        .await
        .map_err(|error| error.message)?;

    // BEFORE the kill, see the doc comment. The registry guard is a temporary
    // of the `invalidate_terminal` statement and drops at its `;`.
    let key = session_key(&host_id, socket, &session);
    invalidate_terminal(&mut registry(&state.terminals), &key, None);

    let client = OwnTmuxClient::new(&state.own_socket);
    match (session_id, server_pid, server_start_time) {
        (Some(session_id), Some(server_pid), Some(server_start_time)) => {
            kill_session_bound_and_verify(
                &client,
                &transport,
                crate::tmux::inventory::ServerIdentity {
                    pid: server_pid,
                    start_time: server_start_time,
                },
                crate::tmux::inventory::SessionId(session_id),
                deadline,
            )
            .await
            .map_err(|e| bound_kill_error(&transport, &e))
        }
        _ => match kill_session_and_verify(&client, &transport, &session).await {
            Ok(()) => Ok(()),
            Err(e) => Err(unbound_kill_error(&client, &transport, &e).await),
        },
    }
}

/// Whether tmux's answer arrived but could not be read as a binding frame,
/// as opposed to a transport failure or a tmux error of its own.
fn is_binding_parse_error(error: &anyhow::Error) -> bool {
    error
        .chain()
        .any(|cause| cause.is::<crate::tmux::session_binding::ParseError>())
}

/// The error of a failed create, naming the shell when its output (`noise`,
/// from `tmux -V` before the create) made tmux's confirmation unreadable.
/// Only an open outcome with a binding parse error qualifies: the create
/// reaches that check only after tmux answered with exit 0.
fn name_the_shell_after_create(
    mut error: SessionError,
    noise: Option<&ShellNoise>,
    cause: &anyhow::Error,
) -> SessionError {
    if let Some(noise) = noise {
        if error.kind == "outcome_unknown" && is_binding_parse_error(cause) {
            error.message = unconfirmed_by_shell_message(Unconfirmed::Created, noise, cause);
        }
    }
    error
}

/// Message of an unbound end that failed. Only when the check after the end
/// got an answer from tmux and could not read it (`CheckUnread`), as after the
/// last session with a shell that prints around "no server running", is
/// `tmux -V` asked once more; a shell that prints there is named.
async fn unbound_kill_error(
    client: &OwnTmuxClient,
    transport: &CommandTransport,
    error: &anyhow::Error,
) -> String {
    let message = operation_error(transport, error).message;
    name_the_shell_after_kill(client, transport, error, message).await
}

/// The part of `unbound_kill_error` that a scripted transport can drive.
async fn name_the_shell_after_kill(
    client: &OwnTmuxClient,
    transport: &dyn Transport,
    error: &anyhow::Error,
    message: String,
) -> String {
    if !error.is::<CheckUnread>() {
        return message;
    }
    match shell_noise(client, transport).await {
        Some(noise) => unconfirmed_by_shell_message(Unconfirmed::Ended, &noise, error),
        None => message,
    }
}

/// The check after an end got an answer from tmux it could not read. A
/// transport failure is not wrapped: `operation_error` classifies it by its
/// own type. Display and source stay those of the inner error.
#[derive(Debug, thiserror::Error)]
#[error(transparent)]
struct CheckUnread(anyhow::Error);

fn check_unread(error: anyhow::Error) -> anyhow::Error {
    match error.is::<ExecError>() {
        true => error,
        false => CheckUnread(error).into(),
    }
}

/// What the host's shell prints on every SSH command, asked through
/// `tmux -V`; `None` for a silent shell or when the question fails.
async fn shell_noise(client: &OwnTmuxClient, transport: &dyn Transport) -> Option<ShellNoise> {
    let answer = transport.exec(&client.version_command()).await.ok()?;
    ShellNoise::of(&VersionAnswer::from_response(&answer))
}

/// Keep the mutation and its verification together, with an injectable
/// transport so false-success cases are covered without a live host.
async fn kill_session_and_verify(
    client: &OwnTmuxClient,
    transport: &dyn Transport,
    session: &str,
) -> anyhow::Result<()> {
    client.kill_session(transport, session).await?;
    let remaining = match client.list_session_names(transport).await {
        Err(error) if asks_again_after_kill(&error) => {
            tokio::time::sleep(KILL_CHECK_PAUSE).await;
            client.list_session_names(transport).await
        }
        listed => listed,
    }
    .map_err(check_unread)?;
    if remaining.iter().any(|n| n == session) {
        anyhow::bail!(
            "the session {session:?} is still running on the host after the request to end it"
        );
    }
    Ok(())
}

/// Pause before the second verifying list after a kill
/// (`asks_again_after_kill`).
const KILL_CHECK_PAUSE: Duration = Duration::from_millis(250);

/// Whether a failed verifying list after a kill gets a second one. When the
/// server ends with its last session, the list can still reach it while it
/// shuts down; tmux then reports an error of its own (seen under load:
/// "server exited unexpectedly") instead of the measured
/// "no server running". That answer proves nothing. The second list arrives
/// after the server has ended, and only it counts. A transport error gets no
/// second list: it says nothing about tmux.
fn asks_again_after_kill(error: &anyhow::Error) -> bool {
    error.downcast_ref::<ExecError>().is_none()
}

/// A bound kill whose end could not be checked. Only the cause;
/// `bound_kill_error` adds the request for a fresh list exactly once.
const UNVERIFIED_BOUND_KILL: &str =
    "The end of the selected session could not be verified; it may already have ended.";

/// Message of a failed bound kill. If `kill-session` ended with exit 0,
/// `operation_error` puts the sentence about the unknown outcome, with the
/// request for a fresh list, in front. If tmux answered "no server", that
/// sentence is missing; if the end is then unproven, the request goes here,
/// after the cause.
fn bound_kill_error(transport: &CommandTransport, error: &anyhow::Error) -> String {
    let OperationErrorDto { code, message, .. } = operation_error(transport, error);
    if code != "outcome_unknown" && error.to_string() == UNVERIFIED_BOUND_KILL {
        format!("{message} {REFRESH_SESSION_LIST}")
    } else {
        message
    }
}

async fn kill_session_bound_and_verify(
    client: &OwnTmuxClient,
    transport: &dyn Transport,
    server: crate::tmux::inventory::ServerIdentity,
    session: crate::tmux::inventory::SessionId,
    deadline: tokio::time::Instant,
) -> anyhow::Result<()> {
    client
        .kill_session_bound(transport, server, session)
        .await?;
    // The verifying list needs a measured version. If the query fails or the
    // answer is from an unmeasured version, the end stays unproven: an error,
    // never a success. The message itself says that the session may already
    // have ended: if tmux answered the kill with "no server", the sentence
    // about the unknown outcome is missing (see `bound_kill_error`).
    let version = transport
        .exec_with_deadline(&client.version_command(), COMMAND_TIMEOUT)
        .await
        .map_err(|error| error.context(UNVERIFIED_BOUND_KILL))?;
    let Some(version) = MeasuredVersion::from_response(&version) else {
        anyhow::bail!(UNVERIFIED_BOUND_KILL);
    };
    let mut asked_again = false;
    let observed = loop {
        match client.observe_sessions(transport, version, deadline).await {
            Ok(observed) => break observed,
            // Ending the last session took the server with it: nothing is left.
            Err(error) if error.is::<ServerAbsent>() => return Ok(()),
            Err(error) if !asked_again && asks_again_after_kill(&error) => {
                asked_again = true;
                tokio::time::sleep_until(
                    deadline.min(tokio::time::Instant::now() + KILL_CHECK_PAUSE),
                )
                .await;
            }
            Err(error) => return Err(error),
        }
    };
    if observed
        .sessions
        .iter()
        .any(|row| row.session_id == session)
    {
        anyhow::bail!("the selected session is still present after the request to end it");
    }
    Ok(())
}

/// Closes all open terminals of a host and the connection itself, or cancels
/// its pending connect attempt, and cancels its pending terminal setups; an
/// unknown host is no error. Without this
/// command a `HostConnection` would live until the application quits.
pub async fn disconnect_host_impl(state: &Arc<AppState>, host_id: String) -> Result<(), String> {
    let slot = {
        let mut hosts = registry(&state.hosts);
        let slot = hosts.remove(&host_id);
        if let Some(control) = slot.as_ref().and_then(HostSlot::control) {
            control.cancel();
        }
        if let Some(HostSlot::Ready(host)) = &slot {
            host.abort();
        }
        slot
    };
    // Stop socket IO before waiting for channel cleanup. Pending connect
    // attempts and successful transports share the same removal point.
    {
        let mut terms = registry(&state.terminals);
        let keys: Vec<String> = terms
            .keys()
            .chain(terms.pending.keys())
            .filter(|key| belongs_to_host(key, &host_id))
            .cloned()
            .collect();
        for key in keys {
            invalidate_terminal(&mut terms, &key, None);
        }
    }
    if let Some(HostSlot::Ready(transport)) = slot {
        transport.dispose().await;
    }
    Ok(())
}

// ---------------------------------------------------------------------
// Tauri commands: thin wrappers around the `_impl` functions above.
// ---------------------------------------------------------------------

#[tauri::command]
pub fn begin_connect(state: State<'_, Arc<AppState>>) -> Result<String, ConnectError> {
    let result = begin_connect_impl(state.inner());
    logged("begin_connect", None, result)
}

/// Only fresh authentication crosses this IPC boundary. Endpoint, user, socket
/// and trusted host key remain those of the existing runtime host.
#[derive(serde::Deserialize)]
pub struct RepairAuthDto {
    pub key_path: Option<String>,
    #[serde(default)]
    pub passphrase: Option<zeroize::Zeroizing<String>>,
    #[serde(default)]
    pub password: Option<zeroize::Zeroizing<String>>,
}

/// The connection whose control connection is to be repaired.
fn host_to_repair(
    state: &Arc<AppState>,
    host_id: &str,
) -> Result<Arc<HostConnection>, ConnectError> {
    state
        .ready_host(host_id)
        .ok_or_else(|| ConnectError::other("host not connected"))
}

pub fn begin_control_repair_impl(
    state: &Arc<AppState>,
    host_id: String,
) -> Result<u64, ConnectError> {
    host_to_repair(state, &host_id)?
        .begin_repair()
        .map_err(|error| ConnectError::other(error.to_string()))
}

pub fn cancel_control_repair_impl(
    state: &Arc<AppState>,
    host_id: String,
    control_generation: u64,
) -> Result<(), ConnectError> {
    if let Some(host) = state.ready_host(&host_id) {
        host.cancel_repair(control_generation);
    }
    Ok(())
}

pub async fn repair_control_impl(
    state: &Arc<AppState>,
    host_id: String,
    control_generation: u64,
    auth: RepairAuthDto,
) -> Result<(), ConnectError> {
    let host = host_to_repair(state, &host_id)?;
    let mut attempt = host
        .take_repair(control_generation)
        .map_err(|error| ConnectError::other(error.to_string()))?;
    let known_hosts_path = crate::paths::ssh_dir()
        .ok_or_else(|| ConnectError::other("could not determine home directory"))?
        .join("known_hosts");
    let known_hosts = attempt
        .control
        .wait_total(read_known_hosts_text(&known_hosts_path))
        .await
        .map_err(connect_failure)?
        .map_err(ConnectError::other)?;
    let method = resolve_auth_method(auth.key_path, auth.passphrase, auth.password);
    match attempt.connect(method, known_hosts).await {
        Ok(()) => Ok(()),
        Err(error) => {
            let classified = if error.is::<PairIdentityRejected>() {
                ConnectError {
                    code: "host_key_rejected",
                    message: error.to_string(),
                }
            } else {
                // The repair makes no TOFU decision (another host key ends
                // above as `PairIdentityRejected`), so the decision is always
                // `None`, and `host` is never read.
                classify_connect_error(&error, None, "")
            };
            attempt.fail(
                matches!(
                    classified.code,
                    "password_required" | "passphrase_required" | "auth_rejected"
                ),
                &classified.message,
            );
            Err(classified)
        }
    }
}

#[tauri::command]
pub fn begin_control_repair(
    state: State<'_, Arc<AppState>>,
    host_id: String,
) -> Result<u64, ConnectError> {
    let log_host = host_id.clone();
    let result = begin_control_repair_impl(state.inner(), host_id);
    logged("begin_control_repair", Some(&log_host), result)
}

#[tauri::command]
pub fn cancel_control_repair(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    control_generation: u64,
) -> Result<(), ConnectError> {
    let log_host = host_id.clone();
    let result = cancel_control_repair_impl(state.inner(), host_id, control_generation);
    logged("cancel_control_repair", Some(&log_host), result)
}

#[tauri::command]
pub async fn repair_control(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    control_generation: u64,
    auth: RepairAuthDto,
) -> Result<(), ConnectError> {
    let log_host = host_id.clone();
    let result = repair_control_impl(state.inner(), host_id, control_generation, auth).await;
    logged("repair_control", Some(&log_host), result)
}

#[tauri::command]
pub async fn connect_host(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    host_id: String,
    spec: HostSpecDto,
) -> Result<String, ConnectError> {
    let log_host = host_id.clone();
    let result = async move {
        // Android 17: the permission for the local network before connecting
        // (`local_network`). The dialog runs within the attempt's total deadline
        // (240 s, counted from `begin_connect`), not within the network
        // deadline. A name that can never be a host name reaches neither the
        // dialog nor name resolution; `connect_host_core` refuses it at once.
        let local_network = if known_hosts::is_acceptable_hostname(&spec.hostname) {
            crate::local_network::prepare(&app, &spec.hostname, spec.port).await
        } else {
            crate::local_network::Gate::Open
        };
        connect_host_impl(state.inner(), Arc::new(app), host_id, spec, local_network).await
    }
    .await;
    if result.is_ok() {
        crate::event_log::event("connected", Some(&log_host), &[]);
    }
    logged("connect_host", Some(&log_host), result)
}

#[tauri::command]
pub async fn create_session(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    cwd: String,
    name: Option<String>,
) -> Result<String, SessionError> {
    let log_host = host_id.clone();
    let result = create_session_impl(state.inner(), host_id, cwd, name).await;
    logged("create_session", Some(&log_host), result)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn open_terminal(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    host_id: String,
    session: String,
    cols: u16,
    rows: u16,
    open_id: String,
    session_id: Option<u32>,
    server_pid: Option<u32>,
    server_start_time: Option<u64>,
    window_id: Option<u32>,
    pane_id: Option<u32>,
    pane_pid: Option<u32>,
    socket: Option<SocketKind>,
) -> Result<OpenedTerminal, String> {
    let log_host = host_id.clone();
    let result = async move {
        let selected = match (
            session_id,
            server_pid,
            server_start_time,
            window_id,
            pane_id,
            pane_pid,
        ) {
            (
                Some(session_id),
                Some(server_pid),
                Some(server_start_time),
                Some(window_id),
                Some(pane_id),
                Some(pane_pid),
            ) => Some(PaneIdentity {
                server: ServerIdentity {
                    pid: server_pid,
                    start_time: server_start_time,
                },
                session_id: SessionId(session_id),
                window_id: WindowId(window_id),
                pane_id: PaneId(pane_id),
                pane_pid,
            }),
            _ => None,
        };
        open_terminal_tagged_impl(
            state.inner(),
            app,
            host_id,
            socket.unwrap_or(SocketKind::App),
            session,
            cols,
            rows,
            open_id,
            selected,
        )
        .await
    }
    .await;
    logged("open_terminal", Some(&log_host), result)
}

#[tauri::command]
pub async fn send_input(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    session: String,
    bytes: Vec<u8>,
    open_id: Option<String>,
    socket: Option<SocketKind>,
) -> Result<(), String> {
    let log_host = host_id.clone();
    let socket = socket.unwrap_or(SocketKind::App);
    let result =
        send_input_tagged_impl(state.inner(), host_id, socket, session, bytes, open_id).await;
    logged("send_input", Some(&log_host), result)
}

#[tauri::command]
pub async fn resize_terminal(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    session: String,
    cols: u16,
    rows: u16,
    open_id: Option<String>,
    socket: Option<SocketKind>,
) -> Result<(), String> {
    let log_host = host_id.clone();
    let socket = socket.unwrap_or(SocketKind::App);
    let result =
        resize_terminal_tagged_impl(state.inner(), host_id, socket, session, cols, rows, open_id)
            .await;
    logged("resize_terminal", Some(&log_host), result)
}

#[tauri::command]
pub async fn ack_output(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    session: String,
    byte_count: u32,
    open_id: Option<String>,
    socket: Option<SocketKind>,
) -> Result<(), String> {
    let log_host = host_id.clone();
    let socket = socket.unwrap_or(SocketKind::App);
    let result =
        ack_output_tagged_impl(state.inner(), host_id, socket, session, byte_count, open_id);
    logged("ack_output", Some(&log_host), result)
}

#[tauri::command]
pub async fn close_terminal(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    session: String,
    open_id: Option<String>,
    socket: Option<SocketKind>,
) -> Result<(), String> {
    let log_host = host_id.clone();
    let socket = socket.unwrap_or(SocketKind::App);
    let result = close_terminal_tagged_impl(state.inner(), host_id, socket, session, open_id);
    logged("close_terminal", Some(&log_host), result)
}

#[tauri::command]
pub async fn kill_session(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    session: String,
    session_id: Option<u32>,
    server_pid: Option<u32>,
    server_start_time: Option<u64>,
    socket: Option<SocketKind>,
) -> Result<(), String> {
    let log_host = host_id.clone();
    let result = async move {
        kill_session_impl(
            state.inner(),
            host_id,
            socket.unwrap_or(SocketKind::App),
            session,
            session_id,
            server_pid,
            server_start_time,
        )
        .await
    }
    .await;
    logged("kill_session", Some(&log_host), result)
}

#[tauri::command]
pub async fn disconnect_host(
    state: State<'_, Arc<AppState>>,
    host_id: String,
) -> Result<(), String> {
    let log_host = host_id.clone();
    let result = disconnect_host_impl(state.inner(), host_id).await;
    if result.is_ok() {
        crate::event_log::event("disconnected", Some(&log_host), &[]);
    }
    logged("disconnect_host", Some(&log_host), result)
}

// Host management, settings and keys are in `commands/hosts.rs`; the session
// list, the status query and the directory picker are in
// `commands/inventory.rs`. Both are part of this module, and what they
// export is reached as `commands::<name>`.
mod hosts;
mod inventory;
mod windows;
pub use hosts::*;
pub use inventory::*;

// ---------------------------------------------------------------------
// Opening links from the terminal (UX spec §6.5).
// ---------------------------------------------------------------------

/// Maximum length of a link in characters (UX spec §6.5).
const MAX_LINK_CHARS: usize = 2048;

const LINK_TOO_LONG: &str = "link is longer than 2048 characters";
const LINK_HAS_SPACE_OR_CONTROL: &str = "link contains whitespace or control characters";
const LINK_HAS_INVISIBLE_FORMAT: &str = "link contains invisible formatting characters";
const LINK_SCHEME_NOT_ALLOWED: &str = "only http and https links can be opened";
const LINK_WITHOUT_HOST: &str = "link has no host";

/// Checks a link before `open_link` hands it to the system (UX spec §6.5):
/// the scheme `http://` or `https://` (in any letter case, RFC 3986 §3.1), a
/// host after it, no whitespace or control characters, no invisible format or
/// bidi characters, at most 2048 characters.
///
/// The ban on whitespace keeps the URL in the `%1` of the browser's command
/// template a single argument; it must not be relaxed.
///
/// This is the only barrier: `tauri_plugin_opener::open_url` called from Rust
/// bypasses the plugin's scope check, and the WebView gets no `opener:`
/// permission (capabilities/default.json).
pub fn validate_link(url: &str) -> Result<(), &'static str> {
    if url.chars().count() > MAX_LINK_CHARS {
        return Err(LINK_TOO_LONG);
    }
    if url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(LINK_HAS_SPACE_OR_CONTROL);
    }
    if url.chars().any(is_invisible_format) {
        return Err(LINK_HAS_INVISIBLE_FORMAT);
    }
    let rest = ["http://", "https://"]
        .into_iter()
        .find_map(|scheme| {
            url.get(..scheme.len())
                .filter(|head| head.eq_ignore_ascii_case(scheme))
                .map(|_| &url[scheme.len()..])
        })
        .ok_or(LINK_SCHEME_NOT_ALLOWED)?;
    // The authority runs up to the first `/`, `?` or `#`; strip `userinfo@`
    // (up to the last `@`, as browsers read it) and `:port` from it. An IPv6
    // literal (`[::1]:8080`) starts with `[`, so the part before its first
    // `:` is never empty.
    let authority = rest.find(['/', '?', '#']).map_or(rest, |end| &rest[..end]);
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let host = host_port.split_once(':').map_or(host_port, |(h, _)| h);
    if host.is_empty() {
        return Err(LINK_WITHOUT_HOST);
    }
    Ok(())
}

/// Invisible format and bidi characters that `char::is_control` does not
/// cover (Trojan Source): zero-width characters, direction marks,
/// embeddings, overrides and isolates, and U+FEFF. A link with them would
/// look different in the terminal from the one that is opened.
pub(crate) fn is_invisible_format(c: char) -> bool {
    matches!(
        c,
        '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}'
    )
}

/// Opens a link from the terminal in the default browser (UX spec §6.5; the
/// frontend calls this only after a Ctrl+click). A refused link has no
/// effect. `async`, because synchronous commands run on the main thread:
/// tauri-plugin-opener turns on `shellexecute-on-windows` of the crate
/// `open`, so on Windows `open_url` calls `ShellExecuteExW` in the process,
/// and that can block. The plugin's own `open_url` command is `async` too.
#[tauri::command]
pub async fn open_link(url: String) -> Result<(), String> {
    let result = async move {
        validate_link(&url).map_err(String::from)?;
        tauri_plugin_opener::open_url(url, None::<&str>).map_err(|e| e.to_string())
    }
    .await;
    logged("open_link", None, result)
}

// ---------------------------------------------------------------------
// The notification for waiting sessions (notification spec 2026-12-23).
// ---------------------------------------------------------------------

/// Title and text of the notification, put together by the frontend.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
pub struct WaitingNotificationDto {
    pub title: String,
    pub body: String,
    /// Without a banner, and only in place of one that is still there.
    pub quiet: bool,
}

/// Shows the notification for waiting sessions, replacing the one before, or
/// takes it away (`None`). A click on it brings the window to the front. Does
/// nothing on other systems than Windows; the frontend does not offer the
/// setting there.
#[tauri::command]
pub async fn waiting_notification(
    app: tauri::AppHandle,
    notification: Option<WaitingNotificationDto>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        use crate::notification::{displayed, toast};
        let app_id = app.config().identifier.clone();
        let result = match notification {
            Some(text) => toast::show(
                &app_id,
                &displayed(&text.title),
                &displayed(&text.body),
                text.quiet,
                move || bring_to_front(&app),
            ),
            None => toast::clear(&app_id),
        };
        logged(
            "waiting_notification",
            None,
            result.map_err(|error| error.to_string()),
        )
    }
    #[cfg(not(windows))]
    {
        let _ = (app, notification);
        Ok(())
    }
}

/// The window in front, also from the taskbar. Without an answer: if Windows
/// refuses, the taskbar button flashes instead.
#[cfg(windows)]
fn bring_to_front(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod tofu_tests;

#[cfg(test)]
mod connect_tests;

#[cfg(test)]
mod terminal_ownership_tests;

#[cfg(test)]
mod history_tests;
