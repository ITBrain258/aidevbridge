// The search bar in the terminal (UX spec §6.6): structure, search while
// typing (150 ms debounce, with `decorations`), counter, keys and closing.
// Real DOM events under jsdom; the SearchAddon is replaced by a fake. The
// tests check WHAT the bar tells the addon and what it shows from the addon's
// `onDidChangeResults`, not the search itself.

import { appCss as css } from "../test-support/app-css";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ISearchOptions, ISearchResultChangeEvent } from "@xterm/addon-search";
import {
  EMPTY_SEARCH_TEXTS,
  SEARCH_DEBOUNCE_MS,
  createTerminalSearch,
  type SearchDecorations,
  type TerminalSearchEngine,
  type TerminalSearchHandle,
  type TerminalSearchTexts,
} from "./terminal-search";

const TEXTS: TerminalSearchTexts = {
  placeholder: "Find",
  count: (current, total) => `${current}/${total}`,
  atLimit: (limit) => `${limit}+`,
  none: "No results",
  prev: "Previous match",
  next: "Next match",
  matchCase: "Match case",
  close: "Close",
};

const DECORATIONS: SearchDecorations = {
  matchBackground: "#2A323D",
  matchOverviewRuler: "#2DD4BF",
  activeMatchBackground: "#2B4A52",
  activeMatchBorder: "#2DD4BF",
  activeMatchColorOverviewRuler: "#2DD4BF",
};

/** The addon as far as the bar needs it. `fire` raises `onDidChangeResults`
 * like the real addon after a search with `decorations`. */
function fakeSearch() {
  const listeners = new Set<(event: ISearchResultChangeEvent) => void>();
  const onDidChangeResults: TerminalSearchEngine["onDidChangeResults"] = (listener) => {
    listeners.add(listener);
    return { dispose: () => void listeners.delete(listener) };
  };
  return {
    findNext: vi.fn<(term: string, options?: ISearchOptions) => boolean>(() => true),
    findPrevious: vi.fn<(term: string, options?: ISearchOptions) => boolean>(() => true),
    clearDecorations: vi.fn<() => void>(),
    onDidChangeResults,
    fire(event: ISearchResultChangeEvent): void {
      for (const listener of [...listeners]) listener(event);
    },
    listenerCount: () => listeners.size,
  };
}

const handles: TerminalSearchHandle[] = [];

function setup(over: { texts?: TerminalSearchTexts } = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const search = fakeSearch();
  const onClose = vi.fn<() => void>();
  const decorations = vi.fn<() => SearchDecorations>(() => DECORATIONS);
  const handle = createTerminalSearch({
    host,
    search,
    texts: over.texts ?? TEXTS,
    decorations,
    onClose,
  });
  handles.push(handle);
  return { host, search, onClose, decorations, handle };
}

function overlay(host: HTMLElement): HTMLElement | null {
  return host.querySelector<HTMLElement>(".terminal-search-overlay");
}

function control<T extends HTMLElement>(host: HTMLElement, selector: string): T {
  const found = host.querySelector<T>(selector);
  if (!found) throw new Error(`${selector} is missing`);
  return found;
}

const field = (host: HTMLElement) => control<HTMLInputElement>(host, ".terminal-search-input");
const counter = (host: HTMLElement) => control<HTMLElement>(host, ".terminal-search-count");
const button = (host: HTMLElement, action: "prev" | "next" | "matchCase" | "close") =>
  control<HTMLButtonElement>(host, `button[data-action="${action}"]`);

