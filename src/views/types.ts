// The DTO types of the backend commands and events, shared by the frontend.
// Each mirrors a serde type of the Rust side, such as
// `ssh::config_parser::SshConfigHost`, `settings::HostEntry` and the DTOs in
// `commands`.

export interface SshConfigHost {
  alias: string;
  hostname: string | null;
  user: string | null;
  port: number | null;
  /** The first `IdentityFile` that exists, else the first, with a leading
   * `~/` already resolved. `null` without a usable one. Without this field
   * every chosen suggestion would lose its key and silently fall back to
   * ssh-agent -- a service that is DISABLED by default on Windows 11
   * (spec 2026-07-25 §8.4). */
  identity_file: string | null;
}

export interface HostEntry {
  id: string;
  label: string;
  hostname: string;
  user: string;
  port: number;
  tmux_socket: string;
  history_limit: number;
  // The stored key path that connecting passes on -- a hard-coded
  // `key_path: null` would connect a key host without its key file. `null`,
  // not optional or missing: the Rust side serializes an absent
  // `Option<String>` as JSON `null` (serde_json's default), never as a
  // missing field.
  key_path: string | null;
  /** The authentication kind (MVP spec §4.8) -- NEVER `null` or missing when
   * this object comes from `list_hosts`, `add_host` or `update_host`: each
   * sets it to `HostEntry::effective_auth_kind()` instead of passing on the
   * raw field, which may be `None` (an older `settings.toml` never wrote
   * `auth_kind`). Matches `AuthKind` (`settings.rs`,
   * `#[serde(rename_all = "lowercase")]`) and `AuthChoice.kind`
   * (`host-form.ts`). */
  auth_kind: "key" | "agent" | "password";
  /** The switch "Show tmux sessions" (standard-socket spec 2026-10-25 §10,
   * item 1); missing means on. */
  show_default_socket?: boolean;
}

/** An occupied tile slot in the saved workspace (UX spec §7.1); `slot` 0 to
 * 8. Rust `commands::TileEntryDto`. */
export interface TileEntryDto {
  slot: number;
  host_id: string;
  session: string;
  /** A tile of the default socket (standard-socket spec 2026-10-25 §5):
   * `session` is empty, the name is here, and `socket` is "default". A 0.2.x
   * build drops such a tile when it loads the file. */
  foreign_session?: string;
  socket?: "default";
}

/** The directories of a host (UX spec §7.6): the last one used and the last
 * five, newest first, absolute paths only. Rust `commands::HostDirsDto`. */
export interface HostDirsDto {
  last: string | null;
  recent: string[];
}

/** `[workspace]` from settings.toml (UX spec §7.1, §9.2). In a patch only as
 * a complete snapshot: Rust replaces the workspace as a whole and rejects an
 * incomplete object. The read path also returns entries of unknown hosts
 * (only saving drops them). Rust `commands::WorkspaceDto`. */
export interface WorkspaceDto {
  layout: 1 | 2 | 4;
  /** 2: the tile list (spec 2026-10-19 §4.6). If the key is missing from the
   * file, Rust returns 1 (the old slot model); the frontend always writes 2. */
  tiles_version: number;
  sidebar_collapsed: boolean;
  /** Host IDs. */
  expanded: string[];
  /** Host IDs. */
  connected: string[];
  tiles: TileEntryDto[];
  /** The key is the host ID. */
  dirs: Record<string, HostDirsDto>;
}

/** Addresses and accounts behind the host IDs in a workspace snapshot.
 * This travels over IPC alongside the snapshot and is never stored in TOML. */
export type WorkspaceTargets = Record<string, Pick<HostEntry, "hostname" | "port" | "user">>;

/** The answer of `ui_settings` (UX spec §9.2): all fields of `[ui]`, plus the
 * workspace and the path of the file. Rust resets an invalid value to its
 * default when it loads or saves, so no value in the answer is out of range.
 * The exception is `theme`: an unknown theme stays as stored. Rust
 * `commands::UiSettingsDto`. */
export interface UiSettingsDto {
  theme: string;
  /** An integer from 10 to 20. */
  terminal_font_size: number;
  copy_on_select: boolean;
  ctrl_cv_clipboard: boolean;
  right_click: "menu" | "paste";
  restore_workspace: boolean;
  /** 200 to 480, as Rust enforces; the sidebar shows a value below 208 as 208
   * (`views/sidebar-resize.ts`). */
  sidebar_width: number;
  /** "Screen reader support" (xterm.js's `screenReaderMode`), off by
   * default. */
  screen_reader_mode: boolean;
  /** "Icon rail when collapsed": the collapsed sidebar leaves an icon rail
   * (sidebar spec 2026-11-14 §2), on by default. */
  sidebar_rail: boolean;
  /** "Notify when a session starts waiting" (notification spec 2026-12-23),
   * off by default. */
  notify_waiting: boolean;
  workspace: WorkspaceDto;
  workspace_targets?: WorkspaceTargets;
  settings_path: string;
}

/** One tmux session from list_sessions. Names are display-only. */
export interface SessionListItemDto {
  display_name: string;
  session_id: number | null;
  server_pid: number | null;
  server_start_time: number | null;
  window_id: number | null;
  pane_id: number | null;
  pane_pid: number | null;
  unverified: string | null;
  status: string | null;
  status_reason: string | null;
  /** Attached clients according to the inventory; `null` without an
   * inventory. */
  session_attached?: number | null;
}

/** One `poll_status` answer. Rows carry numeric identity only; `complete` is
 * true only for one complete numeric inventory of one tmux server. */
export interface StatusPollDto {
  complete: boolean;
  server_pid: number | null;
  server_start_time: number | null;
  sessions: Array<{ session_id: number; status: string; status_reason: string }>;
  /** `false` when the claude command was skipped or failed without an
   * answer; any answer counts, exit code 127 included. If claude names
   * agents, the same holds for reading their parent processes. */
  agents_ok: boolean;
  /** `false` when the title command was skipped or failed without an answer;
   * any answer counts. */
  titles_ok: boolean;
}

/** Structured failure from list_sessions and poll_status (Rust
 * `commands::OperationErrorDto`). No generation is inferred for legacy string
 * errors; only authoritative control state may advance that generation. */
export interface SessionListErrorDto {
  code: string;
  message: string;
  control_generation: number;
}

/** One socket from `list_sessions` (standard-socket spec 2026-10-25 §6.2):
 * its rows, its error, or the version of a server the app does not attach
 * to. Rust `commands::SocketSessionsDto`. */
export interface SocketSessionsDto {
  sessions: SessionListItemDto[];
  error: SessionListErrorDto | null;
  unsupported_version: string | null;
}

/** `list_sessions` per socket; `default` is `null` when it was not asked for
 * (the host's switch is off). Rust `commands::SessionListDto`. */
export interface SessionListDto {
  own: SocketSessionsDto;
  default: SocketSessionsDto | null;
}

/** One socket from `poll_status`: its result or its error. Rust
 * `commands::SocketPollDto`. */
export interface SocketPollDto {
  poll: StatusPollDto | null;
  error: SessionListErrorDto | null;
}

/** `poll_status` per socket (standard-socket spec 2026-10-25 §6.3);
 * `default` is `null` when it was not asked for. Rust
 * `commands::StatusPollsDto`. */
export interface StatusPollsDto {
  own: SocketPollDto;
  default: SocketPollDto | null;
}

export interface ControlStateEventDto {
  host_id: string;
  control_generation: number;
  state: "ready" | "degraded" | "reconnecting" | "authentication_required";
  message?: string;
}
