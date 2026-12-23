// Tests for `grid.ts`, above all for the three points at the top of that
// file, which can be checked without a real WebView:
//   1. A terminal that stays visible is NOT mounted again.
//   2. A hidden tile (another one is maximized) keeps its `TerminalHandle`
//      and does not measure (`setHidden`); restoring mounts and disposes
//      nothing (grid spec 2026-10-19 §8.1).
//   3. EVERY layout change goes through the same debounced refit path.
// Also: maximizing does not change which session is in which tile.
// The geometry itself is computed by `tile-layout.ts` with plain numbers
// (tested there); here `stubGridSize` gives the grid area fixed dimensions,
// because jsdom always returns 0 for `clientWidth` and `clientHeight`.
//
// `../terminal` is mocked completely (the same technique as
// `terminal.test.ts` uses for `@xterm/xterm` and the Tauri API): `grid.ts`
// imports only `mountTerminal` and types from there, so xterm.js appears
// nowhere in this file. The mocked `refit()` copies the 300 ms debounce of
// `terminal.ts` (`RESIZE_DEBOUNCE_MS`). NOT because `grid.ts` needed a
// debounce of its own (point 3 asks for the opposite: EXACTLY ONE path, and
// it lives in `terminal.ts`), but so that the refit tests check the real
// wiring: `grid.refit()` calls `handle.refit()` on every visible tile without
// throttling, and the calls are bundled in the mock, as in `terminal.ts`, not
// in `grid.ts`.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  return {
    mountTerminalSpy: vi.fn(),
    disposeSpy: vi.fn(),
    /** Called with the session name, so that a test can say WHICH tile
     * measured, not only how many. */
    fitSpy: vi.fn(),
    /** Called with the session name and the value, so that a test can check
     * which tile the grid hides and shows again (grid spec 2026-10-19
     * §8.1). */
    setHiddenSpy: vi.fn(),
    /** Called with the session name, not bare: a mere count could not say
     * WHICH tile got the focus, and that is exactly the promise that §7.5
     * of the design system makes. */
    focusSpy: vi.fn(),
    /** Called with the theme, so that the passing on
     * (`GridHandle.applyTerminalTheme` -> `TerminalHandle.setTheme`) can be
     * checked, not only the number of calls. */
    setThemeSpy: vi.fn(),
    /** Called with the session name and the size, so that a test can check
     * that EVERY mounted tile gets the font size (UX spec §6.7). */
    setFontSizeSpy: vi.fn(),
    /** The font size in `terminal-prefs` at the moment of each mount: the
     * real `mountTerminal` reads exactly that when it builds the terminal. */
    fontSizeAtMount: [] as number[],
    /** Per mount (in order) the lock last set through `setInputLocked`;
     * `false` while the grid has set nothing. */
    inputLockedByMount: [] as boolean[],
    /** Does `focus()` really move the document focus into the tile, as xterm
     * focuses its helper text field? Only for the tests in which this
     * document focus is the question (the focus after a close, grid spec
     * 2026-10-19 §5.5). Otherwise the mock stays silent, as the other tests
     * expect. */
    focusMovesDom: false,
    /** Sessions whose terminal reports while it is built that it waits for a
     * slot (`onQueued(true)` before `mountTerminal` returns), as the real one
     * does when its host's queue is full (grid spec 2026-10-19 §8.1). The
     * test grants the slot itself, through the recorded options
     * (`onQueued(false)`). */
    queuedSessions: new Set<string>(),
    /** Runs in `dispose()` of every mocked terminal, before `disposeSpy`,
     * with the name of its session. The real `dispose()` of a terminal that
     * has not sent `open_terminal` yet frees its slot in the queue first, and
     * the queue hands it on synchronously to a waiting one
     * (`onQueued(false)`), so in the middle of the grid's redraw (grid spec
     * 2026-10-19 §8.1). The test decides who gets it: it calls the recorded
     * options of the waiting one. */
    onDispose: null as ((session: string) => void) | null,
  };
});

vi.mock("../terminal", async () => {
  const prefs = await import("../terminal-prefs");
  return {
    mountTerminal: (...args: unknown[]) => {
      hoisted.mountTerminalSpy(...args);
      hoisted.fontSizeAtMount.push(prefs.terminalPrefs().fontSize);
      const mountIndex = hoisted.inputLockedByMount.length;
      hoisted.inputLockedByMount.push(false);
      let refitTimer: ReturnType<typeof setTimeout> | undefined;
      const sessionName = args[2] as string;
      if (hoisted.queuedSessions.has(sessionName)) {
        (args[4] as { onQueued?: (queued: boolean) => void } | undefined)?.onQueued?.(true);
      }
      return {
        setInputLocked: (locked: boolean) => {
          hoisted.inputLockedByMount[mountIndex] = locked;
        },
        dispose: () => {
          hoisted.onDispose?.(sessionName);
          hoisted.disposeSpy();
        },
        focus: () => {
          hoisted.focusSpy(sessionName);
          if (!hoisted.focusMovesDom) return;
          const container = args[0] as HTMLElement;
          let helper = container.querySelector("textarea");
          if (!helper) {
            helper = document.createElement("textarea");
            container.appendChild(helper);
          }
          helper.focus();
        },
        // A copy of `scheduleRefit` in `terminal.ts` (300 ms, the last call
        // wins); see the comment at the top.
        refit: () => {
          clearTimeout(refitTimer);
          refitTimer = setTimeout(() => {
            hoisted.fitSpy(sessionName);
          }, 300);
        },
        // On purpose without effect on `refit` above: if the grid measures a
        // hidden tile, `fitSpy` is to show it rather than swallow it.
        setHidden: (hidden: boolean) => {
          hoisted.setHiddenSpy(sessionName, hidden);
        },
        setTheme: (theme: string) => {
          hoisted.setThemeSpy(theme);
        },
        setFontSize: (size: number) => {
          hoisted.setFontSizeSpy(sessionName, size);
        },
      };
    },
  };
});

import en from "../i18n/en.json";
import { AppState, type Host } from "../state/app-state";
import { MAX_TILES_PER_HOST } from "../state/tile-assignment";
import { createWorkspaceSync, type WorkspaceSync } from "../state/workspace";
import { DEFAULT_KEYMAP } from "../keymap";
import { DEFAULT_TERMINAL_PREFS, setTerminalPrefs, terminalPrefs } from "../terminal-prefs";
import { NARROW_TILE_WIDTH, OPEN_ERROR_DELAY_MS, isCapacityError, mountGrid, type GridHandle, type GridOptions } from "./grid";
import type { TerminalError } from "../terminal";
import type { OpenQueue } from "../terminal-open-queue";

/** `runtimeId` is set ON PURPOSE and differs from `id`: without a runtime ID
 * `reconcile` mounts nothing at all (see there), and every mount count in
 * this file would come to nothing. A value DIFFERENT from `id`, because the
 * two ID spaces never coincide in the app: a fixture in which they did could
 * not show a mix-up. The optional third parameter names the runtime ID
 * itself, or `null` for a host without a connection. */
function makeHost(id: string, label: string, runtimeId: string | null = `r-${id}`): Host {
  return {
    id,
    runtimeId,
    label,
    hostname: `${id}.example`,
    user: "root",
    port: 22,
    keyPath: null,
    authKind: "agent",
    state: "connected",
    error: null,
    sessions: [],
    expanded: true,
    lastCwd: "/tmp",
  };
}

const activeHandles: GridHandle[] = [];
function mount(el: HTMLElement, state: AppState, opts?: Partial<GridOptions>): GridHandle {
  const handle = mountGrid(el, state, {
    onTerminalError: vi.fn(),
    onCloseTerminal: vi.fn(),
    onReconnectHost: vi.fn(),
    onNewSession: vi.fn(),
    onConnectionLost: vi.fn(),
    onTerminalOpenFailed: vi.fn(),
    onTerminalCapacity: vi.fn(),
    ...opts,
  });
  activeHandles.push(handle);
  return handle;
}

/** The tiles in display order. The DOM order follows creation, not display
 * (grid spec 2026-10-19 §4.3). */
function tilesByPosition(el: HTMLElement): HTMLElement[] {
  return Array.from(el.querySelectorAll<HTMLElement>(".tile")).sort(
    (a, b) => Number(a.dataset.position) - Number(b.dataset.position),
  );
}

/** jsdom measures nothing; `clientWidth` is always 0 there. Here the grid
 * area gets fixed dimensions, and everything else stays 0. `afterEach` takes
 * the two properties away again; then those of `Element` apply again. */
function stubGridSize(width: number, height: number): void {
  for (const [name, value] of [
    ["clientWidth", width],
    ["clientHeight", height],
  ] as const) {
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains("grid") ? value : 0;
      },
    });
  }
}

/** One connected host, each session in a tile of its own. */
function stateWithTiles(names: string[]): AppState {
  const state = new AppState();
  state.upsertHost(makeHost("h1", "vm-1"));
  state.setSessions("h1", names);
  for (const name of names) state.openSession("h1", name);
  return state;
}

beforeEach(() => {
  hoisted.mountTerminalSpy.mockReset();
  hoisted.disposeSpy.mockReset();
  hoisted.fitSpy.mockReset();
  hoisted.setHiddenSpy.mockReset();
  hoisted.focusSpy.mockReset();
  hoisted.setThemeSpy.mockReset();
  hoisted.setFontSizeSpy.mockReset();
  hoisted.fontSizeAtMount.length = 0;
  hoisted.inputLockedByMount.length = 0;
  hoisted.focusMovesDom = false;
  hoisted.queuedSessions.clear();
  hoisted.onDispose = null;
  setTerminalPrefs({ ...DEFAULT_TERMINAL_PREFS });
});

afterEach(() => {
  activeHandles.splice(0).forEach((h) => h.dispose());
  Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
  Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
});

describe("mountGrid: no remount (point 1)", () => {
  it("another tile does not mount the first one again (grid spec 2026-10-19 §4.3)", () => {
    const state = stateWithTiles(["s1"]);
    mount(document.createElement("div"), state);
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(1);
    state.setSessions("h1", ["s1", "s2"]);
    state.openSession("h1", "s2");
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);
    expect(hoisted.disposeSpy).not.toHaveBeenCalled();
  });

  it("closing a tile disposes only its terminal", () => {
    const state = stateWithTiles(["s1", "s2", "s3"]);
    mount(document.createElement("div"), state);
    state.closeTile(state.tiles[1].id);
    expect(hoisted.disposeSpy).toHaveBeenCalledTimes(1);
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(3);
  });
});

// The key alone does not say whether the tile still runs on the connection
// that opened it. After a loss and another "Connect" the session is the
// same, but the PTY channel under it died with the old transport. Without
// the second comparison the tile would look healthy (title and host shown,
// and the new connection lifts the lock, so no lock strip) and still swallow
// every keystroke.
describe("mountGrid: the tile mounts again when the connection is another one", () => {
  it("disposes the old handle and mounts again when the same session key comes with a NEW runtime ID", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1", "r1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");

    mount(document.createElement("div"), state);
    // Precondition: the first handle really runs on "r1". Without it, the
    // comparison below could pass even if `mountTerminal` had never got the
    // runtime ID.
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(1);
    expect(hoisted.mountTerminalSpy.mock.calls[0][1]).toBe("r1");

    // The reconnect case: `begin_connect` hands out a FRESH runtime ID
    // (`next_host_id`, an atomic counter), while the session key "h1/s1"
    // stays literally the same.
    state.setRuntimeId("h1", "r2");

    expect(hoisted.disposeSpy).toHaveBeenCalledTimes(1);
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);
    expect(hoisted.mountTerminalSpy.mock.calls[1][1]).toBe("r2");
  });

  it("does NOT mount again when two reconciles in a row see the same runtime ID", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1", "r1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");

    mount(document.createElement("div"), state);
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(1);

    // TWO more reconciles, with the realistic trigger: a session list that
    // arrives in the background and changes nothing. With only ONE reconcile
    // this check proves nothing: an implementation that mounts again on
    // every notification also mounts exactly once on a single redraw, and
    // the observation cannot tell the two apart.
    state.setSessions("h1", ["s1"]);
    state.setSessions("h1", ["s1"]);

    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(1);
    expect(hoisted.disposeSpy).not.toHaveBeenCalled();
  });

  it("mounts nothing while the host has no runtime ID", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1", null));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");

    mount(document.createElement("div"), state);

    // Without a live connection `open_terminal` would fail for sure; a tile
    // with a handle on a connection that does not exist is just the state
    // that the mount condition in `reconcile` rules out.
    expect(hoisted.mountTerminalSpy).not.toHaveBeenCalled();
  });
});

// Design system §7.5 promises that when a chosen session is visible as a
// tile, the keyboard focus follows it there. The view supplies the tool for
// that; WHEN it is used is up to `main.ts` (see there and the doc comment on
// `GridHandle.focusActiveTile`).
describe("mountGrid: focusActiveTile", () => {
  it("puts the focus into the terminal of EXACTLY the focused tile", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1", "s2"]);
    state.openSession("h1", "s1"); // tile 0
    state.openSession("h1", "s2"); // tile 1, and so the focused one

    const grid = mount(document.createElement("div"), state);
    // Precondition: mounting alone focuses NOTHING; the wish for the focus
    // travels with the action, not with the state.
    expect(hoisted.focusSpy).not.toHaveBeenCalled();

    grid.focusActiveTile();

    expect(hoisted.focusSpy).toHaveBeenCalledTimes(1);
    expect(hoisted.focusSpy).toHaveBeenCalledWith("s2");
  });

  // A statement about BEHAVIOUR only, not about a mechanism: the `null` guard
  // in `focusActiveTile` is there for TypeScript (`includes` and `views.get`
  // take no `null`), and at runtime the visibility check after it would stop
  // the call anyway. So the test cannot pin the guard and does not claim to;
  // this is written out so that nobody takes it for a check it is not.
  it("does nothing when no tile is focused at all", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);

    const grid = mount(document.createElement("div"), state);
    // `focusedTile` starts as `null` (`app-state.ts`); without this
    // precondition the test would miss its own point.
    expect(state.focusedTile).toBeNull();

    grid.focusActiveTile();

    expect(hoisted.focusSpy).not.toHaveBeenCalled();
  });

  it("puts the focus into the freshly mounted terminal after 'Reconnect' in the lock strip", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");
    const el = document.createElement("div");
    mount(el, state);
    state.lockInput("h1", "s1");
    hoisted.focusSpy.mockClear();

    // Precondition: the lock strip is really there; without it the test
    // would click on nothing and silently pass.
    const reconnect = el.querySelector<HTMLButtonElement>(".tile-lock-reconnect");
    if (!reconnect) throw new Error("lock strip has no reconnect button");
    reconnect.click();

    // The same user action as any other choice of a session, so the same
    // path for the focus (design system §7.5). This button does not go
    // through `openSessionByUser` in `main.ts`, so it needs that path itself.
    expect(hoisted.focusSpy).toHaveBeenCalledWith("s1");
  });

  it("focuses nothing after the grid is disposed", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");

    const grid = mount(document.createElement("div"), state);
    grid.dispose();
    hoisted.focusSpy.mockClear();

    // A disposed view must not touch the focus any more: its terminals are
    // disposed and its DOM is cleared, so a `focus()` would reach into
    // nothing.
    grid.focusActiveTile();

    expect(hoisted.focusSpy).not.toHaveBeenCalled();
  });

  // A hidden tile keeps its terminal (grid spec 2026-10-19 §8.1). That the
  // maximized tile is the focused one is ensured only by the user's paths;
  // `AppState` does not enforce it.
  it("focuses no hidden tile, even if it has the focus in AppState", () => {
    const state = stateWithTiles(["s1", "s2"]);
    const grid = mount(document.createElement("div"), state);
    // s2 has the focus (opened last); s1 is maximized.
    state.toggleMaximize(state.tiles[0].id);
    expect(state.focusedTile).toBe(state.tiles[1].id);

    grid.focusActiveTile();

    expect(hoisted.focusSpy).not.toHaveBeenCalled();
  });
});

describe("mountGrid: hidden tiles keep their terminal (point 2, grid spec 2026-10-19 §8.1)", () => {
  it("maximizing and restoring with three tiles mounts and disposes nothing; on restore each tile refits exactly once", () => {
    vi.useFakeTimers();
    try {
      const state = stateWithTiles(["s1", "s2", "s3"]);
      mount(document.createElement("div"), state);
      vi.advanceTimersByTime(300);
      hoisted.fitSpy.mockClear();
      hoisted.setHiddenSpy.mockClear();

      state.toggleMaximize(state.tiles[0].id);
      expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(3);
      expect(hoisted.disposeSpy).not.toHaveBeenCalled();
      // The two others are hidden and do not measure; only the maximized one
      // refits.
      expect(hoisted.setHiddenSpy).toHaveBeenCalledWith("s2", true);
      expect(hoisted.setHiddenSpy).toHaveBeenCalledWith("s3", true);
      expect(hoisted.setHiddenSpy).not.toHaveBeenCalledWith("s1", true);
      vi.advanceTimersByTime(300);
      expect(hoisted.fitSpy.mock.calls).toEqual([["s1"]]);

      hoisted.fitSpy.mockClear();
      hoisted.setHiddenSpy.mockClear();
      state.toggleMaximize(state.tiles[0].id);
      expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(3);
      expect(hoisted.disposeSpy).not.toHaveBeenCalled();
      expect(hoisted.setHiddenSpy).toHaveBeenCalledWith("s2", false);
      expect(hoisted.setHiddenSpy).toHaveBeenCalledWith("s3", false);
      expect(hoisted.setHiddenSpy).not.toHaveBeenCalledWith(expect.anything(), true);
      vi.advanceTimersByTime(300);
      // Every tile changes its size (the maximized one shrinks, the two others
      // come back), and each refits exactly once. `terminal.ts` sends a
      // `resize_terminal` only when the columns or rows change.
      expect(hoisted.fitSpy.mock.calls.map(([name]) => name).sort()).toEqual(["s1", "s2", "s3"]);
    } finally {
      vi.useRealTimers();
    }
  });

  // As `hostListed` does at startup: the tiles of a host that connects later
  // come through `restoreTiles`, and that does not end a maximize.
  it("a tile added while another is maximized waits without a terminal and mounts with its final geometry on restore (grid spec 2026-10-19 §4.5)", () => {
    vi.useFakeTimers();
    try {
      stubGridSize(1662, 997);
      const state = stateWithTiles(["s1", "s2"]);
      state.upsertHost(makeHost("h2", "vm-2"));
      state.setSessions("h2", ["t1"]);
      const geometry = (tile: HTMLElement) =>
        `${tile.style.left} ${tile.style.top} ${tile.style.width} ${tile.style.height}`;
      const atMount = new Map<string, string>();
      hoisted.mountTerminalSpy.mockImplementation((container: HTMLElement, _runtimeId: string, name: string) => {
        atMount.set(name, geometry(container.closest<HTMLElement>(".tile")!));
      });
      const el = document.createElement("div");
      mount(el, state);
      state.toggleMaximize(state.tiles[0].id);

      state.restoreTiles([{ hostId: "h2", name: "t1" }], () => state.tiles.length);

      expect(state.maximizedTile).toBe(state.tiles[0].id);
      expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/s1", "h1/s2", "h2/t1"]);
      expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(300);
      hoisted.fitSpy.mockClear();

      state.toggleMaximize(state.tiles[0].id);

      expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(3);
      // 3 tiles on 1662 x 997: the third is alone in the second row.
      expect(atMount.get("t1")).toBe("0px 503px 1662px 494px");
      expect(atMount.get("t1")).toBe(geometry(tilesByPosition(el)[2]));
      vi.advanceTimersByTime(300);
      // The two others refit, the freshly mounted one does not.
      expect(hoisted.fitSpy.mock.calls.map(([name]) => name).sort()).toEqual(["s1", "s2"]);
    } finally {
      vi.useRealTimers();
    }
  });

  // Say, waking from standby while a tile is maximized.
  it("a hidden tile whose channel is lost to a new connection waits without a lock and mounts only on restore", () => {
    const state = stateWithTiles(["s1", "s2"]);
    mount(document.createElement("div"), state);
    state.toggleMaximize(state.tiles[0].id);

    // As `main.ts` reconnects the host (UX spec §5.4): the new runtime ID
    // arrives while the host is still "connecting", and both old channels go.
    state.setHostState("h1", "connecting");
    state.setRuntimeId("h1", "r-h1-new");
    expect(hoisted.disposeSpy).toHaveBeenCalledTimes(2);
    // The visible one cannot mount right now and so carries the lock (see
    // `canMount` in `reconcile`); the hidden one waits without it.
    expect(state.hosts[0].sessions.map((session) => session.inputLocked)).toEqual([true, false]);

    state.setHostState("h1", "connected");
    expect(hoisted.mountTerminalSpy.mock.calls.map((call) => call[2])).toEqual(["s1", "s2", "s1"]);
    expect(state.hosts[0].sessions.map((session) => session.inputLocked)).toEqual([false, false]);

    state.toggleMaximize(state.tiles[0].id);
    expect(hoisted.mountTerminalSpy.mock.calls.map((call) => call[2])).toEqual(["s1", "s2", "s1", "s2"]);
    expect(hoisted.mountTerminalSpy.mock.calls[3][1]).toBe("r-h1-new");
  });

  // Otherwise a hidden tile would come back with the old font (UX spec
  // §6.7). It measures only once it is visible again (`setHidden`,
  // `terminal.ts`).
  it("a new font size reaches the hidden tiles as well", () => {
    const state = stateWithTiles(["s1", "s2"]);
    const grid = mount(document.createElement("div"), state);
    state.toggleMaximize(state.tiles[0].id);

    grid.applyTerminalFontSize(15);

    expect(hoisted.setFontSizeSpy.mock.calls.sort()).toEqual([
      ["s1", 15],
      ["s2", 15],
    ]);
  });
});

