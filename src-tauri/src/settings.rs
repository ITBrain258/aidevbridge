//! Saved hosts and presets. NO session state, by design: `settings.toml`
//! holds hosts and presets, never running sessions (those live only in the
//! app's memory and on the remote `tmux` server).
//!
//! The terminal presets (`[ui]`) and the workspace (`[workspace]`) are saved
//! here too (UX spec §7.1, §9.2): layout, tiles (host id and session name),
//! expanded and connected hosts, the sidebar and, per host, the last
//! directories. These are references to sessions, not running sessions. The
//! file version stays 1: every new field has a serde default and no section
//! refuses unknown keys, so that an older app keeps reading a file of a newer
//! one (and leaves the new parts out on its next save, which is accepted).
//!
//! Free of Tauri on purpose (no `AppHandle`, no `tauri::path` resolver): the
//! path comes from `paths::config_dir()` (on the desktop
//! `dirs::config_dir()`), the same module through which
//! `commands::connect_host_impl` finds `~/.ssh`. So this module stays
//! testable without a running app (`load_from`, `update_at` and the test
//! helper `save_to` take the path explicitly, see the test module). In a
//! debug build `AIDEVBRIDGE_SETTINGS_DIR` can replace the folder (UX spec
//! §9.3, see `settings_path`). At start on the desktop,
//! `migrate_legacy_settings` copies the `settings.toml` of 0.1.2 from the
//! folder `agentbridge` while the new folder has none.

use anyhow::Context;
use serde::Deserializer;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::ops::RangeInclusive;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

pub const CURRENT_VERSION: u32 = 1;

// --- Defaults and valid ranges (UX spec §9.2) ---
//
// Each value is defined here once; `Default`, the clamp rules and the tests
// read the same constants.

/// Font size of the terminal in px.
pub const DEFAULT_TERMINAL_FONT_SIZE: u8 = 13;
pub const TERMINAL_FONT_SIZE_RANGE: RangeInclusive<u8> = 10..=20;
/// Width of the sidebar in px.
pub const DEFAULT_SIDEBAR_WIDTH: u16 = 240;
pub const SIDEBAR_WIDTH_RANGE: RangeInclusive<u16> = 200..=480;
/// Right click in the terminal: menu or paste.
pub const DEFAULT_RIGHT_CLICK: &str = "menu";
pub const RIGHT_CLICK_MODES: [&str; 2] = ["menu", "paste"];
/// The number of tiles in the grid. The frontend writes it only as derived
/// from the tile count (4 from four tiles on, 2 for two or three, else 1), so
/// that 0.1.2 still shows the first four tiles (grid spec 2026-10-19 §4.6).
pub const DEFAULT_LAYOUT: u8 = 1;
pub const LAYOUTS: [u8; 3] = [1, 2, 4];
/// At most nine tiles, slots 0 to 8 (grid spec 2026-10-19 §4.6).
pub const MAX_TILES: usize = 9;
pub const MAX_TILE_SLOT: u8 = 8;
/// `[workspace] tiles_version`: 1 is the old slot model (slots beyond
/// `layout` were parked), 2 the tile list. The file version stays 1, or 0.1.2
/// would refuse the whole file (`parse_settings`).
pub const TILES_VERSION_SLOTS: u8 = 1;
pub const TILES_VERSION_LIST: u8 = 2;
/// The last five directories per host.
pub const MAX_RECENT_DIRS: usize = 5;

/// An integer from the file (or from the patch) that does not fit the target
/// type, negative or too large, is an invalid value like any other and falls
/// back to the default. Without this path, `u8`/`u16` would fail the whole
/// file as a parse error, and a hand-edited `terminal_font_size = 300` would
/// make the host list unreadable.
///
/// The value becomes the type's maximum: that lies in none of the valid
/// ranges and is no slot in 0..=8, so the clamp rules catch it like any other
/// invalid value. (Saturating to 0 would not work: a negative `slot` would
/// then become slot 0.)
pub(crate) trait Narrow: Sized {
    fn narrow(value: i64) -> Self;
}

impl Narrow for u8 {
    fn narrow(value: i64) -> Self {
        u8::try_from(value).unwrap_or(u8::MAX)
    }
}

impl Narrow for u16 {
    fn narrow(value: i64) -> Self {
        u16::try_from(value).unwrap_or(u16::MAX)
    }
}

/// `deserialize_with` for the number fields, see [`Narrow`].
pub(crate) fn lenient_int<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Narrow,
{
    use serde::Deserialize as _;
    i64::deserialize(deserializer).map(T::narrow)
}

/// Like [`lenient_int`], for optional fields (the patch of `ui_settings`).
pub(crate) fn lenient_opt_int<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Narrow,
{
    use serde::Deserialize as _;
    Option::<i64>::deserialize(deserializer).map(|value| value.map(T::narrow))
}

/// A path on the REMOTE machine is a POSIX path: absolute means it starts
/// with `/`. `Path::is_absolute` would be wrong here: on Windows it does not
/// take `/home/x` as absolute. No control characters either. This is the one
/// version of the rule: `commands::is_acceptable_remote_path` calls it (the
/// dependency runs from `commands` to `settings`, not the other way round).
pub(crate) fn is_absolute_remote_path(path: &str) -> bool {
    path.starts_with('/') && !path.chars().any(|c| c.is_control())
}

/// A directory the settings keep for "New session": an absolute path of a
/// POSIX host or of a Windows host (`winhost::path::is_absolute`). Which of
/// the two a host accepts, the host decides when a session starts.
fn is_stored_remote_dir(path: &str) -> bool {
    is_absolute_remote_path(path) || crate::winhost::path::is_absolute(path)
}

/// The `[ui]` section (UI v2 spec §12.3, UX spec §9.2). `theme` stays a free
/// string: Rust does not check the value, and the fallback to "turquoise" is
/// in the frontend (`normalizeTheme` in `src/theme.ts`), so that an unknown
/// value can produce a hint there instead of vanishing silently here. The
/// font size, the sidebar width and the right-click mode fall back to their
/// defaults through [`UiSettings::clamp`] on load and save; the switches have
/// no invalid value.
/// The file version stays 1: older builds skip the section and leave it out
/// on their next save (accepted, UI v2 spec §12.3).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct UiSettings {
    pub theme: String,
    /// 10..=20, else 13.
    #[serde(deserialize_with = "lenient_int")]
    pub terminal_font_size: u8,
    pub copy_on_select: bool,
    /// Ctrl+C copies only when text is selected, Ctrl+V pastes.
    pub ctrl_cv_clipboard: bool,
    /// "menu" or "paste", else "menu".
    pub right_click: String,
    /// "Restore hosts and terminals" at start.
    pub restore_workspace: bool,
    /// 200..=480, else 240.
    #[serde(deserialize_with = "lenient_int")]
    pub sidebar_width: u16,
    /// "Screen reader support": the content of the terminals for screen
    /// readers (`screenReaderMode` of xterm.js). Off by default and when the
    /// field is missing. Older builds keep reading the file and leave the
    /// field out on their next save.
    pub screen_reader_mode: bool,
    /// "Icon rail when collapsed": the collapsed sidebar keeps a bar of
    /// icons. On by default and when the field is missing. Older builds keep
    /// reading the file and leave the field out on their next save.
    pub sidebar_rail: bool,
    /// "Notify when a session starts waiting": a notification of the system
    /// while the window is not in front (Windows only). Off by default and
    /// when the field is missing. Older builds keep reading the file and
    /// leave the field out on their next save.
    pub notify_waiting: bool,
}

fn default_theme() -> String {
    "turquoise".to_string()
}

impl Default for UiSettings {
    fn default() -> Self {
        Self {
            theme: default_theme(),
            terminal_font_size: DEFAULT_TERMINAL_FONT_SIZE,
            copy_on_select: false,
            ctrl_cv_clipboard: true,
            right_click: DEFAULT_RIGHT_CLICK.to_string(),
            restore_workspace: true,
            sidebar_width: DEFAULT_SIDEBAR_WIDTH,
            screen_reader_mode: false,
            sidebar_rail: true,
            notify_waiting: false,
        }
    }
}

impl UiSettings {
    /// Invalid values become the default (UX spec §9.2). `theme` stays as it
    /// is.
    pub fn clamp(&mut self) {
        if !TERMINAL_FONT_SIZE_RANGE.contains(&self.terminal_font_size) {
            self.terminal_font_size = DEFAULT_TERMINAL_FONT_SIZE;
        }
        if !SIDEBAR_WIDTH_RANGE.contains(&self.sidebar_width) {
            self.sidebar_width = DEFAULT_SIDEBAR_WIDTH;
        }
        if !RIGHT_CLICK_MODES.contains(&self.right_click.as_str()) {
            self.right_click = DEFAULT_RIGHT_CLICK.to_string();
        }
    }
}

/// One tile of the grid: which session was in which slot. The session name
/// is the name on the remote tmux server.
///
/// Every field has a default, so that a `[[workspace.tiles]]` entry damaged
/// by hand (a field left out) does not make the file unreadable, and the host
/// list with it. The default is an invalid value, and `Workspace::clamp`
/// drops the tile (see [`TileEntry::is_valid`]).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TileEntry {
    /// Slot 0..=8; a higher slot drops the tile, and so does a missing one
    /// (see [`missing_slot`]).
    #[serde(default = "missing_slot", deserialize_with = "lenient_int")]
    pub slot: u8,
    #[serde(default)]
    pub host_id: String,
    #[serde(default)]
    pub session: String,
    /// The name of a session on the default socket (standard-socket spec
    /// 2026-10-25 §5). `session` is then empty and `socket` is `default`:
    /// 0.2.0 and 0.2.1 drop such a tile instead of opening an own session of
    /// the same name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreign_session: Option<String>,
    /// `default` for a foreign tile, missing otherwise. Read as text, so that
    /// a value spoiled by hand only drops the tile.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub socket: Option<String>,
}

/// The slot of a tile without `slot`: the same invalid value that [`Narrow`]
/// gives for a number that does not fit. Like a negative slot, a missing one
/// never becomes slot 0.
fn missing_slot() -> u8 {
    u8::MAX
}

impl TileEntry {
    /// Slot 0..=8, and the tile names a host and a session: an own one in
    /// `session` or a foreign one in `foreign_session` with
    /// `socket = "default"`, never both. Loading checks no more than that:
    /// whether the host exists is known only to `Settings` (on save), whether
    /// the session still runs only at start.
    fn is_valid(&self) -> bool {
        let names_a_session = match (&self.foreign_session, self.socket.as_deref()) {
            (None, None) => !self.session.is_empty(),
            (Some(name), Some(socket)) => {
                socket == crate::tmux::SocketKind::Default.as_str()
                    && self.session.is_empty()
                    && !name.is_empty()
            }
            _ => false,
        };
        self.slot <= MAX_TILE_SLOT && !self.host_id.is_empty() && names_a_session
    }
}

/// The directories of a host for "New session" (UX spec §7.1).
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct HostDirs {
    /// The directory used last; only an absolute path counts.
    pub last: Option<String>,
    /// The last directories, newest first: at most five absolute paths.
    pub recent: Vec<String>,
}

impl HostDirs {
    fn clamp(&mut self) {
        // Filter first, then truncate: five valid entries, not five entries
        // of which some were invalid. The order stays (newest first), so the
        // old end is cut.
        self.recent.retain(|dir| is_stored_remote_dir(dir));
        self.recent.truncate(MAX_RECENT_DIRS);
        if self
            .last
            .as_deref()
            .is_some_and(|dir| !is_stored_remote_dir(dir))
        {
            self.last = None;
        }
    }
}

/// The `[workspace]` section (UX spec §7.1, §9.2): what can be restored at
/// the next start. The fields are in the order of the file: simple values
/// first, the tables `tiles` and `dirs` last.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct Workspace {
    /// 1, 2 or 4 tiles, else 1.
    #[serde(deserialize_with = "lenient_int")]
    pub layout: u8,
    /// 1 (old slot model) or 2 (tile list), else 1. A missing key means the
    /// file comes from the old model (grid spec 2026-10-19 §4.6).
    #[serde(deserialize_with = "lenient_int")]
    pub tiles_version: u8,
    pub sidebar_collapsed: bool,
    /// Expanded hosts (host ids).
    pub expanded: Vec<String>,
    /// Hosts the user wants connected (host ids).
    pub connected: Vec<String>,
    /// At most nine tiles.
    pub tiles: Vec<TileEntry>,
    /// The directories per host id. Left out when empty: an empty table
    /// would otherwise need a header line of its own.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub dirs: BTreeMap<String, HostDirs>,
}

impl Default for Workspace {
    fn default() -> Self {
        Self {
            layout: DEFAULT_LAYOUT,
            tiles_version: TILES_VERSION_SLOTS,
            sidebar_collapsed: false,
            expanded: Vec::new(),
            connected: Vec::new(),
            tiles: Vec::new(),
            dirs: BTreeMap::new(),
        }
    }
}

impl Workspace {
    /// Invalid values become the default; invalid tiles and paths are
    /// dropped (UX spec §9.2).
    pub fn clamp(&mut self) {
        if !LAYOUTS.contains(&self.layout) {
            self.layout = DEFAULT_LAYOUT;
        }
        if ![TILES_VERSION_SLOTS, TILES_VERSION_LIST].contains(&self.tiles_version) {
            self.tiles_version = TILES_VERSION_SLOTS;
        }
        // There is no slot beyond the last one, and a tile without host or
        // session points at nothing; nor are there more than nine tiles (the
        // first nine valid ones stay).
        self.tiles.retain(TileEntry::is_valid);
        self.tiles.truncate(MAX_TILES);
        for dirs in self.dirs.values_mut() {
            dirs.clamp();
        }
    }

    /// Does replacing this snapshot affect this host?
    pub(crate) fn references_host(&self, id: &str) -> bool {
        self.expanded
            .iter()
            .chain(&self.connected)
            .any(|host| host == id)
            || self.tiles.iter().any(|tile| tile.host_id == id)
            || self.dirs.contains_key(id)
    }

    /// Keeps only the entries of hosts for which `keep` is true.
    pub fn retain_hosts(&mut self, keep: impl Fn(&str) -> bool) {
        self.expanded.retain(|id| keep(id));
        self.connected.retain(|id| keep(id));
        self.tiles.retain(|tile| keep(&tile.host_id));
        self.dirs.retain(|id, _| keep(id));
    }

