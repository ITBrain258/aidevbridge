// @vitest-environment node
// The writer of the [ui] fields (UX spec §6.7, §9.2): one field table for
// checking, loading and comparing, and one write 500 ms after the last change
// with only the fields that settings.toml does not hold yet.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TERMINAL_PREFS, type TerminalPrefs } from "../terminal-prefs";
import { UI_SETTINGS_PERSIST_MS, createUiSettingsSync, type UiFieldsPatch, type UiSettingsSync } from "./ui-settings-sync";

let write: ReturnType<typeof vi.fn<(patch: UiFieldsPatch) => Promise<unknown>>>;
let sync: UiSettingsSync;

beforeEach(() => {
  vi.useFakeTimers();
  write = vi.fn<(patch: UiFieldsPatch) => Promise<unknown>>().mockResolvedValue(undefined);
  sync = createUiSettingsSync(write);
});

afterEach(() => {
  sync.dispose();
  vi.useRealTimers();
});

function prefs(patch: Partial<TerminalPrefs> = {}): TerminalPrefs {
  return { ...DEFAULT_TERMINAL_PREFS, ...patch };
}

function writes(): UiFieldsPatch[] {
  return write.mock.calls.map(([patch]) => patch);
}

describe("ui-settings-sync: loading", () => {
  it("accepts every usable field and returns the same values for terminal-prefs", () => {
    const stored = sync.applyStored({
      terminal_font_size: 16,
      copy_on_select: true,
      ctrl_cv_clipboard: false,
      right_click: "paste",
      restore_workspace: false,
      sidebar_width: 300,
      screen_reader_mode: true,
      sidebar_rail: false,
      notify_waiting: true,
    });

    expect(stored.fields).toEqual({
      terminal_font_size: 16,
      copy_on_select: true,
      ctrl_cv_clipboard: false,
      right_click: "paste",
      restore_workspace: false,
      sidebar_width: 300,
      screen_reader_mode: true,
      sidebar_rail: false,
      notify_waiting: true,
    });
    expect(stored.prefs).toEqual({
      fontSize: 16,
      copyOnSelect: true,
      ctrlCvClipboard: false,
      rightClick: "paste",
      screenReaderMode: true,
    });
  });

  it("checks each field on its own: unusable values stay out, numbers come as integers within bounds", () => {
    const stored = sync.applyStored({
      terminal_font_size: 99,
      copy_on_select: "yes" as unknown as boolean,
      right_click: "context" as unknown as "menu",
      sidebar_width: 250.6,
    });

    expect(stored.fields).toEqual({ terminal_font_size: 20, sidebar_width: 251 });
    expect(stored.prefs).toEqual({ fontSize: 20 });
  });

  it("an empty answer returns nothing", () => {
    expect(sync.applyStored({})).toEqual({ fields: {}, prefs: {} });
  });
});

