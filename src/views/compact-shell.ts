// The compact view for narrow screens, mainly phones (Android spec
// 2026-10-27 §5.1).
//
// Under `COMPACT_QUERY`, `#app` has a single column: a header bar on top, the
// grid below it at full width. The sidebar becomes a drawer that covers the
// grid instead of shrinking it -- so the terminals keep their size, and
// opening and closing it sends no `resize_terminal` (a resize can cost an
// agent such as Codex its tmux scrollback: V12 in spec 2026-07-25 §2). The
// grid shows exactly one tile: the focused one, maximized. The tiles
// themselves stay as they are; the sidebar lists them with their number, and
// a tap on a session brings it to the front and closes the drawer.
//
// `main.ts` mounts this view on Android only, never on the desktop. On
// Android, a wider window (a tablet in landscape) sees none of it.

import { onBackButtonPress } from "@tauri-apps/api/app";
import type { AppState } from "../state/app-state";
import { icon } from "../icons";
import { t } from "../i18n/t";

/** The view is compact up to 720 px of width (any phone in portrait) and on
 * a screen up to 500 px high (any phone in landscape: about 780 to 930 px
 * wide but hardly 430 px high, where the sidebar and the canvas margin would
 * leave the terminal too little). The height is that of the screen
 * (`device-height`), not of the window: the on-screen keyboard shrinks the
 * window, and a tablet in landscape would otherwise jump into the compact
 * view whenever the user types. */
export const COMPACT_QUERY = "(max-width: 720px), (max-device-height: 500px)";

export interface CompactShellOptions {
  /** `#app`: gets the classes `compact` and `compact-sessions-open`. The class
   * `compact` is also set on `<html>`: dialogs, the host key prompt and the
   * global banner sit outside `#app`, and their rules for narrow screens need
   * an ancestor. */
  app: HTMLElement;
  state: AppState;
  /** The number of waiting sessions, counted as for the window title. */
  waitingCount(): number;
  /** The header bar's title for the session in the focused tile, `null`
   * without one. */
  focusedLabel(): string | null;
  /** The view has become compact, or is no longer: the classes are set, and
   * the grid has another area. Not called for the state at the mount. */
  onCompactChange(): void;
  /** For tests: the media query match. */
  matchMedia?: (query: string) => MediaQueryList;
  /** For tests: Android's back gesture. */
  onBackButton?: typeof onBackButtonPress;
}

export interface CompactShellHandle {
  /** Is the view compact right now? */
  isCompact(): boolean;
  /** Is the drawer open? Never outside the compact view. */
  sessionsOpen(): boolean;
  setSessionsOpen(open: boolean): void;
  dispose(): void;
}

