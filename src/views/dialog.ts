// The dialog shell: the generic overlay in `#dialog-root` with a head, a focus
// trap, `inert` on `#app`, Escape on the whole document and the return of the
// focus.
//
// The shell that `mountDialogShell` creates holds the state, not the module:
// `main()` creates its own for each run. `main.test.ts` calls `main()` for
// each test on the same `document`, and module state would let an overlay left
// open or a late callback of an earlier run reach into the next one. The one
// exception is the counter for the heading IDs (`dialogTitles`): it keeps IDs
// unique across the document and affects no run.
import { t } from "../i18n/t";
import { icon } from "../icons";

/** Every element in `root` that is a tab stop of its own, for the focus trap
 * in `openDialog` below. It leaves out `disabled` elements and elements below
 * a `hidden` or `inert` ancestor: `first-run.ts`, for example, shows and hides
 * whole sections with `hidden` (the form during the host check, "Save host"
 * while the check reports a blocking problem), and an element that is hidden
 * but still in the DOM must not count, or Tab would land on an invisible
 * button. Checked through `.hidden` on purpose rather than `getComputedStyle`
 * or `offsetParent`: those give no real layout under jsdom (the test
 * environment), while `.hidden` is plain DOM state, as reliable under jsdom
 * as in the browser.
 *
 * Second pass: a radio GROUP is ONE tab stop. The browser puts only the
 * checked radio of a group (same `name` in the same form, or in the same
 * document without a form) into the sequential focus order; with none
 * checked, this code picks the first one that is not disabled. The bare
 * `input` selector above would otherwise count every radio of a group, like
 * those of the settings dialog, and the trap would compute a `last` the
 * browser never focuses: Tab from the checked radio would leave the panel
 * unnoticed, and Shift+Tab from "Close" would land on a radio that is not
 * checked. Exported for `focusSidebar` in `main.ts` and for the tests that
 * count tab stops; `main.ts` passes it on to `main.test.ts`. */
