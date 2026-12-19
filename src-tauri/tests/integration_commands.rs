// Crate name `aidevbridge_lib`, not `aidevbridge` (see common/mod.rs).
use aidevbridge_lib::commands::{
    ack_output_impl, close_terminal_impl, connect_host_with_known_hosts, create_directory_impl,
    create_session_impl, disconnect_host_impl, kill_session_impl, list_directories_impl,
    list_sessions_impl, open_terminal_impl, open_terminal_tagged_impl, respond_host_key_impl,
    send_input_impl, AppState, HostKeyRequest, HostKeyRequestSink, HostSpecDto, OutputSink,
    SessionListItemDto, ACK_WINDOW_BYTES, STALL_TIMEOUT,
};
use aidevbridge_lib::remote;
use aidevbridge_lib::tmux::inventory::{PaneId, ServerIdentity, SessionId, WindowId};
use aidevbridge_lib::tmux::session_binding::PaneIdentity;
use aidevbridge_lib::tmux::{OwnSocket, OwnTmuxClient, SocketKind};
use aidevbridge_lib::transport::Transport;
use common::{NeverAnswersSink, PanicIfAskedSink};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
mod common;

/// A client of the own test socket: only it may change or end sessions
/// (standard-socket spec 2026-10-25 §6.1); it reads through `Deref` to
/// `TmuxClient`.
fn own(socket: &str) -> OwnTmuxClient {
    OwnTmuxClient::new(&OwnSocket::new(socket).unwrap())
}

/// A `known_hosts` path for test connections that never save a key
/// (`known_hosts::append_if_still_unknown`).
/// Every connect with it ends in the `Known` or `Mismatch` branch of
/// `TofuPolicy::decide`, which never touches the path, except
/// `connect_rejects_a_host_missing_from_known_hosts`, whose `Unknown` prompt
/// is never answered. The file never exists and is never created. That is
/// enough for the rule that tests must not change `~/.ssh/known_hosts` on the
/// machine that runs them: this path has nothing to do with the real file.
fn dummy_known_hosts_path() -> PathBuf {
    std::env::temp_dir().join("aidevbridge_integration_test_unused_known_hosts")
}

/// The prompt deadline for tests: the production path, with a SHORT wait in
/// the `Unknown` branch. The full `HOST_KEY_PROMPT_TIMEOUT` (60 s) would make
/// `connect_rejects_a_host_missing_from_known_hosts` (below) a whole minute
/// slower.
const TEST_PROMPT_TIMEOUT: Duration = Duration::from_millis(300);

fn dto() -> Option<HostSpecDto> {
    let host = common::spec()?;
    Some(HostSpecDto {
        hostname: host.hostname,
        port: host.port,
        user: host.user,
        key_path: dirs::home_dir().map(|h| h.join(".ssh/id_ed25519").display().to_string()),
        // The test setup uses a key without a passphrase (see
        // `common::key_auth_method`); neither a passphrase nor a password is
        // needed here.
        passphrase: None,
        password: None,
    })
}

/// Collects delivered output over an unbounded channel. It stands in for the
/// WebView in the tests, without a running Tauri application (see the doc
/// comment of `OutputSink` in `commands.rs`).
#[derive(Clone)]
struct ChannelSink(mpsc::UnboundedSender<(String, Vec<u8>)>);

impl OutputSink for ChannelSink {
    fn send(&self, host_id: &str, session: &str, bytes: Vec<u8>) -> bool {
        self.0.send((format!("{host_id}:{session}"), bytes)).is_ok()
    }
}

#[tokio::test]
async fn connect_succeeds_with_the_real_hosts_actual_key() {
    let Some(spec) = dto() else { return };
    let state = Arc::new(AppState::with_own_socket(common::test_socket()));

    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        common::real_host_key(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .expect("Verbindung mit dem echten, per ssh-keyscan ermittelten Schluessel muss gelingen");
    assert!(state.has_host(&host_id).await);

    disconnect_host_impl(&state, host_id.clone()).await.unwrap();
    assert!(!state.has_host(&host_id).await);
}

/// Records the host key on offer and refuses it, so that no login follows;
/// knows the host only by the key types in `known`.
struct RecordAndReject {
    known: Vec<String>,
    presented: Arc<std::sync::Mutex<Option<(String, String)>>>,
}

#[async_trait::async_trait]
impl aidevbridge_lib::transport::HostKeyPolicy for RecordAndReject {
    async fn decide(&self, _: &str, _: u16, key_type: &str, key_b64: &str) -> bool {
        *self.presented.lock().unwrap() = Some((key_type.into(), key_b64.into()));
        false
    }
    fn known_key_types(&self, _: &str, _: u16) -> Vec<String> {
        self.known.clone()
    }
}

/// If `known_hosts` has the host only under a key type other than ed25519,
/// the app negotiates that type and connects without a prompt, as OpenSSH
/// does (docs/guide/limits.md). The test learns the test host's ECDSA key
/// from a first connection that knows only ECDSA and stops before the login;
/// without an ECDSA key on the host it reports SKIP.
#[tokio::test]
async fn a_host_known_only_by_its_ecdsa_key_connects_without_a_prompt() {
    let Some(host) = common::spec() else { return };
    let presented = Arc::new(std::sync::Mutex::new(None));
    let learn = Arc::new(RecordAndReject {
        known: vec!["ecdsa-sha2-nistp256".into()],
        presented: presented.clone(),
    });
    let refused = aidevbridge_lib::transport::RusshTransport::connect(
        &host,
        learn,
        &common::key_auth_method(),
    )
    .await;
    assert!(
        refused.is_err(),
        "the learning connection must stop at the host key"
    );
    let (key_type, key_b64) = presented
        .lock()
        .unwrap()
        .clone()
        .expect("the host must present a key");
    if key_type != "ecdsa-sha2-nistp256" {
        eprintln!("SKIP: the test host offers no ecdsa-sha2-nistp256 key ({key_type})");
        return;
    }

    let Some(spec) = dto() else { return };
    let state = Arc::new(AppState::with_own_socket(common::test_socket()));
    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        format!("{} {key_type} {key_b64}\n", host.hostname),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .expect("a host known by its ECDSA key must connect without a prompt");
    disconnect_host_impl(&state, host_id).await.unwrap();
}

/// The most important end-to-end proof of TOFU (spec 2026-07-25 §8.1): a real
/// connection to a real test host, unknown so far, runs through the WHOLE
/// production path. `TofuPolicy::decide` really asks during the real SSH
/// handshake; a second, independent `std::thread` answers through
/// `respond_host_key_impl` (the very function behind the `respond_host_key`
/// command) WHILE `connect_host_with_known_hosts` still waits for the
/// answer; and the accepted REAL host key really lands in a (temporary) file
/// through `append_if_still_unknown`.
///
/// It adds to the hermetic `TofuPolicy` unit tests in
/// `src/commands/tofu_tests.rs`, which use made-up key material: the same
/// property holds with a REAL key presented in an SSH handshake and through
/// `connect_host_with_known_hosts`, not only against the policy on its own.
#[tokio::test]
async fn connect_accepts_a_truly_unknown_real_host_key_after_an_explicit_accept_and_persists_it() {
    let Some(spec) = dto() else { return };
    let hostname = spec.hostname.clone();
    let state = Arc::new(AppState::with_own_socket(common::test_socket()));

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let known_hosts_path =
        std::env::temp_dir().join(format!("aidevbridge_test_accept_real_key_{nanos}"));
    assert!(!known_hosts_path.exists());

    struct ChannelSink(std::sync::mpsc::Sender<HostKeyRequest>);
    impl HostKeyRequestSink for ChannelSink {
        fn request(&self, req: &HostKeyRequest) -> bool {
            self.0.send(req.clone()).is_ok()
        }
    }

    let (req_tx, req_rx) = std::sync::mpsc::channel::<HostKeyRequest>();
    let state_for_responder = state.clone();
    let expected_host = hostname.clone();
    let responder = std::thread::spawn(move || {
        let req = req_rx
            .recv()
            .expect("ein Host ohne known_hosts-Eintrag muss eine echte Rueckfrage ausloesen");
        assert_eq!(req.host, expected_host);
        assert_eq!(req.key_type, "ssh-ed25519");
        assert!(
            req.fingerprint.starts_with("SHA256:"),
            "Fingerabdruck muss im ssh-keygen-Format vorliegen: {}",
            req.fingerprint
        );
        respond_host_key_impl(&state_for_responder, req.request_id, true)
            .expect("respond_host_key muss die noch wartende Anfrage finden");
    });

    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        String::new(), // no known_hosts entries: Unknown
        known_hosts_path.clone(),
        Arc::new(ChannelSink(req_tx)),
        Duration::from_secs(10),
    )
    .await
    .expect("ein expliziter Accept muss die Verbindung tatsaechlich zulassen");
    responder.join().expect("Antwort-Thread darf nicht paniken");

    assert!(state.has_host(&host_id).await);

    let persisted = std::fs::read_to_string(&known_hosts_path)
        .expect("ein akzeptierter Unknown-Schluessel muss known_hosts tatsaechlich anlegen");
    assert!(
        persisted.contains(&hostname),
        "known_hosts-Eintrag muss den Hostnamen enthalten: {persisted:?}"
    );
    assert!(
        persisted.contains("ssh-ed25519"),
        "known_hosts-Eintrag muss den Key-Typ enthalten: {persisted:?}"
    );

    disconnect_host_impl(&state, host_id.clone()).await.unwrap();
    assert!(!state.has_host(&host_id).await);
    let _ = std::fs::remove_file(&known_hosts_path);
}

