use super::*;
use tokio::io::AsyncReadExt;
use tokio::net::TcpListener;
use tokio::time::{timeout, Instant};

const TEST_END: Duration = Duration::from_secs(5);
/// Tries for a free preparation slot, 50 ms apart, as in `Fixture::connect`
/// (connection/tests.rs). Each busy try has first waited up to the pool's
/// admission grace (`ADMISSION_GRACE`).
const PREPARATION_ATTEMPTS: u32 = 40;
const PREPARATION_RETRY: Duration = Duration::from_millis(50);

/// Connects the attempt to the test server on `port`, with a password.
///
/// The pool for key preparation is process-wide (8 slots), and parallel
/// tests share it: `history_tests` and `terminal_ownership_tests` fill it
/// with their connection pairs. An attempt that then got `connect_capacity`
/// never reached the test server, and the test waited in vain for the
/// server's next step until `TEST_END` ran out, with any longer deadline
/// too. As in `Fixture::connect`, only this error is retried: it comes
/// before any TCP connection, the same attempt stays valid, and the test
/// server has seen nothing yet.
async fn connect_to_fixture(
    state: &Arc<AppState>,
    attempt: &mut ConnectAttempt,
    port: u16,
    known_hosts_text: String,
    sink: Arc<dyn HostKeyRequestSink>,
    prompt_timeout: Duration,
) -> Result<String, ConnectError> {
    connect_to_fixture_gated(
        state,
        attempt,
        port,
        known_hosts_text,
        sink,
        prompt_timeout,
        crate::local_network::Gate::Open,
    )
    .await
}

/// Like `connect_to_fixture`, with the result of the local network check
/// (Android 17) that `connect_host` passes along otherwise.
async fn connect_to_fixture_gated(
    state: &Arc<AppState>,
    attempt: &mut ConnectAttempt,
    port: u16,
    known_hosts_text: String,
    sink: Arc<dyn HostKeyRequestSink>,
    prompt_timeout: Duration,
    local_network: crate::local_network::Gate,
) -> Result<String, ConnectError> {
    connect_name_gated(
        state,
        attempt,
        "127.0.0.1",
        port,
        known_hosts_text,
        sink,
        prompt_timeout,
        local_network,
    )
    .await
}

/// Like `connect_to_fixture_gated`, with another hostname.
#[allow(clippy::too_many_arguments)]
async fn connect_name_gated(
    state: &Arc<AppState>,
    attempt: &mut ConnectAttempt,
    hostname: &str,
    port: u16,
    known_hosts_text: String,
    sink: Arc<dyn HostKeyRequestSink>,
    prompt_timeout: Duration,
    local_network: crate::local_network::Gate,
) -> Result<String, ConnectError> {
    let mut tries = 1;
    loop {
        let result = connect_host_core(
            state,
            attempt,
            HostSpecDto {
                hostname: hostname.into(),
                port,
                user: "fixture-user".into(),
                key_path: None,
                passphrase: None,
                password: Some(zeroize::Zeroizing::new("fixture-password".into())),
            },
            known_hosts_text.clone(),
            PathBuf::from("unused-hermetic-known-hosts"),
            sink.clone(),
            prompt_timeout,
            local_network,
        )
        .await;
        let busy = matches!(&result, Err(error) if error.code == "connect_capacity");
        if !busy || tries == PREPARATION_ATTEMPTS {
            return result;
        }
        tries += 1;
        tokio::time::sleep(PREPARATION_RETRY).await;
    }
}

#[tokio::test]
async fn cancelled_reservation_cannot_be_consumed() {
    let state = Arc::new(AppState::default());
    let id = begin_connect_impl(&state).unwrap();
    assert!(!state.has_host(&id).await);
    disconnect_host_impl(&state, id.clone()).await.unwrap();
    assert_eq!(
        ConnectAttempt::take(&state, id).err().unwrap().code,
        "connect_cancelled"
    );
    assert!(state.hosts.lock().unwrap().is_empty());
}

