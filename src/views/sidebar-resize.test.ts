import { afterEach, describe, expect, it, vi } from "vitest";
import { focusableElements } from "./dialog";
import { mountSidebarResize, SIDEBAR_WIDTH_DEFAULT, SIDEBAR_WIDTH_MAX, SIDEBAR_WIDTH_MIN } from "./sidebar-resize";

/** Mounts the handle in a container under a target of its own, as in the
 * app, where it sits in `#sidebar` and sets the token on `#app`. */
function setup(onInput?: (width: number) => void) {
  const target = document.createElement("div");
  const container = document.createElement("div");
  target.appendChild(container);
  document.body.appendChild(target);
  const onCommit = vi.fn();
  const resize = mountSidebarResize(container, { target, onCommit, onInput });
  const handle = container.querySelector<HTMLElement>(".sb-resize")!;
  // jsdom has no pointer capture: `setPointerCapture` is missing there, and
  // the handle calls it on press. In the browser the capture sends every
  // further pointer event to the handle, which is why the tests send them
  // there.
  const capture = vi.fn();
  handle.setPointerCapture = capture;
  return { target, container, handle, onCommit, resize, capture };
}

function token(target: HTMLElement): string {
  return target.style.getPropertyValue("--ab-sidebar-w");
}

function pointer(handle: HTMLElement, type: string, clientX: number, init: PointerEventInit = {}): PointerEvent {
  // During a drag the main button is pressed (`buttons` 1), on release and
  // after it no longer, as in the browser.
  const buttons = type === "pointerdown" || type === "pointermove" ? 1 : 0;
  const event = new PointerEvent(type, {
    bubbles: true, cancelable: true, button: 0, buttons, pointerId: 1, clientX, ...init,
  });
  handle.dispatchEvent(event);
  return event;
}

