import { planOpen, planReplace, type OpenPlan, type Tile } from "./tile-assignment";

/** The codes of a failed own list that block "New session" (`newSessionBlock`). */
export type NewSessionBlock = "shell_stdout" | "windows_host" | "unsupported_psmux";

export type HostState = "disconnected" | "connecting" | "connected" | "failed";

export interface SessionListError {
  message: string;
  code?: string;
  controlGeneration?: number;
}

export interface SessionListObservation {
  status: "never_loaded" | "current" | "stale";
  lastSuccessAt: number | null;
  error: Readonly<SessionListError> | null;
}

const UNLOADED_SESSION_LIST: Readonly<SessionListObservation> = Object.freeze({
  status: "never_loaded", lastSuccessAt: null, error: null,
});

export interface ControlObservation {
  generation: number;
  state: "ready" | "degraded" | "reconnecting" | "authentication_required";
  message: string | null;
}
const INITIAL_CONTROL: Readonly<ControlObservation> = Object.freeze({ generation: 0, state: "ready", message: null });

export interface StatusFreshness {
  /** The shown status values are history, not a current observation. */
  stale: boolean;
  /** Time of the last successful status observation (list or poll). */
  observedAt: number | null;
}
const UNOBSERVED_STATUS: Readonly<StatusFreshness> = Object.freeze({ stale: false, observedAt: null });

/** Status values that say something about the agent NOW. Only these are
 * kept when their source failed (UX spec §5.2). */
function isLiveStatus(status: string | null | undefined): boolean {
  return status === "waiting" || status === "busy" || status === "idle";
}

/** The socket of a session (standard-socket spec 2026-10-25 §5): the app's
 * own, or the user's default tmux socket. A missing `socket` means the own
 * one. */
export type SessionSocket = "app" | "default";

export interface Session {
  name: string;
  hostId: string;
  /** Set only for a session of the default socket. */
  socket?: SessionSocket;
  open: boolean;
  inputLocked: boolean;
  sessionId?: number | null;
  serverPid?: number | null;
  serverStartTime?: number | null;
  windowId?: number | null;
  paneId?: number | null;
  panePid?: number | null;
  status?: string | null;
  statusReason?: string | null;
  /** Why the list gave no binding (`SessionListItemDto.unverified`). */
  unverified?: string | null;
  /** Attached clients according to the inventory (standard-socket spec
   * 2026-10-25 §10, item 2). */
  attached?: number | null;
}

export interface Host {
  /** The ID stored in `settings.toml` (`new_host_id()`,
   * `commands/hosts.rs`). It NEVER changes while the entry lives: every tile
   * key (`sessionKey`) and every focus key of the sidebar (`focusKey`,
   * `sidebar.ts`) hangs on it. */
  id: string;
  /** The runtime ID taken over when a connection succeeds, or `null`.
   * `begin_connect` reserves it before the network connection is made; until
   * the connection succeeds, the connect attempt holds it on its own
   * (`connectReservations` in `main.ts`, or `first-run.ts` for the first
   * run), so that a cancel and old tiles never mean the same runtime ID.
   *
   * `null` means "nothing can run under this ID any more"; it is set on an
   * explicit disconnect (`setRuntimeId` below). On `failed` the old ID stays
   * ON PURPOSE, although the connection is dead: the tile is to stay open with
   * its lock strip, and only the next SUCCESSFUL connection swaps the ID. A
   * field that only said "alive or not" could not do that.
   *
   * Only the backend calls that mean a LIVE CONNECTION use this field, such as
   * `open_terminal`, `send_input`, `list_sessions`, `poll_status`,
   * `kill_session` and `disconnect_host`. The calls that mean the SAVED ENTRY
   * (`update_host`, `remove_host`) take `id`.
   *
   * Two separate fields instead of one: if `id` carried the runtime ID after a
   * successful connection, merely connecting would shift the identity of the
   * host row under the user, because `id` goes into every focus and tile
   * key. */
  runtimeId: string | null;
  label: string;
  hostname: string;
  user: string;
  port: number;
  keyPath: string | null;
  /** Sign-in kind (MVP spec §4.8). Without this field, a host saved with a
   * password would look like an ssh-agent host after a restart: `keyPath`
   * alone only says "no key saved", not "the user wanted a password instead of
   * the agent". `hostFromEntry` (`main.ts`) fills it on load from
   * `HostEntry.auth_kind`, which is never `null` or missing (see its comment
   * in `views/types.ts`). REQUIRED on purpose, not optional like
   * `tmuxSocket`/`historyLimit` below: the sign-in kind steers the runtime
   * connection. An optional field would force a `host.authKind ?? "agent"`
   * fallback in `sidebar.ts`, and so bring back exactly the silent fallback to
   * the agent that this field prevents. */
  authKind: "key" | "agent" | "password";
  state: HostState;
  error: string | null;
  /** Code of the error in `error`: `ConnectError.code` from the backend, or
   * `password_required` from the local check (`main.ts`). It decides whether
   * the host's notice asks for a secret (`sidebar.ts`). Without a code, the
   * error counts as one that a secret does not help. It is set only together
   * with `error` (`setHostState`). */
  errorCode?: string | null;
  sessions: Session[];
  expanded: boolean;
  /** Directory of the session last created successfully in this run; empty
   * means the home directory. The field itself is NOT saved; across a restart
   * the workspace carries the directory last used (`dirs[host].last`, UX spec
   * §7.6). `main.ts` starts the session dialog in the first of the two that
   * exists. */
  lastCwd: string;
  /** `hostFromEntry` (`main.ts`) loads both fields from `list_hosts`, so
   * `editHost` also keeps values that were saved by hand. They are no runtime
   * options: create, list, attach and kill use the own socket, new panes the
   * global history default; `HostEntry.tmux_socket` stays unread
   * (standard-socket spec 2026-10-25 §2). Optional for hosts built without a
   * saved entry. */
  tmuxSocket?: string;
  historyLimit?: number;
  /** The switch "Show tmux sessions" (standard-socket spec 2026-10-25 §10,
   * item 1): when it is off, the app does not read this host's default socket
   * at all. Missing means on. */
  showDefaultSocket?: boolean;
}

/** The saved fields of a host that "Edit host" can change (UX spec §7.7):
 * everything in settings.toml except the ID. */
export type HostSettings = Pick<
  Host,
  "label" | "hostname" | "user" | "port" | "keyPath" | "authKind" | "tmuxSocket" | "historyLimit" | "showDefaultSocket"
>;

