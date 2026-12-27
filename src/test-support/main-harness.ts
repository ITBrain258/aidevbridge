// Shared fixtures and IPC mocks for the main integration suites. Each test file gets its own window.
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { main, stopSessionStatusPoll } from "../main";
import { DEFAULT_TERMINAL_PREFS, setTerminalPrefs } from "../terminal-prefs";
import type {
  SessionListDto,
  SessionListErrorDto,
  SessionListItemDto,
  SocketPollDto,
  SocketSessionsDto,
  StatusPollDto,
  StatusPollsDto,
  UiSettingsDto,
} from "../views/types";

// Shape guard for `list_sessions` and `poll_status`: the app only gets the
// shapes Rust sends (`commands::SessionListDto`, `commands::StatusPollsDto`,
// every field serialized). A mock with another shape would test a path that
// does not exist in the real program. So every resolved answer of these two
// commands goes through `record`, and `afterEach` requires an empty
// `violations` list.
const ipcShapes = vi.hoisted(() => {
  const LIST_ITEM_KEYS = [
    "display_name",
    "session_id",
    "server_pid",
    "server_start_time",
    "window_id",
    "pane_id",
    "pane_pid",
    "unverified",
    "status",
    "status_reason",
    "session_attached",
  ];
  const POLL_KEYS = ["complete", "server_pid", "server_start_time", "sessions", "agents_ok", "titles_ok"];
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  /** What `value` lacks against an object with these fields. */
  const missing = (value: unknown, keys: string[], where: string): string[] => {
    if (!isRecord(value)) {
      return [`${where} is ${Array.isArray(value) ? "an array" : (JSON.stringify(value) ?? String(value))}, not an object`];
    }
    return keys.filter((key) => !(key in value)).map((key) => `${where}.${key} is missing`);
  };
  const socketSessions = (value: unknown, where: string): string[] => {
    const problems = missing(value, ["sessions", "error", "unsupported_version"], where);
    if (problems.length > 0) return problems;
    const sessions = (value as Record<string, unknown>).sessions;
    if (!Array.isArray(sessions)) return [`${where}.sessions is not an array`];
    return sessions.flatMap((item, index) => missing(item, LIST_ITEM_KEYS, `${where}.sessions[${index}]`));
  };
  const socketPoll = (value: unknown, where: string): string[] => {
    const problems = missing(value, ["poll", "error"], where);
    if (problems.length > 0) return problems;
    const poll = (value as Record<string, unknown>).poll;
    return poll === null ? [] : missing(poll, POLL_KEYS, `${where}.poll`);
  };
  const problemsOf = (command: string, value: unknown): string[] => {
    const part = command === "list_sessions" ? socketSessions : socketPoll;
    const problems = missing(value, ["own", "default"], command);
    if (problems.length > 0) return problems;
    const dto = value as Record<string, unknown>;
    return [
      ...part(dto.own, `${command}.own`),
      ...(dto.default === null ? [] : part(dto.default, `${command}.default`)),
    ];
  };
  const violations: string[] = [];
  return {
    /** The mock the tests drive (`invokeMock`); main.ts calls it through the
     * wrapper in `vi.mock` below. */
    invoke: vi.fn(),
    violations,
    record(command: string, value: unknown): void {
      for (const problem of problemsOf(command, value)) violations.push(`${problem}: ${JSON.stringify(value)}`);
    },
  };
});
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => {
    const result = ipcShapes.invoke(...args);
    const command = args[0];
    if (command === "list_sessions" || command === "poll_status") {
      // Only watch: `state/session-lists.ts` gets the same promise and handles
      // a rejection itself.
      void Promise.resolve(result).then((value) => ipcShapes.record(command, value), () => {});
    }
    return result;
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
// ONE shared window object instead of a new one per call: otherwise the calls
// of `requestUserAttention` (the flashing taskbar) could not be counted.
const windowHoisted = vi.hoisted(() => ({
  setTitle: vi.fn((_title: string) => Promise.resolve()),
  requestUserAttention: vi.fn((_type: unknown) => Promise.resolve()),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => windowHoisted,
  UserAttentionType: { Critical: 1, Informational: 2 },
}));
const terminalHoisted = vi.hoisted(() => ({
  // Keyed by `${hostId}/${name}`, not "last call wins": the tests below open
  // several sessions and must lose EXACTLY one of them. The same reasoning
  // as for `listeners` further down.
  lostByKey: new Map<string, () => void>(),
  /** Like `lostByKey`, but for the callback that ONLY a rejected
   * `open_terminal` fires. Two separate maps, because `terminal.ts` guarantees
   * exactly that separation: an error from the clipboard or from
   * `resize_terminal` must NOT land here. `terminal.test.ts` checks that with
   * the real `mountTerminal`; here the mock would decide, and the test would
   * only prove that the mock calls itself correctly. */
  openFailedByKey: new Map<string, () => void>(),
  /** The GENERIC error channel (`onError`) through which `terminal.ts`
   * reports, among others, a rejected `open_terminal`, with the kind of the
   * error and the raw text (UX spec §6.9). Separate from `openFailedByKey`:
   * that one locks the tile's input, this one writes the banner. */
  errorByKey: new Map<string, (error: { kind: string; detail: string }) => void>(),
  /** How often `focus()` was called on this session's handle. Under jsdom a
   * mocked terminal moves no real document focus (it has no xterm helper
   * textarea, unless `focusMovesDom` is set), so what can be observed is
   * WHETHER the grid pulls the focus to the tile, not where it then shows.
   * That is also the question the tests ask. */
  focusCountByKey: new Map<string, number>(),
  /** UX spec §6.7: every font size the grid passes on to this tile
   * (`setFontSize`), in order. */
  fontSizesByKey: new Map<string, number[]>(),
  /** How often the grid built a terminal for this session: renaming the host
   * must not build a new one (UX spec §7.7). */
  mountsByKey: new Map<string, number>(),
  /** How often the grid had this session's terminal refitted (`refit()`):
   * the sidebar's drag handle does that exactly once, on release (UX spec
   * §7.8). */
  refitCountByKey: new Map<string, number>(),
  /** Does `focus()` really move the document focus into the tile, as xterm
   * focuses its helper textarea? Only the tile target tests (UX spec §7.4)
   * set it: they need the real `focusin`, which must not make the tile a
   * target. Otherwise the mock only counts, as the other tests expect. */
  focusMovesDom: false,
}));

vi.mock("../terminal", () => ({
  mountTerminal: (
    el: unknown,
    hostId: string,
    name: string,
    onError: ((error: { kind: string; detail: string }) => void) | undefined,
    opts?: { onConnectionLost?: () => void; onOpenFailed?: () => void },
  ) => {
    const key = `${hostId}/${name}`;
    // Only tiles of the running test (the same guard as in `focus()` below).
    if ((el as HTMLElement | null)?.isConnected) {
      terminalHoisted.mountsByKey.set(key, (terminalHoisted.mountsByKey.get(key) ?? 0) + 1);
    }
    if (onError) terminalHoisted.errorByKey.set(key, onError);
    if (opts?.onConnectionLost) {
      terminalHoisted.lostByKey.set(key, opts.onConnectionLost);
    }
    if (opts?.onOpenFailed) {
      terminalHoisted.openFailedByKey.set(key, opts.onOpenFailed);
    }
    return {
      dispose: vi.fn(),
      refit: () => {
        // The same guard as in `focus()` below: only tiles of the running test.
        if (!(el as HTMLElement | null)?.isConnected) return;
        terminalHoisted.refitCountByKey.set(key, (terminalHoisted.refitCountByKey.get(key) ?? 0) + 1);
      },
      setTheme: () => {},
      setInputLocked: () => {},
      // Grid spec 2026-10-19 §8.1: the grid hides the tiles behind a
      // maximized one instead of disposing them.
      setHidden: () => {},
      setFontSize: (size: number) => {
        // The same guard as in `focus()` below: only tiles of the running test.
        if (!(el as HTMLElement | null)?.isConnected) return;
        terminalHoisted.fontSizesByKey.set(key, [...(terminalHoisted.fontSizesByKey.get(key) ?? []), size]);
      },
      focus: () => {
        // ONLY tiles of the running test count. `document` outlives the test
        // (only `document.body.innerHTML` is cleared), and the tiles of
        // earlier `main()` runs in this file hang in a detached tree;
        // `isConnected` leaves them out, so the counts below do not depend on
        // the order of the tests.
        if (!(el as HTMLElement | null)?.isConnected) return;
        terminalHoisted.focusCountByKey.set(key, (terminalHoisted.focusCountByKey.get(key) ?? 0) + 1);
        if (!terminalHoisted.focusMovesDom) return;
        const container = el as HTMLElement;
        let helper = container.querySelector("textarea");
        if (!helper) {
          helper = document.createElement("textarea");
          container.appendChild(helper);
        }
        helper.focus();
      },
    };
  },
}));

export const invokeMock = vi.mocked(ipcShapes.invoke as unknown as typeof invoke);
export const listenMock = vi.mocked(listen);

export interface HostEntryLike {
  id: string;
  label: string;
  hostname: string;
  user: string;
  port: number;
  tmux_socket: string;
  history_limit: number;
  key_path: string | null;
  auth_kind: "key" | "agent" | "password";
}

export function hostEntry(overrides: Partial<HostEntryLike> = {}): HostEntryLike {
  return {
    id: "s1",
    label: "h1",
    hostname: "10.0.0.1",
    user: "m",
    port: 22,
    tmux_socket: "agentbridge",
    history_limit: 10000,
    key_path: null,
    auth_kind: "agent",
    ...overrides,
  };
}

export function setupDom(): void {
  document.body.innerHTML = `
    <div id="app">
      <div id="sidebar"></div>
      <div id="grid"></div>
    </div>
    <div id="host-key-prompt-root"></div>
    <div id="dialog-root"></div>
  `;
}

/** The depth of `flush()`: far more steps than an await chain of the
 * production code ever needs. One fixed depth instead of a number per call, so
 * that an extra `await` in the production code breaks no test and lets no
 * negative check pass too early. */
const MICROTASK_DRAIN_DEPTH = 300;

/** Runs pending microtasks (promise continuations) up to the depth
 * `MICROTASK_DRAIN_DEPTH`. Timers and macrotasks stay where they are: under
 * fake timers only `vi.advanceTimersByTimeAsync` moves them on, under real
 * ones they run only after this call. */
export async function flush(): Promise<void> {
  for (let i = 0; i < MICROTASK_DRAIN_DEPTH; i++) {
    await Promise.resolve();
  }
}

/** Handlers kept by EVENT NAME, the same technique as in
 * `host-key-prompt.test.ts`: `mountHostKeyPrompt` registers several
 * `listen()` calls, and a "last call wins" store would silently lose all but
 * the last. Without it this file could not fire a `hostkey://request` at
 * all. */
export const listeners = new Map<string, (event: { payload: unknown }) => void>();

export interface HostKeyRequestLike {
  request_id: number;
  host: string;
  port: number;
  key_type: string;
  fingerprint: string;
  expires_at_unix_ms: number;
}

export const SAMPLE_FINGERPRINT = "SHA256:cd4xJCbJywoyJ+atpjT31411tIy9KUZajEpme8VfVOc";

export function hostKeyRequest(overrides: Partial<HostKeyRequestLike> = {}): HostKeyRequestLike {
  return {
    request_id: 1,
    host: "192.0.2.10",
    port: 22,
    key_type: "ssh-ed25519",
    fingerprint: SAMPLE_FINGERPRINT,
    // Far in the future: the expiry itself is tested in
    // `host-key-prompt.test.ts`; this file is about the overlay.
    expires_at_unix_ms: Date.now() + 60_000,
    ...overrides,
  };
}

export function emitTransportLost(runtimeId: string): void {
  listeners.get("terminal://transport-lost")?.({ payload: { host_id: runtimeId } });
}

export function emitControlState(runtimeId: string, generation: number, state: string, message?: string): void {
  listeners.get("control://state")?.({ payload: { host_id: runtimeId, control_generation: generation, state, message } });
}

export function emitHostKeyRequest(payload: HostKeyRequestLike): void {
  listeners.get("hostkey://request")?.({ payload });
}

// Guard for errors that reach the window. `main()` attaches an `error`
// listener to the window (unexpected errors go to the banner), and vitest
// reports a throw from a DOM listener as an unhandled error only while NO such
// listener is registered (`catchWindowErrors` in vitest's jsdom environment).
// Without this guard, a throw in a click or key listener would vanish quietly
// into the banner instead of failing the run. It collects every error that
// reaches the window, and `afterEach` requires an empty list; the cases that
// test the banner itself take exactly their own event out again
// (`windowError`).
export const windowErrors: unknown[] = [];
/** What the guard keeps of an `error` event. */
export function windowErrorValue(event: Event): unknown {
  const { error, message } = event as ErrorEvent;
  return error ?? message;
}
beforeAll(() => {
  window.addEventListener("error", (event) => {
    windowErrors.push(windowErrorValue(event));
  });
});
// After the last case of the file no `afterEach` checks any more. An error
// that reaches the window only then, from a task the last case left behind,
// would otherwise slip through; so one more macrotask runs first.
afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(windowErrors).toEqual([]);
});

