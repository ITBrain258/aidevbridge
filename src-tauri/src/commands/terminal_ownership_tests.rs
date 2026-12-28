use super::*;
use crate::connection::tests::Fixture;
use crate::platform::HostPlatform;
use crate::transport::russh_transport::SLOT_WAIT;
use tokio::time::timeout;

const END: Duration = Duration::from_secs(8);
type TaggedOutput = Arc<std::sync::Mutex<Vec<(String, Vec<u8>)>>>;

#[derive(Default, Clone)]
struct Recorded {
    output: TaggedOutput,
    lost: Arc<std::sync::Mutex<Vec<String>>>,
}

impl OutputSink for Recorded {
    fn send(&self, _: &str, _: &str, _: Vec<u8>) -> bool {
        panic!("pump must include opening identity")
    }
    fn send_open(&self, _: &str, _: &str, open_id: &str, bytes: Vec<u8>) -> bool {
        self.output.lock().unwrap().push((open_id.into(), bytes));
        true
    }
    fn connection_lost_open(&self, _: &str, _: &str, open_id: &str) {
        self.lost.lock().unwrap().push(open_id.into());
    }
}

impl Recorded {
    async fn wait_output(&self, id: &str) {
        timeout(END, async {
            while !self
                .output
                .lock()
                .unwrap()
                .iter()
                .any(|(open_id, _)| open_id == id)
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("current output");
    }
}

async fn connected() -> (Fixture, Arc<AppState>) {
    connected_on(Some(HostPlatform::Linux)).await
}

async fn connected_on(platform: Option<HostPlatform>) -> (Fixture, Arc<AppState>) {
    let fixture = Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    if let Some(platform) = platform {
        host.assume_platform(platform);
    }
    let state = Arc::new(AppState::with_own_socket("hermetic_socket".into()));
    host.start_monitor();
    state
        .hosts
        .lock()
        .unwrap()
        .insert("hermetic-h0".into(), HostSlot::Ready(host));
    (fixture, state)
}

fn open(
    state: &Arc<AppState>,
    sink: &Recorded,
    id: &str,
) -> tokio::task::JoinHandle<Result<OpenedTerminal, String>> {
    open_session(state, sink, "same-session", id)
}

/// Like `open`, for a session of its own: tiles of the same host need
/// different keys.
fn open_session(
    state: &Arc<AppState>,
    sink: &Recorded,
    session: &str,
    id: &str,
) -> tokio::task::JoinHandle<Result<OpenedTerminal, String>> {
    let state = state.clone();
    let sink = sink.clone();
    let session = session.to_string();
    let id = id.to_string();
    tokio::spawn(async move {
        open_terminal_tagged_impl(
            &state,
            sink,
            "hermetic-h0".into(),
            SocketKind::App,
            session,
            80,
            24,
            id,
            None,
        )
        .await
    })
}

/// Opens "tile-0" to "tile-7" one after the other (session and open id are
/// the same; at most four opens run per host) and waits for their first
/// output. Then all eight PTY slots of the terminal connection are taken.
async fn open_eight(state: &Arc<AppState>, sink: &Recorded) {
    for index in 0..8 {
        let name = format!("tile-{index}");
        timeout(END, open_session(state, sink, &name, &name))
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        sink.wait_output(&name).await;
    }
}

/// Waits until the open of `session` is registered as pending. Without a
/// binding it is then waiting at the channel admission (`reserve` and the
/// admission run straight after each other); if it ends before that, the
/// test fails with its result.
async fn wait_until_pending(
    state: &Arc<AppState>,
    opening: &mut tokio::task::JoinHandle<Result<OpenedTerminal, String>>,
    session: &str,
) {
    let key = session_key("hermetic-h0", SocketKind::App, session);
    tokio::select! {
        result = opening => panic!("the open must wait for a channel: {result:?}"),
        waited = timeout(END, async {
            while !state.terminals.lock().unwrap().pending.contains_key(&key) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }) => waited.expect("pending terminal open"),
    }
}

async fn finish(fixture: Fixture, state: Arc<AppState>) {
    timeout(END, disconnect_host_impl(&state, "hermetic-h0".into()))
        .await
        .unwrap()
        .unwrap();
    assert!(state.terminals.lock().unwrap().pending.is_empty());
    assert!(state.terminals.lock().unwrap().is_empty());
    fixture.finish(2).await;
}

#[tokio::test]
async fn late_open_after_tagged_close_cannot_publish_and_old_commands_cannot_touch_the_replacement()
{
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    fixture.hold_terminal_opens();
    let mut old = open(&state, &sink, "opening-old");
    fixture.wait_pending_opens(1).await;
    close_terminal_tagged_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::App,
        "same-session".into(),
        Some("opening-old".into()),
    )
    .unwrap();
    assert!(timeout(END, &mut old).await.unwrap().unwrap().is_err());
    fixture.release_terminal_opens().await;
    let mut current = open(&state, &sink, "opening-current");
    timeout(END, &mut current).await.unwrap().unwrap().unwrap();
    sink.wait_output("opening-current").await;
    assert_eq!(
        fixture.pty_requests(),
        1,
        "the cancelled late open must never send PTY or attach"
    );
    assert!(sink
        .output
        .lock()
        .unwrap()
        .iter()
        .all(|(id, _)| id == "opening-current"));
    assert!(sink.lost.lock().unwrap().is_empty());
    close_terminal_tagged_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::App,
        "same-session".into(),
        Some("opening-old".into()),
    )
    .unwrap();
    assert!(state.has_terminal("hermetic-h0", "same-session").await);
    assert!(send_input_tagged_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::App,
        "same-session".into(),
        b"old-input".to_vec(),
        Some("opening-old".into())
    )
    .await
    .is_err());
    assert!(resize_terminal_tagged_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::App,
        "same-session".into(),
        99,
        35,
        Some("opening-old".into())
    )
    .await
    .is_err());
    let ack = state
        .terminals
        .lock()
        .unwrap()
        .get(&session_key("hermetic-h0", SocketKind::App, "same-session"))
        .unwrap()
        .ack
        .clone();
    let before = ack.window.lock().unwrap().in_flight();
    assert!(before > 0);
    ack_output_tagged_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::App,
        "same-session".into(),
        1,
        Some("opening-old".into()),
    )
    .unwrap();
    assert_eq!(ack.window.lock().unwrap().in_flight(), before);
    ack_output_tagged_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::App,
        "same-session".into(),
        1,
        Some("opening-current".into()),
    )
    .unwrap();
    assert_eq!(ack.window.lock().unwrap().in_flight(), before - 1);
    finish(fixture, state).await;
    assert!(sink.lost.lock().unwrap().is_empty());
}

