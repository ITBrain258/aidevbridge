import { describe, expect, it } from "vitest";
import type { Host, Session } from "./app-state";
import {
  GROK_IDLE_REASON,
  finishedSessions,
  nextWaitingSession,
  updateFinished,
  updateSeenWaiting,
  updateWaitingSince,
  waitingByAge,
  waitingKey,
  waitingSessions,
  windowTitle,
  type FinishedWork,
} from "./attention";

function session(hostId: string, name: string, status: string | null, sessionId: number | null = 1): Session {
  return {
    name,
    hostId,
    open: false,
    inputLocked: false,
    sessionId,
    status,
  };
}

function host(id: string, sessions: Session[]): Host {
  return {
    id,
    runtimeId: "r",
    label: id,
    hostname: id,
    user: "u",
    port: 22,
    keyPath: null,
    authKind: "key",
    state: "connected",
    error: null,
    expanded: true,
    lastCwd: "/tmp",
    sessions,
  };
}

/** Stand-in for `AppState.isStatusCurrent`, which owns the real rule. */
const connected = (h: Host): boolean => h.state === "connected";

describe("waitingSessions", () => {
  it("keeps only waiting rows", () => {
    const hosts = [
      host("h1", [session("h1", "a", "idle"), session("h1", "b", "waiting")]),
      host("h2", [session("h2", "c", "busy"), session("h2", "d", "waiting")]),
    ];
    expect(waitingSessions(hosts, connected).map((row) => row.name)).toEqual(["b", "d"]);
  });

  it("ignores sessions of hosts whose status is not current", () => {
    const hosts = [
      host("h1", [session("h1", "b", "waiting")]),
      host("h2", [session("h2", "d", "waiting")]),
    ];
    // Both hosts are connected; only the status rule separates them.
    expect(waitingSessions(hosts, (h) => h.id !== "h2").map((row) => row.name)).toEqual(["b"]);
  });
});

describe("updateSeenWaiting", () => {
  it("reports a waiting episode once, also across repeated polls and a host outage", () => {
    const waiting = session("h1", "b", "waiting");
    const h = host("h1", [waiting]);
    const first = updateSeenWaiting(new Set(), [h], connected);
    expect(first.newcomers).toEqual([waitingKey(waiting)]);
    const repeat = updateSeenWaiting(first.seen, [h], connected);
    expect(repeat.newcomers).toEqual([]);
    h.state = "failed";
    const outage = updateSeenWaiting(repeat.seen, [h], connected);
    expect(outage.newcomers).toEqual([]);
    h.state = "connected";
    expect(updateSeenWaiting(outage.seen, [h], connected).newcomers).toEqual([]);
  });

  it("keeps the episode while only this session's value is stale; stale -> current waiting is not new", () => {
    const kept = session("h1", "a", "waiting");
    const other = session("h1", "b", "idle");
    const h = host("h1", [kept, other]);
    const stale = new Set<string>();
    // Stand-in for `AppState.isSessionStatusCurrent`: host current, session not kept.
    const current = (candidate: Host, s: Session): boolean => connected(candidate) && !stale.has(s.name);
    const first = updateSeenWaiting(new Set(), [h], current);
    expect(first.newcomers).toEqual([waitingKey(kept)]);
    stale.add("a");
    // A kept value is history: not counted, not a newcomer, but still seen.
    expect(waitingSessions([h], current)).toEqual([]);
    other.status = "waiting";
    const during = updateSeenWaiting(first.seen, [h], current);
    expect(during.newcomers).toEqual([waitingKey(other)]);
    expect(during.seen.has(waitingKey(kept))).toBe(true);
    stale.delete("a");
    const after = updateSeenWaiting(during.seen, [h], current);
    expect(after.newcomers).toEqual([]);
    expect(waitingSessions([h], current).map((s) => s.name)).toEqual(["a", "b"]);
    expect(nextWaitingSession([h], null, (candidate, s) => current(candidate, s) && s.name !== "a")?.name).toBe("b");
  });

  it("reports the session again after it was observed not waiting", () => {
    const s = session("h1", "b", "waiting");
    const h = host("h1", [s]);
    const first = updateSeenWaiting(new Set(), [h], connected);
    s.status = "busy";
    const busy = updateSeenWaiting(first.seen, [h], connected);
    s.status = "waiting";
    expect(updateSeenWaiting(busy.seen, [h], connected).newcomers).toEqual([waitingKey(s)]);
  });
});

