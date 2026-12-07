// The terminal menu (UX spec §6.3): the menu a right click in the terminal
// opens. A pure view -- it knows neither xterm nor the clipboard;
// `terminal.ts` builds the entries ("Copy" enabled or greyed out) and carries
// out what is chosen. The menu box and its entries look like the sidebar's
// host menu (`.sb-menu`, `.sb-menu-item`).
//
// The menu hangs on `body`, not on the terminal: `.tile-terminal` clips its
// content, and a redraw of the tile must not remove the menu with it. Closed
// means NOT IN THE DOM -- a menu that is only hidden would be one more tab
// stop (see the reason in `sidebar.ts`).

import { computeMenuPosition } from "./menu-position";

/** The entries of the right-click menu (UX spec §6.3; the two move entries:
 * spec 2026-10-19 §5.4). */
export type TerminalMenuActionId = "copy" | "paste" | "selectAll" | "find" | "moveEarlier" | "moveLater";

export interface TerminalMenuItem {
  /** Plus "openLink": the entry of the confirmation before an OSC 8 link
   * whose visible text does not show its target. */
  id: TerminalMenuActionId | "openLink";
  label: string;
  /** Shortcut, at the right of the entry. Only a hint: the menu binds no
   * key. */
  shortcut?: string;
  /** Greyed out and without effect. Marked with `aria-disabled`, not
   * `disabled`: the entry stays focusable, so a click on it keeps the focus
   * in the menu and does nothing. */
  disabled?: boolean;
}

/** The label (and shortcut) of each entry, and the hint line. They come from
 * the caller (`grid.ts`): `terminal.ts` has no i18n and does not look
 * shortcuts up in the keymap. */
export interface TerminalMenuTexts {
  items: Record<TerminalMenuActionId, { label: string; shortcut?: string }>;
  /** The shortcuts of Copy and Paste while "Use Ctrl+C and Ctrl+V" is off:
   * `items.copy.shortcut` and `items.paste.shortcut` (Ctrl+C, Ctrl+V) do not
   * work then, only the fixed keys with Shift. A shortcut that does nothing
   * would be a lie. */
  fixedShortcuts: { copy: string; paste: string };
  /** A non-selectable line under the entries; `terminal.ts` shows it only
   * while a program uses the mouse. */
  mouseHint: string;
}

export interface TerminalMenuOptions {
  /** The pointer's position in window coordinates (`clientX`/`clientY`). */
  x: number;
  y: number;
  items: TerminalMenuItem[];
  /** A non-selectable line ABOVE the entries, also the list's name for
   * assistive technology (in the confirmation before a link: its full
   * target). */
  heading?: string;
  hint?: string;
  /** For this many milliseconds after opening, click, Enter and Space choose
   * nothing; the menu stays open meanwhile. For a confirmation whose trigger
   * would otherwise hit its entry: `placeTerminalMenu` keeps a tall menu at
   * the top of the window, so the entry can lie under the pointer (the second
   * click of a double click), and the focus is on it (a quick Enter). Without
   * a value, choosing works at once. */
  armDelayMs?: number;
  /** An entry was chosen. The menu is already closed and `onClose` called:
   * the caller puts the focus into the terminal there, and an entry like
   * "Find…" then moves it to its input field. */
  onSelect(id: TerminalMenuItem["id"]): void;
  /** The menu is closed, whatever the reason (choice, Esc, Tab, click
   * outside, focus loss, mouse wheel, resize, `close()`). Exactly once. */
  onClose(): void;
}

interface Size {
  width: number;
  height: number;
}

/** The menu's place at the pointer: downwards if it fits, else upwards
 * (`computeMenuPosition`); also kept inside the window horizontally and at
 * the top, which that function does not do. Pure, because jsdom measures no
 * box. */
export function placeTerminalMenu(
  pointer: { x: number; y: number },
  size: Size,
  viewport: Size,
): { left: number; top: number } {
  const vertical = computeMenuPosition(
    { left: pointer.x, top: pointer.y, bottom: pointer.y },
    size.height,
    viewport.height,
  );
  return {
    left: Math.max(0, Math.min(vertical.left, viewport.width - size.width)),
    top: Math.max(0, vertical.top),
  };
}

interface Entry {
  item: TerminalMenuItem;
  button: HTMLButtonElement;
}

function buildButton(item: TerminalMenuItem): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "sb-menu-item terminal-menu-item";
  button.setAttribute("role", "menuitem");
  // Only `focusEntry` sets the tab stop (`tabindex="0"`).
  button.tabIndex = -1;
  if (item.disabled) button.setAttribute("aria-disabled", "true");

  const label = document.createElement("span");
  label.className = "terminal-menu-label";
  label.textContent = item.label;
  button.appendChild(label);
  if (item.shortcut) {
    const shortcut = document.createElement("span");
    shortcut.className = "terminal-menu-shortcut";
    shortcut.textContent = item.shortcut;
    button.appendChild(shortcut);
  }
  return button;
}

