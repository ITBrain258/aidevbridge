import {
  invokeMock,
  HostEntryLike,
  hostEntry,
  flush,
  listeners,
  hostKeyRequest,
  emitTransportLost,
  emitHostKeyRequest,
  windowErrors,
  windowErrorValue,
  hostRow,
  hostIndicatorClass,
  hostActionButton,
  hostMenuItem,
  dialogHostFormView,
  submitDialogForm,
  chord,
  runQuickOpenOption,
  expandHost,
  openViaSidebar,
  connectFromSidebar,
  hostRetryButton,
  globalErrorText,
  uiSettingsDto,
  sessionItem,
  socketSessions,
  sessionList,
  statusPoll,
  incompletePoll,
  statusPolls,
} from "./test-support/main-harness";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, stopSessionStatusPoll } from "./main";
import { appVersionLine } from "./version";
import type { SessionListDto, SessionListErrorDto, SocketPollDto, StatusPollsDto } from "./views/types";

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
    expect(names()).toEqual(["main"]);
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
