// The sentences about sessions in the polite live region, and what counts as
// finished (spec 2026-12-22). The way from the poll to them is in
// `main.test.ts`. At the end, the notification of the system (spec
// 2026-12-23).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppState, socketOf } from "../state/app-state";
import { waitingKey } from "../state/attention";
import { LOOKED_AT_MS, mountAnnouncements } from "./announcements";

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setTitle: () => Promise.resolve(), requestUserAttention: () => Promise.resolve() }),
  UserAttentionType: { Informational: 2 },
}));

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const text = () => document.querySelector("body > [aria-live='polite']")?.textContent;

function setUp({ notifyWaiting = false } = {}) {
  const state = new AppState();
  for (const id of ["h1", "h2"]) {
    state.upsertHost({
      id, runtimeId: `r-${id}`, label: id, hostname: "192.0.2.10", user: "u", port: 22, keyPath: null, authKind: "agent",
      state: "connected", error: null, expanded: true, lastCwd: "/tmp",
      sessions: ["a", "b"].map((name) => ({ name, hostId: id, open: false, inputLocked: false })),
    });
  }
  const handle = mountAnnouncements({ state, statusCurrent: (h, s) => state.isSessionStatusCurrent(h.id, s.name, socketOf(s)), notifyWaiting: () => notifyWaiting });
  const set = (hostId: string, a: string, b: string) =>
    state.setSessionRecords(hostId, [{ name: "a", status: a }, { name: "b", status: b }], Date.now());
  const finished = () =>
    state.hosts.flatMap((h) => h.sessions).filter((s) => handle.finishedSince(waitingKey(s)) !== undefined).map((s) => `${s.hostId}/${s.name}`);
  set("h1", "busy", "busy");
  set("h2", "busy", "busy");
  return { state, handle, set, finished };
}

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  invokeMock.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  document.body.replaceChildren();
});

it("says in one sentence what one task brings, in either order", async () => {
  const { set } = setUp();
  await Promise.resolve();
  // One poll brings the statuses of both sockets like this.
  set("h1", "waiting", "busy");
  set("h2", "idle", "busy");
  expect(text()).toBe("1 waiting. a finished");
  await Promise.resolve();
  set("h1", "waiting", "idle");
  expect(text()).toBe("b finished");
  set("h2", "idle", "waiting");
  expect(text()).toBe("2 waiting. b finished");
});

it("counts the finished sessions of one task together, and says nothing twice", async () => {
  const { set } = setUp();
  await Promise.resolve();
  set("h1", "idle", "busy");
  set("h2", "idle", "busy");
  expect(text()).toBe("2 finished");
  await Promise.resolve();
  document.querySelector("body > [aria-live='polite']")!.textContent = "";
  set("h1", "idle", "busy");
  expect(text()).toBe("");
});

it("Clear leaves a finished session alone that is not shown, because its host is away", () => {
  const { state, handle, set, finished } = setUp();
  set("h1", "idle", "busy");
  set("h2", "idle", "busy");
  state.markStatusStale("h2");
  handle.clearFinished();
  expect(finished()).toEqual(["h2/a"]);
});

