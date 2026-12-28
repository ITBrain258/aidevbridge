// The waiting lane (spec 2026-10-19 §7): at the very top of the sidebar's
// list, the waiting sessions, oldest first, and below them the finished ones,
// newest first (spec 2026-12-22 §3). Derived from the state -- it never opens
// a tile by itself; a click opens and a Ctrl+click replaces as
// spec 2026-10-19 §5.1 and §5.2 describe. While the pointer or the focus is
// in the lane, its order stays fixed (as in quick open: nothing reorders
// under the pointer).
//
// The sidebar rebuilds its list on every notification, so the lane is a
// builder (`build`) with its own memory of the order, the expanded state and
// the minute tick of the waiting time.

import { sessionKeyOf, socketOf, type AppState, type Session, type SessionSocket } from "../state/app-state";
import { finishedSessions, waitingByAge, waitingKey, type StatusCurrent } from "../state/attention";
import { icon } from "../icons";
import { DEFAULT_KEYMAP } from "../keymap";
import { titleWithShortcut } from "./shortcut-title";
import { buildTileNumber } from "./tile-number";
import { t } from "../i18n/t";

/** Waiting sessions get first pick of the three slots in the collapsed list. */
export const LANE_VISIBLE_ROWS = 3;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** "now" under a minute, "12m" under an hour, else "2h" (spec 2026-10-19
 * §7). */
export function formatWaitTime(ms: number): string {
  if (ms < MINUTE_MS) return t("lane.wait.now");
  if (ms < HOUR_MS) return t("lane.wait.minutes", { count: String(Math.floor(ms / MINUTE_MS)) });
  return t("lane.wait.hours", { count: String(Math.floor(ms / HOUR_MS)) });
}

/** The time of day, as on the pill "As of 14:02". */
function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// Known waiting reasons from status.rs and status/title.rs. Keep the
// original text in the tooltip and display unknown reasons verbatim.
function waitingReason(reason: string): string {
  switch (reason) {
    case "action required (Codex title)": return t("lane.reason.action");
    case "question open (Grok title)": return t("lane.reason.question");
    case "approval required (Grok title)":
    case "permission prompt": return t("lane.reason.permission");
    case "input needed": return t("lane.reason.input");
    case "dialog open": return t("lane.reason.dialog");
    case "sandbox request": return t("lane.reason.sandbox");
    case "worker request": return t("lane.reason.worker");
    case "goal proposal": return t("lane.reason.goal");
    default: return reason;
  }
}

type Group = "waiting" | "finished";

export interface WaitingLaneOptions {
  state: AppState;
  isCurrent: StatusCurrent;
  /** The start of the waiting episode per `waitingKey`, `undefined` without
   * one. */
  waitingSince(key: string): number | undefined;
  /** When a finished session was first seen Idle, per `waitingKey`;
   * `undefined` when it is not finished. */
  finishedSince(key: string): number | undefined;
  onNextWaiting(): void;
  /** "Clear": forgets the finished sessions. */
  onClearFinished(): void;
  /** `socket` only for a session of the default socket (standard-socket spec
   * 2026-10-25 §7). */
  onOpenSession(hostId: string, name: string, options: { replace: boolean; socket?: SessionSocket }): void;
  /** The list has to be rebuilt: the minute tick, the end of a hold,
   * expanding and collapsing. */
  requestRender(): void;
}

export interface WaitingLane {
  /** The lane for this render, `null` when nobody waits or has finished.
   * `focusInLane`: was the keyboard focus in the lane before the render? */
  build(focusInLane: boolean): HTMLElement | null;
  dispose(): void;
}

