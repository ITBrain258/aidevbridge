import {
  windowHoisted,
  terminalHoisted,
  invokeMock,
  listenMock,
  HostEntryLike,
  hostEntry,
  flush,
  listeners,
  emitTransportLost,
  emitControlState,
  hostRow,
  hostIndicatorClass,
  hostActionButton,
  hostMenuItem,
  fillHostForm,
  chooseAgentAuth,
  submitDialogForm,
  chord,
  expandHost,
  sessionButton,
  openViaSidebar,
  focusedTileTitle,
  tileTitles,
  connectFromSidebar,
  hostRetryButton,
  pressKey,
  sessionItem,
  socketSessions,
  sessionList,
  statusPoll,
  incompletePoll,
  statusPolls,
} from "./test-support/main-harness";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { main } from "./main";
import { LOOKED_AT_MS } from "./views/announcements";
import type {
  SessionListDto,
  SessionListErrorDto,
  SessionListItemDto,
  SocketPollDto,
  StatusPollDto,
  StatusPollsDto,
} from "./views/types";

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

  it.each(["newer list", "control repair", "different error generation"])("ignores an obsolete poll failure after a %s", async (why) => {
    const idle = sessionItem({ display_name: "s1", session_id: 1, status: "idle" });
    await connectWithItems([idle]);
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    let reject!: (error: unknown) => void;
    const stalled = new Promise<StatusPollsDto>((_, fail) => { reject = fail; });
    invokeMock.mockImplementation((command: string) => {
      if (command === "poll_status") return stalled;
      if (command === "list_sessions") return Promise.resolve(sessionList([idle]));
      return Promise.resolve(undefined);
    });
    await pass(2000);
    expect(callsOf("poll_status")).toBe(1);
    if (why === "newer list") hostActionButton("h1", "Reload sessions").click();
    if (why === "control repair") {
      emitControlState("r1", 1, "reconnecting");
      emitControlState("r1", 1, "ready");
    }
    await flush();
    reject({ code: "other", message: "poll failed", control_generation: why === "different error generation" ? 1 : 0 });
    await flush();
    expect(document.querySelector(".tile-agent:not([hidden]) .st")?.textContent).toBe("Idle");
  });

  it("keeps the previous inventory and pauses polling on an unsupported psmux until a successful retry", async () => {
    await connectWithItems([S1]);
    expandHost("h1");
    openViaSidebar("h1", "s1");
    await flush();
    const error = { code: "unsupported_psmux", message: "Unsupported psmux 3.9", control_generation: 0 };
    answer(statusPoll([]), { own: socketSessions([], { error }), default: null });
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    expect(names()).toEqual(["s1"]);
    expect(tileTitles()).toEqual(["s1"]);
    expect(document.querySelector(".session-list-notice")?.textContent).toContain(error.message);
    expect(hostActionButton("h1", "New session").getAttribute("aria-disabled")).toBe("true");
    await pass(4000);
    expect(callsOf("poll_status")).toBe(0);

    answer(statusPoll([{ session_id: 1, status: "idle" }]), [S1]);
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    expect(document.querySelector(".session-list-notice")).toBeNull();
    await pass(2000);
    expect(callsOf("poll_status")).toBe(1);
  });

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
    expect(calls("remove_host")).toEqual([["remove_host", {
      id: "s1", expected: { hostname: "10.0.0.1", port: 22, user: "m" },
    }]]);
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
    expect(calls("remove_host")).toEqual([["remove_host", {
      id: "s1", expected: { hostname: "10.0.0.1", port: 22, user: "m" },
    }]]);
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
