use super::*;

// --- TofuPolicy (TOFU, spec 2026-07-25 §8.1) ---
//
// The policy tests run on Tokio's current-thread test runtime. `decide`
// waits asynchronously for an answer, the deadline or a cancelled connect.
// Responder threads read std channels only with `recv_timeout`; they are
// joined inside `spawn_blocking`, which blocks no Tokio worker.

const KH: &str = "192.0.2.10 ssh-ed25519 AAAAKNOWNKEY\n";
const UNKNOWN_KEY: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIAD1+Ea/eX8XGszB1Ee5udPD85hQSr6XBZCh4YIzFLng";

fn unique_temp_known_hosts_path(tag: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    std::env::temp_dir().join(format!("aidevbridge_test_tofu_known_hosts_{tag}_{nanos}"))
}

/// A sink that should never be reached: every call fails the test. Used for
/// `Known`, where `decide` must not ask at all.
struct PanicSink;
impl HostKeyRequestSink for PanicSink {
    fn request(&self, req: &HostKeyRequest) -> bool {
        panic!("decide() durfte hier keine Rueckfrage stellen, tat es aber fuer {req:?}");
    }
}

/// Records every request in a shared `Vec` without answering it (returns
/// `true`, "delivered"). For the tests that must count HOW OFTEN `decide`
/// actually asked.
struct RecordingSink(Arc<std::sync::Mutex<Vec<HostKeyRequest>>>);
impl HostKeyRequestSink for RecordingSink {
    fn request(&self, req: &HostKeyRequest) -> bool {
        self.0.lock().unwrap().push(req.clone());
        true
    }
}

/// Passes every request on through an `mpsc` channel, for the tests that
/// must really answer (a second, independent `std::thread` reads from it and
/// calls `respond_host_key_impl` WHILE `decide()` waits asynchronously).
struct ChannelSink(std::sync::mpsc::Sender<HostKeyRequest>);
impl HostKeyRequestSink for ChannelSink {
    fn request(&self, req: &HostKeyRequest) -> bool {
        self.0.send(req.clone()).is_ok()
    }
}

struct LifecycleSink {
    requests: mpsc::UnboundedSender<HostKeyRequest>,
    closed: std::sync::Mutex<Vec<HostKeyRequestClosed>>,
}

impl HostKeyRequestSink for LifecycleSink {
    fn request(&self, request: &HostKeyRequest) -> bool {
        self.requests.send(request.clone()).is_ok()
    }

    fn request_closed(&self, event: &HostKeyRequestClosed) {
        self.closed.lock().unwrap().push(event.clone());
    }
}

fn lifecycle_sink() -> (Arc<LifecycleSink>, mpsc::UnboundedReceiver<HostKeyRequest>) {
    let (requests, receiver) = mpsc::unbounded_channel();
    (
        Arc::new(LifecycleSink {
            requests,
            closed: std::sync::Mutex::new(Vec::new()),
        }),
        receiver,
    )
}

// Polls the policy up to its question, without dropping the waiting future
// afterwards or blocking the single Tokio test worker.
async fn prompt_while_pending<F>(
    decision: &mut F,
    requests: &mut mpsc::UnboundedReceiver<HostKeyRequest>,
) -> HostKeyRequest
where
    F: std::future::Future<Output = bool> + Unpin,
{
    tokio::time::timeout(Duration::from_secs(2), async {
        tokio::select! {
            biased;
            accepted = decision => panic!("decide returned before a response: {accepted}"),
            request = requests.recv() => request.expect("request channel closed before the prompt"),
        }
    })
    .await
    .expect("the policy must publish its prompt without waiting for an answer")
}

fn assert_request_closed(sink: &LifecycleSink, request: &HostKeyRequest, reason: &str) {
    let closed = sink.closed.lock().unwrap();
    let matching: Vec<_> = closed
        .iter()
        .filter(|event| event.request_id == request.request_id)
        .collect();
    assert_eq!(matching.len(), 1, "a prompt must close exactly once");
    assert_eq!(matching[0].expires_at_unix_ms, request.expires_at_unix_ms);
    assert_eq!(matching[0].reason, reason);
}

fn policy_with(
    known_hosts_text: &str,
    known_hosts_path: PathBuf,
    sink: Arc<dyn HostKeyRequestSink>,
    timeout: Duration,
) -> TofuPolicy {
    TofuPolicy::new(
        known_hosts_text.to_string(),
        known_hosts_path,
        Arc::new(AppState::default()),
        sink,
        timeout,
    )
}

#[tokio::test]
async fn tofu_policy_accepts_known_and_records_the_decision_without_ever_prompting() {
    let p = policy_with(
        KH,
        unique_temp_known_hosts_path("known"),
        Arc::new(PanicSink),
        Duration::from_secs(5),
    );
    assert!(
        p.decide("192.0.2.10", 22, "ssh-ed25519", "AAAAKNOWNKEY")
            .await
    );
    assert_eq!(p.last_decision(), Some(HostKeyDecision::Known));
}

