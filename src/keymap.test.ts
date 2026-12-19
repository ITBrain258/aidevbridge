// Tests for `src/keymap.ts`: pure logic, no mock needed -- jsdom provides a
// real `KeyboardEvent`.

import { describe, expect, it } from "vitest";
import {
  DEFAULT_KEYMAP,
  PLAIN_CTRL_KEYS,
  SHIFT_ENTER_SEQUENCE,
  eventBinding,
  fontSizeKeyChange,
  isAppChord,
  isPlainCtrlAppKey,
  isShiftEnter,
  matchAction,
} from "./keymap";

function key(
  init: Partial<KeyboardEventInit> & { key: string },
  type: "keydown" | "keyup" = "keydown",
): KeyboardEvent {
  return new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
}

/** A real key press for a binding from `DEFAULT_KEYMAP`, as a browser with
 * the US layout sends it: a digit with Shift carries its symbol in `key` ("!"
 * for 1) and the digit only in `code`, letters with Shift are upper case, and
 * arrow and page keys have their DOM names. */
function pressFor(binding: string): KeyboardEvent {
  const parts = binding.split("+");
  const name = parts[parts.length - 1];
  const ctrlKey = parts.includes("Ctrl");
  const shiftKey = parts.includes("Shift");
  const arrows: Record<string, string> = { Up: "ArrowUp", Down: "ArrowDown", Left: "ArrowLeft", Right: "ArrowRight" };
  if (/^[1-9]$/.test(name)) {
    const shifted = "!@#$%^&*("[Number(name) - 1];
    return key({ key: shiftKey ? shifted : name, code: `Digit${name}`, ctrlKey, shiftKey });
  }
  if (/^[A-Z]$/.test(name)) return key({ key: shiftKey ? name : name.toLowerCase(), ctrlKey, shiftKey });
  return key({ key: arrows[name] ?? name, ctrlKey, shiftKey });
}

describe("DEFAULT_KEYMAP", () => {
  it("assigns no binding twice", () => {
    // The values are written in canonical form, so an exact comparison is
    // enough.
    const values = Object.values(DEFAULT_KEYMAP);
    expect(new Set(values).size).toBe(values.length);
  });

  // A binding that belongs to the terminal would never reach the app; it would
  // be dead.
  it("every binding belongs to the app and triggers its action", () => {
    for (const [action, binding] of Object.entries(DEFAULT_KEYMAP)) {
      const event = pressFor(binding);
      expect(isAppChord(event) || isPlainCtrlAppKey(event), binding).toBe(true);
      expect(matchAction(event), binding).toBe(action);
    }
  });

  // A table may write keys differently from how a key press reports them:
  // case, the order of the modifiers and "ArrowUp" instead of "Up" change
  // nothing (`canonicalize`).
  it("normalizes how a binding is written", () => {
    const written = {
      "session.prev": "shift+CTRL+ArrowUp",
      "search.local": "ctrl+shift+f",
      "settings.open": " Ctrl + , ",
    };
    expect(matchAction(pressFor("Ctrl+Shift+Up"), written)).toBe("session.prev");
    expect(matchAction(pressFor("Ctrl+Shift+F"), written)).toBe("search.local");
    expect(matchAction(pressFor("Ctrl+,"), written)).toBe("settings.open");
    expect(matchAction(pressFor("Ctrl+Shift+Down"), written)).toBeNull();
  });

  // The list is narrow on purpose; each neighbour (`Ctrl+1`, `Ctrl+.`,
  // `Ctrl+9`, `Ctrl+/` ...) would need a reason of its own.
  it("the exception for Ctrl alone covers exactly four keys", () => {
    expect(PLAIN_CTRL_KEYS).toEqual([",", "=", "-", "0"]);
    for (let code = "!".charCodeAt(0); code <= "~".charCodeAt(0); code++) {
      const k = String.fromCharCode(code);
      expect(isPlainCtrlAppKey(key({ key: k, ctrlKey: true })), `Ctrl+${k}`).toBe([",", "=", "-", "0"].includes(k));
    }
  });
});

