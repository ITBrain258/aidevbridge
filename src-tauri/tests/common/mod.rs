#![allow(dead_code)] // not every test binary uses every helper

// `[lib] name = "aidevbridge_lib"` in Cargo.toml sets the name under which
// integration tests import the library, not the package name `aidevbridge`.
// With `use aidevbridge::...` the compiler stops with E0432 ("unresolved
// import").
use aidevbridge_lib::commands::{HostKeyRequest, HostKeyRequestSink};
use aidevbridge_lib::ssh::AuthMethod;
use aidevbridge_lib::tmux::OwnSocket;
use aidevbridge_lib::transport::{
    ExecResult, HostKeyPolicy, HostSpec, OperationControl, PtyHandle, RusshTransport, Transport,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// Accepts every host key. ONLY for tests: in the product, `TofuPolicy`
/// decides against known_hosts (spec 2026-07-25 §8.1).
pub struct AcceptAll;
#[async_trait::async_trait]
impl HostKeyPolicy for AcceptAll {
    async fn decide(&self, _h: &str, _p: u16, _t: &str, _k: &str) -> bool {
        true
    }
}

/// Rejects every host key: shows that a rejection really prevents the
/// connection.
pub struct RejectAll;
#[async_trait::async_trait]
impl HostKeyPolicy for RejectAll {
    async fn decide(&self, _h: &str, _p: u16, _t: &str, _k: &str) -> bool {
        false
    }
}

/// Like `RejectAll`, but also records whether `decide` was called at all.
/// The reason: `assert!(res.is_err())` alone is met by ANY connection failure
/// (unreachable host, missing key, auth failure, timeout), not only by a
/// rejection from the policy. A test that only checks `is_err()` would also
/// be green if `check_server_key` never asked the policy (say, because
/// someone wrongly hard-wires `Ok(true)` and the connection still fails for
/// quite another reason). The flag shows that the failure really comes from
/// the policy's rejection.
pub struct RecordingReject(pub Arc<AtomicBool>);
#[async_trait::async_trait]
impl HostKeyPolicy for RecordingReject {
    async fn decide(&self, _h: &str, _p: u16, _t: &str, _k: &str) -> bool {
        self.0.store(true, Ordering::SeqCst);
        false
    }
}

/// TOFU (spec 2026-07-25 §8.1): reports a host key question as delivered but
/// never answers it. For tests that deliberately let an unanswered `Unknown`
/// question time out (see `connect_rejects_a_host_missing_from_known_hosts` in
/// `integration_commands.rs`, which goes through the `Unknown` branch itself
/// and so needs a SHORT injected timeout instead of the full production wait).
pub struct NeverAnswersSink;
impl HostKeyRequestSink for NeverAnswersSink {
    fn request(&self, _req: &HostKeyRequest) -> bool {
        true
    }
}

/// Every call fails the test. For test connections that must never reach the
/// `Unknown` branch (the Known and Mismatch scenarios). Catches a regression
/// that would also ask for `Known` or `Mismatch`.
pub struct PanicIfAskedSink;
impl HostKeyRequestSink for PanicIfAskedSink {
    fn request(&self, req: &HostKeyRequest) -> bool {
        panic!("unerwartete Host-Key-Rueckfrage in einem Known/Mismatch-Testszenario: {req:?}");
    }
}

/// A pure configuration check: a host that is set may be passed on to a
/// connection path only after its socket passed the check. No access to the
/// environment, so that the negative cases can be tested in parallel.
pub fn validate_live_test_host<'a>(
    hostname: Option<&'a str>,
    socket: Option<&str>,
) -> Result<Option<&'a str>, &'static str> {
    let Some(hostname) = hostname else {
        return Ok(None);
    };
    if hostname.trim().is_empty() {
        return Err("gesetzter Testhost darf nicht leer sein");
    }
    validate_test_socket(socket)?;
    Ok(Some(hostname))
}

