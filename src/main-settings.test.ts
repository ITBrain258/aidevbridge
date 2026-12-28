import {
  terminalHoisted,
  invokeMock,
  hostEntry,
  flush,
  hostRow,
  hostIndicatorClass,
  hostActionButton,
  chord,
  runQuickOpenOption,
  escape,
  expandHost,
  openViaSidebar,
  focusedTileTitle,
  tileTitles,
  setupTwoHostsThreeSessions,
  connectFromSidebar,
  setupSavedHost,
  focusCount,
  startWithoutHostsForKeys,
  pressKey,
  STORED_SETTINGS_PATH,
  uiSettingsDto,
  sessionList,
} from "./test-support/main-harness";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { focusableElements, main, stopSessionStatusPoll } from "./main";
import { setTerminalPrefs, terminalPrefs } from "./terminal-prefs";
import type { UiSettingsDto, WorkspaceDto } from "./views/types";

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
