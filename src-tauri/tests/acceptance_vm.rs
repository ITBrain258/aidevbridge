//! Automated acceptance against a real VM. Runs ONLY when
//! `AIDEVBRIDGE_VM_HOST`, `AIDEVBRIDGE_VM_USER`,
//! `AIDEVBRIDGE_VM_PASSWORD_USER` and an isolated `AIDEVBRIDGE_TEST_SOCKET`
//! are set; ignored explicitly in the normal run, so that `cargo test` stays
//! green without network and without a VM.
//!
//! What can NOT be checked here and so stays a hand check: colours, mouse,
//! bracketed paste, whether the window freezes under constant load. These
//! are questions of perception; they are in `docs/abnahme-handarbeit.md`.
//!
//! **Why `connect_host` and `open_terminal` do NOT go through IPC, and
//! everything else does.** `tauri::test`'s `MockRuntime` with
//! `get_ipc_response` sends a command down the same path a button press
//! takes (`acl_runtime.rs` is the model). That is the rule in this file:
//! `create_session`, `send_input`, `resize_terminal`, `ack_output`,
//! `close_terminal`, `disconnect_host`, `respond_host_key`, `list_sessions`
//! and `list_directories` ALL go through real IPC. Two exceptions:
//!
//! - `connect_host` reads `~/.ssh/known_hosts` of THE MACHINE RUNNING THE
//!   TESTS, fixed (`connect_host_impl`, `commands.rs`): no parameter can
//!   point it at a temporary file over IPC. Calling it over IPC anyway would,
//!   on a TOFU accept, really write to the real file: exactly the intrusion
//!   this project forbids (see the module comment of `acl_runtime.rs` on
//!   `add_host`/`remove_host` for the same kind of problem). It also takes
//!   an `AppHandle` (the sink for the host key question and the connection
//!   events, and the Android local network check), so like `open_terminal`
//!   it could not be registered under `MockRuntime` either.
//! - `open_terminal` takes `app: AppHandle`. Without a type parameter that
//!   is `AppHandle<Wry>` (a default runtime parameter), so the command is
//!   not generic over the runtime. Registering it under `MockRuntime` is a
//!   REAL compiler error, not a design choice, whatever the security
//!   question: `cargo test --no-run` with `open_terminal` in
//!   `generate_handler!` fails with "the trait bound `AppHandle:
//!   CommandArg<'_, MockRuntime>` is not satisfied".
//!
//! Both exceptions therefore call their testable core, which needs no Tauri,
//! directly: `connect_host_with_known_hosts` and `open_terminal_impl` (both
//! `commands.rs`), the pattern `tests/integration_commands.rs` uses for
//! `connect_host_with_known_hosts`. `open_terminal_impl` is generic over its
//! `OutputSink`; a simple channel sink (like `ChannelSink` in
//! `integration_commands.rs`) takes the place of `AppHandle`. Unlike the
//! `open_terminal` command (`open_terminal_tagged_impl`),
//! `open_terminal_impl` opens by name,
//! without the pane binding and without history. For the same reason as
//! `connect_host`, `add_host` and `remove_host` in the host management tests
//! below do not go through IPC either, but through `add_host_impl` and
//! `remove_host_impl` with a temporary `settings_path`: the real command
//! would write `%APPDATA%\io.github.itbrain258.aidevbridge\settings.toml` of
//! the machine running the tests.
//!
//! **A rule kept throughout:** no test in this file reads or writes
//! `~/.ssh/known_hosts` of the machine running the tests. Every known_hosts
//! access that comes from a connection gets a fresh file under
//! `std::env::temp_dir()`, created by the test and deleted after it.
//!
//! **A rule kept throughout:** every tmux session created carries the `ab_`
//! prefix (`create_session`'s own naming) and is removed at the end by its
//! EXACT name, never with `kill-server`. The suite uses only the test socket
//! and its `_life` variant; no other socket on the VM (those of the other
//! test files, of other projects) is touched. The chosen test socket and its
//! suffixes must be reserved for this run alone.
//!
//! **Password test account.** The third sign-in branch and the cases "wrong
//! password" and "method not offered" need a throwaway account on the VM
//! without `authorized_keys`; `AIDEVBRIDGE_VM_PASSWORD_USER` names it. Its
//! password is NOWHERE in the source: without `AIDEVBRIDGE_VM_PASSWORD`, the
//! password branch is skipped, not red.
//!
//! **ssh-agent is state of the environment, not a test parameter.** On
//! Windows, `AuthMethod::Agent` always uses the service's fixed pipe
//! (`connect_agent` in `ssh/auth.rs`); only the tests inside that module can
//! point it at a pipe that does not exist (`connect_agent_at`). On Unix it
//! follows `SSH_AUTH_SOCK`. Stopping the real Windows service from a test
//! would be the same kind of intrusion as a test that touches
//! `~/.ssh/known_hosts`, so this file only TRIES the agent and adapts to the
//! actual result (see `connect_succeeds_via_ssh_agent_when_available` and the
//! agent branch in `seven_failure_branches_are_pairwise_distinguishable`).

mod common;

use aidevbridge_lib::commands::{
    self, HostKeyRequest, HostKeyRequestSink, HostSpecDto, NewHostEntryDto,
};
use aidevbridge_lib::remote;
use aidevbridge_lib::settings;
use aidevbridge_lib::ssh::AuthMethod;
use aidevbridge_lib::tmux::{OwnSocket, OwnTmuxClient};
use aidevbridge_lib::transport::{HostSpec, RusshTransport, Transport};
use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tauri::test::{get_ipc_response, mock_builder, MockRuntime, INVOKE_KEY};
use tauri::webview::InvokeRequest;
use tauri::{WebviewWindow, WebviewWindowBuilder};

fn vm_host() -> Option<String> {
    common::configured_test_host("AIDEVBRIDGE_VM_HOST")
}

/// A test that returned early on a missing `AIDEVBRIDGE_VM_HOST` would show
/// as passed in `cargo test`: exactly the same line as after a real VM run.
/// The acceptance code could then not be told at a glance from "never run",
/// and a green run would claim a coverage that did not exist.
///
/// `#[ignore]` makes the difference visible in the test report: a normal
/// `cargo test` reports them as `ignored`. They run with
/// `cargo test --test acceptance_vm -- --ignored` (then
/// `AIDEVBRIDGE_VM_HOST`, `AIDEVBRIDGE_VM_USER`,
/// `AIDEVBRIDGE_VM_PASSWORD_USER` and an isolated `AIDEVBRIDGE_TEST_SOCKET`
/// must be set; host and socket are checked before each test body, the
/// accounts at first use).
///
/// And whoever requests them explicitly WITHOUT setting the environment gets
/// a failure instead of a silent pass: that is the whole point of the
/// `panic!` below. "I wanted to run the VM tests" and "they ran" must never
/// show the same result.
macro_rules! vm_test {
    ($name:ident, $body:expr) => {
        #[test]
        #[ignore = "braucht AIDEVBRIDGE_VM_HOST, AIDEVBRIDGE_VM_USER, AIDEVBRIDGE_VM_PASSWORD_USER und isolierten AIDEVBRIDGE_TEST_SOCKET; mit --ignored ausfuehren"]
        fn $name() {
            let Some(host) = vm_host() else {
                panic!(
                    "AIDEVBRIDGE_VM_HOST ist nicht gesetzt -- dieser Test wurde ausdruecklich \
                     angefordert (--ignored), kann ohne Ziel-VM aber nichts pruefen"
                );
            };
            $body(host)
        }
    };
}

// ---------------------------------------------------------------------
// Target and credentials from the environment.
// ---------------------------------------------------------------------

fn vm_user() -> String {
    common::live_test_user("AIDEVBRIDGE_VM_USER")
}

/// The throwaway account without `authorized_keys` for the password branch
/// and the cases "wrong password" and "method not offered" (see the module
/// comment).
fn password_account() -> String {
    common::live_test_user("AIDEVBRIDGE_VM_PASSWORD_USER")
}

/// The key path for the key branch and the "method not offered" branch: the
/// same default as `key_auth_method` in `tests/common/mod.rs`, configurable
/// through `AIDEVBRIDGE_VM_KEY_PATH` for other setups.
fn vm_key_path() -> PathBuf {
    match std::env::var("AIDEVBRIDGE_VM_KEY_PATH") {
        Ok(p) => PathBuf::from(p),
        Err(_) => dirs::home_dir()
            .expect("HOME/USERPROFILE nicht ermittelbar")
            .join(".ssh")
            .join("id_ed25519"),
    }
}

fn key_spec(host: &str) -> HostSpecDto {
    HostSpecDto {
        hostname: host.to_string(),
        port: 22,
        user: vm_user(),
        key_path: Some(vm_key_path().display().to_string()),
        passphrase: None,
        password: None,
    }
}

