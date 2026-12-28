//! The commands on a Windows host: psmux through the host shell (host
//! platforms spec 2026-12-12 §3). The functions here run only after
//! `HostConnection::platform` found Windows; the Linux paths never reach
//! them.
//!
//! A Windows session has no numeric binding: psmux runs one server per
//! session, and the pane IDs restart in each one. The list therefore gives
//! no server and no pane, and a terminal opens a session by its name.
use super::inventory::{
    SessionListDto, SessionListItemDto, SocketPollDto, SocketSessionsDto, StatusPollDto,
    StatusPollsDto, StatusRowDto,
};
use super::{operation_error, unconfirmed_operation, AppState, OperationErrorDto, SessionError};
use crate::connection::{CommandTransport, HostConnection};
use crate::status::{apply_cli, parse_agents, SessionStatus, StatusKind};
use crate::tmux::inventory::SessionId;
use crate::winhost::account;
use crate::winhost::path as winpath;
use crate::winhost::psmux;
use crate::winhost::worker::{mutation_unconfirmed, Worker};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;

/// One psmux call at most. A call through the worker took about 0.15 s.
const CALL: Duration = Duration::from_secs(5);
/// `claude agents --json` at most, as on Linux; it took about 0.5 s through
/// the worker. It starts only with `AGENTS_MIN_REMAINING` left and keeps
/// `AGENTS_RESERVE` for the process table.
const AGENTS: Duration = Duration::from_secs(4);
const AGENTS_MIN_REMAINING: Duration = Duration::from_millis(1500);
const AGENTS_RESERVE: Duration = Duration::from_millis(700);
const PROCESSES: Duration = Duration::from_secs(2);
/// `Worker::hear_interrupts` at most. The first call compiles a type, which
/// took 0.4 s, and a later one 20 ms.
const INTERRUPTS: Duration = Duration::from_secs(3);
const WINDOWS_PATH_RULE: &str =
    "path must be an absolute Windows path without control characters, such as C:\\Users\\name";

/// Why a Windows session has no numeric binding.
const BY_NAME: &str = "sessions on a Windows host open by name";

fn error(transport: &CommandTransport, error: &anyhow::Error) -> OperationErrorDto {
    operation_error(transport, error)
}

fn failure(transport: &CommandTransport, code: &'static str, message: String) -> OperationErrorDto {
    OperationErrorDto {
        code,
        message,
        control_generation: transport.generation,
    }
}

/// `program` with `args` through the worker, within `deadline`
/// (`Worker::run`).
async fn run(
    worker: &Worker,
    program: &str,
    args: &[&str],
    deadline: Instant,
    max: Duration,
) -> anyhow::Result<crate::transport::ExecResult> {
    worker.run(program, args, deadline, max).await
}

async fn worker(
    host: &HostConnection,
    transport: &CommandTransport,
    deadline: Instant,
) -> Result<Arc<Worker>, OperationErrorDto> {
    host.worker(transport, deadline)
        .await
        .map_err(|e| error(transport, &e))
}

/// What the host shell found of psmux.
enum Psmux {
    /// A version the app was measured with (`psmux::MEASURED_VERSIONS`).
    Measured(String),
    Untested(String),
    /// `psmux -V` answered without a version; the first line of its answer.
    Unreadable(String),
    Missing,
}

pub(super) const UNSUPPORTED_PSMUX: &str = "unsupported_psmux";

const PSMUX_MISSING: &str = "psmux is not installed on this host, or not on the PATH of its SSH \
     sessions; aidevbridge needs psmux on a Windows host";

impl Psmux {
    /// Only a version problem blocks creating sessions until the next list.
    /// A program missing from PATH may be installed between two requests.
    fn problem_code(&self) -> &'static str {
        match self {
            Psmux::Untested(_) | Psmux::Unreadable(_) => UNSUPPORTED_PSMUX,
            Psmux::Measured(_) | Psmux::Missing => "other",
        }
    }

    /// Why the app does not work with it, or `None`.
    fn problem(&self) -> Option<String> {
        match self {
            Psmux::Measured(_) => None,
            Psmux::Untested(version) => Some(format!(
                "psmux {version} is not tested with aidevbridge yet (tested: {})",
                psmux::MEASURED_VERSIONS.join(", ")
            )),
            Psmux::Unreadable(line) => Some(format!(
                "could not determine the psmux version from \"{line}\""
            )),
            Psmux::Missing => Some(PSMUX_MISSING.into()),
        }
    }
}