describe("mountGrid: one single debounced refit path (point 3)", () => {
  it("bundles three calls of grid.refit() into one fit on the debounced path", () => {
    // Design system §5.5: a second path would double the V12 risk (Codex
    // clears the server-side history at every resize, V12 of spec
    // 2026-07-25), and two paths cannot be debounced together.
    vi.useFakeTimers();
    try {
      const state = new AppState();
      state.upsertHost(makeHost("h1", "vm-1"));
      state.setSessions("h1", ["s1"]);
      state.openSession("h1", "s1"); // tile 0

      const grid = mount(document.createElement("div"), state);

      grid.refit();
      grid.refit();
      grid.refit();
      vi.advanceTimersByTime(300);

      expect(hoisted.fitSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // The test above only calls `grid.refit()`. The tests below cover the
  // refit block in `render()`: without them it could be deleted with no test
  // failing, and with it the property that point 3 at the top claims (design
  // system §5.5).
  //
  // `fitSpy` rather than a spy of its own on `refit()`: the mock above copies
  // the 300 ms debounce of `terminal.ts`, so a call of `fitSpy` proves that
  // the change really went through THE SAME debounced path.
  it("on adding and closing, refits the tiles mounted already, never the freshly mounted one (grid spec 2026-10-19 §4.5)", () => {
    vi.useFakeTimers();
    try {
      const state = new AppState();
      state.upsertHost(makeHost("h1", "vm-1"));
      state.setSessions("h1", ["s1", "s2", "s3"]);
      state.openSession("h1", "s1");
      mount(document.createElement("div"), state);
      vi.advanceTimersByTime(300);
      hoisted.fitSpy.mockClear();

      state.openSession("h1", "s2");
      vi.advanceTimersByTime(300);
      expect(hoisted.fitSpy).toHaveBeenCalledTimes(1);

      hoisted.fitSpy.mockClear();
      state.openSession("h1", "s3");
      vi.advanceTimersByTime(300);
      expect(hoisted.fitSpy).toHaveBeenCalledTimes(2);

      hoisted.fitSpy.mockClear();
      state.closeTile(state.tiles[0].id);
      vi.advanceTimersByTime(300);
      expect(hoisted.fitSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a mere change of focus refits nothing", () => {
    vi.useFakeTimers();
    try {
      const state = stateWithTiles(["s1", "s2"]);
      mount(document.createElement("div"), state);
      vi.advanceTimersByTime(300);
      hoisted.fitSpy.mockClear();
      state.focusTile(state.tiles[0].id);
      state.focusTileAt(1);
      vi.advanceTimersByTime(300);
      expect(hoisted.fitSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refits after maximizing", () => {
    vi.useFakeTimers();
    try {
      const state = new AppState();
      state.upsertHost(makeHost("h1", "vm-1"));
      state.setSessions("h1", ["s1"]);
      state.openSession("h1", "s1");
      mount(document.createElement("div"), state);
      vi.advanceTimersByTime(300);
      hoisted.fitSpy.mockClear();

      state.toggleMaximize(state.tiles[0].id);
      vi.advanceTimersByTime(300);

      expect(hoisted.fitSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refits with an UNCHANGED layout when a tile gets its lock strip", () => {
    // Design system §8.3: the 32 px strip costs terminal rows (2 rows at
    // 15 px) and so causes a refit, which is allowed. This case hits the lock
    // branch of the refit block; without it, that branch could still be
    // deleted with no test failing.
    vi.useFakeTimers();
    try {
      const state = new AppState();
      state.upsertHost(makeHost("h1", "vm-1"));
      state.setSessions("h1", ["s1"]);
      state.openSession("h1", "s1");
      mount(document.createElement("div"), state);
      vi.advanceTimersByTime(300);
      hoisted.fitSpy.mockClear();

      // Neither the tiles nor `maximizedTile` change here.
      state.lockInput("h1", "s1");
      vi.advanceTimersByTime(300);

      expect(hoisted.fitSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Without unsubscribing, the disposed view would stay subscribed and run on
// every change of state; only the `disposed` guard in `render` keeps it from
// drawing. Without disposing, every tile would leave a PTY channel open (eight
// PTY slots per connection, `owned_operations.rs`).
describe("mountGrid: dispose", () => {
  it("unsubscribes from the state and disposes every mounted handle", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1", "s2"]);
    state.openSession("h1", "s1");
    state.openSession("h1", "s2");

    // The subscriber itself is observed, not its effect on the DOM: `render()`
    // returns early anyway because of `if (disposed) return;`, so an
    // observation on the DOM would check the OR of both mechanisms (the same
    // approach as in `sidebar.test.ts`).
    let subscriberRuns = 0;
    const realSubscribe = state.subscribe.bind(state);
    state.subscribe = (fn: () => void) =>
      realSubscribe(() => {
        subscriberRuns++;
        fn();
      });

    const grid = mount(document.createElement("div"), state);
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);
    state.setSessions("h1", ["s1", "s2"]);
    expect(subscriberRuns).toBeGreaterThan(0);
    const runsBeforeDispose = subscriberRuns;

    grid.dispose();

    expect(hoisted.disposeSpy).toHaveBeenCalledTimes(2);
    state.setSessions("h1", ["s1", "s2"]);
    expect(subscriberRuns).toBe(runsBeforeDispose);
  });

  // Hidden tiles keep their terminal (grid spec 2026-10-19 §8.1); without
  // disposing, their PTY channels would stay open.
  it("disposes the terminals of hidden tiles as well", () => {
    const state = stateWithTiles(["s1", "s2", "s3"]);
    const grid = mount(document.createElement("div"), state);
    state.toggleMaximize(state.tiles[0].id);
    expect(hoisted.disposeSpy).not.toHaveBeenCalled();

    grid.dispose();

    expect(hoisted.disposeSpy).toHaveBeenCalledTimes(3);
  });
});

// The input lock belongs to the CHANNEL, not to the session entry. When the
// channel is lost, `terminal.ts` sets `disableStdin` on THAT xterm instance,
// and the session entry gets its `inputLocked` flag. A freshly mounted
// terminal is a new channel: a new xterm instance does not have
// `disableStdin` set, and input goes through again. A lock that stayed on
// the session entry would leave a working terminal under a strip that claims
// the opposite.
//
// A hidden tile keeps its terminal (grid spec 2026-10-19 §8.1), so
// maximizing and restoring mount nothing. A fresh terminal under a standing
// lock comes above all with a host's new connection (UX spec §5.4): the old
// channels die with the new runtime ID, and the tiles mount only on
// "connected".
describe("mountGrid: the input lock belongs to the channel", () => {
  it("lifts the lock when the tile gets a fresh terminal", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1", "s2"]);
    state.openSession("h1", "s1"); // tile 0
    state.openSession("h1", "s2"); // tile 1

    const el = document.createElement("div");
    mount(el, state);
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);

    state.lockInput("h1", "s2");
    const lockedTile = () => tilesByPosition(el)[1];
    // Precondition: the lock strip is really there, and rightly so at this
    // point: the channel is dead.
    expect(lockedTile().querySelector<HTMLElement>(".tile-lock")?.hidden).toBe(false);

    // As `main.ts` reconnects the host: the transport is lost, an attempt
    // starts ("connecting"), and the new runtime ID arrives while the host is
    // still "connecting". The old handles go; nothing can mount yet, so the
    // tiles carry the lock (see `canMount` in `reconcile`).
    state.setHostState("h1", "failed", "transport lost");
    state.setHostState("h1", "connecting");
    state.setRuntimeId("h1", "r-h1-new");
    expect(hoisted.disposeSpy).toHaveBeenCalledTimes(2);
    expect(state.hosts[0].sessions[1].inputLocked).toBe(true);

    // Connected: a FRESH terminal for the same session.
    state.setHostState("h1", "connected");
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(4);

    // And so the lock is moot: the new xterm instance takes input
    // (`disableStdin` was set only on the old one). If the strip stayed, the
    // tile would claim the opposite of what its terminal does.
    expect(state.hosts[0].sessions[1].inputLocked).toBe(false);
    expect(lockedTile().querySelector<HTMLElement>(".tile-lock")?.hidden).toBe(true);
  });

  // The fresh terminal measures with its final geometry (grid spec 2026-10-19
  // §4.5). With the lock strip visible it would measure 32 px too short, and
  // hiding the strip in the nested pass would cost a second
  // `resize_terminal`. "Reconnect" lifts the lock before the mount already.
  it("after the host reconnects, the fresh terminal of a locked tile measures without the lock strip", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");
    const el = document.createElement("div");
    mount(el, state);
    state.lockInput("h1", "s1");
    const strip = () => tilesByPosition(el)[0].querySelector<HTMLElement>(".tile-lock")!;
    expect(strip().hidden).toBe(false);

    const stripAtMount: HTMLElement["hidden"][] = [];
    hoisted.mountTerminalSpy.mockImplementation((container: HTMLElement) => {
      stripAtMount.push(container.closest<HTMLElement>(".tile")!.querySelector<HTMLElement>(".tile-lock")!.hidden);
    });
    state.setHostState("h1", "failed", "transport lost");
    state.setHostState("h1", "connecting");
    state.setRuntimeId("h1", "r-h1-new");
    state.setHostState("h1", "connected");

    expect(stripAtMount).toEqual([true]);
    expect(state.hosts[0].sessions[0].inputLocked).toBe(false);
    expect(strip().hidden).toBe(true);
  });

  // On `failed` the runtime ID stays ON PURPOSE (see `Host.runtimeId`: the
  // tile is to stay open with its lock strip). A mount condition that checks
  // only the ID would mount there against a DEAD connection, and the fresh
  // xterm instance would then take every keystroke, only for it to come back
  // as a failed `send_input`. A tile without a terminal gets there: a hidden
  // one whose channel went with the previous connection (grid spec
  // 2026-10-19 §8.1).
  it("does not mount at all on a failed host and leaves the lock in place", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1", "s2"]);
    state.openSession("h1", "s1");
    state.openSession("h1", "s2");

    const el = document.createElement("div");
    mount(el, state);
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);

    // s1 maximized, s2 hidden. A new connection takes the channel of both;
    // s1 mounts afresh, the hidden s2 waits without a terminal.
    state.toggleMaximize(state.tiles[0].id);
    state.setRuntimeId("h1", "r-h1-new");
    expect(hoisted.disposeSpy).toHaveBeenCalledTimes(2);
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(3);

    state.lockInput("h1", "s2");
    // The connection has failed; the runtime ID is still there.
    state.setHostState("h1", "failed", "boom");
    expect(state.hosts[0].runtimeId).toBe("r-h1-new");

    const lockedTile = () => tilesByPosition(el)[1];
    const mountsBefore = hoisted.mountTerminalSpy.mock.calls.length;

    // Restore: s2 can be seen again, has no terminal, and its host is dead.
    state.toggleMaximize(state.tiles[0].id);

    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(mountsBefore);
    expect(state.hosts[0].sessions[1].inputLocked).toBe(true);
    expect(lockedTile().querySelector<HTMLElement>(".tile-lock")?.hidden).toBe(false);
  });

  // The hidden tile keeps its terminal and so its dead channel (grid spec
  // 2026-10-19 §8.1). The lock stays; the way back is "Reconnect".
  it("maximizing and restoring do not lift a lock: the same terminal, the same dead channel", () => {
    const state = stateWithTiles(["s1", "s2"]);
    const el = document.createElement("div");
    mount(el, state);
    state.lockInput("h1", "s2");
    const lockedTile = () => tilesByPosition(el)[1];

    state.toggleMaximize(state.tiles[0].id);
    state.toggleMaximize(state.tiles[0].id);

    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);
    expect(hoisted.disposeSpy).not.toHaveBeenCalled();
    expect(state.hosts[0].sessions[1].inputLocked).toBe(true);
    expect(hoisted.inputLockedByMount[1]).toBe(true);
    expect(lockedTile().querySelector<HTMLElement>(".tile-lock")?.hidden).toBe(false);
    expect(lockedTile().querySelector<HTMLButtonElement>(".tile-lock-reconnect")?.hidden).toBe(false);
  });

  it.each(["failed", "disconnected"] as const)("hands Reconnect on %s to the host and keeps the tile", (hostState) => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");

    const el = document.createElement("div");
    const onReconnectHost = vi.fn();
    mount(el, state, { onReconnectHost });

    state.lockInput("h1", "s1");
    state.setHostState("h1", hostState, "boom");
    const tile = () => tilesByPosition(el)[0];
    const strip = () => tile().querySelector<HTMLElement>(".tile-lock");
    expect(strip()?.hidden).toBe(false);

    tile().querySelector<HTMLButtonElement>(".tile-lock-reconnect")?.click();

    expect(onReconnectHost).toHaveBeenCalledExactlyOnceWith("h1");
    expect(hoisted.disposeSpy).not.toHaveBeenCalled();
    expect(state.tiles[0].sessionKey).toBe("h1/s1");
    expect(state.hosts[0].sessions[0].inputLocked).toBe(true);
    expect(strip()?.hidden).toBe(false);
    expect(tile().querySelector<HTMLButtonElement>(".tile-lock-reconnect")).not.toBeNull();
  });

  it("starts no second reconnect while connecting and keeps the output", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");
    const el = document.createElement("div");
    const onReconnectHost = vi.fn();
    mount(el, state, { onReconnectHost });
    state.lockInput("h1", "s1");
    state.setHostState("h1", "connecting");

    el.querySelector<HTMLButtonElement>(".tile-lock-reconnect")!.click();

    expect(onReconnectHost).not.toHaveBeenCalled();
    expect(hoisted.disposeSpy).not.toHaveBeenCalled();
    expect(state.hosts[0].sessions[0].inputLocked).toBe(true);
  });

  // The other direction: the lock is lifted by a fresh CHANNEL, not by every
  // redraw. Clearing it on every render would pass the first test of this block
  // just as well, and it would take the lock strip away from the user with the
  // next session list that arrives, in the middle of the locked state.
  it("keeps the lock on a mere redraw without a new mount", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");

    const el = document.createElement("div");
    mount(el, state);
    const mountsBefore = hoisted.mountTerminalSpy.mock.calls.length;

    state.lockInput("h1", "s1");
    // A redraw without any change to the tiles: just what a session list
    // arriving in the background causes.
    state.setSessions("h1", ["s1"]);
    state.focusTile(state.tiles[0].id);

    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(mountsBefore);
    expect(state.hosts[0].sessions[0].inputLocked).toBe(true);
    expect(tilesByPosition(el)[0].querySelector<HTMLElement>(".tile-lock")?.hidden).toBe(false);
  });

  // The lock sync runs INSIDE a redraw and notifies, so `render` runs a
  // nested pass. That this pass finds nothing left to do is a proof about
  // TODAY's code (the locks are right afterwards, so the second pass collects
  // nothing). The guard in `render` holds for the next change to the mount
  // condition as well.
  //
  // This fixture really drives the harmful state instead of assuming it: the
  // sync notifies here WITHOUT changing anything, just the case in which the
  // proof no longer holds. Without the guard the call stack overflows.
  it("does not loop when the lock sync notifies without changing anything", () => {
    class NotifyingState extends AppState {
      applyCalls = 0;
      override applyInputLocks(): void {
        this.applyCalls++;
        // Notifies unconditionally (`upsertHost` does), but changes nothing
        // about the locks, so the next `reconcile` collects the same key
        // again.
        this.upsertHost(this.hosts[0]);
      }
    }

    const state = new NotifyingState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    state.setHostState("h1", "failed", "boom");

    const el = document.createElement("div");
    mount(el, state);
    // Fills the tile with a session that cannot be mounted, so `reconcile`
    // collects a lock to set on EVERY pass.
    state.openSession("h1", "s1");

    expect(state.applyCalls).toBe(1);
  });
});

describe("mountGrid: maximize and the tile assignment", () => {
  it("maximizing does not change which session is in which tile", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1", "s2"]);
    state.openSession("h1", "s1");
    state.openSession("h1", "s2");

    mount(document.createElement("div"), state);

    const before = state.tiles.map((t) => t.sessionKey);
    state.toggleMaximize(state.tiles[1].id);
    expect(state.tiles.map((t) => t.sessionKey)).toEqual(before);
  });
});

// Below 260 px the tile header shows only what it must. The class follows the
// width that the grid sets inline; WKWebView on macOS 12.4 has no container
// queries for that.
describe("mountGrid: narrow tile", () => {
  it("marks a tile below NARROW_TILE_WIDTH and takes the mark back when it grows wider", () => {
    // Two tiles side by side with an 8 px gap: 296 px each on 600 px, 246 px
    // each on 500 px.
    expect(NARROW_TILE_WIDTH).toBe(260);
    stubGridSize(600, 400);
    const state = stateWithTiles(["s1", "s2"]);
    const el = document.createElement("div");
    mount(el, state);
    const narrow = () => tilesByPosition(el).map((tile) => tile.classList.contains("tile--narrow"));
    const widths = () => tilesByPosition(el).map((tile) => Number.parseFloat(tile.style.width));
    expect(widths()).toEqual([296, 296]);
    expect(narrow()).toEqual([false, false]);

    stubGridSize(500, 400);
    window.dispatchEvent(new Event("resize"));
    expect(widths()).toEqual([246, 246]);
    expect(narrow()).toEqual([true, true]);

    stubGridSize(600, 400);
    window.dispatchEvent(new Event("resize"));
    expect(narrow()).toEqual([false, false]);
  });
});

describe("mountGrid: place and number of the tiles (grid spec 2026-10-19 §4.1-§4.3)", () => {
  it("places two tiles side by side, absolutely, with an 8 px gap", () => {
    stubGridSize(1662, 997);
    const state = stateWithTiles(["s1", "s2"]);
    const el = document.createElement("div");
    mount(el, state);
    const rects = tilesByPosition(el).map(({ style }) => [style.left, style.top, style.width, style.height]);
    expect(rects).toEqual([
      ["0px", "0px", "827px", "997px"],
      ["835px", "0px", "827px", "997px"],
    ]);
  });

  it("a new tile mounts with its final geometry (grid spec 2026-10-19 §4.5)", () => {
    stubGridSize(1662, 997);
    const state = stateWithTiles(["s1"]);
    const atMount: string[] = [];
    hoisted.mountTerminalSpy.mockImplementation((container: HTMLElement) => {
      const tile = container.closest<HTMLElement>(".tile")!;
      atMount.push(`${tile.style.left} ${tile.style.width} ${tile.style.height}`);
    });
    mount(document.createElement("div"), state);
    state.setSessions("h1", ["s1", "s2"]);
    state.openSession("h1", "s2");
    expect(atMount).toEqual(["0px 1662px 997px", "835px 827px 997px"]);
  });

  // The same rule at startup: the saved tiles of a host come with one
  // notification (`hostListed`, `restoreTiles`). If each came on its own,
  // each but the last would open at a size that is not its own and need a
  // `resize_terminal` afterwards (grid spec 2026-10-19 §1, item 6). As many
  // tiles as one host may have (`MAX_TILES_PER_HOST`, same spec, §8.1).
  it("the restored tiles of a host all mount with their final geometry, and none is refitted (grid spec 2026-10-19 §4.5)", () => {
    vi.useFakeTimers();
    let restore: WorkspaceSync | null = null;
    try {
      stubGridSize(1662, 997);
      const names = Array.from({ length: MAX_TILES_PER_HOST }, (_, i) => `s${i + 1}`);
      const state = new AppState();
      state.upsertHost(makeHost("h1", "vm-1"));
      state.setSessions("h1", names);
      const geometry = (tile: HTMLElement) =>
        `${tile.style.left} ${tile.style.top} ${tile.style.width} ${tile.style.height}`;
      const atMount = new Map<string, string>();
      hoisted.mountTerminalSpy.mockImplementation((container: HTMLElement, _runtimeId: string, name: string) => {
        atMount.set(name, geometry(container.closest<HTMLElement>(".tile")!));
      });
      const el = document.createElement("div");
      mount(el, state);

      restore = createWorkspaceSync({
        state,
        write: () => Promise.resolve(),
        sidebarCollapsed: () => false,
        setSidebarCollapsed: () => {},
      });
      // The host is connected and listed already: `start` adds the tiles.
      restore.start(
        {
          layout: 4,
          tiles_version: 2,
          sidebar_collapsed: false,
          expanded: [],
          connected: [],
          tiles: names.map((session, slot) => ({ slot, host_id: "h1", session })),
          dirs: {},
        },
        true,
      );

      const final = new Map(
        tilesByPosition(el).map((tile) => [tile.querySelector(".tile-title")!.textContent!, geometry(tile)]),
      );
      expect([...final.keys()]).toEqual(names);
      expect(atMount).toEqual(final);
      vi.advanceTimersByTime(300);
      expect(hoisted.fitSpy).not.toHaveBeenCalled();
    } finally {
      restore?.dispose();
      vi.useRealTimers();
    }
  });

  it("the badge and data-position follow the position when a tile in front closes", () => {
    const state = stateWithTiles(["s1", "s2", "s3"]);
    const el = document.createElement("div");
    mount(el, state);
    state.closeTile(state.tiles[0].id);
    const tiles = tilesByPosition(el);
    expect(tiles.map((tile) => tile.querySelector(".tile-title")?.textContent)).toEqual(["s2", "s3"]);
    expect(tiles.map((tile) => tile.querySelector(".badge")?.textContent)).toEqual(["1", "2"]);
    expect(tiles.map((tile) => tile.dataset.tileId)).toEqual(state.tiles.map((tile) => String(tile.id)));
  });

  it("closing the maximized tile shows the others again", () => {
    const state = stateWithTiles(["s1", "s2", "s3"]);
    const el = document.createElement("div");
    mount(el, state);
    state.toggleMaximize(state.tiles[1].id);
    expect(tilesByPosition(el).map((tile) => tile.style.display)).toEqual(["none", "", "none"]);
    state.closeTile(state.tiles[1].id);
    expect(tilesByPosition(el).map((tile) => tile.style.display)).toEqual(["", ""]);
    expect(el.querySelector<HTMLElement>(".grid-empty")?.hidden).toBe(true);
    // They kept their terminals (grid spec 2026-10-19 §8.1): only the closed
    // tile disposes of its own, and nothing mounts.
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(3);
    expect(hoisted.disposeSpy).toHaveBeenCalledTimes(1);
  });

  it("a press on the tile header focuses its tile; the header's press handler ignores its buttons, the terminal and the right mouse button (grid spec 2026-10-19 §4.7)", () => {
    const state = stateWithTiles(["s1", "s2"]);
    const el = document.createElement("div");
    mount(el, state);
    const [first, second] = tilesByPosition(el);
    const press = (target: Element, button = 0) =>
      target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button }));
    press(first.querySelector(".tile-title")!);
    expect(state.focusedTile).toBe(state.tiles[0].id);
    press(second.querySelector(".tile-title")!, 2);
    press(second.querySelector(".tile-btn")!);
    press(second.querySelector(".tile-terminal")!);
    expect(state.focusedTile).toBe(state.tiles[0].id);
  });

  it("relayout follows the sidebar while it is dragged, without measuring a terminal (grid spec 2026-10-19 §4.5)", () => {
    vi.useFakeTimers();
    try {
      stubGridSize(1662, 997);
      const state = stateWithTiles(["s1", "s2"]);
      const el = document.createElement("div");
      const grid = mount(el, state);
      vi.advanceTimersByTime(300);
      hoisted.fitSpy.mockClear();
      // The sidebar has grown 200 px wider.
      stubGridSize(1462, 997);
      grid.relayout();
      vi.advanceTimersByTime(300);
      expect(tilesByPosition(el).map(({ style }) => [style.left, style.width])).toEqual([
        ["0px", "727px"],
        ["735px", "727px"],
      ]);
      expect(hoisted.fitSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("mountGrid: the split between tiles (grid spec 2026-10-19 §4.4)", () => {
  beforeEach(() => {
    stubGridSize(1662, 997);
    // jsdom has no pointer capture (as in `sidebar-resize.test.ts`).
    Object.defineProperty(HTMLElement.prototype, "setPointerCapture", { configurable: true, value: vi.fn() });
  });

  afterEach(() => {
    Reflect.deleteProperty(HTMLElement.prototype, "setPointerCapture");
  });

  function pointer(target: Element, type: string, clientX: number, clientY = 0): void {
    const buttons = type === "pointerdown" || type === "pointermove" ? 1 : 0;
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, buttons, pointerId: 1, clientX, clientY }),
    );
  }

  function widths(el: HTMLElement): string[] {
    return tilesByPosition(el).map((tile) => tile.style.width);
  }

  function visibleSplits(el: HTMLElement): HTMLElement[] {
    return Array.from(el.querySelectorAll<HTMLElement>(".tile-split")).filter((split) => !split.hidden);
  }

  it("puts a split into the gap between two tiles", () => {
    const el = document.createElement("div");
    mount(el, stateWithTiles(["s1", "s2"]));
    const [split] = visibleSplits(el);
    expect([split.dataset.kind, split.style.left, split.style.width, split.style.height]).toEqual([
      "col",
      "827px",
      "8px",
      "997px",
    ]);
  });

  it("moves the boundary with the pointer and measures only on release, once per tile", () => {
    vi.useFakeTimers();
    try {
      const el = document.createElement("div");
      mount(el, stateWithTiles(["s1", "s2"]));
      vi.advanceTimersByTime(300);
      hoisted.fitSpy.mockClear();
      const [split] = visibleSplits(el);
      pointer(split, "pointerdown", 831);
      pointer(split, "pointermove", 881);
      pointer(split, "pointermove", 931);
      expect(widths(el)).toEqual(["927px", "727px"]);
      vi.advanceTimersByTime(300);
      expect(hoisted.fitSpy).not.toHaveBeenCalled();
      pointer(split, "pointerup", 931);
      vi.advanceTimersByTime(300);
      expect(hoisted.fitSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the minimum of 200 px", () => {
    const el = document.createElement("div");
    mount(el, stateWithTiles(["s1", "s2"]));
    const [split] = visibleSplits(el);
    pointer(split, "pointerdown", 831);
    pointer(split, "pointermove", -2000);
    pointer(split, "pointerup", -2000);
    expect(widths(el)).toEqual(["200px", "1454px"]);
  });

  it("takes the position at release, not that of the last move (like the sidebar's resize handle)", () => {
    const el = document.createElement("div");
    mount(el, stateWithTiles(["s1", "s2"]));
    const [split] = visibleSplits(el);
    pointer(split, "pointerdown", 831);
    pointer(split, "pointermove", 881);
    expect(widths(el)).toEqual(["877px", "777px"]);
    pointer(split, "pointerup", 931);
    expect(widths(el)).toEqual(["927px", "727px"]);
  });

  it("Esc cancels the drag and restores the shares", () => {
    const el = document.createElement("div");
    mount(el, stateWithTiles(["s1", "s2"]));
    const [split] = visibleSplits(el);
    pointer(split, "pointerdown", 831);
    pointer(split, "pointermove", 931);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(widths(el)).toEqual(["827px", "827px"]);
  });

  it("a double click on the split makes all tiles the same size again", () => {
    const el = document.createElement("div");
    mount(el, stateWithTiles(["s1", "s2"]));
    const [split] = visibleSplits(el);
    pointer(split, "pointerdown", 831);
    pointer(split, "pointermove", 931);
    pointer(split, "pointerup", 931);
    split.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(widths(el)).toEqual(["827px", "827px"]);
  });

  it("a new number of tiles resets the shares", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2"]);
    mount(el, state);
    const [split] = visibleSplits(el);
    pointer(split, "pointerdown", 831);
    pointer(split, "pointermove", 931);
    pointer(split, "pointerup", 931);
    state.setSessions("h1", ["s1", "s2", "s3"]);
    state.openSession("h1", "s3");
    expect(widths(el)).toEqual(["827px", "827px", "1662px"]);
  });

  it("between two rows the split changes the heights", () => {
    const el = document.createElement("div");
    mount(el, stateWithTiles(["s1", "s2", "s3"]));
    const row = visibleSplits(el).find((split) => split.dataset.kind === "row")!;
    pointer(row, "pointerdown", 100, 499);
    pointer(row, "pointermove", 100, 599);
    pointer(row, "pointerup", 100, 599);
    const [top, , bottom] = tilesByPosition(el).map((tile) => Number.parseInt(tile.style.height, 10));
    expect(top + bottom).toBe(989);
    expect(Math.abs(top - 595)).toBeLessThanOrEqual(1);
  });

  it("between two rows the split keeps the minimum of 120 px", () => {
    const el = document.createElement("div");
    mount(el, stateWithTiles(["s1", "s2", "s3"]));
    const row = visibleSplits(el).find((split) => split.dataset.kind === "row")!;
    pointer(row, "pointerdown", 100, 499);
    pointer(row, "pointermove", 100, -2000);
    pointer(row, "pointerup", 100, -2000);
    const [top, , bottom] = tilesByPosition(el).map((tile) => Number.parseInt(tile.style.height, 10));
    expect([top, bottom]).toEqual([120, 869]);
  });

  it("the split's line shows only during the drag, also after Esc", () => {
    const el = document.createElement("div");
    mount(el, stateWithTiles(["s1", "s2"]));
    const [split] = visibleSplits(el);
    const dragging = () => split.classList.contains("tile-split--dragging");
    pointer(split, "pointerdown", 831);
    expect(dragging()).toBe(false);
    pointer(split, "pointermove", 881);
    expect(dragging()).toBe(true);
    pointer(split, "pointerup", 881);
    expect(dragging()).toBe(false);
    pointer(split, "pointerdown", 831);
    pointer(split, "pointermove", 881);
    expect(dragging()).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(dragging()).toBe(false);
  });

  it("only the left mouse button drags, and its press selects no text", () => {
    const el = document.createElement("div");
    mount(el, stateWithTiles(["s1", "s2"]));
    const [split] = visibleSplits(el);
    const press = (button: number, buttons: number): PointerEvent => {
      const event = new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button,
        buttons,
        pointerId: 1,
        clientX: 831,
      });
      split.dispatchEvent(event);
      return event;
    };
    expect(press(2, 2).defaultPrevented).toBe(false);
    pointer(split, "pointermove", 931);
    expect(widths(el)).toEqual(["827px", "827px"]);
    expect(press(0, 1).defaultPrevented).toBe(true);
    pointer(split, "pointermove", 931);
    expect(widths(el)).toEqual(["927px", "727px"]);
    pointer(split, "pointerup", 931);
  });

  it("a double click on the split measures each tile once, and another one measures nothing (grid spec 2026-10-19 §4.5)", () => {
    vi.useFakeTimers();
    try {
      const el = document.createElement("div");
      mount(el, stateWithTiles(["s1", "s2"]));
      const [split] = visibleSplits(el);
      pointer(split, "pointerdown", 831);
      pointer(split, "pointermove", 931);
      pointer(split, "pointerup", 931);
      vi.advanceTimersByTime(300);
      hoisted.fitSpy.mockClear();
      split.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      vi.advanceTimersByTime(300);
      expect(hoisted.fitSpy).toHaveBeenCalledTimes(2);
      hoisted.fitSpy.mockClear();
      split.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      vi.advanceTimersByTime(300);
      expect(hoisted.fitSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a new number of tiles in the middle of a drag makes all the same size; moving and releasing change nothing about that", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2", "s3", "s4"]);
    mount(el, state);
    const row = visibleSplits(el).find((split) => split.dataset.kind === "row")!;
    pointer(row, "pointerdown", 100, 499);
    pointer(row, "pointermove", 100, 599);
    // A session goes away: four tiles become three.
    state.closeTile(state.tiles[3].id);
    pointer(row, "pointermove", 100, 649);
    pointer(row, "pointerup", 100, 649);
    expect(tilesByPosition(el).map((tile) => tile.style.height)).toEqual(["495px", "495px", "494px"]);
    expect(row.classList.contains("tile-split--dragging")).toBe(false);
  });

  it("Esc after a new number of tiles in the middle of a drag restores no old shares", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2", "s3", "s4"]);
    mount(el, state);
    const row = visibleSplits(el).find((split) => split.dataset.kind === "row")!;
    pointer(row, "pointerdown", 100, 499);
    pointer(row, "pointermove", 100, 599);
    pointer(row, "pointerup", 100, 599);
    pointer(row, "pointerdown", 100, 599);
    pointer(row, "pointermove", 100, 649);
    state.closeTile(state.tiles[3].id);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(tilesByPosition(el).map((tile) => tile.style.height)).toEqual(["495px", "495px", "494px"]);
  });

  it("there is no split while a tile is maximized", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2"]);
    mount(el, state);
    state.toggleMaximize(state.tiles[0].id);
    expect(visibleSplits(el)).toEqual([]);
  });
});

describe("mountGrid: swapping and moving (grid spec 2026-10-19 §5.4)", () => {
  beforeEach(() => {
    stubGridSize(1662, 997);
    Object.defineProperty(HTMLElement.prototype, "setPointerCapture", { configurable: true, value: vi.fn() });
  });

  afterEach(() => {
    Reflect.deleteProperty(HTMLElement.prototype, "setPointerCapture");
  });

  function pointer(target: Element, type: string, clientX: number, clientY: number): void {
    const buttons = type === "pointerdown" || type === "pointermove" ? 1 : 0;
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, buttons, pointerId: 1, clientX, clientY }),
    );
  }

  function liveText(el: HTMLElement): string | null | undefined {
    return el.querySelector(".ab-visually-hidden[aria-live]")?.textContent;
  }

  it("a drag at the header swaps two tiles without mounting a terminal again", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2", "s3"]);
    mount(el, state);
    const [first, second] = tilesByPosition(el);
    const head = first.querySelector<HTMLElement>(".tile-head")!;

    pointer(head, "pointerdown", 100, 10);
    pointer(head, "pointermove", 110, 10);
    expect(first.classList.contains("tile--drag-source")).toBe(true);
    pointer(head, "pointermove", 1000, 100);
    expect(second.classList.contains("tile--drop-target")).toBe(true);
    pointer(head, "pointerup", 1000, 100);

    expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/s2", "h1/s1", "h1/s3"]);
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(3);
    expect(hoisted.disposeSpy).not.toHaveBeenCalled();
    expect(first.classList.contains("tile--drag-source")).toBe(false);
    expect(second.classList.contains("tile--drop-target")).toBe(false);
    // The moved tile lights up (grid spec 2026-10-19 §6.2).
    expect(first.classList.contains("tile--flash")).toBe(true);
    expect(liveText(el)).toBe("s1 moved to position 2");
    // The DOM order follows creation, the display follows the position.
    const dom = Array.from(el.querySelectorAll<HTMLElement>(".tile"));
    expect(dom.map((tile) => tile.querySelector(".tile-title")?.textContent)).toEqual(["s1", "s2", "s3"]);
    expect(tilesByPosition(el).map((tile) => tile.querySelector(".tile-title")?.textContent)).toEqual(["s2", "s1", "s3"]);
  });

  it("below 4 px it stays a click; Esc and pointercancel cancel", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2"]);
    mount(el, state);
    const head = tilesByPosition(el)[0].querySelector<HTMLElement>(".tile-head")!;
    const before = state.tiles.map((tile) => tile.id);

    pointer(head, "pointerdown", 100, 10);
    pointer(head, "pointermove", 102, 11);
    pointer(head, "pointerup", 1000, 100);
    expect(state.tiles.map((tile) => tile.id)).toEqual(before);

    pointer(head, "pointerdown", 100, 10);
    pointer(head, "pointermove", 1000, 100);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    pointer(head, "pointerup", 1000, 100);
    expect(state.tiles.map((tile) => tile.id)).toEqual(before);

    pointer(head, "pointerdown", 100, 10);
    pointer(head, "pointermove", 1000, 100);
    pointer(head, "pointercancel", 1000, 100);
    expect(state.tiles.map((tile) => tile.id)).toEqual(before);
    expect(el.querySelector(".tile--drag-source, .tile--drop-target")).toBeNull();
  });

  it("a drag at a header button swaps nothing", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2"]);
    mount(el, state);
    const button = tilesByPosition(el)[0].querySelector<HTMLElement>(".tile-btn")!;
    const before = state.tiles.map((tile) => tile.id);
    pointer(button, "pointerdown", 100, 10);
    pointer(button, "pointermove", 1000, 100);
    pointer(button, "pointerup", 1000, 100);
    expect(state.tiles.map((tile) => tile.id)).toEqual(before);
  });

  it("the target is the tile under the release, not under the last move", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2", "s3"]);
    mount(el, state);
    const head = tilesByPosition(el)[0].querySelector<HTMLElement>(".tile-head")!;
    pointer(head, "pointerdown", 100, 10);
    pointer(head, "pointermove", 1000, 100);
    // Released over the wide tile at the bottom (3 tiles: 2 + 1).
    pointer(head, "pointerup", 100, 700);
    expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/s3", "h1/s2", "h1/s1"]);
    expect(el.querySelector(".tile--drag-source, .tile--drop-target")).toBeNull();
  });

  it("a click on the header puts the keyboard focus into this tile (grid spec 2026-10-19 §4.7)", () => {
    const el = document.createElement("div");
    mount(el, stateWithTiles(["s1", "s2"]));
    hoisted.focusSpy.mockClear();
    const head = tilesByPosition(el)[0].querySelector<HTMLElement>(".tile-head")!;
    pointer(head, "pointerdown", 100, 10);
    pointer(head, "pointerup", 100, 10);
    expect(hoisted.focusSpy).toHaveBeenCalledExactlyOnceWith("s1");
  });

  // The press sets the focus in `state` before the terminal gets it, so the
  // terminal's `focusin` sees no change and would stay silent. That is why the
  // press handler makes the announcement itself: once, and without lighting up,
  // which is for choosing a tile (grid spec 2026-10-19 §6.2).
  it("a press on the header of a tile without the focus announces number and session once, without lighting up; on the focused tile it announces nothing (grid spec 2026-10-19 §4.3)", () => {
    hoisted.focusMovesDom = true;
    const el = document.createElement("div");
    document.body.appendChild(el);
    try {
      const state = stateWithTiles(["s1", "s2"]);
      mount(el, state);
      const [first] = tilesByPosition(el);
      const head = first.querySelector<HTMLElement>(".tile-head")!;
      const live = el.querySelector<HTMLElement>(".ab-visually-hidden[aria-live]")!;
      // Every setting of the text makes a record, even of the same text: so a
      // second announcement shows up, which the text alone would not reveal.
      const writes = new MutationObserver(() => {});
      writes.observe(live, { childList: true });
      try {
        live.textContent = "";
        writes.takeRecords();

        // s2 has the focus; the press on the header of s1 moves it to s1.
        pointer(head, "pointerdown", 100, 10);
        pointer(head, "pointerup", 100, 10);
        expect(state.focusedTile).toBe(state.tiles[0].id);
        expect(first.contains(document.activeElement)).toBe(true);
        expect(live.textContent).toBe("Terminal 1: s1");
        expect(writes.takeRecords().filter((record) => record.addedNodes.length > 0)).toHaveLength(1);
        expect(el.querySelector(".tile--flash")).toBeNull();

        // Another press on the tile that now has the focus announces nothing.
        live.textContent = "";
        writes.takeRecords();
        pointer(head, "pointerdown", 100, 10);
        pointer(head, "pointerup", 100, 10);
        expect(live.textContent).toBe("");
        expect(writes.takeRecords()).toHaveLength(0);
      } finally {
        writes.disconnect();
      }
    } finally {
      el.remove();
    }
  });

  it("a press on the header keeps the browser focus where it is (preventDefault), a press on a header button does not", () => {
    const el = document.createElement("div");
    mount(el, stateWithTiles(["s1", "s2"]));
    const tile = tilesByPosition(el)[0];
    const press = (target: Element): PointerEvent => {
      const event = new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        pointerId: 1,
        clientX: 100,
        clientY: 10,
      });
      target.dispatchEvent(event);
      return event;
    };
    const head = tile.querySelector<HTMLElement>(".tile-head")!;
    expect(press(head).defaultPrevented).toBe(true);
    pointer(head, "pointerup", 100, 10);
    expect(press(tile.querySelector(".tile-btn")!).defaultPrevented).toBe(false);
  });

  // If the pressed tile has no terminal (its host has failed, is disconnected
  // or still connecting), `preventDefault` would leave the browser focus in
  // the tile focused before: typing and the terminal's chords
  // (Ctrl+Shift+W/F/C) would still go there, while the pressed tile looks
  // focused.
  it("a press on the header of a tile without a terminal takes the keyboard focus from the terminal focused before", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.upsertHost({ ...makeHost("h2", "vm-2"), state: "failed", error: "gone" });
    state.setSessions("h1", ["s1"]);
    state.setSessions("h2", ["s2"]);
    state.openSession("h1", "s1");
    state.openSession("h2", "s2");
    const el = document.createElement("div");
    // jsdom focuses only elements in the document.
    document.body.appendChild(el);
    try {
      mount(el, state);
      // Only s1 has a terminal: the host of s2 has failed.
      expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(1);
      const [first, second] = tilesByPosition(el);
      // Where xterm keeps the keyboard focus: its helper text field in the
      // terminal of the first tile.
      const xtermInput = document.createElement("textarea");
      first.querySelector(".tile-terminal")!.appendChild(xtermInput);
      xtermInput.focus();
      state.focusTile(state.tiles[0].id);
      expect(document.activeElement).toBe(xtermInput);
      hoisted.focusSpy.mockClear();

      const head = second.querySelector<HTMLElement>(".tile-head")!;
      pointer(head, "pointerdown", 900, 10);
      pointer(head, "pointerup", 900, 10);

      expect(state.focusedTile).toBe(state.tiles[1].id);
      expect(document.activeElement).toBe(document.body);
      expect(hoisted.focusSpy).not.toHaveBeenCalled();
    } finally {
      el.remove();
    }
  });

  // Without a terminal, too, the focus changes in `state` (the outline shows
  // it), and there is no `focusin` that could announce it (grid spec
  // 2026-10-19 §4.3).
  it("a press on the header of a tile without a terminal announces number and session, without lighting up", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.upsertHost({ ...makeHost("h2", "vm-2"), state: "failed", error: "gone" });
    state.setSessions("h1", ["s1"]);
    state.setSessions("h2", ["s2"]);
    state.openSession("h1", "s1");
    state.openSession("h2", "s2");
    const el = document.createElement("div");
    document.body.appendChild(el);
    try {
      mount(el, state);
      expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(1);
      const [first, second] = tilesByPosition(el);
      const xtermInput = document.createElement("textarea");
      first.querySelector(".tile-terminal")!.appendChild(xtermInput);
      xtermInput.focus();
      state.focusTile(state.tiles[0].id);
      const live = el.querySelector<HTMLElement>(".ab-visually-hidden[aria-live]")!;
      live.textContent = "";

      const head = second.querySelector<HTMLElement>(".tile-head")!;
      pointer(head, "pointerdown", 900, 10);
      pointer(head, "pointerup", 900, 10);

      expect(state.focusedTile).toBe(state.tiles[1].id);
      expect(document.activeElement).toBe(document.body);
      expect(live.textContent).toBe("Terminal 2: s2");
      expect(el.querySelector(".tile--flash")).toBeNull();

      // Another press on the tile that now has the focus announces nothing.
      live.textContent = "";
      pointer(head, "pointerdown", 900, 10);
      pointer(head, "pointerup", 900, 10);
      expect(live.textContent).toBe("");
    } finally {
      el.remove();
    }
  });

  it("with a terminal in the pressed tile, its focus() decides on the keyboard focus; the grid does not take it away first", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2"]);
    document.body.appendChild(el);
    try {
      mount(el, state);
      const [first, second] = tilesByPosition(el);
      const xtermInput = document.createElement("textarea");
      second.querySelector(".tile-terminal")!.appendChild(xtermInput);
      xtermInput.focus();
      state.focusTile(state.tiles[1].id);
      hoisted.focusSpy.mockClear();

      const head = first.querySelector<HTMLElement>(".tile-head")!;
      pointer(head, "pointerdown", 100, 10);
      pointer(head, "pointerup", 100, 10);

      // The mocked `focus()` does not move the DOM focus: if it did not stay,
      // the grid took it away.
      expect(hoisted.focusSpy).toHaveBeenCalledExactlyOnceWith("s1");
      expect(document.activeElement).toBe(xtermInput);
      expect(state.focusedTile).toBe(state.tiles[0].id);
    } finally {
      el.remove();
    }
  });

  it("while maximized, a drag at the header starts no swap: only one tile can be seen", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2"]);
    mount(el, state);
    state.toggleMaximize(state.tiles[0].id);
    const first = tilesByPosition(el)[0];
    const head = first.querySelector<HTMLElement>(".tile-head")!;
    const before = state.tiles.map((tile) => tile.id);
    pointer(head, "pointerdown", 100, 10);
    pointer(head, "pointermove", 1000, 100);
    expect(first.classList.contains("tile--drag-source")).toBe(false);
    pointer(head, "pointerup", 1000, 100);
    expect(state.tiles.map((tile) => tile.id)).toEqual(before);
  });

  it("the target changes with the pointer; over the dragged tile itself there is none, and a release there swaps nothing", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2", "s3"]);
    mount(el, state);
    const [first, second, third] = tilesByPosition(el);
    const head = first.querySelector<HTMLElement>(".tile-head")!;
    const before = state.tiles.map((tile) => tile.id);
    const targets = (): HTMLElement[] => Array.from(el.querySelectorAll<HTMLElement>(".tile--drop-target"));

    pointer(head, "pointerdown", 100, 10);
    pointer(head, "pointermove", 110, 10);
    expect(targets()).toEqual([]);
    pointer(head, "pointermove", 1000, 100);
    expect(targets()).toEqual([second]);
    pointer(head, "pointermove", 100, 700);
    expect(targets()).toEqual([third]);
    pointer(head, "pointermove", 110, 10);
    expect(targets()).toEqual([]);
    pointer(head, "pointerup", 110, 10);
    expect(state.tiles.map((tile) => tile.id)).toEqual(before);
    expect(first.classList.contains("tile--drag-source")).toBe(false);
    // Nothing swapped, so the live region says nothing about a move, only the
    // change of focus by the press (grid spec 2026-10-19 §4.3).
    expect(liveText(el)).toBe("Terminal 1: s1");
  });

  it("a release in the gap between tiles swaps nothing, a release on the first pixel of a tile does", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2", "s3"]);
    mount(el, state);
    // 3 tiles on 1662 x 997: s1 {0, 0, 827, 495}, s2 {835, 0, 827, 495},
    // s3 {0, 503, 1662, 494}.
    const head = tilesByPosition(el)[2].querySelector<HTMLElement>(".tile-head")!;
    const dragTo = (x: number, y: number): void => {
      pointer(head, "pointerdown", 100, 510);
      pointer(head, "pointermove", x, y);
      pointer(head, "pointerup", x, y);
    };
    const before = state.tiles.map((tile) => tile.sessionKey);

    dragTo(827, 100); // gap between s1 and s2
    dragTo(100, 495); // gap between the rows
    expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(before);

    dragTo(835, 100); // first pixel of s2
    expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/s1", "h1/s3", "h1/s2"]);
  });

  it("the target is measured from the origin of the grid, not of the window", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2", "s3"]);
    mount(el, state);
    // The sidebar and the margin push the grid right and down in the window.
    const origin = { left: 300, top: 40, right: 1962, bottom: 1037, width: 1662, height: 997, x: 300, y: 40 };
    vi.spyOn(el.querySelector<HTMLElement>(".grid")!, "getBoundingClientRect").mockReturnValue({
      ...origin,
      toJSON: () => origin,
    });
    // From the second tile to a point that lies over the first in the grid
    // (x: 900 - 300 = 600 < 827, y: 520 - 40 = 480 < 495), but, without the
    // offset, over the second (x: 900 >= 835) or the wide third
    // (y: 520 >= 503).
    const head = tilesByPosition(el)[1].querySelector<HTMLElement>(".tile-head")!;
    pointer(head, "pointerdown", 1200, 60);
    pointer(head, "pointermove", 900, 520);
    pointer(head, "pointerup", 900, 520);
    expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/s2", "h1/s1", "h1/s3"]);
  });

  it("a maximize in the middle of a drag: only the visible tile can be the target, hidden ones have no place any more", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2", "s3"]);
    mount(el, state);
    const [first, second, third] = tilesByPosition(el);
    const head = first.querySelector<HTMLElement>(".tile-head")!;

    pointer(head, "pointerdown", 100, 10);
    pointer(head, "pointermove", 110, 10);
    // Ctrl+Shift+M during the drag: only s3 can still be seen, and it fills
    // the area.
    state.toggleMaximize(state.tiles[2].id);
    pointer(head, "pointermove", 1000, 100);
    expect(second.classList.contains("tile--drop-target")).toBe(false);
    expect(third.classList.contains("tile--drop-target")).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(el.querySelector(".tile--drag-source, .tile--drop-target")).toBeNull();
  });

  it("moveFocusedTile moves the focused tile and announces it; at the edge nothing happens", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2"]);
    const grid = mount(el, state);
    grid.moveFocusedTile(-1);
    expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/s2", "h1/s1"]);
    expect(liveText(el)).toBe("s2 moved to position 1");
    // A tile moved with the keyboard lights up as well (grid spec 2026-10-19
    // §6.2).
    const [moved, other] = tilesByPosition(el);
    expect(moved.querySelector(".tile-title")?.textContent).toBe("s2");
    expect(moved.classList.contains("tile--flash")).toBe(true);
    expect(other.classList.contains("tile--flash")).toBe(false);
    grid.moveFocusedTile(-1);
    expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/s2", "h1/s1"]);
  });

  it("at the edge the live region stays silent, also without a focused tile", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2"]);
    const grid = mount(el, state);
    grid.moveFocusedTile(1);
    expect(liveText(el)).toBe("");
    state.closeTile(state.tiles[0].id);
    state.closeTile(state.tiles[0].id);
    grid.moveFocusedTile(1);
    expect(liveText(el)).toBe("");
  });

  it("a swap sends every visible tile, also one whose place stays, through the debounced path once (grid spec 2026-10-19 §4.5)", () => {
    vi.useFakeTimers();
    try {
      const el = document.createElement("div");
      const state = stateWithTiles(["s1", "s2", "s3"]);
      mount(el, state);
      vi.advanceTimersByTime(300);
      hoisted.fitSpy.mockClear();
      state.swapTiles(state.tiles[0].id, state.tiles[2].id);
      vi.advanceTimersByTime(300);
      // All visible tiles go through the debounced path, also the middle one,
      // whose place stays. `terminal.ts` sends `resize_terminal` only for those
      // whose columns or rows change, also on a swap of tiles of the same
      // size; `terminal.test.ts` checks that no second `resize_terminal` goes
      // out for an unchanged size.
      expect(hoisted.fitSpy).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a swap of tiles of the same size changes no size (grid spec 2026-10-19 §10.1; terminal.ts then sends no resize_terminal)", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2"]);
    mount(el, state);
    const sizeById = (): Record<string, string> => {
      const sizes: Record<string, string> = {};
      for (const tile of Array.from(el.querySelectorAll<HTMLElement>(".tile"))) {
        sizes[tile.dataset.tileId ?? ""] = `${tile.style.width} x ${tile.style.height}`;
      }
      return sizes;
    };
    const before = sizeById();
    const [first, second] = state.tiles.map((tile) => tile.id);
    state.swapTiles(first, second);
    // The swap is real: the positions change, the sizes do not.
    expect(tilesByPosition(el).map((tile) => tile.dataset.tileId)).toEqual([String(second), String(first)]);
    expect(sizeById()).toEqual(before);
  });

  it("passes the two menu items for moving to the terminal, greyed out at the edge", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2"]);
    mount(el, state);
    const options = hoisted.mountTerminalSpy.mock.calls[0][4] as {
      onMoveTile: (delta: 1 | -1) => void;
      canMoveTile: (delta: 1 | -1) => boolean;
      menuTexts: { items: Record<string, { label: string; shortcut?: string }> };
    };
    expect(options.canMoveTile(-1)).toBe(false);
    expect(options.canMoveTile(1)).toBe(true);
    expect(options.menuTexts.items.moveLater).toEqual({ label: "Move to next position", shortcut: "Ctrl+Shift+PageDown" });
    options.onMoveTile(1);
    expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/s2", "h1/s1"]);
  });

  it("the move items of the last tile: earlier works, later does not, and the earlier item has its label and shortcut", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2"]);
    mount(el, state);
    const options = hoisted.mountTerminalSpy.mock.calls[1][4] as {
      onMoveTile: (delta: 1 | -1) => void;
      canMoveTile: (delta: 1 | -1) => boolean;
      menuTexts: { items: Record<string, { label: string; shortcut?: string }> };
    };
    expect(options.canMoveTile(-1)).toBe(true);
    expect(options.canMoveTile(1)).toBe(false);
    expect(options.menuTexts.items.moveEarlier).toEqual({ label: "Move to previous position", shortcut: "Ctrl+Shift+PageUp" });
    options.onMoveTile(-1);
    expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/s2", "h1/s1"]);
    expect(liveText(el)).toBe("s2 moved to position 1");
  });
});