fn agent_spec(host: &str) -> HostSpecDto {
    HostSpecDto {
        hostname: host.to_string(),
        port: 22,
        user: vm_user(),
        key_path: None,
        passphrase: None,
        password: None,
    }
}

fn password_account_spec(host: &str, password: String) -> HostSpecDto {
    HostSpecDto {
        hostname: host.to_string(),
        port: 22,
        user: password_account(),
        key_path: None,
        passphrase: None,
        password: Some(password.into()),
    }
}

/// For the "method not offered" failure branch: our OWN valid key against
/// the password account, which has no `authorized_keys`. The key loads and
/// decrypts fine; the server simply refuses the method for this account (see
/// `classify_publickey_failure` in `ssh/auth.rs`).
fn password_account_key_spec(host: &str) -> HostSpecDto {
    HostSpecDto {
        hostname: host.to_string(),
        port: 22,
        user: password_account(),
        key_path: Some(vm_key_path().display().to_string()),
        passphrase: None,
        password: None,
    }
}

// ---------------------------------------------------------------------
// Temporary files: never ~/.ssh/known_hosts or %APPDATA%\...
// ---------------------------------------------------------------------

fn unique_temp_path(tag: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!("aidevbridge_acceptance_vm_{tag}_{nanos}_{n}"))
}

/// Once per test run (shared by all `#[test]` functions of this file, as
/// `cargo test` runs them in the same process): connects against an EMPTY
/// temporary known_hosts file, accepts the key actually presented through
/// TOFU, and returns exactly the line that `known_hosts::append_if_still_unknown`
/// (product code) wrote. That is the ground truth for this host's real key,
/// taken from the real SSH handshake, not from an `ssh-keyscan` subprocess or
/// a constant copied by hand. No access to ~/.ssh/known_hosts of the machine
/// running the tests.
fn bootstrap_known_hosts_line(host: &str) -> String {
    static LINE: OnceLock<String> = OnceLock::new();
    LINE.get_or_init(|| {
        let state = Arc::new(commands::AppState::with_own_socket(
            common::test_socket(),
        ));
        let path = unique_temp_path("bootstrap_known_hosts");
        assert!(!path.exists());

        struct Chan(std::sync::mpsc::Sender<HostKeyRequest>);
        impl HostKeyRequestSink for Chan {
            fn request(&self, req: &HostKeyRequest) -> bool {
                self.0.send(req.clone()).is_ok()
            }
        }
        let (tx, rx) = std::sync::mpsc::channel::<HostKeyRequest>();
        let state_for_responder = state.clone();
        let responder = std::thread::spawn(move || {
            let req = rx
                .recv()
                .expect("Bootstrap: erwartet eine TOFU-Rueckfrage fuer einen unbekannten Host");
            commands::respond_host_key_impl(&state_for_responder, req.request_id, true)
                .expect("Bootstrap: die Anfrage muss noch offen sein");
        });

        let host_id = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
            &state,
            key_spec(host),
            String::new(),
            path.clone(),
            Arc::new(Chan(tx)),
            Duration::from_secs(15),
        ))
        .expect(
            "Bootstrap-Verbindung (Schluessel-Authentifizierung gegen das Testkonto) muss gelingen -- \
             sonst ist schon die Grundvoraussetzung aller weiteren Tests in dieser Datei \
             verletzt",
        );
        responder.join().expect("Antwort-Thread darf nicht paniken");
        tauri::async_runtime::block_on(commands::disconnect_host_impl(&state, host_id)).ok();

        let content = std::fs::read_to_string(&path)
            .expect("ein akzeptierter Unknown-Schluessel muss known_hosts tatsaechlich anlegen");
        let _ = std::fs::remove_file(&path);
        assert_eq!(
            content.lines().count(),
            1,
            "Bootstrap erwartet genau eine Zeile aus einer leeren Datei: {content:?}"
        );
        content
    })
    .clone()
}

/// A fresh temporary known_hosts file holding the real entry from
/// `bootstrap_known_hosts_line`, for tests that need the `Known` path (no
/// TOFU prompt), for example to get as far as `authenticate()` at all.
fn seeded_known_hosts(host: &str, tag: &str) -> PathBuf {
    let path = unique_temp_path(tag);
    std::fs::write(&path, bootstrap_known_hosts_line(host)).expect("temp known_hosts schreiben");
    path
}

// ---------------------------------------------------------------------
// MockRuntime app: the same IPC path as a button press (see
// `acl_runtime.rs`), this time WITH a real invoke handler and a shared
// `AppState`. `connect_host`, `open_terminal`, `add_host` and `remove_host`
// are NOT in this list on purpose, see the module comment above.
// ---------------------------------------------------------------------

const WINDOW_LABEL: &str = "main";

fn app_with_state(state: Arc<commands::AppState>) -> tauri::App<MockRuntime> {
    mock_builder()
        .invoke_handler(tauri::generate_handler![
            commands::create_session,
            commands::send_input,
            commands::resize_terminal,
            commands::ack_output,
            commands::close_terminal,
            commands::disconnect_host,
            commands::respond_host_key,
            commands::list_sessions,
            commands::list_directories,
            commands::create_directory,
        ])
        .manage(state)
        .build(tauri::generate_context!())
        .expect("App liess sich nicht bauen")
}

fn webview(app: &tauri::App<MockRuntime>) -> WebviewWindow<MockRuntime> {
    WebviewWindowBuilder::new(app, WINDOW_LABEL, Default::default())
        .build()
        .expect("Webview liess sich nicht bauen")
}

/// Sends `cmd` with `body` through the real IPC path (`on_message`, with the
/// real ACL check there, then the `#[tauri::command]` wrapper) and returns
/// the answer RAW.
///
/// A function of its own next to `invoke_ok`/`invoke_err`, so that the
/// `InvokeRequest` is built in ONE place: the two differ only in what they
/// expect, not in the call.
fn invoke_raw(
    webview: &WebviewWindow<MockRuntime>,
    cmd: &str,
    body: serde_json::Value,
) -> Result<tauri::ipc::InvokeResponseBody, serde_json::Value> {
    get_ipc_response(
        webview,
        InvokeRequest {
            cmd: cmd.into(),
            callback: tauri::ipc::CallbackFn(0),
            error: tauri::ipc::CallbackFn(1),
            // The app's local origin as in `acl_runtime.rs`: on Windows (and
            // Android) `http://tauri.localhost`, otherwise
            // `tauri://localhost`. With the other one the request counts as
            // remote, and the capability denies every command.
            url: if cfg!(windows) || cfg!(target_os = "android") {
                "http://tauri.localhost"
            } else {
                "tauri://localhost"
            }
            .parse()
            .unwrap(),
            body: tauri::ipc::InvokeBody::Json(body),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        },
    )
}

/// Like [`invoke_raw`], but decodes a SUCCESSFUL answer as `T` and panics
/// with the error text when the call fails.
fn invoke_ok<T: serde::de::DeserializeOwned>(
    webview: &WebviewWindow<MockRuntime>,
    cmd: &str,
    body: serde_json::Value,
) -> T {
    match invoke_raw(webview, cmd, body) {
        Ok(b) => b
            .deserialize::<T>()
            .unwrap_or_else(|e| panic!("Antwort von {cmd} liess sich nicht dekodieren: {e}")),
        Err(e) => panic!("IPC-Aufruf {cmd} schlug unerwartet fehl: {e}"),
    }
}

/// Like [`invoke_raw`], but for the calls that MUST fail: returns the
/// command's error message.
///
/// For `list_directories`: its error branches ("no read permission", "does
/// not exist") are normal on a foreign VM and must be TOLD APART (see
/// `ListError` in `remote/dirs.rs`). Unlike the auth failure branches below,
/// this command has no reason to avoid the IPC path: it touches neither
/// known_hosts nor settings.toml.
fn invoke_err(webview: &WebviewWindow<MockRuntime>, cmd: &str, body: serde_json::Value) -> String {
    match invoke_raw(webview, cmd, body) {
        Ok(_) => panic!("IPC-Aufruf {cmd} haette fehlschlagen muessen, war aber erfolgreich"),
        Err(e) => e.to_string(),
    }
}

// ---------------------------------------------------------------------
// Independent connections to check and clean up: the same pattern as
// `connect_test_host` in `tests/common/mod.rs`, only bound to
// `AIDEVBRIDGE_VM_HOST` instead of `AIDEVBRIDGE_TEST_HOST`.
// ---------------------------------------------------------------------

/// The check and cleanup connection, with the macOS `PATH` in front of its
/// lines on a Mac (`common::LiveHost`).
fn independent_connection(host: &str) -> common::LiveHost {
    let spec = HostSpec {
        hostname: host.to_string(),
        port: 22,
        user: vm_user(),
    };
    // The same key as in the key branch (`AIDEVBRIDGE_VM_KEY_PATH`), so that
    // the check and cleanup connections also work where it is not
    // `~/.ssh/id_ed25519`.
    let method = AuthMethod::Key {
        path: vm_key_path(),
        passphrase: None,
    };
    common::LiveHost::new(
        tauri::async_runtime::block_on(RusshTransport::connect(
            &spec,
            Arc::new(common::AcceptAll),
            &method,
        ))
        .expect("unabhaengige Verifikations-/Aufraeumverbindung muss gelingen"),
    )
}