/// Only explicit socket names for `tmux -L`: no paths and no implicit default
/// socket. The user reserves the name and its test suffixes for this run; the
/// syntax check does not prove that no one else on the host uses this name.
pub fn validate_test_socket(socket: Option<&str>) -> Result<&str, &'static str> {
    let socket = socket.ok_or("AIDEVBRIDGE_TEST_SOCKET muss fuer Live-Tests gesetzt sein")?;
    if socket.is_empty()
        || socket.len() > 48
        || !socket
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(
            "AIDEVBRIDGE_TEST_SOCKET braucht 1..48 ASCII-Zeichen aus A-Z, a-z, 0-9, _ und -",
        );
    }
    if socket.eq_ignore_ascii_case("default")
        || socket.eq_ignore_ascii_case("agentbridge")
        || socket.eq_ignore_ascii_case(&aidevbridge_lib::settings::default_socket())
    {
        return Err("AIDEVBRIDGE_TEST_SOCKET darf weder Standard- noch Produktionssocket sein");
    }
    Ok(socket)
}

/// A pure configuration check of the SSH account for live tests. There is no
/// built-in user, on purpose: whoever sets a test host also names the
/// account. No access to the environment, so that the negative cases can be
/// tested in parallel.
pub fn validate_live_test_user(user: Option<&str>) -> Result<&str, &'static str> {
    let user = user.ok_or("Testkonto fehlt")?;
    if user.trim().is_empty() {
        return Err("Testkonto darf nicht leer sein");
    }
    Ok(user)
}

/// A pure configuration check of the host key for the Known scenario: only
/// the base64 part of an ed25519 key, without type, comment or whitespace.
/// There is no built-in list of known test VMs.
pub fn validate_test_host_key(key: Option<&str>) -> Result<&str, &'static str> {
    let key = key.ok_or(
        "AIDEVBRIDGE_TEST_HOST_KEY fehlt (base64-Teil aus `ssh-keyscan -t ed25519 <host>`)",
    )?;
    if key.is_empty() || key.chars().any(char::is_whitespace) {
        return Err(
            "AIDEVBRIDGE_TEST_HOST_KEY braucht nur den base64-Teil, ohne Typ, Kommentar oder Leerraum",
        );
    }
    Ok(key)
}

fn optional_env(name: &str) -> Option<String> {
    match std::env::var(name) {
        Ok(value) => Some(value),
        Err(std::env::VarError::NotPresent) => None,
        Err(std::env::VarError::NotUnicode(_)) => panic!("{name} muss gueltiger Unicode sein"),
    }
}

/// The SSH account for live tests from `variable` (`AIDEVBRIDGE_TEST_USER`
/// for the integration tests, `AIDEVBRIDGE_VM_USER` and
/// `AIDEVBRIDGE_VM_PASSWORD_USER` for the VM acceptance). Call it only once
/// the host is settled: without a host the test reports SKIP, with a host but
/// without an account it fails before SSH.
pub fn live_test_user(variable: &str) -> String {
    let user = optional_env(variable);
    validate_live_test_user(user.as_deref())
        .unwrap_or_else(|error| {
            panic!("Live-Testkonfiguration abgelehnt vor SSH: {variable}: {error}")
        })
        .to_string()
}

/// The shared entry for `AIDEVBRIDGE_TEST_HOST` and the separately requested
/// `AIDEVBRIDGE_VM_HOST` suite. The check runs before any key is loaded and
/// before SSH. A missing host reports a SKIP (visible with `--nocapture`),
/// not a passed SSH check. A run that is set but invalid fails.
pub fn configured_test_host(variable: &str) -> Option<String> {
    let hostname = optional_env(variable);
    let socket = optional_env("AIDEVBRIDGE_TEST_SOCKET");
    match validate_live_test_host(hostname.as_deref(), socket.as_deref()) {
        Ok(Some(_)) => hostname,
        Ok(None) => {
            eprintln!(
                "SKIP {}: {variable} nicht gesetzt; keine SSH-Pruefung ausgefuehrt",
                std::thread::current().name().unwrap_or("SSH-Test")
            );
            None
        }
        Err(error) => panic!("Live-Testkonfiguration fuer {variable} abgelehnt vor SSH: {error}"),
    }
}

