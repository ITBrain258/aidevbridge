// The sidebar's resize handle (UX spec §7.8): a 6 px strip with
// `role="separator"` just right of `#sidebar`, in the gap to the grid. The
// width lives in the token `--ab-sidebar-w`, from which `#app` takes its first
// column; this module sets it inline on its target (`#app`) and is its only
// writer at run time. Until it sets one, the default from styles.css applies.
//
// While dragging, the token follows and, through `onInput`, so does the layout
// of the tiles. The terminals adapt only on release, once (grid spec
// 2026-10-19 §4.5): in main.ts, `onCommit` calls `gridHandle.refit()` and the
// debounced save. Keys and double click report once per change. An input that
// does not change the width reports nothing: a drag back to its starting
// point, ← at the lower bound or Home at 240.
//
// Collapsed, the handle disappears with `#sidebar` (`display: none` in
// styles.css); `setHidden` also sets `hidden`, which `focusableElements`
// (dialog.ts) and the tests can see.
import { t } from "../i18n/t";

/** Default and bounds of the width in px (UX spec §7.8). The default is the
 * one of `--ab-sidebar-w` in styles.css (`styles.test.ts` checks that).
 *
 * The lower bound is 208: only from 208 px on does the toolbar of a connected
 * host (Disconnect, New session, Reload sessions, ⋯) fit in one line, also
 * with the list's scroll bar, and from 240 the arrow steps hit exactly 224
 * and 208. Rust still accepts 200 to 480 and sets anything outside to 240;
 * the clamp here shows a stored value of 200 to 207 as 208, without writing
 * it. */
export const SIDEBAR_WIDTH_DEFAULT = 240;
export const SIDEBAR_WIDTH_MIN = 208;
export const SIDEBAR_WIDTH_MAX = 480;
/** The step of the arrow keys. */
const KEY_STEP = 16;

export interface SidebarResizeOptions {
  /** The element whose column reads the width (`#app`): the token is set
   * inline there. */
  target: HTMLElement;
  /** A change is complete: the release after a drag, a key, a double click.
   * Only when the width really changed. */
  onCommit(width: number): void;
  /** The width changed, also in the middle of a drag; the token is set
   * already. For whatever has to follow the new area at once without
   * measuring; measuring is left to `onCommit` (grid spec 2026-10-19 §4.5).
   * `setWidth` reports here too (the stored width at startup). */
  onInput?(width: number): void;
}

export interface SidebarResizeHandle {
  /** Sets a width without calling `onCommit` (the stored one at startup).
   * Clamped and rounded to an integer; `true` if it changed. */
  setWidth(width: number): boolean;
  /** Collapsed sidebar: the handle can be neither seen nor reached. A drag
   * under way ends and reports its width if it changed. */
  setHidden(hidden: boolean): void;
}

function clampWidth(value: number): number {
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(value)));
}

/** Appends the handle to `container` (in the app `#sidebar`, after the
 * sidebar itself). */
export function mountSidebarResize(container: HTMLElement, opts: SidebarResizeOptions): SidebarResizeHandle {
  let width = SIDEBAR_WIDTH_DEFAULT;
  /** The drag under way: which pointer, where it started, from which
   * width. */
  let drag: { pointerId: number; startX: number; startWidth: number } | null = null;

  const handle = document.createElement("div");
  handle.className = "sb-resize";
  handle.setAttribute("role", "separator");
  handle.setAttribute("aria-orientation", "vertical");
  handle.setAttribute("aria-label", t("sidebar.resize"));
  handle.setAttribute("aria-valuemin", String(SIDEBAR_WIDTH_MIN));
  handle.setAttribute("aria-valuemax", String(SIDEBAR_WIDTH_MAX));
  handle.setAttribute("aria-valuenow", String(width));
  // A tab stop of its own: ←/→ and Home work only with the focus on the
  // handle.
  handle.tabIndex = 0;
  container.appendChild(handle);

  /** After the setup, the only writer of the token and `aria-valuenow`. */
  function apply(next: number): boolean {
    const clamped = clampWidth(next);
    if (clamped === width) return false;
    width = clamped;
    opts.target.style.setProperty("--ab-sidebar-w", `${width}px`);
    handle.setAttribute("aria-valuenow", String(width));
    opts.onInput?.(width);
    return true;
  }

  function commit(next: number): void {
    if (apply(next)) opts.onCommit(width);
  }

  /** Ends the drag under way and reports the width if it changed. On release
   * the browser sends `pointerup` first, then `lostpointercapture`: the first
   * ends the drag, the second finds none left. A cancel (`pointercancel`)
   * arrives only through the second. */
  function endDrag(): void {
    if (!drag) return;
    const { startWidth } = drag;
    drag = null;
    handle.classList.remove("sb-resize--dragging");
    if (width !== startWidth) opts.onCommit(width);
  }

  handle.addEventListener("pointerdown", (event) => {
    // A second pointer during a drag does not take it over.
    if (event.button !== 0 || drag) return;
    // Otherwise the drag would select text in the sidebar and the tiles, and
    // the press would pull the focus to the handle. A drag with the mouse
    // leaves the focus where it was, mostly in the terminal, which keeps
    // getting the key presses; the keyboard reaches the handle with Tab.
    event.preventDefault();
    // The capture sends every further event of this pointer to the handle,
    // even after the pointer has long left the 6 px strip. Without it there
    // is no drag: its release might never arrive here.
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      return;
    }
    drag = { pointerId: event.pointerId, startX: event.clientX, startWidth: width };
    handle.classList.add("sb-resize--dragging");
  });
  handle.addEventListener("pointermove", (event) => {
    if (drag?.pointerId !== event.pointerId) return;
    // Once the main button is no longer pressed, the drag is over, even if
    // its `pointerup` never arrived. This move is no longer part of it.
    if ((event.buttons & 1) === 0) {
      endDrag();
      return;
    }
    apply(drag.startWidth + event.clientX - drag.startX);
  });
  handle.addEventListener("pointerup", (event) => {
    if (drag?.pointerId !== event.pointerId) return;
    apply(drag.startWidth + event.clientX - drag.startX);
    endDrag();
  });
  handle.addEventListener("lostpointercapture", (event) => {
    if (drag?.pointerId === event.pointerId) endDrag();
  });

  handle.addEventListener("dblclick", () => commit(SIDEBAR_WIDTH_DEFAULT));

  handle.addEventListener("keydown", (event) => {
    // With Shift, Ctrl, Alt or Meta the key belongs to others: Ctrl+Shift
    // with a key is left to the chords of the keymap, and keyboard.ts blocks
    // Alt+Left and Alt+Right as browser keys.
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
    let next: number;
    switch (event.key) {
      case "ArrowLeft":
        next = width - KEY_STEP;
        break;
      case "ArrowRight":
        next = width + KEY_STEP;
        break;
      case "Home":
        next = SIDEBAR_WIDTH_DEFAULT;
        break;
      default:
        return;
    }
    event.preventDefault();
    commit(next);
  });

  return {
    setWidth: apply,
    setHidden(hidden) {
      // Collapsed during a drag: the drag ends at once and reports the width
      // that was just visible (if it changed), the same one that comes back
      // on expanding. A later release on the hidden handle reports nothing.
      if (hidden) endDrag();
      handle.hidden = hidden;
    },
  };
}
