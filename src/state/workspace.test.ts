// @vitest-environment node
// The workspace (UX spec §7.1, §7.2): checking the read state, deriving it
// from AppState, comparing, writing debounced; saved tiles wait for their
// host, `connected` follows the events.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppState, type Host } from "./app-state";
import { MAX_TILES, MAX_TILES_PER_HOST } from "./tile-assignment";
import type { WorkspaceDto } from "../views/types";
import {
  RESTORE_HOLD_MS,
  WORKSPACE_PERSIST_MS,
  connectInOrder,
  createWorkspaceSync,
  createWorkspaceWriter,
  insertionIndex,
  readWorkspace,
  sameWorkspace,
  withRecentDir,
  workspaceFromState,
  type WorkspaceExtras,
  type WorkspaceSync,
} from "./workspace";

function host(id: string, overrides: Partial<Host> = {}, sessions: string[] = []): Host {
  return {
    id,
    runtimeId: null,
    label: id,
    hostname: `${id}.example`,
    user: "u",
    port: 22,
    keyPath: null,
    authKind: "agent",
    state: "disconnected",
    error: null,
    expanded: false,
    lastCwd: "",
    sessions: sessions.map((name) => ({ name, hostId: id, open: false, inputLocked: false })),
    ...overrides,
  };
}

function workspace(overrides: Partial<WorkspaceDto> = {}): WorkspaceDto {
  return {
    layout: 1,
    tiles_version: 2,
    sidebar_collapsed: false,
    expanded: [],
    connected: [],
    tiles: [],
    dirs: {},
    ...overrides,
  };
}

