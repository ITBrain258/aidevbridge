use super::abortable_io::{AbortHandle, AbortableIo};
use super::OperationControl;
use super::{ConnectControl, ConnectError, ExecResult, HostKeyPolicy, HostSpec, Transport};
use crate::ssh::auth::{
    authenticate_prepared, prepare_auth_owned, prepare_auth_pair_owned, AuthError, AuthMethod,
    PreparedAuth,
};
use crate::tmux::OwnSocket;
use anyhow::Context;
use async_trait::async_trait;
use russh::client::{self, Handle, Msg};
use russh::keys::PublicKeyBase64;
use russh::{ChannelMsg, Sig};
use std::future::Future;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::pin::Pin;
use std::sync::{Arc, LazyLock};
use std::task::Poll;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::{watch, Semaphore};
mod owned_operations;
mod pty_output;
use owned_operations::Operations;
pub use owned_operations::{PendingPty, PtyHandle, StreamHandle};
pub use pty_output::PtyOutputReceiver;

/// For tests that measure the wait for a PTY slot (also in `commands`).
#[cfg(test)]
pub(crate) use owned_operations::SLOT_WAIT;

// Admission includes queued and running jobs. Permits move into spawn_blocking
// so cancellation cannot create unbounded detached key/KDF or resolver work.
struct BlockingPool {
    admitted: Arc<Semaphore>,
    workers: Arc<Semaphore>,
    admission_grace: Duration,
}

static PREPARATION_POOL: LazyLock<BlockingPool> = LazyLock::new(|| BlockingPool::new(2, 8));
static RESOLVER_POOL: LazyLock<BlockingPool> = LazyLock::new(|| BlockingPool::new(2, 8));

/// How long a key preparation or name resolution waits for an admitted place
/// before it fails as busy. Without it the ninth of more than eight hosts
/// connecting at once (a restored workspace, a reconnect after standby)
/// would fail at once. Waiting holds no blocking thread, so the bound on queued
/// and detached work stays; cancel and the attempt's budgets end the wait.
const ADMISSION_GRACE: Duration = Duration::from_secs(5);

impl BlockingPool {
    fn new(workers: usize, admitted: usize) -> Self {
        Self {
            admitted: Arc::new(Semaphore::new(admitted)),
            workers: Arc::new(Semaphore::new(workers)),
            admission_grace: ADMISSION_GRACE,
        }
    }

    /// For tests that look at a full admission without waiting the full grace.
    #[cfg(test)]
    fn with_grace(mut self, grace: Duration) -> Self {
        self.admission_grace = grace;
        self
    }

    async fn prepare<P>(
        &self,
        method: AuthMethod,
        control: &ConnectControl,
        prepare: P,
    ) -> anyhow::Result<PreparedAuth>
    where
        P: FnOnce(AuthMethod) -> Result<PreparedAuth, AuthError> + Send + 'static,
    {
        self.run(
            control,
            ConnectError::PreparationBusy,
            ConnectError::PreparationFailed,
            move || prepare(method).map_err(anyhow::Error::from),
        )
        .await
    }

    async fn run<T, F>(
        &self,
        control: &ConnectControl,
        busy: ConnectError,
        failed: ConnectError,
        work: F,
    ) -> anyhow::Result<T>
    where
        T: Send + 'static,
        F: FnOnce() -> anyhow::Result<T> + Send + 'static,
    {
        control.with_active(|| ())?;
        let admission = match self.admitted.clone().try_acquire_owned() {
            Ok(permit) => permit,
            // Full: wait a little for a place. Cancel and the attempt's own
            // budget end the wait with their reason, the grace with `busy`.
            Err(_) => {
                let waited = control
                    .wait_total(tokio::time::timeout(
                        self.admission_grace,
                        self.admitted.clone().acquire_owned(),
                    ))
                    .await?;
                match waited {
                    Ok(Ok(permit)) => permit,
                    Ok(Err(_)) | Err(_) => return Err(busy.into()),
                }
            }
        };
        let worker = control
            .wait_total(self.workers.clone().acquire_owned())
            .await?
            .map_err(|_| failed)?;
        let worker_control = control.clone();
        let job = tokio::task::spawn_blocking(move || {
            let (_admission, _worker) = (admission, worker);
            worker_control.with_active(|| ())?;
            work()
        });
        control.wait_total(job).await?.map_err(|_| failed)?
    }
}

/// RFC 8305 §5 (Happy Eyeballs): the head start a connection attempt gets
/// before the one to the next address starts beside it.
const CONNECTION_ATTEMPT_DELAY: Duration = Duration::from_millis(250);

