import { t } from "../i18n/t";
import { computeMenuPosition } from "./menu-position";

interface HostMenuOptions {
  root: HTMLElement;
  list: HTMLElement;
  isDisposed(): boolean;
  hasHost(id: string): boolean;
  buttonKey(id: string): string;
  onEdit(id: string): void;
  onRequestRemoval(id: string): void;
}

export function createHostMenu({ root, list, isDisposed, hasHost, buttonKey, onEdit, onRequestRemoval }: HostMenuOptions) {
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
    if (isDisposed() || !menuEl) return;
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
    if (isDisposed() || !menuEl) return;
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
    if (!isDisposed()) closeMenu();
  }

  function onListScroll(): void {
    if (!isDisposed()) closeMenu();
  }

  function moreButtonFor(hostId: string): HTMLButtonElement | null {
    const wanted = buttonKey(hostId);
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
      if (isDisposed()) return;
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
    if (isDisposed()) return;
    closeMenu(false);
    if (!hasHost(hostId)) return;

    openMenuHostId = hostId;
    menuEl = document.createElement("div");
    menuEl.className = "sb-menu";
    menuEl.setAttribute("role", "menu");
    // "Reload sessions" is an icon button in the toolbar (`buildReloadButton`,
    // UX spec §7.8), not an item here.
    menuEl.appendChild(
      buildMenuItem(t("sidebar.action.editEllipsis"), () => onEdit(hostId)),
    );
    const separator = document.createElement("div");
    separator.className = "sb-menu-separator";
    separator.setAttribute("role", "separator");
    menuEl.appendChild(separator);
    menuEl.appendChild(
      buildMenuItem(t("sidebar.action.removeEllipsis"), () => onRequestRemoval(hostId), "sb-menu-item-danger"),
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

  function syncAnchor(): void {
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
  }

  return {
    openMenu, closeMenu, moreButtonFor, syncAnchor,
    isOpen: (hostId: string) => openMenuHostId === hostId,
    focusedHost: (active: Element | null) => active && menuEl?.contains(active) ? openMenuHostId : null,
  };
}