beforeEach(() => {
  invokeMock.mockReset();
  listenMock.mockReset();
  listeners.clear();
  windowHoisted.setTitle.mockClear();
  windowHoisted.requestUserAttention.mockClear();
  // Otherwise a test would carry the loss handlers of the one before (the
  // mock above keeps them for the whole file).
  terminalHoisted.lostByKey.clear();
  terminalHoisted.openFailedByKey.clear();
  terminalHoisted.errorByKey.clear();
  terminalHoisted.focusCountByKey.clear();
  terminalHoisted.fontSizesByKey.clear();
  terminalHoisted.mountsByKey.clear();
  terminalHoisted.refitCountByKey.clear();
  terminalHoisted.focusMovesDom = false;
  // Module state (`terminal-prefs.ts`): a test that enlarges the font or
  // flips a switch must not carry it into the next one.
  setTerminalPrefs({ ...DEFAULT_TERMINAL_PREFS });
  // An unlisten function that resolves (main.ts always mounts
  // `mountHostKeyPrompt`), AND the handler stays reachable, see `listeners`.
  listenMock.mockImplementation((eventName, handler) => {
    listeners.set(eventName, handler as (event: { payload: unknown }) => void);
    return Promise.resolve(vi.fn());
  });
  setupDom();
  // The default mock answers `ui_settings` with `undefined`, and
  // `loadStoredSettings` (`state/ui-settings.ts`) warns exactly then. Without
  // this stub every test that never mentions `ui_settings` would write a
  // warning into the test log.
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  stopSessionStatusPoll();
  document.body.innerHTML = "";
  vi.restoreAllMocks(); // otherwise each test stacks another spy on console.warn
  localStorage.clear();
  delete document.documentElement.dataset.accent;
  delete document.documentElement.dataset.base;
  // Last, so that a failed check does not stop the cleanup above. Both lists
  // are emptied before either of them fails the case.
  const uncaught = windowErrors.splice(0);
  expect(ipcShapes.violations.splice(0)).toEqual([]);
  expect(uncaught).toEqual([]);
});