/// `Mismatch` NEVER raises a question. Two independent aspects are checked:
/// no prompt AND no trace in `known_hosts` (the file still does not exist
/// afterwards; see
/// `tofu_policy_mismatch_leaves_an_existing_known_hosts_file_byte_identical`
/// for the variant with EXISTING content).
#[tokio::test]
async fn tofu_policy_rejects_mismatch_without_ever_prompting_or_touching_known_hosts() {
    let recorded = Arc::new(std::sync::Mutex::new(Vec::new()));
    let known_hosts_path = unique_temp_known_hosts_path("mismatch_no_file");
    assert!(!known_hosts_path.exists());

    let p = policy_with(
        KH,
        known_hosts_path.clone(),
        Arc::new(RecordingSink(recorded.clone())),
        Duration::from_millis(50),
    );
    let accepted = p
        .decide("192.0.2.10", 22, "ssh-ed25519", "AAAADIFFERENTKEY")
        .await;

    assert!(!accepted);
    assert_eq!(p.last_decision(), Some(HostKeyDecision::Mismatch));
    assert!(
        recorded.lock().unwrap().is_empty(),
        "Mismatch darf niemals eine Host-Key-Rueckfrage ausloesen"
    );
    assert!(
        !known_hosts_path.exists(),
        "Mismatch darf niemals append_if_still_unknown erreichen -- die Datei haette sonst \
         (neu) entstehen muessen"
    );
}

/// The variant with EXISTING known_hosts content: besides "no prompt", it
/// shows that a mismatch decision does not change the file even indirectly
/// (such as by a "helpful" rewrite): byte-identical before and after.
#[tokio::test]
async fn tofu_policy_mismatch_leaves_an_existing_known_hosts_file_byte_identical() {
    let known_hosts_path = unique_temp_known_hosts_path("mismatch_untouched");
    std::fs::write(&known_hosts_path, KH).unwrap();

    let recorded = Arc::new(std::sync::Mutex::new(Vec::new()));
    let p = policy_with(
        KH,
        known_hosts_path.clone(),
        Arc::new(RecordingSink(recorded.clone())),
        Duration::from_millis(50),
    );
    let accepted = p
        .decide("192.0.2.10", 22, "ssh-ed25519", "AAAADIFFERENTKEY")
        .await;
    assert!(!accepted);
    assert!(recorded.lock().unwrap().is_empty());

    let after = std::fs::read_to_string(&known_hosts_path).unwrap();
    assert_eq!(
        after, KH,
        "Mismatch darf known_hosts nicht veraendern, nicht einmal byteweise"
    );
    let _ = std::fs::remove_file(&known_hosts_path);
}

#[tokio::test]
async fn tofu_policy_rejects_unsupported_revocation_without_prompt_or_file_change() {
    const KEY: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIAD1+Ea/eX8XGszB1Ee5udPD85hQSr6XBZCh4YIzFLng";
    for hosts in [
        "*",
        "|1|AQIDBAUGBwgJCgsMDQ4PEBESExQ=|7XU5FTvdyNi5n/eSAt36r2y/0Tc=",
    ] {
        let revoked = format!("@revoked {hosts} ssh-ed25519 {KEY}\n");
        let literal = format!("node.example.test ssh-ed25519 {KEY}\n");
        for text in [
            revoked.clone(),
            format!("{revoked}{literal}"),
            format!("{literal}{revoked}"),
        ] {
            let path = unique_temp_known_hosts_path("unsupported_revocation");
            std::fs::write(&path, &text).unwrap();
            let recorded = Arc::new(std::sync::Mutex::new(Vec::new()));
            let policy = policy_with(
                &text,
                path.clone(),
                Arc::new(RecordingSink(recorded.clone())),
                Duration::from_millis(1),
            );
            assert!(
                !policy
                    .decide("node.example.test", 22, "ssh-ed25519", KEY)
                    .await
            );
            assert_eq!(policy.last_decision(), Some(HostKeyDecision::Mismatch));
            assert!(recorded.lock().unwrap().is_empty());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
            std::fs::remove_file(path).unwrap();
        }
    }
}

/// As in OpenSSH: when the host is in known_hosts only hashed (as after
/// `HashKnownHosts yes`), another key takes the same path as a plain-text
/// mismatch: no question, the file stays as it was, and the decision
/// `Mismatch` leads in `classify_connect_error` to the message "The host key
/// of ... has changed".
#[tokio::test]
async fn tofu_policy_rejects_a_changed_key_behind_a_hashed_entry_without_prompting() {
    // `node.example.test`, cross-checked with `ssh-keygen -F` (see the tests
    // on hashed host fields in `ssh::known_hosts`).
    let text = "|1|KSorLC0uLzAxMjM0NTY3ODk6Ozw=|PF+6EwBlzN80tHgE6xcOVDraMSU= ssh-ed25519 AAAAHASHEDKNOWNKEY\n";
    let path = unique_temp_known_hosts_path("hashed_mismatch");
    std::fs::write(&path, text).unwrap();
    let recorded = Arc::new(std::sync::Mutex::new(Vec::new()));
    let policy = policy_with(
        text,
        path.clone(),
        Arc::new(RecordingSink(recorded.clone())),
        Duration::from_millis(50),
    );

    assert!(
        !policy
            .decide("node.example.test", 22, "ssh-ed25519", "AAAADIFFERENTKEY")
            .await
    );
    assert_eq!(policy.last_decision(), Some(HostKeyDecision::Mismatch));
    assert!(
        recorded.lock().unwrap().is_empty(),
        "ein Wechsel hinter einem gehashten Eintrag darf keine TOFU-Rueckfrage ausloesen"
    );
    assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
    std::fs::remove_file(path).unwrap();
}

