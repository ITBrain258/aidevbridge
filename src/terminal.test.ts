// Tests of `mountTerminal`. xterm.js, its addons and the Tauri API are
// mocked completely: what counts here is only the wiring in `mountTerminal`,
// not xterm.js's own rendering, which no mock can check. Three of the tests
// pin the flow control (spec 2026-07-25 §9.1; for 3, the doc comment of
// `mountTerminal`):
//   1. Bytes are never decoded before `term.write()`.
//   2. `ack_output` fires only in the `write()` callback, with the size of
//      THIS chunk, not a running total (spec 2026-07-25 V31; the comment on
//      `ack_output_impl` in `commands.rs`).
//   3. `open_terminal` goes out only after the event listeners are
//      registered; otherwise output sent before would never be acknowledged
//      and the ack window would fill from the start (see `mountTerminal` in
//      `terminal.ts`).
// Terminal fidelity itself (alternate screen, mouse, truecolor) and flow
// control under real load can NOT be checked here: that needs a run in a
// real window.

import { appCss } from "./test-support/app-css";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { THEMES, themeParts, type AccentId, type BaseId } from "./theme";

/** `IBufferRange` of `@xterm/xterm`: 1-based, with an inclusive end. */
interface MockBufferRange {
  start: { x: number; y: number };
  end: { x: number; y: number };
}

// The shape of the `linkHandler` that `terminal.ts` passes to the
// `Terminal` constructor (`ILinkHandler` of `@xterm/xterm`). For OSC 8, xterm
// always passes the range of the visible text as well.
interface MockTerminalOptions {
  disableStdin: boolean;
  /** The theme that `terminal.ts` builds the terminal with and later replaces
   * with `setTheme`; the search bar reads the match colours from it. */
  theme?: Record<string, string | undefined>;
  linkHandler?: {
    activate: (event: MouseEvent, text: string, range: MockBufferRange) => void;
    hover?: (event: MouseEvent, text: string, range: MockBufferRange) => void;
    leave?: (event: MouseEvent, text: string, range: MockBufferRange) => void;
  };
}

const hoisted = vi.hoisted(() => {
  return {
    writeCalls: [] as Array<{ data: string | Uint8Array; callback?: () => void }>,
    webglShouldThrow: false,
    /** The mock's WebGL addon: the callbacks registered with `onContextLoss`
     * (a loss at runtime), how often it was disposed, and how often it was
     * created. */
    webgl: { lossListeners: [] as Array<() => void>, disposeCalls: 0, created: 0 },
    /** What the WebGL2 probe (`webgl2Available`) sees: whether a canvas
     * gives the context, and how often a probe context was released again. */
    webgl2: { available: true, probeLosses: 0 },
    // Mutable (not fixed class fields), so that the resize tests can tell
    // "the size really changed" from "a resize event without a change of
    // size": `terminal.ts` reads `term.cols`/`term.rows` anew after every
    // fit.
    size: { cols: 80, rows: 24 },
    /** How often `fit()` ran, over all terminals (the mocked `FitAddon`,
     * which `FitWithoutScrollbar` extends): a hidden tile does not measure
     * (spec 2026-10-19 §8.1). The mock's `fit` changes nothing itself; the
     * mock always reads `term.cols`/`term.rows` from `size`. */
    fitCalls: 0,
    // The handler that `mountTerminal` passes to
    // `attachCustomKeyEventHandler`. The tests below call it directly with
    // synthetic `KeyboardEvent`s, to check the border between app and
    // terminal without a real WebView.
    customKeyEventHandler: undefined as ((event: KeyboardEvent) => boolean) | undefined,
    selection: "",
    /** `true` makes `hasSelection()` report true even when `getSelection()`
     * gives "": xterm trims the spaces at the end of a line, so a selection
     * of blanks only is a selection for `hasSelection()` and still gives no
     * text. */
    blankSelection: false,
    /** Every `Terminal` created, in the order of mounting. `ownSelection`
     * gives a terminal a selection of its own instead of the shared
     * `selection`: needed as soon as two tiles are mounted at once. */
    terminals: [] as Array<{
      ownSelection: string | null;
      element: HTMLElement | undefined;
      /** xterm's hidden textarea, after `open()`; Chromium pastes into it. */
      textarea: HTMLTextAreaElement | null;
      /** The same object as `term.options`: the font size when built and
       * after `setFontSize` (UX spec §6.7). */
      options: Record<string, unknown>;
    }>,
    clearSelectionCalls: 0,
    selectAllCalls: 0,
    /** What `term.modes.mouseTrackingMode` reports: "none" as long as no
     * program asks for the mouse. */
    mouseTrackingMode: "none" as "none" | "x10" | "vt200" | "drag" | "any",
    /** What `term.modes.bracketedPasteMode` reports. */
    bracketedPasteMode: false,
    /** The `term.onSelectionChange` callbacks. The app does not listen to
     * this event on purpose (copy on select, UX spec §6.4); the mock keeps
     * them only so that a test catches an implementation through it. */
    selectionListeners: new Set<() => void>(),
    /** The handlers registered through `term.parser.registerOscHandler`, by
     * OSC number (UX spec §6.2). */
    oscHandlers: new Map<number, (data: string) => boolean | Promise<boolean>>(),
    /** The callback passed to `term.onData` (see `input()` in the mock). */
    dataListener: undefined as ((data: string) => void) | undefined,
    pasteCalls: [] as string[],
    /** As in the real xterm, `paste` reports the text synchronously through
     * `onData`. Off unless a test turns it on (reset in `beforeEach`). */
    pasteEmitsData: false,
    focusCalls: 0,
    searchCalls: [] as Array<{ type: "next" | "prev"; term: string }>,
    /** The options (`caseSensitive`, `decorations`) of each search, in the
     * same order as `searchCalls`; kept apart so that the shape of
     * `searchCalls` stays the same. */
    searchOptions: [] as Array<Record<string, unknown> | undefined>,
    /** The `search.onDidChangeResults` callbacks: the test fires them as the
     * real addon does after a search with `decorations`. */
    resultListeners: new Set<(event: { resultIndex: number; resultCount: number }) => void>(),
    clearDecorationsCalls: 0,
    /** What `terminal.ts` passes to the WebLinks addon: the click callback,
     * and the options with hover and leave. */
    webLinks: {
      handler: undefined as ((event: MouseEvent, uri: string) => void) | undefined,
      options: undefined as
        | {
            hover?: (event: MouseEvent, uri: string) => void;
            leave?: (event: MouseEvent, uri: string) => void;
          }
        | undefined,
    },
    // `terminal.ts` locks the input through `term.options.disableStdin`; the
    // real `Terminal` holds `options` as an object that is assigned to
    // directly (xterm 6 has no `setOption()`). This is a reference to the same
    // object as the last terminal's `term.options` (see the constructor
    // below), so that tests can watch the lock from outside and call the
    // `linkHandler` passed to the constructor, without the handle having to
    // expose either.
    lastOptions: undefined as MockTerminalOptions | undefined,
    /** The lines of the buffer that `terminal.ts` reads the visible text of
     * an OSC 8 link from (`buffer.active.getLine`). */
    bufferLines: [] as string[],
    /** What `term.buffer.active.type` reports: "alternate" while a program
     * uses the alternate screen. */
    bufferType: "normal" as "normal" | "alternate",
    /** Every `term.scrollLines(n)` call (swiping, Android spec 2026-10-27
     * §5.5). */
    scrollLinesCalls: [] as number[],
  };
});

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

vi.mock("@xterm/xterm", () => {
  class Terminal {
    unicode = { activeVersion: "6" };
    options: Record<string, unknown>;
    ownSelection: string | null = null;
    // Keeps the options passed to `new Terminal(...)`, with `disableStdin`
    // preset to `false`. The `linkHandler` of `terminal.ts` lands in
    // `this.options` as the same object, so that tests can call it directly.
    constructor(options?: Record<string, unknown>) {
      this.options = { disableStdin: false, ...(options ?? {}) };
      hoisted.lastOptions = this.options as unknown as MockTerminalOptions;
      hoisted.terminals.push(this);
    }
    get cols(): number {
      return hoisted.size.cols;
    }
    get rows(): number {
      return hoisted.size.rows;
    }
    loadAddon(): void {
      // no-op
    }
    textarea: HTMLTextAreaElement | null = null;
    /** As in xterm.js: the root element `.xterm`, after `open()`. Hover and
     * leave of a link set the tooltip here. */
    element: HTMLElement | undefined;
    open(parent: HTMLElement): void {
      this.element = document.createElement("div");
      this.element.className = "xterm";
      parent.appendChild(this.element);
      // As in xterm.js, a hidden textarea takes the terminal's focus. Only
      // with it can tests see where `focus()` really puts the focus, and what
      // a closing menu can take it from.
      this.textarea = document.createElement("textarea");
      this.textarea.className = "xterm-helper-textarea";
      parent.appendChild(this.textarea);
    }
    onData(callback: (data: string) => void): void {
      // The mock keeps the callback so that `input()` and `paste()` below
      // reach `send_input` as in xterm.js.
      hoisted.dataListener = callback;
    }
    /** As in xterm.js: input passed to `term.input()` reaches `onData`. Only
     * so can a test see that the app would have sent the program something
     * (such as an answer to OSC 52). */
    input(data: string): void {
      hoisted.dataListener?.(data);
    }
    write(data: string | Uint8Array, callback?: () => void): void {
      hoisted.writeCalls.push({ data, callback });
    }
    dispose(): void {
      // no-op
    }
    /** Like `buffer.active` of xterm.js, as far as `terminal.ts` reads it:
     * `type`, `length`, and `getLine(y)` (0-based) with
     * `translateToString(trimRight, start, end)` for the visible text of an
     * OSC 8 link. */
    get buffer() {
      return {
        active: {
          type: hoisted.bufferType,
          length: hoisted.bufferLines.length,
          getLine: (y: number) => {
            const text = hoisted.bufferLines[y];
            if (text === undefined) return undefined;
            return {
              translateToString: (trimRight = false, start = 0, end = text.length) => {
                const part = text.slice(start, end);
                return trimRight ? part.trimEnd() : part;
              },
            };
          },
        },
      };
    }
    getSelection(): string {
      return this.ownSelection ?? hoisted.selection;
    }
    hasSelection(): boolean {
      return hoisted.blankSelection || this.getSelection().length > 0;
    }
    clearSelection(): void {
      hoisted.clearSelectionCalls += 1;
    }
    selectAll(): void {
      hoisted.selectAllCalls += 1;
    }
    scrollLines(amount: number): void {
      hoisted.scrollLinesCalls.push(amount);
    }
    get modes(): { mouseTrackingMode: typeof hoisted.mouseTrackingMode; bracketedPasteMode: boolean } {
      return { mouseTrackingMode: hoisted.mouseTrackingMode, bracketedPasteMode: hoisted.bracketedPasteMode };
    }
    onSelectionChange(callback: () => void): { dispose(): void } {
      hoisted.selectionListeners.add(callback);
      return { dispose: () => hoisted.selectionListeners.delete(callback) };
    }
    parser = {
      registerOscHandler: (ident: number, callback: (data: string) => boolean | Promise<boolean>) => {
        hoisted.oscHandlers.set(ident, callback);
        return { dispose: () => hoisted.oscHandlers.delete(ident) };
      },
    };
    paste(data: string): void {
      hoisted.pasteCalls.push(data);
      if (hoisted.pasteEmitsData) hoisted.dataListener?.(data);
    }
    focus(): void {
      hoisted.focusCalls += 1;
      this.textarea?.focus();
    }
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void {
      hoisted.customKeyEventHandler = handler;
    }
  }
  return { Terminal };
});

vi.mock("@xterm/addon-fit", () => {
  class FitAddon {
    fit(): void {
      // The real computation (here and in `FitWithoutScrollbar`) is not the
      // subject of these wiring tests; they only count WHETHER a fit runs.
      hoisted.fitCalls += 1;
    }
  }
  return { FitAddon };
});

vi.mock("@xterm/addon-webgl", () => {
  class WebglAddon {
    constructor() {
      hoisted.webgl.created += 1;
      if (hoisted.webglShouldThrow) {
        throw new Error("WebGL2 not supported in this environment");
      }
    }
    onContextLoss(listener: () => void): void {
      hoisted.webgl.lossListeners.push(listener);
    }
    dispose(): void {
      hoisted.webgl.disposeCalls += 1;
    }
  }
  return { WebglAddon };
});

vi.mock("@xterm/addon-unicode11", () => {
  class Unicode11Addon {}
  return { Unicode11Addon };
});

vi.mock("@xterm/addon-search", () => {
  class SearchAddon {
    // As in the real addon, a match is selected (`term.select()`), and xterm
    // reports the new selection through `onSelectionChange`.
    findNext(term: string, options?: Record<string, unknown>): boolean {
      hoisted.searchCalls.push({ type: "next", term });
      hoisted.searchOptions.push(options);
      hoisted.selection = term;
      hoisted.selectionListeners.forEach((listener) => listener());
      return true;
    }
    findPrevious(term: string, options?: Record<string, unknown>): boolean {
      hoisted.searchCalls.push({ type: "prev", term });
      hoisted.searchOptions.push(options);
      hoisted.selection = term;
      hoisted.selectionListeners.forEach((listener) => listener());
      return true;
    }
    clearDecorations(): void {
      hoisted.clearDecorationsCalls += 1;
    }
    onDidChangeResults(listener: (event: { resultIndex: number; resultCount: number }) => void) {
      hoisted.resultListeners.add(listener);
      return { dispose: () => void hoisted.resultListeners.delete(listener) };
    }
  }
  return { SearchAddon };
});

vi.mock("@xterm/addon-web-links", () => {
  class WebLinksAddon {
    constructor(
      handler: (event: MouseEvent, uri: string) => void,
      options?: { hover?: (event: MouseEvent, uri: string) => void; leave?: (event: MouseEvent, uri: string) => void },
    ) {
      hoisted.webLinks.handler = handler;
      hoisted.webLinks.options = options;
    }
  }
  return { WebLinksAddon };
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import en from "./i18n/en.json";
import { installKeyboard } from "./keyboard";
import {
  INPUT_CHUNK_BYTES,
  INPUT_SIGN_TIMEOUT_MS,
  mountTerminal,
  searchDecorations,
  terminalTheme,
  type MountOptions,
  type TerminalError,
  type TerminalHandle,
} from "./terminal";
import { createOpenQueue, type OpenQueue } from "./terminal-open-queue";
import { TERMINAL_PALETTES, type TerminalPalette } from "./terminal-palette";
import { DEFAULT_TERMINAL_PREFS, onTerminalPrefsChanged, setTerminalPrefs, terminalPrefs } from "./terminal-prefs";
import { clearModifiers } from "./touch-keys";
import type { TerminalMenuTexts } from "./views/terminal-menu";
import type { TerminalSearchTexts } from "./views/terminal-search";
import { mountSidebar } from "./views/sidebar";
import { AppState } from "./state/app-state";

// Every `mountTerminal()` call adds a `resize` listener to `window` (see
// `terminal.ts`). Without cleanup, one test's listener would live on into
// the next and make its count of resizes look wrong (the resize debounce
// tests). So every handle is collected here and disposed in `afterEach`,
// instead of leaving that to each test body.
const activeHandles: TerminalHandle[] = [];
function mount(
  el: HTMLElement,
  hostId: string,
  session: string,
  onError?: (error: TerminalError) => void,
  options?: MountOptions,
): TerminalHandle {
  const handle = mountTerminal(el, hostId, session, onError, options);
  activeHandles.push(handle);
  return handle;
}

/** Calls the handler passed to `attachCustomKeyEventHandler` directly with a
 * synthetic `KeyboardEvent`. This checks the border between app and terminal
 * (spec 2026-07-25 §7.4) without a real WebView. */
function fireKey(init: Partial<KeyboardEventInit> & { key: string }): boolean | undefined {
  return fireKeyEvent(init).handled;
}

/** Like `fireKey`, but also returns the event: the clipboard tests check
 * `defaultPrevented`, because without `preventDefault` Chromium pastes
 * natively. */
function fireKeyEvent(init: Partial<KeyboardEventInit> & { key: string }): {
  handled: boolean | undefined;
  event: KeyboardEvent;
} {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  return { handled: hoisted.customKeyEventHandler?.(event), event };
}

type Listener = (event: {
  payload: { host_id: string; open_id: string; session: string; bytes: number[] };
}) => void;
// The listener of `terminal://connection-lost`.
type LostListener = (event: { payload: { host_id: string; open_id: string; session: string } }) => void;

/** A promise that the test resolves from outside, so that an order such as
 * "listeners registered, THEN `open_terminal`" can be observed instead of
 * being hidden by an immediate resolution. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const invokeMock = vi.mocked(invoke);
const listenMock = vi.mocked(listen);

// jsdom has no Clipboard API of its own. `terminal.ts` copies with
// `navigator.clipboard.writeText` and reads with `readText` only for a paste
// from the menu or the right click; the tests also show that a paste by the
// keys does NOT call it.
const clipboardWriteText = vi.fn().mockResolvedValue(undefined);
const clipboardReadText = vi.fn().mockResolvedValue("");
Object.defineProperty(globalThis.navigator, "clipboard", {
  value: { writeText: clipboardWriteText, readText: clipboardReadText },
  configurable: true,
  writable: true,
});

function invokedOpenTerminal(): boolean {
  return invokeMock.mock.calls.some(([command]) => command === "open_terminal");
}

const FIXED_OPEN_ID = "10000000-0000-4000-8000-000000000001";
beforeEach(() => {
  vi.spyOn(crypto, "randomUUID").mockReturnValue(FIXED_OPEN_ID);
  hoisted.writeCalls.length = 0;
  hoisted.webglShouldThrow = false;
  hoisted.bracketedPasteMode = false;
  hoisted.webgl.lossListeners.length = 0;
  hoisted.webgl.disposeCalls = 0;
  hoisted.webgl.created = 0;
  hoisted.webgl2 = { available: true, probeLosses: 0 };
  // jsdom has no WebGL. Here the probe of `terminal.ts` sees a canvas that
  // gives "webgl2" until a test turns that off; a canvas that a test gives a
  // `getContext` of its own keeps it.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((type: string) =>
    type === "webgl2" && hoisted.webgl2.available
      ? {
          getExtension: (name: string) =>
            name === "WEBGL_lose_context" ? { loseContext: () => (hoisted.webgl2.probeLosses += 1) } : null,
        }
      : null) as unknown as HTMLCanvasElement["getContext"]);
  hoisted.size = { cols: 80, rows: 24 };
  hoisted.fitCalls = 0;
  hoisted.customKeyEventHandler = undefined;
  hoisted.selection = "";
  hoisted.blankSelection = false;
  hoisted.terminals.length = 0;
  hoisted.clearSelectionCalls = 0;
  hoisted.selectAllCalls = 0;
  hoisted.mouseTrackingMode = "none";
  hoisted.selectionListeners.clear();
  hoisted.oscHandlers.clear();
  hoisted.dataListener = undefined;
  hoisted.pasteCalls.length = 0;
  hoisted.pasteEmitsData = false;
  hoisted.focusCalls = 0;
  hoisted.searchCalls.length = 0;
  hoisted.searchOptions.length = 0;
  hoisted.resultListeners.clear();
  hoisted.clearDecorationsCalls = 0;
  hoisted.webLinks.handler = undefined;
  hoisted.webLinks.options = undefined;
  hoisted.lastOptions = undefined;
  hoisted.bufferLines = [];
  hoisted.bufferType = "normal";
  hoisted.scrollLinesCalls.length = 0;
  // `mockReset()`, not just `mockClear()`: many tests below set an `invoke`
  // implementation of their own. `mockClear()` clears only the calls, not an
  // implementation set with `mockImplementation`, which would otherwise leak
  // into the next test.
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  listenMock.mockReset();
  listenMock.mockImplementation(() => Promise.resolve(vi.fn()));
  clipboardWriteText.mockReset().mockResolvedValue(undefined);
  clipboardReadText.mockReset().mockResolvedValue("");
  // The terminal prefs are module state: a test that changes them (turning
  // Ctrl+C/V off, say) must not carry that into the next.
  setTerminalPrefs({ ...DEFAULT_TERMINAL_PREFS });
});

afterEach(() => {
  activeHandles.splice(0).forEach((handle) => handle.dispose());
  // Disposing closes an open terminal menu; a menu left in the body would
  // make the menu queries of the next test count wrong. Clean up first, then
  // check: if the assertion fails, the menu and its listeners on the document
  // and the window must not reach into the next test. The resize closes any
  // menu still open.
  const leaked = document.querySelector(".terminal-menu") !== null;
  window.dispatchEvent(new Event("resize"));
  document.body.replaceChildren();
  expect(leaked).toBe(false);
});

describe("mountTerminal: bytes stay bytes", () => {
  it("tells remounts of the same session apart by openId, even before the answer to open_terminal", async () => {
    const nextOpenId = "20000000-0000-4000-8000-000000000002";
    vi.mocked(crypto.randomUUID).mockReturnValueOnce(FIXED_OPEN_ID).mockReturnValueOnce(nextOpenId);
    const outputs: Listener[] = [];
    const losses: LostListener[] = [];
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") outputs.push(handler as Listener);
      if (event === "terminal://connection-lost") losses.push(handler as LostListener);
      return Promise.resolve(vi.fn());
    });
    const opening = deferred<void>();
    invokeMock.mockImplementation((command) => command === "open_terminal" ? opening.promise : Promise.resolve());
    const first = mount(document.createElement("div"), "host-1", "same");
    await Promise.resolve();
    await Promise.resolve();
    outputs[0]({ payload: { host_id: "host-1", session: "same", open_id: FIXED_OPEN_ID, bytes: [1, 2] } });
    const oldWrite = hoisted.writeCalls[0];
    first.dispose();
    const onLoss = vi.fn();
    mount(document.createElement("div"), "host-1", "same", undefined, { onConnectionLost: onLoss });
    await Promise.resolve();
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledWith("close_terminal", { hostId: "host-1", session: "same", openId: FIXED_OPEN_ID });
    expect(invokeMock).toHaveBeenCalledWith("open_terminal", expect.objectContaining({ openId: nextOpenId }));
    invokeMock.mockClear();
    hoisted.writeCalls.length = 0;

    // Delayed old events reach both listeners, including the current view.
    for (const output of outputs) output({ payload: { host_id: "host-1", session: "same", open_id: FIXED_OPEN_ID, bytes: [3] } });
    for (const loss of losses) loss({ payload: { host_id: "host-1", session: "same", open_id: FIXED_OPEN_ID } });
    oldWrite.callback?.();
    expect(hoisted.writeCalls).toHaveLength(0);
    expect(invokeMock).not.toHaveBeenCalledWith("ack_output", expect.anything());
    expect(onLoss).not.toHaveBeenCalled();
    expect(hoisted.lastOptions?.disableStdin).toBe(false);

    // The matching event is usable even while open_terminal remains pending.
    outputs[1]({ payload: { host_id: "host-1", session: "same", open_id: nextOpenId, bytes: [4, 5, 6] } });
    expect(hoisted.writeCalls).toHaveLength(1);
    hoisted.writeCalls[0].callback?.();
    expect(invokeMock).toHaveBeenCalledWith("ack_output", { hostId: "host-1", session: "same", openId: nextOpenId, byteCount: 3 });
    losses[1]({ payload: { host_id: "host-1", session: "same", open_id: nextOpenId } });
    expect(onLoss).toHaveBeenCalledOnce();
    expect(hoisted.lastOptions?.disableStdin).toBe(true);
    opening.resolve();
  });

  it("does not report a refused answer to the old open_terminal to the new view after a remount", async () => {
    let rejectOld!: (error: unknown) => void;
    const oldOpening = new Promise<void>((_resolve, reject) => { rejectOld = reject; });
    let opens = 0;
    invokeMock.mockImplementation((command) => command === "open_terminal" && ++opens === 1 ? oldOpening : Promise.resolve());
    const onError = vi.fn();
    const onOpenFailed = vi.fn();
    const first = mount(document.createElement("div"), "host-1", "same", onError, { onOpenFailed });
    await Promise.resolve();
    await Promise.resolve();
    first.dispose();
    vi.mocked(crypto.randomUUID).mockReturnValue("20000000-0000-4000-8000-000000000002");
    mount(document.createElement("div"), "host-1", "same", onError, { onOpenFailed });
    rejectOld("obsolete open failed");
    await Promise.resolve();
    await Promise.resolve();
    expect(onError).not.toHaveBeenCalled();
    expect(onOpenFailed).not.toHaveBeenCalled();
    expect(hoisted.lastOptions?.disableStdin).toBe(false);
  });

  it("passes raw bytes to term.write() unchanged, also when a chunk ends inside a multi-byte character", () => {
    let capturedListener: Listener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") capturedListener = handler as Listener;
      return Promise.resolve(vi.fn());
    });

    mount(document.createElement("div"), "host-1", "sess-1");
    expect(capturedListener).toBeDefined();

    // 'à' is two bytes in UTF-8: 0xC3 0xA0. Two events bring one byte each;
    // decoding to a string PER EVENT would give a replacement character
    // (U+FFFD) for the first, orphaned byte.
    capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1", bytes: [0xc3] } });
    capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1", bytes: [0xa0] } });

    expect(hoisted.writeCalls).toHaveLength(2);
    expect(hoisted.writeCalls[0].data).toBeInstanceOf(Uint8Array);
    expect(Array.from(hoisted.writeCalls[0].data as Uint8Array)).toEqual([0xc3]);
    expect(Array.from(hoisted.writeCalls[1].data as Uint8Array)).toEqual([0xa0]);
  });

  it("ignores events for another session", () => {
    let capturedListener: Listener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") capturedListener = handler as Listener;
      return Promise.resolve(vi.fn());
    });

    mount(document.createElement("div"), "host-1", "sess-1");
    capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-OTHER", bytes: [0x41] } });

    expect(hoisted.writeCalls).toHaveLength(0);
  });

  it("writes nothing for an event that arrives after dispose() has run", () => {
    // `dispose()` unlistens only AFTER an `await` (on the promise that
    // `listen()` returned). An event that arrives in just that window is
    // simulated here through the same handler, which stays callable: unlike
    // the real Tauri event bus, the `listen` mock ignores when it was
    // unlistened.
    let capturedListener: Listener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") capturedListener = handler as Listener;
      return Promise.resolve(vi.fn());
    });

    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    handle.dispose();

    capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1", bytes: [0x41] } });

    expect(hoisted.writeCalls).toHaveLength(0);
  });
});

describe("mountTerminal: the ack only in the write() callback", () => {
  it("does NOT call ack_output before the write() callback has fired", () => {
    let capturedListener: Listener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") capturedListener = handler as Listener;
      return Promise.resolve(vi.fn());
    });

    mount(document.createElement("div"), "host-1", "sess-1");
    capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1", bytes: [1, 2, 3] } });

    expect(
      invokeMock.mock.calls.some(([command]) => command === "ack_output"),
    ).toBe(false);
  });

  it("acknowledges exactly the size of THIS chunk, not the running total", () => {
    let capturedListener: Listener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") capturedListener = handler as Listener;
      return Promise.resolve(vi.fn());
    });

    mount(document.createElement("div"), "host-1", "sess-1");

    capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1", bytes: [1, 2, 3] } }); // 3 bytes
    capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1", bytes: [4, 5] } }); // 2 bytes

    expect(hoisted.writeCalls).toHaveLength(2);
    // Only now does xterm.js "process" the two chunks, in any order; that is
    // the point: the brake hangs on write(), not on the arrival of the
    // event.
    hoisted.writeCalls[1].callback?.();
    hoisted.writeCalls[0].callback?.();

    const ackCalls = invokeMock.mock.calls.filter(([command]) => command === "ack_output");
    expect(ackCalls).toHaveLength(2);
    const byteCounts = ackCalls
      .map(([, args]) => (args as { byteCount: number }).byteCount)
      .sort((a, b) => a - b);
    expect(byteCounts).toEqual([2, 3]);
  });
});

describe("mountTerminal: open_terminal only after the listeners are registered", () => {
  it("does not call open_terminal while listen() has not resolved", async () => {
    const gate = deferred<() => void>();
    listenMock.mockImplementation(() => gate.promise);

    mount(document.createElement("div"), "host-1", "sess-1");
    await Promise.resolve();
    await Promise.resolve();

    expect(invokedOpenTerminal()).toBe(false);

    gate.resolve(vi.fn());
    await Promise.resolve();
    await Promise.resolve();

    expect(invokedOpenTerminal()).toBe(true);
    const call = invokeMock.mock.calls.find(([command]) => command === "open_terminal");
    expect(call?.[1]).toEqual({
      hostId: "host-1",
      openId: FIXED_OPEN_ID,
      session: "sess-1",
      cols: 80,
      rows: 24,
      sessionId: null,
      serverPid: null,
      serverStartTime: null,
      windowId: null,
      paneId: null,
      panePid: null,
    });
  });

  // Standard-socket spec 2026-10-25 §6.4: a session on the default socket
  // names its socket in every call; one on the app's own socket leaves it out
  // (the test above).
  it("names the default socket in open_terminal and close_terminal", async () => {
    listenMock.mockImplementation(() => Promise.resolve(vi.fn()));
    const handle = mount(document.createElement("div"), "host-1", "main", undefined, {
      socket: "default",
      sessionId: 1,
      serverPid: 2,
      serverStartTime: 3,
      windowId: 4,
      paneId: 5,
      panePid: 6,
    });
    await Promise.resolve();
    await Promise.resolve();
    const open = invokeMock.mock.calls.find(([command]) => command === "open_terminal");
    expect(open?.[1]).toMatchObject({ hostId: "host-1", session: "main", socket: "default", sessionId: 1 });
    handle.dispose();
    await Promise.resolve();
    const close = invokeMock.mock.calls.find(([command]) => command === "close_terminal");
    expect(close?.[1]).toMatchObject({ hostId: "host-1", session: "main", socket: "default" });
  });

  // The `disposed` guard in `startOpen`, which runs once the `listen()`
  // promises have resolved. A test that disposes before that and checks
  // SYNCHRONOUSLY never sees that later microtask. Without the guard it would
  // open a PTY channel for a view already disposed: nobody would acknowledge
  // its output or close it, and it would take up one of the host's SSH
  // channels.
  it("opens NO channel if the view was disposed before listen() resolved", async () => {
    const gate = deferred<() => void>();
    listenMock.mockImplementation(() => gate.promise);

    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    await Promise.resolve();
    await Promise.resolve();
    // Precondition: the call is really still pending; otherwise the test
    // below would check for a channel that could never have come anyway.
    expect(invokedOpenTerminal()).toBe(false);

    handle.dispose();

    gate.resolve(vi.fn());
    await Promise.resolve();
    await Promise.resolve();

    expect(invokedOpenTerminal()).toBe(false);
  });
});

describe("mountTerminal: the error path of open_terminal", () => {
  it("calls onError when the fire-and-forget open_terminal call fails", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "open_terminal") {
        return Promise.reject("no terminal open for this session");
      }
      return Promise.resolve(undefined);
    });

    const onError = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", onError);

    // One microtask turn each: `Promise.all` over the two `listen()`
    // promises, its `.then` that sends `open_terminal`, and the handler of
    // the refusal.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(onError).toHaveBeenCalledWith({ kind: "open", detail: "no terminal open for this session" });
  });

  it("does NOT call onError when open_terminal succeeds", async () => {
    const onError = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", onError);

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(onError).not.toHaveBeenCalled();
  });
});

// UX spec §6.9: each error path has its own text. The caller (`grid.ts`)
// picks it by the kind of error; for that, `onError` carries the kind and the
// raw text of the cause, which shows only behind "Copy details". Ack errors
// go only to the console.
describe("mountTerminal: each error path reports its kind (UX spec §6.9)", () => {
  it("reports a refused send_input as the kind input, only after attaching", async () => {
    const opening = deferred<void>();
    invokeMock.mockImplementation((command: string) =>
      command === "open_terminal"
        ? opening.promise
        : command === "send_input"
          ? Promise.reject("channel closed")
          : Promise.resolve(undefined));
    const onError = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", onError);
    await flush();

    hoisted.dataListener?.("a");
    await flush();
    // Nothing goes out before attaching, so nothing can fail.
    expect(onError).not.toHaveBeenCalled();

    opening.resolve();
    await flush();

    expect(onError).toHaveBeenCalledExactlyOnceWith({ kind: "input", detail: "channel closed" });
  });

  it("reports a refused resize_terminal as the kind resize", async () => {
    vi.useFakeTimers();
    try {
      invokeMock.mockImplementation((command: string) =>
        command === "resize_terminal" ? Promise.reject("resize failed") : Promise.resolve(undefined));
      const onError = vi.fn();
      mount(document.createElement("div"), "host-1", "sess-1", onError);
      await flush(); // attached: only then does a refit send

      hoisted.size = { cols: 100, rows: 30 };
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(300);
      await flush();

      expect(onError).toHaveBeenCalledExactlyOnceWith({ kind: "resize", detail: "resize failed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes a refused ack_output only to the console, never to onError", async () => {
    let capturedListener: Listener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") capturedListener = handler as Listener;
      return Promise.resolve(vi.fn());
    });
    invokeMock.mockImplementation((command: string) =>
      command === "ack_output" ? Promise.reject("ack failed") : Promise.resolve(undefined));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const onError = vi.fn();
      mount(document.createElement("div"), "host-1", "sess-1", onError);
      await flush();

      capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1", bytes: [1, 2] } });
      hoisted.writeCalls[0].callback?.();
      await flush();

      // Positive control: the ack really went out.
      expect(invokeMock.mock.calls.some(([command]) => command === "ack_output")).toBe(true);
      expect(onError).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnce();
      expect(String(warn.mock.calls[0][0])).toContain("ack failed");
    } finally {
      warn.mockRestore();
    }
  });

  // The backend's wording for a missing channel is no special case: input
  // goes out only after attaching, so its failure is a real one. The text is
  // written out here, so that no constant couples it to the production code.
  it("reports a send_input that fails with 'no terminal open for this session' as the kind input", async () => {
    invokeMock.mockImplementation((command: string) =>
      command === "send_input" ? Promise.reject("no terminal open for this session") : Promise.resolve(undefined));
    const onError = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", onError);
    await flush(); // open_terminal has answered: attached

    hoisted.dataListener?.("a");
    await flush();

    expect(onError).toHaveBeenCalledExactlyOnceWith({ kind: "input", detail: "no terminal open for this session" });
  });

  // The backend does not refuse an ack for a channel it does not know (any
  // more): `ack_output_tagged_impl` answers it with success. The refusal here
  // comes from the mock. The test shows that an ack can go out before
  // attaching, and that its failure would reach only the console.
  it("writes an ack_output refused before attaching only to the console", async () => {
    let capturedListener: Listener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") capturedListener = handler as Listener;
      return Promise.resolve(vi.fn());
    });
    const opening = deferred<void>();
    invokeMock.mockImplementation((command: string) =>
      command === "open_terminal"
        ? opening.promise
        : command === "ack_output"
          ? Promise.reject("no terminal open for this session")
          : Promise.resolve(undefined));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const onError = vi.fn();
      mount(document.createElement("div"), "host-1", "sess-1", onError);
      await flush(); // open_terminal has gone out, its answer is pending

      capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1", bytes: [1, 2] } });
      hoisted.writeCalls[0].callback?.();
      await flush();

      expect(invokeMock.mock.calls.some(([command]) => command === "ack_output")).toBe(true);
      expect(onError).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnce();
      expect(String(warn.mock.calls[0][0])).toContain("no terminal open for this session");
      opening.resolve();
      await flush();
    } finally {
      warn.mockRestore();
    }
  });
});

// Input larger than `INPUT_CHUNK_BYTES` goes out in parts, one after the
// other, not as one `send_input`: as one call, a large paste held the page
// for about 0.8 s per MB (measured).
describe("mountTerminal: input goes out in order, large input in parts", () => {
  /** Every `send_input` waits until the test answers it. */
  function heldSends(): { bytes: () => number[][]; answer: (ok?: boolean) => Promise<void> } {
    const pending: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];
    invokeMock.mockImplementation((command: string) =>
      command === "send_input"
        ? new Promise<void>((resolve, reject) => pending.push({ resolve, reject }))
        : Promise.resolve(undefined));
    return {
      bytes: () =>
        invokeMock.mock.calls
          .filter(([command]) => command === "send_input")
          .map(([, args]) => (args as { bytes: number[] }).bytes),
      answer: async (ok = true) => {
        const next = pending.shift()!;
        if (ok) next.resolve();
        else next.reject("input timed out");
        await flush();
      },
    };
  }

  it("sends the next part only once the previous one has arrived, and nothing is lost", async () => {
    const sends = heldSends();
    mount(document.createElement("div"), "host-1", "sess-1");
    await flush(); // attached: before that, the tile only buffers
    const text = "ab".repeat(INPUT_CHUNK_BYTES + 5);

    hoisted.dataListener?.(text);
    await flush();
    expect(sends.bytes().map((part) => part.length)).toEqual([INPUT_CHUNK_BYTES]);
    await sends.answer();
    expect(sends.bytes().map((part) => part.length)).toEqual([INPUT_CHUNK_BYTES, INPUT_CHUNK_BYTES]);
    await sends.answer();
    expect(sends.bytes().map((part) => part.length)).toEqual([INPUT_CHUNK_BYTES, INPUT_CHUNK_BYTES, 10]);
    await sends.answer();
    expect(new TextDecoder().decode(Uint8Array.from(sends.bytes().flat()))).toBe(text);
  });

  it("what is typed meanwhile comes after the paste", async () => {
    const sends = heldSends();
    mount(document.createElement("div"), "host-1", "sess-1");
    await flush(); // attached: before that, the tile only buffers

    hoisted.dataListener?.("x".repeat(INPUT_CHUNK_BYTES + 1));
    await flush();
    hoisted.dataListener?.("q");
    await flush();
    expect(sends.bytes()).toHaveLength(1);
    await sends.answer();
    await sends.answer();
    expect(sends.bytes().map((part) => part.length)).toEqual([INPUT_CHUNK_BYTES, 1, 1]);
    expect(sends.bytes()[2]).toEqual([113]);
    await sends.answer();
    // After that, a key goes out at once again.
    hoisted.dataListener?.("r");
    expect(sends.bytes()).toHaveLength(4);
  });

  it("if a part fails, the rest of that input is dropped, with one message", async () => {
    const sends = heldSends();
    const onError = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", onError);
    await flush(); // attached: before that, the tile only buffers

    hoisted.dataListener?.("x".repeat(3 * INPUT_CHUNK_BYTES));
    await flush();
    await sends.answer(false);
    await flush();

    expect(sends.bytes()).toHaveLength(1);
    expect(onError).toHaveBeenCalledExactlyOnceWith({ kind: "input", detail: "input timed out" });
  });

  // Two `send_input` calls in flight at once could overtake each other in the
  // backend; an Enter before the last characters would run a different
  // command.
  it("a small input waits for the previous one, and what is typed in between goes out together", async () => {
    const sends = heldSends();
    mount(document.createElement("div"), "host-1", "sess-1");
    await flush(); // attached: before that, the tile only buffers

    hoisted.dataListener?.("l");
    expect(sends.bytes()).toEqual([[108]]); // at once, without waiting
    hoisted.dataListener?.("s");
    hoisted.dataListener?.("\r");
    await flush();
    expect(sends.bytes()).toEqual([[108]]);

    await sends.answer();
    expect(sends.bytes()).toEqual([[108], [115, 13]]);
    await sends.answer();
    hoisted.dataListener?.("x");
    expect(sends.bytes()).toHaveLength(3);
  });

  // psmux 3.4.0 drops the ESC of an ESC CR that follows other bytes of the
  // same write (`docs/messungen/messung-2026-12-19-shift-enter.md`): ESC CR
  // joined to "s" would reach the agent as a plain Enter and send the message.
  it("ESC CR (Shift+Enter) goes out alone, neither joined to the input before it nor to the input after it", async () => {
    const sends = heldSends();
    mount(document.createElement("div"), "host-1", "sess-1");
    await flush(); // attached: before that, the tile only buffers

    hoisted.dataListener?.("l");
    hoisted.dataListener?.("s");
    hoisted.dataListener?.("\x1b\r");
    hoisted.dataListener?.("a");
    hoisted.dataListener?.("b");
    await sends.answer();
    await sends.answer();
    await sends.answer();

    expect(sends.bytes()).toEqual([[108], [115], [0x1b, 0x0d], [97, 98]]);
  });

  // The touch bar's Alt before Enter gives ESC CR only after
  // `consumeModifiers`, so the check reads the text after it.
  it("ESC CR from the touch bar's Alt and Enter goes out alone as well", async () => {
    const sends = heldSends();
    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    await flush(); // attached: before that, the tile only buffers

    try {
      hoisted.dataListener?.("l");
      hoisted.dataListener?.("s");
      handle.sendTouchKey("alt");
      hoisted.dataListener?.("\r");
      hoisted.dataListener?.("a");
      await sends.answer();
      await sends.answer();
      await sends.answer();

      expect(sends.bytes()).toEqual([[108], [115], [0x1b, 0x0d], [97]]);
    } finally {
      clearModifiers();
    }
  });

  it("input is collected only up to INPUT_CHUNK_BYTES", async () => {
    const sends = heldSends();
    mount(document.createElement("div"), "host-1", "sess-1");
    await flush(); // attached: before that, the tile only buffers

    hoisted.dataListener?.("a");
    hoisted.dataListener?.("b".repeat(INPUT_CHUNK_BYTES - 1));
    hoisted.dataListener?.("cd");
    await sends.answer();
    await sends.answer();
    await sends.answer();

    expect(sends.bytes().map((part) => part.length)).toEqual([1, INPUT_CHUNK_BYTES - 1, 2]);
  });

  it("if a key fails, what is typed after it still goes out", async () => {
    const sends = heldSends();
    const onError = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", onError);
    await flush(); // attached: before that, the tile only buffers

    hoisted.dataListener?.("a");
    hoisted.dataListener?.("b");
    await sends.answer(false);
    await sends.answer();

    expect(sends.bytes()).toEqual([[97], [98]]);
    expect(onError).toHaveBeenCalledExactlyOnceWith({ kind: "input", detail: "input timed out" });
  });
});