/// `None`, with a SKIP note, when `AIDEVBRIDGE_TEST_HOST` is missing. A host
/// that is set needs an isolated `AIDEVBRIDGE_TEST_SOCKET` and the account in
/// `AIDEVBRIDGE_TEST_USER` before any connection path, also for tests that
/// change nothing in tmux themselves.
pub fn spec() -> Option<HostSpec> {
    let hostname = configured_test_host("AIDEVBRIDGE_TEST_HOST")?;
    Some(HostSpec {
        hostname,
        port: 22,
        user: live_test_user("AIDEVBRIDGE_TEST_USER"),
    })
}

/// The auth method for the test environment: a key without a passphrase.
/// Kept apart from `spec()` on purpose: `HostSpec` describes only the
/// "where", `AuthMethod` the "how".
pub fn key_auth_method() -> AuthMethod {
    AuthMethod::Key {
        path: dirs::home_dir()
            .map(|h| h.join(".ssh/id_ed25519"))
            .expect("HOME/USERPROFILE nicht ermittelbar"),
        passphrase: None,
    }
}

/// The explicit socket for the command and VM tests. Never the production
/// default: `production_default_socket_is_agentbridge` in
/// `integration_commands.rs` pins that one and needs neither a host nor the
/// environment.
pub fn test_socket() -> String {
    let socket = optional_env("AIDEVBRIDGE_TEST_SOCKET");
    validate_test_socket(socket.as_deref())
        .unwrap_or_else(|error| panic!("Live-Testkonfiguration abgelehnt vor SSH: {error}"))
        .to_string()
}

/// A socket of its own for a test that needs a tmux server of its own (its
/// own server options, a server that is surely absent, a session list no
/// parallel test changes): the test socket plus a suffix, so inside the
/// reserved test name space.
pub fn test_socket_for(suffix: &str) -> String {
    assert!(
        !suffix.is_empty()
            && suffix.len() <= 16
            && suffix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_'),
        "Testsocket-Suffix muss eine kurze interne Kennung sein"
    );
    format!("{}_{suffix}", test_socket())
}

const WRONG_KEY_B64: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

fn test_host_name() -> String {
    std::env::var("AIDEVBRIDGE_TEST_HOST")
        .expect("AIDEVBRIDGE_TEST_HOST muss gesetzt sein, wenn ein Test real_host_key() ruft")
}

/// The test host's host key comes only from `AIDEVBRIDGE_TEST_HOST_KEY`.
fn test_host_key_b64() -> String {
    let key = optional_env("AIDEVBRIDGE_TEST_HOST_KEY");
    validate_test_host_key(key.as_deref())
        .unwrap_or_else(|error| panic!("Live-Testkonfiguration abgelehnt: {error}"))
        .to_string()
}

/// A known_hosts line with the REAL key of the test host (Known scenario).
/// Loud on purpose, not silent: a test host without
/// `AIDEVBRIDGE_TEST_HOST_KEY` is a setup error of the test run, no reason
/// for a green skip. The value is the base64 part of the key, such as the
/// third column of `ssh-keyscan -t ed25519 <host>`, checked against a
/// trusted source such as your own known_hosts.
///
/// Lets a test check the wiring of `connect_host_with_known_hosts` against
/// the real test host WITHOUT ever touching `~/.ssh/known_hosts` of the
/// machine running the tests: the text is passed directly as a parameter
/// (see `connect_host_with_known_hosts` in `commands.rs`).
pub fn real_host_key() -> String {
    format!("{} ssh-ed25519 {}\n", test_host_name(), test_host_key_b64())
}

/// The same line with a wrong key (Mismatch scenario).
pub fn wrong_key_same_host() -> String {
    format!("{} ssh-ed25519 {}\n", test_host_name(), WRONG_KEY_B64)
}

