// The terminal of a tile: xterm.js in the WebView, wired to one tmux session
// through the backend (open, output with flow control, input, resize), with
// clipboard, search, links and screen reader support. Flow control: spec
// 2026-07-25 §9.1; resizing: §6.4 and V12. xterm 6 has no canvas renderer;
// without WebGL it draws with the DOM renderer (spec 2026-07-25 §11.1).

import { Terminal, type IBufferRange, type ITheme } from "@xterm/xterm";
import { WebglAddon } from "@xterm/addon-webgl";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  SHIFT_ENTER_SEQUENCE,
  fontSizeKeyChange,
  isAppChord,
  isPlainCtrlAppKey,
  isShiftEnter,
  matchAction,
} from "./keymap";
import { clipboardKeyAction, decodeOsc52, sanitizePaste } from "./terminal-clipboard";
import { FitWithoutScrollbar } from "./terminal-fit";
import { linkShowsTarget, rangeShowsTarget } from "./terminal-links";
import type { OpenQueue } from "./terminal-open-queue";
import { TERMINAL_PALETTES } from "./terminal-palette";
import { clampFontSize, onTerminalPrefsChanged, setTerminalPrefs, terminalPrefs } from "./terminal-prefs";
import { currentTheme, themeParts, type AccentId, type BaseId, type ThemeId } from "./theme";
import { isAndroid } from "./platform";
import { randomId } from "./random-id";
import { consumeModifiers, takeKeySequence, type TouchKeyId } from "./touch-keys";
import { attachTouchScroll, type TouchOrigin } from "./touch-scroll";
import { openTerminalMenu, type TerminalMenuItem, type TerminalMenuTexts } from "./views/terminal-menu";
import {
  EMPTY_SEARCH_TEXTS,
  SEARCH_HIGHLIGHT_LIMIT,
  createTerminalSearch,
  type SearchDecorations,
  type TerminalSearchTexts,
} from "./views/terminal-search";
import "@xterm/xterm/css/xterm.css";

/** The debounce for resizing (spec 2026-07-25 §6.4, V12): an agent that
 * renders inline (Codex) sends `ESC[3J` on every resize and so deletes the
 * SERVER-SIDE tmux scrollback for good. So the size changes only when the
 * tile's pixel size really changes, never because another terminal is shown:
 * `scheduleRefit` runs on the window's `resize` event, `refit()` and
 * `setFontSize`, never on a `ResizeObserver` on the container. That observer
 * fires whenever the container is hidden or shown, the trigger V12 rules
 * out. */
const RESIZE_DEBOUNCE_MS = 300;

/** UX spec §6.7: Ctrl+wheel changes the font size by 1 px per 100 units of
 * delta. A wheel notch reports 100 in WebView2; a touchpad pinch reports
 * small deltas that add up. */
const WHEEL_UNITS_PER_STEP = 100;

/** Larger input goes out in parts of this size, one after the other
 * (`enqueueInput` below). */
export const INPUT_CHUNK_BYTES = 64 * 1024;

/** How long typed input waits at most for the sign that psmux reads it
 * (`OpenedTerminal` in `commands.rs`), once the channel is attached and has
 * sent output. The first output is the Windows console's own, before psmux
 * runs, so the limit leaves time for a slow start of psmux. Without the sign
 * the input goes out all the same. */
export const INPUT_SIGN_TIMEOUT_MS = 10_000;

/** xterm's answers to a program's questions, as far as no key sends the same:
 * an OSC with a number, a DCS, a `CSI ?` or `CSI >`. A cursor position is
 * not among them, since `CSI 1;2R` is also Shift+F3. */
const TERMINAL_REPLY = /^\x1b(?:\]\d|P[\d>]|\[[?>])/;

/** Input from before the program reads it (`pendingInput` below). */
interface EarlyInput {
  bytes: Uint8Array;
  reply: boolean;
  /** Goes out as a send of its own (ESC CR, see `term.onData`). */
  alone: boolean;
}

/** A `send_input` call that has not gone out yet. All parts of one large
 * input share `burst`: if one fails, the rest are dropped. */
interface InputJob {
  parts: Uint8Array[];
  size: number;
  burst: { failed: boolean };
  mergeable: boolean;
}

