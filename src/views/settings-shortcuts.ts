// Settings, section "Shortcuts" (settings framework spec 2026-09-14 §6, UX
// spec §9.1): an overview of the app shortcuts, nothing to edit. The catalogue
// (cards, rows, texts) and the keys are kept apart: the keys of the actions
// come from the key bindings passed in, never straight from `DEFAULT_KEYMAP`
// (the same pattern as `matchAction(event, bindings)`), so that the tests can
// pass their own.
import { t } from "../i18n/t";
import type { TranslationKey } from "../i18n/t";
import type { KeymapAction } from "../keymap";

/** A key of a fixed binding: its name (`"Ctrl"`, `"Insert"`, `"Esc"`) or a
 * word from en.json for a mouse gesture (`Wheel`, `Drag`). */
export type CatalogKey = string | { textKey: TranslationKey };

/** One of several bindings in a row: from the key bindings (`action`) or
 * fixed (`keys`), with a note such as "with selection" (`noteKey`). */
export type KeyAlternative = { action: KeymapAction } | { keys: readonly CatalogKey[]; noteKey?: TranslationKey };

/** `action`: one action. `range`: several actions in one row, shown as the
 * modifiers of the first plus a "first–last" key; the range must be
 * contiguous. `fixed`: keys that do not come from the key bindings (Esc,
 * Shift+drag). `alternatives`: several bindings in one row, one chip group
 * each (UX spec §9.1: copy, paste, text size). They are separated by "or"
 * when they are alternatives for the same effect; `separatorKey` chooses
 * another separator, such as "/" for the text size (larger, smaller, reset,
 * wheel). */
export type ShortcutRow =
  | { kind: "action"; action: KeymapAction; labelKey: TranslationKey }
  | { kind: "range"; actions: readonly KeymapAction[]; labelKey: TranslationKey }
  | { kind: "fixed"; keys: readonly CatalogKey[]; labelKey: TranslationKey }
  | {
      kind: "alternatives";
      alternatives: readonly KeyAlternative[];
      labelKey: TranslationKey;
      separatorKey?: TranslationKey;
    };

export interface ShortcutGroup {
  titleKey: TranslationKey;
  noteKey?: TranslationKey;
  rows: readonly ShortcutRow[];
}

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    // Shortcuts that work everywhere (UX spec §8.3), quick open among them
    // (UX spec §7.5).
    titleKey: "settings.shortcuts.group.general",
    rows: [
      { kind: "action", action: "settings.open", labelKey: "settings.shortcut.settings.open" },
      { kind: "action", action: "quickOpen", labelKey: "settings.shortcut.quickOpen" },
    ],
  },
  {
    titleKey: "settings.shortcuts.group.sessions",
    rows: [
      { kind: "action", action: "session.new", labelKey: "settings.shortcut.session.new" },
      { kind: "action", action: "session.nextWaiting", labelKey: "settings.shortcut.session.nextWaiting" },
    ],
  },
  {
    titleKey: "settings.shortcuts.group.terminals",
    rows: [
      {
        kind: "range",
        actions: [
          "session.select.1",
          "session.select.2",
          "session.select.3",
          "session.select.4",
          "session.select.5",
          "session.select.6",
          "session.select.7",
          "session.select.8",
          "session.select.9",
        ],
        labelKey: "settings.shortcut.session.select",
      },
      { kind: "action", action: "session.prev", labelKey: "settings.shortcut.session.prev" },
      { kind: "action", action: "session.next", labelKey: "settings.shortcut.session.next" },
      { kind: "action", action: "tile.moveEarlier", labelKey: "settings.shortcut.tile.moveEarlier" },
      { kind: "action", action: "tile.moveLater", labelKey: "settings.shortcut.tile.moveLater" },
      { kind: "action", action: "tile.maximize", labelKey: "settings.shortcut.tile.maximize" },
      { kind: "fixed", keys: ["Esc"], labelKey: "settings.shortcut.tile.restoreEsc" },
      // UX spec §6.7: fixed keys outside the key bindings. They work
      // everywhere except in input fields outside the terminal and while a
      // dialog is open (keyboard.ts); the wheel works over a terminal. The
      // minus is the minus sign as in the spec; the key itself shows `-`.
      // Separated by "/" as in UX spec §9.1: larger, smaller and reset are
      // not alternatives.
      {
        kind: "alternatives",
        alternatives: [
          { keys: ["Ctrl", "="] },
          { keys: ["Ctrl", "−"] },
          { keys: ["Ctrl", "0"] },
          { keys: ["Ctrl", { textKey: "settings.shortcuts.key.wheel" }] },
        ],
        labelKey: "settings.shortcut.textSize",
        separatorKey: "settings.shortcuts.slash",
      },
    ],
  },
  {
    titleKey: "settings.shortcuts.group.sidebar",
    rows: [
      { kind: "action", action: "sidebar.toggle", labelKey: "settings.shortcut.sidebar.toggle" },
      { kind: "action", action: "sidebar.focus", labelKey: "settings.shortcut.sidebar.focus" },
    ],
  },
  {
    titleKey: "settings.shortcuts.group.terminal",
    noteKey: "settings.shortcuts.group.terminal.note",
    rows: [
      // UX spec §6.1: Ctrl+C and Ctrl+V are the fixed clipboard keys (they
      // can be turned off, `terminal-clipboard.ts`), Ctrl+Shift+C/V come from
      // the key bindings, Ctrl+Insert and Shift+Insert are fixed.
      {
        kind: "alternatives",
        alternatives: [
          { keys: ["Ctrl", "C"], noteKey: "settings.shortcuts.withSelection" },
          { action: "clipboard.copy" },
          { keys: ["Ctrl", "Insert"] },
        ],
        labelKey: "settings.shortcut.clipboard.copy",
      },
      {
        kind: "alternatives",
        alternatives: [{ keys: ["Ctrl", "V"] }, { action: "clipboard.paste" }, { keys: ["Shift", "Insert"] }],
        labelKey: "settings.shortcut.clipboard.paste",
      },
      // UX spec §6.1, addendum of 2026-12-19: Shift+Enter sends ESC CR.
      { kind: "fixed", keys: ["Shift", "Enter"], labelKey: "settings.shortcut.newLine" },
      { kind: "action", action: "search.local", labelKey: "settings.shortcut.search.local" },
      { kind: "action", action: "session.close", labelKey: "settings.shortcut.session.close" },
      // UX spec §6.4: with Shift, xterm selects locally, even while a program
      // uses the mouse.
      {
        kind: "fixed",
        keys: ["Shift", { textKey: "settings.shortcuts.key.drag" }],
        labelKey: "settings.shortcut.mouseSelect",
      },
    ],
  },
];

