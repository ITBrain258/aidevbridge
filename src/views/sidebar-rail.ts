// The icon rail of the collapsed sidebar (sidebar spec 2026-11-14 §2.2): a
// narrow strip in its place. At the top the count of waiting sessions and the
// count of finished ones, below them each host's initials square with its state, at the bottom settings, the
// brand and the expand button. It only shows and leads back: a click on a
// host expands the sidebar and puts the focus on that host's row. Connecting,
// sessions and notices stay in the sidebar.
//
// `main.ts` mounts it after `#sidebar`, as a separate child of `#app`, and
// switches it with `setHidden`. It is not shown when the sidebar is collapsed
// with the setting "Icon rail when collapsed" off, nor in the compact view.
//
// Unlike the sidebar, it rebuilds nothing on a notification: every host
// keeps its button, and only text and attributes change. A button that left
// the document between press and release would get no click in Chromium
// (measured, see sidebar spec 2026-11-14 §2.2 and `requestRender` in
// sidebar.ts); here none leaves as long as its host exists.
import { socketOf, type AppState, type Host } from "../state/app-state";
import { finishedSessions, waitingSessions } from "../state/attention";
import { icon, type IconName } from "../icons";
import { t } from "../i18n/t";
import type { KeymapAction } from "../keymap";
import { buildBrandMark } from "./brand-mark";
import { hostIndicator } from "./host-indicator";
import { hostInitials } from "./initials";
import type { SettingsSectionId } from "./settings-dialog";
import { titleWithShortcut } from "./shortcut-title";

export interface SidebarRailOptions {
  /** Expands the sidebar (the same path as Ctrl+Shift+B). */
  onExpand: () => void;
  /** Expands the sidebar and shows this host there. */
  onShowHost: (hostId: string) => void;
  /** Jumps to the next waiting session (Ctrl+Shift+A). */
  onNextWaiting: () => void;
  /** When each finished session was first seen Idle, as for the sidebar.
   * Without it no session counts as finished. */
  finishedSince?: (key: string) => number | undefined;
  /** Expands the sidebar and shows the finished sessions there. */
  onShowFinished?: () => void;
  onOpenSettings: (section?: SettingsSectionId) => void;
}

export interface SidebarRailHandle {
  /** While hidden, the rail does not redraw; when shown, it catches up. */
  setHidden(hidden: boolean): void;
  /** Puts the focus on the expand button; `false` while the rail is
   * hidden. */
  focusExpand(): boolean;
  /** Is `node` in the rail? For callers that need to know whether the focus
   * disappears with it. */
  contains(node: Node | null): boolean;
  dispose(): void;
}

interface HostEntry {
  button: HTMLButtonElement;
  avatar: HTMLSpanElement;
  shape: HTMLSpanElement;
  flag: HTMLSpanElement;
  text: HTMLSpanElement;
}

/** Writes only what changed: the rail hears every state notification, and
 * most of them do not concern it. */
function setText(node: HTMLElement, value: string): void {
  if (node.textContent !== value) node.textContent = value;
}

function setAttr(node: HTMLElement, name: string, value: string | null): void {
  if (value === null) {
    if (node.hasAttribute(name)) node.removeAttribute(name);
  } else if (node.getAttribute(name) !== value) {
    node.setAttribute(name, value);
  }
}

/** An icon button of the rail: the glyph, and the name in `title` (with the
 * shortcut, if there is one) and as visually hidden text (UI v2 spec
 * §13.2). */
function railButton(
  iconName: IconName,
  label: string,
  action: KeymapAction | null,
  onClick: () => void,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "sb-rail-btn";
  button.title = action ? titleWithShortcut(label, action) : label;
  button.appendChild(icon(iconName));
  const text = document.createElement("span");
  text.className = "ab-visually-hidden";
  text.textContent = label;
  button.appendChild(text);
  button.addEventListener("click", onClick);
  return button;
}

/** Inserts the rail after `after` (in the app `#sidebar`), into the same
 * parent. It starts hidden. */
