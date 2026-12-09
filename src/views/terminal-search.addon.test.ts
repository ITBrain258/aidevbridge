// The search bar against the REAL SearchAddon (UX spec §6.6): xterm.js and
// the addon run here in memory without mocks, with the bar in front of them.
// The fake in `terminal-search.test.ts` checks what the bar tells the addon;
// this file checks that the addon answers the way the bar shows it: counter,
// wrapping, "Aa" without a jump, matches in the scrollback, quiet after
// closing.
//
// jsdom knows neither `matchMedia` nor a canvas. xterm needs both when it
// opens, and loading it already touches the canvas. So both stand-ins come
// BEFORE the imports (`vi.hoisted`).
// There is no picture and no measuring -- the columns and rows are fixed, and
// nothing is rendered. That is enough for the buffer, the selection and the
// matches that matter here.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The stand-ins apply to everything this file loads. They are harmless only
// because vitest runs each test file in its own environment (`isolate`, the
// default); without isolation they would reach into other files.
vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }),
  });
  HTMLCanvasElement.prototype.getContext = (() => null) as never;
});

import { SearchAddon } from "@xterm/addon-search";
import { Terminal } from "@xterm/xterm";
import {
  SEARCH_DEBOUNCE_MS,
  SEARCH_HIGHLIGHT_LIMIT,
  createTerminalSearch,
  type SearchDecorations,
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

/** The same form as the colours from `terminal.ts`: `#RRGGBB`. */
const DECORATIONS: SearchDecorations = {
  matchBackground: "#2A323D",
  matchOverviewRuler: "#2DD4BF",
  activeMatchBackground: "#2B4A52",
  activeMatchBorder: "#2DD4BF",
  activeMatchColorOverviewRuler: "#2DD4BF",
};

interface Rig {
  term: Terminal;
  addon: SearchAddon;
  host: HTMLElement;
  onClose: ReturnType<typeof vi.fn<() => void>>;
  handle: TerminalSearchHandle;
}

const rigs: Rig[] = [];

/** A terminal with content and a search bar in front of it. The content is
 * written into the buffer with real timers (xterm writes through
 * `setTimeout`); only then come the fake timers, for the bar's delay. */
async function rig(content: string, over: { rows?: number } = {}): Promise<Rig> {
  const mount = document.createElement("div");
  document.body.appendChild(mount);
  const term = new Terminal({ allowProposedApi: true, cols: 40, rows: over.rows ?? 10, scrollback: 100 });
  // As `terminal.ts` builds it.
  const addon = new SearchAddon({ highlightLimit: SEARCH_HIGHLIGHT_LIMIT });
  term.loadAddon(addon);
  term.open(mount);
  await new Promise<void>((resolve) => term.write(content, resolve));
  vi.useFakeTimers();

  const host = document.createElement("div");
  document.body.appendChild(host);
  const onClose = vi.fn<() => void>();
  const handle = createTerminalSearch({
    host,
    search: addon,
    texts: TEXTS,
    decorations: () => DECORATIONS,
    onClose,
  });
  handle.openOrFocus();
  const made = { term, addon, host, onClose, handle };
  rigs.push(made);
  return made;
}

afterEach(() => {
  for (const { term, handle } of rigs.splice(0)) {
    handle.dispose();
    term.dispose();
  }
  document.body.replaceChildren();
  vi.useRealTimers();
});

const count = (host: HTMLElement) => host.querySelector(".terminal-search-count")?.textContent;

function type(host: HTMLElement, text: string): void {
  const input = host.querySelector<HTMLInputElement>(".terminal-search-input")!;
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS);
}

function enter(host: HTMLElement, shift = false): void {
  host
    .querySelector(".terminal-search-input")!
    .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: shift, bubbles: true, cancelable: true }));
}

const click = (host: HTMLElement, action: string) =>
  host.querySelector<HTMLButtonElement>(`button[data-action="${action}"]`)!.click();

/** Three matches for "foo", one of them capitalized. */
const SAMPLE = "foo bar\r\nFoo baz foo\r\nnothing\r\n";

beforeEach(() => {
  // No leftover from an earlier test: the timers are real again before
  // `rig()`.
  vi.useRealTimers();
});

