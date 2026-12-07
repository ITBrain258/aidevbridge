// A switch (UX spec §9.1): `button[role="switch"][aria-checked]` in the style
// of the tokens. A button rather than a checkbox, because "on/off with
// immediate effect" is exactly the role `switch`. The label sits next to it
// in the row (`labelledBy`), a hint below (`describedBy`) -- the caller
// supplies both; this module knows no text.

export interface SwitchOptions {
  checked: boolean;
  /** After every toggle by the user, with the new value. */
  onChange: (checked: boolean) => void;
  /** The ID of the element that names the switch. */
  labelledBy: string;
  /** The ID of a hint for the switch, if there is one. */
  describedBy?: string;
  /** For `<label for>`: a click on the label then toggles as well. */
  id?: string;
}

export interface SwitchHandle {
  readonly element: HTMLButtonElement;
  /** Shows a value from outside (after loading, say), without `onChange`. */
  setChecked(checked: boolean): void;
}

export function createSwitch(opts: SwitchOptions): SwitchHandle {
  const element = document.createElement("button");
  element.type = "button";
  element.className = "ab-switch";
  element.setAttribute("role", "switch");
  element.setAttribute("aria-labelledby", opts.labelledBy);
  if (opts.describedBy) element.setAttribute("aria-describedby", opts.describedBy);
  if (opts.id) element.id = opts.id;
  const thumb = document.createElement("span");
  thumb.className = "ab-switch-thumb";
  thumb.setAttribute("aria-hidden", "true");
  element.appendChild(thumb);

  let checked = opts.checked;
  function show(): void {
    element.setAttribute("aria-checked", String(checked));
  }
  show();

  function toggle(): void {
    checked = !checked;
    show();
    opts.onChange(checked);
  }

  // The mouse, the label (`<label for>`) and assistive technology arrive as
  // a click.
  element.addEventListener("click", toggle);
  // Space and Enter toggle by themselves and prevent the click the browser
  // would add (Enter on press, Space on release) -- otherwise the switch would
  // flip right back. A held key toggles only once.
  element.addEventListener("keydown", (event) => {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    if (!event.repeat) toggle();
  });
  element.addEventListener("keyup", (event) => {
    if (event.key === " ") event.preventDefault();
  });

  return {
    element,
    setChecked(next) {
      checked = next;
      show();
    },
  };
}
