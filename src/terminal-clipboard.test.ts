// Pure clipboard decisions for the terminal (UX spec §6.1, §6.2): decoding
// OSC 52, and choosing per key press whether the app copies, Chromium pastes
// natively or xterm gets the key. Real `KeyboardEvent`s from jsdom, no mock.

import { describe, expect, it } from "vitest";
import { OSC52_MAX_BYTES, clipboardKeyAction, decodeOsc52, sanitizePaste } from "./terminal-clipboard";
import { DEFAULT_TERMINAL_PREFS, type TerminalPrefs } from "./terminal-prefs";

describe("sanitizePaste", () => {
  it("leaves ordinary text unchanged, with TAB, line breaks, umlauts and emoji", () => {
    const text = "cd ~/projekt\tls -la\r\nGrüße, ✓ 🚀\nend";
    expect(sanitizePaste(text)).toBe(text);
  });

  it("breaks the bracketed paste end marker (drops its ESC), so a paste cannot close its bracket", () => {
    expect(sanitizePaste("echo ok\u001b[201~echo injected\n")).toBe("echo ok[201~echo injected\n");
  });

  it("removes every C0 control except TAB, LF and CR, plus DEL and C1", () => {
    const controls = Array.from({ length: 0x20 }, (_, code) => String.fromCharCode(code))
      .filter((char) => !"\t\n\r".includes(char))
      .join("");
    expect(sanitizePaste(`a${controls}b\u007fc\u0080d\u009be\u009ff`)).toBe("abcdef");
  });

  it("keeps characters beyond C1, also NBSP and the line separator", () => {
    expect(sanitizePaste("a b c")).toBe("a b c");
  });
});

describe("decodeOsc52", () => {
  it("decodes the format of tmux 3.6, with an empty Pc", () => {
    expect(decodeOsc52(";aGVsbG8=")).toBe("hello");
  });

  it("accepts every allowed selection in Pc: c, p, q, s, 0 to 7 and combinations", () => {
    for (const pc of ["c", "p", "q", "s", "0", "1", "2", "3", "4", "5", "6", "7", "cs", "s0"]) {
      expect(decodeOsc52(`${pc};aGVsbG8=`), pc).toBe("hello");
    }
  });

  it("decodes UTF-8 after the Base64", () => {
    expect(decodeOsc52("c;w6TDtsO8")).toBe("äöü");
  });

  it("drops a read request (it is never answered)", () => {
    expect(decodeOsc52("c;?")).toBeNull();
    expect(decodeOsc52(";?")).toBeNull();
  });

  it("drops an empty Pd", () => {
    expect(decodeOsc52("c;")).toBeNull();
    expect(decodeOsc52(";")).toBeNull();
  });

  it("drops invalid Base64", () => {
    expect(decodeOsc52("c;not base64!")).toBeNull();
    expect(decodeOsc52("c;a")).toBeNull();
    expect(decodeOsc52("c;aGVs;bG8=")).toBeNull();
  });

  it("drops unknown selection characters in Pc", () => {
    expect(decodeOsc52("x;aGVsbG8=")).toBeNull();
    expect(decodeOsc52("c8;aGVsbG8=")).toBeNull();
  });

  it("drops data without a separator", () => {
    expect(decodeOsc52("aGVsbG8=")).toBeNull();
    expect(decodeOsc52("")).toBeNull();
  });

  it("accepts exactly 1 MiB after decoding and drops one byte more", () => {
    expect(OSC52_MAX_BYTES).toBe(1_048_576);
    expect(decodeOsc52(`;${btoa("a".repeat(OSC52_MAX_BYTES))}`)).toHaveLength(OSC52_MAX_BYTES);
    expect(decodeOsc52(`;${btoa("a".repeat(OSC52_MAX_BYTES + 1))}`)).toBeNull();
  });
});

