// Settings, section "Appearance" (appearance spec 2026-12-14 §5, settings
// framework spec 2026-09-14 §5): the card "Theme" with the six themes as
// preview cards and the accent as seven round swatches below them, then the
// "Sidebar" card with the icon rail switch (sidebar spec 2026-11-14 §2.3).
// Both choices are native radio groups, because they bring the arrow keys and
// "exactly one tab stop per group" without a roving tab stop of our own.
//
// A theme card carries `data-base` and `data-accent`, a swatch `data-accent`:
// their surfaces and accents come from the token blocks in styles.css, so
// there is no second copy of those values. Only the terminal colours of the
// preview are set here, from `terminal-palette.ts`, which is their one source
// (xterm.js reads no CSS variables).
// The card is a `div` AROUND the fieldset: a fieldset with a border of its
// own would put the legend on the border line.
import { t } from "../i18n/t";
import type { TranslationKey } from "../i18n/t";
import { icon } from "../icons";
import type { KeymapAction } from "../keymap";
import { TERMINAL_PALETTES, type TerminalPalette } from "../terminal-palette";
import {
  ACCENTS, BASES, DEFAULT_ACCENT, hasThemeAccent, themeIdOf, themeParts, themeWithBase,
  type AccentId, type BaseId, type ThemeId,
} from "../theme";
import { controlRow, settingsCard, settingsId, switchRow } from "./settings-rows";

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
  /** On every toggle, with the new value; `state/ui-settings.ts` writes it
   * debounced. */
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

const THEME_LABEL: Record<BaseId, TranslationKey> = {
  graphite: "settings.theme.graphite",
  slate: "settings.theme.slate",
  midnight: "settings.theme.midnight",
  mocha: "settings.theme.mocha",
  plum: "settings.theme.plum",
  pine: "settings.theme.pine",
};

/** The lines of the terminal in a theme card: per bar a colour of the
 * theme's palette and its width in percent of the line. Together they show
 * the default text, the grey of comments and the six hues. */
const PREVIEW_LINES: ReadonlyArray<ReadonlyArray<readonly [keyof TerminalPalette, number]>> = [
  [["green", 14], ["foreground", 38]],
  [["blue", 22], ["magenta", 16], ["yellow", 26]],
  [["brightBlack", 52]],
  [["cyan", 18], ["red", 30]],
];

/** The rows of the sidebar in a theme card; `current` is the chosen session
 * in the accent tint. */
const PREVIEW_ROWS = ["host", "current", "session", "session"] as const;

function span(className: string): HTMLSpanElement {
  const el = document.createElement("span");
  el.className = className;
  return el;
}

function radio(name: string, value: string, checked: boolean): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "radio";
  input.name = name;
  input.value = value;
  input.checked = checked;
  input.className = "ab-visually-hidden";
  return input;
}

/** The small window of a theme card: a strip of the sidebar and one focused
 * tile. Decoration only; the card's name says which theme it is. */
function themePreview(base: BaseId): HTMLSpanElement {
  const palette = TERMINAL_PALETTES[base];
  const preview = span("theme-preview");
  preview.setAttribute("aria-hidden", "true");
  const side = span("theme-preview-side");
  for (const kind of PREVIEW_ROWS) side.appendChild(span(`theme-preview-row theme-preview-row--${kind}`));
  const tile = span("theme-preview-tile");
  tile.appendChild(span("theme-preview-head"));
  for (const line of PREVIEW_LINES) {
    const row = span("theme-preview-line");
    for (const [colour, width] of line) {
      const bar = span("theme-preview-bar");
      bar.style.backgroundColor = palette[colour];
      bar.style.width = `${width}%`;
      row.appendChild(bar);
    }
    tile.appendChild(row);
  }
  preview.append(side, tile);
  return preview;
}