#[tokio::test]
async fn replacement_of_a_pending_open_survives_the_old_callers_drop() {
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    fixture.hold_terminal_opens();
    let mut old = open(&state, &sink, "opening-a");
    fixture.wait_pending_opens(1).await;
    let mut replacement = open(&state, &sink, "opening-b");
    fixture.wait_pending_opens(2).await;
    assert!(timeout(END, &mut old).await.unwrap().unwrap().is_err());
    assert_eq!(
        state
            .terminals
            .lock()
            .unwrap()
            .pending
            .get(&session_key("hermetic-h0", SocketKind::App, "same-session"))
            .unwrap()
            .open_id,
        "opening-b"
    );
    fixture.release_terminal_opens().await;
    timeout(END, &mut replacement)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    sink.wait_output("opening-b").await;
    assert_eq!(fixture.pty_requests(), 1);
    assert!(sink
        .output
        .lock()
        .unwrap()
        .iter()
        .all(|(id, _)| id == "opening-b"));
    finish(fixture, state).await;
}

#[tokio::test]
async fn disconnect_invalidates_unpublished_open_and_joins_without_emitting_late_output() {
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    fixture.hold_terminal_opens();
    let mut pending = open(&state, &sink, "before-disconnect");
    fixture.wait_pending_opens(1).await;
    timeout(END, disconnect_host_impl(&state, "hermetic-h0".into()))
        .await
        .unwrap()
        .unwrap();
    assert!(timeout(END, &mut pending).await.unwrap().unwrap().is_err());
    fixture.release_terminal_opens().await;
    assert!(state.terminals.lock().unwrap().pending.is_empty());
    assert!(sink.output.lock().unwrap().is_empty());
    assert!(sink.lost.lock().unwrap().is_empty());
    fixture.finish(2).await;
    assert!(sink.output.lock().unwrap().is_empty());
}

