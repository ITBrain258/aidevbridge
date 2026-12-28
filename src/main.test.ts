// Integration tests of `main.ts`. `main()` is exported so that they can run
// the whole wiring between `AppState`, the sidebar, the grid, the dialogs and
// the backend commands, against a mocked `invoke`, `listen` and native window.
//
// `./terminal` is mocked for the WHOLE file (`vi.mock` is hoisted), in the
// same way as in `views/grid.test.ts`: the tests see one handle per tile and
// count its calls. Whether `mountTerminal` itself wires xterm.js correctly is
// tested in `terminal.test.ts`. A test that opens no session never reaches the
// mock: without an assigned session `mountGrid` mounts no `TerminalHandle`.

// `node:fs` and `node:path` are Node built-in modules and `process` is a Node
// global; `tsconfig.json` loads no Node types for them. The same pattern as
// in `terminal.test.ts`, whose comment explains it.
// @ts-expect-error 'node:fs' is a Node built-in module, see the comment above
import { readFileSync } from "node:fs";
// @ts-expect-error 'node:path' is a Node built-in module, see the comment above
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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

vi.mock("./terminal", () => ({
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

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { focusableElements, main, stopSessionStatusPoll } from "./main";
import { MAX_TILES_PER_HOST } from "./state/tile-assignment";
import { LOOKED_AT_MS } from "./views/announcements";
import { NEUTRAL_NOTICE_MS } from "./views/error-banner";
import { TRUST_DELAY_MS } from "./views/host-key-prompt";
import { DEFAULT_TERMINAL_PREFS, setTerminalPrefs, terminalPrefs } from "./terminal-prefs";
import { appVersionLine } from "./version";
import type {
  SessionListDto,
  SessionListErrorDto,
  SessionListItemDto,
  SocketPollDto,
  SocketSessionsDto,
  StatusPollDto,
  StatusPollsDto,
  UiSettingsDto,
  WorkspaceDto,
} from "./views/types";

const invokeMock = vi.mocked(ipcShapes.invoke as unknown as typeof invoke);
const listenMock = vi.mocked(listen);

interface HostEntryLike {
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

function hostEntry(overrides: Partial<HostEntryLike> = {}): HostEntryLike {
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

function setupDom(): void {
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
async function flush(): Promise<void> {
  for (let i = 0; i < MICROTASK_DRAIN_DEPTH; i++) {
    await Promise.resolve();
  }
}

describe("flush", () => {
  /** A chain of `depth` microtasks that wait for each other, as a sequence of
   * nested `await`s in the production code forms it. */
  async function awaitChain(depth: number, onDone: () => void): Promise<void> {
    for (let i = 0; i < depth; i++) await Promise.resolve();
    onDone();
  }

  it("drains an await chain 50 steps deep", async () => {
    let done = false;
    void awaitChain(50, () => { done = true; });
    await flush();
    expect(done).toBe(true);
  });

  it("drains it under fake timers too", async () => {
    vi.useFakeTimers();
    try {
      let done = false;
      void awaitChain(50, () => { done = true; });
      await flush();
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** Handlers kept by EVENT NAME, the same technique as in
 * `host-key-prompt.test.ts`: `mountHostKeyPrompt` registers several
 * `listen()` calls, and a "last call wins" store would silently lose all but
 * the last. Without it this file could not fire a `hostkey://request` at
 * all. */
const listeners = new Map<string, (event: { payload: unknown }) => void>();

interface HostKeyRequestLike {
  request_id: number;
  host: string;
  port: number;
  key_type: string;
  fingerprint: string;
  expires_at_unix_ms: number;
}

const SAMPLE_FINGERPRINT = "SHA256:cd4xJCbJywoyJ+atpjT31411tIy9KUZajEpme8VfVOc";

function hostKeyRequest(overrides: Partial<HostKeyRequestLike> = {}): HostKeyRequestLike {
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

function emitTransportLost(runtimeId: string): void {
  listeners.get("terminal://transport-lost")?.({ payload: { host_id: runtimeId } });
}

function emitControlState(runtimeId: string, generation: number, state: string, message?: string): void {
  listeners.get("control://state")?.({ payload: { host_id: runtimeId, control_generation: generation, state, message } });
}

function emitHostKeyRequest(payload: HostKeyRequestLike): void {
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
const windowErrors: unknown[] = [];
/** What the guard keeps of an `error` event. */
function windowErrorValue(event: Event): unknown {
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

function hostRow(label: string): HTMLElement {
  const row = Array.from(document.querySelectorAll<HTMLElement>("#sidebar .row-host")).find(
    (r) => r.querySelector(".row-label")?.textContent === label,
  );
  if (!row) throw new Error(`host row not found: ${label}`);
  return row;
}

function hostIndicatorClass(label: string): string {
  return hostRow(label).querySelector(".row-meta .ind")?.className ?? "";
}

/** Find a host command by name, opening its menu for secondary actions. */
function hostActionButton(label: string, actionText: string): HTMLButtonElement {
  const block = hostRow(label).parentElement as HTMLElement;
  const button = Array.from(block.querySelectorAll<HTMLButtonElement>(".host-action-btn")).find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === actionText,
  );
  if (!button && (actionText === "Disconnect" || actionText === "Reload sessions")) return hostMenuItem(label, actionText);
  if (!button) throw new Error(`action "${actionText}" not found for host "${label}"`);
  return button;
}

/** The `⋯` button of a host row, which opens the host menu. */
function hostMenuButton(label: string): HTMLButtonElement {
  const block = hostRow(label).parentElement as HTMLElement;
  const button = block.querySelector<HTMLButtonElement>(".host-menu-btn");
  if (!button) throw new Error(`host menu button not found for "${label}"`);
  return button;
}

function hostMenuItem(label: string, itemText: string): HTMLButtonElement {
  const button = hostMenuButton(label);
  if (button.getAttribute("aria-expanded") !== "true") button.click();
  const item = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
    (i) => i.textContent === itemText,
  );
  if (!item) throw new Error(`menu item "${itemText}" not found for host "${label}"`);
  return item;
}

function dialogHostFormView(): HTMLElement {
  const el = document.querySelector<HTMLElement>(".dialog-body .host-form-view");
  if (!el) throw new Error("host-form is not mounted in the dialog overlay");
  return el;
}

function fillHostForm(view: HTMLElement, hostname: string, user: string, port: string): void {
  (view.querySelector("input[name=hostname]") as HTMLInputElement).value = hostname;
  (view.querySelector("input[name=user]") as HTMLInputElement).value = user;
  (view.querySelector("input[name=port]") as HTMLInputElement).value = port;
}

function chooseAgentAuth(view: HTMLElement): void {
  const select = view.querySelector("select[name=auth]") as HTMLSelectElement;
  select.value = "agent";
  select.dispatchEvent(new Event("change"));
}

function submitDialogForm(): void {
  document
    .querySelector(".dialog-body form")
    ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

function fireKeydown(target: EventTarget, key: string, shiftKey = false): void {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
}

describe("main: control health and inventory, kept apart", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }
  function calls(command: string) { return invokeMock.mock.calls.filter(([name]) => name === command); }
  function notice() { return hostRow("h1").parentElement!.querySelector<HTMLElement>(".control-notice"); }
  /** The cases below test the repair BY HAND. Key and agent hosts repair
   * themselves (UX spec §5.3) and show no box while they do; the way by hand
   * is that of password hosts. */
  const PASSWORD_HOSTS: Partial<HostEntryLike> = { auth_kind: "password" };
  async function repairForm(): Promise<HTMLElement> {
    Array.from(notice()!.querySelectorAll("button")).find((button) => button.textContent === "Restore updates")!.click();
    await flush();
    return notice()!.querySelector<HTMLElement>(".control-repair-form")!;
  }
  function submitRepair(form: HTMLElement, password = "fresh-only") {
    const select = form.querySelector<HTMLSelectElement>("select[name=auth]")!;
    select.value = "password";
    select.dispatchEvent(new Event("change"));
    form.querySelector<HTMLInputElement>("input[name=password]")!.value = password;
    form.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  }

  it.each(["old legacy error", { code: "control_unavailable", message: "old structured error", control_generation: 0 }])(
    "ignores the rejection of an old list after the control changed, before the fresh answer (%j)", async (failure) => {
      await setupTwoHostsThreeSessions();
      expandHost("h1");
      const old = deferred<SessionListDto>();
      const current = deferred<SessionListDto>();
      const previous = invokeMock.getMockImplementation();
      let lists = 0;
      invokeMock.mockImplementation(((command: string, args: never) => {
        if (command === "list_sessions") return ++lists === 1 ? old.promise : current.promise;
        return previous?.(command, args) ?? Promise.resolve();
      }) as typeof invoke);
      hostActionButton("h1", "Reload sessions").click();
      await flush();
      emitControlState("r-h1", 1, "reconnecting");
      emitControlState("r-h1", 1, "ready");
      await flush();
      old.reject(failure);
      await flush();
      expect(document.querySelector(".session-list-notice")).toBeNull();
      expect(() => sessionButton("h1", "s1")).not.toThrow();
      current.resolve(sessionList(["s1", "new-current"]));
      await flush();
      expect(() => sessionButton("h1", "new-current")).not.toThrow();
      expect(hostIndicatorClass("h1")).toContain("ind-on");
    },
  );

  it.each(["create", "kill"] as const)("reads the list once more after a repair overtook the list that ends a %s", async (mutation) => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    const oldTail = deferred<SessionListDto>();
    const previous = invokeMock.getMockImplementation();
    let lists = 0;
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "list_sessions") return ++lists === 1 ? oldTail.promise : Promise.resolve(sessionList(["s2", "fresh"]));
      if (command === "create_session") return Promise.resolve("fresh");
      if (command === "kill_session") return Promise.resolve();
      return previous?.(command, args) ?? Promise.resolve();
    }) as typeof invoke);
    if (mutation === "create") {
      hostActionButton("h1", "New session").click();
      await flush();
      const panel = document.querySelector(".dialog-panel")!;
      panel.querySelector<HTMLInputElement>("input[name=sessionName]")!.value = "fresh";
      Array.from(panel.querySelectorAll("button")).find((button) => button.textContent === "Create session")!.click();
    } else {
      const row = () => sessionButton("h1", "s1").closest(".sb-session-row")!;
      row().querySelector<HTMLButtonElement>(".session-menu-btn")!.click();
      document.querySelector<HTMLButtonElement>(".session-kill-btn")!.click();
      row().querySelector<HTMLButtonElement>(".session-confirm-kill .host-confirm-btn-danger")!.click();
    }
    await flush();
    expect(lists).toBe(1);
    emitControlState("r-h1", 1, "reconnecting");
    emitControlState("r-h1", 1, "ready");
    await flush();
    expect(lists).toBe(2);
    expect(() => sessionButton("h1", "fresh")).toThrow();
    oldTail.resolve(sessionList(["s1", "obsolete"]));
    await flush();
    expect(lists).toBe(3);
    expect(() => sessionButton("h1", "fresh")).not.toThrow();
    expect(() => sessionButton("h1", "obsolete")).toThrow();
    expect(calls(`${mutation}_session`)).toHaveLength(1);
    expect(document.querySelector(".session-list-notice")).toBeNull();
  });

  it("reserves a repair only when the auth form is submitted, keeps the password method and heals only on ready", async () => {
    const password = "fresh-only";
    await setupTwoHostsThreeSessions(PASSWORD_HOSTS);
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    const previous = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "begin_control_repair") return Promise.resolve(1);
      if (command === "repair_control") return Promise.resolve();
      return previous?.(command, args) ?? Promise.resolve();
    }) as typeof invoke);
    emitControlState("r-h1", 0, "degraded", "control query stopped");
    const form = await repairForm();
    expect(calls("begin_control_repair")).toHaveLength(0);
    expect(document.getElementById("app")!.inert).not.toBe(true);
    expect(document.querySelector<HTMLElement>(".tile-lock")!.hidden).toBe(true);
    expect(tileTitles()).toContain("s1");
    const connects = calls("connect_host").length;
    submitRepair(form, password);
    await flush();
    expect(calls("begin_control_repair")).toEqual([["begin_control_repair", { hostId: "r-h1" }]]);
    expect(calls("repair_control")).toEqual([["repair_control", {
      hostId: "r-h1", controlGeneration: 1, auth: { key_path: null, passphrase: null, password },
    }]]);
    expect(notice()?.textContent).toContain("Reconnecting live updates…");
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    terminalHoisted.lostByKey.get("r-h1/s1")!();
    await flush();
    // The host is alive: the tile reattaches quietly (UX spec §5.5),
    // independent of the control repair.
    const tileQuiet = () => document.querySelector<HTMLElement>(".tile-quiet")!;
    expect(document.querySelector<HTMLElement>(".tile-lock")!.hidden).toBe(true);
    expect(tileQuiet().hidden).toBe(false);
    emitControlState("r-h1", 1, "ready");
    await flush();
    expect(notice()).toBeNull();
    expect(tileTitles()).toContain("s1");
    // The control's "ready" does not end the tile's reattach.
    expect(tileQuiet().hidden).toBe(false);
    expect(calls("connect_host")).toHaveLength(connects);
    expect(calls("disconnect_host")).toHaveLength(0);
  });

  // An empty password would reach the server as a real attempt (the backend
  // takes `Some("")` as the password method): the same guard as `connectHost`
  // and the first run. The form stays open and asks for the password.
  it("starts no repair when Password is chosen with an empty field, and asks for it in the form", async () => {
    await setupTwoHostsThreeSessions(PASSWORD_HOSTS);
    const previous = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "begin_control_repair") return Promise.resolve(1);
      if (command === "repair_control") return Promise.resolve();
      return previous?.(command, args) ?? Promise.resolve();
    }) as typeof invoke);
    emitControlState("r-h1", 0, "degraded");
    const form = await repairForm();
    submitRepair(form, "");
    await flush();
    expect(calls("begin_control_repair")).toHaveLength(0);
    expect(calls("repair_control")).toHaveLength(0);
    const field = notice()!.querySelector<HTMLInputElement>(".control-repair-form input[name=password]")!;
    const alert = notice()!.querySelector<HTMLElement>(".control-repair-form [role=alert]")!;
    expect(alert.textContent).toBe("Password required. Enter it above, then use 'Restore updates'.");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(field.getAttribute("aria-describedby")).toBe(alert.id);
    expect(document.activeElement).toBe(field);
    // With a password the same form goes through, and the field error is gone.
    submitRepair(form, "typed");
    await flush();
    expect(calls("repair_control")).toEqual([["repair_control", {
      hostId: "r-h1", controlGeneration: 1, auth: { key_path: null, passphrase: null, password: "typed" },
    }]]);
    expect(field.hasAttribute("aria-invalid")).toBe(false);
    expect(field.hasAttribute("aria-describedby")).toBe(false);
  });

  it("a cancel before the begin answer ends only its late reservation, not a new attempt", async () => {
    await setupTwoHostsThreeSessions(PASSWORD_HOSTS);
    const firstBegin = deferred<number>();
    const previous = invokeMock.getMockImplementation();
    let begins = 0;
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "begin_control_repair") return ++begins === 1 ? firstBegin.promise : Promise.resolve(2);
      if (command === "repair_control") return Promise.resolve();
      return previous?.(command, args) ?? Promise.resolve();
    }) as typeof invoke);
    emitControlState("r-h1", 0, "degraded");
    submitRepair(await repairForm(), "abandoned");
    await flush();
    Array.from(notice()!.querySelectorAll("button")).find((button) => button.textContent === "Cancel")!.click();
    submitRepair(await repairForm(), "new-password");
    await flush();
    emitControlState("r-h1", 2, "ready");
    firstBegin.resolve(1);
    await flush();
    expect(calls("repair_control")).toHaveLength(1);
    expect(calls("repair_control")[0][1]).toEqual({ hostId: "r-h1", controlGeneration: 2, auth: { key_path: null, passphrase: null, password: "new-password" } });
    expect(calls("cancel_control_repair")).toEqual([["cancel_control_repair", { hostId: "r-h1", controlGeneration: 1 }]]);
    expect(notice()).toBeNull();
  });

  it("takes fresh credentials after an early auth error and ignores the old IPC rejection", async () => {
    await setupTwoHostsThreeSessions(PASSWORD_HOSTS);
    const oldRepair = deferred<void>();
    const previous = invokeMock.getMockImplementation();
    let begins = 0;
    let repairs = 0;
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "begin_control_repair") return Promise.resolve(++begins);
      if (command === "repair_control") return ++repairs === 1 ? oldRepair.promise : Promise.resolve();
      return previous?.(command, args) ?? Promise.resolve();
    }) as typeof invoke);
    emitControlState("r-h1", 0, "degraded");
    submitRepair(await repairForm(), "first-password");
    await flush();
    emitControlState("r-h1", 1, "authentication_required", "first rejected");
    submitRepair(await repairForm(), "second-password");
    await flush();
    expect(calls("repair_control")).toHaveLength(2);
    emitControlState("r-h1", 2, "ready");
    oldRepair.reject({ code: "auth_rejected", message: "obsolete rejection" });
    await flush();
    expect(notice()).toBeNull();
    expect(hostRow("h1").parentElement!.textContent).not.toContain("obsolete rejection");
    expect(calls("cancel_control_repair")).toEqual([["cancel_control_repair", { hostId: "r-h1", controlGeneration: 1 }]]);
  });

  it("keeps a loss during connect_host and ignores late events of the discarded runtime ID", async () => {
    setupSavedHost();
    const connecting = deferred<string>();
    const previous = invokeMock.getMockImplementation();
    let connects = 0;
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "begin_connect") return Promise.resolve(connects === 0 ? "r-early" : "r-next");
      if (command === "connect_host") return ++connects === 1 ? connecting.promise : Promise.resolve("r-next");
      return previous?.(command, args) ?? Promise.resolve();
    }) as typeof invoke);
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    emitTransportLost("r-early");
    connecting.resolve("r-early");
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-fail");
    expect(calls("list_sessions")).toHaveLength(0);
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "r-early" });
    hostRetryButton("h1").click();
    await flush();
    emitTransportLost("r-early");
    emitControlState("r-early", 100, "degraded", "old runtime");
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(notice()).toBeNull();
  });

  it("a full host reconnect releases the old repair's ownership", async () => {
    await setupTwoHostsThreeSessions(PASSWORD_HOSTS);
    const oldRepair = deferred<void>();
    const previous = invokeMock.getMockImplementation();
    let repairs = 0;
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "begin_control_repair") return Promise.resolve(1);
      if (command === "repair_control") return ++repairs === 1 ? oldRepair.promise : Promise.resolve();
      if (command === "begin_connect" || command === "connect_host") return Promise.resolve("r-replacement");
      return previous?.(command, args) ?? Promise.resolve();
    }) as typeof invoke);
    emitControlState("r-h1", 0, "degraded");
    submitRepair(await repairForm());
    await flush();
    emitTransportLost("r-h1");
    // After the loss there is only "Retry" at first; the local check then
    // asks for the password without starting an attempt.
    expect(hostRow("h1").parentElement!.querySelector(".host-notice input")).toBeNull();
    hostRetryButton("h1").click();
    await flush();
    expect(calls("cancel_control_repair")).toHaveLength(0);
    hostRow("h1").parentElement!.querySelector<HTMLInputElement>(".host-notice input[name=password]")!.value = "host-password";
    hostRetryButton("h1").click();
    await flush();
    expect(calls("cancel_control_repair")).toEqual([["cancel_control_repair", { hostId: "r-h1", controlGeneration: 1 }]]);
    emitControlState("r-replacement", 0, "degraded");
    submitRepair(await repairForm(), "replacement-password");
    await flush();
    expect(calls("repair_control")).toHaveLength(2);
    expect(calls("repair_control")[1][1]).toEqual({ hostId: "r-replacement", controlGeneration: 1,
      auth: { key_path: null, passphrase: null, password: "replacement-password" } });
    emitControlState("r-replacement", 1, "ready");
    oldRepair.reject({ code: "connect_cancelled", message: "old runtime disconnected" });
    await flush();
    expect(notice()).toBeNull();
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(invokeMock).not.toHaveBeenCalledWith("cancel_control_repair", { hostId: "r-replacement", controlGeneration: 1 });
  });

  it.each(["transport", "control"] as const)("keeps early %s events until the first run's save hands the host over", async (kind) => {
    const saved = deferred<HostEntryLike>();
    invokeMock.mockImplementation((command: string) => {
      if (["list_hosts", "list_ssh_keys", "suggest_hosts"].includes(command)) return Promise.resolve([]);
      if (command === "begin_connect" || command === "connect_host") return Promise.resolve("r-first");
      if (command === "run_preflight") return Promise.resolve({ platform: "linux", platform_ok: true, tools_checked: true, tmux_version: "3.4", tmux_ok: true, has_base64: true, socket_dir_writable: true, blocking_problem: null });
      if (command === "add_host") return saved.promise;
      if (command === "list_sessions") return Promise.resolve(sessionList([]));
      return Promise.resolve();
    });
    main();
    await flush();
    const view = document.querySelector<HTMLElement>("#grid .host-form-view")!;
    fillHostForm(view, "10.0.0.1", "m", "22");
    chooseAgentAuth(view);
    view.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();
    Array.from(document.querySelectorAll<HTMLButtonElement>("#grid button")).find((button) => button.textContent === "Save host")!.click();
    await flush();
    if (kind === "transport") emitTransportLost("r-first");
    else emitControlState("r-first", 0, "degraded", "early control loss");
    saved.resolve(hostEntry());
    await flush();
    if (kind === "transport") {
      // The early loss has arrived: the agent host is not connected and
      // reconnects by itself (UX spec §5.4).
      expect(hostIndicatorClass("h1")).not.toContain("ind-on");
      expect(hostRow("h1").parentElement!.querySelector(".host-quiet")?.textContent).toBe("Reconnecting…");
      expect(calls("list_sessions")).toHaveLength(0);
    } else {
      expect(hostIndicatorClass("h1")).toContain("ind-on");
      // The early control loss has arrived: the agent host repairs it by
      // itself (UX spec §5.3) and shows only the quiet line, no box.
      expect(hostRow("h1").parentElement!.querySelector(".control-quiet")?.textContent).toBe("Reconnecting live updates…");
      expect(notice()).toBeNull();
    }
  });

  it.each(["transport", "control"] as const)("offers only Back once the first run has lost its %s connection: Check again asks on the same one", async (kind) => {
    invokeMock.mockImplementation((command: string) => {
      if (["list_hosts", "list_ssh_keys", "suggest_hosts"].includes(command)) return Promise.resolve([]);
      if (command === "begin_connect" || command === "connect_host") return Promise.resolve("r-first");
      if (command === "run_preflight") return Promise.reject("The SSH command failed (exec, channel closed).");
      return Promise.resolve();
    });
    main();
    await flush();
    const view = document.querySelector<HTMLElement>("#grid .host-form-view")!;
    fillHostForm(view, "10.0.0.1", "m", "22");
    chooseAgentAuth(view);
    view.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();
    const offered = () => Array.from(document.querySelectorAll<HTMLButtonElement>(".first-run-preflight-actions button"))
      .filter((button) => !button.hidden).map((button) => button.textContent);
    expect(offered()).toEqual(["Back", "Check again"]);

    if (kind === "transport") emitTransportLost("r-first");
    else emitControlState("r-first", 0, "degraded");
    document.querySelector<HTMLButtonElement>(".first-run-recheck")!.click();
    await flush();
    expect(offered()).toEqual(["Back"]);
    expect(document.activeElement?.textContent).toBe("Back");
    expect(document.querySelector(".first-run-preflight > p[role=alert]")!.textContent).toBe(
      "The connection to 10.0.0.1 was lost. Go back and connect again.",
    );
  });
});

describe("main: recovery and connection lifetime", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }

  function reconnectButton(): HTMLButtonElement {
    return document.querySelector<HTMLButtonElement>(".tile-lock-reconnect")!;
  }

  async function createNamed(name: string): Promise<void> {
    hostActionButton("h1", "New session").click();
    await flush();
    const panel = document.querySelector(".dialog-panel")!;
    panel.querySelector<HTMLInputElement>("input[name=sessionName]")!.value = name;
    Array.from(panel.querySelectorAll("button")).find((button) => button.textContent === "Create session")!.click();
    await flush();
  }

  async function killNamed(name: string): Promise<void> {
    const row = () => sessionButton("h1", name).closest(".sb-session-row")!;
    row().querySelector<HTMLButtonElement>(".session-menu-btn")!.click();
    document.querySelector<HTMLButtonElement>(".session-kill-btn")!.click();
    row().querySelector<HTMLButtonElement>(".session-confirm-kill .host-confirm-btn-danger")!.click();
    await flush();
  }

  async function disconnectOrRemove(action: "disconnect" | "remove"): Promise<void> {
    if (action === "disconnect") hostActionButton("h1", "Disconnect").click();
    else {
      hostMenuItem("h1", "Remove…").click();
      Array.from(document.querySelectorAll<HTMLButtonElement>(".host-confirm-remove button"))
        .find((button) => button.textContent === "Remove")!.click();
    }
    await flush();
  }

  it("rebuilds the host connection once from the locked terminal", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    const connect = deferred<string>();
    const previous = invokeMock.getMockImplementation();
    let failed = true;
    let connects = 0;
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "list_sessions" && failed) return Promise.reject("network down");
      if (command === "begin_connect") return Promise.resolve("r-new");
      if (command === "connect_host") {
        return ++connects === 1 ? Promise.reject({ code: "host_unreachable", message: "network down" }) : connect.promise;
      }
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);
    terminalHoisted.lostByKey.get("r-h1/s1")!();
    emitTransportLost("r-h1");
    await flush();
    // The agent host first reconnects by itself (UX spec §5.4). An attempt
    // by hand ends the series; when it fails, the lock strip shows.
    expect(hostRow("h1").parentElement!.querySelector(".host-quiet")).not.toBeNull();
    hostActionButton("h1", "Connect").click();
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-fail");
    expect(reconnectButton().closest<HTMLElement>(".tile-lock")!.hidden).toBe(false);
    invokeMock.mockClear();

    reconnectButton().click();
    reconnectButton().click();
    await flush();
    expect(invokeMock.mock.calls.filter(([command]) => command === "connect_host")).toHaveLength(1);
    expect(tileTitles()).toContain("s1");

    failed = false;
    // The base mock lists sessions only for r-h1 and r-h2. The new
    // connection needs new channels and a session list that matches them.
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "list_sessions") return Promise.resolve(sessionList(["s1", "s2"]));
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);
    connect.resolve("r-new");
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(terminalHoisted.lostByKey.has("r-new/s1")).toBe(true);
    expect(document.querySelector<HTMLElement>(".tile-lock")!.hidden).toBe(true);
  });

  it("with the host alive, reattaches only the terminal channel concerned", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    const oldLost = terminalHoisted.lostByKey.get("r-h1/s1")!;
    oldLost();
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    invokeMock.mockClear();
    reconnectButton().click();
    await flush();
    expect(invokeMock.mock.calls.filter(([command]) => command === "connect_host")).toHaveLength(0);
    expect(terminalHoisted.lostByKey.get("r-h1/s1")).not.toBe(oldLost);
    expect(document.querySelector<HTMLElement>(".tile-lock")!.hidden).toBe(true);
  });

  it.each(["password", "key"] as const)("a reconnect from the tile focuses the %s input it needs", async (kind) => {
    const entry = hostEntry({ auth_kind: kind, key_path: kind === "key" ? "C:/keys/id_ed25519" : null });
    let networkFailed = false;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([entry]);
      if (command === "begin_connect") return Promise.resolve(networkFailed ? "r-failed" : "r-h1");
      if (command === "connect_host") return networkFailed
        ? Promise.reject({ code: "auth_rejected", message: "Enter the key passphrase." })
        : Promise.resolve("r-h1");
      if (command === "list_sessions") return networkFailed ? Promise.reject("network down") : Promise.resolve(sessionList(["s1"]));
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    if (kind === "password") {
      document.querySelector<HTMLInputElement>(".host-notice input")!.value = "initial-secret";
      document.querySelector<HTMLButtonElement>(".host-notice button")!.click();
      await flush();
    }
    expandHost("h1");
    openViaSidebar("h1", "s1");
    networkFailed = true;
    terminalHoisted.lostByKey.get("r-h1/s1")!();
    emitTransportLost("r-h1");
    await flush();
    invokeMock.mockClear();
    reconnectButton().click();
    await flush();

    const input = document.querySelector<HTMLInputElement>(".host-notice input")!;
    expect(document.activeElement).toBe(input);
    expect(input.name).toBe(kind === "password" ? "password" : "passphrase");
    expect(document.querySelector(".host-notice")!.textContent).toContain(
      kind === "password" ? "Password required" : "Enter the key passphrase.",
    );
    if (kind === "password") {
      expect(invokeMock.mock.calls.filter(([command]) => command === "connect_host")).toHaveLength(0);
    }
  });

  it("does not let an old probe error overwrite a newer successful sign of life", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    const probe = deferred<SessionListDto>();
    const previous = invokeMock.getMockImplementation();
    let lists = 0;
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "list_sessions") return ++lists === 1 ? probe.promise : Promise.resolve(sessionList(["s1", "s2", "fresh"]));
      if (command === "create_session") return Promise.resolve("fresh");
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);
    terminalHoisted.lostByKey.get("r-h1/s1")!();
    await flush();
    expect(lists).toBe(1);
    await createNamed("fresh");
    expect(tileTitles()).toContain("fresh");
    probe.reject("obsolete probe failed");
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(tileTitles()).toContain("fresh");
  });

  it("counts a successful refresh as a sign of life, also during a mutation", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    const oldProbe = deferred<SessionListDto>();
    const create = deferred<string>();
    const previous = invokeMock.getMockImplementation();
    let lists = 0;
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "list_sessions") {
        if (++lists === 1) return oldProbe.promise;
        if (lists === 2) return Promise.resolve(sessionList(["s1", "s2", "uncommitted"]));
        return Promise.resolve(sessionList(["s1", "s2", "fresh"]));
      }
      if (command === "create_session") return create.promise;
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);
    terminalHoisted.lostByKey.get("r-h1/s1")!();
    await flush();
    await createNamed("fresh");
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    expect(lists).toBe(2);
    expect(() => sessionButton("h1", "uncommitted")).toThrow();

    oldProbe.reject("obsolete probe failed");
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    create.resolve("fresh");
    await flush();
    expect(tileTitles()).toContain("fresh");
    expect(() => sessionButton("h1", "fresh")).not.toThrow();
  });

  it("probes a new connection even while the probe of the old one still hangs", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    const oldProbe = deferred<SessionListDto>();
    const newProbe = deferred<SessionListDto>();
    const previous = invokeMock.getMockImplementation();
    let lists = 0;
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "list_sessions") {
        if (++lists === 1) return oldProbe.promise;
        if (lists === 2) return Promise.resolve(sessionList(["s1", "s2"]));
        return newProbe.promise;
      }
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);
    terminalHoisted.lostByKey.get("r-h1/s1")!();
    await flush();
    await disconnectOrRemove("disconnect");
    hostActionButton("h1", "Connect").click();
    await flush();
    openViaSidebar("h1", "s1");
    terminalHoisted.lostByKey.get("r-h1/s1")!();
    await flush();
    expect(lists).toBe(3);

    oldProbe.resolve(sessionList(["obsolete"]));
    await flush();
    // The `finally` of the old probe must not remove the running new probe
    // from the deduplication; another channel loss shares it.
    terminalHoisted.lostByKey.get("r-h1/s1")!();
    await flush();
    expect(lists).toBe(3);
    newProbe.reject("new connection failed");
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(hostRow("h1").parentElement!.textContent).toContain("new connection failed");
  });

  it.each(["success", "failure"] as const)("after a reconnect %s, keeps a focus set later on another host", async (outcome) => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    const connect = deferred<string>();
    const previous = invokeMock.getMockImplementation();
    let recovering = false;
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "list_sessions") return recovering ? Promise.resolve(sessionList(["s1", "s2"])) : Promise.reject("network down");
      if (command === "begin_connect") return Promise.resolve(recovering ? "r-new" : "r-rejected");
      if (command === "connect_host") {
        return recovering ? connect.promise : Promise.reject({ code: "auth_rejected", message: "h2 needs a password" });
      }
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);
    terminalHoisted.lostByKey.get("r-h1/s1")!();
    emitTransportLost("r-h1");
    await flush();
    hostActionButton("h2", "Disconnect").click();
    hostActionButton("h2", "Connect").click();
    await flush();
    recovering = true;
    reconnectButton().focus();
    reconnectButton().click();
    await flush();
    const otherInput = hostRow("h2").parentElement!.querySelector<HTMLInputElement>(".host-notice input")!;
    otherInput.focus();
    otherInput.value = "still typing";
    if (outcome === "success") connect.resolve("r-new");
    else connect.reject({ code: "auth_rejected", message: "h1 also needs a password" });
    await flush();

    const currentInput = hostRow("h2").parentElement!.querySelector<HTMLInputElement>(".host-notice input")!;
    expect(document.activeElement).toBe(currentInput);
    expect(currentInput.value).toBe("still typing");
    expect(terminalHoisted.focusCountByKey.get("r-new/s1") ?? 0).toBe(0);
  });

  it.each(["disconnect", "remove"] as const)("ignores the list answer of a create after %s", async (action) => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    const list = deferred<SessionListDto>();
    const previous = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "create_session") return Promise.resolve("new-session");
      if (command === "list_sessions") return list.promise;
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);
    await createNamed("new-session");
    expect(invokeMock.mock.calls.some(([command]) => command === "create_session")).toBe(true);
    await disconnectOrRemove(action);
    list.resolve(sessionList(["s1", "s2", "new-session"]));
    await flush();
    expect(tileTitles()).not.toContain("new-session");
    expect(document.querySelectorAll('.tile:not(.tile-empty)')).toHaveLength(0);
    if (action === "disconnect") expect(() => sessionButton("h1", "new-session")).toThrow();
  });

  it("requests no list after an outdated create success", async () => {
    await setupTwoHostsThreeSessions();
    const create = deferred<string>();
    const previous = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "create_session") return create.promise;
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);
    await createNamed("late");
    await disconnectOrRemove("remove");
    invokeMock.mockClear();
    create.resolve("late");
    await flush();
    expect(invokeMock.mock.calls.filter(([command]) => command === "list_sessions")).toHaveLength(0);
    expect(document.querySelectorAll('.tile:not(.tile-empty)')).toHaveLength(0);
  });

  it.each(["refresh", "create", "kill"] as const)("does not let an old %s list overwrite a new connection", async (action) => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    const oldList = deferred<SessionListDto>();
    const freshList = deferred<SessionListDto>();
    const previous = invokeMock.getMockImplementation();
    let lists = 0;
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "list_sessions") return ++lists === 1 ? oldList.promise : freshList.promise;
      if (command === "create_session") return Promise.resolve("old-created");
      if (command === "kill_session") return Promise.resolve(undefined);
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);
    if (action === "refresh") { hostActionButton("h1", "Reload sessions").click(); await flush(); }
    if (action === "create") await createNamed("old-created");
    if (action === "kill") await killNamed("s1");
    expect(lists).toBe(1);
    await disconnectOrRemove("disconnect");
    hostActionButton("h1", "Connect").click();
    await flush();
    expect(lists).toBe(2);
    // The old answer first on purpose: without the generation guard it
    // would also raise the version counter and make the fresh list look
    // outdated.
    oldList.resolve(sessionList(["old-created"]));
    await flush();
    freshList.resolve(sessionList(["fresh"]));
    await flush();
    expect(() => sessionButton("h1", "fresh")).not.toThrow();
    expect(() => sessionButton("h1", "old-created")).toThrow();
    expect(tileTitles()).not.toContain("old-created");
  });

  it.each(["create", "kill"] as const)("shows no outdated %s error after the host was removed", async (action) => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    const mutation = deferred<string>();
    const previous = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === `${action}_session`) return mutation.promise;
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);
    if (action === "create") await createNamed("late");
    else await killNamed("s1");
    await disconnectOrRemove("remove");
    mutation.reject("obsolete operation failed");
    await flush();
    expect(globalErrorText()).not.toContain("obsolete operation failed");
    expect(document.querySelectorAll('.tile:not(.tile-empty)')).toHaveLength(0);
  });

  it("after a reconnect, new mutations do not wait for the old connection", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    const oldCreate = deferred<string>();
    const previous = invokeMock.getMockImplementation();
    let creates = 0;
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "create_session") return ++creates === 1 ? oldCreate.promise : Promise.resolve("fresh");
      if (command === "list_sessions") return Promise.resolve(sessionList(creates >= 2 ? ["s1", "s2", "fresh"] : ["s1", "s2"]));
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);
    await createNamed("old-pending");
    // Waits behind the first create and must not start after the reconnect
    // either. The new request belongs to the new generation.
    await createNamed("old-queued");
    expect(creates).toBe(1);
    await disconnectOrRemove("disconnect");
    hostActionButton("h1", "Connect").click();
    await flush();
    await createNamed("fresh");
    expect(creates).toBe(2);
    expect(tileTitles()).toContain("fresh");

    oldCreate.resolve("old-pending");
    await flush();
    expect(creates).toBe(2);
    expect(tileTitles()).toContain("fresh");
    expect(tileTitles()).not.toContain("old-pending");
  });

  it("orders competing create and kill requests with their lists and drops refreshes in between", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    const createList = deferred<SessionListDto>();
    const previous = invokeMock.getMockImplementation();
    let lists = 0;
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "create_session") return Promise.resolve("new-session");
      if (command === "kill_session") return Promise.resolve(undefined);
      if (command === "list_sessions") {
        if (++lists === 1) return createList.promise;
        // A refresh requested by hand still sees the old state.
        if (lists === 2) return Promise.resolve(sessionList(["s1", "s2"]));
        return Promise.resolve(sessionList(["s2", "new-session"]));
      }
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);
    await createNamed("new-session");
    await killNamed("s1");
    expect(invokeMock.mock.calls.filter(([command]) => command === "kill_session")).toHaveLength(0);
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    createList.resolve(sessionList(["s1", "s2", "new-session"]));
    await flush();
    expect(invokeMock.mock.calls.filter(([command]) => command === "kill_session")).toHaveLength(1);
    expect(tileTitles()).toContain("new-session");
    expect(() => sessionButton("h1", "new-session")).not.toThrow();
    expect(() => sessionButton("h1", "s1")).toThrow();
  });
});

describe("main: atomic host persistence", () => {
  const dialogRoot = () => document.getElementById("dialog-root")!;
  it("returns focus to the saved host when a failed edit is cancelled", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "update_host") return Promise.reject("cannot replace settings");
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    hostMenuItem("h1", "Edit…").click();
    await flush();
    const view = dialogHostFormView();
    fillHostForm(view, "10.0.0.2", "m", "22");
    chooseAgentAuth(view);
    submitDialogForm();
    await flush();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(dialogRoot().childElementCount).toBe(0);
    // "Save" saves first (UX spec §7.7): a failed save does not rebuild the
    // sidebar, so the `⋯` button that opened the dialog is still there, and
    // the focus goes back to it. The host's row is only the fallback when the
    // button is gone.
    expect(document.activeElement).toBe(hostMenuButton("h1"));
  });

  it.each(["success", "failure"])("keeps pending edit focus inside its active controls and ignores late %s for a replacement dialog", async (outcome) => {
    let resolveUpdate!: (entry: HostEntryLike) => void;
    let rejectUpdate!: (error: string) => void;
    const pendingUpdate = new Promise<HostEntryLike>((resolve, reject) => { resolveUpdate = resolve; rejectUpdate = reject; });
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "suggest_hosts") return Promise.resolve([]);
      if (command === "update_host") return pendingUpdate;
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    hostMenuItem("h1", "Edit…").click();
    await flush();
    const view = dialogHostFormView();
    fillHostForm(view, "10.0.0.2", "m", "22");
    chooseAgentAuth(view);
    submitDialogForm();
    const panel = dialogRoot().querySelector<HTMLElement>(".dialog-panel")!;
    const close = panel.querySelector<HTMLButtonElement>(".dialog-close-btn")!;
    expect(focusableElements(panel)).toEqual([close]);
    close.focus();
    close.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(close);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    // While saving, nothing is disconnected and nothing redrawn: the focus
    // goes back to the `⋯` button that opened the dialog.
    expect(document.activeElement).toBe(hostMenuButton("h1"));
    document.querySelector<HTMLButtonElement>("#sidebar .sb-btn")!.click();
    await flush();
    const replacement = dialogRoot().firstElementChild;
    expect(replacement).not.toBeNull();
    expect(replacement).not.toBe(panel);
    if (outcome === "success") resolveUpdate(hostEntry({ hostname: "10.0.0.2" }));
    else rejectUpdate("late save failure");
    await flush();
    expect(dialogRoot().firstElementChild).toBe(replacement);
    expect(hostIndicatorClass("h1")).toContain("ind-off");
  });

  it("keeps the saved host and edit draft after a failed update, then retries with the same ID", async () => {
    const entry = hostEntry();
    let listHostsCalls = 0;
    let updates = 0;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") {
        listHostsCalls++;
        return listHostsCalls === 1 ? Promise.resolve([entry]) : Promise.reject("read failed");
      }
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "update_host") {
        return ++updates === 1 ? Promise.reject("disk full") : Promise.resolve(hostEntry({ hostname: "10.0.0.2" }));
      }
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    hostMenuItem("h1", "Edit…").click();
    await flush();

    const view = dialogHostFormView();
    fillHostForm(view, "10.0.0.2", "m", "22");
    chooseAgentAuth(view);
    submitDialogForm();
    await flush();

    expect(dialogRoot().textContent).toContain("disk full");
    expect(dialogHostFormView().querySelector<HTMLInputElement>('input[name="hostname"]')!.value).toBe("10.0.0.2");
    expect(hostRow("h1").dataset.hostId).toBe("s1");
    expect(hostIndicatorClass("h1")).toContain("ind-off");
    expect(listHostsCalls).toBe(1);
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "remove_host" || cmd === "add_host")).toBe(false);

    submitDialogForm();
    await flush();
    expect(dialogRoot().childElementCount).toBe(0);
    expect(hostRow("h1").dataset.hostId).toBe("s1");
    hostMenuItem("h1", "Edit…").click();
    await flush();
    expect(dialogHostFormView().querySelector<HTMLInputElement>('input[name="hostname"]')!.value).toBe("10.0.0.2");
    expect(updates).toBe(2);
  });

  it("keeps a disconnected row on failed removal, blocks overlapping actions, and permits retry", async () => {
    let rejectRemove!: (error: string) => void;
    const pendingRemove = new Promise<void>((_resolve, reject) => { rejectRemove = reject; });
    let removes = 0;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") return Promise.resolve("r1");
      if (command === "list_sessions") return Promise.resolve(sessionList(["s1"]));
      if (command === "remove_host") return ++removes === 1 ? pendingRemove : Promise.resolve();
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    expect(tileTitles()).toContain("s1");

    hostMenuItem("h1", "Remove…").click();
    document.querySelector<HTMLButtonElement>(".host-confirm-btn-danger")!.click();
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-off");
    expect(tileTitles()).not.toContain("s1");
    hostActionButton("h1", "Connect").click();
    hostMenuItem("h1", "Edit…").click();
    expect(dialogRoot().childElementCount).toBe(0);
    hostMenuItem("h1", "Remove…").click();
    document.querySelector<HTMLButtonElement>(".host-confirm-btn-danger")!.click();
    expect(removes).toBe(1);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "connect_host")).toHaveLength(1);

    rejectRemove("read-only settings");
    await flush();
    // The backend's reason is in the sentence: without it nobody would know
    // why.
    expect(document.querySelector(".global-error-banner > span")?.textContent).toBe(
      "Could not remove 'h1': read-only settings. The saved host was kept and is disconnected.",
    );
    expect(hostIndicatorClass("h1")).toContain("ind-off");
    expect(tileTitles()).not.toContain("s1");
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "r1" });
    hostMenuItem("h1", "Remove…").click();
    document.querySelector<HTMLButtonElement>(".host-confirm-btn-danger")!.click();
    await flush();
    expect(document.querySelectorAll("#sidebar .row-host")).toHaveLength(0);
    expect((document.activeElement as HTMLElement).classList.contains("sb-btn")).toBe(true);
  });

  // `add_host` has written settings.toml by then; without this the host would
  // not show up before the next start.
  it.each([
    ["with other hosts", [hostEntry()]],
    ["as the first host", []],
  ])("shows a host as saved and disconnected when 'Add host' is closed while add_host is in flight (%s)", async (_case, existing) => {
    let resolveAdd!: (entry: HostEntryLike) => void;
    const pendingAdd = new Promise<HostEntryLike>((resolve) => { resolveAdd = resolve; });
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve(existing);
      if (command === "suggest_hosts") return Promise.resolve([]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve("r2");
      if (command === "connect_host") return Promise.resolve("r2");
      if (command === "run_preflight") {
        return Promise.resolve({ platform: "linux", platform_ok: true, tools_checked: true, tmux_version: "3.4", tmux_ok: true, has_base64: true, socket_dir_writable: true, blocking_problem: null });
      }
      if (command === "add_host") return pendingAdd;
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    document.querySelector<HTMLButtonElement>("#sidebar .sb-btn")!.click();
    await flush();
    const view = dialogHostFormView();
    fillHostForm(view, "10.0.0.2", "m", "22");
    chooseAgentAuth(view);
    submitDialogForm();
    await flush();
    Array.from(dialogRoot().querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Save host")!.click();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(dialogRoot().childElementCount).toBe(0);
    // The view released its connection when it was disposed.
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "r2" });

    resolveAdd(hostEntry({ id: "s2", label: "h2", hostname: "10.0.0.2" }));
    await flush();

    expect(hostRow("h2").dataset.hostId).toBe("s2");
    expect(hostIndicatorClass("h2")).toContain("ind-off");
    expect(invokeMock.mock.calls.some(([command]) => command === "list_sessions")).toBe(false);
    // As after a restart with a saved host: the grid, not the first-run view.
    expect(document.querySelector("#grid .first-run-view")).toBeNull();
    expect(document.querySelector("#grid .tile-grid-view")).not.toBeNull();
  });

  it("rejects a late connect after failed removal even when a new connect has started", async () => {
    let resolveOld!: (id: string) => void;
    const oldConnect = new Promise<string>((resolve) => { resolveOld = resolve; });
    let connects = 0;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "begin_connect") return Promise.resolve(connects === 0 ? "old-runtime" : "new-runtime");
      if (command === "connect_host") return ++connects === 1 ? oldConnect : Promise.resolve("new-runtime");
      if (command === "list_sessions") return Promise.resolve(sessionList([]));
      if (command === "remove_host") return Promise.reject("cannot replace settings");
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    hostMenuItem("h1", "Remove…").click();
    document.querySelector<HTMLButtonElement>(".host-confirm-btn-danger")!.click();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    resolveOld("old-runtime");
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "old-runtime" });
    expect(invokeMock).not.toHaveBeenCalledWith("disconnect_host", { hostId: "new-runtime" });
    expect(hostIndicatorClass("h1")).toContain("ind-on");
  });
});

describe("main: Disconnect while connecting", () => {
  it("does not jump back to 'connected' without a word and closes the connection that comes about after all", async () => {
    const entry = hostEntry();
    let resolveConnect!: (id: string) => void;
    const connectPromise = new Promise<string>((resolve) => {
      resolveConnect = resolve;
    });

    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([entry]);
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") return connectPromise;
      if (command === "disconnect_host") return Promise.resolve(undefined);
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    hostActionButton("h1", "Connect").click();
    await flush();

    expect(hostIndicatorClass("h1")).toContain("ind-connecting");

    // While `connect_host` is still pending: "Disconnect" (the same toggle
    // button shows this text now, see `sidebar.ts::buildConnectToggle`).
    hostActionButton("h1", "Disconnect").click();
    await flush();

    expect(hostIndicatorClass("h1")).toContain("ind-off");
    // Cancel reaches the reserved runtime before connect has returned.
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "r1" });
    expect(invokeMock).not.toHaveBeenCalledWith("disconnect_host", { hostId: "s1" });

    // `connect_host` resolves after all.
    resolveConnect("r1");
    await flush();

    // The state stays disconnected: no jump back to "connected".
    expect(hostIndicatorClass("h1")).toContain("ind-off");
    // The connection that has come about meanwhile is closed at once, WITH
    // the real runtime ID: no leak in the backend. The cancel above has
    // already sent this call, so this assertion cannot tell the close after
    // the resolve from it.
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "r1" });
  });
});

// A cancel has to mark the ATTEMPT, not the HOST. A mark per host would be
// cleared by the next attempt B on the same host, and a cancelled attempt A
// that resolves later would count as valid without `disconnect_host` ever
// reaching its runtime ID. So each attempt gets its own generation
// (`connectGenerationByHostId` in main.ts). Both tests run exactly this
// sequence (Connect A, Disconnect while A hangs, Connect B), once with A
// resolving before B and once the other way round: in BOTH cases
// `disconnect_host` goes to A's runtime ID, and B ends up connected.
describe("main: each connect attempt has its own generation, and an outdated one is closed", () => {
  function setupOverlappingAttempts(): {
    resolveA: (id: string) => void;
    resolveB: (id: string) => void;
  } {
    const entry = hostEntry();
    let resolveA!: (id: string) => void;
    let resolveB!: (id: string) => void;
    const promiseA = new Promise<string>((resolve) => {
      resolveA = resolve;
    });
    const promiseB = new Promise<string>((resolve) => {
      resolveB = resolve;
    });
    let connectCalls = 0;

    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([entry]);
      if (command === "begin_connect") return Promise.resolve(connectCalls === 0 ? "runtime-a" : "runtime-b");
      if (command === "connect_host") {
        connectCalls++;
        return connectCalls === 1 ? promiseA : promiseB;
      }
      if (command === "disconnect_host") return Promise.resolve(undefined);
      if (command === "list_sessions") return Promise.resolve(sessionList([]));
      return Promise.resolve(undefined);
    });

    return { resolveA, resolveB };
  }

  async function driveConnectDisconnectConnect(): Promise<{
    resolveA: (id: string) => void;
    resolveB: (id: string) => void;
  }> {
    const { resolveA, resolveB } = setupOverlappingAttempts();

    main();
    await flush();

    hostActionButton("h1", "Connect").click(); // attempt A
    await flush();
    hostActionButton("h1", "Disconnect").click(); // cancel while A hangs
    await flush();
    hostActionButton("h1", "Connect").click(); // attempt B on the same host
    await flush();

    return { resolveA, resolveB };
  }

  it("closes A's connection through its runtime ID when A resolves BEFORE B", async () => {
    const { resolveA, resolveB } = await driveConnectDisconnectConnect();

    resolveA("runtime-a");
    await flush();

    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "runtime-a" });
    // B still hangs: the host still shows "connecting", not "failed" or
    // "disconnected" because of A's outdated result.
    expect(hostIndicatorClass("h1")).toContain("ind-connecting");

    resolveB("runtime-b");
    await flush();

    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(invokeMock).not.toHaveBeenCalledWith("disconnect_host", { hostId: "runtime-b" });
  });

  it("closes A's connection through its runtime ID also when B resolves BEFORE A", async () => {
    const { resolveA, resolveB } = await driveConnectDisconnectConnect();

    resolveB("runtime-b");
    await flush();

    expect(hostIndicatorClass("h1")).toContain("ind-on");

    resolveA("runtime-a");
    await flush();

    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "runtime-a" });
    // B stays connected: A's late, outdated result must not overwrite B's
    // state, which is already valid.
    expect(hostIndicatorClass("h1")).toContain("ind-on");
  });
});

describe("main: 'New session' depends on the host state", () => {
  // The refusal is AT the button, not behind it: `sidebar.ts`
  // (`buildNewSessionButton`) disables "New session" while the host is not
  // connected. So the test checks that nothing happens at all. The guard in
  // `onNewSession` (main.ts) stays: `Ctrl+Shift+N` does not come through the
  // button, and the connection can drop between opening and submitting the
  // dialog.
  it("does not offer the session dialog for a host that is not connected", async () => {
    const entry = hostEntry();
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([entry]);
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    expect(hostRow("h1").closest(".sb-host-block")!.querySelector('[aria-label="New session"]')).toBeNull();

    expect(document.querySelector(".dialog-panel")).toBeNull();
    expect(document.querySelector<HTMLElement>(".global-error-banner")?.hidden).toBe(true);
  });
});

describe("main: shared dialog shell (UI v2 spec §11.1)", () => {
  it("has a close cross with an icon; the session dialog is wide, the 'Add host' dialog is not", async () => {
    const entry = hostEntry(); // label "h1"
    invokeMock.mockImplementation((command: string, rawArgs?: unknown) => {
      const args = rawArgs as Record<string, unknown> | undefined;
      if (command === "list_hosts") return Promise.resolve([entry]);
      if (command === "list_ssh_keys" || command === "suggest_hosts") return Promise.resolve([]);
      if (command === "list_sessions") return Promise.resolve(sessionList([]));
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") return Promise.resolve("r1");
      // The session dialog embeds the directory tree, which calls
      // `list_directories` when it opens. An `undefined` answer would make the
      // tree throw on `dto.path`; see the fuller reason at the same line in
      // `setupTwoHostsThreeSessions` further down.
      if (command === "list_directories") {
        return Promise.resolve({ path: (args?.path as string) || "/tmp", entries: [] });
      }
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    document.querySelector<HTMLButtonElement>(".sb-btn")!.click(); // Add host
    await flush();
    const close = document.querySelector<HTMLButtonElement>(".dialog-close-btn")!;
    expect(close.getAttribute("aria-label")).toBe("Close");
    expect(close.querySelector("svg[aria-hidden='true']")).not.toBeNull();
    expect(document.querySelector(".dialog-panel")!.classList.contains("dialog-panel--wide")).toBe(false);
    close.click();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    hostActionButton("h1", "New session").click();
    await flush();
    expect(document.querySelector(".dialog-panel .dialog-head h2")?.textContent).toContain("New session");
    expect(document.querySelector(".dialog-panel")!.classList.contains("dialog-panel--wide")).toBe(true);
    expect(document.querySelector(".dialog-panel")!.classList.contains("dialog-panel--large")).toBe(false);
  });
});

describe("main: focus trap in the dialog overlay", () => {
  it("traps Tab and Shift+Tab in the dialog, closes on Escape at the document, makes #app inert and returns the focus on close", async () => {
    const entry = hostEntry();
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([entry]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    // The menu entry opens the dialog, and it FIRST gives the focus back to
    // the `⋯` button and only then acts (`sidebar.ts::buildMenuItem`). So the
    // element that `openDialog` remembers as its return target is that
    // button.
    const opener = hostMenuButton("h1");
    opener.focus();
    hostMenuItem("h1", "Edit…").click();
    await flush();

    const panel = document.querySelector<HTMLElement>(".dialog-panel");
    expect(panel).not.toBeNull();
    const closeButton = document.querySelector<HTMLButtonElement>(".dialog-close-btn")!;

    // On opening, the focus moves to the first control (the close button:
    // the head comes before the body).
    expect(document.activeElement).toBe(closeButton);
    // #app is really inert, not only claimed to be (aria-modal).
    expect(document.getElementById("app")!.inert).toBe(true);

    const focusables = Array.from(
      panel!.querySelectorAll<HTMLElement>("button, input, select"),
    );
    const lastFocusable = focusables[focusables.length - 1];
    expect(lastFocusable).not.toBe(closeButton);

    // Tab on the last element wraps around to the first.
    lastFocusable.focus();
    fireKeydown(document, "Tab");
    expect(document.activeElement).toBe(closeButton);

    // Shift+Tab on the first element wraps around to the last.
    fireKeydown(document, "Tab", true);
    expect(document.activeElement).toBe(lastFocusable);

    // Escape is listened for on the document, not on the panel, so it works
    // wherever the focus is INSIDE the dialog.
    fireKeydown(document, "Escape");

    expect(document.querySelector(".dialog-panel")).toBeNull();
    expect(document.getElementById("app")!.inert).toBe(false);
    // The focus returns to the element that opened the dialog.
    expect(document.activeElement).toBe(opener);
  });
});

// An inert `#dialog-root` alone only takes the overlay layer out of reach, not
// `#app` (the sidebar). While a TOFU prompt is open, the WHOLE app behind it
// must be out of reach for the keyboard and assistive technology; otherwise
// the sidebar stays reachable with Tab, up to "Remove…". So the prompt's
// `onOpenChange` (`setHostKeyPromptOpen` in `views/dialog.ts`) makes `#app`
// inert too, in such a way that neither the prompt nor a generic overlay open
// at the same time can release it alone: only when BOTH are closed.
describe("main: a TOFU prompt makes #app inert too, not only #dialog-root", () => {
  it("makes #app inert as soon as a TOFU prompt arrives, also without an open generic overlay, and releases it on Reject", async () => {
    const entry = hostEntry();
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([entry]);
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    // Before any prompt or overlay nothing sets `#app`'s `inert`, and jsdom
    // does not implement `inert`, so a fresh node gives `undefined`, not
    // `false`. The check proper starts here, with the first TOFU prompt.
    emitHostKeyRequest(hostKeyRequest());
    await flush();
    expect(document.getElementById("app")!.inert).toBe(true);

    const rejectButton = Array.from(
      document.getElementById("host-key-prompt-root")!.querySelectorAll("button"),
    ).find((b) => b.textContent === "Reject")!;
    rejectButton.click();
    await flush();

    expect(document.getElementById("app")!.inert).toBe(false);
  });

  it("keeps #app inert when a generic overlay open at the same time closes during a TOFU prompt, and releases it only once the prompt is answered too", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "suggest_hosts") return Promise.resolve([]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      // `connect_host` never resolves: it models the wait in
      // `TofuPolicy::decide`.
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") return new Promise<string>(() => {});
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    document.querySelector<HTMLButtonElement>(".sb-btn")!.click(); // "+ Add host"
    await flush();
    const view = document.querySelector<HTMLElement>(".dialog-body .host-form-view")!;
    (view.querySelector("input[name=hostname]") as HTMLInputElement).value = "192.0.2.10";
    (view.querySelector("input[name=user]") as HTMLInputElement).value = "m";
    (view.querySelector("input[name=port]") as HTMLInputElement).value = "22";
    const select = view.querySelector("select[name=auth]") as HTMLSelectElement;
    select.value = "agent";
    select.dispatchEvent(new Event("change"));
    document
      .querySelector(".dialog-body form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();

    // The generic overlay ("Add host") is open, and #app is inert already.
    // Both queries are limited to `#dialog-root`: the TOFU prompt shares the
    // dialog shell's classes (UI v2 spec §11.1) and carries `.dialog-panel`
    // next to `.host-key-prompt`, so a query over the whole document would
    // find the prompt here and claim the generic overlay was still open.
    expect(document.getElementById("dialog-root")!.querySelector(".dialog-panel")).not.toBeNull();
    expect(document.getElementById("app")!.inert).toBe(true);

    emitHostKeyRequest(hostKeyRequest({ request_id: 9 }));
    await flush();
    expect(document.getElementById("app")!.inert).toBe(true);

    // The generic overlay closes (here through its close button) WHILE the
    // TOFU prompt is still open: #app must still NOT be released.
    document.querySelector<HTMLButtonElement>(".dialog-close-btn")!.click();
    await flush();
    expect(document.getElementById("dialog-root")!.querySelector(".dialog-panel")).toBeNull();
    expect(document.getElementById("app")!.inert).toBe(true);

    // Only rejecting the prompt releases #app, now that no generic dialog is
    // open either.
    const rejectButton = Array.from(
      document.getElementById("host-key-prompt-root")!.querySelectorAll("button"),
    ).find((b) => b.textContent === "Reject")!;
    rejectButton.click();
    await flush();

    expect(document.getElementById("app")!.inert).toBe(false);
  });

  // The key listeners count the prompt as an open dialog; otherwise Escape
  // and the chords would still act behind its scrim.
  it("during the prompt, neither Escape nor Ctrl+Shift+P or N acts behind it", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    openViaSidebar("h1", "s2");
    chord("m");
    expect(maximizedTileTitle()).toBe("s2");

    emitHostKeyRequest(hostKeyRequest());
    await flush();
    expect(document.querySelector(".host-key-prompt")).not.toBeNull();

    escape();
    expect(maximizedTileTitle()).toBe("s2");
    chord("p");
    chord("n");
    await flush();
    expect(document.getElementById("dialog-root")!.childElementCount).toBe(0);

    // Once the prompt is answered, Escape applies to the tile again.
    Array.from(document.getElementById("host-key-prompt-root")!.querySelectorAll("button"))
      .find((b) => b.textContent === "Reject")!
      .click();
    await flush();
    escape();
    expect(maximizedTileTitle()).toBeUndefined();
  });
});

// The TOFU prompt has to win over an open dialog overlay. With the same
// stacking level the document order decides, and `#dialog-root` comes later
// in index.html: the overlay's scrim would swallow every click, and its focus
// trap (`onDialogKeydown` in `views/dialog.ts`) would pull the focus back into
// `.dialog-panel`. The fingerprint would be rendered but neither visible nor
// usable. The backend holds the handshake meanwhile (`TofuPolicy::decide`;
// running out of `HOST_KEY_PROMPT_TIMEOUT`, 60 s, counts as a rejection), so
// the attempt would fail after a minute.
//
// The FIRST host goes through `showFirstRunInGrid`, where `#dialog-root` is
// empty and the prompt works anyway. Only from the second host on does "Add
// host" run in the overlay, and that is what these tests run: a saved host,
// then "+ Add host".
describe("main: the TOFU prompt wins over the dialog overlay", () => {
  /** The path up to just before the prompt: a saved host exists, then the
   * sidebar's "+ Add host", fill in the form, submit. `connect_host` NEVER
   * resolves: that models the wait in `TofuPolicy::decide`, which holds the
   * handshake while the prompt is open. */
  async function openAddHostAndSubmit(): Promise<void> {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "suggest_hosts") return Promise.resolve([]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") return new Promise<string>(() => {});
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    document.querySelector<HTMLButtonElement>(".sb-btn")!.click(); // "+ Add host"
    await flush();

    const view = dialogHostFormView();
    fillHostForm(view, "192.0.2.10", "m", "22");
    chooseAgentAuth(view);
    submitDialogForm();
    await flush();
  }

  function promptRoot(): HTMLElement {
    return document.getElementById("host-key-prompt-root")!;
  }

  function dialogRoot(): HTMLElement {
    return document.getElementById("dialog-root")!;
  }

  function promptButton(text: string): HTMLButtonElement {
    const btn = Array.from(promptRoot().querySelectorAll("button")).find(
      (b) => b.textContent === text,
    );
    if (!btn) throw new Error(`host-key prompt button not found: ${text}`);
    return btn;
  }

  it("shows the fingerprint, makes the overlay inert and no longer lets the focus be pulled out of the prompt", async () => {
    await openAddHostAndSubmit();

    // Precondition: the overlay is open and its focus trap armed. Without
    // that, everything below would test a case that does not exist.
    expect(dialogRoot().querySelector(".dialog-panel")).not.toBeNull();
    expect(dialogRoot().inert).toBe(false);
    expect(promptRoot().childElementCount).toBe(0);

    emitHostKeyRequest(hostKeyRequest());

    // 1. The fingerprint is really there: what users cannot see, they cannot
    //    decide.
    expect(
      promptRoot().querySelector(".host-key-prompt-fingerprint-value")?.textContent,
    ).toBe(SAMPLE_FINGERPRINT);
    // 2. The overlay is NOT closed (it carries the running `connect_host` and
    //    the input, see `hostKeyPromptOpen` in `views/dialog.ts`) ...
    expect(dialogRoot().querySelector(".dialog-panel")).not.toBeNull();
    // 3. ... but it is inert: no click, no tab stop, gone for assistive
    //    technology.
    expect(dialogRoot().inert).toBe(true);
    // 4. The focus is IN the prompt.
    expect(promptRoot().contains(document.activeElement)).toBe(true);

    // 5. Tab and Shift+Tab do not pull it back into the overlay's focus
    //    trap: the trap is the second barrier in front of the prompt, and a
    //    z-index alone does not remove it.
    fireKeydown(document, "Tab");
    expect(promptRoot().contains(document.activeElement)).toBe(true);
    fireKeydown(document, "Tab", true);
    expect(promptRoot().contains(document.activeElement)).toBe(true);

    // 6. Escape does NOT close the overlay meanwhile: that would throw away
    //    the connection that is being decided on.
    fireKeydown(document, "Escape");
    expect(dialogRoot().querySelector(".dialog-panel")).not.toBeNull();
  });

  it("answers the prompt by click and then releases the overlay again", async () => {
    await openAddHostAndSubmit();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    emitHostKeyRequest(hostKeyRequest({ request_id: 7 }));
    // "Trust and continue" is locked briefly when a question appears.
    vi.advanceTimersByTime(TRUST_DELAY_MS);
    vi.useRealTimers();

    // The click reaches the prompt, not a scrim over it: the mouse half of
    // the same stacking problem.
    promptButton("Trust and continue").click();
    await flush();

    expect(invokeMock).toHaveBeenCalledWith("respond_host_key", { requestId: 7, accept: true });
    expect(promptRoot().childElementCount).toBe(0);
    // The overlay is usable again; otherwise the prompt would only have led
    // from one dead end into the next.
    expect(dialogRoot().inert).toBe(false);
    expect(dialogRoot().querySelector(".dialog-panel")).not.toBeNull();
  });
});

/** Fills in the edit form of the open overlay and submits it. */
function submitEditForm(hostname: string): void {
  const view = dialogHostFormView();
  fillHostForm(view, hostname, "m", "22");
  chooseAgentAuth(view);
  submitDialogForm();
}

// An edit of a host that is still connecting. The backend knows the attempt
// only by its runtime ID; under the settings.toml ID it has no connection,
// and `disconnect_host_impl` answers `Ok(())` for an unknown ID without doing
// anything. If the edit only disconnected by `host.id`, the attempt would go
// on and succeed, and its russh session would run with keepalive until the
// program ends, out of reach of every view. So the edit ends the attempt
// through the generation counter, and the connection is closed by its
// runtime ID.
describe("main: 'Edit' during 'connecting' leaves no SSH session behind", () => {
  it("ends the running attempt through the generation counter and closes, by its RUNTIME ID, the connection that still comes up", async () => {
    const entry = hostEntry(); // settings.toml ID "s1"
    const renamed = hostEntry({ hostname: "10.0.0.9" });
    let resolveConnect!: (id: string) => void;
    const connectPromise = new Promise<string>((resolve) => {
      resolveConnect = resolve;
    });
    let saved = false;

    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve(saved ? [renamed] : [entry]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") return connectPromise;
      if (command === "list_sessions") return Promise.resolve(sessionList([]));
      if (command === "update_host") {
        saved = true;
        return Promise.resolve(renamed);
      }
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    hostActionButton("h1", "Connect").click();
    await flush();
    // Precondition: the attempt is really still pending.
    expect(hostIndicatorClass("h1")).toContain("ind-connecting");

    // The sidebar offers "Edit…" in EVERY state: two ordinary clicks are all
    // the case needs.
    hostMenuItem("h1", "Edit…").click();
    await flush();
    submitEditForm("10.0.0.9");
    await flush();

    // No call with the settings.toml ID: the backend has no connection by
    // that ID, so the call would look like a cleanup and do nothing.
    expect(invokeMock).not.toHaveBeenCalledWith("disconnect_host", { hostId: "s1" });

    // `connect_host` resolves after all: the connection really comes up,
    // but the attempt it belongs to is stale by now.
    resolveConnect("r1");
    await flush();

    // It is closed by its RUNTIME ID, the only ID the backend knows it by.
    // Saving the edit has already sent this call through the reservation,
    // so this assertion cannot tell the close after the resolve from it.
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "r1" });
  });
});

// The two ID spaces (see main.ts): `remove_host` and `update_host` know a
// host by its settings.toml ID (`host.id`), `disconnect_host` by its runtime
// ID (`host.runtimeId`). Only a host that has connected carries both, so both
// ways ("Remove" and "Edit") are tested AFTER a successful `connect_host`.
// A mix-up would be silent: `remove_host` with the runtime ID finds no entry,
// the entry in `settings.toml` survives, and the host comes back at the next
// start. The tests check which ID arrives at which `invoke`, not how it is
// found.
describe("main: after a successful connect_host, Remove and Edit use the right one of the two IDs", () => {
  /** A saved host (settings.toml ID "s1"), connected successfully;
   * `begin_connect` reserves the runtime ID "r1" for it, independent of the
   * settings.toml ID. */
  async function connectSavedHost(): Promise<void> {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") return Promise.resolve("r1");
      if (command === "list_sessions") return Promise.resolve(sessionList([]));
      // What `update_host_impl` returns: "Save" disconnects only after a
      // successful save (UX spec §7.7).
      if (command === "update_host") return Promise.resolve(hostEntry({ hostname: "10.0.0.9" }));
      return Promise.resolve(undefined);
    });

    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    // Precondition: really connected. Only then does the host carry a
    // runtime ID next to its settings.toml ID.
    expect(hostIndicatorClass("h1")).toContain("ind-on");
  }

  it("'Remove' deletes the settings.toml entry by the SETTINGS ID and disconnects by the RUNTIME ID", async () => {
    await connectSavedHost();

    hostMenuItem("h1", "Remove…").click();
    // "Remove…" only opens a confirm bar; its button removes. The way there
    // is synchronous (menu entry, `render()`, bar), so no `flush()` is needed
    // in between. The lookup throws rather than miss quietly: without the
    // bar, the checks below would test a call that never happened.
    const confirmButton = Array.from(
      document.querySelectorAll<HTMLElement>(".host-confirm-remove button"),
    ).find((b) => b.textContent === "Remove");
    if (!confirmButton) throw new Error('confirm bar for host "h1" did not open');
    confirmButton.click();
    await flush();

    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "r1" });
    expect(invokeMock).toHaveBeenCalledWith("remove_host", { id: "s1" });
    // The mix-up itself, ruled out explicitly: with the runtime ID
    // `remove_host` would find nothing and change nothing.
    expect(invokeMock).not.toHaveBeenCalledWith("remove_host", { id: "r1" });
    expect(document.querySelectorAll("#sidebar .row-host")).toHaveLength(0);
  });

  it("'Edit' disconnects by the RUNTIME ID and replaces the entry by the SETTINGS ID", async () => {
    await connectSavedHost();

    hostMenuItem("h1", "Edit…").click();
    await flush();
    submitEditForm("10.0.0.9");
    await flush();

    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "r1" });
    expect(invokeMock).toHaveBeenCalledWith("update_host", expect.objectContaining({ id: "s1" }));
    expect(invokeMock).not.toHaveBeenCalledWith("update_host", expect.objectContaining({ id: "r1" }));
  });
});

// --- Keyboard: session.prev/next/select.N, tile.maximize, sidebar.toggle
// and sidebar.focus through the REAL wiring of `main()` (the chord handler on
// `document`), not through AppState directly. On purpose: the tests must show
// that the tile badge AND Ctrl+Shift+<digit> really mean the same digit, and
// a test of an order function alone would not touch the actual wiring of
// `grid.ts` and `main.ts`. ---

function chord(key: string): void {
  document.dispatchEvent(
    new KeyboardEvent("keydown", { key, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }),
  );
}

/** Clicks the row with this text in the open quick open (UX spec §7.5). */
function runQuickOpenOption(label: string): void {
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
function escapeFrom(target: EventTarget): void {
  target.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  );
}

function escape(): void {
  escapeFrom(document);
}

function expandHost(label: string): void {
  hostRow(label).click();
}

function sessionButton(hostLabel: string, sessionName: string): HTMLButtonElement {
  const block = hostRow(hostLabel).parentElement as HTMLElement;
  const btn = Array.from(block.querySelectorAll<HTMLButtonElement>(".row-session")).find(
    (b) => b.querySelector(".row-label")?.textContent === sessionName,
  );
  if (!btn) throw new Error(`session row not found: ${hostLabel}/${sessionName}`);
  return btn;
}

function openViaSidebar(hostLabel: string, sessionName: string): void {
  sessionButton(hostLabel, sessionName).click();
}

function badgeForTitle(title: string): string {
  const tile = Array.from(document.querySelectorAll<HTMLElement>("#grid .tile")).find(
    (el) => el.querySelector(".tile-title")?.textContent === title,
  );
  if (!tile) throw new Error(`tile not found for title: ${title}`);
  return tile.querySelector(".badge")?.textContent ?? "";
}

function focusedTileTitle(): string | undefined {
  return document.querySelector("#grid .tile.focused .tile-title")?.textContent ?? undefined;
}

/** All tile titles the grid shows right now, in display order. A LIST on
 * purpose, not "is there a tile with title X?": an assertion on the list says
 * POSITIVELY which tile survived, and it keeps its meaning if the tile
 * structure changes one day. */
function tileTitles(): string[] {
  return tilesInOrder().map((tile) => tile.querySelector(".tile-title")?.textContent ?? "");
}

/** The tiles in display order (the DOM order follows creation, grid spec
 * 2026-10-19 §4.3). */
function tilesInOrder(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>("#grid .tile")).sort(
    (a, b) => Number(a.dataset.position) - Number(b.dataset.position),
  );
}

/** The title of the maximized tile, `undefined` without one. While a tile is
 * maximized, its maximize button reads "Maximized · …" and has the class
 * `tile-btn--wide`. */
function maximizedTileTitle(): string | undefined {
  return document.querySelector(".tile .tile-btn--wide")?.closest(".tile")?.querySelector(".tile-title")?.textContent ?? undefined;
}

/** Two connected hosts, three sessions (h1: s1, s2; h2: s3), so the sidebar
 * order is h1/s1=1, h1/s2=2, h2/s3=3 (the order of `list_hosts` and
 * `state.hosts`). The runtime ID comes from `begin_connect`, which answers
 * "r-h1" and "r-h2" in turn (h1 connects first), and `list_sessions` answers
 * by that ID; without the distinction the two hosts could not be told apart.
 * `h1Sessions` replaces the two sessions of h1, for example to reach its
 * limit per host (`MAX_TILES_PER_HOST`). */
async function setupTwoHostsThreeSessions(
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
async function connectFromSidebar(label: string): Promise<void> {
  hostActionButton(label, "Connect").click();
  await flush();
  const password = hostRow(label).parentElement!.querySelector<HTMLInputElement>(".host-notice input[name=password]");
  if (!password || hostIndicatorClass(label).includes("ind-on")) return;
  password.value = "host-password";
  hostRetryButton(label).click();
  await flush();
}

describe("main: the tile badge and session.select.N share the position", () => {
  it("Ctrl+Shift+<badge digit> focuses EXACTLY the tile with that digit", async () => {
    await setupTwoHostsThreeSessions();

    expandHost("h1");
    expandHost("h2");

    openViaSidebar("h2", "s3");
    openViaSidebar("h1", "s1");
    openViaSidebar("h1", "s2");

    for (const title of ["s3", "s1", "s2"]) {
      const digit = badgeForTitle(title);
      expect(digit).not.toBe("");
      chord(digit);
      expect(focusedTileTitle()).toBe(title);
    }
  });
});

describe("main: the announcement and the badge name the same digit", () => {
  it("announces the tile's position digit on maximize", async () => {
    await setupTwoHostsThreeSessions();

    expandHost("h1");
    expandHost("h2");

    openViaSidebar("h2", "s3");
    openViaSidebar("h1", "s1");
    openViaSidebar("h1", "s2");

    expect(badgeForTitle("s3")).toBe("1");

    chord("1");
    expect(focusedTileTitle()).toBe("s3");
    chord("m");

    // The grid's hidden announcement region; the narrow selector because the
    // "Copied" chip of every tile carries `aria-live` too (UX spec §6.1).
    const announce = document.querySelector<HTMLElement>('#grid .ab-visually-hidden[aria-live="polite"]');
    expect(announce?.textContent).toContain("Terminal 1");
  });
});

describe("main: replacing, the limits and finding the tile again (grid spec 2026-10-19 §5.2, §5.3, §6.3)", () => {
  function ctrlClick(hostLabel: string, sessionName: string): void {
    sessionButton(hostLabel, sessionName).dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }),
    );
  }

  function flashedTitles(): string[] {
    return Array.from(document.querySelectorAll("#grid .tile--flash .tile-title"), (title) => title.textContent ?? "");
  }

  /** The flash lasts 600 ms; a flash that an earlier choice in the same test
   * started must not cover the assertion on the next one. */
  function clearFlashes(): void {
    for (const tile of document.querySelectorAll("#grid .tile--flash")) tile.classList.remove("tile--flash");
  }

  function liveRegionText(): string {
    return document.querySelector<HTMLElement>('#grid .ab-visually-hidden[aria-live="polite"]')?.textContent ?? "";
  }

  /** Sessions of h1 up to its limit per host (`a1`, `a2`, ...) and one more.
   * Names of their own, because `tileTitles()` names no host and h2 already
   * has `s3`. */
  const h1Full = Array.from({ length: MAX_TILES_PER_HOST }, (_, i) => `a${i + 1}`);
  const h1Over = "a-over";
  /** The notice at the limit per host, with the number from the constant;
   * only the test "shows the neutral notice at the limit per host" spells the
   * number out. */
  const hostLimitText = `h1 already shows ${MAX_TILES_PER_HOST} terminals, the limit per host.`;

  it("Ctrl+click puts the session into the focused tile; without a tile it adds one", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    expandHost("h2");
    ctrlClick("h1", "s1");
    expect(tileTitles()).toEqual(["s1"]);
    openViaSidebar("h1", "s2");
    ctrlClick("h2", "s3");
    expect(tileTitles()).toEqual(["s1", "s3"]);
    expect(focusedTileTitle()).toBe("s3");
  });

  it("Ctrl+click on a session already open only focuses it", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    expandHost("h2");
    openViaSidebar("h1", "s1");
    openViaSidebar("h2", "s3");
    expect(focusedTileTitle()).toBe("s3");

    ctrlClick("h1", "s1");

    expect(tileTitles()).toEqual(["s1", "s3"]);
    expect(focusedTileTitle()).toBe("s1");
  });

  it("Ctrl+click at the limit of another host shows the notice, and nothing changes", async () => {
    await setupTwoHostsThreeSessions({}, [...h1Full, h1Over]);
    expandHost("h1");
    expandHost("h2");
    for (const name of h1Full) openViaSidebar("h1", name);
    openViaSidebar("h2", "s3");
    expect(focusedTileTitle()).toBe("s3");

    ctrlClick("h1", h1Over);

    expect(tileTitles()).toEqual([...h1Full, "s3"]);
    expect(focusedTileTitle()).toBe("s3");
    const banner = document.querySelector<HTMLElement>(".global-error-banner")!;
    expect(banner.hidden).toBe(false);
    expect(banner.classList.contains("global-error-banner--neutral")).toBe(true);
    // The focused tile (s3) belongs to h2: replacing it would give h1 one
    // tile more than its limit, so the notice names the limit per host (grid
    // spec 2026-10-19 §5.2 and §5.3). The total stays the same on a replace;
    // `planReplace` does not check it.
    expect(banner.textContent).toContain(hostLimitText);
  });

  it("Ctrl+click flashes the tile of the chosen session and announces it", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    expandHost("h2");
    openViaSidebar("h1", "s1");
    openViaSidebar("h1", "s2");
    clearFlashes();
    ctrlClick("h2", "s3");
    expect(tileTitles()).toEqual(["s1", "s3"]);
    expect(flashedTitles()).toEqual(["s3"]);
    expect(liveRegionText()).toBe("Terminal 2: s3");
  });

  it("shows the neutral notice at the limit per host, and nothing closes", async () => {
    await setupTwoHostsThreeSessions({}, [...h1Full, h1Over]);
    expandHost("h1");
    for (const name of [...h1Full, h1Over]) openViaSidebar("h1", name);
    await flush();
    expect(tileTitles()).toEqual(h1Full);
    const banner = document.querySelector<HTMLElement>(".global-error-banner")!;
    expect(banner.hidden).toBe(false);
    expect(banner.classList.contains("global-error-banner--neutral")).toBe(true);
    // The only literal pin for the number the user reads (grid spec
    // 2026-10-19 §8.1: eight per host); the other tests use `hostLimitText`.
    expect(banner.textContent).toContain("h1 already shows 8 terminals, the limit per host.");
  });

  // Grid spec 2026-10-19 §5.1, item 3: "New session" too ends at a limit in
  // the notice and in nothing else. No dialog, and tmux gets no session for
  // which no tile would follow. Every way runs through `onNewSession`:
  // Ctrl+Shift+N, the sidebar's button and "New session on …" in quick open.
  // The button in the empty grid exists only while there is no tile.
  it.each<[string, () => void]>([
    ["Ctrl+Shift+N", () => chord("n")],
    ["the sidebar's button", () => hostActionButton("h1", "New session").click()],
    [
      "quick open",
      () => {
        chord("p");
        const input = document.querySelector<HTMLInputElement>(".dialog-panel .quick-open-input")!;
        input.value = "New session on h1";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        runQuickOpenOption("New session on h1");
      },
    ],
  ])("at the limit per host, New session through %s opens no dialog and creates nothing", async (_way, run) => {
    await setupTwoHostsThreeSessions({}, h1Full);
    expandHost("h1");
    for (const name of h1Full) openViaSidebar("h1", name);
    expect(focusedTileTitle()).toBe(h1Full[h1Full.length - 1]);
    invokeMock.mockClear();

    run();
    await flush();

    expect(document.querySelector(".dialog-panel")).toBeNull();
    const banner = document.querySelector<HTMLElement>(".global-error-banner")!;
    expect(banner.hidden).toBe(false);
    expect(banner.classList.contains("global-error-banner--neutral")).toBe(true);
    expect(banner.textContent).toContain(hostLimitText);
    const commands = invokeMock.mock.calls.map(([command]) => command);
    expect(commands).not.toContain("list_directories");
    expect(commands).not.toContain("create_session");
    expect(tileTitles()).toEqual(h1Full);
  });

  // If a host's shell writes text to stdout, its list fails with
  // `shell_stdout` (`commands/inventory.rs::SHELL_STDOUT`). tmux would create
  // a session there, but the app could neither confirm nor show it. So every
  // way to "New session" ends in the notice, with no dialog and no
  // `create_session`. The sidebar's button is disabled; after a successful
  // list it works again.
  it.each<[string, () => void]>([
    ["Ctrl+Shift+N", () => chord("n")],
    [
      "quick open",
      () => {
        chord("p");
        const input = document.querySelector<HTMLInputElement>(".dialog-panel .quick-open-input")!;
        input.value = "New session on h1";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        runQuickOpenOption("New session on h1");
      },
    ],
  ])("while the shell writes to stdout, New session through %s creates nothing", async (_way, run) => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    const base = invokeMock.getMockImplementation()!;
    let shellPrints = true;
    invokeMock.mockImplementation((command: string, rawArgs?: unknown) => {
      const hostId = (rawArgs as Record<string, unknown> | undefined)?.hostId;
      if (command === "list_sessions" && hostId === "r-h1" && shellPrints) {
        return Promise.reject({ code: "shell_stdout", message: "The host's shell prints text on every SSH command." });
      }
      return base(command, rawArgs as never);
    });
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    expect(hostActionButton("h1", "New session").getAttribute("aria-disabled")).toBe("true");
    invokeMock.mockClear();

    run();
    await flush();

    expect(document.querySelector(".dialog-panel")).toBeNull();
    const banner = document.querySelector<HTMLElement>(".global-error-banner")!;
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toContain("New session is blocked on h1: its shell prints text on every SSH command");
    // The banner has no button of its own; it names the host's toolbar button
    // by its label, the one this test clicks below.
    expect(banner.textContent).toContain("then use 'Reload sessions'.");
    const commands = invokeMock.mock.calls.map(([command]) => command);
    expect(commands).not.toContain("list_directories");
    expect(commands).not.toContain("create_session");

    // The shell has been cleaned up: the next list succeeds, and the block
    // goes with its error.
    shellPrints = false;
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    expect(hostActionButton("h1", "New session").hasAttribute("aria-disabled")).toBe(false);
  });

  // Host platforms spec 2026-12-12 §4.3: a Windows host's list fails with
  // `windows_host`; New session then creates nothing and names the system.
  it("on a Windows host, New session creates nothing and names the system", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    await flush();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command: string, rawArgs?: unknown) => {
      const hostId = (rawArgs as Record<string, unknown> | undefined)?.hostId;
      if (command === "list_sessions" && hostId === "r-h1") {
        return Promise.reject({
          code: "windows_host",
          message: "this is a Windows host: the app reaches it through psmux, and this command has no way there",
        });
      }
      return base(command, rawArgs as never);
    });
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    expect(hostActionButton("h1", "New session").getAttribute("aria-disabled")).toBe("true");
    invokeMock.mockClear();

    chord("n");
    await flush();

    expect(document.querySelector(".dialog-panel")).toBeNull();
    const banner = document.querySelector<HTMLElement>(".global-error-banner")!;
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toContain(
      "New session is blocked on h1: the app sent a command meant for Linux and macOS to this Windows host.",
    );
    const commands = invokeMock.mock.calls.map(([command]) => command);
    expect(commands).not.toContain("list_directories");
    expect(commands).not.toContain("create_session");
  });

  // The dialog was already open when the list failed with `shell_stdout`
  // (say, on the reload after a new control connection): `createSession`
  // checks again on submit.
  it("an open dialog creates nothing if the list has failed with shell_stdout meanwhile", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    hostActionButton("h1", "New session").click();
    await flush();
    const panel = document.querySelector(".dialog-panel")!;
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command: string, rawArgs?: unknown) => {
      const hostId = (rawArgs as Record<string, unknown> | undefined)?.hostId;
      if (command === "list_sessions" && hostId === "r-h1") {
        return Promise.reject({ code: "shell_stdout", message: "The host's shell prints text on every SSH command." });
      }
      return base(command, rawArgs as never);
    });
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    invokeMock.mockClear();

    panel.querySelector<HTMLInputElement>("input[name=sessionName]")!.value = "fresh";
    Array.from(panel.querySelectorAll("button")).find((button) => button.textContent === "Create session")!.click();
    await flush();

    expect(invokeMock.mock.calls.map(([command]) => command)).not.toContain("create_session");
    expect(document.querySelector<HTMLElement>(".global-error-banner")!.textContent).toContain(
      "New session is blocked on h1",
    );
  });

  // The backend checks for itself before it creates. If the list did not
  // know about the shell's output yet (right after connecting, or after a
  // list error of another kind), `create_session` refuses with
  // `shell_stdout`: the notice names the shell, and from now on the frontend
  // blocks as well.
  it("when the backend refuses with shell_stdout, the notice names the shell and New session is blocked", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    hostActionButton("h1", "New session").click();
    await flush();
    const panel = document.querySelector(".dialog-panel")!;
    const base = invokeMock.getMockImplementation()!;
    const refusal = "The host's shell prints text on every SSH command (it starts with \"Welcome\").";
    invokeMock.mockImplementation((command: string, rawArgs?: unknown) => {
      if (command === "create_session") return Promise.reject({ kind: "shell_stdout", message: refusal });
      return base(command, rawArgs as never);
    });

    panel.querySelector<HTMLInputElement>("input[name=sessionName]")!.value = "fresh";
    Array.from(panel.querySelectorAll("button")).find((button) => button.textContent === "Create session")!.click();
    await flush();

    const banner = document.querySelector<HTMLElement>(".global-error-banner")!;
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toContain("New session is blocked on h1: its shell prints text on every SSH command");
    expect(hostActionButton("h1", "New session").getAttribute("aria-disabled")).toBe("true");

    // A list without this error lifts the block again.
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    expect(hostActionButton("h1", "New session").hasAttribute("aria-disabled")).toBe(false);
  });

  it("an error after the limit notice has the danger tone again", async () => {
    await setupTwoHostsThreeSessions({}, [...h1Full, h1Over]);
    expandHost("h1");
    for (const name of [...h1Full, h1Over]) openViaSidebar("h1", name);
    const banner = document.querySelector<HTMLElement>(".global-error-banner")!;
    expect(banner.classList.contains("global-error-banner--neutral")).toBe(true);

    terminalHoisted.errorByKey.get(`r-h1/${h1Full[0]}`)!({ kind: "input", detail: "no terminal open for this session" });

    expect(banner.hidden).toBe(false);
    expect(banner.classList.contains("global-error-banner--neutral")).toBe(false);
  });

  // With 9 tiles a notice that stayed would cover the heads of the first two
  // until the user closed it (grid spec 2026-10-19 §5.3).
  describe("the limit notice closes itself", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    async function atTheLimit(): Promise<HTMLElement> {
      await setupTwoHostsThreeSessions({}, [...h1Full, h1Over]);
      expandHost("h1");
      for (const name of h1Full) openViaSidebar("h1", name);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      openViaSidebar("h1", h1Over);
      const banner = document.querySelector<HTMLElement>(".global-error-banner")!;
      expect(banner.hidden).toBe(false);
      expect(banner.classList.contains("global-error-banner--neutral")).toBe(true);
      return banner;
    }

    it(`after ${NEUTRAL_NOTICE_MS} ms`, async () => {
      const banner = await atTheLimit();
      vi.advanceTimersByTime(NEUTRAL_NOTICE_MS - 1);
      expect(banner.hidden).toBe(false);
      vi.advanceTimersByTime(1);
      expect(banner.hidden).toBe(true);
    });

    it("on the next press in a tile", async () => {
      const banner = await atTheLimit();
      tilesInOrder()[0].querySelector<HTMLElement>(".tile-head")!.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0 }),
      );
      expect(banner.hidden).toBe(true);
    });

    it("an error after the notice stays", async () => {
      const banner = await atTheLimit();
      terminalHoisted.errorByKey.get(`r-h1/${h1Full[0]}`)!({ kind: "input", detail: "no terminal open for this session" });
      vi.advanceTimersByTime(NEUTRAL_NOTICE_MS);
      tilesInOrder()[0].querySelector<HTMLElement>(".tile-head")!.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0 }),
      );
      expect(banner.hidden).toBe(false);
      expect(banner.classList.contains("global-error-banner--neutral")).toBe(false);
    });

    // Grid spec 2026-10-19 §5.3: an error stays until the user closes it,
    // also when a neutral notice covers it for a while.
    describe("an error shown before the notice comes back as soon as the notice closes", () => {
      const errorDetail = "no terminal open for this session";

      function bannerMessage(): string {
        return document.querySelector(".global-error-banner > span")?.textContent ?? "";
      }
      function bannerButton(label: string): HTMLButtonElement {
        return Array.from(document.querySelectorAll<HTMLButtonElement>(".global-error-banner button")).find(
          (button) => button.textContent === label,
        )!;
      }

      /** An error at a tile, then the limit notice over it; returns the
       * banner and the sentence of the error. */
      async function errorThenLimit(): Promise<{ banner: HTMLElement; errorText: string }> {
        await setupTwoHostsThreeSessions({}, [...h1Full, h1Over]);
        expandHost("h1");
        for (const name of h1Full) openViaSidebar("h1", name);
        terminalHoisted.errorByKey.get(`r-h1/${h1Full[0]}`)!({ kind: "input", detail: errorDetail });
        const banner = document.querySelector<HTMLElement>(".global-error-banner")!;
        expect(banner.hidden).toBe(false);
        expect(banner.classList.contains("global-error-banner--neutral")).toBe(false);
        const errorText = bannerMessage();
        expect(errorText).not.toBe("");
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        openViaSidebar("h1", h1Over);
        expect(banner.hidden).toBe(false);
        expect(banner.classList.contains("global-error-banner--neutral")).toBe(true);
        expect(bannerMessage()).toContain(hostLimitText);
        expect(bannerButton("Copy details").hidden).toBe(true);
        return { banner, errorText };
      }

      function expectErrorBack(banner: HTMLElement, errorText: string): void {
        expect(banner.hidden).toBe(false);
        expect(banner.classList.contains("global-error-banner--neutral")).toBe(false);
        expect(bannerMessage()).toBe(errorText);
        expect(bannerButton("Copy details").hidden).toBe(false);
      }

      it(`after ${NEUTRAL_NOTICE_MS} ms`, async () => {
        const { banner, errorText } = await errorThenLimit();
        vi.advanceTimersByTime(NEUTRAL_NOTICE_MS);
        expectErrorBack(banner, errorText);
        // The error that came back does not close itself.
        vi.advanceTimersByTime(NEUTRAL_NOTICE_MS);
        expectErrorBack(banner, errorText);
      });

      it("on the next press in a tile", async () => {
        const { banner, errorText } = await errorThenLimit();
        tilesInOrder()[0].querySelector<HTMLElement>(".tile-head")!.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 0 }),
        );
        expectErrorBack(banner, errorText);
      });

      it("through Dismiss; a second Dismiss closes the error", async () => {
        const { banner, errorText } = await errorThenLimit();
        bannerButton("Dismiss").click();
        expectErrorBack(banner, errorText);
        bannerButton("Dismiss").click();
        expect(banner.hidden).toBe(true);
      });

      it("a new error replaces the covered one", async () => {
        const { banner, errorText } = await errorThenLimit();
        terminalHoisted.errorByKey.get(`r-h1/${h1Full[1]}`)!({ kind: "input", detail: "second failure" });
        expect(banner.classList.contains("global-error-banner--neutral")).toBe(false);
        expect(bannerMessage()).toContain(`'${h1Full[1]}'`);
        expect(bannerMessage()).not.toBe(errorText);
        bannerButton("Dismiss").click();
        expect(banner.hidden).toBe(true);
        vi.advanceTimersByTime(NEUTRAL_NOTICE_MS);
        expect(banner.hidden).toBe(true);
        // The new error has dropped the covered one: when another notice
        // closes, the old error does not come back.
        openViaSidebar("h1", h1Over);
        expect(banner.hidden).toBe(false);
        expect(banner.classList.contains("global-error-banner--neutral")).toBe(true);
        vi.advanceTimersByTime(NEUTRAL_NOTICE_MS);
        expect(banner.hidden).toBe(true);
      });
    });
  });

  it("at a limit, a click on a session of a disconnected host does not connect it first (grid spec 2026-10-19 §5.1, item 3)", async () => {
    await setupTwoHostsThreeSessions({}, [...h1Full, h1Over]);
    expandHost("h1");
    for (const name of h1Full) openViaSidebar("h1", name);
    // The transport of h1 breaks: its tiles stay (locked), the host is no
    // longer connected, and its own reconnect (UX spec §5.4) still waits
    // about 2 s. Without the limit check the click would connect it now.
    emitTransportLost("r-h1");
    await flush();
    invokeMock.mockClear();
    openViaSidebar("h1", h1Over);
    await flush();
    expect(invokeMock.mock.calls.filter(([command]) => command === "connect_host")).toHaveLength(0);
    const banner = document.querySelector<HTMLElement>(".global-error-banner")!;
    expect(banner.hidden).toBe(false);
    expect(banner.classList.contains("global-error-banner--neutral")).toBe(true);
    expect(banner.textContent).toContain(hostLimitText);
    expect(tileTitles()).toEqual(h1Full);
  });

  it("Ctrl+click on a session of a disconnected host connects it and then replaces the focused tile", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    expandHost("h2");
    openViaSidebar("h2", "s3");
    hostActionButton("h1", "Disconnect").click();
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-off");
    expect(tileTitles()).toEqual(["s3"]);
    clearFlashes();

    ctrlClick("h1", "s1");
    await flush();

    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(tileTitles()).toEqual(["s1"]);
    expect(focusedTileTitle()).toBe("s1");
    expect(flashedTitles()).toEqual(["s1"]);
  });

  it("Ctrl+Enter in quick open replaces the focused tile, Enter adds one", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    openViaSidebar("h1", "s2");
    const pickInQuickOpen = (query: string, init: KeyboardEventInit): void => {
      chord("p");
      const input = document.querySelector<HTMLInputElement>(".dialog-panel .quick-open-input")!;
      input.value = query;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
    };

    pickInQuickOpen("s3", { ctrlKey: true });
    await flush();
    expect(tileTitles()).toEqual(["s1", "s3"]);
    expect(focusedTileTitle()).toBe("s3");

    pickInQuickOpen("s2", {});
    await flush();
    expect(tileTitles()).toEqual(["s1", "s3", "s2"]);
  });

  it("Ctrl+Shift+2 flashes the second tile; a click into a tile does not", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    openViaSidebar("h1", "s2");
    clearFlashes();
    // A click into the first tile: on its head and into the terminal.
    const first = tilesInOrder()[0];
    first
      .querySelector(".tile-title")!
      .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    first.querySelector(".tile-terminal")!.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(focusedTileTitle()).toBe("s1");
    expect(document.querySelector("#grid .tile--flash")).toBeNull();
    // The press announces the tile (grid spec 2026-10-19 §4.3) but does not
    // flash it.
    expect(liveRegionText()).toBe("Terminal 1: s1");
    chord("2");
    expect(document.querySelector("#grid .tile--flash .tile-title")?.textContent).toBe("s2");
  });

  it("Ctrl+Shift+arrow flashes the tile the focus moves to and announces it", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    openViaSidebar("h1", "s2");
    clearFlashes();

    chord("ArrowDown"); // wraps around to the first tile
    expect(flashedTitles()).toEqual(["s1"]);
    expect(liveRegionText()).toBe("Terminal 1: s1");
  });

  it("the tile of a newly created session flashes", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    invokeMock.mockImplementation(async (command: string, rawArgs?: unknown) => {
      const args = rawArgs as Record<string, unknown> | undefined;
      if (command === "create_session") return "s9";
      if (command === "list_sessions") return sessionList(args?.hostId === "r-h1" ? ["s1", "s2", "s9"] : ["s3"]);
      if (command === "list_directories") return { path: "/tmp", entries: [] };
      return undefined;
    });
    hostActionButton("h1", "New session").click();
    await flush();
    const submit = Array.from(document.querySelectorAll<HTMLButtonElement>(".dialog-panel button")).find(
      (button) => button.textContent === "Create session",
    )!;
    submit.click();
    await flush();

    expect(tileTitles()).toEqual(["s9"]);
    expect(flashedTitles()).toEqual(["s9"]);
    expect(liveRegionText()).toBe("Terminal 1: s9");
  });
});

describe("main: session.prev and session.next", () => {
  it("Ctrl+Shift+Down/Up move the focus through the tiles, wrapping around, and open nothing (grid spec 2026-10-19 §5.7)", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    expandHost("h2");
    openViaSidebar("h1", "s1");
    openViaSidebar("h1", "s2");
    openViaSidebar("h2", "s3");
    expect(focusedTileTitle()).toBe("s3");

    // event.key is "ArrowDown"/"ArrowUp" (the real key names), so this also
    // tests the arrow key normalization in keymap.ts.
    chord("ArrowDown"); // wraps around: after the last tile comes the first
    expect(focusedTileTitle()).toBe("s1");
    chord("ArrowDown");
    expect(focusedTileTitle()).toBe("s2");
    chord("ArrowUp");
    expect(focusedTileTitle()).toBe("s1");
    chord("ArrowUp"); // wraps around backwards
    expect(focusedTileTitle()).toBe("s3");
    expect(tileTitles()).toEqual(["s1", "s2", "s3"]);
  });

  it("Ctrl+Shift+PageUp/PageDown move the focused tile (grid spec 2026-10-19 §5.4)", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    openViaSidebar("h1", "s2");
    chord("PageUp");
    expect(tileTitles()).toEqual(["s2", "s1"]);
    chord("PageDown");
    expect(tileTitles()).toEqual(["s1", "s2"]);
    expect(focusedTileTitle()).toBe("s2");
  });
});

describe("main: tile.maximize, sidebar.toggle, sidebar.focus and Escape", () => {
  it("Ctrl+Shift+M maximizes the focused tile, Escape restores it", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");

    expect(maximizedTileTitle()).toBeUndefined();
    chord("m");
    expect(maximizedTileTitle()).toBe("s1");
    escape();
    expect(maximizedTileTitle()).toBeUndefined();
  });

  it("Escape from a target INSIDE an .xterm subtree leaves a maximized tile maximized (design system spec 2026-07-27 §7.4)", async () => {
    // `event.target.closest(".xterm")` (`inTerminal` in keyboard.ts) only
    // checks whether ANY ancestor of the event target has the class "xterm".
    // A plain div is enough for that; no real xterm.js is needed (`./terminal`
    // is mocked in this file anyway). xterm.js itself always nests its
    // focusable `<textarea>` INSIDE a root element with exactly this class
    // (`this.element.classList.add("xterm")`,
    // `node_modules/@xterm/xterm/lib/xterm.js`); this structure is copied
    // here.
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    chord("m");
    expect(maximizedTileTitle()).toBe("s1");

    const xtermRoot = document.createElement("div");
    xtermRoot.className = "xterm";
    const textarea = document.createElement("div");
    xtermRoot.appendChild(textarea);
    document.querySelector<HTMLElement>("#grid .tile.focused .tile-terminal")!.appendChild(xtermRoot);

    escapeFrom(textarea);

    // A vim running in this tile gets its own Escape (not part of this
    // test, see terminal.ts); the tile itself must NOT restore as well.
    expect(maximizedTileTitle()).toBe("s1");
  });

  it("Escape from OUTSIDE the .xterm subtree restores a maximized tile", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    chord("m");
    expect(maximizedTileTitle()).toBe("s1");

    // "Add host" (`.sb-btn` in the sidebar's head) is surely outside every
    // `.xterm` subtree.
    escapeFrom(document.querySelector<HTMLElement>(".sb-btn")!);

    expect(maximizedTileTitle()).toBeUndefined();
  });

  // UX spec §6.1: Ctrl+Shift+V in the terminal pastes natively. Chromium
  // does that only when nobody calls `preventDefault`, not even the chord
  // handler on `document`, which the keydown from xterm's helper textarea
  // reaches. The same `.xterm` copy as in the Escape test above.
  it("Ctrl+Shift+V from an .xterm target keeps its default, outside it does not", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([]);
      if (command === "list_ssh_keys" || command === "suggest_hosts") return Promise.resolve([]);
      return Promise.resolve(undefined);
    });
    main();
    await flush();

    const xtermRoot = document.createElement("div");
    xtermRoot.className = "xterm";
    const helperTextarea = document.createElement("textarea");
    helperTextarea.className = "xterm-helper-textarea";
    xtermRoot.appendChild(helperTextarea);
    document.body.appendChild(xtermRoot);

    function chordFrom(target: EventTarget, key: string): KeyboardEvent {
      const event = new KeyboardEvent("keydown", { key, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event;
    }

    expect(chordFrom(helperTextarea, "V").defaultPrevented).toBe(false);
    expect(chordFrom(document.body, "V").defaultPrevented).toBe(true);
    // Only pasting is exempt: every other chord from the terminal stays
    // with the app.
    expect(chordFrom(helperTextarea, "C").defaultPrevented).toBe(true);
  });

  it("Escape closes an open dialog instead of also restoring a maximized tile", async () => {
    // With a dialog open OR a tile maximized, Escape does the obvious thing
    // for each; with BOTH at once the dialog wins (it literally lies on
    // top).
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    chord("m");
    expect(maximizedTileTitle()).toBe("s1");

    document.querySelector<HTMLButtonElement>(".sb-btn")!.click(); // "Add host"
    await flush();
    expect(document.querySelector(".dialog-panel")).not.toBeNull();

    escape();

    expect(document.querySelector(".dialog-panel")).toBeNull(); // dialog closed
    expect(maximizedTileTitle()).toBe("s1"); // the tile stays maximized
  });

  it("chords do nothing while a dialog is open, and work normally afterwards", async () => {
    await setupTwoHostsThreeSessions();
    // Without a focused tile Ctrl+Shift+M would do nothing anyway.
    expandHost("h1");
    openViaSidebar("h1", "s1");
    chord("m");
    expect(maximizedTileTitle()).toBe("s1");

    document.querySelector<HTMLButtonElement>(".sb-btn")!.click();
    await flush();
    expect(document.querySelector(".dialog-panel")).not.toBeNull();

    chord("m"); // would restore otherwise, but must do nothing
    expect(maximizedTileTitle()).toBe("s1");

    escape();
    expect(document.querySelector(".dialog-panel")).toBeNull();

    chord("m"); // after the close the handler works normally again
    expect(maximizedTileTitle()).toBeUndefined();
  });

  it("Ctrl+Shift+B hides and shows the sidebar; Ctrl+Shift+E shows it if needed and focuses it", async () => {
    await setupTwoHostsThreeSessions();
    const app = document.getElementById("app")!;

    expect(app.classList.contains("sidebar-collapsed")).toBe(false);
    chord("b");
    expect(app.classList.contains("sidebar-collapsed")).toBe(true);
    chord("b");
    expect(app.classList.contains("sidebar-collapsed")).toBe(false);

    chord("b"); // hide it again, so that sidebar.focus has to show it
    expect(app.classList.contains("sidebar-collapsed")).toBe(true);
    chord("e");
    expect(app.classList.contains("sidebar-collapsed")).toBe(false);
    expect(document.getElementById("sidebar")!.contains(document.activeElement)).toBe(true);
    // The gear in the head (UI v2 spec §7.2) is inside `#sidebar` too, so
    // the check above alone would miss Ctrl+Shift+E landing on the gear
    // instead of in the host list. Ctrl+Shift+E means the host list, not the
    // head (`focusSidebar` in main.ts): it lands on the first host row.
    expect(document.activeElement).toBe(hostRow("h1"));
    expect(document.activeElement?.classList.contains("sb-head-btn")).toBe(false);
  });

  it("Ctrl+Shift+E with no hosts lands on the Add button in the head, not on the gear next to it", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([]);
      if (command === "list_ssh_keys" || command === "suggest_hosts") return Promise.resolve([]);
      return Promise.resolve(undefined);
    });
    main();
    await flush();

    expect(document.querySelectorAll("#sidebar .row-host")).toHaveLength(0);
    chord("e");
    const addButton = document.querySelector<HTMLButtonElement>("#sidebar .sb-btn");
    expect(addButton).not.toBeNull();
    expect(document.activeElement).toBe(addButton);
    expect(document.activeElement?.classList.contains("sb-head-btn")).toBe(false);
  });

  it("closes an open host menu when the sidebar collapses", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    hostMenuButton("h1").click();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    chord("b");
    await flush();

    // ABSENCE, not invisibility: `display: none` alone would leave the
    // menu's listeners on `document` and `window` behind.
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  // With the sidebar already expanded, the collapse path
  // (`setSidebarCollapsed`) does not run, so `focusSidebar` closes the menu
  // itself. Otherwise the menu would stay open while the focus jumps to the
  // first host row below it, and a later Escape would miss the menu's handler
  // and restore a maximized tile instead.
  //
  // The ABSENCE of the menu is the whole assertion here, on purpose: the
  // Escape cannot be tested for this case. With the menu closed, an Escape
  // on the document rightly restores the tile (that is what
  // `onMaximizedEscapeKeydown` is for), so either way the tile comes back;
  // the only difference a test can see is whether the menu is still there.
  // The test below covers the other half: while the menu is open, its Escape
  // never reaches the document.
  it("also closes an open host menu when jumping into the expanded sidebar", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    hostMenuButton("h1").click();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    // EXPANDED, no `chord("b")` before: exactly the path that does not touch
    // `setSidebarCollapsed`.
    expect(document.getElementById("app")!.classList.contains("sidebar-collapsed")).toBe(false);
    chord("e");
    await flush();

    expect(document.querySelector('[role="menu"]')).toBeNull();
    // The focus jump is not affected: the handle's `closeMenu` gives no
    // focus back (`closeMenu(false)`), and `focusSidebar` sets it afterwards.
    expect(document.getElementById("sidebar")!.contains(document.activeElement)).toBe(true);
  });

  it("Escape in the menu leaves the maximized tile maximized", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    chord("m");
    await flush();
    hostMenuButton("h1").click();

    // From the menu entry, NOT through `escape()` on the document: the point
    // is that the event never arrives there.
    document.querySelector<HTMLElement>('[role="menuitem"]')!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await flush();

    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(maximizedTileTitle()).toBe("s1");
  });
});

// UX spec §8.1 and §8.2: the browser keys, the browser menu and the chords in
// fields, in the real wiring; `keyboard.test.ts` checks the single cases. Here
// the point is that `main()` attaches the listeners and removes them again on
// teardown.
describe("main: browser keys and key listeners", () => {
  async function startWithoutHosts(): Promise<void> {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([]);
      if (command === "list_ssh_keys" || command === "suggest_hosts") return Promise.resolve([]);
      return Promise.resolve(undefined);
    });
    main();
    await flush();
  }

  function press(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  }

  function rightClick(target: EventTarget): MouseEvent {
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    target.dispatchEvent(event);
    return event;
  }

  it("keeps F5, Ctrl+R and the browser menu out of the app", async () => {
    await startWithoutHosts();

    expect(press(document.body, { key: "F5" }).defaultPrevented).toBe(true);
    expect(press(document.body, { key: "r", ctrlKey: true }).defaultPrevented).toBe(true);
    expect(rightClick(document.body).defaultPrevented).toBe(true);
  });

  it("leaves Ctrl+R to the terminal, and its menu and its Ctrl+Shift keys to a text field", async () => {
    await startWithoutHosts();
    // The same `.xterm` stand-in as for Ctrl+Shift+V above, with the class by
    // which `keyboard.ts` recognizes xterm's helper textarea.
    const xtermRoot = document.createElement("div");
    xtermRoot.className = "xterm";
    const helperTextarea = document.createElement("textarea");
    helperTextarea.className = "xterm-helper-textarea";
    xtermRoot.appendChild(helperTextarea);
    const field = document.createElement("input");
    document.body.append(xtermRoot, field);

    expect(press(helperTextarea, { key: "r", ctrlKey: true }).defaultPrevented).toBe(false);
    expect(rightClick(field).defaultPrevented).toBe(false);
    expect(press(field, { key: "ArrowLeft", ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    // F5 is blocked in the field too; Ctrl+Shift+B has an action and runs.
    expect(press(field, { key: "F5" }).defaultPrevented).toBe(true);
    expect(document.getElementById("app")!.classList.contains("sidebar-collapsed")).toBe(false);
    expect(press(field, { key: "B", ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.getElementById("app")!.classList.contains("sidebar-collapsed")).toBe(true);
  });

  it("stopSessionStatusPoll removes the key listeners from document and window", async () => {
    await startWithoutHosts();
    expect(press(document.body, { key: "F5" }).defaultPrevented).toBe(true);

    stopSessionStatusPoll();

    expect(press(document.body, { key: "F5" }).defaultPrevented).toBe(false);
    expect(rightClick(document.body).defaultPrevented).toBe(false);
  });

  // The Escape listener skips an event with `defaultPrevented`. If the listener
  // of an earlier run stayed on `document`, it would restore its own, still
  // maximized tile first and call `preventDefault()`, and the current run would
  // get nothing.
  it("Escape: an earlier main() run with a maximized tile does not take the event from the current one", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    chord("m");
    expect(maximizedTileTitle()).toBe("s1");

    // A second run on a new DOM; the first one is left behind maximized.
    setupDom();
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    chord("m");
    expect(maximizedTileTitle()).toBe("s1");

    escape();

    expect(maximizedTileTitle()).toBeUndefined();
  });
});

// =====================================================================
// Ctrl+Shift+N creates a session on the host of the FOCUSED tile (item 1 of
// the target host chain, UX spec §7.9).
// =====================================================================

describe("main: keyboard -- Ctrl+Shift+N creates a session on the host of the focused tile", () => {
  it("opens the new-session dialog for the host of the focused tile and creates the session there", async () => {
    await setupTwoHostsThreeSessions();

    // h2 on purpose, not h1: for h1 "first host in state.hosts" and "the host
    // really meant" would be the same, so mixing them up would not show (the
    // same argument as in the lockInput test of `app-state.test.ts`).
    expandHost("h2");
    openViaSidebar("h2", "s3");
    await flush();
    expect(focusedTileTitle()).toBe("s3");

    chord("n");
    await flush();

    // The same dialog as the sidebar's "New session" button, with no second
    // path.
    const panel = document.querySelector(".dialog-panel");
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain("h2");

    // The directory tree in the dialog uses the SAME runtime ID as the
    // `create_session` below. Only a test of `main()` can see the choice
    // between the two ID spaces: `session-dialog.test.ts` mounts with a
    // made-up ID, so whether `main.ts` passes on the runtime ID or the
    // settings.toml ID does not show there.
    expect(invokeMock).toHaveBeenCalledWith(
      "list_directories",
      expect.objectContaining({ hostId: "r-h2" }),
    );

    const submit = Array.from(panel!.querySelectorAll("button")).find(
      (b) => b.textContent === "Create session",
    ) as HTMLButtonElement;
    submit.click();
    await flush();

    // The RUNTIME ID of h2: not the one of h1, and not the settings.toml ID.
    expect(invokeMock).toHaveBeenCalledWith(
      "create_session",
      expect.objectContaining({ hostId: "r-h2" }),
    );
  });

});

// UX spec §7.9: the target host of Ctrl+Shift+N is the first that applies of
// (1) the host of the focused occupied tile, (2) the host of the occupied tile
// focused last, (3) the sidebar's active host, if connected, (4) the only
// connected host, (5) otherwise quick open with the query "New session", or
// without a query when no host is connected. The block above covers item 1.
// The "New session" button in the empty grid takes the same chain, so that
// its tooltip "New session (Ctrl+Shift+N)" is true.
describe("main: Ctrl+Shift+N finds a target host (UX spec §7.9)", () => {
  function dialogTitle(): string | undefined {
    return document.querySelector(".dialog-panel .dialog-head h2")?.textContent ?? undefined;
  }

  function tileElement(index: number): HTMLElement {
    return document.querySelector<HTMLElement>(`#grid .tile[data-position="${index}"]`)!;
  }

  it("item 3: without a tile, the sidebar's active connected host", async () => {
    await setupTwoHostsThreeSessions();
    // h2 on purpose: h1 would also be the first host and so prove nothing.
    hostRow("h2").focus();

    chord("n");
    await flush();

    expect(dialogTitle()).toBe("New session on h2");
    expect(invokeMock).toHaveBeenCalledWith("list_directories", expect.objectContaining({ hostId: "r-h2" }));
  });

  it("item 4: when the sidebar's active host is disconnected, the only connected one", async () => {
    await setupTwoHostsThreeSessions();
    hostActionButton("h1", "Disconnect").click();
    await flush();
    hostRow("h1").focus();

    chord("n");
    await flush();

    expect(dialogTitle()).toBe("New session on h2");
  });

  // Item 5 with no connected host: the query "New session" would lead nowhere
  // ("No matches"), so quick open starts without a query and the
  // "Connect …" rows come first.
  it("item 5: with no connected host, quick open without a query, 'Connect …' first", async () => {
    setupSavedHost();
    main();
    await flush();

    chord("n");
    await flush();

    expect(dialogTitle()).toBe("Quick open");
    const input = document.querySelector<HTMLInputElement>(".dialog-panel .quick-open-input")!;
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    const first = document.querySelector<HTMLElement>(".dialog-panel .quick-open-option")!;
    expect(first.querySelector(".quick-open-label")?.textContent).toBe("Connect h1");
    expect(first.getAttribute("aria-selected")).toBe("true");
    expect(invokeMock).not.toHaveBeenCalledWith("list_directories", expect.anything());
  });

  it("item 5 also with two connected hosts when the active one is disconnected: the list offers both", async () => {
    const entries = [
      hostEntry({ id: "s-h1", label: "h1", hostname: "10.0.0.1" }),
      hostEntry({ id: "s-h2", label: "h2", hostname: "10.0.0.2" }),
      hostEntry({ id: "s-h3", label: "h3", hostname: "10.0.0.3" }),
    ];
    let reservations = 0;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve(entries);
      if (command === "begin_connect") return Promise.resolve(`r${++reservations}`);
      if (command === "list_sessions") return Promise.resolve(sessionList([]));
      if (command === "list_ssh_keys" || command === "suggest_hosts") return Promise.resolve([]);
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    await connectFromSidebar("h2");
    await connectFromSidebar("h3");
    // The sidebar's active host is h1, the first host, which is disconnected.

    chord("n");
    await flush();

    expect(dialogTitle()).toBe("Quick open");
    expect(
      Array.from(document.querySelectorAll(".dialog-panel .quick-open-option .quick-open-label"), (label) => label.textContent),
    ).toEqual(["New session on h2", "New session on h3"]);
  });

  it("when the focused tile closes, the neighbouring tile gets the focus, and Ctrl+Shift+N takes its host (item 1, grid spec 2026-10-19 §5.5)", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    expandHost("h2");
    openViaSidebar("h1", "s1");
    openViaSidebar("h2", "s3");
    await flush();
    expect(focusedTileTitle()).toBe("s3");

    chord("n");
    await flush();
    expect(dialogTitle()).toBe("New session on h2");
    escape();

    tileElement(1).querySelector<HTMLButtonElement>('.tile-btn[aria-label="Close terminal"]')!.click();
    await flush();
    expect(tileTitles()).toEqual(["s1"]);
    expect(focusedTileTitle()).toBe("s1");

    // The sidebar's active host is h2: without the focus in the neighbouring
    // tile, item 3 would take that host.
    hostRow("h2").focus();
    chord("n");
    await flush();
    expect(dialogTitle()).toBe("New session on h1");
  });

  it("the 'New session' button in the empty grid takes the same chain", async () => {
    await setupTwoHostsThreeSessions();
    hostRow("h2").focus();
    const button = document.querySelector<HTMLButtonElement>("#grid .grid-empty-card button.btn--primary")!;
    expect(button.title).toBe("New session (Ctrl+Shift+N)");

    // As in the real window: the click takes the focus from the sidebar's
    // active row, but the active host stays h2.
    button.focus();
    button.click();
    await flush();

    expect(dialogTitle()).toBe("New session on h2");
  });
});

// UX spec §7.4: after opening, the focus goes into the terminal. That `focusin`
// must not make the tile the target, or the next choice from the sidebar would
// replace the session just opened instead of filling the next free tile.
describe("main: tile target (UX spec §7.4)", () => {
  it("layout 4: two session choices from the sidebar fill two tiles", async () => {
    terminalHoisted.focusMovesDom = true;
    await setupTwoHostsThreeSessions();
    expandHost("h1");

    openViaSidebar("h1", "s1");
    await flush();
    // Precondition: the focus really is in the terminal of the first tile.
    expect(document.querySelector('#grid .tile[data-position="0"] .tile-terminal')!.contains(document.activeElement)).toBe(true);

    openViaSidebar("h1", "s2");
    await flush();

    expect(tileTitles()).toEqual(["s1", "s2"]);
  });
});

describe("main: the global error banner is not visible at the start", () => {
  // The same cause as for the banner of `host-key-prompt.ts` about a host key
  // that could not be saved (see its test): `mountGlobalErrorBanner` creates
  // the banner with `hidden = true`, but `[hidden]` is only a user-agent rule,
  // and an author rule with `display` always wins against it, whatever the
  // specificity. So styles.css sets `display: flex` only in
  // `.global-error-banner:not([hidden])`. The test loads the real
  // `src/styles.css` (the pattern of `terminal.test.ts`), not a copy of the
  // rule.
  beforeAll(() => {
    // @ts-expect-error 'process' is a Node global, see the comment at the top of the file
    const cssText = readFileSync(path.resolve(process.cwd(), "src/styles.css"), "utf-8");
    const styleEl = document.createElement("style");
    styleEl.textContent = cssText;
    document.head.appendChild(styleEl);
  });

  it("has computed display:none right after the start, before any error", async () => {
    invokeMock.mockImplementation((command: string) => {
      // `list_hosts: []` leads to the first run in the grid area
      // (`showFirstRunInGrid`), which calls `suggest_hosts` and
      // `list_ssh_keys`. Without array answers here, `first-run.ts` and
      // `host-form.ts` would fail on `undefined` with an unhandled rejection
      // that has nothing to do with THIS test.
      if (command === "list_hosts") return Promise.resolve([]);
      if (command === "suggest_hosts") return Promise.resolve([]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    const banner = document.querySelector(".global-error-banner") as HTMLElement;
    expect(banner).not.toBeNull();
    // Precondition: the attribute is set. The attribute alone proves nothing;
    // what decides is the CSS (see the comment above).
    expect(banner.hidden).toBe(true);
    // The actual assertion: the visible effect, not the attribute.
    expect(getComputedStyle(banner).display).toBe("none");
  });

  // The OTHER half of the same rule. The test above only guards "hidden stays
  // hidden". The base rule carries flex properties (`align-items`, `gap`) that
  // would silently stop working if the `:not([hidden])` rule were ever lost,
  // say through a mistyped selector. `host-key-prompt.test.ts` has the same
  // pair for `.host-key-persist-failure-banner`. The other banner tests in
  // this file check only `textContent` and `hidden`, which do not depend on
  // the cascade.
  it("has computed display:flex once an error is shown", async () => {
    const entry = hostEntry();
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([entry]);
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") return Promise.resolve("r1");
      if (command === "list_sessions") return Promise.resolve(sessionList(["s1"]));
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    const banner = document.querySelector(".global-error-banner") as HTMLElement;
    // Precondition in the same test: the banner starts hidden, so the check
    // below sees a real change.
    expect(getComputedStyle(banner).display).toBe("none");

    // A short way to `showGlobalError`: the terminal of an open session
    // reports an error (`GridOptions.onTerminalError`). A click on a session
    // of a disconnected host does not lead here, because it connects the host
    // (UX spec §7.3), and neither does "New session", which is disabled on a
    // disconnected host.
    hostActionButton("h1", "Connect").click();
    await flush();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    terminalHoisted.errorByKey.get("r1/s1")!({ kind: "input", detail: "no terminal open for this session" });

    expect(banner.hidden).toBe(false);
    expect(getComputedStyle(banner).display).toBe("flex");
  });
});

describe("main: probe after a lost terminal", () => {
  it("leaves the host connected when it still answers", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    invokeMock.mockClear();

    terminalHoisted.lostByKey.get("r-h1/s1")!();
    await flush();

    // The connection lives; only this channel is dead. The host must NOT be
    // shown as failed.
    expect(hostIndicatorClass("h1")).toContain("ind-on");
  });

  it("shows a list error without claiming that the host transport failed", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();

    invokeMock.mockImplementation((command: string) => {
      if (command === "list_sessions") return Promise.reject(new Error("transport closed"));
      return Promise.resolve(undefined);
    });

    terminalHoisted.lostByKey.get("r-h1/s1")!();
    await flush();

    expect(hostIndicatorClass("h1")).toContain("ind-on");
    // The error text is PASSED ON, not invented; otherwise "Copy diagnostics"
    // has nothing to copy.
    expect(hostRow("h1").parentElement!.textContent).toContain("transport closed");
  });

  // A channel that never comes into being: `open_terminal` runs
  // asynchronously AFTER the mount. If it fails (say, the session is gone by
  // now), a banner alone is not enough: the tile would still show a terminal
  // that seems to take input, so it gets the lock strip.
  it("locks the tile when open_terminal is refused after the mount", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    invokeMock.mockClear();

    const strip = () =>
      Array.from(document.querySelectorAll<HTMLElement>("#grid .tile")).find(
        (el) => el.querySelector(".tile-title")?.textContent === "s1",
      )?.querySelector<HTMLElement>(".tile-lock");
    expect(strip()?.hidden).toBe(true);

    terminalHoisted.openFailedByKey.get("r-h1/s1")!();
    await flush();

    expect(strip()?.hidden).toBe(false);
    // And explicitly WITHOUT a probe, unlike `onConnectionLost`: that ONE
    // `open_terminal` was refused says nothing about the host. The most
    // common reason is "this tmux session no longer exists", and the host
    // answers fine meanwhile.
    expect(invokeMock.mock.calls.filter(([c]) => c === "list_sessions")).toHaveLength(0);
    expect(hostIndicatorClass("h1")).toContain("ind-on");
  });

  it("a channel limit gets its own sentence; the tile closes instead of staying as Disconnected (grid spec 2026-10-19 §8.3)", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    const detail = "Terminal operation failed during Admission: Capacity";
    terminalHoisted.errorByKey.get("r-h1/s1")!({ kind: "open", detail });
    terminalHoisted.openFailedByKey.get("r-h1/s1")!();
    await flush();
    expect(tileTitles()).toEqual([]);
    const banner = document.querySelector<HTMLElement>(".global-error-banner")!;
    expect(banner.hidden).toBe(false);
    expect(banner.classList.contains("global-error-banner--neutral")).toBe(false);
    expect(banner.textContent).toContain("h1 has no free terminal channel right now. Close a terminal and try again.");
    expect(sessionButton("h1", "s1").querySelector(".ind-warn")).toBeNull();
  });

  it("probes only ONCE when several terminals are lost at the same time", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    openViaSidebar("h1", "s2");
    await flush();
    invokeMock.mockClear();

    // The usual case of a real break: ALL terminals of this host die at once.
    // Without the check for a probe in flight (`hostProbesInFlight` in
    // main.ts), each tile would run its own `list_sessions` over a connection
    // that may not answer any more.
    terminalHoisted.lostByKey.get("r-h1/s1")!();
    terminalHoisted.lostByKey.get("r-h1/s2")!();
    await flush();

    const probes = invokeMock.mock.calls.filter(([c]) => c === "list_sessions");
    expect(probes).toHaveLength(1);
  });

  it("does not probe at all when the host is not 'connected'", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();

    // "Disconnect" sets the state to `disconnected`, a state the user has just
    // chosen. Without a live connection there is nothing to ask
    // (`sessionConnection` in `state/session-lists.ts`).
    hostActionButton("h1", "Disconnect").click();
    await flush();
    invokeMock.mockClear();

    terminalHoisted.lostByKey.get("r-h1/s1")!();
    await flush();

    expect(invokeMock.mock.calls.filter(([c]) => c === "list_sessions")).toHaveLength(0);
  });

  it("does not mark a host that has reconnected meanwhile as failed", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();

    // The probe fails only AFTER the user has reconnected: a slow rejection
    // must not write over the state of the new connection. `refreshSessions`
    // drops it, because the answer belongs to an older connection
    // (`isCurrentConnection` in `state/session-lists.ts` compares the connect
    // generation).
    //
    // ONLY the FIRST `list_sessions` call hangs, later ones answer normally,
    // so `rejectProbe` stays the rejection of EXACTLY this probe. After a
    // successful `connect_host`, `connectHost` (main.ts) calls
    // `refreshSessions` itself. A trap set anew on every call would then point
    // at THAT call's promise: the rejection would land in its `catch`, the
    // probe's promise would stay open for ever, and the test would pass
    // without ever reaching the guard. A counter instead of a second promise
    // variable: the same pattern as `connectCalls` and `listHostsCalls` further
    // up.
    let rejectProbe!: (reason: Error) => void;
    let sessionCalls = 0;
    invokeMock.mockImplementation((command: string, rawArgs?: unknown) => {
      const args = rawArgs as Record<string, unknown> | undefined;
      if (command === "list_sessions") {
        if (++sessionCalls > 1) return Promise.resolve(sessionList(["s1", "s2"]));
        return new Promise((_resolve, reject) => {
          rejectProbe = reject;
        });
      }
      if (command === "begin_connect") return Promise.resolve("r-h1");
      if (command === "connect_host") {
        const spec = args?.spec as { hostname: string } | undefined;
        return Promise.resolve(spec?.hostname === "10.0.0.1" ? "r-h1" : "r-h2");
      }
      return Promise.resolve(undefined);
    });

    terminalHoisted.lostByKey.get("r-h1/s1")!();
    await flush();

    // Precondition, so that this test cannot pass quietly without doing
    // anything: the probe has really been sent and hangs.
    expect(sessionCalls).toBe(1);

    hostActionButton("h1", "Disconnect").click();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();

    // Second precondition: the host is "connected" again. So a check of the
    // host state alone cannot drop the late rejection at THIS moment; only
    // the check that the answer belongs to the current connection can.
    expect(hostIndicatorClass("h1")).toContain("ind-on");

    rejectProbe(new Error("zu spaet"));
    await flush();

    expect(hostIndicatorClass("h1")).not.toContain("ind-fail");
    // The negative assertion alone would also pass if the row or the
    // indicator class vanished altogether, so the intended end state stands
    // next to it as a POSITIVE one. The precondition further up does not
    // cover this: it runs BEFORE `rejectProbe`.
    expect(hostIndicatorClass("h1")).toContain("ind-on");
  });

  it("does not mark a host as failed that the user disconnected during the probe", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();

    // The user presses "Disconnect" while the probe hangs, and does NOT
    // reconnect. The connect generation cannot catch this: `onDisconnectHost`
    // raises it only in its `connecting` branch, and a connected host is
    // disconnected without a change. What drops the late rejection is the
    // rest of `isCurrentConnection` (`state/session-lists.ts`): the host is no
    // longer "connected" and has no runtime ID.
    //
    // The same mock as in the test above: ONLY the FIRST `list_sessions` call
    // hangs, so `rejectProbe` is the rejection of EXACTLY this probe (see the
    // reason there).
    let rejectProbe!: (reason: Error) => void;
    let sessionCalls = 0;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_sessions") {
        if (++sessionCalls > 1) return Promise.resolve(sessionList(["s1", "s2"]));
        return new Promise((_resolve, reject) => {
          rejectProbe = reject;
        });
      }
      return Promise.resolve(undefined);
    });

    terminalHoisted.lostByKey.get("r-h1/s1")!();
    await flush();

    // Precondition, so that this test cannot pass quietly without doing
    // anything: the probe has really been sent and hangs.
    expect(sessionCalls).toBe(1);

    hostActionButton("h1", "Disconnect").click();
    await flush();

    // Second precondition: the host is "disconnected", and its connect
    // generation has NOT changed. So it is the host's state, not the
    // generation, that has to drop the late rejection.
    expect(hostIndicatorClass("h1")).toContain("ind-off");

    rejectProbe(new Error("zu spaet"));
    await flush();

    // The user chose this state; the probe must not turn it into a "failed"
    // that looks like a fault.
    expect(hostIndicatorClass("h1")).not.toContain("ind-fail");
    expect(hostIndicatorClass("h1")).toContain("ind-off");
  });
});

describe("main: freshness guard of the session list", () => {
  it("an overtaken list_sessions answer does not close the tile of the newer session", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s2");
    await flush();

    // Precondition: the tile in question is really there.
    expect(tileTitles()).toContain("s2");

    // ONLY the FIRST `list_sessions` call hangs (the same pattern and reason
    // as in the reconnect test of the probe above: a trap set anew on every
    // call would end up pointing at the promise of a LATER call). This first
    // one is the OLDER refresh, and it answers with the shorter list, without
    // `s2`.
    let resolveStale!: (listed: SessionListDto) => void;
    let sessionCalls = 0;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_sessions") {
        if (++sessionCalls > 1) return Promise.resolve(sessionList(["s1", "s2"]));
        return new Promise<SessionListDto>((resolve) => {
          resolveStale = resolve;
        });
      }
      return Promise.resolve(undefined);
    });

    hostActionButton("h1", "Reload sessions").click();
    await flush();
    // Precondition: the older refresh has been sent and hangs.
    expect(sessionCalls).toBe(1);

    // The newer refresh runs through and writes the list WITH `s2`. In the
    // app this newer write is typically `createSession`'s own `list_sessions`
    // round; the guard is the same, because `createSession` writes through
    // `writeSessionRecords`, which raises the same revision
    // (`sessionListVersionByHostId`).
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    expect(sessionCalls).toBe(2);

    resolveStale(sessionList(["s1"]));
    await flush();

    // Without the guard the old answer would now write `["s1"]`: `s2` would
    // count as vanished, `setSessionRecords` would close its tile,
    // `grid.ts::reconcile` would dispose the handle, which sends
    // `close_terminal`, and the terminal the user just opened would be gone.
    expect(tileTitles()).toContain("s2");
    // And the session is still in the sidebar too.
    expect(() => sessionButton("h1", "s2")).not.toThrow();
  });

  it("a probe answer overtaken by a newer list leaves the host connected", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();

    let resolveStale!: (listed: SessionListDto) => void;
    let sessionCalls = 0;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_sessions") {
        if (++sessionCalls > 1) return Promise.resolve(sessionList(["s1", "s2"]));
        return new Promise<SessionListDto>((resolve) => {
          resolveStale = resolve;
        });
      }
      return Promise.resolve(undefined);
    });

    // Here the hanging refresh belongs to the PROBE (a lost terminal).
    terminalHoisted.lostByKey.get("r-h1/s1")!();
    await flush();
    expect(sessionCalls).toBe(1);

    // A newer write overtakes the probe ...
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    expect(sessionCalls).toBe(2);

    // ... and then the host answers the probe after all: SUCCESSFULLY, only
    // out of date.
    resolveStale(sessionList(["s1"]));
    await flush();

    // The host HAS answered, so it is alive. The guard skips the write, but a
    // skipped write is no failure of the host: `refreshSessions` still
    // returns `{ ok: true }` for it.
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(hostIndicatorClass("h1")).not.toContain("ind-fail");
  });

  it("keeps the tile of a session created during the probe", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();

    // The race in its REAL form: the newer write is `createSession`'s own
    // `list_sessions` round, not a second `refreshSessions`. That is why the
    // guard's revision goes up on every write of the list and when a create
    // or kill starts, not on queries sent. A counter that only
    // `refreshSessions` raised would miss this case, and the test above (two
    // refreshes) would not notice.
    let resolveStale!: (listed: SessionListDto) => void;
    let sessionCalls = 0;
    invokeMock.mockImplementation((command: string, rawArgs?: unknown) => {
      const args = rawArgs as Record<string, unknown> | undefined;
      if (command === "list_sessions") {
        if (++sessionCalls > 1) return Promise.resolve(sessionList(["s1", "s2", "s3new"]));
        return new Promise<SessionListDto>((resolve) => {
          resolveStale = resolve;
        });
      }
      if (command === "create_session") return Promise.resolve("s3new");
      // The dialog's directory tree calls this when it opens; the generic
      // `undefined` answer below would give an unhandled rejection that has
      // nothing to do with this test (see the same comment in
      // `setupTwoHostsThreeSessions`).
      if (command === "list_directories") {
        return Promise.resolve({ path: (args?.path as string) || "/tmp", entries: [] });
      }
      return Promise.resolve(undefined);
    });

    // The probe sends its query and hangs (a stalling connection).
    terminalHoisted.lostByKey.get("r-h1/s1")!();
    await flush();
    expect(sessionCalls).toBe(1);

    // Meanwhile the user creates a session. The host is still "connected", so
    // the dialog opens.
    hostActionButton("h1", "New session").click();
    await flush();
    const panel = document.querySelector(".dialog-panel");
    expect(panel).not.toBeNull();
    const submit = Array.from(panel!.querySelectorAll("button")).find(
      (b) => b.textContent === "Create session",
    ) as HTMLButtonElement;
    submit.click();
    await flush();

    // Precondition: the new session really got its tile.
    expect(tileTitles()).toContain("s3new");

    // Now the answer from before arrives, without `s3new`.
    resolveStale(sessionList(["s1", "s2"]));
    await flush();

    expect(tileTitles()).toContain("s3new");
    expect(() => sessionButton("h1", "s3new")).not.toThrow();
    // And the host stays connected: the probe got an answer.
    expect(hostIndicatorClass("h1")).toContain("ind-on");
  });
});

// The PAINT ORDER of the overlays: the stacking ladder in styles.css. Real
// stacking (what paints over what) cannot be observed under jsdom, but the
// computed `z-index` can, as long as the file states it literally (jsdom's
// `getComputedStyle` does NOT resolve `var()`; see the comment at the ladder
// in styles.css). So the test checks the ORDER of the layers, not their
// values: moving the whole ladder must not fail it, a tie or an inversion
// must.
//
// Loads the REAL content of `src/styles.css` (the pattern of
// `terminal.test.ts`), not a copy.
describe("main: the stacking ladder in styles.css", () => {
  beforeAll(() => {
    // @ts-expect-error 'process' is a Node global, see the comment at the top of the file
    const cssText = readFileSync(path.resolve(process.cwd(), "src/styles.css"), "utf-8");
    const styleEl = document.createElement("style");
    styleEl.textContent = cssText;
    document.head.appendChild(styleEl);
  });

  it("puts the host key prompt over the dialog overlay, and both banners over them", () => {
    // Both roots FILLED: the rules apply to `:not(:empty)`, so an empty root
    // has no z-index at all (and `Number("auto")` would be NaN; every
    // comparison below would then fail, which is right).
    document.body.innerHTML = `
      <div id="host-key-prompt-root"><div class="host-key-prompt"></div></div>
      <div id="dialog-root"><div class="dialog-panel"></div></div>
      <div class="global-error-banner"></div>
      <div class="host-key-persist-failure-banner"></div>
    `;

    const layer = (selector: string): number => {
      const el = document.querySelector(selector);
      if (!el) throw new Error(`element not found: ${selector}`);
      return Number(getComputedStyle(el).zIndex);
    };

    const dialog = layer("#dialog-root");
    const prompt = layer("#host-key-prompt-root");
    const errorBanner = layer(".global-error-banner");
    const persistBanner = layer(".host-key-persist-failure-banner");

    // Precondition: all four layers are set at all; otherwise the assertions
    // below would compare NaN with NaN and claim nothing.
    for (const value of [dialog, prompt, errorBanner, persistBanner]) {
      expect(Number.isNaN(value)).toBe(false);
    }

    // The host key prompt MUST lie on top; a tie is not enough. On a tie the
    // document order decides, and `#dialog-root` comes later in index.html:
    // a prompt raised while connecting from the "Add host" dialog would lie
    // under the dialog and could not be answered.
    expect(prompt).toBeGreaterThan(dialog);
    // An error that arrives asynchronously must not land behind either
    // overlay.
    expect(errorBanner).toBeGreaterThan(dialog);
    expect(errorBanner).toBeGreaterThan(prompt);
    // The banner for a host key that could not be saved, the aftermath of the
    // decision on layer 200, stays on top.
    expect(persistBanner).toBeGreaterThan(errorBanner);
  });

  it("puts the host menu over the sticky host row and under the dialog overlay", () => {
    document.body.innerHTML = `
      <div id="dialog-root"><div class="dialog-panel"></div></div>
      <div class="ab-row row-host"></div>
      <div class="sb-menu"></div>
    `;

    const layer = (selector: string): number => {
      const el = document.querySelector(selector);
      if (!el) throw new Error(`element not found: ${selector}`);
      return Number(getComputedStyle(el).zIndex);
    };

    const dialog = layer("#dialog-root");
    const stickyHostRow = layer(".row-host");
    const hostMenu = layer(".sb-menu");

    // Precondition as above: all three layers are set at all; otherwise the
    // assertions below would compare NaN with NaN.
    for (const value of [dialog, stickyHostRow, hostMenu]) {
      expect(Number.isNaN(value)).toBe(false);
    }

    // The menu opens from the action bar over the session rows AND over the
    // sticky host row below it; a menu that a pinned row paints through
    // would be unreadable.
    expect(hostMenu).toBeGreaterThan(stickyHostRow);
    // And under the dialog: while a dialog is open `#app` is inert, so no menu
    // can be open. Should one stay anyway, the dialog must cover it, not the
    // other way round.
    expect(dialog).toBeGreaterThan(hostMenu);
  });
});

// --- The host identity stays fixed ---
//
// `host.id` is always the settings.toml ID; the runtime ID of a connection
// lives next to it in `host.runtimeId`. `host.id` is part of EVERY focus key
// of the sidebar and EVERY tile key, so a connect that changed it would move
// the identity of the host row away under the user.

/** The "Retry" button in the notice of a failed host. Throws loudly instead
 * of silently missing: without the notice, a test would check a connect
 * attempt that never fired. */
function hostRetryButton(label: string): HTMLButtonElement {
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
function setupSavedHost(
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

describe("main: the host identity stays fixed", () => {
  it("keeps the host row's key through a successful connect and still runs list_sessions on the runtime ID", async () => {
    setupSavedHost();
    main();
    await flush();

    // Precondition: before connecting, the row carries the settings.toml ID.
    expect(hostRow("h1").dataset.focusKey).toBe("host:s1:row");

    hostActionButton("h1", "Connect").click();
    await flush();

    // Precondition: really connected; otherwise there would be no runtime ID
    // at all, and the test would check the harmless case.
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    // The core: the identity that ALL focus and tile keys depend on stays
    // fixed.
    expect(hostRow("h1").dataset.focusKey).toBe("host:s1:row");
    // And the call that means a LIVE CONNECTION still runs on the runtime ID:
    // the translation is there, only not in `host.id`.
    expect(invokeMock).toHaveBeenCalledWith("list_sessions", { hostId: "r1", includeDefault: true });
    expect(invokeMock).not.toHaveBeenCalledWith("list_sessions", { hostId: "s1" });
  });

  it("returns keyboard focus to the host when Connect leaves the toolbar", async () => {
    setupSavedHost();
    main();
    await flush();

    const toggle = hostActionButton("h1", "Connect");
    toggle.focus();
    // Precondition: the focus really is there (jsdom only focuses elements
    // that are in the document).
    expect(document.activeElement).toBe(toggle);

    toggle.click();
    await flush();

    // The sidebar keeps the focus across a redraw by the VALUE of
    // `data-focus-key` (`render()` in `sidebar.ts`), and `host.id` is part
    // of that value. If connecting changed `host.id`, the sidebar would find
    // neither the remembered key nor the host row in the new tree, and the
    // focus would fall back to `<body>` in the middle of an ordinary action.
    expect(document.activeElement).toBe(hostRow("h1"));
  });

  it("disconnects the previous runtime ID when connecting again", async () => {
    // The second connect MUST come from "failed", not from Disconnect ->
    // Connect: there `onDisconnectHost` has already called `disconnect_host`
    // with the old runtime ID, so the assertion below would hold without the
    // disconnect step in `connectHost`, and the leaked transport would go
    // untested.
    const fixture = setupSavedHost({ failSessionCall: 2 });
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();

    // Precondition: the terminal really was mounted with the first runtime
    // ID.
    const lost = terminalHoisted.lostByKey.get("r1/s1");
    expect(lost).toBeDefined();
    lost!();
    emitTransportLost("r1");
    await flush();

    // Precondition: the host is no longer connected, and the runtime ID "r1"
    // was NOT dropped on the way (the tile stays). Nothing
    // may have been disconnected yet, or the assertion below would say
    // nothing.
    expect(hostIndicatorClass("h1")).not.toContain("ind-on");
    expect(invokeMock).not.toHaveBeenCalledWith("disconnect_host", { hostId: "r1" });

    // The agent host reconnects by itself (UX spec §5.4); between two
    // attempts "Connect" is the way by hand, as "Retry" is otherwise.
    hostActionButton("h1", "Connect").click();
    await flush();

    // The core: the old russh session is closed. Without this step every
    // loss-and-retry cycle would pile up one session with its keepalive until
    // the program ends; `disconnect_host_impl` is the only place that takes a
    // ready transport out of the backend's table.
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "r1" });
    // And there really was a second attempt.
    expect(fixture.connects()).toBe(2);
  });

  // "connecting" is not only the very first connect: a host can be in this
  // state with an OLD runtime ID and open tiles (loss -> "failed" -> connect
  // again). "Disconnect" must then close the old transport and clear the
  // tile, as in any other state.
  it("cleans up on disconnect even while the host is connecting again", async () => {
    setupSavedHost({ failSessionCall: 2, hangConnectFrom: 2 });
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    terminalHoisted.lostByKey.get("r1/s1")!();
    emitTransportLost("r1");
    await flush();
    expect(hostIndicatorClass("h1")).not.toContain("ind-on");

    // As in the test above: "Connect" is the way by hand during the
    // reconnect series (UX spec §5.4).
    hostActionButton("h1", "Connect").click();
    await flush();

    // Preconditions: the second attempt really hangs, the tile is still
    // there, and nothing has been disconnected yet.
    expect(hostIndicatorClass("h1")).toContain("ind-connecting");
    expect(tileTitles()).toContain("s1");
    invokeMock.mockClear();

    hostActionButton("h1", "Disconnect").click();
    await flush();

    // Both belong together, and they are what "disconnect" means in this
    // program: the old transport closes, and the tile attached to it is
    // cleared.
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "r1" });
    expect(tileTitles()).not.toContain("s1");
  });

  it("disconnects a failed host too when removing it", async () => {
    setupSavedHost({ failSessionCall: 2 });
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    terminalHoisted.lostByKey.get("r1/s1")!();
    emitTransportLost("r1");
    await flush();
    // Not connected, and in its reconnect series (UX spec §5.4) the host
    // still carries "r1".
    expect(hostIndicatorClass("h1")).not.toContain("ind-on");

    hostMenuItem("h1", "Remove…").click();
    const confirmButton = Array.from(
      document.querySelectorAll<HTMLElement>(".host-confirm-remove button"),
    ).find((b) => b.textContent === "Remove");
    if (!confirmButton) throw new Error('confirm bar for host "h1" did not open');
    confirmButton.click();
    await flush();

    // A failed host can still carry a runtime ID; once it is removed, no
    // view could reach its transport any more.
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "r1" });
    expect(invokeMock).toHaveBeenCalledWith("remove_host", { id: "s1" });
  });

  // All tests above connect through the SIDEBAR. The other way to a
  // connected host, the first run and "Add host", both through
  // `handleHostReady`, must keep the same invariant; a `host.id = runtimeId`
  // there would not show in any of them.
  it("keeps the settings.toml ID as the identity when the first run adds the host", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([]);
      if (command === "suggest_hosts") return Promise.resolve([]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") return Promise.resolve("r1");
      if (command === "run_preflight") {
        return Promise.resolve({
          platform: "linux",
          platform_ok: true,
          tools_checked: true,
          tmux_version: "3.4",
          tmux_ok: true,
          has_base64: true,
          socket_dir_writable: true,
          blocking_problem: null,
        });
      }
      // `add_host` returns the saved entry WITH the settings.toml ID, which
      // differs from "r1".
      if (command === "add_host") return Promise.resolve(hostEntry({ id: "s1", label: "h1" }));
      if (command === "list_sessions") return Promise.resolve(sessionList(["s1"]));
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    // The first run in the grid area: no host is saved, so the form is
    // shown at once.
    const view = document.querySelector<HTMLElement>("#grid .host-form-view");
    if (!view) throw new Error("first-run form is not mounted in the grid area");
    fillHostForm(view, "192.0.2.10", "m", "22");
    chooseAgentAuth(view);
    view.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();

    const continueButton = Array.from(document.querySelectorAll<HTMLButtonElement>("#grid button")).find(
      (b) => b.textContent === "Save host",
    );
    if (!continueButton) throw new Error("preflight did not offer 'Save host'");
    continueButton.click();
    await flush();

    // The same assertion as on the sidebar path, at the same observable
    // place: the ID inside every focus key is the settings.toml ID.
    expect(hostRow("h1").dataset.focusKey).toBe("host:s1:row");
    // And the session list still runs on the runtime ID. Both halves
    // together: without the first the identity would go unchecked, without
    // the second `handleHostReady` could lose the translation, and the list
    // would stay empty without a word.
    expect(invokeMock).toHaveBeenCalledWith("list_sessions", { hostId: "r1", includeDefault: true });
    expect(invokeMock).not.toHaveBeenCalledWith("list_sessions", { hostId: "s1" });
  });

  it("runs create_session on the runtime ID while the sidebar keeps the host under its settings.toml ID", async () => {
    setupSavedHost();
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();

    hostActionButton("h1", "New session").click();
    await flush();
    const panel = document.querySelector(".dialog-panel");
    expect(panel).not.toBeNull();
    const submit = Array.from(panel!.querySelectorAll("button")).find(
      (b) => b.textContent === "Create session",
    ) as HTMLButtonElement;
    submit.click();
    await flush();

    // `name: null`: a name left empty lets the backend choose one.
    expect(invokeMock).toHaveBeenCalledWith("create_session", {
      hostId: "r1",
      cwd: expect.any(String),
      name: null,
    });
    expect(hostRow("h1").dataset.focusKey).toBe("host:s1:row");
  });

  // The error kind arrives STRUCTURED (`SessionError` in `commands.rs`).
  // Without it the frontend would have to match prose the backend writes, a
  // coupling that breaks silently at the next change of wording.
  it("shows a DIFFERENT sentence for a duplicate name than for other errors", async () => {
    async function createWith(error: unknown): Promise<string> {
      setupDom();
      setupSavedHost();
      main();
      await flush();
      hostActionButton("h1", "Connect").click();
      await flush();

      const previous = invokeMock.getMockImplementation();
      invokeMock.mockImplementation(((command: string, args: never) => {
        if (command === "create_session") return Promise.reject(error);
        // The directory tree in the dialog keeps running: without this line
        // it throws on an undefined answer, and the test would fail on
        // something other than the message.
        return previous?.(command, args) ?? Promise.resolve(undefined);
      }) as typeof invoke);

      hostActionButton("h1", "New session").click();
      await flush();
      const panel = document.querySelector(".dialog-panel")!;
      const nameField = panel.querySelector<HTMLInputElement>("input[name=sessionName]")!;
      nameField.value = "deploy";
      (
        Array.from(panel.querySelectorAll("button")).find(
          (b) => b.textContent === "Create session",
        ) as HTMLButtonElement
      ).click();
      await flush();
      return globalErrorText();
    }

    const duplicate = await createWith({
      kind: "duplicate",
      message: 'a session named "deploy" already exists on this host',
    });
    const other = await createWith({ kind: "other", message: "no route to host" });

    expect(duplicate).toContain("deploy");
    expect(duplicate).not.toBe(other);
    // The raw text is not in the banner but behind "Copy details" (UX spec
    // §10); the block on messages that name an action and keep the raw text
    // checks that.
    expect(other).not.toContain("no route to host");
  });
});

// --- A failed "Edit" leaves no host that only looks connected ---
//
// "Save" saves FIRST and disconnects only after that (UX spec §7.7). If
// `update_host` fails, nothing has happened to the host, and the view must
// say exactly that: still connected, the tile without a lock.
describe("main: a failed 'Edit' leaves no host that only looks connected", () => {
  it("leaves the connection and the tile alone when saving fails", async () => {
    let connects = 0;
    invokeMock.mockImplementation((command: string, rawArgs?: unknown) => {
      const args = rawArgs as Record<string, unknown> | undefined;
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve(`r${connects + 1}`);
      if (command === "connect_host") return Promise.resolve(`r${++connects}`);
      if (command === "list_sessions") return Promise.resolve(sessionList(["s1"]));
      // A failed atomic update leaves the original saved host intact.
      if (command === "update_host") return Promise.reject(new Error("read-only file system"));
      if (command === "list_directories") {
        return Promise.resolve({ path: (args?.path as string) || "/tmp", entries: [] });
      }
      return Promise.resolve(undefined);
    });

    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();

    // Preconditions: connected, with a visible tile; without both this test
    // could not check what its title says.
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(tileTitles()).toContain("s1");

    hostMenuItem("h1", "Edit…").click();
    await flush();
    submitEditForm("10.0.0.9");
    await flush();

    // Nothing is disconnected: host, tile and terminal stay as they were.
    expect(invokeMock).not.toHaveBeenCalledWith("disconnect_host", expect.anything());
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(tileTitles()).toContain("s1");
    const strip = Array.from(document.querySelectorAll<HTMLElement>("#grid .tile")).find(
      (tile) => tile.querySelector(".tile-title")?.textContent === "s1",
    )?.querySelector<HTMLElement>(".tile-lock");
    expect(strip?.hidden).toBe(true);
    // And the host is still there (its entry stayed saved); otherwise the
    // checks above would only show that nothing exists any more.
    expect(() => hostRow("h1")).not.toThrow();
  });
});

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
async function connectExpandThenDisconnect(): Promise<void> {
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

function globalErrorText(): string {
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
function focusCount(key: string): number {
  return terminalHoisted.focusCountByKey.get(key) ?? 0;
}

describe("main: the keyboard focus follows the tile", () => {
  it("puts the focus into the terminal of the second visible tile on Ctrl+Shift+2", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    openViaSidebar("h1", "s2");
    await flush();

    const beforeS1 = focusCount("r-h1/s1");
    const beforeS2 = focusCount("r-h1/s2");

    chord("2");
    await flush();

    expect(focusCount("r-h1/s2")).toBe(beforeS2 + 1);
    expect(focusCount("r-h1/s1")).toBe(beforeS1);
  });

  it("puts the focus into the newly mounted terminal when a session is opened from the sidebar", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    const before = focusCount("r-h1/s2");

    openViaSidebar("h1", "s2");
    await flush();

    expect(focusCount("r-h1/s2")).toBe(before + 1);
  });

  it("does NOT take the focus when a session list arrives in the background", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();

    // The refresh is sent and HANGS, so the focus can then be put where the
    // user would have it, and the answer arrives only once it is there. (A
    // click on "Reload sessions" after focusing would move the focus in the
    // window itself, so it cannot be the trigger here.)
    let resolveList!: (listed: SessionListDto) => void;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_sessions") {
        return new Promise<SessionListDto>((resolve) => {
          resolveList = resolve;
        });
      }
      return Promise.resolve(undefined);
    });
    hostActionButton("h1", "Reload sessions").click();
    await flush();

    // A precondition without which this test could check nothing: there is
    // a focused tile with a mounted terminal at all. With `focusedTile ===
    // null` (the start value), the WRONG implementation, focusing on every
    // render, would do nothing either; the test would pass without checking
    // anything.
    expect(state1FocusedTileHasTerminal()).toBe(true);
    const before = focusCount("r-h1/s1");
    const sidebarButton = hostActionButton("h1", "New session");
    sidebarButton.focus();
    expect(document.activeElement).toBe(sidebarButton);

    // Now the list arrives: a full render without the user doing anything.
    resolveList(sessionList(["s1", "s2"]));
    await flush();

    // The wish for focus travels with the ACTION, not with the state. A
    // `focus()` in `render()` or `reconcile` would pass the two tests above
    // and still pull the cursor out of the sidebar while the user types.
    expect(focusCount("r-h1/s1")).toBe(before);
    expect(document.activeElement).toBe(hostActionButton("h1", "New session"));
  });
});

/** Does the tile that shows the focus frame carry a session at all? Asked
 * through the DOM, because `main.test.ts` has no handle on the `AppState` of
 * this run: `grid.ts` sets `.tile.focused` exactly for `state.focusedTile`,
 * and a title that is not empty means a session is assigned there (on a
 * connected host, with its terminal mounted). */
function state1FocusedTileHasTerminal(): boolean {
  const title = document.querySelector("#grid .tile.focused .tile-title")?.textContent ?? "";
  return title.length > 0;
}

describe("main: a session of a disconnected host: the keyboard opens nothing, a click connects first", () => {
  // UX spec §7.3: a click connects the host like "Connect" and opens the
  // session as soon as the list contains it; no "Connect to 'h1'" message
  // appears.
  it("connects on a click on the session row, then opens the session with the focus", async () => {
    await connectExpandThenDisconnect();
    const connects = () => invokeMock.mock.calls.filter(([command]) => command === "connect_host").length;
    expect(connects()).toBe(1);

    openViaSidebar("h1", "s1");
    await flush();

    expect(connects()).toBe(2);
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(tileTitles()).toContain("s1");
    // The click was the user's intent: the focus follows into the tile.
    expect(focusCount("r2/s1")).toBe(1);
    expect(globalErrorText()).not.toContain("Connect to 'h1'");
  });

  it("session.next never opens a session, not even one of a disconnected host (grid spec 2026-10-19 §5.7)", async () => {
    await connectExpandThenDisconnect();
    const connects = () => invokeMock.mock.calls.filter(([command]) => command === "connect_host").length;
    expect(connects()).toBe(1);

    chord("ArrowDown");
    await flush();

    expect(tileTitles()).toEqual([]);
    expect(connects()).toBe(1);
  });

  // The other half of the same question: a guard must not shut out a mere
  // focus change. Both tests above use `disconnected`, where the disconnect
  // has closed the host's tiles. With `failed` the tile stays (see
  // `Host.runtimeId`), and the user must be able to come back to it.
  it("switches to a tile already visible, even when the host has failed", async () => {
    setupSavedHost({ failSessionCall: 2 });
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    terminalHoisted.lostByKey.get("r1/s1")!();
    emitTransportLost("r1");
    await flush();

    // Preconditions: the host has no connection (it reconnects by itself,
    // UX spec §5.4) AND the tile is still there.
    expect(hostIndicatorClass("h1")).not.toContain("ind-on");
    expect(tileTitles()).toContain("s1");
    const before = focusCount("r1/s1");

    chord("1");
    await flush();

    // A mere focus change, no placement: Ctrl+Shift+1 focuses the tile at
    // position 1 (grid spec 2026-10-19 §5.7). No guard on the host state may
    // stand in the way, or the tile could not be reached by keyboard.
    expect(focusCount("r1/s1")).toBe(before + 1);
    expect(globalErrorText()).not.toContain("Connect to 'h1'");
    expect(tileTitles()).toContain("s1");
  });

  // Guards that do not send the backend call at all. Without the tests below
  // they could be deleted without a visible change: the backend answers an
  // unknown ID with "host not connected" anyway, but over a pointless IPC
  // round trip, and for `createSession` with a message the user cannot make
  // sense of.
  it("sends no list_sessions at all for a disconnected host", async () => {
    await connectExpandThenDisconnect();
    invokeMock.mockClear();
    hostMenuButton("h1").click();
    expect(document.querySelector(".sb-menu")?.textContent).not.toContain("Reload sessions");
    await flush();

    expect(invokeMock).not.toHaveBeenCalledWith("list_sessions", expect.anything());
  });

  it("sends no create_session when the host goes away while the dialog is open", async () => {
    setupSavedHost();
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    hostActionButton("h1", "New session").click();
    await flush();
    const panel = document.querySelector(".dialog-panel");
    expect(panel).not.toBeNull();

    // While the dialog is open the host stops being connected (the test
    // clicks the sidebar's "Disconnect" directly). That is the window in
    // which `createSession` can be called for a host without a live
    // connection.
    hostActionButton("h1", "Disconnect").click();
    await flush();
    invokeMock.mockClear();

    const submit = Array.from(panel!.querySelectorAll("button")).find(
      (b) => b.textContent === "Create session",
    ) as HTMLButtonElement;
    submit.click();
    await flush();

    expect(invokeMock).not.toHaveBeenCalledWith("create_session", expect.anything());
    expect(globalErrorText()).toContain("Connect to 'h1'");
  });
});

// These tests pin the messages, so that a pass over the texts cannot lose one
// without a test failing. Both halves are checked: the banner names an
// ACTION, and the backend's raw text stays reachable, by UX spec §10 only
// through "Copy details" on the banner, not in the visible sentence. Checking
// only one half would let the other vanish quietly. Where the backend's
// sentence itself says what to do (UX spec §10: the cause of a failed
// removal, an unconfirmed kill, `outcome_unknown` on create, an unreadable
// settings file), it stays visible.
describe("main: messages name an action and keep the raw text", () => {
  let written: string[] = [];
  beforeEach(() => {
    written = [];
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: (text: string) => { written.push(text); return Promise.resolve(); } },
      configurable: true,
      writable: true,
    });
  });
  afterEach(() => {
    delete (navigator as { clipboard?: unknown }).clipboard;
  });

  /** Only the banner's sentence, without the labels of its buttons. */
  function bannerMessage(): string {
    return document.querySelector(".global-error-banner > span")?.textContent ?? "";
  }
  function copyDetailsButton(): HTMLButtonElement | undefined {
    return Array.from(document.querySelectorAll<HTMLButtonElement>(".global-error-banner button")).find(
      (b) => b.textContent === "Copy details",
    );
  }
  /** Clicks "Copy details" and returns what lands in the clipboard. */
  async function copyDetails(): Promise<string | undefined> {
    const button = copyDetailsButton();
    expect(button?.hidden).toBe(false);
    button!.click();
    await flush();
    return written[written.length - 1];
  }

  it("session.error: says what to do; the backend's text is in Copy details", async () => {
    setupDom();
    setupSavedHost();
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();

    const previous = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "create_session") {
        return Promise.reject({ kind: "other", message: "no route to host" });
      }
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);

    hostActionButton("h1", "New session").click();
    await flush();
    const panel = document.querySelector(".dialog-panel")!;
    (
      Array.from(panel.querySelectorAll("button")).find(
        (b) => b.textContent === "Create session",
      ) as HTMLButtonElement
    ).click();
    await flush();

    expect(bannerMessage()).toBe("Could not create the session. Check that the host is still connected, then try again.");
    expect(await copyDetails()).toBe(`${appVersionLine()}\nno route to host`);
  });

  it("terminal.openFailed: names the session and what to do; the backend's text is in Copy details", async () => {
    setupDom();
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();

    // The path this message takes in the app: `terminal.ts` reports the
    // rejected `open_terminal` through its `onError`, and the grid passes it
    // on to `onTerminalError`.
    terminalHoisted.errorByKey.get("r-h1/s1")!({ kind: "open", detail: "no terminal open for this session" });
    // After `OPEN_ERROR_DELAY_MS` (grid.ts).
    await vi.waitFor(() => expect(bannerMessage()).not.toBe(""));

    expect(bannerMessage()).toBe("Couldn't open 's1'. It may have ended on the host — reload sessions and try again.");
    expect(await copyDetails()).toBe(`${appVersionLine()}\nno terminal open for this session`);
  });

  it("terminal.capacity: names the host and what to do; the backend's text is in Copy details (grid spec 2026-10-19 §8.3)", async () => {
    setupDom();
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();

    const detail = "too many terminal setups are already pending for this host";
    terminalHoisted.errorByKey.get("r-h1/s1")!({ kind: "open", detail });
    terminalHoisted.openFailedByKey.get("r-h1/s1")!();
    await flush();

    expect(bannerMessage()).toBe("h1 has no free terminal channel right now. Close a terminal and try again.");
    expect(await copyDetails()).toBe(`${appVersionLine()}\n${detail}`);
  });

  // UX spec §6.9: every error path of `terminal.ts` has its own text, so a
  // refused copy must not show the text for opening.
  it("a copy error shows the text for copying, not the one for opening", async () => {
    setupDom();
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();

    terminalHoisted.errorByKey.get("r-h1/s1")!({ kind: "copy", detail: "NotAllowedError: Document is not focused." });
    await flush();

    expect(bannerMessage()).toBe("Couldn't copy to the clipboard.");
    expect(globalErrorText()).not.toContain("Couldn't open");
    expect(await copyDetails()).toBe(`${appVersionLine()}\nNotAllowedError: Document is not focused.`);
  });

  // How the kill ended is not always known (`outcome_unknown`), so the
  // sentence does not claim by itself that the session still runs. It shows
  // the backend's sentence, which says what to do.
  it("session.killFailed: names the session and the backend's reason, without a claim of its own", async () => {
    const OUTCOME_UNKNOWN =
      "The remote operation may have taken effect, but its final outcome could not be confirmed. " +
      "Refresh the session list before trying again. command timed out";
    setupDom();
    await setupTwoHostsThreeSessions();
    const previous = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "kill_session") return Promise.reject(OUTCOME_UNKNOWN);
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);
    expandHost("h1");
    const row = () => sessionButton("h1", "s1").closest(".sb-session-row") as HTMLElement;
    row().querySelector<HTMLButtonElement>(".session-menu-btn")!.click();
    document.querySelector<HTMLButtonElement>(".session-kill-btn")!.click();
    row().querySelector<HTMLButtonElement>(".session-confirm-kill .host-confirm-btn-danger")!.click();
    await flush();

    expect(bannerMessage()).toBe(`Couldn't confirm that the session 's1' ended: ${OUTCOME_UNKNOWN}`);
    expect(bannerMessage()).not.toContain("is still running");
    expect(await copyDetails()).toBe(`${appVersionLine()}\n${OUTCOME_UNKNOWN}`);
  });

  // The backend's sentence names the cause and the path; without it nobody
  // would know which file could not be written, or why.
  it("sidebar.removeFailed: shows the backend's reason in the sentence", async () => {
    const CAUSE = "could not replace C:\\x\\settings.toml: Access is denied. (os error 5)";
    setupDom();
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "remove_host") return Promise.reject(CAUSE);
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    hostMenuItem("h1", "Remove…").click();
    document.querySelector<HTMLButtonElement>(".host-confirm-btn-danger")!.click();
    await flush();

    expect(bannerMessage()).toBe(`Could not remove 'h1': ${CAUSE}. The saved host was kept and is disconnected.`);
    expect(await copyDetails()).toBe(`${appVersionLine()}\n${CAUSE}`);
  });

  // Each placeholder is replaced exactly once: a label that itself looks like
  // a placeholder stays literal and does not take in the backend's reason a
  // second time.
  it("sidebar.removeFailed: a label with '{message}' stays literal", async () => {
    setupDom();
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry({ label: "a{message}" })]);
      if (command === "remove_host") return Promise.reject("boom");
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    hostMenuItem("a{message}", "Remove…").click();
    document.querySelector<HTMLButtonElement>(".host-confirm-btn-danger")!.click();
    await flush();

    expect(bannerMessage()).toBe("Could not remove 'a{message}': boom. The saved host was kept and is disconnected.");
  });

  // `outcome_unknown`: the create may have taken effect. "Try again" without
  // a look at the list would create a second session. The backend's sentence
  // says to reload the list first, so it is shown whole.
  it("session.error on outcome_unknown: shows the backend's sentence whole, without 'try again'", async () => {
    const OUTCOME_UNKNOWN =
      "The remote operation may have taken effect, but its final outcome could not be confirmed. " +
      "Refresh the session list before trying again. command timed out";
    setupDom();
    setupSavedHost();
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    const previous = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "create_session") return Promise.reject({ kind: "outcome_unknown", message: OUTCOME_UNKNOWN });
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);

    hostActionButton("h1", "New session").click();
    await flush();
    (
      Array.from(document.querySelector(".dialog-panel")!.querySelectorAll("button")).find(
        (b) => b.textContent === "Create session",
      ) as HTMLButtonElement
    ).click();
    await flush();

    expect(bannerMessage()).toBe(OUTCOME_UNKNOWN);
    expect(bannerMessage()).not.toContain("then try again");
  });

  it("a banner without backend text offers no Copy details", async () => {
    setupDom();
    listenMock.mockImplementation((eventName, handler) => {
      listeners.set(eventName, handler as (event: { payload: unknown }) => void);
      return eventName === "terminal://transport-lost" ? Promise.reject(new Error("listen failed")) : Promise.resolve(vi.fn());
    });
    invokeMock.mockImplementation(() => Promise.resolve(undefined));
    main();
    await flush();

    expect(bannerMessage()).toBe("Host key confirmation is unavailable. Restart aidevbridge before connecting.");
    expect(copyDetailsButton()?.hidden).toBe(true);
  });

  // The backend sends a whole sentence (`could not load <path>: <reason>`,
  // also for a file saved by a newer version), and the frontend shows it
  // whole, with no second sentence before or after it, which would be wrong
  // for the newer file.
  it("unreadable settings file: shows the backend's sentence whole", async () => {
    setupDom();
    const sentence =
      "could not load C:\\Users\\x\\AppData\\Roaming\\io.github.itbrain258.aidevbridge\\settings.toml: Your settings were saved by a newer " +
      "aidevbridge. Update aidevbridge to use them — the file was not changed.";
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.reject(sentence);
      return Promise.resolve(undefined);
    });
    main();
    await flush();

    expect(document.querySelector("#grid [role=alert]")?.textContent).toBe(sentence);
  });

  // An expired host key prompt leaves exactly ONE visible text, the sentence
  // UX spec §10 gives for it: the backend sends it with `connect_timeout`, and
  // it shows where every connection error shows. The prompt itself closes
  // without a word. The sidebar notice is not an alert (it is rebuilt on
  // every redraw), so the sentence is announced once through the polite live
  // region.
  const EXPIRED = "The host key wasn't confirmed in time, so aidevbridge didn't connect.";

  function expireHostKeyPrompt(request: HostKeyRequestLike): void {
    // The backend closes the prompt: first this event, then its answer to
    // `connect_host`.
    listeners.get("hostkey://request-closed")?.({
      payload: { request_id: request.request_id, expires_at_unix_ms: request.expires_at_unix_ms, reason: "expired" },
    });
  }

  /** The polite regions that contain `text`, also as part of a longer
   * sentence: the announcement puts the host in front of it. */
  function politeRegionsWith(text: string): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>('[aria-live="polite"]')).filter(
      (region) => region.textContent?.includes(text),
    );
  }

  it("an expired host key prompt shows exactly one text, the one of UX spec §10, and announces it once", async () => {
    let failConnect!: (error: unknown) => void;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") return new Promise<string>((_, reject) => { failConnect = reject; });
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    const request = hostKeyRequest({ host: "10.0.0.1", port: 22 });
    emitHostKeyRequest(request);
    await flush();
    expect(document.querySelector(".host-key-prompt")).not.toBeNull();

    expireHostKeyPrompt(request);
    failConnect({ code: "connect_timeout", message: EXPIRED });
    await flush();

    expect(document.getElementById("host-key-prompt-root")!.textContent).toBe("");
    // Visible exactly once: in the sidebar notice.
    expect(hostRow("h1").parentElement!.querySelector(".host-notice-message")?.textContent).toBe(EXPIRED);
    // Announced exactly once, with the host in front: the polite live region
    // outside #app, not an alert.
    const live = politeRegionsWith(EXPIRED);
    expect(live).toHaveLength(1);
    expect(live[0].textContent).toBe(`Connection to h1 failed. ${EXPIRED}`);
    expect(document.getElementById("app")!.contains(live[0])).toBe(false);
    expect(Array.from(document.querySelectorAll('[role="alert"]')).some((n) => n.textContent?.includes(EXPIRED))).toBe(false);
    // A later redraw (here expanding the host) does not clear the
    // announcement; only the count of waiting sessions is cleared, once nobody
    // waits any more.
    expandHost("h1");
    expect(politeRegionsWith(EXPIRED)).toHaveLength(1);
  });

  // The first run and "Add host" already announce the sentence through their
  // alert line; the live region stays silent there, or it would come twice.
  it("on the first-run path only the alert line announces the expired prompt", async () => {
    let failConnect!: (error: unknown) => void;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([]);
      if (command === "suggest_hosts") return Promise.resolve([]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") return new Promise<string>((_, reject) => { failConnect = reject; });
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    const view = document.querySelector<HTMLElement>("#grid .host-form-view")!;
    fillHostForm(view, "192.0.2.10", "m", "22");
    chooseAgentAuth(view);
    view.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();
    const request = hostKeyRequest({ host: "192.0.2.10", port: 22 });
    emitHostKeyRequest(request);
    await flush();

    expireHostKeyPrompt(request);
    failConnect({ code: "connect_timeout", message: EXPIRED });
    await flush();

    expect(document.querySelector("#grid .first-run-card > p[role=alert]")?.textContent).toBe(EXPIRED);
    expect(politeRegionsWith(EXPIRED)).toEqual([]);
  });
});

// Sidebar and tile must not contradict each other. The tests check the STATE
// both show, the warning sign in the session row and the lock strip in the
// tile, and explicitly NOT their wording: each view has its own i18n key
// (`sidebar.state.inputLocked`, `tile.inputLocked`) and its own tests, which
// would stay green if the two views disagreed.
describe("main: sidebar and tile show the same state", () => {
  const sidebarWarn = () =>
    sessionButton("h1", "s1").querySelector(".ind-warn") !== null;
  const tileStrip = () =>
    Array.from(document.querySelectorAll<HTMLElement>("#grid .tile")).find(
      (el) => el.querySelector(".tile-title")?.textContent === "s1",
    )?.querySelector<HTMLElement>(".tile-lock")?.hidden === false;

  it("shows the warning sign AND the lock strip together, and neither without a lock", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();

    // At the start both say "not locked".
    expect(sidebarWarn()).toBe(false);
    expect(tileStrip()).toBe(false);

    // A lost channel on a live host does not lock: the tile reattaches
    // quietly (UX spec §5.5), and meanwhile both say the same, not locked.
    terminalHoisted.lostByKey.get("r-h1/s1")!();
    await flush();
    expect(sidebarWarn()).toBe(false);
    expect(tileStrip()).toBe(false);

    // What locks is a channel that never opens.
    terminalHoisted.openFailedByKey.get("r-h1/s1")!();
    await flush();

    // And now both say the same, not one without the other.

    expect(sidebarWarn()).toBe(true);
    expect(tileStrip()).toBe(true);
  });

  // UX spec §5.4: while the app reconnects the host by itself, host row, tile
  // and session row stay quiet. Only when the series ends without a
  // connection do sidebar and tile show the lock again, together.
  it("shows neither the warning sign nor the lock strip while reconnecting, and both afterwards", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    const previous = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(((command: string, args: never) => command === "connect_host"
      ? Promise.reject({ code: "auth_rejected", message: "The agent has no key for this host." })
      : previous(command, args)) as typeof invoke);

    emitTransportLost("r-h1");
    await flush();
    expect(hostRow("h1").parentElement!.querySelector(".host-quiet")).not.toBeNull();
    expect(sidebarWarn()).toBe(false);
    expect(tileStrip()).toBe(false);

    // The attempt fails at authentication: the series ends.
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(hostRow("h1").parentElement!.querySelector(".host-quiet")).toBeNull();
    expect(sidebarWarn()).toBe(true);
    expect(tileStrip()).toBe(true);
  });
});

// The kill of a session and the two error paths of `killSession`: the kill
// itself fails (`session.killFailed`), or only the list read after it
// (`session.killedListStale`).
describe("main: what happens when a kill goes wrong", () => {
  async function killFirstSession(): Promise<void> {
    expandHost("h1");
    const row = () => sessionButton("h1", "s1").closest(".sb-session-row") as HTMLElement;
    row().querySelector<HTMLButtonElement>(".session-menu-btn")!.click();
    document.querySelector<HTMLButtonElement>(".session-kill-btn")!.click();
    // Queried AGAIN: the click above caused a `render()`, and the old
    // reference now hangs in a detached tree. The same rule `sidebar.ts`
    // follows for its own focus rescues (`focusKey`): look things up by
    // VALUE, never through a remembered element.
    row()
      .querySelector<HTMLButtonElement>(".session-confirm-kill .host-confirm-btn-danger")!
      .click();
    await flush();
  }

  // The kill waits behind a create on the same host. Before it runs, the
  // create's list brings another session under the same name (ended on the
  // host and created again with that name). The kill ends the session the
  // confirmation showed.
  it("ends the confirmed session, even when another one holds its name by now", async () => {
    await setupTwoHostsThreeSessions();
    const previous = invokeMock.getMockImplementation()!;
    let s1Id = 3;
    let releaseCreate!: (name: string) => void;
    const created = new Promise<string>((resolve) => { releaseCreate = resolve; });
    invokeMock.mockImplementation(((command: string, rawArgs?: unknown) => {
      const hostId = (rawArgs as Record<string, unknown> | undefined)?.hostId;
      if (command === "list_sessions" && hostId === "r-h1") {
        const created = s1Id === 4 ? ["newer"] : [];
        return Promise.resolve(sessionList([sessionItem({ display_name: "s1", session_id: s1Id }), ...created]));
      }
      if (command === "create_session") return created;
      if (command === "kill_session") return Promise.resolve(undefined);
      return previous(command, rawArgs as never);
    }) as typeof invoke);
    expandHost("h1");
    hostActionButton("h1", "Reload sessions").click();
    await flush();

    hostActionButton("h1", "New session").click();
    await flush();
    const panel = document.querySelector(".dialog-panel")!;
    panel.querySelector<HTMLInputElement>("input[name=sessionName]")!.value = "newer";
    Array.from(panel.querySelectorAll("button")).find((button) => button.textContent === "Create session")!.click();
    await flush();
    expect(invokeMock.mock.calls.filter(([command]) => command === "create_session")).toHaveLength(1);
    // Like `killFirstSession`, without expanding again: the host is open.
    const row = () => sessionButton("h1", "s1").closest(".sb-session-row") as HTMLElement;
    row().querySelector<HTMLButtonElement>(".session-menu-btn")!.click();
    document.querySelector<HTMLButtonElement>(".session-kill-btn")!.click();
    row().querySelector<HTMLButtonElement>(".session-confirm-kill .host-confirm-btn-danger")!.click();
    await flush();
    expect(invokeMock.mock.calls.filter(([command]) => command === "kill_session")).toHaveLength(0);

    s1Id = 4;
    releaseCreate("newer");
    await flush();
    await flush();

    const kills = invokeMock.mock.calls.filter(([command]) => command === "kill_session");
    expect(kills).toHaveLength(1);
    expect(kills[0][1]).toMatchObject({ session: "s1", sessionId: 3, serverPid: 50, serverStartTime: 1000 });
  });

  it("names the session and the backend's reason after a failed kill_session", async () => {
    await setupTwoHostsThreeSessions();
    const previous = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "kill_session") {
        return Promise.reject("the session is still running on the host");
      }
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);

    await killFirstSession();

    // The tile is closed: the backend closed the channel before the kill, and
    // a terminal left standing would be a dead one. Only the backend knows
    // whether the session still runs, so the message names the session and
    // the backend's sentence instead of claiming it itself.
    expect(document.querySelector(".global-error-banner > span")?.textContent).toBe(
      "Couldn't confirm that the session 's1' ended: the session is still running on the host",
    );
  });

  it("reports NO failed kill when only reloading the list fails", async () => {
    await setupTwoHostsThreeSessions();
    const previous = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "kill_session") return Promise.resolve(undefined);
      if (command === "list_sessions") return Promise.reject("network hiccup");
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);

    await killFirstSession();

    // The session IS ended. A "Could not end the session" would send the user
    // looking for a problem that does not exist.
    expect(globalErrorText()).not.toContain("Could not end");
    expect(globalErrorText()).toContain("Reload sessions");
  });
});

// When a failed list read still counts: after a create or a kill it shows the
// banner and sets the list error (the notice in the sidebar), after a reload
// only the list error. It is superseded after a change of the connection or
// of the control generation, after a newer successful list, and when it
// carries another control generation itself.
describe("main: superseded list reads", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }
  function listCalls(): number {
    return invokeMock.mock.calls.filter(([command]) => command === "list_sessions").length;
  }
  function sessionListNotice(): HTMLElement | null {
    return hostRow("h1").parentElement!.querySelector<HTMLElement>(".session-list-notice");
  }
  function bannerText(): string | undefined {
    return document.querySelector(".global-error-banner > span")?.textContent ?? undefined;
  }
  /** `list_sessions` as given, `kill_session` and `create_session` succeed,
   * everything else as in `setupTwoHostsThreeSessions`. */
  function answer(list: () => Promise<SessionListDto>): void {
    const previous = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "list_sessions") return list();
      if (command === "kill_session") return Promise.resolve(undefined);
      if (command === "create_session") return Promise.resolve("fresh");
      return previous?.(command, args) ?? Promise.resolve(undefined);
    }) as typeof invoke);
  }
  async function killFirstSession(): Promise<void> {
    const row = () => sessionButton("h1", "s1").closest(".sb-session-row") as HTMLElement;
    row().querySelector<HTMLButtonElement>(".session-menu-btn")!.click();
    document.querySelector<HTMLButtonElement>(".session-kill-btn")!.click();
    row().querySelector<HTMLButtonElement>(".session-confirm-kill .host-confirm-btn-danger")!.click();
    await flush();
  }
  async function createFreshSession(): Promise<void> {
    hostActionButton("h1", "New session").click();
    await flush();
    const panel = document.querySelector(".dialog-panel")!;
    panel.querySelector<HTMLInputElement>("input[name=sessionName]")!.value = "fresh";
    Array.from(panel.querySelectorAll("button")).find((button) => button.textContent === "Create session")!.click();
    await flush();
  }

  it("shows nothing after a kill when the list fails only after the control generation changed", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    const listed = deferred<SessionListDto>();
    answer(() => listed.promise);
    const before = listCalls();
    await killFirstSession();
    expect(listCalls()).toBe(before + 1);

    emitControlState("r-h1", 1, "reconnecting");
    await flush();
    listed.reject("network hiccup");
    await flush();

    expect(globalErrorText()).not.toContain("was ended");
    expect(sessionListNotice()).toBeNull();
  });

  it("shows the banner and sets the list error after a kill when the current list fails", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    answer(() => Promise.reject({ code: "other", message: "list failed", control_generation: 0 }));
    await killFirstSession();

    expect(bannerText()).toBe(
      "The session 's1' was ended, but the session list could not be re-read. Use 'Reload sessions' to refresh it.",
    );
    expect(sessionListNotice()).not.toBeNull();
  });

  it("shows nothing after a create when the list fails only after a newer successful list", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    const createList = deferred<SessionListDto>();
    let lists = 0;
    answer(() => ++lists === 1 ? createList.promise : Promise.resolve(sessionList(["s1", "s2", "fresh"])));
    await createFreshSession();
    expect(lists).toBe(1);

    // A reload succeeds while the create's list is still pending.
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    expect(lists).toBe(2);
    createList.reject("network hiccup");
    await flush();

    expect(globalErrorText()).not.toContain("was created");
    expect(sessionListNotice()).toBeNull();
  });

  it.each([
    { generation: 0, shown: true },
    { generation: 3, shown: false },
  ])("on a reload sets the list error only for its own control generation (error from generation $generation)", async ({ generation, shown }) => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    answer(() => Promise.reject({ code: "other", message: "list failed", control_generation: generation }));
    const before = listCalls();
    hostActionButton("h1", "Reload sessions").click();
    await flush();

    expect(listCalls()).toBe(before + 1);
    expect(sessionListNotice() !== null).toBe(shown);
    expect(globalErrorText()).not.toContain("list failed");
  });
});

// =====================================================================
// MVP spec §4.8: `HostEntry.auth_kind` tells a host saved with a password
// from an ssh-agent host, so that a password host still connects with a
// password after a restart instead of falling back to ssh-agent without a
// word. `connect_host` returns a typed `ConnectError { code, message }`, not
// a plain string.
//
// "Connect" on a password host with no password typed starts no attempt
// (`connectHost`): `connect_host` with `password: null` would run on
// ssh-agent and fail with an agent message BEFORE a password field ever
// appeared. Instead the host fails with the password field in its notice.
// =====================================================================

describe("main: storing the auth kind, password hosts connect after a restart", () => {
  // The first click starts no attempt (see the next test); it only leaves
  // the host failed with the password field. "Retry" with the typed password
  // then calls `connect_host` with it.
  it("carries the password typed into the host notice into the next connect_host call", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") {
        return Promise.resolve([hostEntry({ auth_kind: "password" })]);
      }
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") {
        return Promise.reject({
          code: "password_required",
          message: "Wrong password for this account.",
        });
      }
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    hostActionButton("h1", "Connect").click();
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-fail");

    const passwordInput = hostRow("h1").parentElement!.querySelector(
      "input[name=password]",
    ) as HTMLInputElement;
    expect(passwordInput).not.toBeNull();
    passwordInput.value = "geheim";
    hostRetryButton("h1").click();
    await flush();

    expect(invokeMock).toHaveBeenCalledWith("connect_host", {
      hostId: "r1",
      spec: expect.objectContaining({ password: "geheim", passphrase: null }),
    });
  });

  // NO attempt without a password, neither on the first click nor on a retry
  // with the field still empty.
  it("makes no connect_host call for a password host without a typed password", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") {
        return Promise.resolve([hostEntry({ auth_kind: "password" })]);
      }
      if (command === "list_ssh_keys") return Promise.resolve([]);
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    hostActionButton("h1", "Connect").click();
    await flush();

    expect(invokeMock).not.toHaveBeenCalledWith("connect_host", expect.anything());
    expect(hostIndicatorClass("h1")).toContain("ind-fail");
    const noticeText = hostRow("h1").parentElement!.textContent ?? "";
    expect(noticeText).toContain("Password required. Enter it below and retry.");
    expect(
      hostRow("h1").parentElement!.querySelector("input[name=password]"),
    ).not.toBeNull();

    // A retry with the field still empty is no attempt either: the same
    // guard applies again, not only on the first click.
    hostRetryButton("h1").click();
    await flush();
    expect(invokeMock).not.toHaveBeenCalledWith("connect_host", expect.anything());
  });

  it("still calls connect_host for a key host without a typed passphrase", async () => {
    // The counter-check to the two tests above: the guard does NOT apply to
    // `authKind: "key"`. A key may have a passphrase but need not, so the
    // first attempt without one is right there.
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") {
        return Promise.resolve([
          hostEntry({ auth_kind: "key", key_path: "C:\\Users\\U\\.ssh\\id_ed25519" }),
        ]);
      }
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") return Promise.resolve("r1");
      if (command === "list_sessions") return Promise.resolve(sessionList([]));
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    hostActionButton("h1", "Connect").click();
    await flush();

    expect(invokeMock).toHaveBeenCalledWith("connect_host", {
      hostId: "r1",
      spec: expect.objectContaining({
        key_path: "C:\\Users\\U\\.ssh\\id_ed25519",
        passphrase: null,
      }),
    });
    expect(hostIndicatorClass("h1")).toContain("ind-on");
  });

  it("shows the message of a typed ConnectError in the host notice, not '[object Object]'", async () => {
    // `authKind: "agent"`, not "password": this test checks how the error
    // branch of `connectHost` reads the error object, not the password
    // guard. A password host would not even call `connect_host` here.
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") {
        return Promise.resolve([hostEntry({ auth_kind: "agent" })]);
      }
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") {
        return Promise.reject({
          code: "auth_rejected",
          message: "Wrong password for this account.",
        });
      }
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    hostActionButton("h1", "Connect").click();
    await flush();

    const noticeText = hostRow("h1").parentElement!.textContent ?? "";
    expect(noticeText).toContain("Wrong password for this account.");
    expect(noticeText).not.toContain("[object Object]");
  });

  it("keeps the stored auth kind when editing an agent host, even when keys are found", async () => {
    // `onEditHost` passes the stored auth kind as `initial.auth` for every
    // host (`storedAuthChoice`). Without it an agent host would leave the
    // field empty, and `host-form.ts`'s `applyPreselection()` would pick the
    // FIRST key found instead of showing "ssh-agent".
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry({ auth_kind: "agent" })]);
      if (command === "list_ssh_keys") {
        return Promise.resolve([
          { path: "C:\\Users\\U\\.ssh\\id_ed25519", file_name: "id_ed25519", key_type: "ed25519", comment: "" },
        ]);
      }
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    hostMenuItem("h1", "Edit…").click();
    await flush();
    const select = dialogHostFormView().querySelector("select[name=auth]") as HTMLSelectElement;
    expect(select.value).toBe("agent");
  });

  it("keeps the stored auth kind when editing a password host and shows the password field", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry({ auth_kind: "password" })]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      return Promise.resolve(undefined);
    });

    main();
    await flush();

    hostMenuItem("h1", "Edit…").click();
    await flush();
    const view = dialogHostFormView();
    const select = view.querySelector("select[name=auth]") as HTMLSelectElement;
    expect(select.value).toBe("password");
    expect(view.querySelector("input[name=password]")).not.toBeNull();
  });
});

describe("themes (UI v2 spec §12)", () => {
  function themeMocks(uiSettings: () => Promise<unknown>) {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([]);
      if (command === "list_ssh_keys" || command === "suggest_hosts") return Promise.resolve([]);
      if (command === "ui_settings") return uiSettings();
      return Promise.resolve(undefined);
    });
  }

  it("applies the theme kept locally BEFORE the first render", () => {
    localStorage.setItem("ab.theme", "slate");
    themeMocks(() => new Promise(() => {}));
    main();
    expect(document.documentElement.dataset.accent).toBe("blue");
    expect(document.documentElement.dataset.base).toBe("slate");
  });

  it("corrects the early theme from ui_settings and reads ui_settings exactly once", async () => {
    localStorage.setItem("ab.theme", "slate");
    themeMocks(() => Promise.resolve({ theme: "turquoise" }));
    main();
    await flush();
    expect(document.documentElement.dataset.accent).toBe("turquoise");
    expect(document.documentElement.dataset.base).toBe("graphite");
    const reads = invokeMock.mock.calls.filter((c) => c[0] === "ui_settings");
    expect(reads).toEqual([["ui_settings", { patch: null }]]);
  });

  it("keeps the local value without a banner when ui_settings fails", async () => {
    localStorage.setItem("ab.theme", "slate");
    themeMocks(() => Promise.reject("io error"));
    main();
    await flush();
    expect(document.documentElement.dataset.base).toBe("slate");
    expect(document.querySelector<HTMLElement>(".global-error-banner")?.hidden ?? true).toBe(true);
    expect(console.warn).toHaveBeenCalled();
  });

  it("the gear opens the settings, a change applies and writes ui_settings; Escape closes and returns the focus", async () => {
    themeMocks(() => Promise.resolve({ theme: "turquoise" }));
    main();
    await flush();
    const gear = document.querySelector<HTMLButtonElement>(".sb-settings")!;
    gear.focus(); // `click()` moves no focus in jsdom; the dialog shell remembers activeElement
    gear.click();
    expect(document.querySelector(".dialog-panel .dialog-head h2")?.textContent).toBe("Settings");
    expect(document.querySelector(".dialog-panel")!.classList.contains("dialog-panel--large")).toBe(true);
    // The dialog opens on General (UX spec §9.1); the colours are under Appearance.
    document.querySelector<HTMLButtonElement>("#settings-tab-appearance")!.click();
    const slate = document.querySelector<HTMLInputElement>('input[name="base"][value="slate"]')!;
    slate.checked = true;
    slate.dispatchEvent(new Event("change", { bubbles: true }));
    expect(document.documentElement.dataset.base).toBe("slate");
    // The accent was Graphite's own, so it becomes Slate's own (appearance
    // spec 2026-12-14 §3.3).
    expect(document.documentElement.dataset.accent).toBe("blue");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    expect(document.querySelector(".dialog-panel")).toBeNull();
    expect(document.activeElement).toBe(gear);
    const writes = invokeMock.mock.calls.filter((c) => c[0] === "ui_settings");
    expect(writes[writes.length - 1]).toEqual(["ui_settings", { patch: { theme: "slate" } }]);
  });

  // The backend writes on the blocking pool in no fixed order; if two writes
  // ran at once, the older value could land last.
  it("sends a ui_settings write only after the answer to the previous one", async () => {
    const answers: Array<() => void> = [];
    themeMocks(() => Promise.resolve({ theme: "turquoise" }));
    const reads = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((...call: Parameters<typeof reads>) => {
      const [command, args] = call;
      if (command === "ui_settings" && (args as { patch: unknown }).patch !== null) {
        return new Promise((resolve) => answers.push(() => resolve({ theme: "turquoise" })));
      }
      return reads(...call);
    });
    main();
    await flush();
    const chooseBase = (base: string) => {
      document.querySelector<HTMLButtonElement>(".sb-settings")!.click();
      document.querySelector<HTMLButtonElement>("#settings-tab-appearance")!.click();
      const radio = document.querySelector<HTMLInputElement>(`input[name="base"][value="${base}"]`)!;
      radio.checked = true;
      radio.dispatchEvent(new Event("change", { bubbles: true }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    };
    const writes = () =>
      invokeMock.mock.calls
        .filter(([command, args]) => command === "ui_settings" && (args as { patch: unknown }).patch !== null)
        .map(([, args]) => args);

    chooseBase("slate");
    await flush();
    chooseBase("graphite");
    await flush();
    expect(writes()).toEqual([{ patch: { theme: "slate" } }]);

    answers[0]();
    await flush();
    expect(writes()).toEqual([{ patch: { theme: "slate" } }, { patch: { theme: "turquoise" } }]);
  });

  // Appearance is mounted again after a switch of sections and must show the
  // applied theme, not the one from when the dialog opened.
  it("the chosen colour is still shown after switching sections", async () => {
    themeMocks(() => Promise.resolve({ theme: "turquoise" }));
    main();
    await flush();
    document.querySelector<HTMLButtonElement>(".sb-settings")!.click();
    document.querySelector<HTMLButtonElement>("#settings-tab-appearance")!.click();
    const slate = document.querySelector<HTMLInputElement>('input[name="base"][value="slate"]')!;
    slate.checked = true;
    slate.dispatchEvent(new Event("change", { bubbles: true }));

    document.querySelector<HTMLButtonElement>("#settings-tab-shortcuts")!.click();
    document.querySelector<HTMLButtonElement>("#settings-tab-appearance")!.click();

    expect(document.querySelector<HTMLInputElement>('input[name="base"][value="slate"]')!.checked).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
  });

  // UI v2 spec §16.2 and colour spec 2026-09-14 §6: exactly one focusable
  // radio per group, checked here as a rule of the focus trap, not of the
  // dialog.
  // Only the chosen member of a radio group is in the sequential focus order
  // (HTML), so a trap that counted every radio could take an unchosen one as
  // its first or last stop, which the browser never focuses: Tab from the
  // chosen radio would leave the panel, and Shift+Tab from "Close" would land
  // on the wrong card. Checked against the trap, not the DOM; the DOM half is
  // in `views/settings-appearance.test.ts`.
  it("the focus trap of the settings dialog counts exactly one radio per group: the chosen one", async () => {
    themeMocks(() => Promise.resolve({ theme: "turquoise" }));
    main();
    await flush();
    document.querySelector<HTMLButtonElement>(".sb-settings")!.click();
    document.querySelector<HTMLButtonElement>("#settings-tab-appearance")!.click();
    const panel = document.querySelector<HTMLElement>(".dialog-panel")!;
    const radio = (name: string, value: string) =>
      panel.querySelector<HTMLInputElement>(`input[name="${name}"][value="${value}"]`)!;

    const focusableRadios = () =>
      focusableElements(panel).filter(
        (el) => el instanceof HTMLInputElement && el.type === "radio",
      );

    expect(focusableRadios()).toEqual([radio("base", "graphite"), radio("accent", "turquoise")]);

    // When the choice moves, the tab stop of its group moves with it; jsdom
    // unchecks the other radio of the group itself when `checked` is set.
    // The accent follows the theme here, so its tab stop moves as well.
    const slate = radio("base", "slate");
    slate.checked = true;
    slate.dispatchEvent(new Event("change", { bubbles: true }));
    expect(focusableRadios()).toEqual([slate, radio("accent", "blue")]);

    // Clean up as in the test above: Escape disposes the dialog and writes
    // the pending value at once, instead of carrying the 150 ms delayed write
    // into the next test.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
  });
});

// UX spec §6.7: one font size for all terminals. Whatever changes it (the
// wheel, the keys, the settings) writes `terminal-prefs`; main.ts passes it
// through the grid to every open tile.
describe("main: font size of the terminals (UX spec §6.7)", () => {
  it("a new font size reaches every open tile, other settings do not", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    openViaSidebar("h1", "s2");

    setTerminalPrefs({ fontSize: 15 });
    setTerminalPrefs({ copyOnSelect: true });

    expect(terminalHoisted.fontSizesByKey.get("r-h1/s1")).toEqual([15]);
    expect(terminalHoisted.fontSizesByKey.get("r-h1/s2")).toEqual([15]);
    expect(terminalPrefs().fontSize).toBe(15);
  });

  it("after stopSessionStatusPoll the run no longer listens", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");

    stopSessionStatusPoll();
    setTerminalPrefs({ fontSize: 17 });

    expect(terminalHoisted.fontSizesByKey.get("r-h1/s1")).toBeUndefined();
  });

  it("Ctrl+= and Ctrl+- change the font size, Ctrl+0 resets it; not in an input field", async () => {
    await startWithoutHostsForKeys();

    pressKey(document.body, { key: "=", ctrlKey: true });
    pressKey(document.body, { key: "=", ctrlKey: true });
    expect(terminalPrefs().fontSize).toBe(15);
    pressKey(document.body, { key: "-", ctrlKey: true });
    expect(terminalPrefs().fontSize).toBe(14);
    pressKey(document.body, { key: "0", code: "Digit0", ctrlKey: true });
    expect(terminalPrefs().fontSize).toBe(13);

    const field = document.createElement("input");
    document.getElementById("sidebar")!.appendChild(field);
    pressKey(field, { key: "=", ctrlKey: true });
    expect(terminalPrefs().fontSize).toBe(13);
  });

  it("the font size keys reach the open tiles", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");

    pressKey(document.body, { key: "+", code: "NumpadAdd", ctrlKey: true });

    expect(terminalHoisted.fontSizesByKey.get("r-h1/s1")).toEqual([14]);
  });
});

async function startWithoutHostsForKeys(): Promise<void> {
  invokeMock.mockImplementation((command: string) => {
    if (command === "list_hosts") return Promise.resolve([]);
    if (command === "list_ssh_keys" || command === "suggest_hosts") return Promise.resolve([]);
    return Promise.resolve(undefined);
  });
  main();
  await flush();
}

function pressKey(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

// UX spec §8.3: `settings.open` is Ctrl+comma. With the focus in a terminal,
// `terminal.ts` lets the key through to the document; here a target in an
// `.xterm` subtree stands for that (`./terminal` is mocked in this file).
describe("main: Ctrl+, opens the settings (UX spec §8.3)", () => {
  const CTRL_COMMA: KeyboardEventInit = { key: ",", code: "Comma", ctrlKey: true };

  it("also with the focus in a terminal", async () => {
    await startWithoutHostsForKeys();
    const xtermRoot = document.createElement("div");
    xtermRoot.className = "xterm";
    const helperTextarea = document.createElement("textarea");
    helperTextarea.className = "xterm-helper-textarea";
    xtermRoot.appendChild(helperTextarea);
    document.getElementById("grid")!.appendChild(xtermRoot);

    const event = pressKey(helperTextarea, CTRL_COMMA);

    expect(event.defaultPrevented).toBe(true);
    expect(document.querySelector(".dialog-panel .dialog-head h2")?.textContent).toBe("Settings");
    expect(document.querySelector(".dialog-panel")!.classList.contains("dialog-panel--large")).toBe(true);
  });

  it("a second Ctrl+, does not replace the open dialog", async () => {
    await startWithoutHostsForKeys();
    pressKey(document.body, CTRL_COMMA);
    const panel = document.querySelector(".dialog-panel");
    expect(panel).not.toBeNull();

    pressKey(document.body, CTRL_COMMA);

    expect(document.querySelectorAll(".dialog-panel")).toHaveLength(1);
    expect(document.querySelector(".dialog-panel")).toBe(panel);
  });
});

// UX spec §7.5: Ctrl+Shift+P opens "Quick open". Every item takes the
// existing path of the sidebar or the keyboard: a session like the click on
// its row, "Connect" like the toggle, "New session" like the button, and the
// actions "Settings" and "Toggle sidebar" like their shortcuts.
describe("main: quick open (UX spec §7.5)", () => {
  const CTRL_SHIFT_P: KeyboardEventInit = { key: "P", code: "KeyP", ctrlKey: true, shiftKey: true };

  function quickOpenInput(): HTMLInputElement | null {
    return document.querySelector<HTMLInputElement>(".dialog-panel .quick-open-input");
  }

  function dialogTitle(): string | undefined {
    return document.querySelector(".dialog-panel .dialog-head h2")?.textContent ?? undefined;
  }

  function optionLabels(): string[] {
    return Array.from(document.querySelectorAll(".dialog-panel .quick-open-option .quick-open-label"), (label) => label.textContent ?? "");
  }

  const runOption = runQuickOpenOption;

  it("the sidebar search button opens Quick open and takes focus back on Escape", async () => {
    await startWithoutHostsForKeys();
    const search = document.querySelector<HTMLButtonElement>("#sidebar .sb-search")!;
    expect(search.getAttribute("aria-label")).toBe("Search hosts, sessions and actions");
    expect(search.title).toBe("Search hosts, sessions and actions (Ctrl+Shift+P)");
    search.focus();
    search.click();
    expect(dialogTitle()).toBe("Quick open");
    expect(document.activeElement).toBe(quickOpenInput());
    escape();
    expect(document.activeElement).toBe(search);
  });

  it("Ctrl+Shift+P opens the dialog with the focus in the field, also from a terminal and from a text field", async () => {
    await startWithoutHostsForKeys();

    const fromBody = pressKey(document.body, CTRL_SHIFT_P);
    expect(fromBody.defaultPrevented).toBe(true);
    expect(dialogTitle()).toBe("Quick open");
    expect(document.activeElement).toBe(quickOpenInput());
    escape();
    expect(document.querySelector(".dialog-panel")).toBeNull();

    // Focus in a terminal: `terminal.ts` lets the chord through to the document.
    const xtermRoot = document.createElement("div");
    xtermRoot.className = "xterm";
    const helperTextarea = document.createElement("textarea");
    helperTextarea.className = "xterm-helper-textarea";
    xtermRoot.appendChild(helperTextarea);
    document.getElementById("grid")!.appendChild(xtermRoot);
    pressKey(helperTextarea, CTRL_SHIFT_P);
    expect(dialogTitle()).toBe("Quick open");
    escape();

    // UX spec §8.2: a bound Ctrl+Shift chord belongs to the app, also in a field.
    const field = document.createElement("input");
    document.getElementById("sidebar")!.appendChild(field);
    const fromField = pressKey(field, CTRL_SHIFT_P);
    expect(fromField.defaultPrevented).toBe(true);
    expect(dialogTitle()).toBe("Quick open");
  });

  it("a session opens like the click in the sidebar: in a tile, with the focus", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();

    chord("p");
    expect(optionLabels()).toEqual([
      "s1",
      "s2",
      "s3",
      "New session on h1",
      "New session on h2",
      "Settings",
      "Toggle sidebar",
    ]);
    const before = focusCount("r-h2/s3");

    runOption("s3");
    await flush();

    expect(document.querySelector(".dialog-panel")).toBeNull();
    expect(tileTitles().filter((title) => title !== "")).toEqual(["s1", "s3"]);
    expect(focusedTileTitle()).toBe("s3");
    expect(focusCount("r-h2/s3")).toBe(before + 1);
  });

  it("'New session on {host}' opens the same session dialog as the sidebar's button", async () => {
    await setupTwoHostsThreeSessions();

    chord("p");
    runOption("New session on h2");
    await flush();

    expect(dialogTitle()).toBe("New session on h2");
    expect(invokeMock).toHaveBeenCalledWith("list_directories", expect.objectContaining({ hostId: "r-h2" }));
  });

  it("'Connect {host}' connects like the sidebar's toggle; sessions appear only after that", async () => {
    const { connects } = setupSavedHost();
    main();
    await flush();

    chord("p");
    expect(optionLabels()).toEqual(expect.arrayContaining(["Connect h1"]));
    expect(optionLabels()).not.toContain("s1");
    runOption("Connect h1");
    await flush();

    expect(connects()).toBe(1);
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    chord("p");
    expect(optionLabels().slice(0, 2)).toEqual(["s1", "New session on h1"]);
  });

  it("'Connect {host}' on a password host shows the sidebar's password field, without a connection attempt", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry({ auth_kind: "password" })]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      return Promise.resolve(undefined);
    });
    main();
    await flush();

    chord("p");
    runOption("Connect h1");
    await flush();

    expect(invokeMock).not.toHaveBeenCalledWith("connect_host", expect.anything());
    expect(hostRow("h1").parentElement!.querySelector(".host-notice input[name=password]")).not.toBeNull();
    expect(document.querySelector(".dialog-panel")).toBeNull();
  });

  // The list is a snapshot from the opening. If the host connects while the
  // list is open (here through the sidebar, in the app say by the startup), a
  // later click on "Connect" does not touch the live connection: the
  // sidebar's toggle would offer "Disconnect" by then.
  it("a stale 'Connect {host}' leaves a host that has connected meanwhile alone", async () => {
    const { connects } = setupSavedHost();
    main();
    await flush();

    chord("p");
    hostActionButton("h1", "Connect").click();
    await flush();
    expect(connects()).toBe(1);

    runOption("Connect h1");
    await flush();

    expect(connects()).toBe(1);
    expect(invokeMock).not.toHaveBeenCalledWith("disconnect_host", expect.anything());
    expect(hostIndicatorClass("h1")).toContain("ind-on");
  });

  it("actions: sidebar and settings", async () => {
    await setupTwoHostsThreeSessions();
    const app = document.getElementById("app")!;

    chord("p");
    runOption("Toggle sidebar");
    expect(app.classList.contains("sidebar-collapsed")).toBe(true);

    chord("p");
    runOption("Settings");
    expect(dialogTitle()).toBe("Settings");
  });
});

const STORED_SETTINGS_PATH = "C:\\Users\\U\\AppData\\Roaming\\io.github.itbrain258.aidevbridge\\settings.toml";

/** A complete answer of `ui_settings`, as Rust sends it. */
function uiSettingsDto(overrides: Partial<UiSettingsDto> = {}): UiSettingsDto {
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

// UX spec §9.2: the [ui] fields come from `ui_settings` at startup, and every
// change goes out 500 ms after the last one, with only the changed fields and
// numbers as integers. The workspace has its own writer
// (`state/workspace.ts`).
describe("main: loading the settings and writing them debounced (UX spec §9.2)", () => {
  let stored: UiSettingsDto;

  beforeEach(() => {
    vi.useFakeTimers();
    stored = uiSettingsDto();
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([]);
      if (command === "list_ssh_keys" || command === "suggest_hosts") return Promise.resolve([]);
      if (command === "ui_settings") return Promise.resolve(stored);
      return Promise.resolve(undefined);
    });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  function settingsCalls(): unknown[][] {
    return invokeMock.mock.calls.filter(([command]) => command === "ui_settings");
  }

  function writes(): unknown[] {
    return settingsCalls()
      .map(([, args]) => (args as { patch: unknown }).patch)
      .filter((patch) => patch !== null);
  }

  function openSettingsTab(name: string): HTMLElement {
    pressKey(document.body, { key: ",", code: "Comma", ctrlKey: true });
    const tab = Array.from(document.querySelectorAll<HTMLButtonElement>('.dialog-panel [role="tab"]')).find(
      (candidate) => candidate.textContent === name,
    )!;
    tab.click();
    return document.querySelector<HTMLElement>('.dialog-panel [role="tabpanel"]')!;
  }

  function switchNamed(root: HTMLElement, name: string): HTMLButtonElement {
    return Array.from(root.querySelectorAll<HTMLButtonElement>('button[role="switch"]')).find((el) => {
      const id = el.getAttribute("aria-labelledby");
      return id !== null && document.getElementById(id)?.textContent === name;
    })!;
  }

  it("takes over the stored terminal settings and does not write them back", async () => {
    stored = uiSettingsDto({
      terminal_font_size: 16,
      copy_on_select: true,
      ctrl_cv_clipboard: false,
      right_click: "paste",
      screen_reader_mode: true,
    });
    main();
    await flush();

    expect(terminalPrefs()).toEqual({
      fontSize: 16,
      copyOnSelect: true,
      ctrlCvClipboard: false,
      rightClick: "paste",
      screenReaderMode: true,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(settingsCalls()).toEqual([["ui_settings", { patch: null }]]);
  });

  it("a change goes out after 500 ms of quiet, with only the changed field", async () => {
    main();
    await flush();

    setTerminalPrefs({ fontSize: 14 });
    await vi.advanceTimersByTimeAsync(300);
    setTerminalPrefs({ fontSize: 15 });
    await vi.advanceTimersByTimeAsync(499);
    expect(writes()).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(writes()).toEqual([{ terminal_font_size: 15 }]);
  });

  it("Ctrl+= writes the new font size as an integer", async () => {
    main();
    await flush();

    pressKey(document.body, { key: "=", ctrlKey: true });
    await vi.advanceTimersByTimeAsync(500);

    expect(writes()).toEqual([{ terminal_font_size: 14 }]);
    expect(Number.isInteger((writes()[0] as { terminal_font_size: number }).terminal_font_size)).toBe(true);
  });

  it("Terminal section: Copy on select writes only copy_on_select", async () => {
    main();
    await flush();

    switchNamed(openSettingsTab("Terminal"), "Copy on select").click();
    await vi.advanceTimersByTimeAsync(500);

    expect(writes()).toEqual([{ copy_on_select: true }]);
  });

  it("going back to the stored value within 500 ms writes nothing", async () => {
    main();
    await flush();
    const toggle = switchNamed(openSettingsTab("Terminal"), "Copy on select");

    toggle.click();
    toggle.click();
    await vi.advanceTimersByTimeAsync(500);

    expect(writes()).toEqual([]);
  });

  it("after the write the new value counts as stored: going back writes again", async () => {
    main();
    await flush();

    setTerminalPrefs({ rightClick: "paste" });
    await vi.advanceTimersByTimeAsync(500);
    setTerminalPrefs({ rightClick: "menu" });
    await vi.advanceTimersByTimeAsync(500);

    expect(writes()).toEqual([{ right_click: "paste" }, { right_click: "menu" }]);
  });

  it("General: Restore hosts and terminals shows the stored value and writes restore_workspace", async () => {
    stored = uiSettingsDto({ restore_workspace: false });
    main();
    await flush();
    const toggle = switchNamed(openSettingsTab("General"), "Restore hosts and terminals");
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    toggle.click();
    await vi.advanceTimersByTimeAsync(500);
    expect(writes()).toEqual([{ restore_workspace: true }]);

    // Closed and opened again, the dialog shows the new state.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(switchNamed(openSettingsTab("General"), "Restore hosts and terminals").getAttribute("aria-checked")).toBe(
      "true",
    );
  });

  it("About shows the path from ui_settings", async () => {
    main();
    await flush();

    const panel = openSettingsTab("About");

    expect(panel.querySelector(".settings-value--path")?.textContent).toBe(STORED_SETTINGS_PATH);
  });

  // A switch of sections mounts the section again; the switch must show the
  // state `state/ui-settings.ts` holds, not the one from when the dialog
  // opened.
  it("after switching sections the switch shows how it was set last", async () => {
    main();
    await flush();
    switchNamed(openSettingsTab("General"), "Restore hosts and terminals").click();

    const tabNamed = (name: string) =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('.dialog-panel [role="tab"]')).find(
        (candidate) => candidate.textContent === name,
      )!;
    tabNamed("Terminal").click();
    tabNamed("General").click();

    const panel = document.querySelector<HTMLElement>('.dialog-panel [role="tabpanel"]')!;
    expect(switchNamed(panel, "Restore hosts and terminals").getAttribute("aria-checked")).toBe("false");
  });

  it("a late answer of ui_settings reaches General and About when they are mounted next", async () => {
    let answer!: (dto: UiSettingsDto) => void;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([]);
      if (command === "list_ssh_keys" || command === "suggest_hosts") return Promise.resolve([]);
      if (command === "ui_settings") return new Promise<UiSettingsDto>((resolve) => (answer = resolve));
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    const before = openSettingsTab("About");
    expect(before.querySelector(".settings-value--path")).toBeNull();

    answer(uiSettingsDto({ restore_workspace: false }));
    await flush();

    const tabNamed = (name: string) =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('.dialog-panel [role="tab"]')).find(
        (candidate) => candidate.textContent === name,
      )!;
    tabNamed("General").click();
    const general = document.querySelector<HTMLElement>('.dialog-panel [role="tabpanel"]')!;
    expect(switchNamed(general, "Restore hosts and terminals").getAttribute("aria-checked")).toBe("false");
    tabNamed("About").click();
    const about = document.querySelector<HTMLElement>('.dialog-panel [role="tabpanel"]')!;
    expect(about.querySelector(".settings-value--path")?.textContent).toBe(STORED_SETTINGS_PATH);
  });

  it("a failed write stays silent except for the console", async () => {
    main();
    await flush();
    invokeMock.mockImplementation((command: string) => {
      if (command === "ui_settings") return Promise.reject("disk full");
      if (command === "list_ssh_keys" || command === "suggest_hosts") return Promise.resolve([]);
      return Promise.resolve(undefined);
    });

    setTerminalPrefs({ copyOnSelect: true });
    await vi.advanceTimersByTimeAsync(500);
    await flush();

    expect(writes()).toEqual([{ copy_on_select: true }]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("disk full"));
    expect(document.querySelector<HTMLElement>(".global-error-banner")?.hidden ?? true).toBe(true);
  });

  it("without an answer from ui_settings only the changed field goes out", async () => {
    // A failed read knows no stored state, and still the other fields do not
    // go along: their defaults would overwrite the file.
    invokeMock.mockImplementation((command: string, args?: unknown) => {
      if (command === "list_hosts") return Promise.resolve([]);
      // The first run reads both as a list; `undefined` would make it fail
      // in the background.
      if (command === "list_ssh_keys" || command === "suggest_hosts") return Promise.resolve([]);
      if (command === "ui_settings" && (args as { patch: unknown }).patch === null) return Promise.reject("io error");
      return Promise.resolve(undefined);
    });
    main();
    await flush();

    setTerminalPrefs({ fontSize: 12 });
    await vi.advanceTimersByTimeAsync(500);

    expect(writes()).toEqual([{ terminal_font_size: 12 }]);
  });

  it("stopSessionStatusPoll drops a pending write", async () => {
    main();
    await flush();

    setTerminalPrefs({ copyOnSelect: true });
    stopSessionStatusPoll();
    await vi.advanceTimersByTimeAsync(1000);

    expect(writes()).toEqual([]);
  });
});

// Android spec 2026-10-27 §5: the compact view and the touch key bar, which
// `main()` mounts on Android only.
describe("main: on Android", () => {
  const app = () => document.getElementById("app")!;
  let compact: boolean;
  let onQueryChange: () => void;

  function setCompact(value: boolean): void {
    compact = value;
    onQueryChange();
  }

  /** Starts the app on a phone in portrait, with one host that has the
   * session "a". */
  async function start(workspace: Partial<WorkspaceDto> = {}): Promise<void> {
    const ui = uiSettingsDto({ workspace: { ...uiSettingsDto().workspace, expanded: ["s1"], ...workspace } });
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "ui_settings") return Promise.resolve(ui);
      if (command === "begin_connect" || command === "connect_host") return Promise.resolve("r1");
      if (command === "list_sessions") return Promise.resolve(sessionList(["a"]));
      return Promise.resolve(undefined);
    });
    main();
    await flush();
  }

  beforeEach(() => {
    compact = true;
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Linux; Android 16; Pixel 7; wv) AppleWebKit/537.36 Chrome/141.0.0.0 Mobile Safari/537.36",
    );
    // jsdom has none; `COMPACT_QUERY` is the only query of the app.
    vi.stubGlobal("matchMedia", () => ({
      get matches() { return compact; },
      addEventListener: (_type: string, listener: () => void) => { onQueryChange = listener; },
      removeEventListener: () => {},
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.documentElement.classList.remove("compact");
  });

  // The switch in the top bar opens the sidebar there; the rail would only
  // redraw unseen with every notification.
  it("the compact view has no icon rail; a wider window brings it back", async () => {
    await start({ sidebar_collapsed: true });
    const rail = document.querySelector<HTMLElement>("#app > .sb-rail")!;
    expect(app().classList.contains("sidebar-collapsed")).toBe(true);
    expect(rail.hidden).toBe(true);
    expect(rail.querySelectorAll(".sb-rail-host")).toHaveLength(0);
    expect(app().classList.contains("sidebar-rail")).toBe(false);

    setCompact(false);
    expect(rail.hidden).toBe(false);
    expect(rail.querySelectorAll(".sb-rail-host")).toHaveLength(1);
    expect(app().classList.contains("sidebar-rail")).toBe(true);

    setCompact(true);
    expect(rail.hidden).toBe(true);
    expect(app().classList.contains("sidebar-rail")).toBe(false);
  });

  // A bar that appeared after the terminal has measured would resize it (Android
  // spec 2026-10-27 §5.2), and a resize can cost an agent its scrollback.
  it("the key bar is there only with an open terminal, and before that measures", async () => {
    const barHidden = () => document.querySelector("#touch-keys")!.hasAttribute("hidden");
    const hiddenAtMount: boolean[] = [];
    vi.spyOn(terminalHoisted.mountsByKey, "set").mockImplementation(() => {
      hiddenAtMount.push(barHidden());
      return terminalHoisted.mountsByKey;
    });
    await start();
    await connectFromSidebar("h1");
    expect(barHidden()).toBe(true);

    openViaSidebar("h1", "a");
    expect(hiddenAtMount).toEqual([false]);
    expect(barHidden()).toBe(false);

    document.querySelector<HTMLButtonElement>('.tile-btn[aria-label="Close terminal"]')!.click();
    expect(barHidden()).toBe(true);
  });

  // The window's `resize` event comes before the media query changes, so the
  // grid has then measured with the columns of the old view.
  it("a change of the view fits the open terminals to the new area", async () => {
    await start();
    await connectFromSidebar("h1");
    openViaSidebar("h1", "a");
    const before = terminalHoisted.refitCountByKey.get("r1/a") ?? 0;
    setCompact(false);
    expect(terminalHoisted.refitCountByKey.get("r1/a")).toBe(before + 1);
  });
});

// Sidebar spec 2026-11-14 §2 and §3: the collapse button in the footer, the
// icon rail of the collapsed sidebar with its setting, and the brand mark in
// the footer.
describe("main: icon rail and footer of the sidebar (sidebar spec 2026-11-14)", () => {
  let stored: UiSettingsDto;

  beforeEach(() => {
    vi.useFakeTimers();
    stored = uiSettingsDto();
    const h1 = hostEntry({ id: "s-h1", label: "h1", hostname: "10.0.0.1" });
    const h2 = hostEntry({ id: "s-h2", label: "h2", hostname: "10.0.0.2" });
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([h1, h2]);
      if (command === "list_ssh_keys" || command === "suggest_hosts") return Promise.resolve([]);
      if (command === "ui_settings") return Promise.resolve(stored);
      return Promise.resolve(undefined);
    });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const app = () => document.getElementById("app")!;
  const rail = () => document.querySelector<HTMLElement>("#app > .sb-rail")!;
  const collapseButton = () => document.querySelector<HTMLButtonElement>("#sidebar .sb-collapse")!;
  const expandButton = () => rail().querySelector<HTMLButtonElement>(".sb-rail-expand")!;
  const railHosts = () => Array.from(rail().querySelectorAll<HTMLButtonElement>(".sb-rail-host"));
  const classes = () => ["sidebar-collapsed", "sidebar-rail"].filter((name) => app().classList.contains(name));

  function patches(): Array<Record<string, unknown>> {
    return invokeMock.mock.calls
      .filter(([command]) => command === "ui_settings")
      .map(([, args]) => (args as { patch: Record<string, unknown> | null }).patch)
      .filter((patch): patch is Record<string, unknown> => patch !== null);
  }

  function selectedSettingsTab(): string | undefined {
    return document.querySelector('.dialog-panel [role="tab"][aria-selected="true"]')?.textContent ?? undefined;
  }

  function railSwitch(): HTMLButtonElement {
    pressKey(document.body, { key: ",", code: "Comma", ctrlKey: true });
    Array.from(document.querySelectorAll<HTMLButtonElement>('.dialog-panel [role="tab"]'))
      .find((candidate) => candidate.textContent === "Appearance")!
      .click();
    return document.querySelector<HTMLButtonElement>('.dialog-panel [role="tabpanel"] button[role="switch"]')!;
  }

  it("the icon rail sits between #sidebar and #grid and is hidden while the sidebar is expanded", async () => {
    main();
    await flush();

    const children = Array.from(app().children);
    expect(children.indexOf(rail())).toBe(children.indexOf(document.getElementById("sidebar")!) + 1);
    expect(children.indexOf(rail())).toBeLessThan(children.indexOf(document.getElementById("grid")!));
    expect(rail().hidden).toBe(true);
    expect(classes()).toEqual([]);
  });

  it("the footer button collapses: the icon rail appears with the hosts, the focus goes to its expand button", async () => {
    main();
    await flush();

    collapseButton().click();

    expect(classes()).toEqual(["sidebar-collapsed", "sidebar-rail"]);
    expect(rail().hidden).toBe(false);
    expect(railHosts().map((button) => button.title)).toEqual(["h1: Offline", "h2: Offline"]);
    expect(document.activeElement).toBe(expandButton());
    // The same path as the shortcut: the workspace remembers the collapse.
    await vi.advanceTimersByTimeAsync(500);
    expect(patches().map((patch) => (patch.workspace as { sidebar_collapsed: boolean } | undefined)?.sidebar_collapsed)).toEqual([true]);
  });

  it("the expand button leads back: the rail disappears, the focus is on the collapse button", async () => {
    main();
    await flush();
    collapseButton().click();

    expandButton().click();

    expect(classes()).toEqual([]);
    expect(rail().hidden).toBe(true);
    expect(document.activeElement).toBe(collapseButton());
  });

  it("Ctrl+Shift+B shows and hides the icon rail like the buttons", async () => {
    main();
    await flush();

    chord("b");
    expect(classes()).toEqual(["sidebar-collapsed", "sidebar-rail"]);
    expect(rail().hidden).toBe(false);
    chord("b");
    expect(classes()).toEqual([]);
    expect(rail().hidden).toBe(true);
  });

  it("a host in the icon rail expands the sidebar and puts the focus on its row", async () => {
    main();
    await flush();
    chord("b");

    railHosts()[1].click();

    expect(classes()).toEqual([]);
    expect(rail().hidden).toBe(true);
    expect(document.activeElement).toBe(hostRow("h2"));
  });

  it("Ctrl+Shift+E expands the sidebar and hides the icon rail", async () => {
    main();
    await flush();
    chord("b");

    chord("e");

    expect(classes()).toEqual([]);
    expect(rail().hidden).toBe(true);
    expect(document.getElementById("sidebar")!.contains(document.activeElement)).toBe(true);
  });

  it("saved as collapsed: after the start the icon rail shows", async () => {
    stored = uiSettingsDto({ workspace: { ...uiSettingsDto().workspace, sidebar_collapsed: true } });
    main();
    await flush();

    expect(classes()).toEqual(["sidebar-collapsed", "sidebar-rail"]);
    expect(rail().hidden).toBe(false);
    expect(railHosts()).toHaveLength(2);
  });

  it("with sidebar_rail = false, collapsing hides the sidebar completely, with no icon rail", async () => {
    stored = uiSettingsDto({ sidebar_rail: false });
    main();
    await flush();

    // Without the icon rail only the keyboard leads back: at this class
    // styles.css takes the collapse button out of the footer.
    expect(app().classList.contains("sidebar-no-rail")).toBe(true);
    chord("b");

    expect(classes()).toEqual(["sidebar-collapsed"]);
    expect(rail().hidden).toBe(true);
    expect(document.activeElement).not.toBe(expandButton());
    chord("b");
    expect(classes()).toEqual([]);
  });

  it("the class that removes the collapse button follows the switch, also with the sidebar expanded", async () => {
    main();
    await flush();
    expect(app().classList.contains("sidebar-no-rail")).toBe(false);

    const toggle = railSwitch();
    toggle.click();
    expect(app().classList.contains("sidebar-no-rail")).toBe(true);
    toggle.click();
    expect(app().classList.contains("sidebar-no-rail")).toBe(false);
  });

  // The focus was in the bar the shortcut takes away: it goes to the
  // counterpart, as after a click on either of the two buttons.
  it("Ctrl+Shift+B takes the focus along when its bar disappears", async () => {
    main();
    await flush();

    collapseButton().focus();
    chord("b");
    expect(document.activeElement).toBe(expandButton());
    chord("b");
    expect(document.activeElement).toBe(collapseButton());

    // If it was elsewhere, it stays there.
    collapseButton().blur();
    chord("b");
    expect(document.activeElement).toBe(document.body);
    chord("b");
    expect(document.activeElement).toBe(document.body);
  });

  it("settings from the icon rail: the focus returns to its button, but not to a hidden one", async () => {
    main();
    await flush();
    chord("b");
    const settings = rail().querySelector<HTMLButtonElement>(".sb-rail-bottom > button")!;

    settings.focus();
    settings.click();
    escape();
    await flush();
    expect(document.activeElement).toBe(settings);

    // The switch takes the icon rail away while the dialog is open.
    settings.click();
    Array.from(document.querySelectorAll<HTMLButtonElement>('.dialog-panel [role="tab"]'))
      .find((candidate) => candidate.textContent === "Appearance")!
      .click();
    document.querySelector<HTMLButtonElement>('.dialog-panel [role="tabpanel"] button[role="switch"]')!.click();
    expect(rail().hidden).toBe(true);
    escape();
    await flush();

    expect(document.querySelector(".dialog-panel")).toBeNull();
    expect(rail().contains(document.activeElement)).toBe(false);
  });

  it("the switch under Appearance acts at once on the collapsed sidebar and writes only sidebar_rail", async () => {
    main();
    await flush();
    chord("b");
    await vi.advanceTimersByTimeAsync(500);
    const before = patches().length;

    const toggle = railSwitch();
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    toggle.click();

    expect(classes()).toEqual(["sidebar-collapsed"]);
    expect(rail().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(patches().slice(before)).toEqual([{ sidebar_rail: false }]);

    toggle.click();
    expect(classes()).toEqual(["sidebar-collapsed", "sidebar-rail"]);
    expect(rail().hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(patches().slice(before)).toEqual([{ sidebar_rail: false }, { sidebar_rail: true }]);
  });

  it("the switch changes nothing visible on an expanded sidebar", async () => {
    main();
    await flush();

    railSwitch().click();

    expect(classes()).toEqual([]);
    expect(rail().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(patches()).toEqual([{ sidebar_rail: false }]);
  });

  it("the brand mark in the footer opens the settings on About, the gear on the first section", async () => {
    main();
    await flush();

    document.querySelector<HTMLButtonElement>("#sidebar .sb-brand")!.click();
    expect(selectedSettingsTab()).toBe("About");
    escape();
    expect(document.querySelector(".dialog-panel")).toBeNull();

    document.querySelector<HTMLButtonElement>("#sidebar .sb-head .sb-settings")!.click();
    expect(selectedSettingsTab()).toBe("General");
  });

  it("the icon rail's brand mark opens About, its gear the first section", async () => {
    main();
    await flush();
    chord("b");
    const [settings, brand] = Array.from(rail().querySelectorAll<HTMLButtonElement>(".sb-rail-bottom > button"));

    brand.click();
    expect(selectedSettingsTab()).toBe("About");
    escape();

    settings.click();
    expect(selectedSettingsTab()).toBe("General");
  });

  it("a new run of main() leaves no second icon rail behind", async () => {
    main();
    await flush();
    main();
    await flush();

    expect(document.querySelectorAll("#app > .sb-rail")).toHaveLength(1);
  });
});

// UX spec §7.8: the sidebar width is a [ui] field. It is read from the same
// `ui_settings` answer as the terminal settings and written through the same
// debounced writer, only `sidebar_width`. `views/sidebar-resize.test.ts`
// tests the handle itself (clamping, keys, double click); these tests check
// the wiring: the token on `#app`, one `refit()` per finished change, the
// saving.
describe("main: sidebar width (UX spec §7.8)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  function settingsCalls(): unknown[][] {
    return invokeMock.mock.calls.filter(([command]) => command === "ui_settings");
  }

  function widthWrites(): unknown[] {
    return settingsCalls()
      .map(([, args]) => (args as { patch: Record<string, unknown> | null }).patch)
      .filter((patch) => patch !== null && "sidebar_width" in patch);
  }

  /** The handle, with a stubbed pointer capture: jsdom has no
   * `setPointerCapture`, and the handle calls it on press. */
  function resizeHandle(): HTMLElement {
    const handle = document.querySelector<HTMLElement>("#sidebar > .sb-resize");
    if (!handle) throw new Error("sidebar resize handle not found");
    handle.setPointerCapture = vi.fn();
    return handle;
  }

  function widthToken(): string {
    return document.getElementById("app")!.style.getPropertyValue("--ab-sidebar-w");
  }

  function pointer(handle: HTMLElement, type: string, clientX: number): void {
    // The main button is down during the drag and up on release.
    const buttons = type === "pointerdown" || type === "pointermove" ? 1 : 0;
    handle.dispatchEvent(
      new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, buttons, pointerId: 1, clientX }),
    );
  }

  function press(handle: HTMLElement, key: string): void {
    handle.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  }

  function refitCount(key: string): number {
    return terminalHoisted.refitCountByKey.get(key) ?? 0;
  }

  /** Without hosts, with this answer to the read of `ui_settings`. */
  async function startWithoutHosts(read: () => Promise<unknown>): Promise<void> {
    invokeMock.mockImplementation((command: string, args?: unknown) => {
      if (command === "list_hosts") return Promise.resolve([]);
      if (command === "list_ssh_keys" || command === "suggest_hosts") return Promise.resolve([]);
      if (command === "ui_settings" && (args as { patch: unknown }).patch === null) return read();
      return Promise.resolve(undefined);
    });
    main();
    await flush();
  }

  /** Two connected hosts, `h1/s1` open in a tile. */
  async function startWithOpenTerminal(): Promise<void> {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    expect(tileTitles()).toContain("s1");
  }

  it("applies the stored width as soon as ui_settings answers, and does not write it back", async () => {
    await startWithoutHosts(() => Promise.resolve(uiSettingsDto({ sidebar_width: 320 })));

    expect(widthToken()).toBe("320px");
    expect(resizeHandle().getAttribute("aria-valuenow")).toBe("320");
    await vi.advanceTimersByTimeAsync(1000);
    expect(settingsCalls()).toEqual([["ui_settings", { patch: null }]]);
  });

  // Rust accepts 200 to 207, but the sidebar is at least 208 wide. The file
  // keeps its value until the user picks a width.
  it("shows a stored 200 as 208 and schedules no write", async () => {
    await startWithoutHosts(() => Promise.resolve(uiSettingsDto({ sidebar_width: 200 })));

    expect(widthToken()).toBe("208px");
    expect(resizeHandle().getAttribute("aria-valuenow")).toBe("208");
    await vi.advanceTimersByTimeAsync(1000);
    expect(settingsCalls()).toEqual([["ui_settings", { patch: null }]]);
  });

  it("keeps 240 when reading ui_settings fails", async () => {
    await startWithoutHosts(() => Promise.reject("io error"));

    // No value on the element: the default from styles.css applies.
    expect(widthToken()).toBe("");
    expect(resizeHandle().getAttribute("aria-valuenow")).toBe("240");
    await vi.advanceTimersByTimeAsync(1000);
    expect(widthWrites()).toEqual([]);
  });

  it("refits open terminals once when the stored width arrives only after the grid", async () => {
    let answer!: (dto: UiSettingsDto) => void;
    invokeMock.mockImplementation((command: string, args?: unknown) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "list_ssh_keys" || command === "suggest_hosts") return Promise.resolve([]);
      if (command === "begin_connect" || command === "connect_host") return Promise.resolve("r1");
      if (command === "list_sessions") return Promise.resolve(sessionList(["s1"]));
      if (command === "ui_settings" && (args as { patch: unknown }).patch === null) {
        return new Promise<UiSettingsDto>((resolve) => (answer = resolve));
      }
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    expect(tileTitles()).toContain("s1");
    const before = refitCount("r1/s1");

    answer(uiSettingsDto({ sidebar_width: 320 }));
    await flush();

    expect(widthToken()).toBe("320px");
    expect(refitCount("r1/s1")).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(widthWrites()).toEqual([]);
  });

  it("dragging from 240 to 300: the token follows, one refit on release, 300 is saved", async () => {
    await startWithOpenTerminal();
    const before = refitCount("r-h1/s1");
    const handle = resizeHandle();

    // A drag that ends at the same width refits nothing and saves nothing.
    // No stored width was read here, so a write would send 240.
    pointer(handle, "pointerdown", 500);
    pointer(handle, "pointermove", 530);
    pointer(handle, "pointermove", 500);
    pointer(handle, "pointerup", 500);
    pointer(handle, "lostpointercapture", 0);
    expect(refitCount("r-h1/s1")).toBe(before);

    pointer(handle, "pointerdown", 500);
    pointer(handle, "pointermove", 530);
    pointer(handle, "pointermove", 560);
    expect(widthToken()).toBe("300px");
    expect(refitCount("r-h1/s1")).toBe(before);

    pointer(handle, "pointerup", 560);
    pointer(handle, "lostpointercapture", 0);
    expect(refitCount("r-h1/s1")).toBe(before + 1);
    expect(widthWrites()).toEqual([]);

    await vi.advanceTimersByTimeAsync(500);
    expect(widthWrites()).toEqual([{ sidebar_width: 300 }]);
  });

  it("keys and double click: one refit per change, the last width is saved, debounced", async () => {
    await startWithOpenTerminal();
    const before = refitCount("r-h1/s1");
    const handle = resizeHandle();

    press(handle, "ArrowRight");
    press(handle, "ArrowRight");
    press(handle, "ArrowLeft");
    expect(widthToken()).toBe("256px");
    expect(refitCount("r-h1/s1")).toBe(before + 3);
    await vi.advanceTimersByTimeAsync(500);
    expect(widthWrites()).toEqual([{ sidebar_width: 256 }]);

    handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    expect(widthToken()).toBe("240px");
    expect(refitCount("r-h1/s1")).toBe(before + 4);
    // Already 240: Home changes nothing, refits nothing, saves nothing.
    press(handle, "Home");
    expect(refitCount("r-h1/s1")).toBe(before + 4);
    await vi.advanceTimersByTimeAsync(500);
    expect(widthWrites()).toEqual([{ sidebar_width: 256 }, { sidebar_width: 240 }]);
  });

  it("the handle sits in #sidebar after the sidebar view and is hidden while the sidebar is collapsed", async () => {
    await setupTwoHostsThreeSessions();
    const handle = resizeHandle();
    expect(handle.previousElementSibling?.classList.contains("sidebar")).toBe(true);
    expect(handle.hidden).toBe(false);

    chord("b");
    expect(handle.hidden).toBe(true);
    chord("b");
    expect(handle.hidden).toBe(false);
  });

  // Collapsing only sets a class on `#app`; the token next to it stays and
  // applies again after expanding.
  it("the width survives collapsing and expanding", async () => {
    await setupTwoHostsThreeSessions();
    const handle = resizeHandle();
    press(handle, "ArrowRight");
    expect(widthToken()).toBe("256px");

    chord("b");
    chord("b");
    expect(widthToken()).toBe("256px");
    expect(handle.getAttribute("aria-valuenow")).toBe("256");
    await vi.advanceTimersByTimeAsync(500);
    expect(widthWrites()).toEqual([{ sidebar_width: 256 }]);
  });

  // Once the user has picked a width in this run, a stored one that arrives
  // later does not replace it.
  it("a stored width that arrives late does not replace one already picked", async () => {
    let answer!: (dto: UiSettingsDto) => void;
    await startWithoutHosts(() => new Promise<UiSettingsDto>((resolve) => (answer = resolve)));
    const handle = resizeHandle();
    press(handle, "ArrowRight");
    expect(widthToken()).toBe("256px");

    answer(uiSettingsDto({ sidebar_width: 320 }));
    await flush();

    expect(widthToken()).toBe("256px");
    expect(handle.getAttribute("aria-valuenow")).toBe("256");
    await vi.advanceTimersByTimeAsync(500);
    expect(widthWrites()).toEqual([{ sidebar_width: 256 }]);
  });
});


describe("main: reserved connection attempts", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }
  it("releases a late reservation without connecting it over a newer successful attempt", async () => {
    const oldBegin = deferred<string>();
    let begins = 0;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "begin_connect") return ++begins === 1 ? oldBegin.promise : Promise.resolve("new-reservation");
      if (command === "connect_host") return Promise.resolve("new-reservation");
      if (command === "list_sessions") return Promise.resolve(sessionList([]));
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("begin_connect", {});
    hostActionButton("h1", "Disconnect").click();
    hostActionButton("h1", "Connect").click();
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    oldBegin.resolve("old-reservation");
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "old-reservation" });
    const connects = invokeMock.mock.calls.filter(([command]) => command === "connect_host");
    expect(connects).toHaveLength(1);
    expect(connects[0][1]).toEqual(expect.objectContaining({ hostId: "new-reservation" }));
    expect(invokeMock).not.toHaveBeenCalledWith("disconnect_host", { hostId: "new-reservation" });
    expect(hostIndicatorClass("h1")).toContain("ind-on");
  });

  it("does not let a cancelled connect rejection fail its newer successful generation", async () => {
    const oldConnect = deferred<string>();
    let begins = 0;
    invokeMock.mockImplementation((command: string, args?: unknown) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "begin_connect") return Promise.resolve(++begins === 1 ? "old-runtime" : "new-runtime");
      if (command === "connect_host") return (args as {hostId: string}).hostId === "old-runtime" ? oldConnect.promise : Promise.resolve("new-runtime");
      if (command === "list_sessions") return Promise.resolve(sessionList([]));
      return Promise.resolve(undefined);
    });
    main(); await flush();
    hostActionButton("h1", "Connect").click(); await flush();
    hostActionButton("h1", "Disconnect").click();
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "old-runtime" });
    hostActionButton("h1", "Connect").click(); await flush();
    oldConnect.reject({ code: "connect_cancelled", message: "Old attempt cancelled." });
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(hostRow("h1").parentElement!.textContent).not.toContain("Old attempt cancelled.");
    expect(invokeMock).not.toHaveBeenCalledWith("disconnect_host", { hostId: "new-runtime" });
  });

  it("shows reservation capacity failure without starting an unowned connection", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "begin_connect") return Promise.reject({ code: "connect_capacity", message: "Too many connection attempts." });
      return Promise.resolve(undefined);
    });
    main(); await flush();
    hostActionButton("h1", "Connect").click(); await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-fail");
    expect(hostRow("h1").parentElement!.textContent).toContain("Too many connection attempts.");
    expect(invokeMock).not.toHaveBeenCalledWith("connect_host", expect.anything());
    expect(invokeMock).not.toHaveBeenCalledWith("disconnect_host", expect.anything());
  });

  it("holds an early Add host submission until every TOFU listener is ready", async () => {
    const closedListener = deferred<() => void>();
    listenMock.mockImplementation((name, handler) => {
      listeners.set(name, handler as (event: { payload: unknown }) => void);
      return name === "hostkey://request-closed" ? closedListener.promise : Promise.resolve(vi.fn());
    });
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "suggest_hosts" || command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve("early-runtime");
      if (command === "connect_host") return new Promise<string>(() => {});
      return Promise.resolve(undefined);
    });
    main(); await flush();
    document.querySelector<HTMLButtonElement>(".sb-btn")!.click(); await flush();
    const view = document.querySelector<HTMLElement>(".dialog-body .host-form-view")!;
    fillHostForm(view, "early-host", "test-user", "22");
    chooseAgentAuth(view);
    submitDialogForm(); await flush();
    expect(invokeMock).not.toHaveBeenCalledWith("begin_connect", expect.anything());
    closedListener.resolve(vi.fn()); await flush();
    expect(invokeMock).toHaveBeenCalledWith("connect_host", expect.objectContaining({ hostId: "early-runtime" }));
  });
});

/** A row of `list_sessions` with every field Rust serializes. */
function sessionItem(overrides: {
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
function socketSessions(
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
function sessionList(
  own: Array<SessionListItemDto | string>,
  opts: { default?: SocketSessionsDto | null } = {},
): SessionListDto {
  return { own: socketSessions(own), default: opts.default ?? null };
}

/** `poll_status` answer: one complete numeric inventory of one tmux server.
 * Both optional sources answered unless `sources` says otherwise -- without
 * the flags every poll would look like a failed source (UX spec §5.2). */
function statusPoll(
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
function incompletePoll(): StatusPollDto {
  return { complete: false, server_pid: null, server_start_time: null, sessions: [], agents_ok: false, titles_ok: false };
}

/** A `poll_status` answer (Rust `commands::StatusPollsDto`): `poll` is the
 * result of the app's own socket; the default socket is missing (`null`)
 * unless `defaultPoll` gives it. */
function statusPolls(poll: StatusPollDto, defaultPoll: SocketPollDto | null = null): StatusPollsDto {
  return { own: { poll, error: null }, default: defaultPoll };
}

describe("main: session status overlay poll", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  async function connectWithItems(items: Array<SessionListItemDto | string>): Promise<void> {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") return Promise.resolve("r1");
      if (command === "list_sessions") return Promise.resolve(sessionList(items));
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
  }

  /** From here on the host answers with these rows and this list. */
  function answer(poll: StatusPollDto | StatusPollsDto, list: SessionListItemDto[] | SessionListDto): void {
    invokeMock.mockClear();
    invokeMock.mockImplementation((command: string) => {
      if (command === "poll_status") return Promise.resolve("own" in poll ? poll : statusPolls(poll));
      if (command === "list_sessions") return Promise.resolve(Array.isArray(list) ? sessionList(list) : list);
      return Promise.resolve(undefined);
    });
  }
  async function pass(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    await flush();
  }
  const callsOf = (name: string) => invokeMock.mock.calls.filter(([command]) => command === name).length;
  const names = () => Array.from(document.querySelectorAll("#sidebar .row-session .row-label")).map((el) => el.textContent);
  const S1 = sessionItem({ display_name: "s1", session_id: 1 });
  const S2 = sessionItem({ display_name: "s2", session_id: 2 });

  it("lists a session another device started, without opening it", async () => {
    await connectWithItems([S1]);
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    expect(names()).toEqual(["s1"]);
    answer(statusPoll([{ session_id: 1, status: "idle" }, { session_id: 2, status: "busy" }]), [S1, S2]);
    await pass(2000);
    expect(callsOf("list_sessions")).toBe(1);
    expect(names()).toEqual(["s1", "s2"]);
    expect(document.querySelectorAll(".tile")).toHaveLength(1);
    await pass(12000);
    // Every ID is in the list now, so the polls load it no more.
    expect(callsOf("list_sessions")).toBe(1);
    expect(document.querySelector(".tile-agent:not([hidden]) .st")?.textContent).toBe("Idle");
  });

  it("loads the list again for a new tmux server that gives out the same IDs", async () => {
    await connectWithItems([S1]);
    answer(statusPoll([{ session_id: 1, status: "idle" }], { pid: 51, start: 2000 }), [
      { ...S1, display_name: "other", server_pid: 51, server_start_time: 2000 },
    ]);
    expandHost("h1");
    await pass(2000);
    expect(names()).toEqual(["other"]);
    await pass(12000);
    expect(callsOf("list_sessions")).toBe(1);
  });

  const BOTH = statusPoll([{ session_id: 1, status: "idle" }, { session_id: 2, status: "busy" }]);
  const LIST_FAILED: SessionListErrorDto = { code: "other", message: "boom", control_generation: 0 };
  const FOREIGN = { ...sessionItem({ display_name: "main", session_id: 7 }), server_pid: 60, server_start_time: 2000 };
  const FOREIGN_POLL: SocketPollDto = { poll: statusPoll([{ session_id: 7, status: "idle" }], { pid: 60, start: 2000 }), error: null };

  // A tile goes by the session's name. Without the check, the list would close
  // the tile of a live session that was renamed, and the focus with it.
  it.each([
    ["is gone", statusPoll([{ session_id: 2, status: "idle" }]), [S2], ["s2"]],
    ["was renamed", BOTH, [{ ...S1, display_name: "renamed" }, S2], ["renamed", "s2"]],
    [
      "was on a server that is gone",
      statusPoll([{ session_id: 1, status: "idle" }], { pid: 51, start: 2000 }),
      [{ ...S1, server_pid: 51, server_start_time: 2000 }, { ...S2, server_pid: 51, server_start_time: 2000 }],
      ["s1", "s2"],
    ],
  ])("does not write a list by itself while a tile shows a session that %s", async (_, poll, list, after) => {
    await connectWithItems([S1]);
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    answer(poll, list);
    await pass(30000);
    expect(callsOf("list_sessions")).toBeGreaterThan(0);
    expect(names()).toEqual(["s1"]);
    expect(document.querySelectorAll(".tile")).toHaveLength(1);
    document.querySelector<HTMLButtonElement>('.tile [aria-label="Close terminal"]')!.click();
    await pass(30000);
    expect(names()).toEqual(after);
  });

  it("writes the other socket's sessions while a tile holds back the list of its own", async () => {
    await connectWithItems([S1]);
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    answer(statusPolls(BOTH, FOREIGN_POLL), sessionList([{ ...S1, display_name: "renamed" }, S2], { default: socketSessions([FOREIGN]) }));
    await pass(2000);
    expect(names()).toEqual(["s1", "main"]);
    expect(document.querySelectorAll(".tile")).toHaveLength(1);
  });

  // Such as a Windows host whose psmux version is not measured: the poll names
  // the sessions, the list stays empty.
  it("asks less and less often while the list does not have the session", async () => {
    await connectWithItems([S1]);
    answer(BOTH, [S1]);
    await pass(2000);
    expect(callsOf("list_sessions")).toBe(1);
    await pass(8000);
    expect(callsOf("list_sessions")).toBe(1);
    await pass(4000);
    expect(callsOf("list_sessions")).toBe(2);
    // After 10 s, then 20, 40 and 80 s.
    await pass(130000);
    expect(callsOf("list_sessions")).toBe(4);
    // Other news do not wait for that.
    answer(statusPoll([...BOTH.sessions, { session_id: 3, status: "idle", status_reason: "" }]), [
      S1,
      S2,
      sessionItem({ display_name: "s3", session_id: 3 }),
    ]);
    expandHost("h1");
    await pass(2000);
    expect(names()).toEqual(["s1", "s2", "s3"]);
  });

  it("shows no error for a list that failed by itself, and tries again", async () => {
    await connectWithItems([S1]);
    expandHost("h1");
    answer(BOTH, { own: { ...socketSessions([]), error: LIST_FAILED }, default: null });
    await pass(4000);
    expect(callsOf("list_sessions")).toBe(1);
    expect(document.querySelector(".session-list-notice")).toBeNull();
    answer(BOTH, [S1, S2]);
    await pass(12000);
    expect(names()).toEqual(["s1", "s2"]);
  });

  it.each([
    ["own", { own: { ...socketSessions([]), error: LIST_FAILED }, default: socketSessions([FOREIGN]) }, ["s1", "main"]],
    ["default", { own: socketSessions([S1, S2]), default: { ...socketSessions([]), error: LIST_FAILED } }, ["s1", "s2"]],
  ])("writes the other half of a list by itself when the %s socket fails", async (_, list, after) => {
    await connectWithItems([S1]);
    expandHost("h1");
    answer(statusPolls(BOTH, FOREIGN_POLL), list);
    await pass(2000);
    expect(names()).toEqual(after);
    expect(document.querySelector(".session-list-notice")).toBeNull();
  });

  // `tmux new -t` puts both sessions in a group, and the list no longer names
  // their server. That is still the same session.
  it("lists other sessions when the one in a tile has lost its binding in the list", async () => {
    const bound = { ...FOREIGN, window_id: 1, pane_id: 1, pane_pid: 101 };
    await connectWithItems([S1]);
    answer(statusPolls(statusPoll([{ session_id: 1, status: "idle" }]), FOREIGN_POLL), sessionList([S1], { default: socketSessions([bound]) }));
    expandHost("h1");
    await pass(2000);
    openViaSidebar("h1", "main");
    await flush();
    const unbound = { server_pid: null, server_start_time: null, window_id: null, pane_id: null, pane_pid: null };
    answer(
      statusPolls(statusPoll([{ session_id: 1, status: "idle" }]), {
        poll: statusPoll([{ session_id: 7, status: "idle" }, { session_id: 8, status: "idle" }], { pid: 60, start: 2000 }),
        error: null,
      }),
      sessionList([S1], { default: socketSessions([{ ...bound, ...unbound }, { ...bound, ...unbound, display_name: "main-1", session_id: 8 }]) }),
    );
    await pass(14000);
    expect(names()).toEqual(["s1", "main", "main-1"]);
    expect(document.querySelectorAll(".tile")).toHaveLength(1);
  });

  it("takes no longer than 80 s after a tile that held back the list for an hour", async () => {
    await connectWithItems([S1]);
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    answer(BOTH, [{ ...S1, display_name: "renamed" }, S2]);
    await pass(3_600_000);
    expect(names()).toEqual(["s1"]);
    document.querySelector<HTMLButtonElement>('.tile [aria-label="Close terminal"]')!.click();
    await pass(83000);
    expect(names()).toEqual(["renamed", "s2"]);
  });

  it("does not load a list for news while another one is running", async () => {
    await connectWithItems([S1]);
    expandHost("h1");
    answer(BOTH, [S1, S2]);
    const fast = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command: string) =>
      command === "poll_status" || command === "list_sessions"
        ? new Promise((resolve) => setTimeout(() => resolve(fast(command)), command === "poll_status" ? 500 : 3000))
        : fast(command),
    );
    await pass(2100);
    expect(callsOf("poll_status")).toBe(1);
    hostActionButton("h1", "Reload sessions").click();
    await pass(1000);
    expect(callsOf("list_sessions")).toBe(1);
    await pass(2000);
    expect(names()).toEqual(["s1", "s2"]);
  });

  // The polls pause while a list runs. Counted from its start, the next one
  // would follow a slow list at once.
  it("counts the wait from the end of a slow list", async () => {
    await connectWithItems([S1]);
    answer(statusPolls(BOTH), sessionList([S1]));
    const fast = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command: string) =>
      command === "list_sessions"
        ? new Promise((resolve) => setTimeout(() => resolve(sessionList([S1])), 14000))
        : fast(command),
    );
    await pass(24000);
    expect(callsOf("list_sessions")).toBe(1);
    await pass(4000);
    expect(callsOf("list_sessions")).toBe(2);
  });

  it("marks a missing bound session ended without closing its tile", async () => {
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "unknown" }),
    ]);
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    expect(tileTitles()).toContain("s1");
    invokeMock.mockImplementation((command: string) => {
      if (command === "poll_status") return Promise.resolve(statusPolls(statusPoll([])));
      return Promise.resolve(undefined);
    });
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(tileTitles()).toContain("s1");
    expect(document.querySelector(".tile-agent:not([hidden]) .st")?.textContent).toBe("Ended");
  });

  it("does not invent ended when a poll fails", async () => {
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "idle", status_reason: "agent is idle" }),
    ]);
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    invokeMock.mockImplementation((command: string) => {
      if (command === "poll_status") return Promise.reject(new Error("control down"));
      return Promise.resolve(undefined);
    });
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    // The last value is history now (MVP spec §4.6): shown as not updated, not as current.
    expect(document.querySelector(".tile-agent:not([hidden]) .st")?.textContent).toMatch(/^As of /);
    expect(Array.from(document.querySelectorAll("#sidebar .row-session .row-label")).map((el) => el.textContent)).toEqual(["s1"]);
  });

  // UX spec §11: the announcement of waiting sessions lives outside #app. An
  // open dialog makes #app `inert`, and assistive technology would no longer
  // see a live region inside it.
  it("announces newly waiting sessions outside #app, also while a dialog makes #app inert", async () => {
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "idle", status_reason: "agent is idle" }),
    ]);
    chord("p"); // quick open: a dialog that needs nothing from the backend
    expect(document.querySelector(".dialog-panel")).not.toBeNull();
    expect(document.getElementById("app")!.inert).toBe(true);
    invokeMock.mockImplementation((command: string) =>
      Promise.resolve(
        command === "poll_status"
          ? statusPolls(statusPoll([{ session_id: 1, status: "waiting", status_reason: "permission prompt" }]))
          : undefined,
      ),
    );
    await vi.advanceTimersByTimeAsync(2000);
    await flush();

    const live = Array.from(document.querySelectorAll<HTMLElement>('[aria-live="polite"]')).filter(
      (region) => region.textContent === "1 waiting",
    );
    expect(live).toHaveLength(1);
    expect(document.getElementById("app")!.contains(live[0])).toBe(false);
  });

  it("drops the waiting count when a status poll fails", async () => {
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "waiting", status_reason: "permission prompt" }),
    ]);
    expect(document.title).toBe("(1) aidevbridge");
    invokeMock.mockImplementation((command: string) => {
      if (command === "poll_status") return Promise.reject(new Error("control down"));
      return Promise.resolve(undefined);
    });
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(document.title).toBe("aidevbridge");
  });

  it("puts the waiting count in the window title after a status poll", async () => {
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "idle", status_reason: "agent is idle" }),
    ]);
    invokeMock.mockImplementation((command: string) => {
      if (command === "poll_status") {
        return Promise.resolve(statusPolls(statusPoll([{ session_id: 1, status: "waiting", status_reason: "permission prompt" }])));
      }
      return Promise.resolve(undefined);
    });
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(document.title).toBe("(1) aidevbridge");
  });

  // The native window gets its title only when it changes: otherwise every
  // AppState notification would send an IPC call.
  describe("native window title", () => {
    function pollWith(status: "idle" | "waiting"): void {
      invokeMock.mockImplementation((command: string) =>
        Promise.resolve(
          command === "poll_status"
            ? statusPolls(statusPoll([{ session_id: 1, status, status_reason: status === "waiting" ? "permission prompt" : "agent is idle" }]))
            : undefined,
        ),
      );
    }

    async function bootIdle(): Promise<void> {
      await connectWithItems([
        sessionItem({ display_name: "s1", session_id: 1, status: "idle", status_reason: "agent is idle" }),
      ]);
      windowHoisted.setTitle.mockClear();
    }

    it("does not set it again while the waiting count stays, and sets it once when a session waits", async () => {
      await bootIdle();
      // Expanding and collapsing notifies, but does not change the count.
      expandHost("h1");
      expandHost("h1");
      await flush();
      expect(windowHoisted.setTitle).not.toHaveBeenCalled();

      pollWith("waiting");
      await vi.advanceTimersByTimeAsync(2000);
      await flush();
      expect(windowHoisted.setTitle.mock.calls).toEqual([["(1) aidevbridge"]]);
    });

    it("tries a rejected title again on a later notification, exactly once", async () => {
      await bootIdle();
      windowHoisted.setTitle.mockRejectedValueOnce(new Error("window gone"));
      pollWith("waiting");
      await vi.advanceTimersByTimeAsync(2000);
      await flush();
      expandHost("h1");
      await flush();
      // The rejected call and exactly one new one; after that the title is set.
      expect(windowHoisted.setTitle.mock.calls).toEqual([["(1) aidevbridge"], ["(1) aidevbridge"]]);

      expandHost("h1");
      await flush();
      expect(windowHoisted.setTitle).toHaveBeenCalledTimes(2);
    });

    it("an old rejection that arrives after a newer title does not reset that title", async () => {
      await bootIdle();
      let rejectOld!: (error: unknown) => void;
      windowHoisted.setTitle.mockImplementationOnce(
        () => new Promise<void>((_resolve, reject) => {
          rejectOld = reject;
        }),
      );
      pollWith("waiting");
      await vi.advanceTimersByTimeAsync(2000);
      await flush();
      pollWith("idle");
      await vi.advanceTimersByTimeAsync(2000);
      await flush();
      expect(document.title).toBe("aidevbridge");

      rejectOld(new Error("window gone"));
      await flush();
      expandHost("h1");
      await flush();

      expect(windowHoisted.setTitle.mock.calls).toEqual([["(1) aidevbridge"], ["aidevbridge"]]);
    });
  });

  it("Ctrl+Shift+A and the waiting lane take the session that waited first (grid spec 2026-10-19 §7)", async () => {
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "idle", status_reason: "agent is idle" }),
      sessionItem({ display_name: "s3", session_id: 3, status: "idle", status_reason: "agent is idle" }),
    ]);
    const poll = (rows: Array<{ session_id: number; status: string; status_reason?: string }>): void => {
      invokeMock.mockImplementation((command: string) =>
        Promise.resolve(command === "poll_status" ? statusPolls(statusPoll(rows)) : undefined),
      );
    };
    // First s3 waits, one poll later s1 too.
    poll([
      { session_id: 1, status: "idle", status_reason: "agent is idle" },
      { session_id: 3, status: "waiting", status_reason: "permission prompt" },
    ]);
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    poll([
      { session_id: 1, status: "waiting", status_reason: "permission prompt" },
      { session_id: 3, status: "waiting", status_reason: "permission prompt" },
    ]);
    await vi.advanceTimersByTimeAsync(2000);
    await flush();

    // In the order of the sidebar, s1 would come first.
    const lane = Array.from(document.querySelectorAll("#sidebar .sb-lane .row-label")).map((el) => el.textContent);
    expect(lane).toEqual(["s3", "s1"]);
    chord("a");
    await flush();
    expect(focusedTileTitle()).toBe("s3");

    const next = document.querySelector<HTMLButtonElement>("#sidebar button.sb-lane-head")!;
    expect(next.title).toBe("Jump to the next waiting session (Ctrl+Shift+A)");
    next.click();
    await flush();
    expect(focusedTileTitle()).toBe("s1");
  });

  // Notification spec 2026-12-23.
  describe("a session starts to wait while the window is in the background", () => {
    const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0";
    const notifications = () => calls("waiting_notification").map(([, args]) => (args as { notification: unknown }).notification);

    /** The switches of the settings' first section, General. */
    function generalSwitches(): HTMLButtonElement[] {
      pressKey(document.body, { key: ",", code: "Comma", ctrlKey: true });
      return Array.from(document.querySelectorAll<HTMLButtonElement>('.dialog-panel [role="tabpanel"] button[role="switch"]'));
    }

    /** s1 is open in the focused tile and starts to wait. */
    async function focusedTileWaits(): Promise<void> {
      vi.spyOn(document, "hasFocus").mockReturnValue(false);
      invokeMock.mockImplementation((command: string) =>
        Promise.resolve(
          command === "poll_status"
            ? statusPolls(statusPoll([{ session_id: 1, status: "waiting", status_reason: "permission prompt" }]))
            : undefined,
        ),
      );
      await vi.advanceTimersByTimeAsync(2000);
      await flush();
    }

    async function openS1(): Promise<void> {
      await connectWithItems([sessionItem({ display_name: "s1", session_id: 1, status: "busy", status_reason: "agent is busy" })]);
      expandHost("h1");
      openViaSidebar("h1", "s1");
      await flush();
    }

    it("the taskbar flashes for the session of the focused tile too, and nothing else happens by default", async () => {
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue(WINDOWS);
      await openS1();
      await focusedTileWaits();
      expect(attentionRequests()).toBe(1);
      expect(notifications()).toEqual([]);
    });

    it("turned on under General, Windows shows a notification until the window comes to the front", async () => {
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue(WINDOWS);
      await openS1();
      const [, notify] = generalSwitches();
      expect(notify.getAttribute("aria-checked")).toBe("false");
      notify.click();
      pressKey(document.body, { key: "Escape", code: "Escape" });
      await vi.advanceTimersByTimeAsync(500);
      expect(calls("ui_settings").map(([, args]) => (args as { patch: unknown }).patch)).toContainEqual({ notify_waiting: true });

      await focusedTileWaits();
      expect(notifications()).toEqual([{ title: "s1 is waiting", body: "h1", quiet: false }]);
      window.dispatchEvent(new Event("focus"));
      await flush();
      expect(notifications()).toEqual([{ title: "s1 is waiting", body: "h1", quiet: false }, null]);
    });

    it("other systems do not offer the switch", async () => {
      await openS1();
      expect(generalSwitches()).toHaveLength(1);
    });
  });

  // Spec 2026-12-22 §2 and §3.
  describe("finished sessions", () => {
    const rows = () => Array.from(document.querySelectorAll("#sidebar .row-lane--finished .row-label")).map((el) => el.textContent);
    const announced = (text: string) =>
      Array.from(document.querySelectorAll("body > [aria-live='polite']")).some((region) => region.textContent === text);

    /** s1 is open in the focused tile, s3 is not open; both work, and then
     * both are idle. */
    async function bothFinish(windowInFront: boolean): Promise<void> {
      const inFront = vi.spyOn(document, "hasFocus").mockReturnValue(true);
      await connectWithItems([
        sessionItem({ display_name: "s1", session_id: 1, status: "busy", status_reason: "agent is busy" }),
        sessionItem({ display_name: "s3", session_id: 3, status: "busy", status_reason: "agent is busy" }),
      ]);
      expandHost("h1");
      openViaSidebar("h1", "s1");
      await flush();
      inFront.mockReturnValue(windowInFront);
      invokeMock.mockImplementation((command: string) =>
        Promise.resolve(
          command === "poll_status"
            ? statusPolls(statusPoll([
                { session_id: 1, status: "idle", status_reason: "agent is idle" },
                { session_id: 3, status: "idle", status_reason: "agent is idle" },
              ]))
            : undefined,
        ),
      );
      await vi.advanceTimersByTimeAsync(2000);
      await flush();
    }

    it("the lane names the one nobody looks at; opening it takes it off again", async () => {
      await bothFinish(true);
      expect(rows()).toEqual(["s3"]);
      expect(announced("s3 finished")).toBe(true);
      expect(document.title).toBe("aidevbridge");
      expect(windowHoisted.requestUserAttention).not.toHaveBeenCalledWith(expect.any(Number));

      document.querySelector<HTMLButtonElement>("#sidebar .row-lane--finished")!.click();
      await flush();
      expect(focusedTileTitle()).toBe("s3");
      expect(document.querySelector("#sidebar .sb-lane")).toBeNull();
    });

    it("while the window is in the background the focused tile counts as well, until the window comes to the front", async () => {
      await bothFinish(false);
      expect(rows().sort()).toEqual(["s1", "s3"]);
      expect(announced("2 finished")).toBe(true);
      // Not at once: the click that brings the window to the front still has
      // to land on what was under it.
      vi.spyOn(document, "hasFocus").mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(LOOKED_AT_MS - 1);
      expect(rows().sort()).toEqual(["s1", "s3"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(rows()).toEqual(["s3"]);
    });

    it("Clear empties the list, and the next poll does not bring it back", async () => {
      await bothFinish(false);
      document.querySelector<HTMLButtonElement>("#sidebar .sb-lane-clear")!.click();
      expect(document.querySelector("#sidebar .sb-lane")).toBeNull();
      // Another reason, so that the poll changes the state.
      invokeMock.mockImplementation((command: string) =>
        Promise.resolve(
          command === "poll_status"
            ? statusPolls(statusPoll([1, 3].map((session_id) => ({ session_id, status: "idle", status_reason: "still idle" }))))
            : undefined,
        ),
      );
      await vi.advanceTimersByTimeAsync(4000);
      await flush();
      expect(sessionButton("h1", "s3").querySelector<HTMLElement>(".st")?.title).toContain("still idle");
      expect(document.querySelector("#sidebar .sb-lane")).toBeNull();
    });

    it("the count in the icon rail opens the sidebar and puts the focus on the first of them", async () => {
      await bothFinish(false);
      document.querySelector<HTMLButtonElement>("#sidebar .sb-collapse")!.click();
      document.querySelector<HTMLButtonElement>(".sb-rail-finished")!.click();
      expect(document.querySelector<HTMLElement>(".sb-rail")!.hidden).toBe(true);
      expect(document.activeElement?.classList.contains("row-lane--finished")).toBe(true);
    });
  });

  // Ctrl+Shift+E means the host list: the waiting lane sits above the hosts
  // (grid spec 2026-10-19 §7), and the jump skips it. `focusSidebar` (main.ts)
  // focuses the first focusable element of the list outside the lane, which
  // is the first host row whatever its `tabindex`; the `focusin` sync of the
  // list in `sidebar.ts` then moves the list's tab stop there. The lane is
  // reached with Arrow Up and Home.
  it("Ctrl+Shift+E lands on the host row while sessions wait, not in the waiting lane", async () => {
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "waiting", status_reason: "permission prompt" }),
    ]);
    const laneRow = () => document.querySelector<HTMLElement>("#sidebar .sb-lane .row-lane")!;
    expect(laneRow()).not.toBeNull();

    chord("e");
    await flush();
    expect(document.activeElement).toBe(hostRow("h1"));
    expect(document.activeElement?.closest(".sb-lane")).toBeNull();
    // The list's tab stop is on the host row, not in the lane.
    expect([hostRow("h1").tabIndex, laneRow().tabIndex]).toEqual([0, -1]);

    // With the tab stop in the lane before, the jump still goes to the host
    // row, and the tab stop moves out of the lane to it.
    laneRow().focus();
    expect(laneRow().tabIndex).toBe(0);
    (document.activeElement as HTMLElement).blur();
    await vi.advanceTimersByTimeAsync(1);
    chord("e");
    await flush();
    expect(document.activeElement).toBe(hostRow("h1"));
    expect([hostRow("h1").tabIndex, laneRow().tabIndex]).toEqual([0, -1]);
  });

  it("counts a session that is already waiting when the list first loads", async () => {
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "waiting", status_reason: "permission prompt" }),
    ]);
    expect(document.title).toBe("(1) aidevbridge");
  });

  it("drops the waiting count when the host connection is lost", async () => {
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "idle", status_reason: "agent is idle" }),
    ]);
    invokeMock.mockImplementation((command: string) => {
      if (command === "poll_status") {
        return Promise.resolve(statusPolls(statusPoll([{ session_id: 1, status: "waiting", status_reason: "permission prompt" }])));
      }
      return Promise.resolve(undefined);
    });
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(document.title).toBe("(1) aidevbridge");
    emitTransportLost("r1");
    await flush();
    expect(document.title).toBe("aidevbridge");
  });

  it("ends a bound session when the poll shows a replaced tmux server", async () => {
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "idle", status_reason: "agent is idle" }),
    ]);
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    invokeMock.mockImplementation((command: string) => {
      if (command === "poll_status") {
        return Promise.resolve(
          statusPolls(statusPoll([{ session_id: 1, status: "busy", status_reason: "agent is busy" }], { pid: 77, start: 2000 })),
        );
      }
      // The list has another session of the same name; the tile must not take
      // its status.
      if (command === "list_sessions") {
        return Promise.resolve(sessionList([{
          ...sessionItem({ display_name: "s1", session_id: 1, status: "busy" }), server_pid: 77, server_start_time: 2000,
        }]));
      }
      return Promise.resolve(undefined);
    });
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(document.querySelector(".tile-agent:not([hidden]) .st")?.textContent).toBe("Ended");
  });

  it("treats an incomplete poll as not current instead of guessing", async () => {
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "idle", status_reason: "agent is idle" }),
    ]);
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    invokeMock.mockImplementation((command: string) => {
      if (command === "poll_status") {
        return Promise.resolve(statusPolls(incompletePoll()));
      }
      return Promise.resolve(undefined);
    });
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(document.querySelector(".tile-agent:not([hidden]) .st")?.textContent).toMatch(/^As of /);
  });

  // --- UX spec §5.2: the frontend part of the status poll ---

  function calls(command: string) { return invokeMock.mock.calls.filter(([name]) => name === command); }

  /** Requests to flash the taskbar; `requestUserAttention(null)` only ends
   * the flashing and does not count. */
  function attentionRequests(): number {
    return windowHoisted.requestUserAttention.mock.calls.filter(([type]) => type !== null).length;
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((yes) => { resolve = yes; });
    return { promise, resolve };
  }

  it("keeps the waiting status as stale while the claude source fails, and does not flash again afterwards", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "idle", status_reason: "agent is idle" }),
    ]);
    expandHost("h1");
    const polls = [
      statusPolls(statusPoll([{ session_id: 1, status: "waiting", status_reason: "permission prompt" }])),
      statusPolls(statusPoll([{ session_id: 1, status: "unknown", status_reason: "no agent source is attached yet" }], undefined, { agents_ok: false })),
      statusPolls(statusPoll([{ session_id: 1, status: "waiting", status_reason: "permission prompt" }])),
    ];
    invokeMock.mockImplementation((command: string) =>
      Promise.resolve(command === "poll_status" ? polls.shift() : undefined));
    const pill = () => sessionButton("h1", "s1").querySelector<HTMLElement>(".st")!;

    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(pill().textContent).toBe("Waiting");
    expect(document.title).toBe("(1) aidevbridge");
    expect(attentionRequests()).toBe(1);

    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    // The old value stays, marked as history, not "Unknown".
    expect(pill().textContent).toMatch(/^As of /);
    expect(pill().querySelector(".ag-waiting")).not.toBeNull();
    expect(document.title).toBe("aidevbridge");

    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(pill().textContent).toBe("Waiting");
    expect(document.title).toBe("(1) aidevbridge");
    // From stale to currently waiting is no new waiting episode.
    expect(attentionRequests()).toBe(1);
    expect(polls).toEqual([]);
  });

  it("shows the kept value on the tile too, as 'As of'", async () => {
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "busy", status_reason: "agent is busy" }),
    ]);
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    invokeMock.mockImplementation((command: string) => Promise.resolve(command === "poll_status"
      ? statusPolls(statusPoll([{ session_id: 1, status: "unknown", status_reason: "" }], undefined, { titles_ok: false }))
      : undefined));
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    const tilePill = document.querySelector(".tile-agent:not([hidden]) .st")!;
    expect(tilePill.textContent).toMatch(/^As of /);
    expect(tilePill.querySelector(".ag-busy")).not.toBeNull();
  });

  it("takes unknown when both sources answered", async () => {
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "busy", status_reason: "agent is busy" }),
    ]);
    expandHost("h1");
    invokeMock.mockImplementation((command: string) => Promise.resolve(command === "poll_status"
      ? statusPolls(statusPoll([{ session_id: 1, status: "unknown", status_reason: "no agent source is attached yet" }]))
      : undefined));
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(sessionButton("h1", "s1").querySelector(".st")!.textContent).toBe("Unknown");
  });

  it("does not poll while the session list loads, and polls 2 s after the start of the previous poll, at least 0.5 s after its end", async () => {
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "idle", status_reason: "agent is idle" }),
    ]);
    const list = deferred<SessionListDto>();
    const polls: Array<(value: StatusPollsDto) => void> = [];
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_sessions") return list.promise;
      if (command === "poll_status") return new Promise<StatusPollsDto>((resolve) => { polls.push(resolve); });
      return Promise.resolve(undefined);
    });
    const listsBefore = calls("list_sessions").length;
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    expect(calls("list_sessions")).toHaveLength(listsBefore + 1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls("poll_status")).toHaveLength(0);

    list.resolve(sessionList([sessionItem({ display_name: "s1", session_id: 1, status: "idle", status_reason: "agent is idle" })]));
    await flush();
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls("poll_status")).toHaveLength(1);
    // No second poll while the first one runs ...
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls("poll_status")).toHaveLength(1);
    // ... and after a long one, the next comes 0.5 s after its end.
    polls[0](statusPolls(statusPoll([{ session_id: 1, status: "idle", status_reason: "agent is idle" }])));
    await flush();
    await vi.advanceTimersByTimeAsync(499);
    expect(calls("poll_status")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls("poll_status")).toHaveLength(2);
    // After a short one, the next starts 2 s after its start (UX spec §5.2):
    // here a 0.3 s query, then a 1.7 s pause.
    await vi.advanceTimersByTimeAsync(300);
    polls[1](statusPolls(statusPoll([{ session_id: 1, status: "idle", status_reason: "agent is idle" }])));
    await flush();
    await vi.advanceTimersByTimeAsync(1699);
    expect(calls("poll_status")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls("poll_status")).toHaveLength(3);
  });

  // The rhythm is computed with `Date.now()`. If a time sync sets the clock
  // back during a poll, the next one would otherwise wait that much longer
  // (here an hour), and the status dots, the waiting lane and the window title
  // would stand still.
  it("does not pause when the system clock is set back during a poll", async () => {
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "idle", status_reason: "agent is idle" }),
    ]);
    const polls: Array<(value: StatusPollsDto) => void> = [];
    invokeMock.mockImplementation((command: string) => {
      if (command === "poll_status") return new Promise<StatusPollsDto>((resolve) => { polls.push(resolve); });
      return Promise.resolve(undefined);
    });
    await vi.advanceTimersByTimeAsync(2000);
    const running = calls("poll_status").length;
    expect(running).toBeGreaterThan(0);
    expect(polls).toHaveLength(running);

    vi.setSystemTime(Date.now() - 60 * 60_000);
    polls[polls.length - 1](statusPolls(statusPoll([{ session_id: 1, status: "idle", status_reason: "agent is idle" }])));
    await flush();
    // Exactly at the 2 s beat, not earlier and not later.
    await vi.advanceTimersByTimeAsync(1999);
    expect(calls("poll_status")).toHaveLength(running);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls("poll_status")).toHaveLength(running + 1);
  });

  it("reloads the session list only on a new control generation", async () => {
    await connectWithItems([
      sessionItem({ display_name: "s1", session_id: 1, status: "idle", status_reason: "agent is idle" }),
    ]);
    const before = calls("list_sessions").length;
    emitControlState("r1", 0, "reconnecting");
    emitControlState("r1", 0, "ready");
    await flush();
    expect(calls("list_sessions")).toHaveLength(before);
    emitControlState("r1", 1, "reconnecting");
    emitControlState("r1", 1, "ready");
    await flush();
    expect(calls("list_sessions")).toHaveLength(before + 1);
    emitControlState("r1", 1, "ready");
    await flush();
    expect(calls("list_sessions")).toHaveLength(before + 1);
  });
});

describe("main: self-repair of the control connection (UX spec §5.3)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // No jitter: the attempts come at exactly 2, 5, 15, 30 and 60 s.
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const KEY_HOST: Partial<HostEntryLike> = { auth_kind: "key", key_path: "C:/keys/id_ed25519" };
  const TEN_MINUTES = 10 * 60_000;

  function calls(command: string) { return invokeMock.mock.calls.filter(([name]) => name === command); }
  function block(): HTMLElement { return hostRow("h1").parentElement as HTMLElement; }
  function quietLine(): HTMLElement | null { return block().querySelector<HTMLElement>(".control-quiet"); }
  function controlBox(): HTMLElement | null { return block().querySelector<HTMLElement>(".control-notice"); }
  function boxButtons(): string[] {
    return Array.from(controlBox()?.querySelectorAll("button") ?? []).map((button) => button.textContent ?? "");
  }
  const EXPLANATION = "The session list and status can't update right now. Your terminals keep working.";
  /** UX spec §10: the explanation leads the box, the backend's raw text is behind "Details". */
  function expectBoxWithDetail(detail: string): void {
    expect(controlBox()!.querySelector(".host-notice-message")!.textContent).toBe(EXPLANATION);
    const hidden = controlBox()!.querySelector<HTMLElement>(".host-notice-detail")!;
    expect(hidden.textContent).toBe(detail);
    expect(hidden.hidden).toBe(true);
  }
  function submitRepairForm(fields: Record<string, string>): void {
    const form = controlBox()!.querySelector<HTMLElement>(".control-repair-form")!;
    for (const [name, value] of Object.entries(fields)) {
      form.querySelector<HTMLInputElement>(`input[name=${name}]`)!.value = value;
    }
    form.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  }

  /** A connected host "h1" on "r1"; `repair` answers every `repair_control`. */
  async function connectHost(
    entry: Partial<HostEntryLike>,
    repair: () => Promise<unknown> = () => Promise.resolve(),
  ): Promise<void> {
    let generation = 0;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry(entry)]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect" || command === "connect_host") return Promise.resolve("r1");
      if (command === "list_sessions") return Promise.resolve(sessionList(["s1"]));
      // The list carries only names, so the poll is incomplete too.
      if (command === "poll_status") return Promise.resolve(statusPolls(incompletePoll()));
      if (command === "begin_control_repair") return Promise.resolve(++generation);
      if (command === "repair_control") return repair();
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    await connectFromSidebar("h1");
    expect(hostIndicatorClass("h1")).toContain("ind-on");
  }

  it("repairs a key host after 2 s without a secret and shows only the quiet line meanwhile", async () => {
    await connectHost(KEY_HOST);
    emitControlState("r1", 0, "degraded", "The control connection has ended.");
    await flush();
    expect(quietLine()?.textContent).toBe("Reconnecting live updates…");
    expect(controlBox()).toBeNull();
    await vi.advanceTimersByTimeAsync(1999);
    expect(calls("begin_control_repair")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(calls("begin_control_repair")).toEqual([["begin_control_repair", { hostId: "r1" }]]);
    expect(calls("repair_control")).toEqual([["repair_control", {
      hostId: "r1", controlGeneration: 1, auth: { key_path: "C:/keys/id_ed25519", passphrase: null, password: null },
    }]]);
    expect(quietLine()).not.toBeNull();
    expect(controlBox()).toBeNull();
    const lists = calls("list_sessions").length;
    emitControlState("r1", 1, "ready");
    await flush();
    expect(quietLine()).toBeNull();
    expect(controlBox()).toBeNull();
    // The new generation loads the list exactly once.
    expect(calls("list_sessions")).toHaveLength(lists + 1);
  });

  // UX spec §5.3: "no box" during the series, not even for a list error that
  // only says the control connection is missing. "Reload sessions" is
  // disabled meanwhile; it would fail on the missing control connection
  // anyway.
  it("shows no list box during the quiet line and disables 'Reload sessions'", async () => {
    await connectHost(KEY_HOST);
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    emitControlState("r1", 0, "degraded", "The control connection has ended.");
    await flush();
    const reload = () => hostActionButton("h1", "Reload sessions");
    expect(quietLine()).not.toBeNull();
    expect(reload().getAttribute("aria-disabled")).toBe("true");

    // The probe after a lost channel fails on the missing control connection.
    const previous = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(((command: string, args: never) => {
      if (command === "list_sessions") {
        return Promise.reject({
          code: "control_unavailable", message: "The SSH command failed (admission, unavailable).", control_generation: 0,
        });
      }
      return previous(command, args);
    }) as typeof invoke);
    const lists = calls("list_sessions").length;
    terminalHoisted.lostByKey.get("r1/s1")!();
    await flush();
    expect(calls("list_sessions")).toHaveLength(lists + 1);
    expect(block().querySelector(".session-list-notice")).toBeNull();
    expect(block().textContent).not.toContain("The SSH command failed");
    expect(quietLine()).not.toBeNull();

    invokeMock.mockImplementation(previous);
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    emitControlState("r1", 1, "ready");
    await flush();
    expect(quietLine()).toBeNull();
    expect(block().querySelector(".session-list-notice")).toBeNull();
    expect(reload().hasAttribute("aria-disabled")).toBe(false);
  });

  it("repairs an agent host without a key and without a secret", async () => {
    await connectHost({ auth_kind: "agent" });
    emitControlState("r1", 0, "degraded");
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(calls("repair_control")[0][1]).toEqual({
      hostId: "r1", controlGeneration: 1, auth: { key_path: null, passphrase: null, password: null },
    });
  });

  it("shows the box after the fifth network error and then stops trying", async () => {
    await connectHost(KEY_HOST, () => Promise.reject({ code: "host_unreachable", message: "Host unreachable" }));
    emitControlState("r1", 0, "degraded");
    let attempt = 0;
    for (const delay of [2000, 5000, 15000, 30000, 60000]) {
      expect(quietLine()).not.toBeNull();
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(calls("begin_control_repair")).toHaveLength(attempt);
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      attempt += 1;
      expect(calls("begin_control_repair")).toHaveLength(attempt);
      // The backend also reports the failure as an event; that starts
      // neither a second series nor an extra attempt.
      emitControlState("r1", attempt, "degraded", "Host unreachable");
      await flush();
    }
    expect(quietLine()).toBeNull();
    expect(controlBox()!.querySelector("strong")!.textContent).toBe("Live updates stopped");
    expect(boxButtons()).toContain("Restore updates");
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("begin_control_repair")).toHaveLength(5);
  });

  it.each(["ipc", "event"] as const)("ends the series at once on authentication_required (%s) and shows the form", async (path) => {
    let rejectRepair!: (reason: unknown) => void;
    await connectHost(KEY_HOST, () => new Promise((_, reject) => { rejectRepair = reject; }));
    emitControlState("r1", 0, "degraded");
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(calls("repair_control")).toHaveLength(1);
    const failure = { code: "passphrase_required", message: "The key needs its passphrase." };
    if (path === "event") emitControlState("r1", 1, "authentication_required", failure.message);
    rejectRepair(failure);
    await flush();
    expect(quietLine()).toBeNull();
    expectBoxWithDetail(failure.message);
    expect(controlBox()!.querySelector(".control-repair-form input[name=passphrase]")).not.toBeNull();
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("begin_control_repair")).toHaveLength(1);
    // The form goes on with the passphrase, for this attempt only.
    submitRepairForm({ passphrase: "key-passphrase" });
    await flush();
    expect(calls("repair_control")[1][1]).toEqual({
      hostId: "r1", controlGeneration: 2, auth: { key_path: "C:/keys/id_ed25519", passphrase: "key-passphrase", password: null },
    });
  });

  it.each(["ipc", "event"] as const)("ends the series at once on a host key error (%s) and shows the box", async (path) => {
    let rejectRepair!: (reason: unknown) => void;
    await connectHost(KEY_HOST, () => new Promise((_, reject) => { rejectRepair = reject; }));
    emitControlState("r1", 0, "degraded");
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    const failure = {
      code: "host_key_rejected",
      message: "This server answered with a different host key than the open connection.",
    };
    // The backend reports this failure as degraded, not as an auth error.
    if (path === "event") emitControlState("r1", 1, "degraded", failure.message);
    rejectRepair(failure);
    await flush();
    expect(quietLine()).toBeNull();
    expectBoxWithDetail(failure.message);
    expect(boxButtons()).toContain("Restore updates");
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("begin_control_repair")).toHaveLength(1);
  });

  it("counts only attempts that reach the backend", async () => {
    await connectHost(KEY_HOST, () => Promise.reject({ code: "host_unreachable", message: "Host unreachable" }));
    emitControlState("r1", 0, "degraded");
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(calls("begin_control_repair")).toHaveLength(1);
    // When the second attempt is due, another repair is already running: the
    // attempt does not reach the backend and uses none of the five.
    emitControlState("r1", 2, "reconnecting");
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(calls("begin_control_repair")).toHaveLength(1);
    expect(quietLine()).not.toBeNull();
    emitControlState("r1", 2, "degraded", "Host unreachable");
    await flush();
    for (const delay of [5000, 15000, 30000]) {
      await vi.advanceTimersByTimeAsync(delay);
      await flush();
      expect(quietLine()).not.toBeNull();
    }
    await vi.advanceTimersByTimeAsync(60000);
    await flush();
    expect(calls("begin_control_repair")).toHaveLength(5);
    expect(quietLine()).toBeNull();
    expect(controlBox()!.querySelector("strong")!.textContent).toBe("Live updates stopped");
  });

  it("counts an attempt without a deciding event as failed after 20 s", async () => {
    // `repair_control` answers, but the ready event never comes.
    await connectHost(KEY_HOST);
    emitControlState("r1", 0, "degraded");
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(calls("begin_control_repair")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(calls("cancel_control_repair")).toHaveLength(0);
    expect(quietLine()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    // The hanging repair is cancelled, so that the next attempt can start.
    expect(calls("cancel_control_repair")).toEqual([["cancel_control_repair", { hostId: "r1", controlGeneration: 1 }]]);
    expect(quietLine()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(calls("begin_control_repair")).toHaveLength(2);
    for (const delay of [15000, 30000, 60000]) {
      await vi.advanceTimersByTimeAsync(20_000 + delay);
      await flush();
    }
    expect(calls("begin_control_repair")).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(20_000);
    await flush();
    expect(quietLine()).toBeNull();
    expect(controlBox()!.querySelector("strong")!.textContent).toBe("Live updates stopped");
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("begin_control_repair")).toHaveLength(5);
  });

  it("after the series has ended, repairs by hand with a passphrase through Restore updates", async () => {
    let repairs = 0;
    await connectHost(KEY_HOST, () => (++repairs <= 5
      ? Promise.reject({ code: "host_unreachable", message: "Host unreachable" })
      : Promise.resolve()));
    emitControlState("r1", 0, "degraded");
    for (const delay of [2000, 5000, 15000, 30000, 60000]) {
      await vi.advanceTimersByTimeAsync(delay);
      await flush();
    }
    expect(calls("begin_control_repair")).toHaveLength(5);
    Array.from(controlBox()!.querySelectorAll("button")).find((button) => button.textContent === "Restore updates")!.click();
    await flush();
    submitRepairForm({ passphrase: "key-passphrase" });
    await flush();
    expect(calls("repair_control")).toHaveLength(6);
    expect(calls("repair_control")[5][1]).toEqual({
      hostId: "r1", controlGeneration: 6, auth: { key_path: "C:/keys/id_ed25519", passphrase: "key-passphrase", password: null },
    });
    const lists = calls("list_sessions").length;
    emitControlState("r1", 6, "ready");
    await flush();
    expect(controlBox()).toBeNull();
    expect(quietLine()).toBeNull();
    expect(calls("list_sessions")).toHaveLength(lists + 1);
  });

  it("does not try by itself on a password host", async () => {
    await connectHost({ auth_kind: "password" });
    emitControlState("r1", 0, "degraded");
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("begin_control_repair")).toHaveLength(0);
    expect(quietLine()).toBeNull();
    expect(boxButtons()).toContain("Restore updates");
  });

  it("starts the waiting attempt at once when the window gets the focus", async () => {
    await connectHost(KEY_HOST);
    emitControlState("r1", 0, "degraded");
    await vi.advanceTimersByTimeAsync(500);
    expect(calls("begin_control_repair")).toHaveLength(0);
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(calls("begin_control_repair")).toHaveLength(1);
    // The attempt brought forward does not run a second time.
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls("begin_control_repair")).toHaveLength(1);
  });

  it.each(["disconnect", "transport lost"] as const)("ends the series: %s", async (end) => {
    await connectHost(KEY_HOST);
    emitControlState("r1", 0, "degraded");
    await vi.advanceTimersByTimeAsync(1000);
    if (end === "disconnect") hostActionButton("h1", "Disconnect").click();
    else emitTransportLost("r1");
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("begin_control_repair")).toHaveLength(0);
    expect(quietLine()).toBeNull();
  });

  it("ends the series when the user removes the host", async () => {
    await connectHost(KEY_HOST);
    emitControlState("r1", 0, "degraded");
    await vi.advanceTimersByTimeAsync(1000);
    hostMenuItem("h1", "Remove…").click();
    Array.from(document.querySelectorAll<HTMLButtonElement>(".host-confirm-remove button"))
      .find((button) => button.textContent === "Remove")!.click();
    await flush();
    expect(calls("remove_host")).toEqual([["remove_host", { id: "s1" }]]);
    expect(document.querySelectorAll("#sidebar .row-host")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("begin_control_repair")).toHaveLength(0);
    expect(document.querySelector(".control-quiet")).toBeNull();
  });

  it("after ready, counts a new outage from the start again", async () => {
    await connectHost(KEY_HOST, () => Promise.reject({ code: "host_unreachable", message: "Host unreachable" }));
    emitControlState("r1", 0, "degraded");
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(calls("begin_control_repair")).toHaveLength(1);
    emitControlState("r1", 1, "ready");
    await flush();
    expect(quietLine()).toBeNull();
    emitControlState("r1", 1, "degraded");
    await flush();
    expect(quietLine()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(calls("begin_control_repair")).toHaveLength(2);
  });
});

// UX spec §5.4: when a host with a key or ssh-agent loses its terminal
// connection (standby, network change, VPN), the app reconnects it by
// itself: after 2, 5, 15, 30 and 60 s, at once on window focus or `online`,
// and only after network errors. Then its tiles attach again.
describe("main: reconnect after a lost terminal connection (UX spec §5.4)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // No jitter: the attempts come at exactly 2, 5, 15, 30 and 60 s.
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const KEY_HOST: Partial<HostEntryLike> = { auth_kind: "key", key_path: "C:/keys/id_ed25519" };
  const TEN_MINUTES = 10 * 60_000;
  const NETWORK = { code: "host_unreachable", message: "The host 10.0.0.1 is unreachable." };

  function calls(command: string) { return invokeMock.mock.calls.filter(([name]) => name === command); }
  function block(): HTMLElement { return hostRow("h1").parentElement as HTMLElement; }
  /** The quiet line under the host row (UX spec §5.7). */
  function quietLine(): HTMLElement | null { return block().querySelector<HTMLElement>(".host-quiet"); }
  /** The box of a failed host, with "Retry". */
  function failedNotice(): HTMLElement | null {
    return block().querySelector<HTMLElement>(".host-notice:not(.control-notice):not(.session-list-notice)");
  }
  function tileQuiet(): HTMLElement | null { return document.querySelector<HTMLElement>("#grid .tile-quiet:not([hidden])"); }
  function tileStrip(): HTMLElement { return document.querySelector<HTMLElement>("#grid .tile:not(.tile-empty) .tile-lock")!; }

  /** A saved host "h1", connected on "r1", with an open tile "s1".
   * `begin_connect` hands out a new runtime ID per attempt (r1, r2, ...);
   * `reconnect(n)` answers the n-th `connect_host` AFTER the first. */
  async function connectAndOpen(entry: Partial<HostEntryLike>, reconnect: (attempt: number) => Promise<unknown>): Promise<void> {
    let reservations = 0;
    let connects = 0;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry(entry)]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve(`r${++reservations}`);
      if (command === "connect_host") return ++connects === 1 ? Promise.resolve("ok") : reconnect(connects - 1);
      if (command === "list_sessions") return Promise.resolve(sessionList(["s1"]));
      // The list carries only names, so the poll is incomplete too.
      if (command === "poll_status") return Promise.resolve(statusPolls(incompletePoll()));
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    await connectFromSidebar("h1");
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
  }

  function pending(): { promise: Promise<unknown>; resolve: (value: unknown) => void; reject: (reason: unknown) => void } {
    let resolve!: (value: unknown) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }

  it("reconnects a key host by itself and then attaches the tiles again", async () => {
    let attempt = 0;
    await connectAndOpen(KEY_HOST, () => (++attempt < 3 ? Promise.reject(NETWORK) : Promise.resolve("ok")));
    expect(terminalHoisted.lostByKey.has("r1/s1")).toBe(true);
    emitTransportLost("r1");
    await flush();

    // The host row shows the quiet line instead of the box, the tile the quiet
    // notice instead of the lock strip.
    expect(quietLine()?.textContent).toBe("Reconnecting…");
    expect(quietLine()?.querySelector(".ind-connecting")).not.toBeNull();
    expect(failedNotice()).toBeNull();
    expect(hostIndicatorClass("h1")).not.toContain("ind-fail");
    expect(tileQuiet()?.textContent).toBe("Reconnecting…");
    expect(tileStrip().hidden).toBe(true);

    await vi.advanceTimersByTimeAsync(1999);
    expect(calls("connect_host")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(calls("connect_host")).toHaveLength(2);
    // As with a click on "Retry": the old transport is closed first.
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "r1" });
    // A network error lets the series go on, without a box.
    expect(quietLine()).not.toBeNull();
    expect(failedNotice()).toBeNull();
    expect(tileQuiet()).not.toBeNull();

    await vi.advanceTimersByTimeAsync(4999);
    expect(calls("connect_host")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(calls("connect_host")).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(15000);
    await flush();
    expect(calls("connect_host")).toHaveLength(4);

    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(quietLine()).toBeNull();
    // The tile is attached to the new connection, with no notice and no lock.
    expect(terminalHoisted.lostByKey.has("r4/s1")).toBe(true);
    expect(tileQuiet()).toBeNull();
    expect(tileStrip().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("connect_host")).toHaveLength(4);
  });

  it("reconnects an agent host by itself too", async () => {
    await connectAndOpen({ auth_kind: "agent" }, () => Promise.resolve("ok"));
    emitTransportLost("r1");
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(calls("connect_host")).toHaveLength(2);
    expect(calls("connect_host")[1][1]).toEqual({
      hostId: "r2",
      spec: { hostname: "10.0.0.1", port: 22, user: "m", key_path: null, passphrase: null, password: null },
    });
    expect(hostIndicatorClass("h1")).toContain("ind-on");
  });

  it("leaves a tile whose channel dies just before the transport to the host's reconnect", async () => {
    await connectAndOpen(KEY_HOST, () => Promise.resolve("ok"));
    // The channel reports first; the host is still alive then, and the tile
    // wants to reattach quietly. Then the transport drops.
    terminalHoisted.lostByKey.get("r1/s1")!();
    emitTransportLost("r1");
    await flush();
    terminalHoisted.lostByKey.clear();
    await vi.advanceTimersByTimeAsync(500);
    // No attempt of the tile's own against the dead host.
    expect(terminalHoisted.lostByKey.has("r1/s1")).toBe(false);
    expect(tileQuiet()?.textContent).toBe("Reconnecting…");
    await vi.advanceTimersByTimeAsync(1500);
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(terminalHoisted.lostByKey.has("r2/s1")).toBe(true);
    expect(tileQuiet()).toBeNull();
    expect(tileStrip().hidden).toBe(true);
  });

  it("shows the usual failed state with Retry after the fifth network error", async () => {
    await connectAndOpen(KEY_HOST, () => Promise.reject(NETWORK));
    emitTransportLost("r1");
    await flush();
    for (const delay of [2000, 5000, 15000, 30000, 60000]) {
      expect(quietLine()).not.toBeNull();
      await vi.advanceTimersByTimeAsync(delay);
      await flush();
    }
    expect(calls("connect_host")).toHaveLength(6);
    expect(quietLine()).toBeNull();
    expect(failedNotice()?.textContent).toContain(NETWORK.message);
    expect(hostRetryButton("h1").textContent).toBe("Retry");
    expect(hostIndicatorClass("h1")).toContain("ind-fail");
    expect(tileQuiet()).toBeNull();
    expect(tileStrip().hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("connect_host")).toHaveLength(6);
  });

  it.each([
    ["host_key_rejected", "The host key of 10.0.0.1 has changed. Someone may be intercepting the connection.", false],
    ["auth_rejected", "The server rejected the key.", true],
    ["passphrase_required", "The key needs its passphrase.", true],
    ["password_required", "The server wants a password.", true],
  ])("ends the series at once on %s and shows the error", async (code, message, asksForSecret) => {
    await connectAndOpen(KEY_HOST, () => Promise.reject({ code, message }));
    emitTransportLost("r1");
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(calls("connect_host")).toHaveLength(2);
    expect(quietLine()).toBeNull();
    expect(failedNotice()?.textContent).toContain(message);
    // After an auth error, the way to the secret: the key host's passphrase
    // field. A changed host key needs no secret.
    if (asksForSecret) {
      expect(failedNotice()!.querySelector("input[name=passphrase]")).not.toBeNull();
    } else {
      expect(failedNotice()!.querySelector("input")).toBeNull();
      expect(hostRetryButton("h1").textContent).toBe("Retry");
    }
    expect(tileStrip().hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("connect_host")).toHaveLength(2);
  });

  it("does not try by itself on a password host", async () => {
    await connectAndOpen({ auth_kind: "password" }, () => Promise.resolve("ok"));
    emitTransportLost("r1");
    await flush();
    expect(quietLine()).toBeNull();
    expect(failedNotice()).not.toBeNull();
    expect(hostIndicatorClass("h1")).toContain("ind-fail");
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("connect_host")).toHaveLength(1);
  });

  it("does not try by itself on a key host whose last connection needed the passphrase", async () => {
    let reservations = 0;
    invokeMock.mockImplementation((command: string, rawArgs?: unknown) => {
      const args = rawArgs as { spec?: { passphrase: string | null } } | undefined;
      if (command === "list_hosts") return Promise.resolve([hostEntry(KEY_HOST)]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve(`r${++reservations}`);
      if (command === "connect_host") {
        return args?.spec?.passphrase
          ? Promise.resolve("ok")
          : Promise.reject({ code: "passphrase_required", message: "The key needs its passphrase." });
      }
      if (command === "list_sessions") return Promise.resolve(sessionList(["s1"]));
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    block().querySelector<HTMLInputElement>(".host-notice input[name=passphrase]")!.value = "key-passphrase";
    hostRetryButton("h1").click();
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-on");

    emitTransportLost("r2");
    await flush();
    expect(quietLine()).toBeNull();
    // The loss is no auth error: at first only "Retry". Only when an attempt
    // asks for the passphrase does its field appear.
    expect(failedNotice()?.querySelector("input")).toBeNull();
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("connect_host")).toHaveLength(2);
    hostRetryButton("h1").click();
    await flush();
    expect(calls("connect_host")).toHaveLength(3);
    expect(failedNotice()?.querySelector("input[name=passphrase]")).not.toBeNull();
  });

  it.each(["focus", "online"] as const)("starts the waiting attempt at once on %s and then keeps counting", async (event) => {
    await connectAndOpen(KEY_HOST, () => Promise.reject(NETWORK));
    emitTransportLost("r1");
    await vi.advanceTimersByTimeAsync(500);
    expect(calls("connect_host")).toHaveLength(1);
    window.dispatchEvent(new Event(event));
    await flush();
    expect(calls("connect_host")).toHaveLength(2);
    // The attempt brought forward does not run again; the next one waits for
    // the second step (5 s), not the first one again.
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls("connect_host")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(calls("connect_host")).toHaveLength(3);
  });

  it("starts exactly one attempt on a burst of focus and online events, and never two at once", async () => {
    const attempt = pending();
    await connectAndOpen(KEY_HOST, () => attempt.promise);
    emitTransportLost("r1");
    await vi.advanceTimersByTimeAsync(500);
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(calls("connect_host")).toHaveLength(2);
    // While the attempt runs, neither time nor an event starts a second one.
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    window.dispatchEvent(new Event("online"));
    await flush();
    expect(calls("connect_host")).toHaveLength(2);
    attempt.reject(NETWORK);
    await flush();
    expect(quietLine()).not.toBeNull();
  });

  it("ends the series on a click on Connect and connects exactly once by hand", async () => {
    const manual = pending();
    await connectAndOpen(KEY_HOST, () => manual.promise);
    emitTransportLost("r1");
    await vi.advanceTimersByTimeAsync(500);
    // Between two attempts the toggle offers "Connect".
    hostActionButton("h1", "Connect").click();
    await flush();
    expect(calls("connect_host")).toHaveLength(2);
    expect(quietLine()).toBeNull();
    // While the attempt by hand runs, no second one joins it.
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(calls("connect_host")).toHaveLength(2);
    manual.reject(NETWORK);
    await flush();
    // A failure by hand shows the error with "Retry", and the series does
    // not pick the host up again.
    expect(failedNotice()?.textContent).toContain(NETWORK.message);
    expect(quietLine()).toBeNull();
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("connect_host")).toHaveLength(2);
  });

  it("ends the series on a disconnect during a running attempt", async () => {
    const attempt = pending();
    await connectAndOpen(KEY_HOST, () => attempt.promise);
    emitTransportLost("r1");
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(calls("connect_host")).toHaveLength(2);
    expect(hostIndicatorClass("h1")).toContain("ind-connecting");
    hostActionButton("h1", "Disconnect").click();
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-off");
    expect(quietLine()).toBeNull();
    attempt.resolve("late");
    await flush();
    // The superseded attempt is closed and never shown.
    expect(hostIndicatorClass("h1")).toContain("ind-off");
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "r2" });
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("connect_host")).toHaveLength(2);
  });

  it("ends the series when the user removes the host", async () => {
    await connectAndOpen(KEY_HOST, () => Promise.reject(NETWORK));
    emitTransportLost("r1");
    await vi.advanceTimersByTimeAsync(500);
    hostMenuItem("h1", "Remove…").click();
    Array.from(document.querySelectorAll<HTMLButtonElement>(".host-confirm-remove button"))
      .find((button) => button.textContent === "Remove")!.click();
    await flush();
    expect(calls("remove_host")).toEqual([["remove_host", { id: "s1" }]]);
    expect(document.querySelectorAll("#sidebar .row-host")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("connect_host")).toHaveLength(1);
  });

  it("with the host alive, quietly reattaches only the lost channel and does not reconnect the host", async () => {
    await connectAndOpen(KEY_HOST, () => Promise.resolve("ok"));
    const oldLost = terminalHoisted.lostByKey.get("r1/s1")!;
    oldLost();
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(tileQuiet()?.textContent).toBe("Reconnecting…");
    expect(tileStrip().hidden).toBe(true);
    // The session list probe still runs; it does not lock the tile.
    expect(calls("list_sessions").length).toBeGreaterThan(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(terminalHoisted.lostByKey.get("r1/s1")).not.toBe(oldLost);
    expect(calls("connect_host")).toHaveLength(1);
  });

  it("keeps reconnecting when the new connection is lost before its attempt has returned", async () => {
    await connectAndOpen(KEY_HOST, (attempt) => (attempt === 1 ? Promise.resolve("ok") : Promise.reject(NETWORK)));
    // The session list of the new connection (r2) hangs: the attempt has
    // connected but has not returned yet.
    const list = pending();
    const previous = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(((command: string, args?: { hostId?: string }) =>
      command === "list_sessions" && args?.hostId === "r2" ? list.promise : previous(command, args)) as typeof invoke);
    emitTransportLost("r1");
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(calls("connect_host")).toHaveLength(2);
    expect(hostIndicatorClass("h1")).toContain("ind-on");

    emitTransportLost("r2");
    await flush();
    // At once the quiet line again, no box, and no second attempt yet.
    expect(quietLine()?.textContent).toBe("Reconnecting…");
    expect(failedNotice()).toBeNull();
    expect(calls("connect_host")).toHaveLength(2);
    list.resolve(sessionList(["s1"]));
    await flush();
    expect(quietLine()).not.toBeNull();
    expect(failedNotice()).toBeNull();
    // The series keeps counting: the next attempt waits for the second step.
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls("connect_host")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(calls("connect_host")).toHaveLength(3);
  });

  it("ends the series after the fifth attempt for a host that loses every new connection again right away", async () => {
    await connectAndOpen(KEY_HOST, () => Promise.resolve("ok"));
    emitTransportLost("r1");
    let runtime = 1;
    for (const delay of [2000, 5000, 15000, 30000, 60000]) {
      await vi.advanceTimersByTimeAsync(delay);
      await flush();
      runtime += 1;
      expect(hostIndicatorClass("h1")).toContain("ind-on");
      // The new connection lasts less than 10 s (`RECONNECT_STABLE_MS`).
      await vi.advanceTimersByTimeAsync(1000);
      emitTransportLost(`r${runtime}`);
      await flush();
    }
    expect(calls("connect_host")).toHaveLength(6);
    // No endless reconnecting (and no endless prompts from an ssh-agent with
    // confirmation): after the fifth attempt the box with Retry shows.
    expect(quietLine()).toBeNull();
    expect(hostRetryButton("h1").textContent).toBe("Retry");
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("connect_host")).toHaveLength(6);
  });
});

// UX spec §7.1-§7.3: the workspace (layout, sidebar, expanded hosts, the
// hosts the user wants connected, tiles) comes back at startup from the same
// answer of `ui_settings` and goes out debounced as a whole snapshot. Saved
// tiles of vanished sessions or removed hosts are left out, those of password
// hosts wait for a connection by hand; none of them causes an error or takes
// the focus.
describe("main: remember and restore the workspace (UX spec §7.1-§7.3)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // No jitter: the reconnect of UX spec §5.4 tries again after exactly 2 s.
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const KEY_A = hostEntry({ id: "host_a", label: "A", hostname: "10.0.0.1", auth_kind: "key", key_path: "C:/keys/a" });
  const PASSWORD_B = hostEntry({ id: "host_b", label: "B", hostname: "10.0.0.2", auth_kind: "password" });
  const AGENT_C = hostEntry({ id: "host_c", label: "C", hostname: "10.0.0.3", auth_kind: "agent" });
  const NETWORK = { code: "host_unreachable", message: "The host is unreachable." };
  const TEN_MINUTES = 10 * 60_000;

  interface World {
    hosts: HostEntryLike[];
    workspace?: Partial<WorkspaceDto>;
    restore?: boolean;
    /** The answer of `list_sessions` per hostname. */
    sessions?: Record<string, Array<string | SessionListItemDto>>;
    /** The answer to `connect_host` per attempt; default: connected. */
    connect?: (hostname: string) => Promise<unknown>;
    /** The answer to the reading `ui_settings`; default: the stored state. */
    read?: () => Promise<unknown>;
    /** The answer to a writing `ui_settings`; default: accepted. */
    write?: () => Promise<unknown>;
    /** The answer to `remove_host`; default: removed. */
    remove?: () => Promise<unknown>;
    poll?: () => Promise<StatusPollsDto>;
    /** The answer to `create_session`; default: created under the name asked for. */
    create?: () => Promise<unknown>;
    /** The answer to `update_host`; default: saved as sent (`saved`). */
    update?: (saved: Record<string, unknown>) => Promise<unknown>;
    /** The answer to `forget_host_key`; default: one line removed. */
    forget?: () => Promise<unknown>;
  }

  function emptyWorkspace(): WorkspaceDto {
    return { layout: 1, tiles_version: 2, sidebar_collapsed: false, expanded: [], connected: [], tiles: [], dirs: {} };
  }

  /** Starts the app with stored hosts and workspace. `begin_connect` gives
   * each attempt a new runtime ID (r1, r2, ...); the session list answers
   * for the host that the attempt connected. */
  async function start(world: World): Promise<void> {
    const stored = uiSettingsDto({
      restore_workspace: world.restore ?? true,
      workspace: { ...emptyWorkspace(), ...world.workspace },
    });
    const hostnameByRuntime = new Map<string, string>();
    let reservations = 0;
    invokeMock.mockImplementation(((command: string, rawArgs?: unknown) => {
      const args = rawArgs as Record<string, unknown> | undefined;
      if (command === "list_hosts") return Promise.resolve(world.hosts);
      if (command === "ui_settings") {
        return args?.patch === null ? (world.read?.() ?? Promise.resolve(stored)) : (world.write?.() ?? Promise.resolve(stored));
      }
      if (command === "remove_host") return world.remove?.() ?? Promise.resolve(undefined);
      if (command === "forget_host_key") return world.forget?.() ?? Promise.resolve({ removed: 1 });
      if (command === "begin_connect") return Promise.resolve(`r${++reservations}`);
      if (command === "connect_host") {
        const hostname = (args?.spec as { hostname: string }).hostname;
        hostnameByRuntime.set(args?.hostId as string, hostname);
        return world.connect?.(hostname) ?? Promise.resolve("ok");
      }
      if (command === "list_sessions") {
        return Promise.resolve(sessionList(world.sessions?.[hostnameByRuntime.get(args?.hostId as string) ?? ""] ?? []));
      }
      if (command === "poll_status") return world.poll?.() ?? Promise.resolve(statusPolls(statusPoll([])));
      if (command === "list_ssh_keys" || command === "suggest_hosts") return Promise.resolve([]);
      // The tree in the session dialog; its content does not matter here.
      if (command === "list_directories") return Promise.resolve({ path: (args?.path as string) || "/home/m", entries: [] });
      if (command === "create_session") return world.create?.() ?? Promise.resolve((args?.name as string | null) ?? "ab_1a2b3c");
      if (command === "update_host") {
        // Like `update_host_impl`: the ID stays, and the socket and history
        // values the entry leaves out keep their stored value (here the
        // defaults).
        const entry = args?.entry as Omit<HostEntryLike, "id" | "tmux_socket" | "history_limit">;
        const saved = { ...entry, id: args?.id, tmux_socket: "agentbridge", history_limit: 10000 };
        return world.update?.(saved) ?? Promise.resolve(saved);
      }
      return Promise.resolve(undefined);
    }) as typeof invoke);
    main();
    await flush();
  }

  function calls(command: string) { return invokeMock.mock.calls.filter(([name]) => name === command); }
  /** The hostnames of the `connect_host` calls, in their order. */
  function connectedHostnames(): string[] {
    return calls("connect_host").map(([, args]) => (args as { spec: { hostname: string } }).spec.hostname);
  }
  /** Every workspace written, in order. */
  function workspaceWrites(): WorkspaceDto[] {
    return calls("ui_settings")
      .map(([, args]) => (args as { patch: { workspace?: WorkspaceDto } | null }).patch?.workspace)
      .filter((ws): ws is WorkspaceDto => ws !== undefined);
  }
  /** The titles of the tiles in display order; there are no empty places
   * (grid spec 2026-10-19 §4.1). */
  function slots(): string[] {
    return tileTitles();
  }
  function bannerShown(): boolean {
    return document.querySelector<HTMLElement>(".global-error-banner")?.hidden === false;
  }
  function terminalFocusCalls(): number {
    return [...terminalHoisted.focusCountByKey.values()].reduce((sum, count) => sum + count, 0);
  }

  it("restores layout, sidebar and expanded hosts at once, connects only the key host and opens its tiles without taking the focus", async () => {
    await start({
      hosts: [KEY_A, PASSWORD_B],
      workspace: {
        layout: 4,
        sidebar_collapsed: true,
        expanded: ["host_a"],
        connected: ["host_a", "host_b"],
        tiles: [
          { slot: 0, host_id: "host_a", session: "a1" },
          { slot: 1, host_id: "host_b", session: "b1" },
          { slot: 2, host_id: "host_a", session: "a2" },
        ],
      },
      sessions: { "10.0.0.1": ["a1", "a2", "a3"], "10.0.0.2": ["b1"] },
    });

    expect(document.getElementById("app")!.classList.contains("sidebar-collapsed")).toBe(true);
    expect(hostRow("A").getAttribute("aria-expanded")).toBe("true");
    expect(hostRow("B").getAttribute("aria-expanded")).toBe("false");
    // Only the key host; the password host stays offline, and its tile waits.
    expect(connectedHostnames()).toEqual(["10.0.0.1"]);
    expect(hostIndicatorClass("A")).toContain("ind-on");
    expect(hostIndicatorClass("B")).toContain("ind-off");
    expect(slots()).toEqual(["a1", "a2"]);
    expect([...terminalHoisted.lostByKey.keys()].sort()).toEqual(["r1/a1", "r1/a2"]);
    // The restore takes no focus: no tile and no terminal is focused.
    expect(focusedTileTitle()).toBeUndefined();
    expect(terminalFocusCalls()).toBe(0);
    expect(document.getElementById("grid")!.contains(document.activeElement)).toBe(false);
    expect(bannerShown()).toBe(false);
    // Everything as stored (B still waits): nothing to write.
    await vi.advanceTimersByTimeAsync(1000);
    expect(workspaceWrites()).toEqual([]);

    openViaSidebar("A", "a3");
    await flush();
    expect(slots()).toEqual(["a1", "a2", "a3"]);
  });

  it("leaves out a vanished session without a notice and then saves without it", async () => {
    await start({
      hosts: [KEY_A],
      workspace: {
        layout: 2,
        connected: ["host_a"],
        tiles: [
          { slot: 0, host_id: "host_a", session: "gone" },
          { slot: 1, host_id: "host_a", session: "a1" },
        ],
      },
      sessions: { "10.0.0.1": ["a1"] },
    });

    expect(slots()).toEqual(["a1"]);
    expect(bannerShown()).toBe(false);
    expect(focusedTileTitle()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(500);
    expect(workspaceWrites()).toEqual([
      { ...emptyWorkspace(), connected: ["host_a"], tiles: [{ slot: 0, host_id: "host_a", session: "a1" }] },
    ]);
  });

  it("skips the entries of a removed host: no connection attempt, no tile, and it saves without them", async () => {
    await start({
      hosts: [AGENT_C],
      workspace: {
        layout: 2,
        expanded: ["host_gone", "host_c"],
        connected: ["host_gone"],
        tiles: [{ slot: 0, host_id: "host_gone", session: "x" }],
      },
    });

    expect(calls("begin_connect")).toEqual([]);
    expect(calls("connect_host")).toEqual([]);
    expect(slots()).toEqual([]);
    expect(bannerShown()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(workspaceWrites()).toEqual([]);

    chord("b");
    await vi.advanceTimersByTimeAsync(500);
    expect(workspaceWrites()).toEqual([{ ...emptyWorkspace(), sidebar_collapsed: true, expanded: ["host_c"] }]);
  });

  it("connects five stored hosts in the order of the sidebar, at most three at once", async () => {
    const hosts = [1, 2, 3, 4, 5].map((n) =>
      hostEntry({ id: `host_${n}`, label: `H${n}`, hostname: `10.0.1.${n}`, auth_kind: "agent" }),
    );
    const answers = new Map<string, () => void>();
    let inFlight = 0;
    let most = 0;
    await start({
      hosts,
      workspace: { connected: ["host_5", "host_3", "host_1", "host_4", "host_2"] },
      connect: (hostname) => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        return new Promise((resolve) => answers.set(hostname, () => {
          inFlight -= 1;
          resolve("ok");
        }));
      },
    });

    expect(connectedHostnames()).toEqual(["10.0.1.1", "10.0.1.2", "10.0.1.3"]);
    answers.get("10.0.1.2")!();
    await flush();
    expect(connectedHostnames()).toEqual(["10.0.1.1", "10.0.1.2", "10.0.1.3", "10.0.1.4"]);
    answers.get("10.0.1.1")!();
    answers.get("10.0.1.3")!();
    await flush();
    answers.get("10.0.1.4")!();
    answers.get("10.0.1.5")!();
    await flush();
    expect(connectedHostnames()).toHaveLength(5);
    expect(most).toBe(3);
    expect(hosts.every((entry) => hostIndicatorClass(entry.label).includes("ind-on"))).toBe(true);
  });

  it("a status poll never writes; collapsing the sidebar writes exactly once after 500 ms", async () => {
    let busy = false;
    await start({
      hosts: [AGENT_C],
      workspace: { expanded: ["host_c"], connected: ["host_c"], tiles: [{ slot: 0, host_id: "host_c", session: "c1" }] },
      sessions: { "10.0.0.3": [sessionItem({ display_name: "c1", session_id: 1, status: "idle" })] },
      // Every poll changes the status, so AppState notifies every time.
      poll: () => {
        busy = !busy;
        return Promise.resolve(statusPolls(statusPoll([{ session_id: 1, status: busy ? "busy" : "idle" }])));
      },
    });
    expect(slots()[0]).toBe("c1");

    const shown = new Set<string>();
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(2000);
      await flush();
      shown.add(document.querySelector(".tile-agent:not([hidden]) .st")?.textContent ?? "");
    }
    expect(shown).toEqual(new Set(["Busy", "Idle"]));
    expect(workspaceWrites()).toEqual([]);

    chord("b");
    await vi.advanceTimersByTimeAsync(499);
    expect(workspaceWrites()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(workspaceWrites()).toEqual([
      {
        ...emptyWorkspace(),
        sidebar_collapsed: true,
        expanded: ["host_c"],
        connected: ["host_c"],
        tiles: [{ slot: 0, host_id: "host_c", session: "c1" }],
      },
    ]);
  });

  it("a disconnect by the user takes the host out of connected", async () => {
    await start({ hosts: [AGENT_C], workspace: { connected: ["host_c"] }, sessions: { "10.0.0.3": ["c1"] } });
    expect(hostIndicatorClass("C")).toContain("ind-on");

    hostActionButton("C", "Disconnect").click();
    await vi.advanceTimersByTimeAsync(500);

    expect(workspaceWrites()).toEqual([emptyWorkspace()]);
  });

  it("a network error leaves the host in connected, together with its tile", async () => {
    let attempts = 0;
    await start({
      hosts: [KEY_A],
      workspace: { connected: ["host_a"], tiles: [{ slot: 0, host_id: "host_a", session: "a1" }] },
      sessions: { "10.0.0.1": ["a1"] },
      connect: () => (++attempts === 1 ? Promise.resolve("ok") : Promise.reject(NETWORK)),
    });
    expect(slots()[0]).toBe("a1");

    emitTransportLost("r1");
    for (const delay of [2000, 5000, 15000, 30000, 60000]) {
      await vi.advanceTimersByTimeAsync(delay);
      await flush();
    }
    expect(hostIndicatorClass("A")).toContain("ind-fail");
    chord("b");
    await vi.advanceTimersByTimeAsync(500);

    expect(workspaceWrites()).toEqual([
      { ...emptyWorkspace(), sidebar_collapsed: true, connected: ["host_a"], tiles: [{ slot: 0, host_id: "host_a", session: "a1" }] },
    ]);
  });

  it("restore_workspace off: nothing restored, nothing written at startup, but changes are saved", async () => {
    const dirs = { host_a: { last: "/srv", recent: ["/srv", "/tmp"] } };
    await start({
      hosts: [KEY_A],
      restore: false,
      workspace: {
        layout: 4,
        sidebar_collapsed: true,
        expanded: ["host_a"],
        connected: ["host_a"],
        tiles: [{ slot: 0, host_id: "host_a", session: "a1" }],
        dirs,
      },
      sessions: { "10.0.0.1": ["a1"] },
    });

    expect(document.getElementById("app")!.classList.contains("sidebar-collapsed")).toBe(false);
    expect(hostRow("A").getAttribute("aria-expanded")).toBe("false");
    expect(calls("connect_host")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(workspaceWrites()).toEqual([]);

    // A connection by hand does not fill the saved tile either ...
    await connectFromSidebar("A");
    expect(slots()).toEqual([]);
    // ... but it saves: the state of this run, the directories unchanged.
    await vi.advanceTimersByTimeAsync(500);
    expect(workspaceWrites()).toEqual([{ ...emptyWorkspace(), connected: ["host_a"], dirs }]);
  });

  it("for a password host the field comes first; the session opens after the connection", async () => {
    await start({ hosts: [PASSWORD_B], sessions: { "10.0.0.2": ["b1"] } });
    await connectFromSidebar("B");
    expandHost("B");
    hostActionButton("B", "Disconnect").click();
    await flush();
    expect(calls("connect_host")).toHaveLength(1);

    openViaSidebar("B", "b1");
    await flush();
    // No attempt without a password, only the field; nothing opened yet.
    expect(calls("connect_host")).toHaveLength(1);
    const password = hostRow("B").parentElement!.querySelector<HTMLInputElement>(".host-notice input[name=password]");
    expect(password).not.toBeNull();
    expect(slots()[0]).toBeUndefined();
    expect(bannerShown()).toBe(false);

    password!.value = "host-password";
    hostRetryButton("B").click();
    await flush();
    expect(calls("connect_host")).toHaveLength(2);
    expect(slots()[0]).toBe("b1");
  });

  it("opens the session after the connection, but does not take back a focus the user has put elsewhere meanwhile", async () => {
    let release!: () => void;
    let attemptsC = 0;
    await start({
      hosts: [KEY_A, AGENT_C],
      workspace: { layout: 2, connected: ["host_a"], tiles: [{ slot: 0, host_id: "host_a", session: "a1" }] },
      sessions: { "10.0.0.1": ["a1"], "10.0.0.3": ["c1"] },
      connect: (hostname) =>
        hostname === "10.0.0.3" && ++attemptsC === 2
          ? new Promise((resolve) => (release = () => resolve("ok")))
          : Promise.resolve("ok"),
    });
    await connectFromSidebar("C");
    expandHost("C");
    hostActionButton("C", "Disconnect").click();
    await flush();

    openViaSidebar("C", "c1");
    await flush();
    // While the connection is being set up, the user works in the other tile.
    const elsewhere = document.querySelector<HTMLElement>('#grid .tile[data-position="0"] .tile-btn')!;
    elsewhere.focus();
    release();
    await flush();

    expect(tileTitles()).toContain("c1");
    expect(focusCount("r3/c1")).toBe(0);
    expect(document.activeElement).toBe(elsewhere);
  });

  it("a click during an attempt of the reconnect series lets the series run and opens after its success", async () => {
    let release!: () => void;
    let attempts = 0;
    await start({
      hosts: [KEY_A],
      workspace: {
        layout: 2,
        expanded: ["host_a"],
        connected: ["host_a"],
        tiles: [{ slot: 0, host_id: "host_a", session: "a1" }],
      },
      sessions: { "10.0.0.1": ["a1", "a2"] },
      connect: () => (++attempts === 2 ? new Promise((resolve) => (release = () => resolve("ok"))) : Promise.resolve("ok")),
    });
    emitTransportLost("r1");
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(calls("connect_host")).toHaveLength(2);
    expect(hostIndicatorClass("A")).toContain("ind-connecting");

    openViaSidebar("A", "a2");
    await flush();
    // No second connection, and the series goes on.
    expect(calls("connect_host")).toHaveLength(2);
    expect(hostRow("A").parentElement!.querySelector(".host-quiet")?.textContent).toBe("Reconnecting…");

    release();
    await flush();
    expect(hostIndicatorClass("A")).toContain("ind-on");
    expect(slots()).toEqual(["a1", "a2"]);
  });

  it("a failed connection after the click opens nothing, not even at the next connection", async () => {
    let attempts = 0;
    await start({
      hosts: [AGENT_C],
      sessions: { "10.0.0.3": ["c1"] },
      connect: () => (++attempts === 2 ? Promise.reject(NETWORK) : Promise.resolve("ok")),
    });
    await connectFromSidebar("C");
    expandHost("C");
    hostActionButton("C", "Disconnect").click();
    await flush();

    openViaSidebar("C", "c1");
    await flush();
    expect(hostIndicatorClass("C")).toContain("ind-fail");
    expect(slots()[0]).toBeUndefined();

    hostRetryButton("C").click();
    await flush();
    expect(hostIndicatorClass("C")).toContain("ind-on");
    expect(slots()[0]).toBeUndefined();
  });

  it("if the read fails, the app starts empty and never writes the workspace in this run", async () => {
    await start({
      hosts: [AGENT_C],
      workspace: { layout: 4, connected: ["host_c"] },
      sessions: { "10.0.0.3": ["c1"] },
      read: () => Promise.reject("io error"),
    });

    expect(calls("connect_host")).toEqual([]);
    expect(bannerShown()).toBe(false);
    chord("b");
    await connectFromSidebar("C");
    await vi.advanceTimersByTimeAsync(1000);
    expect(workspaceWrites()).toEqual([]);
  });

  it("if the connection at startup fails on the network, the reconnect series takes over (the VPN is not up yet)", async () => {
    let attempts = 0;
    await start({
      hosts: [KEY_A],
      workspace: { connected: ["host_a"], tiles: [{ slot: 0, host_id: "host_a", session: "a1" }] },
      sessions: { "10.0.0.1": ["a1"] },
      connect: () => (++attempts === 1 ? Promise.reject(NETWORK) : Promise.resolve("ok")),
    });
    expect(hostRow("A").parentElement!.querySelector(".host-quiet")?.textContent).toBe("Reconnecting…");

    await vi.advanceTimersByTimeAsync(2000);
    await flush();

    expect(calls("connect_host")).toHaveLength(2);
    expect(hostIndicatorClass("A")).toContain("ind-on");
    expect(slots()[0]).toBe("a1");
    expect(focusedTileTitle()).toBeUndefined();
  });

  it("if the key needs a passphrase at startup, the host shows the field and is not tried again", async () => {
    await start({
      hosts: [KEY_A],
      workspace: { connected: ["host_a"] },
      connect: () => Promise.reject({ code: "passphrase_required", message: "The key needs its passphrase." }),
    });

    const block = hostRow("A").parentElement!;
    expect(block.querySelector(".host-notice input[name=passphrase]")).not.toBeNull();
    expect(block.querySelector(".host-quiet")).toBeNull();
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(calls("connect_host")).toHaveLength(1);
  });

  // A connection started outside the sidebar (here quick open's "Connect …";
  // a tile's "Reconnect" and the reconnect after an edit take the same path)
  // that needs an answer in the sidebar (a password, a passphrase, or the
  // notice after a host key prompt) expands a collapsed sidebar. It is the
  // same path as Ctrl+Shift+B, so it is saved too; the focus goes to the first
  // control of the answer. The startup and the reconnect series never do this.
  it("quick open 'Connect' on a password host expands the sidebar and focuses the password field", async () => {
    await start({ hosts: [PASSWORD_B], workspace: { sidebar_collapsed: true } });
    const app = document.getElementById("app")!;
    expect(app.classList.contains("sidebar-collapsed")).toBe(true);

    chord("p");
    runQuickOpenOption("Connect B");
    await flush();

    expect(calls("connect_host")).toHaveLength(0);
    expect(app.classList.contains("sidebar-collapsed")).toBe(false);
    expect(document.activeElement).toBe(hostRow("B").parentElement!.querySelector(".host-notice input[name=password]"));
    await vi.advanceTimersByTimeAsync(500);
    expect(workspaceWrites()).toEqual([{ ...emptyWorkspace(), sidebar_collapsed: false }]);
  });

  it("likewise when only the attempt of a key host asks for the passphrase", async () => {
    await start({
      hosts: [KEY_A],
      workspace: { sidebar_collapsed: true },
      connect: () => Promise.reject({ code: "passphrase_required", message: "The key needs its passphrase." }),
    });
    const app = document.getElementById("app")!;

    chord("p");
    runQuickOpenOption("Connect A");
    await flush();

    expect(calls("connect_host")).toHaveLength(1);
    expect(app.classList.contains("sidebar-collapsed")).toBe(false);
    expect(document.activeElement).toBe(hostRow("A").parentElement!.querySelector(".host-notice input[name=passphrase]"));
    await vi.advanceTimersByTimeAsync(500);
    expect(workspaceWrites()).toEqual([{ ...emptyWorkspace(), sidebar_collapsed: false }]);
  });

  it("after a network error the notice has no field, and the focus goes to Retry", async () => {
    await start({
      hosts: [KEY_A],
      workspace: { sidebar_collapsed: true },
      connect: () => Promise.reject({ code: "connect_timeout", message: "SSH connection timed out." }),
    });

    chord("p");
    runQuickOpenOption("Connect A");
    await flush();

    const notice = hostRow("A").parentElement!.querySelector<HTMLElement>(".host-notice")!;
    expect(notice.textContent).toContain("SSH connection timed out.");
    expect(notice.querySelector("input")).toBeNull();
    expect(document.activeElement).toBe(hostRetryButton("A"));
  });

  it("likewise after a host key prompt: the prompt takes the focus, and then it goes to the notice", async () => {
    let failConnect!: (reason: unknown) => void;
    await start({
      hosts: [AGENT_C],
      workspace: { sidebar_collapsed: true },
      connect: () => new Promise((_resolve, reject) => {
        failConnect = reject;
      }),
    });
    const app = document.getElementById("app")!;

    chord("p");
    runQuickOpenOption("Connect C");
    await flush();
    emitHostKeyRequest(hostKeyRequest({ host: "10.0.0.3" }));
    await flush();
    const prompt = document.querySelector<HTMLElement>("#host-key-prompt-root .host-key-prompt")!;
    expect(prompt.contains(document.activeElement)).toBe(true);
    // While the prompt is open, the sidebar stays as it is.
    expect(app.classList.contains("sidebar-collapsed")).toBe(true);

    Array.from(prompt.querySelectorAll("button")).find((button) => button.textContent === "Reject")!.click();
    await flush();
    failConnect({ code: "host_key_rejected", message: "The host key wasn't confirmed, so aidevbridge didn't connect." });
    await flush();

    expect(app.classList.contains("sidebar-collapsed")).toBe(false);
    // A rejected host key is no sign-in error: no field, and the focus is on
    // "Retry".
    expect(hostRow("C").parentElement!.querySelector(".host-notice input")).toBeNull();
    expect(document.activeElement).toBe(hostRetryButton("C"));
  });

  // Design 2026-12-19 §6: "Remove old key" after a changed host key.
  describe("Remove old key", () => {
    const CHANGED = { code: "host_key_changed", message: "The host key of 10.0.0.1 has changed." };
    function noticeButton(label: string): HTMLButtonElement | undefined {
      return Array.from(hostRow("A").parentElement!.querySelectorAll<HTMLButtonElement>(".host-notice button"))
        .find((b) => b.textContent === label);
    }
    async function removeOldKey(): Promise<void> {
      noticeButton("Remove old key…")!.click();
      await flush();
      noticeButton("Remove key")!.click();
      await flush();
    }
    function changedOnce(): () => Promise<unknown> {
      let attempts = 0;
      return () => (++attempts === 1 ? Promise.reject(CHANGED) : Promise.resolve("ok"));
    }

    it("removes the entries of the host and connects again", async () => {
      await start({ hosts: [KEY_A], workspace: { connected: ["host_a"] }, connect: changedOnce() });
      expect(calls("connect_host")).toHaveLength(1);
      await removeOldKey();
      expect(calls("forget_host_key").map(([, args]) => args)).toEqual([{ hostname: "10.0.0.1", port: 22 }]);
      expect(calls("connect_host")).toHaveLength(2);
    });

    it("offers no second removal for another saved host with the same name and port", async () => {
      const key = { hostname: "build.example", auth_kind: "key" as const, key_path: "C:/keys/a" };
      const first = hostEntry({ ...key, id: "host_1", label: "A" });
      const second = hostEntry({ ...key, id: "host_2", label: "A2", user: "second", hostname: "Build.example" });
      const otherPort = hostEntry({ ...key, id: "host_3", label: "A3", port: 2222 });
      let attempts = 0;
      await start({
        hosts: [first, second, otherPort], workspace: { connected: ["host_1", "host_2", "host_3"] },
        connect: () => (++attempts <= 3 ? Promise.reject(CHANGED) : Promise.resolve("ok")),
      });
      expect(calls("connect_host")).toHaveLength(3);
      await removeOldKey();
      expect(calls("connect_host")).toHaveLength(4);
      const notice = (label: string) => hostRow(label).parentElement!.querySelector(".host-notice")!.textContent;
      expect(notice("A2")).toContain("The old key of build.example was removed. Connect again");
      expect(notice("A2")).not.toContain("Remove old key…");
      expect(notice("A3")).toContain("Remove old key…");
    });

    it("starts no connection while the removal runs: it would still read the old key", async () => {
      let answer: (value: { removed: number }) => void = () => {};
      await start({
        hosts: [KEY_A], workspace: { connected: ["host_a"] }, connect: changedOnce(),
        forget: () => new Promise((resolve) => { answer = resolve; }),
      });
      await removeOldKey();
      // The question gave the focus to "Retry", where a second Enter lands.
      expect(document.activeElement).toBe(hostRetryButton("A"));
      hostRetryButton("A").click();
      await flush();
      expect(calls("connect_host")).toHaveLength(1);
      answer({ removed: 1 });
      await flush();
      expect(calls("connect_host")).toHaveLength(2);
    });

    it("asks a password host for its password after the removal and says the old key is gone", async () => {
      const B = { code: "host_key_changed", message: "The host key of 10.0.0.2 has changed." };
      let attempts = 0;
      await start({
        hosts: [PASSWORD_B],
        connect: () => (++attempts === 1 ? Promise.reject(B) : Promise.resolve("ok")),
      });
      await connectFromSidebar("B");
      expect(calls("connect_host")).toHaveLength(1);
      const button = (label: string) => Array.from(hostRow("B").parentElement!.querySelectorAll<HTMLButtonElement>(".host-notice button"))
        .find((b) => b.textContent === label);
      button("Remove old key…")!.click();
      await flush();
      button("Remove key")!.click();
      await flush();
      expect(calls("forget_host_key").map(([, args]) => args)).toEqual([{ hostname: "10.0.0.2", port: 22 }]);
      // No attempt without the password, which is never stored.
      expect(calls("connect_host")).toHaveLength(1);
      const text = "The old key of 10.0.0.2 was removed. Enter the password below and retry";
      const notice = hostRow("B").parentElement!.querySelector(".host-notice")!;
      expect(notice.textContent).toContain(text);
      expect(button("Remove old key…")).toBeUndefined();
      const region = Array.from(document.body.children).find((el) => el.matches('.ab-visually-hidden[aria-live="polite"]'))!;
      expect(region.textContent).toContain(text);
      const password = notice.querySelector<HTMLInputElement>("input[name=password]")!;
      password.value = "host-password";
      hostRetryButton("B").click();
      await flush();
      expect(calls("connect_host")).toHaveLength(2);
    });

    it("says where else the refusal may come from when nothing was removed", async () => {
      await start({
        hosts: [KEY_A], workspace: { connected: ["host_a"] }, connect: changedOnce(),
        forget: () => Promise.resolve({ removed: 0 }),
      });
      await removeOldKey();
      expect(calls("connect_host")).toHaveLength(1);
      const text = "known_hosts has no entry for 10.0.0.1 that aidevbridge can remove.";
      expect(hostRow("A").parentElement!.querySelector(".host-notice")!.textContent).toContain(text);
      expect(noticeButton("Remove old key…")).toBeUndefined();
      // The host goes from failed to failed: the result is announced here.
      const region = Array.from(document.body.children).find((el) => el.matches('.ab-visually-hidden[aria-live="polite"]'))!;
      expect(region.textContent).toContain(text);
    });

    it("keeps an error in the notice, with the button to try again", async () => {
      await start({
        hosts: [KEY_A], workspace: { connected: ["host_a"] }, connect: changedOnce(),
        forget: () => Promise.reject("~/.ssh/known_hosts changed while aidevbridge removed the entry, so nothing was removed; try again"),
      });
      await removeOldKey();
      expect(calls("connect_host")).toHaveLength(1);
      expect(hostRow("A").parentElement!.querySelector(".host-notice")!.textContent).toContain("so nothing was removed; try again");
      expect(noticeButton("Remove old key…")).toBeDefined();
      const region = Array.from(document.body.children).find((el) => el.matches('.ab-visually-hidden[aria-live="polite"]'))!;
      expect(region.textContent).toContain("so nothing was removed; try again");
      // The removal is over, so it no longer holds back an attempt.
      hostRetryButton("A").click();
      await flush();
      expect(calls("connect_host")).toHaveLength(2);
    });
  });

  it("the startup does not expand a collapsed sidebar, even when a host needs its passphrase", async () => {
    await start({
      hosts: [KEY_A],
      workspace: { connected: ["host_a"], sidebar_collapsed: true },
      connect: () => Promise.reject({ code: "passphrase_required", message: "The key needs its passphrase." }),
    });

    expect(calls("connect_host")).toHaveLength(1);
    expect(hostRow("A").parentElement!.querySelector(".host-notice input[name=passphrase]")).not.toBeNull();
    expect(document.getElementById("app")!.classList.contains("sidebar-collapsed")).toBe(true);
    expect(document.getElementById("sidebar")!.contains(document.activeElement)).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(workspaceWrites().every((workspace) => workspace.sidebar_collapsed)).toBe(true);
  });

  it("does not connect a host again that the user connected before the answer", async () => {
    let answer!: (dto: unknown) => void;
    await start({
      hosts: [AGENT_C],
      sessions: { "10.0.0.3": ["c1"] },
      read: () => new Promise((resolve) => (answer = resolve)),
    });
    await connectFromSidebar("C");
    expect(calls("connect_host")).toHaveLength(1);

    answer(uiSettingsDto({ workspace: { ...emptyWorkspace(), connected: ["host_c"] } }));
    await flush();

    expect(calls("connect_host")).toHaveLength(1);
    expect(hostIndicatorClass("C")).toContain("ind-on");
  });

  it("the tile of a password host waits and appears at its position after a connection by hand, before one opened meanwhile (grid spec 2026-10-19 §4.6)", async () => {
    await start({
      hosts: [KEY_A, PASSWORD_B],
      workspace: {
        expanded: ["host_a"],
        connected: ["host_a", "host_b"],
        tiles: [
          { slot: 0, host_id: "host_a", session: "a1" },
          { slot: 1, host_id: "host_b", session: "b1" },
        ],
      },
      sessions: { "10.0.0.1": ["a1", "a2"], "10.0.0.2": ["b1"] },
    });
    expect(slots()).toEqual(["a1"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(workspaceWrites()).toEqual([]);

    // Before B connects, the user opens another session of A.
    openViaSidebar("A", "a2");
    await flush();
    expect(slots()).toEqual(["a1", "a2"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(workspaceWrites()).toEqual([
      {
        ...emptyWorkspace(),
        layout: 2,
        expanded: ["host_a"],
        connected: ["host_a", "host_b"],
        tiles: [
          { slot: 0, host_id: "host_a", session: "a1" },
          { slot: 1, host_id: "host_b", session: "b1" },
          { slot: 2, host_id: "host_a", session: "a2" },
        ],
      },
    ]);

    const focusCalls = terminalFocusCalls();
    await connectFromSidebar("B");
    expect(slots()).toEqual(["a1", "b1", "a2"]);
    // The restored tile takes no focus.
    expect(focusedTileTitle()).toBe("a2");
    expect(terminalFocusCalls()).toBe(focusCalls);
  });

  it("when the user removes a host, its waiting tiles go and it leaves connected", async () => {
    await start({
      hosts: [AGENT_C, PASSWORD_B],
      workspace: { layout: 2, connected: ["host_c", "host_b"], tiles: [{ slot: 1, host_id: "host_b", session: "b1" }] },
      sessions: { "10.0.0.3": ["c1"] },
    });

    hostMenuItem("B", "Remove…").click();
    Array.from(document.querySelectorAll<HTMLButtonElement>(".host-confirm-remove button"))
      .find((button) => button.textContent === "Remove")!.click();
    await flush();
    await vi.advanceTimersByTimeAsync(500);

    expect(calls("remove_host")).toEqual([["remove_host", { id: "host_b" }]]);
    expect(workspaceWrites()).toEqual([{ ...emptyWorkspace(), connected: ["host_c"] }]);
  });

  it("a newly added host goes into connected", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([]);
      if (command === "ui_settings") return Promise.resolve(uiSettingsDto());
      if (command === "suggest_hosts" || command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") return Promise.resolve("r1");
      if (command === "run_preflight") {
        return Promise.resolve({ platform: "linux", platform_ok: true, tools_checked: true, tmux_version: "3.4", tmux_ok: true, has_base64: true, socket_dir_writable: true, blocking_problem: null });
      }
      if (command === "add_host") return Promise.resolve(hostEntry({ id: "host_new", label: "new" }));
      if (command === "list_sessions") return Promise.resolve(sessionList([]));
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    const view = document.querySelector<HTMLElement>("#grid .host-form-view")!;
    fillHostForm(view, "192.0.2.10", "m", "22");
    chooseAgentAuth(view);
    view.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();
    Array.from(document.querySelectorAll<HTMLButtonElement>("#grid button"))
      .find((button) => button.textContent === "Save host")!.click();
    await flush();
    expect(hostIndicatorClass("new")).toContain("ind-on");

    await vi.advanceTimersByTimeAsync(500);
    // First-run spec 2026-11-15 §2: the new host is expanded, and the
    // workspace remembers that like any expanding by hand.
    expect(workspaceWrites()).toEqual([{ ...emptyWorkspace(), connected: ["host_new"], expanded: ["host_new"] }]);
  });

  function agentHosts(count: number): HostEntryLike[] {
    return Array.from({ length: count }, (_, i) =>
      hostEntry({ id: `host_${i + 1}`, label: `H${i + 1}`, hostname: `10.0.1.${i + 1}`, auth_kind: "agent" }),
    );
  }

  function confirmRemove(label: string): void {
    hostMenuItem(label, "Remove…").click();
    Array.from(document.querySelectorAll<HTMLButtonElement>(".host-confirm-remove button"))
      .find((button) => button.textContent === "Remove")!.click();
  }

  it("disconnect during a connection at startup: the next host gets its turn, with no notice and no reconnect", async () => {
    const answers = new Map<string, (value: unknown) => void>();
    await start({
      hosts: agentHosts(4),
      workspace: { connected: ["host_1", "host_2", "host_3", "host_4"] },
      // The first three hang, the fourth connects at once.
      connect: (hostname) =>
        hostname === "10.0.1.4" ? Promise.resolve("ok") : new Promise((resolve) => answers.set(hostname, resolve)),
    });
    expect(connectedHostnames()).toEqual(["10.0.1.1", "10.0.1.2", "10.0.1.3"]);
    expect(hostIndicatorClass("H1")).toContain("ind-connecting");

    hostActionButton("H1", "Disconnect").click();
    await flush();
    // The superseded connection returns and frees its place in the queue.
    answers.get("10.0.1.1")!("ok");
    await flush();

    expect(connectedHostnames()).toEqual(["10.0.1.1", "10.0.1.2", "10.0.1.3", "10.0.1.4"]);
    expect(hostIndicatorClass("H4")).toContain("ind-on");
    expect(hostIndicatorClass("H1")).toContain("ind-off");
    const block = hostRow("H1").parentElement!;
    expect(block.querySelector(".host-quiet")).toBeNull();
    expect(block.querySelector(".host-notice:not(.control-notice):not(.session-list-notice)")).toBeNull();
    expect(bannerShown()).toBe(false);
    // Longer than the whole series of UX spec §5.4 (2 + 5 + 15 + 30 + 60 s): no reconnect.
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(connectedHostnames()).toHaveLength(4);
    expect([...workspaceWrites().slice(-1)[0].connected].sort()).toEqual(["host_2", "host_3", "host_4"]);
  });

  it("a waiting tile keeps its place when a click wants to open a session of the same host", async () => {
    let answer!: (dto: unknown) => void;
    await start({
      hosts: [KEY_A, PASSWORD_B],
      sessions: { "10.0.0.1": ["a1", "a2"], "10.0.0.2": ["b-x", "b-y"] },
      read: () => new Promise((resolve) => (answer = resolve)),
    });
    // Before the answer: B connected and listed once, then disconnected. Its
    // session rows stay, and its saved tile will wait.
    await connectFromSidebar("B");
    hostActionButton("B", "Disconnect").click();
    await flush();
    answer(uiSettingsDto({
      workspace: {
        ...emptyWorkspace(),
        layout: 4,
        expanded: ["host_b"],
        connected: ["host_a"],
        tiles: [
          { slot: 0, host_id: "host_a", session: "a1" },
          { slot: 1, host_id: "host_a", session: "a2" },
          { slot: 2, host_id: "host_b", session: "b-y" },
        ],
      },
    }));
    await flush();
    expect(slots()).toEqual(["a1", "a2"]);

    openViaSidebar("B", "b-x");
    await flush();
    hostRow("B").parentElement!.querySelector<HTMLInputElement>(".host-notice input[name=password]")!.value = "host-password";
    hostRetryButton("B").click();
    await flush();

    // First the saved tile at its place, then the user's choice at the end.
    expect(slots()).toEqual(["a1", "a2", "b-y", "b-x"]);
  });

  it("if writing keeps failing, the status poll does not write again and again", async () => {
    let busy = false;
    await start({
      hosts: [AGENT_C],
      workspace: { connected: ["host_c"], tiles: [{ slot: 0, host_id: "host_c", session: "c1" }] },
      sessions: { "10.0.0.3": [sessionItem({ display_name: "c1", session_id: 1, status: "idle" })] },
      poll: () => {
        busy = !busy;
        return Promise.resolve(statusPolls(statusPoll([{ session_id: 1, status: busy ? "busy" : "idle" }])));
      },
      write: () => Promise.reject("settings.toml is read-only"),
    });

    chord("b");
    await vi.advanceTimersByTimeAsync(500);
    expect(workspaceWrites()).toHaveLength(1);
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(2000);
      await flush();
    }
    expect(calls("poll_status").length).toBeGreaterThanOrEqual(4);
    expect(workspaceWrites()).toHaveLength(1);

    // A real change tries again.
    expandHost("C");
    await vi.advanceTimersByTimeAsync(500);
    expect(workspaceWrites()).toHaveLength(2);
  });

  it("does not connect a queued host that the user has connected and disconnected meanwhile", async () => {
    const answers = new Map<string, () => void>();
    await start({
      hosts: agentHosts(4),
      workspace: { connected: ["host_1", "host_2", "host_3", "host_4"] },
      connect: (hostname) =>
        hostname === "10.0.1.4"
          ? Promise.resolve("ok")
          : new Promise((resolve) => answers.set(hostname, () => resolve("ok"))),
    });
    expect(connectedHostnames()).toEqual(["10.0.1.1", "10.0.1.2", "10.0.1.3"]);

    await connectFromSidebar("H4");
    hostActionButton("H4", "Disconnect").click();
    await flush();
    answers.get("10.0.1.1")!();
    await flush();

    // The queue has reached H4, and the user wants it disconnected.
    expect(connectedHostnames().filter((hostname) => hostname === "10.0.1.4")).toHaveLength(1);
    expect(hostIndicatorClass("H4")).toContain("ind-off");
  });

  it("a disconnect before the answer holds: the startup does not connect the host again and does not save it", async () => {
    let answer!: (dto: unknown) => void;
    await start({
      hosts: [AGENT_C],
      sessions: { "10.0.0.3": ["c1"] },
      read: () => new Promise((resolve) => (answer = resolve)),
    });
    await connectFromSidebar("C");
    hostActionButton("C", "Disconnect").click();
    await flush();

    answer(uiSettingsDto({ workspace: { ...emptyWorkspace(), connected: ["host_c"] } }));
    await flush();

    expect(calls("connect_host")).toHaveLength(1);
    expect(hostIndicatorClass("C")).toContain("ind-off");
    await vi.advanceTimersByTimeAsync(500);
    expect(workspaceWrites()).toEqual([emptyWorkspace()]);
  });

  it("a removal before the answer holds: no entries, no connection attempt", async () => {
    let answer!: (dto: unknown) => void;
    await start({ hosts: [AGENT_C, KEY_A], read: () => new Promise((resolve) => (answer = resolve)) });
    confirmRemove("C");
    await flush();
    expect(calls("remove_host")).toEqual([["remove_host", { id: "host_c" }]]);

    answer(uiSettingsDto({
      workspace: {
        ...emptyWorkspace(),
        layout: 2,
        connected: ["host_c", "host_a"],
        tiles: [{ slot: 0, host_id: "host_c", session: "c1" }],
      },
    }));
    await flush();

    expect(connectedHostnames()).toEqual(["10.0.0.1"]);
    expect(slots()).toEqual([]);
  });

  it("a click while the removal is being saved opens nothing later", async () => {
    let failRemove!: (reason: unknown) => void;
    await start({
      hosts: [AGENT_C],
      workspace: { expanded: ["host_c"], connected: ["host_c"] },
      sessions: { "10.0.0.3": ["c1"] },
      remove: () => new Promise((_, reject) => (failRemove = reject)),
    });
    confirmRemove("C");
    await flush();

    // The row is still there while the removal runs; no connection comes of the click.
    openViaSidebar("C", "c1");
    await flush();
    expect(calls("connect_host")).toHaveLength(1);
    failRemove("settings.toml is locked");
    await flush();

    await connectFromSidebar("C");
    expect(hostIndicatorClass("C")).toContain("ind-on");
    expect(slots()).toEqual([]);
  });

  // UX spec §7.6: the session dialog reads and keeps `dirs`.
  describe("New session (UX spec §7.6)", () => {
    const DIRS = { host_a: { last: "/srv/app", recent: ["/srv/app", "/tmp"] } };

    function sessionDialog(): HTMLElement {
      const view = document.querySelector<HTMLElement>(".dialog-body .session-dialog-view");
      if (!view) throw new Error("session dialog is not open");
      return view;
    }
    function recentRow(path: string): HTMLButtonElement {
      const row = Array.from(sessionDialog().querySelectorAll<HTMLButtonElement>(".session-dialog-recent button")).find(
        (candidate) => candidate.textContent === path,
      );
      if (!row) throw new Error(`no recent row ${path}`);
      return row;
    }
    async function openNewSession(): Promise<void> {
      hostActionButton("A", "New session").click();
      await flush();
    }

    it("opens with the focus in the name field, at the directory used last and with the 'Recent' list", async () => {
      await start({ hosts: [KEY_A], workspace: { connected: ["host_a"], dirs: DIRS } });
      expect(hostIndicatorClass("A")).toContain("ind-on");

      await openNewSession();

      const view = sessionDialog();
      expect(document.activeElement).toBe(view.querySelector("input[name=sessionName]"));
      expect(view.querySelector<HTMLInputElement>("input[name=cwd]")!.value).toBe("/srv/app");
      expect(Array.from(view.querySelectorAll(".session-dialog-recent button")).map((row) => row.textContent)).toEqual([
        "/srv/app",
        "/tmp",
      ]);
    });

    it("Ctrl+Shift+N opens the same dialog, also with the focus in the name field", async () => {
      await start({ hosts: [KEY_A], workspace: { connected: ["host_a"] } });
      chord("n");
      await flush();
      expect(document.activeElement).toBe(sessionDialog().querySelector("input[name=sessionName]"));
    });

    // Grid spec 2026-10-19 §5.1, item 3: at the overall limit the notice comes
    // instead of the dialog, and tmux gets no session that no tile could
    // show. The startup fills the nine tiles (4 + 1 + 4); C would still have
    // room under the limit per host.
    it("Ctrl+Shift+N at the overall limit shows the notice instead of the dialog and creates nothing", async () => {
      const AGENT_D = hostEntry({ id: "host_d", label: "D", hostname: "10.0.0.4", auth_kind: "agent" });
      const saved = [
        ["host_a", "a1"], ["host_a", "a2"], ["host_a", "a3"], ["host_a", "a4"],
        ["host_c", "c1"],
        ["host_d", "d1"], ["host_d", "d2"], ["host_d", "d3"], ["host_d", "d4"],
      ];
      await start({
        hosts: [KEY_A, AGENT_C, AGENT_D],
        workspace: {
          connected: ["host_a", "host_c", "host_d"],
          tiles: saved.map(([host_id, session], slot) => ({ slot, host_id, session })),
        },
        sessions: { "10.0.0.1": ["a1", "a2", "a3", "a4"], "10.0.0.3": ["c1"], "10.0.0.4": ["d1", "d2", "d3", "d4"] },
      });
      await flush();
      expect(slots()).toEqual(saved.map(([, session]) => session));
      invokeMock.mockClear();

      hostRow("C").focus();
      chord("n");
      await flush();

      expect(document.querySelector(".dialog-panel")).toBeNull();
      const banner = document.querySelector<HTMLElement>(".global-error-banner")!;
      expect(banner.hidden).toBe(false);
      expect(banner.classList.contains("global-error-banner--neutral")).toBe(true);
      expect(banner.textContent).toContain("9 terminals are open, the limit.");
      expect(calls("list_directories")).toEqual([]);
      expect(calls("create_session")).toEqual([]);
    });

    it("after a create the directory is first in dirs[host].recent and is the one used last", async () => {
      await start({ hosts: [KEY_A], workspace: { connected: ["host_a"], dirs: DIRS }, sessions: { "10.0.0.1": ["a1"] } });
      await openNewSession();
      recentRow("/tmp").click();
      await flush();
      submitDialogForm();
      await flush();

      expect(calls("create_session").map(([, args]) => args)).toEqual([{ hostId: "r1", cwd: "/tmp", name: "tmp" }]);
      await vi.advanceTimersByTimeAsync(500);
      expect(workspaceWrites().map((ws) => ws.dirs)).toEqual([{ host_a: { last: "/tmp", recent: ["/tmp", "/srv/app"] } }]);

      // The next dialog opens there, and the list follows.
      await openNewSession();
      expect(sessionDialog().querySelector<HTMLInputElement>("input[name=cwd]")!.value).toBe("/tmp");
      expect(Array.from(sessionDialog().querySelectorAll(".session-dialog-recent button")).map((row) => row.textContent))
        .toEqual(["/tmp", "/srv/app"]);
    });

    it("a failed create does not change the stored directories", async () => {
      await start({
        hosts: [KEY_A],
        workspace: { connected: ["host_a"], dirs: DIRS },
        create: () => Promise.reject({ kind: "duplicate", message: "duplicate session" }),
      });
      await openNewSession();
      recentRow("/tmp").click();
      await flush();
      submitDialogForm();
      await flush();
      expect(calls("create_session")).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1000);
      expect(workspaceWrites()).toEqual([]);
      // Within the run, too, only a successful create counts: the next dialog
      // opens at the directory used last.
      await openNewSession();
      expect(sessionDialog().querySelector<HTMLInputElement>("input[name=cwd]")!.value).toBe("/srv/app");
    });

    // The directory is remembered after EVERY successful create.
    it("a create that succeeds while the host reconnects still remembers the directory", async () => {
      let finishCreate!: (name: string) => void;
      await start({
        hosts: [KEY_A],
        workspace: { connected: ["host_a"], dirs: DIRS },
        create: () => new Promise((resolve) => (finishCreate = resolve)),
      });
      await openNewSession();
      recentRow("/tmp").click();
      await flush();
      submitDialogForm();
      await flush();

      // The connection drops before the answer comes; the session exists all the same.
      emitTransportLost("r1");
      await flush();
      finishCreate("tmp");
      await flush();
      await vi.advanceTimersByTimeAsync(500);
      expect(workspaceWrites().map((ws) => ws.dirs)).toEqual([{ host_a: { last: "/tmp", recent: ["/tmp", "/srv/app"] } }]);
    });
  });

  // UX spec §7.7: "Edit host" with a "Name" field and "Save". Only the name:
  // save, nothing else. Connection fields of a connected host: save,
  // disconnect, connect again; this is not a disconnect by the user.
  describe("Edit host (UX spec §7.7)", () => {
    const CONNECTION_COMMANDS = ["disconnect_host", "update_host", "begin_connect", "connect_host"];

    async function openEdit(label: string): Promise<HTMLElement> {
      hostMenuItem(label, "Edit…").click();
      await flush();
      return dialogHostFormView();
    }
    function setField(view: HTMLElement, name: string, value: string): void {
      const input = view.querySelector<HTMLInputElement>(`input[name=${name}]`)!;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    async function save(): Promise<void> {
      submitDialogForm();
      await flush();
    }
    /** The connection and save commands from call `index` on, in order. */
    function commandsSince(index: number): string[] {
      return invokeMock.mock.calls.slice(index).map(([name]) => name).filter((name) => CONNECTION_COMMANDS.includes(name));
    }
    function dialogOpen(): boolean {
      return document.querySelector(".dialog-panel") !== null;
    }
    function quickOpenTexts(): string[] {
      return Array.from(document.querySelectorAll(".dialog-panel .quick-open-label")).map((label) => label.textContent ?? "");
    }
    /** The last entry (the target `lib`, ES2020, has no `Array.prototype.at`). */
    function lastOf<T>(items: readonly T[]): T | undefined {
      return items[items.length - 1];
    }

    it("only the name: update_host without a disconnect; tile, terminal and expanding stay, and the new name shows everywhere", async () => {
      await start({
        hosts: [KEY_A],
        workspace: { expanded: ["host_a"], connected: ["host_a"], tiles: [{ slot: 0, host_id: "host_a", session: "a1" }] },
        sessions: { "10.0.0.1": ["a1"] },
      });
      expect(slots()[0]).toBe("a1");
      const before = invokeMock.mock.calls.length;

      const view = await openEdit("A");
      expect(view.querySelector<HTMLButtonElement>('button[type="submit"]')!.textContent).toBe("Save");
      setField(view, "label", "Build VM");
      await save();

      expect(dialogOpen()).toBe(false);
      expect(commandsSince(before)).toEqual(["update_host"]);
      expect(calls("update_host")[0][1]).toMatchObject({ id: "host_a", entry: { label: "Build VM", hostname: "10.0.0.1", port: 22 } });
      expect(hostIndicatorClass("Build VM")).toContain("ind-on");
      expect(hostRow("Build VM").getAttribute("aria-expanded")).toBe("true");
      expect(slots()[0]).toBe("a1");
      expect(terminalHoisted.mountsByKey.get("r1/a1")).toBe(1);
      expect(document.querySelector("#grid .tile:not(.tile-empty) .tile-host")?.textContent).toBe("Build VM");
      chord("p");
      expect(quickOpenTexts()).toContain("New session on Build VM");
      escape();
      // A new name changes nothing in the workspace.
      await vi.advanceTimersByTimeAsync(500);
      expect(workspaceWrites()).toEqual([]);
    });

    // After a SUCCESSFUL save the sidebar's redraw has replaced the opener
    // (the ⋯ button); the dialog shell then gives the focus to the host row
    // through `fallbackFocus`.
    it("after a successful save the focus is on the host row", async () => {
      await start({ hosts: [KEY_A], workspace: { connected: ["host_a"] } });
      const view = await openEdit("A");
      setField(view, "label", "Build VM");
      await save();

      expect(dialogOpen()).toBe(false);
      expect(document.activeElement).toBe(hostRow("Build VM"));
    });

    it("an emptied name field makes the hostname the name, also without a disconnect", async () => {
      await start({ hosts: [KEY_A], workspace: { connected: ["host_a"] } });
      const view = await openEdit("A");
      expect(view.querySelector<HTMLInputElement>("input[name=label]")!.value).toBe("A");
      setField(view, "label", "");
      await save();

      expect(calls("update_host")[0][1]).toMatchObject({ entry: { label: "10.0.0.1" } });
      expect(calls("disconnect_host")).toEqual([]);
      expect(hostIndicatorClass("10.0.0.1")).toContain("ind-on");
    });

    it("port changed on a connected key host: save, disconnect, connect again, and the tile reattaches", async () => {
      await start({
        hosts: [KEY_A],
        workspace: { connected: ["host_a"], tiles: [{ slot: 0, host_id: "host_a", session: "a1" }] },
        sessions: { "10.0.0.1": ["a1"] },
      });
      expect(slots()[0]).toBe("a1");
      const before = invokeMock.mock.calls.length;

      const view = await openEdit("A");
      setField(view, "port", "2222");
      await save();

      expect(dialogOpen()).toBe(false);
      // UX spec §7.7: saved first, disconnected only after that.
      expect(commandsSince(before)).toEqual(["update_host", "disconnect_host", "begin_connect", "connect_host"]);
      expect(lastOf(calls("disconnect_host"))?.[1]).toEqual({ hostId: "r1" });
      expect(calls("update_host")[0][1]).toMatchObject({ id: "host_a", entry: { port: 2222 } });
      expect(lastOf(calls("connect_host"))?.[1]).toMatchObject({ hostId: "r2", spec: { port: 2222 } });
      expect(hostIndicatorClass("A")).toContain("ind-on");
      expect(slots()[0]).toBe("a1");
      expect(terminalHoisted.mountsByKey.get("r2/a1")).toBe(1);
      // Not a disconnect by the user (UX spec §7.1): the host stays in connected.
      chord("b");
      await vi.advanceTimersByTimeAsync(500);
      expect(lastOf(workspaceWrites())?.connected).toEqual(["host_a"]);
    });

    it("if connecting again fails, the usual error shows, with no reconnect series, and the host stays in connected", async () => {
      let attempts = 0;
      await start({
        hosts: [KEY_A],
        workspace: { connected: ["host_a"] },
        connect: () => (++attempts === 1 ? Promise.resolve("ok") : Promise.reject(NETWORK)),
      });
      const view = await openEdit("A");
      setField(view, "port", "2222");
      await save();

      expect(hostIndicatorClass("A")).toContain("ind-fail");
      expect(hostRow("A").parentElement!.querySelector(".host-quiet")).toBeNull();
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
      expect(calls("connect_host")).toHaveLength(2);
      chord("b");
      await vi.advanceTimersByTimeAsync(500);
      expect(lastOf(workspaceWrites())?.connected).toEqual(["host_a"]);
    });

    it("password host: after the save the password field appears, and the focus goes there once the dialog is closed", async () => {
      await start({ hosts: [PASSWORD_B], sessions: { "10.0.0.2": ["b1"] } });
      await connectFromSidebar("B");
      expect(hostIndicatorClass("B")).toContain("ind-on");
      const before = invokeMock.mock.calls.length;

      const view = await openEdit("B");
      setField(view, "port", "2222");
      await save();

      expect(dialogOpen()).toBe(false);
      // No attempt without a password: only the field.
      expect(commandsSince(before)).toEqual(["update_host", "disconnect_host"]);
      const password = hostRow("B").parentElement!.querySelector<HTMLInputElement>(".host-notice input[name=password]");
      expect(password).not.toBeNull();
      expect(document.activeElement).toBe(password);
    });

    it("likewise when only the attempt asks for the key's passphrase", async () => {
      let attempts = 0;
      await start({
        hosts: [KEY_A],
        workspace: { connected: ["host_a"] },
        connect: () =>
          ++attempts === 1
            ? Promise.resolve("ok")
            : Promise.reject({ code: "passphrase_required", message: "The key needs its passphrase." }),
      });
      const view = await openEdit("A");
      setField(view, "port", "2222");
      await save();

      expect(calls("connect_host")).toHaveLength(2);
      expect(document.activeElement).toBe(hostRow("A").parentElement!.querySelector(".host-notice input[name=passphrase]"));
    });

    it("a disconnected host is only saved, not connected", async () => {
      await start({ hosts: [KEY_A] });
      const before = invokeMock.mock.calls.length;
      const view = await openEdit("A");
      setField(view, "port", "2222");
      await save();

      expect(commandsSince(before)).toEqual(["update_host"]);
      expect(hostIndicatorClass("A")).toContain("ind-off");
    });

    it("a rename while the app reconnects the host lets the reconnect series run", async () => {
      await start({
        hosts: [KEY_A],
        workspace: { connected: ["host_a"], tiles: [{ slot: 0, host_id: "host_a", session: "a1" }] },
        sessions: { "10.0.0.1": ["a1"] },
      });
      emitTransportLost("r1");
      await flush();
      expect(hostRow("A").parentElement!.querySelector(".host-quiet")?.textContent).toBe("Reconnecting…");

      const view = await openEdit("A");
      setField(view, "label", "Build VM");
      await save();
      expect(hostRow("Build VM").parentElement!.querySelector(".host-quiet")?.textContent).toBe("Reconnecting…");

      await vi.advanceTimersByTimeAsync(2000);
      await flush();
      expect(calls("connect_host")).toHaveLength(2);
      expect(hostIndicatorClass("Build VM")).toContain("ind-on");
      expect(slots()[0]).toBe("a1");
    });

    it("a reconnect attempt that falls due while the new name is being saved still runs", async () => {
      let finishUpdate!: (entry: unknown) => void;
      await start({
        hosts: [KEY_A],
        workspace: { connected: ["host_a"] },
        update: () => new Promise((resolve) => (finishUpdate = resolve)),
      });
      emitTransportLost("r1");
      await flush();
      const view = await openEdit("A");
      setField(view, "label", "Build VM");
      submitDialogForm();
      await flush();

      // `update_host` is still running when the attempt comes: it does not count as superseded.
      await vi.advanceTimersByTimeAsync(2000);
      await flush();
      expect(calls("connect_host")).toHaveLength(2);
      expect(hostIndicatorClass("A")).toContain("ind-on");

      finishUpdate({ ...KEY_A, label: "Build VM" });
      await flush();
      expect(dialogOpen()).toBe(false);
      expect(hostIndicatorClass("Build VM")).toContain("ind-on");
    });

    // Save first; after that every host that wants a connection connects
    // again (only a disconnected one does not), and a secret typed into the
    // form carries exactly this one connection.
    it("port changed during the reconnect series: the series ends, exactly one connection with the new port, and the tile stays", async () => {
      await start({
        hosts: [KEY_A],
        workspace: { connected: ["host_a"], tiles: [{ slot: 0, host_id: "host_a", session: "a1" }] },
        sessions: { "10.0.0.1": ["a1"] },
      });
      emitTransportLost("r1");
      await flush();
      expect(hostRow("A").parentElement!.querySelector(".host-quiet")?.textContent).toBe("Reconnecting…");

      const view = await openEdit("A");
      setField(view, "port", "2222");
      await save();

      expect(calls("connect_host")).toHaveLength(2);
      expect(lastOf(calls("connect_host"))?.[1]).toMatchObject({ hostId: "r2", spec: { port: 2222 } });
      expect(hostIndicatorClass("A")).toContain("ind-on");
      expect(slots()[0]).toBe("a1");
      expect(terminalHoisted.mountsByKey.get("r2/a1")).toBe(1);
      // No new series, and the host stays in the workspace together with its tile.
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
      expect(calls("connect_host")).toHaveLength(2);
      chord("b");
      await vi.advanceTimersByTimeAsync(500);
      expect(lastOf(workspaceWrites())?.connected).toEqual(["host_a"]);
      expect(lastOf(workspaceWrites())?.tiles).toEqual([{ slot: 0, host_id: "host_a", session: "a1" }]);
    });

    it("if the save fails, everything stays as it was, and a second Save works like a first one", async () => {
      let updates = 0;
      await start({
        hosts: [KEY_A],
        workspace: { connected: ["host_a"], tiles: [{ slot: 0, host_id: "host_a", session: "a1" }] },
        sessions: { "10.0.0.1": ["a1"] },
        update: (saved) => (++updates === 1 ? Promise.reject("disk full") : Promise.resolve(saved)),
      });
      const before = invokeMock.mock.calls.length;
      const view = await openEdit("A");
      setField(view, "port", "2222");
      await save();

      // Nothing disconnected: connection, tile and terminal untouched, the
      // error shows in the dialog.
      expect(commandsSince(before)).toEqual(["update_host"]);
      expect(document.querySelector(".dialog-panel")?.textContent).toContain("disk full");
      expect(hostIndicatorClass("A")).toContain("ind-on");
      expect(slots()[0]).toBe("a1");
      expect(terminalHoisted.mountsByKey.get("r1/a1")).toBe(1);

      submitDialogForm();
      await flush();
      expect(commandsSince(before)).toEqual(["update_host", "update_host", "disconnect_host", "begin_connect", "connect_host"]);
      expect(dialogOpen()).toBe(false);
      expect(lastOf(calls("connect_host"))?.[1]).toMatchObject({ hostId: "r2", spec: { port: 2222 } });
      expect(hostIndicatorClass("A")).toContain("ind-on");
      expect(slots()[0]).toBe("a1");
      expect(terminalHoisted.mountsByKey.get("r2/a1")).toBe(1);
    });

    it("until the save succeeds, a reconnect attempt that falls due runs, and if the save fails, everything stays", async () => {
      let failUpdate!: (reason: unknown) => void;
      await start({
        hosts: [KEY_A],
        workspace: { connected: ["host_a"], tiles: [{ slot: 0, host_id: "host_a", session: "a1" }] },
        sessions: { "10.0.0.1": ["a1"] },
        update: () => new Promise((_, reject) => (failUpdate = reject)),
      });
      emitTransportLost("r1");
      await flush();
      const view = await openEdit("A");
      setField(view, "port", "2222");
      submitDialogForm();
      await flush();

      // The series' attempt comes while `update_host` runs, still with the old values.
      await vi.advanceTimersByTimeAsync(2000);
      await flush();
      expect(calls("connect_host")).toHaveLength(2);
      expect(lastOf(calls("connect_host"))?.[1]).toMatchObject({ spec: { port: 22 } });
      expect(hostIndicatorClass("A")).toContain("ind-on");
      const disconnects = calls("disconnect_host").length;

      failUpdate("disk full");
      await flush();
      expect(document.querySelector(".dialog-panel")?.textContent).toContain("disk full");
      expect(calls("disconnect_host")).toHaveLength(disconnects);
      expect(calls("connect_host")).toHaveLength(2);
      expect(hostIndicatorClass("A")).toContain("ind-on");
      expect(slots()[0]).toBe("a1");
    });

    it("a failed host without a reconnect series: port changed, one connection with the new port", async () => {
      let attempts = 0;
      await start({
        hosts: [KEY_A],
        connect: () => (++attempts === 1 ? Promise.reject({ code: "other", message: "Something broke." }) : Promise.resolve("ok")),
      });
      await connectFromSidebar("A");
      expect(hostIndicatorClass("A")).toContain("ind-fail");
      expect(hostRow("A").parentElement!.querySelector(".host-quiet")).toBeNull();

      const view = await openEdit("A");
      setField(view, "port", "2222");
      await save();

      expect(calls("connect_host")).toHaveLength(2);
      expect(lastOf(calls("connect_host"))?.[1]).toMatchObject({ spec: { port: 2222 } });
      expect(hostIndicatorClass("A")).toContain("ind-on");
    });

    it("a password typed into the form carries exactly this connection, and if it succeeds the sidebar does not ask", async () => {
      await start({ hosts: [PASSWORD_B], sessions: { "10.0.0.2": ["b1"] } });
      await connectFromSidebar("B");
      const view = await openEdit("B");
      setField(view, "port", "2222");
      setField(view, "password", "new-secret");
      await save();

      expect(lastOf(calls("connect_host"))?.[1]).toMatchObject({ spec: { port: 2222, password: "new-secret" } });
      expect(hostIndicatorClass("B")).toContain("ind-on");
      expect(hostRow("B").parentElement!.querySelector(".host-notice input[name=password]")).toBeNull();
    });

    it("likewise a typed passphrase of the key", async () => {
      await start({ hosts: [KEY_A], workspace: { connected: ["host_a"] } });
      const view = await openEdit("A");
      setField(view, "port", "2222");
      setField(view, "passphrase", "key-pass");
      await save();

      expect(lastOf(calls("connect_host"))?.[1]).toMatchObject({ spec: { port: 2222, passphrase: "key-pass" } });
      expect(hostIndicatorClass("A")).toContain("ind-on");
    });

    it("without a reconnect a typed password lapses: only the name, no connection", async () => {
      await start({ hosts: [PASSWORD_B], sessions: { "10.0.0.2": ["b1"] } });
      await connectFromSidebar("B");
      const before = invokeMock.mock.calls.length;
      const view = await openEdit("B");
      setField(view, "label", "Build VM");
      setField(view, "password", "new-secret");
      await save();

      expect(commandsSince(before)).toEqual(["update_host"]);
      expect(hostIndicatorClass("Build VM")).toContain("ind-on");
    });

    // A tile that stayed reattaches only where its session still exists;
    // otherwise the new list closes it.
    it("a tile whose session no longer exists after the reconnect closes with the new session list", async () => {
      await start({
        hosts: [KEY_A],
        workspace: { connected: ["host_a"], tiles: [{ slot: 0, host_id: "host_a", session: "a1" }] },
        sessions: { "10.0.0.1": ["a1"], "10.0.0.9": ["b1"] },
      });
      expect(slots()[0]).toBe("a1");
      const view = await openEdit("A");
      setField(view, "hostname", "10.0.0.9");
      await save();

      expect(lastOf(calls("connect_host"))?.[1]).toMatchObject({ spec: { hostname: "10.0.0.9" } });
      expect(hostIndicatorClass("A")).toContain("ind-on");
      expect(slots()[0]).toBeUndefined();
      await vi.advanceTimersByTimeAsync(500);
      expect(lastOf(workspaceWrites())?.tiles).toEqual([]);
    });
  });
});

describe("main: sessions of the default socket (standard-socket spec 2026-10-25 §6.2, §6.3, §7)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const names = () =>
    Array.from(document.querySelectorAll("#sidebar .row-session .row-label")).map((el) => el.textContent);
  const lists = () => invokeMock.mock.calls.filter(([command]) => command === "list_sessions").length;
  const failure: SessionListErrorDto = { code: "other", message: "boom", control_generation: 0 };

  async function connect(
    entry: Record<string, unknown>,
    listed: SessionListDto,
    poll: () => StatusPollsDto = () => statusPolls(statusPoll([])),
  ): Promise<void> {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([{ ...hostEntry(), ...entry }]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") return Promise.resolve("r1");
      if (command === "list_sessions") return Promise.resolve(listed);
      if (command === "poll_status") return Promise.resolve(poll());
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    hostActionButton("h1", "Connect").click();
    await flush();
    expandHost("h1");
  }

  it("lists sessions of the same name on both sockets side by side", async () => {
    await connect(
      {},
      sessionList([sessionItem({ display_name: "main", session_id: 1 })], {
        default: socketSessions([sessionItem({ display_name: "main", session_id: 1 })]),
      }),
    );
    expect(names()).toEqual(["main", "main"]);
  });

  it("keeps the own list when the default socket fails", async () => {
    await connect({}, sessionList(["main"], { default: socketSessions([], { error: failure }) }));
    expect(names()).toEqual(["main"]);
    expect(hostIndicatorClass("h1")).toContain("ind-on");
  });

  // And the other way round (standard-socket spec 2026-10-25 §6.2): when the
  // own socket fails, the error path still writes the default socket's list
  // that came with the same answer.
  it("writes the sessions of the default socket even when the own socket fails", async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: (text: string) => { written.push(text); return Promise.resolve(); } },
      configurable: true,
      writable: true,
    });
    try {
      await connect({}, { own: socketSessions([], { error: failure }), default: socketSessions(["tmux-main"]) });
      expect(names()).toEqual(["tmux-main"]);
      const notice = hostRow("h1").parentElement!.querySelector<HTMLElement>(".session-list-notice");
      expect(notice).not.toBeNull();
      // The notice carries the backend's error itself, not the wrapper in
      // which it reaches the error path: sentence and code are kept.
      expect(notice!.querySelector(".host-notice-detail")!.textContent).toBe("boom");
      const button = (label: string) =>
        Array.from(notice!.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === label)!;
      button("Details").click();
      button("Copy diagnostics").click();
      await flush();
      expect(written).toEqual([`${appVersionLine()}\nother\nboom`]);
    } finally {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  // The backend's control generation travels with the own socket's error:
  // an error from another generation is superseded.
  it("drops an error of the own socket from another control generation", async () => {
    await connect({}, {
      own: socketSessions([], { error: { ...failure, control_generation: 3 } }),
      default: socketSessions(["tmux-main"]),
    });
    expect(hostRow("h1").parentElement!.querySelector(".session-list-notice")).toBeNull();
  });

  it("does not ask the default socket when the host's switch is off", async () => {
    await connect({ show_default_socket: false }, sessionList(["main"]));
    expect(invokeMock).toHaveBeenCalledWith("list_sessions", { hostId: "r1" });
    expect(names()).toEqual(["main"]);
  });

  it("mentions the window size once per run when it opens a foreign session that another client has attached", async () => {
    const foreign = (name: string, id: number) => ({
      ...sessionItem({ display_name: name, session_id: id }),
      server_pid: 60,
      server_start_time: 2000,
      window_id: id,
      pane_id: id,
      pane_pid: 100 + id,
      session_attached: 1,
    });
    await connect({}, sessionList([], { default: socketSessions([foreign("main", 1), foreign("other", 2)]) }));
    const hint = "This tmux session is also open elsewhere. While it is open here, tmux sizes its window to this terminal.";
    openViaSidebar("h1", "main");
    await flush();
    expect(globalErrorText()).toContain(hint);
    Array.from(document.querySelectorAll<HTMLButtonElement>(".global-error-banner button"))
      .find((button) => button.textContent === "Dismiss")
      ?.click();
    const banner = () => document.querySelector<HTMLElement>(".global-error-banner")!;
    expect(banner().hidden).toBe(true);
    openViaSidebar("h1", "other");
    await flush();
    // At most once per run.
    expect(banner().hidden).toBe(true);
  });

  it("opens an unbound foreign session by no path", async () => {
    await connect({}, sessionList([], {
      default: socketSessions([
        {
          ...sessionItem({ display_name: "grouped", session_id: 3 }),
          server_pid: null,
          server_start_time: null,
          window_id: null,
          pane_id: null,
          pane_pid: null,
          unverified: "the session shares windows with another session",
        },
      ]),
    }));
    // Through quick open: the sidebar does not let the row be chosen anyway.
    chord("p");
    runQuickOpenOption("grouped");
    await vi.advanceTimersByTimeAsync(200);
    await flush();
    expect(globalErrorText()).toContain("This tmux session cannot be opened here: the session shares windows");
    expect(document.querySelectorAll("#grid .tile")).toHaveLength(0);
    expect(invokeMock.mock.calls.some(([command]) => command === "open_terminal")).toBe(false);
  });

  it("does not count the app's own client as another one for the window size hint", async () => {
    const bound = {
      ...sessionItem({ display_name: "main", session_id: 1 }),
      server_pid: 60,
      server_start_time: 2000,
      window_id: 1,
      pane_id: 1,
      pane_pid: 101,
    };
    let attached = 0;
    invokeMock.mockClear();
    await connect({}, sessionList([], { default: socketSessions([{ ...bound, session_attached: attached }]) }));
    openViaSidebar("h1", "main");
    await flush();
    const hint = "This tmux session is also open elsewhere.";
    expect(globalErrorText()).not.toContain(hint);
    // A list read while the tile is open counts the app's client too.
    attached = 1;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_sessions") {
        return Promise.resolve(sessionList([], { default: socketSessions([{ ...bound, session_attached: attached }]) }));
      }
      if (command === "poll_status") return Promise.resolve(statusPolls(statusPoll([])));
      return Promise.resolve(undefined);
    });
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    document.querySelector<HTMLButtonElement>("#grid .tile .tile-btn[aria-label='Close terminal']")?.click();
    await flush();
    expect(document.querySelectorAll("#grid .tile")).toHaveLength(0);
    openViaSidebar("h1", "main");
    await flush();
    expect(document.querySelectorAll("#grid .tile")).toHaveLength(1);
    expect(globalErrorText()).not.toContain(hint);
  });

  /** The host's rows by socket: those of the default socket are under the
   * heading "tmux sessions". */
  function sessionRows(socket: "app" | "default"): HTMLElement[] {
    const block = hostRow("h1").parentElement as HTMLElement;
    const heading = block.querySelector(".sb-group-label");
    return Array.from(block.querySelectorAll<HTMLElement>(".row-session")).filter((row) => {
      const below = heading !== null && (heading.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      return below === (socket === "default");
    });
  }

  // A new session is always created on the own socket (standard-socket spec
  // 2026-10-25 §6.5). A name that exists only on the default socket is free
  // there.
  it("allows a name for a new session that exists only on the default socket", async () => {
    await connect({}, sessionList(["own"], { default: socketSessions(["main"]) }));
    invokeMock.mockImplementation((command: string, rawArgs?: unknown) => {
      const args = rawArgs as Record<string, unknown> | undefined;
      if (command === "list_directories") return Promise.resolve({ path: (args?.path as string) || "/home/m", entries: [] });
      if (command === "create_session") return Promise.resolve(args?.name);
      if (command === "list_sessions") {
        return Promise.resolve(sessionList(["own", "main"], { default: socketSessions(["main"]) }));
      }
      if (command === "poll_status") return Promise.resolve(statusPolls(statusPoll([])));
      return Promise.resolve(undefined);
    });
    const nameField = () => document.querySelector<HTMLInputElement>(".dialog-body input[name=sessionName]")!;

    // The name of a session on the own socket stays taken.
    hostActionButton("h1", "New session").click();
    await flush();
    nameField().value = "own";
    submitDialogForm();
    await flush();
    expect(document.querySelector(".dialog-body [role=alert]")?.textContent).toContain("A session named 'own' already exists");
    expect(invokeMock.mock.calls.some(([command]) => command === "create_session")).toBe(false);

    // The suggestion still avoids the name on the default socket ...
    nameField().value = "";
    const cwdField = document.querySelector<HTMLInputElement>(".dialog-body input[name=cwd]")!;
    cwdField.value = "/srv/main";
    cwdField.dispatchEvent(new Event("input", { bubbles: true }));
    expect(nameField().value).toBe("main-2");
    cwdField.value = "/home/m";
    cwdField.dispatchEvent(new Event("input", { bubbles: true }));

    // ... but typed, the name is allowed.
    nameField().value = "main";
    submitDialogForm();
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("create_session", { hostId: "r1", cwd: "/home/m", name: "main" });
    expect(sessionRows("app").map((row) => row.querySelector(".row-label")?.textContent)).toEqual(["own", "main"]);
  });

  // The lock after a lost transport names the socket. Without it, the lock
  // would hit the session of the same name on the own socket, which is not
  // open at all, and its row would show "Disconnected".
  it("on a lost terminal connection locks the open session on its socket, not the same-named one on the own socket", async () => {
    const foreign = {
      ...sessionItem({ display_name: "main", session_id: 1 }),
      server_pid: 60,
      server_start_time: 2000,
      window_id: 1,
      pane_id: 1,
      pane_pid: 101,
    };
    await connect({}, sessionList(["main"], { default: socketSessions([foreign]) }));
    sessionRows("default")[0].click();
    await flush();
    expect(document.querySelectorAll("#grid .tile")).toHaveLength(1);
    // The reconnect attempt fails at sign-in: the series ends, and the rows
    // show their channel state again.
    invokeMock.mockImplementation((command: string) => {
      if (command === "begin_connect") return Promise.resolve("r2");
      if (command === "connect_host") return Promise.reject({ code: "auth_rejected", message: "rejected" });
      return Promise.resolve(undefined);
    });

    emitTransportLost("r1");
    await vi.advanceTimersByTimeAsync(3000);
    await flush();

    const word = (row: HTMLElement) => row.querySelector(".row-state-word")?.textContent;
    expect(hostIndicatorClass("h1")).toContain("ind-fail");
    expect(sessionRows("default").map(word)).toEqual(["Disconnected"]);
    expect(sessionRows("app").map(word)).toEqual(["Not open"]);
  });

  it("lists the server that replaced an unsupported one right after a list", async () => {
    let server = { pid: 60, start: 2000 };
    let listed = sessionList(["main"], { default: socketSessions([], { unsupported_version: "3.4" }) });
    await connect({}, listed, () =>
      statusPolls(statusPoll([]), { poll: statusPoll([{ session_id: 7, status: "idle" }], server), error: null }),
    );
    const answers = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command: string) => (command === "list_sessions" ? Promise.resolve(listed) : answers(command)));
    await vi.advanceTimersByTimeAsync(4000);
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    expect(names()).toEqual(["main"]);
    server = { pid: 61, start: 3000 };
    listed = sessionList(["main"], { default: socketSessions(["tmux-main"]) });
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(names()).toEqual(["main", "tmux-main"]);
  });

  // The answer still has the sessions. Written, it would also drop the list
  // that the switch asked for.
  it("drops the default socket's sessions when the switch goes off while a list is running", async () => {
    await connect({}, sessionList(["main"], { default: socketSessions(["tmux-main"]) }));
    expect(names()).toEqual(["main", "tmux-main"]);
    const answers = invokeMock.getMockImplementation()!;
    let listMs = 3000;
    invokeMock.mockImplementation((command: string, args?: unknown) => {
      if (command === "update_host") return Promise.resolve({ ...hostEntry(), show_default_socket: false });
      if (command !== "list_sessions") return answers(command);
      const listed = sessionList(["main"], { default: (args as { includeDefault?: boolean }).includeDefault ? socketSessions(["tmux-main"]) : null });
      const ms = listMs;
      listMs += 3000;
      return new Promise((resolve) => setTimeout(() => resolve(listed), ms));
    });
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    hostMenuItem("h1", "Edit…").click();
    await flush();
    dialogHostFormView().querySelector<HTMLInputElement>("input[name=showDefaultSocket]")!.checked = false;
    submitDialogForm();
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("update_host", expect.anything());
    await vi.advanceTimersByTimeAsync(12000);
    await flush();
    expect(names()).toEqual(["main"]);
  });

  it("with an unsupported server, reloads only when the server changes", async () => {
    let server = { pid: 60, start: 2000 };
    await connect(
      {},
      sessionList(["main"], { default: socketSessions([], { unsupported_version: "3.4" }) }),
      () => statusPolls(statusPoll([]), { poll: statusPoll([{ session_id: 7, status: "idle" }], server), error: null }),
    );
    const listedAtConnect = lists();
    await vi.advanceTimersByTimeAsync(24000);
    await flush();
    expect(lists()).toBe(listedAtConnect);
    server = { pid: 61, start: 3000 };
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(lists()).toBe(listedAtConnect + 1);
    await vi.advanceTimersByTimeAsync(24000);
    await flush();
    expect(lists()).toBe(listedAtConnect + 1);
  });

  // The list of such a server is empty, so only the polls tell that another
  // one runs now.
  it("still lists the server that replaced an unsupported one after a list that failed", async () => {
    let server = { pid: 60, start: 2000 };
    let listed = sessionList(["main"], { default: socketSessions([], { unsupported_version: "3.4" }) });
    await connect({}, listed, () =>
      statusPolls(statusPoll([]), { poll: statusPoll([{ session_id: 7, status: "idle" }], server), error: null }),
    );
    const answers = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command: string) => (command === "list_sessions" ? Promise.resolve(listed) : answers(command)));
    await vi.advanceTimersByTimeAsync(4000);
    server = { pid: 61, start: 3000 };
    listed = sessionList(["main"], { default: socketSessions([], { error: failure }) });
    await vi.advanceTimersByTimeAsync(4000);
    listed = sessionList(["main"], { default: socketSessions(["tmux-main"]) });
    await vi.advanceTimersByTimeAsync(12000);
    await flush();
    expect(names()).toEqual(["main", "tmux-main"]);
  });

  it("reloads the default socket's list on an unknown session, at most every 10 s", async () => {
    let defaultPoll: SocketPollDto = { poll: null, error: failure };
    await connect({}, sessionList(["main"], { default: socketSessions([]) }), () =>
      statusPolls(statusPoll([]), defaultPoll),
    );
    const listedAtConnect = lists();
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    // An error of the default socket alone reloads nothing.
    expect(lists()).toBe(listedAtConnect);
    defaultPoll = { poll: statusPoll([{ session_id: 7, status: "idle" }], { pid: 60, start: 2000 }), error: null };
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(lists()).toBe(listedAtConnect + 1);
    await vi.advanceTimersByTimeAsync(4000);
    await flush();
    expect(lists()).toBe(listedAtConnect + 1);
    await vi.advanceTimersByTimeAsync(8000);
    await flush();
    expect(lists()).toBe(listedAtConnect + 2);
  });
});

// An error nobody caught would otherwise show only in a console nobody has
// open: a rejected promise without `catch`, a throw in a callback, a startup
// that fails after its first `await`. Each of them reaches the user.
describe("main: unexpected errors reach the user", () => {
  const UNEXPECTED = "Something went wrong inside aidevbridge. If the app stops responding, restart it.";
  let written: string[] = [];
  beforeEach(() => {
    written = [];
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: (text: string) => { written.push(text); return Promise.resolve(); } },
      configurable: true,
      writable: true,
    });
  });
  afterEach(() => {
    delete (navigator as { clipboard?: unknown }).clipboard;
  });

  /** The visible banners; there is one banner per run of `main()`. */
  function shownBanners(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>(".global-error-banner")).filter((banner) => !banner.hidden);
  }
  function bannerMessage(): string {
    return shownBanners()[0]?.querySelector("span")?.textContent ?? "";
  }
  function bannerButton(label: string): HTMLButtonElement | undefined {
    return Array.from(shownBanners()[0]?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(
      (button) => button.textContent === label,
    );
  }
  /** An `unhandledrejection` on the window, as the WebView reports it for a
   * rejected promise without `catch`; jsdom never reports it by itself. */
  function rejectUnhandled(reason: unknown): void {
    const event = new Event("unhandledrejection");
    Object.defineProperty(event, "reason", { value: reason });
    window.dispatchEvent(event);
  }
  /** An `error` event on the window. The cases here test the banner itself,
   * and the `windowErrors` guard must not fail on this one event. So exactly
   * the entry this call left behind comes out: an error that reached the
   * window in the same case by another path stays and fails the case. */
  function windowError(source: ErrorEventInit | Event): void {
    const event = source instanceof Event ? source : new ErrorEvent("error", source);
    const before = windowErrors.length;
    window.dispatchEvent(event);
    const index = windowErrors.indexOf(windowErrorValue(event), before);
    if (index === -1) throw new Error("the window error guard did not record the dispatched event");
    windowErrors.splice(index, 1);
  }
  async function startWithHost(): Promise<void> {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      return Promise.resolve(undefined);
    });
    main();
    await flush();
  }

  it("a startup that fails after the first await shows the startup error instead of an empty interface", async () => {
    invokeMock.mockImplementation((command: string) => {
      // No array: `for (const entry of entries)` throws.
      if (command === "list_hosts") return Promise.resolve(null);
      return Promise.resolve(undefined);
    });
    main();
    await flush();

    const box = document.body.querySelector<HTMLElement>("pre[role=alert]");
    expect(box?.textContent).toContain("aidevbridge could not start.");
    expect(box?.textContent).toContain("TypeError");
    // The empty sidebar would have faked a fresh state.
    expect(document.getElementById("sidebar")).toBeNull();
  });

  it("if the startup fails only after the grid is up, the interface stays and the banner reports it", async () => {
    const workspace = Object.defineProperty({}, "layout", {
      enumerable: true,
      get(): never {
        throw new Error("workspace exploded");
      },
    });
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry()]);
      if (command === "ui_settings") return Promise.resolve({ ...uiSettingsDto(), workspace });
      return Promise.resolve(undefined);
    });
    main();
    await flush();

    expect(document.body.querySelector("pre[role=alert]")).toBeNull();
    expect(() => hostRow("h1")).not.toThrow();
    expect(document.querySelector("#grid .tile-grid-view")).not.toBeNull();
    expect(bannerMessage()).toBe(UNEXPECTED);
    bannerButton("Copy details")!.click();
    await flush();
    expect(written[0]).toContain(`${appVersionLine()}\n`);
    expect(written[0]).toContain("workspace exploded");
  });

  it("a rejected promise without catch shows the banner as an alert, with the raw text behind Copy details", async () => {
    await startWithHost();
    expect(shownBanners()).toEqual([]);

    rejectUnhandled({ code: "other", message: "resolver crashed" });

    expect(shownBanners()).toHaveLength(1);
    expect(shownBanners()[0].getAttribute("role")).toBe("alert");
    expect(bannerMessage()).toBe(UNEXPECTED);
    bannerButton("Copy details")!.click();
    await flush();
    expect(written).toEqual([`${appVersionLine()}\n{"code":"other","message":"resolver crashed"}`]);
  });

  it("a throw that reaches the window as an error event shows the same banner", async () => {
    await startWithHost();

    windowError({ message: "Uncaught TypeError: tile is undefined", error: new TypeError("tile is undefined") });

    expect(bannerMessage()).toBe(UNEXPECTED);
    bannerButton("Copy details")!.click();
    await flush();
    expect(written[0]).toContain("TypeError: tile is undefined");
  });

  it("the same error shows once: a repeat does not bring the banner back after Dismiss, another error does", async () => {
    await startWithHost();
    const failure = new Error("poll handler broke");

    rejectUnhandled(failure);
    rejectUnhandled(failure);
    // One banner, not two on top of each other.
    expect(shownBanners()).toHaveLength(1);
    bannerButton("Dismiss")!.click();
    expect(shownBanners()).toEqual([]);

    rejectUnhandled(failure);
    windowError({ message: "Uncaught Error: poll handler broke", error: failure });
    expect(shownBanners()).toEqual([]);

    rejectUnhandled(new Error("something else"));
    expect(bannerMessage()).toBe(UNEXPECTED);
  });

  it("shows at most 20 different errors in a run: the 21st does not bring the banner back after Dismiss", async () => {
    await startWithHost();

    // Each with another raw text, like an error that carries a counter.
    for (let n = 1; n <= 20; n++) {
      rejectUnhandled(new Error(`poll ${n} failed`));
      expect(shownBanners(), `error ${n}`).toHaveLength(1);
      bannerButton("Dismiss")!.click();
      expect(shownBanners(), `error ${n} after Dismiss`).toEqual([]);
    }

    rejectUnhandled(new Error("poll 21 failed"));
    expect(shownBanners()).toEqual([]);
    windowError({ message: "Uncaught Error: poll 22 failed", error: new Error("poll 22 failed") });
    expect(shownBanners()).toEqual([]);
  });

  it("ignores Chromium's ResizeObserver message and 'Script error.' without an error object", async () => {
    await startWithHost();

    windowError({ message: "ResizeObserver loop completed with undelivered notifications." });
    windowError({ message: "ResizeObserver loop limit exceeded" });
    windowError({ message: "Script error." });
    windowError(new Event("error"));

    expect(shownBanners()).toEqual([]);

    // Without an error object, but with a message that says something.
    windowError({ message: "Uncaught SyntaxError: unexpected token" });
    expect(bannerMessage()).toBe(UNEXPECTED);
    bannerButton("Copy details")!.click();
    await flush();
    expect(written).toEqual([`${appVersionLine()}\nUncaught SyntaxError: unexpected token`]);
  });

  it("the listener itself never throws, not even for a value that cannot be described", async () => {
    await startWithHost();
    // Neither `JSON.stringify` nor `String()` gets past this value.
    const hostile = Object.defineProperty(Object.create(null), "toJSON", {
      get(): never {
        throw new Error("no description");
      },
    });

    rejectUnhandled(hostile);

    // A throw in the listener would arrive as an `error` event on the window.
    expect(windowErrors).toEqual([]);
    expect(bannerMessage()).toBe(UNEXPECTED);
    // Without a raw text the button is hidden.
    expect(bannerButton("Copy details")!.hidden).toBe(true);
  });

  it("after the teardown no listener is left on the window, and the next run reports each error once", async () => {
    await startWithHost();
    stopSessionStatusPoll();
    rejectUnhandled(new Error("after teardown"));
    windowError({ message: "Uncaught Error: after teardown", error: new Error("after teardown") });
    expect(shownBanners()).toEqual([]);

    main();
    await flush();
    rejectUnhandled(new Error("in the second run"));

    expect(shownBanners()).toHaveLength(1);
    expect(bannerMessage()).toBe(UNEXPECTED);
  });

  describe("the windowError helper", () => {
    it("takes only its own event out of the guard: an error that reached the window before stays", async () => {
      await startWithHost();
      const earlier = new Error("reached the window on its own");
      window.dispatchEvent(new ErrorEvent("error", { message: "Uncaught Error: reached the window on its own", error: earlier }));

      windowError({ message: "Uncaught Error: dispatched by the case", error: new Error("dispatched by the case") });

      // `afterEach` would fail the case on this entry; here it is checked and
      // taken out.
      const left = windowErrors.splice(0);
      expect(left).toHaveLength(1);
      expect(left[0]).toBe(earlier);
    });

    it("fails when the guard has not recorded its event, instead of removing another entry", async () => {
      await startWithHost();
      const earlier = new Error("reached the window on its own");
      window.dispatchEvent(new ErrorEvent("error", { message: "Uncaught Error: reached the window on its own", error: earlier }));

      // No `error` event: the guard does not see it.
      expect(() => windowError(new Event("not-an-error"))).toThrow("did not record the dispatched event");

      const left = windowErrors.splice(0);
      expect(left).toHaveLength(1);
      expect(left[0]).toBe(earlier);
    });
  });
});

// Connected, failed, connection lost: the sidebar only shows these (its
// notice is not an alert). The polite live region outside #app announces
// them, once per transition, not per poll or redraw.
describe("main: connection outcomes are announced", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // No jitter: the reconnect series tries after 2, 5 and 15 s.
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const NETWORK = { code: "host_unreachable", message: "The host 10.0.0.1 is unreachable." };

  /** The live region of `main()`: a direct child of <body>. */
  function liveRegion(): HTMLElement {
    const region = Array.from(document.body.children).find((el) => el.matches('.ab-visually-hidden[aria-live="polite"]'));
    if (!region) throw new Error("no live region");
    return region as HTMLElement;
  }
  /** Empties the region by hand: whatever is in it afterwards was announced anew. */
  function forgetAnnouncement(): void {
    liveRegion().textContent = "";
  }

  /** Starts with one stored host "h1"; `connect(n)` answers the n-th
   * `connect_host`, and `begin_connect` gives r1, r2, ... */
  async function startWith(entry: Partial<HostEntryLike>, connect: (attempt: number) => Promise<unknown>): Promise<void> {
    let reservations = 0;
    let connects = 0;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry(entry)]);
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve(`r${++reservations}`);
      if (command === "connect_host") return connect(++connects);
      if (command === "list_sessions") return Promise.resolve(sessionList(["s1"]));
      if (command === "poll_status") return Promise.resolve(statusPolls(incompletePoll()));
      return Promise.resolve(undefined);
    });
    main();
    await flush();
  }

  interface PendingConnect {
    resolve: (value: unknown) => void;
    reject: (error: unknown) => void;
  }

  /** Starts with two stored hosts, "h1" (10.0.0.1) and "h2" (10.0.0.2).
   * Each `connect_host` stays open until the case settles it through the
   * map: the key is the hostname, and the latest attempt counts. So two
   * outcomes can land in the same pass. */
  async function startWithTwoHosts(): Promise<Map<string, PendingConnect>> {
    const connects = new Map<string, PendingConnect>();
    let reservations = 0;
    invokeMock.mockImplementation((command: string, rawArgs?: unknown) => {
      if (command === "list_hosts") {
        return Promise.resolve([hostEntry(), hostEntry({ id: "s2", label: "h2", hostname: "10.0.0.2" })]);
      }
      if (command === "list_ssh_keys") return Promise.resolve([]);
      if (command === "begin_connect") return Promise.resolve(`r${++reservations}`);
      if (command === "connect_host") {
        const { hostname } = (rawArgs as { spec: { hostname: string } }).spec;
        return new Promise((resolve, reject) => { connects.set(hostname, { resolve, reject }); });
      }
      if (command === "list_sessions") return Promise.resolve(sessionList(["s1"]));
      if (command === "poll_status") return Promise.resolve(statusPolls(incompletePoll()));
      return Promise.resolve(undefined);
    });
    main();
    await flush();
    return connects;
  }

  it("announces a successful connection once: neither a poll nor a redraw repeats it", async () => {
    await startWith({}, () => Promise.resolve("ok"));
    // A loaded host is disconnected; that is no transition.
    expect(liveRegion().textContent).toBe("");

    hostActionButton("h1", "Connect").click();
    await flush();
    expect(liveRegion().textContent).toBe("Connected to h1.");
    expect(document.getElementById("app")!.contains(liveRegion())).toBe(false);

    forgetAnnouncement();
    await vi.advanceTimersByTimeAsync(6000);
    expandHost("h1");
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    expect(invokeMock.mock.calls.filter(([command]) => command === "poll_status").length).toBeGreaterThan(1);
    expect(liveRegion().textContent).toBe("");
  });

  it("announces a failed connection with the host and the backend's sentence, once per attempt", async () => {
    await startWith({}, (attempt) => Promise.reject(attempt < 3 ? NETWORK : { code: "other", message: "resolver crashed" }));

    hostActionButton("h1", "Connect").click();
    await flush();
    expect(liveRegion().textContent).toBe(`Connection to h1 failed. ${NETWORK.message}`);

    // The same error again is a new transition.
    forgetAnnouncement();
    hostRetryButton("h1").click();
    await flush();
    expect(liveRegion().textContent).toBe(`Connection to h1 failed. ${NETWORK.message}`);

    // An `other` error, with a raw message instead of a prepared sentence, gets the same frame.
    hostRetryButton("h1").click();
    await flush();
    expect(liveRegion().textContent).toBe("Connection to h1 failed. resolver crashed");
  });

  it("without a message from the backend the sentence names the host, with no trailing space", async () => {
    await startWith({}, () => Promise.reject({ code: "other", message: "" }));

    hostActionButton("h1", "Connect").click();
    await flush();

    expect(hostIndicatorClass("h1")).toContain("ind-fail");
    expect(liveRegion().textContent).toBe("Connection to h1 failed.");
  });

  // The region is not tied to the host row, and the backend's sentence does
  // not name the host: without the name it would be there twice, and nobody
  // would know which host is meant.
  it("when two hosts fail in the same pass, the announcement names each one", async () => {
    const unreachable = { code: "host_unreachable", message: "Host not reachable. Check hostname, port and network." };
    const connects = await startWithTwoHosts();
    hostActionButton("h1", "Connect").click();
    hostActionButton("h2", "Connect").click();
    await flush();

    connects.get("10.0.0.1")!.reject(unreachable);
    connects.get("10.0.0.2")!.reject(unreachable);
    await flush();

    expect(hostIndicatorClass("h1")).toContain("ind-fail");
    expect(hostIndicatorClass("h2")).toContain("ind-fail");
    expect(liveRegion().textContent).toBe(
      `Connection to h1 failed. ${unreachable.message} Connection to h2 failed. ${unreachable.message}`,
    );
  });

  it("a failed host is announced once: neither a redraw nor another host's change or poll repeats it", async () => {
    const connects = await startWithTwoHosts();
    hostActionButton("h1", "Connect").click();
    await flush();
    connects.get("10.0.0.1")!.reject(NETWORK);
    await flush();
    expect(liveRegion().textContent).toBe(`Connection to h1 failed. ${NETWORK.message}`);

    // Expanding notifies, but changes nothing in the host's state.
    forgetAnnouncement();
    expandHost("h1");
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-fail");
    expect(liveRegion().textContent).toBe("");

    // The other host connects: only it is announced.
    hostActionButton("h2", "Connect").click();
    await flush();
    connects.get("10.0.0.2")!.resolve("ok");
    await flush();
    expect(liveRegion().textContent).toBe("Connected to h2.");

    forgetAnnouncement();
    const pollsBefore = invokeMock.mock.calls.filter(([command]) => command === "poll_status").length;
    await vi.advanceTimersByTimeAsync(6000);
    await flush();
    expect(invokeMock.mock.calls.filter(([command]) => command === "poll_status").length).toBeGreaterThan(pollsBefore);
    expect(hostIndicatorClass("h1")).toContain("ind-fail");
    expect(liveRegion().textContent).toBe("");
  });

  it("announces the lost connection with the reconnect series, not the attempts in between, and at the end the new connection", async () => {
    await startWith({ auth_kind: "key", key_path: "C:/keys/id_ed25519" }, (attempt) =>
      attempt === 1 || attempt === 4 ? Promise.resolve("ok") : Promise.reject(NETWORK),
    );
    hostActionButton("h1", "Connect").click();
    await flush();

    emitTransportLost("r1");
    await flush();
    expect(liveRegion().textContent).toBe("Connection to h1 lost. Reconnecting…");

    forgetAnnouncement();
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(invokeMock.mock.calls.filter(([command]) => command === "connect_host")).toHaveLength(3);
    expect(liveRegion().textContent).toBe("");

    await vi.advanceTimersByTimeAsync(15000);
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(liveRegion().textContent).toBe("Connected to h1.");
  });

  it("when the reconnect series ends without a connection, it announces the host and the reason", async () => {
    const rejected = { code: "auth_rejected", message: "The host rejected the key." };
    await startWith({ auth_kind: "key", key_path: "C:/keys/id_ed25519" }, (attempt) =>
      attempt === 1 ? Promise.resolve("ok") : Promise.reject(rejected),
    );
    hostActionButton("h1", "Connect").click();
    await flush();
    emitTransportLost("r1");
    await flush();
    forgetAnnouncement();

    await vi.advanceTimersByTimeAsync(2000);
    await flush();

    expect(hostIndicatorClass("h1")).toContain("ind-fail");
    expect(liveRegion().textContent).toBe(`Connection to h1 failed. ${rejected.message}`);
  });

  it("a host that does not reconnect by itself announces the loss with the next step", async () => {
    await startWith({ auth_kind: "password" }, () => Promise.resolve("ok"));
    await connectFromSidebar("h1");
    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(liveRegion().textContent).toBe("Connected to h1.");

    emitTransportLost("r1");
    await flush();

    expect(liveRegion().textContent).toBe("Connection to h1 lost. Reconnect to continue.");
  });

  it("a missing password is announced, a disconnect by the user is not", async () => {
    await startWith({ auth_kind: "password" }, () => Promise.resolve("ok"));
    hostActionButton("h1", "Connect").click();
    await flush();
    expect(liveRegion().textContent).toBe("Connection to h1 failed. Password required. Enter it below and retry.");

    const password = hostRow("h1").parentElement!.querySelector<HTMLInputElement>(".host-notice input[name=password]")!;
    password.value = "host-password";
    hostRetryButton("h1").click();
    await flush();
    expect(liveRegion().textContent).toBe("Connected to h1.");

    forgetAnnouncement();
    hostActionButton("h1", "Disconnect").click();
    await flush();
    expect(hostIndicatorClass("h1")).toContain("ind-off");
    expect(liveRegion().textContent).toBe("");
  });

  // `connectHost` announces the sentence of an expired host key prompt itself
  // (see "... and announces it once" further up), with the host
  // in front like any failed connection; the comparison of host states does
  // not write the same sentence into the region a second time.
  it("writes the sentence of an expired host key prompt into the region exactly once", async () => {
    const expired = "The host key wasn't confirmed in time, so aidevbridge didn't connect.";
    let failConnect!: (error: unknown) => void;
    await startWith({}, () => new Promise((_, reject) => { failConnect = reject; }));
    hostActionButton("h1", "Connect").click();
    await flush();
    const request = hostKeyRequest({ host: "10.0.0.1", port: 22 });
    emitHostKeyRequest(request);
    await flush();
    let writes = 0;
    const observer = new MutationObserver((records) => { writes += records.length; });
    observer.observe(liveRegion(), { childList: true });

    listeners.get("hostkey://request-closed")?.({
      payload: { request_id: request.request_id, expires_at_unix_ms: request.expires_at_unix_ms, reason: "expired" },
    });
    failConnect({ code: "connect_timeout", message: expired });
    await flush();
    observer.disconnect();

    expect(liveRegion().textContent).toBe(`Connection to h1 failed. ${expired}`);
    expect(writes).toBe(1);
  });

  it("also announces the connection that the startup restores", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_hosts") return Promise.resolve([hostEntry({ auth_kind: "key", key_path: "C:/keys/id_ed25519" })]);
      if (command === "ui_settings") {
        return Promise.resolve(uiSettingsDto({
          workspace: { layout: 1, tiles_version: 2, sidebar_collapsed: false, expanded: [], connected: ["s1"], tiles: [], dirs: {} },
        }));
      }
      if (command === "begin_connect") return Promise.resolve("r1");
      if (command === "connect_host") return Promise.resolve("ok");
      if (command === "list_sessions") return Promise.resolve(sessionList([]));
      if (command === "poll_status") return Promise.resolve(statusPolls(incompletePoll()));
      return Promise.resolve(undefined);
    });
    main();
    await flush();

    expect(hostIndicatorClass("h1")).toContain("ind-on");
    expect(liveRegion().textContent).toBe("Connected to h1.");
  });

  it("if the user takes over with Connect during the reconnect series, no failure is announced, only the outcome of the user's attempt", async () => {
    await startWith({ auth_kind: "key", key_path: "C:/keys/id_ed25519" }, (attempt) =>
      attempt === 2 ? Promise.reject(NETWORK) : Promise.resolve("ok"),
    );
    hostActionButton("h1", "Connect").click();
    await flush();
    emitTransportLost("r1");
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    // The series' first attempt has failed; it waits for the second.
    forgetAnnouncement();

    hostActionButton("h1", "Connect").click();
    await flush();

    expect(liveRegion().textContent).toBe("Connected to h1.");
  });
});