/** The parts joined into one array of length `size`. */
function joinBytes(parts: readonly Uint8Array[], size: number): Uint8Array {
  if (parts.length === 1) return parts[0];
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

export interface TerminalHandle {
  dispose(): void;
  /** Starts or extends the same debounced `RESIZE_DEBOUNCE_MS` timer as a
   * real `resize` event of the window: the same path, not a second one
   * (design system §5.5). The grid calls this after every change to the pixel
   * size of a visible tile (layout, maximize, restore, the sidebar's width)
   * and never calls `resize_terminal` itself. */
  refit(): void;
  /** Puts the keyboard focus into this terminal. Called only from a user
   * action (see `GridHandle.focusActiveTile`), never from a redraw: a
   * terminal that took the focus on every notification would pull it out of
   * the sidebar while the user types there. */
  focus(): void;
  /** Changes `term.options.theme` of the running terminal (UI v2 spec §5.5,
   * §12.2): no new terminal, no fit(), no `resize_terminal`. */
  setTheme(theme: ThemeId): void;
  /** Sets `term.options.fontSize` (clamped to 10-20) on the running terminal
   * and fits it through `scheduleRefit()`, the debounced path of `refit()`
   * (UX spec §6.7): one `resize_terminal` per gesture, and only if the
   * columns or rows change. The same size schedules nothing. */
  setFontSize(size: number): void;
  /** The caller locks the input while the tile shows "Reconnecting…" or the
   * lock strip (UX spec §5.4, §5.5), even before the channel has reported its
   * loss. Unlocking lifts only this lock: a lost channel stays locked. */
  setInputLocked(locked: boolean): void;
  /** The tile is hidden because another one is maximized (spec 2026-10-19
   * §8.1). While it is hidden, a refit measures nothing and sends nothing.
   * `setHidden(false)` schedules nothing itself; the grid starts the refit
   * when the tile is shown again. */
  setHidden(hidden: boolean): void;
  /** A key of the touch bar, with the latch for Ctrl and Alt (Android spec
   * 2026-10-27 §5.2). It goes through `term.input`, the path of typed input,
   * so through the buffer and the input lock as well. */
  sendTouchKey(id: TouchKeyId): void;
}

/** Each error path of the terminal has its own text (UX spec §6.9): open,
 * copy, paste, input and resize. The caller picks the text by this kind,
 * because this file does not know `en.json`. A failed ack has no kind: it
 * goes only to the console. */
export type TerminalErrorKind = "open" | "copy" | "paste" | "input" | "resize";

/** What `onError` reports: the kind and the raw text of the cause. The raw
 * text is never the visible sentence; it is only behind "Copy details" on the
 * banner (UX spec §10). */
export interface TerminalError {
  kind: TerminalErrorKind;
  detail: string;
}

/** Options of `mountTerminal`. Of the app's chords, only Ctrl+Shift+W comes
 * to the caller from here (`onCloseTerminal`). Copy and search are wired in
 * this file (the key handler below), because they need `term` and the
 * `SearchAddon`; `keyboard.ts` handles every other chord. Chromium pastes by
 * itself (UX spec §6.1); only the menu and the right click read the
 * clipboard here (UX spec §6.3). */
export interface MountOptions {
  /** Ctrl+Shift+W, "close terminal (session keeps running)" (spec 2026-07-25
   * §7.4). Does NOT call `dispose()` on the handle: the caller
   * (`views/grid.ts`) passes it on to `main.ts`, which closes the tile, and
   * the grid then disposes the handle. */
  onCloseTerminal?: () => void;
  /** The two entries of the terminal menu that move the tile one position
   * earlier (-1) or later (1) (spec 2026-10-19 §5.4). The tile belongs to the
   * caller; without this callback the entries are missing. */
  onMoveTile?: (delta: 1 | -1) => void;
  /** Whether there is a position in that direction; if not, the entry is
   * greyed out. */
  canMoveTile?: (delta: 1 | -1) => boolean;
  /** The labels of the search bar (Ctrl+Shift+F, UX spec §6.6): placeholder,
   * counter, and the buttons' names and tooltips. They come from the caller,
   * because all strings live in `en.json` (spec 2026-07-25 §7.7). Without
   * them the bar still opens, with empty labels. */
  searchTexts?: TerminalSearchTexts;
  /** The tooltip over a link ("Ctrl+click to open", UX spec §6.5). From the
   * caller like `searchTexts`; without it there is no tooltip. */
  linkHint?: string;
  /** The confirmation before an OSC 8 link whose visible text does not show
   * its target: the entry that opens it ("Open link") and the line below it.
   * From the caller like `linkHint`. Without them such a link does not open:
   * never before the user has seen the target. */
  linkConfirmTexts?: { open: string; note: string };
  /** After every successful copy: keys, menu, right click, copy on select and
   * OSC 52 (UX spec §6.1, §6.2). The caller shows the "Copied" chip in the
   * tile header. */
  onCopied?: () => void;
  /** The labels, shortcuts and hint line of the terminal menu that a right
   * click opens (UX spec §6.3). From the caller like `searchTexts`. Without
   * them a right click opens no menu; the browser's menu stays off anyway. */
  menuTexts?: TerminalMenuTexts;
  /** This view's channel ended without the view closing it
   * (`terminal://connection-lost`; see `OutputSink::connection_lost` in
   * `commands.rs`). `mountTerminal` locks the input itself
   * (`term.options.disableStdin`, which needs `term`); this callback is ONLY
   * for the visible state, whose DOM the caller holds. The same delegation as
   * `onError`. */
  onConnectionLost?: () => void;
  /** `open_terminal` failed, so this channel never came into being (a
   * session that has ended meanwhile, or a channel limit, spec 2026-10-19
   * §8.3). Also called when the event listeners cannot be
   * registered.
   *
   * A callback of its own, although `onError` also reports the kind `open`:
   * the caller locks the input on it, and only this event may do that. A
   * failed copy would otherwise lock a healthy terminal.
   *
   * `onError` fires as well: this callback is about the tile's state,
   * `onError` about the message. */
  onOpenFailed?: () => void;
  /** `open_terminal` has attached: the counterpart of `onOpenFailed`. After a
   * silent reattach, the tile removes its "Reconnecting…" notice when this
   * fires (UX spec §5.5). */
  onOpened?: () => void;
  /** Columns and rows after every fit: when mounting and after each debounced
   * refit (spec 2026-10-19 §8.4). The caller shows from them whether the tile
   * is too narrow; the app never changes the layout or closes a tile to make
   * room. */
  onSize?: (cols: number, rows: number) => void;
  /** At most four `open_terminal` calls per host at once (spec 2026-10-19
   * §8.1). Without a queue the view opens at once. The key is this call's
   * `hostId` (the runtime ID). The view joins the queue when it mounts and
   * sends once it has a slot and both listeners are registered; the answer to
   * `open_terminal` frees the slot, also after `dispose()`. A view disposed
   * before it sends leaves the queue or passes its slot on at once. */
  openQueue?: OpenQueue;
  /** Reports each change of whether the view waits for a slot: `true` while
   * mounting if none is free, `false` once one is granted (synchronously in
   * another view's `release()`). A view granted a slot at once reports
   * nothing, a disposed one nothing more. If the callback throws, the error
   * goes only to the console (`console.error`) and harms nothing: with
   * `false` neither the view that frees the slot nor the opening of this
   * view, with `true` neither the mounting nor the queued ticket. */
  onQueued?: (queued: boolean) => void;
  /** Sessions on the default socket attach only through their binding
   * (standard-socket spec 2026-10-25 §6.4). Without `socket` it is the app's
   * own socket, and the field stays out of every call. */
  socket?: "app" | "default";
  sessionId?: number | null;
  serverPid?: number | null;
  serverStartTime?: number | null;
  windowId?: number | null;
  paneId?: number | null;
  panePid?: number | null;
}

interface OutputEventPayload {
  host_id: string;
  session: string;
  open_id: string;
  bytes: number[];
}

/** The payload of `terminal://connection-lost`. */
interface ConnectionLostEventPayload {
  host_id: string;
  session: string;
  open_id: string;
}

type BaseSurfaces = Pick<
  ITheme,
  | "background" | "cursorAccent" | "selectionInactiveBackground"
  | "scrollbarSliderBackground" | "scrollbarSliderHoverBackground" | "scrollbarSliderActiveBackground"
>;
type AccentSurfaces = Pick<ITheme, "cursor" | "selectionBackground">;

/** The surfaces per base (colour spec §5). The values are the tokens in
 * `styles.css`; a test in `terminal.test.ts` binds the two. The background
 * is the `--ab-term-bg` of each base, not `--ab-bg-canvas`, and it must be
 * set: without `theme.background` xterm would take `#000`, and the tile
 * would show two different blacks. */
const TERMINAL_BASES: Record<BaseId, BaseSurfaces> = {
  graphite: {
    background: "#0F1115",
    cursorAccent: "#0F1115",
    selectionInactiveBackground: "#2A323D",
    scrollbarSliderBackground: "rgba(255, 255, 255, 0.34)",
    scrollbarSliderHoverBackground: "#939CAA",
    scrollbarSliderActiveBackground: "#C9D0DA",
  },
  slate: {
    background: "#0D111A",
    cursorAccent: "#0D111A",
    selectionInactiveBackground: "#283349",
    scrollbarSliderBackground: "rgba(255, 255, 255, 0.34)",
    scrollbarSliderHoverBackground: "#94A0B4",
    scrollbarSliderActiveBackground: "#C6CFDD",
  },
  midnight: {
    background: "#0A0B0D",
    cursorAccent: "#0A0B0D",
    selectionInactiveBackground: "#232830",
    scrollbarSliderBackground: "rgba(255, 255, 255, 0.34)",
    scrollbarSliderHoverBackground: "#8E96A3",
    scrollbarSliderActiveBackground: "#C5CBD4",
  },
  mocha: {
    background: "#110F0D",
    cursorAccent: "#110F0D",
    selectionInactiveBackground: "#3A322C",
    scrollbarSliderBackground: "rgba(255, 255, 255, 0.34)",
    scrollbarSliderHoverBackground: "#A1968B",
    scrollbarSliderActiveBackground: "#D4CCC3",
  },
  plum: {
    background: "#100E14",
    cursorAccent: "#100E14",
    selectionInactiveBackground: "#302B3B",
    scrollbarSliderBackground: "rgba(255, 255, 255, 0.34)",
    scrollbarSliderHoverBackground: "#9B94AA",
    scrollbarSliderActiveBackground: "#CFC9DA",
  },
  pine: {
    background: "#0C110F",
    cursorAccent: "#0C110F",
    selectionInactiveBackground: "#28332F",
    scrollbarSliderBackground: "rgba(255, 255, 255, 0.34)",
    scrollbarSliderHoverBackground: "#8FA099",
    scrollbarSliderActiveBackground: "#C4D0CA",
  },
};

/** Per accent: the cursor is the accent, the selection a tint of it. For red
 * and green the tint is almost neutral, because agents' diffs show red and
 * green backgrounds themselves (colour spec §2, rule 5). */
const TERMINAL_ACCENTS: Record<AccentId, AccentSurfaces> = {
  turquoise: { cursor: "#2DD4BF", selectionBackground: "#2B4A52" },
  blue: { cursor: "#6FA8FF", selectionBackground: "#2B3E5C" },
  violet: { cursor: "#A193FC", selectionBackground: "#403D58" },
  pink: { cursor: "#F180B5", selectionBackground: "#543743" },
  red: { cursor: "#F66C69", selectionBackground: "#493E3D" },
  orange: { cursor: "#FA9947", selectionBackground: "#533B29" },
  green: { cursor: "#59D483", selectionBackground: "#3B443D" },
};

/** The base gives the surfaces and the palette (text and the 16 ANSI
 * colours, `terminal-palette.ts`), the accent the cursor and the selection. */
export function terminalTheme(id: ThemeId): ITheme {
  const { accent, base } = themeParts(id);
  return { ...TERMINAL_PALETTES[base], ...TERMINAL_BASES[base], ...TERMINAL_ACCENTS[accent] };
}

/** The colours of search matches (UX spec §6.6), taken from the terminal
 * theme and so from the tokens in `styles.css` that `terminalTheme` is bound
 * to. There is no colour literal of its own here.
 *
 * All matches sit on the base's inactive selection colour, the active one on
 * the accent's selection colour with a border in the accent (the cursor).
 * The fills stay dark enough for the light terminal text; the border makes
 * the difference. The addon draws only `#RRGGBB`, and every theme value used
 * here is one. The type requires the overview ruler colours, although the
 * terminal shows no overview ruler. */
export function searchDecorations(theme: ITheme): SearchDecorations {
  const accent = theme.cursor ?? theme.foreground ?? TERMINAL_PALETTES.graphite.foreground;
  const active = theme.selectionBackground ?? accent;
  const others = theme.selectionInactiveBackground ?? active;
  return {
    matchBackground: others,
    matchOverviewRuler: accent,
    activeMatchBackground: active,
    activeMatchBorder: accent,
    activeMatchColorOverviewRuler: accent,
  };
}

/** Releases the WebGL context of the terminal in `container` (spec
 * 2026-10-19 §8.2). xterm does not do that on dispose (the cleanup that the
 * `WebglRenderer` constructor registers only removes the canvas), and
 * Chromium keeps at most 16 contexts: with nine tiles, every replace,
 * reconnect or reattach would leave dead ones that count until garbage
 * collection (maximizing only hides tiles and disposes nothing, spec
 * 2026-10-19 §8.1). The GL canvas is the canvas without a class under
 * `.xterm-screen` (the render layers carry classes); without WebGL there is
 * none, and nothing happens. */
export function releaseWebglContext(container: HTMLElement): void {
  const canvas = container.querySelector<HTMLCanvasElement>(".xterm-screen canvas:not([class])");
  const gl = canvas?.getContext("webgl2") ?? null;
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
}

/** Does this WebView offer WebGL2? The WebGL addon is loaded before
 * `term.open()` and activates only inside it. If it fails there ("WebGL2 not
 * supported"), no `try` around the loading catches it: xterm throws the
 * error again from a `setTimeout`, and it would show as an unexpected error
 * in the banner, although the terminal runs with the DOM renderer. So this
 * is asked first.
 *
 * Asked anew for each terminal, not remembered: Chromium turns WebGL off at
 * runtime after crashes of the GPU process. The probe context is released at
 * once; it would otherwise count towards the 16 (see above). */
export function webgl2Available(): boolean {
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    if (!gl) return false;
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return true;
  } catch {
    return false;
  }
}

