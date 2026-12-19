//! The session list and the status poll for the sidebar, and the directory
//! picker and "New folder" of the session dialog. Part of the `commands`
//! module; the wrapper rule from its head applies here too.

use super::*;

// ---------------------------------------------------------------------
// Session list for the sidebar.
// ---------------------------------------------------------------------

/// One row of the session list.
///
/// The list shows ALL sessions on the socket on purpose, not only those this
/// app run created: a session that survived an app restart must stay
/// findable.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct SessionListItemDto {
    pub display_name: String,
    pub session_id: Option<u32>,
    pub server_pid: Option<u32>,
    pub server_start_time: Option<u64>,
    pub window_id: Option<u32>,
    pub pane_id: Option<u32>,
    pub pane_pid: Option<u32>,
    pub unverified: Option<String>,
    pub status: String,
    pub status_reason: String,
    /// Attached clients according to the inventory (`#{session_attached}`);
    /// `None` without an inventory. For the hint on the window size when a
    /// session of the default socket opens (default socket spec 2026-10-25
    /// §10, item 2).
    pub session_attached: Option<u32>,
}

/// One row of the slim status poll: numeric identity only, no names.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct StatusRowDto {
    pub session_id: u32,
    pub status: String,
    pub status_reason: String,
}

/// `complete` is true only for one complete numeric inventory of one tmux
/// server, or for a default socket on which provably no server runs; only
/// then may the frontend treat an absent session as ended. An unmeasured tmux
/// version answers `complete: false` without rows.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct StatusPollDto {
    pub complete: bool,
    pub server_pid: Option<u32>,
    pub server_start_time: Option<u64>,
    pub sessions: Vec<StatusRowDto>,
    /// `false` when the claude command was skipped or failed without an
    /// answer; any answer counts, exit code 127 too. When claude names
    /// agents, the same holds for the read of their parent processes.
    pub agents_ok: bool,
    /// `false` when the title command was skipped or failed without an
    /// answer; any answer counts.
    pub titles_ok: bool,
}

/// DTO row for one numerically observed session. `window_id`, `pane_id` and
/// `pane_pid` are published only where the confirmed open (W/J) can
/// register; without them the frontend opens by name. tmux 3.0 reports no
/// `client_flags` (measured J lines), so its confirmation would retry until
/// it fails. Kill and status stay bound to server plus session id.
pub(super) fn session_list_item(
    session: crate::tmux::client::ListedSessionObservation,
    status: crate::status::SessionStatus,
    version: MeasuredVersion,
    session_attached: Option<u32>,
) -> SessionListItemDto {
    // Exhaustive on purpose: a newly measured version needs its own decision.
    let confirmable = match version {
        MeasuredVersion::V3_0 => false,
        MeasuredVersion::V3_3A
        | MeasuredVersion::V3_4
        | MeasuredVersion::V3_5A
        | MeasuredVersion::V3_6
        | MeasuredVersion::V3_6A
        | MeasuredVersion::V3_6B
        | MeasuredVersion::V3_7
        | MeasuredVersion::V3_7A
        | MeasuredVersion::V3_7B
        | MeasuredVersion::V3_7C
        | MeasuredVersion::V3_8
        | MeasuredVersion::V3_8A => true,
    };
    match session.binding {
        Ok(bound) => SessionListItemDto {
            display_name: session.display_name,
            session_id: Some(session.session_id.0),
            server_pid: Some(bound.selected.server.pid),
            server_start_time: Some(bound.selected.server.start_time),
            window_id: confirmable.then_some(bound.selected.window_id.0),
            pane_id: confirmable.then_some(bound.selected.pane_id.0),
            pane_pid: confirmable.then_some(bound.selected.pane_pid),
            unverified: None,
            status: status.kind.as_str().into(),
            status_reason: status.reason,
            session_attached,
        },
        Err(reason) => SessionListItemDto {
            display_name: session.display_name,
            session_id: Some(session.session_id.0),
            server_pid: None,
            server_start_time: None,
            window_id: None,
            pane_id: None,
            pane_pid: None,
            unverified: Some(reason.to_string()),
            status: status.kind.as_str().into(),
            status_reason: status.reason,
            session_attached,
        },
    }
}

/// The result of `list_sessions`, per socket (default socket spec 2026-10-25
/// §6.2): an error on one socket leaves the list of the other standing.
#[derive(Debug, Clone, serde::Serialize)]
pub struct SessionListDto {
    pub own: SocketSessionsDto,
    /// `None` when the default socket was not asked for (the host's switch
    /// is off): then the app does not read it at all.
    pub default: Option<SocketSessionsDto>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct SocketSessionsDto {
    pub sessions: Vec<SessionListItemDto>,
    /// Set when this socket could not be read.
    pub error: Option<OperationErrorDto>,
    /// The version of a running server the app does not attach to (default
    /// socket only); `sessions` is then empty.
    pub unsupported_version: Option<String>,
}

/// What a socket gave for the list, before the shared claude read supplies
/// the status.
pub(super) enum SocketListing {
    Observed {
        observed: crate::tmux::client::SessionListObservation,
        titles: std::collections::BTreeMap<PaneId, crate::status::title::PaneDetails>,
    },
    /// Own socket without the strict list: names only. `shell_messages`
    /// holds the shell's line when the shell is the reason
    /// (`VersionAnswer::ShellMessages`); otherwise the reason is an
    /// unmeasured tmux version.
    Names {
        names: Vec<String>,
        shell_messages: Option<String>,
    },
    /// No server: an empty list, not an error.
    Empty,
    /// Default socket whose server runs a version the app does not attach to
    /// there (`MeasuredVersion::supports_default_socket`).
    Unsupported(String),
}

/// The reason of a row listed by name because its tmux version is not
/// measured; it names every measured version.
pub(super) fn unmeasured_version_reason() -> String {
    let names: Vec<&str> = MeasuredVersion::ALL.iter().map(|v| v.name()).collect();
    format!(
        "tmux version is not a measured {} inventory",
        names.join("/")
    )
}

/// What the answer to `tmux -V` allows the session list.
/// `MeasuredVersion::from_response` counts only the exact answer of a
/// measured version; this type adds WHY an answer is not exact. Without it, a
/// shell startup file that prints on every SSH command (`~/.bashrc` before
/// its check for an interactive shell, `~/.zshenv`) would look like an
/// unmeasured tmux version, and its lines would show as sessions in the list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum VersionAnswer {
    /// The exact answer of a measured version: the strict list.
    Measured(MeasuredVersion),
    /// Exactly the line `tmux …` of an unmeasured version, no text at all on
    /// standard output, or an answer with a non-zero exit code: names only.
    Unmeasured,
    /// Exactly the line `tmux …`, plus text on standard error (such as `stty`
    /// without a terminal); it carries the first line of that text. The names
    /// stay exact, the strict framing does not. Empty when the shell prints
    /// only empty lines next to the `tmux` line, on standard output or
    /// standard error: the names stay exact then too.
    ShellMessages(String),
    /// Standard output holds anything other than exactly one line `tmux …`;
    /// it carries the first line that is not a `tmux` line, or else the first
    /// line. The shell's text cannot be told apart from session names: there
    /// is no list.
    ShellOutput(String),
}

