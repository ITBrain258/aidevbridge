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
use super::{operation_error, AppState, OperationErrorDto, SessionError};
use crate::connection::{CommandTransport, HostConnection};
use crate::status::{apply_cli, parse_agents, SessionStatus, StatusKind};
use crate::tmux::inventory::SessionId;
use crate::winhost::psmux;
use crate::winhost::worker::Worker;
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;

/// One psmux call. A call through the worker takes about 0.15 s.
const CALL: Duration = Duration::from_secs(5);
/// `claude agents --json` took about 0.5 s through the worker.
const AGENTS: Duration = Duration::from_secs(4);
const PROCESSES: Duration = Duration::from_secs(4);

/// Why a Windows session has no numeric binding.
const BY_NAME: &str = "sessions on a Windows host open by name";

/// A Windows path the app accepts as a working directory: a drive letter
/// with a separator, or a UNC share, and no control characters.
pub fn is_absolute_path(path: &str) -> bool {
    if path.chars().any(char::is_control) {
        return false;
    }
    let bytes = path.as_bytes();
    let drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/');
    let unc = path.starts_with("\\\\")
        && path[2..]
            .split('\\')
            .filter(|part| !part.is_empty())
            .count()
            >= 2;
    drive || unc
}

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

async fn worker(
    host: &HostConnection,
    transport: &CommandTransport,
    deadline: Instant,
) -> Result<Arc<Worker>, OperationErrorDto> {
    host.worker(transport, deadline)
        .await
        .map_err(|e| error(transport, &e))
}

/// psmux's version, or the reason the app does not work with it.
async fn checked_version(
    worker: &Worker,
    transport: &CommandTransport,
) -> Result<Result<(), String>, OperationErrorDto> {
    let result = worker
        .run("psmux", &psmux::version_args(), CALL)
        .await
        .map_err(|e| {
            failure(
                transport,
                "psmux_missing",
                format!("psmux is needed on a Windows host: {e}"),
            )
        })?;
    Ok(match psmux::parse_version(&result) {
        Some(version) if psmux::MEASURED_VERSIONS.contains(&version.as_str()) => Ok(()),
        Some(version) => Err(format!("psmux {version}")),
        None => Err(result.stdout.lines().next().unwrap_or("").trim().to_owned()),
    })
}

async fn list_rows(
    worker: &Worker,
    transport: &CommandTransport,
    namespace: &str,
) -> Result<Vec<psmux::Session>, OperationErrorDto> {
    let result = worker
        .run("psmux", &psmux::list_args(namespace), CALL)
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
/// report or the process table could not be read.
async fn statuses(worker: &Worker, rows: &[psmux::Session]) -> (Vec<SessionStatus>, bool) {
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
    let agents = match worker.run("claude", &["agents", "--json"], AGENTS).await {
        Ok(result) if result.code == 0 => match parse_agents(&result.stdout) {
            Ok(agents) => agents,
            Err(_) => return (base, false),
        },
        // No Claude on the host is normal; its sessions stay unknown.
        Err(e) if e.to_string().contains("not found") => return (base, true),
        _ => return (base, false),
    };
    if agents.is_empty() {
        return (base, true);
    }
    let parents: BTreeMap<u32, u32> = match worker.processes(PROCESSES).await {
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
    if let Err(version) = checked_version(&worker, transport).await? {
        return Ok(SessionListDto {
            own: SocketSessionsDto {
                sessions: Vec::new(),
                error: None,
                unsupported_version: Some(version),
            },
            default: None,
        });
    }
    let rows = list_rows(&worker, transport, state.own_socket.name()).await?;
    let (statuses, _) = statuses(&worker, &rows).await;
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
    let own = match list_rows(&worker, transport, state.own_socket.name()).await {
        Ok(rows) => {
            let (statuses, agents_ok) = statuses(&worker, &rows).await;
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
    if !is_absolute_path(cwd) {
        return Err(SessionError::other(
            "working directory must be an absolute Windows path, such as C:\\Users\\name\\work",
        ));
    }
    let worker = worker(host, transport, deadline)
        .await
        .map_err(|e| SessionError::other(e.message))?;
    match checked_version(&worker, transport).await {
        Ok(Ok(())) => {}
        Ok(Err(version)) => {
            return Err(SessionError::other(format!(
                "aidevbridge was not tested with {version} yet"
            )))
        }
        Err(e) => return Err(SessionError::other(e.message)),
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
    let exists = worker
        .run("psmux", &psmux::has_session_args(namespace, &target), CALL)
        .await
        .map_err(|e| SessionError::operation(transport, &e))?;
    if exists.code == 0 {
        return Err(SessionError::duplicate(format!(
            "a session named {name:?} exists already"
        )));
    }
    let created = worker
        .run(
            "psmux",
            &psmux::new_session_args(namespace, &name, cwd),
            CALL,
        )
        .await
        .map_err(|e| SessionError::operation(transport, &e))?;
    if psmux::parse_created(&created).is_none() {
        return Err(SessionError::other(format!(
            "psmux could not create the session: {}",
            created.stderr.trim()
        )));
    }
    let history = crate::settings::default_history().to_string();
    for args in psmux::session_options(namespace, &target, &history) {
        // An option that fails leaves a session that works, with a status
        // line or the alternate screen; the session is not undone for it.
        let _ = worker.run("psmux", &args, CALL).await;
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
    let result = worker
        .run("psmux", &psmux::kill_args(namespace, &target), CALL)
        .await
        .map_err(|e| e.to_string())?;
    if result.code == 0 || psmux::session_absent(&result) {
        return Ok(());
    }
    Err(format!(
        "psmux could not end the session: {}",
        result.stderr.trim()
    ))
}

/// The options a terminal needs, for a session the app did not create, and
/// the terminal's command line. `None` when the name cannot go on a line
/// the host's shell reads.
pub(super) async fn prepare_attach(
    state: &Arc<AppState>,
    host: &HostConnection,
    transport: &CommandTransport,
    session: &str,
    deadline: Instant,
) -> Result<String, String> {
    let namespace = state.own_socket.name();
    let line = psmux::attach_line(namespace, session).ok_or_else(|| {
        format!(
            "{}, and may not start with '-'",
            crate::tmux::SESSION_NAME_RULE
        )
    })?;
    let worker = worker(host, transport, deadline)
        .await
        .map_err(|e| e.message)?;
    let target = psmux::target(session);
    let history = crate::settings::default_history().to_string();
    for args in psmux::session_options(namespace, &target, &history) {
        let _ = worker.run("psmux", &args, CALL).await;
    }
    Ok(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_paths_need_a_drive_or_a_share() {
        for good in [
            "C:\\",
            "C:\\Users\\u\\work",
            "d:/src",
            "\\\\server\\share",
            "\\\\server\\share\\dir",
            "C:\\Program Files\\x",
        ] {
            assert!(is_absolute_path(good), "{good}");
        }
        for bad in [
            "",
            "work",
            "C:",
            "C:work",
            "/home/u",
            "\\\\server",
            "\\\\server\\",
            "C:\\a\nb",
            "C:\\a\u{1b}b",
        ] {
            assert!(!is_absolute_path(bad), "{bad}");
        }
    }
}
