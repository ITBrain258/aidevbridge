// The tile grid: the main area on the right with up to nine tiles that
// arrange themselves by their number (grid spec 2026-10-19 §4), and maximize.
// Each tile has a fixed `id`; this module keeps everything per `id` (`views`
// below), places the tiles absolutely by `layoutTiles` and mounts
// `TerminalHandle`s only for visible tiles; a hidden tile keeps its handle
// (grid spec 2026-10-19 §8.1). It never writes `state.tiles` itself: which
// session goes into which tile is decided by `AppState` and
// `tile-assignment.ts`, and swaps and moves go through `AppState` methods.
//
// Three things this module CAN get wrong without a test failing at once:
//  1. A terminal that stays visible must NEVER be mounted again, not even
//     when its position changes. `dispose()` closes the PTY channel
//     (`terminal.ts`); a remount would be a fresh `tmux attach` with a full
//     repaint for nothing.
//  2. A tile that becomes hidden (because ANOTHER tile is maximized) keeps
//     its `TerminalHandle` with its channel and WebGL context; `setHidden`
//     only stops the measuring. Restoring closes nothing and opens only what
//     has lost its live channel meanwhile (a reconnected host, a dropped
//     channel; grid spec 2026-10-19 §8.1, §10.2). Disposing and mounting
//     again would need up to 2N - 1 channels for N tiles of a host (same
//     spec, §3), so 15 for eight tiles, against eight PTY slots per
//     connection (`owned_operations.rs`).
//  3. Every change to the pixel size of a tile goes through EXACTLY ONE
//     debounced path, `TerminalHandle.refit()` (`terminal.ts`): never a
//     second debounce of its own here, and never a direct `resize_terminal`
//     call (design system §5.5).

import {
  AppState,
  replacedSince,
  sessionKey,
  sessionKeyOf,
  socketOf,
  type HostState,
  type SessionSocket,
} from "../state/app-state";
import { mountTerminal, type TerminalErrorKind, type TerminalHandle } from "../terminal";
import { createOpenQueue } from "../terminal-open-queue";
import type { ThemeId } from "../theme";
import type { TouchKeyId } from "../touch-keys";
import { icon, type IconName } from "../icons";
import { DEFAULT_KEYMAP, type KeymapAction } from "../keymap";
import { titleWithShortcut } from "./shortcut-title";
import { agentStatusView, buildStatusPill } from "./status-pill";
import type { TerminalMenuTexts } from "./terminal-menu";
import type { TerminalSearchTexts } from "./terminal-search";
import { createTileReattach, type TileReattach } from "./tile-reattach";
import {
  EQUAL_FRACTIONS,
  MIN_TILE_HEIGHT,
  MIN_TILE_WIDTH,
  equalShares,
  layoutTiles,
  moveBoundary,
  rowCounts,
  spaceFor,
  type Rect,
  type Split,
  type TileFractions,
} from "./tile-layout";
import { trackPointerDrag } from "./tile-drag";
import { t } from "../i18n/t";
import { isMacOS } from "../platform";
import type { TranslationKey } from "../i18n/t";

/** Below this width in px the tile header shows only what it must
 * (`.tile--narrow` in styles.css, grid spec 2026-10-19 §8.4): the host gives
 * way, the status pill keeps only its dot and the size chip only the size.
 * The class comes from here and not from a container query, which WKWebView
 * supports only from Safari 16 (see styles.css). */
export const NARROW_TILE_WIDTH = 260;

export interface GridOptions {
  /** An error of a terminal: `text` is the sentence to show (UX spec §6.9,
   * §10), `detail` the raw text of the cause, for "Copy details". */
  onTerminalError: (text: string, detail: string) => void;
  /** Every callback about a session names its socket last
   * (standard-socket spec 2026-10-25 §5): sessions of the same name on the
   * two sockets are different sessions. */
  onCloseTerminal: (hostId: string, name: string, socket: SessionSocket) => void;
  /** Builds a failed host connection up again; signing in lives in
   * `main.ts`. */
  onReconnectHost: (hostId: string) => void;
  /** "New session" in the empty grid. `main.ts` picks the host with the same
   * target host chain as Ctrl+Shift+N (UX spec §7.9); otherwise the button's
   * tooltip "New session (Ctrl+Shift+N)" would not be true. This file decides
   * neither the host nor what the click does. */
  onNewSession: () => void;
  /** A terminal channel ended without anyone closing it
   * (`terminal://connection-lost`). This file does not set the lock itself;
   * it reports the loss. `main.ts` locks the session (unless it reattaches)
   * and asks the host for its session list; the backend calls live there.
   *
   * `reattaching`: the host's connection is alive, and the tile reattaches
   * itself silently (UX spec §5.5). It then shows "Reconnecting…" and must
   * not be locked; if the series fails, the grid reports that through
   * `onTerminalOpenFailed`. */
  onConnectionLost: (hostId: string, name: string, reattaching: boolean, socket: SessionSocket) => void;
  /** `open_terminal` was refused, so the channel never came into being, or a
   * silent reattach series gave up (`giveUpReattach`). Separate from
   * `onTerminalError`, because a failed copy or paste and a failed
   * `resize_terminal` land there as well (see `MountOptions.onOpenFailed`):
   * the caller locks the input on this one, and a failed paste must not do
   * that. As with `onConnectionLost`, this file decides NOTHING from it; it
   * only reports. */
  onTerminalOpenFailed: (hostId: string, name: string, socket: SessionSocket) => void;
  /** The very first `open_terminal` of a newly opened tile failed at a
   * channel limit (grid spec 2026-10-19 §8.3). Called instead of
   * `onTerminalError` and `onTerminalOpenFailed`; `detail` is the raw text
   * for "Copy details". Every other tile stays and reports the sentence
   * through `onTerminalError`, with the lock (same spec, §1, item 1): one
   * that had a channel already, one that was locked when it mounted, and one
   * the user had reattached with "Reconnect" (`closesOnCapacity`). A silent
   * reattach does not call this; its series decides (`giveUpReattach`). */
  onTerminalCapacity: (hostId: string, name: string, detail: string, socket: SessionSocket) => void;
}

export interface GridHandle {
  dispose(): void;
  /** The ONE debounced refit path (design system §5.5) for everything this
   * file does not cause itself, above all the sidebar: its resize handle
   * when the user lets go (`onCommit`), collapsing and expanding it. Lays
   * the tiles out again and calls `TerminalHandle.refit()` on every visible
   * tile. The debounce itself lives in `terminal.ts`, not here: a second
   * timer of its own would be the second path that design system §5.5
   * forbids. */
  refit(): void;
  /** Only the layout, without measuring a terminal: `main.ts` calls it while
   * the sidebar is dragged (`SidebarResizeOptions.onInput`, grid spec
   * 2026-10-19 §4.5); the terminals measure once on release, through
   * `refit`. */
  relayout(): void;
  /** Puts the keyboard focus into the terminal of the focused tile (design
   * system §7.5). Does nothing when no tile is focused, the focused one is
   * hidden, or no terminal is mounted in it.
   *
   * The caller decides WHEN, and that is the whole point: it is called only
   * from a USER ACTION (in `main.ts`: choosing a session, a newly created
   * session, Ctrl+Shift+1-9, maximizing and others), NEVER from `render()`,
   * `reconcile()` or the subscriber. A focus call in the redraw would pass
   * every naive assertion ("after Ctrl+Shift+2 terminal B has the focus")
   * and still pull the cursor out of the sidebar whenever a session list
   * arrives in the background. The same idea as the `takeFocus` flag of the
   * roving tab stops (`sidebar.ts`, `directory-tree.ts`): the wish for the
   * focus travels with the action, not with the state.
   *
   * This file also focuses directly: on a user action (a press on the
   * header, the maximize button, `requestReconnect`), and to keep a focus
   * that would otherwise fall to <body> (the fresh terminal of the same tile
   * in `reconcile`, the neighbour after a close in `renderPass`). It sets no
   * tile target; there is none (grid spec 2026-10-19 §4.7). */
  focusActiveTile(): void;
  /** A key of the touch bar for the terminal of the focused, visible tile
   * (Android spec 2026-10-27 §5.2). Takes no focus: a key such as Esc must
   * not open the on-screen keyboard. */
  sendTouchKey(key: TouchKeyId): void;
  /** Passes the theme on to every mounted tile (UI v2 spec §12.2). No fit(),
   * no `resize_terminal`: xterm only redraws the visible screen. */
  applyTerminalTheme(theme: ThemeId): void;
  /** Passes the font size on to every mounted tile (UX spec §6.7). Unlike
   * the theme it changes columns and rows, so each tile adapts itself
   * through its debounced path (`TerminalHandle.setFontSize`); there is no
   * second timer here. A tile mounted later reads the size from
   * `terminal-prefs` when it is built. */
  applyTerminalFontSize(size: number): void;
  /** Moves the focused tile one position earlier (-1) or later (1) (grid
   * spec 2026-10-19 §5.4); the live region announces it. The keyboard focus
   * stays in the terminal: its node does not move. */
  moveFocusedTile(delta: 1 | -1): void;
  /** Makes a chosen tile easy to find (grid spec 2026-10-19 §6.2). Called
   * only from a user action (choosing a session, Ctrl+Shift+1-9,
   * Ctrl+Shift+Up/Down), never from `render`; a click into a tile does not
   * cause it. */
  revealTile(id: number): void;
}

/** How long the chip "Copied" stays in the tile header (UX spec §6.1). */
const COPIED_CHIP_MS = 1200;

/** How long the sentence about a failed open waits. When a connection breaks,
 * an open that is under way fails a few milliseconds before
 * `terminal://transport-lost` arrives (5 to 9 ms on a real host). The host
 * row and the lock strip then name the reason, and the tile opens again with
 * the new connection; the sentence would guess at a wrong cause and stay. */
export const OPEN_ERROR_DELAY_MS = 300;

/** From this much movement in px on, a press on the tile header becomes a
 * drag; below it, it stays a click (grid spec 2026-10-19 §5.4). */
const HEAD_DRAG_THRESHOLD = 4;

/** How long the outline lights up when a tile is revealed (grid spec
 * 2026-10-19 §6.3). */
const FLASH_MS = 600;

/** Below these, a tile counts as narrow (grid spec 2026-10-19 §8.4). */
const NARROW_COLS = 80;
const NARROW_ROWS = 20;

/** The fixed keys of the clipboard (UX spec §6.1, §8.3). They are not in
 * `DEFAULT_KEYMAP`, because they work without Shift (`terminal-clipboard.ts`),
 * like the Esc row of the Shortcuts page. */
const CLIPBOARD_COPY_KEY = "Ctrl+C";
const CLIPBOARD_PASTE_KEY = "Ctrl+V";

/** The sentence for each error path of the terminal (UX spec §6.9, §10).
 * `terminal.ts` reports only the kind; this file knows the texts and the
 * session name. */
function terminalErrorText(kind: TerminalErrorKind, session: string, detail: string): string {
  switch (kind) {
    case "open":
      return isShellTerminalError(detail)
        ? t("terminal.openFailedShell", { session })
        : t("terminal.openFailed", { session });
    case "copy":
      return t("terminal.copyFailed");
    case "paste":
      return t("terminal.pasteFailed");
    case "input":
      return t("terminal.inputFailed", { session });
    case "resize":
      return t("terminal.resizeFailed", { session });
  }
}

/** The raw texts of the channel limits as the frontend sees them
 * (`open_terminal` returns `Result<(), String>`; grid spec 2026-10-19 §8.3):
 * pending opens per host (`commands.rs`), closing pumps (`connection.rs`),
 * exec and PTY channels (`owned_operations.rs`, worded in
 * `operation_control.rs`). Backend tests pin the wording of all four
 * (`terminal_ownership_tests.rs`, `connection/tests.rs`,
 * `operation_control.rs`, `operation_tests.rs`); if it changes all the same,
 * the message falls back to the general sentence.
 * `capacity-errors.contract.test.ts` checks that each entry appears verbatim
 * in the Rust sources. */
export const CAPACITY_ERRORS: readonly string[] = [
  "too many terminal setups are already pending for this host",
  "too many terminal output tasks are still closing",
  "The SSH command failed (admission, capacity).",
  "Terminal operation failed during Admission: Capacity",
];

export function isCapacityError(detail: string): boolean {
  return CAPACITY_ERRORS.some((text) => detail.includes(text));
}

