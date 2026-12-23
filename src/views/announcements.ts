// What reaches a user who is not looking at the app: the polite live region
// with the hosts' changes, the number of waiting sessions and the finished
// ones, the number of waiting sessions in the window title, and the flashing
// taskbar; on Windows, if the user wants it, a notification of the system.
// The window focus ends the flashing (`onWindowFocus` in `main.ts`) and takes
// the notification away.

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { t } from "../i18n/t";
import { sessionKeyOf, type AppState, type Host, type HostState } from "../state/app-state";
import {
  finishedSessions,
  updateFinished,
  updateSeenWaiting,
  updateWaitingSince,
  waitingKey,
  waitingSessions,
  windowTitle,
  type FinishedWork,
  type StatusCurrent,
} from "../state/attention";

export interface AnnouncementsOptions {
  state: AppState;
  statusCurrent: StatusCurrent;
  /** "Notify when a session starts waiting" (`ui.notify_waiting`). */
  notifyWaiting: () => boolean;
}

export interface AnnouncementsHandle {
  /** Announces a sentence through the live region. */
  announce(text: string): void;
  /** The start of a waiting episode (`waitingKey`). */
  waitingSince(key: string): number | undefined;
  /** When a session was first seen Idle after its work (`waitingKey`);
   * `undefined` when it is not finished, or was looked at since. */
  finishedSince(key: string): number | undefined;
  /** Forgets the finished sessions that are shown. One whose host is away
   * right now is not among them. */
  clearFinished(): void;
  /** The window came to the front, and the user now looks at the session of
   * the focused tile (`LOOKED_AT_MS`). */
  windowFocused(): void;
}

/** How long the window is in front before the finished session of the focused
 * tile leaves the list, and longer while the pointer or the focus is in the
 * list. The click that brings the window to the front must land on what was
 * under it: if the row went at once, the rows below would move up, and
 * "Disconnect" of a host with them. */
export const LOOKED_AT_MS = 1000;

/** The sentence for a failed connection. Like the three other
 * announcements, it always names the host: the region is not tied to the
 * host row, and the backend's sentence alone ("Host not reachable. …")
 * would not say which host is meant when there are several. Without a
 * message, the sentence names only the host, with no trailing space. */
export function hostFailedText(label: string, message: string): string {
  return t("host.announce.failed", { host: label, message }).trim();
}