describe("mountGrid: finding a tile again (grid spec 2026-10-19 §6.2, §6.3)", () => {
  it("revealTile lights up the outline for 600 ms and names number and session", () => {
    vi.useFakeTimers();
    try {
      const el = document.createElement("div");
      const state = stateWithTiles(["s1", "s2"]);
      const grid = mount(el, state);
      const second = tilesByPosition(el)[1];
      grid.revealTile(state.tiles[1].id);
      expect(second.classList.contains("tile--flash")).toBe(true);
      expect(el.querySelector(".ab-visually-hidden[aria-live]")?.textContent).toBe("Terminal 2: s2");
      vi.advanceTimersByTime(599);
      expect(second.classList.contains("tile--flash")).toBe(true);
      vi.advanceTimersByTime(1);
      expect(second.classList.contains("tile--flash")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a second revealTile starts the 600 ms again; an unknown id does nothing", () => {
    vi.useFakeTimers();
    try {
      const el = document.createElement("div");
      const state = stateWithTiles(["s1", "s2"]);
      const grid = mount(el, state);
      const first = tilesByPosition(el)[0];
      grid.revealTile(state.tiles[0].id);
      vi.advanceTimersByTime(400);
      grid.revealTile(state.tiles[0].id);
      vi.advanceTimersByTime(400);
      expect(first.classList.contains("tile--flash")).toBe(true);
      vi.advanceTimersByTime(200);
      expect(first.classList.contains("tile--flash")).toBe(false);

      const live = el.querySelector(".ab-visually-hidden[aria-live]")!;
      live.textContent = "";
      grid.revealTile(999);
      expect(live.textContent).toBe("");
      expect(el.querySelector(".tile--flash")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the flash timer is cleared when the tile closes and when the grid is disposed", () => {
    vi.useFakeTimers();
    try {
      const state = stateWithTiles(["s1"]);
      const grid = mount(document.createElement("div"), state);
      const idle = vi.getTimerCount();
      grid.revealTile(state.tiles[0].id);
      expect(vi.getTimerCount()).toBe(idle + 1);
      state.closeTile(state.tiles[0].id);
      expect(vi.getTimerCount()).toBe(idle);

      const other = stateWithTiles(["s1"]);
      const second = mount(document.createElement("div"), other);
      second.revealTile(other.tiles[0].id);
      expect(vi.getTimerCount()).toBe(idle + 1);
      second.dispose();
      expect(vi.getTimerCount()).toBe(idle);
    } finally {
      vi.useRealTimers();
    }
  });

  it("when the tile with the keyboard focus closes, the tile that has the focus now gets it (grid spec 2026-10-19 §5.5)", () => {
    hoisted.focusMovesDom = true;
    const el = document.createElement("div");
    document.body.appendChild(el);
    try {
      const state = stateWithTiles(["s1", "s2"]);
      const grid = mount(el, state);
      grid.focusActiveTile();
      hoisted.focusSpy.mockClear();
      state.closeTile(state.tiles[1].id);
      expect(hoisted.focusSpy).toHaveBeenCalledExactlyOnceWith("s1");
    } finally {
      el.remove();
    }
  });

  // The neighbour is hidden and keeps its terminal (grid spec 2026-10-19
  // §8.1); it becomes visible in the same redraw that is to pass the focus on.
  it("when the maximized tile with the keyboard focus closes, the neighbour that is visible again gets it (grid spec 2026-10-19 §5.5)", () => {
    hoisted.focusMovesDom = true;
    const el = document.createElement("div");
    document.body.appendChild(el);
    try {
      const state = stateWithTiles(["s1", "s2"]);
      const grid = mount(el, state);
      state.toggleMaximize(state.tiles[1].id);
      grid.focusActiveTile();
      expect(tilesByPosition(el)[1].contains(document.activeElement)).toBe(true);
      hoisted.focusSpy.mockClear();
      state.closeTile(state.tiles[1].id);
      expect(hoisted.focusSpy).toHaveBeenCalledExactlyOnceWith("s1");
      expect(tilesByPosition(el)[0].contains(document.activeElement)).toBe(true);
      // Its own terminal, not a freshly mounted one.
      expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);
    } finally {
      el.remove();
    }
  });

  it("when a tile without the keyboard focus closes, the focus stays where it is", () => {
    hoisted.focusMovesDom = true;
    const el = document.createElement("div");
    document.body.appendChild(el);
    try {
      const state = stateWithTiles(["s1", "s2"]);
      mount(el, state);
      hoisted.focusSpy.mockClear();
      state.closeTile(state.tiles[1].id);
      expect(hoisted.focusSpy).not.toHaveBeenCalled();
    } finally {
      el.remove();
    }
  });

  // The focus changes in `AppState` already on close, so the neighbour's
  // `focusin` sees no change and would stay silent. Someone who follows the
  // focus with a screen reader would not learn in which terminal it lands.
  it("when the tile with the keyboard focus closes, the live region names the tile that gets it, without lighting up (grid spec 2026-10-19 §4.3, §5.5)", () => {
    hoisted.focusMovesDom = true;
    const el = document.createElement("div");
    document.body.appendChild(el);
    try {
      const state = stateWithTiles(["s1", "s2", "s3"]);
      const grid = mount(el, state);
      state.focusTile(state.tiles[1].id);
      grid.focusActiveTile();
      expect(tilesByPosition(el)[1].contains(document.activeElement)).toBe(true);
      const live = el.querySelector<HTMLElement>(".ab-visually-hidden[aria-live]")!;
      live.textContent = "";

      state.closeTile(state.tiles[1].id);

      // s3 moves up from position 3 to 2, and the announcement names the new
      // number.
      const neighbour = tilesByPosition(el)[1];
      expect(neighbour.querySelector(".tile-title")?.textContent).toBe("s3");
      expect(neighbour.contains(document.activeElement)).toBe(true);
      expect(live.textContent).toBe("Terminal 2: s3");
      expect(el.querySelector(".tile--flash")).toBeNull();
    } finally {
      el.remove();
    }
  });

  it("when the maximized tile with the keyboard focus closes, the live region names the neighbour that is visible again", () => {
    hoisted.focusMovesDom = true;
    const el = document.createElement("div");
    document.body.appendChild(el);
    try {
      const state = stateWithTiles(["s1", "s2"]);
      const grid = mount(el, state);
      state.toggleMaximize(state.tiles[1].id);
      grid.focusActiveTile();
      const live = el.querySelector<HTMLElement>(".ab-visually-hidden[aria-live]")!;
      live.textContent = "";

      state.closeTile(state.tiles[1].id);

      expect(live.textContent).toBe("Terminal 1: s1");
      expect(el.querySelector(".tile--flash")).toBeNull();
    } finally {
      el.remove();
    }
  });

  // A hidden tile keeps its terminal as well (grid spec 2026-10-19 §8.1), and
  // on close `AppState` hands the focus to the neighbour, visible or not. But
  // the keyboard focus follows only a visible one (as in `focusActiveTile`),
  // and the live region names none that nobody sees. A browser takes the
  // keyboard focus away from a hidden tile, jsdom does not: there it stays in
  // s2, and the test reaches the path. If the maximized tile closes, the
  // maximize ends and all tiles are visible (the test above).
  it("when a hidden tile that still holds the keyboard focus closes, the hidden neighbour does not get it, and the live region does not announce it", () => {
    hoisted.focusMovesDom = true;
    const el = document.createElement("div");
    document.body.appendChild(el);
    try {
      const state = stateWithTiles(["s1", "s2", "s3"]);
      const grid = mount(el, state);
      state.focusTile(state.tiles[1].id);
      grid.focusActiveTile();
      // s1 maximized: s2 and s3 are hidden, and the focus is still in s2.
      state.toggleMaximize(state.tiles[0].id);
      expect(tilesByPosition(el)[1].contains(document.activeElement)).toBe(true);
      const live = el.querySelector<HTMLElement>(".ab-visually-hidden[aria-live]")!;
      live.textContent = "";
      hoisted.focusSpy.mockClear();

      state.closeTile(state.tiles[1].id);

      // The focus in `AppState` goes to s3, which is hidden ...
      expect(state.focusedTile).toBe(state.tiles[1].id);
      expect(state.visibleTileIds()).toEqual([state.tiles[0].id]);
      // ... its terminal stays but does not get it, and nothing announces s3.
      expect(hoisted.focusSpy).not.toHaveBeenCalled();
      expect(live.textContent).toBe("");
    } finally {
      el.remove();
    }
  });

  it("when a tile closes without moving the keyboard focus, the live region announces nothing", () => {
    hoisted.focusMovesDom = true;
    const el = document.createElement("div");
    const outside = document.createElement("button");
    document.body.append(el, outside);
    try {
      const state = stateWithTiles(["s1", "s2", "s3"]);
      const grid = mount(el, state);
      const live = el.querySelector<HTMLElement>(".ab-visually-hidden[aria-live]")!;

      // The focus is outside the grid (say, in the sidebar), and the tile that
      // has the focus in `AppState` closes.
      outside.focus();
      live.textContent = "";
      state.closeTile(state.tiles[2].id);
      expect(state.focusedTile).toBe(state.tiles[1].id);
      expect(document.activeElement).toBe(outside);
      expect(live.textContent).toBe("");

      // The focus is in a tile that stays, and another one closes.
      state.focusTile(state.tiles[0].id);
      grid.focusActiveTile();
      expect(tilesByPosition(el)[0].contains(document.activeElement)).toBe(true);
      live.textContent = "";
      state.closeTile(state.tiles[1].id);
      expect(tilesByPosition(el)[0].contains(document.activeElement)).toBe(true);
      expect(live.textContent).toBe("");
    } finally {
      el.remove();
      outside.remove();
    }
  });

  it("when the keyboard focus moves into another tile, the live region names number and session, without lighting up (grid spec 2026-10-19 §4.3)", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2"]);
    mount(el, state);
    const live = el.querySelector<HTMLElement>(".ab-visually-hidden[aria-live]")!;
    const first = tilesByPosition(el)[0];
    live.textContent = "";
    // Say, by Tab from the second tile into the first.
    first.querySelector(".tile-terminal")!.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(state.focusedTile).toBe(state.tiles[0].id);
    expect(live.textContent).toBe("Terminal 1: s1");
    expect(first.classList.contains("tile--flash")).toBe(false);
    // If the focus was in this tile already (a choice, Ctrl+Shift+1-9, the
    // header), another `focusin` announces nothing twice.
    live.textContent = "";
    first.querySelector(".tile-terminal")!.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(live.textContent).toBe("");
  });
});

describe("mountGrid: a double click on the tile header maximizes (grid spec 2026-10-19 §5.4, §5.6)", () => {
  it("maximizes the tile on a double click on the header", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");
    const el = document.createElement("div");
    mount(el, state);

    const head = tilesByPosition(el)[0].querySelector<HTMLDivElement>(".tile-head");
    head?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));

    expect(state.maximizedTile).toBe(state.tiles[0].id);
  });

  it("does NOT maximize as well when the double click lands on a header button", () => {
    // Otherwise a double click on Close would maximize the tile at the same
    // time: two effects for one gesture.
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");
    const el = document.createElement("div");
    mount(el, state);

    // The last `.tile-btn` in the header is the Close button (see the order
    // in which `buildTile` in `grid.ts` builds them: Maximize before Close).
    const closeBtn = tilesByPosition(el)[0].querySelector<HTMLButtonElement>(".tile-acts .tile-btn:last-child");
    closeBtn?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));

    expect(state.maximizedTile).toBeNull();
  });
});

