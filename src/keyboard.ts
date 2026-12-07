// Document-wide key listeners, in a module of their own next to main.ts so
// that the key rules can be tested without the whole app state: the chord
// handler, the font size keys (UX spec §6.7) and Escape for the maximized
// tile. Then the borders to the browser (UX spec §8.1, §8.2): the keys and
// the context menu that WebView2 would otherwise handle as on a web page, and
// the chords in text fields. What an action does is up to main.ts: this
// module knows neither `AppState` nor the DOM beyond the event target, and
// passes each action to exactly one dependency.
import { fontSizeKeyChange, isAppChord, isPlainCtrlAppKey, matchAction, type FontSizeChange } from "./keymap";
import { isMacOS } from "./platform";

/** One callback per action into the state of main.ts. */
export interface KeyboardDeps {
  /** `session.new`: a session on the target host (UX spec §7.9; first the
   * host of the focused tile). */
  newSession(): void;
  /** `sidebar.toggle` */
  toggleSidebar(): void;
  /** `sidebar.focus` */
  focusSidebar(): void;
  /** `tile.maximize`: maximize or restore the focused tile. */
  toggleMaximize(): void;
  /** `tile.moveEarlier`/`tile.moveLater`: move the focused tile one position
   * earlier (-1) or later (1) (spec 2026-10-19 §5.4). */
  moveTile(delta: 1 | -1): void;
  /** `session.select.N`: focus the tile at position N (spec 2026-10-19
   * §5.7). */
  selectTile(n: number): void;
  /** `session.prev`: focus the previous tile. */
  prevSession(): void;
  /** `session.next`: focus the next tile. */
  nextSession(): void;
  /** `session.nextWaiting` */
  nextWaiting(): void;
  /** `settings.open` (Ctrl+,, UX spec §8.3): open the settings dialog. */
  openSettings(): void;
  /** `quickOpen` (Ctrl+Shift+P, UX spec §7.5): show Quick open. */
  openQuickOpen(): void;
  /** Font size of all terminals (UX spec §6.7): larger, smaller or back to
   * the default. */
  changeFontSize(change: FontSizeChange): void;
  /** Escape: restores a maximized tile; `true` if there was one. */
  restoreMaximized(): boolean;
  /** Is a dialog overlay or the host key prompt (TOFU) open? Then the
   * keyboard belongs to it. */
  isDialogOpen(): boolean;
}

/** `<input>` types that take typing and so keep the native edit menu and
 * their editing keys. Checkboxes, buttons and sliders are not among them:
 * there is nothing to edit. */
const TEXT_INPUT_TYPES = new Set(["text", "search", "url", "tel", "email", "password", "number"]);

/** Is `target` in the terminal? xterm.js puts its root element `.xterm`,
 * with the helper textarea, into the tile's container (see `terminal.ts`). */
function inTerminal(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".xterm") !== null;
}

/** The terminal's helper textarea: the only element where xterm takes keys
 * and sends them to the program (`CoreBrowserTerminal`). With "Screen reader
 * support", xterm also adds rows to the `.xterm` subtree that can hold the
 * focus (`tabIndex = -1`; a screen reader puts it there). A key on such a row
 * reaches no program, so the browser keys stay blocked there as outside the
 * terminal; otherwise Ctrl+R would reload the app. */
function isTerminalInput(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLTextAreaElement && target.classList.contains("xterm-helper-textarea") && inTerminal(target)
  );
}

/** A field of the UI that takes typing. xterm's helper textarea is a
 * `<textarea>` too, but belongs to the terminal (`inTerminal`). */
function isTextField(target: EventTarget | null): boolean {
  if (inTerminal(target)) return false;
  if (target instanceof HTMLTextAreaElement) return true;
  return target instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(target.type);
}

/** Function keys that WebView2 handles as on a web page (UX spec §8.1):
 * reload (F5), find in page (F3) and caret browsing (F7). With any modifier,
 * since Shift+F3 searches backwards and Ctrl+F5 reloads without the cache. In
 * the terminal they belong to the program. */
const BROWSER_FUNCTION_KEYS = new Set(["F5", "F3", "F7"]);

/** The browser's media keys (UX spec §8.1). They are blocked everywhere, also
 * in the terminal and with any modifier: xterm does not send them to the
 * program, and without the block they would fall through to WebView2 --
 * BrowserRefresh would reload the app. */