describe("clipboardKeyAction", () => {
  const ON: TerminalPrefs = { ...DEFAULT_TERMINAL_PREFS, ctrlCvClipboard: true };
  const OFF: TerminalPrefs = { ...DEFAULT_TERMINAL_PREFS, ctrlCvClipboard: false };

  function key(init: KeyboardEventInit & { key: string }, type = "keydown"): KeyboardEvent {
    return new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  }

  it("Ctrl+C copies only with a selection and only with the setting on", () => {
    expect(clipboardKeyAction(key({ key: "c", ctrlKey: true }), true, ON)).toBe("copy");
    expect(clipboardKeyAction(key({ key: "c", ctrlKey: true }), false, ON)).toBe("terminal");
    expect(clipboardKeyAction(key({ key: "c", ctrlKey: true }), true, OFF)).toBe("terminal");
  });

  it("Ctrl+C with Caps Lock (key \"C\") counts as Ctrl+C", () => {
    expect(clipboardKeyAction(key({ key: "C", ctrlKey: true }), true, ON)).toBe("copy");
  });

  it("Ctrl+V pastes natively; with the setting off the terminal gets it as ^V", () => {
    expect(clipboardKeyAction(key({ key: "v", ctrlKey: true }), false, ON)).toBe("paste-native");
    expect(clipboardKeyAction(key({ key: "v", ctrlKey: true }), false, OFF)).toBe("terminal");
  });

  it("Ctrl+Shift+C always copies, also without a selection and with the setting off", () => {
    for (const prefs of [ON, OFF]) {
      expect(clipboardKeyAction(key({ key: "C", ctrlKey: true, shiftKey: true }), true, prefs)).toBe("copy");
      expect(clipboardKeyAction(key({ key: "C", ctrlKey: true, shiftKey: true }), false, prefs)).toBe("copy");
    }
  });

  it("Ctrl+Shift+V and Shift+Insert always paste natively", () => {
    for (const prefs of [ON, OFF]) {
      expect(clipboardKeyAction(key({ key: "V", ctrlKey: true, shiftKey: true }), false, prefs)).toBe("paste-native");
      expect(clipboardKeyAction(key({ key: "Insert", shiftKey: true }), false, prefs)).toBe("paste-native");
    }
  });

  it("Ctrl+Insert always copies", () => {
    expect(clipboardKeyAction(key({ key: "Insert", ctrlKey: true }), true, OFF)).toBe("copy");
    expect(clipboardKeyAction(key({ key: "Insert", ctrlKey: true }), false, ON)).toBe("copy");
  });

  it("never intercepts Ctrl+Alt", () => {
    expect(clipboardKeyAction(key({ key: "c", ctrlKey: true, altKey: true }), true, ON)).toBe("terminal");
    expect(clipboardKeyAction(key({ key: "v", ctrlKey: true, altKey: true }), false, ON)).toBe("terminal");
    expect(clipboardKeyAction(key({ key: "C", ctrlKey: true, shiftKey: true, altKey: true }), true, ON)).toBe("terminal");
  });

  // On a German keyboard, @ (AltGr+Q), the euro sign and the brackets come
  // through AltGr. Windows reports AltGr as Ctrl+Alt; current Chromium clears
  // both flags and leaves only AltGraph. Both forms and the unassigned mixed
  // cases stay with the terminal.
  it("never intercepts AltGr, in any of its forms (Ctrl+Alt+Q -> @)", () => {
    const shapes: KeyboardEventInit[] = [
      { ctrlKey: true, altKey: true, modifierAltGraph: true },
      { modifierAltGraph: true },
      { ctrlKey: true, modifierAltGraph: true },
      { ctrlKey: true, shiftKey: true, modifierAltGraph: true },
    ];
    for (const shape of shapes) {
      for (const k of ["@", "q", "c", "v", "C", "V", "Insert"]) {
        const event = key({ key: k, ...shape });
        expect(event.getModifierState("AltGraph")).toBe(true);
        expect(clipboardKeyAction(event, true, ON), `${k} ${JSON.stringify(shape)}`).toBe("terminal");
      }
    }
  });

  it("with Meta (the Windows key) added, it is neither copy nor paste", () => {
    expect(clipboardKeyAction(key({ key: "c", ctrlKey: true, metaKey: true }), true, ON)).toBe("terminal");
    expect(clipboardKeyAction(key({ key: "v", ctrlKey: true, metaKey: true }), false, ON)).toBe("terminal");
  });

  it("only keydown decides; keyup and keypress always return \"terminal\"", () => {
    expect(clipboardKeyAction(key({ key: "c", ctrlKey: true }, "keyup"), true, ON)).toBe("terminal");
    expect(clipboardKeyAction(key({ key: "v", ctrlKey: true }, "keyup"), false, ON)).toBe("terminal");
    expect(clipboardKeyAction(key({ key: "C", ctrlKey: true, shiftKey: true }, "keyup"), true, ON)).toBe("terminal");
    expect(clipboardKeyAction(key({ key: "v", ctrlKey: true }, "keypress"), false, ON)).toBe("terminal");
  });

  it("other keys stay with the terminal", () => {
    expect(clipboardKeyAction(key({ key: "c" }), true, ON)).toBe("terminal");
    expect(clipboardKeyAction(key({ key: "Insert" }), true, ON)).toBe("terminal");
    expect(clipboardKeyAction(key({ key: "a", ctrlKey: true }), true, ON)).toBe("terminal");
    expect(clipboardKeyAction(key({ key: "F", ctrlKey: true, shiftKey: true }), true, ON)).toBe("terminal");
    expect(clipboardKeyAction(key({ key: "Insert", ctrlKey: true, shiftKey: true }), true, ON)).toBe("terminal");
  });
});