// Maximizing hides the other tiles, and their terminals stay (grid spec
// 2026-10-19 §8.1). Ctrl+Shift+M acts on the focused tile in `AppState`, and
// Ctrl+Shift+W on the terminal that has the keyboard focus (`terminal.ts`);
// both must be the button's tile, not one it is about to hide. A press on a
// header button does not set the focus itself (`pointerdown` leaves the
// buttons out), and `click()`, say from assistive technology, does not focus
// the button on every path.
describe("mountGrid: the maximize button focuses its tile first (grid spec 2026-10-19 §8.1)", () => {
  /** The maximize/restore button of the tile at `position` (the first button
   * in the header, before Close). */
  function maximizeButton(el: HTMLElement, position: number): HTMLButtonElement {
    return tilesByPosition(el)[position].querySelector<HTMLButtonElement>(".tile-btn")!;
  }

  it("with tile 1 focused, the button of tile 3 makes tile 3 the focused and maximized one; its terminal gets the keyboard focus, and the announcement names the maximize", () => {
    const state = stateWithTiles(["s1", "s2", "s3"]);
    const el = document.createElement("div");
    mount(el, state);
    state.focusTile(state.tiles[0].id);
    expect(state.focusedTile).toBe(state.tiles[0].id);
    hoisted.focusSpy.mockClear();
    const live = el.querySelector<HTMLElement>('.tile-grid-view > .ab-visually-hidden[aria-live="polite"]')!;
    // Every setting of the text makes a record: so a second announcement
    // shows up, which the text alone would not reveal.
    const writes = new MutationObserver(() => {});
    writes.observe(live, { childList: true });
    try {
      writes.takeRecords();

      maximizeButton(el, 2).click();

      expect(state.maximizedTile).toBe(state.tiles[2].id);
      expect(state.focusedTile).toBe(state.tiles[2].id);
      expect(hoisted.focusSpy).toHaveBeenCalledExactlyOnceWith("s3");
      // The maximize announcement names the tile already; choosing the tile
      // announces nothing before it, since that would be overwritten at once.
      expect(live.textContent).toBe("Terminal 3 maximized. Press Ctrl+Shift+M to restore.");
      expect(writes.takeRecords().filter((record) => record.addedNodes.length > 0)).toHaveLength(1);
    } finally {
      writes.disconnect();
    }
  });

  it("the button of the maximized tile restores and leaves that tile focused, even if the focus in AppState was elsewhere", () => {
    const state = stateWithTiles(["s1", "s2", "s3"]);
    const el = document.createElement("div");
    mount(el, state);
    state.toggleMaximize(state.tiles[2].id);
    state.focusTile(state.tiles[0].id);
    expect(state.visibleTileIds()).toEqual([state.tiles[2].id]);

    maximizeButton(el, 2).click();

    expect(state.maximizedTile).toBeNull();
    expect(state.focusedTile).toBe(state.tiles[2].id);
  });

  it("a tile without a terminal (its host has failed) is focused and maximized as well", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.upsertHost({ ...makeHost("h2", "vm-2"), state: "failed", error: "gone" });
    state.setSessions("h1", ["s1"]);
    state.setSessions("h2", ["s2"]);
    state.openSession("h1", "s1");
    state.openSession("h2", "s2");
    const el = document.createElement("div");
    mount(el, state);
    // Only s1 has a terminal: the host of s2 has failed.
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(1);
    state.focusTile(state.tiles[0].id);
    hoisted.focusSpy.mockClear();

    maximizeButton(el, 1).click();

    expect(state.maximizedTile).toBe(state.tiles[1].id);
    expect(state.focusedTile).toBe(state.tiles[1].id);
    expect(hoisted.focusSpy).not.toHaveBeenCalled();
  });
});

describe("mountGrid: the empty state 'host connected, no session' (design system §5.6, UI v2 spec §10)", () => {
  it("shows the card instead of empty tile frames; its button asks main.ts where the session should go", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    const el = document.createElement("div");
    const onNewSession = vi.fn();
    mount(el, state, { onNewSession });

    // NO empty tile frames (design system §5.6): `.grid` itself is hidden,
    // not only empty.
    expect(el.querySelector<HTMLElement>(".grid")?.hidden).toBe(true);
    const card = el.querySelector<HTMLElement>(".grid-empty-card");
    expect(card).not.toBeNull();
    expect(el.querySelector<HTMLElement>(".grid-empty")?.hidden).toBe(false);
    expect(card?.textContent).toContain("No terminal open");

    const button = card?.querySelector("button") as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    button.click();
    // The target host is chosen by the same chain as Ctrl+Shift+N (UX spec
    // §7.9, `main.ts`), not by this grid; otherwise the tooltip
    // "New session (Ctrl+Shift+N)" would not be true.
    expect(onNewSession).toHaveBeenCalledTimes(1);
    expect(onNewSession).toHaveBeenCalledWith();
  });

  it("hides the card again as soon as a session fills a visible tile", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    const el = document.createElement("div");
    mount(el, state);

    expect(el.querySelector<HTMLElement>(".grid-empty")?.hidden).toBe(false);

    state.openSession("h1", "s1");

    expect(el.querySelector<HTMLElement>(".grid-empty")?.hidden).toBe(true);
    expect(el.querySelector<HTMLElement>(".grid")?.hidden).toBe(false);
  });
});

describe("mountGrid: the lock strip on locked input (design system §8.3)", () => {
  it("shows the lock strip only AFTER locking, with text, not only colour", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");
    const el = document.createElement("div");
    mount(el, state);

    const strip = tilesByPosition(el)[0].querySelector<HTMLElement>(".tile-lock");
    expect(strip).not.toBeNull();
    // Precondition, checked explicitly: the strip is in the DOM already (the
    // same pattern as `focusedFlag`), but hidden. Otherwise the comparison
    // below would check only "exists now", not "became visible".
    expect(strip?.hidden).toBe(true);

    state.lockInput("h1", "s1");

    expect(strip?.hidden).toBe(false);
    // Constraint 3 of the design system (no state by colour alone): the TEXT
    // is what really carries it, not the class `.tile-lock` or its colour.
    expect(strip?.textContent).toContain("Disconnected");
    // And it does NOT promise that the session keeps running: the same strip
    // also appears when `open_terminal` was refused ("this session no longer
    // exists" is the most common reason there) and when a tile cannot mount
    // because its host has failed. An unconditional "keeps running on the
    // host" would contradict the banner next to it, which says "may have
    // ended" at the same moment.
    expect(strip?.textContent).not.toContain("keeps running");
    // And POSITIVELY, or nothing pins the key: a mere `not.toContain` check
    // stays true even when the text is replaced by nonsense.
    expect(strip?.textContent).toContain(
      "This terminal lost its connection to the session. Reconnect to continue — if the session has ended, you'll see why.",
    );
    // The message must not blame the HOST. Measured, that is wrong in the
    // common case: the host answers, the session list comes through, other
    // tiles of the same host go on working. What was lost is ONE channel.
    expect(strip?.textContent).not.toContain("Connection to");
    // And it names the way back instead of only stating a state.
    expect(strip?.textContent).toContain("Reconnect");
  });

  // In a narrow tile the message is cut short on one line (styles.css); its
  // full text is in the tooltip, on every path that sets it: connection
  // lost, session ended, unlocked again.
  it("the full text of the message is its tooltip, also when the reason changes", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");
    const el = document.createElement("div");
    mount(el, state);
    const message = () => tilesByPosition(el)[0].querySelector<HTMLElement>(".tile-lock > .tile-lock-message")!;
    expect(message().hasAttribute("title")).toBe(false);

    state.lockInput("h1", "s1");
    const lost = `${en["tile.inputLocked"]} — ${en["terminal.connectionLost"]}`;
    expect(message().textContent).toBe(lost);
    expect(message().title).toBe(lost);

    state.setSessionRecords("h1", [{ name: "s1", status: "ended", statusReason: "tmux server was replaced" }]);
    const ended = `${en["tile.inputLocked"]} — ${en["terminal.sessionEnded"]}`;
    expect(message().textContent).toBe(ended);
    expect(message().title).toBe(ended);

    state.applyInputLocks([], ["h1/s1"]);
    expect(message().hasAttribute("title")).toBe(false);
  });
});

