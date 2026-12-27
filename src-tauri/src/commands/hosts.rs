//! Host management: suggest, list, add, change and remove hosts, the answer
//! to the host key question and the host check. Also the UI settings, the
//! list of SSH keys, and creating and importing keys on Android. Part of the
//! `commands` module; the wrapper rule from its head applies here too.

use super::*;

// ---------------------------------------------------------------------
// Host management and the TOFU question.
// ---------------------------------------------------------------------

/// Suggests the hosts of `~/.ssh/config` for the first run
/// (`src/views/first-run.ts`). A missing or unreadable file is NOT an error:
/// an empty list of suggestions is a valid state (the user then fills in the
/// form by hand).
pub fn suggest_hosts_impl() -> Result<Vec<crate::ssh::SshConfigHost>, String> {
    let home =
        crate::paths::home_dir().ok_or_else(|| "could not determine home directory".to_string())?;
    Ok(crate::ssh::config_parser::suggest_hosts(&home))
}

// `async` keeps the file reads off the main thread, which draws the window.
#[tauri::command(async)]
pub fn suggest_hosts() -> Result<Vec<crate::ssh::SshConfigHost>, String> {
    let result = suggest_hosts_impl();
    logged("suggest_hosts", None, result)
}

/// Returns the hosts saved in `settings.toml` (read at start by `main.ts`
/// and by the first run). A load error (such as a file from a newer version,
/// see `settings::parse_settings`) goes to the caller and is NOT treated as
/// an empty list: an empty list would show the user a first run while in
/// fact `settings.toml` cannot be read.
///
/// Takes `settings_path` as a parameter on purpose (the same pattern as
/// `connect_host_with_known_hosts` next to `connect_host_impl`, and as
/// `settings::load_from(path)`): without it, this function could only be
/// tested against the REAL
/// `%APPDATA%\io.github.itbrain258.aidevbridge\settings.toml`, and unit
/// tests must not touch that file (the same rule as for
/// `~/.ssh/known_hosts`, solved the same way).
pub fn list_hosts_impl(settings_path: &Path) -> Result<Vec<HostEntry>, String> {
    settings::load_from(settings_path)
        .map(|s| {
            // MVP spec §4.8: `auth_kind` ALWAYS leaves here as `Some(..)`,
            // whatever `settings.toml` holds. An older file never wrote the
            // field (`None`), and although `add_host_impl` always saves
            // `Some(..)`, a hand-edited entry may leave it out too.
            // `HostEntry.auth_kind` in `types.ts` is NOT optional: the
            // frontend must never see `null` at this boundary.
            s.hosts
                .into_iter()
                .map(|mut h| {
                    h.auth_kind = Some(h.effective_auth_kind());
                    h
                })
                .collect()
        })
        .map_err(settings_error)
}

#[tauri::command]
pub async fn list_hosts() -> Result<Vec<HostEntry>, String> {
    let result = off_main_thread(list_hosts_impl).await;
    logged("list_hosts", None, result)
}

/// The values of the host form (`host-form.ts`), as `first-run.ts` sends
/// them to `add_host` and `session-dialog.ts` to `update_host`. Unlike
/// `HostEntry` it carries no `id`: `add_host_impl` assigns one itself (see
/// `new_host_id`).
#[derive(serde::Deserialize)]
pub struct NewHostEntryDto {
    pub label: String,
    pub hostname: String,
    pub user: String,
    #[serde(default = "default_port_dto")]
    pub port: u16,
    pub tmux_socket: Option<String>,
    pub history_limit: Option<u32>,
    // Without this field, `finishAndPersist` (first-run.ts) would lose the
    // key path on saving: a user who connects with a key file and saves the
    // host would silently end up on ssh-agent from the next start on.
    // `#[serde(default)]`: sign-in kinds without a key file leave it out.
    #[serde(default)]
    pub key_path: Option<String>,
    // MVP spec §4.8: the sign-in kind the user CHOSE. `AuthChoice.kind` in
    // `host-form.ts` maps straight onto it (the values already match, see
    // `rename_all = "lowercase"` on `AuthKind`). `#[serde(default)]`: a
    // caller may leave the field out, and `add_host_impl` then derives the
    // kind from `key_path` (see there), as `HostEntry::effective_auth_kind()`
    // does for an old `settings.toml`.
    #[serde(default)]
    pub auth_kind: Option<AuthKind>,
    /// When it is missing, `update_host` keeps the saved value and `add_host`
    /// turns it on (default socket spec 2026-10-25 §10, item 1).
    #[serde(default)]
    pub show_default_socket: Option<bool>,
}

fn default_port_dto() -> u16 {
    22
}