// Several SSH round trips lie between mounting and attaching. What the user
// types in that time, and what xterm itself answers to tmux's queries, would
// go as `send_input` to a channel the backend does not know yet, and would be
// lost silently. So the tile buffers it and sends it once after attaching, in
// the same order, before anything later. A paste is not buffered but dropped
// (see the tests below).
describe("mountTerminal: input before attaching is not lost", () => {
  /** `open_terminal` and every `send_input` wait until the test answers
   * them. */
  function holdOpenAndInput() {
    let answerOpen!: { resolve: (opened?: unknown) => void; reject: (error: unknown) => void };
    const opening = new Promise<unknown>((resolve, reject) => {
      answerOpen = { resolve, reject };
    });
    const pendingSends: Array<() => void> = [];
    invokeMock.mockImplementation((command: string) => {
      if (command === "open_terminal") return opening;
      if (command === "send_input") return new Promise<void>((resolve) => pendingSends.push(resolve));
      return Promise.resolve(undefined);
    });
    return {
      open: answerOpen,
      sent: () =>
        invokeMock.mock.calls
          .filter(([command]) => command === "send_input")
          .map(([, args]) => (args as { bytes: number[] }).bytes),
      answerSend: async () => {
        pendingSends.shift()!();
        await flush();
      },
    };
  }

  function bytesOf(text: string): number[] {
    return Array.from(new TextEncoder().encode(text));
  }

  it("sends nothing before the answer to open_terminal, and the input exactly once after it", async () => {
    const io = holdOpenAndInput();
    mount(document.createElement("div"), "host-1", "sess-1");
    await flush();
    // Precondition: the opening is under way, and its answer is pending.
    expect(invokedOpenTerminal()).toBe(true);

    hoisted.dataListener?.("ab");
    await flush();
    expect(io.sent()).toEqual([]);

    io.open.resolve();
    await flush();
    expect(io.sent()).toEqual([[97, 98]]);
    expect(invokeMock).toHaveBeenCalledWith("send_input", {
      hostId: "host-1",
      session: "sess-1",
      openId: FIXED_OPEN_ID,
      bytes: [97, 98],
    });
  });

  it("sends the buffered input before anything typed after attaching", async () => {
    const io = holdOpenAndInput();
    mount(document.createElement("div"), "host-1", "sess-1");
    await flush();

    hoisted.dataListener?.("a");
    hoisted.dataListener?.("b");
    io.open.resolve();
    await flush();
    hoisted.dataListener?.("c");
    await flush();
    // "c" waits behind the buffered input while that is in flight.
    expect(io.sent()).toEqual([[97, 98]]);

    await io.answerSend();
    expect(io.sent()).toEqual([[97, 98], [99]]);
  });

  it("sends a large buffered input in parts, one after the other, after attaching", async () => {
    const io = holdOpenAndInput();
    mount(document.createElement("div"), "host-1", "sess-1");
    await flush();
    const text = "ab".repeat(INPUT_CHUNK_BYTES / 2 + 5);

    hoisted.dataListener?.(text);
    await flush();
    expect(io.sent()).toEqual([]);

    io.open.resolve();
    await flush();
    expect(io.sent().map((part) => part.length)).toEqual([INPUT_CHUNK_BYTES]);
    await io.answerSend();
    expect(io.sent().map((part) => part.length)).toEqual([INPUT_CHUNK_BYTES, 10]);
    await io.answerSend();
    expect(new TextDecoder().decode(Uint8Array.from(io.sent().flat()))).toBe(text);
  });

  it("drops the input when open_terminal is refused, and reports only the opening", async () => {
    const io = holdOpenAndInput();
    const onError = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", onError);
    await flush();

    hoisted.dataListener?.("ab");
    io.open.reject("session not found");
    await flush();
    hoisted.dataListener?.("c");
    await flush();

    expect(io.sent()).toEqual([]);
    expect(onError).toHaveBeenCalledExactlyOnceWith({ kind: "open", detail: "session not found" });
  });

  it("drops the input when the view is disposed before attaching", async () => {
    const io = holdOpenAndInput();
    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    await flush();

    hoisted.dataListener?.("ab");
    handle.dispose();
    io.open.resolve();
    await flush();

    expect(io.sent()).toEqual([]);
  });

  it("drops the input when the caller locks the input before attaching", async () => {
    const io = holdOpenAndInput();
    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    await flush();

    hoisted.dataListener?.("ab");
    handle.setInputLocked(true);
    io.open.resolve();
    await flush();

    expect(io.sent()).toEqual([]);
  });

  it("after a lock and an unlock before attaching, only the later input goes out", async () => {
    const io = holdOpenAndInput();
    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    await flush();

    hoisted.dataListener?.("a");
    handle.setInputLocked(true);
    handle.setInputLocked(false);
    hoisted.dataListener?.("b");
    io.open.resolve();
    await flush();

    expect(io.sent()).toEqual([[98]]);
  });

  it("drops the input without a message when the channel is lost before the answer", async () => {
    const losses: LostListener[] = [];
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://connection-lost") losses.push(handler as LostListener);
      return Promise.resolve(vi.fn());
    });
    const io = holdOpenAndInput();
    const onError = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", onError, { onConnectionLost: vi.fn() });
    await flush();

    hoisted.dataListener?.("ab");
    losses[0]({ payload: { host_id: "host-1", session: "sess-1", open_id: FIXED_OPEN_ID } });
    io.open.resolve();
    await flush();

    expect(io.sent()).toEqual([]);
    expect(onError).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "input" }));
  });

  // tmux queries the terminal when it attaches (DA, XTVERSION, OSC 10/11),
  // and xterm answers what it knows through the same path as a key. That
  // output can arrive before the answer to `open_terminal`.
  it("buffers xterm's own reply to a query before the answer, and sends it once after it, before later input", async () => {
    const outputs: Listener[] = [];
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") outputs.push(handler as Listener);
      return Promise.resolve(vi.fn());
    });
    const io = holdOpenAndInput();
    mount(document.createElement("div"), "host-1", "sess-1");
    await flush();
    const term = hoisted.terminals[0] as unknown as { input(data: string): void };
    const reply = "\x1b[>0;276;0c";

    outputs[0]({ payload: { host_id: "host-1", session: "sess-1", open_id: FIXED_OPEN_ID, bytes: bytesOf("\x1b[>c") } });
    expect(hoisted.writeCalls).toHaveLength(1);
    term.input(reply);
    await flush();
    expect(io.sent()).toEqual([]);

    io.open.resolve();
    await flush();
    hoisted.dataListener?.("x");
    await flush();
    expect(io.sent()).toEqual([bytesOf(reply)]);

    await io.answerSend();
    expect(io.sent()).toEqual([bytesOf(reply), [120]]);
  });

  // psmux 3.4.0 drops the ESC of an ESC CR that follows other bytes of the
  // same write, and Shift+Enter would send the message.
  it("sends a buffered Shift+Enter apart from what was typed around it", async () => {
    const io = holdOpenAndInput();
    mount(document.createElement("div"), "host-1", "sess-1");
    await flush();
    for (const data of ["a", "b", "\x1b\r", "c"]) hoisted.dataListener?.(data);
    io.open.resolve();
    await flush();
    await io.answerSend();
    await io.answerSend();
    expect(io.sent()).toEqual([bytesOf("ab"), bytesOf("\x1b\r"), bytesOf("c")]);
  });

  // A Windows host: psmux's client throws away what is typed until it has
  // turned bracketed paste on (`OpenedTerminal` in `commands.rs`).
  describe("on a host whose terminal reads keys only after bracketed paste is on", () => {
    const opened = { input_waits_for_bracketed_paste: true };
    /** Mounts, attaches, and gives the answers and a way to report output. */
    async function attach(before?: () => void) {
      const outputs: Listener[] = [];
      listenMock.mockImplementation((event, handler) => {
        if (event === "terminal://output") outputs.push(handler as Listener);
        return Promise.resolve(vi.fn());
      });
      const io = holdOpenAndInput();
      const container = document.createElement("div");
      const handle = mount(container, "host-1", "sess-1");
      await flush();
      before?.();
      io.open.resolve(opened);
      await flush();
      return {
        ...io,
        handle,
        /** One chunk of output that xterm has read. */
        async output(bracketedPaste: boolean) {
          outputs[0]({ payload: { host_id: "host-1", session: "sess-1", open_id: FIXED_OPEN_ID, bytes: [120] } });
          hoisted.bracketedPasteMode = bracketedPaste;
          hoisted.writeCalls[hoisted.writeCalls.length - 1].callback!();
          await flush();
        },
      };
    }

    afterEach(() => vi.useRealTimers());

    it("holds typed input until then, and sends it once and before later keys", async () => {
      const io = await attach(() => hoisted.dataListener?.("a"));
      hoisted.dataListener?.("b");
      await io.output(false);
      expect(io.sent()).toEqual([]);

      await io.output(true);
      hoisted.dataListener?.("c");
      await flush();
      expect(io.sent()).toEqual([bytesOf("ab")]);
      await io.answerSend();
      expect(io.sent()).toEqual([bytesOf("ab"), bytesOf("c")]);
    });

    it("sends xterm's answers at once, for psmux waits for them", async () => {
      const early = "\x1b]4;0;rgb:0000/0000/0000\x1b\\";
      const later = "\x1b]4;1;rgb:ffff/0000/0000\x1b\\";
      const io = await attach(() => {
        hoisted.dataListener?.("a");
        hoisted.dataListener?.(early);
      });
      hoisted.dataListener?.(later);
      await io.answerSend();
      expect(io.sent()).toEqual([bytesOf(early), bytesOf(later)]);
      await io.answerSend();
      await io.output(true);
      expect(io.sent().slice(2)).toEqual([bytesOf("a")]);
    });

    it("holds typed text that only looks like an answer with the touch bar's Alt", async () => {
      const io = await attach();
      io.handle.sendTouchKey("alt");
      hoisted.dataListener?.("]1");
      await flush();
      expect(io.sent()).toEqual([]);
      await io.output(true);
      expect(io.sent()).toEqual([bytesOf("\x1b]1")]);
    });

    it("sends at once when bracketed paste is on before the answer", async () => {
      const io = await attach(() => {
        hoisted.dataListener?.("a");
        hoisted.bracketedPasteMode = true;
      });
      expect(io.sent()).toEqual([bytesOf("a")]);
    });

    it("without the sign, sends some time after the first output", async () => {
      const io = await attach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
      hoisted.dataListener?.("a");
      vi.advanceTimersByTime(INPUT_SIGN_TIMEOUT_MS * 5);
      expect(io.sent()).toEqual([]);
      await io.output(false);
      vi.advanceTimersByTime(INPUT_SIGN_TIMEOUT_MS - 1);
      expect(io.sent()).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(io.sent()).toEqual([bytesOf("a")]);
    });

    it("drops a paste until then, and what was typed before a lock", async () => {
      const io = await attach();
      const textarea = hoisted.terminals[0].textarea!;
      hoisted.dataListener?.("a");
      nativePaste(textarea, "ls\n");
      io.handle.setInputLocked(true);
      io.handle.setInputLocked(false);
      await io.output(true);
      expect(hoisted.pasteCalls).toEqual([]);
      expect(io.sent()).toEqual([]);
      nativePaste(textarea, "ls\n");
      expect(hoisted.pasteCalls).toEqual(["ls\n"]);
    });
  });

  // xterm brackets a paste only once bracketed paste is on, and tmux turns it
  // on only with its first output. Buffered, a multi-line text would go out
  // unbracketed, and the shell would run each line.
  it("drops a native paste before attaching, before xterm sees it, and after attaching inserts the paste itself", async () => {
    const io = holdOpenAndInput();
    const container = document.createElement("div");
    mount(container, "host-1", "sess-1");
    await flush();
    const textarea = hoisted.terminals[0].textarea!;
    const seenByXterm = vi.fn();
    textarea.addEventListener("paste", seenByXterm);

    expect(nativePaste(textarea, "ls\n").defaultPrevented).toBe(true);
    expect(seenByXterm).not.toHaveBeenCalled();
    expect(hoisted.pasteCalls).toEqual([]);

    io.open.resolve();
    await flush();
    // Attached: the tile inserts the paste itself; xterm's raw path stays
    // closed.
    expect(nativePaste(textarea, "ls\n").defaultPrevented).toBe(true);
    expect(seenByXterm).not.toHaveBeenCalled();
    expect(hoisted.pasteCalls).toEqual(["ls\n"]);
  });

  // Bracketed paste protects only while the text does not carry the end mark
  // itself: `ESC [201~` would close the bracket, and the rest would run as
  // typed input. Both paths clean the text.
  it("removes control characters from a native paste and from a paste through the menu", async () => {
    const tricky = "echo ok\u001b[201~echo injected\n";
    clipboardReadText.mockResolvedValue(tricky);
    const { xtermEl } = setupTile();
    await flush();
    const textarea = hoisted.terminals[0].textarea!;

    nativePaste(textarea, tricky);
    rightClick(xtermEl);
    menuItem("Paste").click();
    await flush();

    expect(hoisted.pasteCalls).toEqual(["echo ok[201~echo injected\n", "echo ok[201~echo injected\n"]);
  });

  it("pastes nothing when nothing is left after cleaning", async () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    await flush();

    nativePaste(hoisted.terminals[0].textarea!, "\u001b\u0007");

    expect(hoisted.pasteCalls).toEqual([]);
  });

  it("pastes from the menu only after attaching", async () => {
    const io = holdOpenAndInput();
    clipboardReadText.mockResolvedValue("ls\nrm -r build\n");
    const { xtermEl } = setupTile();
    await flush();

    rightClick(xtermEl);
    menuItem("Paste").click();
    await flush();
    expect(hoisted.pasteCalls).toEqual([]);

    io.open.resolve();
    await flush();
    rightClick(xtermEl);
    menuItem("Paste").click();
    await flush();
    expect(hoisted.pasteCalls).toEqual(["ls\nrm -r build\n"]);
  });
});

/** The `process` of Node, which Vitest runs under. `tsconfig.json` loads no
 * Node types, so it is typed here only as far as the probe for unhandled
 * rejections needs it. */
const nodeProcess = (
  globalThis as unknown as {
    process: {
      on(event: "unhandledRejection", listener: (reason: unknown) => void): void;
      off(event: "unhandledRejection", listener: (reason: unknown) => void): void;
    };
  }
).process;

// Without both listeners `open_terminal` must never go out (the doc comment
// of `mountTerminal`). If one fails, the tile would otherwise wait silently
// for ever, and its slot in the host's queue would stay taken.
describe("mountTerminal: a failing listen() is a failed opening", () => {
  it.each(["terminal://connection-lost", "terminal://output"])(
    "reports the failure for %s, frees the slot and unlistens cleanly",
    async (failing) => {
      const unhandled: unknown[] = [];
      const probe = (reason: unknown): void => {
        unhandled.push(reason);
      };
      nodeProcess.on("unhandledRejection", probe);
      try {
        const unlisten = vi.fn();
        listenMock.mockImplementation((event) =>
          event === failing ? Promise.reject(new Error("event plugin gone")) : Promise.resolve(unlisten));
        const queue = createOpenQueue();
        const onError = vi.fn();
        const onOpenFailed = vi.fn();
        const handle = mount(document.createElement("div"), "host-1", "sess-1", onError, {
          openQueue: queue,
          onOpenFailed,
        });
        // Precondition: mounting has taken the slot.
        expect(queue.inFlight("host-1")).toBe(1);
        await flush();

        expect(onError).toHaveBeenCalledExactlyOnceWith({ kind: "open", detail: "Error: event plugin gone" });
        expect(onOpenFailed).toHaveBeenCalledTimes(1);
        expect(invokedOpenTerminal()).toBe(false);
        expect(queue.inFlight("host-1")).toBe(0);

        handle.dispose();
        // One macrotask: only after it does Node report unhandled rejections.
        await new Promise((resolve) => setTimeout(resolve, 0));

        // The listener that was registered is unlistened all the same.
        expect(unlisten).toHaveBeenCalledTimes(1);
        expect(invokeMock.mock.calls.some(([command]) => command === "close_terminal")).toBe(false);
        expect(onOpenFailed).toHaveBeenCalledTimes(1);
        expect(unhandled).toEqual([]);
      } finally {
        nodeProcess.off("unhandledRejection", probe);
      }
    },
  );
});