// --- DOM helpers for the structure that sidebar.ts and host-form.ts build:
// they use the class names those views are already tested with, no copy of
// their identifiers. ---

export function hostRow(label: string): HTMLElement {
  const row = Array.from(document.querySelectorAll<HTMLElement>("#sidebar .row-host")).find(
    (r) => r.querySelector(".row-label")?.textContent === label,
  );
  if (!row) throw new Error(`host row not found: ${label}`);
  return row;
}

export function hostIndicatorClass(label: string): string {
  return hostRow(label).querySelector(".row-meta .ind")?.className ?? "";
}

/** A button of the host's action bar, found by its accessible name: icon
 * buttons carry it in `aria-label` ("New session") or as hidden text
 * ("Reload sessions"), the others as visible text. */
export function hostActionButton(label: string, actionText: string): HTMLButtonElement {
  const block = hostRow(label).parentElement as HTMLElement;
  const button = Array.from(block.querySelectorAll<HTMLButtonElement>(".host-action-btn")).find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === actionText,
  );
  if (!button) throw new Error(`action "${actionText}" not found for host "${label}"`);
  return button;
}

/** The `⋯` button of a host row, which opens the host menu. */
export function hostMenuButton(label: string): HTMLButtonElement {
  const block = hostRow(label).parentElement as HTMLElement;
  const button = block.querySelector<HTMLButtonElement>(".host-menu-btn");
  if (!button) throw new Error(`host menu button not found for "${label}"`);
  return button;
}

