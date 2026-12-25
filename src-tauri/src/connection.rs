//! A runtime host owns two SSH connections. Commands snapshot one control
//! generation; PTYs keep the terminal connection across explicit control repair.

mod host_key;
#[cfg(test)]
pub(crate) mod tests;

use crate::ssh::AuthMethod;
use crate::transport::operation_control::{
    ExecError, ExecPhase, ExecReason, OperationControl, Submission,
};
use crate::transport::{
    ConnectControl, ConnectLimits, ExecResult, HostKeyPolicy, HostSpec, RusshTransport, Transport,
};
use async_trait::async_trait;
use host_key::{HostKeyPin, PairHostKeyPolicy, RepairHostKeyPolicy};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::Instant;

pub(crate) const COMMAND_TIMEOUT: Duration = Duration::from_secs(15);

/// The budget for one walk through the sessions of a host
/// (`TmuxClient::observe_sessions`): 2N+3 commands in a row for N sessions.
/// With 15 s for all of them, a host with 20 sessions could never load its
/// list from about 350 ms per command on (43 commands), on every load. At the
/// measured 0.77 s per command, 60 s carry about 35 sessions (report of
/// 2026-11-16 on shell output and the list timeout, `docs/messungen/`; MVP
/// spec §4.1). Every single command keeps its 15 s
/// (`transport::DEFAULT_EXEC_DEADLINE`), so a stalled link still shows after
/// 15 s. Only the list and the check after a bound kill take this walk;
/// mutations stay at `COMMAND_TIMEOUT`.
pub(crate) const SESSION_WALK_TIMEOUT: Duration = Duration::from_secs(60);

/// Spec 2026-10-19 §3: at most this many pump tasks per host, closing ones
/// included. Twice the PTY slots of the terminal connection (8,
/// `owned_operations.rs`): with eight live tiles there is room for pumps that
/// are still running out after an end, so that a quick reattach does not fail
/// here only after its channel was opened (`start_pump` runs at
/// publication). Still bounded, so that hanging pumps show.
const MAX_PUMPS: usize = 16;

/// The least time a Windows host shell gets to start. Measured from 3.3 to
/// 7.7 s, the compile of the script included (`winhost::worker`).
const WORKER_START: Duration = Duration::from_secs(15);

/// For this long after a host refused the shell's script, its reason stands
/// for the next start on the same control connection. The status poll comes
/// every two seconds: without this it would hand the host's virus protection
/// the refused script again each time.
const REFUSAL_STANDS: Duration = Duration::from_secs(15);

/// For this long after a deadline in a channel open, an end of the control
/// connection counts as its consequence. After such a deadline the transport
/// first keeps the connection, waits 2 s for the late answer and as long
/// again for the late channel to close (`owned_operations.rs`, `CLEANUP`);
/// only then does it abort, and that is no longer seen by the command whose
/// deadline ran out, but by the monitor or an unrelated command. The message
/// should still name the cause (UX spec §5.1).
const OPEN_TIMEOUT_CAUSE: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ControlHealth {
    Ready,
    Degraded,
    Reconnecting,
    AuthenticationRequired,
}

impl ControlHealth {
    /// The name the frontend gets (`snake_case`), for the log file.
    pub fn name(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::Degraded => "degraded",
            Self::Reconnecting => "reconnecting",
            Self::AuthenticationRequired => "authentication_required",
        }
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ControlStateEvent {
    pub host_id: String,
    pub control_generation: u64,
    pub state: ControlHealth,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct TerminalTransportLostEvent {
    pub host_id: String,
}

pub(crate) trait ConnectionEvents: Send + Sync + 'static {
    fn control_state(&self, event: ControlStateEvent);
    fn terminal_transport_lost(&self, event: TerminalTransportLostEvent);
}

/// The second connection of a pair (or the control connection in a repair)
/// met a different host key than the open one. The text is the one the user
/// reads (UX spec §10); the error code `host_key_rejected` is made from the
/// type in `commands.rs`.
#[derive(Debug, thiserror::Error)]
#[error(
    "This server answered with a different host key than the open connection. \
     For safety, the second connection was refused."
)]
pub(crate) struct PairIdentityRejected;