async fn psmux_version(worker: &Worker, deadline: Instant) -> anyhow::Result<Psmux> {
    let result = match run(worker, "psmux", &psmux::version_args(), deadline, CALL).await {
        Ok(result) => result,
        Err(e) if crate::winhost::worker::is_missing_program(&e) => return Ok(Psmux::Missing),
        Err(e) => return Err(e),
    };
    Ok(match psmux::parse_version(&result) {
        Some(version) if psmux::MEASURED_VERSIONS.contains(&version.as_str()) => {
            Psmux::Measured(version)
        }
        Some(version) => Psmux::Untested(version),
        None => Psmux::Unreadable(result.stdout.lines().next().unwrap_or("").trim().to_owned()),
    })
}

async fn list_rows(
    worker: &Worker,
    transport: &CommandTransport,
    namespace: &str,
    deadline: Instant,
) -> Result<Vec<psmux::Session>, OperationErrorDto> {
    let result = run(
        worker,
        "psmux",
        &psmux::list_args(namespace),
        deadline,
        CALL,
    )
    .await
    .map_err(|e| error(transport, &e))?;
    if psmux::no_server(&result) {
        return Ok(Vec::new());
    }
    if result.code != 0 {
        return Err(failure(
            transport,
            "other",
            format!(
                "psmux could not list the sessions: {}",
                result.stderr.trim()
            ),
        ));
    }
    psmux::parse_sessions(&result.stdout).map_err(|message| failure(transport, "other", message))
}

/// The status of each session: Claude's own report for the Claude that runs
/// in the session's active pane, found through the process table, as the
/// Linux poll does through `/proc`. `agents_ok` is false when Claude's
/// report or the process table could not be read, or `deadline` left no
/// time for them.
async fn statuses(
    worker: &Worker,
    rows: &[psmux::Session],
    deadline: Instant,
) -> (Vec<SessionStatus>, bool) {
    let base: Vec<SessionStatus> = rows
        .iter()
        .map(|row| SessionStatus {
            session_id: Some(SessionId(row.id)),
            display_name: row.name.clone(),
            kind: if row.pane_dead {
                StatusKind::Ended
            } else {
                StatusKind::Unknown
            },
            reason: if row.pane_dead {
                "the session's program has ended".into()
            } else {
                "no agent source is attached yet".into()
            },
            source: "inventory",
        })
        .collect();
    if rows
        .iter()
        .all(|row| row.pane_dead || row.pane_pid.is_none())
    {
        return (base, true);
    }
    let left = deadline.saturating_duration_since(Instant::now());
    if left < AGENTS_MIN_REMAINING {
        return (base, false);
    }
    let agents = match worker
        .run(
            "claude",
            &["agents", "--json"],
            deadline - AGENTS_RESERVE,
            AGENTS,
        )
        .await
    {
        Ok(result) if result.code == 0 => match parse_agents(&result.stdout) {
            Ok(agents) => agents,
            Err(_) => return (base, false),
        },
        // No Claude on the host is normal; its sessions stay unknown.
        Err(e) if crate::winhost::worker::is_missing_program(&e) => return (base, true),
        _ => return (base, false),
    };
    if agents.is_empty() {
        return (base, true);
    }
    let parents: BTreeMap<u32, u32> = match worker.processes(deadline, PROCESSES).await {
        Ok(processes) => processes.into_iter().map(|p| (p.pid, p.parent)).collect(),
        Err(_) => return (base, false),
    };
    let statuses = base
        .into_iter()
        .zip(rows)
        .map(|(status, row)| apply_cli(status, row.pane_pid, &agents, &parents))
        .collect();
    (statuses, true)
}