/** Opens the host menu and returns the entry with this label. "Edit…" and
 * "Remove…" are in the menu, not in the action bar, so `hostActionButton`
 * would not find them there (and would throw rather than pick the wrong
 * button). "Reload sessions" is a button of the bar (an icon with hidden text,
 * UX spec §7.8), a case for `hostActionButton`. */
export function hostMenuItem(label: string, itemText: string): HTMLElement {
  hostMenuButton(label).click();
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
    (i) => i.textContent === itemText,
  );
  if (!item) throw new Error(`menu item "${itemText}" not found for host "${label}"`);
  return item;
}

export function dialogHostFormView(): HTMLElement {
  const el = document.querySelector<HTMLElement>(".dialog-body .host-form-view");
  if (!el) throw new Error("host-form is not mounted in the dialog overlay");
  return el;
}

export function fillHostForm(view: HTMLElement, hostname: string, user: string, port: string): void {
  (view.querySelector("input[name=hostname]") as HTMLInputElement).value = hostname;
  (view.querySelector("input[name=user]") as HTMLInputElement).value = user;
  (view.querySelector("input[name=port]") as HTMLInputElement).value = port;
}

export function chooseAgentAuth(view: HTMLElement): void {
  const select = view.querySelector("select[name=auth]") as HTMLSelectElement;
  select.value = "agent";
  select.dispatchEvent(new Event("change"));
}

