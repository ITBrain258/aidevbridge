// Crate name `aidevbridge_lib`, not `aidevbridge` (see common/mod.rs).
//! Live tests against a Windows host with psmux (host platforms spec
//! 2026-12-12 §3.1). Skipped unless `AIDEVBRIDGE_TEST_WINDOWS_HOST` names
//! one; `AIDEVBRIDGE_TEST_WINDOWS_USER`, `AIDEVBRIDGE_TEST_WINDOWS_KEY` (path
//! of a key without a passphrase) and `AIDEVBRIDGE_TEST_WINDOWS_HOST_KEY`
//! (the base64 part of its ed25519 host key) belong to it.
use aidevbridge_lib::ssh::auth::AuthMethod;
use aidevbridge_lib::transport::russh_transport::RusshTransport;
use aidevbridge_lib::transport::{HostKeyPolicy, HostSpec, Transport};
use aidevbridge_lib::winhost::worker::Worker;
use std::sync::Arc;
use std::time::{Duration, Instant};

struct Pinned(String);

#[async_trait::async_trait]
impl HostKeyPolicy for Pinned {
    async fn decide(&self, _: &str, _: u16, key_type: &str, key_b64: &str) -> bool {
        key_type == "ssh-ed25519" && key_b64 == self.0
    }
    fn known_key_types(&self, _: &str, _: u16) -> Vec<String> {
        vec!["ssh-ed25519".into()]
    }
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

async fn connect() -> Option<RusshTransport> {
    let Some(hostname) = env("AIDEVBRIDGE_TEST_WINDOWS_HOST") else {
        eprintln!("SKIP: AIDEVBRIDGE_TEST_WINDOWS_HOST not set; no SSH check run");
        return None;
    };
    let user = env("AIDEVBRIDGE_TEST_WINDOWS_USER").expect("AIDEVBRIDGE_TEST_WINDOWS_USER");
    let key = env("AIDEVBRIDGE_TEST_WINDOWS_KEY").expect("AIDEVBRIDGE_TEST_WINDOWS_KEY");
    let host_key =
        env("AIDEVBRIDGE_TEST_WINDOWS_HOST_KEY").expect("AIDEVBRIDGE_TEST_WINDOWS_HOST_KEY");
    let spec = HostSpec {
        hostname,
        port: 22,
        user,
    };
    Some(
        RusshTransport::connect(
            &spec,
            Arc::new(Pinned(host_key)),
            &AuthMethod::Key {
                path: key.into(),
                passphrase: None,
            },
        )
        .await
        .expect("connection to the Windows test host"),
    )
}

#[tokio::test]
async fn the_worker_starts_programs_and_survives_a_hung_one() {
    let Some(transport) = connect().await else {
        return;
    };
    let started = Instant::now();
    let worker = Worker::start(
        &transport,
        tokio::time::Instant::now() + Duration::from_secs(15),
    )
    .await
    .expect("the worker starts");
    eprintln!("[diag] worker ready after {:?}", started.elapsed());

    let t = Instant::now();
    let version = worker
        .run("psmux", &["-V"], Duration::from_secs(5))
        .await
        .expect("psmux -V");
    eprintln!("[diag] psmux -V in {:?}: {:?}", t.elapsed(), version.stdout);
    assert_eq!(version.code, 0, "{version:?}");
    assert!(version.stdout.contains("psmux "), "{version:?}");

    let missing = worker
        .run("no-such-program-aidevbridge", &[], Duration::from_secs(5))
        .await
        .unwrap_err();
    assert!(missing.to_string().contains("not found"), "{missing}");

    // A program that does not end is ended at its deadline; the worker goes on.
    let t = Instant::now();
    let hung = worker
        .run("ping", &["-n", "30", "127.0.0.1"], Duration::from_secs(2))
        .await
        .unwrap_err();
    assert!(hung.to_string().contains("did not finish"), "{hung}");
    assert!(t.elapsed() < Duration::from_secs(5), "{:?}", t.elapsed());
    assert!(worker.is_usable());
    let again = worker
        .run("psmux", &["-V"], Duration::from_secs(5))
        .await
        .expect("psmux -V after a hung program");
    assert_eq!(again.stdout, version.stdout);

    // Arguments arrive as they were sent: whoami prints its own name and
    // takes no argument, so an empty and a quoted argument are refused
    // alike, never run as code.
    let quoted = worker
        .run(
            "whoami",
            &["x\" & echo INJECTED & \""],
            Duration::from_secs(5),
        )
        .await
        .expect("whoami with a hostile argument");
    assert!(!quoted.stdout.contains("INJECTED"), "{quoted:?}");
    assert_ne!(quoted.code, 0, "{quoted:?}");

    drop(worker);
    transport.dispose().await;
}
