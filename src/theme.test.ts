import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACCENTS, applyTheme, BASES, currentTheme, isThemeId, normalizeTheme, onThemeApplied, readCachedTheme,
  THEME_STORAGE_KEY, THEMES, themeIdOf, themeParts,
} from "./theme";

afterEach(() => {
  applyTheme("turquoise");
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("colour choice: ids (colour spec 2026-09-14 §4)", () => {
  it("42 ids from 7 accents and 6 base tones; the two UI v2 combinations keep the names turquoise and slate", () => {
    expect(BASES).toEqual(["graphite", "slate", "midnight", "mocha", "plum", "pine"]);
    expect(THEMES).toHaveLength(42);
    expect(new Set(THEMES).size).toBe(42);
    expect(themeIdOf("turquoise", "graphite")).toBe("turquoise");
    expect(themeIdOf("blue", "slate")).toBe("slate");
    expect(themeIdOf("turquoise", "slate")).toBe("turquoise-slate");
    expect(themeIdOf("blue", "graphite")).toBe("blue-graphite");
    expect(themeIdOf("red", "graphite")).toBe("red-graphite");
  });

  it("themeParts reverses themeIdOf for every combination", () => {
    for (const accent of ACCENTS) {
      for (const base of BASES) {
        expect(themeParts(themeIdOf(accent, base))).toEqual({ accent, base });
      }
    }
  });

  it("the long forms of the old combinations are not valid ids", () => {
    expect(isThemeId("turquoise-graphite")).toBe(false);
    expect(isThemeId("blue-slate")).toBe(false);
    expect(isThemeId("violet-slate")).toBe(true);
  });

  // `themeParts` splits the id at the hyphen: a base tone with a hyphen in its
  // name would fall apart there.
  it("every base tone and every accent is named with one word without a hyphen", () => {
    for (const id of [...ACCENTS, ...BASES]) expect(id, id).toMatch(/^[a-z]+$/);
    expect(isThemeId("turquoise-midnight")).toBe(true);
    expect(isThemeId("blue-mocha")).toBe(true);
    expect(themeParts("green-pine")).toEqual({ accent: "green", base: "pine" });
    expect(themeParts("pink-plum")).toEqual({ accent: "pink", base: "plum" });
  });
});

describe("theme (colour spec §4-5, UI v2 spec §12.2, §12.5)", () => {
  it("applyTheme sets data-accent and data-base, stores the id locally and calls the callback", () => {
    const cb = vi.fn();
    const off = onThemeApplied(cb);
    applyTheme("red-slate");
    expect(document.documentElement.dataset.accent).toBe("red");
    expect(document.documentElement.dataset.base).toBe("slate");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("red-slate");
    expect(cb).toHaveBeenCalledWith("red-slate");
    expect(currentTheme()).toBe("red-slate");
    off();
    applyTheme("turquoise");
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("slate is blue on slate, turquoise is turquoise on graphite; there is no data-theme", () => {
    applyTheme("slate");
    expect(document.documentElement.dataset.accent).toBe("blue");
    expect(document.documentElement.dataset.base).toBe("slate");
    applyTheme("turquoise");
    expect(document.documentElement.dataset.accent).toBe("turquoise");
    expect(document.documentElement.dataset.base).toBe("graphite");
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("turquoise");
  });

  it("normalizeTheme: unknown → turquoise with a warning; empty → turquoise without one", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(normalizeTheme("x")).toBe("turquoise");
    expect(normalizeTheme("blue-slate")).toBe("turquoise");
    expect(warn).toHaveBeenCalledTimes(2);
    expect(normalizeTheme(undefined)).toBe("turquoise");
    expect(normalizeTheme(null)).toBe("turquoise");
    expect(normalizeTheme("")).toBe("turquoise");
    expect(warn).toHaveBeenCalledTimes(2);
    expect(normalizeTheme("slate")).toBe("slate");
    expect(normalizeTheme("orange-graphite")).toBe("orange-graphite");
  });

  it("readCachedTheme reads localStorage, normalizes and falls back to turquoise on errors", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "slate");
    expect(readCachedTheme()).toBe("slate");
    localStorage.setItem(THEME_STORAGE_KEY, "pink-slate");
    expect(readCachedTheme()).toBe("pink-slate");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    localStorage.setItem(THEME_STORAGE_KEY, "nope");
    expect(readCachedTheme()).toBe("turquoise");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    expect(readCachedTheme()).toBe("turquoise");
  });
});