export function createWaitingLane(list: HTMLElement, opts: WaitingLaneOptions): WaitingLane {
  const { state } = opts;
  let pointerInside = false;
  let focusInside = false;
  /** The order shown last (session keys). */
  let lastOrder: string[] = [];
  /** The held order, while the pointer or the focus is in the lane. */
  let held: string[] | null = null;
  /** The finished rows shown last, excluding the toggle. While the
   * order is held they stay: a new waiting session would otherwise take away
   * the row that has the focus. */
  let finishedRows = 0;
  const expanded = { waiting: false, finished: false };
  let tick: number | undefined;
  let disposed = false;

  const inLane = (node: EventTarget | null): boolean => node instanceof Element && node.closest(".sb-lane") !== null;

  /** Entering: the order on screen right now stays fixed from here on. */
  function hold(): void {
    if (held === null) held = lastOrder;
  }

  /** Leaving: if the hold ends, the lane sorts itself again. */
  function release(): void {
    if (pointerInside || focusInside || held === null) return;
    held = null;
    opts.requestRender();
  }

  const onPointerOver = (event: PointerEvent): void => {
    pointerInside = inLane(event.target);
    if (pointerInside) hold();
    else release();
  };
  const onPointerLeave = (): void => {
    pointerInside = false;
    release();
  };
  const onFocusIn = (event: FocusEvent): void => {
    focusInside = inLane(event.target);
    if (focusInside) hold();
    else release();
  };
  const onFocusOut = (event: FocusEvent): void => {
    if (inLane(event.relatedTarget)) return;
    // Checked only once the focus has moved: when the sidebar re-renders, it
    // brings the focus back to the same row.
    window.setTimeout(() => {
      if (disposed) return;
      focusInside = inLane(document.activeElement);
      release();
    }, 0);
  };
  list.addEventListener("pointerover", onPointerOver);
  list.addEventListener("pointerleave", onPointerLeave);
  list.addEventListener("focusin", onFocusIn);
  list.addEventListener("focusout", onFocusOut);

  function setTick(on: boolean): void {
    if (on && tick === undefined) tick = window.setInterval(opts.requestRender, MINUTE_MS);
    if (!on && tick !== undefined) {
      window.clearInterval(tick);
      tick = undefined;
    }
  }

  function keyOf(session: Session): string {
    return sessionKeyOf(session);
  }

  /** Name and elapsed time above, host and any waiting reason below. */
  function buildRow(kind: Group, session: Session, now: number): HTMLElement {
    const host = state.hosts.find((candidate) => candidate.id === session.hostId);
    const key = keyOf(session);
    const row = document.createElement("button");
    row.type = "button";
    row.className = kind === "finished" ? "ab-row row-lane row-lane--finished" : "ab-row row-lane";
    // ALWAYS `-1`: `applyListRoving` (sidebar.ts) hands out the `0`.
    row.tabIndex = -1;
    row.dataset.laneKey = key;
    row.dataset.focusKey = `lane:${key}:row`;
    // The row sits in no host block, so it carries its host itself.
    // `owningHostId` (sidebar.ts) reads it here -- otherwise, with the list's
    // roving position in the lane, no host's button bar would get the bars'
    // single tab stop. The sidebar's focus restore reads it too: when a lane
    // row disappears, the focus goes to its host row. (`data-host-id` belongs
    // to the host row alone, hence a name of its own.)
    row.dataset.ownerHostId = session.hostId;
    const tile = state.tileForSession(key);
    if (kind === "waiting" && tile && state.focusedTile === tile.id) row.setAttribute("aria-current", "true");
    const position = tile ? state.tilePosition(tile.id) : null;
    const since = (kind === "finished" ? opts.finishedSince : opts.waitingSince)(waitingKey(session)) ?? now;
    // Keep both names and the full reason available even when they truncate.
    const about = [
      host ? t("session.onHost", { session: session.name, host: host.label }) : session.name,
      t(tile ? "sidebar.session.hintOpen" : "sidebar.session.hintClosed"),
    ];
    if (kind === "finished") about.splice(1, 0, t("lane.finished.since", { time: clockTime(since) }));
    if (kind === "waiting" && session.statusReason) about.splice(1, 0, session.statusReason);
    row.title = about.join("\n");

    const main = document.createElement("span");
    main.className = "row-lane-main";
    if (kind === "finished") {
      const marker = document.createElement("span");
      marker.className = "icon-box icon-box--sm";
      marker.setAttribute("aria-hidden", "true");
      marker.appendChild(icon("inbox", 14));
      main.appendChild(marker);
    }
    // Standard-socket spec 2026-10-25 §7: a session of the default socket
    // carries "tmux".
    if (socketOf(session) === "default") main.appendChild(tmuxMark());
    main.appendChild(sessionLabel(session.name));
    if (tile && position !== null) main.appendChild(buildTileNumber(position + 1, state.focusedTile === tile.id));
    const time = document.createElement("span");
    time.className = "row-lane-time";
    time.textContent = formatWaitTime(now - since);
    main.appendChild(time);
    row.appendChild(main);

    const detail = document.createElement("span");
    detail.className = "row-lane-detail";
    if (host) {
      const onHost = document.createElement("span");
      onHost.className = "row-lane-host";
      onHost.textContent = host.label;
      detail.appendChild(onHost);
    }
    if (kind === "waiting" && session.statusReason) {
      const reason = document.createElement("span");
      reason.className = "row-lane-reason";
      reason.textContent = waitingReason(session.statusReason);
      detail.appendChild(reason);
    }
    if (detail.childElementCount) row.appendChild(detail);

    row.addEventListener("click", (event) => {
      // A host edit can reuse the saved ID for a different endpoint.
      if (disposed || !host || !state.hosts.includes(host) || !host.sessions.includes(session)) return;
      opts.onOpenSession(session.hostId, session.name, openOptions(event.ctrlKey, session));
    });
    return row;
  }

  function buildHead(kind: Group, sessions: Session[]): HTMLElement {
    const head = document.createElement(kind === "waiting" ? "button" : "div");
    if (head instanceof HTMLButtonElement) {
      head.type = "button";
      head.dataset.focusKey = "lane:next";
      head.dataset.ownerHostId = sessions[0].hostId;
      head.title = titleWithShortcut(t("lane.shortcut"), "session.nextWaiting");
      // ARIA uses the KeyboardEvent modifier name, the tooltip uses Ctrl.
      head.setAttribute("aria-keyshortcuts", DEFAULT_KEYMAP["session.nextWaiting"].replace("Ctrl+", "Control+"));
      head.addEventListener("click", () => {
        if (!disposed) opts.onNextWaiting();
      });
    }
    head.className = kind === "finished" ? "sb-lane-head sb-lane-head--finished" : "sb-lane-head";
    const shape = document.createElement("span");
    shape.className = "icon-box icon-box--sm";
    shape.setAttribute("aria-hidden", "true");
    const title = document.createElement("span");
    title.className = "sb-lane-title";
    // The count as a badge of its own (status display spec 2026-11-14 §4).
    const count = document.createElement("span");
    count.className = "sb-lane-count";
    count.textContent = String(sessions.length);
    head.append(shape, title, count);
    if (kind === "waiting") {
      const diamond = document.createElement("span");
      diamond.className = "ag ag-waiting";
      shape.appendChild(diamond);
      title.textContent = t("lane.heading");
      const next = document.createElement("span");
      next.className = "sb-lane-next";
      const label = document.createElement("span");
      label.textContent = t("lane.next");
      next.append(label, icon("chevron-right", 14));
      head.appendChild(next);
      return head;
    }
    // No check mark: Idle after Busy also follows an error or an interrupt.
    shape.appendChild(icon("inbox", 14));
    title.textContent = t("lane.finished.heading");
    title.title = t("lane.finished.title");
    // Without it only opening a session would take it off the list, and
    // opening adds a tile. An entry of the list like the rows, for the arrow
    // keys.
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "ab-row sb-lane-clear";
    clear.tabIndex = -1;
    clear.dataset.focusKey = "lane:clear:finished";
    clear.dataset.ownerHostId = sessions[0].hostId;
    clear.title = t("lane.finished.clearTitle");
    clear.textContent = t("lane.finished.clear");
    clear.addEventListener("click", () => {
      if (!disposed) opts.onClearFinished();
    });
    head.appendChild(clear);
    return head;
  }

  /** Keep the heading and disclosure available even when waiting sessions
   * occupy every slot in the collapsed list. */
  function buildGroup(kind: Group, sessions: Session[], room: number, now: number): HTMLElement {
    const group = document.createElement("div");
    group.className = "sb-lane-group";
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", t(kind === "finished" ? "lane.finished.label" : "lane.label"));
    const head = buildHead(kind, sessions);
    if (kind === "waiting") {
      // An opaque backing keeps scrolling text out of the tinted header.
      const pin = document.createElement("div");
      pin.className = "sb-lane-pin";
      pin.appendChild(head);
      group.appendChild(pin);
    } else {
      group.appendChild(head);
    }
    const shown = expanded[kind] ? sessions : sessions.slice(0, room);
    for (const session of shown) group.appendChild(buildRow(kind, session, now));
    if (sessions.length > room) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "ab-row row-lane-more";
      more.tabIndex = -1;
      more.dataset.focusKey = kind === "finished" ? "lane:more:finished" : "lane:more:toggle";
      // As for the rows: the host of the first row (`owningHostId`).
      more.dataset.ownerHostId = sessions[0].hostId;
      more.setAttribute("aria-expanded", String(expanded[kind]));
      more.append(
        expanded[kind] ? t("lane.showFewer") : t("lane.showAll", { count: String(sessions.length) }),
        icon(expanded[kind] ? "chevron-up" : "chevron-down", 14),
      );
      more.addEventListener("click", () => {
        if (disposed) return;
        expanded[kind] = !expanded[kind];
        opts.requestRender();
      });
      group.appendChild(more);
    }
    return group;
  }

  return {
    build(focusInLane) {
      if (disposed) return null;
      // The sidebar rebuilds and then brings the focus back; it knows before
      // whether the focus was in the lane (`data-focus-key` starting with
      // "lane:").
      if (focusInLane) {
        focusInside = true;
        hold();
        // If the session of the focused row leaves the lane, the sidebar
        // finds no row. The focus then goes to the session's host row, whose
        // `focusin` ends the hold; if that row is gone too, the focus lands
        // outside the list or on <body>, with no `focusin` or `focusout` in
        // it. For that case the same check as in `onFocusOut` runs here, or
        // the order would stay fixed until the next `focusin` in the list.
        window.setTimeout(() => {
          if (disposed) return;
          focusInside = inLane(document.activeElement);
          release();
        }, 0);
      }
      const now = Date.now();
      // Held: known sessions in their order, new ones after them. A session
      // that no longer waits, or that someone looked at, drops out.
      const rank = held === null ? null : new Map(held.map((key, i) => [key, i]));
      const inOrder = (sessions: Session[]): Session[] =>
        rank === null
          ? sessions
          : [...sessions].sort(
              (a, b) => (rank.get(keyOf(a)) ?? Number.MAX_SAFE_INTEGER) - (rank.get(keyOf(b)) ?? Number.MAX_SAFE_INTEGER),
            );
      const waiting = inOrder(waitingByAge(state.hosts, opts.isCurrent, opts.waitingSince, now));
      const finished = inOrder(finishedSessions(state.hosts, opts.isCurrent, opts.finishedSince));
      lastOrder = [...waiting, ...finished].map(keyOf);
      if (held !== null) held = lastOrder;
      setTick(lastOrder.length > 0);
      if (waiting.length <= LANE_VISIBLE_ROWS) expanded.waiting = false;
      const room = Math.max(0, LANE_VISIBLE_ROWS - waiting.length, held === null ? 0 : finishedRows);
      if (finished.length <= room) expanded.finished = false;
      if (lastOrder.length === 0) return null;
      finishedRows = Math.min(room, finished.length);

      const lane = document.createElement("div");
      lane.className = "sb-lane";
      if (waiting.length > 0) lane.appendChild(buildGroup("waiting", waiting, LANE_VISIBLE_ROWS, now));
      if (finished.length > 0) lane.appendChild(buildGroup("finished", finished, room, now));
      return lane;
    },
    dispose() {
      disposed = true;
      setTick(false);
      list.removeEventListener("pointerover", onPointerOver);
      list.removeEventListener("pointerleave", onPointerLeave);
      list.removeEventListener("focusin", onFocusIn);
      list.removeEventListener("focusout", onFocusOut);
    },
  };
}

