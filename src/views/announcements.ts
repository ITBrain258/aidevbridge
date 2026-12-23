// What reaches a user who is not looking at the app: the polite live region
// with the hosts' changes, the number of waiting sessions and the finished
// ones, the number of waiting sessions in the window title, and the flashing
// taskbar. The window focus ends the
// flashing (`onWindowFocus` in `main.ts`).

import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { t } from "../i18n/t";
import { sessionKeyOf, type AppState, type Host, type HostState } from "../state/app-state";
import {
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
}

export interface AnnouncementsHandle {
  /** Announces a sentence through the live region. */
  announce(text: string): void;
  /** The start of a waiting episode (`waitingKey`). */
  waitingSince(key: string): number | undefined;
  /** When a session was first seen Idle after its work (`waitingKey`);
   * `undefined` when it is not finished, or was looked at since. */
  finishedSince(key: string): number | undefined;
  /** Forgets every finished session. */
  clearFinished(): void;
  /** The window came to the front: the user now looks at the session of the
   * focused tile. */
  windowFocused(): void;
}

/** The sentence for a failed connection. Like the three other
 * announcements, it always names the host: the region is not tied to the
 * host row, and the backend's sentence alone ("Host not reachable. …")
 * would not say which host is meant when there are several. Without a
 * message, the sentence names only the host, with no trailing space. */
export function hostFailedText(label: string, message: string): string {
  return t("host.announce.failed", { host: label, message }).trim();
}

export function mountAnnouncements({ state, statusCurrent }: AnnouncementsOptions): AnnouncementsHandle {
  let seenWaiting = new Set<string>();
  /** Spec 2026-10-19 §7: the start of each waiting episode (`waitingKey`),
   * from its first observation in this run. The waiting lane shows the
   * waiting time from it and puts the oldest at the top. */
  let waitingSince = new Map<string, number>();
  let finished: FinishedWork = { busy: new Set(), since: new Map() };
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

  /** Takes the current statuses into the finished sessions and returns the
   * sentence for the new ones, or `null`. */
  function applyFinished(windowInFront: boolean): string | null {
    const focusedKey = windowInFront ? state.focusedSessionKey() : null;
    const { next, newcomers } = updateFinished(
      finished,
      state.hosts,
      statusCurrent,
      (session) => sessionKeyOf(session) === focusedKey,
      Date.now(),
    );
    finished = next;
    if (newcomers.length === 0) return null;
    return newcomers.length === 1
      ? t("attention.finishedOne", { session: newcomers[0].name })
      : t("attention.finished", { count: String(newcomers.length) });
  }

  function applyWaitingAttention(): void {
    const finishedText = applyFinished(document.hasFocus());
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
    const focusedKey = state.focusedSessionKey();
    const episodes = updateSeenWaiting(seenWaiting, state.hosts, statusCurrent);
    seenWaiting = episodes.seen;
    waitingSince = updateWaitingSince(waitingSince, episodes.seen, Date.now());
    const newcomers = episodes.newcomers.filter((key) => {
      const session = waiting.find((row) => waitingKey(row) === key);
      return session !== undefined && sessionKeyOf(session) !== focusedKey;
    });
    if (newcomers.length > 0) {
      const waitingText = t("attention.waiting", { count: String(waiting.length) });
      attentionLive.textContent = finishedText === null ? waitingText : `${waitingText}. ${finishedText}`;
      liveShowsWaiting = true;
      if (!document.hasFocus()) {
        void getCurrentWindow()
          .requestUserAttention(UserAttentionType.Informational)
          .catch(() => {});
      }
    } else if (finishedText !== null) {
      announce(finishedText);
    } else if (waiting.length === 0 && liveShowsWaiting) {
      attentionLive.textContent = "";
      liveShowsWaiting = false;
    }
  }

  state.subscribe(applyWaitingAttention);

  return {
    announce,
    waitingSince: (key) => waitingSince.get(key),
    finishedSince: (key) => finished.since.get(key),
    clearFinished() {
      finished = { ...finished, since: new Map() };
      state.refresh();
    },
    windowFocused() {
      const before = finished.since.size;
      applyFinished(true);
      if (finished.since.size !== before) state.refresh();
    },
  };
}
