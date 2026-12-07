// Tests for `src/views/dialog.ts`: the dialog shell alone, without `main()`
// -- the focus trap, Escape on the document and the return of the focus. The
// wiring in main.ts (the host key prompt, the dialogs themselves) is tested in
// `main.test.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountDialogShell, type DialogShell } from "./dialog";

let app: HTMLElement;
let dialogRoot: HTMLElement;
let opener: HTMLButtonElement;
let shell: DialogShell;

beforeEach(() => {
  document.body.innerHTML = `
    <div id="app"><button type="button" id="opener">Open</button></div>
    <div id="dialog-root"></div>
  `;
  app = document.getElementById("app")!;
  dialogRoot = document.getElementById("dialog-root")!;
  opener = document.getElementById("opener") as HTMLButtonElement;
  shell = mountDialogShell(dialogRoot, app);
});

afterEach(() => {
  // An overlay left open would otherwise keep its Escape listener on the
  // `document`, and the next test would inherit it.
  shell.closeDialog();
  document.body.replaceChildren();
});

function press(key: string, shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
  document.dispatchEvent(event);
  return event;
}

function closeButton(): HTMLButtonElement {
  const button = dialogRoot.querySelector<HTMLButtonElement>(".dialog-close-btn");
  if (!button) throw new Error("no open dialog");
  return button;
}

/** Content with a field and a button; the button is the last tab stop. */
function formContent(dispose: () => void = () => {}) {
  const field = document.createElement("input");
  const submit = document.createElement("button");
  submit.type = "button";
  const build = (container: HTMLElement) => {
    container.append(field, submit);
    return { dispose };
  };
  return { field, submit, build };
}

describe("dialog: shell with a focus trap", () => {
  it("focuses the close button, makes #app inert and wraps Tab and Shift+Tab inside the panel", () => {
    opener.focus();
    const { submit, build } = formContent();
    shell.openDialog({ title: "Edit host" }, build);

    expect(dialogRoot.querySelector(".dialog-head h2")?.textContent).toBe("Edit host");
    expect(document.activeElement).toBe(closeButton());
    expect(app.inert).toBe(true);
    expect(shell.isDialogOpen()).toBe(true);

    submit.focus();
    press("Tab");
    expect(document.activeElement).toBe(closeButton());

    press("Tab", true);
    expect(document.activeElement).toBe(submit);
  });

  // UX spec §11: every dialog is named after its heading through
  // aria-labelledby, set in the shell so that no content can forget it.
  it("names the panel after its heading through aria-labelledby, with an ID of its own for each dialog", () => {
    shell.openDialog({ title: "Edit host" }, formContent().build);
    const panel = () => dialogRoot.querySelector<HTMLElement>(".dialog-panel")!;
    const heading = () => dialogRoot.querySelector<HTMLElement>(".dialog-head h2")!;
    const firstId = panel().getAttribute("aria-labelledby");
    expect(firstId).toBeTruthy();
    expect(heading().id).toBe(firstId);
    expect(document.getElementById(firstId!)?.textContent).toBe("Edit host");

    shell.openDialog({ title: "Settings" }, formContent().build);
    const secondId = panel().getAttribute("aria-labelledby");
    expect(document.getElementById(secondId!)?.textContent).toBe("Settings");
    expect(secondId).not.toBe(firstId);
  });

  it("pulls a focus that is outside the panel back in on Tab", () => {
    const { submit, build } = formContent();
    shell.openDialog({ title: "Add host" }, build);
    submit.focus();
    submit.blur();
    expect(document.activeElement).toBe(document.body);

    const event = press("Tab");

    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeButton());
  });
});

describe("dialog: Escape and the return of the focus", () => {
  it("closes on an Escape at the document, disposes of the content and gives back the focus and #app", () => {
    opener.focus();
    const dispose = vi.fn();
    const { field, build } = formContent(dispose);
    shell.openDialog({ title: "Add host" }, build);
    // Escape acts wherever the focus is in the panel.
    field.focus();

    press("Escape");

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(dialogRoot.childElementCount).toBe(0);
    expect(shell.isDialogOpen()).toBe(false);
    expect(app.inert).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  // In a field, Escape cancels a running IME composition; the dialog and its
  // input stay.
  it("leaves an Escape during an IME composition to the field", () => {
    const dispose = vi.fn();
    const { field, build } = formContent(dispose);
    shell.openDialog({ title: "New session" }, build);
    field.focus();

    field.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }),
    );

    expect(shell.isDialogOpen()).toBe(true);
    expect(dispose).not.toHaveBeenCalled();

    press("Escape");
    expect(shell.isDialogOpen()).toBe(false);
  });

  it("gives the focus to fallbackFocus when the opener is no longer in the document at close time", () => {
    const row = document.createElement("button");
    row.type = "button";
    app.appendChild(row);
    opener.focus();
    shell.openDialog({ title: "Edit host", fallbackFocus: () => row }, formContent().build);
    // The sidebar redraws itself while the dialog is open.
    opener.remove();

    closeButton().click();

    expect(document.activeElement).toBe(row);
  });

  it("DialogHandle.close closes only its own overlay, not its successor", () => {
    const disposeFirst = vi.fn();
    const disposeSecond = vi.fn();
    const first = shell.openDialog({ title: "First" }, formContent(disposeFirst).build);
    const second = shell.openDialog({ title: "Second" }, formContent(disposeSecond).build);
    // Opening the second overlay has already disposed of the first.
    expect(disposeFirst).toHaveBeenCalledTimes(1);

    first.close();

    expect(shell.isDialogOpen()).toBe(true);
    expect(second.body.isConnected).toBe(true);
    expect(disposeSecond).not.toHaveBeenCalled();

    second.close();

    expect(shell.isDialogOpen()).toBe(false);
    expect(disposeSecond).toHaveBeenCalledTimes(1);
    expect(disposeFirst).toHaveBeenCalledTimes(1);
  });
});

// The key listeners (`keyboard.ts`) ask `isDialogOpen` before a chord or
// Escape acts behind an overlay. The host key prompt (TOFU) lies above
// everything and so counts too, even with no overlay below it.
describe("dialog: the host key prompt counts as an open dialog", () => {
  it("isDialogOpen follows the prompt, even without an overlay", () => {
    expect(shell.isDialogOpen()).toBe(false);

    shell.setHostKeyPromptOpen(true);
    expect(shell.isDialogOpen()).toBe(true);

    shell.setHostKeyPromptOpen(false);
    expect(shell.isDialogOpen()).toBe(false);
  });

  it("stays open while the overlay or the prompt is open", () => {
    shell.openDialog({ title: "Add host" }, formContent().build);
    shell.setHostKeyPromptOpen(true);

    shell.closeDialog();
    expect(shell.isDialogOpen()).toBe(true);

    shell.setHostKeyPromptOpen(false);
    expect(shell.isDialogOpen()).toBe(false);
  });
});
