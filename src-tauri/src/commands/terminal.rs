//! Terminal lifecycle from the first platform probe to the final PTY close.
//! A reservation identifies each opening, including those cancelled before
//! the terminal transport sees a request.

use super::*;
use crate::tmux::attach_confirmation::{
    absolute_probe, named_probe, parse_clients, process_command, registered_with_process,
    registration_ready, verify_process, SocketBinding, Unverified,
};
use crate::tmux::ClientFeatures;

/// UX spec §5.6: deadline of the optional history capture when opening.
const HISTORY_TIMEOUT: Duration = Duration::from_secs(2);

/// UX spec §5.6, remaining time: this much of the open's deadline must be left
/// after the capture's deadline.
const HISTORY_RESERVE: Duration = Duration::from_millis(300);

/// UX spec §5.6: at most this much history; older lines are dropped.
const HISTORY_MAX_BYTES: usize = 2 * 1024 * 1024;

/// UX spec §5.6: size of the history chunks in `terminal://output`.
const HISTORY_CHUNK_BYTES: usize = 32 * 1024;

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
        }
        Ok(Self {
            state: state.clone(),
            key,
            generation,
            control,
        })
    }

    /// Keep a published channel until platform, name and binding checks pass.
    /// A close or a newer reservation during the probe wins this race.
    fn replace_channel(&self) -> Result<(), String> {
        let mut terms = registry(&self.state.terminals);
        if terms
            .pending
            .get(&self.key)
            .is_none_or(|p| p.generation != self.generation)
        {
            return Err("terminal setup was cancelled or replaced".into());
        }
        self.control
            .with_active(|| {
                if let Some(entry) = terms.remove(&self.key) {
                    close_entry(entry);
                }
            })
            .map_err(|error| error.to_string())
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
pub(super) fn fresh_attach_nonce() -> String {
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
pub(super) fn attach_not_confirmed(control: &OperationControl) -> String {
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
    attempt: &TerminalAttempt,
) -> Result<crate::transport::PtyHandle, String> {
    let control = attempt.control.clone();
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
    // Both probes and the guarded command must accept the selected target
    // before replacing a live channel. Free its slot before opening the PTY.
    attempt.replace_channel()?;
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
    for round in 0..J_ATTEMPTS {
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
        if round + 1 == J_ATTEMPTS {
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
pub(super) const CONFIRM_ATTEMPTS: u32 = 4;

/// After attaching, reads in this order: the session list, the session's
/// resolution, the inventory, the resolution again and the list again. If
/// meanwhile a session is created or ends elsewhere on the same server, that
/// changes only the list, not the chosen binding; the check then reads again
/// (`messung-2026-10-25-m31-abnahme.md`, its first finding). Every other
/// difference is final.
pub(super) async fn confirm_attached_binding(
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
    // A reconnect may mount a tile before the first list has identified
    // this host. Its close must cancel the probe as well as a pending PTY.
    let attempt = TerminalAttempt::reserve(state, &host_id, socket, &session, &open_id, &host)?;
    let commands = host.command_sharing(attempt.control.clone());
    let windows = attempt
        .control
        .wait(inventory::is_windows(&host, &commands))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.message)?;
    let windows_line = if windows {
        // psmux has only the app namespace. A stale tmux binding from a
        // previous connection must never turn into an attach by name.
        if socket == SocketKind::Default {
            return Err(FOREIGN_UNBOUND.into());
        }
        if selected.is_some() {
            return Err(
                "A tmux pane cannot be opened on Windows. Reload sessions and choose a psmux session."
                    .into(),
            );
        }
        Some(windows::attach_line(state, &session)?)
    } else {
        None
    };
    // A numeric selection is checked in open_confirmed_pty first.
    if selected.is_none() {
        attempt.replace_channel()?;
    }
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
    let mut pty = if let Some(line) = windows_line {
        host.terminal()
            .open_attach_pending(line, cols, rows, attempt.control.clone(), None)
            .await
            .map_err(|error| error.to_string())?
            .confirm()
    } else if let Some(selected) = selected {
        open_confirmed_pty(&host, &tmux_socket, selected, cols, rows, &attempt).await?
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

/// Clone the handle under the registry lock and release that lock before
/// the network write. Other channels and acknowledgements must keep moving.
fn terminal_handle(
    state: &AppState,
    host_id: &str,
    socket: SocketKind,
    session: &str,
    open_id: Option<&str>,
) -> Result<Arc<PtyHandle>, String> {
    let key = session_key(host_id, socket, session);
    registry(&state.terminals)
        .get(&key)
        .filter(|entry| open_id.is_none_or(|id| entry.open_id == id))
        .map(|entry| entry.pty.clone())
        .ok_or_else(|| "no terminal open for this session".to_string())
}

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
    let pty = terminal_handle(state, &host_id, socket, &session, open_id.as_deref())?;
    pty.write(&bytes).await.map_err(|e| e.to_string())
}

pub async fn resize_terminal_tagged_impl(
    state: &Arc<AppState>,
    host_id: String,
    socket: SocketKind,
    session: String,
    cols: u16,
    rows: u16,
    open_id: Option<String>,
) -> Result<(), String> {
    let pty = terminal_handle(state, &host_id, socket, &session, open_id.as_deref())?;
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

#[cfg(test)]
#[path = "history_tests.rs"]
mod history_tests;