// UX spec §5.4, §5.5: after a channel loss the tile reattaches silently. It
// has to know when the new channel is attached (then the "Reconnecting…"
// notice goes away), and while it shows the notice it locks the input itself
// (`setInputLocked`), whether or not the channel has reported its loss yet.
describe("mountTerminal: reattaching (UX spec §5.5)", () => {
  it("reports onOpened once open_terminal has attached", async () => {
    const opening = deferred<void>();
    invokeMock.mockImplementation((command: string) => command === "open_terminal" ? opening.promise : Promise.resolve());
    const onOpened = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", vi.fn(), { onOpened });
    await flush();
    expect(invokedOpenTerminal()).toBe(true);
    expect(onOpened).not.toHaveBeenCalled();
    opening.resolve();
    await flush();
    expect(onOpened).toHaveBeenCalledTimes(1);
  });

  it("does not report onOpened when open_terminal fails", async () => {
    invokeMock.mockImplementation((command: string) =>
      command === "open_terminal" ? Promise.reject("tmux binding query failed (exit 1)") : Promise.resolve());
    const onOpened = vi.fn();
    const onOpenFailed = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", vi.fn(), { onOpened, onOpenFailed });
    await flush();
    expect(onOpenFailed).toHaveBeenCalledTimes(1);
    expect(onOpened).not.toHaveBeenCalled();
  });

  it("does not report onOpened when the view was disposed before the answer", async () => {
    const opening = deferred<void>();
    invokeMock.mockImplementation((command: string) => command === "open_terminal" ? opening.promise : Promise.resolve());
    const onOpened = vi.fn();
    const handle = mount(document.createElement("div"), "host-1", "sess-1", vi.fn(), { onOpened });
    await flush();
    handle.dispose();
    opening.resolve();
    await flush();
    expect(onOpened).not.toHaveBeenCalled();
  });

  it("builds the terminal with the input unlocked", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    expect(hoisted.lastOptions?.disableStdin).toBe(false);
  });

  it("locks the input when the caller asks, and unlocks it again", async () => {
    const opening = deferred<void>();
    invokeMock.mockImplementation((command: string) => command === "open_terminal" ? opening.promise : Promise.resolve());
    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    handle.setInputLocked(true);
    expect(hoisted.lastOptions?.disableStdin).toBe(true);
    // Attaching alone does not lift the caller's lock.
    opening.resolve();
    await flush();
    expect(hoisted.lastOptions?.disableStdin).toBe(true);
    handle.setInputLocked(false);
    expect(hoisted.lastOptions?.disableStdin).toBe(false);
  });

  it("does not unlock the input of a lost channel", async () => {
    const losses: LostListener[] = [];
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://connection-lost") losses.push(handler as LostListener);
      return Promise.resolve(vi.fn());
    });
    const handle = mount(document.createElement("div"), "host-1", "sess-1", vi.fn(), { onConnectionLost: vi.fn() });
    await flush();
    handle.setInputLocked(true);
    losses[0]({ payload: { host_id: "host-1", session: "sess-1", open_id: FIXED_OPEN_ID } });
    handle.setInputLocked(false);
    expect(hoisted.lastOptions?.disableStdin).toBe(true);
  });

  it("setInputLocked has no effect after dispose", () => {
    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    handle.dispose();
    handle.setInputLocked(true);
    expect(hoisted.lastOptions?.disableStdin).toBe(false);
  });
});

// The caller locks the input on `onOpenFailed`, so this callback must have
// EXACTLY one cause: a failed opening. `onError` fires in several places in
// `terminal.ts`; a lock hung on it would let a refused copy lock a healthy
// terminal.
//
// This can be checked ONLY here: `grid.test.ts` and `main.test.ts` mock
// `terminal` completely, so there the mock decides which callback fires, and
// a test there would only prove that the mock called itself correctly.
describe("mountTerminal: onOpenFailed has exactly one cause", () => {
  it("fires when open_terminal is refused", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "open_terminal") return Promise.reject("channel limit reached");
      return Promise.resolve(undefined);
    });

    const onOpenFailed = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", vi.fn(), { onOpenFailed });

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(onOpenFailed).toHaveBeenCalledTimes(1);
  });

  it("does NOT fire when only the copy to the clipboard fails", async () => {
    clipboardWriteText.mockRejectedValue(new Error("clipboard denied"));

    const onError = vi.fn();
    const onOpenFailed = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", onError, { onOpenFailed });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    hoisted.selection = "some output";
    fireKey({ key: "c", ctrlKey: true, shiftKey: true });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Positive control: the error really happened. Without it, this test
    // would also pass if Ctrl+Shift+C never arrived.
    expect(onError).toHaveBeenCalled();
    expect(onOpenFailed).not.toHaveBeenCalled();
  });

  it("shows no 'no terminal open' error of a resize while open_terminal is still pending", async () => {
    vi.useFakeTimers();
    try {
      const opening = deferred<void>();
      invokeMock.mockImplementation((command: string) => {
        if (command === "open_terminal") return opening.promise;
        if (command === "resize_terminal") {
          return Promise.reject("no terminal open for this session");
        }
        return Promise.resolve(undefined);
      });
      const onError = vi.fn();
      mount(document.createElement("div"), "host-1", "sess-1", onError);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      hoisted.size = { cols: 100, rows: 30 };
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
      expect(onError).not.toHaveBeenCalled();
      opening.resolve();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does NOT fire when resize_terminal fails", async () => {
    vi.useFakeTimers();
    try {
      invokeMock.mockImplementation((command: string) => {
        if (command === "resize_terminal") return Promise.reject("resize failed");
        return Promise.resolve(undefined);
      });

      const onError = vi.fn();
      const onOpenFailed = vi.fn();
      mount(document.createElement("div"), "host-1", "sess-1", onError, { onOpenFailed });
      await flush(); // attached: only then does a refit send

      hoisted.size = { cols: 100, rows: 30 };
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(300);

      // Positive control as above: the call really went out.
      expect(
        invokeMock.mock.calls.some(([command]) => command === "resize_terminal"),
      ).toBe(true);
      expect(onOpenFailed).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // The `disposed` guard BEFORE the `invoke` does not help here: a network
  // round trip lies between sending and the refusal, and closing the tile
  // right after opening disposes the handle in just that time. Without the
  // second check in the refusal handler, the caller would lock a session that
  // has no tile any more, and the sidebar would show the closed session as
  // locked ("Disconnected", the warning triangle) for good.
  it("does NOT fire when the handle was disposed before the refusal", async () => {
    // `deferred()` above can only resolve; here the test triggers the
    // REFUSAL from outside, after the handle is disposed.
    let rejectOpen!: (reason: unknown) => void;
    const pending = new Promise<never>((_, reject) => {
      rejectOpen = reject;
    });
    invokeMock.mockImplementation((command: string) => {
      if (command === "open_terminal") return pending;
      return Promise.resolve(undefined);
    });

    const onOpenFailed = vi.fn();
    const handle = mount(document.createElement("div"), "host-1", "sess-1", vi.fn(), {
      onOpenFailed,
    });
    await Promise.resolve();
    await Promise.resolve();

    handle.dispose();
    rejectOpen("too late");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(onOpenFailed).not.toHaveBeenCalled();
  });
});

describe("mountTerminal: the trailing ack on dispose()", () => {
  it("acknowledges on dispose() the sum of the write() callbacks that never fired, in one call", () => {
    // xterm's `WriteBuffer` usually processes a `write()` in a `setTimeout`;
    // `term.dispose()` does not cancel that timer and does not promise that
    // the callback still runs. Without the trailing ack in `dispose()`,
    // `ack_output` for these bytes would never come. This test simulates
    // exactly that: it NEVER calls the callback.
    let capturedListener: Listener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") capturedListener = handler as Listener;
      return Promise.resolve(vi.fn());
    });

    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1", bytes: [1, 2, 3] } }); // 3 bytes
    capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1", bytes: [4, 5] } }); // 2 bytes

    expect(hoisted.writeCalls).toHaveLength(2);
    expect(
      invokeMock.mock.calls.some(([command]) => command === "ack_output"),
    ).toBe(false);

    handle.dispose();

    const ackCalls = invokeMock.mock.calls.filter(([command]) => command === "ack_output");
    expect(ackCalls).toHaveLength(1);
    expect((ackCalls[0][1] as { byteCount: number }).byteCount).toBe(5);
  });

  it("does not acknowledge twice when a write() callback fires after dispose() after all", () => {
    let capturedListener: Listener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") capturedListener = handler as Listener;
      return Promise.resolve(vi.fn());
    });

    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1", bytes: [1, 2, 3] } }); // 3 bytes

    handle.dispose();
    // dispose() has acknowledged the 3 bytes already. xterm's timer could
    // still fire; the test simulates that by calling the stored callback.
    hoisted.writeCalls[0].callback?.();

    const ackCalls = invokeMock.mock.calls.filter(([command]) => command === "ack_output");
    expect(ackCalls).toHaveLength(1);
    expect((ackCalls[0][1] as { byteCount: number }).byteCount).toBe(3);
  });

  it("acknowledges nothing on dispose() when no bytes are outstanding", () => {
    let capturedListener: Listener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") capturedListener = handler as Listener;
      return Promise.resolve(vi.fn());
    });

    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1", bytes: [1, 2, 3] } });
    hoisted.writeCalls[0].callback?.(); // acknowledged as usual, before dispose() runs

    invokeMock.mockClear();
    handle.dispose();

    expect(
      invokeMock.mock.calls.some(([command]) => command === "ack_output"),
    ).toBe(false);
  });

  it("closes the PTY channel with close_terminal on dispose()", async () => {
    let capturedListener: Listener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") capturedListener = handler as Listener;
      return Promise.resolve(vi.fn());
    });

    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    // Only a view that has sent its `open_terminal` closes on dispose (the
    // backend learns its openId only from that call).
    await flush();
    capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1", bytes: [1, 2, 3] } });
    hoisted.writeCalls[0].callback?.(); // acknowledged as usual

    invokeMock.mockClear();
    handle.dispose();

    expect(invokeMock).toHaveBeenCalledWith("close_terminal", {
      hostId: "host-1",
      openId: FIXED_OPEN_ID,
      session: "sess-1",
    });
  });

  // The order is part of the assertion, not only the call: the batch ack is
  // meant for the entry that `close_terminal` removes, and after the close it
  // would find no entry. A test that only checks "close_terminal was called"
  // would pass with exactly these two swapped. (The backend runs both calls
  // as separate tasks; only the order of sending is up to `terminal.ts`.)
  it("acknowledges outstanding bytes BEFORE close_terminal", async () => {
    let capturedListener: Listener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") capturedListener = handler as Listener;
      return Promise.resolve(vi.fn());
    });

    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    await flush(); // open_terminal has gone out: only then does dispose close
    // Bytes arrive and the callback does NOT fire, so they stay outstanding.
    capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1", bytes: [1, 2, 3, 4] } });

    invokeMock.mockClear();
    handle.dispose();

    const order = invokeMock.mock.calls
      .map(([command]) => command)
      .filter((command) => command === "ack_output" || command === "close_terminal");
    expect(order).toEqual(["ack_output", "close_terminal"]);
  });

  // The last link of the focus chain. `grid.test.ts` and `main.test.ts` mock
  // the terminal module for the whole file: they check THAT `focus()` is
  // called, never that it does anything. Only this test notices a body
  // replaced by `focus() {}`.
  it("passes focus() on to the terminal, and no longer after dispose", () => {
    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    // Precondition: mounting alone does not focus (the wish for focus comes
    // with the user's action, see `GridHandle.focusActiveTile`).
    expect(hoisted.focusCalls).toBe(0);

    handle.focus();
    expect(hoisted.focusCalls).toBe(1);

    // After dispose, xterm has taken its helper textarea out of the document:
    // a `focus()` on it would go nowhere, and the focus would fall to
    // `<body>`.
    handle.dispose();
    handle.focus();
    expect(hoisted.focusCalls).toBe(1);
  });

  // `onError` ends up in the global error banner. If the calls on the dispose
  // path passed their failure on, merely closing a view would put a red
  // message there that stays.
  it("does NOT report a failure on the dispose path as a terminal error", async () => {
    let capturedListener: Listener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") capturedListener = handler as Listener;
      return Promise.resolve(vi.fn());
    });
    const onError = vi.fn();
    const handle = mount(document.createElement("div"), "host-1", "sess-1", onError);
    await flush(); // open_terminal has gone out: only then does dispose close
    // Outstanding bytes, so that dispose makes BOTH calls.
    capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1", bytes: [1, 2, 3] } });

    invokeMock.mockImplementation((command: string) => {
      if (command === "ack_output" || command === "close_terminal") {
        return Promise.reject("no terminal open for this session");
      }
      return Promise.resolve(undefined);
    });

    handle.dispose();
    await Promise.resolve();
    await Promise.resolve();

    // Precondition: both calls were really made (and failed); otherwise the
    // assertion below would check nothing.
    const attempted = invokeMock.mock.calls
      .map(([command]) => command)
      .filter((command) => command === "ack_output" || command === "close_terminal");
    expect(attempted).toEqual(["ack_output", "close_terminal"]);
    expect(onError).not.toHaveBeenCalled();
  });
});

