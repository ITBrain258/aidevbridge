// Settings, section "About" (settings framework spec 2026-09-14 §7): product
// name, version, commit, license and the path of settings.toml (UX spec §9.1)
// in one card. "Copy version info" puts the same line on the clipboard that
// "Copy diagnostics" starts with (`appVersionLine`). No list of third-party
// licenses: it would only be complete if generated (settings framework spec
// §12).
import { t } from "../i18n/t";
import type { TranslationKey } from "../i18n/t";
import { icon } from "../icons";
import { appCommit, appVersion, appVersionLine } from "../version";

const COPIED_MS = 2000;

function row(labelKey: TranslationKey, value: string, modifiers: readonly string[] = []): HTMLDivElement {
  const item = document.createElement("div");
  item.className = "settings-row";
  const label = document.createElement("dt");
  label.textContent = t(labelKey);
  const text = document.createElement("dd");
  text.className = ["settings-value", ...modifiers].join(" ");
  text.textContent = value;
  item.append(label, text);
  return item;
}

export interface AboutOptions {
  /** The path of settings.toml from the first answer of `ui_settings`;
   * `null` while it is unknown. Then the row is left out instead of standing
   * there empty. */
  settingsPath: string | null;
}

export function mountAboutSection(container: HTMLElement, opts: AboutOptions): { dispose(): void } {
  const card = document.createElement("div");
  card.className = "settings-card";

  const title = document.createElement("h3");
  title.className = "settings-card-title settings-card-title--rows";
  title.textContent = t("app.title");

  const rows = document.createElement("dl");
  rows.className = "settings-rows";
  rows.append(
    row("settings.about.version", appVersion()),
    row("settings.about.commit", appCommit(), ["settings-value--mono"]),
    row("settings.about.license", t("settings.about.licenseValue")),
  );
  // UX spec §9.1: selectable and in monospace. Whoever looks for the file or
  // backs it up copies the path from here.
  if (opts.settingsPath !== null) {
    rows.append(row("settings.about.settingsFile", opts.settingsPath, ["settings-value--mono", "settings-value--path"]));
  }

  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "btn btn--secondary settings-copy";
  const copyIcon = document.createElement("span");
  copyIcon.className = "icon-box";
  copyIcon.appendChild(icon("copy"));
  const copyLabel = document.createElement("span");
  copyLabel.textContent = t("settings.about.copy");
  copy.append(copyIcon, copyLabel);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  copy.addEventListener("click", () => {
    // A failure stays silent, as with "Copy diagnostics" (sidebar.ts).
    void navigator.clipboard.writeText(appVersionLine()).then(
      () => {
        if (disposed) return;
        copyLabel.textContent = t("settings.about.copied");
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = undefined;
          copyLabel.textContent = t("settings.about.copy");
        }, COPIED_MS);
      },
      () => {},
    );
  });

  card.append(title, rows, copy);
  container.appendChild(card);

  return {
    dispose() {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      card.remove();
    },
  };
}
