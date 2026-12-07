// The switch of the settings (UX spec §9.1): `button[role="switch"]` with
// `aria-checked`. Space and Enter toggle it, and so does a click.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSwitch } from "./switch";

function mount(checked = true, describedBy?: string) {
  const onChange = vi.fn((_checked: boolean) => {});
  const handle = createSwitch({ checked, onChange, labelledBy: "label-id", describedBy });
  document.body.appendChild(handle.element);
  return { handle, onChange, el: handle.element };
}

function key(target: HTMLElement, type: "keydown" | "keyup", init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("createSwitch (UX spec §9.1)", () => {
  it("is a button with role=switch, aria-checked and a label", () => {
    const { el } = mount(true, "hint-id");

    expect(el.tagName).toBe("BUTTON");
    expect(el.type).toBe("button");
    expect(el.getAttribute("role")).toBe("switch");
    expect(el.getAttribute("aria-checked")).toBe("true");
    expect(el.getAttribute("aria-labelledby")).toBe("label-id");
    expect(el.getAttribute("aria-describedby")).toBe("hint-id");
    expect(el.classList.contains("ab-switch")).toBe(true);
    expect(el.querySelector(".ab-switch-thumb")).not.toBeNull();
  });

  it("no aria-describedby without a hint; off means aria-checked=false", () => {
    const { el } = mount(false);

    expect(el.hasAttribute("aria-describedby")).toBe(false);
    expect(el.getAttribute("aria-checked")).toBe("false");
  });

  it("a click toggles and reports the new value", () => {
    const { el, onChange } = mount(true);

    el.click();
    expect(el.getAttribute("aria-checked")).toBe("false");
    expect(onChange).toHaveBeenLastCalledWith(false);

    el.click();
    expect(el.getAttribute("aria-checked")).toBe("true");
    expect(onChange).toHaveBeenLastCalledWith(true);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  // Without preventDefault the browser would click once more by itself (Enter
  // on press, Space on release), and the switch would flip back.
  it("Space and Enter toggle once each and prevent the browser's own click", () => {
    const { el, onChange } = mount(false);

    const space = key(el, "keydown", { key: " ", code: "Space" });
    const spaceUp = key(el, "keyup", { key: " ", code: "Space" });
    expect(space.defaultPrevented).toBe(true);
    expect(spaceUp.defaultPrevented).toBe(true);
    expect(el.getAttribute("aria-checked")).toBe("true");
    expect(onChange).toHaveBeenCalledTimes(1);

    const enter = key(el, "keydown", { key: "Enter", code: "Enter" });
    expect(enter.defaultPrevented).toBe(true);
    expect(el.getAttribute("aria-checked")).toBe("false");
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith(false);
  });

  it("a held key does not toggle again and again", () => {
    const { el, onChange } = mount(false);

    key(el, "keydown", { key: "Enter" });
    const repeated = key(el, "keydown", { key: "Enter", repeat: true });

    expect(repeated.defaultPrevented).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("other keys do nothing", () => {
    const { el, onChange } = mount(true);

    for (const k of ["a", "Tab", "ArrowRight", "Escape"]) {
      expect(key(el, "keydown", { key: k }).defaultPrevented, k).toBe(false);
    }
    expect(onChange).not.toHaveBeenCalled();
    expect(el.getAttribute("aria-checked")).toBe("true");
  });

  it("setChecked shows a value from outside without calling onChange", () => {
    const { el, handle, onChange } = mount(true);

    handle.setChecked(false);

    expect(el.getAttribute("aria-checked")).toBe("false");
    expect(onChange).not.toHaveBeenCalled();
    el.click();
    expect(onChange).toHaveBeenLastCalledWith(true);
  });
});