impl VersionAnswer {
    pub(super) fn from_response(result: &crate::transport::ExecResult) -> Self {
        if let Some(version) = MeasuredVersion::from_response(result) {
            return Self::Measured(version);
        }
        if result.code != 0 {
            return Self::Unmeasured;
        }
        let lines: Vec<&str> = result
            .stdout
            .lines()
            .filter(|line| !line.trim().is_empty())
            .collect();
        let is_version = |line: &&str| line.starts_with("tmux ");
        match lines.as_slice() {
            // No text on standard output: nothing of the shell's that a
            // message could quote. Names only.
            [] => Self::Unmeasured,
            [line] if is_version(line) => match crate::preflight::shell_line(&result.stderr) {
                Some(message) => Self::ShellMessages(message),
                // Empty lines before or after it, or only empty lines on
                // standard error, come from the shell, not from tmux. As an
                // unmeasured version, every session would name tmux as the
                // reason.
                None if result.stdout.lines().count() > 1 || !result.stderr.is_empty() => {
                    Self::ShellMessages(String::new())
                }
                None => Self::Unmeasured,
            },
            lines => {
                let foreign = lines.iter().find(|line| !is_version(line));
                let quoted = foreign.or(lines.first()).copied().unwrap_or_default();
                Self::ShellOutput(crate::preflight::shell_line(quoted).unwrap_or_default())
            }
        }
    }
}

/// ` (it starts with "…")`, or nothing when the line is empty: it had no
/// printable character.
fn shell_line_note(line: &str) -> String {
    match line.is_empty() {
        true => String::new(),
        false => format!(" (it starts with \"{line}\")"),
    }
}

/// Code of a list that does not exist because the host's shell prints text
/// on standard output. A session that tmux creates there has an unreadable
/// confirmation (`session_binding::parse_created`), and no list would show
/// it. The frontend therefore blocks "New session".
pub const SHELL_STDOUT: &str = "shell_stdout";

/// Code for messages of the shell on standard error: the error of a list
/// that failed because of them, and the `unverified` reason of each row of a
/// names-only list. The confirmation of a new session fails there too, but
/// the list shows the session by its name. On an empty host, creating is the
/// only way to a first session; nothing is blocked.
const SHELL_MESSAGES: &str = "shell_output";

/// Code of the `unverified` reason of each row of a names-only list whose
/// tmux is not a measured version.
const UNMEASURED_VERSION: &str = "unmeasured_tmux_version";

/// Code of a list that does not exist because the host runs Windows; the
/// frontend blocks "New session" on it too.
pub const WINDOWS_HOST: &str = "windows_host";

const WINDOWS_POSIX_LINE: &str =
    "this is a Windows host: the app reaches it through psmux, and this command has no way there";

/// The error of a tmux or POSIX line on a Windows host, or `None`.
fn platform_error(
    transport: &CommandTransport,
    platform: crate::platform::HostPlatform,
) -> Option<OperationErrorDto> {
    use crate::platform::HostPlatform;
    match platform {
        // Every command of a Windows host goes to `commands::windows` before
        // the gate; a tmux or POSIX line reaching it is a mistake of the
        // app, refused here all the same.
        HostPlatform::Windows => Some(OperationErrorDto {
            code: WINDOWS_HOST,
            message: WINDOWS_POSIX_LINE.to_string(),
            control_generation: transport.generation,
        }),
        // A macOS host takes the tmux paths, with `platform::MACOS_PATH` in
        // front of each line (`CommandTransport`).
        HostPlatform::MacOs
        | HostPlatform::Linux
        | HostPlatform::Wsl
        | HostPlatform::OtherUnix
        | HostPlatform::Unknown => None,
    }
}

/// Finds the host's system, once per connection (`HostConnection::platform`),
/// before any POSIX line goes out (host platforms spec 2026-12-12 §4.3): a
/// Windows host is refused, and on macOS each later line gets
/// `platform::MACOS_PATH` in front. A failed probe fails the caller like any
/// failed command.
pub(super) async fn platform_gate(
    host: &crate::connection::HostConnection,
    transport: &CommandTransport,
) -> Result<(), OperationErrorDto> {
    let platform = host
        .platform(transport)
        .await
        .map_err(|error| operation_error(transport, &error))?;
    match platform_error(transport, platform) {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

/// Whether the host runs Windows, found as in `platform_gate`. The commands
/// of a Windows host go to `commands::windows` instead of the tmux paths.
pub(super) async fn is_windows(
    host: &crate::connection::HostConnection,
    transport: &CommandTransport,
) -> Result<bool, OperationErrorDto> {
    let platform = host
        .platform(transport)
        .await
        .map_err(|error| operation_error(transport, &error))?;
    Ok(platform == crate::platform::HostPlatform::Windows)
}

/// The list of a socket does not exist because the host's shell prints into
/// the answers. `detail` is the raw text of a failed command and goes at the
/// end, for "Details" and "Copy diagnostics".
fn shell_output_error(
    transport: &CommandTransport,
    code: &'static str,
    line: &str,
    detail: Option<&anyhow::Error>,
) -> OperationErrorDto {
    let noise = match code {
        SHELL_STDOUT => ShellNoise::Text(line.to_string()),
        _ => ShellNoise::Messages(line.to_string()),
    };
    OperationErrorDto {
        code,
        message: shell_output_message(&noise, detail),
        control_generation: transport.generation,
    }
}

/// What the host's shell prints on every SSH command, as `VersionAnswer`
/// found it. Each variant carries the first quotable line, or nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum ShellNoise {
    /// Text on standard output (`VersionAnswer::ShellOutput`).
    Text(String),
    /// Messages on standard error, or only empty lines on either output
    /// (`VersionAnswer::ShellMessages`); empty when no line had text.
    Messages(String),
}

impl ShellNoise {
    pub(super) fn of(answer: &VersionAnswer) -> Option<Self> {
        match answer {
            VersionAnswer::ShellOutput(line) => Some(Self::Text(line.clone())),
            VersionAnswer::ShellMessages(line) => Some(Self::Messages(line.clone())),
            VersionAnswer::Measured(_) | VersionAnswer::Unmeasured => None,
        }
    }

    /// "The host's shell …", completed: what it prints, and the quoted line.
    fn prints(&self) -> String {
        match self {
            Self::Text(line) => {
                format!("prints text on every SSH command{}", shell_line_note(line))
            }
            Self::Messages(line) if line.is_empty() => {
                "prints empty lines on every SSH command".into()
            }
            Self::Messages(line) => {
                format!(
                    "prints messages on every SSH command{}",
                    shell_line_note(line)
                )
            }
        }
    }
}

pub(super) fn shell_output_message(noise: &ShellNoise, detail: Option<&anyhow::Error>) -> String {
    let mut message = format!(
        "The host's shell {}, so the app cannot read exact answers. {}",
        noise.prints(),
        crate::preflight::SHELL_OUTPUT_REMEDY
    );
    if let Some(detail) = detail {
        message.push_str(&format!(" ({detail})"));
    }
    message
}

/// What a mutation, whose check the shell's output made unreadable, did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Unconfirmed {
    /// tmux answered the create with exit 0, so the session exists.
    Created,
    /// The check after an end could not read tmux's answer.
    Ended,
}

