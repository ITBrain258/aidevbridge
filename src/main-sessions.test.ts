import {
  terminalHoisted,
  invokeMock,
  listenMock,
  hostEntry,
  setupDom,
  flush,
  listeners,
  HostKeyRequestLike,
  hostKeyRequest,
  emitTransportLost,
  emitControlState,
  emitHostKeyRequest,
  hostRow,
  hostIndicatorClass,
  hostActionButton,
  hostMenuButton,
  hostMenuItem,
  dialogHostFormView,
  fillHostForm,
  chooseAgentAuth,
  submitEditForm,
  chord,
  expandHost,
  sessionButton,
  openViaSidebar,
  tileTitles,
  setupTwoHostsThreeSessions,
  hostRetryButton,
  setupSavedHost,
  connectExpandThenDisconnect,
  globalErrorText,
  focusCount,
  state1FocusedTileHasTerminal,
  sessionItem,
  sessionList,
} from "./test-support/main-harness";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { main } from "./main";
import { appVersionLine } from "./version";
import type { SessionListDto } from "./views/types";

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
    expect(invokeMock).toHaveBeenCalledWith("remove_host", {
      id: "s1", expected: { hostname: "10.0.0.1", port: 22, user: "m" },
    });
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
    const menu = document.querySelector(".sb-menu")!;
    expect(menu.textContent).toContain("Edit…");
    expect(menu.textContent).not.toContain("Reload sessions");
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

  it("does not leave an empty tile when a session ends right after creation", async () => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    answer(() => Promise.resolve(sessionList(["s1", "s2"])));
    await createFreshSession();
    expect(tileTitles()).toEqual([]);
    expect(bannerText()).toContain("no longer listed");
  });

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