/// `Unknown` asks exactly ONE question, and an explicit
/// `respond_host_key(..., true)` makes `decide()` return `true` AND really
/// persists the accepted key in `known_hosts` (`append_if_still_unknown`). A second
/// `std::thread` answers while `decide()` waits asynchronously. The
/// connection may go on only after the explicit answer.
#[tokio::test]
async fn tofu_policy_prompts_on_unknown_and_an_explicit_accept_persists_the_key() {
    let (req_tx, req_rx) = std::sync::mpsc::channel::<HostKeyRequest>();
    let known_hosts_path = unique_temp_known_hosts_path("accept");
    assert!(!known_hosts_path.exists());

    // An own `Arc<AppState>` handle (not through `policy_with`, which keeps
    // its `AppState` inside): this test needs `state` to call
    // `respond_host_key_impl` from a SECOND thread WHILE `decide()` still
    // waits asynchronously.
    let state = Arc::new(AppState::default());
    let p = TofuPolicy::new(
        String::new(), // no entry -> Unknown
        known_hosts_path.clone(),
        state.clone(),
        Arc::new(ChannelSink(req_tx)),
        Duration::from_secs(5),
    );

    let responder = std::thread::spawn(move || {
        let req = req_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("decide() muss fuer Unknown genau eine Rueckfrage stellen");
        assert_eq!(req.host, "10.0.9.9");
        assert_eq!(req.port, 22);
        assert_eq!(req.key_type, "ssh-ed25519");
        assert!(
            req.fingerprint.starts_with("SHA256:"),
            "Fingerabdruck muss im ssh-keygen-Format vorliegen, nicht der rohe \
             Base64-Schluessel: {}",
            req.fingerprint
        );
        assert!(respond_host_key_impl(&state, req.request_id, true).is_ok());
    });

    let accepted = p
        .decide("10.0.9.9", 22, "ssh-ed25519", "AAAAACCEPTME")
        .await;
    assert!(
        accepted,
        "ein expliziter Accept muss decide() true liefern lassen"
    );
    tokio::task::spawn_blocking(move || responder.join())
        .await
        .unwrap()
        .expect("Antwort-Thread darf nicht paniken");

    let persisted = std::fs::read_to_string(&known_hosts_path)
        .expect("ein akzeptierter Unknown-Schluessel muss known_hosts anlegen");
    assert_eq!(
        persisted, "10.0.9.9 ssh-ed25519 AAAAACCEPTME\n",
        "append_if_still_unknown muss genau die Zeile schreiben, die format_entry fuer diesen \
         Host/Key erzeugen wuerde"
    );
    let _ = std::fs::remove_file(&known_hosts_path);
}

/// Point 15 of the review of 2026-11-10: the file is read again before the
/// accepted key is written. What another program wrote while the question
/// was open decides: another key for the host refuses the trusted one as a
/// changed key, and the same key is not written twice. A revocation written
/// meanwhile refuses it as such (design 2026-12-19 §6): `host_key_rejected`
/// and no mark for "Remove old key".
#[tokio::test]
async fn tofu_policy_reads_known_hosts_again_before_writing_the_accepted_key() {
    // (written meanwhile, accepted, decision, code of the refusal, marked)
    for (written_meanwhile, expect_accept, expect_decision, expect_code, expect_mark) in [
        (
            "10.0.9.8 ssh-ed25519 AAAAOTHERKEY\n",
            false,
            HostKeyDecision::Mismatch,
            Some("host_key_changed"),
            true,
        ),
        (
            // A real, thrown-away ECDSA key: a line of another type counts
            // only with a key that can be read.
            "10.0.9.8 ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBN7ID23tH1da+2G7+C2vjXScMomsPimhqH9qh3fTgKx7PcUbae0y6gEPF32H9axD9wpfHVZzjBjSO30xG1DvrZg=\n",
            false,
            HostKeyDecision::Mismatch,
            Some("host_key_changed"),
            true,
        ),
        (
            "@revoked 10.0.9.8 ssh-ed25519 AAAAACCEPTME\n",
            false,
            HostKeyDecision::Mismatch,
            Some("host_key_rejected"),
            false,
        ),
        (
            "@revoked 10.0.9.8 ssh-ed25519 AAAAOTHERKEY\n",
            false,
            HostKeyDecision::Mismatch,
            Some("host_key_rejected"),
            false,
        ),
        (
            "10.0.9.8 ssh-ed25519 AAAAACCEPTME\n",
            true,
            HostKeyDecision::Known,
            None,
            false,
        ),
    ] {
        let (req_tx, req_rx) = std::sync::mpsc::channel::<HostKeyRequest>();
        let path = unique_temp_known_hosts_path("reread");
        let state = Arc::new(AppState::default());
        // The decision reads the empty file of the start: Unknown.
        let p = TofuPolicy::new(
            String::new(),
            path.clone(),
            state.clone(),
            Arc::new(ChannelSink(req_tx)),
            Duration::from_secs(5),
        );
        let write_path = path.clone();
        let responder_state = state.clone();
        let responder = std::thread::spawn(move || {
            let req = req_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            std::fs::write(&write_path, written_meanwhile).unwrap();
            assert!(respond_host_key_impl(&responder_state, req.request_id, true).is_ok());
        });
        let accepted = p
            .decide("10.0.9.8", 22, "ssh-ed25519", "AAAAACCEPTME")
            .await;
        tokio::task::spawn_blocking(move || responder.join())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(accepted, expect_accept, "{written_meanwhile}");
        assert_eq!(
            p.last_decision(),
            Some(expect_decision),
            "{written_meanwhile}"
        );
        if let Some(code) = expect_code {
            let error = classify_refusal(&anyhow::anyhow!("host key refused"), &p, "10.0.9.8");
            assert_eq!(error.code, code, "{written_meanwhile}");
        }
        assert_eq!(
            state.take_host_key_changed("10.0.9.8", 22),
            expect_mark,
            "{written_meanwhile}"
        );
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            written_meanwhile,
            "nothing is appended to a file that knows the host by now"
        );
        let _ = std::fs::remove_file(&path);
    }
}

