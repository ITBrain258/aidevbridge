// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { AppState, sessionKey, type Host } from "./app-state";
import { MAX_TILES, MAX_TILES_PER_HOST } from "./tile-assignment";

function host(id: string, sessions: string[] = []): Host {
  return {
    id, runtimeId: `r-${id}`, label: id, hostname: "10.0.0.1", user: "u", port: 22, keyPath: null,
    authKind: "agent",
    state: "connected", error: null, expanded: true, lastCwd: "/tmp",
    sessions: sessions.map((name) => ({ name, hostId: id, open: false, inputLocked: false })),
  };
}

/** `n` session names, `s1` to `sn`: counts that follow from the limits
 * (`MAX_TILES_PER_HOST`) instead of naming them here again. */
function sessionNames(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `s${i + 1}`);
}

/** The entries for `restoreTiles`: these sessions of one host. */
function on(hostId: string, names: readonly string[]): Array<{ hostId: string; name: string }> {
  return names.map((name) => ({ hostId, name }));
}

describe("AppState", () => {
  it("qualifies session keys with the host", () => {
    expect(sessionKey("h1", "ab_x")).toBe("h1/ab_x");
    expect(sessionKey("h1", "ab_x")).not.toBe(sessionKey("h2", "ab_x"));
  });

  // `removeHost` removes the host's tiles itself, even when the caller has not
  // closed them: a tile whose host is gone would be a dead end, like the tile
  // of a vanished session (see `setSessionRecords`).
  it("removing a host clears its tiles and leaves those of the others", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.upsertHost(host("h2", ["b"]));
    s.openSession("h1", "a");
    s.openSession("h2", "b");
    expect(s.tiles.map((t) => t.sessionKey)).toEqual(["h1/a", "h2/b"]);

    s.removeHost("h1");

    expect(s.tiles.map((t) => t.sessionKey)).toEqual(["h2/b"]);
  });

  it("locks the input ONLY in the tile of the host concerned", () => {
    const s = new AppState();
    // Sessions of the same name on two hosts on purpose: exactly the case in
    // which a comparison without the host would be wrong.
    s.upsertHost(host("h1", ["gleich"]));
    s.upsertHost(host("h2", ["gleich"]));
    s.openSession("h1", "gleich");
    s.openSession("h2", "gleich");
    // h2 on purpose, not h1: `this.hosts` keeps the insertion order, and for
    // h1 "first match by name" and "the host really meant" would be the same,
    // so mixing them up would not show. With h2 the lookup has to look at the
    // host.
    s.lockInput("h2", "gleich");
    const h1 = s.hosts.find((h) => h.id === "h1")!.sessions[0];
    const h2 = s.hosts.find((h) => h.id === "h2")!.sessions[0];
    expect(h2.inputLocked).toBe(true);
    expect(h1.inputLocked).toBe(false);
  });

  // The callers in `main.ts` can fire several times for the same, already
  // locked session (a lost transport reports every channel on its own;
  // opening the same dead session again fails again). Each notification would
  // be a full render for nothing.
  it("lockInput notifies only when the lock is not set yet", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const seen = vi.fn();
    s.subscribe(seen);

    s.lockInput("h1", "a");
    expect(seen).toHaveBeenCalledTimes(1);

    s.lockInput("h1", "a");
    expect(seen).toHaveBeenCalledTimes(1);
    expect(s.hosts[0].sessions[0].inputLocked).toBe(true);
  });

  // The ONE matching that `grid.ts::render` runs as its very last statement.
  // It runs INSIDE a render pass, so notifying only on an actual change is a
  // stop condition, not thrift: each notification starts a nested pass.
  it("matches locks in both directions and notifies only on a change", () => {
    const s = new AppState();
    // Two hosts with sessions of the SAME name: that is what `sessionKey` is
    // for (spec 2026-07-25 §4.3). With different names, "first match by name"
    // and "the session really meant" would be the same, and mixing them up
    // would not show.
    s.upsertHost(host("h1", ["gleich"]));
    s.upsertHost(host("h2", ["gleich"]));
    s.lockInput("h1", "gleich");
    s.lockInput("h2", "gleich");

    const seen = vi.fn();
    s.subscribe(seen);

    s.applyInputLocks([], [sessionKey("h1", "gleich")]);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(s.hosts[0].sessions[0].inputLocked).toBe(false);
    // The other host has its own connection and stays untouched.
    expect(s.hosts[1].sessions[0].inputLocked).toBe(true);

    // The same request again changes nothing, so there is no notification
    // either.
    s.applyInputLocks([], [sessionKey("h1", "gleich")]);
    expect(seen).toHaveBeenCalledTimes(1);

    // And both directions in one call: lock h1, release h2.
    s.applyInputLocks([sessionKey("h1", "gleich")], [sessionKey("h2", "gleich")]);
    expect(seen).toHaveBeenCalledTimes(2);
    expect(s.hosts[0].sessions[0].inputLocked).toBe(true);
    expect(s.hosts[1].sessions[0].inputLocked).toBe(false);
  });

  it("sets host state and error, and clears an old error when none is given", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setHostState("h1", "failed", "timeout");
    expect(s.hosts[0].state).toBe("failed");
    expect(s.hosts[0].error).toBe("timeout");
    // No error argument -> an old error must not survive a change of state
    // away from "failed", or the UI would keep showing an error that no
    // longer holds.
    s.setHostState("h1", "connecting");
    expect(s.hosts[0].state).toBe("connecting");
    expect(s.hosts[0].error).toBeNull();
  });

  // The code decides whether the host's notice asks for a secret, so a
  // sign-in code must not survive a later network error.
  it("keeps the error code next to the error and resets it with the error", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setHostState("h1", "failed", "The key needs its passphrase.", "passphrase_required");
    expect(s.hosts[0].errorCode).toBe("passphrase_required");
    s.setHostState("h1", "connecting");
    expect(s.hosts[0].errorCode).toBeNull();
    s.setHostState("h1", "failed", "SSH connection timed out.");
    expect(s.hosts[0].error).toBe("SSH connection timed out.");
    expect(s.hosts[0].errorCode).toBeNull();
  });

  it("puts the runtime ID next to the settings.toml ID without touching it, and notifies", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const fn = vi.fn();
    s.subscribe(fn);

    s.setRuntimeId("h1", "h7");

    // `id` is what every tile and focus key hangs on; it must never change.
    expect(s.hosts[0].id).toBe("h1");
    expect(s.hosts[0].runtimeId).toBe("h7");
    // Without a notification, `grid.ts::reconcile` would mount the tiles of
    // the new connection anew only on the next unrelated event.
    expect(fn).toHaveBeenCalledTimes(1);
    // And the session list survives (the reason for a mutator of its own
    // instead of `upsertHost`, which replaces the whole host object).
    expect(s.hosts[0].sessions.map((x) => x.name)).toEqual(["a"]);

    s.setRuntimeId("h1", null);
    expect(s.hosts[0].runtimeId).toBeNull();
    expect(s.hosts[0].id).toBe("h1");
  });

  it("a FRESH runtime ID lifts the input locks of this host", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    s.upsertHost(host("h2", ["c"]));
    s.lockInput("h1", "a");
    s.lockInput("h2", "c");
    // Precondition: the locks are really set; otherwise the check below would
    // pass on a no-op.
    expect(s.hosts[0].sessions[0].inputLocked).toBe(true);

    s.setRuntimeId("h1", "h9");

    // The lock belongs to the channel, and that died with the old transport.
    // `grid.ts::reconcile` then mounts a fresh, working terminal; if
    // `inputLocked` stayed, the lock and "Reconnect" above it would claim the
    // opposite.
    expect(s.hosts[0].sessions[0].inputLocked).toBe(false);
    // ONLY this host: another one has its own connection.
    expect(s.hosts[1].sessions[0].inputLocked).toBe(true);

    // And the same value again is no new connection.
    s.lockInput("h1", "a");
    s.setRuntimeId("h1", "h9");
    expect(s.hosts[0].sessions[0].inputLocked).toBe(true);
  });

  it("matches sessions: existing ones keep their flags, new ones come fresh, vanished ones drop out", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    s.openSession("h1", "a");
    s.lockInput("h1", "a");
    s.setSessions("h1", ["a", "c"]); // b vanishes, c is new, a stays
    const sessions = s.hosts[0].sessions;
    expect(sessions.map((x) => x.name)).toEqual(["a", "c"]);
    const a = sessions.find((x) => x.name === "a")!;
    expect(a.open).toBe(true);
    expect(a.inputLocked).toBe(true);
    const c = sessions.find((x) => x.name === "c")!;
    expect(c.open).toBe(false);
    expect(c.inputLocked).toBe(false);
  });

  it("closes a tile: removes it and marks the session as closed", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const opened = s.openSession("h1", "a");
    if (opened.kind !== "added") throw new Error("precondition");
    s.closeTile(opened.tileId);
    expect(s.tiles).toEqual([]);
    expect(s.hosts[0].sessions[0].open).toBe(false);
  });

  it("refuses a missing session before allocating or replacing a tile", () => {
    const state = new AppState();
    state.upsertHost(host("h", ["working", "gone"]));
    state.openSession("h", "working");
    const focused = state.focusedTile;
    state.setSessions("h", ["working"]);
    expect(state.openSession("h", "gone")).toEqual({ kind: "missing" });
    expect(state.replaceFocusedTile("h", "gone")).toEqual({ kind: "missing" });
    expect(state.replaceFocusedTile("h", "working", "default")).toEqual({ kind: "missing" });
    expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(["h/working"]);
    expect(state.focusedTile).toBe(focused);
    expect(state.hosts[0].sessions[0].open).toBe(true);
  });

  // `closeTile` has to clear `inputLocked` as well: a new session list keeps
  // the flags of existing sessions, and `sidebar.ts::sessionIndicator` checks
  // `inputLocked` BEFORE `open`, so the closed session would show as locked
  // for good.
  it("closing also clears inputLocked: a closed session is not a locked one", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const opened = s.openSession("h1", "a");
    if (opened.kind !== "added") throw new Error("precondition");
    s.lockInput("h1", "a");
    // The precondition is checked explicitly: without it the assertion below
    // would only check that a flag that was never set is still false.
    expect(s.hosts[0].sessions[0].inputLocked).toBe(true);

    s.closeTile(opened.tileId);

    expect(s.hosts[0].sessions[0].inputLocked).toBe(false);
    // And the next list does not bring the lock back: `setSessions` carries
    // existing flags through, so they have to be right already here.
    s.setSessions("h1", ["a"]);
    expect(s.hosts[0].sessions[0].inputLocked).toBe(false);
    expect(s.hosts[0].sessions[0].open).toBe(false);
  });

  // No reference may stay on a tile that `removeHost` removed.
  it("clears maximizedTile/focusedTile when removeHost removes their very tile", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const opened = s.openSession("h1", "a"); // openSession focuses the tile
    if (opened.kind !== "added") throw new Error("precondition");
    s.toggleMaximize(opened.tileId);
    expect(s.maximizedTile).toBe(opened.tileId);
    expect(s.focusedTile).toBe(opened.tileId);

    s.removeHost("h1");

    expect(s.maximizedTile).toBeNull();
    expect(s.focusedTile).toBeNull();
  });

  it("clears maximizedTile when the maximized tile itself is closed", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const opened = s.openSession("h1", "a");
    if (opened.kind !== "added") throw new Error("precondition");
    s.toggleMaximize(opened.tileId);
    expect(s.maximizedTile).toBe(opened.tileId);
    s.closeTile(opened.tileId);
    expect(s.maximizedTile).toBeNull();
  });

  it("clears focusedTile when the focused tile itself is closed", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const opened = s.openSession("h1", "a"); // openSession focuses the new tile
    if (opened.kind !== "added") throw new Error("precondition");
    expect(s.focusedTile).toBe(opened.tileId);
    s.closeTile(opened.tileId);
    expect(s.focusedTile).toBeNull();
  });

  it("focuses a tile and gives it the next timestamp", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    s.openSession("h1", "a");
    s.openSession("h1", "b");
    s.focusTile(s.tiles[0].id);
    expect(s.focusedTile).toBe(s.tiles[0].id);
    expect(s.tiles[0].lastFocusedAt).toBe(3);
  });

  it("maximizes a tile and ends it on the next call, without changing which session is in which tile", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    s.openSession("h1", "a");
    s.openSession("h1", "b");
    const before = s.tiles.map((t) => t.sessionKey);
    s.toggleMaximize(s.tiles[0].id);
    expect(s.maximizedTile).toBe(s.tiles[0].id);
    expect(s.tiles.map((t) => t.sessionKey)).toEqual(before);
    s.toggleMaximize(s.tiles[0].id);
    expect(s.maximizedTile).toBeNull();
    expect(s.tiles.map((t) => t.sessionKey)).toEqual(before);
  });

  it("notifies subscribers on every change, and no longer after they unsubscribe", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const fn = vi.fn();
    const off = s.subscribe(fn);
    s.openSession("h1", "a");
    expect(fn).toHaveBeenCalledTimes(1);
    off();
    s.focusTileAt(0);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  // An error in one part of the UI must stop neither the other subscribers
  // nor the caller of the change. It is not swallowed either: it is thrown
  // again in a microtask of its own.
  it("isolates subscribers: one that throws does not stop the others, and its error still gets out", () => {
    const scheduled: Array<() => void> = [];
    vi.stubGlobal("queueMicrotask", (callback: () => void) => {
      scheduled.push(callback);
    });
    try {
      const s = new AppState();
      s.upsertHost(host("h1", ["a"]));
      const failure = new Error("subscriber A failed");
      s.subscribe(() => {
        throw failure;
      });
      const b = vi.fn();
      s.subscribe(b);

      const result = s.openSession("h1", "a");

      expect(result).toEqual({ kind: "added", tileId: expect.any(Number) });
      expect(s.tiles.map((t) => t.sessionKey)).toEqual(["h1/a"]);
      expect(b).toHaveBeenCalledTimes(1);
      expect(scheduled).toHaveLength(1);
      expect(() => scheduled[0]()).toThrow(failure);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a subscriber that unsubscribes during the notification does not disturb the others", () => {
    const scheduled: Array<() => void> = [];
    vi.stubGlobal("queueMicrotask", (callback: () => void) => {
      scheduled.push(callback);
    });
    try {
      const s = new AppState();
      s.upsertHost(host("h1", ["a", "b"]));
      const seen: string[] = [];
      const offOnce = s.subscribe(() => {
        seen.push("once");
        offOnce();
      });
      s.subscribe(() => {
        seen.push("failing");
        throw new Error("failing subscriber");
      });
      s.subscribe(() => seen.push("last"));

      s.openSession("h1", "a");
      s.openSession("h1", "b");

      expect(seen).toEqual(["once", "failing", "last", "failing", "last"]);
      expect(scheduled).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("AppState: tile list (spec 2026-10-19 §4.1, §5.1, §5.5, §5.7)", () => {
  function keys(s: AppState): string[] {
    return s.tiles.map((tile) => tile.sessionKey);
  }

  function threeTiles(): { s: AppState; ids: number[] } {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b", "c"]));
    for (const name of ["a", "b", "c"]) s.openSession("h1", name);
    return { s, ids: s.tiles.map((tile) => tile.id) };
  }

  it("adds each new session as a tile at the end and focuses it", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b", "c"]));
    expect(s.openSession("h1", "a").kind).toBe("added");
    expect(s.openSession("h1", "b").kind).toBe("added");
    expect(keys(s)).toEqual(["h1/a", "h1/b"]);
    expect(s.focusedTile).toBe(s.tiles[1].id);
    expect(s.hosts[0].sessions.map((row) => row.open)).toEqual([true, true, false]);
  });

  it("focuses a session that is already open instead of adding a second tile", () => {
    const { s, ids } = threeTiles();
    expect(s.openSession("h1", "a")).toEqual({ kind: "focused", tileId: ids[0] });
    expect(keys(s)).toEqual(["h1/a", "h1/b", "h1/c"]);
    expect(s.focusedTile).toBe(ids[0]);
  });

  it("gives out each id only once, also after closing", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    const first = s.openSession("h1", "a");
    if (first.kind !== "added") throw new Error("precondition");
    s.closeTile(first.tileId);
    const second = s.openSession("h1", "b");
    expect(second.kind).toBe("added");
    expect(second.kind === "added" ? second.tileId : null).not.toBe(first.tileId);
  });

  it("reports the limit per host and changes nothing (spec §5.3)", () => {
    const s = new AppState();
    const fill = sessionNames(MAX_TILES_PER_HOST);
    s.upsertHost(host("h1", [...fill, "over"]));
    for (const name of fill) s.openSession("h1", name);
    const focused = s.focusedTile;
    expect(s.openSession("h1", "over")).toEqual({ kind: "limit", scope: "host", hostId: "h1" });
    expect(keys(s)).toEqual(fill.map((name) => `h1/${name}`));
    expect(s.focusedTile).toBe(focused);
    expect(s.hosts[0].sessions.find((row) => row.name === "over")?.open).toBe(false);
  });

  it("reports the total limit at nine tiles", () => {
    const s = new AppState();
    for (const id of ["h1", "h2", "h3"]) s.upsertHost(host(id, ["a", "b", "c", "d"]));
    for (const id of ["h1", "h2", "h3"]) for (const name of ["a", "b", "c"]) s.openSession(id, name);
    expect(s.tiles).toHaveLength(9);
    expect(s.openSession("h1", "d")).toEqual({ kind: "limit", scope: "total", hostId: "h1" });
  });

  it("closes a tile: the following ones move up, and the focus goes to the tile at its position, otherwise to the one before (§5.5)", () => {
    const { s, ids } = threeTiles();
    const [a, b, c] = ids;
    s.focusTile(b);
    s.closeTile(b);
    expect(keys(s)).toEqual(["h1/a", "h1/c"]);
    expect(s.focusedTile).toBe(c);
    s.closeTile(c);
    expect(s.focusedTile).toBe(a);
    s.closeTile(a);
    expect(s.focusedTile).toBeNull();
  });

  it("closes a tile that is not focused without moving the focus", () => {
    const { s, ids } = threeTiles();
    s.closeTile(ids[0]);
    expect(s.focusedTile).toBe(ids[2]);
  });

  it("closing the maximized tile ends the maximize, and the others are visible again", () => {
    const { s, ids } = threeTiles();
    const [a, b, c] = ids;
    s.focusTile(b);
    s.toggleMaximize(b);
    expect(s.visibleTileIds()).toEqual([b]);
    s.closeTile(b);
    expect(s.maximizedTile).toBeNull();
    expect(s.visibleTileIds()).toEqual([a, c]);
    expect(s.focusedTile).toBe(c);
  });

  it("removeHost removes only that host's tiles; afterwards no reference points at a removed id", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    s.upsertHost(host("h2", ["x"]));
    s.openSession("h1", "a");
    s.openSession("h2", "x");
    s.openSession("h1", "b");
    const [, x, b] = s.tiles.map((tile) => tile.id);
    s.toggleMaximize(b);
    s.removeHost("h1");
    expect(keys(s)).toEqual(["h2/x"]);
    expect(s.maximizedTile).toBeNull();
    expect(s.focusedTile).toBe(x);
    expect(s.lastFocusedOccupiedTile()).toBe(x);
  });

  it("a vanished session closes only its tile", () => {
    const { s, ids } = threeTiles();
    s.setSessions("h1", ["a", "c"]);
    expect(s.tiles.map((tile) => tile.id)).toEqual([ids[0], ids[2]]);
    expect(s.focusedTile).toBe(ids[2]);
  });

  it("Ctrl+Shift+1-9 focuses by position and ends a maximize of another tile", () => {
    const { s, ids } = threeTiles();
    s.toggleMaximize(ids[1]);
    expect(s.focusTileAt(0)).toBe(true);
    expect(s.focusedTile).toBe(ids[0]);
    expect(s.maximizedTile).toBeNull();
    expect(s.focusTileAt(5)).toBe(false);
  });

  it("Ctrl+Shift+Up/Down moves the focus in order, wrapping around", () => {
    const { s, ids } = threeTiles();
    const [a, b, c] = ids;
    expect(s.focusedTile).toBe(c);
    s.focusAdjacentTile(1);
    expect(s.focusedTile).toBe(a);
    s.focusAdjacentTile(-1);
    expect(s.focusedTile).toBe(c);
    s.focusAdjacentTile(-1);
    expect(s.focusedTile).toBe(b);
    expect(new AppState().focusAdjacentTile(1)).toBe(false);
  });

  it("swaps two tiles: ids, focus and maximize stay", () => {
    const { s, ids } = threeTiles();
    s.toggleMaximize(ids[2]);
    s.swapTiles(ids[0], ids[2]);
    expect(s.tiles.map((tile) => tile.id)).toEqual([ids[2], ids[1], ids[0]]);
    expect(s.focusedTile).toBe(ids[2]);
    expect(s.maximizedTile).toBe(ids[2]);
  });

  it("moves a tile by one position; at the edge nothing happens", () => {
    const { s, ids } = threeTiles();
    expect(s.moveTile(ids[2], -1)).toBe(1);
    expect(s.tiles.map((tile) => tile.id)).toEqual([ids[0], ids[2], ids[1]]);
    expect(s.moveTile(ids[0], -1)).toBeNull();
    expect(s.moveTile(ids[1], 1)).toBeNull();
  });

  it("swapping a tile with itself or with an unknown id changes nothing and does not notify", () => {
    const { s, ids } = threeTiles();
    const notified = vi.fn();
    s.subscribe(notified);
    s.swapTiles(ids[0], ids[0]);
    s.swapTiles(ids[0], 999);
    s.swapTiles(999, ids[0]);
    expect(s.moveTile(999, 1)).toBeNull();
    expect(s.tiles.map((tile) => tile.id)).toEqual(ids);
    expect(notified).not.toHaveBeenCalled();
  });

  it("moving an edge tile outwards does not notify, a swap notifies exactly once", () => {
    const { s, ids } = threeTiles();
    const notified = vi.fn();
    s.subscribe(notified);
    s.moveTile(ids[0], -1);
    s.moveTile(ids[2], 1);
    expect(notified).not.toHaveBeenCalled();
    s.moveTile(ids[1], 1);
    expect(notified).toHaveBeenCalledTimes(1);
  });

  it("a choice ends the maximize of another tile: for an open session and for a new tile (§5.1)", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b", "c"]));
    s.openSession("h1", "a");
    s.openSession("h1", "b");
    const [a, b] = s.tiles.map((tile) => tile.id);
    s.toggleMaximize(b);
    s.openSession("h1", "a");
    expect(s.maximizedTile).toBeNull();
    expect(s.focusedTile).toBe(a);
    s.toggleMaximize(a);
    s.openSession("h1", "c");
    expect(s.maximizedTile).toBeNull();
    expect(s.visibleTileIds()).toHaveLength(3);
  });

  it("choosing the session of the maximized tile leaves it maximized", () => {
    const { s, ids } = threeTiles();
    s.toggleMaximize(ids[1]);
    s.openSession("h1", "b");
    expect(s.maximizedTile).toBe(ids[1]);
  });

  it("a locked session that is already shown stays locked: no channel is replaced", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.openSession("h1", "a");
    s.lockInput("h1", "a");
    s.openSession("h1", "a");
    expect(s.hosts[0].sessions[0].inputLocked).toBe(true);
  });

  it("restoreTiles puts the tiles at their positions, at most at the end, without focus (§4.6)", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    const positions = new Map([["b", 5], ["a", 0]]);
    const asked: Array<{ name: string; id: number; before: string[] }> = [];
    s.restoreTiles(on("h1", ["b", "a"]), ({ name }, id) => {
      asked.push({ name, id, before: keys(s) });
      return positions.get(name)!;
    });
    expect(keys(s)).toEqual(["h1/a", "h1/b"]);
    // Asked right before inserting, with the `id` of the new tile and the
    // tiles already inserted in `tiles`.
    expect(asked.map(({ name, before }) => [name, before])).toEqual([["b", []], ["a", ["h1/b"]]]);
    expect(s.tiles.map((tile) => tile.id)).toEqual([asked[1].id, asked[0].id]);
    expect(s.focusedTile).toBeNull();
    expect(s.hosts[0].sessions.map((row) => row.open)).toEqual([true, true]);
  });

  it("restoreTiles notifies once for all tiles of a host, and not at all without a new tile (spec §4.5)", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b", "c", "d"]));
    const notified = vi.fn();
    s.subscribe(notified);
    s.restoreTiles(on("h1", ["a", "b", "c", "d"]), () => Number.MAX_SAFE_INTEGER);
    expect(keys(s)).toEqual(["h1/a", "h1/b", "h1/c", "h1/d"]);
    expect(notified).toHaveBeenCalledTimes(1);
    s.restoreTiles(on("h1", ["a", "missing"]), () => 0);
    expect(notified).toHaveBeenCalledTimes(1);
  });

  it("restoreTiles adds eight tiles of one host and one of another, and none is dropped (spec §8.1)", () => {
    const s = new AppState();
    const fill = sessionNames(MAX_TILES_PER_HOST);
    s.upsertHost(host("h1", fill));
    s.upsertHost(host("h2", ["x"]));
    const notified = vi.fn();
    s.subscribe(notified);
    s.restoreTiles([...on("h1", fill), ...on("h2", ["x"])], () => Number.MAX_SAFE_INTEGER);
    expect(keys(s)).toEqual([...fill.map((name) => `h1/${name}`), "h2/x"]);
    expect(s.tiles).toHaveLength(MAX_TILES);
    // One notification for both hosts: all tiles mount in one go with their
    // final geometry (spec §4.5, §4.6).
    expect(notified).toHaveBeenCalledTimes(1);
    expect(s.focusedTile).toBeNull();
  });

  it("restoreTiles skips a missing session and one already shown, and keeps the limits within the batch too", () => {
    const s = new AppState();
    const fill = sessionNames(MAX_TILES_PER_HOST);
    s.upsertHost(host("h1", [...fill, "over"]));
    s.openSession("h1", fill[0]);
    const focused = s.focusedTile;
    const place = vi.fn<(entry: { hostId: string; name: string }, id: number) => number>(() => Number.MAX_SAFE_INTEGER);
    s.restoreTiles(on("h1", ["missing", ...fill, "over"]), place);
    // fill[0] is already in a tile; with the rest of `fill` the limit per host
    // is reached, and "over" is dropped.
    expect(keys(s)).toEqual(fill.map((name) => `h1/${name}`));
    expect(place.mock.calls.map(([entry]) => entry.name)).toEqual(fill.slice(1));
    expect(s.focusedTile).toBe(focused);
  });
});

