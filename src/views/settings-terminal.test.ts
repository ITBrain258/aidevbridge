// Settings, section "Terminal" (UX spec §9.1): the cards "Text" (font size),
// "Clipboard" (two switches, right click) and "Accessibility" (screen reader
// support). The section reads and writes `terminal-prefs`; what follows from
// that (settings.toml, the font size of the tiles) is up to
// `state/ui-settings.ts`.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_TERMINAL_PREFS, setTerminalPrefs, terminalPrefs } from "../terminal-prefs";
import { mountTerminalSection } from "./settings-terminal";

function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const handle = mountTerminalSection(container);
  return { container, handle };
}

/** The text of the element that `attribute` (an id) points to. */
function referencedText(el: Element, attribute: string): string | null {
  const id = el.getAttribute(attribute);
  return id ? (document.getElementById(id)?.textContent ?? null) : null;
}

function switchNamed(container: HTMLElement, name: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="switch"]')).find(
    (el) => referencedText(el, "aria-labelledby") === name,
  );
  if (!found) throw new Error(`switch not found: ${name}`);
  return found;
}

function stepper(container: HTMLElement) {
  const group = container.querySelector<HTMLElement>(".settings-stepper")!;
  const [decrease, increase] = Array.from(group.querySelectorAll<HTMLButtonElement>("button"));
  return {
    group,
    decrease,
    increase,
    value: () => group.querySelector(".settings-stepper-value")?.textContent,
    reset: container.querySelector<HTMLButtonElement>(".settings-font-reset")!,
  };
}

function radio(container: HTMLElement, value: string): HTMLInputElement {
  return container.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)!;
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
});

describe("settings-terminal: cards and texts (UX spec §9.1)", () => {
  it("three cards: Text, Clipboard and Accessibility", () => {
    const { container } = mount();

    expect(
      Array.from(container.querySelectorAll(".settings-card"), (card) => card.querySelector("h3.settings-card-title")?.textContent),
    ).toEqual(["Text", "Clipboard", "Accessibility"]);
  });

  it("Font size: a stepper with value, named buttons, Reset and hint", () => {
    const { container } = mount();
    const { group, decrease, increase, value, reset } = stepper(container);

    expect(referencedText(group, "aria-labelledby")).toBe("Font size");
    expect(group.getAttribute("role")).toBe("group");
    expect(value()).toBe("13");
    expect(decrease.getAttribute("aria-label")).toBe("Decrease font size");
    expect(increase.getAttribute("aria-label")).toBe("Increase font size");
    expect(reset.textContent).toBe("Reset");
    expect(referencedText(group, "aria-describedby")).toBe("Ctrl+mouse wheel or Ctrl+= / Ctrl+− / Ctrl+0 over a terminal.");
  });

  it("Clipboard: two switches with their defaults, right click as a segmented choice, a hint about selecting", () => {
    const { container } = mount();

    expect(switchNamed(container, "Copy on select").getAttribute("aria-checked")).toBe("false");
    const ctrlCv = switchNamed(container, "Use Ctrl+C and Ctrl+V");
    expect(ctrlCv.getAttribute("aria-checked")).toBe("true");
    expect(referencedText(ctrlCv, "aria-describedby")).toBe(
      "Ctrl+C copies only when text is selected; otherwise it interrupts the program as usual.",
    );

    const group = container.querySelector<HTMLElement>('[role="radiogroup"]')!;
    expect(referencedText(group, "aria-labelledby")).toBe("Right click");
    expect(Array.from(group.querySelectorAll("label"), (label) => label.textContent)).toEqual(["Menu", "Copy/Paste"]);
    expect(radio(container, "menu").checked).toBe(true);
    expect(radio(container, "paste").checked).toBe(false);

    const cards = container.querySelectorAll(".settings-card");
    expect(cards[1].querySelector(".settings-card-hint")?.textContent).toBe(
      "Shift+drag selects text while a program uses the mouse.",
    );
  });
});