it("a window that comes to the front redraws only when a finished session was looked at", () => {
  vi.useFakeTimers();
  try {
    const { state, handle, set, finished } = setUp();
    state.openSession("h1", "a");
    const redraw = vi.fn();
    state.subscribe(redraw);
    handle.windowFocused();
    vi.advanceTimersByTime(LOOKED_AT_MS);
    expect(redraw).not.toHaveBeenCalled();

    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    set("h1", "idle", "idle");
    expect(finished()).toEqual(["h1/a", "h1/b"]);
    redraw.mockClear();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    // The user is about to click in the list: the row stays there so long.
    document.body.insertAdjacentHTML("beforeend", '<div class="sb-lane"><button></button></div>');
    const row = document.querySelector<HTMLElement>(".sb-lane button")!;
    row.focus();
    handle.windowFocused();
    vi.advanceTimersByTime(3 * LOOKED_AT_MS);
    expect(finished()).toEqual(["h1/a", "h1/b"]);
    expect(redraw).not.toHaveBeenCalled();
    row.blur();
    vi.advanceTimersByTime(LOOKED_AT_MS);
    expect(finished()).toEqual(["h1/b"]);
    expect(redraw).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("work that ends right after the window came to the front is not announced: the user is looking", async () => {
  const { state, handle, set, finished } = setUp();
  state.openSession("h1", "a");
  await Promise.resolve();
  handle.windowFocused();
  set("h1", "idle", "busy");
  expect([finished(), text()]).toEqual([[], ""]);
});

describe("the notification of the system", () => {
  /** What was sent to the backend: a title with its text, "quiet" without a
   * banner, or null when it was taken away. */
  const sent = () => invokeMock.mock.calls.map(([command, args]) => {
    expect(command).toBe("waiting_notification");
    const { title, body, quiet } = args.notification ?? {};
    return args.notification && [title, body, ...(quiet ? ["quiet"] : [])];
  });
  const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  const background = () => vi.spyOn(document, "hasFocus").mockReturnValue(false);

  it("is off unless the user turned it on", async () => {
    const { set } = setUp();
    background();
    set("h1", "waiting", "busy");
    await settle();
    expect(sent()).toEqual([]);
  });

  it("names the session and its host, and only while the window is not in front", async () => {
    const { set } = setUp({ notifyWaiting: true });
    set("h1", "waiting", "busy");
    await settle();
    expect(sent()).toEqual([]);

    background();
    set("h2", "waiting", "busy");
    await settle();
    // h1/a has waited since before the window went to the background.
    expect(sent()).toEqual([["a is waiting", "h2"]]);
    set("h2", "waiting", "busy");
    await settle();
    expect(sent()).toHaveLength(1);
  });

  it("puts what started to wait since into one, and says it once per task", async () => {
    const { set } = setUp({ notifyWaiting: true });
    background();
    set("h1", "waiting", "busy");
    set("h2", "busy", "waiting");
    await settle();
    expect(sent()).toEqual([["2 sessions are waiting", "a · h1, b · h2"]]);
    set("h1", "waiting", "waiting");
    await settle();
    expect(sent()[1]).toEqual(["3 sessions are waiting", "a · h1, b · h1, b · h2"]);
  });

  it("names only those that still wait, without a new banner", async () => {
    const { set } = setUp({ notifyWaiting: true });
    background();
    set("h1", "waiting", "waiting");
    await settle();
    set("h1", "busy", "waiting");
    await settle();
    expect(sent()).toEqual([["2 sessions are waiting", "a · h1, b · h1"], ["b is waiting", "h1", "quiet"]]);
    // One task answers one and brings another: that is a banner.
    set("h1", "waiting", "idle");
    await settle();
    expect(sent()[2]).toEqual(["a is waiting", "h1"]);
  });

  it("keeps naming a session whose status is stale", async () => {
    const { state, set } = setUp({ notifyWaiting: true });
    background();
    set("h1", "waiting", "busy");
    await settle();
    state.markStatusStale("h1");
    set("h2", "waiting", "busy");
    await settle();
    expect(sent()[1]).toEqual(["2 sessions are waiting", "a · h1, a · h2"]);
    set("h1", "waiting", "busy");
    set("h2", "busy", "busy");
    await settle();
    expect(sent()[2]).toEqual(["a is waiting", "h1", "quiet"]);
  });

  it("goes when none of its sessions waits any more, not while a status is stale", async () => {
    const { state, set } = setUp({ notifyWaiting: true });
    background();
    set("h1", "waiting", "busy");
    set("h2", "waiting", "busy");
    await settle();
    set("h1", "busy", "busy");
    state.markStatusStale("h2");
    await settle();
    expect(sent()[1]).toEqual(["a is waiting", "h2", "quiet"]);
    set("h2", "idle", "busy");
    await settle();
    expect(sent()[2]).toBeNull();
    set("h2", "idle", "idle");
    await settle();
    expect(sent()).toHaveLength(3);
  });

  it("goes when the window comes to the front, in this order even if the backend is slow", async () => {
    const { handle, set } = setUp({ notifyWaiting: true });
    background();
    let shown!: () => void;
    invokeMock.mockReturnValueOnce(new Promise<void>((done) => { shown = done; }));
    set("h1", "waiting", "busy");
    await settle();
    handle.windowFocused();
    await settle();
    expect(sent()).toHaveLength(1);
    shown();
    await settle();
    expect(sent()).toEqual([["a is waiting", "h1"], null]);
    handle.windowFocused();
    await settle();
    expect(sent()).toHaveLength(2);
  });

  it("counts the focused tile as well while the window is in the background", async () => {
    const { state, set } = setUp({ notifyWaiting: true });
    state.openSession("h1", "a");
    set("h1", "waiting", "busy");
    await settle();
    expect(sent()).toEqual([]);

    set("h1", "busy", "busy");
    background();
    set("h1", "waiting", "busy");
    await settle();
    expect(sent()).toEqual([["a is waiting", "h1"]]);
  });

  it("a refused one does not hold up the next", async () => {
    const { set } = setUp({ notifyWaiting: true });
    background();
    invokeMock.mockRejectedValueOnce("0x803E0105");
    set("h1", "waiting", "busy");
    await settle();
    set("h2", "waiting", "busy");
    await settle();
    expect(sent()).toHaveLength(2);
  });
});