describe("AppState: replacing (spec 2026-10-19 §5.2)", () => {
  function twoHosts(): AppState {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b", "c", "d", "e"]));
    s.upsertHost(host("h2", ["x", "y"]));
    return s;
  }

  /** For the limit tests: h1 with as many sessions as a host may have tiles
   * (`fill`), and one more ("over"); h2 with room. A fixture of its own,
   * because a test below checks the five rows of `twoHosts`. */
  function limitHosts(): { s: AppState; fill: string[] } {
    const s = new AppState();
    const fill = sessionNames(MAX_TILES_PER_HOST);
    s.upsertHost(host("h1", [...fill, "over"]));
    s.upsertHost(host("h2", ["x", "y"]));
    return { s, fill };
  }

  it("puts the session into the focused tile; the old one is no longer open afterwards", () => {
    const s = twoHosts();
    s.openSession("h1", "a");
    s.openSession("h1", "b");
    const [, b] = s.tiles.map((tile) => tile.id);
    s.lockInput("h1", "b");
    expect(s.replaceFocusedTile("h1", "c")).toEqual({ kind: "replaced", tileId: b, previousKey: "h1/b" });
    expect(s.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/a", "h1/c"]);
    const rows = s.hosts[0].sessions;
    expect(rows.find((row) => row.name === "b")).toMatchObject({ open: false, inputLocked: false });
    expect(rows.find((row) => row.name === "c")?.open).toBe(true);
    expect(s.focusedTile).toBe(b);
  });

  it("adds when no tile is focused", () => {
    const s = twoHosts();
    expect(s.replaceFocusedTile("h1", "a").kind).toBe("added");
    expect(s.tiles).toHaveLength(1);
  });

  it("only focuses a session that is already open", () => {
    const s = twoHosts();
    s.openSession("h1", "a");
    s.openSession("h1", "b");
    const [a] = s.tiles.map((tile) => tile.id);
    expect(s.replaceFocusedTile("h1", "a")).toEqual({ kind: "focused", tileId: a });
    expect(s.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/a", "h1/b"]);
  });

  it("replaces on the same host also at the limit", () => {
    const { s, fill } = limitHosts();
    for (const name of fill) s.openSession("h1", name);
    expect(s.openLimit("h1", "over")).toEqual({ kind: "limit", scope: "host", hostId: "h1" });
    expect(s.replaceFocusedTile("h1", "over").kind).toBe("replaced");
    expect(s.tiles.map((tile) => tile.sessionKey)).toEqual([...fill.slice(0, -1), "over"].map((name) => `h1/${name}`));
  });

  it("changes nothing when the focused tile is on another host and the limit is reached", () => {
    const { s, fill } = limitHosts();
    for (const name of fill) s.openSession("h1", name);
    s.openSession("h2", "x");
    expect(s.replaceFocusedTile("h1", "over")).toEqual({ kind: "limit", scope: "host", hostId: "h1" });
    expect(s.tiles.map((tile) => tile.sessionKey)).toEqual([...fill.map((name) => `h1/${name}`), "h2/x"]);
  });

  it("the replaced tile keeps its position and its maximize", () => {
    const s = twoHosts();
    s.openSession("h1", "a");
    s.openSession("h1", "b");
    const [, b] = s.tiles.map((tile) => tile.id);
    s.toggleMaximize(b);
    s.replaceFocusedTile("h2", "x");
    expect(s.tiles[1].id).toBe(b);
    expect(s.maximizedTile).toBe(b);
  });

  // After a close, the id is no longer position + 1: looking up the tile by
  // its position instead of its id would replace the wrong one.
  it("replaces the tile with the focused id in its place, also when one before it was closed and one follows it", () => {
    const s = twoHosts();
    for (const name of ["a", "b", "c"]) s.openSession("h1", name);
    const [a, b, c] = s.tiles.map((tile) => tile.id);
    s.closeTile(a);
    s.focusTile(b);
    expect(s.tiles.map((tile) => tile.id)).toEqual([b, c]);
    expect(s.replaceFocusedTile("h1", "d")).toEqual({ kind: "replaced", tileId: b, previousKey: "h1/b" });
    expect(s.tiles.map((tile) => tile.id)).toEqual([b, c]);
    expect(s.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/d", "h1/c"]);
    expect(s.focusedTile).toBe(b);
    const rows = s.hosts[0].sessions;
    expect(rows.map((row) => [row.name, row.open])).toEqual([
      ["a", false], ["b", false], ["c", true], ["d", true], ["e", false],
    ]);
  });

  it("replaces on another host with room: the result and the session of the tile are right", () => {
    const s = twoHosts();
    s.openSession("h1", "a");
    s.openSession("h1", "b");
    const [a, b] = s.tiles.map((tile) => tile.id);
    expect(s.replaceFocusedTile("h2", "x")).toEqual({ kind: "replaced", tileId: b, previousKey: "h1/b" });
    expect(s.tiles.map((tile) => tile.id)).toEqual([a, b]);
    expect(s.tiles[1].sessionKey).toBe("h2/x");
    expect(s.tiles[0].sessionKey).toBe("h1/a");
    expect(s.hosts[0].sessions.find((row) => row.name === "b")?.open).toBe(false);
    expect(s.hosts[1].sessions.find((row) => row.name === "x")?.open).toBe(true);
    expect(s.lastFocusedOccupiedTile()).toBe(b);
  });

  it("openLimit names the limit at which openSession would stop, and changes nothing (spec §5.1 item 3)", () => {
    const { s, fill } = limitHosts();
    for (const name of fill) s.openSession("h1", name);
    const focused = s.focusedTile;
    expect(s.openLimit("h1", "over")).toEqual({ kind: "limit", scope: "host", hostId: "h1" });
    // Open: only focus; other host: there is room.
    expect(s.openLimit("h1", fill[0])).toBeNull();
    expect(s.openLimit("h2", "x")).toBeNull();
    expect(s.tiles.map((tile) => tile.sessionKey)).toEqual(fill.map((name) => `h1/${name}`));
    expect(s.focusedTile).toBe(focused);
  });

  it("newSessionLimit names the limit at which a new session would stop, and changes nothing (spec §5.1 item 3)", () => {
    const { s, fill } = limitHosts();
    expect(s.newSessionLimit("h1")).toBeNull();
    for (const name of fill) s.openSession("h1", name);
    const notified = vi.fn();
    s.subscribe(notified);
    expect(s.newSessionLimit("h1")).toEqual({ kind: "limit", scope: "host", hostId: "h1" });
    expect(s.newSessionLimit("h2")).toBeNull();
    expect(s.tiles).toHaveLength(MAX_TILES_PER_HOST);
    expect(notified).not.toHaveBeenCalled();
  });
});

// UX spec §7.7: an edited host gets its saved fields in place, unlike
// `upsertHost`, which replaces the whole host.
describe("AppState: updateHostSettings (UX spec §7.7)", () => {
  it("takes over the saved fields in the same object; connection, sessions, tiles and the expanded state stay", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.openSession("h1", "a");
    const before = s.hosts[0];
    const listener = vi.fn();
    s.subscribe(listener);

    s.updateHostSettings("h1", {
      label: "Build VM", hostname: "10.0.0.9", user: "m", port: 2222,
      keyPath: "C:/keys/k", authKind: "key", tmuxSocket: "agentbridge", historyLimit: 10000,
    });

    expect(s.hosts[0]).toBe(before);
    expect(before).toMatchObject({
      label: "Build VM", hostname: "10.0.0.9", user: "m", port: 2222, keyPath: "C:/keys/k", authKind: "key",
      state: "connected", runtimeId: "r-h1", expanded: true,
    });
    expect(before.sessions.map((session) => session.name)).toEqual(["a"]);
    expect(s.tiles[0].sessionKey).toBe(sessionKey("h1", "a"));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("does nothing for an unknown host", () => {
    const s = new AppState();
    const listener = vi.fn();
    s.subscribe(listener);
    s.updateHostSettings("nope", {
      label: "x", hostname: "x", user: "u", port: 22, keyPath: null, authKind: "agent",
    });
    expect(listener).not.toHaveBeenCalled();
  });
});

// UX spec §7.9, step 2 of the target host chain of Ctrl+Shift+N: "the host of
// the occupied tile focused last". A memory, not a search over all tiles: when
// this tile closes, the chain falls through to the next step, not to some
// other occupied tile.
describe("AppState.hostIdOfTile", () => {
  it("names the host of the tile's session, also when another host's ID starts the same", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.upsertHost(host("h10", ["a"]));
    s.openSession("h10", "a");
    s.openSession("h1", "a");
    expect(s.tiles.map((tile) => s.hostIdOfTile(tile.id))).toEqual(["h10", "h1"]);
  });

  it("is null without a tile and for a closed one", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.openSession("h1", "a");
    const id = s.tiles[0].id;
    s.closeTile(id);
    expect(s.hostIdOfTile(id)).toBeNull();
    expect(s.hostIdOfTile(null)).toBeNull();
  });
});

describe("AppState: the occupied tile focused last (UX spec §7.9)", () => {
  it("remembers the tile focused last", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    expect(s.lastFocusedOccupiedTile()).toBeNull();

    s.openSession("h1", "a");
    s.openSession("h1", "b");
    expect(s.lastFocusedOccupiedTile()).toBe(s.tiles[1].id);

    s.focusTile(s.tiles[0].id);
    expect(s.lastFocusedOccupiedTile()).toBe(s.tiles[0].id);
  });

  it("when every tile is closed, no tile is remembered", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    s.openSession("h1", "a");
    s.openSession("h1", "b");

    for (const tile of [...s.tiles]) s.closeTile(tile.id);

    expect(s.lastFocusedOccupiedTile()).toBeNull();
  });

  it("when the host goes, the memory no longer counts either", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.openSession("h1", "a");

    s.removeHost("h1");

    expect(s.lastFocusedOccupiedTile()).toBeNull();
  });
});

