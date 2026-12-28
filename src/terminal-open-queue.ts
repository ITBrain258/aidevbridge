// Opening through a queue per host (spec 2026-10-19 §8.1): with up to eight
// tiles per host, at most four `open_terminal` calls are in flight at once;
// the other tiles wait and show "Opening…". The four matches two limits in the
// backend, and all three stay equal: at most four pending setups per host
// (`TerminalAttempt::reserve`, src-tauri/src/commands/terminal.rs) and four channels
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
  /** One slot per target (socket and session) within a host key. A free
   * slot goes to the first eligible ticket. Immediate grants do not call
   * `onGrant`. A waiting ticket gets the call inside the `release()` that
   * frees its slot, unless it has already been released itself. */
  enter(key: string, onGrant: () => void, target?: string): OpenTicket;
  /** Granted slots per key (for tests). */
  inFlight(key: string): number;
  /** Waiting tickets per key. */
  waiting(key: string): number;
}

interface Waiter {
  /** A ticket without a specified target is independent of every other. */
  target: string | symbol;
  onGrant: () => void;
  granted: boolean;
  released: boolean;
}

/** The slots of one key. */
interface Lane {
  /** Granted tickets not yet released. */
  active: Set<Waiter["target"]>;
  /** Waiting tickets in order of entry. */
  waiting: Waiter[];
}

export function createOpenQueue(limit = MAX_OPENS_PER_HOST): OpenQueue {
  const lanes = new Map<string, Lane>();

  function laneFor(key: string): Lane {
    let lane = lanes.get(key);
    if (lane === undefined) {
      lane = { active: new Set(), waiting: [] };
      lanes.set(key, lane);
    }
    return lane;
  }

  /** Forgets an empty lane: each connection gets a new runtime ID, so the
   * map would otherwise grow with every reconnect. Only if the map still holds
   * THIS lane -- a callback may have emptied it and already created a new one
   * under the same key. */
  function forgetIfIdle(key: string, lane: Lane): void {
    if (lane.active.size === 0 && lane.waiting.length === 0 && lanes.get(key) === lane) lanes.delete(key);
  }

  /** Another opening of the same session waits for the previous reply,
   * even when a host slot is free. Other sessions can still use that slot.
   * An onGrant callback may itself enter or release tickets. */
  function grantWaiting(key: string, lane: Lane): void {
    while (lane.active.size < limit) {
      const index = lane.waiting.findIndex((ticket) => !lane.active.has(ticket.target));
      if (index === -1) break;
      const [next] = lane.waiting.splice(index, 1);
      next.granted = true;
      lane.active.add(next.target);
      next.onGrant();
    }
    forgetIfIdle(key, lane);
  }

  return {
    enter(key, onGrant, target) {
      // Each ticket keeps its own lane instead of looking it up by key on
      // release: by then the map may hold another one.
      const lane = laneFor(key);
      const waiter: Waiter = { target: target ?? Symbol(), onGrant, granted: false, released: false };
      if (lane.active.size < limit && !lane.active.has(waiter.target)) {
        waiter.granted = true;
        lane.active.add(waiter.target);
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
            lane.active.delete(waiter.target);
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
      return lanes.get(key)?.active.size ?? 0;
    },
    waiting(key) {
      return lanes.get(key)?.waiting.length ?? 0;
    },
  };
}