/// Design 2026-12-19 §7: after "Remove old key" the question says so, until
/// a key for the host is saved; another host or port asks as before.
#[tokio::test]
async fn tofu_policy_marks_the_question_after_a_removed_key_until_one_is_saved() {
    let path = unique_temp_known_hosts_path("after_removal");
    let state = Arc::new(AppState::default());
    state.note_host_keys_removed(&["[10.0.9.9]:2222".to_string()]);
    let asked = |port: u16| {
        let (req_tx, req_rx) = std::sync::mpsc::channel::<HostKeyRequest>();
        let p = TofuPolicy::new(
            String::new(),
            path.clone(),
            state.clone(),
            Arc::new(ChannelSink(req_tx)),
            Duration::from_secs(5),
        );
        let responder_state = state.clone();
        let responder = std::thread::spawn(move || {
            let req = req_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            assert!(respond_host_key_impl(&responder_state, req.request_id, true).is_ok());
            req.after_removal
        });
        async move {
            assert!(
                p.decide("10.0.9.9", port, "ssh-ed25519", "AAAANEWKEYAB")
                    .await
            );
            tokio::task::spawn_blocking(move || responder.join())
                .await
                .unwrap()
                .unwrap()
        }
    };
    assert!(!asked(22).await, "another port is another host");
    assert!(asked(2222).await);
    // The key was saved: the mark is gone. (The file knows the host now, so
    // a new question needs a fresh file.)
    assert!(!state.host_key_was_removed("10.0.9.9", 2222));
    let _ = std::fs::remove_file(&path);
}

/// Design 2026-12-19 §5: a changed key the policy refuses marks the host, so
/// that "Remove old key" may remove its entry; a known or unknown key does
/// not, and a known key takes an older mark away.
#[tokio::test]
async fn tofu_policy_marks_a_refused_changed_key_for_the_removal() {
    let path = unique_temp_known_hosts_path("changed_mark");
    let state = Arc::new(AppState::default());
    let (req_tx, _req_rx) = std::sync::mpsc::channel::<HostKeyRequest>();
    let p = TofuPolicy::new(
        "10.0.9.8 ssh-ed25519 AAAAOLDKEYAB\n".to_string(),
        path.clone(),
        state.clone(),
        Arc::new(ChannelSink(req_tx)),
        Duration::from_secs(5),
    );
    assert!(
        p.decide("10.0.9.8", 22, "ssh-ed25519", "AAAAOLDKEYAB")
            .await
    );
    assert!(!state.take_host_key_changed("10.0.9.8", 22));
    assert!(
        !p.decide("10.0.9.8", 22, "ssh-ed25519", "AAAANEWKEYAB")
            .await
    );
    assert!(state.take_host_key_changed("10.0.9.8", 22));
    assert!(
        !p.decide("10.0.9.8", 22, "ssh-ed25519", "AAAANEWKEYAB")
            .await
    );
    assert!(
        p.decide("10.0.9.8", 22, "ssh-ed25519", "AAAAOLDKEYAB")
            .await
    );
    assert!(!state.take_host_key_changed("10.0.9.8", 22));
    assert!(!path.exists());
}

/// A key a `@revoked` line covers is refused, but it is no changed key: no
/// mark for "Remove old key", the code `host_key_rejected` (so no button),
/// and a message that names the revocation.
#[tokio::test]
async fn tofu_policy_refuses_a_revoked_key_without_offering_the_removal() {
    let path = unique_temp_known_hosts_path("revoked_mark");
    let state = Arc::new(AppState::default());
    let (req_tx, _req_rx) = std::sync::mpsc::channel::<HostKeyRequest>();
    let p = TofuPolicy::new(
        "10.0.9.7 ssh-ed25519 AAAAGOODKEYA\n@revoked 10.0.9.7 ssh-ed25519 AAAABADKEYAB\n"
            .to_string(),
        path.clone(),
        state.clone(),
        Arc::new(ChannelSink(req_tx)),
        Duration::from_secs(5),
    );
    // An older mark of a plain refusal goes too.
    state.note_host_key_changed("10.0.9.7", 22);
    assert!(
        !p.decide("10.0.9.7", 22, "ssh-ed25519", "AAAABADKEYAB")
            .await
    );
    assert!(!state.take_host_key_changed("10.0.9.7", 22));
    let error = classify_refusal(&anyhow::anyhow!("host key refused"), &p, "10.0.9.7");
    assert_eq!(error.code, "host_key_rejected");
    assert!(
        error.message.contains("marked as revoked"),
        "{}",
        error.message
    );
    assert!(
        !error.message.contains("Remove old key"),
        "{}",
        error.message
    );
    assert!(!path.exists());
}

/// A key refused only by a `@revoked` line of its type, which a removal
/// keeps: no mark, no button, and a message that says the removal would not
/// help.
#[tokio::test]
async fn tofu_policy_refuses_by_a_revocation_line_without_offering_the_removal() {
    let path = unique_temp_known_hosts_path("revocation_line");
    let state = Arc::new(AppState::default());
    let (req_tx, _req_rx) = std::sync::mpsc::channel::<HostKeyRequest>();
    let p = TofuPolicy::new(
        "@revoked 10.0.9.6 ssh-ed25519 AAAABADKEYAB\n".to_string(),
        path.clone(),
        state.clone(),
        Arc::new(ChannelSink(req_tx)),
        Duration::from_secs(5),
    );
    state.note_host_key_changed("10.0.9.6", 22);
    assert!(
        !p.decide("10.0.9.6", 22, "ssh-ed25519", "AAAANEWKEYAB")
            .await
    );
    assert!(!state.take_host_key_changed("10.0.9.6", 22));
    let error = classify_refusal(&anyhow::anyhow!("host key refused"), &p, "10.0.9.6");
    assert_eq!(error.code, "host_key_rejected");
    assert!(
        error.message.contains("would not change that"),
        "{}",
        error.message
    );
    assert!(!path.exists());
}