describe("mountGrid: Reconnect in the lock strip (design system §8.3, item 2)", () => {
  it("reattaches in place: position, focus and maximize stay, and the lock goes (grid spec 2026-10-19 §5.8)", () => {
    vi.useFakeTimers();
    try {
      const state = stateWithTiles(["s1", "s2", "s3"]);
      const el = document.createElement("div");
      mount(el, state);
      const middle = state.tiles[1].id;
      state.focusTile(middle);
      state.toggleMaximize(middle);
      state.lockInput("h1", "s2");
      const mounts = hoisted.mountTerminalSpy.mock.calls.length;
      const disposals = hoisted.disposeSpy.mock.calls.length;
      // Clear the pending refits of maximizing and locking.
      vi.advanceTimersByTime(300);
      hoisted.fitSpy.mockClear();
      // A primitive snapshot at the moment of the mount (see "a new tile
      // mounts with its final geometry").
      let stripHiddenAtMount: HTMLElement["hidden"] | undefined;
      hoisted.mountTerminalSpy.mockImplementationOnce((container: HTMLElement) => {
        stripHiddenAtMount = container.closest(".tile")?.querySelector<HTMLElement>(".tile-lock")?.hidden;
      });

      el.querySelector<HTMLButtonElement>(`.tile[data-tile-id="${middle}"] .tile-lock-reconnect`)!.click();

      expect(state.tiles[1].id).toBe(middle);
      expect(state.focusedTile).toBe(middle);
      expect(state.maximizedTile).toBe(middle);
      expect(hoisted.mountTerminalSpy.mock.calls.length).toBe(mounts + 1);
      expect(hoisted.disposeSpy.mock.calls.length).toBe(disposals + 1);
      expect(state.hosts[0].sessions.find((row) => row.name === "s2")?.inputLocked).toBe(false);
      // The fresh terminal measures without the 32 px strip and so reports
      // its final size with `open_terminal`; no refit after that (grid spec
      // 2026-10-19 §4.5).
      expect(stripHiddenAtMount).toBe(true);
      vi.advanceTimersByTime(300);
      expect(hoisted.fitSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

// `openSession` must not clear `inputLocked` of a session that is in a tile
// already. Nothing is mounted again then (`reconcile` exits early on the same
// key and runtime ID), so the `TerminalHandle` keeps `disableStdin = true`.
// Clearing the lock would leave a terminal that looks normal and swallows
// every keystroke, with the chip, the strip, `.locked` and "Reconnect" (the
// only way back) gone. Such a call comes from a click on the session row in
// the sidebar, Enter in quick open and Ctrl+Shift+A: all of them end in
// `AppState.openSession`.
describe("mountGrid: the lock and the real input state must not drift apart", () => {
  it("keeps the lock, the strip and Reconnect when a locked session that is visible already is chosen again: nothing is mounted again", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");
    const el = document.createElement("div");
    mount(el, state);
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(1);

    state.lockInput("h1", "s1");
    const tile = tilesByPosition(el)[0];
    const strip = tile.querySelector<HTMLElement>(".tile-lock") as HTMLElement;
    // Precondition: locked, and the strip shown.
    expect(strip.hidden).toBe(false);
    expect(tile.classList.contains("locked")).toBe(true);

    // A click on the session row (`sidebar.ts`) or Ctrl+Shift+A: both end in
    // exactly this call.
    state.openSession("h1", "s1");

    // No second mount, no dispose: the same channel as before, with the same
    // `disableStdin`. THAT is why the lock must stay; without this check the
    // one below would be only half the statement.
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(1);
    expect(hoisted.disposeSpy).not.toHaveBeenCalled();

    expect(state.hosts[0].sessions[0].inputLocked).toBe(true);
    expect(tile.classList.contains("locked")).toBe(true);
    expect(strip.hidden).toBe(false);
    // The way back stays reachable: it sits IN the strip and would go with
    // it.
    expect(strip.querySelector<HTMLButtonElement>(".tile-lock-reconnect")?.textContent).toBe(
      "Reconnect",
    );
  });

  it("still clears the lock when the session is really mounted afresh in a tile", () => {
    // The other half of the same rule: without it, "the lock stays" would be
    // met even if the lock NEVER went away again, and the strip would then
    // claim a lock on a fresh channel that has none.
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");
    const el = document.createElement("div");
    mount(el, state);

    state.lockInput("h1", "s1");
    // Merely choosing changes nothing (the test above) ...
    state.openSession("h1", "s1");
    expect(state.hosts[0].sessions[0].inputLocked).toBe(true);

    // ... a fresh channel does. Maximizing and restoring mount nothing (grid
    // spec 2026-10-19 §8.1); the host's new connection mounts afresh (UX spec
    // §5.4): the runtime ID arrives while the host is still "connecting", and
    // the mount comes on "connected".
    state.setHostState("h1", "connecting");
    state.setRuntimeId("h1", "r-h1-new");
    state.setHostState("h1", "connected");
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);

    expect(state.hosts[0].sessions[0].inputLocked).toBe(false);
    expect(tilesByPosition(el)[0].querySelector<HTMLElement>(".tile-lock")?.hidden).toBe(true);
  });
});

describe("mountGrid: connection loss", () => {
  it("reports a connection loss to the caller instead of setting the lock itself", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1"); // tile 0
    const onConnectionLost = vi.fn();
    mount(document.createElement("div"), state, { onConnectionLost });

    // The fifth argument of `mountTerminal` is the options object. Through
    // `length - 1` and not `at(-1)`: `at` is ES2022, and the `lib` of
    // `tsconfig.json` is ES2020 (`npm run build` would fail otherwise).
    const calls = hoisted.mountTerminalSpy.mock.calls;
    const opts = calls[calls.length - 1][4] as {
      onConnectionLost: () => void;
    };
    opts.onConnectionLost();

    // The host is alive: the tile reattaches itself silently (UX spec §5.5)
    // and says so with the third argument.
    expect(onConnectionLost).toHaveBeenCalledWith("h1", "s1", true, "app");
    // The view must NOT set the lock itself. If it did as well, there would
    // be two ways to the same state, and only one of them would run the probe
    // in `main.ts`.
    expect(state.hosts[0].sessions[0].inputLocked).toBe(false);
  });
});

// When a tile loses its channel while its host's connection is alive
// (typically through the backend's 30 s watchdog while the window is
// minimized), it reattaches itself up to three times, after 0.5, 2 and 5 s,
// with a fresh `open_terminal` like the "Reconnect" button (UX spec §5.5).
// Meanwhile the header shows the quiet notice "Reconnecting…" instead of the
// lock strip.
describe("mountGrid: silent reattach (UX spec §5.5)", () => {
  interface MountOptionsLike {
    onConnectionLost: () => void;
    onOpenFailed: () => void;
    onOpened?: () => void;
  }

  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers();
    // A series that gives up after three failures reports the last error in
    // the console, or in the banner at a channel limit (`giveUpReattach`).
    // The console is silenced so that the test log stays clean.
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    warn.mockRestore();
    Reflect.deleteProperty(document, "hidden");
  });

  function setHidden(value: boolean): void {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => value });
  }

  function mounts(): number {
    return hoisted.mountTerminalSpy.mock.calls.length;
  }

  /** The options of the terminal mounted last. */
  function lastOpts(): MountOptionsLike {
    const calls = hoisted.mountTerminalSpy.mock.calls;
    return calls[calls.length - 1][4] as MountOptionsLike;
  }

  /** The error callback (`onError`) of the terminal mounted last. */
  function lastOnError(): (error: TerminalError) => void {
    const calls = hoisted.mountTerminalSpy.mock.calls;
    return calls[calls.length - 1][3] as (error: TerminalError) => void;
  }

  function setup(
    opts: Partial<GridOptions> = {},
    before?: (state: AppState) => void,
  ): { state: AppState; el: HTMLElement; options: GridOptions } {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    before?.(state);
    state.openSession("h1", "s1");
    const el = document.createElement("div");
    const options: GridOptions = {
      onTerminalError: vi.fn(),
      onCloseTerminal: vi.fn(),
      onReconnectHost: vi.fn(),
      onNewSession: vi.fn(),
      onConnectionLost: vi.fn(),
      // As in `main.ts`: a refused open locks the input.
      onTerminalOpenFailed: vi.fn((hostId: string, name: string) => state.lockInput(hostId, name)),
      onTerminalCapacity: vi.fn(),
      ...opts,
    };
    mount(el, state, options);
    return { state, el, options };
  }

  function quiet(el: HTMLElement): HTMLElement {
    return tilesByPosition(el)[0].querySelector<HTMLElement>(".tile-quiet")!;
  }
  function strip(el: HTMLElement): HTMLElement {
    return tilesByPosition(el)[0].querySelector<HTMLElement>(".tile-lock")!;
  }

  it("with a live host, reattaches silently after 500 ms and shows Reconnecting… meanwhile", () => {
    const { state, el, options } = setup();
    expect(mounts()).toBe(1);
    expect(quiet(el).hidden).toBe(true);

    lastOpts().onConnectionLost();

    expect(options.onConnectionLost).toHaveBeenCalledWith("h1", "s1", true, "app");
    expect(quiet(el).hidden).toBe(false);
    expect(quiet(el).textContent).toBe("Reconnecting…");
    expect(quiet(el).querySelector(".ind-connecting")).not.toBeNull();
    // Instead of the lock strip, not in addition to it.
    expect(strip(el).hidden).toBe(true);
    expect(tilesByPosition(el)[0].querySelector<HTMLElement>(".tile-lock-chip")!.hidden).toBe(true);
    expect(state.hosts[0].sessions[0].inputLocked).toBe(false);
    // While the notice shows, the grid locks the input itself.
    expect(hoisted.inputLockedByMount[0]).toBe(true);

    vi.advanceTimersByTime(499);
    expect(mounts()).toBe(1);
    vi.advanceTimersByTime(1);
    // The same path as "Reconnect": the old handle goes and a fresh one
    // comes, in the same tile, without a change of place.
    expect(hoisted.disposeSpy).toHaveBeenCalledTimes(1);
    expect(mounts()).toBe(2);
    expect(state.tiles[0].sessionKey).toBe("h1/s1");
    // The input stays locked until the new channel is attached.
    expect(hoisted.inputLockedByMount[1]).toBe(true);
    expect(quiet(el).hidden).toBe(false);

    lastOpts().onOpened?.();
    expect(quiet(el).hidden).toBe(true);
    expect(strip(el).hidden).toBe(true);
    expect(hoisted.inputLockedByMount[1]).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(mounts()).toBe(2);
    expect(options.onTerminalOpenFailed).not.toHaveBeenCalled();
  });

  it("waits for visibilitychange while the window is hidden", () => {
    const { el } = setup();
    setHidden(true);
    lastOpts().onConnectionLost();
    vi.advanceTimersByTime(60_000);
    expect(mounts()).toBe(1);
    expect(quiet(el).hidden).toBe(false);

    setHidden(false);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(mounts()).toBe(2);
  });

  it("after three failures shows the lock strip with Reconnect and does not report the errors as a banner", () => {
    const { state, el, options } = setup();
    lastOpts().onConnectionLost();
    for (const [attempt, delay] of [500, 2000, 5000].entries()) {
      const before = mounts();
      vi.advanceTimersByTime(delay - 1);
      expect(mounts()).toBe(before);
      vi.advanceTimersByTime(1);
      expect(mounts()).toBe(before + 1);
      // What `terminal.ts` reports for a refused open: first `onError`, then
      // `onOpenFailed`. Both stay quiet while the series runs.
      lastOnError()({ kind: "open", detail: `attempt ${attempt + 1}: tmux binding query failed (exit 1)` });
      lastOpts().onOpenFailed();
    }
    expect(options.onTerminalError).not.toHaveBeenCalled();
    // The reason of the last attempt goes to the console, for diagnosis.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("attempt 3: tmux binding query failed (exit 1)");
    expect(options.onTerminalOpenFailed).toHaveBeenCalledTimes(1);
    expect(options.onTerminalOpenFailed).toHaveBeenCalledWith("h1", "s1", "app");
    expect(state.hosts[0].sessions[0].inputLocked).toBe(true);
    expect(quiet(el).hidden).toBe(true);
    expect(strip(el).hidden).toBe(false);
    const reconnect = strip(el).querySelector<HTMLButtonElement>(".tile-lock-reconnect")!;
    expect(reconnect.hidden).toBe(false);
    expect(reconnect.textContent).toBe("Reconnect");
    vi.advanceTimersByTime(60_000);
    expect(mounts()).toBe(4);
  });

  it("a series that ends at a channel limit: the banner shows the sentence with the raw text, and the lock stays (grid spec 2026-10-19 §8.3)", () => {
    const { state, el, options } = setup();
    lastOpts().onConnectionLost();
    const detail = "Terminal operation failed during Admission: Capacity";
    for (const delay of [500, 2000, 5000]) {
      vi.advanceTimersByTime(delay);
      lastOnError()({ kind: "open", detail });
      lastOpts().onOpenFailed();
    }
    expect(options.onTerminalError).toHaveBeenCalledExactlyOnceWith(
      "vm-1 has no free terminal channel right now. Close a terminal and try again.",
      detail,
    );
    expect(options.onTerminalCapacity).not.toHaveBeenCalled();
    expect(options.onTerminalOpenFailed).toHaveBeenCalledExactlyOnceWith("h1", "s1", "app");
    expect(state.hosts[0].sessions[0].inputLocked).toBe(true);
    expect(strip(el).hidden).toBe(false);
    // The reason is in the banner; the console stays silent.
    expect(warn).not.toHaveBeenCalled();
  });

  it("names no channel limit for a session that has ended meanwhile, even if an attempt failed at one", () => {
    const { state, el, options } = setup();
    lastOpts().onConnectionLost();
    vi.advanceTimersByTime(500);
    lastOnError()({ kind: "open", detail: "Terminal operation failed during Admission: Capacity" });
    lastOpts().onOpenFailed();
    // The status query has found by now that the session has ended.
    state.setSessionRecords("h1", [{ name: "s1", status: "ended", statusReason: "tmux server was replaced" }]);
    vi.advanceTimersByTime(2000);
    expect(options.onTerminalError).not.toHaveBeenCalled();
    expect(options.onTerminalOpenFailed).toHaveBeenCalledExactlyOnceWith("h1", "s1", "app");
    // The lock strip names the reason; the console stays silent.
    expect(strip(el).textContent).toContain("This session has ended on the host.");
    expect(warn).not.toHaveBeenCalled();
  });

  it("reports errors of an attached terminal as a banner again", () => {
    const { options } = setup();
    lastOpts().onConnectionLost();
    vi.advanceTimersByTime(500);
    lastOpts().onOpened?.();
    lastOnError()({ kind: "input", detail: "send_input failed" });
    expect(options.onTerminalError).toHaveBeenCalledWith(
      "Your typing didn't reach 's1'. Reconnect the terminal.",
      "send_input failed",
    );
  });

  it("for an ended session shows the lock strip with the reason and tries no more", () => {
    const { state, el, options } = setup();
    lastOpts().onConnectionLost();
    vi.advanceTimersByTime(500);
    lastOpts().onOpenFailed();
    // The status query has found by now that the session has ended.
    state.setSessionRecords("h1", [
      { name: "s1", status: "ended", statusReason: "bound session is absent from a complete inventory" },
    ]);
    vi.advanceTimersByTime(2000);
    // No second attempt: the lock strip names the reason, without "Reconnect".
    expect(mounts()).toBe(2);
    expect(options.onTerminalOpenFailed).toHaveBeenCalledWith("h1", "s1", "app");
    expect(quiet(el).hidden).toBe(true);
    expect(strip(el).hidden).toBe(false);
    expect(strip(el).textContent).toContain("This session has ended on the host.");
    expect(strip(el).textContent).not.toContain("lost its connection");
    expect(strip(el).querySelector<HTMLButtonElement>(".tile-lock-reconnect")!.hidden).toBe(true);
    expect(strip(el).querySelector<HTMLButtonElement>(".tile-lock-close")!.hidden).toBe(false);
    // The reason is in the strip; the console stays silent.
    expect(warn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(mounts()).toBe(2);
  });

  // `kill-session` and a `new-session` of the same name: the probe after the
  // loss reads the list again, and a new session now has that name. A
  // reattach by name would attach the tile to it. The name is never the
  // identity (`replacedSince` in `app-state.ts`): the old session has ended.
  describe("a new session of the same name", () => {
    const bound = { name: "s1", sessionId: 1, serverPid: 50, serverStartTime: 1000 };
    const bindOld = (state: AppState): void => state.setSessionRecords("h1", [bound]);

    function expectEnded(el: HTMLElement): void {
      expect(quiet(el).hidden).toBe(true);
      expect(strip(el).hidden).toBe(false);
      expect(strip(el).textContent).toContain("This session has ended on the host.");
      expect(strip(el).textContent).not.toContain("lost its connection");
      expect(strip(el).querySelector<HTMLButtonElement>(".tile-lock-reconnect")!.hidden).toBe(true);
    }

    it("does not attach to a new session of the same name, and calls the old one ended", () => {
      const { state, el, options } = setup({}, bindOld);
      lastOpts().onConnectionLost();
      state.setSessionRecords("h1", [
        { ...bound, sessionId: 9, status: "unknown", statusReason: "no agent source is attached yet" },
      ]);
      vi.advanceTimersByTime(60_000);
      expect(mounts()).toBe(1);
      expect(options.onTerminalOpenFailed).toHaveBeenCalledExactlyOnceWith("h1", "s1", "app");
      expectEnded(el);
      expect(warn).not.toHaveBeenCalled();
    });

    it("gives up when the new session shows in the list only after a failed attempt", () => {
      const { state, el, options } = setup({}, bindOld);
      lastOpts().onConnectionLost();
      vi.advanceTimersByTime(500);
      expect(mounts()).toBe(2);
      // The old pane is gone: the bound open fails.
      lastOnError()({ kind: "open", detail: "bound pane is gone" });
      lastOpts().onOpenFailed();
      state.setSessionRecords("h1", [{ ...bound, sessionId: 9 }]);
      vi.advanceTimersByTime(60_000);
      expect(mounts()).toBe(2);
      expect(options.onTerminalOpenFailed).toHaveBeenCalledExactlyOnceWith("h1", "s1", "app");
      expectEnded(el);
    });

    it("calls the session ended also when the same name is on a new tmux server", () => {
      const { state, el } = setup({}, bindOld);
      lastOpts().onConnectionLost();
      state.setSessionRecords("h1", [{ ...bound, serverStartTime: 2000 }]);
      vi.advanceTimersByTime(60_000);
      expect(mounts()).toBe(1);
      expectEnded(el);
    });

    it("reattaches when the identity is the same, and the new channel ends the notice", () => {
      const { state, el, options } = setup({}, bindOld);
      lastOpts().onConnectionLost();
      state.setSessionRecords("h1", [{ ...bound, status: "idle", statusReason: "agent is idle" }]);
      vi.advanceTimersByTime(500);
      expect(mounts()).toBe(2);
      lastOpts().onOpened?.();
      expect(quiet(el).hidden).toBe(true);
      expect(strip(el).hidden).toBe(true);
      expect(options.onTerminalOpenFailed).not.toHaveBeenCalled();
    });
  });

  it("does not attach an ended session at all and leaves the last output in place", () => {
    const { state, el } = setup();
    lastOpts().onConnectionLost();
    state.setSessionRecords("h1", [{ name: "s1", status: "ended", statusReason: "tmux server was replaced" }]);
    vi.advanceTimersByTime(500);
    expect(mounts()).toBe(1);
    expect(hoisted.disposeSpy).not.toHaveBeenCalled();
    expect(strip(el).textContent).toContain("This session has ended on the host.");
  });

  it("does not reattach when the host has no connection at the loss", () => {
    const { state, el, options } = setup();
    state.setHostState("h1", "failed", "gone");
    lastOpts().onConnectionLost();
    expect(options.onConnectionLost).toHaveBeenCalledWith("h1", "s1", false, "app");
    expect(quiet(el).hidden).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(mounts()).toBe(1);
  });

  it("stops when the host loses its connection during the wait", () => {
    const { state, el } = setup();
    lastOpts().onConnectionLost();
    state.lockInput("h1", "s1");
    state.setHostState("h1", "failed", "transport lost");
    expect(quiet(el).hidden).toBe(true);
    expect(strip(el).hidden).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(mounts()).toBe(1);
  });

  it("stops when the tile is closed", () => {
    const { state } = setup();
    lastOpts().onConnectionLost();
    state.closeTile(state.tiles[0].id);
    vi.advanceTimersByTime(60_000);
    expect(mounts()).toBe(1);
  });

  it("gives way to a lock that someone else sets", () => {
    const { state, el } = setup();
    lastOpts().onConnectionLost();
    expect(quiet(el).hidden).toBe(false);
    state.lockInput("h1", "s1");
    expect(quiet(el).hidden).toBe(true);
    expect(strip(el).hidden).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(mounts()).toBe(1);
  });

  it("clears a running series when the grid is disposed", () => {
    setup();
    lastOpts().onConnectionLost();
    activeHandles.splice(0).forEach((handle) => handle.dispose());
    vi.advanceTimersByTime(60_000);
    expect(mounts()).toBe(1);
  });

  // A hidden tile keeps its terminal and so its series as well (grid spec
  // 2026-10-19 §8.1). Its due attempt waits until it can be seen again: the
  // grid mounts nothing while it is hidden.
  it("a hidden tile that loses its channel shows Reconnecting… and reattaches only after restoring", () => {
    const state = stateWithTiles(["s1", "s2"]);
    const el = document.createElement("div");
    const onConnectionLost = vi.fn();
    mount(el, state, { onConnectionLost });
    // s2 maximized: s1 is hidden but keeps its terminal and channel.
    state.toggleMaximize(state.tiles[1].id);
    expect(mounts()).toBe(2);

    (hoisted.mountTerminalSpy.mock.calls[0][4] as MountOptionsLike).onConnectionLost();

    expect(onConnectionLost).toHaveBeenCalledWith("h1", "s1", true, "app");
    expect(state.hosts[0].sessions[0].inputLocked).toBe(false);
    expect(quiet(el).hidden).toBe(false);
    expect(quiet(el).textContent).toBe("Reconnecting…");
    expect(strip(el).hidden).toBe(true);
    // Hidden, it tries nothing, not even after all three waits.
    vi.advanceTimersByTime(60_000);
    expect(mounts()).toBe(2);
    expect(hoisted.disposeSpy).not.toHaveBeenCalled();
    expect(quiet(el).hidden).toBe(false);

    // Restore: the due attempt runs at once, in the same tile.
    state.toggleMaximize(state.tiles[1].id);
    expect(hoisted.disposeSpy).toHaveBeenCalledTimes(1);
    expect(mounts()).toBe(3);
    expect(hoisted.mountTerminalSpy.mock.calls[2][2]).toBe("s1");
    lastOpts().onOpened?.();
    expect(quiet(el).hidden).toBe(true);
    expect(strip(el).hidden).toBe(true);
  });

  it("after the restore, still waits for visibilitychange while the window is hidden", () => {
    const state = stateWithTiles(["s1", "s2"]);
    mount(document.createElement("div"), state);
    state.toggleMaximize(state.tiles[1].id);
    (hoisted.mountTerminalSpy.mock.calls[0][4] as MountOptionsLike).onConnectionLost();
    vi.advanceTimersByTime(500);

    setHidden(true);
    state.toggleMaximize(state.tiles[1].id);
    expect(mounts()).toBe(2);

    setHidden(false);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(mounts()).toBe(3);
    expect(hoisted.mountTerminalSpy.mock.calls[2][2]).toBe("s1");
  });

  it("reattaches with the current font size, not with 13", () => {
    setTerminalPrefs({ fontSize: 16 });
    setup();
    lastOpts().onConnectionLost();
    vi.advanceTimersByTime(500);
    expect(hoisted.fontSizeAtMount).toEqual([16, 16]);
    expect(terminalPrefs().fontSize).toBe(16);
    expect(hoisted.setFontSizeSpy).not.toHaveBeenCalledWith("s1", 13);
  });

  it("shows Reconnecting… instead of the lock strip while the host is being reconnected", () => {
    const { state, el } = setup();
    state.lockInput("h1", "s1");
    state.setHostState("h1", "failed", "transport lost");
    state.setHostReconnecting("h1", true);
    expect(quiet(el).hidden).toBe(false);
    expect(quiet(el).textContent).toBe("Reconnecting…");
    expect(strip(el).hidden).toBe(true);
    // No attempts of its own against a dead host.
    vi.advanceTimersByTime(60_000);
    expect(mounts()).toBe(1);
    // When the host's reconnect series gives up without a connection, the
    // lock strip with "Reconnect" shows again.
    state.setHostReconnecting("h1", false);
    expect(quiet(el).hidden).toBe(true);
    expect(strip(el).hidden).toBe(false);
  });

  /** Like xterm's helper textarea: a focused field in the tile's terminal
   * that `dispose()` removes with the terminal; afterwards the focus would be
   * on <body>. */
  function focusInsideTerminal(el: HTMLElement): void {
    const textarea = document.createElement("textarea");
    tilesByPosition(el)[0].querySelector(".tile-terminal")!.appendChild(textarea);
    textarea.focus();
    hoisted.disposeSpy.mockImplementationOnce(() => textarea.remove());
  }

  /** The focus needs a grid in the document; cleaned up afterwards. */
  function inDocument(el: HTMLElement, run: (outside: HTMLButtonElement) => void): void {
    const outside = document.createElement("button");
    document.body.append(el, outside);
    try {
      run(outside);
    } finally {
      el.remove();
      outside.remove();
    }
  }

  it.each(["inside", "outside"] as const)("keeps the focus on a silent reattach only if it was in the tile (%s)", (where) => {
    const { el } = setup();
    inDocument(el, (outside) => {
      if (where === "inside") focusInsideTerminal(el);
      else outside.focus();
      lastOpts().onConnectionLost();
      vi.advanceTimersByTime(500);
      expect(mounts()).toBe(2);
      if (where === "inside") {
        // The fresh channel of the same tile gets the focus back.
        expect(hoisted.focusSpy).toHaveBeenCalledTimes(1);
        expect(hoisted.focusSpy).toHaveBeenCalledWith("s1");
      } else {
        // Never taken: the focus stays where the user had it.
        expect(hoisted.focusSpy).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(outside);
      }
    });
  });

  it.each(["inside", "outside"] as const)("keeps the focus on the fresh mount for a new connection only if it was in the tile (%s)", (where) => {
    const { state, el } = setup();
    inDocument(el, (outside) => {
      if (where === "inside") focusInsideTerminal(el);
      else outside.focus();
      // As `main.ts` reconnects the host (UX spec §5.4): the transport is
      // lost, an attempt starts ("connecting"), the new runtime ID arrives
      // while the host is still "connecting" (the old channel goes already),
      // then "connected", and only now does the tile mount its fresh terminal.
      state.lockInput("h1", "s1");
      state.setHostState("h1", "failed", "transport lost");
      state.setHostState("h1", "connecting");
      state.setRuntimeId("h1", "r-h1-new");
      expect(hoisted.disposeSpy).toHaveBeenCalledTimes(1);
      expect(mounts()).toBe(1);
      state.setHostState("h1", "connected");
      expect(mounts()).toBe(2);
      if (where === "inside") {
        expect(hoisted.focusSpy).toHaveBeenCalledWith("s1");
      } else {
        expect(hoisted.focusSpy).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(outside);
      }
    });
  });

  it("locks the input of a tile that shows Reconnecting…, even without a loss report from its channel", () => {
    const { state } = setup();
    expect(hoisted.inputLockedByMount[0]).toBe(false);
    // The host loses its connection before the channel reports its loss.
    state.lockInput("h1", "s1");
    state.setHostState("h1", "failed", "transport lost");
    state.setHostReconnecting("h1", true);
    expect(hoisted.inputLockedByMount[0]).toBe(true);
    // The new connection mounts a fresh terminal; it takes input.
    state.setRuntimeId("h1", "r-h1-new");
    state.setHostState("h1", "connected");
    expect(mounts()).toBe(2);
    expect(hoisted.inputLockedByMount[1]).toBe(false);
  });

  it("locks the input of a tile with the lock strip until a fresh terminal comes", () => {
    const { state, el } = setup();
    state.lockInput("h1", "s1");
    expect(hoisted.inputLockedByMount[0]).toBe(true);
    strip(el).querySelector<HTMLButtonElement>(".tile-lock-reconnect")!.click();
    expect(mounts()).toBe(2);
    expect(hoisted.inputLockedByMount[1]).toBe(false);
  });
});