export function mountCompactShell(opts: CompactShellOptions): CompactShellHandle {
  const { app, state } = opts;
  const query = (opts.matchMedia ?? window.matchMedia.bind(window))(COMPACT_QUERY);
  const onBack = opts.onBackButton ?? onBackButtonPress;

  const bar = document.createElement("div");
  bar.id = "compact-bar";
  bar.className = "compact-bar";

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "compact-bar-toggle btn btn--text";
  toggle.appendChild(icon("menu"));
  const toggleLabel = document.createElement("span");
  toggleLabel.className = "compact-bar-label";
  toggleLabel.textContent = t("compact.sessions");
  toggle.appendChild(toggleLabel);
  const waitingBadge = document.createElement("span");
  waitingBadge.className = "compact-bar-waiting";
  waitingBadge.hidden = true;
  toggle.appendChild(waitingBadge);

  const title = document.createElement("span");
  title.className = "compact-bar-title";

  bar.append(toggle, title);
  app.prepend(bar);

  /** The user's choice while there are tiles; without a tile,
   * `sessionsShown()` decides. */
  let open = false;
  /** The tile this view maximized itself; on leaving the compact view, it
   * releases only that one. */
  let ownMaximize: number | null = null;
  let lastFocused = state.focusedTile;
  let lastTileCount = state.tiles.length;
  let backListener: { unregister(): Promise<void> } | null = null;
  let backPending = false;
  let disposed = false;

  function compact(): boolean {
    return query.matches;
  }

  /** Is the drawer open? Without a tile there is nothing to see behind it:
   * then it is open as soon as there are hosts, and closed without a host, so
   * that the first run in the grid is visible. */
  function sessionsShown(): boolean {
    if (!compact()) return false;
    if (state.tiles.length === 0) return state.hosts.length > 0;
    return open;
  }

  toggle.addEventListener("click", () => setOpen(!sessionsShown()));

  function setOpen(next: boolean): void {
    open = next;
    render();
  }

  /** Exactly one tile visible: the focused one, else the first. Maximizes
   * only where there is more than one; a single tile fills the grid anyway. */
  function keepOneTile(): void {
    if (!compact() || state.tiles.length < 2) return;
    const target = state.focusedTile ?? state.tiles[0].id;
    if (state.maximizedTile === target) return;
    ownMaximize = target;
    state.toggleMaximize(target);
  }

  /** On leaving the compact view, releases only the maximize this view set:
   * the grid shows all tiles again, unless a tile is maximized that this
   * view did not maximize. */
  function releaseMaximize(): void {
    if (ownMaximize !== null && state.maximizedTile === ownMaximize) state.toggleMaximize(ownMaximize);
    ownMaximize = null;
  }

  function onStateChanged(): void {
    if (disposed) return;
    const focusedChanged = state.focusedTile !== null && state.focusedTile !== lastFocused;
    const tileAdded = state.tiles.length > lastTileCount;
    lastFocused = state.focusedTile;
    lastTileCount = state.tiles.length;
    // A chosen or newly opened session should be visible.
    if (focusedChanged || tileAdded) open = false;
    keepOneTile();
    render();
  }

  function onQueryChanged(): void {
    if (disposed) return;
    if (compact()) keepOneTile();
    else releaseMaximize();
    render();
    opts.onCompactChange();
  }

  function render(): void {
    const isCompact = compact();
    const showSessions = sessionsShown();
    app.classList.toggle("compact", isCompact);
    app.ownerDocument.documentElement.classList.toggle("compact", isCompact);
    app.classList.toggle("compact-sessions-open", showSessions);
    toggle.setAttribute("aria-expanded", String(showSessions));
    toggle.title = showSessions ? t("compact.sessions.hide") : t("compact.sessions.show");
    const waiting = opts.waitingCount();
    waitingBadge.hidden = waiting === 0;
    waitingBadge.textContent = waiting === 0 ? "" : t("attention.waiting", { count: String(waiting) });
    title.textContent = opts.focusedLabel() ?? "";
    syncBackButton(showSessions && state.tiles.length > 0);
  }

  /** While the drawer is open with a tile behind it, the back gesture closes
   * it. Otherwise no listener is registered, and the gesture keeps its
   * default: Tauri passes it to Android, which moves the app to the
   * background (on Android 7 to 11 it ends the activity, Android spec
   * 2026-10-27 §5.6). */
  function syncBackButton(wanted: boolean): void {
    if (backPending) return;
    if (wanted && backListener === null) {
      backPending = true;
      onBack(() => setOpen(false))
        .then((listener) => {
          backPending = false;
          backListener = listener;
          if (disposed || !(sessionsShown() && state.tiles.length > 0)) releaseBack();
        })
        .catch(() => {
          // No listener could be registered: the drawer still closes with
          // its button.
          backPending = false;
        });
    } else if (!wanted && backListener !== null) {
      releaseBack();
    }
  }

  function releaseBack(): void {
    const listener = backListener;
    backListener = null;
    void listener?.unregister().catch(() => {});
  }

  const unsubscribe = state.subscribe(onStateChanged);
  query.addEventListener("change", onQueryChanged);
  keepOneTile();
  render();

  return {
    isCompact: compact,
    sessionsOpen: sessionsShown,
    setSessionsOpen: setOpen,
    dispose() {
      disposed = true;
      unsubscribe();
      query.removeEventListener("change", onQueryChanged);
      releaseBack();
      bar.remove();
      app.classList.remove("compact", "compact-sessions-open");
      app.ownerDocument.documentElement.classList.remove("compact");
    },
  };
}