struct Repair {
    control: ConnectControl,
    started: bool,
}

struct State {
    closing: bool,
    terminal_lost: bool,
    generation: u64,
    health: ControlHealth,
    control: Option<Arc<RusshTransport>>,
    /// When the deadline of a command last ran out in a channel open while
    /// the transport stayed usable (`OPEN_TIMEOUT_CAUSE`).
    open_timed_out: Option<Instant>,
    repair: Option<Repair>,
    monitor: Option<tokio::task::JoinHandle<()>>,
    pumps: tokio::task::JoinSet<()>,
}

impl State {
    /// The message for an end of the control connection that follows a
    /// deadline in a channel open; consumes the mark.
    fn open_timeout_cause(&mut self) -> Option<String> {
        let at = self.open_timed_out.take()?;
        (at.elapsed() <= OPEN_TIMEOUT_CAUSE).then(|| {
            format!(
                "The control connection has ended ({}, {}).",
                ExecPhase::Open.as_str(),
                ExecReason::Timeout.as_str()
            )
        })
    }
}

/// The host shell of a Windows host (`winhost::worker`), with the control
/// generation it belongs to.
enum WorkerSlot {
    Empty,
    Running(u64, Arc<crate::winhost::worker::Worker>),
    /// The host refused the script: when, and the message with its reason.
    Refused(u64, tokio::time::Instant, String),
}

pub(crate) struct HostConnection {
    id: String,
    spec: HostSpec,
    pin: HostKeyPin,
    terminal: Arc<RusshTransport>,
    state: Mutex<State>,
    changed: watch::Sender<()>,
    events: Arc<dyn ConnectionEvents>,
    /// The host's system, found by the first command that needs it (host
    /// platforms spec 2026-12-12 §4.3).
    platform: tokio::sync::OnceCell<crate::platform::HostPlatform>,
    /// Started by the first command that needs it.
    worker: tokio::sync::Mutex<WorkerSlot>,
}

impl HostConnection {
    /// The host's system, probed once per connection and kept for it. A
    /// failed probe keeps nothing: the next caller asks again.
    pub(crate) async fn platform(
        &self,
        commands: &dyn crate::transport::Transport,
    ) -> anyhow::Result<crate::platform::HostPlatform> {
        self.platform
            .get_or_try_init(|| crate::platform::detect(commands))
            .await
            .copied()
    }