describe("AppState and a session that vanishes from the host", () => {
  it("closes the tile of a session that drops out of setSessions", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    s.openSession("h1", "a"); // tile 0
    s.openSession("h1", "b"); // tile 1
    // "a" was ended on the host; the next list reports only "b".
    s.setSessions("h1", ["b"]);
    // If the key stayed, the tile would be a dead end: `resolveSession`
    // returns `null`, the title is empty, and `requestClose` and
    // `requestReconnect` both return early.
    expect(s.tiles.map((t) => t.sessionKey)).toEqual([sessionKey("h1", "b")]);
  });

  it("ends a maximize when the maximized tile carried the vanished session", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.openSession("h1", "a");
    s.toggleMaximize(s.tiles[0].id);
    expect(s.maximizedTile).toBe(s.tiles[0].id);
    s.setSessions("h1", []);
    // Otherwise the grid would show exactly one tile, and an empty one: the
    // same dead end with no visible way back that `closeTile` avoids when a
    // tile is closed.
    expect(s.maximizedTile).toBeNull();
    expect(s.focusedTile).toBeNull();
  });

  it("leaves a session that stays untouched, with its flags and its tile", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    s.openSession("h1", "a");
    s.lockInput("h1", "a");
    s.setSessions("h1", ["a", "b"]);
    const a = s.hosts[0].sessions.find((x) => x.name === "a")!;
    // The promise of `setSessionRecords` that existing sessions keep their
    // flags must not get lost in the clean-up: a clean-up that hits too much
    // would be worse than none.
    expect(a.open).toBe(true);
    expect(a.inputLocked).toBe(true);
    expect(s.tiles[0].sessionKey).toBe(sessionKey("h1", "a"));
  });
});