#[tokio::test]
async fn active_terminal_pumps_do_not_keep_the_app_state_alive() {
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    let mut opening = open(&state, &sink, "drop-app-state");
    timeout(END, &mut opening).await.unwrap().unwrap().unwrap();
    sink.wait_output("drop-app-state").await;
    let weak = Arc::downgrade(&state);
    drop(state);
    timeout(END, async {
        while weak.upgrade().is_some() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("no pump/AppState/HostConnection reference cycle");
    fixture.finish(2).await;
}

#[tokio::test]
async fn duplicate_name_does_not_hide_an_unconfirmed_restore_mutation() {
    let (fixture, state) = connected().await;
    fixture.script_control(vec![
        // `tmux -V` before the create: the shell prints nothing with it.
        (Some(0), "tmux 3.4\n", ""),
        (Some(0), "", ""),
        (Some(0), "", ""),
        (Some(0), "", ""),
        (Some(0), "", ""),
        (Some(1), "", "duplicate session: selected-name"),
        (None, "", ""),
    ]);
    let error = create_session_impl(
        &state,
        "hermetic-h0".into(),
        "/fixture".into(),
        Some("selected-name".into()),
    )
    .await
    .unwrap_err();
    assert_eq!(error.kind, "outcome_unknown");
    assert!(
        error.message.contains("already exists"),
        "{}",
        error.message
    );
    assert!(error.message.contains("Cleanup outcome"));
    assert_eq!(
        fixture.command_count(),
        7,
        "no retry or fresh cleanup after the unconfirmed restore"
    );
    finish(fixture, state).await;
}

#[tokio::test]
async fn an_unconfirmed_kill_ends_its_message_with_a_readable_ssh_sentence() {
    let (fixture, state) = connected().await;
    // No exit status for the kill-session that went out: the outcome is
    // open.
    fixture.script_control(vec![(None, "", "")]);
    let message = kill_session_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::App,
        "victim".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap_err();
    assert!(
        message.starts_with("The remote operation may have taken effect"),
        "{message}"
    );
    assert!(
        message
            .ends_with("before trying again. The SSH command failed (read, missing exit status)."),
        "{message}"
    );
    assert_eq!(
        fixture.command_count(),
        1,
        "no verification after the open outcome"
    );
    finish(fixture, state).await;
}

#[tokio::test]
async fn a_bound_kill_without_a_measured_version_is_not_reported_done() {
    let (fixture, state) = connected().await;
    // The bound kill-session succeeds, but `tmux -V` gives no measured
    // version: the checking list cannot run, and the outcome stays open.
    fixture.script_control(vec![
        (Some(0), "", ""),
        (Some(127), "", "sh: tmux: not found"),
    ]);
    let message = kill_session_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::App,
        "victim".into(),
        Some(0),
        Some(50),
        Some(1000),
    )
    .await
    .unwrap_err();
    assert_eq!(
        message,
        "The remote operation may have taken effect, but its final outcome could not be \
         confirmed. Refresh the session list before trying again. The end of the selected \
         session could not be verified; it may already have ended."
    );
    assert_eq!(fixture.command_count(), 2, "kill and version, no list");
    finish(fixture, state).await;
}

/// When tmux answers the bound kill with "no server", `operation_error` puts
/// no open-outcome sentence in front. If the end then stays unproven, the
/// message still asks for a fresh list.
#[tokio::test]
async fn a_bound_kill_answered_with_no_server_and_left_unverified_asks_for_a_refresh() {
    let (fixture, state) = connected().await;
    fixture.script_control(vec![
        (
            Some(1),
            "",
            "no server running on /tmp/tmux-1000/hermetic_socket\n",
        ),
        (Some(127), "", "sh: tmux: not found"),
    ]);
    let message = kill_session_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::App,
        "victim".into(),
        Some(0),
        Some(50),
        Some(1000),
    )
    .await
    .unwrap_err();
    assert_eq!(
        message,
        "The end of the selected session could not be verified; it may already have ended. \
         Refresh the session list before trying again."
    );
    assert_eq!(fixture.command_count(), 2, "kill and version, no list");
    finish(fixture, state).await;
}