/**
 * Mounts an xterm.js terminal in `el` and wires it to the session `session`
 * on the host `hostId`.
 *
 * The order of setup is a matter of correctness: `open_terminal` goes out
 * only after both event listeners are registered (the promises that
 * `listen()` returns have resolved). Output sent before a listener exists is
 * lost and never acknowledged, so it stays counted in the backend's ack
 * window (`ACK_WINDOW_BYTES`, 1 MiB; spec 2026-07-25 §9.1) for the life of
 * the channel. The first output of an opening is the history, which may be
 * up to 2 MiB alone (UX spec §5.6), and the attach repaint. Once the window
 * is full, output stops, and after `STALL_TIMEOUT` without an ack the backend
 * gives the channel up (`commands.rs`). The tile would show a dead terminal,
 * not a missing screen.
 *
 * `dispose()` closes the channel with `close_terminal`, unlike spec
 * 2026-07-25 §4.2 and §6.8, where channels stay open after a switch so that
 * switching back is instant and resizes nothing. An open channel would not
 * give that here: reopening mounts anew, `open_terminal` replaces the old
 * entry and closes it (`TerminalAttempt::reserve` in `commands.rs`), and a
 * fresh `tmux attach` with a full repaint happens anyway. Keeping it open
 * would gain nothing and cost a freeze: with its listener gone, nobody
 * acknowledges the output, the ack window fills, and as russh has one
 * dispatch loop per connection, the whole host connection stalls until the
 * backend gives the channel up (measured, see the test
 * `a_stalled_session_does_not_take_the_whole_connection_down` in
 * `src-tauri/tests/integration_commands.rs`). The history on reattaching
 * comes from the `capture-pane` restore that `open_terminal` delivers (UX
 * spec §5.6), not from an open channel.
 *
 * `onError`, if given, gets the kind and the raw text of an error
 * (`TerminalError`, UX spec §6.9) when a fire-and-forget `invoke()` fails:
 * `open_terminal` (a channel limit, a session that has ended meanwhile),
 * `send_input` or `resize_terminal`; also a failed copy and a failed
 * clipboard read for a paste. Without it such a failure would stay invisible
 * to the caller, worst for `resize_terminal`: the remote PTY would silently
 * keep the wrong size. A failed `ack_output` goes only to the console: the
 * user could do nothing about it.
 */