#[tokio::test]
async fn duplicate_claim_preserves_original_and_drop_releases_capacity() {
    let state = Arc::new(AppState::default());
    let id = begin_connect_impl(&state).unwrap();
    let attempt = ConnectAttempt::take(&state, id.clone()).unwrap();
    assert!(ConnectAttempt::take(&state, id.clone()).is_err());
    assert!(!attempt.control.is_cancelled());
    for _ in 1..MAX_CONNECT_ATTEMPTS {
        begin_connect_impl(&state).unwrap();
    }
    assert_eq!(
        begin_connect_impl(&state).unwrap_err().code,
        "connect_capacity"
    );
    drop(attempt);
    assert!(!state.hosts.lock().unwrap().contains_key(&id));
    begin_connect_impl(&state).unwrap();
    // Dropping the application releases all timer senders without a strong
    // state reference retained by the reservation expiry tasks.
    let weak = Arc::downgrade(&state);
    drop(state);
    assert!(weak.upgrade().is_none());
}

#[tokio::test]
async fn unclaimed_reservation_expires_without_an_ipc_followup() {
    let state = Arc::new(AppState::default());
    let id = begin_connect_with_limits(
        &state,
        ConnectLimits {
            total: Duration::from_millis(60),
            ..ConnectLimits::default()
        },
    )
    .unwrap();
    let control = state
        .hosts
        .lock()
        .unwrap()
        .get(&id)
        .unwrap()
        .control()
        .unwrap()
        .clone();
    timeout(TEST_END, async {
        while state.hosts.lock().unwrap().contains_key(&id) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        control.with_active(|| ()),
        Err(ConnectFailure::DeadlineExceeded)
    );
    assert!(ConnectAttempt::take(&state, id).is_err());
}

struct RejectPrompt;
impl HostKeyRequestSink for RejectPrompt {
    fn request(&self, _: &HostKeyRequest) -> bool {
        false
    }
}

async fn connect_before_banner(disconnect: bool) {
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let state = Arc::new(AppState::default());
    let id = begin_connect_impl(&state).unwrap();
    let child_state = state.clone();
    let child_id = id.clone();
    let mut connecting = tokio::spawn(async move {
        let mut attempt = ConnectAttempt::take(&child_state, child_id).unwrap();
        connect_to_fixture(
            &child_state,
            &mut attempt,
            port,
            String::new(),
            Arc::new(RejectPrompt),
            Duration::from_secs(1),
        )
        .await
    });
    let (mut peer, _) = timeout(TEST_END, listener.accept()).await.unwrap().unwrap();
    timeout(TEST_END, async {
        let mut length = 0;
        while peer.read_u8().await.unwrap() != b'\n' {
            length += 1;
            assert!(length < 255);
        }
    })
    .await
    .unwrap();
    assert!(!connecting.is_finished());
    let started = Instant::now();
    if disconnect {
        timeout(TEST_END, disconnect_host_impl(&state, id.clone()))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            timeout(TEST_END, &mut connecting)
                .await
                .unwrap()
                .unwrap()
                .unwrap_err()
                .code,
            "connect_cancelled"
        );
    } else {
        connecting.abort();
        assert!(timeout(TEST_END, &mut connecting)
            .await
            .unwrap()
            .unwrap_err()
            .is_cancelled());
    }
    assert!(!state.hosts.lock().unwrap().contains_key(&id));
    assert!(!state.has_host(&id).await);
    assert_eq!(
        timeout(TEST_END, peer.read(&mut [0; 1]))
            .await
            .unwrap()
            .unwrap(),
        0
    );
    assert!(started.elapsed() < TEST_END);
}

#[tokio::test]
async fn disconnect_building_attempt_removes_registry_and_stops_real_socket() {
    connect_before_banner(true).await;
}

#[tokio::test]
async fn dropped_connect_future_removes_registry_and_stops_real_socket() {
    connect_before_banner(false).await;
}

struct AcceptPassword {
    entered: Arc<Notify>,
    release: oneshot::Receiver<()>,
}