/// Spec 2026-10-19 §8.1, replacing at the limit: with eight open terminals
/// all PTY slots are taken. Closing and opening at once waits until the old
/// channel is closed, instead of failing at the channel limit.
#[tokio::test]
async fn replace_at_eight_open_waits_until_the_old_channel_is_closed() {
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    open_eight(&state, &sink).await;
    close_terminal_tagged_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::App,
        "tile-0".into(),
        Some("tile-0".into()),
    )
    .unwrap();
    timeout(END, open_session(&state, &sink, "tile-8", "tile-8"))
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    sink.wait_output("tile-8").await;
    assert_eq!(fixture.channel_opens(1), 9);
    finish(fixture, state).await;
}

/// Replacing at the limit with a slow close. The new open waits `SLOT_WAIT`
/// for the slot and then fails with the raw text of the PTY limit, never
/// with that of the pump limit, without sending an Open. Once the old
/// channel is closed, it succeeds.
#[tokio::test]
async fn replace_with_slow_close_reports_capacity_after_the_slot_wait() {
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    open_eight(&state, &sink).await;
    fixture.hold_terminal_closes();
    close_terminal_tagged_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::App,
        "tile-0".into(),
        Some("tile-0".into()),
    )
    .unwrap();
    let started = tokio::time::Instant::now();
    let refused = timeout(END, open_session(&state, &sink, "tile-8", "tile-8"))
        .await
        .unwrap()
        .unwrap();
    assert!(
        started.elapsed() >= SLOT_WAIT,
        "the replacing open must wait for the slot first"
    );
    assert_eq!(
        refused,
        Err("Terminal operation failed during Admission: Capacity".to_string())
    );
    fixture.release_terminal_closes();
    timeout(END, open_session(&state, &sink, "tile-8", "tile-8-retry"))
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    sink.wait_output("tile-8-retry").await;
    // The refused open sent no Open: eight plus the new one.
    assert_eq!(fixture.channel_opens(1), 9);
    finish(fixture, state).await;
}

/// Spec 2026-10-19 §8.1: if the tile closes while its open waits for a
/// channel, the open ends at once as cancelled and has sent nothing; the
/// slot and the permit stay free for the next one.
#[tokio::test]
async fn close_ends_a_waiting_open_as_cancelled_without_open() {
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    open_eight(&state, &sink).await;
    let begun = tokio::time::Instant::now();
    let mut waiting = open_session(&state, &sink, "tile-8", "tile-8");
    wait_until_pending(&state, &mut waiting, "tile-8").await;
    close_terminal_tagged_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::App,
        "tile-8".into(),
        Some("tile-8".into()),
    )
    .unwrap();
    assert_eq!(
        timeout(END, &mut waiting).await.unwrap().unwrap(),
        Err("Terminal operation failed during Admission: Cancelled".to_string())
    );
    assert!(
        begun.elapsed() < SLOT_WAIT,
        "the cancel must end the wait at once"
    );
    close_terminal_tagged_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::App,
        "tile-0".into(),
        Some("tile-0".into()),
    )
    .unwrap();
    timeout(END, open_session(&state, &sink, "tile-9", "tile-9"))
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    // The cancelled open sent no Open: eight plus "tile-9".
    assert_eq!(fixture.channel_opens(1), 9);
    assert!(!sink
        .output
        .lock()
        .unwrap()
        .iter()
        .any(|(id, _)| id == "tile-8"));
    finish(fixture, state).await;
}

