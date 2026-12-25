// Crate name `aidevbridge_lib`, not `aidevbridge` (see common/mod.rs).
//! Live tests against a Windows host with psmux (host platforms spec
//! 2026-12-12 §3.1). Skipped unless `AIDEVBRIDGE_TEST_WINDOWS_HOST` names
//! one; `AIDEVBRIDGE_TEST_WINDOWS_USER`, `AIDEVBRIDGE_TEST_WINDOWS_KEY` (path
//! of a key without a passphrase) and `AIDEVBRIDGE_TEST_WINDOWS_HOST_KEY`
//! (the base64 part of its ed25519 host key) belong to it.
use aidevbridge_lib::commands::{
    ack_output_impl, close_terminal_impl, connect_host_with_known_hosts, create_directory_impl,
    create_session_impl, disconnect_host_impl, kill_session_impl, list_directories_impl,
    list_sessions_impl, open_terminal_impl, poll_sockets_impl, resize_terminal_tagged_impl,
    run_preflight_impl, send_input_impl, AppState, HostSpecDto, OutputSink, ACK_WINDOW_BYTES,
};
use aidevbridge_lib::ssh::auth::AuthMethod;
use aidevbridge_lib::tmux::SocketKind;
use aidevbridge_lib::transport::russh_transport::RusshTransport;
use aidevbridge_lib::transport::{HostKeyPolicy, HostSpec, Transport};
use aidevbridge_lib::winhost::worker::Worker;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
mod common;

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

fn within(seconds: u64) -> tokio::time::Instant {
    tokio::time::Instant::now() + Duration::from_secs(seconds)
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
        .run("psmux", &["-V"], within(6), Duration::from_secs(5))
        .await
        .expect("psmux -V");
    eprintln!("[diag] psmux -V in {:?}: {:?}", t.elapsed(), version.stdout);
    assert_eq!(version.code, 0, "{version:?}");
    assert!(version.stdout.contains("psmux "), "{version:?}");

    let missing = worker
        .run(
            "no-such-program-aidevbridge",
            &[],
            within(6),
            Duration::from_secs(5),
        )
        .await
        .unwrap_err();
    assert!(missing.to_string().contains("not found"), "{missing}");

    // A program that does not end is ended at its deadline; the worker goes on.
    let t = Instant::now();
    let hung = worker
        .run(
            "ping",
            &["-n", "30", "127.0.0.1"],
            within(3),
            Duration::from_secs(2),
        )
        .await
        .unwrap_err();
    assert!(hung.to_string().contains("did not finish"), "{hung}");
    assert!(t.elapsed() < Duration::from_secs(5), "{:?}", t.elapsed());
    assert!(worker.is_usable());
    let again = worker
        .run("psmux", &["-V"], within(6), Duration::from_secs(5))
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
            within(6),
            Duration::from_secs(5),
        )
        .await
        .expect("whoami with a hostile argument");
    assert!(!quoted.stdout.contains("INJECTED"), "{quoted:?}");
    assert_ne!(quoted.code, 0, "{quoted:?}");

    drop(worker);
    transport.dispose().await;
}

#[derive(Clone)]
struct ChannelSink(mpsc::UnboundedSender<Vec<u8>>);

impl OutputSink for ChannelSink {
    fn send(&self, _: &str, _: &str, bytes: Vec<u8>) -> bool {
        self.0.send(bytes).is_ok()
    }
}

/// Waits until the terminal's output holds `marker`, acknowledging what
/// arrives so the flow control keeps sending.
async fn output_until(
    state: &Arc<AppState>,
    host_id: &str,
    session: &str,
    rx: &mut mpsc::UnboundedReceiver<Vec<u8>>,
    marker: &str,
) -> String {
    let mut seen = Vec::new();
    let end = tokio::time::Instant::now() + Duration::from_secs(15);
    while !String::from_utf8_lossy(&seen).contains(marker) {
        let chunk = tokio::time::timeout_at(end, rx.recv())
            .await
            .unwrap_or_else(|_| panic!("no {marker:?} in {:?}", String::from_utf8_lossy(&seen)))
            .expect("terminal output");
        let _ = ack_output_impl(state, host_id.into(), session.into(), chunk.len() as u32).await;
        seen.extend_from_slice(&chunk);
    }
    String::from_utf8_lossy(&seen).into_owned()
}