/** Types into the field: sets the value and fires `input`, like the browser. */
function type(host: HTMLElement, text: string): void {
  const input = field(host);
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function press(target: Element, init: KeyboardEventInit & { key: string }): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  handles.splice(0).forEach((handle) => handle.dispose());
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("createTerminalSearch: structure", () => {
  it("adds nothing while the bar is not open", () => {
    const { host, handle } = setup();

    expect(overlay(host)).toBeNull();
    expect(handle.isOpen()).toBe(false);
  });

  it("builds the overlay with field, counter and four buttons in this order", () => {
    const { host, handle } = setup();

    handle.openOrFocus();

    const root = overlay(host);
    expect(root?.tagName).toBe("DIV");
    expect(root?.parentElement).toBe(host);
    expect(handle.isOpen()).toBe(true);
    expect(
      Array.from(root?.children ?? []).map((child) =>
        child instanceof HTMLButtonElement ? child.dataset.action : child.className,
      ),
    ).toEqual(["terminal-search-input", "terminal-search-count", "prev", "next", "matchCase", "close"]);
  });

  it("gives the field the placeholder and its own name, without browser helpers", () => {
    const { host, handle } = setup();

    handle.openOrFocus();

    const input = field(host);
    expect(input.type).toBe("text");
    expect(input.placeholder).toBe("Find");
    // A placeholder alone is no reliable name.
    expect(input.getAttribute("aria-label")).toBe("Find");
    expect(input.getAttribute("autocomplete")).toBe("off");
    expect(input.spellcheck).toBe(false);
  });

  it("makes the counter a live region and leaves it empty until there is something to say", () => {
    const { host, handle } = setup();

    handle.openOrFocus();

    expect(counter(host).getAttribute("aria-live")).toBe("polite");
    expect(counter(host).textContent).toBe("");
  });

  it("labels each button with name and tooltip from the texts and gives it its icon", () => {
    const { host, handle } = setup();

    handle.openOrFocus();

    const expected = {
      prev: ["Previous match", "chevron-up"],
      next: ["Next match", "chevron-down"],
      matchCase: ["Match case", "case-sensitive"],
      close: ["Close", "x"],
    } as const;
    for (const [action, [label, iconName]] of Object.entries(expected)) {
      const btn = button(host, action as keyof typeof expected);
      expect(btn.type, action).toBe("button");
      expect(btn.getAttribute("aria-label"), action).toBe(label);
      expect(btn.title, action).toBe(label);
      expect(btn.querySelector(`[data-icon="${iconName}"]`), action).not.toBeNull();
      expect(btn.querySelector("svg"), action).not.toBeNull();
    }
  });

  it("shows \"Aa\" as a toggle that is not pressed at first", () => {
    const { host, handle } = setup();

    handle.openOrFocus();

    expect(button(host, "matchCase").getAttribute("aria-pressed")).toBe("false");
    for (const action of ["prev", "next", "close"] as const) {
      expect(button(host, action).hasAttribute("aria-pressed"), action).toBe(false);
    }
  });

  it("puts the focus into the field", () => {
    const { host, handle } = setup();

    handle.openOrFocus();

    expect(document.activeElement).toBe(field(host));
  });

  it("opens without texts with empty labels instead of failing", () => {
    const { host, handle } = setup({ texts: EMPTY_SEARCH_TEXTS });

    handle.openOrFocus();

    expect(field(host).placeholder).toBe("");
    expect(button(host, "close").title).toBe("");
  });
});

describe("createTerminalSearch: opening, toggling, disposing", () => {
  it("openOrFocus() on an open bar only brings the focus back; it does not close", () => {
    const { host, handle, onClose } = setup();
    handle.openOrFocus();
    const elsewhere = document.createElement("input");
    document.body.appendChild(elsewhere);
    elsewhere.focus();

    handle.openOrFocus();

    expect(host.querySelectorAll(".terminal-search-overlay")).toHaveLength(1);
    expect(document.activeElement).toBe(field(host));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("toggle() opens a closed bar and closes an open one", () => {
    const { host, handle, onClose } = setup();

    handle.toggle();
    expect(overlay(host)).not.toBeNull();

    handle.toggle();
    expect(overlay(host)).toBeNull();
    expect(handle.isOpen()).toBe(false);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("opens fresh after closing: empty field, \"Aa\" off, empty counter", () => {
    const { host, handle, search } = setup();
    handle.openOrFocus();
    type(host, "abc");
    button(host, "matchCase").click();
    search.fire({ resultIndex: 0, resultCount: 3 });
    handle.close();

    handle.openOrFocus();

    expect(field(host).value).toBe("");
    expect(button(host, "matchCase").getAttribute("aria-pressed")).toBe("false");
    expect(counter(host).textContent).toBe("");
  });

  it("close() on a closed bar does nothing", () => {
    const { handle, search, onClose } = setup();

    handle.close();

    expect(search.clearDecorations).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("dispose() cleans up without a callback and without touching the addon", () => {
    const { host, handle, search, onClose } = setup();
    handle.openOrFocus();
    type(host, "abc");

    handle.dispose();

    expect(overlay(host)).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(search.clearDecorations).not.toHaveBeenCalled();
    expect(search.listenerCount()).toBe(0);
    // The pending search does not run.
    vi.advanceTimersByTime(1000);
    expect(search.findNext).not.toHaveBeenCalled();
  });

  it("no longer opens after dispose()", () => {
    const { host, handle } = setup();
    handle.dispose();

    handle.openOrFocus();
    handle.toggle();

    expect(overlay(host)).toBeNull();
    expect(handle.isOpen()).toBe(false);
  });
});

describe("createTerminalSearch: search while typing", () => {
  it("searches only 150 ms after the last input, with decorations and ignoring case", () => {
    const { host, handle, search } = setup();
    handle.openOrFocus();

    type(host, "abc");
    vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS - 1);
    expect(search.findNext).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(SEARCH_DEBOUNCE_MS).toBe(150);
    expect(search.findNext).toHaveBeenCalledExactlyOnceWith("abc", {
      caseSensitive: false,
      decorations: DECORATIONS,
    });
    expect(search.findPrevious).not.toHaveBeenCalled();
  });

  it("restarts the delay on every further input and searches only once, with the last value", () => {
    const { host, handle, search } = setup();
    handle.openOrFocus();

    type(host, "a");
    vi.advanceTimersByTime(100);
    type(host, "ab");
    vi.advanceTimersByTime(100);
    expect(search.findNext).not.toHaveBeenCalled();
    vi.advanceTimersByTime(50);

    expect(search.findNext).toHaveBeenCalledExactlyOnceWith("ab", expect.anything());
  });

  it("reads the colours anew for each search (a theme change at runtime applies from the next search)", () => {
    const { host, handle, search, decorations } = setup();
    const other: SearchDecorations = { ...DECORATIONS, activeMatchBorder: "#FA9947" };
    decorations.mockReturnValueOnce(DECORATIONS).mockReturnValueOnce(other);
    handle.openOrFocus();

    type(host, "abc");
    vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS);
    type(host, "abcd");
    vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS);

    expect(search.findNext.mock.calls.map(([, options]) => options?.decorations)).toEqual([DECORATIONS, other]);
  });

  it("clears at once when the field becomes empty, without searching and without \"No results\"", () => {
    const { host, handle, search } = setup();
    handle.openOrFocus();
    type(host, "abc");
    vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS);
    search.fire({ resultIndex: 0, resultCount: 3 });
    search.findNext.mockClear();

    type(host, "");

    // At once, not after the delay: there is nothing left to find.
    expect(search.clearDecorations).toHaveBeenCalledOnce();
    expect(counter(host).textContent).toBe("");
    vi.advanceTimersByTime(1000);
    expect(search.findNext).not.toHaveBeenCalled();
  });

  it("drops a pending search when the field becomes empty before the delay ends", () => {
    const { host, handle, search } = setup();
    handle.openOrFocus();

    type(host, "abc");
    vi.advanceTimersByTime(50);
    type(host, "");
    vi.advanceTimersByTime(1000);

    expect(search.findNext).not.toHaveBeenCalled();
  });
});

describe("createTerminalSearch: counter", () => {
  function opened() {
    const ctx = setup();
    ctx.handle.openOrFocus();
    type(ctx.host, "abc");
    vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS);
    return ctx;
  }

  it("shows the match counted from 1: resultIndex 2 of 17 is \"3/17\"", () => {
    const { host, search } = opened();

    search.fire({ resultIndex: 2, resultCount: 17 });

    expect(counter(host).textContent).toBe("3/17");
  });

  it("shows \"No results\" without a match", () => {
    const { host, search } = opened();

    search.fire({ resultIndex: -1, resultCount: 0 });

    expect(counter(host).textContent).toBe("No results");
  });

  // The addon counts at most its highlight limit (1000) and stops there, so a
  // count of 1000 means "1000 or more".
  it("shows the total as \"1000+\" once the addon reaches its limit: resultIndex 2 is \"3/1000+\"", () => {
    const { host, search } = opened();

    search.fire({ resultIndex: 2, resultCount: 1000 });

    expect(counter(host).textContent).toBe("3/1000+");
  });

  it("shows only \"1000+\" when the active match lies beyond the limit (no index)", () => {
    const { host, search } = opened();

    search.fire({ resultIndex: -1, resultCount: 1000 });

    expect(counter(host).textContent).toBe("1000+");
  });

  it("below the limit, a report without an index shows the plain count", () => {
    const { host, search } = opened();

    search.fire({ resultIndex: -1, resultCount: 17 });

    expect(counter(host).textContent).toBe("17");
  });

  it("follows every further report of the addon", () => {
    const { host, search } = opened();

    search.fire({ resultIndex: 0, resultCount: 17 });
    search.fire({ resultIndex: 1, resultCount: 17 });
    expect(counter(host).textContent).toBe("2/17");
    search.fire({ resultIndex: -1, resultCount: 0 });
    expect(counter(host).textContent).toBe("No results");
  });

  it("shows nothing with an empty field, even when the addon sends a report", () => {
    const { host, handle, search } = setup();
    handle.openOrFocus();

    search.fire({ resultIndex: -1, resultCount: 0 });

    expect(counter(host).textContent).toBe("");
  });

  it("stops listening after closing", () => {
    const { handle, search } = opened();
    expect(search.listenerCount()).toBe(1);

    handle.close();

    expect(search.listenerCount()).toBe(0);
    expect(() => search.fire({ resultIndex: 0, resultCount: 1 })).not.toThrow();
  });
});

describe("createTerminalSearch: Enter, Shift+Enter and the arrow buttons", () => {
  function opened() {
    const ctx = setup();
    ctx.handle.openOrFocus();
    type(ctx.host, "abc");
    vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS);
    ctx.search.findNext.mockClear();
    return ctx;
  }

  const OPTIONS = { caseSensitive: false, decorations: DECORATIONS };

  it("Enter jumps to the next match at once, without letting the browser react", () => {
    const { host, search } = opened();

    const event = press(field(host), { key: "Enter" });

    expect(event.defaultPrevented).toBe(true);
    expect(search.findNext).toHaveBeenCalledExactlyOnceWith("abc", OPTIONS);
    expect(search.findPrevious).not.toHaveBeenCalled();
  });

  it("Shift+Enter jumps to the previous match", () => {
    const { host, search } = opened();

    press(field(host), { key: "Enter", shiftKey: true });

    expect(search.findPrevious).toHaveBeenCalledExactlyOnceWith("abc", OPTIONS);
    expect(search.findNext).not.toHaveBeenCalled();
  });

  it("the down button searches forwards, the up button backwards", () => {
    const { host, search } = opened();

    button(host, "next").click();
    expect(search.findNext).toHaveBeenCalledExactlyOnceWith("abc", OPTIONS);

    button(host, "prev").click();
    expect(search.findPrevious).toHaveBeenCalledExactlyOnceWith("abc", OPTIONS);
  });

  it("does nothing with an empty field: neither Enter nor the buttons search", () => {
    const { host, handle, search } = setup();
    handle.openOrFocus();

    press(field(host), { key: "Enter" });
    press(field(host), { key: "Enter", shiftKey: true });
    button(host, "next").click();
    button(host, "prev").click();

    expect(search.findNext).not.toHaveBeenCalled();
    expect(search.findPrevious).not.toHaveBeenCalled();
  });

  it("Enter before the delay ends searches at once and exactly once (the delay is dropped)", () => {
    const { host, handle, search } = setup();
    handle.openOrFocus();

    type(host, "abc");
    vi.advanceTimersByTime(50);
    press(field(host), { key: "Enter" });
    vi.advanceTimersByTime(1000);

    expect(search.findNext).toHaveBeenCalledExactlyOnceWith("abc", expect.anything());
  });

  it("Enter during IME composition only confirms the composition", () => {
    const { host, search } = opened();

    const event = press(field(host), { key: "Enter", isComposing: true });

    expect(event.defaultPrevented).toBe(false);
    expect(search.findNext).not.toHaveBeenCalled();
  });

  it("Enter on a focused button stays with the button: the bar does not intercept it", () => {
    const { host, search } = opened();

    const event = press(button(host, "prev"), { key: "Enter" });

    expect(event.defaultPrevented).toBe(false);
    expect(search.findNext).not.toHaveBeenCalled();
    expect(search.findPrevious).not.toHaveBeenCalled();
  });

});

describe("createTerminalSearch: the focus stays in the field", () => {
  /** A mouse press plus what the browser does next if nobody stops it: the
   * focus moves to the target or its nearest focusable ancestor, otherwise
   * away from the field to <body>. jsdom does not do that by itself -- without
   * this imitation none of the assertions below could fail. */
  function mouseDown(target: Element, init: MouseEventInit = {}): MouseEvent {
    const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ...init });
    target.dispatchEvent(event);
    if (!event.defaultPrevented) {
      const focusable = target.closest<HTMLElement>("button, input, [tabindex]");
      if (focusable) focusable.focus();
      else (document.activeElement as HTMLElement | null)?.blur();
    }
    return event;
  }

  function opened() {
    const ctx = setup();
    ctx.handle.openOrFocus();
    return ctx;
  }

  const TARGETS: Array<[string, (host: HTMLElement) => Element]> = [
    ["the counter", counter],
    ["the border of the bar", (host) => overlay(host)!],
    ["the up button", (host) => button(host, "prev")],
    ["the down button", (host) => button(host, "next")],
    ["\"Aa\"", (host) => button(host, "matchCase")],
    ["the ✕ button", (host) => button(host, "close")],
  ];

  it.each(TARGETS)("a press on %s keeps the focus in the field", (_name, targetOf) => {
    const { host } = opened();
    expect(document.activeElement).toBe(field(host));

    const event = mouseDown(targetOf(host));

    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(field(host));
  });

  it("in the field itself a press stays what it is: set the caret and select", () => {
    const { host } = opened();

    const event = mouseDown(field(host));

    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(field(host));
  });

  it("the middle and right buttons stay with the browser (native edit menu)", () => {
    const { host } = opened();

    for (const button of [1, 2]) {
      const event = mouseDown(counter(host), { button });
      expect(event.defaultPrevented, `button ${button}`).toBe(false);
    }
  });

  // The harm at stake: with the focus on <body> after the press, Escape would
  // bypass the bar, reach the document and restore a maximized tile there
  // while the bar stays open.
  it("Esc after a press on the counter closes the bar instead of reaching the document", () => {
    const { host, onClose } = opened();
    const atDocument = vi.fn();
    document.addEventListener("keydown", atDocument);
    try {
      mouseDown(counter(host));

      press(document.activeElement ?? document.body, { key: "Escape" });

      expect(overlay(host)).toBeNull();
      expect(onClose).toHaveBeenCalledOnce();
      expect(atDocument).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", atDocument);
    }
  });
});

