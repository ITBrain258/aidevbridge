import {
  terminalHoisted,
  invokeMock,
  HostEntryLike,
  hostEntry,
  flush,
  SAMPLE_FINGERPRINT,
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
  submitDialogForm,
  fireKeydown,
  submitEditForm,
  chord,
  escape,
  expandHost,
  sessionButton,
  openViaSidebar,
  tileTitles,
  maximizedTileTitle,
  setupTwoHostsThreeSessions,
  hostRetryButton,
  setupSavedHost,
  globalErrorText,
  sessionList,
} from "./test-support/main-harness";
import { describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { focusableElements, main } from "./main";
import { TRUST_DELAY_MS } from "./views/host-key-prompt";
import type { SessionListDto } from "./views/types";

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
      row().querySelector<HTMLButtonElement>(".session-kill-btn")!.click();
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
    row().querySelector<HTMLButtonElement>(".session-kill-btn")!.click();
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

    const button = hostActionButton("h1", "New session");
    expect(button.disabled).toBe(true);
    button.click();
    await flush();

    expect(document.querySelector(".dialog-panel")).toBeNull();
    // And not answered with a message after all: a disabled button states
    // its refusal itself, and a banner next to it would be noise.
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
    expect(invokeMock).toHaveBeenCalledWith("remove_host", {
      id: "s1", expected: { hostname: "10.0.0.1", port: 22, user: "m" },
    });
    // The mix-up itself, ruled out explicitly: with the runtime ID
    // `remove_host` would find nothing and change nothing.
    expect(invokeMock).not.toHaveBeenCalledWith("remove_host", expect.objectContaining({ id: "r1" }));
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