/// A create or an end whose check failed because the shell's output framed
/// tmux's answer. On a real host the mutation itself took effect every time;
/// only the check could not read it. Status and history stay off on such a
/// host, so the message names the shell instead of only "may have taken
/// effect". `detail` is the raw failure, for "Copy diagnostics".
pub(super) fn unconfirmed_by_shell_message(
    outcome: Unconfirmed,
    noise: &ShellNoise,
    detail: &anyhow::Error,
) -> String {
    let cannot_read = format!(
        "the app cannot read tmux's answer because the host's shell {}",
        noise.prints()
    );
    // The end's message follows "Couldn't confirm that the session … ended:"
    // in the frontend (`session.killFailed`), so it does not say "ended" again.
    let opening = match outcome {
        Unconfirmed::Created => format!("The session was probably created, but {cannot_read}."),
        Unconfirmed::Ended => format!("The session may already be gone, but {cannot_read}."),
    };
    format!(
        "{opening} {} Status and history need a shell that prints nothing on SSH commands. {} \
         ({detail})",
        super::REFRESH_SESSION_LIST,
        crate::preflight::SHELL_OUTPUT_REMEDY
    )
}

/// The reason on each row of a list that has only names because of the
/// shell's messages (tooltip on "Unknown").
fn shell_messages_reason(line: &str) -> String {
    match line.is_empty() {
        // Only empty lines, on either output (`VersionAnswer::ShellMessages`).
        true => "the host's shell prints empty lines on every SSH command; status and history \
                 need a shell that stays silent there"
            .into(),
        false => format!(
            "the host's shell prints messages on every SSH command (\"{line}\"); status and \
             history need a shell that stays silent there"
        ),
    }
}

pub async fn list_sessions_impl(
    state: &Arc<AppState>,
    host_id: String,
) -> Result<Vec<SessionListItemDto>, OperationErrorDto> {
    let listed = list_sockets_impl(state, host_id, false).await?;
    match listed.own.error {
        Some(error) => Err(error),
        None => Ok(listed.own.sessions),
    }
}

/// Reads the own socket and, when asked for, the default socket; the own
/// first, both under the same deadline: `SESSION_WALK_TIMEOUT` for all of it,
/// at most 15 s for each single command. A missing host, a `tmux -V` that
/// gets no answer and shell text on standard output fail the whole call; an
/// error on one socket fails only that socket.
pub async fn list_sockets_impl(
    state: &Arc<AppState>,
    host_id: String,
    include_default: bool,
) -> Result<SessionListDto, OperationErrorDto> {
    let deadline = tokio::time::Instant::now() + SESSION_WALK_TIMEOUT;
    // Only a finished connection counts; `ready_host` releases the `hosts`
    // lock before the first `await`.
    let host = state
        .ready_host(&host_id)
        .ok_or_else(|| OperationErrorDto {
            code: "host_unavailable",
            message: "host not connected".into(),
            control_generation: 0,
        })?;
    let transport = host.command(deadline);
    // The system before anything of tmux (host platforms spec 2026-12-12
    // §4.3): on Windows every `remote::build` line fails on the missing
    // `base64`, and on macOS each line needs `platform::MACOS_PATH` in front.
    // A failed probe fails the list like a failed version command below.
    if is_windows(&host, &transport).await? {
        return super::windows::list_sessions(state, &host, &transport, deadline).await;
    }
    platform_gate(&host, &transport).await?;
    // Only an answer decides whether the version is measured. If the command
    // itself fails (no free exec slot at a start with many tiles, the
    // deadline, the transport), the whole list fails with that reason, and
    // the next list reads again. As "unmeasured", the own sessions would lose
    // binding and history until then, under a misleading reason.
    let answer = match transport
        .exec_with_deadline(
            &TmuxClient::new(&state.own_tmux_socket()).version_command(),
            COMMAND_TIMEOUT,
        )
        .await
    {
        Ok(result) => VersionAnswer::from_response(&result),
        Err(error) => return Err(operation_error(&transport, &error)),
    };
    let (installed, shell_messages) = match answer {
        VersionAnswer::Measured(version) => (Some(version), None),
        VersionAnswer::Unmeasured => (None, None),
        VersionAnswer::ShellMessages(line) => (None, Some(line)),
        VersionAnswer::ShellOutput(line) => {
            return Err(shell_output_error(&transport, SHELL_STDOUT, &line, None))
        }
    };
    let observed = |listing: &Result<SocketListing, OperationErrorDto>| {
        matches!(listing, Ok(SocketListing::Observed { .. }))
    };
    let own = list_own_socket(
        state,
        &transport,
        installed,
        shell_messages.as_deref(),
        deadline,
    )
    .await;
    // claude right after the own socket: a slow default socket then cannot
    // use up the time the own sessions need for their status (default
    // socket spec 2026-10-25 §6.3, the own socket first).
    let mut agents = None;
    if observed(&own) {
        agents = Some(read_claude_agents(&transport, transport.process_facts(), deadline).await);
    }
    let default = match (include_default, &shell_messages) {
        (false, _) => None,
        // The default socket needs the strict framing, and with the shell's
        // messages on standard error it would fail on every answer. The
        // socket is then not read at all and names the same reason.
        (true, Some(line)) => Some(Err(shell_output_error(
            &transport,
            SHELL_MESSAGES,
            line,
            None,
        ))),
        (true, None) => Some(list_default_socket(state, &transport, installed, deadline).await),
    };
    if agents.is_none() && default.as_ref().is_some_and(observed) {
        agents = Some(read_claude_agents(&transport, transport.process_facts(), deadline).await);
    }
    let (agents, parents, _, claude_failure) = agents.unwrap_or_default();
    let claude_failure = claude_failure.as_deref();
    Ok(SessionListDto {
        own: socket_sessions(own, &agents, &parents, claude_failure),
        default: default.map(|listing| socket_sessions(listing, &agents, &parents, claude_failure)),
    })
}

