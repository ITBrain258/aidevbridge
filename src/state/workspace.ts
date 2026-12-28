// The workspace in settings.toml (UX spec §7.1, §7.2, §9.2): layout,
// collapsed sidebar, expanded hosts, the hosts the user wants connected, the
// tiles, and the directories per host.
//
// This module derives the workspace from `AppState`, compares it with the
// stored one and writes it 500 ms after the last change as a whole snapshot
// (`ui_settings` replaces `workspace` as a whole). At startup it applies what
// the user had last. Besides that it keeps what AppState does not know:
//
// - `connected` follows events, not the state of the moment: a host is added
//   after each successful connection and removed only when the user
//   disconnects or removes it. A host that failed on the network stays in.
// - Saved tiles of a host that is not yet connected and listed in this run
//   wait by session key and are included in every snapshot at their
//   position. When the host's list comes, the app adds them once at their
//   saved position, at most at the end -- only if the session still exists
//   and no limit is reached. If the user opens the session first, or removes
//   the host, the entry lapses; other tiles do not take its place (spec
//   2026-10-19 §4.6). So a restart does not lose the tiles of password hosts.
// - `dirs` keeps the directories per host for "New session" (UX spec §7.6):
//   read at startup, replaced after each successful create (`setDirs`).
//
// Without a read state it never writes: a passing read error must not
// overwrite the stored workspace with an empty one.
import { sessionKey, sessionKeyOf, socketOf, type AppState, type Host, type SessionSocket } from "./app-state";
import { MAX_TILES } from "./tile-assignment";
import type { HostDirsDto, TileEntryDto, WorkspaceDto, WorkspaceTargets } from "../views/types";

/** UX spec §7.1: quiet time before the write. */
export const WORKSPACE_PERSIST_MS = 500;
/** UX spec §7.2: the startup sets up at most this many connections at once. */
export const RESTORE_CONNECT_LIMIT = 3;
/** Spec 2026-10-19 §4.6: the startup waits at most this long for the lists of
 * the hosts it connects itself, before it adds the saved tiles. */
export const RESTORE_HOLD_MS = 5000;
/** UX spec §7.6: each host keeps this many recent directories (Rust
 * `MAX_RECENT_DIRS`). */
export const RECENT_DIRS_LIMIT = 5;

/** Slots 0 to 8 (spec 2026-10-19 §4.6). */
const TILE_SLOTS = MAX_TILES;

/** `tiles_version` of the tile list; this is what the frontend writes. */
export const TILES_VERSION = 2;

/** Spec 2026-10-19 §4.6: `layout` is only written as a derived value -- 4
 * from four tiles, 2 for two or three, otherwise 1 -- so that version 0.1.2
 * shows the first four. When read, it counts only for the rule for old files
 * in `readWorkspace`. */
function layoutFor(count: number): 1 | 2 | 4 {
  return count >= 4 ? 4 : count >= 2 ? 2 : 1;
}

/** Where a saved tile belongs in the current row (spec 2026-10-19 §4.6: at
 * its saved position, at most at the end). `anchors` gives, per position, the
 * saved slot of the tile there, or `null` for one the user opened in this
 * run. If restored tiles are already there, the position follows them --
 * behind the last one with a smaller slot, otherwise before the first one with
 * a larger slot -- so that the slot order holds even when the hosts connect
 * in another order. Otherwise the slot itself counts. */
