// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearModifiers,
  consumeModifiers,
  ctrlChar,
  keySequence,
  latchedModifiers,
  onModifiersChanged,
  takeKeySequence,
  toggleModifier,
  TOUCH_KEYS,
} from "./touch-keys";

const NONE = { ctrl: false, alt: false };

afterEach(() => clearModifiers());

describe("keySequence", () => {
  it("sends arrows as CSI, and as SS3 in application cursor mode", () => {
    expect(keySequence("up", NONE, false)).toBe("\x1b[A");
    expect(keySequence("left", NONE, false)).toBe("\x1b[D");
    expect(keySequence("up", NONE, true)).toBe("\x1bOA");
    expect(keySequence("home", NONE, false)).toBe("\x1b[H");
    expect(keySequence("end", NONE, true)).toBe("\x1bOF");
  });

  it("encodes modifiers on arrows and Page Up/Down the xterm way", () => {
    expect(keySequence("right", { ctrl: true, alt: false }, true)).toBe("\x1b[1;5C");
    expect(keySequence("left", { ctrl: false, alt: true }, false)).toBe("\x1b[1;3D");
    expect(keySequence("up", { ctrl: true, alt: true }, false)).toBe("\x1b[1;7A");
    expect(keySequence("pageUp", NONE, false)).toBe("\x1b[5~");
    expect(keySequence("pageDown", { ctrl: true, alt: false }, false)).toBe("\x1b[6;5~");
  });

  it("sends Esc, Tab and the characters; Ctrl and Alt themselves send nothing", () => {
    expect(keySequence("esc", NONE, false)).toBe("\x1b");
    expect(keySequence("tab", NONE, false)).toBe("\t");
    expect(keySequence("pipe", NONE, false)).toBe("|");
    expect(keySequence("tilde", NONE, false)).toBe("~");
    expect(keySequence("slash", { ctrl: false, alt: true }, false)).toBe("\x1b/");
    expect(keySequence("ctrl", NONE, false)).toBe("");
    expect(keySequence("alt", NONE, false)).toBe("");
  });

  it("has a label and a unique id for every key of the bar", () => {
    const ids = TOUCH_KEYS.map((key) => key.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const key of TOUCH_KEYS) expect(key.label.length).toBeGreaterThan(0);
  });
});

describe("ctrlChar", () => {
  it("turns letters and @[\\]^_ into control characters", () => {
    expect(ctrlChar("c")).toBe("\x03");
    expect(ctrlChar("C")).toBe("\x03");
    expect(ctrlChar("a")).toBe("\x01");
    expect(ctrlChar("@")).toBe("\x00");
    expect(ctrlChar("[")).toBe("\x1b");
    expect(ctrlChar("_")).toBe("\x1f");
    expect(ctrlChar(" ")).toBe("\x00");
    expect(ctrlChar("?")).toBe("\x7f");
    expect(ctrlChar("/")).toBe("\x1f");
  });

  // `toUpperCase` turns some characters outside ASCII into ASCII letters
  // (U+00DF into `SS`, and so ^S, which is XOFF).
  it("leaves characters outside ASCII alone, even when their upper case is ASCII", () => {
    expect(ctrlChar("ß")).toBeNull();
    expect(ctrlChar("ǰ")).toBeNull();
    expect(ctrlChar("ﬁ")).toBeNull();
  });

  it("leaves everything else without Ctrl", () => {
    expect(ctrlChar("1")).toBeNull();
    expect(ctrlChar("ä")).toBeNull();
    expect(ctrlChar("ab")).toBeNull();
  });
});

describe("latch for Ctrl and Alt", () => {
  it("applies to exactly one typed input and then drops", () => {
    toggleModifier("ctrl");
    expect(consumeModifiers("c")).toBe("\x03");
    expect(latchedModifiers()).toEqual(NONE);
    expect(consumeModifiers("c")).toBe("c");
  });

  it("acts only on the first character of an input of several", () => {
    toggleModifier("alt");
    expect(consumeModifiers("bc")).toBe("\x1bbc");
  });

  it("leaves escape sequences unchanged and keeps the latch", () => {
    toggleModifier("ctrl");
    expect(consumeModifiers("\x1b[0n")).toBe("\x1b[0n");
    expect(latchedModifiers().ctrl).toBe(true);
  });

  it("goes to the next key of the bar and is released there", () => {
    expect(takeKeySequence("ctrl", false)).toBeNull();
    expect(latchedModifiers().ctrl).toBe(true);
    expect(takeKeySequence("left", false)).toBe("\x1b[1;5D");
    expect(latchedModifiers()).toEqual(NONE);
  });

  it("a second tap releases the modifier", () => {
    takeKeySequence("alt", false);
    takeKeySequence("alt", false);
    expect(latchedModifiers()).toEqual(NONE);
  });

  it("reports every change until unsubscribed", () => {
    const listener = vi.fn();
    const off = onModifiersChanged(listener);
    toggleModifier("ctrl");
    consumeModifiers("x");
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    toggleModifier("alt");
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
