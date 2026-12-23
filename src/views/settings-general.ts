// Settings, section "General" (UX spec §9.1): a "Startup" card with the switch
// "Restore hosts and terminals" (`ui.restore_workspace`, on by default). UX
// spec §7.2 says what the switch does at start. On Windows also a
// "Notifications" card with "Notify when a session starts waiting"
// (`ui.notify_waiting`, off by default, notification spec 2026-12-23). This
// section only shows and reports the values; `state/ui-settings.ts` writes
// them debounced (UX spec §9.2).
import { t } from "../i18n/t";
import { settingsCard, switchRow } from "./settings-rows";

export interface GeneralOptions {
  /** "Restore hosts and terminals" as stored in settings.toml. */
  restoreWorkspace: boolean;
  /** On every toggle, with the new value. */
  onRestoreWorkspaceChange: (value: boolean) => void;
  /** "Notify when a session starts waiting" as stored in settings.toml;
   * without a value there is no such card. */
  notifyWaiting?: boolean;
  /** On every toggle, with the new value. */
  onNotifyWaitingChange?: (value: boolean) => void;
}

export function mountGeneralSection(container: HTMLElement, opts: GeneralOptions): { dispose(): void } {
  const root = document.createElement("div");
  root.className = "settings-general";

  const startup = settingsCard(t("settings.general.startup"));
  const restore = switchRow(
    t("settings.general.restore"),
    t("settings.general.restoreHint"),
    opts.restoreWorkspace,
    opts.onRestoreWorkspaceChange,
  );
  startup.rows.appendChild(restore.row);
  root.appendChild(startup.card);

  if (opts.notifyWaiting !== undefined) {
    const notifications = settingsCard(t("settings.general.notifications"));
    const notify = switchRow(
      t("settings.general.notifyWaiting"),
      t("settings.general.notifyWaitingHint"),
      opts.notifyWaiting,
      (value) => opts.onNotifyWaitingChange?.(value),
    );
    notifications.rows.appendChild(notify.row);
    root.appendChild(notifications.card);
  }

  container.appendChild(root);
  return {
    dispose() {
      root.remove();
    },
  };
}
