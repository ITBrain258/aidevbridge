// Settings, section "Terminal" (UX spec §9.1): the card "Text" with the font
// size (UX spec §6.7), the card "Clipboard" with "Copy on select" (UX spec
// §6.4), "Use Ctrl+C and Ctrl+V" (UX spec §6.1) and "Right click" (UX spec
// §6.3), and the card "Accessibility" with "Screen reader support" (the
// screen reader addendum in UX spec §9.1).
//
// The section is a view of `terminal-prefs`: it reads the state, writes every
// change there and follows changes made elsewhere. While the dialog is open,
// that can only be the stored settings arriving from `ui_settings`: `#app` is
// inert, so Ctrl+mouse wheel cannot reach a terminal, and the font size keys
// do nothing while a dialog is open (keyboard.ts). What follows from a change
// is the same for every writer: `state/ui-settings.ts` has it written to
// settings.toml and a new font size applied to the tiles, and the terminals
// read the other values themselves (`terminal.ts`).
import { t } from "../i18n/t";
import { isMacOS } from "../platform";
import type { TranslationKey } from "../i18n/t";
import {
  DEFAULT_TERMINAL_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  onTerminalPrefsChanged,
  setTerminalPrefs,
  terminalPrefs,
  type RightClickMode,
  type TerminalPrefs,
} from "../terminal-prefs";
import { controlRow, settingsCard, settingsId, switchRow } from "./settings-rows";

const RIGHT_CLICK_LABEL: Record<RightClickMode, TranslationKey> = {
  menu: "settings.terminal.rightClickMenu",
  paste: "settings.terminal.rightClickPaste",
};

/** A button of the stepper. Its character is an ornament (`aria-hidden`);
 * the name is in `aria-label` and `title`. At a bound it stays focusable
 * (`aria-disabled` instead of `disabled`): a button disabled while it has the
 * focus throws the focus out of the dialog. */
function stepperButton(glyph: string, label: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "settings-stepper-btn";
  button.setAttribute("aria-label", label);
  button.title = label;
  const mark = document.createElement("span");
  mark.setAttribute("aria-hidden", "true");
  mark.textContent = glyph;
  button.appendChild(mark);
  button.addEventListener("click", onClick);
  return button;
}

