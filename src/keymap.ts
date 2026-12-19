// `Keymap`: separates the key combinations that belong to the app from
// everything that belongs to the terminal (spec 2026-07-25 §7.4).
//
// Everything plain goes to the terminal, as an agent CLI expects. The table
// admits only Ctrl+Shift chords (the convention of Windows Terminal and VS
// Code: claiming a plain Ctrl or Alt combination would break the terminal
// fidelity this project promises, requirement A1 of spec 2026-07-25) and
// Ctrl alone on a key of the exception list `PLAIN_CTRL_KEYS` (UX spec §8.3),
// for which xterm produces no terminal input. Outside the table are
// the fixed keys of the clipboard (`terminal-clipboard.ts`, UX spec §6.1:
// Ctrl+C copies there only with a selection, without one it stays ^C) and of
// the font size (`fontSizeKeyChange`, UX spec §6.7), because both need
// aliases.
//
// No dependencies: this module imports nothing from `@tauri-apps/*` or
// `terminal.ts` on purpose. It is plain string and `KeyboardEvent` logic,
// testable with a real `KeyboardEvent` from jsdom and no mock. `terminal.ts`
// and `keyboard.ts` use this module, not the other way round.

export type KeymapAction =
  | "clipboard.copy"
  | "clipboard.paste"
  | "search.local"
  | "session.new"
  | "session.close"
  | "session.prev"
  | "session.next"
  | "session.nextWaiting"
  | "session.select.1"
  | "session.select.2"
  | "session.select.3"
  | "session.select.4"
  | "session.select.5"
  | "session.select.6"
  | "session.select.7"
  | "session.select.8"
  | "session.select.9"
  | "tile.maximize"
  | "tile.moveEarlier"
  | "tile.moveLater"
  | "sidebar.toggle"
  | "sidebar.focus"
  | "settings.open"
  | "quickOpen";

/** The default bindings (spec 2026-07-25 §7.4 and the specs named below), and
 * the only table: own bindings (`[keymap]` in `settings.toml`, spec 2026-07-25
 * §12.1) were given up together with the shortcut editor (UX spec §14).
 *
 * `session.prev`/`.next` (Ctrl+Shift+Up/Down) move the focus to the previous
 * or next tile; the names are older, from when these keys moved through the
 * sidebar list (spec 2026-10-19 §5.7). `session.select.N` focuses the tile at
 * position N; the tile header shows the same digit.
 *
 * `tile.maximize`/`sidebar.toggle`/`sidebar.focus` come from design system
 * §7.5; Ctrl+Shift+G is unbound (spec 2026-10-19 §4.7).
 * `tile.moveEarlier`/`.moveLater` move the focused tile one position (spec
 * 2026-10-19 §5.4).
 *
 * `settings.open` (UX spec §8.3) is the only binding with Ctrl alone, from the
 * exception list `PLAIN_CTRL_KEYS`. `quickOpen` (UX spec §7.5, §8.3) is an
 * ordinary Ctrl+Shift chord and needs no exception; its name follows the
 * spec, without a dot. */
export const DEFAULT_KEYMAP: Record<KeymapAction, string> = {
  "clipboard.copy": "Ctrl+Shift+C",
  "clipboard.paste": "Ctrl+Shift+V",
  "search.local": "Ctrl+Shift+F",
  "session.new": "Ctrl+Shift+N",
  "session.close": "Ctrl+Shift+W",
  "session.prev": "Ctrl+Shift+Up",
  "session.next": "Ctrl+Shift+Down",
  "session.nextWaiting": "Ctrl+Shift+A",
  "session.select.1": "Ctrl+Shift+1",
  "session.select.2": "Ctrl+Shift+2",
  "session.select.3": "Ctrl+Shift+3",
  "session.select.4": "Ctrl+Shift+4",
  "session.select.5": "Ctrl+Shift+5",
  "session.select.6": "Ctrl+Shift+6",
  "session.select.7": "Ctrl+Shift+7",
  "session.select.8": "Ctrl+Shift+8",
  "session.select.9": "Ctrl+Shift+9",
  "tile.maximize": "Ctrl+Shift+M",
  "tile.moveEarlier": "Ctrl+Shift+PageUp",
  "tile.moveLater": "Ctrl+Shift+PageDown",
  "sidebar.toggle": "Ctrl+Shift+B",
  "sidebar.focus": "Ctrl+Shift+E",
  "settings.open": "Ctrl+,",
  quickOpen: "Ctrl+Shift+P",
};

/** No aliases ("control", "cmd", "meta") and no key name validator, on
 * purpose: that would be more surface than spec 2026-07-25 §7.4 asks for. */
const MODIFIERS = new Set(["ctrl", "shift", "alt"]);