/// DNS runs only in a retained-capacity worker; that closure never owns a TCP
/// connector. Addresses keep std/Tokio's original order (RFC 6724, usually
/// IPv6 first). A failed attempt starts the next address at once; one still
/// pending after `CONNECTION_ATTEMPT_DELAY` gets the next address beside it
/// (RFC 8305), so a silently dropped first address (broken IPv6, a VPN route)
/// does not spend the whole budget. The first stream wins and the other
/// attempts are dropped. Every new attempt checks the budget first. The caller
/// includes this entire function in the single network budget.
async fn resolve_and_connect<R, C, CF>(
    spec: &HostSpec,
    control: &ConnectControl,
    pool: &BlockingPool,
    resolve: R,
    mut connect: C,
) -> anyhow::Result<TcpStream>
where
    R: FnOnce(String, u16) -> std::io::Result<Vec<SocketAddr>> + Send + 'static,
    C: FnMut(SocketAddr) -> CF,
    CF: Future<Output = std::io::Result<TcpStream>>,
{
    control.check_network()?;
    let addresses = if let Ok(ip) = spec.hostname.parse::<IpAddr>() {
        vec![SocketAddr::new(ip, spec.port)]
    } else {
        let host = spec.hostname.clone();
        let port = spec.port;
        pool.run(
            control,
            ConnectError::NetworkCapacity,
            ConnectError::ResolverFailed,
            move || resolve(host, port).context(AuthError::HostUnreachable),
        )
        .await?
    };
    enum Attempt {
        Done(usize, std::io::Result<TcpStream>),
        Delay,
    }
    // Each attempt keeps the position of its address. The error reported at
    // the end is the one of the last address, as with sequential attempts,
    // not the one that happened to fail last: the local network check on
    // Android reads it (`local_network::host_answered`).
    let mut pending = addresses.into_iter().enumerate();
    let mut running: Vec<(usize, Pin<Box<CF>>)> = Vec::new();
    let mut last_error: Option<(usize, std::io::Error)> = None;
    loop {
        if running.is_empty() {
            let Some((position, address)) = pending.next() else {
                break;
            };
            control.check_network()?;
            running.push((position, Box::pin(connect(address))));
        }
        let more = pending.len() > 0;
        let delay = tokio::time::sleep(CONNECTION_ATTEMPT_DELAY);
        tokio::pin!(delay);
        let attempt = std::future::poll_fn(|cx| {
            for (index, (_, future)) in running.iter_mut().enumerate() {
                if let Poll::Ready(result) = future.as_mut().poll(cx) {
                    return Poll::Ready(Attempt::Done(index, result));
                }
            }
            if more && delay.as_mut().poll(cx).is_ready() {
                return Poll::Ready(Attempt::Delay);
            }
            Poll::Pending
        })
        .await;
        match attempt {
            Attempt::Done(_, Ok(stream)) => return Ok(stream),
            Attempt::Done(index, Err(error)) => {
                let (position, future) = running.remove(index);
                drop(future);
                if last_error.as_ref().is_none_or(|(last, _)| position > *last) {
                    last_error = Some((position, error));
                }
            }
            Attempt::Delay => {}
        }
        if let Some((position, address)) = pending.next() {
            control.check_network()?;
            running.push((position, Box::pin(connect(address))));
        }
    }
    Err(last_error.map(|(_, error)| error).unwrap_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "could not resolve to any address",
        )
    }))
    .context(AuthError::HostUnreachable)
}

fn resolve_hostname(host: String, port: u16) -> std::io::Result<Vec<SocketAddr>> {
    (host.as_str(), port)
        .to_socket_addrs()
        .map(Iterator::collect)
}

struct AttemptGuard(Option<ConnectControl>);
impl Drop for AttemptGuard {
    fn drop(&mut self) {
        if let Some(control) = &self.0 {
            control.cancel();
        }
    }
}

struct Handler {
    host: String,
    port: u16,
    policy: Arc<dyn HostKeyPolicy>,
    control: ConnectControl,
    ended: watch::Sender<bool>,
}

impl Drop for Handler {
    fn drop(&mut self) {
        self.ended.send_replace(true);
    }
}

impl client::Handler for Handler {
    type Error = russh::Error;

    /// russh's default implementation rejects ALL keys (spec 2026-07-25,
    /// V20). This override delegates to the policy on purpose; never return
    /// `Ok(true)` unconditionally.
    ///
    /// The server may present an SSH certificate instead of a plain key. The
    /// app trusts no certificate authority and refuses every host certificate
    /// (SECURITY.md): that branch returns `Ok(false)`, never accept blindly
    /// (V20). The `..` skips `hash_alg`, the RSA hash negotiated for the
    /// signature check; it does not matter for the host key decision.
    ///
    /// russh calls this method only at the first key exchange of a
    /// connection. On a rekey it asks `check_server_key_rekey` (since 0.67),
    /// which the app leaves at russh's default: only the key accepted here
    /// passes, another one ends the connection. That needs neither the policy
    /// nor the time budget of `wait_total`; both belong to the connection
    /// attempt, whose deadline has long passed by then. The rekey test in
    /// `russh_transport/connect_tests.rs` holds this.
    async fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let russh::keys::PublicKeyOrCertificate::PublicKey { key, .. } = server_public_key else {
            return Ok(false);
        };
        let key_type = key.algorithm().to_string();
        let key_b64 = key.public_key_base64();
        self.control
            .wait_total(
                self.policy
                    .decide(&self.host, self.port, &key_type, &key_b64),
            )
            .await
            .map_err(|_| russh::Error::Disconnect)
    }
}