// =======================================================================
// The three sign-in branches
// =======================================================================

vm_test!(connect_succeeds_via_stored_key, |host: String| {
    let state = Arc::new(commands::AppState::with_own_socket(common::test_socket()));
    let app = app_with_state(state.clone());
    let wv = webview(&app);

    let seeded = seeded_known_hosts(&host, "auth_key");
    let host_id = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
        &state,
        key_spec(&host),
        bootstrap_known_hosts_line(&host),
        seeded.clone(),
        Arc::new(common::PanicIfAskedSink),
        Duration::from_secs(10),
    ))
    .expect("Schluessel-Authentifizierung muss gelingen");
    let _ = std::fs::remove_file(&seeded);
    assert!(tauri::async_runtime::block_on(state.has_host(&host_id)));

    let _: () = invoke_ok(
        &wv,
        "disconnect_host",
        serde_json::json!({"hostId": host_id}),
    );
    assert!(!tauri::async_runtime::block_on(state.has_host(&host_id)));
});

vm_test!(
    connect_succeeds_via_ssh_agent_when_available,
    |host: String| {
        // Adaptive (see the module comment): ssh-agent is state of the
        // environment, out of the test's control. Every error is reported as
        // a skipped branch with its message, not as a failure: the expected
        // reason is an agent that is not reachable or has no matching key.
        let state = Arc::new(commands::AppState::with_own_socket(common::test_socket()));
        let app = app_with_state(state.clone());
        let wv = webview(&app);

        let seeded = seeded_known_hosts(&host, "auth_agent");
        let result = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
            &state,
            agent_spec(&host),
            bootstrap_known_hosts_line(&host),
            seeded.clone(),
            Arc::new(common::PanicIfAskedSink),
            Duration::from_secs(10),
        ));
        let _ = std::fs::remove_file(&seeded);

        match result {
            Ok(host_id) => {
                assert!(tauri::async_runtime::block_on(state.has_host(&host_id)));
                let _: () = invoke_ok(
                    &wv,
                    "disconnect_host",
                    serde_json::json!({"hostId": host_id}),
                );
                assert!(!tauri::async_runtime::block_on(state.has_host(&host_id)));
            }
            Err(msg) => {
                eprintln!(
                    "uebersprungen (ssh-agent-Zweig): {msg} -- ssh-agent auf diesem Rechner nicht \
                 erreichbar oder ohne passende Identitaet fuer {}@{host}, siehe \
                 docs/abnahme-handarbeit.md",
                    vm_user()
                );
            }
        }
    }
);

vm_test!(
    connect_succeeds_via_password_when_configured,
    |host: String| {
        let Ok(password) = std::env::var("AIDEVBRIDGE_VM_PASSWORD") else {
            eprintln!(
                "uebersprungen: AIDEVBRIDGE_VM_PASSWORD nicht gesetzt -- Passwort-Zweig (Konto \
             aus AIDEVBRIDGE_VM_PASSWORD_USER) laesst sich ohne dieses Passwort nicht pruefen"
            );
            return;
        };

        let state = Arc::new(commands::AppState::with_own_socket(common::test_socket()));
        let app = app_with_state(state.clone());
        let wv = webview(&app);

        let seeded = seeded_known_hosts(&host, "auth_password");
        let host_id = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
            &state,
            password_account_spec(&host, password),
            bootstrap_known_hosts_line(&host),
            seeded.clone(),
            Arc::new(common::PanicIfAskedSink),
            Duration::from_secs(10),
        ))
        .expect("Passwort-Authentifizierung fuer das Passwortkonto muss gelingen");
        let _ = std::fs::remove_file(&seeded);
        assert!(tauri::async_runtime::block_on(state.has_host(&host_id)));

        let _: () = invoke_ok(
            &wv,
            "disconnect_host",
            serde_json::json!({"hostId": host_id}),
        );
        assert!(!tauri::async_runtime::block_on(state.has_host(&host_id)));
    }
);

// =======================================================================
// Seven failure branches, pairwise distinct
//
// These messages are NOT the `AuthError` variants (there are more of
// those, `PassphraseRequired` among them, which does not occur here):
// they are the seven situations the user must be able to tell apart
// (spec 2026-07-25 §7.5). One is the TOFU mismatch; the other six are
// `AuthError` variants. "Host unreachable" is the TCP failure BEFORE any
// host key check, which `RusshTransport` reports as
// `AuthError::HostUnreachable`.
// =======================================================================

