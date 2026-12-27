//! Hermetic pair/repair tests use real SSH handshakes and channels on loopback.
//! No remote shell, user key, known_hosts file or tmux process is touched.
use super::*;
use crate::transport::ConnectError;
use russh::keys::PublicKeyBase64;
use russh::server::Session;
use russh::{Channel, ChannelId};
use std::sync::atomic::AtomicUsize;
use tokio::net::TcpListener;
use tokio::time::timeout;

const END: Duration = Duration::from_secs(8);
/// Retries after `PreparationBusy`: 40 attempts 50 ms apart, about 2 s of
/// pauses on top of the pool's own admission wait.
const PREPARATION_ATTEMPTS: u32 = 40;
const PREPARATION_RETRY: Duration = Duration::from_millis(50);

#[derive(Default)]
struct Events {
    controls: Mutex<Vec<ControlStateEvent>>,
    terminals: Mutex<Vec<TerminalTransportLostEvent>>,
}

impl ConnectionEvents for Events {
    fn control_state(&self, event: ControlStateEvent) {
        self.controls.lock().unwrap().push(event);
    }
    fn terminal_transport_lost(&self, event: TerminalTransportLostEvent) {
        self.terminals.lock().unwrap().push(event);
    }
}

struct Consent {
    key: String,
    calls: AtomicUsize,
}

#[async_trait]
impl HostKeyPolicy for Consent {
    async fn decide(&self, host: &str, _: u16, _: &str, key: &str) -> bool {
        self.calls.fetch_add(1, Ordering::SeqCst);
        host == "127.0.0.1" && key == self.key
    }
}

#[derive(Default)]
struct Seen {
    auth: Mutex<Vec<usize>>,
    commands: Mutex<Vec<(usize, String)>>,
    ptys: Mutex<Vec<usize>>,
    ended: AtomicUsize,
    hold_terminal_opens: AtomicBool,
    pending_opens: Mutex<Vec<russh::server::ChannelOpenHandle>>,
    /// Like `hold_terminal_opens`, for the control connection (leg 0).
    hold_control_opens: AtomicBool,
    pending_control_opens: Mutex<Vec<russh::server::ChannelOpenHandle>>,
    /// How many of the next channel opens of the control connection the
    /// server refuses.
    reject_control_opens: AtomicUsize,
    replies: Mutex<std::collections::VecDeque<(Option<u32>, String, String)>>,
    hold_control_replies: AtomicBool,
    closes: Mutex<Vec<usize>>,
    /// Channel opens per leg, in order of arrival, held ones too.
    opens: Mutex<Vec<usize>>,
    /// While set, the terminal connection (leg 1) holds every Close until
    /// `closes_released` wakes it.
    hold_terminal_closes: AtomicBool,
    closes_released: tokio::sync::Notify,
    /// While set, the boot line of `winhost::worker` on the control
    /// connection starts a scripted host shell instead of taking a reply:
    /// it answers the script with `READY` and each request with the
    /// program's (exit code, standard output) from this map. A key is a
    /// program, a program and a word its arguments contain ("psmux -V"), or
    /// one of the shell's own operations ("op:folders"); the longest one that
    /// fits counts. A program not in the map is missing on the host, and one
    /// with the exit code `NO_ANSWER` is never answered. The key `REFUSES`
    /// makes the shell end at its script, with that text on standard error.
    worker_programs: Mutex<Option<std::collections::HashMap<String, (i64, String)>>>,
    /// What the scripted host shell was asked to start, as (program, its
    /// quoted arguments), in order.
    worker_requests: Mutex<Vec<(String, String)>>,
}

/// For `Fixture::script_worker`: the host shell says nothing to this request.
pub(crate) const NO_ANSWER: i64 = i64::MIN;

/// The host shell started the program, then terminated it at its deadline.
pub(crate) const PROGRAM_TIMEOUT: i64 = i64::MIN + 1;

/// The host shell started the program but failed to collect its result.
pub(crate) const PROGRAM_OUTPUT_FAILED: i64 = i64::MIN + 2;

/// For `Fixture::script_worker`: the host refuses the shell's script.
pub(crate) const REFUSES: &str = "refuses";

struct PeerHandler {
    leg: usize,
    seen: Arc<Seen>,
    reject: bool,
    incomplete: bool,
    /// The channel of the scripted host shell (`Seen::worker_programs`),
    /// the part of a line it has not read yet, and whether it has read its
    /// script.
    worker: Option<(ChannelId, Vec<u8>, bool)>,
}

