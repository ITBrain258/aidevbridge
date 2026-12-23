import { afterEach, describe, expect, it, vi } from "vitest";
import { AppState, type Host } from "../state/app-state";
import { COMPACT_QUERY, mountCompactShell } from "./compact-shell";

function host(id: string, sessions: string[] = []): Host {
  return {
    id, runtimeId: `r-${id}`, label: id, hostname: "10.0.0.1", user: "u", port: 22, keyPath: null,
    authKind: "agent",
    state: "connected", error: null, expanded: true, lastCwd: "/tmp",
    sessions: sessions.map((name) => ({ name, hostId: id, open: false, inputLocked: false })),
  };
}

/** A media query whose result the test switches. */
function fakeQuery(initial: boolean) {
  const listeners = new Set<() => void>();
  const query = {
    matches: initial,
    media: COMPACT_QUERY,
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  } as unknown as MediaQueryList & { matches: boolean };
  return {
    query,
    set(value: boolean) {
      (query as { matches: boolean }).matches = value;
      for (const listener of listeners) listener();
    },
  };
}

function setup(options: { compact?: boolean; sessions?: string[]; noHost?: boolean } = {}) {
  const app = document.createElement("div");
  app.id = "app";
  document.body.appendChild(app);
  const state = new AppState();
  if (!options.noHost) state.upsertHost(host("h1", options.sessions ?? ["a", "b", "c"]));
  const media = fakeQuery(options.compact ?? true);
  const unregister = vi.fn(() => Promise.resolve());
  let backHandler: (() => void) | null = null;
  const onBackButton = vi.fn((handler: () => void) => {
    backHandler = handler;
    return Promise.resolve({ unregister } as never);
  });
  const onCompactChange = vi.fn();
  const shell = mountCompactShell({
    app,
    state,
    waitingCount: () => 0,
    focusedLabel: () => state.focusedSessionKey(),
    onCompactChange,
    matchMedia: () => media.query,
    onBackButton: onBackButton as never,
  });
  return { app, state, media, shell, onCompactChange, onBackButton, unregister, back: () => backHandler?.() };
}

afterEach(() => {
  document.body.replaceChildren();
  // The cases do not dispose of their view; the class on <html> would
  // otherwise stay for the next one.
  document.documentElement.classList.remove("compact");
});

describe("compact view (Android spec 2026-10-27 §5.1)", () => {
  it("puts the header bar before everything else in #app", () => {
    const { app } = setup();
    expect(app.firstElementChild?.id).toBe("compact-bar");
    expect(app.classList.contains("compact")).toBe(true);
  });

  it("without a tile, shows the sidebar and does not let it close", () => {
    const { app, shell } = setup();
    expect(app.classList.contains("compact-sessions-open")).toBe(true);
    shell.setSessionsOpen(false);
    expect(shell.sessionsOpen()).toBe(true);
  });

  it("keeps the drawer closed without a host, so that the first run in the grid is visible", () => {
    const { app, state } = setup({ noHost: true });
    expect(app.classList.contains("compact-sessions-open")).toBe(false);
    state.upsertHost(host("h1", ["a"]));
    expect(app.classList.contains("compact-sessions-open")).toBe(true);
  });

  it("closes the drawer as soon as a session opens", () => {
    const { app, state } = setup();
    state.openSession("h1", "a");
    expect(app.classList.contains("compact-sessions-open")).toBe(false);
  });

  it("shows exactly one tile: the focused one is maximized", () => {
    const { state } = setup();
    state.openSession("h1", "a");
    state.openSession("h1", "b");
    expect(state.maximizedTile).toBe(state.focusedTile);
    expect(state.visibleTileIds()).toEqual([state.focusedTile]);
    const first = state.tiles[0].id;
    state.focusTile(first);
    expect(state.maximizedTile).toBe(first);
  });

  it("maximizes nothing with a single tile", () => {
    const { state } = setup();
    state.openSession("h1", "a");
    expect(state.maximizedTile).toBeNull();
  });

  it("releases its own maximize in the wide view and sets it again in the compact one", () => {
    const { app, state, media } = setup();
    state.openSession("h1", "a");
    state.openSession("h1", "b");
    media.set(false);
    expect(app.classList.contains("compact")).toBe(false);
    expect(state.maximizedTile).toBeNull();
    media.set(true);
    expect(state.maximizedTile).toBe(state.focusedTile);
  });

  it("reports a change of the view once its class is set", () => {
    const { app, media, onCompactChange } = setup();
    expect(onCompactChange).not.toHaveBeenCalled();
    onCompactChange.mockImplementation(() => expect(app.classList.contains("compact")).toBe(false));
    media.set(false);
    expect(onCompactChange).toHaveBeenCalledTimes(1);
  });

  it("changes nothing in the wide view", () => {
    const { app, state } = setup({ compact: false });
    state.openSession("h1", "a");
    state.openSession("h1", "b");
    expect(state.maximizedTile).toBeNull();
    expect(app.classList.contains("compact")).toBe(false);
    expect(app.classList.contains("compact-sessions-open")).toBe(false);
  });

  it("the button opens and closes the drawer", () => {
    const { app, state } = setup();
    state.openSession("h1", "a");
    const toggle = app.querySelector<HTMLButtonElement>(".compact-bar-toggle")!;
    toggle.click();
    expect(app.classList.contains("compact-sessions-open")).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    toggle.click();
    expect(app.classList.contains("compact-sessions-open")).toBe(false);
  });

  it("the back gesture closes the open drawer; otherwise nothing listens", async () => {
    const { app, state, onBackButton, unregister, back } = setup();
    // Without a tile no listener is registered; Android handles the gesture.
    expect(onBackButton).not.toHaveBeenCalled();
    state.openSession("h1", "a");
    app.querySelector<HTMLButtonElement>(".compact-bar-toggle")!.click();
    expect(onBackButton).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    back();
    expect(app.classList.contains("compact-sessions-open")).toBe(false);
    expect(unregister).toHaveBeenCalledTimes(1);
  });

  it("names the focused session in the header bar", () => {
    const { app, state } = setup();
    state.openSession("h1", "b");
    expect(app.querySelector(".compact-bar-title")?.textContent).toBe("h1/b");
  });

  it("removes the bar and the classes on dispose", () => {
    const { app, shell } = setup();
    shell.dispose();
    expect(app.querySelector("#compact-bar")).toBeNull();
    expect(app.className).toBe("");
  });

  // Dialogs, the host key prompt and the global banner sit outside #app; their
  // rules for narrow screens hang on <html>.
  it("sets the class compact on <html> too, exactly while the view is compact", () => {
    const { media, shell } = setup();
    const html = document.documentElement;
    expect(html.classList.contains("compact")).toBe(true);

    media.set(false);
    expect(html.classList.contains("compact")).toBe(false);
    media.set(true);
    expect(html.classList.contains("compact")).toBe(true);

    shell.dispose();
    expect(html.classList.contains("compact")).toBe(false);
  });

  it("leaves <html> without the class in the wide view", () => {
    setup({ compact: false });
    expect(document.documentElement.classList.contains("compact")).toBe(false);
  });
});