/// Spec 2026-10-19 §8.1: if the host disconnects while an open waits for a
/// channel, the open ends at once with the transport, without late output
/// and without a lost-connection report.
#[tokio::test]
async fn disconnect_ends_a_waiting_open_at_once() {
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    open_eight(&state, &sink).await;
    let mut waiting = open_session(&state, &sink, "tile-8", "tile-8");
    wait_until_pending(&state, &mut waiting, "tile-8").await;
    timeout(END, disconnect_host_impl(&state, "hermetic-h0".into()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        timeout(END, &mut waiting).await.unwrap().unwrap(),
        Err("Terminal operation failed during Admission: Unavailable".to_string())
    );
    assert!(state.terminals.lock().unwrap().pending.is_empty());
    assert!(state.terminals.lock().unwrap().is_empty());
    assert!(!sink
        .output
        .lock()
        .unwrap()
        .iter()
        .any(|(id, _)| id == "tile-8"));
    assert!(sink.lost.lock().unwrap().is_empty());
    fixture.finish(2).await;
}

/// Spec 2026-10-19 §8.3: the frontend recognizes a channel limit by its raw
/// text (`CAPACITY_ERRORS` in `src/views/grid.ts`). With four opens of a
/// host pending, `reserve` refuses the fifth with exactly this text.
#[tokio::test]
async fn fifth_pending_open_of_a_host_names_the_known_raw_text() {
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    fixture.hold_terminal_opens();
    let held: Vec<_> = (0..4)
        .map(|index| {
            let name = format!("held-{index}");
            open_session(&state, &sink, &name, &name)
        })
        .collect();
    fixture.wait_pending_opens(4).await;
    assert_eq!(
        timeout(END, open_session(&state, &sink, "fifth", "fifth"))
            .await
            .unwrap()
            .unwrap(),
        Err("too many terminal setups are already pending for this host".to_string())
    );
    fixture.release_terminal_opens().await;
    for opening in held {
        timeout(END, opening).await.unwrap().unwrap().unwrap();
    }
    finish(fixture, state).await;
}

/// Default socket spec 2026-10-25 §5, §6.5: the socket is part of the key. A
/// `kill_session` on the default socket refuses before it touches anything,
/// and commands for the default socket do not hit the same-named terminal
/// of the own socket.
#[tokio::test]
async fn the_default_socket_neither_ends_nor_touches_a_same_named_own_terminal() {
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    timeout(END, open(&state, &sink, "own"))
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    sink.wait_output("own").await;
    for (session_id, server_pid, server_start_time) in
        [(None, None, None), (Some(1), Some(2), Some(3))]
    {
        assert_eq!(
            kill_session_impl(
                &state,
                "hermetic-h0".into(),
                SocketKind::Default,
                "same-session".into(),
                session_id,
                server_pid,
                server_start_time,
            )
            .await,
            Err(FOREIGN_SESSION.to_string())
        );
    }
    assert_eq!(
        kill_session_impl(
            &state,
            "not-connected".into(),
            SocketKind::Default,
            "same-session".into(),
            None,
            None,
            None,
        )
        .await,
        Err(FOREIGN_SESSION.to_string()),
        "the refusal comes before the host lookup"
    );
    close_terminal_tagged_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::Default,
        "same-session".into(),
        None,
    )
    .unwrap();
    assert!(send_input_tagged_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::Default,
        "same-session".into(),
        b"x".to_vec(),
        None,
    )
    .await
    .is_err());
    assert!(state.has_terminal("hermetic-h0", "same-session").await);
    assert!(sink.lost.lock().unwrap().is_empty());
    finish(fixture, state).await;
}

/// Default socket spec 2026-10-25 §6.4: on the default socket the app
/// attaches only through the guard. Without a binding, `open_terminal`
/// refuses before it reserves a slot or opens a channel.
#[tokio::test]
async fn an_unbound_open_on_the_default_socket_is_refused_before_any_channel() {
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    assert_eq!(
        open_terminal_tagged_impl(
            &state,
            sink.clone(),
            "hermetic-h0".into(),
            SocketKind::Default,
            "same-session".into(),
            80,
            24,
            "foreign".into(),
            None,
        )
        .await,
        Err(FOREIGN_UNBOUND.to_string())
    );
    assert_eq!(fixture.pty_requests(), 0);
    assert!(state.terminals.lock().unwrap().pending.is_empty());
    finish(fixture, state).await;
}

