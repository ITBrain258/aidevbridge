// The sentences about sessions in the polite live region, and what counts as
// finished (spec 2026-12-22). The way from the poll to them is in
// `main.test.ts`.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppState, socketOf } from "../state/app-state";
import { waitingKey } from "../state/attention";
import { mountAnnouncements } from "./announcements";

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setTitle: () => Promise.resolve(), requestUserAttention: () => Promise.resolve() }),
  UserAttentionType: { Informational: 2 },
}));

const text = () => document.querySelector("body > [aria-live='polite']")?.textContent;

function setUp() {
  const state = new AppState();
  for (const id of ["h1", "h2"]) {
    state.upsertHost({
      id, runtimeId: `r-${id}`, label: id, hostname: "192.0.2.10", user: "u", port: 22, keyPath: null, authKind: "agent",
      state: "connected", error: null, expanded: true, lastCwd: "/tmp",
      sessions: ["a", "b"].map((name) => ({ name, hostId: id, open: false, inputLocked: false })),
    });
  }
  const handle = mountAnnouncements({ state, statusCurrent: (h, s) => state.isSessionStatusCurrent(h.id, s.name, socketOf(s)) });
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