describe("createTerminalSearch: \"Aa\"", () => {
  it("toggles aria-pressed and searches again at once, with caseSensitive", () => {
    const { host, handle, search } = setup();
    handle.openOrFocus();
    type(host, "abc");
    vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS);
    search.findNext.mockClear();
    search.clearDecorations.mockClear();

    button(host, "matchCase").click();

    expect(button(host, "matchCase").getAttribute("aria-pressed")).toBe("true");
    expect(search.findNext).toHaveBeenCalledExactlyOnceWith("abc", {
      caseSensitive: true,
      decorations: DECORATIONS,
    });

    search.findNext.mockClear();
    button(host, "matchCase").click();

    expect(button(host, "matchCase").getAttribute("aria-pressed")).toBe("false");
    expect(search.findNext).toHaveBeenCalledExactlyOnceWith("abc", {
      caseSensitive: false,
      decorations: DECORATIONS,
    });
  });

  // As long as the addon remembers the term, it treats the same input with
  // other options as "go on to the next". Whoever toggles the option wants to
  // stay on the current match.
  it("forgets the remembered term before searching again, so the match stays", () => {
    const { host, handle, search } = setup();
    handle.openOrFocus();
    type(host, "abc");
    vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS);
    const order: string[] = [];
    search.clearDecorations.mockImplementation(() => void order.push("clear"));
    search.findNext.mockImplementation(() => {
      order.push("find");
      return true;
    });

    button(host, "matchCase").click();

    expect(order).toEqual(["clear", "find"]);
  });

  it("with an empty field only toggles and does not search", () => {
    const { host, handle, search } = setup();
    handle.openOrFocus();

    button(host, "matchCase").click();

    expect(button(host, "matchCase").getAttribute("aria-pressed")).toBe("true");
    expect(search.findNext).not.toHaveBeenCalled();
  });

  it("also applies to the next inputs, Enter and the arrow buttons", () => {
    const { host, handle, search } = setup();
    handle.openOrFocus();
    button(host, "matchCase").click();

    type(host, "abc");
    vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS);
    press(field(host), { key: "Enter", shiftKey: true });
    button(host, "next").click();

    expect(search.findNext.mock.calls.map(([, options]) => options?.caseSensitive)).toEqual([true, true]);
    expect(search.findPrevious.mock.calls.map(([, options]) => options?.caseSensitive)).toEqual([true]);
  });

  it("drops a pending search: toggling within the delay searches exactly once", () => {
    const { host, handle, search } = setup();
    handle.openOrFocus();

    type(host, "abc");
    vi.advanceTimersByTime(50);
    button(host, "matchCase").click();
    vi.advanceTimersByTime(1000);

    expect(search.findNext).toHaveBeenCalledExactlyOnceWith("abc", expect.objectContaining({ caseSensitive: true }));
  });
});