    /// The host shell of a Windows host on the control connection of
    /// `commands`. A worker that ended, or that runs on an older control
    /// connection, is replaced; starting one takes a few seconds, and
    /// callers that come meanwhile wait for the same start. After a refused
    /// start they get its reason for a while (`REFUSAL_STANDS`).
    pub(crate) async fn worker(
        &self,
        commands: &CommandTransport,
        deadline: tokio::time::Instant,
    ) -> anyhow::Result<Arc<crate::winhost::worker::Worker>> {
        let mut slot = self.worker.lock().await;
        match &*slot {
            WorkerSlot::Running(generation, worker)
                if *generation == commands.generation && worker.is_usable() =>
            {
                return Ok(worker.clone());
            }
            WorkerSlot::Refused(generation, at, reason)
                if *generation == commands.generation && at.elapsed() < REFUSAL_STANDS =>
            {
                anyhow::bail!("{reason}");
            }
            _ => {}
        }
        *slot = WorkerSlot::Empty;
        let transport = commands
            .transport
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("host not connected"))?;
        // A start gets at least `WORKER_START`, even for a caller with a
        // shorter deadline: a poll (5 s) that comes first after a reconnect
        // would otherwise give up in the middle of every start and never
        // get a worker. That one poll takes longer instead.
        let deadline = deadline.max(tokio::time::Instant::now() + WORKER_START);
        match crate::winhost::worker::Worker::start(transport, deadline).await {
            Ok(worker) => {
                let worker = Arc::new(worker);
                *slot = WorkerSlot::Running(commands.generation, worker.clone());
                Ok(worker)
            }
            Err(error) => {
                if crate::winhost::worker::is_shell_ended(&error) {
                    let now = tokio::time::Instant::now();
                    *slot = WorkerSlot::Refused(commands.generation, now, error.to_string());
                }
                Err(error)
            }
        }
    }

    /// What goes in front of each command line to this host
    /// (`HostPlatform::command_prefix`). Nothing while the system is not
    /// known yet: the probes themselves go out without it.
    pub(crate) fn command_prefix(&self) -> &'static str {
        self.platform
            .get()
            .map_or("", |platform| platform.command_prefix())
    }

    /// Where the scripts of a bound session read process facts on this host
    /// (`HostPlatform::process_facts`). `/proc` while the system is not known
    /// yet; every list and poll probes it before its first tmux line.
    pub(crate) fn process_facts(&self) -> crate::platform::ProcessFacts {
        self.platform
            .get()
            .map_or(crate::platform::ProcessFacts::Proc, |platform| {
                platform.process_facts()
            })
    }

    /// For tests that pin the commands of one path: the connection already
    /// knows its system, so no probe goes out first.
    #[cfg(test)]
    pub(crate) fn assume_platform(&self, platform: crate::platform::HostPlatform) {
        self.platform
            .set(platform)
            .expect("the system was already known");
    }

    pub(crate) async fn connect(
        id: String,
        spec: HostSpec,
        method: AuthMethod,
        policy: Arc<dyn HostKeyPolicy>,
        control: ConnectControl,
        events: Arc<dyn ConnectionEvents>,
    ) -> anyhow::Result<Arc<Self>> {
        // Both credentials are prepared before either network connection. The
        // first transport's Drop aborts its socket if the second leg fails.
        let (first, second) = RusshTransport::prepare_pair(method, &control).await?;
        let policy = Arc::new(PairHostKeyPolicy::new(&spec, control.clone(), policy));
        let build = async {
            let first = RusshTransport::connect_prepared_controlled(
                &spec,
                policy.clone(),
                first,
                control.clone(),
            )
            .await?;
            let terminal = RusshTransport::connect_prepared_controlled(
                &spec,
                policy.clone(),
                second,
                control.clone(),
            )
            .await?;
            control.with_active(|| ())?;
            let pin = policy.pin().ok_or(PairIdentityRejected)?;
            let (changed, _) = watch::channel(());
            Ok(Arc::new(Self {
                id,
                spec,
                pin,
                terminal: Arc::new(terminal),
                events,
                changed,
                platform: tokio::sync::OnceCell::new(),
                worker: tokio::sync::Mutex::new(WorkerSlot::Empty),
                state: Mutex::new(State {
                    closing: false,
                    terminal_lost: false,
                    generation: 0,
                    health: ControlHealth::Ready,
                    control: Some(Arc::new(first)),
                    open_timed_out: None,
                    repair: None,
                    monitor: None,
                    pumps: tokio::task::JoinSet::new(),
                }),
            }))
        }
        .await;
        if policy.rejected() {
            return Err(PairIdentityRejected.into());
        }
        build
    }

    /// One monitor per host, owned and joined by dispose. It holds no strong
    /// HostConnection reference while waiting, so dropping the host aborts IO.
    pub(crate) fn start_monitor(self: &Arc<Self>) {
        let mut state = self.state.lock().unwrap();
        if state.closing || state.monitor.is_some() {
            return;
        }
        let weak = Arc::downgrade(self);
        let changed = self.changed.subscribe();
        state.monitor = Some(tokio::spawn(Self::monitor(weak, changed)));
    }

    async fn monitor(weak: Weak<Self>, mut changed: watch::Receiver<()>) {
        loop {
            let Some(host) = weak.upgrade() else { return };
            let snapshot = {
                let state = host.state.lock().unwrap();
                if state.closing {
                    return;
                }
                (
                    host.terminal.clone(),
                    state.terminal_lost,
                    state.control.clone(),
                    state.generation,
                    state.repair.as_ref().map(|repair| repair.control.clone()),
                )
            };
            drop(host);
            let (terminal, terminal_lost, control, generation, repair) = snapshot;
            tokio::select! {
                biased;
                result = changed.changed() => { if result.is_err() { return; } },
                _ = terminal.closed(), if !terminal_lost => {
                    if let Some(host) = weak.upgrade() { host.terminal_ended(); }
                },
                _ = async { match control { Some(control) => control.closed().await, None => std::future::pending().await } } => {
                    if let Some(host) = weak.upgrade() { host.control_ended(generation); }
                },
                _ = async { match repair { Some(repair) => { let _ = repair.wait_total(std::future::pending::<()>()).await; }, None => std::future::pending().await } } => {
                    if let Some(host) = weak.upgrade() {
                        host.finish_repair_failure(generation, false, "Control reconnection cancelled or timed out.");
                    }
                }
            }
        }
    }

    fn emit(&self, state: &State, message: Option<String>) {
        // The same short gate admits events and starts Closing. Events already
        // handed to the sink are additionally guarded by runtime ID in the UI.
        if !state.closing {
            self.events.control_state(ControlStateEvent {
                host_id: self.id.clone(),
                control_generation: state.generation,
                state: state.health,
                message,
            });
        }
    }

    fn terminal_ended(&self) {
        let mut state = self.state.lock().unwrap();
        if state.closing || state.terminal_lost {
            return;
        }
        state.terminal_lost = true;
        if let Some(repair) = state.repair.take() {
            repair.control.cancel();
        }
        self.events
            .terminal_transport_lost(TerminalTransportLostEvent {
                host_id: self.id.clone(),
            });
        self.changed.send_replace(());
    }

    fn control_ended(&self, generation: u64) {
        let mut state = self.state.lock().unwrap();
        if state.closing || state.generation != generation || state.control.is_none() {
            return;
        }
        state.control.take();
        state.health = ControlHealth::Degraded;
        let message = state
            .open_timeout_cause()
            .unwrap_or_else(|| "The control connection has ended.".into());
        self.emit(&state, Some(message));
        self.changed.send_replace(());
    }

    pub(crate) fn terminal(&self) -> &Arc<RusshTransport> {
        &self.terminal
    }

    pub(crate) fn start_pump(
        &self,
        future: impl std::future::Future<Output = ()> + Send + 'static,
    ) -> anyhow::Result<()> {
        let mut state = self.state.lock().unwrap();
        anyhow::ensure!(
            !state.closing && !state.terminal_lost,
            "host terminal transport is unavailable"
        );
        while state.pumps.try_join_next().is_some() {}
        anyhow::ensure!(
            state.pumps.len() < MAX_PUMPS,
            "too many terminal output tasks are still closing"
        );
        state.pumps.spawn(future);
        Ok(())
    }

    pub(crate) fn command(self: &Arc<Self>, deadline: Instant) -> CommandTransport {
        self.command_transport(OperationControl::with_deadline(deadline), true)
    }

    /// Same control identity as `command`, but reuses an existing operation
    /// (absolute deadline and cancel state) instead of opening a new one.
    /// Dropping this transport must not cancel that shared operation.
    pub(crate) fn command_sharing(
        self: &Arc<Self>,
        operation: OperationControl,
    ) -> CommandTransport {
        self.command_transport(operation, false)
    }

    fn command_transport(
        self: &Arc<Self>,
        operation: OperationControl,
        owns_operation: bool,
    ) -> CommandTransport {
        let state = self.state.lock().unwrap();
        let transport = if !state.closing && state.health == ControlHealth::Ready {
            state.control.clone()
        } else {
            None
        };
        CommandTransport {
            host: Arc::downgrade(self),
            transport,
            generation: state.generation,
            operation,
            owns_operation,
            mutation_completed: AtomicBool::new(false),
            unknown_mutation: AtomicBool::new(false),
        }
    }

    /// One rule for every command, whatever its phase: only an unusable
    /// transport sets Degraded. A failed command on a usable transport changes
    /// nothing; only its caller sees its error.
    fn observe(&self, generation: u64, result: &anyhow::Result<ExecResult>) {
        let mut state = self.state.lock().unwrap();
        if state.closing || generation != state.generation || state.control.is_none() {
            return;
        }
        let previous = state.health;
        let usable = state
            .control
            .as_ref()
            .is_some_and(|control| control.is_usable());
        let mut message = None;
        if !usable {
            state.control.take();
            state.health = ControlHealth::Degraded;
            // After a deadline in a channel open, that deadline is the cause,
            // even if only a later, unrelated command notices the end.
            message = Some(
                state
                    .open_timeout_cause()
                    .unwrap_or_else(|| degraded_message(result)),
            );
        } else if result.is_ok() {
            state.health = ControlHealth::Ready;
            state.open_timed_out = None;
        } else if is_open_timeout(result) {
            state.open_timed_out = Some(Instant::now());
        }
        if state.health != previous {
            self.emit(&state, message);
            self.changed.send_replace(());
        }
    }

    pub(crate) fn begin_repair(&self) -> anyhow::Result<u64> {
        let mut state = self.state.lock().unwrap();
        anyhow::ensure!(
            !state.closing && !state.terminal_lost && self.terminal.is_usable(),
            "host terminal transport is unavailable"
        );
        anyhow::ensure!(
            matches!(
                state.health,
                ControlHealth::Degraded | ControlHealth::AuthenticationRequired
            ),
            "control connection does not need reconnection"
        );
        anyhow::ensure!(
            state.repair.is_none(),
            "control reconnection already pending"
        );
        state.generation = state
            .generation
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("control generation exhausted"))?;
        state.health = ControlHealth::Reconnecting;
        state.repair = Some(Repair {
            control: ConnectControl::new(ConnectLimits::default()),
            started: false,
        });
        self.emit(&state, None);
        self.changed.send_replace(());
        Ok(state.generation)
    }

    pub(crate) fn take_repair(self: &Arc<Self>, generation: u64) -> anyhow::Result<RepairAttempt> {
        let mut state = self.state.lock().unwrap();
        anyhow::ensure!(
            !state.closing && !state.terminal_lost && state.generation == generation,
            "control reconnection is no longer current"
        );
        let repair = state
            .repair
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("no pending control reconnection"))?;
        anyhow::ensure!(!repair.started, "control reconnection was already started");
        repair.control.with_active(|| ())?;
        repair.started = true;
        Ok(RepairAttempt {
            host: self.clone(),
            generation,
            control: repair.control.clone(),
            finished: false,
        })
    }

    pub(crate) fn cancel_repair(&self, generation: u64) {
        self.finish_repair_failure(generation, false, "Control reconnection cancelled.");
    }

    fn finish_repair_failure(&self, generation: u64, authentication: bool, message: &str) {
        let mut state = self.state.lock().unwrap();
        if state.closing || state.generation != generation || state.repair.is_none() {
            return;
        }
        if let Some(repair) = state.repair.take() {
            repair.control.cancel();
        }
        state.health = if authentication {
            ControlHealth::AuthenticationRequired
        } else {
            ControlHealth::Degraded
        };
        self.emit(&state, Some(message.into()));
        self.changed.send_replace(());
    }

    /// Immediate IO stop is synchronous; no russh queue can delay closing.
    pub(crate) fn abort(&self) {
        let mut state = self.state.lock().unwrap();
        state.closing = true;
        if let Some(repair) = state.repair.take() {
            repair.control.cancel();
        }
        if let Some(control) = &state.control {
            control.abort();
        }
        self.terminal.abort();
        state.pumps.abort_all();
        self.changed.send_replace(());
    }

    pub(crate) async fn dispose(&self) {
        self.abort();
        let (control, monitor, mut pumps) = {
            let mut state = self.state.lock().unwrap();
            (
                state.control.take(),
                state.monitor.take(),
                std::mem::take(&mut state.pumps),
            )
        };
        let terminal = self.terminal.dispose();
        let control = async {
            if let Some(control) = control {
                control.dispose().await;
            }
        };
        let monitor = async {
            if let Some(mut monitor) = monitor {
                if tokio::time::timeout(Duration::from_secs(2), &mut monitor)
                    .await
                    .is_err()
                {
                    monitor.abort();
                    let _ = monitor.await;
                }
            }
        };
        let pumps = async {
            let _ = tokio::time::timeout(Duration::from_secs(2), async {
                while pumps.join_next().await.is_some() {}
            })
            .await;
            // JoinSet drop aborts any remaining task; a fallback is not a claim
            // that a blocked synchronous sink was fully joined.
        };
        tokio::join!(terminal, control, monitor, pumps);
    }
}