/** Host-qualified, because two hosts may have tmux sessions of the same
 * name; a name alone would be ambiguous (spec 2026-07-25 §4.3).
 *
 * The socket is part of it too (standard-socket spec 2026-10-25 §5): a
 * session of the same name can exist on both. The own key stays
 * "hostId/name", that of the default socket is "hostId/default:name"; a tmux
 * name never contains ":" (tmux replaces it), so neither form can match the
 * other. The host prefix is the same for both, and the limit per host counts
 * them together. */
export function sessionKey(hostId: string, name: string, socket: SessionSocket = "app"): string {
  return socket === "default" ? `${hostId}/default:${name}` : `${hostId}/${name}`;
}

export function socketOf(session: { socket?: SessionSocket }): SessionSocket {
  return session.socket ?? "app";
}

/** A session of the default socket opens only with its full binding
 * (standard-socket spec 2026-10-25 §6.4); without it the backend would
 * refuse. The ONE rule for
 * every way into a tile: sidebar, quick open, waiting lane, Ctrl+Shift+A, the
 * open after connecting, and the workspace. */
export function isOpenable(session: Session): boolean {
  if (socketOf(session) === "app") return true;
  return [session.sessionId, session.serverPid, session.serverStartTime, session.windowId, session.paneId, session.panePid]
    .every((value) => value != null);
}

/** `sessionKey` of a session, with its socket. */
export function sessionKeyOf(session: Pick<Session, "hostId" | "name" | "socket">): string {
  return sessionKey(session.hostId, session.name, socketOf(session));
}

/** Does the name stand for another session by now: another session ID, or
 * another tmux server (compared only when both sides know its PID and start
 * time)? The name is never the identity (MVP spec §4.2 and its addendum of
 * 2026-09-13): a new session of the same name is a new session, and the old
 * one has ended. Unless both sides carry a numeric binding, there is no
 * telling. */
export function replacedSince(before: SessionIdentity | null, now: SessionIdentity): boolean {
  if (before?.sessionId == null || now.sessionId == null) return false;
  if (now.sessionId !== before.sessionId) return true;
  const servers = [before.serverPid, before.serverStartTime, now.serverPid, now.serverStartTime];
  return (
    servers.every((value) => value != null) &&
    (now.serverPid !== before.serverPid || now.serverStartTime !== before.serverStartTime)
  );
}

export type SessionIdentity = Pick<Session, "sessionId" | "serverPid" | "serverStartTime">;

/** What choosing a session did (spec 2026-10-19 §5.1, §5.2, §5.3). */
export type OpenResult =
  | { kind: "missing" }
  | { kind: "focused"; tileId: number }
  | { kind: "added"; tileId: number }
  | { kind: "replaced"; tileId: number; previousKey: string }
  | { kind: "limit"; scope: "host" | "total"; hostId: string };

export class AppState {
  hosts: Host[] = [];
  /** The tiles in display order (spec 2026-10-19 §4.1): the position is the
   * index, the number in the tile header is position + 1. Each carries a
   * session; there are no empty tiles. */
  tiles: Tile[] = [];
  /** `id` of the maximized tile. */
  maximizedTile: number | null = null;
  /** `id` of the focused tile. */
  focusedTile: number | null = null;
  /** Memory for step 2 of the target host chain of Ctrl+Shift+N (UX spec
   * §7.9): the tile focused last, and the session it showed then. When this
   * tile closes, the memory no longer counts. */
  #lastOccupiedFocus: { id: number; key: string } | null = null;
  /** The next tile `id`. Never reused: for the whole run of the app an `id`
   * means exactly one tile, also in callbacks of the grid. */
  #nextTileId = 1;

  // A counter that only goes up, instead of `Date.now()`: two focus changes in
  // the same millisecond would otherwise look the same.
  #clock = 0;
  #subscribers = new Set<() => void>();
  #sessionLists = new Map<string, Readonly<SessionListObservation>>();
  #controls = new Map<string, Readonly<ControlObservation>>();
  #statusFreshness = new Map<string, Readonly<StatusFreshness>>();
  /** Per host and socket (`#scope`): the sessions whose shown status is
   * kept, and so history, with the time of its last real observation. */
  #keptStatus = new Map<string, Map<string, number | null>>();
  /** Hosts whose control connection is going through self-repair. */
  #controlSelfRepairs = new Set<string>();
  /** Hosts that are being reconnected after their terminal connection was lost. */
  #hostReconnects = new Set<string>();
  /** Per host, the version of a server on the default socket that the app
   * does not attach to (standard-socket spec 2026-10-25 §6.2). */
  #unsupportedDefault = new Map<string, string>();

  /** The host row names it as the reason why the group stays empty. */
  unsupportedDefaultVersion(hostId: string): string | null {
    return this.#unsupportedDefault.get(hostId) ?? null;
  }

  setUnsupportedDefaultVersion(hostId: string, version: string | null): void {
    if (this.unsupportedDefaultVersion(hostId) === version) return;
    if (version === null) this.#unsupportedDefault.delete(hostId);
    else this.#unsupportedDefault.set(hostId, version);
    this.#notify();
  }

  controlForHost(hostId: string): Readonly<ControlObservation> {
    return this.#controls.get(hostId) ?? INITIAL_CONTROL;
  }

  /** Is this host in its reconnect series (UX spec §5.4)? The sidebar then
   * shows the quiet line "Reconnecting…" instead of the box, and the tiles the
   * quiet notice instead of the lock strip. `state/reconnect.ts` runs the
   * series; this only holds what the display needs to know. The series
   * outlasts the in-between states of its attempts ("connecting", "failed")
   * and ends at the latest when the host is connected. */
  isHostReconnecting(hostId: string): boolean {
    return this.#hostReconnects.has(hostId);
  }

  setHostReconnecting(hostId: string, active: boolean): void {
    if (active && !this.hosts.some((host) => host.id === hostId && host.state !== "connected")) return;
    if (active === this.#hostReconnects.has(hostId)) return;
    if (active) this.#hostReconnects.add(hostId);
    else this.#hostReconnects.delete(hostId);
    this.#notify();
  }

  /** Is this host in its self-repair series for the control connection (UX
   * spec §5.3)? The sidebar then shows the quiet line instead of the box.
   * `state/self-repair.ts` runs the series; this only holds what the display
   * needs to know. */
  isControlSelfRepairing(hostId: string): boolean {
    return this.#controlSelfRepairs.has(hostId);
  }

  setControlSelfRepairing(hostId: string, active: boolean): void {
    if (active && !this.hosts.some((host) => host.id === hostId)) return;
    if (active === this.#controlSelfRepairs.has(hostId)) return;
    if (active) this.#controlSelfRepairs.add(hostId);
    else this.#controlSelfRepairs.delete(hostId);
    this.#notify();
  }

  /** Key of the states that hold per (host, socket) (standard-socket spec
   * 2026-10-25 §6.3, §7): list state, freshness and kept status. The own
   * socket keeps the bare host ID. */
  #scope(hostId: string, socket: SessionSocket): string {
    return socket === "default" ? `${hostId}\u0000default` : hostId;
  }

  /** Both sockets of a host, for everything that hits the whole host. */
  #scopes(hostId: string): string[] {
    return [this.#scope(hostId, "app"), this.#scope(hostId, "default")];
  }

  #session(hostId: string, name: string, socket: SessionSocket): Session | undefined {
    return this.hosts
      .find((h) => h.id === hostId)
      ?.sessions.find((s) => s.name === name && socketOf(s) === socket);
  }

