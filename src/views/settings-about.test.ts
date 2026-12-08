import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appVersionLine } from "../version";
import { mountAboutSection } from "./settings-about";

// jsdom has no `navigator.clipboard` of its own, so this is the same stand-in
// as in sidebar.test.ts.
const writeText = vi.fn<(text: string) => Promise<void>>();
Object.defineProperty(globalThis.navigator, "clipboard", {
  value: { writeText },
  configurable: true,
  writable: true,
});

const SETTINGS_PATH = "C:\\Users\\U\\AppData\\Roaming\\io.github.itbrain258.aidevbridge\\settings.toml";

function mount(settingsPath: string | null = SETTINGS_PATH) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const handle = mountAboutSection(container, { settingsPath });
  const button = container.querySelector<HTMLButtonElement>("button.settings-copy")!;
  return { container, handle, button };
}

/** Lets the promise from `writeText` and its `.then` run. */
async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  writeText.mockReset();
  writeText.mockResolvedValue(undefined);
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("settings-about (settings framework spec 2026-09-14 §7)", () => {
  it("one card with product name, version, commit, license and the settings file", () => {
    const { container } = mount();
    expect(container.querySelector(".settings-card > h3.settings-card-title")?.textContent).toBe("aidevbridge");
    const pairs = Array.from(container.querySelectorAll(".settings-row"), (row) => [
      row.querySelector("dt")?.textContent,
      row.querySelector("dd")?.textContent,
    ]);
    expect(pairs).toEqual([
      ["Version", "0.0.0-test"],
      ["Commit", "test"],
      ["License", "MIT or Apache-2.0"],
      ["Settings file", SETTINGS_PATH],
    ]);
    expect(container.querySelector("dd.settings-value--mono")?.textContent).toBe("test");
  });

  // UX spec §9.1: the path is selectable and in a monospace font. The class
  // `settings-value--path` makes it selectable (styles.test.ts).
  it("the path is in monospace and carries the class of the selectable path", () => {
    const { container } = mount();
    const path = container.querySelector<HTMLElement>("dd.settings-value--path")!;

    expect(path.textContent).toBe(SETTINGS_PATH);
    expect(path.classList.contains("settings-value--mono")).toBe(true);
  });

  // The path comes from the first answer of `ui_settings`; if that fails,
  // there is no row instead of an empty one.
  it("without a known path there is no Settings file row", () => {
    const { container } = mount(null);

    expect(Array.from(container.querySelectorAll(".settings-row dt"), (dt) => dt.textContent)).toEqual([
      "Version",
      "Commit",
      "License",
    ]);
  });

  it("the button copies the version line and shows 'Copied' for 2000 ms", async () => {
    vi.useFakeTimers();
    const { button } = mount();
    expect(button.textContent).toBe("Copy version info");
    button.click();
    await settle();
    expect(writeText).toHaveBeenCalledWith(appVersionLine());
    expect(button.textContent).toBe("Copied");
    vi.advanceTimersByTime(1999);
    expect(button.textContent).toBe("Copied");
    vi.advanceTimersByTime(1);
    expect(button.textContent).toBe("Copy version info");
  });

  it("another click restarts the time", async () => {
    vi.useFakeTimers();
    const { button } = mount();
    button.click();
    await settle();
    vi.advanceTimersByTime(1500);
    button.click();
    await settle();
    vi.advanceTimersByTime(1500);
    expect(button.textContent).toBe("Copied");
    vi.advanceTimersByTime(500);
    expect(button.textContent).toBe("Copy version info");
  });

  it("a failure to copy stays silent", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    const { button } = mount();
    button.click();
    await settle();
    expect(button.textContent).toBe("Copy version info");
  });

  it("dispose clears the timer and removes the card", async () => {
    vi.useFakeTimers();
    const { container, handle, button } = mount();
    button.click();
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    handle.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(container.childElementCount).toBe(0);
  });
});
