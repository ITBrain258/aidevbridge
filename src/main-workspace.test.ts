import {
  terminalHoisted,
  invokeMock,
  HostEntryLike,
  hostEntry,
  flush,
  hostKeyRequest,
  emitTransportLost,
  emitHostKeyRequest,
  hostRow,
  hostIndicatorClass,
  hostActionButton,
  hostMenuItem,
  dialogHostFormView,
  fillHostForm,
  chooseAgentAuth,
  submitDialogForm,
  chord,
  runQuickOpenOption,
  escape,
  expandHost,
  openViaSidebar,
  focusedTileTitle,
  tileTitles,
  connectFromSidebar,
  hostRetryButton,
  focusCount,
  uiSettingsDto,
  sessionItem,
  sessionList,
  statusPoll,
  statusPolls,
} from "./test-support/main-harness";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { main } from "./main";
import type { SessionListItemDto, StatusPollsDto, WorkspaceDto } from "./views/types";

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
      workspace_targets: Object.fromEntries(world.hosts.map(({ id, hostname, port, user }) => [id, { hostname, port, user }])),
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

  function staleSettings() {
    return uiSettingsDto({
      workspace_targets: { host_a: { hostname: KEY_A.hostname, port: 22, user: "old" } },
      workspace: {
        ...emptyWorkspace(),
        connected: ["host_a"],
        tiles: [{ slot: 0, host_id: "host_a", session: "a1" }],
        dirs: { host_a: { last: "/old", recent: ["/old"] } },
      },
    });
  }

  it("rechecks the workspace once when the account changed between the two startup reads", async () => {
    const fresh = uiSettingsDto({
      workspace_targets: { host_a: { hostname: KEY_A.hostname, port: 22, user: KEY_A.user } },
      workspace: { ...emptyWorkspace(), connected: ["host_a"] },
    });
    const read = vi.fn().mockResolvedValueOnce(staleSettings()).mockResolvedValue(fresh);
    await start({ hosts: [KEY_A], read, sessions: { "10.0.0.1": ["a1"] } });

    expect(read).toHaveBeenCalledTimes(2);
    expect(connectedHostnames()).toEqual([KEY_A.hostname]);
    expect(slots()).toEqual([]);
    expect(bannerShown()).toBe(false);
    chord("b");
    await vi.advanceTimersByTimeAsync(500);
    expect(workspaceWrites()[0].dirs).toEqual({});
    expect(calls("ui_settings")[2][1]).toEqual({
      patch: { workspace: workspaceWrites()[0], workspace_targets: fresh.workspace_targets },
    });
  });

  it("skips restore and saving after two mismatched reads and recommends a restart", async () => {
    const read = vi.fn().mockResolvedValue(staleSettings());
    await start({ hosts: [KEY_A], read, sessions: { "10.0.0.1": ["a1"] } });

    expect(connectedHostnames()).toEqual([]);
    expect(slots()).toEqual([]);
    expect(bannerShown()).toBe(true);
    expect(document.querySelector(".global-error-banner")?.textContent).toContain("Restart aidevbridge");
    chord("b");
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(workspaceWrites()).toEqual([]);
  });

  it("stops workspace writes after a target conflict, even when the layout keeps changing", async () => {
    const write = vi.fn().mockRejectedValue("workspace_targets_changed");
    await start({ hosts: [KEY_A], write });
    chord("b");
    await vi.advanceTimersByTimeAsync(500);
    expect(bannerShown()).toBe(true);
    expect(document.querySelector(".global-error-banner")?.textContent).toContain("Restart aidevbridge");
    chord("b");
    expandHost("A");
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).toHaveBeenCalledTimes(1);
  });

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

    expect(calls("remove_host")).toEqual([["remove_host", {
      id: "host_b", expected: { hostname: "10.0.0.2", port: 22, user: "m" },
    }]]);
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
    expect(calls("remove_host")).toEqual([["remove_host", {
      id: "host_c", expected: { hostname: "10.0.0.3", port: 22, user: "m" },
    }]]);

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

    it("switching from a key to ssh-agent on the same target keeps the tile", async () => {
      await start({
        hosts: [KEY_A],
        workspace: { connected: ["host_a"], tiles: [{ slot: 0, host_id: "host_a", session: "a1" }] },
        sessions: { "10.0.0.1": ["a1"] },
      });
      const view = await openEdit("A");
      const auth = view.querySelector<HTMLSelectElement>("select[name=auth]")!;
      auth.value = "agent";
      auth.dispatchEvent(new Event("change", { bubbles: true }));
      await save();
      expect(calls("update_host")[0][1]).toMatchObject({ entry: { auth_kind: "agent" } });
      expect(slots()).toEqual(["a1"]);
      expect(terminalHoisted.mountsByKey.get("r2/a1")).toBe(1);
    });

    it("a port change reconnects without attaching a session with the same name on the new target", async () => {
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
      expect(calls("update_host")[0][1]).toMatchObject({
        id: "host_a", expected: { hostname: KEY_A.hostname, port: 22, user: KEY_A.user }, entry: { port: 2222 },
      });
      expect(lastOf(calls("connect_host"))?.[1]).toMatchObject({ hostId: "r2", spec: { port: 2222 } });
      expect(hostIndicatorClass("A")).toContain("ind-on");
      expect(slots()).toEqual([]);
      expect(terminalHoisted.mountsByKey.has("r2/a1")).toBe(false);
      // Not a disconnect by the user (UX spec §7.1): the host stays in connected.
      chord("b");
      await vi.advanceTimersByTimeAsync(500);
      expect(lastOf(calls("ui_settings"))?.[1]).toMatchObject({
        patch: { workspace_targets: { host_a: { hostname: KEY_A.hostname, port: 2222, user: KEY_A.user } } },
      });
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
    it("a port change during reconnect ends the series and drops the tile", async () => {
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
      expect(slots()).toEqual([]);
      expect(terminalHoisted.mountsByKey.has("r2/a1")).toBe(false);
      // The host stays in the workspace with no tiles carried over.
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
      expect(calls("connect_host")).toHaveLength(2);
      chord("b");
      await vi.advanceTimersByTimeAsync(500);
      expect(lastOf(workspaceWrites())?.connected).toEqual(["host_a"]);
      expect(lastOf(workspaceWrites())?.tiles).toEqual([]);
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
      expect(slots()).toEqual([]);
      expect(terminalHoisted.mountsByKey.has("r2/a1")).toBe(false);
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
