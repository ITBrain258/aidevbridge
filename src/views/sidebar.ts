// The sidebar: a tree of hosts and their sessions, the main navigation of the
// UI.
//
// It redraws in full on EVERY `state.subscribe` notification
// (`list.replaceChildren()` and a rebuild) and keeps no copy of the tree:
// `state.hosts` stays the only source. Expanding and collapsing a host goes
// through `AppState` too (`setHostExpanded`): the workspace stores the
// expanded hosts (UX spec §7.1), and the redraw comes from the same
// notification as for any other change. During a press in the list such a
// redraw waits until after the click (`requestRender`): Chromium sends no
// click when the pressed element leaves the document before the release.
//
// The basic structure and the class names come from
// docs/specs/2026-07-27-agent-management-shell-mockup.html, with ONE
// deliberate difference: the host notice uses `<button>` where the mockup has
// `<a>` for "Retry" and "Copy diagnostics". A link without `href` is no tab
// stop and does not react to Enter or Space, and everything here has to work
// by keyboard. The buttons carry the class `host-notice-link`, which the
// tests look for and which gives the text buttons their hover underline
// (styles.css).

import { AppState, isOpenable, sessionKeyOf, socketOf, type Host, type NewSessionBlock, type Session, type SessionSocket } from "../state/app-state";
import { waitingSessions } from "../state/attention";
import { computeMenuPosition } from "./menu-position";
import { buildCredentialField, type CredentialField } from "./credential-field";
import { hostIndicator } from "./host-indicator";
import { mountHostForm, storedAuthChoice, type AuthChoice, type HostFormHandle } from "./host-form";
import { hostInitials } from "./initials";
import { appVersion, appVersionLine } from "../version";
import { icon, type IconName } from "../icons";
import { buildBrandMark } from "./brand-mark";
import type { SettingsSectionId } from "./settings-dialog";
import { titleWithShortcut } from "./shortcut-title";
import { agentStatusView, buildStatusPill } from "./status-pill";
import { buildTileNumber } from "./tile-number";
import { createWaitingLane, openOptions } from "./waiting-lane";
import { t, type TranslationKey } from "../i18n/t";
import { isAndroid } from "../platform";

/** The tooltip of a blocked "New session" button (`AppState.newSessionBlock`). */
const NEW_SESSION_BLOCKED_TITLE: Record<NewSessionBlock, TranslationKey> = {
  shell_stdout: "sidebar.action.newSessionShellOutput",
  windows_host: "sidebar.action.newSessionWindowsHost",
};

/** The sentence of a failed session list per error code; any other code gets
 * `sidebar.sessions.loadFailed`. A shell that writes into the answers has its
 * own sentence, because "Retry" only helps once its startup file is cleaned
 * up: `shell_stdout` is text on standard output, `shell_output` messages on
 * standard error or only empty lines (`commands/inventory.rs::VersionAnswer`).
 * `windows_host` names a Windows host whose list reached the tmux paths
 * (host platforms spec 2026-12-12 §4.3). */
const SESSION_LIST_MESSAGES: Partial<Record<string, TranslationKey>> = {
  shell_stdout: "sidebar.sessions.shellOutput",
  shell_output: "sidebar.sessions.shellMessages",
  windows_host: "sidebar.sessions.windowsHost",
};

/** The server and session that a "Kill" question means. Without a binding
 * all fields are `null`, and only the name is left. */
export interface KillTarget {
  sessionId: number | null;
  serverPid: number | null;
  serverStartTime: number | null;
}

export function killTargetOf(session: Session): KillTarget {
  return {
    sessionId: session.sessionId ?? null,
    serverPid: session.serverPid ?? null,
    serverStartTime: session.serverStartTime ?? null,
  };
}

/** False only when a field is known on both sides and differs. A list that
 * could not read the binding of a row gives `null` there; that does not point
 * to another session. */
export function maySameSession(a: KillTarget, b: KillTarget): boolean {
  return (["sessionId", "serverPid", "serverStartTime"] as const).every(
    (field) => a[field] === null || b[field] === null || a[field] === b[field],
  );
}

export interface SidebarOptions {
  /** `secret.passphrase` or `secret.password` is set when the user filled in
   * that field in the notice of a failed host (see `buildHostNotice`).
   * Whether a field is offered depends on `host.errorCode` (only after a
   * sign-in error), which one on `host.authKind` (MVP spec §4.8). Without
   * input `secret` stays `undefined`, as with the toggle button
   * (`buildConnectToggle`). Kept in memory only, never in `settings.toml`. */
  onConnectHost: (hostId: string, secret?: { passphrase?: string; password?: string }) => void;
  onDisconnectHost: (hostId: string) => void;
  onEditHost: (hostId: string) => void;
  onRemoveHost: (hostId: string) => void | Promise<void>;
  /** "Remove old key" in the notice of a host refused for a changed host key
   * (`host_key_changed`, design 2026-12-19 §6), after its confirmation bar.
   * Desktop only; without it the notice offers no such button. */
  onForgetHostKey?: (hostId: string) => void | Promise<void>;
  onReloadSessions: (hostId: string) => void;
  onRepairControl?: (hostId: string, auth: AuthChoice) => void;
  onCancelControlRepair?: (hostId: string) => void;
  onNewSession: (hostId: string) => void;
  /** A click on a session opens it; with Ctrl it replaces the focused tile
   * (spec 2026-10-19 §5.1 and §5.2). */
  onOpenSession: (hostId: string, name: string, options: { replace: boolean; socket?: SessionSocket }) => void;
  /** Like every callback about a session, with its socket (standard-socket
   * spec 2026-10-25 §5). */
  onCloseSession: (hostId: string, name: string, socket: SessionSocket) => void;
  /** Ends the tmux session on the host: the session itself and everything
   * running in it. On purpose NOT the same as `onCloseSession`, which only
   * closes the view and leaves the session running. This file calls it only
   * after a confirmation. */
  onKillSession: (hostId: string, name: string, socket: SessionSocket, target: KillTarget) => void;
  onAddHost: () => void;
  /** The gear in the head opens the settings dialog (UI v2 spec §7.2,
   * `main.ts`). The brand in the foot opens it on About (sidebar spec
   * 2026-11-14 §3). */
  onOpenSettings: (section?: SettingsSectionId) => void;
  /** The button in the foot collapses the sidebar (sidebar spec 2026-11-14
   * §2.1); `main.ts` takes the same path as Ctrl+Shift+B. */
  onCollapse: () => void;
  /** When the waiting episode of each `waitingKey` began (spec 2026-10-19 §7;
   * `views/announcements.ts` keeps them). Without it every waiting session
   * counts as "now". */
  waitingSince?: (key: string) => number | undefined;
  /** When each finished session was first seen Idle (spec 2026-12-22 §2), kept
   * in the same place. Without it no session counts as finished. */
  finishedSince?: (key: string) => number | undefined;
  /** "Clear" in the head of the finished sessions. */
  onClearFinished?: () => void;
}

export interface SidebarHandle {
  dispose(): void;
  /** Closes an open host menu. `main.ts` calls it on every collapse or
   * expand of the sidebar (`setSidebarCollapsed`) and before Ctrl+Shift+E
   * moves the focus into the list. The sidebar cannot notice the collapse
   * itself: the collapse only toggles a class on `#app` and sends no state
   * notification. Idempotent. */
  closeMenu(): void;
  /** Shows the form that repairs the control connection, without taking the
   * focus. `main.ts` calls it when the self-repair ends at
   * `authentication_required` (UX spec §5.3: the form appears as before). */
  openControlRepair(hostId: string): void;
  /** The sidebar's active host, or `null` without hosts. With the focus in
   * the list it is also the host whose toolbar has the tab stop; with the
   * focus elsewhere it can differ from that one. Every host shows its toolbar
   * (status display spec 2026-11-14 §2), so no card is marked as the active
   * one. The answer follows the focus at once, also during a press in the
   * list.
   * Step 3 of the chain that picks the target host of Ctrl+Shift+N (UX spec
   * §7.9). */
  activeHostId(): string | null;
}

/** A stable identifier of ONE control that survives a redraw. `render()`
 * rebuilds the whole tree on every notification; the focused element leaves
 * the DOM, and the focus falls back to `<body>`. Without the identifier the
 * keyboard user would start again at the top of the document after EVERY
 * action. Through it (a VALUE on purpose, not an element reference, which is
 * dead after `replaceChildren()`) `render()` finds the counterpart in the new
 * tree.
 *
 * It NEVER contains the label: the toggle button says "Connect" or
 * "Disconnect" depending on the state, and the focus has to survive exactly
 * that change (through `setHostState(..., "connecting")`). Hence `toggle`,
 * not `connect`. */
function focusKey(scope: string, id: string, part: string): string {
  return `${scope}:${id}:${part}`;
}

/** The error codes after which a host's notice asks for a secret: a missing
 * or wrong passphrase, a refused or missing password (also from the local
 * check in `main.ts`), and `auth_rejected`, which covers a key or agent the
 * host did not accept, a key or agent the app could not use, and a sign-in
 * method the host does not offer or that needs a second factor
 * (`commands.rs`). After a network, host key or other error no secret
 * helps. */
const SECRET_FAILURE_CODES: ReadonlySet<string> = new Set([
  "passphrase_required",
  "password_required",
  "auth_rejected",
]);

function asksForSecret(host: Host): boolean {
  return host.errorCode != null && SECRET_FAILURE_CODES.has(host.errorCode);
}

/** Appends the shape (the class) AND the label as a text node of its own to
 * `parent`: two channels of the three-channel rule (design system §8.4); the
 * third, the fill, comes with the class itself (see `styles.css`). NEVER the
 * class without this text, or shape and colour would be the only sign of a
 * state, which is exactly what the rule rules out.
 *
 * Several tests in `sidebar.test.ts` fail without this text node, among them
 * the one that checks every state for shape and text. */
function appendIndicator(parent: HTMLElement, indClass: string, label: string): void {
  const ind = document.createElement("span");
  ind.className = indClass;
  parent.appendChild(ind);
  const text = document.createTextNode(label);
  parent.appendChild(text);
}

/** Appends the glyph of an icon button, in the 16 px box and `aria-hidden`;
 * the button itself carries the name. */
function appendIconBox(button: HTMLButtonElement, iconName: IconName): void {
  const box = document.createElement("span");
  box.className = "icon-box";
  box.setAttribute("aria-hidden", "true");
  // The name is also kept in a data attribute, as on the chevron of the host
  // row: the SVG itself carries only paths.
  box.dataset.icon = iconName;
  box.appendChild(icon(iconName));
  button.appendChild(box);
}

/** Labels an icon button: the glyph, and the name in `title` AND as visually
 * hidden text, so that `textContent` and the screen reader still get the
 * label (UI v2 spec §13.2). For the icon buttons of the session row
 * (`buildActionButton`) and "Reload sessions" in the host toolbar
 * (`buildReloadButton`). */
function appendIconLabel(button: HTMLButtonElement, label: string, iconName: IconName): void {
  button.title = label;
  appendIconBox(button, iconName);
  const text = document.createElement("span");
  text.className = "ab-visually-hidden";
  text.textContent = label;
  button.appendChild(text);
}

/** A locked input is a state of its OWN with its own shape (a triangle, not
 * the small dot of an open or a not opened session), not just a coloured
 * variant of "open" (design system §8.4). That is why it wins over
 * `session.open` here: for the user, a session whose channel lost the
 * connection is neither "open" (it takes no more input) nor "not open" (it
 * still has its tile), and a shape of its own says exactly that.
 *
 * The exception (UX spec §5.4): while the app reconnects the host by itself,
 * the row gives no warning. Host row and tile then say "Reconnecting…"
 * quietly, and the open session stays "Open". Only when the series ends
 * without a connection does the warning come back, together with the lock
 * strip. */
function sessionIndicator(session: Session, hostReconnecting = false): { cls: string; label: string } {
  if (session.inputLocked && !hostReconnecting) {
    return { cls: "ind ind-warn", label: t("sidebar.state.inputLocked") };
  }
  // Not open: a sign of its own (`ind-closed`), not the ring of "Offline",
  // which would make a session of a connected host look disconnected. The
  // session only has no tile (status display spec 2026-11-14 §3.3).
  return session.open
    ? { cls: "ind ind-sm ind-on", label: t("sidebar.state.sessionOpen") }
    : { cls: "ind ind-closed", label: t("sidebar.state.sessionClosed") };
}