/** "Ctrl+Shift+N" -> ["Ctrl", "Shift", "N"], without whitespace and empty
 * parts. */
export function bindingKeys(binding: string): string[] {
  return binding
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** A chip group of a row: one chip per key, plus a note. */
interface KeyGroup {
  keys: string[];
  note?: string;
}

function catalogKeyText(key: CatalogKey): string {
  return typeof key === "string" ? key : t(key.textKey);
}

function rowGroups(row: ShortcutRow, keymap: Readonly<Record<KeymapAction, string>>): KeyGroup[] {
  switch (row.kind) {
    case "action":
      return [{ keys: bindingKeys(keymap[row.action]) }];
    case "fixed":
      return [{ keys: row.keys.map(catalogKeyText) }];
    case "range": {
      const first = bindingKeys(keymap[row.actions[0]]);
      const last = bindingKeys(keymap[row.actions[row.actions.length - 1]]);
      return [{ keys: [...first.slice(0, -1), `${first[first.length - 1]}–${last[last.length - 1]}`] }];
    }
    case "alternatives":
      return row.alternatives.map((alternative) =>
        "action" in alternative
          ? { keys: bindingKeys(keymap[alternative.action]) }
          : {
              keys: alternative.keys.map(catalogKeyText),
              note: alternative.noteKey === undefined ? undefined : t(alternative.noteKey),
            },
      );
  }
}

export function mountShortcutsSection(
  container: HTMLElement,
  keymap: Readonly<Record<KeymapAction, string>>,
): { dispose(): void } {
  const root = document.createElement("div");
  root.className = "settings-shortcuts";

  // UX spec §8.3: the rule with its exceptions. Ctrl+, is in the key
  // bindings and so comes from there; the text size and clipboard keys are
  // fixed and are written into the text.
  const intro = document.createElement("p");
  intro.className = "settings-intro";
  intro.textContent = t("settings.shortcuts.intro", { settings: keymap["settings.open"] });
  root.appendChild(intro);

  for (const group of SHORTCUT_GROUPS) {
    const card = document.createElement("div");
    card.className = "settings-card";
    const title = document.createElement("h3");
    title.className = "settings-card-title settings-card-title--rows";
    title.textContent = t(group.titleKey);
    card.appendChild(title);
    if (group.noteKey) {
      const note = document.createElement("p");
      note.className = "settings-card-note";
      note.textContent = t(group.noteKey);
      card.appendChild(note);
    }
    const list = document.createElement("dl");
    list.className = "settings-rows";
    for (const row of group.rows) {
      const item = document.createElement("div");
      item.className = "settings-row";
      const label = document.createElement("dt");
      label.textContent = t(row.labelKey);
      const value = document.createElement("dd");
      const groups = rowGroups(row, keymap);
      if (groups.length > 1) value.className = "settings-keys-alternatives";
      const separator = t((row.kind === "alternatives" && row.separatorKey) || "settings.shortcuts.or");
      groups.forEach((group, index) => {
        if (index > 0) {
          const sep = document.createElement("span");
          sep.className = "settings-keys-sep";
          sep.textContent = separator;
          value.appendChild(sep);
        }
        const keys = document.createElement("span");
        keys.className = "settings-keys";
        for (const key of group.keys) {
          const kbd = document.createElement("kbd");
          kbd.textContent = key;
          keys.appendChild(kbd);
        }
        if (group.note !== undefined) {
          const note = document.createElement("span");
          note.className = "settings-keys-note";
          note.textContent = group.note;
          keys.appendChild(note);
        }
        value.appendChild(keys);
      });
      item.append(label, value);
      list.appendChild(item);
    }
    card.appendChild(list);
    root.appendChild(card);
  }

  container.appendChild(root);
  return {
    dispose() {
      root.remove();
    },
  };
}