describe("windowTitle", () => {
  it("prefixes the waiting count and stays bare when none wait", () => {
    expect(windowTitle("aidevbridge", 0)).toBe("aidevbridge");
    expect(windowTitle("aidevbridge", 2)).toBe("(2) aidevbridge");
  });
});

describe("nextWaitingSession", () => {
  it("cycles through waiting sessions only", () => {
    const hosts = [
      host("h1", [
        session("h1", "a", "idle"),
        session("h1", "b", "waiting"),
        session("h1", "c", "waiting"),
      ]),
    ];
    expect(nextWaitingSession(hosts, null, connected)?.name).toBe("b");
    expect(nextWaitingSession(hosts, "h1/b", connected)?.name).toBe("c");
    expect(nextWaitingSession(hosts, "h1/c", connected)?.name).toBe("b");
  });

  it("skips hosts whose status is not current", () => {
    const hosts = [
      host("h1", [session("h1", "b", "waiting")]),
      host("h2", [session("h2", "d", "waiting")]),
    ];
    expect(nextWaitingSession(hosts, "h2/d", (h) => h.id !== "h1")?.name).toBe("d");
  });
});

describe("updateWaitingSince (spec 2026-10-19 §7)", () => {
  it("a running episode keeps its start, a new one starts now, an ended one is dropped", () => {
    const previous = new Map([
      ["a", 100],
      ["gone", 50],
    ]);
    expect(updateWaitingSince(previous, new Set(["a", "b"]), 900)).toEqual(
      new Map([
        ["a", 100],
        ["b", 900],
      ]),
    );
  });
});

describe("waitingByAge (spec 2026-10-19 §7)", () => {
  it("puts the oldest first; without a start it counts now, the same age keeps the sidebar order", () => {
    const h1 = host("h1", [session("h1", "a", "waiting"), session("h1", "b", "waiting"), session("h1", "c", "busy")]);
    const h2 = host("h2", [session("h2", "x", "waiting")]);
    const since = new Map([
      [waitingKey(h1.sessions[1]), 10],
      [waitingKey(h2.sessions[0]), 10],
    ]);
    const names = waitingByAge([h1, h2], connected, (key) => since.get(key), 500).map((s) => s.name);
    expect(names).toEqual(["b", "x", "a"]);
  });

  it("nextWaitingSession with start times follows the order of the waiting lane", () => {
    const h1 = host("h1", [session("h1", "a", "waiting"), session("h1", "b", "waiting")]);
    const since = new Map([
      [waitingKey(h1.sessions[0]), 200],
      [waitingKey(h1.sessions[1]), 100],
    ]);
    const get = (key: string) => since.get(key);
    expect(nextWaitingSession([h1], null, connected, get, 300)?.name).toBe("b");
    expect(nextWaitingSession([h1], "h1/b", connected, get, 300)?.name).toBe("a");
  });
});