pub struct RusshTransport {
    operations: Operations,
}

/// The key exchange algorithms for the negotiation: russh's order, with the
/// Diffie-Hellman groups 15 to 18 before group 14. russh 0.67 no longer
/// offers them by default, because their cost lets clients load a server. A
/// client pays only for its own connections, and without them a host that
/// offers neither an elliptic curve nor the group exchange would get the
/// smaller group 14 or no connection.
fn kex_order() -> Vec<russh::kex::Name> {
    use russh::kex;
    let mut order = russh::Preferred::DEFAULT.kex.to_vec();
    let group14 = order
        .iter()
        .position(|name| *name == kex::DH_G14_SHA256)
        .unwrap_or(order.len());
    order.splice(
        group14..group14,
        [
            kex::DH_G18_SHA512,
            kex::DH_G17_SHA512,
            kex::DH_G16_SHA512,
            kex::DH_G15_SHA512,
        ],
    );
    order
}

/// The host key algorithms for the negotiation: russh's order, with the
/// algorithms of the key types already known (`known_types`, from
/// `HostKeyPolicy::known_key_types`) first, in russh's order among
/// themselves. OpenSSH does the same (`order_hostkeyalgs`). A known RSA key
/// (`ssh-rsa` in `known_hosts`) moves only `rsa-sha2-512` and `rsa-sha2-256`
/// to the front; `ssh-rsa` with SHA-1 stays the last resort for servers that
/// can do nothing else (SECURITY.md).
fn host_key_order(known_types: &[String]) -> Vec<russh::keys::Algorithm> {
    use russh::keys::Algorithm;
    let known = |algorithm: &Algorithm| match algorithm {
        Algorithm::Rsa { hash: None } => false,
        Algorithm::Rsa { .. } => known_types.iter().any(|t| t == "ssh-rsa"),
        other => known_types.contains(&other.to_string()),
    };
    let (front, back): (Vec<_>, Vec<_>) = russh::Preferred::DEFAULT
        .key
        .iter()
        .cloned()
        .partition(|algorithm| known(algorithm));
    front.into_iter().chain(back).collect()
}

impl RusshTransport {
    pub(crate) async fn prepare_pair(
        method: AuthMethod,
        control: &ConnectControl,
    ) -> anyhow::Result<(PreparedAuth, PreparedAuth)> {
        PREPARATION_POOL
            .run(
                control,
                ConnectError::PreparationBusy,
                ConnectError::PreparationFailed,
                move || prepare_auth_pair_owned(method).map_err(anyhow::Error::from),
            )
            .await
    }

    pub(crate) async fn connect_prepared_controlled(
        spec: &HostSpec,
        policy: Arc<dyn HostKeyPolicy>,
        prepared: PreparedAuth,
        control: ConnectControl,
    ) -> anyhow::Result<Self> {
        let resolver_control = control.clone();
        Self::connect_prepared_with(spec, policy, prepared, control, || {
            resolve_and_connect(
                spec,
                &resolver_control,
                &RESOLVER_POOL,
                resolve_hostname,
                TcpStream::connect,
            )
        })
        .await
    }
    /// Compatibility entry point. Production reservations pass owned credentials
    /// and their already-started control to `connect_prepared_controlled` (a
    /// pair) or `connect_controlled` (a repair) instead.
    pub async fn connect(
        spec: &HostSpec,
        policy: Arc<dyn HostKeyPolicy>,
        method: &AuthMethod,
    ) -> anyhow::Result<Self> {
        Self::connect_controlled(spec, policy, method.clone(), ConnectControl::default()).await
    }

    pub async fn connect_controlled(
        spec: &HostSpec,
        policy: Arc<dyn HostKeyPolicy>,
        method: AuthMethod,
        control: ConnectControl,
    ) -> anyhow::Result<Self> {
        let resolver_control = control.clone();
        Self::connect_with(
            spec,
            policy,
            method,
            control,
            &PREPARATION_POOL,
            prepare_auth_owned,
            || {
                resolve_and_connect(
                    spec,
                    &resolver_control,
                    &RESOLVER_POOL,
                    resolve_hostname,
                    TcpStream::connect,
                )
            },
        )
        .await
    }