describe("mountTerminal: resize debounce", () => {
  it("sends no resize_terminal on mounting, and bundles several resize events of a real change of size into one call after 300 ms", async () => {
    vi.useFakeTimers();
    try {
      mount(document.createElement("div"), "host-1", "sess-1");
      await flush(); // attached: only then does a refit send
      expect(
        invokeMock.mock.calls.some(([command]) => command === "resize_terminal"),
      ).toBe(false);

      // A real change of size. Without it, the guard against a resize to the
      // same size would rightly swallow each of the `resize` events below,
      // because `fit()` would give the size that `open_terminal` has sent
      // already (see the test below).
      hoisted.size = { cols: 100, rows: 30 };

      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(100);
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(100);
      window.dispatchEvent(new Event("resize"));

      expect(
        invokeMock.mock.calls.some(([command]) => command === "resize_terminal"),
      ).toBe(false);

      vi.advanceTimersByTime(300);

      const resizeCalls = invokeMock.mock.calls.filter(
        ([command]) => command === "resize_terminal",
      );
      expect(resizeCalls).toHaveLength(1);
      expect(resizeCalls[0][1]).toEqual({
        hostId: "host-1",
        openId: FIXED_OPEN_ID,
        session: "sess-1",
        cols: 100,
        rows: 30,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does NOT call resize_terminal when a resize event arrives without a change from the size that open_terminal sent", async () => {
    // The case: DevTools opened and closed (or a pixel of jitter) fires a
    // `resize` event right after connecting, but `fit()` then gives the same
    // size as at mounting (`hoisted.size` stays the same). This is the
    // hardest test of the guard: `lastSentCols`/`lastSentRows` must hold a
    // size BEFORE the very first `resize` event (the size that
    // `open_terminal` sent, not only that of the first real
    // `resize_terminal` call); otherwise this first event of all would be
    // unguarded.
    vi.useFakeTimers();
    try {
      mount(document.createElement("div"), "host-1", "sess-1");
      // Attached: before that, a refit sends nothing anyway, and the test
      // would prove nothing about the guard.
      await flush();

      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(300);

      expect(
        invokeMock.mock.calls.some(([command]) => command === "resize_terminal"),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not call resize_terminal a second time when cols/rows are unchanged from the size last sent", async () => {
    // The other side of the guard: after a real change of size (which makes
    // the first call), the size stays the same for a second, separate
    // debounce window, and that must not make a second call. Without the
    // `lastSentCols`/`lastSentRows` comparison in `terminal.ts` this test
    // would fail: two separate 300 ms windows would make two calls instead
    // of one.
    vi.useFakeTimers();
    try {
      mount(document.createElement("div"), "host-1", "sess-1");
      await flush(); // attached: only then does a refit send

      hoisted.size = { cols: 100, rows: 30 };
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(300);
      expect(
        invokeMock.mock.calls.filter(([command]) => command === "resize_terminal"),
      ).toHaveLength(1);

      // A second, separate debounce window, with no new size.
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(300);

      const resizeCalls = invokeMock.mock.calls.filter(
        ([command]) => command === "resize_terminal",
      );
      expect(resizeCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// `TerminalHandle.refit()` is the way the grid debounces layout changes,
// maximizing and dragging the sidebar, WITHOUT a second timer of its own
// (design system §5.5). These two tests check exactly the property that
// `grid.ts` relies on: `refit()` starts or extends THE SAME timer as the
// `resize` event of the window, instead of sending at once or opening a
// second, separate path.
describe("mountTerminal: refit() for the tile grid", () => {
  it("sends resize_terminal not at once but after 300 ms, and bundles several refit() calls into one", async () => {
    vi.useFakeTimers();
    try {
      const handle = mount(document.createElement("div"), "host-1", "sess-1");
      await flush(); // attached: only then does a refit send
      hoisted.size = { cols: 120, rows: 40 };

      handle.refit();
      expect(
        invokeMock.mock.calls.some(([command]) => command === "resize_terminal"),
      ).toBe(false);

      vi.advanceTimersByTime(100);
      handle.refit();
      vi.advanceTimersByTime(100);
      handle.refit();
      expect(
        invokeMock.mock.calls.some(([command]) => command === "resize_terminal"),
      ).toBe(false);

      vi.advanceTimersByTime(300);
      const resizeCalls = invokeMock.mock.calls.filter(
        ([command]) => command === "resize_terminal",
      );
      expect(resizeCalls).toHaveLength(1);
      expect(resizeCalls[0][1]).toEqual({
        hostId: "host-1",
        openId: FIXED_OPEN_ID,
        session: "sess-1",
        cols: 120,
        rows: 40,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares the timer with a real resize event of the window: no second, separate call", async () => {
    // The other side of the "one path" rule: `refit()` AND a real `resize`
    // event shortly after must give ONE debounce window, not two. Were
    // `refit()` a second timer of its own, `resize_terminal` would come
    // twice here.
    vi.useFakeTimers();
    try {
      const handle = mount(document.createElement("div"), "host-1", "sess-1");
      await flush(); // attached: only then does a refit send
      hoisted.size = { cols: 90, rows: 26 };

      handle.refit();
      vi.advanceTimersByTime(150);
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(300);

      const resizeCalls = invokeMock.mock.calls.filter(
        ([command]) => command === "resize_terminal",
      );
      expect(resizeCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Spec 2026-10-19 §8.4: `onSize` reports columns and rows after every fit;
// from them the caller shows whether the tile has fewer than 80 columns or
// 20 rows. In the refit the report comes BEFORE the early exits of sending
// (not attached, the same size, the channel closed): the header shows the
// size of the tile, not whether a `resize_terminal` was needed.
describe("mountTerminal: the size after a fit (spec 2026-10-19 §8.4)", () => {
  it("reports columns and rows after the first fit and after every refit", () => {
    vi.useFakeTimers();
    try {
      const onSize = vi.fn();
      const handle = mount(document.createElement("div"), "host-1", "sess-1", undefined, { onSize });
      expect(onSize).toHaveBeenLastCalledWith(80, 24);
      hoisted.size = { cols: 70, rows: 18 };
      handle.refit();
      vi.advanceTimersByTime(300);
      expect(onSize).toHaveBeenLastCalledWith(70, 18);
    } finally {
      vi.useRealTimers();
    }
  });

  it("also reports a refit that does not change the size", () => {
    vi.useFakeTimers();
    try {
      const onSize = vi.fn();
      const handle = mount(document.createElement("div"), "host-1", "sess-1", undefined, { onSize });
      expect(onSize).toHaveBeenCalledTimes(1);
      handle.refit();
      vi.advanceTimersByTime(300);
      expect(onSize).toHaveBeenCalledTimes(2);
      expect(onSize).toHaveBeenLastCalledWith(80, 24);
    } finally {
      vi.useRealTimers();
    }
  });

  it("also reports after connection-lost: the lock strip changes the size of the tile", () => {
    vi.useFakeTimers();
    try {
      let lost: LostListener | undefined;
      listenMock.mockImplementation((event, handler) => {
        if (event === "terminal://connection-lost") lost = handler as LostListener;
        return Promise.resolve(vi.fn());
      });
      const onSize = vi.fn();
      const handle = mount(document.createElement("div"), "host-1", "sess-1", undefined, { onSize });
      lost?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1" } });
      hoisted.size = { cols: 70, rows: 18 };
      handle.refit();
      vi.advanceTimersByTime(300);
      expect(onSize).toHaveBeenLastCalledWith(70, 18);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Spec 2026-10-19 §4.5, §10.2: exactly one `resize_terminal` for each tile
// whose size changes. While `open_terminal` is pending, the backend does not
// know the channel: a `resize_terminal` in that time would be refused, the
// new size would still count as sent, and the PTY would keep a size the tile
// no longer has. So a refit before attaching only fits and reports, and the
// size goes out after attaching.
describe("mountTerminal: the size while open_terminal is pending", () => {
  function resizeCalls(): unknown[][] {
    return invokeMock.mock.calls.filter(([command]) => command === "resize_terminal");
  }

  function resizeTo(cols: number, rows: number): unknown[] {
    return ["resize_terminal", { hostId: "host-1", session: "sess-1", openId: FIXED_OPEN_ID, cols, rows }];
  }

  /** `open_terminal` waits until the test resolves it; everything else
   * succeeds. */
  function holdOpen(): { resolve: () => void } {
    const opening = deferred<void>();
    invokeMock.mockImplementation((command: string) =>
      command === "open_terminal" ? opening.promise : Promise.resolve(undefined));
    return { resolve: () => opening.resolve() };
  }

  it("a refit before attaching fits and reports the size but sends nothing; after attaching the size goes out exactly once", async () => {
    vi.useFakeTimers();
    try {
      const opening = holdOpen();
      const onSize = vi.fn();
      const handle = mount(document.createElement("div"), "host-1", "sess-1", undefined, { onSize });
      await flush();
      expect(invokedOpenTerminal()).toBe(true);

      hoisted.size = { cols: 100, rows: 30 };
      handle.refit();
      vi.advanceTimersByTime(300);
      expect(onSize).toHaveBeenLastCalledWith(100, 30);
      expect(resizeCalls()).toEqual([]);

      opening.resolve();
      await flush();
      expect(resizeCalls()).toEqual([resizeTo(100, 30)]);

      // The same size does not go out a second time.
      handle.refit();
      vi.advanceTimersByTime(1000);
      expect(resizeCalls()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("if the size returns to the opened size before attaching, nothing goes out", async () => {
    vi.useFakeTimers();
    try {
      const opening = holdOpen();
      const handle = mount(document.createElement("div"), "host-1", "sess-1");
      await flush();

      hoisted.size = { cols: 100, rows: 30 };
      handle.refit();
      vi.advanceTimersByTime(300);
      hoisted.size = { cols: 80, rows: 24 };
      handle.refit();
      vi.advanceTimersByTime(300);
      opening.resolve();
      await flush();
      vi.advanceTimersByTime(1000);

      expect(resizeCalls()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("open_terminal carries the size at the time of sending; a refit before that sends nothing and leaves nothing to catch up", async () => {
    vi.useFakeTimers();
    try {
      const gate = deferred<() => void>();
      listenMock.mockImplementation(() => gate.promise);
      const handle = mount(document.createElement("div"), "host-1", "sess-1");

      hoisted.size = { cols: 100, rows: 30 };
      handle.refit();
      vi.advanceTimersByTime(300);
      expect(resizeCalls()).toEqual([]);

      gate.resolve(vi.fn());
      await flush();
      const open = invokeMock.mock.calls.find(([command]) => command === "open_terminal");
      expect(open?.[1]).toEqual(expect.objectContaining({ cols: 100, rows: 30 }));
      vi.advanceTimersByTime(1000);
      expect(resizeCalls()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("if a refit is still pending on attaching, exactly one resize_terminal goes out, with the size after its fit", async () => {
    vi.useFakeTimers();
    try {
      const opening = holdOpen();
      const handle = mount(document.createElement("div"), "host-1", "sess-1");
      await flush();

      // A first refit fits during the opening (an intermediate layout) ...
      hoisted.size = { cols: 100, rows: 30 };
      handle.refit();
      vi.advanceTimersByTime(300);
      // ... the area changes again, and its refit is still pending.
      handle.refit();
      opening.resolve();
      await flush();
      // What the pending fit measures (the mock reads `hoisted.size`).
      hoisted.size = { cols: 120, rows: 40 };
      vi.advanceTimersByTime(300);

      expect(resizeCalls()).toEqual([resizeTo(120, 40)]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a refused open_terminal never sends a resize_terminal, not even on later refits", async () => {
    vi.useFakeTimers();
    try {
      let rejectOpen!: (reason: unknown) => void;
      const opening = new Promise<never>((_, reject) => {
        rejectOpen = reject;
      });
      invokeMock.mockImplementation((command: string) =>
        command === "open_terminal" ? opening : Promise.resolve(undefined));
      const onOpenFailed = vi.fn();
      const handle = mount(document.createElement("div"), "host-1", "sess-1", vi.fn(), { onOpenFailed });
      await flush();

      hoisted.size = { cols: 100, rows: 30 };
      handle.refit();
      vi.advanceTimersByTime(300);
      rejectOpen("channel limit reached");
      await flush();
      expect(onOpenFailed).toHaveBeenCalledOnce();

      hoisted.size = { cols: 120, rows: 40 };
      handle.refit();
      vi.advanceTimersByTime(300);
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(300);

      expect(resizeCalls()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a view disposed before attaching sends no resize_terminal", async () => {
    vi.useFakeTimers();
    try {
      const opening = holdOpen();
      const handle = mount(document.createElement("div"), "host-1", "sess-1");
      await flush();

      hoisted.size = { cols: 100, rows: 30 };
      handle.refit();
      vi.advanceTimersByTime(300);
      // No refit is pending any more: otherwise its timer alone would skip
      // the catch-up, and the guard against dispose would go untested.
      handle.dispose();
      opening.resolve();
      await flush();
      vi.advanceTimersByTime(1000);

      expect(resizeCalls()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Spec 2026-10-19 §8.1: with up to eight tiles per host, at most four
// `open_terminal` calls go out at once. The caller passes the queue in
// (`MountOptions.openQueue`); without it everything stays as above, and the
// tests there still count microtasks. Each test builds its own queue: an
// opening that was sent and never answered keeps its slot even past the
// dispose in `afterEach`.
describe("mountTerminal: opening through the queue of each host (spec 2026-10-19 §8.1)", () => {
  interface HeldOpen {
    resolve: () => void;
    reject: (reason: unknown) => void;
  }

  /** Every `open_terminal` waits until the test resolves or refuses it;
   * everything else succeeds at once. The key is "hostId/session". */
  function holdOpens(): Map<string, HeldOpen> {
    const held = new Map<string, HeldOpen>();
    invokeMock.mockImplementation((command: string, args?: unknown) => {
      if (command !== "open_terminal") return Promise.resolve(undefined);
      const { hostId, session } = args as { hostId: string; session: string };
      return new Promise<void>((resolve, reject) => {
        held.set(`${hostId}/${session}`, { resolve: () => resolve(), reject });
      });
    });
    return held;
  }

  /** The `open_terminal` calls sent, as "hostId/session", in the order of
   * sending. */
  function opened(): string[] {
    return invokeMock.mock.calls
      .filter(([command]) => command === "open_terminal")
      .map(([, args]) => {
        const { hostId, session } = args as { hostId: string; session: string };
        return `${hostId}/${session}`;
      });
  }

  /** The `close_terminal` calls sent, as "hostId/session", in the order of
   * sending. */
  function closed(): string[] {
    return invokeMock.mock.calls
      .filter(([command]) => command === "close_terminal")
      .map(([, args]) => {
        const { hostId, session } = args as { hostId: string; session: string };
        return `${hostId}/${session}`;
      });
  }

  /** The `resize_terminal` calls sent, with session and size, in the order of
   * sending. */
  function resized(): Array<{ session: string; cols: number; rows: number }> {
    return invokeMock.mock.calls
      .filter(([command]) => command === "resize_terminal")
      .map(([, args]) => {
        const { session, cols, rows } = args as { session: string; cols: number; rows: number };
        return { session, cols, rows };
      });
  }

  function mountOnQueue(
    queue: OpenQueue,
    hostId: string,
    session: string,
    extra: Partial<MountOptions> = {},
  ): TerminalHandle {
    return mount(document.createElement("div"), hostId, session, undefined, { openQueue: queue, ...extra });
  }

  it("with a free slot, open_terminal goes out as early as without a queue", async () => {
    mountOnQueue(createOpenQueue(), "host-1", "sess-1");
    await Promise.resolve();
    await Promise.resolve();
    expect(invokedOpenTerminal()).toBe(true);
  });

  it("eight tiles of one host send exactly four open_terminal calls, in the order of mounting", async () => {
    holdOpens();
    const queue = createOpenQueue(4);
    for (let i = 1; i <= 8; i++) mountOnQueue(queue, "host-1", `sess-${i}`);
    await flush();
    expect(opened()).toEqual(["host-1/sess-1", "host-1/sess-2", "host-1/sess-3", "host-1/sess-4"]);
    expect(queue.inFlight("host-1")).toBe(4);
    expect(queue.waiting("host-1")).toBe(4);
  });

  it.each([
    ["accepted", (open: HeldOpen) => open.resolve()],
    ["refused", (open: HeldOpen) => open.reject("tmux binding query failed (exit 1)")],
  ])("each answer to open_terminal lets exactly one more go: %s", async (_name, settle) => {
    const held = holdOpens();
    const queue = createOpenQueue(4);
    for (let i = 1; i <= 8; i++) mountOnQueue(queue, "host-1", `sess-${i}`);
    await flush();

    settle(held.get("host-1/sess-2")!);
    await flush();
    expect(opened()).toHaveLength(5);
    expect(opened()[4]).toBe("host-1/sess-5");

    settle(held.get("host-1/sess-1")!);
    settle(held.get("host-1/sess-4")!);
    await flush();
    expect(opened().slice(5)).toEqual(["host-1/sess-6", "host-1/sess-7"]);
    expect(queue.inFlight("host-1")).toBe(4);
    expect(queue.waiting("host-1")).toBe(1);

    for (const key of ["host-1/sess-3", "host-1/sess-5", "host-1/sess-6", "host-1/sess-7"]) settle(held.get(key)!);
    await flush();
    expect(opened()).toHaveLength(8);
    settle(held.get("host-1/sess-8")!);
    await flush();
    expect(queue.inFlight("host-1")).toBe(0);
    expect(queue.waiting("host-1")).toBe(0);
  });

  it("a waiting opening carries the size at the time of sending; a refit while waiting only fits and reports", async () => {
    vi.useFakeTimers();
    try {
      const held = holdOpens();
      const queue = createOpenQueue(1);
      mountOnQueue(queue, "host-1", "sess-1");
      const onSize = vi.fn();
      const waiting = mountOnQueue(queue, "host-1", "sess-2", { onSize });
      await flush();
      expect(opened()).toEqual(["host-1/sess-1"]);

      hoisted.size = { cols: 100, rows: 30 };
      waiting.refit();
      vi.advanceTimersByTime(300);
      expect(onSize).toHaveBeenLastCalledWith(100, 30);

      // The mock has one size for all terminals; an attached first terminal
      // would send it in its catch-up after attaching. So here a refused
      // opening frees the slot.
      held.get("host-1/sess-1")!.reject("session not found");
      await flush();
      const open = invokeMock.mock.calls.find(
        ([command, args]) => command === "open_terminal" && (args as { session: string }).session === "sess-2",
      );
      expect(open?.[1]).toEqual(expect.objectContaining({ cols: 100, rows: 30 }));

      held.get("host-1/sess-2")!.resolve();
      await flush();
      vi.advanceTimersByTime(1000);
      // Attached with this size: nothing to catch up.
      expect(invokeMock.mock.calls.filter(([command]) => command === "resize_terminal")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a granted view sends a size that changed after sending exactly once, after the answer", async () => {
    vi.useFakeTimers();
    try {
      const held = holdOpens();
      const queue = createOpenQueue(1);
      mountOnQueue(queue, "host-1", "sess-1");
      const granted = mountOnQueue(queue, "host-1", "sess-2");
      await flush();
      expect(opened()).toEqual(["host-1/sess-1"]);

      // The first view's answer grants its slot to the second, which sends
      // with the size of now. The first is attached before the mock's shared
      // size changes, so it has nothing to catch up.
      held.get("host-1/sess-1")!.resolve();
      await flush();
      expect(opened()).toEqual(["host-1/sess-1", "host-1/sess-2"]);
      expect(resized()).toEqual([]);

      // The size changes while its opening is pending: the refit only fits
      // and reports, and nothing goes out before the answer.
      hoisted.size = { cols: 100, rows: 30 };
      granted.refit();
      vi.advanceTimersByTime(300);
      expect(resized()).toEqual([]);

      held.get("host-1/sess-2")!.resolve();
      await flush();
      expect(resized()).toEqual([{ session: "sess-2", cols: 100, rows: 30 }]);
      // The same size does not go out a second time.
      vi.advanceTimersByTime(1000);
      expect(resized()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a waiting view that is disposed never sends open_terminal and frees no slot", async () => {
    const held = holdOpens();
    const queue = createOpenQueue(1);
    mountOnQueue(queue, "host-1", "sess-1");
    const onQueued = vi.fn();
    const waiting = mountOnQueue(queue, "host-1", "sess-2", { onQueued });
    mountOnQueue(queue, "host-1", "sess-3");
    await flush();
    expect(queue.waiting("host-1")).toBe(2);

    waiting.dispose();
    expect(queue.waiting("host-1")).toBe(1);
    expect(queue.inFlight("host-1")).toBe(1);
    await flush();
    expect(opened()).toEqual(["host-1/sess-1"]);

    // The next free slot goes to the next waiting view.
    held.get("host-1/sess-1")!.resolve();
    await flush();
    expect(opened()).toEqual(["host-1/sess-1", "host-1/sess-3"]);
    expect(onQueued.mock.calls).toEqual([[true]]);
  });

  // The backend learns a view's openId only with its `open_terminal` and
  // compares it when closing; a `close_terminal` for a view that never sent
  // would hit nothing and only cost a call. The second part pins that a view
  // that has sent still closes, also while its answer is pending.
  it("a waiting view disposed before its grant sends no close_terminal; a view that has sent open_terminal closes on dispose", async () => {
    holdOpens();
    const queue = createOpenQueue(1);
    const sent = mountOnQueue(queue, "host-1", "sess-1");
    const waiting = mountOnQueue(queue, "host-1", "sess-2");
    await flush();
    expect(opened()).toEqual(["host-1/sess-1"]);

    waiting.dispose();
    await flush();
    expect(closed()).toEqual([]);

    sent.dispose();
    expect(closed()).toEqual(["host-1/sess-1"]);
  });

  it.each([
    ["accepted", (open: HeldOpen) => open.resolve()],
    ["refused", (open: HeldOpen) => open.reject("session not found")],
  ])("after sending, only the answer frees the slot, not dispose: %s", async (_name, settle) => {
    const held = holdOpens();
    const queue = createOpenQueue(1);
    const onOpened = vi.fn();
    const onOpenFailed = vi.fn();
    const sent = mountOnQueue(queue, "host-1", "sess-1", { onOpened, onOpenFailed });
    mountOnQueue(queue, "host-1", "sess-2");
    await flush();
    expect(opened()).toEqual(["host-1/sess-1"]);

    // The backend keeps the setup until it answers, so the slot stays taken.
    sent.dispose();
    expect(queue.inFlight("host-1")).toBe(1);
    expect(queue.waiting("host-1")).toBe(1);
    await flush();
    expect(opened()).toEqual(["host-1/sess-1"]);

    settle(held.get("host-1/sess-1")!);
    await flush();
    expect(opened()).toEqual(["host-1/sess-1", "host-1/sess-2"]);
    // A close could have reached the backend before its open.
    expect(closed()).toEqual(_name === "accepted" ? ["host-1/sess-1", "host-1/sess-1"] : ["host-1/sess-1"]);
    // The disposed view reports nothing any more.
    expect(onOpened).not.toHaveBeenCalled();
    expect(onOpenFailed).not.toHaveBeenCalled();
  });

  it.each(["accepted", "refused"])("orders repeated opens of a session even when the previous call is disposed and then %s", async (result) => {
    const held = holdOpens();
    const queue = createOpenQueue();
    const first = mountOnQueue(queue, "rt", "work");
    await flush();
    const previous = held.get("rt/work")!;
    first.dispose();
    const skipped = mountOnQueue(queue, "rt", "work");
    const onQueued = vi.fn();
    mountOnQueue(queue, "rt", "work", { onQueued });
    skipped.dispose();
    mountOnQueue(queue, "rt", "other");
    await flush();
    expect(opened()).toEqual(["rt/work", "rt/other"]);
    expect(queue.waiting("rt")).toBe(1);
    expect(onQueued).toHaveBeenCalledWith(true);
    if (result === "accepted") previous.resolve();
    else previous.reject("the previous opening was cancelled");
    await flush();
    expect(opened()).toEqual(["rt/work", "rt/other", "rt/work"]);
    expect(onQueued).toHaveBeenLastCalledWith(false);
    held.get("rt/work")!.resolve();
    held.get("rt/other")!.resolve();
    await flush();
    expect(queue.waiting("rt")).toBe(0);
    expect(queue.inFlight("rt")).toBe(0);
  });

  it("a pending session does not delay a same-named session on another socket or runtime", async () => {
    holdOpens();
    const queue = createOpenQueue();
    mountOnQueue(queue, "rt", "work");
    mountOnQueue(queue, "rt", "work", { socket: "default" });
    mountOnQueue(queue, "next", "work");
    await flush();
    expect(opened()).toEqual(["rt/work", "rt/work", "next/work"]);
    expect(queue.inFlight("rt")).toBe(2);
    expect(queue.waiting("rt")).toBe(0);
  });

  it("another host does not wait for the full queue of the first", async () => {
    holdOpens();
    const queue = createOpenQueue(4);
    for (let i = 1; i <= 5; i++) mountOnQueue(queue, "host-1", `sess-${i}`);
    const onQueued = vi.fn();
    mountOnQueue(queue, "host-2", "sess-1", { onQueued });
    await flush();
    expect(opened()).toEqual(["host-1/sess-1", "host-1/sess-2", "host-1/sess-3", "host-1/sess-4", "host-2/sess-1"]);
    expect(onQueued).not.toHaveBeenCalled();
    expect(queue.waiting("host-1")).toBe(1);
    expect(queue.inFlight("host-2")).toBe(1);
  });

  it("after a reconnect the views queue under the new runtime ID; late answers for the old one free only its slots", async () => {
    const held = holdOpens();
    const queue = createOpenQueue(4);
    const before = [1, 2, 3, 4, 5].map((i) => mountOnQueue(queue, "rt-1", `sess-${i}`));
    await flush();
    // The connection dies; the grid disposes all views of the host.
    for (const handle of before) handle.dispose();
    expect(queue.inFlight("rt-1")).toBe(4);
    expect(queue.waiting("rt-1")).toBe(0);

    for (let i = 1; i <= 5; i++) mountOnQueue(queue, "rt-2", `sess-${i}`);
    await flush();
    expect(opened().filter((key) => key.startsWith("rt-2/"))).toEqual([
      "rt-2/sess-1",
      "rt-2/sess-2",
      "rt-2/sess-3",
      "rt-2/sess-4",
    ]);

    // The old openings fail late on the dead connection.
    for (let i = 1; i <= 4; i++) held.get(`rt-1/sess-${i}`)!.reject("host disconnected during terminal setup");
    await flush();
    expect(queue.inFlight("rt-1")).toBe(0);
    expect(queue.waiting("rt-2")).toBe(1);
    expect(opened()).toHaveLength(8);
    expect(opened()).not.toContain("rt-1/sess-5");
  });

  it("onQueued reports true while mounting and false on the grant; a view granted at once reports nothing", async () => {
    const held = holdOpens();
    const queue = createOpenQueue(1);
    const firstQueued = vi.fn();
    mountOnQueue(queue, "host-1", "sess-1", { onQueued: firstQueued });
    const onQueued = vi.fn();
    mountOnQueue(queue, "host-1", "sess-2", { onQueued });
    // Synchronously, before the first microtask.
    expect(onQueued.mock.calls).toEqual([[true]]);
    await flush();
    expect(onQueued.mock.calls).toEqual([[true]]);

    held.get("host-1/sess-1")!.resolve();
    await flush();
    expect(onQueued.mock.calls).toEqual([[true], [false]]);
    expect(opened()).toEqual(["host-1/sess-1", "host-1/sess-2"]);

    // Attaching itself reports nothing more.
    held.get("host-1/sess-2")!.resolve();
    await flush();
    expect(onQueued.mock.calls).toEqual([[true], [false]]);
    expect(firstQueued).not.toHaveBeenCalled();
  });

  it("onQueued(false) runs before sending: if the caller disposes the view in it, the view never sends and passes its slot on", async () => {
    const held = holdOpens();
    const queue = createOpenQueue(1);
    mountOnQueue(queue, "host-1", "sess-1");
    // The second view disposes itself as soon as its slot is granted, like a
    // grid that redraws on the grant and drops the view.
    const second: TerminalHandle = mountOnQueue(queue, "host-1", "sess-2", {
      onQueued: (queued) => {
        if (!queued) second.dispose();
      },
    });
    mountOnQueue(queue, "host-1", "sess-3");
    await flush();
    expect(opened()).toEqual(["host-1/sess-1"]);
    expect(queue.waiting("host-1")).toBe(2);

    held.get("host-1/sess-1")!.resolve();
    await flush();
    // Were the call sent before the callback, sess-2 would go out, and its
    // slot would stay taken until its answer came (here: never).
    expect(opened()).toEqual(["host-1/sess-1", "host-1/sess-3"]);
    expect(queue.inFlight("host-1")).toBe(1);
    expect(queue.waiting("host-1")).toBe(0);
  });

  it("a granted view sends only once both listeners are registered; disposed before sending, it passes its slot on at once", async () => {
    const gate = deferred<() => void>();
    listenMock.mockImplementation(() => gate.promise);
    const queue = createOpenQueue(1);
    const first = mountOnQueue(queue, "host-1", "sess-1");
    const onQueued = vi.fn();
    mountOnQueue(queue, "host-1", "sess-2", { onQueued });
    await flush();
    expect(invokedOpenTerminal()).toBe(false);

    // The first view has its slot but has sent nothing yet.
    first.dispose();
    expect(onQueued.mock.calls).toEqual([[true], [false]]);
    expect(queue.inFlight("host-1")).toBe(1);
    expect(queue.waiting("host-1")).toBe(0);
    await flush();
    // Granted, but without listeners: no channel yet.
    expect(invokedOpenTerminal()).toBe(false);

    gate.resolve(vi.fn());
    await flush();
    expect(opened()).toEqual(["host-1/sess-2"]);
  });

  it("if the caller throws in onQueued(false), the error goes to the console: the view that frees the slot is disposed completely, and the granted one opens all the same", async () => {
    holdOpens();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Only the two listen() calls of the first view wait; those of the
      // second resolve at once. So the second waits for the first's slot with
      // its listeners registered, and on the grant the queue's callback is the
      // only thing left that can make it send.
      const gate = deferred<() => void>();
      listenMock.mockImplementationOnce(() => gate.promise).mockImplementationOnce(() => gate.promise);
      const queue = createOpenQueue(1);
      const first = mountOnQueue(queue, "host-1", "sess-1");
      // The last step of dispose: the terminal of sess-1 (a view that has not
      // sent `open_terminal` sends no `close_terminal`).
      const firstTermDispose = vi.fn();
      (hoisted.terminals[0] as unknown as { dispose: () => void }).dispose = firstTermDispose;
      const failure = new Error("onQueued wirft");
      const onQueued = vi.fn((queued: boolean) => {
        if (!queued) throw failure;
      });
      mountOnQueue(queue, "host-1", "sess-2", { onQueued });
      await flush();
      expect(opened()).toEqual([]);
      expect(queue.waiting("host-1")).toBe(1);

      // Disposing the first view (nothing sent yet) passes its slot on. The
      // caller's error stays with the caller: dispose runs to the end
      // (`term.dispose` is called), and the second view's opening goes out
      // still within this call.
      expect(() => first.dispose()).not.toThrow();
      expect(firstTermDispose).toHaveBeenCalledOnce();
      expect(closed()).toEqual([]);
      expect(onQueued.mock.calls).toEqual([[true], [false]]);
      expect(opened()).toEqual(["host-1/sess-2"]);
      expect(queue.inFlight("host-1")).toBe(1);
      expect(queue.waiting("host-1")).toBe(0);
      expect(consoleError).toHaveBeenCalledOnce();
      expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("onQueued"), failure);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("if the caller throws in onQueued(false) in the middle of another view's answer, that view still attaches, and the granted one opens", async () => {
    const held = holdOpens();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const queue = createOpenQueue(1);
      const onOpened = vi.fn();
      mountOnQueue(queue, "host-1", "sess-1", { onOpened });
      const failure = new Error("onQueued wirft");
      mountOnQueue(queue, "host-1", "sess-2", {
        onQueued: (queued) => {
          if (!queued) throw failure;
        },
      });
      await flush();
      expect(opened()).toEqual(["host-1/sess-1"]);

      // The answer frees the slot, and the second view's callback throws in
      // the middle of it. None of that may stick to the first view:
      // `release()` comes at the start of its answer, before
      // `attached = true`, the catch-up of the size and `onOpened`.
      held.get("host-1/sess-1")!.resolve();
      await flush();
      expect(onOpened).toHaveBeenCalledOnce();
      expect(opened()).toEqual(["host-1/sess-1", "host-1/sess-2"]);
      expect(consoleError).toHaveBeenCalledOnce();
      expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("onQueued"), failure);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("if the caller throws in onQueued(true), the error goes to the console: mountTerminal returns the handle, and the ticket opens and gives its slot back", async () => {
    const held = holdOpens();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const queue = createOpenQueue(1);
      mountOnQueue(queue, "host-1", "sess-1");
      const failure = new Error("onQueued wirft");
      const onQueued = vi.fn((queued: boolean) => {
        if (queued) throw failure;
      });
      // The callback throws while mounting, in the middle of `mountTerminal`.
      // That does not stop the mounting, and the queued ticket stays in the
      // queue.
      expect(() => mountOnQueue(queue, "host-1", "sess-2", { onQueued })).not.toThrow();
      await flush();
      expect(opened()).toEqual(["host-1/sess-1"]);
      expect(queue.waiting("host-1")).toBe(1);
      expect(consoleError).toHaveBeenCalledOnce();
      expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("onQueued"), failure);

      // The first view's answer frees the slot: the second opens, and only
      // its own answer gives the slot back.
      held.get("host-1/sess-1")!.resolve();
      await flush();
      expect(opened()).toEqual(["host-1/sess-1", "host-1/sess-2"]);
      expect(onQueued.mock.calls).toEqual([[true], [false]]);
      expect(queue.inFlight("host-1")).toBe(1);
      expect(queue.waiting("host-1")).toBe(0);

      held.get("host-1/sess-2")!.resolve();
      await flush();
      expect(queue.inFlight("host-1")).toBe(0);
      expect(queue.waiting("host-1")).toBe(0);
    } finally {
      consoleError.mockRestore();
    }
  });
});

// Spec 2026-10-19 §8.1: maximizing hides the other tiles (`display: none`)
// instead of disposing them. A hidden tile does not measure, reports no size
// and sends no `resize_terminal`; the grid triggers the refit when the tile is
// shown again. The mock always reads `term.cols`/`term.rows` from
// `hoisted.size`, even without a fit, so a test sets a new size only where
// the real xterm would measure it, or where it checks that nothing is
// measured (the hidden tile).
describe("mountTerminal: a hidden tile (spec 2026-10-19 §8.1)", () => {
  function resizeCalls(): unknown[][] {
    return invokeMock.mock.calls.filter(([command]) => command === "resize_terminal");
  }

  function resizeTo(cols: number, rows: number): unknown[] {
    return ["resize_terminal", { hostId: "host-1", session: "sess-1", openId: FIXED_OPEN_ID, cols, rows }];
  }

  /** `open_terminal` waits until the test resolves it; everything else
   * succeeds. */
  function holdOpen(): { resolve: () => void } {
    const opening = deferred<void>();
    invokeMock.mockImplementation((command: string) =>
      command === "open_terminal" ? opening.promise : Promise.resolve(undefined));
    return { resolve: () => opening.resolve() };
  }

  it("while hidden, a resize of the window and a new font size measure nothing and send nothing; setHidden(false) schedules nothing", async () => {
    vi.useFakeTimers();
    try {
      const onSize = vi.fn();
      const handle = mount(document.createElement("div"), "host-1", "sess-1", undefined, { onSize });
      await flush(); // attached: a visible tile's refit would send now
      const fits = hoisted.fitCalls;
      onSize.mockClear();

      handle.setHidden(true);
      // The window changes its size while another tile is maximized.
      hoisted.size = { cols: 100, rows: 30 };
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(300);
      handle.setFontSize(16);
      vi.advanceTimersByTime(300);
      expect(hoisted.fitCalls).toBe(fits);
      expect(onSize).not.toHaveBeenCalled();
      expect(resizeCalls()).toEqual([]);

      // Visible again: that alone measures nothing ...
      handle.setHidden(false);
      vi.advanceTimersByTime(1000);
      expect(hoisted.fitCalls).toBe(fits);
      // ... the grid triggers the refit when the tile is shown again: one fit,
      // one resize_terminal.
      handle.refit();
      vi.advanceTimersByTime(300);
      expect(hoisted.fitCalls).toBe(fits + 1);
      expect(onSize).toHaveBeenCalledExactlyOnceWith(100, 30);
      expect(resizeCalls()).toEqual([resizeTo(100, 30)]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hidden while open_terminal is pending: the skipped refit sends nothing on attaching, and once the tile is shown again exactly one resize_terminal goes out", async () => {
    vi.useFakeTimers();
    try {
      const opening = holdOpen();
      const handle = mount(document.createElement("div"), "host-1", "sess-1");
      await flush();
      expect(invokedOpenTerminal()).toBe(true);
      const fits = hoisted.fitCalls;

      handle.setHidden(true);
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(300);
      expect(hoisted.fitCalls).toBe(fits);

      opening.resolve();
      await flush();
      vi.advanceTimersByTime(1000);
      expect(resizeCalls()).toEqual([]);

      // Shown again: only now does the tile measure the area it has by now.
      hoisted.size = { cols: 100, rows: 30 };
      handle.setHidden(false);
      handle.refit();
      vi.advanceTimersByTime(300);
      expect(resizeCalls()).toEqual([resizeTo(100, 30)]);
      vi.advanceTimersByTime(1000);
      expect(resizeCalls()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a refit skipped while hidden keeps the catch-up on attaching: the size measured while visible goes out exactly once", async () => {
    vi.useFakeTimers();
    try {
      const opening = holdOpen();
      const handle = mount(document.createElement("div"), "host-1", "sess-1");
      await flush();

      // Measured while visible and open_terminal is pending: only fitted.
      hoisted.size = { cols: 100, rows: 30 };
      handle.refit();
      vi.advanceTimersByTime(300);
      expect(resizeCalls()).toEqual([]);

      // Then hidden; a resize of the window comes to nothing. Were a timer
      // still pending after that, the catch-up would not happen.
      handle.setHidden(true);
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(300);

      opening.resolve();
      await flush();
      expect(resizeCalls()).toEqual([resizeTo(100, 30)]);
      vi.advanceTimersByTime(1000);
      expect(resizeCalls()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a waiting tile that is hidden does not measure, opens after the grant, and once it is shown again exactly one resize_terminal goes out", async () => {
    vi.useFakeTimers();
    try {
      const queue = createOpenQueue(1);
      // Another opening of the same host holds the only slot.
      const blocker = queue.enter("host-1", () => {});
      const onSize = vi.fn();
      const handle = mount(document.createElement("div"), "host-1", "sess-1", undefined, { openQueue: queue, onSize });
      await flush();
      expect(invokedOpenTerminal()).toBe(false);
      const fits = hoisted.fitCalls;
      onSize.mockClear();

      handle.setHidden(true);
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(300);
      expect(hoisted.fitCalls).toBe(fits);
      expect(onSize).not.toHaveBeenCalled();

      // The slot comes free: the hidden tile opens without measuring. The size
      // at the time of sending is pinned by the test "a waiting opening
      // carries the size at the time of sending ..." in the queue block above;
      // this mock reads it live.
      blocker.release();
      await flush();
      const open = invokeMock.mock.calls.find(([command]) => command === "open_terminal");
      expect(open?.[1]).toEqual(expect.objectContaining({ cols: 80, rows: 24 }));
      expect(resizeCalls()).toEqual([]);

      // Shown again: one fit, at most one resize_terminal.
      hoisted.size = { cols: 100, rows: 30 };
      handle.setHidden(false);
      handle.refit();
      vi.advanceTimersByTime(300);
      expect(resizeCalls()).toEqual([resizeTo(100, 30)]);
    } finally {
      vi.useRealTimers();
    }
  });
});

// UX spec §6.7: one font size for all terminals. Ctrl+wheel over a terminal
// writes it to `terminal-prefs`; `main.ts` passes it through the grid to
// every tile (`setFontSize`), and each tile fits through the same debounced
// path as a resize: one `resize_terminal` per tile and gesture.
describe("mountTerminal: font size (UX spec §6.7)", () => {
  function wheel(target: EventTarget, init: WheelEventInit): WheelEvent {
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  }

  function resizeCalls(): unknown[][] {
    return invokeMock.mock.calls.filter(([command]) => command === "resize_terminal");
  }

  it("builds the terminal with the font size set, and with 13 without a setting", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    expect(hoisted.terminals[0].options.fontSize).toBe(13);

    setTerminalPrefs({ fontSize: 16 });
    mount(document.createElement("div"), "host-1", "sess-2");
    expect(hoisted.terminals[1].options.fontSize).toBe(16);
  });

  it("Ctrl+wheel up (-100) makes the font larger, down (+100) smaller", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    const xtermEl = hoisted.terminals[0].element!;

    const up = wheel(xtermEl, { ctrlKey: true, deltaY: -100 });
    expect(up.defaultPrevented).toBe(true);
    expect(terminalPrefs().fontSize).toBe(14);

    wheel(xtermEl, { ctrlKey: true, deltaY: 100 });
    wheel(xtermEl, { ctrlKey: true, deltaY: 100 });
    expect(terminalPrefs().fontSize).toBe(12);
  });

  // Otherwise xterm would pass the wheel on: with `mouse on` as a wheel to
  // tmux (xterm's listener does not check `defaultPrevented`), else it would
  // scroll the scrollback.
  it("stops the event before xterm: listeners in the terminal and on the document do not see it", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    mount(container, "host-1", "sess-1");
    const xtermEl = hoisted.terminals[0].element!;
    const inXterm = vi.fn();
    const atDocument = vi.fn();
    xtermEl.addEventListener("wheel", inXterm);
    document.addEventListener("wheel", atDocument);
    try {
      wheel(xtermEl, { ctrlKey: true, deltaY: -100 });
      expect(inXterm).not.toHaveBeenCalled();
      expect(atDocument).not.toHaveBeenCalled();

      // Control: without Ctrl the wheel reaches both.
      wheel(xtermEl, { deltaY: -100 });
      expect(inXterm).toHaveBeenCalledTimes(1);
      expect(atDocument).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("wheel", atDocument);
    }
  });

  it("leaves the wheel without Ctrl alone: no preventDefault, and the font stays", () => {
    mount(document.createElement("div"), "host-1", "sess-1");

    const plain = wheel(hoisted.terminals[0].element!, { deltaY: -300 });

    expect(plain.defaultPrevented).toBe(false);
    expect(terminalPrefs().fontSize).toBe(13);
  });

  // A touchpad pinch comes as Ctrl+wheel with small deltas (UX spec §6.7).
  it("adds up small deltas: one step for every full 100 units", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    const xtermEl = hoisted.terminals[0].element!;

    wheel(xtermEl, { ctrlKey: true, deltaY: -40 });
    wheel(xtermEl, { ctrlKey: true, deltaY: -40 });
    expect(terminalPrefs().fontSize).toBe(13);
    wheel(xtermEl, { ctrlKey: true, deltaY: -40 });
    expect(terminalPrefs().fontSize).toBe(14);
    // A large push counts more than once: -230 plus the rest of -20 are two
    // steps.
    wheel(xtermEl, { ctrlKey: true, deltaY: -230 });
    expect(terminalPrefs().fontSize).toBe(16);
  });

  it("a change of direction drops the rest of the other direction", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    const xtermEl = hoisted.terminals[0].element!;

    wheel(xtermEl, { ctrlKey: true, deltaY: -60 });
    // Without dropping it, the first notch down would do nothing
    // (-60 + 100 = 40).
    wheel(xtermEl, { ctrlKey: true, deltaY: 100 });
    expect(terminalPrefs().fontSize).toBe(12);
  });

  it("keeps to the limits 10 and 20", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    const xtermEl = hoisted.terminals[0].element!;

    setTerminalPrefs({ fontSize: 20 });
    wheel(xtermEl, { ctrlKey: true, deltaY: -100 });
    expect(terminalPrefs().fontSize).toBe(20);

    setTerminalPrefs({ fontSize: 10 });
    const down = wheel(xtermEl, { ctrlKey: true, deltaY: 100 });
    expect(terminalPrefs().fontSize).toBe(10);
    // At the limit, too, the wheel belongs to the font, not to the
    // scrollback.
    expect(down.defaultPrevented).toBe(true);
  });

  it("setFontSize sets the font and fits the terminal once after the debounce", async () => {
    vi.useFakeTimers();
    try {
      const handle = mount(document.createElement("div"), "host-1", "sess-1");
      await flush(); // attached: only then does a refit send

      handle.setFontSize(16);
      expect(hoisted.terminals[0].options.fontSize).toBe(16);
      // The new cell size gives fewer columns and rows (the mock reads them
      // from `hoisted.size`).
      hoisted.size = { cols: 66, rows: 20 };
      expect(resizeCalls()).toHaveLength(0);

      vi.advanceTimersByTime(300);
      expect(resizeCalls()).toEqual([
        ["resize_terminal", { hostId: "host-1", session: "sess-1", openId: FIXED_OPEN_ID, cols: 66, rows: 20 }],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("setFontSize with the current size schedules no fit", async () => {
    vi.useFakeTimers();
    try {
      const handle = mount(document.createElement("div"), "host-1", "sess-1");
      // Attached: before that, a refit sends nothing anyway, and the test
      // would prove nothing about the missing schedule.
      await flush();
      hoisted.size = { cols: 66, rows: 20 };

      handle.setFontSize(13);
      vi.advanceTimersByTime(300);

      expect(resizeCalls()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("setFontSize clamps to 10 to 20 and has no effect after dispose()", () => {
    const handle = mount(document.createElement("div"), "host-1", "sess-1");

    handle.setFontSize(30);
    expect(hoisted.terminals[0].options.fontSize).toBe(20);

    handle.dispose();
    handle.setFontSize(12);
    expect(hoisted.terminals[0].options.fontSize).toBe(20);
  });

  it("after dispose() the wheel is no longer taken", () => {
    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    const xtermEl = hoisted.terminals[0].element!;
    handle.dispose();

    const event = wheel(xtermEl, { ctrlKey: true, deltaY: -100 });

    expect(event.defaultPrevented).toBe(false);
    expect(terminalPrefs().fontSize).toBe(13);
  });

  // The chain of the spec, without main.ts: the subscriber below stands for
  // `main.ts` and `GridHandle.applyTerminalFontSize`.
  it("a gesture of three notches makes exactly one resize_terminal per tile", async () => {
    vi.useFakeTimers();
    const handles: TerminalHandle[] = [];
    const off = onTerminalPrefsChanged((prefs) => {
      for (const handle of handles) handle.setFontSize(prefs.fontSize);
    });
    try {
      handles.push(mount(document.createElement("div"), "host-1", "left"));
      handles.push(mount(document.createElement("div"), "host-1", "right"));
      await flush(); // attached: only then does a refit send
      const xtermEl = hoisted.terminals[0].element!;

      for (let notch = 0; notch < 3; notch++) {
        wheel(xtermEl, { ctrlKey: true, deltaY: -100 });
        vi.advanceTimersByTime(50);
      }
      expect(hoisted.terminals.map((terminal) => terminal.options.fontSize)).toEqual([16, 16]);
      hoisted.size = { cols: 60, rows: 18 };
      vi.advanceTimersByTime(300);

      expect(resizeCalls().map(([, args]) => (args as { session: string }).session).sort()).toEqual([
        "left",
        "right",
      ]);
    } finally {
      off();
      vi.useRealTimers();
    }
  });
});

// "Screen reader support" (terminal settings): xterm.js's `screenReaderMode`
// comes from `terminal-prefs` when the terminal is built; after that every
// open tile follows the setting until it is disposed.
describe("mountTerminal: Screen reader support", () => {
  it("builds with the current setting", () => {
    mount(document.createElement("div"), "host-1", "off");
    setTerminalPrefs({ screenReaderMode: true });
    mount(document.createElement("div"), "host-1", "on");

    expect(hoisted.terminals[0].options.screenReaderMode).toBe(true);
    expect(hoisted.terminals[1].options.screenReaderMode).toBe(true);
  });

  it("every open tile follows the setting, a disposed one no longer", () => {
    const kept = mount(document.createElement("div"), "host-1", "kept");
    const gone = mount(document.createElement("div"), "host-1", "gone");
    expect(hoisted.terminals.map((terminal) => terminal.options.screenReaderMode)).toEqual([false, false]);
    gone.dispose();

    setTerminalPrefs({ screenReaderMode: true });
    expect(hoisted.terminals.map((terminal) => terminal.options.screenReaderMode)).toEqual([true, false]);

    setTerminalPrefs({ screenReaderMode: false });
    expect(hoisted.terminals[0].options.screenReaderMode).toBe(false);
    kept.dispose();
  });

  // A subscriber left behind by a failed build would throw on the next change
  // (at `disposed`, not yet initialized) and stop the loop of subscribers:
  // later tiles and the open settings would learn nothing.
  it("a build that fails in term.open leaves no subscription behind", () => {
    const kept = mount(document.createElement("div"), "host-1", "kept");
    const open = vi.spyOn(Object.getPrototypeOf(hoisted.terminals[0]) as { open(parent: HTMLElement): void }, "open");
    open.mockImplementationOnce(() => {
      throw new Error("open failed");
    });
    expect(() => mount(document.createElement("div"), "host-1", "broken")).toThrow("open failed");
    open.mockRestore();

    expect(() => setTerminalPrefs({ screenReaderMode: true })).not.toThrow();
    expect(hoisted.terminals[0].options.screenReaderMode).toBe(true);
    kept.dispose();
  });
});

// Android spec 2026-10-27 §5.5: swiping scrolls the terminal, on Android
// only. `touch-scroll.test.ts` checks the gesture itself (slop, rests,
// coasting); here it is about what a swiped row does. Without layout, jsdom
// measures no row, so its height is the font size times the line height:
// 13 x 1.15 = 14.95 px.
describe("mountTerminal: swiping on Android (Android spec 2026-10-27 §5.5)", () => {
  const ANDROID_UA =
    "Mozilla/5.0 (Linux; Android 16; Pixel 7; wv) AppleWebKit/537.36 Chrome/141.0.0.0 Mobile Safari/537.36";
  let agent: MockInstance<() => string> | undefined;
  let container: HTMLElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    agent?.mockRestore();
    agent = undefined;
    container.remove();
  });

  /** A touch event with one finger; jsdom builds no `Touch` objects. */
  function touch(target: EventTarget, type: string, y: number, x = 30): Event {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: x, clientY: y }] });
    target.dispatchEvent(event);
    return event;
  }

  function mountOnAndroid(): { handle: TerminalHandle; xtermEl: HTMLElement } {
    agent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ANDROID_UA);
    const handle = mount(container, "host-1", "sess-1");
    return { handle, xtermEl: hoisted.terminals[0].element! };
  }

  function wheelsAt(target: HTMLElement): WheelEvent[] {
    const seen: WheelEvent[] = [];
    target.addEventListener("wheel", (event) => seen.push(event));
    return seen;
  }

  it("scrolls its own scrollback with the finger: down for older rows, one per row height", () => {
    const { xtermEl } = mountOnAndroid();

    touch(xtermEl, "touchstart", 100);
    // 8 px of slop, then 30 px: two whole rows.
    const move = touch(xtermEl, "touchmove", 138);
    touch(xtermEl, "touchend", 138);

    expect(hoisted.scrollLinesCalls).toEqual([-2]);
    expect(move.defaultPrevented).toBe(true);
  });

  it("with `mouse on`, sends one wheel event per row to the point where the finger touched down", () => {
    hoisted.mouseTrackingMode = "vt200";
    const { xtermEl } = mountOnAndroid();
    const wheels = wheelsAt(xtermEl);

    touch(xtermEl, "touchstart", 100, 42);
    touch(xtermEl, "touchmove", 138, 50);

    expect(hoisted.scrollLinesCalls).toEqual([]);
    expect(wheels.map((event) => [event.deltaY, event.deltaMode, event.clientX, event.clientY])).toEqual([
      [-1, WheelEvent.DOM_DELTA_LINE, 42, 100],
      [-1, WheelEvent.DOM_DELTA_LINE, 42, 100],
    ]);
  });

  // xterm turns them into arrow keys, as with the mouse wheel on the desktop.
  it("sends wheel events on the alternate screen as well, with a positive delta when swiped up", () => {
    hoisted.bufferType = "alternate";
    const { xtermEl } = mountOnAndroid();
    const wheels = wheelsAt(xtermEl);

    touch(xtermEl, "touchstart", 200);
    touch(xtermEl, "touchmove", 177);

    expect(hoisted.scrollLinesCalls).toEqual([]);
    expect(wheels.map((event) => event.deltaY)).toEqual([1]);
  });

  it("does not scroll on the desktop and leaves the event alone", () => {
    mount(container, "host-1", "sess-1");
    const xtermEl = hoisted.terminals[0].element!;

    touch(xtermEl, "touchstart", 100);
    const move = touch(xtermEl, "touchmove", 200);

    expect(hoisted.scrollLinesCalls).toEqual([]);
    expect(move.defaultPrevented).toBe(false);
  });

  it("no longer scrolls after dispose", () => {
    const { handle, xtermEl } = mountOnAndroid();
    handle.dispose();

    touch(xtermEl, "touchstart", 100);
    touch(xtermEl, "touchmove", 200);

    expect(hoisted.scrollLinesCalls).toEqual([]);
  });
});

// The touch bar of Android spec 2026-10-27 §5.2: `touch-keys.test.ts` checks
// the pure functions; this checks that `terminal.ts` wires them: the keys of
// the bar, and the latch for typed input.
describe("mountTerminal: touch bar (Android spec 2026-10-27 §5.2)", () => {
  afterEach(() => {
    clearModifiers();
  });

  function sentBytes(): number[][] {
    return invokeMock.mock.calls
      .filter(([command]) => command === "send_input")
      .map(([, args]) => (args as { bytes: number[] }).bytes);
  }

  it("sends a key of the bar the same way as typed input", async () => {
    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    await flush();

    handle.sendTouchKey("up");
    await flush();

    expect(sentBytes()).toEqual([[0x1b, 0x5b, 0x41]]);
  });

  it("applies a pending Ctrl to the next typed character and then releases it", async () => {
    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    await flush();

    handle.sendTouchKey("ctrl");
    hoisted.dataListener?.("c");
    hoisted.dataListener?.("c");
    await flush();

    expect(sentBytes()).toEqual([[0x03], [0x63]]);
  });

  // `term.paste` reports the paste synchronously through `term.onData`. A
  // pending Ctrl would turn the first character of the cleaned text into a
  // control character there, "m" into Enter.
  it("does not apply a pending Ctrl to a paste, and keeps it for the next key", async () => {
    hoisted.pasteEmitsData = true;
    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    await flush();
    const textarea = hoisted.terminals[0].textarea!;

    handle.sendTouchKey("ctrl");
    nativePaste(textarea, "make\n");
    hoisted.dataListener?.("c");
    await flush();

    expect(hoisted.pasteCalls).toEqual(["make\n"]);
    expect(sentBytes()).toEqual([Array.from(new TextEncoder().encode("make\n")), [0x03]]);
  });

  it("sends nothing after dispose", async () => {
    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    await flush();
    handle.dispose();

    handle.sendTouchKey("esc");
    await flush();

    expect(sentBytes()).toEqual([]);
  });
});

// UX spec §6.1, addendum of 2026-12-19 (`docs/stand.md` point 26): xterm.js
// sends CR for Enter whether Shift is held or not; the app sends ESC CR for
// Shift+Enter instead, the way of typed input.
describe("mountTerminal: Shift+Enter (UX spec §6.1, addendum of 2026-12-19)", () => {
  function sentBytes(): number[][] {
    return invokeMock.mock.calls
      .filter(([command]) => command === "send_input")
      .map(([, args]) => (args as { bytes: number[] }).bytes);
  }

  const shiftEnter = { key: "Enter", code: "Enter", shiftKey: true };

  it("sends ESC CR once and keeps xterm and the browser's default out", async () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    await flush();

    const { handled, event } = fireKeyEvent(shiftEnter);
    const keypress = new KeyboardEvent("keypress", { bubbles: true, cancelable: true, ...shiftEnter });
    const keyup = new KeyboardEvent("keyup", { bubbles: true, cancelable: true, ...shiftEnter });
    expect(hoisted.customKeyEventHandler?.(keypress)).toBe(false);
    expect(hoisted.customKeyEventHandler?.(keyup)).toBe(false);
    await flush();

    expect(handled).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(sentBytes()).toEqual([[0x1b, 0x0d]]);
  });

  it("sends ESC CR for the numpad Enter with Shift as well", async () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    await flush();

    expect(fireKey({ key: "Enter", code: "NumpadEnter", shiftKey: true })).toBe(false);
    await flush();

    expect(sentBytes()).toEqual([[0x1b, 0x0d]]);
  });

  it.each([
    ["Enter", { key: "Enter", code: "Enter" }],
    ["Alt+Enter", { key: "Enter", code: "Enter", altKey: true }],
    ["Ctrl+Enter", { key: "Enter", code: "Enter", ctrlKey: true }],
    ["Shift+Enter in a composition", { key: "Enter", code: "Enter", shiftKey: true, isComposing: true }],
  ] as [string, KeyboardEventInit & { key: string }][])(
    "leaves %s to xterm.js, which encodes it itself",
    async (_name, init) => {
      mount(document.createElement("div"), "host-1", "sess-1");
      await flush();

      const { handled, event } = fireKeyEvent(init);
      await flush();

      expect(handled).toBe(true);
      expect(event.defaultPrevented).toBe(false);
      expect(sentBytes()).toEqual([]);
    },
  );
});

describe("mountTerminal: WebGL fallback", () => {
  it("does not throw when WebglAddon fails in its constructor (fallback: the DOM renderer)", () => {
    hoisted.webglShouldThrow = true;
    expect(() =>
      mount(document.createElement("div"), "host-1", "sess-1"),
    ).not.toThrow();
  });

  // Without WebGL2 the real addon fails not when it is loaded but only in
  // `term.open()`, and xterm throws that again from a `setTimeout`: the error
  // would show in the banner, although the terminal runs with the DOM
  // renderer.
  it("does not load the WebGL addon at all when the WebView offers no WebGL2", () => {
    hoisted.webgl2.available = false;
    mount(document.createElement("div"), "host-1", "sess-1");
    expect(hoisted.webgl.created).toBe(0);
    expect(hoisted.webgl.lossListeners).toHaveLength(0);
  });

  it("loads it with WebGL2 and releases the probe context at once", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    expect(hoisted.webgl.created).toBe(1);
    expect(hoisted.webgl2.probeLosses).toBe(1);
  });

  it("asks anew for each terminal: WebGL can go away at runtime", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    hoisted.webgl2.available = false;
    mount(document.createElement("div"), "host-1", "sess-2");
    expect(hoisted.webgl.created).toBe(1);
  });
});

describe("mountTerminal: the WebGL context on dispose (spec 2026-10-19 §8.2)", () => {
  it("releases the context of the GL canvas; layer canvases with a class stay untouched", () => {
    const el = document.createElement("div");
    const handle = mount(el, "host-1", "sess-1");
    const screen = document.createElement("div");
    screen.className = "xterm-screen";
    const loseContext = vi.fn();
    const glCanvas = document.createElement("canvas");
    glCanvas.getContext = vi.fn(() => ({ getExtension: () => ({ loseContext }) })) as unknown as HTMLCanvasElement["getContext"];
    const layer = document.createElement("canvas");
    layer.className = "xterm-link-layer";
    layer.getContext = vi.fn() as unknown as HTMLCanvasElement["getContext"];
    screen.append(layer, glCanvas);
    el.appendChild(screen);

    handle.dispose();

    expect(loseContext).toHaveBeenCalledTimes(1);
    expect(layer.getContext).not.toHaveBeenCalled();
  });

  it("does nothing without a WebGL canvas", () => {
    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    expect(() => handle.dispose()).not.toThrow();
  });

  it("releases the webgl2 context through WEBGL_lose_context before xterm is disposed", () => {
    // The renderer takes its canvas out of the DOM on dispose; after that the
    // lookup would find nothing, and the context would live until garbage
    // collection.
    const el = document.createElement("div");
    const handle = mount(el, "host-1", "sess-1");
    const order: string[] = [];
    const screen = document.createElement("div");
    screen.className = "xterm-screen";
    const glCanvas = document.createElement("canvas");
    // As with a real canvas: xterm creates "webgl2", and only that type gives
    // the context back; the extension has exactly this name.
    const gl = {
      getExtension: (name: string) =>
        name === "WEBGL_lose_context" ? { loseContext: () => order.push("loseContext") } : null,
    };
    glCanvas.getContext = vi.fn((type: string) => (type === "webgl2" ? gl : null)) as unknown as HTMLCanvasElement["getContext"];
    screen.appendChild(glCanvas);
    el.appendChild(screen);
    (hoisted.terminals[0] as unknown as { dispose: () => void }).dispose = () => order.push("term.dispose");

    handle.dispose();

    expect(order).toEqual(["loseContext", "term.dispose"]);
  });
});

describe("mountTerminal: context loss of the WebGL renderer", () => {
  it("disposes the addon on a loss at runtime, and xterm falls back to the DOM renderer", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    expect(hoisted.webgl.lossListeners).toHaveLength(1);
    hoisted.webgl.lossListeners[0]();
    expect(hoisted.webgl.disposeCalls).toBe(1);
  });

  it("a loss reported after the terminal is disposed replaces nothing (the safeguard)", () => {
    // The `disposed` check in the loss callback is only a safeguard. The loss
    // that `releaseWebglContext` causes on dispose reaches no listener:
    // `term.dispose()` right after it disposes the addon, and xterm reports a
    // loss only after waiting 3 s for a restoration. The mock's listener
    // stays callable after dispose, so this test proves only that the
    // safeguard holds, not that such a loss ever arrives.
    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    handle.dispose();
    hoisted.webgl.lossListeners[0]();
    expect(hoisted.webgl.disposeCalls).toBe(0);
  });
});

describe("mountTerminal: the keymap border (spec 2026-07-25 §7.4)", () => {
  it("registers an attachCustomKeyEventHandler on mounting", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    expect(hoisted.customKeyEventHandler).toBeTypeOf("function");
  });

  it("lets classic terminal keys through unchanged (returns true, xterm.js handles them)", () => {
    mount(document.createElement("div"), "host-1", "sess-1");

    // Ctrl+V is left out on purpose: with the default setting it pastes (UX
    // spec §6.1; see "the clipboard as in Windows Terminal" below).
    expect(fireKey({ key: "c", ctrlKey: true })).toBe(true); // Ctrl+C without a selection: interrupt
    expect(fireKey({ key: "a", ctrlKey: true })).toBe(true); // Ctrl+A: start of line (readline)
    expect(fireKey({ key: "b", altKey: true })).toBe(true); // Alt+B: one word back (readline)
  });

  it("swallows every Ctrl+Shift chord (returns false, xterm.js does NOT get it)", () => {
    mount(document.createElement("div"), "host-1", "sess-1");

    expect(fireKey({ key: "f", ctrlKey: true, shiftKey: true })).toBe(false);
    // An unbound Ctrl+Shift chord belongs to the app too, not to the
    // terminal; see the comment on `isAppChord` in `src/keymap.ts`.
    expect(fireKey({ key: "z", ctrlKey: true, shiftKey: true })).toBe(false);
  });

  it("lets Ctrl+Alt+Shift (three modifiers at once) through to the terminal unchanged, instead of swallowing it as an app chord", () => {
    // `isAppChord` is EXACTLY Ctrl+Shift without Alt or Meta. Were it only
    // "has Ctrl AND Shift", a Ctrl+Alt+Shift+F press (three modifiers; or an
    // AltGr+Shift chord on an AltGr keyboard in older Chromium versions, see
    // the comment on `isAppChord` in `keymap.ts`) would get `false` from the
    // key handler (the app takes it), but `matchAction` would find no action:
    // the character would be lost, neither in the terminal nor as an app
    // action. For this combination `isAppChord` gives `false`, so the handler
    // returns `true`, and xterm.js gets the event unchanged, like any other
    // terminal key.
    const container = document.createElement("div");
    mount(container, "host-1", "sess-1");

    expect(fireKey({ key: "f", ctrlKey: true, shiftKey: true, altKey: true })).toBe(true);
    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(hoisted.pasteCalls).toEqual([]);
    expect(container.querySelector("input")).toBeNull(); // the search bar is NOT open
  });

  // UX spec §8.3: Ctrl+, and the font size keys belong to the app, also with
  // the focus in the terminal. xterm gets `false`; the event goes on to the
  // document without preventDefault or stopPropagation, and `keyboard.ts`
  // acts there. xterm 6 produces no input for these keys anyway.
  it.each([
    ["Ctrl+,", { key: ",", code: "Comma", ctrlKey: true }],
    ["Ctrl+=", { key: "=", code: "Equal", ctrlKey: true }],
    ["Ctrl++", { key: "+", code: "BracketRight", ctrlKey: true }],
    ["Ctrl+Num+", { key: "+", code: "NumpadAdd", ctrlKey: true }],
    ["Ctrl+-", { key: "-", code: "Minus", ctrlKey: true }],
    ["Ctrl+0", { key: "0", code: "Digit0", ctrlKey: true }],
    ["Ctrl+Num0", { key: "0", code: "Numpad0", ctrlKey: true }],
  ] as [string, KeyboardEventInit & { key: string }][])(
    "lets %s through to the document: false for xterm, without preventDefault and stopPropagation",
    (_name, init) => {
      mount(document.createElement("div"), "host-1", "sess-1");

      const { handled, event } = fireKeyEvent(init);

      expect(handled).toBe(false);
      expect(event.defaultPrevented).toBe(false);
      expect(event.cancelBubble).toBe(false);
      expect(hoisted.customKeyEventHandler?.(new KeyboardEvent("keyup", init))).toBe(false);
      expect(clipboardWriteText).not.toHaveBeenCalled();
    },
  );

  // On Windows, AltGr is Ctrl+Alt. The characters it types on the German
  // layout (`}` on the 0, `@` on the Q, the tilde on the plus) still go to the
  // terminal, also with the exception for Ctrl+0 and Ctrl++.
  it.each([
    ["Ctrl+Alt+0", { key: "0", code: "Digit0", ctrlKey: true, altKey: true }],
    ["AltGr+0 (})", { key: "}", code: "Digit0", ctrlKey: true, altKey: true, modifierAltGraph: true }],
    ["AltGr+0 (}) without Ctrl/Alt", { key: "}", code: "Digit0", modifierAltGraph: true }],
    ["AltGr++ (~)", { key: "~", code: "BracketRight", ctrlKey: true, altKey: true, modifierAltGraph: true }],
    ["AltGr+Q (@)", { key: "@", code: "KeyQ", ctrlKey: true, altKey: true, modifierAltGraph: true }],
    ["Ctrl with AltGraph on the 0", { key: "0", code: "Digit0", ctrlKey: true, modifierAltGraph: true }],
    ["Ctrl+1 (not in the exception list)", { key: "1", code: "Digit1", ctrlKey: true }],
  ] as [string, KeyboardEventInit & { key: string }][])("%s still goes to the terminal", (_name, init) => {
    mount(document.createElement("div"), "host-1", "sess-1");

    const { handled, event } = fireKeyEvent(init);

    expect(handled).toBe(true);
    expect(event.defaultPrevented).toBe(false);
  });

  it("lets Ctrl+Shift+Meta (the Windows key on top of Ctrl+Shift) through to the terminal unchanged", () => {
    // The same property as above, for the other modifier that `isAppChord`
    // excludes (`metaKey` instead of `altKey`).
    mount(document.createElement("div"), "host-1", "sess-1");

    expect(fireKey({ key: "f", ctrlKey: true, shiftKey: true, metaKey: true })).toBe(true);
    expect(clipboardWriteText).not.toHaveBeenCalled();
  });

  it("copies the current selection to the clipboard on Ctrl+Shift+C", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    hoisted.selection = "hello world";

    fireKey({ key: "c", ctrlKey: true, shiftKey: true });

    expect(clipboardWriteText).toHaveBeenCalledWith("hello world");
  });

  it("does NOT copy without a selection; an empty one would overwrite the user's clipboard", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    hoisted.selection = "";

    fireKey({ key: "c", ctrlKey: true, shiftKey: true });

    expect(clipboardWriteText).not.toHaveBeenCalled();
  });

  it("opens and closes the search bar on Ctrl+Shift+F (toggle), and focuses the terminal on closing", () => {
    const container = document.createElement("div");
    mount(container, "host-1", "sess-1");

    expect(container.querySelector("input")).toBeNull();
    fireKey({ key: "f", ctrlKey: true, shiftKey: true });
    expect(container.querySelector("input")).not.toBeNull();

    fireKey({ key: "f", ctrlKey: true, shiftKey: true });
    expect(container.querySelector("input")).toBeNull();
    expect(hoisted.focusCalls).toBeGreaterThan(0);
  });

  it("Escape in the search field closes the bar", () => {
    const container = document.createElement("div");
    mount(container, "host-1", "sess-1");
    fireKey({ key: "f", ctrlKey: true, shiftKey: true });

    const input = container.querySelector("input");
    expect(input).not.toBeNull();
    input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    expect(container.querySelector("input")).toBeNull();
  });

  it("Enter in the search field searches forward, Shift+Enter backward", () => {
    const container = document.createElement("div");
    mount(container, "host-1", "sess-1");
    fireKey({ key: "f", ctrlKey: true, shiftKey: true });

    const input = container.querySelector("input") as HTMLInputElement;
    input.value = "needle";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }),
    );

    expect(hoisted.searchCalls).toEqual([
      { type: "next", term: "needle" },
      { type: "prev", term: "needle" },
    ]);
  });

  it("swallows Ctrl+Shift+N (false) but does NOT wire it itself", () => {
    // `MountOptions` has no `onNewSession`. The chord creates a session on
    // the target host of UX spec §7.9 (first the host of the focused tile);
    // that needs `AppState` and also works without a focused terminal, so it
    // is wired only in the document-wide chord handler of `keyboard.ts`
    // (`newSessionOnTargetHost` in `main.ts`). Here it must only not pass as
    // terminal input. Wired here AS WELL, it would create the session twice:
    // nothing stops the propagation of this `keydown`, so it reaches
    // `document` anyway.
    mount(document.createElement("div"), "host-1", "sess-1");

    expect(fireKey({ key: "n", ctrlKey: true, shiftKey: true })).toBe(false);

    expect(invokeMock.mock.calls.some(([command]) => command === "create_session")).toBe(false);
  });

  it("calls options.onCloseTerminal on Ctrl+Shift+W, WITHOUT calling dispose() or close_terminal itself", () => {
    // Spec 2026-07-25 §7.4: "close terminal (session keeps running)". The
    // caller (`views/grid.ts`, which passes it on to `main.ts`) decides what
    // that means on screen; `mountTerminal` itself must neither close the
    // PTY channel here nor dispose itself.
    const onCloseTerminal = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", undefined, { onCloseTerminal });

    fireKey({ key: "w", ctrlKey: true, shiftKey: true });

    expect(onCloseTerminal).toHaveBeenCalledTimes(1);
    expect(
      invokeMock.mock.calls.some(([command]) => command === "close_terminal"),
    ).toBe(false);
  });

  it("Ctrl+Shift+Up/Down/1..9 are swallowed (false) but set off none of the actions wired here", () => {
    // `session.prev`, `session.next` and `session.select.N` move the focus
    // between tiles; `keyboard.ts` runs them on the document, and this module
    // has no target for them. What counts here is that they do NOT reach the
    // terminal.
    const onCloseTerminal = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", undefined, {
      onCloseTerminal,
    });

    expect(fireKey({ key: "ArrowUp", ctrlKey: true, shiftKey: true })).toBe(false);
    expect(fireKey({ key: "ArrowDown", ctrlKey: true, shiftKey: true })).toBe(false);
    expect(fireKey({ key: "5", ctrlKey: true, shiftKey: true })).toBe(false);

    expect(onCloseTerminal).not.toHaveBeenCalled();
    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(hoisted.pasteCalls).toEqual([]);
  });
});

// UX spec §6.1 and §6.2: a paste by the keys runs natively. The key handler
// returns `false` WITHOUT `preventDefault`, so Chromium raises a `paste` event
// with the text. The tile's own `paste` listener catches it in the capture
// phase, before xterm's, and inserts it cleaned through `term.paste`, which
// brackets it when bracketed paste is on. That needs no read permission, so
// the keys never call `readText`.
describe("mountTerminal: the clipboard as in Windows Terminal (UX spec §6.1, §6.2)", () => {
  function sentInput(): boolean {
    return invokeMock.mock.calls.some(([command]) => command === "send_input");
  }

  // The control for every "nothing sent" assertion in this block: it shows
  // that `sentInput()` can become true at all.
  it("input that xterm reports goes to the PTY raw, as send_input", async () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    await flush(); // attached: before that, the tile only buffers

    hoisted.dataListener?.("ab");

    expect(invokeMock).toHaveBeenCalledWith("send_input", {
      hostId: "host-1",
      session: "sess-1",
      openId: FIXED_OPEN_ID,
      bytes: [97, 98],
    });
  });

  it("Ctrl+C with a selection copies, clears the selection and does not reach the terminal", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    hoisted.selection = "selected text";

    const { handled, event } = fireKeyEvent({ key: "c", ctrlKey: true });

    // `false` is the contract with xterm: keys the handler turns down do not
    // become terminal input, so the ^C does not reach the program.
    expect(handled).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(clipboardWriteText).toHaveBeenCalledWith("selected text");
    expect(hoisted.clearSelectionCalls).toBe(1);
  });

  it("Ctrl+C without a selection stays ^C: xterm gets the key", () => {
    mount(document.createElement("div"), "host-1", "sess-1");

    const { handled, event } = fireKeyEvent({ key: "c", ctrlKey: true });

    expect(handled).toBe(true);
    expect(event.defaultPrevented).toBe(false);
    expect(clipboardWriteText).not.toHaveBeenCalled();
  });

  it("Ctrl+C with a selection of blanks only stays ^C: it gives no text, so there is nothing to copy", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    // xterm trims the spaces at the end of a line: `hasSelection()` is true,
    // and the selected text is empty. Were the handler to go by
    // `hasSelection()`, the ^C would be lost and the clipboard untouched.
    hoisted.blankSelection = true;

    const { handled, event } = fireKeyEvent({ key: "c", ctrlKey: true });

    expect(handled).toBe(true);
    expect(event.defaultPrevented).toBe(false);
    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(hoisted.clearSelectionCalls).toBe(0);
  });

  it("Ctrl+C with a selection stays ^C when \"Use Ctrl+C and Ctrl+V\" is off", () => {
    setTerminalPrefs({ ctrlCvClipboard: false });
    mount(document.createElement("div"), "host-1", "sess-1");
    hoisted.selection = "selected text";

    expect(fireKey({ key: "c", ctrlKey: true })).toBe(true);
    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(hoisted.clearSelectionCalls).toBe(0);
  });

  it("Ctrl+V pastes natively: false for xterm, no preventDefault, no readText", () => {
    mount(document.createElement("div"), "host-1", "sess-1");

    const { handled, event } = fireKeyEvent({ key: "v", ctrlKey: true });

    expect(handled).toBe(false);
    expect(event.defaultPrevented).toBe(false);
    expect(clipboardReadText).not.toHaveBeenCalled();
    expect(hoisted.pasteCalls).toEqual([]);
  });

  it("Ctrl+V goes to the terminal as ^V when \"Use Ctrl+C and Ctrl+V\" is off", () => {
    setTerminalPrefs({ ctrlCvClipboard: false });
    mount(document.createElement("div"), "host-1", "sess-1");

    expect(fireKey({ key: "v", ctrlKey: true })).toBe(true);
  });

  // The setting can change at runtime (in the settings dialog); a value kept
  // from mounting would only take effect in new tiles.
  it("reads \"Use Ctrl+C and Ctrl+V\" on every key press, also after mounting", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    hoisted.selection = "selected text";

    expect(fireKey({ key: "c", ctrlKey: true })).toBe(false);
    expect(fireKey({ key: "v", ctrlKey: true })).toBe(false);

    setTerminalPrefs({ ctrlCvClipboard: false });
    expect(fireKey({ key: "c", ctrlKey: true })).toBe(true);
    expect(fireKey({ key: "v", ctrlKey: true })).toBe(true);

    setTerminalPrefs({ ctrlCvClipboard: true });
    expect(fireKey({ key: "c", ctrlKey: true })).toBe(false);
    expect(fireKey({ key: "v", ctrlKey: true })).toBe(false);
  });

  it("Ctrl+Shift+V and Shift+Insert paste natively, without preventDefault and without readText", () => {
    mount(document.createElement("div"), "host-1", "sess-1");

    for (const init of [
      { key: "V", ctrlKey: true, shiftKey: true },
      { key: "Insert", shiftKey: true },
    ]) {
      const { handled, event } = fireKeyEvent(init);
      expect(handled, init.key).toBe(false);
      expect(event.defaultPrevented, init.key).toBe(false);
    }
    expect(clipboardReadText).not.toHaveBeenCalled();
    expect(hoisted.pasteCalls).toEqual([]);
  });

  it("Ctrl+Insert copies the selection", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    hoisted.selection = "selected text";

    const { handled, event } = fireKeyEvent({ key: "Insert", ctrlKey: true });

    expect(handled).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(clipboardWriteText).toHaveBeenCalledWith("selected text");
  });

  it("Ctrl+Shift+C without a selection swallows the chord but writes nothing", () => {
    mount(document.createElement("div"), "host-1", "sess-1");

    const { handled, event } = fireKeyEvent({ key: "C", ctrlKey: true, shiftKey: true });

    expect(handled).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(clipboardWriteText).not.toHaveBeenCalled();
  });

  // AltGr+Q gives @ on a German keyboard, and Windows reports it as Ctrl+Alt.
  // With a selection in the terminal it must turn into neither a copy nor a
  // swallowed character.
  it("Ctrl+Alt+Q (AltGr+Q, @) is not intercepted, not even with a selection", () => {
    mount(document.createElement("div"), "host-1", "sess-1");
    hoisted.selection = "selected text";

    expect(fireKey({ key: "@", code: "KeyQ", ctrlKey: true, altKey: true, modifierAltGraph: true })).toBe(true);
    expect(fireKey({ key: "q", code: "KeyQ", ctrlKey: true, altKey: true })).toBe(true);
    expect(fireKey({ key: "c", ctrlKey: true, altKey: true })).toBe(true);
    expect(fireKey({ key: "v", ctrlKey: true, modifierAltGraph: true })).toBe(true);
    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(hoisted.clearSelectionCalls).toBe(0);
  });

  it("reports a successful copy through onCopied", async () => {
    const onCopied = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", vi.fn(), { onCopied });
    hoisted.selection = "selected text";

    fireKey({ key: "c", ctrlKey: true });
    await Promise.resolve();
    await Promise.resolve();

    expect(onCopied).toHaveBeenCalledTimes(1);
  });

  it("reports a failed copy through onError as the kind copy, not as a failed opening", async () => {
    clipboardWriteText.mockRejectedValue(new Error("Document is not focused."));
    const onError = vi.fn();
    const onCopied = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", onError, { onCopied });
    hoisted.selection = "selected text";

    fireKey({ key: "c", ctrlKey: true });
    await Promise.resolve();
    await Promise.resolve();

    expect(onError).toHaveBeenCalledWith({ kind: "copy", detail: "Error: Document is not focused." });
    expect(onCopied).not.toHaveBeenCalled();
  });

  it("reports no onCopied when the view was disposed before the copy finished", async () => {
    const onCopied = vi.fn();
    const handle = mount(document.createElement("div"), "host-1", "sess-1", vi.fn(), { onCopied });
    hoisted.selection = "selected text";

    fireKey({ key: "c", ctrlKey: true });
    handle.dispose();
    await Promise.resolve();
    await Promise.resolve();

    expect(clipboardWriteText).toHaveBeenCalledWith("selected text");
    expect(onCopied).not.toHaveBeenCalled();
  });

  it("reports no failed copy when the view was disposed before the copy finished", async () => {
    // No error banner for a tile that is gone.
    let rejectWrite!: (reason: Error) => void;
    clipboardWriteText.mockReturnValue(
      new Promise<void>((_, reject) => {
        rejectWrite = reject;
      }),
    );
    const onError = vi.fn();
    const handle = mount(document.createElement("div"), "host-1", "sess-1", onError);
    hoisted.selection = "selected text";

    fireKey({ key: "c", ctrlKey: true });
    handle.dispose();
    rejectWrite(new Error("Document is not focused."));
    await flush();

    expect(clipboardWriteText).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it("OSC 52 reports no onCopied when the view was disposed before the write finished", async () => {
    const onCopied = vi.fn();
    const handle = mount(document.createElement("div"), "host-1", "sess-1", vi.fn(), { onCopied });

    hoisted.oscHandlers.get(52)?.(";aGVsbG8=");
    handle.dispose();
    await Promise.resolve();
    await Promise.resolve();

    expect(clipboardWriteText).toHaveBeenCalledWith("hello");
    expect(onCopied).not.toHaveBeenCalled();
  });

  it("OSC 52 from tmux (an empty Pc) writes to the clipboard and reports onCopied once", async () => {
    const onCopied = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", vi.fn(), { onCopied });
    const osc52 = hoisted.oscHandlers.get(52);
    expect(osc52).toBeTypeOf("function");

    expect(osc52?.(";aGVsbG8=")).toBe(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(clipboardWriteText).toHaveBeenCalledWith("hello");
    expect(onCopied).toHaveBeenCalledTimes(1);
  });

  it("OSC 52 with ? is never answered: nothing written, nothing sent", async () => {
    const onCopied = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", vi.fn(), { onCopied });
    // Attached first: before that, even an answer would not go out yet, and
    // `sentInput()` would stay false for the wrong reason.
    await flush();

    expect(hoisted.oscHandlers.get(52)?.("c;?")).toBe(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(clipboardReadText).not.toHaveBeenCalled();
    expect(sentInput()).toBe(false);
    expect(onCopied).not.toHaveBeenCalled();
  });

  it("drops a failed write from OSC 52 silently", async () => {
    clipboardWriteText.mockRejectedValue(new Error("Document is not focused."));
    const onError = vi.fn();
    const onCopied = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", onError, { onCopied });

    hoisted.oscHandlers.get(52)?.(";aGVsbG8=");
    await Promise.resolve();
    await Promise.resolve();

    expect(clipboardWriteText).toHaveBeenCalledWith("hello");
    expect(onError).not.toHaveBeenCalled();
    expect(onCopied).not.toHaveBeenCalled();
  });
});

// UX spec §6.3: the right button belongs to the app: the terminal menu, or
// copy and paste, never the WebView2 menu and never a menu of tmux.
const MENU_TEXTS: TerminalMenuTexts = {
  items: {
    copy: { label: en["terminalMenu.copy"], shortcut: "Ctrl+C" },
    paste: { label: en["terminalMenu.paste"], shortcut: "Ctrl+V" },
    selectAll: { label: en["terminalMenu.selectAll"] },
    find: { label: en["terminalMenu.find"], shortcut: "Ctrl+Shift+F" },
    moveEarlier: { label: "Move to previous position", shortcut: "Ctrl+Shift+PageUp" },
    moveLater: { label: "Move to next position", shortcut: "Ctrl+Shift+PageDown" },
  },
  fixedShortcuts: { copy: "Ctrl+Shift+C", paste: "Ctrl+Shift+V" },
  mouseHint: en["terminalMenu.mouseHint"],
};

/** The depth of `flush()`: far more steps than an await chain of the
 * production code ever needs. A fixed depth instead of a tightly counted one,
 * so that one more `await` in the production code breaks no test and lets no
 * negative check pass too early. */
const MICROTASK_DRAIN_DEPTH = 300;

/** Runs pending microtasks (promise continuations) up to the depth
 * `MICROTASK_DRAIN_DEPTH`. Timers and macrotasks stay pending: with fake
 * timers only advancing the timers runs them, with real ones they run only
 * after this call. */
async function flush(): Promise<void> {
  for (let i = 0; i < MICROTASK_DRAIN_DEPTH; i++) await Promise.resolve();
}

/** A container in the document, with a stand-in for the element that xterm
 * puts into it: the target of the mouse events. In the document, because
 * focus and the listeners on `document` work only there. */
function setupTile(extra: Partial<MountOptions> = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const xtermEl = document.createElement("div");
  xtermEl.className = "xterm";
  container.appendChild(xtermEl);
  const onError = vi.fn();
  const onCopied = vi.fn();
  const handle = mount(container, "host-1", "sess-1", onError, {
    menuTexts: MENU_TEXTS,
    onCopied,
    ...extra,
  });
  return { container, xtermEl, onError, onCopied, handle };
}

/** A native `paste` like Chromium's after Ctrl+V. jsdom knows neither a
 * `ClipboardEvent` with data nor `DataTransfer`, so this is a plain event with
 * `clipboardData.getData`. */
function nativePaste(target: Element, text: string): Event {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { getData: (type: string) => (type === "text/plain" ? text : "") },
  });
  target.dispatchEvent(event);
  return event;
}

function rightClick(target: Element, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent("contextmenu", {
    bubbles: true, cancelable: true, button: 2, clientX: 120, clientY: 60, ...init,
  });
  target.dispatchEvent(event);
  return event;
}

function terminalMenu(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".terminal-menu");
}

function menuItem(label: string): HTMLElement {
  const found = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
    (i) => i.querySelector(".terminal-menu-label")?.textContent === label,
  );
  if (!found) throw new Error(`menu item "${label}" is missing`);
  return found;
}

function pressInMenu(key: string): void {
  document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

describe("mountTerminal: the right mouse button (UX spec §6.3)", () => {
  it.each(["mousedown", "mouseup", "auxclick"] as const)(
    "%s of the right button does not reach xterm, that of the other buttons does",
    (type) => {
      const { xtermEl } = setupTile();
      const bubbled: number[] = [];
      const captured: number[] = [];
      xtermEl.addEventListener(type, (e) => bubbled.push((e as MouseEvent).button));
      xtermEl.addEventListener(type, (e) => captured.push((e as MouseEvent).button), true);

      for (const button of [0, 1, 2]) {
        xtermEl.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button }));
      }

      // A stop at the container cuts off both phases at the target. That 0 and
      // 1 arrive shows that the stop is limited to the right button.
      expect(bubbled).toEqual([0, 1]);
      expect(captured).toEqual([0, 1]);
    },
  );

  it("prevents the browser menu and does not let xterm's own contextmenu handler run", () => {
    const { xtermEl } = setupTile();
    const atXterm = vi.fn();
    xtermEl.addEventListener("contextmenu", atXterm);

    const event = rightClick(xtermEl);

    expect(event.defaultPrevented).toBe(true);
    // xterm's handler moves its hidden textarea under the pointer and fills it
    // with the selection, for a browser menu that does not come here.
    expect(atXterm).not.toHaveBeenCalled();
  });

  it("opens the menu at the pointer, with four entries and their shortcuts", () => {
    const { xtermEl } = setupTile();

    rightClick(xtermEl, { clientX: 140, clientY: 90 });

    expect(terminalMenu()?.style.left).toBe("140px");
    expect(terminalMenu()?.style.top).toBe("90px");
    const rows = Array.from(document.querySelectorAll('[role="menuitem"]')).map((i) => [
      i.querySelector(".terminal-menu-label")?.textContent,
      i.querySelector(".terminal-menu-shortcut")?.textContent ?? null,
    ]);
    expect(rows).toEqual([
      ["Copy", "Ctrl+C"],
      ["Paste", "Ctrl+V"],
      ["Select all", null],
      ["Find…", "Ctrl+Shift+F"],
    ]);
  });

  it("shows Copy enabled only with selected text: greyed out without a selection and with blanks only", () => {
    const { xtermEl } = setupTile();
    const copyDisabled = () => menuItem("Copy").getAttribute("aria-disabled");

    rightClick(xtermEl);
    expect(copyDisabled()).toBe("true");
    pressInMenu("Escape");

    // `hasSelection()` is true here and the text empty (see Ctrl+C above).
    hoisted.blankSelection = true;
    rightClick(xtermEl);
    expect(copyDisabled()).toBe("true");
    pressInMenu("Escape");

    hoisted.blankSelection = false;
    hoisted.selection = "selected text";
    rightClick(xtermEl);
    expect(copyDisabled()).toBeNull();
  });

  // With the setting off, Ctrl+C no longer copies, and a shortcut that does
  // nothing would be a lie. Both versions come from the menu texts (here made
  // unmistakable on purpose), not from a table in `terminal.ts`.
  const TEXTS_WITH_OWN_FIXED_KEYS: TerminalMenuTexts = {
    ...MENU_TEXTS,
    fixedShortcuts: { copy: "fixed-copy", paste: "fixed-paste" },
  };
  const shortcutOf = (label: string) => menuItem(label).querySelector(".terminal-menu-shortcut")?.textContent;

  it("with Ctrl+C/V off, shows the fixed shortcuts from the menu texts", () => {
    setTerminalPrefs({ ctrlCvClipboard: false });
    const { xtermEl } = setupTile({ menuTexts: TEXTS_WITH_OWN_FIXED_KEYS });

    rightClick(xtermEl);

    expect(shortcutOf("Copy")).toBe("fixed-copy");
    expect(shortcutOf("Paste")).toBe("fixed-paste");
    expect(shortcutOf("Find…")).toBe("Ctrl+Shift+F");
  });

  it("with Ctrl+C/V on, shows those shortcuts, not the fixed ones", () => {
    const { xtermEl } = setupTile({ menuTexts: TEXTS_WITH_OWN_FIXED_KEYS });

    rightClick(xtermEl);

    expect(shortcutOf("Copy")).toBe("Ctrl+C");
    expect(shortcutOf("Paste")).toBe("Ctrl+V");
  });

  it("shows no hint line while no program uses the mouse", () => {
    const { xtermEl } = setupTile();

    rightClick(xtermEl);

    expect(terminalMenu()?.querySelector(".terminal-menu-hint")).toBeNull();
  });

  it.each(["x10", "vt200", "drag", "any"] as const)(
    "shows the hint line while a program uses the mouse (%s)",
    (mode) => {
      hoisted.mouseTrackingMode = mode;
      const { xtermEl } = setupTile();

      rightClick(xtermEl);

      expect(terminalMenu()?.querySelector(".terminal-menu-hint")?.textContent).toBe(
        "Shift+drag selects text while a program uses the mouse",
      );
    },
  );

  it("focuses the terminal on a right click and gives the focus back to it on closing", () => {
    const { xtermEl } = setupTile();

    rightClick(xtermEl);
    // The right button does not reach xterm, so neither does its focus();
    // without this call the tile under the menu would stay unfocused.
    expect(hoisted.focusCalls).toBe(1);

    pressInMenu("Escape");
    expect(terminalMenu()).toBeNull();
    expect(hoisted.focusCalls).toBe(2);
  });

  // Without this, the next key press would land on <body>. The entries
  // "Find…" (the focus goes into the search field) and "Paste" handle the
  // focus differently and have tests of their own.
  it.each([
    ["Escape", () => pressInMenu("Escape")],
    ["Tab", () => pressInMenu("Tab")],
    ["a chosen entry", () => menuItem("Select all").click()],
    ["a mouse press outside", () => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }))],
  ])("puts the focus back into the terminal: %s", (_name, closeMenu) => {
    const { container, xtermEl } = setupTile();
    rightClick(xtermEl);
    expect(container.contains(document.activeElement)).toBe(false); // in the menu

    closeMenu();

    expect(terminalMenu()).toBeNull();
    expect(document.activeElement).toBe(container.querySelector(".xterm-helper-textarea"));
  });

  it("closes an open menu on dispose and gives the disposed terminal no focus", () => {
    const { xtermEl, handle } = setupTile();
    rightClick(xtermEl);
    const focusBefore = hoisted.focusCalls;

    handle.dispose();

    expect(terminalMenu()).toBeNull();
    expect(hoisted.focusCalls).toBe(focusBefore);
  });

  it("opens no menu without menu texts, but still prevents the browser menu", () => {
    const { xtermEl } = setupTile({ menuTexts: undefined });

    const event = rightClick(xtermEl);

    expect(event.defaultPrevented).toBe(true);
    expect(terminalMenu()).toBeNull();
  });

  it("leaves the right button in the search field to the browser (the native edit menu)", () => {
    const { container } = setupTile();
    fireKey({ key: "f", ctrlKey: true, shiftKey: true });
    const input = container.querySelector("input") as HTMLInputElement;
    let mouseDownReached = false;
    input.addEventListener("mousedown", () => {
      mouseDownReached = true;
    });

    const event = rightClick(input);
    input.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));

    expect(event.defaultPrevented).toBe(false);
    expect(terminalMenu()).toBeNull();
    expect(mouseDownReached).toBe(true);
  });

  // Besides the field, the bar has buttons and a counter; a right click on
  // them opens the terminal menu as little as one into the field.
  it("leaves the right button on the whole search bar to the browser, not only in the field", () => {
    const { container } = setupTile();
    fireKey({ key: "f", ctrlKey: true, shiftKey: true });
    const overlay = container.querySelector(".terminal-search-overlay") as HTMLElement;
    let mouseDownReached = false;
    overlay.addEventListener("mousedown", () => {
      mouseDownReached = true;
    });

    const event = rightClick(overlay);
    overlay.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));

    expect(event.defaultPrevented).toBe(false);
    expect(terminalMenu()).toBeNull();
    expect(mouseDownReached).toBe(true);
  });

  it.each([
    ["a button", 'button[data-action="next"]'],
    ["the counter", ".terminal-search-count"],
  ])("leaves the right button on %s of the bar to the browser", (_name, selector) => {
    const { container } = setupTile();
    fireKey({ key: "f", ctrlKey: true, shiftKey: true });
    const target = container.querySelector(selector) as HTMLElement;
    let mouseDownReached = false;
    target.addEventListener("mousedown", () => {
      mouseDownReached = true;
    });

    const event = rightClick(target);
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));

    expect(event.defaultPrevented).toBe(false);
    expect(terminalMenu()).toBeNull();
    expect(mouseDownReached).toBe(true);
  });

  // The contract between the two modules: `terminal.ts` keeps the right
  // button, `auxclick` included, away from everything above the tile, and a
  // right click produces no `click`; so the sidebar closes its host menu from
  // a `mousedown` listener of its own in the capture phase. Checked with the
  // real terminal and the real sidebar, not with stand-ins for either.
  it("closes an open host menu of the sidebar on a right click in the terminal", () => {
    const state = new AppState();
    state.upsertHost({
      id: "h1", runtimeId: "r-h1", label: "h1", hostname: "10.0.0.1", user: "u", port: 22,
      keyPath: null, authKind: "agent", state: "connected", error: null, expanded: true,
      lastCwd: "/tmp", sessions: [],
    });
    const sidebarEl = document.createElement("div");
    document.body.appendChild(sidebarEl);
    const sidebar = mountSidebar(sidebarEl, state, {
      onConnectHost: vi.fn(), onDisconnectHost: vi.fn(), onEditHost: vi.fn(), onRemoveHost: vi.fn(),
      onReloadSessions: vi.fn(), onNewSession: vi.fn(), onOpenSession: vi.fn(), onCloseSession: vi.fn(),
      onKillSession: vi.fn(), onAddHost: vi.fn(), onOpenSettings: vi.fn(), onCollapse: vi.fn(),
      onQuickOpen: vi.fn(), onNextWaiting: vi.fn(),
    });
    try {
      const { xtermEl } = setupTile();
      sidebarEl.querySelector<HTMLElement>(".host-menu-btn")?.click();
      const hostMenu = () => document.querySelector(".sb-menu:not(.terminal-menu)");
      expect(hostMenu()).not.toBeNull();

      // The real sequence of a right click, without `click`.
      xtermEl.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 2 }));
      xtermEl.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 2 }));
      rightClick(xtermEl);

      expect(hostMenu()).toBeNull();
      expect(terminalMenu()).not.toBeNull();
    } finally {
      sidebar.dispose();
    }
  });

  it("a second right click with the menu open replaces it: exactly one menu, at the new pointer, with the focus in it", () => {
    const { xtermEl } = setupTile();
    rightClick(xtermEl, { clientX: 120, clientY: 60 });
    const first = terminalMenu();

    // Without a mouse press before it, as with a right click from the
    // keyboard.
    rightClick(xtermEl, { clientX: 300, clientY: 200 });

    expect(document.querySelectorAll(".terminal-menu")).toHaveLength(1);
    expect(first?.isConnected).toBe(false);
    expect(terminalMenu()?.style.left).toBe("300px");
    expect(terminalMenu()?.style.top).toBe("200px");
    // Were the old menu closed only AFTER the new one is built, its onClose
    // would pull the focus into the terminal, and the new one would close
    // itself.
    expect(terminalMenu()?.contains(document.activeElement)).toBe(true);
  });

  // `grid.ts` mounts a fresh terminal of the same session into the same
  // element again (when the tile reattaches, or its host has a new
  // connection). A listener of the disposed handle would stay in memory with
  // its terminal and keep stopping the right button.
  it("gives the right button back to the element on dispose", () => {
    const { xtermEl, handle } = setupTile();
    const reached: number[] = [];
    xtermEl.addEventListener("mousedown", (e) => reached.push((e as MouseEvent).button));
    handle.dispose();

    const event = rightClick(xtermEl);
    xtermEl.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 2 }));

    expect(event.defaultPrevented).toBe(false);
    expect(reached).toEqual([2]);
  });

  // The listeners on the document and the window are the ones that do not go
  // away by themselves: an element is discarded at some point, `document` and
  // `window` never. All that shows from outside is that each one is bound to a
  // signal that `dispose()` aborts.
  it("binds every listener on the document and the window to a signal that dispose aborts", () => {
    const atDocument = vi.spyOn(document, "addEventListener");
    const atWindow = vi.spyOn(window, "addEventListener");
    try {
      const { handle } = setupTile();
      const added = [
        ...atDocument.mock.calls.filter(([type]) => type === "mousedown" || type === "mouseup"),
        ...atWindow.mock.calls.filter(([type]) => type === "blur"),
      ];
      // Press and release on the document, loss of focus on the window.
      expect(added.map(([type]) => type).sort()).toEqual(["blur", "mousedown", "mouseup"]);
      const signals = added.map(([, , options]) => (options as AddEventListenerOptions).signal);
      expect(signals.every((signal) => signal?.aborted === false)).toBe(true);

      handle.dispose();

      expect(signals.every((signal) => signal?.aborted === true)).toBe(true);
    } finally {
      atDocument.mockRestore();
      atWindow.mockRestore();
    }
  });
});

describe("mountTerminal: menu entries and the Copy/Paste mode (UX spec §6.3)", () => {
  it("Copy copies the selection, clears it and reports onCopied", async () => {
    const { xtermEl, onCopied } = setupTile();
    hoisted.selection = "selected text";
    rightClick(xtermEl);

    menuItem("Copy").click();
    await flush();

    expect(clipboardWriteText).toHaveBeenCalledExactlyOnceWith("selected text");
    expect(hoisted.clearSelectionCalls).toBe(1);
    expect(onCopied).toHaveBeenCalledOnce();
    expect(terminalMenu()).toBeNull();
  });

  it("a greyed-out Copy copies nothing and leaves the menu open", () => {
    const { xtermEl } = setupTile();
    rightClick(xtermEl);

    menuItem("Copy").click();

    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(terminalMenu()).not.toBeNull();
  });

  it("Paste reads the clipboard and inserts it through term.paste", async () => {
    clipboardReadText.mockResolvedValue("from clipboard");
    const { xtermEl } = setupTile();
    // Attached first: before that, the tile inserts nothing.
    await flush();
    rightClick(xtermEl);

    menuItem("Paste").click();
    await flush();

    expect(clipboardReadText).toHaveBeenCalledOnce();
    expect(hoisted.pasteCalls).toEqual(["from clipboard"]);
  });

  it("Paste reports a failed read as the kind paste and inserts nothing", async () => {
    clipboardReadText.mockRejectedValue(new Error("Read permission denied."));
    const { xtermEl, onError } = setupTile();
    rightClick(xtermEl);

    menuItem("Paste").click();
    await flush();

    expect(onError).toHaveBeenCalledExactlyOnceWith({ kind: "paste", detail: "Error: Read permission denied." });
    expect(hoisted.pasteCalls).toEqual([]);
  });

  it("Paste does not insert an empty clipboard (else empty bracketed-paste markers would go to the program)", async () => {
    clipboardReadText.mockResolvedValue("");
    const { xtermEl } = setupTile();
    rightClick(xtermEl);

    menuItem("Paste").click();
    await flush();

    expect(hoisted.pasteCalls).toEqual([]);
  });

  it("Paste reports no failed read after dispose", async () => {
    let rejectRead!: (reason: Error) => void;
    clipboardReadText.mockReturnValue(
      new Promise<string>((_, reject) => {
        rejectRead = reject;
      }),
    );
    const { xtermEl, handle, onError } = setupTile();
    rightClick(xtermEl);
    menuItem("Paste").click();

    handle.dispose();
    rejectRead(new Error("Read permission denied."));
    await flush();

    expect(clipboardReadText).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it("Paste inserts nothing after dispose", async () => {
    const reading = deferred<string>();
    clipboardReadText.mockReturnValue(reading.promise);
    const { xtermEl, handle } = setupTile();
    rightClick(xtermEl);
    menuItem("Paste").click();

    handle.dispose();
    reading.resolve("late");
    await flush();

    expect(hoisted.pasteCalls).toEqual([]);
  });

  it("Select all selects the whole buffer", () => {
    const { xtermEl } = setupTile();
    rightClick(xtermEl);

    menuItem("Select all").click();

    expect(hoisted.selectAllCalls).toBe(1);
  });

  it("Find… opens the search field with the focus in it; an open field stays open", () => {
    const { container, xtermEl } = setupTile();
    rightClick(xtermEl);

    menuItem("Find…").click();

    const input = container.querySelector("input");
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);

    // A second go with the field open: a toggle would close it.
    const elsewhere = document.createElement("input");
    document.body.appendChild(elsewhere);
    elsewhere.focus();
    rightClick(xtermEl);
    menuItem("Find…").click();

    expect(container.querySelectorAll("input")).toHaveLength(1);
    expect(document.activeElement).toBe(input);
  });

  it("with onMoveTile shows two entries for moving, greyed out at the edge (spec 2026-10-19 §5.4)", () => {
    const onMoveTile = vi.fn();
    const { xtermEl } = setupTile({ onMoveTile, canMoveTile: (delta) => delta === 1 });
    rightClick(xtermEl);
    expect(menuItem("Move to previous position").getAttribute("aria-disabled")).toBe("true");
    expect(menuItem("Move to next position").getAttribute("aria-disabled")).not.toBe("true");
    menuItem("Move to next position").click();
    expect(onMoveTile).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("without onMoveTile there are still the four entries", () => {
    const { xtermEl } = setupTile();
    rightClick(xtermEl);
    expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(4);
  });

  it("Move to previous position calls onMoveTile with -1; without canMoveTile both entries are enabled", () => {
    const onMoveTile = vi.fn();
    const { xtermEl } = setupTile({ onMoveTile });
    rightClick(xtermEl);
    expect(menuItem("Move to previous position").getAttribute("aria-disabled")).not.toBe("true");
    expect(menuItem("Move to next position").getAttribute("aria-disabled")).not.toBe("true");
    const shortcutOf = (label: string) => menuItem(label).querySelector(".terminal-menu-shortcut")?.textContent;
    expect(shortcutOf("Move to previous position")).toBe("Ctrl+Shift+PageUp");
    expect(shortcutOf("Move to next position")).toBe("Ctrl+Shift+PageDown");
    menuItem("Move to previous position").click();
    expect(onMoveTile).toHaveBeenCalledExactlyOnceWith(-1);
  });

  it("Copy/Paste mode: with a selection, copies and clears the selection, without a menu", async () => {
    setTerminalPrefs({ rightClick: "paste" });
    const { xtermEl, onCopied } = setupTile();
    hoisted.selection = "selected text";

    const event = rightClick(xtermEl);
    await flush();

    expect(event.defaultPrevented).toBe(true);
    expect(terminalMenu()).toBeNull();
    expect(clipboardWriteText).toHaveBeenCalledExactlyOnceWith("selected text");
    expect(hoisted.clearSelectionCalls).toBe(1);
    expect(clipboardReadText).not.toHaveBeenCalled();
    expect(onCopied).toHaveBeenCalledOnce();
  });

  it.each([
    ["without a selection", false],
    ["with a selection of only whitespace", true],
  ])("Copy/Paste mode: pastes %s", async (_name, blank) => {
    setTerminalPrefs({ rightClick: "paste" });
    clipboardReadText.mockResolvedValue("from clipboard");
    const { xtermEl } = setupTile();
    hoisted.blankSelection = blank;
    await flush();

    rightClick(xtermEl);
    await flush();

    expect(terminalMenu()).toBeNull();
    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(clipboardReadText).toHaveBeenCalledOnce();
    expect(hoisted.pasteCalls).toEqual(["from clipboard"]);
  });

  it("Copy/Paste mode: a failed read goes to onError as the kind paste", async () => {
    setTerminalPrefs({ rightClick: "paste" });
    clipboardReadText.mockRejectedValue(new Error("Read permission denied."));
    const { xtermEl, onError } = setupTile();

    rightClick(xtermEl);
    await flush();

    expect(onError).toHaveBeenCalledExactlyOnceWith({ kind: "paste", detail: "Error: Read permission denied." });
  });

  it("reads the setting \"Right click\" on every right click, also after mounting", async () => {
    const { xtermEl } = setupTile();
    clipboardReadText.mockResolvedValue("from clipboard");
    await flush();

    rightClick(xtermEl);
    expect(terminalMenu()).not.toBeNull();
    pressInMenu("Escape");

    setTerminalPrefs({ rightClick: "paste" });
    rightClick(xtermEl);
    await flush();
    expect(terminalMenu()).toBeNull();
    expect(hoisted.pasteCalls).toEqual(["from clipboard"]);

    setTerminalPrefs({ rightClick: "menu" });
    rightClick(xtermEl);
    expect(terminalMenu()).not.toBeNull();
  });
});

describe("mountTerminal: Copy on select (UX spec §6.4)", () => {
  // Copying follows a press IN THIS tile, never a mouseup that merely
  // arrives: otherwise a second tile with a selection still showing would
  // overwrite the clipboard on every release over it.
  function press(target: EventTarget, init: MouseEventInit = {}): void {
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ...init }));
  }

  function mouseUp(target: EventTarget, init: MouseEventInit = {}): void {
    target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0, ...init }));
  }

  /** A click or drag within a tile: press and release on the same element. */
  function click(target: EventTarget, init: MouseEventInit = {}): void {
    press(target, init);
    mouseUp(target, init);
  }

  it.each([1, 2, 3])("copies on releasing the left button (click %i), keeps the selection and reports onCopied", async (detail) => {
    setTerminalPrefs({ copyOnSelect: true });
    const { xtermEl, onCopied } = setupTile();
    hoisted.selection = "selected text";

    click(xtermEl, { detail });
    await flush();

    expect(clipboardWriteText).toHaveBeenCalledExactlyOnceWith("selected text");
    // Unlike Ctrl+C: the selection stays visible (UX spec §6.4).
    expect(hoisted.clearSelectionCalls).toBe(0);
    expect(onCopied).toHaveBeenCalledOnce();
  });

  it("copies nothing without selected text, not even with a selection of blanks only", () => {
    setTerminalPrefs({ copyOnSelect: true });
    const { xtermEl } = setupTile();

    click(xtermEl);
    hoisted.blankSelection = true;
    click(xtermEl);

    expect(clipboardWriteText).not.toHaveBeenCalled();
  });

  it("never copies with the default setting (off)", () => {
    const { xtermEl } = setupTile();
    hoisted.selection = "selected text";

    click(xtermEl);

    expect(clipboardWriteText).not.toHaveBeenCalled();
  });

  it("reads the setting on every release, also after mounting", () => {
    const { xtermEl } = setupTile();
    hoisted.selection = "selected text";

    click(xtermEl);
    expect(clipboardWriteText).not.toHaveBeenCalled();

    setTerminalPrefs({ copyOnSelect: true });
    click(xtermEl);
    expect(clipboardWriteText).toHaveBeenCalledOnce();

    setTerminalPrefs({ copyOnSelect: false });
    click(xtermEl);
    expect(clipboardWriteText).toHaveBeenCalledOnce();
  });

  it("copies only on releasing the LEFT button", () => {
    setTerminalPrefs({ copyOnSelect: true });
    const { xtermEl } = setupTile();
    hoisted.selection = "selected text";

    press(xtermEl);
    mouseUp(xtermEl, { button: 1 });
    mouseUp(xtermEl, { button: 2 });
    expect(clipboardWriteText).not.toHaveBeenCalled();

    // The other buttons do not use up the press.
    mouseUp(xtermEl);
    expect(clipboardWriteText).toHaveBeenCalledOnce();
  });

  it("does not copy when the search sets a selection: copying happens only on release", () => {
    setTerminalPrefs({ copyOnSelect: true });
    const { container, xtermEl } = setupTile();
    fireKey({ key: "f", ctrlKey: true, shiftKey: true });
    const input = container.querySelector("input") as HTMLInputElement;
    input.value = "needle";

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    // The search has selected the match and fired onSelectionChange.
    expect(hoisted.searchCalls).toEqual([{ type: "next", term: "needle" }]);
    expect(hoisted.selection).toBe("needle");
    expect(clipboardWriteText).not.toHaveBeenCalled();

    // Control: a click in the terminal does copy the same selection.
    click(xtermEl);
    expect(clipboardWriteText).toHaveBeenCalledExactlyOnceWith("needle");
  });

  it("does not copy after a press in the search bar", () => {
    setTerminalPrefs({ copyOnSelect: true });
    const { container, xtermEl } = setupTile();
    hoisted.selection = "selected text";
    fireKey({ key: "f", ctrlKey: true, shiftKey: true });
    const input = container.querySelector("input") as HTMLInputElement;
    const overlay = container.querySelector(".terminal-search-overlay") as HTMLElement;

    click(input);
    click(overlay);
    press(input);
    mouseUp(xtermEl);

    expect(clipboardWriteText).not.toHaveBeenCalled();
  });

  it("copies when the button is released over the search bar after a press in the terminal", () => {
    setTerminalPrefs({ copyOnSelect: true });
    const { container, xtermEl } = setupTile();
    hoisted.selection = "dragged text";
    fireKey({ key: "f", ctrlKey: true, shiftKey: true });

    press(xtermEl);
    mouseUp(container.querySelector("input") as HTMLInputElement);

    // Where the press was decides the target, not the release.
    expect(clipboardWriteText).toHaveBeenCalledExactlyOnceWith("dragged text");
  });

  it("reports a failed write as the kind copy", async () => {
    setTerminalPrefs({ copyOnSelect: true });
    clipboardWriteText.mockRejectedValue(new Error("Document is not focused."));
    const { xtermEl, onError, onCopied } = setupTile();
    hoisted.selection = "selected text";

    click(xtermEl);
    await flush();

    expect(onError).toHaveBeenCalledExactlyOnceWith({ kind: "copy", detail: "Error: Document is not focused." });
    expect(onCopied).not.toHaveBeenCalled();
  });

  it("reports no onCopied when the view was disposed before the copy finished", async () => {
    setTerminalPrefs({ copyOnSelect: true });
    const { xtermEl, onCopied, handle } = setupTile();
    hoisted.selection = "selected text";

    click(xtermEl);
    handle.dispose();
    await flush();

    expect(clipboardWriteText).toHaveBeenCalledOnce();
    expect(onCopied).not.toHaveBeenCalled();
  });

  // Dragging over the edge: xterm then follows the mouse on the document,
  // and the mouseup hits an element OUTSIDE the container.
  describe("release outside the terminal", () => {
    it("copies when the press was in the terminal", () => {
      setTerminalPrefs({ copyOnSelect: true });
      const { xtermEl } = setupTile();
      hoisted.selection = "dragged text";

      press(xtermEl);
      mouseUp(document.body);

      expect(clipboardWriteText).toHaveBeenCalledExactlyOnceWith("dragged text");
    });

    it("does not copy when the press was not in the terminal", () => {
      setTerminalPrefs({ copyOnSelect: true });
      setupTile();
      hoisted.selection = "old selection";

      mouseUp(document.body);

      expect(clipboardWriteText).not.toHaveBeenCalled();
    });

    it("holds for ONE release only: the next one outside copies nothing", () => {
      setTerminalPrefs({ copyOnSelect: true });
      const { xtermEl } = setupTile();
      hoisted.selection = "dragged text";

      press(xtermEl);
      mouseUp(document.body);
      mouseUp(document.body);

      expect(clipboardWriteText).toHaveBeenCalledOnce();
    });

    it("copies exactly once on a release in the same terminal", () => {
      setTerminalPrefs({ copyOnSelect: true });
      const { xtermEl } = setupTile();
      hoisted.selection = "selected text";

      press(xtermEl);
      mouseUp(xtermEl);

      expect(clipboardWriteText).toHaveBeenCalledOnce();
    });

    it("does not copy when the button is pressed outside and released in the terminal", () => {
      setTerminalPrefs({ copyOnSelect: true });
      const { xtermEl } = setupTile();
      // The selection still showing does not belong to this gesture.
      hoisted.selection = "old selection";

      press(document.body);
      mouseUp(xtermEl);

      expect(clipboardWriteText).not.toHaveBeenCalled();
    });
  });

  // Several tiles are in the document at once, each with a selection of its
  // own that may still show. Each one listens on the document; the tile in
  // which the press was copies, no other.
  describe("two tiles side by side", () => {
    function twoTiles() {
      setTerminalPrefs({ copyOnSelect: true });
      const a = setupTile();
      const b = setupTile();
      hoisted.terminals[0].ownSelection = "text of A";
      hoisted.terminals[1].ownSelection = "stale selection of B";
      return { a, b };
    }

    it("press in A, release over B: copies only A, and only A reports Copied", async () => {
      const { a, b } = twoTiles();

      press(a.xtermEl);
      mouseUp(b.xtermEl);
      await flush();

      // B's old selection must not overwrite A's copy.
      expect(clipboardWriteText).toHaveBeenCalledExactlyOnceWith("text of A");
      expect(a.onCopied).toHaveBeenCalledOnce();
      expect(b.onCopied).not.toHaveBeenCalled();
    });

    it("press and release in B: copies only B", async () => {
      const { a, b } = twoTiles();

      click(b.xtermEl);
      await flush();

      expect(clipboardWriteText).toHaveBeenCalledExactlyOnceWith("stale selection of B");
      expect(a.onCopied).not.toHaveBeenCalled();
      expect(b.onCopied).toHaveBeenCalledOnce();
    });

    it("press outside every tile, release over B: copies nothing", () => {
      const { b } = twoTiles();

      press(document.body);
      mouseUp(b.xtermEl);

      expect(clipboardWriteText).not.toHaveBeenCalled();
    });
  });

  // A mouseup that never arrives (Alt+Tab in the middle of a drag) must not
  // leave a tile armed for good: otherwise the next release anywhere would
  // copy its old selection.
  describe("a lost release", () => {
    it("losing the window focus disarms", () => {
      setTerminalPrefs({ copyOnSelect: true });
      const { xtermEl } = setupTile();
      hoisted.selection = "dragged text";

      press(xtermEl);
      window.dispatchEvent(new Event("blur"));
      mouseUp(document.body);

      expect(clipboardWriteText).not.toHaveBeenCalled();
    });

    it("the next press elsewhere decides anew: then only the tile it was in copies", () => {
      setTerminalPrefs({ copyOnSelect: true });
      const a = setupTile();
      const b = setupTile();
      hoisted.terminals[0].ownSelection = "text of A";
      hoisted.terminals[1].ownSelection = "text of B";

      press(a.xtermEl); // its mouseup never arrives
      click(b.xtermEl);

      expect(clipboardWriteText).toHaveBeenCalledExactlyOnceWith("text of B");
    });
  });
});

describe("mountTerminal: the search bar must not change the box FitAddon measures", () => {
  // The search bar (`views/terminal-search.ts`) appends itself to `el`, the
  // element the caller mounts into: in production `.tile-terminal`, the mount
  // point of a tile in `grid.ts`. That is `term.element.parentElement`, whose
  // computed width and height `FitAddon` (and `FitWithoutScrollbar` in
  // `terminal-fit.ts`) reads on every fit. Only `position: absolute` (the
  // rule `.terminal-search-overlay` in `src/styles.css`) keeps the bar out of
  // the normal layout flow. Without it, a block child in the flow could
  // change the measured box, the next fit would go by another size, and
  // `resize_terminal` would go out: the ESC[3J risk V12 of spec 2026-07-25.
  //
  // jsdom computes no box layout: `getBoundingClientRect`, `clientWidth` and
  // `clientHeight` are 0 for every element, whatever the CSS (tried out). A
  // test that compared the measured size itself would be the same before and
  // after a regression (always 0) and could prove nothing. But jsdom does
  // resolve `getComputedStyle` against a real style sheet attached with
  // `<style>` (also tried out). So this test loads the REAL content of
  // `src/styles.css` (not a copy of the rule) and checks the cause itself:
  // that the shipped rule does set the bar to `position: absolute`. That
  // catches both ways to regress, the rule removed from the style sheet or
  // `views/terminal-search.ts` giving the bar another class name, because in
  // both cases the rule no longer applies and `getComputedStyle(...).position`
  // falls back to the default (`"static"`).
  beforeAll(() => {
    // The path is relative to `cwd` on purpose: `import.meta.url` gave no
    // valid `file:` URL under this Vitest setup (tried out), and the tests run
    // from the project root (`npm test`, see `package.json`).
    const cssText = appCss;
    const styleEl = document.createElement("style");
    styleEl.textContent = cssText;
    document.head.appendChild(styleEl);
  });

  it("sets .terminal-search-overlay to position: absolute, the invariant that actually keeps resizes safe", () => {
    const container = document.createElement("div");
    mount(container, "host-1", "sess-1");

    fireKey({ key: "f", ctrlKey: true, shiftKey: true });
    const overlay = container.querySelector(".terminal-search-overlay");
    expect(overlay).not.toBeNull();
    expect(getComputedStyle(overlay as Element).position).toBe("absolute");
  });

  it("sets .tile-terminal to position: relative, only the visual anchor and NOT a resize safeguard of its own", () => {
    // Apart from the assertion above: `position: relative` on the container
    // only decides WHAT `position: absolute` on the bar refers to (the top
    // right IN the container instead of the nearest positioned ancestor).
    // Were this rule lost, only the bar's place on the screen would change,
    // NOT the box `FitAddon` measures, because `absolute` alone already takes
    // the bar out of the layout flow.
    //
    // `.tile-terminal`, because `grid.ts` mounts every tile into an element of
    // this class: the mount point in production, whose CSS rule this test
    // checks.
    const container = document.createElement("div");
    container.className = "tile-terminal";
    document.body.appendChild(container);
    try {
      expect(getComputedStyle(container).position).toBe("relative");
    } finally {
      container.remove();
    }
  });
});

describe("mountTerminal: no resize on a switch (dispose() and mounting the same session again)", () => {
  it("sends no resize_terminal when the same session is mounted again after dispose()", async () => {
    // The case: a view is disposed and the same session is mounted again
    // later (`grid.ts` does so when a tile reattaches or its host has a new
    // connection). `open_terminal` on the new mount already carries the size
    // in the PTY request; an extra `resize_terminal` just for the switch would
    // be an ESC[3J risk (V12) of no use at all.
    const container = document.createElement("div");
    const first = mount(container, "host-1", "sess-1");
    await Promise.resolve();
    await Promise.resolve();
    first.dispose();

    mount(container, "host-1", "sess-1");
    await Promise.resolve();
    await Promise.resolve();

    expect(
      invokeMock.mock.calls.some(([command]) => command === "resize_terminal"),
    ).toBe(false);
    expect(
      invokeMock.mock.calls.filter(([command]) => command === "open_terminal"),
    ).toHaveLength(2);
  });

  it("acknowledges on a switch (dispose while bytes are pending) and closes the channel", async () => {
    // The trailing ack (see "the trailing ack on dispose()" above) in the
    // case of a switch: it must take effect when the view goes, not only
    // exist. And `dispose()` closes the PTY channel too.
    let capturedListener: Listener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") capturedListener = handler as Listener;
      return Promise.resolve(vi.fn());
    });

    const handle = mount(document.createElement("div"), "host-1", "sess-1");
    await flush(); // open_terminal has gone out: only then does dispose close
    capturedListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1", bytes: [1, 2, 3] } });

    handle.dispose();

    const ackCalls = invokeMock.mock.calls.filter(([command]) => command === "ack_output");
    expect(ackCalls).toHaveLength(1);
    expect((ackCalls[0][1] as { byteCount: number }).byteCount).toBe(3);
    expect(
      invokeMock.mock.calls.some(([command]) => command === "close_terminal"),
    ).toBe(true);
  });
});

// Rust emits `terminal://connection-lost` when the pump task, on cleaning
// up, finds that nobody else has removed the terminal entry before it (see
// `OutputSink::connection_lost` in `commands.rs`). These tests check only the
// wiring in the WebView: lock the input (`term.options.disableStdin = true`)
// and call `onConnectionLost`, for the RIGHT session, not for every one.
describe("mountTerminal: terminal://connection-lost", () => {
  it("locks the input and calls onConnectionLost when a connection loss arrives for this session", () => {
    let capturedLostListener: LostListener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://connection-lost") capturedLostListener = handler as LostListener;
      return Promise.resolve(vi.fn());
    });

    const onConnectionLost = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", undefined, { onConnectionLost });
    expect(capturedLostListener).toBeDefined();

    expect(hoisted.lastOptions?.disableStdin).toBe(false);
    capturedLostListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1" } });

    expect(hoisted.lastOptions?.disableStdin).toBe(true);
    expect(onConnectionLost).toHaveBeenCalledTimes(1);
  });

  it("ignores a connection loss for another session", () => {
    let capturedLostListener: LostListener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://connection-lost") capturedLostListener = handler as LostListener;
      return Promise.resolve(vi.fn());
    });

    const onConnectionLost = vi.fn();
    mount(document.createElement("div"), "host-1", "sess-1", undefined, { onConnectionLost });

    capturedLostListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-OTHER" } });

    expect(hoisted.lastOptions?.disableStdin).toBe(false);
    expect(onConnectionLost).not.toHaveBeenCalled();
  });

  // Closing a tile (Ctrl+Shift+W) has `grid.ts` dispose its
  // `TerminalHandle`. If the connection really dies after the view is
  // disposed (say, the user pressed Ctrl+Shift+W just before), the late event
  // must neither touch the disposed `term` nor call `onConnectionLost`: the
  // same guard as in the test "writes nothing for an event that arrives after
  // dispose() has run" for `terminal://output`.
  it("no longer reacts to a connection loss that arrives after dispose() has run", () => {
    let capturedLostListener: LostListener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://connection-lost") capturedLostListener = handler as LostListener;
      return Promise.resolve(vi.fn());
    });

    const onConnectionLost = vi.fn();
    const handle = mount(document.createElement("div"), "host-1", "sess-1", undefined, {
      onConnectionLost,
    });
    handle.dispose();

    capturedLostListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1" } });

    expect(hoisted.lastOptions?.disableStdin).toBe(false);
    expect(onConnectionLost).not.toHaveBeenCalled();
  });

  it("does NOT lock the input when the connection loss concerns another host", () => {
    let capturedLostListener: LostListener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://connection-lost") capturedLostListener = handler as LostListener;
      return Promise.resolve(vi.fn());
    });

    const handle = mount(document.createElement("div"), "host-2", "gleich", undefined, {});

    // Two hosts may have tmux sessions of the same name (spec 2026-07-25 §4.3).
    // A filter that compared only `session` would apply this event to the
    // terminal of "host-2" as well; so `terminal.ts` also compares
    // `event.payload.host_id` with its own `hostId`.
    capturedLostListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "gleich" } });

    expect(hoisted.lastOptions?.disableStdin).not.toBe(true);
    handle.dispose();
  });

  // The refit that the lock strip triggers after a connection loss (the
  // layout around the display changes) would meet a terminal entry in the
  // backend that is already removed. So `resize_terminal` must no longer go
  // out for THIS tile at all.
  it("sends no resize_terminal after connection-lost", async () => {
    vi.useFakeTimers();
    let lost: LostListener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://connection-lost") lost = handler as LostListener;
      return Promise.resolve(vi.fn());
    });
    const handle = mount(document.createElement("div"), "host-1", "sess-1", undefined, {});
    // Attached: before that, a refit sends nothing anyway, and the test would
    // pass even without the `channelClosed` flag.
    await flush();
    lost?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "sess-1" } });
    invokeMock.mockClear();
    // The line `hoisted.size = ...` below is needed: without a REAL change of
    // size, the same-size guard (`lastSentCols`/`lastSentRows`) already holds
    // the `resize_terminal` back, and the test would pass even WITHOUT the
    // `channelClosed` flag, so it would prove nothing about it. The same
    // values as in the other resize tests above.
    hoisted.size = { cols: 100, rows: 30 };
    handle.refit();
    vi.advanceTimersByTime(1000);
    expect(invokeMock).not.toHaveBeenCalledWith("resize_terminal", expect.anything());
    handle.dispose();
    vi.useRealTimers();
  });
});

