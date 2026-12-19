// Reconnecting after the terminal connection is lost (UX spec §5.4): a host
// with a key or ssh-agent whose terminal connection broke (standby, network
// change, VPN) is connected again in full -- after 2, 5, 15, 30 and 60 s (each
// +-20 %, `retryDelay`), at most five times per outage, and at once on window
// focus or the `online` event (`wake`). The same series starts when the
// connect at startup fails on the network. Only network errors are retried;
// a host key, login or passphrase error ends the series at once.
//
// This module only keeps the schedule. Which host is reconnected, what an
// attempt is and how the series is shown come from `main.ts`. Per host at most
// one attempt runs: the next one is scheduled only when the previous one is
// back.

import { RETRY_DELAYS_MS, retryDelay } from "./retry-schedule";

/** Error codes from `connect_host` (`ConnectError.code`, commands.rs) for
 * which another attempt is worth it: the host was not reachable (this includes
 * a failed name resolution and a refused TCP connection, both as
 * `AuthError::HostUnreachable`), the connection timed out (also when a host
 * key question expired -- a known host asks no question), or too many
 * connection attempts, key preparations or name resolutions were already
 * pending. Everything else needs the user: `auth_rejected`,
 * `password_required`, `passphrase_required`, `host_key_rejected`,
 * `host_key_changed`, `connect_cancelled`, `local_network_denied` (on Android 17 the permission
 * for the local network is missing) and `other` (among them a crashed
 * resolver worker). */
const RETRYABLE_CONNECT_CODES: readonly string[] = ["host_unreachable", "connect_timeout", "connect_capacity"];

/** How long a new connection has to hold before another loss starts a fresh
 * series. If it drops earlier, the series keeps counting: a host that accepts
 * the connection and loses it again at once reaches the end after five
 * attempts instead of being reconnected forever -- and an ssh-agent with
 * confirmation does not ask forever. The same idea and value as
 * `REATTACH_STABLE_MS` of the tiles (`views/tile-reattach.ts`). */
export const RECONNECT_STABLE_MS = 10_000;

export function isRetryableConnectError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && RETRYABLE_CONNECT_CODES.includes(code);
}

/** Outcome of an attempt. `superseded`: another path has taken over the host
 * meanwhile (connecting by hand, disconnecting, removing). */
export type ReconnectAttemptResult =
  | { kind: "connected" }
  | { kind: "failed"; error: unknown }
  | { kind: "superseded" };

export interface HostReconnectDeps {
  /** A full connection setup without a secret. */
  attempt: (hostId: string) => Promise<ReconnectAttemptResult>;
  /** The series starts (`true`) or ends (`false`), for the display. */
  onActiveChange: (hostId: string, active: boolean) => void;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  /** Random source for the jitter, as for `retryDelay`. */
  random?: () => number;
}

export interface HostReconnector {
  /** The host's connection is gone: its terminal connection was lost, or the
   * connect at startup failed on the network (`connectRestoredHost` in
   * `main.ts`). Starts the series, or continues it when the lost connection
   * came from its last attempt and did not hold for `RECONNECT_STABLE_MS` --
   * also when that attempt is not back yet. */
  start(hostId: string): void;
  /** Ends the series and forgets its count. The result of an attempt that is
   * running is ignored. */
  stop(hostId: string): void;
  /** Window focus or `online`: waiting attempts start at once. If one is
   * already running, nothing happens -- a burst of events starts exactly one
   * attempt. The count continues. */
  wake(): void;
  isActive(hostId: string): boolean;
  /** Clears all timers, without `onActiveChange` (the run of `main()` ends). */
  dispose(): void;
}

interface Series {
  /** Attempts of this outage that are back. */
  attempts: number;
  /** waiting: the timer runs; running: an attempt is under way; stable: the
   * last attempt connected, the series is no longer shown and keeps counting
   * until `RECONNECT_STABLE_MS`. */
  phase: "waiting" | "running" | "stable";
  /** The new connection of the running attempt was lost already: once the
   * attempt is back, the series continues. */
  restart: boolean;
  timer: unknown;
}