#[tokio::test]
async fn closing_during_the_first_platform_probe_cancels_the_open() {
    let (fixture, state) = connected_on(None).await;
    let sink = Recorded::default();
    fixture.script_control(vec![(Some(0), "Linux 6.8.0-49-generic\n", "")]);
    fixture.hold_control_opens();
    let old = open(&state, &sink, "opening-old");
    fixture.wait_pending_control_opens(1).await;
    close_terminal_tagged_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::App,
        "same-session".into(),
        Some("opening-old".into()),
    )
    .unwrap();
    // The renderer's queue can release its slot even before the probe answers.
    let result = timeout(END, old).await.unwrap().unwrap();
    fixture.release_control_opens().await;
    assert!(result.is_err());
    assert!(state.terminals.lock().unwrap().is_empty());
    assert!(state.terminals.lock().unwrap().pending.is_empty());
    assert_eq!(fixture.pty_requests(), 0);
    finish(fixture, state).await;
}

#[tokio::test]
async fn a_stale_default_socket_binding_cannot_open_a_windows_session_by_name() {
    let (fixture, state) = connected_on(Some(HostPlatform::Windows)).await;
    let selected = PaneIdentity {
        server: ServerIdentity {
            pid: 321,
            start_time: 12345,
        },
        session_id: SessionId(2),
        window_id: WindowId(4),
        pane_id: PaneId(1),
        pane_pid: 4242,
    };
    let result = timeout(
        END,
        open_terminal_tagged_impl(
            &state,
            Recorded::default(),
            "hermetic-h0".into(),
            SocketKind::Default,
            "work".into(),
            80,
            24,
            "old-default".into(),
            Some(selected),
        ),
    )
    .await
    .unwrap();
    assert_eq!(result, Err(FOREIGN_UNBOUND.to_string()));
    assert_eq!(fixture.pty_requests(), 0);
    assert!(fixture.commands().is_empty());
    assert!(state.terminals.lock().unwrap().pending.is_empty());
    finish(fixture, state).await;
}

#[tokio::test]
async fn rejecting_a_replacement_does_not_close_the_current_channel() {
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    timeout(END, open(&state, &sink, "current"))
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    sink.wait_output("current").await;

    // The named socket matches, then the absolute one belongs to a different
    // server. Reject this opening without taking the previous PTY down.
    fixture.script_control(vec![
        (Some(0), "S|321|12345|$2|/tmp/ab/tmux.sock\n", ""),
        (Some(0), "S|322|12345|$2|/tmp/ab/tmux.sock\n", ""),
    ]);
    let selected = PaneIdentity {
        server: ServerIdentity {
            pid: 321,
            start_time: 12345,
        },
        session_id: SessionId(2),
        window_id: WindowId(4),
        pane_id: PaneId(1),
        pane_pid: 4242,
    };
    let result = timeout(
        END,
        open_terminal_tagged_impl(
            &state,
            sink.clone(),
            "hermetic-h0".into(),
            SocketKind::App,
            "same-session".into(),
            80,
            24,
            "rejected".into(),
            Some(selected),
        ),
    )
    .await
    .unwrap();
    assert!(result.is_err());
    assert_eq!(fixture.control_commands().len(), 2);
    assert!(state.terminals.lock().unwrap().pending.is_empty());
    send_input_tagged_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::App,
        "same-session".into(),
        b"input".to_vec(),
        Some("current".into()),
    )
    .await
    .unwrap();
    assert_eq!(fixture.pty_requests(), 1);
    assert!(sink.lost.lock().unwrap().is_empty());

    timeout(END, open(&state, &sink, "replacement"))
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    sink.wait_output("replacement").await;
    assert_eq!(fixture.pty_requests(), 2);
    finish(fixture, state).await;
}
