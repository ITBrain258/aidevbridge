import { replacedSince, sessionKeyOf, type Host, type Session, type SessionIdentity } from "./app-state";

/** Whether a session's agent status is a current observation. The rule lives
 * in `AppState.isSessionStatusCurrent`; callers pass it in. The last value of
 * a stale or disconnected host, or a value kept after a failed status source
 * (UX spec §5.2), is history, not a current waiting session. */
export type StatusCurrent = (host: Host, session: Session) => boolean;

export function waitingSessions(hosts: Host[], isCurrent: StatusCurrent): Session[] {
  const waiting: Session[] = [];
  for (const host of hosts) {
    for (const session of host.sessions) {
      if (session.status === "waiting" && isCurrent(host, session)) waiting.push(session);
    }
  }
  return waiting;
}

export function waitingKey(session: Session): string {
  return `${sessionKeyOf(session)}\0${session.sessionId ?? ""}`;
}

/** Keys that start a new waiting episode. A key stays seen while its session
 * keeps waiting or while its status is not current (nothing is observed then:
 * the host is stale or gone, or this one value was kept after a failed
 * source); only an observed non-waiting status ends the episode. Repeated
 * polls, outages, reconnects and a stale -> current waiting therefore do not
 * flash again. */
export function updateSeenWaiting(
  previous: ReadonlySet<string>,
  hosts: Host[],
  isCurrent: StatusCurrent,
): { seen: Set<string>; newcomers: string[] } {
  const seen = new Set<string>();
  const newcomers: string[] = [];
  for (const host of hosts) {
    for (const session of host.sessions) {
      const key = waitingKey(session);
      if (!isCurrent(host, session)) {
        if (previous.has(key)) seen.add(key);
      } else if (session.status === "waiting") {
        seen.add(key);
        if (!previous.has(key)) newcomers.push(key);
      }
    }
  }
  return { seen, newcomers };
}

/** Spec 2026-10-19 §7: since when each waiting episode has run, that is the
 * time it was first observed in this run of the app. `seen` is the result of
 * `updateSeenWaiting`: an episode that lives on there keeps its start, a new
 * one starts at `now`, an ended one is dropped. A restart of the app starts
 * afresh. */
export function updateWaitingSince(
  previous: ReadonlyMap<string, number>,
  seen: ReadonlySet<string>,
  now: number,
): Map<string, number> {
  const since = new Map<string, number>();
  for (const key of seen) since.set(key, previous.get(key) ?? now);
  return since;
}

/** The waiting sessions, the oldest first (spec 2026-10-19 §7). A session
 * without a start counts as starting `now`; sessions of the same age keep the
 * order of the sidebar (`Array.prototype.sort` is stable). */
export function waitingByAge(
  hosts: Host[],
  isCurrent: StatusCurrent,
  since: (key: string) => number | undefined,
  now: number,
): Session[] {
  return waitingSessions(hosts, isCurrent)
    .map((session) => ({ session, start: since(waitingKey(session)) ?? now }))
    .sort((a, b) => a.start - b.start)
    .map((entry) => entry.session);
}

/** The backend's reason for Idle in Grok (`status/title.rs`). Grok shows Idle
 * while a command of its own still runs in the background, so its Idle does
 * not say that the work is done (spec 2026-12-22 §2).
 * `attention.contract.test.ts` checks the text against the Rust sources. */
export const GROK_IDLE_REASON = "ready (Grok title)";

/** What is known of the work of one session (spec 2026-12-22 §2). */
export interface Work {
  /** The session it belongs to: after a restart of the tmux server another
   * one can have the same name and the same ID. */
  readonly of: SessionIdentity;
  /** When it was first seen Idle after Busy; `null` while it is Busy. */
  readonly finishedAt: number | null;
}

/** By `waitingKey`: the sessions that work, and those that finished and were
 * not looked at since. */
export type FinishedWork = ReadonlyMap<string, Work>;

/** Takes the current statuses into `previous`. A session is finished when its
 * next current status after Busy is Idle. Waiting to Idle is the user's own
 * answer, and Busy to Unknown or Ended may be a crash: neither counts. It
 * stays finished only while it is Idle and nobody looks at it; one that
 * `isKept` names stays although somebody does. A status that is not current
 * is no observation and changes nothing. */
export function updateFinished(
  previous: FinishedWork,
  hosts: Host[],
  isCurrent: StatusCurrent,
  isLookedAt: (session: Session) => boolean,
  now: number,
  isKept: (session: Session) => boolean = () => false,
): { next: FinishedWork; newcomers: Session[] } {
  const next = new Map<string, Work>();
  const newcomers: Session[] = [];
  for (const host of hosts) {
    for (const session of host.sessions) {
      const key = waitingKey(session);
      let work = previous.get(key);
      if (work && replacedSince(work.of, session)) work = undefined;
      if (work && work.finishedAt !== null && isLookedAt(session) && !isKept(session)) work = undefined;
      const { sessionId, serverPid, serverStartTime } = session;
      const of = { sessionId, serverPid, serverStartTime };
      if (!isCurrent(host, session)) {
        if (work) next.set(key, work);
      } else if (session.status === "busy") {
        next.set(key, { of, finishedAt: null });
      } else if (session.status === "idle" && work) {
        if (work.finishedAt !== null) {
          next.set(key, work);
        } else if (!isLookedAt(session) && session.statusReason !== GROK_IDLE_REASON) {
          next.set(key, { of, finishedAt: now });
          newcomers.push(session);
        }
      }
    }
  }
  return { next, newcomers };
}

/** The finished sessions whose Idle is current, the newest first: nobody is
 * blocked by them, and the fresh result is the one looked for. */
export function finishedSessions(
  hosts: Host[],
  isCurrent: StatusCurrent,
  since: (key: string) => number | undefined,
): Session[] {
  const finished: Array<{ session: Session; start: number }> = [];
  for (const host of hosts) {
    for (const session of host.sessions) {
      const start = since(waitingKey(session));
      if (start !== undefined && session.status === "idle" && isCurrent(host, session)) finished.push({ session, start });
    }
  }
  return finished.sort((a, b) => b.start - a.start).map((entry) => entry.session);
}

export function windowTitle(base: string, waitingCount: number): string {
  return waitingCount > 0 ? `(${waitingCount}) ${base}` : base;
}

export function nextWaitingSession(
  hosts: Host[],
  currentKey: string | null,
  isCurrent: StatusCurrent,
  since?: (key: string) => number | undefined,
  now = 0,
): Session | null {
  const waiting = since ? waitingByAge(hosts, isCurrent, since, now) : waitingSessions(hosts, isCurrent);
  if (waiting.length === 0) return null;
  if (currentKey === null) return waiting[0];
  const index = waiting.findIndex(
    (session) => sessionKeyOf(session) === currentKey,
  );
  return waiting[(index + 1) % waiting.length];
}