/** Keep the number visible when names like build-worker-1 and build-worker-2
 * share a prefix longer than the available width. Preserve the full text for
 * assistive technology, first-letter navigation and copying. */
export function sessionLabel(name: string): HTMLElement {
  const label = document.createElement("span");
  label.className = "row-label";
  const suffix = /[-_]\d{1,6}$/.exec(name);
  if (!suffix || suffix.index === 0) {
    label.textContent = name;
    return label;
  }
  const stem = document.createElement("span");
  stem.className = "row-name-stem";
  stem.textContent = name.slice(0, suffix.index);
  const number = document.createElement("span");
  number.className = "row-name-suffix";
  number.textContent = suffix[0];
  label.append(stem, number);
  return label;
}

/** The options of a choice: `socket` only for the default socket. A session
 * of the app's own socket leaves it out, and the `onOpenSession` handler
 * (`main.ts`) reads a missing `socket` as the app socket. */
export function openOptions(
  replace: boolean,
  session: Pick<Session, "socket">,
): { replace: boolean; socket?: SessionSocket } {
  return socketOf(session) === "default" ? { replace, socket: "default" } : { replace };
}

/** The mark of a session of the default socket in the lane and in quick open
 * (standard-socket spec 2026-10-25 §7). */
export function tmuxMark(): HTMLElement {
  const mark = document.createElement("span");
  mark.className = "tmux-mark";
  mark.textContent = t("tile.tmux");
  mark.title = t("tile.tmux.title");
  return mark;
}
