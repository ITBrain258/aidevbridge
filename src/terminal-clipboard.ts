// Pure clipboard decisions for the terminal (UX spec §6.1, §6.2): no DOM
// access, no xterm. `terminal.ts` carries out what is decided here.

import type { TerminalPrefs } from "./terminal-prefs";

/** UX spec §6.2: more than 1 MiB after decoding is dropped. */
export const OSC52_MAX_BYTES = 1_048_576;

/** `Pc` is empty or made of c, p, q, s and 0-7. Which selection it names does
 * not matter: the app writes to the one system clipboard. */
const OSC52_SELECTION = /^[cpqs0-7]*$/;

/** OSC 52 `Pc;Pd` -> the text to write, or null (drop it). Dropped without an
 * answer: data without `;`, a `Pc` outside the allowed set, a read request
 * (`?`), an empty `Pd`, invalid Base64 and more than `OSC52_MAX_BYTES` after
 * decoding. */
export function decodeOsc52(data: string): string | null {
  const separator = data.indexOf(";");
  if (separator < 0) return null;
  const selection = data.slice(0, separator);
  const payload = data.slice(separator + 1);
  if (!OSC52_SELECTION.test(selection)) return null;
  if (payload === "" || payload === "?") return null;
  let binary: string;
  try {
    binary = atob(payload);
  } catch {
    return null;
  }
  if (binary.length > OSC52_MAX_BYTES) return null;
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** C0 controls except TAB, LF and CR, plus DEL and the C1 characters U+0080
 * to U+009F. */
const PASTE_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/** Clipboard text as it is sent to the terminal: without the control
 * characters a paste never needs. Bracketed paste protects only as long as
 * the text does not carry the end marker `ESC [201~` itself; xterm brackets
 * but filters nothing. With ESC removed, no paste can close its bracket early,
 * so nothing after it runs as if typed. Classic xterm does the same
 * (`allowPasteControls` off). TAB, line breaks and every printable character
 * stay. */
export function sanitizePaste(text: string): string {
  return text.replace(PASTE_CONTROLS, "");
}

export type ClipboardKeyAction = "copy" | "paste-native" | "terminal";

/** Decides a keydown in the terminal (the table in UX spec §6.1).
 * `hasSelection` means that selected TEXT is there, not just a range: xterm
 * trims the spaces at the end of each line, so a selection of blanks on one
 * line gives "" (the caller asks `getSelection() !== ""`).
 *
 * - `"copy"`: Ctrl+C with a selection (can be turned off), Ctrl+Shift+C and
 *   Ctrl+Insert. The two fixed keys return it even without a selection; the
 *   caller then copies nothing but still swallows the key.
 * - `"paste-native"`: Ctrl+V (can be turned off), Ctrl+Shift+V and
 *   Shift+Insert. The caller calls no `preventDefault`, so Chromium runs its
 *   native paste and raises a `paste` event with the text, without asking
 *   for read permission.
 * - `"terminal"`: everything else, also keyup and keypress -- the caller
 *   handles the key as it would without this rule. */
export function clipboardKeyAction(
  event: KeyboardEvent,
  hasSelection: boolean,
  prefs: Readonly<TerminalPrefs>,
): ClipboardKeyAction {
  if (event.type !== "keydown") return "terminal";
  // Never with Ctrl+Alt or AltGr: on a German keyboard they make @, the euro
  // sign, \, {, }, [, ], | and ~, and Windows reports AltGr as Ctrl+Alt (see
  // `isAppChord` in `keymap.ts`). Nor with Meta (the Windows key) added.
  if (event.altKey || event.metaKey || event.getModifierState("AltGraph")) return "terminal";
  // Letters by the layout's character, as in `keymap.ts`; with Shift or Caps
  // Lock, `key` is "C" instead of "c".
  const key = event.key.toLowerCase();
  if (event.ctrlKey && event.shiftKey) {
    if (key === "c") return "copy";
    if (key === "v") return "paste-native";
    return "terminal";
  }
  if (event.ctrlKey) {
    if (key === "insert") return "copy";
    if (key === "c") return prefs.ctrlCvClipboard && hasSelection ? "copy" : "terminal";
    if (key === "v") return prefs.ctrlCvClipboard ? "paste-native" : "terminal";
    return "terminal";
  }
  if (event.shiftKey && key === "insert") return "paste-native";
  return "terminal";
}