impl PeerHandler {
    /// One line written to the scripted host shell: the script first, up to
    /// the empty line that runs it, then a request as `Worker::call` writes it.
    fn worker_line(&mut self, line: &[u8], session: &mut Session) -> Result<(), russh::Error> {
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine;
        let Some((channel, _, ready)) = self.worker.as_mut() else {
            return Ok(());
        };
        let channel = *channel;
        if !*ready {
            let refusal = self
                .seen
                .worker_programs
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|programs| programs.get(REFUSES).cloned());
            if let (true, Some((_, reason))) = (line.is_empty(), refusal) {
                self.worker = None;
                session.extended_data(channel, 1, reason.into_bytes())?;
                session.exit_status_request(channel, 1)?;
                session.eof(channel)?;
                session.close(channel)?;
            } else if line.is_empty() {
                *ready = true;
                session.data(channel, b"READY\n".to_vec())?;
            }
            return Ok(());
        }
        // Ends a shell whose script did not run; this one has.
        if line
            == crate::winhost::worker::END_UNLESS_READY
                .trim_end()
                .as_bytes()
        {
            return Ok(());
        }
        let value = line
            .strip_prefix(b"Invoke-Request '")
            .and_then(|rest| rest.strip_suffix(b"'"))
            .expect("a request line");
        let request: serde_json::Value =
            serde_json::from_slice(&STANDARD.decode(value).unwrap()).unwrap();
        let file = match request["op"].as_str() {
            Some(op) => format!("op:{op}"),
            None => request["file"].as_str().unwrap_or("").to_owned(),
        };
        let args = request["args"].as_str().unwrap_or("").to_owned();
        self.seen
            .worker_requests
            .lock()
            .unwrap()
            .push((file.clone(), args.clone()));
        let program = self
            .seen
            .worker_programs
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|programs| {
                let fits = |key: &str| match key.split_once(' ') {
                    Some((program, word)) => program == file && args.contains(word),
                    None => key == file,
                };
                let found = programs.iter().filter(|(key, _)| fits(key));
                found
                    .max_by_key(|(key, _)| key.len())
                    .map(|(_, v)| v.clone())
            });
        let answer = match program {
            Some((NO_ANSWER, _)) => return Ok(()),
            Some((PROGRAM_TIMEOUT, _)) => serde_json::json!({
                "id": request["id"], "code": 0, "out": "", "err": "", "fault": "deadline",
            }),
            Some((PROGRAM_OUTPUT_FAILED, _)) => serde_json::json!({
                "id": request["id"], "code": 0, "out": "", "err": "", "fault": "output",
            }),
            Some((code, out)) => serde_json::json!({
                "id": request["id"], "code": code, "out": STANDARD.encode(out),
                "err": "", "fault": null,
            }),
            None => serde_json::json!({
                "id": request["id"], "code": -1, "out": "", "err": "", "fault": "missing",
            }),
        };
        session.data(
            channel,
            format!("{}\n", STANDARD.encode(answer.to_string())).into_bytes(),
        )?;
        Ok(())
    }
}

impl Drop for PeerHandler {
    fn drop(&mut self) {
        self.seen.ended.fetch_add(1, Ordering::SeqCst);
    }
}

impl russh::server::Handler for PeerHandler {
    type Error = russh::Error;

    async fn auth_password(
        &mut self,
        _: &str,
        password: &str,
    ) -> Result<russh::server::Auth, Self::Error> {
        assert_eq!(password, "only-this-hermetic-fixture");
        self.seen.auth.lock().unwrap().push(self.leg);
        Ok(if self.reject {
            russh::server::Auth::Reject {
                proceed_with_methods: None,
                partial_success: false,
            }
        } else {
            russh::server::Auth::Accept
        })
    }

