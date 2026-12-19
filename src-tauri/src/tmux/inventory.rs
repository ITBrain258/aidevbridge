//! Read-only numeric inventory basis for the measured tmux versions.
//!
//! This module neither polls nor owns the session list. A Snapshot is complete
//! numeric evidence; only an identity-aware consumer can infer from it the end
//! of a previously bound object. Transport errors stay outside this
//! classifier.

use crate::{remote, transport::ExecResult};
use std::collections::{BTreeMap, BTreeSet};

pub const MAX_INVENTORY_BYTES: usize = 256 * 1024;

/// The enum, its list [`MeasuredVersion::ALL`] and [`MeasuredVersion::name`]
/// come from one list, so that a version added to the enum cannot be left
/// out of the list and silently never be recognized.
macro_rules! measured_versions {
    ($($variant:ident => $name:literal,)+) => {
        /// A tmux version whose exact `tmux -V` answer was measured. 3.5a,
        /// 3.6a, 3.6b, 3.7 to 3.7c, 3.8 and 3.8a are upstream builds
        /// (messung-2026-12-19-tmux-newest.md, messung-2026-12-13-tmux38.md).
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        pub enum MeasuredVersion {
            $($variant,)+
        }

        impl MeasuredVersion {
            /// Every measured version, in release order.
            pub const ALL: [Self; [$(stringify!($variant),)+].len()] = [$(Self::$variant,)+];

            /// The version as `tmux -V` prints it after `tmux ` and as the
            /// server gives `#{version}`.
            pub fn name(self) -> &'static str {
                match self {
                    $(Self::$variant => $name,)+
                }
            }
        }
    };
}

measured_versions! {
    V3_0 => "3.0",
    V3_3A => "3.3a",
    V3_4 => "3.4",
    V3_5A => "3.5a",
    V3_6 => "3.6",
    V3_6A => "3.6a",
    V3_6B => "3.6b",
    V3_7 => "3.7",
    V3_7A => "3.7a",
    V3_7B => "3.7b",
    V3_7C => "3.7c",
    V3_8 => "3.8",
    V3_8A => "3.8a",
}

impl MeasuredVersion {
    /// The version of a running server from `#{version}` (without `tmux `),
    /// as strict as [`Self::from_response`].
    pub fn from_server_version(text: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|version| version.name() == text)
    }

    /// Whether the app attaches on the default socket of a server of this
    /// version (standard-socket spec 2026-10-25 §6.2): only where binding,
    /// confirmation and the guard with `-E` are measured. 3.4 only after a
    /// measurement on a host with 3.4; 3.0 cannot prove a missing server and
    /// has no confirmation.
    pub fn supports_default_socket(self) -> bool {
        // Exhaustive on purpose: a newly measured version needs its own decision.
        match self {
            Self::V3_3A
            | Self::V3_5A
            | Self::V3_6
            | Self::V3_6A
            | Self::V3_6B
            | Self::V3_7
            | Self::V3_7A
            | Self::V3_7B
            | Self::V3_7C
            | Self::V3_8
            | Self::V3_8A => true,
            Self::V3_0 | Self::V3_4 => false,
        }
    }

    /// Whether the app's client asks this version for OSC 8 links
    /// ([`super::ClientFeatures::Hyperlinks`]). `version` is the installed
    /// `tmux -V`: `-T` is parsed by the client.
    /// - **3.6:** measured in all three attach forms
    ///   (`messung-2026-12-12-umbrochene-links.md`).
    /// - **3.4:** knows OSC 8 too, but stays off until a host with 3.4 is
    ///   measured.
    /// - **3.0:** has no `-T`; the attach would fail.
    /// - **3.3a:** accepts the flag but has no OSC 8.
    /// - **3.5a to 3.8a apart from 3.6:** have OSC 8, but the links in the
    ///   app's window were not measured with them; off until they are.
    pub fn forwards_hyperlinks(self) -> bool {
        // Exhaustive on purpose: a newly measured version needs its own decision.
        match self {
            Self::V3_6 => true,
            Self::V3_0
            | Self::V3_3A
            | Self::V3_4
            | Self::V3_5A
            | Self::V3_6A
            | Self::V3_6B
            | Self::V3_7
            | Self::V3_7A
            | Self::V3_7B
            | Self::V3_7C
            | Self::V3_8
            | Self::V3_8A => false,
        }
    }

    /// Accept the complete measured `tmux -V` response, not a version prefix.
    ///
    /// `tmux 3.6\n` is the exact answer of the Ubuntu 26.04 package
    /// `tmux 3.6a-2ubuntu0.1` (messung-2026-10-11-tmux36.md). 3.5a, 3.6a,
    /// 3.6b, 3.7 to 3.7c, 3.8 and 3.8a are upstream builds
    /// (messung-2026-12-19-tmux-newest.md, messung-2026-12-13-tmux38.md); 3.5
    /// and 3.2a stay unmeasured. A distribution package that answers with
    /// more than the version, such as `tmux 3.7-1`, is unmeasured as well.
    pub fn from_response(result: &ExecResult) -> Option<Self> {
        if result.code != 0 || !result.stderr.is_empty() {
            return None;
        }
        let text = result.stdout.strip_prefix("tmux ")?.strip_suffix('\n')?;
        Self::from_server_version(text)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("invalid tmux socket address")]
