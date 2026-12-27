use super::*;
use crate::platform::ProcessFacts;

fn sock() -> TmuxSocket {
    TmuxSocket::own(&OwnSocket::new("sock").unwrap())
}

fn bound_listing(id: u32) -> crate::tmux::client::ListedSessionObservation {
    crate::tmux::client::ListedSessionObservation {
        session_id: SessionId(id),
        display_name: format!("ab_{id}"),
        binding: Ok(crate::tmux::session_binding::BoundObservation {
            display_name: format!("ab_{id}"),
            selected: PaneIdentity {
                server: ServerIdentity {
                    pid: 50,
                    start_time: 1000,
                },
                session_id: SessionId(id),
                window_id: WindowId(4),
                pane_id: PaneId(7),
                pane_pid: 10,
            },
        }),
    }
}

/// tmux 3.0 reports no client flags in `list-clients` (measured J lines),
/// so the confirmed open cannot register there. Its rows must not steer
/// the frontend into that open; kill and status stay bound.
#[test]
fn list_item_offers_the_confirmed_open_only_where_it_can_register() {
    for version in MeasuredVersion::ALL
        .into_iter()
        .filter(|v| *v != MeasuredVersion::V3_0)
    {
        let listing = bound_listing(3);
        let status = crate::status::from_listing(&listing);
        let row = session_list_item(listing, status, version, None);
        assert_eq!(
            (row.window_id, row.pane_id, row.pane_pid),
            (Some(4), Some(7), Some(10)),
            "{version:?}"
        );
    }
    let listing = bound_listing(3);
    let status = crate::status::from_listing(&listing);
    let row = session_list_item(listing, status, MeasuredVersion::V3_0, None);
    assert_eq!(
        (row.session_id, row.server_pid, row.server_start_time),
        (Some(3), Some(50), Some(1000))
    );
    assert_eq!(
        (row.window_id, row.pane_id, row.pane_pid),
        (None, None, None)
    );
}

fn poll_exec(stdout: &str) -> ExecResult {
    ExecResult {
        utf8_valid: true,
        stdout: stdout.into(),
        stderr: String::new(),
        code: 0,
    }
}

const POLL_INVENTORY: &str = "B|50|1000\nQ|$0|1\nQ|$1|1\nP|$0|@0|%0|10|1|1|0|0|0|1789296086|0|1\nP|$1|@1|%1|20|1|1|0|0|0|1789296086|0|1\nE|50|1000\n";

const DEFAULT_INVENTORY: &str =
    "B|60|2000\nQ|$5|1\nP|$5|@3|%9|30|1|1|0|0|1|1789296086|0|1\nE|60|2000\n";

fn failed_exec(stderr: &str) -> ExecResult {
    ExecResult {
        utf8_valid: true,
        stdout: String::new(),
        stderr: stderr.into(),
        code: 1,
    }
}

/// A macOS host polls as a Linux host does, with the process facts from `ps`
/// and `lsof` (host platforms spec 2026-12-12 §12): the same inventory and
/// claude lines, and the macOS details script for the titles.
#[tokio::test]
async fn a_macos_poll_reads_the_pane_details_through_ps() {
    let mut runs = Vec::new();
    for facts in [ProcessFacts::Proc, ProcessFacts::Ps] {
        let t = ScriptedTransport::new(vec![
            poll_exec("tmux 3.8\n"),
            poll_exec(POLL_INVENTORY),
            poll_exec(""),
            poll_exec("[]"),
        ]);
        let polled = poll_sockets_with(
            &t,
            &sock(),
            None,
            facts,
            tokio::time::Instant::now() + COMMAND_TIMEOUT,
        )
        .await
        .unwrap();
        assert!(polled.own.unwrap().complete);
        let lines: Vec<_> = t
            .lines
            .lock()
            .unwrap()
            .iter()
            .map(|line| crate::remote::command::decoded_argv(line))
            .collect();
        runs.push(lines);
    }
    let (linux, mac) = (&runs[0], &runs[1]);
    assert_eq!(linux.len(), 4);
    assert_eq!(mac.len(), 4);
    for index in [0, 1, 3] {
        assert_eq!(linux[index], mac[index], "line {index}");
    }
    assert!(linux[2][2].contains("/proc/"));
    assert!(mac[2][2].contains("lsof -a -d txt"));
    assert!(!mac[2][2].contains("/proc"));
    assert_eq!(linux[2][3..], mac[2][3..]);
}

/// Standard-socket spec 2026-10-25 §6.3: both sockets in one poll, each with
/// its own inventory and titles; claude only once. The scripted transport
/// answers at once, so the own socket's commands go out first here; in the
/// app the two sockets run side by side.
#[tokio::test]
async fn one_poll_reads_both_sockets_and_claude_once() {
    let default = TmuxSocket::default_named("dflt");
    let t = ScriptedTransport::new(vec![
        poll_exec("tmux 3.6\n"),
        poll_exec(POLL_INVENTORY),
        poll_exec(""),
        poll_exec("[]"),
        poll_exec(DEFAULT_INVENTORY),
        poll_exec(""),
    ]);
    let polled = poll_sockets_with(
        &t,
        &sock(),
        Some(&default),
        ProcessFacts::Proc,
        tokio::time::Instant::now() + COMMAND_TIMEOUT,
    )
    .await
    .unwrap();
    assert_eq!(*t.calls.lock().unwrap(), 6);
    let lines: Vec<_> = t
        .lines
        .lock()
        .unwrap()
        .iter()
        .map(|line| crate::remote::command::decoded_argv(line))
        .collect();
    assert_eq!(&lines[1][4..6], ["-L", "sock"]);
    // claude runs in the own socket's branch, so here it comes before the
    // default socket.
    assert!(
        lines[3].iter().any(|arg| arg.contains("claude")),
        "{:?}",
        lines[3]
    );
    assert_eq!(&lines[4][4..6], ["-L", "dflt"]);
    assert_eq!(&lines[5][3..], ["aidevbridge-panes", "dflt", "%9", "30"]);
    let own = polled.own.unwrap();
    assert_eq!((own.server_pid, own.sessions.len()), (Some(50), 2));
    let default = polled.default.unwrap().unwrap();
    assert!(default.complete && default.agents_ok && default.titles_ok);
    assert_eq!(
        (default.server_pid, default.server_start_time),
        (Some(60), Some(2000))
    );
    assert_eq!(
        default
            .sessions
            .iter()
            .map(|row| row.session_id)
            .collect::<Vec<_>>(),
        [5]
    );
}

/// Answers by the content of the line, not by its order, and holds back the
/// own socket's inventory until the default socket was asked.
struct GatedPollTransport {
    default_asked: tokio::sync::Notify,
}

#[async_trait]
impl Transport for GatedPollTransport {
    async fn exec_with_deadline(
        &self,
        line: &str,
        _timeout: Duration,
    ) -> anyhow::Result<ExecResult> {
        let argv = crate::remote::command::decoded_argv(line);
        let has = |s: &str| argv.iter().any(|arg| arg == s);
        Ok(poll_exec(
            if argv.iter().any(|arg| arg.contains("claude")) {
                "[]"
            } else if has("aidevbridge-panes") {
                ""
            } else if has("-V") {
                "tmux 3.6\n"
            } else if has("dflt") {
                self.default_asked.notify_one();
                DEFAULT_INVENTORY
            } else {
                self.default_asked.notified().await;
                POLL_INVENTORY
            },
        ))
    }
    async fn dispose(&self) {}
}

/// Read one after the other, the default socket would lengthen every poll by
/// its own duration (0.5 s, `messung-2026-10-25-m31-abnahme.md`, its second
/// finding), so it is read alongside the own socket. Read in sequence, the
/// own inventory here would wait forever.
#[tokio::test]
async fn the_default_socket_is_read_while_the_own_socket_waits() {
    let default = TmuxSocket::default_named("dflt");
    let t = GatedPollTransport {
        default_asked: tokio::sync::Notify::new(),
    };
    let polled = tokio::time::timeout(
        Duration::from_secs(2),
        poll_sockets_with(
            &t,
            &sock(),
            Some(&default),
            ProcessFacts::Proc,
            tokio::time::Instant::now() + COMMAND_TIMEOUT,
        ),
    )
    .await
    .expect("the default socket waited for the own socket")
    .unwrap();
    assert_eq!(polled.own.unwrap().sessions.len(), 2);
    assert_eq!(polled.default.unwrap().unwrap().sessions.len(), 1);
}

// --- Check after attaching (`messung-2026-10-25-m31-abnahme.md`, its first
// finding) ---

const CONFIRM_LIST: &str = "L|50|1000|$0|dev\n";
const CONFIRM_RESOLVE: &str = "R|50|1000|$0|@0|%0|10|1|1\n";
const CONFIRM_INVENTORY: &str = "B|50|1000\nQ|$0|1\nP|$0|@0|%0|10|1|1|0|0|0|1|0|1\nE|50|1000\n";

fn confirm_binding() -> SocketBinding {
    let named = poll_exec("S|50|1000|$0|/tmp/ab/tmux.sock\n");
    let selected = PaneIdentity {
        server: ServerIdentity {
            pid: 50,
            start_time: 1000,
        },
        session_id: SessionId(0),
        window_id: WindowId(0),
        pane_id: PaneId(0),
        pane_pid: 10,
    };
    SocketBinding::from_responses(&named, &named, selected, SocketKind::App).unwrap()
}

/// One round of the five reads; `last_list` is the second list.
fn confirm_round(resolved_after: &str, last_list: &str) -> Vec<ExecResult> {
    [
        CONFIRM_LIST,
        CONFIRM_RESOLVE,
        CONFIRM_INVENTORY,
        resolved_after,
        last_list,
    ]
    .into_iter()
    .map(poll_exec)
    .collect()
}

const CHURNED_LIST: &str = "L|50|1000|$0|dev\nL|50|1000|$1|zz1\n";

#[tokio::test]
async fn the_attach_check_reads_again_when_only_the_list_moved() {
    let mut script = confirm_round(CONFIRM_RESOLVE, CHURNED_LIST);
    script.extend(confirm_round(CONFIRM_RESOLVE, CONFIRM_LIST));
    let t = ScriptedTransport::new(script);
    confirm_attached_binding(&t, &confirm_binding(), SessionId(0), || COMMAND_TIMEOUT)
        .await
        .unwrap();
    assert_eq!(*t.calls.lock().unwrap(), 10);
}

#[tokio::test]
async fn the_attach_check_gives_up_after_its_attempts() {
    let script = (0..CONFIRM_ATTEMPTS)
        .flat_map(|_| confirm_round(CONFIRM_RESOLVE, CHURNED_LIST))
        .collect();
    let t = ScriptedTransport::new(script);
    let error = confirm_attached_binding(&t, &confirm_binding(), SessionId(0), || COMMAND_TIMEOUT)
        .await
        .unwrap_err();
    assert_eq!(error, Unverified::ListingChanged.to_string());
    assert_eq!(*t.calls.lock().unwrap(), 5 * CONFIRM_ATTEMPTS);
}

/// If the selected session itself changed, the check ends after one round.
#[tokio::test]
async fn a_changed_selected_session_fails_the_attach_check_at_once() {
    let t = ScriptedTransport::new(confirm_round("R|50|1000|$0|@0|%3|12|1|1\n", CONFIRM_LIST));
    let error = confirm_attached_binding(&t, &confirm_binding(), SessionId(0), || COMMAND_TIMEOUT)
        .await
        .unwrap_err();
    assert_eq!(error, Unverified::Changed.to_string());
    assert_eq!(*t.calls.lock().unwrap(), 5);
}

/// No server on the default socket is a complete, empty result if tmux names
/// exactly the predicted path; any other error there affects only this
/// socket (standard-socket spec 2026-10-25 §6.3).
#[tokio::test]
async fn the_default_socket_fails_or_ends_on_its_own() {
    let default = TmuxSocket::default_named("dflt");
    for (prediction, absent) in [
        ("S|/tmp/tmux-1000/dflt\n", true),
        ("S|/tmp/tmux-1000/other\n", false),
    ] {
        let t = ScriptedTransport::new(vec![
            poll_exec("tmux 3.6\n"),
            poll_exec(POLL_INVENTORY),
            poll_exec(""),
            poll_exec("[]"),
            failed_exec("no server running on /tmp/tmux-1000/dflt\n"),
            poll_exec(prediction),
        ]);
        let polled = poll_sockets_with(
            &t,
            &sock(),
            Some(&default),
            ProcessFacts::Proc,
            tokio::time::Instant::now() + COMMAND_TIMEOUT,
        )
        .await
        .unwrap();
        assert_eq!(polled.own.unwrap().sessions.len(), 2);
        match polled.default.unwrap() {
            Ok(poll) => {
                assert!(absent, "an unproven absence must stay an error");
                assert!(poll.complete && poll.sessions.is_empty());
                assert_eq!(poll.server_pid, None);
            }
            Err(_) => assert!(!absent, "a proven absence is no error"),
        }
    }
}

/// The status poll needs no per-session name binding: version, one
/// inventory, the active panes' titles, the Claude CLI and one /proc
/// lookup -- five commands for any number of sessions.
#[tokio::test]
async fn status_poll_reads_the_inventory_titles_and_the_cli_in_five_commands() {
    let titles = [
        crate::status::title::details_line('T', 1, "[ ! ] Action Required | thread | home"),
        crate::status::title::details_line('C', 1, "/usr/bin/node"),
        crate::status::title::details_line('G', 1, "/usr/lib/node_modules/@openai/codex/bin/codex"),
    ]
    .concat();
    let t = ScriptedTransport::new(vec![
        poll_exec("tmux 3.4\n"),
        poll_exec(POLL_INVENTORY),
        poll_exec(&titles),
        poll_exec(
            r#"[{"kind":"interactive","pid":11,"status":"waiting","waitingFor":"permission prompt"}]"#,
        ),
        poll_exec("11 10\n"),
    ]);
    let poll = poll_status_with(&t, &sock(), tokio::time::Instant::now() + COMMAND_TIMEOUT)
        .await
        .unwrap();
    assert_eq!(*t.calls.lock().unwrap(), 5);
    // The title read names exactly the active pane of each session.
    assert_eq!(
        &crate::remote::command::decoded_argv(&t.lines.lock().unwrap()[2])[3..],
        ["aidevbridge-panes", "sock", "%0", "10", "%1", "20"]
    );
    assert_eq!(
        poll,
        StatusPollDto {
            complete: true,
            server_pid: Some(50),
            server_start_time: Some(1000),
            sessions: vec![
                StatusRowDto {
                    session_id: 0,
                    status: "waiting".into(),
                    status_reason: "permission prompt".into(),
                },
                StatusRowDto {
                    session_id: 1,
                    status: "waiting".into(),
                    status_reason: "action required (Codex title)".into(),
                },
            ],
            agents_ok: true,
            titles_ok: true,
        }
    );
}