/// A random id for a host saved in `settings.toml`, INDEPENDENT of the
/// runtime `host_id`s (`h0`, `h1`, ... from `next_host_id` in `commands.rs`).
/// Uses the `seed_rng()` helper of `commands.rs`, though there is no async
/// reason here (no `.await` to cross).
fn new_host_id() -> String {
    // In rand 0.10 `.random()` lives in `RngExt`, not `Rng`; see the same
    // import in `tmux::names` for `.random_range()`.
    use rand::RngExt as _;
    let mut rng = seed_rng();
    format!("host_{:016x}", rng.random::<u64>())
}

/// Adds a host to `settings.toml` and saves at once (no "add now, save
/// later" stage as for sessions: hosts ARE the presets, which by design live
/// in `settings.toml`). Read-modify-write through `settings::update_at`: a
/// host that a second instance saved in the meantime stays. Load errors are
/// passed on and NEVER overwritten with a fresh default (see
/// `settings::load_from`): a `settings.toml` from a newer version stays
/// untouched, and `add_host` fails instead of overwriting it.
///
/// `settings_path` is a parameter for the reason given at `list_hosts_impl`.
pub fn add_host_impl(settings_path: &Path, entry: NewHostEntryDto) -> Result<HostEntry, String> {
    // A host that could never connect is not saved at all.
    usable_hostname(&entry.hostname)?;
    let mut host_entry = HostEntry {
        id: new_host_id(),
        label: entry.label,
        hostname: entry.hostname,
        user: entry.user,
        port: entry.port,
        tmux_socket: entry.tmux_socket.unwrap_or_else(settings::default_socket),
        history_limit: entry
            .history_limit
            .unwrap_or_else(settings::default_history),
        key_path: entry.key_path,
        auth_kind: entry.auth_kind,
        show_default_socket: entry.show_default_socket.unwrap_or(true),
    };
    // MVP spec §4.8: ALWAYS save a concrete `Some(..)`, and so return one:
    // `finishAndPersist` in `first-run.ts` goes on with this return value
    // directly, WITHOUT a detour through `list_hosts`. The same
    // `effective_auth_kind()` derivation that `list_hosts_impl` needs for an
    // older `settings.toml` applies here: a DTO without `auth_kind` must
    // NEVER create a host with `auth_kind: None`, or the frontend would see,
    // until the next `list_hosts`, a `null` that `HostEntry.auth_kind` in
    // `types.ts` rules out.
    host_entry.auth_kind = Some(host_entry.effective_auth_kind());
    settings::update_at(settings_path, |current| {
        current.hosts.push(host_entry.clone());
        Ok(())
    })
    .map_err(settings_error)?;
    Ok(host_entry)
}

#[tauri::command]
pub async fn add_host(entry: NewHostEntryDto) -> Result<HostEntry, String> {
    let result = off_main_thread(move |path| add_host_impl(path, entry)).await;
    logged("add_host", None, result)
}

/// A settings ID survives an edit. Before writing, also compare the address
/// and account the window actually saw. Neither credentials nor labels belong
/// to the identity of a workspace. This metadata never enters settings.toml.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct HostTargetDto {
    pub hostname: String,
    pub port: u16,
    pub user: String,
}

impl From<&HostEntry> for HostTargetDto {
    fn from(host: &HostEntry) -> Self {
        Self {
            hostname: host.hostname.clone(),
            port: host.port,
            user: host.user.clone(),
        }
    }
}

impl HostTargetDto {
    fn matches(&self, host: &HostEntry) -> bool {
        self.hostname == host.hostname && self.port == host.port && self.user == host.user
    }

    fn check(&self, host: &HostEntry) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.matches(host),
            "This host changed in another window. Restart aidevbridge to reload the saved hosts"
        );
        Ok(())
    }
}

/// Changes a saved host in place, read-modify-write through
/// `settings::update_at`. The id, the place in the list and the socket,
/// history and default socket values the DTO leaves out stay; hosts of a
/// second instance stay too. A failed write leaves the existing file
/// untouched.
pub fn update_host_impl(
    settings_path: &Path,
    id: &str,
    expected: &HostTargetDto,
    entry: NewHostEntryDto,
) -> Result<HostEntry, String> {
    // This holds for an unchanged name too: the host could never connect
    // with it, and only a valid name repairs it.
    usable_hostname(&entry.hostname)?;
    settings::update_at(settings_path, |current| {
        let host = current
            .hosts
            .iter_mut()
            .find(|host| host.id == id)
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "Saved host not found: {id}. Restart aidevbridge to reload the saved hosts"
                )
            })?;
        expected.check(host)?;
        // A saved tile or working directory belongs to a particular account on
        // a particular server. Drop these in the same transaction as the edit.
        if host.hostname != entry.hostname || host.user != entry.user || host.port != entry.port {
            current.workspace.tiles.retain(|tile| tile.host_id != id);
            current.workspace.dirs.remove(id);
        }
        host.label.clone_from(&entry.label);
        host.hostname.clone_from(&entry.hostname);
        host.user.clone_from(&entry.user);
        host.port = entry.port;
        if let Some(socket) = &entry.tmux_socket {
            host.tmux_socket.clone_from(socket);
        }
        if let Some(history) = entry.history_limit {
            host.history_limit = history;
        }
        host.key_path.clone_from(&entry.key_path);
        host.auth_kind = entry.auth_kind;
        if let Some(show) = entry.show_default_socket {
            host.show_default_socket = show;
        }
        // MVP spec §4.8: as in `add_host_impl`, the answer carries a concrete
        // `auth_kind`. `main.ts` takes this return value straight into its
        // host state (`settingsFromEntry`), without a `list_hosts`.
        host.auth_kind = Some(host.effective_auth_kind());
        Ok(host.clone())
    })
    .map_err(settings_error)
}

