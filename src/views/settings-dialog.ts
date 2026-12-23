// The settings dialog (settings framework spec 2026-09-14 §2 to §4): the
// sections as vertical tabs on the left (WAI-ARIA APG, automatic activation:
// every section appears at once, with nothing to load), the chosen section on
// the right. A new section is an entry in SETTINGS_SECTIONS plus a file.
// main.ts mounts it through `openDialog({ ..., large: true }, ...)`
// (`dialog.ts`); the dialog shell handles Escape and the return of the focus.
//
// Five sections in the order of UX spec §9.1: General, Appearance, Terminal,
// Shortcuts, About. The dialog opens on the first unless the caller names one
// (`initialSection`).
import en from "../i18n/en.json";
import type { TranslationKey } from "../i18n/t";
import { DEFAULT_KEYMAP, type KeymapAction } from "../keymap";
import type { ThemeId } from "../theme";
import { mountAboutSection } from "./settings-about";
import { mountAppearanceSection } from "./settings-appearance";
import { mountGeneralSection } from "./settings-general";
import { mountShortcutsSection } from "./settings-shortcuts";
import { mountTerminalSection } from "./settings-terminal";

/** The values come as getters, read each time a section mounts: switching
 * sections disposes of the old one and mounts the new one. With values taken
 * when the dialog opened, a section would show a stale state after switching
 * back (a toggled switch, a chosen colour), and a late answer of
 * `ui_settings` would never arrive. The sections themselves get only the
 * state at the time they mount. */
export interface SettingsDialogOptions {
  /** The applied theme (Appearance). */
  currentTheme: () => ThemeId;
  /** The raw value from settings.toml when it was no known theme; otherwise
   * null. */
  unknownStoredTheme: () => string | null;
  /** At once on every choice of a colour. */
  onThemeChange: (theme: ThemeId) => void;
  /** After 150 ms without a change, at the latest when Appearance is left. */
  onPersist: (theme: ThemeId) => void;
  /** "Restore hosts and terminals" (General). */
  restoreWorkspace: () => boolean;
  onRestoreWorkspaceChange: (value: boolean) => void;
  /** "Notify when a session starts waiting" (General). Only on Windows: left
   * out, the section does not offer it. */
  notifyWaiting?: () => boolean;
  onNotifyWaitingChange?: (value: boolean) => void;
  /** "Icon rail when collapsed" (Appearance, sidebar spec 2026-11-14 §2.3). */
  sidebarRail: () => boolean;
  onSidebarRailChange: (value: boolean) => void;
  /** The path of settings.toml for About; `null` while it is unknown. */
  settingsPath: () => string | null;
  /** The key bindings for the Shortcuts overview and for the shortcut in the
   * hint of the icon rail switch (Appearance). `main.ts` passes none, so the
   * default bindings apply; tests pass their own. */
  keymap?: Readonly<Record<KeymapAction, string>>;
  /** The section the dialog opens on; the first when not given. This is how
   * the brand mark (in the sidebar footer and in the icon rail) opens About. */
  initialSection?: SettingsSectionId;
}

export interface SettingsDialogHandle {
  dispose(): void;
}

export type SettingsSectionId = "general" | "appearance" | "terminal" | "shortcuts" | "about";

interface SettingsSection {
  id: SettingsSectionId;
  labelKey: TranslationKey;
  mount(container: HTMLElement, opts: SettingsDialogOptions): { dispose(): void };
}

const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  {
    id: "general",
    labelKey: "settings.general",
    mount: (c, o) =>
      mountGeneralSection(c, {
        restoreWorkspace: o.restoreWorkspace(),
        onRestoreWorkspaceChange: o.onRestoreWorkspaceChange,
        notifyWaiting: o.notifyWaiting?.(),
        onNotifyWaitingChange: o.onNotifyWaitingChange,
      }),
  },
  {
    id: "appearance",
    labelKey: "settings.appearance",
    mount: (c, o) =>
      mountAppearanceSection(c, {
        current: o.currentTheme(),
        unknownStoredTheme: o.unknownStoredTheme(),
        onThemeChange: o.onThemeChange,
        onPersist: o.onPersist,
        sidebarRail: o.sidebarRail(),
        onSidebarRailChange: o.onSidebarRailChange,
        keymap: o.keymap ?? DEFAULT_KEYMAP,
      }),
  },
  // The Terminal section reads and writes `terminal-prefs` itself.
  // `state/ui-settings.ts` has every change written to settings.toml and a new
  // font size applied to the tiles.
  { id: "terminal", labelKey: "settings.terminal", mount: (c) => mountTerminalSection(c) },
  { id: "shortcuts", labelKey: "settings.shortcuts", mount: (c, o) => mountShortcutsSection(c, o.keymap ?? DEFAULT_KEYMAP) },
  { id: "about", labelKey: "settings.about", mount: (c, o) => mountAboutSection(c, { settingsPath: o.settingsPath() }) },
];

export function mountSettingsDialog(
  container: HTMLElement,
  opts: SettingsDialogOptions,
): SettingsDialogHandle {
  const root = document.createElement("div");
  root.className = "settings-view";

  const nav = document.createElement("div");
  nav.className = "settings-nav";
  nav.setAttribute("role", "tablist");
  nav.setAttribute("aria-orientation", "vertical");
  nav.setAttribute("aria-label", en["settings.sections"]);

  const panel = document.createElement("div");
  panel.className = "settings-panel";
  panel.id = "settings-panel";
  panel.setAttribute("role", "tabpanel");
  // Scrollable by keyboard even when a section has no controls (Shortcuts).
  panel.tabIndex = 0;

  let current = -1;
  let handle: { dispose(): void } | null = null;

  const tabs = SETTINGS_SECTIONS.map((section, index) => {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = "settings-tab";
    tab.id = `settings-tab-${section.id}`;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", panel.id);
    tab.textContent = en[section.labelKey];
    tab.addEventListener("click", () => select(index));
    nav.appendChild(tab);
    return tab;
  });

  /** Disposes of the open section (Appearance writes a pending theme at
   * once), mounts the new one and moves the panel's label to its tab. */
  function select(index: number): void {
    if (index === current) return;
    handle?.dispose();
    handle = null;
    current = index;
    tabs.forEach((tab, i) => {
      const isSelected = i === index;
      tab.setAttribute("aria-selected", String(isSelected));
      tab.tabIndex = isSelected ? 0 : -1;
    });
    panel.setAttribute("aria-labelledby", tabs[index].id);
    panel.scrollTop = 0;
    handle = SETTINGS_SECTIONS[index].mount(panel, opts);
  }

  nav.addEventListener("keydown", (event) => {
    const last = tabs.length - 1;
    let next: number;
    switch (event.key) {
      case "ArrowDown":
        next = current === last ? 0 : current + 1;
        break;
      case "ArrowUp":
        next = current === 0 ? last : current - 1;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = last;
        break;
      default:
        return;
    }
    event.preventDefault();
    select(next);
    tabs[next].focus();
  });

  // An unknown section falls back to the first.
  select(Math.max(0, SETTINGS_SECTIONS.findIndex((section) => section.id === opts.initialSection)));
  root.append(nav, panel);
  container.appendChild(root);

  return {
    dispose() {
      handle?.dispose();
      handle = null;
      root.remove();
    },
  };
}