    async fn channel_open_session(
        &mut self,
        _: Channel<russh::server::Msg>,
        reply: russh::server::ChannelOpenHandle,
        _: &mut Session,
    ) -> Result<(), Self::Error> {
        self.seen.opens.lock().unwrap().push(self.leg);
        if self.leg == 1 && self.seen.hold_terminal_opens.load(Ordering::SeqCst) {
            self.seen.pending_opens.lock().unwrap().push(reply);
        } else if self.leg == 0 && self.seen.hold_control_opens.load(Ordering::SeqCst) {
            self.seen.pending_control_opens.lock().unwrap().push(reply);
        } else if self.leg == 0
            && self
                .seen
                .reject_control_opens
                .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |left| {
                    left.checked_sub(1)
                })
                .is_ok()
        {
            reply
                .reject(russh::ChannelOpenFailure::ResourceShortage)
                .await;
        } else {
            reply.accept().await;
        }
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _: &str,
        _: u32,
        _: u32,
        _: u32,
        _: u32,
        _: &[(russh::Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.seen.ptys.lock().unwrap().push(self.leg);
        session.channel_success(channel)?;
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        command: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.seen
            .commands
            .lock()
            .unwrap()
            .push((self.leg, String::from_utf8_lossy(command).into_owned()));
        session.channel_success(channel)?;
        // A hanging command: accepted but never answered. It uses up no
        // script entry. The same for every control command while
        // `hold_control_replies` holds (built lines are never `hang`).
        if command == b"hang"
            || (self.leg == 0 && self.seen.hold_control_replies.load(Ordering::SeqCst))
        {
            return Ok(());
        }
        if self.leg == 0
            && self.seen.worker_programs.lock().unwrap().is_some()
            && command == crate::winhost::worker::boot_line().as_bytes()
        {
            self.worker = Some((channel, Vec::new(), false));
            return Ok(());
        }
        let scripted = if self.leg == 0 {
            self.seen.replies.lock().unwrap().pop_front()
        } else {
            None
        };
        if let Some((code, stdout, stderr)) = scripted {
            if !stdout.is_empty() {
                session.data(channel, stdout.into_bytes())?;
            }
            if !stderr.is_empty() {
                session.extended_data(channel, 1, stderr.into_bytes())?;
            }
            if let Some(code) = code {
                session.exit_status_request(channel, code)?;
            }
            session.eof(channel)?;
            session.close(channel)?;
            return Ok(());
        }
        session.data(channel, b"fixture-result\n".to_vec())?;
        if self.leg != 1 {
            if !self.incomplete {
                session.exit_status_request(channel, 0)?;
            }
            session.eof(channel)?;
            session.close(channel)?;
        }
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        bytes: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if let Some((worker, pending, _)) = self.worker.as_mut() {
            if *worker == channel {
                pending.extend_from_slice(bytes);
                let mut lines = Vec::new();
                while let Some(end) = pending.iter().position(|&b| b == b'\n') {
                    lines.push(pending[..end].to_vec());
                    pending.drain(..=end);
                }
                for line in lines {
                    self.worker_line(&line, session)?;
                }
                return Ok(());
            }
        }
        session.data(channel, bytes.to_vec())?;
        Ok(())
    }

    /// Bookkeeping: russh has answered the Close before this call, but sends
    /// the answer only when it returns. While `hold_terminal_closes` holds,
    /// the terminal connection (leg 1) stops here: a real, missing Close from
    /// the peer, like `Scenario::StallClose` in `operation_tests.rs`.
    async fn channel_close(&mut self, _: ChannelId, _: &mut Session) -> Result<(), Self::Error> {
        self.seen.closes.lock().unwrap().push(self.leg);
        if self.leg == 1 && self.seen.hold_terminal_closes.load(Ordering::SeqCst) {
            self.seen.closes_released.notified().await;
        }
        Ok(())
    }
}

pub(crate) struct Fixture {
    spec: HostSpec,
    consent: Arc<Consent>,
    events: Arc<Events>,
    seen: Arc<Seen>,
    server: Option<tokio::task::JoinHandle<()>>,
}

impl Fixture {
    pub(crate) async fn start(
        legs: usize,
        changed_second: bool,
        reject_second: bool,
        incomplete: bool,
    ) -> Self {
        let key = russh::keys::load_secret_key(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("tests/fixtures/rsa-signing/rsa2048-pkcs1.pem"),
            None,
        )
        .unwrap();
        let key2 = if changed_second {
            russh::keys::load_secret_key(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("tests/fixtures/rsa-signing/rsa3072-openssh.key"),
                None,
            )
            .unwrap()
        } else {
            key.clone()
        };
        let consent = Arc::new(Consent {
            key: key.public_key().public_key_base64(),
            calls: AtomicUsize::new(0),
        });
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let spec = HostSpec {
            hostname: "127.0.0.1".into(),
            port: listener.local_addr().unwrap().port(),
            user: "fixture-user".into(),
        };
        let seen = Arc::new(Seen::default());
        let peer_seen = seen.clone();
        let server = tokio::spawn(async move {
            let mut peers = tokio::task::JoinSet::new();
            for leg in 0..legs {
                let (stream, _) = timeout(END, listener.accept())
                    .await
                    .expect("fixture accept deadline")
                    .unwrap();
                let mut config = russh::server::Config::default();
                config.keys = vec![if leg == 1 { key2.clone() } else { key.clone() }];
                config.auth_rejection_time = Duration::ZERO;
                config.auth_rejection_time_initial = Some(Duration::ZERO);
                config.inactivity_timeout = None;
                config.nodelay = true;
                let config = Arc::new(config);
                let handler = PeerHandler {
                    leg,
                    seen: peer_seen.clone(),
                    reject: leg == 1 && reject_second,
                    incomplete,
                    worker: None,
                };
                peers.spawn(async move {
                    if let Ok(running) = russh::server::run_stream(config, stream, handler).await {
                        let _ = running.await;
                    }
                });
            }
            while let Some(ended) = peers.join_next().await {
                ended.unwrap();
            }
        });
        Self {
            spec,
            consent,
            events: Arc::new(Events::default()),
            seen,
            server: Some(server),
        }
    }

