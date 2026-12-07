import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trackPointerDrag } from "./tile-drag";

function handlers() {
  return { start: vi.fn(), move: vi.fn(), end: vi.fn(), cancel: vi.fn() };
}

function pointer(target: Element, type: string, clientX: number, clientY = 0, buttons?: number): PointerEvent {
  const event = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    buttons: buttons ?? (type === "pointerdown" || type === "pointermove" ? 1 : 0),
    pointerId: 1,
    clientX,
    clientY,
  });
  target.dispatchEvent(event);
  return event;
}

let handle: HTMLElement;

beforeEach(() => {
  handle = document.createElement("div");
  // jsdom has no pointer capture (as in sidebar-resize.test.ts).
  handle.setPointerCapture = vi.fn();
  document.body.appendChild(handle);
});

afterEach(() => {
  document.body.replaceChildren();
});

describe("trackPointerDrag (spec 2026-10-19 §4.4, §5.4)", () => {
  it("starts only at the threshold; below it, a press stays a click", () => {
    const h = handlers();
    trackPointerDrag(handle, pointer(handle, "pointerdown", 10, 10), 4, h);
    pointer(handle, "pointermove", 12, 11);
    expect(h.start).not.toHaveBeenCalled();
    pointer(handle, "pointerup", 12, 11);
    expect(h.end).not.toHaveBeenCalled();
  });

  it("reports start, move and end with the distance since the press", () => {
    const h = handlers();
    trackPointerDrag(handle, pointer(handle, "pointerdown", 10, 10), 4, h);
    pointer(handle, "pointermove", 20, 10);
    expect(h.start).toHaveBeenCalledTimes(1);
    expect(h.move).toHaveBeenLastCalledWith(expect.any(PointerEvent), 10, 0);
    pointer(handle, "pointerup", 30, 15);
    expect(h.end).toHaveBeenCalledWith(expect.any(PointerEvent), 20, 5);
    // After the end, nothing moves any more.
    pointer(handle, "pointermove", 50, 15);
    expect(h.move).toHaveBeenCalledTimes(1);
  });

  it("Esc aborts a running drag and belongs to the drag", () => {
    const h = handlers();
    trackPointerDrag(handle, pointer(handle, "pointerdown", 10, 10), 0, h);
    pointer(handle, "pointermove", 40, 10);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    document.dispatchEvent(escape);
    expect(h.cancel).toHaveBeenCalledTimes(1);
    expect(escape.defaultPrevented).toBe(true);
    pointer(handle, "pointerup", 40, 10);
    expect(h.end).not.toHaveBeenCalled();
  });

  it("Esc before the start is left alone", () => {
    const h = handlers();
    trackPointerDrag(handle, pointer(handle, "pointerdown", 10, 10), 4, h);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    document.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(false);
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it("pointercancel before the start reports nothing and ends the tracking", () => {
    const h = handlers();
    trackPointerDrag(handle, pointer(handle, "pointerdown", 10, 10), 4, h);
    pointer(handle, "pointercancel", 11, 10);
    pointer(handle, "pointermove", 40, 10);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
  });

  it("Esc during a drag reaches no field in the document, and does again afterwards", () => {
    const h = handlers();
    // Such as the helper textarea of xterm: the drag's Esc must not reach the terminal.
    const field = document.createElement("textarea");
    document.body.appendChild(field);
    const seen = vi.fn();
    field.addEventListener("keydown", seen);
    trackPointerDrag(handle, pointer(handle, "pointerdown", 10, 10), 0, h);
    pointer(handle, "pointermove", 40, 10);
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(h.cancel).toHaveBeenCalledTimes(1);
    expect(seen).not.toHaveBeenCalled();
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("pointercancel, a loss of the capture and a released button abort", () => {
    for (const finish of [
      () => pointer(handle, "pointercancel", 40, 10),
      () => handle.dispatchEvent(new PointerEvent("lostpointercapture", { pointerId: 1 })),
      () => pointer(handle, "pointermove", 45, 10, 0),
    ]) {
      const h = handlers();
      trackPointerDrag(handle, pointer(handle, "pointerdown", 10, 10), 0, h);
      pointer(handle, "pointermove", 40, 10);
      finish();
      expect(h.cancel).toHaveBeenCalledTimes(1);
      expect(h.end).not.toHaveBeenCalled();
    }
  });

  it("without pointer capture there is no drag", () => {
    const h = handlers();
    handle.setPointerCapture = () => {
      throw new Error("no capture");
    };
    trackPointerDrag(handle, pointer(handle, "pointerdown", 10, 10), 0, h);
    pointer(handle, "pointermove", 40, 10);
    expect(h.start).not.toHaveBeenCalled();
  });

  it("when the handle disappears mid-drag, the loss of the capture at the document aborts the drag", () => {
    const h = handlers();
    trackPointerDrag(handle, pointer(handle, "pointerdown", 10, 10), 0, h);
    pointer(handle, "pointermove", 40, 10);
    // Ctrl+Shift+W during the drag, say: the tile goes, head and all. The
    // browser then sends `lostpointercapture` to the document.
    handle.remove();
    document.dispatchEvent(new PointerEvent("lostpointercapture", { pointerId: 2 }));
    expect(h.cancel).not.toHaveBeenCalled();
    document.dispatchEvent(new PointerEvent("lostpointercapture", { pointerId: 1 }));
    expect(h.cancel).toHaveBeenCalledTimes(1);
    // After that, Esc no longer belongs to the drag.
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    document.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(false);
  });
});