    /// Removes a host from `expanded`, `connected`, `tiles` and `dirs`, when
    /// the host itself is removed (UX spec §7.1, `remove_host_impl`).
    pub fn forget_host(&mut self, id: &str) {
        self.retain_hosts(|other| other != id);
    }
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Settings {
    pub version: u32,
    #[serde(default)]
    pub hosts: Vec<HostEntry>,
    #[serde(default)]
    pub ui: UiSettings,
    #[serde(default)]
    pub workspace: Workspace,
}

impl Default for Settings {
    /// What a fresh install looks like: the current version, no hosts. No
    /// `#[derive(Default)]`: `version: 0` would be a SMALLER value than
    /// `CURRENT_VERSION` and so, unnoticed, a false claim about the file
    /// format (see the test
    /// `missing_version_key_is_a_parse_error_not_defaulted_to_zero` below: a
    /// REAL file without a `version` key is a parse error, not a silent `0`).
    fn default() -> Self {
        Self {
            version: CURRENT_VERSION,
            hosts: Vec::new(),
            ui: UiSettings::default(),
            workspace: Workspace::default(),
        }
    }
}

impl Settings {
    /// Sets every invalid value back to its default and drops invalid tiles
    /// and paths (on load AND on save, UX spec §9.2).
    pub fn clamp(&mut self) {
        self.ui.clamp();
        self.workspace.clamp();
    }

    /// Drops workspace entries of hosts that do not exist. Only on save (UX
    /// spec §9.2): loading keeps them.
    pub fn prune_unknown_hosts(&mut self) {
        let known: HashSet<&str> = self.hosts.iter().map(|host| host.id.as_str()).collect();
        self.workspace.retain_hosts(|id| known.contains(id));
    }

    /// The state that belongs in the file: clamped, without entries of
    /// unknown hosts. Idempotent.
    pub fn normalize_for_save(&mut self) {
        self.clamp();
        self.prune_unknown_hosts();
    }
}

/// A host's kind of sign-in (MVP spec §4.8). The sidebar uses it to choose
/// which field its notice shows after a failed sign-in: the passphrase for
/// `Key` with a key path, the password for `Password` and also for `Agent`
/// (see [`HostEntry::effective_auth_kind`] for why). At start only `Agent` and
/// `Key` hosts reconnect (UX spec §7.2). `"lowercase"`
/// (`key`/`agent`/`password`) is the spelling that `HostEntry.auth_kind` in
/// `types.ts` and `AuthChoice.kind` in `host-form.ts` already use; a second
/// spelling on the Rust side alone would be a silent translation point that
/// nobody maintains.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthKind {
    Key,
    Agent,
    Password,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct HostEntry {
    pub id: String,
    pub label: String,
    pub hostname: String,
    pub user: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default = "default_socket")]
    pub tmux_socket: String,
    #[serde(default = "default_history")]
    pub history_limit: u32,
    // Spec 2026-07-25 §12.1 puts `key_path` in `settings.toml` (see the
    // example there). `#[serde(default)]` (`None`), NOT a required field: a
    // REAL, existing `settings.toml` of a user may never have written this
    // key. Without the default, every such install would be a parse error
    // (`list_hosts` fails, and the user sees the error banner instead of the
    // saved hosts), the same pattern as `port`/`tmux_socket`/`history_limit`
    // above. ONLY a key path is saved, never a password or a passphrase:
    // secrets do not belong in this plain-text file (spec 2026-07-25 §12.1,
    // §8.5), and the app has no store for them.
    #[serde(default)]
    pub key_path: Option<String>,
    // MVP spec §4.8: the kind of sign-in the user CHOSE for this host.
    // `key_path` does not tell it: a password host has no key path, just
    // like an agent host (neither the key nor a passphrase or password lands
    // here, see the comment on `key_path`). `#[serde(default)]` for the same
    // reason as `key_path`: a REAL, existing `settings.toml` may never have
    // written this field, and without the default it would be a parse error.
    // A serde default cannot depend on the sibling field `key_path` (no
    // access to sibling fields while a field is deserialized), so this field
    // stays `None` for an old file, and `effective_auth_kind()` below derives
    // the kind from `key_path` instead of guessing it here.
    #[serde(default)]
    pub auth_kind: Option<AuthKind>,
    /// The switch "Show tmux sessions" (standard-socket spec 2026-10-25 §10,
    /// item 1): when it is off, the app does not read this host's default
    /// socket at all. A missing field, as in every file written before
    /// 0.2.2, means on.
    #[serde(default = "default_show_default_socket")]
    pub show_default_socket: bool,
}

fn default_show_default_socket() -> bool {
    true
}

impl HostEntry {
    /// Returns the kind of sign-in this host ACTUALLY uses: `auth_kind` when
    /// it is set (adding and editing a host always set it), otherwise
    /// derived from `key_path` (older files without the field): set means
    /// `Key`, else `Agent` (the same fallback as `resolve_auth_method` in
    /// `commands.rs` when no password is given).
    ///
    /// In such a file a host saved with a password cannot be told from an
    /// agent host: versions before 0.1.1 saved password hosts without their
    /// kind. Such a host reads as `Agent`, which is why the sidebar offers a
    /// password field to `Agent` hosts too after a failed sign-in. Editing
    /// the host and choosing Password stores the right kind for good.
    pub fn effective_auth_kind(&self) -> AuthKind {
        self.auth_kind.unwrap_or(if self.key_path.is_some() {
            AuthKind::Key
        } else {
            AuthKind::Agent
        })
    }
}

fn default_port() -> u16 {
    22
}

/// The app's own tmux socket, also the default of `HostEntry.tmux_socket`
/// (spec 2026-07-25 §6.0). `pub` because this is the ONE definition of the
/// value in the project: two sources of the same default can drift apart
/// without anything showing it.
///
/// It is NOT tmux's default socket. The app sets server options such as
/// `history-limit` on its server; on the default socket they would change
/// every session of the user. On its own socket the app is the sole owner of
/// its server (spec 2026-07-25 §6.0, which counts about 130 foreign sockets
/// of other tool chains on the reference VM). Commands that change a server
/// go to this socket only, never to the default socket.
///
/// The name stays `agentbridge` although the app is now called aidevbridge:
/// under another socket the app would no longer see the sessions running on
/// the hosts.
pub fn default_socket() -> String {
    "agentbridge".into()
}

/// The `history-limit` the app sets on its server before a new session, also
/// the default of `HostEntry.history_limit` (spec 2026-07-25 §6.5, item 1:
/// well above the capture window of 5000 lines). `pub` for the same reason as
/// `default_socket`.
///
/// The history on attach (`tmux/history.rs`, UX spec §5.6) reads at most the
/// last 5000 lines of it.
pub fn default_history() -> u32 {
    10_000
}

/// A file from a newer version is NOT overwritten (spec 2026-07-25 §12.1):
/// loading it fails with a message for the user, and since every save reads
/// first ([`update_at`]), no save goes through either. `version` has NO
/// `#[serde(default)]` on purpose: a file without any `version` key is a
/// parse error (a missing required field), not silently version 0. A real
/// `settings.toml` without this field is not a valid document of this
/// format, and not a fresh state either.
pub fn parse_settings(text: &str) -> anyhow::Result<Settings> {
    let mut s: Settings = toml::from_str(text).context("could not parse settings.toml")?;
    if s.version > CURRENT_VERSION {
        // The user reads this text (UX spec §10): what happened, what to do,
        // and that the file stays untouched. It does not name the file
        // version: the user can do nothing with it.
        anyhow::bail!(
            "Your settings were saved by a newer aidevbridge. \
             Update aidevbridge to use them — the file was not changed."
        );
    }
    // Invalid values fall back to their defaults on load already (UX spec
    // §9.2), so that the rest of the app never sees a value out of range.
    // Entries of unknown hosts stay: they are dropped only on save.
    s.clamp();
    Ok(s)
}

// --- Test isolation for the hand checks at the window (UX spec §9.3) ---
//
// Only a debug build heeds the four variables; a release build ignores them.
// The checks are compiled in both kinds of build; `cfg!(debug_assertions)`
// only switches their effect, so the release build has no dead code.

/// Replaces the socket `agentbridge` in a debug build.
pub const TMUX_SOCKET_ENV: &str = "AIDEVBRIDGE_TMUX_SOCKET";
/// Replaces the name of tmux's default socket in a debug build
/// (standard-socket spec 2026-10-25 §6.1). This lets a test instance check
/// the default socket's sessions on a test socket without touching the real
/// one. The rules go by the kind of socket, not by its name.
pub const TMUX_DEFAULT_SOCKET_ENV: &str = "AIDEVBRIDGE_TMUX_DEFAULT_SOCKET";
/// Replaces the folder of `settings.toml` in a debug build.
pub const SETTINGS_DIR_ENV: &str = "AIDEVBRIDGE_SETTINGS_DIR";
/// In a debug build, together with `AIDEVBRIDGE_SETTINGS_DIR`, names the old
/// folder the migration copies from at start (for the hand check of the
/// migration). Without it a test instance migrates nothing.
pub const LEGACY_SETTINGS_DIR_ENV: &str = "AIDEVBRIDGE_LEGACY_SETTINGS_DIR";

/// The raw value of one of the four variables. A value that is not valid
/// Unicode counts as set but invalid, not as missing.
fn test_env(name: &str) -> Option<String> {
    std::env::var_os(name).map(|value| value.into_string().unwrap_or_default())
}

/// A test socket under the rules of `validate_test_socket` in
/// `tests/common/mod.rs`: 1-48 characters `[A-Za-z0-9_-]`, neither `default`
/// nor the production socket. Always `None` in a release build. The
/// characters are checked by the same rule as in `OwnSocket::new`; the length
/// limit holds only for the two socket variables.
pub fn socket_override(raw: Option<&str>) -> Option<String> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let raw = raw?;
    let valid = (1..=48).contains(&raw.len())
        && crate::tmux::socket::is_plain_socket_name(raw)
        && !raw.eq_ignore_ascii_case("default")
        && !raw.eq_ignore_ascii_case(&default_socket());
    valid.then(|| raw.to_string())
}

/// An absolute folder for `settings.toml`. A relative path would depend on
/// the working directory of the process and so does not count. Always `None`
/// in a release build.
pub fn settings_dir_override(raw: Option<&str>) -> Option<PathBuf> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let dir = Path::new(raw?);
    dir.is_absolute().then(|| dir.to_path_buf())
}

/// The socket of the running app: `default_socket()`, or in a debug build
/// `AIDEVBRIDGE_TMUX_SOCKET` when it is set. Set but invalid is an error.
pub fn app_socket() -> Result<String, String> {
    app_socket_from(test_env(TMUX_SOCKET_ENV).as_deref())
}

/// The name of the default socket: `default`, or in a debug build
/// `AIDEVBRIDGE_TMUX_DEFAULT_SOCKET` when it is set. Set but invalid is an
/// error.
pub fn default_socket_name() -> Result<String, String> {
    default_socket_name_from(test_env(TMUX_DEFAULT_SOCKET_ENV).as_deref())
}

/// The testable core of `default_socket_name()`, under the same rules as for
/// the own socket: a value that is set but invalid does not fall back
/// silently to the real default socket.
fn default_socket_name_from(raw: Option<&str>) -> Result<String, String> {
    match (raw, socket_override(raw)) {
        (_, Some(socket)) => Ok(socket),
        (Some(raw), None) if cfg!(debug_assertions) => Err(format!(
            "{TMUX_DEFAULT_SOCKET_ENV} must have 1-48 characters from A-Z, a-z, 0-9, _ and - \
             and must not be 'default' or '{}': {raw:?}",
            default_socket()
        )),
        _ => Ok(crate::tmux::DEFAULT_SOCKET_NAME.into()),
    }
}

/// The testable core of `app_socket()`. In a debug build, a value that is
/// set but invalid does not fall back silently to the production socket: the
/// user's real sessions are there.
fn app_socket_from(raw: Option<&str>) -> Result<String, String> {
    match (raw, socket_override(raw)) {
        (_, Some(socket)) => Ok(socket),
        (Some(raw), None) if cfg!(debug_assertions) => Err(format!(
            "{TMUX_SOCKET_ENV} must have 1-48 characters from A-Z, a-z, 0-9, _ and - \
             and must not be 'default' or '{}': {raw:?}",
            default_socket()
        )),
        _ => Ok(default_socket()),
    }
}

/// The folder of `settings.toml` in the configuration directory: the
/// identifier from `tauri.conf.json`, a folder the uninstaller knows too;
/// `.window-state.json` (lib.rs) is in it as well. The test
/// `settings_folder_is_the_tauri_identifier` keeps both values equal.
pub const SETTINGS_DIR_NAME: &str = "io.github.itbrain258.aidevbridge";
/// The folder of `settings.toml` up to 0.1.2, the source of the migration at
/// start.
pub const LEGACY_SETTINGS_DIR_NAME: &str = "agentbridge";
/// The name of the settings file, in the old folder and in the new one.
/// Besides its temporary files it is the only file this module writes into
/// the settings folder; `.window-state.json` beside it comes from the
/// window-state plugin.
const SETTINGS_FILE_NAME: &str = "settings.toml";

/// The path of `settings.toml` in the folder [`SETTINGS_DIR_NAME`] of the
/// configuration directory (on Windows
/// `%APPDATA%\io.github.itbrain258.aidevbridge\settings.toml`), or in a debug
/// build `<AIDEVBRIDGE_SETTINGS_DIR>/settings.toml` when it is set.
pub fn settings_path() -> anyhow::Result<PathBuf> {
    settings_path_from(test_env(SETTINGS_DIR_ENV).as_deref())
}

/// The testable core of `settings_path()`. In a debug build, a folder that
/// is set but invalid is an error: falling back silently to the real file
/// would mean that a test instance writes it.
fn settings_path_from(raw_dir: Option<&str>) -> anyhow::Result<PathBuf> {
    let dir = match (raw_dir, settings_dir_override(raw_dir)) {
        (_, Some(dir)) => dir,
        (Some(raw), None) if cfg!(debug_assertions) => {
            anyhow::bail!("{SETTINGS_DIR_ENV} must be an absolute directory: {raw:?}")
        }
        _ => crate::paths::config_dir()
            .ok_or_else(|| anyhow::anyhow!("could not determine the configuration directory"))?
            .join(SETTINGS_DIR_NAME),
    };
    Ok(dir.join(SETTINGS_FILE_NAME))
}

/// The result of [`copy_legacy_settings`].
#[derive(Debug, PartialEq, Eq)]
pub enum Migration {
    /// The new folder already has a `settings.toml`, or its state cannot be
    /// checked; nothing is copied.
    NotNeeded,
    /// The old folder has no `settings.toml`.
    NoLegacy,
    /// `settings.toml` is now in the new folder too.
    Copied,
}