/// The counterpart: an explicit reject makes `decide()` return `false` and
/// persists NOTHING.
#[tokio::test]
async fn tofu_policy_prompts_on_unknown_and_an_explicit_reject_does_not_persist() {
    let (req_tx, req_rx) = std::sync::mpsc::channel::<HostKeyRequest>();
    let known_hosts_path = unique_temp_known_hosts_path("reject");
    assert!(!known_hosts_path.exists());

    let state = Arc::new(AppState::default());
    let p = TofuPolicy::new(
        String::new(),
        known_hosts_path.clone(),
        state.clone(),
        Arc::new(ChannelSink(req_tx)),
        Duration::from_secs(5),
    );

    let responder = std::thread::spawn(move || {
        let req = req_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("decide() muss eine Rueckfrage stellen");
        assert!(respond_host_key_impl(&state, req.request_id, false).is_ok());
    });

    let accepted = p
        .decide("10.0.9.11", 22, "ssh-ed25519", "AAAAREJECTME")
        .await;
    assert!(
        !accepted,
        "ein expliziter Reject muss decide() false liefern lassen"
    );
    tokio::task::spawn_blocking(move || responder.join())
        .await
        .unwrap()
        .unwrap();

    assert!(
        !known_hosts_path.exists(),
        "ein abgelehnter Schluessel darf niemals persistiert werden"
    );
}

/// A timeout WITHOUT any answer is a refusal. Independent assertions, none
/// of which would be enough alone:
///
/// - `decide()` returns `false`;
/// - EXACTLY ONE question was really asked, so the user really had the
///   chance to answer (otherwise an implementation that refuses `Unknown`
///   at once AND without any question could not be told from a real TOFU
///   question);
/// - the time that passed is at least the configured timeout (otherwise an
///   implementation that returns `false` early could not be told from one
///   that really waited);
/// - the refused key is not persisted.
#[tokio::test]
async fn tofu_policy_times_out_as_rejection_when_nobody_responds() {
    let recorded = Arc::new(std::sync::Mutex::new(Vec::new()));
    let known_hosts_path = unique_temp_known_hosts_path("timeout");
    let timeout = Duration::from_millis(150);

    let p = policy_with(
        "",
        known_hosts_path.clone(),
        Arc::new(RecordingSink(recorded.clone())),
        timeout,
    );

    let start = std::time::Instant::now();
    // Must be valid base64 (length a multiple of 4): otherwise
    // `known_hosts::fingerprint` already fails and `decide` refuses BEFORE
    // asking (another code path, not meant here; see
    // `tofu_policy_rejects_undecodable_key_instead_of_prompting_with_a_placeholder`).
    let accepted = p
        .decide("10.0.9.12", 22, "ssh-ed25519", "AAAATIMEDOUTKEY0")
        .await;
    let elapsed = start.elapsed();

    assert!(
        !accepted,
        "keine Antwort innerhalb des Timeouts muss als Ablehnung gelten"
    );
    assert_eq!(
        recorded.lock().unwrap().len(),
        1,
        "es muss genau eine Rueckfrage gestellt worden sein -- der Nutzer muss \
         tatsaechlich die Chance gehabt haben zu antworten"
    );
    assert!(
        elapsed >= timeout,
        "decide() muss den vollen Timeout abwarten, nicht vorzeitig zurueckkehren -- \
         wartete nur {elapsed:?} bei konfiguriertem {timeout:?}"
    );
    assert!(
        !known_hosts_path.exists(),
        "ein per Zeitablauf abgelehnter Schluessel darf niemals persistiert werden"
    );
}

#[tokio::test]
async fn tofu_policy_cancel_closes_only_its_prompt_and_rejects_a_late_accept() {
    let state = Arc::new(AppState::default());
    let (sink, mut requests) = lifecycle_sink();
    let control = ConnectControl::default();
    let cancelled_path = unique_temp_known_hosts_path("cancelled");
    let other_path = unique_temp_known_hosts_path("other_pending");
    let cancelled_policy = TofuPolicy::with_control(
        String::new(),
        cancelled_path.clone(),
        state.clone(),
        sink.clone(),
        Duration::from_secs(5),
        control.clone(),
    );
    let other_policy = TofuPolicy::new(
        String::new(),
        other_path.clone(),
        state.clone(),
        sink.clone(),
        Duration::from_secs(5),
    );
    let mut cancelled = cancelled_policy.decide("10.0.9.40", 22, "ssh-ed25519", UNKNOWN_KEY);
    let cancelled_request = prompt_while_pending(&mut cancelled, &mut requests).await;
    let mut other = other_policy.decide("10.0.9.41", 22, "ssh-ed25519", UNKNOWN_KEY);
    let other_request = prompt_while_pending(&mut other, &mut requests).await;
    assert_ne!(cancelled_request.request_id, other_request.request_id);
    assert_eq!(state.pending_host_key.lock().unwrap().len(), 2);

    control.cancel();
    // Even before the policy's next poll, a late positive IPC answer must
    // not overtake the cancel.
    assert!(respond_host_key_impl(&state, cancelled_request.request_id, true).is_err());
    assert!(!tokio::time::timeout(Duration::from_secs(1), cancelled)
        .await
        .expect("cancel must wake the pending policy"));
    {
        let pending = state.pending_host_key.lock().unwrap();
        assert!(!pending.contains_key(&cancelled_request.request_id));
        assert!(pending.contains_key(&other_request.request_id));
        assert_eq!(pending.len(), 1);
    }
    assert_eq!(sink.closed.lock().unwrap().len(), 1);
    assert_request_closed(&sink, &cancelled_request, "cancelled");
    assert!(respond_host_key_impl(&state, cancelled_request.request_id, true).is_err());
    assert!(!cancelled_path.exists());

    assert!(respond_host_key_impl(&state, other_request.request_id, false).is_ok());
    assert!(!other.await);
    assert_request_closed(&sink, &other_request, "answered");
    assert_eq!(sink.closed.lock().unwrap().len(), 2);
    assert!(state.pending_host_key.lock().unwrap().is_empty());
    assert!(!other_path.exists());
}

