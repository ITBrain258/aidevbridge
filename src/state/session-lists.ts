// The session list of each connected host and the poll of its status (UX spec
// §5.2). A list or a status goes into `AppState` only while the connection it
// was requested on is still the current one and nothing newer has been written.

import { invoke } from "@tauri-apps/api/core";
import type {
  SessionListDto,
  SessionListErrorDto,
  SessionListItemDto,
  SocketPollDto,
  SocketSessionsDto,
  StatusPollDto,
  StatusPollsDto,
} from "../views/types";
import { replacedSince, sessionKey, sessionKeyOf, socketOf, type AppState, type Host, type SessionListError, type SessionSocket } from "./app-state";

/** The poll rhythm per host (UX spec §5.2): the next poll starts this long
 * after the start of the previous one ... */
const SESSION_STATUS_POLL_MS = 2000;
/** ... but at least this long after its end. */
const SESSION_STATUS_POLL_GAP_MS = 500;

/** A `list_sessions` whose own socket failed (standard-socket spec 2026-10-25
 * §7): the backend's error and the default socket's list from the same
 * answer, which the error path of `refreshSessions` still writes (§6.2). */
class SessionListFailure {
  readonly dto: SessionListErrorDto;
  readonly defaultPart: SocketSessionsDto | null;

  constructor(dto: SessionListErrorDto, defaultPart: SocketSessionsDto | null) {
    this.dto = dto;
    this.defaultPart = defaultPart;
  }
}

/** List errors describe inventory freshness, never terminal transport health. */
type SessionRefresh = { ok: true } | { ok: false; error: string };

export function sessionListError(error: unknown): SessionListError {
  const raw = error instanceof SessionListFailure ? error.dto : error;
  const dto = raw as Partial<SessionListErrorDto> | null;
  return {
    message: typeof dto?.message === "string" ? dto.message : String(raw),
    ...(typeof dto?.code === "string" ? { code: dto.code } : {}),
    ...(typeof dto?.control_generation === "number" && Number.isSafeInteger(dto.control_generation)
      ? { controlGeneration: dto.control_generation } : {}),
  };
}

/** One live connection of a host. */
export interface SessionConnection {
  host: Host;
  runtimeId: string;
  generation: number;
}

/** The situation in which a read of the session list began. */
export interface ListRead {
  /** The connection is no longer the same, or the control generation has
   * changed: the answer no longer belongs to the current state. */
  superseded(): boolean;
  /** Like `superseded()`, and also after a list that has succeeded since,
   * or for an error of another control generation. Such a failure says
   * nothing about the current list any more. */
  failureSuperseded(failure: SessionListError): boolean;
}

export interface SessionListsDeps {
  state: AppState;
  /** Changes with every attempt to connect the host. */
  connectGeneration: (hostId: string) => number;
  /** An accepted list has just been written. */
  onListed: (hostId: string) => void;
}

export interface SessionLists {
  /** The host's live connection; `null` without one. */
  sessionConnection(hostId: string): SessionConnection | null;
  isCurrentConnection(connection: SessionConnection): boolean;
  /** Loads the list again, because the user or the connection asks for it. */
  refreshSessions(hostId: string): Promise<SessionRefresh>;
  /** The control generation the current list was loaded under. */
  listedGeneration(host: Host): number;
  /** Runs a create or a kill, with the list read after it. That read takes
   * the four functions below, in this order. */
  mutateSessions(connection: SessionConnection, operation: () => Promise<void>): Promise<void>;
  beginListRead(hostId: string, connection: SessionConnection): ListRead;
  listSessions(hostId: string, runtimeId: string): Promise<SessionListDto>;
  recordSessionListSuccess(host: Host): void;
  writeSessionRecords(hostId: string, listed: SessionListDto): void;
  /** Starts the host's poll, which goes on while it is connected. */
  scheduleStatusPoll(hostId: string): void;
  stopStatusPoll(hostId: string): void;
  /** The host was removed. */
  forget(hostId: string): void;
  /** Stops all polls (the run of `main()` ends). */
  dispose(): void;
}

