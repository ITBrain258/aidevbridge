// The terminal menu (UX spec §6.3): structure, keyboard, closing and
// position. Real DOM events under jsdom. jsdom has no layout (every box has
// size 0, see `menu-position.ts`), so the position is checked through the pure
// function and a stubbed measurement of the menu.

import { appCss as css } from "../test-support/app-css";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  openTerminalMenu,
  placeTerminalMenu,
  type TerminalMenuItem,
  type TerminalMenuOptions,
} from "./terminal-menu";

const ITEMS: TerminalMenuItem[] = [
  { id: "copy", label: "Copy", shortcut: "Ctrl+C" },
  { id: "paste", label: "Paste", shortcut: "Ctrl+V" },
  { id: "selectAll", label: "Select all" },
  { id: "find", label: "Find…", shortcut: "Ctrl+Shift+F" },
];

const openMenus: Array<{ close(): void }> = [];

function open(over: Partial<TerminalMenuOptions> = {}) {
  const onSelect = vi.fn<(id: TerminalMenuItem["id"]) => void>();
  const onClose = vi.fn<() => void>();
  const handle = openTerminalMenu({ x: 100, y: 80, items: ITEMS, onSelect, onClose, ...over });
  openMenus.push(handle);
  return { handle, onSelect, onClose };
}

function menu(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".terminal-menu");
}

function items(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
}

function itemByLabel(label: string): HTMLElement {
  const found = items().find((i) => i.querySelector(".terminal-menu-label")?.textContent === label);
  if (!found) throw new Error(`item "${label}" is missing`);
  return found;
}

function press(key: string, target: Element | null = document.activeElement): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  target?.dispatchEvent(event);
  return event;
}

function outsideInput(): HTMLInputElement {
  const input = document.createElement("input");
  document.body.appendChild(input);
  return input;
}

const realViewport = { width: window.innerWidth, height: window.innerHeight };

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true, writable: true });
}

/** jsdom measures every box as 0. Only the menu gets a size here. */
function stubMenuSize(width: number, height: number): void {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const isMenu = this.classList.contains("terminal-menu");
    return {
      x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0,
      width: isMenu ? width : 0,
      height: isMenu ? height : 0,
      toJSON: () => ({}),
    };
  });
}

beforeEach(() => {
  setViewport(realViewport.width, realViewport.height);
});

afterEach(() => {
  openMenus.splice(0).forEach((handle) => handle.close());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  setViewport(realViewport.width, realViewport.height);
});

describe("openTerminalMenu: structure", () => {
  it("builds the entries in the given order, with their labels", () => {
    open();

    expect(items().map((i) => i.querySelector(".terminal-menu-label")?.textContent)).toEqual([
      "Copy", "Paste", "Select all", "Find…",
    ]);
  });

  it("shows a shortcut only where one was given", () => {
    open();

    expect(items().map((i) => i.querySelector(".terminal-menu-shortcut")?.textContent ?? null)).toEqual([
      "Ctrl+C", "Ctrl+V", null, "Ctrl+Shift+F",
    ]);
  });

  it("hangs on body, is a menu and shares the host menu's classes", () => {
    open();

    expect(menu()?.parentElement).toBe(document.body);
    expect(menu()?.querySelectorAll('[role="menu"]')).toHaveLength(1);
    // The menu box and its entries share their classes with the sidebar's
    // host menu.
    expect(menu()?.classList.contains("sb-menu")).toBe(true);
    for (const entry of items()) expect(entry.classList.contains("sb-menu-item")).toBe(true);
  });

  it("shows the hint line under the entries and does not make it a menu item", () => {
    open({ hint: "Shift+drag selects text while a program uses the mouse" });

    const hint = menu()?.querySelector<HTMLElement>(".terminal-menu-hint");
    expect(hint?.textContent).toBe("Shift+drag selects text while a program uses the mouse");
    expect(items()).toHaveLength(4);
    expect(hint?.getAttribute("role")).toBeNull();
    // Under the entries, not among them: a hint is no child of role=menu.
    expect(menu()?.querySelector('[role="menu"]')?.contains(hint ?? null)).toBe(false);
    expect(hint?.previousElementSibling).toBe(menu()?.querySelector('[role="menu"]'));
  });

  it("builds no hint line without a hint", () => {
    open();

    expect(menu()?.querySelector(".terminal-menu-hint")).toBeNull();
  });

  // The confirmation before a link shows its full target above the entries.
  it("shows the heading above the entries, does not make it an entry and names the list with it", () => {
    open({ heading: "https://evil.example/login" });

    const heading = menu()?.querySelector<HTMLElement>(".terminal-menu-heading");
    const list = menu()?.querySelector('[role="menu"]');
    expect(heading?.textContent).toBe("https://evil.example/login");
    expect(heading?.nextElementSibling).toBe(list);
    expect(list?.contains(heading ?? null)).toBe(false);
    expect(list?.getAttribute("aria-label")).toBe("https://evil.example/login");
    expect(items()).toHaveLength(4);
  });

  it("builds no heading and no list name without a heading", () => {
    open();

    expect(menu()?.querySelector(".terminal-menu-heading")).toBeNull();
    expect(menu()?.querySelector('[role="menu"]')?.hasAttribute("aria-label")).toBe(false);
  });

  it("marks disabled entries with aria-disabled", () => {
    open({ items: ITEMS.map((i) => (i.id === "copy" ? { ...i, disabled: true } : i)) });

    expect(items().map((i) => i.getAttribute("aria-disabled"))).toEqual(["true", null, null, null]);
  });
});

