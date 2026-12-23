// Settings, section "General" (UX spec §9.1): a "Startup" card with the switch
// "Restore hosts and terminals".
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountGeneralSection } from "./settings-general";

function mount(restoreWorkspace = true) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const onRestoreWorkspaceChange = vi.fn((_value: boolean) => {});
  const handle = mountGeneralSection(container, { restoreWorkspace, onRestoreWorkspaceChange });
  const toggle = container.querySelector<HTMLButtonElement>('button[role="switch"]')!;
  return { container, handle, toggle, onRestoreWorkspaceChange };
}

/** The text of the element that `attribute` (an id) points to. */
function referencedText(el: Element, attribute: string): string | null {
  const id = el.getAttribute(attribute);
  return id ? (document.getElementById(id)?.textContent ?? null) : null;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("settings-general (UX spec §9.1)", () => {
  it("one Startup card with the switch and its hint", () => {
    const { container, toggle } = mount();

    const cards = Array.from(container.querySelectorAll(".settings-card"));
    expect(cards.map((card) => card.querySelector("h3.settings-card-title")?.textContent)).toEqual(["Startup"]);
    expect(referencedText(toggle, "aria-labelledby")).toBe("Restore hosts and terminals");
    expect(referencedText(toggle, "aria-describedby")).toBe(
      "Reconnects hosts that use a key file or the SSH agent and reopens your terminals. Hosts with a password stay offline until you connect them.",
    );
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  it("offers the notification only where there is one, off or on as stored", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const onNotifyWaitingChange = vi.fn();
    mountGeneralSection(container, { restoreWorkspace: true, onRestoreWorkspaceChange: vi.fn(), notifyWaiting: false, onNotifyWaitingChange });

    expect(Array.from(container.querySelectorAll("h3.settings-card-title"), (title) => title.textContent)).toEqual(["Startup", "Notifications"]);
    const toggle = container.querySelectorAll<HTMLButtonElement>('button[role="switch"]')[1];
    expect(referencedText(toggle, "aria-labelledby")).toBe("Notify when a session starts waiting");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    toggle.click();
    expect(onNotifyWaitingChange).toHaveBeenCalledWith(true);
  });

  it("shows the stored value", () => {
    const { toggle } = mount(false);

    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("a click and the space bar report the new value", () => {
    const { toggle, onRestoreWorkspaceChange } = mount(true);

    toggle.click();
    expect(onRestoreWorkspaceChange).toHaveBeenLastCalledWith(false);

    toggle.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
    expect(onRestoreWorkspaceChange).toHaveBeenLastCalledWith(true);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  it("a click on the label toggles it too", () => {
    const { container, onRestoreWorkspaceChange } = mount(true);

    container.querySelector<HTMLLabelElement>("label.settings-label")!.click();

    expect(onRestoreWorkspaceChange).toHaveBeenCalledWith(false);
  });

  it("dispose removes the section", () => {
    const { container, handle } = mount();

    handle.dispose();

    expect(container.childElementCount).toBe(0);
  });
});