  statusFreshnessForHost(hostId: string, socket: SessionSocket = "app"): Readonly<StatusFreshness> {
    return this.#statusFreshness.get(this.#scope(hostId, socket)) ?? UNOBSERVED_STATUS;
  }

  /** The ONE rule for "this host's agent status is current" (MVP spec §4.4
   * step 1, §4.6): the host is connected and a status query succeeded after
   * the last failed query, control breakdown or new connection. Otherwise the
   * shown values are history. `isSessionStatusCurrent` builds on it.
   * Per socket (standard-socket spec 2026-10-25 §6.3): a failure of the
   * default socket never makes the own sessions stale. */
  isStatusCurrent(hostId: string, socket: SessionSocket = "app"): boolean {
    const host = this.hosts.find((h) => h.id === hostId);
    return host?.state === "connected" && !this.statusFreshnessForHost(hostId, socket).stale;
  }

  /** The same rule per session: the host is current AND its value was not
   * kept after a failed source (`keepStatusStale`). Sidebar, tile, window
   * title and Ctrl+Shift+A read the status through this rule. */
  isSessionStatusCurrent(hostId: string, name: string, socket: SessionSocket = "app"): boolean {
    return (
      this.isStatusCurrent(hostId, socket) && !this.#keptStatus.get(this.#scope(hostId, socket))?.has(name)
    );
  }

  /** Time of the last observation of the shown value ("As of"): for a kept
   * value its own, otherwise the host's. */
  sessionStatusObservedAt(hostId: string, name: string, socket: SessionSocket = "app"): number | null {
    const kept = this.#keptStatus.get(this.#scope(hostId, socket));
    if (kept?.has(name)) return kept.get(name) ?? null;
    return this.statusFreshnessForHost(hostId, socket).observedAt;
  }

  /** Keeps the status these sessions have and marks it stale; sidebar and
   * tile then show "As of HH:MM". For a query whose source for these
   * sessions failed (UX spec §5.2). Only waiting, busy and idle are kept; a
   * value already kept keeps its time. The next real observation
   * (`patchSessionStatus`, a list) lifts the mark. */
  keepStatusStale(hostId: string, sessionNames: string[], socket: SessionSocket = "app"): void {
    const observedAt = this.statusFreshnessForHost(hostId, socket).observedAt;
    if (this.#keepStatus(hostId, sessionNames, observedAt, socket)) this.#notify();
  }

  #keepStatus(hostId: string, names: string[], observedAt: number | null, socket: SessionSocket): boolean {
    const scope = this.#scope(hostId, socket);
    let kept = this.#keptStatus.get(scope);
    let changed = false;
    for (const name of names) {
      const session = this.#session(hostId, name, socket);
      if (!session || !isLiveStatus(session.status) || kept?.has(name)) continue;
      if (!kept) {
        kept = new Map();
        this.#keptStatus.set(scope, kept);
      }
      kept.set(name, observedAt);
      changed = true;
    }
    return changed;
  }