/** What the workspace keeps besides AppState. */
function extras(overrides: Partial<WorkspaceExtras> = {}): WorkspaceExtras {
  return { sidebarCollapsed: false, connected: [], pendingTiles: [], dirs: {}, ...overrides };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** A host is connected and its list is there -- as after `connectHost`. */
function listHost(state: AppState, hostId: string, sessions: string[]): void {
  state.setRuntimeId(hostId, `r-${hostId}`);
  state.setHostState(hostId, "connected");
  state.setSessions(hostId, sessions);
}

describe("readWorkspace: the read state", () => {
  it("returns null without a usable object", () => {
    for (const raw of [undefined, null, "workspace", 4, []]) expect(readWorkspace(raw, ["a"])).toBeNull();
  });

  it("sets missing or unusable fields to the default", () => {
    expect(readWorkspace({}, ["a"])).toEqual(workspace());
    expect(
      readWorkspace(
        { layout: 3, sidebar_collapsed: "yes", expanded: "a", connected: null, tiles: {}, dirs: [] },
        ["a"],
      ),
    ).toEqual(workspace());
  });

  it("accepts a complete state", () => {
    const stored = workspace({
      layout: 2,
      sidebar_collapsed: true,
      expanded: ["a"],
      connected: ["a", "b"],
      tiles: [
        { slot: 0, host_id: "a", session: "s1" },
        { slot: 2, host_id: "b", session: "s2" },
      ],
      dirs: { a: { last: "/home/m", recent: ["/home/m"] } },
    });
    expect(readWorkspace(stored, ["a", "b"])).toEqual(stored);
  });

  it("leaves out entries of unknown hosts, but passes dirs through unchanged", () => {
    const dirs = { a: { last: "/srv", recent: ["/srv", "/tmp"] }, gone: { last: null, recent: ["/opt"] } };
    const read = readWorkspace(
      {
        layout: 2,
        sidebar_collapsed: false,
        expanded: ["a", "gone"],
        connected: ["gone", "a"],
        tiles: [
          { slot: 0, host_id: "a", session: "s1" },
          { slot: 1, host_id: "gone", session: "s1" },
        ],
        dirs,
      },
      ["a"],
    );
    expect(read).toEqual(
      workspace({
        layout: 1,
        expanded: ["a"],
        connected: ["a"],
        tiles: [{ slot: 0, host_id: "a", session: "s1" }],
        dirs,
      }),
    );
  });

  it("keeps each slot unique and each session in at most one slot, ordered by slot", () => {
    const read = readWorkspace(
      {
        tiles_version: 2,
        tiles: [
          { slot: 3, host_id: "a", session: "s4" },
          { slot: 0, host_id: "a", session: "s1" },
          { slot: 0, host_id: "a", session: "s2" },
          { slot: 1, host_id: "a", session: "s1" },
          { slot: 2, host_id: "b", session: "s1" },
        ],
      },
      ["a", "b"],
    );
    expect(read?.tiles).toEqual([
      { slot: 0, host_id: "a", session: "s1" },
      { slot: 2, host_id: "b", session: "s1" },
      { slot: 3, host_id: "a", session: "s4" },
    ]);
  });

  it("drops slots outside 0 to 8, fractions and entries without a session", () => {
    const read = readWorkspace(
      {
        tiles_version: 2,
        tiles: [
          { slot: 9, host_id: "a", session: "s1" },
          { slot: -1, host_id: "a", session: "s2" },
          { slot: 1.5, host_id: "a", session: "s3" },
          { slot: "1", host_id: "a", session: "s4" },
          { slot: 1, host_id: "a", session: "" },
          { slot: 2, host_id: "a" },
          null,
          { slot: 3, host_id: "a", session: "ok" },
        ],
      },
      ["a"],
    );
    expect(read?.tiles).toEqual([{ slot: 3, host_id: "a", session: "ok" }]);
  });

  it("keeps each host in expanded and connected at most once", () => {
    const read = readWorkspace({ expanded: ["a", "a", "b", 7, "a"], connected: ["b", "a", "b"] }, ["a", "b"]);
    expect(read?.expanded).toEqual(["a", "b"]);
    expect(read?.connected).toEqual(["b", "a"]);
  });

  it("opens from an old file only the slots its layout showed (spec 2026-10-19 §4.6)", () => {
    const tiles = [0, 1, 2, 3].map((slot) => ({ slot, host_id: "a", session: `s${slot}` }));
    expect(readWorkspace({ layout: 1, tiles }, ["a"])).toEqual(workspace({ tiles: [tiles[0]] }));
    expect(readWorkspace({ layout: 2, tiles, tiles_version: 1 }, ["a"])?.tiles).toEqual(tiles.slice(0, 2));
    // Only the number 2 marks the tile list; the string counts as old.
    expect(readWorkspace({ layout: 2, tiles, tiles_version: "2" }, ["a"])?.tiles).toEqual(tiles.slice(0, 2));
    expect(readWorkspace({ layout: 4, tiles }, ["a"])?.tiles).toEqual(tiles);
  });

  it("opens all tiles from a new file, three as well as nine, whatever the layout (spec 2026-10-19 §10.1)", () => {
    const tiles = Array.from({ length: 9 }, (_, slot) => ({ slot, host_id: "a", session: `s${slot}` }));
    expect(readWorkspace({ layout: 4, tiles_version: 2, tiles }, ["a"])?.tiles).toEqual(tiles);
    expect(readWorkspace({ layout: 1, tiles_version: 2, tiles }, ["a"])?.tiles).toEqual(tiles);
    // The app writes three tiles with the derived layout 2; only
    // tiles_version keeps slot 2 open.
    expect(readWorkspace({ layout: 2, tiles_version: 2, tiles: tiles.slice(0, 3) }, ["a"])?.tiles).toEqual(tiles.slice(0, 3));
  });
});

describe("insertionIndex (spec 2026-10-19 §4.6)", () => {
  it("without anchors: at the saved slot, at most at the end", () => {
    expect(insertionIndex([], 3)).toBe(0);
    expect(insertionIndex([null, null], 1)).toBe(1);
    expect(insertionIndex([null, null], 8)).toBe(2);
  });

  it("behind the last tile with a smaller slot, otherwise before the first one with a larger slot", () => {
    expect(insertionIndex([3, 5], 4)).toBe(1);
    expect(insertionIndex([3, 5], 0)).toBe(0);
    expect(insertionIndex([3, 5], 8)).toBe(2);
    expect(insertionIndex([0, null, 2], 1)).toBe(1);
  });
});

describe("workspaceFromState: the state from AppState", () => {
  function stateWithHosts(): AppState {
    const state = new AppState();
    state.upsertHost(host("a", { expanded: true }, ["s1", "s2"]));
    state.upsertHost(host("b", {}, ["s3"]));
    state.upsertHost(host("c", { expanded: true }, ["s4"]));
    return state;
  }

  it("derives the layout, reads expanded hosts in sidebar order and the tiles in display order", () => {
    const state = stateWithHosts();
    state.openSession("c", "s4");
    state.openSession("a", "s2");

    const ws = workspaceFromState(state, extras());

    expect(ws.layout).toBe(2);
    expect(ws.expanded).toEqual(["a", "c"]);
    expect(ws.tiles).toEqual([
      { slot: 0, host_id: "c", session: "s4" },
      { slot: 1, host_id: "a", session: "s2" },
    ]);
  });

  it("reads the sidebar, connected and dirs from the extras and returns copies", () => {
    const state = stateWithHosts();
    const held = extras({
      sidebarCollapsed: true,
      connected: ["b", "a"],
      dirs: { a: { last: "/srv", recent: ["/srv"] } },
    });

    const ws = workspaceFromState(state, held);
    ws.connected.push("c");
    ws.dirs.a.recent.push("/tmp");

    expect(ws.sidebar_collapsed).toBe(true);
    expect(ws.connected).toEqual(["b", "a", "c"]);
    expect(held.connected).toEqual(["b", "a"]);
    expect(held.dirs).toEqual({ a: { last: "/srv", recent: ["/srv"] } });
  });

  it("merges waiting tiles in at their position, at most at the end (spec 2026-10-19 §4.6)", () => {
    const state = stateWithHosts();
    state.openSession("a", "s1");

    const ws = workspaceFromState(
      state,
      extras({
        pendingTiles: [
          { slot: 3, host_id: "c", session: "s4" },
          { slot: 0, host_id: "b", session: "s3" },
        ],
      }),
    );

    expect(ws.tiles).toEqual([
      { slot: 0, host_id: "b", session: "s3" },
      { slot: 1, host_id: "c", session: "s4" },
      { slot: 2, host_id: "a", session: "s1" },
    ]);
    expect(ws.layout).toBe(2);
  });

  it("layout: 4 from four tiles, 2 for two or three, otherwise 1", () => {
    const state = new AppState();
    state.upsertHost(host("a", {}, ["s1", "s2", "s3", "s4"]));
    const layouts = [workspaceFromState(state, extras()).layout];
    for (const name of ["s1", "s2", "s3", "s4"]) {
      state.openSession("a", name);
      layouts.push(workspaceFromState(state, extras()).layout);
    }
    expect(layouts).toEqual([1, 1, 2, 2, 4]);
  });

  it("a waiting tile pushes no open one out of the file: at most nine slots (spec 2026-10-19 §4.6)", () => {
    const state = new AppState();
    for (const id of ["a", "b", "c"]) state.upsertHost(host(id, {}, ["s1", "s2", "s3"]));
    for (const id of ["a", "b", "c"]) for (const name of ["s1", "s2", "s3"]) state.openSession(id, name);
    expect(state.tiles).toHaveLength(9);

    const ws = workspaceFromState(state, extras({ pendingTiles: [{ slot: 0, host_id: "c", session: "waiting" }] }));

    expect(ws.tiles.map((tile) => `${tile.host_id}/${tile.session}`)).toEqual(state.tiles.map((tile) => tile.sessionKey));
  });

  it("without waiting tiles there are only the open ones: a closed tile does not come back", () => {
    const state = stateWithHosts();
    state.openSession("a", "s1");
    const before = workspaceFromState(state, extras());
    state.closeTile(state.tiles[0].id);

    expect(before.tiles).toEqual([{ slot: 0, host_id: "a", session: "s1" }]);
    expect(workspaceFromState(state, extras()).tiles).toEqual([]);
  });

  it("writes no duplicates and no unknown hosts", () => {
    const state = stateWithHosts();
    state.openSession("a", "s1");

    const ws = workspaceFromState(
      state,
      extras({
        connected: ["a", "gone"],
        pendingTiles: [
          { slot: 2, host_id: "a", session: "s1" },
          { slot: 3, host_id: "gone", session: "x" },
        ],
      }),
    );

    expect(ws.tiles).toEqual([{ slot: 0, host_id: "a", session: "s1" }]);
    expect(ws.connected).toEqual(["a"]);
  });

  it("writes tiles_version 2", () => {
    expect(workspaceFromState(stateWithHosts(), extras()).tiles_version).toBe(2);
  });
});

describe("sameWorkspace", () => {
  const base = workspace({
    layout: 2,
    expanded: ["a", "b"],
    connected: ["a", "c"],
    tiles: [
      { slot: 0, host_id: "a", session: "s1" },
      { slot: 1, host_id: "c", session: "s2" },
    ],
    dirs: { a: { last: "/srv", recent: ["/srv", "/tmp"] } },
  });

  it("is equal for equal content, whatever the order in expanded, connected and tiles", () => {
    expect(
      sameWorkspace(
        base,
        workspace({
          layout: 2,
          expanded: ["b", "a"],
          connected: ["c", "a"],
          tiles: [
            { slot: 1, host_id: "c", session: "s2" },
            { slot: 0, host_id: "a", session: "s1" },
          ],
          dirs: { a: { last: "/srv", recent: ["/srv", "/tmp"] } },
        }),
      ),
    ).toBe(true);
  });

  it.each<[string, Partial<WorkspaceDto>]>([
    ["layout", { layout: 4 }],
    ["sidebar_collapsed", { sidebar_collapsed: true }],
    ["expanded", { expanded: ["a"] }],
    ["connected", { connected: ["a", "c", "b"] }],
    ["the session of a tile", { tiles: [{ slot: 0, host_id: "a", session: "s9" }, { slot: 1, host_id: "c", session: "s2" }] }],
    ["the slot of a tile", { tiles: [{ slot: 0, host_id: "a", session: "s1" }, { slot: 3, host_id: "c", session: "s2" }] }],
    ["dirs.last", { dirs: { a: { last: "/tmp", recent: ["/srv", "/tmp"] } } }],
    ["the order in dirs.recent", { dirs: { a: { last: "/srv", recent: ["/tmp", "/srv"] } } }],
    ["a new host in dirs", { dirs: { a: { last: "/srv", recent: ["/srv", "/tmp"] }, b: { last: null, recent: [] } } }],
  ])("detects a change in %s", (_name, change) => {
    expect(sameWorkspace(base, { ...base, ...change })).toBe(false);
  });

  it("tells tiles_version apart", () => {
    expect(sameWorkspace(workspace(), workspace({ tiles_version: 1 }))).toBe(false);
  });
});

describe("createWorkspaceWriter: debounced and only on a change", () => {
  let write: ReturnType<typeof vi.fn<(ws: WorkspaceDto) => Promise<void>>>;

  beforeEach(() => {
    vi.useFakeTimers();
    write = vi.fn<(ws: WorkspaceDto) => Promise<void>>().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  function written(): WorkspaceDto[] {
    return write.mock.calls.map(([ws]) => ws);
  }

  it("writes nothing while the state equals the stored one", async () => {
    const writer = createWorkspaceWriter(write, WORKSPACE_PERSIST_MS, workspace({ layout: 2 }));
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).not.toHaveBeenCalled();
  });

  it("writes exactly once 500 ms after the last change, with the last state", async () => {
    const writer = createWorkspaceWriter(write, WORKSPACE_PERSIST_MS, workspace());
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(300);
    writer.schedule(workspace({ layout: 4 }));
    await vi.advanceTimersByTimeAsync(499);
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(written()).toEqual([workspace({ layout: 4 })]);
  });

  it("an unchanged state does not push the write back", async () => {
    const writer = createWorkspaceWriter(write, WORKSPACE_PERSIST_MS, workspace());
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(400);
    // A status poll, say: AppState notifies, the workspace is the same.
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(100);
    expect(written()).toEqual([workspace({ layout: 2 })]);
  });

  it("returning to the stored state within 500 ms writes nothing", async () => {
    const writer = createWorkspaceWriter(write, WORKSPACE_PERSIST_MS, workspace());
    writer.schedule(workspace({ layout: 2 }));
    writer.schedule(workspace());
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).not.toHaveBeenCalled();
  });

  it("after the write the new state counts as stored", async () => {
    const writer = createWorkspaceWriter(write, WORKSPACE_PERSIST_MS, workspace());
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(500);
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(500);
    writer.schedule(workspace());
    await vi.advanceTimersByTimeAsync(500);
    expect(written()).toEqual([workspace({ layout: 2 }), workspace()]);
  });

  it("without a stored state the first plan already writes", async () => {
    const writer = createWorkspaceWriter(write);
    writer.schedule(workspace());
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    expect(written()).toEqual([workspace()]);
  });

  // UX spec §7.1: the status poll never causes a write -- not even when
  // settings.toml cannot be written for good.
  it("after a failed write the same state is tried again only after a real change", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    write.mockRejectedValue("read-only folder");
    const writer = createWorkspaceWriter(write, WORKSPACE_PERSIST_MS, workspace());
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(500);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("read-only folder"));

    // Each further notification with the same state, say a status poll.
    for (let i = 0; i < 3; i++) {
      writer.schedule(workspace({ layout: 2 }));
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(written()).toEqual([workspace({ layout: 2 })]);
    expect(warn).toHaveBeenCalledTimes(1);

    // A real change writes -- also the one back to the failed state.
    writer.schedule(workspace({ layout: 4 }));
    await vi.advanceTimersByTimeAsync(500);
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(500);
    expect(written()).toEqual([workspace({ layout: 2 }), workspace({ layout: 4 }), workspace({ layout: 2 })]);
    warn.mockRestore();
  });

  it("after a failed write the file holds the old state: returning to it writes nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    write.mockRejectedValueOnce("disk full");
    const writer = createWorkspaceWriter(write, WORKSPACE_PERSIST_MS, workspace());
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(500);

    writer.schedule(workspace());
    await vi.advanceTimersByTimeAsync(500);
    expect(written()).toEqual([workspace({ layout: 2 })]);

    // The failed state does not count as stored: when it comes again, it is
    // written.
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(500);
    expect(written()).toEqual([workspace({ layout: 2 }), workspace({ layout: 2 })]);
    warn.mockRestore();
  });

  it("writes at most once at a time and does not lose a return during the write", async () => {
    let finish!: () => void;
    write.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    const writer = createWorkspaceWriter(write, WORKSPACE_PERSIST_MS, workspace());
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(500);
    expect(written()).toEqual([workspace({ layout: 2 })]);

    // Back to the old state while the write runs: the file is about to hold
    // layout 2, so this is a change ...
    writer.schedule(workspace());
    await vi.advanceTimersByTimeAsync(500);
    // ... that is written only after the write in progress.
    expect(write).toHaveBeenCalledTimes(1);
    finish();
    await settle();
    expect(written()).toEqual([workspace({ layout: 2 }), workspace()]);
  });

  it("a new write forgets an earlier failure: the return during the write is written", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let failFirst!: (reason: unknown) => void;
    let finishSecond!: () => void;
    write
      .mockImplementationOnce(() => new Promise<void>((_, reject) => (failFirst = reject)))
      .mockImplementationOnce(() => new Promise<void>((resolve) => (finishSecond = resolve)));
    const writer = createWorkspaceWriter(write, WORKSPACE_PERSIST_MS, workspace());
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(500);
    writer.schedule(workspace({ layout: 4 }));
    failFirst("disk full");
    await settle();
    await vi.advanceTimersByTimeAsync(500);
    expect(written()).toEqual([workspace({ layout: 2 }), workspace({ layout: 4 })]);

    // Back to layout 2 while layout 4 is being written.
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(500);
    finishSecond();
    await settle();
    expect(written()).toEqual([workspace({ layout: 2 }), workspace({ layout: 4 }), workspace({ layout: 2 })]);
    warn.mockRestore();
  });

  it("if the write in progress fails, the return to the old state writes nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let fail!: (reason: unknown) => void;
    write.mockImplementationOnce(() => new Promise<void>((_, reject) => (fail = reject)));
    const writer = createWorkspaceWriter(write, WORKSPACE_PERSIST_MS, workspace());
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(500);
    writer.schedule(workspace());
    await vi.advanceTimersByTimeAsync(500);

    fail("disk full");
    await settle();

    // The file still holds the old state -- exactly the one the app shows.
    expect(written()).toEqual([workspace({ layout: 2 })]);
    warn.mockRestore();
  });

  it("after a return during a failing write, the same change writes again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let fail!: (reason: unknown) => void;
    write.mockImplementationOnce(() => new Promise<void>((_, reject) => (fail = reject)));
    const writer = createWorkspaceWriter(write, WORKSPACE_PERSIST_MS, workspace());
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(500);
    // Back to the stored state while layout 2 is still being written.
    writer.schedule(workspace());
    fail("disk full");
    await settle();
    await vi.advanceTimersByTimeAsync(500);
    expect(written()).toEqual([workspace({ layout: 2 })]);

    // The file holds the old state: a new change to layout 2 is a real change,
    // not a repeat of the failed write.
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(500);
    expect(written()).toEqual([workspace({ layout: 2 }), workspace({ layout: 2 })]);
    warn.mockRestore();
  });

  it("flush writes at once and only once", async () => {
    const writer = createWorkspaceWriter(write, WORKSPACE_PERSIST_MS, workspace());
    writer.schedule(workspace({ layout: 4 }));
    await writer.flush();
    expect(written()).toEqual([workspace({ layout: 4 })]);
    await vi.advanceTimersByTimeAsync(1000);
    await writer.flush();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("dispose drops a pending write", async () => {
    const writer = createWorkspaceWriter(write, WORKSPACE_PERSIST_MS, workspace());
    writer.schedule(workspace({ layout: 4 }));
    writer.dispose();
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).not.toHaveBeenCalled();
  });

  it("dispose during a write in progress: nothing is written afterwards", async () => {
    let finish!: () => void;
    write.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    const writer = createWorkspaceWriter(write, WORKSPACE_PERSIST_MS, workspace());
    writer.schedule(workspace({ layout: 2 }));
    await vi.advanceTimersByTimeAsync(500);
    // Planned while layout 2 is being written; this write waits for that one.
    writer.schedule(workspace({ layout: 4 }));
    await vi.advanceTimersByTimeAsync(500);

    writer.dispose();
    finish();
    await settle();
    writer.schedule(workspace());
    await vi.advanceTimersByTimeAsync(1000);
    expect(written()).toEqual([workspace({ layout: 2 })]);
  });
});