export function mountAppearanceSection(
  container: HTMLElement,
  opts: AppearanceOptions,
): { dispose(): void } {
  const root = document.createElement("div");
  root.className = "settings-appearance";

  let theme = opts.current;
  // Does the accent go along with the theme? No stored value says so: on
  // opening it is read from the pair, and from then on it is what the user
  // last did in the swatches. So a picked accent also survives a theme whose
  // own accent it happens to be, on the way through the themes with the
  // arrow keys for example.
  let follows = hasThemeAccent(theme);
  let pending: ThemeId | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flushPersist(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (pending === null) return;
    const next = pending;
    pending = null;
    opts.onPersist(next);
  }

  /** Applies the new theme at once and writes it after 150 ms without a
   * change. */
  function select(next: ThemeId): void {
    theme = next;
    sync();
    opts.onThemeChange(next);
    pending = next;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(flushPersist, PERSIST_DEBOUNCE_MS);
  }

  // The card "Theme": the legend is the card's title, the note below it
  // describes the group.
  const themeCard = document.createElement("div");
  themeCard.className = "settings-card";
  const themeGroup = document.createElement("fieldset");
  themeGroup.className = "settings-group";
  const legend = document.createElement("legend");
  legend.className = "settings-card-title settings-card-title--rows";
  legend.textContent = t("settings.theme");
  const note = document.createElement("p");
  note.className = "settings-card-note theme-note";
  note.id = settingsId("settings-theme-note");
  note.textContent = t("settings.theme.note");
  themeGroup.setAttribute("aria-describedby", note.id);

  // Theme: `data-base` shows each card in ITS surfaces, `data-accent` in the
  // accent a click on it gives (`sync`), so the card previews the result.
  // The preview is hidden from a screen reader, so each radio is described
  // by a line that names that accent: choosing a theme can change the accent,
  // and the name of the theme alone would not say so. The lines sit outside
  // the labels, where they do not become part of the name, and stay
  // `hidden`: a description may point to a hidden element.
  const cards = document.createElement("div");
  cards.className = "theme-cards";
  const accentLines = document.createElement("div");
  accentLines.hidden = true;
  const themeCards = new Map<BaseId, { card: HTMLLabelElement; accentLine: HTMLSpanElement }>();
  for (const id of BASES) {
    const card = document.createElement("label");
    card.className = "theme-card";
    card.dataset.base = id;
    const input = radio("base", id, id === themeParts(theme).base);
    input.addEventListener("change", () => {
      if (input.checked) select(themeWithBase(theme, id, follows));
    });
    const accentLine = document.createElement("span");
    accentLine.id = settingsId("settings-theme-accent");
    input.setAttribute("aria-describedby", accentLine.id);
    accentLines.appendChild(accentLine);
    const name = span("theme-card-name");
    name.textContent = t(THEME_LABEL[id]);
    const check = span("theme-card-check icon-box");
    check.appendChild(icon("check"));
    card.append(input, themePreview(id), name, check);
    cards.appendChild(card);
    themeCards.set(id, { card, accentLine });
  }
  themeGroup.append(legend, note, cards, accentLines);

  // Accent: round swatches without visible text. So each swatch carries its
  // name as `aria-label` and `title` (design system spec 2026-07-27 §9, item
  // 11), and the hint below the label names the chosen one and the theme's
  // own.
  const accentRow = controlRow(t("settings.accent"), "");
  accentRow.row.classList.add("accent-row");
  const accentHint = accentRow.row.querySelector<HTMLElement>(".settings-row-hint")!;
  const swatches = document.createElement("div");
  swatches.className = "accent-swatches";
  swatches.setAttribute("role", "radiogroup");
  swatches.setAttribute("aria-labelledby", accentRow.labelId);
  if (accentRow.hintId !== null) swatches.setAttribute("aria-describedby", accentRow.hintId);
  const accentOptions = new Map<AccentId, { option: HTMLLabelElement; input: HTMLInputElement }>();
  for (const id of ACCENTS) {
    const option = document.createElement("label");
    option.className = "accent-option";
    option.dataset.accent = id;
    const input = radio("accent", id, false);
    input.addEventListener("change", () => {
      if (!input.checked) return;
      const { base } = themeParts(theme);
      // The theme's own swatch is the way back to "each theme brings its
      // accent"; any other one is a pick that stays.
      follows = id === DEFAULT_ACCENT[base];
      select(themeIdOf(id, base));
    });
    // The own swatch can already be the chosen one, when a picked accent
    // arrived on the theme that brings it. A chosen radio fires no `change`,
    // so its click leads back, and the space key as well: Chromium makes no
    // click of it on a chosen radio. The pair stays the same: nothing to
    // apply or to write. A click or key that chooses the swatch does not get
    // past the check, because `theme` still holds the accent from before it.
    const leadBack = (): void => {
      const { accent, base } = themeParts(theme);
      if (follows || id !== accent || id !== DEFAULT_ACCENT[base]) return;
      follows = true;
      sync();
    };
    input.addEventListener("click", leadBack);
    input.addEventListener("keyup", (event) => {
      if (event.key === " ") leadBack();
    });
    const dot = span("accent-dot");
    dot.setAttribute("aria-hidden", "true");
    dot.appendChild(icon("check", 14));
    option.append(input, dot);
    swatches.appendChild(option);
    accentOptions.set(id, { option, input });
  }
  accentRow.row.appendChild(swatches);
  const accentRows = document.createElement("div");
  accentRows.className = "settings-rows theme-accent";
  accentRows.appendChild(accentRow.row);
  themeCard.append(themeGroup, accentRows);

  /** Brings everything that depends on the pair of theme and accent in line
   * with `theme`: a change of the theme can move the accent, and a change of
   * the accent changes what a click on another theme card gives. */
  function sync(): void {
    const { accent, base } = themeParts(theme);
    const own = DEFAULT_ACCENT[base];
    for (const [id, { card, accentLine }] of themeCards) {
      const brings = themeParts(themeWithBase(theme, id, follows)).accent;
      card.dataset.accent = brings;
      accentLine.textContent = t("settings.theme.accentOf", { name: t(ACCENT_LABEL[brings]) });
    }
    for (const [id, { option, input }] of accentOptions) {
      input.checked = id === accent;
      const name = t(ACCENT_LABEL[id]);
      const label = id === own ? t("settings.accent.optionDefault", { name }) : name;
      option.classList.toggle("accent-option--theme", id === own);
      option.title = label;
      input.setAttribute("aria-label", label);
    }
    accentHint.textContent = hasThemeAccent(theme)
      ? t("settings.accent.themeDefault", { name: t(ACCENT_LABEL[accent]) })
      : t("settings.accent.custom", { name: t(ACCENT_LABEL[accent]), default: t(ACCENT_LABEL[own]) });
  }
  sync();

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

  root.append(themeCard, sidebarCard.card);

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