export function mountSidebarRail(after: HTMLElement, state: AppState, opts: SidebarRailOptions): SidebarRailHandle {
  let disposed = false;
  let hidden = true;
  /** The rail does not show the current state: it has not drawn yet, or a
   * notification came while it was hidden. */
  let stale = true;

  const root = document.createElement("div");
  root.className = "sb-rail";
  root.hidden = true;
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", t("rail.label"));

  // The count of waiting sessions: diamond and number as in the Waiting pill,
  // and the word as visually hidden text. Without waiting sessions it is
  // hidden.
  const waitingButton = document.createElement("button");
  waitingButton.type = "button";
  waitingButton.className = "sb-rail-waiting";
  waitingButton.hidden = true;
  const waitingShape = document.createElement("span");
  waitingShape.className = "icon-box icon-box--sm";
  waitingShape.setAttribute("aria-hidden", "true");
  const diamond = document.createElement("span");
  diamond.className = "ag ag-waiting";
  waitingShape.appendChild(diamond);
  const waitingCount = document.createElement("span");
  waitingCount.className = "sb-rail-count";
  waitingCount.setAttribute("aria-hidden", "true");
  const waitingText = document.createElement("span");
  waitingText.className = "ab-visually-hidden";
  waitingButton.append(waitingShape, waitingCount, waitingText);
  waitingButton.addEventListener("click", () => {
    if (!disposed) opts.onNextWaiting();
  });

  // The count of finished sessions, built the same way. It does not open one:
  // nothing waits for an answer there, and the list says which they are.
  const finishedButton = document.createElement("button");
  finishedButton.type = "button";
  finishedButton.className = "sb-rail-finished";
  finishedButton.hidden = true;
  const finishedCount = document.createElement("span");
  finishedCount.className = "sb-rail-count";
  finishedCount.setAttribute("aria-hidden", "true");
  const finishedText = document.createElement("span");
  finishedText.className = "ab-visually-hidden";
  finishedButton.append(icon("inbox", 14), finishedCount, finishedText);
  finishedButton.addEventListener("click", () => {
    if (!disposed) opts.onShowFinished?.();
  });

  const hostsEl = document.createElement("div");
  hostsEl.className = "sb-rail-hosts";

  const bottom = document.createElement("div");
  bottom.className = "sb-rail-bottom";
  const settingsButton = railButton("settings", t("sidebar.settings"), "settings.open", () => {
    if (!disposed) opts.onOpenSettings();
  });
  const brandButton = document.createElement("button");
  brandButton.type = "button";
  brandButton.className = "sb-rail-btn";
  brandButton.title = t("sidebar.about");
  const brandText = document.createElement("span");
  brandText.className = "ab-visually-hidden";
  brandText.textContent = t("sidebar.about");
  brandButton.append(buildBrandMark(), brandText);
  brandButton.addEventListener("click", () => {
    if (!disposed) opts.onOpenSettings("about");
  });
  const expandButton = railButton("panel-left-open", t("rail.expand"), "sidebar.toggle", () => {
    if (!disposed) opts.onExpand();
  });
  expandButton.classList.add("sb-rail-expand");
  bottom.append(settingsButton, brandButton, expandButton);

  root.append(waitingButton, finishedButton, hostsEl, bottom);
  after.insertAdjacentElement("afterend", root);

  const entries = new Map<string, HostEntry>();

  function buildEntry(hostId: string): HostEntry {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "sb-rail-host";
    button.dataset.hostId = hostId;
    const avatar = document.createElement("span");
    avatar.className = "sb-avatar";
    avatar.setAttribute("aria-hidden", "true");
    // The state as a shape on the corner of the square, on a circle in the
    // rail's surface colour that sets it off from the square.
    const badge = document.createElement("span");
    badge.className = "sb-rail-state";
    badge.setAttribute("aria-hidden", "true");
    const shape = document.createElement("span");
    badge.appendChild(shape);
    const flag = document.createElement("span");
    flag.className = "sb-rail-flag";
    flag.setAttribute("aria-hidden", "true");
    flag.hidden = true;
    const flagShape = document.createElement("span");
    flagShape.className = "ag ag-waiting";
    flag.appendChild(flagShape);
    // The badge shows shape and fill; the word is here as text and in the
    // tooltip, never the colour alone (design system §8.4).
    const text = document.createElement("span");
    text.className = "ab-visually-hidden";
    button.append(avatar, badge, flag, text);
    button.addEventListener("click", () => {
      if (!disposed) opts.onShowHost(hostId);
    });
    return { button, avatar, shape, flag, text };
  }

  /** Returns how many sessions of this host are waiting. */
  function updateEntry(entry: HostEntry, host: Host, focusedHostId: string | null): number {
    setText(entry.avatar, hostInitials(host.label, host.hostname));
    // UX spec §5.4: while the app reconnects the host by itself, the word
    // says "Reconnecting…".
    const reconnecting = host.state !== "connected" && state.isHostReconnecting(host.id);
    const { shown, cls, label } = hostIndicator(host.state, reconnecting, true);
    setAttr(entry.shape, "class", cls);
    setAttr(entry.button, "data-state", shown);
    const waiting = waitingSessions([host], (h, s) => state.isSessionStatusCurrent(h.id, s.name, socketOf(s))).length;
    entry.flag.hidden = waiting === 0;
    const count = host.sessions.length;
    const detail =
      waiting > 0
        ? t("sidebar.host.waitingCount", { count: String(waiting) })
        : count === 1
          ? t("sidebar.host.sessionCountOne")
          : count > 1
            ? t("sidebar.host.sessionCount", { count: String(count) })
            : null;
    const stateWord = reconnecting ? t("sidebar.state.reconnecting") : label;
    const name =
      detail === null
        ? t("rail.host", { host: host.label, state: stateWord })
        : t("rail.hostDetail", { host: host.label, state: stateWord, detail });
    setText(entry.text, name);
    setAttr(entry.button, "title", name);
    // The host of the focused tile, as the list marks the session row of the
    // focused tile.
    setAttr(entry.button, "aria-current", host.id === focusedHostId ? "true" : null);
    return waiting;
  }

  function render(): void {
    if (disposed) return;
    if (hidden) {
      stale = true;
      return;
    }
    stale = false;

    // The buttons of removed hosts go first: if one were still at the front,
    // the loop below would move every button after it.
    const known = new Set(state.hosts.map((host) => host.id));
    for (const [hostId, entry] of entries) {
      if (known.has(hostId)) continue;
      entry.button.remove();
      entries.delete(hostId);
    }

    const focusedHostId = state.hostIdOfTile(state.focusedTile);
    let waiting = 0;
    let previous: Element | null = null;
    for (const host of state.hosts) {
      let entry = entries.get(host.id);
      if (!entry) {
        entry = buildEntry(host.id);
        entries.set(host.id, entry);
      }
      waiting += updateEntry(entry, host, focusedHostId);
      // Move a button only when the order is wrong: a button already in its
      // place stays in the document (see the comment at the top).
      const expected: Element | null = previous ? previous.nextElementSibling : hostsEl.firstElementChild;
      if (expected !== entry.button) hostsEl.insertBefore(entry.button, expected);
      previous = entry.button;
    }

    // The count is the sum over the hosts. If it disappears while it has the
    // focus, the focus goes to the expand button: a hidden button cannot keep
    // the focus, which would otherwise leave the rail.
    if (waiting === 0 && document.activeElement === waitingButton) expandButton.focus();
    waitingButton.hidden = waiting === 0;
    if (waiting > 0) {
      const label = t("attention.waiting", { count: String(waiting) });
      setText(waitingCount, String(waiting));
      setText(waitingText, label);
      setAttr(waitingButton, "title", titleWithShortcut(label, "session.nextWaiting"));
    }

    const finished = finishedSessions(
      state.hosts,
      (h, s) => state.isSessionStatusCurrent(h.id, s.name, socketOf(s)),
      (key) => opts.finishedSince?.(key),
    ).length;
    if (finished === 0 && document.activeElement === finishedButton) expandButton.focus();
    finishedButton.hidden = finished === 0;
    if (finished > 0) {
      const label = t("attention.finished", { count: String(finished) });
      setText(finishedCount, String(finished));
      setText(finishedText, label);
      setAttr(finishedButton, "title", label);
    }
  }

  const unsubscribe = state.subscribe(render);

  return {
    setHidden(next) {
      if (disposed) return;
      hidden = next;
      root.hidden = next;
      if (!next && stale) render();
    },
    focusExpand() {
      if (disposed || hidden) return false;
      expandButton.focus();
      return true;
    },
    contains(node) {
      return node !== null && root.contains(node);
    },
    dispose() {
      disposed = true;
      unsubscribe();
      root.remove();
    },
  };
}