describe("AppState: session inventory observations", () => {
  it("distinguishes an unknown inventory from an accepted empty list", () => {
    const state = new AppState();
    state.upsertHost(host("a"));
    expect(state.sessionListForHost("a")).toEqual({ status: "never_loaded", lastSuccessAt: null, error: null });
    state.setSessionListError("a", { message: "Permission denied" });
    expect(state.sessionListForHost("a").status).toBe("never_loaded");
    state.setSessions("a", []);
    expect(state.sessionListForHost("a").status).toBe("current");
    expect(state.sessionListForHost("a").lastSuccessAt).toEqual(expect.any(Number));
    expect(state.sessionListForHost("a").error).toBeNull();
  });

  it("retains accepted names, tile ownership, and input locks on a later list failure", () => {
    const state = new AppState();
    state.upsertHost(host("a"));
    state.setSessions("a", ["one", "two"]);
    state.openSession("a", "one");
    state.openSession("a", "two");
    state.lockInput("a", "one");
    const sessions = state.hosts[0].sessions;
    const tiles = state.tiles.map((tile) => tile.sessionKey);
    const lastSuccessAt = state.sessionListForHost("a").lastSuccessAt;
    state.setSessionListError("a", { code: "control_unavailable", message: "Control transport unavailable", controlGeneration: 4 });
    expect(state.sessionListForHost("a")).toEqual({ status: "stale", lastSuccessAt, error: { code: "control_unavailable", message: "Control transport unavailable", controlGeneration: 4 } });
    expect(state.hosts[0].sessions).toBe(sessions);
    expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(tiles);
    expect(state.hosts[0].state).toBe("connected");
    state.setSessions("a", ["one", "two"]);
    expect(state.sessionListForHost("a").status).toBe("current");
    expect(state.sessionListForHost("a").error).toBeNull();
    expect(sessions[0].inputLocked).toBe(true);
    expect(sessions[1].inputLocked).toBe(false);
  });

  it("invalidates freshness on connection replacement and forgets removed host observations", () => {
    const state = new AppState();
    state.upsertHost(host("a"));
    state.setSessions("a", ["one"]);
    state.setRuntimeId("a", "new-runtime");
    expect(state.sessionListForHost("a").status).toBe("stale");
    expect(state.hosts[0].sessions.map((session) => session.name)).toEqual(["one"]);
    state.removeHost("a");
    state.upsertHost(host("a"));
    expect(state.sessionListForHost("a").status).toBe("never_loaded");
    expect(state.sessionListForHost("a").lastSuccessAt).toBeNull();
  });
});

