// A pointer drag for a split and a tile head (spec 2026-10-19 §4.4, §5.4).
// Like the sidebar's resize handle (`sidebar-resize.ts`), it works through
// `setPointerCapture` and ends with `pointerup`. A drag is aborted by
// `pointercancel`, a loss of the capture, a released button or Esc. No HTML5
// drag and drop. The module knows nothing of tiles: it reports start, move
// and end, with the distance since the press.

export interface PointerDragHandlers {
  /** The movement has reached the threshold. */
  start(event: PointerEvent): void;
  /** Every move after the start; `dx`/`dy` since the press. */
  move(event: PointerEvent, dx: number, dy: number): void;
  /** Released after the start. */
  end(event: PointerEvent, dx: number, dy: number): void;
  /** Aborted after the start. */
  cancel(): void;
}

/** Tracks the pointer from `down` on, at the element `handle`. Until the
 * movement reaches `threshold` pixels nothing happens -- a click stays a
 * click, and a double click gets through. Returns a function that aborts the
 * drag. */
export function trackPointerDrag(
  handle: HTMLElement,
  down: PointerEvent,
  threshold: number,
  handlers: PointerDragHandlers,
): () => void {
  const { pointerId, clientX: startX, clientY: startY } = down;
  let started = false;
  let done = false;
  // The capture sends every further event of this pointer to `handle`, even
  // long after the pointer has left it. Without it there is no drag.
  try {
    handle.setPointerCapture(pointerId);
  } catch {
    return () => {};
  }

  function finish(): void {
    done = true;
    handle.removeEventListener("pointermove", onMove);
    handle.removeEventListener("pointerup", onUp);
    handle.removeEventListener("pointercancel", onLost);
    handle.removeEventListener("lostpointercapture", onLost);
    document.removeEventListener("lostpointercapture", onLost, true);
    document.removeEventListener("keydown", onKey, true);
  }

  function abort(): void {
    if (done) return;
    const wasStarted = started;
    finish();
    try {
      handle.releasePointerCapture(pointerId);
    } catch {
      // Already released, or the pointer is gone.
    }
    if (wasStarted) handlers.cancel();
  }

  function onMove(event: PointerEvent): void {
    if (event.pointerId !== pointerId) return;
    // If the main button is no longer down, its `pointerup` never arrived:
    // the drag is over, and this move no longer belongs to it.
    if ((event.buttons & 1) === 0) {
      abort();
      return;
    }
    const dx = event.clientX - startX;
    const dy = event.clientY - startY;
    if (!started) {
      if (Math.hypot(dx, dy) < threshold) return;
      started = true;
      handlers.start(event);
    }
    handlers.move(event, dx, dy);
  }

  function onUp(event: PointerEvent): void {
    if (event.pointerId !== pointerId) return;
    const wasStarted = started;
    // Unsubscribe first: the `lostpointercapture` that follows finds no drag.
    finish();
    if (wasStarted) handlers.end(event, event.clientX - startX, event.clientY - startY);
  }

  function onLost(event: PointerEvent): void {
    if (event.pointerId === pointerId) abort();
  }

  // In the capture phase, and only while a drag is running: then Esc belongs
  // to the drag and does not restore a maximized tile (`keyboard.ts` skips an
  // event with `defaultPrevented`). Before the start, Esc is left alone.
  function onKey(event: KeyboardEvent): void {
    if (event.key !== "Escape" || !started) return;
    event.preventDefault();
    event.stopPropagation();
    abort();
  }

  handle.addEventListener("pointermove", onMove);
  handle.addEventListener("pointerup", onUp);
  handle.addEventListener("pointercancel", onLost);
  handle.addEventListener("lostpointercapture", onLost);
  // If `handle` disappears mid-drag (the tile closes: Ctrl+Shift+W, a session
  // that is gone, a removed host), the browser sends `lostpointercapture` to
  // the document, and nothing more arrives at the handle. Without this
  // listener the drag would hang: the target outline would stay, and the next
  // Esc would still belong to the drag. Capture phase, so that an event at the
  // handle itself arrives here too; `onLost` checks the `pointerId`, and
  // `abort` does nothing after its first call (`done`).
  document.addEventListener("lostpointercapture", onLost, true);
  document.addEventListener("keydown", onKey, true);
  return abort;
}