pub struct InvalidSocket;

#[derive(Debug, Clone, PartialEq, Eq)]
enum Socket {
    Named(String),
    Absolute(String),
}

/// Command envelope style. Not a host version measurement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CommandEnvelope {
    ConservativelyGuarded,
    DirectDisplay,
}

impl MeasuredVersion {
    fn envelope(self) -> CommandEnvelope {
        match self {
            Self::V3_0 => CommandEnvelope::ConservativelyGuarded,
            Self::V3_3A
            | Self::V3_4
            | Self::V3_5A
            | Self::V3_6
            | Self::V3_6A
            | Self::V3_6B
            | Self::V3_7
            | Self::V3_7A
            | Self::V3_7B
            | Self::V3_7C
            | Self::V3_8
            | Self::V3_8A => CommandEnvelope::DirectDisplay,
        }
    }
}

/// The same validated socket context builds the command and classifies its
/// response. Named sockets deliberately have no inferred diagnostic path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InventoryQuery {
    envelope: CommandEnvelope,
    socket: Socket,
    /// Sessions that share windows (session groups, `new -t`) do not make the
    /// inventory fail but drop out of it ([`InventorySnapshot::linked`]).
    /// Only for the default socket (standard-socket spec 2026-10-25 §6.2);
    /// the own socket stays strict.
    tolerate_linked_windows: bool,
}

impl InventoryQuery {
    /// Shared only with the measured session-binding builders; both address
    /// exactly this validated socket, without reconstructing a diagnostic path.
    pub(super) fn socket_args(&self) -> [&str; 2] {
        match &self.socket {
            Socket::Named(name) => ["-L", name.as_str()],
            Socket::Absolute(path) => ["-S", path.as_str()],
        }
    }

    pub fn named(version: MeasuredVersion, name: &str) -> Result<Self, InvalidSocket> {
        if !bounded_address(name) || name.contains('/') || matches!(name, "." | "..") {
            return Err(InvalidSocket);
        }
        Ok(Self {
            envelope: version.envelope(),
            socket: Socket::Named(name.into()),
            tolerate_linked_windows: false,
        })
    }

    pub fn absolute(version: MeasuredVersion, path: &str) -> Result<Self, InvalidSocket> {
        if !bounded_address(path)
            || !path.starts_with('/')
            || path[1..].split('/').any(|s| matches!(s, "" | "." | ".."))
        {
            return Err(InvalidSocket);
        }
        Ok(Self {
            envelope: version.envelope(),
            socket: Socket::Absolute(path.into()),
            tolerate_linked_windows: false,
        })
    }

    /// The same query, with an answer that tolerates session groups: sessions
    /// with shared windows then stand in [`InventorySnapshot::linked`], not in
    /// `sessions` and `panes`. The command stays byte-identical.
    pub fn tolerating_linked_windows(self) -> Self {
        Self {
            tolerate_linked_windows: true,
            ..self
        }
    }