/// The session list of a Windows host: the own namespace only. psmux has no
/// default socket of the user's.
pub(super) async fn list_sessions(
    state: &Arc<AppState>,
    host: &HostConnection,
    transport: &CommandTransport,
    deadline: Instant,
) -> Result<SessionListDto, OperationErrorDto> {
    let worker = worker(host, transport, deadline).await?;
    let found = psmux_version(&worker, deadline)
        .await
        .map_err(|e| error(transport, &e))?;
    if let Some(problem) = found.problem() {
        // An empty success would discard the last known sessions and tiles.
        return Err(failure(transport, found.problem_code(), problem));
    }
    let rows = list_rows(&worker, transport, state.own_socket.name(), deadline).await?;
    let (statuses, _) = statuses(&worker, &rows, deadline).await;
    let sessions = rows
        .iter()
        .zip(statuses)
        .map(|(row, status)| SessionListItemDto {
            display_name: row.name.clone(),
            session_id: Some(row.id),
            server_pid: None,
            server_start_time: None,
            window_id: None,
            pane_id: None,
            pane_pid: None,
            unverified: Some(BY_NAME.into()),
            status: status.kind.as_str().into(),
            status_reason: status.reason,
            session_attached: Some(row.attached),
        })
        .collect();
    Ok(SessionListDto {
        own: SocketSessionsDto {
            sessions,
            error: None,
            unsupported_version: None,
        },
        default: None,
    })
}

/// The status poll of a Windows host. A failed list makes only the own
/// sessions stale, as on Linux.
pub(super) async fn poll_sockets(
    state: &Arc<AppState>,
    host: &HostConnection,
    transport: &CommandTransport,
    deadline: Instant,
) -> Result<StatusPollsDto, OperationErrorDto> {
    let worker = worker(host, transport, deadline).await?;
    let own = match list_rows(&worker, transport, state.own_socket.name(), deadline).await {
        Ok(rows) => {
            let (statuses, agents_ok) = statuses(&worker, &rows, deadline).await;
            SocketPollDto {
                poll: Some(StatusPollDto {
                    complete: true,
                    server_pid: None,
                    server_start_time: None,
                    sessions: rows
                        .iter()
                        .zip(statuses)
                        .map(|(row, status)| StatusRowDto {
                            session_id: row.id,
                            status: status.kind.as_str().into(),
                            status_reason: status.reason,
                        })
                        .collect(),
                    agents_ok,
                    titles_ok: true,
                }),
                error: None,
            }
        }
        Err(error) => SocketPollDto {
            poll: None,
            error: Some(error),
        },
    };
    Ok(StatusPollsDto { own, default: None })
}