describe("AppState.patchSessionStatus", () => {
  function bound(state: AppState, name: string, sessionId: number): void {
    const session = state.hosts[0].sessions.find((row) => row.name === name)!;
    session.sessionId = sessionId;
    session.serverPid = 50;
    session.serverStartTime = 1000;
    session.status = "unknown";
    session.statusReason = "no agent source is attached yet";
  }

  const server = { serverPid: 50, serverStartTime: 1000 };
  const replacement = { serverPid: 77, serverStartTime: 2000 };

  it("does not revive an ended session when a new tmux server reuses its id", () => {
    const state = new AppState();
    state.upsertHost(host("h1", ["a"]));
    state.setSessions("h1", ["a"]);
    bound(state, "a", 0);
    state.hosts[0].sessions[0].status = "ended";
    state.patchSessionStatus("h1", [
      { name: "foreign", sessionId: 0, ...replacement, status: "busy", statusReason: "agent is busy" },
    ]);
    expect(state.hosts[0].sessions[0].status).toBe("ended");
  });

  it("ends a session whose tmux server was replaced, even if the new server reuses its id", () => {
    const state = new AppState();
    state.upsertHost(host("h1", ["a"]));
    state.setSessions("h1", ["a"]);
    bound(state, "a", 0);
    state.hosts[0].sessions[0].status = "idle";
    state.patchSessionStatus("h1", [
      { name: "foreign", sessionId: 0, ...replacement, status: "busy", statusReason: "agent is busy" },
    ]);
    expect(state.hosts[0].sessions[0].status).toBe("ended");
  });

  it("leaves bound sessions untouched when the list carries no numeric ids", () => {
    const state = new AppState();
    state.upsertHost(host("h1", ["a"]));
    state.setSessions("h1", ["a"]);
    bound(state, "a", 1);
    state.hosts[0].sessions[0].status = "idle";
    state.hosts[0].sessions[0].statusReason = "agent is idle";
    state.patchSessionStatus("h1", [
      {
        name: "a",
        sessionId: null,
        serverPid: null,
        serverStartTime: null,
        status: "unknown",
        statusReason: "tmux version is not a measured 3.0/3.3a/3.4 inventory",
      },
    ]);
    expect(state.hosts[0].sessions[0]).toMatchObject({ status: "idle", statusReason: "agent is idle" });
  });

  it("updates status without adding, removing, or renaming sessions", () => {
    const state = new AppState();
    state.upsertHost(host("h1", ["a", "b"]));
    state.setSessions("h1", ["a", "b"]);
    bound(state, "a", 1);
    bound(state, "b", 2);
    state.patchSessionStatus("h1", [
      { name: "renamed", sessionId: 1, ...server, status: "busy", statusReason: "agent is busy" },
      { name: "b", sessionId: 2, ...server, status: "idle", statusReason: "agent is idle" },
      { name: "c", sessionId: 3, ...server, status: "waiting", statusReason: "permission prompt" },
    ]);
    expect(state.hosts[0].sessions.map((session) => session.name)).toEqual(["a", "b"]);
    expect(state.hosts[0].sessions[0]).toMatchObject({
      name: "a",
      sessionId: 1,
      status: "busy",
      statusReason: "agent is busy",
    });
    expect(state.hosts[0].sessions[1]).toMatchObject({
      name: "b",
      sessionId: 2,
      status: "idle",
      statusReason: "agent is idle",
    });
  });

  it("marks a missing bound id ended without closing its tile", () => {
    const state = new AppState();
    state.upsertHost(host("h1", ["a", "b"]));
    state.setSessions("h1", ["a", "b"]);
    bound(state, "a", 1);
    bound(state, "b", 2);
    state.openSession("h1", "b");
    state.patchSessionStatus("h1", [
      { name: "a", sessionId: 1, ...server, status: "unknown", statusReason: "no agent source is attached yet" },
    ]);
    expect(state.hosts[0].sessions.map((session) => session.name)).toEqual(["a", "b"]);
    expect(state.hosts[0].sessions[1]).toMatchObject({
      name: "b",
      sessionId: 2,
      open: true,
      status: "ended",
      statusReason: "bound session is absent from a complete inventory",
    });
    expect(state.tiles[0].sessionKey).toBe(sessionKey("h1", "b"));
  });

  it("does not invent ended for a name-only unverified session", () => {
    const state = new AppState();
    state.upsertHost(host("h1", ["a"]));
    state.setSessions("h1", ["a"]);
    state.hosts[0].sessions[0].sessionId = null;
    state.hosts[0].sessions[0].status = "unknown";
    state.patchSessionStatus("h1", []);
    expect(state.hosts[0].sessions[0].name).toBe("a");
    expect(state.hosts[0].sessions[0].sessionId).toBeNull();
    expect(state.hosts[0].sessions[0].status).toBe("unknown");
  });

  it("does not notify when status is unchanged", () => {
    const state = new AppState();
    state.upsertHost(host("h1", ["a"]));
    state.setSessions("h1", ["a"]);
    bound(state, "a", 1);
    let notified = 0;
    state.subscribe(() => {
      notified += 1;
    });
    state.patchSessionStatus("h1", [
      { name: "a", sessionId: 1, ...server, status: "unknown", statusReason: "no agent source is attached yet" },
    ]);
    expect(notified).toBe(0);
  });
});

