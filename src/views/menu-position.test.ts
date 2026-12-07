import { describe, expect, it } from "vitest";
import { computeMenuPosition } from "./menu-position";

describe("computeMenuPosition", () => {
  it("places the menu below the anchor when it fits", () => {
    const p = computeMenuPosition({ left: 40, top: 100, bottom: 124 }, 90, 800);
    expect(p).toEqual({ left: 40, top: 124, openUpward: false });
  });

  it("opens upward when it no longer fits below", () => {
    // 700 + 90 = 790 <= 800 would still fit; 760 + 90 = 850 does not.
    const p = computeMenuPosition({ left: 40, top: 736, bottom: 760 }, 90, 800);
    expect(p).toEqual({ left: 40, top: 646, openUpward: true });
  });

  it("stays below when it fits EXACTLY", () => {
    // The boundary belongs below -- otherwise a menu that ends exactly flush
    // would open upward for no reason.
    const p = computeMenuPosition({ left: 0, top: 686, bottom: 710 }, 90, 800);
    expect(p.openUpward).toBe(false);
    expect(p.top).toBe(710);
  });
});
