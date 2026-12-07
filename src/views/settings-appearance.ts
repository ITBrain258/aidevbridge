// Settings, section "Appearance" (colour choice spec 2026-09-14 §6, settings
// framework spec 2026-09-14 §5): cards with native radio groups (the accent
// as seven round swatches, the base as six cards, sidebar spec 2026-11-14
// §4), and below them the "Sidebar" card with the icon rail switch (sidebar
// spec §2.3). Native radios, because they bring the arrow keys and "exactly
// one tab stop per group" without a roving tab stop of our own.
// Each swatch shows its colour through `data-accent` or `data-base` on its
// own element (styles.css), so there is no second copy of the colour values.
// The card is a `div` AROUND the fieldset: a fieldset with a border of its
// own would put the legend on the border line.
import { t } from "../i18n/t";
import type { TranslationKey } from "../i18n/t";
import { icon } from "../icons";
import type { KeymapAction } from "../keymap";
import { ACCENTS, BASES, themeIdOf, themeParts, type AccentId, type BaseId, type ThemeId } from "../theme";
import { settingsCard, switchRow } from "./settings-rows";

export interface AppearanceOptions {
  current: ThemeId;
  /** The raw value from settings.toml when it was no known theme; otherwise
   * null. */
  unknownStoredTheme: string | null;
  /** At once on `change`: applies the theme (applyTheme). */
  onThemeChange: (theme: ThemeId) => void;
  /** After 150 ms without a change (moving through a group with the arrow
   * keys does not write each step), at the latest on dispose(). */
  onPersist: (theme: ThemeId) => void;
  /** "Icon rail when collapsed" (`ui.sidebar_rail`) as stored in
   * settings.toml. */
  sidebarRail: boolean;
  /** On every toggle, with the new value; main.ts writes it debounced. */
  onSidebarRailChange: (value: boolean) => void;
  /** The key bindings for the shortcut in the hint of the switch. */
  keymap: Readonly<Record<KeymapAction, string>>;
}

const PERSIST_DEBOUNCE_MS = 150;

const ACCENT_LABEL: Record<AccentId, TranslationKey> = {
  turquoise: "settings.accent.turquoise",
  blue: "settings.accent.blue",
  violet: "settings.accent.violet",
  pink: "settings.accent.pink",
  red: "settings.accent.red",
  orange: "settings.accent.orange",
  green: "settings.accent.green",
};

const BASE_LABEL: Record<BaseId, TranslationKey> = {
  graphite: "settings.background.graphite",
  slate: "settings.background.slate",
  midnight: "settings.background.midnight",
  mocha: "settings.background.mocha",
  plum: "settings.background.plum",
  pine: "settings.background.pine",
};

function radio(name: string, value: string, checked: boolean): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "radio";
  input.name = name;
  input.value = value;
  input.checked = checked;
  input.className = "ab-visually-hidden";
  return input;
}

/** A card with a radio group; the legend is the card's title. */
function cardGroup(legendKey: TranslationKey): { card: HTMLDivElement; group: HTMLFieldSetElement } {
  const card = document.createElement("div");
  card.className = "settings-card";
  const group = document.createElement("fieldset");
  group.className = "settings-group";
  const legend = document.createElement("legend");
  legend.className = "settings-card-title";
  legend.textContent = t(legendKey);
  group.appendChild(legend);
  card.appendChild(group);
  return { card, group };
}