/// Creates a session in `cwd` on a Windows host and returns its name.
/// `wanted` is a name the user chose; `None` gives a generated one.
pub(super) async fn create_session(
    state: &Arc<AppState>,
    host: &HostConnection,
    transport: &CommandTransport,
    cwd: &str,
    wanted: Option<String>,
    deadline: Instant,
) -> Result<String, SessionError> {
    if !winpath::is_absolute(cwd) {
        return Err(SessionError::other(WINDOWS_PATH_RULE));
    }
    let cwd = &winpath::native(cwd);
    let worker = worker(host, transport, deadline)
        .await
        .map_err(|e| SessionError::other(e.message))?;
    // psmux starts a session in the profile folder when `-c` names a folder
    // that does not exist, without an error (measured with psmux 3.4.0).
    let folder = worker
        .folders(cwd, false, deadline)
        .await
        .map_err(|e| SessionError::other(e.to_string()))?;
    if let Err(problem) = crate::remote::dirs::parse(&folder) {
        return Err(SessionError::other(match problem {
            crate::remote::dirs::ListError::NotFound => "the working directory does not exist",
            crate::remote::dirs::ListError::NotADirectory => {
                "the working directory is not a folder"
            }
            crate::remote::dirs::ListError::PermissionDenied => {
                "the working directory cannot be opened: permission denied"
            }
            crate::remote::dirs::ListError::Failed => "the working directory could not be read",
        }));
    }
    let found = psmux_version(&worker, deadline)
        .await
        .map_err(|e| SessionError::operation(transport, &e))?;
    if let Some(problem) = found.problem() {
        return Err(SessionError {
            kind: found.problem_code().into(),
            message: problem,
        });
    }
    let namespace = state.own_socket.name();
    let name = match wanted {
        Some(name) => {
            if !psmux::name_is_acceptable(&name) {
                return Err(SessionError::other(format!(
                    "{}, and may not start with '-': {name:?}",
                    crate::tmux::SESSION_NAME_RULE
                )));
            }
            name
        }
        None => crate::tmux::new_session_name(&mut rand::rng()),
    };
    let target = psmux::target(&name);
    let exists = run(
        &worker,
        "psmux",
        &psmux::has_session_args(namespace, &target),
        deadline,
        CALL,
    )
    .await
    .map_err(|e| SessionError::operation(transport, &e))?;
    if exists.code == 0 {
        return Err(SessionError::duplicate(format!(
            "a session named {name:?} exists already"
        )));
    }
    // A host that refuses this still gets its session, in which Ctrl+C then
    // ends no program (psmux 3.4.0 over SSH). So does one that takes longer:
    // giving up here leaves the worker usable, while its own time limit
    // would not. It does one request after the other, so what it still
    // finishes counts for this session.
    let _ = tokio::time::timeout(INTERRUPTS, worker.hear_interrupts(deadline)).await;
    let unconfirmed = |message: &str| SessionError {
        kind: "outcome_unknown".into(),
        message: unconfirmed_operation(message),
    };
    let created = run(
        &worker,
        "psmux",
        &psmux::new_session_args(namespace, &name, cwd),
        deadline,
        CALL,
    )
    .await
    .map_err(|e| {
        if mutation_unconfirmed(&e) {
            unconfirmed(&e.to_string())
        } else {
            SessionError::operation(transport, &e)
        }
    })?;
    if psmux::parse_created(&created).is_none() {
        if created.code == 0 {
            return Err(unconfirmed("psmux did not return a readable session ID."));
        }
        return Err(SessionError::other(format!(
            "psmux could not create the session: {}",
            created.stderr.trim()
        )));
    }
    let history = crate::settings::default_history().to_string();
    for args in psmux::session_options(namespace, &target, &history) {
        // An option that fails leaves a session that works, with a status
        // line or the alternate screen; the session is not undone for it.
        let _ = run(&worker, "psmux", &args, deadline, CALL).await;
    }
    Ok(name)
}

/// Ends a session on a Windows host. A session that is gone already counts
/// as ended.
pub(super) async fn kill_session(
    state: &Arc<AppState>,
    host: &HostConnection,
    transport: &CommandTransport,
    session: &str,
    deadline: Instant,
) -> Result<(), String> {
    let worker = worker(host, transport, deadline)
        .await
        .map_err(|e| e.message)?;
    let namespace = state.own_socket.name();
    let target = psmux::target(session);
    let result = run(
        &worker,
        "psmux",
        &psmux::kill_args(namespace, &target),
        deadline,
        CALL,
    )
    .await
    .map_err(|e| {
        if mutation_unconfirmed(&e) {
            unconfirmed_operation(e)
        } else {
            e.to_string()
        }
    })?;
    if result.code == 0 || psmux::session_absent(&result) {
        return Ok(());
    }
    Err(format!(
        "psmux could not end the session: {}",
        result.stderr.trim()
    ))
}

/// The terminal's command line for `session`. The app set the session's
/// options when it created it (`create_session`); setting them again at each
/// open would append to `terminal-overrides` every time.
pub(super) fn attach_line(state: &AppState, session: &str) -> Result<String, String> {
    psmux::attach_line(state.own_socket.name(), session).ok_or_else(|| {
        format!(
            "{}, and may not start with '-'",
            crate::tmux::SESSION_NAME_RULE
        )
    })
}