// Spec 2026-12-22 §2.
describe("updateFinished", () => {
  const nobodyLooks = (): boolean => false;
  const start: FinishedWork = new Map();

  /** Feeds the statuses of one session one after the other, at 1000, 2000, …;
   * "stale" is a value that is not current. Returns the names reported as new
   * at each step, and since when the session is finished at the end. */
  function course(statuses: Array<string | null>, isLookedAt: (step: number) => boolean = nobodyLooks) {
    let state = start;
    const news = statuses.map((status, step) => {
      const row = session("h1", "a", status === "stale" ? "idle" : status);
      const result = updateFinished(state, [host("h1", [row])], () => status !== "stale", () => isLookedAt(step), (step + 1) * 1000);
      state = result.next;
      return result.newcomers.length;
    });
    return { news, since: state.get(waitingKey(session("h1", "a", null)))?.finishedAt ?? undefined };
  }

  it("Busy, then Idle: finished since that Idle, reported once", () => {
    expect(course(["busy", "busy", "idle", "idle"])).toEqual({ news: [0, 0, 1, 0], since: 3000 });
  });

  it.each([
    ["never seen Busy", ["idle", "idle"]],
    ["Waiting to Idle: the user's own answer", ["busy", "waiting", "idle"]],
    ["Busy to Unknown", ["busy", "unknown", "idle"]],
    ["Busy to Ended", ["busy", "ended"]],
    ["Busy again", ["busy", "idle", "busy"]],
    ["Waiting after the end", ["busy", "idle", "waiting", "idle"]],
    ["ended after the end", ["busy", "idle", "ended"]],
  ])("not finished: %s", (_what, statuses) => {
    expect(course(statuses).since).toBeUndefined();
  });

  it("a status that is not current is no observation: work that ends during an outage counts afterwards", () => {
    expect(course(["busy", "stale", "stale", "idle"])).toEqual({ news: [0, 0, 0, 1], since: 4000 });
    // The start stays the same through an outage.
    expect(course(["busy", "idle", "stale", "idle"])).toEqual({ news: [0, 1, 0, 0], since: 2000 });
  });

  it("not while the user looks, and no longer once they looked, also during an outage", () => {
    expect(course(["busy", "idle", "idle"], (step) => step === 1)).toEqual({ news: [0, 0, 0], since: undefined });
    expect(course(["busy", "idle", "idle", "idle"], (step) => step === 2).since).toBeUndefined();
    expect(course(["busy", "idle", "stale", "idle"], (step) => step === 2).since).toBeUndefined();
  });

  it("Grok's Idle does not count: it shows it while a command still runs", () => {
    const row = (status: string, statusReason: string) => [host("h1", [{ ...session("h1", "a", status), statusReason }])];
    const busy = updateFinished(start, row("busy", "working (Grok title)"), connected, nobodyLooks, 1000);
    const idle = updateFinished(busy.next, row("idle", GROK_IDLE_REASON), connected, nobodyLooks, 2000);
    expect([idle.newcomers, idle.next.size]).toEqual([[], 0]);
  });

  it("another session of the same name and ID, on a restarted server, inherits nothing", () => {
    const row = (status: string, serverPid: number, state: Host["state"] = "connected") => [
      { ...host("h1", [{ ...session("h1", "a", status), serverPid, serverStartTime: 1 }]), state },
    ];
    const step = (previous: FinishedWork, hosts: Host[]) => updateFinished(previous, hosts, connected, nobodyLooks, 1000);
    const busy = step(start, row("busy", 50)).next;
    // The same server after an outage: finished.
    const outage = step(busy, row("busy", 50, "failed")).next;
    expect(step(outage, row("idle", 50)).newcomers).toHaveLength(1);
    // Another server: not, and a finished session does not pass it on either.
    expect(step(outage, row("idle", 51)).newcomers).toEqual([]);
    const done = step(busy, row("idle", 50)).next;
    expect([done.size, step(done, row("idle", 51)).next.size]).toEqual([1, 0]);
  });

  it("finishedSessions: the newest first, and only while the Idle is current", () => {
    const rows = [session("h1", "a", "idle", 1), session("h1", "b", "idle", 2), session("h1", "c", "busy", 3)];
    const since = new Map(rows.map((row, i) => [waitingKey(row), 1000 * (i + 1)]));
    const names = (hosts: Host[]) => finishedSessions(hosts, connected, (key) => since.get(key)).map((row) => row.name);
    expect(names([host("h1", rows)])).toEqual(["b", "a"]);
    expect(names([{ ...host("h1", rows), state: "failed" }])).toEqual([]);
  });
});
