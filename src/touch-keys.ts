// Key bar for touch devices (spec 2026-10-27 §5.2): keys that a screen
// keyboard lacks or reaches only with effort -- Esc, Tab, the arrows,
// Home/End, Page Up/Down and a few characters of the shell -- and the two
// modifiers Ctrl and Alt.
//
// Ctrl and Alt latch: a tap marks the modifier, it applies to the next key,
// from the bar or from the screen keyboard, and then drops by itself. There
// is one latch for the whole app, as there is only one bar and only one
// focused tile. `terminal.ts` applies it in `term.onData`
// (`consumeModifiers`), and the bar shows it (`onModifiersChanged`).

export type TouchKeyId =
  | "esc"
  | "tab"
  | "ctrl"
  | "alt"
  | "left"
  | "down"
  | "up"
  | "right"
  | "home"
  | "end"
  | "pageUp"
  | "pageDown"
  | "pipe"
  | "tilde"
  | "slash"
  | "dash";

export type Modifier = "ctrl" | "alt";

export interface TouchKey {
  id: TouchKeyId;
  /** The label on the key; characters and arrows need no translation. */
  label: string;
}

/** The order of the bar: first what the shell and the agents need most. The
 * bar scrolls sideways when it does not fit. */
export const TOUCH_KEYS: readonly TouchKey[] = [
  { id: "esc", label: "Esc" },
  { id: "tab", label: "Tab" },
  { id: "ctrl", label: "Ctrl" },
  { id: "alt", label: "Alt" },
  { id: "left", label: "←" },
  { id: "down", label: "↓" },
  { id: "up", label: "↑" },
  { id: "right", label: "→" },
  { id: "home", label: "Home" },
  { id: "end", label: "End" },
  { id: "pageUp", label: "PgUp" },
  { id: "pageDown", label: "PgDn" },
  { id: "pipe", label: "|" },
  { id: "tilde", label: "~" },
  { id: "slash", label: "/" },
  { id: "dash", label: "-" },
];

export function isModifier(id: TouchKeyId): id is Modifier {
  return id === "ctrl" || id === "alt";
}

const CURSOR_FINAL: Partial<Record<TouchKeyId, string>> = {
  up: "A",
  down: "B",
  right: "C",
  left: "D",
  home: "H",
  end: "F",
};

const TILDE_CODE: Partial<Record<TouchKeyId, string>> = {
  pageUp: "5",
  pageDown: "6",
};

const CHARACTER: Partial<Record<TouchKeyId, string>> = {
  pipe: "|",
  tilde: "~",
  slash: "/",
  dash: "-",
};

/** The bytes of a bar key. Without a modifier they are what xterm.js sends
 * for the real key: arrows, Home and End in application cursor mode (DECCKM)
 * as SS3, otherwise as CSI. On arrows, Home and End a modifier is encoded
 * the xterm way as `CSI 1;<m>`, on Page Up/Down as `CSI 5;<m>~`/`CSI 6;<m>~`;
 * Alt puts an ESC before Esc, Tab and the characters, and Ctrl turns a
 * character into a control character (`ctrlChar`). Unlike xterm.js 6, Alt
 * also counts on Tab, and on Page Up/Down without Ctrl. For Ctrl and Alt
 * themselves `""`: they send nothing. */
export function keySequence(id: TouchKeyId, mods: Readonly<Record<Modifier, boolean>>, applicationCursor: boolean): string {
  const modifierParam = 1 + (mods.alt ? 2 : 0) + (mods.ctrl ? 4 : 0);
  const final = CURSOR_FINAL[id];
  if (final !== undefined) {
    if (modifierParam > 1) return `\x1b[1;${modifierParam}${final}`;
    return applicationCursor ? `\x1bO${final}` : `\x1b[${final}`;
  }
  const code = TILDE_CODE[id];
  if (code !== undefined) {
    return modifierParam > 1 ? `\x1b[${code};${modifierParam}~` : `\x1b[${code}~`;
  }
  switch (id) {
    case "esc":
      return mods.alt ? "\x1b\x1b" : "\x1b";
    case "tab":
      // Shift+Tab has no key on the bar. Alt+Tab sends ESC Tab, the Alt prefix
      // as for a character; xterm.js 6 would send a plain Tab.
      return mods.alt ? "\x1b\t" : "\t";
    case "ctrl":
    case "alt":
      return "";
  }
  const character = CHARACTER[id] ?? "";
  return applyToFirst(character, mods);
}

/** Ctrl plus a character, by the usual table of terminals: letters and
 * `@[\]^_` become control characters, Space becomes NUL, `?` DEL, and `/`
 * US like `_`. For anything else `null`: the character then goes out without
 * Ctrl. */
export function ctrlChar(ch: string): string | null {
  if (ch === " ") return "\x00";
  if (ch === "?") return "\x7f";
  if (ch === "/") return "\x1f";
  // ASCII only: `toUpperCase` would otherwise turn the sharp s (U+00DF) into
  // `SS`, and that into ^S.
  if (ch.length !== 1 || ch.charCodeAt(0) > 0x7f) return null;
  const code = ch.toUpperCase().charCodeAt(0);
  if (code >= 0x40 && code <= 0x5f) return String.fromCharCode(code & 0x1f);
  return null;
}

/** Applies the modifiers to the first character of `data`; the rest stays as
 * it is. After a word, a screen keyboard sometimes delivers several
 * characters at once; only the first is meant. */
function applyToFirst(data: string, mods: Readonly<Record<Modifier, boolean>>): string {
  const first = Array.from(data)[0];
  if (first === undefined) return data;
  const rest = data.slice(first.length);
  let head = first;
  if (mods.ctrl) head = ctrlChar(first) ?? first;
  if (mods.alt) head = `\x1b${head}`;
  return head + rest;
}

const latched: Record<Modifier, boolean> = { ctrl: false, alt: false };
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** The current latch, for display. */
export function latchedModifiers(): Readonly<Record<Modifier, boolean>> {
  return { ...latched };
}

/** A tap on Ctrl or Alt: latch it, or release it when it is latched
 * already. */
export function toggleModifier(modifier: Modifier): void {
  latched[modifier] = !latched[modifier];
  notify();
}

/** Releases both modifiers, e.g. when the bar goes away. */
export function clearModifiers(): void {
  if (!latched.ctrl && !latched.alt) return;
  latched.ctrl = false;
  latched.alt = false;
  notify();
}

export function onModifiersChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The bytes of a bar key with the latch applied; the latch is released
 * afterwards. For Ctrl and Alt `null`: they only toggle the latch. */
export function takeKeySequence(id: TouchKeyId, applicationCursor: boolean): string | null {
  if (isModifier(id)) {
    toggleModifier(id);
    return null;
  }
  const sequence = keySequence(id, latched, applicationCursor);
  clearModifiers();
  return sequence;
}

/** For `term.onData`: typed input with the latch applied; the latch is
 * released afterwards. Without a latch the input is unchanged. An escape
 * sequence always stays unchanged and releases nothing: it is an answer of
 * xterm to the program (to a cursor position query, for example) or a key of
 * a real keyboard that carries its own modifiers. */
export function consumeModifiers(data: string): string {
  if ((!latched.ctrl && !latched.alt) || data.startsWith("\x1b") || data.length === 0) return data;
  const result = applyToFirst(data, latched);
  clearModifiers();
  return result;
}