/// The folders in `path` on a Windows host: the drives for the tree's root,
/// the profile folder for an empty path. The same filter and order as on a
/// POSIX host: no names with a leading dot unless `include_hidden`, sorted
/// without regard to case.
pub(super) async fn list_directories(
    host: &HostConnection,
    transport: &CommandTransport,
    path: &str,
    include_hidden: bool,
    deadline: Instant,
) -> Result<crate::remote::dirs::Listing, String> {
    let answer = if path == winpath::ROOT {
        let worker = worker(host, transport, deadline)
            .await
            .map_err(|e| e.message)?;
        worker.drives(deadline).await
    } else if path.is_empty() || winpath::is_absolute(path) {
        let worker = worker(host, transport, deadline)
            .await
            .map_err(|e| e.message)?;
        worker
            .folders(&winpath::native(path), include_hidden, deadline)
            .await
    } else {
        return Err(WINDOWS_PATH_RULE.into());
    }
    .map_err(|e| e.to_string())?;
    let mut listing = crate::remote::dirs::parse(&answer).map_err(|e| e.to_string())?;
    if !include_hidden {
        listing.entries.retain(|e| !e.starts_with('.'));
    }
    listing.entries.sort_by_key(|e| e.to_lowercase());
    Ok(listing)
}

/// Creates exactly one folder `name` in `parent` on a Windows host and
/// returns its path, as `create_directory_over` does on a POSIX host. A
/// request whose answer did not come back is `outcome_unknown`.
pub(super) async fn create_directory(
    host: &HostConnection,
    transport: &CommandTransport,
    parent: &str,
    name: &str,
    deadline: Instant,
) -> Result<String, String> {
    if !winpath::is_absolute(parent) {
        return Err(WINDOWS_PATH_RULE.into());
    }
    if let Some(problem) = winpath::folder_name_problem(name) {
        return Err(problem.into());
    }
    let parent = winpath::native(parent);
    let worker = worker(host, transport, deadline)
        .await
        .map_err(|e| e.message)?;
    match worker.make_folder(&parent, name, deadline).await {
        Ok(answer) => {
            crate::remote::dirs::parse_create(&answer).map_err(|e| e.to_string())?;
            Ok(winpath::child(&parent, name))
        }
        Err(e) if crate::winhost::worker::is_no_answer(&e) => {
            Err(crate::remote::dirs::CreateError::OutcomeUnknown.to_string())
        }
        Err(e) => Err(e.to_string()),
    }
}

/// The integrity level of the account's login (`winhost::account`). A
/// missing `whoami` counts as unreadable.
async fn integrity(worker: &Worker, deadline: Instant) -> anyhow::Result<account::Integrity> {
    match run(worker, "whoami", &account::WHOAMI_ARGS, deadline, CALL).await {
        Ok(result) => Ok(account::parse(&result)),
        Err(e) if crate::winhost::worker::is_missing_program(&e) => {
            Ok(account::Integrity::Unreadable)
        }
        Err(e) => Err(e),
    }
}