export function submitDialogForm(): void {
  document
    .querySelector(".dialog-body form")
    ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

export function fireKeydown(target: EventTarget, key: string, shiftKey = false): void {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
}

/** Fills in the edit form of the open overlay and submits it. */
export function submitEditForm(hostname: string): void {
  const view = dialogHostFormView();
  fillHostForm(view, hostname, "m", "22");
  chooseAgentAuth(view);
  submitDialogForm();
}

// --- Keyboard: session.prev/next/select.N, tile.maximize, sidebar.toggle
// and sidebar.focus through the REAL wiring of `main()` (the chord handler on
// `document`), not through AppState directly. On purpose: the tests must show
// that the tile badge AND Ctrl+Shift+<digit> really mean the same digit, and
// a test of an order function alone would not touch the actual wiring of
// `grid.ts` and `main.ts`. ---

export function chord(key: string): void {
  document.dispatchEvent(
    new KeyboardEvent("keydown", { key, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }),
  );
}

/** Clicks the row with this text in the open quick open (UX spec §7.5). */
export function runQuickOpenOption(label: string): void {
  const option = Array.from(document.querySelectorAll<HTMLElement>(".dialog-panel .quick-open-option")).find(
    (candidate) => candidate.querySelector(".quick-open-label")?.textContent === label,
  );
  if (!option) throw new Error(`quick open has no option "${label}"`);
  option.click();
}

/** `target` sets `event.target` for the whole bubble phase (also on
 * `document`, where the handlers that `main()` installs through `keyboard.ts`
 * sit). That way the `.xterm` subtree guard in `onMaximizedEscapeKeydown`
 * (`keyboard.ts`) can be tested without a real xterm.js (`./terminal` is
 * mocked in this file anyway, see the comment at the top). */
export function escapeFrom(target: EventTarget): void {
  target.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  );
}

export function escape(): void {
  escapeFrom(document);
}

export function expandHost(label: string): void {
  hostRow(label).click();
}

export function sessionButton(hostLabel: string, sessionName: string): HTMLButtonElement {
  const block = hostRow(hostLabel).parentElement as HTMLElement;
  const btn = Array.from(block.querySelectorAll<HTMLButtonElement>(".row-session")).find(
    (b) => b.querySelector(".row-label")?.textContent === sessionName,
  );
  if (!btn) throw new Error(`session row not found: ${hostLabel}/${sessionName}`);
  return btn;
}

export function openViaSidebar(hostLabel: string, sessionName: string): void {
  sessionButton(hostLabel, sessionName).click();
}

export function badgeForTitle(title: string): string {
  const tile = Array.from(document.querySelectorAll<HTMLElement>("#grid .tile")).find(
    (el) => el.querySelector(".tile-title")?.textContent === title,
  );
  if (!tile) throw new Error(`tile not found for title: ${title}`);
  return tile.querySelector(".badge")?.textContent ?? "";
}

export function focusedTileTitle(): string | undefined {
  return document.querySelector("#grid .tile.focused .tile-title")?.textContent ?? undefined;
}

/** All tile titles the grid shows right now, in display order. A LIST on
 * purpose, not "is there a tile with title X?": an assertion on the list says
 * POSITIVELY which tile survived, and it keeps its meaning if the tile
 * structure changes one day. */
export function tileTitles(): string[] {
  return tilesInOrder().map((tile) => tile.querySelector(".tile-title")?.textContent ?? "");
}

/** The tiles in display order (the DOM order follows creation, grid spec
 * 2026-10-19 §4.3). */
export function tilesInOrder(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>("#grid .tile")).sort(
    (a, b) => Number(a.dataset.position) - Number(b.dataset.position),
  );
}

/** The title of the maximized tile, `undefined` without one. While a tile is
 * maximized, its maximize button reads "Maximized · …" and has the class
 * `tile-btn--wide`. */
export function maximizedTileTitle(): string | undefined {
  return document.querySelector(".tile .tile-btn--wide")?.closest(".tile")?.querySelector(".tile-title")?.textContent ?? undefined;
}