// `state.own_socket` and NOT the per-host `HostEntry.tmux_socket`:
// `create_session_impl` creates sessions on `state.own_socket` too. A
// different choice here would list ANOTHER socket than the one the sessions
// live on: the list would stay empty, and nobody would see why.
//
// The default socket spec 2026-10-25 §2 leaves `HostEntry.tmux_socket`
// unread everywhere. A change would have to switch every command at once,
// not this list alone.
async fn list_own_socket(
    state: &Arc<AppState>,
    transport: &CommandTransport,
    installed: Option<MeasuredVersion>,
    shell_messages: Option<&str>,
    deadline: tokio::time::Instant,
) -> Result<SocketListing, OperationErrorDto> {
    let socket = state.own_tmux_socket();
    let client = TmuxClient::new(&socket);
    match installed {
        Some(version) => observed_listing(&client, &socket, transport, version, deadline).await,
        None => client
            .list_session_names(transport)
            .await
            .map(|names| SocketListing::Names {
                names,
                shell_messages: shell_messages.map(str::to_string),
            })
            .map_err(|e| match shell_messages {
                // tmux answered, but unreadably: the names list, too,
                // recognizes "no server" only by the exact standard error. A
                // transport error keeps its own reason.
                Some(line) if e.downcast_ref::<ExecError>().is_none() => {
                    shell_output_error(transport, SHELL_MESSAGES, line, Some(&e))
                }
                _ => operation_error(transport, &e),
            }),
    }
}

/// The default socket, with the version of its running server. If the app
/// does not support that server version on the default socket
/// (`MeasuredVersion::supports_default_socket`), it does not attach and only
/// names the version (default socket spec 2026-10-25 §6.2).
async fn list_default_socket(
    state: &Arc<AppState>,
    transport: &CommandTransport,
    installed: Option<MeasuredVersion>,
    deadline: tokio::time::Instant,
) -> Result<SocketListing, OperationErrorDto> {
    let socket = state.default_socket.clone();
    let client = TmuxClient::new(&socket);
    let version = match client.server_version(transport, installed, deadline).await {
        Ok(Some(version)) => version,
        Ok(None) => return Ok(SocketListing::Empty),
        Err(error) => return Err(operation_error(transport, &error)),
    };
    match MeasuredVersion::from_server_version(&version).filter(|v| v.supports_default_socket()) {
        Some(measured) => observed_listing(&client, &socket, transport, measured, deadline).await,
        None => Ok(SocketListing::Unsupported(version)),
    }
}

async fn observed_listing(
    client: &TmuxClient,
    socket: &TmuxSocket,
    transport: &CommandTransport,
    version: MeasuredVersion,
    deadline: tokio::time::Instant,
) -> Result<SocketListing, OperationErrorDto> {
    let observed = match client.observe_sessions(transport, version, deadline).await {
        Ok(observed) => observed,
        // No server means no sessions: a fresh host, a rebooted VM or the
        // last session ended.
        Err(error) if error.is::<ServerAbsent>() => return Ok(SocketListing::Empty),
        Err(error) => return Err(operation_error(transport, &error)),
    };
    let (titles, _) = read_pane_details(
        transport,
        socket,
        &crate::status::listed_title_panes(&observed.sessions),
        transport.process_facts(),
        deadline,
    )
    .await;
    Ok(SocketListing::Observed { observed, titles })
}

pub(super) fn socket_sessions(
    listing: Result<SocketListing, OperationErrorDto>,
    agents: &[crate::status::AgentRow],
    parents: &std::collections::BTreeMap<u32, u32>,
    claude_failure: Option<&str>,
) -> SocketSessionsDto {
    let mut dto = SocketSessionsDto {
        sessions: Vec::new(),
        error: None,
        unsupported_version: None,
    };
    match listing {
        Err(error) => dto.error = Some(error),
        Ok(SocketListing::Empty) => {}
        Ok(SocketListing::Unsupported(version)) => dto.unsupported_version = Some(version),
        Ok(SocketListing::Names {
            names,
            shell_messages,
        }) => {
            let (unverified, reason) = match &shell_messages {
                Some(line) => (SHELL_MESSAGES, shell_messages_reason(line)),
                None => (UNMEASURED_VERSION, unmeasured_version_reason()),
            };
            dto.sessions = names
                .into_iter()
                .map(|display_name| SessionListItemDto {
                    display_name,
                    session_id: None,
                    server_pid: None,
                    server_start_time: None,
                    window_id: None,
                    pane_id: None,
                    pane_pid: None,
                    unverified: Some(unverified.into()),
                    status: "unknown".into(),
                    status_reason: reason.clone(),
                    session_attached: None,
                })
                .collect();
        }
        Ok(SocketListing::Observed { observed, titles }) => {
            let version = observed.version;
            dto.sessions = observed
                .sessions
                .into_iter()
                .map(|session| {
                    let status = crate::status::listed_status(
                        &session,
                        &observed.inventory,
                        agents,
                        parents,
                        &titles,
                        claude_failure,
                    );
                    let attached = observed
                        .inventory
                        .panes
                        .iter()
                        .find(|pane| pane.session_id == session.session_id)
                        .map(|pane| pane.session_attached);
                    session_list_item(session, status, version, attached)
                })
                .collect();
        }
    }
    dto
}

#[tauri::command]
/// The list per socket (default socket spec 2026-10-25 §6.2). It reads the
/// default socket only when the frontend asks for it: the frontend applies
/// the host's switch.
pub async fn list_sessions(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    include_default: Option<bool>,
) -> Result<SessionListDto, OperationErrorDto> {
    let log_host = host_id.clone();
    let result = list_sockets_impl(state.inner(), host_id, include_default.unwrap_or(false)).await;
    if let Ok(list) = &result {
        log_session_list(&log_host, list);
    }
    logged("list_sessions", Some(&log_host), result)
}