// `terminal://output` compares the host too, as `terminal://connection-lost`
// does (test above): two hosts may have tmux sessions of the same name (spec
// 2026-07-25 §4.3), and a filter that checked only `session` would write
// another host's output into this tile.
describe("mountTerminal: terminal://output compares the host too", () => {
  it("does NOT write output of another host with a session of the same name into the terminal", () => {
    type OutputListener = (event: {
      payload: { host_id: string; open_id: string; session: string; bytes: number[] };
    }) => void;
    let capturedOutputListener: OutputListener | undefined;
    listenMock.mockImplementation((event, handler) => {
      if (event === "terminal://output") capturedOutputListener = handler as OutputListener;
      return Promise.resolve(vi.fn());
    });

    const handle = mount(document.createElement("div"), "host-2", "gleich", undefined, {});
    hoisted.writeCalls.length = 0;

    capturedOutputListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-1", session: "gleich", bytes: [65] } });
    expect(hoisted.writeCalls).toHaveLength(0);

    capturedOutputListener?.({ payload: { open_id: FIXED_OPEN_ID, host_id: "host-2", session: "gleich", bytes: [65] } });
    expect(hoisted.writeCalls).toHaveLength(1);
    handle.dispose();
  });
});

/** Puts `visible` as the only line into the buffer and returns the range
 * xterm reports for an OSC 8 link over exactly this text (1-based, end
 * included). */
