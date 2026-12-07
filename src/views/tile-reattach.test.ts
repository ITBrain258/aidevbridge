import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REATTACH_DELAYS_MS,
  REATTACH_STABLE_MS,
  createTileReattach,
  type TileReattach,
} from "./tile-reattach";

describe("createTileReattach (UX spec §5.5)", () => {
  let attach: ReturnType<typeof vi.fn<() => void>>;
  let hidden: boolean;
  let visibleListeners: Set<() => void>;
  let reattach: TileReattach;

  beforeEach(() => {
    vi.useFakeTimers();
    attach = vi.fn();
    hidden = false;
    visibleListeners = new Set();
    reattach = createTileReattach({
      attach,
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      isHidden: () => hidden,
      onVisible: (callback) => {
        visibleListeners.add(callback);
        return () => visibleListeners.delete(callback);
      },
    });
  });

  afterEach(() => {
    reattach.cancel();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  function becomeVisible(): void {
    hidden = false;
    for (const listener of [...visibleListeners]) listener();
  }

  it("exports the delays 0.5, 2 and 5 s", () => {
    expect(REATTACH_DELAYS_MS).toEqual([500, 2000, 5000]);
  });

  it("reattaches 500 ms after the loss and shows the notice until it has attached", () => {
    expect(reattach.lost()).toBe(true);
    expect(reattach.active).toBe(true);
    expect(reattach.attaching).toBe(false);
    vi.advanceTimersByTime(499);
    expect(attach).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(reattach.attaching).toBe(true);
    expect(reattach.active).toBe(true);
    reattach.opened();
    expect(reattach.active).toBe(false);
    expect(reattach.attaching).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(attach).toHaveBeenCalledTimes(1);
  });

  it("tries again after 2 s and 5 s and stops after the third failure", () => {
    reattach.lost();
    vi.advanceTimersByTime(500);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(reattach.failed()).toBe(true);
    expect(reattach.active).toBe(true);
    vi.advanceTimersByTime(1999);
    expect(attach).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(attach).toHaveBeenCalledTimes(2);
    expect(reattach.failed()).toBe(true);
    vi.advanceTimersByTime(4999);
    expect(attach).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(attach).toHaveBeenCalledTimes(3);
    expect(reattach.failed()).toBe(false);
    expect(reattach.active).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(attach).toHaveBeenCalledTimes(3);
  });

  it("with a hidden window, waits until it is visible and then tries at once", () => {
    hidden = true;
    reattach.lost();
    vi.advanceTimersByTime(60_000);
    expect(attach).not.toHaveBeenCalled();
    expect(reattach.active).toBe(true);
    becomeVisible();
    expect(attach).toHaveBeenCalledTimes(1);
    expect(visibleListeners.size).toBe(0);
  });

  it("unsubscribes from visibility on cancel", () => {
    hidden = true;
    reattach.lost();
    vi.advanceTimersByTime(500);
    expect(visibleListeners.size).toBe(1);
    reattach.cancel();
    expect(visibleListeners.size).toBe(0);
    expect(reattach.active).toBe(false);
    becomeVisible();
    expect(attach).not.toHaveBeenCalled();
  });

  it("tries nothing more after a cancel during the delay", () => {
    reattach.lost();
    vi.advanceTimersByTime(200);
    reattach.cancel();
    vi.advanceTimersByTime(60_000);
    expect(attach).not.toHaveBeenCalled();
  });

  it("continues the count after a loss shortly after attaching, instead of starting over", () => {
    reattach.lost();
    vi.advanceTimersByTime(500);
    reattach.opened();
    // The fresh channel dies again right away: the series goes on (2 s);
    // otherwise a tile that keeps dying would reattach endlessly.
    vi.advanceTimersByTime(REATTACH_STABLE_MS - 1);
    expect(reattach.lost()).toBe(true);
    vi.advanceTimersByTime(1999);
    expect(attach).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(attach).toHaveBeenCalledTimes(2);
    reattach.opened();
    reattach.lost();
    vi.advanceTimersByTime(5000);
    expect(attach).toHaveBeenCalledTimes(3);
    reattach.opened();
    // All three attempts are used up.
    expect(reattach.lost()).toBe(false);
    expect(reattach.active).toBe(false);
  });

  it("starts at 500 ms again after a stable attach", () => {
    reattach.lost();
    vi.advanceTimersByTime(500);
    reattach.failed();
    vi.advanceTimersByTime(2000);
    reattach.opened();
    vi.advanceTimersByTime(REATTACH_STABLE_MS);
    reattach.lost();
    vi.advanceTimersByTime(500);
    expect(attach).toHaveBeenCalledTimes(3);
  });

  it("counts a loss while attaching as a failure of that attempt", () => {
    reattach.lost();
    vi.advanceTimersByTime(500);
    expect(reattach.lost()).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(attach).toHaveBeenCalledTimes(2);
  });

  it("ignores a second loss report during the delay", () => {
    reattach.lost();
    vi.advanceTimersByTime(300);
    expect(reattach.lost()).toBe(true);
    vi.advanceTimersByTime(200);
    expect(attach).toHaveBeenCalledTimes(1);
  });
});