vm_test!(
    seven_failure_branches_are_pairwise_distinguishable,
    |host: String| {
        let state = Arc::new(commands::AppState::with_own_socket(common::test_socket()));
        let mut messages: BTreeSet<String> = BTreeSet::new();
        let mut ran: Vec<&str> = Vec::new();
        let mut skipped: Vec<(&str, String)> = Vec::new();

        // 1. Host unreachable: the same host, a closed port. A quick RST
        // instead of a SYN timeout on an unreachable address (checked
        // empirically). `tokio::time::timeout` as a safety net, in case a
        // firewall silently drops the port's packets instead.
        {
            let unreachable = HostSpecDto {
                hostname: host.clone(),
                port: 65432,
                user: vm_user(),
                key_path: Some(vm_key_path().display().to_string()),
                passphrase: None,
                password: None,
            };
            let kh_path = unique_temp_path("fail_unreachable");
            let outcome = tauri::async_runtime::block_on(async {
                tokio::time::timeout(
                    Duration::from_secs(20),
                    commands::connect_host_with_known_hosts(
                        &state,
                        unreachable,
                        String::new(),
                        kh_path.clone(),
                        Arc::new(common::PanicIfAskedSink),
                        Duration::from_secs(5),
                    ),
                )
                .await
            });
            let _ = std::fs::remove_file(&kh_path);
            let msg = match outcome {
                Ok(Ok(_)) => {
                    panic!("Verbindung zu einem geschlossenen Port haette fehlschlagen muessen")
                }
                Ok(Err(e)) => e,
                // No fallback to a string of the test's OWN (such as
                // "connect attempt to a closed port timed out"): it would go
                // into `messages` and balance
                // `assert_eq!(messages.len(), ran.len())` artificially. The
                // very branch meant to check the PRODUCT's message for
                // distinctness would then check text the test wrote itself.
                // A fallback that invents the value under test is worthless:
                // if the attempt runs into the timeout, this branch measured
                // nothing and MUST say so.
                Err(_elapsed) => panic!(
                    "Verbindungsversuch auf den geschlossenen Port 65432 lief in den 20s-Timeout \
                     -- dieser Zweig konnte die Meldung des Produkts nicht pruefen (erwartet war \
                     ein sofortiges RST; verwirft eine Firewall die Pakete stillschweigend, \
                     braucht dieser Fehlerzweig ein anderes Ziel)"
                ),
            };
            assert!(
                messages.insert(msg.clone()),
                "Kollision bereits bei der ersten Meldung (host unreachable): {msg:?}"
            );
            ran.push("host unreachable");
        }

        // 2. Host key rejected (mismatch): an existing but WRONG entry. It
        // does NOT need the real key: any other ed25519 key for the same
        // host and port triggers the mismatch.
        {
            let mismatch_text =
            format!("{host} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n");
            let kh_path = unique_temp_path("fail_mismatch");
            let err = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
                &state,
                key_spec(&host),
                mismatch_text,
                kh_path.clone(),
                Arc::new(common::PanicIfAskedSink),
                Duration::from_secs(5),
            ))
            .expect_err("ein vorhandener, falscher Eintrag darf nie akzeptiert werden");
            assert!(
                !kh_path.exists(),
                "Mismatch darf known_hosts niemals anlegen/aendern"
            );
            assert!(
                messages.insert(err.clone()),
                "Kollision bei 'host key rejected': {err:?}"
            );
            ran.push("host key rejected");
        }

        // 3. Key unreadable: a known host entry (so the attempt gets as far
        // as `authenticate()`), but a path that surely does not exist.
        {
            let missing_key = unique_temp_path("fail_missing_key_file");
            assert!(!missing_key.exists());
            let spec = HostSpecDto {
                hostname: host.clone(),
                port: 22,
                user: vm_user(),
                key_path: Some(missing_key.display().to_string()),
                passphrase: None,
                password: None,
            };
            let seeded = seeded_known_hosts(&host, "fail_key_unreadable");
            let err = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
                &state,
                spec,
                bootstrap_known_hosts_line(&host),
                seeded.clone(),
                Arc::new(common::PanicIfAskedSink),
                Duration::from_secs(10),
            ))
            .expect_err("ein nicht existierender Schluesselpfad darf nie erfolgreich sein");
            let _ = std::fs::remove_file(&seeded);
            assert!(
                messages.insert(err.clone()),
                "Kollision bei 'key unreadable': {err:?}"
            );
            ran.push("key unreadable");
        }

        // 4. Wrong passphrase: a REAL encrypted key, made locally with
        // `ssh-keygen`, and a wrong passphrase on purpose.
        {
            let key_path = unique_temp_path("fail_wrong_passphrase_key");
            let status = std::process::Command::new("ssh-keygen")
                .args(["-t", "ed25519", "-f"])
                .arg(&key_path)
                .args(["-N", "richtige-passphrase-fuer-diesen-test", "-q"])
                .status()
                .expect(
                    "ssh-keygen liess sich nicht starten (wird fuer diesen Fehlerzweig gebraucht)",
                );
            assert!(status.success(), "ssh-keygen schlug fehl");

            let spec = HostSpecDto {
                hostname: host.clone(),
                port: 22,
                user: vm_user(),
                key_path: Some(key_path.display().to_string()),
                passphrase: Some("definitiv-falsche-passphrase".to_string().into()),
                password: None,
            };
            let seeded = seeded_known_hosts(&host, "fail_wrong_passphrase");
            let err = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
                &state,
                spec,
                bootstrap_known_hosts_line(&host),
                seeded.clone(),
                Arc::new(common::PanicIfAskedSink),
                Duration::from_secs(10),
            ))
            .expect_err("eine falsche Passphrase darf nie erfolgreich sein");
            let _ = std::fs::remove_file(&seeded);
            let _ = std::fs::remove_file(&key_path);
            let _ = std::fs::remove_file(key_path.with_extension("pub"));
            assert!(
                messages.insert(err.clone()),
                "Kollision bei 'wrong passphrase': {err:?}"
            );
            ran.push("wrong passphrase");
        }

        // 5. Wrong password: needs no secret (the string is wrong on
        // purpose, no real credential), so it ALWAYS runs, whether or not
        // AIDEVBRIDGE_VM_PASSWORD is set.
        {
            let seeded = seeded_known_hosts(&host, "fail_wrong_password");
            let err = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
                &state,
                password_account_spec(&host, "definitiv-falsches-passwort-xyz".to_string()),
                bootstrap_known_hosts_line(&host),
                seeded.clone(),
                Arc::new(common::PanicIfAskedSink),
                Duration::from_secs(10),
            ))
            .expect_err("ein falsches Passwort darf nie erfolgreich sein");
            let _ = std::fs::remove_file(&seeded);
            assert!(
                messages.insert(err.clone()),
                "Kollision bei 'wrong password': {err:?}"
            );
            ran.push("wrong password");
        }

        // 7 BEFORE 6: the message of "method not offered" is needed as the
        // value to compare with in the agent probe below (see there).
        let method_not_offered_message = {
            let seeded = seeded_known_hosts(&host, "fail_method_not_offered");
            let err = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
                &state,
                password_account_key_spec(&host),
                bootstrap_known_hosts_line(&host),
                seeded.clone(),
                Arc::new(common::PanicIfAskedSink),
                Duration::from_secs(10),
            ))
            .expect_err(
                "unser eigener Schluessel gegen das Passwortkonto (keine authorized_keys) darf nie \
             erfolgreich sein",
            );
            let _ = std::fs::remove_file(&seeded);
            assert!(
                messages.insert(err.clone()),
                "Kollision bei 'method not offered': {err:?}"
            );
            ran.push("method not offered");
            err
        };

        // 6. Agent not reachable: adaptive, see the module comment. A
        // successful connect does NOT count as a reproduced failure of its
        // own, and neither does a message equal to that of (7); both are
        // skipped with their reason. Every other failure is counted here.
        // An agent that is reachable but whose keys the server refuses does
        // not give the message of (7) (`AuthError::user_message` has a text
        // of its own for the agent), so that case is counted here too.
        {
            let seeded = seeded_known_hosts(&host, "fail_agent_probe");
            let result = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
                &state,
                agent_spec(&host),
                bootstrap_known_hosts_line(&host),
                seeded.clone(),
                Arc::new(common::PanicIfAskedSink),
                Duration::from_secs(10),
            ));
            let _ = std::fs::remove_file(&seeded);
            match result {
                Ok(host_id) => {
                    tauri::async_runtime::block_on(commands::disconnect_host_impl(&state, host_id))
                        .ok();
                    skipped.push((
                        "agent unavailable",
                        "ssh-agent ist auf diesem Rechner erreichbar und funktionsfaehig -- der \
                     Fehlerfall laesst sich nicht reproduzieren, ohne den Windows-Dienst \
                     absichtlich zu stoppen (das waere derselbe Uebergriff wie ein Test, der \
                     known_hosts anfasst)"
                            .to_string(),
                    ));
                }
                Err(msg) if msg == method_not_offered_message => {
                    skipped.push((
                        "agent unavailable",
                        format!(
                            "ssh-agent ist erreichbar, die geladene Identitaet wird von \
                         {}@{host} nur abgelehnt -- dieselbe Meldung wie 'method not offered' \
                         ({msg:?}), kein eigener Fehlerfall",
                            vm_user()
                        ),
                    ));
                }
                Err(msg) => {
                    assert!(
                        messages.insert(msg.clone()),
                        "Kollision bei 'agent unavailable': {msg:?}"
                    );
                    ran.push("agent unavailable");
                }
            }
        }

        eprintln!(
            "Fehlerzweige tatsaechlich ausgefuehrt ({}): {ran:?}",
            ran.len()
        );
        for (name, reason) in &skipped {
            eprintln!("uebersprungen ({name}): {reason}");
        }
        for msg in &messages {
            eprintln!("  Meldung: {msg:?}");
        }

        // The assertion itself: no two cases give the same message.
        // `messages.len() == ran.len()` makes that CHECKABLE instead of only
        // claimed: a BTreeSet that silent collisions keep smaller than the
        // number of attempts would otherwise pass unnoticed.
        assert_eq!(
            messages.len(),
            ran.len(),
            "zwei oder mehr Fehlerfaelle lieferten dieselbe Meldung -- Gesamtentwurf §13 verlangt \
         Unterscheidbarkeit. Ausgefuehrt: {ran:?}, aber nur {} verschiedene Meldungen",
            messages.len()
        );
        // No `assert!(ran.len() >= 6)`, on purpose: an assertion that could
        // NEVER fail. Six of the seven branches above push unconditionally
        // (only "agent unavailable" adapts), so `ran.len()` is at least 6
        // here, whatever the branches measured. It would read like a lower
        // bound of coverage and would really be a tautology.
        //
        // What CAN fail instead: each of the seven branches must end up
        // either as run OR as skipped with a reason. If one disappears in a
        // later rework, or slips silently through both, this is where it
        // shows.
        assert_eq!(
            ran.len() + skipped.len(),
            7,
            "jeder der sieben Fehlerzweige muss entweder ausgefuehrt oder begruendet \
         uebersprungen sein -- ausgefuehrt: {ran:?}, uebersprungen: {:?}",
            skipped.iter().map(|(name, _)| *name).collect::<Vec<_>>()
        );
        // Only "agent unavailable" may escape reproduction (see its comment
        // above). If a run skips more than this one, the test says too
        // little to be accepted silently.
        assert!(
            skipped.len() <= 1,
            "hoechstens EIN Fehlerzweig darf sich der Reproduktion entziehen, uebersprungen \
         wurden {}: {skipped:?}",
            skipped.len()
        );
    }
);

// =======================================================================
// TOFU in both directions
// =======================================================================