    // Both preparation and TCP injection retain the actual product ownership,
    // budget, AbortableIo, russh handler and authentication path in hermetic tests.
    async fn connect_with<P, C, CF, E>(
        spec: &HostSpec,
        policy: Arc<dyn HostKeyPolicy>,
        method: AuthMethod,
        control: ConnectControl,
        pool: &BlockingPool,
        prepare: P,
        connect: C,
    ) -> anyhow::Result<Self>
    where
        P: FnOnce(AuthMethod) -> Result<PreparedAuth, AuthError> + Send + 'static,
        C: FnOnce() -> CF,
        CF: Future<Output = Result<TcpStream, E>>,
        E: Into<anyhow::Error>,
    {
        let mut attempt = AttemptGuard(Some(control.clone()));
        let result = async {
            // A late blocking result has no connector and can only be dropped.
            let prepared = pool.prepare(method, &control, prepare).await?;
            Self::connect_prepared_with(spec, policy, prepared, control.clone(), connect).await
        }
        .await;
        attempt.0 = None;
        result
    }

    async fn connect_prepared_with<C, CF, E>(
        spec: &HostSpec,
        policy: Arc<dyn HostKeyPolicy>,
        prepared: PreparedAuth,
        control: ConnectControl,
        connect: C,
    ) -> anyhow::Result<Self>
    where
        C: FnOnce() -> CF,
        CF: Future<Output = Result<TcpStream, E>>,
        E: Into<anyhow::Error>,
    {
        let mut attempt = AttemptGuard(Some(control.clone()));
        let result = async {
            let known_key_types = policy.known_key_types(&spec.hostname, spec.port);
            let mut config = client::Config::default();
            config.keepalive_interval = Some(std::time::Duration::from_secs(15));
            config.inactivity_timeout = None;
            config.preferred = russh::Preferred {
                kex: std::borrow::Cow::Owned(kex_order()),
                key: std::borrow::Cow::Owned(host_key_order(&known_key_types)),
                ..Default::default()
            };
            let config = Arc::new(config);
            let (ended, end_receiver) = watch::channel(false);
            let handler = Handler {
                host: spec.hostname.clone(),
                port: spec.port,
                policy,
                control: control.clone(),
                ended,
            };
            let mut abort = None;
            let mut handle = control
                .wait_network(async {
                    let tcp = connect()
                        .await
                        .map_err(Into::into)
                        .context(AuthError::HostUnreachable)?;
                    // The way to the host is up; whatever fails now was no
                    // block of the local network (`local_network`).
                    control.mark_tcp_connected();
                    // As OpenSSH does for interactive sessions: no Nagle, or
                    // keystrokes and window resizes wait for the ACK of the
                    // previous packet. `client::Config::nodelay` applies only
                    // in `client::connect`, not in `connect_stream`. If setting
                    // it fails, the connection goes on with Nagle.
                    let _ = tcp.set_nodelay(true);
                    let (io, owner) =
                        AbortableIo::from_tcp_stream(tcp).context(AuthError::HostUnreachable)?;
                    abort = Some(owner);
                    client::connect_stream(config, io, handler)
                        .await
                        .context(AuthError::HostUnreachable)
                })
                .await??;
            // One auth budget covers all agent identities, hash negotiation,
            // signer callbacks and password/server responses without resets.
            control
                .wait_auth(authenticate_prepared(&mut handle, &spec.user, prepared))
                .await??;
            control.with_active(|| ())?;
            Ok(Self {
                operations: Operations::new(
                    handle,
                    abort.expect("connected stream owns its abort handle"),
                    end_receiver,
                ),
            })
        }
        .await;
        // Ordinary errors preserve their AuthError/source classification. A
        // dropped pending future instead cancels any waiting policy callback.
        attempt.0 = None;
        result
    }

    #[cfg(test)]
    async fn connect_using<C, CF>(
        spec: &HostSpec,
        policy: Arc<dyn HostKeyPolicy>,
        method: &AuthMethod,
        connect: C,
    ) -> anyhow::Result<Self>
    where
        C: FnOnce() -> CF,
        CF: Future<Output = std::io::Result<TcpStream>>,
    {
        Self::connect_with(
            spec,
            policy,
            method.clone(),
            ConnectControl::default(),
            &PREPARATION_POOL,
            prepare_auth_owned,
            connect,
        )
        .await
    }

