// Tests for `host-form.ts`: one authentication menu instead of key path,
// passphrase and password.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { mountHostForm, storedAuthChoice, type HostFormValue } from "./host-form";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invokeMock(...a) }));

const KEYS = [
  { path: "C:\\Users\\U\\.ssh\\id_ed25519", file_name: "id_ed25519", key_type: "ed25519", comment: "u@win" },
  { path: "C:\\Users\\U\\.ssh\\id_rsa", file_name: "id_rsa", key_type: "rsa", comment: "" },
];

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation((cmd: string) =>
    cmd === "list_ssh_keys" ? Promise.resolve(KEYS) : Promise.resolve(null),
  );
});

interface Parts {
  el: HTMLElement;
  auth: HTMLSelectElement;
  form: HTMLFormElement;
  onSubmit: ReturnType<typeof vi.fn>;
}

async function mount(
  existing: { hostname: string; user: string; port: number }[] = [],
  initial?: Partial<HostFormValue>,
  mode?: "edit",
): Promise<Parts> {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const onSubmit = vi.fn();
  mountHostForm(el, { existing, initial, onSubmit, mode });
  // `list_ssh_keys` is fetched at mount; two microtasks let its answer reach
  // the menu before the test looks at it.
  await Promise.resolve();
  await Promise.resolve();
  return {
    el,
    auth: el.querySelector("select[name=auth]") as HTMLSelectElement,
    form: el.querySelector("form") as HTMLFormElement,
    onSubmit,
  };
}

function fill(el: HTMLElement, hostname: string, user: string, port: string) {
  (el.querySelector("input[name=hostname]") as HTMLInputElement).value = hostname;
  (el.querySelector("input[name=user]") as HTMLInputElement).value = user;
  (el.querySelector("input[name=port]") as HTMLInputElement).value = port;
}

function submit(form: HTMLFormElement) {
  form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
}

