// The wiring: main.ts is glue. It creates `AppState`, mounts the sidebar, the
// grid and the host key prompt, and connects their events. `AppState`
// (`src/state/app-state.ts`) is the single source of truth for hosts, sessions
// and tiles; `sidebar.ts` and `grid.ts` render from it, keep no copy of its
// state and change it only through its methods. `grid.ts` mounts and disposes
// every `TerminalHandle` ITSELF, in its own `reconcile()`; main.ts never calls
// `mountTerminal` and holds no `TerminalHandle`.
//
// Ctrl+Shift+N opens the new-session dialog for the target host of UX spec
// §7.9 (first the host of the focused tile); with no target host it opens
// quick open (UX spec §7.9, item 5). It is wired in `newSessionOnTargetHost()`
// below and ONLY there; the "New session" button in the empty grid calls the
// same function. `terminal.ts`'s `MountOptions` has no `onNewSession` for it:
// with two wirings one chord would run it twice, because the terminal does
// not call `stopPropagation()`. The sidebar's "New session" buttons and quick
// open's "New session on {host}" go straight to `onNewSession(hostId)`.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { t, type TranslationKey } from "./i18n/t";
import {
  AppState,
  isOpenable,
  sessionKey,
  sessionKeyOf,
  socketOf,
  type Host,
  type HostSettings,
  type HostState,
  type NewSessionBlock,
  type OpenResult,
  type Session,
  type SessionListError,
  type SessionSocket,
} from "./state/app-state";
import { MAX_TILES, MAX_TILES_PER_HOST } from "./state/tile-assignment";
import {
  nextWaitingSession,
  updateSeenWaiting,
  updateWaitingSince,
  waitingKey,
  waitingSessions,
  windowTitle,
} from "./state/attention";
import { retryDelay } from "./state/retry-schedule";
import { createHostReconnector, isRetryableConnectError, type ReconnectAttemptResult } from "./state/reconnect";
import { connectInOrder, createWorkspaceSync, withRecentDir } from "./state/workspace";
import { installKeyboard } from "./keyboard";
import { focusableElements, mountDialogShell } from "./views/dialog";
import { mountSidebar, type KillTarget } from "./views/sidebar";
import { mountSidebarRail } from "./views/sidebar-rail";
import { mountSidebarResize } from "./views/sidebar-resize";
import { mountGrid, type GridHandle } from "./views/grid";
import { mountFirstRun, type FirstRunHandle, type FirstRunOptions } from "./views/first-run";
import { mountHostForm, storedAuthChoice, type AuthChoice, type HostFormValue } from "./views/host-form";
import {
  changesConnection,
  editHost,
  mountSessionDialog,
  reconnectSecret,
  type SessionDialogHandle,
} from "./views/session-dialog";
import { mountHostKeyPrompt } from "./views/host-key-prompt";
import type {
  ControlStateEventDto,
  HostEntry,
  SessionListDto,
  SessionListErrorDto,
  SessionListItemDto,
  SocketPollDto,
  SocketSessionsDto,
  StatusPollDto,
  StatusPollsDto,
} from "./views/types";
import { applyTheme, currentTheme, isThemeId, normalizeTheme, onThemeApplied, readCachedTheme, type ThemeId } from "./theme";
import type { FontSizeChange } from "./keymap";
import { DEFAULT_TERMINAL_FONT_SIZE, onTerminalPrefsChanged, setTerminalPrefs, terminalPrefs } from "./terminal-prefs";
import { createUiSettingsSync } from "./state/ui-settings-sync";
import { mountSettingsDialog, type SettingsSectionId } from "./views/settings-dialog";
import { openQuickOpen, quickOpenItems, quickOpenLabels, type QuickOpenItem } from "./views/quick-open";
import type { UiSettingsDto } from "./views/types";
import { appVersionLine } from "./version";
import { isAndroid } from "./platform";
import { knownHostsName } from "./views/known-hosts-name";
import { mountCompactShell, type CompactShellHandle } from "./views/compact-shell";
import { mountTouchKeysBar, type TouchKeysBarHandle } from "./views/touch-keys-bar";

/** The message when "New session" is blocked (`AppState.newSessionBlock`). */
const NEW_SESSION_BLOCKED: Record<NewSessionBlock, TranslationKey> = {
  shell_stdout: "sessionDialog.shellOutput",
  windows_host: "sessionDialog.windowsHost",
};

function required<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
}

interface Elements {
  app: HTMLElement;
  sidebar: HTMLElement;
  grid: HTMLElement;
  hostKeyPromptRoot: HTMLElement;
  dialogRoot: HTMLElement;
}

function collectElements(): Elements {
  return {
    app: required("app"),
    sidebar: required("sidebar"),
    grid: required("grid"),
    hostKeyPromptRoot: required("host-key-prompt-root"),
    dialogRoot: required("dialog-root"),
  };
}

// The focus trap's list of tab stops (`focusableElements`) lives with the
// dialog shell in `views/dialog.ts`. It is passed on so that `main.test.ts`
// can keep importing it from here.
export { focusableElements };

/** Matches `HostEntry` (`views/types.ts`, Rust `settings::HostEntry`).
 * `tmux_socket` and `history_limit` are taken over as they are:
 * `update_host_impl` writes a value that is set (`Some`) and keeps the stored
 * one on `None`, so a loaded host passes its stored values unchanged through
 * `editHost` (`session-dialog.ts`). `state` always starts at
 * `"disconnected"`: `list_hosts` only reads `settings.toml` and opens no
 * connection. */
function hostFromEntry(entry: HostEntry): Host {
  return {
    id: entry.id,
    ...settingsFromEntry(entry),
    state: "disconnected",
    error: null,
    errorCode: null,
    sessions: [],
    expanded: false,
    // Empty means the home directory: the remote script sets `d=$HOME` for
    // an empty path (`remote/dirs.rs`), and the tree resolves it and reports
    // it back to the session dialog. Not `/tmp`: no login starts there, it is
    // world-writable, and many systems empty it on reboot.
    //
    // Only the START value: once a session has been created, `host.lastCwd`
    // holds the directory this host used last in this run (see
    // `rememberSessionDir` below). Across a restart the workspace holds it
    // (`dirs[host].last`, UX spec §7.6); only without both does the dialog
    // start in the home directory.
    lastCwd: "",
    runtimeId: null,
  };
}

/** The stored fields of a `HostEntry` in the shape of `AppState`, for
 * `hostFromEntry` and for `updateHostSettings` after a saved edit (UX spec
 * §7.7). */
function settingsFromEntry(entry: HostEntry): HostSettings {
  return {
    label: entry.label,
    hostname: entry.hostname,
    user: entry.user,
    port: entry.port,
    keyPath: entry.key_path,
    authKind: entry.auth_kind,
    tmuxSocket: entry.tmux_socket,
    historyLimit: entry.history_limit,
    showDefaultSocket: entry.show_default_socket ?? true,
  };
}

/* Two separate ID spaces meet here: `list_hosts`, `add_host`, `update_host`
 * and `remove_host` know a host by the `id` stored in `settings.toml`;
 * `begin_connect` reserves a fresh runtime ID, independent of it, for EVERY
 * attempt.
 *
 * The rule for this is documented at `Host.runtimeId` (`app-state.ts`) and
 * applies to the whole program: `host.id` IS the settings.toml ID and never
 * changes, and `host.runtimeId` carries the runtime ID next to it. Every
 * `invoke` that means a LIVE CONNECTION translates to `host.runtimeId`;
 * everything else (`AppState`, tile keys, focus keys, `update_host`,
 * `remove_host`) runs on `host.id`.
 *
 * The translation happens RIGHT AT the `invoke`, not at its callers. A
 * mix-up INTO the backend is loud, because the backend answers "host not
 * connected"; a mix-up the other way is SILENT: `setHostState` and
 * `setSessionRecords` do not find their host by that `id` and return without
 * a word (`app-state.ts`). So no caller should ever be able to feed a
 * function the wrong ID space.
 *
 * Outside this file, `grid.ts::reconcile` passes the runtime ID to
 * `mountTerminal`; below that boundary every call means a live connection
 * (see `ResolvedSession.runtimeHostId`). */

/** The poll rhythm per host (UX spec §5.2): the next poll starts this long
 * after the start of the previous one ... */
const SESSION_STATUS_POLL_MS = 2000;
/** ... but at least this long after its end. */
const SESSION_STATUS_POLL_GAP_MS = 500;
/** Clears the background work of the running `main()`; set there. */
let stopBackgroundWork: (() => void) | null = null;

/** How long a neutral notice such as the limit (spec 2026-10-19 §5.3) stays
 * before it closes itself (`mountGlobalErrorBanner`). */
export const NEUTRAL_NOTICE_MS = 6000;

/** A `list_sessions` whose own socket failed (standard-socket spec 2026-10-25
 * §7): the backend's error and the default socket's list from the same
 * answer, which the error path of `refreshSessions` still writes (§6.2). */
class SessionListFailure {
  readonly dto: SessionListErrorDto;
  readonly defaultPart: SocketSessionsDto | null;

  constructor(dto: SessionListErrorDto, defaultPart: SocketSessionsDto | null) {
    this.dto = dto;
    this.defaultPart = defaultPart;
  }
}

/** Stops the per-host status polls, the self-repair and reconnect timers with
 * their window listeners, disposes the grid (its quiet reattach timers), and
 * removes the keyboard listeners. `main()` calls this on re-entry so tests do
 * not stack timers or listeners; the app itself runs `main()` once. */
export function stopSessionStatusPoll(): void {
  stopBackgroundWork?.();
  stopBackgroundWork = null;
}