/// The host check of a Windows host: the system passes, and psmux and the
/// account's rights take the place of the tool probes, which need a POSIX
/// shell. Only psmux can block. An account with administrator rights, or
/// rights that cannot be read, gets a warning and works (spec §5).
pub(super) async fn preflight(
    host: &HostConnection,
    transport: &CommandTransport,
    deadline: Instant,
) -> Result<super::PreflightReportDto, String> {
    let worker = worker(host, transport, deadline)
        .await
        .map_err(|e| e.message)?;
    let found = psmux_version(&worker, deadline)
        .await
        .map_err(|e| e.to_string())?;
    let rights = integrity(&worker, deadline)
        .await
        .map_err(|e| e.to_string())?;
    let blocking_problem = found.problem();
    let psmux_ok = blocking_problem.is_none();
    let warning = rights.problem().map(String::from);
    let account_ok = warning.is_none();
    let psmux_version = match found {
        Psmux::Measured(version) | Psmux::Untested(version) => Some(version),
        Psmux::Unreadable(_) | Psmux::Missing => None,
    };
    Ok(super::PreflightReportDto {
        platform: crate::platform::HostPlatform::Windows,
        platform_ok: true,
        tools_checked: false,
        tmux_version: None,
        tmux_ok: false,
        has_base64: false,
        socket_dir_writable: false,
        psmux_ok,
        psmux_version,
        account_ok,
        blocking_problem,
        warning,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::{LoggedError, REFRESH_SESSION_LIST};
    use crate::connection::tests::{Fixture, PROGRAM_OUTPUT_FAILED, PROGRAM_TIMEOUT};

    const VERSION: &str = "tmux 3.4.0\npsmux 3.4.0 (build)\n";

    #[tokio::test]
    async fn an_unknown_psmux_version_fails_the_list_and_blocks_creation() {
        let fixture = Fixture::start(2, false, false, false).await;
        let host = fixture.connect().await.unwrap();
        let state = Arc::new(AppState::with_own_socket("hermetic_socket".into()));
        let deadline = Instant::now() + Duration::from_secs(8);
        let commands = host.command(deadline);
        for answer in ["psmux 9.9.9\n", "unexpected version output\n"] {
            fixture.script_worker(&[("psmux -V", 0, answer), ("op:folders", 0, "OK C:/work\n")]);
            let list = list_sessions(&state, &host, &commands, deadline)
                .await
                .unwrap_err();
            assert_eq!(list.code, UNSUPPORTED_PSMUX);
            let create = create_session(&state, &host, &commands, "C:/work", None, deadline)
                .await
                .unwrap_err();
            assert_eq!(create.kind, UNSUPPORTED_PSMUX);
            assert_eq!(create.log_code(), UNSUPPORTED_PSMUX);
            assert_eq!(create.message, list.message);
        }
        let requests = fixture.worker_requests();
        assert!(
            requests.iter().all(|(program, args)| {
                program == "op:folders" || (program == "psmux" && args.contains("-V"))
            }),
            "{requests:?}"
        );
        host.dispose().await;
        fixture.finish(2).await;
    }

    #[tokio::test]
    async fn unconfirmed_changes_ask_for_a_refresh_and_never_repeat_the_request() {
        let fixture = Fixture::start(2, false, false, false).await;
        let host = fixture.connect().await.unwrap();
        let state = Arc::new(AppState::with_own_socket("hermetic_socket".into()));
        let deadline = Instant::now() + Duration::from_secs(8);
        let commands = host.command(deadline);
        for (code, answer) in [
            (PROGRAM_TIMEOUT, ""),
            (PROGRAM_OUTPUT_FAILED, ""),
            (0, "missing ID"),
        ] {
            fixture.script_worker(&[
                ("op:folders", 0, "OK C:/work\n"),
                ("op:interrupts", 0, "True"),
                ("psmux -V", 0, VERSION),
                ("psmux has-session", 1, ""),
                ("psmux new-session", code, answer),
            ]);
            let error = create_session(&state, &host, &commands, "C:/work", None, deadline)
                .await
                .unwrap_err();
            assert_eq!(error.kind, "outcome_unknown");
            assert!(error.message.contains(REFRESH_SESSION_LIST), "{error:?}");
        }
        fixture.script_worker(&[("psmux kill-session", PROGRAM_TIMEOUT, "")]);
        let error = kill_session(&state, &host, &commands, "work", deadline)
            .await
            .unwrap_err();
        assert!(error.contains(REFRESH_SESSION_LIST), "{error}");
        let requests = fixture.worker_requests();
        let count = |command: &str| {
            requests
                .iter()
                .filter(|(_, args)| args.contains(command))
                .count()
        };
        assert_eq!(count("new-session"), 3);
        assert_eq!(count("kill-session"), 1);
        assert_eq!(count("set-option"), 0);

        // A timeout during a read-only check happens before submission.
        fixture.script_worker(&[
            ("op:folders", 0, "OK C:/work\n"),
            ("psmux -V", PROGRAM_TIMEOUT, ""),
        ]);
        let error = create_session(&state, &host, &commands, "C:/work", None, deadline)
            .await
            .unwrap_err();
        assert_eq!(error.kind, "other");
        assert!(!error.message.contains(REFRESH_SESSION_LIST));
        host.dispose().await;
        fixture.finish(2).await;
    }
}
