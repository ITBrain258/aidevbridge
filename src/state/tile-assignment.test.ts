// @vitest-environment node
import { describe, expect, it } from "vitest";
import { MAX_TILES, MAX_TILES_PER_HOST, planOpen, planReplace, type Tile } from "./tile-assignment";

/** Tiles in display order; the host is the part before the slash. */
function list(keys: string[]): Tile[] {
  return keys.map((sessionKey, i) => ({ id: i + 1, sessionKey, lastFocusedAt: 0 }));
}
const hostOf = (key: string): string | null => key.split("/")[0] ?? null;

/** `n` session keys of one host, `${hostId}/1` to `${hostId}/n`. The counts
 * follow from the limits; only the first limit test names the eight. */
function keysOf(hostId: string, n: number): string[] {
  return Array.from({ length: n }, (_, i) => `${hostId}/${i + 1}`);
}

describe("planOpen (spec 2026-10-19 §5.1, §5.3)", () => {
  it("focuses the tile that already shows the session", () => {
    expect(planOpen(list(["h/a", "h/b"]), "h/b", "h", hostOf)).toEqual({ kind: "focus", tileId: 2 });
  });

  it("adds a new session instead of replacing a tile", () => {
    expect(planOpen(list(["h/a"]), "h/b", "h", hostOf)).toEqual({ kind: "add" });
  });

  it("reports the limit per host before a ninth tile of the same host is made (spec §8.1)", () => {
    expect(MAX_TILES_PER_HOST).toBe(8);
    expect(planOpen(list(keysOf("h", MAX_TILES_PER_HOST - 1)), "h/neu", "h", hostOf)).toEqual({ kind: "add" });
    const full = list(keysOf("h", MAX_TILES_PER_HOST));
    expect(planOpen(full, "h/neu", "h", hostOf)).toEqual({ kind: "limit", scope: "host" });
    expect(planOpen(full, "g/1", "g", hostOf)).toEqual({ kind: "add" });
  });

  it("reports the total limit at nine tiles", () => {
    const tiles = list(["a/1", "a/2", "b/1", "b/2", "c/1", "c/2", "d/1", "d/2", "e/1"]);
    expect(tiles).toHaveLength(MAX_TILES);
    expect(planOpen(tiles, "f/1", "f", hostOf)).toEqual({ kind: "limit", scope: "total" });
  });

  it("focuses an open session also at the limit", () => {
    const tiles = list(keysOf("h", MAX_TILES_PER_HOST));
    expect(planOpen(tiles, "h/neu", "h", hostOf)).toEqual({ kind: "limit", scope: "host" });
    expect(planOpen(tiles, "h/3", "h", hostOf)).toEqual({ kind: "focus", tileId: 3 });
  });

  it("without a key (a session that does not exist yet) only the two limits count", () => {
    expect(planOpen(list(keysOf("h", MAX_TILES_PER_HOST - 1)), null, "h", hostOf)).toEqual({ kind: "add" });
    expect(planOpen(list(keysOf("h", MAX_TILES_PER_HOST)), null, "h", hostOf)).toEqual({ kind: "limit", scope: "host" });
    const nine = list(["a/1", "a/2", "b/1", "b/2", "c/1", "c/2", "d/1", "d/2", "e/1"]);
    expect(planOpen(nine, null, "e", hostOf)).toEqual({ kind: "limit", scope: "total" });
  });

  it("eight tiles of one host and one of another fill the total; the limit per host comes first (spec §8.1)", () => {
    const nine = list([...keysOf("h", MAX_TILES_PER_HOST), "g/1"]);
    expect(nine).toHaveLength(MAX_TILES);
    // A ninth request for h names h's limit, a tenth one elsewhere the total.
    expect(planOpen(nine, "h/neu", "h", hostOf)).toEqual({ kind: "limit", scope: "host" });
    expect(planOpen(nine, "g/2", "g", hostOf)).toEqual({ kind: "limit", scope: "total" });
    expect(planOpen(nine, "f/1", "f", hostOf)).toEqual({ kind: "limit", scope: "total" });
  });
});

describe("planReplace (spec 2026-10-19 §5.2)", () => {
  it("replaces the focused tile", () => {
    expect(planReplace(list(["h/a", "h/b"]), "h/c", "h", hostOf, 2)).toEqual({ kind: "replace", tileId: 2 });
  });

  it("adds when no tile is focused", () => {
    expect(planReplace(list(["h/a"]), "h/c", "h", hostOf, null)).toEqual({ kind: "add" });
  });

  it("only focuses when the session is already open", () => {
    expect(planReplace(list(["h/a", "h/b"]), "h/a", "h", hostOf, 2)).toEqual({ kind: "focus", tileId: 1 });
  });

  it("replaces on the same host also at its limit", () => {
    const tiles = list(keysOf("h", MAX_TILES_PER_HOST));
    expect(planOpen(tiles, "h/neu", "h", hostOf)).toEqual({ kind: "limit", scope: "host" });
    expect(planReplace(tiles, "h/neu", "h", hostOf, MAX_TILES_PER_HOST)).toEqual({ kind: "replace", tileId: MAX_TILES_PER_HOST });
  });

  it("reports the limit when the focused tile belongs to another host", () => {
    // One tile below the limit: the session replaces the focused tile of the other host.
    const below = list([...keysOf("h", MAX_TILES_PER_HOST - 1), "g/x"]);
    expect(planReplace(below, "h/neu", "h", hostOf, MAX_TILES_PER_HOST)).toEqual({ kind: "replace", tileId: MAX_TILES_PER_HOST });
    const tiles = list([...keysOf("h", MAX_TILES_PER_HOST), "g/x"]);
    expect(planReplace(tiles, "h/neu", "h", hostOf, MAX_TILES_PER_HOST + 1)).toEqual({ kind: "limit", scope: "host" });
  });
});
