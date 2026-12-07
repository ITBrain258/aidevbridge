// Silent reattach of a tile (UX spec §5.5): when a tile loses its terminal
// channel while its host's connection is alive (typically through the
// backend's 30 s watchdog while the window is minimized), it reattaches
// itself up to three times -- after 0.5, 2 and 5 s. While the window or the
// tile is hidden (another one is maximized, spec 2026-10-19 §8.1), the due
// attempt waits until both can be seen again, and then runs at once.
//
// Only the schedule of one tile, without the DOM and without `AppState`:
// `grid.ts` decides what an attempt is (a fresh `open_terminal` in the same
// tile), whether it may still run, and what the tile shows meanwhile.

export const REATTACH_DELAYS_MS: readonly number[] = [500, 2000, 5000];

/** How long a reattached channel has to stay up before a new loss counts from
 * the start again. If it dies sooner (say, a pane that floods the channel
 * buffer while its history is captured), the series goes on instead of
 * reattaching endlessly. */
export const REATTACH_STABLE_MS = 10_000;

export interface TileReattachDeps {
  /** Reattaches the tile. Answers later with `opened` or `failed`. */
  attach: () => void;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  /** Is the window (`document.hidden`) or the tile hidden? */
  isHidden: () => boolean;
  /** Calls `callback` once the window and the tile are both visible again;
   * returns the unsubscribe function. */
  onVisible: (callback: () => void) => () => void;
}

export interface TileReattach {
  /** The channel was lost. `false`: all three attempts are used up. */
  lost(): boolean;
  /** The running attempt failed. `false`: all three are used up. */
  failed(): boolean;
  /** The running attempt has attached. */
  opened(): void;
  /** Ends the series without another attempt. */
  cancel(): void;
  /** Does the tile show "Reconnecting…"? During the delay, while waiting for
   * visibility, and during the running attempt. */
  readonly active: boolean;
  /** Is an attempt under way right now? */
  readonly attaching: boolean;
}

export function createTileReattach(deps: TileReattachDeps): TileReattach {
  /** The attempts started in the running series. */
  let attempts = 0;
  /** idle: no series; waiting: the timer runs; hidden: waits for
   * visibility; attaching: an attempt is under way; attached: attached, and
   * the series keeps counting until `REATTACH_STABLE_MS` has passed. */
  let phase: "idle" | "waiting" | "hidden" | "attaching" | "attached" = "idle";
  let timer: unknown = null;
  let unwatch: (() => void) | null = null;

  function clear(): void {
    if (timer !== null) deps.clearTimer(timer);
    timer = null;
    unwatch?.();
    unwatch = null;
  }

  function reset(): void {
    clear();
    phase = "idle";
    attempts = 0;
  }

  /** Schedules the next attempt; `false` when all three are used up. */
  function schedule(): boolean {
    clear();
    const delay = REATTACH_DELAYS_MS[attempts];
    if (delay === undefined) {
      reset();
      return false;
    }
    phase = "waiting";
    timer = deps.setTimer(due, delay);
    return true;
  }

  function due(): void {
    timer = null;
    if (phase !== "waiting") return;
    if (!deps.isHidden()) {
      begin();
      return;
    }
    phase = "hidden";
    unwatch = deps.onVisible(() => {
      unwatch?.();
      unwatch = null;
      if (phase === "hidden") begin();
    });
  }

  function begin(): void {
    attempts += 1;
    phase = "attaching";
    deps.attach();
  }

  return {
    lost() {
      // A second report during the delay changes nothing.
      if (phase === "waiting" || phase === "hidden") return true;
      // A loss during an attempt or shortly after it continues the count.
      if (phase === "idle") attempts = 0;
      return schedule();
    },
    failed() {
      if (phase !== "attaching") return phase !== "idle";
      return schedule();
    },
    opened() {
      if (phase !== "attaching") return;
      phase = "attached";
      timer = deps.setTimer(() => {
        timer = null;
        if (phase === "attached") reset();
      }, REATTACH_STABLE_MS);
    },
    cancel: reset,
    get active() {
      return phase === "waiting" || phase === "hidden" || phase === "attaching";
    },
    get attaching() {
      return phase === "attaching";
    },
  };
}