/** Two connected hosts, three sessions (h1: s1, s2; h2: s3), so the sidebar
 * order is h1/s1=1, h1/s2=2, h2/s3=3 (the order of `list_hosts` and
 * `state.hosts`). The runtime ID comes from `begin_connect`, which answers
 * "r-h1" and "r-h2" in turn (h1 connects first), and `list_sessions` answers
 * by that ID; without the distinction the two hosts could not be told apart.
 * `h1Sessions` replaces the two sessions of h1, for example to reach its
 * limit per host (`MAX_TILES_PER_HOST`). */
export async function setupTwoHostsThreeSessions(
  overrides: Partial<HostEntryLike> = {},
  h1Sessions: string[] = ["s1", "s2"],
): Promise<void> {
  const h1 = hostEntry({ id: "s-h1", label: "h1", hostname: "10.0.0.1", ...overrides });
  const h2 = hostEntry({ id: "s-h2", label: "h2", hostname: "10.0.0.2", ...overrides });

  let reservations = 0;
  invokeMock.mockImplementation((command: string, rawArgs?: unknown) => {
    const args = rawArgs as Record<string, unknown> | undefined;
    if (command === "list_hosts") return Promise.resolve([h1, h2]);
    if (command === "begin_connect") return Promise.resolve(++reservations % 2 === 1 ? "r-h1" : "r-h2");
    if (command === "connect_host") {
      const spec = args?.spec as { hostname: string } | undefined;
      return Promise.resolve(spec?.hostname === h1.hostname ? "r-h1" : "r-h2");
    }
    if (command === "list_sessions") {
      const hostId = args?.hostId as string;
      if (hostId === "r-h1") return Promise.resolve(sessionList(h1Sessions));
      if (hostId === "r-h2") return Promise.resolve(sessionList(["s3"]));
      return Promise.resolve(sessionList([]));
    }
    if (command === "disconnect_host") return Promise.resolve(undefined);
    // The session dialog embeds a directory tree (`session-dialog.ts`,
    // `directory-tree.ts`), which calls `list_directories` as soon as it
    // opens. The generic `undefined` answer below is NOT enough: the tree
    // reads `dto.path`, which would throw a `TypeError` in a promise nobody
    // awaits, an unhandled rejection that fails the whole run. The content
    // does not matter; the tree itself is tested in
    // `views/directory-tree.test.ts`.
    if (command === "list_directories") {
      return Promise.resolve({ path: (args?.path as string) || "/tmp", entries: [] });
    }
    // "Add host" (some keyboard tests below open that dialog to test Escape
    // with a dialog open) mounts first-run.ts. Its `loadInitialData` guards
    // the `list_hosts` answer with `Array.isArray`, but not the
    // `suggest_hosts` answer, which would make it fail with the generic
    // `undefined` below.
    if (command === "suggest_hosts") return Promise.resolve([]);
    if (command === "list_ssh_keys") return Promise.resolve([]);
    return Promise.resolve(undefined);
  });

  main();
  await flush();

  await connectFromSidebar("h1");
  await connectFromSidebar("h2");
}

/** "Connect" in the sidebar. A password host asks for the password before
 * its first attempt (MVP spec §4.8); then the attempt goes through the host's
 * notice. */
export async function connectFromSidebar(label: string): Promise<void> {
  hostActionButton(label, "Connect").click();
  await flush();
  const password = hostRow(label).parentElement!.querySelector<HTMLInputElement>(".host-notice input[name=password]");
  if (!password || hostIndicatorClass(label).includes("ind-on")) return;
  password.value = "host-password";
  hostRetryButton(label).click();
  await flush();
}

// --- The host identity stays fixed ---
//
// `host.id` is always the settings.toml ID; the runtime ID of a connection
// lives next to it in `host.runtimeId`. `host.id` is part of EVERY focus key
// of the sidebar and EVERY tile key, so a connect that changed it would move
// the identity of the host row away under the user.

/** The "Retry" button in the notice of a failed host. Throws loudly instead
 * of silently missing: without the notice, a test would check a connect
 * attempt that never fired. */
export function hostRetryButton(label: string): HTMLButtonElement {
  const block = hostRow(label).parentElement as HTMLElement;
  const button = Array.from(block.querySelectorAll<HTMLButtonElement>(".host-notice-link")).find(
    (b) => b.textContent === "Retry",
  );
  if (!button) throw new Error(`notice bar for host "${label}" has no Retry button`);
  return button;
}

/** A saved host (settings.toml ID "s1", label "h1") that gets a new runtime
 * ID for EVERY connect attempt ("r1", "r2", ...), as `begin_connect` reserves
 * one from `next_host_id()` in the backend. So the two ID spaces never
 * coincide here by chance.
 *
 * `failSessionCall`: the number of the `list_sessions` call that fails; the
 * tests use it for the probe after a lost terminal. */