impl Drop for HostConnection {
    fn drop(&mut self) {
        self.abort();
        if let Some(monitor) = self.state.get_mut().unwrap().monitor.take() {
            monitor.abort();
        }
    }
}

/// Did this command's deadline run out while its channel was being opened?
fn is_open_timeout(result: &anyhow::Result<ExecResult>) -> bool {
    result
        .as_ref()
        .err()
        .and_then(|error| error.downcast_ref::<ExecError>())
        .is_some_and(|error| error.phase == ExecPhase::Open && error.reason == ExecReason::Timeout)
}

/// The message on the change to Degraded: the phase and reason of the
/// triggering error as words, never as debug output (UX spec §5.1).
fn degraded_message(result: &anyhow::Result<ExecResult>) -> String {
    match result
        .as_ref()
        .err()
        .and_then(|error| error.downcast_ref::<ExecError>())
    {
        Some(error) => format!(
            "The control connection has ended ({}, {}).",
            error.phase.as_str(),
            error.reason.as_str()
        ),
        None => "The control connection has ended.".into(),
    }
}

pub(crate) struct RepairAttempt {
    host: Arc<HostConnection>,
    generation: u64,
    pub(crate) control: ConnectControl,
    finished: bool,
}

impl RepairAttempt {
    pub(crate) async fn connect(
        &mut self,
        method: AuthMethod,
        known_hosts: String,
    ) -> anyhow::Result<()> {
        let policy = Arc::new(RepairHostKeyPolicy::new(
            self.host.pin.clone(),
            known_hosts,
            self.control.clone(),
        ));
        let result = RusshTransport::connect_controlled(
            &self.host.spec,
            policy.clone(),
            method,
            self.control.clone(),
        )
        .await;
        if policy.rejected() {
            return Err(PairIdentityRejected.into());
        }
        let transport = Arc::new(result?);
        let mut state = self.host.state.lock().unwrap();
        anyhow::ensure!(
            !state.closing
                && !state.terminal_lost
                && state.generation == self.generation
                && state.repair.is_some(),
            "control reconnection is no longer current"
        );
        self.control.with_active(|| {
            state.control = Some(transport);
            state.open_timed_out = None;
            state.repair = None;
            state.health = ControlHealth::Ready;
            self.host.emit(&state, None);
            self.host.changed.send_replace(());
            self.finished = true;
        })?;
        Ok(())
    }