impl russh::server::Handler for AcceptPassword {
    type Error = russh::Error;
    async fn auth_password(
        &mut self,
        _: &str,
        _: &str,
    ) -> Result<russh::server::Auth, Self::Error> {
        self.entered.notify_one();
        let _ = (&mut self.release).await;
        Ok(russh::server::Auth::Accept)
    }
}

enum PublicationCase {
    CancelBeforeAuth,
    DisconnectReady,
    ExpireBeforePublish,
}

async fn publication_and_disconnect(case: PublicationCase) {
    use russh::keys::PublicKeyBase64;
    let key = russh::keys::load_secret_key(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/rsa-signing/rsa2048-pkcs1.pem"),
        None,
    )
    .unwrap();
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let known = known_hosts::format_entry(
        "127.0.0.1",
        port,
        key.algorithm().as_ref(),
        &key.public_key().public_key_base64(),
    );
    let mut config = russh::server::Config::default();
    config.keys = vec![key];
    config.auth_rejection_time = Duration::ZERO;
    config.inactivity_timeout = None;
    let config = Arc::new(config);
    let entered = Arc::new(Notify::new());
    let server_entered = entered.clone();
    let (release, wait) = oneshot::channel();
    let legs = if matches!(case, PublicationCase::CancelBeforeAuth) {
        1
    } else {
        2
    };
    let mut server = tokio::spawn(async move {
        let mut wait = Some(wait);
        let mut peers = tokio::task::JoinSet::new();
        for leg in 0..legs {
            let (peer, _) = listener.accept().await.unwrap();
            let release = if leg == 0 {
                wait.take().unwrap()
            } else {
                let (send, receive) = oneshot::channel();
                send.send(()).unwrap();
                receive
            };
            let running = russh::server::run_stream(
                config.clone(),
                peer,
                AcceptPassword {
                    entered: server_entered.clone(),
                    release,
                },
            )
            .await?;
            peers.spawn(running);
        }
        while let Some(ended) = peers.join_next().await {
            let _ = ended.unwrap();
        }
        Ok::<(), russh::Error>(())
    });
    let state = Arc::new(AppState::default());
    let id = begin_connect_impl(&state).unwrap();
    let child_state = state.clone();
    let child_id = id.clone();
    let mut connecting = tokio::spawn(async move {
        let mut attempt = ConnectAttempt::take(&child_state, child_id).unwrap();
        connect_to_fixture(
            &child_state,
            &mut attempt,
            port,
            known,
            Arc::new(RejectPrompt),
            Duration::from_secs(1),
        )
        .await
    });
    timeout(TEST_END, entered.notified()).await.unwrap();
    assert!(
        !state.has_host(&id).await,
        "authentication is still pending"
    );
    if matches!(case, PublicationCase::CancelBeforeAuth) {
        timeout(TEST_END, disconnect_host_impl(&state, id.clone()))
            .await
            .unwrap()
            .unwrap();
        // Let the peer complete its already-pending authentication only AFTER
        // removal. That late success must never publish a runtime host.
        let _ = release.send(());
        assert_eq!(
            timeout(TEST_END, &mut connecting)
                .await
                .unwrap()
                .unwrap()
                .unwrap_err()
                .code,
            "connect_cancelled"
        );
    } else {
        release.send(()).unwrap();
        assert_eq!(
            timeout(TEST_END, &mut connecting)
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
            id
        );
        assert!(state.has_host(&id).await);
        if matches!(case, PublicationCase::ExpireBeforePublish) {
            // Reuse an actual authenticated transport to force the otherwise
            // narrow interval between return from connect and registry publish.
            let slot = state.hosts.lock().unwrap().remove(&id).unwrap();
            let HostSlot::Ready(transport) = slot else {
                panic!("ready host")
            };
            let expiring = begin_connect_with_limits(
                &state,
                ConnectLimits {
                    total: Duration::from_millis(40),
                    ..ConnectLimits::default()
                },
            )
            .unwrap();
            let mut attempt = ConnectAttempt::take(&state, expiring.clone()).unwrap();
            timeout(TEST_END, async {
                while state.hosts.lock().unwrap().contains_key(&expiring) {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .unwrap();
            assert_eq!(
                attempt.publish(transport).unwrap_err().code,
                "connect_timeout"
            );
            assert!(!state.has_host(&expiring).await);
        } else {
            timeout(TEST_END, disconnect_host_impl(&state, id.clone()))
                .await
                .unwrap()
                .unwrap();
        }
    }
    assert!(!state.hosts.lock().unwrap().contains_key(&id));
    disconnect_host_impl(&state, id).await.unwrap(); // idempotent
    let ended = timeout(TEST_END, &mut server).await;
    if ended.is_err() {
        server.abort();
        let _ = server.await;
    }
    assert!(
        ended.is_ok(),
        "owned peer session must terminate after socket abort"
    );
}

#[tokio::test]
async fn late_authentication_after_disconnect_cannot_publish_a_host() {
    publication_and_disconnect(PublicationCase::CancelBeforeAuth).await;
}

#[tokio::test]
async fn successful_publication_transfers_ownership_to_disconnect() {
    publication_and_disconnect(PublicationCase::DisconnectReady).await;
}

#[tokio::test]
async fn expiry_before_publish_preserves_timeout_and_closes_authenticated_transport() {
    publication_and_disconnect(PublicationCase::ExpireBeforePublish).await;
}

/// A loopback SSH server that answers only the key exchange: the client
/// decides at the host key check and gives up before any sign-in starts.
struct KeyExchangeOnly;

impl russh::server::Handler for KeyExchangeOnly {
    type Error = russh::Error;
}

struct HostKeyServer {
    port: u16,
    key_type: String,
    /// ANOTHER key of the same type, as a replaced server would show: then
    /// `known_hosts` knows the host with this one.
    other_key_b64: String,
    task: tokio::task::JoinHandle<()>,
}

async fn host_key_server() -> HostKeyServer {
    use russh::keys::PublicKeyBase64;
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/rsa-signing");
    let key = russh::keys::load_secret_key(fixtures.join("rsa2048-pkcs1.pem"), None).unwrap();
    let other = russh::keys::load_secret_key(fixtures.join("rsa3072-openssh.key"), None).unwrap();
    assert_eq!(key.algorithm(), other.algorithm());
    let key_type = key.algorithm().as_ref().to_string();
    let other_key_b64 = other.public_key().public_key_base64();
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut config = russh::server::Config::default();
    config.keys = vec![key];
    config.auth_rejection_time = Duration::ZERO;
    config.inactivity_timeout = None;
    let config = Arc::new(config);
    let task = tokio::spawn(async move {
        let (peer, _) = listener.accept().await.unwrap();
        if let Ok(running) = russh::server::run_stream(config, peer, KeyExchangeOnly).await {
            let _ = running.await;
        }
    });
    HostKeyServer {
        port,
        key_type,
        other_key_b64,
        task,
    }
}

/// Shows the question (`request` returns `true`), but nobody answers: the
/// confirmation runs out.
struct NeverAnswers;
impl HostKeyRequestSink for NeverAnswers {
    fn request(&self, _: &HostKeyRequest) -> bool {
        true
    }
}

/// Connects to `server` with the given `known_hosts` text and returns the
/// error the user reads in the connect field. `sink` and `prompt_timeout`
/// decide how the question about an unknown key ends.
async fn connect_expecting_host_key_failure(
    server: HostKeyServer,
    known_hosts_text: String,
    sink: Arc<dyn HostKeyRequestSink>,
    prompt_timeout: Duration,
) -> ConnectError {
    let state = Arc::new(AppState::default());
    let id = begin_connect_impl(&state).unwrap();
    let mut attempt = ConnectAttempt::take(&state, id).unwrap();
    let error = timeout(
        TEST_END,
        connect_to_fixture(
            &state,
            &mut attempt,
            server.port,
            known_hosts_text,
            sink,
            prompt_timeout,
        ),
    )
    .await
    .unwrap()
    .unwrap_err();
    // The reservation belongs to the attempt; it goes with the attempt, and
    // no host stays behind.
    drop(attempt);
    assert!(state.hosts.lock().unwrap().is_empty());
    timeout(TEST_END, server.task)
        .await
        .expect("the key exchange peer must end once the client has refused the key")
        .expect("the key exchange peer must not panic");
    error
}

/// UX spec §10: a known host with another key is called "changed", and the
/// message names the host as the line in `known_hosts` does: with a port
/// other than 22 as `[host]:port`, the way the user finds the entry to
/// remove it. The error code is `host_key_changed`, for which the notice
/// offers "Remove old key" (design 2026-12-19 §6).
#[tokio::test]
async fn a_changed_host_key_names_the_host_and_the_way_out() {
    let server = host_key_server().await;
    let known = known_hosts::format_entry(
        "127.0.0.1",
        server.port,
        &server.key_type,
        &server.other_key_b64,
    );
    let port = server.port;
    let error = connect_expecting_host_key_failure(
        server,
        known,
        Arc::new(RejectPrompt),
        Duration::from_secs(1),
    )
    .await;
    assert_eq!(error.code, "host_key_changed");
    assert_eq!(
        error.message,
        format!(
            "The host key of [127.0.0.1]:{port} has changed. Someone may be intercepting the \
             connection — or the server was reinstalled. If you're sure, choose Remove old key \
             and compare the new key's fingerprint when aidevbridge asks (or remove the entry \
             from ~/.ssh/known_hosts with ssh-keygen -R \"[127.0.0.1]:{port}\")."
        )
    );
}

/// UX spec §10: a question the user does not confirm is not a fault of the
/// host. Its code is `host_key_rejected`, not `host_key_changed`: there is
/// no old key to remove.
#[tokio::test]
async fn a_declined_host_key_says_it_was_not_confirmed() {
    let server = host_key_server().await;
    let error = connect_expecting_host_key_failure(
        server,
        String::new(),
        Arc::new(RejectPrompt),
        Duration::from_secs(1),
    )
    .await;
    assert_eq!(error.code, "host_key_rejected");
    assert_eq!(
        error.message,
        "The host key wasn't confirmed, so aidevbridge didn't connect."
    );
}

/// UX spec §10: when the question runs out, the message is the same sentence
/// as for a refusal, with "in time". Unlike a refusal it is a timeout: the
/// code stays `connect_timeout`.
#[tokio::test]
async fn an_unanswered_host_key_prompt_expires_with_its_own_text_and_code() {
    let server = host_key_server().await;
    let error = connect_expecting_host_key_failure(
        server,
        String::new(),
        Arc::new(NeverAnswers),
        Duration::from_millis(150),
    )
    .await;
    assert_eq!(error.code, "connect_timeout");
    assert_eq!(
        error.message,
        "The host key wasn't confirmed in time, so aidevbridge didn't connect."
    );
}

/// Android 17: if the user denied access to the local network and the app
/// reaches the host anyway (for example over a VPN), a later timeout is not
/// the block. The expired host key question keeps its text and code.
#[tokio::test]
async fn a_denied_local_network_keeps_errors_after_the_host_key_arrived() {
    let server = host_key_server().await;
    let state = Arc::new(AppState::default());
    let id = begin_connect_impl(&state).unwrap();
    let mut attempt = ConnectAttempt::take(&state, id).unwrap();
    let error = timeout(
        TEST_END,
        connect_to_fixture_gated(
            &state,
            &mut attempt,
            server.port,
            String::new(),
            Arc::new(NeverAnswers),
            Duration::from_millis(150),
            crate::local_network::Gate::Denied,
        ),
    )
    .await
    .unwrap()
    .unwrap_err();
    drop(attempt);
    server.task.abort();
    assert_eq!(error.code, "connect_timeout");
    assert_eq!(
        error.message,
        "The host key wasn't confirmed in time, so aidevbridge didn't connect."
    );
    // The host was reached: `prepare` does not ask for it again until the
    // app ends.
    assert!(crate::local_network::was_reached("127.0.0.1", server.port));
}

/// If no connection comes about at all and the permission was denied, the
/// message names the likely reason and the way into the settings. A name
/// that does not resolve stands for a host the app never reaches: under
/// Android 17 that hits names under `.local`, for example, whose mDNS query
/// the block swallows.
#[tokio::test]
async fn a_denied_local_network_explains_a_host_that_was_not_reached() {
    let state = Arc::new(AppState::default());
    let id = begin_connect_impl(&state).unwrap();
    let mut attempt = ConnectAttempt::take(&state, id).unwrap();
    // If name resolution hangs, the attempt ends after the network deadline
    // (15 s) and is explained the same way.
    let error = timeout(
        Duration::from_secs(30),
        connect_name_gated(
            &state,
            &mut attempt,
            "aidevbridge-unreachable.invalid",
            22,
            String::new(),
            Arc::new(RejectPrompt),
            Duration::from_secs(1),
            crate::local_network::Gate::Denied,
        ),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(error.code, crate::local_network::DENIED_CODE);
    assert_eq!(error.message, crate::local_network::DENIED_MESSAGE);
    // Not reached: `prepare` still asks for the permission on the next try.
    assert!(!crate::local_network::was_reached(
        "aidevbridge-unreachable.invalid",
        22
    ));
}

/// A host that refuses the TCP connection has answered: the way was open,
/// and the message stays the network's.
#[tokio::test]
async fn a_denied_local_network_keeps_a_refused_connection() {
    let port = {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        listener.local_addr().unwrap().port()
    };
    let state = Arc::new(AppState::default());
    let id = begin_connect_impl(&state).unwrap();
    let mut attempt = ConnectAttempt::take(&state, id).unwrap();
    let error = timeout(
        TEST_END,
        connect_to_fixture_gated(
            &state,
            &mut attempt,
            port,
            String::new(),
            Arc::new(RejectPrompt),
            Duration::from_secs(1),
            crate::local_network::Gate::Denied,
        ),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(error.code, "host_unreachable");
    assert_ne!(error.message, crate::local_network::DENIED_MESSAGE);
    assert!(crate::local_network::was_reached("127.0.0.1", port));
}

/// If the TCP connection stood and the host closed it before the host key,
/// the way was open too, for example over a VPN.
#[tokio::test]
async fn a_denied_local_network_keeps_a_connection_the_host_closed() {
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            drop(stream);
        }
    });
    let state = Arc::new(AppState::default());
    let id = begin_connect_impl(&state).unwrap();
    let mut attempt = ConnectAttempt::take(&state, id).unwrap();
    let error = timeout(
        TEST_END,
        connect_to_fixture_gated(
            &state,
            &mut attempt,
            port,
            String::new(),
            Arc::new(RejectPrompt),
            Duration::from_secs(1),
            crate::local_network::Gate::Denied,
        ),
    )
    .await
    .unwrap()
    .unwrap_err();
    server.abort();
    assert_ne!(error.code, crate::local_network::DENIED_CODE);
    assert_ne!(error.message, crate::local_network::DENIED_MESSAGE);
    assert!(crate::local_network::was_reached("127.0.0.1", port));
}

/// Confirms every question at once, like a user who trusts the key, and
/// counts them.
struct AcceptsEveryPrompt {
    state: std::sync::Weak<AppState>,
    prompts: std::sync::atomic::AtomicUsize,
}
impl HostKeyRequestSink for AcceptsEveryPrompt {
    fn request(&self, request: &HostKeyRequest) -> bool {
        self.prompts
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.state
            .upgrade()
            .is_some_and(|state| respond_host_key_impl(&state, request.request_id, true).is_ok())
    }
}

fn password_spec(hostname: &str, port: u16) -> HostSpecDto {
    HostSpecDto {
        hostname: hostname.into(),
        port,
        user: "fixture-user".into(),
        key_path: None,
        passphrase: None,
        password: Some(zeroize::Zeroizing::new("fixture-password".into())),
    }
}

/// `*` is not a hostname. If the resolver led it to the test server on
/// loopback (glibc does so as soon as a service is passed along), the
/// confirmation would put `[*]:port` into `known_hosts`: a pattern OpenSSH
/// reads for every host. The name is refused before any name resolution,
/// whatever the resolver does, and the file stays the same byte for byte.
#[tokio::test]
async fn a_wildcard_host_name_is_refused_before_it_can_reach_known_hosts() {
    let server = host_key_server().await;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let path = std::env::temp_dir().join(format!("aidevbridge_test_refused_name_{nanos}"));
    let existing = "192.0.2.20 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKEY1\n";
    std::fs::write(&path, existing).unwrap();
    let state = Arc::new(AppState::default());
    let sink = Arc::new(AcceptsEveryPrompt {
        state: Arc::downgrade(&state),
        prompts: std::sync::atomic::AtomicUsize::new(0),
    });
    let result = timeout(
        TEST_END,
        connect_host_with_known_hosts(
            &state,
            password_spec("*", server.port),
            String::new(),
            path.clone(),
            sink.clone(),
            Duration::from_secs(1),
        ),
    )
    .await
    .unwrap();
    let after = std::fs::read_to_string(&path).unwrap();
    std::fs::remove_file(&path).unwrap();
    server.task.abort();
    assert_eq!(after, existing, "known_hosts was changed");
    assert_eq!(result.unwrap_err(), HOSTNAME_REFUSED);
    assert_eq!(sink.prompts.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert!(state.hosts.lock().unwrap().is_empty());
}

/// Like `connect_host_impl`, but with an empty `known_hosts` instead of the
/// file in the home directory: reserve, connect, and the reservation goes
/// with the attempt.
async fn connect_once(state: &Arc<AppState>, spec: HostSpecDto) -> Result<String, ConnectError> {
    let id = begin_connect_impl(state).unwrap();
    let mut attempt = ConnectAttempt::take(state, id).unwrap();
    connect_host_core(
        state,
        &mut attempt,
        spec,
        String::new(),
        PathBuf::from("unused-hermetic-known-hosts"),
        Arc::new(RejectPrompt),
        Duration::from_secs(1),
        crate::local_network::Gate::Open,
    )
    .await
}

/// A refused name frees its reservation. Even more refusals than attempts
/// that may be open at once do not block the next attempt for the same
/// host: with the corrected name it reaches the server, up to the host key
/// question.
#[tokio::test]
async fn a_refused_host_name_releases_its_reservation_for_the_corrected_attempt() {
    let server = host_key_server().await;
    let state = Arc::new(AppState::default());
    for _ in 0..=MAX_CONNECT_ATTEMPTS {
        let spec = password_spec("fixture-user@127.0.0.1", server.port);
        let error = timeout(TEST_END, connect_once(&state, spec))
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(
            (error.code, error.message.as_str()),
            ("other", HOSTNAME_REFUSED)
        );
        assert!(state.hosts.lock().unwrap().is_empty());
    }
    let id = begin_connect_impl(&state).unwrap();
    let mut attempt = ConnectAttempt::take(&state, id).unwrap();
    let error = timeout(
        TEST_END,
        connect_to_fixture(
            &state,
            &mut attempt,
            server.port,
            String::new(),
            Arc::new(RejectPrompt),
            Duration::from_secs(1),
        ),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(
        (error.code, error.message.as_str()),
        (
            "host_key_rejected",
            "The host key wasn't confirmed, so aidevbridge didn't connect."
        )
    );
    drop(attempt);
    assert!(state.hosts.lock().unwrap().is_empty());
    timeout(TEST_END, server.task).await.unwrap().unwrap();
}