function showInBuffer(visible: string): MockBufferRange {
  hoisted.bufferLines = [visible];
  return { start: { x: 1, y: 1 }, end: { x: visible.length, y: 1 } };
}

// UX spec §6.5: links open only with Ctrl+click, through the command
// `open_link` (Rust checks the scheme, the characters and the length once
// more). Two ways lead there: the WebLinks addon for text that looks like a
// URL, and the `linkHandler` for OSC 8 links (`ESC]8;;url`). Both follow the
// same rule. A click without Ctrl does nothing, and a link never opens
// through `window.open`: WebView2 swallows that.
//
// An attacker can steer terminal output (spec 2026-07-25 §8.3). The
// `linkHandler` replaces xterm's `defaultActivate` COMPLETELY (see
// `OscLinkProvider` in `@xterm/xterm`), so the tests check both that unsafe
// schemes are turned down AND that http and https do arrive.
describe("mountTerminal: links only with Ctrl+click (UX spec §6.5)", () => {
  type LinkEvent = (event: MouseEvent, uri: string) => void;
  type OscLinkEvent = (event: MouseEvent, uri: string, range: MockBufferRange) => void;

  /** The callback, or a loud error: a callback that was never registered
   * would let every "does nothing" assertion below pass by itself. */
  function must(callback: LinkEvent | undefined, what: string): LinkEvent {
    if (!callback) throw new Error(`${what} is not registered`);
    return callback;
  }

  /** Like `must`, for the `linkHandler`: for OSC 8, xterm calls it with the
   * range of the visible text. Here the text shows exactly the target, the
   * case in which the same rule holds as for the addon. */
  function mustShowingUri(callback: OscLinkEvent | undefined, what: string): LinkEvent {
    if (!callback) throw new Error(`${what} is not registered`);
    return (event, uri) => callback(event, uri, showInBuffer(uri));
  }

  const ways: Array<{
    name: string;
    activate: () => LinkEvent;
    hover: () => LinkEvent;
    leave: () => LinkEvent;
  }> = [
    {
      name: "WebLinks addon",
      activate: () => must(hoisted.webLinks.handler, "WebLinks addon"),
      hover: () => must(hoisted.webLinks.options?.hover, "hover of the WebLinks addon"),
      leave: () => must(hoisted.webLinks.options?.leave, "leave of the WebLinks addon"),
    },
    {
      name: "OSC 8 link (linkHandler)",
      activate: () => mustShowingUri(hoisted.lastOptions?.linkHandler?.activate, "linkHandler.activate"),
      hover: () => mustShowingUri(hoisted.lastOptions?.linkHandler?.hover, "linkHandler.hover"),
      leave: () => mustShowingUri(hoisted.lastOptions?.linkHandler?.leave, "linkHandler.leave"),
    },
  ];

  const mouseUp = (init: MouseEventInit = {}) =>
    new MouseEvent("mouseup", { bubbles: true, cancelable: true, ...init });
  const openLinkCalls = () => invokeMock.mock.calls.filter(([command]) => command === "open_link");

  /** `window.open` must never be called; the spy is there in every test. */
  let windowOpen: MockInstance<typeof window.open>;
  beforeEach(() => {
    windowOpen = vi.spyOn(window, "open").mockImplementation(() => null);
  });
  afterEach(() => {
    expect(windowOpen).not.toHaveBeenCalled();
    windowOpen.mockRestore();
  });

  it("loads the WebLinks addon and the linkHandler", () => {
    mount(document.createElement("div"), "host-1", "sess-1");

    for (const way of ways) expect(way.activate(), way.name).toBeTypeOf("function");
  });

  describe.each(ways)("$name", (way) => {
    it("a click without Ctrl does nothing", () => {
      mount(document.createElement("div"), "host-1", "sess-1");

      way.activate()(mouseUp(), "https://example.com");

      expect(openLinkCalls()).toEqual([]);
    });

    it("Ctrl+click opens the URL through open_link, unchanged", () => {
      mount(document.createElement("div"), "host-1", "sess-1");

      way.activate()(mouseUp({ ctrlKey: true }), "https://example.com");

      // Without a trailing slash: `new URL(...).href` would have added one;
      // what goes out is the text as it stands in the terminal.
      expect(openLinkCalls()).toEqual([["open_link", { url: "https://example.com" }]]);
    });

    it("Ctrl+click opens http with a path, a query and a fragment too", () => {
      mount(document.createElement("div"), "host-1", "sess-1");

      way.activate()(mouseUp({ ctrlKey: true }), "http://localhost:3000/a/b?x=1&y=2#frag");

      expect(openLinkCalls()).toEqual([["open_link", { url: "http://localhost:3000/a/b?x=1&y=2#frag" }]]);
    });

    it("Ctrl+middle click or Ctrl+right click opens nothing: only the primary button clicks", () => {
      mount(document.createElement("div"), "host-1", "sess-1");

      way.activate()(mouseUp({ ctrlKey: true, button: 1 }), "https://example.com");
      way.activate()(mouseUp({ ctrlKey: true, button: 2 }), "https://example.com");

      expect(openLinkCalls()).toEqual([]);
    });

    it.each([
      "file:///etc/passwd",
      "javascript:alert(document.cookie)",
      "data:text/html,<script>alert(1)</script>",
      "ftp://example.com/file",
      "not a url at all",
      "",
    ])("Ctrl+click on %j opens nothing and does not throw", (text) => {
      mount(document.createElement("div"), "host-1", "sess-1");

      expect(() => way.activate()(mouseUp({ ctrlKey: true }), text)).not.toThrow();

      expect(openLinkCalls()).toEqual([]);
    });

    it("a refused request stays quiet: only the console, no error banner", async () => {
      invokeMock.mockImplementation((command: string) =>
        command === "open_link" ? Promise.reject("invalid link") : Promise.resolve(undefined),
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const onError = vi.fn();
        mount(document.createElement("div"), "host-1", "sess-1", onError);

        expect(() => way.activate()(mouseUp({ ctrlKey: true }), "https://example.com")).not.toThrow();
        await flush();

        expect(openLinkCalls()).toHaveLength(1);
        expect(onError).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledOnce();
      } finally {
        warn.mockRestore();
      }
    });

    it("after dispose a late click opens nothing", () => {
      const handle = mount(document.createElement("div"), "host-1", "sess-1");
      const activate = way.activate();
      handle.dispose();

      activate(mouseUp({ ctrlKey: true }), "https://example.com");

      expect(openLinkCalls()).toEqual([]);
    });

    it("shows the hint as a tooltip on the terminal element on hover and removes it on leave", () => {
      mount(document.createElement("div"), "host-1", "sess-1", undefined, {
        linkHint: en["terminal.link.hint"],
      });
      const element = hoisted.terminals[0].element;
      expect(element).toBeDefined();
      expect(element?.hasAttribute("title")).toBe(false);

      way.hover()(new MouseEvent("mousemove"), "https://example.com");
      expect(element?.title).toBe("Ctrl+click to open");

      way.leave()(new MouseEvent("mousemove"), "https://example.com");
      expect(element?.hasAttribute("title")).toBe(false);
    });

    it("sets no tooltip without a hint text", () => {
      mount(document.createElement("div"), "host-1", "sess-1");

      way.hover()(new MouseEvent("mousemove"), "https://example.com");

      expect(hoisted.terminals[0].element?.hasAttribute("title")).toBe(false);
    });
  });
});

