// The terminal settings (UX spec §6.1, §6.3, §6.4, §6.7): module state like
// `theme.ts`. The state outlives the tests of the same file, so every test
// resets it to the defaults.

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TERMINAL_FONT_SIZE,
  DEFAULT_TERMINAL_PREFS,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  clampFontSize,
  onTerminalPrefsChanged,
  setTerminalPrefs,
  terminalPrefs,
} from "./terminal-prefs";

beforeEach(() => {
  setTerminalPrefs({ ...DEFAULT_TERMINAL_PREFS });
});

describe("terminalPrefs", () => {
  it("starts with the spec's defaults: Ctrl+C/V on, Copy on select off, right click opens the menu, font 13", () => {
    expect(DEFAULT_TERMINAL_PREFS).toEqual({
      ctrlCvClipboard: true,
      copyOnSelect: false,
      rightClick: "menu",
      fontSize: 13,
      screenReaderMode: false,
    });
    expect(terminalPrefs()).toEqual(DEFAULT_TERMINAL_PREFS);
  });

  it("applies a partial patch and keeps the other values", () => {
    setTerminalPrefs({ ctrlCvClipboard: false });
    expect(terminalPrefs()).toEqual({ ctrlCvClipboard: false, copyOnSelect: false, rightClick: "menu", fontSize: 13, screenReaderMode: false });

    setTerminalPrefs({ rightClick: "paste", copyOnSelect: true });
    expect(terminalPrefs()).toEqual({ ctrlCvClipboard: false, copyOnSelect: true, rightClick: "paste", fontSize: 13, screenReaderMode: false });

    setTerminalPrefs({ fontSize: 16 });
    expect(terminalPrefs()).toEqual({ ctrlCvClipboard: false, copyOnSelect: true, rightClick: "paste", fontSize: 16, screenReaderMode: false });
  });

  it("does not change the defaults", () => {
    setTerminalPrefs({ ctrlCvClipboard: false, rightClick: "paste", fontSize: 18 });
    expect(DEFAULT_TERMINAL_PREFS).toEqual({ ctrlCvClipboard: true, copyOnSelect: false, rightClick: "menu", fontSize: 13, screenReaderMode: false });
    expect(Object.isFrozen(DEFAULT_TERMINAL_PREFS)).toBe(true);
  });

  it("a field set to undefined in the patch counts as not set", () => {
    setTerminalPrefs({ ctrlCvClipboard: false, fontSize: 15 });
    setTerminalPrefs({ ctrlCvClipboard: undefined, copyOnSelect: true, fontSize: undefined });
    expect(terminalPrefs()).toEqual({ ctrlCvClipboard: false, copyOnSelect: true, rightClick: "menu", fontSize: 15, screenReaderMode: false });
  });

  // `ui_settings` refuses a fraction (an integer field in Rust), and every
  // writer -- wheel, keys, stepper -- calls `setTerminalPrefs`.
  it("clamps the font size to an integer from 10 to 20", () => {
    setTerminalPrefs({ fontSize: 25 });
    expect(terminalPrefs().fontSize).toBe(20);
    setTerminalPrefs({ fontSize: 3 });
    expect(terminalPrefs().fontSize).toBe(10);
    setTerminalPrefs({ fontSize: 13.6 });
    expect(terminalPrefs().fontSize).toBe(14);
  });
});

describe("clampFontSize (UX spec §6.7)", () => {
  it("limits and default as in settings.rs", () => {
    expect([DEFAULT_TERMINAL_FONT_SIZE, MIN_TERMINAL_FONT_SIZE, MAX_TERMINAL_FONT_SIZE]).toEqual([13, 10, 20]);
  });

  it.each([
    [13, 13],
    [10, 10],
    [20, 20],
    [9, 10],
    [21, 20],
    [-5, 10],
    [300, 20],
    [12.4, 12],
    [12.5, 13],
    [19.6, 20],
  ])("%s -> %s", (input, expected) => {
    expect(clampFontSize(input)).toBe(expected);
  });

  it("a value that is not finite falls back to the default 13", () => {
    expect(clampFontSize(Number.NaN)).toBe(13);
    expect(clampFontSize(Number.POSITIVE_INFINITY)).toBe(13);
  });
});

describe("onTerminalPrefsChanged", () => {
  it("reports each change with the new values and can be unsubscribed", () => {
    const listener = vi.fn();
    const unsubscribe = onTerminalPrefsChanged(listener);

    setTerminalPrefs({ copyOnSelect: true });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith({ ctrlCvClipboard: true, copyOnSelect: true, rightClick: "menu", fontSize: 13, screenReaderMode: false });

    setTerminalPrefs({ fontSize: 14 });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith({ ctrlCvClipboard: true, copyOnSelect: true, rightClick: "menu", fontSize: 14, screenReaderMode: false });

    unsubscribe();
    setTerminalPrefs({ copyOnSelect: false });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("reports nothing when the patch changes nothing", () => {
    const listener = vi.fn();
    const unsubscribe = onTerminalPrefsChanged(listener);
    try {
      setTerminalPrefs({ ctrlCvClipboard: true });
      setTerminalPrefs({});
      setTerminalPrefs({ fontSize: 13 });
      expect(listener).not.toHaveBeenCalled();

      // Equal to the current value once clamped: 9 becomes 10, which it is
      // already.
      setTerminalPrefs({ fontSize: 10 });
      listener.mockClear();
      setTerminalPrefs({ fontSize: 9 });
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });
});