export function mountTerminalSection(container: HTMLElement): { dispose(): void } {
  const root = document.createElement("div");
  root.className = "settings-terminal";
  const initial = terminalPrefs();

  // --- Card "Text": the font size as a stepper (minus, value, plus) and
  // "Reset" (13). The minus shown is the minus sign U+2212. `setTerminalPrefs`
  // clamps the value; at a bound a click changes nothing.
  const text = settingsCard(t("settings.terminal.text"));
  const fontRow = controlRow(t("settings.terminal.fontSize"), t("settings.terminal.fontSizeHint"));
  const fontControls = document.createElement("span");
  fontControls.className = "settings-font-controls";
  const stepper = document.createElement("div");
  stepper.className = "settings-stepper";
  stepper.setAttribute("role", "group");
  stepper.setAttribute("aria-labelledby", fontRow.labelId);
  if (fontRow.hintId) stepper.setAttribute("aria-describedby", fontRow.hintId);
  const decrease = stepperButton("−", t("settings.terminal.fontSizeDecrease"), () => {
    setTerminalPrefs({ fontSize: terminalPrefs().fontSize - 1 });
  });
  // `output` is a polite live region: the new value is announced.
  const value = document.createElement("output");
  value.className = "settings-stepper-value";
  const increase = stepperButton("+", t("settings.terminal.fontSizeIncrease"), () => {
    setTerminalPrefs({ fontSize: terminalPrefs().fontSize + 1 });
  });
  stepper.append(decrease, value, increase);
  const reset = document.createElement("button");
  reset.type = "button";
  reset.className = "btn btn--secondary btn--row settings-font-reset";
  reset.textContent = t("settings.terminal.fontSizeReset");
  reset.addEventListener("click", () => {
    setTerminalPrefs({ fontSize: DEFAULT_TERMINAL_FONT_SIZE });
  });
  fontControls.append(stepper, reset);
  fontRow.row.appendChild(fontControls);
  text.rows.appendChild(fontRow.row);

  // --- Card "Clipboard": two switches and the segmented choice for the right
  // click.
  const clipboard = settingsCard(t("settings.terminal.clipboard"));
  const copyOnSelect = switchRow(t("settings.terminal.copyOnSelect"), null, initial.copyOnSelect, (checked) => {
    setTerminalPrefs({ copyOnSelect: checked });
  });
  const ctrlCv = switchRow(
    t("settings.terminal.ctrlCv"),
    t("settings.terminal.ctrlCvHint"),
    initial.ctrlCvClipboard,
    (checked) => {
      setTerminalPrefs({ ctrlCvClipboard: checked });
    },
  );

  // Native radios as in Appearance: the arrow keys and exactly one tab stop
  // for the group, without a roving tab stop of our own. The radio itself is
  // visually hidden; the segment shows the choice.
  const rightClickRow = controlRow(t("settings.terminal.rightClick"), null);
  const segments = document.createElement("div");
  segments.className = "settings-seg";
  segments.setAttribute("role", "radiogroup");
  segments.setAttribute("aria-labelledby", rightClickRow.labelId);
  const groupName = settingsId("settings-right-click");
  const radios = new Map<RightClickMode, HTMLInputElement>();
  for (const mode of ["menu", "paste"] as const) {
    const option = document.createElement("label");
    option.className = "settings-seg-option";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = groupName;
    input.value = mode;
    input.className = "ab-visually-hidden";
    input.addEventListener("change", () => {
      if (input.checked) setTerminalPrefs({ rightClick: mode });
    });
    const caption = document.createElement("span");
    caption.textContent = t(RIGHT_CLICK_LABEL[mode]);
    option.append(input, caption);
    segments.appendChild(option);
    radios.set(mode, input);
  }
  rightClickRow.row.appendChild(segments);
  clipboard.rows.append(copyOnSelect.row, ctrlCv.row, rightClickRow.row);

  const mouseHint = document.createElement("p");
  mouseHint.className = "settings-card-hint";
  mouseHint.textContent = t(isMacOS() ? "settings.terminal.mouseHintMac" : "settings.terminal.mouseHint");
  clipboard.card.appendChild(mouseHint);

  // --- Card "Accessibility": the terminals' text for screen readers.
  const accessibility = settingsCard(t("settings.terminal.accessibility"));
  const screenReader = switchRow(
    t("settings.terminal.screenReader"),
    t("settings.terminal.screenReaderHint"),
    initial.screenReaderMode,
    (checked) => {
      setTerminalPrefs({ screenReaderMode: checked });
    },
  );
  accessibility.rows.appendChild(screenReader.row);

  root.append(text.card, clipboard.card, accessibility.card);

  function show(prefs: Readonly<TerminalPrefs>): void {
    value.textContent = String(prefs.fontSize);
    decrease.setAttribute("aria-disabled", String(prefs.fontSize <= MIN_TERMINAL_FONT_SIZE));
    increase.setAttribute("aria-disabled", String(prefs.fontSize >= MAX_TERMINAL_FONT_SIZE));
    copyOnSelect.toggle.setChecked(prefs.copyOnSelect);
    ctrlCv.toggle.setChecked(prefs.ctrlCvClipboard);
    screenReader.toggle.setChecked(prefs.screenReaderMode);
    for (const [mode, input] of radios) input.checked = prefs.rightClick === mode;
  }
  show(initial);
  const offPrefs = onTerminalPrefsChanged(show);

  container.appendChild(root);
  return {
    dispose() {
      offPrefs();
      root.remove();
    },
  };
}