describe("settings-terminal: Screen reader support", () => {
  it("a switch with a hint, off by default; it writes terminal-prefs and follows changes made elsewhere", () => {
    const { container } = mount();
    const toggle = switchNamed(container, "Screen reader support");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(referencedText(toggle, "aria-describedby")).toMatch(/^Lets screen readers such as NVDA/);

    toggle.click();
    expect(terminalPrefs().screenReaderMode).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    setTerminalPrefs({ screenReaderMode: false });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });
});

describe("settings-terminal: font size (UX spec §6.7)", () => {
  it("plus and minus change the font size by 1 px each", () => {
    const { container } = mount();
    const { decrease, increase, value } = stepper(container);

    increase.click();
    expect(terminalPrefs().fontSize).toBe(14);
    expect(value()).toBe("14");

    decrease.click();
    decrease.click();
    expect(terminalPrefs().fontSize).toBe(12);
    expect(value()).toBe("12");
  });

  it("at the bounds 10 and 20 the button is marked as having no effect and stays focusable", () => {
    setTerminalPrefs({ fontSize: 20 });
    const { container } = mount();
    const { decrease, increase, value } = stepper(container);

    expect(increase.getAttribute("aria-disabled")).toBe("true");
    expect(increase.disabled).toBe(false);
    increase.click();
    expect(terminalPrefs().fontSize).toBe(20);
    expect(value()).toBe("20");

    setTerminalPrefs({ fontSize: 10 });
    expect(decrease.getAttribute("aria-disabled")).toBe("true");
    expect(increase.getAttribute("aria-disabled")).toBe("false");
    decrease.click();
    expect(terminalPrefs().fontSize).toBe(10);
  });

  it("Reset sets 13", () => {
    setTerminalPrefs({ fontSize: 18 });
    const { container } = mount();
    const { reset, value } = stepper(container);

    reset.click();

    expect(terminalPrefs().fontSize).toBe(13);
    expect(value()).toBe("13");
  });

  // Other writers change `terminal-prefs` too. With the dialog open, that is
  // the stored settings arriving at start (see settings-terminal.ts).
  it("follows a change made elsewhere", () => {
    const { container } = mount();

    setTerminalPrefs({ fontSize: 17 });

    expect(stepper(container).value()).toBe("17");
  });
});

describe("settings-terminal: clipboard (UX spec §6.1, §6.3, §6.4)", () => {
  it("the switches write their setting", () => {
    const { container } = mount();

    switchNamed(container, "Copy on select").click();
    expect(terminalPrefs().copyOnSelect).toBe(true);

    switchNamed(container, "Use Ctrl+C and Ctrl+V").dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    expect(terminalPrefs().ctrlCvClipboard).toBe(false);
  });

  it("the segmented choice writes Menu or Copy/Paste", () => {
    const { container } = mount();

    choose(radio(container, "paste"));
    expect(terminalPrefs().rightClick).toBe("paste");

    choose(radio(container, "menu"));
    expect(terminalPrefs().rightClick).toBe("menu");
  });

  it("follows changes made elsewhere", () => {
    const { container } = mount();

    setTerminalPrefs({ copyOnSelect: true, ctrlCvClipboard: false, rightClick: "paste" });

    expect(switchNamed(container, "Copy on select").getAttribute("aria-checked")).toBe("true");
    expect(switchNamed(container, "Use Ctrl+C and Ctrl+V").getAttribute("aria-checked")).toBe("false");
    expect(radio(container, "paste").checked).toBe(true);
    expect(radio(container, "menu").checked).toBe(false);
  });
});

describe("settings-terminal: dispose", () => {
  it("removes the section and stops listening", () => {
    const { container, handle } = mount();
    const valueEl = container.querySelector(".settings-stepper-value")!;

    handle.dispose();
    setTerminalPrefs({ fontSize: 19 });

    expect(container.childElementCount).toBe(0);
    expect(valueEl.textContent).toBe("13");
  });
});