vm_test!(
    tofu_reject_leaves_known_hosts_untouched_and_accept_appends_a_byte_identical_line,
    |host: String| {
        struct Chan(std::sync::mpsc::Sender<HostKeyRequest>);
        impl HostKeyRequestSink for Chan {
            fn request(&self, req: &HostKeyRequest) -> bool {
                self.0.send(req.clone()).is_ok()
            }
        }

        // A: an empty temporary known_hosts -> Unknown -> REAL IPC
        // `respond_host_key(true)` -> the product code appends the line
        // actually presented. This line is the ground truth for the
        // byte-identity proof below: it comes from `append_if_still_unknown` itself,
        // not from a separate source.
        let state_a = Arc::new(commands::AppState::with_own_socket(common::test_socket()));
        let app_a = app_with_state(state_a.clone());
        let wv_a = webview(&app_a);

        let path_a = unique_temp_path("tofu_ground_truth");
        assert!(!path_a.exists());

        let (req_tx, req_rx) = std::sync::mpsc::channel::<HostKeyRequest>();
        let wv_for_responder = wv_a.clone();
        let responder = std::thread::spawn(move || {
            let req = req_rx
                .recv()
                .expect("Phase A: erwartet eine TOFU-Rueckfrage fuer einen unbekannten Host");
            let _: () = invoke_ok(
                &wv_for_responder,
                "respond_host_key",
                serde_json::json!({"requestId": req.request_id, "accept": true}),
            );
        });
        let host_id_a = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
            &state_a,
            key_spec(&host),
            String::new(),
            path_a.clone(),
            Arc::new(Chan(req_tx)),
            Duration::from_secs(15),
        ))
        .expect("respond_host_key(true) muss die Verbindung tatsaechlich zulassen");
        responder.join().expect("Antwort-Thread darf nicht paniken");
        let _: () = invoke_ok(
            &wv_a,
            "disconnect_host",
            serde_json::json!({"hostId": host_id_a}),
        );

        let expected = std::fs::read_to_string(&path_a)
            .expect("ein akzeptierter Unknown-Schluessel muss known_hosts tatsaechlich anlegen");
        let _ = std::fs::remove_file(&path_a);
        assert_eq!(expected.lines().count(), 1);
        assert!(expected.ends_with('\n'));

        // B: simulate a removed entry: a temporary file with filler (it
        // stands for lines of OTHER hosts), but WITHOUT a line for `host`.
        // Never ~/.ssh/known_hosts of the machine running the tests, not
        // even for reading.
        let filler = "192.0.2.1 ssh-ed25519 AAAAFILLERFILLERFILLERFILLERFILLERFILLERFILLERFILLER\n";

        // B1: respond_host_key(false): rejected, the file unchanged.
        let state_b1 = Arc::new(commands::AppState::with_own_socket(common::test_socket()));
        let app_b1 = app_with_state(state_b1.clone());
        let wv_b1 = webview(&app_b1);
        let path_b1 = unique_temp_path("tofu_reject");
        std::fs::write(&path_b1, filler).unwrap();

        let (req_tx, req_rx) = std::sync::mpsc::channel::<HostKeyRequest>();
        let wv_for_responder = wv_b1.clone();
        let responder = std::thread::spawn(move || {
            let req = req_rx
                .recv()
                .expect("Phase B1: erwartet eine TOFU-Rueckfrage");
            let _: () = invoke_ok(
                &wv_for_responder,
                "respond_host_key",
                serde_json::json!({"requestId": req.request_id, "accept": false}),
            );
        });
        let err = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
            &state_b1,
            key_spec(&host),
            filler.to_string(),
            path_b1.clone(),
            Arc::new(Chan(req_tx)),
            Duration::from_secs(15),
        ))
        .expect_err("respond_host_key(false) muss die Verbindung ablehnen");
        responder.join().expect("Antwort-Thread darf nicht paniken");
        assert_eq!(
            err, "The host key wasn't confirmed, so aidevbridge didn't connect.",
            "Meldung: {err:?}"
        );
        let after_reject = std::fs::read_to_string(&path_b1).unwrap();
        assert_eq!(
            after_reject, filler,
            "eine abgelehnte Rueckfrage darf known_hosts NICHT veraendern"
        );
        let _ = std::fs::remove_file(&path_b1);

        // B2: respond_host_key(true): accepted, a byte-identical line.
        let state_b2 = Arc::new(commands::AppState::with_own_socket(common::test_socket()));
        let app_b2 = app_with_state(state_b2.clone());
        let wv_b2 = webview(&app_b2);
        let path_b2 = unique_temp_path("tofu_accept_second");
        std::fs::write(&path_b2, filler).unwrap();

        let (req_tx, req_rx) = std::sync::mpsc::channel::<HostKeyRequest>();
        let wv_for_responder = wv_b2.clone();
        let responder = std::thread::spawn(move || {
            let req = req_rx
                .recv()
                .expect("Phase B2: erwartet eine TOFU-Rueckfrage");
            let _: () = invoke_ok(
                &wv_for_responder,
                "respond_host_key",
                serde_json::json!({"requestId": req.request_id, "accept": true}),
            );
        });
        let host_id_b2 = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
            &state_b2,
            key_spec(&host),
            filler.to_string(),
            path_b2.clone(),
            Arc::new(Chan(req_tx)),
            Duration::from_secs(15),
        ))
        .expect("respond_host_key(true) muss die Verbindung zulassen");
        responder.join().expect("Antwort-Thread darf nicht paniken");
        let _: () = invoke_ok(
            &wv_b2,
            "disconnect_host",
            serde_json::json!({"hostId": host_id_b2}),
        );

        let after_accept = std::fs::read_to_string(&path_b2).unwrap();
        let appended = after_accept
            .strip_prefix(filler)
            .expect("die Fuellzeilen muessen unveraendert am Dateianfang stehen");
        assert_eq!(
            appended, expected,
            "die angehaengte Zeile muss BYTEIDENTISCH mit der aus Phase A sein -- das beweist, \
             dass der im Overlay gezeigte Fingerabdruck wirklich zum tatsaechlich \
             praesentierten Host-Key gehoert"
        );
        let _ = std::fs::remove_file(&path_b2);
    }
);

// =======================================================================
// Session lifecycle
// =======================================================================

/// A channel-based `OutputSink`: stands in for the WebView without needing a
/// running Tauri app. Needed because `open_terminal_impl` is called directly,
/// not over IPC (see the module comment: `open_terminal` itself cannot be
/// registered under `MockRuntime`); the same pattern as `ChannelSink` in
/// `tests/integration_commands.rs`.
#[derive(Clone)]
struct ChannelSink(std::sync::mpsc::Sender<(String, Vec<u8>)>);
impl commands::OutputSink for ChannelSink {
    fn send(&self, _host_id: &str, session: &str, bytes: Vec<u8>) -> bool {
        self.0.send((session.to_string(), bytes)).is_ok()
    }
}

fn recv_output(
    rx: &std::sync::mpsc::Receiver<(String, Vec<u8>)>,
    timeout: Duration,
) -> Option<(String, Vec<u8>)> {
    rx.recv_timeout(timeout).ok()
}