    pub(crate) fn fail(&mut self, authentication: bool, message: &str) {
        self.host
            .finish_repair_failure(self.generation, authentication, message);
        self.finished = true;
    }
}

impl Drop for RepairAttempt {
    fn drop(&mut self) {
        if !self.finished {
            self.host.cancel_repair(self.generation);
        }
    }
}

/// Fixed control identity and one absolute deadline for an entire IPC command.
pub(crate) struct CommandTransport {
    host: Weak<HostConnection>,
    transport: Option<Arc<RusshTransport>>,
    pub(crate) generation: u64,
    operation: OperationControl,
    owns_operation: bool,
    mutation_completed: AtomicBool,
    unknown_mutation: AtomicBool,
}

impl CommandTransport {
    #[cfg(test)]
    pub(crate) fn operation(&self) -> &OperationControl {
        &self.operation
    }

    /// `HostConnection::process_facts` of the host this transport belongs
    /// to; `/proc` when the host is gone, as its commands fail anyway.
    pub(crate) fn process_facts(&self) -> crate::platform::ProcessFacts {
        self.host
            .upgrade()
            .map_or(crate::platform::ProcessFacts::Proc, |host| {
                host.process_facts()
            })
    }

    pub(crate) fn can_cleanup(&self) -> bool {
        !self.unknown_mutation.load(Ordering::Acquire)
            && self.operation.with_active(|| ()).is_ok()
            && self
                .transport
                .as_ref()
                .is_some_and(|transport| transport.is_usable())
    }