describe("mountHostForm", () => {
  it("preselects the first key list_ssh_keys returns (ed25519 before rsa)", async () => {
    const { auth } = await mount();
    expect(auth.value).toBe("key:C:\\Users\\U\\.ssh\\id_ed25519");
  });

  it("prefers an IdentityFile over the detection order", async () => {
    const { auth } = await mount([], {
      auth: { kind: "key", path: "C:\\Users\\U\\.ssh\\id_rsa", passphrase: "" },
    });
    expect(auth.value).toBe("key:C:\\Users\\U\\.ssh\\id_rsa");
  });

  it("sends no password when a key is chosen", async () => {
    const { el, auth, form, onSubmit } = await mount();
    auth.value = "key:C:\\Users\\U\\.ssh\\id_ed25519";
    auth.dispatchEvent(new Event("change"));
    fill(el, "192.0.2.20", "u", "22");
    submit(form);

    const v = onSubmit.mock.calls[0][0] as HostFormValue;
    expect(v.auth.kind).toBe("key");
    expect(v.auth).not.toHaveProperty("password");
  });

  // The DTO with `auth_kind` "password" and no `key_path` (MVP spec §4.8) is
  // not built here but in `first-run.ts` and in `editHost`
  // (`session-dialog.ts`); this form only delivers `HostFormValue.auth`. The
  // equivalent at this boundary: with Password chosen, `auth.kind` is exactly
  // "password" (what those two places turn into `auth_kind`), and `auth`
  // carries no key path, like the key test above.
  it("sends no key path when Password is chosen", async () => {
    const { el, auth, form, onSubmit } = await mount();
    auth.value = "password";
    auth.dispatchEvent(new Event("change"));
    (el.querySelector("input[name=password]") as HTMLInputElement).value = "geheim";
    fill(el, "192.0.2.20", "u", "22");
    submit(form);

    const v = onSubmit.mock.calls[0][0] as HostFormValue;
    expect(v.auth.kind).toBe("password");
    expect(v.auth).not.toHaveProperty("path");
    expect(v.auth).not.toHaveProperty("passphrase");
  });

  it("shows the passphrase field ONLY when a key is chosen", async () => {
    const { el, auth } = await mount();
    const passphraseShown = () => el.querySelector("input[name=passphrase]") !== null;

    auth.value = "key:C:\\Users\\U\\.ssh\\id_ed25519";
    auth.dispatchEvent(new Event("change"));
    expect(passphraseShown()).toBe(true);

    auth.value = "agent";
    auth.dispatchEvent(new Event("change"));
    expect(passphraseShown()).toBe(false);

    auth.value = "password";
    auth.dispatchEvent(new Event("change"));
    expect(passphraseShown()).toBe(false);
    expect(el.querySelector("input[name=password]")).not.toBeNull();
  });

  it("warns about the same (hostname, user, port) but does not refuse", async () => {
    const { el, form, onSubmit } = await mount([
      { hostname: "192.0.2.10", user: "u", port: 22 },
    ]);
    fill(el, "192.0.2.10", "u", "22");

    submit(form);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(el.querySelector("[role=alert]")?.textContent ?? "").not.toBe("");

    // The second submit goes through: a warning, not a refusal.
    submit(form);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("does NOT warn about another user on the same machine", async () => {
    // The triple is compared, not the hostname alone: two users on the same
    // machine are legitimate and common.
    const { el, form, onSubmit } = await mount([
      { hostname: "192.0.2.10", user: "u", port: 22 },
    ]);
    fill(el, "192.0.2.10", "other", "22");
    submit(form);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(el.querySelector("[role=alert]")?.textContent ?? "").toBe("");
  });

  it("clears the passphrase field after a successful submit", async () => {
    // After the submit, the value is safe in the `auth` object passed on; the
    // field should not keep it in the DOM longer than needed.
    const { el, auth, form } = await mount();
    auth.value = "key:C:\\Users\\U\\.ssh\\id_ed25519";
    auth.dispatchEvent(new Event("change"));
    fill(el, "192.0.2.30", "u", "22");
    const passphraseInput = el.querySelector("input[name=passphrase]") as HTMLInputElement;
    passphraseInput.value = "geheim";

    submit(form);

    expect(passphraseInput.value).toBe("");
  });

  it("leaves the menu on a placeholder when there is neither an identity_file nor a key", async () => {
    // Without a key and without an identity_file there is no sensible
    // preselection: choosing `ssh-agent` silently would be the very dead end
    // the menu is meant to prevent.
    invokeMock.mockImplementation((cmd: string) =>
      cmd === "list_ssh_keys" ? Promise.resolve([]) : Promise.resolve(null),
    );
    const { el, auth, form, onSubmit } = await mount();

    expect(auth.value).not.toBe("agent");

    submit(form);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(el.querySelector("[role=alert]")?.textContent ?? "").not.toBe("");
  });
});


// The passed authentication (`initial.auth`: the saved host when editing, the
// IdentityFile of a suggestion) applies from the mount on. Otherwise the menu
// would show ssh-agent until `list_ssh_keys` answers, and a submit in that
// time would silently replace the stored key.
describe("mountHostForm: the passed authentication applies before the key list", () => {
  const RSA = "C:\\Users\\U\\.ssh\\id_rsa";

  /** Mounts while `list_ssh_keys` is still pending; `answerKeys` delivers the
   * list later. */
  function mountBeforeKeys(initial: Partial<HostFormValue>): Parts & { answerKeys: (keys?: typeof KEYS) => Promise<void> } {
    let answer!: (keys: typeof KEYS) => void;
    invokeMock.mockImplementation((cmd: string) =>
      cmd === "list_ssh_keys" ? new Promise((resolve) => (answer = resolve)) : Promise.resolve(null),
    );
    const el = document.createElement("div");
    document.body.appendChild(el);
    const onSubmit = vi.fn();
    mountHostForm(el, { existing: [], initial, onSubmit, mode: "edit" });
    return {
      el,
      auth: el.querySelector("select[name=auth]") as HTMLSelectElement,
      form: el.querySelector("form") as HTMLFormElement,
      onSubmit,
      answerKeys: async (keys = KEYS) => {
        answer(keys);
        await Promise.resolve();
        await Promise.resolve();
      },
    };
  }

  /** The key entries of the menu: everything before the separator. */
  function keyOptions(auth: HTMLSelectElement): Array<{ value: string; text: string }> {
    const options = Array.from(auth.options);
    return options
      .slice(0, options.findIndex((option) => option.disabled))
      .map((option) => ({ value: option.value, text: option.textContent ?? "" }));
  }

  const SAVED = { label: "Build VM", hostname: "192.0.2.20", user: "m", port: 22 };

  it("sends the stored key while the key list is still pending", () => {
    const { auth, form, onSubmit } = mountBeforeKeys({ ...SAVED, auth: { kind: "key", path: RSA, passphrase: "" } });

    expect(auth.value).toBe(`key:${RSA}`);
    submit(form);

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect((onSubmit.mock.calls[0][0] as HostFormValue).auth).toEqual({ kind: "key", path: RSA, passphrase: "" });
  });

  it("shows the password field at once for a password host and sends Password", () => {
    const { el, auth, form, onSubmit } = mountBeforeKeys({ ...SAVED, auth: { kind: "password", password: "" } });

    expect(auth.value).toBe("password");
    expect(el.querySelector("input[name=password]")).not.toBeNull();
    submit(form);

    expect((onSubmit.mock.calls[0][0] as HostFormValue).auth.kind).toBe("password");
  });

  // Afterwards the menu looks as if the list had come first.
  it("once the list arrives, the preselected key takes its place and label from the list and stays chosen", async () => {
    const { auth, answerKeys } = mountBeforeKeys({ ...SAVED, auth: { kind: "key", path: RSA, passphrase: "" } });
    await answerKeys();

    expect(keyOptions(auth)).toEqual([
      { value: "key:C:\\Users\\U\\.ssh\\id_ed25519", text: "id_ed25519 — ed25519 · u@win" },
      { value: `key:${RSA}`, text: "id_rsa — rsa" },
    ]);
    expect(auth.value).toBe(`key:${RSA}`);
  });

  it("puts a key outside the list after the keys found", async () => {
    const outside = "D:\\keys\\deploy";
    const { auth, answerKeys } = mountBeforeKeys({ ...SAVED, auth: { kind: "key", path: outside, passphrase: "" } });
    await answerKeys();

    expect(keyOptions(auth).map((option) => option.value)).toEqual([
      "key:C:\\Users\\U\\.ssh\\id_ed25519",
      `key:${RSA}`,
      `key:${outside}`,
    ]);
    expect(keyOptions(auth)[2].text).toBe("deploy");
    expect(auth.value).toBe(`key:${outside}`);
  });

  it("keeps a choice the user made before the list arrived", async () => {
    const { auth, answerKeys } = mountBeforeKeys({ ...SAVED, auth: { kind: "key", path: RSA, passphrase: "" } });
    auth.value = "password";
    auth.dispatchEvent(new Event("change"));
    await answerKeys();

    expect(auth.value).toBe("password");
    expect(keyOptions(auth).map((option) => option.value)).toEqual([
      "key:C:\\Users\\U\\.ssh\\id_ed25519",
      `key:${RSA}`,
    ]);
  });
});

// UX spec §7.7: an optional "Name" field at the top of the form, when adding
// and when editing; in edit mode the button says "Save".
describe("mountHostForm: the 'Name' field (UX spec §7.7)", () => {
  function nameInput(el: HTMLElement): HTMLInputElement {
    return el.querySelector("input[name=label]") as HTMLInputElement;
  }
  function typeHostname(el: HTMLElement, value: string): void {
    const input = el.querySelector("input[name=hostname]") as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  function submitText(el: HTMLElement): string {
    return el.querySelector<HTMLButtonElement>('button[type="submit"]')?.textContent ?? "";
  }

  it("is at the top, optional, and shows the hostname as its placeholder", async () => {
    const { el } = await mount();
    const first = el.querySelector("form input");
    expect(first).toBe(nameInput(el));
    expect(nameInput(el).required).toBe(false);
    expect(nameInput(el).closest("label")?.textContent).toBe("Name (optional)");
    typeHostname(el, "192.0.2.20");
    expect(nameInput(el).placeholder).toBe("192.0.2.20");
  });

  it("an empty field makes the hostname the label", async () => {
    const { el, form, onSubmit } = await mount();
    fill(el, "192.0.2.20", "u", "22");
    submit(form);
    expect((onSubmit.mock.calls[0][0] as HostFormValue).label).toBe("192.0.2.20");
  });

  it("an entered name becomes the label, trimmed", async () => {
    const { el, form, onSubmit } = await mount();
    nameInput(el).value = "  Build VM  ";
    fill(el, "192.0.2.20", "u", "22");
    submit(form);
    expect((onSubmit.mock.calls[0][0] as HostFormValue).label).toBe("Build VM");
  });

  it("holds the stored label when editing; a label that is only the hostname leaves the field empty", async () => {
    const named = await mount([], { label: "Build VM", hostname: "192.0.2.20", user: "m", port: 22 }, "edit");
    expect(nameInput(named.el).value).toBe("Build VM");
    expect(nameInput(named.el).placeholder).toBe("192.0.2.20");

    // Otherwise the hostname would show twice, and a hostname changed later
    // would leave the old one behind as the name.
    const plain = await mount([], { label: "192.0.2.20", hostname: "192.0.2.20", user: "m", port: 22 }, "edit");
    expect(nameInput(plain.el).value).toBe("");
    typeHostname(plain.el, "192.0.2.21");
    submit(plain.form);
    expect((plain.onSubmit.mock.calls[0][0] as HostFormValue).label).toBe("192.0.2.21");
  });

  it("the button says 'Save' when editing and 'Connect' when adding", async () => {
    const edit = await mount([], { label: "A", hostname: "a", user: "m", port: 22 }, "edit");
    expect(submitText(edit.el)).toBe("Save");
    const add = await mount();
    expect(submitText(add.el)).toBe("Connect");
  });
});

it("control-repair mode reuses authentication without accepting endpoint edits", async () => {
  const el = document.createElement("div");
  const onSubmit = vi.fn();
  const handle = mountHostForm(el, {
    mode: "control-repair", existing: [],
    initial: { hostname: "original-host", user: "original-user", port: 2222, auth: { kind: "password", password: "" } },
    onSubmit,
  });
  await Promise.resolve(); await Promise.resolve();
  fill(el, "different-host", "different-user", "99");
  const password = el.querySelector<HTMLInputElement>('input[name="password"]')!;
  password.value = "new-password";
  submit(el.querySelector("form")!);
  expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ hostname: "original-host", user: "original-user", port: 2222, auth: { kind: "password", password: "new-password" } }));
  expect(password.value).toBe("");
  handle.dispose();
});