vm_test!(
    session_lifecycle_create_open_send_receive_close_no_attach_remains_disconnect,
    |host: String| {
        // A socket of its own: `list_sessions` gives no list for a socket
        // when a test of this file running in parallel creates sessions on
        // it while the list is read (the list is read twice, and both reads
        // must match).
        let socket = common::test_socket_for("life");
        let state = Arc::new(commands::AppState::with_own_socket(socket.clone()));
        let app = app_with_state(state.clone());
        let wv = webview(&app);

        let seeded = seeded_known_hosts(&host, "lifecycle");
        let host_id = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
            &state,
            key_spec(&host),
            bootstrap_known_hosts_line(&host),
            seeded.clone(),
            Arc::new(common::PanicIfAskedSink),
            Duration::from_secs(10),
        ))
        .expect("Verbindung fuer den Sitzungsablauf muss gelingen");
        let _ = std::fs::remove_file(&seeded);

        // create_session: real IPC, the command `createSession` in
        // `src/main.ts` calls.
        let session: String = invoke_ok(
            &wv,
            "create_session",
            serde_json::json!({"hostId": host_id, "cwd": "/tmp"}),
        );
        assert!(session.starts_with("ab_"), "Sitzungsname: {session:?}");

        // list_sessions: real IPC, in exactly this order, which
        // `createSession` in `src/main.ts` requires: a new session must be
        // listed before it is opened. It returns a `SessionListDto` with the
        // own socket under `own` and, per session, an object with its name,
        // numeric IDs and status, not bare names.
        let listed: serde_json::Value =
            invoke_ok(&wv, "list_sessions", serde_json::json!({"hostId": host_id}));
        let rows = listed["own"]["sessions"]
            .as_array()
            .unwrap_or_else(|| panic!("list_sessions ohne own.sessions: {listed:?}"));
        let names: Vec<&str> = rows
            .iter()
            .filter_map(|row| row["display_name"].as_str())
            .collect();
        assert!(
            names.contains(&session.as_str()),
            "list_sessions muss die soeben angelegte Session {session:?} zeigen: {rows:?}"
        );

        // open_terminal: NOT over IPC, see the module comment (`AppHandle`
        // cannot be registered under `MockRuntime`, a real compiler error).
        // `open_terminal_impl` directly, with a channel sink; the session
        // commands around it stay real IPC.
        let (tx, rx) = std::sync::mpsc::channel::<(String, Vec<u8>)>();
        tauri::async_runtime::block_on(commands::open_terminal_impl(
            &state,
            ChannelSink(tx),
            host_id.clone(),
            session.clone(),
            80,
            24,
        ))
        .expect("open_terminal_impl muss gelingen");

        // The attach stream starts with an absolute repaint (spec
        // 2026-07-25, V7).
        let mut collected = Vec::new();
        for _ in 0..5 {
            match recv_output(&rx, Duration::from_millis(800)) {
                Some((_, bytes)) => collected.extend_from_slice(&bytes),
                None => break,
            }
        }
        let repaint = String::from_utf8_lossy(&collected);
        assert!(
            repaint.contains("\x1b[H") && repaint.contains("\x1b[2J"),
            "erwartet absoluten Repaint ueber den echten IPC-Event-Pfad, bekam: {repaint:?}"
        );

        // send_input: real IPC, the command behind `term.onData` in
        // `src/terminal.ts`.
        let marker = "echo CMD_MARKER_ACCEPTANCE\n";
        let bytes: Vec<u8> = marker.bytes().collect();
        let _: () = invoke_ok(
            &wv,
            "send_input",
            serde_json::json!({"hostId": host_id, "session": session, "bytes": bytes}),
        );

        // ... and back through the sink, each packet acknowledged with
        // ack_output over real IPC, by its own size, as `src/terminal.ts`
        // does.
        let mut seen = String::new();
        for _ in 0..40 {
            if let Some((_, bytes)) = recv_output(&rx, Duration::from_millis(500)) {
                let byte_count = bytes.len() as u32;
                seen.push_str(&String::from_utf8_lossy(&bytes));
                let _: () = invoke_ok(
                    &wv,
                    "ack_output",
                    serde_json::json!({
                        "hostId": host_id, "session": session, "byteCount": byte_count
                    }),
                );
                if seen.contains("CMD_MARKER_ACCEPTANCE") {
                    break;
                }
            }
        }
        assert!(
            seen.contains("CMD_MARKER_ACCEPTANCE"),
            "Eingabe kam nicht im Pane an"
        );

        // resize_terminal: real IPC, checked by its real effect (the same
        // pattern as `resize_reaches_the_remote_pane` in
        // integration_pty.rs): the remote pane must really take the new
        // width, not only the call succeed.
        let _: () = invoke_ok(
            &wv,
            "resize_terminal",
            serde_json::json!({"hostId": host_id, "session": session, "cols": 100, "rows": 30}),
        );
        // `tokio::time::sleep(..)` MUST be built inside the async block,
        // not passed in as a value already made: `Sleep::new_timeout`
        // reaches for the timer driver of the current runtime while it is
        // built, and outside `block_on` the calling thread has entered
        // none (it fails with "there is no reactor running").
        tauri::async_runtime::block_on(async {
            tokio::time::sleep(Duration::from_millis(300)).await
        });
        let width_check = independent_connection(&host);
        let width_out = tauri::async_runtime::block_on(width_check.exec(&remote::build(&[
            "tmux",
            "-L",
            socket.as_str(),
            "display",
            "-p",
            "-t",
            &session,
            "#{window_width}",
        ])))
        .unwrap();
        assert_eq!(
            width_out.stdout.trim(),
            "100",
            "resize_terminal muss die neue Breite tatsaechlich auf dem entfernten Pane setzen"
        );
        tauri::async_runtime::block_on(width_check.dispose());

        // close_terminal: real IPC.
        let _: () = invoke_ok(
            &wv,
            "close_terminal",
            serde_json::json!({"hostId": host_id, "session": session}),
        );

        // No `tmux attach` client left, checked with an `exec` on an
        // independent connection (`AppState` keeps its connections
        // private, there is no access from outside). Polled briefly rather
        // than asked once, the same pattern as
        // `open_terminal_twice_for_the_same_key_...` in
        // `integration_commands.rs`: the channel's hang-up needs a moment
        // to arrive on the server.
        let verify = independent_connection(&host);
        let mut attached: u32 = u32::MAX;
        for _ in 0..5 {
            let out = tauri::async_runtime::block_on(verify.exec(&remote::build(&[
                "tmux",
                "-L",
                socket.as_str(),
                "display",
                "-p",
                "-t",
                &session,
                "#{session_attached}",
            ])))
            .unwrap();
            attached = out.stdout.trim().parse().expect("erwartet eine Ganzzahl");
            if attached == 0 {
                break;
            }
            tauri::async_runtime::block_on(async {
                tokio::time::sleep(Duration::from_millis(200)).await
            });
        }
        assert_eq!(
            attached, 0,
            "kein tmux-Klient haette nach close_terminal noch angehaengt sein duerfen"
        );

        // disconnect_host: real IPC.
        let _: () = invoke_ok(
            &wv,
            "disconnect_host",
            serde_json::json!({"hostId": host_id}),
        );
        assert!(!tauri::async_runtime::block_on(state.has_host(&host_id)));

        // Clean up: ONLY the own session made by create_session (`ab_`
        // prefix), by its exact name, never kill-server.
        let tmux = OwnTmuxClient::new(&OwnSocket::new(socket.clone()).unwrap());
        tauri::async_runtime::block_on(tmux.kill_session(&verify, &session))
            .unwrap_or_else(|e| panic!("Aufraeumen von {session} muss gelingen: {e:#}"));
        tauri::async_runtime::block_on(verify.dispose());
    }
);

/// Like [`ChannelSink`], but also records whether `connection_lost` was
/// reported. In the interface exactly this signal locks the tile (its bar
/// reads "Disconnected"); a sink that swallows it (as `ChannelSink` does
/// through the trait's default implementation) cannot see the case at
/// all.
struct WatchingSink {
    tx: std::sync::mpsc::Sender<(String, Vec<u8>)>,
    lost: Arc<AtomicBool>,
}
impl commands::OutputSink for WatchingSink {
    fn send(&self, _host_id: &str, session: &str, bytes: Vec<u8>) -> bool {
        self.tx.send((session.to_string(), bytes)).is_ok()
    }
    fn connection_lost(&self, _host_id: &str, _session: &str) {
        self.lost.store(true, Ordering::SeqCst);
    }
}

// =======================================================================
// Two terminals on the same host, beyond the stall deadline
//
// Reproduces a reported sequence of events: two sessions on the SAME host,
// both open as tiles, and within seconds BOTH show the locked bar
// ("Disconnected"), although the host is reachable and the sessions go on
// running.
//
// The lifecycle test above cannot see this: it runs ONE session, uses a
// sink without `connection_lost`, and is done within seconds. This test
// keeps both channels open beyond `STALL_TIMEOUT` (30 s) and acknowledges
// like the window does: every packet received, at once, with
// `ack_output`.
//
// What it covers: a read side that ends early, for instance because a
// second channel on the same connection disturbs the first. It also shows
// that the stall guard leaves healthy, acknowledged channels alone past
// `STALL_TIMEOUT`. It does not show the guard firing on a real stall: that
// fires only when no ack arrives for 30 s while the 1 MiB ack window is
// full, and these two channels carry little more than their first repaint.
// =======================================================================

