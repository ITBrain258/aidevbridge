import { afterEach, describe, expect, it, vi } from "vitest";
import { mountAppearanceSection } from "./settings-appearance";
import { DEFAULT_KEYMAP } from "../keymap";
import { THEMES, type ThemeId } from "../theme";

function mount(current: ThemeId = "turquoise", unknownStoredTheme: string | null = null, sidebarRail = true) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const onThemeChange = vi.fn();
  const onPersist = vi.fn();
  const onSidebarRailChange = vi.fn();
  const handle = mountAppearanceSection(container, {
    current,
    unknownStoredTheme,
    onThemeChange,
    onPersist,
    sidebarRail,
    onSidebarRailChange,
    keymap: DEFAULT_KEYMAP,
  });
  return { container, handle, onThemeChange, onPersist, onSidebarRailChange };
}

function radios(container: HTMLElement, name: "accent" | "base"): HTMLInputElement[] {
  return Array.from(container.querySelectorAll<HTMLInputElement>(`input[type="radio"][name="${name}"]`));
}

function radio(container: HTMLElement, name: "accent" | "base", value: string): HTMLInputElement {
  return container.querySelector<HTMLInputElement>(`input[type="radio"][name="${name}"][value="${value}"]`)!;
}

function choose(input: HTMLInputElement): void {
  input.checked = true;
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

const ACCENT_NAMES = ["Turquoise", "Blue", "Violet", "Pink", "Red", "Orange", "Green"];

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

const BASE_IDS = ["graphite", "slate", "midnight", "mocha", "plum", "pine"];

describe("settings-appearance (colour choice spec 2026-09-14 §6, settings framework spec 2026-09-14 §5)", () => {
  it("two colour cards with seven accents and six bases; the legend is the card title", () => {
    const { container } = mount("red-slate");
    // The colour cards carry their legend as the title; only the Sidebar
    // card below them, with the switch, has a heading.
    expect(Array.from(container.querySelectorAll("h3"), (h) => h.textContent)).toEqual(["Sidebar"]);
    expect(
      Array.from(
        container.querySelectorAll(".settings-card > fieldset.settings-group > legend.settings-card-title"),
        (l) => l.textContent,
      ),
    ).toEqual(["Accent color", "Background"]);
    expect(radios(container, "accent").map((r) => r.value)).toEqual([
      "turquoise", "blue", "violet", "pink", "red", "orange", "green",
    ]);
    expect(radios(container, "base").map((r) => r.value)).toEqual(BASE_IDS);
    expect(radios(container, "accent").filter((r) => r.checked).map((r) => r.value)).toEqual(["red"]);
    expect(radios(container, "base").filter((r) => r.checked).map((r) => r.value)).toEqual(["slate"]);
  });

  it("each swatch names itself as aria-label and title; the chosen one stands next to them as text", () => {
    const { container } = mount("violet-graphite");
    const options = Array.from(container.querySelectorAll<HTMLElement>("label.accent-option"));
    expect(options.map((o) => o.title)).toEqual(ACCENT_NAMES);
    expect(options.map((o) => o.dataset.accent)).toEqual([
      "turquoise", "blue", "violet", "pink", "red", "orange", "green",
    ]);
    expect(radios(container, "accent").map((r) => r.getAttribute("aria-label"))).toEqual(ACCENT_NAMES);
    expect(container.querySelectorAll(".accent-dot[aria-hidden='true']")).toHaveLength(7);
    expect(container.querySelector(".accent-current")?.textContent).toBe("Violet");
    choose(radio(container, "accent", "green"));
    expect(container.querySelector(".accent-current")?.textContent).toBe("Green");
  });

  it("the base cards carry their names and their base as data-base", () => {
    const { container } = mount();
    const cards = Array.from(container.querySelectorAll<HTMLElement>("label.base-card"));
    expect(cards.map((c) => c.dataset.base)).toEqual(BASE_IDS);
    expect(Array.from(container.querySelectorAll(".base-card-name"), (n) => n.textContent)).toEqual([
      "Graphite",
      "Slate",
      "Midnight",
      "Mocha",
      "Plum",
      "Pine",
    ]);
    expect(container.querySelectorAll(".base-swatches[aria-hidden='true']")).toHaveLength(6);
  });

  // Sidebar spec 2026-11-14 §2.3: the icon rail switch.
  it("the Sidebar card stands below the colours and carries the icon rail switch with the shortcut in its hint", () => {
    const { container } = mount();
    const cards = Array.from(container.querySelectorAll(".settings-appearance > .settings-card"));
    expect(cards).toHaveLength(3);
    const card = cards[2];
    expect(card.querySelector(".settings-card-title")?.textContent).toBe("Sidebar");
    const toggle = card.querySelector<HTMLButtonElement>('button[role="switch"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(card.textContent).toContain("Icon rail when collapsed");
    expect(card.textContent).toContain(
      "Keeps a narrow strip with your hosts and their state when you collapse the sidebar. Off hides the sidebar completely and removes the collapse button; Ctrl+Shift+B hides the sidebar and brings it back.",
    );
  });

  it("the switch shows the stored value and reports every toggle", () => {
    const { container, onSidebarRailChange, onPersist } = mount("turquoise", null, false);
    const toggle = container.querySelector<HTMLButtonElement>('.settings-card button[role="switch"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    toggle.click();
    expect(onSidebarRailChange).toHaveBeenCalledTimes(1);
    expect(onSidebarRailChange).toHaveBeenLastCalledWith(true);
    toggle.click();
    expect(onSidebarRailChange).toHaveBeenLastCalledWith(false);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    // The switch writes no theme.
    expect(onPersist).not.toHaveBeenCalled();
  });

  it("every change calls onThemeChange at once with the id from both groups", () => {
    const { container, onThemeChange } = mount("turquoise");
    choose(radio(container, "accent", "violet"));
    expect(onThemeChange).toHaveBeenLastCalledWith("violet-graphite");
    choose(radio(container, "base", "slate"));
    expect(onThemeChange).toHaveBeenLastCalledWith("violet-slate");
    choose(radio(container, "accent", "blue"));
    expect(onThemeChange).toHaveBeenLastCalledWith("slate");
    choose(radio(container, "base", "graphite"));
    expect(onThemeChange).toHaveBeenLastCalledWith("blue-graphite");
  });

  it("onPersist once after 150 ms without a change, with the latest state", () => {
    vi.useFakeTimers();
    const { container, onPersist } = mount("turquoise");
    choose(radio(container, "accent", "red"));
    vi.advanceTimersByTime(100);
    choose(radio(container, "base", "slate"));
    vi.advanceTimersByTime(149);
    expect(onPersist).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onPersist).toHaveBeenCalledTimes(1);
    expect(onPersist).toHaveBeenCalledWith("red-slate");
  });

  it("dispose writes a pending value at once, exactly once", () => {
    vi.useFakeTimers();
    const { container, handle, onPersist } = mount("turquoise");
    choose(radio(container, "base", "slate"));
    handle.dispose();
    expect(onPersist).toHaveBeenCalledTimes(1);
    expect(onPersist).toHaveBeenCalledWith("turquoise-slate");
    vi.advanceTimersByTime(500);
    expect(onPersist).toHaveBeenCalledTimes(1);
    expect(container.childElementCount).toBe(0);
  });

  // The DOM half of the promise "one tab stop per group": a native radio
  // group has exactly ONE tab stop, on its chosen member. That requires
  // exactly one chosen radio in each group after the mount. The focus trap
  // half is in `main.test.ts`.
  it("after the mount exactly one radio per group is chosen, and each group shares its name", () => {
    for (const current of THEMES) {
      const { container } = mount(current);
      const all = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
      // Seven accents and six bases.
      expect(all).toHaveLength(13);
      expect(new Set(all.map((r) => r.name))).toEqual(new Set(["accent", "base"]));
      expect(all.filter((r) => r.checked).map((r) => r.name).sort(), current).toEqual(["accent", "base"]);
      document.body.replaceChildren();
    }
  });

  it("shows the hint only for an unknown stored value", () => {
    expect(mount("turquoise", null).container.querySelector(".settings-hint")).toBeNull();
    const hint = mount("turquoise", "sepia").container.querySelector(".settings-hint");
    expect(hint?.textContent).toBe(
      "Your settings name a color theme this version doesn't know ('sepia'). Using Turquoise on Graphite.",
    );
  });
});