/// What a list that succeeded still tells the log file (log file spec
/// 2026-12-19 §3.3): a socket that could not be read, and a socket whose
/// sessions are listed by name only, with the code the frontend gets.
fn log_session_list(host: &str, list: &SessionListDto) {
    for (socket, dto) in [("own", Some(&list.own)), ("default", list.default.as_ref())] {
        let Some(dto) = dto else {
            continue;
        };
        if let Some(error) = &dto.error {
            log_socket_failed("list_sessions", host, socket, error);
        }
        let unverified = if dto.unsupported_version.is_some() {
            Some("unsupported_version")
        } else {
            dto.sessions
                .first()
                .and_then(|session| session.unverified.as_deref())
                .and_then(|reason| {
                    [SHELL_MESSAGES, UNMEASURED_VERSION]
                        .into_iter()
                        .find(|code| *code == reason)
                })
        };
        if let Some(code) = unverified {
            crate::event_log::event(
                "sessions_unverified",
                Some(host),
                &[("socket", socket), ("code", code)],
            );
        }
    }
}

fn log_socket_failed(
    command: &'static str,
    host: &str,
    socket: &'static str,
    error: &OperationErrorDto,
) {
    crate::event_log::event(
        "socket_failed",
        Some(host),
        &[
            ("command", command),
            ("socket", socket),
            ("code", error.code),
        ],
    );
}

/// MVP spec §4.1: the poll has five seconds, channel setup included.
pub(super) const STATUS_POLL_TIMEOUT: Duration = Duration::from_secs(5);

// Optional reads start only with enough time left: if a deadline runs out in
// the middle of a channel open and the open's answer is still missing 2 s
// later, the transport aborts the control connection
// (`owned_operations.rs`, the Open step).
const OPTIONAL_READ_MIN_REMAINING: Duration = Duration::from_millis(500);
const CLAUDE_MIN_REMAINING: Duration = Duration::from_millis(1500);
/// Left over after `claude agents --json` for the parent processes.
const CLAUDE_RESERVE: Duration = Duration::from_millis(700);

/// Read-only Claude status: `claude agents --json` (at most 4 s, only with at
/// least 1.5 s left, keeping 700 ms) and, only for the pids it names, their
/// parents from /proc (at most 1 s, only with at least 500 ms left), all
/// within `deadline`. The `bool` is `false` when claude was skipped or
/// failed without an answer. When claude names agents, binding them to a
/// pane needs the parents too: if their read is skipped or fails without an
/// answer, the `bool` is `false` as well. Any answer counts, whatever its
/// exit code. An error here means "no agent source", never a failed list.
///
/// The last field says why claude gave no list although it answered: an
/// exit code other than 0, or an answer that is not agent JSON, each with the
/// first line of claude's standard error (`with_claude_stderr`). Only a pane
/// in which, by its program path, Claude runs shows this reason
/// (`status::explain_claude_failure`).
async fn read_claude_agents(
    transport: &dyn Transport,
    facts: crate::platform::ProcessFacts,
    deadline: tokio::time::Instant,
) -> ClaudeAgents {
    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    if remaining < CLAUDE_MIN_REMAINING {
        return (Vec::new(), Default::default(), false, None);
    }
    let cli_timeout = Duration::from_secs(4).min(remaining.saturating_sub(CLAUDE_RESERVE));
    let (agents, failure) = match transport
        .exec_with_deadline(&crate::status::agents_command(), cli_timeout)
        .await
    {
        Ok(result) if result.code == 0 => match crate::status::parse_agents(&result.stdout) {
            Ok(agents) => (agents, None),
            Err(_) => (
                Vec::new(),
                Some(with_claude_stderr(
                    CLAUDE_UNREADABLE.to_string(),
                    &result.stderr,
                )),
            ),
        },
        Ok(result) => (
            Vec::new(),
            Some(with_claude_stderr(
                claude_exit_reason(result.code),
                &result.stderr,
            )),
        ),
        Err(_) => return (Vec::new(), Default::default(), false, None),
    };
    let pids: Vec<u32> = agents.iter().map(|row| row.pid).collect();
    let Some(command) = crate::status::parents_command(&pids, facts) else {
        return (agents, Default::default(), true, failure);
    };
    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    if remaining < OPTIONAL_READ_MIN_REMAINING {
        return (agents, Default::default(), false, failure);
    }
    match transport
        .exec_with_deadline(&command, Duration::from_secs(1).min(remaining))
        .await
    {
        Ok(result) if result.code == 0 => {
            let parents = crate::status::parse_parents(&result.stdout);
            (agents, parents, true, failure)
        }
        Ok(_) => (agents, Default::default(), true, failure),
        Err(_) => (agents, Default::default(), false, failure),
    }
}

/// The agents, their parent processes, whether the source answered, and the
/// reason when claude answered but gave no list.
type ClaudeAgents = (
    Vec<crate::status::AgentRow>,
    std::collections::BTreeMap<u32, u32>,
    bool,
    Option<String>,
);

/// The reason when `claude agents --json` exits with 0 but gives no agent
/// JSON.
const CLAUDE_UNREADABLE: &str = "claude agents --json gave an answer the app cannot read";

/// The reason for an exit code other than 0. 127 means the shell did not find
/// `claude`, not in `~/.local/bin` either (`status::agents_command`).
fn claude_exit_reason(code: u32) -> String {
    if code == 127 {
        "claude agents --json: claude was not found for SSH commands (exit 127)".into()
    } else {
        format!("claude agents --json failed (exit {code})")
    }
}

/// `reason`, followed by the first line of claude's standard error, which
/// often says why (such as a missing login). The line is cut as by
/// `preflight::shell_line`: it comes from the host and must neither break the
/// reason nor grow without limit.
fn with_claude_stderr(reason: String, stderr: &str) -> String {
    match crate::preflight::shell_line(stderr) {
        Some(line) => format!("{reason}: {line}"),
        None => reason,
    }
}