    /// Conservatively guarded B/E envelope (`if-shell` + list-commands).
    /// This is a command style, not evidence that the host runs tmux 3.0
    /// rather than a later version.
    pub fn conservatively_guarded_named(name: &str) -> Result<Self, InvalidSocket> {
        if !bounded_address(name) || name.contains('/') || matches!(name, "." | "..") {
            return Err(InvalidSocket);
        }
        Ok(Self {
            envelope: CommandEnvelope::ConservativelyGuarded,
            socket: Socket::Named(name.into()),
            tolerate_linked_windows: false,
        })
    }

    /// Absolute-socket form of [`Self::conservatively_guarded_named`].
    pub fn conservatively_guarded_absolute(path: &str) -> Result<Self, InvalidSocket> {
        if !bounded_address(path)
            || !path.starts_with('/')
            || path[1..].split('/').any(|s| matches!(s, "" | "." | ".."))
        {
            return Err(InvalidSocket);
        }
        Ok(Self {
            envelope: CommandEnvelope::ConservativelyGuarded,
            socket: Socket::Absolute(path.into()),
            tolerate_linked_windows: false,
        })
    }

    /// Static nested tmux syntax; only the separate socket argv value varies.
    /// No start-server, direct list-commands, shell test, metadata or user format.
    pub fn command(&self) -> String {
        let (flag, socket) = match &self.socket {
            Socket::Named(name) => ("-L", name.as_str()),
            Socket::Absolute(path) => ("-S", path.as_str()),
        };
        let mut argv = vec!["env", "LC_ALL=C", "tmux", "-u", flag, socket];
        match self.envelope {
            CommandEnvelope::ConservativelyGuarded => {
                argv.extend(["if-shell", "-F", "1", BEGIN_3_0])
            }
            CommandEnvelope::DirectDisplay => argv.extend(["display-message", "-p", BEGIN]),
        }
        argv.extend([
            ";",
            "list-sessions",
            "-F",
            SESSIONS,
            ";",
            "if-shell",
            "-F",
            "#{session_id}",
            PANES_COMMAND,
            ";",
        ]);
        match self.envelope {
            CommandEnvelope::ConservativelyGuarded => argv.extend(["if-shell", "-F", "1", END_3_0]),
            CommandEnvelope::DirectDisplay => argv.extend(["display-message", "-p", END]),
        }
        remote::build(&argv)
    }

    /// Call only for an actual completed ExecResult. Missing exit status,
    /// transport failure, deadline and transport output limits are errors from
    /// the existing transport, not fabricated successful results with flags.
    pub fn classify(&self, result: &ExecResult) -> InventoryOutcome {
        if result.stdout.len().saturating_add(result.stderr.len()) > MAX_INVENTORY_BYTES {
            return InventoryOutcome::Incomplete(IncompleteReason::OutputLimit);
        }
        if result.code != 0 || !result.stderr.is_empty() {
            if let Socket::Absolute(path) = &self.socket {
                if result.code == 1
                    && result.stdout.is_empty()
                    && (result.stderr == format!("no server running on {path}\n")
                        || result.stderr
                            == format!("error connecting to {path} (No such file or directory)\n"))
                {
                    return InventoryOutcome::NoServer;
                }
            }
            return InventoryOutcome::TmuxError { code: result.code };
        }
        match parse_numeric(&result.stdout, self.tolerate_linked_windows) {
            Ok(snapshot) => InventoryOutcome::Snapshot(snapshot),
            Err(reason) => InventoryOutcome::Incomplete(reason),
        }
    }
}

fn bounded_address(value: &str) -> bool {
    !value.is_empty() && value.len() <= 4096 && !value.chars().any(char::is_control)
}

const BEGIN: &str = "B|#{pid}|#{start_time}";
const END: &str = "E|#{pid}|#{start_time}";
const SESSIONS: &str = "Q|#{session_id}|#{session_windows}";
const PANES_COMMAND: &str = "list-panes -a -F 'P|#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}|#{window_active}|#{pane_active}|#{pane_dead}|#{alternate_on}|#{session_attached}|#{window_activity}|#{window_bell_flag}|#{window_panes}'";
// In 3.0 a direct list-commands has CMD_STARTSERVER. Its enclosing constant
// if-shell -F is essential, including when the addressed socket is absent.
const BEGIN_3_0: &str =
    "list-commands -F '#{?#{==:#{command_list_name},display-message},B|#{pid}|#{start_time},}'";
