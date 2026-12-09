// The search bar in the terminal (UX spec §6.6): field, counter, previous and
// next match, "Aa" and close, top right in the tile. The bar searches while
// typing (150 ms debounce) and shows what the SearchAddon reports through
// `onDidChangeResults`; it knows neither `Terminal` nor `en.json`.
// `terminal.ts` passes in the addon, the match colours and all texts, and
// puts the focus back into the terminal on close.
//
// The root element carries the class `terminal-search-overlay`. By it,
// `terminal.ts` recognizes that a press, a right click or a paste belongs to
// the bar (native edit menu and paste in the field, no terminal menu, no copy
// on release); changing the class means changing that check too.

import type { ISearchOptions, ISearchResultChangeEvent, SearchAddon } from "@xterm/addon-search";
import type { IDisposable } from "@xterm/xterm";
import { icon, type IconName } from "../icons";
import { isAppChord, matchAction } from "../keymap";

/** How long the input rests before the search runs. */
export const SEARCH_DEBOUNCE_MS = 150;

/** The most matches the SearchAddon highlights and counts (its
 * `highlightLimit`; `terminal.ts` builds the addon with it). The addon stops
 * counting there, so a count of this size means "at least this many": the
 * report looks the same for exactly this many matches. */
export const SEARCH_HIGHLIGHT_LIMIT = 1000;

/** The match colours. The addon requires `#RRGGBB` and fires
 * `onDidChangeResults` only when a search brings `decorations` -- without them
 * the counter would stand still. */
export type SearchDecorations = NonNullable<ISearchOptions["decorations"]>;

/** The part of the SearchAddon the bar needs. */
export type TerminalSearchEngine = Pick<
  SearchAddon,
  "findNext" | "findPrevious" | "clearDecorations" | "onDidChangeResults"
>;

/** All texts of the bar. They come from the caller, because this module has
 * no i18n. */
export interface TerminalSearchTexts {
  placeholder: string;
  /** "3/17": match `current` of `total`; `current` counts from 1. `total` is
   * the count as a number or, at the addon's limit, `atLimit`. */
  count(current: number, total: string): string;
  /** "1000+": the total once the count has reached the addon's limit. */
  atLimit(limit: number): string;
  /** Shown in the counter when there is no match. */
  none: string;
  prev: string;
  next: string;
  matchCase: string;
  close: string;
}

/** For callers without texts (tests): the bar opens, the labels stay empty.
 * The app always passes texts. */
export const EMPTY_SEARCH_TEXTS: TerminalSearchTexts = {
  placeholder: "",
  count: (current, total) => `${current}/${total}`,
  atLimit: (limit) => `${limit}+`,
  none: "",
  prev: "",
  next: "",
  matchCase: "",
  close: "",
};

export interface TerminalSearchOptions {
  /** The bar puts its root element here: the tile container, in whose top
   * right corner it sits with `position: absolute`. */
  host: HTMLElement;
  search: TerminalSearchEngine;
  texts: TerminalSearchTexts;
  /** Called anew for EVERY search, so a theme change at runtime applies
   * from the next search on. */
  decorations(): SearchDecorations;
  /** The bar is closed (button, Esc, shortcut, `toggle()`, `close()`). Not
   * after `dispose()`: the terminal is gone then anyway. */
  onClose(): void;
}

export interface TerminalSearchHandle {
  isOpen(): boolean;
  /** Opens the bar, or brings the focus into the open one -- a toggle would
   * close it. This is how "Find…" in the terminal menu works. */
  openOrFocus(): void;
  /** The shortcut: closed -> open, open -> closed. */
  toggle(): void;
  close(): void;
  /** Removes the bar without a callback and without touching the addon. */
  dispose(): void;
}

interface Bar {
  root: HTMLDivElement;
  input: HTMLInputElement;
  count: HTMLSpanElement;
  matchCase: HTMLButtonElement;
  results: IDisposable;
  caseSensitive: boolean;
  /** The search pending after typing. */
  timer: number | undefined;
}

function iconButton(action: string, label: string, name: IconName): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "terminal-search-btn";
  button.dataset.action = action;
  // The name is there twice, as on the tile's head buttons: the icon is only
  // ornament, `aria-label` and `title` carry the name.
  button.setAttribute("aria-label", label);
  button.title = label;
  const box = document.createElement("span");
  box.className = "icon-box";
  box.dataset.icon = name;
  box.setAttribute("aria-hidden", "true");
  box.appendChild(icon(name));
  button.appendChild(box);
  return button;
}

