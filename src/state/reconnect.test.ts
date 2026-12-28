// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RECONNECT_STABLE_MS,
  createHostReconnector,
  isRetryableConnectError,
  type HostReconnector,
  type ReconnectAttemptResult,
} from "./reconnect";

describe("isRetryableConnectError (UX spec §5.4)", () => {
  it.each(["host_unreachable", "connect_timeout", "connect_capacity"])("retries the network error %s", (code) => {
    expect(isRetryableConnectError({ code, message: "x" })).toBe(true);
  });

  it.each([
    "auth_rejected",
    "password_required",
    "passphrase_required",
    "host_key_rejected",
    "connect_cancelled",
    "local_network_denied",
    "other",
  ])("never retries %s", (code) => {
    expect(isRetryableConnectError({ code, message: "x" })).toBe(false);
  });

  it("retries nothing without an error code", () => {
    for (const error of [null, undefined, "host_unreachable", 42, {}, { message: "host_unreachable" }, { code: 7 }]) {
      expect(isRetryableConnectError(error)).toBe(false);
    }
  });
});

describe("createHostReconnector (UX spec §5.4)", () => {
  const NETWORK: ReconnectAttemptResult = { kind: "failed", error: { code: "host_unreachable", message: "down" } };
  let results: Array<ReconnectAttemptResult | Promise<ReconnectAttemptResult>>;
  let attempt: ReturnType<typeof vi.fn<(hostId: string) => Promise<ReconnectAttemptResult>>>;
  let onActiveChange: ReturnType<typeof vi.fn<(hostId: string, active: boolean) => void>>;
  let reconnector: HostReconnector;

  beforeEach(() => {
    vi.useFakeTimers();
    results = [];
    attempt = vi.fn((_hostId: string) => Promise.resolve(results.shift() ?? NETWORK));
    onActiveChange = vi.fn();
    reconnector = createHostReconnector({
      attempt,
      onActiveChange,
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      // No jitter: the attempts come at exactly 2, 5, 15, 30 and 60 s.
      random: () => 0.5,
    });
  });

  afterEach(() => {
    reconnector.dispose();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  /** Advances the clock by `ms` and lets the attempts resolve. */
  async function advance(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
  }

  it("tries after 2, 5, 15, 30 and 60 s and gives up after the fifth network error", async () => {
    reconnector.start("h1");
    expect(onActiveChange).toHaveBeenCalledWith("h1", true);
    expect(reconnector.isActive("h1")).toBe(true);
    let calls = 0;
    for (const delay of [2000, 5000, 15000, 30000, 60000]) {
      await advance(delay - 1);
      expect(attempt).toHaveBeenCalledTimes(calls);
      await advance(1);
      calls += 1;
      expect(attempt).toHaveBeenCalledTimes(calls);
      expect(attempt).toHaveBeenLastCalledWith("h1");
    }
    expect(onActiveChange).toHaveBeenLastCalledWith("h1", false);
    expect(reconnector.isActive("h1")).toBe(false);
    await advance(10 * 60_000);
    expect(attempt).toHaveBeenCalledTimes(5);
  });

  it("spreads the delay with the random source passed in", async () => {
    reconnector.dispose();
    reconnector = createHostReconnector({
      attempt,
      onActiveChange,
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      random: () => 0,
    });
    reconnector.start("h1");
    await advance(1599);
    expect(attempt).not.toHaveBeenCalled();
    await advance(1);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("ends at the first success", async () => {
    results = [NETWORK, { kind: "connected" }];
    reconnector.start("h1");
    await advance(2000);
    await advance(5000);
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(onActiveChange).toHaveBeenLastCalledWith("h1", false);
    expect(reconnector.isActive("h1")).toBe(false);
    await advance(10 * 60_000);
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it.each(["host_key_rejected", "auth_rejected", "passphrase_required", "password_required", "other"])(
    "ends at once on %s and does not try again",
    async (code) => {
      results = [{ kind: "failed", error: { code, message: "no" } }];
      reconnector.start("h1");
      await advance(2000);
      expect(attempt).toHaveBeenCalledTimes(1);
      expect(onActiveChange).toHaveBeenLastCalledWith("h1", false);
      await advance(10 * 60_000);
      expect(attempt).toHaveBeenCalledTimes(1);
    },
  );

  it("ends when another path has superseded the attempt", async () => {
    results = [{ kind: "superseded" }];
    reconnector.start("h1");
    await advance(2000);
    expect(reconnector.isActive("h1")).toBe(false);
    await advance(10 * 60_000);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("counts a throwing attempt as a failure without a code", async () => {
    attempt.mockImplementationOnce(() => Promise.reject(new Error("boom")));
    reconnector.start("h1");
    await advance(2000);
    expect(reconnector.isActive("h1")).toBe(false);
    await advance(10 * 60_000);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("starts at most one series per host", async () => {
    reconnector.start("h1");
    reconnector.start("h1");
    await advance(2000);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(onActiveChange.mock.calls.filter(([, active]) => active)).toHaveLength(1);
  });

  it("keeps the series of several hosts independent", async () => {
    results = [{ kind: "connected" }, NETWORK];
    reconnector.start("h1");
    reconnector.start("h2");
    await advance(2000);
    expect(attempt.mock.calls.map(([hostId]) => hostId)).toEqual(["h1", "h2"]);
    expect(reconnector.isActive("h1")).toBe(false);
    expect(reconnector.isActive("h2")).toBe(true);
  });

  it("tries nothing more after stop during the wait", async () => {
    reconnector.start("h1");
    await advance(1000);
    reconnector.stop("h1");
    expect(onActiveChange).toHaveBeenLastCalledWith("h1", false);
    await advance(10 * 60_000);
    expect(attempt).not.toHaveBeenCalled();
  });

  it("ignores the result of an attempt that was already running at stop", async () => {
    let finish!: (result: ReconnectAttemptResult) => void;
    attempt.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    reconnector.start("h1");
    await advance(2000);
    expect(attempt).toHaveBeenCalledTimes(1);
    reconnector.stop("h1");
    finish(NETWORK);
    await advance(10 * 60_000);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(onActiveChange.mock.calls.filter(([, active]) => !active)).toHaveLength(1);
  });

  it("brings the waiting attempt forward on wake and keeps counting afterwards", async () => {
    reconnector.start("h1");
    await advance(500);
    reconnector.wake();
    await advance(0);
    expect(attempt).toHaveBeenCalledTimes(1);
    // The attempt brought forward does not run a second time ...
    await advance(1500);
    expect(attempt).toHaveBeenCalledTimes(1);
    // ... and the next one waits for the second step, not the first again.
    await advance(5000 - 1500 - 1);
    expect(attempt).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it("starts exactly one attempt for a burst of wake calls", async () => {
    let finish!: (result: ReconnectAttemptResult) => void;
    attempt.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    reconnector.start("h1");
    reconnector.wake();
    reconnector.wake();
    reconnector.wake();
    await advance(0);
    expect(attempt).toHaveBeenCalledTimes(1);
    // While the attempt runs, wake starts no second one.
    reconnector.wake();
    await advance(0);
    expect(attempt).toHaveBeenCalledTimes(1);
    finish(NETWORK);
    await advance(0);
    expect(reconnector.isActive("h1")).toBe(true);
  });

  it("gives up after the fifth failure, also with attempts brought forward", async () => {
    reconnector.start("h1");
    for (let i = 0; i < 5; i++) {
      reconnector.wake();
      await advance(0);
    }
    expect(attempt).toHaveBeenCalledTimes(5);
    expect(reconnector.isActive("h1")).toBe(false);
    reconnector.wake();
    await advance(10 * 60_000);
    expect(attempt).toHaveBeenCalledTimes(5);
  });

  it("continues the series when the new connection is lost while its attempt still runs", async () => {
    let finish!: (result: ReconnectAttemptResult) => void;
    attempt.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    reconnector.start("h1");
    await advance(2000);
    expect(attempt).toHaveBeenCalledTimes(1);
    onActiveChange.mockClear();
    // The attempt has connected and still waits for the session list when
    // the new connection drops again: no second attempt now, but the display
    // says "Reconnecting…" again at once.
    reconnector.start("h1");
    expect(onActiveChange).toHaveBeenCalledWith("h1", true);
    expect(attempt).toHaveBeenCalledTimes(1);
    finish({ kind: "connected" });
    await advance(0);
    expect(reconnector.isActive("h1")).toBe(true);
    expect(onActiveChange).not.toHaveBeenCalledWith("h1", false);
    // The count continues: the next attempt waits for the second step.
    await advance(4999);
    expect(attempt).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it("keeps counting when a new connection does not hold for 10 s, and gives up after the fifth attempt", async () => {
    attempt.mockImplementation(() => Promise.resolve({ kind: "connected" }));
    reconnector.start("h1");
    let calls = 0;
    for (const delay of [2000, 5000, 15000, 30000, 60000]) {
      await advance(delay - 1);
      expect(attempt).toHaveBeenCalledTimes(calls);
      await advance(1);
      calls += 1;
      expect(attempt).toHaveBeenCalledTimes(calls);
      expect(reconnector.isActive("h1")).toBe(false);
      // The new connection drops before it has held for 10 s.
      await advance(RECONNECT_STABLE_MS - 1);
      reconnector.start("h1");
    }
    // All five attempts are used up: no sixth, and the series ends.
    expect(reconnector.isActive("h1")).toBe(false);
    expect(onActiveChange).toHaveBeenLastCalledWith("h1", false);
    await advance(10 * 60_000);
    expect(attempt).toHaveBeenCalledTimes(5);
  });

  it("starts at 2 s again after a connection that holds for 10 s", async () => {
    results = [NETWORK, { kind: "connected" }];
    reconnector.start("h1");
    await advance(2000);
    await advance(5000);
    expect(attempt).toHaveBeenCalledTimes(2);
    await advance(RECONNECT_STABLE_MS);
    reconnector.start("h1");
    await advance(1999);
    expect(attempt).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it("forgets the count after stop, also shortly after a success", async () => {
    results = [{ kind: "connected" }];
    reconnector.start("h1");
    await advance(2000);
    expect(attempt).toHaveBeenCalledTimes(1);
    // The user has taken over (connecting by hand, disconnecting): a new
    // series starts at the first step again.
    reconnector.stop("h1");
    reconnector.start("h1");
    await advance(1999);
    expect(attempt).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it("clears every timer on dispose", async () => {
    reconnector.start("h1");
    reconnector.dispose();
    await advance(10 * 60_000);
    expect(attempt).not.toHaveBeenCalled();
    reconnector.start("h2");
    await advance(10 * 60_000);
    expect(attempt).not.toHaveBeenCalled();
  });
});