// At most four `open_terminal` calls per host run at once (grid spec 2026-10-19
// §8.1). The queue lives in `terminal-open-queue.ts`; the grid makes one per
// `mountGrid` and passes it to every terminal. A terminal reports on its own
// whether it waits for its slot (`onQueued`); meanwhile the quiet chip shows
// "Opening…", the tile carries `tile--opening`, and its input is locked. The
// queue, and how a terminal joins it, have their own tests; this block checks
// what the grid makes of the reports. For the sessions in
// `hoisted.queuedSessions`, the mock above reports the waiting while it mounts,
// as the real `mountTerminal` does with a full queue; the test grants the slot
// through the recorded options. This block does not need five tiles of one
// host: the queue sits in the real `mountTerminal`, which is mocked here.
describe("mountGrid: opening through the queue per host (grid spec 2026-10-19 §8.1)", () => {
  interface QueueOptions {
    openQueue: OpenQueue;
    onQueued: (queued: boolean) => void;
    onOpened: () => void;
    onConnectionLost: () => void;
  }

  /** The options of the mount with index `mountIndex`, as `grid.ts` passes
   * them. */
  function optionsOf(mountIndex: number): QueueOptions {
    return hoisted.mountTerminalSpy.mock.calls[mountIndex][4] as QueueOptions;
  }

  /** What the header of the tile at `position` shows: the text of the quiet
   * chip (`null` while it is hidden), whether the tile carries
   * `tile--opening`, and whether the lock strip shows. */
  function head(el: HTMLElement, position = 0): { quiet: string | null; opening: boolean; strip: boolean } {
    const tile = tilesByPosition(el)[position];
    const quiet = tile.querySelector<HTMLElement>(".tile-quiet")!;
    return {
      quiet: quiet.hidden ? null : quiet.textContent,
      opening: tile.classList.contains("tile--opening"),
      strip: !tile.querySelector<HTMLElement>(".tile-lock")!.hidden,
    };
  }

  /** The other direction from mounting: there a terminal reports its
   * waiting; here a disposed tile frees its slot, and the queue grants it to
   * a waiting terminal (`onQueued(false)`) synchronously in `dispose()`, so
   * INSIDE the redraw, in `syncViews` or in `reconcile`. The grid must not
   * redraw itself there (`rendering`): the tile's terminal is still in
   * `view.handle` then, so a nested pass would dispose it a second time, and
   * a tile that is due for a fresh mount would be mounted twice.
   *
   * Two tiles of one host: the terminal of s1 holds a slot of the queue, and
   * s2 waits behind it ("Opening…", input locked). When the grid disposes the
   * terminal of s1, the mock grants the slot (`hoisted.onDispose`):
   * synchronously as `onQueued(false)` to the options of s2, once, like
   * `release()` (without effect from the second call on). It does that also
   * where the real terminal would have given its slot back already: what is
   * checked is how the grid reacts to a grant in the middle of a pass, not
   * the bookkeeping of the queue (`terminal-open-queue.test.ts`,
   * `terminal.test.ts`).
   *
   * s2 reports its waiting only after it has mounted, outside any redraw
   * (another test in this block covers that case on its own). So the setup
   * does not depend on the case the other tests of this block check, a
   * terminal that waits as it mounts, and only the grant in the middle of a
   * pass is under test here. */
  function holderAndWaiter(): { state: AppState; el: HTMLElement } {
    const state = stateWithTiles(["s1", "s2"]);
    const el = document.createElement("div");
    mount(el, state);
    optionsOf(1).onQueued(true);
    let granted = false;
    hoisted.onDispose = (session) => {
      if (session !== "s1" || granted) return;
      granted = true;
      optionsOf(1).onQueued(false);
    };
    expect(head(el, 1)).toEqual({ quiet: "Opening…", opening: true, strip: false });
    expect(hoisted.inputLockedByMount).toEqual([false, true]);
    return { state, el };
  }

  it("a waiting tile shows Opening… with tile--opening already in the pass that mounts it, and takes no input while it waits", () => {
    hoisted.queuedSessions.add("s2");
    const state = stateWithTiles(["s1", "s2"]);
    state.hosts[0].sessions.forEach((s, i) => {
      s.sessionId = i + 1;
      s.status = "busy";
    });
    const el = document.createElement("div");
    mount(el, state);

    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);
    expect(head(el, 0)).toEqual({ quiet: null, opening: false, strip: false });
    expect(head(el, 1)).toEqual({ quiet: "Opening…", opening: true, strip: false });
    // The same form as "Reconnecting…": the spinner, and the text in
    // `.tile-chip-text`.
    const quiet = tilesByPosition(el)[1].querySelector<HTMLElement>(".tile-quiet")!;
    expect(quiet.querySelector(".ind-connecting")).not.toBeNull();
    expect(quiet.querySelector(".tile-chip-text")!.textContent).toBe("Opening…");
    // While the tile waits, no input goes out: the grid locks it
    // (`setInputLocked` -> `disableStdin`, `terminal.ts`); the other tile
    // stays free.
    expect(hoisted.inputLockedByMount).toEqual([false, true]);
    // Waiting is not a lock: the session entry does not change.
    expect(state.hosts[0].sessions.map((session) => session.inputLocked)).toEqual([false, false]);
    // Like "Reconnecting…", "Opening…" stands alone: the waiting tile shows
    // no agent pill, the other one does.
    expect(tilesByPosition(el)[0].querySelector(".tile-agent:not([hidden]) .st.st-busy")).not.toBeNull();
    expect(tilesByPosition(el)[1].querySelector(".tile-agent:not([hidden]) .st")).toBeNull();
  });

  it.each([
    ["onQueued(false)", (options: QueueOptions) => options.onQueued(false)],
    ["onOpened", (options: QueueOptions) => options.onOpened()],
  ] as const)("with %s, Opening… goes, without a new terminal and without a refit; the input is free again", (_name, grant) => {
    vi.useFakeTimers();
    try {
      hoisted.queuedSessions.add("s1");
      const el = document.createElement("div");
      mount(el, stateWithTiles(["s1"]));
      expect(head(el)).toEqual({ quiet: "Opening…", opening: true, strip: false });
      expect(hoisted.inputLockedByMount).toEqual([true]);

      // Outside any redraw, like the grant when another open of the same host
      // answers.
      grant(optionsOf(0));

      expect(head(el)).toEqual({ quiet: null, opening: false, strip: false });
      expect(hoisted.inputLockedByMount).toEqual([false]);
      expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(1);
      expect(hoisted.disposeSpy).not.toHaveBeenCalled();
      // The chip sits in the header: showing or hiding it changes no size.
      vi.advanceTimersByTime(300);
      expect(hoisted.fitSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("when a terminal reports its waiting only after it has mounted, the grid redraws", () => {
    const el = document.createElement("div");
    mount(el, stateWithTiles(["s1"]));
    expect(head(el)).toEqual({ quiet: null, opening: false, strip: false });

    optionsOf(0).onQueued(true);

    expect(head(el)).toEqual({ quiet: "Opening…", opening: true, strip: false });
    expect(hoisted.inputLockedByMount).toEqual([true]);
  });

  it("precedence: Reconnecting… before Disconnected before Opening…; the waiting outlasts both", () => {
    hoisted.queuedSessions.add("s1");
    const state = stateWithTiles(["s1"]);
    const el = document.createElement("div");
    mount(el, state);
    expect(head(el)).toEqual({ quiet: "Opening…", opening: true, strip: false });

    // Locked: the lock strip with the way back, no "Opening…".
    state.lockInput("h1", "s1");
    expect(head(el)).toEqual({ quiet: null, opening: false, strip: true });

    // The host is being reconnected: "Reconnecting…" comes before the lock.
    state.setHostState("h1", "failed", "transport lost");
    state.setHostReconnecting("h1", true);
    expect(head(el)).toEqual({ quiet: "Reconnecting…", opening: false, strip: false });

    state.setHostReconnecting("h1", false);
    expect(head(el)).toEqual({ quiet: null, opening: false, strip: true });

    // When both are gone and the terminal still waits, "Opening…" comes
    // back.
    state.setHostState("h1", "connected");
    state.applyInputLocks([], ["h1/s1"]);
    expect(head(el)).toEqual({ quiet: "Opening…", opening: true, strip: false });
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(1);
    // Waiting again, the tile again takes no input.
    expect(hoisted.inputLockedByMount).toEqual([true]);
  });

  it("every terminal of the grid gets the same queue (on mount, with Reconnect, on a silent reattach, on a new connection); a second grid gets its own", () => {
    vi.useFakeTimers();
    try {
      const state = stateWithTiles(["s1", "s2"]);
      const el = document.createElement("div");
      mount(el, state);
      // Reconnect in the lock strip of s1 (grid spec 2026-10-19 §5.8).
      state.lockInput("h1", "s1");
      tilesByPosition(el)[0].querySelector<HTMLButtonElement>(".tile-lock-reconnect")!.click();
      // Silent reattach of s2 (UX spec §5.5): the channel goes, and the
      // attempt comes after 500 ms.
      optionsOf(1).onConnectionLost();
      vi.advanceTimersByTime(500);
      // A new connection of the host mounts both again.
      state.setRuntimeId("h1", "r-h1-new");

      const calls = hoisted.mountTerminalSpy.mock.calls;
      expect(calls).toHaveLength(6);
      const queue = optionsOf(0).openQueue;
      expect(typeof queue.enter).toBe("function");
      for (let i = 0; i < calls.length; i++) {
        expect(optionsOf(i).openQueue, `Mount ${i}`).toBe(queue);
        expect(typeof optionsOf(i).onQueued, `Mount ${i}`).toBe("function");
      }

      // One queue per grid: a second grid has its own.
      mount(document.createElement("div"), stateWithTiles(["s1"]));
      expect(optionsOf(6).openQueue).not.toBe(queue);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("a new connection disposes the waiting tile's terminal along with its waiting; the fresh terminal waits only if it reports that itself", () => {
    hoisted.queuedSessions.add("s1");
    const state = stateWithTiles(["s1"]);
    const el = document.createElement("div");
    mount(el, state);
    expect(head(el).opening).toBe(true);

    hoisted.queuedSessions.delete("s1");
    state.setRuntimeId("h1", "r-h1-new");

    expect(hoisted.disposeSpy).toHaveBeenCalledTimes(1);
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);
    expect(hoisted.mountTerminalSpy.mock.calls[1][1]).toBe("r-h1-new");
    // In the same pass already: no "Opening…" from the disposed terminal.
    expect(head(el)).toEqual({ quiet: null, opening: false, strip: false });
    expect(hoisted.inputLockedByMount).toEqual([true, false]);
  });

  it("a grant for the disposed terminal no longer reaches the tile; after the reconnect the fresh terminal joins the queue itself", () => {
    hoisted.queuedSessions.add("s1");
    const state = stateWithTiles(["s1"]);
    const el = document.createElement("div");
    mount(el, state);
    expect(head(el).opening).toBe(true);

    // As `main.ts` reconnects the host (UX spec §5.4): the transport is lost
    // and the tile locked, an attempt starts, the new runtime ID arrives while
    // the host is still "connecting" (the waiting handle goes then), then
    // "connected".
    state.lockInput("h1", "s1");
    state.setHostState("h1", "failed", "transport lost");
    state.setHostState("h1", "connecting");
    state.setRuntimeId("h1", "r-h1-new");
    expect(hoisted.disposeSpy).toHaveBeenCalledTimes(1);
    expect(head(el)).toEqual({ quiet: null, opening: false, strip: true });
    state.setHostState("h1", "connected");
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);
    expect(optionsOf(1).openQueue).toBe(optionsOf(0).openQueue);
    expect(head(el)).toEqual({ quiet: "Opening…", opening: true, strip: false });

    // If a slot still came for the disposed terminal, that would change
    // nothing on the tile.
    optionsOf(0).onQueued(false);
    expect(head(el).opening).toBe(true);
    expect(hoisted.inputLockedByMount[1]).toBe(true);

    optionsOf(1).onQueued(false);
    expect(head(el)).toEqual({ quiet: null, opening: false, strip: false });
    expect(hoisted.inputLockedByMount[1]).toBe(false);
  });

  it("when the user closes the tile that holds a slot, the waiting one is free in the same pass, and the closed one is disposed exactly once (syncViews)", () => {
    const { state, el } = holderAndWaiter();

    // `syncViews` disposes the tile; its terminal frees the slot as it goes,
    // and the waiting neighbour learns of it in the middle of the pass.
    state.closeTile(state.tiles[0].id);

    // Exactly once: if the grid redrew in `setQueued` in the middle of
    // `syncViews`, it would still find the tile in `views` and dispose it a
    // second time.
    expect(hoisted.disposeSpy).toHaveBeenCalledTimes(1);
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);
    // The neighbour is at position 0 now and no longer waits: no Opening…,
    // no lock, already in the pass that closed the tile. The headers that
    // `render` computes after `syncViews` see the grant.
    expect(tilesByPosition(el)).toHaveLength(1);
    expect(head(el)).toEqual({ quiet: null, opening: false, strip: false });
    expect(hoisted.inputLockedByMount[1]).toBe(false);
  });

  it("when the tile that holds a slot reattaches silently, the waiting one is free in the same pass, and nothing is disposed or mounted twice (reconcile)", () => {
    vi.useFakeTimers();
    try {
      const { el } = holderAndWaiter();

      // Silent reattach of s1 (UX spec §5.5): the channel goes, the attempt
      // comes after 500 ms, and `attemptReattach` redraws exactly once. In
      // this pass `reconcile` disposes the old terminal and mounts a fresh one
      // in the same tile. The old one frees the slot as it goes; s2 (the same
      // host, stays mounted) learns of it in the middle of `reconcile`, after
      // its header was computed already. (The "Reconnect" button would not do
      // for this: `requestReconnect` redraws once more afterwards and would
      // quietly fix a header that the pass had failed to update.)
      optionsOf(0).onConnectionLost();
      vi.advanceTimersByTime(500);

      // Exactly one terminal disposed, exactly one mounted afresh. If the grid
      // redrew in `setQueued` in the middle of `reconcile`, the old terminal
      // would still be in `view.handle`: it would be disposed a second time,
      // and s1 would get a fresh terminal from the nested pass and at once
      // another one from the outer pass.
      expect(hoisted.disposeSpy).toHaveBeenCalledTimes(1);
      expect(hoisted.mountTerminalSpy.mock.calls.map((call) => call[2])).toEqual(["s1", "s2", "s1"]);
      expect(head(el, 0)).toEqual({ quiet: "Reconnecting…", opening: false, strip: false });
      // s2 no longer waits: `render` updates its header after `reconcile` and
      // frees its input, in the same pass, not through a later redraw.
      expect(head(el, 1)).toEqual({ quiet: null, opening: false, strip: false });
      expect(hoisted.inputLockedByMount[1]).toBe(false);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // Maximizing another tile hides a waiting one without disposing its terminal.
  // It keeps its place in the queue and gets the slot also while hidden
  // (`onQueued(false)`, outside any redraw). Its header follows at once,
  // nothing is measured meanwhile, and the restore costs exactly one refit.
  // `terminal.test.ts` ("mountTerminal: a hidden tile") pins the size the
  // terminal then opens with, and that at most one `resize_terminal` goes out
  // afterwards.
  it("a waiting tile that becomes hidden loses Opening… with the grant, without measuring; after the restore it refits exactly once", () => {
    vi.useFakeTimers();
    try {
      hoisted.queuedSessions.add("s2");
      const state = stateWithTiles(["s1", "s2"]);
      const el = document.createElement("div");
      mount(el, state);
      expect(head(el, 1)).toEqual({ quiet: "Opening…", opening: true, strip: false });
      expect(hoisted.inputLockedByMount).toEqual([false, true]);
      vi.advanceTimersByTime(300);
      hoisted.fitSpy.mockClear();
      hoisted.setHiddenSpy.mockClear();

      // s1 maximized, s2 hidden: s2 goes on waiting, with its terminal.
      state.toggleMaximize(state.tiles[0].id);
      expect(hoisted.setHiddenSpy).toHaveBeenCalledWith("s2", true);
      expect(tilesByPosition(el)[1].style.display).toBe("none");
      expect(head(el, 1)).toEqual({ quiet: "Opening…", opening: true, strip: false });
      expect(hoisted.inputLockedByMount[1]).toBe(true);

      // The slot becomes free, say because another open of the same host
      // answers: the header of the hidden tile follows, and its input is free.
      optionsOf(1).onQueued(false);
      expect(head(el, 1)).toEqual({ quiet: null, opening: false, strip: false });
      expect(hoisted.inputLockedByMount).toEqual([false, false]);
      // Nothing is measured then or afterwards: only the maximized tile
      // refits.
      vi.advanceTimersByTime(300);
      expect(hoisted.fitSpy.mock.calls).toEqual([["s1"]]);

      // Restore: exactly one refit for s2, without mounting or disposing.
      hoisted.fitSpy.mockClear();
      hoisted.setHiddenSpy.mockClear();
      state.toggleMaximize(state.tiles[0].id);
      expect(hoisted.setHiddenSpy).toHaveBeenCalledWith("s2", false);
      expect(hoisted.setHiddenSpy).not.toHaveBeenCalledWith(expect.anything(), true);
      expect(tilesByPosition(el)[1].style.display).toBe("");
      vi.advanceTimersByTime(300);
      expect(hoisted.fitSpy.mock.calls.filter(([name]) => name === "s2")).toEqual([["s2"]]);
      expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);
      expect(hoisted.disposeSpy).not.toHaveBeenCalled();
      expect(head(el, 1)).toEqual({ quiet: null, opening: false, strip: false });
    } finally {
      vi.useRealTimers();
    }
  });
});

// After each copy the tile header shows the chip "Copied" for 1200 ms (UX
// spec §6.1). The chip is the live region itself and stays in the tree for
// good; only its content comes and goes, because an aria-live node that has
// just appeared is not read out reliably (see `announce` in `grid.ts`).
describe("mountGrid: the Copied chip in the tile header (UX spec §6.1)", () => {
  function mountWithSession(): { el: HTMLElement; handle: GridHandle; state: AppState } {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1", "s2"]);
    state.openSession("h1", "s1"); // tile 0
    const el = document.createElement("div");
    const handle = mount(el, state);
    return { el, handle, state };
  }

  function lastMountOptions(): { onCopied: () => void } {
    const calls = hoisted.mountTerminalSpy.mock.calls;
    return calls[calls.length - 1][4] as { onCopied: () => void };
  }

  function copiedChip(el: HTMLElement): HTMLElement {
    const chip = tilesByPosition(el)[0]?.querySelector<HTMLElement>(".tile-head .tile-copied");
    if (!chip) throw new Error("chip is missing");
    return chip;
  }

  it("after onCopied shows the chip with a check mark and empties it after 1200 ms", () => {
    vi.useFakeTimers();
    try {
      const { el } = mountWithSession();
      const chip = copiedChip(el);
      expect(chip.getAttribute("aria-live")).toBe("polite");
      expect(chip.hidden).toBe(false);
      expect(chip.textContent).toBe("");

      lastMountOptions().onCopied();
      expect(chip.textContent).toBe("Copied");
      expect(chip.querySelector('[data-icon="check"]')).not.toBeNull();

      vi.advanceTimersByTime(1199);
      expect(chip.textContent).toBe("Copied");
      vi.advanceTimersByTime(1);
      expect(chip.childNodes).toHaveLength(0);
      expect(chip.hidden).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a second copy starts the 1200 ms again", () => {
    vi.useFakeTimers();
    try {
      const { el } = mountWithSession();
      const chip = copiedChip(el);
      const { onCopied } = lastMountOptions();

      onCopied();
      vi.advanceTimersByTime(600);
      onCopied();
      vi.advanceTimersByTime(800);
      expect(chip.textContent).toBe("Copied");
      vi.advanceTimersByTime(400);
      expect(chip.textContent).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("empties the chip when the tile disposes its terminal", () => {
    vi.useFakeTimers();
    try {
      const { el, state } = mountWithSession();
      lastMountOptions().onCopied();
      expect(copiedChip(el).textContent).toBe("Copied");

      // A new connection of the host: the terminal goes and a fresh one comes
      // (maximizing disposes nothing, grid spec 2026-10-19 §8.1).
      state.setRuntimeId("h1", "r-h1-new");
      expect(hoisted.disposeSpy).toHaveBeenCalledTimes(1);
      expect(copiedChip(el).textContent).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the timer when the grid is disposed", () => {
    vi.useFakeTimers();
    try {
      const { handle } = mountWithSession();
      lastMountOptions().onCopied();
      expect(vi.getTimerCount()).toBe(1);

      handle.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Under 80 columns or 20 rows after the fit, the tile header says
// "{cols}×{rows} · narrow" (grid spec 2026-10-19 §8.4). The terminal reports
// the figures (`onSize`); the app never shrinks anything itself and closes
// nothing.
describe("mountGrid: the narrow tile chip (grid spec 2026-10-19 §8.4)", () => {
  /** The size report of the mount with index `mountIndex`, as `terminal.ts`
   * calls it after each fit. */
  function reportSize(cols: number, rows: number, mountIndex = 0): void {
    const options = hoisted.mountTerminalSpy.mock.calls[mountIndex][4] as { onSize: (c: number, r: number) => void };
    options.onSize(cols, rows);
  }

  it("shows the chip under 80 columns or 20 rows, and not otherwise", () => {
    const el = document.createElement("div");
    mount(el, stateWithTiles(["s1"]));
    const chip = el.querySelector<HTMLElement>(".tile-narrow")!;
    reportSize(120, 40);
    expect(chip.hidden).toBe(true);
    reportSize(70, 30);
    expect(chip.hidden).toBe(false);
    expect(chip.textContent).toBe("70×30 · narrow");
    reportSize(100, 19);
    expect(chip.textContent).toBe("100×19 · narrow");
    reportSize(80, 20);
    expect(chip.hidden).toBe(true);
  });

  it("the limit is exactly at 80 columns and 20 rows", () => {
    const el = document.createElement("div");
    mount(el, stateWithTiles(["s1"]));
    const chip = el.querySelector<HTMLElement>(".tile-narrow")!;
    reportSize(79, 24);
    expect(chip.textContent).toBe("79×24 · narrow");
    reportSize(80, 24);
    expect(chip.hidden).toBe(true);
    reportSize(100, 19);
    expect(chip.textContent).toBe("100×19 · narrow");
    reportSize(100, 20);
    expect(chip.hidden).toBe(true);
  });

  // In a narrow tile the chip shows only the size (`.tile--narrow` in
  // styles.css); the whole sentence is in the tooltip.
  it("carries the size and the rest of the sentence in parts of their own, and the whole sentence in the tooltip", () => {
    const el = document.createElement("div");
    mount(el, stateWithTiles(["s1"]));
    const chip = el.querySelector<HTMLElement>(".tile-narrow")!;
    reportSize(62, 13);
    expect(chip.querySelector(".tile-narrow-size")?.textContent).toBe("62×13");
    expect(chip.querySelector(".tile-narrow-rest")?.textContent).toBe(" · narrow");
    expect(chip.title).toBe("62×13 · narrow");
    reportSize(120, 40);
    expect(chip.hasAttribute("title")).toBe(false);
    expect(chip.textContent).toBe("");
  });

  it("stays hidden without a report, say in a tile without a terminal", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1", null));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");
    const el = document.createElement("div");
    mount(el, state);
    // Without a runtime ID there is no terminal and so never a report; an
    // empty, visible chip would still take a gap and room in the header.
    expect(hoisted.mountTerminalSpy).not.toHaveBeenCalled();
    const chip = el.querySelector<HTMLElement>(".tile-head .tile-narrow")!;
    expect(chip.hidden).toBe(true);
    expect(chip.textContent).toBe("");
  });

  it("each tile shows its own size", () => {
    const el = document.createElement("div");
    mount(el, stateWithTiles(["s1", "s2"]));
    const [first, second] = tilesByPosition(el).map((tile) => tile.querySelector<HTMLElement>(".tile-head .tile-narrow")!);
    reportSize(70, 30, 1);
    expect(first.hidden).toBe(true);
    expect(second.textContent).toBe("70×30 · narrow");
    reportSize(60, 15, 0);
    expect(first.textContent).toBe("60×15 · narrow");
    expect(second.textContent).toBe("70×30 · narrow");
  });

  it("the report of a closed tile changes nothing any more", () => {
    const el = document.createElement("div");
    const state = stateWithTiles(["s1", "s2"]);
    mount(el, state);
    const chip = tilesByPosition(el)[1].querySelector<HTMLElement>(".tile-narrow")!;
    reportSize(70, 30, 1);
    expect(chip.textContent).toBe("70×30 · narrow");

    state.closeTile(state.tiles[1].id);
    expect(el.contains(chip)).toBe(false);
    // `terminal.ts` clears its refit timer in `dispose()`; the grid ignores a
    // late report all the same.
    reportSize(120, 40, 1);
    expect(chip.hidden).toBe(false);
    expect(chip.textContent).toBe("70×30 · narrow");
  });
});

// In a narrow tile the header chips give way last, with an ellipsis. But
// `text-overflow` works only in a block container; text directly in the flex
// chip would be an anonymous element and would just be cut off. So each
// chip's text sits in `.tile-chip-text` (styles.css shortens it there).
describe("mountGrid: the header chips shorten their text", () => {
  it("the size, Copied, Reconnecting and Disconnected each sit in .tile-chip-text", () => {
    const state = stateWithTiles(["s1"]);
    const el = document.createElement("div");
    mount(el, state);
    const head = tilesByPosition(el)[0].querySelector<HTMLElement>(".tile-head")!;
    const options = hoisted.mountTerminalSpy.mock.calls[0][4] as {
      onSize: (cols: number, rows: number) => void;
      onCopied: () => void;
    };
    options.onSize(70, 30);
    options.onCopied();
    state.lockInput("h1", "s1");

    const text = (chip: string) => head.querySelector<HTMLElement>(`${chip} > .tile-chip-text`)?.textContent;
    expect(text(".tile-narrow")).toBe("70×30 · narrow");
    expect(text(".tile-copied")).toBe("Copied");
    expect(text(".tile-quiet")).toBe("Reconnecting…");
    expect(text(".tile-lock-chip")).toBe("Disconnected");

    // Wide enough again: the chip goes, with its text.
    options.onSize(120, 40);
    expect(head.querySelector<HTMLElement>(".tile-narrow")!.hidden).toBe(true);
    expect(head.querySelector<HTMLElement>(".tile-narrow")!.textContent).toBe("");
  });
});

// Each error path of the terminal has its own text (UX spec §6.9, §10).
// `terminal.ts` reports the kind and the raw text; this view chooses the
// text, and the raw text goes only into "Copy details" on the banner.
describe("mountGrid: the terminal's error texts per kind (UX spec §6.9, §10)", () => {
  function mountWithError() {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["build"]);
    state.openSession("h1", "build");
    const onTerminalError = vi.fn();
    mount(document.createElement("div"), state, { onTerminalError });
    const calls = hoisted.mountTerminalSpy.mock.calls;
    return { state, onTerminalError, onError: calls[calls.length - 1][3] as (error: TerminalError) => void };
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([
    ["open", "Couldn't open 'build'. It may have ended on the host — reload sessions and try again."],
    ["copy", "Couldn't copy to the clipboard."],
    ["paste", "Couldn't read the clipboard."],
    ["input", "Your typing didn't reach 'build'. Reconnect the terminal."],
    ["resize", "Couldn't resize 'build' on the host. The layout may look off until the next resize."],
  ] as const)("kind %s: a text of its own, the raw text only as the detail", (kind, text) => {
    const { onTerminalError, onError } = mountWithError();
    onError({ kind, detail: "raw backend text" });
    vi.advanceTimersByTime(OPEN_ERROR_DELAY_MS);
    expect(onTerminalError).toHaveBeenCalledExactlyOnceWith(text, "raw backend text");
  });

  // Measured (shell output report 2026-11-16 in `docs/messungen/`, section 1):
  // if the shell prints only when it has a terminal, opening fails with this
  // raw text, and the host check and the list notice nothing. The sentence then
  // names the shell instead of an ended session.
  it("an attach that was not confirmed names the shell as a possible cause", () => {
    const { onTerminalError, onError } = mountWithError();
    onError({ kind: "open", detail: "attach wrapper was not confirmed" });
    vi.advanceTimersByTime(OPEN_ERROR_DELAY_MS);
    expect(onTerminalError).toHaveBeenCalledExactlyOnceWith(
      "Couldn't open 'build': tmux didn't confirm the terminal. A common cause is a shell that prints text " +
        "when it gets a terminal, for example in ~/.bashrc. Print such text only in interactive shells, then try again.",
      "attach wrapper was not confirmed",
    );
  });

  it("when the time limit ran out, the general sentence stays", () => {
    const { onTerminalError, onError } = mountWithError();
    onError({ kind: "open", detail: "the terminal setup ended before tmux confirmed the attach" });
    vi.advanceTimersByTime(OPEN_ERROR_DELAY_MS);
    const [text] = onTerminalError.mock.calls[0] as [string, string];
    expect(text).toBe("Couldn't open 'build'. It may have ended on the host — reload sessions and try again.");
  });

  // Seen in the window run: the connection broke while a terminal opened, and
  // the sentence about ~/.bashrc stayed on screen after the reconnect.
  it.each([
    ["is lost", (state: AppState) => state.setHostState("h1", "failed", "Connection lost.")],
    ["was replaced by a new one", (state: AppState) => state.setRuntimeId("h1", "r-new")],
  ])("an open that failed because the connection %s shows no sentence of its own", (_what, change) => {
    const { state, onTerminalError, onError } = mountWithError();
    onError({ kind: "open", detail: "attach wrapper was not confirmed" });
    change(state);
    vi.advanceTimersByTime(OPEN_ERROR_DELAY_MS);
    expect(onTerminalError).not.toHaveBeenCalled();
  });

  it("a copy error does not show the text for opening", () => {
    const { onTerminalError, onError } = mountWithError();
    onError({ kind: "copy", detail: "NotAllowedError: Document is not focused." });
    const [text] = onTerminalError.mock.calls[0] as [string, string];
    expect(text).not.toContain("Couldn't open");
    expect(text).toBe("Couldn't copy to the clipboard.");
  });
});

describe("mountGrid: a channel limit on opening (grid spec 2026-10-19 §8.3)", () => {
  it("recognizes the four raw texts of the channel limits and nothing else", () => {
    for (const detail of [
      "too many terminal setups are already pending for this host",
      "too many terminal output tasks are still closing",
      "The SSH command failed (admission, capacity).",
      "Terminal operation failed during Admission: Capacity",
    ]) {
      expect(isCapacityError(detail), detail).toBe(true);
    }
    expect(isCapacityError("Terminal operation failed during Admission: Unavailable")).toBe(false);
    expect(isCapacityError("no terminal open for this session")).toBe(false);
  });

  it("recognizes the raw text also with text before it", () => {
    // The backend sometimes puts a notice before the sentence of a command
    // failure (`commands.rs`).
    expect(
      isCapacityError("The remote operation may have taken effect. Refresh before trying again. The SSH command failed (admission, capacity)."),
    ).toBe(true);
  });

  it("an error of another kind with the capacity text stays an error of that kind and is not lost", () => {
    const onTerminalError = vi.fn();
    const onTerminalCapacity = vi.fn();
    mount(document.createElement("div"), stateWithTiles(["s1"]), { onTerminalError, onTerminalCapacity });
    const onError = hoisted.mountTerminalSpy.mock.calls[0][3] as (error: { kind: string; detail: string }) => void;
    const detail = "Terminal operation failed during Admission: Capacity";
    onError({ kind: "input", detail });
    expect(onTerminalError).toHaveBeenCalledExactlyOnceWith("Your typing didn't reach 's1'. Reconnect the terminal.", detail);
    expect(onTerminalCapacity).not.toHaveBeenCalled();
  });

  it("reports a channel limit as a case of its own, without the banner for opening and without the lock", () => {
    const onTerminalError = vi.fn();
    const onTerminalOpenFailed = vi.fn();
    const onTerminalCapacity = vi.fn();
    mount(document.createElement("div"), stateWithTiles(["s1"]), { onTerminalError, onTerminalOpenFailed, onTerminalCapacity });
    const [, , , onError, options] = hoisted.mountTerminalSpy.mock.calls[0] as [
      unknown,
      unknown,
      unknown,
      (error: { kind: string; detail: string }) => void,
      { onOpenFailed: () => void },
    ];
    const detail = "Terminal operation failed during Admission: Capacity";
    onError({ kind: "open", detail });
    options.onOpenFailed();
    expect(onTerminalCapacity).toHaveBeenCalledExactlyOnceWith("h1", "s1", detail, "app");
    expect(onTerminalError).not.toHaveBeenCalled();
    expect(onTerminalOpenFailed).not.toHaveBeenCalled();
  });

  it("another error on opening keeps the usual path", async () => {
    const onTerminalError = vi.fn();
    const onTerminalOpenFailed = vi.fn();
    const onTerminalCapacity = vi.fn();
    mount(document.createElement("div"), stateWithTiles(["s1"]), { onTerminalError, onTerminalOpenFailed, onTerminalCapacity });
    const [, , , onError, options] = hoisted.mountTerminalSpy.mock.calls[0] as [
      unknown,
      unknown,
      unknown,
      (error: { kind: string; detail: string }) => void,
      { onOpenFailed: () => void },
    ];
    onError({ kind: "open", detail: "invalid session name" });
    options.onOpenFailed();
    expect(onTerminalCapacity).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onTerminalError).toHaveBeenCalledTimes(1));
    expect(onTerminalOpenFailed).toHaveBeenCalledExactlyOnceWith("h1", "s1", "app");
  });

  /** As after a restart: the list reports the dead pane as ended already,
   * and the restored tile mounts with that status. */
  function endedTile() {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessionRecords("h1", [{ name: "s1", status: "ended", statusReason: "the session's pane is dead" }]);
    state.openSession("h1", "s1");
    const onTerminalError = vi.fn();
    const onTerminalCapacity = vi.fn();
    // As in `main.ts`: a refused open locks the input.
    const onTerminalOpenFailed = vi.fn((hostId: string, name: string) => state.lockInput(hostId, name));
    const el = document.createElement("div");
    mount(el, state, { onTerminalError, onTerminalOpenFailed, onTerminalCapacity });
    const [, , , onError, options] = hoisted.mountTerminalSpy.mock.calls[0] as [
      unknown,
      unknown,
      unknown,
      (error: { kind: string; detail: string }) => void,
      { onOpenFailed: () => void; onOpened: () => void },
    ];
    return { el, onTerminalError, onTerminalCapacity, onTerminalOpenFailed, onError, options };
  }

  it("an ended session names its failed open only in the lock strip", () => {
    const { el, onTerminalError, onTerminalCapacity, onTerminalOpenFailed, onError, options } = endedTile();
    onError({ kind: "open", detail: "Terminal operation failed during Admission: Capacity" });
    options.onOpenFailed();
    expect(onTerminalError).not.toHaveBeenCalled();
    expect(onTerminalCapacity).not.toHaveBeenCalled();
    expect(onTerminalOpenFailed).toHaveBeenCalledExactlyOnceWith("h1", "s1", "app");
    const strip = el.querySelector<HTMLElement>(".tile-lock")!;
    expect(strip.hidden).toBe(false);
    expect(strip.textContent).toContain("This session has ended on the host.");
    expect(strip.querySelector<HTMLButtonElement>(".tile-lock-reconnect")!.hidden).toBe(true);
  });

  it("if a session reported as ended attaches after all, its errors show a banner again", () => {
    const { onTerminalError, onError, options } = endedTile();
    options.onOpened();
    onError({ kind: "input", detail: "send_input failed" });
    expect(onTerminalError).toHaveBeenCalledExactlyOnceWith(
      "Your typing didn't reach 's1'. Reconnect the terminal.",
      "send_input failed",
    );
  });

  it("a tile that had a channel already stays after Reconnect, with the lock strip; the sentence is in the banner (grid spec 2026-10-19 §1 item 1, §5.8)", () => {
    const onTerminalError = vi.fn();
    const onTerminalCapacity = vi.fn();
    const state = stateWithTiles(["s1"]);
    // As in `main.ts`: a refused open locks the input.
    const onTerminalOpenFailed = vi.fn((hostId: string, name: string) => state.lockInput(hostId, name));
    const el = document.createElement("div");
    mount(el, state, { onTerminalError, onTerminalOpenFailed, onTerminalCapacity });
    // The first open works: the tile has a channel.
    (hoisted.mountTerminalSpy.mock.calls[0][4] as { onOpened: () => void }).onOpened();
    state.lockInput("h1", "s1");
    el.querySelector<HTMLButtonElement>(".tile-lock-reconnect")!.click();
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);
    const [, , , onError, options] = hoisted.mountTerminalSpy.mock.calls[1] as [
      unknown,
      unknown,
      unknown,
      (error: { kind: string; detail: string }) => void,
      { onOpenFailed: () => void },
    ];
    const detail = "Terminal operation failed during Admission: Capacity";
    onError({ kind: "open", detail });
    options.onOpenFailed();
    expect(onTerminalCapacity).not.toHaveBeenCalled();
    expect(onTerminalError).toHaveBeenCalledExactlyOnceWith(
      "vm-1 has no free terminal channel right now. Close a terminal and try again.",
      detail,
    );
    expect(onTerminalOpenFailed).toHaveBeenCalledExactlyOnceWith("h1", "s1", "app");
    expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/s1"]);
    expect(el.querySelector<HTMLElement>(".tile-lock")!.hidden).toBe(false);
  });

  /** The error callback and the options of the mount with index `index`:
   * what `terminal.ts` calls after a refused `open_terminal` (first
   * `onError`, then `onOpenFailed`). */
  function openCall(index: number): {
    onError: (error: { kind: string; detail: string }) => void;
    options: { onOpenFailed: () => void };
  } {
    const call = hoisted.mountTerminalSpy.mock.calls[index];
    return { onError: call[3], options: call[4] };
  }

  // Restoring after a maximize opens nothing (grid spec 2026-10-19 §8.1).
  // What brings a new `open_terminal`, without a lock and without a press on
  // Reconnect, into a tile that had a channel already is the replace (same
  // spec, §5.2).
  it("a tile that had a channel already stays also after a replace by Ctrl+click (grid spec 2026-10-19 §1 item 1, §5.2, §8.3)", () => {
    // No press on Reconnect: only the first channel that worked keeps the
    // tile.
    const onTerminalError = vi.fn();
    const onTerminalCapacity = vi.fn();
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1", "s2", "s3"]);
    state.openSession("h1", "s1");
    state.openSession("h1", "s2");
    const onTerminalOpenFailed = vi.fn((hostId: string, name: string) => state.lockInput(hostId, name));
    const el = document.createElement("div");
    mount(el, state, { onTerminalError, onTerminalOpenFailed, onTerminalCapacity });
    (hoisted.mountTerminalSpy.mock.calls[0][4] as { onOpened: () => void }).onOpened();
    // Ctrl+click on s3 while s1 has the focus: s3 goes into the tile of s1.
    state.focusTile(state.tiles[0].id);
    state.replaceFocusedTile("h1", "s3");
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(3);
    expect(hoisted.mountTerminalSpy.mock.calls[2][2]).toBe("s3");
    const detail = "Terminal operation failed during Admission: Capacity";
    const replaced = openCall(2);
    replaced.onError({ kind: "open", detail });
    replaced.options.onOpenFailed();
    expect(onTerminalCapacity).not.toHaveBeenCalled();
    expect(onTerminalError).toHaveBeenCalledExactlyOnceWith(
      "vm-1 has no free terminal channel right now. Close a terminal and try again.",
      detail,
    );
    expect(onTerminalOpenFailed).toHaveBeenCalledExactlyOnceWith("h1", "s3", "app");
    expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/s3", "h1/s2"]);
  });

  describe("a locked tile that never had a channel stays at a channel limit (grid spec 2026-10-19 §1 item 1, §8.3)", () => {
    const detail = "Terminal operation failed during Admission: Capacity";
    const sentence = "vm-1 has no free terminal channel right now. Close a terminal and try again.";

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    /** A tile whose first open failed NOT at a channel limit: it never had a
     * channel, and it shows the lock strip with "Reconnect". */
    function lockedWithoutChannel() {
      const onTerminalError = vi.fn();
      const onTerminalCapacity = vi.fn();
      const onReconnectHost = vi.fn();
      const state = stateWithTiles(["s1"]);
      // As in `main.ts`: a refused open locks the input.
      const onTerminalOpenFailed = vi.fn((hostId: string, name: string) => state.lockInput(hostId, name));
      const el = document.createElement("div");
      mount(el, state, { onTerminalError, onTerminalOpenFailed, onTerminalCapacity, onReconnectHost });
      const first = openCall(0);
      first.onError({ kind: "open", detail: "invalid session name" });
      first.options.onOpenFailed();
      vi.advanceTimersByTime(OPEN_ERROR_DELAY_MS);
      expect(el.querySelector<HTMLElement>(".tile-lock")!.hidden).toBe(false);
      expect(onTerminalError).toHaveBeenCalledTimes(1);
      onTerminalError.mockClear();
      onTerminalOpenFailed.mockClear();
      return { state, el, onTerminalError, onTerminalCapacity, onTerminalOpenFailed, onReconnectHost };
    }

    it("after Reconnect: the lock strip stays, and the sentence is in the banner", () => {
      const { state, el, onTerminalError, onTerminalCapacity, onTerminalOpenFailed } = lockedWithoutChannel();
      el.querySelector<HTMLButtonElement>(".tile-lock-reconnect")!.click();
      expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);
      const second = openCall(1);
      second.onError({ kind: "open", detail });
      second.options.onOpenFailed();
      expect(onTerminalCapacity).not.toHaveBeenCalled();
      expect(onTerminalError).toHaveBeenCalledExactlyOnceWith(sentence, detail);
      expect(onTerminalOpenFailed).toHaveBeenCalledExactlyOnceWith("h1", "s1", "app");
      expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/s1"]);
      expect(el.querySelector<HTMLElement>(".tile-lock")!.hidden).toBe(false);
    });

    it("after a Reconnect that first reconnects the failed host", () => {
      const { state, el, onTerminalError, onTerminalCapacity, onTerminalOpenFailed, onReconnectHost } = lockedWithoutChannel();
      state.setHostState("h1", "failed", "transport lost");
      el.querySelector<HTMLButtonElement>(".tile-lock-reconnect")!.click();
      expect(onReconnectHost).toHaveBeenCalledExactlyOnceWith("h1");
      expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(1);
      // As `main.ts` reconnects the host (UX spec §5.4): an attempt, the new
      // runtime ID, connected; only now does the tile mount a fresh terminal.
      state.setHostState("h1", "connecting");
      state.setRuntimeId("h1", "r-h1-new");
      state.setHostState("h1", "connected");
      expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);
      const second = openCall(1);
      second.onError({ kind: "open", detail });
      second.options.onOpenFailed();
      expect(onTerminalCapacity).not.toHaveBeenCalled();
      expect(onTerminalError).toHaveBeenCalledExactlyOnceWith(sentence, detail);
      expect(onTerminalOpenFailed).toHaveBeenCalledExactlyOnceWith("h1", "s1", "app");
      expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/s1"]);
      expect(el.querySelector<HTMLElement>(".tile-lock")!.hidden).toBe(false);
    });

    it("without a press, when the failed host reconnects by itself", () => {
      const { state, el, onTerminalError, onTerminalCapacity, onTerminalOpenFailed, onReconnectHost } = lockedWithoutChannel();
      // Nobody presses "Reconnect": the tile shows the lock strip, and the
      // host reconnects by itself (UX spec §5.4). When the fresh terminal
      // mounts, the tile is still locked: it offers the way back already.
      state.setHostState("h1", "failed", "transport lost");
      state.setHostState("h1", "connecting");
      state.setRuntimeId("h1", "r-h1-new");
      state.setHostState("h1", "connected");
      expect(onReconnectHost).not.toHaveBeenCalled();
      expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);
      const second = openCall(1);
      second.onError({ kind: "open", detail });
      second.options.onOpenFailed();
      expect(onTerminalCapacity).not.toHaveBeenCalled();
      expect(onTerminalError).toHaveBeenCalledExactlyOnceWith(sentence, detail);
      expect(onTerminalOpenFailed).toHaveBeenCalledExactlyOnceWith("h1", "s1", "app");
      expect(state.tiles.map((tile) => tile.sessionKey)).toEqual(["h1/s1"]);
      expect(el.querySelector<HTMLElement>(".tile-lock")!.hidden).toBe(false);
    });
  });
});

// `terminal.ts` does not know `en.json`: the labels and shortcuts of the
// terminal menu come from this view (UX spec §6.3).
describe("mountGrid: texts for the terminal menu (UX spec §6.3)", () => {
  interface MenuMountOptions {
    menuTexts: {
      items: Record<"copy" | "paste" | "selectAll" | "find", { label: string; shortcut?: string }>;
      fixedShortcuts: { copy: string; paste: string };
      mouseHint: string;
    };
  }

  function mountedOptions(): MenuMountOptions {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");
    mount(document.createElement("div"), state);
    const calls = hoisted.mountTerminalSpy.mock.calls;
    return calls[calls.length - 1][4] as MenuMountOptions;
  }

  it("passes the labels of the four items and the hint line to the terminal", () => {
    const { items, mouseHint } = mountedOptions().menuTexts;

    expect(items.copy.label).toBe("Copy");
    expect(items.paste.label).toBe("Paste");
    expect(items.selectAll.label).toBe("Select all");
    expect(items.find.label).toBe("Find…");
    expect(mouseHint).toBe("Shift+drag selects text while a program uses the mouse");
  });

  it("names Ctrl+C and Ctrl+V as fixed keys, and Find from the shortcut table", () => {
    const { items } = mountedOptions().menuTexts;

    expect(items.copy.shortcut).toBe("Ctrl+C");
    expect(items.paste.shortcut).toBe("Ctrl+V");
    expect(items.selectAll.shortcut).toBeUndefined();
    expect(items.find.shortcut).toBe(DEFAULT_KEYMAP["search.local"]);
    expect(items.find.shortcut).toBe("Ctrl+Shift+F");
  });

  it("also passes the fixed keys that apply while Ctrl+C/V is switched off", () => {
    // Both versions come from here: `terminal.ts` reads no shortcut table.
    const { fixedShortcuts } = mountedOptions().menuTexts;

    expect(fixedShortcuts).toEqual({ copy: "Ctrl+Shift+C", paste: "Ctrl+Shift+V" });
  });
});

// `terminal.ts` does not know `en.json`: the placeholder, the counter and the
// button names of the search bar, and the tooltip over a link, come from
// this view (UX spec §6.5, §6.6).
describe("mountGrid: texts for the search bar and links (UX spec §6.5, §6.6)", () => {
  interface SearchMountOptions {
    searchTexts: {
      placeholder: string;
      count(current: number, total: number): string;
      none: string;
      prev: string;
      next: string;
      matchCase: string;
      close: string;
    };
    linkHint: string;
    linkConfirmTexts: { open: string; note: string };
  }

  function mountedOptions(): SearchMountOptions {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    state.openSession("h1", "s1");
    mount(document.createElement("div"), state);
    const calls = hoisted.mountTerminalSpy.mock.calls;
    return calls[calls.length - 1][4] as SearchMountOptions;
  }

  it("passes the placeholder Find and the names of the four buttons to the terminal", () => {
    const { searchTexts } = mountedOptions();

    expect(searchTexts.placeholder).toBe("Find");
    expect(searchTexts.prev).toBe("Previous match");
    expect(searchTexts.next).toBe("Next match");
    expect(searchTexts.matchCase).toBe("Match case");
    expect(searchTexts.close).toBe("Close");
  });

  it("builds the counter from the template {current}/{total} and says No results", () => {
    const { searchTexts } = mountedOptions();

    expect(searchTexts.count(3, 17)).toBe("3/17");
    expect(searchTexts.count(1, 1)).toBe("1/1");
    expect(searchTexts.none).toBe("No results");
  });

  it("passes the tooltip over a link", () => {
    expect(mountedOptions().linkHint).toBe("Ctrl+click to open");
  });

  it("passes the texts of the question before a link whose text does not show its target", () => {
    expect(mountedOptions().linkConfirmTexts).toEqual({
      open: "Open link",
      note: "The link text differs from this address.",
    });
  });

  it("passes no separate searchPlaceholder", () => {
    expect(mountedOptions()).not.toHaveProperty("searchPlaceholder");
  });
});

describe("mountGrid: applyTerminalTheme (UI v2 spec §12.2)", () => {
  it("applyTerminalTheme reaches each mounted tile without starting the refit path (resize_terminal)", () => {
    vi.useFakeTimers();
    try {
      const state = new AppState();
      state.upsertHost(makeHost("h1", "vm-1"));
      state.setSessions("h1", ["a", "b"]);
      const el = document.createElement("div");
      const handle = mount(el, state);
      state.openSession("h1", "a");
      state.openSession("h1", "b");
      vi.advanceTimersByTime(1000); // clear the pending refits of adding
      hoisted.fitSpy.mockClear();
      handle.applyTerminalTheme("slate");
      vi.advanceTimersByTime(1000);
      expect(hoisted.setThemeSpy).toHaveBeenCalledTimes(2);
      expect(hoisted.setThemeSpy).toHaveBeenCalledWith("slate");
      expect(hoisted.fitSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

// The font size applies to all terminals (UX spec §6.7). The grid only passes
// it on; each tile debounces the adjustment itself (`setFontSize`).
describe("mountGrid: applyTerminalFontSize (UX spec §6.7)", () => {
  it("reaches each mounted tile with the same size", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["a", "b"]);
    const handle = mount(document.createElement("div"), state);
    state.openSession("h1", "a");
    state.openSession("h1", "b");

    handle.applyTerminalFontSize(15);

    expect(hoisted.setFontSizeSpy.mock.calls.sort()).toEqual([
      ["a", 15],
      ["b", 15],
    ]);
  });

  it("has no effect after dispose()", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["a"]);
    const handle = mount(document.createElement("div"), state);
    state.openSession("h1", "a");

    handle.dispose();
    handle.applyTerminalFontSize(15);

    expect(hoisted.setFontSizeSpy).not.toHaveBeenCalled();
  });
});

// The `title` texts name the shortcut from the active table (UX spec §8.4);
// the accessible name (`aria-label`) stays the plain label.
describe("mountGrid: tooltips name their shortcut (UX spec §8.4)", () => {
  function openOne(): { state: AppState; el: HTMLElement } {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    const el = document.createElement("div");
    mount(el, state);
    state.openSession("h1", "s1");
    return { state, el };
  }

  it("Maximize, Restore and Close on the tile header", () => {
    const { state, el } = openOne();
    const [maximize, close] = Array.from(el.querySelector(".tile")!.querySelectorAll<HTMLButtonElement>(".tile-btn"));

    expect(maximize.title).toBe("Maximize (Ctrl+Shift+M)");
    expect(maximize.getAttribute("aria-label")).toBe("Maximize");
    expect(close.title).toBe("Close terminal (Ctrl+Shift+W)");
    expect(close.getAttribute("aria-label")).toBe("Close terminal");

    state.toggleMaximize(state.tiles[0].id);
    expect(maximize.title).toBe("Restore (Ctrl+Shift+M)");
  });

  it("the button in the empty state names New session", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    const el = document.createElement("div");
    mount(el, state);

    expect(el.querySelector(".grid-empty-card button.btn--primary")?.getAttribute("title")).toBe(
      "New session (Ctrl+Shift+N)",
    );
  });

  it("the shortcuts come from DEFAULT_KEYMAP, not from a literal", () => {
    const saved = { ...DEFAULT_KEYMAP };
    DEFAULT_KEYMAP["tile.maximize"] = "Ctrl+Shift+X";
    DEFAULT_KEYMAP["session.close"] = "Ctrl+Shift+Q";
    try {
      const { el } = openOne();
      const [maximize, close] = Array.from(el.querySelectorAll<HTMLButtonElement>(".tile-btn"));
      expect(maximize.title).toBe("Maximize (Ctrl+Shift+X)");
      expect(close.title).toBe("Close terminal (Ctrl+Shift+Q)");
    } finally {
      Object.assign(DEFAULT_KEYMAP, saved);
    }
  });
});

// The empty state carries an icon, a primary pill ONLY with a connected host,
// and the shortcuts that work there; the header buttons carry real icons
// instead of glyphs.
describe("UI v2: tiles and the empty state (UI v2 spec §8, §10)", () => {
  it("empty state with a connected host: icon, primary pill 'New session', exactly the four shortcuts that work (UX spec §7.9)", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    const el = document.createElement("div");
    const onNewSession = vi.fn();
    mount(el, state, { onNewSession });
    const card = el.querySelector<HTMLElement>(".grid-empty-card")!;
    expect(card.querySelector(".grid-empty-icon svg")).not.toBeNull();
    const button = card.querySelector<HTMLButtonElement>("button.btn.btn--primary")!;
    expect(button.hidden).toBe(false);
    expect(button.textContent).toBe("New session");
    expect(card.querySelector<HTMLElement>(".grid-empty-connect-first")?.hidden).toBe(true);
    // WITH a connected host the explaining sentence ("Pick a session ...")
    // shows: then it says something the user can also do.
    expect(
      el.querySelector<HTMLElement>(".grid-empty-card p:not(.grid-empty-connect-first)")?.hidden,
    ).toBe(false);
    button.click();
    expect(onNewSession).toHaveBeenCalledTimes(1);
    // Find and Maximize do nothing in the empty grid and so are left out.
    const keys = Array.from(card.querySelectorAll(".grid-empty-keys li"));
    expect(keys.map((k) => k.querySelector("kbd")?.textContent)).toEqual([
      "Ctrl+Shift+N",
      "Ctrl+Shift+P",
      "Ctrl+Shift+B",
      "Ctrl+,",
    ]);
    expect(keys.map((k) => k.querySelector("span")?.textContent)).toEqual([
      "New session", "Quick open", "Sidebar", "All shortcuts",
    ]);
  });

  it("the shortcuts of the empty state and of the maximized notice come from DEFAULT_KEYMAP", () => {
    const saved = { ...DEFAULT_KEYMAP };
    DEFAULT_KEYMAP["session.new"] = "Ctrl+Shift+J";
    DEFAULT_KEYMAP.quickOpen = "Ctrl+Shift+K";
    DEFAULT_KEYMAP["sidebar.toggle"] = "Ctrl+Shift+Y";
    DEFAULT_KEYMAP["settings.open"] = "Ctrl+Shift+O";
    DEFAULT_KEYMAP["tile.maximize"] = "Ctrl+Shift+X";
    try {
      const state = new AppState();
      state.upsertHost(makeHost("h1", "vm-1"));
      state.setSessions("h1", ["s1"]);
      const el = document.createElement("div");
      mount(el, state);
      const keys = Array.from(el.querySelectorAll(".grid-empty-keys li kbd"), (kbd) => kbd.textContent);
      expect(keys).toEqual(["Ctrl+Shift+J", "Ctrl+Shift+K", "Ctrl+Shift+Y", "Ctrl+Shift+O"]);

      state.openSession("h1", "s1");

      state.toggleMaximize(state.tiles[0].id);
      expect(el.querySelector(".tile.focused .tile-btn")?.textContent).toBe("Maximized · Ctrl+Shift+X");
      expect(el.querySelector('.tile-grid-view > .ab-visually-hidden[aria-live="polite"]')?.textContent).toBe(
        "Terminal 1 maximized. Press Ctrl+Shift+X to restore.",
      );
    } finally {
      Object.assign(DEFAULT_KEYMAP, saved);
    }
  });

  it("maximized: the header says 'Maximized · Ctrl+Shift+M', and the announcement names the same shortcut (UX spec §7.9)", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1", "s2"]);
    const el = document.createElement("div");
    mount(el, state);
    state.openSession("h1", "s1");
    state.openSession("h1", "s2");

    state.toggleMaximize(state.tiles[1].id);

    const maximize = tilesByPosition(el)[1].querySelector<HTMLButtonElement>(".tile-btn")!;
    expect(maximize.textContent).toBe("Maximized · Ctrl+Shift+M");
    expect(maximize.title).toBe("Restore (Ctrl+Shift+M)");
    // The number is the position + 1, also when maximized (grid spec
    // 2026-10-19 §4.1).
    expect(el.querySelector('.tile-grid-view > .ab-visually-hidden[aria-live="polite"]')?.textContent).toBe(
      "Terminal 2 maximized. Press Ctrl+Shift+M to restore.",
    );
  });

  it("empty state without a connected host: no pill, the hint instead", () => {
    const state = new AppState();
    state.upsertHost({ ...makeHost("h1", "vm-1"), state: "disconnected" });
    const el = document.createElement("div");
    mount(el, state);
    expect(el.querySelector<HTMLButtonElement>(".grid-empty-card button.btn--primary")?.hidden).toBe(true);
    const hint = el.querySelector<HTMLElement>(".grid-empty-connect-first")!;
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toBe("Connect a host in the sidebar to begin.");
    // ONE sentence, not two. "Pick a session from the sidebar" points to
    // something that does not exist without a connection.
    expect(
      el.querySelector<HTMLElement>(".grid-empty-card p:not(.grid-empty-connect-first)")?.hidden,
    ).toBe(true);
  });

  it("the header buttons carry icons; the maximize icon changes with the state", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    const el = document.createElement("div");
    mount(el, state);
    state.openSession("h1", "s1");
    const tile = el.querySelector<HTMLElement>(".tile")!;
    const [maximize, close] = Array.from(tile.querySelectorAll<HTMLButtonElement>(".tile-btn"));
    expect(maximize.querySelector(".icon-box")?.getAttribute("data-icon")).toBe("maximize-2");
    expect(close.querySelector(".icon-box")?.getAttribute("data-icon")).toBe("x");
    expect(close.getAttribute("aria-label")).toBe("Close terminal");
    state.toggleMaximize(state.tiles[0].id);
    expect(maximize.querySelector(".icon-box")?.getAttribute("data-icon")).toBe("minimize-2");
  });

  it("exactly one tile has the focus (chip filled, title 600 by CSS)", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["a", "b"]);
    const el = document.createElement("div");
    mount(el, state);
    state.openSession("h1", "a");
    state.openSession("h1", "b");
    expect(el.querySelectorAll(".tile.focused")).toHaveLength(1);
    expect(el.querySelectorAll('.tile[aria-current="true"]')).toHaveLength(1);
  });

  it("a tile is a group named after its session and host, and follows a new name of the host", () => {
    const state = stateWithTiles(["a", "b"]);
    const el = document.createElement("div");
    mount(el, state);
    const groups = () => tilesByPosition(el).map((tile) => [tile.getAttribute("role"), tile.getAttribute("aria-label")]);
    expect(groups()).toEqual([["group", "a on vm-1"], ["group", "b on vm-1"]]);
    const { hostname, port, user, keyPath, authKind } = state.hosts[0];
    state.updateHostSettings("h1", { label: "renamed", hostname, port, user, keyPath, authKind });
    expect(groups()).toEqual([["group", "a on renamed"], ["group", "b on renamed"]]);
  });

  it("shows the agent status pill between title and host and hides it while input is locked", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setHostState("h1", "connected");
    state.setSessions("h1", ["s1"]);
    const session = state.hosts[0].sessions[0];
    session.sessionId = 1;
    session.status = "busy";
    const el = document.createElement("div");
    mount(el, state);
    state.openSession("h1", "s1");
    const head = el.querySelector<HTMLElement>(".tile .tile-head")!;
    // UI v2 spec §8.2: chip, title, agent slot, host, then the buttons.
    const order = Array.from(head.children).map((child) => child.className.split(" ")[0]);
    expect(order.indexOf("tile-agent")).toBe(order.indexOf("tile-title") + 1);
    expect(order.indexOf("tile-host")).toBe(order.indexOf("tile-agent") + 1);
    expect(head.querySelector<HTMLElement>(".tile-agent:not([hidden]) .st.st-busy")?.textContent).toBe("Busy");
    state.lockInput("h1", "s1");
    expect(head.querySelector(".tile-agent:not([hidden]) .st")).toBeNull();
    expect(el.querySelector<HTMLElement>(".tile-lock-chip:not([hidden])")?.textContent).toBe("Disconnected");
  });

  // In a narrow tile the pill shows only its dot (`.tile--narrow` in
  // styles.css); so its word is in the tooltip, before the reason.
  it("puts the pill's word in its own element and, in the tile head, in front of the reason in its tooltip", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessions("h1", ["s1"]);
    const session = state.hosts[0].sessions[0];
    session.sessionId = 1;
    session.status = "waiting";
    session.statusReason = "permission prompt";
    const el = document.createElement("div");
    mount(el, state);
    state.openSession("h1", "s1");
    const pill = el.querySelector<HTMLElement>(".tile-head .tile-agent .st")!;
    expect(pill.querySelector(".st-word")?.textContent).toBe("Waiting");
    expect(pill.title).toBe("Waiting · permission prompt");
  });
});

describe("mountGrid: sessions of the standard socket (standard-socket spec 2026-10-25 §5, §6.4)", () => {
  it("mounts the foreign tile with its socket and reports the socket in each callback", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessionRecords("h1", [{ name: "main" }]);
    state.setSessionRecords(
      "h1",
      [{ name: "main", sessionId: 1, serverPid: 2, serverStartTime: 3, windowId: 4, paneId: 5, panePid: 6 }],
      undefined,
      "default",
    );
    state.openSession("h1", "main");
    state.openSession("h1", "main", "default");
    const onCloseTerminal = vi.fn();
    const onTerminalOpenFailed = vi.fn();
    mount(document.createElement("div"), state, { onCloseTerminal, onTerminalOpenFailed });
    expect(hoisted.mountTerminalSpy).toHaveBeenCalledTimes(2);
    const [own, foreign] = hoisted.mountTerminalSpy.mock.calls as Array<
      [HTMLElement, string, string, unknown, { socket?: string; sessionId?: number | null; onCloseTerminal?: () => void; onOpenFailed?: () => void }]
    >;
    expect([own[1], own[2], own[4].socket]).toEqual(["r-h1", "main", undefined]);
    expect([foreign[1], foreign[2], foreign[4].socket, foreign[4].sessionId]).toEqual(["r-h1", "main", "default", 1]);
    foreign[4].onCloseTerminal?.();
    expect(onCloseTerminal).toHaveBeenCalledWith("h1", "main", "default");
    own[4].onOpenFailed?.();
    expect(onTerminalOpenFailed).toHaveBeenCalledWith("h1", "main", "app");
  });
});

describe("mountGrid: the tmux mark (standard-socket spec 2026-10-25 §7)", () => {
  it("only the header of a tile of the standard socket carries it", () => {
    const state = new AppState();
    state.upsertHost(makeHost("h1", "vm-1"));
    state.setSessionRecords("h1", [{ name: "main" }]);
    state.setSessionRecords("h1", [{ name: "main" }], undefined, "default");
    state.openSession("h1", "main");
    state.openSession("h1", "main", "default");
    const el = document.createElement("div");
    mount(el, state);
    const marks = tilesByPosition(el).map((tile) => tile.querySelector<HTMLElement>(".tile-tmux"));
    expect(marks.map((mark) => mark?.hidden)).toEqual([true, false]);
    expect(marks[1]?.textContent).toBe("tmux");
    expect(marks[1]?.title).toBe("tmux session, started outside aidevbridge");
    expect(marks[1]?.querySelector("svg")).not.toBeNull();
  });
});