#[tauri::command]
pub async fn update_host(
    id: String,
    expected: HostTargetDto,
    entry: NewHostEntryDto,
) -> Result<HostEntry, String> {
    let log_host = id.clone();
    let result = off_main_thread(move |path| update_host_impl(path, &id, &expected, entry)).await;
    logged("update_host", Some(&log_host), result)
}

/// One tile of the workspace on the wire (`settings::TileEntry`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TileEntryDto {
    #[serde(deserialize_with = "settings::lenient_int")]
    pub slot: u8,
    pub host_id: String,
    pub session: String,
    /// A foreign tile (`settings::TileEntry::foreign_session`); missing
    /// otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreign_session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub socket: Option<String>,
}

/// The directories of a host on the wire (`settings::HostDirs`). `last` is
/// `null` when there is none.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct HostDirsDto {
    pub last: Option<String>,
    pub recent: Vec<String>,
}

/// The workspace on the wire (`settings::Workspace`). In a patch it replaces
/// the saved one as a whole, so every field is required: a forgotten field
/// should show up as an error, not silently reset the rest (such as the
/// directories) to the defaults.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct WorkspaceDto {
    #[serde(deserialize_with = "settings::lenient_int")]
    pub layout: u8,
    /// `settings::TILES_VERSION_*`; required like every field here.
    #[serde(deserialize_with = "settings::lenient_int")]
    pub tiles_version: u8,
    pub sidebar_collapsed: bool,
    pub expanded: Vec<String>,
    pub connected: Vec<String>,
    pub tiles: Vec<TileEntryDto>,
    pub dirs: BTreeMap<String, HostDirsDto>,
}

impl From<&settings::Workspace> for WorkspaceDto {
    fn from(workspace: &settings::Workspace) -> Self {
        Self {
            layout: workspace.layout,
            tiles_version: workspace.tiles_version,
            sidebar_collapsed: workspace.sidebar_collapsed,
            expanded: workspace.expanded.clone(),
            connected: workspace.connected.clone(),
            tiles: workspace
                .tiles
                .iter()
                .map(|tile| TileEntryDto {
                    slot: tile.slot,
                    host_id: tile.host_id.clone(),
                    session: tile.session.clone(),
                    foreign_session: tile.foreign_session.clone(),
                    socket: tile.socket.clone(),
                })
                .collect(),
            dirs: workspace
                .dirs
                .iter()
                .map(|(host_id, dirs)| {
                    (
                        host_id.clone(),
                        HostDirsDto {
                            last: dirs.last.clone(),
                            recent: dirs.recent.clone(),
                        },
                    )
                })
                .collect(),
        }
    }
}

impl From<WorkspaceDto> for settings::Workspace {
    fn from(dto: WorkspaceDto) -> Self {
        Self {
            layout: dto.layout,
            tiles_version: dto.tiles_version,
            sidebar_collapsed: dto.sidebar_collapsed,
            expanded: dto.expanded,
            connected: dto.connected,
            tiles: dto
                .tiles
                .into_iter()
                .map(|tile| settings::TileEntry {
                    slot: tile.slot,
                    host_id: tile.host_id,
                    session: tile.session,
                    foreign_session: tile.foreign_session,
                    socket: tile.socket,
                })
                .collect(),
            dirs: dto
                .dirs
                .into_iter()
                .map(|(host_id, dirs)| {
                    (
                        host_id,
                        settings::HostDirs {
                            last: dirs.last,
                            recent: dirs.recent,
                        },
                    )
                })
                .collect(),
        }
    }
}