export function insertionIndex(anchors: ReadonlyArray<number | null>, slot: number): number {
  for (let i = anchors.length - 1; i >= 0; i--) {
    const own = anchors[i];
    if (own !== null && own < slot) return i + 1;
  }
  const larger = anchors.findIndex((own) => own !== null && own > slot);
  return larger !== -1 ? larger : Math.min(slot, anchors.length);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Host IDs that exist, each once, in the order read. */
function readHostIds(raw: unknown, known: ReadonlySet<string>): string[] {
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const id of raw) {
    if (typeof id === "string" && known.has(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Usable tiles: an integer slot from 0 to 8, a known host, a session with a
 * name. Each slot and each session at most once (the first entry counts),
 * ordered by slot -- Rust enforces neither. */
function readTiles(raw: unknown, known: ReadonlySet<string>): TileEntryDto[] {
  if (!Array.isArray(raw)) return [];
  const tiles: TileEntryDto[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const { slot, host_id: hostId } = entry;
    if (typeof slot !== "number" || !Number.isInteger(slot) || slot < 0 || slot >= TILE_SLOTS) continue;
    if (typeof hostId !== "string" || !known.has(hostId)) continue;
    const target = storedSession(entry);
    if (target === null) continue;
    const key = sessionKey(hostId, target.name, target.socket);
    if (tiles.some((tile) => tile.slot === slot || tileSessionKey(tile) === key)) continue;
    tiles.push(tileEntry(slot, hostId, target.name, target.socket));
  }
  return tiles.sort((a, b) => a.slot - b.slot);
}

/** `dirs` unchanged, also for unknown hosts (Rust drops them on save) -- as a
 * copy, so that a later change does not change the stored state with it. Only
 * an entry without a `recent` list is dropped; Rust never returns one. */
function readDirs(raw: unknown): Record<string, HostDirsDto> {
  const dirs: Record<string, HostDirsDto> = {};
  if (!isRecord(raw)) return dirs;
  for (const [hostId, entry] of Object.entries(raw)) {
    if (isRecord(entry) && Array.isArray(entry.recent)) dirs[hostId] = { ...entry, recent: [...entry.recent] } as HostDirsDto;
  }
  return dirs;
}

function copyDirs(dirs: Readonly<Record<string, HostDirsDto>>): Record<string, HostDirsDto> {
  const copy: Record<string, HostDirsDto> = {};
  for (const [hostId, entry] of Object.entries(dirs)) copy[hostId] = { ...entry, recent: [...entry.recent] };
  return copy;
}

/** A directory without a trailing slash, so that `/srv/app/` and `/srv/app`
 * are one entry; the root stays `/`. */
function withoutTrailingSlash(dir: string): string {
  return dir.length > 1 ? dir.replace(/\/+$/, "") || "/" : dir;
}

/** The directories of a host after a session was created in `dir` (UX spec
 * §7.6): `dir` is the one used last and comes first in `recent`, each
 * directory at most once, at most five. A trailing slash does not count -- not
 * on older entries either. A new object. */
export function withRecentDir(entry: HostDirsDto | null, dir: string): HostDirsDto {
  const last = withoutTrailingSlash(dir);
  const recent = [...new Set([last, ...(entry?.recent ?? []).map(withoutTrailingSlash)])].slice(0, RECENT_DIRS_LIMIT);
  return { last, recent };
}

/** Checks the read workspace (`UiSettingsDto.workspace`). `null` if it is
 * none: then there is nothing to restore and no state a write could be
 * measured against. Each field on its own; anything unusable becomes the
 * default. Entries of hosts that no longer exist are dropped, except in `dirs`
 * (`readDirs`); Rust drops them only on save. */
export function readWorkspace(raw: unknown, hostIds: readonly string[]): WorkspaceDto | null {
  if (!isRecord(raw)) return null;
  const known = new Set(hostIds);
  const layout = raw.layout === 2 ? 2 : raw.layout === 4 ? 4 : 1;
  const tiles = readTiles(raw.tiles, known);
  // Spec 2026-10-19 §4.6: from an old file (slot model) only the slots that
  // were visible with its `layout` open; parked ones behind them are dropped.
  // After that, the state counts as the new model.
  const kept = raw.tiles_version === TILES_VERSION ? tiles : tiles.filter((tile) => tile.slot < layout);
  return {
    // Derived as when writing: a start without a change writes nothing, even
    // when the file carries another `layout`.
    layout: layoutFor(kept.length),
    tiles_version: TILES_VERSION,
    sidebar_collapsed: raw.sidebar_collapsed === true,
    expanded: readHostIds(raw.expanded, known),
    connected: readHostIds(raw.connected, known),
    tiles: kept,
    dirs: readDirs(raw.dirs),
  };
}

/** Name and socket of a saved tile (standard-socket spec 2026-10-25 §5): a
 * tile of the default socket carries its name in `foreign_session`, and
 * `session` is empty. */
function tileSession(tile: TileEntryDto): { name: string; socket: SessionSocket } {
  return tile.socket === "default" && tile.foreign_session
    ? { name: tile.foreign_session, socket: "default" }
    : { name: tile.session, socket: "app" };
}

function tileSessionKey(tile: TileEntryDto): string {
  const { name, socket } = tileSession(tile);
  return sessionKey(tile.host_id, name, socket);
}

/** The saved form: a tile of the own socket names its session in `session`;
 * one of the default socket uses the form that 0.2.x drops because `session`
 * is empty. */
function tileEntry(slot: number, hostId: string, name: string, socket: SessionSocket): TileEntryDto {
  return socket === "default"
    ? { slot, host_id: hostId, session: "", foreign_session: name, socket: "default" }
    : { slot, host_id: hostId, session: name };
}

/** What a read tile names; any mixed form names nothing (like
 * `settings::TileEntry::is_valid`). */
function storedSession(entry: Record<string, unknown>): { name: string; socket: SessionSocket } | null {
  const { session, foreign_session: foreign, socket } = entry;
  if (foreign == null && socket == null) {
    return typeof session === "string" && session !== "" ? { name: session, socket: "app" } : null;
  }
  const empty = session === undefined || session === "";
  return empty && socket === "default" && typeof foreign === "string" && foreign !== ""
    ? { name: foreign, socket: "default" }
    : null;
}

/** Host and session behind a tile key -- compared through `sessionKey`, not
 * split up: outside `app-state.ts` the key is opaque. (The one known
 * exception: `main.ts` matches the `${hostId}/` prefix when it closes the
 * tiles of a host.) */
function tileOwner(
  hosts: readonly Host[],
  key: string,
): { hostId: string; name: string; socket: SessionSocket } | null {
  for (const host of hosts) {
    const session = host.sessions.find((candidate) => sessionKeyOf(candidate) === key);
    if (session) return { hostId: host.id, name: session.name, socket: socketOf(session) };
  }
  return null;
}

/** What the workspace keeps besides AppState -- explicitly NOT an earlier
 * snapshot: its tiles would otherwise come back as waiting ones, also those
 * the user closed long ago. */
export interface WorkspaceExtras {
  /** The collapsed sidebar (`main.ts` keeps it). */
  sidebarCollapsed: boolean;
  /** The hosts the user wants connected. */
  connected: readonly string[];
  /** Saved tiles whose host is not listed yet in this run. */
  pendingTiles: readonly TileEntryDto[];
  /** Per restored tile (`Tile.id`), its saved slot: the anchors that waiting
   * tiles line up at (`insertionIndex`). */
  restoredSlots?: ReadonlyMap<number, number>;
  dirs: Readonly<Record<string, HostDirsDto>>;
}

/** The workspace as the app shows it now. From `state`: the tiles in display
 * order and the expanded hosts (in sidebar order). From `extras`: the rest;
 * each waiting tile is included at its position as long as its session is
 * in no tile. `slot` is then the position 0 to 8, and `layout` is derived. No
 * duplicates, no unknown hosts; everything as a copy. */
export function workspaceFromState(state: AppState, extras: WorkspaceExtras): WorkspaceDto {
  const known = new Set(state.hosts.map((host) => host.id));
  const rows: Array<{ anchor: number | null; host_id: string; name: string; socket: SessionSocket }> = [];
  for (const tile of state.tiles) {
    const owner = tileOwner(state.hosts, tile.sessionKey);
    if (owner) {
      rows.push({
        anchor: extras.restoredSlots?.get(tile.id) ?? null,
        host_id: owner.hostId,
        name: owner.name,
        socket: owner.socket,
      });
    }
  }
  const shown = new Set(state.tiles.map((tile) => tile.sessionKey));
  for (const tile of [...extras.pendingTiles].sort((a, b) => a.slot - b.slot)) {
    // At most nine slots: a waiting tile never pushes an open one out of the
    // file; at the total limit, `restoreTiles` could not add the waiting tile
    // anyway.
    if (rows.length >= TILE_SLOTS) break;
    const key = tileSessionKey(tile);
    if (!known.has(tile.host_id) || shown.has(key)) continue;
    shown.add(key);
    const at = insertionIndex(rows.map((row) => row.anchor), tile.slot);
    const { name, socket } = tileSession(tile);
    rows.splice(at, 0, { anchor: tile.slot, host_id: tile.host_id, name, socket });
  }
  // `slice` stays as a guard: `state.tiles` keeps the total limit itself.
  const tiles = rows.slice(0, TILE_SLOTS).map((row, slot) => tileEntry(slot, row.host_id, row.name, row.socket));
  return {
    layout: layoutFor(tiles.length),
    tiles_version: TILES_VERSION,
    sidebar_collapsed: extras.sidebarCollapsed,
    expanded: state.hosts.filter((host) => host.expanded).map((host) => host.id),
    connected: extras.connected.filter((hostId) => known.has(hostId)),
    tiles,
    dirs: copyDirs(extras.dirs),
  };
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const set = new Set(a);
  return set.size === new Set(b).size && b.every((item) => set.has(item));
}

function sameList(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function sameDirs(a: Record<string, HostDirsDto>, b: Record<string, HostDirsDto>): boolean {
  const hostIds = Object.keys(a);
  if (hostIds.length !== Object.keys(b).length) return false;
  return hostIds.every((hostId) => {
    const other = b[hostId];
    return other !== undefined && a[hostId].last === other.last && sameList(a[hostId].recent, other.recent);
  });
}

function tileKey(tile: TileEntryDto): string {
  return JSON.stringify([tile.slot, tile.host_id, tile.session, tile.foreign_session ?? null, tile.socket ?? null]);
}

/** Equal when every saved field is equal. The order in `expanded`,
 * `connected` and `tiles` carries no meaning (the startup connects in sidebar
 * order); the order in `dirs.recent` does (newest first). */
export function sameWorkspace(a: WorkspaceDto, b: WorkspaceDto): boolean {
  return (
    a.layout === b.layout &&
    a.tiles_version === b.tiles_version &&
    a.sidebar_collapsed === b.sidebar_collapsed &&
    sameSet(a.expanded, b.expanded) &&
    sameSet(a.connected, b.connected) &&
    sameSet(a.tiles.map(tileKey), b.tiles.map(tileKey)) &&
    sameDirs(a.dirs, b.dirs)
  );
}

export interface WorkspaceWriter {
  /** Plans a snapshot. It is written 500 ms after the last change, and only if
   * it differs from what settings.toml holds -- or is about to hold, while a
   * write is in progress. The same state again (say after a status poll)
   * does not push the write back. */
  schedule(ws: WorkspaceDto): void;
  /** Writes a planned snapshot at once (after one in progress). */
  flush(): Promise<void>;
  /** Drops a planned snapshot; after that the writer plans nothing. */
  dispose(): void;
}

/** `write` sends the snapshot and its targets through `ui_settings`.
 * `stored` is the state settings.toml holds -- the first
 * comparison runs against it, so a start without a change writes nothing.
 * Without it, the first plan already writes.
 *
 * At most one write runs at a time, and while it runs, its snapshot counts as
 * the state of the file: so a return to the old state during the write is not
 * lost either. A failed write does not count as saved; but the same state is
 * tried again only after a real change -- otherwise, with a file that stays
 * locked, every notification, the status poll included, would start a new
 * write (UX spec §7.1). */
export function createWorkspaceWriter(
  write: (ws: WorkspaceDto) => Promise<void>,
  delayMs = WORKSPACE_PERSIST_MS,
  stored: WorkspaceDto | null = null,
): WorkspaceWriter {
  /** What settings.toml holds as far as we know. */
  let saved = stored;
  /** The write in progress. */
  let writing: { ws: WorkspaceDto; done: Promise<void> } | null = null;
  /** The snapshot that failed last, until the state changes. */
  let failed: WorkspaceDto | null = null;
  let planned: WorkspaceDto | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const differs = (ws: WorkspaceDto, other: WorkspaceDto | null): boolean =>
    other === null || !sameWorkspace(ws, other);

  async function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    // Wait for the write in progress first, then compare with its result.
    while (writing) await writing.done;
    const ws = planned;
    planned = null;
    if (ws === null || !differs(ws, saved)) return;
    // A new attempt: an earlier failure says nothing about it.
    failed = null;
    const entry: { ws: WorkspaceDto; done: Promise<void> } = { ws, done: Promise.resolve() };
    writing = entry;
    // Through the executor: an error that `write` throws at once also ends as
    // a rejection -- otherwise `writing` would stay set, and no write would
    // come any more.
    entry.done = new Promise<void>((resolve, reject) => {
      write(ws).then(resolve, reject);
    })
      .then(
        () => {
          saved = ws;
          failed = null;
        },
        (error: unknown) => {
          // As with the [ui] fields, no banner. If a new state is planned
          // meanwhile, the failure says nothing about it: that state decides
          // for itself whether it writes. If `failed` stayed set although
          // that state leads back to the saved one and so does not write, it
          // would hold up the next real change to the same state.
          failed = planned === null ? ws : null;
          console.warn(`[workspace] ui_settings write failed: ${String(error)}`);
        },
      )
      .finally(() => {
        if (writing === entry) writing = null;
      });
    await entry.done;
  }

  return {
    schedule(ws) {
      if (disposed) return;
      if (failed !== null) {
        if (planned === null && sameWorkspace(ws, failed)) return;
        failed = null;
      }
      if (planned !== null ? sameWorkspace(ws, planned) : !differs(ws, writing?.ws ?? saved)) return;
      planned = ws;
      clearTimeout(timer);
      timer = setTimeout(() => void flush(), delayMs);
    },
    flush,
    dispose() {
      disposed = true;
      clearTimeout(timer);
      timer = undefined;
      planned = null;
    },
  };
}

/** Connects the hosts in their order, at most `limit` at once (UX spec
 * §7.2). The next one starts as soon as one is done; a failure does not hold
 * up the others. */
export async function connectInOrder(
  hostIds: readonly string[],
  connect: (hostId: string) => Promise<unknown>,
  limit = RESTORE_CONNECT_LIMIT,
): Promise<void> {
  let next = 0;
  async function lane(): Promise<void> {
    while (next < hostIds.length) {
      const hostId = hostIds[next];
      next += 1;
      try {
        await connect(hostId);
      } catch (error) {
        console.warn(`[workspace] restoring the connection to ${hostId} failed: ${String(error)}`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, hostIds.length) }, () => lane()));
}

type SavedHost = Pick<Host, "id" | "hostname" | "port" | "user">;

/** Copy only target fields, before the write joins the UI settings queue. */
export function workspaceTargets(hosts: readonly SavedHost[]): WorkspaceTargets {
  return Object.fromEntries(hosts.map(({ id, hostname, port, user }) => [id, { hostname, port, user }]));
}

/** list_hosts and ui_settings can see different revisions of settings.toml. */
export function targetsMatch(hosts: readonly SavedHost[], targets: WorkspaceTargets): boolean {
  return Object.keys(targets).length === hosts.length && hosts.every(({ id, hostname, port, user }) => {
    const target = targets[id];
    return target?.hostname === hostname && target.port === port && target.user === user;
  });
}

export interface WorkspaceSyncDeps {
  state: AppState;
  /** Sends a whole snapshot together with the current host targets. */
  write: (ws: WorkspaceDto) => Promise<void>;
  /** A different window has changed the host behind a settings ID. */
  onTargetConflict?: () => void;
  /** `main.ts` keeps the collapsed sidebar: read for each snapshot, set at
   * startup. `main.ts` reports every change with `changed()`. */
  sidebarCollapsed: () => boolean;
  setSidebarCollapsed: (collapsed: boolean) => void;
  delayMs?: number;
  /** The startup's deadline for the lists (`RESTORE_HOLD_MS`). */
  holdMs?: number;
}

export interface WorkspaceSync {
  /** Applies the read workspace, once per run, after the hosts are loaded.
   * With `restore`, the sidebar and the expanded hosts apply at once, the
   * tiles wait for their hosts, and the result names the hosts from
   * `connected` that the startup connects: key or ssh-agent, in sidebar
   * order. What the user connected, disconnected or removed before the answer
   * still holds. Without `restore`, the app starts empty and still saves --
   * the first comparison then runs against the snapshot at this point, so
   * that the startup itself overwrites nothing. From here on it writes;
   * without a usable state, never. */
  start(raw: unknown, restore: boolean): string[];
  /** After each change (AppState notification, sidebar): compares and plans
   * the write. */
  changed(): void;
  /** A connection succeeded, by hand or automatically. */
  hostConnected(hostId: string): void;
  /** The user disconnected the host. One of two ways a host leaves
   * `connected`; the other is `hostRemoved`. A host that fails on the
   * network stays in. */
  hostDisconnectedByUser(hostId: string): void;
  /** The host is removed: its entries in `connected`, in the waiting tiles
   * and in `dirs` are dropped. */
  hostRemoved(hostId: string): void;
  /** Drain writes for the old target before saving an address or user
   * change. Resume with a fresh snapshot after success or failure. */
  changeTarget<T>(hostId: string, save: () => Promise<T>): Promise<T>;
  /** Does the user want this host connected? The startup's queue asks this
   * right before it connects the host. */
  wantsConnected(hostId: string): boolean;
  /** This host's session list is there: adds its waiting tiles at their
   * positions, without focus; they stop waiting. A tile of the default socket
   * waits on until that socket's list is current. While the startup still
   * waits for a host it connects itself, the tiles come only when the last
   * such host is listed or its attempt ended, or after `RESTORE_HOLD_MS`:
   * then all in one go, and no tile of a host listed early changes its size
   * because a later one joins (spec 2026-10-19 §4.5, §4.6). */
  hostListed(hostId: string): void;
  /** Right before the user opens a session: the startup stops waiting, and
   * what is listed already comes before the user's choice. Otherwise that
   * choice would take the place of a saved tile at the limit, and the saved
   * tile would be dropped (`restoreTiles`). */
  beforeUserOpen(): void;
  /** The startup's attempt to connect this host is over, successful or not.
   * Without a list, the startup stops waiting for it. */
  hostSettled(hostId: string): void;
  /** The directories of this host for "New session" (UX spec §7.6) as a copy,
   * `null` without an entry. */
  dirs(hostId: string): HostDirsDto | null;
  /** Replaces the directories of this host and plans the write of the whole
   * snapshot. Without a writer -- before `start`, or for the whole run when no
   * state came -- it acts only in memory. */
  setDirs(hostId: string, entry: HostDirsDto): void;
  dispose(): void;
}

export function createWorkspaceSync(deps: WorkspaceSyncDeps): WorkspaceSync {
  const { state } = deps;
  /** `null` until `start` -- and for the whole run when no state came. */
  let writer: WorkspaceWriter | null = null;
  let disposed = false;
  /** Follows the events from the beginning, also before `start`. */
  let connected: string[] = [];
  /** Hosts the user disconnected or removed before `start`: the read state
   * does not bring them back. */
  const droppedBeforeStart = new Set<string>();
  const changedBeforeStart = new Set<string>();
  let targetChanges = 0;
  /** Saved tiles whose host is not listed yet in this run. */
  let pending: TileEntryDto[] = [];
  /** Per restored tile, its saved slot (`insertionIndex`). An `id` is never
   * reused, so entries of closed tiles do no harm. */
  const restoredSlots = new Map<number, number>();
  let dirs: Record<string, HostDirsDto> = {};
  /** Hosts that the startup connects itself and that still have saved tiles,
   * as long as neither their list came nor their attempt ended. */
  const awaited = new Set<string>();
  /** Hosts whose list came while the startup was still waiting. */
  const listedWhileHeld = new Set<string>();
  /** The deadline of the wait; set exactly while the startup waits. */
  let holdTimer: ReturnType<typeof setTimeout> | undefined;

  function snapshot(): WorkspaceDto {
    return workspaceFromState(state, {
      sidebarCollapsed: deps.sidebarCollapsed(),
      connected,
      pendingTiles: pending,
      restoredSlots,
      dirs,
    });
  }

  function write(snapshot: WorkspaceDto): Promise<void> {
    return deps.write(snapshot).catch((error: unknown) => {
      // Rust checks the targets on each retry of its read-modify-write.
      // Keep using this workspace in memory, but do not submit it again.
      if (error === "workspace_targets_changed" && !disposed) {
        writer?.dispose();
        deps.onTargetConflict?.();
      }
      throw error;
    });
  }

  function changed(): void {
    if (!writer) return;
    // A waiting entry lapses only when its session is in a tile -- say
    // because the user opened it. Other tiles do not take its place (spec
    // 2026-10-19 §4.6).
    pending = pending.filter((tile) => state.tileForSession(tileSessionKey(tile)) === null);
    if (targetChanges === 0) writer.schedule(snapshot());
  }

  /** Adds the waiting tiles of these hosts, in slot order. */
  function restoreHosts(hostIds: readonly string[]): void {
    // Standard-socket spec 2026-10-25 §7: a tile comes only when the list of
    // ITS socket is there; a tile of the default socket waits on otherwise,
    // for example while "Show tmux sessions" is off for the host, or after an
    // error of the default socket alone.
    const listed = (tile: TileEntryDto): boolean =>
      hostIds.includes(tile.host_id) &&
      state.sessionListForHost(tile.host_id, tileSession(tile).socket).status === "current";
    const mine = pending.filter(listed).sort((a, b) => a.slot - b.slot);
    if (mine.length === 0) return;
    // Only once: out of the waiting list before `restoreTiles` notifies.
    // What does not fit (session gone, limit reached) is dropped.
    pending = pending.filter((tile) => !listed(tile));
    // All in one go with one notification: each tile mounts with its final
    // geometry (spec 2026-10-19 §4.5). The position of each one follows the
    // tiles already added, so its anchor is set before the next one is asked.
    const slots = new Map(mine.map((tile) => [tileSessionKey(tile), tile.slot]));
    state.restoreTiles(
      mine.map((tile) => ({ hostId: tile.host_id, ...tileSession(tile) })),
      ({ hostId, name, socket }, id) => {
        const slot = slots.get(sessionKey(hostId, name, socket))!;
        const at = insertionIndex(state.tiles.map((open) => restoredSlots.get(open.id) ?? null), slot);
        restoredSlots.set(id, slot);
        return at;
      },
    );
    changed();
  }

  /** The wait ends: what is listed by now comes in one go. */
  function release(): void {
    clearTimeout(holdTimer);
    holdTimer = undefined;
    awaited.clear();
    const hostIds = [...listedWhileHeld];
    listedWhileHeld.clear();
    restoreHosts(hostIds);
  }

  /** The startup stops waiting for this host. */
  function settle(hostId: string): void {
    if (holdTimer === undefined || !awaited.delete(hostId)) return;
    if (awaited.size === 0) release();
  }

  function hostListed(hostId: string): void {
    if (!writer) return;
    if (holdTimer === undefined) {
      restoreHosts([hostId]);
      return;
    }
    listedWhileHeld.add(hostId);
    settle(hostId);
  }

  /** Removes a host from `connected`; before `start` it remembers that. */
  function dropConnected(hostId: string): void {
    if (!writer) droppedBeforeStart.add(hostId);
    connected = connected.filter((id) => id !== hostId);
  }

  function forgetTarget(hostId: string): void {
    if (!writer) changedBeforeStart.add(hostId);
    pending = pending.filter((tile) => tile.host_id !== hostId);
    listedWhileHeld.delete(hostId);
    settle(hostId);
    delete dirs[hostId];
  }

  return {
    start(raw, restore) {
      if (disposed || writer) return [];
      const stored = readWorkspace(raw, state.hosts.map((host) => host.id));
      if (!stored) {
        console.warn("[workspace] ui_settings returned no usable workspace, nothing is restored or saved");
        return [];
      }
      // What the user disconnected or removed before the answer stays out;
      // what the user connected is in `connected` already.
      const wanted = restore ? stored.connected.filter((hostId) => !droppedBeforeStart.has(hostId)) : [];
      if (restore) {
        if (stored.sidebar_collapsed !== deps.sidebarCollapsed()) deps.setSidebarCollapsed(stored.sidebar_collapsed);
        for (const hostId of stored.expanded) state.setHostExpanded(hostId, true);
        connected = [...wanted, ...connected.filter((hostId) => !wanted.includes(hostId))];
        pending = stored.tiles.filter((tile) => !changedBeforeStart.has(tile.host_id));
      }
      // Directories that this run set before the answer are newer than the
      // read ones.
      const previousDirs = copyDirs(stored.dirs);
      for (const hostId of changedBeforeStart) delete previousDirs[hostId];
      changedBeforeStart.clear();
      dirs = { ...previousDirs, ...dirs };
      writer = createWorkspaceWriter(write, deps.delayMs, restore ? stored : snapshot());
      const connecting = state.hosts
        .filter((host) => wanted.includes(host.id) && (host.authKind === "agent" || host.authKind === "key"))
        .map((host) => host.id);
      for (const hostId of connecting) {
        if (pending.some((tile) => tile.host_id === hostId)) awaited.add(hostId);
      }
      if (awaited.size > 0) holdTimer = setTimeout(release, deps.holdMs ?? RESTORE_HOLD_MS);
      // A host whose list came before the answer.
      for (const host of state.hosts) {
        if (host.state === "connected" && state.sessionListForHost(host.id).status === "current") hostListed(host.id);
      }
      changed();
      return connecting;
    },
    changed,
    hostConnected(hostId) {
      droppedBeforeStart.delete(hostId);
      if (connected.includes(hostId)) return;
      connected = [...connected, hostId];
      changed();
    },
    hostDisconnectedByUser(hostId) {
      dropConnected(hostId);
      // Its list belonged to the connection the user is closing now: its
      // tiles keep waiting, as before the list. Otherwise the end of the wait
      // would add locked tiles of a disconnected host.
      listedWhileHeld.delete(hostId);
      settle(hostId);
      changed();
    },
    hostRemoved(hostId) {
      dropConnected(hostId);
      forgetTarget(hostId);
      changed();
    },
    async changeTarget(hostId, save) {
      // update_host clears the old target's tiles and folders in the file.
      // Never let an earlier workspace write restore them after the edit.
      targetChanges++;
      try {
        await writer?.flush();
        const result = await save();
        forgetTarget(hostId);
        return result;
      } finally {
        targetChanges--;
        changed();
      }
    },
    wantsConnected(hostId) {
      return connected.includes(hostId);
    },
    hostListed,
    beforeUserOpen() {
      if (holdTimer !== undefined) release();
    },
    hostSettled: settle,
    dirs(hostId) {
      const entry = dirs[hostId];
      return entry ? { ...entry, recent: [...entry.recent] } : null;
    },
    setDirs(hostId, entry) {
      dirs = { ...dirs, [hostId]: { ...entry, recent: [...entry.recent] } };
      changed();
    },
    dispose() {
      disposed = true;
      clearTimeout(holdTimer);
      holdTimer = undefined;
      writer?.dispose();
      writer = null;
    },
  };
}