    /// The key preparation pool is process-wide (8 places), and parallel
    /// tests share it. Only `PreparationBusy` is retried: the error comes
    /// before any TCP connection and uses up none of the connections the
    /// fixture accepts (`legs` in `Fixture::start`). Every other error is
    /// returned unchanged.
    pub(crate) async fn connect(&self) -> anyhow::Result<Arc<HostConnection>> {
        let mut attempt = 1;
        loop {
            let result = timeout(
                END,
                HostConnection::connect(
                    "hermetic-h0".into(),
                    self.spec.clone(),
                    password(),
                    self.consent.clone(),
                    ConnectControl::default(),
                    self.events.clone(),
                ),
            )
            .await
            .expect("pair deadline");
            let busy = result
                .as_ref()
                .err()
                .and_then(|error| error.downcast_ref::<ConnectError>())
                == Some(&ConnectError::PreparationBusy);
            if !busy || attempt == PREPARATION_ATTEMPTS {
                return result;
            }
            attempt += 1;
            tokio::time::sleep(PREPARATION_RETRY).await;
        }
    }

    pub(crate) async fn finish(mut self, expected: usize) {
        timeout(END, self.server.as_mut().unwrap())
            .await
            .expect("all actual SSH peers must end")
            .unwrap();
        self.server.take();
        assert_eq!(self.seen.ended.load(Ordering::SeqCst), expected);
    }

    pub(crate) fn hold_terminal_opens(&self) {
        self.seen.hold_terminal_opens.store(true, Ordering::SeqCst);
    }