#[tokio::test]
async fn tofu_policy_dropping_the_outer_future_closes_the_prompt_and_rejects_late_accept() {
    let state = Arc::new(AppState::default());
    let (sink, mut requests) = lifecycle_sink();
    let path = unique_temp_known_hosts_path("future_drop");
    let policy = TofuPolicy::new(
        String::new(),
        path.clone(),
        state.clone(),
        sink.clone(),
        Duration::from_secs(5),
    );
    let mut decision = policy.decide("10.0.9.42", 22, "ssh-ed25519", UNKNOWN_KEY);
    let request = prompt_while_pending(&mut decision, &mut requests).await;
    assert!(state
        .pending_host_key
        .lock()
        .unwrap()
        .contains_key(&request.request_id));

    drop(decision);

    assert!(state.pending_host_key.lock().unwrap().is_empty());
    assert_eq!(sink.closed.lock().unwrap().len(), 1);
    assert_request_closed(&sink, &request, "cancelled");
    assert!(respond_host_key_impl(&state, request.request_id, true).is_err());
    assert!(!path.exists());
}

#[tokio::test]
async fn tofu_policy_accepted_unknown_preserves_subsequent_auth_error_classification() {
    let state = Arc::new(AppState::default());
    let (sink, mut requests) = lifecycle_sink();
    let path = unique_temp_known_hosts_path("accepted_auth_error");
    let policy = TofuPolicy::new(
        String::new(),
        path.clone(),
        state.clone(),
        sink.clone(),
        Duration::from_secs(5),
    );
    let mut decision = policy.decide("10.0.9.43", 22, "ssh-ed25519", UNKNOWN_KEY);
    let request = prompt_while_pending(&mut decision, &mut requests).await;
    assert_eq!(policy.last_decision(), Some(HostKeyDecision::Unknown));
    assert!(respond_host_key_impl(&state, request.request_id, true).is_ok());
    assert!(decision.await);
    assert_eq!(policy.last_decision(), Some(HostKeyDecision::Known));
    assert_request_closed(&sink, &request, "answered");
    assert!(state.pending_host_key.lock().unwrap().is_empty());
    for (error, code) in [
        (AuthError::SigningFailed, "auth_rejected"),
        (AuthError::PasswordWrong, "password_required"),
    ] {
        let expected_message = error.user_message();
        let classified = classify_connect_error(
            &anyhow::Error::from(error).context("authentication after accepted host key"),
            policy.last_decision(),
            "10.0.9.43",
        );
        assert_eq!(classified.code, code);
        assert_eq!(classified.message, expected_message);
    }
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        format!("10.0.9.43 ssh-ed25519 {UNKNOWN_KEY}\n")
    );
    std::fs::remove_file(path).unwrap();
}

#[tokio::test]
async fn tofu_policy_shorter_prompt_deadline_closes_pending_and_rejects_late_accept() {
    let state = Arc::new(AppState::default());
    let (sink, mut requests) = lifecycle_sink();
    let path = unique_temp_known_hosts_path("short_prompt_deadline");
    // The prompt deadline is shorter than the TOFU and total budgets on
    // purpose: the policy must wait for the same deadline it reports to the
    // overlay.
    let prompt_timeout = Duration::from_millis(60);
    let control = ConnectControl::new(ConnectLimits {
        tofu: Duration::from_secs(5),
        total: Duration::from_secs(5),
        ..ConnectLimits::default()
    });
    let policy = TofuPolicy::with_control(
        String::new(),
        path.clone(),
        state.clone(),
        sink.clone(),
        prompt_timeout,
        control,
    );
    let before = tokio::time::Instant::now();
    let mut decision = policy.decide("10.0.9.44", 22, "ssh-ed25519", UNKNOWN_KEY);
    let request = prompt_while_pending(&mut decision, &mut requests).await;
    let registered_deadline = state.pending_host_key.lock().unwrap()[&request.request_id].deadline;
    assert!(registered_deadline >= before + prompt_timeout);
    assert!(registered_deadline <= tokio::time::Instant::now() + prompt_timeout);

    assert!(!tokio::time::timeout(Duration::from_secs(1), decision)
        .await
        .expect("the prompt deadline must win over the longer connect budgets"));
    assert!(tokio::time::Instant::now() >= registered_deadline);
    assert!(state.pending_host_key.lock().unwrap().is_empty());
    assert_eq!(sink.closed.lock().unwrap().len(), 1);
    assert_request_closed(&sink, &request, "expired");
    assert!(respond_host_key_impl(&state, request.request_id, true).is_err());
    assert!(!path.exists());
}