it("control-repair mode hides the name field like the other endpoint fields", async () => {
  const el = document.createElement("div");
  const handle = mountHostForm(el, {
    mode: "control-repair", existing: [],
    initial: { label: "Build VM", hostname: "h", user: "u", port: 22, auth: { kind: "agent" } },
    onSubmit: vi.fn(),
  });
  const name = el.querySelector<HTMLInputElement>("input[name=label]")!;
  expect(name.disabled).toBe(true);
  expect(name.closest("label")!.hidden).toBe(true);
  handle.dispose();
});

// UX spec §11: a field error marks its field for assistive technology, with
// `aria-invalid` and `aria-describedby` pointing to the message. The duplicate
// warning is no field error (a second submit goes through) and marks nothing.
describe("mountHostForm: field errors (UX spec §11)", () => {
  async function withoutKeys(): Promise<Parts> {
    invokeMock.mockImplementation((cmd: string) =>
      cmd === "list_ssh_keys" ? Promise.resolve([]) : Promise.resolve(null),
    );
    return mount();
  }

  it("a missing authentication method marks the menu and points to the message", async () => {
    const { el, auth, form } = await withoutKeys();
    fill(el, "192.0.2.30", "u", "22");
    expect(auth.hasAttribute("aria-invalid")).toBe(false);

    submit(form);

    expect(auth.getAttribute("aria-invalid")).toBe("true");
    const describedBy = auth.getAttribute("aria-describedby") ?? "";
    expect(describedBy).not.toBe("");
    expect(document.getElementById(describedBy)?.textContent).toBe(
      "Choose an authentication method before connecting.",
    );
  });

  it("clears the mark once an authentication method is chosen", async () => {
    const { el, auth, form } = await withoutKeys();
    fill(el, "192.0.2.30", "u", "22");
    submit(form);
    expect(auth.getAttribute("aria-invalid")).toBe("true");

    auth.value = "agent";
    auth.dispatchEvent(new Event("change"));

    expect(auth.hasAttribute("aria-invalid")).toBe(false);
    expect(auth.hasAttribute("aria-describedby")).toBe(false);
    expect(el.querySelector("[role=alert]")?.textContent ?? "").toBe("");
  });

  it("the duplicate warning marks no field", async () => {
    const { el, form } = await mount([{ hostname: "192.0.2.10", user: "u", port: 22 }]);
    fill(el, "192.0.2.10", "u", "22");
    submit(form);
    expect(el.querySelector("[role=alert]")?.textContent ?? "").not.toBe("");
    expect(el.querySelector("[aria-invalid]")).toBeNull();
  });
});