// With OSC 8 the visible text is free to choose, and an attacker can steer
// terminal output. If the text does not show the target, Ctrl+click opens
// nothing yet: a confirmation with the full target appears at the pointer
// (in the frame of the terminal menu, `views/terminal-menu.ts`). It chooses
// nothing before 500 ms have passed (`armDelayMs`).
const LINK_CONFIRM_TEXTS = {
  open: en["terminal.link.open"],
  note: en["terminal.link.differs"],
};

describe("mountTerminal: an OSC 8 link whose text does not show its target", () => {
  const TARGET = "https://evil.example/login";
  const mouseUp = (init: MouseEventInit = {}) =>
    new MouseEvent("mouseup", { bubbles: true, cancelable: true, ...init });
  const openLinkCalls = () => invokeMock.mock.calls.filter(([command]) => command === "open_link");

  /** As xterm does on a click on an OSC 8 link: the target and the range of
   * the visible text. */
  function activate(event: MouseEvent, uri: string, range: MockBufferRange): void {
    const callback = hoisted.lastOptions?.linkHandler?.activate;
    if (!callback) throw new Error("linkHandler.activate is not registered");
    callback(event, uri, range);
  }

  function heading(): string | null | undefined {
    return terminalMenu()?.querySelector(".terminal-menu-heading")?.textContent;
  }

  it("Ctrl+click opens nothing but shows the full target and Open link at the pointer", () => {
    setupTile({ linkConfirmTexts: LINK_CONFIRM_TEXTS });

    activate(mouseUp({ ctrlKey: true, clientX: 150, clientY: 70 }), TARGET, showInBuffer("Click here"));

    expect(openLinkCalls()).toEqual([]);
    expect(heading()).toBe(TARGET);
    expect(terminalMenu()?.style.left).toBe("150px");
    expect(terminalMenu()?.style.top).toBe("70px");
    expect(Array.from(document.querySelectorAll('[role="menuitem"]')).map((i) => i.textContent)).toEqual([
      "Open link",
    ]);
    expect(terminalMenu()?.querySelector(".terminal-menu-hint")?.textContent).toBe(
      "The link text differs from this address.",
    );
    expect(document.activeElement).toBe(menuItem("Open link"));
  });

  it("Open link opens exactly the target through open_link and gives the focus back to the terminal", () => {
    setupTile({ linkConfirmTexts: LINK_CONFIRM_TEXTS });
    vi.useFakeTimers();
    try {
      activate(mouseUp({ ctrlKey: true }), TARGET, showInBuffer("Click here"));
      vi.advanceTimersByTime(500);

      menuItem("Open link").click();

      expect(openLinkCalls()).toEqual([["open_link", { url: TARGET }]]);
      expect(terminalMenu()).toBeNull();
      expect(document.activeElement?.classList.contains("xterm-helper-textarea")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // A long target makes the confirmation tall, `placeTerminalMenu` then keeps
  // it at the top of the window, and "Open link" can lie under the pointer.
  // The second click of a Ctrl+double click, or a quick Enter, still belongs
  // to the gesture that opened the confirmation.
  it("a click or Enter right after opening opens nothing, only after 500 ms", () => {
    setupTile({ linkConfirmTexts: LINK_CONFIRM_TEXTS });
    vi.useFakeTimers();
    try {
      activate(mouseUp({ ctrlKey: true }), TARGET, showInBuffer("Click here"));

      menuItem("Open link").click();
      pressInMenu("Enter");
      vi.advanceTimersByTime(499);
      menuItem("Open link").click();

      expect(openLinkCalls()).toEqual([]);
      expect(heading()).toBe(TARGET);

      vi.advanceTimersByTime(1);
      menuItem("Open link").click();

      expect(openLinkCalls()).toEqual([["open_link", { url: TARGET }]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Escape closes the confirmation without opening", () => {
    setupTile({ linkConfirmTexts: LINK_CONFIRM_TEXTS });
    activate(mouseUp({ ctrlKey: true }), TARGET, showInBuffer("Click here"));

    pressInMenu("Escape");

    expect(terminalMenu()).toBeNull();
    expect(openLinkCalls()).toEqual([]);
  });

  // A later simplification (say, comparing only the host) must let through
  // neither http instead of https nor an address without a scheme or with a
  // fragment.
  it.each([
    "Click here",
    "https://example.com",
    "http://evil.example/login",
    "evil.example/login",
    "https://evil.example/login#x",
  ])("a text that does not show exactly the target counts as differing: %s", (visible) => {
    setupTile({ linkConfirmTexts: LINK_CONFIRM_TEXTS });

    activate(mouseUp({ ctrlKey: true }), TARGET, showInBuffer(visible));

    expect(openLinkCalls()).toEqual([]);
    expect(heading()).toBe(TARGET);
  });

  it("reads the text from the reported range: the same address in the middle of a line opens at once", () => {
    setupTile({ linkConfirmTexts: LINK_CONFIRM_TEXTS });
    hoisted.bufferLines = ["go https://example.com now"];

    // Columns 4 to 22 (1-based, inclusive) are exactly the address.
    activate(mouseUp({ ctrlKey: true }), "https://example.com", { start: { x: 4, y: 1 }, end: { x: 22, y: 1 } });

    expect(terminalMenu()).toBeNull();
    expect(openLinkCalls()).toEqual([["open_link", { url: "https://example.com" }]]);
  });

  it("counts the same address in another spelling as its target", () => {
    setupTile({ linkConfirmTexts: LINK_CONFIRM_TEXTS });

    activate(mouseUp({ ctrlKey: true }), "https://example.com/", showInBuffer("https://EXAMPLE.com"));

    expect(terminalMenu()).toBeNull();
    expect(openLinkCalls()).toEqual([["open_link", { url: "https://example.com/" }]]);
  });

  it("without Ctrl, a differing link shows no confirmation either", () => {
    setupTile({ linkConfirmTexts: LINK_CONFIRM_TEXTS });

    activate(mouseUp(), TARGET, showInBuffer("Click here"));

    expect(terminalMenu()).toBeNull();
    expect(openLinkCalls()).toEqual([]);
  });

  it("without texts, a differing link does not open at all, not even without asking", () => {
    setupTile();

    activate(mouseUp({ ctrlKey: true }), TARGET, showInBuffer("Click here"));

    expect(terminalMenu()).toBeNull();
    expect(openLinkCalls()).toEqual([]);
  });

  it("dispose closes an open confirmation without opening", () => {
    const { handle } = setupTile({ linkConfirmTexts: LINK_CONFIRM_TEXTS });
    activate(mouseUp({ ctrlKey: true }), TARGET, showInBuffer("Click here"));

    handle.dispose();

    expect(terminalMenu()).toBeNull();
    expect(openLinkCalls()).toEqual([]);
  });

  it("names the target in the tooltip already, before the hint", () => {
    setupTile({ linkHint: en["terminal.link.hint"] });
    const hover = hoisted.lastOptions?.linkHandler?.hover;
    if (!hover) throw new Error("linkHandler.hover is not registered");

    hover(new MouseEvent("mousemove"), TARGET, showInBuffer("Click here"));

    expect(hoisted.terminals[0].element?.title).toBe(`${TARGET}\nCtrl+click to open`);
  });

  it("a target that is not http(s) gets no tooltip either, as a second filter", () => {
    setupTile({ linkHint: en["terminal.link.hint"] });
    const hover = hoisted.lastOptions?.linkHandler?.hover;
    if (!hover) throw new Error("linkHandler.hover is not registered");

    hover(new MouseEvent("mousemove"), "file:///home/u/notes.txt", showInBuffer("notes.txt"));

    expect(hoisted.terminals[0].element?.hasAttribute("title")).toBe(false);
  });

  // An agent breaks a long URL into rows itself; xterm reports only the
  // hovered row. The rows around it are read from the buffer
  // (`terminal-links.ts`, which has the cases).
  it("a link over two rows that spell its target opens at once from the lower row, and its tooltip names the target", () => {
    setupTile({ linkConfirmTexts: LINK_CONFIRM_TEXTS, linkHint: en["terminal.link.hint"] });
    const target = "https://example.com/docs/guide";
    hoisted.bufferLines = ["● See https://example.com", "  /docs/guide for details"];
    const lower = { start: { x: 3, y: 2 }, end: { x: 13, y: 2 } };
    const hover = hoisted.lastOptions?.linkHandler?.hover;
    if (!hover) throw new Error("linkHandler.hover is not registered");

    hover(new MouseEvent("mousemove"), target, lower);
    activate(mouseUp({ ctrlKey: true }), target, lower);

    expect(hoisted.terminals[0].element?.title).toBe(`${target}\nCtrl+click to open`);
    expect(terminalMenu()).toBeNull();
    expect(openLinkCalls()).toEqual([["open_link", { url: target }]]);
  });

  it("rows that spell another target ask first", () => {
    setupTile({ linkConfirmTexts: LINK_CONFIRM_TEXTS });
    hoisted.bufferLines = ["● See https://bank.example", "  .evil.example/login"];

    activate(mouseUp({ ctrlKey: true }), "https://bank.example.evil.example/login", {
      start: { x: 3, y: 2 },
      end: { x: 21, y: 2 },
    });

    expect(openLinkCalls()).toEqual([]);
    expect(heading()).toBe("https://bank.example.evil.example/login");
  });
});

// UX spec §6.6: the search bar (`views/terminal-search.ts`) attached to the
// terminal. Its own behaviour is checked by `terminal-search.test.ts`
// (against a stand-in) and `terminal-search.addon.test.ts` (against the real
// addon); here it is about the wiring in `mountTerminal`: texts, colours from
// the theme, focus, dispose and the keys.
const SEARCH_TEXTS: TerminalSearchTexts = {
  placeholder: en["terminal.search.placeholder"],
  count: (current, total) =>
    en["terminal.search.count"].replace("{current}", String(current)).replace("{total}", total),
  atLimit: (limit) => en["terminal.search.atLimit"].replace("{limit}", String(limit)),
  none: en["terminal.search.none"],
  prev: en["terminal.search.prev"],
  next: en["terminal.search.next"],
  matchCase: en["terminal.search.matchCase"],
  close: en["terminal.search.close"],
};

describe("mountTerminal: search bar (UX spec §6.6)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function openSearch(extra: Partial<MountOptions> = {}) {
    const tile = setupTile({ searchTexts: SEARCH_TEXTS, ...extra });
    fireKey({ key: "f", ctrlKey: true, shiftKey: true });
    const input = tile.container.querySelector<HTMLInputElement>(".terminal-search-input");
    if (!input) throw new Error("search field is missing");
    return { ...tile, input };
  }

  function typeInto(input: HTMLInputElement, text: string): void {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  const counterText = (container: HTMLElement) =>
    container.querySelector(".terminal-search-count")?.textContent;

  function press(target: Element, init: KeyboardEventInit & { key: string }): KeyboardEvent {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  }

  // After attaching, the listener for native pastes catches every paste,
  // except in the search bar.
  it("a paste into the search bar stays with the browser and does not go to the terminal", async () => {
    const { input } = openSearch();
    await flush(); // attached

    const event = nativePaste(input, "needle");

    expect(event.defaultPrevented).toBe(false);
    expect(hoisted.pasteCalls).toEqual([]);
  });

  it("appends the bar to the tile container and gives it the texts from MountOptions", () => {
    const { container, input } = openSearch();

    const overlay = container.querySelector(".terminal-search-overlay");
    expect(overlay?.parentElement).toBe(container);
    expect(input.placeholder).toBe("Find");
    const labels = Array.from(overlay?.querySelectorAll("button") ?? []).map((b) => b.getAttribute("aria-label"));
    expect(labels).toEqual(["Previous match", "Next match", "Match case", "Close"]);
  });

  it("searches 150 ms after typing, with the colours from the theme and ignoring case", () => {
    const { input } = openSearch();

    typeInto(input, "needle");
    vi.advanceTimersByTime(149);
    expect(hoisted.searchCalls).toEqual([]);
    vi.advanceTimersByTime(1);

    expect(hoisted.searchCalls).toEqual([{ type: "next", term: "needle" }]);
    // Turquoise on graphite: the matches in the colour of the inactive
    // selection, the active one in the accent's selection colour with a
    // border in the accent (`cursor`). All `#RRGGBB`, as the addon requires.
    expect(hoisted.searchOptions).toEqual([
      {
        caseSensitive: false,
        decorations: {
          matchBackground: "#2A323D",
          matchOverviewRuler: "#2DD4BF",
          activeMatchBackground: "#2B4A52",
          activeMatchBorder: "#2DD4BF",
          activeMatchColorOverviewRuler: "#2DD4BF",
        },
      },
    ]);
  });

  it("reads the colours from the current theme on every search, also after setTheme()", () => {
    const { input, handle } = openSearch();
    typeInto(input, "needle");
    vi.advanceTimersByTime(150);

    handle.setTheme("slate");
    typeInto(input, "needles");
    vi.advanceTimersByTime(150);

    const decorations = hoisted.searchOptions.map((options) => options?.decorations);
    expect(decorations).toHaveLength(2);
    expect(decorations[1]).toEqual({
      matchBackground: "#283349",
      matchOverviewRuler: "#6FA8FF",
      activeMatchBackground: "#2B3E5C",
      activeMatchBorder: "#6FA8FF",
      activeMatchColorOverviewRuler: "#6FA8FF",
    });
    expect(decorations[1]).not.toEqual(decorations[0]);
  });

  it("shows the counter from onDidChangeResults: 3/17 and No results", () => {
    const { container, input } = openSearch();
    typeInto(input, "needle");
    vi.advanceTimersByTime(150);

    hoisted.resultListeners.forEach((listener) => listener({ resultIndex: 2, resultCount: 17 }));
    expect(counterText(container)).toBe("3/17");

    hoisted.resultListeners.forEach((listener) => listener({ resultIndex: -1, resultCount: 0 }));
    expect(counterText(container)).toBe("No results");
  });

  it("Enter and Shift+Enter jump to the next and the previous match", () => {
    const { input } = openSearch();
    typeInto(input, "needle");
    vi.advanceTimersByTime(150);
    hoisted.searchCalls.length = 0;

    press(input, { key: "Enter" });
    press(input, { key: "Enter", shiftKey: true });

    expect(hoisted.searchCalls).toEqual([
      { type: "next", term: "needle" },
      { type: "prev", term: "needle" },
    ]);
  });

  // The search sets selections; copying happens only when the mouse button
  // is released.
  it("matches are selected while typing, without touching the clipboard", () => {
    setTerminalPrefs({ copyOnSelect: true });
    const { input } = openSearch();

    typeInto(input, "needle");
    vi.advanceTimersByTime(150);

    expect(hoisted.searchCalls).toEqual([{ type: "next", term: "needle" }]);
    expect(hoisted.selection).toBe("needle");
    expect(clipboardWriteText).not.toHaveBeenCalled();
  });

  it("the ✕ button closes, clears the highlighting and puts the focus into the terminal", () => {
    const { container } = openSearch();
    const focusBefore = hoisted.focusCalls;

    container.querySelector<HTMLButtonElement>('button[data-action="close"]')?.click();

    expect(container.querySelector(".terminal-search-overlay")).toBeNull();
    expect(hoisted.clearDecorationsCalls).toBe(1);
    expect(hoisted.focusCalls).toBe(focusBefore + 1);
    expect(document.activeElement).toBe(container.querySelector(".xterm-helper-textarea"));
  });

  it("Esc in the field closes the bar and stops the event", () => {
    const { container, input } = openSearch();
    const atDocument = vi.fn();
    document.addEventListener("keydown", atDocument);
    try {
      const event = press(input, { key: "Escape" });

      expect(container.querySelector(".terminal-search-overlay")).toBeNull();
      expect(hoisted.clearDecorationsCalls).toBe(1);
      expect(event.defaultPrevented).toBe(true);
      expect(atDocument).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", atDocument);
    }
  });

  // The key listener for the maximized tile (keyboard.ts) is the real one
  // here.
  it("Esc in the field leaves a maximized tile maximized", () => {
    const restoreMaximized = vi.fn(() => true);
    const uninstall = installKeyboard({
      newSession: vi.fn(),
      toggleSidebar: vi.fn(),
      focusSidebar: vi.fn(),
      toggleMaximize: vi.fn(),
      moveTile: vi.fn(),
      selectTile: vi.fn(),
      prevSession: vi.fn(),
      nextSession: vi.fn(),
      nextWaiting: vi.fn(),
      openSettings: vi.fn(),
      openQuickOpen: vi.fn(),
      changeFontSize: vi.fn(),
      restoreMaximized,
      isDialogOpen: () => false,
    });
    try {
      const { input } = openSearch();

      press(input, { key: "Escape" });

      expect(restoreMaximized).not.toHaveBeenCalled();

      // Control: the same listener restores on an Escape elsewhere; without
      // this, the assertion above would prove nothing.
      const elsewhere = document.createElement("input");
      document.body.appendChild(elsewhere);
      press(elsewhere, { key: "Escape" });
      expect(restoreMaximized).toHaveBeenCalledOnce();
    } finally {
      uninstall();
    }
  });

  it("Ctrl+Shift+F in the field closes it too", () => {
    const { container, input } = openSearch();

    press(input, { key: "F", ctrlKey: true, shiftKey: true });

    expect(container.querySelector(".terminal-search-overlay")).toBeNull();
    expect(hoisted.clearDecorationsCalls).toBe(1);
  });

  it("dispose() removes the open bar without giving the disposed terminal the focus, and drops the pending search", () => {
    const { container, input, handle } = openSearch();
    typeInto(input, "needle");
    vi.advanceTimersByTime(50);
    const focusBefore = hoisted.focusCalls;

    handle.dispose();
    vi.advanceTimersByTime(1000);

    expect(container.querySelector(".terminal-search-overlay")).toBeNull();
    expect(hoisted.focusCalls).toBe(focusBefore);
    expect(hoisted.searchCalls).toEqual([]);
    expect(hoisted.resultListeners.size).toBe(0);
  });
});

// The addon requires `#RRGGBB` for the backgrounds and would not draw any
// other value. There are no new colour literals here: everything comes from
// the terminal theme, which in turn is bound to the tokens in styles.css.
describe("searchDecorations (UX spec §6.6)", () => {
  it("matches in the inactive selection colour, the active one in the selection colour with an accent border", () => {
    expect(searchDecorations(terminalTheme("turquoise"))).toEqual({
      matchBackground: "#2A323D",
      matchOverviewRuler: "#2DD4BF",
      activeMatchBackground: "#2B4A52",
      activeMatchBorder: "#2DD4BF",
      activeMatchColorOverviewRuler: "#2DD4BF",
    });
    expect(searchDecorations(terminalTheme("red-slate"))).toEqual({
      matchBackground: "#283349",
      matchOverviewRuler: "#F66C69",
      activeMatchBackground: "#493E3D",
      activeMatchBorder: "#F66C69",
      activeMatchColorOverviewRuler: "#F66C69",
    });
  });

  for (const id of THEMES) {
    it(`${id}: only #RRGGBB and only colours the theme already has`, () => {
      const theme = terminalTheme(id);
      const decorations = searchDecorations(theme);
      const own = new Set(Object.values(theme).map((value) => value?.toLowerCase()));

      for (const [name, value] of Object.entries(decorations)) {
        expect(value, name).toMatch(/^#[0-9A-F]{6}$/i);
        expect(own.has(value.toLowerCase()), `${name} ${value}`).toBe(true);
      }
    });
  }
});

describe("terminalTheme (UI v2 spec §5.5, appearance spec 2026-12-14 §4)", () => {
  it("takes surfaces and thumb from the base, cursor and selection from the accent", async () => {
    const { terminalTheme } = await import("./terminal");
    const t = terminalTheme("turquoise");
    const s = terminalTheme("slate");
    expect(t.background).toBe("#0F1115");
    expect(t.cursor).toBe("#2DD4BF");
    expect(t.cursorAccent).toBe(t.background);
    expect(s.background).toBe("#0D111A");
    expect(s.cursor).toBe("#6FA8FF");
    expect(s.cursorAccent).toBe(s.background);
    expect(t.selectionBackground).toBe("#2B4A52");
    expect(s.selectionBackground).toBe("#2B3E5C");
    expect(t.scrollbarSliderBackground).toBe("rgba(255, 255, 255, 0.34)");
  });

  // The palette belongs to the theme, so to the base: another accent on the
  // same base leaves the text and the 16 ANSI colours as they are.
  it("takes the text and the 16 ANSI colours from the palette of the base, whatever the accent", async () => {
    const { terminalTheme } = await import("./terminal");
    for (const id of THEMES) {
      const theme = terminalTheme(id);
      const palette = TERMINAL_PALETTES[themeParts(id).base];
      for (const key of Object.keys(palette) as (keyof TerminalPalette)[]) {
        expect(theme[key], `${id} ${key}`).toBe(palette[key]);
      }
    }
    expect(terminalTheme("turquoise").foreground).toBe("#C9D1D9");
    expect(terminalTheme("slate").foreground).not.toBe(terminalTheme("turquoise").foreground);
  });

  it("puts new combinations of base and accent together (colour spec §5)", async () => {
    const { terminalTheme } = await import("./terminal");
    const red = terminalTheme("red-graphite");
    expect(red.cursor).toBe("#F66C69");
    expect(red.selectionBackground).toBe("#493E3D");
    expect(red.background).toBe("#0F1115");
    const violet = terminalTheme("violet-slate");
    expect(violet.cursor).toBe("#A193FC");
    expect(violet.background).toBe("#0D111A");
    expect(violet.selectionInactiveBackground).toBe("#283349");
  });
});

// `TERMINAL_BASES` and `TERMINAL_ACCENTS` in `terminal.ts` are a copy of the
// palette: xterm draws its surface itself and reads no CSS variables, so the
// values have to be kept in two places. The literal test above only pins one
// copy against another: a token change in `styles.css` would leave both
// suites green while the tile still renders in the old colour. This
// assertion binds the copy to the source and fails exactly when the two
// drift apart.
describe("terminalTheme is bound to the tokens in styles.css (UI v2 spec §5.5)", () => {
  // The same path expression as in the search bar block above (relative to
  // `cwd`, see the reason there).
  const cssText: string = appCss;

  /** The body of a rule that starts at the beginning of a line, the same
   * method as in `styles.test.ts`. */
  function ruleBody(selector: string): string {
    const start = cssText.indexOf(`\n${selector} {`);
    if (start < 0) throw new Error(`rule ${selector} is missing`);
    return cssText.slice(start, cssText.indexOf("}", start));
  }

  function tokenBlock(selector: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const m of ruleBody(selector).matchAll(/(--ab-[a-z0-9-]+):\s*([^;]+);/g)) {
      out[m[1]] = m[2].trim();
    }
    return out;
  }

  /** Resolves ONE level of `var(--ab-…)`; the palette needs no more
   * (`--ab-scrollbar-hover: var(--ab-text-muted)` is the only case). */
  function resolveOnce(tokens: Record<string, string>, value: string): string {
    return value.replace(/var\((--ab-[a-z0-9-]+)\)/g, (_, name: string) => {
      const token = tokens[name];
      if (token === undefined) throw new Error(`token ${name} is missing`);
      return token;
    });
  }

  /** `rgba(255, 255, 255, 0.34)` and `rgba(255,255,255,0.34)` are the same
   * colour, so the comparison ignores white space. */
  const norm = (value: string): string => value.replace(/\s+/g, "");

  // Colour spec §5, with the six bases of the sidebar spec 2026-11-14 §4: each
  // of the 42 variants is `:root` + base + accent (`--ab-scrollbar` and
  // `--ab-scrollbar-hover` are only in `:root`).
  const baseBlock = (id: BaseId) =>
    tokenBlock(id === "graphite" ? ':root, [data-base="graphite"]' : `[data-base="${id}"]`);
  const accentBlock = (id: AccentId) =>
    tokenBlock(id === "turquoise" ? ':root, [data-accent="turquoise"]' : `[data-accent="${id}"]`);

  for (const id of THEMES) {
    it(`${id}: surface, cursor, selection and thumb carry the token values`, async () => {
      const { terminalTheme } = await import("./terminal");
      const { accent, base } = themeParts(id);
      const tokens = { ...tokenBlock(":root"), ...baseBlock(base), ...accentBlock(accent) };
      const theme = terminalTheme(id);
      expect(norm(theme.background ?? "")).toBe(norm(tokens["--ab-term-bg"]));
      expect(norm(theme.cursor ?? "")).toBe(norm(tokens["--ab-accent"]));
      expect(norm(theme.cursorAccent ?? "")).toBe(norm(tokens["--ab-term-bg"]));
      expect(norm(theme.selectionBackground ?? "")).toBe(norm(tokens["--ab-term-selection"]));
      expect(norm(theme.selectionInactiveBackground ?? "")).toBe(norm(tokens["--ab-term-selection-inactive"]));
      expect(norm(theme.scrollbarSliderBackground ?? "")).toBe(norm(tokens["--ab-scrollbar"]));
      expect(norm(theme.scrollbarSliderHoverBackground ?? "")).toBe(
        norm(resolveOnce(tokens, tokens["--ab-scrollbar-hover"])),
      );
      expect(norm(theme.scrollbarSliderActiveBackground ?? "")).toBe(norm(tokens["--ab-text-secondary"]));
    });
  }
});
