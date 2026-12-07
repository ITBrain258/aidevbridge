// Crate name `aidevbridge_lib`, not `aidevbridge` (see common/mod.rs).
use aidevbridge_lib::ssh::AuthError;
use aidevbridge_lib::ssh::AuthMethod;
use aidevbridge_lib::transport::{RusshTransport, Transport};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
mod common;

#[tokio::test]
async fn exec_returns_stdout_and_exit_code() {
    let Some(t) = common::connect_test_host().await else {
        return;
    };
    let r = t.exec("echo hallo; exit 0").await.unwrap();
    assert_eq!(r.stdout.trim(), "hallo");
    assert_eq!(r.code, 0);
    t.dispose().await;
}

#[tokio::test]
async fn nonzero_exit_is_reported_not_swallowed() {
    let Some(t) = common::connect_test_host().await else {
        return;
    };
    let r = t.exec("echo fehler >&2; exit 3").await.unwrap();
    assert_eq!(r.code, 3, "Exit-Code darf nicht verschluckt werden");
    assert!(
        r.stderr.contains("fehler"),
        "stderr muss durchgereicht werden"
    );
    t.dispose().await;
}

#[tokio::test]
async fn rejected_host_key_fails_the_connection() {
    let Some(s) = common::spec() else {
        return;
    };
    let res =
        RusshTransport::connect(&s, Arc::new(common::RejectAll), &common::key_auth_method()).await;
    assert!(
        res.is_err(),
        "Verbindung darf bei abgelehntem Host-Key NICHT zustande kommen (Spec §8.1)"
    );
}

/// A stricter form of the test above: `assert!(res.is_err())` alone is met by
/// ANY connection error, not only by a real refusal of the policy. An
/// unreachable host or a missing key would be an `Err` as well and keep the
/// test green unnoticed, even if `check_server_key` never asked the policy
/// (a wrongly hard-wired `Ok(true)`, say). This test also shows that the
/// refusal really comes from asking the policy.
#[tokio::test]
async fn rejected_host_key_is_actually_consulted_before_failing() {
    let Some(s) = common::spec() else {
        return;
    };
    let called = Arc::new(AtomicBool::new(false));
    let res = RusshTransport::connect(
        &s,
        Arc::new(common::RecordingReject(called.clone())),
        &common::key_auth_method(),
    )
    .await;
    assert!(
        called.load(Ordering::SeqCst),
        "check_server_key hat die Policy nie befragt -- ein Fehlschlag aus \
         anderem Grund waere sonst nicht von einer echten Ablehnung zu \
         unterscheiden (Spec §8.1)"
    );
    assert!(
        res.is_err(),
        "Verbindung darf bei abgelehntem Host-Key NICHT zustande kommen (Spec §8.1)"
    );
}

/// After the exec request, the channel's stdin must be closed with EOF.
/// Otherwise a command that reads stdin (`cat`) blocks: the server sends
/// neither `Eof` nor `ExitStatus` nor `Close`, and the keepalive sees nothing
/// wrong. Only the exec deadline (`DEFAULT_EXEC_DEADLINE`, 15 s) would end
/// it, as an error. The 10 s `timeout` makes such a regression fail here
/// first, with a message that names the cause.
#[tokio::test]
async fn exec_sends_eof_so_stdin_reading_commands_do_not_hang() {
    let Some(t) = common::connect_test_host().await else {
        return;
    };
    let outcome = tokio::time::timeout(Duration::from_secs(10), t.exec("cat; exit 7")).await;
    let r = outcome
        .expect("exec() ist haengengeblieben -- fehlt `ch.eof()` nach `ch.exec()`?")
        .unwrap();
    assert_eq!(r.code, 7, "cat muss durch EOF sofort beendet werden");
    t.dispose().await;
}

/// A remote process killed by a signal sends NO `ExitStatus` (RFC 4254), only
/// `ChannelMsg::ExitSignal`. Seen against a test VM: `sh -c 'kill -TERM $$'`
/// gives `ExitSignal { signal_name: TERM, .. }` and no `ExitStatus` at all.
/// Expected is the POSIX convention `128 + signal number` (TERM = 15 on
/// Linux), the same that `$?` shows in bash after a death by signal.
///
/// Without the `ExitSignal` arm in `ExecOutput::record`, the command would
/// have no exit status, and `exec` would fail with an unknown outcome
/// (`ExecReason::MissingExitStatus`) although the process is known to have
/// died without success.
#[tokio::test]
async fn exec_reports_a_nonzero_code_when_the_remote_process_dies_by_signal() {
    let Some(t) = common::connect_test_host().await else {
        return;
    };
    let r = t.exec("sh -c 'kill -TERM $$'").await.unwrap();
    assert_eq!(
        r.code, 143,
        "SIGTERM-Tod muss als 128+15=143 gemeldet werden, nicht als Erfolg (0)"
    );
    t.dispose().await;
}

/// Shows that the exact `AuthError` variant survives the `anyhow` error of
/// `RusshTransport::connect`: `auth_error_message` in `commands.rs` finds it
/// there with `downcast_ref` and shows the user its message.
#[tokio::test]
async fn key_auth_error_survives_the_anyhow_boundary() {
    let Some(mut s) = common::spec() else {
        return;
    };
    s.user = "irrelevant-fuer-diesen-test".into();
    let bad_method = AuthMethod::Key {
        path: std::path::PathBuf::from("/nonexistent/path/id_ed25519"),
        passphrase: None,
    };
    // `RusshTransport` does not implement `Debug`, hence no
    // `.expect_err(...)`: that would need `T: Debug` for the `Ok` case, which
    // never happens here.
    let err = match RusshTransport::connect(&s, Arc::new(common::AcceptAll), &bad_method).await {
        Ok(_) => panic!("nicht vorhandener Schluesselpfad muss fehlschlagen"),
        Err(e) => e,
    };
    let auth_err = err
        .downcast_ref::<AuthError>()
        .unwrap_or_else(|| panic!("kein AuthError in der Fehlerkette: {err:#}"));
    assert!(
        matches!(auth_err, AuthError::KeyUnreadable(_)),
        "erwartet KeyUnreadable, war {auth_err:?}"
    );
}

/// With `hash_alg = None`, every RSA key would sign as `ssh-rsa`/SHA-1, which
/// OpenSSH refuses from 8.8 on; the test means something only against such a
/// host. Without `choose_rsa_hash` in the sign-in path this test fails: the
/// server refuses the sign-in. See `common::rsa_key_path` for setting up the
/// test key.
#[tokio::test]
async fn rsa_key_authenticates_against_openssh_8_8_or_newer() {
    let Some(spec) = common::spec() else {
        return;
    };
    let Some(path) = common::rsa_key_path() else {
        eprintln!("SKIP: AIDEVBRIDGE_TEST_RSA_KEY nicht gesetzt");
        return;
    };
    let method = AuthMethod::Key {
        path,
        passphrase: None,
    };
    let t = RusshTransport::connect(&spec, Arc::new(common::AcceptAll), &method).await;
    assert!(
        t.is_ok(),
        "RSA-Schluessel muss mit SHA-2 signiert werden: {:?}",
        t.err()
    );
}