const BROWSER_MEDIA_KEYS = new Set([
  "BrowserBack",
  "BrowserForward",
  "BrowserRefresh",
  "BrowserSearch",
  "BrowserHome",
  "BrowserStop",
  "BrowserFavorites",
]);

/** Ctrl+letter with a browser function: reload (R), print (P), find in page
 * (F, G), save (S), open (O), view source (U), downloads (J). Ctrl+H
 * (history) is missing on purpose, see `isBrowserKey`. */
const BROWSER_CTRL_LETTERS = new Set(["r", "p", "f", "g", "s", "o", "u", "j"]);

/** Is this a browser key that has no business in the app outside the
 * terminal? The editing keys (Ctrl+C/V/X/A/Z/Y, arrows) and F12 never are;
 * `onBrowserKeydown` blocks the media keys before this, also in the terminal.
 *
 * Ctrl+letter stays a browser key with Shift too: Ctrl+Shift+R also reloads,
 * and in a text field a Ctrl+Shift chord without an app action would
 * otherwise be left to the browser (UX spec §8.2). Bound app chords such as
 * Ctrl+Shift+F or P also go through the chord handler below. */
function isBrowserKey(event: KeyboardEvent): boolean {
  if (BROWSER_FUNCTION_KEYS.has(event.key)) return true;
  // The cheap checks first: a keydown that is not a real KeyboardEvent (from
  // autofill, for example) must not throw here.
  if (!event.ctrlKey && !event.altKey) return false;
  // AltGr (Ctrl+Alt on Windows) types @, the euro sign, backslash and the
  // brackets on the German keyboard, and accented letters on other layouts.
  // That is input and never a browser key, even when the letter key is on the
  // list. Whether Chromium clears Ctrl and Alt for it or not, the key drops
  // out here in both cases (see `isAppChord`).
  if (event.metaKey || event.getModifierState("AltGraph")) return false;
  if (event.altKey) {
    // Back and forward are exactly Alt+Arrow, and only outside macOS: there
    // Option+Arrow jumps by word in a text field, and WKWebView has no such
    // browser key.
    if (isMacOS()) return false;
    return !event.ctrlKey && !event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight");
  }
  // With Shift or Caps Lock the key is "R", not "r".
  const letter = event.key.toLowerCase();
  if (BROWSER_CTRL_LETTERS.has(letter)) return true;
  // Ctrl+H (history) only outside input fields (UX spec §8.1). Only here is
  // the target checked for a field: only this key needs the answer.
  return letter === "h" && !isTextField(event.target);
}

/** Attaches the listeners to `document` and `window` and returns the function
 * that removes them. */