/// The migration at start, called from `lib.rs::run()` before the first
/// load, on the desktop only. If it fails, the app starts as without a file
/// (first run); the old folder stays, and the next start without a new
/// `settings.toml` tries again. The line on stderr, with both folders,
/// shows in the console of a debug build; the log file gets only the result,
/// which this returns (`copied` or `failed`, `None` when nothing was to be
/// done), because the log starts after the migration.
pub fn migrate_legacy_settings() -> Option<&'static str> {
    let (legacy_dir, new_dir) = migration_dirs_from(
        cfg!(debug_assertions),
        test_env(SETTINGS_DIR_ENV).as_deref(),
        test_env(LEGACY_SETTINGS_DIR_ENV).as_deref(),
        crate::paths::config_dir(),
    )?;
    match copy_legacy_settings(&legacy_dir, &new_dir) {
        Ok(Migration::Copied) => {
            eprintln!(
                "[settings] copied settings.toml from {} to {}; the old folder stays as it is",
                legacy_dir.display(),
                new_dir.display()
            );
            Some("copied")
        }
        Ok(Migration::NotNeeded | Migration::NoLegacy) => None,
        Err(error) => {
            eprintln!(
                "[settings] could not copy settings.toml from {} to {}, starting without it: {error:#}",
                legacy_dir.display(),
                new_dir.display()
            );
            Some("failed")
        }
    }
}

/// The testable core of the folder choice: (old, new), or `None` for no
/// migration. Without `AIDEVBRIDGE_SETTINGS_DIR` (and always in a release
/// build) the real folders in the configuration directory. A test instance
/// with `AIDEVBRIDGE_SETTINGS_DIR` never reads the user's real old folder: it
/// migrates only from `AIDEVBRIDGE_LEGACY_SETTINGS_DIR`, both absolute.
/// `debug` is the caller's `cfg!(debug_assertions)`; it is a parameter so
/// that the tests check the release build's branch in every build too.
fn migration_dirs_from(
    debug: bool,
    raw_settings_dir: Option<&str>,
    raw_legacy_dir: Option<&str>,
    config_dir: Option<PathBuf>,
) -> Option<(PathBuf, PathBuf)> {
    if debug && raw_settings_dir.is_some() {
        let new_dir = settings_dir_override(raw_settings_dir)?;
        let legacy_dir = settings_dir_override(raw_legacy_dir)?;
        return Some((legacy_dir, new_dir));
    }
    let config_dir = config_dir?;
    Some((
        config_dir.join(LEGACY_SETTINGS_DIR_NAME),
        config_dir.join(SETTINGS_DIR_NAME),
    ))
}

/// Copies `<old>/settings.toml` to `<new>/settings.toml` when there is none
/// there yet. The trigger is the missing file, not the missing folder: the
/// window-state plugin creates the new folder when it writes
/// `.window-state.json` at the first exit, even after a failed migration or
/// in a test instance.
///
/// Only `settings.toml` moves. The app creates nothing else in the old folder
/// (known_hosts is `~/.ssh/known_hosts`, the window state lived under the old
/// identifier); leftovers such as the temporary file `settings.toml.tmp` of
/// older versions stay there. The old folder is only read. As in
/// [`update_at`], the copy is made durably through a temporary file of its
/// own and `rename` (see `replace_durably`), so there is never half a
/// `settings.toml`. If a second instance starting at the same time creates
/// the file meanwhile, its file wins: right before the `rename` the code
/// checks again that the target is still missing.
pub fn copy_legacy_settings(legacy_dir: &Path, new_dir: &Path) -> anyhow::Result<Migration> {
    let target = new_dir.join(SETTINGS_FILE_NAME);
    if !is_missing(&target) {
        // Present or not checkable: touch nothing.
        return Ok(Migration::NotNeeded);
    }
    let source = legacy_dir.join(SETTINGS_FILE_NAME);
    match std::fs::metadata(&source) {
        Ok(metadata) if metadata.is_file() => {}
        // No file there (it is missing, or a folder is in its place): nothing
        // to migrate.
        Ok(_) => return Ok(Migration::NoLegacy),
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Ok(Migration::NoLegacy);
        }
        // Not checkable does not mean missing: the error brings its line to
        // stderr, nothing is copied, and the next start tries again.
        Err(error) => {
            return Err(error).with_context(|| format!("could not read {}", source.display()));
        }
    }
    create_private_dir_all(new_dir)
        .with_context(|| format!("could not create {}", new_dir.display()))?;
    let copied = replace_durably(
        &target,
        |tmp_file, tmp_path| {
            File::open(&source)
                .and_then(|mut from| std::io::copy(&mut from, tmp_file))
                .with_context(|| {
                    format!(
                        "could not copy {} to {}",
                        source.display(),
                        tmp_path.display()
                    )
                })?;
            Ok(())
        },
        || Ok(is_missing(&target)),
    )?;
    Ok(if copied {
        Migration::Copied
    } else {
        Migration::NotNeeded
    })
}

/// `true` only when `path` is surely missing. A path that cannot be checked
/// counts as present: when in doubt, nothing is replaced.
fn is_missing(path: &Path) -> bool {
    matches!(std::fs::symlink_metadata(path), Err(error) if error.kind() == ErrorKind::NotFound)
}

/// Loads `settings.toml` from `path` (in the app, `settings_path()`).
///
/// A missing file (fresh install) is NOT an error: `Settings::default()`
/// (current version, no hosts) comes back, exactly the picture of a first
/// run. EVERY other read or parse error (including "the version is newer", see
/// `parse_settings`) is passed on, NEVER swallowed with
/// `unwrap_or_default()`. A caller that silently replaced an error here with
/// a fresh default and then saved would overwrite exactly the file that
/// `parse_settings` exists to keep from being overwritten (so `update_at`
/// passes this error on to the settings commands instead of handling it).
///
/// Every error names the path of the file: `parse_settings` does not know
/// it, so the context is added here. Printed with `{error:#}` (as the
/// settings commands do, UX spec §9.2), the message then names the file, the
/// cause and the line and column from `toml`; `error.to_string()` shows
/// only the outermost context.
pub fn load_from(path: &Path) -> anyhow::Result<Settings> {
    read_settings(path).map(|(settings, _)| settings)
}

/// SHA-256 of the file content; `None` means the file is missing.
type Fingerprint = Option<[u8; 32]>;

/// The core of `load_from` and `update_at`: reads and checks the file, and
/// also returns the fingerprint of exactly the bytes read.
fn read_settings(path: &Path) -> anyhow::Result<(Settings, Fingerprint)> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Ok((Settings::default(), None));
        }
        Err(error) => {
            return Err(error).with_context(|| format!("could not read {}", path.display()));
        }
    };
    let fingerprint = Some(Sha256::digest(&bytes).into());
    let text = std::str::from_utf8(&bytes)
        .map_err(|error| std::io::Error::new(ErrorKind::InvalidData, error))
        .with_context(|| format!("could not read {}", path.display()))?;
    let settings =
        parse_settings(text).with_context(|| format!("could not load {}", path.display()))?;
    Ok((settings, fingerprint))
}

/// The fingerprint of the file as it is on disk NOW.
fn current_fingerprint(path: &Path) -> anyhow::Result<Fingerprint> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(Sha256::digest(&bytes).into())),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).with_context(|| format!("could not read {}", path.display())),
    }
}

/// Writes `s` to `path` blindly. Only for tests that prepare a file: the app
/// writes `settings.toml` only through [`update_at`], which reads again
/// first and applies its own change to the current state. `cfg(test)` keeps
/// the blind writer out of production code.
///
/// Writes not `s` itself but its normalized state
/// (`Settings::normalize_for_save`): invalid values become the default, and
/// workspace entries of hosts that `s.hosts` does not know are dropped. So
/// `load_from` afterwards does not necessarily return `s`, and a caller that
/// keeps working with `s` after saving has more than the file does.
///
/// Writes durably and atomically (see `replace_durably`), but blindly:
/// whatever another instance saved in the meantime is replaced.
#[cfg(test)]
pub fn save_to(path: &Path, s: &Settings) -> anyhow::Result<()> {
    let mut s = s.clone();
    s.normalize_for_save();
    let text = file_text(&s, path)?;
    create_parent_dir(path)?;
    replace_durably(
        path,
        |file, tmp_path| write_text(file, tmp_path, &text),
        || Ok(true),
    )?;
    Ok(())
}

/// How often [`update_at`] tries when another instance changed the file
/// between read and replace every time.
const UPDATE_ATTEMPTS: usize = 3;

/// Runs the [`update_at`] calls of one process one after another.
static UPDATE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Read-modify-write on `settings.toml`, safe against a second instance of
/// the app that writes the same file at the same time. Several instances
/// stay possible on purpose; there is neither a file lock nor a
/// single-instance plugin.
///
/// Each attempt: read the file and keep the SHA-256 of the bytes read (a
/// missing file is a first run with `Settings::default()`), check it (a file
/// that cannot be read is NEVER overwritten, see `load_from`), apply
/// `change`, normalize (`Settings::normalize_for_save`) and write durably
/// into a temporary file of its own. Right before the `rename` the file is
/// read again. If its fingerprint changed, another instance saved in
/// between: the temporary file is removed, and the next attempt applies
/// `change` to that instance's new state. After [`UPDATE_ATTEMPTS`] attempts
/// the function returns an error instead of overwriting the other change.
///
/// So `change` describes only the OWN change and may run more than once; its
/// result comes from the attempt that wrote. An error from `change` aborts
/// at once, without writing.
///
/// What follows for several windows: a host that another instance added is
/// never lost, and a host removed there does not come back. Changes to a
/// host or its workspace must still match the target the caller saw. For
/// the same target the later save sets every field its form sends
/// (`update_host_impl`). Each field of `[ui]` carries the value of the last
/// instance to save it. A workspace patch replaces the whole workspace.
/// A very short window between the last check and the `rename` remains
/// unprotected without an atomic file-level compare-and-replace.
///
/// Within one process all calls run one after another (`UPDATE_LOCK`): the
/// commands that write the settings run on the blocking thread pool
/// (`off_main_thread` in `commands/hosts.rs`), and without this order two
/// saves of the same window could take each other for another instance
/// until the attempts run out, or one could overwrite the other in the
/// window before the `rename`.
pub fn update_at<T>(
    path: &Path,
    mut change: impl FnMut(&mut Settings) -> anyhow::Result<T>,
) -> anyhow::Result<T> {
    // The mutex guards no data, only the order. After a panic in `change` it
    // stays usable; the fingerprint checks the file.
    let _serial = UPDATE_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    for _ in 0..UPDATE_ATTEMPTS {
        let (mut settings, loaded) = read_settings(path)?;
        let value = change(&mut settings)?;
        settings.normalize_for_save();
        let text = file_text(&settings, path)?;
        create_parent_dir(path)?;
        let replaced = replace_durably(
            path,
            |file, tmp_path| write_text(file, tmp_path, &text),
            || Ok(current_fingerprint(path)? == loaded),
        )?;
        if replaced {
            return Ok(value);
        }
    }
    Err(anyhow::anyhow!(
        "settings.toml was changed by another aidevbridge window at the same time; try again."
    ))
    .with_context(|| format!("could not save {}", path.display()))
}

/// The file text of a state that is already normalized.
fn file_text(s: &Settings, path: &Path) -> anyhow::Result<String> {
    toml::to_string_pretty(s)
        .with_context(|| format!("could not serialize settings for {}", path.display()))
}

/// Creates missing folders, on Unix for the owner only (0700): the file
/// names hosts, accounts and key paths. Existing folders keep their
/// permissions.
pub(crate) fn create_private_dir_all(dir: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

fn create_parent_dir(path: &Path) -> anyhow::Result<()> {
    match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => create_private_dir_all(parent)
            .with_context(|| format!("could not create {}", parent.display())),
        _ => Ok(()),
    }
}

fn write_text(file: &mut File, tmp_path: &Path, text: &str) -> anyhow::Result<()> {
    file.write_all(text.as_bytes())
        .with_context(|| format!("could not write {}", tmp_path.display()))
}

/// Replaces `path` durably and atomically. A NEW temporary file beside
/// `path` (see `create_temp_beside`) gets its content from `fill`, then
/// `sync_all`, and only then comes the `rename`. Without `sync_all`, a power
/// cut after the `rename` but before the data reached the disk could leave
/// an empty or half `settings.toml`; `load_from` refuses a broken file, and
/// the user would be left without hosts. After the `rename` comes
/// `sync_parent_dir`.
///
/// `may_replace` runs right before the `rename`. If it returns `false`,
/// `path` stays untouched and the function returns `Ok(false)`. On every
/// error and on `false` the function removes its own temporary file.
///
/// The temporary file is in the same directory, not in the system's temp
/// directory: `rename` across file systems is NOT atomic (on Windows, without
/// `MOVEFILE_COPY_ALLOWED`, it is even a hard error). Within one file system,
/// `std::fs::rename` replaces an existing target atomically for readers, on
/// Windows as on POSIX.
///
/// `known_hosts::forget_host` replaces `known_hosts` on Android this way too,
/// and `known_hosts::remove_host_keys` writes `known_hosts.old` and replaces
/// `known_hosts` this way on the desktop.
pub(crate) fn replace_durably(
    path: &Path,
    fill: impl FnOnce(&mut File, &Path) -> anyhow::Result<()>,
    may_replace: impl FnMut() -> anyhow::Result<bool>,
) -> anyhow::Result<bool> {
    let (tmp_path, file) = create_temp_beside(path)?;
    let replaced = fill_and_rename(path, &tmp_path, file, fill, may_replace);
    if let Ok(true) = replaced {
        sync_parent_dir(path);
    } else {
        // `create_new` guarantees that this file is our own.
        let _ = std::fs::remove_file(&tmp_path);
    }
    replaced
}

fn fill_and_rename(
    path: &Path,
    tmp_path: &Path,
    mut file: File,
    fill: impl FnOnce(&mut File, &Path) -> anyhow::Result<()>,
    may_replace: impl FnMut() -> anyhow::Result<bool>,
) -> anyhow::Result<bool> {
    let write_context = || format!("could not write {}", tmp_path.display());
    let replace_context = || format!("could not replace {}", path.display());
    write_stage(WriteStage::BeforeTempWrite).with_context(write_context)?;
    fill(&mut file, tmp_path)?;
    file.sync_all().with_context(write_context)?;
    drop(file);
    write_stage(WriteStage::BeforeRename).with_context(replace_context)?;
    rename_when_allowed(tmp_path, path, may_replace).with_context(replace_context)
}

/// The waits between the attempts of `rename_when_allowed`, 310 ms in all.
const RENAME_RETRY_DELAYS: [std::time::Duration; 5] = [
    std::time::Duration::from_millis(10),
    std::time::Duration::from_millis(20),
    std::time::Duration::from_millis(40),
    std::time::Duration::from_millis(80),
    std::time::Duration::from_millis(160),
];

