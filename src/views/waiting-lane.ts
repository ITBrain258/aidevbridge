// The waiting lane (spec 2026-10-19 §7): at the very top of the sidebar's
// list, the waiting sessions, oldest first. Derived from the state -- it
// never opens a tile by itself; a click opens and a Ctrl+click replaces as
// spec 2026-10-19 §5.1 and §5.2 describe. While the pointer or the focus is
// in the lane, its order stays fixed (as in quick open: nothing reorders
// under the pointer).
//
// The sidebar rebuilds its list on every notification, so the lane is a
// builder (`build`) with its own memory of the order, the expanded state and
// the minute tick of the waiting time.

import { sessionKeyOf, socketOf, type AppState, type Session, type SessionSocket } from "../state/app-state";
import { waitingByAge, waitingKey, type StatusCurrent } from "../state/attention";
import { DEFAULT_KEYMAP } from "../keymap";
import { hostInitials } from "./initials";
import { buildTileNumber } from "./tile-number";
import { t } from "../i18n/t";

/** At most this many rows before "+n more" (spec 2026-10-19 §7). */
export const LANE_VISIBLE_ROWS = 5;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** "now" under a minute, "12m" under an hour, else "2h" (spec 2026-10-19
 * §7). */
export function formatWaitTime(ms: number): string {
  if (ms < MINUTE_MS) return t("lane.wait.now");
  if (ms < HOUR_MS) return t("lane.wait.minutes", { count: String(Math.floor(ms / MINUTE_MS)) });
  return t("lane.wait.hours", { count: String(Math.floor(ms / HOUR_MS)) });
}

export interface WaitingLaneOptions {
  state: AppState;
  isCurrent: StatusCurrent;
  /** The start of the waiting episode per `waitingKey`, `undefined` without
   * one. */
  waitingSince(key: string): number | undefined;
  /** `socket` only for a session of the default socket (standard-socket spec
   * 2026-10-25 §7). */
  onOpenSession(hostId: string, name: string, options: { replace: boolean; socket?: SessionSocket }): void;
  /** The list has to be rebuilt: the minute tick, the end of a hold,
   * expanding and collapsing. */
  requestRender(): void;
}

export interface WaitingLane {
  /** The lane for this render, `null` when nobody is waiting.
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
  let expanded = false;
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

  function buildRow(session: Session, now: number): HTMLElement {
    const host = state.hosts.find((candidate) => candidate.id === session.hostId);
    const key = keyOf(session);
    const row = document.createElement("button");
    row.type = "button";
    row.className = "ab-row row-lane";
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
    const position = tile ? state.tilePosition(tile.id) : null;
    row.title = t(tile ? "sidebar.session.hintOpen" : "sidebar.session.hintClosed");

    // No diamond of its own: every row of the lane is waiting, and the
    // diamond sits in the head of the card (status display spec 2026-11-14
    // §4).
    const main = document.createElement("span");
    main.className = "row-lane-main";
    const avatar = document.createElement("span");
    avatar.className = "sb-avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.textContent = host ? hostInitials(host.label, host.hostname) : "";
    main.appendChild(avatar);
    // Standard-socket spec 2026-10-25 §7: a session of the default socket
    // carries "tmux".
    if (socketOf(session) === "default") main.appendChild(tmuxMark());
    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = session.name;
    main.appendChild(label);
    if (tile && position !== null) main.appendChild(buildTileNumber(position + 1, state.focusedTile === tile.id));
    const time = document.createElement("span");
    time.className = "row-lane-time";
    time.textContent = formatWaitTime(now - (opts.waitingSince(waitingKey(session)) ?? now));
    main.appendChild(time);
    row.appendChild(main);

    if (session.statusReason) {
      const reason = document.createElement("span");
      reason.className = "row-lane-reason";
      reason.textContent = session.statusReason;
      row.appendChild(reason);
    }

    row.addEventListener("click", (event) => {
      if (!disposed) opts.onOpenSession(session.hostId, session.name, openOptions(event.ctrlKey, session));
    });
    return row;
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
        // If the session of the focused row is no longer waiting, the sidebar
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
      let sessions = waitingByAge(state.hosts, opts.isCurrent, opts.waitingSince, now);
      if (held !== null) {
        // Held: known sessions in their order, newly waiting ones after them.
        // A session that no longer waits drops out -- the lane shows waiting
        // sessions only.
        const rank = new Map(held.map((key, i) => [key, i]));
        sessions = [...sessions].sort(
          (a, b) => (rank.get(keyOf(a)) ?? Number.MAX_SAFE_INTEGER) - (rank.get(keyOf(b)) ?? Number.MAX_SAFE_INTEGER),
        );
      }
      lastOrder = sessions.map(keyOf);
      if (held !== null) held = lastOrder;
      setTick(sessions.length > 0);
      if (sessions.length === 0) {
        expanded = false;
        return null;
      }

      const lane = document.createElement("div");
      lane.className = "sb-lane";
      lane.setAttribute("role", "group");
      lane.setAttribute("aria-label", t("lane.label"));

      const head = document.createElement("div");
      head.className = "sb-lane-head";
      const headShape = document.createElement("span");
      headShape.className = "icon-box icon-box--sm";
      headShape.setAttribute("aria-hidden", "true");
      const diamond = document.createElement("span");
      diamond.className = "ag ag-waiting";
      headShape.appendChild(diamond);
      const title = document.createElement("span");
      title.className = "sb-lane-title";
      title.textContent = t("lane.heading");
      // The count as a badge of its own (status display spec 2026-11-14 §4).
      const count = document.createElement("span");
      count.className = "sb-lane-count";
      count.textContent = String(sessions.length);
      const shortcut = document.createElement("kbd");
      shortcut.textContent = DEFAULT_KEYMAP["session.nextWaiting"];
      shortcut.title = t("lane.shortcut");
      head.append(headShape, title, count, shortcut);
      lane.appendChild(head);

      const shown = expanded ? sessions : sessions.slice(0, LANE_VISIBLE_ROWS);
      for (const session of shown) lane.appendChild(buildRow(session, now));

      if (sessions.length > LANE_VISIBLE_ROWS) {
        const more = document.createElement("button");
        more.type = "button";
        more.className = "ab-row row-lane-more";
        more.tabIndex = -1;
        more.dataset.focusKey = "lane:more:toggle";
        // As for the rows: the host of the first row shown (`owningHostId`).
        more.dataset.ownerHostId = shown[0].hostId;
        more.setAttribute("aria-expanded", String(expanded));
        more.textContent = expanded
          ? t("lane.less")
          : t("lane.more", { count: String(sessions.length - LANE_VISIBLE_ROWS) });
        more.addEventListener("click", () => {
          if (disposed) return;
          expanded = !expanded;
          opts.requestRender();
        });
        lane.appendChild(more);
      }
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