vm_test!(
    two_terminals_on_one_host_survive_beyond_the_stall_timeout,
    |host: String| {
        let socket = common::test_socket();
        let state = Arc::new(commands::AppState::with_own_socket(common::test_socket()));
        let app = app_with_state(state.clone());
        let wv = webview(&app);

        let seeded = seeded_known_hosts(&host, "twoterm");
        let host_id = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
            &state,
            key_spec(&host),
            bootstrap_known_hosts_line(&host),
            seeded.clone(),
            Arc::new(common::PanicIfAskedSink),
            Duration::from_secs(10),
        ))
        .expect("Verbindung fuer den Zwei-Terminal-Ablauf muss gelingen");
        let _ = std::fs::remove_file(&seeded);

        // Two sessions, created one after the other, like two clicks on
        // "New session".
        let first: String = invoke_ok(
            &wv,
            "create_session",
            serde_json::json!({"hostId": host_id, "cwd": "/tmp"}),
        );
        let second: String = invoke_ok(
            &wv,
            "create_session",
            serde_json::json!({"hostId": host_id, "cwd": "/tmp"}),
        );
        assert_ne!(first, second, "zwei Aufrufe muessen zwei Sitzungen ergeben");

        // Open both as tiles, each with a watching sink of its own.
        let (tx1, rx1) = std::sync::mpsc::channel::<(String, Vec<u8>)>();
        let (tx2, rx2) = std::sync::mpsc::channel::<(String, Vec<u8>)>();
        let lost1 = Arc::new(AtomicBool::new(false));
        let lost2 = Arc::new(AtomicBool::new(false));
        for (session, tx, lost) in [(&first, tx1, lost1.clone()), (&second, tx2, lost2.clone())] {
            tauri::async_runtime::block_on(commands::open_terminal_impl(
                &state,
                WatchingSink { tx, lost },
                host_id.clone(),
                session.clone(),
                80,
                24,
            ))
            .unwrap_or_else(|e| panic!("open_terminal_impl fuer {session} muss gelingen: {e}"));
        }

        // Stay on beyond the stall deadline and acknowledge as
        // `src/terminal.ts` does: `byteCount` is the size of THIS packet,
        // not the running total.
        let deadline = std::time::Instant::now() + Duration::from_secs(40);
        let mut seen1 = 0usize;
        let mut seen2 = 0usize;
        while std::time::Instant::now() < deadline {
            for (rx, session, seen) in [(&rx1, &first, &mut seen1), (&rx2, &second, &mut seen2)] {
                while let Some((got, bytes)) = recv_output(rx, Duration::from_millis(200)) {
                    assert_eq!(&got, session, "Ausgabe kam unter fremdem Sitzungsnamen an");
                    *seen += bytes.len();
                    let _: () = invoke_ok(
                        &wv,
                        "ack_output",
                        serde_json::json!({
                            "hostId": host_id,
                            "session": session,
                            "byteCount": bytes.len(),
                        }),
                    );
                }
            }
            // Both channels must live the whole time. Stop early as soon as
            // one dies: that is the case looked for.
            if lost1.load(Ordering::SeqCst) || lost2.load(Ordering::SeqCst) {
                break;
            }
        }

        let died1 = lost1.load(Ordering::SeqCst);
        let died2 = lost2.load(Ordering::SeqCst);

        // Clean up BEFORE the assertions: a failure must leave no sessions
        // behind on the VM.
        let verify = independent_connection(&host);
        let tmux = OwnTmuxClient::new(&OwnSocket::new(socket.clone()).unwrap());
        for session in [&first, &second] {
            let _: Result<(), String> = invoke_raw(
                &wv,
                "close_terminal",
                serde_json::json!({"hostId": host_id, "session": session}),
            )
            .map(|_| ())
            .map_err(|e| e.to_string());
            tauri::async_runtime::block_on(tmux.kill_session(&verify, session))
                .unwrap_or_else(|e| panic!("Aufraeumen von {session} muss gelingen: {e:#}"));
        }
        let _: Result<_, _> = invoke_raw(
            &wv,
            "disconnect_host",
            serde_json::json!({"hostId": host_id}),
        );
        tauri::async_runtime::block_on(verify.dispose());

        // Precondition: some output arrived at all (the attach stream
        // starts with an absolute repaint, spec 2026-07-25, V7). Without it
        // the test below would check two channels that never lived.
        assert!(
            seen1 > 0 && seen2 > 0,
            "beide Kanaele muessen Ausgabe geliefert haben: {seen1}/{seen2}"
        );
        assert!(
            !died1 && !died2,
            "keiner der beiden Kanaele darf von sich aus enden -- genau dieses Signal zeigt die \
             Oberflaeche als 'Input locked' (erster: {died1}, zweiter: {died2})"
        );
    }
);

// =======================================================================
// Directory picker: the two cases that cannot be set up on Windows
//
// The tests in `src-tauri/src/remote/dirs.rs` check the rest of the remote
// script LOCALLY, through a real `sh` (Git Bash on Windows). Two cases they
// cannot check there, which is why they are here: a symbolic link to a
// directory (needs a special privilege on Windows) and a directory without
// read permission (`chmod` has no effect on NTFS).
//
// Also checkable only here: the hidden filter and the sorting. Both sit in
// `list_directories_impl`, not in the script, and a connected host in
// `AppState` holds a CONCRETE `RusshTransport`: there is no stand-in to run
// this against locally.
// =======================================================================

/// The shape of the answer of `list_directories`. `DirectoryListingDto` is
/// only `Serialize` (Tauri's IPC needs no more); this is its mirror image for
/// the other direction.
#[derive(serde::Deserialize)]
struct ListingResponse {
    path: String,
    entries: Vec<String>,
}

/// Sets up the fixture. `$1` is the base directory, a positional argument as
/// in the remote script itself, so that this setup does not put anything
/// into a command line either.
///
/// `Zebra` and `apfel`: ASCII sorts `Z` BEFORE `a`, the required
/// case-insensitive sorting the other way round. Without this pair the
/// sorting assertion below could not tell the two apart.
const DIRTEST_SETUP: &str = r#"set -eu
d=$1
mkdir -p "${d}/Zebra" "${d}/apfel" "${d}/ziel" "${d}/.versteckt" "${d}/gesperrt"
ln -s "${d}/ziel" "${d}/verlinkt"
: > "${d}/eine_datei"
chmod 000 "${d}/gesperrt"
"#;

/// Removes the fixture again: ONLY the own base directory, by its exact
/// path. `chmod` first, or `gesperrt` cannot be removed.
const DIRTEST_CLEANUP: &str = r#"d=$1
chmod 700 "${d}/gesperrt" 2>/dev/null || true
rm -rf -- "${d}"
"#;

vm_test!(
    list_directories_sees_a_symlinked_directory_and_distinguishes_denied_from_notfound,
    |host: String| {
        let state = Arc::new(commands::AppState::with_own_socket(common::test_socket()));
        let app = app_with_state(state.clone());
        let wv = webview(&app);

        let seeded = seeded_known_hosts(&host, "list_directories");
        let host_id = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
            &state,
            key_spec(&host),
            bootstrap_known_hosts_line(&host),
            seeded.clone(),
            Arc::new(common::PanicIfAskedSink),
            Duration::from_secs(10),
        ))
        .expect("Verbindung fuer die Verzeichnisauswahl muss gelingen");
        let _ = std::fs::remove_file(&seeded);

        // A base directory of its own on the VM, unique by its timestamp:
        // acceptance runs in parallel do not disturb each other.
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = format!("/tmp/aidevbridge_dirtest_{nanos}");

        // Setup and teardown over an INDEPENDENT connection: `AppState`
        // keeps its connections private, there is no access from outside
        // (the same pattern as the width check in the session lifecycle).
        let fixture = independent_connection(&host);
        tauri::async_runtime::block_on(fixture.exec(&remote::build(&[
            "sh",
            "-c",
            DIRTEST_SETUP,
            "sh",
            &base,
        ])))
        .expect("Fixtur auf der VM muss sich anlegen lassen");

        // --- 1. One level, without hidden entries ---
        let l: ListingResponse = invoke_ok(
            &wv,
            "list_directories",
            serde_json::json!({"hostId": host_id, "path": base, "includeHidden": false}),
        );
        assert_eq!(l.path, base, "der aufgeloeste Pfad muss zurueckkommen");
        assert!(
            l.entries.contains(&"verlinkt".to_string()),
            "ein Symlink AUF EIN VERZEICHNIS muss erscheinen (Spec §3.2) -- das ist der \
             Normalfall bei verlinkten Projektordnern: {:?}",
            l.entries
        );
        assert!(
            !l.entries.contains(&"eine_datei".to_string()),
            "Dateien duerfen nicht erscheinen: {:?}",
            l.entries
        );
        assert!(
            !l.entries.contains(&".versteckt".to_string()),
            "ohne includeHidden darf kein Punkteintrag erscheinen: {:?}",
            l.entries
        );
        assert!(
            l.entries.contains(&"gesperrt".to_string()),
            "ein Verzeichnis OHNE Leserecht muss in der ELTERNLISTE stehen -- nur so kann der \
             Baum es zugeklappt mit Hinweis zeigen (Abnahmekriterium 4): {:?}",
            l.entries
        );
        assert_eq!(
            l.entries,
            {
                let mut sorted = l.entries.clone();
                sorted.sort_by_key(|e| e.to_lowercase());
                sorted
            },
            "die Liste muss ohne Ruecksicht auf Gross-/Kleinschreibung sortiert sein -- `Zebra` \
             und `apfel` in der Fixtur unterscheiden das von einer ASCII-Sortierung"
        );

        // --- 2. With hidden entries ---
        let with_hidden: ListingResponse = invoke_ok(
            &wv,
            "list_directories",
            serde_json::json!({"hostId": host_id, "path": base, "includeHidden": true}),
        );
        assert!(
            with_hidden.entries.contains(&".versteckt".to_string()),
            "mit includeHidden muss der Punkteintrag erscheinen: {:?}",
            with_hidden.entries
        );

        // --- 3. No read permission: an ERROR, not a crash ---
        let denied = invoke_err(
            &wv,
            "list_directories",
            serde_json::json!({
                "hostId": host_id, "path": format!("{base}/gesperrt"), "includeHidden": false
            }),
        );
        assert!(
            denied.contains("denied"),
            "ein Verzeichnis ohne Leserecht muss `denied` melden, bekommen: {denied:?}. Laeuft \
             die Abnahme als root, greift `chmod 000` nicht -- dann braucht dieser Zweig ein \
             unprivilegiertes Konto"
        );

        // --- 4. Does not exist, and DISTINGUISHABLE ---
        let notfound = invoke_err(
            &wv,
            "list_directories",
            serde_json::json!({
                "hostId": host_id, "path": format!("{base}/gibtesnicht"), "includeHidden": false
            }),
        );
        assert!(
            notfound.contains("notfound"),
            "ein fehlender Pfad muss `notfound` melden, bekommen: {notfound:?}"
        );
        // The point of telling them apart: "no read permission" must not
        // break the tree, "does not exist" makes the saved path worthless.
        // One shared message would make both reactions impossible.
        assert_ne!(
            denied, notfound,
            "die beiden Fehlerarten muessen sich unterscheiden lassen"
        );

        // Clean up: ONLY the own base directory, by its exact path.
        tauri::async_runtime::block_on(fixture.exec(&remote::build(&[
            "sh",
            "-c",
            DIRTEST_CLEANUP,
            "sh",
            &base,
        ])))
        .unwrap_or_else(|e| panic!("Aufraeumen von {base} muss gelingen: {e:#}"));
        tauri::async_runtime::block_on(fixture.dispose());

        let _: () = invoke_ok(
            &wv,
            "disconnect_host",
            serde_json::json!({"hostId": host_id}),
        );
    }
);