/** Raw backend texts that often have the host's shell behind them: tmux did
 * not confirm the attach although there was time left
 * (`ATTACH_NOT_CONFIRMED` in `commands.rs`). Measured on a real host: if the
 * shell prints only when it has a terminal, the host check and the session
 * list notice nothing, and opening fails this way (shell output report
 * 2026-11-16 in `docs/messungen/`, section 1).
 * `capacity-errors.contract.test.ts` checks that each entry appears in the
 * Rust sources. */
export const SHELL_TERMINAL_ERRORS: readonly string[] = ["attach wrapper was not confirmed"];

export function isShellTerminalError(detail: string): boolean {
  return SHELL_TERMINAL_ERRORS.some((text) => detail.includes(text));
}

/** The labels and shortcuts of the terminal menu (UX spec §6.3).
 * `terminal.ts` does not know `en.json` and gets them all from here: the
 * shortcuts come from `DEFAULT_KEYMAP`, except plain Ctrl+C and Ctrl+V, the
 * fixed keys above. */
function terminalMenuTexts(): TerminalMenuTexts {
  return {
    items: {
      copy: { label: t("terminalMenu.copy"), shortcut: CLIPBOARD_COPY_KEY },
      paste: { label: t("terminalMenu.paste"), shortcut: CLIPBOARD_PASTE_KEY },
      selectAll: { label: t("terminalMenu.selectAll") },
      find: { label: t("terminalMenu.find"), shortcut: DEFAULT_KEYMAP["search.local"] },
      moveEarlier: { label: t("terminalMenu.moveEarlier"), shortcut: DEFAULT_KEYMAP["tile.moveEarlier"] },
      moveLater: { label: t("terminalMenu.moveLater"), shortcut: DEFAULT_KEYMAP["tile.moveLater"] },
    },
    fixedShortcuts: {
      copy: DEFAULT_KEYMAP["clipboard.copy"],
      paste: DEFAULT_KEYMAP["clipboard.paste"],
    },
    mouseHint: t(isMacOS() ? "terminalMenu.mouseHintMac" : "terminalMenu.mouseHint"),
  };
}

/** The labels of the search bar (UX spec §6.6). `terminal.ts` knows neither
 * `en.json` nor how `{…}` placeholders are filled in, and gets them finished
 * from here; the counter as a function, so that the template
 * `{current}/{total}` goes through `t` like any other. */
function terminalSearchTexts(): TerminalSearchTexts {
  return {
    placeholder: t("terminal.search.placeholder"),
    count: (current, total) => t("terminal.search.count", { current: String(current), total }),
    atLimit: (limit) => t("terminal.search.atLimit", { limit: String(limit) }),
    none: t("terminal.search.none"),
    prev: t("terminal.search.prev"),
    next: t("terminal.search.next"),
    matchCase: t("terminal.search.matchCase"),
    close: t("terminal.search.close"),
  };
}