#[tokio::test]
async fn tofu_policy_expired_request_rejects_accept_before_the_policy_is_polled_again() {
    let state = Arc::new(AppState::default());
    let (sink, mut requests) = lifecycle_sink();
    let path = unique_temp_known_hosts_path("expired_unpolled");
    let policy = TofuPolicy::new(
        String::new(),
        path.clone(),
        state.clone(),
        sink.clone(),
        Duration::from_millis(60),
    );
    let mut decision = policy.decide("10.0.9.45", 22, "ssh-ed25519", UNKNOWN_KEY);
    let request = prompt_while_pending(&mut decision, &mut requests).await;
    let deadline = state.pending_host_key.lock().unwrap()[&request.request_id].deadline;
    tokio::time::sleep_until(deadline).await;
    assert!(respond_host_key_impl(&state, request.request_id, true).is_err());
    assert!(!decision.await);
    assert!(state.pending_host_key.lock().unwrap().is_empty());
    assert_eq!(sink.closed.lock().unwrap().len(), 1);
    assert_request_closed(&sink, &request, "expired");
    assert!(!path.exists());
}

/// A key whose base64 cannot be decoded is refused instead of being shown
/// with a placeholder for confirmation (see the doc comment on
/// `known_hosts::fingerprint`).
#[tokio::test]
async fn tofu_policy_rejects_undecodable_key_instead_of_prompting_with_a_placeholder() {
    let recorded = Arc::new(std::sync::Mutex::new(Vec::new()));
    let p = policy_with(
        "",
        unique_temp_known_hosts_path("undecodable"),
        Arc::new(RecordingSink(recorded.clone())),
        Duration::from_millis(50),
    );
    let accepted = p
        .decide("10.0.9.13", 22, "ssh-ed25519", "!!!not-base64!!!")
        .await;
    assert!(!accepted);
    assert!(
        recorded.lock().unwrap().is_empty(),
        "ein Schluessel ohne anzeigbaren Fingerabdruck darf gar nicht erst zur \
         Bestaetigung angeboten werden"
    );
}

/// `respond_host_key_impl` refuses a `request_id` that was never registered
/// (such as a typo, an outdated client, or a call from another instance).
/// Without this check, the `bool` that `resolve_host_key_request` returns
/// could be ignored silently, and no test would ever notice.
#[test]
fn respond_host_key_impl_returns_an_error_for_an_unknown_request_id() {
    let state = Arc::new(AppState::default());
    let result = respond_host_key_impl(&state, 424242, true);
    assert!(
        result.is_err(),
        "eine nie registrierte request_id darf niemals als Erfolg gelten"
    );
}

/// A request that was already answered must not be resolved a SECOND time:
/// `resolve_host_key_request` removes the entry on the first answer
/// (`HashMap::remove`), and a second call with the same `id` no longer finds
/// it. This covers the same code path that a request long forgotten after
/// its timeout would hit (see the doc comment on `forget_host_key_request`):
/// both remove the same map entry before a second `respond_host_key` call
/// could find it.
#[test]
fn respond_host_key_impl_returns_an_error_when_the_same_request_id_is_answered_twice() {
    let state = Arc::new(AppState::default());
    let control = ConnectControl::default();
    let (id, _rx) = state.register_host_key_request(control.clone(), control.tofu_deadline());

    assert!(
        respond_host_key_impl(&state, id, true).is_ok(),
        "die erste Antwort auf eine wartende Anfrage muss erfolgreich sein"
    );
    let second = respond_host_key_impl(&state, id, true);
    assert!(
        second.is_err(),
        "eine zweite Antwort auf dieselbe, bereits aufgeloeste request_id muss \
         fehlschlagen, nicht stillschweigend erneut erfolgreich sein"
    );
}

fn now_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

/// The overlay must be able to show the time left, so `expires_at_unix_ms`
/// must be roughly `now + prompt_timeout`, measured when the request is made
/// (not, say, when a later answer comes). The request and the waiting policy
/// are polled on the same runtime; no channel receive blocks them.
#[tokio::test]
async fn tofu_policy_sets_the_requests_deadline_to_roughly_now_plus_the_configured_timeout() {
    let timeout = Duration::from_millis(200);
    let (sink, mut requests) = lifecycle_sink();
    let p = policy_with("", unique_temp_known_hosts_path("deadline"), sink, timeout);

    let before_ms = now_unix_ms();
    let mut decision = p.decide("10.0.9.30", 22, "ssh-ed25519", "AAAADEADLINEKEY0");
    let req = prompt_while_pending(&mut decision, &mut requests).await;
    let after_ms = now_unix_ms();

    assert!(
        req.expires_at_unix_ms >= before_ms + timeout.as_millis() as u64,
        "Deadline liegt VOR now+timeout (expires_at_unix_ms={}, \
         before_ms+timeout={}) -- das Overlay wuerde dem Nutzer weniger \
         Zeit anzeigen, als er tatsaechlich hat",
        req.expires_at_unix_ms,
        before_ms + timeout.as_millis() as u64
    );
    assert!(
        req.expires_at_unix_ms <= after_ms + timeout.as_millis() as u64,
        "Deadline liegt unplausibel weit in der Zukunft (expires_at_unix_ms={}, \
         after_ms+timeout={})",
        req.expires_at_unix_ms,
        after_ms + timeout.as_millis() as u64
    );

    assert!(!decision.await);
}