const END_3_0: &str =
    "list-commands -F '#{?#{==:#{command_list_name},display-message},E|#{pid}|#{start_time},}'";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct SessionId(pub u32);
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct WindowId(pub u32);
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct PaneId(pub u32);

/// tmux's observed generation components, not a boot ID or a liveness proof.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServerIdentity {
    pub pid: u32,
    pub start_time: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionInventory {
    pub id: SessionId,
    pub window_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaneInventory {
    pub session_id: SessionId,
    pub window_id: WindowId,
    pub pane_id: PaneId,
    /// Pane start process, not necessarily the current agent.
    pub pane_pid: u32,
    pub window_active: bool,
    pub pane_active: bool,
    pub pane_dead: bool,
    pub alternate_on: bool,
    pub session_attached: u32,
    /// Output activity and Bell are never working/waiting status sources.
    pub window_activity: u64,
    pub window_bell: bool,
    pub window_panes: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InventorySnapshot {
    pub server: ServerIdentity,
    pub sessions: Vec<SessionInventory>,
    pub panes: Vec<PaneInventory>,
    /// Sessions that share windows with another session, in ascending order;
    /// neither they nor their panes stand in `sessions` and `panes`. Empty
    /// unless the query tolerates session groups
    /// ([`InventoryQuery::tolerating_linked_windows`]).
    pub linked: Vec<SessionId>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InventoryOutcome {
    Snapshot(InventorySnapshot),
    /// Exact observed absent-socket diagnosis, not an empty error response.
    NoServer,
    TmuxError {
        code: u32,
    },
    /// No partial inventory escapes this branch; it cannot prove absence.
    Incomplete(IncompleteReason),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IncompleteReason {
    OutputLimit,
    InvalidFrame,
    InvalidNumber,
    DuplicateIdentity,
    InconsistentInventory,
    UnsupportedLinkedWindows,
}

pub(super) fn number(value: &str) -> Result<u64, IncompleteReason> {
    if value.is_empty()
        || (value.len() > 1 && value.starts_with('0'))
        || !value.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(IncompleteReason::InvalidNumber);
    }
    value.parse().map_err(|_| IncompleteReason::InvalidNumber)
}

pub(super) fn number32(value: &str, positive: bool) -> Result<u32, IncompleteReason> {
    let n = u32::try_from(number(value)?).map_err(|_| IncompleteReason::InvalidNumber)?;
    if positive && n == 0 {
        return Err(IncompleteReason::InvalidNumber);
    }
    Ok(n)
}

pub(super) fn id(value: &str, prefix: char) -> Result<u32, IncompleteReason> {
    number32(
        value
            .strip_prefix(prefix)
            .ok_or(IncompleteReason::InvalidNumber)?,
        false,
    )
}

pub(super) fn flag(value: &str) -> Result<bool, IncompleteReason> {
    match value {
        "0" => Ok(false),
        "1" => Ok(true),
        _ => Err(IncompleteReason::InvalidNumber),
    }
}

fn server(line: &str, marker: &str) -> Result<ServerIdentity, IncompleteReason> {
    let fields: Vec<_> = line.split('|').collect();
    if fields.len() != 3 || fields[0] != marker {
        return Err(IncompleteReason::InvalidFrame);
    }
    let pid = number32(fields[1], true)?;
    let start_time = number(fields[2])?;
    if start_time == 0 {
        return Err(IncompleteReason::InvalidNumber);
    }
    Ok(ServerIdentity { pid, start_time })
}

fn parse_numeric(data: &str, tolerate_linked: bool) -> Result<InventorySnapshot, IncompleteReason> {
    if !data.ends_with('\n')
        || !data
            .bytes()
            .all(|b| b == b'\n' || (b' '..=b'~').contains(&b))
    {
        return Err(IncompleteReason::InvalidFrame);
    }
    let mut lines = data.split_terminator('\n').peekable();
    let beginning = server(lines.next().ok_or(IncompleteReason::InvalidFrame)?, "B")?;
    let mut sessions = BTreeMap::new();
    let mut panes = Vec::new();
    let mut pane_ids = BTreeSet::new();
    let mut window_owners = BTreeMap::new();
    let mut linked = BTreeSet::new();
    let mut ended = false;
    while let Some(line) = lines.next() {
        if lines.peek().is_none() {
            if server(line, "E")? != beginning {
                return Err(IncompleteReason::InvalidFrame);
            }
            ended = true;
            break;
        }
        let fields: Vec<_> = line.split('|').collect();
        match fields.as_slice() {
            ["Q", sid, count] if panes.is_empty() => {
                let sid = SessionId(id(sid, '$')?);
                if sessions.insert(sid, number32(count, true)?).is_some() {
                    return Err(IncompleteReason::DuplicateIdentity);
                }
            }
            ["P", sid, wid, pid, process, wa, pa, dead, alternate, attached, activity, bell, count] =>
            {
                let session_id = SessionId(id(sid, '$')?);
                let window_id = WindowId(id(wid, '@')?);
                let pane_id = PaneId(id(pid, '%')?);
                if !sessions.contains_key(&session_id) {
                    return Err(IncompleteReason::InconsistentInventory);
                }
                if let Some(owner) = window_owners.insert(window_id, session_id) {
                    if owner != session_id {
                        if !tolerate_linked {
                            return Err(IncompleteReason::UnsupportedLinkedWindows);
                        }
                        // The same pane appears under every session of the
                        // group; the line is checked and discarded.
                        window_owners.insert(window_id, owner);
                        linked.insert(owner);
                        linked.insert(session_id);
                        for value in [process, attached, count] {
                            number32(value, false)?;
                        }
                        for value in [wa, pa, dead, alternate, bell] {
                            flag(value)?;
                        }
                        number(activity)?;
                        continue;
                    }
                }
                if !pane_ids.insert(pane_id) {
                    return Err(IncompleteReason::DuplicateIdentity);
                }
                panes.push(PaneInventory {
                    session_id,
                    window_id,
                    pane_id,
                    pane_pid: number32(process, true)?,
                    window_active: flag(wa)?,
                    pane_active: flag(pa)?,
                    pane_dead: flag(dead)?,
                    alternate_on: flag(alternate)?,
                    session_attached: number32(attached, false)?,
                    window_activity: number(activity)?,
                    window_bell: flag(bell)?,
                    window_panes: number32(count, true)?,
                });
            }
            _ => return Err(IncompleteReason::InvalidFrame),
        }
    }
    if !ended {
        return Err(IncompleteReason::InvalidFrame);
    }
    sessions.retain(|id, _| !linked.contains(id));
    panes.retain(|pane| !linked.contains(&pane.session_id));
    validate_inventory(&sessions, &panes)?;
    Ok(InventorySnapshot {
        server: beginning,
        sessions: sessions
            .into_iter()
            .map(|(id, window_count)| SessionInventory { id, window_count })
            .collect(),
        panes,
        linked: linked.into_iter().collect(),
    })
}

fn validate_inventory(
    sessions: &BTreeMap<SessionId, u32>,
    panes: &[PaneInventory],
) -> Result<(), IncompleteReason> {
    let mut windows: BTreeMap<SessionId, BTreeMap<WindowId, Vec<&PaneInventory>>> = BTreeMap::new();
    for pane in panes {
        windows
            .entry(pane.session_id)
            .or_default()
            .entry(pane.window_id)
            .or_default()
            .push(pane);
    }
    for (sid, count) in sessions {
        let owned = windows
            .get(sid)
            .ok_or(IncompleteReason::InconsistentInventory)?;
        if owned.len() as u64 != u64::from(*count)
            || owned.values().filter(|rows| rows[0].window_active).count() != 1
        {
            return Err(IncompleteReason::InconsistentInventory);
        }
        let mut attached = None;
        for rows in owned.values() {
            let first = rows[0];
            if rows.len() as u64 != u64::from(first.window_panes)
                || rows.iter().filter(|p| p.pane_active).count() != 1
            {
                return Err(IncompleteReason::InconsistentInventory);
            }
            for pane in rows {
                if pane.window_active != first.window_active
                    || pane.window_panes != first.window_panes
                    || pane.window_activity != first.window_activity
                    || pane.window_bell != first.window_bell
                    || attached.is_some_and(|value| value != pane.session_attached)
                {
                    return Err(IncompleteReason::InconsistentInventory);
                }
                attached = Some(pane.session_attached);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
