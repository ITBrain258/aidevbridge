// Spec 2026-10-27 §5.5: the swipe gesture -- threshold, rows, remainders,
// coasting. What a row does in the terminal is tested in `terminal.test.ts`.
// The clock and the frame timer are fakes, so that the coasting runs frame by
// frame.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SLOP_PX, attachTouchScroll, type TouchOrigin, type TouchScrollClock } from "./touch-scroll";

const ROW = 20;

function fakeClock() {
  let time = 0;
  let nextId = 1;
  const frames = new Map<number, () => void>();
  const clock: TouchScrollClock = {
    now: () => time,
    requestFrame: (callback) => {
      const id = nextId++;
      frames.set(id, callback);
      return id;
    },
    cancelFrame: (id) => {
      frames.delete(id);
    },
  };
  return {
    clock,
    advance(ms: number) {
      time += ms;
    },
    /** A frame after `ms`: every registered callback runs once. */
    frame(ms = 16) {
      time += ms;
      const due = [...frames.values()];
      frames.clear();
      due.forEach((callback) => callback());
    },
    pending: () => frames.size,
  };
}

/** A touch event; jsdom builds no `Touch` objects. `points` are the fingers
 * still on the glass afterwards. */
function touch(target: EventTarget, type: string, points: Array<{ y: number; x?: number }>): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", {
    value: points.map((point) => ({ clientX: point.x ?? 10, clientY: point.y })),
  });
  target.dispatchEvent(event);
  return event;
}

describe("attachTouchScroll (spec 2026-10-27 §5.5)", () => {
  let el: HTMLElement;
  let controller: AbortController;
  let time: ReturnType<typeof fakeClock>;
  let scrolled: Array<{ rows: number; origin: TouchOrigin }>;

  beforeEach(() => {
    el = document.createElement("div");
    document.body.appendChild(el);
    controller = new AbortController();
    time = fakeClock();
    scrolled = [];
    attachTouchScroll(
      el,
      { rowHeight: () => ROW, scroll: (rows, origin) => scrolled.push({ rows, origin }) },
      controller.signal,
      time.clock,
    );
  });

  afterEach(() => {
    controller.abort();
    el.remove();
  });

  const rows = () => scrolled.map((entry) => entry.rows);
  const total = () => rows().reduce((sum, value) => sum + value, 0);

  /** A drag at a steady speed: `steps` steps of `dy` px every 10 ms. */
  function drag(from: number, dy: number, steps: number): number {
    touch(el, "touchstart", [{ y: from }]);
    let y = from;
    for (let i = 0; i < steps; i++) {
      time.advance(10);
      y += dy;
      touch(el, "touchmove", [{ y }]);
    }
    return y;
  }

  it("lets a tap be a tap: below the threshold nothing scrolls and nothing is prevented", () => {
    touch(el, "touchstart", [{ y: 100 }]);
    const move = touch(el, "touchmove", [{ y: 100 + SLOP_PX - 1 }]);
    touch(el, "touchend", []);

    expect(scrolled).toEqual([]);
    expect(move.defaultPrevented).toBe(false);
  });

  it("brings older rows with the finger moving down, one per row height, without a jump by the threshold", () => {
    touch(el, "touchstart", [{ y: 100 }]);
    const first = touch(el, "touchmove", [{ y: 100 + SLOP_PX + ROW }]);
    touch(el, "touchmove", [{ y: 100 + SLOP_PX + 3 * ROW }]);

    expect(rows()).toEqual([-1, -2]);
    expect(first.defaultPrevented).toBe(true);
  });

  it("brings newer rows with the finger moving up and carries remainders below one row", () => {
    touch(el, "touchstart", [{ y: 300 }]);
    // After the threshold 2, 11 and 8 px: only together do they make a row.
    touch(el, "touchmove", [{ y: 290 }]);
    touch(el, "touchmove", [{ y: 279 }]);
    expect(scrolled).toEqual([]);
    touch(el, "touchmove", [{ y: 271 }]);

    expect(rows()).toEqual([1]);
  });

  it("reports the point where the finger touched down, not where it is now", () => {
    touch(el, "touchstart", [{ y: 100, x: 42 }]);
    touch(el, "touchmove", [{ y: 160, x: 90 }]);

    expect(scrolled[0].origin).toEqual({ target: el, clientX: 42, clientY: 100 });
  });

  it("coasts on in the same direction after a fast release and comes to a stop", () => {
    // 20 px every 10 ms: 2 px/ms downwards.
    const end = drag(100, 20, 6);
    touch(el, "touchend", []);
    const duringDrag = total();
    expect(duringDrag).toBe(-Math.trunc((end - 100 - SLOP_PX) / ROW));
    expect(time.pending()).toBe(1);

    for (let i = 0; i < 1000 && time.pending() > 0; i++) time.frame();

    expect(time.pending()).toBe(0);
    expect(rows().every((value) => value < 0)).toBe(true);
    // About speed times time constant: 2 px/ms x 325 ms = 650 px.
    expect(total() - duringDrag).toBeLessThanOrEqual(-25);
    expect(total() - duringDrag).toBeGreaterThanOrEqual(-40);
  });

  it("does not coast when the finger stopped before the release", () => {
    drag(100, 20, 6);
    time.advance(150);
    touch(el, "touchend", []);

    expect(time.pending()).toBe(0);
  });

  it("does not coast after a slow drag", () => {
    // 2 px every 10 ms: 0.2 px/ms.
    drag(100, 2, 20);
    touch(el, "touchend", []);

    expect(time.pending()).toBe(0);
  });

  it("stops a coast as soon as a finger touches down", () => {
    drag(100, 20, 6);
    touch(el, "touchend", []);
    time.frame();
    const before = total();

    touch(el, "touchstart", [{ y: 300 }]);
    time.frame();

    expect(time.pending()).toBe(0);
    expect(total()).toBe(before);
  });

  it("does not scroll with two fingers", () => {
    touch(el, "touchstart", [{ y: 100 }, { y: 200 }]);
    touch(el, "touchmove", [{ y: 200 }, { y: 300 }]);

    expect(scrolled).toEqual([]);
  });

  it("drops the drag when a second finger comes", () => {
    touch(el, "touchstart", [{ y: 100 }]);
    touch(el, "touchmove", [{ y: 140 }]);
    const before = total();
    touch(el, "touchstart", [{ y: 140 }, { y: 300 }]);
    touch(el, "touchmove", [{ y: 240 }]);

    expect(total()).toBe(before);
  });

  it("does not scroll after a long press opened the menu", () => {
    touch(el, "touchstart", [{ y: 100 }]);
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    touch(el, "touchmove", [{ y: 200 }]);

    expect(scrolled).toEqual([]);
  });

  it("does not scroll while the row height is unknown", () => {
    const other = document.createElement("div");
    const seen: number[] = [];
    attachTouchScroll(other, { rowHeight: () => 0, scroll: (count) => seen.push(count) }, controller.signal, time.clock);

    touch(other, "touchstart", [{ y: 100 }]);
    touch(other, "touchmove", [{ y: 300 }]);

    expect(seen).toEqual([]);
  });

  it("detaches through the signal and stops a running coast", () => {
    drag(100, 20, 6);
    touch(el, "touchend", []);
    expect(time.pending()).toBe(1);
    const before = total();

    controller.abort();
    time.frame();
    touch(el, "touchstart", [{ y: 100 }]);
    touch(el, "touchmove", [{ y: 300 }]);

    expect(time.pending()).toBe(0);
    expect(total()).toBe(before);
  });
});
