import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_KEYMAP } from "../keymap";
import { DEFAULT_TERMINAL_PREFS, setTerminalPrefs } from "../terminal-prefs";
import type { ThemeId } from "../theme";
import { mountSettingsDialog, type SettingsDialogOptions } from "./settings-dialog";

function mount(extra: Partial<SettingsDialogOptions> = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const onThemeChange = vi.fn();
  const onPersist = vi.fn();
  const onRestoreWorkspaceChange = vi.fn();
  const onSidebarRailChange = vi.fn();
  const handle = mountSettingsDialog(container, {
    currentTheme: () => "turquoise",
    unknownStoredTheme: () => null,
    onThemeChange,
    onPersist,
    restoreWorkspace: () => true,
    onRestoreWorkspaceChange,
    sidebarRail: () => true,
    onSidebarRailChange,
    settingsPath: () => null,
    ...extra,
  });
  return { container, handle, onPersist, onRestoreWorkspaceChange, onSidebarRailChange };
}

const SECTIONS = ["General", "Appearance", "Terminal", "Shortcuts", "About"];
const tabs = (c: HTMLElement) => Array.from(c.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
const tab = (c: HTMLElement, name: string) => tabs(c)[SECTIONS.indexOf(name)];
const panel = (c: HTMLElement) => c.querySelector<HTMLElement>('[role="tabpanel"]')!;
const selected = (c: HTMLElement) => tabs(c).map((t) => t.getAttribute("aria-selected"));
const only = (name: string) => SECTIONS.map((section) => String(section === name));

function press(target: HTMLElement, key: string): void {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

function choose(input: HTMLInputElement): void {
  input.checked = true;
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

beforeEach(() => {
  setTerminalPrefs({ ...DEFAULT_TERMINAL_PREFS });
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("settings-dialog: frame with vertical tabs (settings framework spec 2026-09-14 §3, UX spec §9.1)", () => {
  it("five tabs in a fixed order; the first is chosen and shows General", () => {
    const { container } = mount();
    const list = container.querySelector<HTMLElement>('[role="tablist"]')!;
    expect(list.getAttribute("aria-orientation")).toBe("vertical");
    expect(list.getAttribute("aria-label")).toBe("Settings sections");
    expect(tabs(container).map((t) => t.textContent)).toEqual(SECTIONS);
    expect(selected(container)).toEqual(only("General"));
    expect(tabs(container).map((t) => t.tabIndex)).toEqual([0, -1, -1, -1, -1]);
    expect(panel(container).querySelector(".settings-card-title")?.textContent).toBe("Startup");
  });

  // Sidebar spec 2026-11-14 §3: the brand mark in the sidebar footer opens
  // the dialog on About.
  it("a named section is chosen and shown when the dialog opens", () => {
    const { container } = mount({ initialSection: "about", settingsPath: () => "C:\\settings.toml" });
    expect(selected(container)).toEqual(only("About"));
    expect(tabs(container).map((t) => t.tabIndex)).toEqual([-1, -1, -1, -1, 0]);
    expect(panel(container).querySelector(".settings-card-title")?.textContent).toBe("aidevbridge");
    expect(panel(container).querySelector(".settings-general")).toBeNull();
  });

  it("an unknown section falls back to the first", () => {
    const { container } = mount({ initialSection: "nope" as never });
    expect(selected(container)).toEqual(only("General"));
  });

  it("tabs and panel are wired to each other", () => {
    const { container } = mount();
    const p = panel(container);
    expect(tabs(container).map((t) => t.getAttribute("aria-controls"))).toEqual(SECTIONS.map(() => p.id));
    expect(p.getAttribute("aria-labelledby")).toBe(tabs(container)[0].id);
    expect(p.tabIndex).toBe(0);
  });

  it("a click switches the section and disposes of the old one; a pending theme is written at once", () => {
    vi.useFakeTimers();
    const { container, onPersist } = mount();
    tab(container, "Appearance").click();
    choose(container.querySelector<HTMLInputElement>('input[name="base"][value="slate"]')!);
    tab(container, "Shortcuts").click();
    expect(onPersist).toHaveBeenCalledTimes(1);
    expect(onPersist).toHaveBeenCalledWith("slate");
    expect(selected(container)).toEqual(only("Shortcuts"));
    expect(tabs(container).map((t) => t.tabIndex)).toEqual([-1, -1, -1, 0, -1]);
    expect(panel(container).getAttribute("aria-labelledby")).toBe(tab(container, "Shortcuts").id);
    expect(panel(container).querySelector('input[type="radio"]')).toBeNull();
    expect(panel(container).querySelector(".settings-shortcuts")).not.toBeNull();
  });

  it("arrow keys switch with wrap-around, Home/End jump to the ends, the focus follows", () => {
    const { container } = mount();
    const all = tabs(container);
    const [first, second] = all;
    const last = all[all.length - 1];
    first.focus();
    press(first, "ArrowUp");
    expect(selected(container)).toEqual(only("About"));
    expect(document.activeElement).toBe(last);
    press(last, "ArrowDown");
    expect(selected(container)).toEqual(only("General"));
    expect(document.activeElement).toBe(first);
    press(first, "ArrowDown");
    expect(document.activeElement).toBe(second);
    expect(panel(container).querySelector('input[name="accent"]')).not.toBeNull();
    press(second, "End");
    expect(selected(container)).toEqual(only("About"));
    press(last, "Home");
    expect(selected(container)).toEqual(only("General"));
  });

  it("other keys on a tab do nothing", () => {
    const { container } = mount();
    const [first] = tabs(container);
    first.focus();
    press(first, "a");
    press(first, "ArrowRight");
    expect(selected(container)).toEqual(only("General"));
  });

  it("General shows the stored switch and reports a change", () => {
    const { container, onRestoreWorkspaceChange } = mount({ restoreWorkspace: () => false });
    const toggle = panel(container).querySelector<HTMLButtonElement>('button[role="switch"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    toggle.click();

    expect(onRestoreWorkspaceChange).toHaveBeenCalledWith(true);
  });

  // Sidebar spec 2026-11-14 §2.3: the icon rail switch under Appearance.
  it("Appearance shows the stored icon rail switch and reports a change", () => {
    const { container, onSidebarRailChange } = mount({ sidebarRail: () => false });
    tab(container, "Appearance").click();
    const toggle = panel(container).querySelector<HTMLButtonElement>('button[role="switch"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    toggle.click();

    expect(onSidebarRailChange).toHaveBeenCalledWith(true);
  });

  it("the hint of the switch names the shortcut from the key bindings passed in", () => {
    const { container } = mount({ keymap: { ...DEFAULT_KEYMAP, "sidebar.toggle": "Ctrl+Alt+S" } });
    tab(container, "Appearance").click();
    const toggle = panel(container).querySelector<HTMLButtonElement>('button[role="switch"]')!;
    const hint = panel(container).querySelector(`#${toggle.getAttribute("aria-describedby")}`);
    expect(hint?.textContent).toContain("Ctrl+Alt+S hides the sidebar and brings it back.");
  });

  it("after switching sections, Appearance shows the switch as last set", () => {
    let rail = true;
    const { container } = mount({
      sidebarRail: () => rail,
      onSidebarRailChange: (value) => {
        rail = value;
      },
    });
    tab(container, "Appearance").click();
    panel(container).querySelector<HTMLButtonElement>('button[role="switch"]')!.click();

    tab(container, "Terminal").click();
    tab(container, "Appearance").click();

    expect(panel(container).querySelector('button[role="switch"]')!.getAttribute("aria-checked")).toBe("false");
  });

  it("Terminal shows the cards Text, Clipboard and Accessibility", () => {
    const { container } = mount();
    tab(container, "Terminal").click();
    expect(
      Array.from(panel(container).querySelectorAll(".settings-card-title"), (title) => title.textContent),
    ).toEqual(["Text", "Clipboard", "Accessibility"]);
  });

  it("key bindings passed in reach the overview", () => {
    const { container } = mount({ keymap: { ...DEFAULT_KEYMAP, "session.new": "Ctrl+Shift+J" } });
    tab(container, "Shortcuts").click();
    const newSessionRow = Array.from(panel(container).querySelectorAll(".settings-row")).find(
      (row) => row.querySelector("dt")?.textContent === "New session",
    )!;
    expect(Array.from(newSessionRow.querySelectorAll("kbd"), (k) => k.textContent)).toEqual(["Ctrl", "Shift", "J"]);
  });

  it("About shows the version card with the settings file", () => {
    const { container } = mount({ settingsPath: () => "C:\\settings.toml" });
    tab(container, "About").click();
    expect(panel(container).querySelector(".settings-card-title")?.textContent).toBe("aidevbridge");
    expect(panel(container).querySelector(".settings-value--path")?.textContent).toBe("C:\\settings.toml");
  });

  // Switching sections disposes of the old one and mounts the new one, so
  // each section reads its value from the source when it mounts, not from a
  // value taken when the dialog opened.
  it("after switching sections, General shows the switch as last set", () => {
    let restore = true;
    const { container } = mount({
      restoreWorkspace: () => restore,
      onRestoreWorkspaceChange: (value) => {
        restore = value;
      },
    });
    panel(container).querySelector<HTMLButtonElement>('button[role="switch"]')!.click();

    tab(container, "Terminal").click();
    tab(container, "General").click();

    expect(panel(container).querySelector('button[role="switch"]')!.getAttribute("aria-checked")).toBe("false");
  });

  it("after switching sections, Appearance shows the colour chosen last", () => {
    let theme: ThemeId = "turquoise";
    const { container } = mount({
      currentTheme: () => theme,
      onThemeChange: (next) => {
        theme = next;
      },
    });
    tab(container, "Appearance").click();
    choose(panel(container).querySelector<HTMLInputElement>('input[name="base"][value="slate"]')!);

    tab(container, "Shortcuts").click();
    tab(container, "Appearance").click();

    expect(panel(container).querySelector<HTMLInputElement>('input[name="base"][value="slate"]')!.checked).toBe(true);
    // The accent was Graphite's own and went along to Slate's own.
    expect(panel(container).querySelector<HTMLInputElement>('input[name="accent"][value="blue"]')!.checked).toBe(true);
  });

  it("the hint about an unknown theme follows its source", () => {
    let unknown: string | null = "fancy";
    const { container } = mount({ unknownStoredTheme: () => unknown });
    tab(container, "Appearance").click();
    expect(panel(container).querySelector(".settings-hint")).not.toBeNull();

    unknown = null;
    tab(container, "Shortcuts").click();
    tab(container, "Appearance").click();

    expect(panel(container).querySelector(".settings-hint")).toBeNull();
  });

  it("About shows the path at the next mount once it is known", () => {
    let path: string | null = null;
    const { container } = mount({ settingsPath: () => path });
    tab(container, "About").click();
    expect(panel(container).querySelector(".settings-value--path")).toBeNull();

    path = "C:\\settings.toml";
    tab(container, "General").click();
    tab(container, "About").click();

    expect(panel(container).querySelector(".settings-value--path")?.textContent).toBe("C:\\settings.toml");
  });

  it("dispose disposes of the open section and empties the container", () => {
    vi.useFakeTimers();
    const { container, handle, onPersist } = mount();
    tab(container, "Appearance").click();
    choose(container.querySelector<HTMLInputElement>('input[name="accent"][value="red"]')!);
    handle.dispose();
    expect(onPersist).toHaveBeenCalledWith("red-graphite");
    expect(container.childElementCount).toBe(0);
  });
});