describe("openTerminalMenu: focus and keyboard", () => {
  it("focuses the first entry; exactly one is reachable by Tab", () => {
    open();

    expect(document.activeElement).toBe(items()[0]);
    expect(items().filter((i) => i.tabIndex === 0)).toHaveLength(1);
  });

  it("focuses the first ENABLED entry when Copy is disabled", () => {
    open({ items: ITEMS.map((i) => (i.id === "copy" ? { ...i, disabled: true } : i)) });

    expect(document.activeElement).toBe(itemByLabel("Paste"));
  });

  it("moves through the entries with the arrow keys, wrapping around", () => {
    open();

    press("ArrowDown");
    expect(document.activeElement).toBe(itemByLabel("Paste"));
    press("ArrowDown");
    press("ArrowDown");
    expect(document.activeElement).toBe(itemByLabel("Find…"));
    press("ArrowDown");
    expect(document.activeElement).toBe(itemByLabel("Copy"));
    press("ArrowUp");
    expect(document.activeElement).toBe(itemByLabel("Find…"));
    expect(items().filter((i) => i.tabIndex === 0)).toEqual([itemByLabel("Find…")]);
  });

  it("skips disabled entries, also when wrapping", () => {
    open({ items: ITEMS.map((i) => (i.id === "copy" ? { ...i, disabled: true } : i)) });

    press("ArrowUp"); // back from Paste (the first enabled one): skip Copy
    expect(document.activeElement).toBe(itemByLabel("Find…"));
    press("ArrowDown"); // forward, wrapping: Paste again, not Copy
    expect(document.activeElement).toBe(itemByLabel("Paste"));
  });

  it("Home and End jump to the first and the last enabled entry", () => {
    open();

    press("End");
    expect(document.activeElement).toBe(itemByLabel("Find…"));
    press("Home");
    expect(document.activeElement).toBe(itemByLabel("Copy"));
  });

  it("finds its way back with the arrows after a click on the hint line", () => {
    open({ hint: "hint" });
    // A click on nothing focusable focuses the menu root (tabindex -1); so
    // the focus stays in the menu, and it does not close.
    menu()?.focus();
    expect(menu()).not.toBeNull();

    press("ArrowDown", menu());
    expect(document.activeElement).toBe(itemByLabel("Copy"));
    menu()?.focus();
    press("ArrowUp", menu());
    expect(document.activeElement).toBe(itemByLabel("Find…"));
  });

  it("Enter chooses the focused entry and prevents the default action", () => {
    const { onSelect } = open();
    press("ArrowDown");

    const event = press("Enter");

    expect(onSelect).toHaveBeenCalledExactlyOnceWith("paste");
    // Without preventDefault, Chromium would also click the button natively.
    expect(event.defaultPrevented).toBe(true);
    expect(menu()).toBeNull();
  });

  it("Space chooses as well", () => {
    const { onSelect } = open();
    press("End");

    press(" ");

    expect(onSelect).toHaveBeenCalledExactlyOnceWith("find");
  });

  it("Enter on a disabled entry does nothing and leaves the menu open", () => {
    const { onSelect, onClose } = open({
      items: ITEMS.map((i) => (i.id === "copy" ? { ...i, disabled: true } : i)),
    });
    // A mouse click can give a disabled entry the focus.
    itemByLabel("Copy").focus();

    press("Enter");

    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
  });

  it("Escape closes, prevents the default action and does not reach the document", () => {
    const { onClose } = open();
    const atDocument = vi.fn();
    document.addEventListener("keydown", atDocument);

    const event = press("Escape");
    document.removeEventListener("keydown", atDocument);

    expect(menu()).toBeNull();
    expect(onClose).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(true);
    // keyboard.ts restores a maximized tile on an Escape at the document; it
    // skips one whose default is prevented, and this one does not reach the
    // document at all.
    expect(atDocument).not.toHaveBeenCalled();
  });

  it("Tab closes and is swallowed", () => {
    const { onClose } = open();

    const event = press("Tab");

    expect(menu()).toBeNull();
    expect(onClose).toHaveBeenCalledOnce();
    // The caller puts the focus into the terminal in onClose; if the menu let
    // Tab through, the browser would move the focus straight on from there.
    expect(event.defaultPrevented).toBe(true);
  });
});