describe("withRecentDir: the directories after a create (UX spec §7.6)", () => {
  it("sets the directory as the one used last and first in recent", () => {
    expect(withRecentDir(null, "/srv/app")).toEqual({ last: "/srv/app", recent: ["/srv/app"] });
    expect(withRecentDir({ last: "/a", recent: ["/a", "/b"] }, "/c")).toEqual({ last: "/c", recent: ["/c", "/a", "/b"] });
  });

  it("keeps each directory at most once: a known one moves to the front", () => {
    expect(withRecentDir({ last: "/a", recent: ["/a", "/b", "/c"] }, "/b")).toEqual({ last: "/b", recent: ["/b", "/a", "/c"] });
    // A duplicate from a file edited by hand disappears as well.
    expect(withRecentDir({ last: "/a", recent: ["/a", "/b", "/a"] }, "/c").recent).toEqual(["/c", "/a", "/b"]);
  });

  it("keeps at most five, the oldest are dropped", () => {
    const entry = { last: "/1", recent: ["/1", "/2", "/3", "/4", "/5"] };
    expect(withRecentDir(entry, "/6").recent).toEqual(["/6", "/1", "/2", "/3", "/4"]);
  });

  it("does not change the old entry", () => {
    const entry = { last: "/a", recent: ["/a"] };
    withRecentDir(entry, "/b");
    expect(entry).toEqual({ last: "/a", recent: ["/a"] });
  });

  it("keeps a directory with and without a trailing slash as one; the root stays the root", () => {
    expect(withRecentDir({ last: "/srv/app", recent: ["/srv/app", "/tmp"] }, "/srv/app/")).toEqual({
      last: "/srv/app",
      recent: ["/srv/app", "/tmp"],
    });
    // Older entries with a slash become one with the new one too.
    expect(withRecentDir({ last: "/a/", recent: ["/a/", "/b//"] }, "/a").recent).toEqual(["/a", "/b"]);
    expect(withRecentDir(null, "/")).toEqual({ last: "/", recent: ["/"] });
    expect(withRecentDir(null, "//")).toEqual({ last: "/", recent: ["/"] });
  });
});