    /// Attaches to `session` with a fixed 15 s deadline. Only for tests
    /// (`tests/integration_pty.rs`, `connection/tests.rs`); the app itself
    /// goes, in `open_terminal_with_history` (`commands.rs`), through
    /// `open_attach_pending` (a bound attach) or `open_attach_controlled`.
    /// No `#[cfg(test)]`: integration tests build the library without
    /// `cfg(test)`.
    pub async fn open_attach(
        &self,
        socket: &OwnSocket,
        session: &str,
        cols: u16,
        rows: u16,
    ) -> anyhow::Result<PtyHandle> {
        self.open_attach_controlled(
            socket,
            session,
            cols,
            rows,
            OperationControl::new(std::time::Duration::from_secs(15)),
        )
        .await
    }

    pub async fn open_attach_controlled(
        &self,
        socket: &OwnSocket,
        session: &str,
        cols: u16,
        rows: u16,
        control: OperationControl,
    ) -> anyhow::Result<PtyHandle> {
        self.operations
            .open_attach(attach_command_line(socket, session), cols, rows, control)
            .await
    }

    pub async fn open_attach_pending(
        &self,
        line: String,
        cols: u16,
        rows: u16,
        control: OperationControl,
        wrapper: Option<(&str, crate::platform::ProcessFacts)>,
    ) -> anyhow::Result<PendingPty> {
        self.operations
            .open_attach_pending(line, cols, rows, control, wrapper)
            .await
    }

    #[cfg(test)]
    pub async fn open_attach_pending_controlled(
        &self,
        socket: &OwnSocket,
        session: &str,
        cols: u16,
        rows: u16,
        control: OperationControl,
    ) -> anyhow::Result<PendingPty> {
        self.open_attach_pending(
            attach_command_line(socket, session),
            cols,
            rows,
            control,
            None,
        )
        .await
    }

    pub async fn exec_controlled(
        &self,
        line: &str,
        control: OperationControl,
    ) -> anyhow::Result<ExecResult> {
        self.operations.exec(line.to_owned(), control).await
    }

    /// Starts `line` in an exec channel that stays open and hands its
    /// standard input and output over (`StreamHandle`). `control` covers the
    /// open and the exec request.
    pub async fn open_stream(
        &self,
        line: &str,
        control: OperationControl,
    ) -> anyhow::Result<StreamHandle> {
        self.operations.open_stream(line.to_owned(), control).await
    }

    pub fn is_usable(&self) -> bool {
        self.operations.is_usable()
    }
    pub fn abort(&self) {
        self.operations.abort();
    }
    /// Observes the actual russh handler's end, not a requested abort or PTY end.
    pub async fn closed(&self) {
        self.operations.closed().await;
    }
}
/// Builds the command line for `tmux attach`.
///
/// A function of its own on purpose: inside `open_attach_controlled` and
/// `open_attach_pending_controlled` it can only be reached with a real russh
/// `Handle`, so only checked against a test host. In a run without one, the
/// `=` below would have no guard at all.
///
/// The `=` forces an EXACT match. Without it, tmux resolves a `-t` target by
/// prefix: `attach -t dev` attaches to `dev2` when `dev` does not exist. On
/// attach the damage is even greater than on kill: the user then types into
/// the session of a foreign project while the interface shows the name they
/// chose. See `OwnTmuxClient::kill_session` for the measurement.
///
/// Before that, the same tmux call turns the status line off
/// (`crate::tmux::HIDE_STATUS`).
///
/// `-u` tells the client that the terminal can do UTF-8, as for the queries.
/// The app sends no `LANG`; without a UTF-8 locale in a non-interactive SSH
/// command (slim images, Alpine, BusyBox), tmux would otherwise show every
/// non-ASCII character as `_`, the agents' frames too.
pub fn attach_command_line(socket: &OwnSocket, session: &str) -> String {
    let target = format!("={session}");
    let mut argv = vec!["tmux", "-u"];
    argv.extend_from_slice(&socket.args());
    argv.extend_from_slice(&crate::tmux::HIDE_STATUS);
    argv.extend_from_slice(&["attach", "-t", &target]);
    crate::remote::build(&argv)
}

#[async_trait]
impl Transport for RusshTransport {
    async fn exec_with_deadline(
        &self,
        line: &str,
        timeout: std::time::Duration,
    ) -> anyhow::Result<ExecResult> {
        self.exec_controlled(line, OperationControl::new(timeout))
            .await
    }
    async fn dispose(&self) {
        self.operations.dispose().await;
    }
}
#[cfg(test)]
mod connect_tests;
#[cfg(test)]
mod operation_tests;
#[cfg(test)]
mod rsa_tests;

/// Channel closure alone does not establish whether a remote command ran.
/// russh's Channel::wait returns None when its receiver closes, including
/// connection loss; reporting exit zero then would turn partial results into
/// successful snapshots or successful mutations.
#[derive(Debug, thiserror::Error)]
#[error("SSH command ended without an exit status; its outcome is unknown")]
pub struct ExecMissingExitStatus;

#[derive(Default)]
struct ExecOutput {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    code: Option<u32>,
}

