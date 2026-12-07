// Building blocks of the settings sections with controls (UX spec §9.1): a
// card with a title and rows, and the row "label and hint on the left, the
// control on the right". General, Terminal and the Sidebar card of Appearance
// are built from them; the caller passes the texts already translated.
import { createSwitch, type SwitchHandle } from "./switch";

let lastId = 0;

/** An id unique in the document, for `aria-labelledby`, `aria-describedby`
 * and `<label for>`. */
export function settingsId(prefix: string): string {
  lastId += 1;
  return `${prefix}-${lastId}`;
}

/** `div.settings-card` with a title and `div.settings-rows` for the rows. */
export function settingsCard(title: string): { card: HTMLDivElement; rows: HTMLDivElement } {
  const card = document.createElement("div");
  card.className = "settings-card";
  const heading = document.createElement("h3");
  heading.className = "settings-card-title settings-card-title--rows";
  heading.textContent = title;
  const rows = document.createElement("div");
  rows.className = "settings-rows";
  card.append(heading, rows);
  return { card, rows };
}

export interface ControlRow {
  row: HTMLDivElement;
  labelId: string;
  /** The id of the hint below the label, or `null` without a hint. */
  hintId: string | null;
}

/** A row with a control: the label on the left with a hint below it; the
 * caller appends the control to `row` on the right. With `forId` the label is
 * a `<label for>`, and a click on it operates the control (a switch);
 * otherwise it is a `span` that a group points to with `aria-labelledby`. */
export function controlRow(label: string, hint: string | null, forId?: string): ControlRow {
  const row = document.createElement("div");
  row.className = hint === null ? "settings-row" : "settings-row settings-row--hint";
  const text = document.createElement("div");
  text.className = "settings-row-text";
  const labelEl = document.createElement(forId ? "label" : "span");
  if (labelEl instanceof HTMLLabelElement && forId) labelEl.htmlFor = forId;
  labelEl.className = "settings-label";
  labelEl.id = settingsId("settings-label");
  labelEl.textContent = label;
  text.appendChild(labelEl);
  let hintId: string | null = null;
  if (hint !== null) {
    const hintEl = document.createElement("p");
    hintEl.className = "settings-row-hint";
    hintEl.id = settingsId("settings-hint");
    hintEl.textContent = hint;
    text.appendChild(hintEl);
    hintId = hintEl.id;
  }
  row.appendChild(text);
  return { row, labelId: labelEl.id, hintId };
}

/** A row with a switch (`switch.ts`), named by its label and described by
 * its hint. */
export function switchRow(
  label: string,
  hint: string | null,
  checked: boolean,
  onChange: (checked: boolean) => void,
): { row: HTMLDivElement; toggle: SwitchHandle } {
  const id = settingsId("settings-switch");
  const { row, labelId, hintId } = controlRow(label, hint, id);
  const toggle = createSwitch({ checked, onChange, labelledBy: labelId, describedBy: hintId ?? undefined, id });
  row.appendChild(toggle.element);
  return { row, toggle };
}
