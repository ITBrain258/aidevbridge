// Resolve the current connection and pane together for a single render.
import { sessionKeyOf, socketOf, type AppState, type HostState, type SessionSocket } from "../state/app-state";

export interface ResolvedSession {
  /** The `settings.toml` ID. It goes back to the callbacks that end in
   * `main.ts` and `app-state.ts` (`AppState` thinks only in this ID space,
   * see `Host.runtimeId`). */
  hostId: string;
  /** The runtime ID of the same host's connection, or `null` when the host
   * has none. It goes to `mountTerminal`, because EVERY call there means a
   * live connection, and it is also how `reconcile` tells that a tile hangs
   * on a DIFFERENT connection than the current one. */
  runtimeHostId: string | null;
  /** The state of this host, from the same lookup as `runtimeHostId`, with
   * no second search.
   *
   * `reconcile` mounts only on `connected`. A runtime ID alone is not
   * enough: on `failed` the old ID stays ON PURPOSE (see `Host.runtimeId`),
   * and a tile without a terminal (say, a hidden one whose channel went with
   * the previous connection) would otherwise mount against a DEAD connection
   * when it is shown again.
   *
   * A rule, stated rather than assumed: this field must never enter the
   * two-part early exit in `reconcile`, nor `mountedKey` or
   * `mountedRuntimeId`. In that comparison it would be destructive at once:
   * `connectHost` in `main.ts` sets the host to `connecting` BEFORE it calls
   * `connect_host`, so a press on "Retry" would dispose every tile of this
   * host at once, with the last visible output that the lock strip exists
   * for. */
  hostState: HostState;
  /** The host is being reconnected (UX spec §5.4). Its tiles then show
   * "Reconnecting…" instead of the lock strip. */
  hostReconnecting: boolean;
  name: string;
  /** The session's socket, for mounting and for the callbacks
   * (standard-socket spec 2026-10-25 §5). */
  socket: SessionSocket;
  hostLabel: string;
  /** For the lock strip in `updateTileHead`, and for `reconcile`: from the
   * same lookup as the title and the host name, with no second search
   * through `state.hosts`. */
  inputLocked: boolean;
  sessionId: number | null;
  serverPid: number | null;
  serverStartTime: number | null;
  windowId: number | null;
  paneId: number | null;
  panePid: number | null;
  status: string | null;
  statusReason: string | null;
}

/** The numeric identity a tile was mounted with. */
export interface BoundIdentity {
  sessionId: number;
  serverPid: number | null;
  serverStartTime: number | null;
}

export function boundIdentity(session: ResolvedSession): BoundIdentity | null {
  return session.sessionId === null
    ? null
    : { sessionId: session.sessionId, serverPid: session.serverPid, serverStartTime: session.serverStartTime };
}

/** Compared through `sessionKeyOf()`, not by taking the key apart: outside
 * `app-state.ts` the key is an opaque value (the same pattern as
 * `#releaseSession` in `app-state.ts`). */
export function resolveSession(state: AppState, key: string): ResolvedSession | null {
  for (const host of state.hosts) {
    const session = host.sessions.find((s) => sessionKeyOf(s) === key);
    if (session) {
      return {
        hostId: host.id,
        runtimeHostId: host.runtimeId,
        hostState: host.state,
        hostReconnecting: host.state !== "connected" && state.isHostReconnecting(host.id),
        name: session.name,
        socket: socketOf(session),
        hostLabel: host.label,
        inputLocked: session.inputLocked,
        sessionId: session.sessionId ?? null,
        serverPid: session.serverPid ?? null,
        serverStartTime: session.serverStartTime ?? null,
        windowId: session.windowId ?? null,
        paneId: session.paneId ?? null,
        panePid: session.panePid ?? null,
        status: session.status ?? null,
        statusReason: session.statusReason ?? null,
      };
    }
  }
  return null;
}