describe("AppState.setSessionRecords", () => {
  it("applies ids and status before its single notification", () => {
    const state = new AppState();
    state.upsertHost(host("h1", []));
    const seen: Array<string | null | undefined> = [];
    state.subscribe(() => seen.push(state.hosts[0].sessions[0]?.status));
    state.setSessionRecords("h1", [
      {
        name: "a",
        sessionId: 3,
        serverPid: 50,
        serverStartTime: 1000,
        windowId: 0,
        paneId: 0,
        panePid: 10,
        status: "waiting",
        statusReason: "permission prompt",
      },
    ]);
    expect(seen).toEqual(["waiting"]);
    expect(state.hosts[0].sessions[0]).toMatchObject({
      name: "a",
      sessionId: 3,
      serverPid: 50,
      serverStartTime: 1000,
      panePid: 10,
      status: "waiting",
      statusReason: "permission prompt",
    });
  });
});

describe("AppState status freshness", () => {
  function observed(): AppState {
    const state = new AppState();
    state.upsertHost(host("h1", ["a"]));
    state.setHostState("h1", "connected");
    state.setSessionRecords("h1", [{ name: "a", status: "busy", statusReason: "agent is busy" }], 1000);
    return state;
  }

  it("a failed status query makes the status stale until the next observation", () => {
    const state = observed();
    expect(state.isStatusCurrent("h1")).toBe(true);
    let notified = 0;
    state.subscribe(() => {
      notified += 1;
    });
    state.markStatusStale("h1");
    state.markStatusStale("h1");
    expect(notified).toBe(1);
    expect(state.isStatusCurrent("h1")).toBe(false);
    expect(state.statusFreshnessForHost("h1")).toEqual({ stale: true, observedAt: 1000 });
    state.patchSessionStatus("h1", [], 2000);
    expect(notified).toBe(2);
    expect(state.statusFreshnessForHost("h1")).toEqual({ stale: false, observedAt: 2000 });
    expect(state.isStatusCurrent("h1")).toBe(true);
  });

  it("a broken control connection makes the status stale; recovery waits for an observation", () => {
    const state = observed();
    state.setControlState("h1", { generation: 1, state: "degraded", message: null });
    expect(state.isStatusCurrent("h1")).toBe(false);
    state.setControlState("h1", { generation: 1, state: "ready", message: null });
    expect(state.isStatusCurrent("h1")).toBe(false);
    state.patchSessionStatus("h1", [], 3000);
    expect(state.isStatusCurrent("h1")).toBe(true);
  });

  it("a new connection is stale until its first session list", () => {
    const state = observed();
    state.setRuntimeId("h1", "r-new");
    expect(state.isStatusCurrent("h1")).toBe(false);
    state.setSessionRecords("h1", [{ name: "a", status: "idle", statusReason: "agent is idle" }], 4000);
    expect(state.isStatusCurrent("h1")).toBe(true);
  });

  it("a host that is not connected has no current status", () => {
    const state = observed();
    state.setHostState("h1", "failed");
    expect(state.isStatusCurrent("h1")).toBe(false);
  });
});