export function main(): void {
  stopSessionStatusPoll();
  // UI v2 spec §12.5: the first paint takes the theme from localStorage,
  // BEFORE the first mount.
  applyTheme(readCachedTheme());

  const elements = collectElements();
  document.title = t("app.title");

  const state = new AppState();
  let seenWaiting = new Set<string>();
  /** Spec 2026-10-19 §7: the start of each waiting episode (`waitingKey`),
   * from its first observation in this run. The waiting lane shows the
   * waiting time from it and puts the oldest at the top. */
  let waitingSince = new Map<string, number>();
  const statusCurrent = (host: Host, session: Session): boolean =>
    state.isSessionStatusCurrent(host.id, session.name, socketOf(session));
  const attentionLive = document.createElement("div");
  attentionLive.className = "ab-visually-hidden";
  attentionLive.setAttribute("aria-live", "polite");
  // OUTSIDE `#app` (UX spec §11): an open dialog makes `#app` inert, and
  // assistive technology would no longer see a live region inside it, so an
  // announcement made while a dialog is open would never arrive.
  document.body.appendChild(attentionLive);
  /** Does the region show the number of waiting sessions right now? Only that
   * text is cleared again when nobody waits any more. A single announcement
   * (`announce`) stays until the next one replaces it; otherwise the next
   * redraw would clear it before assistive technology has read it. */
  let liveShowsWaiting = false;
  /** Counts the announcements of `announce`. The comparison of host states
   * below tells from it whether its sentence was already said in this pass. */
  let announcements = 0;

  /** Announces a sentence through the same polite live region. */
  function announce(text: string): void {
    attentionLive.textContent = text;
    liveShowsWaiting = false;
    announcements += 1;
  }

  // Connected, failed, connection lost: the sidebar only shows these. Its
  // notice is not an alert, because the sidebar redraws on every change, so
  // they are announced here, once per transition. Each host's state is compared
  // with the one seen last; a poll or a redraw does not change it and so
  // announces nothing.
  interface AnnouncedHost {
    state: HostState;
    /** Was the reconnect series (UX spec §5.4) running? */
    reconnecting: boolean;
  }
  const announcedHosts = new Map<string, AnnouncedHost>();
  let hostAnnouncementPending = false;

  /** The sentence for a failed connection. Like the three other
   * announcements, it always names the host: the region is not tied to the
   * host row, and the backend's sentence alone ("Host not reachable. …")
   * would not say which host is meant when there are several. Without a
   * message, the sentence names only the host, with no trailing space. */
  function hostFailedText(label: string, message: string): string {
    return t("host.announce.failed", { host: label, message }).trim();
  }

  /** The sentence for this host's change; `null` when there is nothing to
   * announce. "Connecting…" and "Offline" are not announced: mostly the user
   * causes them at the button they are on. */
  function hostTransitionText(host: Host, before: AnnouncedHost, reconnecting: boolean): string | null {
    if (host.state === "connected") {
      return before.state === "connected" ? null : t("host.announce.connected", { host: host.label });
    }
    // The series announces its start when it follows a live connection, and
    // later its end; not the attempts in between.
    if (reconnecting) {
      return !before.reconnecting && before.state === "connected"
        ? t("host.announce.reconnecting", { host: host.label })
        : null;
    }
    if (host.state !== "failed") return null;
    if (before.state === "connected") return t("host.announce.lost", { host: host.label });
    if (before.state === "failed" && !before.reconnecting) return null;
    return hostFailedText(host.label, host.error ?? "");
  }

  /** Compares after every notification, but only in a microtask: a change
   * often takes several steps in one go (a loss first sets "failed" and then
   * starts the series; "Retry" ends the series and sets "connecting"). What is
   * announced is where the host ends up. */
  function scheduleHostAnnouncements(): void {
    if (hostAnnouncementPending) return;
    hostAnnouncementPending = true;
    const announcedBefore = announcements;
    queueMicrotask(() => {
      hostAnnouncementPending = false;
      const texts: string[] = [];
      const present = new Set<string>();
      for (const host of state.hosts) {
        present.add(host.id);
        const before = announcedHosts.get(host.id);
        const reconnecting = state.isHostReconnecting(host.id);
        announcedHosts.set(host.id, { state: host.state, reconnecting });
        // A new host has no transition: after loading it is disconnected, and
        // from "Add host" it arrives connected, which that view already says.
        const text = before ? hostTransitionText(host, before, reconnecting) : null;
        if (text !== null) texts.push(text);
      }
      for (const hostId of [...announcedHosts.keys()]) {
        if (!present.has(hostId)) announcedHosts.delete(hostId);
      }
      if (texts.length === 0) return;
      const text = texts.join(" ");
      // Someone already said the sentence in this pass: `connectHost` says
      // the one of a host key prompt that expired.
      if (announcements !== announcedBefore && attentionLive.textContent === text) return;
      announce(text);
    });
  }
  state.subscribe(scheduleHostAnnouncements);

  /** The title last sent to the native window; `null` while none is known to
   * be set. Every AppState notification passes through here, and an IPC call
   * per notification would almost always send the same title. */
  let nativeTitle: string | null = null;

  function applyWaitingAttention(): void {
    const waiting = waitingSessions(state.hosts, statusCurrent);
    const title = windowTitle(t("app.title"), waiting.length);
    if (document.title !== title) document.title = title;
    if (nativeTitle !== title) {
      // Set before the call: notifications while it is in flight do not send
      // the same title again.
      nativeTitle = title;
      void getCurrentWindow()
        .setTitle(title)
        .catch(() => {
          // The next notification tries again. If a newer title is recorded
          // by now, it belongs to a call of its own, and this old rejection
          // must not clear it.
          if (nativeTitle === title) nativeTitle = null;
        });
    }
    const focusedKey = state.focusedSessionKey();
    const episodes = updateSeenWaiting(seenWaiting, state.hosts, statusCurrent);
    seenWaiting = episodes.seen;
    waitingSince = updateWaitingSince(waitingSince, episodes.seen, Date.now());
    const newcomers = episodes.newcomers.filter((key) => {
      const session = waiting.find((row) => waitingKey(row) === key);
      return session !== undefined && sessionKeyOf(session) !== focusedKey;
    });
    if (newcomers.length > 0) {
      attentionLive.textContent = t("attention.waiting", { count: String(waiting.length) });
      liveShowsWaiting = true;
      if (!document.hasFocus()) {
        void getCurrentWindow()
          .requestUserAttention(UserAttentionType.Informational)
          .catch(() => {});
      }
    } else if (waiting.length === 0 && liveShowsWaiting) {
      attentionLive.textContent = "";
      liveShowsWaiting = false;
    }
  }

  state.subscribe(applyWaitingAttention);
  // The window focus ends the flashing and brings a waiting self-repair
  // attempt forward (`onWindowFocus`, registered below with the teardown).

  // The grid's handle. It holds no APPLICATION STATE (`AppState` does), only
  // WHICH VIEW is mounted, so that it can be disposed cleanly. `gridHandle` is
  // set EXACTLY ONCE, as soon as there is a host (at startup, or when the
  // first one is added), and the app never disposes it while it runs
  // (`stopBackgroundWork` does, for the tests). A dispose would take every
  // visible terminal down with it (`GridHandle.dispose()` closes every mounted
  // `TerminalHandle`) only to make room for an overlay that does not need it:
  // overlays lie OUTSIDE `elements.grid` (`openDialog` in `views/dialog.ts`)
  // and do not displace the grid.
  let gridHandle: GridHandle | null = null;

  // Android spec 2026-10-27 §5.1 and §5.2: set only on Android, see
  // `mountCompactShell` further down.
  let compactShell: CompactShellHandle | null = null;
  let touchKeys: TouchKeysBarHandle | null = null;

  /** The header of the compact view: session and host of the focused
   * tile. */
  function focusedSessionLabel(): string | null {
    const key = state.focusedSessionKey();
    if (key === null) return null;
    for (const host of state.hosts) {
      const session = host.sessions.find((candidate) => sessionKeyOf(candidate) === key);
      if (session) return t("compact.title", { session: session.name, host: host.label });
    }
    return null;
  }

  /** The raw value from settings.toml when it was no known theme (the
   * settings dialog shows a hint, colour choice spec 2026-09-14 §6). */
  let unknownStoredTheme: string | null = null;

  // UI v2 spec §12.2: every theme change reaches the open tiles, without
  // fit() and without a resize. The unsubscribe function is not called, not
  // even by `stopBackgroundWork`: the app runs `main()` once, and the
  // listener lives until the process ends. In tests, the listener of an
  // earlier run reaches only its own grid, which ignores it once disposed.
  const offThemeApplied = onThemeApplied((theme) => gridHandle?.applyTerminalTheme(theme));
  void offThemeApplied;

  /** "Restore hosts and terminals" (`ui.restore_workspace`, UX spec §7.2,
   * §9.1); the default until `ui_settings` answers. */
  let restoreWorkspace = true;
  /** "Icon rail when collapsed" (`ui.sidebar_rail`, sidebar spec 2026-11-14
   * §2.3): the collapsed sidebar leaves a narrow icon rail. Off hides the
   * sidebar completely. The default until `ui_settings` answers. */
  let sidebarRail = true;
  /** The path of settings.toml for About (UX spec §9.1), from the first
   * answer of `ui_settings`; `null` until it comes. */
  let settingsPath: string | null = null;
  /** Has the user chosen the sidebar width in this run already (UX spec
   * §7.8)? Then a stored width that arrives later no longer replaces it; the
   * user's width is the one saved anyway. */
  let sidebarWidthChosen = false;

  // Each write of `ui_settings` from this window goes out only once the
  // previous one has been answered. The backend writes on the blocking pool
  // and keeps no order there: two calls in quick succession, say two theme
  // changes, could overtake each other, and the older value would end up in
  // `settings.toml`.
  let uiSettingsWrites: Promise<unknown> = Promise.resolve();
  function writeUiSettings(patch: Record<string, unknown>): Promise<UiSettingsDto> {
    const write = uiSettingsWrites.then(() => invoke<UiSettingsDto>("ui_settings", { patch }));
    uiSettingsWrites = write.catch(() => {});
    return write;
  }

  // UX spec §9.2: the [ui] fields go out debounced, with only the changed
  // fields (`state/ui-settings-sync.ts`). The theme has its own path
  // (`persistTheme`), and `workspaceSync` writes the workspace.
  const uiSettingsSync = createUiSettingsSync((patch) => writeUiSettings(patch));

  // UX spec §7.1: the workspace goes out debounced as a whole snapshot, with
  // a writer of its own next to the one for the [ui] fields. Both send
  // partial patches, one after the other through `writeUiSettings`. It writes
  // nothing until `start` (from `bootstrap`), and never without a state read
  // from the file.
  const workspaceSync = createWorkspaceSync({
    state,
    write: (snapshot) => writeUiSettings({ workspace: snapshot }).then(() => {}),
    // `sidebarCollapsed` is declared further down; it is read only after
    // `start`.
    sidebarCollapsed: () => sidebarCollapsed,
    setSidebarCollapsed: (collapsed) => setSidebarCollapsed(collapsed),
  });
  state.subscribe(() => workspaceSync.changed());

  // UX spec §6.7: a new font size reaches every open tile, whoever changed it
  // (Ctrl+mouse wheel in `terminal.ts`, the keys, the settings). A tile
  // mounted later reads it itself when it is built. Every change of the
  // terminal settings goes to the writer. Unlike the theme listener, this one
  // is removed (`stopBackgroundWork`): `main()` runs several times in tests,
  // and an old run would otherwise reach its grid and write as well.
  let lastPrefs = terminalPrefs();
  const offTerminalPrefs = onTerminalPrefsChanged((prefs) => {
    const previous = lastPrefs;
    lastPrefs = prefs;
    if (prefs.fontSize !== previous.fontSize) gridHandle?.applyTerminalFontSize(prefs.fontSize);
    uiSettingsSync.prefsChanged(previous, prefs);
  });

  /** UI v2 spec §12.5, UX spec §9.2: reads the stored settings, corrects the
   * theme taken from localStorage and applies the terminal settings. Without
   * a usable answer the local values stay (no banner, only console.warn) and
   * the result is `null`: then the startup restores nothing and never writes
   * the workspace. Otherwise it returns, from the SAME answer, what the
   * startup needs for that (UX spec §7.2). */
  async function loadStoredSettings(): Promise<{ restore: boolean; workspace: unknown } | null> {
    let dto: Partial<UiSettingsDto> | null | undefined;
    try {
      dto = await invoke<UiSettingsDto | null | undefined>("ui_settings", { patch: null });
    } catch (error) {
      console.warn(`[settings] ui_settings failed: ${String(error)}`);
      return null;
    }
    if (!dto) {
      console.warn("[settings] ui_settings returned nothing, keeping the local values");
      return null;
    }
    applyStoredTheme(dto.theme);
    applyStoredUi(dto);
    return { restore: restoreWorkspace, workspace: dto.workspace };
  }

  function applyStoredTheme(raw: unknown): void {
    if (typeof raw !== "string") {
      console.warn("[theme] ui_settings returned no theme, keeping the local value");
      return;
    }
    if (isThemeId(raw)) {
      unknownStoredTheme = null;
      if (raw !== currentTheme()) applyTheme(raw);
    } else {
      unknownStoredTheme = raw;
      applyTheme(normalizeTheme(raw)); // warns and falls back to turquoise
    }
  }

  /** Each field is checked on its own (`ui-settings-sync.ts`): an older or
   * incomplete answer leaves the other values as they are. The writer learns
   * the stored state BEFORE `setTerminalPrefs`, so that the echo through the
   * listener above writes nothing. */
  function applyStoredUi(dto: Partial<UiSettingsDto>): void {
    if (typeof dto.settings_path === "string") settingsPath = dto.settings_path;
    const stored = uiSettingsSync.applyStored(dto);
    if (stored.fields.restore_workspace !== undefined) restoreWorkspace = stored.fields.restore_workspace;
    // `applySidebarRail` is declared further down; as with the width, this
    // runs only after the `await` in `loadStoredSettings`, so after the mount.
    if (stored.fields.sidebar_rail !== undefined && stored.fields.sidebar_rail !== sidebarRail) {
      sidebarRail = stored.fields.sidebar_rail;
      if (applySidebarRail()) gridHandle?.refit();
    }
    setTerminalPrefs(stored.prefs);
    // UX spec §7.8: the stored width applies as soon as the answer is there,
    // without `onCommit` (so without a write), and only while the user has
    // not chosen one in this run. If it comes before the grid, the terminals
    // measure right when they mount; if the grid is there already, it adapts
    // once. `sidebarResize` is declared further down; this runs only after
    // the `await` in `loadStoredSettings`, so after the mount.
    const width = stored.fields.sidebar_width;
    if (width !== undefined && !sidebarWidthChosen && sidebarResize.setWidth(width)) gridHandle?.refit();
  }

  function onRestoreWorkspaceChange(value: boolean): void {
    restoreWorkspace = value;
    uiSettingsSync.schedule("restore_workspace", value);
  }

  function onSidebarRailChange(value: boolean): void {
    sidebarRail = value;
    uiSettingsSync.schedule("sidebar_rail", value);
    // With the sidebar collapsed, the grid area changes at once, behind the
    // open dialog.
    if (applySidebarRail()) gridHandle?.refit();
  }

  function persistTheme(theme: ThemeId): void {
    void writeUiSettings({ theme })
      .then(() => {
        unknownStoredTheme = null;
      })
      .catch((error: unknown) => {
        console.warn(`[theme] ui_settings write failed: ${String(error)}`);
      });
  }

  /** Opens the settings, on the first section when none is given. The gear
   * buttons, the keyboard and quick open call it without an argument; the
   * brand mark (in the sidebar footer and in the icon rail) names About. */
  function onOpenSettings(section?: SettingsSectionId): void {
    // Opened from the icon rail? Then the opener may be hidden when the
    // dialog closes (see `dispose` below). `sidebarRailHandle` is declared
    // further down; this runs only after the mount, from a click, a key press
    // or quick open.
    const fromRail = sidebarRailHandle.contains(document.activeElement);
    openDialog(
      { title: t("settings.title"), large: true },
      (container) => {
        // Getters instead of values: each section reads the current state
        // when it mounts (see `SettingsDialogOptions`).
        const settings = mountSettingsDialog(container, {
          currentTheme,
          unknownStoredTheme: () => unknownStoredTheme,
          onThemeChange: applyTheme,
          onPersist: persistTheme,
          restoreWorkspace: () => restoreWorkspace,
          onRestoreWorkspaceChange,
          sidebarRail: () => sidebarRail,
          onSidebarRailChange,
          settingsPath: () => settingsPath,
          initialSection: section,
        });
        return {
          dispose() {
            settings.dispose();
            // After `dispose` the dialog shell gives the focus back to the
            // opener. If the dialog came from the icon rail and the switch
            // "Icon rail when collapsed" has hidden the rail meanwhile, its
            // button cannot take the focus: then it goes into the focused
            // tile instead of being lost.
            if (fromRail) queueMicrotask(focusTileIfRailGone);
          },
        };
      },
    );
  }

  function focusTileIfRailGone(): void {
    // The rail is still there: its button got the focus back.
    if (elements.app.classList.contains("sidebar-rail")) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && sidebarRailHandle.contains(active)) active.blur();
    else if (active !== null && active !== document.body) return;
    if (!elements.app.inert) gridHandle?.focusActiveTile();
  }

  let firstRunInGridHandle: FirstRunHandle | null = null;
  // The dialog shell of this run (`views/dialog.ts`): one per `main()`, so
  // that the open overlay, its focus return target and the TOFU lock belong
  // to this run and not to the module.
  const dialogs = mountDialogShell(elements.dialogRoot, elements.app);
  const { openDialog, closeDialog } = dialogs;

  // Generations guard all asynchronous results. Each pending runtime ID owns
  // cancellation before connect_host returns; late reservations are released.
  const connectGenerationByHostId = new Map<string, number>();
  const connectReservations = new Map<string, { generation: number; runtimeId: string }>();
  // Only explicitly owned, not-yet-handed-over runtimes can retain early events.
  // Ready host state owns them after handoff; release removes the entire record.
  const pendingRuntimeEvents = new Map<string, { lost: boolean; control: ControlStateEventDto | null }>();

  function trackRuntimeOwnership(runtimeId: string, owned: boolean): void {
    if (owned) pendingRuntimeEvents.set(runtimeId, { lost: false, control: null });
    else pendingRuntimeEvents.delete(runtimeId);
  }

  function markTerminalTransportLost(host: Host): void {
    // No self-repair of the control connection without a terminal connection
    // (UX spec §5.3).
    cancelSelfRepair(host.id);
    // With the session's socket: without it, the lock for an open session of
    // the default socket would hit the session of the same name on the app's
    // own socket.
    for (const session of host.sessions) {
      if (session.open) state.lockInput(host.id, session.name, socketOf(session));
    }
    state.setHostState(host.id, "failed", t("terminal.transportLost"));
    // UX spec §5.4: the app reconnects a key or ssh-agent host whose last
    // connection needed no secret; until then the host row and the tiles
    // show "Reconnecting…".
    if (reconnectsByItself(host)) hostReconnects.start(host.id);
  }

  function applyControlEvent(host: Host, event: ControlStateEventDto): void {
    state.setControlState(host.id, {
      generation: event.control_generation, state: event.state, message: event.message ?? null,
    });
    followControlForSelfRepair(host);
  }

  function applyPendingRuntimeEvents(host: Host): void {
    if (!host.runtimeId) return;
    const pending = pendingRuntimeEvents.get(host.runtimeId);
    pendingRuntimeEvents.delete(host.runtimeId);
    if (pending?.control) applyControlEvent(host, pending.control);
    if (pending?.lost) markTerminalTransportLost(host);
  }
  // A saved row remains visible until persistence completes. Its metadata must
  // not change underneath an outstanding edit/removal. `keepsConnection`: the
  // connection may keep running meanwhile and may also be set up again. That
  // applies to every edit, because "Save" saves first and disconnects only
  // after success (UX spec §7.7); a reconnect attempt (§5.4) would otherwise
  // end as `superseded`. Removing the host, or its old key, lets no new
  // connection start meanwhile.
  const hostChangesInFlight = new Map<string, { keepsConnection: boolean }>();
  interface ControlRepairAttempt {
    connection: SessionConnection;
    startedGeneration: number;
    generation?: number;
    cancelled: boolean;
  }
  const controlRepairs = new Map<string, ControlRepairAttempt>();

  /** What a repair call means for the self-repair: `started` when it reached
   * the backend (only then does it count as an attempt), and the error code
   * of a refusal. On a host key error the series stops by this code, even
   * when the error's event came first. */
  interface RepairOutcome {
    started: boolean;
    failure: string | null;
  }

  async function onRepairControl(hostId: string, auth: AuthChoice): Promise<RepairOutcome> {
    const connection = sessionConnection(hostId);
    const previous = state.controlForHost(hostId);
    if (!connection || controlRepairs.has(hostId) ||
      (previous.state !== "degraded" && previous.state !== "authentication_required")) {
      return { started: false, failure: null };
    }
    const attempt: ControlRepairAttempt = { connection, startedGeneration: previous.generation, cancelled: false };
    controlRepairs.set(hostId, attempt);
    // A local pending state enables Cancel before begin's answer, without
    // inventing or advancing a backend control generation.
    state.setControlState(hostId, { ...previous, state: "reconnecting", message: null });
    try {
      const generation = await invoke<number>("begin_control_repair", { hostId: connection.runtimeId });
      attempt.generation = generation;
      if (attempt.cancelled || !isCurrentConnection(connection) || controlRepairs.get(hostId) !== attempt ||
        state.controlForHost(hostId).generation > generation) {
        void invoke("cancel_control_repair", { hostId: connection.runtimeId, controlGeneration: generation }).catch(() => {});
        return { started: true, failure: null };
      }
      state.setControlState(hostId, { generation, state: "reconnecting", message: null });
      await invoke("repair_control", {
        hostId: connection.runtimeId, controlGeneration: generation,
        auth: {
          key_path: auth.kind === "key" ? auth.path : null,
          passphrase: auth.kind === "key" ? auth.passphrase || null : null,
          password: auth.kind === "password" ? auth.password : null,
        },
      });
      // Only the generation-bound ready event confirms control recovery.
      return { started: true, failure: null };
    } catch (error) {
      if (attempt.generation !== undefined) {
        void invoke("cancel_control_repair", { hostId: connection.runtimeId, controlGeneration: attempt.generation }).catch(() => {});
      }
      const dto = error as { code?: string; message?: string } | null;
      const failure = typeof dto?.code === "string" ? dto.code : null;
      const current = state.controlForHost(hostId);
      if (attempt.cancelled || !isCurrentConnection(connection) || controlRepairs.get(hostId) !== attempt ||
        current.generation !== (attempt.generation ?? previous.generation) || current.state === "ready") {
        return { started: true, failure };
      }
      state.setControlState(hostId, {
        generation: current.generation,
        state: failure === "passphrase_required" || failure === "password_required" || failure === "auth_rejected"
          ? "authentication_required" : "degraded",
        message: dto?.message ?? String(error),
      });
      return { started: true, failure };
    } finally {
      if (controlRepairs.get(hostId) === attempt) controlRepairs.delete(hostId);
    }
  }

  function onCancelControlRepair(hostId: string): void {
    const attempt = controlRepairs.get(hostId);
    if (!attempt) return;
    attempt.cancelled = true;
    controlRepairs.delete(hostId);
    if (attempt.generation !== undefined) {
      void invoke("cancel_control_repair", { hostId: attempt.connection.runtimeId, controlGeneration: attempt.generation }).catch(() => {});
    }
    const current = state.controlForHost(hostId);
    if (isCurrentConnection(attempt.connection) &&
      current.generation === (attempt.generation ?? attempt.startedGeneration) && current.state === "reconnecting") {
      state.setControlState(hostId, { ...current, state: "degraded", message: t("control.cancelled") });
    }
  }

  // --- Self-repair of the control connection (UX spec §5.3) --------------
  //
  // Hosts with a key or ssh-agent repair a broken control connection
  // themselves while their terminal connection lives: attempts after 2, 5,
  // 15, 30 and 60 s (each +-20 %), at most five per outage, by the same path
  // as "Restore updates" but without a secret. The series ends with `ready`
  // (the outage is over), with `authentication_required` (the form appears),
  // after the fifth failure (the box appears), on a host key error, and when
  // the connection ends. No new outage begins before `ready`: further
  // `degraded` events of the same outage start no second series.
  interface SelfRepair {
    connection: SessionConnection;
    /** Attempts of this outage that reached the backend. */
    attempts: number;
    /** waiting: the timer runs; running: an attempt is in flight; settling:
     * the attempt has returned and its result is still to come as an event;
     * stopped: the series is over, and the box or the form stays until
     * `ready`. */
    phase: "waiting" | "running" | "settling" | "stopped";
    /** The delay before the next attempt, or the deadline for "settling". */
    timer: ReturnType<typeof setTimeout> | null;
  }
  const selfRepairs = new Map<string, SelfRepair>();
  /** If the deciding event does not arrive after an attempt, the attempt
   * counts as failed after this deadline. The call has returned by then, and
   * its event otherwise comes at the same moment. */
  const SELF_REPAIR_SETTLE_MS = 20_000;

  function selfRepairAuth(host: Host): AuthChoice {
    // The same choice as the form, without passphrase and without password.
    // Deliberately not `storedAuthChoice`: the self-repair never takes a
    // password (`startSelfRepair` skips password hosts).
    return host.authKind === "key" && host.keyPath
      ? { kind: "key", path: host.keyPath, passphrase: "" }
      : { kind: "agent" };
  }

  /** Follows the control state an event has just applied. */
  function followControlForSelfRepair(host: Host): void {
    const stale = selfRepairs.get(host.id);
    if (stale && !isCurrentConnection(stale.connection)) cancelSelfRepair(host.id);
    const repair = selfRepairs.get(host.id);
    const control = state.controlForHost(host.id).state;
    if (control === "ready") finishSelfRepair(host.id);
    else if (!repair) {
      if (control === "degraded") startSelfRepair(host);
    } else if (control === "authentication_required" && repair.phase !== "stopped") {
      stopSelfRepair(host.id, repair, true);
    } else if (repair.phase === "settling") {
      settleSelfRepair(host.id, repair);
    }
  }

  function startSelfRepair(host: Host): void {
    const connection = sessionConnection(host.id);
    if (!connection || (host.authKind !== "agent" && host.authKind !== "key")) return;
    const repair: SelfRepair = { connection, attempts: 0, phase: "waiting", timer: null };
    selfRepairs.set(host.id, repair);
    state.setControlSelfRepairing(host.id, true);
    scheduleSelfRepair(host.id, repair);
  }

  function clearSelfRepairTimer(repair: SelfRepair): void {
    if (repair.timer !== null) clearTimeout(repair.timer);
    repair.timer = null;
  }

  /** Waits for the next attempt, or ends the series after the fifth. */
  function scheduleSelfRepair(hostId: string, repair: SelfRepair): void {
    clearSelfRepairTimer(repair);
    const delay = retryDelay(repair.attempts);
    if (delay === null) {
      stopSelfRepair(hostId, repair, false);
      return;
    }
    repair.phase = "waiting";
    if (!backgroundStopped) repair.timer = setTimeout(() => void runSelfRepair(hostId, repair), delay);
  }

  async function runSelfRepair(hostId: string, repair: SelfRepair): Promise<void> {
    if (backgroundStopped || selfRepairs.get(hostId) !== repair || repair.phase !== "waiting") return;
    clearSelfRepairTimer(repair);
    if (!isCurrentConnection(repair.connection)) {
      cancelSelfRepair(hostId);
      return;
    }
    repair.phase = "running";
    const outcome = await onRepairControl(hostId, selfRepairAuth(repair.connection.host));
    if (selfRepairs.get(hostId) !== repair || repair.phase !== "running") return;
    // Only an attempt that reached the backend uses up one of the five.
    if (outcome.started) repair.attempts += 1;
    // Never go on after a host key error: the backend reports it as degraded,
    // but it must not cause another attempt.
    if (outcome.failure === "host_key_rejected") stopSelfRepair(hostId, repair, false);
    else settleSelfRepair(hostId, repair);
  }

  /** Evaluates the control state after an attempt. */
  function settleSelfRepair(hostId: string, repair: SelfRepair): void {
    const control = state.controlForHost(hostId).state;
    if (control === "ready") finishSelfRepair(hostId);
    else if (control === "authentication_required") stopSelfRepair(hostId, repair, true);
    else if (control === "degraded") scheduleSelfRepair(hostId, repair);
    else {
      // reconnecting: the call returned before its event, or another repair
      // is still running. The next event decides; if it does not come, the
      // attempt counts as failed after the deadline.
      clearSelfRepairTimer(repair);
      repair.phase = "settling";
      if (!backgroundStopped) repair.timer = setTimeout(() => giveUpSettling(hostId, repair), SELF_REPAIR_SETTLE_MS);
    }
  }

  /** The deciding event did not come: the attempt counts as failed. A
   * `reconnecting` state left behind is ended; otherwise the next attempt
   * could not start, would not count, and the series would never end. */
  function giveUpSettling(hostId: string, repair: SelfRepair): void {
    if (backgroundStopped || selfRepairs.get(hostId) !== repair || repair.phase !== "settling") return;
    repair.timer = null;
    if (!isCurrentConnection(repair.connection)) {
      cancelSelfRepair(hostId);
      return;
    }
    // A repair still running releases its ownership (no effect without an
    // owner).
    onCancelControlRepair(hostId);
    const control = state.controlForHost(hostId);
    if (control.state === "reconnecting") {
      void invoke("cancel_control_repair", { hostId: repair.connection.runtimeId, controlGeneration: control.generation })
        .catch(() => {});
      state.setControlState(hostId, { ...control, state: "degraded", message: null });
    }
    scheduleSelfRepair(hostId, repair);
  }

  /** Ends the series within the outage; the entry stays until `ready`, so
   * that the same outage starts no new series. */
  function stopSelfRepair(hostId: string, repair: SelfRepair, showForm: boolean): void {
    clearSelfRepairTimer(repair);
    repair.phase = "stopped";
    state.setControlSelfRepairing(hostId, false);
    // No focus change: the event comes in the background, and the user may
    // be typing in a terminal.
    if (showForm) sidebarHandle.openControlRepair(hostId);
  }

  /** The outage is over. */
  function finishSelfRepair(hostId: string): void {
    cancelSelfRepair(hostId);
    state.setControlSelfRepairing(hostId, false);
  }

  /** Clears the timer and the entry. When the connection ends, AppState takes
   * the display back itself (`setRuntimeId`, `setHostState`, `removeHost`). */
  function cancelSelfRepair(hostId: string): void {
    const repair = selfRepairs.get(hostId);
    if (!repair) return;
    clearSelfRepairTimer(repair);
    selfRepairs.delete(hostId);
  }

  // --- Reconnecting after the terminal connection is lost (UX spec §5.4) -
  //
  // `state/reconnect.ts` keeps the schedule. This file decides which host is
  // reconnected (key or ssh-agent, and its last connection in this run
  // needed no secret) and what an attempt is: the same full connection as
  // "Retry", without a secret. Connecting by hand, disconnecting and removing
  // end the series (`onConnectHost`, `onDisconnectHost`). The self-repair of
  // the control connection does not get in its way: it was cancelled when the
  // transport was lost (`markTerminalTransportLost`) and starts again only on
  // a live connection.
  const hostReconnects = createHostReconnector({
    attempt: (hostId) => connectHost(hostId),
    onActiveChange: (hostId, active) => state.setHostReconnecting(hostId, active),
    setTimer: (callback, ms) => setTimeout(callback, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  });
  /** Hosts whose last successful connection in this run needed a passphrase
   * or a password. They stay manual (UX spec §5.4). */
  const hostsConnectedWithSecret = new Set<string>();
  /** "hostname:port" of every host key prompt that expired
   * (`mountHostKeyPrompt`'s `onExpired`). If a connection by `connectHost`
   * to that target then fails with `connect_timeout`, the prompt was the
   * cause: its sentence is then shown in the sidebar notice, which is not an
   * alert, and so it is announced once. The first run and "Add host" do not
   * connect through here; their alert line announces it itself. */
  const expiredHostKeyPrompts = new Set<string>();

  function reconnectsByItself(host: Host): boolean {
    return (host.authKind === "agent" || host.authKind === "key") && !hostsConnectedWithSecret.has(host.id);
  }

  function onWindowFocus(): void {
    void getCurrentWindow()
      .requestUserAttention(null)
      .catch(() => {});
    // UX spec §5.3: when the window gets the focus, a waiting attempt starts
    // at once.
    for (const [hostId, repair] of selfRepairs) {
      if (repair.phase === "waiting") void runSelfRepair(hostId, repair);
    }
    // UX spec §5.4: so does a waiting reconnect attempt.
    hostReconnects.wake();
  }

  /** UX spec §5.4: the `online` event brings a waiting attempt forward. */
  function onOnline(): void {
    hostReconnects.wake();
  }

  function bumpConnectGeneration(hostId: string): number {
    const next = (connectGenerationByHostId.get(hostId) ?? 0) + 1;
    connectGenerationByHostId.set(hostId, next);
    return next;
  }

  function ensureGridMounted(): void {
    firstRunInGridHandle?.dispose();
    firstRunInGridHandle = null;
    if (!gridHandle) {
      gridHandle = mountGrid(elements.grid, state, {
        onTerminalError: (text, detail) => showGlobalError(text, detail),
        onCloseTerminal: closeSessionTile,
        onReconnectHost: (hostId) => void reconnectHostFromTile(hostId),
        // UX spec §7.9: the same target host chain as Ctrl+Shift+N; with a
        // host it ends in the same dialog as the sidebar (`onNewSession`,
        // including its "not connected" message).
        onNewSession: newSessionOnTargetHost,
        onConnectionLost: onTerminalConnectionLost,
        // No probe, unlike `onConnectionLost`: that ONE
        // `open_terminal` was refused says nothing about the host. The most
        // common reason is "this tmux session no longer exists", and the host
        // answers fine meanwhile. A probe would fetch a session list that
        // confirms everything, and change nothing.
        onTerminalOpenFailed: (hostId, name, socket) => state.lockInput(hostId, name, socket),
        onTerminalCapacity: (hostId, name, detail, socket) => {
          // Spec 2026-10-19 §8.3: the tile never got a channel. It closes
          // instead of staying as "Disconnected"; another click on the
          // session tries again. The raw text is behind "Copy details".
          closeSessionTile(hostId, name, socket);
          const host = state.hosts.find((candidate) => candidate.id === hostId);
          showGlobalError(t("terminal.capacity", { host: host?.label ?? hostId }), detail);
        },
      });
    }
  }

  /** What the first run gets in both places, the grid area and the "Add host"
   * dialog. */
  const firstRunOptions: FirstRunOptions = {
    beforeConnect: () => connectionListenersReady,
    onRuntimeOwnershipChange: trackRuntimeOwnership,
    // The control connection counts too: the host check runs on it alone, and
    // nothing repairs it before the host is saved.
    isConnectionLost: (runtimeId) => {
      const pending = pendingRuntimeEvents.get(runtimeId);
      return pending !== undefined && (pending.lost || (pending.control !== null && pending.control.state !== "ready"));
    },
    onHostReady: handleHostReady,
    onHostSaved: handleHostSaved,
  };

  /** UI v2 spec §9.1: with no saved host, the first run mounts in the grid
   * area, so that the sidebar stays visible. `mountGrid` and `mountFirstRun`
   * never share `elements.grid`: the grid is simply not mounted yet (see the
   * comment at `gridHandle` above; with no hosts there is no tile a dispose
   * could harm). */
  function showFirstRunInGrid(): void {
    firstRunInGridHandle = mountFirstRun(elements.grid, firstRunOptions);
  }

  function showHostsLoadError(message: string): void {
    // An unreadable `settings.toml` (say, from a newer version, see
    // `settings::parse_settings`) must not pass silently as "no hosts" (the
    // first run): that would show the user a fresh state although the
    // existing hosts are only unreadable. Show it instead of swallowing it.
    //
    // The sentence comes entirely from the backend (`could not load <path>:
    // <cause>`; UX spec §9.2 asks for the path and the cause chain) and is
    // shown without a second sentence before or after it: for a file
    // from a newer version it says itself what to do, and "repair or move the
    // file" would be wrong there.
    elements.grid.replaceChildren();
    const notice = document.createElement("p");
    notice.setAttribute("role", "alert");
    notice.textContent = message;
    elements.grid.appendChild(notice);
  }

  /** A host is newly connected AND saved (from the first run in the grid
   * area OR from the sidebar's "Add host" overlay, see `onAddHost` below;
   * both call `mountFirstRun`, the same tested path, with no second copy of
   * the connect, preflight and save logic). `entry.id` is the SETTINGS.TOML
   * ID and `runtimeId` the RUNTIME ID (see the comment on the two ID spaces
   * above); `hostFromEntry` sets the first, the second comes next to it. */
  function handleHostReady(runtimeId: string, entry: HostEntry, usedSecret: boolean): void {
    const host = hostFromEntry(entry);
    host.runtimeId = runtimeId;
    host.state = "connected";
    // First-run spec 2026-11-15 §2: a host just added is shown expanded.
    // Below it the sidebar then shows the empty list with "New session";
    // collapsed, a phone would show only the card and three icons.
    host.expanded = true;
    // Before the early events below: a transport loss right after saving
    // already asks whether the host is reconnected by itself (UX spec §5.4).
    if (usedSecret) hostsConnectedWithSecret.add(entry.id);
    else hostsConnectedWithSecret.delete(entry.id);
    state.upsertHost(host);
    // UX spec §7.1: this too is a successful connection by hand.
    workspaceSync.hostConnected(entry.id);
    applyPendingRuntimeEvents(host);
    ensureGridMounted();
    closeDialog();
    void refreshSessions(entry.id);
    scheduleStatusPoll(entry.id);
  }

  /** A host is saved, but the view that had connected it was already
   * disposed when `add_host` answered (`FirstRunOptions.onHostSaved`), and
   * the connection has been released. So it appears as after a restart:
   * saved and disconnected, with the grid instead of the first run next to
   * it. A run that has already been torn down does not take it in. */
  function handleHostSaved(entry: HostEntry): void {
    if (backgroundStopped) return;
    state.upsertHost(hostFromEntry(entry));
    ensureGridMounted();
  }

  /** List errors describe inventory freshness, never terminal transport health. */
  type SessionRefresh = { ok: true } | { ok: false; error: string };

  function sessionListError(error: unknown): SessionListError {
    const raw = error instanceof SessionListFailure ? error.dto : error;
    const dto = raw as Partial<SessionListErrorDto> | null;
    return {
      message: typeof dto?.message === "string" ? dto.message : String(raw),
      ...(typeof dto?.code === "string" ? { code: dto.code } : {}),
      ...(typeof dto?.control_generation === "number" && Number.isSafeInteger(dto.control_generation)
        ? { controlGeneration: dto.control_generation } : {}),
    };
  }

  /** A refresh must overwrite neither a newer list nor a create or kill
   * sequence in flight. The revision goes up when a mutation starts and on
   * every write of the session list. */
  const sessionListVersionByHostId = new Map<string, number>();
  // A successful snapshot is also a sign of life. A probe error from a probe
  // started before it must not replace this newer sign of life.
  const successfulSessionLists = new WeakMap<Host, number>();

  function recordSessionListSuccess(host: Host): void {
    successfulSessionLists.set(host, (successfulSessionLists.get(host) ?? 0) + 1);
  }

  interface SessionConnection {
    host: Host;
    runtimeId: string;
    generation: number;
  }

  function sessionConnection(hostId: string): SessionConnection | null {
    const host = state.hosts.find((candidate) => candidate.id === hostId);
    if (!host || host.state !== "connected" || !host.runtimeId) return null;
    return { host, runtimeId: host.runtimeId, generation: connectGenerationByHostId.get(hostId) ?? 0 };
  }

  // Each answer belongs to the connection it was requested on. Errors for a
  // host row that was removed or connected again are stale as well.
  function isCurrentConnection(connection: SessionConnection): boolean {
    const { host, runtimeId, generation } = connection;
    return (
      state.hosts.includes(host) &&
      host.state === "connected" &&
      host.runtimeId === runtimeId &&
      (connectGenerationByHostId.get(host.id) ?? 0) === generation
    );
  }

  /** The situation in which a read of the session list began. */
  interface ListRead {
    /** The connection is no longer the same, or the control generation has
     * changed: the answer no longer belongs to the current state. */
    superseded(): boolean;
    /** Like `superseded()`, and also after a list that has succeeded since,
     * or for an error of another control generation. Such a failure says
     * nothing about the current list any more. */
    failureSuperseded(failure: SessionListError): boolean;
  }

  /** Call right before `list_sessions` or `poll_status`: both checks
   * compare with the state of that moment. */
  function beginListRead(hostId: string, connection: SessionConnection): ListRead {
    const controlGeneration = state.controlForHost(hostId).generation;
    const lastSuccess = successfulSessionLists.get(connection.host) ?? 0;
    const superseded = (): boolean =>
      !isCurrentConnection(connection) || state.controlForHost(hostId).generation !== controlGeneration;
    return {
      superseded,
      failureSuperseded: (failure) =>
        superseded() ||
        (successfulSessionLists.get(connection.host) ?? 0) !== lastSuccess ||
        (failure.controlGeneration !== undefined && failure.controlGeneration !== controlGeneration),
    };
  }

  const sessionMutations = new Map<string, { connection: SessionConnection; tail: Promise<void> }>();
  const overlayStatusInFlight = new Set<string>();

  /** Create and kill, each with the list read after it, form one sequence
   * per connection. So the list of an earlier mutation cannot remove a tile
   * created later. A new connection does not wait for the old sequence. */
  function mutateSessions(connection: SessionConnection, operation: () => Promise<void>): Promise<void> {
    const hostId = connection.host.id;
    const controlGeneration = state.controlForHost(hostId).generation;
    sessionListVersionByHostId.set(hostId, (sessionListVersionByHostId.get(hostId) ?? 0) + 1);
    const previous = sessionMutations.get(hostId);
    const ready = previous && isCurrentConnection(previous.connection) ? previous.tail : Promise.resolve();
    const tail = ready.then(async () => {
      if (isCurrentConnection(connection)) await operation();
    }).finally(() => {
      if (sessionMutations.get(hostId)?.tail !== tail) return;
      sessionMutations.delete(hostId);
      // A repaired control's ready refresh may have completed while this older
      // mutation still owned the inventory. Reconcile once after releasing it.
      const control = state.controlForHost(hostId);
      if (isCurrentConnection(connection) && control.generation !== controlGeneration &&
        control.state === "ready" && state.sessionListForHost(hostId).status !== "current") {
        void refreshSessions(hostId);
      }
    });
    sessionMutations.set(hostId, { connection, tail });
    return tail;
  }

  /** The control generation under which the session list of the current
   * connection was last written. A new connection starts at 0, like the
   * backend. The list is loaded again only for another generation (UX spec
   * §5.2). */
  const listedGenerations = new Map<string, { runtimeId: string | null; generation: number }>();

  function listedGeneration(host: Host): number {
    const listed = listedGenerations.get(host.id);
    return listed && listed.runtimeId === host.runtimeId ? listed.generation : 0;
  }

  /** Membership, numeric identity and status in ONE state write: attention
   * and a tile that mounts on this notification must already see the ids and
   * the status, not the name-only intermediate state. */
  function writeSessionRecords(hostId: string, listed: SessionListDto): void {
    const host = state.hosts.find((candidate) => candidate.id === hostId);
    if (!host) return;
    // Every caller writes only under the generation it asked under.
    listedGenerations.set(hostId, { runtimeId: host.runtimeId, generation: state.controlForHost(hostId).generation });
    sessionListVersionByHostId.set(hostId, (sessionListVersionByHostId.get(hostId) ?? 0) + 1);
    state.setSessionRecords(hostId, sessionRecords(listed.own.sessions), Date.now());
    writeDefaultSessions(hostId, listed.default);
    // Every accepted list ends up here, whatever path it took. Only now do
    // the sessions exist: the saved tiles of this host take their places (UX
    // spec §7.2), and a session asked for by a click opens (§7.3). The order
    // is deliberate: saved tiles keep their place, and the user's choice then
    // takes the next free one.
    workspaceSync.hostListed(hostId);
    openSessionAfterConnect(hostId);
  }

  function sessionRecords(items: SessionListItemDto[]): Parameters<AppState["setSessionRecords"]>[1] {
    return items.map((item) => ({
      name: item.display_name,
      sessionId: item.session_id,
      serverPid: item.server_pid,
      serverStartTime: item.server_start_time,
      windowId: item.window_id,
      paneId: item.pane_id,
      panePid: item.pane_pid,
      status: item.status,
      statusReason: item.status_reason,
      unverified: item.unverified,
      attached: item.session_attached ?? null,
    }));
  }

  /** The default socket's list (standard-socket spec 2026-10-25 §6.2, §7):
   * its error applies only to it; with the switch off, the host has no
   * sessions there. If the part is missing although the switch is on now,
   * the request went out while the switch was still off (Rust leaves it out
   * only then), and its state stays as it was. A server version that has not
   * been measured gives an empty group. */
  function writeDefaultSessions(hostId: string, listed: SocketSessionsDto | null): void {
    if (listed === null) {
      if (!showsDefaultSocket(hostId)) {
        state.setUnsupportedDefaultVersion(hostId, null);
        state.clearSocket(hostId, "default");
      }
      return;
    }
    if (listed.error) {
      state.setSessionListError(hostId, sessionListError(listed.error), "default");
      return;
    }
    state.setUnsupportedDefaultVersion(hostId, listed.unsupported_version);
    // For the window size notice, `attached` counts only OTHER clients: when
    // the app shows the session right now, one of them is its own.
    const records = sessionRecords(listed.sessions).map((record) => {
      const shown = state.tileForSession(sessionKey(hostId, record.name, "default")) !== null;
      const attached = record.attached == null ? null : Math.max(0, record.attached - (shown ? 1 : 0));
      return { ...record, attached };
    });
    state.setSessionRecords(hostId, records, Date.now(), "default");
  }

  /** The switch "Show tmux sessions" (standard-socket spec 2026-10-25 §10,
   * item 1): when it is off, the app does not read this host's default socket
   * at all. When it is missing, it counts as on. */
  function showsDefaultSocket(hostId: string): boolean {
    return state.hosts.find((host) => host.id === hostId)?.showDefaultSocket !== false;
  }

  function includeDefaultArg(hostId: string): { includeDefault?: true } {
    return showsDefaultSocket(hostId) ? { includeDefault: true } : {};
  }

  /** Status overlay only, via the slim poll_status query; membership of the
   * sidebar list stays with writeSessionRecords (connect/create/kill/reload).
   * Per socket (standard-socket spec 2026-10-25 §6.3): a failure of the
   * default socket makes only that socket's sessions stale. The answer is
   * always Rust `commands::StatusPollsDto` with `own`, and with `default`
   * only when the default socket was asked for. */
  async function overlaySessionStatus(hostId: string): Promise<void> {
    if (!document.getElementById("app")) return;
    const connection = sessionConnection(hostId);
    if (!connection) return;
    if (overlayStatusInFlight.has(hostId)) return;
    const mutation = sessionMutations.get(hostId);
    if (mutation && isCurrentConnection(mutation.connection)) return;
    overlayStatusInFlight.add(hostId);
    const read = beginListRead(hostId, connection);
    const version = sessionListVersionByHostId.get(hostId) ?? 0;
    try {
      const polls = await invoke<StatusPollsDto>("poll_status", { hostId: connection.runtimeId, ...includeDefaultArg(hostId) });
      if (!document.getElementById("app")) return;
      if (read.superseded()) return;
      if ((sessionListVersionByHostId.get(hostId) ?? 0) !== version) return;
      const mutationAfter = sessionMutations.get(hostId);
      if (mutationAfter && isCurrentConnection(mutationAfter.connection)) return;
      applyStatusPoll(hostId, polls.own, "app");
      if (polls.default) {
        applyStatusPoll(hostId, polls.default, "default");
        const poll = polls.default.poll;
        if (poll?.complete) reloadDefaultListOnNews(hostId, poll);
      }
    } catch {
      // A failed poll must not rewrite the list or invent ended. It does make
      // the shown values history until a later query succeeds (MVP spec
      // §4.6).
      if (isCurrentConnection(connection)) {
        state.markStatusStale(hostId);
        state.markStatusStale(hostId, "default");
      }
    } finally {
      overlayStatusInFlight.delete(hostId);
    }
  }

  function applyStatusPoll(hostId: string, result: SocketPollDto, socket: SessionSocket): void {
    const poll = result.poll;
    if (!poll?.complete) {
      // A failed socket, or an unmeasured tmux version that answers without
      // numeric rows: nothing is observed, so shown live values become
      // history, not guesses.
      state.markStatusStale(hostId, socket);
      return;
    }
    state.patchSessionStatus(
      hostId,
      poll.sessions.map((row) => ({
        // Numeric rows never bind by name (patchSessionStatus).
        name: "",
        sessionId: row.session_id,
        serverPid: poll.server_pid,
        serverStartTime: poll.server_start_time,
        status: row.status,
        statusReason: row.status_reason,
      })),
      Date.now(),
      // UX spec §5.2: when a source failed, its "unknown" overwrites no live
      // value; the old value stays, marked as stale.
      { keepUnknown: !poll.agents_ok || !poll.titles_ok, ...(socket === "default" ? { socket } : {}) },
    );
  }

  /** Standard-socket spec 2026-10-25 §6.3: sessions of the default socket
   * are created outside the app. When its poll shows an unknown session ID
   * or a new server, the app loads the list again, at most every 10 s per
   * host. If a server runs there whose version the app does not support, its
   * sessions are never in the list; then only a new server causes a reload,
   * or the reloading would never end. */
  const DEFAULT_LIST_RELOAD_MS = 10_000;
  const defaultListReloads = new Map<string, number>();
  /** The server of the last complete poll of the default socket. */
  const defaultPollServers = new Map<string, string>();

  function reloadDefaultListOnNews(hostId: string, poll: StatusPollDto): void {
    const host = state.hosts.find((candidate) => candidate.id === hostId);
    if (!host) return;
    const polled = poll.server_pid === null ? null : `${poll.server_pid}:${poll.server_start_time}`;
    const previous = defaultPollServers.get(hostId);
    if (polled === null) defaultPollServers.delete(hostId);
    else defaultPollServers.set(hostId, polled);
    const known = host.sessions.filter((session) => socketOf(session) === "default");
    const ids = new Set(known.map((session) => session.sessionId).filter((id) => id != null));
    const server = known.find((session) => session.serverPid != null && session.serverStartTime != null);
    const listedServer = server === undefined ? undefined : `${server.serverPid}:${server.serverStartTime}`;
    const newServer =
      polled !== null &&
      ((listedServer !== undefined && listedServer !== polled) || (previous !== undefined && previous !== polled));
    const unknownSession =
      state.unsupportedDefaultVersion(hostId) === null && poll.sessions.some((row) => !ids.has(row.session_id));
    if (!newServer && !unknownSession) return;
    const now = Date.now();
    const last = defaultListReloads.get(hostId);
    if (last !== undefined && now - last < DEFAULT_LIST_RELOAD_MS) return;
    defaultListReloads.set(hostId, now);
    void refreshSessions(hostId);
  }

  // The poll rhythm per host (UX spec §5.2): the next poll starts 2 s after
  // the start of the previous one, at the earliest 0.5 s after its end; two
  // polls of one host never run at the same time. Measured from the end, the
  // interval grew with every query's duration, to about 4.5 s under four
  // flooding tiles (UX spec §5.2). While `list_sessions` runs for the host,
  // the poll skips; the list never waits for the poll. Every connection
  // starts the chain, and without a connection it ends by itself.
  let backgroundStopped = false;
  const pollTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pollStarts = new Map<string, number>();
  const listsInFlight = new Map<string, number>();

  function scheduleStatusPoll(hostId: string): void {
    if (backgroundStopped || pollTimers.has(hostId)) return;
    const started = pollStarts.get(hostId);
    // The upper bound applies only when the clock was set back since
    // `started`; otherwise the host's poll would pause by that amount.
    const delay = started === undefined
      ? SESSION_STATUS_POLL_MS
      : Math.min(
        SESSION_STATUS_POLL_MS,
        Math.max(SESSION_STATUS_POLL_GAP_MS, started + SESSION_STATUS_POLL_MS - Date.now()),
      );
    pollTimers.set(hostId, setTimeout(() => {
      pollTimers.delete(hostId);
      void runStatusPoll(hostId);
    }, delay));
  }

  async function runStatusPoll(hostId: string): Promise<void> {
    if (!sessionConnection(hostId)) return;
    // A skipped poll counts as a beat too: while a list runs, the poll looks
    // again every 2 s.
    pollStarts.set(hostId, Date.now());
    try {
      if (!listsInFlight.has(hostId)) await overlaySessionStatus(hostId);
    } finally {
      if (sessionConnection(hostId)) scheduleStatusPoll(hostId);
    }
  }

  function stopStatusPoll(hostId: string): void {
    const timer = pollTimers.get(hostId);
    if (timer !== undefined) clearTimeout(timer);
    pollTimers.delete(hostId);
    pollStarts.delete(hostId);
    // The server of an earlier connection is not a "new" one for the next.
    defaultPollServers.delete(hostId);
    defaultListReloads.delete(hostId);
  }

  /** `list_sessions` on the live connection; the poll pauses meanwhile. The
   * answer is always Rust `commands::SessionListDto` (standard-socket spec
   * 2026-10-25 §6.2), every row with all fields. */
  async function listSessions(hostId: string, runtimeId: string): Promise<SessionListDto> {
    listsInFlight.set(hostId, (listsInFlight.get(hostId) ?? 0) + 1);
    try {
      const listed = await invoke<SessionListDto>("list_sessions", { hostId: runtimeId, ...includeDefaultArg(hostId) });
      // The own socket decides whether the list succeeded (standard-socket
      // spec 2026-10-25 §7): its error takes the path of every failed call.
      // The default socket's list goes along with the error, so that an error
      // path can still write it, since an error of one socket leaves the
      // other's list valid (§6.2). `refreshSessions` writes it; after a create
      // or a kill it stays as it was.
      if (listed.own.error) throw new SessionListFailure(listed.own.error, listed.default);
      return listed;
    } finally {
      const left = (listsInFlight.get(hostId) ?? 1) - 1;
      if (left > 0) listsInFlight.set(hostId, left);
      else listsInFlight.delete(hostId);
    }
  }

  /** `hostId` is the SETTINGS ID; the translation to the runtime ID happens
   * in here and nowhere else. This function uses both spaces at once:
   * `list_sessions` means the live connection, `writeSessionRecords` and
   * `sessionListVersionByHostId` mean the saved host. One parameter for both
   * would be the one place where a caller COULD pass the wrong space, so it
   * takes the space the rest of the program thinks in.
   *
   * Without a live connection it does not ask at all: the backend would
   * answer an unknown ID with "host not connected" anyway, and the result is
   * the same. */
  async function refreshSessions(hostId: string): Promise<SessionRefresh> {
    const connection = sessionConnection(hostId);
    if (!connection) return { ok: false, error: "host not connected" };
    const { runtimeId } = connection;
    const version = sessionListVersionByHostId.get(hostId) ?? 0;
    const read = beginListRead(hostId, connection);
    try {
      const listed = await listSessions(hostId, runtimeId);
      if (read.superseded()) return { ok: true };
      // A current success confirms the connection even when a mutation in
      // flight or a newer list blocks the write of the inventory.
      recordSessionListSuccess(connection.host);
      // The guard is ONLY about the write. A refresh that was overtaken
      // stays a SUCCESSFUL refresh and returns `{ ok: true }`: the host has
      // answered. No caller reads the result (`probeHost` and `connectHost`
      // only await it); a caller that did must not take an overtaken refresh
      // as a sign that a live host failed.
      const mutation = sessionMutations.get(hostId);
      if (
        !(mutation && isCurrentConnection(mutation.connection)) &&
        (sessionListVersionByHostId.get(hostId) ?? 0) === version
      ) writeSessionRecords(hostId, listed);
      return { ok: true };
    } catch (error) {
      const failure = sessionListError(error);
      if (read.failureSuperseded(failure)) return { ok: true };
      if ((sessionListVersionByHostId.get(hostId) ?? 0) !== version) return { ok: true };
      const mutation = sessionMutations.get(hostId);
      if (mutation && isCurrentConnection(mutation.connection)) return { ok: true };
      if (error instanceof SessionListFailure) writeDefaultSessions(hostId, error.defaultPart);
      state.setSessionListError(hostId, failure);
      return { ok: false, error: failure.message };
    }
  }

  // One probe per live connection. A hanging call of the old connection must
  // not suppress the first probe after a reconnect.
  const hostProbesInFlight = new Map<string, SessionConnection>();

  // A lost PTY and a failed control query do not prove terminal transport loss.
  // Keep the affected tile locked; the probe only updates the inventory notice.
  // UX spec §5.5: a tile that reattaches quietly shows "Reconnecting…" and is
  // not locked here (no lock strip); the grid blocks its input meanwhile and
  // reports a failed series via onTerminalOpenFailed.
  function onTerminalConnectionLost(
    hostId: string,
    name: string,
    reattaching: boolean,
    socket: SessionSocket = "app",
  ): void {
    if (!reattaching) state.lockInput(hostId, name, socket);
    void probeHost(hostId);
  }

  async function probeHost(hostId: string): Promise<void> {
    const connection = sessionConnection(hostId);
    if (!connection) return;
    const inFlight = hostProbesInFlight.get(hostId);
    if (inFlight && isCurrentConnection(inFlight)) return;
    hostProbesInFlight.set(hostId, connection);
    try {
      await refreshSessions(hostId);
    } finally {
      // A late finish may remove only ITS probe, never the probe of a newer
      // connection that runs by now.
      if (hostProbesInFlight.get(hostId) === connection) hostProbesInFlight.delete(hostId);
    }
  }

  function closeSessionTile(hostId: string, name: string, socket: SessionSocket = "app"): void {
    const tile = state.tileForSession(sessionKey(hostId, name, socket));
    if (tile) state.closeTile(tile.id);
  }

  /** Ends the tmux session on the host. The confirmation lives in the
   * sidebar; whoever gets here has confirmed.
   *
   * The tile is cleared FIRST, for the same reason the backend removes its
   * terminal entry before the `kill-session`: otherwise the tile would show,
   * for a moment, a session that no longer exists.
   *
   * Then the list is fetched again, and the ended session disappears from
   * the sidebar. Deliberately through `writeSessionRecords`, which raises the
   * freshness revision, as in `createSession`: by design this write is the
   * newest.
   *
   * `target` is the session the confirmation showed. Without it, the app
   * looks up the identity by name only here; if the kill waits behind
   * another change, that name may by now belong to a new session. */
  async function killSession(
    hostId: string,
    name: string,
    socket: SessionSocket = "app",
    target?: KillTarget,
  ): Promise<void> {
    // Standard-socket spec 2026-10-25 §3: the app never ends sessions of the
    // default socket; the sidebar does not offer it there, and the backend
    // refuses.
    if (socket === "default") return;
    const connection = sessionConnection(hostId);
    if (!connection) {
      const label = state.hosts.find((h) => h.id === hostId)?.label ?? hostId;
      showGlobalError(t("session.hostNotConnected", { host: label }));
      return;
    }
    const { runtimeId } = connection;
    await mutateSessions(connection, async () => {
      closeSessionTile(hostId, name);
      // TWO separate `try` blocks, not one around both calls: otherwise a
      // network hiccup while merely reloading the list would report that
      // ending the session failed, for a session that did end. The user would
      // then look for a problem that does not exist.
      try {
        const row = target ?? state.hosts
          .find((h) => h.id === hostId)
          ?.sessions.find((s) => s.name === name && socketOf(s) === "app");
        await invoke("kill_session", {
          hostId: runtimeId,
          session: name,
          sessionId: row?.sessionId ?? null,
          serverPid: row?.serverPid ?? null,
          serverStartTime: row?.serverStartTime ?? null,
        });
      } catch (error) {
        if (!isCurrentConnection(connection)) return;
        // The tile is already closed here, and it stays closed: the backend
        // removed its terminal entry and closed the channel BEFORE it sent the
        // `kill-session` (see `kill_session_impl`). A terminal left standing
        // would be a dead one. Only the backend knows whether the session
        // still runs, and the outcome may even be unknown
        // (`outcome_unknown`). So the message does not claim it itself; it
        // names the session and the backend's sentence, which carries the
        // reason and the next step.
        showGlobalError(t("session.killFailed", { name, message: String(error) }), String(error));
        return;
      }
      if (!isCurrentConnection(connection)) return;
      const read = beginListRead(hostId, connection);
      try {
        const listed = await listSessions(hostId, runtimeId);
        if (!read.superseded()) {
          recordSessionListSuccess(connection.host);
          writeSessionRecords(hostId, listed);
        }
      } catch (error) {
        const failure = sessionListError(error);
        if (read.failureSuperseded(failure)) return;
        state.setSessionListError(hostId, failure);
        showGlobalError(t("session.killedListStale", { name }), failure.message);
      }
    });
  }

  /** Connecting by hand: "Connect" and "Retry" in the sidebar, "Reconnect"
   * in a tile, "Connect …" in quick open, the reconnect after "Save" in the
   * edit dialog, and a click on a session of a disconnected host (UX spec
   * §7.3); the startup connects its hosts the same way (§7.2). A running
   * reconnect series ends with it (§5.4): the user has taken over. If one of
   * its attempts is running, no second one is added (`connectHost` returns
   * on "connecting"); the running one then counts as this one, and its
   * failure shows with "Retry" while the series does not go on. */
  async function onConnectHost(
    hostId: string,
    secret?: { passphrase?: string; password?: string },
  ): Promise<ReconnectAttemptResult> {
    hostReconnects.stop(hostId);
    return connectHost(hostId, secret);
  }

  /** UX spec §7.2: a host from `connected` at startup, by the same path as
   * "Connect". A host that is already connected, connecting or in its
   * reconnect series is not connected a second time, and one the user has
   * disconnected meanwhile not at all. If the connection fails on the
   * network (typically, the app starts before the VPN is up), the reconnect
   * series of §5.4 takes over, if the host may reconnect by itself. Any
   * other error shows the usual state, and a missing passphrase its field,
   * without a retry. After that the startup no longer waits for this host
   * with the saved tiles; a successful attempt has reported its list by then
   * (`connectHost`). */
  async function connectRestoredHost(hostId: string): Promise<void> {
    const host = state.hosts.find((candidate) => candidate.id === hostId);
    if (backgroundStopped || !host || host.state === "connected" || host.state === "connecting" ||
      hostReconnects.isActive(hostId) || !workspaceSync.wantsConnected(hostId)) return;
    try {
      const result = await onConnectHost(hostId);
      if (result.kind === "failed" && isRetryableConnectError(result.error) && state.hosts.includes(host) &&
        reconnectsByItself(host)) {
        hostReconnects.start(hostId);
      }
    } finally {
      workspaceSync.hostSettled(hostId);
    }
  }

  /** A full connection, by hand or as an attempt of the reconnect series
   * (UX spec §5.4). The result tells the series whether to go on:
   * `superseded` means that another path has taken over the host
   * meanwhile. */
  async function connectHost(
    hostId: string,
    secret?: { passphrase?: string; password?: string },
  ): Promise<ReconnectAttemptResult> {
    const host = state.hosts.find((h) => h.id === hostId);
    // Narrowing; the callers pass only IDs from state.hosts.
    if (!host) return { kind: "superseded" };
    if (host.state === "connecting" || hostChangesInFlight.get(hostId)?.keepsConnection === false) {
      return { kind: "superseded" };
    }

    // A password host without an entered password starts no attempt: the
    // backend would fall back to ssh-agent and fail reliably with an agent
    // error, and only then would the password field appear. No attempt also
    // means no generation bump and no best-effort `disconnect_host` for an
    // old runtime ID (both below), so this branch comes BEFORE both, not
    // just before the `connect_host` call. A host with `authKind: "key"` is
    // left alone: the first attempt without a passphrase is right there,
    // because a key need not have a passphrase.
    if (host.authKind === "password" && !secret?.password) {
      // The same code as a rejected password: the notice then shows its
      // password field ("Enter it below and retry").
      state.setHostState(hostId, "failed", t("sidebar.notice.passwordRequired"), "password_required");
      return { kind: "failed", error: null };
    }

    // Reconnecting a failed terminal transport also retires any unfinished
    // control repair owned by that runtime, even before its IPC reply arrives.
    onCancelControlRepair(hostId);
    cancelSelfRepair(hostId);

    // Raises (does not set) this host's generation AND keeps the new value
    // locally, BEFORE the `connect_host` call. This local value is what BOTH
    // outcomes below (success and failure) compare against to tell whether
    // this attempt is still the newest.
    const generation = bumpConnectGeneration(hostId);

    // Best effort, BEFORE the new attempt: after a connection loss,
    // `host.runtimeId` deliberately stays (see there; the tile should stay
    // open with its lock strip). Without this step, overwriting it below
    // would lose only the POINTER to the old transport, not the transport
    // itself: `disconnect_host_impl` is the only place that takes a ready
    // transport out of the backend's table, and it would never be called for
    // the old ID again. Every loss-and-retry cycle would pile up one russh
    // session with its keepalive until the program ends.
    //
    // Not awaited, and `host.runtimeId` is NOT cleared here: a failure of
    // this call must not hold up the connection attempt, and the tile keeps
    // its lock strip until success.
    const previousRuntimeId = host.runtimeId;
    if (previousRuntimeId) {
      void invoke("disconnect_host", { hostId: previousRuntimeId }).catch(() => {});
    }

    // An expired prompt counts only for THIS connection (see
    // `expiredHostKeyPrompts`): one left over from earlier or from the first
    // run must not announce a later timeout as an expired prompt.
    const endpoint = `${host.hostname}:${host.port}`;
    expiredHostKeyPrompts.delete(endpoint);
    state.setHostState(hostId, "connecting");
    let reservation: { generation: number; runtimeId: string } | undefined;
    const isCurrent = () => state.hosts.includes(host) && connectGenerationByHostId.get(hostId) === generation;
    try {
      await connectionListenersReady;
      if (!isCurrent()) return { kind: "superseded" };
      const runtimeId = await invoke<string>("begin_connect", {});
      if (!isCurrent()) {
        trackRuntimeOwnership(runtimeId, false);
        void invoke("disconnect_host", { hostId: runtimeId }).catch(() => {});
        return { kind: "superseded" };
      }
      trackRuntimeOwnership(runtimeId, true);
      reservation = { generation, runtimeId };
      connectReservations.set(hostId, reservation);
      await invoke<string>("connect_host", {
        hostId: runtimeId,
        spec: {
          hostname: host.hostname,
          port: host.port,
          user: host.user,
          key_path: host.keyPath,
          // Without a passphrase, every reconnect to a saved key protected
          // by one would be a dead end. The value comes from the notice of
          // the failed host (`sidebar.ts`'s `buildHostNotice`) or from the
          // edit form, and lives only in memory: `settings.toml` never sees
          // it (`add_host` and `update_host` never get it, see `HostEntry`).
          //
          // `null` rather than `undefined` for an empty value:
          // `HostSpecDto.passphrase` is `Option<Zeroizing<String>>` with
          // `#[serde(default)]`, where both give `None`; with `null` the
          // payload always carries the field.
          passphrase: secret?.passphrase ?? null,
          // MVP spec §4.8: carries the password from the notice or the edit
          // form. `HostEntry.auth_kind` tells a host saved with a password
          // from an agent host (`buildHostNotice` in `sidebar.ts` picks its
          // field from it).
          password: secret?.password ?? null,
        },
      });

      if (!isCurrent()) {
        // This attempt is stale: the host was disconnected or removed while
        // it was connecting, and may have been connected again since. The
        // connection does exist now, but it no longer belongs to the current
        // attempt: close it at once and NEVER show it, whether a newer
        // attempt has already finished or is still pending.
        void invoke("disconnect_host", { hostId: runtimeId }).catch(() => {});
        return { kind: "superseded" };
      }

      // `host.id` stays untouched; the tile and focus keys depend on it. The
      // new runtime ID goes next to it; if it DIFFERS from the previous one,
      // `grid.ts::reconcile` mounts this host's tiles again (their PTY
      // channels died with the old transport).
      if (pendingRuntimeEvents.get(runtimeId)?.lost) {
        throw { code: "host_unreachable", message: t("terminal.transportLost") };
      }
      state.setRuntimeId(hostId, runtimeId);
      connectReservations.delete(hostId);
      reservation = undefined; // Ready ownership is now in AppState.
      // UX spec §5.4: whether this host reconnects by itself after a
      // transport loss depends on this connection, the last successful one.
      if (secret?.passphrase || secret?.password) hostsConnectedWithSecret.add(hostId);
      else hostsConnectedWithSecret.delete(hostId);
      state.setHostState(hostId, "connected");
      // UX spec §7.1: every successful connection, by hand, at startup or by
      // the reconnect series, goes into `connected`.
      workspaceSync.hostConnected(hostId);
      applyPendingRuntimeEvents(host);
      ensureGridMounted();
      scheduleStatusPoll(hostId);
      await refreshSessions(hostId);
      return { kind: "connected" };
    } catch (error) {
      if (reservation) {
        trackRuntimeOwnership(reservation.runtimeId, false);
        void invoke("disconnect_host", { hostId: reservation.runtimeId }).catch(() => {});
        if (connectReservations.get(hostId) === reservation) connectReservations.delete(hostId);
      }
      // The same comparison as on success: a stale failure must not
      // overwrite the state of a newer attempt that is still running (or
      // has already succeeded).
      if (isCurrent()) {
        // MVP spec §4.8: `connect_host` returns `ConnectError { code,
        // message }` rather than a plain string, and a plain `String(error)`
        // would show `"[object Object]"` instead of the message. The same
        // pattern as `createSession`'s handling of `SessionError` below:
        // `message` when there is one, otherwise the error itself as text.
        // `code` is kept next to the message on the host: it decides WHETHER
        // the notice asks for a secret (only after authentication errors),
        // and `host.authKind` decides WHICH field it shows. The series of UX
        // spec §5.4 reads the code too: it retries only network errors.
        const message = (error as { message?: unknown } | null)?.message;
        const code = (error as { code?: unknown } | null)?.code;
        state.setHostState(hostId, "failed", String(message ?? error), typeof code === "string" ? code : null);
        // The host key prompt of this connection has expired and vanished
        // without a word; only the sidebar notice carries its sentence now,
        // and that is not an alert. Announce it once, with the same wording as
        // the comparison of host states, which tells from it that the
        // sentence was already said.
        if (expiredHostKeyPrompts.delete(endpoint) && code === "connect_timeout") {
          announce(hostFailedText(host.label, String(message ?? error)));
        }
        // UX spec §7.3: a failed connection opens nothing, not even later.
        // Only when the host first needs its secret (the field then appears
        // in the sidebar) does the session open after success.
        if (code !== "password_required" && code !== "passphrase_required") sessionsAfterConnect.delete(hostId);
        return { kind: "failed", error };
      }
      return { kind: "superseded" };
    }
  }

  /** A connection the user started OUTSIDE the sidebar: "Reconnect" in a
   * tile, "Connect …" in quick open, or "Save" on changed connection fields
   * (UX spec §7.7). After the connection it returns the host when something
   * may still be focused, otherwise `null`. The host is returned when the
   * connection is still this one, no dialog is open, and the user has not
   * moved the focus meanwhile. The host key prompt does not count as a move
   * (it takes the focus itself and gives it back when it closes), and
   * neither does the sidebar, which rebuilds on every state change and gives
   * the focus to the matching new element (the same `data-focus-key`). The
   * startup (§7.2) and the reconnect series (§5.4) do not go through here,
   * and so they never expand anything. `secret` applies only to this one
   * connection, like the field of the notice. */
  async function connectFromOutsideSidebar(
    hostId: string,
    secret?: { passphrase?: string; password?: string },
  ): Promise<Host | null> {
    const host = state.hosts.find((candidate) => candidate.id === hostId);
    if (!host || host.state === "connecting") return null;
    const originalFocus = document.activeElement;
    const originalKey = originalFocus instanceof HTMLElement ? originalFocus.dataset.focusKey : undefined;
    let focusMoved = false;
    const trackFocus = (event: FocusEvent) => {
      if (event.target === originalFocus) return;
      if (originalKey !== undefined && event.target instanceof HTMLElement &&
        event.target.dataset.focusKey === originalKey) return;
      if (event.target instanceof Node && elements.hostKeyPromptRoot.contains(event.target)) return;
      focusMoved = true;
    };
    document.addEventListener("focusin", trackFocus);
    const attempt = onConnectHost(hostId, secret);
    const generation = connectGenerationByHostId.get(hostId);
    try {
      await attempt;
    } finally {
      document.removeEventListener("focusin", trackFocus);
    }
    if (!state.hosts.includes(host) || connectGenerationByHostId.get(hostId) !== generation) return null;
    // The original click allows a focus change after the connection, but
    // not one that overrides a later choice of the user or a dialog opened
    // meanwhile. This applies to the notice with the password or passphrase
    // field as well.
    if (focusMoved || elements.app.inert) return null;
    return host;
  }

  /** The answer a failed host needs in the sidebar: its notice with a
   * password or passphrase field, otherwise "Retry", the same way to sign in
   * as with the sidebar's Retry. A collapsed sidebar expands for it by the
   * same path as Ctrl+Shift+B: the workspace saves the new state, and the
   * terminals adapt once. The focus goes to the first control of the
   * notice. */
  function focusHostNotice(hostId: string): void {
    if (sidebarCollapsed) toggleSidebar();
    const row = Array.from(elements.sidebar.querySelectorAll<HTMLElement>(".row-host"))
      .find((candidate) => candidate.dataset.hostId === hostId);
    const notice = row?.closest(".sb-host-block")?.querySelector(".host-notice");
    notice?.querySelector<HTMLElement>("input, button")?.focus();
  }

  async function reconnectHostFromTile(hostId: string): Promise<void> {
    const originalTile = state.focusedTile;
    const host = await connectFromOutsideSidebar(hostId);
    // Another tile focused meanwhile is a choice of the user as well.
    if (!host || state.focusedTile !== originalTile) return;
    // The new connection may need a password or passphrase again.
    if (host.state === "failed") focusHostNotice(hostId);
    else if (host.state === "connected") gridHandle?.focusActiveTile();
  }

  /** "Connect …" in quick open (UX spec §7.5) and the reconnect after "Save"
   * on changed connection fields (§7.7): the same connection as the
   * sidebar's "Connect". If the host then needs an answer (a password host
   * without a password at once, a key host after `passphrase_required`, any
   * host after a rejected host key prompt), the sidebar shows it, even when
   * it was collapsed, and the focus goes there. A secret passed from the
   * edit form carries only this connection; if it asks for a new answer, the
   * notice asks. */
  async function connectAndFocusNotice(
    hostId: string,
    secret?: { passphrase?: string; password?: string },
  ): Promise<void> {
    const host = await connectFromOutsideSidebar(hostId, secret);
    if (host?.state === "failed") focusHostNotice(hostId);
  }

  /** The sidebar's "Disconnect": the user no longer wants the host connected
   * (UX spec §7.1). Only this path takes it out of `connected`; removing has
   * its own (`onRemoveHost`), and an edit disconnects without taking it out
   * and then connects again itself (`submitEdit`, then the save handler in
   * `onEditHost`). */
  function onUserDisconnectHost(hostId: string): void {
    workspaceSync.hostDisconnectedByUser(hostId);
    onDisconnectHost(hostId);
  }

  /** Disconnects a host and clears everything that depends on its
   * connection. `keepTiles`: its tiles stay (an edit with a reconnect, UX
   * spec §7.7); the grid locks them until the new connection attaches them
   * again the usual way, and the new session list clears a session that no
   * longer exists by then. */
  function onDisconnectHost(hostId: string, keepTiles = false): void {
    const host = state.hosts.find((h) => h.id === hostId);
    if (!host) return;
    // A cancelled connection opens nothing any more (UX spec §7.3).
    sessionsAfterConnect.delete(hostId);
    onCancelControlRepair(hostId);
    // Disconnecting and removing end the self-repair, the reconnect series
    // (UX spec §5.4) and the poll rhythm.
    cancelSelfRepair(hostId);
    hostReconnects.stop(hostId);
    stopStatusPoll(hostId);
    const reservation = connectReservations.get(hostId);
    connectReservations.delete(hostId);
    if (reservation) {
      trackRuntimeOwnership(reservation.runtimeId, false);
      void invoke("disconnect_host", { hostId: reservation.runtimeId }).catch(() => {});
    }

    if (host.state === "connecting") {
      // Invalidate even while begin_connect has not delivered its ID yet.
      bumpConnectGeneration(hostId);
    }

    // `disconnect_host_impl` sends no `terminal://connection-lost` for the
    // terminals it closes (it removes each entry before closing it, like
    // every deliberate close; see the doc comment of
    // `OutputSink::connection_lost` in `commands.rs`). Without this cleanup,
    // tiles showing sessions of this host would keep a `sessionKey` that
    // points to a PTY channel already closed. With `keepTiles` they keep it
    // on purpose: without a runtime ID the grid mounts nothing and locks the
    // tile.
    if (!keepTiles) {
      // Over a copy: `closeTile` takes the tile out of the list, and an index
      // over the list itself would skip every second one.
      for (const tile of state.tiles.filter((candidate) => candidate.sessionKey.startsWith(`${hostId}/`))) {
        state.closeTile(tile.id);
      }
    }
    const runtimeId = host.runtimeId;
    // Cleared before the `invoke`, not after: `runtimeId` means "there is a
    // live connection". From here on there is none, and the next connection
    // should not disconnect the same ID again.
    state.setRuntimeId(hostId, null);
    state.setHostState(hostId, "disconnected");
    if (runtimeId) {
      void invoke("disconnect_host", { hostId: runtimeId }).catch(() => {
        // Best effort: the sidebar already shows the host as disconnected.
      });
    }
  }

  async function onRemoveHost(hostId: string): Promise<void> {
    const host = state.hosts.find((h) => h.id === hostId);
    if (!host || hostChangesInFlight.has(hostId)) return;
    hostChangesInFlight.set(hostId, { keepsConnection: false });
    // Disconnect even a failed host: it can still carry a runtime ID and tiles.
    // Keep its generation on failure so a late connect can never become current.
    onDisconnectHost(hostId);
    try {
      await invoke("remove_host", { id: hostId });
      connectGenerationByHostId.delete(hostId);
      hostsConnectedWithSecret.delete(hostId);
      hostProbesInFlight.delete(hostId);
      sessionListVersionByHostId.delete(hostId);
      listedGenerations.delete(hostId);
      state.removeHost(hostId);
      workspaceSync.hostRemoved(hostId);
    } catch (error) {
      // The backend's sentence names the file and the cause; without it
      // nobody would know what made the removal fail. So the banner shows
      // it.
      showGlobalError(t("sidebar.removeFailed", { label: host.label, message: String(error) }), String(error));
    } finally {
      hostChangesInFlight.delete(hostId);
    }
  }

  /** "Remove old key" for a host refused for a changed host key (design
   * 2026-12-19 §6). With a line removed the app connects again (a password
   * host once its password is entered), and the host key question with the
   * new fingerprint follows; aidevbridge never trusts
   * the new key by itself. With none, the notice says where else the refusal
   * may come from. An error stays in the notice, with the button, to try
   * again. */
  async function onForgetHostKey(hostId: string): Promise<void> {
    const host = state.hosts.find((h) => h.id === hostId);
    if (!host || host.state !== "failed" || host.errorCode !== "host_key_changed" || hostChangesInFlight.has(hostId)) return;
    // A connection started before the file is rewritten (a second Enter lands
    // on Retry) would be refused for the old key once more, and the next
    // removal would find nothing.
    hostChangesInFlight.set(hostId, { keepsConnection: false });
    let removed: number;
    try {
      ({ removed } = await invoke<{ removed: number }>("forget_host_key", { hostname: host.hostname, port: host.port }));
    } catch (error) {
      settleKeyRemoval(hostId, String(error), "host_key_changed");
      return;
    } finally {
      hostChangesInFlight.delete(hostId);
    }
    const name = knownHostsName(host.hostname, host.port);
    if (removed === 0) {
      settleKeyRemoval(hostId, t("hostKeyRemove.nothing", { host: name }), "host_key_rejected");
      return;
    }
    // A password host starts no attempt without its password
    // (`connectHost`), so the notice asks for it and says that the old key
    // is gone; Retry with the password then brings the host key question.
    const settleRemoved = (h: Host): void =>
      h.authKind === "password"
        ? settleKeyRemoval(h.id, t("hostKeyRemove.removedPassword", { host: name }), "password_required")
        : settleKeyRemoval(h.id, t("hostKeyRemove.removedRetry", { host: name }), "host_key_rejected");
    // The entries were also those of every other saved host with this name
    // and port (another user, say): it needs no removal any more.
    state.hosts
      .filter((h) => h !== host && h.state === "failed" && h.errorCode === "host_key_changed"
        && knownHostsName(h.hostname, h.port).toLowerCase() === name.toLowerCase())
      .forEach(settleRemoved);
    if (host.authKind === "password") settleRemoved(host);
    else void onConnectHost(hostId);
  }

  /** The host stays failed with the result as its message. A change from
   * failed to failed is announced by nobody else (`hostTransitionText`), and
   * the focus has moved on, so the result is announced here. */
  function settleKeyRemoval(hostId: string, text: string, code: string): void {
    state.setHostState(hostId, "failed", text, code);
    announce(text);
  }

  function onReloadSessions(hostId: string): void {
    void refreshSessions(hostId);
  }

  function onNewSession(hostId: string): void {
    const host = state.hosts.find((h) => h.id === hostId);
    // Narrowing only: the callers pass only IDs from `state.hosts`.
    if (!host) return;

    // Spec 2026-10-19 §5.1, item 3: at a limit the notice and nothing else,
    // before the dialog; otherwise tmux would create the session and the
    // notice would come only afterwards. Before the connection guard, as for
    // a click on a session (`openSessionFromSidebar`): connecting does not
    // help at a limit. Every path runs through here (Ctrl+Shift+N, the
    // buttons in the sidebar and the empty grid, "New session on …" in quick
    // open); the check after creation in `createSession` stays for the case
    // that the tiles have changed meanwhile.
    const limit = state.newSessionLimit(hostId);
    if (limit) {
      showTileLimit(limit);
      return;
    }

    // A call for a host that is disconnected or still connecting would go
    // nowhere with the (maybe long stale) ID, with a backend message the
    // user cannot make sense of ("host not connected"). Explain it visibly
    // instead of passing it to the backend. `sidebar.ts` disables the "New
    // session" button on a host that is not connected, but this guard stays:
    // `Ctrl+Shift+N` (`newSessionOnTargetHost`; items 1 and 2 of the chain
    // in `newSessionTargetHostId` also take a disconnected host) does not
    // come through that button, and the connection can drop between opening
    // and submitting the dialog (see the same guard in `createSession`).
    // `!host.runtimeId` belongs in the SAME condition, not a second one
    // below: both mean the same to the user ("this host has no connection
    // right now"), and the narrowing is what makes the runtime ID usable for
    // the dialog below. A "connected" host without a runtime ID cannot exist
    // after a successful connection; this half is a TS narrowing, not a
    // second claim about the state.
    if (host.state !== "connected" || !host.runtimeId) {
      showGlobalError(t("sessionDialog.hostNotConnected", { host: host.label }));
      return;
    }
    // A shell that writes text to stdout, or a system the app does not work
    // with yet, blocks a new session (`AppState.newSessionBlock`). Like the
    // disabled button in the sidebar, this also covers Ctrl+Shift+N and
    // quick open.
    const block = state.newSessionBlock(hostId);
    if (block) {
      showGlobalError(t(NEW_SESSION_BLOCKED[block], { host: host.label }));
      return;
    }

    // Taken into a local constant: the narrowing above does not carry into
    // the callback below (`host.runtimeId` is a mutable field).
    const runtimeId = host.runtimeId;
    // UX spec §7.6: this host's recent directories from the workspace.
    const dirs = workspaceSync.dirs(host.id);

    let dialog: SessionDialogHandle | undefined;
    openDialog({
      title: t("sessionDialog.heading", { host: host.label }),
      // The wide dialog (UI v2 spec §11.1): this is the only dialog with the
      // directory tree.
      wide: true,
    }, (container) => {
      dialog = mountSessionDialog(container, {
        // The RUNTIME ID: the directory tree in the dialog calls
        // `list_directories` and `create_directory`, which look the host up
        // in the same table as `create_session` (see the comment on the two
        // ID spaces). `onSubmit` below goes through `createSession`, which
        // takes the settings ID: the boundary lies at the backend edge, not
        // here.
        hostId: runtimeId,
        // The directory of the session created last (from this run,
        // otherwise the saved one), otherwise the home directory (empty).
        initialCwd: host.lastCwd || dirs?.last || "",
        recentDirs: dirs?.recent ?? [],
        // The state this app KNOWS; it cannot offer more, and the dialog's
        // own comment says this is best effort. The backend has the final
        // say. Only the names of the own socket are taken: the new session is
        // created there (standard-socket spec 2026-10-25 §3), and a name that
        // exists only on tmux's default socket is free there. The name
        // suggestion still avoids both lists.
        existingSessions: host.sessions.filter((s) => socketOf(s) === "app").map((s) => s.name),
        otherSessions: host.sessions.filter((s) => socketOf(s) === "default").map((s) => s.name),
        onSubmit: (cwd, name) => {
          // Writing the directory back is the caller's job (see the head
          // comment of `session-dialog.ts`), and only after a successful
          // creation (`rememberSessionDir`).
          closeDialog();
          void createSession(hostId, cwd, name);
        },
        onCancel: () => closeDialog(),
      });
      return dialog;
    });
    // Only now (UX spec §7.6): `openDialog` puts the focus on the close
    // button AFTER the build, so a focus set during the build would be lost.
    dialog?.focusName();
  }

  /** UX spec §7.6: after EVERY successful creation, `cwd` is this host's
   * directory used last and comes first among the recent ones, in the run
   * (`host.lastCwd`) as in the workspace (`dirs[host]`, also after a
   * restart); a failed creation changes neither. A host removed meanwhile
   * gets no directories back. */
  function rememberSessionDir(hostId: string, cwd: string): void {
    const host = state.hosts.find((candidate) => candidate.id === hostId);
    if (!host) return;
    const dirs = withRecentDir(workspaceSync.dirs(hostId), cwd);
    workspaceSync.setDirs(hostId, dirs);
    host.lastCwd = dirs.last ?? cwd;
  }

  /** `hostId` is the SETTINGS ID, as for `refreshSessions` and for the same
   * reason: `create_session` and `list_sessions` mean the live connection,
   * `writeSessionRecords` and `openSession` the saved host. The translation
   * stays inside this function. */
  async function createSession(
    hostId: string,
    cwd: string,
    name: string | null = null,
  ): Promise<void> {
    const connection = sessionConnection(hostId);
    if (!connection) {
      // Reachable although `onNewSession` has checked the state already: the
      // connection may have ended between opening the dialog and submitting
      // it (not by the user's Disconnect: an open dialog makes `#app`
      // inert). The same message as when opening a session; it says
      // what to do instead of passing on "host not connected" from the
      // backend.
      const label = state.hosts.find((h) => h.id === hostId)?.label ?? hostId;
      showGlobalError(t("session.hostNotConnected", { host: label }));
      return;
    }
    // As in `onNewSession`: the list may have failed with a blocking code
    // between opening the dialog and submitting it.
    const block = state.newSessionBlock(hostId);
    if (block) {
      const label = state.hosts.find((h) => h.id === hostId)?.label ?? hostId;
      showGlobalError(t(NEW_SESSION_BLOCKED[block], { host: label }));
      return;
    }
    const { runtimeId } = connection;
    await mutateSessions(connection, async () => {
      try {
        const session = await invoke<string>("create_session", { hostId: runtimeId, cwd, name });
        // Before the guard: the session exists on the host, even if the
        // connection has changed meanwhile.
        rememberSessionDir(hostId, cwd);
        if (!isCurrentConnection(connection)) return;
        // The order is binding: `list_sessions` MUST run before
        // `openSession`. `AppState.openSession` creates the tile in any case,
        // but marks as open only a session ALREADY in `host.sessions`;
        // otherwise `resolveSession` (`grid.ts`) would not find the new
        // session, and `reconcile()` would mount no terminal at all: a tile
        // with a `sessionKey` but nothing to show.
        let listed: SessionListDto;
        const read = beginListRead(hostId, connection);
        try {
          listed = await listSessions(hostId, runtimeId);
        } catch (error) {
          const failure = sessionListError(error);
          if (read.failureSuperseded(failure)) return;
          state.setSessionListError(hostId, failure);
          showGlobalError(t("session.createdListStale", { name: session }), failure.message);
          return;
        }
        if (read.superseded()) return;
        recordSessionListSuccess(connection.host);
        // This list completes the current mutation. Writing it before the
        // new tile appears invalidates refreshes still in flight.
        writeSessionRecords(hostId, listed);
        workspaceSync.beforeUserOpen();
        const opened = state.openSession(hostId, session);
        if (opened.kind === "limit") {
          showTileLimit(opened);
          return;
        }
        // As when opening from the sidebar: the user has just created this
        // session, and it is visible, so the focus belongs in it, and the
        // tile lights up (spec 2026-10-19 §5.1, item 2, and §6.2).
        gridHandle?.focusActiveTile();
        gridHandle?.revealTile(opened.tileId);
      } catch (error) {
        if (!isCurrentConnection(connection)) return;
        // Told apart by STRUCTURE, not by matching text: `create_session`
        // returns `{ kind, message }` (see `SessionError` in `commands.rs`).
        // Matching prose the backend writes would break silently as soon as
        // someone changes a word there.
        //
        // `message` stays available as the raw text behind "Copy details" (UX
        // spec §10). Only for `outcome_unknown` is it itself the sentence the
        // user reads (see below).
        const kind = (error as { kind?: unknown } | null)?.kind;
        if (kind === "duplicate" && name) {
          const label = state.hosts.find((h) => h.id === hostId)?.label ?? hostId;
          showGlobalError(t("session.error.duplicate", { name, host: label }));
          return;
        }
        const message = String((error as { message?: unknown } | null)?.message ?? error);
        if (kind === "shell_stdout" || kind === "windows_host") {
          // The backend checked before creating and created nothing: the
          // shell writes to stdout, or the app does not work with the host's
          // system yet. The list did not know yet (right after connecting,
          // or after a list error of another kind); from now on the frontend
          // blocks as well, until a list without this error comes.
          state.setSessionListError(hostId, { code: kind, message });
          const label = state.hosts.find((h) => h.id === hostId)?.label ?? hostId;
          showGlobalError(t(NEW_SESSION_BLOCKED[kind], { host: label }), message);
          return;
        }
        if (kind === "outcome_unknown") {
          // The creation may have taken effect. The backend's sentence says
          // to reload the session list first; the "try again" of
          // `session.error` would create a second session. So it is shown in
          // full.
          showGlobalError(message, message);
          return;
        }
        showGlobalError(t("session.error"), message);
      }
    });
  }

  function onEditHost(hostId: string): void {
    const host = state.hosts.find((h) => h.id === hostId);
    if (!host || hostChangesInFlight.has(hostId)) return;

    const initial: Partial<HostFormValue> = {
      label: host.label,
      hostname: host.hostname,
      user: host.user,
      port: host.port,
      showDefaultSocket: host.showDefaultSocket !== false,
    };
    // MVP spec §4.8: `initial.auth` carries the auth kind ACTUALLY stored,
    // also for a password or ssh-agent host (see `storedAuthChoice`).
    // Without it, `host-form.ts`'s `applyPreselection()` would guess from the
    // keys and placeholders it finds.
    initial.auth = storedAuthChoice(host);

    openDialog({
      title: t("hostForm.heading.edit"),
      // The sidebar rebuilds its rows on every AppState change (a successful
      // save and the disconnect after it included), so the opener may have
      // left the document when the dialog closes; this host's row is then
      // the return target.
      fallbackFocus: () => Array.from(elements.sidebar.querySelectorAll<HTMLElement>(".row-host"))
        .find((row) => row.dataset.hostId === hostId) ?? null,
    }, (container) => {
      let disposed = false;
      let pending = false;
      const formHost = document.createElement("div");
      const errorEl = document.createElement("p");
      errorEl.setAttribute("role", "alert");
      container.append(formHost, errorEl);
      const form = mountHostForm(formHost, {
        mode: "edit",
        initial,
        existing: state.hosts
          .filter((h) => h.id !== hostId)
          .map((h) => ({ hostname: h.hostname, user: h.user, port: h.port })),
        onSubmit: (values) => {
          if (pending) return;
          pending = true;
          errorEl.textContent = "";
          formHost.inert = true;
          formHost.setAttribute("aria-busy", "true");
          void submitEdit(host, values).then((outcome) => {
            if (outcome.saved) {
              // Close first: the dialog shell gives the focus back. Then a
              // host whose connection fields changed reconnects by the path
              // of "Connect …", once, with the password or passphrase typed
              // in the form if there is one. If it then still needs an
              // answer, the field appears and the focus goes into it (UX spec
              // §7.7). This happens even when Escape has already closed the
              // dialog during the save: the host wanted to be connected.
              if (!disposed) closeDialog();
              if (outcome.reconnect) void connectAndFocusNotice(hostId, reconnectSecret(values));
              return;
            }
            if (disposed) return;
            errorEl.textContent = outcome.error;
            formHost.inert = false;
            formHost.removeAttribute("aria-busy");
            pending = false;
            formHost.querySelector<HTMLElement>('button[type="submit"]')?.focus();
          });
        },
      });
      return {
        dispose() {
          disposed = true;
          form.dispose();
        },
      };
    });
  }

  /** What a "Save" in the edit dialog gave: saved, and whether the host is
   * then reconnected, or else the message for the dialog. */
  type EditOutcome = { saved: true; reconnect: boolean } | { saved: false; error: string };

  /** Saves an edit (UX spec §7.7). Saving comes FIRST: `update_host` only
   * writes settings.toml and touches no connection. If it fails, nothing is
   * disconnected: the connection, the tiles and a running reconnect series
   * stay, and a new "Save" goes like the first.
   *
   * Only after success does it matter what changed. Only the name: nothing
   * else happens, and a running reconnect series (§5.4) goes on. Connection
   * fields (`changesConnection`) on a host that wants a connection
   * (connected, connecting, failed or in its reconnect series): the series
   * ends, the host is disconnected, its tiles stay locked, and `onEditHost`
   * connects it once with the new values. This is not a disconnect by the user:
   * the host stays in `connected` (§7.1). A disconnected host is only
   * saved. */
  async function submitEdit(host: Host, values: HostFormValue): Promise<EditOutcome> {
    if (!state.hosts.includes(host) || hostChangesInFlight.has(host.id)) {
      return { saved: false, error: t("hostForm.editFailed", { label: host.label, message: t("hostForm.editBusy") }) };
    }
    const connectionChanged = changesConnection(host, values);
    const showedDefault = host.showDefaultSocket !== false;
    hostChangesInFlight.set(host.id, { keepsConnection: true });
    try {
      const saved = await editHost(host, values);
      // In place, not `upsertHost`: the same object, so that jobs of this
      // host in flight (session list, status poll) still recognize it as
      // theirs. Before the disconnect, so that the reconnect reads the new
      // values.
      state.updateHostSettings(host.id, settingsFromEntry(saved));
      // The state of NOW: if the user disconnected during the save (Escape,
      // then "Disconnect"), the edit is only saved.
      const reconnect = connectionChanged && host.state !== "disconnected";
      if (reconnect) onDisconnectHost(host.id, true);
      // Standard-socket spec 2026-10-25 §10, item 1: the switch applies at
      // once. A connected host loads its list again; when it is off, the
      // default socket's sessions disappear with their tiles.
      else if (showedDefault !== (host.showDefaultSocket !== false) && host.state === "connected") {
        void refreshSessions(host.id);
      }
      return { saved: true, reconnect };
    } catch (error) {
      // The sentence names the reason, because it is also shown in the
      // dialog, which has no "Copy details"; the banner offers the raw text
      // as well.
      const message = t("hostForm.editFailed", { label: host.label, message: String(error) });
      showGlobalError(message, String(error));
      return { saved: false, error: message };
    } finally {
      hostChangesInFlight.delete(host.id);
    }
  }

  function onAddHost(): void {
    // The same connect, preflight and save view as the first run, only in
    // the overlay instead of the grid area (the grid with its terminals runs
    // there already): no second code path for adding a host, whether it is
    // the first or the fifth.
    openDialog({ title: t("firstRun.heading") }, (container) =>
      // `compact` (UI v2 spec §9.6): no logo, name, tagline or requirements
      // line here; the dialog header already carries the title.
      mountFirstRun(container, { ...firstRunOptions, compact: true }),
    );
  }

  // The keyboard (design system 2026-07-27 §7.5): the actions behind the
  // chords. `installKeyboard` (keyboard.ts) attaches the listeners
  // themselves to `document` further down.
  /** May this session go into a tile right now, or is it no placement at
   * all, only a focus change?
   *
   * That difference is the whole point: a session ALREADY in a visible tile
   * is only focused by `openSession`; there is nothing to open, nothing to
   * displace and no `open_terminal` involved (spec 2026-10-19 §5.1, item 1).
   * A state guard in front would shut out exactly that case for the tile of
   * a FAILED host, which stays visible with its lock strip (see
   * `Host.runtimeId`); the user must be able to come back to it, by keyboard
   * too, to read the last output.
   *
   * The guard applies to everything else: the sidebar shows session rows
   * for a disconnected host too (the list stays on disconnect), and without
   * the guard a click on one would take a tile (maybe displacing a RUNNING
   * session), set `open = true`, and the tile header would show title and
   * host name above an empty box. `!host.runtimeId` belongs in the same
   * condition: without a live connection `grid.ts::reconcile` mounts nothing
   * anyway. */
  function canOpenSession(host: Host, name: string, socket: SessionSocket = "app"): boolean {
    const shown = state.tileForSession(sessionKey(host.id, name, socket)) !== null;
    return shown || (host.state === "connected" && host.runtimeId !== null);
  }

  /** Spec 2026-10-19 §5.3: at a limit a notice appears, and nothing closes.
   * It is shown in the global banner, in the neutral version without the
   * danger tone. */
  function showTileLimit(result: Extract<OpenResult, { kind: "limit" }>): void {
    const host = state.hosts.find((candidate) => candidate.id === result.hostId);
    showGlobalError(
      result.scope === "host"
        ? t("tile.limit.host", { host: host?.label ?? result.hostId, count: String(MAX_TILES_PER_HOST) })
        : t("tile.limit.total", { count: String(MAX_TILES) }),
      undefined,
      "neutral",
    );
  }

  /** Standard-socket spec 2026-10-25 §10, item 2: when a session of the
   * default socket opens in a new tile while another client is already
   * attached to it, the neutral notice says that tmux now sizes the window
   * to this tile. At most once per run, and nothing of it is saved. */
  let foreignSizeHintShown = false;

  function noteForeignOpen(hostId: string, name: string, socket: SessionSocket, result: OpenResult): void {
    if (socket !== "default" || foreignSizeHintShown) return;
    if (result.kind !== "added" && result.kind !== "replaced") return;
    const session = state.hosts
      .find((host) => host.id === hostId)
      ?.sessions.find((candidate) => candidate.name === name && socketOf(candidate) === "default");
    if ((session?.attached ?? 0) === 0) return;
    foreignSizeHintShown = true;
    showGlobalError(t("tile.foreign.sizeHint"), undefined, "neutral");
  }

  /** How the choice was made: Ctrl+click and Ctrl+Enter replace the focused
   * tile (spec 2026-10-19 §5.2). */
  interface OpenRequest {
    replace?: boolean;
    /** Standard-socket spec 2026-10-25 §5: when it is missing, it is the
     * own socket. */
    socket?: SessionSocket;
  }

  /** The path by which a session comes into a tile AT THE USER'S WISH: a
   * click on a sidebar row or a session in quick open (through
   * `openSessionFromSidebar`), and Ctrl+Shift+A and the rail's waiting
   * counter (both through `openNextWaitingSession`).
   *
   * The guard sits HERE and not in the sidebar's callback
   * (`openSessionFromSidebar`), so that Ctrl+Shift+A and the waiting
   * counter go through it as well: they do not pass that callback
   * (`openNextWaitingSession` calls `openSidebarSession`).
   *
   * Two other places call `state.openSession`, deliberately past this guard
   * (named here so nobody takes them for forgotten): `createSession` (the
   * session has just been created on a connected host) and
   * `openSessionAfterConnect` (the host has just connected and listed).
   * "Reconnect" in the lock strip (`grid.ts::requestReconnect`) does not call
   * `openSession`: it replaces the channel in place or reconnects the
   * host. */
  function openSessionByUser(hostId: string, name: string, request: OpenRequest = {}): void {
    const host = state.hosts.find((h) => h.id === hostId);
    if (!host) return;
    const socket = request.socket ?? "app";
    const session = host.sessions.find((candidate) => candidate.name === name && socketOf(candidate) === socket);
    if (session && !isOpenable(session)) {
      showGlobalError(
        t("sidebar.session.foreignUnbound", { reason: session.unverified ?? t("sidebar.session.unbound") }),
        undefined,
        "neutral",
      );
      return;
    }
    if (!canOpenSession(host, name, socket)) {
      showGlobalError(t("session.hostNotConnected", { host: host.label }));
      return;
    }
    workspaceSync.beforeUserOpen();
    const result = request.replace
      ? state.replaceFocusedTile(hostId, name, socket)
      : state.openSession(hostId, name, socket);
    if (result.kind === "limit") {
      showTileLimit(result);
      return;
    }
    noteForeignOpen(hostId, name, socket, result);
    // Android spec 2026-10-27 §5.1: the chosen session should be seen, even
    // when it was already in the focused tile.
    compactShell?.setSessionsOpen(false);
    // Spec 2026-10-19 §5.1 and §6.2: the keyboard focus follows the tile,
    // and the tile lights up. Here and not in
    // `grid.ts`'s `render()`: THIS is the user's intent (see
    // `GridHandle.focusActiveTile`, `GridHandle.revealTile`).
    gridHandle?.focusActiveTile();
    gridHandle?.revealTile(result.tileId);
  }

  function openSidebarSession(session: Session): void {
    openSessionByUser(session.hostId, session.name, socketOf(session) === "default" ? { socket: "default" } : {});
  }

  /** UX spec §7.3: per host, the session a click on its row wants to open
   * once the host is connected and its list is there, and whether it should
   * replace the focused tile (Ctrl+click, spec 2026-10-19 §5.2). */
  const sessionsAfterConnect = new Map<string, { name: string; replace: boolean; socket: SessionSocket }>();

  /** A click on a session row in the sidebar; session items in quick open
   * take this path too. If the host is not connected and the session is not
   * visible already, the click connects it like "Connect" and opens the
   * session once the list contains it (UX spec §7.3). At a limit the click
   * does not connect first; it shows the notice at once (spec 2026-10-19
   * §5.1, item 3). If the host needs a password, the field shows afterwards,
   * and the session opens after success; a failed connection opens nothing
   * (`connectHost`). Only this path connects; Ctrl+Shift+A skips a session
   * that cannot be opened. */
  function openSessionFromSidebar(hostId: string, name: string, request: OpenRequest = {}): void {
    const host = state.hosts.find((h) => h.id === hostId);
    if (!host) return;
    const socket = request.socket ?? "app";
    if (canOpenSession(host, name, socket)) {
      openSessionByUser(hostId, name, request);
      return;
    }
    // Spec 2026-10-19 §5.1, items 2 and 3: there is a new tile only below the
    // limits. When one is reached, the click does not connect the host at
    // all; otherwise a password host would ask for the password, and the
    // tile would still not come. The same rule as for opening (`openLimit`,
    // so `planOpen`). Replacing (Ctrl+click) does not change the number of
    // tiles; `openSessionAfterConnect` checks its limit after connecting.
    if (!request.replace) {
      const limit = state.openLimit(hostId, name, socket);
      if (limit) {
        showTileLimit(limit);
        return;
      }
    }
    sessionsAfterConnect.set(hostId, { name, replace: request.replace === true, socket });
    // If the host is connecting right now (say, an attempt of the reconnect
    // series of UX spec §5.4), the running connection brings the list.
    // "Connect" would not get through here anyway (`connectHost` returns on
    // "connecting") and would only end the series.
    if (host.state === "connecting") return;
    void onConnectHost(hostId).then((result) => {
      // If no connection came about at all (say, while an edit or a removal
      // is being saved) and none is running, nothing brings the list, so
      // nothing waits for it either.
      const current = state.hosts.find((candidate) => candidate.id === hostId);
      const pending = sessionsAfterConnect.get(hostId);
      if (result.kind === "superseded" && current?.state !== "connecting" && pending?.name === name && pending.socket === socket) {
        sessionsAfterConnect.delete(hostId);
      }
    });
  }

  /** Opens the session asked for by a click once its host's list is there
   * (`writeSessionRecords`), once. It takes the focus only while the focus
   * is still in the sidebar, where the click was: if the user works in a
   * tile or a dialog by now, the focus stays there. */
  function openSessionAfterConnect(hostId: string): void {
    const wanted = sessionsAfterConnect.get(hostId);
    if (wanted === undefined) return;
    sessionsAfterConnect.delete(hostId);
    const host = state.hosts.find((h) => h.id === hostId);
    const session = host?.sessions.find((candidate) => candidate.name === wanted.name && socketOf(candidate) === wanted.socket);
    if (!session || !isOpenable(session)) return;
    workspaceSync.beforeUserOpen();
    const result = wanted.replace
      ? state.replaceFocusedTile(hostId, wanted.name, wanted.socket)
      : state.openSession(hostId, wanted.name, wanted.socket);
    if (result.kind === "limit") {
      showTileLimit(result);
      return;
    }
    noteForeignOpen(hostId, wanted.name, wanted.socket, result);
    gridHandle?.revealTile(result.tileId);
    // The sidebar and the icon rail count the same: whoever collapses the
    // sidebar after the click on the session has the focus on the rail's
    // expand button.
    const active = document.activeElement;
    const focusFree = active === null || active === document.body ||
      elements.sidebar.contains(active) || sidebarRailHandle.contains(active);
    if (focusFree && !elements.app.inert) gridHandle?.focusActiveTile();
  }

  /** Ctrl+Shift+1-9 (spec 2026-10-19 §5.7): focuses the tile at position N.
   * The tile lights up (§6.2). */
  function focusTileByNumber(n: number): void {
    if (!state.focusTileAt(n - 1)) return;
    gridHandle?.focusActiveTile();
    if (state.focusedTile !== null) gridHandle?.revealTile(state.focusedTile);
  }

  /** Ctrl+Shift+Up/Down (spec 2026-10-19 §5.7): the focus goes to the
   * previous or next tile. The keys do not step through the list: by §5.1
   * that would create a tile per key press. The tile lights up (§6.2). */
  function focusAdjacentTileByUser(delta: 1 | -1): void {
    if (!state.focusAdjacentTile(delta)) return;
    gridHandle?.focusActiveTile();
    if (state.focusedTile !== null) gridHandle?.revealTile(state.focusedTile);
  }

  /** The target host of Ctrl+Shift+N (UX spec §7.9), the first that applies:
   *  1. the host of the focused occupied tile,
   *  2. the host of the occupied tile focused last (recorded in `AppState`;
   *     if that tile has closed, it goes on with 3),
   *  3. the sidebar's active host, if connected,
   *  4. the only connected host.
   * Otherwise `null`. A host from 1 or 2 need not be connected: then
   * `onNewSession` says what to do. */
  function newSessionTargetHostId(): string | null {
    const fromTile = state.hostIdOfTile(state.focusedTile) ?? state.hostIdOfTile(state.lastFocusedOccupiedTile());
    if (fromTile !== null) return fromTile;
    // `sidebarHandle` is declared further down; this runs only after the
    // mount, from a key press or a click (the same pattern as
    // `setSidebarCollapsed`).
    const active = state.hosts.find((h) => h.id === sidebarHandle.activeHostId());
    if (active?.state === "connected") return active.id;
    const connected = state.hosts.filter((h) => h.state === "connected");
    return connected.length === 1 ? connected[0].id : null;
  }

  /** Ctrl+Shift+N and the "New session" button in the empty grid: ONE
   * function for both, so that the button's tooltip "New session
   * (Ctrl+Shift+N)" is true. With a target host it opens the same dialog as
   * the sidebar's "New session" button, with no second path; without one,
   * quick open (UX spec §7.9, item 5). With at least two connected hosts it
   * starts with the query "New session", which leaves "New session on
   * {host}" per host; with no connected host that query would lead nowhere
   * ("No matches"), so it starts without a query and the "Connect …" rows
   * come first. */
  function newSessionOnTargetHost(): void {
    const hostId = newSessionTargetHostId();
    if (hostId !== null) {
      onNewSession(hostId);
      return;
    }
    const anyConnected = state.hosts.some((h) => h.state === "connected");
    showQuickOpen(anyConnected ? t("quickOpen.newSessionQuery") : undefined);
  }

  // Display state of this file; no `AppState` field, because nobody outside
  // this file needs it. It is saved all the same (UX spec §7.1):
  // `setSidebarCollapsed` reports every change to the workspace.
  let sidebarCollapsed = false;

  /** Shows the icon rail exactly when the sidebar is collapsed and the
   * setting wants it (sidebar spec 2026-11-14 §2.2), and never in the compact
   * view, where the switch in the top bar opens the sidebar. The class on
   * `#app` gives the rail the first column, and `hidden` takes it out of the
   * box tree and the tab order; both are set only here. Returns whether the
   * grid area changed. */
  function applySidebarRail(): boolean {
    // Without the rail only the keyboard leads back; styles.css then takes
    // the collapse button out of the footer, so that no click or tap removes
    // the sidebar in a way the same hand cannot undo.
    elements.app.classList.toggle("sidebar-no-rail", !sidebarRail);
    const show = sidebarCollapsed && sidebarRail && !compactShell?.isCompact();
    if (elements.app.classList.contains("sidebar-rail") === show) return false;
    elements.app.classList.toggle("sidebar-rail", show);
    sidebarRailHandle.setHidden(!show);
    return true;
  }

  function setSidebarCollapsed(collapsed: boolean): void {
    sidebarCollapsed = collapsed;
    elements.app.classList.toggle("sidebar-collapsed", collapsed);
    applySidebarRail();
    // The sidebar cannot notice the collapse itself: only a class on `#app`
    // changes here, with no state signal. `display: none` hides the menu
    // DOM, but the listeners on `document` and `window` would stay behind
    // and the open state would go stale.
    //
    // `sidebarHandle` is declared only further down in `main()`. That is
    // allowed because `setSidebarCollapsed` runs only from a key press, a
    // click (the collapse button, the icon rail, quick open), after an
    // awaited connection (`focusHostNotice`) or at startup
    // (`workspaceSync.start`, after the `await`s in `bootstrap`), so long
    // after the mount. There is no `await` between the registration of the
    // chord listener and the mount, so no event can arrive in between.
    sidebarHandle.closeMenu();
    // UX spec §7.8: collapsed, the resize handle can be neither seen nor
    // reached. `display: none` on `#sidebar` already hides it; `hidden` is
    // seen by the focus trap as well (the same reasoning as for
    // `sidebarHandle` above: this runs only after the mount).
    sidebarResize.setHidden(collapsed);
    // `#app`'s columns change with the class: a new grid area, so a new
    // layout and a refit through the ONE debounced path
    // (`GridHandle.refit`).
    gridHandle?.refit();
    workspaceSync.changed();
  }

  /** Ctrl+Shift+B and the item in quick open. If the bar that held the
   * focus disappears, the focus goes to its counterpart, as after a click on
   * the two buttons: from the sidebar to the rail's expand button (without
   * the rail, into the focused tile), from the rail to the collapse button.
   * Otherwise it would stay on a hidden element, and no key press would
   * arrive any more. If it was elsewhere, it stays there. */
  function toggleSidebar(): void {
    const active = document.activeElement;
    const fromSidebar = elements.sidebar.contains(active);
    const fromRail = sidebarRailHandle.contains(active);
    setSidebarCollapsed(!sidebarCollapsed);
    if (fromSidebar && sidebarCollapsed) {
      if (!sidebarRailHandle.focusExpand()) gridHandle?.focusActiveTile();
    } else if (fromRail && !sidebarCollapsed) {
      elements.sidebar.querySelector<HTMLElement>(".sb-collapse")?.focus();
    }
  }

  function focusSidebar(): void {
    // ALWAYS and FIRST, not only through the collapse path below: with the
    // sidebar already expanded, `setSidebarCollapsed` does not run, the menu
    // would stay open, and the focus would jump to the first host row below
    // it. A following Escape would then miss `onMenuKeyDown` (which sits on
    // the menu) and run through to `onMaximizedEscapeKeydown`, which would
    // restore the maximized tile.
    //
    // `closeMenu()` is idempotent and does NOT restore the focus
    // (`closeMenu(false)` in the handle), so the code below stays the one
    // that sets the focus.
    sidebarHandle.closeMenu();
    // A hidden sidebar cannot hold the focus: show it first, then focus into
    // it (a user pressing Ctrl+Shift+E clearly wants both).
    if (sidebarCollapsed) setSidebarCollapsed(false);
    // Ctrl+Shift+E means the host list, so `.sb-list` comes FIRST. The
    // waiting lane sits above the hosts (spec 2026-10-19 §7) and is left
    // out: the jump goes to the first row OUTSIDE it, and the list's tab
    // stop does not move into the lane.
    // The lane is reached with Arrow Up and Home. `focusableElements`
    // matches every `button` whatever its `tabindex`, so the jump lands on
    // the first host row wherever the list's roving tab stop was; the
    // `focusin` sync in `sidebar.ts` then moves the tab stop there.
    // With no hosts there yet, the whole sidebar takes the focus: its first
    // tab stop is the "Add host" button (`.sb-btn`) in the header, which
    // comes BEFORE the gear there (UI v2 spec §7.2), and that is the wanted
    // target. The buttons in the footer (brand, collapse) come only after
    // the header and the list in the document.
    const list = elements.sidebar.querySelector<HTMLElement>(".sb-list");
    const target =
      (list && focusableElements(list).find((node) => node.closest(".sb-lane") === null)) ??
      focusableElements(elements.sidebar)[0];
    target?.focus();
  }

  /** `session.nextWaiting`: the next waiting session after the focused tile,
   * in the order of the waiting lane (the oldest first, spec 2026-10-19 §7),
   * if it can be opened right now. */
  function openNextWaitingSession(): void {
    const focusedKey = state.focusedSessionKey();
    const next = nextWaitingSession(state.hosts, focusedKey, statusCurrent, (key) => waitingSince.get(key), Date.now());
    if (!next) return;
    const host = state.hosts.find((candidate) => candidate.id === next.hostId);
    if (host && canOpenSession(host, next.name, socketOf(next))) openSidebarSession(next);
  }

  function toggleMaximizeFocusedTile(): void {
    // Maximize or restore the FOCUSED tile (design system 2026-07-27 §7.5);
    // without a focused tile there is nothing definite to maximize.
    if (state.focusedTile !== null) {
      state.toggleMaximize(state.focusedTile);
      // A user intent as well: after maximizing, this tile is the only
      // visible one, and its terminal should get the key presses. The chord
      // may have been pressed from the sidebar (it sits on `document`).
      gridHandle?.focusActiveTile();
    }
  }

  /** Escape outside the terminal (see `onMaximizedEscapeKeydown` in
   * keyboard.ts): restores the maximized tile; `false` when none is
   * maximized. */
  function restoreMaximizedTile(): boolean {
    if (state.maximizedTile === null) return false;
    state.toggleMaximize(state.maximizedTile);
    return true;
  }

  /** The font size keys (UX spec §6.7, keyboard.ts): one larger, one
   * smaller, or back to 13. `setTerminalPrefs` enforces the bounds 10 and
   * 20; the tiles get the size through the listener above. */
  function changeTerminalFontSize(change: FontSizeChange): void {
    const size = terminalPrefs().fontSize;
    const next = change === "reset" ? DEFAULT_TERMINAL_FONT_SIZE : change === "larger" ? size + 1 : size - 1;
    setTerminalPrefs({ fontSize: next });
  }

  /** Ctrl+Shift+P (UX spec §7.5). `initialQuery` is put in the field: this
   * is how the last item of the target host chain of Ctrl+Shift+N shows
   * quick open with "New session" (§7.9). The items are a snapshot of
   * now. */
  function showQuickOpen(initialQuery?: string): void {
    openQuickOpen({
      openDialog,
      items: quickOpenItems(state, quickOpenLabels()),
      initialQuery,
      onRun: runQuickOpenItem,
    });
  }

  /** Every item takes the existing path (UX spec §7.5): a session like a
   * click on its row in the sidebar, with the tile placement; "Connect" like
   * the sidebar's toggle, with its password or passphrase field appearing
   * there (a collapsed sidebar expands for it, `connectAndFocusNotice`);
   * "New session" the same dialog as the sidebar's button; the actions like
   * Ctrl+, and Ctrl+Shift+B. Ctrl+Enter and Ctrl+click on a session replace
   * the focused tile (spec 2026-10-19 §5.2). `openQuickOpen` has closed the
   * dialog before. */
  function runQuickOpenItem(item: QuickOpenItem, request: { replace: boolean }): void {
    switch (item.kind) {
      case "session":
        openSessionFromSidebar(item.hostId, item.name, item.socket ? { ...request, socket: item.socket } : request);
        return;
      case "connect": {
        // The list dates from the opening. If the host is connected by now
        // (say, by the startup) or connecting, the sidebar's toggle no longer
        // offers "Connect": a connection would otherwise cut a live one or end
        // a running series.
        const host = state.hosts.find((candidate) => candidate.id === item.hostId);
        if (host && host.state !== "connected" && host.state !== "connecting") void connectAndFocusNotice(item.hostId);
        return;
      }
      case "newSession":
        onNewSession(item.hostId);
        return;
      case "action":
        switch (item.id) {
          case "settings":
            onOpenSettings();
            return;
          case "toggleSidebar":
            toggleSidebar();
            return;
        }
    }
  }

  // Removed through `stopBackgroundWork` below. In the app `main()` runs only
  // once, but in tests `document` lives across many runs, and the Escape
  // listener skips an event with `defaultPrevented` (UX spec §8.2): the
  // listener of an earlier run with a tile still maximized would restore it
  // first, call `preventDefault()` and take the Escape away from the current
  // run.
  const uninstallKeyboard = installKeyboard({
    newSession: newSessionOnTargetHost,
    toggleSidebar,
    focusSidebar,
    toggleMaximize: toggleMaximizeFocusedTile,
    moveTile: (delta) => gridHandle?.moveFocusedTile(delta),
    selectTile: focusTileByNumber,
    prevSession: () => focusAdjacentTileByUser(-1),
    nextSession: () => focusAdjacentTileByUser(1),
    nextWaiting: openNextWaitingSession,
    openSettings: onOpenSettings,
    openQuickOpen: () => showQuickOpen(),
    changeFontSize: changeTerminalFontSize,
    restoreMaximized: restoreMaximizedTile,
    isDialogOpen: dialogs.isDialogOpen,
  });

  /** Spec 2026-10-19 §5.3: neutral for a notice that is not an error. */
  type BannerTone = "danger" | "neutral";

  /** The banner for messages that have no host- or tile-specific place:
   * `GridOptions.onTerminalError` (which passes no tile ID), failed session
   * creation, kills and edits, the tile limits and other notices. A global
   * notice the user can dismiss is the one place that carries all of them.
   * The same pattern as `host-key-prompt.ts`'s `persistFailureBanner`: its
   * own node, independent of `elements`, directly in `document.body`.
   *
   * UX spec §10: the sentence says what happened and what to do; the
   * backend's raw text (`details`) is only behind "Copy details", with the
   * version line before it as for "Copy diagnostics". Without raw text the
   * button is hidden. */
  function mountGlobalErrorBanner(): (message: string, details?: string, tone?: BannerTone) => void {
    const banner = document.createElement("div");
    banner.className = "global-error-banner";
    banner.setAttribute("role", "alert");
    banner.hidden = true;

    const text = document.createElement("span");
    banner.appendChild(text);

    let currentDetails: string | null = null;
    const copyButton = document.createElement("button");
    copyButton.type = "button";
    copyButton.className = "btn btn--text btn--row";
    copyButton.textContent = t("app.copyDetails");
    copyButton.hidden = true;
    copyButton.addEventListener("click", () => {
      // Best effort like "Copy diagnostics": without a clipboard nothing
      // happens.
      if (currentDetails === null || !navigator.clipboard) return;
      void navigator.clipboard.writeText(`${appVersionLine()}\n${currentDetails}`).catch(() => {});
    });
    banner.appendChild(copyButton);

    const dismissButton = document.createElement("button");
    dismissButton.type = "button";
    // A row button in the strip (UI v2 spec §11.2): secondary, 26 px high; a
    // 32 px button would not fit the narrow banner strip.
    dismissButton.className = "btn btn--secondary btn--row";
    dismissButton.textContent = t("app.dismiss");
    banner.appendChild(dismissButton);

    document.body.appendChild(banner);

    // Spec 2026-10-19 §5.3: the neutral notice (the limit) closes itself
    // after `NEUTRAL_NOTICE_MS` and on the next press in a tile; staying, it
    // would cover the headers of the first two tiles at 9 tiles. An error
    // stays until the user closes it.
    let neutral = false;
    let hideTimer: number | undefined;
    // An error covered by a neutral notice comes back as soon as the notice
    // closes (timer, press in a tile, or "Dismiss"): an error stays until the
    // user closes it (spec 2026-10-19 §5.3). A new error replaces older
    // ones.
    let coveredError: { message: string; details: string | null } | null = null;

    const show = (message: string, details: string | null, tone: BannerTone) => {
      text.textContent = message;
      currentDetails = details;
      copyButton.hidden = currentDetails === null;
      neutral = tone === "neutral";
      banner.classList.toggle("global-error-banner--neutral", neutral);
      window.clearTimeout(hideTimer);
      hideTimer = neutral ? window.setTimeout(hide, NEUTRAL_NOTICE_MS) : undefined;
      banner.hidden = false;
    };
    const hide = () => {
      window.clearTimeout(hideTimer);
      hideTimer = undefined;
      if (neutral && coveredError !== null) {
        const covered = coveredError;
        coveredError = null;
        show(covered.message, covered.details, "danger");
        return;
      }
      banner.hidden = true;
    };
    dismissButton.addEventListener("click", hide);
    elements.grid.addEventListener(
      "pointerdown",
      (event) => {
        if (neutral && !banner.hidden && event.target instanceof Element && event.target.closest(".tile")) hide();
      },
      true,
    );

    return (message: string, details?: string, tone: BannerTone = "danger") => {
      if (tone === "neutral") {
        // A notice over a notice keeps the error already covered.
        if (!banner.hidden && !neutral) coveredError = { message: text.textContent ?? "", details: currentDetails };
      } else {
        coveredError = null;
      }
      show(message, details ?? null, tone);
    };
  }

  const showGlobalError = mountGlobalErrorBanner();

  // Global, independent of the view shown right now: any `connect_host` call
  // can raise a TOFU prompt at any time, and the prompt blocks the SSH
  // handshake on the Rust side (see `commands::TofuPolicy`).
  const hostKeyPromptHandle = mountHostKeyPrompt(elements.hostKeyPromptRoot, {
    // Makes the dialog layer and `#app` inert while a prompt is open; the
    // full reasoning is at `hostKeyPromptOpen` and `setHostKeyPromptOpen` in
    // `views/dialog.ts`.
    onOpenChange: (open) => dialogs.setHostKeyPromptOpen(open),
    // Read by `connectHost` (see `expiredHostKeyPrompts`).
    onExpired: ({ host, port }) => expiredHostKeyPrompts.add(`${host}:${port}`),
  });

  const transportEventsReady = listen<{ host_id: string }>("terminal://transport-lost", ({ payload }) => {
    const pending = pendingRuntimeEvents.get(payload.host_id);
    if (pending) { pending.lost = true; return; }
    const host = state.hosts.find((candidate) => candidate.runtimeId === payload.host_id && candidate.state === "connected");
    if (host) markTerminalTransportLost(host);
  });
  const controlEventsReady = listen<ControlStateEventDto>("control://state", ({ payload }) => {
    const pending = pendingRuntimeEvents.get(payload.host_id);
    if (pending) {
      if (!pending.control || payload.control_generation >= pending.control.control_generation) pending.control = payload;
      return;
    }
    const host = state.hosts.find((candidate) => candidate.runtimeId === payload.host_id && candidate.state === "connected");
    if (!host) return;
    const previous = state.controlForHost(host.id);
    if (payload.control_generation < previous.generation) return;
    const attempt = controlRepairs.get(host.id);
    if (attempt && isCurrentConnection(attempt.connection) &&
      (payload.state === "ready" || payload.state === "degraded" || payload.state === "authentication_required") &&
      (attempt.generation !== undefined ? payload.control_generation === attempt.generation
        : payload.control_generation > attempt.startedGeneration)) {
      // The backend can publish a completed attempt before its IPC reply. Free
      // only that owner now so a visible Retry accepts fresh credentials.
      controlRepairs.delete(host.id);
    }
    applyControlEvent(host, payload);
    // UX spec §5.2: reload only for a new control generation (after a
    // repair), not on every change to ready; that would load exactly the VM
    // that was too slow just now.
    if (payload.state === "ready" && payload.control_generation !== listedGeneration(host)) {
      void refreshSessions(host.id);
    }
  });
  const connectionListenersReady = Promise.all([hostKeyPromptHandle.ready, transportEventsReady, controlEventsReady]).then(() => {});
  void connectionListenersReady.catch(() => {});

  const sidebarHandle = mountSidebar(elements.sidebar, state, {
    onConnectHost: (hostId, secret) => void onConnectHost(hostId, secret),
    onDisconnectHost: onUserDisconnectHost,
    onEditHost,
    onRemoveHost,
    // Desktop only: on Android removing the host forgets its key.
    ...(isAndroid() ? {} : { onForgetHostKey: (hostId: string) => onForgetHostKey(hostId) }),
    onReloadSessions,
    onRepairControl: (hostId, auth) => void onRepairControl(hostId, auth),
    onCancelControlRepair,
    onNewSession,
    onOpenSession: openSessionFromSidebar,
    onCloseSession: closeSessionTile,
    onKillSession: killSession,
    onAddHost,
    onOpenSettings,
    // The button disappears with the sidebar. The focus goes to its
    // counterpart in the icon rail; without the rail into the focused tile,
    // as after the shortcut from a terminal.
    onCollapse: () => {
      setSidebarCollapsed(true);
      if (!sidebarRailHandle.focusExpand()) gridHandle?.focusActiveTile();
    },
    waitingSince: (key) => waitingSince.get(key),
  });

  // Sidebar spec 2026-11-14 §2.2: the icon rail of the collapsed sidebar, a
  // child of `#app` of its own after `#sidebar`. It starts hidden;
  // `applySidebarRail` shows it.
  const sidebarRailHandle = mountSidebarRail(elements.sidebar, state, {
    // Back to the button that collapses again: whoever toggles with the
    // keyboard stays in the same place.
    onExpand: () => {
      setSidebarCollapsed(false);
      elements.sidebar.querySelector<HTMLElement>(".sb-collapse")?.focus();
    },
    onShowHost: (hostId) => {
      setSidebarCollapsed(false);
      Array.from(elements.sidebar.querySelectorAll<HTMLElement>(".row-host"))
        .find((row) => row.dataset.hostId === hostId)
        ?.focus();
    },
    onNextWaiting: openNextWaitingSession,
    onOpenSettings,
  });

  // UX spec §7.8: the resize handle at the sidebar's right edge, after
  // `.sidebar` in `#sidebar`; only after `mountSidebar`, which empties
  // `#sidebar` when it mounts. It sets the token `--ab-sidebar-w` on `#app`;
  // while dragging, the tiles follow the new area (`GridHandle.relayout`),
  // the terminals adapt once per finished change, and the width goes into
  // `[ui]` debounced. Nothing writes back a width for a window narrower than
  // sidebar plus grid: the `minWidth` of 1100 leaves the grid enough room
  // even with a 480 px sidebar.
  const sidebarResize = mountSidebarResize(elements.sidebar, {
    target: elements.app,
    onInput: () => gridHandle?.relayout(),
    onCommit: (width) => {
      sidebarWidthChosen = true;
      gridHandle?.refit();
      uiSettingsSync.schedule("sidebar_width", width);
    },
  });

  // Android spec 2026-10-27 §5.1 and §5.2, on Android only: the compact view
  // for narrow screens and the touch key bar below the grid. The desktop
  // gets neither, and its DOM stays as it is.
  if (isAndroid()) {
    compactShell = mountCompactShell({
      app: elements.app,
      state,
      waitingCount: () => waitingSessions(state.hosts, statusCurrent).length,
      focusedLabel: focusedSessionLabel,
      onCompactChange: () => {
        applySidebarRail();
        gridHandle?.refit();
      },
    });
    touchKeys = mountTouchKeysBar(elements.app, state, (key) => gridHandle?.sendTouchKey(key));
  }

  // --- Errors nobody caught ---------------------------------------------
  //
  // A rejected promise without `catch`, or a throw in a callback, would
  // otherwise show only in a console nobody has open, and the interface
  // would stall without saying why. The global banner shows both, with the
  // raw text behind "Copy details".
  /** The raw texts of errors already shown: each appears once per run.
   * Otherwise an error that comes back with every poll would bring the
   * banner back after every "Dismiss". */
  const reportedUnexpectedErrors = new Set<string>();
  /** At most this many different errors per run. If each carries another
   * raw text (a counter, a time), the set above does not help, and the
   * banner would come back without end. */
  const UNEXPECTED_ERROR_LIMIT = 20;

  function unexpectedErrorDetails(error: unknown): string {
    if (error instanceof Error) {
      // Chromium starts `stack` with the name and message; WebKit leaves
      // them out.
      const head = String(error);
      const stack = error.stack ?? "";
      return stack === "" || stack.startsWith(head) ? stack || head : `${head}\n${stack}`;
    }
    // The backend's errors are objects like `{ code, message }`.
    if (typeof error === "object" && error !== null) return JSON.stringify(error) ?? String(error);
    return String(error);
  }

  /** Shows an unexpected error in the banner. Never throws itself: a throw
   * here would arrive at the same listeners as a new error. */
  function reportUnexpectedError(error: unknown): void {
    try {
      let details = "";
      try {
        details = unexpectedErrorDetails(error);
      } catch {
        // A value that cannot be described: the banner without raw text.
      }
      if (reportedUnexpectedErrors.has(details) || reportedUnexpectedErrors.size >= UNEXPECTED_ERROR_LIMIT) return;
      reportedUnexpectedErrors.add(details);
      showGlobalError(t("app.unexpectedError"), details === "" ? undefined : details);
    } catch {
      // See above: nothing to do that could not throw again.
    }
  }

  function onUnhandledRejection(event: PromiseRejectionEvent): void {
    reportUnexpectedError(event.reason);
  }

  function onWindowError(event: ErrorEvent): void {
    try {
      const message = typeof event.message === "string" ? event.message : "";
      // This is how Chromium reports that a ResizeObserver did not finish
      // in one pass; it catches up in the next. Not an error.
      if (message.startsWith("ResizeObserver loop")) return;
      // Without an error object: "Script error." from a foreign origin,
      // about which the browser reveals nothing; there would be nothing to
      // show.
      if (event.error == null && (message === "" || message.startsWith("Script error"))) return;
      reportUnexpectedError(event.error ?? message);
    } catch {
      // Like `reportUnexpectedError`: the listener never throws.
    }
  }

  window.addEventListener("focus", onWindowFocus);
  window.addEventListener("online", onOnline);
  window.addEventListener("unhandledrejection", onUnhandledRejection);
  window.addEventListener("error", onWindowError);
  stopBackgroundWork = () => {
    backgroundStopped = true;
    compactShell?.dispose();
    touchKeys?.dispose();
    sidebarRailHandle.dispose();
    uninstallKeyboard();
    offTerminalPrefs();
    // A pending write belongs to this run; in the app `main()` runs only
    // once, and in tests it would otherwise write into the next run.
    uiSettingsSync.dispose();
    workspaceSync.dispose();
    window.removeEventListener("focus", onWindowFocus);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("unhandledrejection", onUnhandledRejection);
    window.removeEventListener("error", onWindowError);
    for (const hostId of [...pollTimers.keys()]) stopStatusPoll(hostId);
    for (const hostId of [...selfRepairs.keys()]) cancelSelfRepair(hostId);
    hostReconnects.dispose();
    // This run's grid holds the timers of the quiet reattach (UX spec
    // §5.5); an attempt firing later would otherwise mount into the next
    // run.
    gridHandle?.dispose();
  };

  void bootstrap().catch(reportBootstrapFailure);

  /** A startup that fails after its first `await` (say, because
   * `list_hosts` returns something unexpected) would otherwise end as a
   * rejected promise nobody reads: `startApp` catches only what `main()`
   * throws synchronously. While neither the grid nor the first run is shown
   * on the right, the hosts are not loaded, and the empty sidebar would fake a
   * fresh state (see `showHostsLoadError`): that is a startup error like any
   * earlier one. After that the interface runs, and the banner is
   * enough. */
  function reportBootstrapFailure(error: unknown): void {
    // A run that was torn down (only in tests) does not touch the document of
    // the next one; its error stays unhandled and so visible in the test
    // run.
    if (backgroundStopped) throw error;
    if (gridHandle === null && firstRunInGridHandle === null) reportFatalStartupError(error);
    else reportUnexpectedError(error);
  }

  /** Decides at startup between the first run (no hosts) and the grid (at
   * least one); the sidebar is already mounted in BOTH cases (UI v2 spec
   * §9.1). Then it restores the workspace (UX spec §7.2). */
  async function bootstrap(): Promise<void> {
    const storedSettings = loadStoredSettings();
    try {
      await connectionListenersReady;
    } catch {
      showGlobalError(t("hostKeyPrompt.listenerError"));
      return;
    }

    let entries: HostEntry[];
    try {
      entries = await invoke<HostEntry[]>("list_hosts");
    } catch (error) {
      showHostsLoadError(String(error));
      return;
    }

    for (const entry of entries) state.upsertHost(hostFromEntry(entry));

    if (entries.length === 0) {
      showFirstRunInGrid();
    } else {
      ensureGridMounted();
    }

    // Only once hosts AND stored settings are there: the sidebar's collapsed
    // state and the expanded hosts at once, then the hosts from `connected`
    // that sign in with a key or ssh-agent, at most three at a time; the
    // saved tiles take their places as each host's list arrives. Without an
    // answer the app starts empty and never writes the workspace in this run.
    const stored = await storedSettings;
    if (!stored) return;
    void connectInOrder(workspaceSync.start(stored.workspace, stored.restore), connectRestoredHost);
  }
}