export function installKeyboard(deps: KeyboardDeps): () => void {
  // A document-wide chord handler for the actions that need `AppState` or the
  // sidebar and grid, which `terminal.ts` has no access to: every action with
  // a branch in the `switch` below. Design system §7.5 introduced it for the
  // tile and sidebar actions; the bindings are in `keymap.ts`.
  //
  // It sees EVERY Ctrl+Shift chord a second time, also when a terminal tile
  // has the focus: the key handler of `terminal.ts` returns `false` to xterm
  // for these chords and never calls `stopPropagation()`, so the `keydown`
  // reaches `document` whatever has the focus. Copy, search and close
  // (`clipboard.copy`, `search.local`, `session.close`) stay with
  // `terminal.ts`, which holds `term` and the `SearchAddon`; Chromium pastes
  // by itself (`clipboard.paste`), in the terminal (UX spec §6.1) as in a text
  // field (§8.2). So the `switch` has no branch for these four. `session.new`
  // is wired only here: wired in `terminal.ts` too, one press would create
  // two sessions.
  //
  // UX spec §8.3: besides all Ctrl+Shift chords, Ctrl alone belongs to the
  // app on the keys of the exception list, but only one of them has an action
  // (Ctrl+,). Ctrl+=, Ctrl+- and Ctrl+0 have none; they are the fixed font
  // size keys (`onFontSizeKeydown` below) and are left alone here. With the
  // focus in the terminal, Ctrl+, arrives here too: `terminal.ts` returns
  // `false` to xterm and stops nothing.
  function onAppChordKeydown(event: KeyboardEvent): void {
    const chord = isAppChord(event);
    if (!chord && !isPlainCtrlAppKey(event)) return;
    const action = matchAction(event);
    if (!chord && action === null) return;
    // UX spec §8.2: in a text field outside the terminal, a chord belongs to
    // the app only if it has an action. Without one it stays with the field:
    // Ctrl+Shift+Arrow, Home, End and Z select and redo there.
    // `onBrowserKeydown` below blocks the browser keys (Ctrl+Shift+R, P, ...)
    // regardless.
    if (action === null && isTextField(event.target)) return;
    // Otherwise all Ctrl+Shift chords belong to the app (see keymap.ts), an
    // unbound chord too: a browser default (such as Chromium's own
    // Ctrl+Shift+B for the bookmarks bar) must never come through, whether or
    // not an action runs below. The one exception is paste. In the terminal
    // (UX spec §6.1) the default IS wanted: Chromium pastes into xterm's
    // helper textarea without a clipboard read permission, and `terminal.ts`
    // leaves the key unprevented for that too. In a text field (§8.2)
    // Chromium pastes as plain text. Ctrl+Shift+C stays caught. The text
    // field is checked only for this action.
    const nativePaste =
      action === "clipboard.paste" && (inTerminal(event.target) || isTextField(event.target));
    if (!nativePaste) event.preventDefault();
    // While a dialog is open, the keyboard belongs to its focus trap
    // (`onDialogKeydown` in `views/dialog.ts`): a chord that changes
    // `state.hosts` or `state.tiles` in the background would be invisible to
    // the dialog and let the sidebar or grid drift behind the scrim.
    if (deps.isDialogOpen()) return;

    if (!action) return;

    switch (action) {
      case "session.prev":
        deps.prevSession();
        break;
      case "session.next":
        deps.nextSession();
        break;
      case "session.nextWaiting":
        deps.nextWaiting();
        break;
      case "session.select.1":
      case "session.select.2":
      case "session.select.3":
      case "session.select.4":
      case "session.select.5":
      case "session.select.6":
      case "session.select.7":
      case "session.select.8":
      case "session.select.9":
        deps.selectTile(Number(action.slice("session.select.".length)));
        break;
      case "tile.maximize":
        deps.toggleMaximize();
        break;
      case "tile.moveEarlier":
        deps.moveTile(-1);
        break;
      case "tile.moveLater":
        deps.moveTile(1);
        break;
      case "sidebar.toggle":
        deps.toggleSidebar();
        break;
      case "sidebar.focus":
        deps.focusSidebar();
        break;
      case "session.new":
        deps.newSession();
        break;
      case "settings.open":
        deps.openSettings();
        break;
      case "quickOpen":
        deps.openQuickOpen();
        break;
      default:
        // clipboard.copy/paste, search.local, session.close: left to
        // `terminal.ts` or Chromium (see above). Without a focused terminal,
        // copy, search and close do nothing on purpose: there is nothing to
        // copy, search or close.
        break;
    }
  }

  // Font size (UX spec §6.7): fixed keys outside the table, read from
  // `event.key` (`fontSizeKeyChange` in keymap.ts). They work everywhere, also
  // with the focus in the terminal: its helper textarea does not count as an
  // input field, and `terminal.ts` lets the keys through to the document. The
  // exceptions are input fields outside `.xterm` and an open dialog; there the
  // key is not prevented. `defaultPrevented` does not count here: on the US
  // keyboard `+` is Ctrl+Shift+=, a Ctrl+Shift chord without an action, which
  // `onAppChordKeydown` above (registered earlier) has already prevented.
  // `terminal.ts` does not prevent it: its key handler returns `false` for the
  // font size keys before it reaches the chord branch.
  function onFontSizeKeydown(event: KeyboardEvent): void {
    const change = fontSizeKeyChange(event);
    if (change === null) return;
    if (isTextField(event.target) || deps.isDialogOpen()) return;
    event.preventDefault();
    deps.changeFontSize(change);
  }

  // A second, separate Escape handler (design system §7.4): it restores a
  // maximized tile. It is not part of `onDialogKeydown`, whose Escape branch
  // is on `document` only while a dialog is open (`openDialog`/`closeDialog`
  // in `views/dialog.ts`); a tile can be maximized with no dialog open, so
  // this handler is always attached. With a dialog open AND a tile maximized,
  // Escape closes the dialog and leaves the tile as it is (doing both at once
  // would confuse): `if (deps.isDialogOpen()) return` below makes that hold
  // whatever the order the two listeners were registered in.
  //
  // The guard against the `.xterm` subtree (design system §7.4 asks for it):
  // an Escape in the terminal is meant for the program, a running vim for
  // example, and must never restore the tile as well. On its helper textarea
  // xterm handles a plain Escape itself and stops it (`preventDefault()` and
  // `stopPropagation()`), so from there it does not even reach `document`;
  // the guard covers the whole subtree regardless, the screen reader rows
  // included. Ctrl+Shift+M is not affected: it is an app chord and so "the
  // way out when the focus is in the terminal" (design system §7.5).
  //
  // `defaultPrevented` (UX spec §8.2): a field or bar that needed this Escape
  // for itself, to close, calls `preventDefault()`, and the tile stays
  // maximized. The other listener needs no `stopPropagation()` for that.
  function onMaximizedEscapeKeydown(event: KeyboardEvent): void {
    if (event.key !== "Escape") return;
    if (event.defaultPrevented) return;
    if (inTerminal(event.target)) return;
    if (deps.isDialogOpen()) return;
    if (deps.restoreMaximized()) event.preventDefault();
  }

  // Browser keys (UX spec §8.1): one listener in the capture phase on
  // `window`, so that it runs before every listener of the UI and works even
  // when one of them stops propagation. Without it F5 or Ctrl+R reloads the
  // whole app -- the UI loses all its terminals and connections -- and
  // Ctrl+P, Ctrl+F or Ctrl+S open the dialogs of a web page. Only the default
  // is prevented; the event goes on.
  //
  // In the terminal's helper textarea, xterm sends the Ctrl and Alt keys to
  // the program (Ctrl+R is the reverse search of the shell), so they are left
  // alone there; only F5, F3, F7 and Shift+Tab have their default prevented,
  // see below. The media keys come first: they apply there too. The screen
  // reader rows are inside the terminal but take no key (`isTerminalInput`);
  // the rule from outside applies there.
  function onBrowserKeydown(event: KeyboardEvent): void {
    if (BROWSER_MEDIA_KEYS.has(event.key)) {
      event.preventDefault();
      return;
    }
    if (isTerminalInput(event.target)) {
      // With "Screen reader support", xterm does not prevent a key without
      // Ctrl or Alt itself, except Tab, Enter and Escape, so that the screen
      // reader reads the helper textarea (`CoreBrowserTerminal._keyDown`).
      // F5, F3 and F7 would then fall through to WebView2 (F5 would reload
      // the app), and Shift+Tab would take the focus from the terminal. xterm
      // does not look at `defaultPrevented`: the program still gets the key.
      if (BROWSER_FUNCTION_KEYS.has(event.key) || (event.key === "Tab" && event.shiftKey)) event.preventDefault();
      return;
    }
    if (isBrowserKey(event)) event.preventDefault();
  }

  // The browser menu ("Reload", "Print") does not exist in the app (UX spec
  // §8.1). Text fields keep their native edit menu, and the terminal opens its
  // own menu (`terminal.ts`, §6.3): there the container calls
  // `preventDefault()` itself, and this listener is neither needed nor
  // involved.
  function onContextMenu(event: MouseEvent): void {
    if (inTerminal(event.target) || isTextField(event.target)) return;
    event.preventDefault();
  }

  window.addEventListener("keydown", onBrowserKeydown, true);
  window.addEventListener("contextmenu", onContextMenu, true);
  document.addEventListener("keydown", onAppChordKeydown);
  document.addEventListener("keydown", onFontSizeKeydown);
  document.addEventListener("keydown", onMaximizedEscapeKeydown);
  return () => {
    window.removeEventListener("keydown", onBrowserKeydown, true);
    window.removeEventListener("contextmenu", onContextMenu, true);
    document.removeEventListener("keydown", onAppChordKeydown);
    document.removeEventListener("keydown", onFontSizeKeydown);
    document.removeEventListener("keydown", onMaximizedEscapeKeydown);
  };
}