/** The exception list (UX spec §8.3): Ctrl without Shift and without Alt
 * belongs to the app for exactly these keys. xterm.js 6 produces no terminal
 * input for them (`Keyboard.ts`), so the app takes nothing away from a
 * program: `Ctrl+,` (settings) and the font size (`Ctrl+=`, `Ctrl+-`,
 * `Ctrl+0`). Every other key after Ctrl stays with the terminal (`Ctrl+1` to
 * `Ctrl+9` too) until it is shown that xterm produces nothing for it.
 *
 * Lower case, like the keys after `canonicalize`. `Ctrl++` is not a valid
 * binding: the plus separates the parts. */
export const PLAIN_CTRL_KEYS: readonly string[] = [",", "=", "-", "0"];

/** The DOM name of `KeyboardEvent.key` (left) -> the name the spec and
 * `DEFAULT_KEYMAP` use (right). The one source for both directions:
 * `normalizeKeyName` below (real event -> canonical string) and
 * `canonicalize` (binding string -> canonical form) both derive from it.
 * Without it, `canonicalize("Ctrl+Shift+ArrowUp")` would give another
 * comparison key than `canonicalize("Ctrl+Shift+Up")`, although a real press
 * on the up arrow ALWAYS yields "Up", never "ArrowUp"; a binding
 * "Ctrl+Shift+ArrowUp" would never fire. */
const ARROW_KEY_NAMES: Record<string, string> = {
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
};

/** Lower-case form of `ARROW_KEY_NAMES` for `canonicalize` below, which has
 * lower-cased everything by the time it needs the alias. Derived, not
 * written out a second time, so that the two cannot drift apart. */
const ARROW_KEY_ALIASES: Record<string, string> = Object.fromEntries(
  Object.entries(ARROW_KEY_NAMES).map(([domName, specName]) => [
    domName.toLowerCase(),
    specName.toLowerCase(),
  ]),
);

interface Canonical {
  /** Sorted and without duplicates: order and repetition in the text must
   * not matter. */
  mods: string[];
  key: string;
}

/** Splits a binding into its modifiers and the key itself. `null` unless
 * exactly one key that is not a modifier remains: that covers the empty
 * string and a binding of modifiers only, such as "Ctrl+Shift" (no key to
 * press). */
function canonicalize(binding: string): Canonical | null {
  const parts = binding
    .split("+")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);

  const mods = parts.filter((part) => MODIFIERS.has(part));
  const keys = parts.filter((part) => !MODIFIERS.has(part));
  if (keys.length !== 1) return null;

  const sortedMods = Array.from(new Set(mods)).sort();
  const key = ARROW_KEY_ALIASES[keys[0]] ?? keys[0];
  return { mods: sortedMods, key };
}

/** String form for comparing a key press with a binding, e.g.
 * "ctrl+shift+f". */
function comparisonKey(c: Canonical): string {
  return c.mods.length > 0 ? `${c.mods.join("+")}+${c.key}` : c.key;
}

/** Letters and arrow keys follow the character of the keyboard layout.
 * `eventBinding` handles the digit row for the session chords separately. */
function normalizeKeyName(key: string): string {
  const arrow = ARROW_KEY_NAMES[key];
  if (arrow) return arrow;
  if (key.length === 1) return key.toUpperCase();
  return key;
}

/** Turns a real `KeyboardEvent` into the same form as the values of
 * `DEFAULT_KEYMAP`, e.g. Ctrl+Shift+F -> "Ctrl+Shift+F". */
export function eventBinding(event: KeyboardEvent): string {
  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (event.metaKey) parts.push("Meta");
  // Shift+1 gives "!", for example, and Shift+3 on the German layout "§". The
  // session choice means the digit keys 1..9; every other key goes by its
  // character.
  const digit = isAppChord(event) ? /^Digit([1-9])$/.exec(event.code)?.[1] : undefined;
  parts.push(digit ?? normalizeKeyName(event.key));
  return parts.join("+");
}

/** `true` if `event` belongs to the app alone (a Ctrl+Shift chord, spec
 * 2026-07-25 §7.4), WHETHER OR NOT it is bound to an action. The key handler
 * of `terminal.ts` (`attachCustomKeyEventHandler`) uses exactly this
 * function: Ctrl+C, Ctrl+V, Ctrl+A, Alt+B and the like return `false`: they
 * are not app chords, and the terminal, or the clipboard rule in
 * `terminal-clipboard.ts`, handles them. Every Ctrl+Shift chord returns
 * `true`, and the app decides, never xterm.js. Wider than "bound to an
 * action" on purpose: an unbound Ctrl+Shift chord must never slip through as
 * terminal input either, or the border would move with the table.
 *
 * EXACTLY `ctrl && shift && !alt && !meta`, not just "has Ctrl and Shift"
 * (`ctrlKey && shiftKey`). Otherwise a physical Ctrl+Alt+Shift+F press (three
 * modifiers, no AltGr needed) would return `true`: `preventDefault()` would
 * fire, but `matchAction` would find no binding (`null`), and the character
 * would be lost, neither in the terminal nor as an app action.
 *
 * `getModifierState("AltGraph")`: on AltGr keyboards (the German layout, for
 * example) Windows traditionally synthesizes AltGr as Left Ctrl + Right Alt.
 * Chromium passed that on in `ctrlKey`/`altKey` until a fix of about 2018
 * (Intent to Ship "modifier flags on AltGraph-shifted events"); since then
 * both are CLEARED for printable characters made with AltGr, and only
 * `getModifierState("AltGraph")` stays set (UI Events spec,
 * `KeyboardEvent.getModifierState`). The plain modifier check alone already
 * excludes the current behaviour (`ctrlKey` is `false`) and the old one
 * (`altKey` is `true`), but not a combination that neither research nor the
 * spec shows (`ctrlKey=true, altKey=false, AltGraph=true`). This line hardens
 * against exactly that case. It is not measured on a real WebView2, but it is
 * a one-line check, using a method the spec defines and browsers widely
 * support, with no known downside. */