describe("connectInOrder: at most three connections at once", () => {
  function deferred() {
    let resolve!: () => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<void>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  it("starts at most three at once, in the given order", async () => {
    const pending = new Map<string, ReturnType<typeof deferred>>();
    const started: string[] = [];
    let done = false;
    void connectInOrder(["a", "b", "c", "d", "e"], (hostId) => {
      started.push(hostId);
      const entry = deferred();
      pending.set(hostId, entry);
      return entry.promise;
    }).then(() => {
      done = true;
    });
    await settle();
    expect(started).toEqual(["a", "b", "c"]);

    pending.get("b")!.resolve();
    await settle();
    expect(started).toEqual(["a", "b", "c", "d"]);

    pending.get("a")!.resolve();
    pending.get("c")!.resolve();
    await settle();
    expect(started).toEqual(["a", "b", "c", "d", "e"]);
    expect(done).toBe(false);

    pending.get("d")!.resolve();
    pending.get("e")!.resolve();
    await settle();
    expect(done).toBe(true);
  });

  it("continues with the others after a failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const started: string[] = [];
    await connectInOrder(["a", "b", "c", "d"], async (hostId) => {
      started.push(hostId);
      if (hostId === "a") throw new Error("boom");
    });
    expect(started).toEqual(["a", "b", "c", "d"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("boom"));
    warn.mockRestore();
  });
});

describe("createWorkspaceSync: the saved workspace while the app runs", () => {
  let state: AppState;
  let collapsed: boolean;
  let write: ReturnType<typeof vi.fn<(ws: WorkspaceDto) => Promise<void>>>;
  let sync: WorkspaceSync;

  beforeEach(() => {
    vi.useFakeTimers();
    state = new AppState();
    state.upsertHost(host("a", { authKind: "key", keyPath: "C:/keys/a" }));
    state.upsertHost(host("b", { authKind: "password" }));
    state.upsertHost(host("c", { authKind: "agent" }));
    collapsed = false;
    write = vi.fn<(ws: WorkspaceDto) => Promise<void>>().mockResolvedValue(undefined);
    sync = createWorkspaceSync({
      state,
      write,
      sidebarCollapsed: () => collapsed,
      setSidebarCollapsed: (value) => {
        collapsed = value;
        sync.changed();
      },
    });
    state.subscribe(() => sync.changed());
  });

  afterEach(() => {
    sync.dispose();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  function written(): WorkspaceDto[] {
    return write.mock.calls.map(([ws]) => ws);
  }

  const SAVED = workspace({
    layout: 2,
    sidebar_collapsed: true,
    expanded: ["c", "a"],
    connected: ["c", "b", "a"],
    tiles: [
      { slot: 0, host_id: "a", session: "s1" },
      { slot: 1, host_id: "b", session: "x" },
      { slot: 2, host_id: "a", session: "s2" },
    ],
    dirs: { a: { last: "/srv", recent: ["/srv"] } },
  });

  it("discards old folders and pending tiles even if the workspace arrives after a target change", async () => {
    await sync.changeTarget("a", async () => {});
    sync.start(SAVED, true);
    state.setSessions("a", ["s1", "s2"]);
    sync.hostListed("a");
    expect(state.tiles).toEqual([]);
    expect(sync.dirs("a")).toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    expect(written()[0].tiles).toEqual([{ slot: 0, host_id: "b", session: "x" }]);
  });

  it("orders the old snapshot before a target change and resumes with the new one", async () => {
    sync.start(SAVED, true);
    let finish!: () => void;
    write.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    sync.setDirs("a", { last: "/other", recent: ["/other"] });
    const save = vi.fn(async () => {});
    const changing = sync.changeTarget("a", save);
    await settle();
    expect(written()[0].dirs.a.last).toBe("/other");
    expect(save).not.toHaveBeenCalled();
    sync.setDirs("a", { last: "/late", recent: ["/late"] });
    sync.setDirs("c", { last: "/keep", recent: ["/keep"] });
    await vi.advanceTimersByTimeAsync(600);
    expect(write).toHaveBeenCalledTimes(1);
    finish();
    await changing;
    await vi.advanceTimersByTimeAsync(500);
    expect(written()[1].dirs).toEqual({ c: { last: "/keep", recent: ["/keep"] } });
    expect(written()[1].tiles).toEqual([{ slot: 0, host_id: "b", session: "x" }]);
  });

  it("resumes workspace writes on a refused target change and preserves the old target", async () => {
    sync.start(SAVED, true);
    await expect(sync.changeTarget("a", async () => {
      sync.setDirs("c", { last: "/keep", recent: ["/keep"] });
      throw new Error("locked");
    })).rejects.toThrow("locked");
    await vi.advanceTimersByTimeAsync(500);
    expect(written()[0].dirs.a).toEqual(SAVED.dirs.a);
    expect(written()[0].dirs.c.last).toBe("/keep");
    expect(written()[0].tiles).toEqual(SAVED.tiles);
  });

  it("applies the sidebar and the expanded hosts at startup and names the hosts to connect", () => {
    const connect = sync.start(SAVED, true);

    expect(collapsed).toBe(true);
    expect(state.hosts.map((h) => h.expanded)).toEqual([true, false, true]);
    // Sidebar order, without the password host.
    expect(connect).toEqual(["a", "c"]);
    // No tile while no host is listed.
    expect(state.tiles).toEqual([]);
  });

  it("writes nothing at startup while nothing changes", async () => {
    sync.start(SAVED, true);
    sync.changed();
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).not.toHaveBeenCalled();
  });

  it("adds the waiting tiles of a host as soon as its list is there -- without focus", async () => {
    sync.start(SAVED, true);
    listHost(state, "a", ["s1", "s2", "s3"]);
    sync.hostListed("a");

    expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/s1", "a/s2"]);
    expect(state.focusedTile).toBeNull();
    // Fully restored: the state equals the stored one.
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).not.toHaveBeenCalled();
    // The user's next choice comes as a new tile at the end (spec 2026-10-19
    // §5.1).
    expect(state.openSession("a", "s3").kind).toBe("added");
    expect(state.tiles[state.tiles.length - 1]?.sessionKey).toBe("a/s3");
  });

  // Spec 2026-10-19 §4.5: a new tile mounts with its final geometry. If each
  // came on its own, every one but the last would open in a size that is not
  // its own and need a `resize_terminal` afterwards.
  it("adds all waiting tiles of a host in one go: one notification", () => {
    sync.start(
      workspace({
        connected: ["a"],
        tiles: ["s1", "s2", "s3", "s4"].map((session, slot) => ({ slot, host_id: "a", session })),
      }),
      true,
    );
    listHost(state, "a", ["s1", "s2", "s3", "s4"]);
    const notified = vi.fn();
    state.subscribe(notified);

    sync.hostListed("a");

    expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/s1", "a/s2", "a/s3", "a/s4"]);
    expect(notified).toHaveBeenCalledTimes(1);
  });

  it("leaves out a missing session and writes the workspace without it", async () => {
    sync.start(SAVED, true);
    listHost(state, "a", ["s1"]);
    sync.hostListed("a");

    expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/s1"]);
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    expect(written()).toHaveLength(1);
    expect(written()[0].tiles).toEqual([
      { slot: 0, host_id: "a", session: "s1" },
      { slot: 1, host_id: "b", session: "x" },
    ]);
  });

  it("applies an entry only once: a later list adds nothing", () => {
    sync.start(SAVED, true);
    listHost(state, "a", ["s1", "s2"]);
    sync.hostListed("a");
    state.closeTile(state.tiles[0].id);
    sync.hostListed("a");
    expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/s2"]);
  });

  it("a waiting tile survives another one opened before it and appears at its position", async () => {
    sync.start(SAVED, true);
    listHost(state, "a", ["s1", "s2"]);
    sync.hostListed("a");
    listHost(state, "c", ["mine"]);
    state.openSession("c", "mine");
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    expect(written()[written().length - 1]?.tiles).toEqual([
      { slot: 0, host_id: "a", session: "s1" },
      { slot: 1, host_id: "b", session: "x" },
      { slot: 2, host_id: "a", session: "s2" },
      { slot: 3, host_id: "c", session: "mine" },
    ]);

    listHost(state, "b", ["x"]);
    sync.hostListed("b");
    expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/s1", "b/x", "a/s2", "c/mine"]);
  });

  it("the slot order holds even when the hosts connect in another order", () => {
    sync.start(
      workspace({
        connected: ["a", "c"],
        tiles: [
          { slot: 0, host_id: "c", session: "c0" },
          { slot: 1, host_id: "a", session: "a1" },
          { slot: 2, host_id: "c", session: "c2" },
          { slot: 3, host_id: "a", session: "a3" },
        ],
      }),
      true,
    );
    listHost(state, "a", ["a1", "a3"]);
    sync.hostListed("a");
    listHost(state, "c", ["c0", "c2"]);
    sync.hostListed("c");
    expect(state.tiles.map((t) => t.sessionKey)).toEqual(["c/c0", "a/a1", "c/c2", "a/a3"]);
  });

  // Spec 2026-10-19 §4.6: if the tiles came per host, the list of a later
  // host would change the size of every tile of an earlier one, with one
  // `resize_terminal` per tile; Codex loses its history on such a resize.
  describe("the startup waits for the hosts it connects itself", () => {
    const TWO_HOSTS = workspace({
      connected: ["a", "c"],
      tiles: [
        { slot: 0, host_id: "a", session: "a0" },
        { slot: 1, host_id: "c", session: "c1" },
        { slot: 2, host_id: "a", session: "a2" },
      ],
    });

    it("adds the tiles only with the last list, all in one notification", () => {
      expect(sync.start(TWO_HOSTS, true)).toEqual(["a", "c"]);
      const notified = vi.fn();
      listHost(state, "a", ["a0", "a2"]);
      state.subscribe(notified);
      sync.hostListed("a");
      expect(state.tiles).toEqual([]);

      listHost(state, "c", ["c1"]);
      notified.mockClear();
      sync.hostListed("c");
      expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/a0", "c/c1", "a/a2"]);
      expect(notified).toHaveBeenCalledTimes(1);
      expect(state.focusedTile).toBeNull();
    });

    it("stops waiting for a host whose attempt ended without a list", () => {
      sync.start(TWO_HOSTS, true);
      listHost(state, "a", ["a0", "a2"]);
      sync.hostListed("a");
      sync.hostSettled("a");
      expect(state.tiles).toEqual([]);

      sync.hostSettled("c");
      expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/a0", "a/a2"]);
    });

    it("adds what is listed when the deadline passes; a later host lines up at its slots", () => {
      sync.start(TWO_HOSTS, true);
      listHost(state, "a", ["a0", "a2"]);
      sync.hostListed("a");
      vi.advanceTimersByTime(RESTORE_HOLD_MS - 1);
      expect(state.tiles).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/a0", "a/a2"]);

      listHost(state, "c", ["c1"]);
      sync.hostListed("c");
      expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/a0", "c/c1", "a/a2"]);
    });

    it("does not wait for a host the user disconnects", () => {
      sync.start(TWO_HOSTS, true);
      listHost(state, "a", ["a0", "a2"]);
      sync.hostListed("a");
      sync.hostDisconnectedByUser("c");
      expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/a0", "a/a2"]);
    });

    it("does not wait for a host without saved tiles or one the startup does not connect", () => {
      // SAVED: tiles on a and on the password host b; c has none.
      sync.start(SAVED, true);
      listHost(state, "a", ["s1", "s2"]);
      sync.hostListed("a");
      expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/s1", "a/s2"]);
    });

    it("a host listed during the wait is added in the same go", () => {
      sync.start(SAVED, true);
      // The user connects the password host b by hand before a is listed.
      listHost(state, "b", ["x"]);
      sync.hostListed("b");
      expect(state.tiles).toEqual([]);
      listHost(state, "a", ["s1", "s2"]);
      sync.hostListed("a");
      expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/s1", "b/x", "a/s2"]);
    });

    it("if the user disconnects a host already listed, its tiles keep waiting instead of appearing locked", async () => {
      sync.start(TWO_HOSTS, true);
      listHost(state, "a", ["a0", "a2"]);
      sync.hostListed("a");
      // As in main.ts: disconnected, and the session list stays.
      state.setRuntimeId("a", null);
      state.setHostState("a", "disconnected");
      sync.hostDisconnectedByUser("a");
      listHost(state, "c", ["c1"]);
      sync.hostListed("c");
      expect(state.tiles.map((t) => t.sessionKey)).toEqual(["c/c1"]);
      // They stay saved at their slots.
      await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
      expect(written()[written().length - 1]?.tiles).toEqual(TWO_HOSTS.tiles);
    });

    // Spec 2026-10-19 §8.1: at the limit, what does not fit is dropped. If
    // the user's choice came before the saved tiles, one of them would lose
    // its place.
    it("when the user opens a session, the wait ends: what is listed comes before that choice", () => {
      const mine = Array.from({ length: MAX_TILES_PER_HOST }, (_, i) => `s${i + 1}`);
      sync.start(
        workspace({
          connected: ["a", "c"],
          tiles: [
            ...mine.map((session, slot) => ({ slot, host_id: "a", session })),
            { slot: MAX_TILES_PER_HOST, host_id: "c", session: "c1" },
          ],
        }),
        true,
      );
      listHost(state, "a", [...mine, "extra"]);
      sync.hostListed("a");
      expect(state.tiles).toEqual([]);

      sync.beforeUserOpen();
      expect(state.tiles.map((t) => t.sessionKey)).toEqual(mine.map((name) => `a/${name}`));
      expect(state.openSession("a", "extra").kind).toBe("limit");

      listHost(state, "c", ["c1"]);
      sync.hostListed("c");
      expect(state.tiles.map((t) => t.sessionKey)).toEqual([...mine.map((name) => `a/${name}`), "c/c1"]);
    });
  });

  // Spec 2026-10-19 §8.1: eight saved tiles of one host and one of another all
  // come back, whatever order the hosts connect in. A lower limit per host
  // would drop the tiles beyond it, and the next write would drop them from
  // the file too.
  it.each<[string, string[]]>([
    ["the host with eight first", ["a", "c"]],
    ["the host with one first", ["c", "a"]],
  ])("restores eight tiles of one host and one of another completely, %s (spec 2026-10-19 §8.1)", async (_order, order) => {
    const mine = Array.from({ length: MAX_TILES_PER_HOST }, (_, i) => `s${i + 1}`);
    const tiles = [
      ...mine.map((session, slot) => ({ slot, host_id: "a", session })),
      { slot: MAX_TILES_PER_HOST, host_id: "c", session: "c1" },
    ];
    expect(tiles).toHaveLength(MAX_TILES);
    const lists: Record<string, string[]> = { a: mine, c: ["c1"] };
    sync.start(workspace({ connected: ["a", "c"], tiles }), true);
    for (const hostId of order) {
      listHost(state, hostId, lists[hostId]);
      sync.hostListed(hostId);
    }
    expect(state.tiles.map((t) => t.sessionKey)).toEqual([...mine.map((name) => `a/${name}`), "c/c1"]);
    expect(state.focusedTile).toBeNull();
    // Nothing was dropped: the state equals the stored one, nothing is written.
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).not.toHaveBeenCalled();
    // The next change writes all nine at their slots.
    state.setHostExpanded("a", true);
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    expect(written()).toHaveLength(1);
    expect(written()[0].tiles).toEqual(tiles);
  });

  it("a waiting tile keeps the limit per host: at the limit it is dropped", async () => {
    sync.start(SAVED, true);
    const mine = Array.from({ length: MAX_TILES_PER_HOST }, (_, i) => `t${i + 1}`);
    listHost(state, "a", ["s1", "s2", ...mine]);
    for (const name of mine) state.openSession("a", name);
    sync.hostListed("a");
    expect(state.tiles.map((t) => t.sessionKey)).toEqual(mine.map((name) => `a/${name}`));
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    expect(written()[written().length - 1]?.tiles.map((t) => t.session)).toEqual([mine[0], "x", ...mine.slice(1)]);
  });

  it("a waiting entry lapses only when its session is in a tile", async () => {
    sync.start(SAVED, true);
    listHost(state, "b", ["x"]);
    state.openSession("b", "x");
    sync.hostListed("b");
    expect(state.tiles.map((t) => t.sessionKey)).toEqual(["b/x"]);
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    expect(written()[written().length - 1]?.tiles.filter((t) => t.host_id === "b")).toHaveLength(1);
  });

  // `readWorkspace` accepts slots up to 8. Waiting tiles hang on the session
  // key, not on a slot of the current list: one on slot 5 must not lapse at
  // the first comparison just because the list does not have six tiles yet.
  it("a waiting tile on slot 5 survives the startup and is written back to the file at its position (spec 2026-10-19 §4.6)", async () => {
    const tiles = [
      { slot: 0, host_id: "a", session: "s1" },
      { slot: 1, host_id: "c", session: "c1" },
      { slot: 2, host_id: "a", session: "s2" },
      { slot: 3, host_id: "c", session: "c2" },
      { slot: 4, host_id: "a", session: "s3" },
      { slot: 5, host_id: "b", session: "x" },
    ];
    sync.start(workspace({ connected: ["a", "c"], tiles }), true);
    listHost(state, "a", ["s1", "s2", "s3"]);
    sync.hostListed("a");
    listHost(state, "c", ["c1", "c2"]);
    sync.hostListed("c");
    // The state equals the stored one, the waiting tile included.
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    expect(write).not.toHaveBeenCalled();

    state.setHostExpanded("a", true);
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    expect(written()[written().length - 1]?.tiles).toEqual(tiles);

    listHost(state, "b", ["x"]);
    sync.hostListed("b");
    expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/s1", "c/c1", "a/s2", "c/c2", "a/s3", "b/x"]);
  });

  it("removing a host removes its entries in connected, tiles and dirs", async () => {
    sync.start({ ...SAVED, dirs: { a: { last: "/srv", recent: ["/srv"] }, b: { last: "/x", recent: ["/x"] } } }, true);
    state.removeHost("b");
    sync.hostRemoved("b");
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    const [ws] = written();
    expect(ws.connected).toEqual(["c", "a"]);
    expect(ws.tiles.map((t) => t.host_id)).toEqual(["a", "a"]);
    expect(ws.dirs).toEqual({ a: { last: "/srv", recent: ["/srv"] } });
  });

  it("connected: a host is added once however often it connects, and removed when the user disconnects it", async () => {
    sync.start(workspace(), true);
    sync.hostConnected("c");
    sync.hostConnected("c");
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    sync.hostDisconnectedByUser("c");
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    expect(written().map((ws) => ws.connected)).toEqual([["c"], []]);
  });

  it("wantsConnected tells the startup's queue whether the user still wants the host connected", () => {
    sync.start(SAVED, true);
    expect(["a", "b", "c"].map((id) => sync.wantsConnected(id))).toEqual([true, true, true]);

    sync.hostDisconnectedByUser("c");
    expect(sync.wantsConnected("c")).toBe(false);
    sync.hostConnected("c");
    expect(sync.wantsConnected("c")).toBe(true);
    sync.hostRemoved("a");
    expect(sync.wantsConnected("a")).toBe(false);
  });

  it("a disconnect before start holds: the read state does not bring the host back", async () => {
    sync.hostDisconnectedByUser("c");

    expect(sync.start(SAVED, true)).toEqual(["a"]);
    expect(sync.wantsConnected("c")).toBe(false);
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    expect(written().map((ws) => ws.connected)).toEqual([["b", "a"]]);
  });

  it("a connect before start holds, also after a disconnect before it", async () => {
    sync.hostDisconnectedByUser("c");
    sync.hostConnected("c");

    // Only the password host is read; the startup does not connect it.
    expect(sync.start(workspace({ connected: ["b"] }), true)).toEqual([]);
    expect(sync.wantsConnected("c")).toBe(true);
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    expect(written().map((ws) => ws.connected)).toEqual([["b", "c"]]);
  });

  it("a host disconnected and connected again before start counts at startup like any read host", () => {
    sync.hostDisconnectedByUser("a");
    sync.hostConnected("a");

    // "a" is in the read state: the earlier disconnect no longer keeps it out.
    expect(sync.start(SAVED, true)).toEqual(["a", "c"]);
    expect(sync.wantsConnected("a")).toBe(true);
  });

  it("without restore, only the events of this run make up connected", async () => {
    sync.hostConnected("c");

    expect(sync.start(SAVED, false)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).not.toHaveBeenCalled();

    state.setHostExpanded("a", true);
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    expect(written().map((ws) => ws.connected)).toEqual([["c"]]);
  });

  it("the sidebar reports its state, and the state is written", async () => {
    sync.start(workspace(), true);
    collapsed = true;
    sync.changed();
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    expect(written()).toEqual([workspace({ sidebar_collapsed: true })]);
  });

  it("restore off: applies nothing and writes nothing at startup, but saves every change", async () => {
    const connect = sync.start(SAVED, false);

    expect(connect).toEqual([]);
    expect(collapsed).toBe(false);
    expect(state.hosts.every((h) => !h.expanded)).toBe(true);
    listHost(state, "a", ["s1", "s2"]);
    sync.hostListed("a");
    expect(state.tiles.length === 0).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).not.toHaveBeenCalled();

    state.setHostExpanded("a", true);
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    // The state of this run; dirs are included unchanged.
    expect(written()).toEqual([workspace({ expanded: ["a"], dirs: SAVED.dirs })]);
  });

  it("without a usable state it stays silent for the whole run", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    sync.changed();
    expect(sync.start(undefined, true)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no usable workspace"));
    state.setHostExpanded("a", true);
    sync.hostConnected("a");
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("at startup, restores the tiles of a host that is already connected and listed", () => {
    listHost(state, "a", ["s1", "s2"]);
    sync.start(SAVED, true);
    expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/s1", "a/s2"]);
  });

  it("writes nothing after dispose", async () => {
    sync.start(workspace(), true);
    state.setHostExpanded("a", true);
    sync.dispose();
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).not.toHaveBeenCalled();
  });

  // UX spec §7.6: the directories per host for "New session".
  it("dirs returns the read directories of a host as a copy, null without an entry", () => {
    sync.start(SAVED, true);
    const dirs = sync.dirs("a");
    expect(dirs).toEqual({ last: "/srv", recent: ["/srv"] });
    dirs!.recent.push("/changed");
    expect(sync.dirs("a")).toEqual({ last: "/srv", recent: ["/srv"] });
    expect(sync.dirs("c")).toBeNull();
  });

  it("setDirs writes the whole snapshot with the new directories, debounced", async () => {
    sync.start(SAVED, true);
    sync.setDirs("c", { last: "/opt", recent: ["/opt"] });
    expect(sync.dirs("c")).toEqual({ last: "/opt", recent: ["/opt"] });
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS - 1);
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(written()).toEqual([
      { ...SAVED, expanded: ["a", "c"], dirs: { a: { last: "/srv", recent: ["/srv"] }, c: { last: "/opt", recent: ["/opt"] } } },
    ]);
  });

  it("without a read state setDirs acts only in memory", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    sync.start(undefined, true);
    sync.setDirs("a", { last: "/opt", recent: ["/opt"] });
    expect(sync.dirs("a")).toEqual({ last: "/opt", recent: ["/opt"] });
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("directories from this run hold even when the read state comes after them", async () => {
    sync.setDirs("a", { last: "/opt", recent: ["/opt", "/srv"] });
    sync.start(SAVED, true);
    expect(sync.dirs("a")).toEqual({ last: "/opt", recent: ["/opt", "/srv"] });
    await vi.advanceTimersByTimeAsync(WORKSPACE_PERSIST_MS);
    expect(written().map((ws) => ws.dirs)).toEqual([{ a: { last: "/opt", recent: ["/opt", "/srv"] } }]);
  });
});