/// Titles and program names of the panes (at most 1 s, only with at least
/// 500 ms left, within `deadline`). The `bool` is `false` when the read was
/// skipped or failed without an answer; any answer counts, whatever its exit
/// code. Without a pane there is nothing to read, and that is no failure. An
/// error here means "no title source", never a failed list or poll.
async fn read_pane_details(
    transport: &dyn Transport,
    socket: &TmuxSocket,
    panes: &[(crate::tmux::inventory::PaneId, u32)],
    facts: crate::platform::ProcessFacts,
    deadline: tokio::time::Instant,
) -> (
    std::collections::BTreeMap<crate::tmux::inventory::PaneId, crate::status::title::PaneDetails>,
    bool,
) {
    let Some(command) = crate::status::title::details_command(socket, panes, facts) else {
        return (Default::default(), true);
    };
    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    if remaining < OPTIONAL_READ_MIN_REMAINING {
        return (Default::default(), false);
    }
    match transport
        .exec_with_deadline(&command, Duration::from_secs(1).min(remaining))
        .await
    {
        Ok(result) if result.code == 0 => {
            (crate::status::title::parse_details(&result.stdout), true)
        }
        Ok(_) => (Default::default(), true),
        Err(_) => (Default::default(), false),
    }
}

/// The status per socket (default socket spec 2026-10-25 §6.3).
#[derive(Debug, Clone, serde::Serialize)]
pub struct StatusPollsDto {
    pub own: SocketPollDto,
    /// `None` when the default socket was not asked for (the host's switch
    /// is off).
    pub default: Option<SocketPollDto>,
}

/// One socket of the poll: its result or its error. An error makes only the
/// sessions of this socket stale.
#[derive(Debug, Clone, serde::Serialize)]
pub struct SocketPollDto {
    pub poll: Option<StatusPollDto>,
    pub error: Option<OperationErrorDto>,
}

pub(super) struct SocketsPoll {
    pub(super) own: anyhow::Result<StatusPollDto>,
    pub(super) default: Option<anyhow::Result<StatusPollDto>>,
}

/// The inventory and titles of one socket; `inventory` is `None` when no
/// server provably runs on the default socket.
struct PolledSocket {
    inventory: Option<crate::tmux::inventory::InventorySnapshot>,
    titles: std::collections::BTreeMap<PaneId, crate::status::title::PaneDetails>,
    titles_ok: bool,
}

/// Only the own socket: for the tests of the poll.
#[cfg(test)]
pub(super) async fn poll_status_with(
    transport: &dyn Transport,
    socket: &TmuxSocket,
    deadline: tokio::time::Instant,
) -> anyhow::Result<StatusPollDto> {
    poll_sockets_with(
        transport,
        socket,
        None,
        crate::platform::ProcessFacts::Proc,
        deadline,
    )
    .await?
    .own
}

/// The slim status poll: `tmux -V`, one complete numeric inventory, the
/// active panes' titles, the Claude CLI and, only for its pids, /proc -- five
/// commands for any number of sessions on the own socket. It neither names
/// nor lists sessions; membership and display names stay with
/// `list_sessions`. Each session is judged by its active pane
/// (`status::statuses_from_inventory`).
///
/// Reads one inventory and the titles of its panes per socket, the default
/// socket next to the own one; `claude agents --json` and the parent
/// processes only once, because they bind by PID (default socket spec
/// 2026-10-25 §6.3). For the own socket, the order of the calls is the same
/// as without the default socket.
///
/// The frame of the inventory query follows the `tmux` in `PATH`; every
/// measured version from 3.3a on shares it. Which sessions of the default socket the app
/// binds is decided by the list, from the version of the running server.
pub(super) async fn poll_sockets_with(
    transport: &dyn Transport,
    own: &TmuxSocket,
    default: Option<&TmuxSocket>,
    facts: crate::platform::ProcessFacts,
    deadline: tokio::time::Instant,
) -> anyhow::Result<SocketsPoll> {
    let remaining = || deadline.saturating_duration_since(tokio::time::Instant::now());
    let version = transport
        .exec_with_deadline(&TmuxClient::new(own).version_command(), remaining())
        .await?;
    let Some(version) = MeasuredVersion::from_response(&version) else {
        // Neither titles nor claude were read.
        let unmeasured = || {
            Ok(StatusPollDto {
                complete: false,
                server_pid: None,
                server_start_time: None,
                sessions: Vec::new(),
                agents_ok: false,
                titles_ok: false,
            })
        };
        return Ok(SocketsPoll {
            own: unmeasured(),
            default: default.map(|_| unmeasured()),
        });
    };
    let observed = |polled: &anyhow::Result<PolledSocket>| {
        polled
            .as_ref()
            .is_ok_and(|polled| polled.inventory.is_some())
    };
    // claude right after the own socket. The default socket runs alongside,
    // on channels of its own on the same connection: its reads lengthen the
    // poll not by their own duration, only by what they take beyond the own
    // socket and claude together (default socket spec 2026-10-25 §6.3). One
    // after the other, they cost 0.5 s more per poll
    // (messung-2026-10-25-m31-abnahme.md).
    let own_branch = async {
        let polled = poll_socket(transport, own, version, facts, deadline).await;
        let agents = if observed(&polled) {
            Some(read_claude_agents(transport, facts, deadline).await)
        } else {
            None
        };
        (polled, agents)
    };
    let default_branch = async {
        match default {
            Some(socket) => Some(poll_socket(transport, socket, version, facts, deadline).await),
            None => None,
        }
    };
    let ((own_polled, mut agents), default_polled) = tokio::join!(own_branch, default_branch);
    if agents.is_none() && default_polled.as_ref().is_some_and(observed) {
        agents = Some(read_claude_agents(transport, facts, deadline).await);
    }
    let (agents, parents, agents_ok, claude_failure) = agents.unwrap_or_default();
    let rows = |polled: anyhow::Result<PolledSocket>| {
        polled.map(|polled| {
            status_poll(
                polled,
                &agents,
                &parents,
                agents_ok,
                claude_failure.as_deref(),
            )
        })
    };
    Ok(SocketsPoll {
        own: rows(own_polled),
        default: default_polled.map(rows),
    })
}