/// The answer of `ui_settings` (UI v2 spec §12.4, UX spec §9.2). A type of
/// its own instead of `settings::UiSettings` on purpose: the DTO is the
/// interface to the WebView, the settings struct is the file format; they
/// match today but need not stay that way. The values are always clamped:
/// the WebView never sees a value out of range either.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct UiSettingsDto {
    pub theme: String,
    pub terminal_font_size: u8,
    pub copy_on_select: bool,
    pub ctrl_cv_clipboard: bool,
    pub right_click: String,
    pub restore_workspace: bool,
    pub sidebar_width: u16,
    pub screen_reader_mode: bool,
    pub sidebar_rail: bool,
    pub notify_waiting: bool,
    pub workspace: WorkspaceDto,
    /// Read together with the workspace, independently of list_hosts.
    pub workspace_targets: BTreeMap<String, HostTargetDto>,
    /// The path of `settings.toml`, shown under About.
    pub settings_path: String,
}

impl UiSettingsDto {
    fn from_settings(settings: &settings::Settings, settings_path: &Path) -> Self {
        let ui = &settings.ui;
        Self {
            theme: ui.theme.clone(),
            terminal_font_size: ui.terminal_font_size,
            copy_on_select: ui.copy_on_select,
            ctrl_cv_clipboard: ui.ctrl_cv_clipboard,
            right_click: ui.right_click.clone(),
            restore_workspace: ui.restore_workspace,
            sidebar_width: ui.sidebar_width,
            screen_reader_mode: ui.screen_reader_mode,
            sidebar_rail: ui.sidebar_rail,
            notify_waiting: ui.notify_waiting,
            workspace: WorkspaceDto::from(&settings.workspace),
            workspace_targets: settings
                .hosts
                .iter()
                .map(|host| (host.id.clone(), HostTargetDto::from(host)))
                .collect(),
            settings_path: settings_path.display().to_string(),
        }
    }
}

/// The patch of `ui_settings`: optional fields only, each applied on its
/// own; a missing field keeps the saved value. `workspace`, when present,
/// replaces the saved workspace as a whole (UX spec §9.2). A patch of only
/// `{ theme }` stays valid.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(default)]
pub struct UiSettingsPatchDto {
    pub theme: Option<String>,
    #[serde(deserialize_with = "settings::lenient_opt_int")]
    pub terminal_font_size: Option<u8>,
    pub copy_on_select: Option<bool>,
    pub ctrl_cv_clipboard: Option<bool>,
    pub right_click: Option<String>,
    pub restore_workspace: Option<bool>,
    #[serde(deserialize_with = "settings::lenient_opt_int")]
    pub sidebar_width: Option<u16>,
    pub screen_reader_mode: Option<bool>,
    pub sidebar_rail: Option<bool>,
    pub notify_waiting: Option<bool>,
    pub workspace: Option<WorkspaceDto>,
    /// Required for a workspace replacement. UI-only patches need no hosts.
    pub workspace_targets: Option<BTreeMap<String, HostTargetDto>>,
}

/// The renderer stops writing the workspace and asks for a restart on this
/// code. An ordinary I/O error can still be retried after a real change.
pub const WORKSPACE_TARGETS_CHANGED: &str = "workspace_targets_changed";

impl UiSettingsPatchDto {
    /// Applies every field that is set. Clamping and dropping are left to
    /// `Settings::normalize_for_save` afterwards.
    fn apply(self, settings: &mut settings::Settings) -> anyhow::Result<()> {
        let ui = &mut settings.ui;
        if let Some(theme) = self.theme {
            ui.theme = theme;
        }
        if let Some(size) = self.terminal_font_size {
            ui.terminal_font_size = size;
        }
        if let Some(copy_on_select) = self.copy_on_select {
            ui.copy_on_select = copy_on_select;
        }
        if let Some(ctrl_cv_clipboard) = self.ctrl_cv_clipboard {
            ui.ctrl_cv_clipboard = ctrl_cv_clipboard;
        }
        if let Some(right_click) = self.right_click {
            ui.right_click = right_click;
        }
        if let Some(restore_workspace) = self.restore_workspace {
            ui.restore_workspace = restore_workspace;
        }
        if let Some(width) = self.sidebar_width {
            ui.sidebar_width = width;
        }
        if let Some(screen_reader_mode) = self.screen_reader_mode {
            ui.screen_reader_mode = screen_reader_mode;
        }
        if let Some(sidebar_rail) = self.sidebar_rail {
            ui.sidebar_rail = sidebar_rail;
        }
        if let Some(notify_waiting) = self.notify_waiting {
            ui.notify_waiting = notify_waiting;
        }
        if let Some(workspace) = self.workspace {
            let workspace: settings::Workspace = workspace.into();
            let targets = self
                .workspace_targets
                .ok_or_else(|| anyhow::anyhow!(WORKSPACE_TARGETS_CHANGED))?;
            // Repeat this check on every update_at retry. A newly added host
            // can be absent while the add command is still returning. That is
            // safe only if neither snapshot has any data for that host.
            for host in &settings.hosts {
                let matches = match targets.get(&host.id) {
                    Some(target) => target.matches(host),
                    None => {
                        !settings.workspace.references_host(&host.id)
                            && !workspace.references_host(&host.id)
                    }
                };
                anyhow::ensure!(matches, WORKSPACE_TARGETS_CHANGED);
            }
            settings.workspace = workspace;
        }
        Ok(())
    }
}