describe("mountHostForm: the 'Show tmux sessions' switch (standard socket spec 2026-10-25 §10)", () => {
  const box = (el: HTMLElement) => el.querySelector<HTMLInputElement>("input[name=showDefaultSocket]");

  it("is checked by default, also for a host without a stored value, and is sent on submit", async () => {
    const { el, form, onSubmit } = await mount();
    expect(box(el)?.checked).toBe(true);
    expect(box(el)?.parentElement?.textContent).toBe("Show tmux sessions");
    fill(el, "10.0.0.9", "u", "22");
    submit(form);
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ showDefaultSocket: true }));
  });

  it("starts unchecked for a host stored with it off, and sends the changed value", async () => {
    const { el, form, onSubmit } = await mount([], { label: "h", hostname: "10.0.0.9", user: "u", port: 22, showDefaultSocket: false }, "edit");
    expect(box(el)?.checked).toBe(false);
    box(el)!.checked = true;
    submit(form);
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ showDefaultSocket: true }));
  });

  it("is missing in the control repair", () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    mountHostForm(el, { existing: [], initial: { hostname: "10.0.0.9", user: "u", port: 22 }, onSubmit: vi.fn(), mode: "control-repair" });
    expect(box(el)).toBeNull();
    expect(el.textContent).not.toContain("Also lists the sessions");
  });

  // First-run spec 2026-11-15 §5.4: the switch alone does not say which
  // sessions it means.
  it("has a sentence below it that describes the switch, tied to the checkbox", async () => {
    const { el } = await mount();
    const hint = el.querySelector<HTMLElement>(`#${box(el)!.getAttribute("aria-describedby")}`)!;
    expect(hint.classList.contains("host-form-hint")).toBe(true);
    expect(hint.textContent).toBe("Also lists the sessions you started with plain tmux on this host.");
    expect(box(el)!.closest("label")!.nextElementSibling).toBe(hint);
  });

  it("two forms at once use different ids for the sentence", async () => {
    const first = await mount();
    const second = await mount();
    expect(box(first.el)!.getAttribute("aria-describedby")).not.toBe(box(second.el)!.getAttribute("aria-describedby"));
  });
});

