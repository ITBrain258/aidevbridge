import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACCENTS, applyTheme, BASES, currentTheme, DEFAULT_ACCENT, hasThemeAccent, isThemeId, normalizeTheme,
  onThemeApplied, readCachedTheme, THEME_STORAGE_KEY, THEMES, themeIdOf, themeParts, themeWithBase,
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

describe("themes with an accent of their own (appearance spec 2026-12-14 §3)", () => {
  it("every theme brings an accent; Graphite and Slate bring the two of UI v2", () => {
    expect(DEFAULT_ACCENT).toEqual({
      graphite: "turquoise",
      slate: "blue",
      midnight: "violet",
      mocha: "orange",
      plum: "pink",
      pine: "turquoise",
    });
    // The two ids of UI v2 are themes with their own accent.
    expect(themeIdOf(DEFAULT_ACCENT.graphite, "graphite")).toBe("turquoise");
    expect(themeIdOf(DEFAULT_ACCENT.slate, "slate")).toBe("slate");
  });

  it("hasThemeAccent holds for exactly one accent per base", () => {
    for (const base of BASES) {
      const own = ACCENTS.filter((accent) => hasThemeAccent(themeIdOf(accent, base)));
      expect(own, base).toEqual([DEFAULT_ACCENT[base]]);
    }
  });

  it("while the accent follows, a change of the theme takes the theme's own accent along", () => {
    expect(themeWithBase("turquoise", "mocha", true)).toBe("orange-mocha");
    expect(themeWithBase("orange-mocha", "slate", true)).toBe("slate");
    expect(themeWithBase("slate", "graphite", true)).toBe("turquoise");
    expect(themeWithBase("pink-plum", "pine", true)).toBe("turquoise-pine");
    // Graphite and Pine bring the same accent.
    expect(themeWithBase("turquoise-pine", "graphite", true)).toBe("turquoise");
  });

  it("an accent the user picked stays through a change of the theme", () => {
    expect(themeWithBase("red-graphite", "plum", false)).toBe("red-plum");
    expect(themeWithBase("violet-mocha", "pine", false)).toBe("violet-pine");
    expect(themeWithBase("green-pine", "slate", false)).toBe("green-slate");
  });

  // The id alone cannot say whether an accent was picked once it equals the
  // theme's own, so the caller says it: a picked accent passes such a theme
  // unchanged.
  it("a picked accent stays on a theme whose own accent it is, and beyond it", () => {
    const onMidnight = themeWithBase("violet-graphite", "midnight", false);
    expect(onMidnight).toBe("violet-midnight");
    expect(themeWithBase(onMidnight, "mocha", false)).toBe("violet-mocha");
    // Read from the id alone, the same pair follows the theme.
    expect(hasThemeAccent(onMidnight)).toBe(true);
    expect(themeWithBase(onMidnight, "mocha", hasThemeAccent(onMidnight))).toBe("orange-mocha");
  });

  it("the same theme again changes nothing, following or not", () => {
    for (const id of THEMES) {
      expect(themeWithBase(id, themeParts(id).base, hasThemeAccent(id)), id).toBe(id);
      expect(themeWithBase(id, themeParts(id).base, false), id).toBe(id);
    }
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