export function setupSavedHost(
  opts: { failSessionCall?: number; hangConnectFrom?: number } = {},
): { connects: () => number } {
  let connects = 0;
  let sessionCalls = 0;
  invokeMock.mockImplementation((command: string, rawArgs?: unknown) => {
    const args = rawArgs as Record<string, unknown> | undefined;
    if (command === "list_hosts") return Promise.resolve([hostEntry()]);
    if (command === "list_ssh_keys") return Promise.resolve([]);
    if (command === "begin_connect") return Promise.resolve(`r${connects + 1}`);
    if (command === "connect_host") {
      // `hangConnectFrom`: from this attempt on `connect_host` never
      // resolves, so the host stays "connecting" while its OLD runtime ID is
      // still set. The tests need this state to reach the `connecting`
      // branch of `onDisconnectHost`.
      connects++;
      if (opts.hangConnectFrom !== undefined && connects >= opts.hangConnectFrom) {
        return new Promise<string>(() => {});
      }
      return Promise.resolve(`r${connects}`);
    }
    if (command === "list_sessions") {
      if (++sessionCalls === opts.failSessionCall) return Promise.reject(new Error("connection is dead"));
      return Promise.resolve(sessionList(["s1"]));
    }
    if (command === "create_session") return Promise.resolve("s2new");
    // See `setupTwoHostsThreeSessions`: the dialog's directory tree calls
    // this as soon as it opens, and the generic `undefined` answer below
    // would end in an unhandled rejection.
    if (command === "list_directories") {
      return Promise.resolve({ path: (args?.path as string) || "/tmp", entries: [] });
    }
    return Promise.resolve(undefined);
  });
  return { connects: () => connects };
}

// --- One question, one answer ---
//
// May this action run on a host that is not connected? Every path must give
// the same answer. The sidebar keeps the session rows of a disconnected host;
// without a guard, opening one would take a tile (maybe displacing a RUNNING
// session), mark the row as open, and show title and host name in the tile
// head above an empty box. A click on the row connects the host first
// instead (UX spec §7.3).

/** Connects the saved host, expands it and disconnects it again; the session
 * rows stay (only the tiles are cleared). The guard needs exactly this
 * fixture: with an EMPTY session list, a test could not tell the guard from
 * "there is nothing to open anyway". */
export async function connectExpandThenDisconnect(): Promise<void> {
  setupSavedHost();
  main();
  await flush();
  hostActionButton("h1", "Connect").click();
  await flush();
  expandHost("h1");
  hostActionButton("h1", "Disconnect").click();
  await flush();

  // Preconditions: disconnected, and the row is still there.
  expect(hostIndicatorClass("h1")).toContain("ind-off");
  expect(() => sessionButton("h1", "s1")).not.toThrow();
  expect(tileTitles()).not.toContain("s1");
}

export function globalErrorText(): string {
  return document.querySelector(".global-error-banner")?.textContent ?? "";
}

// --- The keyboard focus follows the tile ---
//
// The three focus signals of a tile (edge, head, badge; design system spec
// 2026-07-27 §6.2) say "my key presses land here". So whatever moves them and
// `aria-current`, such as Ctrl+Shift+1-9 (grid spec 2026-10-19 §5.7), must move
// the DOM focus into that tile's terminal as well; otherwise every key press
// would still land in the terminal before.

/** How often `focus()` was called on this session's terminal in the running
 * test (`beforeEach` clears the counts, and the mock counts only tiles in the
 * document). Most tests compare with the count before their action, because
 * the setup opens sessions, and opening one focuses its tile as well. */
export function focusCount(key: string): number {
  return terminalHoisted.focusCountByKey.get(key) ?? 0;
}

/** Does the tile that shows the focus frame carry a session at all? Asked
 * through the DOM, because `main.test.ts` has no handle on the `AppState` of
 * this run: `grid.ts` sets `.tile.focused` exactly for `state.focusedTile`,
 * and a title that is not empty means a session is assigned there (on a
 * connected host, with its terminal mounted). */
export function state1FocusedTileHasTerminal(): boolean {
  const title = document.querySelector("#grid .tile.focused .tile-title")?.textContent ?? "";
  return title.length > 0;
}

export async function startWithoutHostsForKeys(): Promise<void> {
  invokeMock.mockImplementation((command: string) => {
    if (command === "list_hosts") return Promise.resolve([]);
    if (command === "list_ssh_keys" || command === "suggest_hosts") return Promise.resolve([]);
    return Promise.resolve(undefined);
  });
  main();
  await flush();
}