/// Replaces `to` with `from` if `may_replace` allows it; `Ok(false)` if not.
/// On Windows with short retries: if another process holds one of the two
/// files open for a moment, such as a virus scanner holding the file just
/// written, the replace fails with "used by another process"
/// (ERROR_SHARING_VIOLATION) or with ERROR_ACCESS_DENIED. After at most five
/// retries the last error is returned. Other errors, and other systems,
/// return at once.
///
/// `may_replace` runs before EVERY attempt, not only before the first: if
/// another instance saved during a wait, this state does not replace its
/// file (in `update_at` a new attempt then starts on its state).
fn rename_when_allowed(
    from: &Path,
    to: &Path,
    mut may_replace: impl FnMut() -> anyhow::Result<bool>,
) -> anyhow::Result<bool> {
    let mut delays = RENAME_RETRY_DELAYS.iter();
    loop {
        if !may_replace()? {
            return Ok(false);
        }
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(true),
            Err(error) if is_transient_lock(&error) => match delays.next() {
                Some(delay) => std::thread::sleep(*delay),
                None => return Err(error.into()),
            },
            Err(error) => return Err(error.into()),
        }
    }
}

#[cfg(windows)]
fn is_transient_lock(error: &std::io::Error) -> bool {
    // ERROR_ACCESS_DENIED (5), ERROR_SHARING_VIOLATION (32).
    matches!(error.raw_os_error(), Some(5) | Some(32))
}

#[cfg(not(windows))]
fn is_transient_lock(_error: &std::io::Error) -> bool {
    false
}

/// Counter for unique temporary names within this process.
static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// How many taken names `create_temp_beside` skips at most.
const TEMP_NAME_ATTEMPTS: u32 = 16;

/// Creates a new, empty file `<name>.<pid>.<counter>.tmp` beside `path`.
/// Process id and counter keep instances and calls that write at the same
/// time apart; `create_new` also makes sure that a foreign file is never
/// opened and emptied. If the name is taken already (a leftover of an
/// aborted run with the same process id), the next one is tried.
fn create_temp_beside(path: &Path) -> anyhow::Result<(PathBuf, File)> {
    let name = path
        .file_name()
        .with_context(|| format!("{} names no file", path.display()))?;
    let pid = std::process::id();
    let mut taken = 0;
    loop {
        let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let mut tmp_name = name.to_os_string();
        tmp_name.push(format!(".{pid}.{counter}.tmp"));
        let tmp_path = path.with_file_name(tmp_name);
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        // On Unix for the owner only (0600), like the key files: with the
        // rename these permissions hold for `settings.toml`, even if an older
        // version had created it more open.
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&tmp_path) {
            Ok(file) => return Ok((tmp_path, file)),
            Err(error)
                if error.kind() == ErrorKind::AlreadyExists && taken < TEMP_NAME_ATTEMPTS =>
            {
                taken += 1;
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("could not write {}", tmp_path.display()));
            }
        }
    }
}

/// From this age on, a temporary file of `create_temp_beside` counts as the
/// leftover of an aborted run. An instance keeps its temporary file for one
/// write only (write, `sync_all`, check, `rename`), which takes seconds even
/// on a slow disk, not minutes. A younger file may belong to a second
/// instance running at the same time, and so it stays.
const STALE_TEMP_AGE: Duration = Duration::from_secs(10 * 60);

/// The cleanup at start: on the desktop called from `lib.rs::run()` after
/// the migration, on Android in `setup`. If the app or the machine stops
/// between creating the temporary file and the `rename`, the file stays
/// beside `settings.toml`, and nothing else removes it. The cleanup never
/// holds up the start: errors come as a line on stderr, as for the
/// migration. If the path cannot be determined, it stays silent; the first
/// load reports the same error.
pub fn remove_stale_temp_files() {
    let Ok(path) = settings_path() else {
        return;
    };
    for error in remove_stale_temp_files_beside(&path, SystemTime::now()) {
        eprintln!("[settings] could not remove a leftover temporary file: {error:#}");
    }
}

/// The testable core of [`remove_stale_temp_files`]: removes beside `path`
/// every regular file whose name follows exactly the pattern of
/// `create_temp_beside` and whose modification time lies at least
/// [`STALE_TEMP_AGE`] before `now`. Everything else stays, even a file with
/// a modification time in the future. A missing folder (first run) is not an
/// error. Returns the errors from reading the folder, from checking and from
/// removing.
///
/// Between checking and removing, no foreign, fresh file can take the place
/// of the old leftover: while the leftover is there, `create_new` fails on
/// its name, and `create_temp_beside` takes the next one.
pub(crate) fn remove_stale_temp_files_beside(path: &Path, now: SystemTime) -> Vec<anyhow::Error> {
    let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
        return Vec::new();
    };
    let dir = parent_dir(path);
    let read_context = || format!("could not read {}", dir.display());
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Vec::new(),
        Err(error) => return vec![anyhow::Error::new(error).context(read_context())],
    };
    let mut errors = Vec::new();
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                errors.push(anyhow::Error::new(error).context(read_context()));
                continue;
            }
        };
        let name = entry.file_name();
        if !name
            .to_str()
            .is_some_and(|name| is_temp_name_of(name, file_name))
        {
            continue;
        }
        let tmp_path = entry.path();
        match is_stale_file(&entry, now) {
            Ok(true) => {}
            Ok(false) => continue,
            Err(error) => {
                errors.push(
                    anyhow::Error::new(error)
                        .context(format!("could not check {}", tmp_path.display())),
                );
                continue;
            }
        }
        match std::fs::remove_file(&tmp_path) {
            Ok(()) => {}
            // Already gone, for example through an instance starting at the
            // same time.
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => errors.push(
                anyhow::Error::new(error)
                    .context(format!("could not remove {}", tmp_path.display())),
            ),
        }
    }
    errors
}

/// `true` exactly for the names that `create_temp_beside` gives beside
/// `file_name`: `<file_name>.<pid>.<counter>.tmp`, both numbers decimal. The
/// fixed name `settings.toml.tmp` of older versions is not one of them.
fn is_temp_name_of(name: &str, file_name: &str) -> bool {
    let Some(numbers) = name
        .strip_prefix(file_name)
        .and_then(|rest| rest.strip_prefix('.'))
        .and_then(|rest| rest.strip_suffix(".tmp"))
    else {
        return false;
    };
    let is_number = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    numbers
        .split_once('.')
        .is_some_and(|(pid, counter)| is_number(pid) && is_number(counter))
}

/// A regular file at least [`STALE_TEMP_AGE`] old. `DirEntry::metadata`
/// follows no symbolic link: a link or folder under this name never comes
/// from `create_temp_beside` and stays.
fn is_stale_file(entry: &std::fs::DirEntry, now: SystemTime) -> std::io::Result<bool> {
    let metadata = entry.metadata()?;
    if !metadata.is_file() {
        return Ok(false);
    }
    let modified = metadata.modified()?;
    Ok(now
        .duration_since(modified)
        .is_ok_and(|age| age >= STALE_TEMP_AGE))
}

/// The folder of `path`; a bare file name is in the current folder.
fn parent_dir(path: &Path) -> &Path {
    match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    }
}

/// Makes the `rename` itself durable: on Unix the new directory entry is
/// safely on disk only after an `fsync` of the directory. Best effort only,
/// errors are dropped: some file systems refuse it, and the file is already
/// fully replaced at this point. On Windows, `std` offers no counterpart.
#[cfg(unix)]
fn sync_parent_dir(path: &Path) {
    if let Ok(dir) = File::open(parent_dir(path)) {
        let _ = dir.sync_all();
    }
}

#[cfg(not(unix))]
fn sync_parent_dir(_path: &Path) {}

/// A point in the write sequence where tests step in through `write_hook`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WriteStage {
    /// The temporary file exists but is still empty.
    BeforeTempWrite,
    /// The temporary file is fully written; next come the check before the
    /// replace and the `rename`.
    BeforeRename,
}

#[cfg(not(test))]
fn write_stage(_stage: WriteStage) -> std::io::Result<()> {
    Ok(())
}

#[cfg(test)]
fn write_stage(stage: WriteStage) -> std::io::Result<()> {
    write_hook::run(stage)
}

/// The hook for tests: an error at one point of the write sequence, or a
/// "second instance" that writes the file between read and replace. No
/// tricks with permissions, since the tests also run as root. Per thread, so
/// that tests running in parallel do not disturb each other; the tests call
/// the `_impl` functions of the settings commands directly, on the thread
/// that set the hook.
#[cfg(test)]
pub(crate) mod write_hook {
    use super::WriteStage;
    use std::cell::RefCell;

    type Hook = Box<dyn FnMut(WriteStage) -> std::io::Result<()>>;

    thread_local! {
        static HOOK: RefCell<Option<Hook>> = const { RefCell::new(None) };
    }

    /// Keeps the hook in place until the guard is dropped.
    #[must_use]
    pub(crate) struct Guard;

    impl Drop for Guard {
        fn drop(&mut self) {
            HOOK.with(|slot| slot.borrow_mut().take());
        }
    }

    pub(crate) fn set(hook: impl FnMut(WriteStage) -> std::io::Result<()> + 'static) -> Guard {
        HOOK.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
        Guard
    }

    /// During the call the hook is removed: if it writes the file itself (as
    /// a second instance), the write does not call the hook again.
    pub(super) fn run(stage: WriteStage) -> std::io::Result<()> {
        let Some(mut hook) = HOOK.with(|slot| slot.borrow_mut().take()) else {
            return Ok(());
        };
        let result = hook(stage);
        HOOK.with(|slot| *slot.borrow_mut() = Some(hook));
        result
    }
}

/// Temporary files left behind beside `path`.
#[cfg(test)]
pub(crate) fn temp_files_beside(path: &Path) -> Vec<PathBuf> {
    let prefix = format!("{}.", path.file_name().unwrap().to_string_lossy());
    let dir = parent_dir(path);
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut leftovers: Vec<PathBuf> = entries
        .filter_map(|entry| {
            let name = entry.ok()?.file_name().to_string_lossy().into_owned();
            (name.starts_with(&prefix) && name.ends_with(".tmp")).then(|| dir.join(name))
        })
        .collect();
    leftovers.sort();
    leftovers
}

#[cfg(test)]
mod tests {
    use super::*;

    // --- Version check ---

    /// The text the user reads (UX spec §10). It does not name the file
    /// version: the user can do nothing with it.
    const NEWER_FILE_TEXT: &str = "Your settings were saved by a newer aidevbridge. \
         Update aidevbridge to use them — the file was not changed.";

    #[test]
    fn unknown_future_version_is_refused_not_overwritten() {
        let toml = "version = 99\n";
        let err = parse_settings(toml).unwrap_err();
        assert_eq!(err.to_string(), NEWER_FILE_TEXT);
    }

    #[test]
    fn current_version_parses() {
        let toml = "version = 1\n";
        assert_eq!(parse_settings(toml).unwrap().version, 1);
    }

    // --- A missing `version` field is a parse error, not a silent assumption
    // of version 0. Without this test, a `#[serde(default)]` on `version`
    // (which a later edit might add by mistake, say to make `toml::from_str`
    // "more lenient" about ONE missing field) would stay green although it is
    // exactly the wrong direction: a file without a version would then parse
    // as version 0 (the oldest format) instead of being recognized as an
    // error.
    #[test]
    fn missing_version_key_is_a_parse_error_not_defaulted_to_zero() {
        let toml = "hosts = []\n";
        let err = parse_settings(toml)
            .expect_err("eine Datei ganz ohne `version`-Schluessel muss ein Parsefehler sein");
        // toml/serde word this as "missing field"; it must not be mistaken
        // for the "saved by a newer aidevbridge" message. `{err:#}`: the
        // whole cause chain, since `to_string()` shows only the outermost
        // context.
        let chain = format!("{err:#}");
        assert!(chain.contains("missing field"), "{chain}");
        assert!(
            !chain.contains(NEWER_FILE_TEXT),
            "ein fehlendes Feld ist ein anderer Fehler als 'zu neu': {chain}"
        );
    }

    #[test]
    fn host_entry_defaults_apply_when_the_toml_omits_them() {
        let toml = "\
version = 1
[[hosts]]
id = \"h1\"
label = \"Dev VM\"
hostname = \"192.0.2.10\"
user = \"u\"
";
        let s = parse_settings(toml).unwrap();
        assert_eq!(s.hosts.len(), 1);
        let h = &s.hosts[0];
        assert_eq!(h.port, 22);
        assert_eq!(h.tmux_socket, "agentbridge");
        assert_eq!(h.history_limit, 10_000);
        // A REAL, existing settings.toml of a user may never have written
        // `key_path`: without `#[serde(default)]` the parse above would
        // already fail, before this assertion.
        assert_eq!(h.key_path, None);
    }

    // --- load_from/save_to (file I/O, without a running app) ---