    pub(crate) async fn wait_pending_opens(&self, count: usize) {
        timeout(END, async {
            while self.seen.pending_opens.lock().unwrap().len() < count {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("actual pending SSH open");
    }

    pub(crate) async fn release_terminal_opens(&self) {
        self.seen.hold_terminal_opens.store(false, Ordering::SeqCst);
        let pending = std::mem::take(&mut *self.seen.pending_opens.lock().unwrap());
        for reply in pending {
            reply.accept().await;
        }
    }

    /// From now on the control connection (leg 0) holds every channel open
    /// until `release_control_opens`.
    pub(crate) fn hold_control_opens(&self) {
        self.seen.hold_control_opens.store(true, Ordering::SeqCst);
    }

    pub(crate) async fn wait_pending_control_opens(&self, count: usize) {
        timeout(END, async {
            while self.seen.pending_control_opens.lock().unwrap().len() < count {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("actual pending control open");
    }

    /// The next `count` channel opens of the control connection fail with
    /// `ResourceShortage`; the ones after them succeed again.
    pub(crate) fn reject_control_opens(&self, count: usize) {
        self.seen
            .reject_control_opens
            .store(count, Ordering::SeqCst);
    }

    pub(crate) async fn release_control_opens(&self) {
        self.seen.hold_control_opens.store(false, Ordering::SeqCst);
        let pending = std::mem::take(&mut *self.seen.pending_control_opens.lock().unwrap());
        for reply in pending {
            reply.accept().await;
        }
    }

    pub(crate) fn pty_requests(&self) -> usize {
        self.seen.ptys.lock().unwrap().len()
    }

    pub(crate) fn script_control(&self, replies: Vec<(Option<u32>, &str, &str)>) {
        *self.seen.replies.lock().unwrap() = replies
            .into_iter()
            .map(|(code, stdout, stderr)| (code, stdout.into(), stderr.into()))
            .collect();
    }

    /// The control connection's boot line of `winhost::worker` starts a
    /// scripted host shell that answers each program from `programs`
    /// (`Seen::worker_programs`).
    pub(crate) fn script_worker(&self, programs: &[(&str, i64, &str)]) {
        *self.seen.worker_programs.lock().unwrap() = Some(
            programs
                .iter()
                .map(|(program, code, out)| ((*program).to_owned(), (*code, (*out).to_owned())))
                .collect(),
        );
    }

    /// What the scripted host shell was asked to do: (program, its quoted
    /// arguments) or (operation, ""), in order.
    pub(crate) fn worker_requests(&self) -> Vec<(String, String)> {
        self.seen.worker_requests.lock().unwrap().clone()
    }

    pub(crate) fn command_count(&self) -> usize {
        self.seen.commands.lock().unwrap().len()
    }

    /// All exec requests of both legs as (leg, line), in order of arrival.
    pub(crate) fn commands(&self) -> Vec<(usize, String)> {
        self.seen.commands.lock().unwrap().clone()
    }

    /// Command lines on the control connection (leg 0), in order of arrival.
    pub(crate) fn control_commands(&self) -> Vec<String> {
        self.seen
            .commands
            .lock()
            .unwrap()
            .iter()
            .filter(|(leg, _)| *leg == 0)
            .map(|(_, command)| command.clone())
            .collect()
    }

    /// Every further control command is accepted but never answered.
    pub(crate) fn hold_control_replies(&self) {
        self.seen.hold_control_replies.store(true, Ordering::SeqCst);
    }

    /// How many channels the peer has closed on `leg`.
    pub(crate) fn channel_closes(&self, leg: usize) -> usize {
        self.seen
            .closes
            .lock()
            .unwrap()
            .iter()
            .filter(|closed| **closed == leg)
            .count()
    }

    /// How many channels the client has asked to open on `leg`, held and
    /// closed ones too.
    pub(crate) fn channel_opens(&self, leg: usize) -> usize {
        self.seen
            .opens
            .lock()
            .unwrap()
            .iter()
            .filter(|opened| **opened == leg)
            .count()
    }

    /// From now on the terminal connection (leg 1) holds the next Close;
    /// until `release_terminal_closes` its peer then handles nothing at all
    /// (like `Scenario::StallClose`): no data, no open, no further Close.
    /// Hold at most once per test.
    pub(crate) fn hold_terminal_closes(&self) {
        self.seen.hold_terminal_closes.store(true, Ordering::SeqCst);
    }

    /// Lets the held Close go on; the following ones are answered at once
    /// again. Without a held Close the wake-up stays stored, and the next
    /// held Close would go straight through.
    pub(crate) fn release_terminal_closes(&self) {
        self.seen
            .hold_terminal_closes
            .store(false, Ordering::SeqCst);
        self.seen.closes_released.notify_one();
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if let Some(server) = &self.server {
            server.abort();
        }
    }
}

fn password() -> AuthMethod {
    AuthMethod::Password(zeroize::Zeroizing::new("only-this-hermetic-fixture".into()))
}

async fn wait_health(host: &HostConnection, expected: ControlHealth) {
    timeout(END, async {
        loop {
            if host.state.lock().unwrap().health == expected {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("control state transition");
}

// Both read outside the assertion: a failure while the lock is held poisons
// it, and then `HostConnection::drop` aborts the test run.
fn health(host: &HostConnection) -> ControlHealth {
    host.state.lock().unwrap().health
}

pub(crate) fn control_events(fixture: &Fixture) -> Vec<ControlStateEvent> {
    fixture.events.controls.lock().unwrap().clone()
}

#[tokio::test]
async fn pair_prompts_once_routes_commands_and_terminal_separately_and_disposes_without_loss_event()
{
    let fixture = Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    host.start_monitor();
    assert_eq!(fixture.consent.calls.load(Ordering::SeqCst), 1);
    let command = host.command(Instant::now() + COMMAND_TIMEOUT);
    assert_eq!(
        command.exec("fixture-control").await.unwrap().stdout,
        "fixture-result\n"
    );
    let mut pty = host
        .terminal()
        .open_attach(
            &crate::tmux::OwnSocket::new("fixture_socket").unwrap(),
            "fixture_session",
            80,
            24,
        )
        .await
        .unwrap();
    assert_eq!(
        timeout(END, pty.data.recv()).await.unwrap().unwrap(),
        b"fixture-result\n"
    );
    assert_eq!(*fixture.seen.auth.lock().unwrap(), [0, 1]);
    assert_eq!(*fixture.seen.ptys.lock().unwrap(), [1]);
    assert_eq!(
        fixture.seen.commands.lock().unwrap()[0],
        (0, "fixture-control".into())
    );
    assert_eq!(fixture.seen.commands.lock().unwrap()[1].0, 1);
    host.dispose().await;
    assert!(fixture.events.terminals.lock().unwrap().is_empty());
    assert!(fixture.events.controls.lock().unwrap().is_empty());
    let weak = Arc::downgrade(&host);
    drop(host);
    assert!(
        weak.upgrade().is_none(),
        "monitor/command must not retain host"
    );
    drop(pty);
    fixture.finish(2).await;
}

#[tokio::test]
async fn shared_command_transport_drop_does_not_cancel_the_parent_operation() {
    let fixture = Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    let control = crate::transport::operation_control::OperationControl::new(COMMAND_TIMEOUT);
    {
        let shared = host.command_sharing(control.clone());
        assert_eq!(
            shared.exec("fixture-control").await.unwrap().stdout,
            "fixture-result\n"
        );
        drop(shared);
    }
    assert!(
        !control.is_cancelled(),
        "bound attach reuses this operation after command_sharing returns"
    );
    assert!(control.with_active(|| ()).is_ok());
    let owned = host.command(Instant::now() + COMMAND_TIMEOUT);
    let owned_control = owned.operation().clone();
    drop(owned);
    assert!(owned_control.is_cancelled());
    host.dispose().await;
    fixture.finish(2).await;
}

#[tokio::test]
async fn a_changed_second_key_never_prompts_again_and_aborts_both_legs() {
    let fixture = Fixture::start(2, true, false, false).await;
    let error = fixture.connect().await.err().unwrap();
    assert!(error.is::<PairIdentityRejected>(), "{error:#}");
    // UX spec §10: the text the user reads (the error code
    // `host_key_rejected` comes from the type in `commands.rs`, not from the
    // text).
    assert_eq!(
        error.to_string(),
        "This server answered with a different host key than the open connection. \
         For safety, the second connection was refused."
    );
    assert_eq!(fixture.consent.calls.load(Ordering::SeqCst), 1);
    assert_eq!(*fixture.seen.auth.lock().unwrap(), [0]);
    fixture.finish(2).await;
}

#[tokio::test]
async fn second_auth_failure_releases_the_authenticated_first_leg() {
    let fixture = Fixture::start(2, false, true, false).await;
    let error = fixture.connect().await.err().unwrap();
    assert!(
        matches!(
            error.downcast_ref::<crate::ssh::AuthError>(),
            Some(crate::ssh::AuthError::PasswordWrong | crate::ssh::AuthError::MethodNotOffered(_))
        ),
        "{error:#}"
    );
    assert_eq!(fixture.consent.calls.load(Ordering::SeqCst), 1);
    assert_eq!(*fixture.seen.auth.lock().unwrap(), [0, 1]);
    fixture.finish(2).await;
}

#[tokio::test]
async fn explicit_control_repair_keeps_terminal_and_rejects_stale_command_and_cancel_generation() {
    let fixture = Fixture::start(3, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    host.start_monitor();
    let terminal = host.terminal().clone();
    let old_command = host.command(Instant::now() + COMMAND_TIMEOUT);
    old_command.transport.as_ref().unwrap().abort();
    wait_health(&host, ControlHealth::Degraded).await;
    let generation = host.begin_repair().unwrap();
    assert_eq!(generation, 1);
    let mut attempt = host.take_repair(generation).unwrap();
    assert!(host.take_repair(generation).is_err());
    attempt.connect(password(), String::new()).await.unwrap();
    host.cancel_repair(0);
    drop(attempt);
    assert_eq!(host.state.lock().unwrap().health, ControlHealth::Ready);
    assert!(Arc::ptr_eq(host.terminal(), &terminal));
    assert!(old_command.exec("stale-command").await.is_err());
    assert_eq!(host.state.lock().unwrap().health, ControlHealth::Ready);
    let current = host.command(Instant::now() + COMMAND_TIMEOUT);
    assert_eq!(current.generation, 1);
    assert_eq!(current.exec("new-control").await.unwrap().code, 0);
    assert_eq!(fixture.seen.commands.lock().unwrap().last().unwrap().0, 2);
    assert!(fixture.events.terminals.lock().unwrap().is_empty());
    assert_eq!(fixture.consent.calls.load(Ordering::SeqCst), 1);
    host.dispose().await;
    fixture.finish(3).await;
}

#[tokio::test]
async fn actual_terminal_end_emits_once_and_control_failure_alone_does_not() {
    let fixture = Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    host.start_monitor();
    host.state.lock().unwrap().control.as_ref().unwrap().abort();
    wait_health(&host, ControlHealth::Degraded).await;
    assert!(fixture.events.terminals.lock().unwrap().is_empty());
    host.terminal().abort();
    timeout(END, async {
        while fixture.events.terminals.lock().unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    host.terminal_ended();
    assert_eq!(fixture.events.terminals.lock().unwrap().len(), 1);
    host.dispose().await;
    fixture.finish(2).await;
}

/// A slow read is no lost connection: the deadline ran out, the transport is
/// usable, so the state stays Ready and no event goes out.
#[tokio::test]
async fn hung_exec_with_short_deadline_leaves_ready_and_emits_nothing() {
    let fixture = Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    host.start_monitor();
    let command = host.command(Instant::now() + Duration::from_millis(200));
    let error = command.exec("hang").await.unwrap_err();
    let error = error.downcast_ref::<ExecError>().unwrap();
    // Read, not Open: on a loaded machine a slow channel open would show up
    // as Open and fail this check.
    assert_eq!(
        (error.phase, error.reason),
        (ExecPhase::Read, ExecReason::Timeout)
    );
    // The close of the hanging channel goes on after the answer.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(health(&host), ControlHealth::Ready);
    let events = control_events(&fixture);
    assert!(events.is_empty(), "{events:?}");
    assert!(command.transport.as_ref().unwrap().is_usable());
    let next = host.command(Instant::now() + COMMAND_TIMEOUT);
    assert_eq!(next.exec("fixture-control").await.unwrap().code, 0);
    let events = control_events(&fixture);
    assert!(events.is_empty(), "{events:?}");
    host.dispose().await;
    fixture.finish(2).await;
}

#[tokio::test]
async fn expired_deadline_at_admission_emits_nothing() {
    let fixture = Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    host.start_monitor();
    let command = host.command(Instant::now());
    let error = command.exec("never-submitted").await.unwrap_err();
    let error = error.downcast_ref::<ExecError>().unwrap();
    assert_eq!(
        (error.phase, error.reason, error.submission),
        (
            ExecPhase::Admission,
            ExecReason::Timeout,
            Submission::NotSubmitted
        )
    );
    assert_eq!(fixture.command_count(), 0);
    assert_eq!(health(&host), ControlHealth::Ready);
    let events = control_events(&fixture);
    assert!(events.is_empty(), "{events:?}");
    host.dispose().await;
    fixture.finish(2).await;
}

/// Without a monitor: here the change to Degraded comes only from the result
/// of a command on the unusable transport.
#[tokio::test]
async fn unusable_control_after_failure_sets_degraded() {
    let fixture = Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    host.state.lock().unwrap().control.as_ref().unwrap().abort();
    let command = host.command(Instant::now() + COMMAND_TIMEOUT);
    let error = command.exec("after-abort").await.unwrap_err();
    assert_eq!(
        error.downcast_ref::<ExecError>().unwrap().reason,
        ExecReason::Unavailable
    );
    assert_eq!(health(&host), ControlHealth::Degraded);
    let control_taken = host.state.lock().unwrap().control.is_none();
    assert!(control_taken);
    let events = control_events(&fixture);
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0].state, ControlHealth::Degraded);
    assert_eq!(
        events[0].message.as_deref(),
        Some("The control connection has ended (admission, unavailable).")
    );
    host.dispose().await;
    fixture.finish(2).await;
}

/// A deadline that runs out in the channel open leaves the control
/// connection standing. If the answer comes late, the state stays Ready, no
/// event goes out, and the next command runs.
#[tokio::test]
async fn open_timeout_with_a_late_answer_leaves_ready_and_emits_nothing() {
    let fixture = Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    host.start_monitor();
    fixture.hold_control_opens();
    // Long enough for the open to reach the server for sure.
    let command = host.command(Instant::now() + Duration::from_millis(1500));
    let error = command.exec("fixture-control").await.unwrap_err();
    let error = error.downcast_ref::<ExecError>().unwrap();
    assert_eq!(
        (error.phase, error.reason),
        (ExecPhase::Open, ExecReason::Timeout)
    );
    assert_eq!(health(&host), ControlHealth::Ready);
    fixture.wait_pending_control_opens(1).await;
    fixture.release_control_opens().await;
    // An abort would come at most 2 s after the deadline (`CLEANUP`).
    tokio::time::sleep(Duration::from_millis(2300)).await;
    assert_eq!(health(&host), ControlHealth::Ready);
    let events = control_events(&fixture);
    assert!(events.is_empty(), "{events:?}");
    let next = host.command(Instant::now() + COMMAND_TIMEOUT);
    assert_eq!(next.exec("fixture-control").await.unwrap().code, 0);
    let events = control_events(&fixture);
    assert!(events.is_empty(), "{events:?}");
    host.dispose().await;
    fixture.finish(2).await;
}

/// If the answer to the open stays away after that too, the transport ends
/// the control connection only 2 s after the deadline. The command no longer
/// sees this, the monitor does; the message still names the cause (UX spec
/// §5.1).
#[tokio::test]
async fn open_timeout_without_an_answer_degrades_later_and_names_the_cause() {
    let fixture = Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    host.start_monitor();
    fixture.hold_control_opens();
    let command = host.command(Instant::now() + Duration::from_millis(1500));
    let error = command.exec("fixture-control").await.unwrap_err();
    let error = error.downcast_ref::<ExecError>().unwrap();
    assert_eq!(
        (error.phase, error.reason),
        (ExecPhase::Open, ExecReason::Timeout)
    );
    assert_eq!(health(&host), ControlHealth::Ready);
    timeout(END, async {
        while health(&host) != ControlHealth::Degraded {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the transport ends the control connection after the grace");
    let events = control_events(&fixture);
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0].state, ControlHealth::Degraded);
    assert_eq!(
        events[0].message.as_deref(),
        Some("The control connection has ended (open, timeout).")
    );
    host.dispose().await;
    fixture.finish(2).await;
}

/// A noted deadline in the channel open holds only briefly and only once: an
/// end long after it has another cause.
#[tokio::test(start_paused = true)]
async fn the_open_timeout_cause_expires_and_is_used_once() {
    let failed = |phase, reason| -> anyhow::Result<ExecResult> {
        Err(ExecError {
            phase,
            reason,
            submission: Submission::NotSubmitted,
        }
        .into())
    };
    assert!(is_open_timeout(&failed(
        ExecPhase::Open,
        ExecReason::Timeout
    )));
    assert!(!is_open_timeout(&failed(
        ExecPhase::Read,
        ExecReason::Timeout
    )));
    assert!(!is_open_timeout(&failed(
        ExecPhase::Open,
        ExecReason::Transport
    )));
    let mut state = State {
        closing: false,
        terminal_lost: false,
        generation: 0,
        health: ControlHealth::Ready,
        control: None,
        open_timed_out: None,
        repair: None,
        monitor: None,
        pumps: tokio::task::JoinSet::new(),
    };
    assert_eq!(state.open_timeout_cause(), None);
    state.open_timed_out = Some(Instant::now());
    tokio::time::advance(Duration::from_secs(4)).await;
    assert_eq!(
        state.open_timeout_cause().as_deref(),
        Some("The control connection has ended (open, timeout).")
    );
    assert_eq!(state.open_timeout_cause(), None);
    state.open_timed_out = Some(Instant::now());
    tokio::time::advance(OPEN_TIMEOUT_CAUSE + Duration::from_millis(1)).await;
    assert_eq!(state.open_timeout_cause(), None);
}

#[test]
fn degraded_message_names_phase_and_reason_in_words() {
    let failed = |phase, reason| -> anyhow::Result<ExecResult> {
        Err(ExecError {
            phase,
            reason,
            submission: Submission::PossiblySubmitted,
        }
        .into())
    };
    assert_eq!(
        degraded_message(&failed(ExecPhase::Read, ExecReason::Timeout)),
        "The control connection has ended (read, timeout)."
    );
    assert_eq!(
        degraded_message(&failed(ExecPhase::Open, ExecReason::Transport)),
        "The control connection has ended (open, transport)."
    );
    assert_eq!(
        degraded_message(&failed(ExecPhase::Eof, ExecReason::MissingExitStatus)),
        "The control connection has ended (eof, missing exit status)."
    );
    let answered = Ok(ExecResult {
        utf8_valid: true,
        stdout: String::new(),
        stderr: String::new(),
        code: 0,
    });
    assert_eq!(
        degraded_message(&answered),
        "The control connection has ended."
    );
}

#[tokio::test]
async fn incomplete_mutation_blocks_followup_cleanup_on_the_same_live_control() {
    let fixture = Fixture::start(2, false, false, true).await;
    let host = fixture.connect().await.unwrap();
    let command = host.command(Instant::now() + COMMAND_TIMEOUT);
    let error = command.exec_mutation("mutation").await.unwrap_err();
    assert_eq!(
        error.downcast_ref::<ExecError>().unwrap().reason,
        ExecReason::MissingExitStatus
    );
    assert!(command.unknown_outcome());
    assert!(!command.can_cleanup());
    assert!(command.exec_mutation("unsafe-restore").await.is_err());
    assert_eq!(fixture.seen.commands.lock().unwrap().len(), 1);
    host.dispose().await;
    fixture.finish(2).await;
}

#[tokio::test]
async fn a_composed_command_cannot_start_a_fresh_budget_after_its_first_exec() {
    let fixture = Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    let command = host.command(Instant::now() + Duration::from_millis(250));
    assert_eq!(command.exec("first").await.unwrap().code, 0);
    tokio::time::sleep_until(command.operation.deadline()).await;
    let error = command.exec("late-second").await.unwrap_err();
    assert_eq!(
        error.downcast_ref::<ExecError>().unwrap().submission,
        Submission::NotSubmitted
    );
    assert_eq!(fixture.seen.commands.lock().unwrap().len(), 1);
    host.dispose().await;
    fixture.finish(2).await;
}

/// Spec 2026-10-19 §3 and §8.3: the pump limit is 16, twice the eight PTY
/// places of the terminal connection. The seventeenth pump fails with the raw
/// text the frontend knows as a channel limit (`CAPACITY_ERRORS` in
/// `src/views/grid.ts`).
#[tokio::test]
async fn pump_limit_admits_sixteen_and_names_the_seventeenth_with_the_known_raw_text() {
    let fixture = Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    for _ in 0..16 {
        host.start_pump(std::future::pending::<()>()).unwrap();
    }
    let error = host.start_pump(std::future::pending::<()>()).unwrap_err();
    assert_eq!(
        error.to_string(),
        "too many terminal output tasks are still closing"
    );
    host.dispose().await;
    fixture.finish(2).await;
}

/// The log file's name is the frontend's.
#[test]
fn the_logged_control_state_is_the_serialized_one() {
    for state in [
        ControlHealth::Ready,
        ControlHealth::Degraded,
        ControlHealth::Reconnecting,
        ControlHealth::AuthenticationRequired,
    ] {
        assert_eq!(
            serde_json::to_string(&state).unwrap(),
            format!("\"{}\"", state.name())
        );
    }
}