interface ResolvedSession {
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
interface BoundIdentity {
  sessionId: number;
  serverPid: number | null;
  serverStartTime: number | null;
}

function boundIdentity(session: ResolvedSession): BoundIdentity | null {
  return session.sessionId === null
    ? null
    : { sessionId: session.sessionId, serverPid: session.serverPid, serverStartTime: session.serverStartTime };
}

/** Compared through `sessionKeyOf()`, not by taking the key apart: outside
 * `app-state.ts` the key is an opaque value (the same pattern as
 * `#releaseSession` in `app-state.ts`). */
function resolveSession(state: AppState, key: string): ResolvedSession | null {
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

interface TileRefs {
  root: HTMLDivElement;
  head: HTMLDivElement;
  badge: HTMLSpanElement;
  focusedFlag: HTMLSpanElement;
  title: HTMLSpanElement;
  host: HTMLSpanElement;
  /** "tmux" next to the host for a session of the default socket
   * (standard-socket spec 2026-10-25 §7); in the narrow header only the
   * symbol stays. */
  tmuxMark: HTMLSpanElement;
  /** A warning triangle and "Disconnected" on the right of the tile header,
   * next to its buttons (design system §8.3, item 1). */
  lockChip: HTMLSpanElement;
  /** The quiet notice "Reconnecting…" with a spinner, in the place of
   * `lockChip` and INSTEAD of the lock strip (UX spec §5.4, §5.5). It sits
   * in the header, so that its coming and going does not change the
   * terminal's size. A resize right after reattaching would make an agent
   * that renders inline lose its history (V12 of spec 2026-07-25), and it
   * would shift the history just delivered (UX spec §5.6). */
  quietChip: HTMLSpanElement;
  /** Its text: "Reconnecting…", or "Opening…" while the terminal waits for a
   * slot (grid spec 2026-10-19 §8.1, `updateTileHead`). */
  quietText: HTMLSpanElement;
  /** A check mark and "Copied" after every copy, left of `lockChip` (UX spec
   * §6.1). Empty while there is nothing to show (`showCopied`). */
  copiedChip: HTMLSpanElement;
  /** "{cols}×{rows} · narrow" in the header (grid spec 2026-10-19 §8.4). */
  narrowChip: HTMLSpanElement;
  /** Its text, shortened in a narrow tile (`chipText`). */
  narrowText: HTMLSpanElement;
  /** The agent slot between the title and the host, for the status pill
   * (UI v2 spec §8.2 and its addendum on the agent status pill). */
  agentSlot: HTMLSpanElement;
  maximizeBtn: HTMLButtonElement;
  /** The icon box whose content switches between `maximize-2` and
   * `minimize-2` (`swapIcon`; UI v2 spec §8.2). */
  maximizeIcon: HTMLSpanElement;
  maximizeLabel: Text;
  closeBtn: HTMLButtonElement;
  /** The 32 px strip between the header and the terminal's viewport (design
   * system §8.3, item 2). */
  lockStrip: HTMLDivElement;
  /** The message line of the strip: a bold "Disconnected" and then
   * `lockMessage`. It is shortened when the tile is too narrow, and so it
   * carries its full text as a tooltip. */
  lockText: HTMLSpanElement;
  lockMessage: Text;
  /** Hidden for a session that has ended (nothing left to attach to, UX spec
   * §5.5) or been replaced (it would attach to the new session; see
   * `TileView.replaced`). */
  lockReconnectBtn: HTMLButtonElement;
  terminal: HTMLDivElement;
}

/** A key hint as a chip: <kbd>Ctrl+Shift+N</kbd> and a word (UI v2 spec
 * §10).
 *
 * `wrap` is the element that IS the chip, not merely a default: in the empty
 * grid the `<li>` itself; when the argument is left out, a new `<span>`. The
 * empty grid's list is `li > kbd + span` (`grid.test.ts` reads the word as the
 * first `span` of each `li`); an extra wrapper in the `<li>` would be that
 * first `span`, with the key AND the word instead of the word alone. */
function keyHint(
  action: KeymapAction,
  wordKey: TranslationKey,
  wrap: HTMLElement = document.createElement("span"),
): HTMLElement {
  wrap.classList.add("key-hint");
  const kbd = document.createElement("kbd");
  kbd.textContent = DEFAULT_KEYMAP[action];
  wrap.appendChild(kbd);
  const word = document.createElement("span");
  word.textContent = t(wordKey);
  wrap.appendChild(word);
  return wrap;
}

/** The text of a header chip, in an element of its own, because
 * `text-overflow` works only in a block container. Directly in the flex chip
 * the text would be an anonymous box, and in a narrow tile it would merely
 * be cut off instead of shortened with an ellipsis (`.tile-chip-text` in
 * styles.css). */
function chipText(text: string): HTMLSpanElement {
  const span = document.createElement("span");
  span.className = "tile-chip-text";
  span.textContent = text;
  return span;
}

/** An icon in a box of fixed size, with `data-icon` for the tests and for
 * swapping. The same pattern as the chevron of the sidebar's host row: the
 * SVG itself carries only paths, so the name goes next to it as a data
 * attribute. */
function iconBox(name: IconName, size = 16): HTMLSpanElement {
  const box = document.createElement("span");
  box.className = "icon-box";
  box.dataset.icon = name;
  box.setAttribute("aria-hidden", "true");
  box.appendChild(icon(name, size));
  return box;
}

function swapIcon(box: HTMLSpanElement, name: IconName): void {
  if (box.dataset.icon === name) return;
  box.dataset.icon = name;
  box.replaceChildren(icon(name));
}

export function mountGrid(el: HTMLElement, state: AppState, opts: GridOptions): GridHandle {
  let disposed = false;
  el.replaceChildren();

  const root = document.createElement("div");
  root.className = "tile-grid-view";

  const gridEl = document.createElement("div");
  gridEl.className = "grid";
  root.appendChild(gridEl);

  // With no tile open, the grid area shows this card, not a black, empty
  // area without text or action (design system §5.6, UI v2 spec §10).
  // Design system §5.6 forbids empty tile frames ("The grid area shows NO
  // empty tile frames"), so the card replaces the WHOLE grid, not a single
  // tile. `hidden` works on it: styles.css sets its `display` only for
  // `.grid-empty:not([hidden])`, with `.grid-empty[hidden]` and the global
  // `[hidden]` rule as a backup, since an author `display` rule would beat
  // the UA rule for `[hidden]`. `.grid` has no `display` rule of its own, so
  // the UA rule is enough there.
  const emptyState = document.createElement("div");
  emptyState.className = "grid-empty";
  emptyState.hidden = true;

  // Placed "a little above the middle" (design system §5.6: at 38 % of the
  // height, not 50 %). Two spacers that grow 38:62 split the available
  // HEIGHT; percentage padding would refer to the WIDTH of the containing
  // block, the wrong axis here.
  const emptySpacerTop = document.createElement("div");
  emptySpacerTop.className = "grid-empty-spacer";
  emptySpacerTop.style.flexGrow = "38";
  emptyState.appendChild(emptySpacerTop);

  const emptyCard = document.createElement("div");
  emptyCard.className = "grid-empty-card";
  const emptyIcon = document.createElement("span");
  emptyIcon.className = "grid-empty-icon";
  emptyIcon.setAttribute("aria-hidden", "true");
  emptyIcon.appendChild(icon("terminal", 32));
  emptyCard.appendChild(emptyIcon);
  const emptyHeading = document.createElement("h2");
  emptyHeading.textContent = t("grid.empty.heading");
  emptyCard.appendChild(emptyHeading);
  const emptyBody = document.createElement("p");
  emptyBody.textContent = t("grid.empty.body");
  emptyCard.appendChild(emptyBody);
  const emptyButton = document.createElement("button");
  emptyButton.type = "button";
  emptyButton.className = "btn btn--primary";
  emptyButton.textContent = t("grid.empty.newSession");
  // The tooltip names Ctrl+Shift+N (UX spec §8.4), and that is true because
  // the click takes the same target host chain as the shortcut (UX spec
  // §7.9, `main.ts`).
  emptyButton.title = titleWithShortcut(t("grid.empty.newSession"), "session.new");
  emptyButton.addEventListener("click", () => {
    if (!disposed) opts.onNewSession();
  });
  emptyCard.appendChild(emptyButton);
  // With no connected host, a muted sentence instead of the button (UI v2
  // spec §10). A greyed-out button would promise an action that is not
  // merely unavailable for now: there is nothing it could act on.
  const emptyConnectFirst = document.createElement("p");
  emptyConnectFirst.className = "grid-empty-connect-first";
  emptyConnectFirst.textContent = t("grid.empty.connectFirst");
  emptyCard.appendChild(emptyConnectFirst);
  // The empty grid shows only shortcuts that work here (UX spec §7.9):
  // search and maximize need a terminal and are left out. "All shortcuts"
  // opens the settings (`settings.open`), which carry the whole list. The
  // `<li>` IS the chip (see `keyHint`), with no extra wrapper.
  const emptyKeys = document.createElement("ul");
  emptyKeys.className = "grid-empty-keys";
  const KEY_ROWS: ReadonlyArray<readonly [KeymapAction, TranslationKey]> = [
    ["session.new", "grid.empty.keys.newSession"],
    ["quickOpen", "grid.empty.keys.quickOpen"],
    ["sidebar.toggle", "grid.empty.keys.sidebar"],
    ["settings.open", "grid.empty.keys.allShortcuts"],
  ];
  for (const [action, wordKey] of KEY_ROWS) {
    emptyKeys.appendChild(keyHint(action, wordKey, document.createElement("li")));
  }
  emptyCard.appendChild(emptyKeys);
  emptyState.appendChild(emptyCard);

  const emptySpacerBottom = document.createElement("div");
  emptySpacerBottom.className = "grid-empty-spacer";
  emptySpacerBottom.style.flexGrow = "62";
  emptyState.appendChild(emptySpacerBottom);

  root.appendChild(emptyState);

  /** Does the empty grid show the button "New session" or the sentence
   * "Connect a host …" (UI v2 spec §10)? Which host gets the session is
   * decided by `main.ts` (UX spec §7.9). */
  function hasConnectedHost(): boolean {
    return state.hosts.some((h) => h.state === "connected");
  }

  // The live region of the grid: the one-time announcement on maximize
  // (design system §7.2), moved tiles and revealed tiles. One lasting element
  // instead of a node created per event: a newly inserted `aria-live` node is
  // not read out reliably, only a change of text in one that is already
  // there.
  const announce = document.createElement("div");
  announce.className = "ab-visually-hidden";
  announce.setAttribute("aria-live", "polite");
  root.appendChild(announce);

  el.appendChild(root);

  /** A running series of silent reattaching (see below). */
  interface ReattachEntry {
    key: string;
    hostId: string;
    name: string;
    socket: SessionSocket;
    /** The connection on which the channel was lost. */
    runtimeId: string;
    /** The session the lost channel was attached to. If the name stands for
     * another session by now, this one has ended (`replacedSince`). */
    identity: BoundIdentity | null;
    series: TileReattach;
    /** The last error of an attempt, held back quietly: for the console when
     * the series gives up, or for the capacity message if it was a channel
     * limit (`giveUpReattach`). */
    lastError: string | null;
  }

  /** Everything the grid keeps per tile, per `id` and not per position:
   * swapping and moving change the position, never this bookkeeping (grid
   * spec 2026-10-19 §4.3). `mountedKey` and `mountedRuntimeId` are set
   * together when a handle is mounted and cleared together when it is
   * disposed; `reconcile` gives the reason for both. `requestReconnect` and
   * `attemptReattach` clear only `mountedKey`, which makes the next
   * `reconcile` dispose the handle and mount a fresh one. */
  interface TileView {
    id: number;
    refs: TileRefs;
    handle: TerminalHandle | null;
    /** The key that `handle` was mounted WITH. */
    mountedKey: string | null;
    /** The runtime ID that `handle` was mounted with. */
    mountedRuntimeId: string | null;
    /** The session key whose disposed terminal had the keyboard focus, until
     * a fresh terminal of the same session is mounted in this tile. */
    refocus: string | null;
    reattach: ReattachEntry | null;
    /** The timer that clears the chip "Copied" again. */
    copiedTimer: number | undefined;
    /** The timer that ends the lighting up. */
    flashTimer: number | undefined;
    /** The lock state of the previous render (`render` refits on a change). */
    lastLocked: boolean;
    /** Did this tile ever have a channel (a successful `open_terminal`)? A
     * tile that had one stays at a channel limit, with the lock strip and
     * "Reconnect" (`closesOnCapacity`; grid spec 2026-10-19 §1, item 1,
     * and §5.8). */
    hadChannel: boolean;
    /** Was this tile's session replaced by one of the same name? Then the
     * lock strip calls it ended and offers no "Reconnect", which would attach
     * to the new one. Cleared by the next channel that attaches. */
    replaced: boolean;
    /** Did the user have this tile reattached with "Reconnect"? The lock is
     * lifted before the fresh terminal mounts (`requestReconnect`), so the
     * mount no longer sees it; this mark records that the tile has offered
     * the way back, even if it never had a channel because its first open
     * failed for another reason (`closesOnCapacity`; grid spec 2026-10-19 §1,
     * item 1). */
    reconnectRequested: boolean;
    /** Does this tile's terminal wait for a slot for its `open_terminal`
     * (`MountOptions.onQueued`; grid spec 2026-10-19 §8.1)? Then the header
     * shows "Opening…" and the input is locked (`updateTileHead`). Belongs to
     * the handle: wherever `view.handle = null` is set, so is
     * `view.queued = false`. */
    queued: boolean;
    /** The rectangle of the last `updateLayout`; `null` while hidden. */
    rect: Rect | null;
  }
  const views = new Map<number, TileView>();

  /** At most four `open_terminal` calls per host at once; the rest wait
   * (grid spec 2026-10-19 §8.1). ONE queue for all terminals of this grid;
   * the key is the runtime ID that `mountTerminal` queues under. The first
   * mount, "Reconnect", a silent reattach and a new connection all mount in
   * `reconcile`, so all of them queue here. */
  const openQueue = createOpenQueue();

  /** Is this view still live? Callbacks of a terminal can arrive after its
   * tile has closed. */
  function isLive(view: TileView): boolean {
    return !disposed && views.get(view.id) === view;
  }

  function buildTile(id: number): TileRefs {
    const tileRoot = document.createElement("div");
    tileRoot.className = "tile";
    tileRoot.dataset.tileId = String(id);
    // The buttons and the terminal have the same names in every tile; the
    // group says whose they are (its name: `updateTileHead`).
    tileRoot.setAttribute("role", "group");
    // `focusin` bubbles both on a click (xterm focuses its inner `<textarea>`
    // from code, which fires `focusin`) and on Tab to a button of the tile:
    // ONE mechanism for mouse AND keyboard instead of separate click and
    // keydown paths. It sets ONLY the focus; there is no tile target (grid
    // spec 2026-10-19 §4.7). `focusActiveTile` fires it after every open
    // too, so it must do no more than focus.
    tileRoot.addEventListener("focusin", () => {
      if (disposed) return;
      // The DOM order follows creation, not display (grid spec 2026-10-19
      // §4.3). So when the keyboard focus moves into ANOTHER tile (say, by
      // Tab), the live region names its number and session. The tile does
      // not light up: that is for choosing a tile (same spec, §6.2). Paths
      // that set the focus in `state` beforehand announce on their own, and
      // nothing is announced twice here: choosing a session and
      // Ctrl+Shift+1-9 (`revealTile`, which lights up), a press on the header
      // (`pointerdown` below) and closing a tile (`render`).
      const entering = state.focusedTile !== id;
      state.focusTile(id);
      if (entering) announceTile(id);
    });
    // A press on the header focuses the tile and can become a drag that swaps
    // it (grid spec 2026-10-19 §4.7, §5.4). Not on the header's buttons
    // (commands), not in the terminal (it focuses through `focusin`), and only
    // with the main button.
    tileRoot.addEventListener("pointerdown", (event) => {
      if (disposed || event.button !== 0) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest(".tile-head") || target.closest(".tile-btn")) return;
      // `preventDefault` leaves the keyboard focus where it was (as at the
      // sidebar's resize handle, `sidebar-resize.ts`); without it the browser
      // would move it to <body> after this listener and undo the `focus()`
      // below. So the press puts the focus into this tile itself (grid spec
      // 2026-10-19 §4.7: the click "focuses", like Ctrl+Shift+1-9); otherwise
      // the keys would still go into the terminal of the tile focused before,
      // while this one looks focused. Click and double click still get
      // through.
      //
      // With no terminal in this tile (the host has failed, is disconnected
      // or still connecting) there is nothing to focus, and `preventDefault`
      // would leave the focus in the terminal of the previous tile: typing
      // and the terminal's chords (Ctrl+Shift+W/F/C, in `terminal.ts`) would
      // still act there. So the focus falls to <body>, as without
      // `preventDefault`.
      //
      // The focus is set in `state` before the terminal gets it, so the
      // terminal's `focusin` sees no change (and without a terminal there is
      // none). When the press changes the tile, it announces the number and
      // session itself (grid spec 2026-10-19 §4.3). The tile does not light
      // up: that is for choosing a tile (same spec, §6.2).
      event.preventDefault();
      const entering = state.focusedTile !== id;
      state.focusTile(id);
      const handle = views.get(id)?.handle;
      if (handle) handle.focus();
      else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      if (entering) announceTile(id);
      startHeadDrag(id, event);
    });

    const head = document.createElement("div");
    head.className = "tile-head";
    // A double click on the header maximizes, like the button and
    // Ctrl+Shift+M (grid spec 2026-10-19 §5.4, §5.6): the button below covers
    // the same action, but the double click is the gesture people expect
    // from tiling layouts. `closest(".tile-btn")` leaves out double clicks ON
    // one of the header's buttons: otherwise a double click on Close would
    // also maximize the tile, and a double click on Maximize would toggle a
    // third time, since the button's own `click` handler already runs
    // twice.
    head.addEventListener("dblclick", (event) => {
      if (disposed) return;
      if (event.target instanceof Element && event.target.closest(".tile-btn")) return;
      state.toggleMaximize(id);
    });

    const badge = document.createElement("span");
    badge.className = "badge";
    head.appendChild(badge);

    // Design system §6.2: "not visible, but required": text for the screen
    // reader, in addition to `aria-current` on the tile itself.
    const focusedFlag = document.createElement("span");
    focusedFlag.className = "ab-visually-hidden";
    focusedFlag.hidden = true;
    head.appendChild(focusedFlag);

    const title = document.createElement("span");
    title.className = "tile-title";
    head.appendChild(title);

    // The agent slot sits between the title and the host (UI v2 spec §8.2).
    // Without status data it is `hidden`, so it takes no flex gap either.
    const agentSlot = document.createElement("span");
    agentSlot.className = "tile-agent";
    agentSlot.hidden = true;
    head.appendChild(agentSlot);

    const host = document.createElement("span");
    host.className = "tile-host";
    head.appendChild(host);

    const tmuxMark = document.createElement("span");
    tmuxMark.className = "tile-tmux";
    tmuxMark.title = t("tile.tmux.title");
    tmuxMark.hidden = true;
    const tmuxWord = document.createElement("span");
    tmuxWord.className = "tile-tmux-word";
    tmuxWord.textContent = t("tile.tmux");
    tmuxMark.append(icon("terminal", 12), tmuxWord);
    head.appendChild(tmuxMark);

    // Design system §8.3, item 1: on the right a chip appears, a warning
    // triangle and a text ("Disconnected", `tile.inputLocked`, UX spec §10).
    // It goes into `.tile-acts` before the header's buttons, so that the
    // group's `margin-left: auto` pulls it to the right edge with them (the
    // same idea as the maximized chip, which lives in `maximizeBtn` itself).
    const lockChip = document.createElement("span");
    lockChip.className = "tile-lock-chip";
    lockChip.hidden = true;
    const lockChipInd = document.createElement("span");
    lockChipInd.className = "ind ind-warn";
    lockChip.appendChild(lockChipInd);
    lockChip.appendChild(chipText(t("tile.inputLocked")));
    // "Copied" after every copy, also through OSC 52 (UX spec §6.1). The chip
    // is the live region itself and stays in the tree for good; only its
    // content comes and goes (`showCopied`), because an `aria-live` node that
    // has just appeared is not read out reliably (see `announce`).
    const copiedChip = document.createElement("span");
    copiedChip.className = "tile-copied";
    copiedChip.setAttribute("aria-live", "polite");
    // The same form as the sidebar's quiet line (UX spec §5.7): muted text
    // with a spinner, without a border and without a background.
    const quietChip = document.createElement("span");
    quietChip.className = "tile-quiet";
    quietChip.hidden = true;
    const quietSpinner = document.createElement("span");
    quietSpinner.className = "ind ind-connecting";
    quietSpinner.setAttribute("aria-hidden", "true");
    const quietText = chipText(t("terminal.reconnecting"));
    quietChip.append(quietSpinner, quietText);
    const acts = document.createElement("span");
    acts.className = "tile-acts";
    // Shows the size while the tile has fewer than 80 columns or 20 rows
    // after the fit (`updateNarrow`, grid spec 2026-10-19 §8.4); otherwise
    // hidden.
    const narrowChip = document.createElement("span");
    narrowChip.className = "tile-narrow";
    narrowChip.hidden = true;
    const narrowText = chipText("");
    narrowChip.appendChild(narrowText);
    acts.appendChild(narrowChip);
    acts.appendChild(copiedChip);
    acts.appendChild(quietChip);
    acts.appendChild(lockChip);

    const maximizeBtn = document.createElement("button");
    maximizeBtn.type = "button";
    maximizeBtn.className = "tile-btn btn btn--text";
    const maximizeIcon = iconBox("maximize-2");
    maximizeBtn.appendChild(maximizeIcon);
    const maximizeLabel = document.createTextNode("");
    maximizeBtn.appendChild(maximizeLabel);
    maximizeBtn.addEventListener("click", () => {
      if (disposed) return;
      // Maximizing hides the other tiles; their terminals stay (grid spec
      // 2026-10-19 §8.1). Ctrl+Shift+M acts on the focused tile in
      // `AppState`, and Ctrl+Shift+W on the terminal that has the keyboard
      // focus (`terminal.ts`); both must be this button's tile, not one it is
      // about to hide. A press on a header button does not set the focus
      // (`pointerdown` leaves the buttons out), and the button does not take
      // it on every path (`click()` from assistive technology). So, as for a
      // press on the header: the focus goes into `state`, then into the
      // terminal, before the tile is maximized. The tile is not announced:
      // the maximize announcement names it already.
      state.focusTile(id);
      views.get(id)?.handle?.focus();
      // Straight to `AppState`, with no callback in between: maximizing is UI
      // state with no effect on the backend. Closing goes through the caller
      // (`requestClose`).
      state.toggleMaximize(id);
    });
    acts.appendChild(maximizeBtn);

    // The close of the header button AND of the lock strip (design system
    // §8.3, item 2: "Close terminal" as the secondary button), with one
    // lookup for both. Ctrl+Shift+W reaches `opts.onCloseTerminal` through
    // `MountOptions.onCloseTerminal` in `reconcile`.
    function requestClose(): void {
      if (disposed) return;
      const key = state.tileById(id)?.sessionKey;
      if (!key) return;
      const resolved = resolveSession(state, key);
      // Handed to the caller instead of calling `state.closeTile` here; the
      // caller decides what closing means (`closeSessionTile` in `main.ts`).
      // The `TerminalHandle` is still disposed through `render()`: once the
      // caller has closed the tile, the next notification of the state sees
      // it, and `syncViews` disposes the handle.
      if (resolved) opts.onCloseTerminal(resolved.hostId, resolved.name, resolved.socket);
    }

    /** A live host: replace the channel in place. A host without a
     * connection: build the connection up again, signing in included, and
     * keep the last output until then. A connection attempt under way is not
     * started twice. */
    function requestReconnect(): void {
      if (disposed) return;
      const key = state.tileById(id)?.sessionKey;
      if (!key) return;
      const resolved = resolveSession(state, key);
      if (!resolved) return;
      if (resolved.hostState === "connecting") return;
      const view = views.get(id);
      if (!view) return;
      // From here on, the user has had this tile reattached (grid spec
      // 2026-10-19 §1, item 1). If that fails at a channel limit, the tile
      // stays, even if it never had a channel because its first open failed
      // for another reason: it offers the way back already
      // (`closesOnCapacity`). The mark counts for both paths below: on a live
      // host the lock is lifted BEFORE the fresh terminal and is gone when it
      // mounts; on a failed host it stays until the new connection, and the
      // mount sees it itself.
      view.reconnectRequested = true;
      if (resolved.hostState !== "connected") {
        opts.onReconnectHost(resolved.hostId);
        return;
      }
      // Like a silent reattach (grid spec 2026-10-19 §5.8): `reconcile`
      // disposes the locked terminal and mounts a fresh one in THIS tile.
      // Position, focus and maximize stay. Not through `closeTile` and
      // `openSession`: those could move the tile.
      //
      // The order is needed for correctness: first clear `mountedKey`, then
      // lift the lock. The lock's notification runs the redraw that hides
      // the lock strip BEFORE `reconcile` mounts, so the fresh terminal
      // measures without the 32 px strip, reports its final size with
      // `open_terminal` and needs no refit (same spec, §4.5). In the other
      // order, that redraw would refit the old, dead handle. The `render()`
      // after it acts only when there was no lock to lift: then
      // `applyInputLocks` does not notify.
      view.mountedKey = null;
      state.applyInputLocks([], [key]);
      render();
      // The same user action as any other choice of a session, so the same
      // path for the focus (design system §7.5); the handle here is the new
      // one already.
      view.handle?.focus();
    }

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "tile-btn btn btn--text";
    closeBtn.setAttribute("aria-label", t("tile.close"));
    // The tooltip names the shortcut; the name stays plain (UX spec §8.4).
    closeBtn.title = titleWithShortcut(t("tile.close"), "session.close");
    // An icon instead of a text glyph (UI v2 spec §13.1), pure ornament: the
    // name is in `aria-label` and `title`.
    closeBtn.appendChild(iconBox("x"));
    closeBtn.addEventListener("click", requestClose);
    acts.appendChild(closeBtn);

    head.appendChild(acts);
    tileRoot.appendChild(head);

    // Design system §8.3, item 2: "Reconnect" (primary) next to "Close
    // terminal" (secondary). A `TerminalHandle` cannot be unlocked in place,
    // but disposing it and mounting a fresh one, as `reconcile()` does
    // everywhere, replaces the channel in place (`requestReconnect`, grid
    // spec 2026-10-19 §5.8).
    //
    // So the button does not go through `openSession`: `openSession` does
    // NOT clear `inputLocked` for a session that is in a tile already;
    // otherwise a mere click on the session row would lift the lock on
    // screen without replacing a channel. Apart from a fresh connection,
    // which lifts all locks of its host (`setRuntimeId` in `app-state.ts`),
    // the lock is lifted only where a fresh channel really comes: here right
    // before it (`requestReconnect`), otherwise after the mount in
    // `reconcile`.
    //
    // Whether the new `open_terminal` succeeds is up to the backend. When a
    // channel ends, the pump removes only that channel's entry in
    // `terminals`, never the host's connection (`commands.rs`), so
    // `open_terminal_tagged_impl` finds the host and opens a new SSH channel.
    // If the connection is really dead, that fails, and the refusal shows in
    // the error banner (`onError` in `terminal.ts`, then
    // `opts.onTerminalError`): no silent failure that only LOOKS as if it
    // worked.
    //
    // The i18n key is `tile.reconnect`, not `error.terminal.reconnect` as in
    // design system §8.5: `en.json` has no `error.*` namespace, and its keys
    // follow its own structure rather than that list
    // (`sidebar.state.sessionOpen` instead of `sidebar.session.open`). The
    // button sits in the same strip as `tile.close` and so takes its prefix.
    const lockStrip = document.createElement("div");
    lockStrip.className = "tile-lock";
    lockStrip.hidden = true;
    const lockStripInd = document.createElement("span");
    lockStripInd.className = "ind ind-warn";
    lockStrip.appendChild(lockStripInd);

    const lockText = document.createElement("span");
    lockText.className = "tile-lock-message";
    const lockBold = document.createElement("b");
    lockBold.textContent = t("tile.inputLocked");
    lockText.appendChild(lockBold);
    const lockMessage = document.createTextNode("");
    lockText.appendChild(lockMessage);
    lockStrip.appendChild(lockText);

    const lockReconnectBtn = document.createElement("button");
    lockReconnectBtn.type = "button";
    lockReconnectBtn.className = "tile-lock-reconnect btn btn--primary btn--row";
    lockReconnectBtn.textContent = t("tile.reconnect");
    lockReconnectBtn.addEventListener("click", requestReconnect);
    lockStrip.appendChild(lockReconnectBtn);

    const lockCloseBtn = document.createElement("button");
    lockCloseBtn.type = "button";
    lockCloseBtn.className = "tile-lock-close btn btn--secondary btn--row";
    lockCloseBtn.textContent = t("tile.close");
    lockCloseBtn.addEventListener("click", requestClose);
    lockStrip.appendChild(lockCloseBtn);

    tileRoot.appendChild(lockStrip);

    const terminal = document.createElement("div");
    terminal.className = "tile-terminal";
    tileRoot.appendChild(terminal);

    return {
      root: tileRoot,
      head,
      badge,
      focusedFlag,
      title,
      host,
      tmuxMark,
      lockChip,
      quietChip,
      quietText,
      copiedChip,
      narrowChip,
      narrowText,
      agentSlot,
      maximizeBtn,
      maximizeIcon,
      maximizeLabel,
      closeBtn,
      lockStrip,
      lockText,
      lockMessage,
      lockReconnectBtn,
      terminal,
    };
  }

  function showCopied(view: TileView): void {
    if (!isLive(view)) return;
    const chip = view.refs.copiedChip;
    window.clearTimeout(view.copiedTimer);
    // A second copy while the chip shows only makes it stay longer: the
    // content stays, so the region announces nothing twice.
    if (!chip.hasChildNodes()) {
      const check = iconBox("check", 14);
      check.classList.add("icon-box--sm");
      chip.replaceChildren(check, chipText(t("tile.copied")));
    }
    view.copiedTimer = window.setTimeout(() => hideCopied(view), COPIED_CHIP_MS);
  }

  function hideCopied(view: TileView): void {
    window.clearTimeout(view.copiedTimer);
    view.copiedTimer = undefined;
    view.refs.copiedChip.replaceChildren();
  }

  /** Below 80 columns or 20 rows the header says so (grid spec 2026-10-19
   * §8.4). The app never makes anything smaller itself and closes nothing. */
  function updateNarrow(view: TileView, cols: number, rows: number): void {
    if (!isLive(view)) return;
    const narrow = cols < NARROW_COLS || rows < NARROW_ROWS;
    view.refs.narrowChip.hidden = !narrow;
    if (!narrow) {
      view.refs.narrowText.replaceChildren();
      view.refs.narrowChip.removeAttribute("title");
      return;
    }
    // Two parts, the size and the rest of the sentence, so that a narrow tile
    // shows only the size (styles.css). If a translation does not put the
    // size first, the sentence stays whole.
    const params = { cols: String(cols), rows: String(rows) };
    const full = t("tile.narrow", params);
    const size = t("tile.narrow.size", params);
    const sizeText = document.createElement("span");
    sizeText.className = "tile-narrow-size";
    if (full.startsWith(size)) {
      sizeText.textContent = size;
      const rest = document.createElement("span");
      rest.className = "tile-narrow-rest";
      rest.textContent = full.slice(size.length);
      view.refs.narrowText.replaceChildren(sizeText, rest);
    } else {
      sizeText.textContent = full;
      view.refs.narrowText.replaceChildren(sizeText);
    }
    view.refs.narrowChip.title = full;
  }

  /** The tile's terminal waits for a slot for its `open_terminal`, or has got
   * one (grid spec 2026-10-19 §8.1). While `render` runs (a terminal joins
   * the queue when it mounts; a disposed tile frees its slot) this does not
   * redraw itself (`rendering`), and the headers are right all the same: a
   * report in `syncViews` comes before `render` computes the headers, so
   * they see it; a report in `reconcile` comes after, and `render` updates
   * those headers after the reconcile. Otherwise, say when another open
   * answers and frees its slot, this redraws. */
  function setQueued(view: TileView, queued: boolean): void {
    if (view.queued === queued) return;
    view.queued = queued;
    if (!rendering) render();
  }

  // --- Silent reattach (UX spec §5.5) -------------------------------------
  //
  // When a tile loses its channel while its host's connection is alive, it
  // reattaches itself up to three times (the schedule is in
  // `tile-reattach.ts`). An attempt is a fresh terminal in the SAME tile, so
  // a new `open_terminal` with history (UX spec §5.6): the same action as
  // "Reconnect" (`requestReconnect`), only without its focus call. An
  // attempt in the background must not change the tile's place nor pull the
  // focus anywhere. If the focus was in the old terminal, the fresh one gets
  // it back (`reconcile`); otherwise it would fall to <body> with the
  // disposed one.
  // Against a dead host the tile tries nothing; there `main.ts` reconnects
  // the host (UX spec §5.4), and the new runtime ID mounts the tile anyway.
  // A hidden tile (another one is maximized) keeps its series; the due
  // attempt waits until the window and the tile can be seen again (grid spec
  // 2026-10-19 §8.1), because `reconcile` does not mount a hidden tile.

  /** Is the tile out of reach for an attempt because it cannot be seen? The
   * window is hidden, or another tile is maximized. */
  function reattachHidden(view: TileView): boolean {
    return document.hidden || !state.visibleTileIds().includes(view.id);
  }

  /** Calls `callback` once, as soon as the window AND the tile can be seen
   * again: on the next `visibilitychange`, or on the next notification of
   * the state that shows the tile (restoring). This subscriber comes after
   * `render`, so the redraw is done by then. Returns the unsubscribe
   * function. */
  function whenVisible(view: TileView, callback: () => void): () => void {
    const check = (): void => {
      if (reattachHidden(view)) return;
      stop();
      callback();
    };
    const unsubscribe = state.subscribe(check);
    document.addEventListener("visibilitychange", check);
    function stop(): void {
      unsubscribe();
      document.removeEventListener("visibilitychange", check);
    }
    return stop;
  }

  /** `terminal://connection-lost` of a tile. */
  function onTerminalLost(view: TileView, mounted: ResolvedSession, runtimeId: string): void {
    if (!isLive(view)) return;
    const key = sessionKey(mounted.hostId, mounted.name, mounted.socket);
    const host = state.hosts.find((candidate) => candidate.id === mounted.hostId);
    const alive = host?.state === "connected" && host.runtimeId === runtimeId;
    let entry = view.reattach;
    if (alive && (!entry || entry.key !== key || entry.runtimeId !== runtimeId)) {
      entry?.series.cancel();
      entry = {
        key, hostId: mounted.hostId, name: mounted.name, socket: mounted.socket, runtimeId, lastError: null,
        identity: boundIdentity(mounted),
        series: createTileReattach({
          attach: () => attemptReattach(view),
          setTimer: (callback, ms) => window.setTimeout(callback, ms),
          clearTimer: (handle) => window.clearTimeout(handle as number),
          isHidden: () => reattachHidden(view),
          onVisible: (callback) => whenVisible(view, callback),
        }),
      };
      view.reattach = entry;
    }
    const reattaching = alive && entry !== null && entry.series.lost();
    if (!reattaching) cancelReattach(view);
    opts.onConnectionLost(mounted.hostId, mounted.name, reattaching, mounted.socket);
    // The notice appears without a change of state in `AppState`.
    render();
  }

  /** The due attempt. An ended session is not attached at all, nor one whose
   * name stands for a new session by now; its tile keeps the last output. */
  function attemptReattach(view: TileView): void {
    const entry = view.reattach;
    if (!isLive(view) || !entry) return;
    const target = reattachTarget(view, entry);
    if (!target) {
      cancelReattach(view);
      render();
      return;
    }
    const replaced = replacedSince(entry.identity, target);
    if (target.status === "ended" || replaced) {
      view.replaced = replaced;
      giveUpReattach(view, entry, true);
      return;
    }
    // The reconcile disposes the old channel and mounts a fresh one in the
    // same tile, with the focus if it was in the old one (see `reconcile`).
    view.mountedKey = null;
    render();
  }

  /** The fresh terminal of an attempt could not attach. */
  function onReattachFailed(view: TileView, entry: ReattachEntry): void {
    const resolved = resolveSession(state, entry.key);
    const replaced = resolved !== null && replacedSince(entry.identity, resolved);
    const ended = resolved?.status === "ended" || replaced;
    if (!ended && entry.series.failed()) {
      render();
      return;
    }
    view.replaced = replaced;
    giveUpReattach(view, entry, ended);
  }

  /** Three failed attempts, or the session has ended or been replaced: the
   * lock strip appears. Locking is up to `main.ts`, by the same path as a
   * refused open. There is no banner, because the series was silent; the
   * console names the reason of the last attempt. Only a channel limit gets
   * its banner (grid spec 2026-10-19 §8.3). An ended session names its
   * reason in the lock strip. */
  function giveUpReattach(view: TileView, entry: ReattachEntry, ended: boolean): void {
    cancelReattach(view);
    if (!ended && entry.lastError !== null && isCapacityError(entry.lastError)) {
      // After a silent series, too, the banner names the channel limit
      // (grid spec 2026-10-19 §8.3), with the raw text behind "Copy
      // details"; the tile still gets the lock strip, like any series that
      // gives up.
      const host = state.hosts.find((candidate) => candidate.id === entry.hostId);
      opts.onTerminalError(t("terminal.capacity", { host: host?.label ?? entry.hostId }), entry.lastError);
    } else if (!ended) {
      console.warn(`[terminal] reattaching '${entry.name}' failed three times: ${entry.lastError ?? "no error reported"}`);
    }
    opts.onTerminalOpenFailed(entry.hostId, entry.name, entry.socket);
    render();
  }

  function cancelReattach(view: TileView): void {
    view.reattach?.series.cancel();
    view.reattach = null;
  }

  /** Does the tile still show this session, on the same live connection? A
   * lock that someone else has set meanwhile ends the series as well: the
   * series never locks itself, and a locked tile shows the lock strip, not
   * "Reconnecting…". */
  function reattachTarget(view: TileView, entry: ReattachEntry): ResolvedSession | null {
    if (state.tileById(view.id)?.sessionKey !== entry.key) return null;
    const resolved = resolveSession(state, entry.key);
    if (!resolved || resolved.hostState !== "connected" || resolved.runtimeHostId !== entry.runtimeId) return null;
    return resolved.inputLocked ? null : resolved;
  }

  /** Before every redraw: a series ends as soon as its tile shows something
   * else, the session gets locked, or the host loses its connection (see
   * `reattachTarget`). The reconnect of the host (UX spec §5.4) or the lock
   * strip takes over then. Being hidden does not end it: the due attempt
   * waits (`reattachHidden`). */
  function dropStaleReattaches(): void {
    for (const view of views.values()) {
      const entry = view.reattach;
      if (entry && !reattachTarget(view, entry)) cancelReattach(view);
    }
  }

  /** Does the tile close when its `open_terminal` fails at a channel limit
   * (grid spec 2026-10-19 §1, item 1, and §8.3)? Only on the very first open
   * of a newly opened tile: it shows nothing yet, and another click on the
   * session tries again. Every tile that offers a way back already stays,
   * with the lock strip, the sentence in the banner and the raw text behind
   * "Copy details". A tile is no longer new if
   *  - it ever had a channel (`hadChannel`),
   *  - it was locked when it mounted (`lockedAtMount`: the lock in `resolved`
   *    at that time; `reconcile` lifts it only with the fresh terminal), say
   *    because its host reconnected: until then it showed the lock strip
   *    with "Reconnect", or "Reconnecting…" while the host reconnected by
   *    itself, or
   *  - the user had it reattached with "Reconnect" (`reconnectRequested`);
   *    the lock is lifted BEFORE that mount (`requestReconnect`). */
  function closesOnCapacity(view: TileView, lockedAtMount: boolean): boolean {
    return !view.hadChannel && !view.reconnectRequested && !lockedAtMount;
  }

  /** The ONE place where `TerminalHandle`s come into being and, apart from
   * closing a tile (`syncViews`) and disposing the grid, go away. For each
   * tile: which session does it show, and is its terminal still on the SAME
   * connection? If either differs from what was mounted last, the handle is
   * disposed exactly once (also for a hidden tile: its channel then belongs
   * to another session or died with the old connection) and mounted again,
   * but only if the tile is visible. A hidden tile (another one is
   * maximized) waits for restoring without a terminal and without a lock,
   * and then mounts with its final geometry: hidden, there is nothing to
   * measure, it would open at a size it never has, and restoring would cost
   * a `resize_terminal` (grid spec 2026-10-19 §4.5, §8.1). Otherwise the
   * existing handle stays untouched, visible or hidden (points 1 and 2 at the
   * top of this file).
   *
   * Note that the `resolveSession` lookup comes BEFORE the early exit, so
   * it runs for unchanged tiles too, on every notification. Accepted on
   * purpose: it walks a handful of hosts times a handful of sessions, once
   * per tile and redraw. The alternative would be a third bookkeeping field
   * (the settings ID per tile, to find the host without searching the
   * sessions), which costs more clarity than it saves work. Whoever measures
   * this later and decides otherwise finds here the reasoning to overturn. */
  function reconcile(): { lock: string[]; release: string[]; mounted: Set<number> } {
    const lock: string[] = [];
    const release: string[] = [];
    /** Tiles mounted fresh in this pass: they measured with their final
     * geometry, so `render` does not refit them. */
    const mounted = new Set<number>();
    const visible = new Set(state.visibleTileIds());
    for (const tile of state.tiles) {
      const view = views.get(tile.id);
      if (!view) continue;
      // A hidden tile wants its session as well: its terminal stays while
      // another tile is maximized (grid spec 2026-10-19 §8.1).
      const wantKey = tile.sessionKey;
      // `resolved` is `null` only when `state.hosts` and `state.tiles` drift
      // apart for a moment. The `AppState` mutators should not allow that,
      // but a missing entry must never throw here.
      const resolved = resolveSession(state, wantKey);
      // Two parts: the same key on a DIFFERENT runtime ID means the session
      // is the same but the CONNECTION under it is new, and the old PTY
      // channel died with the old transport. Without this second comparison
      // the tile would look healthy after a reconnect and still swallow every
      // keystroke.
      if (view.mountedKey === wantKey && view.mountedRuntimeId === (resolved?.runtimeHostId ?? null)) {
        continue;
      }

      const stale = view.handle;
      // If the keyboard focus was in this terminal (in xterm's helper text
      // field or in the search field), `dispose()` takes it along, and it
      // would fall to <body>. The fresh terminal of the same session in the
      // SAME tile gets it back below: for a silent reattach (UX spec §5.5) in
      // the same pass, after a new connection of the host (UX spec §5.4) only
      // in the next one, because the runtime ID arrives while the host is
      // still "connecting", and the mount waits for "connected". This keeps
      // the focus; it does not take it. If the focus was elsewhere, or
      // something else has it by now, it stays there.
      if (stale && view.refs.terminal.contains(document.activeElement)) view.refocus = wantKey;
      else if (view.refocus !== wantKey) view.refocus = null;
      if (stale) {
        // The waiting belongs to the terminal and ends with it; a fresh one
        // reports for itself (`onQueued`; grid spec 2026-10-19 §8.1). Set
        // before `dispose()`, so that anything the disposed terminal still
        // reports changes nothing.
        view.queued = false;
        stale.dispose();
        view.handle = null;
        view.mountedKey = null;
        view.mountedRuntimeId = null;
        // A "Copied" of the old view does not belong over the next one.
        hideCopied(view);
      }

      // A hidden tile waits for restoring without a terminal (grid spec
      // 2026-10-19 §8.1): no mount, and no lock either, because it can mount,
      // only not now. Once visible, it comes past here again, with its final
      // geometry.
      if (!visible.has(tile.id)) continue;

      // Without a runtime ID there is nothing to open: `open_terminal` would
      // fail for sure, and a tile with a handle on a dead connection is just
      // the state this condition rules out.
      //
      // The host state as well: on `failed` the runtime ID stays on purpose
      // (see `ResolvedSession.hostState`), so the ID alone proves nothing.
      // The tile mounts only when a LIVE channel is possible.
      const runtimeHostId = resolved?.runtimeHostId;
      const canMount = Boolean(resolved && runtimeHostId && resolved.hostState === "connected");
      if (resolved && !canMount && !resolved.inputLocked) {
        // A tile that cannot be mounted right now carries the lock. Without
        // it, the mount condition would take the way back from the user: the
        // lock strip and "Reconnect", the only button that leads back, would
        // be gone, leaving the tile header over an empty black rectangle with
        // no message at all. "Reconnect" lifts the lock only on a connected
        // host, in place and right before the fresh channel
        // (`requestReconnect`, grid spec 2026-10-19 §5.8); on a failed host it
        // reconnects the host, and the lock stays. If the lock goes some other
        // way while no channel can come (say, through a new runtime ID that
        // `setRuntimeId` sets before "connected"), this line sets it again.
        lock.push(wantKey);
      }
      if (resolved && runtimeHostId && canMount) {
        // An attempt of a silent reattach (`attemptReattach`): its errors stay
        // quiet until it attaches, because the series decides whether to go
        // on, not the banner. The series keeps the last error (`lastError`).
        // `render` locks the input while the notice shows.
        const reattach = view.reattach;
        const attempt = reattach !== null && reattach.series.attaching &&
          reattach.key === wantKey && reattach.runtimeId === runtimeHostId;
        // Quiet as well: an ended session, say the restored tile of a session
        // whose pane has died. Its open fails, and the lock strip names the
        // reason already (UX spec §5.5); a banner next to it would say the
        // same again.
        let quietErrors = attempt || resolved.status === "ended";
        const ownAttempt = (): ReattachEntry | null =>
          attempt && view.reattach === reattach && reattach.series.attaching ? reattach : null;
        let capacityDetail: string | null = null;
        // The terminal the callbacks below belong to. `null` while
        // `mountTerminal` is still building: with a full queue it reports
        // `onQueued(true)` in there already, and `handle` could not be read
        // yet (a `const` read before its assignment throws).
        let own: TerminalHandle | null = null;
        // The lock is lifted with this terminal (`release` below), so the lock
        // strip is hidden before the measuring: otherwise `mountTerminal`
        // would measure 32 px too short, and hiding the strip in the nested
        // pass would cost a second `resize_terminal`, say after the host has
        // reconnected (grid spec 2026-10-19 §4.5). "Reconnect" lifts the lock
        // before the mount already (`requestReconnect`).
        if (resolved.inputLocked) view.refs.lockStrip.hidden = true;
        const handle = mountTerminal(
          view.refs.terminal,
          // The boundary runs here: below `mountTerminal` the RUNTIME ID
          // counts (every `invoke` there means a live connection, and
          // `terminal://connection-lost` reports it too); above it, in the
          // callbacks below, the settings ID.
          runtimeHostId,
          resolved.name,
          (error) => {
            if (!quietErrors && error.kind === "open" && isCapacityError(error.detail)) {
              // `terminal.ts` calls `onOpenFailed` next; it goes on there.
              capacityDetail = error.detail;
              return;
            }
            if (quietErrors) {
              if (reattach) reattach.lastError = error.detail;
              return;
            }
            const report = (): void =>
              opts.onTerminalError(terminalErrorText(error.kind, resolved.name, error.detail), error.detail);
            if (error.kind !== "open") {
              report();
              return;
            }
            window.setTimeout(() => {
              const host = state.hosts.find((candidate) => candidate.id === resolved.hostId);
              if (host?.state === "connected" && host.runtimeId === runtimeHostId) report();
            }, OPEN_ERROR_DELAY_MS);
          },
          {
            searchTexts: terminalSearchTexts(),
            linkHint: t("terminal.link.hint"),
            linkConfirmTexts: { open: t("terminal.link.open"), note: t("terminal.link.differs") },
            menuTexts: terminalMenuTexts(),
            onCopied: () => showCopied(view),
            onSize: (cols, rows) => updateNarrow(view, cols, rows),
            onCloseTerminal: () => opts.onCloseTerminal(resolved.hostId, resolved.name, resolved.socket),
            onMoveTile: (delta) => moveTileByUser(view.id, delta),
            canMoveTile: (delta) => {
              const position = state.tilePosition(view.id);
              return position !== null && state.tiles[position + delta] !== undefined;
            },
            // This view is the only place that calls `mountTerminal`, and so
            // the only one that can receive the signal. It decides only
            // whether the tile reattaches itself silently (UX spec §5.5), and
            // passes the loss on (see `GridOptions.onConnectionLost`).
            onConnectionLost: () => onTerminalLost(view, resolved, runtimeHostId),
            onOpened: () => {
              quietErrors = false;
              view.hadChannel = true;
              view.replaced = false;
              const entry = ownAttempt();
              entry?.series.opened();
              // A terminal that has attached waits no more (grid spec
              // 2026-10-19 §8.1). Normally `onQueued(false)` has reported that
              // before the sending; these lines are a safeguard, without which
              // "Opening…" would stay until something else redraws.
              const wasQueued = view.queued;
              view.queued = false;
              if (entry || wasQueued) render();
            },
            // The same queue for every terminal of this grid (`openQueue`,
            // grid spec 2026-10-19 §8.1). The terminal reports itself whether
            // it waits for a slot; a disposed terminal reports nothing more
            // that concerns this tile.
            openQueue,
            onQueued: (queued) => {
              if (!isLive(view) || (own !== null && view.handle !== own)) return;
              setQueued(view, queued);
            },
            ...(resolved.socket === "default" ? { socket: "default" as const } : {}),
            sessionId: resolved.sessionId,
            serverPid: resolved.serverPid,
            serverStartTime: resolved.serverStartTime,
            windowId: resolved.windowId,
            paneId: resolved.paneId,
            panePid: resolved.panePid,
            // The same closure as `onCloseTerminal`, so the same promise: host
            // and session are those of the MOUNT, not of the moment of the
            // refusal, so the callback cannot hit a session the tile has come
            // to show since the mount. A failed attempt of the series locks
            // only when the series gives up.
            onOpenFailed: () => {
              const entry = ownAttempt();
              if (entry) onReattachFailed(view, entry);
              else if (capacityDetail !== null && closesOnCapacity(view, resolved.inputLocked)) {
                opts.onTerminalCapacity(resolved.hostId, resolved.name, capacityDetail, resolved.socket);
              } else if (capacityDetail !== null) {
                // A tile that is not new (see `closesOnCapacity`) does not
                // close (grid spec 2026-10-19 §1, item 1, and §5.8). It stays,
                // with the lock strip and "Reconnect"; the banner names the
                // channel limit (same spec, §8.3), with the raw text behind
                // "Copy details".
                opts.onTerminalError(t("terminal.capacity", { host: resolved.hostLabel }), capacityDetail);
                opts.onTerminalOpenFailed(resolved.hostId, resolved.name, resolved.socket);
              } else opts.onTerminalOpenFailed(resolved.hostId, resolved.name, resolved.socket);
            },
          },
        );
        own = handle;
        view.handle = handle;
        // Both bookkeeping fields together; see `TileView`.
        view.mountedKey = wantKey;
        view.mountedRuntimeId = runtimeHostId;
        mounted.add(view.id);
        const active = document.activeElement;
        if (view.refocus === wantKey && (active === null || active === document.body)) handle.focus();
        view.refocus = null;
        // The lock belongs to the old channel; the fresh terminal gets a new
        // one. Without the release, the lock strip would stay for good over a
        // terminal that works: the handle goes (say, with the old connection
        // of a reconnected host), the `sessionKey` and its lock stay, and the
        // mount is fresh.
        //
        // Only the keys whose lock this REALLY lifts are collected, not every
        // fresh mount, so the lock sync at the end of `renderPass` runs only
        // when there is a lock to change.
        //
        // No condition on the host state is needed here: because of
        // `canMount`, a fresh channel implies a connected host.
        if (resolved.inputLocked) release.push(wantKey);
      }
    }
    return { lock, release, mounted };
  }

  /** Was the keyboard focus in a tile that has just been removed? */
  let focusAfterClose = false;

  /** Creates the view of each new tile and disposes that of each closed one:
   * the only place where tile nodes come and go (apart from disposing the
   * grid). New nodes are appended: the DOM order follows creation, not
   * display (grid spec 2026-10-19 §4.3), which is why the live region names
   * number and session when the focus moves to another tile. */
  function syncViews(): void {
    const live = new Set(state.tiles.map((tile) => tile.id));
    for (const [id, view] of views) {
      if (live.has(id)) continue;
      if (view.refs.root.contains(document.activeElement)) focusAfterClose = true;
      disposeView(view);
      views.delete(id);
    }
    for (const tile of state.tiles) {
      if (views.has(tile.id)) continue;
      const refs = buildTile(tile.id);
      gridEl.appendChild(refs.root);
      views.set(tile.id, {
        id: tile.id,
        refs,
        handle: null,
        mountedKey: null,
        mountedRuntimeId: null,
        refocus: null,
        reattach: null,
        copiedTimer: undefined,
        flashTimer: undefined,
        lastLocked: false,
        hadChannel: false,
        replaced: false,
        reconnectRequested: false,
        queued: false,
        rect: null,
      });
    }
  }

  function disposeView(view: TileView): void {
    cancelReattach(view);
    // As in `reconcile`: the waiting goes with the terminal.
    view.queued = false;
    view.handle?.dispose();
    view.handle = null;
    window.clearTimeout(view.copiedTimer);
    window.clearTimeout(view.flashTimer);
    view.refs.root.remove();
  }

  /** The shares set at the splits (grid spec 2026-10-19 §4.4). They live in
   * the grid, not in the settings file, and hold only for the number of
   * tiles they were dragged for. */
  let fractions: TileFractions = EQUAL_FRACTIONS;
  let fractionsCount = 0;
  /** The splits of the last layout; a split element names its index. */
  let currentSplits: Split[] = [];
  const splitEls: HTMLDivElement[] = [];

  /** Every visible tile, through the ONE debounced path (`terminal.ts`). */
  function refitVisible(): void {
    for (const id of state.visibleTileIds()) views.get(id)?.handle?.refit();
  }

  function splitElement(index: number): HTMLDivElement {
    const existing = splitEls[index];
    if (existing) return existing;
    const el = document.createElement("div");
    el.className = "tile-split";
    // For the pointer only. The keyboard reorders with
    // Ctrl+Shift+PageUp/PageDown; otherwise the size follows the number of
    // tiles.
    el.setAttribute("aria-hidden", "true");
    el.addEventListener("pointerdown", (event) => onSplitPointerDown(event, el));
    el.addEventListener("dblclick", resetFractions);
    gridEl.appendChild(el);
    splitEls[index] = el;
    return el;
  }

  /** The shares after a drag of `deltaPx` at the split `split`. */
  function movedFractions(base: TileFractions, split: Split, deltaPx: number): TileFractions {
    const counts = rowCounts(state.tiles.length);
    if (split.kind === "row") {
      const shares = base.rows ?? equalShares(counts.length);
      const space = spaceFor(gridEl.clientHeight, counts.length);
      return { ...base, rows: moveBoundary(shares, split.index, deltaPx, space, MIN_TILE_HEIGHT) };
    }
    const row = split.row ?? 0;
    const shares = base.cols[row] ?? equalShares(counts[row]);
    const space = spaceFor(gridEl.clientWidth, counts[row]);
    const cols = [...base.cols];
    cols[row] = moveBoundary(shares, split.index, deltaPx, space, MIN_TILE_WIDTH);
    return { ...base, cols };
  }

  function onSplitPointerDown(event: PointerEvent, el: HTMLDivElement): void {
    if (disposed || event.button !== 0) return;
    const split = currentSplits[Number(el.dataset.split)];
    if (!split) return;
    // Otherwise the drag would select text in the tiles (as at the sidebar's
    // resize handle).
    event.preventDefault();
    const start = fractions;
    // Another number of tiles in the middle of a drag (a session goes away, a
    // tile is added): `updateLayout` has reset the shares already (grid spec
    // 2026-10-19 §4.4), and `start` and `split` describe a layout that no
    // longer exists. The drag then changes nothing more; the render for the
    // new number has measured.
    const count = state.tiles.length;
    const outdated = (): boolean => state.tiles.length !== count;
    trackPointerDrag(el, event, 0, {
      start() {
        el.classList.add("tile-split--dragging");
      },
      move(_moveEvent, dx, dy) {
        if (outdated()) return;
        // The tiles follow the pointer; the terminals measure on release.
        fractions = movedFractions(start, split, split.kind === "col" ? dx : dy);
        updateLayout();
      },
      end(_upEvent, dx, dy) {
        el.classList.remove("tile-split--dragging");
        if (outdated()) return;
        // The position at release counts, not that of the last (possibly
        // coalesced) move, as at the sidebar's resize handle.
        fractions = movedFractions(start, split, split.kind === "col" ? dx : dy);
        updateLayout();
        refitVisible();
      },
      cancel() {
        el.classList.remove("tile-split--dragging");
        if (outdated()) return;
        fractions = start;
        updateLayout();
      },
    });
  }

  /** A double click on a split: all tiles the same size again (grid spec
   * 2026-10-19 §4.4). */
  function resetFractions(): void {
    if (disposed || fractions === EQUAL_FRACTIONS) return;
    fractions = EQUAL_FRACTIONS;
    updateLayout();
    refitVisible();
  }

  /** A drag at the tile header swaps two tiles (grid spec 2026-10-19 §5.4).
   * The source turns pale, the target gets the outline; the order changes
   * only on release. */
  function startHeadDrag(id: number, event: PointerEvent): void {
    const view = views.get(id);
    // Maximized, only one tile can be seen, so there is nothing to swap.
    if (!view || state.maximizedTile !== null) return;
    let target: TileView | null = null;
    const setTarget = (next: TileView | null): void => {
      if (next === target) return;
      target?.refs.root.classList.remove("tile--drop-target");
      target = next;
      target?.refs.root.classList.add("tile--drop-target");
    };
    const clear = (): void => {
      view.refs.root.classList.remove("tile--drag-source");
      setTarget(null);
    };
    trackPointerDrag(view.refs.head, event, HEAD_DRAG_THRESHOLD, {
      start() {
        view.refs.root.classList.add("tile--drag-source");
      },
      move(moveEvent) {
        const hit = viewAt(moveEvent.clientX, moveEvent.clientY);
        setTarget(hit !== view ? hit : null);
      },
      end(upEvent) {
        // The target is the tile under the release, not under the last
        // (possibly coalesced) move.
        const hit = viewAt(upEvent.clientX, upEvent.clientY);
        setTarget(hit !== view ? hit : null);
        const other = target;
        clear();
        if (!other || !isLive(view) || !isLive(other)) return;
        state.swapTiles(view.id, other.id);
        announceMoved(view.id);
        flashTile(view);
      },
      cancel: clear,
    });
  }

  /** The visible tile under a point in window coordinates, found through the
   * rectangles of `updateLayout`, not through `elementFromPoint`: the source
   * itself lies under the pointer. */
  function viewAt(clientX: number, clientY: number): TileView | null {
    const origin = gridEl.getBoundingClientRect();
    const x = clientX - origin.left;
    const y = clientY - origin.top;
    for (const view of views.values()) {
      const rect = view.rect;
      if (rect && x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height) return view;
    }
    return null;
  }

  /** After a swap or a move the live region names the session and its new
   * position (grid spec 2026-10-19 §5.4). The DOM order follows creation, so
   * a screen reader would not learn of the change otherwise. */
  function announceMoved(id: number): void {
    const position = state.tilePosition(id);
    const key = state.tileById(id)?.sessionKey;
    if (position === null || !key) return;
    const name = resolveSession(state, key)?.name ?? "";
    announce.textContent = t("tile.moved", { session: name, index: String(position + 1) });
  }

  /** The outline lights up for 600 ms in `--ab-focus-ring` (grid spec
   * 2026-10-19 §6.3). The drawn frame (same spec, §6.2) is not built yet:
   * it belongs to the motion step, which is still open (docs/stand.md,
   * point 8). */
  function flashTile(view: TileView): void {
    window.clearTimeout(view.flashTimer);
    view.refs.root.classList.add("tile--flash");
    view.flashTimer = window.setTimeout(() => {
      view.flashTimer = undefined;
      view.refs.root.classList.remove("tile--flash");
    }, FLASH_MS);
  }

  /** The live region names a tile's number and session ("Terminal 2: api";
   * grid spec 2026-10-19 §4.3, §6.3). */
  function announceTile(id: number): void {
    const position = state.tilePosition(id);
    const key = state.tileById(id)?.sessionKey;
    if (position === null || !key) return;
    const name = resolveSession(state, key)?.name ?? "";
    announce.textContent = t("tile.revealed", { index: String(position + 1), session: name });
  }

  /** Finding a tile again (grid spec 2026-10-19 §6.2, §6.3): a chosen tile
   * lights up, and the live region names its number and session, which
   * also works in contrast mode, where the outline can hardly be seen. */
  function revealTile(id: number): void {
    const view = views.get(id);
    if (!view || state.tilePosition(id) === null) return;
    flashTile(view);
    announceTile(id);
  }

  /** Ctrl+Shift+PageUp/PageDown and the terminal menu (grid spec 2026-10-19
   * §5.4). */
  function moveTileByUser(id: number, delta: 1 | -1): void {
    if (disposed) return;
    if (state.moveTile(id, delta) === null) return;
    announceMoved(id);
    // The moved tile lights up as well (same spec, §6.2).
    const moved = views.get(id);
    if (moved) flashTile(moved);
  }

  /** Places all tiles in the measured area (grid spec 2026-10-19 §4.2,
   * §4.3): visible ones absolutely, by `layoutTiles`; hidden ones with
   * `display: none` and their measuring paused (`setHidden`, same spec,
   * §8.1); and the splits between them. Must run before `reconcile`, because
   * `mountTerminal` measures synchronously while it builds (see `render`). */
  function updateLayout(): void {
    // A new number of tiles: all the same size again (grid spec 2026-10-19
    // §4.4). Maximizing does not change the number of tiles, only that of
    // the visible ones.
    if (state.tiles.length !== fractionsCount) {
      fractions = EQUAL_FRACTIONS;
      fractionsCount = state.tiles.length;
    }
    const visible = state.visibleTileIds();
    const { rects, splits } = layoutTiles(
      visible.length,
      gridEl.clientWidth,
      gridEl.clientHeight,
      state.maximizedTile === null ? fractions : EQUAL_FRACTIONS,
    );
    const shown = new Set(visible);
    visible.forEach((id, i) => {
      const view = views.get(id);
      if (!view) return;
      const style = view.refs.root.style;
      const rect = rects[i];
      style.display = "";
      // Visible again, it measures at the next refit; `render` starts that,
      // because restoring changes the signature.
      view.handle?.setHidden(false);
      style.left = `${rect.x}px`;
      style.top = `${rect.y}px`;
      style.width = `${rect.width}px`;
      style.height = `${rect.height}px`;
      view.refs.root.classList.toggle("tile--narrow", rect.width < NARROW_TILE_WIDTH);
      view.rect = rect;
    });
    for (const [id, view] of views) {
      if (shown.has(id)) continue;
      view.refs.root.style.display = "none";
      // The terminal and its channel stay; hidden, it only does not measure
      // and send its size.
      view.handle?.setHidden(true);
      view.rect = null;
    }
    currentSplits = splits;
    splits.forEach((split, i) => {
      const el = splitElement(i);
      el.hidden = false;
      el.dataset.split = String(i);
      el.dataset.kind = split.kind;
      el.style.left = `${split.rect.x}px`;
      el.style.top = `${split.rect.y}px`;
      el.style.width = `${split.rect.width}px`;
      el.style.height = `${split.rect.height}px`;
    });
    for (let i = splits.length; i < splitEls.length; i++) splitEls[i].hidden = true;
  }

  /** What sets the pixel size of the tiles in `render`: the number and order
   * of the tiles and the maximize. The window, the sidebar and a drag at a
   * split refit on their own paths. */
  function layoutSignature(): string {
    return `${state.tiles.map((tile) => tile.id).join(",")}|${state.maximizedTile ?? ""}`;
  }

  /** Returns whether the tile shows locked input (`locked`, with the lock
   * strip) or the quiet notice (`quiet`: "Reconnecting…", or "Opening…"
   * while its terminal waits for a slot), and the `view.queued` this was
   * computed with (`queued`: if the reconcile changes it, `render` updates the
   * header). `render()` collects this for all tiles, to refit the tiles whose
   * lock state changed in this render (design system §8.3: the strip costs
   * terminal rows, so its coming and going really CHANGES the size of the
   * terminal; the notice in the header does not), and to lock the input in
   * both cases. */
  function updateTileHead(view: TileView): { locked: boolean; quiet: boolean; queued: boolean } {
    const refs = view.refs;
    const position = state.tilePosition(view.id);
    refs.root.dataset.position = position === null ? "" : String(position);
    // The number is the position + 1, the same that Ctrl+Shift+1-9 reaches
    // (grid spec 2026-10-19 §4.1).
    if (position !== null) {
      refs.badge.textContent = String(position + 1);
      refs.badge.setAttribute("aria-label", t("tile.index", { index: String(position + 1) }));
    } else {
      refs.badge.textContent = "";
      refs.badge.removeAttribute("aria-label");
    }

    const key = state.tileById(view.id)?.sessionKey ?? null;
    const resolved = key === null ? null : resolveSession(state, key);
    refs.title.textContent = resolved?.name ?? "";
    refs.host.textContent = resolved?.hostLabel ?? "";
    refs.root.setAttribute("aria-label", resolved ? t("session.onHost", { session: resolved.name, host: resolved.hostLabel }) : "");
    refs.tmuxMark.hidden = resolved?.socket !== "default";

    // The three focus signals (UI v2 spec §8.4): the inner accent outline and
    // the header's surface step and title weight come from CSS on
    // `.tile.focused`, and so does the third, the badge going from hollow to
    // filled (`.tile.focused .badge`). All three come from ONE source, not
    // three kept apart.
    const focused = state.focusedTile === view.id;
    refs.root.classList.toggle("focused", focused);
    if (focused) {
      refs.root.setAttribute("aria-current", "true");
      refs.focusedFlag.hidden = false;
      refs.focusedFlag.textContent = t("tile.focused");
    } else {
      refs.root.removeAttribute("aria-current");
      refs.focusedFlag.hidden = true;
      refs.focusedFlag.textContent = "";
    }

    const maximized = state.maximizedTile === view.id;
    swapIcon(refs.maximizeIcon, maximized ? "minimize-2" : "maximize-2");
    refs.maximizeBtn.classList.toggle("tile-btn--wide", maximized);
    if (maximized) {
      // Design system §7.2: the chip is text plus glyph, never an icon
      // alone. Unlike the general case of an icon with a tooltip below (design
      // system §9, item 11 allows a tooltip OR text there), visible text is
      // required here. No separate `aria-label`: the accessible name comes
      // from the visible text itself (WCAG 2.5.3, "Label in Name"), and an
      // `aria-label` that differs from it would mislead voice control.
      // "Maximized · Ctrl+Shift+M" (UX spec §7.9), with the shortcut from
      // `DEFAULT_KEYMAP`. Escape outside the terminal restores as well
      // (`keyboard.ts`).
      refs.maximizeLabel.textContent = t("tile.maximized.hint", { maximize: DEFAULT_KEYMAP["tile.maximize"] });
      refs.maximizeBtn.removeAttribute("aria-label");
      refs.maximizeBtn.title = titleWithShortcut(t("tile.restore"), "tile.maximize");
    } else {
      refs.maximizeLabel.textContent = "";
      refs.maximizeBtn.setAttribute("aria-label", t("tile.maximize"));
      // The tooltip with the shortcut, the accessible name without it (UX
      // spec §8.4).
      refs.maximizeBtn.title = titleWithShortcut(t("tile.maximize"), "tile.maximize");
    }

    // Design system §8.3: three channels for the same state, the header's
    // surface (CSS on `.tile.locked`), the chip in the header and the strip
    // below it. "No state by colour alone" holds here too: shape (a triangle
    // instead of a square, see `.ind-warn`) AND text ("Disconnected", UX spec
    // §10; the word names a situation, not a MECHANISM) carry it in addition
    // to the `--ab-warn` colour.
    //
    // Separate channels (the rule in design system §8.3): `.locked` changes
    // the colour of the header ONLY (CSS), never the tile's focus outline;
    // that belongs to `.tile.focused` alone, whether or not the tile is also
    // locked.
    // When the tile reattaches itself silently or its host is reconnected,
    // the header shows the quiet notice "Reconnecting…" INSTEAD of the lock,
    // not in addition to it (UX spec §5.4, §5.5). The input stays locked
    // meanwhile (`render`, after the reconcile).
    const reconnecting = resolved !== null && (resolved.hostReconnecting || (view.reattach?.series.active ?? false));
    const locked = !reconnecting && (resolved?.inputLocked ?? false);
    // While the terminal waits for a slot for its `open_terminal`, the same
    // chip says "Opening…" (grid spec 2026-10-19 §8.1), and the tile carries
    // `tile--opening` (for acceptance checks and measurements).
    // "Reconnecting…" and "Disconnected" come first, in this order: a waiting
    // tile of a failed host shows "Reconnecting…" or the lock strip with the
    // way back, and its waiting goes on behind it. The input is locked while
    // it waits as well (`render`).
    const opening = view.queued && !locked && !reconnecting;
    const quiet = reconnecting || opening;
    refs.quietChip.hidden = !quiet;
    // Set even while hidden: the chip always carries one of the two texts.
    refs.quietText.textContent = t(opening ? "terminal.opening" : "terminal.reconnecting");
    refs.root.classList.toggle("tile--opening", opening);
    refs.root.classList.toggle("locked", locked);
    refs.lockChip.hidden = !locked;
    // The same pill as in the sidebar (`status-pill.ts`). A locked tile shows
    // only the lock: its channel is gone, so the status would say nothing
    // about what can be seen. The quiet chip stands alone as well, "Opening…"
    // included: the waiting tile shows nothing yet.
    const pill =
      locked || quiet || resolved === null
        ? null
        : agentStatusView(
            resolved.status,
            resolved.statusReason,
            state.isSessionStatusCurrent(resolved.hostId, resolved.name, resolved.socket),
            state.sessionStatusObservedAt(resolved.hostId, resolved.name, resolved.socket),
          );
    refs.agentSlot.hidden = pill === null;
    if (pill) {
      // In a narrow tile the pill shows only its dot (styles.css), so its
      // word is in the tooltip as well, before the reason.
      const element = buildStatusPill(pill);
      if (pill.title !== pill.word) element.title = `${pill.word} · ${pill.title}`;
      refs.agentSlot.replaceChildren(element);
    } else refs.agentSlot.replaceChildren();
    refs.lockStrip.hidden = !locked;
    // Without `{host}`, on purpose: the message does not blame the host,
    // because in the common case exactly ONE channel has died; the host
    // answers, the session list comes through, other tiles of the same host
    // go on working. It says what has happened and how to get back.
    //
    // If the session has ended on the host (the status query no longer found
    // it in a complete list), or a session of the same name has replaced it
    // (`view.replaced`), the strip names that reason, and "Reconnect" goes
    // away: an ended session leaves nothing to attach to (UX spec §5.5), and
    // for a replaced one it would attach to the new session.
    const ended = locked && (resolved?.status === "ended" || view.replaced);
    refs.lockMessage.textContent = locked
      ? ` — ${t(ended ? "terminal.sessionEnded" : "terminal.connectionLost")}`
      : "";
    // The message stays on one line and is cut short in a narrow tile
    // (styles.css); the tooltip carries the full text with "Disconnected",
    // set here and nowhere else.
    if (locked) refs.lockText.title = refs.lockText.textContent ?? "";
    else refs.lockText.removeAttribute("title");
    refs.lockReconnectBtn.hidden = ended;
    return { locked, quiet, queued: view.queued };
  }

  let lastMaximizedAnnounced: number | null = null;
  function maybeAnnounceMaximize(): void {
    if (state.maximizedTile !== null && state.maximizedTile !== lastMaximizedAnnounced) {
      const position = state.tilePosition(state.maximizedTile);
      const maximize = DEFAULT_KEYMAP["tile.maximize"];
      announce.textContent =
        position === null
          ? t("tile.maximized.announceNoIndex", { maximize })
          : t("tile.maximized.announce", { index: String(position + 1), maximize });
    }
    lastMaximizedAnnounced = state.maximizedTile;
  }

  let lastSignature = "";

  /** `true` while the lock sync at the end of `render()` runs; see there. */
  let syncingLocks = false;

  /** `true` while `render()` runs (grid spec 2026-10-19 §8.1). If a terminal
   * reports in there whether it waits for a slot (when it mounts in
   * `reconcile`, or because a disposed tile frees its slot, in `syncViews`
   * and `reconcile`), `setQueued` does not redraw itself: a redraw in the
   * middle of the reconcile would mount the same tile a second time, since
   * its `mountTerminal` has not returned yet; and if a tile frees its slot
   * while it is disposed, the redraw would dispose it a second time, since
   * its `handle` is still set then. What `syncViews` reports, the headers
   * see already; what `reconcile` reports, `renderPass` catches up on after
   * the reconcile. */
  let rendering = false;

  function render(): void {
    if (disposed) return;
    // Saved and restored rather than just cleared: the lock sync at the end
    // runs a nested pass, and the outer one ends only after it.
    const outer = rendering;
    rendering = true;
    try {
      renderPass();
    } finally {
      rendering = outer;
    }
  }

  function renderPass(): void {
    // Before the tile headers: the notice "Reconnecting…" must not outlive a
    // series that ends with this state (see `dropStaleReattaches`).
    dropStaleReattaches();
    syncViews();

    // MUST be decided AND applied before `updateLayout()`: the same condition
    // for correctness as in the comment further down, one level higher. When
    // this render goes from empty to occupied (the first session is added),
    // `.grid` must be visible BEFORE `updateLayout()` measures; otherwise
    // `updateLayout()` would measure a box collapsed by `hidden`, and the
    // `mountTerminal` of `reconcile()` right after would fit to the same
    // wrong size (the same case as the order further down).
    const gridEmpty = state.tiles.length === 0;
    gridEl.hidden = gridEmpty;
    emptyState.hidden = !gridEmpty;
    // The button shows ONLY with a connected host, otherwise the sentence
    // that says what to do first: never both, never neither (UI v2 spec
    // §10).
    const connected = hasConnectedHost();
    emptyButton.hidden = !connected;
    emptyConnectFirst.hidden = connected;
    // Without a connected host ONE sentence remains (UI v2 spec, addendum on
    // the visual check of 2026-09-07, item D). "Pick a session from the
    // sidebar, or start a new one." would then point to two things that do
    // not exist yet: two sentences on top of each other, the first of which
    // misleads.
    emptyBody.hidden = !connected;

    // The order is needed for correctness: the layout and the tile headers
    // are set BEFORE `reconcile` mounts. `mountTerminal` measures
    // synchronously while it builds and reports exactly this size with
    // `open_terminal` (grid spec 2026-10-19 §4.5: a new tile mounts with its
    // final geometry).
    updateLayout();
    const heads = new Map<number, { locked: boolean; quiet: boolean; queued: boolean }>();
    for (const view of views.values()) heads.set(view.id, updateTileHead(view));

    const locks = reconcile();

    // The reconcile can put a tile into the queue (its fresh terminal reports
    // that inside `mountTerminal`) or take it out (disposed, or a disposed
    // tile gave it its slot; grid spec 2026-10-19 §8.1). Its header then
    // shows the state before and is brought up to date here, in the same
    // pass. Only the chip in the header shows the waiting; the layout stays
    // as `mountTerminal` measured it. The lock strip may show again here
    // over a tile whose lock its fresh mount lifts; the nested pass at the
    // end hides it again in the same task, before anything is painted.
    for (const view of views.values()) {
      if (heads.get(view.id)?.queued !== view.queued) heads.set(view.id, updateTileHead(view));
    }

    // Where "Reconnecting…" or the lock strip shows, the terminal takes no
    // input (UX spec §5.4, §5.5), even if its channel has not reported the
    // loss itself yet (say, because an attempt drops the old connection
    // before every terminal could report it). After `reconcile`, so that a
    // terminal just mounted gets the lock as well; the nested pass at the end
    // (`applyInputLocks`) lifts it again for tiles that were just unlocked.
    // The same for "Opening…" (`quiet`, grid spec 2026-10-19 §8.1): the
    // waiting terminal has no channel yet, and while it waits, no input goes
    // out.
    for (const view of views.values()) {
      const head = heads.get(view.id);
      view.handle?.setInputLocked(Boolean(head?.locked || head?.quiet));
    }

    // If the keyboard focus was in a closed tile, it follows to the tile that
    // has the focus now (grid spec 2026-10-19 §5.5); otherwise it would fall
    // to <body>. This keeps the focus; it does not take it (like `refocus`).
    // `AppState` has already moved the focus on close, so the neighbour's
    // `focusin` sees no change and would stay silent (same spec, §4.3): here
    // the live region names number and session. The tile does not light up:
    // that is for choosing a tile (same spec, §6.2). If the neighbour has no
    // terminal, the focus falls to <body>; then nothing follows it, and there
    // is nothing to announce.
    //
    // As in `focusActiveTile`, only a visible tile gets the focus and the
    // announcement (same spec, §8.1). Hidden tiles keep their terminal, and
    // on close `AppState` hands the focus to a hidden neighbour as well. When
    // the maximized tile closes, the maximize ends and all tiles are
    // visible; the check matters only when the focus in `state` lands on a
    // hidden tile.
    if (focusAfterClose) {
      focusAfterClose = false;
      const id = state.focusedTile;
      const handle = id === null ? null : views.get(id)?.handle;
      if (id !== null && handle && state.visibleTileIds().includes(id)) {
        handle.focus();
        announceTile(id);
      }
    }

    maybeAnnounceMaximize();

    // Refit after every change of the number or order of the tiles and on
    // maximize (grid spec 2026-10-19 §4.5), and per tile whose lock strip
    // comes or goes (the 32 px strip costs rows, design system §8.3). A
    // change of focus changes none of these. `refit()` runs through the ONE
    // debounced path in `terminal.ts`, which sends `resize_terminal` only
    // when the columns or rows change, so "all visible tiles" comes down to
    // "every tile whose size changes". Freshly mounted tiles have measured
    // with their final geometry already. The grid never refits hidden tiles;
    // restoring changes the signature and so refits each tile that is
    // visible again exactly once (same spec, §8.1).
    const signature = layoutSignature();
    const sizeRelevantChange = signature !== lastSignature;
    for (const id of state.visibleTileIds()) {
      const view = views.get(id);
      if (!view?.handle || locks.mounted.has(id)) continue;
      const locked = heads.get(id)?.locked ?? false;
      if (sizeRelevantChange || locked !== view.lastLocked) view.handle.refit();
    }
    for (const view of views.values()) view.lastLocked = heads.get(view.id)?.locked ?? false;
    lastSignature = signature;

    // The VERY LAST statement, and that is a condition for correctness, not
    // tidiness: `applyInputLocks` notifies, `render` is the subscriber, so
    // the call runs a nested render pass. If it came before the bookkeeping
    // writes above, the OUTER pass would, once the nested one has returned,
    // overwrite its fresh values with stale ones, and the next render would
    // run a needless refit.
    //
    // This nested pass is also why the user does not see the lock strip
    // flicker: both passes run in ONE JS task, and nothing is painted in
    // between. It also refits a tile whose lock it changes (the 32 px strip
    // comes or goes); for that, `view.lastLocked` already holds the value of
    // THIS pass. A tile unlocked by a fresh mount measured without the strip
    // already (`reconcile` hides it first), so its refit changes no size.
    //
    // The guard deliberately does NOT rely on the proof that this ends ("the
    // second pass collects nothing, because the locks are right now"). The
    // proof holds for today's code; the guard holds for the next change to
    // the mount condition as well. Without it, an endless recursion would be
    // a silent change in some quite different line.
    if (!syncingLocks && (locks.lock.length > 0 || locks.release.length > 0)) {
      syncingLocks = true;
      try {
        state.applyInputLocks(locks.lock, locks.release);
      } finally {
        syncingLocks = false;
      }
    }
  }

  // A real window resize does not change `state`, so `render()` would not
  // run again. Only the new layout comes about here; every terminal refits
  // through its own `window` listener in `terminal.ts` (the same debounced
  // path). A hidden one does not measure then (`setHidden`); the grid refits
  // it when it is restored. No `ResizeObserver`, on purpose: it would fire
  // whenever a container is hidden or shown, and a resize can delete the
  // tmux scrollback of an agent that renders inline (`RESIZE_DEBOUNCE_MS`
  // in `terminal.ts`, design system §7.1).
  const onWindowResize = () => {
    if (!disposed) updateLayout();
  };
  window.addEventListener("resize", onWindowResize);

  const unsubscribe = state.subscribe(render);
  render();

  return {
    // The sidebar has been released after a drag, collapsed or expanded, the
    // icon rail or the compact view came or went, or the stored width arrived
    // (`main.ts`): a new area, a new layout, and every visible tile through
    // the debounced path.
    refit() {
      if (disposed) return;
      updateLayout();
      refitVisible();
    },
    // While the sidebar is dragged, the tiles follow the area at once (grid
    // spec 2026-10-19 §4.5, §6.1): their layout is inline in px, and CSS
    // arranges nothing. The terminals measure only on release (`refit`).
    relayout() {
      if (disposed) return;
      updateLayout();
    },
    focusActiveTile() {
      if (disposed) return;
      const id = state.focusedTile;
      if (id === null) return;
      // A hidden tile keeps its terminal (grid spec 2026-10-19 §8.1), but
      // only a visible one gets the focus: keys into a terminal nobody sees
      // would be input without feedback. The user's paths focus a tile before
      // they maximize it, but `AppState` does not enforce that.
      if (!state.visibleTileIds().includes(id)) return;
      views.get(id)?.handle?.focus();
    },
    sendTouchKey(key) {
      // The same choice as in `focusActiveTile`: only the focused, visible
      // tile gets the key; without one it goes nowhere.
      if (disposed) return;
      const id = state.focusedTile;
      if (id === null || !state.visibleTileIds().includes(id)) return;
      views.get(id)?.handle?.sendTouchKey(key);
    },
    applyTerminalTheme(theme) {
      // A guard as in `focusActiveTile`: after disposing, the handles are
      // stale references, and a change of theme must not touch them.
      if (disposed) return;
      for (const view of views.values()) view.handle?.setTheme(theme);
    },
    applyTerminalFontSize(size) {
      // A guard as in `applyTerminalTheme`.
      if (disposed) return;
      for (const view of views.values()) view.handle?.setFontSize(size);
    },
    moveFocusedTile(delta) {
      const id = state.focusedTile;
      if (id !== null) moveTileByUser(id, delta);
    },
    revealTile(id) {
      if (!disposed) revealTile(id);
    },
    dispose() {
      disposed = true;
      window.removeEventListener("resize", onWindowResize);
      unsubscribe();
      // The timers and `visibilitychange` listeners of running series go
      // with it.
      for (const view of views.values()) {
        cancelReattach(view);
        view.handle?.dispose();
        window.clearTimeout(view.copiedTimer);
        window.clearTimeout(view.flashTimer);
      }
      views.clear();
      el.replaceChildren();
    },
  };
}