export function isAppChord(event: KeyboardEvent): boolean {
  return (
    event.ctrlKey &&
    event.shiftKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.getModifierState("AltGraph")
  );
}

/** `true` for Ctrl alone on a key of the exception list (UX spec §8.3): the
 * counterpart of `isAppChord` for `PLAIN_CTRL_KEYS`, with the same check of
 * Alt, Meta and AltGr, and no Shift. `Ctrl+Alt+0` is AltGr+0 on a German
 * keyboard, that is `}`, and belongs to the terminal. */
export function isPlainCtrlAppKey(event: KeyboardEvent): boolean {
  return (
    event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.getModifierState("AltGraph") &&
    PLAIN_CTRL_KEYS.includes(event.key)
  );
}

/** What Shift+Enter sends in place of Enter (UX spec §6.1, addendum of
 * 2026-12-19; `docs/stand.md` point 26). xterm.js encodes Enter as CR whether
 * Shift is held or not, so an agent saw a plain Enter and sent the message.
 * ESC CR is the sequence Claude Code's own `/terminal-setup` binds to
 * Shift+Enter; Claude Code and Codex start a new line on it
 * (`docs/messungen/messung-2026-12-19-shift-enter.md`). */
export const SHIFT_ENTER_SEQUENCE = "\x1b\r";

/** `true` for Shift+Enter with no other modifier, the main or the numpad
 * Enter. Not during an input method composition: there Enter belongs to the
 * input method. */
export function isShiftEnter(event: KeyboardEvent): boolean {
  return (
    event.key === "Enter" &&
    event.shiftKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.getModifierState("AltGraph") &&
    !event.isComposing
  );
}

/** What a font size key does (UX spec §6.7). */
export type FontSizeChange = "larger" | "smaller" | "reset";

/** The fixed font size keys (UX spec §6.7): Ctrl+= and Ctrl++ make the text
 * larger, Ctrl+- smaller, and Ctrl+0 resets it; the numpad gives the same
 * characters. They are outside the table because they need aliases.
 * `event.key` decides, so that the US and the German layout both work, and so
 * Shift does not count: the US layout reaches `+` only with Shift. Alt, Meta
 * and AltGr exclude, as in `isPlainCtrlAppKey`. Without Num Lock, Num0 reports
 * `Insert`; that stays Ctrl+Insert (copy, UX spec §6.1). */
export function fontSizeKeyChange(event: KeyboardEvent): FontSizeChange | null {
  if (!event.ctrlKey || event.altKey || event.metaKey || event.getModifierState("AltGraph")) return null;
  switch (event.key) {
    case "=":
    case "+":
      return "larger";
    case "-":
      return "smaller";
    case "0":
      return "reset";
    default:
      return null;
  }
}

/** The action names that `matchAction` accepts as `KeymapAction`, derived
 * from the keys of `DEFAULT_KEYMAP` rather than listed a second time, so that
 * a new `KeymapAction` cannot be missed here. */
const KNOWN_ACTIONS = new Set<string>(Object.keys(DEFAULT_KEYMAP));

function isKnownAction(action: string): action is KeymapAction {
  return KNOWN_ACTIONS.has(action);
}

/** Returns the action whose binding matches `event`, or `null`, regardless of
 * case and of the order of the modifiers in the binding (normalized by
 * `canonicalize`).
 *
 * The app calls it only with `DEFAULT_KEYMAP`; `bindings` is for the tests
 * of the normalization. The RETURN TYPE is `KeymapAction | null`: an unknown
 * action name returns `null`, and a misspelt `case` label in the `switch` of
 * `terminal.ts` or `keyboard.ts` is a compile error (TS2678 "not
 * comparable"), not a branch that is silently never reached. */
export function matchAction(
  event: KeyboardEvent,
  bindings: Record<string, string> = DEFAULT_KEYMAP,
): KeymapAction | null {
  const target = canonicalize(eventBinding(event));
  if (!target) return null;
  const targetKey = comparisonKey(target);

  for (const [action, binding] of Object.entries(bindings)) {
    const c = canonicalize(binding);
    if (c && comparisonKey(c) === targetKey && isKnownAction(action)) return action;
  }
  return null;
}
