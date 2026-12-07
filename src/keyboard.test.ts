// Tests for `src/keyboard.ts`: the document-wide key listeners alone, without
// `main()`. Each action lands in exactly one dependency; what that does
// (sidebar, grid, dialogs) is tested in `main.test.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installKeyboard } from "./keyboard";
import type { FontSizeChange } from "./keymap";

function makeDeps() {
  return {
    newSession: vi.fn(),
    toggleSidebar: vi.fn(),
    focusSidebar: vi.fn(),
    toggleMaximize: vi.fn(),
    moveTile: vi.fn((_delta: 1 | -1) => {}),
    selectTile: vi.fn((_n: number) => {}),
    prevSession: vi.fn(),
    nextSession: vi.fn(),
    nextWaiting: vi.fn(),
    openSettings: vi.fn(),
    openQuickOpen: vi.fn(),
    changeFontSize: vi.fn((_change: FontSizeChange) => {}),
    restoreMaximized: vi.fn(() => false),
    isDialogOpen: vi.fn(() => false),
  };
}

let deps: ReturnType<typeof makeDeps>;
let uninstall: () => void;

beforeEach(() => {
  deps = makeDeps();
  uninstall = installKeyboard(deps);
});

afterEach(() => {
  uninstall();
  document.body.replaceChildren();
});