// First-run spec 2026-11-15 §5.2 and §5.3: examples in the required fields,
// and a hint below the authentication menu that fits what was found.
describe("mountHostForm: examples and the key hint (first-run spec 2026-11-15 §5)", () => {
  const authHint = (el: HTMLElement) => el.querySelector("select[name=auth]")!.closest("label")!.nextElementSibling;

  it("the hostname and user fields show an example as their placeholder", async () => {
    const { el } = await mount();
    expect(el.querySelector<HTMLInputElement>("input[name=hostname]")!.placeholder).toBe("devbox.example.com or 192.0.2.10");
    expect(el.querySelector<HTMLInputElement>("input[name=user]")!.placeholder).toBe("Your account on the host, for example ubuntu");
  });

  it("with keys found, the hint names the folder they come from", async () => {
    const { el } = await mount();
    expect(authHint(el)?.textContent).toBe("Found in %USERPROFILE%\\.ssh — only the .pub files are read to build this list.");
  });

  it("with no keys found, the hint says so and names the other ways", async () => {
    invokeMock.mockImplementation(() => Promise.resolve([]));
    const { el } = await mount();
    expect(authHint(el)?.textContent).toBe(
      "No SSH keys found in %USERPROFILE%\\.ssh. Choose a key file, or sign in with ssh-agent or a password.",
    );
  });

  it("on Android the hint stays the one about the app's keys, also without keys", async () => {
    invokeMock.mockImplementation(() => Promise.resolve([]));
    const el = document.createElement("div");
    document.body.appendChild(el);
    mountHostForm(el, { existing: [], onSubmit: vi.fn(), android: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(authHint(el)?.textContent).toContain("Keys stored in this app.");
  });
});

describe("mountHostForm: field order", () => {
  it("puts the fields of the authentication method before the switch", async () => {
    const { el, auth } = await mount();
    auth.value = "password";
    auth.dispatchEvent(new Event("change", { bubbles: true }));
    const names = Array.from(el.querySelectorAll("form input, form select")).map((input) => input.getAttribute("name"));
    expect(names.indexOf("password")).toBeGreaterThan(names.indexOf("auth"));
    expect(names.indexOf("password")).toBeLessThan(names.indexOf("showDefaultSocket"));
    auth.value = "key:C:\\Users\\U\\.ssh\\id_ed25519";
    auth.dispatchEvent(new Event("change", { bubbles: true }));
    expect(auth.value).toBe("key:C:\\Users\\U\\.ssh\\id_ed25519");
    const again = Array.from(el.querySelectorAll("form input, form select")).map((input) => input.getAttribute("name"));
    expect(again.indexOf("passphrase")).toBeGreaterThan(again.indexOf("auth"));
    expect(again.indexOf("passphrase")).toBeLessThan(again.indexOf("showDefaultSocket"));
  });
});

// The stored authentication as the preselection: the edit form (`main.ts`)
// and the control repair (`sidebar.ts`) derive it the same way.
describe("storedAuthChoice", () => {
  it("a key host with a path chooses the key, without a passphrase", () => {
    expect(storedAuthChoice({ authKind: "key", keyPath: "/k" })).toEqual({ kind: "key", path: "/k", passphrase: "" });
  });

  it.each([null, ""])("a key host without a path (%j) falls back to ssh-agent", (keyPath) => {
    expect(storedAuthChoice({ authKind: "key", keyPath })).toEqual({ kind: "agent" });
  });

  it("a password host chooses Password, without a password", () => {
    expect(storedAuthChoice({ authKind: "password", keyPath: null })).toEqual({ kind: "password", password: "" });
  });

  it("an ssh-agent host chooses ssh-agent", () => {
    expect(storedAuthChoice({ authKind: "agent", keyPath: null })).toEqual({ kind: "agent" });
  });
});