export function mountTerminal(
  el: HTMLElement,
  hostId: string,
  session: string,
  onError?: (error: TerminalError) => void,
  options?: MountOptions,
): TerminalHandle {
  const socketArg = options?.socket === "default" ? { socket: "default" } : {};
  const term = new Terminal({
    allowProposedApi: true,
    scrollback: 5000,
    // Selecting while a program uses the mouse (tmux `mouse on`): outside
    // macOS with Shift+drag; on macOS with Option+drag, and only with this
    // option. Outside macOS it has no effect.
    macOptionClickForcesSelection: true,
    // An attacker can shape terminal output (repository contents, tool
    // output; spec 2026-07-25 §8.3). Without a `linkHandler`, xterm activates
    // an OSC 8 link with its own `defaultActivate`: a `confirm()` and
    // `window.open()` on any click. A `linkHandler` replaces that completely
    // (`OscLinkProvider.provideLinks` in `@xterm/xterm`), so `activate` has to
    // open the link itself, not only filter it. `allowNonHttpProtocols` stays
    // off on purpose (default `false`): then xterm's OSC 8 link provider does
    // not even create a link for a URL that is not http(s), and the check in
    // `activate` is a second, independent filter. The same rule holds for the
    // links the WebLinks addon finds (`openLink` below). OSC 8 links also
    // check whether their text shows the target (`activateOscLink`).
    linkHandler: { activate: activateOscLink, hover: showOscLinkHint, leave: hideLinkHint },
    theme: terminalTheme(currentTheme()),
    fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, ui-monospace, monospace',
    // UX spec §6.7: one font size for all terminals, also for a tile that
    // opens after the change (default 13).
    fontSize: terminalPrefs().fontSize,
    // "Screen reader support" (terminal settings): the terminal's text for
    // screen readers. Off until the user turns it on.
    screenReaderMode: terminalPrefs().screenReaderMode,
    lineHeight: 1.15,
    letterSpacing: 0,
    fontWeight: 400,
    fontWeightBold: 600,
    cursorBlink: true,
    cursorStyle: "block",
  });

  // UX spec §6.5: a link opens only on Ctrl+click; a click without Ctrl does
  // nothing. That holds for both ways here: links the WebLinks addon finds in
  // the text (loaded below), and OSC 8 links (`linkHandler` above, with the
  // confirmation from `activateOscLink`).
  function openLink(event: MouseEvent, text: string): void {
    if (isHttpLinkClick(event, text)) sendOpenLink(text);
  }

  /** Is this a Ctrl+click of the primary button on an http(s) address? */
  function isHttpLinkClick(event: MouseEvent, text: string): boolean {
    // The primary button only: xterm calls `activate` for any button released
    // on the link, the middle one too.
    if (disposed || !event.ctrlKey || event.button > 0) return false;
    return isHttpTarget(text);
  }

  function isHttpTarget(text: string): boolean {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      // Not a valid URL: terminal content an attacker can shape must not make
      // the click throw.
      return false;
    }
    return url.protocol === "http:" || url.protocol === "https:";
  }

  function sendOpenLink(text: string): void {
    // The text goes out unchanged (`url.href` would add a slash). Rust checks
    // scheme, characters and length again and opens the default browser;
    // WebView2 would swallow a window that the page opens itself.
    void invoke("open_link", { url: text }).catch((error: unknown) => {
      // A refused URL is not the user's mistake and has no effect: console
      // only, no banner.
      console.warn(`[link] open_link rejected: ${String(error)}`);
    });
  }

  // With OSC 8 the visible text is free: if it does not show its target
  // (`linkShowsTarget`, also over several rows), Ctrl+click does not open the
  // link yet; it opens the confirmation with the full target (`confirmLink`).
  function activateOscLink(event: MouseEvent, text: string, range: IBufferRange): void {
    if (!isHttpLinkClick(event, text)) return;
    if (linkShowsTarget(term.buffer.active, text, range)) sendOpenLink(text);
    else confirmLink(event.clientX, event.clientY, text);
  }

  // The tooltip over a link: a `title` on xterm's root element. The browser
  // shows it by itself once the pointer rests a moment, with no element of
  // ours in the terminal. It is there only while the pointer is on the link.
  function showLinkHint(): void {
    if (options?.linkHint) (term.element ?? el).title = options.linkHint;
  }

  // If the hovered range alone does not show the target, the tooltip names it
  // before the hint: already on hover, not only on the click. That includes a
  // link over several rows that opens at once, since xterm underlines only
  // the hovered row. Like `activate`, it checks the scheme a second time:
  // xterm makes no link of a target that is not http(s) in the first place.
  function showOscLinkHint(_event: MouseEvent, text: string, range: IBufferRange): void {
    const hint = options?.linkHint;
    if (!hint || !isHttpTarget(text)) return;
    (term.element ?? el).title = rangeShowsTarget(term.buffer.active, text, range) ? hint : `${text}\n${hint}`;
  }

  function hideLinkHint(): void {
    (term.element ?? el).removeAttribute("title");
  }

  // No scrollbar: the full width goes to columns (`terminal-fit.ts`).
  const fit = new FitWithoutScrollbar();
  term.loadAddon(fit);

  // Unicode 11 for the right widths of wide characters and emoji. Terminal
  // fidelity (requirement A1 of spec 2026-07-25) is not only colour and
  // mouse, but also whether box drawing and status characters sit in the
  // right column.
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";

  // The addon's link provider finds http(s) addresses in the text (xterm
  // itself knows only OSC 8). Its click callback is the same `openLink`.
  term.loadAddon(new WebLinksAddon(openLink, { hover: showLinkHint, leave: hideLinkHint }));

  // The search addon for the search bar (Ctrl+Shift+F, below).
  const search = new SearchAddon({ highlightLimit: SEARCH_HIGHLIGHT_LIMIT });
  term.loadAddon(search);

  // Without WebGL2 the addon is not loaded at all (`webgl2Available`): it
  // would fail only inside `term.open()`, past every `try` here.
  if (webgl2Available()) {
    try {
      const webgl = new WebglAddon();
      // A WebGL context lost later (GPU reset, driver change) must not leave
      // a dead canvas. xterm 6 has no canvas renderer, and nothing disposes
      // the addon on a context loss, so this callback does; disposing it
      // puts the DOM renderer in its place.
      //
      // The `disposed` check is only a safeguard: the loss that
      // `releaseWebglContext` causes on dispose reaches no listener, because
      // `term.dispose()` right after it disposes the addon with its renderer,
      // and the renderer reports a loss only after waiting 3 s for a
      // restoration.
      webgl.onContextLoss(() => {
        if (!disposed) webgl.dispose();
      });
      term.loadAddon(webgl);
    } catch {
      // The addon could not be created or loaded: the DOM renderer draws
      // instead. That must not break the app.
    }
  }

  term.open(el);
  fit.fit();
  options?.onSize?.(term.cols, term.rows);

  // Ctrl+Shift+F opens the search bar at the top right of the tile (spec
  // 2026-07-25 §7.4, UX spec §6.6, `views/terminal-search.ts`). It is built
  // anew on each opening and sits next to xterm's element in the container,
  // not as static markup in `index.html`, because it is bound to `search` and
  // `term`. Its input field is not xterm's own element: the key handler below
  // never sees its keys, and the bar has a key path of its own.
  const searchUi = createTerminalSearch({
    host: el,
    search,
    texts: options?.searchTexts ?? EMPTY_SEARCH_TEXTS,
    // Read anew for each search: `setTheme` replaces `term.options.theme` at
    // runtime, and the next search already colours in the new theme.
    decorations: () => searchDecorations(term.options.theme ?? terminalTheme(currentTheme())),
    onClose: () => {
      // Closing the bar gives the focus back to the terminal; as with the
      // terminal menu, a disposed one gets none. (The bar never calls this
      // after its `dispose()`; the check is only a safeguard.)
      if (!disposed) term.focus();
    },
  });

  /** Whether the selection holds text, not just whether there is one: xterm
   * trims the spaces at the end of each line, so a selection of blanks on one
   * line is a selection for `hasSelection()` and still gives "". Ctrl+C would
   * then swallow the ^C and copy nothing. `hasSelection()` comes first
   * because it is cheap: `getSelection()` builds the text of the whole
   * selection, and this question is asked for every key event. */
  function hasSelectedText(): boolean {
    return term.hasSelection() && term.getSelection() !== "";
  }

  /** The ONE way into the clipboard for every copy (keys, menu, right click,
   * copy on select, OSC 52): the check for a terminal disposed meanwhile and
   * the "Copied" chip are only here. A failure goes to `onError` as the kind
   * `copy`, unless the caller drops it silently (`reportFailure` off, as for
   * OSC 52). */
  function writeToClipboard(text: string, reportFailure: boolean): void {
    void navigator.clipboard.writeText(text).then(
      () => {
        // The write can finish after `dispose()`; the chip would then belong
        // to a tile this view no longer shows.
        if (!disposed) options?.onCopied?.();
      },
      (error: unknown) => {
        // For the same reason, no error notice for a tile that is gone.
        if (reportFailure && !disposed) onError?.({ kind: "copy", detail: String(error) });
      },
    );
  }

  // UX spec §6.1: copies the selection and clears it. Without a selection
  // nothing is written: an empty string would overwrite the user's clipboard,
  // although "nothing selected" is no copy.
  function copySelection(): void {
    const selection = term.getSelection();
    term.clearSelection();
    if (selection.length === 0) return;
    writeToClipboard(selection, true);
  }

  /** Every paste from the clipboard goes out here: from the menu, the keys
   * and the system menu's Paste alike. Not through here: text that an input
   * method inserts itself (such as the clipboard suggestion of an Android
   * keyboard); it comes as typed input through `term.onData`. Here the text
   * loses its control characters (`sanitizePaste`) and goes through
   * `term.paste`, which brackets it when bracketed paste is on. Nothing goes
   * out when the text is empty: with bracketed paste, `term.paste("")` would
   * still send the brackets to the program. Nor while input is still buffered,
   * for the reason given at the `paste` listener below `term.onData`. */
  function pasteText(text: string): void {
    if (disposed || !attached || pendingInput !== null) return;
    const clean = sanitizePaste(text);
    if (clean === "") return;
    // `term.paste` reports the paste synchronously through `term.onData`.
    // There a pending Ctrl or Alt of the touch bar must not apply to it, or it
    // would turn the first character of the cleaned text into a control
    // character ("m" into Enter). The latch stays for the next key.
    pasting = true;
    try {
      term.paste(clean);
    } finally {
      pasting = false;
    }
  }

  // UX spec §6.3: a paste from the menu or the right click reads the
  // clipboard itself (`readText`; the window setup grants the read
  // permission, UX spec §8.5). The keys never read: for them Chromium puts
  // the text into the `paste` event (see the listener below `term.onData`).
  function pasteFromClipboard(): void {
    void navigator.clipboard.readText().then(
      (text) => {
        pasteText(text);
      },
      (error: unknown) => {
        // As for copying: no notice for a disposed tile.
        if (!disposed) onError?.({ kind: "paste", detail: String(error) });
      },
    );
  }

  // UX spec §6.2: tmux with `mouse on` sends the copy of a drag as OSC 52
  // (`ESC]52;;<base64>BEL`, measured on tmux 3.6, UX spec §2.2), and xterm 6
  // drops OSC 52 without a handler of its own. This one only writes, never
  // reads. Which OSC 52 sequences arrive is up to tmux's `set-clipboard`. The
  // app does not set the option, and tmux reads `~/.tmux.conf` on the app's
  // own socket as well. With the default `external`, tmux passes on only its
  // own copies and drops OSC 52 from program output; with `on`, that output
  // arrives too. With `allow-passthrough` at `on` or `all` (an option since
  // tmux 3.3, default `off`, `all` since 3.4) it arrives with `external` as
  // well: a program wraps OSC 52 in `ESC Ptmux; ... ESC \`, and tmux passes
  // the inner sequence on to us. tmux before 3.3 always passes it on,
  // whatever `set-clipboard` says (SECURITY.md, "Known limitations and
  // accepted risks"). Without window focus the browser refuses the write,
  // and the app reports nothing. `true` also for what is dropped: there is
  // no other handler, and no answer ever goes out.
  term.parser.registerOscHandler(52, (data) => {
    const text = decodeOsc52(data);
    if (text !== null) writeToClipboard(text, false);
    return true;
  });

  // The border between app and terminal (spec 2026-07-25 §7.4, UX spec
  // §6.1). Returning `false` is what keeps xterm from handling a key;
  // `preventDefault()` only blocks the browser's default. The clipboard
  // first: copy gets `preventDefault` and `false`; paste only `false`,
  // WITHOUT `preventDefault`, so that Chromium itself raises a `paste` event
  // with the text, and the listener below `term.onData` inserts it cleaned
  // (`pasteText`). That needs no read permission, unlike
  // `navigator.clipboard.readText()`.
  //
  // Then the app's keys: xterm gets `false` for every Ctrl+Shift chord, and
  // for Ctrl+, and the font size keys (UX spec §8.3). Shift+Enter sends its
  // own sequence (below). Every other combination, Ctrl+C without a
  // selection, Ctrl+A, Alt+B and every AltGr character included, gets `true`
  // and goes to the terminal unchanged.
  // `isAppChord` checks ONLY the modifiers, not whether the chord is bound:
  // the whole Ctrl+Shift space belongs to the app, an unbound chord too (see
  // `keymap.ts`). Without this rule, either the app would swallow a key of
  // the terminal, or an app chord would reach the agent as raw input.
  term.attachCustomKeyEventHandler((event) => {
    switch (clipboardKeyAction(event, hasSelectedText(), terminalPrefs())) {
      case "copy":
        event.preventDefault();
        copySelection();
        return false;
      case "paste-native":
        return false;
      case "terminal":
        break;
    }
    // UX spec §8.3: Ctrl+, and the font size keys belong to the app, also
    // with the focus here. xterm gets `false`, and the event goes on to the
    // document without `preventDefault` or `stopPropagation`; `keyboard.ts`
    // acts there. xterm 6 produces no input for these keys anyway. Ctrl+Alt
    // and AltGr drop out of both checks, so `}` on AltGr+0 still goes to the
    // terminal.
    if (isPlainCtrlAppKey(event) || fontSizeKeyChange(event) !== null) return false;
    // Shift+Enter starts a new line in an agent (UX spec §6.1, addendum of
    // 2026-12-19). The sequence goes the way of typed input. xterm gets `false`
    // for keydown, keypress and keyup alike, or its keypress path would still
    // send CR; `preventDefault` keeps the browser from raising that keypress.
    if (isShiftEnter(event)) {
      if (event.type === "keydown") {
        event.preventDefault();
        term.input(SHIFT_ENTER_SEQUENCE, true);
      }
      return false;
    }
    if (!isAppChord(event)) return true;
    if (event.type === "keydown") {
      event.preventDefault();
      switch (matchAction(event)) {
        case "search.local":
          searchUi.toggle();
          break;
        case "session.close":
          options?.onCloseTerminal?.();
          break;
        default:
          // Ctrl+Shift+C and V never get here: `clipboardKeyAction` takes
          // them above.
          //
          // Every other action, and every unbound Ctrl+Shift chord, has no
          // target HERE: the actions need `AppState` or the sidebar and the
          // grid, which this module has no access to on purpose. The `false`
          // below keeps xterm from taking the key as input and
          // `preventDefault()` blocks the browser's default, but nothing stops
          // the propagation, so the `keydown` reaches `document`. There the
          // chord handler of `keyboard.ts` looks the key up with
          // `matchAction` a second time and runs the action. The `false`
          // holds for an unbound chord too: the whole Ctrl+Shift space
          // belongs to the app, never to the terminal.
          //
          // `session.new` has no branch here on purpose, and `MountOptions`
          // has no `onNewSession`. The chord creates a session on the target
          // host of UX spec §7.9 (first the host of the focused tile, then
          // that of the occupied tile focused last, the sidebar's active host
          // if connected, the only connected host, else Quick open). That
          // needs `AppState` and the sidebar, and it also works WITHOUT a
          // focused terminal, so it is wired only in the document-wide chord
          // handler of `keyboard.ts` (`newSessionOnTargetHost` in `main.ts`).
          // Wiring it here as well would be a bug, not a safety net: the
          // `keydown` reaches `document` anyway, so one press would create
          // two sessions.
          break;
      }
    }
    return false;
  });

  // --- Right button, terminal menu and copy on select (UX spec §6.3, §6.4)
  //
  // The listeners on the container `el` sit in the CAPTURE phase, not on
  // xterm's element: a stop there cuts off xterm's own listeners before they
  // see the event. The ones on the document and the window (dragging over
  // the edge, below) are the exception. `dispose()` removes them all through
  // `listeners`: `views/grid.ts` later mounts the same tile into the same
  // element again, and a listener on the document would otherwise stay for
  // good, with the old terminal.
  const listeners = new AbortController();
  const { signal } = listeners;
  let menu: { close(): void } | null = null;

  /** The search bar and its field belong to the browser: there the right
   * button keeps the native edit menu (UX spec §8.1), and a press there is no
   * gesture in the terminal. The selector matches every input field in the
   * container and the whole bar, so that its buttons open no terminal menu
   * either. `views/terminal-search.ts` sets the class
   * `terminal-search-overlay`. */
  function inSearchOverlay(event: Event): boolean {
    return event.target instanceof Element && event.target.closest("input, .terminal-search-overlay") !== null;
  }

  function runMenuAction(id: TerminalMenuItem["id"]): void {
    if (disposed) return;
    switch (id) {
      case "copy":
        copySelection();
        break;
      case "paste":
        pasteFromClipboard();
        break;
      case "selectAll":
        term.selectAll();
        break;
      case "find":
        // Opens the bar, or moves the focus into it if it is open already;
        // the key's toggle would close it.
        searchUi.openOrFocus();
        break;
      case "moveEarlier":
        options?.onMoveTile?.(-1);
        break;
      case "moveLater":
        options?.onMoveTile?.(1);
        break;
    }
  }

  function openMenu(x: number, y: number): void {
    const texts = options?.menuTexts;
    if (!texts) return;
    menu?.close();
    // Read when the menu opens: the setting can change at runtime.
    const ctrlCv = terminalPrefs().ctrlCvClipboard;
    const { items } = texts;
    menu = openTerminalMenu({
      x,
      y,
      items: [
        {
          id: "copy",
          label: items.copy.label,
          // Ctrl+C and Ctrl+V work only with the setting on; otherwise the
          // menu shows the fixed keys (the caller passes both versions).
          shortcut: ctrlCv ? items.copy.shortcut : texts.fixedShortcuts.copy,
          disabled: !hasSelectedText(),
        },
        {
          id: "paste",
          label: items.paste.label,
          shortcut: ctrlCv ? items.paste.shortcut : texts.fixedShortcuts.paste,
        },
        { id: "selectAll", label: items.selectAll.label, shortcut: items.selectAll.shortcut },
        { id: "find", label: items.find.label, shortcut: items.find.shortcut },
        ...(options?.onMoveTile
          ? [
              {
                id: "moveEarlier" as const,
                label: items.moveEarlier.label,
                shortcut: items.moveEarlier.shortcut,
                disabled: !(options.canMoveTile?.(-1) ?? true),
              },
              {
                id: "moveLater" as const,
                label: items.moveLater.label,
                shortcut: items.moveLater.shortcut,
                disabled: !(options.canMoveTile?.(1) ?? true),
              },
            ]
          : []),
      ],
      // Only while a program uses the mouse: then only Shift+drag (Option+drag
      // on macOS) selects locally.
      hint: term.modes.mouseTrackingMode !== "none" ? texts.mouseHint : undefined,
      onSelect: runMenuAction,
      onClose: () => {
        menu = null;
        if (!disposed) term.focus();
      },
    });
  }

  /** The confirmation before an OSC 8 link whose text does not show its
   * target. Box and closing as for the terminal menu (at the pointer; Esc,
   * Tab, a click outside, the mouse wheel, a resize); at the top the full
   * target, below it "Open link" and the reason. A long target makes the
   * confirmation tall; `placeTerminalMenu` then keeps it at the top of the
   * window, and "Open link" can lie under the pointer. So click, Enter and
   * Space choose only after 500 ms (`armDelayMs`): the second click of a
   * Ctrl+double-click and a quick Enter open nothing. Without texts nothing
   * opens. */
  function confirmLink(x: number, y: number, text: string): void {
    const texts = options?.linkConfirmTexts;
    if (!texts) return;
    menu?.close();
    menu = openTerminalMenu({
      x,
      y,
      heading: text,
      items: [{ id: "openLink", label: texts.open }],
      hint: texts.note,
      armDelayMs: 500,
      onSelect: () => {
        if (!disposed) sendOpenLink(text);
      },
      onClose: () => {
        menu = null;
        if (!disposed) term.focus();
      },
    });
  }

  // Neither xterm nor tmux sees the right button: on hosts with `mouse on`,
  // tmux would otherwise open its own menu under ours (UX spec §6.3).
  function swallowRightButton(event: MouseEvent): void {
    if (event.button === 2 && !inSearchOverlay(event)) event.stopPropagation();
  }
  for (const type of ["mousedown", "mouseup", "auxclick"] as const) {
    el.addEventListener(type, swallowRightButton, { capture: true, signal });
  }

  // `contextmenu` gets `preventDefault` (no WebView2 menu) AND ends here:
  // xterm's own handler would otherwise move its hidden textarea under the
  // pointer and fill it with the selection, for a browser menu that never
  // comes.
  el.addEventListener(
    "contextmenu",
    (event) => {
      if (inSearchOverlay(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (disposed) return;
      // The right button does not reach xterm, so neither does the focus()
      // of its mousedown: without this call the tile under the menu would
      // stay unfocused.
      term.focus();
      // Read on every right click, not when mounting.
      if (terminalPrefs().rightClick === "paste") {
        if (hasSelectedText()) copySelection();
        else pasteFromClipboard();
        return;
      }
      openMenu(event.clientX, event.clientY);
    },
    { capture: true, signal },
  );

  // Ctrl+wheel: the font size of all terminals (UX spec §6.7). In the capture
  // phase on the container like the right button, and stopped for the same
  // reason: with `mouse on`, xterm would pass the wheel on to tmux as wheel
  // events, and without scrollback it would send arrow keys; neither of
  // those listeners checks `defaultPrevented`. `passive: false`, or
  // `preventDefault` would have no effect. Only `terminal-prefs` is written;
  // every tile, this one too, gets the new size through `main.ts` and the
  // grid (`setFontSize`). The menu has closed on the wheel already: its
  // listener sits in the capture phase on the document.
  let wheelRest = 0;
  el.addEventListener(
    "wheel",
    (event) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.deltaY === 0) return;
      // A change of direction drops the rest of the other direction; otherwise
      // the first notch back could do nothing.
      if (Math.sign(event.deltaY) !== Math.sign(wheelRest)) wheelRest = 0;
      wheelRest += event.deltaY;
      const steps = Math.trunc(wheelRest / WHEEL_UNITS_PER_STEP);
      if (steps === 0) return;
      wheelRest -= steps * WHEEL_UNITS_PER_STEP;
      // Upwards (a negative delta) makes it larger.
      setTerminalPrefs({ fontSize: terminalPrefs().fontSize - steps });
    },
    { capture: true, passive: false, signal },
  );

  // Swiping scrolls the terminal, on Android only (Android spec 2026-10-27
  // §5.5): xterm.js 6 itself does not scroll with a finger.
  if (isAndroid()) {
    attachTouchScroll(el, { rowHeight: touchRowHeight, scroll: scrollByTouch }, signal);
  }

  /** The height of one row in CSS pixels. xterm makes `.xterm-screen` exactly
   * rows times row height high; before the first frame that is 0, and the
   * font size times the line height applies. */
  function touchRowHeight(): number {
    const screen = term.element?.querySelector(".xterm-screen");
    const height = screen ? screen.getBoundingClientRect().height : 0;
    if (height > 0 && term.rows > 0) return height / term.rows;
    return (term.options.fontSize ?? 13) * (term.options.lineHeight ?? 1);
  }

  /** Rows swiped by a finger. In the terminal's own scrollback each row
   * scrolls exactly one row. If a program uses the mouse (tmux with
   * `mouse on`) or the alternate screen, there is no scrollback here: then
   * each row sends one wheel event to xterm, which passes it on as on the
   * desktop, as a mouse wheel to tmux (which scrolls its own history) or as
   * an arrow key. The event goes to the point where the finger touched down,
   * because tmux picks the pane to scroll by it. */
  function scrollByTouch(rows: number, origin: TouchOrigin): void {
    if (disposed) return;
    if (term.modes.mouseTrackingMode === "none" && term.buffer.active.type === "normal") {
      term.scrollLines(rows);
      return;
    }
    const xtermEl = term.element;
    if (!xtermEl) return;
    const target = origin.target instanceof Node && xtermEl.contains(origin.target) ? origin.target : xtermEl;
    for (let i = 0; i < Math.abs(rows); i++) {
      target.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          deltaMode: WheelEvent.DOM_DELTA_LINE,
          deltaY: Math.sign(rows),
          clientX: origin.clientX,
          clientY: origin.clientY,
        }),
      );
    }
  }

  // Copy on select (UX spec §6.4): copies when the left button is released,
  // NEVER on `onSelectionChange`: the search sets a selection too and would
  // otherwise overwrite the user's clipboard. The selection stays visible
  // (unlike with Ctrl+C).
  function copyOnSelect(): void {
    if (disposed || !terminalPrefs().copyOnSelect) return;
    const selection = term.getSelection();
    if (selection === "") return;
    writeToClipboard(selection, true);
  }

  // What counts is where the press was, not where the button is released:
  // when the user drags the selection over the edge, xterm follows the mouse
  // on the document, and the mouseup hits an element outside the container
  // or the neighbouring tile. So only the tile where the press was may copy
  // (`pressedInside`), and it does so in ONE place: the mouseup on the
  // document (capture phase, so that no ancestor stops it). A second listener
  // on the container would copy on every release over the tile, and so
  // overwrite the other tile's copy with this tile's old, still visible
  // selection.
  //
  // Every left press decides anew whether this tile is armed, so a mouseup
  // that never arrived cannot leave it armed for good. Losing the window
  // focus (Alt+Tab in the middle of a drag) disarms it too.
  let pressedInside = false;
  document.addEventListener(
    "mousedown",
    (event) => {
      if (event.button !== 0) return;
      pressedInside = event.target instanceof Node && el.contains(event.target) && !inSearchOverlay(event);
    },
    { capture: true, signal },
  );
  document.addEventListener(
    "mouseup",
    (event) => {
      if (event.button !== 0) return;
      const armed = pressedInside;
      pressedInside = false;
      if (armed) copyOnSelect();
    },
    { capture: true, signal },
  );
  window.addEventListener(
    "blur",
    () => {
      pressedInside = false;
    },
    { signal },
  );

  // The size the backend got last: the guard against a resize to the same
  // size (see `sendSizeIfChanged` below). `startOpen` sets it to exactly the
  // size that `open_terminal` sends, because a refit between mounting and
  // sending may have changed `term.cols`/`term.rows`. Until then it holds the
  // size fitted at mount; it is read only once the channel is attached
  // (`attached`). So even the FIRST `resize` event after attaching is
  // guarded, such as DevTools opened and closed right after connecting, on a
  // freshly attached session with a full scrollback.
  const openId = randomId();
  let lastSentCols = term.cols;
  let lastSentRows = term.rows;
  let attached = false;
  /** While `pasteText` hands its text to `term.paste` (see there). */
  let pasting = false;

  // One `send_input` for a large paste would carry its bytes as a JSON array
  // of numbers, several times their size (8 MB of input became about 33 MB
  // of JSON). Converting it and the IPC call held the page for seconds
  // (measured: about 0.8 s per MB), and with it the input, resizing and
  // closing of every other terminal, although the backend keeps serving the
  // other channels. So input larger than `INPUT_CHUNK_BYTES` goes out in parts,
  // one after the other per terminal: the next part only once the previous
  // one has arrived, and the page gets its turn in between. If a part fails,
  // for example at the backend's deadline because the program does not read
  // its input, the rest of that input is dropped, with one message instead of
  // one per part.
  //
  // Every small input waits for the previous one to arrive, too: Tauri runs
  // each `send_input` as a task of its own, and two in flight at once could
  // overtake each other before they reach the PTY. An Enter before the last
  // characters would run a different command. With nothing in flight, a key
  // goes out at once. What is typed meanwhile is collected by the last
  // waiting job and sent as one call, up to `INPUT_CHUNK_BYTES`.
  const inputQueue: InputJob[] = [];
  let inputRunning = false;

  /** Input that arrives before attaching: keys, and the answers xterm itself
   * gives (to the DA or OSC 10/11 queries that tmux sends when it attaches;
   * xterm 6 does not answer XTVERSION). Pastes never come here (see the
   * `paste` listener below `term.onData`). The backend knows this channel
   * only after its answer to `open_terminal`; a `send_input` before that
   * would fail, and the input would be lost silently. After attaching, the
   * buffer goes out once, in typing order and before anything later
   * (`flushPendingInput`).
   *
   * On a Windows host the keys wait a little longer. psmux's client asks the
   * terminal for its colours when it starts and throws away everything else
   * that arrives until it has the answers; then it turns bracketed paste on.
   * That is the sign (`awaitInputSign`). xterm's answers must not wait for
   * it: psmux waits for them.
   *
   * The buffer has no limit on purpose, since a limit would only add a way to
   * lose part of it. It is dropped, unsent and without a message, when
   * opening fails, on `dispose()`, when the caller locks the input while it
   * is buffered (xterm's answers included) and when the channel is lost.
   * `null` once nothing is buffered any more: input then goes out directly;
   * after a failed opening, nowhere. */
  let pendingInput: EarlyInput[] | null = [];
  let outputSeen = false;
  let inputSignTimer: number | undefined;

  /** Runs only after attaching (`term.onData` buffers before): the backend
   * knows the channel then, so every failure is a real one. */
  function sendInput(bytes: Uint8Array, burst: { failed: boolean }): Promise<void> {
    if (burst.failed || disposed || channelClosed) return Promise.resolve();
    return invoke("send_input", { hostId, session, openId, bytes: Array.from(bytes), ...socketArg }).then(
      () => {},
      (error: unknown) => {
        burst.failed = true;
        // Without this, a failed key would be dropped unseen: no error, but
        // no effect either.
        onError?.({ kind: "input", detail: String(error) });
      },
    );
  }

  /** Queues input for an attached channel. A small input joins the last
   * waiting job as long as both may be merged and fit together. Input larger
   * than `INPUT_CHUNK_BYTES` and input marked `whole` never join an earlier
   * job or absorb later input. The buffer from before attaching is `whole`,
   * so that its failure does not also drop what is typed after it; so is ESC
   * CR (see `term.onData`). */
  function enqueueInput(encoded: Uint8Array, whole: boolean): void {
    if (encoded.length === 0) return;
    const mergeable = !whole && encoded.length <= INPUT_CHUNK_BYTES;
    const last = inputQueue[inputQueue.length - 1];
    if (mergeable && last?.mergeable && last.size + encoded.length <= INPUT_CHUNK_BYTES) {
      last.parts.push(encoded);
      last.size += encoded.length;
    } else {
      const burst = { failed: false };
      for (let offset = 0; offset < encoded.length; offset += INPUT_CHUNK_BYTES) {
        const part = encoded.subarray(offset, offset + INPUT_CHUNK_BYTES);
        inputQueue.push({ parts: [part], size: part.length, burst, mergeable });
      }
    }
    if (!inputRunning) void drainInput();
  }

  /** Sends the jobs in order, each only after the answer to the previous one.
   * The first goes out still within the call of `enqueueInput`. */
  async function drainInput(): Promise<void> {
    inputRunning = true;
    try {
      for (let job = inputQueue.shift(); job !== undefined; job = inputQueue.shift()) {
        await sendInput(joinBytes(job.parts, job.size), job.burst);
      }
    } finally {
      inputRunning = false;
    }
  }

  /** Buffered input goes out joined, except what has to be a send of its own. */
  function sendEarlyInput(inputs: readonly EarlyInput[]): void {
    let joined: Uint8Array[] = [];
    const send = (): void => {
      enqueueInput(joinBytes(joined, joined.reduce((sum, part) => sum + part.length, 0)), true);
      joined = [];
    };
    for (const { bytes, alone } of inputs) {
      if (alone) send();
      joined.push(bytes);
      if (alone) send();
    }
    send();
  }

  /** The buffer goes out through the queue, so that later keys line up behind
   * it. Nothing is buffered after that. If the input is locked or the channel
   * already closed, the buffer is dropped. */
  function flushPendingInput(): void {
    window.clearTimeout(inputSignTimer);
    const inputs = pendingInput ?? [];
    pendingInput = null;
    if (inputLockedByCaller || channelClosed) return;
    sendEarlyInput(inputs);
  }

  /** Sends the buffer once the program on the attached channel reads input
   * (see `pendingInput`). Runs after attaching and after each output, and
   * does nothing once the buffer is gone. */
  function awaitInputSign(): void {
    if (!attached || pendingInput === null) return;
    if (term.modes.bracketedPasteMode) flushPendingInput();
    else if (outputSeen) inputSignTimer ??= window.setTimeout(flushPendingInput, INPUT_SIGN_TIMEOUT_MS);
  }

  // All input arrives here, also `term.paste` and xterm's own answers to the
  // program's queries. A pending Ctrl or Alt of the touch bar (Android spec
  // 2026-10-27 §5.2) applies to the next typed input; without a latch, so
  // always on the desktop, input stays unchanged. A paste (`pasting`, see
  // `pasteText`) never takes the latch, and `consumeModifiers` leaves escape
  // sequences such as xterm's answers alone.
  //
  // ESC CR, from Shift+Enter, xterm's Alt+Enter or the touch bar's Alt
  // before Enter, goes out as a send of its own: psmux 3.4.0 drops the ESC of
  // an ESC CR that follows other bytes of the same write, and the program
  // then gets a plain Enter (`docs/messungen/messung-2026-12-19-shift-enter.md`).
  term.onData((data) => {
    if (disposed || channelClosed) return;
    const text = pasting ? data : consumeModifiers(data);
    const encoded = new TextEncoder().encode(text);
    const alone = text === SHIFT_ENTER_SEQUENCE;
    // Reads `data`: with the touch bar's Alt, typed text can begin the same.
    const reply = TERMINAL_REPLY.test(data);
    if (!attached || (pendingInput !== null && !reply)) {
      pendingInput?.push({ bytes: encoded, reply, alone });
      return;
    }
    enqueueInput(encoded, alone);
  });

  // The native paste of the keys: this listener catches it in the capture
  // phase, before xterm's own `paste` listener would insert it uncleaned,
  // and inserts it cleaned (`pasteText`). The search bar keeps its own paste.
  //
  // While input is still buffered, the tile drops every paste instead.
  // xterm brackets a paste only once the program has turned bracketed paste
  // on, and a new tile learns that only from tmux's first output. Buffered,
  // a multi-line text would go out unbracketed, and the shell would run each
  // line on its own. The paste from the menu checks the same in `pasteText`.
  el.addEventListener(
    "paste",
    (event) => {
      if (inSearchOverlay(event)) return;
      event.preventDefault();
      event.stopPropagation();
      pasteText((event as ClipboardEvent).clipboardData?.getData("text/plain") ?? "");
    },
    { capture: true, signal },
  );

  let disposed = false;
  // Once `terminal://connection-lost` arrives for THIS tile, the backend's
  // pump has already removed the terminal entry. An ack from a `write()`
  // callback still on its way, or a `resize_terminal` from a debounced refit
  // (the lock strip triggers one), would then find no entry. The ack is no
  // error there, just without effect (`ack_output_tagged_impl`); the
  // `resize_terminal` would fail and put a red error banner up for a quite
  // normal end of a channel. This flag holds both calls back, and
  // `send_input` too.
  let channelClosed = false;
  /** The caller's lock (`setInputLocked`, UX spec §5.4, §5.5). */
  let inputLockedByCaller = false;

  /** The input is locked while the channel is lost OR the caller locks it:
   * two reasons that do not cancel each other. */
  function applyInputLock(): void {
    term.options.disableStdin = channelClosed || inputLockedByCaller;
  }

  // The bytes already passed to xterm.js with `term.write()` whose callback
  // has not fired yet (see the comment in `dispose()` below). Only the
  // `write()` callback lowers this counter; `dispose()` resets it once it
  // has acknowledged the rest in one call.
  let pendingAckBytes = 0;

  // Output: the bytes are NEVER decoded into a string before `term.write()`.
  // xterm.js has a stateful UTF-8 decoder, and a chunk that ends in the
  // middle of a multi-byte character would give replacement characters if
  // decoded on its own (spec 2026-07-25 §9.1).
  const unlistenPromise = listen<OutputEventPayload>(
    "terminal://output",
    (event) => {
      // `dispose()` unlistens only AFTER an `await` (on the promise that
      // `listen()` returned); an event that arrives in that window must not
      // reach the disposed `term`.
      if (disposed) return;
      // Host, session and open ID must all match: two hosts may have tmux
      // sessions of the same name (spec 2026-07-25 §4.3), and the open ID
      // tells this view's channel from an earlier one of the same session.
      if (event.payload.host_id !== hostId) return;
      if (event.payload.session !== session || event.payload.open_id !== openId) return;
      const chunk = new Uint8Array(event.payload.bytes);
      pendingAckBytes += chunk.length;
      term.write(chunk, () => {
        // `dispose()` may have run between this `write()` and its callback
        // and already acknowledged the outstanding bytes in one call (see the
        // comment there). If this callback fires after all, it must NOT
        // acknowledge the same bytes a second time.
        if (disposed) return;
        outputSeen = true;
        awaitInputSign();
        pendingAckBytes -= chunk.length;
        // After connection-lost the backend's pump has removed the terminal
        // entry (see `channelClosed`). An ack would be no error there but
        // have no effect, so it is not sent.
        if (channelClosed) return;
        // The ack goes out only in the write() callback, not before: that is
        // the brake that keeps xterm.js from silently dropping output above
        // 50 MB (spec 2026-07-25, V31). `byteCount` is the size of THIS
        // chunk, not a running total (see `ack_output_impl` in the backend).
        // Output can arrive before the answer to `open_terminal`; an ack for
        // a channel the backend does not know (any more) is no error there
        // (`ack_output_tagged_impl`).
        void invoke("ack_output", {
          hostId,
          session,
          openId,
          byteCount: chunk.length,
          ...socketArg,
        }).catch((error: unknown) => {
          // UX spec §6.9: console only. An ack is about flow control; the
          // user could do nothing with a notice about it.
          console.warn(`[terminal] ack_output failed: ${String(error)}`);
        });
      });
    },
  );

  // The second listener, registered BEFORE `open_terminal` for the same
  // reason as the output listener: otherwise a loss right after attaching
  // could arrive before this listener exists, and this view would never
  // learn of it (its input would stay open).
  const unlistenLostPromise = listen<ConnectionLostEventPayload>(
    "terminal://connection-lost",
    (event) => {
      if (disposed) return;
      // As for the output: host, session and open ID must all match.
      if (event.payload.host_id !== hostId) return;
      if (event.payload.session !== session || event.payload.open_id !== openId) return;
      channelClosed = true;
      // The buffer has no target any more.
      pendingInput = null;
      // Locking the input belongs HERE (not in `options.onConnectionLost`):
      // only `mountTerminal` holds `term`. The callback only gives the caller
      // the chance to change the visible state (the same delegation as
      // `onError`).
      applyInputLock();
      options?.onConnectionLost?.();
    },
  );

  // With a queue (`MountOptions.openQueue`, spec 2026-10-19 §8.1),
  // `open_terminal` goes out only when three things come together: a slot in
  // this host's queue, both listeners above, and a view not yet disposed. The
  // view joins here, synchronously while mounting, so the queue keeps the
  // caller's order. Without a queue there is no ticket, and `open_terminal`
  // goes out as soon as both listeners are registered.
  let listenersReady = false;
  let openSent = false;
  const ticket =
    options?.openQueue?.enter(hostId, () => {
      // Runs synchronously in the `release()` of another view of this host;
      // a disposed view has left the queue by then (`dispose()`). If the
      // caller throws in `onQueued`, the error stays here: it is logged, not
      // passed on. That `release()` is the first step of the other view's
      // answer to `open_terminal` and of its `dispose()`; an error from the
      // caller would skip the rest and leave that view unattached
      // (`attached`, the size catch-up, `onOpened`) or half disposed. This
      // view's `open_terminal` goes out all the same: its slot is already
      // counted, and only the answer frees it.
      try {
        options?.onQueued?.(false);
      } catch (error: unknown) {
        console.error("[terminal] onQueued(false) threw:", error);
      } finally {
        startOpen();
      }
    }) ?? null;
  if (ticket !== null && !ticket.granted) {
    // If the caller throws already here, the error stays here too: logged,
    // not passed on. Otherwise `mountTerminal` would stop halfway and return
    // no handle. The queued ticket would be orphaned (it would get a slot
    // later, never send and never give the slot back, so the host would lose
    // one), and everything below would be missing: waiting for the
    // listeners, the `resize` listener.
    try {
      options?.onQueued?.(true);
    } catch (error: unknown) {
      console.error("[terminal] onQueued(true) threw:", error);
    }
  }

  /** Sends `open_terminal` exactly once, as soon as slot, listeners and view
   * allow it. Called when the listeners are registered and when a slot is
   * granted. */
  function startOpen(): void {
    if (openSent || disposed || !listenersReady) return;
    if (ticket !== null && !ticket.granted) return;
    openSent = true;
    // The PTY starts with this size, and the catch-up after attaching
    // compares with it. Read when sending, not when mounting: a refit while
    // waiting has only fitted and reported.
    lastSentCols = term.cols;
    lastSentRows = term.rows;
    void invoke<{ input_waits_for_bracketed_paste: boolean } | undefined>("open_terminal", {
      hostId,
      session,
      openId,
      ...socketArg,
      cols: lastSentCols,
      rows: lastSentRows,
      sessionId: options?.sessionId ?? null,
      serverPid: options?.serverPid ?? null,
      serverStartTime: options?.serverStartTime ?? null,
      windowId: options?.windowId ?? null,
      paneId: options?.paneId ?? null,
      panePid: options?.panePid ?? null,
    }).then(
      (opened) => {
        // The answer frees the slot (spec 2026-10-19 §8.1), also for a view
        // disposed meanwhile. The backend drops its pending setup before it
        // answers (`TerminalAttempt` in `commands.rs`); that is why the slots
        // here also limit the number of setups in the backend.
        ticket?.release();
        if (disposed) return;
        attached = true;
        // A refit during the opening has only fitted and reported. If it
        // changed the size, the size goes out now, exactly once. If a refit is
        // still pending, the sending is left to it: its fit measures again
        // and then makes the comparison itself, and sending here as well
        // would make two calls as soon as its fit changes the size further.
        if (resizeTimer === undefined) sendSizeIfChanged();
        if (opened?.input_waits_for_bracketed_paste && pendingInput !== null) {
          const early = pendingInput;
          pendingInput = early.filter(({ reply }) => !reply);
          sendEarlyInput(early.filter(({ reply }) => reply));
          awaitInputSign();
        } else {
          flushPendingInput();
        }
        options?.onOpened?.();
      },
      (error: unknown) => {
        // As above: a refusal ends the setup in the backend as well.
        ticket?.release();
        // The channel never comes into being; what was typed before has no
        // target. The message below names the opening, not the input.
        pendingInput = null;
        // Without the message the user would see an empty terminal and no
        // reason: a channel limit or an ended session would stay invisible
        // (see `onError` above). A view disposed meanwhile gets neither the
        // message nor the lock. The check at the top of `startOpen` does not
        // cover this: a network round trip lies between sending and the
        // refusal, and closing the tile right after opening disposes the
        // handle in just that time. The caller would then lock a session
        // that has no tile any more, and the sidebar (`sessionIndicator` in
        // `views/sidebar.ts`), which checks `inputLocked` BEFORE `open`, would
        // show the closed session as locked for good.
        if (disposed) return;
        onError?.({ kind: "open", detail: String(error) });
        if (disposed) return;
        options?.onOpenFailed?.();
      },
    );
  }

  void Promise.all([unlistenPromise, unlistenLostPromise]).then(
    () => {
      listenersReady = true;
      startOpen();
    },
    (error: unknown) => {
      // Without both listeners `open_terminal` never goes out (see above):
      // the tile would wait silently for ever, and its slot in the host's
      // queue would stay taken. The same case as a failed opening.
      if (!openSent) ticket?.release();
      pendingInput = null;
      if (disposed) return;
      onError?.({ kind: "open", detail: String(error) });
      options?.onOpenFailed?.();
    },
  );

  // Without the comparison below, EVERY `resize` event (a pixel of jitter,
  // zooming in and back, DevTools opened and closed) would send an SSH
  // `window_change` after the debounce, even with `cols` and `rows`
  // unchanged: `PtyHandle::resize` does not compare with the current size
  // but always sends. With an agent that renders inline (Codex), every resize
  // deletes the SERVER-SIDE tmux scrollback (`ESC[3J`, see
  // `RESIZE_DEBOUNCE_MS`), so a resize to the same size must have no effect.
  //
  // The ONE path that sends `resize_terminal`: after the debounced refit and
  // in the catch-up after attaching. Before attaching the backend has no
  // entry: the call would be refused, the size would still count as sent,
  // and the PTY would keep the size it started with. A failed opening never
  // attaches and so never sends.
  function sendSizeIfChanged(): void {
    if (!attached) return;
    if (term.cols === lastSentCols && term.rows === lastSentRows) return;
    lastSentCols = term.cols;
    lastSentRows = term.rows;
    // After connection-lost the lock strip often triggers a refit (the layout
    // changes around it). The backend's terminal entry is gone by then, so a
    // `resize_terminal` could only fail (see `channelClosed`).
    if (channelClosed) return;
    void invoke("resize_terminal", {
      hostId,
      session,
      openId,
      cols: term.cols,
      rows: term.rows,
      ...socketArg,
    }).catch((error: unknown) => {
      // Without this, the remote PTY would silently keep the wrong size, with
      // no sign but a garbled redraw at the next full repaint.
      onError?.({ kind: "resize", detail: String(error) });
    });
  }

  let resizeTimer: ReturnType<typeof window.setTimeout> | undefined;
  /** Another tile is maximized, and this one has `display: none` (`setHidden`,
   * spec 2026-10-19 §8.1). There is nothing to measure there: FitAddon reads
   * the container's computed size, today `auto` (then `fit()` does nothing),
   * and with other CSS it could shrink the terminal to its minimum of 2 x 1.
   * So an explicit flag decides, not that computation. */
  let hidden = false;
  // `scheduleRefit` is the target of the `window` listener, of `refit()` and
  // of `setFontSize` below. All of them share one timer, which is the rule of
  // design system §5.5: every change of a tile's pixel size goes through the
  // same debounced path as `window.resize`. Sending goes through
  // `sendSizeIfChanged`.
  const scheduleRefit = () => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      // From here on no refit is pending (attaching asks for that, above).
      resizeTimer = undefined;
      // Only AFTER clearing `resizeTimer`: otherwise attaching would skip the
      // catch-up for a size that the tile measured while still visible.
      // Hidden means no fit, no report and no `resize_terminal`; the tile
      // measures when it is shown again, with the refit the grid triggers.
      if (hidden) return;
      fit.fit();
      // Before sending: the caller's narrow notice follows the size even when
      // no `resize_terminal` is needed, the channel is closed or the opening
      // is still pending.
      options?.onSize?.(term.cols, term.rows);
      sendSizeIfChanged();
    }, RESIZE_DEBOUNCE_MS);
  };
  window.addEventListener("resize", scheduleRefit);

  // "Screen reader support" applies at once to every open tile, not only to
  // the next one, without rebuilding and without fit(). Registered only here,
  // right before the return: if the construction failed earlier (in
  // `term.open`, say), a subscriber without a tile would stay behind and
  // throw on the next change: `disposed` is declared further down and would
  // never be initialized. `dispose()` unsubscribes.
  const offScreenReaderPref = onTerminalPrefsChanged((prefs) => {
    if (disposed || term.options.screenReaderMode === prefs.screenReaderMode) return;
    term.options.screenReaderMode = prefs.screenReaderMode;
  });

  return {
    // The grid must NEVER run layout changes, maximizing or dragging the
    // sidebar through a second debouncer of its own (design system §5.5:
    // never a direct `resize_terminal` call from layout code). That would
    // double the V12 risk (Codex deletes the server-side history on every
    // resize, spec 2026-07-25 §6.4), and the two could not be debounced
    // together. So `refit()` starts EXACTLY the same timer as a real `window`
    // resize event, not a copy of it.
    refit() {
      scheduleRefit();
    },
    focus() {
      // Does nothing after dispose, on purpose: `term.dispose()` has taken
      // the helper textarea out of the document, and the disposed terminal
      // must not be touched any more.
      if (disposed) return;
      term.focus();
    },
    setTheme(theme) {
      // Guard as in `focus()`: after `dispose()` the terminal is disposed, and
      // a theme change must not touch it.
      if (disposed) return;
      term.options.theme = terminalTheme(theme);
    },
    setFontSize(size) {
      // Guard as in `setTheme`.
      if (disposed) return;
      const next = clampFontSize(size);
      // The same size schedules nothing: no fit() and no prolonged timer for
      // a tile where nothing changes.
      if (term.options.fontSize === next) return;
      term.options.fontSize = next;
      scheduleRefit();
    },
    setInputLocked(locked) {
      // Guard as in `setTheme`.
      if (disposed) return;
      inputLockedByCaller = locked;
      // A lock drops what is buffered so far; unlocking only lets new input
      // through.
      if (locked) pendingInput?.splice(0);
      applyInputLock();
    },
    setHidden(value) {
      // Guard as in `setTheme`. Schedules nothing: the grid decides when to
      // measure (it refits every tile shown again exactly once), and it calls
      // this on every layout, also while the sidebar is dragged.
      if (disposed) return;
      hidden = value;
    },
    sendTouchKey(id) {
      // Guard as in `setTheme`. Ctrl and Alt send no bytes; they only toggle
      // the latch.
      if (disposed) return;
      const sequence = takeKeySequence(id, term.modes.applicationCursorKeysMode);
      if (sequence) term.input(sequence, true);
    },
    dispose() {
      disposed = true;
      offScreenReaderPref();
      pendingInput = null;
      window.clearTimeout(inputSignTimer);
      // A view that has not sent `open_terminal` yet leaves the queue or
      // passes its granted slot on at once; after sending, only the answer
      // frees the slot (`startOpen`, spec 2026-10-19 §8.1). This comes first:
      // the grant runs on synchronously into another view and its caller, and
      // whatever that sets off on this handle (a `refit()` schedules a timer),
      // the lines below clear again.
      if (!openSent) ticket?.release();
      // After `disposed = true`: otherwise closing the menu would focus the
      // disposed terminal.
      listeners.abort();
      menu?.close();
      window.removeEventListener("resize", scheduleRefit);
      window.clearTimeout(resizeTimer);
      // `term.dispose()` below removes only xterm's OWN elements from `el`;
      // the search bar is a sibling appended on its own and would stay
      // behind. No callback and no focus: the terminal is gone.
      searchUi.dispose();
      // A listener that was never registered has nothing to remove; its
      // failure has already reported the opening as failed.
      void unlistenPromise.then((unlisten) => unlisten()).catch(() => {});
      void unlistenLostPromise.then((unlisten) => unlisten()).catch(() => {});
      // xterm's `WriteBuffer.write()` usually schedules the processing with
      // `setTimeout`; `term.dispose()` does NOT cancel those timers and does
      // not promise that pending callbacks still run. A `write()` issued just
      // before `dispose()` might never call its callback, and `ack_output`
      // for those bytes would never be sent. So the sum of the bytes still
      // unacknowledged is acknowledged here, once. If the entry survived the
      // close below because `close_terminal` really fails (on an IPC error,
      // say), its `AckGate` is then not left waiting for those bytes.
      if (pendingAckBytes > 0) {
        const byteCount = pendingAckBytes;
        pendingAckBytes = 0;
        void invoke("ack_output", { hostId, session, openId, byteCount, ...socketArg }).catch(() => {});
      }
      // Acknowledge first (the block above), then close: the batch ack is
      // meant for the entry that `close_terminal` removes. No order in the
      // backend follows from this: both calls run there as separate tasks,
      // and nothing orders their access to `state.terminals`. An ack that
      // arrives after the close finds no entry; that is no error there and
      // has no effect (`ack_output_tagged_impl`), as the entry and its
      // `AckGate` are gone.
      //
      // BOTH calls swallow their error instead of passing it to `onError`,
      // which ends up in the global error banner. For an entry already gone
      // both commands report success; if one really fails (on an IPC error,
      // say), merely closing a view would otherwise put a red message in the
      // banner. A failure on THIS path does not matter: the view is disposed
      // already, and the next `disconnect_host` clears the channel in any
      // case. Errors BEFORE dispose go to `onError` (`open_terminal`,
      // `send_input` and `resize_terminal`), where the user can still act on
      // them. The running `ack_output` from the write callback above goes to
      // the console only (UX spec §6.9).
      //
      // The backend learns the open ID only with this view's `open_terminal`
      // and compares it when closing (`invalidate_terminal` in `commands.rs`).
      // A view that never sent, such as a waiting one disposed before its
      // grant, has nothing to close there. Every view that has sent closes,
      // also while the answer is still pending.
      if (openSent) void invoke("close_terminal", { hostId, session, openId, ...socketArg }).catch(() => {});
      // Before `term.dispose()`: the renderer takes the canvas out of the DOM
      // then.
      releaseWebglContext(el);
      term.dispose();
    },
  };
}