export function createHostReconnector(deps: HostReconnectDeps): HostReconnector {
  const series = new Map<string, Series>();
  let disposed = false;

  function clearTimer(entry: Series): void {
    if (entry.timer !== null) deps.clearTimer(entry.timer);
    entry.timer = null;
  }

  /** Waits for the next attempt, or ends the series after the fifth. */
  function schedule(hostId: string, entry: Series): void {
    const delay = retryDelay(entry.attempts, deps.random);
    if (delay === null) {
      end(hostId, entry);
      return;
    }
    entry.phase = "waiting";
    entry.timer = deps.setTimer(() => {
      entry.timer = null;
      void run(hostId, entry);
    }, delay);
  }

  /** A new loss within the series: on with the next attempt, or the end when
   * all five are used up. */
  function resume(hostId: string, entry: Series): void {
    if (entry.attempts >= RETRY_DELAYS_MS.length) {
      end(hostId, entry);
      return;
    }
    deps.onActiveChange(hostId, true);
    schedule(hostId, entry);
  }

  async function run(hostId: string, entry: Series): Promise<void> {
    if (disposed || series.get(hostId) !== entry || entry.phase !== "waiting") return;
    clearTimer(entry);
    entry.phase = "running";
    let result: ReconnectAttemptResult;
    try {
      result = await deps.attempt(hostId);
    } catch (error) {
      result = { kind: "failed", error };
    }
    // Ended meanwhile (stop, dispose): the result belongs to no series any more.
    if (disposed || series.get(hostId) !== entry) return;
    entry.attempts += 1;
    if (entry.restart) {
      // The attempt had already connected when its connection was lost
      // (`start` during the attempt). Its result is out of date.
      entry.restart = false;
      resume(hostId, entry);
    } else if (result.kind === "connected") {
      settle(hostId, entry);
    } else if (result.kind === "failed" && isRetryableConnectError(result.error)) {
      schedule(hostId, entry);
    } else {
      end(hostId, entry);
    }
  }

  /** Connected: the series is no longer shown, but keeps its count for
   * `RECONNECT_STABLE_MS`. */
  function settle(hostId: string, entry: Series): void {
    entry.phase = "stable";
    deps.onActiveChange(hostId, false);
    entry.timer = deps.setTimer(() => {
      entry.timer = null;
      if (series.get(hostId) === entry && entry.phase === "stable") series.delete(hostId);
    }, RECONNECT_STABLE_MS);
  }

  function end(hostId: string, entry: Series): void {
    clearTimer(entry);
    if (series.get(hostId) === entry) series.delete(hostId);
    deps.onActiveChange(hostId, false);
  }

  return {
    start(hostId) {
      if (disposed) return;
      const entry = series.get(hostId);
      if (!entry) {
        const fresh: Series = { attempts: 0, phase: "waiting", restart: false, timer: null };
        series.set(hostId, fresh);
        deps.onActiveChange(hostId, true);
        schedule(hostId, fresh);
      } else if (entry.phase === "running") {
        // A loss can only come from a connection that is up: the attempt is
        // past `connect_host` and only waits for the session list. No second
        // attempt now -- the series continues as soon as this one is back, and
        // shows again at once.
        if (!entry.restart) {
          entry.restart = true;
          deps.onActiveChange(hostId, true);
        }
      } else if (entry.phase === "stable") {
        clearTimer(entry);
        resume(hostId, entry);
      }
      // waiting: the series is already running.
    },
    stop(hostId) {
      const entry = series.get(hostId);
      if (entry) end(hostId, entry);
    },
    wake() {
      for (const [hostId, entry] of series) {
        if (entry.phase === "waiting") void run(hostId, entry);
      }
    },
    isActive(hostId) {
      const entry = series.get(hostId);
      return entry !== undefined && entry.phase !== "stable";
    },
    dispose() {
      disposed = true;
      for (const entry of series.values()) clearTimer(entry);
      series.clear();
    },
  };
}
