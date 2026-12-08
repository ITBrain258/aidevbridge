// Settings, section "General" (UX spec §9.1): a "Startup" card with the switch
// "Restore hosts and terminals" (`ui.restore_workspace`, on by default). UX
// spec §7.2 says what the switch does at start; this section only shows and
// reports it. main.ts writes it debounced (`state/ui-settings-sync.ts`, UX
// spec §9.2).
import { t } from "../i18n/t";
import { settingsCard, switchRow } from "./settings-rows";

export interface GeneralOptions {
  /** "Restore hosts and terminals" as stored in settings.toml. */
  restoreWorkspace: boolean;
  /** On every toggle, with the new value. */
  onRestoreWorkspaceChange: (value: boolean) => void;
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

  container.appendChild(root);
  return {
    dispose() {
      root.remove();
    },
  };
}
