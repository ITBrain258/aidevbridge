import {
  terminalHoisted,
  invokeMock,
  hostEntry,
  setupDom,
  flush,
  emitTransportLost,
  hostRow,
  hostIndicatorClass,
  hostActionButton,
  hostMenuButton,
  chord,
  runQuickOpenOption,
  escapeFrom,
  escape,
  expandHost,
  sessionButton,
  openViaSidebar,
  badgeForTitle,
  focusedTileTitle,
  tileTitles,
  tilesInOrder,
  maximizedTileTitle,
  setupTwoHostsThreeSessions,
  connectFromSidebar,
  setupSavedHost,
  globalErrorText,
  sessionList,
} from "./test-support/main-harness";
import { appCss } from "./test-support/app-css";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { main, stopSessionStatusPoll } from "./main";
import { MAX_TILES_PER_HOST } from "./state/tile-assignment";
import { NEUTRAL_NOTICE_MS } from "./views/error-banner";
import type { SessionListDto } from "./views/types";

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

  it.each([false, true])("ignores a session removed while Quick Open was open (replace = %s)", async (ctrlKey) => {
    await setupTwoHostsThreeSessions();
    expandHost("h1");
    openViaSidebar("h1", "s1");
    let resolve!: (value: SessionListDto) => void;
    const listed = new Promise<SessionListDto>((yes) => { resolve = yes; });
    invokeMock.mockImplementation((command: string) => command === "list_sessions" ? listed : Promise.resolve(undefined));
    hostActionButton("h1", "Reload sessions").click();
    await flush();
    chord("p");
    const input = document.querySelector<HTMLInputElement>(".dialog-panel .quick-open-input")!;
    input.value = "s2";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    resolve(sessionList(["s1"]));
    await flush();

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ctrlKey }));
    await flush();
    expect(tileTitles()).toEqual(["s1"]);
    expect(globalErrorText()).toContain("no longer listed");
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
    const cssText = appCss;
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
    const cssText = appCss;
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
