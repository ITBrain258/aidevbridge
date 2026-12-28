import { computeMenuPosition } from "./menu-position";

interface MenuTarget {
  hostId: string;
  anchor: string;
  sessionKey?: string;
  isCurrent(): boolean;
}

interface MenuOptions {
  root: HTMLElement;
  list: HTMLElement;
  isDisposed(): boolean;
  focusKey(scope: string, id: string, part: string): string;
  findByKey(key: string): HTMLElement | null;
}

// Polling replaces the list. The one menu shared by hosts and sessions
// lives outside it and resolves its anchor again after every render.
export function createSidebarMenu({ root, list, isDisposed, focusKey, findByKey }: MenuOptions) {
  let menuTarget: MenuTarget | null = null;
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
      case "ArrowLeft":
        if (menuTarget?.sessionKey) {
          event.preventDefault();
          const key = menuTarget.sessionKey;
          closeMenu(false);
          findByKey(focusKey("session", key, "row"))?.focus();
        }
        break;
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
    if (target.closest('[role="menu"]') || target.closest(".host-menu-btn, .session-menu-btn")) return;
    // The outside click may already have focused a terminal or a dialog.
    closeMenu(menuEl.contains(document.activeElement));
  }

  // A right or middle click produces no `click`, so the listener on `click`
  // never sees it. A right click into the terminal would otherwise leave this
  // menu open next to the terminal's menu (`terminal.ts` keeps the right
  // button away from `auxclick` too). A listener of its own in the CAPTURE
  // phase, because the terminal stops the right button at its element. The
  // left button stays with `click` so its target can take focus first.
  function onDocumentAuxPointerDown(event: MouseEvent): void {
    if (event.button !== 0) onDocumentPointerDown(event);
  }

  function onWindowResize(): void {
    if (!isDisposed()) closeMenu();
  }

  function onListScroll(): void {
    if (!isDisposed()) closeMenu();
  }

  function positionMenu(): void {
    if (!menuEl || !menuTarget) return;
    const anchor = findByKey(menuTarget.anchor);
    if (!anchor || !menuTarget.isCurrent()) {
      const fallback = !anchor && menuEl.contains(document.activeElement)
        ? findByKey(focusKey("host", menuTarget.hostId, "row"))
        : null;
      closeMenu(menuEl.contains(document.activeElement));
      fallback?.focus();
      return;
    }
    const rect = anchor.getBoundingClientRect();
    const menuRect = menuEl.getBoundingClientRect();
    const placement = computeMenuPosition(
      { left: rect.left, top: rect.top, bottom: rect.bottom },
      menuRect.height,
      window.innerHeight,
    );
    // A compact drawer can extend to the right edge of the viewport.
    const left = Math.min(placement.left, window.innerWidth - menuRect.width);
    menuEl.style.left = `${Math.max(0, left)}px`;
    menuEl.style.top = `${Math.max(0, placement.top)}px`;
  }

  function buildMenuItem(label: string, onActivate: () => void, extraClass?: string): HTMLElement {
    // WITHOUT `data-focus-key` on purpose: the focus restore in `render()`
    // searches ALL `[data-focus-key]` under `el` and takes the first match, so
    // a menu item with a key could take over a restore meant for a row.
    const item = document.createElement("button");
    item.type = "button";
    item.className = extraClass ? `sb-menu-item ${extraClass}` : "sb-menu-item";
    item.setAttribute("role", "menuitem");
    item.tabIndex = -1;
    item.textContent = label;
    item.addEventListener("click", () => {
      if (isDisposed() || !menuEl?.contains(item) || item.getAttribute("aria-disabled") === "true") return;
      if (!menuTarget?.isCurrent()) {
        closeMenu();
        return;
      }
      // FIRST close and give the focus back, THEN act. `openDialog` keeps
      // `document.activeElement` as the place to return to; the other way
      // round it would keep a menu item that is gone by the time the dialog
      // closes.
      closeMenu();
      onActivate();
    });
    return item;
  }

  function open(target: MenuTarget, populate: (menu: HTMLElement) => void, focusWhich: "first" | "last"): void {
    if (isDisposed()) return;
    closeMenu(false);
    if (!target.isCurrent()) return;
    menuTarget = target;
    menuEl = document.createElement("div");
    menuEl.className = "sb-menu";
    menuEl.setAttribute("role", "menu");
    populate(menuEl);
    menuEl.addEventListener("keydown", onMenuKeyDown);
    root.appendChild(menuEl);

    findByKey(target.anchor)?.setAttribute("aria-expanded", "true");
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
    const button = menuTarget && findByKey(menuTarget.anchor);
    menuTarget = null;
    if (!menuEl) return;
    menuEl.removeEventListener("keydown", onMenuKeyDown);
    menuEl.remove();
    menuEl = null;
    if (restoreFocus) button?.focus();
    button?.setAttribute("aria-expanded", "false");
  }

  return {
    open, closeMenu, buildMenuItem,
    syncAnchor: positionMenu,
    isOpen: (anchor: string) => menuTarget?.anchor === anchor,
    belongsTo: (hostId: string) => menuTarget?.hostId === hostId,
    focusedHost: (active: Element | null) => active && menuEl?.contains(active) ? menuTarget?.hostId ?? null : null,
  };
}