describe("AppState: stale status per session (UX spec §5.2)", () => {
  const server = { serverPid: 50, serverStartTime: 1000 };

  /** Three bound sessions with a status from a list at 1000. */
  function polled(): AppState {
    const state = new AppState();
    state.upsertHost(host("h1"));
    state.setSessionRecords("h1", [
      { name: "a", sessionId: 1, ...server, status: "waiting", statusReason: "permission prompt" },
      { name: "b", sessionId: 2, ...server, status: "busy", statusReason: "agent is busy" },
      { name: "c", sessionId: 3, ...server, status: "unknown", statusReason: "no agent source is attached yet" },
    ], 1000);
    return state;
  }

  function row(sessionId: number, status: string, statusReason = "") {
    return { name: "", sessionId, ...server, status, statusReason };
  }

  function session(state: AppState, name: string) {
    return state.hosts[0].sessions.find((candidate) => candidate.name === name)!;
  }

  it("keepStatusStale keeps the value, marks only this session stale and remembers the time of the observation", () => {
    const state = polled();
    let notified = 0;
    state.subscribe(() => { notified += 1; });
    state.keepStatusStale("h1", ["a"]);
    expect(notified).toBe(1);
    expect(session(state, "a")).toMatchObject({ status: "waiting", statusReason: "permission prompt" });
    expect(state.isSessionStatusCurrent("h1", "a")).toBe(false);
    expect(state.sessionStatusObservedAt("h1", "a")).toBe(1000);
    // The neighbours on the same host stay current, and so does the host itself.
    expect(state.isSessionStatusCurrent("h1", "b")).toBe(true);
    expect(state.isStatusCurrent("h1")).toBe(true);
  });

  it("keepStatusStale keeps only waiting, busy and idle, and keeps the first time", () => {
    const state = polled();
    state.keepStatusStale("h1", ["c", "missing"]);
    expect(state.isSessionStatusCurrent("h1", "c")).toBe(true);
    state.keepStatusStale("h1", ["a"]);
    // The query itself succeeds at 2000; a stays kept because its source failed.
    state.patchSessionStatus("h1", [row(1, "unknown"), row(2, "busy"), row(3, "unknown")], 2000, { keepUnknown: true });
    state.keepStatusStale("h1", ["a"]);
    expect(state.sessionStatusObservedAt("h1", "a")).toBe(1000);
  });

  it("a kept session that is missing from the complete inventory ends", () => {
    const state = polled();
    state.keepStatusStale("h1", ["b"]);
    state.patchSessionStatus("h1", [row(1, "waiting", "permission prompt"), row(3, "unknown")], 2000, { keepUnknown: true });
    expect(session(state, "b").status).toBe("ended");
    expect(state.isSessionStatusCurrent("h1", "b")).toBe(true);
  });

  it("an unknown row from a failed source neither overwrites nor ends a live value", () => {
    const state = polled();
    state.patchSessionStatus("h1", [row(1, "unknown"), row(2, "unknown"), row(3, "unknown")], 2000, { keepUnknown: true });
    expect(session(state, "a")).toMatchObject({ status: "waiting", statusReason: "permission prompt" });
    expect(session(state, "b")).toMatchObject({ status: "busy", statusReason: "agent is busy" });
    expect(state.isSessionStatusCurrent("h1", "a")).toBe(false);
    expect(state.sessionStatusObservedAt("h1", "a")).toBe(1000);
    // The query itself succeeded; only the kept values are history.
    expect(state.isStatusCurrent("h1")).toBe(true);
    expect(state.isSessionStatusCurrent("h1", "c")).toBe(true);
    expect(state.sessionStatusObservedAt("h1", "c")).toBe(2000);
    // A further query with a failed source does not move the time.
    state.patchSessionStatus("h1", [row(1, "unknown"), row(2, "unknown"), row(3, "unknown")], 3000, { keepUnknown: true });
    expect(state.sessionStatusObservedAt("h1", "a")).toBe(1000);
  });

  it("the next current value ends the staleness, even when it stays the same", () => {
    const state = polled();
    state.patchSessionStatus("h1", [row(1, "unknown"), row(2, "unknown"), row(3, "unknown")], 2000, { keepUnknown: true });
    let notified = 0;
    state.subscribe(() => { notified += 1; });
    state.patchSessionStatus("h1", [row(1, "waiting", "permission prompt"), row(2, "busy", "agent is busy"), row(3, "unknown", "no agent source is attached yet")], 3000);
    expect(notified).toBe(1);
    expect(state.isSessionStatusCurrent("h1", "a")).toBe(true);
    expect(state.sessionStatusObservedAt("h1", "a")).toBe(3000);
  });

  it("with working sources, unknown counts as an observation and replaces the old value", () => {
    const state = polled();
    state.patchSessionStatus("h1", [row(1, "unknown"), row(2, "busy"), row(3, "unknown")], 2000, { keepUnknown: true });
    state.patchSessionStatus("h1", [row(1, "unknown", "no agent source is attached yet"), row(2, "busy"), row(3, "unknown")], 3000);
    expect(session(state, "a").status).toBe("unknown");
    expect(state.isSessionStatusCurrent("h1", "a")).toBe(true);
  });

  it("a live value from the working source counts although the other source failed", () => {
    const state = polled();
    state.patchSessionStatus("h1", [row(1, "idle", "agent is idle"), row(2, "unknown"), row(3, "unknown")], 2000, { keepUnknown: true });
    expect(session(state, "a").status).toBe("idle");
    expect(state.isSessionStatusCurrent("h1", "a")).toBe(true);
    expect(state.isSessionStatusCurrent("h1", "b")).toBe(false);
  });

  /** a is kept since 1000; the host itself was last observed at 2000. */
  function keptSince1000(): AppState {
    const state = polled();
    state.patchSessionStatus("h1", [row(1, "unknown"), row(2, "busy"), row(3, "unknown")], 2000, { keepUnknown: true });
    expect(state.sessionStatusObservedAt("h1", "a")).toBe(1000);
    return state;
  }

  it("a new list ends the staleness", () => {
    const state = keptSince1000();
    state.setSessionRecords("h1", [
      { name: "a", status: "waiting", statusReason: "permission prompt" },
      { name: "b" },
      { name: "c" },
    ], 3000);
    expect(state.isSessionStatusCurrent("h1", "a")).toBe(true);
    expect(state.sessionStatusObservedAt("h1", "a")).toBe(3000);
  });

  it("a new connection forgets the kept values", () => {
    const state = keptSince1000();
    state.setRuntimeId("h1", "r-new");
    // The host is stale until the first list; its time now holds for all sessions.
    expect(state.isSessionStatusCurrent("h1", "a")).toBe(false);
    expect(state.sessionStatusObservedAt("h1", "a")).toBe(2000);
  });

  it("removing the host forgets the kept values", () => {
    const state = keptSince1000();
    state.removeHost("h1");
    state.upsertHost(host("h1", ["a"]));
    expect(state.sessionStatusObservedAt("h1", "a")).toBeNull();
  });

  it("a stale host makes its sessions stale too", () => {
    const state = polled();
    state.markStatusStale("h1");
    expect(state.isSessionStatusCurrent("h1", "b")).toBe(false);
    expect(state.sessionStatusObservedAt("h1", "b")).toBe(1000);
  });
});

describe("AppState: session list and control state (UX spec §5.2)", () => {
  it("makes the list stale only on degraded, reconnecting and authentication_required", () => {
    const state = new AppState();
    state.upsertHost(host("h1"));
    state.setSessions("h1", ["a"]);
    state.setControlState("h1", { generation: 1, state: "ready", message: null });
    expect(state.sessionListForHost("h1").status).toBe("current");
    for (const control of ["degraded", "reconnecting", "authentication_required"] as const) {
      state.setSessions("h1", ["a"]);
      state.setControlState("h1", { generation: 1, state: control, message: null });
      expect(state.sessionListForHost("h1").status, control).toBe("stale");
    }
  });
});

describe("AppState: self-repair of the control connection (UX spec §5.3)", () => {
  it("tracks the running series per host and notifies on every change", () => {
    const state = new AppState();
    state.upsertHost(host("h1"));
    state.upsertHost(host("h2"));
    let notified = 0;
    state.subscribe(() => { notified += 1; });
    expect(state.isControlSelfRepairing("h1")).toBe(false);
    state.setControlSelfRepairing("h1", true);
    state.setControlSelfRepairing("h1", true);
    expect(notified).toBe(1);
    expect(state.isControlSelfRepairing("h1")).toBe(true);
    expect(state.isControlSelfRepairing("h2")).toBe(false);
    state.setControlSelfRepairing("h1", false);
    expect(notified).toBe(2);
    expect(state.isControlSelfRepairing("h1")).toBe(false);
  });

  it.each(["runtime", "failed", "remove"] as const)("forgets the series on %s", (change) => {
    const state = new AppState();
    state.upsertHost(host("h1"));
    state.setControlSelfRepairing("h1", true);
    if (change === "runtime") state.setRuntimeId("h1", "r-other");
    else if (change === "failed") state.setHostState("h1", "failed", "lost");
    else state.removeHost("h1");
    expect(state.isControlSelfRepairing("h1")).toBe(false);
  });

  it("starts no series for an unknown host", () => {
    const state = new AppState();
    state.setControlSelfRepairing("ghost", true);
    expect(state.isControlSelfRepairing("ghost")).toBe(false);
  });
});