export function focusableElements(root: HTMLElement): HTMLElement[] {
  const candidates = Array.from(
    root.querySelectorAll<HTMLElement>(
      'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    ),
  );
  const visible = candidates.filter((el) => {
    if (el.matches(":disabled")) return false;
    for (let node: HTMLElement | null = el; node && node !== root; node = node.parentElement) {
      if (node.hidden || node.inert || node.hasAttribute("inert")) return false;
    }
    return true;
  });
  return visible.filter((el) => {
    if (!(el instanceof HTMLInputElement) || el.type !== "radio") return true;
    // A radio without a `name` forms no group and stays a tab stop of its
    // own.
    if (el.name === "") return true;
    // The group spans the form or the document, not `root`, on purpose: the
    // browser forms the group that way, and the trap has to see the same
    // order as the browser.
    const scope: ParentNode = el.form ?? el.ownerDocument;
    const group = Array.from(
      scope.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    ).filter((r) => r.name === el.name && (r.form ?? r.ownerDocument) === scope && !r.disabled);
    return (group.find((r) => r.checked) ?? group[0]) === el;
  });
}

/** A counter for the ID of the heading that `aria-labelledby` names: a new
 * one for each opening, unique across the document (the same pattern as
 * `settingsId` in `settings-rows.ts`). */
let dialogTitles = 0;

export interface DialogOptions {
  /** The heading in the head of the overlay. */
  title: string;
  /** A wide shell (UI v2 spec §11.1), see `openDialog`. */
  wide?: boolean;
  /** A large shell with a fixed height (settings framework spec 2026-09-14
   * §2), see `openDialog`. */
  large?: boolean;
  /** Where the focus returns when the element that opened the overlay is no
   * longer in the document at close time (or was `document.body`). */
  fallbackFocus?: () => HTMLElement | null;
}

export interface DialogHandle {
  /** The body of the overlay, into which `build` put the content. */
  body: HTMLElement;
  /** Closes exactly this overlay. If it is already closed or replaced by a
   * new one, nothing happens. */
  close(): void;
}

export interface DialogShell {
  /** Opens an overlay and closes an open one first. `build` puts the content
   * into the body; its `dispose()` runs on every way out (the close button,
   * Escape, `closeDialog`, `DialogHandle.close`, replacement). */
  openDialog(options: DialogOptions, build: (container: HTMLElement) => { dispose(): void }): DialogHandle;
  /** Closes the open overlay, whichever it is. */
  closeDialog(): void;
  /** Is an overlay or a host key prompt (TOFU) open? Both make `#app` inert;
   * the key listeners (`keyboard.ts`) ask, so that no chord and no Escape
   * acts behind them. */
  isDialogOpen(): boolean;
  /** Reports a host key prompt that opens or closes (`onOpenChange` of
   * `mountHostKeyPrompt`), see `hostKeyPromptOpen`. */
  setHostKeyPromptOpen(open: boolean): void;
}

/** Creates the dialog shell over `dialogRoot` (`#dialog-root`) and makes
 * `app` (`#app`) inert while an overlay is open. Creating it changes nothing
 * in the DOM yet. */
export function mountDialogShell(dialogRoot: HTMLElement, app: HTMLElement): DialogShell {
  /** The content of the open overlay; `null` while none is open. */
  let dialogHandle: { dispose(): void } | null = null;

  // `aria-modal="true"` tells screen readers that EVERYTHING outside the
  // overlay is inert. That is not true by itself: `#dialog-root` comes AFTER
  // `#app` in the DOM (index.html), the sidebar stays mounted and its buttons
  // would stay reachable with Tab, and the scrim blocks only the mouse, not the
  // keyboard focus. A keyboard user could trigger "Remove…" on a host behind
  // the scrim. Three pieces make the promise of `aria-modal` true: the focus
  // trap, `#app.inert`, and an Escape handler on the document instead of the
  // panel. `lastFocusedBeforeDialog` remembers WHERE the focus came from, so
  // that it returns there on close (WAI-ARIA dialog pattern) instead of
  // landing anywhere or nowhere.
  let lastFocusedBeforeDialog: HTMLElement | null = null;
  let dialogFocusFallback: (() => HTMLElement | null) | null = null;

  /** Is a host key prompt (TOFU) open? Set through `setHostKeyPromptOpen`
   * below, which main.ts passes to `mountHostKeyPrompt` as `onOpenChange`.
   *
   * The prompt can appear over an open overlay: "Add host" connects from
   * inside one. The backend holds the SSH handshake until someone answers or
   * `HOST_KEY_PROMPT_TIMEOUT` (60 s, `commands.rs`) runs out, and then the
   * attempt ends without a connection. The fingerprint the user is meant to
   * check has to be visible and reachable all that time.
   *
   * The stacking level alone (200 against 100, see the stacking ladder in
   * styles.css) fixes the mouse and the visibility. It does NOT fix the two
   * things this file adds: the focus trap below pulls the focus back into
   * `.dialog-panel` wherever it is, and `#dialog-root` would stay reachable
   * with Tab. Both are switched off while a prompt is open.
   *
   * Why the overlay is NOT closed then (the obvious alternative): over "Add
   * host" it shows `first-run.ts` with a `connect_host` still running, and
   * its `dispose()` releases that connection (`releaseConnection`). Closing
   * would throw away exactly the connection the user is about to allow with
   * "Trust and continue": they would answer a security question whose only
   * result is that nothing happens, and lose their input on top. Not hidden
   * (`hidden`) either: the prompt brings its own window-filling scrim and
   * covers the overlay anyway, and the overlay may stay visible, because its
   * "Connecting…" explains WHY a host key is being asked for. So: covered and
   * inert, not closed. */
  let hostKeyPromptOpen = false;

  function onDialogKeydown(event: KeyboardEvent): void {
    // While a host key prompt is open, the keyboard belongs to IT (see
    // `hostKeyPromptOpen` above), Escape included: Escape would otherwise
    // close the overlay behind the prompt and throw away the connection the
    // user is deciding about, in the middle of the decision. The prompt has
    // named ways out, "Reject" and "Trust and continue", and Escape does
    // nothing there either (`host-key-prompt.ts`).
    if (hostKeyPromptOpen) return;
    if (event.key === "Escape") {
      // During an IME composition, Escape cancels the composition; it
      // belongs to the field, not the dialog (as in `terminal-search.ts`).
      if (event.isComposing) return;
      closeDialog();
      return;
    }
    if (event.key !== "Tab") return;

    const panel = dialogRoot.querySelector<HTMLElement>(".dialog-panel");
    if (!panel) return;
    const focusables = focusableElements(panel);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;

    // Wraps around at the other end, AND pulls the focus back into the trap
    // if it is already outside (moved there by code, say);
    // `!panel.contains(active)` covers both in the same line.
    if (event.shiftKey) {
      if (active === first || !panel.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else {
      if (active === last || !panel.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  /** The generic overlay for "Add host", "Edit host", "New session", the
   * settings and quick open. Unlike the first run with no hosts
   * (`showFirstRunInGrid` in main.ts), it must NOT displace the grid:
   * `dialogRoot` (`#dialog-root`) lies outside `#app` (index.html), and so
   * outside `#grid`, and a mounted grid with its running terminals stays
   * untouched. `host-form.ts` and `first-run.ts` have no cancel button of
   * their own; the close button in the head AND Escape give every dialog the
   * same way out, instead of adding one to each.
   *
   * `options.wide` (UI v2 spec §11.1): the session dialog carries the
   * directory tree and needs 520 instead of 480 pixels. The width belongs to
   * the shell, not the content, hence a switch here instead of a rule in
   * `session-dialog.ts`.
   *
   * `options.large` (settings framework spec 2026-09-14 §2): 760 x 540 with a
   * fixed height for the settings dialog with its navigation. Switching
   * sections does not make the dialog jump; the settings panel inside scrolls
   * by itself. */
  function openDialog(
    options: DialogOptions,
    build: (container: HTMLElement) => { dispose(): void },
  ): DialogHandle {
    closeDialog();

    lastFocusedBeforeDialog = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogFocusFallback = options.fallbackFocus ?? null;
    // See the comment on `aria-modal` above: while the overlay is open, the
    // rest of the app really is out of reach for the keyboard AND assistive
    // technology, not only claimed to be.
    app.inert = true;

    const panel = document.createElement("div");
    panel.className = "dialog-panel";
    if (options.wide) panel.classList.add("dialog-panel--wide");
    if (options.large) panel.classList.add("dialog-panel--large");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");

    const head = document.createElement("div");
    head.className = "dialog-head";
    const heading = document.createElement("h2");
    heading.textContent = options.title;
    // UX spec §11: a dialog is named by its heading. Done here in the shell,
    // so that every content gets the name without having to think of it.
    heading.id = `dialog-title-${++dialogTitles}`;
    panel.setAttribute("aria-labelledby", heading.id);
    head.appendChild(heading);

    const closeButton = document.createElement("button");
    closeButton.type = "button";
    closeButton.className = "dialog-close-btn";
    closeButton.setAttribute("aria-label", t("app.close"));
    closeButton.title = t("app.close");
    // An icon instead of a "✕" character (UI v2 spec §13.2): an ornament,
    // and the name stays in aria-label and title (the same pattern as the
    // tile's close button in grid.ts). The box holds the 16 px icon, and
    // `icon()` already returns the SVG with `aria-hidden`.
    const closeIcon = document.createElement("span");
    closeIcon.className = "icon-box";
    closeIcon.setAttribute("aria-hidden", "true");
    closeIcon.appendChild(icon("x"));
    closeButton.appendChild(closeIcon);
    closeButton.addEventListener("click", () => closeDialog());
    head.appendChild(closeButton);
    panel.appendChild(head);

    const body = document.createElement("div");
    body.className = "dialog-body";
    panel.appendChild(body);

    dialogRoot.appendChild(panel);
    // The reverse case of `setHostKeyPromptOpen` below: an overlay that opens
    // WHILE a prompt is already open. Without this line it would be the only
    // overlay that is not inert.
    dialogRoot.inert = hostKeyPromptOpen;

    const contentHandle = build(body);
    dialogHandle = contentHandle;

    // Escape listens on the `document`, NOT on the `panel` (see the comment
    // on `aria-modal` above): a handler on the panel acts only while the
    // focus is INSIDE it. When it is outside, the very case the focus trap and
    // `inert` are there for, Escape would do nothing. On `keydown` rather
    // than `keyup`: the same event the Tab wrap above listens to.
    document.addEventListener("keydown", onDialogKeydown);

    // The focus moves to the FIRST control of the overlay (WAI-ARIA dialog
    // pattern): the close button really is the first tab stop in the DOM
    // (head before body), no special case.
    closeButton.focus();

    return {
      body,
      // `closeDialog()` empties `dialogRoot`: when the panel no longer hangs
      // there, this overlay is already closed or replaced, and a late call
      // must not close its successor.
      close: () => {
        if (panel.parentNode === dialogRoot) closeDialog();
      },
    };
  }

  function closeDialog(): void {
    dialogHandle?.dispose();
    dialogHandle = null;
    dialogRoot.replaceChildren();
    document.removeEventListener("keydown", onDialogKeydown);
    // NOT simply `false`: while a host key prompt is open, IT keeps #app
    // inert. Otherwise the sidebar behind it would be reachable with Tab for
    // the rest of the prompt, only because this overlay closed at the same
    // time.
    app.inert = hostKeyPromptOpen;
    // The focus returns to the element that opened the overlay (WAI-ARIA
    // dialog pattern). `document.contains` guards against an element that has
    // left the DOM since, such as a sidebar row whose host was removed in the
    // meantime; then `fallbackFocus` decides.
    const originalTarget = lastFocusedBeforeDialog;
    const returnTarget = originalTarget && originalTarget !== document.body && document.contains(originalTarget)
      ? originalTarget
      : dialogFocusFallback?.() ?? originalTarget;
    dialogFocusFallback = null;
    if (returnTarget && document.contains(returnTarget)) {
      returnTarget.focus();
    }
    lastFocusedBeforeDialog = null;
  }

  /** See `hostKeyPromptOpen` above for the full reason. `inert` covers at
   * once both channels a z-index cannot reach: no click and no tab stop in
   * the overlay any more, and it is gone for assistive technology. The same
   * tool `openDialog` uses to make `#app` inert, one level higher. */
  function setHostKeyPromptOpen(open: boolean): void {
    hostKeyPromptOpen = open;
    dialogRoot.inert = open;
    // The app too, not only the dialog layer: otherwise the sidebar behind
    // the scrim is reachable with Tab, up to "Remove…". Released only when no
    // generic dialog is open EITHER (`dialogHandle`, see `openDialog` and
    // `closeDialog` above): a host key prompt that closes while "Add host" is
    // still open must not release #app early.
    app.inert = open || dialogHandle !== null;
  }

  return {
    openDialog,
    closeDialog,
    // The prompt counts too: it lies above everything and keeps `#app` inert
    // like an overlay. Without it, Escape behind its scrim would restore a
    // maximized tile, and Ctrl+Shift+N or P would open dialogs below it.
    isDialogOpen: () => dialogHandle !== null || hostKeyPromptOpen,
    setHostKeyPromptOpen,
  };
}