describe("workspace: tiles of the default socket (standard-socket spec 2026-10-25 §5, §7)", () => {
  const FOREIGN = { slot: 1, host_id: "a", session: "", foreign_session: "main", socket: "default" as const };

  it("reads the form of the default socket and drops every mixed one", () => {
    const read = readWorkspace(
      workspace({
        tiles: [
          { slot: 0, host_id: "a", session: "main" },
          FOREIGN,
          { slot: 2, host_id: "a", session: "own", foreign_session: "both", socket: "default" },
          { slot: 3, host_id: "a", session: "", foreign_session: "no-socket" } as never,
          { slot: 4, host_id: "a", session: "", foreign_session: "main", socket: "default" },
        ],
      }),
      ["a"],
    );
    expect(read?.tiles).toEqual([{ slot: 0, host_id: "a", session: "main" }, FOREIGN]);
  });

  it("saves tiles of the same name on both sockets side by side, the one of the default socket in its form", () => {
    const state = new AppState();
    state.upsertHost(host("a", { state: "connected", runtimeId: "r-a" }));
    state.setSessionRecords("a", [{ name: "main" }]);
    state.setSessionRecords("a", [{ name: "main" }], undefined, "default");
    state.openSession("a", "main");
    state.openSession("a", "main", "default");
    expect(workspaceFromState(state, extras()).tiles).toEqual([{ slot: 0, host_id: "a", session: "main" }, FOREIGN]);
  });

  it("restores a tile of the default socket only when the list of that socket is there", () => {
    vi.useFakeTimers();
    const state = new AppState();
    state.upsertHost(host("a", { authKind: "agent" }));
    const sync = createWorkspaceSync({
      state,
      write: vi.fn().mockResolvedValue(undefined),
      sidebarCollapsed: () => false,
      setSidebarCollapsed: () => {},
    });
    sync.start(workspace({ tiles: [{ slot: 0, host_id: "a", session: "main" }, FOREIGN] }), true);
    listHost(state, "a", ["main"]);
    sync.hostListed("a");
    expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/main"]);
    state.setSessionRecords(
      "a",
      [{ name: "main", sessionId: 1, serverPid: 2, serverStartTime: 3, windowId: 4, paneId: 5, panePid: 6 }],
      undefined,
      "default",
    );
    sync.hostListed("a");
    expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/main", "a/default:main"]);
    sync.dispose();
    vi.useRealTimers();
  });
});

describe("workspace: tiles of the default socket while \"Show tmux sessions\" is off", () => {
  it("lets them wait instead of dropping them", () => {
    vi.useFakeTimers();
    const state = new AppState();
    state.upsertHost(host("a", { authKind: "agent" }));
    const write = vi.fn().mockResolvedValue(undefined);
    const sync = createWorkspaceSync({ state, write, sidebarCollapsed: () => false, setSidebarCollapsed: () => {} });
    const foreign = { slot: 1, host_id: "a", session: "", foreign_session: "main", socket: "default" as const };
    sync.start(workspace({ tiles: [{ slot: 0, host_id: "a", session: "own" }, foreign] }), true);
    listHost(state, "a", ["own"]);
    state.clearSocket("a", "default");
    sync.hostListed("a");
    expect(state.tiles.map((t) => t.sessionKey)).toEqual(["a/own"]);
    expect(workspaceFromState(state, extras({ pendingTiles: [foreign] })).tiles).toContainEqual(foreign);
    sync.dispose();
    vi.useRealTimers();
  });
});