    fn unique_temp_path(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("aidevbridge_test_settings_{tag}_{nanos}.toml"))
    }

    #[test]
    fn load_from_missing_file_is_a_fresh_default_not_an_error() {
        let path = unique_temp_path("missing");
        assert!(!path.exists());
        let s =
            load_from(&path).expect("eine fehlende settings.toml ist ein Erststart, kein Fehler");
        assert_eq!(s, Settings::default());
    }

    #[test]
    fn save_then_load_round_trips_hosts() {
        let path = unique_temp_path("roundtrip");
        let s = Settings {
            version: CURRENT_VERSION,
            hosts: vec![
                // `key_path: None` is the MORE COMMON case (ssh-agent and
                // password hosts) and stays in the test: `toml` leaves a
                // `None` field out of its output, with no
                // `skip_serializing_if`, instead of refusing it as an
                // "unsupported None value". A test with `Some(..)` alone
                // would never check that.
                HostEntry {
                    id: "h1".into(),
                    label: "Dev VM".into(),
                    hostname: "192.0.2.10".into(),
                    user: "u".into(),
                    port: 22,
                    tmux_socket: "agentbridge".into(),
                    history_limit: 10_000,
                    key_path: None,
                    auth_kind: Some(AuthKind::Agent),
                    show_default_socket: true,
                },
                HostEntry {
                    id: "h2".into(),
                    label: "Staging".into(),
                    hostname: "192.0.2.20".into(),
                    user: "ops".into(),
                    port: 2222,
                    tmux_socket: "agentbridge".into(),
                    history_limit: 10_000,
                    key_path: Some("~/.ssh/id_ed25519".into()),
                    auth_kind: Some(AuthKind::Key),
                    show_default_socket: true,
                },
            ],
            ui: UiSettings::default(),
            workspace: Workspace::default(),
        };
        save_to(&path, &s).unwrap();
        let loaded = load_from(&path).unwrap();
        assert_eq!(loaded, s);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn save_to_creates_missing_parent_directories() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("aidevbridge_test_settings_dir_{nanos}"));
        let path = dir.join("settings.toml");
        assert!(!dir.exists());
        save_to(&path, &Settings::default()).unwrap();
        assert!(path.exists());
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&dir);
    }

    /// The file names hosts, accounts and key paths: on Unix the app creates
    /// it, and a missing folder, for the owner only. Other accounts on the
    /// machine could read it otherwise.
    #[cfg(unix)]
    #[test]
    fn save_to_creates_file_and_missing_directory_for_the_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("aidevbridge_test_settings_modes_{nanos}"));
        let path = dir.join("settings.toml");
        assert!(!dir.exists());
        save_to(&path, &Settings::default()).unwrap();
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&path), 0o600);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&dir);
    }

    /// A fresh, empty folder in the temp directory, and in it the path of a
    /// `settings.toml` that does not exist yet.
    fn fresh_settings_dir(tag: &str) -> (PathBuf, PathBuf) {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("aidevbridge_test_write_{tag}_{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.toml");
        (dir, path)
    }

    fn names_in(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn consecutive_saves_leave_no_temp_files() {
        let (dir, path) = fresh_settings_dir("consecutive");
        let mut s = Settings::default();
        save_to(&path, &s).unwrap();
        s.ui.theme = "slate".into();
        save_to(&path, &s).unwrap();
        update_at(&path, |current| {
            current.hosts.push(host_entry("a"));
            Ok(())
        })
        .unwrap();
        update_at(&path, |current| {
            current.hosts.push(host_entry("b"));
            Ok(())
        })
        .unwrap();

        assert_eq!(names_in(&dir), ["settings.toml"]);
        let loaded = load_from(&path).unwrap();
        assert_eq!(loaded.ui.theme, "slate");
        let ids: Vec<&str> = loaded.hosts.iter().map(|host| host.id.as_str()).collect();
        assert_eq!(ids, ["a", "b"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// When writing the temporary file fails, the old file stays the same
    /// byte for byte, and the save removes its own temporary file.
    #[test]
    fn a_failed_temp_write_keeps_the_file_and_leaves_no_temp_file() {
        let (dir, path) = fresh_settings_dir("temp_write_failure");
        let mut s = Settings::default();
        s.hosts.push(host_entry("a"));
        save_to(&path, &s).unwrap();
        let before = std::fs::read(&path).unwrap();

        let hook = write_hook::set(|stage| match stage {
            WriteStage::BeforeTempWrite => Err(std::io::Error::other("injected write failure")),
            WriteStage::BeforeRename => Ok(()),
        });
        let saved = save_to(&path, &Settings::default());
        let updated = update_at(&path, |current| {
            current.hosts.clear();
            Ok(())
        });
        drop(hook);

        for error in [saved.unwrap_err(), updated.unwrap_err()] {
            let chain = format!("{error:#}");
            assert!(chain.contains("could not write"), "{chain}");
            assert!(chain.contains("injected write failure"), "{chain}");
        }
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(names_in(&dir), ["settings.toml"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// When the replace fails, the same holds: the old file is untouched, and
    /// no temporary file is left.
    #[test]
    fn a_failed_replace_keeps_the_file_and_leaves_no_temp_file() {
        let (dir, path) = fresh_settings_dir("replace_failure");
        save_to(&path, &Settings::default()).unwrap();
        let before = std::fs::read(&path).unwrap();

        let hook = write_hook::set(|stage| match stage {
            WriteStage::BeforeTempWrite => Ok(()),
            WriteStage::BeforeRename => Err(std::io::Error::other("injected replace failure")),
        });
        let error = update_at(&path, |current| {
            current.hosts.push(host_entry("a"));
            Ok(())
        })
        .unwrap_err();
        drop(hook);

        let chain = format!("{error:#}");
        assert!(chain.contains("could not replace"), "{chain}");
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(names_in(&dir), ["settings.toml"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Opens `path` without any sharing, as a virus scanner may. While
    /// another process holds the fresh file, it retries for up to about a
    /// second.
    #[cfg(windows)]
    fn hold_exclusively(path: &Path) -> File {
        use std::os::windows::fs::OpenOptionsExt;
        for _ in 0..100 {
            match OpenOptions::new().read(true).share_mode(0).open(path) {
                Ok(file) => return file,
                Err(error) if is_transient_lock(&error) => {
                    std::thread::sleep(std::time::Duration::from_millis(10))
                }
                Err(error) => panic!("{error}"),
            }
        }
        panic!("{} stays held by another process", path.display())
    }

    /// While another handle keeps the target file open without
    /// FILE_SHARE_DELETE, the replace fails; once it lets go before the next
    /// attempt, the replace succeeds. The handle is closed in `may_replace`
    /// before the second attempt, without a thread and without an assumption
    /// about timing.
    #[cfg(windows)]
    #[test]
    fn rename_retries_while_another_handle_holds_the_file() {
        let (dir, path) = fresh_settings_dir("rename_held_briefly");
        std::fs::write(&path, "old").unwrap();
        let tmp = dir.join("settings.toml.held.tmp");
        std::fs::write(&tmp, "new").unwrap();
        let mut held = Some(hold_exclusively(&path));
        let mut calls = 0;
        let replaced = rename_when_allowed(&tmp, &path, || {
            calls += 1;
            if calls == 2 {
                held = None;
            }
            Ok(true)
        })
        .unwrap();
        assert!(replaced);
        assert_eq!(calls, 2);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
        assert!(!tmp.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// While the file stays held, the replace returns the last error after
    /// five retries; both files stay as they were.
    #[cfg(windows)]
    #[test]
    fn rename_gives_up_on_a_file_that_stays_held() {
        let (dir, path) = fresh_settings_dir("rename_held_long");
        std::fs::write(&path, "old").unwrap();
        let tmp = dir.join("settings.toml.held.tmp");
        std::fs::write(&tmp, "new").unwrap();
        let held = hold_exclusively(&path);
        let mut calls = 0;
        let error = rename_when_allowed(&tmp, &path, || {
            calls += 1;
            Ok(true)
        })
        .unwrap_err();
        drop(held);
        assert_eq!(calls, 1 + RENAME_RETRY_DELAYS.len());
        let io = error.downcast_ref::<std::io::Error>().unwrap();
        assert!(is_transient_lock(io), "{io:?}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "old");
        assert_eq!(std::fs::read_to_string(&tmp).unwrap(), "new");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// If another instance saves during a wait, the check before the retry
    /// forbids the replace: the other instance's file stays.
    #[cfg(windows)]
    #[test]
    fn rename_checks_again_before_each_retry() {
        let (dir, path) = fresh_settings_dir("rename_checked_again");
        std::fs::write(&path, "old").unwrap();
        let tmp = dir.join("settings.toml.held.tmp");
        std::fs::write(&tmp, "new").unwrap();
        let mut held = Some(hold_exclusively(&path));
        let mut calls = 0;
        let replaced = rename_when_allowed(&tmp, &path, || {
            calls += 1;
            if calls == 2 {
                held = None;
                std::fs::write(&path, "theirs").unwrap();
                return Ok(false);
            }
            Ok(true)
        })
        .unwrap();
        assert!(!replaced);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "theirs");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// An error from the change itself aborts without writing; a file that
    /// cannot be read is never overwritten.
    #[test]
    fn update_at_writes_nothing_when_the_change_or_the_file_is_refused() {
        let (dir, path) = fresh_settings_dir("refused");
        let error = update_at(&path, |_| -> anyhow::Result<()> {
            anyhow::bail!("refused")
        })
        .unwrap_err();
        assert_eq!(format!("{error:#}"), "refused");
        assert_eq!(names_in(&dir), Vec::<String>::new());

        std::fs::write(&path, "version = 99\n").unwrap();
        let mut ran = false;
        let error = update_at(&path, |_| {
            ran = true;
            Ok(())
        })
        .unwrap_err();
        assert!(!ran);
        assert!(format!("{error:#}").contains(NEWER_FILE_TEXT), "{error:#}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "version = 99\n");
        assert_eq!(names_in(&dir), ["settings.toml"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The settings commands run on worker threads, so several can call
    /// `update_at` at the same time. Within one process no change may get
    /// lost then, and none may report the "another window" conflict. Without
    /// `UPDATE_LOCK`, the pause in `change` would let every call read the
    /// same file before the first one writes.
    #[test]
    fn update_at_keeps_every_change_of_concurrent_callers_in_one_process() {
        const CALLERS: usize = 8;
        let (dir, path) = fresh_settings_dir("in_process_concurrent");
        save_to(&path, &Settings::default()).unwrap();
        let start = std::sync::Barrier::new(CALLERS);
        let results: Vec<anyhow::Result<()>> = std::thread::scope(|scope| {
            let callers: Vec<_> = (0..CALLERS)
                .map(|i| {
                    let (path, start) = (&path, &start);
                    scope.spawn(move || {
                        start.wait();
                        update_at(path, |current| {
                            std::thread::sleep(Duration::from_millis(20));
                            current.hosts.push(host_entry(&format!("t{i}")));
                            Ok(())
                        })
                    })
                })
                .collect();
            callers.into_iter().map(|c| c.join().unwrap()).collect()
        });

        for result in results {
            result.unwrap();
        }
        let mut ids: Vec<String> = load_from(&path)
            .unwrap()
            .hosts
            .into_iter()
            .map(|host| host.id)
            .collect();
        ids.sort();
        let expected: Vec<String> = (0..CALLERS).map(|i| format!("t{i}")).collect();
        assert_eq!(ids, expected);
        assert_eq!(names_in(&dir), ["settings.toml"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The counter-check of the "newer version -> do not overwrite"
    /// contract: a `load_from` that (wrongly) used `unwrap_or_default()`
    /// would swallow this error. This test shows that the error really
    /// reaches the caller instead of silently turning into an empty
    /// `Settings::default()` somewhere.
    #[test]
    fn load_from_a_newer_version_file_propagates_the_error_instead_of_defaulting() {
        let path = unique_temp_path("newer_version");
        std::fs::write(&path, "version = 99\n").unwrap();
        let err =
            load_from(&path).expect_err("eine neuere Version darf NIE als Default durchgehen");
        // `{err:#}`: the cause chain, not only the outermost context (which
        // names the path of the file).
        let chain = format!("{err:#}");
        assert!(chain.contains(&path.display().to_string()), "{chain}");
        assert!(chain.ends_with(NEWER_FILE_TEXT), "{chain}");
        let _ = std::fs::remove_file(&path);
    }

    // --- MVP spec §4.8: saving the kind of sign-in ---

    /// The file starts with `version = 1`, not straight with `[[hosts]]`:
    /// without a `version` key it would be a parse error anyway ("missing
    /// field version", see
    /// `missing_version_key_is_a_parse_error_not_defaulted_to_zero` above),
    /// not one about the missing `auth_kind`. With `version = 1` the test
    /// checks what MVP spec §4.8 asks for: a REAL, existing `settings.toml`
    /// (which always wrote `version` but never knew `auth_kind`) stays
    /// readable, and `effective_auth_kind()` derives the kind from
    /// `key_path`.
    #[test]
    fn old_settings_without_auth_kind_still_load_and_derive_the_kind() {
        let toml = r#"
version = 1

[[hosts]]
id = "h1"
label = "vm"
hostname = "192.0.2.20"
user = "u"
key_path = "C:/Users/x/.ssh/id_ed25519"

[[hosts]]
id = "h2"
label = "pw"
hostname = "192.0.2.21"
user = "u"
"#;
        let s = parse_settings(toml).unwrap();
        assert_eq!(s.hosts[0].effective_auth_kind(), AuthKind::Key);
        assert_eq!(s.hosts[1].effective_auth_kind(), AuthKind::Agent);
    }

    // --- UI v2 spec §12.3, §16.3: the [ui] section ---

    #[test]
    fn ui_section_is_optional_and_defaults_to_turquoise() {
        let s = parse_settings("version = 1\n").unwrap();
        assert_eq!(s.ui.theme, "turquoise");
        assert_eq!(s.ui, UiSettings::default());
    }

    #[test]
    fn ui_theme_is_read_from_the_file() {
        let s = parse_settings("version = 1\n\n[ui]\ntheme = \"slate\"\n").unwrap();
        assert_eq!(s.ui.theme, "slate");
    }

    #[test]
    fn ui_theme_round_trips_and_unknown_values_survive_as_strings() {
        let path = unique_temp_path("ui-theme");
        let mut s = Settings::default();
        s.ui.theme = "slate".to_string();
        save_to(&path, &s).unwrap();
        assert_eq!(load_from(&path).unwrap().ui.theme, "slate");
        // Rust does NOT check the value (UI v2 spec §12.3): the fallback is
        // in the frontend, so that it can show the unknown name.
        s.ui.theme = "sepia".to_string();
        save_to(&path, &s).unwrap();
        assert_eq!(load_from(&path).unwrap().ui.theme, "sepia");
        let _ = std::fs::remove_file(&path);
    }

    // --- UX spec §7.1, §9.2: terminal presets and the workspace ---

    fn host_entry(id: &str) -> HostEntry {
        HostEntry {
            id: id.into(),
            label: format!("vm {id}"),
            hostname: "192.0.2.20".into(),
            user: "u".into(),
            port: 22,
            tmux_socket: default_socket(),
            history_limit: default_history(),
            key_path: None,
            auth_kind: Some(AuthKind::Agent),
            show_default_socket: true,
        }
    }

    /// Every new field differs from its default, and the workspace points
    /// only at hosts that exist (`save_to` would drop the entries otherwise).
    fn full_settings() -> Settings {
        Settings {
            version: CURRENT_VERSION,
            hosts: vec![host_entry("host_a"), host_entry("host_b")],
            ui: UiSettings {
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
            },
            workspace: Workspace {
                layout: 4,
                tiles_version: TILES_VERSION_LIST,
                sidebar_collapsed: true,
                expanded: vec!["host_b".into(), "host_a".into()],
                connected: vec!["host_a".into()],
                tiles: vec![
                    TileEntry {
                        slot: 0,
                        host_id: "host_a".into(),
                        session: "work".into(),
                        foreign_session: None,
                        socket: None,
                    },
                    TileEntry {
                        slot: 3,
                        host_id: "host_b".into(),
                        session: "build".into(),
                        foreign_session: None,
                        socket: None,
                    },
                ],
                dirs: BTreeMap::from([
                    (
                        "host_a".to_string(),
                        HostDirs {
                            last: Some("/home/u/projekt".into()),
                            recent: vec!["/home/u/projekt".into(), "/srv/app".into()],
                        },
                    ),
                    (
                        "host_b".to_string(),
                        HostDirs {
                            last: None,
                            recent: Vec::new(),
                        },
                    ),
                ]),
            },
        }
    }

    /// A `settings.toml` as an existing user has it from a build before the
    /// terminal presets and the workspace: hosts and `[ui] theme`, none of
    /// the newer keys.
    const OLD_FILE: &str = r#"
version = 1

[[hosts]]
id = "host_0123456789abcdef"
label = "dev"
hostname = "192.0.2.20"
user = "u"
port = 22
tmux_socket = "agentbridge"
history_limit = 10000
auth_kind = "agent"

[ui]
theme = "slate"
"#;

    /// The file shape of the build before (without the new fields): the old
    /// app, still running, reads a file of the new version with exactly these
    /// types, without `deny_unknown_fields`, like the real predecessor.
    mod previous_build {
        #[derive(Debug, serde::Deserialize)]
        pub struct Settings {
            pub version: u32,
            #[serde(default)]
            pub hosts: Vec<super::HostEntry>,
            #[serde(default)]
            pub ui: Ui,
        }

        #[derive(Debug, serde::Deserialize)]
        pub struct Ui {
            #[serde(default = "theme")]
            pub theme: String,
        }

        impl Default for Ui {
            fn default() -> Self {
                Self { theme: theme() }
            }
        }

        fn theme() -> String {
            "turquoise".to_string()
        }
    }

    /// The file shape of 0.1.2, with `[workspace]` but without
    /// `tiles_version`: this is how 0.1.2 reads a file of the current
    /// format, without `deny_unknown_fields` and with the slot as `u8`. Its
    /// clamp rule (slot at most 3, at most four tiles) is in the test; it
    /// belongs to the predecessor, not to the type.
    // The fields are there so that the whole shape of 0.1.2 is parsed; the
    // test reads only some of them (rustc does not count `Deserialize` as
    // reading).
    #[allow(dead_code)]
    mod previous_release {
        use std::collections::BTreeMap;

        #[derive(Debug, serde::Deserialize)]
        pub struct Settings {
            pub version: u32,
            #[serde(default)]
            pub workspace: Workspace,
        }

        #[derive(Debug, Default, serde::Deserialize)]
        #[serde(default)]
        pub struct Workspace {
            pub layout: u8,
            pub sidebar_collapsed: bool,
            pub expanded: Vec<String>,
            pub connected: Vec<String>,
            pub tiles: Vec<TileEntry>,
            pub dirs: BTreeMap<String, HostDirs>,
        }

        #[derive(Debug, serde::Deserialize)]
        pub struct TileEntry {
            pub slot: u8,
            pub host_id: String,
            pub session: String,
        }

        #[derive(Debug, serde::Deserialize)]
        pub struct HostDirs {
            pub last: Option<String>,
            pub recent: Vec<String>,
        }
    }

    fn parse_ui(body: &str) -> UiSettings {
        parse_settings(&format!("version = 1\n\n[ui]\n{body}\n"))
            .unwrap()
            .ui
    }

    fn parse_workspace(body: &str) -> Workspace {
        parse_settings(&format!("version = 1\n\n[workspace]\n{body}\n"))
            .unwrap()
            .workspace
    }

    /// Old to new: an existing user's file (hosts, `[ui] theme`, nothing new)
    /// loads with every default.
    #[test]
    fn old_file_without_the_new_fields_loads_with_every_default() {
        let s = parse_settings(OLD_FILE).unwrap();
        assert_eq!(s.hosts.len(), 1);
        assert_eq!(s.ui.theme, "slate", "der vorhandene Wert bleibt");
        // The defaults as literals instead of through `Default::default()`:
        // this way a default that changed by mistake shows up too.
        assert_eq!(s.ui.terminal_font_size, 13);
        assert!(!s.ui.copy_on_select);
        assert!(s.ui.ctrl_cv_clipboard);
        assert!(
            !s.ui.screen_reader_mode,
            "ohne das Feld bleibt der Bildschirmleser-Modus aus"
        );
        assert!(
            s.ui.sidebar_rail,
            "ohne das Feld bleibt die Symbolleiste an"
        );
        assert!(
            !s.ui.notify_waiting,
            "nobody gets notifications without having asked for them"
        );
        assert_eq!(s.ui.right_click, "menu");
        assert!(s.ui.restore_workspace);
        assert_eq!(s.ui.sidebar_width, 240);
        assert_eq!(s.workspace.layout, 1);
        assert_eq!(
            s.workspace.tiles_version, 1,
            "fehlt der Schluessel: altes Modell"
        );
        assert!(!s.workspace.sidebar_collapsed);
        assert!(s.workspace.expanded.is_empty());
        assert!(s.workspace.connected.is_empty());
        assert!(s.workspace.tiles.is_empty());
        assert!(s.workspace.dirs.is_empty());
        assert_eq!(s.workspace, Workspace::default());
        assert_eq!(
            s.ui,
            UiSettings {
                theme: "slate".into(),
                ..UiSettings::default()
            }
        );
    }

    /// "New fields missing": a section that is there but lacks some of the
    /// new fields falls back to the default field by field; a file edited
    /// half by hand does not break.
    #[test]
    fn new_fields_missing_from_a_present_section_fall_back_one_by_one() {
        let s = parse_settings(
            "version = 1\n\n\
             [ui]\ntheme = \"slate\"\nterminal_font_size = 16\n\n\
             [workspace]\nlayout = 2\n\n\
             [workspace.dirs.h1]\nlast = \"/a\"\n\n\
             [workspace.dirs.h2]\nrecent = [\"/b\"]\n",
        )
        .unwrap();
        assert_eq!(s.ui.terminal_font_size, 16);
        assert_eq!(s.ui.sidebar_width, 240);
        assert!(s.ui.ctrl_cv_clipboard);
        assert!(s.ui.restore_workspace);
        assert_eq!(s.workspace.layout, 2);
        assert!(!s.workspace.sidebar_collapsed);
        assert!(s.workspace.tiles.is_empty());
        assert_eq!(
            s.workspace.dirs["h1"],
            HostDirs {
                last: Some("/a".into()),
                recent: Vec::new(),
            }
        );
        assert_eq!(
            s.workspace.dirs["h2"],
            HostDirs {
                last: None,
                recent: vec!["/b".into()],
            }
        );
        // Empty sections are valid as well.
        let empty = parse_settings("version = 1\n\n[ui]\n\n[workspace]\n").unwrap();
        assert_eq!(empty.ui, UiSettings::default());
        assert_eq!(empty.workspace, Workspace::default());
    }

    #[test]
    fn new_file_with_every_field_round_trips() {
        let path = unique_temp_path("full-roundtrip");
        let s = full_settings();
        save_to(&path, &s).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(load_from(&path).unwrap(), s, "{text}");
        for key in [
            "terminal_font_size = 16",
            "copy_on_select = true",
            "ctrl_cv_clipboard = false",
            "right_click = \"paste\"",
            "restore_workspace = false",
            "sidebar_width = 300",
            "screen_reader_mode = true",
            "sidebar_rail = false",
            "notify_waiting = true",
            "[workspace]",
            "layout = 4",
            "tiles_version = 2",
            "sidebar_collapsed = true",
        ] {
            assert!(text.contains(key), "{key} fehlt in:\n{text}");
        }
        let _ = std::fs::remove_file(&path);
    }

    /// New to old: the old app, still running, must keep reading a file of
    /// the new version.
    #[test]
    fn a_file_of_the_new_version_stays_readable_for_the_previous_build() {
        let path = unique_temp_path("previous-reader");
        save_to(&path, &full_settings()).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        let old: previous_build::Settings = toml::from_str(&text).unwrap_or_else(|error| {
            panic!("die alte App kann die neue Datei nicht lesen: {error}\n{text}")
        });
        assert_eq!(old.version, CURRENT_VERSION);
        assert_eq!(old.hosts.len(), 2);
        assert_eq!(old.ui.theme, "slate");
        let _ = std::fs::remove_file(&path);
    }

    /// Grid spec 2026-10-19 §4.6, the way back: 0.1.2 reads a file with nine
    /// tiles, skips `tiles_version` and keeps the first four by its rule, in
    /// slot order, and the derived `layout` 4 shows them all.
    #[test]
    fn the_previous_release_keeps_the_first_four_of_nine_tiles() {
        let path = unique_temp_path("previous-release");
        let mut settings = full_settings();
        settings.workspace.layout = 4;
        settings.workspace.tiles_version = TILES_VERSION_LIST;
        settings.workspace.tiles = (0..9)
            .map(|slot| TileEntry {
                slot,
                host_id: "host_a".into(),
                session: format!("s{slot}"),
                foreign_session: None,
                socket: None,
            })
            .collect();
        save_to(&path, &settings).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("tiles_version = 2"), "{text}");
        let old: previous_release::Settings = toml::from_str(&text).unwrap_or_else(|error| {
            panic!("0.1.2 kann die neue Datei nicht lesen: {error}\n{text}")
        });
        assert_eq!(old.version, CURRENT_VERSION);
        assert_eq!(old.workspace.layout, 4);
        let kept: Vec<&str> = old
            .workspace
            .tiles
            .iter()
            .filter(|tile| tile.slot <= 3)
            .take(4)
            .map(|tile| tile.session.as_str())
            .collect();
        assert_eq!(kept, ["s0", "s1", "s2", "s3"]);
        let _ = std::fs::remove_file(&path);
    }

    /// The same rule for future fields: no section refuses unknown keys. The
    /// test also covers the inline form of the tiles (UX spec §9.2).
    #[test]
    fn unknown_keys_in_every_section_are_ignored() {
        let s = parse_settings(
            "version = 1\nfuture = true\n\n\
             [ui]\ntheme = \"slate\"\nfuture = 1\n\n\
             [workspace]\nfuture = []\n\
             tiles = [{ slot = 0, host_id = \"h\", session = \"s\", future = 1 }]\n\n\
             [workspace.dirs.h]\nfuture = \"x\"\n",
        )
        .unwrap();
        assert_eq!(s.ui.theme, "slate");
        assert_eq!(
            s.workspace.tiles,
            vec![TileEntry {
                slot: 0,
                host_id: "h".into(),
                session: "s".into(),
                foreign_session: None,
                socket: None,
            }]
        );
        assert!(s.workspace.dirs.contains_key("h"));
    }

    // --- Clamp rules on load (UX spec §9.2) ---

    #[test]
    fn terminal_font_size_outside_10_to_20_falls_back_to_13() {
        // 256, 300, -1 and i64::MAX do not fit into `u8`: they fall back like
        // any other invalid value instead of making the whole file
        // unreadable.
        for (raw, want) in [
            (0, 13),
            (9, 13),
            (10, 10),
            (13, 13),
            (20, 20),
            (21, 13),
            (255, 13),
            (256, 13),
            (300, 13),
            (-1, 13),
            (i64::MAX, 13),
        ] {
            let ui = parse_ui(&format!("terminal_font_size = {raw}"));
            assert_eq!(ui.terminal_font_size, want, "{raw}");
        }
    }

    #[test]
    fn sidebar_width_outside_200_to_480_falls_back_to_240() {
        for (raw, want) in [
            (0, 240),
            (199, 240),
            (200, 200),
            (240, 240),
            (480, 480),
            (481, 240),
            (65_535, 240),
            (65_536, 240),
            (70_000, 240),
            (-5, 240),
        ] {
            let ui = parse_ui(&format!("sidebar_width = {raw}"));
            assert_eq!(ui.sidebar_width, want, "{raw}");
        }
    }

    #[test]
    fn right_click_other_than_menu_or_paste_falls_back_to_menu() {
        for (raw, want) in [
            ("menu", "menu"),
            ("paste", "paste"),
            ("Menu", "menu"),
            ("middle", "menu"),
            ("", "menu"),
        ] {
            let ui = parse_ui(&format!("right_click = \"{raw}\""));
            assert_eq!(ui.right_click, want, "{raw:?}");
        }
    }

    #[test]
    fn layout_other_than_1_2_or_4_falls_back_to_1() {
        for (raw, want) in [
            (0, 1),
            (1, 1),
            (2, 2),
            (3, 1),
            (4, 4),
            (5, 1),
            (8, 1),
            (255, 1),
            (256, 1),
            (-1, 1),
        ] {
            let workspace = parse_workspace(&format!("layout = {raw}"));
            assert_eq!(workspace.layout, want, "{raw}");
        }
    }

    /// Grid spec 2026-10-19 §4.6: a missing key means the file comes from the
    /// old slot model, even after 0.1.2 wrote it, since 0.1.2 does not know
    /// the key and leaves it out.
    #[test]
    fn tiles_version_is_1_when_missing_and_unknown_values_fall_back_to_1() {
        assert_eq!(parse_workspace("").tiles_version, TILES_VERSION_SLOTS);
        assert_eq!(
            parse_workspace("tiles_version = 2").tiles_version,
            TILES_VERSION_LIST
        );
        for value in ["0", "3", "-1", "300"] {
            assert_eq!(
                parse_workspace(&format!("tiles_version = {value}")).tiles_version,
                TILES_VERSION_SLOTS,
                "{value}"
            );
        }
    }

    #[test]
    fn tiles_with_a_slot_above_8_are_dropped_and_at_most_nine_remain() {
        let workspace = parse_workspace(
            r#"tiles = [
                { slot = 0, host_id = "h", session = "a" },
                { slot = 9, host_id = "h", session = "too-high" },
                { slot = 1, host_id = "h", session = "b" },
                { slot = 300, host_id = "h", session = "out-of-type" },
                { slot = -1, host_id = "h", session = "negative" },
                { slot = 2, host_id = "h", session = "c" },
                { slot = 3, host_id = "h", session = "d" },
                { slot = 4, host_id = "h", session = "e" },
                { slot = 5, host_id = "h", session = "f" },
                { slot = 6, host_id = "h", session = "g" },
                { slot = 7, host_id = "h", session = "i" },
                { slot = 8, host_id = "h", session = "j" },
                { slot = 8, host_id = "h", session = "tenth" },
            ]"#,
        );
        let sessions: Vec<&str> = workspace.tiles.iter().map(|t| t.session.as_str()).collect();
        assert_eq!(sessions, ["a", "b", "c", "d", "e", "f", "g", "i", "j"]);
    }

    /// A tile damaged by hand does not make the file unreadable. The host
    /// list stays, only the tile is dropped.
    #[test]
    fn a_tile_without_a_session_does_not_make_the_file_unreadable() {
        let s = parse_settings(
            "version = 1\n\n\
             [[hosts]]\nid = \"h1\"\nlabel = \"vm\"\nhostname = \"192.0.2.20\"\nuser = \"u\"\n\n\
             [workspace]\nlayout = 2\n\n\
             [[workspace.tiles]]\nslot = 0\nhost_id = \"h1\"\n\n\
             [[workspace.tiles]]\nslot = 1\nhost_id = \"h1\"\nsession = \"work\"\n",
        )
        .expect("eine Kachel ohne session darf die Datei nicht unlesbar machen");
        assert_eq!(s.hosts.len(), 1, "die Hostliste muss erhalten bleiben");
        assert_eq!(s.hosts[0].id, "h1");
        assert_eq!(s.workspace.layout, 2);
        assert_eq!(
            s.workspace.tiles,
            vec![TileEntry {
                slot: 1,
                host_id: "h1".into(),
                session: "work".into(),
                foreign_session: None,
                socket: None,
            }]
        );
    }

    #[test]
    fn tiles_missing_a_field_or_naming_nothing_are_dropped_and_valid_ones_stay() {
        // A missing slot is as invalid as a slot outside 0..=8 and does not
        // become slot 0 (the same reason as for `Narrow`).
        let workspace = parse_workspace(
            r#"tiles = [
                { slot = 0, host_id = "h", session = "keep-a" },
                { slot = 1, host_id = "h" },
                { slot = 2, session = "no-host" },
                { host_id = "h", session = "no-slot" },
                { slot = 3, host_id = "", session = "empty-host" },
                { slot = 3, host_id = "h", session = "" },
                {},
                { slot = 3, host_id = "h", session = "keep-b" },
            ]"#,
        );
        let sessions: Vec<&str> = workspace.tiles.iter().map(|t| t.session.as_str()).collect();
        assert_eq!(sessions, ["keep-a", "keep-b"]);
    }

    #[test]
    fn damaged_tiles_do_not_take_one_of_the_nine_places() {
        // Drop first, then cut to nine: damaged tiles at the front of the
        // list do not push out valid ones behind them.
        let workspace = parse_workspace(
            r#"tiles = [
                { slot = 0, host_id = "h" },
                { slot = 0, session = "x" },
                { slot = 0, host_id = "h", session = "a" },
                { slot = 1, host_id = "h", session = "b" },
                { slot = 2, host_id = "h", session = "c" },
                { slot = 3, host_id = "h", session = "d" },
                { slot = 4, host_id = "h", session = "e" },
                { slot = 5, host_id = "h", session = "f" },
                { slot = 6, host_id = "h", session = "g" },
                { slot = 7, host_id = "h", session = "i" },
                { slot = 8, host_id = "h", session = "j" },
            ]"#,
        );
        let sessions: Vec<&str> = workspace.tiles.iter().map(|t| t.session.as_str()).collect();
        assert_eq!(sessions, ["a", "b", "c", "d", "e", "f", "g", "i", "j"]);
    }

    /// Standard-socket spec 2026-10-25 §10, item 1: a host without the field,
    /// as in every file written before 0.2.2, shows the default socket; a
    /// host with the switch off keeps it off.
    #[test]
    fn the_default_socket_switch_is_on_unless_saved_off() {
        assert!(parse_settings(OLD_FILE).unwrap().hosts[0].show_default_socket);
        let path = unique_temp_path("default-socket-switch");
        let mut s = full_settings();
        s.hosts[0].show_default_socket = false;
        save_to(&path, &s).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("show_default_socket = false"), "{text}");
        let reloaded = parse_settings(&text).unwrap();
        assert!(!reloaded.hosts[0].show_default_socket);
        assert!(reloaded.hosts[1..]
            .iter()
            .all(|host| host.show_default_socket));
        let _ = std::fs::remove_file(&path);
    }

    /// Standard-socket spec 2026-10-25 §5: a foreign tile has an empty
    /// `session`, its name in `foreign_session` and `socket = "default"`;
    /// every mixed form is dropped on load. Saved, it keeps the empty
    /// `session` by which 0.2.0 and 0.2.1 drop it, and own tiles stay without
    /// the new keys.
    #[test]
    fn a_foreign_tile_survives_only_in_its_one_form() {
        let workspace = parse_workspace(
            r#"tiles = [
                { slot = 0, host_id = "h", session = "", foreign_session = "main", socket = "default" },
                { slot = 1, host_id = "h", foreign_session = "no-session-key", socket = "default" },
                { slot = 2, host_id = "h", session = "own", foreign_session = "both", socket = "default" },
                { slot = 3, host_id = "h", session = "", foreign_session = "no-socket" },
                { slot = 4, host_id = "h", session = "", foreign_session = "", socket = "default" },
                { slot = 5, host_id = "h", session = "", foreign_session = "app", socket = "app" },
                { slot = 6, host_id = "h", session = "own-with-socket", socket = "default" },
                { slot = 7, host_id = "h", session = "kept" },
            ]"#,
        );
        let kept: Vec<_> = workspace
            .tiles
            .iter()
            .map(|t| (t.slot, t.session.as_str(), t.foreign_session.as_deref()))
            .collect();
        assert_eq!(
            kept,
            [
                (0, "", Some("main")),
                (1, "", Some("no-session-key")),
                (7, "kept", None)
            ]
        );

        let path = unique_temp_path("foreign-tile");
        let mut s = full_settings();
        s.workspace.tiles = vec![
            TileEntry {
                slot: 0,
                host_id: "host_a".into(),
                session: String::new(),
                foreign_session: Some("main".into()),
                socket: Some("default".into()),
            },
            TileEntry {
                slot: 1,
                host_id: "host_a".into(),
                session: "work".into(),
                foreign_session: None,
                socket: None,
            },
        ];
        save_to(&path, &s).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(text.matches("foreign_session").count(), 1, "{text}");
        assert_eq!(text.matches("socket = \"default\"").count(), 1, "{text}");
        let old: previous_release::Settings = toml::from_str(&text).unwrap();
        assert_eq!(
            old.workspace.tiles[0].session, "",
            "0.2.x drops an empty session"
        );
        assert_eq!(
            parse_settings(&text).unwrap().workspace.tiles,
            s.workspace.tiles
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn saving_drops_a_tile_with_an_empty_session() {
        let path = unique_temp_path("save-drops-damaged-tiles");
        let mut s = full_settings();
        // A known host, so that dropping unknown hosts does not catch the
        // tile first.
        s.workspace.tiles.push(TileEntry {
            slot: 2,
            host_id: "host_a".into(),
            session: String::new(),
            foreign_session: None,
            socket: None,
        });
        save_to(&path, &s).unwrap();
        // Without `parse_settings` on purpose: it is the file itself that
        // holds only the valid tiles, not a filtering reader.
        let raw: Settings = toml::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let sessions: Vec<&str> = raw
            .workspace
            .tiles
            .iter()
            .map(|t| t.session.as_str())
            .collect();
        assert_eq!(sessions, ["work", "build"]);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn recent_dirs_keep_the_first_five_absolute_paths() {
        let workspace = parse_workspace(
            r#"
[workspace.dirs.h]
last = "relative/dir"
recent = ["rel", "/a", "~/home", "C:\\win", "C:win", "", "/b", "/c\u001bd", "/c", "/d", "/e", "/f", "/g"]

[workspace.dirs.h2]
last = "/x"
"#,
        );
        let h = &workspace.dirs["h"];
        // Filter first, then truncate: five valid entries, not five entries
        // of which some were invalid. Remote paths are POSIX paths or paths
        // of a Windows host, whatever system the app runs on:
        // `Path::is_absolute` would decide by the local one.
        assert_eq!(h.recent, ["/a", "C:\\win", "/b", "/c", "/d"]);
        assert_eq!(
            h.last, None,
            "ein nicht absoluter Pfad gilt auch als last nicht"
        );
        assert_eq!(workspace.dirs["h2"].last.as_deref(), Some("/x"));
    }

    // --- Clamping and dropping on save ---

    #[test]
    fn saving_clamps_out_of_range_values_in_the_written_file() {
        let path = unique_temp_path("save-clamps");
        let mut s = full_settings();
        s.ui.terminal_font_size = 99;
        s.ui.sidebar_width = 5;
        s.ui.right_click = "bogus".into();
        s.workspace.layout = 3;
        s.workspace.tiles.push(TileEntry {
            slot: 9,
            host_id: "host_a".into(),
            session: "high".into(),
            foreign_session: None,
            socket: None,
        });
        s.workspace.dirs.get_mut("host_a").unwrap().recent =
            (0..8).map(|i| format!("/d{i}")).collect();
        save_to(&path, &s).unwrap();
        // Without `parse_settings` on purpose: it is the file itself that
        // holds the values that fell back to their defaults, not a clamping
        // reader.
        let raw: Settings = toml::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(raw.ui.terminal_font_size, 13);
        assert_eq!(raw.ui.sidebar_width, 240);
        assert_eq!(raw.ui.right_click, "menu");
        assert_eq!(raw.workspace.layout, 1);
        assert_eq!(raw.workspace.tiles.len(), 2);
        assert_eq!(raw.workspace.dirs["host_a"].recent.len(), 5);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn saving_drops_workspace_entries_of_unknown_hosts_but_loading_keeps_them() {
        let text = "version = 1\n\n\
             [[hosts]]\nid = \"h1\"\nlabel = \"vm\"\nhostname = \"192.0.2.20\"\nuser = \"u\"\n\n\
             [workspace]\n\
             expanded = [\"h1\", \"ghost\"]\n\
             connected = [\"ghost\", \"h1\"]\n\
             tiles = [{ slot = 0, host_id = \"ghost\", session = \"a\" }, { slot = 1, host_id = \"h1\", session = \"b\" }]\n\n\
             [workspace.dirs.ghost]\nlast = \"/g\"\n\n\
             [workspace.dirs.h1]\nlast = \"/h\"\n";
        let loaded = parse_settings(text).unwrap();
        // Loading drops no entry of an unknown host (UX spec §9.2: that
        // happens only on save).
        assert_eq!(loaded.workspace.expanded, ["h1", "ghost"]);
        assert_eq!(loaded.workspace.connected, ["ghost", "h1"]);
        assert_eq!(loaded.workspace.tiles.len(), 2);
        assert_eq!(loaded.workspace.dirs.len(), 2);

        let path = unique_temp_path("save-prunes");
        save_to(&path, &loaded).unwrap();
        let written = std::fs::read_to_string(&path).unwrap();
        assert!(!written.contains("ghost"), "{written}");
        let saved = load_from(&path).unwrap();
        assert_eq!(saved.workspace.expanded, ["h1"]);
        assert_eq!(saved.workspace.connected, ["h1"]);
        assert_eq!(saved.workspace.tiles.len(), 1);
        assert_eq!(saved.workspace.tiles[0].session, "b");
        assert_eq!(
            saved
                .workspace
                .dirs
                .keys()
                .map(String::as_str)
                .collect::<Vec<_>>(),
            ["h1"]
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn forgetting_a_host_removes_it_from_every_workspace_list() {
        let mut workspace = full_settings().workspace;
        workspace.forget_host("host_a");
        assert_eq!(workspace.expanded, ["host_b"]);
        assert!(workspace.connected.is_empty());
        let tile_hosts: Vec<&str> = workspace.tiles.iter().map(|t| t.host_id.as_str()).collect();
        assert_eq!(tile_hosts, ["host_b"]);
        assert_eq!(
            workspace
                .dirs
                .keys()
                .map(String::as_str)
                .collect::<Vec<_>>(),
            ["host_b"]
        );
        // Layout and sidebar belong to no host.
        assert_eq!(workspace.layout, 4);
        assert!(workspace.sidebar_collapsed);
    }

    // --- Error text of a broken file ---

    #[test]
    fn load_from_a_broken_file_names_the_path_and_the_toml_position() {
        let path = unique_temp_path("broken");
        std::fs::write(&path, "version = 1\n\n[ui]\ntheme = \n").unwrap();
        let error = format!("{:#}", load_from(&path).unwrap_err());
        assert!(error.contains(&path.display().to_string()), "{error}");
        assert!(error.contains("line 4, column"), "{error}");
        let _ = std::fs::remove_file(&path);
    }

    /// `commands::is_acceptable_remote_path` calls this rule (absolute,
    /// without control characters); its test is here.
    #[test]
    fn remote_paths_are_posix_absolute_without_control_characters() {
        for ok in ["/", "/home/u/projekt", "/tmp/a b"] {
            assert!(is_absolute_remote_path(ok), "{ok:?}");
        }
        for bad in [
            "",
            "rel",
            "./x",
            "~/x",
            "C:\\x",
            "\\\\host\\share",
            "/a\nb",
            "/a\0b",
            "/a\x1bb",
        ] {
            assert!(!is_absolute_remote_path(bad), "{bad:?}");
        }
    }

    // --- Test isolation (UX spec §9.3) ---

    fn test_dir() -> PathBuf {
        std::env::temp_dir().join("abtest_ux_1")
    }

    #[test]
    #[cfg(debug_assertions)]
    fn socket_override_accepts_test_socket_names() {
        let longest = "a".repeat(48);
        for raw in ["abtest_ux_1", "A-z_09", "x", longest.as_str()] {
            assert_eq!(socket_override(Some(raw)).as_deref(), Some(raw));
        }
    }

    #[test]
    fn socket_override_rejects_reserved_and_malformed_names() {
        let too_long = "a".repeat(49);
        for raw in [
            "agentbridge",
            "AgentBridge",
            "default",
            "DEFAULT",
            "",
            too_long.as_str(),
            "a b",
            "a/b",
            "../x",
            "a.b",
            "ä",
            "x\n",
        ] {
            assert_eq!(socket_override(Some(raw)), None, "{raw:?}");
        }
        assert_eq!(socket_override(None), None);
    }

    #[test]
    #[cfg(debug_assertions)]
    fn settings_dir_override_accepts_an_absolute_directory() {
        assert_eq!(settings_dir_override(test_dir().to_str()), Some(test_dir()));
    }

    #[test]
    fn settings_dir_override_rejects_empty_and_relative_paths() {
        for raw in ["", "   ", "relative", "relative/dir", "./x"] {
            assert_eq!(settings_dir_override(Some(raw)), None, "{raw:?}");
        }
        assert_eq!(settings_dir_override(None), None);
    }

    /// `settings.toml` is in the folder named after the identifier, like
    /// `.window-state.json` (lib.rs).
    #[test]
    fn settings_path_without_override_stays_in_the_config_directory() {
        let path = settings_path_from(None).unwrap();
        let folder = Path::new("io.github.itbrain258.aidevbridge");
        assert!(path.ends_with(folder.join("settings.toml")));
    }

    /// The folder replaces the identifier's folder, and `settings.toml` is
    /// right in it. A value that is set but invalid is an error: falling back
    /// silently to the user's real file would mean that a test instance
    /// writes it.
    #[test]
    #[cfg(debug_assertions)]
    fn settings_path_uses_the_override_and_refuses_an_invalid_one() {
        assert_eq!(
            settings_path_from(test_dir().to_str()).unwrap(),
            test_dir().join("settings.toml")
        );
        let error = settings_path_from(Some("relative"))
            .unwrap_err()
            .to_string();
        assert!(error.contains(SETTINGS_DIR_ENV), "{error}");
    }

    /// Standard-socket spec 2026-10-25 §6.1: the default socket under the
    /// same rules; an invalid name does not fall back silently to the real
    /// one.
    #[test]
    #[cfg(debug_assertions)]
    fn default_socket_name_uses_the_override_and_refuses_an_invalid_one() {
        assert_eq!(default_socket_name_from(None), Ok("default".to_string()));
        assert_eq!(
            default_socket_name_from(Some("abtest_dflt_1")),
            Ok("abtest_dflt_1".to_string())
        );
        for raw in ["agentbridge", "default", "a b", ""] {
            let error = default_socket_name_from(Some(raw)).unwrap_err();
            assert!(error.contains(TMUX_DEFAULT_SOCKET_ENV), "{raw:?}: {error}");
        }
    }

    /// As above: a socket name that is set but invalid does not fall back
    /// silently to the production socket.
    #[test]
    #[cfg(debug_assertions)]
    fn app_socket_uses_the_override_and_refuses_an_invalid_one() {
        assert_eq!(app_socket_from(None), Ok(default_socket()));
        assert_eq!(
            app_socket_from(Some("abtest_ux_1")),
            Ok("abtest_ux_1".to_string())
        );
        for raw in ["agentbridge", "a b", ""] {
            let error = app_socket_from(Some(raw)).unwrap_err();
            assert!(error.contains(TMUX_SOCKET_ENV), "{raw:?}: {error}");
        }
    }

    /// A release build ignores both variables of UX spec §9.3, valid or not.
    #[test]
    #[cfg(not(debug_assertions))]
    fn release_builds_ignore_both_variables() {
        assert_eq!(socket_override(Some("abtest_ux_1")), None);
        assert_eq!(settings_dir_override(test_dir().to_str()), None);
        let default_path = settings_path_from(None).unwrap();
        for raw in [test_dir().to_str(), Some("relative")] {
            assert_eq!(settings_path_from(raw).unwrap(), default_path);
        }
        for raw in [Some("abtest_ux_1"), Some("a b")] {
            assert_eq!(app_socket_from(raw), Ok(default_socket()));
        }
    }

    // --- Migration from the folder of 0.1.2 ---

    /// A `settings.toml` from 0.1.2 with one host.
    const LEGACY_SETTINGS: &str = r#"version = 1

[[hosts]]
id = "h1"
label = "Test VM"
hostname = "192.0.2.10"
user = "dev"
"#;

    /// The paths of a fresh folder in the temp directory and of the old and
    /// the new folder in it; none of them is created yet.
    fn migration_dirs(tag: &str) -> (PathBuf, PathBuf, PathBuf) {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = std::env::temp_dir().join(format!("aidevbridge_test_migration_{tag}_{nanos}"));
        let legacy = base.join(LEGACY_SETTINGS_DIR_NAME);
        let new = base.join(SETTINGS_DIR_NAME);
        (base, legacy, new)
    }

    /// An old folder with `settings.toml` and two leftovers that do not move.
    fn write_legacy_folder(legacy: &Path) {
        std::fs::create_dir_all(legacy).unwrap();
        std::fs::write(legacy.join("settings.toml"), LEGACY_SETTINGS).unwrap();
        std::fs::write(legacy.join("settings.toml.tmp"), "halb geschrieben").unwrap();
        std::fs::write(legacy.join("notes.txt"), "vom Nutzer").unwrap();
    }

    /// The name and content of every file in a folder, sorted.
    fn folder_files(dir: &Path) -> Vec<(String, Vec<u8>)> {
        let mut files: Vec<(String, Vec<u8>)> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| {
                let entry = entry.unwrap();
                let name = entry.file_name().to_string_lossy().into_owned();
                (name, std::fs::read(entry.path()).unwrap())
            })
            .collect();
        files.sort();
        files
    }

    #[test]
    fn legacy_settings_are_copied_once_and_the_old_folder_stays_unchanged() {
        let (base, legacy, new) = migration_dirs("copy");
        write_legacy_folder(&legacy);
        let before = folder_files(&legacy);

        assert_eq!(
            copy_legacy_settings(&legacy, &new).unwrap(),
            Migration::Copied
        );
        assert_eq!(
            folder_files(&new),
            vec![(
                "settings.toml".to_string(),
                LEGACY_SETTINGS.as_bytes().to_vec()
            )]
        );
        let loaded = load_from(&new.join("settings.toml")).unwrap();
        assert_eq!(loaded.hosts[0].hostname, "192.0.2.10");
        assert_eq!(loaded.hosts[0].tmux_socket, "agentbridge");

        // The next start does not copy again: the new file, changed in the
        // meantime, stays as it is.
        std::fs::write(new.join("settings.toml"), "version = 1\n").unwrap();
        assert_eq!(
            copy_legacy_settings(&legacy, &new).unwrap(),
            Migration::NotNeeded
        );
        assert_eq!(
            std::fs::read_to_string(new.join("settings.toml")).unwrap(),
            "version = 1\n"
        );
        assert_eq!(folder_files(&legacy), before);
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// The trigger is the missing file: the window-state plugin creates the
    /// new folder when it writes `.window-state.json`, so the folder exists
    /// once the app ran without a migration.
    #[test]
    fn a_folder_with_only_the_window_state_still_gets_the_settings() {
        let (base, legacy, new) = migration_dirs("window_state");
        write_legacy_folder(&legacy);
        std::fs::create_dir_all(&new).unwrap();
        std::fs::write(new.join(".window-state.json"), "{}").unwrap();

        assert_eq!(
            copy_legacy_settings(&legacy, &new).unwrap(),
            Migration::Copied
        );
        assert_eq!(
            std::fs::read_to_string(new.join("settings.toml")).unwrap(),
            LEGACY_SETTINGS
        );
        assert_eq!(
            std::fs::read_to_string(new.join(".window-state.json")).unwrap(),
            "{}"
        );
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn without_an_old_settings_file_nothing_is_created() {
        let (base, legacy, new) = migration_dirs("no_legacy");
        assert_eq!(
            copy_legacy_settings(&legacy, &new).unwrap(),
            Migration::NoLegacy
        );
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("notes.txt"), "vom Nutzer").unwrap();
        assert_eq!(
            copy_legacy_settings(&legacy, &new).unwrap(),
            Migration::NoLegacy
        );
        // A folder named `settings.toml` is not an old file.
        std::fs::create_dir_all(legacy.join("settings.toml")).unwrap();
        assert_eq!(
            copy_legacy_settings(&legacy, &new).unwrap(),
            Migration::NoLegacy
        );
        assert!(!new.exists());
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// If the old file cannot be checked, that is an error with its line on
    /// stderr, not a silent `NoLegacy`; nothing is copied. A NUL character in
    /// the path triggers this portably: `std::fs` refuses it with
    /// `InvalidInput` on Windows as on Unix, without touching the file
    /// system. A path through a file does not work for this: Windows reports
    /// it as `NotFound`.
    #[test]
    fn an_old_settings_file_that_cannot_be_checked_is_reported_not_skipped() {
        let (base, _, new) = migration_dirs("unchecked");
        let legacy = base.join("agent\0bridge");
        let error = copy_legacy_settings(&legacy, &new).unwrap_err();
        assert!(format!("{error:#}").contains("could not read"), "{error:#}");
        assert!(!new.exists());
    }

    /// If the copy fails, no `settings.toml` is left behind: the app starts
    /// with the defaults, and the next start tries again. `write_hook`
    /// injects the error before the temporary file is written; that file is
    /// removed as well.
    #[test]
    fn a_failed_copy_starts_with_defaults_and_is_retried_on_the_next_start() {
        let (base, legacy, new) = migration_dirs("failure");
        write_legacy_folder(&legacy);
        let before = folder_files(&legacy);

        let hook = write_hook::set(|stage| match stage {
            WriteStage::BeforeTempWrite => Err(std::io::Error::other("injected copy failure")),
            WriteStage::BeforeRename => Ok(()),
        });
        let error = copy_legacy_settings(&legacy, &new).unwrap_err();
        drop(hook);
        assert!(
            format!("{error:#}").contains("injected copy failure"),
            "{error:#}"
        );
        assert_eq!(folder_files(&new), Vec::new(), "keine Datei bleibt liegen");
        assert_eq!(
            load_from(&new.join("settings.toml")).unwrap(),
            Settings::default()
        );
        assert_eq!(folder_files(&legacy), before);

        assert_eq!(
            copy_legacy_settings(&legacy, &new).unwrap(),
            Migration::Copied
        );
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// If a second instance starting at the same time creates
    /// `settings.toml` while the migration copies, its file wins: the
    /// migration does not replace it and leaves no temporary file.
    #[test]
    fn a_settings_file_written_during_the_copy_is_not_replaced() {
        let (base, legacy, new) = migration_dirs("concurrent");
        write_legacy_folder(&legacy);
        let target = new.join("settings.toml");
        let other = target.clone();
        let hook = write_hook::set(move |stage| {
            if stage == WriteStage::BeforeRename {
                std::fs::write(&other, "version = 1\n")?;
            }
            Ok(())
        });
        let migration = copy_legacy_settings(&legacy, &new).unwrap();
        drop(hook);
        assert_eq!(migration, Migration::NotNeeded);
        assert_eq!(
            folder_files(&new),
            vec![("settings.toml".to_string(), b"version = 1\n".to_vec())]
        );
        std::fs::remove_dir_all(&base).unwrap();
    }

    // --- Removing leftover temporary files at start ---

    /// Sets the modification time of `path` to `age` before `now`.
    fn age_file(path: &Path, now: SystemTime, age: Duration) {
        OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(now - age)
            .unwrap();
    }

    /// A leftover of an aborted run, older than `STALE_TEMP_AGE`, is removed
    /// at start, even one of another process id. One name comes from
    /// `create_temp_beside` itself, so that the pattern and the creation
    /// cannot drift apart.
    #[test]
    fn startup_cleanup_removes_an_old_leftover_temp_file() {
        let (dir, path) = fresh_settings_dir("stale_temp");
        save_to(&path, &Settings::default()).unwrap();
        let settings_before = std::fs::read(&path).unwrap();
        let (own, file) = create_temp_beside(&path).unwrap();
        drop(file);
        let other = dir.join("settings.toml.4294967295.0.tmp");
        std::fs::write(&other, "halb geschrieben").unwrap();
        let now = SystemTime::now();
        age_file(&own, now, STALE_TEMP_AGE + Duration::from_secs(1));
        age_file(&other, now, Duration::from_secs(24 * 60 * 60));

        let errors = remove_stale_temp_files_beside(&path, now);
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(names_in(&dir), ["settings.toml"]);
        assert_eq!(std::fs::read(&path).unwrap(), settings_before);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Everything else stays: a young temporary file, as a second instance
    /// running at the same time is writing it (even one just under the age
    /// limit), `settings.toml` itself, files with other names (among them
    /// the fixed name of older versions) and the old folder the migration
    /// reads from. A missing folder is not an error.
    #[test]
    fn startup_cleanup_keeps_young_temp_files_and_every_other_file() {
        let (base, legacy, new) = migration_dirs("cleanup_keeps");
        let path = new.join("settings.toml");
        assert!(remove_stale_temp_files_beside(&path, SystemTime::now()).is_empty());

        write_legacy_folder(&legacy);
        std::fs::write(legacy.join("settings.toml.7.0.tmp"), "Rest im alten Ordner").unwrap();
        save_to(&path, &Settings::default()).unwrap();
        let names = [
            "settings.toml.4242.0.tmp",
            "settings.toml.4242.1.tmp",
            "settings.toml.tmp",
            "settings.toml.12.tmp",
            "settings.toml.1.2.3.tmp",
            "settings.toml.a.1.tmp",
            "settings.toml.1..tmp",
            "settings.toml.-1.2.tmp",
            "settings.toml.1.2.tmp.bak",
            "settings.toml.1.2.TMP",
            "other.toml.1.2.tmp",
            ".window-state.json",
        ];
        for name in names {
            std::fs::write(new.join(name), name).unwrap();
        }
        let now = SystemTime::now();
        let day = Duration::from_secs(24 * 60 * 60);
        // names[0] stays as young as it was just written.
        age_file(
            &new.join(names[1]),
            now,
            STALE_TEMP_AGE - Duration::from_secs(60),
        );
        for name in &names[2..] {
            age_file(&new.join(name), now, day);
        }
        age_file(&path, now, day);
        for entry in std::fs::read_dir(&legacy).unwrap() {
            age_file(&entry.unwrap().path(), now, day);
        }
        let new_before = folder_files(&new);
        let legacy_before = folder_files(&legacy);

        let errors = remove_stale_temp_files_beside(&path, now);
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(folder_files(&new), new_before);
        assert_eq!(folder_files(&legacy), legacy_before);
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// `settings.toml` is in the identifier's folder, like
    /// `.window-state.json`; if the identifier changes, the folder has to
    /// follow.
    #[test]
    fn settings_folder_is_the_tauri_identifier() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["identifier"], SETTINGS_DIR_NAME);
    }

    #[test]
    fn migration_uses_the_real_folders_without_a_test_override() {
        let config = test_dir().join("config");
        for debug in [false, true] {
            assert_eq!(
                migration_dirs_from(debug, None, None, Some(config.clone())),
                Some((
                    config.join("agentbridge"),
                    config.join("io.github.itbrain258.aidevbridge")
                ))
            );
            assert_eq!(migration_dirs_from(debug, None, None, None), None);
        }
    }

    /// As in a release build, which calls `migration_dirs_from` with
    /// `cfg!(debug_assertions)`, that is `false`: test variables that are set
    /// change nothing, the real folders stay. An ordinary test, so that this
    /// branch runs in every build.
    #[test]
    fn without_debug_the_migration_ignores_the_test_variables() {
        let config = test_dir().join("config");
        let new = test_dir().join("new");
        let old = test_dir().join("old");
        let real = Some((
            config.join("agentbridge"),
            config.join("io.github.itbrain258.aidevbridge"),
        ));
        for (raw_new, raw_old) in [
            (new.to_str(), old.to_str()),
            (new.to_str(), None),
            (Some("relative"), Some("relative")),
        ] {
            assert_eq!(
                migration_dirs_from(false, raw_new, raw_old, Some(config.clone())),
                real
            );
        }
    }

    /// A test instance never reads the user's real old folder: without
    /// `AIDEVBRIDGE_LEGACY_SETTINGS_DIR` it migrates nothing.
    #[test]
    #[cfg(debug_assertions)]
    fn a_test_instance_migrates_only_from_its_own_old_folder() {
        let config = Some(test_dir().join("config"));
        let new = test_dir().join("new");
        let old = test_dir().join("old");
        assert_eq!(
            migration_dirs_from(true, new.to_str(), None, config.clone()),
            None
        );
        assert_eq!(
            migration_dirs_from(true, new.to_str(), Some("relative"), config.clone()),
            None
        );
        assert_eq!(
            migration_dirs_from(true, Some("relative"), old.to_str(), config.clone()),
            None
        );
        assert_eq!(
            migration_dirs_from(true, new.to_str(), old.to_str(), config),
            Some((old, new))
        );
    }

    /// The other direction: `AIDEVBRIDGE_LEGACY_SETTINGS_DIR` works only
    /// together with `AIDEVBRIDGE_SETTINGS_DIR`. Set alone, it changes
    /// nothing even in a debug build: the real folders stay, as without the
    /// variable.
    #[test]
    fn the_legacy_variable_alone_keeps_the_real_folders() {
        let config = test_dir().join("config");
        let old = test_dir().join("old");
        let real = Some((
            config.join("agentbridge"),
            config.join("io.github.itbrain258.aidevbridge"),
        ));
        for raw_old in [old.to_str(), Some("relative")] {
            assert_eq!(
                migration_dirs_from(true, None, raw_old, Some(config.clone())),
                real
            );
        }
    }
}