export function mountAnnouncements({ state, statusCurrent, notifyWaiting }: AnnouncementsOptions): AnnouncementsHandle {
  let seenWaiting = new Set<string>();
  /** Spec 2026-10-19 §7: the start of each waiting episode (`waitingKey`),
   * from its first observation in this run. The waiting lane shows the
   * waiting time from it and puts the oldest at the top. */
  let waitingSince = new Map<string, number>();
  let finished: FinishedWork = new Map();
  /** The session of the focused tile when the window came to the front, until
   * it may leave the list of the finished ones (`LOOKED_AT_MS`). */
  let keptInList: string | null = null;
  let comingToFront: number | undefined;
  /** What the current task has announced about sessions. One poll brings the
   * statuses of both sockets one after the other, and the second sentence
   * would replace the first before anyone has heard it. */
  let news: { waiting: number | null; finished: string[] } | null = null;
  /** What the notification of the system names (`waitingKey`): the sessions
   * that started to wait since the window was last in front, and still do. */
  let notified = new Set<string>();
  /** While a change of it is about to go out: whether a banner comes up. */
  let banner: boolean | null = null;
  /** One call after the other: a notification that was on its way when the
   * window came to the front must not appear after it was taken away. */
  let notificationCalls: Promise<unknown> = Promise.resolve();
  const attentionLive = document.createElement("div");
  attentionLive.className = "ab-visually-hidden";
  attentionLive.setAttribute("aria-live", "polite");
  // OUTSIDE `#app` (UX spec §11): an open dialog makes `#app` inert, and
  // assistive technology would no longer see a live region inside it, so an
  // announcement made while a dialog is open would never arrive.
  document.body.appendChild(attentionLive);
  /** Does the region show the number of waiting sessions right now? Only that
   * text is cleared again when nobody waits any more. A single announcement
   * (`announce`) stays until the next one replaces it; otherwise the next
   * redraw would clear it before assistive technology has read it. */
  let liveShowsWaiting = false;
  /** Counts the announcements of `announce`. The comparison of host states
   * below tells from it whether its sentence was already said in this pass. */
  let announcements = 0;

  /** Announces a sentence through the same polite live region. */
  function announce(text: string): void {
    attentionLive.textContent = text;
    liveShowsWaiting = false;
    announcements += 1;
  }

  // Connected, failed, connection lost: the sidebar only shows these. Its
  // notice is not an alert, because the sidebar redraws on every change, so
  // they are announced here, once per transition. Each host's state is compared
  // with the one seen last; a poll or a redraw does not change it and so
  // announces nothing.
  interface AnnouncedHost {
    state: HostState;
    /** Was the reconnect series (UX spec §5.4) running? */
    reconnecting: boolean;
  }
  const announcedHosts = new Map<string, AnnouncedHost>();
  let hostAnnouncementPending = false;

  /** The sentence for this host's change; `null` when there is nothing to
   * announce. "Connecting…" and "Offline" are not announced: mostly the user
   * causes them at the button they are on. */
  function hostTransitionText(host: Host, before: AnnouncedHost, reconnecting: boolean): string | null {
    if (host.state === "connected") {
      return before.state === "connected" ? null : t("host.announce.connected", { host: host.label });
    }
    // The series announces its start when it follows a live connection, and
    // later its end; not the attempts in between.
    if (reconnecting) {
      return !before.reconnecting && before.state === "connected"
        ? t("host.announce.reconnecting", { host: host.label })
        : null;
    }
    if (host.state !== "failed") return null;
    if (before.state === "connected") return t("host.announce.lost", { host: host.label });
    if (before.state === "failed" && !before.reconnecting) return null;
    return hostFailedText(host.label, host.error ?? "");
  }

  /** Compares after every notification, but only in a microtask: a change
   * often takes several steps in one go (a loss first sets "failed" and then
   * starts the series; "Retry" ends the series and sets "connecting"). What is
   * announced is where the host ends up. */
  function scheduleHostAnnouncements(): void {
    if (hostAnnouncementPending) return;
    hostAnnouncementPending = true;
    const announcedBefore = announcements;
    queueMicrotask(() => {
      hostAnnouncementPending = false;
      const texts: string[] = [];
      const present = new Set<string>();
      for (const host of state.hosts) {
        present.add(host.id);
        const before = announcedHosts.get(host.id);
        const reconnecting = state.isHostReconnecting(host.id);
        announcedHosts.set(host.id, { state: host.state, reconnecting });
        // A new host has no transition: after loading it is disconnected, and
        // from "Add host" it arrives connected, which that view already says.
        const text = before ? hostTransitionText(host, before, reconnecting) : null;
        if (text !== null) texts.push(text);
      }
      for (const hostId of [...announcedHosts.keys()]) {
        if (!present.has(hostId)) announcedHosts.delete(hostId);
      }
      if (texts.length === 0) return;
      const text = texts.join(" ");
      // Someone already said the sentence in this pass: `connectHost` in
      // `main.ts` says the one of a host key prompt that expired.
      if (announcements !== announcedBefore && attentionLive.textContent === text) return;
      announce(text);
    });
  }
  state.subscribe(scheduleHostAnnouncements);

  /** The title last sent to the native window; `null` while none is known to
   * be set. Every AppState notification passes through here, and an IPC call
   * per notification would almost always send the same title. */
  let nativeTitle: string | null = null;

  const finishedSince = (key: string): number | undefined => finished.get(key)?.finishedAt ?? undefined;

  /** Takes the current statuses into the finished sessions and returns the
   * names of the new ones. */
  function applyFinished(): string[] {
    const lookedAt = document.hasFocus() ? state.focusedSessionKey() : null;
    const { next, newcomers } = updateFinished(
      finished,
      state.hosts,
      statusCurrent,
      (session) => sessionKeyOf(session) === lookedAt,
      Date.now(),
      (session) => sessionKeyOf(session) === keptInList,
    );
    finished = next;
    return newcomers.map((session) => session.name);
  }

  /** Announces new waiting sessions (`waiting`: how many wait now, `null`
   * without a new one) and new finished ones, together with what the same
   * task has already said about them. */
  function announceSessions(waiting: number | null, finishedNames: string[]): void {
    if (news === null) {
      news = { waiting: null, finished: [] };
      queueMicrotask(() => {
        news = null;
      });
    }
    news.waiting = waiting ?? news.waiting;
    news.finished.push(...finishedNames);
    const sentences: string[] = [];
    if (news.waiting !== null) sentences.push(t("attention.waiting", { count: String(news.waiting) }));
    if (news.finished.length === 1) sentences.push(t("attention.finishedOne", { session: news.finished[0] }));
    if (news.finished.length > 1) sentences.push(t("attention.finished", { count: String(news.finished.length) }));
    announce(sentences.join(". "));
    liveShowsWaiting = news.waiting !== null;
  }

  /** The taskbar and the title say the same, so a refused call needs no
   * message; the backend writes it to the log. */
  function inOrder(call: () => Promise<unknown>): void {
    notificationCalls = notificationCalls.then(call).catch(() => {});
  }

  /** Lets the notification name exactly `next`; without a session it goes.
   * `appears` when one started to wait: only then a banner comes up. In a
   * microtask, for the same reason as `news`. */
  function setNotified(next: Set<string>, appears: boolean): void {
    // Without a newcomer sessions only leave.
    if (!appears && next.size === notified.size) return;
    notified = next;
    if (banner !== null) {
      banner ||= appears;
      return;
    }
    banner = appears;
    queueMicrotask(() => {
      const quiet = !banner;
      banner = null;
      // One with a stale status is still named: nothing says that it went on.
      const sessions = state.hosts.flatMap((host) =>
        host.sessions.filter((session) => notified.has(waitingKey(session))).map(({ name }) => ({ session: name, host: host.label })),
      );
      if (sessions.length === 0) {
        inOrder(() => invoke("waiting_notification", { notification: null }));
        return;
      }
      const [first] = sessions;
      const alone = sessions.length === 1;
      const title = alone
        ? t("notification.waitingOne", { session: first.session })
        : t("notification.waiting", { count: String(sessions.length) });
      const body = alone ? first.host : sessions.map((session) => t("notification.session", session)).join(", ");
      inOrder(() => invoke("waiting_notification", { notification: { title, body, quiet } }));
    });
  }

  function applyWaitingAttention(): void {
    const finishedNames = applyFinished();
    const waiting = waitingSessions(state.hosts, statusCurrent);
    const title = windowTitle(t("app.title"), waiting.length);
    if (document.title !== title) document.title = title;
    if (nativeTitle !== title) {
      // Set before the call: notifications while it is in flight do not send
      // the same title again.
      nativeTitle = title;
      void getCurrentWindow()
        .setTitle(title)
        .catch(() => {
          // The next notification tries again. If a newer title is recorded
          // by now, it belongs to a call of its own, and this old rejection
          // must not clear it.
          if (nativeTitle === title) nativeTitle = null;
        });
    }
    // Behind another window, nobody sees the focused tile either.
    const lookedAt = document.hasFocus() ? state.focusedSessionKey() : null;
    const episodes = updateSeenWaiting(seenWaiting, state.hosts, statusCurrent);
    seenWaiting = episodes.seen;
    waitingSince = updateWaitingSince(waitingSince, episodes.seen, Date.now());
    const newcomers = episodes.newcomers.filter((key) => {
      const session = waiting.find((row) => waitingKey(row) === key);
      return session !== undefined && sessionKeyOf(session) !== lookedAt;
    });
    const appears = newcomers.length > 0 && !document.hasFocus() && notifyWaiting();
    const named = [...notified].filter((key) => episodes.seen.has(key));
    setNotified(new Set(appears ? [...named, ...newcomers] : named), appears);
    if (newcomers.length > 0) {
      announceSessions(waiting.length, finishedNames);
      if (!document.hasFocus()) {
        void getCurrentWindow()
          .requestUserAttention(UserAttentionType.Informational)
          .catch(() => {});
      }
    } else if (finishedNames.length > 0) {
      announceSessions(null, finishedNames);
    } else if (waiting.length === 0 && liveShowsWaiting) {
      attentionLive.textContent = "";
      liveShowsWaiting = false;
    }
  }

  state.subscribe(applyWaitingAttention);

  return {
    announce,
    waitingSince: (key) => waitingSince.get(key),
    finishedSince,
    clearFinished() {
      const shown = new Set(finishedSessions(state.hosts, statusCurrent, finishedSince).map(waitingKey));
      finished = new Map([...finished].filter(([key]) => !shown.has(key)));
      state.refresh();
    },
    windowFocused() {
      setNotified(new Set(), false);
      keptInList = state.focusedSessionKey();
      window.clearTimeout(comingToFront);
      const settle = (): void => {
        if (document.querySelector(".sb-lane")?.matches(":hover, :focus-within")) {
          comingToFront = window.setTimeout(settle, LOOKED_AT_MS);
          return;
        }
        keptInList = null;
        const before = finished.size;
        applyFinished();
        if (finished.size !== before) state.refresh();
      };
      comingToFront = window.setTimeout(settle, LOOKED_AT_MS);
    },
  };
}