export function mountSidebar(el: HTMLElement, state: AppState, opts: SidebarOptions): SidebarHandle {
  let disposed = false;
  el.replaceChildren();

  const root = document.createElement("div");
  root.className = "sidebar";

  const head = document.createElement("div");
  head.className = "sb-head";
  const heading = document.createElement("h1");
  heading.textContent = t("sidebar.heading");
  head.appendChild(heading);

  // The Add button sits IN THE HEAD, between heading and gear (UI v2 spec
  // §7.2); the brand is in the foot.
  const addButton = document.createElement("button");
  addButton.type = "button";
  addButton.className = "sb-btn";
  // The plus is an icon, not text: an element of its own, `aria-hidden`, in
  // the icon box (UI v2 spec §13.1 and §13.2), so that it needs neither a
  // translation nor a screen reader announcement; the name is next to
  // it. 14 instead of 16 px: the icon sits in a button of text size `sm`, and
  // a 16 px glyph would visibly stand out over the text.
  const addIcon = document.createElement("span");
  addIcon.className = "icon-box";
  addIcon.setAttribute("aria-hidden", "true");
  addIcon.appendChild(icon("plus", 14));
  addButton.appendChild(addIcon);
  addButton.appendChild(document.createTextNode(t("sidebar.addHost")));
  // Stays "foot": focus keys are contracts of the tests, not place names
  // (UI v2 spec §16.2: the button moved, it was not replaced). It is
  // outside `list`, and `render()` never rebuilds it; the key is set all the
  // same, so that the restore in `render()` needs no special case for "the
  // focus was on an element that was not rebuilt".
  addButton.dataset.focusKey = focusKey("foot", "", "add");
  addButton.addEventListener("click", () => {
    if (!disposed) opts.onAddHost();
  });
  head.appendChild(addButton);

  const settingsButton = document.createElement("button");
  settingsButton.type = "button";
  settingsButton.className = "sb-head-btn";
  // An icon without text, hence `title` AND `aria-label` (design system §9,
  // rule 11; UI v2 spec §13.2). The tooltip names the shortcut from the
  // active table, Ctrl+, by default (UX spec §8.4).
  settingsButton.title = titleWithShortcut(t("sidebar.settings"), "settings.open");
  settingsButton.setAttribute("aria-label", t("sidebar.settings"));
  settingsButton.dataset.focusKey = focusKey("head", "", "settings");
  settingsButton.appendChild(icon("settings"));
  settingsButton.addEventListener("click", () => {
    if (!disposed) opts.onOpenSettings();
  });
  head.appendChild(settingsButton);
  root.appendChild(head);

  const list = document.createElement("div");
  list.className = "sb-list";
  root.appendChild(list);

  /** A redraw came during a press and waits for its end (`requestRender`).
   * Declared up here, before everything that can call `render()`. */
  let renderPending = false;
  let pendingRenderTimer: ReturnType<typeof window.setTimeout> | undefined;

  // The waiting lane sits above the hosts (spec 2026-10-19 §7); `render()`
  // takes it from `lane.build` on every redraw.
  const lane = createWaitingLane(list, {
    state,
    isCurrent: (h, s) => state.isSessionStatusCurrent(h.id, s.name, socketOf(s)),
    waitingSince: (key) => opts.waitingSince?.(key),
    finishedSince: (key) => opts.finishedSince?.(key),
    onClearFinished: () => {
      if (!disposed) opts.onClearFinished?.();
    },
    onOpenSession: (hostId, name, options) => {
      if (!disposed) opts.onOpenSession(hostId, name, options);
    },
    // Through `requestRender`, not `render`: the lane sorts anew as soon as
    // the focus leaves it, so a press on another row would redraw in the
    // middle of the press, and its click would be lost.
    requestRender: () => requestRender(),
  });

  // The foot shows the brand (sidebar spec 2026-11-14 §3): mark, name and
  // version in ONE button that opens the settings on About. The commit is not
  // in the foot; it appears under About and in every text that "Copy
  // diagnostics" copies (`appVersionLine()`). The button is outside `list`
  // and survives every redraw.
  const foot = document.createElement("div");
  foot.className = "sb-foot";
  const brand = document.createElement("button");
  brand.type = "button";
  brand.className = "sb-brand";
  // Only the name and the version number are visible; `title` and
  // `aria-label` say what the button does.
  brand.title = t("sidebar.about");
  brand.setAttribute("aria-label", t("sidebar.aboutVersion", { version: appVersion() }));
  brand.dataset.focusKey = focusKey("foot", "", "brand");
  const brandName = document.createElement("span");
  brandName.className = "sb-brand-name";
  brandName.textContent = t("app.title");
  const version = document.createElement("span");
  version.className = "sb-version";
  version.textContent = appVersion();
  brand.append(buildBrandMark(), brandName, version);
  brand.addEventListener("click", () => {
    if (!disposed) opts.onOpenSettings("about");
  });
  // Collapsing by mouse (sidebar spec 2026-11-14 §2.1), the same path as the
  // shortcut; the button of the icon rail leads back. `styles.css` hides this
  // button in the compact view, where the sidebar is a drawer with its own
  // switch in the top bar, and when the icon rail is turned off, since then
  // no click could bring the sidebar back.
  const collapse = document.createElement("button");
  collapse.type = "button";
  collapse.className = "sb-head-btn sb-collapse";
  collapse.title = titleWithShortcut(t("sidebar.collapse"), "sidebar.toggle");
  collapse.setAttribute("aria-label", t("sidebar.collapse"));
  collapse.dataset.focusKey = focusKey("foot", "", "collapse");
  collapse.appendChild(icon("panel-left-close"));
  collapse.addEventListener("click", () => {
    if (!disposed) opts.onCollapse();
  });
  foot.append(brand, collapse);

  root.appendChild(foot);

  el.appendChild(root);

  // --- The host menu ------------------------------------------------------
  //
  // It is attached to `root`, NOT to `list`: `render()` replaces only the
  // children of `list`, so the menu survives every redraw, and three special
  // cases take care of themselves. Ctrl+Shift+B hides `#sidebar` with
  // `display: none` and the menu with it; `openDialog` makes `#app` inert
  // and so covers it; `dispose()` clears `el` and with it this DOM.
  //
  // Closed means NOT IN THE DOM, not hidden by CSS: `focusableElements`
  // (dialog.ts) skips only elements that are `hidden`, `inert` or disabled,
  // so it would still count the items of a menu hidden by CSS, and one with
  // `tabindex="0"` would be one more tab stop.
  let openMenuHostId: string | null = null;
  let menuEl: HTMLElement | null = null;
  const controlEditors = new Map<string, { runtimeId: string | null; root: HTMLElement; handle: HostFormHandle }>();

  function closeControlEditor(hostId: string): void {
    controlEditors.get(hostId)?.handle.dispose();
    controlEditors.delete(hostId);
  }

  function openControlEditor(host: Host, takeFocus = true): void {
    if (controlEditors.has(host.id)) return;
    const root = document.createElement("div");
    root.className = "control-repair-form";
    const auth = storedAuthChoice(host);
    const handle = mountHostForm(root, {
      mode: "control-repair", existing: [],
      initial: { hostname: host.hostname, user: host.user, port: host.port, auth },
      onSubmit: ({ auth }) => {
        closeControlEditor(host.id);
        render();
        opts.onRepairControl?.(host.id, auth);
      },
    });
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn btn--secondary btn--row";
    cancel.textContent = t("control.cancel");
    cancel.addEventListener("click", () => { closeControlEditor(host.id); render(); });
    root.appendChild(cancel);
    controlEditors.set(host.id, { runtimeId: host.runtimeId, root, handle });
    render();
    if (takeFocus) root.querySelector<HTMLSelectElement>("select")?.focus();
  }

  function menuItems(): HTMLElement[] {
    return menuEl ? Array.from(menuEl.querySelectorAll<HTMLElement>('[role="menuitem"]')) : [];
  }

  /** The only writer of `tabindex="0"` in the menu; the items themselves are
   * always built with `-1`. With two writers of the same attribute the result
   * would depend on the order of the calls, which is easy to get wrong. */
  function applyMenuRoving(index: number, takeFocus: boolean): void {
    const itemList = menuItems();
    itemList.forEach((item, i) => {
      item.tabIndex = i === index ? 0 : -1;
    });
    if (takeFocus) itemList[index]?.focus();
  }

  function moveMenuTo(index: number): void {
    const itemList = menuItems();
    if (itemList.length === 0) return;
    const wrapped = (index + itemList.length) % itemList.length;
    applyMenuRoving(wrapped, true);
  }

  function onMenuKeyDown(event: KeyboardEvent): void {
    if (disposed || !menuEl) return;
    const itemList = menuItems();
    const current = itemList.indexOf(document.activeElement as HTMLElement);
    switch (event.key) {
      case "ArrowDown": event.preventDefault(); moveMenuTo(current + 1); break;
      case "ArrowUp": event.preventDefault(); moveMenuTo(current - 1); break;
      case "Home": event.preventDefault(); moveMenuTo(0); break;
      case "End": event.preventDefault(); moveMenuTo(itemList.length - 1); break;
      case "Escape":
        event.preventDefault();
        // Escape closes only the menu: `onMaximizedEscapeKeydown`
        // (keyboard.ts), which restores a maximized tile, skips an Escape
        // whose default is prevented, and stopping it here keeps it from the
        // bubble-phase listeners on the document as well.
        event.stopPropagation();
        closeMenu();
        break;
      case "Tab":
        // NO preventDefault: Tab should still move the focus on.
        closeMenu();
        break;
    }
  }

  function onDocumentPointerDown(event: MouseEvent): void {
    if (disposed || !menuEl) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    // Checked against BOTH, the menu and the button. Without the second half
    // the click that opens the menu would close it at once: `openMenu`
    // registers this listener SYNCHRONOUSLY, so it still catches the same
    // event when that bubbles on to the document (checked in jsdom and in the
    // browser). Deferring the registration with `queueMicrotask` is no way
    // around it: for a user's click the browser runs the microtasks after
    // each listener, so the deferred listener would still be registered
    // before the click reaches the document. For a click dispatched by
    // script, as in the tests, the
    // microtask runs only after the whole dispatch, so the tests would never
    // run this half of the guard, and a test that clicks outside right after
    // opening, without an `await` in between, would find no listener yet.
    if (target.closest('[role="menu"]') || target.closest(".host-menu-btn")) return;
    closeMenu();
  }

  // A right or middle click produces no `click`, so the listener on `click`
  // never sees it. A right click into the terminal would otherwise leave this
  // menu open next to the terminal's menu (`terminal.ts` keeps the right
  // button away from `auxclick` too). A listener of its own in the CAPTURE
  // phase, because the terminal stops the right button at its element. The
  // left button stays with `click`: its path, with the focus going back to
  // the ⋯ button, does not change.
  function onDocumentAuxPointerDown(event: MouseEvent): void {
    if (event.button !== 0) onDocumentPointerDown(event);
  }

  function onWindowResize(): void {
    if (!disposed) closeMenu();
  }

  function onListScroll(): void {
    if (!disposed) closeMenu();
  }

  function moreButtonFor(hostId: string): HTMLButtonElement | null {
    const wanted = focusKey("host", hostId, "more");
    return (
      Array.from(list.querySelectorAll<HTMLButtonElement>(".host-menu-btn")).find(
        (b) => b.dataset.focusKey === wanted,
      ) ?? null
    );
  }

  function positionMenu(): void {
    if (!menuEl || openMenuHostId === null) return;
    const anchor = moreButtonFor(openMenuHostId);
    if (!anchor) {
      // The host is gone, and a menu without a host is a dead end.
      closeMenu(false);
      return;
    }
    const rect = anchor.getBoundingClientRect();
    const placement = computeMenuPosition(
      { left: rect.left, top: rect.top, bottom: rect.bottom },
      menuEl.getBoundingClientRect().height,
      window.innerHeight,
    );
    menuEl.style.left = `${placement.left}px`;
    menuEl.style.top = `${placement.top}px`;
  }

  function buildMenuItem(label: string, onActivate: () => void, extraClass?: string): HTMLElement {
    // A builder of its own instead of `buildActionButton`: a menu item is not
    // a `.host-action-btn` with another class, it has another role.
    //
    // And WITHOUT `data-focus-key` on purpose: the focus restore in `render()`
    // searches ALL `[data-focus-key]` under `el` and takes the first match, so
    // a menu item with a key could take over a restore meant for a row.
    const item = document.createElement("button");
    item.type = "button";
    item.className = extraClass ? `sb-menu-item ${extraClass}` : "sb-menu-item";
    item.setAttribute("role", "menuitem");
    item.tabIndex = -1;
    item.textContent = label;
    item.addEventListener("click", () => {
      if (disposed) return;
      // FIRST close and give the focus back, THEN act. `openDialog` keeps
      // `document.activeElement` as the place to return to; the other way
      // round it would keep a menu item that is gone by the time the dialog
      // closes.
      closeMenu();
      onActivate();
    });
    return item;
  }

  function openMenu(hostId: string, focusWhich: "first" | "last" = "first"): void {
    if (disposed) return;
    closeMenu(false);
    const host = state.hosts.find((h) => h.id === hostId);
    if (!host) return;

    openMenuHostId = hostId;
    menuEl = document.createElement("div");
    menuEl.className = "sb-menu";
    menuEl.setAttribute("role", "menu");
    // "Reload sessions" is an icon button in the toolbar (`buildReloadButton`,
    // UX spec §7.8), not an item here.
    menuEl.appendChild(
      buildMenuItem(t("sidebar.action.editEllipsis"), () => opts.onEditHost(hostId)),
    );
    const separator = document.createElement("div");
    separator.className = "sb-menu-separator";
    separator.setAttribute("role", "separator");
    menuEl.appendChild(separator);
    menuEl.appendChild(
      buildMenuItem(t("sidebar.action.removeEllipsis"), () => {
        // The ellipsis in the name is a promise: the item asks before it
        // acts. It is kept here: the item opens the confirmation bar, and
        // only that bar's "Remove" button calls `opts.onRemoveHost`.
        pendingRemoveHostId = hostId;
        render();
        // The focus goes to "Cancel", the one exception to the rule that a
        // closing menu gives the focus back to the `⋯` button.
        // `buildMenuItem` moved the focus to that button BEFORE this
        // function runs; without this step it would stay on it, and the
        // question could not be answered by keyboard.
        focusConfirmCancel(hostId);
      }, "sb-menu-item-danger"),
    );
    menuEl.addEventListener("keydown", onMenuKeyDown);
    root.appendChild(menuEl);

    moreButtonFor(hostId)?.setAttribute("aria-expanded", "true");
    positionMenu();
    // `positionMenu()` may have closed the menu already for lack of an
    // anchor. Then there is nothing to register, and the four listeners below
    // would be left behind with no menu.
    if (!menuEl) return;
    applyMenuRoving(focusWhich === "first" ? 0 : menuItems().length - 1, true);

    document.addEventListener("click", onDocumentPointerDown);
    document.addEventListener("mousedown", onDocumentAuxPointerDown, true);
    window.addEventListener("resize", onWindowResize);
    // ON `.sb-list`, not on `window`: `scroll` does not bubble.
    list.addEventListener("scroll", onListScroll);
  }

  function closeMenu(restoreFocus = true): void {
    // BEFORE the guard below: the listeners have to go even when no menu is
    // open (any more). `removeEventListener` for a listener that was never
    // registered does nothing, while a listener left on `window` outlives
    // every cleanup of the DOM.
    document.removeEventListener("click", onDocumentPointerDown);
    document.removeEventListener("mousedown", onDocumentAuxPointerDown, true);
    window.removeEventListener("resize", onWindowResize);
    list.removeEventListener("scroll", onListScroll);
    if (!menuEl) {
      openMenuHostId = null;
      return;
    }
    const hostId = openMenuHostId;
    menuEl.removeEventListener("keydown", onMenuKeyDown);
    menuEl.remove();
    menuEl = null;
    openMenuHostId = null;
    if (hostId === null) return;
    // Through the VALUE, never through an element reference: the button may
    // have been rebuilt in the meantime, `.focus()` on the old node would do
    // nothing, and the focus would end up on <body>.
    const button = moreButtonFor(hostId);
    // FIRST focus, THEN reset the attribute. Every host shows its toolbar
    // (status display spec 2026-11-14 §2), so the button takes the focus in
    // either order; this one makes sure the focus is back before a screen
    // reader announces the collapsed menu.
    if (restoreFocus) button?.focus();
    button?.setAttribute("aria-expanded", "false");
  }

  /** ONE button that switches between "Connect" and "Disconnect" instead of
   * two visible at once: `host.state` decides the action, and no state
   * allows both. */
  function buildConnectToggle(host: Host): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "host-action-btn";
    // ALWAYS `-1`; `applyToolbarRoving` is the only writer of the `0` in the
    // toolbars (the same rule as for the rows).
    button.tabIndex = -1;
    // `toggle`, NOT `connect` or `disconnect` (see `focusKey`): the key has to
    // survive the change of the label.
    button.dataset.focusKey = focusKey("host", host.id, "toggle");
    const connectedOrConnecting = host.state === "connected" || host.state === "connecting";
    button.textContent = connectedOrConnecting
      ? t("sidebar.action.disconnect")
      : t("sidebar.action.connect");
    // While the host is connected, the button has border and text in the
    // colour of "Online" (status display spec 2026-11-14 §2): it lights up in
    // exactly the state in which `hostIndicator` draws the green dot. While
    // connecting it says "Disconnect" already but does not light up yet;
    // "Connect" is a quiet button.
    if (host.state === "connected") button.classList.add("host-action-btn--connected");
    button.addEventListener("click", () => {
      if (disposed) return;
      if (connectedOrConnecting) opts.onDisconnectHost(host.id);
      else opts.onConnectHost(host.id);
    });
    return button;
  }

  /** An icon button of the session row, labelled through `appendIconLabel`.
   * It does NOT carry the class `host-action-btn`: it sits in
   * `.session-acts` and is looked for there. The buttons of the host toolbar
   * come from `buildConnectToggle`, `buildNewSessionButton`,
   * `buildReloadButton` and `buildMoreButton`. */
  function buildActionButton(
    label: string,
    focusKeyValue: string,
    onClick: () => void,
    extraClass: string,
    iconName: IconName,
  ): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.focusKey = focusKeyValue;
    button.className = `${extraClass} btn btn--text btn--row session-icon-btn`;
    appendIconLabel(button, label, iconName);
    button.addEventListener("click", () => {
      if (!disposed) onClick();
    });
    return button;
  }

  /** Visible buttons plus a menu. What is needed in daily use stays visible:
   * the connection toggle, "New session" and "Reload sessions" (UX spec
   * §7.8), the last two as icon buttons. The `⋯` menu has what is used
   * rarely (Edit, Remove).
   *
   * A `<div>` of its own NEXT TO the host row, never inside it: a `<button>`
   * inside a `<button>` is invalid, and the keyboard focus could not reach it
   * properly. */
  function buildHostActions(host: Host): HTMLElement {
    const actions = document.createElement("div");
    actions.className = "host-actions";
    actions.appendChild(buildConnectToggle(host));
    actions.appendChild(buildNewSessionButton(host));
    actions.appendChild(buildReloadButton(host));
    actions.appendChild(buildMoreButton(host));
    return actions;
  }

  /** "New session" is an icon button `plus`: only so do the toggle, "New
   * session", "Reload sessions" and `⋯` fit in one line, from a sidebar of
   * 208 px on (UX spec §7.8). The name is in `aria-label`; the tooltip
   * names the shortcut from the active table (UX spec §8.4), even though
   * Ctrl+Shift+N takes the host of the focused tile first (UX spec §7.9).
   *
   * A new session needs a live connection, so the button is natively
   * `disabled` without one (UI v2 spec §11.2): the refusal belongs on the
   * button, not in an error message behind it. The guards in `main.ts` stay
   * (`onNewSession`, and `createSession` at submit): Ctrl+Shift+N does not go
   * through this button, and the connection can drop between opening the
   * dialog and submitting it. */
  function buildNewSessionButton(host: Host): HTMLButtonElement {
    const label = t("sidebar.action.newSession");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "host-action-btn host-icon-btn";
    // ALWAYS `-1`, see `buildConnectToggle`.
    button.tabIndex = -1;
    button.dataset.focusKey = focusKey("host", host.id, "newSession");
    button.setAttribute("aria-label", label);
    button.title = titleWithShortcut(label, "session.new");
    appendIconBox(button, "plus");
    // A shell that writes text to standard output, or a system the app does
    // not work with yet, blocks a new session (`AppState.newSessionBlock`).
    // The box of the session list says why.
    const block = state.newSessionBlock(host.id);
    if (block) button.title = t(NEW_SESSION_BLOCKED_TITLE[block]);
    button.disabled = host.state !== "connected";
    // On a connected host the block has a reason worth hearing, so the button
    // stays focusable (`aria-disabled` instead of `disabled`, as the stepper
    // in settings-terminal.ts): the arrow keys reach it, and the reason is
    // its description. `title` alone reaches only the pointer.
    const blocked = block !== null && !button.disabled;
    if (blocked) {
      button.setAttribute("aria-disabled", "true");
      const reason = document.createElement("span");
      reason.className = "ab-visually-hidden";
      // `host.id` has no space that could split the ID list (see
      // `buildRemoveConfirm`).
      reason.id = `ab-new-session-reason-${host.id}`;
      reason.textContent = button.title;
      button.appendChild(reason);
      button.setAttribute("aria-describedby", reason.id);
    }
    button.addEventListener("click", () => {
      if (!disposed && !blocked) opts.onNewSession(host.id);
    });
    return button;
  }

  /** "Reload sessions" is an icon button `refresh-cw` in the toolbar, before
   * the `⋯`, not a menu item (UX spec §7.8). Shape and roving as its
   * neighbours (`host-action-btn`, square through `host-icon-btn`), labelled
   * like the icon buttons of the session row. The tooltip is the bare name:
   * the action has no shortcut (UX spec §8.4).
   *
   * Usable only on a connected host, like "New session" next to it: the click
   * would do nothing otherwise, since `refreshSessions`
   * (`state/session-lists.ts`) sends no request for a host without a
   * connection; that check stays as a second guard. Also disabled while the
   * control connection is not ready (UX spec §7.8): the reload would fail on
   * it, and its quiet line or box already says that the list is not keeping
   * up. */
  function buildReloadButton(host: Host): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "host-action-btn host-icon-btn";
    // ALWAYS `-1`, see `buildConnectToggle`.
    button.tabIndex = -1;
    button.dataset.focusKey = focusKey("host", host.id, "reload");
    appendIconLabel(button, t("sidebar.action.reload"), "refresh-cw");
    button.disabled = host.state !== "connected" || state.controlForHost(host.id).state !== "ready";
    button.addEventListener("click", () => {
      if (!disposed) opts.onReloadSessions(host.id);
    });
    return button;
  }

  /** The `⋯` button. `⋯` is an ornament, not text: the accessible name comes
   * from i18n, and the glyph is `aria-hidden` (the same pattern as the `+` of
   * the "Add host" button in the head). */
  function buildMoreButton(host: Host): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "host-action-btn host-menu-btn";
    // ALWAYS `-1`, see `buildConnectToggle`.
    button.tabIndex = -1;
    button.dataset.focusKey = focusKey("host", host.id, "more");
    button.setAttribute("aria-label", t("sidebar.action.more"));
    button.title = t("sidebar.action.more");
    button.setAttribute("aria-haspopup", "menu");
    button.setAttribute("aria-expanded", String(openMenuHostId === host.id));
    const glyph = document.createElement("span");
    glyph.setAttribute("aria-hidden", "true");
    glyph.textContent = "⋯";
    button.appendChild(glyph);
    button.addEventListener("click", () => {
      if (disposed) return;
      if (openMenuHostId === host.id) closeMenu();
      else openMenu(host.id);
    });
    button.addEventListener("keydown", (event) => {
      if (disposed) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        openMenu(host.id, "first");
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        openMenu(host.id, "last");
      }
    });
    return button;
  }

  // --- Confirmation before Remove ------------------------------------------

  /** Display state of this sidebar only: no `AppState` mutator, nothing of it
   * is saved. `string | null` and not a set: exactly ONE open question. Two
   * at once would invite confirming the wrong one. */
  let pendingRemoveHostId: string | null = null;
  const removalsInFlight = new Set<string>();
  /** The host whose "Remove old key" question is open, at most one, for the
   * same reason. */
  let pendingForgetKeyHostId: string | null = null;
  const keyRemovalsInFlight = new Set<string>();
  /** Removals that finished while a press held back the redraw
   * (`requestRender`). The next `render()` still needs them to move the focus
   * to "Add host", and empties the set afterwards. */
  const removalsAwaitingRender = new Set<string>();

  /** The session key whose "End session" question is open. At most one, for
   * the same reason as above. */
  let pendingKillKey: string | null = null;
  /** The session the open question is about. The key alone is only the
   * name. */
  let pendingKillTarget: KillTarget | null = null;

  /** Focuses an element that MAY be a session action. The detour is needed
   * because `.session-acts` is hidden with `visibility: hidden` while the row
   * is neither selected nor hovered nor has the focus (except in the compact
   * view, where it is always visible), and a browser
   * focuses nothing under `visibility: hidden`. Both paths that focus one of
   * these buttons by script (`closeKillConfirm` and the focus restore in
   * `render()`) start with NO focus in the row: the `render()` before them
   * removed the old node, and the focus is on <body>. The call would do
   * nothing, and the user who was just working by keyboard would be left on
   * <body>, where the next Tab starts at the top of the document.
   *
   * Focusing the ROW first turns on `:focus-within` and with it the
   * visibility; the second call then reaches a visible element. Should it
   * fail anyway, the focus at least stays on the row.
   *
   * jsdom applies neither `:focus-within` nor that focus rule, so the direct
   * call would already work there: no test here covers this detour, only a
   * check in the real window.
   *
   * A host's toolbar is always visible (status display spec 2026-11-14 §2)
   * and needs no detour. Going through the host row, as for the session row,
   * would drag the list's pointer along, and the pointer may stay on a
   * session row (see the toolbar's `focusin` sync). */
  function focusSessionAction(node: HTMLElement): void {
    if (node.closest(".session-acts")) {
      node.closest(".sb-session-row")?.querySelector<HTMLElement>(".ab-row")?.focus();
    }
    node.focus();
  }

  /** The element with this key in the list, else `null`. */
  function findByKey(wanted: string): HTMLElement | null {
    // Compared through the PROPERTY, not with an attribute selector, the same
    // rule as in the focus restore of `render()` and in `moreButtonFor`: a
    // session name comes from tmux and goes into the key unfiltered. A
    // selector string would have to escape it, and a `"` (a session that
    // another tmux client created on the same socket can have one) would make
    // `querySelector` throw a DOMException, in the middle of the click
    // handler, and the question would be left without focus.
    for (const node of list.querySelectorAll<HTMLElement>("[data-focus-key]")) {
      if (node.dataset.focusKey === wanted) return node;
    }
    return null;
  }

  /** Focus by the VALUE of the key, across the whole list: the same approach
   * as `focusConfirmCancel` below, without its restriction to
   * `.host-confirm-remove`. A reference is never any good here: the
   * `render()` right before has just rebuilt the node. */
  function focusByKey(wanted: string): void {
    const node = findByKey(wanted);
    if (node) focusSessionAction(node);
  }

  /** Closes the question and gives the focus back to the button it came
   * from, the same pattern as `closeRemoveConfirm`. */
  function closeKillConfirm(key: string): void {
    pendingKillKey = null;
    render();
    focusByKey(focusKey("session", key, "kill"));
  }

  /** Through the VALUE of the key, like `moreButtonFor`, and only AFTER the
   * `render()` that builds the bar at all: a reference kept earlier would not
   * exist yet, and after the next `replaceChildren()` it would be a node
   * outside the document, where `.focus()` does nothing. */
  function focusConfirmCancel(scope: string): void {
    const wanted = focusKey("confirm", scope, "cancel");
    Array.from(list.querySelectorAll<HTMLButtonElement>(".host-confirm-remove button"))
      .find((b) => b.dataset.focusKey === wanted)
      ?.focus();
  }

  /** The scope of the "Remove old key" bar's focus keys: apart from the
   * Remove bar's of the same host. */
  function forgetKeyScope(hostId: string): string {
    return `key-${hostId}`;
  }

  function closeForgetKeyConfirm(hostId: string): void {
    pendingForgetKeyHostId = null;
    render();
    findByKey(focusKey("host", hostId, "removeOldKey"))?.focus();
  }

  /** The question before "Remove old key" (design 2026-12-19 §6), in the
   * notice of the refused host. The note says the one thing that decides:
   * only after a server was set up again, and the new key is still compared
   * before it is trusted. */
  function buildForgetKeyConfirm(host: Host): HTMLElement {
    const scope = forgetKeyScope(host.id);
    return buildConfirmBar({
      className: "host-confirm-remove host-confirm-forget-key",
      questionId: `ab-confirm-q-${scope}`,
      noteId: `ab-confirm-n-${scope}`,
      question: t("hostKeyRemove.question", { host: host.label }),
      note: t("hostKeyRemove.note"),
      focusScope: scope,
      cancelLabel: t("hostKeyRemove.cancel"),
      confirmLabel: t("hostKeyRemove.confirm"),
      onCancel: () => closeForgetKeyConfirm(host.id),
      onConfirm: () => {
        const hostId = host.id;
        pendingForgetKeyHostId = null;
        render();
        findByKey(focusKey("host", hostId, "retry"))?.focus();
        if (keyRemovalsInFlight.has(hostId) || !opts.onForgetHostKey) return;
        keyRemovalsInFlight.add(hostId);
        const finish = () => keyRemovalsInFlight.delete(hostId);
        void Promise.resolve(opts.onForgetHostKey(hostId)).then(finish, finish);
      },
      onEscape: () => closeForgetKeyConfirm(host.id),
      onTab: () => closeForgetKeyConfirm(host.id),
    });
  }

  /** Cancel: the bar goes, and the focus returns to the `⋯` button it came
   * from. Looked up by VALUE, never by reference: the `render()` one line
   * above has just rebuilt the button. */
  function closeRemoveConfirm(hostId: string): void {
    pendingRemoveHostId = null;
    render();
    moreButtonFor(hostId)?.focus();
  }

  /** The question before Remove: a narrow bar IN the host's block, not a
   * dialog. It belongs to exactly one row, and an overlay would pull the eye
   * away from the list the user is working in.
   *
   * The sentence about the sessions that keep running is required, not
   * decoration: "Remove" disconnects and removes the entry, it ends NO tmux
   * session. That is the one consequence of this action that is not
   * obvious, and the only one that could make someone hesitate.
   *
   * Both buttons carry `tabindex="-1"`: the bar is NOT part of the roving
   * model and adds no tab stop. That is exactly why the focus MUST jump to
   * "Cancel" when it opens; otherwise the question would be visible but could
   * not be answered by keyboard. */
  function buildRemoveConfirm(host: Host): HTMLElement {
    // Question and explanation describe both buttons (`aria-describedby`, see
    // `buildConfirmBar`); that needs no i18n key of its own, since the
    // description is the text that is shown anyway. `host.id` makes the
    // IDs unique: it is the `settings.toml` ID from `new_host_id`
    // (`commands/hosts.rs`, format `host_<hex>`). What matters is that the
    // format has no space that could split the list in `aria-describedby`.
    // Only ONE question is open at a time anyway.
    return buildConfirmBar({
      className: "host-confirm-remove",
      questionId: `ab-confirm-q-${host.id}`,
      noteId: `ab-confirm-n-${host.id}`,
      // Filled in, NOT put together: the word order belongs to the
      // translation, not to this file.
      question: t("sidebar.confirmRemove.question", { host: host.label }),
      // On Android, Remove also forgets the host key (`remove_host_impl` in
      // `commands/hosts.rs`): only so can a host with a new server key reach
      // the host key question again, because `known_hosts` is kept in the app's
      // private storage there.
      note: isAndroid() ? t("sidebar.confirmRemove.noteAndroid") : t("sidebar.confirmRemove.note"),
      focusScope: host.id,
      cancelLabel: t("sidebar.confirmRemove.cancel"),
      confirmLabel: t("sidebar.confirmRemove.confirm"),
      onCancel: () => closeRemoveConfirm(host.id),
      onConfirm: () => {
        const hostId = host.id;
        pendingRemoveHostId = null;
        render();
        if (!removalsInFlight.has(hostId)) {
          removalsInFlight.add(hostId);
          const finish = () => {
            removalsInFlight.delete(hostId);
            if (renderPending) removalsAwaitingRender.add(hostId);
          };
          void Promise.resolve(opts.onRemoveHost(hostId)).then(finish, finish);
        }
        // Persistence may finish later. Keep focus on the remaining host;
        // render() moves it to Add if this focused host is finally removed.
        const button = moreButtonFor(hostId);
        if (button) button.focus();
        else addButton.focus();
      },
      onEscape: () => closeRemoveConfirm(host.id),
      // Leaving the question with Tab answers it, with "no".
      onTab: () => closeRemoveConfirm(host.id),
    });
  }

  /** What differs between the two confirmation bars; the rest is the same
   * for both. */
  interface ConfirmBarSpec {
    className: string;
    questionId: string;
    noteId: string;
    question: string;
    note: string;
    /** The middle part of `focusKey("confirm", ..., "cancel" | "confirm")`. */
    focusScope: string;
    cancelLabel: string;
    confirmLabel: string;
    onCancel: () => void;
    onConfirm: () => void;
    onEscape: () => void;
    /** Runs without `preventDefault`: Tab should still move the focus on. */
    onTab: () => void;
  }

  /** The shared confirmation bar for "Remove" (host) and "Kill" (session):
   * question, explanation, "Cancel" and the red button.
   *
   * A description, not a label, and on BOTH buttons: the focus jumps to
   * "Cancel" by script when the bar opens, and a screen reader then reads
   * only "Cancel, button"; the question and the required explanation would
   * never be heard. `aria-describedby` is read out with exactly this jump.
   *
   * NOT `role="group"` with `aria-labelledby`: a group label is not announced
   * reliably when the focus moves by script, and the announcement at exactly
   * that moment is the whole point.
   *
   * The arrow keys move between the two buttons and stop at the ends, as in
   * the list and the toolbar. Escape closes the bar:
   * `onMaximizedEscapeKeydown` (keyboard.ts), which restores a maximized
   * tile, skips an Escape whose default is prevented, and the bar stops its
   * propagation as well. */
  function buildConfirmBar(spec: ConfirmBarSpec): HTMLElement {
    const bar = document.createElement("div");
    bar.className = spec.className;

    const question = document.createElement("strong");
    question.id = spec.questionId;
    question.textContent = spec.question;
    bar.appendChild(question);
    // A `<span>` instead of a bare text node, so that the sentence can carry
    // an ID. Inline and without a rule of its own in `styles.css`, so the
    // line breaks do not change.
    const note = document.createElement("span");
    note.id = spec.noteId;
    note.textContent = spec.note;
    bar.appendChild(note);
    const describedBy = `${spec.questionId} ${spec.noteId}`;

    const acts = document.createElement("div");
    acts.className = "acts";

    const cancelButton = document.createElement("button");
    cancelButton.type = "button";
    // Added on top, as on the notice buttons: the role comes from the button
    // system (UI v2 spec §11.2), and the class of its own stays because the
    // tests look for it.
    cancelButton.className = "host-confirm-btn btn btn--secondary btn--row";
    cancelButton.tabIndex = -1;
    cancelButton.dataset.focusKey = focusKey("confirm", spec.focusScope, "cancel");
    cancelButton.setAttribute("aria-describedby", describedBy);
    cancelButton.textContent = spec.cancelLabel;
    cancelButton.addEventListener("click", () => {
      if (!disposed) spec.onCancel();
    });
    acts.appendChild(cancelButton);

    const confirmButton = document.createElement("button");
    confirmButton.type = "button";
    confirmButton.className = "host-confirm-btn host-confirm-btn-danger btn btn--danger btn--row";
    confirmButton.tabIndex = -1;
    confirmButton.dataset.focusKey = focusKey("confirm", spec.focusScope, "confirm");
    confirmButton.setAttribute("aria-describedby", describedBy);
    confirmButton.textContent = spec.confirmLabel;
    confirmButton.addEventListener("click", () => {
      if (!disposed) spec.onConfirm();
    });
    acts.appendChild(confirmButton);

    bar.appendChild(acts);

    // On the bar, not on each button. The bar is thrown away with
    // `list.replaceChildren()` on every redraw, so unlike the menu (which
    // is attached outside `list`) the listener needs no removal.
    bar.addEventListener("keydown", (event) => {
      if (disposed) return;
      const buttons = Array.from(bar.querySelectorAll<HTMLElement>("button"));
      const current = buttons.indexOf(document.activeElement as HTMLElement);
      switch (event.key) {
        case "ArrowLeft":
        case "ArrowRight": {
          // Only the two neighbours, no roving model behind it: the bar has
          // no tab stop of its own, so there is no `0` to assign (unlike
          // the list, the toolbar and the menu).
          if (current === -1) return;
          event.preventDefault();
          const next = event.key === "ArrowRight" ? current + 1 : current - 1;
          buttons[Math.max(0, Math.min(buttons.length - 1, next))]?.focus();
          return;
        }
        case "Escape":
          event.preventDefault();
          event.stopPropagation();
          spec.onEscape();
          return;
        case "Tab":
          // NO preventDefault: Tab should still move the focus on.
          spec.onTab();
          return;
      }
    });

    return bar;
  }

  // --- Compact notices (UX spec §5.7) --------------------------------------
  //
  // Each notice (connection, session list, control) shows a title, at most
  // two lines of message and its buttons; "Details" expands the full message
  // and "Copy diagnostics". Expanded is display state only, like
  // `pendingKillKey`, and has to survive the redraw on every change of state.
  // A notice that disappears starts collapsed again the next time (`render()`
  // cleans up).
  const expandedNotices = new Set<string>();
  const renderedNotices = new Set<string>();

  // What is typed into the password or passphrase field of a notice, per host
  // and kind, until the connection attempt: "Retry" or Enter takes it out and
  // passes it to `onConnectHost`. If the notice goes away without an attempt,
  // the next `render()` drops it, and so does `dispose()`. Never in
  // `AppState`, and never kept beyond one attempt.
  const credentialDrafts = new Map<string, string>();
  const renderedCredentials = new Set<string>();

  function noticeMessage(text: string): HTMLParagraphElement {
    const message = document.createElement("p");
    message.className = "host-notice-message";
    message.textContent = text;
    return message;
  }

  /** Appends "Details" and "Copy diagnostics", hidden at first, AFTER the
   * notice's buttons: the first button stays its main action. `detail` is
   * text that appears only when expanded (the backend's raw text on the
   * control and the session list notice, UX spec §10); it comes before the
   * row of buttons. Everything stays in the DOM; only `hidden` and the class
   * on the notice change. */
  function appendNoticeDetails(
    notice: HTMLElement,
    acts: HTMLElement,
    spec: { host: Host; kind: string; copyFocusPart: string; diagnostics: () => string; detail?: string | null },
  ): void {
    const key = `${spec.host.id}:${spec.kind}`;
    renderedNotices.add(key);
    const expanded = expandedNotices.has(key);
    notice.classList.toggle("host-notice--expanded", expanded);

    let detail: HTMLParagraphElement | null = null;
    if (spec.detail) {
      detail = document.createElement("p");
      detail.className = "host-notice-detail";
      detail.textContent = spec.detail;
      detail.hidden = !expanded;
      notice.appendChild(detail);
    }

    const details = document.createElement("button");
    details.type = "button";
    // `host-notice-link` as on "Copy diagnostics": the same text role,
    // underlined on hover.
    details.className = "host-notice-link host-notice-details btn btn--text btn--row";
    details.dataset.focusKey = focusKey("host", spec.host.id, `${spec.kind}Details`);
    details.setAttribute("aria-expanded", String(expanded));
    details.textContent = t("sidebar.notice.details");

    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "host-notice-link btn btn--text btn--row";
    copy.dataset.focusKey = focusKey("host", spec.host.id, spec.copyFocusPart);
    copy.textContent = t("sidebar.notice.copyDiagnostics");
    copy.hidden = !expanded;
    copy.addEventListener("click", () => {
      // Best effort: jsdom (and some real environments) have no
      // `navigator.clipboard` of their own (see terminal.test.ts).
      if (disposed || !navigator.clipboard) return;
      void navigator.clipboard.writeText(spec.diagnostics()).catch(() => {});
    });

    // Toggled on the live node instead of a redraw: the focus stays on
    // "Details", and the set keeps the state for the next redraw.
    details.addEventListener("click", () => {
      if (disposed) return;
      const open = !expandedNotices.has(key);
      if (open) expandedNotices.add(key);
      else expandedNotices.delete(key);
      notice.classList.toggle("host-notice--expanded", open);
      details.setAttribute("aria-expanded", String(open));
      copy.hidden = !open;
      if (detail) detail.hidden = !open;
    });
    acts.append(details, copy);
  }

  /** The notice under a host that could not connect (UX spec §5.7): `error`,
   * "Retry" (the same `onConnectHost` path as the toggle) and, behind
   * "Details", "Copy diagnostics". The error text stays until the user acts:
   * it does not fade out, and it has no `role=alert`. The sidebar redraws on
   * EVERY change of state, a change of the focused tile outside this host
   * included, and a `role=alert` node created anew would be read out again
   * on every redraw. */
  function buildHostNotice(host: Host): HTMLElement {
    const notice = document.createElement("div");
    notice.className = "host-notice";

    const title = document.createElement("strong");
    title.textContent = t("sidebar.notice.title");
    notice.appendChild(title);
    notice.appendChild(noticeMessage(host.error ?? ""));

    // WITHOUT this field every new attempt with a saved key PROTECTED BY A
    // PASSPHRASE would be a dead end: the backend would report
    // `AuthError::PassphraseRequired` each time, with no way to enter one. On
    // Windows 11 that is the usual case, not the exception: the ssh-agent
    // service is disabled there by default.
    //
    // `host.authKind` decides which field is offered, not `host.keyPath`
    // alone (MVP spec §4.8): a host saved with a password gets its field too,
    // otherwise it would face `AuthError::PasswordWrong` with no way to enter
    // anything.
    //
    // The password field also serves `authKind === "agent"`.
    // `effective_auth_kind()` (settings.rs) reports a host with no saved auth
    // kind AND no `key_path` as "agent". That covers every host created with
    // a password before `settings.toml` stored the auth kind: its entry has
    // no `auth_kind` at all. Without this field its next attempt would run
    // into the same dead end as above: only the agent's error message
    // ("ssh-agent not reachable ... Set-Service ssh-agent ..."), and no way
    // to the password. The field appears on purpose only in the notice of a
    // FAILED host, not always at the host row: a real ssh-agent host still
    // needs no input here, and "Retry" with an empty field connects with the
    // agent (`resolve_auth_method` in commands.rs). Editing the host and
    // choosing "Password" fixes it for good.
    //
    // The typed value survives a redraw even without focus in the field
    // (`credentialDrafts`): "type, Tab to Retry, Enter" leaves the field
    // without focus, and a change of state on ANOTHER host in between would
    // otherwise rebuild it empty (MVP spec §3.3, step M0.4; the case with
    // focus is the `inputToRestore` block in `render()`). It lives only until
    // the attempt: "Retry" takes it out of `credentialDrafts`, so after
    // another failure the field is built EMPTY again (the same trade-off as
    // `host-form.ts`, which clears its secret fields before the attempt).
    // Enter in the field acts like "Retry".
    //
    // The field appears only after a sign-in failure (`asksForSecret`, read
    // from `host.errorCode`). For a network, host key or other error no
    // secret helps, and a field next to it would suggest the wrong cause
    // ("SSH connection timed out." with a passphrase field). There "Retry"
    // and "Details" remain, and `focusHostNotice` (main.ts) lands on
    // "Retry".
    let credential: CredentialField | null = null;
    if (asksForSecret(host)) {
      if (host.authKind === "key" && host.keyPath) {
        credential = buildCredentialField({
          kind: "passphrase",
          focusKey: focusKey("host", host.id, "passphrase"),
        });
      } else if (host.authKind === "password" || host.authKind === "agent") {
        credential = buildCredentialField({
          kind: "password",
          focusKey: focusKey("host", host.id, "password"),
        });
      }
    }
    const draftKey = credential ? `${host.id}\u0000${credential.kind}` : null;
    if (credential && draftKey !== null) {
      renderedCredentials.add(draftKey);
      credential.input.value = credentialDrafts.get(draftKey) ?? "";
      credential.input.addEventListener("input", () => {
        if (credential.input.value === "") credentialDrafts.delete(draftKey);
        else credentialDrafts.set(draftKey, credential.input.value);
      });
      credential.input.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" || event.isComposing) return;
        event.preventDefault();
        retryButton.click();
      });
      notice.appendChild(credential.root);
    }

    const acts = document.createElement("div");
    acts.className = "acts";

    const retryButton = document.createElement("button");
    retryButton.type = "button";
    // The button system is ADDED to the class of its own (UI v2 spec
    // §11.2): the `.btn` role gives the look, and `host-notice-link` stays
    // because the tests look for it; on this button it styles nothing.
    retryButton.className = "host-notice-link btn btn--secondary btn--row";
    retryButton.dataset.focusKey = focusKey("host", host.id, "retry");
    retryButton.textContent = t("sidebar.notice.retry");
    retryButton.addEventListener("click", () => {
      if (disposed) return;
      // An empty field gives `undefined`, not `""`: on the Rust side an
      // empty string would be a GIVEN (empty) passphrase or password, not a
      // missing one. At most ONE of the two fields exists per host (see the
      // branch above), so the two cases exclude each other.
      const typed = credential?.value();
      if (draftKey !== null) credentialDrafts.delete(draftKey);
      if (credential && typed !== undefined) {
        opts.onConnectHost(
          host.id,
          credential.kind === "passphrase" ? { passphrase: typed } : { password: typed },
        );
      } else {
        opts.onConnectHost(host.id, undefined);
      }
    });
    acts.appendChild(retryButton);
    // A changed host key on the desktop: the way out without a terminal
    // (design 2026-12-19 §6). Android forgets the key by Remove host.
    const offersKeyRemoval = host.errorCode === "host_key_changed" && !!opts.onForgetHostKey && !isAndroid();
    if (offersKeyRemoval) {
      const removeKey = document.createElement("button");
      removeKey.type = "button";
      removeKey.className = "btn btn--secondary btn--row";
      removeKey.dataset.focusKey = focusKey("host", host.id, "removeOldKey");
      removeKey.textContent = t("hostKeyRemove.open");
      removeKey.addEventListener("click", () => {
        if (disposed || keyRemovalsInFlight.has(host.id)) return;
        pendingForgetKeyHostId = host.id;
        render();
        focusConfirmCancel(forgetKeyScope(host.id));
      });
      acts.appendChild(removeKey);
    }
    appendNoticeDetails(notice, acts, {
      host, kind: "connection", copyFocusPart: "copyDiagnostics",
      diagnostics: () => `${appVersionLine()}\n${host.error ?? ""}`,
    });

    notice.appendChild(acts);
    if (offersKeyRemoval && pendingForgetKeyHostId === host.id) {
      notice.appendChild(buildForgetKeyConfirm(host));
    }
    return notice;
  }

  /** UX spec §5.3, §5.4, §5.7: during self-repair and while reconnecting,
   * only a quiet line appears under the host row: muted text with a spinner,
   * no border and no button; the tiles and status pills ("As of") say the
   * rest. No `role=status`, for the same reason as in `buildHostNotice`: a
   * live region created anew on every redraw would be announced every time.
   * The spinner is the shape of "Connecting" in the colour of the line, with
   * its version for reduced motion. */
  function buildQuietLine(className: string, text: string): HTMLElement {
    const line = document.createElement("p");
    line.className = className;
    const spinner = document.createElement("span");
    spinner.className = "ind ind-connecting";
    spinner.setAttribute("aria-hidden", "true");
    line.append(spinner, document.createTextNode(text));
    return line;
  }

  function buildControlQuietLine(): HTMLElement {
    return buildQuietLine("control-quiet", t("control.reconnecting"));
  }

  function buildControlNotice(host: Host): HTMLElement | null {
    const control = state.controlForHost(host.id);
    if (host.state !== "connected" || control.state === "ready") return null;
    if (state.isControlSelfRepairing(host.id)) return buildControlQuietLine();
    const notice = document.createElement("div");
    notice.className = "host-notice control-notice";
    const title = document.createElement("strong");
    title.textContent = t(control.state === "reconnecting" ? "control.reconnecting" : "control.unavailable");
    notice.appendChild(title);
    // UX spec §10: the box says "What happened. What to do."; the
    // backend's raw text is only behind "Details" and in "Copy
    // diagnostics".
    notice.appendChild(noticeMessage(t("control.explanation")));
    // An open form brings its own Submit and Cancel.
    const editor = controlEditors.get(host.id);
    if (editor) notice.appendChild(editor.root);
    const acts = document.createElement("div");
    acts.className = "acts";
    if (!editor && (control.state === "degraded" || control.state === "authentication_required") && opts.onRepairControl) {
      const repair = document.createElement("button");
      repair.type = "button";
      repair.className = "btn btn--secondary btn--row";
      repair.dataset.focusKey = focusKey("host", host.id, "repairControl");
      repair.textContent = t("control.repairSubmit");
      repair.addEventListener("click", () => { if (!disposed) openControlEditor(host); });
      acts.appendChild(repair);
    } else if (!editor && control.state === "reconnecting" && opts.onCancelControlRepair) {
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "btn btn--secondary btn--row";
      cancel.dataset.focusKey = focusKey("host", host.id, "cancelControlRepair");
      cancel.textContent = t("control.cancel");
      cancel.addEventListener("click", () => { if (!disposed) opts.onCancelControlRepair?.(host.id); });
      acts.appendChild(cancel);
    }
    appendNoticeDetails(notice, acts, {
      host, kind: "control", copyFocusPart: "controlDiagnostics", detail: control.message,
      diagnostics: () => [appVersionLine(), control.state, control.message].filter(Boolean).join("\n"),
    });
    notice.appendChild(acts);
    return notice;
  }

  /** The list state and its box apply per (host, socket)
   * (standard-socket spec 2026-10-25 §7). For the default socket only the box
   * of an error: its group appears only when it has sessions. */
  function buildSessionListNotice(host: Host, socket: SessionSocket = "app"): HTMLElement | null {
    const observation = state.sessionListForHost(host.id, socket);
    if (host.state !== "connected") return null;
    // UX spec §5.3, §5.7: while the control connection is not ready, its
    // quiet line or its box already says that the list is not keeping up. A
    // list error that reports only that gets no box of its own; what would
    // apply without an error applies.
    const error = observation.error?.code === "control_unavailable" &&
      state.controlForHost(host.id).state !== "ready" ? null : observation.error;
    if (!error) {
      if (socket === "default") return null;
      const own = host.sessions.some((session) => socketOf(session) === "app");
      if (!host.expanded || (observation.status === "current" && own)) return null;
      // During self-repair and a running repair the control line alone
      // shows the state. The sentence "...for this connection" would not fit
      // anyway: the connection is the same, only the control connection is
      // missing.
      if (state.isControlSelfRepairing(host.id) || state.controlForHost(host.id).state === "reconnecting") return null;
      const hint = document.createElement("p");
      hint.className = "sb-empty-hint session-list-hint";
      hint.textContent = observation.status === "never_loaded"
        ? t("sidebar.sessions.notLoaded")
        : observation.status === "stale" ? t("sidebar.sessions.notRefreshed") : t("sidebar.sessions.empty");
      if (observation.status !== "current") return hint;
      // First-run spec 2026-11-15 §2: the list is current and empty. Below it
      // the next step appears in words, not only as "+" in the toolbar. On the
      // phone the drawer covers the "New session" button of the empty grid
      // while no tile is open (`compact-shell.ts`); a freshly connected host
      // would otherwise show only three icons there.
      const empty = document.createElement("div");
      empty.className = "session-list-empty";
      empty.appendChild(hint);
      const start = document.createElement("button");
      start.type = "button";
      start.className = "session-list-new btn btn--secondary btn--row";
      start.dataset.focusKey = focusKey("host", host.id, "startSession");
      start.textContent = t("sidebar.action.newSession");
      start.addEventListener("click", () => {
        if (!disposed) opts.onNewSession(host.id);
      });
      empty.appendChild(start);
      return empty;
    }

    const notice = document.createElement("div");
    notice.className = "host-notice session-list-notice";
    const heading = document.createElement("strong");
    heading.textContent = socket === "default"
      ? t("sidebar.tmux.unavailable")
      : observation.status === "never_loaded" ? t("sidebar.sessions.unavailable") : t("sidebar.sessions.stale");
    notice.appendChild(heading);
    // UX spec §10: the sentence is the message of the box; the raw text sits
    // behind "Details" and in "Copy diagnostics", as at the control notice.
    // Some codes have a sentence of their own (`SESSION_LIST_MESSAGES`).
    notice.appendChild(noticeMessage(t(
      (error.code === undefined ? undefined : SESSION_LIST_MESSAGES[error.code]) ?? "sidebar.sessions.loadFailed",
    )));
    if (observation.lastSuccessAt !== null) {
      const time = document.createElement("time");
      time.dateTime = new Date(observation.lastSuccessAt).toISOString();
      time.textContent = t("sidebar.sessions.lastSuccess", { time: new Date(observation.lastSuccessAt).toLocaleString() });
      notice.appendChild(time);
    }

    const actions = document.createElement("div");
    actions.className = "acts";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "host-notice-link btn btn--secondary btn--row";
    retry.dataset.focusKey = focusKey("host", host.id, socket === "default" ? "tmuxListRetry" : "sessionListRetry");
    retry.textContent = t("sidebar.notice.retry");
    retry.addEventListener("click", () => { if (!disposed) opts.onReloadSessions(host.id); });
    // On a system the app does not work with yet, another try gives the same
    // answer: the connection keeps the system it found.
    if (error.code !== "windows_host") actions.appendChild(retry);
    appendNoticeDetails(notice, actions, {
      host,
      kind: socket === "default" ? "tmuxList" : "sessionList",
      copyFocusPart: socket === "default" ? "tmuxListDiagnostics" : "sessionListDiagnostics",
      detail: error.message,
      diagnostics: () => [appVersionLine(), error.code, error.message].filter(Boolean).join("\n"),
    });
    notice.appendChild(actions);
    return notice;
  }

  /** Keyed per host through `sessionKeyOf()` (not by comparing names): two
   * hosts may have sessions of the same name, and a click has to report its
   * OWN host. */
  function buildSessionRow(host: Host, session: Session): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "sb-session-row";

    const row = document.createElement("button");
    row.type = "button";
    row.className = "ab-row row-session";
    // ALWAYS `-1`; `applyListRoving` is the only writer of the `0`. With two
    // writers of the same attribute the result would depend on the order of
    // the calls, which is easy to get wrong.
    row.tabIndex = -1;
    const key = sessionKeyOf(session);
    row.dataset.sessionKey = key;
    row.dataset.focusKey = focusKey("session", key, "row");

    // The shape on the left in the 14 px box (right-aligned under the
    // initials square, UI v2 spec §7.4), the word on the right in the meta
    // field, in the slot after the agent's (UI v2 spec §7.6).
    const { cls, label: stateLabel } = sessionIndicator(session, isReconnecting(host));
    const indBox = document.createElement("span");
    indBox.className = "ind-box icon-box icon-box--sm";
    indBox.setAttribute("aria-hidden", "true");
    // Spec 2026-10-19 §7: if the session is in a tile, the box shows the
    // tile's number instead of the dot. The warning triangle of a locked
    // channel comes first: it says what to do.
    const tile = state.tileForSession(key);
    const position = tile ? state.tilePosition(tile.id) : null;
    if (tile && position !== null && !cls.includes("ind-warn")) {
      indBox.appendChild(buildTileNumber(position + 1, state.focusedTile === tile.id));
    } else {
      const ind = document.createElement("span");
      ind.className = cls;
      indBox.appendChild(ind);
    }
    row.appendChild(indBox);

    // Spec 2026-10-19 §5.2: the tooltip says what click and Ctrl+click do.
    // Standard-socket spec 2026-10-25 §7: a foreign session also says where
    // it comes from; without a binding it cannot be chosen, and the tooltip
    // names the reason.
    const foreign = socketOf(session) === "default";
    const openable = isOpenable(session);
    const action = t(tile ? "sidebar.session.hintOpen" : "sidebar.session.hintClosed");
    const hint = !foreign
      ? action
      : openable
        ? `${t("sidebar.session.foreign")}\n${action}`
        : t("sidebar.session.foreignUnbound", { reason: session.unverified ?? t("sidebar.session.unbound") });
    if (!openable) row.setAttribute("aria-disabled", "true");

    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = session.name;
    // The sidebar is narrow and `.row-label` cuts the name off with an
    // ellipsis; the native tooltip makes the full name readable again
    // (design system §9, rule 11 allows `title` explicitly). The name covers
    // most of the row, and its own `title` hides the row's: that is why the
    // hint is repeated here, after the full name.
    label.title = `${session.name}\n${hint}`;
    row.appendChild(label);

    const meta = document.createElement("span");
    meta.className = "row-meta";
    // The agent slot (UI v2 spec §7.6 and its M1.2 addendum). With status
    // data the pill says it; the channel word stays in the text
    // for screen readers and moves into the row's tooltip for the mouse. At
    // 240 px the session name would otherwise keep only about seven
    // characters next to the pill AND the channel word.
    const view = agentStatusView(
      session.status,
      session.statusReason,
      state.isSessionStatusCurrent(host.id, session.name, socketOf(session)),
      state.sessionStatusObservedAt(host.id, session.name, socketOf(session)),
    );
    if (view) meta.appendChild(buildStatusPill(view));
    const word = document.createElement("span");
    word.className = view ? "row-state-word ab-visually-hidden" : "row-state-word";
    word.textContent = stateLabel;
    meta.appendChild(word);
    // With a status pill the channel word, which then appears only here, comes
    // before the hint.
    row.title = view ? `${stateLabel}\n${hint}` : hint;
    row.appendChild(meta);

    // UI v2 spec §7.4: the session of the focused tile is "selected", with
    // the same attribute that grid.ts sets on the tile.
    const focusedKey = state.focusedSessionKey();
    if (focusedKey === key) row.setAttribute("aria-current", "true");

    // A click opens OR brings into focus; with Ctrl it replaces the focused
    // tile (spec 2026-10-19 §5.1, §5.2). Both go through the same call:
    // `AppState` (not part of this file) decides from the tile assignment
    // whether that is a new assignment, a replacement or only a change of
    // focus.
    row.addEventListener("click", (event) => {
      if (!disposed && openable) opts.onOpenSession(host.id, session.name, openOptions(event.ctrlKey, session));
    });
    wrap.appendChild(row);

    // The two actions are in ONE container on the right, over the row
    // (positioned absolutely, see styles.css; in the compact view it stands
    // in the row's flow), not next to it. Always
    // appended, even when it stays empty (a closed session of a disconnected
    // host, for example): one more condition would save an empty, invisible
    // `<span>` here and cost a special case in every lookup below.
    const acts = document.createElement("span");
    acts.className = "session-acts";
    const endable = host.state === "connected" && !foreign;
    // These buttons have the same names on every row, so the group around them
    // says which session they act on. Not a group around the whole row: a
    // screen reader would then say the session twice at every step through the
    // list.
    if (session.open || endable) {
      acts.setAttribute("role", "group");
      acts.setAttribute("aria-label", t("session.onHost", { session: session.name, host: host.label }));
    }
    wrap.appendChild(acts);

    if (session.open) {
      const closeButton = buildActionButton(
        t("sidebar.action.closeSession"),
        focusKey("session", key, "close"),
        () => opts.onCloseSession(host.id, session.name, socketOf(session)),
        // `session-close-btn` stays because the tests look for it; the role
        // from the button system (`btn btn--text btn--row`) comes from
        // `buildActionButton` itself.
        "session-close-btn",
        "x",
      );
      // It stays usable by keyboard, but NOT as a tab stop of its own: that
      // would add one per open session. Reached with `→` on the session row;
      // `←` leads back.
      closeButton.tabIndex = -1;
      // The tooltip stays the bare name (`buildActionButton`): Ctrl+Shift+W
      // closes the focused tile, not the session of this row (UX spec §8.4).
      acts.appendChild(closeButton);
    }

    // INDEPENDENT of `session.open`, and that is the point: the orphaned
    // sessions this is about are never open, and they are exactly the ones
    // the user has to be able to get rid of.
    //
    // BUT ONLY on a connected host: `kill_session` needs the runtime ID.
    // Without this guard the button would also appear on a session row of a
    // DISCONNECTED host (`onDisconnectHost` does not clear `host.sessions`).
    // The user would read "This cannot be undone" there, confirm, and get a
    // sentence about OPENING a session as the answer
    // (`session.hostNotConnected`), without knowing afterwards whether the
    // session still runs.
    //
    // AFTER the close button: `→` from the row must not land on the
    // destructive button first. (On a closed session it is the only one and
    // so has to be the first; there the question alone protects the user.)
    // Standard-socket spec 2026-10-25 §3: the app never ends a session on
    // the default socket, so there is no button there (on a bound session
    // the row's tooltip says to end it in tmux).
    if (!endable) return wrap;

    const killButton = buildActionButton(
      t("sidebar.action.killSession"),
      focusKey("session", key, "kill"),
      () => {
        if (disposed) return;
        // Only open the question. Only its confirm button ends the session,
        // the same caution as for removing a host.
        pendingKillKey = key;
        pendingKillTarget = killTargetOf(session);
        render();
        focusByKey(focusKey("confirm", key, "cancel"));
      },
      "session-kill-btn",
      "trash-2",
    );
    killButton.tabIndex = -1;
    acts.appendChild(killButton);

    if (pendingKillKey === key) {
      wrap.appendChild(buildKillConfirm(host, session));
    }

    return wrap;
  }

  /** The question before ending a session, built with `buildConfirmBar` like
   * `buildRemoveConfirm`; the reason for `aria-describedby` is at
   * `buildConfirmBar`, the one for `tabindex="-1"` at `buildRemoveConfirm`.
   *
   * The sentence has to say what REALLY happens: the session and everything
   * running in it ends. "Close terminal" next to it closes only the view;
   * with both actions side by side in similar words, the destructive one
   * would be the one to misread. */
  function buildKillConfirm(host: Host, session: Session): HTMLElement {
    const key = sessionKeyOf(session);
    // FIXED IDs without the key in them, and that is not style but the
    // difference between working and not working: `aria-describedby` is a
    // SPACE-SEPARATED list of IDs, and a session name MAY contain spaces.
    // With `ab-kill-q-h1/deploy log 2` the list would fall apart into six
    // fragments, none of which resolves; on the focus jump the screen reader
    // would say only "Cancel, button", and "This cannot be undone" would
    // never be heard.
    //
    // `buildRemoveConfirm` may use `host.id`, because its format
    // (`host_<hex>`) CANNOT contain a space; that reason does not hold here.
    // Fixed IDs work because only ONE such question is open at a time anyway
    // (`pendingKillKey` is a single value).
    return buildConfirmBar({
      className: "host-confirm-remove session-confirm-kill",
      questionId: "ab-kill-q",
      noteId: "ab-kill-n",
      question: t("sidebar.confirmKill.question", { name: session.name }),
      note: t("sidebar.confirmKill.note"),
      focusScope: key,
      cancelLabel: t("sidebar.confirmKill.cancel"),
      confirmLabel: t("sidebar.confirmKill.confirm"),
      onCancel: () => closeKillConfirm(key),
      onConfirm: () => {
        pendingKillKey = null;
        // With the identity of the session this bar shows: the user confirmed
        // THIS session, not whichever one has the name by the time of the
        // kill (`killSession` in main.ts may wait behind another change).
        opts.onKillSession(host.id, session.name, socketOf(session), killTargetOf(session));
        // The focus goes straight to the HOST ROW, not to the session row.
        // That one would still be there when the call returns
        // (`onKillSession` is asynchronous), but it disappears as soon as the
        // fresh session list arrives, and only then would the focus restore
        // of `render()` fall back to the host row. The host row survives both
        // steps.
        render();
        focusByKey(focusKey("host", host.id, "row"));
      },
      onEscape: () => closeKillConfirm(key),
      // Leaving the question answers it, with "no". Without this branch it
      // would stay but could not be answered: both buttons carry
      // `tabindex="-1"`, the focus would not come back, and the Escape
      // listener is on this bar.
      onTab: () => {
        pendingKillKey = null;
        render();
      },
    });
  }

  /** UX spec §5.4: is the app reconnecting this host by itself? */
  function isReconnecting(host: Host): boolean {
    return host.state !== "connected" && state.isHostReconnecting(host.id);
  }

  function buildHostBlock(host: Host): HTMLElement {
    const block = document.createElement("div");
    block.className = "sb-host-block";

    const row = document.createElement("button");
    row.type = "button";
    row.className = "ab-row row-host";
    // ALWAYS `-1`, see `buildSessionRow`.
    row.tabIndex = -1;
    row.dataset.hostId = host.id;
    row.dataset.focusKey = focusKey("host", host.id, "row");
    row.setAttribute("aria-expanded", String(host.expanded));
    // The state is set as a data attribute on the ROW, where the tests read
    // it; `styles.css` has no rule for it. The pill below shows the same
    // state a second time, because it says it as a word. No third place to
    // store it: both read `host.state`.
    row.dataset.state = host.state;

    const chev = document.createElement("span");
    chev.className = "chev icon-box";
    chev.setAttribute("aria-hidden", "true");
    // The name is also kept in a data attribute: the SVG itself has no
    // readable sign of which icon it is (only paths), and the expanded state
    // should stay testable without comparing path data.
    const chevName = host.expanded ? "chevron-down" : "chevron-right";
    chev.dataset.icon = chevName;
    chev.appendChild(icon(chevName));
    row.appendChild(chev);

    // The initials square: identity only, the same in every state (UI v2 spec
    // §7.3). `aria-hidden`, because it only abbreviates the name next to it;
    // read out, it would be a second, cryptic announcement of the same host.
    const avatar = document.createElement("span");
    avatar.className = "sb-avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.textContent = hostInitials(host.label, host.hostname);
    row.appendChild(avatar);

    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = host.label;
    // As on the session row: IP addresses in particular would be cut off next
    // to the state pill.
    label.title = host.label;
    row.appendChild(label);

    const meta = document.createElement("span");
    meta.className = "row-meta";
    // Design system §5.2: a collapsed group shows "7 sessions" on the right.
    // ONLY when collapsed: expanded, the sessions are listed below, and the
    // number would be noise there. And not at zero: "0 sessions" fills a
    // place with a word without saying anything; a host without sessions
    // shows nothing.
    //
    // UX spec §7.8: if a session there is waiting, a Waiting pill with the
    // number of waiting sessions appears instead of the number, built like
    // the status pill. Counted with `waitingSessions`, like the window title
    // (only a current, not a stale `waiting` status): no second way of
    // counting.
    const count = host.sessions.length;
    const waiting = host.expanded
      ? 0
      : waitingSessions([host], (h, s) => state.isSessionStatusCurrent(h.id, s.name, socketOf(s))).length;
    const reconnecting = isReconnecting(host);
    if (waiting > 0) {
      // The Waiting pill also takes the place of the state pill. A current
      // waiting status requires a live connection ("Online"), and next to
      // both pills the host name would have hardly any room at 240 px. The
      // row still has the state in `data-state`.
      const word = t("sidebar.host.waitingCount", { count: String(waiting) });
      meta.appendChild(buildStatusPill({ kind: "waiting", shape: "waiting", word, title: word }));
    } else {
      if (!host.expanded && count > 0) {
        const countEl = document.createElement("span");
        countEl.className = "row-session-count";
        countEl.textContent =
          count === 1
            ? t("sidebar.host.sessionCountOne")
            : t("sidebar.host.sessionCount", { count: String(count) });
        meta.appendChild(countEl);
      }
      // UI v2 spec §7.3: shape and word sit together in a pill, two
      // channels (`appendIndicator` writes both) with a surface of their own
      // around them. The class names the state too, so that `styles.css`
      // can fill the pill differently per state without a second switch.
      // While reconnecting, the quiet line below says that the app tries
      // again by itself.
      const { shown, cls, label: stateLabel } = hostIndicator(host.state, reconnecting);
      const pill = document.createElement("span");
      pill.className = `state-pill state-pill--${shown}`;
      appendIndicator(pill, cls, stateLabel);
      meta.appendChild(pill);
    }
    row.appendChild(meta);

    row.addEventListener("click", () => {
      // Through AppState, see the header comment; the redraw comes from the
      // notification.
      state.setHostExpanded(host.id, !host.expanded);
    });
    block.appendChild(row);

    block.appendChild(buildHostActions(host));

    // BETWEEN the toolbar and the notice: the question belongs to the action
    // just triggered, the notice to the host's state. A failed host is a
    // likely candidate for removal, so both can be shown at once, and then the
    // question comes first.
    if (pendingRemoveHostId === host.id) {
      block.appendChild(buildRemoveConfirm(host));
    }

    // UX spec §5.4, §5.7: during the series of attempts only the quiet line,
    // no box. When the series ends (after the fifth failure, or at once on an
    // error that is not retried) the box with "Retry" is back.
    if (reconnecting) {
      block.appendChild(buildQuietLine("host-quiet", t("sidebar.state.reconnecting")));
    } else if (host.state === "failed") {
      block.appendChild(buildHostNotice(host));
    }
    const listNotice = buildSessionListNotice(host);
    if (listNotice) block.appendChild(listNotice);
    const controlNotice = buildControlNotice(host);
    if (controlNotice) block.appendChild(controlNotice);

    if (host.expanded) {
      for (const session of host.sessions) {
        if (socketOf(session) === "app") block.appendChild(buildSessionRow(host, session));
      }
      // Standard-socket spec 2026-10-25 §6.2, §7: below them the sessions of
      // the default socket, only if there are any, its error box, and a
      // server version the app does not attach to, as the reason for an
      // empty group.
      const foreign = host.sessions.filter((session) => socketOf(session) === "default");
      const unsupported = host.state === "connected" ? state.unsupportedDefaultVersion(host.id) : null;
      const tmuxNotice = buildSessionListNotice(host, "default");
      if (foreign.length > 0 || unsupported !== null || tmuxNotice) {
        const group = document.createElement("p");
        group.className = "sb-group-label";
        group.textContent = t("sidebar.group.tmux");
        block.appendChild(group);
      }
      if (tmuxNotice) block.appendChild(tmuxNotice);
      if (unsupported !== null) {
        const note = document.createElement("p");
        note.className = "sb-empty-hint tmux-unsupported";
        note.textContent = t("sidebar.tmux.unsupported", { version: unsupported });
        block.appendChild(note);
      }
      for (const session of foreign) block.appendChild(buildSessionRow(host, session));
    }

    // Every part of the card with buttons is a group with the host's name, for
    // the same reasons as in `buildSessionRow`; the card itself is none. The
    // question before Remove names the host in its own text.
    for (const part of block.querySelectorAll(".host-actions, .host-notice, .session-list-empty")) {
      part.setAttribute("role", "group");
      part.setAttribute("aria-label", host.label);
    }

    return block;
  }

  // --- Roving in the list ---------------------------------------------------
  //
  // The POINTER is a `data-focus-key` VALUE, not an element reference, which
  // would not survive `list.replaceChildren()`.
  //
  // Pointer and focus restore are TWO things with DIFFERENT rules when their
  // target disappears. The restore falls back only to the host row of the
  // SAME host (for a row of the waiting lane, its owner host); after a
  // confirmed removal of that host through this sidebar it goes to "Add
  // host", and otherwise it focuses NOTHING (a guessed neighbour would
  // quietly invite a wrong action, with "Remove" within reach). The pointer,
  // by contrast, MUST fall on some survivor, or the list has no tab stop at
  // all. Merging both into one variable breaks one of the two promises.
  let rovingKey: string | null = null;

  /** The only writer of `rovingKey`, and so the one place where a change of
   * the OWNING host can be noticed at all. A before-and-after comparison
   * inside `applyListRoving` would not do: `moveListTo` and the `focusin`
   * sync set the pointer BEFORE they call it, so in exactly the two paths
   * that really change the host the comparison would see no difference. */
  function setRovingKey(next: string | null): void {
    const previousHostId = owningHostId();
    rovingKey = next;
    // Only the place WITHIN a toolbar is kept, never the host (`owningHostId()`
    // derives it anew each time). If the host changes, the new toolbar starts
    // at the first button again: its buttons are different ones.
    if (owningHostId() !== previousHostId) toolbarIndex = 0;
  }

  /** The navigable entries of the list in document order: the rows of the
   * waiting lane with "+n more" and "Clear", the host rows and, for an expanded host,
   * its session rows. Derived FROM THE DOM, not rebuilt from `state.hosts`:
   * `buildHostBlock` already decides which rows are drawn, and a second
   * definition of the same rule would have to be kept in sync. */
  function listEntries(): HTMLElement[] {
    return Array.from(list.querySelectorAll<HTMLElement>(".ab-row"));
  }

  /** The only writer of `tabindex="0"` in the list; the rows themselves are
   * always built with `-1` (the same rule as in the menu). */
  function applyListRoving(takeFocus: boolean): void {
    const entries = listEntries();
    if (entries.length === 0) { setRovingKey(null); return; }
    let index = entries.findIndex((e) => e.dataset.focusKey === rovingKey);
    // Unknown pointer: the first host row, not the first row of the waiting
    // lane; otherwise the list's tab stop would be in the lane.
    if (index === -1) index = Math.max(0, entries.findIndex((e) => e.classList.contains("row-host")));
    entries.forEach((e, i) => { e.tabIndex = i === index ? 0 : -1; });
    setRovingKey(entries[index].dataset.focusKey ?? null);
    // The toolbar's tab stop is DERIVED, so it is assigned again on EVERY
    // move of the pointer. Here rather than at each caller: `moveListTo`, the
    // two `focusin` syncs and `render()` all pass through here.
    applyToolbarRoving(false);
    if (takeFocus) entries[index].focus();
  }

  function moveListTo(index: number): void {
    const entries = listEntries();
    if (entries.length === 0) return;
    const clamped = Math.max(0, Math.min(entries.length - 1, index));
    setRovingKey(entries[clamped].dataset.focusKey ?? null);
    applyListRoving(true);
  }

  /** The host of a HOST ROW, `null` for any other row. Told apart by
   * `data-host-id`, which only `buildHostBlock` sets. */
  function hostOfRow(row: HTMLElement): Host | null {
    const hostId = row.dataset.hostId;
    if (hostId === undefined) return null;
    return state.hosts.find((h) => h.id === hostId) ?? null;
  }

  // ONCE on `list`, not per row: `list` survives every redraw (only its
  // children are replaced), so nothing needs removing per row. Navigates
  // through the list of entries, never through `event.target`.
  list.addEventListener("keydown", (event) => {
    if (disposed) return;
    const entries = listEntries();
    const active = document.activeElement;

    const current = active instanceof HTMLElement ? entries.indexOf(active) : -1;
    if (current === -1) {
      // The focus is in a button, not in a row. The buttons of the session
      // row still belong here: `→` from the row reaches them, and without a
      // way back they would be a dead end. The toolbar and the notices are
      // none of the list's business.
      //
      // There are up to TWO buttons (close and kill), and sometimes only
      // one, hence a model rather than fixed wiring to `.session-close-btn`:
      // `→` goes to the next button, `←` to the previous one and from the
      // first back into the row.
      //
      // Bounded by `.session-acts`, not by the class `host-action-btn`: the
      // icon buttons do not carry it (see `buildActionButton`). The bound
      // MUST stay: the kill question is a child of `.sb-session-row` too and
      // brings two buttons of its own, with their own two-neighbour model.
      if (!(active instanceof HTMLElement)) return;
      const rowWrap = active.closest(".sb-session-row");
      const actsWrap = active.closest(".session-acts");
      if (!rowWrap || !actsWrap) return;
      const buttons = Array.from(actsWrap.querySelectorAll<HTMLElement>("button"));
      const at = buttons.indexOf(active);
      if (at === -1) return;
      if (event.key === "ArrowRight") {
        event.preventDefault();
        buttons[at + 1]?.focus();
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (at === 0) rowWrap.querySelector<HTMLElement>(".ab-row")?.focus();
        else buttons[at - 1]?.focus();
      }
      return;
    }
    const row = entries[current];
    switch (event.key) {
      case "ArrowDown": event.preventDefault(); moveListTo(current + 1); return;
      case "ArrowUp": event.preventDefault(); moveListTo(current - 1); return;
      case "Home": event.preventDefault(); moveListTo(0); return;
      case "End": event.preventDefault(); moveListTo(entries.length - 1); return;
      case "ArrowRight": {
        event.preventDefault();
        const host = hostOfRow(row);
        if (host === null) {
          // A session row: going in means into the FIRST button.
          //
          // On an OPEN session that is "Close terminal": the destructive
          // button comes after it, so `→` does not land on that one first.
          // On a closed session "End session…" is the only one and so has to
          // be the first; the order cannot help there, and only the question
          // protects the user. NO detour through `focusSessionAction` is
          // needed here: the row has the focus, so `:focus-within` already
          // applies, and the actions are visible.
          row.closest(".sb-session-row")
            ?.querySelector<HTMLElement>(".session-acts button")
            ?.focus();
        } else if (!host.expanded) {
          // As in the click handler: through AppState; the redraw comes from
          // the notification.
          state.setHostExpanded(host.id, true);
        } else if (entries[current + 1]?.classList.contains("row-session")) {
          // The document order guarantees that it belongs to this host: the
          // entry right after a host row is that host's first session. An
          // expanded host WITHOUT sessions so ends up doing nothing by
          // itself: the next entry is then a host row, and that is not a
          // step "into" this one.
          moveListTo(current + 1);
        }
        return;
      }
      case "ArrowLeft": {
        event.preventDefault();
        const host = hostOfRow(row);
        // On a SESSION ROW `←` does nothing: the way back from the row's
        // buttons is handled above, and `↑` reaches the host row anyway. The
        // same on a host row that is already collapsed.
        if (host === null || !host.expanded) return;
        state.setHostExpanded(host.id, false);
        return;
      }
    }

    // The jump by first letter (design system §5.2): EXACTLY ONE character,
    // no buffer. A run of characters would need a timer to clear it again.
    //
    // Space is left out: the rows are `<button>`, and there it activates the
    // row. Keys with Ctrl, Alt or Meta are left alone too: Ctrl+Shift
    // belongs to the app's shortcuts (`isAppChord` in keymap.ts), and without
    // this guard Ctrl+Shift+E would also jump to "e"; other modifier keys are
    // not letters to jump by.
    if (event.key.length !== 1 || event.key === " ") return;
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    const wanted = event.key.toLowerCase();
    // From the entry AFTER the current one, wrapping around: starting at the
    // current one, the pointer would stick to the first match when several
    // names begin alike, and a second key press would do nothing.
    for (let step = 1; step <= entries.length; step += 1) {
      const index = (current + step) % entries.length;
      // Against `.row-label`, not the row: the row's `textContent` contains
      // more text, on a host row the initials at the front and the state
      // word at the end, so "v" would never find "vm-build-01" (initials
      // "B1") there.
      const label = entries[index].querySelector(".row-label")?.textContent ?? "";
      if (!label.toLowerCase().startsWith(wanted)) continue;
      event.preventDefault();
      moveListTo(index);
      return;
    }
    // Nothing matches: the pointer stays where it is.
  });

  // Also ONCE on `list`: the sync for a row that takes the focus by another
  // path, such as entering the list from outside.
  list.addEventListener("focusin", (event) => {
    if (disposed) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const row = target.closest<HTMLElement>(".ab-row");
    if (row === null || !list.contains(row)) return;
    // `focusSidebar()` (Ctrl+Shift+E) takes the first of
    // `focusableElements(...)` in the list OUTSIDE the waiting lane, and its
    // selector matches `button` whatever the `tabindex`, so the focus lands
    // on the first host row whether or not the pointer is on it. Without this
    // sync the next arrow key would jump to a different place.
    setRovingKey(row.dataset.focusKey ?? null);
    applyListRoving(false);
  });

  // --- Roving in the toolbar ------------------------------------------------
  //
  // The same shape for the third time (menu, list, toolbar): an `apply…` as
  // the only writer of the `0`, a `move…To`, a keyboard listener.
  //
  // NO `role="toolbar"`, only a named group (`buildHostBlock`): that role
  // promises a tab stop in every toolbar, and here only the toolbar of the
  // active host has one.

  /** Which host owns the toolbar's tab stop? DERIVED from the list's
   * pointer, never stored on its own: a second variable next to it would
   * mean two owners of the same question, and they would drift apart at the
   * first change of row. A SESSION row counts toward its host.
   *
   * Through `closest`, NOT by taking `rovingKey` apart: its session form is
   * `session:<hostId>/<name>:row`, and `<name>` comes from tmux unfiltered and
   * may contain `:` and `/`. The value is only COMPARED here, as everywhere
   * else in this file. A row of the waiting lane counts toward the host named
   * in its `data-owner-host-id`. */
  function owningHostId(): string | null {
    const entries = listEntries();
    const current = entries.find((e) => e.dataset.focusKey === rovingKey);
    if (!current) return null;
    const block = current.closest(".sb-host-block");
    // Spec 2026-10-19 §7: a row of the waiting lane is in no host block
    // and names its host itself (`data-owner-host-id`).
    if (!block) return current.dataset.ownerHostId ?? null;
    const row = block.querySelector<HTMLElement>(".row-host");
    return row?.dataset.hostId ?? null;
  }

  /** The active host. With the focus in the open `⋯` menu it is the menu's
   * host; with the focus in the list, the host of the roving pointer; else
   * the host of the focused tile; else the host of the roving pointer (which
   * points at an entry whenever the list has one, `applyListRoving`). Read by
   * `main.ts` (`SidebarHandle.activeHostId`, UX spec §7.9). */
  function activeHostId(): string | null {
    const active = document.activeElement;
    // The menu is attached to `root`, not to `list`. Without this line, focus
    // in the menu would make the host of the focused tile the active one
    // instead of the menu's host.
    if (menuEl !== null && active instanceof Node && menuEl.contains(active)) return openMenuHostId;
    const focusInList = active instanceof HTMLElement && list.contains(active);
    return focusInList ? owningHostId() : (state.hostIdOfTile(state.focusedTile) ?? owningHostId());
  }

  // --- A press in the list --------------------------------------------------
  //
  // A press of the primary button delays the redraw until its click has
  // arrived (`requestRender`): if the pressed row left the document before
  // the release, the click would be lost. Every host card shows its toolbar
  // (status display spec 2026-11-14 §2), so the press marks nothing on
  // screen. Focus and roving pointer move as always; the press is not
  // intercepted.

  /** The host that was active at the press; `undefined` while no press is
   * running. Only that flag is read: the held-back redraw depends on it. */
  let frozenHostId: string | null | undefined;
  let pressEndTimer: ReturnType<typeof window.setTimeout> | undefined;

  list.addEventListener("pointerdown", (event) => {
    if (disposed || event.button !== 0) return;
    // A press on the list itself (its scrollbar) or in a `select` does not
    // reliably deliver its release to the window; the press would then never
    // end, and every redraw would wait `PENDING_RENDER_MAX_MS`.
    const target = event.target;
    if (target === list || (target instanceof Element && target.closest("select"))) return;
    window.clearTimeout(pressEndTimer);
    // A new press before the previous one has caught up keeps what is shown,
    // and the catch-up waits for ITS end.
    if (frozenHostId === undefined) frozenHostId = activeHostId();
  });

  // Between the two clicks of a double click the redraw held back by the
  // first press catches up and can move the rows, so the second click could
  // hit a neighbouring row. In the list a second click (`detail` > 1)
  // therefore does nothing; a click from the keyboard has `detail` 0 and
  // stays. In the capture phase, before any listener of a row.
  list.addEventListener(
    "click",
    (event) => {
      if (event.detail <= 1) return;
      event.preventDefault();
      event.stopPropagation();
    },
    true,
  );

  /** The second press of a double click takes no focus. Its click does
   * nothing (above), but its `mousedown` would pull the focus to the element
   * below it (after the catch-up often the neighbouring row or "New
   * session") instead of leaving it where the first click put it, mostly in
   * the terminal of the chosen tile. Typed letters would then move the
   * list's pointer, and Enter would act on that row. A field and selectable
   * text keep their second press: there it selects a word, and the third a
   * line. */
  function onListMouseDown(event: MouseEvent): void {
    if (event.detail <= 1) return;
    const target = event.target;
    if (target instanceof Element && (target.closest("input, textarea, select") || inSelectableText(target))) return;
    event.preventDefault();
  }

  /** Does styles.css keep the text under `target` selectable? The answer
   * lives only there (`user-select`, the list after `html, body`), not as a
   * second list of selectors here. From `target` up to the list, the first
   * value that is not `auto` decides: `auto` means "as the parent". Whether
   * an engine inherits the value (Chromium) or not (the CSS spec, jsdom),
   * the first other value is the same. */
  function inSelectableText(target: Element): boolean {
    for (let node: Element | null = target; node !== null; node = node.parentElement) {
      const value = getComputedStyle(node).getPropertyValue("user-select");
      if (value !== "" && value !== "auto") return value !== "none";
      if (node === list) break;
    }
    return false;
  }
  list.addEventListener("mousedown", onListMouseDown, true);

  /** After the release, a tap by touch or pen waits for its click
   * (`onPressEnd`); at most this long, in case none comes. */
  const TAP_CLICK_WAIT_MS = 500;
  /** A tap is released, and its click is still to come. */
  let awaitingTapClick = false;

  /** On the window, so that a release outside the list counts too. With the
   * mouse the click follows `pointerup` in the same task; only after it, in the
   * next timer, does the held-back redraw catch up. With touch and pen Chromium
   * delivers `mousedown`, the focus change and the click only from the tap
   * gesture, after `pointerup`: ending the press there would run the held-back
   * redraw before the click, and it could remove or move the tapped row, so the
   * tap could land on another row or be lost. Such a press therefore ends only
   * with its click (`onTapClick`), or, without a click (dragged or held long),
   * after `TAP_CLICK_WAIT_MS`. The press also ends when the window loses focus:
   * a release after Alt+Tab never arrives here, and the press would otherwise
   * last until the next one ends. */
  function onPressEnd(event: Event): void {
    if (frozenHostId === undefined) return;
    const tap = event.type === "pointerup" && event instanceof PointerEvent &&
      (event.pointerType === "touch" || event.pointerType === "pen");
    awaitingTapClick = tap;
    endPressAfter(tap ? TAP_CLICK_WAIT_MS : 0);
  }

  function onTapClick(): void {
    if (!awaitingTapClick) return;
    awaitingTapClick = false;
    endPressAfter(0);
  }

  function endPressAfter(ms: number): void {
    window.clearTimeout(pressEndTimer);
    pressEndTimer = window.setTimeout(() => {
      awaitingTapClick = false;
      frozenHostId = undefined;
      if (disposed) return;
      // The redraw that arrived during the press catches up now.
      if (renderPending) render();
    }, ms);
  }

  /** The longest a redraw waits for the end of a press. A press whose release
   * never arrives would otherwise keep the list out of date until the next
   * click anywhere in the window. */
  const PENDING_RENDER_MAX_MS = 2000;

  /** A redraw on a notification (`state.subscribe`, the waiting lane). During
   * a press in the list it waits until after the press's click
   * (`endPressAfter`): if the pressed row left the document before the
   * release, Chromium would send no click at all, neither to the old row nor
   * to the new one nor to the list, and the click would be lost without a
   * trace (measured, see sidebar spec 2026-11-14 §2.2). Putting the same
   * nodes back in does not help either. Where a listener calls `render()`
   * itself (the buttons of the questions, the notices), it still redraws at
   * once: the click has arrived by then. What goes through the state or the
   * lane (expanding or collapsing a host, "+n more") follows a press in the
   * next timer. */
  function requestRender(): void {
    if (disposed) return;
    if (frozenHostId === undefined) {
      render();
      return;
    }
    if (renderPending) return;
    renderPending = true;
    pendingRenderTimer = window.setTimeout(() => {
      if (!disposed && renderPending) render();
    }, PENDING_RENDER_MAX_MS);
  }
  window.addEventListener("pointerup", onPressEnd);
  window.addEventListener("pointercancel", onPressEnd);
  // Without capture: `blur` does not bubble, so this listener sees only the
  // window losing focus, not an element losing it during the press itself.
  window.addEventListener("blur", onPressEnd);
  window.addEventListener("click", onTapClick);

  /** Keeps only WHICH button within the toolbar; the host comes from
   * `owningHostId()`. If the host changes, the index falls back to 0
   * (`setRovingKey`). */
  let toolbarIndex = 0;

  /** The USABLE buttons of ONE toolbar: the one definition that the roving,
   * the keyboard listener and the `focusin` sync all follow. "New session"
   * and "Reload sessions" can be `disabled`, so there are two sets; if one
   * of the three places counted over the full set and another over this
   * one, their indices would drift apart, and `←` would get stuck at the `⋯`
   * button. A disabled button takes no focus, so a tab stop on it would be a
   * dead end. */
  function toolbarButtonsOf(actions: HTMLElement): HTMLElement[] {
    return Array.from(actions.querySelectorAll<HTMLButtonElement>("button")).filter(
      (b) => !b.disabled,
    );
  }

  /** The only writer of `tabindex="0"` in the toolbars; the buttons
   * themselves are always built with `-1` (the same rule as in the menu and
   * the list). */
  function applyToolbarRoving(takeFocus: boolean): void {
    const hostId = owningHostId();
    for (const actions of list.querySelectorAll<HTMLElement>(".host-actions")) {
      const block = actions.closest(".sb-host-block");
      const owns = block?.querySelector<HTMLElement>(".row-host")?.dataset.hostId === hostId;
      // FIRST all to `-1`, then the tab stop: a disabled button is not in
      // `buttons` and would otherwise keep a `0` from an earlier pass, a tab
      // stop that nobody can reach.
      for (const b of actions.querySelectorAll<HTMLElement>("button")) b.tabIndex = -1;
      const buttons = toolbarButtonsOf(actions);
      const index = Math.max(0, Math.min(buttons.length - 1, toolbarIndex));
      buttons.forEach((b, i) => { b.tabIndex = owns && i === index ? 0 : -1; });
      if (owns && takeFocus) buttons[index]?.focus();
    }
  }

  /** The buttons of the OWNING host's toolbar, derived like `menuItems()` and
   * `listEntries()`, not passed in from outside. As a parameter,
   * `moveToolbarTo` would bound against the FOCUSED toolbar while
   * `applyToolbarRoving` focuses the owning host's: two sources for the same
   * question. The `focusin` sync below makes sure that both mean the same;
   * this derivation makes sure that there is only one. */
  function toolbarButtons(): HTMLElement[] {
    const hostId = owningHostId();
    if (hostId === null) return [];
    for (const actions of list.querySelectorAll<HTMLElement>(".host-actions")) {
      const block = actions.closest(".sb-host-block");
      if (block?.querySelector<HTMLElement>(".row-host")?.dataset.hostId === hostId) {
        return toolbarButtonsOf(actions);
      }
    }
    return [];
  }

  /** Bounded instead of wrapping, like `moveListTo` and unlike the menu:
   * `Home` and `End` reach the ends of this short row directly. */
  function moveToolbarTo(index: number): void {
    const buttons = toolbarButtons();
    if (buttons.length === 0) return;
    toolbarIndex = Math.max(0, Math.min(buttons.length - 1, index));
    applyToolbarRoving(true);
  }

  // The counterpart of the list's `focusin` sync, one level deeper, and the
  // reason it is needed: the list's sync can NOT serve this set as well,
  // because a toolbar button is not inside an `.ab-row`, and its
  // `closest(".ab-row")` is `null`.
  //
  // Without it, pointer and focus would drift apart as soon as the focus
  // enters a toolbar without the list moving, and that is an everyday path:
  // `closeMenu()` gives the focus back to the `⋯` button while the pointer
  // has stayed at ANOTHER host. The next arrow key would then jump into that
  // host's toolbar, one button away from Connect/Disconnect.
  list.addEventListener("focusin", (event) => {
    if (disposed) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const actions = target.closest<HTMLElement>(".host-actions");
    if (actions === null || !list.contains(actions)) return;
    // Through `toolbarButtonsOf`, like the roving itself: `toolbarIndex`
    // counts in THIS set (see `toolbarButtonsOf`).
    const index = toolbarButtonsOf(actions).indexOf(target);
    if (index === -1) return;
    const hostRow = actions.closest(".sb-host-block")?.querySelector<HTMLElement>(".row-host");
    if (!hostRow) return;
    // ONLY on a real change of host, and so through `owningHostId()` rather
    // than always: if the pointer already belongs to this host, it may be
    // on a SESSION row (which counts toward its host). Pulling it to the host
    // row would then take the user's place in the list: whoever tabs into
    // the toolbar briefly and back would land on the host row instead of
    // where they started.
    //
    // FIRST the pointer, THEN the place: `setRovingKey` resets
    // `toolbarIndex` to 0 when the owning host changes, so the reverse order
    // would erase exactly the place to be taken over here.
    if (owningHostId() !== hostRow.dataset.hostId) {
      setRovingKey(hostRow.dataset.focusKey ?? null);
    }
    toolbarIndex = index;
    // `false`: ONLY assign the tab stops again. The focus already is where
    // it belongs; `true` would move it to the list's row.
    applyListRoving(false);
  });

  // The SECOND keyboard listener on `list`, next to the list's own, and
  // bounded against it on purpose: that one acts on the rows and on the
  // buttons in a session row's `.session-acts`; this one ONLY within a
  // `.host-actions`. The two sets do not overlap (those buttons are in
  // `.sb-session-row`, never in a toolbar), so no key is used twice. Decided
  // by the FOCUS, not by `event.target`: the pointer of this toolbar is the
  // focus.
  list.addEventListener("keydown", (event) => {
    if (disposed) return;
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) return;
    const actions = active.closest<HTMLElement>(".host-actions");
    if (actions === null) return;
    // The same set that `moveToolbarTo` below counts in (see
    // `toolbarButtonsOf`); otherwise `current + 1` would count in another
    // sequence.
    const buttons = toolbarButtonsOf(actions);
    const current = buttons.indexOf(active);
    if (current === -1) return;
    switch (event.key) {
      case "ArrowRight": event.preventDefault(); moveToolbarTo(current + 1); break;
      case "ArrowLeft": event.preventDefault(); moveToolbarTo(current - 1); break;
      case "Home": event.preventDefault(); moveToolbarTo(0); break;
      // `Number.MAX_SAFE_INTEGER` instead of `buttons.length - 1`: the length
      // belongs to the set that `moveToolbarTo` bounds against, and that
      // function derives the set itself. The bound there turns this into the
      // last button.
      case "End": event.preventDefault(); moveToolbarTo(Number.MAX_SAFE_INTEGER); break;
    }
  });

  /** Keeps the keyboard focus across the full redraw. What is kept is the
   * stable KEY (`data-focus-key`, see `focusKey`), not the element
   * reference: `replaceChildren()` removes that element from the document,
   * and `.focus()` on it would do nothing.
   *
   * Only if the focus was in this sidebar BEFORE: `render()` runs on EVERY
   * change of state, also while a dialog is open or a terminal has the
   * focus. Without this guard the fix would be worse than the bug: the
   * sidebar would pull the focus out of a running terminal.
   *
   * If the counterpart is disabled or the key is not found again, the host
   * row of the same host takes the focus (for a row of the waiting lane, its
   * owner host); it is not a destructive target. If that row is gone too,
   * the focus goes to "Add host" when the host was just removed through this
   * sidebar; otherwise NOTHING is focused. A guessed neighbour would quietly
   * invite a wrong action: the focus on an element the user did not choose,
   * with "Remove" within reach. */
  function render(): void {
    // This settles a deferred redraw, whoever renders.
    renderPending = false;
    window.clearTimeout(pendingRenderTimer);
    for (const [hostId, editor] of controlEditors) {
      const host = state.hosts.find((candidate) => candidate.id === hostId);
      const control = state.controlForHost(hostId);
      if (!host || host.runtimeId !== editor.runtimeId || host.state !== "connected" ||
        control.state === "ready" || control.state === "reconnecting") closeControlEditor(hostId);
      else editor.root.querySelectorAll<HTMLElement>("input, select, button").forEach((element, index) => {
        // Auth changes can introduce credential fields after opening. Assign
        // their key before capturing focus for this render, while DOM is live.
        element.dataset.focusKey = focusKey("host", hostId, `controlForm${index}`);
      });
    }
    if (disposed) return;

    // A question that belongs to a host that no longer exists is dropped:
    // `buildHostBlock` would never build it again, but the state would stay
    // behind and show up again if a host with the same ID came back.
    if (pendingRemoveHostId !== null && !state.hosts.some((h) => h.id === pendingRemoveHostId)) {
      pendingRemoveHostId = null;
    }
    // The key question only while its host is still refused for a changed
    // key: after a new attempt it would answer a question nobody asked.
    if (pendingForgetKeyHostId !== null && !state.hosts.some((h) =>
      h.id === pendingForgetKeyHostId && h.state === "failed" && h.errorCode === "host_key_changed")) {
      pendingForgetKeyHostId = null;
    }

    // The same for the kill question, and for the same reason: the session
    // can disappear while the question is open (a "Reload sessions", or
    // someone else ended it first). If `pendingKillKey` stayed, the question
    // would later appear unasked at a NEW session of the same name: an open
    // "This cannot be undone" nobody asked for.
    //
    // The same when another bound session has the name (ended and
    // created again with the same name between two lists), and when the host
    // is not connected: then the bar is not shown (the button is missing),
    // and after reconnecting it would come back by itself.
    if (
      pendingKillKey !== null &&
      !state.hosts.some(
        (h) =>
          h.state === "connected" &&
          h.sessions.some(
            (s) =>
              sessionKeyOf(s) === pendingKillKey &&
              (pendingKillTarget === null || maySameSession(killTargetOf(s), pendingKillTarget)),
          ),
      )
    ) {
      pendingKillKey = null;
      pendingKillTarget = null;
    }

    const active = document.activeElement;
    // Rows of the waiting lane and "+n more" are in no host block; they
    // name their host themselves (`data-owner-host-id`, waiting-lane.ts).
    const focusedHostId = active instanceof HTMLElement && list.contains(active)
      ? active.closest(".sb-host-block")?.querySelector<HTMLElement>(".row-host")?.dataset.hostId ??
        active.dataset.ownerHostId
      : undefined;
    const keyToRestore =
      active instanceof HTMLElement && el.contains(active) ? (active.dataset.focusKey ?? null) : null;

    // MVP spec §3.3, step M0.4: this block keeps the value and the selection
    // of a FOCUSED input across the redraw, such as the passphrase or
    // password field of a notice (see `buildHostNotice`; `credentialDrafts`
    // keeps that value even without focus). The same guard as `keyToRestore`
    // above (the same `active` source), narrowed to `HTMLInputElement`.
    // `value`, `selectionStart` and `selectionEnd` MUST be read BEFORE
    // `list.replaceChildren()`: the removed element keeps its properties, but
    // `document.activeElement` would no longer be this element afterwards.
    const activeInput = active instanceof HTMLInputElement && el.contains(active) ? active : null;
    const inputToRestore = activeInput
      ? { value: activeInput.value, start: activeInput.selectionStart, end: activeInput.selectionEnd }
      : null;

    list.replaceChildren();
    // Spec 2026-10-19 §7: the waiting lane sits above the hosts.
    const laneEl = lane.build(keyToRestore?.startsWith("lane:") ?? false);
    if (laneEl) list.appendChild(laneEl);
    renderedNotices.clear();
    renderedCredentials.clear();
    for (const host of state.hosts) {
      list.appendChild(buildHostBlock(host));
    }
    for (const key of expandedNotices) {
      if (!renderedNotices.has(key)) expandedNotices.delete(key);
    }
    for (const key of credentialDrafts.keys()) {
      if (!renderedCredentials.has(key)) credentialDrafts.delete(key);
    }

    // UI v2 spec §9.1: an empty list says what will appear here and points to
    // the first-run view on the right.
    // In the flow of the list (no control of its own): the way there is the
    // "Add host" button in the head, which is a tab stop anyway.
    if (state.hosts.length === 0) {
      const hint = document.createElement("p");
      hint.className = "sb-empty-hint";
      hint.textContent = t("sidebar.empty.hint");
      list.appendChild(hint);
    }

    // An `if` block instead of an early return: the menu section below has
    // to run ALSO when there is nothing to restore, and that is the usual
    // case, because the focus is mostly outside this sidebar (in the
    // terminal). With an early return the menu would stay at its old place
    // in exactly these cases.
    if (keyToRestore !== null) {
      // Compared through the property rather than with an attribute
      // selector: a session name comes from tmux and goes into the key
      // unfiltered; a selector string would have to escape it, and this
      // comparison does not need to.
      const target = Array.from(el.querySelectorAll<HTMLElement>("[data-focus-key]")).find(
        (node) => node.dataset.focusKey === keyToRestore,
      );
      // Through `focusSessionAction`, not directly: a session action is under
      // `visibility: hidden` while the row is neither selected nor hovered
      // nor focused. For any other target, a toolbar button included, it is
      // a plain `focus()` (see there).
      //
      // `focus()` on a disabled counterpart would do nothing (the host
      // disconnected while "New session" had the focus), and a missing one
      // (its notice or its session is gone) cannot take it; in both cases
      // the focus would fall to <body>. Then the host row of the same host
      // takes it, or "Add host" after a removal (see the doc comment).
      const usable = target && !target.matches(":disabled") ? target : null;
      const hostRow = !usable && focusedHostId ? findByKey(focusKey("host", focusedHostId, "row")) : null;
      if (usable) focusSessionAction(usable);
      else if (hostRow) hostRow.focus();
      else if (
        focusedHostId && (removalsInFlight.has(focusedHostId) || removalsAwaitingRender.has(focusedHostId)) &&
        !state.hosts.some((host) => host.id === focusedHostId)
      ) addButton.focus();
      // `inputToRestore` is set only if `active` (the same source as
      // `keyToRestore`) was an `HTMLInputElement`, so `target` has the
      // same key; for a notice it is the freshly built passphrase or
      // password field, as long as `buildHostNotice` builds the same field
      // again for the unchanged `authKind`.
      if (inputToRestore && target instanceof HTMLInputElement) {
        target.value = inputToRestore.value;
        if (inputToRestore.start !== null && inputToRestore.end !== null) {
          target.setSelectionRange(inputToRestore.start, inputToRestore.end);
        }
      }
    }
    // The focus restore above needed it; from here on only
    // `removalsInFlight` counts.
    removalsAwaitingRender.clear();

    // The menu survives the redraw, its button does not: `render()` builds
    // it anew. So measure again, set `aria-expanded` on the NEW button again,
    // and close the menu if the button can no longer be found (the host is
    // gone then).
    if (menuEl && openMenuHostId !== null) {
      const anchor = moreButtonFor(openMenuHostId);
      if (!anchor) closeMenu(false);
      else {
        anchor.setAttribute("aria-expanded", "true");
        positionMenu();
      }
    }

    // `false`: ONLY assign the tab stop again, do NOT focus. The pointer
    // falls on a survivor if need be (otherwise the list would have no tab
    // stop at all); the focus does not follow it, which is for the restore
    // block above alone to decide. This also assigns the toolbar's tab stop
    // again (it depends on the same pointer), so there is no second call for
    // it here.
    applyListRoving(false);
  }

  const unsubscribe = state.subscribe(requestRender);
  render();

  return {
    dispose() {
      disposed = true;
      credentialDrafts.clear();
      for (const hostId of controlEditors.keys()) closeControlEditor(hostId);
      unsubscribe();
      lane.dispose();
      // First: the listeners on `document` and `window` are NOT inside `el`
      // and would otherwise outlive the cleanup.
      closeMenu(false);
      window.removeEventListener("pointerup", onPressEnd);
      window.removeEventListener("pointercancel", onPressEnd);
      window.removeEventListener("blur", onPressEnd);
      window.removeEventListener("click", onTapClick);
      list.removeEventListener("mousedown", onListMouseDown, true);
      window.clearTimeout(pressEndTimer);
      window.clearTimeout(pendingRenderTimer);
      el.replaceChildren();
    },
    closeMenu() {
      closeMenu(false);
    },
    openControlRepair(hostId: string) {
      const host = state.hosts.find((candidate) => candidate.id === hostId);
      if (!disposed && host) openControlEditor(host, false);
    },
    activeHostId() {
      return disposed ? null : activeHostId();
    },
  };
}