export function createTerminalSearch(opts: TerminalSearchOptions): TerminalSearchHandle {
  const { host, search, texts } = opts;
  let bar: Bar | null = null;
  let disposed = false;

  function cancelPending(b: Bar): void {
    window.clearTimeout(b.timer);
    b.timer = undefined;
  }

  /** Clears the highlighting and the counter. */
  function clear(b: Bar): void {
    cancelPending(b);
    search.clearDecorations();
    b.count.textContent = "";
  }

  /** A search with the field's value. The options are passed with EVERY call
   * (also on Enter and the arrows): without `decorations` the counter would stop
   * and the highlighting would no longer follow. */
  function find(b: Bar, direction: "next" | "prev"): void {
    // A search still pending counts as done: otherwise it would run again
    // AFTER this call and jump one match too far.
    cancelPending(b);
    const term = b.input.value;
    if (term === "") return;
    const options: ISearchOptions = { caseSensitive: b.caseSensitive, decorations: opts.decorations() };
    if (direction === "next") search.findNext(term, options);
    else search.findPrevious(term, options);
  }

  function toggleMatchCase(b: Bar): void {
    b.caseSensitive = !b.caseSensitive;
    b.matchCase.setAttribute("aria-pressed", String(b.caseSensitive));
    cancelPending(b);
    if (b.input.value === "") return;
    // Without this call nothing is right after the toggle (addon-search
    // 0.16.0, checked against the real addon): `findNext` stores the new
    // options BEFORE it compares them with the old ones, so it never notices
    // a mere change of options and leaves the counter and the highlighting of
    // the old state. It also reads the same input as "go on to the next
    // match". `clearDecorations` forgets the remembered term: the search counts
    // as new, starts at the start of the selection and so stays on the active
    // match if it still matches. The selection itself stays.
    search.clearDecorations();
    find(b, "next");
  }

  /** Shows what the addon reports. Nothing with an empty field: a term that
   * was never searched has no "No results" either. */
  function showResults(b: Bar, event: ISearchResultChangeEvent): void {
    if (b.input.value === "") {
      b.count.textContent = "";
    } else if (event.resultCount === 0) {
      b.count.textContent = texts.none;
    } else {
      // `resultCount` stops at the addon's limit, and the addon gives no index
      // (-1) when the active match lies beyond it: then only the total shows.
      const total = event.resultCount >= SEARCH_HIGHLIGHT_LIMIT
        ? texts.atLimit(SEARCH_HIGHLIGHT_LIMIT)
        : String(event.resultCount);
      b.count.textContent = event.resultIndex < 0 ? total : texts.count(event.resultIndex + 1, total);
    }
  }

  function open(): void {
    const root = document.createElement("div");
    root.className = "terminal-search-overlay";

    const input = document.createElement("input");
    input.type = "text";
    input.className = "terminal-search-input";
    input.placeholder = texts.placeholder;
    // A placeholder alone is no reliable name.
    input.setAttribute("aria-label", texts.placeholder);
    input.autocomplete = "off";
    input.spellcheck = false;

    const count = document.createElement("span");
    count.className = "terminal-search-count";
    count.setAttribute("aria-live", "polite");

    const prev = iconButton("prev", texts.prev, "chevron-up");
    const next = iconButton("next", texts.next, "chevron-down");
    const matchCase = iconButton("matchCase", texts.matchCase, "case-sensitive");
    matchCase.setAttribute("aria-pressed", "false");
    const close = iconButton("close", texts.close, "x");

    root.append(input, count, prev, next, matchCase, close);

    const b: Bar = {
      root,
      input,
      count,
      matchCase,
      results: search.onDidChangeResults((event) => showResults(b, event)),
      caseSensitive: false,
      timer: undefined,
    };

    input.addEventListener("input", () => {
      cancelPending(b);
      if (input.value === "") {
        clear(b);
        return;
      }
      b.timer = window.setTimeout(() => {
        b.timer = undefined;
        find(b, "next");
      }, SEARCH_DEBOUNCE_MS);
    });

    prev.addEventListener("click", () => find(b, "prev"));
    next.addEventListener("click", () => find(b, "next"));
    matchCase.addEventListener("click", () => toggleMatchCase(b));
    close.addEventListener("click", closeBar);
    // A press on the bar must not move the focus out of the field -- not on
    // a button, the counter or the border. Otherwise the focus leaves the
    // field, and after a press on the counter or the border it lands on
    // <body>: Enter does nothing there, and Esc bypasses the bar, reaches the
    // document (keyboard.ts) and restores a maximized tile while the bar
    // stays open. In the field itself a press stays what it is (set the
    // caret, select); the middle and right buttons stay with the browser
    // (native edit menu in the field, UX spec §8.1). The keyboard still
    // reaches the buttons by Tab.
    root.addEventListener("mousedown", (event) => {
      if (event.button === 0 && event.target !== input) event.preventDefault();
    });

    // On the root element, not on the field: Esc and the shortcut should also
    // close from a button of the bar. Enter, however, belongs to the field --
    // on a button it triggers the button's click.
    root.addEventListener("keydown", (event) => {
      // During IME composition, Esc belongs to the composition (it cancels
      // it), not to the bar.
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        // keyboard.ts skips an Escape whose default is prevented, so a
        // maximized tile stays maximized; stopping it here keeps the Escape
        // from the bubble-phase listeners on the document as well.
        event.stopPropagation();
        closeBar();
        return;
      }
      if (isAppChord(event) && matchAction(event) === "search.local") {
        event.preventDefault();
        closeBar();
        return;
      }
      // During IME composition, Enter only confirms the composition.
      if (event.target === input && event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        find(b, event.shiftKey ? "prev" : "next");
      }
    });

    bar = b;
    host.appendChild(root);
    input.focus();
  }

  function closeBar(): void {
    const b = bar;
    if (!b) return;
    bar = null;
    cancelPending(b);
    b.results.dispose();
    b.root.remove();
    search.clearDecorations();
    opts.onClose();
  }

  return {
    isOpen: () => bar !== null,
    openOrFocus() {
      if (disposed) return;
      if (bar) bar.input.focus();
      else open();
    },
    toggle() {
      if (disposed) return;
      if (bar) closeBar();
      else open();
    },
    close: closeBar,
    dispose() {
      disposed = true;
      const b = bar;
      bar = null;
      if (!b) return;
      cancelPending(b);
      b.results.dispose();
      b.root.remove();
    },
  };
}