async fn poll_socket(
    transport: &dyn Transport,
    socket: &TmuxSocket,
    version: MeasuredVersion,
    facts: crate::platform::ProcessFacts,
    deadline: tokio::time::Instant,
) -> anyhow::Result<PolledSocket> {
    let remaining = || deadline.saturating_duration_since(tokio::time::Instant::now());
    let client = TmuxClient::new(socket);
    let query = client.inventory_query(version)?;
    let result = transport
        .exec_with_deadline(&query.command(), remaining())
        .await?;
    if !result.utf8_valid {
        anyhow::bail!("tmux inventory is not valid UTF-8");
    }
    // Anything but a complete snapshot (including a NoServer the named
    // socket cannot prove) is a failed poll, never an empty inventory. On the
    // default socket a missing server is proven like in the list, by tmux
    // naming the predicted path, and is a complete, empty result.
    let inventory = match query.classify(&result) {
        InventoryOutcome::Snapshot(inventory) => inventory,
        _ if socket.kind() == SocketKind::Default
            && client
                .server_proven_absent(transport, version, &result, deadline)
                .await? =>
        {
            return Ok(PolledSocket {
                inventory: None,
                titles: Default::default(),
                titles_ok: true,
            });
        }
        _ => anyhow::bail!("tmux inventory is not a complete snapshot"),
    };
    let (titles, titles_ok) = read_pane_details(
        transport,
        socket,
        &crate::status::title_panes(&inventory),
        facts,
        deadline,
    )
    .await;
    Ok(PolledSocket {
        inventory: Some(inventory),
        titles,
        titles_ok,
    })
}

fn status_poll(
    polled: PolledSocket,
    agents: &[crate::status::AgentRow],
    parents: &std::collections::BTreeMap<u32, u32>,
    agents_ok: bool,
    claude_failure: Option<&str>,
) -> StatusPollDto {
    let Some(inventory) = polled.inventory else {
        return StatusPollDto {
            complete: true,
            server_pid: None,
            server_start_time: None,
            sessions: Vec::new(),
            agents_ok,
            titles_ok: polled.titles_ok,
        };
    };
    StatusPollDto {
        complete: true,
        server_pid: Some(inventory.server.pid),
        server_start_time: Some(inventory.server.start_time),
        sessions: crate::status::statuses_from_inventory(
            &inventory,
            agents,
            parents,
            &polled.titles,
            claude_failure,
        )
        .into_iter()
        .map(|row| StatusRowDto {
            session_id: row.session_id.0,
            status: row.kind.as_str().into(),
            status_reason: row.reason,
        })
        .collect(),
        agents_ok,
        titles_ok: polled.titles_ok,
    }
}

pub async fn poll_sockets_impl(
    state: &Arc<AppState>,
    host_id: String,
    include_default: bool,
) -> Result<StatusPollsDto, OperationErrorDto> {
    let deadline = tokio::time::Instant::now() + STATUS_POLL_TIMEOUT;
    // Same lookup as `list_sockets_impl`: the control connection only.
    let host = state
        .ready_host(&host_id)
        .ok_or_else(|| OperationErrorDto {
            code: "host_unavailable",
            message: "host not connected".into(),
            control_generation: 0,
        })?;
    let transport = host.command(deadline);
    // As in the list: the system before the first tmux line. The frontend
    // marks the status stale on an error and keeps the list's code.
    if is_windows(&host, &transport).await? {
        return super::windows::poll_sockets(state, &host, &transport, deadline).await;
    }
    platform_gate(&host, &transport).await?;
    let default_socket = include_default.then(|| state.default_socket.clone());
    let polled = poll_sockets_with(
        &transport,
        &state.own_tmux_socket(),
        default_socket.as_ref(),
        transport.process_facts(),
        deadline,
    )
    .await
    .map_err(|e| operation_error(&transport, &e))?;
    let socket = |result: anyhow::Result<StatusPollDto>| match result {
        Ok(poll) => SocketPollDto {
            poll: Some(poll),
            error: None,
        },
        Err(error) => SocketPollDto {
            poll: None,
            error: Some(operation_error(&transport, &error)),
        },
    };
    Ok(StatusPollsDto {
        own: socket(polled.own),
        default: polled.default.map(socket),
    })
}

#[tauri::command]
/// The status per socket (default socket spec 2026-10-25 §6.3); the default
/// socket, as with `list_sessions`, only when asked for.
pub async fn poll_status(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    include_default: Option<bool>,
) -> Result<StatusPollsDto, OperationErrorDto> {
    let log_host = host_id.clone();
    let result = poll_sockets_impl(state.inner(), host_id, include_default.unwrap_or(false)).await;
    if let Ok(polls) = &result {
        for (socket, dto) in [
            ("own", Some(&polls.own)),
            ("default", polls.default.as_ref()),
        ] {
            if let Some(error) = dto.and_then(|dto| dto.error.as_ref()) {
                log_socket_failed("poll_status", &log_host, socket, error);
            }
        }
    }
    logged("poll_status", Some(&log_host), result)
}

// ---------------------------------------------------------------------
// Directory picker: one level of subdirectories for the tree in the
// session dialog.
// ---------------------------------------------------------------------

/// A level that was read, as the WebView gets it.
///
/// A type of its own next to `remote::dirs::Listing`: that one is the parse
/// type of the remote script and should not become the IPC interface because
/// someone adds a `Serialize` to it. The same relation as `HostSpecDto` to
/// `HostSpec`.
#[derive(serde::Serialize)]
pub struct DirectoryListingDto {
    /// The absolute path as the host reports it (`pwd` after `cd`). For an
    /// empty request it is the login user's home directory.
    pub path: String,
    /// Only the NAMES of the entries, not their paths.
    pub entries: Vec<String>,
}

/// Lists the subdirectories of ONE level below `path`.
///
/// Nothing recursive: each level is an SSH call of its own, because the path
/// lies on the remote machine and nothing local can help.
pub async fn list_directories_impl(
    state: &Arc<AppState>,
    host_id: String,
    path: String,
    include_hidden: bool,
) -> Result<crate::remote::dirs::Listing, String> {
    let deadline = tokio::time::Instant::now() + COMMAND_TIMEOUT;
    // BEFORE the host lookup, as in `create_session_impl`: the error branch
    // stays reachable without a connection. The one exception, on purpose,
    // is the EMPTY path: it is the dedicated case "home directory of the
    // login user" (`script()`'s `[ -n "${d}" ] || d=$HOME`) and the only way
    // the frontend asks for it (`request("")` in `directory-tree.ts`). It has
    // no control character and nothing to interpolate, so it is no danger to
    // `remote::build`. Every OTHER path that is not absolute or holds a
    // control character is refused.
    //
    // A Windows path passes here and is refused below unless the host runs
    // Windows.
    const PATH_RULE: &str = "path must be an absolute path without control characters";
    let posix_path = path.is_empty() || is_acceptable_remote_path(&path);
    if !posix_path && !crate::winhost::path::is_absolute(&path) {
        return Err(PATH_RULE.into());
    }

    let host = state
        .ready_host(&host_id)
        .ok_or_else(|| "host not connected".to_string())?;

    let transport = host.command(deadline);
    if is_windows(&host, &transport)
        .await
        .map_err(|error| error.message)?
    {
        return super::windows::list_directories(
            &host,
            &transport,
            &path,
            include_hidden,
            deadline,
        )
        .await;
    }
    if !posix_path {
        return Err(PATH_RULE.into());
    }
    // `sh -c <script> sh <path>`: `$0` becomes `sh`, `$1` the path. Both go
    // through `remote::build` as arguments of their own, base64-encoded.
    let line = crate::remote::build(&["sh", "-c", crate::remote::dirs::script(), "sh", &path]);
    platform_gate(&host, &transport)
        .await
        .map_err(|error| error.message)?;
    let r = transport.exec(&line).await.map_err(|e| e.to_string())?;

    let mut listing = crate::remote::dirs::parse(&r.stdout).map_err(|e| e.to_string())?;
    // The filter runs HERE, not in the script: the remote command stays
    // constant and testable on its own, and toggling hidden entries sends the
    // same command.
    if !include_hidden {
        listing.entries.retain(|e| !e.starts_with('.'));
    }
    // Case-insensitive, so that `Repo` and `repo` stand together: a list in
    // ASCII order looks randomly sorted.
    listing.entries.sort_by_key(|e| e.to_lowercase());
    Ok(listing)
}