impl ExecOutput {
    /// Returns true only for channel close. EOF can arrive before ExitStatus.
    fn record(&mut self, msg: ChannelMsg) -> bool {
        match msg {
            ChannelMsg::Data { data } => self.stdout.extend_from_slice(&data),
            ChannelMsg::ExtendedData { data, ext: 1 } => self.stderr.extend_from_slice(&data),
            ChannelMsg::ExitStatus { exit_status } => self.code = Some(exit_status),
            // Signal termination has no ExitStatus (RFC 4254). Preserve the
            // existing POSIX 128 + signal convention instead of losing it.
            ChannelMsg::ExitSignal { signal_name, .. } => {
                self.code = Some(signal_exit_code(&signal_name));
            }
            ChannelMsg::Close => return true,
            _ => {}
        }
        false
    }

    fn finish(self) -> anyhow::Result<ExecResult> {
        let code = self.code.ok_or(ExecMissingExitStatus)?;
        Ok(ExecResult {
            utf8_valid: std::str::from_utf8(&self.stdout).is_ok()
                && std::str::from_utf8(&self.stderr).is_ok(),
            stdout: String::from_utf8_lossy(&self.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&self.stderr).into_owned(),
            code,
        })
    }
}

/// Maps an SSH signal (`ChannelMsg::ExitSignal`) to its POSIX number on
/// Linux, the only target platform of the remote hosts (spec 2026-07-25 §1).
/// Used for the `128 + signal number` convention in `ExecOutput::record`: the
/// same one `$?` shows in bash after a death by signal.
///
/// `Sig::name()` and `Sig::from_name()` are private in russh
/// (`lib_inner.rs`), so this maps by itself instead of reusing them.
///
/// `Sig::Custom` covers RFC 4254 signal names that russh has no variant for
/// (real-time signals, for example). There is no reliable number for them;
/// the return value 0 still gives a `code` other than 0 (128 + 0 = 128),
/// which is enough for every caller that only checks for "no success"
/// (`OwnTmuxClient::create_session`, `OwnTmuxClient::run_checked`).
fn posix_signal_number(sig: &Sig) -> u32 {
    match sig {
        Sig::HUP => 1,
        Sig::INT => 2,
        Sig::QUIT => 3,
        Sig::ILL => 4,
        Sig::ABRT => 6,
        Sig::FPE => 8,
        Sig::KILL => 9,
        Sig::USR1 => 10,
        Sig::SEGV => 11,
        Sig::PIPE => 13,
        Sig::ALRM => 14,
        Sig::TERM => 15,
        Sig::Custom(_) => 0,
    }
}

