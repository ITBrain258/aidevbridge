import { describe, expect, it } from "vitest";
import { ICON_NAMES, icon } from "./icons";

describe("icons (UI v2 spec §13.1)", () => {
  // The set of UI v2 spec §13.1 and the icons later screens added; the header
  // of `icons.ts` names where each of those is used.
  it("knows exactly the 25 names", () => {
    expect([...ICON_NAMES].sort()).toEqual([
      "case-sensitive", "check", "chevron-down", "chevron-right", "chevron-up", "copy",
      "folder", "folder-plus", "house", "inbox",
      "key-round", "lock", "maximize-2", "menu", "minimize-2", "panel-left-close", "panel-left-open",
      "plus", "refresh-cw", "search", "settings", "terminal", "trash-2", "triangle-alert", "x",
    ]);
  });

  it("returns a decorative SVG in currentColor, stroke width 1.75, with a size", () => {
    const svg = icon("plus");
    expect(svg.tagName.toLowerCase()).toBe("svg");
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.getAttribute("focusable")).toBe("false");
    expect(svg.getAttribute("stroke")).toBe("currentColor");
    expect(svg.getAttribute("stroke-width")).toBe("1.75");
    expect(svg.getAttribute("fill")).toBe("none");
    expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg.getAttribute("width")).toBe("16");
    expect(svg.getAttribute("height")).toBe("16");
    expect(icon("x", 12).getAttribute("height")).toBe("12");
    expect(svg.classList.contains("ab-icon")).toBe(true);
  });

  it("has drawing content for every name and returns a new element on every call", () => {
    for (const name of ICON_NAMES) expect(icon(name).childElementCount, name).toBeGreaterThan(0);
    expect(icon("check")).not.toBe(icon("check"));
  });
});