describe("ui-settings-sync: debounced writes", () => {
  it("writes 500 ms after the last change, with only the changed fields", async () => {
    sync.prefsChanged(prefs(), prefs({ fontSize: 14 }));
    await vi.advanceTimersByTimeAsync(300);
    sync.prefsChanged(prefs({ fontSize: 14 }), prefs({ fontSize: 15 }));
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS - 1);
    expect(writes()).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(writes()).toEqual([{ terminal_font_size: 15 }]);
  });

  it("Screen reader support is written as screen_reader_mode", async () => {
    sync.prefsChanged(prefs(), prefs({ screenReaderMode: true }));
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);

    expect(writes()).toEqual([{ screen_reader_mode: true }]);
  });

  // Sidebar spec 2026-11-14 §2.3: not a terminal field, so it has no
  // counterpart in terminal-prefs; the switch reports it directly.
  it("Icon rail when collapsed is written as sidebar_rail, and a saved value is not written again", async () => {
    sync.schedule("sidebar_rail", false);
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);
    expect(writes()).toEqual([{ sidebar_rail: false }]);

    sync.schedule("sidebar_rail", false);
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);
    expect(writes()).toHaveLength(1);
  });

  it("a sidebar_rail that is not a boolean stays out when loading", () => {
    expect(sync.applyStored({ sidebar_rail: "yes" as never }).fields.sidebar_rail).toBeUndefined();
    expect(sync.applyStored({ sidebar_rail: true }).fields.sidebar_rail).toBe(true);
  });

  it("several fields within the quiet time are written together", async () => {
    sync.prefsChanged(prefs(), prefs({ copyOnSelect: true, rightClick: "paste" }));
    sync.schedule("restore_workspace", false);
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);

    expect(writes()).toEqual([{ copy_on_select: true, right_click: "paste", restore_workspace: false }]);
  });

  it("the echo of loading writes nothing", async () => {
    const stored = sync.applyStored({ terminal_font_size: 16, copy_on_select: true });
    sync.prefsChanged(prefs(), prefs(stored.prefs));
    await vi.advanceTimersByTimeAsync(1000);

    expect(writes()).toEqual([]);
  });

  it("returning to the saved value within the quiet time writes nothing", async () => {
    sync.applyStored({ copy_on_select: false });
    sync.prefsChanged(prefs(), prefs({ copyOnSelect: true }));
    sync.prefsChanged(prefs({ copyOnSelect: true }), prefs());
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);

    expect(writes()).toEqual([]);
  });

  it("after a successful write the new value counts as saved", async () => {
    sync.applyStored({ right_click: "menu" });
    sync.prefsChanged(prefs(), prefs({ rightClick: "paste" }));
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);
    sync.prefsChanged(prefs({ rightClick: "paste" }), prefs());
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);

    expect(writes()).toEqual([{ right_click: "paste" }, { right_click: "menu" }]);
  });

  // Otherwise, without a loaded state, the defaults of the other fields would
  // overwrite the file.
  it("without a loaded state only the changed field is written", async () => {
    sync.prefsChanged(prefs(), prefs({ fontSize: 12 }));
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);

    expect(writes()).toEqual([{ terminal_font_size: 12 }]);
  });

  it("a failed write only reaches the console and does not count as saved", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      write.mockRejectedValueOnce("disk full");
      sync.schedule("copy_on_select", true);
      await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("disk full"));

      // The same value again: it was never saved.
      sync.schedule("copy_on_select", true);
      await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);
      expect(writes()).toEqual([{ copy_on_select: true }, { copy_on_select: true }]);
    } finally {
      warn.mockRestore();
    }
  });

  // `stored` changes only with the answer: without the wait, the value set
  // back would equal the old state, and the file would keep "on".
  it("returning to the saved value while the write still runs is written afterwards", async () => {
    sync.applyStored({ copy_on_select: false });
    let finishFirst!: () => void;
    write.mockReturnValueOnce(new Promise<void>((resolve) => (finishFirst = resolve)));
    sync.schedule("copy_on_select", true);
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);
    expect(writes()).toEqual([{ copy_on_select: true }]);

    sync.schedule("copy_on_select", false);
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);
    // At most one write at a time.
    expect(writes()).toEqual([{ copy_on_select: true }]);

    finishFirst();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes()).toEqual([{ copy_on_select: true }, { copy_on_select: false }]);
  });

  it("there and back during a running write writes nothing afterwards", async () => {
    sync.applyStored({ copy_on_select: false });
    let finishFirst!: () => void;
    write.mockReturnValueOnce(new Promise<void>((resolve) => (finishFirst = resolve)));
    sync.schedule("copy_on_select", true);
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);

    sync.schedule("copy_on_select", false);
    sync.schedule("copy_on_select", true);
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);
    finishFirst();
    await vi.advanceTimersByTimeAsync(0);

    // The file already holds "on".
    expect(writes()).toEqual([{ copy_on_select: true }]);
  });

  it("a change during a running write waits for its own quiet time", async () => {
    let finishFirst!: () => void;
    write.mockReturnValueOnce(new Promise<void>((resolve) => (finishFirst = resolve)));
    sync.schedule("sidebar_width", 300);
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);
    sync.schedule("sidebar_width", 320);
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);
    // The timer has run out and the first write still runs; another change
    // sets the timer again.
    sync.schedule("sidebar_width", 340);
    finishFirst();
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS - 1);
    expect(writes()).toEqual([{ sidebar_width: 300 }]);

    await vi.advanceTimersByTimeAsync(1);
    expect(writes()).toEqual([{ sidebar_width: 300 }, { sidebar_width: 340 }]);
  });

  it("dispose drops a pending write", async () => {
    sync.schedule("restore_workspace", false);
    sync.dispose();
    await vi.advanceTimersByTimeAsync(1000);

    expect(writes()).toEqual([]);
  });
});

// `ui-settings.ts` writes the sidebar width this way, once per finished change
// at the resize handle.
describe("ui-settings-sync: planning a single field", () => {
  it("numbers are written as integers", async () => {
    sync.schedule("sidebar_width", 301.6);
    sync.schedule("terminal_font_size", 13.6);
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);

    expect(writes()).toEqual([{ sidebar_width: 302, terminal_font_size: 14 }]);
  });

  it("a value that is not a number is dropped", async () => {
    sync.schedule("sidebar_width", Number.NaN);
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);

    expect(writes()).toEqual([]);
  });

  it("a value already saved is not written again", async () => {
    sync.applyStored({ sidebar_width: 300 });
    sync.schedule("sidebar_width", 300);
    await vi.advanceTimersByTimeAsync(UI_SETTINGS_PERSIST_MS);

    expect(writes()).toEqual([]);
  });
});
