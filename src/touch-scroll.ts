// Swiping in the terminal (spec 2026-10-27 §5.5). xterm.js 6 ships the touch
// gesture of VS Code but attaches it to no element: a finger scrolls nothing
// there. This module turns a vertical drag into whole rows and lets a fast
// release coast on like an Android list. What a row does is up to the caller
// (`TouchScrollSink.scroll` in `terminal.ts`).
//
// A tap stays a tap: only from `SLOP_PX` on is a drag a swipe. From then on
// `preventDefault` suppresses the mouse events the browser would otherwise
// send after it, so a swipe neither opens the keyboard nor clicks into tmux.

/** From this distance in CSS pixels a drag is a swipe, not a tap (Android
 * uses 8 dp). */
export const SLOP_PX = 8;

/** From this speed at the release (px/ms) on, the movement coasts on. */
export const FLING_MIN_PX_PER_MS = 0.3;

/** Time constant of the coasting in ms: in this time the speed falls to
 * about a third (1/e). */
export const FLING_DECAY_MS = 325;

/** Below this speed (px/ms) the coasting ends. */
const FLING_STOP_PX_PER_MS = 0.02;

/** The speed at the release counts only the last this many ms of the drag:
 * a finger that stopped before it lifted starts no coast. */
const VELOCITY_WINDOW_MS = 100;

/** Where the finger touched down. `terminal.ts` aims mouse wheel events
 * there for tmux, which picks the pane that scrolls by that point. */
export interface TouchOrigin {
  target: EventTarget | null;
  clientX: number;
  clientY: number;
}

export interface TouchScrollSink {
  /** Height of a row in CSS pixels, read when a finger touches down. */
  rowHeight(): number;
  /** Scrolls by `rows` rows: negative towards older output (finger down),
   * positive towards newer. */
  scroll(rows: number, origin: TouchOrigin): void;
}

/** Clock and frame timer; the tests put in their own. */
export interface TouchScrollClock {
  now(): number;
  requestFrame(callback: () => void): number;
  cancelFrame(handle: number): void;
}

const browserClock: TouchScrollClock = {
  now: () => performance.now(),
  requestFrame: (callback) => requestAnimationFrame(() => callback()),
  cancelFrame: (handle) => cancelAnimationFrame(handle),
};

interface Gesture {
  origin: TouchOrigin;
  startY: number;
  lastY: number;
  rowHeight: number;
  /** Distance below one row that has not scrolled a row yet. */
  rest: number;
  swiping: boolean;
  /** The latest positions with their time, for the speed. */
  samples: Array<{ t: number; y: number }>;
}

/** Attaches swiping to `el`. `signal` removes it all and stops a running
 * coast. */
export function attachTouchScroll(
  el: HTMLElement,
  sink: TouchScrollSink,
  signal: AbortSignal,
  clock: TouchScrollClock = browserClock,
): void {
  let gesture: Gesture | null = null;
  let frame: number | null = null;

  function stopFling(): void {
    if (frame !== null) clock.cancelFrame(frame);
    frame = null;
  }

  /** Turns a distance into whole rows; the rest waits for the next one. */
  function advance(g: Gesture, dy: number): void {
    g.rest += dy;
    const rows = Math.trunc(g.rest / g.rowHeight);
    if (rows === 0) return;
    g.rest -= rows * g.rowHeight;
    // A finger moving down brings older rows in, as in any list.
    sink.scroll(-rows, g.origin);
  }

  function releaseVelocity(g: Gesture): number {
    const end = clock.now();
    const recent = g.samples.filter((sample) => end - sample.t <= VELOCITY_WINDOW_MS);
    if (recent.length < 2) return 0;
    const first = recent[0];
    const last = recent[recent.length - 1];
    if (last.t <= first.t) return 0;
    return (last.y - first.y) / (last.t - first.t);
  }

  function fling(g: Gesture, velocity: number): void {
    let v = velocity;
    let before = clock.now();
    const step = () => {
      const now = clock.now();
      const dt = now - before;
      before = now;
      advance(g, v * dt);
      v *= Math.exp(-dt / FLING_DECAY_MS);
      frame = Math.abs(v) < FLING_STOP_PX_PER_MS ? null : clock.requestFrame(step);
    };
    frame = clock.requestFrame(step);
  }

  el.addEventListener(
    "touchstart",
    (event) => {
      // A new finger stops a coast, as in any list.
      stopFling();
      gesture = null;
      // Two fingers are not a scroll.
      if (event.touches.length !== 1) return;
      const touch = event.touches[0];
      const rowHeight = sink.rowHeight();
      if (rowHeight <= 0) return;
      gesture = {
        origin: { target: event.target, clientX: touch.clientX, clientY: touch.clientY },
        startY: touch.clientY,
        lastY: touch.clientY,
        rowHeight,
        rest: 0,
        swiping: false,
        samples: [],
      };
    },
    { passive: true, signal },
  );

  el.addEventListener(
    "touchmove",
    (event) => {
      const g = gesture;
      if (!g) return;
      if (event.touches.length !== 1) {
        gesture = null;
        return;
      }
      const y = event.touches[0].clientY;
      if (!g.swiping) {
        if (Math.abs(y - g.startY) < SLOP_PX) return;
        g.swiping = true;
        // From the threshold on it scrolls, without jumping by the threshold
        // itself.
        g.lastY = g.startY + Math.sign(y - g.startY) * SLOP_PX;
      }
      if (event.cancelable) event.preventDefault();
      const now = clock.now();
      g.samples.push({ t: now, y });
      while (g.samples.length > 0 && now - g.samples[0].t > VELOCITY_WINDOW_MS) g.samples.shift();
      advance(g, y - g.lastY);
      g.lastY = y;
    },
    { passive: false, signal },
  );

  el.addEventListener(
    "touchend",
    (event) => {
      const g = gesture;
      if (!g || event.touches.length > 0) return;
      gesture = null;
      if (!g.swiping) return;
      const velocity = releaseVelocity(g);
      if (Math.abs(velocity) >= FLING_MIN_PX_PER_MS) fling(g, velocity);
    },
    { signal },
  );

  el.addEventListener(
    "touchcancel",
    () => {
      gesture = null;
    },
    { signal },
  );

  // A long press opens the terminal menu; what the finger does after that
  // does not scroll. Capture, because `terminal.ts` stops the event at the
  // same element.
  el.addEventListener(
    "contextmenu",
    () => {
      if (gesture && !gesture.swiping) gesture = null;
    },
    { capture: true, signal },
  );

  signal.addEventListener("abort", stopFling, { once: true });
}