function keydown(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function chord(key: string, extra: KeyboardEventInit = {}, target: EventTarget = document.body): KeyboardEvent {
  return keydown(target, { key, ctrlKey: true, shiftKey: true, ...extra });
}

/** A target in the `.xterm` subtree, like xterm's helper textarea. */
function terminalTarget(): HTMLElement {
  document.body.innerHTML = `<div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div>`;
  return document.querySelector<HTMLElement>(".xterm-helper-textarea")!;
}

/** A row that xterm adds with "Screen reader support": in the `.xterm`
 * subtree next to the helper textarea, focusable with `tabIndex = -1` (xterm
 * 6, `AccessibilityManager`). */
function accessibilityRow(): HTMLElement {
  document.body.innerHTML =
    `<div class="xterm"><div class="xterm-accessibility"><div class="xterm-accessibility-tree">` +
    `<div role="listitem" tabindex="-1">$ ls</div></div></div>` +
    `<textarea class="xterm-helper-textarea"></textarea></div>`;
  return document.querySelector<HTMLElement>('[role="listitem"]')!;
}

/** An `<input>` outside the terminal, already in the document. */
function textField(type = "text"): HTMLInputElement {
  const input = document.createElement("input");
  input.type = type;
  document.body.appendChild(input);
  return input;
}

/** A `<textarea>` outside the terminal, already in the document. */
function textArea(): HTMLTextAreaElement {
  const area = document.createElement("textarea");
  document.body.appendChild(area);
  return area;
}

function contextmenu(target: EventTarget): MouseEvent {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
  target.dispatchEvent(event);
  return event;
}

describe("keyboard: chords call their dependency", () => {
  it.each([
    ["B", "toggleSidebar"],
    ["E", "focusSidebar"],
    ["M", "toggleMaximize"],
    ["N", "newSession"],
    ["ArrowUp", "prevSession"],
    ["ArrowDown", "nextSession"],
    ["A", "nextWaiting"],
    ["P", "openQuickOpen"],
    ["PageUp", "moveTile"],
    ["PageDown", "moveTile"],
  ] as const)("Ctrl+Shift+%s calls %s and no other action", (key, name) => {
    const event = chord(key);

    expect(deps[name]).toHaveBeenCalledTimes(1);
    for (const [other, fn] of Object.entries(deps)) {
      if (other === name || other === "isDialogOpen") continue;
      expect(fn, other).not.toHaveBeenCalled();
    }
    expect(event.defaultPrevented).toBe(true);
  });

  it("Ctrl+Shift+PageUp/PageDown move the tile earlier and later (spec 2026-10-19 §5.4)", () => {
    chord("PageUp");
    chord("PageDown");
    expect(deps.moveTile.mock.calls).toEqual([[-1], [1]]);
  });

  it("Ctrl+Shift+3 selects the tile at position 3, also when the layout gives another character", () => {
    chord("§", { code: "Digit3" });

    expect(deps.selectTile).toHaveBeenCalledTimes(1);
    expect(deps.selectTile).toHaveBeenCalledWith(3);
  });

  it("with a dialog open, a chord only swallows the browser default and triggers nothing", () => {
    deps.isDialogOpen.mockReturnValue(true);

    const event = chord("B");

    expect(event.defaultPrevented).toBe(true);
    expect(deps.toggleSidebar).not.toHaveBeenCalled();
  });

  it("Ctrl+Shift+V is not prevented in the terminal (native paste), but is outside it", () => {
    const inTerminal = chord("V", {}, terminalTarget());
    expect(inTerminal.defaultPrevented).toBe(false);

    const outside = chord("V");
    expect(outside.defaultPrevented).toBe(true);
  });
});

// UX spec §8.2: a Ctrl+Shift chord in a text field outside the terminal
// belongs to the app only if `matchAction` returns an action. Otherwise it
// stays with the field (select by word, to the start or end of the line,
// redo).
describe("keyboard: chords in input fields (UX spec §8.2)", () => {
  it.each(["ArrowLeft", "ArrowRight", "Home", "End", "Z"])(
    "Ctrl+Shift+%s in an <input> stays with the field and calls no action",
    (key) => {
      const event = chord(key, {}, textField());

      expect(event.defaultPrevented).toBe(false);
      for (const [name, fn] of Object.entries(deps)) {
        if (name === "isDialogOpen") continue;
        expect(fn, name).not.toHaveBeenCalled();
      }
    },
  );

  it("Ctrl+Shift+Arrow in a <textarea> stays with the field too", () => {
    expect(chord("ArrowLeft", {}, textArea()).defaultPrevented).toBe(false);
  });

  it("Ctrl+Shift+N in an <input> is an action: it runs, and the default is prevented", () => {
    const event = chord("N", {}, textField());

    expect(deps.newSession).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("Ctrl+Shift+R in an <input> stays prevented: no hard reload from a field", () => {
    // Without an action, §8.2 would leave the chord to the field, and Chromium
    // would reload the whole app. The listener for browser keys still
    // prevents its default.
    expect(chord("R", {}, textField()).defaultPrevented).toBe(true);
  });

  it("outside a field all Ctrl+Shift chords still belong to the app", () => {
    const event = chord("ArrowLeft");

    expect(event.defaultPrevented).toBe(true);
    expect(deps.prevSession).not.toHaveBeenCalled();
  });

  it("xterm's helper textarea is not a field: an unbound chord in the terminal stays with the app", () => {
    // The helper textarea is a <textarea>, but it sits in `.xterm`. In the app
    // `terminal.ts` already prevents a Ctrl+Shift chord there, and the handler
    // on the document must not take the textarea for a field.
    expect(chord("ArrowLeft", {}, terminalTarget()).defaultPrevented).toBe(true);
  });

  it("an <input> without text (a checkbox) has nothing to edit: the chord stays with the app", () => {
    expect(chord("ArrowLeft", {}, textField("checkbox")).defaultPrevented).toBe(true);
  });

  it("with a dialog open, an unbound chord in a field still stays with the field", () => {
    deps.isDialogOpen.mockReturnValue(true);

    const unbound = chord("ArrowLeft", {}, textField());
    const bound = chord("B", {}, textField());

    expect(unbound.defaultPrevented).toBe(false);
    expect(bound.defaultPrevented).toBe(true);
    expect(deps.toggleSidebar).not.toHaveBeenCalled();
  });

  // Paste (`clipboard.paste`) is the one exception to "an action means
  // catching the key": in a text field Chromium is to paste natively as plain
  // text, just as the key is not prevented in the terminal. Ctrl+Shift+C stays
  // caught.
  it.each([
    ["<input>", () => textField()],
    ["<input type=password>", () => textField("password")],
    ["<textarea>", () => textArea()],
  ] as [string, () => HTMLElement][])(
    "Ctrl+Shift+V in %s stays with the field (native paste) and calls no dependency",
    (_name, makeField) => {
      const event = chord("V", {}, makeField());

      expect(event.defaultPrevented).toBe(false);
      for (const [name, fn] of Object.entries(deps)) {
        if (name === "isDialogOpen") continue;
        expect(fn, name).not.toHaveBeenCalled();
      }
    },
  );

  it("Ctrl+Shift+V in a field stays with the field with a dialog open too", () => {
    // The host forms are in dialogs: that is where pasting is most likely.
    deps.isDialogOpen.mockReturnValue(true);

    const event = chord("V", {}, textField("password"));

    expect(event.defaultPrevented).toBe(false);
    for (const [name, fn] of Object.entries(deps)) {
      if (name === "isDialogOpen") continue;
      expect(fn, name).not.toHaveBeenCalled();
    }
  });

  it("Ctrl+Shift+C in a field stays caught", () => {
    expect(chord("C", {}, textField()).defaultPrevented).toBe(true);
    expect(chord("C", {}, textArea()).defaultPrevented).toBe(true);
  });

  it("Ctrl+Shift+V on a checkbox stays caught: there is nothing to paste into", () => {
    expect(chord("V", {}, textField("checkbox")).defaultPrevented).toBe(true);
  });
});

// UX spec §8.1: a capture listener on `window` keeps the browser keys out of
// the app. It only prevents the default (otherwise WebView2 reloads the whole
// app with all its terminals on F5 or Ctrl+R); it does not stop the event.
const BROWSER_KEYS: [string, KeyboardEventInit][] = [
  ["F5", { key: "F5" }],
  ["Ctrl+F5", { key: "F5", ctrlKey: true }],
  ["Ctrl+R", { key: "r", ctrlKey: true }],
  ["Ctrl+P", { key: "p", ctrlKey: true }],
  ["Ctrl+F", { key: "f", ctrlKey: true }],
  ["F3", { key: "F3" }],
  ["Ctrl+G", { key: "g", ctrlKey: true }],
  ["Ctrl+S", { key: "s", ctrlKey: true }],
  ["Ctrl+O", { key: "o", ctrlKey: true }],
  ["Ctrl+U", { key: "u", ctrlKey: true }],
  ["Ctrl+J", { key: "j", ctrlKey: true }],
  ["F7", { key: "F7" }],
  ["Alt+ArrowLeft", { key: "ArrowLeft", altKey: true }],
  ["Alt+ArrowRight", { key: "ArrowRight", altKey: true }],
];

/** The browser's media keys: blocked wherever they arrive, also in the
 * terminal (UX spec §8.1). */
const MEDIA_KEYS: [string, KeyboardEventInit][] = [
  "BrowserBack",
  "BrowserForward",
  "BrowserRefresh",
  "BrowserSearch",
  "BrowserHome",
  "BrowserStop",
  "BrowserFavorites",
].map((key): [string, KeyboardEventInit] => [key, { key }]);

/** Every set of modifiers a media key can carry. */
const MODIFIER_SETS: KeyboardEventInit[] = [
  {},
  { ctrlKey: true },
  { shiftKey: true },
  { altKey: true },
  { metaKey: true },
  { ctrlKey: true, shiftKey: true, altKey: true },
  { modifierAltGraph: true },
];

/** Editing keys and F12 are not browser keys. */
const FREE_KEYS: [string, KeyboardEventInit][] = [
  ["Ctrl+C", { key: "c", ctrlKey: true }],
  ["Ctrl+V", { key: "v", ctrlKey: true }],
  ["Ctrl+X", { key: "x", ctrlKey: true }],
  ["Ctrl+A", { key: "a", ctrlKey: true }],
  ["Ctrl+Z", { key: "z", ctrlKey: true }],
  ["Ctrl+Y", { key: "y", ctrlKey: true }],
  ["ArrowLeft", { key: "ArrowLeft" }],
  ["ArrowRight", { key: "ArrowRight" }],
  ["ArrowUp", { key: "ArrowUp" }],
  ["ArrowDown", { key: "ArrowDown" }],
  ["Ctrl+ArrowLeft", { key: "ArrowLeft", ctrlKey: true }],
  ["Home", { key: "Home" }],
  ["End", { key: "End" }],
  ["F12", { key: "F12" }],
  ["Alt+F", { key: "f", altKey: true }],
  ["Alt+Shift+ArrowLeft", { key: "ArrowLeft", altKey: true, shiftKey: true }],
  ["Ctrl+Alt+ArrowLeft", { key: "ArrowLeft", ctrlKey: true, altKey: true }],
  // Typed characters: without Ctrl, r, f or s is just a letter.
  ["r", { key: "r" }],
  ["Shift+F", { key: "F", shiftKey: true }],
  ["s", { key: "s" }],
];

describe("keyboard: browser keys stay out of the app (UX spec §8.1)", () => {
  it.each([...BROWSER_KEYS, ...MEDIA_KEYS])("%s is prevented outside the terminal", (_name, init) => {
    expect(keydown(document.body, init).defaultPrevented).toBe(true);
  });

  it.each([...BROWSER_KEYS, ...MEDIA_KEYS])("%s is prevented in an input field too", (_name, init) => {
    expect(keydown(textField(), init).defaultPrevented).toBe(true);
  });

  // In the terminal, xterm prevents the Ctrl and Alt keys itself and sends
  // them to the program (Ctrl+R is the reverse search of the shell).
  it.each(BROWSER_KEYS.filter(([, init]) => !/^F\d+$/.test(init.key!)))(
    "%s belongs to the program in the terminal and is not prevented",
    (_name, init) => {
      expect(keydown(terminalTarget(), init).defaultPrevented).toBe(false);
    },
  );

  // With "Screen reader support" xterm does not prevent them; without the
  // block, F5 would reload the app and Shift+Tab would take the focus from the
  // terminal. Only the default: xterm does not look at `defaultPrevented`, and
  // the event still goes on to the terminal.
  it.each([
    ["F5", { key: "F5" }],
    ["Shift+F5", { key: "F5", shiftKey: true }],
    ["F3", { key: "F3" }],
    ["Shift+F3", { key: "F3", shiftKey: true }],
    ["F7", { key: "F7" }],
    ["Shift+Tab", { key: "Tab", shiftKey: true }],
  ] as [string, KeyboardEventInit][])("%s is prevented in the terminal too and still reaches it", (_name, init) => {
    const target = terminalTarget();
    let reached = false;
    target.addEventListener("keydown", () => {
      reached = true;
    });
    expect(keydown(target, init).defaultPrevented).toBe(true);
    expect(reached).toBe(true);
  });

  it("Tab without Shift is left alone in the terminal (xterm prevents it itself)", () => {
    expect(keydown(terminalTarget(), { key: "Tab" }).defaultPrevented).toBe(false);
  });

  // With "Screen reader support" xterm adds rows with `tabIndex = -1` to the
  // `.xterm` subtree; a screen reader can put the focus on them. xterm takes
  // no key there, and without the block Ctrl+R would reload the app.
  it.each(BROWSER_KEYS)("%s is prevented on a screen reader row", (_name, init) => {
    expect(keydown(accessibilityRow(), init).defaultPrevented).toBe(true);
  });

  it.each(FREE_KEYS)("%s is not prevented on a screen reader row", (_name, init) => {
    expect(keydown(accessibilityRow(), init).defaultPrevented).toBe(false);
  });

  // No key reaches a program from there; Shift+Tab may take the focus out of
  // the terminal, as anywhere else.
  it("Shift+Tab is not prevented on a screen reader row", () => {
    expect(keydown(accessibilityRow(), { key: "Tab", shiftKey: true }).defaultPrevented).toBe(false);
  });

  // Only xterm's own helper textarea counts as the input of the terminal, not
  // another text field that happens to be in the `.xterm` subtree.
  it("another text field in the terminal does not count as its input", () => {
    document.body.innerHTML = `<div class="xterm"><textarea class="other"></textarea></div>`;
    const area = document.querySelector<HTMLTextAreaElement>("textarea.other")!;
    expect(keydown(area, { key: "r", ctrlKey: true }).defaultPrevented).toBe(true);
  });

  // xterm does not send a media key to the program; without the block it
  // would fall through to WebView2, and BrowserRefresh would reload the app.
  it.each(MEDIA_KEYS)("%s is prevented everywhere, also in the terminal and with any modifier", (_name, init) => {
    const targets: [string, () => EventTarget][] = [
      ["outside", () => document.body],
      ["in a text field", () => textField()],
      ["in the terminal", () => terminalTarget()],
    ];

    for (const [where, makeTarget] of targets) {
      for (const modifiers of MODIFIER_SETS) {
        const event = keydown(makeTarget(), { ...init, ...modifiers });
        expect(event.defaultPrevented, `${where}, ${JSON.stringify(modifiers)}`).toBe(true);
      }
    }
  });

  // On macOS, Option+Arrow jumps by word in a text field; WKWebView has no
  // browser key for it.
  it.each([
    ["Alt+ArrowLeft", { key: "ArrowLeft", altKey: true }],
    ["Alt+ArrowRight", { key: "ArrowRight", altKey: true }],
  ] as [string, KeyboardEventInit][])("%s is not prevented on macOS, in an input field or outside", (_name, init) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    );
    try {
      expect(keydown(textField(), init).defaultPrevented).toBe(false);
      expect(keydown(document.body, init).defaultPrevented).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("Ctrl+R in the terminal is not prevented: it is the reverse search of the shell", () => {
    const event = keydown(terminalTarget(), { key: "r", ctrlKey: true });

    expect(event.defaultPrevented).toBe(false);
  });

  it("Ctrl+H is prevented only outside input fields", () => {
    const init = { key: "h", ctrlKey: true };

    expect(keydown(document.body, init).defaultPrevented).toBe(true);
    expect(keydown(textField(), init).defaultPrevented).toBe(false);
    expect(keydown(textArea(), init).defaultPrevented).toBe(false);
    expect(keydown(terminalTarget(), init).defaultPrevented).toBe(false);
  });

  it.each(FREE_KEYS)("%s stays free, in an input field and outside", (_name, init) => {
    expect(keydown(textField(), init).defaultPrevented).toBe(false);
    expect(keydown(document.body, init).defaultPrevented).toBe(false);
  });

  it.each([
    ["Ctrl+R with a capital R (Caps Lock)", { key: "R", ctrlKey: true }],
    ["Shift+F5", { key: "F5", shiftKey: true }],
    ["Ctrl+Shift+F5", { key: "F5", ctrlKey: true, shiftKey: true }],
  ] as [string, KeyboardEventInit][])(
    "every way to reload stays prevented in an input field too: %s",
    (_name, init) => {
      expect(keydown(textField(), init).defaultPrevented).toBe(true);
    },
  );

  // AltGr on Windows (see `isAppChord` and `keymap.test.ts`): depending on the
  // version, Chromium reports it as Ctrl+Alt with AltGraph or as AltGraph
  // alone. A character made with it (on other layouts, accented letters for
  // example) is input, never a browser key.
  it.each([
    ["Ctrl+Alt with AltGraph (older Chromium)", { key: "s", ctrlKey: true, altKey: true, modifierAltGraph: true }],
    ["Ctrl with AltGraph", { key: "o", ctrlKey: true, modifierAltGraph: true }],
    ["AltGraph alone", { key: "s", modifierAltGraph: true }],
    ["Ctrl+Alt without AltGraph", { key: "s", ctrlKey: true, altKey: true }],
  ] as [string, KeyboardEventInit][])(
    "a character made with AltGr is never a browser key: %s",
    (_name, init) => {
      expect(keydown(textField(), init).defaultPrevented).toBe(false);
      expect(keydown(document.body, init).defaultPrevented).toBe(false);
    },
  );

  it("prevents only the default and lets the event go on", () => {
    const seen = vi.fn();
    document.addEventListener("keydown", seen);

    keydown(document.body, { key: "F5" });
    document.removeEventListener("keydown", seen);

    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("acts in the capture phase, and so also when a listener of the UI stops propagation", () => {
    const field = textField();
    field.addEventListener("keydown", (event) => event.stopPropagation());

    expect(keydown(field, { key: "F5" }).defaultPrevented).toBe(true);
  });

  it("a keydown that is not a KeyboardEvent (from autofill, say) raises no error", () => {
    const errors: unknown[] = [];
    const onError = (event: ErrorEvent): void => {
      errors.push(event.error);
      event.preventDefault();
    };
    window.addEventListener("error", onError);

    const plain = new Event("keydown", { bubbles: true, cancelable: true });
    document.body.dispatchEvent(plain);
    window.removeEventListener("error", onError);

    expect(errors).toEqual([]);
    expect(plain.defaultPrevented).toBe(false);
  });
});

// UX spec §8.1: no WebView2 menu ("Reload", "Print"). The exceptions are text
// fields (native edit menu) and the terminal, which has its own menu (§6.3).
describe("keyboard: contextmenu (UX spec §8.1)", () => {
  it("is prevented on the document", () => {
    expect(contextmenu(document.body).defaultPrevented).toBe(true);
  });

  it("is prevented on a button", () => {
    const button = document.createElement("button");
    document.body.appendChild(button);

    expect(contextmenu(button).defaultPrevented).toBe(true);
  });

  it.each(["text", "password", "number", "search"])(
    "keeps the native edit menu in an <input type=%s>",
    (type) => {
      expect(contextmenu(textField(type)).defaultPrevented).toBe(false);
    },
  );

  it("keeps the native edit menu in a <textarea>", () => {
    expect(contextmenu(textArea()).defaultPrevented).toBe(false);
  });

  it("gives an <input> without text (a checkbox) no browser menu", () => {
    expect(contextmenu(textField("checkbox")).defaultPrevented).toBe(true);
  });

  it("leaves the terminal alone: without its listener the event is untouched", () => {
    expect(contextmenu(terminalTarget()).defaultPrevented).toBe(false);
  });

  it("does not disturb the listener of the terminal and does not need it", () => {
    // The container of the tile catches `contextmenu` in the capture phase,
    // prevents it and stops propagation (`terminal.ts`, UX spec §6.3). This is
    // a copy of that.
    document.body.innerHTML = `<div class="tile-terminal"><div class="xterm"><textarea></textarea></div></div>`;
    const container = document.querySelector<HTMLElement>(".tile-terminal")!;
    const own = vi.fn((event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    container.addEventListener("contextmenu", own, true);

    const inTerminal = contextmenu(container.querySelector(".xterm")!);
    // Outside the terminal the global listener alone takes care of it.
    const outside = contextmenu(document.body);

    expect(own).toHaveBeenCalledTimes(1);
    expect(inTerminal.defaultPrevented).toBe(true);
    expect(outside.defaultPrevented).toBe(true);
  });
});

/** No dependency but `isDialogOpen` was called. */
function expectNoAction(): void {
  for (const [name, fn] of Object.entries(deps)) {
    if (name === "isDialogOpen") continue;
    expect(fn, name).not.toHaveBeenCalled();
  }
}

// UX spec §8.3: `settings.open` is Ctrl+, -- the only binding with Ctrl
// alone. It works with the focus in the terminal too, whose key handler lets
// the key through to the document (`terminal.ts`).
describe("keyboard: Ctrl+, opens the settings (UX spec §8.3)", () => {
  const CTRL_COMMA: KeyboardEventInit = { key: ",", code: "Comma", ctrlKey: true };

  it("calls openSettings and prevents the default", () => {
    const event = keydown(document.body, CTRL_COMMA);

    expect(deps.openSettings).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("works with the focus in the terminal too", () => {
    keydown(terminalTarget(), CTRL_COMMA);

    expect(deps.openSettings).toHaveBeenCalledTimes(1);
  });

  // Like a bound Ctrl+Shift chord (UX spec §8.2): an action belongs to the app
  // in a field too, and Ctrl+, means nothing there.
  it("works in an input field outside the terminal too", () => {
    keydown(textField(), CTRL_COMMA);

    expect(deps.openSettings).toHaveBeenCalledTimes(1);
  });

  it("with a dialog open, Ctrl+, opens nothing", () => {
    deps.isDialogOpen.mockReturnValue(true);

    keydown(document.body, CTRL_COMMA);

    expect(deps.openSettings).not.toHaveBeenCalled();
  });

  it.each([
    ["Ctrl+Shift+,", { key: ",", code: "Comma", ctrlKey: true, shiftKey: true }],
    ["Ctrl+Alt+,", { key: ",", code: "Comma", ctrlKey: true, altKey: true }],
    ["Ctrl with AltGraph", { key: ",", code: "Comma", ctrlKey: true, modifierAltGraph: true }],
    ["a comma alone", { key: ",", code: "Comma" }],
  ] as [string, KeyboardEventInit][])("%s does not open the settings", (_name, init) => {
    keydown(document.body, init);

    expect(deps.openSettings).not.toHaveBeenCalled();
  });
});

// UX spec §7.5: Ctrl+Shift+P opens Quick open, also with the focus in the
// terminal and in a text field outside it (§8.2: a bound chord belongs to the
// app there). Ctrl+P alone is a browser key and is only prevented.
describe("keyboard: Ctrl+Shift+P opens Quick open (UX spec §7.5)", () => {
  it("works with the focus in the terminal", () => {
    const event = chord("P", {}, terminalTarget());

    expect(deps.openQuickOpen).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("works in an input field outside the terminal and prevents printing there", () => {
    const event = chord("P", {}, textField());

    expect(deps.openQuickOpen).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("Ctrl+P without Shift opens nothing", () => {
    const event = keydown(document.body, { key: "p", ctrlKey: true });

    expect(deps.openQuickOpen).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });
});

// UX spec §6.7: fixed keys outside the table, read from `event.key`. They
// work everywhere, also with the focus in the terminal; the exceptions are
// input fields outside `.xterm` and an open dialog.
describe("keyboard: font size (UX spec §6.7)", () => {
  const FONT_KEYS: [string, KeyboardEventInit, FontSizeChange][] = [
    ["Ctrl+=", { key: "=", code: "Equal", ctrlKey: true }, "larger"],
    ["Ctrl++", { key: "+", code: "BracketRight", ctrlKey: true }, "larger"],
    ["Ctrl+Shift+= (US: +)", { key: "+", code: "Equal", ctrlKey: true, shiftKey: true }, "larger"],
    ["Ctrl+Num+", { key: "+", code: "NumpadAdd", ctrlKey: true }, "larger"],
    ["Ctrl+-", { key: "-", code: "Minus", ctrlKey: true }, "smaller"],
    ["Ctrl+Num-", { key: "-", code: "NumpadSubtract", ctrlKey: true }, "smaller"],
    ["Ctrl+0", { key: "0", code: "Digit0", ctrlKey: true }, "reset"],
    ["Ctrl+Num0", { key: "0", code: "Numpad0", ctrlKey: true }, "reset"],
  ];

  it.each(FONT_KEYS)("%s (event %s) calls changeFontSize with its change and prevents the default", (_name, init, change) => {
    const event = keydown(document.body, init);

    expect(deps.changeFontSize).toHaveBeenCalledTimes(1);
    expect(deps.changeFontSize).toHaveBeenCalledWith(change);
    expect(event.defaultPrevented).toBe(true);
  });

  it.each(FONT_KEYS)("%s works with the focus in the terminal too", (_name, init, change) => {
    keydown(terminalTarget(), init);

    expect(deps.changeFontSize).toHaveBeenCalledWith(change);
  });

  it.each(FONT_KEYS)("%s has no effect in an input field outside the terminal", (_name, init) => {
    const inInput = keydown(textField(), init);
    const inTextArea = keydown(textArea(), init);

    expect(deps.changeFontSize).not.toHaveBeenCalled();
    expect(inInput.defaultPrevented).toBe(false);
    expect(inTextArea.defaultPrevented).toBe(false);
  });

  it("has no effect with a dialog open", () => {
    deps.isDialogOpen.mockReturnValue(true);

    const event = keydown(document.body, { key: "0", code: "Digit0", ctrlKey: true });

    expect(deps.changeFontSize).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  // AltGr on Windows is Ctrl+Alt; AltGr+0 gives `}` on the German keyboard and
  // has to go to the terminal.
  it.each([
    ["Ctrl+Alt+0", { key: "0", code: "Digit0", ctrlKey: true, altKey: true }],
    ["AltGr+0 as Ctrl+Alt with AltGraph", { key: "}", code: "Digit0", ctrlKey: true, altKey: true, modifierAltGraph: true }],
    ["Ctrl with AltGraph", { key: "0", code: "Digit0", ctrlKey: true, modifierAltGraph: true }],
    ["Ctrl+Alt+= ", { key: "=", code: "Equal", ctrlKey: true, altKey: true }],
    ["Ctrl+Meta+0", { key: "0", code: "Digit0", ctrlKey: true, metaKey: true }],
    ["0 without Ctrl", { key: "0", code: "Digit0" }],
    ["Ctrl+Num0 without Num Lock (Insert)", { key: "Insert", code: "Numpad0", ctrlKey: true }],
  ] as [string, KeyboardEventInit][])("%s has no effect, in the terminal or outside", (_name, init) => {
    const inTerminal = keydown(terminalTarget(), init);
    const outside = keydown(document.body, init);

    expectNoAction();
    expect(inTerminal.defaultPrevented).toBe(false);
    expect(outside.defaultPrevented).toBe(false);
  });
});

describe("keyboard: Escape restores a maximized tile", () => {
  it("restores outside the terminal and then prevents the default", () => {
    deps.restoreMaximized.mockReturnValue(true);

    const event = keydown(document.body, { key: "Escape" });

    expect(deps.restoreMaximized).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("does not prevent Escape when no tile is maximized", () => {
    const event = keydown(document.body, { key: "Escape" });

    expect(deps.restoreMaximized).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(false);
  });

  it("acts neither in the terminal nor with a dialog open", () => {
    deps.restoreMaximized.mockReturnValue(true);

    const inTerminal = keydown(terminalTarget(), { key: "Escape" });
    deps.isDialogOpen.mockReturnValue(true);
    const withDialog = keydown(document.body, { key: "Escape" });

    expect(deps.restoreMaximized).not.toHaveBeenCalled();
    expect(inTerminal.defaultPrevented).toBe(false);
    expect(withDialog.defaultPrevented).toBe(false);
  });

  it("skips an Escape that something has handled already (defaultPrevented)", () => {
    // The search field, a menu or an input field needed this Escape for itself
    // and called `preventDefault()`; the tile stays maximized.
    deps.restoreMaximized.mockReturnValue(true);
    const field = textField();
    field.addEventListener("keydown", (event) => {
      if (event.key === "Escape") event.preventDefault();
    });

    const event = keydown(field, { key: "Escape" });

    expect(event.defaultPrevented).toBe(true);
    expect(deps.restoreMaximized).not.toHaveBeenCalled();
  });
});

describe("keyboard: uninstall", () => {
  it("removes all listeners from document and window", () => {
    deps.restoreMaximized.mockReturnValue(true);
    uninstall();

    const chordEvent = chord("B");
    const escapeEvent = keydown(document.body, { key: "Escape" });
    const browserKey = keydown(document.body, { key: "F5" });
    const menu = contextmenu(document.body);
    const settings = keydown(document.body, { key: ",", ctrlKey: true });
    const fontKey = keydown(document.body, { key: "=", ctrlKey: true });

    expect(deps.toggleSidebar).not.toHaveBeenCalled();
    expect(deps.restoreMaximized).not.toHaveBeenCalled();
    expect(deps.openSettings).not.toHaveBeenCalled();
    expect(deps.changeFontSize).not.toHaveBeenCalled();
    expect(chordEvent.defaultPrevented).toBe(false);
    expect(escapeEvent.defaultPrevented).toBe(false);
    expect(browserKey.defaultPrevented).toBe(false);
    expect(menu.defaultPrevented).toBe(false);
    expect(settings.defaultPrevented).toBe(false);
    expect(fontKey.defaultPrevented).toBe(false);
  });
});
