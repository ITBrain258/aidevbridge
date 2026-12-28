// @vitest-environment node
import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppState } from "./app-state";
import { createSessionLists, type SessionLists } from "./session-lists";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("session status reads across connections", () => {
  let state: AppState;
  let lists: SessionLists;
  const command = vi.mocked(invoke);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("document", { getElementById: () => ({}) });
    command.mockReset();
    state = new AppState();
    state.upsertHost({
      id: "h", runtimeId: "old", label: "H", hostname: "server", user: "u", port: 22,
      keyPath: null, authKind: "agent", state: "connected", error: null, expanded: true, lastCwd: "", sessions: [],
    });
    lists = createSessionLists({ state, connectGeneration: () => 1, onListed: vi.fn() });
  });

  afterEach(() => {
    lists.dispose();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps the previous sessions but marks their status stale when Windows rejects an unsupported psmux", async () => {
    state.setSessionRecords("h", [{ name: "own" }], 100);
    command.mockRejectedValueOnce({ code: "unsupported_psmux", message: "unsupported", control_generation: 0 });
    await lists.refreshSessions("h");
    expect(state.newSessionBlock("h")).toBe("unsupported_psmux");
    expect(state.statusFreshnessForHost("h").stale).toBe(true);
    expect(state.hosts[0].sessions[0].name).toBe("own");
    lists.scheduleStatusPoll("h");
    await vi.advanceTimersByTimeAsync(4000);
    expect(command).toHaveBeenCalledTimes(1);
  });

  it("uses the generation on an individual socket error, independently for each socket", async () => {
    state.setSessionRecords("h", [{ name: "own" }], 100);
    state.setSessionRecords("h", [{ name: "foreign" }], 100, "default");
    const failure = (generation: number) => ({
      poll: null, error: { code: "other", message: "poll failed", control_generation: generation },
    });
    command.mockResolvedValue({ own: failure(1), default: failure(0) });
    lists.scheduleStatusPoll("h");
    await vi.advanceTimersByTimeAsync(2000);
    expect(state.statusFreshnessForHost("h").stale).toBe(false);
    expect(state.statusFreshnessForHost("h", "default").stale).toBe(true);
  });

  it.each(["poll", "list"])("an outstanding %s from the previous runtime cannot stall the current runtime", async (kind) => {
    let reject!: (error: unknown) => void;
    const slow = new Promise<never>((_, fail) => { reject = fail; });
    command.mockReturnValueOnce(slow);
    if (kind === "list") void lists.refreshSessions("h");
    lists.scheduleStatusPoll("h");
    await vi.advanceTimersByTimeAsync(2000);
    expect(command).toHaveBeenCalledTimes(1);
    lists.stopStatusPoll("h");
    state.setRuntimeId("h", "new");
    state.setSessionRecords("h", [{ name: "current" }], 200);
    command.mockResolvedValue({ own: { poll: null, error: { code: "other", message: "stale", control_generation: 1 } }, default: null });
    lists.scheduleStatusPoll("h");
    await vi.advanceTimersByTimeAsync(2000);
    expect(command).toHaveBeenLastCalledWith("poll_status", expect.objectContaining({ hostId: "new" }));
    reject("old connection closed");
    await vi.advanceTimersByTimeAsync(2000);
    expect(command).toHaveBeenCalledTimes(3);
    expect(state.statusFreshnessForHost("h").stale).toBe(false);
    expect(state.sessionListForHost("h").status).toBe("current");
  });
});