describe("createTerminalSearch: closing", () => {
  function opened() {
    const ctx = setup();
    ctx.handle.openOrFocus();
    return ctx;
  }

  it("the ✕ button closes, clears the highlighting and reports it", () => {
    const { host, handle, search, onClose } = opened();

    button(host, "close").click();

    expect(overlay(host)).toBeNull();
    expect(handle.isOpen()).toBe(false);
    expect(search.clearDecorations).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("Esc in the field closes and clears, prevents the default and keeps the event from the document", () => {
    const { host, search, onClose } = opened();
    const atDocument = vi.fn();
    document.addEventListener("keydown", atDocument);
    try {
      const event = press(field(host), { key: "Escape" });

      expect(overlay(host)).toBeNull();
      expect(search.clearDecorations).toHaveBeenCalledOnce();
      expect(onClose).toHaveBeenCalledOnce();
      // A maximized tile stays maximized (UX spec §6.6, §8.2): both, so that
      // neither a listener that checks `defaultPrevented` nor one that does not
      // acts on the Escape.
      expect(event.defaultPrevented).toBe(true);
      expect(atDocument).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", atDocument);
    }
  });

  it("Esc also closes from a button of the bar", () => {
    const { host, onClose } = opened();
    const atDocument = vi.fn();
    document.addEventListener("keydown", atDocument);
    try {
      const event = press(button(host, "next"), { key: "Escape" });

      expect(overlay(host)).toBeNull();
      expect(onClose).toHaveBeenCalledOnce();
      expect(event.defaultPrevented).toBe(true);
      expect(atDocument).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", atDocument);
    }
  });

  it("Ctrl+Shift+F in the field closes too", () => {
    const { host, search, onClose } = opened();

    const event = press(field(host), { key: "F", ctrlKey: true, shiftKey: true });

    expect(overlay(host)).toBeNull();
    expect(search.clearDecorations).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(true);
  });

  it("other chords and keys leave the bar open and the character with the field", () => {
    const { host, onClose } = opened();

    const events = [
      press(field(host), { key: "G", ctrlKey: true, shiftKey: true }),
      press(field(host), { key: "f", ctrlKey: true }),
      press(field(host), { key: "a" }),
      press(field(host), { key: "Tab" }),
      // AltGr+Q gives @ on a German keyboard. Windows reports AltGr as
      // Ctrl+Alt, Chromium depending on its version as AltGraph alone: in every
      // form it is input, never a chord of the bar -- and never stopped, or the
      // character would be missing from the field.
      press(field(host), { key: "@", ctrlKey: true, altKey: true, modifierAltGraph: true }),
      press(field(host), { key: "@", ctrlKey: true, altKey: true }),
      press(field(host), { key: "@", modifierAltGraph: true }),
      // Also with Shift on top: this is not Ctrl+Shift+F.
      press(field(host), { key: "F", ctrlKey: true, shiftKey: true, altKey: true, modifierAltGraph: true }),
    ];

    expect(overlay(host)).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    for (const event of events) expect(event.defaultPrevented, `${event.key} ${event.ctrlKey}`).toBe(false);
  });

  it("Esc during IME composition only cancels the composition: the bar stays open", () => {
    const { host, onClose } = opened();

    const event = press(field(host), { key: "Escape", isComposing: true });

    expect(overlay(host)).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("drops a pending search: no highlighting appears after closing", () => {
    const { host, handle, search } = opened();

    type(host, "abc");
    vi.advanceTimersByTime(50);
    handle.close();
    vi.advanceTimersByTime(1000);

    expect(search.findNext).not.toHaveBeenCalled();
    // Exactly the one clean-up on close, none later.
    expect(search.clearDecorations).toHaveBeenCalledOnce();
  });
});

describe("the search bar against the shipped stylesheet", () => {
  /** All rules whose selector names the bar, with their bodies. Without the
   * comments: they name selectors and colours literally. */
  const code = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [...code.matchAll(/\n([^{}\n][^{}]*terminal-search[^{}]*)\{([^}]*)\}/g)].map((m) => ({
    selector: m[1].trim(),
    body: m[2],
  }));

  it("has rules for the bar, field, counter, buttons and the pressed toggle", () => {
    const selectors = rules.map((rule) => rule.selector);

    expect(selectors).toContain(".terminal-search-overlay");
    expect(selectors.some((s) => s.includes(".terminal-search-input"))).toBe(true);
    expect(selectors).toContain(".terminal-search-count");
    expect(selectors).toContain(".terminal-search-btn");
    expect(selectors).toContain('.terminal-search-btn[aria-pressed="true"]');
  });

  it("uses colours only through tokens, never as literals", () => {
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) {
      expect(rule.body, rule.selector).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i);
    }
  });

  // The counter reserves its width, so the bar does not jump when the first
  // match arrives. Measured (WPF with ideal metrics, 11 px, on the development
  // machine): "No results" 51.1 px in Segoe UI Variable Small, 49.2 px in
  // Segoe UI; "999/999" 40.9 px. The assertion subtracts the padding, because
  // with `box-sizing: border-box` the `min-width` includes it, and leaves 15 %
  // room for fallback fonts and rounding.
  it("leaves the counter room for No results besides its padding", () => {
    const NO_RESULTS_PX = 51.1;
    const rule = rules.find((r) => r.selector === ".terminal-search-count");
    expect(rule?.body).toMatch(/box-sizing:\s*border-box/);

    const minWidth = Number(/min-width:\s*(\d+)px/.exec(rule?.body ?? "")?.[1]);
    const paddingToken = /padding:\s*0 var\((--ab-space-\d+)\)/.exec(rule?.body ?? "")?.[1];
    const padding = Number(new RegExp(`${paddingToken}:\\s*(\\d+)px`).exec(code)?.[1]);

    expect(minWidth, "min-width in px").toBeGreaterThan(0);
    expect(padding, `padding ${paddingToken}`).toBeGreaterThan(0);
    expect(minWidth - 2 * padding).toBeGreaterThanOrEqual(NO_RESULTS_PX * 1.15);
  });

  it("gives the bar position: absolute by the shipped CSS", () => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.appendChild(style);
    try {
      const { host, handle } = setup();
      handle.openOrFocus();

      expect(getComputedStyle(overlay(host)!).position).toBe("absolute");
    } finally {
      style.remove();
    }
  });
});