/// The function `ExecOutput::record` actually uses: `128 +
/// posix_signal_number(sig)`. A function of its own instead of the
/// expression inline in the match arm: a test that computes `128 +
/// posix_signal_number(..)` itself, instead of checking the value the exec
/// path really uses, stays green even when the `ExitSignal` arm changes the
/// convention or drops it. With this function the tests below check the same
/// code the exec path runs.
fn signal_exit_code(sig: &Sig) -> u32 {
    128 + posix_signal_number(sig)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closed_exec_without_exit_status_is_not_success() {
        let mut output = ExecOutput::default();
        output.record(ChannelMsg::Data {
            data: b"partial snapshot\n".as_slice().into(),
        });
        assert!(!output.record(ChannelMsg::Eof));
        assert!(output.record(ChannelMsg::Close));
        let error = output.finish().unwrap_err();
        assert!(error.downcast_ref::<ExecMissingExitStatus>().is_some());
    }

    #[test]
    fn receiver_ending_without_a_close_or_exit_status_is_not_success() {
        // Channel::wait can return None after connection loss without Close.
        let error = ExecOutput::default().finish().unwrap_err();
        assert!(error.downcast_ref::<ExecMissingExitStatus>().is_some());
    }

    #[test]
    fn exec_keeps_output_and_the_exit_status_that_arrives_after_eof() {
        for code in [0, 3] {
            let mut output = ExecOutput::default();
            output.record(ChannelMsg::Data {
                data: b"result\n".as_slice().into(),
            });
            output.record(ChannelMsg::ExtendedData {
                data: b"diagnostic\n".as_slice().into(),
                ext: 1,
            });
            assert!(!output.record(ChannelMsg::Eof));
            assert!(!output.record(ChannelMsg::ExitStatus { exit_status: code }));
            assert!(output.record(ChannelMsg::Close));
            let result = output.finish().unwrap();
            assert_eq!(result.code, code);
            assert_eq!(result.stdout, "result\n");
            assert_eq!(result.stderr, "diagnostic\n");
        }
    }

    #[test]
    fn signal_termination_is_a_known_nonzero_exec_result() {
        let mut output = ExecOutput::default();
        output.record(ChannelMsg::ExitSignal {
            signal_name: Sig::TERM,
            core_dumped: false,
            error_message: String::new(),
            lang_tag: String::new(),
        });
        output.record(ChannelMsg::Close);
        assert_eq!(output.finish().unwrap().code, 143);
    }

    /// The second cheap guard against prefix matches, counterpart of
    /// `kill_session_targets_the_name_exactly_and_not_by_prefix`. The live
    /// test for it (`integration_pty.rs`) returns early without
    /// `AIDEVBRIDGE_TEST_HOST`, leaving only a SKIP note, and is then green
    /// without having checked anything; this one always runs.
    #[test]
    fn attach_targets_the_session_exactly_and_not_by_prefix() {
        assert_eq!(
            crate::remote::command::decoded_argv(&attach_command_line(
                &OwnSocket::new("sock").unwrap(),
                "zz_x"
            )),
            vec![
                "tmux", "-u", "-L", "sock", "set", "-g", "status", "off", ";", "attach", "-t",
                "=zz_x"
            ],
            "ohne das `=` haengt sich tmux bei fehlendem `zz_x` an `zz_x2` an"
        );
    }

    /// Checks the most common failure of all: a connection attempt that fails
    /// BEFORE any authentication (wrong hostname, host switched off, dead
    /// network) must carry `AuthError::HostUnreachable` in the error chain.
    /// Otherwise `auth_error_message` (commands.rs) falls back to
    /// `e.to_string()`, and the user reads a raw, possibly localized system
    /// error in an interface that is English throughout.
    ///
    /// Hermetic: `127.0.0.1:1` is unused on every machine and answers at once
    /// with RST (connection refused): no network, no test host, no
    /// environment variable. The timeout is only a safety net in case a local
    /// firewall silently drops the packet instead of refusing it.
    ///
    /// ALSO checks that `anyhow` really downcasts to the CONTEXT value (not
    /// only to the cause): the whole mapping depends on it, and it is a
    /// property of `anyhow`, not of this code.
    #[tokio::test]
    async fn a_failed_tcp_connect_carries_host_unreachable_in_the_error_chain() {
        struct AcceptAll;
        #[async_trait]
        impl HostKeyPolicy for AcceptAll {
            async fn decide(&self, _h: &str, _p: u16, _t: &str, _b: &str) -> bool {
                true
            }
        }

        let spec = HostSpec {
            hostname: "127.0.0.1".to_string(),
            port: 1,
            user: "irrelevant".to_string(),
        };
        let method = AuthMethod::Password(zeroize::Zeroizing::new("irrelevant".to_string()));

        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            RusshTransport::connect(&spec, Arc::new(AcceptAll), &method),
        )
        .await
        .expect("Verbindungsversuch auf 127.0.0.1:1 haette sofort abgelehnt werden muessen");

        let err = match outcome {
            Ok(_) => panic!("auf 127.0.0.1:1 darf nichts lauschen"),
            Err(e) => e,
        };
        let auth = err
            .downcast_ref::<AuthError>()
            .unwrap_or_else(|| panic!("kein AuthError in der Fehlerkette: {err:#}"));
        assert!(
            matches!(auth, AuthError::HostUnreachable),
            "erwartet HostUnreachable, war {auth:?}"
        );
        // The actual promise to the user: the English message, not the raw
        // error.
        assert_eq!(
            auth.user_message(),
            "Host not reachable. Check hostname, port and network."
        );
    }

    /// Pins the mapping table itself, without I/O and independent of the live
    /// test. Covers level 1 of spec 2026-07-25 §13 (unit, without I/O), while
    /// `exec_reports_a_nonzero_code_when_the_remote_process_dies_by_signal`
    /// (tests/integration_transport.rs) shows the end-to-end path against a
    /// real host.
    #[test]
    fn posix_signal_number_matches_linux_signal_numbers() {
        assert_eq!(posix_signal_number(&Sig::HUP), 1);
        assert_eq!(posix_signal_number(&Sig::INT), 2);
        assert_eq!(posix_signal_number(&Sig::QUIT), 3);
        assert_eq!(posix_signal_number(&Sig::KILL), 9);
        assert_eq!(posix_signal_number(&Sig::SEGV), 11);
        assert_eq!(posix_signal_number(&Sig::TERM), 15);
    }

    /// Checks `signal_exit_code`, the same function the `ExitSignal` arm of
    /// `ExecOutput::record` calls, not a copy of the `128 +` arithmetic built
    /// in the test (see the doc comment on `signal_exit_code`). A death by
    /// SIGTERM must give exactly 143, the same number
    /// `exec_reports_a_nonzero_code_when_the_remote_process_dies_by_signal`
    /// shows against a real host.
    #[test]
    fn signal_exit_code_matches_bash_convention_for_a_known_signal() {
        assert_eq!(signal_exit_code(&Sig::TERM), 143);
        assert_eq!(signal_exit_code(&Sig::KILL), 137);
    }

    /// A signal russh has no variant for must still not fake success (0).
    /// Calls `signal_exit_code`, not `posix_signal_number` plus a `128 +`
    /// repeated in the test; otherwise this assertion would stay green even
    /// if the match arm in `ExecOutput::record` lost the `128 +` offset.
    #[test]
    fn signal_exit_code_falls_back_to_a_nonzero_value_for_unknown_custom_signals() {
        assert_eq!(
            signal_exit_code(&Sig::Custom("RTMIN+1".to_string())),
            128,
            "auch ohne bekannte Signalnummer darf der Exit-Code nicht 0 (Erfolg) sein"
        );
    }

    fn names(order: Vec<russh::keys::Algorithm>) -> Vec<String> {
        order.iter().map(ToString::to_string).collect()
    }

    #[test]
    fn host_key_order_puts_known_types_first_and_keeps_sha1_last() {
        let default = [
            "ssh-ed25519",
            "ecdsa-sha2-nistp256",
            "ecdsa-sha2-nistp384",
            "ecdsa-sha2-nistp521",
            "rsa-sha2-512",
            "rsa-sha2-256",
            "ssh-rsa",
        ];
        assert_eq!(names(host_key_order(&[])), default);
        // Unknown names change nothing.
        assert_eq!(names(host_key_order(&["ssh-dss".into()])), default);
        assert_eq!(
            names(host_key_order(&["ecdsa-sha2-nistp256".into()])),
            [
                "ecdsa-sha2-nistp256",
                "ssh-ed25519",
                "ecdsa-sha2-nistp384",
                "ecdsa-sha2-nistp521",
                "rsa-sha2-512",
                "rsa-sha2-256",
                "ssh-rsa",
            ]
        );
        // A known RSA key moves the SHA-2 signatures only; SHA-1 stays the
        // last resort behind ed25519 (SECURITY.md).
        assert_eq!(
            names(host_key_order(&["ssh-rsa".into()])),
            [
                "rsa-sha2-512",
                "rsa-sha2-256",
                "ssh-ed25519",
                "ecdsa-sha2-nistp256",
                "ecdsa-sha2-nistp384",
                "ecdsa-sha2-nistp521",
                "ssh-rsa",
            ]
        );
        // Several known types keep russh's order among themselves.
        assert_eq!(
            names(host_key_order(&["ssh-rsa".into(), "ssh-ed25519".into()]))[..3],
            ["ssh-ed25519", "rsa-sha2-512", "rsa-sha2-256"]
        );
    }

    /// russh builds an algorithm only if its feature is on, and the
    /// app turns the defaults off (`src-tauri/Cargo.toml`). A feature missing
    /// from the list would drop the algorithm without a compile error, and a
    /// host that offers only it could not connect. The lists are those of
    /// russh 0.65.4 with the app's features; `kex_order` puts back what
    /// russh's own default has dropped since. The host key
    /// list is pinned by `host_key_order_puts_known_types_first_and_keeps_sha1_last`.
    #[test]
    fn the_app_offers_the_algorithms_it_negotiated_before() {
        fn strings<T: AsRef<str>>(names: &[T]) -> Vec<&str> {
            names.iter().map(AsRef::as_ref).collect()
        }
        let preferred = russh::Preferred::DEFAULT;
        assert_eq!(
            strings(&kex_order()),
            [
                "mlkem768x25519-sha256",
                "curve25519-sha256",
                "curve25519-sha256@libssh.org",
                "diffie-hellman-group-exchange-sha256",
                "diffie-hellman-group18-sha512",
                "diffie-hellman-group17-sha512",
                "diffie-hellman-group16-sha512",
                "diffie-hellman-group15-sha512",
                "diffie-hellman-group14-sha256",
                "ext-info-c",
                "ext-info-s",
                "kex-strict-c-v00@openssh.com",
                "kex-strict-s-v00@openssh.com",
            ]
        );
        assert_eq!(
            strings(&preferred.cipher),
            [
                "chacha20-poly1305@openssh.com",
                "aes256-gcm@openssh.com",
                "aes256-ctr",
                "aes192-ctr",
                "aes128-ctr",
            ]
        );
        assert_eq!(
            strings(&preferred.mac),
            [
                "hmac-sha2-512-etm@openssh.com",
                "hmac-sha2-256-etm@openssh.com",
                "hmac-sha2-512",
                "hmac-sha2-256",
            ]
        );
        assert_eq!(
            strings(&preferred.compression),
            ["none", "zlib", "zlib@openssh.com"]
        );
    }
}