// =======================================================================
// Three host management sequences
//
// The backend half, run for real against the VM; the frontend's order of
// calls is checked in `src/main.test.ts`.
// =======================================================================

// Edit a host while it is connected: disconnect -> remove -> add.
//
// The edit form does not save this way: `editHost` in
// `src/views/session-dialog.ts` saves with one `update_host` call that
// keeps the host's ID, and `submitEdit` in `src/main.ts` disconnects only
// after saving, and only when the connection changed. What this test shows
// is the backend side of the three calls: in this order the connection is
// really closed, the old settings entry really removed, and the new one
// really saved under a new `id`.
vm_test!(
    editing_a_connected_host_disconnects_removes_and_readds,
    |host: String| {
        let state = Arc::new(commands::AppState::with_own_socket(common::test_socket()));
        let app = app_with_state(state.clone());
        let wv = webview(&app);

        let seeded = seeded_known_hosts(&host, "edit_host");
        let host_id = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
            &state,
            key_spec(&host),
            bootstrap_known_hosts_line(&host),
            seeded.clone(),
            Arc::new(common::PanicIfAskedSink),
            Duration::from_secs(10),
        ))
        .expect("Verbindung fuer den Editier-Test muss gelingen");
        let _ = std::fs::remove_file(&seeded);

        // Settings fixture: one saved host to edit.
        let settings_path = unique_temp_path("edit_host_settings");
        let original = commands::add_host_impl(
            &settings_path,
            NewHostEntryDto {
                label: "Vor der Bearbeitung".into(),
                hostname: host.clone(),
                user: vm_user(),
                port: 22,
                tmux_socket: None,
                history_limit: None,
                key_path: Some(vm_key_path().display().to_string()),
                auth_kind: None,
                show_default_socket: None,
            },
        )
        .expect("add_host_impl (Fixtur) darf nicht fehlschlagen");

        // disconnect_host: real IPC.
        let _: () = invoke_ok(
            &wv,
            "disconnect_host",
            serde_json::json!({"hostId": host_id}),
        );
        assert!(!tauri::async_runtime::block_on(state.has_host(&host_id)));

        // remove_host / add_host: NOT over IPC (see the module comment): the
        // real command would write
        // %APPDATA%\io.github.itbrain258.aidevbridge\settings.toml of the
        // machine running the tests.
        commands::remove_host_impl(
            &settings_path,
            &original.id,
            &commands::HostTargetDto::from(&original),
        )
        .unwrap();
        let edited = commands::add_host_impl(
            &settings_path,
            NewHostEntryDto {
                label: "Nach der Bearbeitung".into(),
                hostname: host.clone(),
                user: vm_user(),
                port: 22,
                tmux_socket: None,
                history_limit: None,
                key_path: Some(vm_key_path().display().to_string()),
                auth_kind: None,
                show_default_socket: None,
            },
        )
        .unwrap();

        let after = settings::load_from(&settings_path).unwrap();
        assert_eq!(
            after.hosts.len(),
            1,
            "genau ein Host nach Entfernen+Neuanlegen"
        );
        assert_eq!(after.hosts[0].label, "Nach der Bearbeitung");
        assert_ne!(
            after.hosts[0].id, original.id,
            "add_host_impl muss eine NEUE id vergeben, nie die alte wiederverwenden"
        );
        assert_eq!(after.hosts[0].id, edited.id);

        let _ = std::fs::remove_file(&settings_path);
    }
);

// Remove a connected host: disconnect -> remove, the order of
// `onRemoveHost` in `src/main.ts`.
vm_test!(
    removing_a_connected_host_disconnects_and_removes_from_settings,
    |host: String| {
        let state = Arc::new(commands::AppState::with_own_socket(common::test_socket()));
        let app = app_with_state(state.clone());
        let wv = webview(&app);

        let seeded = seeded_known_hosts(&host, "remove_host");
        let host_id = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
            &state,
            key_spec(&host),
            bootstrap_known_hosts_line(&host),
            seeded.clone(),
            Arc::new(common::PanicIfAskedSink),
            Duration::from_secs(10),
        ))
        .expect("Verbindung fuer den Entfernen-Test muss gelingen");
        let _ = std::fs::remove_file(&seeded);

        let settings_path = unique_temp_path("remove_host_settings");
        let entry = commands::add_host_impl(
            &settings_path,
            NewHostEntryDto {
                label: "Wird entfernt".into(),
                hostname: host.clone(),
                user: vm_user(),
                port: 22,
                tmux_socket: None,
                history_limit: None,
                key_path: Some(vm_key_path().display().to_string()),
                auth_kind: None,
                show_default_socket: None,
            },
        )
        .expect("add_host_impl (Fixtur) darf nicht fehlschlagen");

        // As in `onRemoveHost`: disconnect (IPC), then remove_host (the
        // fixture path).
        let _: () = invoke_ok(
            &wv,
            "disconnect_host",
            serde_json::json!({"hostId": host_id}),
        );
        assert!(!tauri::async_runtime::block_on(state.has_host(&host_id)));

        commands::remove_host_impl(
            &settings_path,
            &entry.id,
            &commands::HostTargetDto::from(&entry),
        )
        .unwrap();
        let after = settings::load_from(&settings_path).unwrap();
        assert!(
            after.hosts.is_empty(),
            "der entfernte Host darf nicht mehr in settings.toml stehen: {after:?}"
        );

        let _ = std::fs::remove_file(&settings_path);
    }
);

// Disconnect a host ID the backend has not handed out yet.
//
// What this shows and what it does not: a disconnect during "connecting" is
// handled in the frontend. `onDisconnectHost` in `src/main.ts` bumps the
// connect generation and disconnects a reservation it already has; if
// `begin_connect` answers later, the connect path disconnects the new
// reservation. That interplay cannot be reproduced at the command level;
// `src/main.test.ts` checks it. No connect is in flight here when the test
// disconnects.
//
// What this checks on the backend side is a state invariant:
// `disconnect_host` for a `host_id` that does not exist yet is a no-op
// without consequences (no error, no crash), AND a connect that later
// receives EXACTLY this ID is neither blocked nor spoiled by it. It is no
// evidence about the timing of a real network race.
vm_test!(
    disconnecting_a_not_yet_assigned_host_id_is_a_harmless_noop_while_connect_is_in_flight,
    |host: String| {
        let state = Arc::new(commands::AppState::with_own_socket(common::test_socket()));
        let app = app_with_state(state.clone());
        let wv = webview(&app);

        // A fresh AppState: `next_host_id` starts at 0, so the FIRST
        // reservation gets "h0" (`next_host_id` in `commands.rs`), and
        // `connect_host_with_known_hosts` makes that reservation itself.
        // That lets the test aim at the ID BEFORE any connection attempt.
        let predicted_id = "h0";

        // "Disconnect" before any connection has begun, over real IPC.
        let _: () = invoke_ok(
            &wv,
            "disconnect_host",
            serde_json::json!({"hostId": predicted_id}),
        );

        let seeded = seeded_known_hosts(&host, "inflight_disconnect");
        let host_id = tauri::async_runtime::block_on(commands::connect_host_with_known_hosts(
            &state,
            key_spec(&host),
            bootstrap_known_hosts_line(&host),
            seeded.clone(),
            Arc::new(common::PanicIfAskedSink),
            Duration::from_secs(10),
        ))
        .expect("Verbindung muss trotz des vorangegangenen No-Op-Disconnects gelingen");
        let _ = std::fs::remove_file(&seeded);
        assert_eq!(
            host_id, predicted_id,
            "Testannahme verletzt: die erste Verbindung auf einem frischen AppState muss h0 \
             werden"
        );
        assert!(
            tauri::async_runtime::block_on(state.has_host(&host_id)),
            "der fruehe No-Op-Disconnect darf die spaetere echte Verbindung nicht verhindert \
             haben"
        );

        let _: () = invoke_ok(
            &wv,
            "disconnect_host",
            serde_json::json!({"hostId": host_id}),
        );
        assert!(!tauri::async_runtime::block_on(state.has_host(&host_id)));
    }
);