/// The error text of a settings command (UX spec §9.2): the whole chain of
/// causes (`{error:#}`), not only the outermost context.
/// `settings::load_from` and `update_at` name the file's path in each of
/// their errors, so for a broken file the text says which file it is and
/// which line and column `toml` objects to. Without the trailing line break
/// that `toml` appends.
fn settings_error(error: anyhow::Error) -> String {
    format!("{error:#}").trim_end().to_string()
}

/// Without `patch` it reads; with `patch` it does read-modify-write through
/// `settings::update_at` (like `add_host_impl`). It always returns the new
/// state. A missing file is a first run (`load_from` returns
/// `Settings::default()`), and reading does NOT create it. If a second
/// instance saved in the meantime, the patch applies to that state. It
/// keeps all hosts and rejects a workspace for a different target.
///
/// `settings_path` is a parameter for the reason given at `list_hosts_impl`:
/// testable without the config folder.
pub fn ui_settings_impl(
    settings_path: &Path,
    patch: Option<UiSettingsPatchDto>,
) -> Result<UiSettingsDto, String> {
    let Some(patch) = patch else {
        let current = settings::load_from(settings_path).map_err(settings_error)?;
        return Ok(UiSettingsDto::from_settings(&current, settings_path));
    };
    settings::update_at(settings_path, |current| {
        patch.clone().apply(current)?;
        // The answer shows the state that goes into the file.
        current.normalize_for_save();
        Ok(UiSettingsDto::from_settings(current, settings_path))
    })
    .map_err(settings_error)
}

/// The commands that write `settings.toml` (`add_host`, `update_host`,
/// `remove_host`, `ui_settings`) are `async` and write on the blocking pool.
/// Synchronous commands run on the main thread, which also draws the window,
/// and every save waits for `sync_all` on file and folder (`F_FULLFSYNC` on
/// macOS): as a synchronous command, a save would freeze the window that
/// long.
///
/// `settings::update_at` runs concurrent saves one at a time, but does not
/// keep their order: whoever gets the lock first writes first. So the
/// frontend sends `ui_settings` only after the answer to the previous call
/// (`writeUiSettings` in `state/ui-settings.ts`); the host commands come from
/// dialogs that wait for their answer.
async fn off_main_thread<T: Send + 'static>(
    work: impl FnOnce(&Path) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = settings::settings_path().map_err(settings_error)?;
        work(&path)
    })
    .await
    .map_err(|error| format!("could not read or save the settings: {error}"))?
}

#[tauri::command]
pub async fn ui_settings(patch: Option<UiSettingsPatchDto>) -> Result<UiSettingsDto, String> {
    let result = off_main_thread(move |path| ui_settings_impl(path, patch)).await;
    logged("ui_settings", None, result)
}

/// Removes a host from `settings.toml` by `id`. No error when `id` does not
/// exist (any more): the same idempotent pattern as `close_terminal_impl`
/// and `OwnTmuxClient::kill_session`.
///
/// The host's entries in the workspace go with it (UX spec §7.1):
/// `expanded`, `connected`, `tiles` and `dirs`. The layout and the sidebar
/// belong to no host and stay.
///
/// Read-modify-write through `settings::update_at`: hosts that a second
/// instance saved in the meantime stay.
///
/// `settings_path` is a parameter for the reason given at `list_hosts_impl`.
///
/// On Android the app also forgets the host key (`forget_host_key_path`;
/// Android spec 2026-10-27, addendum of 2026-11-13).
pub fn remove_host_impl(
    settings_path: &Path,
    id: &str,
    expected: &HostTargetDto,
) -> Result<(), String> {
    remove_host_forgetting_key(
        settings_path,
        id,
        expected,
        forget_host_key_path().as_deref(),
    )
}

/// The `known_hosts` in which the app forgets the entry of a removed host:
/// on Android only. There the file lies in the app's private storage, nobody
/// can reach it with `ssh-keygen -R`, and a host with a new server key would
/// otherwise stay unreachable. On the desktop the app shares the file with
/// OpenSSH, and removing a host leaves it alone; the user removes an old key
/// there with "Remove old key" (`forget_host_key`) or `ssh-keygen -R`.
pub(super) fn forget_host_key_path() -> Option<PathBuf> {
    if cfg!(target_os = "android") {
        crate::paths::ssh_dir().map(|dir| dir.join("known_hosts"))
    } else {
        None
    }
}

