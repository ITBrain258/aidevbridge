// The `[ui]` settings of settings.toml in this window (UX spec §9.2): reads
// them at startup, holds the values the settings dialog shows, and sends
// every write in order.

import { invoke } from "@tauri-apps/api/core";
import { onTerminalPrefsChanged, setTerminalPrefs, terminalPrefs } from "../terminal-prefs";
import { applyTheme, currentTheme, isThemeId, normalizeTheme, type ThemeId } from "../theme";
import type { UiSettingsDto } from "../views/types";
import { createUiSettingsSync } from "./ui-settings-sync";

/** What the values act on in the interface. */
export interface UiSettingsDeps {
  /** A new font size for the open tiles. */
  applyFontSize: (size: number) => void;
  /** `sidebarRail()` has changed. */
  applySidebarRail: () => void;
  /** The stored sidebar width, unless the user has chosen one. */
  applySidebarWidth: (width: number) => void;
}

export interface UiSettings {
  /** Sends a patch once the previous one has been answered. */
  write(patch: Record<string, unknown>): Promise<UiSettingsDto>;
  /** Reads and applies the stored settings, once at startup. */
  load(): Promise<{ restore: boolean; workspace: unknown } | null>;
  /** For the settings dialog (`SettingsDialogOptions`). */
  unknownStoredTheme(): string | null;
  persistTheme(theme: ThemeId): void;
  restoreWorkspace(): boolean;
  onRestoreWorkspaceChange(value: boolean): void;
  sidebarRail(): boolean;
  onSidebarRailChange(value: boolean): void;
  notifyWaiting(): boolean;
  onNotifyWaitingChange(value: boolean): void;
  settingsPath(): string | null;
  /** The user has chosen a sidebar width. */
  onSidebarWidthChange(width: number): void;
  /** Drops a pending write and removes the listener. */
  dispose(): void;
}

export function createUiSettings(deps: UiSettingsDeps): UiSettings {
  const { applyFontSize, applySidebarRail, applySidebarWidth } = deps;
  /** The raw value from settings.toml when it was no known theme (the
   * settings dialog shows a hint, colour choice spec 2026-09-14 §6). */
  let unknownStoredTheme: string | null = null;
  /** "Restore hosts and terminals" (`ui.restore_workspace`, UX spec §7.2,
   * §9.1); the default until `ui_settings` answers. */
  let restoreWorkspace = true;
  /** "Icon rail when collapsed" (`ui.sidebar_rail`, sidebar spec 2026-11-14
   * §2.3): the collapsed sidebar leaves a narrow icon rail. Off hides the
   * sidebar completely. The default until `ui_settings` answers. */
  let sidebarRail = true;
  /** "Notify when a session starts waiting" (`ui.notify_waiting`,
   * notification spec 2026-12-23). Off until `ui_settings` answers. */
  let notifyWaiting = false;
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
  // (`persistTheme`), and `workspaceSync` in `main.ts` writes the workspace.
  const uiSettingsSync = createUiSettingsSync((patch) => writeUiSettings(patch));

  // UX spec §6.7: a new font size reaches every open tile, whoever changed it
  // (Ctrl+mouse wheel in `terminal.ts`, the keys, the settings). A tile
  // mounted later reads it itself when it is built. Every change of the
  // terminal settings goes to the writer. Unlike the theme listener in
  // `main.ts`, this one is removed (`dispose`): `main()` runs several times
  // in tests, and an old run would otherwise reach its grid and write as well.
  let lastPrefs = terminalPrefs();
  const offTerminalPrefs = onTerminalPrefsChanged((prefs) => {
    const previous = lastPrefs;
    lastPrefs = prefs;
    if (prefs.fontSize !== previous.fontSize) applyFontSize(prefs.fontSize);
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
    if (stored.fields.notify_waiting !== undefined) notifyWaiting = stored.fields.notify_waiting;
    if (stored.fields.sidebar_rail !== undefined && stored.fields.sidebar_rail !== sidebarRail) {
      sidebarRail = stored.fields.sidebar_rail;
      applySidebarRail();
    }
    setTerminalPrefs(stored.prefs);
    // UX spec §7.8: the stored width applies as soon as the answer is there,
    // without the resize handle's `onCommit` (so without a write), and only
    // while the user has not chosen one in this run. If it comes before the
    // grid, the terminals measure right when they mount; if the grid is there
    // already, it adapts once.
    const width = stored.fields.sidebar_width;
    if (width !== undefined && !sidebarWidthChosen) applySidebarWidth(width);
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
    applySidebarRail();
  }

  function onNotifyWaitingChange(value: boolean): void {
    notifyWaiting = value;
    uiSettingsSync.schedule("notify_waiting", value);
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

  function onSidebarWidthChange(width: number): void {
    sidebarWidthChosen = true;
    uiSettingsSync.schedule("sidebar_width", width);
  }

  return {
    write: writeUiSettings,
    load: loadStoredSettings,
    unknownStoredTheme: () => unknownStoredTheme,
    persistTheme,
    restoreWorkspace: () => restoreWorkspace,
    onRestoreWorkspaceChange,
    sidebarRail: () => sidebarRail,
    onSidebarRailChange,
    notifyWaiting: () => notifyWaiting,
    onNotifyWaitingChange,
    settingsPath: () => settingsPath,
    onSidebarWidthChange,
    dispose() {
      offTerminalPrefs();
      uiSettingsSync.dispose();
    },
  };
}
