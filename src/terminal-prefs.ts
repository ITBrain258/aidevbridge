// The terminal settings (UX spec §6.1, §6.3, §6.4, §6.7). Module state after
// the pattern of `theme.ts`: `terminal.ts` reads the values whenever it needs
// them (keys, clicks, selections); the settings, the mouse wheel and the font
// size keys write them. `state/ui-settings.ts` has every change written to
// `settings.toml` and a new font size applied to the tiles; open terminals
// follow "Screen reader support" through their own subscriber. Until the
// values come from `settings.toml` (UX spec §9.2), the defaults apply.

export type RightClickMode = "menu" | "paste";

export interface TerminalPrefs {
  /** "Use Ctrl+C and Ctrl+V": Ctrl+C with a selection copies, Ctrl+V pastes. */
  ctrlCvClipboard: boolean;
  /** "Copy on select": copies when the left mouse button is released. */
  copyOnSelect: boolean;
  /** "Right click": the terminal menu, or copy and paste. */
  rightClick: RightClickMode;
  /** "Font size" of all terminals in px (UX spec §6.7): an integer from 10
   * to 20. */
  fontSize: number;
  /** "Screen reader support": xterm.js puts the terminals' text into the DOM
   * for screen readers (`screenReaderMode`). Off by default, because it costs
   * time with a lot of output. */
  screenReaderMode: boolean;
}

/** UX spec §6.7 and `settings.rs`: the default and the limits of the font
 * size. */
export const DEFAULT_TERMINAL_FONT_SIZE = 13;
export const MIN_TERMINAL_FONT_SIZE = 10;
export const MAX_TERMINAL_FONT_SIZE = 20;

export const DEFAULT_TERMINAL_PREFS: Readonly<TerminalPrefs> = Object.freeze({
  ctrlCvClipboard: true,
  copyOnSelect: false,
  rightClick: "menu",
  fontSize: DEFAULT_TERMINAL_FONT_SIZE,
  screenReaderMode: false,
});

/** Keeps a font size within 10 to 20 and makes it an integer: `ui_settings`
 * refuses a fraction (the field is an integer in Rust). A value that is not
 * finite (NaN, infinity) falls back to the default, because neither bound is
 * nearer. */
export function clampFontSize(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_TERMINAL_FONT_SIZE;
  return Math.min(MAX_TERMINAL_FONT_SIZE, Math.max(MIN_TERMINAL_FONT_SIZE, Math.round(n)));
}

let current: Readonly<TerminalPrefs> = DEFAULT_TERMINAL_PREFS;
const listeners = new Set<(prefs: Readonly<TerminalPrefs>) => void>();

export function terminalPrefs(): Readonly<TerminalPrefs> {
  return current;
}

/** Applies the fields the patch sets. A field set to `undefined` counts as
 * not set -- a field missing from an older backend answer must not erase a
 * value. The font size is clamped here, so every writer (wheel, keys,
 * stepper, `settings.toml`) gets the same rule. Only a real change is
 * reported. */
export function setTerminalPrefs(patch: Partial<TerminalPrefs>): void {
  const next: TerminalPrefs = {
    ctrlCvClipboard: patch.ctrlCvClipboard ?? current.ctrlCvClipboard,
    copyOnSelect: patch.copyOnSelect ?? current.copyOnSelect,
    rightClick: patch.rightClick ?? current.rightClick,
    fontSize: patch.fontSize === undefined ? current.fontSize : clampFontSize(patch.fontSize),
    screenReaderMode: patch.screenReaderMode ?? current.screenReaderMode,
  };
  if (
    next.ctrlCvClipboard === current.ctrlCvClipboard &&
    next.copyOnSelect === current.copyOnSelect &&
    next.rightClick === current.rightClick &&
    next.fontSize === current.fontSize &&
    next.screenReaderMode === current.screenReaderMode
  ) {
    return;
  }
  current = Object.freeze(next);
  for (const fn of listeners) fn(current);
}

export function onTerminalPrefsChanged(fn: (prefs: Readonly<TerminalPrefs>) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