/// `remove_host_impl` with an explicit `known_hosts`; `None` leaves it
/// untouched. The key goes BEFORE the host: if that fails, the host stays
/// saved, and the user can try again. If saving fails afterwards, the next
/// connection asks as on first contact: the side on which nothing passes
/// unchecked.
///
/// The key goes even when another saved host uses the same name and port
/// (such as a second account): it sees the same server and the same key. If
/// the entry stayed, the way out that the message for a changed key gives
/// ("remove the host ... add it again") would go in a circle; this way the
/// other host asks once more on its next connect, with the fingerprint.
pub(super) fn remove_host_forgetting_key(
    settings_path: &Path,
    id: &str,
    expected: &HostTargetDto,
    mut known_hosts: Option<&Path>,
) -> Result<(), String> {
    settings::update_at(settings_path, |current| {
        if let Some(removed) = current.hosts.iter().find(|host| host.id == id) {
            // Validate before touching even the private Android key file.
            // A retry after a concurrent settings edit forgets the key once.
            expected.check(removed)?;
            if let Some(path) = known_hosts.take() {
                known_hosts::forget_host(path, &removed.hostname, removed.port).map_err(
                    |error| {
                        anyhow::anyhow!(
                            "Couldn't forget the saved host key of {}: {error:#}",
                            removed.hostname
                        )
                    },
                )?;
            }
        }
        current.hosts.retain(|h| h.id != id);
        // Defence in depth: `update_at` drops the entries of unknown hosts
        // anyway, so also those of the host just removed.
        current.workspace.forget_host(id);
        Ok(())
    })
    .map_err(settings_error)
}

/// What `forget_host_key` gives the WebView: how many lines went.
#[derive(Debug, serde::Serialize)]
pub struct ForgetHostKeyResult {
    pub removed: usize,
}

/// "Remove old key" after a changed host key (design 2026-12-19 §5):
/// removes the host's entries from `known_hosts`, keeping the file as it was
/// in `known_hosts.old` (`known_hosts::remove_host_keys`), and notes the host,
/// with the other names on the lines that went, so that their next host key
/// question says the old key was removed (§7).
/// Returns the number of removed lines; 0 changes nothing.
///
/// It takes host name and port rather than a saved host's ID: the first
/// start connects hosts that are not saved yet. Android only edits its private file.
pub(super) fn forget_host_key_impl(
    state: &AppState,
    known_hosts: &Path,
    hostname: &str,
    port: u16,
    private: bool,
) -> Result<usize, String> {
    if !known_hosts::is_acceptable_hostname(hostname) || port == 0 {
        return Err(format!(
            "{hostname:?} on port {port} isn't a host aidevbridge can look up in known_hosts."
        ));
    }
    let token = known_hosts::host_token(hostname, port);
    if !state.take_host_key_changed(hostname, port) {
        return Err(format!(
            "aidevbridge removes the key of {token} only after it refused a changed key for it; \
             connect first."
        ));
    }
    let result = if private {
        known_hosts::forget_host(known_hosts, hostname, port).map(|lines| known_hosts::Removed {
            lines,
            names: if lines > 0 {
                vec![token.to_ascii_lowercase()]
            } else {
                Vec::new()
            },
        })
    } else {
        known_hosts::remove_host_keys(known_hosts, hostname, port)
    };
    let removed = match result {
        Ok(removed) => removed,
        Err(error) => {
            state.note_host_key_changed(hostname, port);
            return Err(format!(
                "Couldn't remove the old host key of {token}: {error:#}"
            ));
        }
    };
    if removed.lines == 0 {
        state.note_host_key_changed(hostname, port);
    }
    state.note_host_keys_removed(&removed.names);
    Ok(removed.lines)
}

#[tauri::command]
pub async fn forget_host_key(
    state: tauri::State<'_, Arc<AppState>>,
    hostname: String,
    port: u16,
) -> Result<ForgetHostKeyResult, String> {
    let state = state.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        forget_host_key_impl(
            &state,
            &crate::paths::known_hosts_path()?,
            &hostname,
            port,
            cfg!(target_os = "android"),
        )
    })
    .await
    .map_err(|error| format!("Couldn't remove the old host key: {error}"))
    .and_then(|result| result)
    .map(|removed| ForgetHostKeyResult { removed });
    // No host ID here: the log file never takes a host name.
    logged("forget_host_key", None, result)
}

#[tauri::command]
pub async fn remove_host(id: String, expected: HostTargetDto) -> Result<(), String> {
    let log_host = id.clone();
    let result = off_main_thread(move |path| remove_host_impl(path, &id, &expected)).await;
    logged("remove_host", Some(&log_host), result)
}