/// Shows on a real host that a host without a `known_hosts` entry is refused
/// without consent (spec 2026-07-25 §8.1), AND that the message can be told
/// apart from a generic connection error.
#[tokio::test]
async fn connect_rejects_a_host_missing_from_known_hosts() {
    let Some(spec) = dto() else { return };
    let state = Arc::new(AppState::with_own_socket(common::test_socket()));

    // "No known_hosts entry" is the `Unknown` branch: `TofuPolicy::decide`
    // asks and waits up to `prompt_timeout`. `NeverAnswersSink` delivers the
    // request but never answers, so the outcome is a refusal through the
    // prompt's deadline, not at once. `TEST_PROMPT_TIMEOUT` (300 ms) instead
    // of the production wait (60 s), or this test would be a minute slower.
    let err = connect_host_with_known_hosts(
        &state,
        spec,
        String::new(),
        dummy_known_hosts_path(),
        Arc::new(NeverAnswersSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .expect_err("ein Host ohne known_hosts-Eintrag darf NIEMALS automatisch akzeptiert werden");
    // UX spec §10: the expired prompt has a sentence of its own ("in time")
    // and keeps the code `connect_timeout`, not the one of a refused prompt;
    // this test sees only the sentence.
    assert_eq!(
        err, "The host key wasn't confirmed in time, so aidevbridge didn't connect.",
        "Eine unbeantwortete Rueckfrage muss den spezifischen TOFU-Zeitablauf melden: {err}"
    );
    assert!(
        !dummy_known_hosts_path().exists(),
        "ein per Zeitablauf abgelehnter Schluessel darf niemals persistiert werden"
    );
    // This connect was the only call on a fresh `AppState`; had it been
    // recorded as a success all the same, it would be under "h0" (the first
    // value `next_host_id` hands out).
    assert!(
        !state.has_host("h0").await,
        "eine abgelehnte Verbindung darf keinen Host-Eintrag hinterlassen"
    );
}

/// The counterpart: an EXISTING but WRONG entry is a mismatch (a possible
/// MITM), not a mere `Unknown` prompt; the two cases must stay apart (see
/// `HostKeyDecision` in `ssh/known_hosts.rs`).
#[tokio::test]
async fn connect_rejects_a_mismatched_key_with_a_distinct_message() {
    let Some(spec) = dto() else { return };
    let hostname = spec.hostname.clone();
    let port = spec.port;
    let state = Arc::new(AppState::with_own_socket(common::test_socket()));

    let err = connect_host_with_known_hosts(
        &state,
        spec,
        common::wrong_key_same_host(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .expect_err("ein falscher, aber vorhandener Eintrag darf nicht akzeptiert werden");
    // UX spec §10: "has changed", not "wasn't confirmed", and the message
    // names the host as `known_hosts` does (port 22: the host itself,
    // otherwise `[host]:port`).
    let named = if port == 22 {
        hostname
    } else {
        format!("[{hostname}]:{port}")
    };
    assert!(
        err.starts_with(&format!("The host key of {named} has changed. ")),
        "Mismatch-Meldung muss sich von der Unknown-Meldung unterscheiden: {err}"
    );
    assert!(
        !err.contains("wasn't confirmed"),
        "Mismatch ist keine Unknown-Rueckfrage: {err}"
    );
}

/// The central end-to-end test: connects, creates a session, opens a
/// terminal, sends input, sees it in the output stream and closes again, all
/// through the Tauri-free functions behind the `#[tauri::command]` wrappers.
/// Where the commands differ: `connect_host` passes an `AppHandle` as the
/// sink for the host key prompt and the connection events and first asks for
/// Android's local network permission; `connect_host_with_known_hosts` takes
/// the `known_hosts` text and a test sink instead and reaches the same core.
/// The untagged forms used here (`open_terminal_impl`, `send_input_impl`,
/// `ack_output_impl`, `close_terminal_impl`) pass the app socket and no open
/// ID to the `*_tagged_impl` functions the commands call;
/// `open_terminal_impl` also opens by name, without a binding.
#[tokio::test]
async fn full_round_trip_connect_create_open_write_echo_close() {
    let Some(spec) = dto() else { return };
    let state = Arc::new(AppState::with_own_socket(common::test_socket()));
    let socket = common::test_socket(); // the socket of the AppState above

    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        common::real_host_key(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .unwrap();

    let session = create_session_impl(&state, host_id.clone(), "/tmp".to_string(), None)
        .await
        .unwrap();
    assert!(session.starts_with("ab_"));

    let (tx, mut rx) = mpsc::unbounded_channel::<(String, Vec<u8>)>();
    let sink = ChannelSink(tx);
    open_terminal_impl(&state, sink, host_id.clone(), session.clone(), 80, 24)
        .await
        .unwrap();
    assert!(state.has_terminal(&host_id, &session).await);

    // The attach stream starts with an absolute repaint (spec 2026-07-25 §2,
    // V7); collect the first few events.
    let mut collected = Vec::new();
    for _ in 0..5 {
        match tokio::time::timeout(std::time::Duration::from_millis(800), rx.recv()).await {
            Ok(Some((sess, bytes))) => {
                assert_eq!(
                    sess,
                    format!("{host_id}:{session}"),
                    "Event-Schluessel (host_id:session) muss stimmen"
                );
                collected.extend_from_slice(&bytes);
            }
            _ => break,
        }
    }
    let s = String::from_utf8_lossy(&collected);
    assert!(
        s.contains("\x1b[H") && s.contains("\x1b[2J"),
        "erwartet absoluten Repaint ueber den Event-Pfad, bekam: {s:?}"
    );

    // Input goes in through `send_input_impl`, the untagged form of
    // `send_input_tagged_impl`, which the command calls.
    send_input_impl(
        &state,
        host_id.clone(),
        session.clone(),
        b"echo CMD_MARKER_XYZ\n".to_vec(),
    )
    .await
    .unwrap();

    // ... and comes back over the same event path. Every received event is
    // acknowledged at once with `ack_output_impl`, as the frontend does;
    // without that the brake would hold after 1 MiB (see the brake test
    // below).
    let mut seen = String::new();
    for _ in 0..40 {
        if let Ok(Some((_, bytes))) =
            tokio::time::timeout(std::time::Duration::from_millis(500), rx.recv()).await
        {
            ack_output_impl(&state, host_id.clone(), session.clone(), bytes.len() as u32)
                .await
                .unwrap();
            seen.push_str(&String::from_utf8_lossy(&bytes));
            if seen.contains("CMD_MARKER_XYZ") {
                break;
            }
        }
    }
    assert!(
        seen.contains("CMD_MARKER_XYZ"),
        "Eingabe kam nicht im Pane an"
    );

    close_terminal_impl(&state, host_id.clone(), session.clone())
        .await
        .unwrap();
    assert!(!state.has_terminal(&host_id, &session).await);

    let t = common::connect_test_host()
        .await
        .expect("Aufraeumverbindung fuer kill_session");
    own(&socket).kill_session(&t, &session).await.unwrap();

    disconnect_host_impl(&state, host_id.clone()).await.unwrap();
    assert!(!state.has_host(&host_id).await);
}

/// Shows that the ack brake really brakes (spec 2026-07-25 §9.1): a flood of
/// unacknowledged output stops the event stream long before all the output
/// the server produces (twice the ack window) has arrived.
///
/// It does NOT prove that the whole backlog flows on 1:1 after `ack_output`;
/// a test that assumed so failed. Measured with a second connection
/// (`pane_current_command`, `pgrep`): when the stream stalled, the producing
/// process (`yes | head -c 2000000`) had long finished and the pane showed
/// `bash` again. tmux apparently does NOT resend the whole raw byte stream to
/// a client that fell behind, only what the current screen needs; a terminal
/// multiplexer is no plain byte pipe. So the proof that the brake lets go
/// after the ack is that NEW input after the ack produces new output that
/// arrives. That is the property wanted (it brakes, but does not lock itself
/// for good), without an assumption about how tmux buffers for clients that
/// fell behind.
#[tokio::test]
async fn ack_backpressure_actually_stalls_and_then_resumes() {
    let Some(spec) = dto() else { return };
    let state = Arc::new(AppState::with_own_socket(common::test_socket()));

    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        common::real_host_key(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .unwrap();
    let session = create_session_impl(&state, host_id.clone(), "/tmp".to_string(), None)
        .await
        .unwrap();

    let (tx, mut rx) = mpsc::unbounded_channel::<(String, Vec<u8>)>();
    let sink = ChannelSink(tx);
    open_terminal_impl(&state, sink, host_id.clone(), session.clone(), 80, 24)
        .await
        .unwrap();

    // Drop the repaint events WITHOUT acknowledging them, as part of the
    // setup: the brake must hold all the same, and a few hundred
    // unacknowledged repaint bytes must not use up the window beforehand.
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    while rx.try_recv().is_ok() {}

    // A flood that makes the server produce far more than the ack window.
    // The flood size and the ceiling below both follow `ACK_WINDOW_BYTES`
    // instead of fixed numbers: if the window changes, this test still
    // checks the same property instead of silently checking something else.
    //
    // `* 2`, not `* 4`. With `* 4` the test failed on a test host, through a
    // fault of the test, not of the brake (measured): the brake stopped at
    // its real capacity (about 1,047,500 of 1,048,576 bytes through), and
    // after the ack more than 3 MB of real backlog had to drain in pieces of
    // about 2 KB before the new marker came. 40 rounds were not enough
    // (40 chunks, 78 KB through, marker not yet reached). `* 2` stays near
    // the size that worked (2,000,000 bytes against a 1 MiB window) and still
    // proves something: the ceiling below
    // (`ACK_WINDOW_BYTES + ACK_WINDOW_BYTES / 2`) is below the flood size.
    let flood_bytes = ACK_WINDOW_BYTES * 2;
    send_input_impl(
        &state,
        host_id.clone(),
        session.clone(),
        format!(
            "yes AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA | head -c {flood_bytes}\n"
        )
        .into_bytes(),
    )
    .await
    .unwrap();

    // Collect until nothing arrives for a whole second.
    let mut total: u64 = 0;
    let collect_start = std::time::Instant::now();
    while let Ok(Some((_, bytes))) =
        tokio::time::timeout(std::time::Duration::from_secs(1), rx.recv()).await
    {
        total += bytes.len() as u64;
    }
    eprintln!(
        "[diag] collected {total} bytes over {:?} before a 1s silence (server produced {flood_bytes}, ACK_WINDOW_BYTES={ACK_WINDOW_BYTES})",
        collect_start.elapsed()
    );
    let expected_ceiling = ACK_WINDOW_BYTES + ACK_WINDOW_BYTES / 2;
    assert!(
        total < expected_ceiling,
        "ohne zu acken haette die Bremse (Fenster = {ACK_WINDOW_BYTES} Bytes) den Strom lange \
         vor den erzeugten {flood_bytes} Bytes stoppen muessen (Erwartung: unter \
         {expected_ceiling} Bytes), tatsaechlich angekommen: {total} Bytes"
    );
    assert!(total > 0, "es sollte ueberhaupt etwas angekommen sein");

    // Acknowledge everything received; that frees at least the reserved
    // window.
    ack_output_impl(&state, host_id.clone(), session.clone(), total as u32)
        .await
        .unwrap();

    // The decisive proof: NEW input after the ack must come through; the
    // brake must not have locked itself for good.
    send_input_impl(
        &state,
        host_id.clone(),
        session.clone(),
        b"echo FRESH_AFTER_ACK\n".to_vec(),
    )
    .await
    .unwrap();
    // Keep acknowledging while collecting, as the frontend does (see the doc
    // comment of `ack_output_impl`), not only the one ack above. Even with
    // this flood size (`2 * ACK_WINDOW_BYTES`), backlog can still follow the
    // first ack before the new marker appears; with a single ack it would
    // fill the window again and block the pump again, without that being a
    // fault of the brake.
    let mut fresh_seen = String::new();
    let mut stop_reason = "ran out of iterations";
    for _ in 0..40 {
        match tokio::time::timeout(std::time::Duration::from_millis(500), rx.recv()).await {
            Ok(Some((_, bytes))) => {
                ack_output_impl(&state, host_id.clone(), session.clone(), bytes.len() as u32)
                    .await
                    .unwrap();
                fresh_seen.push_str(&String::from_utf8_lossy(&bytes));
                if fresh_seen.contains("FRESH_AFTER_ACK") {
                    stop_reason = "found marker";
                    break;
                }
            }
            Ok(None) => {
                stop_reason = "channel closed (rx.recv() returned None)";
                break;
            }
            Err(_) => {
                stop_reason = "500ms timeout with no new chunk";
                break;
            }
        }
    }
    assert!(
        fresh_seen.contains("FRESH_AFTER_ACK"),
        "nach ack_output darf die Bremse frische Ausgabe nicht laenger blockieren \
         (Abbruchgrund: {stop_reason})"
    );

    // Clean up: read and acknowledge until nothing more comes, then close the
    // session and the connection.
    let mut idle_rounds = 0;
    while idle_rounds < 3 {
        match tokio::time::timeout(std::time::Duration::from_millis(800), rx.recv()).await {
            Ok(Some((_, bytes))) => {
                ack_output_impl(&state, host_id.clone(), session.clone(), bytes.len() as u32)
                    .await
                    .ok();
                idle_rounds = 0;
            }
            _ => idle_rounds += 1,
        }
    }

    close_terminal_impl(&state, host_id.clone(), session.clone())
        .await
        .unwrap();
    let t = common::connect_test_host()
        .await
        .expect("Aufraeumverbindung fuer kill_session");
    own(&common::test_socket())
        .kill_session(&t, &session)
        .await
        .unwrap();
    disconnect_host_impl(&state, host_id).await.unwrap();
}

/// An `open_terminal_impl` that replaces an entry must close the REPLACED
/// `PtyHandle`, not just overwrite the map entry with `HashMap::insert`. If
/// the WebView calls `open_terminal` twice for the same `(host_id, session)`
/// key without a `close_terminal` in between (for example a reconnect after a
/// network hiccup), the old SSH channel would otherwise stay open: a slot of
/// sshd's `MaxSessions` (10 by default, spec 2026-07-25 §2, V1) lost for good.
///
/// The proof: every `open_terminal` starts a new `tmux attach` process on the
/// server, which becomes a tmux CLIENT (`#{session_attached}` counts the
/// clients attached to the session). If the second call really closes the
/// first channel, SSH sends a channel close, which hangs up the first
/// `tmux attach` process on the server, and `#{session_attached}` drops back
/// to 1. If the first channel stays open (the bug), BOTH processes stay
/// attached and `#{session_attached}` shows 2.
#[tokio::test]
async fn open_terminal_twice_for_the_same_key_closes_the_first_channel_instead_of_leaking_it() {
    let Some(spec) = dto() else { return };
    let state = Arc::new(AppState::with_own_socket(common::test_socket()));
    let socket = common::test_socket();

    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        common::real_host_key(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .unwrap();
    let session = create_session_impl(&state, host_id.clone(), "/tmp".to_string(), None)
        .await
        .unwrap();

    let (tx1, _rx1) = mpsc::unbounded_channel::<(String, Vec<u8>)>();
    open_terminal_impl(
        &state,
        ChannelSink(tx1),
        host_id.clone(),
        session.clone(),
        80,
        24,
    )
    .await
    .unwrap();

    // Wait a moment until the first `tmux attach` process really shows as an
    // attached client on the server, before the second call replaces it.
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;

    let (tx2, _rx2) = mpsc::unbounded_channel::<(String, Vec<u8>)>();
    open_terminal_impl(
        &state,
        ChannelSink(tx2),
        host_id.clone(),
        session.clone(),
        80,
        24,
    )
    .await
    .unwrap();
    assert!(state.has_terminal(&host_id, &session).await);

    let t = common::connect_test_host()
        .await
        .expect("zweite Verbindung fuer die Klienten-Zaehlung");

    // Poll for a short while instead of one fixed sleep: with the close in
    // place, the hangup of the first channel takes a moment to reach the
    // server. Without it the value stays at 2, so a run without the close
    // still fails reliably.
    let mut attached: u32 = u32::MAX;
    for _ in 0..5 {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let out = t
            .exec(&remote::build(&[
                "tmux",
                "-L",
                socket.as_str(),
                "display",
                "-p",
                "-t",
                &session,
                "#{session_attached}",
            ]))
            .await
            .unwrap();
        attached = out.stdout.trim().parse().expect("erwartet eine Ganzzahl");
        if attached == 1 {
            break;
        }
    }
    assert_eq!(
        attached, 1,
        "genau EIN tmux-Klient (der zweite `open_terminal`-Aufruf) haette angehaengt bleiben \
         duerfen -- der erste haette per Kanal-Close abgehaengt werden muessen (Spec V2), \
         zuletzt gemessen: {attached}"
    );

    close_terminal_impl(&state, host_id.clone(), session.clone())
        .await
        .unwrap();
    own(&socket).kill_session(&t, &session).await.unwrap();
    disconnect_host_impl(&state, host_id).await.unwrap();
}

/// If the pump waits in `AckGate::wait_for_room` (much unacknowledged output:
/// "close the tab while the agent floods it") and `close_terminal` is called
/// at that moment, that must wake the pump, not only remove the map entry.
/// Otherwise `wait_for_room` waits for an `ack()` that never comes for a
/// removed session, and the pump, with its `AckGate`, sink and channel
/// output, stays until the stall guard ends it after `STALL_TIMEOUT` (30 s).
///
/// The idea of the proof: the pump is the only owner of `sink` (and so of the
/// last living clone of `tx`), and drops it only when its future runs to the
/// end, that is when the task REALLY ends. Without a cancel signal it would
/// wait in `wait_for_room` until the stall guard fires, `tx` would not drop
/// before that, and `rx.recv()` below would not return `None` within the 5 s
/// the test waits.
/// `yes` WITHOUT `head -c` produces output without end, so that the pump is
/// sure to wait at the ack brake and not at a PTY channel that ran dry (see
/// `ack_backpressure_actually_stalls_and_then_resumes`: a single finite burst
/// can run dry BECAUSE tmux does not resend the whole raw byte stream to a
/// client that fell behind, not because the ack window is closed; with
/// endless output that cannot happen).
///
/// The precise check is in the hermetic unit tests
/// `wait_for_room_cancel_or_stall_*` in `src/commands/tests.rs`: they test
/// exactly the function the pump calls, without depending on how tmux
/// buffers. This test shows in addition that the whole chain
/// (`open_terminal_impl`, the pump, `close_terminal_impl`, `close_entry`)
/// does not hang against a real host.
#[tokio::test]
async fn closing_a_terminal_while_the_pump_task_is_blocked_on_the_ack_gate_unblocks_it_instead_of_leaking_it(
) {
    let Some(spec) = dto() else { return };
    let state = Arc::new(AppState::with_own_socket(common::test_socket()));
    let socket = common::test_socket();

    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        common::real_host_key(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .unwrap();
    let session = create_session_impl(&state, host_id.clone(), "/tmp".to_string(), None)
        .await
        .unwrap();

    let (tx, mut rx) = mpsc::unbounded_channel::<(String, Vec<u8>)>();
    let sink = ChannelSink(tx);
    open_terminal_impl(&state, sink, host_id.clone(), session.clone(), 80, 24)
        .await
        .unwrap();

    // Drop the repaint WITHOUT acknowledging it, as in the ack brake test
    // above.
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    while rx.try_recv().is_ok() {}

    // Output without end (no `head -c`): there is always more data waiting,
    // so the pump reliably waits at the ack brake, not at an empty PTY
    // channel.
    send_input_impl(
        &state,
        host_id.clone(),
        session.clone(),
        b"yes AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n".to_vec(),
    )
    .await
    .unwrap();

    // Collect WITHOUT acknowledging until the ack window is surely used up
    // and the pump waits: a whole second without new events, which with an
    // endless source can only be the brake.
    while let Ok(Some(_)) = tokio::time::timeout(std::time::Duration::from_secs(1), rx.recv()).await
    {
    }

    // "Close the tab" while the pump waits.
    close_terminal_impl(&state, host_id.clone(), session.clone())
        .await
        .unwrap();
    assert!(!state.has_terminal(&host_id, &session).await);

    let ended = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv()).await;
    assert!(
        matches!(ended, Ok(None)),
        "die blockierte Pumpaufgabe haette nach close_terminal enden (und damit `sink`/`tx` \
         droppen) muessen, stattdessen: {ended:?}"
    );

    let t = common::connect_test_host()
        .await
        .expect("Aufraeumverbindung fuer kill_session");
    own(&socket).kill_session(&t, &session).await.unwrap();
    disconnect_host_impl(&state, host_id).await.unwrap();
}

/// The same as above through `disconnect_host_impl` instead of
/// `close_terminal_impl`: waking the pump needs its own proof on this path.
///
/// `disconnect_host_impl` must not hold a registry lock (`state.hosts` or
/// `state.terminals`) across an `.await`. While `terminals` is held, every
/// other terminal operation waits; while `hosts` is held, every host
/// operation on EVERY host does, not only on the one being disconnected. A
/// hanging network close would then block the whole application. It takes
/// both locks only for short synchronous work and releases them before it
/// awaits `transport.dispose()`; an `if let` on a lock guard would keep the
/// guard to the end of the block (`clippy::significant_drop_in_scrutinee`,
/// enabled in `lib.rs`). This test wraps `disconnect_host_impl` in a timeout:
/// if it hangs, or the woken pump hangs waiting for the same lock for its own
/// cleanup, this test fails here instead of in a later timeout that is
/// harder to place.
#[tokio::test]
async fn disconnecting_a_host_while_the_pump_task_is_blocked_on_the_ack_gate_unblocks_it_instead_of_leaking_it(
) {
    let Some(spec) = dto() else { return };
    let state = Arc::new(AppState::with_own_socket(common::test_socket()));
    let socket = common::test_socket();

    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        common::real_host_key(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .unwrap();
    let session = create_session_impl(&state, host_id.clone(), "/tmp".to_string(), None)
        .await
        .unwrap();

    let (tx, mut rx) = mpsc::unbounded_channel::<(String, Vec<u8>)>();
    let sink = ChannelSink(tx);
    open_terminal_impl(&state, sink, host_id.clone(), session.clone(), 80, 24)
        .await
        .unwrap();

    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    while rx.try_recv().is_ok() {}

    send_input_impl(
        &state,
        host_id.clone(),
        session.clone(),
        b"yes AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n".to_vec(),
    )
    .await
    .unwrap();

    while let Ok(Some(_)) = tokio::time::timeout(std::time::Duration::from_secs(1), rx.recv()).await
    {
    }

    // Disconnect the host while the pump waits (the user clicks "Disconnect",
    // say), through `disconnect_host_impl`'s OWN locking, not that of
    // `close_terminal_impl`.
    let disconnect_result = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        disconnect_host_impl(&state, host_id.clone()),
    )
    .await;
    assert!(
        disconnect_result.is_ok(),
        "disconnect_host_impl haette nicht selbst haengen bleiben duerfen, stattdessen: \
         {disconnect_result:?}"
    );
    disconnect_result.unwrap().unwrap();
    assert!(!state.has_terminal(&host_id, &session).await);
    assert!(!state.has_host(&host_id).await);

    let ended = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv()).await;
    assert!(
        matches!(ended, Ok(None)),
        "die blockierte Pumpaufgabe haette nach disconnect_host enden (und damit `sink`/`tx` \
         droppen) muessen, stattdessen: {ended:?}"
    );

    let t = common::connect_test_host()
        .await
        .expect("Aufraeumverbindung fuer kill_session");
    own(&socket).kill_session(&t, &session).await.unwrap();
}

// --- terminal://connection-lost ---
//
// `RecordingSink` records BOTH kinds of event (`send` and `connection_lost`),
// each over a channel of its own. All tests below use the same sink type on
// purpose: a test that checks "no `connection_lost`" with a sink that CANNOT
// record the event at all would be green without proving anything. The
// positive test (the external kill) shows that the recorder works; only
// because of it do the negative tests prove anything with EXACTLY the same
// recorder.
//
// `sent` is for the stall guard test: it must know WHEN the byte stream has
// run dry, because before that the pump is not waiting yet. The
// connection-lost tests ignore this channel and lose nothing by it.
struct RecordingSink {
    lost: mpsc::UnboundedSender<(String, String)>,
    sent: mpsc::UnboundedSender<usize>,
}
impl OutputSink for RecordingSink {
    fn send(&self, _host_id: &str, _session: &str, bytes: Vec<u8>) -> bool {
        let _ = self.sent.send(bytes.len());
        true
    }
    fn connection_lost(&self, host_id: &str, session: &str) {
        let _ = self.lost.send((host_id.to_string(), session.to_string()));
    }
}

/// Connects, creates a session and opens a terminal with a `RecordingSink`:
/// the shared setup of the tests below. `suffix` picks a test socket of its
/// own for tests that read the session list. The socket is read only after
/// `dto()`, so without a test host the test stays a SKIP.
async fn connect_create_and_open_with_recording_sink(
    suffix: Option<&str>,
) -> Option<(
    Arc<AppState>,
    String,
    String,
    mpsc::UnboundedReceiver<(String, String)>,
    mpsc::UnboundedReceiver<usize>,
)> {
    let spec = dto()?;
    let socket = suffix.map_or_else(common::test_socket, common::test_socket_for);
    let state = Arc::new(AppState::with_own_socket(socket));

    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        common::real_host_key(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .unwrap();

    let session = create_session_impl(&state, host_id.clone(), "/tmp".to_string(), None)
        .await
        .unwrap();

    let (lost_tx, lost_rx) = mpsc::unbounded_channel::<(String, String)>();
    let (sent_tx, sent_rx) = mpsc::unbounded_channel::<usize>();
    open_terminal_impl(
        &state,
        RecordingSink {
            lost: lost_tx,
            sent: sent_tx,
        },
        host_id.clone(),
        session.clone(),
        80,
        24,
    )
    .await
    .unwrap();
    assert!(state.has_terminal(&host_id, &session).await);

    Some((state, host_id, session, lost_rx, sent_rx))
}

/// Waits up to `timeout` for ANOTHER `connection_lost` event and fails if one
/// arrives.
///
/// On purpose NOT a bare `timeout(..., lost_rx.recv()).await.is_err()`. That
/// was tried in a real run against a test host, and every test that used it
/// failed, the positive one too. As soon as the pump ends, its
/// `RecordingSink` goes out of scope and drops the only `UnboundedSender` of
/// this channel; `lost_rx.recv()` then returns `Ok(None)` AT ONCE (channel
/// closed, no more messages), not `Err(Elapsed)`. `.is_err()` counts only the
/// timeout as "no event" and fails on the closed channel, although both
/// cases (channel closed cleanly, or the time limit reached while the pump
/// still runs) are fine. Only `Ok(Some(_))` is a real, unwanted event.
async fn assert_no_further_connection_lost_event(
    lost_rx: &mut mpsc::UnboundedReceiver<(String, String)>,
    timeout: std::time::Duration,
    context: &str,
) {
    if let Ok(Some(event)) = tokio::time::timeout(timeout, lost_rx.recv()).await {
        panic!("{context}: unerwartetes connection_lost-Ereignis {event:?}");
    }
}

/// The positive case: the tmux session is ended (`kill-session`) from a
/// SECOND connection that does not belong to this application, without ever
/// calling its `close_terminal` or `disconnect_host`. For the pump this is
/// the same as an SSH channel cut off hard: it ends by itself, and
/// `owns_current_entry` is true because nobody else has removed the entry.
/// It also shows that `RecordingSink` itself works, which the negative tests
/// below need in order to prove ANYTHING (see the comment at
/// `RecordingSink`).
#[tokio::test]
async fn an_externally_killed_session_emits_exactly_one_connection_lost_event() {
    let Some((state, host_id, session, mut lost_rx, _sent_rx)) =
        connect_create_and_open_with_recording_sink(None).await
    else {
        return;
    };

    let t2 = common::connect_test_host()
        .await
        .expect("zweite, unabhaengige Verbindung fuer das externe Kill");
    own(&common::test_socket()) // the socket the session was created on; production_default_socket_is_agentbridge pins the production default
        .kill_session(&t2, &session)
        .await
        .unwrap();
    t2.dispose().await;

    let received = tokio::time::timeout(std::time::Duration::from_secs(10), lost_rx.recv())
        .await
        .expect("connection_lost kam nicht innerhalb von 10s an")
        .expect("Kanal wurde geschlossen, bevor ein Ereignis ankam");
    assert_eq!(received, (host_id.clone(), session.clone()));

    // No second event: the pump cleans up exactly once.
    assert_no_further_connection_lost_event(
        &mut lost_rx,
        std::time::Duration::from_millis(300),
        "es darf nur GENAU EIN connection_lost-Ereignis pro Terminal geben",
    )
    .await;
    assert!(!state.has_terminal(&host_id, &session).await);

    disconnect_host_impl(&state, host_id).await.unwrap();
}

/// A negative case: an INTENDED close through `close_terminal_impl` (the
/// backend side of Ctrl+Shift+W and of the tile's "Close terminal" button)
/// must NEVER produce a `connection_lost` event; otherwise every normal close
/// would report a lost connection. The same `RecordingSink` type as in the
/// positive test above.
#[tokio::test]
async fn closing_a_terminal_deliberately_emits_no_connection_lost_event() {
    let Some((state, host_id, session, mut lost_rx, _sent_rx)) =
        connect_create_and_open_with_recording_sink(None).await
    else {
        return;
    };

    close_terminal_impl(&state, host_id.clone(), session.clone())
        .await
        .unwrap();
    assert!(!state.has_terminal(&host_id, &session).await);

    assert_no_further_connection_lost_event(
        &mut lost_rx,
        std::time::Duration::from_secs(2),
        "close_terminal_impl (gewolltes Schliessen) darf kein connection_lost ausloesen",
    )
    .await;

    let t = common::connect_test_host()
        .await
        .expect("Aufraeumverbindung fuer kill_session");
    own(&common::test_socket()) // the socket the session was created on; production_default_socket_is_agentbridge pins the production default
        .kill_session(&t, &session)
        .await
        .unwrap();
    t.dispose().await;
    disconnect_host_impl(&state, host_id).await.unwrap();
}

/// A negative case: `disconnect_host_impl` (the "Disconnect" button) closes
/// all terminals of a host AND the connection itself, also INTENDED, so also
/// without `connection_lost`.
#[tokio::test]
async fn disconnecting_a_host_deliberately_emits_no_connection_lost_event() {
    let Some((state, host_id, session, mut lost_rx, _sent_rx)) =
        connect_create_and_open_with_recording_sink(None).await
    else {
        return;
    };

    disconnect_host_impl(&state, host_id.clone()).await.unwrap();
    assert!(!state.has_terminal(&host_id, &session).await);
    assert!(!state.has_host(&host_id).await);

    assert_no_further_connection_lost_event(
        &mut lost_rx,
        std::time::Duration::from_secs(2),
        "disconnect_host_impl (gewolltes Trennen) darf kein connection_lost ausloesen",
    )
    .await;

    // Clean up: the session itself keeps running on the host (disconnect_host
    // closes only the local connection, not the remote tmux session); end it
    // over a fresh connection, so that nothing of the test is left behind.
    let t = common::connect_test_host()
        .await
        .expect("Aufraeumverbindung fuer kill_session");
    own(&common::test_socket()) // the socket the session was created on; production_default_socket_is_agentbridge pins the production default
        .kill_session(&t, &session)
        .await
        .unwrap();
    t.dispose().await;
}

/// The stall guard: a session whose output nobody acknowledges must not make
/// the host unusable.
///
/// Measured with an earlier transport: after 1,047,425 unacknowledged bytes
/// (window 1,048,576), a `create_session` that took 357 ms on the healthy
/// connection ran into a 20-second timeout, because the stalled pump held up
/// the whole SSH connection: russh serves all channels of a connection from
/// one session loop, so a consumer that waits there stalls every channel.
/// Now every PTY channel has its own output queue
/// (`transport/russh_transport/pty_output.rs`): adding to it never waits,
/// and the channel's SSH window is credited back only as the pump takes the
/// bytes, so a queue that nobody reads stalls only the other side of its own
/// channel. The guard closes such a terminal after `STALL_TIMEOUT`.
///
/// TWO assertions, because a usable connection alone is not enough: it would
/// also be usable if the guard removed the entry without telling the user,
/// and the terminal would be silently dead. So assertion 1 requires the
/// report.
///
/// Runtime: about `STALL_TIMEOUT` plus connecting, so about 35 s. That is the
/// price of checking the production value instead of an injected one; the
/// per-call meaning itself is covered quickly by the unit tests in
/// `src/commands/tests.rs`
/// (`wait_for_room_cancel_or_stall_budget_is_per_call_not_per_session`).
#[tokio::test]
async fn a_stalled_session_does_not_take_the_whole_connection_down() {
    let Some((state, host_id, session, mut lost_rx, mut sent_rx)) =
        connect_create_and_open_with_recording_sink(None).await
    else {
        return;
    };

    // Drain the repaint events without acknowledging them (part of the
    // setup).
    tokio::time::sleep(Duration::from_millis(300)).await;
    while sent_rx.try_recv().is_ok() {}

    // Control: the connection is healthy NOW. Without this check the test
    // below could also look green with a connection broken from the start.
    let control = tokio::time::timeout(
        Duration::from_secs(20),
        create_session_impl(&state, host_id.clone(), "/tmp".to_string(), None),
    )
    .await
    .expect("Kontrolle: create_session darf auf einer gesunden Verbindung nicht haengen")
    .expect("Kontrolle: create_session muss gelingen");

    // A flood far beyond the ack window. Nobody acknowledges: exactly the
    // state of a view that has stopped acknowledging.
    //
    // 256 times the window, because tmux hands a client only a part of what
    // a pane prints, and on macOS a small part. Measured with a plain SSH
    // client that reads at full speed: of a flood of four windows, tmux 3.8
    // on a Mac delivered about 140 KB and tmux 3.6 on Linux 1.75 MB; while
    // a flood runs, the Mac delivers about 200 KB a second. So four windows
    // filled the ack window on Linux and never on a Mac. This flood runs for
    // about 30 s on the Mac and 5 to 7 s on the Linux hosts, and it ends by
    // itself if the test stops early.
    let flood_bytes = ACK_WINDOW_BYTES * 256;
    send_input_impl(
        &state,
        host_id.clone(),
        session.clone(),
        format!(
            "yes AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA | head -c {flood_bytes}\n"
        )
        .into_bytes(),
    )
    .await
    .expect("send_input muss gelingen");

    // Collect until silence; after that the pump waits for credit.
    let mut total: u64 = 0;
    while let Ok(Some(len)) = tokio::time::timeout(Duration::from_secs(2), sent_rx.recv()).await {
        total += len as u64;
    }
    // The silence MUST come from the closed ack window, not from a source
    // that ran dry: the flood is finite (`head -c`), and tmux does not resend
    // the whole raw byte stream to a client that fell behind (see
    // `ack_backpressure_actually_stalls_and_then_resumes`). If the source ran
    // dry, the pump would wait in `rx.recv()` instead of at the brake, NO
    // stall limit would run at all (`wait_for_room_cancel_or_stall` sets it
    // up per CALL), and assertion 1 below would fail with the SAME message as
    // with a missing guard. This assertion tells the two causes apart instead
    // of leaving that to the reader of the log. Measured, `total` is about
    // 99.9 % of the window, so the threshold has plenty of room.
    assert!(
        total > ACK_WINDOW_BYTES * 3 / 4,
        "die Stille muss vom geschlossenen Ack-Fenster kommen, nicht von einer versiegten \
         Quelle: nur {total} von {ACK_WINDOW_BYTES} Fensterbytes kamen an -- so weit unter dem \
         Fenster hing die Pumpaufgabe in rx.recv(), nicht an der Bremse, und der Waechter kann \
         gar nicht laufen"
    );
    eprintln!("[flut] eingesammelt bis Stille: total={total} bytes (Fenster {ACK_WINDOW_BYTES})");

    // Assertion 1: the guard reports the session as lost.
    let lost = tokio::time::timeout(STALL_TIMEOUT + Duration::from_secs(30), lost_rx.recv())
        .await
        .expect("der Waechter haette die stillstehende Session melden muessen")
        .expect("der Kanal darf nicht ohne Ereignis geschlossen werden");
    assert_eq!(
        lost,
        (host_id.clone(), session.clone()),
        "die Meldung muss GENAU die stillstehende Session nennen"
    );

    // Assertion 2: the host still answers; a NEW `create_session` succeeds.
    // Like the control above, it runs on the host's control connection, while
    // the stalled channel is on its terminal connection (`connection.rs`).
    let recovered = tokio::time::timeout(
        Duration::from_secs(20),
        create_session_impl(&state, host_id.clone(), "/tmp".to_string(), None),
    )
    .await
    .expect("nach dem Waechter muss die Verbindung wieder benutzbar sein")
    .expect("create_session muss nach der Erholung gelingen");

    // Disconnect with `unwrap()`, as in the connection-lost tests above, not
    // `ok()`: assertion 2 has just shown that the host answers, so an
    // error here would be a real signal about the teardown AFTER the guard
    // fired and must not be swallowed.
    disconnect_host_impl(&state, host_id).await.unwrap();

    // Clean up: the THREE tmux sessions of this test (`session`, `control`,
    // `recovered`) keep running on the host; neither the guard nor
    // `disconnect_host_impl` ever ends a REMOTE tmux session, they close only
    // local channels or the connection. That needs NO access to `AppState`: a
    // fresh, independent connection is enough, as in the tests above. A test
    // host may be shared with other work, so this test cleans up itself
    // instead of leaving a manual ssh step; otherwise three sessions would
    // pile up with every run of the suite. The assertions above do not
    // depend on the cleanup.
    let t = common::connect_test_host()
        .await
        .expect("Aufraeumverbindung fuer kill_session");
    let tmux = own(&common::test_socket()); // the socket the sessions were created on; production_default_socket_is_agentbridge pins the production default
    for name in [&session, &control, &recovered] {
        tmux.kill_session(&t, name)
            .await
            .unwrap_or_else(|e| panic!("Aufraeumen von {name} muss gelingen: {e:#}"));
    }
    t.dispose().await;
}

/// A name against the rule is refused, and afterwards NOTHING new exists.
///
/// The second half is the real assertion. A test that checks only for the
/// error would also be green if the name were silently mangled on creation,
/// and that is exactly what tmux does with `#H` (it becomes the host name) or
/// `.` (it becomes `_`). The user would get a session under another name than
/// the one they typed.
#[tokio::test]
async fn a_hostile_session_name_is_rejected_and_creates_nothing() {
    let Some(spec) = dto() else { return };
    // A socket of its own: the numeric session list below fails as soon as
    // tests running in parallel create sessions on the same server while it
    // reads. On the fresh socket no server runs, and the list is empty.
    let state = Arc::new(AppState::with_own_socket(common::test_socket_for(
        "hostile",
    )));

    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        common::real_host_key(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .unwrap();

    let err = create_session_impl(
        &state,
        host_id.clone(),
        "/tmp".to_string(),
        Some("zz_b2hostile#H".to_string()),
    )
    .await
    .expect_err("ein Name mit '#' muss abgelehnt werden");
    assert_eq!(err.kind, "other");
    assert!(
        err.message.contains("letters"),
        "die Meldung muss die REGEL nennen: {}",
        err.message
    );

    // The test looks for the typed prefix instead of comparing the whole
    // list. The prefix carries the whole assertion: the mangled name tmux
    // would create without the check STARTS with it (measured: `zz_b2#H`
    // became `zz_b2` followed by the host name).
    let after = list_sessions_impl(&state, host_id.clone()).await.unwrap();
    let mine: Vec<_> = after
        .iter()
        .filter(|n| n.display_name.starts_with("zz_b2hostile"))
        .collect();
    assert!(
        mine.is_empty(),
        "ein abgelehnter Name darf nichts anlegen -- auch keine verstuemmelte \
         Fassung. Gefunden: {mine:?}"
    );

    disconnect_host_impl(&state, host_id).await.unwrap();
}

/// **The assertion against the retry loop:** a duplicate USER-CHOSEN name
/// gives an error, and above all NO `ab_*` replacement session.
/// `create_session_with_retry` answers `DuplicateName` with a new random
/// name; if a user's name went through that loop, the user would silently get
/// something other than they asked for, and not learn about it.
///
/// Why there is no assertion on `exit-empty` here is explained in the body.
#[tokio::test]
async fn a_duplicate_user_name_is_an_end_error_not_a_silent_replacement() {
    let Some(spec) = dto() else { return };
    let state = Arc::new(AppState::with_own_socket(common::test_socket()));

    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        common::real_host_key(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .unwrap();

    let name = "zz_b2_dup";
    // Cleared up BEFORE the test starts, to be safe: if a run stops between
    // the first create and the cleanup below (a run against code broken on
    // purpose does exactly that), the next run would meet an existing
    // session and fail at its FIRST assertion instead of the intended one.
    // The name belongs to this test alone.
    {
        let t = common::connect_test_host()
            .await
            .expect("Vorabraeumung braucht eine Verbindung");
        own(&common::test_socket())
            .kill_session(&t, name)
            .await
            .ok();
        t.dispose().await;
    }

    let created = create_session_impl(
        &state,
        host_id.clone(),
        "/tmp".to_string(),
        Some(name.to_string()),
    )
    .await
    .expect("der erste Anlegeversuch muss gelingen");
    assert_eq!(
        created, name,
        "der getippte Name muss unveraendert ankommen"
    );

    // The assertion "no replacement session" lies in this `expect_err` and
    // the `kind` check after it: `create_session_with_retry` returns a
    // session it created as `Ok(name)`, and a create it could not confirm as
    // an error of another kind. If the user's name went through the loop,
    // this would be an `Ok("ab_xxxxxx")`. Measured with the code broken on
    // purpose: exactly this line failed, with `"ab_1a09cc"` in the text.
    //
    // On purpose NO before/after comparison of the session list: the other
    // tests of this file on `common::test_socket()` run in parallel on the
    // same server, and the comparison would measure them too (measured: a
    // version of this test that compared the lists failed from such races).
    let err = create_session_impl(
        &state,
        host_id.clone(),
        "/tmp".to_string(),
        Some(name.to_string()),
    )
    .await
    .expect_err("ein doppelter NUTZERNAME ist ein Endfehler, keine Neuwuerfelung");
    assert_eq!(err.kind, "duplicate", "der Typ traegt die Unterscheidung");

    // NO probe on `exit-empty` here, on purpose.
    //
    // A probe that read the global server option after the final error and
    // required "on" was green alone and failed in the full suite (measured).
    // `exit-empty` belongs to the SERVER, and `create_session_impl` creates
    // on `state.own_socket`, here `common::test_socket()`, which other tests
    // of this file share. They run in parallel on that one server, and every
    // one that creates a session calls `prepare_server`, which switches the
    // option to "off" for a moment. The probe would measure them too: the
    // same trap as a before/after comparison of the session list above, only
    // on a global value instead of a list.
    //
    // The obvious repair would be the worse one: with a retry loop the probe
    // would turn green as soon as ANY other test creates a session and so
    // sets the option back itself, a test that is green even if
    // `restore_exit_empty` was never called.
    //
    // What covers it instead:
    //   - `tmux::client::tests::restore_exit_empty_sets_the_option_back_to_on`
    //     (without a host) checks that the call sends `set -g exit-empty on`.
    //   - `duplicate_name_does_not_hide_an_unconfirmed_restore_mutation`
    //     (`commands/terminal_ownership_tests.rs`) runs `create_session_impl`
    //     with a duplicate name on a scripted host and checks the outcome of
    //     the restore call and the command count.
    //   - `create_session_impl` makes the call on ONE shared error exit for
    //     both kinds of name, readable in one place instead of two.
    // Not covered: that the option is really "on" again on a live server
    // afterwards. That gap stays, and it is named here instead of hidden
    // behind a test that does not close it.

    let t = common::connect_test_host()
        .await
        .expect("Aufraeumverbindung");
    own(&common::test_socket())
        .kill_session(&t, name)
        .await
        .unwrap();
    t.dispose().await;
    disconnect_host_impl(&state, host_id).await.unwrap();
}

/// `kill_session` is one of the four intended close paths (see
/// `OutputSink::connection_lost`) and so must produce NO `connection_lost`.
///
/// The invariant is stated at `OutputSink::connection_lost`: every intended
/// close path removes its entry BEFORE the pump's cleanup looks for it.
/// Without that, the attach channel dies on the server while the pump still
/// owns its entry, and the user would get a lock strip on a session they
/// just ended themselves.
///
/// **RUST, not jsdom**, and not for convenience: the lock strip appears only
/// because the BACKEND sends this event. In jsdom with a mocked `invoke` it
/// never comes, so a test there would pass both with and without the fix.
///
/// The `RecordingSink` is the same as in the positive test above, which
/// shows that it CAN record at all (see the comment at `RecordingSink`).
#[tokio::test]
async fn killing_a_session_deliberately_emits_no_connection_lost_event() {
    // A socket of its own: otherwise the list below fails as soon as tests
    // of this file running in parallel create sessions.
    let Some((state, host_id, session, mut lost_rx, _sent_rx)) =
        connect_create_and_open_with_recording_sink(Some("kill")).await
    else {
        return;
    };

    kill_session_impl(
        &state,
        host_id.clone(),
        SocketKind::App,
        session.clone(),
        None,
        None,
        None,
    )
    .await
    .expect("das Beenden der eigenen Session muss gelingen");

    // Also, over the same connection: the session really is gone. Without
    // this assertion the test would also be green if `kill_session_impl` had
    // done nothing at all, and "no event" is exactly what doing nothing
    // produces too.
    let remaining = list_sessions_impl(&state, host_id.clone()).await.unwrap();
    assert!(
        !remaining.iter().any(|row| row.display_name == session),
        "die Session muss nach dem Beenden aus der Liste verschwunden sein: {remaining:?}"
    );

    assert_no_further_connection_lost_event(
        &mut lost_rx,
        std::time::Duration::from_secs(2),
        "ein GEWOLLTES Beenden ist der vierte Schliesspfad und darf keine Sperrleiste ausloesen",
    )
    .await;

    disconnect_host_impl(&state, host_id).await.unwrap();
}

/// The EFFECT decides, not the exit code.
///
/// The case: **the target is absent.** The user clicked twice, or a colleague
/// was faster. tmux then answers with rc=1: `can't find session: <name>` on a
/// running server, and on a socket without a server `no server running on …`
/// or `error connecting to … (No such file or directory)`, both matched by
/// `TmuxClient::server_absent`. By the exit code alone
/// that would be a failure, but the wanted result is there: the session is
/// gone. An error here would send the user looking for a problem that does
/// not exist. `OwnTmuxClient::kill_session` takes these answers as done, and
/// the list read afterwards (`kill_session_and_verify`) confirms the absence;
/// a kill that trusted the exit code alone would fail this test. Nothing
/// creates a session on this test's socket, so the test runs the case
/// without a server.
///
/// **What this test does NOT run, said rather than kept quiet:** the other
/// half of the decision, "the call reports success, but the session is still
/// in the list afterwards", has no live setup here. The obvious one would be
/// a session with `$` in its name, which tmux stores escaped. Measured on a
/// test host (the doc comment of `OwnTmuxClient::kill_session` has the same
/// transcript and names tmux 3.3a):
///
///     $ tmux -L zzb3 new-session -d -s 'zz_b3$esc'
///     $ tmux -L zzb3 list-sessions -F '#{session_name}'
///     zz_b3\$esc
///     $ tmux -L zzb3 kill-session -t '=zz_b3\$esc'
///     exit=0        # and the session is gone
///
/// So the session CAN be addressed under its LISTED name: the assumption
/// does not hold, and with it the setup. The "still running" check after an
/// unbound kill (`kill_session_and_verify`) is therefore tested only on a
/// scripted transport (`kill_verification_rejects_a_still_present_session`
/// in `src/commands/tests.rs`). It costs nothing and covers other tmux
/// versions too; the alternative would be to drop it and trust the exit code
/// after all.
#[tokio::test]
async fn killing_an_absent_session_is_success_not_a_failed_exit_code() {
    let Some(spec) = dto() else { return };
    // A socket of its own: the precondition below reads the session list,
    // which otherwise fails because of tests of this file running in
    // parallel.
    let state = Arc::new(AppState::with_own_socket(common::test_socket_for("absent")));

    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        common::real_host_key(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .unwrap();

    // Precondition: the target really does not exist. Without it, a name
    // collision would make the test check something quite different.
    let before = list_sessions_impl(&state, host_id.clone()).await.unwrap();
    let absent = "zz_b3_nie_da";
    assert!(
        !before.iter().any(|n| n.display_name == absent),
        "Vorbedingung: {absent:?} darf nicht existieren, gefunden: {before:?}"
    );

    kill_session_impl(
        &state,
        host_id.clone(),
        SocketKind::App,
        absent.to_string(),
        None,
        None,
        None,
    )
    .await
    .expect(
        "ein abwesendes Ziel ist Erfolg -- tmux meldet dafuer rc=1 und \
             `can't find session`, das gewuenschte Ergebnis liegt aber vor",
    );

    disconnect_host_impl(&state, host_id).await.unwrap();
}

/// A host without a running tmux server of the app (a fresh host, a restart
/// of the machine, the last session ended) shows an empty list, not an error
/// (MVP spec, addendum of 2026-09-15). A fresh socket of its own: no server,
/// no socket file.
#[tokio::test]
async fn a_socket_without_a_server_lists_no_sessions() {
    let Some(spec) = dto() else { return };
    let state = Arc::new(AppState::with_own_socket(common::test_socket_for("fresh")));

    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        common::real_host_key(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .unwrap();

    let listed = list_sessions_impl(&state, host_id.clone())
        .await
        .expect("kein Server auf dem Socket heisst keine Sessions, kein Fehler");
    assert!(listed.is_empty(), "{listed:?}");

    disconnect_host_impl(&state, host_id).await.unwrap();
}

/// Ending through the numeric identity, as the app does for a session from
/// its list. The last session takes the server with it; the check afterwards
/// must read that as success, and the list is empty afterwards although the
/// socket file stays behind.
#[tokio::test]
async fn ending_the_last_session_by_its_numeric_identity_succeeds_and_lists_nothing() {
    let Some(spec) = dto() else { return };
    let state = Arc::new(AppState::with_own_socket(common::test_socket_for("last")));

    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        common::real_host_key(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .unwrap();

    let session = create_session_impl(&state, host_id.clone(), "/tmp".to_string(), None)
        .await
        .unwrap();
    let listed = list_sessions_impl(&state, host_id.clone()).await.unwrap();
    let row = listed
        .iter()
        .find(|row| row.display_name == session)
        .unwrap_or_else(|| panic!("die neue Session {session:?} muss gelistet sein: {listed:?}"));
    assert!(
        row.session_id.is_some() && row.server_pid.is_some() && row.server_start_time.is_some(),
        "die Zeile muss numerisch gebunden sein, sonst liefe das Beenden ueber den Namen: {row:?}"
    );

    kill_session_impl(
        &state,
        host_id.clone(),
        SocketKind::App,
        session.clone(),
        row.session_id,
        row.server_pid,
        row.server_start_time,
    )
    .await
    .expect("das Beenden der letzten Session muss als Erfolg zurueckkommen");

    let after = list_sessions_impl(&state, host_id.clone())
        .await
        .expect("nach der letzten Session: leere Liste, kein Fehler");
    assert!(after.is_empty(), "{after:?}");

    disconnect_host_impl(&state, host_id).await.unwrap();
}

/// The binding of a listed row, as the frontend passes it to `open_terminal`
/// for a session from the list. All six fields exist only on tmux versions
/// where the open can be confirmed (every measured version but 3.0).
fn bound_identity(row: &SessionListItemDto) -> PaneIdentity {
    let (
        Some(pid),
        Some(start_time),
        Some(session_id),
        Some(window_id),
        Some(pane_id),
        Some(pane_pid),
    ) = (
        row.server_pid,
        row.server_start_time,
        row.session_id,
        row.window_id,
        row.pane_id,
        row.pane_pid,
    )
    else {
        panic!("die Zeile muss vollstaendig gebunden sein: {row:?}");
    };
    PaneIdentity {
        server: ServerIdentity { pid, start_time },
        session_id: SessionId(session_id),
        window_id: WindowId(window_id),
        pane_id: PaneId(pane_id),
        pane_pid,
    }
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// Collects and acknowledges output as the WebView does, until tmux's redraw
/// (`ESC[2J`) has come and `after` appears behind it. Returns the events in
/// order of arrival; the last one can reach past the first redraw, because
/// what is already waiting at the open arrives merged.
async fn collect_through_redraw(
    state: &Arc<AppState>,
    host_id: &str,
    session: &str,
    rx: &mut mpsc::UnboundedReceiver<(String, Vec<u8>)>,
    after: &str,
) -> Vec<Vec<u8>> {
    let mut events: Vec<Vec<u8>> = Vec::new();
    let done = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some((_, bytes)) = rx.recv().await {
            ack_output_impl(state, host_id.into(), session.into(), bytes.len() as u32)
                .await
                .unwrap();
            events.push(bytes);
            let stream = events.concat();
            if let Some(clear) = find(&stream, b"\x1b[2J") {
                if find(&stream[clear..], after.as_bytes()).is_some() {
                    return true;
                }
            }
        }
        false
    })
    .await;
    assert!(
        matches!(done, Ok(true)),
        "kein Neuzeichnen mit {after:?}: {:?}",
        String::from_utf8_lossy(&events.concat())
    );
    events
}

async fn end_session(state: &Arc<AppState>, host_id: String, session: &str) {
    close_terminal_impl(state, host_id.clone(), session.into())
        .await
        .unwrap();
    let t = common::connect_test_host()
        .await
        .expect("Aufraeumverbindung fuer kill_session");
    own(state.own_socket.name())
        .kill_session(&t, session)
        .await
        .unwrap();
    disconnect_host_impl(state, host_id).await.unwrap();
}

/// Connects, creates a session and writes 50 numbered lines into it through
/// an open by name (80x24). Returns only when the last line has been seen:
/// then the history is on the host. The terminal is closed again afterwards;
/// the window stays 80x24.
async fn host_with_fifty_lines(state: &Arc<AppState>, spec: HostSpecDto) -> (String, String) {
    let host_id = connect_host_with_known_hosts(
        state,
        spec,
        common::real_host_key(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .unwrap();
    let session = create_session_impl(state, host_id.clone(), "/tmp".to_string(), None)
        .await
        .unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel::<(String, Vec<u8>)>();
    open_terminal_impl(
        state,
        ChannelSink(tx),
        host_id.clone(),
        session.clone(),
        80,
        24,
    )
    .await
    .unwrap();
    send_input_impl(
        state,
        host_id.clone(),
        session.clone(),
        b"printf 'HIST_%03d_END\\n' $(seq 1 50)\n".to_vec(),
    )
    .await
    .unwrap();
    let mut seen = String::new();
    let printed = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some((_, bytes)) = rx.recv().await {
            ack_output_impl(state, host_id.clone(), session.clone(), bytes.len() as u32)
                .await
                .unwrap();
            seen.push_str(&String::from_utf8_lossy(&bytes));
            if seen.contains("HIST_050_END") {
                return true;
            }
        }
        false
    })
    .await;
    assert!(matches!(printed, Ok(true)), "Pane-Ausgabe: {seen:?}");
    close_terminal_impl(state, host_id.clone(), session.clone())
        .await
        .unwrap();
    (host_id, session)
}

/// UX spec §5.6 against a real host: a bound open (as from the sidebar)
/// delivers the pane's history as its first output, before tmux's redraw.
/// 50 numbered lines at a height of 24 rows surely push the first of them
/// into the history.
///
/// Each history test has a socket of its own: the confirmed open checks the
/// server's session list (`confirm_inventory`), and sessions that tests
/// running in parallel create or end on the same server change it. The
/// check then reads again, but for at most `CONFIRM_ATTEMPTS` rounds in all,
/// and fails the open if the list keeps changing.
#[tokio::test]
async fn a_bound_open_restores_the_pane_history_before_live_output() {
    let Some(spec) = dto() else { return };
    let state = Arc::new(AppState::with_own_socket(common::test_socket_for("hist")));
    let (host_id, session) = host_with_fifty_lines(&state, spec).await;

    let listed = list_sessions_impl(&state, host_id.clone()).await.unwrap();
    let row = listed
        .iter()
        .find(|row| row.display_name == session)
        .unwrap_or_else(|| panic!("{session:?} muss gelistet sein: {listed:?}"));
    let (tx, mut rx) = mpsc::unbounded_channel::<(String, Vec<u8>)>();
    open_terminal_tagged_impl(
        &state,
        ChannelSink(tx),
        host_id.clone(),
        SocketKind::App,
        session.clone(),
        80,
        24,
        "live-history".into(),
        Some(bound_identity(row)),
    )
    .await
    .expect("gebundenes Oeffnen");
    let events = collect_through_redraw(&state, &host_id, &session, &mut rx, "HIST_050_END").await;

    let first = String::from_utf8_lossy(&events[0]).into_owned();
    assert!(
        first.contains("HIST_001_END") && !first.contains("\x1b[2J"),
        "das erste Ereignis ist der Verlauf mit Zeile 1: {first:?}"
    );
    // UX spec §5.6: the last history line, then `\e[m` if the history holds
    // escape sequences (the coloured prompt), then exactly `rows - 1` line
    // feeds.
    let reset = if events[0].contains(&0x1b) {
        "\x1b[m"
    } else {
        ""
    };
    let tail = format!("_END\r\n{reset}{}", "\r\n".repeat(23));
    assert!(
        events[0].ends_with(tail.as_bytes()),
        "der Verlauf endet mit {tail:?}: {first:?}"
    );
    let stream = events.concat();
    let clear = find(&stream, b"\x1b[2J").unwrap();
    let line_one = find(&stream[..clear], b"HIST_001_END");
    eprintln!(
        "[diag] Verlaufsereignis {} Bytes, Zeile 1 bei Byte {line_one:?}, Neuzeichnen ab Byte {clear}",
        events[0].len()
    );
    assert!(line_one.is_some(), "Zeile 1 kommt vor tmux' Neuzeichnen");

    end_session(&state, host_id, &session).await;
}

/// A bound open asks tmux for OSC 8 links where that is measured (tmux 3.6,
/// `messung-2026-12-12-umbrochene-links.md`): a link the pane printed reaches
/// the terminal in tmux's redraw. On any other version the attach goes
/// without `-T`, and tmux sends the link's text only.
#[tokio::test]
async fn a_bound_open_receives_osc8_links_on_tmux_36_only() {
    let Some(spec) = dto() else { return };
    let state = Arc::new(AppState::with_own_socket(common::test_socket_for("osc8")));
    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        common::real_host_key(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .unwrap();
    let session = create_session_impl(&state, host_id.clone(), "/tmp".to_string(), None)
        .await
        .unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel::<(String, Vec<u8>)>();
    open_terminal_impl(
        &state,
        ChannelSink(tx),
        host_id.clone(),
        session.clone(),
        80,
        24,
    )
    .await
    .unwrap();
    // The marker comes together only in the output, not in the echoed
    // command line.
    send_input_impl(
        &state,
        host_id.clone(),
        session.clone(),
        b"printf '\\033]8;;https://example.com/osc8-live\\033\\\\%s\\033]8;;\\033\\\\ %s%s\\n' link OSC8_ DONE\n"
            .to_vec(),
    )
    .await
    .unwrap();
    let mut seen = String::new();
    let printed = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some((_, bytes)) = rx.recv().await {
            ack_output_impl(&state, host_id.clone(), session.clone(), bytes.len() as u32)
                .await
                .unwrap();
            seen.push_str(&String::from_utf8_lossy(&bytes));
            if seen.contains("OSC8_DONE") {
                return true;
            }
        }
        false
    })
    .await;
    assert!(matches!(printed, Ok(true)), "pane output: {seen:?}");
    close_terminal_impl(&state, host_id.clone(), session.clone())
        .await
        .unwrap();

    let listed = list_sessions_impl(&state, host_id.clone()).await.unwrap();
    let row = listed
        .iter()
        .find(|row| row.display_name == session)
        .unwrap_or_else(|| panic!("{session:?} must be listed: {listed:?}"));
    let (tx, mut rx) = mpsc::unbounded_channel::<(String, Vec<u8>)>();
    open_terminal_tagged_impl(
        &state,
        ChannelSink(tx),
        host_id.clone(),
        SocketKind::App,
        session.clone(),
        80,
        24,
        "live-osc8".into(),
        Some(bound_identity(row)),
    )
    .await
    .expect("bound open");
    let stream = collect_through_redraw(&state, &host_id, &session, &mut rx, "OSC8_DONE")
        .await
        .concat();
    let redraw = &stream[find(&stream, b"\x1b[2J").unwrap()..];
    let t = common::connect_test_host()
        .await
        .expect("connection for tmux -V");
    let version = t.exec("tmux -V").await.unwrap().stdout;
    let link = find(redraw, b";https://example.com/osc8-live\x1b\\").is_some();
    eprintln!("[diag] {version:?}: OSC 8 in the redraw: {link}");
    assert_eq!(
        link,
        version == "tmux 3.6\n",
        "{version:?}: {:?}",
        String::from_utf8_lossy(redraw)
    );

    end_session(&state, host_id, &session).await;
}

/// The seam at a changed size (maximize, restore): the attach brings the
/// window to the tile's size, and tmux takes lines from the history onto the
/// screen (larger) or pushes them into it (smaller). Each line still appears
/// exactly once, in the history OR in the first redraw. A later redraw
/// overwrites the screen in place and so does not count.
#[tokio::test]
async fn a_bound_open_at_another_size_restores_every_line_exactly_once() {
    let Some(spec) = dto() else { return };
    let state = Arc::new(AppState::with_own_socket(common::test_socket_for(
        "hist_resize",
    )));
    let (host_id, session) = host_with_fifty_lines(&state, spec).await;
    let listed = list_sessions_impl(&state, host_id.clone()).await.unwrap();
    let row = listed
        .iter()
        .find(|row| row.display_name == session)
        .unwrap_or_else(|| panic!("{session:?} muss gelistet sein: {listed:?}"));
    let identity = bound_identity(row);

    // First larger (24 -> 40 rows), then smaller (40 -> 12 rows).
    for rows in [40, 12] {
        let (tx, mut rx) = mpsc::unbounded_channel::<(String, Vec<u8>)>();
        open_terminal_tagged_impl(
            &state,
            ChannelSink(tx),
            host_id.clone(),
            SocketKind::App,
            session.clone(),
            80,
            rows,
            format!("live-resize-{rows}"),
            Some(identity),
        )
        .await
        .expect("gebundenes Oeffnen");
        let stream = collect_through_redraw(&state, &host_id, &session, &mut rx, "HIST_050_END")
            .await
            .concat();
        let clear = find(&stream, b"\x1b[2J").unwrap();
        // For this count the first redraw ends with line 50, the last
        // numbered one: tmux draws from top to bottom. A second redraw, which
        // overwrites in place with `ESC[H` and no `ESC[2J`, can follow
        // (measured with tmux 3.6 at 40 rows). It is often in the same event,
        // because what is already waiting at the open arrives merged; event
        // boundaries cannot be relied on.
        let last = b"HIST_050_END";
        let end = clear
            + find(&stream[clear..], last).expect("collect_through_redraw wartet auf Zeile 50")
            + last.len();
        let restored = &stream[..end];
        let counts: Vec<usize> = (1..=50)
            .map(|n| {
                let line = format!("HIST_{n:03}_END");
                restored
                    .windows(line.len())
                    .filter(|window| *window == line.as_bytes())
                    .count()
            })
            .collect();
        eprintln!("[diag] {rows} Zeilen: Verlauf {clear} Bytes, Zeilen 1..50 je {counts:?}");
        assert!(
            counts.iter().all(|count| *count == 1),
            "bei {rows} Zeilen steht jede Zeile genau einmal da: {counts:?}"
        );
        close_terminal_impl(&state, host_id.clone(), session.clone())
            .await
            .unwrap();
    }

    end_session(&state, host_id, &session).await;
}

/// UX spec §5.6, empty history: with `history_size` 0 (a fresh session),
/// `-E -1` gives the first visible line (measured with tmux 3.6). The check
/// in the command turns that into "no history": not a single line feed comes
/// before the redraw.
#[tokio::test]
async fn a_bound_open_of_a_fresh_session_sends_no_history() {
    let Some(spec) = dto() else { return };
    let state = Arc::new(AppState::with_own_socket(common::test_socket_for(
        "hist_fresh",
    )));
    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        common::real_host_key(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .unwrap();
    let session = create_session_impl(&state, host_id.clone(), "/tmp".to_string(), None)
        .await
        .unwrap();
    let listed = list_sessions_impl(&state, host_id.clone()).await.unwrap();
    let row = listed
        .iter()
        .find(|row| row.display_name == session)
        .unwrap_or_else(|| panic!("{session:?} muss gelistet sein: {listed:?}"));
    let (tx, mut rx) = mpsc::unbounded_channel::<(String, Vec<u8>)>();
    open_terminal_tagged_impl(
        &state,
        ChannelSink(tx),
        host_id.clone(),
        SocketKind::App,
        session.clone(),
        80,
        24,
        "live-fresh".into(),
        Some(bound_identity(row)),
    )
    .await
    .expect("gebundenes Oeffnen");
    let events = collect_through_redraw(&state, &host_id, &session, &mut rx, "").await;

    let stream = events.concat();
    let clear = find(&stream, b"\x1b[2J").unwrap();
    assert!(
        !stream[..clear].contains(&b'\n'),
        "ohne Verlauf kein Verlaufsereignis: {:?}",
        String::from_utf8_lossy(&stream[..clear])
    );

    end_session(&state, host_id, &session).await;
}

/// Fixture for `create_directory`: a base directory of its own with a file,
/// and a folder without write permission that already holds something. `$1`
/// is the base directory, a positional argument as in the remote script
/// itself.
const MKDIR_SETUP: &str = r#"set -eu
d=$1
mkdir -- "${d}" "${d}/zu" "${d}/zu/vorhanden"
: > "${d}/eine_datei"
chmod 555 "${d}/zu"
id -u
"#;

/// Removes the fixture: only its own base directory, by its exact path.
/// `chmod` first, or `zu` cannot be emptied.
const MKDIR_CLEANUP: &str = r#"d=$1
chmod 755 "${d}/zu" 2>/dev/null || true
rm -rf -- "${d}"
"#;

/// `create_directory` on a real host: the whole way from the checks through
/// `exec_mutation` to the script's answer line. The tests in `remote::dirs`
/// run the script through a local `sh`, those in `commands::tests` run the
/// command against a stand-in; only here does an account's shell answer over
/// SSH.
#[tokio::test]
async fn create_directory_creates_one_folder_and_tells_the_refusals_apart() {
    let Some(spec) = dto() else { return };
    let state = Arc::new(AppState::with_own_socket(common::test_socket_for("mkdir")));
    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        common::real_host_key(),
        dummy_known_hosts_path(),
        Arc::new(PanicIfAskedSink),
        TEST_PROMPT_TIMEOUT,
    )
    .await
    .unwrap();

    // A base directory of its own, made unique by a timestamp; set up and
    // removed over an independent connection.
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = format!("/tmp/aidevbridge_mkdirtest_{nanos}");
    let fixture = common::connect_test_host()
        .await
        .expect("Verbindung fuer die Fixtur");
    let setup = fixture
        .exec(&remote::build(&["sh", "-c", MKDIR_SETUP, "sh", &base]))
        .await
        .expect("Fixtur muss sich anlegen lassen");
    assert_eq!(setup.code, 0, "Fixtur: {}", setup.stderr);
    let is_root = setup.stdout.trim() == "0";

    let create = |parent: String, name: &str| {
        create_directory_impl(&state, host_id.clone(), parent, name.to_string())
    };
    let listed =
        |hidden: bool| list_directories_impl(&state, host_id.clone(), base.clone(), hidden);

    // Trimmed, and literal: a leading dash is no option, and a space
    // separates nothing.
    let path = create(base.clone(), "  -neu ordner  ").await.unwrap();
    assert_eq!(path, format!("{base}/-neu ordner"));
    assert!(
        listed(false)
            .await
            .unwrap()
            .entries
            .contains(&"-neu ordner".to_string()),
        "der neue Ordner muss in der Liste des Elternordners stehen"
    );

    // A second attempt creates nothing more.
    assert_eq!(
        create(base.clone(), "-neu ordner").await.unwrap_err(),
        "exists"
    );
    // A file takes the name as well.
    assert_eq!(
        create(base.clone(), "eine_datei").await.unwrap_err(),
        "exists"
    );

    // A tilde is a name like any other: nothing expands it.
    assert_eq!(
        create(base.clone(), "~").await.unwrap(),
        format!("{base}/~")
    );
    assert!(listed(false)
        .await
        .unwrap()
        .entries
        .contains(&"~".to_string()));

    // A name with a leading dot is created and shows only in the list with
    // hidden entries.
    assert_eq!(
        create(base.clone(), ".verborgen").await.unwrap(),
        format!("{base}/.verborgen")
    );
    assert!(!listed(false)
        .await
        .unwrap()
        .entries
        .contains(&".verborgen".to_string()));
    assert!(listed(true)
        .await
        .unwrap()
        .entries
        .contains(&".verborgen".to_string()));

    // A missing parent folder is not created along with it: one level, no
    // `-p`.
    assert_eq!(
        create(format!("{base}/gibtesnicht"), "neu")
            .await
            .unwrap_err(),
        "notfound"
    );
    assert!(
        !listed(true)
            .await
            .unwrap()
            .entries
            .contains(&"gibtesnicht".to_string()),
        "ein fehlender Elternordner darf nicht angelegt werden"
    );
    assert_eq!(
        create(format!("{base}/eine_datei"), "neu")
            .await
            .unwrap_err(),
        "notdir"
    );

    // "Already exists" comes before "no permission"; that holds for root too.
    assert_eq!(
        create(format!("{base}/zu"), "vorhanden").await.unwrap_err(),
        "exists"
    );
    if is_root {
        eprintln!(
            "UEBERSPRUNGEN: das Testkonto ist root und darf ueberall schreiben -- der Zweig \
             `denied` von create_directory wurde NICHT ausgefuehrt"
        );
    } else {
        assert_eq!(
            create(format!("{base}/zu"), "neu").await.unwrap_err(),
            "denied"
        );
    }

    let cleanup = fixture
        .exec(&remote::build(&["sh", "-c", MKDIR_CLEANUP, "sh", &base]))
        .await
        .unwrap_or_else(|e| panic!("Aufraeumen von {base} muss gelingen: {e:#}"));
    assert_eq!(cleanup.code, 0, "Aufraeumen: {}", cleanup.stderr);
    fixture.dispose().await;

    disconnect_host_impl(&state, host_id).await.unwrap();
}

/// Pins the production default. No host access, so it always runs, whatever
/// `AIDEVBRIDGE_TEST_HOST` and `AIDEVBRIDGE_TEST_SOCKET` say. The other tests
/// of this file create their sessions on a test socket
/// (`common::test_socket()` or `common::test_socket_for`), not on a literal;
/// this test alone pins that `settings::default_socket()` still gives
/// "agentbridge". `AppState::default()` uses it, and so does the running app
/// through `settings::app_socket()` (`AppState::from_env`), unless
/// `AIDEVBRIDGE_TMUX_SOCKET` overrides it in a debug build. If the
/// production default changes, THIS test fails, not a literal somewhere
/// else.
#[test]
fn production_default_socket_is_agentbridge() {
    assert_eq!(AppState::default().own_socket.name(), "agentbridge");
}