function key(handle: HTMLElement, name: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init });
  handle.dispatchEvent(event);
  return event;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("the sidebar's resize handle (UX spec §7.8)", () => {
  // The lower bound is 208: only from 208 px on does the toolbar of a
  // connected host fit in one line, also with a scroll bar.
  it("starts at 240 within the bounds 208 to 480", () => {
    expect([SIDEBAR_WIDTH_MIN, SIDEBAR_WIDTH_DEFAULT, SIDEBAR_WIDTH_MAX]).toEqual([208, 240, 480]);
  });

  it("is a vertical separator with a name, a value and bounds, and a tab stop of its own", () => {
    const { container, handle } = setup();
    expect(handle.getAttribute("role")).toBe("separator");
    expect(handle.getAttribute("aria-orientation")).toBe("vertical");
    expect(handle.getAttribute("aria-label")).toBe("Resize sidebar");
    expect(handle.getAttribute("aria-valuenow")).toBe("240");
    expect(handle.getAttribute("aria-valuemin")).toBe("208");
    expect(handle.getAttribute("aria-valuemax")).toBe("480");
    expect(handle.tabIndex).toBe(0);
    expect(focusableElements(container)).toEqual([handle]);
  });

  it("a drag from 240 to 300 moves only the token and reports exactly once, on release", () => {
    const { target, handle, onCommit, capture } = setup();
    const down = pointer(handle, "pointerdown", 500);
    expect(capture).toHaveBeenCalledExactlyOnceWith(1);
    // No selection and no focus jump while the mouse drags.
    expect(down.defaultPrevented).toBe(true);

    pointer(handle, "pointermove", 530);
    expect(token(target)).toBe("270px");
    pointer(handle, "pointermove", 560);
    expect(token(target)).toBe("300px");
    expect(handle.getAttribute("aria-valuenow")).toBe("300");
    expect(onCommit).not.toHaveBeenCalled();

    // On release the browser sends both, `pointerup` first, then
    // `lostpointercapture`. The width is still reported only once.
    pointer(handle, "pointerup", 560);
    pointer(handle, "lostpointercapture", 0);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(300);
    expect(token(target)).toBe("300px");
  });

  it("reports every new width during the drag through onInput, and commits only on release (grid spec 2026-10-19 §4.5)", () => {
    const onInput = vi.fn();
    const { handle, onCommit } = setup(onInput);
    pointer(handle, "pointerdown", 500);
    pointer(handle, "pointermove", 530);
    expect(onInput).toHaveBeenLastCalledWith(270);
    // The same width reports nothing.
    pointer(handle, "pointermove", 530);
    expect(onInput).toHaveBeenCalledTimes(1);
    pointer(handle, "pointermove", 560);
    expect(onInput).toHaveBeenLastCalledWith(300);
    expect(onCommit).not.toHaveBeenCalled();
    pointer(handle, "pointerup", 560);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(300);
  });

  it("takes the final width from where the pointer is released", () => {
    const { target, handle, onCommit } = setup();
    pointer(handle, "pointerdown", 500);
    pointer(handle, "pointermove", 520);
    pointer(handle, "pointerup", 540);
    expect(token(target)).toBe("280px");
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(280);
  });

  it("clamps a drag to 208 to 480 and to whole pixels", () => {
    const { target, handle, onCommit } = setup();
    pointer(handle, "pointerdown", 500);
    pointer(handle, "pointermove", 100);
    expect(token(target)).toBe("208px");
    expect(handle.getAttribute("aria-valuenow")).toBe("208");
    // 240 - 36 = 204 is below the bound.
    pointer(handle, "pointermove", 464);
    expect(token(target)).toBe("208px");
    pointer(handle, "pointermove", 900);
    expect(token(target)).toBe("480px");
    expect(handle.getAttribute("aria-valuenow")).toBe("480");
    pointer(handle, "pointermove", 520.4);
    expect(token(target)).toBe("260px");
    pointer(handle, "pointerup", 520.6);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(261);
  });

  it("a drag that does not change the width reports nothing", () => {
    const { handle, onCommit } = setup();
    pointer(handle, "pointerdown", 500);
    pointer(handle, "pointermove", 530);
    pointer(handle, "pointermove", 500);
    pointer(handle, "pointerup", 500);
    pointer(handle, "lostpointercapture", 0);
    expect(onCommit).not.toHaveBeenCalled();
    expect(handle.getAttribute("aria-valuenow")).toBe("240");
  });

  it("also ends the drag when only the capture is lost", () => {
    const { handle, onCommit } = setup();
    pointer(handle, "pointerdown", 500);
    pointer(handle, "pointermove", 548);
    pointer(handle, "lostpointercapture", 0);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(288);
    // After that, a move without a new press drags nothing.
    pointer(handle, "pointermove", 700);
    pointer(handle, "pointerup", 700);
    expect(onCommit).toHaveBeenCalledOnce();
    expect(handle.getAttribute("aria-valuenow")).toBe("288");
  });

  it("drags only with the main button and only with the pointer that pressed", () => {
    const { target, handle, onCommit, capture } = setup();
    pointer(handle, "pointerdown", 500, { button: 2, buttons: 2 });
    pointer(handle, "pointermove", 560, { button: -1, buttons: 2 });
    expect(capture).not.toHaveBeenCalled();
    expect(token(target)).toBe("");

    pointer(handle, "pointerdown", 500);
    pointer(handle, "pointermove", 600, { pointerId: 2 });
    expect(token(target)).toBe("");
    pointer(handle, "pointerup", 600, { pointerId: 2 });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("a double click resets to 240 and reports once; at 240 it reports nothing", () => {
    const { target, handle, onCommit, resize } = setup();
    resize.setWidth(320);
    handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    expect(token(target)).toBe("240px");
    expect(handle.getAttribute("aria-valuenow")).toBe("240");
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(240);

    handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    expect(onCommit).toHaveBeenCalledOnce();
  });

  it("the arrow keys change by 16 px, Home sets 240; each key reports once", () => {
    const { target, handle, onCommit } = setup();
    expect(key(handle, "ArrowRight").defaultPrevented).toBe(true);
    expect(token(target)).toBe("256px");
    key(handle, "ArrowRight");
    expect(token(target)).toBe("272px");
    expect(handle.getAttribute("aria-valuenow")).toBe("272");
    key(handle, "ArrowLeft");
    expect(token(target)).toBe("256px");
    expect(key(handle, "Home").defaultPrevented).toBe(true);
    expect(token(target)).toBe("240px");
    expect(onCommit.mock.calls).toEqual([[256], [272], [256], [240]]);
  });

  it("keys stay within the bounds; a key without effect reports nothing", () => {
    const { target, handle, onCommit, resize } = setup();
    resize.setWidth(472);
    key(handle, "ArrowRight");
    expect(token(target)).toBe("480px");
    key(handle, "ArrowRight");
    expect(token(target)).toBe("480px");
    // From 240 the 16 px steps hit exactly 224 and the bound 208.
    resize.setWidth(240);
    key(handle, "ArrowLeft");
    expect(token(target)).toBe("224px");
    key(handle, "ArrowLeft");
    expect(token(target)).toBe("208px");
    key(handle, "ArrowLeft");
    expect(token(target)).toBe("208px");
    // A step past the bound lands on it.
    resize.setWidth(216);
    key(handle, "ArrowLeft");
    expect(token(target)).toBe("208px");
    resize.setWidth(240);
    key(handle, "Home");
    expect(onCommit.mock.calls).toEqual([[480], [224], [208], [208]]);
  });

  it("lets keys with Shift, Ctrl, Alt or Meta and all other keys pass", () => {
    const { target, handle, onCommit } = setup();
    for (const init of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      expect(key(handle, "ArrowRight", init).defaultPrevented).toBe(false);
    }
    expect(key(handle, "End").defaultPrevented).toBe(false);
    expect(key(handle, "ArrowUp").defaultPrevented).toBe(false);
    expect(token(target)).toBe("");
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("setWidth applies a stored value without reporting it, and clamps it", () => {
    const { target, handle, onCommit, resize } = setup();
    expect(resize.setWidth(300)).toBe(true);
    expect(token(target)).toBe("300px");
    expect(handle.getAttribute("aria-valuenow")).toBe("300");
    expect(resize.setWidth(300)).toBe(false);
    expect(resize.setWidth(1000)).toBe(true);
    expect(token(target)).toBe("480px");
    expect(resize.setWidth(150.6)).toBe(true);
    expect(token(target)).toBe("208px");
    // Rust keeps 200 to 207; the handle shows the bound 208.
    resize.setWidth(300);
    expect(resize.setWidth(200)).toBe(true);
    expect(token(target)).toBe("208px");
    expect(handle.getAttribute("aria-valuenow")).toBe("208");
    expect(resize.setWidth(207)).toBe(false);
    resize.setWidth(301.4);
    expect(token(target)).toBe("301px");
    expect(onCommit).not.toHaveBeenCalled();

    // A drag after that starts from the applied value.
    pointer(handle, "pointerdown", 500);
    pointer(handle, "pointerup", 510);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(311);
  });

  it("setHidden hides the handle and takes it out of the tab order", () => {
    const { container, handle, resize } = setup();
    resize.setHidden(true);
    expect(handle.hidden).toBe(true);
    expect(focusableElements(container)).toEqual([]);
    resize.setHidden(false);
    expect(handle.hidden).toBe(false);
    expect(focusableElements(container)).toEqual([handle]);
  });

  // A drag with the mouse leaves the focus where it was, mostly in the
  // terminal, which keeps getting the key presses. The keyboard reaches the
  // handle with Tab.
  it("leaves the focus where it was while dragging", () => {
    const { target, handle, onCommit } = setup();
    const elsewhere = document.createElement("textarea");
    document.body.appendChild(elsewhere);
    elsewhere.focus();

    pointer(handle, "pointerdown", 500);
    expect(document.activeElement).toBe(elsewhere);
    pointer(handle, "pointermove", 540);
    pointer(handle, "pointerup", 540);
    expect(document.activeElement).toBe(elsewhere);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(280);

    // With the focus on the handle, as after Tab, the arrow keys work.
    handle.focus();
    key(handle, "ArrowRight");
    expect(token(target)).toBe("296px");
  });

  it("carries the class sb-resize--dragging exactly during the drag", () => {
    const { handle } = setup();
    expect(handle.classList.contains("sb-resize--dragging")).toBe(false);
    pointer(handle, "pointerdown", 500);
    expect(handle.classList.contains("sb-resize--dragging")).toBe(true);
    pointer(handle, "pointermove", 520);
    expect(handle.classList.contains("sb-resize--dragging")).toBe(true);
    pointer(handle, "pointerup", 520);
    expect(handle.classList.contains("sb-resize--dragging")).toBe(false);
  });

  // Without the guard against a second press, the second pointer would take
  // over the drag, and the release of the first would report nothing.
  it("ignores a second press during a drag", () => {
    const { target, handle, onCommit, capture } = setup();
    pointer(handle, "pointerdown", 500);
    pointer(handle, "pointermove", 560);
    pointer(handle, "pointerdown", 700, { pointerId: 2 });
    expect(capture).toHaveBeenCalledExactlyOnceWith(1);
    pointer(handle, "pointermove", 580);
    expect(token(target)).toBe("320px");
    pointer(handle, "pointerup", 580);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(320);
  });

  // Otherwise a release whose `pointerup` never arrived would leave the drag
  // open, and every later move would keep resizing the sidebar.
  it("ends the drag as soon as a move comes without the main button pressed", () => {
    const { target, handle, onCommit } = setup();
    pointer(handle, "pointerdown", 500);
    pointer(handle, "pointermove", 548);
    pointer(handle, "pointermove", 600, { buttons: 0 });
    // The move after the release is no longer part of the drag.
    expect(token(target)).toBe("288px");
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(288);
    expect(handle.classList.contains("sb-resize--dragging")).toBe(false);

    pointer(handle, "pointermove", 700, { buttons: 1 });
    pointer(handle, "pointerup", 700);
    pointer(handle, "lostpointercapture", 0);
    expect(token(target)).toBe("288px");
    expect(onCommit).toHaveBeenCalledOnce();
  });

  it("starts no drag when the pointer capture fails", () => {
    const { target, handle, onCommit, capture } = setup();
    capture.mockImplementation(() => {
      throw new DOMException("no active pointer", "NotFoundError");
    });
    pointer(handle, "pointerdown", 500);
    expect(handle.classList.contains("sb-resize--dragging")).toBe(false);
    pointer(handle, "pointermove", 560);
    pointer(handle, "pointerup", 560);
    expect(token(target)).toBe("");
    expect(onCommit).not.toHaveBeenCalled();
  });

  // Collapsing during a drag ends it. It reports the width that was just
  // visible, the same one that comes back on expanding; a later release
  // reports nothing.
  it("setHidden(true) ends a drag under way and reports the last visible width", () => {
    const { target, handle, onCommit, resize } = setup();
    pointer(handle, "pointerdown", 500);
    pointer(handle, "pointermove", 532);
    resize.setHidden(true);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(272);
    expect(handle.classList.contains("sb-resize--dragging")).toBe(false);

    pointer(handle, "pointermove", 600);
    pointer(handle, "pointerup", 600);
    pointer(handle, "lostpointercapture", 0);
    expect(token(target)).toBe("272px");
    expect(onCommit).toHaveBeenCalledOnce();
  });

  it("setHidden(true) during a drag without a change reports nothing", () => {
    const { handle, onCommit, resize } = setup();
    pointer(handle, "pointerdown", 500);
    resize.setHidden(true);
    pointer(handle, "pointerup", 540);
    expect(onCommit).not.toHaveBeenCalled();
    expect(handle.getAttribute("aria-valuenow")).toBe("240");
  });
});