/// A serializable view of `preflight::HostCheck` for the WebView
/// (`first-run.ts`: a row for the system, a tick per tool check, plus the
/// blocking message from `blocking_problem()`). `platform_ok`, `tmux_ok` and
/// `blocking_problem` are computed HERE, in the backend, once and sent along,
/// instead of judging the raw fields again in the WebView: a second
/// evaluation of the rules of `preflight.rs` in TypeScript would be a second
/// source that could drift. `tmux_version` is for display only.
#[derive(Debug, Clone, serde::Serialize)]
pub struct PreflightReportDto {
    /// The host's system, as a code (`platform::HostPlatform`).
    pub platform: crate::platform::HostPlatform,
    /// The system passes: the app works with every system it tells apart
    /// (Linux and its like and macOS on the tmux paths, Windows through
    /// psmux). The host check shows it as the tick of the system row.
    pub platform_ok: bool,
    /// The tool probes ran. When they did not (a Windows host), the three
    /// rows below them say nothing, and the host check leaves them out.
    pub tools_checked: bool,
    pub tmux_version: Option<String>,
    /// tmux was found and is new enough (`PreflightReport::tmux_ok`).
    pub tmux_ok: bool,
    pub has_base64: bool,
    pub socket_dir_writable: bool,
    /// On a Windows host, the psmux version the host shell found, and
    /// whether the app was measured with it (`winhost::psmux`). `None` and
    /// `false` on every other system.
    pub psmux_version: Option<String>,
    pub psmux_ok: bool,
    /// On a Windows host, the SSH account has no administrator rights
    /// (`winhost::account`). `false` on every other system.
    pub account_ok: bool,
    pub blocking_problem: Option<String>,
    /// What the host check warns about without blocking: on a Windows host,
    /// an account with administrator rights, or rights it could not read.
    /// `None` on every other system.
    pub warning: Option<String>,
}

impl From<crate::preflight::HostCheck> for PreflightReportDto {
    fn from(check: crate::preflight::HostCheck) -> Self {
        let blocking_problem = check.blocking_problem();
        let platform = check.platform;
        let platform_ok = true;
        match check.tools {
            Some(r) => {
                let tmux_ok = r.tmux_ok();
                Self {
                    platform,
                    platform_ok,
                    tools_checked: true,
                    tmux_version: r.tmux_version,
                    tmux_ok,
                    has_base64: r.has_base64,
                    socket_dir_writable: r.socket_dir_writable,
                    psmux_version: None,
                    psmux_ok: false,
                    account_ok: false,
                    blocking_problem,
                    warning: None,
                }
            }
            None => Self {
                platform,
                platform_ok,
                tools_checked: false,
                tmux_version: None,
                tmux_ok: false,
                has_base64: false,
                socket_dir_writable: false,
                psmux_version: None,
                psmux_ok: false,
                account_ok: false,
                blocking_problem,
                warning: None,
            },
        }
    }
}

pub async fn run_preflight_impl(
    state: &Arc<AppState>,
    host_id: String,
) -> Result<PreflightReportDto, String> {
    let deadline = tokio::time::Instant::now() + COMMAND_TIMEOUT;
    let host = state
        .ready_host(&host_id)
        .ok_or_else(|| "host not connected".to_string())?;
    let transport = host.command(deadline);
    let platform = host.platform(&transport).await.map_err(|e| e.to_string())?;
    if platform == crate::platform::HostPlatform::Windows {
        return super::windows::preflight(&host, &transport, deadline).await;
    }
    let check = crate::preflight::check_for(platform, &transport)
        .await
        .map_err(|e| e.to_string())?;
    Ok(check.into())
}

#[tauri::command]
pub async fn run_preflight(
    state: State<'_, Arc<AppState>>,
    host_id: String,
) -> Result<PreflightReportDto, String> {
    let log_host = host_id.clone();
    let result = run_preflight_impl(state.inner(), host_id).await;
    if let Ok(report) = &result {
        if report.blocking_problem.is_some() {
            crate::event_log::event(
                "preflight_blocked",
                Some(&log_host),
                &[("platform", report.platform.name())],
            );
        }
    }
    logged("run_preflight", Some(&log_host), result)
}

/// Answers a TOFU question raised through `hostkey://request`
/// (`src/views/host-key-prompt.ts`). Returns an error when `request_id` is
/// not known (any more): already answered, past its deadline, or given up
/// by `TofuPolicy::decide` itself, for example when its connect attempt was
/// cancelled (see `AppState::forget_host_key_request`).
///
/// Synchronous because it only resolves an owned oneshot under short locks.
/// The policy awaits that answer without blocking a runtime worker.
pub fn respond_host_key_impl(
    state: &Arc<AppState>,
    request_id: u64,
    accept: bool,
) -> Result<(), String> {
    if state.resolve_host_key_request(request_id, accept) {
        Ok(())
    } else {
        Err(
            "no pending host key request with this id (it may already have been answered \
             or timed out)"
                .to_string(),
        )
    }
}

