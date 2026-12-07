// Opening through a queue per host (spec 2026-10-19 §8.1): with up to eight
// tiles per host, at most four `open_terminal` calls are in flight at once;
// the other tiles wait and show "Opening…". The four matches two limits in the
// backend, and all three stay equal: at most four pending setups per host
// (`TerminalAttempt::reserve`, src-tauri/src/commands.rs) and four channels
// not yet published per connection (`unpublished`,
// src-tauri/src/transport/russh_transport/owned_operations.rs).
//
// Only the bookkeeping, without DOM, timers and `invoke`: `terminal.ts` decides
// when a view enters, sends and releases. The queue belongs to the caller (one
// per `mountGrid`), not to this module -- module state would let the slots of
// hung opens leak into everything that comes later.

export const MAX_OPENS_PER_HOST = 4;

export interface OpenTicket {
  /** True once a slot is granted (at once on `enter`, or later). After
   * `release()` the value stays: `true` for a ticket that had a slot, `false`
   * for one that left the queue while waiting. */
  readonly granted: boolean;
  /** Frees the slot or leaves the queue; may be called again, without effect
   * from the second call on. */
  release(): void;
}

export interface OpenQueue {
  /** Joins the queue. If a slot is free and nobody waits, the ticket is
   * granted at once and `onGrant` is NOT called. Otherwise the queue calls
   * `onGrant` at most once: when a slot frees up (FIFO per key), synchronously
   * inside the `release()` that frees it. A ticket released before that gets
   * no call. */
  enter(key: string, onGrant: () => void): OpenTicket;
  /** Granted slots per key (for tests). */
  inFlight(key: string): number;
  /** Waiting tickets per key. */
  waiting(key: string): number;
}

interface Waiter {
  onGrant: () => void;
  granted: boolean;
  released: boolean;
}

/** The slots of one key. */
interface Lane {
  /** Granted tickets not yet released. */
  inFlight: number;
  /** Waiting tickets in order of entry. */
  waiting: Waiter[];
}

export function createOpenQueue(limit = MAX_OPENS_PER_HOST): OpenQueue {
  const lanes = new Map<string, Lane>();

  function laneFor(key: string): Lane {
    let lane = lanes.get(key);
    if (lane === undefined) {
      lane = { inFlight: 0, waiting: [] };
      lanes.set(key, lane);
    }
    return lane;
  }

  /** Forgets an empty lane: each connection gets a new runtime ID, so the
   * map would otherwise grow with every reconnect. Only if the map still holds
   * THIS lane -- a callback may have emptied it and already created a new one
   * under the same key. */
  function forgetIfIdle(key: string, lane: Lane): void {
    if (lane.inFlight === 0 && lane.waiting.length === 0 && lanes.get(key) === lane) lanes.delete(key);
  }

  /** Grants free slots in order of entry. Each round reads the counters
   * again: an `onGrant` that itself enters or releases a ticket may have
   * changed them.
   * The counter is raised BEFORE the callback, so it sees a consistent
   * state. */
  function grantWaiting(key: string, lane: Lane): void {
    while (lane.inFlight < limit) {
      const next = lane.waiting.shift();
      if (next === undefined) break;
      next.granted = true;
      lane.inFlight += 1;
      next.onGrant();
    }
    forgetIfIdle(key, lane);
  }

  return {
    enter(key, onGrant) {
      // Each ticket keeps its own lane instead of looking it up by key on
      // release: by then the map may hold another one.
      const lane = laneFor(key);
      const waiter: Waiter = { onGrant, granted: false, released: false };
      // A free slot does not jump ahead of waiting tickets either.
      if (lane.inFlight < limit && lane.waiting.length === 0) {
        waiter.granted = true;
        lane.inFlight += 1;
      } else {
        lane.waiting.push(waiter);
      }
      return {
        get granted() {
          return waiter.granted;
        },
        release() {
          if (waiter.released) return;
          waiter.released = true;
          if (waiter.granted) {
            lane.inFlight -= 1;
            grantWaiting(key, lane);
            return;
          }
          const index = lane.waiting.indexOf(waiter);
          if (index !== -1) lane.waiting.splice(index, 1);
          forgetIfIdle(key, lane);
        },
      };
    },
    inFlight(key) {
      return lanes.get(key)?.inFlight ?? 0;
    },
    waiting(key) {
      return lanes.get(key)?.waiting.length ?? 0;
    },
  };
}