#[tauri::command]
pub async fn list_directories(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
    include_hidden: bool,
) -> Result<DirectoryListingDto, String> {
    let log_host = host_id.clone();
    let result = async move {
        let listing = list_directories_impl(state.inner(), host_id, path, include_hidden).await?;
        Ok(DirectoryListingDto {
            path: listing.path,
            entries: listing.entries,
        })
    }
    .await;
    logged("list_directories", Some(&log_host), result)
}

// ---------------------------------------------------------------------
// Creating a folder: "New folder" in the tree of the session dialog
// (session dialog spec 2026-12-06 §2).
// ---------------------------------------------------------------------

/// The created folder, as the WebView gets it.
#[derive(Debug, serde::Serialize)]
pub struct DirectoryCreatedDto {
    /// The path of the new folder, computed from parent and name as in the
    /// tree (`remote::dirs::child_path`). The dialog selects it; the host
    /// names no path, it only answers `OK`.
    pub path: String,
}

/// Checks the parent and the name and returns the trimmed name.
///
/// The name is trimmed at both ends like a session name in
/// `create_session_impl`: a stray space at the end would make a folder that
/// looks like its neighbour without the space in every list.
///
/// The parent must be an absolute path. The empty path, which
/// `list_directories` reads as "home directory", does not count here: the
/// dialog knows the resolved path of every row, and a folder is not created
/// in a place that only the host decides.
fn checked_new_directory<'a>(parent: &str, name: &'a str) -> Result<&'a str, String> {
    if !is_acceptable_remote_path(parent) {
        return Err("parent must be an absolute path without control characters".into());
    }
    let name = name.trim();
    if let Some(problem) = crate::remote::dirs::folder_name_problem(name) {
        return Err(problem.into());
    }
    Ok(name)
}

/// Creates `name` in `parent` and returns the path of the new folder.
///
/// One call, no retry: `exec_mutation`, because the call changes the host.
/// If it may have gone out without an answer coming back, the app does not
/// know whether the folder came to be. That is then `outcome_unknown`, not
/// the prose of the transport error; the dialog reads the parent again
/// afterwards. An error where nothing went out keeps its prose.
///
/// Unlike `create_session_impl`, this path does not first ask whether the
/// account's shell prints text of its own: a second `mkdir` creates nothing
/// second, it answers `exists`. Such text makes the answer unreadable and
/// also ends in `outcome_unknown`.
pub(super) async fn create_directory_over(
    transport: &impl Transport,
    parent: &str,
    name: &str,
) -> Result<String, String> {
    // `sh -c <script> sh <parent> <name>`: `$0` becomes `sh`, `$1` the
    // parent, `$2` the name. All of them go through `remote::build` as
    // arguments of their own, base64-encoded.
    let line = crate::remote::build(&[
        "sh",
        "-c",
        crate::remote::dirs::create_script(),
        "sh",
        parent,
        name,
    ]);
    match transport.exec_mutation(&line).await {
        Ok(result) => {
            crate::remote::dirs::parse_create(&result.stdout).map_err(|e| e.to_string())?;
            Ok(crate::remote::dirs::child_path(parent, name))
        }
        Err(error) => {
            let possibly_submitted = error.downcast_ref::<ExecError>().is_some_and(|error| {
                error.submission
                    == crate::transport::operation_control::Submission::PossiblySubmitted
            });
            Err(if possibly_submitted {
                crate::remote::dirs::CreateError::OutcomeUnknown.to_string()
            } else {
                error.to_string()
            })
        }
    }
}

/// Creates exactly ONE folder, one level below `parent`.
pub async fn create_directory_impl(
    state: &Arc<AppState>,
    host_id: String,
    parent: String,
    name: String,
) -> Result<String, String> {
    let deadline = tokio::time::Instant::now() + COMMAND_TIMEOUT;
    // BEFORE the host lookup, as in `list_directories_impl`: the rule holds
    // for every way to this command, and its error branch stays reachable
    // without a connection. A Windows parent is checked by the Windows rules
    // once the host is known to run Windows.
    let windows_parent = crate::winhost::path::is_absolute(&parent);
    let posix_name = if windows_parent {
        None
    } else {
        Some(checked_new_directory(&parent, &name)?)
    };

    let host = state
        .ready_host(&host_id)
        .ok_or_else(|| "host not connected".to_string())?;
    let transport = host.command(deadline);
    if is_windows(&host, &transport)
        .await
        .map_err(|error| error.message)?
    {
        return super::windows::create_directory(&host, &transport, &parent, name.trim(), deadline)
            .await;
    }
    let name = match posix_name {
        Some(name) => name,
        None => checked_new_directory(&parent, &name)?,
    };
    platform_gate(&host, &transport)
        .await
        .map_err(|error| error.message)?;
    create_directory_over(&transport, &parent, name).await
}

#[tauri::command]
pub async fn create_directory(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    parent: String,
    name: String,
) -> Result<DirectoryCreatedDto, String> {
    let log_host = host_id.clone();
    let result = async move {
        let path = create_directory_impl(state.inner(), host_id, parent, name).await?;
        Ok(DirectoryCreatedDto { path })
    }
    .await;
    logged("create_directory", Some(&log_host), result)
}