/// The RSA key for the test against OpenSSH 8.8 or newer, which refuses RSA
/// signatures with SHA-1 (`ssh-rsa`). `None`: the test reports SKIP.
///
/// `AIDEVBRIDGE_TEST_RSA_KEY` names a private RSA key file without a
/// passphrase (made once with `ssh-keygen -t rsa -b 3072 -N "" -f <file>`),
/// whose public half is in `~/.ssh/authorized_keys` of the test account on
/// the test host. Without the variable,
/// `rsa_key_authenticates_against_openssh_8_8_or_newer` stays a visible
/// SKIP.
pub fn rsa_key_path() -> Option<std::path::PathBuf> {
    std::env::var("AIDEVBRIDGE_TEST_RSA_KEY")
        .ok()
        .map(Into::into)
}

/// Connects to the test host, or returns `None` when none is configured.
pub async fn connect_test_host() -> Option<LiveHost> {
    let s = spec()?;
    let transport = RusshTransport::connect(&s, Arc::new(AcceptAll), &key_auth_method())
        .await
        .expect("Verbindung zum Testhost fehlgeschlagen");
    Some(LiveHost::new(transport))
}

/// What the app puts in front of each line to the test host: its macOS
/// `PATH` when `AIDEVBRIDGE_TEST_HOST_MACOS=1` says the host is a Mac
/// (`platform::MACOS_PATH`), else nothing. The app finds the system with
/// its probe; the tests take the variable, so a run against Linux sends no
/// line more than before.
pub fn live_test_prefix() -> &'static str {
    match std::env::var("AIDEVBRIDGE_TEST_HOST_MACOS").as_deref() {
        Ok("1") => aidevbridge_lib::platform::MACOS_PATH,
        _ => "",
    }
}

/// Where the app's scripts read process facts on the test host: `ps` and
/// `lsof` when `AIDEVBRIDGE_TEST_HOST_MACOS=1` says the host is a Mac, else
/// `/proc` (`platform::ProcessFacts`).
pub fn live_test_process_facts() -> aidevbridge_lib::platform::ProcessFacts {
    match std::env::var("AIDEVBRIDGE_TEST_HOST_MACOS").as_deref() {
        Ok("1") => aidevbridge_lib::platform::ProcessFacts::Ps,
        _ => aidevbridge_lib::platform::ProcessFacts::Proc,
    }
}

/// The test host's connection as the suites use it: the lines of a raw
/// `RusshTransport` with `live_test_prefix` in front, as the app's
/// `CommandTransport` sends them. Everything else goes to the transport
/// (`Deref`).
pub struct LiveHost {
    transport: RusshTransport,
    prefix: &'static str,
}

impl std::ops::Deref for LiveHost {
    type Target = RusshTransport;
    fn deref(&self) -> &RusshTransport {
        &self.transport
    }
}

impl LiveHost {
    pub fn new(transport: RusshTransport) -> Self {
        Self {
            transport,
            prefix: live_test_prefix(),
        }
    }

    /// `RusshTransport::open_attach` with the prefix in front of the attach
    /// line, as the app opens a terminal by name.
    pub async fn open_attach(
        &self,
        socket: &OwnSocket,
        session: &str,
        cols: u16,
        rows: u16,
    ) -> anyhow::Result<PtyHandle> {
        if self.prefix.is_empty() {
            return self
                .transport
                .open_attach(socket, session, cols, rows)
                .await;
        }
        let line = format!(
            "{}{}",
            self.prefix,
            aidevbridge_lib::transport::russh_transport::attach_command_line(socket, session)
        );
        let control = OperationControl::new(Duration::from_secs(15));
        Ok(self
            .transport
            .open_attach_pending(line, cols, rows, control, None)
            .await?
            .confirm())
    }
}

#[async_trait::async_trait]
impl Transport for LiveHost {
    async fn exec_with_deadline(
        &self,
        line: &str,
        timeout: Duration,
    ) -> anyhow::Result<ExecResult> {
        self.transport
            .exec_with_deadline(&format!("{}{line}", self.prefix), timeout)
            .await
    }
    async fn dispose(&self) {
        self.transport.dispose().await;
    }
}