export function pressKey(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

export const STORED_SETTINGS_PATH = "C:\\Users\\U\\AppData\\Roaming\\io.github.itbrain258.aidevbridge\\settings.toml";

/** An answer of `ui_settings`. Tests with a matching host list can also
 * pass `workspace_targets` to exercise the startup consistency check. */
export function uiSettingsDto(overrides: Partial<UiSettingsDto> = {}): UiSettingsDto {
  return {
    theme: "turquoise",
    terminal_font_size: 13,
    copy_on_select: false,
    ctrl_cv_clipboard: true,
    right_click: "menu",
    restore_workspace: true,
    sidebar_rail: true,
    notify_waiting: false,
    sidebar_width: 240,
    screen_reader_mode: false,
    workspace: { layout: 1, tiles_version: 2, sidebar_collapsed: false, expanded: [], connected: [], tiles: [], dirs: {} },
    settings_path: STORED_SETTINGS_PATH,
    ...overrides,
  };
}

/** A row of `list_sessions` with every field Rust serializes. */
export function sessionItem(overrides: {
  display_name: string;
  session_id?: number | null;
  status?: string | null;
  status_reason?: string | null;
}): SessionListItemDto {
  return {
    display_name: overrides.display_name,
    session_id: overrides.session_id ?? null,
    server_pid: overrides.session_id == null ? null : 50,
    server_start_time: overrides.session_id == null ? null : 1000,
    window_id: overrides.session_id == null ? null : 0,
    pane_id: overrides.session_id == null ? null : 0,
    pane_pid: overrides.session_id == null ? null : 10,
    unverified: overrides.session_id == null ? "unmeasured_tmux_version" : null,
    status: overrides.status ?? "unknown",
    status_reason: overrides.status_reason ?? null,
    session_attached: null,
  };
}

/** One socket of a `list_sessions` answer (Rust
 * `commands::SocketSessionsDto`). A bare name stands for
 * `sessionItem({ display_name })`. */
export function socketSessions(
  sessions: Array<SessionListItemDto | string>,
  part: { error?: SessionListErrorDto | null; unsupported_version?: string | null } = {},
): SocketSessionsDto {
  return {
    sessions: sessions.map((item) => (typeof item === "string" ? sessionItem({ display_name: item }) : item)),
    error: part.error ?? null,
    unsupported_version: part.unsupported_version ?? null,
  };
}

/** A `list_sessions` answer (Rust `commands::SessionListDto`): `own` holds
 * the sessions of the app's own socket; the default socket is missing
 * (`null`) unless `opts.default` gives it. */
export function sessionList(
  own: Array<SessionListItemDto | string>,
  opts: { default?: SocketSessionsDto | null } = {},
): SessionListDto {
  return { own: socketSessions(own), default: opts.default ?? null };
}

/** `poll_status` answer: one complete numeric inventory of one tmux server.
 * Both optional sources answered unless `sources` says otherwise -- without
 * the flags every poll would look like a failed source (UX spec §5.2). */
export function statusPoll(
  rows: Array<{ session_id: number; status: string; status_reason?: string }>,
  server: { pid: number; start: number } = { pid: 50, start: 1000 },
  sources: { agents_ok?: boolean; titles_ok?: boolean } = {},
): StatusPollDto {
  return {
    complete: true,
    server_pid: server.pid,
    server_start_time: server.start,
    sessions: rows.map((row) => ({
      session_id: row.session_id,
      status: row.status,
      status_reason: row.status_reason ?? "",
    })),
    agents_ok: sources.agents_ok ?? true,
    titles_ok: sources.titles_ok ?? true,
  };
}

/** A `poll_status` answer from a server without a complete numeric
 * inventory, such as an unmeasured tmux version whose list carries only
 * names: it observes nothing, and the values shown become history. */
export function incompletePoll(): StatusPollDto {
  return { complete: false, server_pid: null, server_start_time: null, sessions: [], agents_ok: false, titles_ok: false };
}

/** A `poll_status` answer (Rust `commands::StatusPollsDto`): `poll` is the
 * result of the app's own socket; the default socket is missing (`null`)
 * unless `defaultPoll` gives it. */
export function statusPolls(poll: StatusPollDto, defaultPoll: SocketPollDto | null = null): StatusPollsDto {
  return { own: { poll, error: null }, default: defaultPoll };
}

export { windowHoisted, terminalHoisted };
