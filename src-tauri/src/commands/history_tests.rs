//! UX spec §5.6, history on attach, over the real open path against the
//! hermetic SSH test server (`connection::tests::Fixture`): leg 0 (the
//! control connection) answers the capture from a script, and leg 1 sends
//! `fixture-result\n` as channel data right after the attach. That data is
//! therefore waiting when the pump starts: exactly the case the order must
//! withstand.
use super::*;
use crate::connection::tests::{control_events, Fixture};
use crate::tmux::history::{history_command, prepare_history};
use crate::tmux::inventory::{PaneId, ServerIdentity, SessionId, WindowId};
use tokio::time::timeout;

fn state_socket() -> TmuxSocket {
    TmuxSocket::own(&OwnSocket::new("hermetic_socket").unwrap())
}

const END: Duration = Duration::from_secs(8);
const HOST: &str = "hermetic-h0";
const SESSION: &str = "same-session";
const OPENING: &str = "opening-history";
const PANE: u32 = 7;
const CHANNEL: &[u8] = b"fixture-result\n";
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
    fn events(&self) -> Vec<Vec<u8>> {
        let output = self.output.lock().unwrap().clone();
        assert!(output.iter().all(|(open_id, _)| open_id == OPENING));
        output.into_iter().map(|(_, bytes)| bytes).collect()
    }

    async fn wait_events(&self, count: usize) -> Vec<Vec<u8>> {
        timeout(END, async {
            loop {
                let events = self.events();
                if events.len() >= count {
                    return events;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("pump output")
    }

    fn lost(&self) -> Vec<String> {
        self.lost.lock().unwrap().clone()
    }
}

async fn connected() -> (Fixture, Arc<AppState>) {
    let fixture = Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    // These tests count the commands of one path; the system probe is
    // pinned in `commands/tests.rs`.
    host.assume_platform(crate::platform::HostPlatform::Linux);
    let state = Arc::new(AppState::with_own_socket("hermetic_socket".into()));
    host.start_monitor();
    state
        .hosts
        .lock()
        .unwrap()
        .insert(HOST.into(), HostSlot::Ready(host));
    (fixture, state)
}

fn request(timeout: Duration) -> Option<HistoryRequest> {
    Some(HistoryRequest {
        pane_id: PANE,
        timeout,
    })
}

async fn open(
    state: &Arc<AppState>,
    sink: &Recorded,
    rows: u16,
    history: Option<HistoryRequest>,
) -> Result<OpenedTerminal, String> {
    timeout(
        END,
        open_terminal_with_history(
            state,
            sink.clone(),
            HOST.into(),
            SocketKind::App,
            SESSION.into(),
            80,
            rows,
            OPENING.into(),
            None,
            history,
        ),
    )
    .await
    .expect("open deadline")
}

/// Reads outside any assertion: a failure while the lock is held would
/// poison it for the cleanup.
fn in_flight(state: &Arc<AppState>) -> u64 {
    let ack = state
        .terminals
        .lock()
        .unwrap()
        .get(&session_key(HOST, SocketKind::App, SESSION))
        .expect("published terminal")
        .ack
        .clone();
    let in_flight = ack.window.lock().unwrap().in_flight();
    in_flight
}

fn ack(state: &Arc<AppState>, bytes: usize) {
    ack_output_tagged_impl(
        state,
        HOST.into(),
        SocketKind::App,
        SESSION.into(),
        u32::try_from(bytes).unwrap(),
        Some(OPENING.into()),
    )
    .unwrap();
}

/// About 1.4 MiB in lines of 100 bytes: more than one ack window, less than
/// the 2 MiB limit.
fn large_history() -> String {
    let lines: String = (0..15_000).map(|n| format!("{n:099}\n")).collect();
    format!("0\n{lines}")
}

async fn finish(fixture: Fixture, state: Arc<AppState>) {
    timeout(END, disconnect_host_impl(&state, HOST.into()))
        .await
        .unwrap()
        .unwrap();
    fixture.finish(2).await;
}

#[test]
fn the_history_limits_follow_the_spec() {
    assert_eq!(HISTORY_TIMEOUT, Duration::from_secs(2));
    assert_eq!(HISTORY_RESERVE, Duration::from_millis(300));
    assert_eq!(HISTORY_MAX_BYTES, 2 * 1024 * 1024);
    assert_eq!(HISTORY_CHUNK_BYTES, 32 * 1024);
}

/// UX spec §5.6, time left: the capture runs only with MORE than its
/// deadline plus 300 ms left. It then runs under its own, shorter deadline,
/// never on the open operation itself.
#[test]
fn the_capture_needs_more_than_its_deadline_plus_the_reserve() {
    let two = Duration::from_secs(2);
    assert_eq!(history_budget(Duration::from_millis(2300), two), None);
    assert_eq!(history_budget(Duration::from_millis(2301), two), Some(two));
    assert_eq!(history_budget(Duration::ZERO, two), None);
    assert_eq!(history_budget(Duration::from_secs(2), two), None);
    assert_eq!(history_budget(COMMAND_TIMEOUT, two), Some(two));
}

/// The time left comes from the open operation (15 s from the
/// reservation): a capture whose deadline plus reserve no longer fits does
/// not start at all, and the terminal opens without history.
#[tokio::test]
async fn without_enough_remaining_time_the_open_skips_the_capture() {
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    open(&state, &sink, 3, request(COMMAND_TIMEOUT))
        .await
        .unwrap();
    let events = sink.wait_events(1).await;
    assert_eq!(events[0], CHANNEL);
    assert!(fixture.control_commands().is_empty(), "no capture started");
    finish(fixture, state).await;

    // Counter-check: a deadline that still fits with its reserve captures.
    // Half the open deadline leaves the attach plenty of time under load;
    // `the_capture_needs_more_than_its_deadline_plus_the_reserve` checks the
    // exact limit.
    let (fixture, state) = connected().await;
    fixture.script_control(vec![(Some(0), "0\nline\n", "")]);
    let sink = Recorded::default();
    open(&state, &sink, 3, request(COMMAND_TIMEOUT / 2))
        .await
        .unwrap();
    let events = sink.wait_events(2).await;
    assert_eq!(events[0], b"line\r\n\r\n\r\n");
    assert_eq!(events[1], CHANNEL);
    finish(fixture, state).await;
}

#[tokio::test]
async fn the_history_is_the_first_output_and_counts_into_the_ack_window() {
    let (fixture, state) = connected().await;
    fixture.script_control(vec![(Some(0), "0\nline1\nline2\n", "")]);
    let sink = Recorded::default();
    open(&state, &sink, 3, request(HISTORY_TIMEOUT))
        .await
        .unwrap();
    let events = sink.wait_events(2).await;
    assert_eq!(events[0], b"line1\r\nline2\r\n\r\n\r\n");
    assert_eq!(events[1], CHANNEL);
    assert_eq!(
        in_flight(&state),
        (events[0].len() + events[1].len()) as u64,
        "history bytes are reserved in the same ack window as channel data"
    );
    let commands = fixture.control_commands();
    assert_eq!(
        commands.len(),
        1,
        "one tmux call over the control connection"
    );
    assert_eq!(
        crate::remote::command::decoded_argv(&commands[0]),
        history_command(&state_socket(), PANE)
    );
    // First the attach (leg 1), then the capture (leg 0): after the attach,
    // tmux has already sized the window to the tile.
    let legs: Vec<usize> = fixture.commands().iter().map(|(leg, _)| *leg).collect();
    assert_eq!(legs, [1, 0], "capture after the attach");
    assert!(sink.lost().is_empty());
    finish(fixture, state).await;
}

#[tokio::test]
async fn a_history_larger_than_the_ack_window_waits_for_acks_and_still_precedes_channel_data() {
    let (fixture, state) = connected().await;
    let raw = large_history();
    let expected = prepare_history(&raw, 24, HISTORY_MAX_BYTES).unwrap();
    assert!(expected.len() as u64 > ACK_WINDOW_BYTES);
    fixture.script_control(vec![(Some(0), &raw, "")]);
    let sink = Recorded::default();
    open(&state, &sink, 24, request(HISTORY_TIMEOUT))
        .await
        .unwrap();
    // Without an ack: exactly one full window of history and no channel data
    // yet.
    let window = usize::try_from(ACK_WINDOW_BYTES).unwrap() / HISTORY_CHUNK_BYTES;
    sink.wait_events(window).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let held = sink.events();
    assert_eq!(held.len(), window, "the pump must wait for credit");
    assert!(held.iter().all(|chunk| chunk.len() == HISTORY_CHUNK_BYTES));
    assert_eq!(in_flight(&state), ACK_WINDOW_BYTES);
    // Ack like the WebView, chunk by chunk, until the channel data comes.
    let mut acked = 0;
    let all = timeout(END, async {
        loop {
            let events = sink.events();
            for chunk in &events[acked..] {
                ack(&state, chunk.len());
            }
            acked = events.len();
            if events.last().is_some_and(|last| last == CHANNEL) {
                return events;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("history and then channel data after acks");
    let (channel, history) = all.split_last().unwrap();
    assert_eq!(channel, CHANNEL);
    assert!(history
        .iter()
        .all(|chunk| chunk.len() <= HISTORY_CHUNK_BYTES));
    assert_eq!(history.concat(), expected);
    assert!(sink.lost().is_empty());
    finish(fixture, state).await;
}

#[tokio::test]
async fn closing_while_the_history_waits_for_credit_ends_the_pump_quietly() {
    let (fixture, state) = connected().await;
    fixture.script_control(vec![(Some(0), &large_history(), "")]);
    let sink = Recorded::default();
    open(&state, &sink, 24, request(HISTORY_TIMEOUT))
        .await
        .unwrap();
    let window = usize::try_from(ACK_WINDOW_BYTES).unwrap() / HISTORY_CHUNK_BYTES;
    sink.wait_events(window).await;
    close_terminal_tagged_impl(
        &state,
        HOST.into(),
        SocketKind::App,
        SESSION.into(),
        Some(OPENING.into()),
    )
    .unwrap();
    assert!(!state.has_terminal(HOST, SESSION).await);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(sink.events().len(), window);
    assert!(
        sink.lost().is_empty(),
        "a deliberate close is not a lost connection"
    );
    finish(fixture, state).await;
}

#[tokio::test]
async fn a_failed_or_unusable_capture_opens_without_history_and_leaves_control_alone() {
    for reply in [
        (Some(1), "", "can't find pane: %7\n"),
        // A full-screen program or an empty history.
        (Some(0), "1\nprompt\n", ""),
        (Some(0), "not tmux\n", ""),
        // Without an exit status the answer is an error, not output.
        (None, "0\nline\n", ""),
    ] {
        let (fixture, state) = connected().await;
        fixture.script_control(vec![reply]);
        let sink = Recorded::default();
        open(&state, &sink, 3, request(HISTORY_TIMEOUT))
            .await
            .unwrap();
        let events = sink.wait_events(1).await;
        assert_eq!(events[0], CHANNEL, "{reply:?}");
        assert_eq!(fixture.control_commands().len(), 1, "{reply:?}");
        let controls = control_events(&fixture);
        assert!(controls.is_empty(), "{reply:?}: {controls:?}");
        finish(fixture, state).await;
    }
}

#[tokio::test]
async fn a_capture_past_its_deadline_opens_without_history() {
    let (fixture, state) = connected().await;
    fixture.hold_control_replies();
    let sink = Recorded::default();
    let deadline = Duration::from_millis(200);
    let started = tokio::time::Instant::now();
    open(&state, &sink, 3, request(deadline)).await.unwrap();
    assert!(started.elapsed() >= deadline);
    let events = sink.wait_events(1).await;
    assert_eq!(events[0], CHANNEL);
    assert_eq!(fixture.control_commands().len(), 1);
    // The aborted read closes only its own channel: no change of state.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let controls = control_events(&fixture);
    assert!(controls.is_empty(), "{controls:?}");
    finish(fixture, state).await;
}

/// `close_terminal` during the capture aborts the shared operation: the
/// capture ends at once, the publication fails its generation check, and
/// the attach channel, already confirmed, is closed. No output, no lost
/// connection, no control event.
#[tokio::test]
async fn closing_during_the_capture_publishes_nothing_and_closes_the_attach() {
    let (fixture, state) = connected().await;
    fixture.hold_control_replies();
    let sink = Recorded::default();
    let opening = {
        let state = state.clone();
        let sink = sink.clone();
        tokio::spawn(async move { open(&state, &sink, 3, request(Duration::from_secs(5))).await })
    };
    // The capture runs: the test server has the command but never answers.
    timeout(END, async {
        while fixture.control_commands().is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("capture in flight");
    let closed_at = tokio::time::Instant::now();
    close_terminal_tagged_impl(
        &state,
        HOST.into(),
        SocketKind::App,
        SESSION.into(),
        Some(OPENING.into()),
    )
    .unwrap();
    let result = timeout(END, opening).await.unwrap().unwrap();
    assert!(result.is_err(), "a cancelled open must not publish");
    assert!(
        closed_at.elapsed() < Duration::from_secs(4),
        "close cancels the capture at once"
    );
    timeout(END, async {
        while fixture.channel_closes(1) == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the confirmed attach channel is closed");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(sink.events().is_empty());
    assert!(sink.lost().is_empty());
    let controls = control_events(&fixture);
    assert!(controls.is_empty(), "{controls:?}");
    assert!(!state.has_terminal(HOST, SESSION).await);
    let pending_empty = state.terminals.lock().unwrap().pending.is_empty();
    assert!(pending_empty);
    finish(fixture, state).await;
}

/// As above, but the capture is still opening its channel: closing the tile
/// ends the open at once, the late channel is closed without a command
/// going out, and the host's control connection stays up (no control event,
/// no reconnect).
#[tokio::test]
async fn closing_while_the_capture_opens_its_channel_keeps_the_control_connection() {
    let (fixture, state) = connected().await;
    fixture.hold_control_opens();
    let sink = Recorded::default();
    let opening = {
        let state = state.clone();
        let sink = sink.clone();
        tokio::spawn(async move { open(&state, &sink, 3, request(Duration::from_secs(5))).await })
    };
    fixture.wait_pending_control_opens(1).await;
    let closed_at = tokio::time::Instant::now();
    close_terminal_tagged_impl(
        &state,
        HOST.into(),
        SocketKind::App,
        SESSION.into(),
        Some(OPENING.into()),
    )
    .unwrap();
    let result = timeout(END, opening).await.unwrap().unwrap();
    assert!(result.is_err(), "a cancelled open must not publish");
    assert!(
        closed_at.elapsed() < Duration::from_secs(2),
        "close ends the open at once"
    );
    fixture.release_control_opens().await;
    timeout(END, async {
        while fixture.channel_closes(0) == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the late control channel is closed");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(fixture.control_commands().is_empty());
    assert!(sink.events().is_empty());
    assert!(sink.lost().is_empty());
    // The control connection carries further commands afterwards.
    let host = state.ready_host(HOST).expect("the host stays connected");
    host.command(tokio::time::Instant::now() + Duration::from_secs(5))
        .exec_with_deadline("later-command", Duration::from_secs(5))
        .await
        .expect("a later control command runs");
    // A change to Degraded would show up here as a control event.
    let controls = control_events(&fixture);
    assert!(controls.is_empty(), "{controls:?}");
    finish(fixture, state).await;
}

/// Without a binding (opening by name) there is no pane id and so no
/// capture, through the same entry point as the command.
#[tokio::test]
async fn without_a_binding_there_is_no_capture() {
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    timeout(
        END,
        open_terminal_tagged_impl(
            &state,
            sink.clone(),
            HOST.into(),
            SocketKind::App,
            SESSION.into(),
            80,
            3,
            OPENING.into(),
            None,
        ),
    )
    .await
    .unwrap()
    .unwrap();
    let events = sink.wait_events(1).await;
    assert_eq!(events[0], CHANNEL);
    assert!(fixture.control_commands().is_empty());
    finish(fixture, state).await;
}

fn bound_pane() -> PaneIdentity {
    PaneIdentity {
        server: ServerIdentity {
            pid: 50,
            start_time: 1000,
        },
        session_id: SessionId(3),
        window_id: WindowId(4),
        pane_id: PaneId(9),
        pane_pid: 77,
    }
}

/// The command's entry point captures exactly the bound pane, with the
/// deadline from UX spec §5.6; without a binding, nothing.
#[test]
fn only_a_bound_pane_is_captured_and_with_the_spec_deadline() {
    assert!(history_request_for(None).is_none());
    let request = history_request_for(Some(bound_pane())).unwrap();
    assert_eq!(request.pane_id, 9);
    assert_eq!(request.timeout, HISTORY_TIMEOUT);
}

/// The capture runs only after the attach is confirmed. The test server
/// cannot confirm it, so a failed bound open reads no history and delivers
/// nothing.
#[tokio::test]
async fn a_bound_open_that_fails_its_confirmation_captures_nothing() {
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    let result = timeout(
        END,
        open_terminal_tagged_impl(
            &state,
            sink.clone(),
            HOST.into(),
            SocketKind::App,
            SESSION.into(),
            80,
            24,
            OPENING.into(),
            Some(bound_pane()),
        ),
    )
    .await
    .unwrap();
    assert!(result.is_err(), "the fixture cannot confirm a bound attach");
    let history = history_command(&state_socket(), 9);
    let commands = fixture.control_commands();
    assert!(!commands.is_empty(), "the confirmation ran");
    assert!(commands
        .iter()
        .all(|line| crate::remote::command::decoded_argv(line) != history));
    assert_eq!(fixture.pty_requests(), 0);
    assert!(sink.events().is_empty());
    assert!(!state.has_terminal(HOST, SESSION).await);
    finish(fixture, state).await;
}

/// Not about the history, but on the same open path: after its two socket
/// probes, a bound attach asks the installed `tmux -V` on the control
/// connection and gives the client `-T hyperlinks` only for a measured 3.6
/// (`ClientFeatures::for_installed`). Any other answer keeps the attach
/// without `-T`. The fixture cannot confirm the attach, so the tile closes
/// once the attach line is out.
#[tokio::test]
async fn a_bound_attach_asks_for_hyperlinks_only_on_a_measured_36() {
    for (version, linked) in [
        ((Some(0), "tmux 3.6\n", ""), true),
        ((Some(0), "tmux 3.3a\n", ""), false),
        ((Some(0), "tmux 3.7c\n", ""), false),
        ((Some(0), "tmux 3.5\n", ""), false),
        ((Some(127), "", "sh: tmux: not found\n"), false),
    ] {
        let (fixture, state) = connected().await;
        let socket = (Some(0), "S|50|1000|$3|/tmp/ab/tmux.sock\n", "");
        fixture.script_control(vec![socket, socket, version]);
        let opening = {
            let state = state.clone();
            tokio::spawn(async move {
                open_terminal_tagged_impl(
                    &state,
                    Recorded::default(),
                    HOST.into(),
                    SocketKind::App,
                    SESSION.into(),
                    80,
                    24,
                    OPENING.into(),
                    Some(bound_pane()),
                )
                .await
            })
        };
        let attach = timeout(END, async {
            loop {
                if let Some((_, line)) = fixture.commands().into_iter().find(|(leg, _)| *leg == 1) {
                    return line;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the attach goes out");
        let _ = close_terminal_tagged_impl(
            &state,
            HOST.into(),
            SocketKind::App,
            SESSION.into(),
            Some(OPENING.into()),
        );
        let result = timeout(END, opening).await.unwrap().unwrap();
        assert!(result.is_err(), "{version:?}");

        let controls = fixture.control_commands();
        assert_eq!(controls.len(), 3, "{version:?}: {controls:?}");
        assert_eq!(
            crate::remote::command::decoded_argv(&controls[2])
                .last()
                .map(String::as_str),
            Some("-V")
        );
        let wrapper = crate::remote::command::decoded_argv(&attach);
        let tmux = crate::remote::command::decoded_argv(wrapper.last().unwrap());
        assert_eq!(
            tmux.windows(2).any(|pair| pair == ["-T", "hyperlinks"]),
            linked,
            "{version:?}: {tmux:?}"
        );
        assert!(tmux.iter().any(|arg| arg == "if-shell"), "{tmux:?}");
        finish(fixture, state).await;
    }
}

/// The test server echoes the input of a terminal, each write as a packet of
/// its own.
async fn echo(state: &Arc<AppState>, text: &str) {
    timeout(
        END,
        send_input_impl(state, HOST.into(), SESSION.into(), text.into()),
    )
    .await
    .expect("input deadline")
    .unwrap();
}

/// Many small packets and a page that is behind: the output gathers in fewer
/// events, and no byte is lost or out of order.
#[tokio::test]
async fn small_packets_gather_while_the_page_is_behind() {
    const PACKETS: usize = 400;
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    open(&state, &sink, 24, None).await.unwrap();
    sink.wait_events(1).await;
    let started = std::time::Instant::now();
    let mut expected = CHANNEL.to_vec();
    for n in 0..PACKETS {
        let line = format!("{n:03}\n");
        echo(&state, &line).await;
        expected.extend_from_slice(line.as_bytes());
    }
    // Nobody acknowledges.
    let events = timeout(END, async {
        loop {
            let events = sink.events();
            if events.concat().len() >= expected.len() {
                return events;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("all output without an ack");
    assert_eq!(events.concat(), expected);
    let paced = started.elapsed().as_millis() / PACE_LIMIT.as_millis();
    let most = PACED_EVENTS + usize::try_from(paced).unwrap() + 2;
    assert!(most < PACKETS / 4, "too slow a machine to tell: {most}");
    assert!(events.len() <= most, "{} events, not {most}", events.len());
    finish(fixture, state).await;
}

/// A page that acknowledges gets every echo at once.
#[tokio::test]
async fn an_echo_does_not_wait_when_the_page_keeps_up() {
    const KEYS: u32 = 40;
    let (fixture, state) = connected().await;
    let sink = Recorded::default();
    open(&state, &sink, 24, None).await.unwrap();
    ack(&state, sink.wait_events(1).await[0].len());
    let started = std::time::Instant::now();
    for key in 0..KEYS {
        echo(&state, "k").await;
        let events = sink.wait_events(key as usize + 2).await;
        ack(&state, events.last().unwrap().len());
    }
    let waited = started.elapsed();
    assert!(waited < PACE_LIMIT * KEYS / 2, "{waited:?}");
    finish(fixture, state).await;
}
