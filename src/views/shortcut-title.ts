// Tooltips with a shortcut (UX spec §8.4): the `title` texts name the
// shortcut from a keymap table (`DEFAULT_KEYMAP` unless the caller passes
// another), by the pattern in en.json ("{label} ({shortcut})"), never as a
// literal in the code. The accessible name (`aria-label`, visible text) stays
// the bare label. The tooltips are native `title`s.
import { t } from "../i18n/t";
import { DEFAULT_KEYMAP, type KeymapAction } from "../keymap";

export function titleWithShortcut(
  label: string,
  action: KeymapAction,
  keymap: Readonly<Record<KeymapAction, string>> = DEFAULT_KEYMAP,
): string {
  // `t` replaces in one pass: a label that itself contains `{shortcut}` stays
  // as it is instead of being replaced a second time.
  return t("app.titleWithShortcut", { label, shortcut: keymap[action] });
}
