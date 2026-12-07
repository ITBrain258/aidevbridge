// The rules of §5.1-§5.3 in spec 2026-10-19, as pure functions on purpose,
// without state and without the DOM: they decide whether a choice adds a tile,
// focuses one, replaces one or stops at a limit. A wrong decision here is one
// the user sees, so it has to be testable without a window and without the
// backend.

/** A tile (spec 2026-10-19 §4.1). */
export interface Tile {
  /** Fixed for the lifetime of the tile. Focus and maximize refer to it; the
   * position is the index in `AppState.tiles`. */
  id: number;
  /** The `sessionKey` of the session (`app-state.ts`). It names the host,
   * because two hosts may have tmux sessions of the same name. There are no
   * empty tiles. */
  sessionKey: string;
  /** A counter that only goes up, NOT `Date.now()`: two focus changes in the
   * same millisecond would otherwise look the same. `app-state.ts` sets it. */
  lastFocusedAt: number;
}

/** Spec 2026-10-19 §8.1: at most nine tiles (Ctrl+Shift+1-9), at most eight
 * per host. Eight is the number of PTY channels the terminal connection of a
 * host has (`owned_operations.rs`); replacing a tile at the limit waits there
 * until the old channel is free (`SLOT_WAIT`). More than four per host work
 * only with the open queue (`terminal-open-queue.ts`, at most four
 * `open_terminal` per host at once) and because maximizing only hides the
 * other tiles: they keep their channels. Un-maximizing closes nothing and
 * opens only what has lost its live channel meanwhile (a reconnected host, a
 * dropped channel). */
export const MAX_TILES = 9;
export const MAX_TILES_PER_HOST = 8;

export interface TileLimits {
  total: number;
  perHost: number;
}

export const TILE_LIMITS: TileLimits = Object.freeze({ total: MAX_TILES, perHost: MAX_TILES_PER_HOST });

/** What choosing a session does (spec 2026-10-19 §5.1). Only Ctrl+click and
 * Ctrl+Enter replace (§5.2), so replacing has a wider type of its own
 * (`ReplacePlan`): `openSession` never has to handle that case. */
export type OpenPlan =
  | { kind: "focus"; tileId: number }
  | { kind: "add" }
  | { kind: "limit"; scope: "host" | "total" };

export type ReplacePlan = OpenPlan | { kind: "replace"; tileId: number };

function hostCount(tiles: readonly Tile[], hostId: string, hostOf: (key: string) => string | null): number {
  return tiles.filter((tile) => hostOf(tile.sessionKey) === hostId).length;
}

/** A click in the waiting lane or the list, Enter in quick open,
 * Ctrl+Shift+A, "New session" (spec 2026-10-19 §5.1): open -> focus,
 * otherwise add, at a limit nothing (§5.3). The limit per host comes before
 * the total, because its notice names the more precise reason. `key` is
 * `null` for a session that does not exist yet ("New session"): it is in no
 * tile, and only the two limits count. */
export function planOpen(
  tiles: readonly Tile[],
  key: string | null,
  hostId: string,
  hostOf: (key: string) => string | null,
  limits: TileLimits = TILE_LIMITS,
): OpenPlan {
  const open = key === null ? undefined : tiles.find((tile) => tile.sessionKey === key);
  if (open) return { kind: "focus", tileId: open.id };
  if (hostCount(tiles, hostId, hostOf) >= limits.perHost) return { kind: "limit", scope: "host" };
  if (tiles.length >= limits.total) return { kind: "limit", scope: "total" };
  return { kind: "add" };
}

/** Ctrl+click, Ctrl+Enter (spec 2026-10-19 §5.2): replaces the focused tile
 * in its place. The total does not change; the count per host changes only
 * when the focused tile belongs to another host, so only then does its limit
 * apply. */
export function planReplace(
  tiles: readonly Tile[],
  key: string,
  hostId: string,
  hostOf: (key: string) => string | null,
  focusedTile: number | null,
  limits: TileLimits = TILE_LIMITS,
): ReplacePlan {
  const open = tiles.find((tile) => tile.sessionKey === key);
  if (open) return { kind: "focus", tileId: open.id };
  const focused = tiles.find((tile) => tile.id === focusedTile);
  if (!focused) return planOpen(tiles, key, hostId, hostOf, limits);
  const sameHost = hostOf(focused.sessionKey) === hostId;
  if (!sameHost && hostCount(tiles, hostId, hostOf) >= limits.perHost) return { kind: "limit", scope: "host" };
  return { kind: "replace", tileId: focused.id };
}