  /** A real observation of this session; true when it was kept. */
  #releaseKeptStatus(hostId: string, name: string, socket: SessionSocket): boolean {
    const scope = this.#scope(hostId, socket);
    const kept = this.#keptStatus.get(scope);
    if (!kept?.delete(name)) return false;
    if (kept.size === 0) this.#keptStatus.delete(scope);
    return true;
  }

  /** A status query failed. Only a later observation makes it current again. */
  markStatusStale(hostId: string, socket: SessionSocket = "app"): void {
    if (this.#setStatusStale(hostId, socket)) this.#notify();
  }

  #setStatusStale(hostId: string, socket: SessionSocket): boolean {
    const previous = this.statusFreshnessForHost(hostId, socket);
    if (previous.stale || !this.hosts.some((h) => h.id === hostId)) return false;
    this.#statusFreshness.set(this.#scope(hostId, socket), { stale: true, observedAt: previous.observedAt });
    return true;
  }

  /** Records a successful status observation; true when it ends staleness. */
  #markStatusObserved(hostId: string, observedAt: number, socket: SessionSocket): boolean {
    const wasStale = this.statusFreshnessForHost(hostId, socket).stale;
    this.#statusFreshness.set(this.#scope(hostId, socket), { stale: false, observedAt });
    return wasStale;
  }

  setControlState(hostId: string, observation: ControlObservation): void {
    if (!this.hosts.some((host) => host.id === hostId) ||
      observation.generation < this.controlForHost(hostId).generation) return;
    // UX spec §5.2: the list is stale only on degraded, reconnecting and
    // authentication_required. A ready with a new generation leaves it as it
    // is; `main.ts` reloads it on a new generation. The control connection
    // carries both sockets.
    if (observation.state !== "ready") {
      for (const socket of ["app", "default"] as const) {
        const list = this.sessionListForHost(hostId, socket);
        this.#sessionLists.set(this.#scope(hostId, socket), {
          ...list,
          status: list.lastSuccessAt === null ? "never_loaded" : "stale",
        });
        // A broken control connection delivers no status. On "ready", a
        // failed query marks the status stale itself.
        this.#setStatusStale(hostId, socket);
      }
    }
    this.#controls.set(hostId, { ...observation });
    this.#notify();
  }

  sessionListForHost(hostId: string, socket: SessionSocket = "app"): Readonly<SessionListObservation> {
    return this.#sessionLists.get(this.#scope(hostId, socket)) ?? UNLOADED_SESSION_LIST;
  }

  /** Why "New session" is blocked on this host, or `null`. Sidebar and
   * `main.ts` block it on the code of the own socket's failed list
   * (`commands/inventory.rs`):
   * - `shell_stdout`: the host's shell writes text to standard output. tmux
   *   would create a session, but the app could neither confirm nor show it.
   * - `windows_host`: a tmux path reached a Windows host, which the backend
   *   refuses (host platforms spec 2026-12-12 §4.3).
   * - `unsupported_psmux`: the host needs a supported psmux version.
   * A successful list takes the error, and with it the block, away again. */
  newSessionBlock(hostId: string): NewSessionBlock | null {
    const code = this.sessionListForHost(hostId, "app").error?.code;
    return code === "shell_stdout" || code === "windows_host" || code === "unsupported_psmux" ? code : null;
  }

  setSessionListError(hostId: string, error: SessionListError, socket: SessionSocket = "app"): void {
    if (!this.hosts.some((host) => host.id === hostId)) return;
    // Status polling pauses for an unsupported psmux until the next list.
    if (error.code === "unsupported_psmux") this.#setStatusStale(hostId, socket);
    const previous = this.sessionListForHost(hostId, socket);
    this.#sessionLists.set(this.#scope(hostId, socket), {
      status: previous.lastSuccessAt === null ? "never_loaded" : "stale",
      lastSuccessAt: previous.lastSuccessAt,
      error: { ...error },
    });
    this.#notify();
  }

  #invalidateSessionList(hostId: string): void {
    for (const socket of ["app", "default"] as const) {
      const previous = this.sessionListForHost(hostId, socket);
      this.#sessionLists.set(this.#scope(hostId, socket), {
        status: previous.lastSuccessAt === null ? "never_loaded" : "stale",
        lastSuccessAt: previous.lastSuccessAt,
        error: null,
      });
    }
  }

  subscribe(fn: () => void): () => void {
    this.#subscribers.add(fn);
    return () => this.#subscribers.delete(fn);
  }

  /** Tells the subscribers that something they show next to this state has
   * changed: a finished session was looked at, or the list of the finished
   * ones was emptied (`views/announcements.ts` keeps them). */
  refresh(): void {
    this.#notify();
  }

  /** Each subscriber on its own: one that throws stops neither the others
   * nor the caller of the change, whose state has already changed. The loop
   * runs over the Set itself, with the Set's rules: a subscriber that
   * unsubscribes during the notification is not called after that. */
  #notify(): void {
    for (const fn of this.#subscribers) {
      try {
        fn();
      } catch (error: unknown) {
        // Not swallowed: thrown again in a microtask of its own, so that it
        // shows in the console as an unhandled error. The plain global
        // `queueMicrotask` on purpose: in the WebView it is the window's, under
        // vitest it is Node's, and there an error thrown this way fails the
        // test run instead of just landing in a console.
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  }

  /** The tiles the user SEES now: with a maximized tile only that one,
   * otherwise all in display order. The grid only hides the others; their
   * terminals stay (spec 2026-10-19 §8.1). */
  visibleTileIds(): number[] {
    if (this.maximizedTile !== null) return [this.maximizedTile];
    return this.tiles.map((tile) => tile.id);
  }

  /** Position of a tile (0-based), `null` when there is no such tile. */
  tilePosition(id: number): number | null {
    const position = this.tiles.findIndex((tile) => tile.id === id);
    return position === -1 ? null : position;
  }

  tileById(id: number | null): Tile | null {
    return id === null ? null : (this.tiles.find((tile) => tile.id === id) ?? null);
  }

  /** The tile of this session; there is at most one (spec 2026-10-19 §4.1). */
  tileForSession(key: string): Tile | null {
    return this.tiles.find((tile) => tile.sessionKey === key) ?? null;
  }

  /** The host whose session this tile shows, `null` without a tile. */
  hostIdOfTile(id: number | null): string | null {
    const tile = this.tileById(id);
    return tile && this.#hostOfKey(tile.sessionKey);
  }

  /** Session of the focused tile, `null` without focus. */
  focusedSessionKey(): string | null {
    return this.tileById(this.focusedTile)?.sessionKey ?? null;
  }

  /** The host behind a tile key. The format comes from `sessionKey` in THIS
   * file; outside it the key stays opaque. The search runs over the hosts,
   * not their session lists: the limit per host counts tiles, also the tile
   * of a session that just dropped out of the list. */
  #hostOfKey(key: string): string | null {
    return this.hosts.find((host) => key.startsWith(`${host.id}/`))?.id ?? null;
  }

  upsertHost(h: Host): void {
    const i = this.hosts.findIndex((x) => x.id === h.id);
    // Replace in place instead of remove and append: the sidebar
    // (`views/sidebar.ts`) relies on a stable list order, otherwise the host
    // row would jump.
    //
    // Replaces THE WHOLE host object, `sessions` included, so it is NOT the
    // call for a new session list of a known host. That is
    // `setSessionRecords`, which keeps the existing `open`/`inputLocked`
    // flags. A new endpoint replaces the object, while other edits go
    // through `updateHostSettings` and state changes through `setHostState`.
    if (i === -1) this.hosts.push(h);
    else this.hosts[i] = h;
    this.#notify();
  }

  /** Takes over the saved fields of an edited host in place (UX spec §7.7):
   * the same object; connection, sessions, tiles and the expanded state stay.
   * Not `upsertHost`: that replaces the whole host, and in `main.ts` and
   * `state/session-lists.ts` the host object is also the identity of running
   * connection and list requests, which a mere rename would then throw away.
   * Assigned field by field, so that a wider object never overwrites the ID
   * or the state. */
  updateHostSettings(hostId: string, settings: HostSettings): void {
    const host = this.hosts.find((h) => h.id === hostId);
    if (!host) return;
    host.label = settings.label;
    host.hostname = settings.hostname;
    host.user = settings.user;
    host.port = settings.port;
    host.keyPath = settings.keyPath;
    host.authKind = settings.authKind;
    host.tmuxSocket = settings.tmuxSocket;
    host.historyLimit = settings.historyLimit;
    host.showDefaultSocket = settings.showDefaultSocket;
    this.#notify();
  }

  /** Expands or collapses a host in the sidebar. A display state, but saved
   * (UX spec §7.1): so it goes through AppState with a notification, and the
   * workspace learns of it. */
  setHostExpanded(hostId: string, expanded: boolean): void {
    const host = this.hosts.find((h) => h.id === hostId);
    if (!host || host.expanded === expanded) return;
    host.expanded = expanded;
    this.#notify();
  }

  removeHost(hostId: string): void {
    for (const scope of this.#scopes(hostId)) {
      this.#sessionLists.delete(scope);
      this.#statusFreshness.delete(scope);
      this.#keptStatus.delete(scope);
    }
    this.#controls.delete(hostId);
    this.#controlSelfRepairs.delete(hostId);
    this.#hostReconnects.delete(hostId);
    this.#unsupportedDefault.delete(hostId);
    this.hosts = this.hosts.filter((h) => h.id !== hostId);
    // Removes every tile of the host, also when the caller did not close them
    // first (`onRemoveHost` in `main.ts` disconnects first, which closes them
    // already). Over a copy, because `splice` shortens the list. `#forgetTile`
    // clears focus and maximize as on close.
    for (const tile of [...this.tiles]) {
      if (!tile.sessionKey.startsWith(`${hostId}/`)) continue;
      const position = this.tiles.indexOf(tile);
      this.tiles.splice(position, 1);
      this.#forgetTile(tile.id, position);
    }
    this.#notify();
  }

  /** A session whose tile is cleared is neither open nor locked: the channel
   * BOTH flags refer to no longer exists afterwards (the grid disposes the
   * tile's terminal once the tile no longer carries the key). If `inputLocked`
   * stayed, every new session list would carry it on, also across "Reload
   * sessions". The sidebar (`sessionIndicator`) checks `inputLocked` BEFORE
   * `open`, so it would show the closed session as locked for good.
   *
   * Looked up through `sessionKeyOf()`, not by splitting the string: outside
   * this file the key is an opaque value, and its format is a detail of
   * `sessionKey`. */
  #releaseSession(key: string): void {
    for (const h of this.hosts) {
      const session = h.sessions.find((s) => sessionKeyOf(s) === key);
      if (session) {
        session.open = false;
        session.inputLocked = false;
        return;
      }
    }
  }

  setHostState(hostId: string, state: HostState, error?: string | null, errorCode?: string | null): void {
    const host = this.hosts.find((h) => h.id === hostId);
    if (!host) return;
    if (host.state !== state && state !== "connected") this.#invalidateSessionList(hostId);
    // Self-repair holds only while the terminal connection lives.
    if (state !== "connected") this.#controlSelfRepairs.delete(hostId);
    // Reconnecting, the other way round, only while it is missing.
    if (state === "connected") this.#hostReconnects.delete(hostId);
    host.state = state;
    // A call without `error` (undefined) resets it to null and does NOT leave
    // it standing: otherwise an old error message would survive a change of
    // state away from "failed", and the UI would show an error that no longer
    // holds. An explicit `null` behaves the same; both mean "no error".
    host.error = error ?? null;
    // The code by the same rule: a sign-in code must not survive a later
    // network error, or the host's notice would ask for a secret there.
    host.errorCode = errorCode ?? null;
    this.#notify();
  }

  /** Takes the SETTINGS ID (like every mutator of this class) and puts the
   * runtime ID next to it; see `Host.runtimeId`.
   *
   * A mutator of its own instead of `upsertHost`: that replaces the WHOLE host
   * object, `sessions` included (see there), and reconnecting a host that
   * already has a session list would lose it.
   *
   * `null` means "no live connection any more" and is set only on an explicit
   * disconnect. On `failed` the old ID STAYS on purpose: the tile is to stay
   * open with its lock strip (see `Host.runtimeId`), and only the next
   * SUCCESSFUL connection swaps the ID. `grid.ts::reconcile` takes that as
   * "another connection" and mounts the tile anew. */
  setRuntimeId(hostId: string, runtimeId: string | null): void {
    const host = this.hosts.find((h) => h.id === hostId);
    if (!host) return;
    const isNewConnection = runtimeId !== null && runtimeId !== host.runtimeId;
    if (runtimeId !== host.runtimeId) this.#controls.delete(hostId);
    if (runtimeId !== host.runtimeId) this.#controlSelfRepairs.delete(hostId);
    if (runtimeId !== host.runtimeId) this.#invalidateSessionList(hostId);
    // Values of the previous connection are history until the new one lists.
    // The whole host is history now; marks per session would be redundant.
    if (runtimeId !== host.runtimeId) {
      for (const socket of ["app", "default"] as const) {
        this.#setStatusStale(hostId, socket);
        this.#keptStatus.delete(this.#scope(hostId, socket));
      }
    }
    host.runtimeId = runtimeId;
    // A FRESH connection lifts the input locks of this host. `inputLocked`
    // belongs to the CHANNEL, and every channel of the old connection died
    // with its transport; `grid.ts::reconcile` then mounts new, working
    // terminals. Without this line, the lock and "Reconnect" would stay over a
    // terminal that takes input again: the mirror image of the fault that
    // `#releaseSession` above describes.
    //
    // Only for a DIFFERENT ID: a `setRuntimeId` with the same value is no new
    // connection and must not wipe out a lock that was just set.
    if (isNewConnection) {
      for (const session of host.sessions) session.inputLocked = false;
    }
    this.#notify();
  }

  /** Status overlay only. Does not add, remove or rename sessions.
   *
   * Identity is server plus session id. tmux reuses session ids only in a
   * new server, so a row of another server never updates a bound session,
   * and an ended identity is never revived. Only a numeric result (every row
   * carries a session id) may end a session; the name-only fallback of an
   * unmeasured tmux version cannot. Names never bind a numeric status.
   *
   * `keepUnknown` (UX spec §5.2): a source of this query failed. A row
   * `unknown` then overwrites no live value; the old value stays and counts as
   * stale (`keepStatusStale`). Every other row is a real observation and lifts
   * such a mark, even when the value stays the same.
   *
   * `socket` (standard-socket spec 2026-10-25 §6.3): the query of one socket
   * touches only that socket's sessions, and only its freshness. */
  patchSessionStatus(
    hostId: string,
    updates: Array<{
      name: string;
      sessionId: number | null;
      serverPid: number | null;
      serverStartTime: number | null;
      status: string | null;
      statusReason: string | null;
    }>,
    observedAt?: number,
    options: { keepUnknown?: boolean; socket?: SessionSocket } = {},
  ): void {
    const host = this.hosts.find((h) => h.id === hostId);
    if (!host) return;
    const socket = options.socket ?? "app";
    const numeric = updates.every((row) => row.sessionId != null);
    const servers = new Set(
      updates
        .filter((row) => row.serverPid != null && row.serverStartTime != null)
        .map((row) => `${row.serverPid}:${row.serverStartTime}`),
    );
    // One inventory has one server. Without a bound row it stays unknown.
    const resultServer = servers.size === 1 ? [...servers][0] : null;
    // "As of" for a kept value is the observation BEFORE this query.
    const previousObservedAt = this.statusFreshnessForHost(hostId, socket).observedAt;
    // A successful query is an observation even when no value changed.
    let changed = observedAt !== undefined && this.#markStatusObserved(hostId, observedAt, socket);
    const kept: string[] = [];
    const apply = (session: Session, status: string | null, reason: string | null): void => {
      if (this.#releaseKeptStatus(hostId, session.name, socket)) changed = true;
      if (session.status === status && session.statusReason === reason) return;
      session.status = status;
      session.statusReason = reason;
      changed = true;
    };
    const observe = (session: Session, update: { status: string | null; statusReason: string | null }): void => {
      if (options.keepUnknown && update.status === "unknown" && isLiveStatus(session.status)) kept.push(session.name);
      else apply(session, update.status, update.statusReason);
    };
    for (const session of host.sessions) {
      if (socketOf(session) !== socket) continue;
      if (session.sessionId == null) {
        const update = updates.find((row) => row.sessionId == null && row.name === session.name);
        if (update) observe(session, update);
        continue;
      }
      if (session.status === "ended" || !numeric) continue;
      const bound = session.serverPid != null && session.serverStartTime != null;
      if (bound && resultServer !== null && resultServer !== `${session.serverPid}:${session.serverStartTime}`) {
        apply(session, "ended", "tmux server was replaced");
        continue;
      }
      const update = updates.find((row) => row.sessionId === session.sessionId);
      if (!update) {
        apply(session, "ended", "bound session is absent from a complete inventory");
      } else if (!bound || resultServer !== null) {
        // A bound session whose server this result cannot name stays as is:
        // the same id could belong to a replacement server.
        observe(session, update);
      }
    }
    if (this.#keepStatus(hostId, kept, previousObservedAt, socket)) changed = true;
    if (changed) this.#notify();
  }

  /** The switch "Show tmux sessions" is off (standard-socket spec 2026-10-25
   * §10, item 1): the sessions of this socket go, with their tiles, and its
   * list state counts as never loaded again. Saved tiles then keep waiting
   * instead of being dropped as listed and missing. */
  clearSocket(hostId: string, socket: SessionSocket): void {
    const host = this.hosts.find((h) => h.id === hostId);
    if (!host) return;
    const gone = host.sessions.filter((s) => socketOf(s) === socket);
    for (const session of gone) {
      const tile = this.tileForSession(sessionKeyOf(session));
      if (tile) this.closeTile(tile.id);
    }
    const scope = this.#scope(hostId, socket);
    const hadList = this.#sessionLists.delete(scope);
    this.#statusFreshness.delete(scope);
    this.#keptStatus.delete(scope);
    if (gone.length > 0) host.sessions = host.sessions.filter((s) => socketOf(s) !== socket);
    if (gone.length > 0 || hadList) this.#notify();
  }

  setSessions(hostId: string, names: string[]): void {
    this.setSessionRecords(hostId, names.map((name) => ({ name })));
  }

  /** Accepted inventory with optional numeric identity and status per name.
   * The fields are applied BEFORE the one notification, so every subscriber
   * (attention, tiles, terminal mount) sees the complete record. A field a
   * record leaves undefined keeps its previous value; `null` clears it.
   *
   * Per socket (standard-socket spec 2026-10-25 §7): the list of one socket
   * replaces only that socket's sessions and closes only its vanished tiles.
   * The own sessions come before those of the default socket. */
  setSessionRecords(
    hostId: string,
    records: Array<
      Pick<
        Session,
        | "name"
        | "sessionId"
        | "serverPid"
        | "serverStartTime"
        | "windowId"
        | "paneId"
        | "panePid"
        | "status"
        | "statusReason"
        | "unverified"
        | "attached"
      >
    >,
    observedAt?: number,
    socket: SessionSocket = "app",
  ): void {
    const host = this.hosts.find((h) => h.id === hostId);
    if (!host) return;
    const scope = this.#scope(hostId, socket);
    const names = records.map((record) => record.name);
    // A list that carries status is a status observation; the one
    // notification below also renders the ended staleness. It observes every
    // kept session anew as well.
    if (observedAt !== undefined) {
      this.#markStatusObserved(hostId, observedAt, socket);
      this.#keptStatus.delete(scope);
    }
    for (const name of this.#keptStatus.get(scope)?.keys() ?? []) {
      if (!names.includes(name)) this.#releaseKeptStatus(hostId, name, socket);
    }
    // This is an accepted inventory response, including a confirmed empty list.
    // It says nothing about input locks or the health of either SSH transport.
    this.#sessionLists.set(scope, { status: "current", lastSuccessAt: Date.now(), error: null });
    // A tile whose session has vanished from the host becomes a dead end:
    // `grid.ts::resolveSession` returns `null`, the tile header shows an EMPTY
    // title over a dead terminal, and `requestClose` and `requestReconnect`
    // both stop at `!resolved`, so neither the cross in the header nor the
    // two buttons of the lock strip do anything.
    //
    // Cleared through `closeTile` and not by hand: `#releaseSession`, ending
    // a maximize of THIS tile and clearing the focus hang on it. A second way
    // of clearing beside it would bring exactly the split between `open` and
    // `inputLocked` that the comment of `#releaseSession` warns about.
    //
    // BEFORE `host.sessions` is rebuilt, so that `#releaseSession` in
    // `closeTile` still finds the session; after that it would be out of the
    // list and the call would do nothing.
    //
    // `closeTile` notifies on its own; the extra notifications are accepted.
    // They cost a render that is due anyway, and avoiding them would mean
    // copying the body of `closeTile` here.
    const mine = host.sessions.filter((s) => socketOf(s) === socket);
    const vanished = mine.filter((s) => !names.includes(s.name));
    for (const gone of vanished) {
      const tile = this.tileForSession(sessionKeyOf(gone));
      if (tile) this.closeTile(tile.id);
    }
    // Matched against what the backend just reported: existing sessions keep
    // their flags (open, locked), so that a new list does not keep closing
    // tiles or lifting locks. New names come in fresh (both false), vanished
    // ones drop out.
    const known = new Map(mine.map((s) => [s.name, s]));
    const listed: Session[] = names.map(
      (name) =>
        known.get(name) ?? {
          name,
          hostId,
          ...(socket === "default" ? { socket } : {}),
          open: false,
          inputLocked: false,
          sessionId: null,
          serverPid: null,
          serverStartTime: null,
          windowId: null,
          paneId: null,
          panePid: null,
          status: null,
          statusReason: null,
        },
    );
    const others = host.sessions.filter((s) => socketOf(s) !== socket);
    host.sessions = socket === "app" ? [...listed, ...others] : [...others, ...listed];
    const byName = new Map(records.map((record) => [record.name, record]));
    for (const session of listed) {
      const record = byName.get(session.name);
      if (!record) continue;
      // Only fields the record carries; `name` is equal by construction.
      for (const [key, value] of Object.entries(record)) {
        if (value !== undefined) Object.assign(session, { [key]: value });
      }
    }
    this.#notify();
  }

  /** Spec 2026-10-19 §5.1: a click in the waiting lane or the list, Enter in
   * quick open, Ctrl+Shift+A and "New session". If the session is already in
   * a tile, that tile gets the focus, and a maximize of ANOTHER tile ends.
   * Otherwise a new tile goes to the end, with focus. At a limit (§5.3)
   * nothing changes; the result says which limit was reached. */
  openSession(hostId: string, name: string, socket: SessionSocket = "app"): OpenResult {
    // Both quick open and the reply to create_session may predate the list.
    if (!this.#session(hostId, name, socket)) return { kind: "missing" };
    const plan = planOpen(this.tiles, sessionKey(hostId, name, socket), hostId, (other) => this.#hostOfKey(other));
    return this.#applyPlan(plan, hostId, name, socket);
  }

  /** Ctrl+click in the waiting lane or the list, Ctrl+Enter in quick open
   * (spec 2026-10-19 §5.2): the session goes into the focused tile, in its
   * place; the old session runs on in tmux. Without a focused tile, or when
   * the session is already open, this does the same as `openSession`. */
  replaceFocusedTile(hostId: string, name: string, socket: SessionSocket = "app"): OpenResult {
    if (!this.#session(hostId, name, socket)) return { kind: "missing" };
    const key = sessionKey(hostId, name, socket);
    const plan = planReplace(this.tiles, key, hostId, (other) => this.#hostOfKey(other), this.focusedTile);
    if (plan.kind !== "replace") return this.#applyPlan(plan, hostId, name, socket);
    const tile = this.tileById(plan.tileId)!;
    const previousKey = tile.sessionKey;
    tile.sessionKey = key;
    // The old session's channel is closed (`grid.ts::reconcile` mounts a
    // fresh one in the same tile); the session itself runs on.
    this.#releaseSession(previousKey);
    this.#markOpened(hostId, name, socket);
    this.#endOtherMaximize(tile.id);
    this.#focus(tile.id);
    this.#notify();
    return { kind: "replaced", tileId: tile.id, previousKey };
  }

  /** Spec 2026-10-19 §5.1 items 2-3: the limit at which `openSession` would
   * stop for this session, otherwise `null`. The same rule (`planOpen`),
   * without changing anything. `main.ts` asks this before a click connects a
   * disconnected host. */
  openLimit(hostId: string, name: string, socket: SessionSocket = "app"): Extract<OpenResult, { kind: "limit" }> | null {
    const plan = planOpen(this.tiles, sessionKey(hostId, name, socket), hostId, (other) => this.#hostOfKey(other));
    return plan.kind === "limit" ? { kind: "limit", scope: plan.scope, hostId } : null;
  }

  /** The same for "New session" (spec 2026-10-19 §5.1 item 3): a new session
   * is in no tile, so only the two limits of `planOpen` count. `main.ts` asks
   * this before the dialog opens; otherwise tmux would create the session,
   * and the notice would come only after that. */
  newSessionLimit(hostId: string): Extract<OpenResult, { kind: "limit" }> | null {
    const plan = planOpen(this.tiles, null, hostId, (other) => this.#hostOfKey(other));
    return plan.kind === "limit" ? { kind: "limit", scope: plan.scope, hostId } : null;
  }

  /** Carries out a plan from `planOpen` (spec 2026-10-19 §5.1, §5.3). */
  #applyPlan(plan: OpenPlan, hostId: string, name: string, socket: SessionSocket): OpenResult {
    if (plan.kind === "limit") return { kind: "limit", scope: plan.scope, hostId };
    if (plan.kind === "focus") {
      this.#endOtherMaximize(plan.tileId);
      this.#focus(plan.tileId);
      this.#notify();
      return { kind: "focused", tileId: plan.tileId };
    }
    const tile: Tile = { id: this.#nextTileId++, sessionKey: sessionKey(hostId, name, socket), lastFocusedAt: 0 };
    this.tiles.push(tile);
    this.maximizedTile = null;
    this.#markOpened(hostId, name, socket);
    this.#focus(tile.id);
    this.#notify();
    return { kind: "added", tileId: tile.id };
  }

  /** Adds saved tiles in order, for the restored workspace (spec 2026-10-19
   * §4.6), and notifies once afterwards: so the grid mounts each one with its
   * final geometry right away and reports that size with `open_terminal`
   * (§4.5), instead of measuring the earlier ones again with each further one.
   * At startup the tiles of all hosts that the startup waits for come in one
   * go this way (`WorkspaceSync.hostListed`). Without focus: while the hosts
   * connect one after another, the user may already be typing in another
   * tile. Per session only when it is in its host's list and can be opened
   * (`isOpenable`), is in no tile, and no limit is reached (`planOpen`,
   * counting the tiles already added). `place` gives the position of the new
   * tile `id`; it is asked right before inserting, so with the tiles already
   * added in `tiles`. A position past the end counts as the end. Without a new
   * tile, no notification. */
  restoreTiles<E extends { hostId: string; name: string; socket?: SessionSocket }>(
    entries: ReadonlyArray<E>,
    place: (entry: E, id: number) => number,
  ): void {
    let added = false;
    for (const entry of entries) {
      const { hostId, name } = entry;
      const socket = socketOf(entry);
      const session = this.#session(hostId, name, socket);
      if (!session || !isOpenable(session)) continue;
      const key = sessionKey(hostId, name, socket);
      const plan = planOpen(this.tiles, key, hostId, (other) => this.#hostOfKey(other));
      if (plan.kind !== "add") continue;
      const tile: Tile = { id: this.#nextTileId++, sessionKey: key, lastFocusedAt: 0 };
      const position = place(entry, tile.id);
      this.tiles.splice(Math.max(0, Math.min(position, this.tiles.length)), 0, tile);
      session.open = true;
      added = true;
    }
    if (added) this.#notify();
  }

  /** Closes a tile (spec 2026-10-19 §5.5): the session runs on in tmux, the
   * following tiles move up. */
  closeTile(id: number): void {
    const position = this.tilePosition(id);
    if (position === null) return;
    const [tile] = this.tiles.splice(position, 1);
    this.#releaseSession(tile.sessionKey);
    this.#forgetTile(id, position);
    this.#notify();
  }

  /** After a tile was removed: a maximize of this tile ends (otherwise the
   * grid would show an empty area with no way back), and the focus goes to
   * the tile now at its position, otherwise to the one before (spec
   * 2026-10-19 §5.5). */
  #forgetTile(id: number, position: number): void {
    if (this.maximizedTile === id) this.maximizedTile = null;
    if (this.#lastOccupiedFocus?.id === id) this.#lastOccupiedFocus = null;
    if (this.focusedTile !== id) return;
    this.focusedTile = null;
    const neighbor = this.tiles[position] ?? this.tiles[position - 1];
    if (neighbor) this.#focus(neighbor.id);
  }

  /** Only the focus: the path of `focusin` and of a click on the tile header. */
  focusTile(id: number): void {
    if (!this.tileById(id)) return;
    this.#focus(id);
    this.#notify();
  }

  /** Ctrl+Shift+1-9 (spec 2026-10-19 §5.7): the tile at `position`. A
   * maximize of another tile ends, or the chosen one would stay invisible.
   * Returns whether the tile exists. */
  focusTileAt(position: number): boolean {
    const tile = this.tiles[position];
    if (!tile) return false;
    this.#endOtherMaximize(tile.id);
    this.#focus(tile.id);
    this.#notify();
    return true;
  }

  /** Ctrl+Shift+Up/Down (spec 2026-10-19 §5.7): focus to the previous or next
   * tile, wrapping around; without focus, Down starts at the front and Up at
   * the back. */
  focusAdjacentTile(delta: 1 | -1): boolean {
    const count = this.tiles.length;
    if (count === 0) return false;
    const current = this.focusedTile === null ? null : this.tilePosition(this.focusedTile);
    const next = current === null ? (delta === 1 ? 0 : count - 1) : (current + delta + count) % count;
    return this.focusTileAt(next);
  }

  /** Spec 2026-10-19 §5.4: swaps the positions of two tiles. Ids, focus and
   * maximize stay; only the order changes. */
  swapTiles(a: number, b: number): void {
    const from = this.tilePosition(a);
    const to = this.tilePosition(b);
    if (from === null || to === null || from === to) return;
    [this.tiles[from], this.tiles[to]] = [this.tiles[to], this.tiles[from]];
    this.#notify();
  }

  /** Ctrl+Shift+Page Up/Down (spec 2026-10-19 §5.4): one position forward or
   * back, without wrapping. Returns the new position, `null` at the edge. */
  moveTile(id: number, delta: 1 | -1): number | null {
    const from = this.tilePosition(id);
    if (from === null) return null;
    const other = this.tiles[from + delta];
    if (!other) return null;
    this.swapTiles(id, other.id);
    return from + delta;
  }

  /** Focus with a fresh timestamp; the tile becomes the memory for
   * Ctrl+Shift+N (`#lastOccupiedFocus`). */
  #focus(id: number): void {
    const tile = this.tileById(id);
    if (!tile) return;
    this.focusedTile = id;
    tile.lastFocusedAt = ++this.#clock;
    this.#lastOccupiedFocus = { id, key: tile.sessionKey };
  }

  #endOtherMaximize(id: number): void {
    if (this.maximizedTile !== null && this.maximizedTile !== id) this.maximizedTile = null;
  }

  /** A session that comes into a tile gets a fresh channel: it is open, and
   * a lock from an earlier channel no longer holds. Choosing a session that is
   * already shown replaces no channel; there the lock strip with "Reconnect"
   * stays. */
  #markOpened(hostId: string, name: string, socket: SessionSocket): void {
    const session = this.#session(hostId, name, socket);
    if (!session) return;
    session.open = true;
    session.inputLocked = false;
  }

  /** The tile focused last (UX spec §7.9, step 2), as long as it still
   * shows the same session; otherwise `null`. */
  lastFocusedOccupiedTile(): number | null {
    const memory = this.#lastOccupiedFocus;
    if (memory === null || this.tileById(memory.id)?.sessionKey !== memory.key) return null;
    return memory.id;
  }

  toggleMaximize(id: number): void {
    if (!this.tileById(id)) return;
    // Calling it again with the same tile ends the maximize; the order of the
    // tiles stays as it is.
    this.maximizedTile = this.maximizedTile === id ? null : id;
    this.#notify();
  }

  /** Locks the input of ONE session. `main.ts` calls it when a channel dies
   * (`terminal://connection-lost`), when the host's terminal connection is
   * lost, and when the grid reports a failed open of a tile that stays (a
   * quiet reattach series reports only when it gives up).
   *
   * Returns early instead of notifying every time: the callers can fire
   * several times for the same, already locked session (a lost transport
   * reports every channel on its own; opening the same dead session again
   * fails again). A mutator that notifies without a change costs a full
   * render for nothing.
   *
   * Apart from a fresh connection, which lifts all locks of its host
   * (`setRuntimeId`), lifting the lock of a tile that stays is in
   * `applyInputLocks`: it depends on whether the tile is getting
   * a fresh channel, and only the grid knows that (`grid.ts`: `reconcile`,
   * `requestReconnect`). */
  lockInput(hostId: string, name: string, socket: SessionSocket = "app"): void {
    const session = this.#session(hostId, name, socket);
    if (!session || session.inputLocked) return;
    session.inputLocked = true;
    this.#notify();
  }

  /** Matches the locks with reality in BOTH directions, in one pass and with
   * at most ONE notification.
   *
   * The callers sit in the grid, because only the grid has the answer:
   * `inputLocked` belongs to the CHANNEL, and `grid.ts` decides whether a
   * tile is getting a fresh channel, or on the contrary CANNOT get one.
   * `render` calls this as the very last statement of a render pass (the
   * reason for that place is given there); `requestReconnect` lifts the lock
   * of its tile right before it mounts a fresh channel in it (spec 2026-10-19
   * §5.8), so that the terminal measures without the lock strip.
   *
   * `lock` and `release` in one call instead of two mutators: otherwise two
   * calls in a row would notify twice, and the nested render pass of the
   * first would see a half-matched state.
   *
   * Notifies ONLY on an actual change. That is a stop condition, not thrift:
   * the call from `render` runs INSIDE a render pass, and each notification
   * starts a nested one. `grid.ts` also guards against that recursion.
   *
   * Keys instead of `hostId`/`name` pairs: two hosts, or the two sockets of
   * one host, may have tmux sessions of the same name, and `sessionKey`
   * tells them apart (spec 2026-07-25 §4.3). */
  applyInputLocks(lock: string[], release: string[]): void {
    let changed = false;
    for (const host of this.hosts) {
      for (const session of host.sessions) {
        const key = sessionKeyOf(session);
        const want = lock.includes(key) ? true : release.includes(key) ? false : session.inputLocked;
        if (want !== session.inputLocked) {
          session.inputLocked = want;
          changed = true;
        }
      }
    }
    if (changed) this.#notify();
  }
}
