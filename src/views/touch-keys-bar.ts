// The touch keys bar below the grid (Android spec 2026-10-27 §5.2): one row
// of keys that scrolls sideways when it does not fit. `touch-keys.ts` holds
// the bytes of each key and the latch for Ctrl and Alt; this file only builds
// the buttons and shows the latch.
//
// No button takes the focus: a tap must neither leave the terminal nor close
// the on-screen keyboard. `pointerdown` with `preventDefault` prevents the
// focus change and the emulated mouse events; the click still arrives.

import {
  clearModifiers,
  isModifier,
  latchedModifiers,
  onModifiersChanged,
  toggleModifier,
  TOUCH_KEYS,
  type TouchKeyId,
} from "../touch-keys";
import { t } from "../i18n/t";

export interface TouchKeysBarHandle {
  dispose(): void;
}

/** Appends the bar to `parent`. `onKey` (in the app,
 * `GridHandle.sendTouchKey`) gets every key except the modifiers, which
 * toggle the latch themselves. */
export function mountTouchKeysBar(parent: HTMLElement, onKey: (id: TouchKeyId) => void): TouchKeysBarHandle {
  const bar = document.createElement("div");
  bar.id = "touch-keys";
  bar.className = "touch-keys";
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", t("touchKeys.label"));

  const modifierButtons = new Map<TouchKeyId, HTMLButtonElement>();
  for (const key of TOUCH_KEYS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "touch-key";
    button.dataset.key = key.id;
    button.textContent = key.label;
    button.addEventListener("pointerdown", (event) => event.preventDefault());
    const id = key.id;
    if (isModifier(id)) {
      // The latch works even while no tile is focused yet.
      button.classList.add("touch-key--modifier");
      button.addEventListener("click", () => toggleModifier(id));
      modifierButtons.set(id, button);
    } else {
      button.addEventListener("click", () => onKey(id));
    }
    bar.appendChild(button);
  }

  function showModifiers(): void {
    const latched = latchedModifiers();
    for (const [id, button] of modifierButtons) {
      const on = isModifier(id) && latched[id];
      button.setAttribute("aria-pressed", String(on));
    }
  }

  const offModifiers = onModifiersChanged(showModifiers);
  showModifiers();
  parent.appendChild(bar);
  parent.classList.add("has-touch-keys");

  return {
    dispose() {
      offModifiers();
      clearModifiers();
      bar.remove();
      parent.classList.remove("has-touch-keys");
    },
  };
}