/** Replaces the whole page with the startup error, so that it is visible
 * in the window (see `startApp`). */
function reportFatalStartupError(error: unknown): void {
  // Deliberately without `en.json` and without `--ab-*` tokens: this path
  // runs precisely BECAUSE something failed at startup, and a missing
  // translation key or a stylesheet that did not load must not swallow the
  // error display in turn.
  const box = document.createElement("pre");
  box.setAttribute("role", "alert");
  box.style.cssText =
    "margin:0;padding:16px;font:13px/1.5 Consolas,monospace;" +
    "color:#FF7B72;background:#0B0D10;white-space:pre-wrap;min-height:100vh";
  box.textContent = `aidevbridge could not start.\n\n${String(error)}\n\n${
    error instanceof Error && error.stack ? error.stack : ""
  }`;
  document.body.replaceChildren(box);
}

/** Starts `main()` and makes a failure VISIBLE.
 *
 * No test checks either part, this function or the `readyState` check
 * below it: `main.test.ts` calls `main()` directly.
 *
 * 1. `addEventListener("DOMContentLoaded", main)` alone is not enough. If
 *    the module runs only AFTER the event fired (which happens with Vite
 *    when it re-bundles dependencies and reloads the page), `main` is never
 *    called. `index.html` holds only empty containers, so all that would
 *    remain is a black window: no error, no content, CSS applied.
 *    `document.readyState` covers both orders.
 *
 * 2. Without a safety net, EVERY startup error ends the same way, black and
 *    silent, with the cause in a console nobody has open. The message
 *    belongs in the window.
 */
function startApp(): void {
  try {
    main();
  } catch (error) {
    reportFatalStartupError(error);
  }
}

if (document.readyState === "loading") {
  window.addEventListener("DOMContentLoaded", startApp);
} else {
  startApp();
}