describe("eventBinding", () => {
  it("turns a Ctrl+Shift+N KeyboardEvent into 'Ctrl+Shift+N'", () => {
    expect(eventBinding(key({ key: "n", ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+N");
  });

  it("turns arrow keys into 'Up'/'Down' (as the spec writes them)", () => {
    expect(eventBinding(key({ key: "ArrowUp", ctrlKey: true, shiftKey: true }))).toBe(
      "Ctrl+Shift+Up",
    );
    expect(eventBinding(key({ key: "ArrowDown", ctrlKey: true, shiftKey: true }))).toBe(
      "Ctrl+Shift+Down",
    );
  });
});

describe("isAppChord: the boundary the terminal's key event handler enforces", () => {
  it("is false for the classic terminal keys -- they go to the terminal raw", () => {
    expect(isAppChord(key({ key: "c", ctrlKey: true }))).toBe(false); // Ctrl+C: interrupt
    expect(isAppChord(key({ key: "v", ctrlKey: true }))).toBe(false); // Ctrl+V: often paste in a terminal
    expect(isAppChord(key({ key: "a", ctrlKey: true }))).toBe(false); // Ctrl+A: start of line (readline)
    expect(isAppChord(key({ key: "b", altKey: true }))).toBe(false); // Alt+B: back one word (readline)
  });

  it("is true for EVERY Ctrl+Shift chord, even an unbound one", () => {
    expect(isAppChord(key({ key: "f", ctrlKey: true, shiftKey: true }))).toBe(true);
    // "Z" is bound to no action in DEFAULT_KEYMAP -- the chord still belongs
    // to the app, not to the terminal (see the comment in keymap.ts).
    expect(isAppChord(key({ key: "z", ctrlKey: true, shiftKey: true }))).toBe(true);
  });

  it("is false when Alt or Meta is also pressed -- the boundary requires EXACTLY Ctrl+Shift", () => {
    // If the check were only `ctrlKey && shiftKey`, it would return `true`
    // for a physical Ctrl+Alt+Shift+F press (three modifiers at once, no AltGr
    // needed), so `preventDefault()` would fire, while `matchAction` returns
    // `null` ("Ctrl+Alt+Shift+F" is bound to no action) -- the character
    // would be lost (terminal.test.ts has the end-to-end version through
    // `attachCustomKeyEventHandler`).
    expect(isAppChord(key({ key: "f", ctrlKey: true, shiftKey: true, altKey: true }))).toBe(false);
    expect(isAppChord(key({ key: "f", ctrlKey: true, shiftKey: true, metaKey: true }))).toBe(false);
  });

  describe("AltGr (Windows): getModifierState('AltGraph')", () => {
    // On Windows the keyboard driver has always synthesized AltGr as Left
    // Ctrl + Right Alt. Chromium passed that on in ctrlKey/altKey until about
    // 2018; since then it follows the UI Events spec: for printable characters
    // made with AltGr, ctrlKey/altKey are CLEARED and only
    // `getModifierState("AltGraph")` stays true. WebView2 is based on
    // Chromium, so the OLD behaviour (the case below) is probably no longer
    // seen on the target system -- not checked, as no real WebView2 runs here.

    it("old Chromium behaviour (<2018): ctrlKey=true, altKey=true, shiftKey=true, AltGraph=true -> no app chord", () => {
      const event = key({
        key: "†",
        ctrlKey: true,
        altKey: true,
        shiftKey: true,
        // jsdom accepts `modifierAltGraph` in `KeyboardEventInit` (part of the
        // standard `EventModifierInit` dictionary) and reflects it in
        // `getModifierState("AltGraph")`. The "undocumented edge case" below
        // and the AltGraph cases of `isPlainCtrlAppKey` and
        // `fontSizeKeyChange` depend on it.
        modifierAltGraph: true,
      });
      expect(isAppChord(event)).toBe(false);
    });

    it("current Chromium behaviour: ctrlKey=false, altKey=false, shiftKey=true, AltGraph=true -> no app chord", () => {
      // Already excluded by the missing ctrlKey -- this test only records
      // that the CURRENT, documented behaviour does not regress, not that the
      // AltGraph check HAS to apply here.
      const event = key({
        key: "†",
        ctrlKey: false,
        altKey: false,
        shiftKey: true,
        modifierAltGraph: true,
      });
      expect(isAppChord(event)).toBe(false);
    });

    it("undocumented edge case: ctrlKey=true, altKey=false, shiftKey=true, AltGraph=true -> no app chord", () => {
      // Neither the old nor the current documented Chromium behaviour
      // produces exactly this combination -- not an observed case, only a
      // hardening test for the explicit `getModifierState("AltGraph")` branch
      // in `isAppChord`: WITHOUT it, the plain modifier check (ctrl && shift
      // && !alt && !meta) would wrongly let this combination through as an
      // app chord, because `altKey` is already `false` here.
      const event = key({
        key: "f",
        ctrlKey: true,
        altKey: false,
        shiftKey: true,
        modifierAltGraph: true,
      });
      expect(isAppChord(event)).toBe(false);
    });

    it("AltGr without Shift -- never a candidate for an app chord", () => {
      const event = key({
        key: "e",
        ctrlKey: true,
        altKey: true,
        shiftKey: false,
        modifierAltGraph: true,
      });
      expect(isAppChord(event)).toBe(false);
    });
  });
});

describe("matchAction", () => {
  it("finds the action for a bound chord", () => {
    expect(matchAction(key({ key: "f", ctrlKey: true, shiftKey: true }))).toBe("search.local");
    expect(matchAction(key({ key: "n", ctrlKey: true, shiftKey: true }))).toBe("session.new");
    expect(matchAction(key({ key: "ArrowDown", ctrlKey: true, shiftKey: true }))).toBe(
      "session.next",
    );
  });

  it("returns null for an unbound chord", () => {
    expect(matchAction(key({ key: "z", ctrlKey: true, shiftKey: true }))).toBeNull();
  });

  it("finds session.nextWaiting on Ctrl+Shift+A", () => {
    expect(matchAction(key({ key: "a", ctrlKey: true, shiftKey: true }))).toBe("session.nextWaiting");
  });

  it("finds tile.maximize and the sidebar actions; Ctrl+Shift+G is unbound (spec 2026-10-19 §4.7)", () => {
    expect(matchAction(key({ key: "m", ctrlKey: true, shiftKey: true }))).toBe("tile.maximize");
    expect(matchAction(key({ key: "g", ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(matchAction(key({ key: "b", ctrlKey: true, shiftKey: true }))).toBe("sidebar.toggle");
    expect(matchAction(key({ key: "e", ctrlKey: true, shiftKey: true }))).toBe("sidebar.focus");
  });

  it("Ctrl+Shift+Page Up/Down move the tile (spec 2026-10-19 §5.4)", () => {
    expect(matchAction(key({ key: "PageUp", ctrlKey: true, shiftKey: true }))).toBe("tile.moveEarlier");
    expect(matchAction(key({ key: "PageDown", ctrlKey: true, shiftKey: true }))).toBe("tile.moveLater");
  });

  it("finds the session.select.N chords", () => {
    expect(matchAction(key({ key: "3", ctrlKey: true, shiftKey: true }))).toBe("session.select.3");
    expect(matchAction(key({ key: "9", ctrlKey: true, shiftKey: true }))).toBe("session.select.9");
  });

  it.each([
    ["German", "!\"§$%&/()"],
    ["US", "!@#$%^&*("],
  ])("selects sessions 1..9 with the real shifted characters of the %s layout", (_layout, shifted) => {
    for (let index = 0; index < shifted.length; index++) {
      expect(matchAction(key({
        key: shifted[index],
        code: `Digit${index + 1}`,
        ctrlKey: true,
        shiftKey: true,
      }))).toBe(`session.select.${index + 1}`);
    }
  });

  it("leaves shifted characters without an app chord, and AltGr, to the terminal", () => {
    const shifted = key({ key: "!", code: "Digit1", shiftKey: true });
    const altGr = key({
      key: "{", code: "Digit7", ctrlKey: true, altKey: true,
      shiftKey: true, modifierAltGraph: true,
    });
    expect(eventBinding(shifted)).toBe("Shift+!");
    expect(matchAction(shifted)).toBeNull();
    expect(isAppChord(shifted)).toBe(false);
    expect(matchAction(altGr)).toBeNull();
    expect(isAppChord(altGr)).toBe(false);
  });

  it("keeps the letter of the layout and does not take numpad navigation as a session choice", () => {
    expect(matchAction(key({
      key: "n", code: "KeyB", ctrlKey: true, shiftKey: true,
    }))).toBe("session.new");
    expect(matchAction(key({
      key: "End", code: "Numpad1", ctrlKey: true, shiftKey: true,
    }))).toBeNull();
  });

  it("returns null for a plain terminal shortcut", () => {
    expect(matchAction(key({ key: "c", ctrlKey: true }))).toBeNull();
  });

  // AltGr is excluded by `isPlainCtrlAppKey` before `matchAction` is asked
  // (as `isAppChord` does for the Ctrl+Shift chords).
  it("finds settings.open on Ctrl+, (UX spec §8.3), not with Shift or Alt", () => {
    expect(DEFAULT_KEYMAP["settings.open"]).toBe("Ctrl+,");
    expect(matchAction(key({ key: ",", code: "Comma", ctrlKey: true }))).toBe("settings.open");
    expect(matchAction(key({ key: ",", ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(matchAction(key({ key: ",", ctrlKey: true, altKey: true }))).toBeNull();
  });

  // UX spec §7.5, §8.3: Quick open is an ordinary Ctrl+Shift chord and needs
  // no exception -- Ctrl+P alone stays with the terminal.
  it("finds quickOpen on Ctrl+Shift+P, not on Ctrl+P", () => {
    expect(DEFAULT_KEYMAP.quickOpen).toBe("Ctrl+Shift+P");
    expect(matchAction(key({ key: "P", code: "KeyP", ctrlKey: true, shiftKey: true }))).toBe("quickOpen");
    expect(matchAction(key({ key: "p", code: "KeyP", ctrlKey: true }))).toBeNull();
  });

  it("the font size is not in the table: Ctrl+= has no action", () => {
    expect(matchAction(key({ key: "=", ctrlKey: true }))).toBeNull();
    expect(matchAction(key({ key: "0", code: "Digit0", ctrlKey: true }))).toBeNull();
  });

  it("returns null when a binding table carries an unknown action name (a typo)", () => {
    // `matchAction` takes any `Record<string, string>` as its table, so a
    // typo in the action name itself ("sesion.new" for "session.new") is no
    // type error. It returns `null` at run time instead of passing an unknown
    // string off as a valid `KeymapAction`. The real guard against typos is
    // the NARROWER return type (`KeymapAction | null`, not `string | null`): a
    // `case "sesion.new":` in the `switch` of `terminal.ts` is a compile error
    // (TS2678), not just a branch that is never reached.
    expect(
      matchAction(key({ key: "n", ctrlKey: true, shiftKey: true }), {
        "sesion.new": "Ctrl+Shift+N",
      }),
    ).toBeNull();
  });
});

// UX spec §8.3: the exception list `PLAIN_CTRL_KEYS`, applied to a real event.
// With it, `keyboard.ts` and `terminal.ts` take Ctrl+, as a key of the app;
// AltGr and Ctrl+Alt are excluded.
describe("isPlainCtrlAppKey", () => {
  it.each([",", "=", "-", "0"])("is true for Ctrl+%s", (k) => {
    expect(isPlainCtrlAppKey(key({ key: k, ctrlKey: true }))).toBe(true);
  });

  it("is false with Shift, Alt, Meta or AltGr", () => {
    expect(isPlainCtrlAppKey(key({ key: ",", ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(isPlainCtrlAppKey(key({ key: "0", ctrlKey: true, altKey: true }))).toBe(false);
    expect(isPlainCtrlAppKey(key({ key: "0", ctrlKey: true, metaKey: true }))).toBe(false);
    expect(isPlainCtrlAppKey(key({ key: "0", ctrlKey: true, modifierAltGraph: true }))).toBe(false);
  });

  it("is false for other keys and without Ctrl", () => {
    expect(isPlainCtrlAppKey(key({ key: "a", ctrlKey: true }))).toBe(false);
    expect(isPlainCtrlAppKey(key({ key: "+", ctrlKey: true }))).toBe(false);
    expect(isPlainCtrlAppKey(key({ key: "1", ctrlKey: true }))).toBe(false);
    expect(isPlainCtrlAppKey(key({ key: "," }))).toBe(false);
  });
});

// UX spec §6.7: the font size keys are outside the table because they need
// aliases. `event.key` decides, so that the US and the German layout both
// work; Shift does not count (US: `+` is Shift+=).
describe("fontSizeKeyChange", () => {
  it.each([
    ["Ctrl+=", { key: "=", code: "Equal", ctrlKey: true }, "larger"],
    ["Ctrl++ (German layout)", { key: "+", code: "BracketRight", ctrlKey: true }, "larger"],
    ["Ctrl++ (US, with Shift)", { key: "+", code: "Equal", ctrlKey: true, shiftKey: true }, "larger"],
    ["Ctrl+Num+", { key: "+", code: "NumpadAdd", ctrlKey: true }, "larger"],
    ["Ctrl+-", { key: "-", code: "Minus", ctrlKey: true }, "smaller"],
    ["Ctrl+Num-", { key: "-", code: "NumpadSubtract", ctrlKey: true }, "smaller"],
    ["Ctrl+0", { key: "0", code: "Digit0", ctrlKey: true }, "reset"],
    ["Ctrl+Num0", { key: "0", code: "Numpad0", ctrlKey: true }, "reset"],
  ] as const)("%s -> %s", (_name, init, change) => {
    expect(fontSizeKeyChange(key(init))).toBe(change);
  });

  // On a German keyboard AltGr+0 is `}`, and Ctrl+Alt is AltGr there.
  it.each([
    ["Ctrl+Alt+0", { key: "0", code: "Digit0", ctrlKey: true, altKey: true }],
    ["AltGr+0 (Ctrl+Alt with AltGraph)", { key: "}", code: "Digit0", ctrlKey: true, altKey: true, modifierAltGraph: true }],
    ["Ctrl+0 with AltGraph", { key: "0", code: "Digit0", ctrlKey: true, modifierAltGraph: true }],
    ["Ctrl+Meta+0", { key: "0", code: "Digit0", ctrlKey: true, metaKey: true }],
    ["0 without Ctrl", { key: "0", code: "Digit0" }],
    ["= without Ctrl", { key: "=", code: "Equal" }],
    // Without NumLock, Num0 reports `Insert`: Ctrl+Insert copies (UX spec §6.1).
    ["Ctrl+Num0 without NumLock", { key: "Insert", code: "Numpad0", ctrlKey: true }],
    ["Ctrl+1", { key: "1", code: "Digit1", ctrlKey: true }],
  ] as const)("%s is not a font size key", (_name, init) => {
    expect(fontSizeKeyChange(key(init))).toBeNull();
  });
});

describe("isShiftEnter (UX spec §6.1, addendum of 2026-12-19)", () => {
  it("is ESC CR, the sequence Claude Code's /terminal-setup binds", () => {
    expect(SHIFT_ENTER_SEQUENCE).toBe("\x1b\r");
  });

  it.each([
    ["Shift+Enter", { key: "Enter", code: "Enter", shiftKey: true }],
    ["Shift+Num Enter", { key: "Enter", code: "NumpadEnter", shiftKey: true }],
  ] as [string, KeyboardEventInit & { key: string }][])("takes %s", (_name, init) => {
    expect(isShiftEnter(key(init))).toBe(true);
  });

  it.each([
    ["Enter", { key: "Enter", code: "Enter" }],
    ["Ctrl+Shift+Enter", { key: "Enter", code: "Enter", shiftKey: true, ctrlKey: true }],
    ["Alt+Shift+Enter", { key: "Enter", code: "Enter", shiftKey: true, altKey: true }],
    ["Meta+Shift+Enter", { key: "Enter", code: "Enter", shiftKey: true, metaKey: true }],
    ["AltGr+Shift+Enter", { key: "Enter", code: "Enter", shiftKey: true, modifierAltGraph: true }],
    ["Shift+Enter in a composition", { key: "Enter", code: "Enter", shiftKey: true, isComposing: true }],
    ["Shift+A", { key: "A", code: "KeyA", shiftKey: true }],
  ] as [string, KeyboardEventInit & { key: string }][])("leaves %s alone", (_name, init) => {
    expect(isShiftEnter(key(init))).toBe(false);
  });
});