#[tauri::command]
pub fn respond_host_key(
    state: State<'_, Arc<AppState>>,
    request_id: u64,
    accept: bool,
) -> Result<(), String> {
    let result = respond_host_key_impl(state.inner(), request_id, accept);
    logged("respond_host_key", None, result)
}

// ---------------------------------------------------------------------
// SSH keys for the sign-in form.
// ---------------------------------------------------------------------

/// Lists the usable keys in `~/.ssh`. Opens ONLY `.pub` files: building a
/// list is no reason to touch key material. The same restraint the tests
/// keep toward the real `known_hosts` holds here in the product.
#[tauri::command]
pub async fn list_ssh_keys() -> Result<Vec<crate::ssh::keys::SshKeyDto>, String> {
    let result = async move {
        let dir = crate::paths::ssh_dir().ok_or_else(|| "Home directory not found".to_string())?;
        Ok(crate::ssh::keys::list_keys_in(&dir))
    }
    .await;
    logged("list_ssh_keys", None, result)
}

/// Creating and importing keys exist only on Android (Android spec
/// 2026-10-27 §5.3). On the desktop the UI never calls either; the guard
/// keeps a hijacked page from using them to write into the real `~/.ssh` or
/// to open any path (on Windows also UNC paths, which trigger an SMB sign-in
/// that sends the NTLM hash).
fn android_only() -> Result<(), String> {
    if cfg!(target_os = "android") {
        Ok(())
    } else {
        Err("Only available on Android".to_string())
    }
}

/// Android (Android spec 2026-10-27 §5.3): creates an ed25519 key in the
/// app's `.ssh` folder and returns the line for `authorized_keys`. The
/// trimmed `comment` ends that line, so the key can be recognized on the
/// host; the frontend sends `aidevbridge@android`.
#[tauri::command]
pub async fn generate_ssh_key(
    comment: String,
) -> Result<crate::ssh::key_files::GeneratedKeyDto, String> {
    let result = async move {
        android_only()?;
        let dir = crate::paths::ssh_dir().ok_or_else(|| "Home directory not found".to_string())?;
        tauri::async_runtime::spawn_blocking(move || {
            crate::ssh::key_files::generate_into(&dir, comment.trim())
        })
        .await
        .map_err(|error| error.to_string())?
    }
    .await;
    logged("generate_ssh_key", None, result)
}

/// Android (Android spec 2026-10-27 §5.3): copies the key file chosen in the
/// file picker into the app's `.ssh` folder. There `source` is a
/// `content://` URI that only the fs plugin can open; on the desktop it
/// would be a path.
#[tauri::command]
pub async fn import_ssh_key<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    source: String,
) -> Result<crate::ssh::keys::SshKeyDto, String> {
    let result = async move {
        android_only()?;
        let dir = crate::paths::ssh_dir().ok_or_else(|| "Home directory not found".to_string())?;
        tauri::async_runtime::spawn_blocking(move || {
            let bytes = read_picked_file(&app, &source)?;
            crate::ssh::key_files::import_into(&dir, &bytes)
        })
        .await
        .map_err(|error| error.to_string())?
    }
    .await;
    logged("import_ssh_key", None, result)
}

/// Reads at most one byte more than a key file may have, so that
/// `import_into` recognizes a file that is too large without loading all of
/// it.
fn read_picked_file<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    source: &str,
) -> Result<zeroize::Zeroizing<Vec<u8>>, String> {
    use std::io::Read;
    #[cfg(target_os = "android")]
    let file = {
        use tauri_plugin_fs::FsExt;
        let path: tauri_plugin_fs::FilePath =
            source.parse().map_err(|_| "Invalid file".to_string())?;
        let mut options = tauri_plugin_fs::OpenOptions::new();
        options.read(true);
        app.fs().open(path, options)
    };
    #[cfg(not(target_os = "android"))]
    let file = {
        let _ = app;
        std::fs::File::open(source)
    };
    // Large enough up front: a growing Vec would leave parts of the key
    // behind, not zeroed, in freed memory when it copies itself.
    let mut bytes = zeroize::Zeroizing::new(Vec::with_capacity(
        crate::ssh::key_files::MAX_KEY_FILE_BYTES + 1,
    ));
    file.and_then(|file| {
        file.take(crate::ssh::key_files::MAX_KEY_FILE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
    })
    .map_err(|error| format!("could not read the file: {error}"))?;
    Ok(bytes)
}

#[cfg(all(test, not(target_os = "android")))]
mod android_only_tests {
    #[test]
    fn the_desktop_neither_generates_nor_imports_keys() {
        assert!(super::android_only().is_err());
        let generated = tauri::async_runtime::block_on(super::generate_ssh_key("x".to_string()));
        assert_eq!(
            generated.err().as_deref(),
            Some("Only available on Android")
        );
    }
}