/// A sink that passes requests on through a channel (like `ChannelSink`
/// above) AND also records every `notify_persist_failed` call: for the two
/// tests below, which must show that THIS event fires if and only if
/// saving the key (`known_hosts::append_if_still_unknown`) really fails.
struct ChannelAndPersistFailureSink {
    req_tx: std::sync::mpsc::Sender<HostKeyRequest>,
    persist_failures: Arc<std::sync::Mutex<Vec<(String, u16)>>>,
}
impl HostKeyRequestSink for ChannelAndPersistFailureSink {
    fn request(&self, req: &HostKeyRequest) -> bool {
        self.req_tx.send(req.clone()).is_ok()
    }
    fn notify_persist_failed(&self, host: &str, port: u16, _message: &str) {
        self.persist_failures
            .lock()
            .unwrap()
            .push((host.to_string(), port));
    }
}

/// Puts an empty directory at the known_hosts path for the length of the
/// test, so that saving the key (`known_hosts::append_if_still_unknown`) is
/// sure to fail, for root too, who would simply ignore a read-only bit: the
/// file is read again before the append, and reading a directory fails on
/// every system. A write that fails after a good read is tested in
/// `known_hosts` (`the_confirmed_key_is_appended_only_while_the_file_does_not_know_the_host`).
/// `Drop` removes the directory with `remove_dir`, which deletes only empty
/// directories.
struct KnownHostsDirectoryGuard(PathBuf);
impl KnownHostsDirectoryGuard {
    fn new(path: PathBuf) -> Self {
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for KnownHostsDirectoryGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir(&self.0);
    }
}

/// A key that could not be saved is reported through the sink; the
/// connection the user has already confirmed still goes ahead.
#[tokio::test]
async fn tofu_policy_notifies_the_sink_when_saving_the_key_fails_but_still_accepts_the_connection()
{
    let known_hosts_path = unique_temp_known_hosts_path("persist_fail");
    let _guard = KnownHostsDirectoryGuard::new(known_hosts_path.clone());

    let (req_tx, req_rx) = std::sync::mpsc::channel::<HostKeyRequest>();
    let persist_failures = Arc::new(std::sync::Mutex::new(Vec::new()));
    let state = Arc::new(AppState::default());
    let p = TofuPolicy::new(
        String::new(),
        known_hosts_path,
        state.clone(),
        Arc::new(ChannelAndPersistFailureSink {
            req_tx,
            persist_failures: persist_failures.clone(),
        }),
        Duration::from_secs(5),
    );

    let responder = std::thread::spawn(move || {
        let req = req_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("decide() muss fuer Unknown eine Rueckfrage stellen");
        assert!(respond_host_key_impl(&state, req.request_id, true).is_ok());
    });

    let accepted = p
        .decide("10.0.9.20", 22, "ssh-ed25519", "AAAAPERSISTFAILKEY00")
        .await;
    tokio::task::spawn_blocking(move || responder.join())
        .await
        .unwrap()
        .expect("Antwort-Thread darf nicht paniken");

    assert!(
        accepted,
        "ein Schreibfehlschlag beim Persistieren darf die fuer DIESE \
         Verbindung bereits erteilte Zustimmung nicht rueckwirkend \
         verwerfen (bewusster Kompromiss: die Verbindung bleibt \
         bestehen, nur die Dauerhaftigkeit geht verloren)"
    );
    assert_eq!(
        persist_failures.lock().unwrap().as_slice(),
        &[("10.0.9.20".to_string(), 22)],
        "ein fehlgeschlagenes append_if_still_unknown muss ueber den Sink an die \
         Oberflaeche gemeldet werden -- eine `eprintln!`-Zeile allein \
         sieht in einer gepackten Anwendung niemand, und der Nutzer \
         haelt die naechste, erneute Rueckfrage sonst faelschlich fuer \
         einen Fehler"
    );
}

/// The counterpart of the test above: a key SAVED successfully must NOT
/// fire `notify_persist_failed`. Without this test, an implementation that
/// notifies the sink on EVERY accept, not only on a real failure, would
/// still pass the test above.
#[tokio::test]
async fn tofu_policy_does_not_notify_persist_failure_when_saving_the_key_succeeds() {
    let known_hosts_path = unique_temp_known_hosts_path("persist_ok");
    assert!(!known_hosts_path.exists());

    let (req_tx, req_rx) = std::sync::mpsc::channel::<HostKeyRequest>();
    let persist_failures = Arc::new(std::sync::Mutex::new(Vec::new()));
    let state = Arc::new(AppState::default());
    let p = TofuPolicy::new(
        String::new(),
        known_hosts_path.clone(),
        state.clone(),
        Arc::new(ChannelAndPersistFailureSink {
            req_tx,
            persist_failures: persist_failures.clone(),
        }),
        Duration::from_secs(5),
    );

    let responder = std::thread::spawn(move || {
        let req = req_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("decide() muss fuer Unknown eine Rueckfrage stellen");
        assert!(respond_host_key_impl(&state, req.request_id, true).is_ok());
    });

    let accepted = p
        .decide("10.0.9.21", 22, "ssh-ed25519", "AAAAPERSISTOKKEY")
        .await;
    tokio::task::spawn_blocking(move || responder.join())
        .await
        .unwrap()
        .expect("Antwort-Thread darf nicht paniken");

    assert!(accepted);
    assert!(
        persist_failures.lock().unwrap().is_empty(),
        "ein ERFOLGREICHES append_if_still_unknown darf keinen Persistenzfehler melden"
    );
    let _ = std::fs::remove_file(&known_hosts_path);
}