describe("AppState: reconnecting a host (UX spec §5.4)", () => {
  function lostHost(id: string): Host {
    return { ...host(id), state: "failed", error: "The terminal connection was lost." };
  }

  it("tracks the running series per host and notifies only on a change", () => {
    const state = new AppState();
    state.upsertHost(lostHost("h1"));
    state.upsertHost(lostHost("h2"));
    let notified = 0;
    state.subscribe(() => { notified += 1; });
    expect(state.isHostReconnecting("h1")).toBe(false);
    state.setHostReconnecting("h1", true);
    state.setHostReconnecting("h1", true);
    expect(notified).toBe(1);
    expect(state.isHostReconnecting("h1")).toBe(true);
    expect(state.isHostReconnecting("h2")).toBe(false);
    state.setHostReconnecting("h1", false);
    state.setHostReconnecting("h1", false);
    expect(notified).toBe(2);
    expect(state.isHostReconnecting("h1")).toBe(false);
  });

  it("outlasts the in-between states of an attempt", () => {
    const state = new AppState();
    state.upsertHost(lostHost("h1"));
    state.setHostReconnecting("h1", true);
    // An attempt goes through "connecting" and, if it fails, back to "failed".
    state.setHostState("h1", "connecting");
    state.setHostState("h1", "failed", "unreachable");
    expect(state.isHostReconnecting("h1")).toBe(true);
  });

  it.each(["connected", "remove"] as const)("forgets the series on %s", (change) => {
    const state = new AppState();
    state.upsertHost(lostHost("h1"));
    state.setHostReconnecting("h1", true);
    if (change === "connected") state.setHostState("h1", "connected");
    else state.removeHost("h1");
    expect(state.isHostReconnecting("h1")).toBe(false);
  });

  it("starts no series for an unknown or connected host", () => {
    const state = new AppState();
    state.upsertHost(host("live"));
    state.setHostReconnecting("ghost", true);
    state.setHostReconnecting("live", true);
    expect(state.isHostReconnecting("ghost")).toBe(false);
    expect(state.isHostReconnecting("live")).toBe(false);
  });
});

describe("AppState: workspace (UX spec §7.1, §7.2)", () => {
  it("expands and collapses a host and notifies only on a change", () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1"), expanded: false });
    const fn = vi.fn();
    s.subscribe(fn);

    s.setHostExpanded("h1", true);
    expect(s.hosts[0].expanded).toBe(true);
    expect(fn).toHaveBeenCalledTimes(1);

    s.setHostExpanded("h1", true);
    s.setHostExpanded("ghost", true);
    expect(fn).toHaveBeenCalledTimes(1);

    s.setHostExpanded("h1", false);
    expect(s.hosts[0].expanded).toBe(false);
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe("AppState: sessions of the default socket (standard-socket spec 2026-10-25 §5, §6.3, §7)", () => {
  const binding = { sessionId: 1, serverPid: 10, serverStartTime: 20, windowId: 1, paneId: 1, panePid: 100 };
  const bound = (name: string, sessionId: number) => ({
    name,
    sessionId,
    serverPid: 10,
    serverStartTime: 20,
    status: "idle",
    statusReason: null,
  });

  it("keeps sessions of the same name on both sockets apart in the key", () => {
    expect(sessionKey("h1", "main", "default")).toBe("h1/default:main");
    expect(sessionKey("h1", "main", "default")).not.toBe(sessionKey("h1", "main"));
    expect(sessionKey("h1", "main", "app")).toBe(sessionKey("h1", "main"));
  });

  it("the list of one socket replaces only its sessions and closes only its tiles", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setSessionRecords("h1", [{ name: "main" }], 1);
    s.setSessionRecords("h1", [{ name: "main" }, { name: "other" }], 1, "default");
    expect(s.hosts[0].sessions.map((x) => [x.name, x.socket ?? "app"])).toEqual([
      ["main", "app"],
      ["main", "default"],
      ["other", "default"],
    ]);
    s.openSession("h1", "main");
    s.openSession("h1", "main", "default");
    expect(s.tiles.map((t) => t.sessionKey)).toEqual(["h1/main", "h1/default:main"]);

    s.setSessionRecords("h1", [{ name: "other" }], 2, "default");
    expect(s.tiles.map((t) => t.sessionKey)).toEqual(["h1/main"]);
    expect(s.hosts[0].sessions.map((x) => [x.name, x.socket ?? "app"])).toEqual([
      ["main", "app"],
      ["other", "default"],
    ]);
    s.setSessionRecords("h1", [], 3);
    expect(s.tiles).toEqual([]);
    expect(s.hosts[0].sessions.map((x) => x.name)).toEqual(["other"]);
  });

  it("keeps list state and freshness per socket", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setSessionRecords("h1", [{ name: "main" }], 1);
    s.setSessionListError("h1", { message: "default failed" }, "default");
    expect(s.sessionListForHost("h1").status).toBe("current");
    expect(s.sessionListForHost("h1", "default").error?.message).toBe("default failed");

    s.markStatusStale("h1", "default");
    expect(s.isStatusCurrent("h1")).toBe(true);
    expect(s.isStatusCurrent("h1", "default")).toBe(false);

    s.setControlState("h1", { generation: 1, state: "degraded", message: null });
    expect(s.isStatusCurrent("h1")).toBe(false);
    expect(s.sessionListForHost("h1").status).toBe("stale");
  });

  it("a query of the default socket ends no session of the own socket", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setSessionRecords("h1", [bound("main", 1)], 1);
    s.setSessionRecords("h1", [bound("main", 1)], 1, "default");
    // A complete query of the default socket without session 1 ends only
    // that socket's "main".
    s.patchSessionStatus("h1", [], 2, { socket: "default" });
    const [own, foreign] = s.hosts[0].sessions;
    expect(own.status).toBe("idle");
    expect(foreign.status).toBe("ended");
    s.patchSessionStatus("h1", [{ ...bound("", 1), status: "waiting" }], 3);
    expect(own.status).toBe("waiting");
    expect(foreign.status).toBe("ended");
  });

  it("locks and restores tiles per socket", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setSessionRecords("h1", [{ name: "main" }], 1);
    s.setSessionRecords("h1", [{ name: "main", ...binding }], 1, "default");
    s.restoreTiles([{ hostId: "h1", name: "main", socket: "default" as const }], () => 0);
    expect(s.tiles.map((t) => t.sessionKey)).toEqual(["h1/default:main"]);
    s.lockInput("h1", "main", "default");
    const [own, foreign] = s.hosts[0].sessions;
    expect([own.inputLocked, foreign.inputLocked]).toEqual([false, true]);
    expect([own.open, foreign.open]).toEqual([false, true]);
  });
});

describe("AppState: unbound sessions and the switch", () => {
  it("does not restore a tile of the default socket without a binding", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setSessionRecords("h1", [{ name: "grouped", sessionId: 3 }], 1, "default");
    s.restoreTiles([{ hostId: "h1", name: "grouped", socket: "default" as const }], () => 0);
    expect(s.tiles).toEqual([]);
  });

  it("dismisses a default socket error when hidden even when the list never loaded", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setSessionListError("h1", { message: "failed" }, "default");
    const notified = vi.fn();
    s.subscribe(notified);
    s.clearSocket("h1", "default");
    expect(s.sessionListForHost("h1", "default").error).toBeNull();
    expect(notified).toHaveBeenCalledOnce();
  });

  it("with the switch off, removes the sessions of the default socket without counting its list as loaded", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setSessionRecords("h1", [{ name: "own" }], 1);
    s.setSessionRecords(
      "h1",
      [{ name: "main", sessionId: 1, serverPid: 2, serverStartTime: 3, windowId: 4, paneId: 5, panePid: 6 }],
      1,
      "default",
    );
    s.openSession("h1", "main", "default");
    const notified = vi.fn();
    s.subscribe(notified);
    s.clearSocket("h1", "default");
    expect(s.hosts[0].sessions.map((x) => x.name)).toEqual(["own"]);
    expect(s.tiles).toEqual([]);
    expect(s.sessionListForHost("h1", "default").status).toBe("never_loaded");
    expect(s.sessionListForHost("h1").status).toBe("current");
    notified.mockClear();
    s.clearSocket("h1", "default");
    expect(notified).not.toHaveBeenCalled();
  });
});