/// The whole way of a session through the app's commands on a Windows host:
/// created in a folder, listed, opened, typed into, polled and ended. Uses
/// the namespace `AIDEVBRIDGE_TEST_WINDOWS_SOCKET` (default `abtest_wcl`)
/// and the folder `AIDEVBRIDGE_TEST_WINDOWS_CWD` (default `C:\Users\Public`,
/// which every account can read and which is not the profile folder a
/// session would start in without `-c`).
#[tokio::test]
async fn a_session_is_created_listed_opened_and_ended_on_windows() {
    let Some(hostname) = env("AIDEVBRIDGE_TEST_WINDOWS_HOST") else {
        eprintln!("SKIP: AIDEVBRIDGE_TEST_WINDOWS_HOST not set; no SSH check run");
        return;
    };
    let user = env("AIDEVBRIDGE_TEST_WINDOWS_USER").expect("AIDEVBRIDGE_TEST_WINDOWS_USER");
    let key = env("AIDEVBRIDGE_TEST_WINDOWS_KEY").expect("AIDEVBRIDGE_TEST_WINDOWS_KEY");
    let host_key =
        env("AIDEVBRIDGE_TEST_WINDOWS_HOST_KEY").expect("AIDEVBRIDGE_TEST_WINDOWS_HOST_KEY");
    let socket = env("AIDEVBRIDGE_TEST_WINDOWS_SOCKET").unwrap_or_else(|| "abtest_wcl".into());
    let cwd = env("AIDEVBRIDGE_TEST_WINDOWS_CWD").unwrap_or_else(|| "C:\\Users\\Public".into());
    let state = Arc::new(AppState::with_own_socket(socket.clone()));
    let connect_app = || {
        connect_host_with_known_hosts(
            &state,
            HostSpecDto {
                hostname: hostname.clone(),
                port: 22,
                user: user.clone(),
                key_path: Some(key.clone()),
                passphrase: None,
                password: None,
            },
            format!("{hostname} ssh-ed25519 {host_key}\n"),
            std::env::temp_dir().join("aidevbridge_winhost_unused_known_hosts"),
            Arc::new(common::PanicIfAskedSink),
            Duration::from_millis(300),
        )
    };
    let host_id = connect_app().await.expect("connect");

    // An administrator's login: set `AIDEVBRIDGE_TEST_WINDOWS_ADMIN=1` for
    // such an account. As on a saved host, the first commands come before
    // any host check and work; the host check warns with the reason and
    // blocks nothing (spec §5, as decided on 2026-12-14).
    let admin = env("AIDEVBRIDGE_TEST_WINDOWS_ADMIN").as_deref() == Some("1");
    if admin {
        poll_sockets_impl(&state, host_id.clone(), false)
            .await
            .expect("poll");
        list_sessions_impl(&state, host_id.clone())
            .await
            .expect("list");
        let check = run_preflight_impl(&state, host_id.clone())
            .await
            .expect("host check");
        assert!(check.psmux_ok, "{check:?}");
        assert!(!check.account_ok, "{check:?}");
        assert_eq!(check.blocking_problem, None, "{check:?}");
        assert_eq!(
            check.warning.as_deref(),
            Some(aidevbridge_lib::winhost::account::ELEVATED)
        );
        list_directories_impl(&state, host_id.clone(), String::new(), false)
            .await
            .expect("profile folder");
        disconnect_host_impl(&state, host_id)
            .await
            .expect("disconnect");
        return;
    }

    // The poll as the first call after connecting starts the host shell
    // and may take longer than its 5 s once; the next one is fast.
    let t = Instant::now();
    poll_sockets_impl(&state, host_id.clone(), false)
        .await
        .expect("first poll");
    eprintln!(
        "[diag] first poll (probe, worker start) in {:?}",
        t.elapsed()
    );
    let t = Instant::now();
    poll_sockets_impl(&state, host_id.clone(), false)
        .await
        .expect("second poll");
    let second_poll = t.elapsed();
    eprintln!("[diag] second poll in {second_poll:?}");
    assert!(second_poll < Duration::from_secs(5), "{second_poll:?}");

    // Folders: the profile for an empty path, the drives at the root,
    // hidden folders only on request.
    let home = list_directories_impl(&state, host_id.clone(), String::new(), false)
        .await
        .expect("profile folder");
    assert!(home.path.ends_with(&format!("\\{user}")), "{:?}", home.path);
    assert!(
        !home.entries.iter().any(|e| e == "AppData"),
        "{:?}",
        home.entries
    );
    let with_hidden = list_directories_impl(&state, host_id.clone(), home.path.clone(), true)
        .await
        .expect("profile folder with hidden folders");
    assert!(
        with_hidden.entries.iter().any(|e| e == "AppData"),
        "{:?}",
        with_hidden.entries
    );
    let root = list_directories_impl(&state, host_id.clone(), "/".into(), false)
        .await
        .expect("drives");
    assert!(
        root.entries.iter().any(|e| e == "C:/"),
        "{:?}",
        root.entries
    );

    // The host check: the system passes, psmux and the account's rights
    // take the tool rows' place.
    let check = run_preflight_impl(&state, host_id.clone())
        .await
        .expect("host check");
    assert!(check.platform_ok, "{check:?}");
    assert!(check.psmux_ok, "{check:?}");
    assert!(check.account_ok, "{check:?}");
    assert_eq!(check.blocking_problem, None, "{check:?}");
    assert_eq!(check.warning, None, "{check:?}");

    let folder_name = format!("abwin-{}", std::process::id());
    let folder = create_directory_impl(&state, host_id.clone(), cwd.clone(), folder_name.clone())
        .await
        .expect("new folder");
    assert_eq!(folder, format!("{cwd}\\{folder_name}"));
    let again = create_directory_impl(&state, host_id.clone(), cwd.clone(), folder_name.clone())
        .await
        .expect_err("the same folder twice");
    assert_eq!(again, "exists");

    let t = Instant::now();
    let before = list_sessions_impl(&state, host_id.clone())
        .await
        .expect("first list");
    eprintln!(
        "[diag] list in {:?}: {} sessions",
        t.elapsed(),
        before.len()
    );
    let name = format!("abwin_{}", std::process::id());
    assert!(before.iter().all(|s| s.display_name != name));

    let t = Instant::now();
    let created = create_session_impl(&state, host_id.clone(), folder.clone(), Some(name.clone()))
        .await
        .expect("create");
    eprintln!("[diag] create in {:?}", t.elapsed());
    assert_eq!(created, name);
    let missing = format!("{cwd}\\aidevbridge-missing-{}", std::process::id());
    let error = create_session_impl(
        &state,
        host_id.clone(),
        missing,
        Some(format!("{name}_missing")),
    )
    .await
    .expect_err("a folder that does not exist");
    assert!(error.message.contains("does not exist"), "{error:?}");
    let duplicate =
        create_session_impl(&state, host_id.clone(), folder.clone(), Some(name.clone()))
            .await
            .expect_err("the same name twice");
    assert_eq!(duplicate.kind, "duplicate", "{duplicate:?}");

    let t = Instant::now();
    let listed = list_sessions_impl(&state, host_id.clone())
        .await
        .expect("list");
    eprintln!("[diag] list in {:?}", t.elapsed());
    assert!(
        listed
            .iter()
            .all(|s| s.display_name != format!("{name}_missing")),
        "{listed:?}"
    );
    let row = listed
        .iter()
        .find(|s| s.display_name == name)
        .expect("the new session is listed");
    let session_id = row.session_id.expect("a session id");
    assert_eq!(row.server_pid, None, "{row:?}");

    let (tx, mut rx) = mpsc::unbounded_channel();
    let t = Instant::now();
    open_terminal_impl(
        &state,
        ChannelSink(tx),
        host_id.clone(),
        name.clone(),
        120,
        30,
    )
    .await
    .expect("open");
    eprintln!("[diag] open in {:?}", t.elapsed());
    // The prompt names the folder the session started in.
    output_until(&state, &host_id, &name, &mut rx, &format!("{folder}>")).await;
    let marker = format!("ab-marker-{}", std::process::id());
    send_input_impl(
        &state,
        host_id.clone(),
        name.clone(),
        format!("echo {marker}\r").into_bytes(),
    )
    .await
    .expect("input");
    let output = output_until(&state, &host_id, &name, &mut rx, &marker).await;
    // No alternate screen: the terminal keeps its own scrollback.
    assert!(!output.contains("\x1b[?1049h"), "{output:?}");

    // A host shell of the test's own reads what psmux sees.
    let transport = connect().await.expect("a second connection");
    let own = Worker::start(&transport, within(15))
        .await
        .expect("the test's own host shell");
    let window_size = || async {
        let shown = own
            .run(
                "psmux",
                &[
                    "-L",
                    &socket,
                    "display-message",
                    "-p",
                    "-t",
                    &format!("={name}"),
                    "#{window_width}x#{window_height}",
                ],
                within(6),
                Duration::from_secs(5),
            )
            .await
            .expect("display-message");
        shown.stdout.trim().to_string()
    };
    // psmux 3.4.0 gives the window one row less than the terminal has,
    // with the status line off: 120x29 for 120x30.
    let before = window_size().await;
    let rows: u16 = before
        .strip_prefix("120x")
        .and_then(|rows| rows.parse().ok())
        .unwrap_or_else(|| panic!("window size {before:?}"));
    assert!(rows == 29 || rows == 30, "{before:?}");
    // A resize reaches the session's window.
    resize_terminal_tagged_impl(
        &state,
        host_id.clone(),
        SocketKind::App,
        name.clone(),
        100,
        40,
        None,
    )
    .await
    .expect("resize");
    let resized = Instant::now();
    let expected = format!("100x{}", rows + 10);
    let mut size = window_size().await;
    while size != expected && resized.elapsed() < Duration::from_secs(5) {
        tokio::time::sleep(Duration::from_millis(250)).await;
        size = window_size().await;
    }
    assert_eq!(size, expected);
    eprintln!(
        "[diag] window {before}, after the resize {size} in {:?}",
        resized.elapsed()
    );

    let t = Instant::now();
    let polled = poll_sockets_impl(&state, host_id.clone(), false)
        .await
        .expect("poll");
    eprintln!("[diag] poll in {:?}", t.elapsed());
    let poll = polled.own.poll.expect("a poll result");
    assert!(poll.complete);
    assert!(poll.sessions.iter().any(|row| row.session_id == session_id));

    // With `AIDEVBRIDGE_TEST_WINDOWS_CLAUDE=1`: Claude, started in the pane
    // and given no prompt, gets a status of its own from its report and the
    // process table. Claude reports a session only once its folder is
    // trusted; the test trusts its throwaway folder (an entry in the
    // account's Claude settings). psmux draws spaces as cursor moves, so the
    // wait looks for one word of the question. Ctrl+C twice ends Claude
    // again.
    if env("AIDEVBRIDGE_TEST_WINDOWS_CLAUDE").as_deref() == Some("1") {
        send_input_impl(&state, host_id.clone(), name.clone(), b"claude\r".to_vec())
            .await
            .expect("input");
        output_until(&state, &host_id, &name, &mut rx, "confirm").await;
        // Claude draws its menu before it reads keys; a key sent at once is
        // lost.
        tokio::time::sleep(Duration::from_secs(2)).await;
        send_input_impl(&state, host_id.clone(), name.clone(), b"\x1b[B".to_vec())
            .await
            .expect("down");
        tokio::time::sleep(Duration::from_secs(1)).await;
        send_input_impl(&state, host_id.clone(), name.clone(), b"\r".to_vec())
            .await
            .expect("confirm");
        let end = Instant::now() + Duration::from_secs(40);
        let row = loop {
            let polled = poll_sockets_impl(&state, host_id.clone(), false)
                .await
                .expect("poll with Claude");
            let poll = polled.own.poll.expect("a poll result");
            let row = poll
                .sessions
                .into_iter()
                .find(|row| row.session_id == session_id)
                .expect("the session's row");
            if row.status != "unknown" && poll.agents_ok {
                break row;
            }
            assert!(Instant::now() < end, "no status from Claude: {row:?}");
            // Acknowledge what Claude draws, so the flow control keeps going.
            while let Ok(chunk) = rx.try_recv() {
                let _ = ack_output_impl(&state, host_id.clone(), name.clone(), chunk.len() as u32)
                    .await;
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        };
        eprintln!(
            "[diag] status with Claude: {} ({})",
            row.status, row.status_reason
        );
        for _ in 0..2 {
            send_input_impl(&state, host_id.clone(), name.clone(), b"\x03".to_vec())
                .await
                .expect("Ctrl+C");
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    close_terminal_impl(&state, host_id.clone(), name.clone())
        .await
        .expect("close");

    // The session outlives the connection: after a disconnect and a new
    // connect, with a new host shell, it is listed again.
    disconnect_host_impl(&state, host_id.clone())
        .await
        .expect("disconnect");
    let host_id = connect_app().await.expect("reconnect");
    let again = list_sessions_impl(&state, host_id.clone())
        .await
        .expect("list after reconnecting");
    assert!(
        again
            .iter()
            .any(|s| s.display_name == name && s.session_id == Some(session_id)),
        "{again:?}"
    );

    kill_session_impl(
        &state,
        host_id.clone(),
        SocketKind::App,
        name.clone(),
        None,
        None,
        None,
    )
    .await
    .expect("kill");
    let after = list_sessions_impl(&state, host_id.clone())
        .await
        .expect("list after kill");
    assert!(after.iter().all(|s| s.display_name != name), "{after:?}");

    // The app has no command to remove a folder, and none can while a
    // session's programs hold it as their folder: the test's own host
    // shell removes it after the kill.
    let removed = own
        .run(
            "cmd",
            &["/d", "/c", "rmdir", &folder],
            within(6),
            Duration::from_secs(5),
        )
        .await
        .expect("rmdir");
    assert_eq!(removed.code, 0, "{removed:?}");
    drop(own);
    transport.dispose().await;
    let parent = list_directories_impl(&state, host_id.clone(), cwd.clone(), true)
        .await
        .expect("the test folder's parent");
    assert!(
        !parent.entries.contains(&folder_name),
        "{:?}",
        parent.entries
    );
    disconnect_host_impl(&state, host_id)
        .await
        .expect("disconnect");
}

/// The app's state on the test host, in the namespace `<socket>_<suffix>`,
/// with the host's id and the folder for sessions. `None` without a host.
async fn app_on_the_host(suffix: &str) -> Option<(Arc<AppState>, String, String)> {
    let Some(hostname) = env("AIDEVBRIDGE_TEST_WINDOWS_HOST") else {
        eprintln!("SKIP: AIDEVBRIDGE_TEST_WINDOWS_HOST not set; no SSH check run");
        return None;
    };
    let host_key =
        env("AIDEVBRIDGE_TEST_WINDOWS_HOST_KEY").expect("AIDEVBRIDGE_TEST_WINDOWS_HOST_KEY");
    let socket = env("AIDEVBRIDGE_TEST_WINDOWS_SOCKET").unwrap_or_else(|| "abtest_wcl".into());
    let cwd = env("AIDEVBRIDGE_TEST_WINDOWS_CWD").unwrap_or_else(|| "C:\\Users\\Public".into());
    let state = Arc::new(AppState::with_own_socket(format!("{socket}_{suffix}")));
    let host_id = connect_host_with_known_hosts(
        &state,
        HostSpecDto {
            hostname: hostname.clone(),
            port: 22,
            user: env("AIDEVBRIDGE_TEST_WINDOWS_USER").expect("AIDEVBRIDGE_TEST_WINDOWS_USER"),
            key_path: env("AIDEVBRIDGE_TEST_WINDOWS_KEY"),
            passphrase: None,
            password: None,
        },
        format!("{hostname} ssh-ed25519 {host_key}\n"),
        std::env::temp_dir().join("aidevbridge_winhost_unused_known_hosts"),
        Arc::new(common::PanicIfAskedSink),
        Duration::from_millis(300),
    )
    .await
    .expect("connect");
    Some((state, host_id, cwd))
}

/// Endless output on a Windows host: while nobody acknowledges, it stops at
/// the ack window; with the acknowledgements it goes on, and once the program
/// has ended the terminal takes input again. psmux sends the changes of the
/// screen and not the raw output, so the lines differ in every column.
///
/// A folder made through the app ends the program, so that this test does not
/// depend on Ctrl+C, which has a test of its own.
#[tokio::test]
async fn endless_output_waits_for_acknowledgements_on_windows() {
    let Some((state, host_id, cwd)) = app_on_the_host("flood").await else {
        return;
    };
    let name = format!("abflood_{}", std::process::id());
    create_session_impl(&state, host_id.clone(), cwd.clone(), Some(name.clone()))
        .await
        .expect("create");
    let (tx, mut rx) = mpsc::unbounded_channel();
    open_terminal_impl(
        &state,
        ChannelSink(tx),
        host_id.clone(),
        name.clone(),
        240,
        60,
    )
    .await
    .expect("open");
    output_until(&state, &host_id, &name, &mut rx, &format!("{cwd}>")).await;

    let stop = format!("abflood-{}.stop", std::process::id());
    let line = "%i ".repeat(28);
    let flood = format!(
        "cmd /d /c \"for /L %i in (1,1,100000000) do @if exist {stop} (exit) else echo {line}\"\r"
    );
    send_input_impl(&state, host_id.clone(), name.clone(), flood.into_bytes())
        .await
        .expect("start the flood");
    let started = Instant::now();
    let (mut total, mut events) = (0u64, 0u32);
    while let Ok(Some(chunk)) = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await {
        total += chunk.len() as u64;
        events += 1;
        assert!(
            started.elapsed() < Duration::from_secs(180),
            "still sending after 180 s: {total} bytes"
        );
    }
    eprintln!(
        "[diag] without acknowledgements: {total} bytes in {events} events, silent after {:?}",
        started.elapsed()
    );
    assert!(
        total > ACK_WINDOW_BYTES * 3 / 4 && total <= ACK_WINDOW_BYTES + ACK_WINDOW_BYTES / 2,
        "the silence must come from the closed ack window ({ACK_WINDOW_BYTES}): {total}"
    );

    ack_output_impl(&state, host_id.clone(), name.clone(), total as u32)
        .await
        .expect("acknowledge");
    let resumed = Instant::now();
    let mut more = 0;
    while more < 64 * 1024 {
        let chunk = tokio::time::timeout(Duration::from_secs(15), rx.recv())
            .await
            .unwrap_or_else(|_| panic!("only {more} bytes after the acknowledgement"))
            .expect("terminal output");
        more += chunk.len();
        let _ = ack_output_impl(&state, host_id.clone(), name.clone(), chunk.len() as u32).await;
    }
    eprintln!("[diag] {more} bytes more in {:?}", resumed.elapsed());

    let stop = create_directory_impl(&state, host_id.clone(), cwd.clone(), stop)
        .await
        .expect("the folder that ends the flood");
    output_until(&state, &host_id, &name, &mut rx, &format!("{cwd}>")).await;
    let marker = format!("ab-after-flood-{}", std::process::id());
    let typed = Instant::now();
    send_input_impl(
        &state,
        host_id.clone(),
        name.clone(),
        format!("echo {marker}\r").into_bytes(),
    )
    .await
    .expect("input after the flood");
    output_until(&state, &host_id, &name, &mut rx, &marker).await;
    eprintln!(
        "[diag] input after the flood shown in {:?}",
        typed.elapsed()
    );

    kill_session_impl(
        &state,
        host_id.clone(),
        SocketKind::App,
        name.clone(),
        None,
        None,
        None,
    )
    .await
    .expect("kill");
    let transport = connect().await.expect("a second connection");
    let own = Worker::start(&transport, within(15))
        .await
        .expect("the test's own host shell");
    let removed = own
        .run(
            "cmd",
            &["/d", "/c", "rmdir", &stop],
            within(6),
            Duration::from_secs(5),
        )
        .await
        .expect("rmdir");
    assert_eq!(removed.code, 0, "{removed:?}");
    drop(own);
    transport.dispose().await;
    disconnect_host_impl(&state, host_id)
        .await
        .expect("disconnect");
}

/// Input sent the moment psmux's client turns bracketed paste on arrives
/// whole. What comes before that is thrown away by the client, so the app
/// holds typed input back until then (`OpenedTerminal`). The colours it asks
/// for are not answered here; it goes on without them.
#[tokio::test]
async fn input_from_the_bracketed_paste_sign_on_arrives_on_windows() {
    let Some((state, host_id, cwd)) = app_on_the_host("early").await else {
        return;
    };
    let name = format!("abearly_{}", std::process::id());
    create_session_impl(&state, host_id.clone(), cwd.clone(), Some(name.clone()))
        .await
        .expect("create");
    for number in 1..=8 {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let started = Instant::now();
        let opened = open_terminal_impl(
            &state,
            ChannelSink(tx),
            host_id.clone(),
            name.clone(),
            100,
            30,
        )
        .await
        .expect("open");
        assert!(opened.input_waits_for_bracketed_paste);
        output_until(&state, &host_id, &name, &mut rx, "\x1b[?2004h").await;
        eprintln!("[diag] open {number}: sign after {:?}", started.elapsed());
        // The inner cmd drops the caret, so only its answer has the marker.
        let marker = format!("ab-early-{number}-end");
        let typed = marker.replace("-early", "-^early");
        send_input_impl(
            &state,
            host_id.clone(),
            name.clone(),
            format!("cmd /d /c \"echo {typed}\"\r").into_bytes(),
        )
        .await
        .expect("type");
        output_until(&state, &host_id, &name, &mut rx, &marker).await;
        close_terminal_impl(&state, host_id.clone(), name.clone())
            .await
            .expect("close");
    }
    kill_session_impl(
        &state,
        host_id.clone(),
        SocketKind::App,
        name,
        None,
        None,
        None,
    )
    .await
    .expect("kill");
    disconnect_host_impl(&state, host_id)
        .await
        .expect("disconnect");
}

/// Ctrl+C ends a program in a session the app created: in the first session
/// of a namespace and in one beside it, each with a psmux server of its own.
#[tokio::test]
async fn ctrl_c_ends_a_program_on_windows() {
    let Some((state, host_id, cwd)) = app_on_the_host("ctrlc").await else {
        return;
    };
    for number in 1..=2 {
        let name = format!("abctrlc_{}_{number}", std::process::id());
        create_session_impl(&state, host_id.clone(), cwd.clone(), Some(name.clone()))
            .await
            .expect("create");
        let (tx, mut rx) = mpsc::unbounded_channel();
        open_terminal_impl(
            &state,
            ChannelSink(tx),
            host_id.clone(),
            name.clone(),
            100,
            30,
        )
        .await
        .expect("open");
        output_until(&state, &host_id, &name, &mut rx, &format!("{cwd}>")).await;
        let type_in = |text: String| {
            send_input_impl(&state, host_id.clone(), name.clone(), text.into_bytes())
        };
        type_in("ping -t 127.0.0.1\r".into()).await.expect("ping");
        output_until(&state, &host_id, &name, &mut rx, "TTL=").await;
        type_in("\x03".into()).await.expect("Ctrl+C");
        tokio::time::sleep(Duration::from_secs(1)).await;
        // The inner cmd drops the caret, so only its answer has the marker,
        // whatever the session's shell is. It answers only after ping's end.
        let marker = format!("ab-prompt-{number}");
        let typed = marker.replace("-prompt", "-^prompt");
        type_in(format!("cmd /d /c \"echo {typed}\"\r"))
            .await
            .expect("type");
        output_until(&state, &host_id, &name, &mut rx, &marker).await;
    }
    for number in 1..=2 {
        let name = format!("abctrlc_{}_{number}", std::process::id());
        kill_session_impl(
            &state,
            host_id.clone(),
            SocketKind::App,
            name,
            None,
            None,
            None,
        )
        .await
        .expect("kill");
    }
    disconnect_host_impl(&state, host_id)
        .await
        .expect("disconnect");
}