export function mountAppearanceSection(
  container: HTMLElement,
  opts: AppearanceOptions,
): { dispose(): void } {
  const root = document.createElement("div");
  root.className = "settings-appearance";

  let { accent, base } = themeParts(opts.current);
  let pending: ThemeId | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flushPersist(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (pending === null) return;
    const theme = pending;
    pending = null;
    opts.onPersist(theme);
  }

  /** Applies the new combination at once and writes it after 150 ms without
   * a change. */
  function select(next: { accent?: AccentId; base?: BaseId }): void {
    accent = next.accent ?? accent;
    base = next.base ?? base;
    const theme = themeIdOf(accent, base);
    opts.onThemeChange(theme);
    pending = theme;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(flushPersist, PERSIST_DEBOUNCE_MS);
  }

  // Accent: round swatches without visible text. So each swatch carries its
  // name as `aria-label` and `title` (design system spec 2026-07-27 §9, item
  // 11), and the name of the chosen one stands next to them as text.
  const accentCard = cardGroup("settings.accent");
  const accentRow = document.createElement("div");
  accentRow.className = "accent-row";
  const swatches = document.createElement("div");
  swatches.className = "accent-swatches";
  const currentName = document.createElement("span");
  currentName.className = "accent-current";
  currentName.textContent = t(ACCENT_LABEL[accent]);
  for (const id of ACCENTS) {
    const option = document.createElement("label");
    option.className = "accent-option";
    option.dataset.accent = id;
    option.title = t(ACCENT_LABEL[id]);
    const input = radio("accent", id, id === accent);
    input.setAttribute("aria-label", t(ACCENT_LABEL[id]));
    input.addEventListener("change", () => {
      if (!input.checked) return;
      currentName.textContent = t(ACCENT_LABEL[id]);
      select({ accent: id });
    });
    const dot = document.createElement("span");
    dot.className = "accent-dot";
    dot.setAttribute("aria-hidden", "true");
    dot.appendChild(icon("check", 14));
    option.append(input, dot);
    swatches.appendChild(option);
  }
  accentRow.append(swatches, currentName);
  accentCard.group.appendChild(accentRow);

  // Base: `data-base` on the card shows the card and its squares in ITS
  // base; the fourth square shows the chosen accent on it, so the card
  // previews the combination.
  const baseCard = cardGroup("settings.background");
  const cards = document.createElement("div");
  cards.className = "base-cards";
  for (const id of BASES) {
    const card = document.createElement("label");
    card.className = "base-card";
    card.dataset.base = id;
    const input = radio("base", id, id === base);
    input.addEventListener("change", () => {
      if (input.checked) select({ base: id });
    });
    const swatchRow = document.createElement("span");
    swatchRow.className = "base-swatches";
    swatchRow.setAttribute("aria-hidden", "true");
    for (const part of ["canvas", "panel", "card", "accent"]) {
      const swatch = document.createElement("span");
      swatch.className = `base-swatch base-swatch--${part}`;
      swatchRow.appendChild(swatch);
    }
    const name = document.createElement("span");
    name.className = "base-card-name";
    name.textContent = t(BASE_LABEL[id]);
    const check = document.createElement("span");
    check.className = "base-card-check icon-box";
    check.appendChild(icon("check"));
    card.append(input, swatchRow, name, check);
    cards.appendChild(card);
  }
  baseCard.group.appendChild(cards);

  // Sidebar (sidebar spec 2026-11-14 §2.3): what stays when it is collapsed.
  // The hint names the shortcut that brings back a sidebar hidden
  // completely.
  const sidebarCard = settingsCard(t("settings.sidebar"));
  const rail = switchRow(
    t("settings.sidebar.rail"),
    t("settings.sidebar.railHint", { shortcut: opts.keymap["sidebar.toggle"] }),
    opts.sidebarRail,
    opts.onSidebarRailChange,
  );
  sidebarCard.rows.appendChild(rail.row);

  root.append(accentCard.card, baseCard.card, sidebarCard.card);

  if (opts.unknownStoredTheme !== null) {
    const hint = document.createElement("p");
    hint.className = "settings-hint";
    hint.textContent = t("settings.themeUnknown", { name: opts.unknownStoredTheme });
    root.appendChild(hint);
  }

  container.appendChild(root);

  return {
    dispose() {
      flushPersist();
      root.remove();
    },
  };
}