export function openTerminalMenu(opts: TerminalMenuOptions): { close(): void } {
  const root = document.createElement("div");
  root.className = "sb-menu terminal-menu";
  // Focusable, but not by Tab: otherwise a click on something unfocusable in
  // the menu (the hint line, the border) moves the focus to <body>, and
  // `focusout` would close the menu.
  root.tabIndex = -1;

  // The heading and hint lines stand next to the entry list, not in it: a
  // child of role=menu is an item, a group or a separator.
  if (opts.heading) {
    const heading = document.createElement("div");
    heading.className = "terminal-menu-heading";
    heading.textContent = opts.heading;
    root.appendChild(heading);
  }
  const list = document.createElement("div");
  list.setAttribute("role", "menu");
  if (opts.heading) list.setAttribute("aria-label", opts.heading);
  root.appendChild(list);

  const entries: Entry[] = opts.items.map((item) => ({ item, button: buildButton(item) }));
  for (const entry of entries) list.appendChild(entry.button);
  // Disabled entries stay out of arrow-key navigation.
  const enabled = entries.filter((entry) => !entry.item.disabled);

  if (opts.hint) {
    const hint = document.createElement("div");
    hint.className = "terminal-menu-hint";
    hint.textContent = opts.hint;
    root.appendChild(hint);
  }

  let closed = false;
  // `armDelayMs`: nothing is chosen until then (see `activate`).
  let armed = !opts.armDelayMs;
  const armTimer = armed
    ? undefined
    : window.setTimeout(() => {
        armed = true;
      }, opts.armDelayMs);

  function contains(target: EventTarget | null): boolean {
    return target instanceof Node && root.contains(target);
  }

  function focusEntry(entry: Entry | undefined): void {
    for (const other of entries) other.button.tabIndex = other === entry ? 0 : -1;
    (entry?.button ?? root).focus();
  }

  /** Moves to the next enabled entry, wrapping around. If the focus is on
   * none (on the menu root or a disabled entry), it starts at the start or
   * the end of the list. */
  function move(step: 1 | -1, from: Entry | undefined): void {
    if (enabled.length === 0) return;
    const index = from ? enabled.indexOf(from) : -1;
    if (index === -1) {
      focusEntry(step === 1 ? enabled[0] : enabled[enabled.length - 1]);
      return;
    }
    focusEntry(enabled[(index + step + enabled.length) % enabled.length]);
  }

  function close(): void {
    // The flag first: removing the menu, and the focus `onClose` puts into
    // the terminal, can fire `focusout` on the focused entry, which would run
    // in here again.
    if (closed) return;
    closed = true;
    window.clearTimeout(armTimer);
    document.removeEventListener("mousedown", onPointerDown, true);
    document.removeEventListener("wheel", onWheel, true);
    window.removeEventListener("resize", close);
    root.remove();
    opts.onClose();
  }

  function activate(entry: Entry): void {
    // Before `armDelayMs`, a click or key still belongs to the gesture that
    // opened the menu: choose nothing, stay open.
    if (closed || entry.item.disabled || !armed) return;
    // Close FIRST and give the focus back, THEN act (as in the host menu):
    // otherwise an entry like "Find…" would set the focus on its input field,
    // and `onClose` would pull it back into the terminal.
    close();
    opts.onSelect(entry.item.id);
  }

  // Capture at the document: `terminal.ts` stops the right button at the
  // terminal container (`stopPropagation`), and a right click on another
  // terminal must still close this menu.
  function onPointerDown(event: MouseEvent): void {
    if (!contains(event.target)) close();
  }

  // Closes on the mouse wheel outside the menu, not on the `scroll` event:
  // xterm 6 moves its view without a native scroll (`SmoothScrollableElement`
  // in its `Viewport` sets no DOM `scrollTop`).
  function onWheel(event: WheelEvent): void {
    if (!contains(event.target)) close();
  }

  function onKeyDown(event: KeyboardEvent): void {
    const current = entries.find((entry) => entry.button === event.target);
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        move(1, current);
        break;
      case "ArrowUp":
        event.preventDefault();
        move(-1, current);
        break;
      case "Home":
        event.preventDefault();
        focusEntry(enabled[0]);
        break;
      case "End":
        event.preventDefault();
        focusEntry(enabled[enabled.length - 1]);
        break;
      case "Enter":
      case " ":
        // preventDefault: otherwise Chromium also clicks the button.
        event.preventDefault();
        if (current) activate(current);
        break;
      case "Escape":
        event.preventDefault();
        // Escape closes only the menu: `onMaximizedEscapeKeydown`
        // (keyboard.ts) skips an Escape whose default is prevented, and
        // stopping it here keeps it from the bubble-phase listeners on the
        // document as well.
        event.stopPropagation();
        close();
        break;
      case "Tab":
        // Swallowed, unlike in the sidebar's host menu: `onClose` puts the
        // focus into the terminal, and a Tab let through would move it
        // straight on from there.
        event.preventDefault();
        close();
        break;
    }
  }

  for (const entry of entries) entry.button.addEventListener("click", () => activate(entry));
  root.addEventListener("keydown", onKeyDown);
  root.addEventListener("focusout", (event) => {
    if (!contains(event.relatedTarget)) close();
  });
  // No browser menu on the menu itself.
  root.addEventListener("contextmenu", (event) => event.preventDefault());

  document.body.appendChild(root);
  const box = root.getBoundingClientRect();
  const placement = placeTerminalMenu(
    { x: opts.x, y: opts.y },
    { width: box.width, height: box.height },
    { width: window.innerWidth, height: window.innerHeight },
  );
  root.style.left = `${placement.left}px`;
  root.style.top = `${placement.top}px`;

  focusEntry(enabled[0]);

  document.addEventListener("mousedown", onPointerDown, true);
  document.addEventListener("wheel", onWheel, { capture: true, passive: true });
  window.addEventListener("resize", close);

  return { close };
}
