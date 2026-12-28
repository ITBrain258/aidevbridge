import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { DEFAULT_TERMINAL_PREFS, setTerminalPrefs, terminalPrefs } from "../terminal-prefs";
import { createUiSettings } from "./ui-settings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  setTerminalPrefs(DEFAULT_TERMINAL_PREFS);
});

it.each([0, 600])("keeps local edits when startup settings arrive after %i ms", async (delay) => {
  vi.useFakeTimers();
  let resolve!: (value: unknown) => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise((done) => { resolve = done; }))
    .mockResolvedValue({});
  const ui = createUiSettings({ applyFontSize: vi.fn(), applySidebarRail: vi.fn(), applySidebarWidth: vi.fn() });
  try {
    const read = ui.load();
    ui.onRestoreWorkspaceChange(false);
    ui.onNotifyWaitingChange(true);
    ui.onSidebarRailChange(false);
    ui.persistTheme("slate");
    setTerminalPrefs({ fontSize: 18 });
    await vi.advanceTimersByTimeAsync(delay);
    resolve({ restore_workspace: true, notify_waiting: false, sidebar_rail: true, terminal_font_size: 13,
      copy_on_select: true, theme: "obsolete", workspace: {} });
    expect(await read).toEqual({ restore: false, workspace: {} });
    expect(ui.notifyWaiting()).toBe(true);
    expect(ui.sidebarRail()).toBe(false);
    expect(ui.unknownStoredTheme()).toBeNull();
    expect(terminalPrefs()).toMatchObject({ fontSize: 18, copyOnSelect: true });
    await vi.advanceTimersByTimeAsync(600);
    expect(vi.mocked(invoke).mock.calls).toEqual([
      ["ui_settings", { patch: null }],
      ["ui_settings", { patch: { theme: "slate" } }],
      ["ui_settings", { patch: { terminal_font_size: 18, restore_workspace: false, notify_waiting: true, sidebar_rail: false } }],
    ]);
  } finally {
    ui.dispose();
  }
});
