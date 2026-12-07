import { describe, expect, it } from "vitest";
import { formatWaitTime } from "./waiting-lane";

describe("formatWaitTime (spec 2026-10-19 §7)", () => {
  it("now under a minute, minutes under an hour, else hours -- at the boundaries", () => {
    expect(formatWaitTime(0)).toBe("now");
    expect(formatWaitTime(59_999)).toBe("now");
    expect(formatWaitTime(60_000)).toBe("1m");
    expect(formatWaitTime(12 * 60_000 + 59_999)).toBe("12m");
    expect(formatWaitTime(3_600_000 - 1)).toBe("59m");
    expect(formatWaitTime(3_600_000)).toBe("1h");
    expect(formatWaitTime(2 * 3_600_000 + 59 * 60_000)).toBe("2h");
    expect(formatWaitTime(30 * 3_600_000)).toBe("30h");
  });

  it("a clock that jumps back gives now instead of a negative time", () => {
    expect(formatWaitTime(-5_000)).toBe("now");
  });
});
