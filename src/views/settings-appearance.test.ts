import { afterEach, describe, expect, it, vi } from "vitest";
import { mountAppearanceSection } from "./settings-appearance";
import { DEFAULT_KEYMAP } from "../keymap";
import { TERMINAL_PALETTES } from "../terminal-palette";
import {
  DEFAULT_ACCENT, hasThemeAccent, THEMES, themeParts, themeWithBase, type BaseId, type ThemeId,
} from "../theme";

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

const checked = (container: HTMLElement, name: "accent" | "base") =>
  radios(container, name).filter((r) => r.checked).map((r) => r.value);

/** The accent each theme card shows, in the order of the cards. */
const cardAccents = (container: HTMLElement) =>
  Array.from(container.querySelectorAll<HTMLElement>("label.theme-card"), (card) => card.dataset.accent);

const accentHint = (container: HTMLElement) => container.querySelector(".accent-row .settings-row-hint")?.textContent;

/** What describes each theme radio for a screen reader, in the order of the
 * cards. */
const cardDescriptions = (container: HTMLElement) =>
  radios(container, "base").map((r) => document.getElementById(r.getAttribute("aria-describedby")!)!.textContent);

/** `#RRGGBB` as jsdom gives an inline colour back. */
function rgb(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${n >> 16}, ${(n >> 8) & 255}, ${n & 255})`;
}

const ACCENT_IDS = ["turquoise", "blue", "violet", "pink", "red", "orange", "green"];
const ACCENT_NAMES = ["Turquoise", "Blue", "Violet", "Pink", "Red", "Orange", "Green"];
const BASE_IDS = ["graphite", "slate", "midnight", "mocha", "plum", "pine"];
const NOTE = "A theme sets the surfaces, the terminal colors and an accent color of its own.";

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("settings-appearance (appearance spec 2026-12-14 §5, settings framework spec 2026-09-14 §5)", () => {
  it("the Theme card holds six themes and, below them, seven accents; its legend is the card title", () => {
    const { container } = mount("red-slate");
    // The Theme card carries its legend as the title; only the Sidebar card
    // below it, with the switch, has a heading.
    expect(Array.from(container.querySelectorAll("h3"), (h) => h.textContent)).toEqual(["Sidebar"]);
    expect(
      Array.from(
        container.querySelectorAll(".settings-card > fieldset.settings-group > legend.settings-card-title"),
        (l) => l.textContent,
      ),
    ).toEqual(["Theme"]);
    expect(radios(container, "base").map((r) => r.value)).toEqual(BASE_IDS);
    expect(radios(container, "accent").map((r) => r.value)).toEqual(ACCENT_IDS);
    expect(checked(container, "base")).toEqual(["slate"]);
    expect(checked(container, "accent")).toEqual(["red"]);
    // Both groups stand in the same card, the themes first.
    const card = container.querySelector(".settings-appearance > .settings-card")!;
    expect(card.querySelectorAll('input[type="radio"]')).toHaveLength(13);
    expect(card.querySelector('input[type="radio"]')).toBe(radio(container, "base", "graphite"));
  });

  it("the note below the title says what a theme sets, and describes the group", () => {
    const { container } = mount();
    const group = container.querySelector("fieldset.settings-group")!;
    const note = group.querySelector("p.settings-card-note")!;
    expect(note.textContent).toBe(NOTE);
    expect(group.getAttribute("aria-describedby")).toBe(note.id);
  });

  it("the theme cards carry their names and their base as data-base", () => {
    const { container } = mount();
    const cards = Array.from(container.querySelectorAll<HTMLElement>("label.theme-card"));
    expect(cards.map((c) => c.dataset.base)).toEqual(BASE_IDS);
    expect(Array.from(container.querySelectorAll(".theme-card-name"), (n) => n.textContent)).toEqual([
      "Graphite",
      "Slate",
      "Midnight",
      "Mocha",
      "Plum",
      "Pine",
    ]);
    // The small window is decoration: the name of a card is its theme alone.
    expect(container.querySelectorAll(".theme-preview[aria-hidden='true']")).toHaveLength(6);
    for (const card of cards) expect(card.textContent, card.dataset.base).toBe(card.querySelector(".theme-card-name")!.textContent);
  });

  // The palette has one source (`terminal-palette.ts`), and the preview reads
  // it: a card can never show other terminal colours than its theme gives.
  it("the terminal in each preview is painted with the palette of its theme", () => {
    const { container } = mount();
    for (const card of container.querySelectorAll<HTMLElement>("label.theme-card")) {
      const palette = TERMINAL_PALETTES[card.dataset.base as BaseId];
      const bars = Array.from(card.querySelectorAll<HTMLElement>(".theme-preview-tile .theme-preview-bar"));
      expect(bars.map((bar) => bar.style.backgroundColor), card.dataset.base).toEqual(
        [
          palette.green, palette.foreground,
          palette.blue, palette.magenta, palette.yellow,
          palette.brightBlack,
          palette.cyan, palette.red,
        ].map(rgb),
      );
      // No line is wider than the tile.
      for (const line of card.querySelectorAll(".theme-preview-line")) {
        const widths = Array.from(line.querySelectorAll<HTMLElement>(".theme-preview-bar"), (bar) => parseFloat(bar.style.width));
        expect(widths.reduce((sum, width) => sum + width, 0)).toBeLessThan(90);
      }
    }
  });

  it("while the accent is the theme's own, every card shows its own accent", () => {
    const { container } = mount("turquoise");
    expect(cardAccents(container)).toEqual(["turquoise", "blue", "violet", "orange", "pink", "turquoise"]);
    expect(cardAccents(container)).toEqual(BASE_IDS.map((base) => DEFAULT_ACCENT[base as BaseId]));
  });

  it("with a picked accent every card shows that accent, because a click on it keeps it", () => {
    const { container } = mount("turquoise");
    choose(radio(container, "accent", "red"));
    expect(cardAccents(container)).toEqual(["red", "red", "red", "red", "red", "red"]);
    choose(radio(container, "accent", "turquoise"));
    expect(cardAccents(container)).toEqual(["turquoise", "blue", "violet", "orange", "pink", "turquoise"]);
  });

  it("each card shows what a click on it gives, for every theme the page can open on", () => {
    for (const current of THEMES) {
      const { container } = mount(current);
      expect(cardAccents(container), current).toEqual(
        BASE_IDS.map((base) => themeParts(themeWithBase(current, base as BaseId, hasThemeAccent(current))).accent),
      );
      document.body.replaceChildren();
    }
  });

  // Choosing a theme can change the accent, and the preview that shows it is
  // hidden from a screen reader. So the radio says it.
  it("each theme radio is described by the accent a click on it gives", () => {
    const { container } = mount("turquoise");
    expect(cardDescriptions(container)).toEqual([
      "Accent color: Turquoise",
      "Accent color: Blue",
      "Accent color: Violet",
      "Accent color: Orange",
      "Accent color: Pink",
      "Accent color: Turquoise",
    ]);
    choose(radio(container, "accent", "red"));
    expect(cardDescriptions(container)).toEqual(Array(6).fill("Accent color: Red"));
    // The lines are not shown and are no part of a card's name; they stand
    // in the group they describe.
    const ids = radios(container, "base").map((r) => r.getAttribute("aria-describedby"));
    expect(new Set(ids).size).toBe(6);
    for (const id of ids) {
      const line = document.getElementById(id!)!;
      expect(line.closest("[hidden]")).not.toBeNull();
      expect(line.closest("label")).toBeNull();
      expect(line.closest("fieldset.settings-group")).not.toBeNull();
    }
  });

  it("another theme takes its own accent along", () => {
    const { container, onThemeChange } = mount("turquoise");
    choose(radio(container, "base", "mocha"));
    expect(onThemeChange).toHaveBeenLastCalledWith("orange-mocha");
    expect(checked(container, "accent")).toEqual(["orange"]);
    expect(accentHint(container)).toBe("Orange · theme default");
    choose(radio(container, "base", "slate"));
    expect(onThemeChange).toHaveBeenLastCalledWith("slate");
    expect(checked(container, "accent")).toEqual(["blue"]);
    choose(radio(container, "base", "graphite"));
    expect(onThemeChange).toHaveBeenLastCalledWith("turquoise");
    expect(checked(container, "accent")).toEqual(["turquoise"]);
  });

  it("a picked accent stays through a change of the theme, and the theme's own swatch leads back", () => {
    const { container, onThemeChange } = mount("turquoise");
    choose(radio(container, "accent", "violet"));
    expect(onThemeChange).toHaveBeenLastCalledWith("violet-graphite");
    expect(accentHint(container)).toBe("Violet · theme default is Turquoise");
    choose(radio(container, "base", "mocha"));
    expect(onThemeChange).toHaveBeenLastCalledWith("violet-mocha");
    expect(checked(container, "accent")).toEqual(["violet"]);
    expect(accentHint(container)).toBe("Violet · theme default is Orange");
    choose(radio(container, "accent", "orange"));
    expect(onThemeChange).toHaveBeenLastCalledWith("orange-mocha");
    expect(accentHint(container)).toBe("Orange · theme default");
    choose(radio(container, "base", "plum"));
    expect(onThemeChange).toHaveBeenLastCalledWith("pink-plum");
  });

  // The arrow keys choose every theme on the way. A picked accent must not
  // turn into the theme's own just because it passes the theme that brings
  // it.
  it("a picked accent passes a theme whose own accent it is and stays", () => {
    const { container, onThemeChange } = mount("turquoise");
    choose(radio(container, "accent", "violet"));
    for (const base of ["slate", "midnight", "mocha"]) choose(radio(container, "base", base));
    expect(onThemeChange.mock.calls.map(([id]) => id)).toEqual([
      "violet-graphite",
      "violet-slate",
      "violet-midnight",
      "violet-mocha",
    ]);
    expect(checked(container, "accent")).toEqual(["violet"]);
    expect(cardAccents(container)).toEqual(Array(6).fill("violet"));
    expect(accentHint(container)).toBe("Violet · theme default is Orange");
  });

  it("on such a theme the cards go on showing the picked accent", () => {
    const { container } = mount("violet-graphite");
    choose(radio(container, "base", "midnight"));
    expect(accentHint(container)).toBe("Violet · theme default");
    expect(cardAccents(container)).toEqual(Array(6).fill("violet"));
    expect(cardDescriptions(container)).toEqual(Array(6).fill("Accent color: Violet"));
  });

  // There the own swatch is already the chosen one and fires no `change`;
  // its click still leads back to "each theme brings its accent".
  it("on such a theme a click on the chosen swatch leads back, and changes nothing else", () => {
    const { container, onThemeChange, onPersist } = mount("violet-graphite");
    choose(radio(container, "base", "midnight"));
    vi.useFakeTimers();
    onThemeChange.mockClear();
    radio(container, "accent", "violet").click();
    expect(cardAccents(container)).toEqual(["turquoise", "blue", "violet", "orange", "pink", "turquoise"]);
    expect(checked(container, "accent")).toEqual(["violet"]);
    vi.advanceTimersByTime(500);
    expect(onThemeChange).not.toHaveBeenCalled();
    expect(onPersist).not.toHaveBeenCalled();
    choose(radio(container, "base", "mocha"));
    expect(onThemeChange).toHaveBeenLastCalledWith("orange-mocha");
  });

  // Chromium makes no click of the space key on a chosen radio, so the key
  // is heard by itself.
  it("the space key on that swatch leads back as the click does", () => {
    const { container, onThemeChange } = mount("pink-graphite");
    choose(radio(container, "base", "plum"));
    const own = radio(container, "accent", "pink");
    own.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    expect(cardAccents(container)).toEqual(Array(6).fill("pink"));
    own.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true }));
    expect(cardAccents(container)).toEqual(["turquoise", "blue", "violet", "orange", "pink", "turquoise"]);
    choose(radio(container, "base", "pine"));
    expect(onThemeChange).toHaveBeenLastCalledWith("turquoise-pine");
  });

  // A click that chooses a swatch is no way back by itself: only the theme's
  // own swatch is.
  it("a click on the chosen swatch of a picked accent keeps the pick", () => {
    const { container, onThemeChange } = mount("violet-graphite");
    radio(container, "accent", "violet").click();
    expect(cardAccents(container)).toEqual(Array(6).fill("violet"));
    choose(radio(container, "base", "mocha"));
    expect(onThemeChange).toHaveBeenLastCalledWith("violet-mocha");
  });

  // No stored value says whether an accent was picked: a page that opens on
  // a theme with its own accent follows the theme.
  it("opened on a theme with its own accent, the accent goes along", () => {
    const { container, onThemeChange } = mount("violet-midnight");
    expect(cardAccents(container)).toEqual(["turquoise", "blue", "violet", "orange", "pink", "turquoise"]);
    choose(radio(container, "base", "mocha"));
    expect(onThemeChange).toHaveBeenLastCalledWith("orange-mocha");
  });

  it("each swatch names itself as aria-label and title; the theme's own says so", () => {
    const { container } = mount("violet-graphite");
    const options = Array.from(container.querySelectorAll<HTMLElement>("label.accent-option"));
    const names = ["Turquoise (theme default)", ...ACCENT_NAMES.slice(1)];
    expect(options.map((o) => o.title)).toEqual(names);
    expect(options.map((o) => o.dataset.accent)).toEqual(ACCENT_IDS);
    expect(radios(container, "accent").map((r) => r.getAttribute("aria-label"))).toEqual(names);
    expect(container.querySelectorAll(".accent-dot[aria-hidden='true']")).toHaveLength(7);
    expect(options.map((o) => o.classList.contains("accent-option--theme"))).toEqual([
      true, false, false, false, false, false, false,
    ]);
  });

  it("the mark of the theme's own swatch moves with the theme", () => {
    const { container } = mount("violet-graphite");
    choose(radio(container, "base", "plum"));
    const marked = Array.from(container.querySelectorAll<HTMLElement>("label.accent-option--theme"));
    expect(marked.map((o) => o.dataset.accent)).toEqual(["pink"]);
    expect(marked[0].title).toBe("Pink (theme default)");
    expect(radio(container, "accent", "pink").getAttribute("aria-label")).toBe("Pink (theme default)");
    expect(radio(container, "accent", "turquoise").getAttribute("aria-label")).toBe("Turquoise");
    expect(container.querySelector<HTMLElement>('label.accent-option[data-accent="turquoise"]')!.title).toBe("Turquoise");
  });

  it("the swatches are a radio group named by the row's label and described by its hint", () => {
    const { container } = mount("green-pine");
    const group = container.querySelector(".accent-row [role='radiogroup']")!;
    const label = container.querySelector(`#${group.getAttribute("aria-labelledby")}`)!;
    const hint = container.querySelector(`#${group.getAttribute("aria-describedby")}`)!;
    expect(label.textContent).toBe("Accent color");
    expect(hint.textContent).toBe("Green · theme default is Turquoise");
    expect(group.querySelectorAll('input[type="radio"][name="accent"]')).toHaveLength(7);
  });

  // Sidebar spec 2026-11-14 §2.3: the icon rail switch.
  it("the Sidebar card stands below the Theme card and carries the icon rail switch with the shortcut in its hint", () => {
    const { container } = mount();
    const cards = Array.from(container.querySelectorAll(".settings-appearance > .settings-card"));
    expect(cards).toHaveLength(2);
    const card = cards[1];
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

  it("every change calls onThemeChange at once with the id of theme and accent", () => {
    const { container, onThemeChange } = mount("turquoise");
    choose(radio(container, "accent", "violet"));
    expect(onThemeChange).toHaveBeenLastCalledWith("violet-graphite");
    choose(radio(container, "base", "slate"));
    expect(onThemeChange).toHaveBeenLastCalledWith("violet-slate");
    choose(radio(container, "accent", "blue"));
    expect(onThemeChange).toHaveBeenLastCalledWith("slate");
    choose(radio(container, "base", "graphite"));
    expect(onThemeChange).toHaveBeenLastCalledWith("turquoise");
    expect(onThemeChange).toHaveBeenCalledTimes(4);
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
    expect(onPersist).toHaveBeenCalledWith("slate");
    vi.advanceTimersByTime(500);
    expect(onPersist).toHaveBeenCalledTimes(1);
    expect(container.childElementCount).toBe(0);
  });

  it("opening the page changes nothing: no theme is applied or written until the user chooses", () => {
    vi.useFakeTimers();
    for (const current of THEMES) {
      const { handle, onThemeChange, onPersist } = mount(current);
      vi.advanceTimersByTime(500);
      handle.dispose();
      expect(onThemeChange, current).not.toHaveBeenCalled();
      expect(onPersist, current).not.toHaveBeenCalled();
    }
  });

  // The DOM half of the promise "one tab stop per group": a native radio
  // group has exactly ONE tab stop, on its chosen member. That requires
  // exactly one chosen radio in each group, after the mount and after every
  // change that moves the accent along. The focus trap half is in
  // `main.test.ts`.
  it("exactly one radio per group is chosen, after the mount and after every change of the theme", () => {
    for (const current of THEMES) {
      const { container } = mount(current);
      const all = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
      // Six themes and seven accents.
      expect(all).toHaveLength(13);
      expect(new Set(all.map((r) => r.name))).toEqual(new Set(["accent", "base"]));
      expect(all.filter((r) => r.checked).map((r) => r.name).sort(), current).toEqual(["accent", "base"]);
      for (const base of BASE_IDS) {
        choose(radio(container, "base", base));
        expect(checked(container, "base"), `${current} -> ${base}`).toEqual([base]);
        expect(checked(container, "accent"), `${current} -> ${base}`).toHaveLength(1);
      }
      document.body.replaceChildren();
    }
  });

  it("shows the hint only for an unknown stored value", () => {
    expect(mount("turquoise", null).container.querySelector(".settings-hint")).toBeNull();
    const hint = mount("turquoise", "sepia").container.querySelector(".settings-hint");
    expect(hint?.textContent).toBe(
      "Your settings name a color theme this version doesn't know ('sepia'). Using the Graphite theme.",
    );
  });
});