describe("openTerminalMenu: choosing", () => {
  it("a click closes first and acts afterwards", () => {
    const order: string[] = [];
    open({
      onClose: () => order.push("close"),
      onSelect: (id) => order.push(`select:${id}`),
    });

    itemByLabel("Select all").click();

    // Close first: onClose gives the focus to the terminal, and "Find…" then
    // moves it to its input field.
    expect(order).toEqual(["close", "select:selectAll"]);
    expect(menu()).toBeNull();
  });

  it("a click on a disabled entry does nothing and leaves the menu open", () => {
    const { onSelect, onClose } = open({
      items: ITEMS.map((i) => (i.id === "copy" ? { ...i, disabled: true } : i)),
    });

    itemByLabel("Copy").click();

    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
  });

  it("chooses at most once, even when a click arrives after Enter", () => {
    const { onSelect } = open();
    const paste = itemByLabel("Paste");
    press("ArrowDown");

    press("Enter");
    paste.click();

    expect(onSelect).toHaveBeenCalledExactlyOnceWith("paste");
  });

  // A confirmation can lie under the pointer (see the tall case of
  // `placeTerminalMenu` below): with `armDelayMs`, a click, Enter and Space
  // shortly after opening still belong to the gesture that opened it.
  it("with armDelayMs chooses only after that time: click, Enter and Space before it do nothing, and the menu stays open", () => {
    vi.useFakeTimers();
    try {
      const { onSelect, onClose } = open({ armDelayMs: 500 });

      itemByLabel("Copy").click();
      press("Enter");
      press(" ");
      vi.advanceTimersByTime(499);
      itemByLabel("Copy").click();

      expect(onSelect).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(menu()).not.toBeNull();

      vi.advanceTimersByTime(1);
      itemByLabel("Copy").click();

      expect(onSelect).toHaveBeenCalledExactlyOnceWith("copy");
      expect(menu()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("openTerminalMenu: closing", () => {
  function mouseDown(target: Element): void {
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  }

  it("closes on a mouse press outside", () => {
    const { onClose } = open();

    mouseDown(outsideInput());

    expect(menu()).toBeNull();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("closes on a right click outside too, before a new menu opens", () => {
    open();

    outsideInput().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));

    expect(menu()).toBeNull();
  });

  it("does NOT close on a mouse press in the menu, not even on the hint line", () => {
    open({ hint: "hint" });

    mouseDown(itemByLabel("Paste"));
    mouseDown(menu()!.querySelector(".terminal-menu-hint")!);
    mouseDown(menu()!);

    expect(menu()).not.toBeNull();
  });

  it("sees the mouse press even when an ancestor stops its propagation", () => {
    // `terminal.ts` does this for the right button at the terminal container.
    open();
    const container = document.createElement("div");
    container.addEventListener("mousedown", (e) => e.stopPropagation());
    const inner = document.createElement("div");
    container.appendChild(inner);
    document.body.appendChild(container);

    mouseDown(inner);

    expect(menu()).toBeNull();
  });

  it("closes when the focus moves to an element outside", () => {
    const { onClose } = open();

    outsideInput().focus();

    expect(menu()).toBeNull();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("does NOT close when the focus only moves between the entries", () => {
    open();

    press("ArrowDown");
    press("ArrowDown");
    menu()?.focus();

    expect(menu()).not.toBeNull();
  });

  it("closes on the mouse wheel outside, not in the menu", () => {
    open();
    const wheel = (target: Element) =>
      target.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 100 }));

    wheel(itemByLabel("Copy"));
    expect(menu()).not.toBeNull();
    wheel(document.body);
    expect(menu()).toBeNull();
  });

  it("closes when the window is resized", () => {
    open();

    window.dispatchEvent(new Event("resize"));

    expect(menu()).toBeNull();
  });

  it("close() from outside calls onClose exactly once and is harmless afterwards", () => {
    const { handle, onClose } = open();

    handle.close();
    handle.close();
    window.dispatchEvent(new Event("resize"));

    expect(menu()).toBeNull();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("removes its listeners on document and window when it closes", () => {
    // Under vitest, `window` is `globalThis` and carries `addEventListener` as
    // an OWN property (see sidebar.test.ts) -- so each target on its own.
    type Call = [type: string, listener: unknown, capture: boolean];
    const capture = (options: unknown): boolean =>
      typeof options === "boolean" ? options : Boolean((options as { capture?: boolean } | undefined)?.capture);
    const record = (target: EventTarget) => {
      const added: Call[] = [];
      const removed: Call[] = [];
      const add = target.addEventListener.bind(target);
      const remove = target.removeEventListener.bind(target);
      vi.spyOn(target, "addEventListener").mockImplementation((type, listener, options) => {
        added.push([type, listener, capture(options)]);
        add(type, listener, options);
      });
      vi.spyOn(target, "removeEventListener").mockImplementation((type, listener, options) => {
        removed.push([type, listener, capture(options)]);
        remove(type, listener, options);
      });
      return { added, removed };
    };
    const atDocument = record(document);
    const atWindow = record(window);

    const { handle } = open();
    handle.close();

    expect(atDocument.added.length).toBeGreaterThan(0);
    expect(atWindow.added.length).toBeGreaterThan(0);
    for (const { added, removed } of [atDocument, atWindow]) {
      for (const call of added) expect(removed).toContainEqual(call);
    }
  });

  it("opens no browser menu on the menu itself", () => {
    open();
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });

    menu()?.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
  });
});

describe("openTerminalMenu: position", () => {
  it("sets the position from the measurement: pushed left at the right edge", () => {
    setViewport(500, 400);
    stubMenuSize(200, 100);

    open({ x: 450, y: 60 });

    expect(menu()?.style.left).toBe("300px");
    expect(menu()?.style.top).toBe("60px");
  });

  it("opens upwards when there is no room below the pointer", () => {
    setViewport(500, 400);
    stubMenuSize(200, 100);

    open({ x: 50, y: 350 });

    expect(menu()?.style.left).toBe("50px");
    expect(menu()?.style.top).toBe("250px");
  });

  // The shipped rule is why `left`/`top` work: without `position: fixed`
  // (from `.sb-menu`) the menu would sit in the flow at the end of body and
  // shift the layout instead of floating at the pointer.
  it("lies outside the flow by the shipped CSS, above the sticky host row and below the dialog", () => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.appendChild(style);
    try {
      open();

      const computed = getComputedStyle(menu()!);
      expect(computed.position).toBe("fixed");
      expect(Number(computed.zIndex)).toBeGreaterThan(1); // sticky host row
      expect(Number(computed.zIndex)).toBeLessThan(100); // dialog overlay
    } finally {
      style.remove();
    }
  });
});

describe("placeTerminalMenu", () => {
  const size = { width: 200, height: 100 };

  it.each([
    ["fits below the pointer: there", { x: 50, y: 60 }, { width: 500, height: 400 }, { left: 50, top: 60 }],
    ["too little room on the right: moved left until its right edge is at the border", { x: 450, y: 60 }, { width: 500, height: 400 }, { left: 300, top: 60 }],
    ["too little room below: flipped up, its bottom edge at the pointer", { x: 50, y: 350 }, { width: 500, height: 400 }, { left: 50, top: 250 }],
    ["too little room on the right AND below", { x: 480, y: 390 }, { width: 500, height: 400 }, { left: 300, top: 290 }],
    ["flipped up, but beyond the top of the window: top at 0", { x: 50, y: 60 }, { width: 500, height: 100 }, { left: 50, top: 0 }],
    ["wider than the window: left at 0", { x: 50, y: 60 }, { width: 150, height: 400 }, { left: 0, top: 60 }],
  ])("%s", (_name, pointer, viewport, expected) => {
    expect(placeTerminalMenu(pointer, size, viewport)).toEqual(expected);
  });

  // The confirmation before a link with a long target gets this tall: it fits
  // neither below nor above the pointer, stays at top 0 and then lies under
  // it. That is why it chooses only after `armDelayMs`.
  it("keeps a menu that fits neither below nor above the pointer at top 0, even where it covers the pointer", () => {
    expect(placeTerminalMenu({ x: 200, y: 300 }, { width: 480, height: 352 }, { width: 1100, height: 568 })).toEqual({
      left: 200,
      top: 0,
    });
  });
});