/// A failed title read means "no title source", not a failed poll.
#[tokio::test]
async fn status_poll_without_titles_still_reports_the_cli_status() {
    let mut failed = poll_exec("");
    failed.code = 1;
    let t = ScriptedTransport::new(vec![
        poll_exec("tmux 3.4\n"),
        poll_exec(POLL_INVENTORY),
        failed,
        poll_exec(r#"[{"kind":"interactive","pid":10,"status":"busy"}]"#),
        poll_exec("10 1\n"),
    ]);
    let poll = poll_status_with(&t, &sock(), tokio::time::Instant::now() + COMMAND_TIMEOUT)
        .await
        .unwrap();
    assert_eq!(*t.calls.lock().unwrap(), 5);
    assert_eq!(
        poll.sessions,
        vec![
            StatusRowDto {
                session_id: 0,
                status: "busy".into(),
                status_reason: "agent is busy".into(),
            },
            StatusRowDto {
                session_id: 1,
                status: "unknown".into(),
                status_reason: "no agent source is attached yet".into(),
            },
        ]
    );
}

/// tmux 3.6 (Ubuntu 26.04, `messung-2026-10-11-tmux36.md`) goes through the
/// poll like 3.4: the same commands, the same inventory path, the same
/// result.
#[tokio::test]
async fn status_poll_runs_the_measured_tmux_3_6_exactly_like_3_4() {
    let mut polls = Vec::new();
    for version in ["tmux 3.4\n", "tmux 3.6\n"] {
        let t = ScriptedTransport::new(vec![
            poll_exec(version),
            poll_exec(POLL_INVENTORY),
            poll_exec(""),
            poll_exec("[]"),
        ]);
        let poll = poll_status_with(&t, &sock(), tokio::time::Instant::now() + COMMAND_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(*t.calls.lock().unwrap(), 4, "{version:?}");
        polls.push((poll, t.lines.lock().unwrap()[1..].to_vec()));
    }
    assert!(polls[1].0.complete);
    assert_eq!(polls[1].0.server_pid, Some(50));
    assert_eq!(polls[1].0.sessions.len(), 2);
    assert_eq!(polls[1], polls[0]);
}

#[tokio::test]
async fn status_poll_on_an_unmeasured_tmux_version_claims_nothing() {
    // 3.5, 3.2a and a package suffix are not measured; `tmux 3.6\r\n` is not
    // the measured answer.
    for version in ["tmux 3.5\n", "tmux 3.2a\n", "tmux 3.7-1\n", "tmux 3.6\r\n"] {
        let t = ScriptedTransport::new(vec![poll_exec(version)]);
        let poll = poll_status_with(&t, &sock(), tokio::time::Instant::now() + COMMAND_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(*t.calls.lock().unwrap(), 1, "{version:?}");
        assert_eq!(
            poll,
            StatusPollDto {
                complete: false,
                server_pid: None,
                server_start_time: None,
                sessions: vec![],
                agents_ok: false,
                titles_ok: false,
            },
            "{version:?}"
        );
    }
}

/// A named socket has no proven absence diagnosis: an error is a failed
/// poll (shown as not current), never an empty list that ends sessions.
#[tokio::test]
async fn status_poll_fails_when_the_inventory_is_not_a_complete_snapshot() {
    let mut failed = poll_exec("");
    failed.code = 1;
    failed.stderr = "no server running on /tmp/tmux-1000/sock\n".into();
    let t = ScriptedTransport::new(vec![poll_exec("tmux 3.4\n"), failed]);
    assert!(
        poll_status_with(&t, &sock(), tokio::time::Instant::now() + COMMAND_TIMEOUT)
            .await
            .is_err()
    );
    assert_eq!(*t.calls.lock().unwrap(), 2);
}

// --- Time left in the status poll, in virtual time ---

/// An answer that arrives after `elapsed` of virtual time.
struct TimedStep {
    result: Result<ExecResult, ExecError>,
    elapsed: Duration,
}

/// As in `tmux/client_observation_tests.rs`: plays back answers, moves the
/// paused clock forward per answer and records each line and timeout.
struct TimedTransport {
    steps: StdMutex<VecDeque<TimedStep>>,
    calls: StdMutex<Vec<(String, Duration)>>,
}

impl TimedTransport {
    fn calls(&self) -> Vec<(String, Duration)> {
        self.calls.lock().unwrap().clone()
    }
}

#[async_trait]
impl Transport for TimedTransport {
    async fn exec_with_deadline(
        &self,
        line: &str,
        timeout: Duration,
    ) -> anyhow::Result<ExecResult> {
        self.calls.lock().unwrap().push((line.to_owned(), timeout));
        let step = self
            .steps
            .lock()
            .unwrap()
            .pop_front()
            .expect("unerwarteter Folgebefehl");
        if !step.elapsed.is_zero() {
            tokio::time::advance(step.elapsed).await;
        }
        step.result.map_err(Into::into)
    }
    async fn dispose(&self) {}
}

fn ms(millis: u64) -> Duration {
    Duration::from_millis(millis)
}

fn answered(result: ExecResult, elapsed: Duration) -> TimedStep {
    TimedStep {
        result: Ok(result),
        elapsed,
    }
}

fn failed(reason: ExecReason) -> TimedStep {
    TimedStep {
        result: Err(ExecError {
            phase: ExecPhase::Read,
            reason,
            submission: Submission::PossiblySubmitted,
        }),
        elapsed: Duration::ZERO,
    }
}

/// The title command for the two active panes of `POLL_INVENTORY`.
fn title_line() -> String {
    crate::status::title::details_command(
        &sock(),
        &[(PaneId(0), 10), (PaneId(1), 20)],
        ProcessFacts::Proc,
    )
    .unwrap()
}

/// A poll with a total deadline of 5 s; the version answers at once, the
/// inventory takes `spent`. Every answer in `rest` must be fetched; any
/// further command fails in `TimedTransport`.
async fn timed_poll(spent: Duration, rest: Vec<TimedStep>) -> (StatusPollDto, TimedTransport) {
    let mut steps = vec![
        answered(poll_exec("tmux 3.4\n"), Duration::ZERO),
        answered(poll_exec(POLL_INVENTORY), spent),
    ];
    steps.extend(rest);
    let t = TimedTransport {
        steps: StdMutex::new(steps.into()),
        calls: StdMutex::new(Vec::new()),
    };
    let deadline = tokio::time::Instant::now() + STATUS_POLL_TIMEOUT;
    let poll = poll_status_with(&t, &sock(), deadline).await.unwrap();
    assert!(
        t.steps.lock().unwrap().is_empty(),
        "Antwort nicht abgerufen"
    );
    (poll, t)
}

#[tokio::test(start_paused = true)]
async fn poll_skips_titles_when_less_than_500ms_remain() {
    // 499 ms after the inventory: neither titles nor claude.
    let (poll, t) = timed_poll(ms(4501), vec![]).await;
    assert!(poll.complete);
    assert_eq!((poll.titles_ok, poll.agents_ok), (false, false));
    assert_eq!(t.calls().len(), 2);
    // Exactly 500 ms are enough, with the time left as the timeout.
    let (poll, t) = timed_poll(ms(4500), vec![answered(poll_exec(""), ms(0))]).await;
    assert!(poll.titles_ok);
    assert_eq!(t.calls()[2], (title_line(), ms(500)));
}

#[tokio::test(start_paused = true)]
async fn poll_skips_claude_when_less_than_1500ms_remain() {
    let (poll, t) = timed_poll(ms(3501), vec![answered(poll_exec(""), ms(0))]).await;
    assert_eq!((poll.titles_ok, poll.agents_ok), (true, false));
    assert_eq!(t.calls().len(), 3);
    assert_eq!(t.calls()[2], (title_line(), ms(1000)));
    // Exactly 1500 ms: claude starts with 1500 - 700 = 800 ms.
    let (poll, t) = timed_poll(
        ms(3500),
        vec![
            answered(poll_exec(""), ms(0)),
            answered(poll_exec("[]"), ms(0)),
        ],
    )
    .await;
    assert!(poll.agents_ok);
    assert_eq!(t.calls()[3], (crate::status::agents_command(), ms(800)));
}

/// UX spec §5.2, addendum of 2026-11-23: by its program path, pane %0 runs
/// Claude, %1 is a shell. If `claude agents --json` exits non-zero or gives
/// no readable JSON, only session 0 names the reason, with the first line of
/// claude's standard error, cut to 80 characters; `agents_ok` stays `true`,
/// because claude answered.
#[tokio::test(start_paused = true)]
async fn a_failed_claude_answer_names_its_reason_in_the_claude_pane() {
    let titles = format!(
        "{}{}",
        crate::status::title::details_line('T', 0, "Claude Code"),
        crate::status::title::details_line('C', 0, "/home/u/.local/share/claude/versions/2.1.309"),
    );
    let reply = |code, stdout: &str, stderr: &str| ExecResult {
        code,
        stderr: stderr.into(),
        ..poll_exec(stdout)
    };
    let long = format!("Error: {}", "x".repeat(100));
    let long_reason = format!(
        "claude agents --json failed (exit 1): {}…",
        long.chars().take(80).collect::<String>()
    );
    for (answer, reason) in [
        (
            reply(127, "", "sh: 1: exec: claude: not found\n"),
            "claude agents --json: claude was not found for SSH commands (exit 127): sh: 1: \
             exec: claude: not found",
        ),
        (
            reply(1, "", "\nError: not logged in\n  at main (cli.js:1:1)\n"),
            "claude agents --json failed (exit 1): Error: not logged in",
        ),
        (reply(1, "", ""), "claude agents --json failed (exit 1)"),
        (
            reply(1, "", &format!("{long}\nsecond line\n")),
            long_reason.as_str(),
        ),
        (
            reply(0, "Please log in", ""),
            "claude agents --json gave an answer the app cannot read",
        ),
        (
            reply(0, "Please log in", "Warning: config unreadable\n"),
            "claude agents --json gave an answer the app cannot read: Warning: config unreadable",
        ),
    ] {
        let (poll, _) = timed_poll(
            ms(0),
            vec![answered(poll_exec(&titles), ms(0)), answered(answer, ms(0))],
        )
        .await;
        assert!(poll.agents_ok);
        assert_eq!(poll.sessions[0].status, "unknown");
        assert_eq!(poll.sessions[0].status_reason, reason);
        assert_eq!(
            poll.sessions[1].status_reason,
            "no agent source is attached yet"
        );
    }
    // A valid, empty list is not an error.
    let (poll, _) = timed_poll(
        ms(0),
        vec![
            answered(poll_exec(&titles), ms(0)),
            answered(poll_exec("[]"), ms(0)),
        ],
    )
    .await;
    assert_eq!(
        poll.sessions[0].status_reason,
        "no agent source is attached yet"
    );
}

/// An agent with pid 11: it binds to the pane with pid 10 only through its
/// parent process.
fn busy_agent() -> ExecResult {
    poll_exec(r#"[{"kind":"interactive","pid":11,"status":"busy"}]"#)
}

/// 3 s left before claude: its timeout is min(4 s, 3 s - 700 ms) = 2.3 s. If
/// claude answers only at the end of that timeout, the parents read gets
/// exactly 700 ms.
#[tokio::test(start_paused = true)]
async fn claude_timeout_leaves_700ms_for_parents() {
    let (poll, t) = timed_poll(
        ms(2000),
        vec![
            answered(poll_exec(""), ms(0)),
            answered(busy_agent(), ms(2300)),
            answered(poll_exec("11 10\n"), ms(0)),
        ],
    )
    .await;
    let calls = t.calls();
    assert_eq!(calls[3], (crate::status::agents_command(), ms(2300)));
    assert_eq!(
        calls[4],
        (
            crate::status::parents_command(&[11], ProcessFacts::Proc).unwrap(),
            ms(700)
        )
    );
    assert!(poll.agents_ok);
    assert_eq!(poll.sessions[0].status, "busy");
}

/// With a real transport the 700 ms reserve leaves the parents read enough
/// time; only a scripted claude answer later than its timeout reaches this
/// branch.
#[tokio::test(start_paused = true)]
async fn poll_skips_parents_when_less_than_500ms_remain() {
    // 5 s - 2 s - 2.501 s = 499 ms: no parents command, the source is missing.
    let (poll, t) = timed_poll(
        ms(2000),
        vec![
            answered(poll_exec(""), ms(0)),
            answered(busy_agent(), ms(2501)),
        ],
    )
    .await;
    assert!(!poll.agents_ok);
    assert_eq!(t.calls().len(), 4);
    // Exactly 500 ms are enough, with the time left as the timeout.
    let (poll, t) = timed_poll(
        ms(2000),
        vec![
            answered(poll_exec(""), ms(0)),
            answered(busy_agent(), ms(2500)),
            answered(poll_exec("11 10\n"), ms(0)),
        ],
    )
    .await;
    assert!(poll.agents_ok);
    assert_eq!(
        t.calls()[4],
        (
            crate::status::parents_command(&[11], ProcessFacts::Proc).unwrap(),
            ms(500)
        )
    );
}

#[tokio::test(start_paused = true)]
async fn parents_read_failure_sets_agents_ok_false() {
    let mut refused = poll_exec("");
    refused.code = 1;
    for (parents, agents_ok) in [
        (failed(ExecReason::Transport), false),
        (failed(ExecReason::Timeout), false),
        // An answer counts, whatever its exit code.
        (answered(refused, ms(0)), true),
    ] {
        let (poll, t) = timed_poll(
            ms(0),
            vec![
                answered(poll_exec(""), ms(0)),
                answered(busy_agent(), ms(0)),
                parents,
            ],
        )
        .await;
        assert_eq!(
            t.calls()[4].0,
            crate::status::parents_command(&[11], ProcessFacts::Proc).unwrap()
        );
        assert_eq!(poll.agents_ok, agents_ok);
        // Without the parents the agent line does not bind.
        assert_eq!(poll.sessions[0].status, "unknown");
    }
}

#[tokio::test(start_paused = true)]
async fn claude_without_rows_needs_no_parents_read() {
    let (poll, t) = timed_poll(
        ms(0),
        vec![
            answered(poll_exec(""), ms(0)),
            answered(poll_exec("[]"), ms(0)),
        ],
    )
    .await;
    assert!(poll.agents_ok);
    assert_eq!(t.calls().len(), 4);
}

#[tokio::test(start_paused = true)]
async fn claude_exit_127_counts_as_answered() {
    let mut missing = poll_exec("");
    missing.code = 127;
    missing.stderr = "sh: 1: exec: claude: not found\n".into();
    let (poll, t) = timed_poll(
        ms(0),
        vec![answered(poll_exec(""), ms(0)), answered(missing, ms(0))],
    )
    .await;
    assert!(poll.agents_ok);
    // Without an agent line there is no parents read.
    assert_eq!(t.calls().len(), 4);
    assert!(poll.sessions.iter().all(|row| row.status == "unknown"));
}

#[tokio::test(start_paused = true)]
async fn claude_transport_error_sets_agents_ok_false() {
    // A timeout counts like a transport error.
    for reason in [ExecReason::Transport, ExecReason::Timeout] {
        let (poll, t) =
            timed_poll(ms(0), vec![answered(poll_exec(""), ms(0)), failed(reason)]).await;
        assert!(poll.complete);
        assert_eq!((poll.titles_ok, poll.agents_ok), (true, false));
        assert_eq!(t.calls().len(), 4);
    }
}

/// The pane titles follow the same rule as claude.
#[tokio::test(start_paused = true)]
async fn title_answer_with_any_exit_code_counts_a_transport_error_does_not() {
    let mut refused = poll_exec("");
    refused.code = 1;
    let (poll, _) = timed_poll(
        ms(0),
        vec![answered(refused, ms(0)), answered(poll_exec("[]"), ms(0))],
    )
    .await;
    assert!(poll.titles_ok);
    let (poll, _) = timed_poll(
        ms(0),
        vec![
            failed(ExecReason::Transport),
            answered(poll_exec("[]"), ms(0)),
        ],
    )
    .await;
    assert_eq!((poll.titles_ok, poll.agents_ok), (false, true));
}
use crate::transport::operation_control::{ExecPhase, Submission};
use crate::transport::ExecResult;
use async_trait::async_trait;
use rand::SeedableRng;
use std::collections::VecDeque;
use std::sync::Mutex as StdMutex;
use zeroize::Zeroizing;

// --- resolve_auth_method ---
//
// `AuthMethod` has no `PartialEq`, so the assertions below unpack it with
// `match`/`matches!`.

#[test]
fn resolve_auth_method_uses_agent_when_neither_key_path_nor_password_is_given() {
    let m = resolve_auth_method(None, None, None);
    assert!(matches!(m, AuthMethod::Agent));
}

#[test]
fn resolve_auth_method_uses_key_without_passphrase_when_only_key_path_is_given() {
    let m = resolve_auth_method(Some("/home/x/.ssh/id_ed25519".to_string()), None, None);
    match m {
        AuthMethod::Key { path, passphrase } => {
            assert_eq!(path, PathBuf::from("/home/x/.ssh/id_ed25519"));
            assert!(passphrase.is_none());
        }
        other => panic!("falsche Variante: {other:?}"),
    }
}

/// Outside tests, `AuthMethod::Key { passphrase: Some(..) }` comes only from
/// `resolve_auth_method`, for `HostSpecDto` and `RepairAuthDto` (see
/// `AuthMethod` in `ssh/auth.rs`).
#[test]
fn resolve_auth_method_uses_key_with_passphrase_when_both_are_given() {
    let m = resolve_auth_method(
        Some("/home/x/.ssh/id_ed25519".to_string()),
        Some(Zeroizing::new("hunter2".to_string())),
        None,
    );
    match m {
        AuthMethod::Key { path, passphrase } => {
            assert_eq!(path, PathBuf::from("/home/x/.ssh/id_ed25519"));
            assert_eq!(
                passphrase
                    .expect("Passphrase muss erhalten bleiben")
                    .as_str(),
                "hunter2"
            );
        }
        other => panic!("falsche Variante: {other:?}"),
    }
}

/// Outside tests, `AuthMethod::Password` too comes only from
/// `resolve_auth_method`.
#[test]
fn resolve_auth_method_uses_password_when_no_key_path_is_given() {
    let m = resolve_auth_method(None, None, Some(Zeroizing::new("hunter2".to_string())));
    match m {
        AuthMethod::Password(pw) => assert_eq!(pw.as_str(), "hunter2"),
        other => panic!("falsche Variante: {other:?}"),
    }
}

/// The precedence rule (see the doc comment of `resolve_auth_method`): a key
/// path that is set ALWAYS wins over a password that is set as well; a form
/// that shows both fields filled must not pick one of them by chance.
#[test]
fn resolve_auth_method_prefers_key_path_over_password_when_both_are_given() {
    let m = resolve_auth_method(
        Some("/home/x/.ssh/id_ed25519".to_string()),
        None,
        Some(Zeroizing::new("hunter2".to_string())),
    );
    assert!(matches!(m, AuthMethod::Key { .. }));
}

/// The precedence rule from the other side: a passphrase WITHOUT a key path
/// is silently dropped, not taken for a password (spec 2026-07-25 §8.4: a
/// passphrase belongs only to key authentication).
#[test]
fn resolve_auth_method_ignores_a_passphrase_without_a_key_path() {
    let m = resolve_auth_method(None, Some(Zeroizing::new("hunter2".to_string())), None);
    assert!(matches!(m, AuthMethod::Agent));
}

// --- HostSpecDto over the real wire (JSON), not only as a Rust struct
// literal: shows that the secret fields also arrive with a REAL `invoke()`
// call from the WebView. ---

#[test]
fn host_spec_dto_deserializes_passphrase_and_password_from_json() {
    let json = r#"{
        "hostname": "192.0.2.10",
        "port": 22,
        "user": "u",
        "key_path": "/home/x/.ssh/id_ed25519",
        "passphrase": "hunter2",
        "password": "irrelevant-bei-key-auth"
    }"#;
    let dto: HostSpecDto = serde_json::from_str(json).unwrap();
    assert_eq!(dto.passphrase.as_ref().map(|p| p.as_str()), Some("hunter2"));
    assert_eq!(
        dto.password.as_ref().map(|p| p.as_str()),
        Some("irrelevant-bei-key-auth")
    );
}

/// A payload that leaves out `passphrase` and `password` entirely, instead of
/// sending `null` as the frontend does, must still deserialize to `None`
/// without an error (`#[serde(default)]`).
#[test]
fn host_spec_dto_defaults_passphrase_and_password_to_none_when_the_keys_are_absent() {
    let json = r#"{
        "hostname": "192.0.2.10",
        "port": 22,
        "user": "u",
        "key_path": null
    }"#;
    let dto: HostSpecDto = serde_json::from_str(json).unwrap();
    assert!(dto.passphrase.is_none());
    assert!(dto.password.is_none());
}

// --- OutputEvent: the core of the byte path ---

/// Proves the central promise of the byte path: `bytes` survives a serde
/// round trip (as an `app.emit` makes) byte for byte even when the buffer is
/// cut at a multi-byte UTF-8 boundary. `[0xE2, 0x82]` alone is not a valid
/// UTF-8 sequence (the start of `€` = `[0xE2, 0x82, 0xAC]` without its third
/// byte). Without `serde_bytes`, `serde_json` serializes `Vec<u8>` as a JSON
/// array of raw numbers, not as text, so UTF-8 validity does not affect the
/// serialization at all.
#[test]
fn output_event_round_trips_bytes_exactly_even_across_a_split_utf8_boundary() {
    let bytes = vec![b'x', 0xE2, 0x82, b'y', 0xE2, 0x82, 0xAC, b'z'];
    let ev = OutputEvent {
        host_id: "h1".into(),
        session: "ab_000000".to_string(),
        bytes: bytes.clone(),
        open_id: "fixture-open".into(),
    };
    let json = serde_json::to_string(&ev).unwrap();
    let back: serde_json::Value = serde_json::from_str(&json).unwrap();
    let round_tripped: Vec<u8> = back["bytes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_u64().unwrap() as u8)
        .collect();
    assert_eq!(
        round_tripped, bytes,
        "rohe Bytes muessen die Serde-Rundreise unveraendert ueberstehen, \
         auch mit einer abgeschnittenen Mehrbyte-Sequenz darin"
    );
}

// --- session_key / belongs_to_host ---

#[test]
fn session_key_distinguishes_pairs_that_would_collide_under_naive_concatenation() {
    assert_ne!(
        session_key("1", SocketKind::App, "23"),
        session_key("12", SocketKind::App, "3")
    );
    assert_ne!(
        session_key("h1", SocketKind::App, "x"),
        session_key("h1", SocketKind::Default, "x")
    );
    assert!(belongs_to_host(
        &session_key("h1", SocketKind::Default, "x"),
        "h1"
    ));
}

#[test]
fn belongs_to_host_requires_the_separator_not_just_a_prefix() {
    // h1 must NOT pass as a prefix of h10.
    assert!(!belongs_to_host("h10:ab_x", "h1"));
    assert!(belongs_to_host("h1:ab_x", "h1"));
    assert!(!belongs_to_host("h1:ab_x", "h10"));
}

// --- next_host_id ---

#[test]
fn next_host_id_produces_distinct_increasing_ids() {
    let counter = AtomicU64::new(0);
    let a = next_host_id(&counter);
    let b = next_host_id(&counter);
    assert_eq!(a, "h0");
    assert_eq!(b, "h1");
    assert_ne!(a, b);
}

// --- owns_current_entry (the reopen race) ---

#[test]
fn stale_pump_task_does_not_remove_a_reopened_entrys_slot() {
    // Generation 1 is done, but the map shows generation 2 by now (a close
    // and an open in between): generation 1 must NOT clean up.
    assert!(!owns_current_entry(Some(2), 1));
}

#[test]
fn pump_task_removes_its_own_still_current_entry() {
    assert!(owns_current_entry(Some(5), 5));
}

#[test]
fn pump_task_for_an_already_removed_entry_does_nothing() {
    assert!(!owns_current_entry(None, 3));
}

// --- auth_error_message ---
//
// Hermetic, without a VM and without AIDEVBRIDGE_TEST_HOST. On purpose NOT
// left to `key_auth_error_survives_the_anyhow_boundary`
// (tests/integration_transport.rs): that test shows `KeyUnreadable`, not
// `PassphraseRequired`, and passes as a no-op without the environment
// variable.

/// The core property: the user gets the message that says what to do, not
/// `anyhow`'s terse `Display` text. The second assertion is the one that
/// tells them apart: without it the test would also be green if
/// `user_message()` returned the same text as `Display` (and it would say
/// nothing about the wiring).
#[test]
fn auth_error_message_prefers_the_user_message_over_the_terse_display() {
    let e = anyhow::Error::from(AuthError::PassphraseRequired);
    assert_eq!(
        auth_error_message(&e),
        AuthError::PassphraseRequired.user_message()
    );
    assert_ne!(
        auth_error_message(&e),
        "passphrase required",
        "der knappe Display-Text darf NICHT mehr beim Nutzer landen"
    );
}

/// The most important single case: Windows 11 ships the ssh-agent disabled.
/// There, `AgentUnavailable`'s `user_message()` names the PowerShell command
/// that starts it; the test pins that the message from `auth_error_message`
/// contains it. macOS and Linux have no such command: there the message
/// names `SSH_AUTH_SOCK` and `ssh-add -l`.
#[test]
fn auth_error_message_carries_the_actionable_ssh_agent_instruction() {
    let e = anyhow::Error::from(AuthError::AgentUnavailable(
        "connection refused".to_string(),
    ));
    let message = auth_error_message(&e);
    if cfg!(windows) {
        assert!(
            message.contains("Set-Service ssh-agent"),
            "die ssh-agent-Meldung muss den Startbefehl enthalten, war: {message}"
        );
    } else {
        assert!(
            message.contains("SSH_AUTH_SOCK") && message.contains("ssh-add -l"),
            "die ssh-agent-Meldung muss den Weg zum Agent nennen, war: {message}"
        );
        assert!(!message.contains("Set-Service"), "{message}");
    }
}

/// Two non-regressions in one: an `AuthError` variant stays findable behind
/// a `.context()` layer, so that a context added later does not hide it, and
/// an error that is NOT an `AuthError` keeps its text.
#[test]
fn auth_error_message_survives_context_and_falls_back_for_other_errors() {
    let wrapped = anyhow::Error::from(AuthError::PasswordWrong).context("connect failed");
    assert_eq!(
        auth_error_message(&wrapped),
        AuthError::PasswordWrong.user_message()
    );

    let unrelated = anyhow::anyhow!("something else entirely");
    assert_eq!(auth_error_message(&unrelated), "something else entirely");
}

// --- classify_connect_error (MVP spec §4.8) ---
//
// Covers the mapping table: the ten `AuthError` cases and the two host key
// cases.

/// The host that `classify_connect_error` names in the host key message (and
/// only there); the other tests need any value.
const CLASSIFY_HOST: &str = "192.0.2.20";

#[test]
fn classify_connect_error_maps_password_wrong_to_password_required() {
    let e = anyhow::Error::from(AuthError::PasswordWrong);
    let classified = classify_connect_error(&e, None, CLASSIFY_HOST);
    assert_eq!(classified.code, "password_required");
    assert_eq!(classified.message, AuthError::PasswordWrong.user_message());
}

#[test]
fn classify_connect_error_maps_passphrase_variants_to_passphrase_required() {
    for variant in [AuthError::PassphraseRequired, AuthError::PassphraseWrong] {
        let e = anyhow::Error::from(variant);
        assert_eq!(
            classify_connect_error(&e, None, CLASSIFY_HOST).code,
            "passphrase_required"
        );
    }
}

#[test]
fn classify_connect_error_maps_host_unreachable() {
    let e = anyhow::Error::from(AuthError::HostUnreachable);
    assert_eq!(
        classify_connect_error(&e, None, CLASSIFY_HOST).code,
        "host_unreachable"
    );
}

#[test]
fn classify_connect_error_maps_method_not_offered_key_unreadable_and_agent_unavailable_to_auth_rejected(
) {
    for variant in [
        AuthError::MethodNotOffered("publickey".into()),
        AuthError::MultiFactorRequired("publickey".into()),
        AuthError::KeyUnreadable("x".into()),
        AuthError::LegacyPemUnreadable,
        AuthError::AgentUnavailable("x".into()),
        AuthError::AgentNoIdentities("x".into()),
    ] {
        let e = anyhow::Error::from(variant);
        assert_eq!(
            classify_connect_error(&e, None, CLASSIFY_HOST).code,
            "auth_rejected"
        );
    }
}

/// An error that is NOT an `AuthError` falls back to `"other"` and keeps its
/// own text, as `auth_error_message` does. A failed TCP connect is not such
/// a case: it carries `AuthError::HostUnreachable`.
#[test]
fn classify_connect_error_falls_back_to_other_for_a_non_auth_error() {
    let e = anyhow::anyhow!("connection reset by peer");
    let classified = classify_connect_error(&e, None, CLASSIFY_HOST);
    assert_eq!(classified.code, "other");
    assert_eq!(classified.message, "connection reset by peer");
}

/// A refused host key (`Unknown` or `Mismatch`) goes BEFORE any sign-in
/// classification; only a `ConnectFailure` is checked earlier. The two
/// messages are those of UX spec §10, word for word apart from the app's
/// name, because the user reads them unchanged in the connection field. The
/// codes differ, `host_key_rejected` and `host_key_changed`: the frontend
/// reads only the code, never the text, and offers "Remove old key" for the
/// second (design 2026-12-19 §6).
#[test]
fn classify_connect_error_prefers_host_key_decision_over_auth_classification() {
    // A made-up underlying error: with a refused host key, the
    // classification looks at it only for a `ConnectFailure`.
    let e = anyhow::anyhow!("irrelevant underlying error");

    let unknown = classify_connect_error(&e, Some(HostKeyDecision::Unknown), CLASSIFY_HOST);
    assert_eq!(unknown.code, "host_key_rejected");
    assert_eq!(
        unknown.message,
        "The host key wasn't confirmed, so aidevbridge didn't connect."
    );

    let mismatch = classify_connect_error(&e, Some(HostKeyDecision::Mismatch), CLASSIFY_HOST);
    assert_eq!(mismatch.code, "host_key_changed");
    assert_eq!(
        mismatch.message,
        "The host key of 192.0.2.20 has changed. Someone may be intercepting the connection \
         — or the server was reinstalled. If you're sure, choose Remove old key and compare \
         the new key's fingerprint when aidevbridge asks (or remove the entry from \
         ~/.ssh/known_hosts with ssh-keygen -R \"192.0.2.20\")."
    );
}

/// The host in the message is the name under which `known_hosts` lists it
/// (`known_hosts::host_token`, as `connect_host_core` calls it): the host
/// itself on port 22, `[host]:port` otherwise, an IPv6 literal too. That is
/// the name under which the user looks for the old entry to remove.
#[test]
fn a_changed_host_key_names_the_known_hosts_token() {
    let e = anyhow::anyhow!("irrelevant underlying error");
    for (hostname, port, named) in [
        ("192.0.2.20", 22, "192.0.2.20"),
        ("vm.example", 22, "vm.example"),
        ("vm.example", 2222, "[vm.example]:2222"),
        ("fe80::1", 22, "fe80::1"),
        ("fe80::1", 2222, "[fe80::1]:2222"),
    ] {
        let host = known_hosts::host_token(hostname, port);
        let mismatch = classify_connect_error(&e, Some(HostKeyDecision::Mismatch), &host);
        assert_eq!(mismatch.code, "host_key_changed");
        assert!(
            mismatch
                .message
                .starts_with(&format!("The host key of {named} has changed. ")),
            "{hostname}:{port}: {}",
            mismatch.message
        );
    }
}

#[test]
fn rsa_signing_failure_survives_context_and_does_not_request_passphrase() {
    let error = anyhow::Error::new(AuthError::SigningFailed).context("authentication failed");
    for decision in [None, Some(HostKeyDecision::Known)] {
        let classified = classify_connect_error(&error, decision, CLASSIFY_HOST);
        assert_eq!(classified.code, "auth_rejected");
        assert_eq!(classified.message, AuthError::SigningFailed.user_message());
        assert_ne!(
            classified.message,
            AuthError::PassphraseWrong.user_message()
        );
    }
}

// --- AckWindow (bookkeeping only) ---

#[test]
fn ack_window_has_room_up_to_capacity() {
    let mut w = AckWindow::new(100);
    assert!(w.has_room(100));
    w.reserve(100);
    assert!(!w.has_room(1));
}

#[test]
fn ack_window_release_restores_room() {
    let mut w = AckWindow::new(100);
    w.reserve(100);
    assert!(!w.has_room(1));
    w.release(40);
    assert!(w.has_room(40));
    assert!(!w.has_room(41));
}

#[test]
fn ack_window_lets_a_single_oversized_chunk_through_when_empty() {
    let w = AckWindow::new(10);
    assert!(w.has_room(999));
}

#[test]
fn ack_window_oversized_chunk_still_blocks_a_second_chunk_until_acked() {
    let mut w = AckWindow::new(10);
    w.reserve(999);
    assert!(!w.has_room(1));
}

#[test]
fn ack_window_release_saturates_instead_of_underflowing() {
    let mut w = AckWindow::new(100);
    w.reserve(10);
    w.release(999); // an oversized or repeated ack
    assert_eq!(w.in_flight(), 0);
    assert!(w.has_room(100));
}

/// An event counts until its last byte is acknowledged; one ack may cover
/// several events (the tile's last ack does) or only a part of one.
#[test]
fn ack_window_counts_the_events_that_are_not_fully_acknowledged() {
    let mut w = AckWindow::new(100);
    for len in [10, 20, 30] {
        w.reserve(len);
    }
    assert_eq!(w.events, [10, 20, 30]);
    w.release(15);
    assert_eq!(w.events, [15, 30]);
    w.release(45);
    assert!(w.events.is_empty());
    assert_eq!(w.in_flight(), 0);
    w.release(999); // an oversized or repeated ack
    w.reserve(5);
    assert_eq!(w.events, [5]);
}

// --- AckGate (the actual brake, async) ---

/// Fewer than `PACED_EVENTS` on their way: a key's echo must not wait.
#[tokio::test(start_paused = true)]
async fn ack_gate_does_not_pace_a_page_that_keeps_up() {
    let gate = AckGate::new(1000);
    for _ in 1..PACED_EVENTS {
        gate.wait_for_room(1).await;
    }
    let started = tokio::time::Instant::now();
    gate.pace().await;
    assert_eq!(started.elapsed(), Duration::ZERO);
}

#[tokio::test(start_paused = true)]
async fn ack_gate_paces_until_an_event_is_acknowledged() {
    let gate = Arc::new(AckGate::new(1000));
    for _ in 0..PACED_EVENTS {
        gate.wait_for_room(10).await;
    }
    let started = tokio::time::Instant::now();
    let g = gate.clone();
    tokio::spawn(async move {
        tokio::time::sleep(PACE_LIMIT / 4).await;
        g.ack(9); // not the whole event yet
        tokio::time::sleep(PACE_LIMIT / 4).await;
        g.ack(1);
    });
    gate.pace().await;
    let waited = started.elapsed();
    assert!(
        waited >= PACE_LIMIT / 2 && waited < PACE_LIMIT,
        "{waited:?}"
    );
}

/// Without any ack the pump goes on after `PACE_LIMIT`: only the bytes and
/// the stall guard may hold a page that rests.
#[tokio::test(start_paused = true)]
async fn ack_gate_stops_pacing_a_page_that_rests() {
    let gate = AckGate::new(1000);
    for _ in 0..PACED_EVENTS {
        gate.wait_for_room(1).await;
    }
    let started = tokio::time::Instant::now();
    gate.pace().await;
    let waited = started.elapsed();
    assert!(
        waited >= PACE_LIMIT && waited < PACE_LIMIT * 2,
        "{waited:?}"
    );
}

/// The most important test of the brake: shows that `wait_for_room` REALLY
/// blocks, not only counts bytes, and that an `ack()` really releases it.
#[tokio::test]
async fn ack_gate_actually_restrains_and_then_releases() {
    let gate = Arc::new(AckGate::new(10));
    gate.wait_for_room(10).await; // window fully used up

    let g = gate.clone();
    let mut waiter = tokio::spawn(async move {
        g.wait_for_room(5).await;
    });

    let premature = tokio::time::timeout(std::time::Duration::from_millis(100), &mut waiter).await;
    assert!(
        premature.is_err(),
        "wait_for_room durfte ohne ausreichenden Kredit nicht zurueckkehren"
    );

    gate.ack(5);

    let completed = tokio::time::timeout(std::time::Duration::from_millis(500), waiter).await;
    assert!(
        completed.is_ok(),
        "wait_for_room haette nach ack() zurueckkehren muessen"
    );
}

// --- ack_output_impl for an entry that is already gone: the pump task
// removes the terminal entry BEFORE the WebView sends the ack for the last
// chunk from its `write()` callback. That late ack then finds nothing: no
// error, the same idempotence as in `disconnect_host_impl`. ---

#[tokio::test]
async fn ack_for_an_unknown_terminal_is_ok_not_an_error() {
    let state = Arc::new(AppState::default());
    let r = ack_output_impl(&state, "h1".into(), "gone".into(), 42).await;
    assert!(
        r.is_ok(),
        "ein nachlaufendes Ack fuer einen bereits entfernten Eintrag ist kein Fehler"
    );
}

// --- wait_for_room_cancel_or_stall: a cancel signal so that the pump task
// is not orphaned when its session is cleaned up while it waits in
// `wait_for_room`; a stall limit against a renderer that no longer acks ---

/// The actual proof of the cancel signal: without credit AND without a
/// cancel the function hangs. When a cancel signal comes, it MUST return, and
/// with `Cancelled`, not `Proceed`: an implementation that wrongly gave
/// `Proceed` on a cancel would let the pump loop call `sink.send()` although
/// no credit was reserved (the bookkeeping would go wrong).
///
/// `stall_timeout` is an hour on purpose: this test checks the cancel path,
/// not the guard, so the guard must not be what ends the wait.
#[tokio::test]
async fn wait_for_room_cancel_or_stall_returns_cancelled_instead_of_hanging_forever() {
    let gate = Arc::new(AckGate::new(10));
    gate.wait_for_room(10).await; // window used up, nobody will ever ack

    let cancel = Arc::new(Notify::new());
    let g = gate.clone();
    let c = cancel.clone();
    let mut waiter = tokio::spawn(async move {
        wait_for_room_cancel_or_stall(&g, &c, 5, Duration::from_secs(3600)).await
    });

    let premature = tokio::time::timeout(Duration::from_millis(100), &mut waiter).await;
    assert!(
        premature.is_err(),
        "ohne Kredit, ohne Abbruch und ohne abgelaufenen Waechter darf sie nicht zurueckkehren"
    );

    cancel.notify_one();

    let completed = tokio::time::timeout(Duration::from_millis(500), waiter)
        .await
        .expect("haette nach dem Abbruchsignal zurueckkehren muessen")
        .expect("Task ist gepanickt");
    assert_eq!(
        completed,
        PumpDecision::Cancelled,
        "ein Abbruch muss Cancelled liefern (kein Kredit reserviert)"
    );
}

/// The `notify_one` choice from the cancel side: `close_entry` sends the
/// cancel with `notify_one`, which stores a wake-up (the doc comment of
/// `AckGate` gives the same reasoning for `ack`), so a cancel signal that
/// arrives BEFORE the wait must not get lost.
#[tokio::test]
async fn wait_for_room_cancel_or_stall_does_not_lose_a_cancel_sent_before_waiting() {
    let gate = AckGate::new(10);
    gate.wait_for_room(10).await; // used up
    let cancel = Notify::new();
    cancel.notify_one(); // cancel BEFORE the call

    let decision = tokio::time::timeout(
        Duration::from_millis(200),
        wait_for_room_cancel_or_stall(&gate, &cancel, 5, Duration::from_secs(3600)),
    )
    .await
    .expect("haette nicht haengen duerfen -- verlorenes Weck-Signal?");
    assert_eq!(
        decision,
        PumpDecision::Cancelled,
        "ein VOR dem Warten gesetztes Abbruchsignal darf nicht verloren gehen"
    );
}

/// Credit available -> `Proceed`. The dullest case, and still needed:
/// without it an implementation that never answers `Proceed` (that waits
/// only for a cancel or the stall limit) could pass the two cancel tests
/// above.
#[tokio::test]
async fn wait_for_room_cancel_or_stall_proceeds_when_there_is_room() {
    let gate = AckGate::new(1000);
    let cancel = Notify::new();
    let decision =
        wait_for_room_cancel_or_stall(&gate, &cancel, 10, Duration::from_millis(50)).await;
    assert_eq!(decision, PumpDecision::Proceed);
}

/// The guard itself: window full, nobody acks, no cancel; after
/// `stall_timeout`, `Stalled` MUST come instead of a hang. That lets the pump
/// end a terminal whose renderer no longer acks (after `STALL_TIMEOUT`)
/// instead of waiting for it forever.
#[tokio::test]
async fn wait_for_room_cancel_or_stall_reports_stalled_when_no_ack_ever_arrives() {
    let gate = AckGate::new(10);
    gate.wait_for_room(10).await; // used up
    let cancel = Notify::new();

    let started = std::time::Instant::now();
    let decision = tokio::time::timeout(
        Duration::from_secs(5),
        wait_for_room_cancel_or_stall(&gate, &cancel, 5, Duration::from_millis(150)),
    )
    .await
    .expect("der Waechter haette nach stall_timeout zurueckkehren muessen, statt zu haengen");

    assert_eq!(decision, PumpDecision::Stalled);
    assert!(
        started.elapsed() >= Duration::from_millis(150),
        "der Waechter darf nicht VOR seinem Zeitlimit feuern -- sonst wuerde er einen \
         langsamen, aber gesunden Renderer abschiessen (tatsaechlich: {:?})",
        started.elapsed()
    );
}

/// The other direction, and the more important of the two guard tests: a
/// renderer that acks slowly but STEADILY must NOT be cut off over a total
/// time well beyond `stall_timeout`. The limit applies per call, not to the
/// session's lifetime; measured across calls, every session that lives under
/// backpressure longer than `STALL_TIMEOUT` would die.
///
/// What this test does NOT prove: it calls `wait_for_room_cancel_or_stall`
/// directly, not the pump loop (`TerminalPump::run`, which calls it through
/// `forward`), so a deadline spanned outside the loop would be invisible to
/// it. What it proves: a
/// steadily acking caller never gets `Stalled` over REPEATED calls, AND the
/// total time exceeds `stall_timeout` (see the assertion below). Each call
/// starts its own `tokio::time::sleep`.
#[tokio::test]
async fn wait_for_room_cancel_or_stall_budget_is_per_call_not_per_session() {
    // The time ratios are far apart on purpose: each SINGLE wait has a
    // factor of 20 headroom against the limit (25 ms against 500 ms), so the
    // test does not flake on a busy machine; the SUM (25 x 25 ms = 625 ms)
    // still exceeds the limit. That combination is the point: with one limit
    // across calls the test would fail, with a per-call limit it passes.
    let gate = Arc::new(AckGate::new(100));
    let cancel = Notify::new();
    let stall_timeout = Duration::from_millis(500);
    const ROUNDS: usize = 25;
    const ACK_DELAY: Duration = Duration::from_millis(25);

    // Use up the window first, so that round 0 really waits. Otherwise the
    // empty window lets the first round through at once, and the test checks
    // one round fewer than it claims to.
    gate.wait_for_room(100).await;

    let started = std::time::Instant::now();
    for round in 0..ROUNDS {
        // Exactly ONE acker per round, which frees exactly the reserved
        // amount: after it `in_flight` is 0 again and the round reserves
        // 100 again. No surplus acks that the saturating subtraction in
        // `release` would swallow silently: the bookkeeping stays easy to
        // follow.
        let g = gate.clone();
        tokio::spawn(async move {
            tokio::time::sleep(ACK_DELAY).await;
            g.ack(100);
        });
        let decision = wait_for_room_cancel_or_stall(&gate, &cancel, 100, stall_timeout).await;
        assert_eq!(
            decision,
            PumpDecision::Proceed,
            "Runde {round}: ein stetig ackender Renderer darf nie Stalled bekommen"
        );
    }
    assert!(
        started.elapsed() > stall_timeout,
        "der Test ist vakuos, wenn die Gesamtdauer ({:?}) das Zeitlimit ({stall_timeout:?}) \
         nicht ueberschreitet -- dann haette auch ein einziges globales Zeitlimit gereicht",
        started.elapsed()
    );
}

// --- read_known_hosts_text ---

#[tokio::test]
async fn read_known_hosts_text_missing_file_is_empty_not_an_error() {
    let path = std::env::temp_dir().join(format!(
        "aidevbridge_test_read_known_hosts_missing_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    assert!(!path.exists());
    let text = read_known_hosts_text(&path)
        .await
        .expect("eine fehlende Datei ist kein Fehler");
    assert_eq!(text, "", "eine fehlende Datei zaehlt als leerer Inhalt");
}

/// The case that matters: a file that EXISTS but cannot be read (here a folder
/// under the same path; `read_to_string` on a folder fails with an error
/// that is NOT `NotFound`) must NOT be treated like an empty file. Otherwise
/// every host would be `Unknown`, and a key that really changed would not be
/// recognized as `Mismatch`.
#[tokio::test]
async fn read_known_hosts_text_unreadable_path_is_an_error_naming_the_path() {
    let path = std::env::temp_dir().join(format!(
        "aidevbridge_test_read_known_hosts_unreadable_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&path).unwrap();

    let err = read_known_hosts_text(&path).await.expect_err(
        "ein Verzeichnis laesst sich nicht als Text lesen -- das ist ein Fehler, keine leere Datei",
    );
    assert!(
        err.contains(&path.display().to_string()),
        "Meldung soll den betroffenen Pfad nennen: {err}"
    );

    let _ = std::fs::remove_dir(&path);
}

// --- Host management: the commands (`list_hosts_impl`, `add_host_impl`,
// `update_host_impl`, `remove_host_impl`, `ui_settings_impl`) take
// `settings_path` as a parameter, so these tests never touch the real
// `settings.toml` in the app's config folder (the same pattern as
// `settings::load_from` and `update_at`, which get the path too).

fn unique_temp_settings_path(tag: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    std::env::temp_dir().join(format!("aidevbridge_test_cmd_settings_{tag}_{nanos}.toml"))
}

/// Placeholder where a test deliberately uses a missing host or broken file.
fn missing_target() -> HostTargetDto {
    HostTargetDto {
        hostname: "missing.example.test".into(),
        user: "u".into(),
        port: 22,
    }
}

fn new_host_dto(hostname: &str) -> NewHostEntryDto {
    NewHostEntryDto {
        label: hostname.to_string(),
        hostname: hostname.to_string(),
        user: "u".to_string(),
        port: 22,
        tmux_socket: None,
        history_limit: None,
        key_path: None,
        auth_kind: None,
        show_default_socket: None,
    }
}

#[test]
fn list_hosts_impl_on_a_missing_settings_file_is_an_empty_list_not_an_error() {
    let path = unique_temp_settings_path("list_missing");
    assert!(!path.exists());
    assert_eq!(list_hosts_impl(&path).unwrap(), Vec::new());
}

#[test]
fn add_host_impl_persists_defaults_and_list_hosts_impl_sees_it_afterwards() {
    let path = unique_temp_settings_path("add");
    let entry = add_host_impl(&path, new_host_dto("192.0.2.50")).unwrap();
    assert_eq!(entry.hostname, "192.0.2.50");
    assert_eq!(entry.port, 22);
    assert_eq!(entry.tmux_socket, "agentbridge");
    assert_eq!(entry.history_limit, settings::default_history());
    assert!(!entry.id.is_empty());

    let hosts = list_hosts_impl(&path).unwrap();
    assert_eq!(hosts.len(), 1);
    assert_eq!(hosts[0].id, entry.id);
    let _ = std::fs::remove_file(&path);
}

#[test]
fn add_host_impl_twice_produces_two_distinct_ids_and_keeps_both() {
    let path = unique_temp_settings_path("add_twice");
    let a = add_host_impl(&path, new_host_dto("192.0.2.51")).unwrap();
    let b = add_host_impl(&path, new_host_dto("192.0.2.52")).unwrap();
    assert_ne!(a.id, b.id, "zwei Hosts duerfen nicht dieselbe id bekommen");

    let hosts = list_hosts_impl(&path).unwrap();
    assert_eq!(
        hosts.len(),
        2,
        "der zweite add_host darf den ersten nicht ueberschreiben"
    );
    let _ = std::fs::remove_file(&path);
}

/// The tick of the tmux row in the host check (`tmux_ok`) follows the same
/// rule as the tmux part of `blocking_problem`. It is about "3.0 or newer",
/// not about the measured versions: 3.2a is unmeasured but passes.
#[test]
fn preflight_dto_tmux_ok_follows_the_blocking_tmux_rule() {
    for (version, ok) in [
        (None, false),
        (Some("2.8"), false),
        (Some(""), false),
        (Some("banana"), false),
        (Some("3.0"), true),
        (Some("3.2a"), true),
        (Some("3.6"), true),
    ] {
        let dto = PreflightReportDto::from(crate::preflight::HostCheck {
            platform: crate::platform::HostPlatform::Linux,
            tools: Some(crate::preflight::PreflightReport {
                tmux_version: version.map(String::from),
                has_base64: true,
                socket_dir_writable: true,
                shell_output: None,
            }),
        });
        assert_eq!(dto.tmux_ok, ok, "{version:?}");
        assert_eq!(
            dto.blocking_problem.is_none(),
            ok,
            "{version:?}: {:?}",
            dto.blocking_problem
        );
        let json = serde_json::to_value(&dto).unwrap();
        assert_eq!(json["tmux_ok"], serde_json::json!(ok), "{version:?}");
    }
}

/// A host check of a Windows host passes the system and runs no tool probe;
/// psmux and the account's rights take its place (`windows::preflight`).
/// Built from a `HostCheck`, as the POSIX path does, it has neither.
#[test]
fn preflight_dto_of_a_windows_host_has_no_tool_rows() {
    let dto = PreflightReportDto::from(crate::preflight::HostCheck {
        platform: crate::platform::HostPlatform::Windows,
        tools: None,
    });
    assert!(dto.platform_ok);
    assert!(!dto.tools_checked);
    assert_eq!(dto.blocking_problem, None);
    assert_eq!(dto.psmux_version, None);
    let json = serde_json::to_value(&dto).unwrap();
    assert_eq!(json["platform"], serde_json::json!("windows"));
    assert_eq!(json["tools_checked"], serde_json::json!(false));
    assert_eq!(json["psmux_ok"], serde_json::json!(false));
    assert_eq!(json["account_ok"], serde_json::json!(false));
}

/// The host check of a Windows host asks the host shell, never a POSIX
/// line; without a host shell it fails with the shell's reason.
#[tokio::test]
async fn the_host_check_of_a_windows_host_goes_through_the_host_shell() {
    let (fixture, state) = hermetic_list_host(vec![
        (
            Some(1),
            "",
            "'uname' is not recognized as an internal or external command,\r\n",
        ),
        (
            Some(0),
            "\r\nMicrosoft Windows [Version 10.0.26300.10251]\r\n",
            "",
        ),
        (Some(1), "", "no host shell\r\n"),
    ])
    .await;
    let checked = tokio::time::timeout(
        Duration::from_secs(8),
        run_preflight_impl(&state, "hermetic-h0".into()),
    )
    .await
    .unwrap();
    let error = checked.expect_err("no host shell");
    assert!(error.contains("the host shell ended"), "{error}");
    assert_eq!(
        fixture.control_commands(),
        [
            crate::platform::UNIX_PROBE.to_string(),
            crate::platform::WINDOWS_PROBE.to_string(),
            crate::winhost::worker::boot_line()
        ]
    );
    hermetic_finish(fixture, &state).await;
}

/// A macOS host passes the system row; its tools decide, and a missing tmux
/// names the package managers of a Mac.
#[test]
fn preflight_dto_of_a_macos_host_is_decided_by_the_tools() {
    for tmux_version in [None, Some("3.6")] {
        let dto = PreflightReportDto::from(crate::preflight::HostCheck {
            platform: crate::platform::HostPlatform::MacOs,
            tools: Some(crate::preflight::PreflightReport {
                tmux_version: tmux_version.map(String::from),
                has_base64: true,
                socket_dir_writable: true,
                shell_output: None,
            }),
        });
        assert!(dto.platform_ok);
        assert!(dto.tools_checked);
        assert_eq!(dto.tmux_ok, tmux_version.is_some());
        match tmux_version {
            Some(_) => assert_eq!(dto.blocking_problem, None),
            None => {
                let problem = dto.blocking_problem.as_deref().unwrap();
                assert!(problem.contains("brew install tmux"), "{problem}");
            }
        }
    }
}

/// Linux, WSL and systems the app does not tell apart keep the old rules:
/// the system row passes, and the tools decide.
#[test]
fn preflight_dto_of_linux_like_hosts_is_decided_by_the_tools() {
    use crate::platform::HostPlatform;
    for platform in [
        HostPlatform::Linux,
        HostPlatform::Wsl,
        HostPlatform::OtherUnix,
        HostPlatform::Unknown,
    ] {
        let dto = PreflightReportDto::from(crate::preflight::HostCheck {
            platform,
            tools: Some(crate::preflight::PreflightReport {
                tmux_version: Some("3.4".into()),
                has_base64: true,
                socket_dir_writable: true,
                shell_output: None,
            }),
        });
        assert!(dto.platform_ok, "{platform:?}");
        assert!(dto.tools_checked, "{platform:?}");
        assert!(dto.blocking_problem.is_none(), "{platform:?}");
    }
}

// --- UI v2 spec §12.4, §16.3: ui_settings_impl ---

#[test]
fn ui_settings_impl_reads_the_default_without_creating_a_file() {
    let path = unique_temp_settings_path("ui_settings_read");
    let dto = ui_settings_impl(&path, None).unwrap();
    assert_eq!(dto.theme, "turquoise");
    assert!(
        !path.exists(),
        "Lesen darf die Datei nicht anlegen (Spec §12.3)"
    );
}

#[test]
fn ui_settings_impl_patch_writes_the_ui_section_and_keeps_hosts() {
    let path = unique_temp_settings_path("ui_settings_patch");
    add_host_impl(&path, new_host_dto("192.0.2.60")).unwrap();
    let dto = ui_settings_impl(&path, Some(theme_patch("slate"))).unwrap();
    assert_eq!(dto.theme, "slate");
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(text.contains("[ui]"), "{text}");
    assert!(text.contains("theme = \"slate\""), "{text}");
    assert_eq!(
        list_hosts_impl(&path).unwrap().len(),
        1,
        "Hosts bleiben erhalten"
    );
    assert_eq!(ui_settings_impl(&path, None).unwrap().theme, "slate");
    assert_eq!(
        settings::temp_files_beside(&path),
        Vec::<PathBuf>::new(),
        "temporaere Datei wurde umbenannt"
    );
    let _ = std::fs::remove_file(&path);
}

// --- UX spec §7.1, §9.2: terminal defaults and the workspace through
// `ui_settings` ---

fn theme_patch(theme: &str) -> UiSettingsPatchDto {
    UiSettingsPatchDto {
        theme: Some(theme.into()),
        ..Default::default()
    }
}

fn tile(slot: u8, host_id: &str, session: &str) -> TileEntryDto {
    TileEntryDto {
        slot,
        host_id: host_id.into(),
        session: session.into(),
        foreign_session: None,
        socket: None,
    }
}

fn dirs(last: Option<&str>, recent: &[&str]) -> HostDirsDto {
    HostDirsDto {
        last: last.map(String::from),
        recent: recent.iter().map(|d| d.to_string()).collect(),
    }
}

/// A workspace that points at both hosts.
fn busy_workspace(a: &str, b: &str) -> WorkspaceDto {
    WorkspaceDto {
        layout: 4,
        tiles_version: 2,
        sidebar_collapsed: true,
        expanded: vec![a.into(), b.into()],
        connected: vec![a.into()],
        tiles: vec![tile(0, a, "one"), tile(1, b, "two")],
        dirs: BTreeMap::from([
            (a.to_string(), dirs(Some("/srv/a"), &["/srv/a", "/opt/x"])),
            (b.to_string(), dirs(None, &["/srv/b"])),
        ]),
    }
}

fn empty_workspace() -> WorkspaceDto {
    WorkspaceDto {
        layout: 1,
        // as Workspace::default(): the state that
        // ui_settings_impl_reads_every_default_and_names_the_settings_file
        // reads from a missing file
        tiles_version: settings::TILES_VERSION_SLOTS,
        sidebar_collapsed: false,
        expanded: Vec::new(),
        connected: Vec::new(),
        tiles: Vec::new(),
        dirs: BTreeMap::new(),
    }
}

#[test]
fn ui_settings_impl_reads_every_default_and_names_the_settings_file() {
    let path = unique_temp_settings_path("ui_settings_defaults");
    let dto = ui_settings_impl(&path, None).unwrap();
    assert_eq!(
        dto,
        UiSettingsDto {
            theme: "turquoise".into(),
            terminal_font_size: 13,
            copy_on_select: false,
            ctrl_cv_clipboard: true,
            right_click: "menu".into(),
            restore_workspace: true,
            sidebar_width: 240,
            screen_reader_mode: false,
            sidebar_rail: true,
            notify_waiting: false,
            workspace: empty_workspace(),
            workspace_targets: BTreeMap::new(),
            settings_path: path.display().to_string(),
        }
    );
    assert!(!path.exists(), "Lesen legt die Datei nicht an");
}

#[test]
fn ui_settings_impl_patch_with_only_the_theme_changes_nothing_else() {
    let path = unique_temp_settings_path("ui_settings_theme_only");
    let a = add_host_impl(&path, new_host_dto("192.0.2.61")).unwrap();
    let b = add_host_impl(&path, new_host_dto("192.0.2.62")).unwrap();
    // First move everything off the default, so that "unchanged" means
    // something.
    let before = ui_settings_impl(
        &path,
        Some(UiSettingsPatchDto {
            theme: Some("slate".into()),
            terminal_font_size: Some(17),
            copy_on_select: Some(true),
            ctrl_cv_clipboard: Some(false),
            right_click: Some("paste".into()),
            restore_workspace: Some(false),
            sidebar_width: Some(300),
            screen_reader_mode: Some(true),
            sidebar_rail: Some(false),
            notify_waiting: Some(true),
            workspace_targets: Some(ui_settings_impl(&path, None).unwrap().workspace_targets),
            workspace: Some(busy_workspace(&a.id, &b.id)),
        }),
    )
    .unwrap();
    assert_eq!(before.terminal_font_size, 17);
    assert!(before.copy_on_select);
    assert!(!before.ctrl_cv_clipboard);
    assert_eq!(before.right_click, "paste");
    assert!(!before.restore_workspace);
    assert_eq!(before.sidebar_width, 300);
    assert!(before.screen_reader_mode);
    assert!(!before.sidebar_rail);
    assert!(before.notify_waiting);
    assert_eq!(before.workspace, busy_workspace(&a.id, &b.id));

    let after = ui_settings_impl(&path, Some(theme_patch("turquoise-slate"))).unwrap();
    assert_eq!(after.theme, "turquoise-slate");
    assert_eq!(
        UiSettingsDto {
            theme: before.theme.clone(),
            ..after.clone()
        },
        before,
        "ausser dem Thema bleibt alles stehen"
    );
    assert_eq!(ui_settings_impl(&path, None).unwrap(), after);
    assert_eq!(list_hosts_impl(&path).unwrap().len(), 2, "Hosts bleiben");
    let _ = std::fs::remove_file(&path);
}

#[test]
fn ui_settings_impl_applies_each_patched_field_alone() {
    let path = unique_temp_settings_path("ui_settings_each_field");
    let patches = [
        UiSettingsPatchDto {
            terminal_font_size: Some(18),
            ..Default::default()
        },
        UiSettingsPatchDto {
            screen_reader_mode: Some(true),
            ..Default::default()
        },
        UiSettingsPatchDto {
            sidebar_rail: Some(false),
            ..Default::default()
        },
        UiSettingsPatchDto {
            notify_waiting: Some(true),
            ..Default::default()
        },
        UiSettingsPatchDto {
            copy_on_select: Some(true),
            ..Default::default()
        },
        UiSettingsPatchDto {
            ctrl_cv_clipboard: Some(false),
            ..Default::default()
        },
        UiSettingsPatchDto {
            right_click: Some("paste".into()),
            ..Default::default()
        },
        UiSettingsPatchDto {
            restore_workspace: Some(false),
            ..Default::default()
        },
        UiSettingsPatchDto {
            sidebar_width: Some(360),
            ..Default::default()
        },
    ];
    let mut expected = ui_settings_impl(&path, None).unwrap();
    for patch in patches {
        let got = ui_settings_impl(&path, Some(patch.clone())).unwrap();
        // Exactly the patched field changes.
        if let Some(value) = patch.terminal_font_size {
            expected.terminal_font_size = value;
        }
        if let Some(value) = patch.copy_on_select {
            expected.copy_on_select = value;
        }
        if let Some(value) = patch.ctrl_cv_clipboard {
            expected.ctrl_cv_clipboard = value;
        }
        if let Some(value) = patch.right_click {
            expected.right_click = value;
        }
        if let Some(value) = patch.restore_workspace {
            expected.restore_workspace = value;
        }
        if let Some(value) = patch.sidebar_width {
            expected.sidebar_width = value;
        }
        if let Some(value) = patch.screen_reader_mode {
            expected.screen_reader_mode = value;
        }
        if let Some(value) = patch.sidebar_rail {
            expected.sidebar_rail = value;
        }
        if let Some(value) = patch.notify_waiting {
            expected.notify_waiting = value;
        }
        assert_eq!(got, expected);
    }
    assert_eq!(ui_settings_impl(&path, None).unwrap(), expected);
    let _ = std::fs::remove_file(&path);
}

#[test]
fn ui_settings_impl_clamps_patched_values_and_returns_what_was_stored() {
    let path = unique_temp_settings_path("ui_settings_clamp");
    let mut workspace = empty_workspace();
    workspace.layout = 3;
    workspace.tiles = vec![tile(9, "nobody", "x")];
    let dto = ui_settings_impl(
        &path,
        Some(UiSettingsPatchDto {
            terminal_font_size: Some(99),
            right_click: Some("bogus".into()),
            sidebar_width: Some(10),
            workspace_targets: Some(ui_settings_impl(&path, None).unwrap().workspace_targets),
            workspace: Some(workspace),
            ..Default::default()
        }),
    )
    .unwrap();
    // The answer shows the stored state, not the one sent.
    assert_eq!(dto.terminal_font_size, 13);
    assert_eq!(dto.right_click, "menu");
    assert_eq!(dto.sidebar_width, 240);
    assert_eq!(dto.workspace, empty_workspace());
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(text.contains("terminal_font_size = 13"), "{text}");
    assert!(text.contains("sidebar_width = 240"), "{text}");
    assert_eq!(ui_settings_impl(&path, None).unwrap(), dto);
    let _ = std::fs::remove_file(&path);
}

#[test]
fn ui_settings_impl_patch_with_a_workspace_replaces_the_whole_workspace() {
    let path = unique_temp_settings_path("ui_settings_workspace");
    let a = add_host_impl(&path, new_host_dto("192.0.2.63")).unwrap();
    let b = add_host_impl(&path, new_host_dto("192.0.2.64")).unwrap();

    let first = busy_workspace(&a.id, &b.id);
    let dto = ui_settings_impl(
        &path,
        Some(UiSettingsPatchDto {
            workspace_targets: Some(ui_settings_impl(&path, None).unwrap().workspace_targets),
            workspace: Some(first.clone()),
            ..Default::default()
        }),
    )
    .unwrap();
    assert_eq!(dto.workspace, first);

    // A second, entirely different workspace replaces the first one
    // completely; nothing of the first is mixed in.
    let second = WorkspaceDto {
        layout: 2,
        tiles_version: 2,
        sidebar_collapsed: false,
        expanded: vec![b.id.clone()],
        connected: Vec::new(),
        tiles: vec![tile(2, &b.id, "three")],
        dirs: BTreeMap::from([(b.id.clone(), dirs(Some("/only/b"), &["/only/b"]))]),
    };
    let dto = ui_settings_impl(
        &path,
        Some(UiSettingsPatchDto {
            workspace_targets: Some(ui_settings_impl(&path, None).unwrap().workspace_targets),
            workspace: Some(second.clone()),
            ..Default::default()
        }),
    )
    .unwrap();
    assert_eq!(dto.workspace, second);
    assert_eq!(ui_settings_impl(&path, None).unwrap().workspace, second);

    // Without `workspace` in the patch, it stays as it is.
    let dto = ui_settings_impl(&path, Some(theme_patch("slate"))).unwrap();
    assert_eq!(dto.workspace, second);
    let _ = std::fs::remove_file(&path);
}

#[test]
fn ui_settings_impl_drops_workspace_entries_of_unknown_hosts_when_saving() {
    let path = unique_temp_settings_path("ui_settings_unknown_hosts");
    let a = add_host_impl(&path, new_host_dto("192.0.2.65")).unwrap();
    let mut workspace = busy_workspace(&a.id, "host_ghost");
    workspace.tiles.push(tile(2, "host_ghost", "three"));
    let dto = ui_settings_impl(
        &path,
        Some(UiSettingsPatchDto {
            workspace_targets: Some(ui_settings_impl(&path, None).unwrap().workspace_targets),
            workspace: Some(workspace),
            ..Default::default()
        }),
    )
    .unwrap();
    assert_eq!(dto.workspace.expanded, std::slice::from_ref(&a.id));
    assert_eq!(dto.workspace.connected, std::slice::from_ref(&a.id));
    assert_eq!(dto.workspace.tiles, [tile(0, &a.id, "one")]);
    assert_eq!(dto.workspace.dirs.keys().collect::<Vec<_>>(), [&a.id]);
    assert!(!std::fs::read_to_string(&path).unwrap().contains("ghost"));
    let _ = std::fs::remove_file(&path);
}

#[test]
fn remove_host_impl_removes_the_host_from_expanded_connected_tiles_and_dirs() {
    let path = unique_temp_settings_path("remove_host_workspace");
    let a = add_host_impl(&path, new_host_dto("192.0.2.66")).unwrap();
    let b = add_host_impl(&path, new_host_dto("192.0.2.67")).unwrap();
    ui_settings_impl(
        &path,
        Some(UiSettingsPatchDto {
            workspace_targets: Some(ui_settings_impl(&path, None).unwrap().workspace_targets),
            workspace: Some(busy_workspace(&a.id, &b.id)),
            ..Default::default()
        }),
    )
    .unwrap();

    remove_host_impl(&path, &a.id, &HostTargetDto::from(&a)).unwrap();

    let workspace = ui_settings_impl(&path, None).unwrap().workspace;
    assert_eq!(workspace.expanded, std::slice::from_ref(&b.id));
    assert!(workspace.connected.is_empty());
    assert_eq!(workspace.tiles, [tile(1, &b.id, "two")]);
    assert_eq!(
        workspace.dirs,
        BTreeMap::from([(b.id.clone(), dirs(None, &["/srv/b"]))])
    );
    // Layout and sidebar belong to no host.
    assert_eq!(workspace.layout, 4);
    assert!(workspace.sidebar_collapsed);
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(!text.contains(&a.id), "{text}");
    assert_eq!(list_hosts_impl(&path).unwrap().len(), 1);
    let _ = std::fs::remove_file(&path);
}

/// UX spec §9.2: the error messages name the full cause chain and the path;
/// a broken file shows line, column and which file it is.
#[test]
fn settings_commands_name_the_file_and_the_toml_position_of_a_broken_file() {
    let path = unique_temp_settings_path("broken");
    let broken = "version = 1\n\n[ui]\ntheme = \n";
    std::fs::write(&path, broken).unwrap();
    let shown = path.display().to_string();
    let errors = [
        (
            "ui_settings read",
            ui_settings_impl(&path, None).unwrap_err(),
        ),
        (
            "ui_settings patch",
            ui_settings_impl(&path, Some(theme_patch("slate"))).unwrap_err(),
        ),
        ("list_hosts", list_hosts_impl(&path).unwrap_err()),
        (
            "add_host",
            add_host_impl(&path, new_host_dto("192.0.2.68")).unwrap_err(),
        ),
        (
            "update_host",
            update_host_impl(&path, "any", &missing_target(), new_host_dto("192.0.2.68"))
                .unwrap_err(),
        ),
        (
            "remove_host",
            remove_host_impl(&path, "any", &missing_target()).unwrap_err(),
        ),
    ];
    for (command, error) in errors {
        assert!(error.contains(&shown), "{command}: {error}");
        assert!(error.contains("line 4, column"), "{command}: {error}");
    }
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        broken,
        "eine kaputte Datei wird nie ueberschrieben"
    );
    let _ = std::fs::remove_file(&path);
}

/// The shape on the wire: `types.ts` mirrors exactly these keys (snake_case,
/// `last` as `null` when it is missing).
#[test]
fn ui_settings_dto_serializes_with_the_snake_case_keys_the_frontend_mirrors() {
    let dto = UiSettingsDto {
        theme: "slate".into(),
        terminal_font_size: 16,
        copy_on_select: true,
        ctrl_cv_clipboard: false,
        right_click: "paste".into(),
        restore_workspace: false,
        sidebar_width: 300,
        screen_reader_mode: true,
        sidebar_rail: false,
        notify_waiting: true,
        workspace: WorkspaceDto {
            layout: 2,
            tiles_version: 2,
            sidebar_collapsed: true,
            expanded: vec!["h".into()],
            connected: vec!["h".into()],
            tiles: vec![tile(0, "h", "s")],
            dirs: BTreeMap::from([("h".to_string(), dirs(None, &["/a"]))]),
        },
        workspace_targets: BTreeMap::from([("h".into(), missing_target())]),
        settings_path: "C:/x/settings.toml".into(),
    };
    assert_eq!(
        serde_json::to_value(&dto).unwrap(),
        serde_json::json!({
            "theme": "slate",
            "terminal_font_size": 16,
            "copy_on_select": true,
            "ctrl_cv_clipboard": false,
            "right_click": "paste",
            "restore_workspace": false,
            "sidebar_width": 300,
            "screen_reader_mode": true,
            "sidebar_rail": false,
            "notify_waiting": true,
            "workspace": {
                "layout": 2,
                "tiles_version": 2,
                "sidebar_collapsed": true,
                "expanded": ["h"],
                "connected": ["h"],
                "tiles": [{ "slot": 0, "host_id": "h", "session": "s" }],
                "dirs": { "h": { "last": null, "recent": ["/a"] } }
            },
            "workspace_targets": {"h": {"hostname": "missing.example.test", "user": "u", "port": 22}},
            "settings_path": "C:/x/settings.toml"
        })
    );
}

/// Two shapes that `state/ui-settings.ts` sends are accepted as they are:
/// reading with `{ patch: null }`, a theme change with `{ patch: { theme } }`.
#[test]
fn ui_settings_patch_accepts_what_the_current_frontend_sends() {
    let read: Option<UiSettingsPatchDto> = serde_json::from_value(serde_json::json!(null)).unwrap();
    assert_eq!(read, None);

    let write: Option<UiSettingsPatchDto> =
        serde_json::from_value(serde_json::json!({ "theme": "slate" })).unwrap();
    assert_eq!(write, Some(theme_patch("slate")));

    // All fields are optional; unknown ones (from another frontend build)
    // are skipped.
    let empty: UiSettingsPatchDto = serde_json::from_value(serde_json::json!({})).unwrap();
    assert_eq!(empty, UiSettingsPatchDto::default());
    let extra: UiSettingsPatchDto =
        serde_json::from_value(serde_json::json!({ "theme": "slate", "future": 1 })).unwrap();
    assert_eq!(extra, theme_patch("slate"));

    // A value that does not fit the number type is clamped to the default
    // later, like any other invalid value, instead of refusing the call.
    let path = unique_temp_settings_path("ui_settings_wide_numbers");
    let wide: UiSettingsPatchDto = serde_json::from_value(serde_json::json!({
        "terminal_font_size": 300,
        "sidebar_width": -4,
    }))
    .unwrap();
    let dto = ui_settings_impl(&path, Some(wide)).unwrap();
    assert_eq!(dto.terminal_font_size, 13);
    assert_eq!(dto.sidebar_width, 240);
    let _ = std::fs::remove_file(&path);
}

/// An incomplete workspace in the patch is refused instead of silently
/// setting the rest to the default: `workspace` replaces as a whole.
#[test]
fn ui_settings_patch_rejects_an_incomplete_workspace() {
    let error = serde_json::from_value::<UiSettingsPatchDto>(serde_json::json!({
        "workspace": { "layout": 2 }
    }))
    .unwrap_err()
    .to_string();
    assert!(error.contains("missing field"), "{error}");

    // `tiles_version` is required too: if it were silently missing, a state
    // of the tile list would count as the old placement model (grid spec
    // 2026-10-19 §4.6).
    let error = serde_json::from_value::<UiSettingsPatchDto>(serde_json::json!({
        "workspace": {
            "layout": 2,
            "sidebar_collapsed": false,
            "expanded": [],
            "connected": [],
            "tiles": [],
            "dirs": {}
        }
    }))
    .unwrap_err()
    .to_string();
    assert!(error.contains("missing field `tiles_version`"), "{error}");
}

// --- MVP spec §4.8: add_host_impl/list_hosts_impl and auth_kind ---

#[test]
fn add_host_impl_stores_the_chosen_auth_kind_and_returns_it_immediately() {
    let path = unique_temp_settings_path("add_password_auth_kind");
    let mut dto = new_host_dto("192.0.2.55");
    dto.auth_kind = Some(AuthKind::Password);
    let entry = add_host_impl(&path, dto).unwrap();
    // Right in the return value, WITHOUT a detour through list_hosts:
    // `finishAndPersist` in `first-run.ts` uses it directly.
    assert_eq!(entry.auth_kind, Some(AuthKind::Password));

    let hosts = list_hosts_impl(&path).unwrap();
    assert_eq!(hosts[0].auth_kind, Some(AuthKind::Password));
    let _ = std::fs::remove_file(&path);
}

/// A DTO WITHOUT `auth_kind` (an older frontend build) must still NEVER
/// create a host with `auth_kind: None`: `add_host_impl` then derives it from
/// `key_path`, the same rule as `HostEntry::effective_auth_kind()`.
#[test]
fn add_host_impl_derives_auth_kind_from_key_path_when_the_dto_omits_it() {
    let path = unique_temp_settings_path("add_missing_auth_kind");
    let mut dto = new_host_dto("192.0.2.56");
    dto.key_path = Some("C:/Users/x/.ssh/id_ed25519".into());
    assert_eq!(
        dto.auth_kind, None,
        "Vorbedingung: das DTO nennt keine Anmeldeart"
    );
    let entry = add_host_impl(&path, dto).unwrap();
    assert_eq!(entry.auth_kind, Some(AuthKind::Key));
    let _ = std::fs::remove_file(&path);
}

/// Proves MVP spec §4.8 right at the command boundary (not only through
/// `HostEntry::effective_auth_kind()`, see the test module of `settings.rs`):
/// a REAL, existing `settings.toml` without `auth_kind` stays readable, AND
/// `list_hosts_impl` never gives `None` for it. `HostEntry.auth_kind` in
/// `types.ts` is not optional; the frontend must never see `null` at this
/// boundary.
#[test]
fn list_hosts_impl_never_returns_a_missing_auth_kind_even_for_an_old_settings_file() {
    let path = unique_temp_settings_path("list_old_format");
    std::fs::write(
        &path,
        "version = 1\n\n\
         [[hosts]]\n\
         id = \"h1\"\n\
         label = \"vm\"\n\
         hostname = \"192.0.2.20\"\n\
         user = \"u\"\n\
         key_path = \"C:/Users/x/.ssh/id_ed25519\"\n\n\
         [[hosts]]\n\
         id = \"h2\"\n\
         label = \"pw\"\n\
         hostname = \"192.0.2.21\"\n\
         user = \"u\"\n",
    )
    .unwrap();

    let hosts = list_hosts_impl(&path).unwrap();
    assert_eq!(hosts.len(), 2);
    assert_eq!(hosts[0].auth_kind, Some(AuthKind::Key));
    assert_eq!(hosts[1].auth_kind, Some(AuthKind::Agent));
    let _ = std::fs::remove_file(&path);
}

#[test]
fn update_host_impl_preserves_id_position_other_hosts_and_ui() {
    let path = unique_temp_settings_path("update");
    let a = add_host_impl(&path, new_host_dto("old.example.test")).unwrap();
    let b = add_host_impl(&path, new_host_dto("other.example.test")).unwrap();
    let mut current = settings::load_from(&path).unwrap();
    current.ui.theme = "slate".into();
    current.hosts[0].tmux_socket = "custom-socket".into();
    current.hosts[0].history_limit = 12345;
    settings::save_to(&path, &current).unwrap();
    let mut dto = new_host_dto("new.example.test");
    dto.label = "New label".into();
    dto.user = "other-user".into();
    dto.port = 2222;
    dto.key_path = Some("C:/keys/identity".into());
    dto.auth_kind = Some(AuthKind::Key);

    let updated = update_host_impl(&path, &a.id, &HostTargetDto::from(&a), dto).unwrap();
    assert_eq!(updated.id, a.id);
    assert_eq!(updated.label, "New label");
    assert_eq!(updated.hostname, "new.example.test");
    assert_eq!(updated.user, "other-user");
    assert_eq!(updated.port, 2222);
    assert_eq!(updated.key_path.as_deref(), Some("C:/keys/identity"));
    assert_eq!(updated.auth_kind, Some(AuthKind::Key));
    assert_eq!(updated.tmux_socket, "custom-socket");
    assert_eq!(updated.history_limit, 12345);
    let after = settings::load_from(&path).unwrap();
    assert_eq!(after.hosts, vec![updated, b]);
    assert_eq!(after.ui, current.ui);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn editing_a_target_discards_only_its_saved_tiles_and_directories() {
    let path = unique_temp_settings_path("edit_target_workspace");
    let a = add_host_impl(&path, new_host_dto("old.example.test")).unwrap();
    let b = add_host_impl(&path, new_host_dto("other.example.test")).unwrap();
    let before = busy_workspace(&a.id, &b.id);
    ui_settings_impl(
        &path,
        Some(UiSettingsPatchDto {
            workspace_targets: Some(ui_settings_impl(&path, None).unwrap().workspace_targets),
            workspace: Some(before.clone()),
            ..Default::default()
        }),
    )
    .unwrap();
    let mut rename = new_host_dto("old.example.test");
    rename.label = "another label".into();
    update_host_impl(&path, &a.id, &HostTargetDto::from(&a), rename).unwrap();
    assert_eq!(ui_settings_impl(&path, None).unwrap().workspace, before);
    update_host_impl(
        &path,
        &a.id,
        &HostTargetDto::from(&a),
        new_host_dto("new.example.test"),
    )
    .unwrap();
    let after = ui_settings_impl(&path, None).unwrap().workspace;
    assert_eq!(after.tiles, [tile(1, &b.id, "two")]);
    assert!(!after.dirs.contains_key(&a.id));
    assert_eq!(after.dirs.get(&b.id), before.dirs.get(&b.id));
    assert_eq!(after.connected, before.connected);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn stale_targets_cannot_restore_an_old_workspace_edit_a_host_or_remove_its_key() {
    let path = unique_temp_settings_path("stale_target");
    let keys = unique_temp_known_hosts("stale_target");
    let a = add_host_impl(&path, new_host_dto("old.example.test")).unwrap();
    let b = add_host_impl(&path, new_host_dto("other.example.test")).unwrap();
    let old = HostTargetDto::from(&a);
    let stale = UiSettingsPatchDto {
        workspace: Some(busy_workspace(&a.id, &b.id)),
        workspace_targets: Some(ui_settings_impl(&path, None).unwrap().workspace_targets),
        ..Default::default()
    };
    ui_settings_impl(&path, Some(stale.clone())).unwrap();

    // A second window changes the account while this window is still open.
    let mut entry = new_host_dto(&a.hostname);
    entry.user = "new-user".into();
    let updated = update_host_impl(&path, &a.id, &old, entry).unwrap();
    let fresh = ui_settings_impl(&path, None).unwrap();
    assert_eq!(
        fresh.workspace_targets[&a.id],
        HostTargetDto::from(&updated)
    );
    let before = std::fs::read(&path).unwrap();
    for targets in [stale.workspace_targets.clone(), Some(BTreeMap::new()), None] {
        let patch = UiSettingsPatchDto {
            workspace_targets: targets,
            ..stale.clone()
        };
        assert_eq!(
            ui_settings_impl(&path, Some(patch)).unwrap_err(),
            WORKSPACE_TARGETS_CHANGED
        );
    }
    let error = update_host_impl(&path, &a.id, &old, new_host_dto(&a.hostname)).unwrap_err();
    assert!(error.contains("Restart aidevbridge"), "{error}");
    let keep = "old.example.test ssh-ed25519 AAAAold\n";
    std::fs::write(&keys, keep).unwrap();
    let error = remove_host_forgetting_key(&path, &a.id, &old, Some(&keys)).unwrap_err();
    assert!(error.contains("Restart aidevbridge"), "{error}");
    assert_eq!(std::fs::read_to_string(&keys).unwrap(), keep);
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(
        ui_settings_impl(&path, Some(theme_patch("slate")))
            .unwrap()
            .workspace,
        fresh.workspace
    );
    assert!(!std::fs::read_to_string(&path)
        .unwrap()
        .contains("workspace_targets"));
    std::fs::remove_file(keys).unwrap();
    std::fs::remove_file(path).unwrap();
}

#[test]
fn a_workspace_retry_rechecks_the_target_after_a_concurrent_change() {
    let path = unique_temp_settings_path("workspace_retry_target");
    let a = add_host_impl(&path, new_host_dto("first.example.test")).unwrap();
    let b = add_host_impl(&path, new_host_dto("second.example.test")).unwrap();
    let patch = UiSettingsPatchDto {
        workspace: Some(busy_workspace(&a.id, &b.id)),
        workspace_targets: Some(ui_settings_impl(&path, None).unwrap().workspace_targets),
        ..Default::default()
    };
    let other_path = path.clone();
    let mut pending = true;
    let hook = settings::write_hook::set(move |stage| {
        if stage == settings::WriteStage::BeforeRename && pending {
            pending = false;
            let mut other = settings::load_from(&other_path).unwrap();
            other.hosts[0].port = 2222;
            settings::save_to(&other_path, &other).unwrap();
        }
        Ok(())
    });
    let result = ui_settings_impl(&path, Some(patch));
    drop(hook);
    assert_eq!(result.unwrap_err(), WORKSPACE_TARGETS_CHANGED);
    let after = ui_settings_impl(&path, None).unwrap();
    assert_eq!(after.workspace_targets[&a.id].port, 2222);
    assert!(after.workspace.tiles.is_empty());
    assert!(after.workspace.dirs.is_empty());
    std::fs::remove_file(path).unwrap();
}

#[test]
fn update_host_impl_rejects_unknown_id_without_writing() {
    let path = unique_temp_settings_path("update_unknown");
    add_host_impl(&path, new_host_dto("old.example.test")).unwrap();
    let before = std::fs::read(&path).unwrap();
    let error = update_host_impl(
        &path,
        "missing",
        &missing_target(),
        new_host_dto("new.example.test"),
    )
    .unwrap_err();
    assert!(error.contains("not found"), "{error}");
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(settings::temp_files_beside(&path), Vec::<PathBuf>::new());
    std::fs::remove_file(path).unwrap();
}

#[test]
fn update_host_impl_failed_temp_write_preserves_the_complete_settings_file() {
    let path = unique_temp_settings_path("update_write_failure");
    let original = add_host_impl(&path, new_host_dto("old.example.test")).unwrap();
    let before = std::fs::read(&path).unwrap();
    let hook = settings::write_hook::set(|stage| match stage {
        settings::WriteStage::BeforeTempWrite => {
            Err(std::io::Error::other("injected write failure"))
        }
        settings::WriteStage::BeforeRename => Ok(()),
    });
    let result = update_host_impl(
        &path,
        &original.id,
        &HostTargetDto::from(&original),
        new_host_dto("new.example.test"),
    );
    drop(hook);
    let error = result.unwrap_err();
    assert!(error.contains("could not write"), "{error}");
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(settings::temp_files_beside(&path), Vec::<PathBuf>::new());
    assert_eq!(list_hosts_impl(&path).unwrap(), vec![original]);
    std::fs::remove_file(path).unwrap();
}

/// What a second instance of the app would do to save: read the file, append
/// a host of its own, replace the file. Returns the bytes written.
fn other_instance_adds_host(path: &Path, id: &str) -> Vec<u8> {
    let mut current = settings::load_from(path).unwrap();
    current.hosts.push(HostEntry {
        id: id.to_string(),
        label: id.to_string(),
        hostname: format!("{id}.example.test"),
        user: "u".into(),
        port: 22,
        tmux_socket: settings::default_socket(),
        history_limit: settings::default_history(),
        key_path: None,
        auth_kind: Some(AuthKind::Agent),
        show_default_socket: true,
    });
    settings::save_to(path, &current).unwrap();
    std::fs::read(path).unwrap()
}

fn saved_host_ids(path: &Path) -> Vec<String> {
    list_hosts_impl(path)
        .unwrap()
        .into_iter()
        .map(|host| host.id)
        .collect()
}

/// Lets a second instance save in between exactly once: at the next write,
/// after the temporary file is complete and before it replaces the file.
fn another_instance_adds_host_once(path: &Path, id: &str) -> settings::write_hook::Guard {
    let path = path.to_path_buf();
    let mut pending = Some(id.to_string());
    settings::write_hook::set(move |stage| {
        if stage == settings::WriteStage::BeforeRename {
            if let Some(id) = pending.take() {
                other_instance_adds_host(&path, &id);
            }
        }
        Ok(())
    })
}

/// A second instance saves a host while `add_host_impl` is between reading
/// and replacing: both hosts stay.
#[test]
fn add_host_impl_keeps_a_host_another_instance_saved_meanwhile() {
    let path = unique_temp_settings_path("add_concurrent");
    let first = add_host_impl(&path, new_host_dto("first.example.test")).unwrap();
    let hook = another_instance_adds_host_once(&path, "host_other");
    let added = add_host_impl(&path, new_host_dto("mine.example.test"));
    drop(hook);

    let added = added.unwrap();
    assert_eq!(
        saved_host_ids(&path),
        [first.id, "host_other".to_string(), added.id],
        "der Host der anderen Instanz darf nicht verloren gehen"
    );
    assert_eq!(settings::temp_files_beside(&path), Vec::<PathBuf>::new());
    std::fs::remove_file(path).unwrap();
}

/// The same for `update_host_impl`, `ui_settings_impl` and
/// `remove_host_impl`: each command applies only its own change to the
/// newest state.
#[test]
fn every_settings_command_keeps_a_host_another_instance_saved_meanwhile() {
    let path = unique_temp_settings_path("commands_concurrent");
    let first = add_host_impl(&path, new_host_dto("first.example.test")).unwrap();

    let hook = another_instance_adds_host_once(&path, "host_during_update");
    let updated = update_host_impl(
        &path,
        &first.id,
        &HostTargetDto::from(&first),
        new_host_dto("edited.example.test"),
    );
    drop(hook);
    let updated = updated.unwrap();
    assert_eq!(updated.hostname, "edited.example.test");

    let hook = another_instance_adds_host_once(&path, "host_during_ui");
    let dto = ui_settings_impl(&path, Some(theme_patch("slate")));
    drop(hook);
    assert_eq!(dto.unwrap().theme, "slate");

    let hook = another_instance_adds_host_once(&path, "host_during_remove");
    let removed = remove_host_impl(&path, &first.id, &HostTargetDto::from(&updated));
    drop(hook);
    removed.unwrap();

    assert_eq!(
        saved_host_ids(&path),
        ["host_during_update", "host_during_ui", "host_during_remove"]
    );
    assert_eq!(ui_settings_impl(&path, None).unwrap().theme, "slate");
    assert_eq!(settings::temp_files_beside(&path), Vec::<PathBuf>::new());
    std::fs::remove_file(path).unwrap();
}

/// If the other instance writes in between on every attempt, the command
/// fails after three attempts with a message. The file then holds the other
/// instance's state, and no temporary file is left.
#[test]
fn add_host_impl_gives_up_after_three_attempts_when_another_instance_keeps_writing() {
    let path = unique_temp_settings_path("add_contended");
    add_host_impl(&path, new_host_dto("first.example.test")).unwrap();
    let other_path = path.clone();
    let last_written = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let attempts = std::rc::Rc::new(std::cell::Cell::new(0));
    let (hook_written, hook_attempts) = (last_written.clone(), attempts.clone());
    let hook = settings::write_hook::set(move |stage| {
        if stage == settings::WriteStage::BeforeRename {
            hook_attempts.set(hook_attempts.get() + 1);
            let id = format!("host_other_{}", hook_attempts.get());
            *hook_written.borrow_mut() = other_instance_adds_host(&other_path, &id);
        }
        Ok(())
    });
    let result = add_host_impl(&path, new_host_dto("mine.example.test"));
    drop(hook);

    let error = result.unwrap_err();
    assert!(
        error.contains(&path.display().to_string())
            && error.ends_with(
                "settings.toml was changed by another aidevbridge window at the same time; \
                 try again."
            ),
        "{error}"
    );
    assert_eq!(attempts.get(), 3);
    assert_eq!(std::fs::read(&path).unwrap(), *last_written.borrow());
    assert_eq!(saved_host_ids(&path).len(), 4);
    assert_eq!(settings::temp_files_beside(&path), Vec::<PathBuf>::new());
    std::fs::remove_file(path).unwrap();
}

#[test]
fn add_host_impl_refuses_an_impossible_host_name_without_writing() {
    let path = unique_temp_settings_path("add_refused_name");
    add_host_impl(&path, new_host_dto("192.0.2.57")).unwrap();
    let before = std::fs::read(&path).unwrap();
    for hostname in ["*", "a b"] {
        assert_eq!(
            add_host_impl(&path, new_host_dto(hostname)).unwrap_err(),
            HOSTNAME_REFUSED
        );
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(settings::temp_files_beside(&path), Vec::<PathBuf>::new());
    }
    std::fs::remove_file(path).unwrap();
}

/// An impossible host name is refused even when it is already stored and
/// comes back unchanged: the host could never connect with it. A valid name
/// repairs the same entry.
#[test]
fn update_host_impl_refuses_an_impossible_host_name_even_when_it_is_unchanged() {
    let path = unique_temp_settings_path("update_refused_name");
    let valid = add_host_impl(&path, new_host_dto("old.example.test")).unwrap();
    let stored = add_host_impl(&path, new_host_dto("other.example.test")).unwrap();
    let mut current = settings::load_from(&path).unwrap();
    current.hosts[1].hostname = "a b".into();
    settings::save_to(&path, &current).unwrap();
    let before = std::fs::read(&path).unwrap();

    let changed = update_host_impl(
        &path,
        &valid.id,
        &HostTargetDto::from(&valid),
        new_host_dto("user@host"),
    );
    assert_eq!(changed.unwrap_err(), HOSTNAME_REFUSED);
    let mut unchanged = new_host_dto("a b");
    unchanged.label = "Renamed".into();
    let unchanged = update_host_impl(
        &path,
        &stored.id,
        &HostTargetDto::from(&current.hosts[1]),
        unchanged,
    );
    assert_eq!(unchanged.unwrap_err(), HOSTNAME_REFUSED);
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(settings::temp_files_beside(&path), Vec::<PathBuf>::new());

    let repaired = update_host_impl(
        &path,
        &stored.id,
        &HostTargetDto::from(&current.hosts[1]),
        new_host_dto("fixed.example.test"),
    );
    assert_eq!(repaired.unwrap().hostname, "fixed.example.test");
    std::fs::remove_file(path).unwrap();
}

#[cfg(windows)]
#[test]
fn host_update_and_remove_failed_replace_preserve_the_complete_settings_file() {
    use std::os::windows::fs::OpenOptionsExt;

    let path = unique_temp_settings_path("host_replace_failure");
    let original = add_host_impl(&path, new_host_dto("old.example.test")).unwrap();
    let before = std::fs::read(&path).unwrap();
    // FILE_SHARE_READ permits the load but denies replacement while held.
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&path)
        .unwrap();
    let update = update_host_impl(
        &path,
        &original.id,
        &HostTargetDto::from(&original),
        new_host_dto("new.example.test"),
    );
    assert!(update.unwrap_err().contains("could not replace"));
    assert_eq!(std::fs::read(&path).unwrap(), before);
    let remove = remove_host_impl(&path, &original.id, &HostTargetDto::from(&original));
    assert!(remove.unwrap_err().contains("could not replace"));
    assert_eq!(std::fs::read(&path).unwrap(), before);
    drop(lock);
    assert_eq!(settings::temp_files_beside(&path), Vec::<PathBuf>::new());
    std::fs::remove_file(path).unwrap();
}

#[test]
fn remove_host_impl_removes_exactly_the_matching_id_and_keeps_the_rest() {
    let path = unique_temp_settings_path("remove");
    let a = add_host_impl(&path, new_host_dto("192.0.2.53")).unwrap();
    let b = add_host_impl(&path, new_host_dto("192.0.2.54")).unwrap();

    remove_host_impl(&path, &a.id, &HostTargetDto::from(&a)).unwrap();

    let hosts = list_hosts_impl(&path).unwrap();
    assert_eq!(hosts.len(), 1);
    assert_eq!(hosts[0].id, b.id);
    let _ = std::fs::remove_file(&path);
}

#[test]
fn remove_host_impl_for_an_unknown_id_is_not_an_error() {
    let path = unique_temp_settings_path("remove_unknown");
    add_host_impl(&path, new_host_dto("192.0.2.55")).unwrap();
    assert!(remove_host_impl(&path, "does-not-exist", &missing_target()).is_ok());
    assert_eq!(list_hosts_impl(&path).unwrap().len(), 1);
    let _ = std::fs::remove_file(&path);
}

// --- Forgetting host keys (Android spec 2026-10-27, addendum of 2026-11-13)

fn unique_temp_known_hosts(tag: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    std::env::temp_dir().join(format!("aidevbridge_test_cmd_known_hosts_{tag}_{nanos}"))
}

// On the desktop the app shares `known_hosts` with OpenSSH: `remove_host_impl`
// never touches the file there (only "Remove old key" does, on request).
#[test]
#[cfg(not(target_os = "android"))]
fn remove_host_impl_never_touches_known_hosts_on_the_desktop() {
    assert_eq!(forget_host_key_path(), None);
}

/// "Remove old key" (design 2026-12-19 §5): removes the host's lines, marks
/// the host for its next question, and refuses where the way does not exist,
/// where the name cannot be a host, and for a host whose changed key was not
/// refused in this run.
#[test]
fn forget_host_key_removes_the_entries_and_marks_the_next_question() {
    let state = AppState::default();
    let kh = std::env::temp_dir().join(format!("ab_forget_host_key_{}", std::process::id()));
    let backup = known_hosts::backup_path(&kh);
    let keep = "192.0.2.82 ssh-ed25519 AAAAkeep\n";
    std::fs::write(
        &kh,
        format!("[192.0.2.82]:2222,Build.Example ssh-ed25519 AAAAold\n{keep}"),
    )
    .unwrap();
    let before = std::fs::read_to_string(&kh).unwrap();

    // No refused changed key for the host in this run: nothing is touched.
    let error = forget_host_key_impl(&state, &kh, "192.0.2.82", 2222, false).unwrap_err();
    assert!(
        error.contains("only after it refused a changed key"),
        "{error}"
    );
    assert_eq!(std::fs::read_to_string(&kh).unwrap(), before);
    assert!(!backup.exists());

    state.note_host_key_changed("192.0.2.82", 2222);
    assert_eq!(
        forget_host_key_impl(&state, &kh, "192.0.2.82", 2222, false),
        Ok(1)
    );
    assert_eq!(std::fs::read_to_string(&kh).unwrap(), keep);
    // The mark is used up: a second call refuses.
    assert!(forget_host_key_impl(&state, &kh, "192.0.2.82", 2222, false).is_err());
    assert!(state.host_key_was_removed("192.0.2.82", 2222));
    assert!(!state.host_key_was_removed("192.0.2.82", 22));
    // The other name on the line that went is marked too, in any case.
    assert!(state.host_key_was_removed("build.example", 22));
    // Nothing to remove: 0, no mark for the question, and the refusal's mark
    // stays for another try.
    state.note_host_key_changed("192.0.2.83", 22);
    assert_eq!(
        forget_host_key_impl(&state, &kh, "192.0.2.83", 22, false),
        Ok(0)
    );
    assert!(!state.host_key_was_removed("192.0.2.83", 22));
    assert_eq!(
        forget_host_key_impl(&state, &kh, "192.0.2.83", 22, false),
        Ok(0)
    );
    // A saved key takes the mark away.
    state.host_key_saved("192.0.2.82", 2222);
    assert!(!state.host_key_was_removed("192.0.2.82", 2222));

    for (host, port) in [
        ("*", 22),
        ("build,192.0.2.82", 22),
        ("", 22),
        ("192.0.2.82", 0),
    ] {
        assert!(
            forget_host_key_impl(&state, &kh, host, port, false).is_err(),
            "{host}:{port}"
        );
    }
    assert_eq!(std::fs::read_to_string(&kh).unwrap(), keep);
    let _ = std::fs::remove_file(&backup);
    let _ = std::fs::remove_file(&kh);
}

#[test]
fn removing_a_host_forgets_its_key_so_the_next_connection_asks_again() {
    let settings = unique_temp_settings_path("remove_forget");
    let kh = unique_temp_known_hosts("remove_forget");
    let a = add_host_impl(&settings, new_host_dto("192.0.2.80")).unwrap();
    add_host_impl(&settings, new_host_dto("192.0.2.81")).unwrap();
    std::fs::write(
        &kh,
        "192.0.2.80 ssh-ed25519 AAAAold\n192.0.2.81 ssh-ed25519 AAAAother\n",
    )
    .unwrap();

    remove_host_forgetting_key(&settings, &a.id, &HostTargetDto::from(&a), Some(&kh)).unwrap();

    let text = std::fs::read_to_string(&kh).unwrap();
    assert_eq!(text, "192.0.2.81 ssh-ed25519 AAAAother\n");
    assert_eq!(
        known_hosts::lookup(&text, "192.0.2.80", 22, "ssh-ed25519", "AAAAnew"),
        HostKeyDecision::Unknown
    );
    assert_eq!(list_hosts_impl(&settings).unwrap().len(), 1);
    let _ = std::fs::remove_file(&settings);
    let _ = std::fs::remove_file(&kh);
}

// A second stored host with the same name and port (another account, say)
// sees the same server and the same key. If the entry stayed, "remove the
// host ... add it again" would go in a circle.
#[test]
fn removing_a_host_forgets_the_key_also_when_another_saved_host_uses_it() {
    let settings = unique_temp_settings_path("remove_shared");
    let kh = unique_temp_known_hosts("remove_shared");
    let a = add_host_impl(&settings, new_host_dto("build.example")).unwrap();
    add_host_impl(
        &settings,
        NewHostEntryDto {
            user: "other".to_string(),
            ..new_host_dto("BUILD.example")
        },
    )
    .unwrap();
    std::fs::write(&kh, "build.example ssh-ed25519 AAAAshared\n").unwrap();

    remove_host_forgetting_key(&settings, &a.id, &HostTargetDto::from(&a), Some(&kh)).unwrap();

    assert_eq!(std::fs::read_to_string(&kh).unwrap(), "");
    assert_eq!(list_hosts_impl(&settings).unwrap().len(), 1);
    let _ = std::fs::remove_file(&settings);
    let _ = std::fs::remove_file(&kh);
}

// The same name under another port is another entry (`[host]:port`) and
// stays; an unknown host forgets nothing.
#[test]
fn removing_a_host_forgets_only_its_own_port() {
    let settings = unique_temp_settings_path("forget_port");
    let kh = unique_temp_known_hosts("forget_port");
    let a = add_host_impl(&settings, new_host_dto("192.0.2.82")).unwrap();
    add_host_impl(
        &settings,
        NewHostEntryDto {
            port: 2222,
            ..new_host_dto("192.0.2.82")
        },
    )
    .unwrap();
    std::fs::write(
        &kh,
        "192.0.2.82 ssh-ed25519 AAAA22\n[192.0.2.82]:2222 ssh-ed25519 AAAA2222\n",
    )
    .unwrap();

    remove_host_forgetting_key(&settings, "does-not-exist", &missing_target(), Some(&kh)).unwrap();
    assert_eq!(
        std::fs::read_to_string(&kh).unwrap(),
        "192.0.2.82 ssh-ed25519 AAAA22\n[192.0.2.82]:2222 ssh-ed25519 AAAA2222\n"
    );

    remove_host_forgetting_key(&settings, &a.id, &HostTargetDto::from(&a), Some(&kh)).unwrap();
    assert_eq!(
        std::fs::read_to_string(&kh).unwrap(),
        "[192.0.2.82]:2222 ssh-ed25519 AAAA2222\n"
    );
    let _ = std::fs::remove_file(&settings);
    let _ = std::fs::remove_file(&kh);
}

// If forgetting fails, the host stays stored, and the user can try again.
#[test]
fn a_failure_to_forget_the_key_keeps_the_host() {
    let settings = unique_temp_settings_path("remove_forget_fails");
    let a = add_host_impl(&settings, new_host_dto("192.0.2.83")).unwrap();
    // A folder in place of the file cannot be read as text.
    let kh = unique_temp_known_hosts("remove_forget_fails");
    std::fs::create_dir_all(&kh).unwrap();

    let error = remove_host_forgetting_key(&settings, &a.id, &HostTargetDto::from(&a), Some(&kh))
        .unwrap_err();

    assert!(
        error.contains("Couldn't forget the saved host key of 192.0.2.83"),
        "{error}"
    );
    assert_eq!(list_hosts_impl(&settings).unwrap().len(), 1);
    let _ = std::fs::remove_file(&settings);
    let _ = std::fs::remove_dir_all(&kh);
}

#[test]
fn a_changed_private_key_can_be_removed_before_a_host_is_saved() {
    let state = AppState::default();
    let file = unique_temp_settings_path("unsaved_android_key");
    let keep = "192.0.2.83 ssh-ed25519 AAAAother\n";
    std::fs::write(&file, format!("192.0.2.82 ssh-ed25519 AAAAold\n{keep}")).unwrap();
    let remove = || forget_host_key_impl(&state, &file, "192.0.2.82", 22, true);
    assert!(remove().is_err());
    state.note_host_key_changed("192.0.2.82", 22);
    assert_eq!(remove(), Ok(1));
    assert!(remove().is_err());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), keep);
    assert!(state.host_key_was_removed("192.0.2.82", 22));
    std::fs::remove_file(file).unwrap();
}

#[test]
fn the_changed_key_message_names_the_way_out_of_each_platform() {
    let desktop = changed_host_key_message("[192.0.2.84]:2222", false, false);
    assert!(
        desktop.contains("ssh-keygen -R \"[192.0.2.84]:2222\""),
        "{desktop}"
    );

    let isolated = changed_host_key_message("[192.0.2.84]:2222", false, true);
    assert!(isolated.contains("[192.0.2.84]:2222"), "{isolated}");
    assert!(isolated.contains("Remove old key"), "{isolated}");
    assert!(!isolated.contains("ssh-keygen"), "{isolated}");
    assert!(!isolated.contains("~/.ssh"), "{isolated}");

    let android = changed_host_key_message("[192.0.2.84]:2222", true, false);
    assert!(
        android.starts_with("The host key of [192.0.2.84]:2222 has changed."),
        "{android}"
    );
    assert!(
        android.contains("Remove old key when adding a host"),
        "{android}"
    );
    assert!(!android.contains("ssh-keygen"), "{android}");
    assert!(!android.contains("known_hosts"), "{android}");
}

/// Covers the same contract as the test
/// `load_from_a_newer_version_file_propagates_the_error_instead_of_defaulting`
/// in `settings.rs`, here end to end through the command wrappers: no host
/// management command may silently overwrite a `settings.toml` from a newer
/// version; all of them must pass the error on.
#[test]
fn a_settings_file_from_a_newer_version_blocks_all_host_management_operations() {
    let path = unique_temp_settings_path("newer_version");
    std::fs::write(&path, "version = 99\n").unwrap();

    // The user reads the cause from `settings::parse_settings` (UX spec §10)
    // after the path; the exact wording is tested in `settings.rs`.
    let error = list_hosts_impl(&path).unwrap_err();
    assert!(
        error.contains(&path.display().to_string())
            && error.contains(": Your settings were saved by a newer aidevbridge. ")
            && error.ends_with("the file was not changed."),
        "{error}"
    );
    assert!(add_host_impl(&path, new_host_dto("192.0.2.56")).is_err());
    assert!(update_host_impl(
        &path,
        "anything",
        &missing_target(),
        new_host_dto("192.0.2.56")
    )
    .is_err());
    assert!(remove_host_impl(&path, "anything", &missing_target()).is_err());

    // And the most important part: none of the failed calls touched the
    // file itself.
    let content = std::fs::read_to_string(&path).unwrap();
    assert_eq!(content, "version = 99\n");
    let _ = std::fs::remove_file(&path);
}

// --- create_session_with_retry (scripted transport, as in tmux::client) ---

struct ScriptedTransport {
    responses: StdMutex<VecDeque<ExecResult>>,
    calls: StdMutex<u32>,
    lines: StdMutex<Vec<String>>,
}

impl ScriptedTransport {
    fn new(responses: Vec<ExecResult>) -> Self {
        Self {
            responses: StdMutex::new(responses.into_iter().collect()),
            calls: StdMutex::new(0),
            lines: StdMutex::new(Vec::new()),
        }
    }
}

#[async_trait]
impl Transport for ScriptedTransport {
    async fn exec_with_deadline(
        &self,
        line: &str,
        _timeout: std::time::Duration,
    ) -> anyhow::Result<ExecResult> {
        *self.calls.lock().unwrap() += 1;
        self.lines.lock().unwrap().push(line.to_owned());
        Ok(self
            .responses
            .lock()
            .unwrap()
            .pop_front()
            .expect("kein Skript-Eintrag mehr"))
    }
    async fn dispose(&self) {}
}

fn created() -> ExecResult {
    ExecResult {
        utf8_valid: true,
        stdout: String::new(),
        stderr: String::new(),
        code: 0,
    }
}

fn created_session() -> ExecResult {
    ExecResult {
        utf8_valid: true,
        stdout: "C|50|1000|$0|@0|%0|10\n".into(),
        stderr: String::new(),
        code: 0,
    }
}

fn duplicate() -> ExecResult {
    ExecResult {
        utf8_valid: true,
        stdout: String::new(),
        stderr: "duplicate session: x".to_string(),
        code: 1,
    }
}

fn real_failure() -> ExecResult {
    ExecResult {
        utf8_valid: true,
        stdout: String::new(),
        stderr: "no server running on agentbridge".to_string(),
        code: 1,
    }
}

#[tokio::test]
async fn successful_kill_with_failed_verification_does_not_report_success() {
    let verification_failure = ExecResult {
        utf8_valid: true,
        code: 1,
        stderr: "error connecting to /tmp/tmux-1000/sock (Permission denied)\n".into(),
        ..created()
    };
    // The check reads the list once more (`asks_again_after_kill`); if the
    // second read fails too, it stays an error.
    let t = ScriptedTransport::new(vec![
        created(),
        verification_failure.clone(),
        verification_failure,
    ]);
    let error = kill_session_and_verify(
        &OwnTmuxClient::new(&OwnSocket::new("sock").unwrap()),
        &t,
        "dev",
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("Permission denied"));
    assert_eq!(*t.calls.lock().unwrap(), 3);
}

#[tokio::test]
async fn failed_kill_cannot_be_hidden_by_an_empty_followup_query() {
    let kill_failure = ExecResult {
        utf8_valid: true,
        code: 127,
        stderr: "sh: tmux: not found\n".into(),
        ..created()
    };
    let t = ScriptedTransport::new(vec![kill_failure, created()]);
    let error = kill_session_and_verify(
        &OwnTmuxClient::new(&OwnSocket::new("sock").unwrap()),
        &t,
        "dev",
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("tmux: not found"));
    assert_eq!(*t.calls.lock().unwrap(), 1);
}

#[tokio::test]
async fn kill_verification_rejects_a_still_present_session() {
    for kill_result in [
        created(),
        ExecResult {
            utf8_valid: true,
            code: 1,
            stderr: "can't find session: dev\n".into(),
            ..created()
        },
    ] {
        let listing = ExecResult {
            utf8_valid: true,
            stdout: "dev\ndev2\n".into(),
            ..created()
        };
        let t = ScriptedTransport::new(vec![kill_result, listing]);
        let error = kill_session_and_verify(
            &OwnTmuxClient::new(&OwnSocket::new("sock").unwrap()),
            &t,
            "dev",
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("still running"));
        assert_eq!(*t.calls.lock().unwrap(), 2);
    }
}

#[tokio::test]
async fn repeated_kill_succeeds_when_the_exact_target_is_verified_absent() {
    let already_missing = ExecResult {
        utf8_valid: true,
        code: 1,
        stderr: "can't find session: dev\n".into(),
        ..created()
    };
    let listing = ExecResult {
        utf8_valid: true,
        stdout: "dev2\n".into(),
        ..created()
    };
    let t = ScriptedTransport::new(vec![already_missing, listing]);
    kill_session_and_verify(
        &OwnTmuxClient::new(&OwnSocket::new("sock").unwrap()),
        &t,
        "dev",
    )
    .await
    .unwrap();
    assert_eq!(*t.calls.lock().unwrap(), 2);
}

#[tokio::test]
async fn killing_the_last_session_accepts_a_verified_absent_server() {
    let no_server = ExecResult {
        utf8_valid: true,
        code: 1,
        stderr: "no server running on /tmp/tmux-1000/sock\n".into(),
        ..created()
    };
    let t = ScriptedTransport::new(vec![created(), no_server]);
    kill_session_and_verify(
        &OwnTmuxClient::new(&OwnSocket::new("sock").unwrap()),
        &t,
        "dev",
    )
    .await
    .unwrap();
    assert_eq!(*t.calls.lock().unwrap(), 2);
}

/// The bound kill verifies through the numeric list. Ending the last
/// session takes the server with it; only an absence proven for exactly
/// the predicted socket path may confirm the kill.
async fn end_last_bound_session(prediction: &str) -> (anyhow::Result<()>, u32) {
    let version = ExecResult {
        utf8_valid: true,
        stdout: "tmux 3.4\n".into(),
        ..created()
    };
    let no_server = ExecResult {
        utf8_valid: true,
        code: 1,
        stderr: "no server running on /tmp/tmux-1000/sock\n".into(),
        ..created()
    };
    let prediction = ExecResult {
        utf8_valid: true,
        stdout: prediction.into(),
        ..created()
    };
    // Two rounds: an unproven absence gets a second list
    // (`asks_again_after_kill`); a proven one needs only the first.
    let t = ScriptedTransport::new(vec![
        created(),
        version,
        no_server.clone(),
        prediction.clone(),
        no_server,
        prediction,
    ]);
    let result = kill_session_bound_and_verify(
        &OwnTmuxClient::new(&OwnSocket::new("sock").unwrap()),
        &t,
        crate::tmux::inventory::ServerIdentity {
            pid: 50,
            start_time: 1000,
        },
        crate::tmux::inventory::SessionId(0),
        tokio::time::Instant::now() + std::time::Duration::from_secs(10),
    )
    .await;
    let calls = *t.calls.lock().unwrap();
    (result, calls)
}

#[tokio::test]
async fn ending_the_last_bound_session_accepts_a_server_proven_absent() {
    let (result, calls) = end_last_bound_session("S|/tmp/tmux-1000/sock\n").await;
    result.unwrap();
    assert_eq!(calls, 4, "kill, version, list and path prediction");
}

#[tokio::test]
async fn ending_the_last_bound_session_rejects_an_unproven_absence() {
    let (result, calls) = end_last_bound_session("S|/tmp/tmux-1000/other\n").await;
    let error = result.unwrap_err();
    assert!(
        error.to_string().contains("tmux binding query failed"),
        "{error:#}"
    );
    assert_eq!(
        calls, 6,
        "kill, version and two rounds of list and path prediction"
    );
}

/// If the server ends with the last session, the check's list can still
/// reach it while it shuts down. tmux then reports an error of its own (seen
/// under load: "server exited unexpectedly") instead of "no server running".
/// That proves nothing; the second list comes after it, and only that one
/// proves the end.
fn server_going_down() -> ExecResult {
    ExecResult {
        utf8_valid: true,
        code: 1,
        stderr: "server exited unexpectedly\n".into(),
        ..created()
    }
}

#[tokio::test]
async fn ending_the_last_bound_session_asks_again_while_the_server_goes_down() {
    let version = ExecResult {
        utf8_valid: true,
        stdout: "tmux 3.4\n".into(),
        ..created()
    };
    let no_server = ExecResult {
        utf8_valid: true,
        code: 1,
        stderr: "no server running on /tmp/tmux-1000/sock\n".into(),
        ..created()
    };
    let prediction = ExecResult {
        utf8_valid: true,
        stdout: "S|/tmp/tmux-1000/sock\n".into(),
        ..created()
    };
    let t = ScriptedTransport::new(vec![
        created(),
        version,
        server_going_down(),
        no_server,
        prediction,
    ]);
    end_bound_session(&t).await.unwrap();
    assert_eq!(
        *t.calls.lock().unwrap(),
        5,
        "kill, version, two lists and the path prediction"
    );
}

/// The check retries only once: if the second attempt fails too, the end
/// stays unproven.
#[tokio::test]
async fn ending_a_bound_session_asks_again_only_once() {
    let version = ExecResult {
        utf8_valid: true,
        stdout: "tmux 3.4\n".into(),
        ..created()
    };
    let t = ScriptedTransport::new(vec![
        created(),
        version,
        server_going_down(),
        server_going_down(),
    ]);
    assert!(end_bound_session(&t).await.is_err());
    assert_eq!(*t.calls.lock().unwrap(), 4, "kill, version and two lists");
}

/// The same without a binding: the name list asks a second time after the
/// kill if tmux reports an error instead of a list.
#[tokio::test]
async fn killing_by_name_asks_again_while_the_server_goes_down() {
    let listing = ExecResult {
        utf8_valid: true,
        stdout: "dev2\n".into(),
        ..created()
    };
    let t = ScriptedTransport::new(vec![created(), server_going_down(), listing]);
    kill_session_and_verify(
        &OwnTmuxClient::new(&OwnSocket::new("sock").unwrap()),
        &t,
        "dev",
    )
    .await
    .unwrap();
    assert_eq!(*t.calls.lock().unwrap(), 3);
}

/// After a successful bound kill, only a measured `tmux -V` allows the
/// check's list. Any other answer leaves the outcome open.
async fn end_bound_session_with_version(version: ExecResult) -> (anyhow::Result<()>, u32) {
    let t = ScriptedTransport::new(vec![created(), version]);
    let result = end_bound_session(&t).await;
    let calls = *t.calls.lock().unwrap();
    (result, calls)
}

async fn end_bound_session(transport: &dyn Transport) -> anyhow::Result<()> {
    kill_session_bound_and_verify(
        &OwnTmuxClient::new(&OwnSocket::new("sock").unwrap()),
        transport,
        crate::tmux::inventory::ServerIdentity {
            pid: 50,
            start_time: 1000,
        },
        crate::tmux::inventory::SessionId(0),
        tokio::time::Instant::now() + std::time::Duration::from_secs(10),
    )
    .await
}

/// Only the cause. The command boundary adds the request for a fresh list
/// exactly once, in front (`operation_error`) or after the cause
/// (`bound_kill_error`).
fn assert_unverified_bound_kill(error: &anyhow::Error) {
    assert_eq!(
        error.to_string(),
        "The end of the selected session could not be verified; it may already have ended.",
        "{error:#}"
    );
}

#[tokio::test]
async fn ending_a_bound_session_without_tmux_for_the_version_is_not_reported_done() {
    let (result, calls) = end_bound_session_with_version(ExecResult {
        utf8_valid: true,
        code: 127,
        stderr: "sh: tmux: not found".into(),
        ..created()
    })
    .await;
    assert_unverified_bound_kill(&result.unwrap_err());
    assert_eq!(calls, 2, "kill and version, no list");
}

#[tokio::test]
async fn ending_a_bound_session_on_an_unmeasured_tmux_is_not_reported_done() {
    let (result, calls) = end_bound_session_with_version(ExecResult {
        utf8_valid: true,
        stdout: "tmux 3.5\n".into(),
        ..created()
    })
    .await;
    assert_unverified_bound_kill(&result.unwrap_err());
    assert_eq!(calls, 2, "kill and version, no list");
}

/// If the version query itself fails, here at its deadline, the end stays
/// unproven too. The `ExecError` stays in the chain below the message:
/// `operation_error` classifies the error by it.
#[tokio::test]
async fn ending_a_bound_session_whose_version_query_fails_is_not_reported_done() {
    let t = TimedTransport {
        steps: StdMutex::new(
            vec![
                answered(created(), Duration::ZERO),
                failed(ExecReason::Timeout),
            ]
            .into(),
        ),
        calls: StdMutex::new(Vec::new()),
    };
    let error = end_bound_session(&t).await.unwrap_err();
    assert_unverified_bound_kill(&error);
    assert_eq!(
        error.downcast_ref::<ExecError>().map(|error| error.reason),
        Some(ExecReason::Timeout),
        "{error:#}"
    );
    assert_eq!(t.calls().len(), 2, "kill and version, no list");
}

#[tokio::test]
async fn retries_past_duplicate_names_and_succeeds() {
    let t = ScriptedTransport::new(vec![duplicate(), duplicate(), created_session()]);
    let client = OwnTmuxClient::new(&OwnSocket::new("irrelevant").unwrap());
    let mut rng = rand::rngs::StdRng::seed_from_u64(42);
    let name = create_session_with_retry(&client, &t, &mut rng, "/tmp", MAX_NAME_ATTEMPTS)
        .await
        .unwrap();
    assert!(name.starts_with("ab_"));
    assert_eq!(*t.calls.lock().unwrap(), 3, "zwei Kollisionen + ein Erfolg");
}

#[tokio::test]
async fn gives_up_after_max_attempts_consecutive_collisions() {
    let t = ScriptedTransport::new((0..MAX_NAME_ATTEMPTS).map(|_| duplicate()).collect());
    let client = OwnTmuxClient::new(&OwnSocket::new("irrelevant").unwrap());
    let mut rng = rand::rngs::StdRng::seed_from_u64(42);
    let err = create_session_with_retry(&client, &t, &mut rng, "/tmp", MAX_NAME_ATTEMPTS)
        .await
        .expect_err("nach MAX_NAME_ATTEMPTS Kollisionen in Folge muss aufgegeben werden");
    assert!(err.to_string().contains("attempts"));
    assert_eq!(
        *t.calls.lock().unwrap(),
        MAX_NAME_ATTEMPTS,
        "genau MAX_NAME_ATTEMPTS Versuche, kein Off-by-One"
    );
}

#[tokio::test]
async fn does_not_retry_on_a_real_error() {
    // A real failure (no "duplicate session" in stderr) is NOT a name
    // collision: the loop must not roll a new name, it must stop at once
    // with the real error.
    let t = ScriptedTransport::new(vec![real_failure()]);
    let client = OwnTmuxClient::new(&OwnSocket::new("irrelevant").unwrap());
    let mut rng = rand::rngs::StdRng::seed_from_u64(42);
    let err = create_session_with_retry(&client, &t, &mut rng, "/tmp", MAX_NAME_ATTEMPTS)
        .await
        .expect_err("ein echter Fehler darf nicht als Kollision durchgehen");
    assert!(err.to_string().contains("no server running"));
    assert_eq!(
        *t.calls.lock().unwrap(),
        1,
        "ein echter Fehler darf keinen weiteren Versuch ausloesen"
    );
}

// --- is_acceptable_remote_path: host data that goes into a remote command
// line (cwd, path, session name) is checked AT THE COMMAND BOUNDARY, not
// only by an `assert!` in `remote::build`: a panic there would leave the
// Tauri `invoke` hanging (the WebView would never get an answer) instead of
// resolving to an `Err(...)`. ---

/// The rule itself (and its full test) is in
/// `settings::is_absolute_remote_path`; these are the edge cases at the
/// command boundary, where `is_acceptable_remote_path` calls it.
#[test]
fn remote_paths_must_be_absolute_and_free_of_control_chars() {
    assert!(is_acceptable_remote_path("/"));
    assert!(is_acceptable_remote_path("/home/u/work"));
    assert!(!is_acceptable_remote_path(""));
    assert!(!is_acceptable_remote_path("relative"));
    assert!(!is_acceptable_remote_path("~/work"));
    assert!(!is_acceptable_remote_path("C:\\work"));
    assert!(!is_acceptable_remote_path("/tmp/a\0b"));
    assert!(!is_acceptable_remote_path("/tmp/a\nb"));
    assert!(!is_acceptable_remote_path("/tmp/a\x1bb"));
}

/// The actual proof: a relative `cwd` already gives an `Err(..)` at the
/// command boundary, WITH a text that explains it. Runs WITHOUT a VM: the
/// check comes before the first access to `state.hosts`, so a `host_id` that
/// is not connected is enough.
#[tokio::test]
async fn create_session_rejects_a_relative_cwd_with_an_error_not_a_panic() {
    let state = Arc::new(AppState::default());
    let r = create_session_impl(&state, "no-such-host".into(), "relative".into(), None).await;
    assert!(
        matches!(r, Err(ref e) if e.message.contains("absolute")),
        "erwartet: Err mit 'absolute' in der Meldung, bekommen: {r:?}"
    );
}

/// A start folder that ends in `;` fails with a message that names the
/// reason, also before the host lookup and so before `prepare_server`: tmux
/// would otherwise start silently in another folder
/// (docs/messungen/messung-2026-11-16-tmux-cwd-semikolon.md). A `;` inside
/// the path passes the check and fails only at the missing host.
#[tokio::test]
async fn create_session_rejects_a_start_folder_that_ends_in_a_semicolon() {
    let state = Arc::new(AppState::default());
    for cwd in ["/srv/job;", "/srv/two;;", "/srv/back\\;"] {
        let r = create_session_impl(&state, "no-such-host".into(), cwd.into(), None).await;
        assert!(
            matches!(r, Err(ref e) if e.message == crate::tmux::START_DIRECTORY_SEPARATOR_RULE),
            "{cwd:?}: {r:?}"
        );
    }
    let r = create_session_impl(&state, "no-such-host".into(), "/srv/a;b".into(), None).await;
    assert!(
        matches!(r, Err(ref e) if !e.message.contains("semicolon")),
        "ein Semikolon mitten im Namen ist erlaubt: {r:?}"
    );
}

/// Pins the deliberate exception in `list_directories_impl`: the EMPTY path
/// is how the frontend asks for the home directory (`request("")` in
/// `directory-tree.ts`), so it must pass the check. It comes out here as
/// "host not connected" (failed only AFTER the check), while a relative path
/// is still refused with "absolute" in the text, BEFORE any host lookup.
/// Without this test, deleting one line would silently remove the
/// exception.
#[tokio::test]
async fn list_directories_lets_the_empty_home_path_past_the_boundary_check() {
    let state = Arc::new(AppState::default());

    let r = list_directories_impl(&state, "no-such-host".into(), String::new(), false).await;
    assert_eq!(
        r.unwrap_err(),
        "host not connected",
        "der leere Pfad (Heimatverzeichnis) darf nicht an der Pfadpruefung scheitern"
    );

    let r = list_directories_impl(&state, "no-such-host".into(), "relative".into(), false).await;
    assert!(
        r.unwrap_err().contains("absolute"),
        "ein relativer Pfad muss weiterhin VOR dem Host-Lookup abgelehnt werden"
    );
}

// --- create_directory (session dialog spec 2026-12-06 §2) ---

/// Parent folder and name are checked BEFORE the host lookup: with an unknown
/// host a valid request comes out as "host not connected", an invalid one
/// with its rule. The empty parent folder, which `list_directories` reads as
/// the home directory, is not accepted here.
#[tokio::test]
async fn create_directory_checks_parent_and_name_before_the_host_lookup() {
    let state = Arc::new(AppState::default());
    let create = |parent: &str, name: &str| {
        create_directory_impl(&state, "no-such-host".into(), parent.into(), name.into())
    };

    assert_eq!(
        create("/srv", "neu").await.unwrap_err(),
        "host not connected"
    );
    // Trimmed before the check: spaces at the edges are not an error.
    assert_eq!(
        create("/srv", "  neu  ").await.unwrap_err(),
        "host not connected"
    );

    for parent in ["", "relative", "~/x", "/srv\nx"] {
        let error = create(parent, "neu").await.unwrap_err();
        assert!(error.contains("absolute"), "{parent:?}: {error}");
    }
    for (name, part) in [
        ("", "empty"),
        ("   ", "empty"),
        ("a/b", "slash"),
        (".", "'.' or '..'"),
        ("..", "'.' or '..'"),
        ("a\tb", "control"),
        ("x;", "semicolon"),
    ] {
        let error = create("/srv", name).await.unwrap_err();
        assert!(error.contains(part), "{name:?}: {error}");
    }
    let error = create("/srv", &"x".repeat(256)).await.unwrap_err();
    assert!(error.contains("255"), "{error}");
}

/// Answers exactly once, and only to `exec_mutation`.
struct MkdirTransport {
    answer: StdMutex<Option<Result<ExecResult, ExecError>>>,
    mutations: StdMutex<Vec<Vec<String>>>,
}

impl MkdirTransport {
    fn answering(stdout: &str) -> Self {
        Self::with(Ok(ExecResult {
            stdout: stdout.into(),
            ..created()
        }))
    }

    fn failing(reason: ExecReason, submission: Submission) -> Self {
        Self::with(Err(ExecError {
            phase: ExecPhase::Read,
            reason,
            submission,
        }))
    }

    fn with(answer: Result<ExecResult, ExecError>) -> Self {
        Self {
            answer: StdMutex::new(Some(answer)),
            mutations: StdMutex::new(Vec::new()),
        }
    }

    fn mutations(&self) -> Vec<Vec<String>> {
        self.mutations.lock().unwrap().clone()
    }
}

#[async_trait]
impl Transport for MkdirTransport {
    async fn exec_with_deadline(
        &self,
        _line: &str,
        _timeout: std::time::Duration,
    ) -> anyhow::Result<ExecResult> {
        panic!("das Anlegen veraendert den Host und geht ueber exec_mutation")
    }

    async fn exec_mutation(&self, line: &str) -> anyhow::Result<ExecResult> {
        self.mutations
            .lock()
            .unwrap()
            .push(crate::remote::command::decoded_argv(line));
        self.answer
            .lock()
            .unwrap()
            .take()
            .expect("das Anlegen fragt nie ein zweites Mal")
            .map_err(Into::into)
    }

    async fn dispose(&self) {}
}

#[tokio::test]
async fn create_directory_sends_parent_and_name_as_arguments_of_one_mutation() {
    let t = MkdirTransport::answering("OK\n");
    let path = create_directory_over(&t, "/home/u", "mit leer; $(id)")
        .await
        .unwrap();
    assert_eq!(path, "/home/u/mit leer; $(id)");
    assert_eq!(
        t.mutations(),
        vec![vec![
            "sh".to_string(),
            "-c".into(),
            crate::remote::dirs::create_script().into(),
            "sh".into(),
            "/home/u".into(),
            "mit leer; $(id)".into(),
        ]],
        "Elternordner und Name sind eigene Argumente, das Skript bleibt konstant"
    );
}

#[tokio::test]
async fn create_directory_composes_the_path_like_the_tree_also_under_the_root() {
    let t = MkdirTransport::answering("OK\n");
    assert_eq!(create_directory_over(&t, "/", "srv").await.unwrap(), "/srv");
}

#[tokio::test]
async fn create_directory_passes_each_answer_of_the_host_on_as_its_code() {
    for (stdout, code) in [
        ("ERR exists\n", "exists"),
        ("ERR denied\n", "denied"),
        ("ERR notfound\n", "notfound"),
        ("ERR notdir\n", "notdir"),
        ("ERR failed\n", "failed"),
        // Unreadable: text of the shell before the answer, or nothing at all.
        ("Welcome back\nOK\n", "outcome_unknown"),
        ("", "outcome_unknown"),
    ] {
        let t = MkdirTransport::answering(stdout);
        assert_eq!(
            create_directory_over(&t, "/srv", "neu").await.unwrap_err(),
            code,
            "{stdout:?}"
        );
        assert_eq!(t.mutations().len(), 1, "{stdout:?}: keine Wiederholung");
    }
}

/// If the call may have gone out, the outcome is open, not the transport
/// error's prose; if nothing went out, the prose stays, because then nothing
/// was created for sure.
#[tokio::test]
async fn create_directory_reports_an_unconfirmed_send_as_outcome_unknown() {
    let t = MkdirTransport::failing(ExecReason::Timeout, Submission::PossiblySubmitted);
    assert_eq!(
        create_directory_over(&t, "/srv", "neu").await.unwrap_err(),
        "outcome_unknown"
    );
    assert_eq!(t.mutations().len(), 1, "keine Wiederholung");

    let t = MkdirTransport::failing(ExecReason::Unavailable, Submission::NotSubmitted);
    let error = create_directory_over(&t, "/srv", "neu").await.unwrap_err();
    assert!(
        error.starts_with("The SSH command failed"),
        "nicht gesendet behaelt die Prosa: {error}"
    );
}

// --- `open_terminal_impl` and `kill_session_impl` do NOT check the session
// name against the allowlist of `session_name_is_acceptable`: that one
// checks only names typed for `create_session`. Sessions made by hand in
// tmux may carry characters the allowlist refuses and must still open and
// end. Refusing control characters (NUL among them) keeps `remote::build`'s
// NUL assert from panicking; the empty name is refused too. The two tests
// below show for both functions what holds for `create_session_impl` and
// `list_directories_impl` above: the check comes BEFORE the host lookup and
// can be reached without a VM. ---

/// Test double for `OutputSink`: in both calls below `open_terminal_impl`
/// fails at the name check or at the host lookup, long before anything would
/// be sent; the method exists only because the trait requires it.
struct NullSink;
impl OutputSink for NullSink {
    fn send(&self, _host_id: &str, _session: &str, _bytes: Vec<u8>) -> bool {
        true
    }
}

#[tokio::test]
async fn open_terminal_checks_the_session_name_before_the_host_lookup() {
    let state = Arc::new(AppState::default());

    let r = open_terminal_impl(
        &state,
        NullSink,
        "no-such-host".into(),
        "a\0b".into(),
        80,
        24,
    )
    .await;
    assert_eq!(
        r.unwrap_err(),
        "invalid session name",
        "ein Steuerzeichen im Namen muss VOR dem Host-Lookup abgelehnt werden"
    );

    // "my.project", a name the allowlist refuses, passes the name check
    // here: the allowlist of `session_name_is_acceptable` is only for typed
    // names. Without a connection the call still fails, but only at the host
    // lookup, not at the name check.
    let r = open_terminal_impl(
        &state,
        NullSink,
        "no-such-host".into(),
        "my.project".into(),
        80,
        24,
    )
    .await;
    assert_eq!(
        r.unwrap_err(),
        "host not connected",
        "ein gueltiger Name (auch mit Punkt) darf nicht an der Namenspruefung scheitern"
    );
}

#[tokio::test]
async fn kill_session_checks_the_session_name_before_the_host_lookup() {
    let state = Arc::new(AppState::default());

    let r = kill_session_impl(
        &state,
        "no-such-host".into(),
        SocketKind::App,
        "a\x1bb".into(),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(
        r.unwrap_err(),
        "invalid session name",
        "ein Steuerzeichen im Namen muss VOR dem Host-Lookup abgelehnt werden"
    );

    // A non-ASCII name passes here, for the same reason as with
    // `open_terminal_impl` above (see `open_terminal_with_history`).
    let r = kill_session_impl(
        &state,
        "no-such-host".into(),
        SocketKind::App,
        "Projekt-Ä".into(),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(
        r.unwrap_err(),
        "host not connected",
        "ein gueltiger Name (auch nicht-ASCII) darf nicht an der Namenspruefung scheitern"
    );
}

// --- open_link (UX spec §6.5) ---

#[test]
fn validate_link_accepts_http_and_https_links() {
    for url in [
        "https://example.com/a?b=c",
        "http://x",
        "https://de.wikipedia.org/wiki/Ärger",
        "https://example.com/a?b=c&d=e#f",
        // RFC 3986 §3.1: the scheme is case-insensitive.
        "HTTPS://EXAMPLE.COM",
        "Http://x",
        // An internationalized domain, not encoded.
        "https://bücher.de/x",
        // User info, port and an IPv6 literal belong to the authority; the
        // host behind them is not empty.
        "https://user@example.com",
        "https://example.com:8080/x",
        "http://x:80",
        "https://[::1]:8080/",
    ] {
        assert_eq!(validate_link(url), Ok(()), "{url:?}");
    }
}

#[test]
fn validate_link_rejects_other_schemes() {
    for url in [
        "file:///c:/x",
        "javascript:alert(1)",
        "ftp://x",
        "mailto:a@example.com",
        "https:example.com",
        "http:",
        "",
        "example.com",
    ] {
        assert_eq!(validate_link(url), Err(LINK_SCHEME_NOT_ALLOWED), "{url:?}");
    }
}

#[test]
fn validate_link_rejects_a_link_without_host() {
    for url in [
        "https://",
        "http://",
        "https:///etc/passwd",
        "https://?q",
        "https://#f",
        // After removing `userinfo@` and `:port`, no host is left.
        "https://:80",
        "https://@",
        "https://user@",
        "https://@:80",
        "https://user:pw@:443/x",
    ] {
        assert_eq!(validate_link(url), Err(LINK_WITHOUT_HOST), "{url:?}");
    }
}

/// Invisible format and bidi characters (Trojan Source): the link would look
/// different in the terminal from what is opened.
#[test]
fn validate_link_rejects_invisible_format_characters() {
    let invisible = ('\u{200B}'..='\u{200F}')
        .chain('\u{202A}'..='\u{202E}')
        .chain('\u{2066}'..='\u{2069}')
        .chain(['\u{FEFF}']);
    for c in invisible {
        let url = format!("https://exa{c}mple.com/");
        assert_eq!(
            validate_link(&url),
            Err(LINK_HAS_INVISIBLE_FORMAT),
            "U+{:04X}",
            c as u32
        );
    }
    assert_eq!(
        validate_link("https://example.com/\u{202E}gpj.exe"),
        Err(LINK_HAS_INVISIBLE_FORMAT)
    );
}

#[test]
fn validate_link_rejects_whitespace_and_control_characters() {
    for url in [
        "https://exa mple.com",
        "https://x\n",
        " https://x",
        "https://x\ty",
        "https://x\u{a0}y",
        "https://x\u{7f}",
        "https://x\u{85}",
        "https://x\u{1b}[31m",
    ] {
        assert_eq!(
            validate_link(url),
            Err(LINK_HAS_SPACE_OR_CONTROL),
            "{url:?}"
        );
    }
}

#[test]
fn validate_link_allows_at_most_2048_characters() {
    let prefix = "https://x/";
    let longest = format!("{prefix}{}", "a".repeat(MAX_LINK_CHARS - prefix.len()));
    assert_eq!(longest.chars().count(), 2048);
    assert_eq!(validate_link(&longest), Ok(()));
    assert_eq!(validate_link(&format!("{longest}a")), Err(LINK_TOO_LONG));
    // Characters, not bytes: 2048 characters with umlauts are longer than
    // 2048 bytes and stay allowed.
    let umlauts = format!("{prefix}{}", "ä".repeat(MAX_LINK_CHARS - prefix.len()));
    assert!(umlauts.len() > MAX_LINK_CHARS);
    assert_eq!(validate_link(&umlauts), Ok(()));
}

/// The command itself refuses before anything is opened. Only the error path
/// can be tested this way: a valid link would open the browser.
#[tokio::test]
async fn open_link_rejects_a_forbidden_link_before_opening_anything() {
    assert_eq!(
        open_link("javascript:alert(1)".into()).await,
        Err(LINK_SCHEME_NOT_ALLOWED.to_string())
    );
    assert_eq!(
        open_link("https://exa mple.com".into()).await,
        Err(LINK_HAS_SPACE_OR_CONTROL.to_string())
    );
}

/// `ready_host` gives only a finished connection: an unknown host and an
/// attempt that is still reserved give `None`, a `Ready` entry exactly its
/// connection. `has_host` gives the same answer.
#[tokio::test]
async fn ready_host_finds_only_a_ready_connection() {
    let state = Arc::new(AppState::default());
    assert!(state.ready_host("no-such-host").is_none());
    assert!(!state.has_host("no-such-host").await);

    let (expiry, _ended) = oneshot::channel();
    state.hosts.lock().unwrap().insert(
        "pending-h0".into(),
        HostSlot::Pending {
            control: ConnectControl::new(ConnectLimits::default()),
            expiry,
        },
    );
    assert!(state.ready_host("pending-h0").is_none());
    assert!(!state.has_host("pending-h0").await);

    let fixture = crate::connection::tests::Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    state
        .hosts
        .lock()
        .unwrap()
        .insert("ready-h0".into(), HostSlot::Ready(host.clone()));
    let found = state.ready_host("ready-h0").expect("ready connection");
    assert!(Arc::ptr_eq(&found, &host));
    assert!(state.has_host("ready-h0").await);
    drop((found, host));

    tokio::time::timeout(
        Duration::from_secs(8),
        disconnect_host_impl(&state, "ready-h0".into()),
    )
    .await
    .unwrap()
    .unwrap();
    fixture.finish(2).await;
}

/// If the shell writes text to standard output, the list fails with its own
/// code `shell_stdout` (not `shell_output` as for messages on standard
/// error): the frontend locks "New session" on it.
#[tokio::test]
async fn shell_output_on_stdout_fails_the_list_with_its_own_code() {
    let fixture = crate::connection::tests::Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    host.start_monitor();
    let state = Arc::new(AppState::with_own_socket("hermetic_socket".into()));
    state
        .hosts
        .lock()
        .unwrap()
        .insert("hermetic-h0".into(), HostSlot::Ready(host));
    fixture.script_control(vec![
        (Some(0), "Linux 6.8.0-49-generic\n", ""),
        (Some(0), "Welcome to build-box!\ntmux 3.4\n", ""),
    ]);

    let listed = tokio::time::timeout(
        Duration::from_secs(8),
        list_sockets_impl(&state, "hermetic-h0".into(), false),
    )
    .await
    .unwrap();

    let error = listed.expect_err("the list must fail");
    assert_eq!(error.code, "shell_stdout", "{}", error.message);
    assert!(
        error.message.contains("Welcome to build-box!"),
        "{}",
        error.message
    );
    assert_eq!(
        fixture.control_commands().len(),
        2,
        "only the system probe and tmux -V went out"
    );
    tokio::time::timeout(
        Duration::from_secs(8),
        disconnect_host_impl(&state, "hermetic-h0".into()),
    )
    .await
    .unwrap()
    .unwrap();
    fixture.finish(2).await;
}

/// Host platforms spec 2026-12-12 §4.3: the session list runs the system
/// probe through the connection and keeps its answer there.
async fn hermetic_list_host(
    replies: Vec<(Option<u32>, &str, &str)>,
) -> (crate::connection::tests::Fixture, Arc<AppState>) {
    let fixture = crate::connection::tests::Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    host.start_monitor();
    let state = Arc::new(AppState::with_own_socket("hermetic_socket".into()));
    state
        .hosts
        .lock()
        .unwrap()
        .insert("hermetic-h0".into(), HostSlot::Ready(host));
    fixture.script_control(replies);
    (fixture, state)
}

async fn hermetic_list(state: &Arc<AppState>) -> Result<SessionListDto, OperationErrorDto> {
    tokio::time::timeout(
        Duration::from_secs(8),
        list_sockets_impl(state, "hermetic-h0".into(), false),
    )
    .await
    .unwrap()
}

async fn hermetic_finish(fixture: crate::connection::tests::Fixture, state: &Arc<AppState>) {
    tokio::time::timeout(
        Duration::from_secs(8),
        disconnect_host_impl(state, "hermetic-h0".into()),
    )
    .await
    .unwrap()
    .unwrap();
    fixture.finish(2).await;
}

/// A Windows host lists its sessions through the host shell
/// (`winhost::worker`): after the two probes, the only line is the worker's
/// boot line, never a tmux or POSIX line, each of which would fail on the
/// missing `base64`. Without a host shell the list fails with its reason.
/// The probe answers are those of Win32-OpenSSH with cmd as the default
/// shell, measured on 2026-12-12. A second list probes no more, for the
/// connection keeps the system, and gets the same reason without a new start
/// (`connection::REFUSAL_STANDS`).
#[tokio::test]
async fn a_windows_host_lists_through_the_host_shell_only() {
    let (fixture, state) = hermetic_list_host(vec![
        (
            Some(1),
            "",
            "'uname' is not recognized as an internal or external command,\r\n",
        ),
        (
            Some(0),
            "\r\nMicrosoft Windows [Version 10.0.26300.10251]\r\n",
            "",
        ),
        (Some(1), "", "no host shell\r\n"),
    ])
    .await;

    for _ in 0..2 {
        let error = hermetic_list(&state).await.expect_err("no host shell");
        assert!(
            error
                .message
                .contains("the host shell ended: no host shell"),
            "{}",
            error.message
        );
    }
    let boot = crate::winhost::worker::boot_line();
    assert_eq!(
        fixture.control_commands(),
        [
            crate::platform::UNIX_PROBE.to_string(),
            crate::platform::WINDOWS_PROBE.to_string(),
            boot
        ]
    );
    hermetic_finish(fixture, &state).await;
}

/// The lines of a macOS host are those of a Linux host with
/// `platform::MACOS_PATH` in front, each after the probe; the probe itself
/// goes out bare.
fn assert_macos_lines(linux: &[String], macos: &[String]) {
    let prefix = crate::platform::MACOS_PATH;
    assert!(linux.len() >= 2, "{linux:?}");
    assert_eq!(linux.len(), macos.len(), "{linux:?}\n{macos:?}");
    assert_eq!(macos[0], crate::platform::UNIX_PROBE);
    for (linux, macos) in linux.iter().zip(macos).skip(1) {
        assert!(!linux.starts_with(prefix), "{linux}");
        assert_eq!(macos.strip_prefix(prefix), Some(linux.as_str()), "{macos}");
    }
}

/// A macOS host lists its sessions on the tmux paths, with the same lines
/// and the same result as a Linux host.
#[tokio::test]
async fn a_macos_host_lists_with_the_linux_lines_behind_its_path() {
    let mut runs = Vec::new();
    for probe in ["Linux 6.8.0-49-generic\n", "Darwin 25.6.0\n"] {
        let (fixture, state) = hermetic_list_host(vec![
            (Some(0), probe, ""),
            (Some(0), "tmux 3.5\n", ""),
            (Some(0), "work\n", ""),
        ])
        .await;
        let listed = format!("{:?}", hermetic_list(&state).await);
        runs.push((listed, fixture.control_commands()));
        hermetic_finish(fixture, &state).await;
    }
    assert_eq!(runs[0].0, runs[1].0);
    assert!(runs[1].0.contains("\"work\""), "{}", runs[1].0);
    assert_macos_lines(&runs[0].1, &runs[1].1);
}

/// On Linux the probe runs once per connection; each further list starts
/// with `tmux -V` as before.
#[tokio::test]
async fn a_linux_host_is_probed_once_per_connection() {
    let (fixture, state) = hermetic_list_host(vec![
        (Some(0), "Linux 6.8.0-49-generic\n", ""),
        (Some(0), "Welcome to build-box!\ntmux 3.4\n", ""),
        (Some(0), "Welcome to build-box!\ntmux 3.4\n", ""),
    ])
    .await;

    for _ in 0..2 {
        let error = hermetic_list(&state).await.expect_err("the shell prints");
        assert_eq!(error.code, "shell_stdout", "{}", error.message);
    }
    let commands = fixture.control_commands();
    assert_eq!(commands.len(), 3, "{commands:?}");
    assert_eq!(commands[0], crate::platform::UNIX_PROBE);
    assert_eq!(commands[1], commands[2], "tmux -V both times");
    hermetic_finish(fixture, &state).await;
}

/// If the `tmux -V` command itself fails (here the server refuses its channel
/// open, as under a bottleneck), the list fails with that reason. It does not
/// show the own sessions as "unmeasured" without a binding, and no further
/// command goes out.
#[tokio::test]
async fn a_failed_version_command_fails_the_list_instead_of_reporting_unmeasured() {
    let fixture = crate::connection::tests::Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    host.start_monitor();
    // The connection already knows its system, so the refused open is the
    // one of `tmux -V`.
    fixture.script_control(vec![(Some(0), "Linux 6.8.0-49-generic\n", "")]);
    let probe = host.command(tokio::time::Instant::now() + Duration::from_secs(8));
    assert_eq!(
        host.platform(&probe).await.unwrap(),
        crate::platform::HostPlatform::Linux
    );
    drop(probe);
    let state = Arc::new(AppState::with_own_socket("hermetic_socket".into()));
    state
        .hosts
        .lock()
        .unwrap()
        .insert("hermetic-h0".into(), HostSlot::Ready(host));
    fixture.reject_control_opens(1);

    let listed = tokio::time::timeout(
        Duration::from_secs(8),
        list_sockets_impl(&state, "hermetic-h0".into(), false),
    )
    .await
    .unwrap();

    let error = listed.expect_err("the list must fail");
    assert_eq!(error.code, "other", "{}", error.message);
    assert_eq!(fixture.control_commands(), [crate::platform::UNIX_PROBE]);
    tokio::time::timeout(
        Duration::from_secs(8),
        disconnect_host_impl(&state, "hermetic-h0".into()),
    )
    .await
    .unwrap()
    .unwrap();
    fixture.finish(2).await;
}

/// Shell messages on standard error: the own list comes only as names, each
/// row with the code `shell_output`; the default socket is not read at all
/// and fails with the same code. Nothing is locked; that is left to
/// `shell_stdout`.
#[tokio::test]
async fn shell_messages_name_both_sockets_with_the_shell_output_code() {
    let fixture = crate::connection::tests::Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    host.start_monitor();
    let state = Arc::new(AppState::with_own_socket("hermetic_socket".into()));
    state
        .hosts
        .lock()
        .unwrap()
        .insert("hermetic-h0".into(), HostSlot::Ready(host));
    fixture.script_control(vec![
        (Some(0), "Linux 6.8.0-49-generic\n", "stty: not a tty\n"),
        (Some(0), "tmux 3.4\n", "stty: not a tty\n"),
        (Some(0), "work\n", "stty: not a tty\n"),
    ]);

    let listed = tokio::time::timeout(
        Duration::from_secs(8),
        list_sockets_impl(&state, "hermetic-h0".into(), true),
    )
    .await
    .unwrap()
    .expect("names, not a failed list");

    assert!(
        listed.own.error.is_none(),
        "{:?}",
        listed.own.error.map(|e| e.message)
    );
    assert_eq!(
        listed
            .own
            .sessions
            .iter()
            .map(|row| (row.display_name.as_str(), row.unverified.as_deref()))
            .collect::<Vec<_>>(),
        [("work", Some("shell_output"))]
    );
    let default = listed.default.expect("the default socket was asked for");
    let error = default.error.expect("the default socket is not read");
    assert_eq!(error.code, "shell_output", "{}", error.message);
    assert!(
        error.message.contains("stty: not a tty"),
        "{}",
        error.message
    );
    assert_eq!(
        fixture.control_commands().len(),
        3,
        "the system probe, tmux -V and the name list"
    );
    tokio::time::timeout(
        Duration::from_secs(8),
        disconnect_host_impl(&state, "hermetic-h0".into()),
    )
    .await
    .unwrap()
    .unwrap();
    fixture.finish(2).await;
}

/// On an empty host whose shell prints messages on standard error, the own
/// name list fails: tmux's "no server running" comes after the shell's line,
/// so the list cannot tell it from a failure. The own socket fails with the
/// code `shell_output`, which locks nothing, so "New session" stays open for
/// a first session; `shell_stdout` would lock it.
#[tokio::test]
async fn a_failed_name_list_under_shell_messages_keeps_the_shell_output_code() {
    let fixture = crate::connection::tests::Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    host.start_monitor();
    let state = Arc::new(AppState::with_own_socket("hermetic_socket".into()));
    state
        .hosts
        .lock()
        .unwrap()
        .insert("hermetic-h0".into(), HostSlot::Ready(host));
    fixture.script_control(vec![
        (Some(0), "Linux 6.8.0-49-generic\n", "stty: not a tty\n"),
        (Some(0), "tmux 3.4\n", "stty: not a tty\n"),
        (
            Some(1),
            "",
            "stty: not a tty\nno server running on /tmp/tmux-1000/hermetic_socket\n",
        ),
    ]);

    let listed = tokio::time::timeout(
        Duration::from_secs(8),
        list_sockets_impl(&state, "hermetic-h0".into(), false),
    )
    .await
    .unwrap()
    .expect("a list whose own socket failed");

    assert!(listed.own.sessions.is_empty());
    let error = listed.own.error.expect("the own socket fails");
    assert_eq!(error.code, "shell_output", "{}", error.message);
    assert!(
        error.message.contains("stty: not a tty") && error.message.contains("no server running"),
        "{}",
        error.message
    );
    assert_eq!(
        fixture.control_commands().len(),
        3,
        "the system probe, tmux -V and the name list"
    );
    tokio::time::timeout(
        Duration::from_secs(8),
        disconnect_host_impl(&state, "hermetic-h0".into()),
    )
    .await
    .unwrap()
    .unwrap();
    fixture.finish(2).await;
}

/// UX spec §5.2, addendum of 2026-11-23, on the list path: loading the list
/// names the reason of a failed `claude agents --json` in a Claude pane, as
/// the poll does, so a list load does not reset it until the next poll. The
/// nine answers: the system probe, `tmux -V`, the observation of one session
/// (list, resolve, inventory, resolve, list), the pane details and claude.
#[tokio::test]
async fn the_list_names_a_failed_claude_answer_in_the_claude_pane() {
    let fixture = crate::connection::tests::Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    host.start_monitor();
    let state = Arc::new(AppState::with_own_socket("hermetic_socket".into()));
    state
        .hosts
        .lock()
        .unwrap()
        .insert("hermetic-h0".into(), HostSlot::Ready(host));
    let titles = format!(
        "{}{}",
        crate::status::title::details_line('T', 0, "Claude Code"),
        crate::status::title::details_line('C', 0, "/home/u/.local/share/claude/versions/2.1.309"),
    );
    fixture.script_control(vec![
        (Some(0), "Linux 6.8.0-49-generic\n", ""),
        (Some(0), "tmux 3.4\n", ""),
        (Some(0), CONFIRM_LIST, ""),
        (Some(0), CONFIRM_RESOLVE, ""),
        (Some(0), CONFIRM_INVENTORY, ""),
        (Some(0), CONFIRM_RESOLVE, ""),
        (Some(0), CONFIRM_LIST, ""),
        (Some(0), titles.as_str(), ""),
        (Some(1), "", "Error: not logged in\n"),
    ]);

    let listed = tokio::time::timeout(
        Duration::from_secs(8),
        list_sockets_impl(&state, "hermetic-h0".into(), false),
    )
    .await
    .unwrap()
    .expect("a list");

    assert!(
        listed.own.error.is_none(),
        "{:?}",
        listed.own.error.map(|e| e.message)
    );
    assert_eq!(
        listed
            .own
            .sessions
            .iter()
            .map(|row| (
                row.display_name.as_str(),
                row.status.as_str(),
                row.status_reason.as_str()
            ))
            .collect::<Vec<_>>(),
        [(
            "dev",
            "unknown",
            "claude agents --json failed (exit 1): Error: not logged in"
        )]
    );
    // The fixture answers in the order of arrival: the titles and claude's
    // answers above only fit these two commands.
    let commands = fixture.control_commands();
    assert_eq!(commands.len(), 9);
    assert_eq!(commands[0], crate::platform::UNIX_PROBE);
    assert_eq!(
        commands[7],
        crate::status::title::details_command(
            &state.own_tmux_socket(),
            &[(PaneId(0), 10)],
            ProcessFacts::Proc
        )
        .unwrap(),
        "the eighth command reads the pane details"
    );
    let claude = crate::remote::command::decoded_argv(&commands[8]);
    assert!(
        claude
            .iter()
            .any(|arg| arg.contains("claude agents --json")),
        "the ninth command runs claude: {claude:?}"
    );
    tokio::time::timeout(
        Duration::from_secs(8),
        disconnect_host_impl(&state, "hermetic-h0".into()),
    )
    .await
    .unwrap()
    .unwrap();
    fixture.finish(2).await;
}

/// Creates a session on a host with scripted answers on the control
/// connection and returns the result and the commands that went out. The
/// fixture answers unscripted commands with exit 0 and "fixture-result". The
/// first answer is the system probe's (`platform_gate`): pass a Linux answer
/// first to reach tmux.
async fn create_on_scripted_host(
    replies: Vec<(Option<u32>, &str, &str)>,
) -> (Result<String, SessionError>, Vec<String>) {
    let fixture = crate::connection::tests::Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    host.start_monitor();
    let state = Arc::new(AppState::with_own_socket("hermetic_socket".into()));
    state
        .hosts
        .lock()
        .unwrap()
        .insert("hermetic-h0".into(), HostSlot::Ready(host));
    fixture.script_control(replies);

    let created = tokio::time::timeout(
        Duration::from_secs(8),
        create_session_impl(&state, "hermetic-h0".into(), "/srv/app".into(), None),
    )
    .await
    .unwrap();

    let commands = fixture.control_commands();
    tokio::time::timeout(
        Duration::from_secs(8),
        disconnect_host_impl(&state, "hermetic-h0".into()),
    )
    .await
    .unwrap()
    .unwrap();
    fixture.finish(2).await;
    (created, commands)
}

/// If the shell writes text to standard output, the backend creates nothing.
/// Otherwise tmux would create the session, no list would show it, and every
/// further attempt would create another one. The frontend's lock depends on
/// the last list, and that can be missing: right after connecting, or after
/// a list error of another kind. The check here depends on the answer just
/// given.
#[tokio::test]
async fn create_session_refuses_a_host_whose_shell_prints_on_stdout() {
    let (created, commands) = create_on_scripted_host(vec![
        (Some(0), "Linux 6.8.0-49-generic\n", ""),
        (Some(0), "Welcome to build-box!\ntmux 3.4\n", ""),
    ])
    .await;

    let error = created.expect_err("nothing may be created");
    assert_eq!(error.kind, "shell_stdout", "{}", error.message);
    assert!(
        error.message.contains("Welcome to build-box!"),
        "{}",
        error.message
    );
    assert_eq!(
        commands.len(),
        2,
        "only the system probe and tmux -V went out: {commands:?}"
    );
}

/// Messages on standard error and empty lines lock nothing: the list shows a
/// new session there by its name. After `tmux -V`, the create goes on.
#[tokio::test]
async fn create_session_goes_on_past_shell_messages_and_empty_lines() {
    for (stdout, stderr) in [
        ("tmux 3.4\n", ""),
        (
            "tmux 3.4\n",
            "stty: 'standard input': Inappropriate ioctl for device\n",
        ),
        ("\ntmux 3.4\n", ""),
    ] {
        let (created, commands) = create_on_scripted_host(vec![
            (Some(0), "Linux 6.8.0-49-generic\n", ""),
            (Some(0), stdout, stderr),
        ])
        .await;
        if let Err(error) = &created {
            assert_ne!(error.kind, "shell_stdout", "{stdout:?}: {}", error.message);
        }
        assert!(commands.len() > 2, "{stdout:?}: {commands:?}");
    }
}

/// If `tmux -V` itself fails, nothing is created; the message claims no open
/// outcome.
#[tokio::test]
async fn create_session_stops_when_its_version_question_fails() {
    let fixture = crate::connection::tests::Fixture::start(2, false, false, false).await;
    let host = fixture.connect().await.unwrap();
    host.start_monitor();
    // The connection already knows its system, so the refused open is the
    // one of `tmux -V`.
    fixture.script_control(vec![(Some(0), "Linux 6.8.0-49-generic\n", "")]);
    let probe = host.command(tokio::time::Instant::now() + Duration::from_secs(8));
    host.platform(&probe).await.unwrap();
    drop(probe);
    let state = Arc::new(AppState::with_own_socket("hermetic_socket".into()));
    state
        .hosts
        .lock()
        .unwrap()
        .insert("hermetic-h0".into(), HostSlot::Ready(host));
    fixture.reject_control_opens(1);

    let created = tokio::time::timeout(
        Duration::from_secs(8),
        create_session_impl(&state, "hermetic-h0".into(), "/srv/app".into(), None),
    )
    .await
    .unwrap();

    let error = created.expect_err("nothing may be created");
    assert_eq!(error.kind, "other", "{}", error.message);
    assert_eq!(fixture.control_commands(), [crate::platform::UNIX_PROBE]);
    tokio::time::timeout(
        Duration::from_secs(8),
        disconnect_host_impl(&state, "hermetic-h0".into()),
    )
    .await
    .unwrap()
    .unwrap();
    fixture.finish(2).await;
}

/// A Mac with a measured tmux (here 3.8) binds its sessions as a Linux host
/// does (host platforms spec 2026-12-12 §12): the numeric list query, not the
/// list of names, behind the macOS `PATH`. Here no server runs, which the
/// list proves as on Linux, through the socket path tmux derives.
#[tokio::test]
async fn a_macos_host_with_a_measured_tmux_lists_with_the_numeric_lines() {
    let mut runs = Vec::new();
    for (probe, dir) in [
        ("Linux 6.8.0-49-generic\n", "/tmp/tmux-1000"),
        ("Darwin 25.6.0\n", "/private/tmp/tmux-501"),
    ] {
        let absent = format!("no server running on {dir}/hermetic_socket\n");
        let path = format!("S|{dir}/hermetic_socket\n");
        let (fixture, state) = hermetic_list_host(vec![
            (Some(0), probe, ""),
            (Some(0), "tmux 3.8\n", ""),
            (Some(1), "", &absent),
            (Some(0), &path, ""),
        ])
        .await;
        let listed = hermetic_list(&state).await.expect("no sessions");
        assert!(listed.own.sessions.is_empty(), "{:?}", listed.own);
        runs.push(fixture.control_commands());
        hermetic_finish(fixture, &state).await;
    }
    assert_macos_lines(&runs[0], &runs[1]);
    assert_eq!(runs[1].len(), 4, "{:?}", runs[1]);
    let list = crate::remote::command::decoded_argv(
        runs[1][2]
            .strip_prefix(crate::platform::MACOS_PATH)
            .unwrap(),
    )
    .join(" ");
    assert!(list.contains("#{session_id}"), "{list}");
}

/// A Mac with a measured tmux polls with the same inventory and claude
/// lines as a Linux host, behind its `PATH`; only the details script reads
/// `ps` and `lsof` instead of `/proc`.
#[tokio::test]
async fn a_macos_host_polls_with_the_ps_details_script() {
    let mut runs = Vec::new();
    for probe in ["Linux 6.8.0-49-generic\n", "Darwin 25.6.0\n"] {
        let (fixture, state) = hermetic_list_host(vec![
            (Some(0), probe, ""),
            (Some(0), "tmux 3.8\n", ""),
            (Some(0), POLL_INVENTORY, ""),
            (Some(0), "", ""),
            (Some(0), "[]", ""),
        ])
        .await;
        let polled = tokio::time::timeout(
            Duration::from_secs(8),
            poll_sockets_impl(&state, "hermetic-h0".into(), false),
        )
        .await
        .unwrap()
        .expect("poll");
        assert!(polled.own.poll.expect("own poll").complete);
        runs.push(fixture.control_commands());
        hermetic_finish(fixture, &state).await;
    }
    let (linux, mac) = (&runs[0], &runs[1]);
    assert_eq!(linux.len(), 5, "{linux:?}");
    assert_eq!(mac.len(), 5, "{mac:?}");
    let bare = |line: &String| {
        crate::remote::command::decoded_argv(
            line.strip_prefix(crate::platform::MACOS_PATH)
                .expect("the macOS PATH in front"),
        )
    };
    for index in [1, 2, 4] {
        assert_eq!(
            Some(linux[index].as_str()),
            mac[index].strip_prefix(crate::platform::MACOS_PATH),
            "line {index}"
        );
    }
    let linux_details = crate::remote::command::decoded_argv(&linux[3]);
    let mac_details = bare(&mac[3]);
    assert!(linux_details[2].contains("/proc/"));
    assert!(mac_details[2].contains("lsof -a -d txt"));
    assert!(!mac_details[2].contains("/proc"));
    assert_eq!(linux_details[3..], mac_details[3..]);
}

/// A new session on a macOS host sends the Linux lines with the macOS
/// `PATH` in front.
#[tokio::test]
async fn create_session_on_a_macos_host_sends_the_linux_lines_behind_its_path() {
    let mut runs = Vec::new();
    for probe in ["Linux 6.8.0-49-generic\n", "Darwin 25.6.0\n"] {
        let (created, commands) = create_on_scripted_host(vec![
            (Some(0), probe, ""),
            (Some(0), "tmux 3.5\n", ""),
            (
                Some(1),
                "",
                "no server running on /tmp/tmux-501/hermetic_socket\n",
            ),
        ])
        .await;
        runs.push((format!("{created:?}"), commands));
    }
    assert_eq!(runs[0].0, runs[1].0);
    assert_macos_lines(&runs[0].1, &runs[1].1);
}

/// The status poll and the folder commands go through the host shell of a
/// Windows host too, never a POSIX line; the connection keeps the system,
/// so only the first of them probes, and the refused start counts for both.
/// A POSIX path is refused before the
/// host shell is asked, and a Windows path on a host that is not Windows
/// later, after the probe.
#[tokio::test]
async fn poll_and_folders_send_no_posix_line_after_the_probe_on_windows() {
    let (fixture, state) = hermetic_list_host(vec![
        (
            Some(1),
            "",
            "'uname' is not recognized as an internal or external command,\r\n",
        ),
        (
            Some(0),
            "\r\nMicrosoft Windows [Version 10.0.26300.10251]\r\n",
            "",
        ),
        (Some(1), "", "no host shell\r\n"),
    ])
    .await;

    let polled = tokio::time::timeout(
        Duration::from_secs(8),
        poll_sockets_impl(&state, "hermetic-h0".into(), false),
    )
    .await
    .unwrap();
    let error = polled.expect_err("no poll without a host shell");
    assert!(
        error.message.contains("the host shell ended"),
        "{}",
        error.message
    );
    let listed = tokio::time::timeout(
        Duration::from_secs(8),
        list_directories_impl(&state, "hermetic-h0".into(), String::new(), false),
    )
    .await
    .unwrap();
    let error = listed.expect_err("no folder list without a host shell");
    assert!(error.contains("the host shell ended"), "{error}");
    let created = tokio::time::timeout(
        Duration::from_secs(8),
        create_directory_impl(&state, "hermetic-h0".into(), "/srv".into(), "new".into()),
    )
    .await
    .unwrap();
    let error = created.expect_err("a POSIX parent on Windows");
    assert!(error.contains("absolute Windows path"), "{error}");
    let listed = tokio::time::timeout(
        Duration::from_secs(8),
        list_directories_impl(&state, "hermetic-h0".into(), "/srv".into(), false),
    )
    .await
    .unwrap();
    let error = listed.expect_err("a POSIX path on Windows");
    assert!(error.contains("absolute Windows path"), "{error}");
    let boot = crate::winhost::worker::boot_line();
    assert_eq!(
        fixture.control_commands(),
        [
            crate::platform::UNIX_PROBE.to_string(),
            crate::platform::WINDOWS_PROBE.to_string(),
            boot
        ]
    );
    hermetic_finish(fixture, &state).await;
}

/// A Windows path on a Linux host is refused after the probe, with the
/// same sentence as any other path that is not absolute, and no folder line
/// goes out.
#[tokio::test]
async fn a_windows_path_on_a_linux_host_sends_no_folder_line() {
    let (fixture, state) = hermetic_list_host(vec![(Some(0), "Linux 6.8.0\n", "")]).await;
    let listed = tokio::time::timeout(
        Duration::from_secs(8),
        list_directories_impl(&state, "hermetic-h0".into(), "C:\\work".into(), false),
    )
    .await
    .unwrap();
    assert_eq!(
        listed.expect_err("a Windows path on Linux"),
        "path must be an absolute path without control characters"
    );
    let created = tokio::time::timeout(
        Duration::from_secs(8),
        create_directory_impl(
            &state,
            "hermetic-h0".into(),
            "C:\\work".into(),
            "new".into(),
        ),
    )
    .await
    .unwrap();
    assert_eq!(
        created.expect_err("a Windows parent on Linux"),
        "parent must be an absolute path without control characters"
    );
    assert_eq!(fixture.control_commands(), [crate::platform::UNIX_PROBE]);
    hermetic_finish(fixture, &state).await;
}

/// Opening a terminal by name on a macOS host attaches with the Linux line
/// behind the macOS `PATH`, on the terminal connection too; ending the
/// session sends the Linux lines behind it as well.
#[tokio::test]
async fn open_and_kill_on_a_macos_host_send_the_linux_lines_behind_its_path() {
    let mut runs = Vec::new();
    for probe in ["Linux 6.8.0-49-generic\n", "Darwin 25.6.0\n"] {
        let (fixture, state) = hermetic_list_host(vec![(Some(0), probe, "")]).await;
        tokio::time::timeout(
            Duration::from_secs(8),
            open_terminal_impl(
                &state,
                NullSink,
                "hermetic-h0".into(),
                "work".into(),
                80,
                24,
            ),
        )
        .await
        .unwrap()
        .expect("attach by name");
        let killed = tokio::time::timeout(
            Duration::from_secs(8),
            kill_session_impl(
                &state,
                "hermetic-h0".into(),
                SocketKind::App,
                "work".into(),
                None,
                None,
                None,
            ),
        )
        .await
        .unwrap();
        let terminal: Vec<String> = fixture
            .commands()
            .into_iter()
            .filter(|(leg, _)| *leg == 1)
            .map(|(_, line)| line)
            .collect();
        runs.push((format!("{killed:?}"), fixture.control_commands(), terminal));
        hermetic_finish(fixture, &state).await;
    }
    assert_eq!(runs[0].0, runs[1].0);
    assert_macos_lines(&runs[0].1, &runs[1].1);
    let (linux, macos) = (&runs[0].2, &runs[1].2);
    assert_eq!(linux.len(), 1, "{linux:?}");
    assert_eq!(
        macos,
        &[format!("{}{}", crate::platform::MACOS_PATH, linux[0])]
    );
}

/// The probe answers of Win32-OpenSSH with cmd as the default shell.
fn windows_probe_replies() -> Vec<(Option<u32>, &'static str, &'static str)> {
    vec![
        (
            Some(1),
            "",
            "'uname' is not recognized as an internal or external command,\r\n",
        ),
        (
            Some(0),
            "\r\nMicrosoft Windows [Version 10.0.26300.10251]\r\n",
            "",
        ),
    ]
}

/// `whoami /groups /fo csv /nh` of a standard account's and an
/// administrator's SSH login, shortened (`winhost::account`).
const WHOAMI_STANDARD: &str =
    "\"BUILTIN\\Users\",\"Alias\",\"S-1-5-32-545\",\"Mandatory group\"\r\n\
\"Mandatory Label\\Medium Mandatory Level\",\"Label\",\"S-1-16-8192\",\"\"\r\n";
const WHOAMI_ADMIN: &str =
    "\"BUILTIN\\Administrators\",\"Alias\",\"S-1-5-32-544\",\"Mandatory group\"\r\n\
\"Mandatory Label\\High Mandatory Level\",\"Label\",\"S-1-16-12288\",\"\"\r\n";
const PSMUX_VERSION: &str = "tmux 3.4.0\npsmux 3.4.0 (20aa1d7 2026-10-13)\n";

/// A Windows host attaches by name with psmux's line on the terminal
/// connection, and the control connection gets no tmux line: no capture of
/// the history and no options. A stale tmux pane is refused. A name psmux
/// would read as an option is refused before a terminal entry comes into
/// being. Ending a session goes through the host shell and drops the
/// terminal first.
#[tokio::test]
async fn open_and_kill_send_no_tmux_line_on_windows() {
    let (fixture, state) = hermetic_list_host(windows_probe_replies()).await;
    fixture.script_worker(&[("whoami", 0, WHOAMI_STANDARD), ("psmux", 0, "")]);

    let refused = tokio::time::timeout(
        Duration::from_secs(8),
        open_terminal_impl(&state, NullSink, "hermetic-h0".into(), "-x".into(), 80, 24),
    )
    .await
    .unwrap();
    let error = refused.expect_err("a name psmux reads as an option");
    assert!(error.contains("may not start with '-'"), "{error}");
    assert!(state.terminals.lock().unwrap().is_empty());
    assert!(state.terminals.lock().unwrap().pending.is_empty());
    assert!(fixture.worker_requests().is_empty());

    let stale_pane = PaneIdentity {
        server: ServerIdentity {
            pid: 50,
            start_time: 1000,
        },
        session_id: SessionId(0),
        window_id: WindowId(0),
        pane_id: PaneId(0),
        pane_pid: 10,
    };
    let refused = tokio::time::timeout(
        Duration::from_secs(8),
        open_terminal_tagged_impl(
            &state,
            NullSink,
            "hermetic-h0".into(),
            SocketKind::App,
            "work".into(),
            80,
            24,
            "stale-tmux".into(),
            Some(stale_pane),
        ),
    )
    .await
    .unwrap();
    let error = refused.expect_err("the current Windows inventory cannot have a tmux pane");
    assert!(error.contains("tmux pane"), "{error}");
    assert_eq!(fixture.pty_requests(), 0);
    assert!(state.terminals.lock().unwrap().pending.is_empty());

    let opened = tokio::time::timeout(
        Duration::from_secs(8),
        open_terminal_tagged_impl(
            &state,
            NullSink,
            "hermetic-h0".into(),
            SocketKind::App,
            "work".into(),
            80,
            24,
            "open-1".into(),
            None,
        ),
    )
    .await
    .unwrap()
    .expect("attach by name");
    assert_eq!(
        serde_json::json!(opened),
        serde_json::json!({ "input_waits_for_bracketed_paste": true })
    );
    let terminal_lines: Vec<String> = fixture
        .commands()
        .into_iter()
        .filter(|(leg, _)| *leg == 1)
        .map(|(_, line)| line)
        .collect();
    assert_eq!(
        terminal_lines,
        ["psmux -L hermetic_socket attach -t \"=work\""]
    );
    assert!(!state.terminals.lock().unwrap().is_empty());

    tokio::time::timeout(
        Duration::from_secs(8),
        kill_session_impl(
            &state,
            "hermetic-h0".into(),
            SocketKind::App,
            "work".into(),
            None,
            None,
            None,
        ),
    )
    .await
    .unwrap()
    .expect("kill through the host shell");
    assert!(state.terminals.lock().unwrap().is_empty());
    assert_eq!(
        fixture.control_commands(),
        [
            crate::platform::UNIX_PROBE.to_string(),
            crate::platform::WINDOWS_PROBE.to_string(),
            crate::winhost::worker::boot_line()
        ]
    );
    let requests = fixture.worker_requests();
    let programs: Vec<&str> = requests.iter().map(|(p, _)| p.as_str()).collect();
    assert_eq!(programs, ["psmux"], "{requests:?}");
    assert!(requests[0].1.contains("kill-session"), "{requests:?}");
    hermetic_finish(fixture, &state).await;
}

/// A login with administrator rights gets a warning from the host check,
/// which names the reason, and nothing blocks (host platforms spec
/// 2026-12-12 §5, as decided on 2026-12-14). Later commands reach psmux
/// without asking for the rights again.
#[tokio::test]
async fn the_host_check_warns_about_a_login_with_administrator_rights() {
    let (fixture, state) = hermetic_list_host(windows_probe_replies()).await;
    fixture.script_worker(&[("whoami", 0, WHOAMI_ADMIN), ("psmux", 0, PSMUX_VERSION)]);
    let check = tokio::time::timeout(
        Duration::from_secs(8),
        run_preflight_impl(&state, "hermetic-h0".into()),
    )
    .await
    .unwrap()
    .expect("the host check runs");
    assert!(check.psmux_ok, "{check:?}");
    assert!(!check.account_ok, "{check:?}");
    assert_eq!(check.blocking_problem, None);
    assert_eq!(
        check.warning.as_deref(),
        Some(crate::winhost::account::ELEVATED)
    );

    tokio::time::timeout(
        Duration::from_secs(8),
        kill_session_impl(
            &state,
            "hermetic-h0".into(),
            SocketKind::App,
            "work".into(),
            None,
            None,
            None,
        ),
    )
    .await
    .unwrap()
    .expect("kill through the host shell");
    let requests = fixture.worker_requests();
    let programs: Vec<&str> = requests.iter().map(|(p, _)| p.as_str()).collect();
    assert_eq!(programs, ["psmux", "whoami", "psmux"], "{requests:?}");
    assert!(requests[2].1.contains("kill-session"), "{requests:?}");
    hermetic_finish(fixture, &state).await;
}

/// A saved host whose login has administrator rights, and no host check in
/// this connection: its commands reach psmux, and nothing reads the rights.
#[tokio::test]
async fn a_saved_host_with_an_administrator_login_works_without_a_host_check() {
    let (fixture, state) = hermetic_list_host(windows_probe_replies()).await;
    fixture.script_worker(&[("whoami", 0, WHOAMI_ADMIN), ("psmux", 0, "")]);
    tokio::time::timeout(
        Duration::from_secs(8),
        kill_session_impl(
            &state,
            "hermetic-h0".into(),
            SocketKind::App,
            "work".into(),
            None,
            None,
            None,
        ),
    )
    .await
    .unwrap()
    .expect("kill through the host shell");
    let requests = fixture.worker_requests();
    let programs: Vec<&str> = requests.iter().map(|(p, _)| p.as_str()).collect();
    assert_eq!(programs, ["psmux"], "{requests:?}");
    hermetic_finish(fixture, &state).await;
}

/// A host that takes long to let the session's programs hear Ctrl+C, for
/// example because its virus protection holds the compiler up, still gets
/// the session: the host shell stays in use.
#[tokio::test]
async fn a_windows_session_is_created_when_the_ctrl_c_request_gets_no_answer() {
    let (fixture, state) = hermetic_list_host(windows_probe_replies()).await;
    fixture.script_worker(&[
        ("op:folders", 0, "OK C:/work\n"),
        ("op:interrupts", crate::connection::tests::NO_ANSWER, ""),
        ("psmux", 0, ""),
        ("psmux -V", 0, PSMUX_VERSION),
        ("psmux has-session", 1, ""),
        ("psmux new-session", 0, "$1\n"),
    ]);
    let created = tokio::time::timeout(
        Duration::from_secs(20),
        create_session_impl(
            &state,
            "hermetic-h0".into(),
            "C:\\work".into(),
            Some("work".into()),
        ),
    )
    .await
    .unwrap();
    assert_eq!(created.expect("the session"), "work");
    let requests = fixture.worker_requests();
    let at = |what: &str| {
        requests
            .iter()
            .position(|(program, args)| program == what || args.contains(what))
    };
    assert!(at("op:interrupts") < at("new-session"), "{requests:?}");
    assert!(at("op:interrupts").is_some(), "{requests:?}");
    hermetic_finish(fixture, &state).await;
}

/// The status poll comes every two seconds. A host that refuses the shell's
/// script must not get it again each time: its reason stands for a while, and
/// then the next command tries again.
#[tokio::test]
async fn a_refused_host_shell_is_not_started_again_at_once() {
    let (fixture, state) = hermetic_list_host(windows_probe_replies()).await;
    fixture.script_worker(&[(crate::connection::tests::REFUSES, 1, "Not allowed here.\n")]);
    let starts = || {
        let boot_line = crate::winhost::worker::boot_line();
        let lines = fixture.control_commands();
        lines.iter().filter(|line| **line == boot_line).count()
    };
    let kill = || async {
        tokio::time::timeout(
            Duration::from_secs(8),
            kill_session_impl(
                &state,
                "hermetic-h0".into(),
                SocketKind::App,
                "work".into(),
                None,
                None,
                None,
            ),
        )
        .await
        .unwrap()
        .expect_err("no host shell")
    };
    let first = kill().await;
    assert!(
        first.contains("the host shell ended: Not allowed here."),
        "{first}"
    );
    assert_eq!(kill().await, first);
    assert_eq!(starts(), 1);

    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(15)).await;
    tokio::time::resume();
    fixture.script_worker(&[("psmux", 0, "")]);
    let killed = kill_session_impl(
        &state,
        "hermetic-h0".into(),
        SocketKind::App,
        "work".into(),
        None,
        None,
        None,
    );
    tokio::time::timeout(Duration::from_secs(8), killed)
        .await
        .unwrap()
        .expect("kill through the host shell");
    assert_eq!(starts(), 2);
    hermetic_finish(fixture, &state).await;
}

/// When `whoami` gives no answer the app can read, the host check warns
/// that it could not read the rights, and does not block.
#[tokio::test]
async fn unreadable_rights_are_a_warning_of_the_host_check() {
    let (fixture, state) = hermetic_list_host(windows_probe_replies()).await;
    fixture.script_worker(&[("whoami", 1, ""), ("psmux", 0, PSMUX_VERSION)]);
    let check = tokio::time::timeout(
        Duration::from_secs(8),
        run_preflight_impl(&state, "hermetic-h0".into()),
    )
    .await
    .unwrap()
    .expect("the host check runs");
    assert!(check.psmux_ok, "{check:?}");
    assert!(!check.account_ok, "{check:?}");
    assert_eq!(check.blocking_problem, None);
    assert_eq!(
        check.warning.as_deref(),
        Some(crate::winhost::account::UNREADABLE)
    );
    hermetic_finish(fixture, &state).await;
}

/// A panic under a registry lock poisons it. Commands keep working after
/// that (`registry`), disconnecting and closing included; with
/// `lock().unwrap()` every one of them would fail until a restart.
#[tokio::test]
async fn commands_keep_working_after_a_panic_poisoned_the_registries() {
    let state = Arc::new(AppState::default());
    let id = begin_connect_impl(&state).expect("a reservation");
    for poison in [
        |s: &AppState| {
            let _hosts = s.hosts.lock().unwrap();
            panic!("panic under the hosts lock");
        },
        |s: &AppState| {
            let _terms = s.terminals.lock().unwrap();
            panic!("panic under the terminals lock");
        },
        |s: &AppState| {
            let _pending = s.pending_host_key.lock().unwrap();
            panic!("panic under the pending host key lock");
        },
    ] {
        let shared = state.clone();
        assert!(std::thread::spawn(move || poison(&shared)).join().is_err());
    }
    assert!(state.hosts.is_poisoned());
    assert!(state.terminals.is_poisoned());
    assert!(state.pending_host_key.is_poisoned());

    assert!(registry(&state.hosts).contains_key(&id));
    close_terminal_impl(&state, id.clone(), "ab_x".into())
        .await
        .unwrap();
    assert!(respond_host_key_impl(&state, 7, true).is_err());
    disconnect_host_impl(&state, id.clone()).await.unwrap();
    assert!(!registry(&state.hosts).contains_key(&id));
    let again = begin_connect_impl(&state).expect("a new reservation after the panic");
    assert!(registry(&state.hosts).contains_key(&again));
}

fn version_answer(stdout: &str, stderr: &str, code: u32) -> VersionAnswer {
    VersionAnswer::from_response(&ExecResult {
        stdout: stdout.into(),
        stderr: stderr.into(),
        code,
        utf8_valid: true,
    })
}

/// How the session list decides from the answer to "tmux -V". A shell
/// startup file that writes before every SSH command must not look like an
/// unmeasured tmux version, with its lines shown as sessions in the list.
#[test]
fn the_version_answer_tells_shell_text_from_an_unmeasured_tmux() {
    let stty = "stty: 'standard input': Inappropriate ioctl for device\n";
    for (stdout, stderr, code, expected) in [
        // The exact answer of a measured version: the strict list.
        (
            "tmux 3.4\n",
            "",
            0,
            VersionAnswer::Measured(MeasuredVersion::V3_4),
        ),
        // A "tmux …" line of an unmeasured version: names only.
        ("tmux 3.5\n", "", 0, VersionAnswer::Unmeasured),
        ("tmux next-3.7\n", "", 0, VersionAnswer::Unmeasured),
        // The same line with text on standard error beside it: names with a
        // reason, even if the version itself were measured.
        (
            "tmux 3.4\n",
            stty,
            0,
            VersionAnswer::ShellMessages(
                "stty: 'standard input': Inappropriate ioctl for device".into(),
            ),
        ),
        (
            "tmux 3.5\n",
            "warn\nmore\n",
            0,
            VersionAnswer::ShellMessages("warn".into()),
        ),
        // Empty lines beside the one "tmux …" line: the names stay exact,
        // the strict framing does not. No line is quoted; the reason names
        // the shell, not the tmux version.
        (
            "\ntmux 3.4\n",
            "",
            0,
            VersionAnswer::ShellMessages(String::new()),
        ),
        (
            "tmux 3.6\n\n",
            "",
            0,
            VersionAnswer::ShellMessages(String::new()),
        ),
        (
            " \ntmux 3.5\n",
            "",
            0,
            VersionAnswer::ShellMessages(String::new()),
        ),
        (
            "tmux 3.4\n",
            "\n \n",
            0,
            VersionAnswer::ShellMessages(String::new()),
        ),
        (
            "\ntmux 3.4\n",
            "warn\n",
            0,
            VersionAnswer::ShellMessages("warn".into()),
        ),
        // Anything else on standard output: no list; the first foreign line
        // is named.
        (
            "Welcome to build-box!\ntmux 3.4\n",
            "",
            0,
            VersionAnswer::ShellOutput("Welcome to build-box!".into()),
        ),
        (
            "tmux 3.4\nbye\n",
            "",
            0,
            VersionAnswer::ShellOutput("bye".into()),
        ),
        (
            "Welcome\n",
            stty,
            0,
            VersionAnswer::ShellOutput("Welcome".into()),
        ),
        ("\u{7}\n", "", 0, VersionAnswer::ShellOutput(String::new())),
        // Empty standard output or a failed command: unmeasured.
        ("", "", 0, VersionAnswer::Unmeasured),
        ("", stty, 0, VersionAnswer::Unmeasured),
        (
            "Welcome\n",
            "sh: 1: tmux: not found\n",
            127,
            VersionAnswer::Unmeasured,
        ),
    ] {
        assert_eq!(
            version_answer(stdout, stderr, code),
            expected,
            "{stdout:?} {stderr:?} {code}"
        );
    }
}

#[test]
fn the_shell_output_error_names_the_line_the_remedy_and_the_raw_text() {
    assert_eq!(
        shell_output_message(&ShellNoise::Text("Welcome to build-box!".into()), None),
        "The host's shell prints text on every SSH command (it starts with \"Welcome to \
         build-box!\"), so the app cannot read exact answers. Remove that output from the shell \
         startup file, for example ~/.bashrc or ~/.zshenv, or print it only in interactive \
         shells."
    );
    let raw = anyhow::anyhow!("tmux list-sessions failed (exit 1): stty: x");
    assert_eq!(
        shell_output_message(&ShellNoise::Messages("stty: x".into()), Some(&raw)),
        "The host's shell prints messages on every SSH command (it starts with \"stty: x\"), so \
         the app cannot read exact answers. Remove that output from the shell startup file, for \
         example ~/.bashrc or ~/.zshenv, or print it only in interactive shells. (tmux \
         list-sessions failed (exit 1): stty: x)"
    );
}

/// A shell that prints only empty lines is named for what it prints, not as
/// "text"; the empty host's list error is the case that showed it.
#[test]
fn the_shell_output_error_says_empty_lines_when_no_line_had_text() {
    let raw = anyhow::anyhow!(
        "tmux list-sessions failed (exit 1): no server running on /tmp/tmux-1000/sock"
    );
    assert_eq!(
        shell_output_message(&ShellNoise::Messages(String::new()), Some(&raw)),
        "The host's shell prints empty lines on every SSH command, so the app cannot read exact \
         answers. Remove that output from the shell startup file, for example ~/.bashrc or \
         ~/.zshenv, or print it only in interactive shells. (tmux list-sessions failed (exit 1): \
         no server running on /tmp/tmux-1000/sock)"
    );
}

#[test]
fn shell_noise_follows_the_answer_to_tmux_version() {
    assert_eq!(
        ShellNoise::of(&version_answer("\ntmux 3.3a\n", "", 0)),
        Some(ShellNoise::Messages(String::new()))
    );
    assert_eq!(
        ShellNoise::of(&version_answer("tmux 3.3a\n", "\n", 0)),
        Some(ShellNoise::Messages(String::new()))
    );
    assert_eq!(
        ShellNoise::of(&version_answer(
            "tmux 3.3a\n",
            "stty: 'standard input': Inappropriate ioctl for device\n",
            0
        )),
        Some(ShellNoise::Messages(
            "stty: 'standard input': Inappropriate ioctl for device".into()
        ))
    );
    assert_eq!(
        ShellNoise::of(&version_answer("Welcome\ntmux 3.3a\n", "", 0)),
        Some(ShellNoise::Text("Welcome".into()))
    );
    assert_eq!(ShellNoise::of(&version_answer("tmux 3.3a\n", "", 0)), None);
    assert_eq!(ShellNoise::of(&version_answer("", "", 0)), None);
}

#[test]
fn an_unconfirmed_create_or_end_names_the_shell_the_next_step_and_the_raw_text() {
    let raw = anyhow::anyhow!("incomplete tmux binding response: InvalidFrame");
    let empty_lines = ShellNoise::Messages(String::new());
    let rest = "Refresh the session list before trying again. Status and history need a shell \
                that prints nothing on SSH commands. Remove that output from the shell startup \
                file, for example ~/.bashrc or ~/.zshenv, or print it only in interactive shells. \
                (incomplete tmux binding response: InvalidFrame)";
    assert_eq!(
        unconfirmed_by_shell_message(Unconfirmed::Created, &empty_lines, &raw),
        format!(
            "The session was probably created, but the app cannot read tmux's answer because the \
             host's shell prints empty lines on every SSH command. {rest}"
        )
    );
    assert_eq!(
        unconfirmed_by_shell_message(Unconfirmed::Ended, &empty_lines, &raw),
        format!(
            "The session may already be gone, but the app cannot read tmux's answer because the \
             host's shell prints empty lines on every SSH command. {rest}"
        )
    );
}

/// The two answers to a create that a real host gave with a shell that prints
/// empty lines (on standard output, then on standard error). Both are binding
/// parse errors, which is what lets the create name the shell.
#[tokio::test]
async fn a_create_answer_framed_by_empty_lines_is_a_binding_parse_error() {
    for (stdout, stderr) in [
        ("\nC|50|1000|$0|@0|%0|10\n", ""),
        ("C|50|1000|$0|@0|%0|10\n", "\n"),
    ] {
        let t = ScriptedTransport::new(vec![ExecResult {
            utf8_valid: true,
            stdout: stdout.into(),
            stderr: stderr.into(),
            code: 0,
        }]);
        let error = OwnTmuxClient::new(&OwnSocket::new("sock").unwrap())
            .create_session(&t, "dev", "/home/u")
            .await
            .unwrap_err();
        assert!(
            is_binding_parse_error(&error),
            "{stdout:?} {stderr:?}: {error}"
        );
    }
    assert!(!is_binding_parse_error(&anyhow::anyhow!(
        "new-session failed: x"
    )));
}

/// Only an open outcome whose cause is an unreadable binding frame, on a host
/// whose shell prints, gets the shell's message; everything else keeps the
/// message and the kind it had.
#[test]
fn a_failed_create_names_the_shell_only_for_an_unreadable_confirmation() {
    let unknown = || SessionError {
        kind: "outcome_unknown".into(),
        message: "generic".into(),
    };
    let unreadable: anyhow::Error =
        crate::tmux::session_binding::ParseError::TmuxError { code: 0 }.into();
    let refused = anyhow::anyhow!("new-session failed: x");
    let noise = ShellNoise::Messages(String::new());

    let named = name_the_shell_after_create(unknown(), Some(&noise), &unreadable);
    assert_eq!(named.kind, "outcome_unknown");
    assert!(
        named
            .message
            .starts_with("The session was probably created, but the app cannot read"),
        "{}",
        named.message
    );
    assert_eq!(
        name_the_shell_after_create(unknown(), None, &unreadable).message,
        "generic"
    );
    assert_eq!(
        name_the_shell_after_create(unknown(), Some(&noise), &refused).message,
        "generic"
    );
    let other = SessionError {
        kind: "other".into(),
        message: "generic".into(),
    };
    assert_eq!(
        name_the_shell_after_create(other, Some(&noise), &unreadable).message,
        "generic"
    );
}

/// Ending the last session with a shell that prints empty lines, as a real
/// host answered: tmux ends the session and the server, but "no server
/// running" arrives with the shell's empty line, the check cannot read it and
/// asks again. Then, and only then, `tmux -V` is asked and the shell named.
#[tokio::test]
async fn a_failed_check_after_the_last_session_ended_names_a_shell_that_prints_empty_lines() {
    let no_server = ExecResult {
        utf8_valid: true,
        stdout: "\n".into(),
        stderr: "no server running on /tmp/tmux-1000/sock\n".into(),
        code: 1,
    };
    let client = OwnTmuxClient::new(&OwnSocket::new("sock").unwrap());
    let t = ScriptedTransport::new(vec![
        ExecResult {
            stdout: "\n".into(),
            ..created()
        },
        no_server.clone(),
        no_server,
        ExecResult {
            stdout: "\ntmux 3.3a\n".into(),
            ..created()
        },
    ]);
    let error = kill_session_and_verify(&client, &t, "dev")
        .await
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        "tmux list-sessions failed (exit 1): no server running on /tmp/tmux-1000/sock"
    );
    let message = name_the_shell_after_kill(&client, &t, &error, "generic".into()).await;
    assert!(
        message.starts_with(
            "The session may already be gone, but the app cannot read tmux's answer because the \
             host's shell prints empty lines on every SSH command."
        ),
        "{message}"
    );
    assert!(
        message.ends_with(
            "(tmux list-sessions failed (exit 1): no server running on /tmp/tmux-1000/sock)"
        ),
        "{message}"
    );
    assert_eq!(*t.calls.lock().unwrap(), 4);
    assert_eq!(
        t.lines.lock().unwrap().last().map(String::as_str),
        Some(client.version_command().as_str())
    );

    let silent = ScriptedTransport::new(vec![ExecResult {
        stdout: "tmux 3.3a\n".into(),
        ..created()
    }]);
    assert_eq!(
        name_the_shell_after_kill(&client, &silent, &error, "generic".into()).await,
        "generic"
    );
}

/// What is not an unreadable check keeps its message and asks nothing more:
/// a list that was read and still shows the session, a kill command that
/// tmux refused (even with a shell that prints), and a transport failure
/// during the check.
#[tokio::test]
async fn an_end_that_is_not_an_unreadable_check_keeps_its_message() {
    let client = OwnTmuxClient::new(&OwnSocket::new("sock").unwrap());
    let still_running = ScriptedTransport::new(vec![
        created(),
        ExecResult {
            stdout: "\ndev\n".into(),
            ..created()
        },
    ]);
    let listed = kill_session_and_verify(&client, &still_running, "dev")
        .await
        .unwrap_err();
    assert!(listed.to_string().contains("still running"));

    let refused = ScriptedTransport::new(vec![ExecResult {
        utf8_valid: true,
        stdout: "\n".into(),
        stderr: "error connecting to /tmp/tmux-1000/sock (Permission denied)\n".into(),
        code: 1,
    }]);
    let kill_failed = kill_session_and_verify(&client, &refused, "dev")
        .await
        .unwrap_err();
    assert!(kill_failed.to_string().contains("Permission denied"));

    let transport_failure = check_unread(anyhow::Error::new(ExecError {
        phase: ExecPhase::Read,
        reason: ExecReason::Transport,
        submission: Submission::PossiblySubmitted,
    }));
    assert!(transport_failure.downcast_ref::<ExecError>().is_some());

    for (error, t) in [
        (listed, still_running),
        (kill_failed, refused),
        (transport_failure, ScriptedTransport::new(Vec::new())),
    ] {
        let calls = *t.calls.lock().unwrap();
        assert_eq!(
            name_the_shell_after_kill(&client, &t, &error, "generic".into()).await,
            "generic",
            "{error}"
        );
        assert_eq!(*t.calls.lock().unwrap(), calls, "{error}");
    }
}

/// A name without a binding has one of two reasons; each row names its own.
#[test]
fn a_name_list_says_whether_the_tmux_version_or_the_shell_is_the_reason() {
    let rows = |shell_messages: Option<&str>| {
        socket_sessions(
            Ok(SocketListing::Names {
                names: vec!["work".into(), "api".into()],
                shell_messages: shell_messages.map(str::to_string),
            }),
            &[],
            &Default::default(),
            None,
        )
        .sessions
    };
    let shell = rows(Some("stty: no terminal"));
    assert_eq!(
        shell
            .iter()
            .map(|row| row.display_name.as_str())
            .collect::<Vec<_>>(),
        ["work", "api"]
    );
    for row in &shell {
        assert_eq!(row.unverified.as_deref(), Some("shell_output"));
        assert_eq!(row.status, "unknown");
        assert_eq!(
            row.status_reason,
            "the host's shell prints messages on every SSH command (\"stty: no terminal\"); \
             status and history need a shell that stays silent there"
        );
        assert_eq!(row.session_id, None);
    }
    for row in rows(None) {
        assert_eq!(row.unverified.as_deref(), Some("unmeasured_tmux_version"));
        assert_eq!(
            row.status_reason,
            "tmux version is not a measured \
             3.0/3.3a/3.4/3.5a/3.6/3.6a/3.6b/3.7/3.7a/3.7b/3.7c/3.8/3.8a inventory"
        );
    }
    // Only empty lines from the shell: no quote, and the reason names the
    // shell.
    for row in rows(Some("")) {
        assert_eq!(row.unverified.as_deref(), Some("shell_output"));
        assert_eq!(
            row.status_reason,
            "the host's shell prints empty lines on every SSH command; status and history \
             need a shell that stays silent there"
        );
    }
}

/// Only with time left does the message carry the text by which the frontend
/// names the shell as a possible cause; not after the deadline ran out or a
/// cancel.
#[tokio::test]
async fn an_unconfirmed_attach_points_at_the_shell_only_with_time_left() {
    let live = OperationControl::new(Duration::from_secs(5));
    assert_eq!(attach_not_confirmed(&live), ATTACH_NOT_CONFIRMED);

    let cancelled = OperationControl::new(Duration::from_secs(5));
    cancelled.cancel();
    let expired = OperationControl::new(Duration::ZERO);
    for control in [cancelled, expired] {
        let message = attach_not_confirmed(&control);
        assert!(!message.contains(ATTACH_NOT_CONFIRMED), "{message}");
        assert_eq!(
            message,
            "the terminal setup ended before tmux confirmed the attach"
        );
    }
}

#[test]
fn attach_nonces_are_valid_tags_and_all_differ() {
    // The wrapper check accepts only 32 lowercase hex digits; leading zero
    // bits must keep the length, and two opens must not share a tag.
    let seen: std::collections::HashSet<String> = (0..64)
        .map(|_| {
            let nonce = fresh_attach_nonce();
            assert!(
                crate::tmux::attach_confirmation::WrapperStream::new(
                    nonce.clone(),
                    crate::platform::ProcessFacts::Proc
                )
                .is_ok(),
                "invalid tag: {nonce}"
            );
            nonce
        })
        .collect();
    assert_eq!(seen.len(), 64);
}

/// Log file spec 2026-12-19 §3.3: an error gives the log its code, never its
/// message; a `SessionError` kind off its list and plain text give a fixed
/// word.
#[test]
fn a_logged_error_gives_its_code_and_never_its_message() {
    let connect = ConnectError {
        code: "host_unreachable",
        message: "build-box.example.com: connection refused".into(),
    };
    assert_eq!(connect.log_code(), "host_unreachable");
    let operation = OperationErrorDto {
        code: "control_unavailable",
        message: "user@build-box".into(),
        control_generation: 3,
    };
    assert_eq!(operation.log_code(), "control_unavailable");
    for kind in ["duplicate", "outcome_unknown", SHELL_STDOUT, "windows_host"] {
        let error = SessionError {
            kind: kind.into(),
            message: "/home/name".into(),
        };
        assert_eq!(error.log_code(), kind);
    }
    let unknown = SessionError {
        kind: "build-box".into(),
        message: String::new(),
    };
    assert_eq!(unknown.log_code(), "other");
    assert_eq!("C:\\Users\\name".to_string().log_code(), "text");
}