    pub(crate) fn unknown_outcome(&self) -> bool {
        self.unknown_mutation.load(Ordering::Acquire)
            || self.mutation_completed.load(Ordering::Acquire)
    }

    async fn execute(
        &self,
        line: &str,
        timeout: Duration,
        mutation: bool,
    ) -> anyhow::Result<ExecResult> {
        // No follow-up mutation/cleanup is admitted after an unconfirmed send.
        // This also protects prepare_server's best-effort restoration path.
        if self.unknown_mutation.load(Ordering::Acquire) {
            return Err(ExecError {
                phase: ExecPhase::Admission,
                reason: ExecReason::Unavailable,
                submission: Submission::NotSubmitted,
            }
            .into());
        }
        let prefix = self.host.upgrade().map_or("", |host| host.command_prefix());
        let prefixed;
        let line = if prefix.is_empty() {
            line
        } else {
            prefixed = format!("{prefix}{line}");
            prefixed.as_str()
        };
        let result = match &self.transport {
            Some(transport) => {
                let deadline = self.operation.deadline().min(Instant::now() + timeout);
                if deadline == self.operation.deadline() {
                    transport
                        .exec_controlled(line, self.operation.clone())
                        .await
                } else {
                    // Dropping the child future cancels its owned channel work.
                    match self
                        .operation
                        .wait(
                            transport
                                .exec_controlled(line, OperationControl::with_deadline(deadline)),
                        )
                        .await
                    {
                        Ok(result) => result,
                        Err(error) => Err(ExecError {
                            phase: ExecPhase::Read,
                            reason: error.into(),
                            submission: Submission::PossiblySubmitted,
                        }
                        .into()),
                    }
                }
            }
            None => Err(ExecError {
                phase: ExecPhase::Admission,
                reason: ExecReason::Unavailable,
                submission: Submission::NotSubmitted,
            }
            .into()),
        };
        if mutation {
            match &result {
                Ok(result) if result.code == 0 => {
                    self.mutation_completed.store(true, Ordering::Release);
                }
                Err(error)
                    if error
                        .downcast_ref::<ExecError>()
                        .is_some_and(|error| error.submission == Submission::PossiblySubmitted) =>
                {
                    self.unknown_mutation.store(true, Ordering::Release);
                }
                _ => {}
            }
        }
        if let Some(host) = self.host.upgrade() {
            host.observe(self.generation, &result);
        }
        result
    }
}

#[async_trait]
impl Transport for CommandTransport {
    async fn exec_with_deadline(
        &self,
        line: &str,
        timeout: Duration,
    ) -> anyhow::Result<ExecResult> {
        self.execute(line, timeout, false).await
    }

    async fn exec_mutation(&self, line: &str) -> anyhow::Result<ExecResult> {
        self.execute(line, COMMAND_TIMEOUT, true).await
    }

    async fn dispose(&self) {
        if self.owns_operation {
            self.operation.cancel();
        }
    }
}

impl Drop for CommandTransport {
    fn drop(&mut self) {
        if self.owns_operation {
            self.operation.cancel();
        }
    }
}