describe("the search bar with the real SearchAddon", () => {
  it("counts the matches from 1 and jumps forwards, backwards and around", async () => {
    const { host, term } = await rig(SAMPLE);

    type(host, "foo");
    expect(count(host)).toBe("1/3");
    expect(term.getSelectionPosition()).toEqual({ start: { x: 0, y: 0 }, end: { x: 3, y: 0 } });

    enter(host);
    expect(count(host)).toBe("2/3");
    enter(host);
    expect(count(host)).toBe("3/3");
    // After the last match it starts again at the front.
    enter(host);
    expect(count(host)).toBe("1/3");
    // And backwards past the first.
    enter(host, true);
    expect(count(host)).toBe("3/3");
    click(host, "prev");
    expect(count(host)).toBe("2/3");
    click(host, "next");
    expect(count(host)).toBe("3/3");
  });

  it("shows No results when nothing matches, and finds again when the term matches", async () => {
    const { host } = await rig(SAMPLE);

    type(host, "zzz");
    expect(count(host)).toBe("No results");

    type(host, "baz");
    expect(count(host)).toBe("1/1");
  });

  it("stays on the match while typing on, as long as it still matches", async () => {
    const { host, term } = await rig(SAMPLE);
    type(host, "foo");
    enter(host); // second match: "Foo" in row 1

    type(host, "foo b");

    // "foo bar" and "Foo baz" both match. The match so far (the second) stays
    // active; the search does not jump back to the start.
    expect(count(host)).toBe("2/2");
    expect(term.getSelectionPosition()?.start).toEqual({ x: 0, y: 1 });
    expect(term.getSelection()).toBe("Foo b");
  });

  it("toggles \"Aa\" without changing the match, and counts again", async () => {
    const { host, term } = await rig(SAMPLE);
    type(host, "foo");
    enter(host);
    enter(host);
    expect(count(host)).toBe("3/3");
    const before = term.getSelectionPosition();
    expect(before?.start).toEqual({ x: 8, y: 1 });

    click(host, "matchCase");

    // "Foo" drops out; the match in row 1 stays the active one.
    expect(count(host)).toBe("2/2");
    expect(term.getSelectionPosition()).toEqual(before);

    click(host, "matchCase");
    expect(count(host)).toBe("3/3");
    expect(term.getSelectionPosition()).toEqual(before);
  });

  it("shows No results when \"Aa\" leaves no match", async () => {
    const { host } = await rig(SAMPLE);
    type(host, "FOO");
    expect(count(host)).toBe("1/3");

    click(host, "matchCase");

    expect(count(host)).toBe("No results");
  });

  it("also searches the scrollback outside the visible area", async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `row-${String(i + 1).padStart(2, "0")}`);
    const { host, term } = await rig(lines.join("\r\n"), { rows: 10 });
    // Precondition: row-05 has long scrolled out of view.
    expect(term.buffer.active.baseY).toBeGreaterThan(5);

    type(host, "row-05");

    expect(count(host)).toBe("1/1");
    expect(term.getSelection()).toBe("row-05");
  });

  // 1200 matches, more than the 1000 the addon counts: 30 full rows of "x".
  it("shows the total as \"1000+\" beyond the addon's limit, with the index while the match is within it", async () => {
    const { host } = await rig("x".repeat(1200), { rows: 40 });

    type(host, "x");
    expect(count(host)).toBe("1/1000+");

    // Back past the first match: the last one, beyond the limit, has no index.
    enter(host, true);
    expect(count(host)).toBe("1000+");
  });

  it("follows new output while the bar is open", async () => {
    const { host, term } = await rig(SAMPLE);
    type(host, "foo");
    expect(count(host)).toBe("1/3");

    term.write("one more foo\r\n");
    // xterm's write queue, then the addon's 200 ms.
    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(250);

    expect(count(host)).toMatch(/^\d+\/4$/);
  });

  it("keeps the selection after closing and does not search again", async () => {
    const { host, term, addon, handle, onClose } = await rig(SAMPLE);
    type(host, "foo");
    const selected = term.getSelection();
    expect(selected).toBe("foo");

    handle.close();
    const afterClose = vi.fn();
    addon.onDidChangeResults(afterClose);
    term.write("another foo\r\n");
    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(1000);

    expect(onClose).toHaveBeenCalledOnce();
    expect(host.querySelector(".terminal-search-overlay")).toBeNull();
    // The selection of the last match stays (as in any editor); no report
    // comes any more, and the addon does not search again on its own.
    expect(term.getSelection()).toBe(selected);
    expect(afterClose).not.toHaveBeenCalled();
  });
});