export function createSessionLists(deps: SessionListsDeps): SessionLists {
  const { state, connectGeneration, onListed } = deps;
  let disposed = false;

  /** A refresh must overwrite neither a newer list nor a create or kill
   * sequence in flight. The revision goes up when a mutation starts and on
   * every write of the session list. */
  const sessionListVersionByHostId = new Map<string, number>();
  // A successful snapshot is also a sign of life. A probe error from a probe
  // started before it must not replace this newer sign of life.
  const successfulSessionLists = new WeakMap<Host, number>();

  function recordSessionListSuccess(host: Host): void {
    successfulSessionLists.set(host, (successfulSessionLists.get(host) ?? 0) + 1);
  }

  function sessionConnection(hostId: string): SessionConnection | null {
    const host = state.hosts.find((candidate) => candidate.id === hostId);
    if (!host || host.state !== "connected" || !host.runtimeId) return null;
    return { host, runtimeId: host.runtimeId, generation: connectGeneration(hostId) };
  }

  // Each answer belongs to the connection it was requested on. Errors for a
  // host row that was removed or connected again are stale as well.
  function isCurrentConnection(connection: SessionConnection): boolean {
    const { host, runtimeId, generation } = connection;
    return (
      state.hosts.includes(host) &&
      host.state === "connected" &&
      host.runtimeId === runtimeId &&
      connectGeneration(host.id) === generation
    );
  }

  /** Call right before `list_sessions` or `poll_status`: both checks
   * compare with the state of that moment. */
  function beginListRead(hostId: string, connection: SessionConnection): ListRead {
    const controlGeneration = state.controlForHost(hostId).generation;
    const lastSuccess = successfulSessionLists.get(connection.host) ?? 0;
    const superseded = (): boolean =>
      !isCurrentConnection(connection) || state.controlForHost(hostId).generation !== controlGeneration;
    return {
      superseded,
      failureSuperseded: (failure) =>
        superseded() ||
        (successfulSessionLists.get(connection.host) ?? 0) !== lastSuccess ||
        (failure.controlGeneration !== undefined && failure.controlGeneration !== controlGeneration),
    };
  }

  const sessionMutations = new Map<string, { connection: SessionConnection; tail: Promise<void> }>();
  const overlayStatusInFlight = new Map<string, SessionConnection>();

  /** Create and kill, each with the list read after it, form one sequence
   * per connection. So the list of an earlier mutation cannot remove a tile
   * created later. A new connection does not wait for the old sequence. */
  function mutateSessions(connection: SessionConnection, operation: () => Promise<void>): Promise<void> {
    const hostId = connection.host.id;
    const controlGeneration = state.controlForHost(hostId).generation;
    sessionListVersionByHostId.set(hostId, (sessionListVersionByHostId.get(hostId) ?? 0) + 1);
    const previous = sessionMutations.get(hostId);
    const ready = previous && isCurrentConnection(previous.connection) ? previous.tail : Promise.resolve();
    const tail = ready.then(async () => {
      if (isCurrentConnection(connection)) await operation();
    }).finally(() => {
      if (sessionMutations.get(hostId)?.tail !== tail) return;
      sessionMutations.delete(hostId);
      // A repaired control's ready refresh may have completed while this older
      // mutation still owned the inventory. Reconcile once after releasing it.
      const control = state.controlForHost(hostId);
      if (isCurrentConnection(connection) && control.generation !== controlGeneration &&
        control.state === "ready" && state.sessionListForHost(hostId).status !== "current") {
        void refreshSessions(hostId);
      }
    });
    sessionMutations.set(hostId, { connection, tail });
    return tail;
  }

  /** The control generation under which the session list of the current
   * connection was last written. A new connection starts at 0, like the
   * backend. The list is loaded again only for another generation (UX spec
   * §5.2). */
  const listedGenerations = new Map<string, { runtimeId: string | null; generation: number }>();

  function listedGeneration(host: Host): number {
    const listed = listedGenerations.get(host.id);
    return listed && listed.runtimeId === host.runtimeId ? listed.generation : 0;
  }

  /** Membership, numeric identity and status in ONE state write: attention
   * and a tile that mounts on this notification must already see the ids and
   * the status, not the name-only intermediate state. */
  function writeSessionRecords(hostId: string, listed: SessionListDto): void {
    const host = state.hosts.find((candidate) => candidate.id === hostId);
    if (!host) return;
    // Every caller writes only under the generation it asked under.
    listedGenerations.set(hostId, { runtimeId: host.runtimeId, generation: state.controlForHost(hostId).generation });
    sessionListVersionByHostId.set(hostId, (sessionListVersionByHostId.get(hostId) ?? 0) + 1);
    listStandsForServer(hostId, "app");
    state.setSessionRecords(hostId, sessionRecords(listed.own.sessions), Date.now());
    writeDefaultSessions(hostId, listed.default);
    // Every accepted list ends up here, whatever path it took.
    onListed(hostId);
  }

  function sessionRecords(items: SessionListItemDto[]): Parameters<AppState["setSessionRecords"]>[1] {
    return items.map((item) => ({
      name: item.display_name,
      sessionId: item.session_id,
      serverPid: item.server_pid,
      serverStartTime: item.server_start_time,
      windowId: item.window_id,
      paneId: item.pane_id,
      panePid: item.pane_pid,
      status: item.status,
      statusReason: item.status_reason,
      unverified: item.unverified,
      attached: item.session_attached ?? null,
    }));
  }

  /** The default socket's list (standard-socket spec 2026-10-25 §6.2, §7):
   * its error applies only to it; with the switch off, the host has no
   * sessions there. A missing part can mean a Windows host or a request
   * made with the switch still off. A server version that has not
   * been measured gives an empty group. */
  function writeDefaultSessions(hostId: string, listed: SocketSessionsDto | null): void {
    if (!showsDefaultSocket(hostId)) {
      state.setUnsupportedDefaultVersion(hostId, null);
      state.clearSocket(hostId, "default");
      return;
    }
    if (listed === null) return;
    if (listed.error) {
      const error = sessionListError(listed.error);
      if (error.controlGeneration === undefined || error.controlGeneration === state.controlForHost(hostId).generation) {
        state.setSessionListError(hostId, error, "default");
      }
      return;
    }
    listStandsForServer(hostId, "default");
    state.setUnsupportedDefaultVersion(hostId, listed.unsupported_version);
    // For the window size notice, `attached` counts only OTHER clients: when
    // the app shows the session right now, one of them is its own.
    const records = sessionRecords(listed.sessions).map((record) => {
      const shown = state.tileForSession(sessionKey(hostId, record.name, "default")) !== null;
      const attached = record.attached == null ? null : Math.max(0, record.attached - (shown ? 1 : 0));
      return { ...record, attached };
    });
    state.setSessionRecords(hostId, records, Date.now(), "default");
  }

  /** The switch "Show tmux sessions" (standard-socket spec 2026-10-25 §10,
   * item 1): when it is off, the app does not read this host's default socket
   * at all. When it is missing, it counts as on. */
  function showsDefaultSocket(hostId: string): boolean {
    return state.hosts.find((host) => host.id === hostId)?.showDefaultSocket !== false;
  }

  function includeDefaultArg(hostId: string): { includeDefault?: true } {
    return showsDefaultSocket(hostId) ? { includeDefault: true } : {};
  }

  /** Status overlay only, via the slim poll_status query; membership of the
   * sidebar list stays with writeSessionRecords (connect/create/kill/reload).
   * Per socket (standard-socket spec 2026-10-25 §6.3): a failure of the
   * default socket makes only that socket's sessions stale. The answer is
   * always Rust `commands::StatusPollsDto` with `own`, and with `default`
   * only when the default socket was asked for. */
  async function overlaySessionStatus(hostId: string): Promise<void> {
    if (!document.getElementById("app")) return;
    // The Windows poll uses psmux directly. Wait for a successful version
    // check from a manual reload or a fresh connection before polling again.
    if (state.newSessionBlock(hostId) === "unsupported_psmux") return;
    const connection = sessionConnection(hostId);
    if (!connection) return;
    const previous = overlayStatusInFlight.get(hostId);
    if (previous && isCurrentConnection(previous)) return;
    const mutation = sessionMutations.get(hostId);
    if (mutation && isCurrentConnection(mutation.connection)) return;
    overlayStatusInFlight.set(hostId, connection);
    const read = beginListRead(hostId, connection);
    const version = sessionListVersionByHostId.get(hostId) ?? 0;
    const current = (): boolean => {
      const mutation = sessionMutations.get(hostId);
      return !disposed && !read.superseded() && state.newSessionBlock(hostId) !== "unsupported_psmux" &&
        (sessionListVersionByHostId.get(hostId) ?? 0) === version &&
        !(mutation && isCurrentConnection(mutation.connection));
    };
    try {
      const polls = await invoke<StatusPollsDto>("poll_status", { hostId: connection.runtimeId, ...includeDefaultArg(hostId) });
      if (!document.getElementById("app")) return;
      if (!current()) return;
      applyStatusPoll(hostId, polls.own, "app", read);
      if (polls.default && showsDefaultSocket(hostId)) applyStatusPoll(hostId, polls.default, "default", read);
      void reloadListOnNews(hostId, polls);
    } catch (error) {
      // A failed poll must not rewrite the list or invent ended. It does make
      // the shown values history until a later query succeeds (MVP spec
      // §4.6).
      if (current() && !read.failureSuperseded(sessionListError(error))) {
        state.markStatusStale(hostId);
        if (showsDefaultSocket(hostId)) state.markStatusStale(hostId, "default");
      }
    } finally {
      if (overlayStatusInFlight.get(hostId) === connection) overlayStatusInFlight.delete(hostId);
    }
  }

  function applyStatusPoll(hostId: string, result: SocketPollDto, socket: SessionSocket, read: ListRead): void {
    if (result.error && read.failureSuperseded(sessionListError(result.error))) return;
    const poll = result.poll;
    if (!poll?.complete) {
      // A failed socket, or an unmeasured tmux version that answers without
      // numeric rows: nothing is observed, so shown live values become
      // history, not guesses.
      state.markStatusStale(hostId, socket);
      return;
    }
    state.patchSessionStatus(
      hostId,
      poll.sessions.map((row) => ({
        // Numeric rows never bind by name (patchSessionStatus).
        name: "",
        sessionId: row.session_id,
        serverPid: poll.server_pid,
        serverStartTime: poll.server_start_time,
        status: row.status,
        statusReason: row.status_reason,
      })),
      Date.now(),
      // UX spec §5.2: when a source failed, its "unknown" overwrites no live
      // value; the old value stays, marked as stale.
      { keepUnknown: !poll.agents_ok || !poll.titles_ok, ...(socket === "default" ? { socket } : {}) },
    );
  }

  /** Sessions can start outside this window: on tmux's default socket always
   * (standard-socket spec 2026-10-25 §6.3), on the app's own socket from
   * another device (addendum of 2026-12-22 to UX spec §5.2). When a poll shows
   * an unknown session ID or a new server, the app loads the list again, at
   * most every 10 s per host. The wait doubles up to 80 s while the same news
   * stay, because the list failed, was not written (`writeNews`) or does not
   * have the session. */
  const LIST_RELOAD_MS = 10_000;
  const LIST_RELOAD_MAX_MS = 80_000;
  const listReloads = new Map<string, { news: string; wait: number; at: number }>();
  /** By socket and host: the server the current list stands for, needed while
   * the list's rows name none, and the server polled last. */
  const polledServers = {
    app: new Map<string, { listed: string; last: string }>(),
    default: new Map<string, { listed: string; last: string }>(),
  };

  /** Call when a list of this socket is written. A server that runs since the
   * last poll stays news. */
  function listStandsForServer(hostId: string, socket: SessionSocket): void {
    const servers = polledServers[socket].get(hostId);
    if (servers) servers.listed = servers.last;
  }

  /** What a poll shows that the list does not have; empty without news. */
  function newsOf(host: Host, poll: StatusPollDto | null | undefined, socket: SessionSocket): string {
    if (!poll?.complete) return "";
    const polled = poll.server_pid === null ? null : `${poll.server_pid}:${poll.server_start_time}`;
    const known = host.sessions.filter((session) => socketOf(session) === socket);
    const server = known.find((session) => session.serverPid != null && session.serverStartTime != null);
    const before = server ? `${server.serverPid}:${server.serverStartTime}` : polledServers[socket].get(host.id)?.listed;
    if (polled !== null) polledServers[socket].set(host.id, { listed: before ?? polled, last: polled });
    const newServer = polled !== null && before !== undefined && before !== polled;
    // The list of a default server whose version the app does not support
    // stays empty, so its IDs are no news.
    const listable = socket === "app" || state.unsupportedDefaultVersion(host.id) === null;
    const ids = new Set(known.map((session) => session.sessionId));
    const unknown = listable ? poll.sessions.map((row) => row.session_id).filter((id) => !ids.has(id)) : [];
    return newServer || unknown.length > 0 ? `${socket} ${polled} ${unknown.join(",")}` : "";
  }

  async function reloadListOnNews(hostId: string, polls: StatusPollsDto): Promise<void> {
    const host = state.hosts.find((candidate) => candidate.id === hostId);
    if (!host) return;
    const news = newsOf(host, polls.own.poll, "app") +
      (showsDefaultSocket(hostId) ? newsOf(host, polls.default?.poll, "default") : "");
    // A list that is running already brings them.
    if (news === "" || (host.runtimeId && listsInFlight.has(host.runtimeId))) return;
    const last = listReloads.get(hostId);
    const same = last?.news === news ? last : undefined;
    if (last && Date.now() - last.at < (same?.wait ?? LIST_RELOAD_MS)) return;
    const reload = { news, wait: same ? Math.min(same.wait * 2, LIST_RELOAD_MAX_MS) : LIST_RELOAD_MS, at: Date.now() };
    listReloads.set(hostId, reload);
    await refreshSessions(hostId, true);
    // A slow list must not fill the time between two polls.
    reload.at = Date.now();
  }

  /** Writes the list that `reloadListOnNews` loaded. Each socket's part counts by itself: one
   * that failed shows no error, and one that would close a tile is left out.
   * "Reload sessions" writes both. */
  function writeNews(hostId: string, own: SocketSessionsDto | null, other: SocketSessionsDto | null): void {
    const usable = (part: SocketSessionsDto | null, socket: SessionSocket) =>
      part && !part.error && keepsTiles(hostId, part.sessions, socket) ? part : null;
    const ownPart = usable(own, "app");
    const defaultPart = usable(other, "default");
    if (ownPart) writeSessionRecords(hostId, { own: ownPart, default: defaultPart });
    else if (defaultPart) writeDefaultSessions(hostId, defaultPart);
  }

  /** Whether every session in a tile is still the same one in this list. Tiles
   * go by name: without its name the tile closes, although a renamed session
   * lives on, and the focus moves to another terminal. */
  function keepsTiles(hostId: string, items: SessionListItemDto[], socket: SessionSocket): boolean {
    const host = state.hosts.find((candidate) => candidate.id === hostId);
    return (host?.sessions ?? [])
      .filter((session) => socketOf(session) === socket && state.tileForSession(sessionKeyOf(session)) !== null)
      .every((session) =>
        sessionRecords(items).some((now) => now.name === session.name && !replacedSince(session, now)),
      );
  }

  // The poll rhythm per host (UX spec §5.2): the next poll starts 2 s after
  // the start of the previous one, at the earliest 0.5 s after its end; two
  // polls of one host never run at the same time. Measured from the end, the
  // interval grew with every query's duration, to about 4.5 s under four
  // flooding tiles (UX spec §5.2). While `list_sessions` runs for the host,
  // the poll skips; the list never waits for the poll. Every connection
  // starts the chain, and without a connection it ends by itself.
  const pollTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pollStarts = new Map<string, number>();
  const listsInFlight = new Map<string, number>();

  function scheduleStatusPoll(hostId: string): void {
    if (disposed || pollTimers.has(hostId)) return;
    const started = pollStarts.get(hostId);
    // The upper bound applies only when the clock was set back since
    // `started`; otherwise the host's poll would pause by that amount.
    const delay = started === undefined
      ? SESSION_STATUS_POLL_MS
      : Math.min(
        SESSION_STATUS_POLL_MS,
        Math.max(SESSION_STATUS_POLL_GAP_MS, started + SESSION_STATUS_POLL_MS - Date.now()),
      );
    pollTimers.set(hostId, setTimeout(() => {
      pollTimers.delete(hostId);
      void runStatusPoll(hostId);
    }, delay));
  }

  async function runStatusPoll(hostId: string): Promise<void> {
    const connection = sessionConnection(hostId);
    if (!connection) return;
    // A skipped poll counts as a beat too: while a list runs, the poll looks
    // again every 2 s.
    pollStarts.set(hostId, Date.now());
    try {
      if (!listsInFlight.has(connection.runtimeId)) await overlaySessionStatus(hostId);
    } finally {
      if (isCurrentConnection(connection)) scheduleStatusPoll(hostId);
    }
  }

  function stopStatusPoll(hostId: string): void {
    const timer = pollTimers.get(hostId);
    if (timer !== undefined) clearTimeout(timer);
    pollTimers.delete(hostId);
    pollStarts.delete(hostId);
    // The server of an earlier connection is not a "new" one for the next.
    polledServers.app.delete(hostId);
    polledServers.default.delete(hostId);
    listReloads.delete(hostId);
  }

  /** `list_sessions` on the live connection; the poll pauses meanwhile. The
   * answer is always Rust `commands::SessionListDto` (standard-socket spec
   * 2026-10-25 §6.2), every row with all fields. */
  async function listSessions(hostId: string, runtimeId: string): Promise<SessionListDto> {
    // A slow call of an earlier runtime must not stop the next one's polls.
    listsInFlight.set(runtimeId, (listsInFlight.get(runtimeId) ?? 0) + 1);
    try {
      const listed = await invoke<SessionListDto>("list_sessions", { hostId: runtimeId, ...includeDefaultArg(hostId) });
      // The own socket decides whether the list succeeded (standard-socket
      // spec 2026-10-25 §7): its error takes the path of every failed call.
      // The default socket's list goes along with the error, so that an error
      // path can still write it, since an error of one socket leaves the
      // other's list valid (§6.2). `refreshSessions` writes it; after a create
      // or a kill it stays as it was.
      if (listed.own.error) throw new SessionListFailure(listed.own.error, listed.default);
      return listed;
    } finally {
      const left = (listsInFlight.get(runtimeId) ?? 1) - 1;
      if (left > 0) listsInFlight.set(runtimeId, left);
      else listsInFlight.delete(runtimeId);
    }
  }

  /** `hostId` is the SETTINGS ID; the translation to the runtime ID happens
   * in here and nowhere else. This function uses both spaces at once:
   * `list_sessions` means the live connection, `writeSessionRecords` and
   * `sessionListVersionByHostId` mean the saved host. One parameter for both
   * would be the one place where a caller COULD pass the wrong space, so it
   * takes the space the rest of the program thinks in.
   *
   * Without a live connection it does not ask at all: the backend would
   * answer an unknown ID with "host not connected" anyway, and the result is
   * the same.
   *
   * `byItself` is a reload because of a poll (`reloadListOnNews`). */
  async function refreshSessions(hostId: string, byItself = false): Promise<SessionRefresh> {
    const connection = sessionConnection(hostId);
    if (!connection) return { ok: false, error: "host not connected" };
    const { runtimeId } = connection;
    const version = sessionListVersionByHostId.get(hostId) ?? 0;
    const read = beginListRead(hostId, connection);
    try {
      const listed = await listSessions(hostId, runtimeId);
      if (read.superseded()) return { ok: true };
      // A current success confirms the connection even when a mutation in
      // flight or a newer list blocks the write of the inventory.
      recordSessionListSuccess(connection.host);
      // The guard is ONLY about the write. A refresh that was overtaken
      // stays a SUCCESSFUL refresh and returns `{ ok: true }`: the host has
      // answered. No caller reads the result (`probeHost` and `connectHost` in
      // `main.ts` only await it); a caller that did must not take an overtaken
      // refresh as a sign that a live host failed.
      const mutation = sessionMutations.get(hostId);
      if (
        !(mutation && isCurrentConnection(mutation.connection)) &&
        (sessionListVersionByHostId.get(hostId) ?? 0) === version
      ) {
        if (byItself) writeNews(hostId, listed.own, listed.default);
        else writeSessionRecords(hostId, listed);
      }
      return { ok: true };
    } catch (error) {
      const failure = sessionListError(error);
      if (read.failureSuperseded(failure)) return { ok: true };
      if ((sessionListVersionByHostId.get(hostId) ?? 0) !== version) return { ok: true };
      const mutation = sessionMutations.get(hostId);
      if (mutation && isCurrentConnection(mutation.connection)) return { ok: true };
      const defaultPart = error instanceof SessionListFailure ? error.defaultPart : undefined;
      if (byItself) {
        writeNews(hostId, null, defaultPart ?? null);
        if (failure.code === "unsupported_psmux") state.setSessionListError(hostId, failure);
      } else {
        if (defaultPart !== undefined) writeDefaultSessions(hostId, defaultPart);
        state.setSessionListError(hostId, failure);
      }
      return { ok: false, error: failure.message };
    }
  }

  return {
    sessionConnection,
    isCurrentConnection,
    refreshSessions: (hostId) => refreshSessions(hostId),
    listedGeneration,
    mutateSessions,
    beginListRead,
    listSessions,
    recordSessionListSuccess,
    writeSessionRecords,
    scheduleStatusPoll,
    stopStatusPoll,
    forget(hostId) {
      sessionListVersionByHostId.delete(hostId);
      listedGenerations.delete(hostId);
    },
    dispose() {
      disposed = true;
      for (const hostId of [...pollTimers.keys()]) stopStatusPoll(hostId);
    },
  };
}
