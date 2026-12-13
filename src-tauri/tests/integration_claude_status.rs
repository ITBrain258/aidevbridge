// Claude's status on a POSIX host through the app's own poll. The poll reads
// Claude's report (`claude agents --json`), then the parents of its rows,
// from `/proc` or, on a Mac, from `ps` (host platforms spec 2026-12-12 §12.4).
// It then binds each row to the session whose pane is an ancestor.
//
// Runs only with `AIDEVBRIDGE_TEST_CLAUDE=1`, against a test host where
// Claude Code is in `~/.local/bin`, logged in and past its first run. Claude
// reports a session only once its folder is trusted. So the test answers the
// trust question for its own throwaway folder, which leaves an entry in the
// account's `~/.claude.json`.
use aidevbridge_lib::commands::{
    ack_output_impl, close_terminal_impl, connect_host_with_known_hosts, create_session_impl,
    disconnect_host_impl, list_sessions_impl, open_terminal_impl, poll_sockets_impl,
    send_input_impl, AppState, HostSpecDto, OutputSink,
};
use aidevbridge_lib::remote;
use aidevbridge_lib::tmux::{OwnSocket, OwnTmuxClient};
use aidevbridge_lib::transport::Transport;
use common::PanicIfAskedSink;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
mod common;

#[derive(Clone)]
struct ChannelSink(mpsc::UnboundedSender<Vec<u8>>);

impl OutputSink for ChannelSink {
    fn send(&self, _host_id: &str, _session: &str, bytes: Vec<u8>) -> bool {
        self.0.send(bytes).is_ok()
    }
}

fn dto() -> Option<HostSpecDto> {
    let host = common::spec()?;
    Some(HostSpecDto {
        hostname: host.hostname,
        port: host.port,
        user: host.user,
        key_path: dirs::home_dir().map(|h| h.join(".ssh/id_ed25519").display().to_string()),
        passphrase: None,
        password: None,
    })
}

/// Reads the terminal until `marker` appears, acknowledging each chunk so
/// the flow control keeps going.
async fn output_until(
    state: &Arc<AppState>,
    host_id: &str,
    session: &str,
    rx: &mut mpsc::UnboundedReceiver<Vec<u8>>,
    marker: &str,
) {
    let mut seen = Vec::new();
    let end = tokio::time::Instant::now() + Duration::from_secs(30);
    while !String::from_utf8_lossy(&seen).contains(marker) {
        let chunk = tokio::time::timeout_at(end, rx.recv())
            .await
            .unwrap_or_else(|_| panic!("no {marker:?} in {:?}", String::from_utf8_lossy(&seen)))
            .expect("terminal output");
        let _ = ack_output_impl(state, host_id.into(), session.into(), chunk.len() as u32).await;
        seen.extend_from_slice(&chunk);
    }
}

async fn sh(t: &dyn Transport, script: &str, args: &[&str]) -> String {
    let mut argv = vec!["sh", "-c", script, "sh"];
    argv.extend_from_slice(args);
    let r = t.exec(&remote::build(&argv)).await.expect("host command");
    assert_eq!(r.code, 0, "{script}: {}", r.stderr);
    r.stdout.trim().to_string()
}

#[tokio::test]
async fn a_claude_started_in_a_session_gets_a_status_of_its_own() {
    if std::env::var("AIDEVBRIDGE_TEST_CLAUDE").as_deref() != Ok("1") {
        eprintln!("SKIP: AIDEVBRIDGE_TEST_CLAUDE is not 1");
        return;
    }
    let Some(spec) = dto() else { return };
    let helper = common::connect_test_host().await.expect("a test host");
    let folder = sh(&helper, "mktemp -d /tmp/abtest-claude.XXXXXX", &[]).await;

    let state = Arc::new(AppState::with_own_socket(common::test_socket_for("claude")));
    let host_id = connect_host_with_known_hosts(
        &state,
        spec,
        common::real_host_key(),
        std::env::temp_dir().join("aidevbridge-claude-status-known-hosts-unused"),
        Arc::new(PanicIfAskedSink),
        Duration::from_millis(300),
    )
    .await
    .expect("connect");
    let session = create_session_impl(&state, host_id.clone(), folder.clone(), None)
        .await
        .expect("create");
    let listed = list_sessions_impl(&state, host_id.clone())
        .await
        .expect("list");
    let session_id = listed
        .iter()
        .find(|row| row.display_name == session)
        .and_then(|row| row.session_id)
        .unwrap_or_else(|| panic!("{session:?} listed with its number: {listed:?}"));

    let (tx, mut rx) = mpsc::unbounded_channel();
    open_terminal_impl(
        &state,
        ChannelSink(tx),
        host_id.clone(),
        session.clone(),
        120,
        40,
    )
    .await
    .expect("open");
    tokio::time::sleep(Duration::from_secs(1)).await;
    send_input_impl(
        &state,
        host_id.clone(),
        session.clone(),
        b"claude\r".to_vec(),
    )
    .await
    .expect("input");
    // The question lists "No, exit" first and "Yes, I trust this folder"
    // second. Claude draws its menu before it reads keys, so a key sent at
    // once is lost.
    output_until(&state, &host_id, &session, &mut rx, "trust").await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    send_input_impl(&state, host_id.clone(), session.clone(), b"\x1b[B".to_vec())
        .await
        .expect("down");
    tokio::time::sleep(Duration::from_secs(1)).await;
    send_input_impl(&state, host_id.clone(), session.clone(), b"\r".to_vec())
        .await
        .expect("confirm");

    let started = Instant::now();
    let row = loop {
        let polled = poll_sockets_impl(&state, host_id.clone(), false)
            .await
            .expect("poll");
        let poll = polled.own.poll.expect("a poll result");
        let row = poll
            .sessions
            .into_iter()
            .find(|row| row.session_id == session_id)
            .expect("the session's row");
        if row.status != "unknown" && poll.agents_ok {
            break row;
        }
        assert!(
            started.elapsed() < Duration::from_secs(40),
            "no status from Claude: {row:?}"
        );
        while let Ok(chunk) = rx.try_recv() {
            let _ =
                ack_output_impl(&state, host_id.clone(), session.clone(), chunk.len() as u32).await;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    };
    eprintln!(
        "[diag] status with Claude after {:?}: {} ({})",
        started.elapsed(),
        row.status,
        row.status_reason
    );

    for _ in 0..2 {
        send_input_impl(&state, host_id.clone(), session.clone(), b"\x03".to_vec())
            .await
            .expect("Ctrl+C");
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    close_terminal_impl(&state, host_id.clone(), session.clone())
        .await
        .expect("close");
    OwnTmuxClient::new(&OwnSocket::new(state.own_socket.name()).unwrap())
        .kill_session(&helper, &session)
        .await
        .expect("kill");
    disconnect_host_impl(&state, host_id)
        .await
        .expect("disconnect");
    sh(&helper, r#"rm -rf -- "$1""#, &[&folder]).await;
}
