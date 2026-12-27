// Tests for `first-run.ts`: the suggestion list, the host form (`host-form.ts`
// with its authentication menu), the host check with and without a blocking
// problem, what follows a failed connect, and who owns the connection when.
// The form is queried through `input[name=...]` and `select[name=auth]`, the
// same pattern as `host-form.test.ts`.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

import { invoke } from "@tauri-apps/api/core";
import { mountFirstRun, type FirstRunHandle } from "./first-run";
import type { HostEntry } from "./types";

const invokeMock = vi.mocked(invoke);

const activeHandles: FirstRunHandle[] = [];
function mount(
  onHostReady: (hostId: string, entry: HostEntry) => void = () => {},
  compact = false,
  beforeConnect?: () => Promise<void>,
  onRuntimeOwnershipChange?: (runtimeId: string, owned: boolean) => void,
): { container: HTMLElement; handle: FirstRunHandle } {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const handle = mountFirstRun(container, { onHostReady, compact, beforeConnect, onRuntimeOwnershipChange });
  activeHandles.push(handle);
  return { container, handle };
}

/** Two suggestions that differ in exactly the point where the view branches:
 * `JUMP` has a `user` and therefore connects directly, `NO_USER` has none
 * and has to open the prefilled form instead (`connect_host` requires a
 * user). */
const JUMP = { alias: "jump", hostname: "bastion.example", user: "ops", port: 2222, identity_file: null };
const NO_USER = { alias: "192.0.2.10", hostname: "192.0.2.10", user: null, port: null, identity_file: null };

function fillForm(container: HTMLElement, hostname: string, user: string, port: string) {
  (container.querySelector("input[name=hostname]") as HTMLInputElement).value = hostname;
  (container.querySelector("input[name=user]") as HTMLInputElement).value = user;
  (container.querySelector("input[name=port]") as HTMLInputElement).value = port;
}

function authSelect(container: HTMLElement): HTMLSelectElement {
  return container.querySelector("select[name=auth]") as HTMLSelectElement;
}

function chooseAuth(container: HTMLElement, value: string) {
  const select = authSelect(container);
  select.value = value;
  select.dispatchEvent(new Event("change"));
}

/** The error line of the card (not the warning of the embedded form, which
 * has `role="alert"` too). */
function errorText(container: HTMLElement): string {
  return container.querySelector(".first-run-card > p[role=alert]")?.textContent ?? "";
}

/** The message in the section of the check: the reason of a blocked check and
 * the text of a failed one (first-run spec 2026-11-15 §4.3). */
function checkText(container: HTMLElement): string {
  const el = container.querySelector<HTMLElement>(".first-run-preflight > p[role=alert]");
  return el && !el.hidden ? el.textContent ?? "" : "";
}

function submitForm(container: HTMLElement) {
  const form = container.querySelector("form");
  form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

/** The depth of `flush()`: far more steps than any chain of `await`s in the
 * production code needs. One fixed depth instead of a number per call, so
 * that an extra `await` in the production code breaks no test and lets no
 * negative check pass too early. */
const MICROTASK_DRAIN_DEPTH = 300;

/** Runs pending microtasks (promise continuations) up to the depth
 * `MICROTASK_DRAIN_DEPTH`. Timers and macrotasks stay where they are: under
 * fake timers only `vi.advanceTimersByTimeAsync` moves them on, under real
 * ones they run only after this call. */
async function flush(): Promise<void> {
  for (let i = 0; i < MICROTASK_DRAIN_DEPTH; i++) {
    await Promise.resolve();
  }
}

/** The script for `list_ssh_keys`, `suggest_hosts`, `list_hosts`,
 * `begin_connect`, `connect_host`, `run_preflight` and `add_host`: the common
 * base of the tests below, with `overrides` for the cases that need other
 * answers. `list_ssh_keys` MUST be answered here (default: an empty list):
 * `loadKeys` in `host-form.ts` calls it on mount, and an unanswered command
 * gives `undefined`, on which `loadKeys` would throw. */
function scriptedInvoke(overrides: Record<string, unknown> = {}) {
  return (command: string, args?: unknown) => {
    if (command === "list_ssh_keys") {
      return (overrides.list_ssh_keys as Promise<unknown>) ?? Promise.resolve([]);
    }
    if (command === "suggest_hosts") {
      return (overrides.suggest_hosts as Promise<unknown>) ?? Promise.resolve([]);
    }
    if (command === "list_hosts") {
      return (overrides.list_hosts as Promise<unknown>) ?? Promise.resolve([]);
    }
    if (command === "begin_connect") {
      return (overrides.begin_connect as Promise<unknown>) ?? Promise.resolve("h0");
    }
    if (command === "connect_host") {
      return (overrides.connect_host as Promise<unknown>) ?? Promise.resolve("h0");
    }
    if (command === "run_preflight") {
      return (
        (overrides.run_preflight as Promise<unknown>) ??
        Promise.resolve({
          platform: "linux",
          platform_ok: true,
          tools_checked: true,
          tmux_version: "3.4",
          tmux_ok: true,
          has_base64: true,
          socket_dir_writable: true,
          blocking_problem: null,
        })
      );
    }
    if (command === "add_host") {
      return (
        (overrides.add_host as Promise<unknown>) ??
        Promise.resolve({
          id: "host_1",
          label: "192.0.2.10",
          hostname: "192.0.2.10",
          user: "u",
          port: 22,
          tmux_socket: "agentbridge",
          history_limit: 10000,
          key_path: null,
        })
      );
    }
    void args;
    return Promise.resolve(undefined);
  };
}

beforeEach(() => {
  invokeMock.mockReset();
});

afterEach(() => {
  activeHandles.splice(0).forEach((handle) => handle.dispose());
  document.body.replaceChildren();
});

describe("mountFirstRun: suggestions from suggest_hosts", () => {
  // UI v2 spec §9.2: a click on a suggestion does not lead into the form; it
  // connects DIRECTLY with the suggestion's values, and the form stays
  // collapsed.
  it("shows the suggested hosts and on a click connects directly with the hostname, user and port of the suggestion", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({
        suggest_hosts: Promise.resolve([
          { alias: "192.0.2.10", hostname: "192.0.2.10", user: "u", port: null, identity_file: null },
          JUMP,
        ]),
      }),
    );

    const { container } = mount();
    await flush();

    const items = Array.from(container.querySelectorAll<HTMLLIElement>("li.first-run-suggestion"));
    expect(items).toHaveLength(2);

    const jumpItem = items.find((li) => li.textContent?.includes("bastion.example"));
    jumpItem?.querySelector("button")?.dispatchEvent(new Event("click", { bubbles: true }));
    await flush();

    expect(invokeMock).toHaveBeenCalledWith("connect_host", {
      hostId: "h0",
      spec: {
        hostname: "bastion.example",
        port: 2222,
        user: "ops",
        key_path: null,
        passphrase: null,
        password: null,
      },
    });
    // The form is not only hidden, it was never mounted: the suggestion does
    // not go through the form.
    expect(container.querySelector<HTMLElement>(".first-run-host-form")?.hidden).toBe(true);
    expect(container.querySelector(".host-form-view")).toBeNull();
  });

  // First-run spec 2026-11-15 §5.1: without suggestions the entry says what to
  // do and what a host is. "Suggested hosts" over a line "No hosts found",
  // above a form without a title, would tell a new user nothing.
  it("without suggestions the entry is headed 'Add your first host' and explains what a host is", async () => {
    invokeMock.mockImplementation(scriptedInvoke({ suggest_hosts: Promise.resolve([]) }));

    const { container } = mount();
    await flush();

    const heading = container.querySelector<HTMLElement>(".first-run-card > .first-run-section-label")!;
    expect(heading.hidden).toBe(false);
    expect(heading.textContent).toBe("Add your first host");
    const intro = container.querySelector<HTMLElement>(".first-run-intro")!;
    expect(intro.hidden).toBe(false);
    expect(intro.textContent).toBe(
      "A host is a machine you reach over SSH — Linux, macOS or Windows — the one your agents run on. None were found in ~/.ssh/config, so enter it here.",
    );
    expect(container.querySelector<HTMLElement>(".first-run-suggested-list")?.hidden).toBe(true);
    expect(container.querySelector(".host-form-view")).not.toBeNull();
  });

  it("with suggestions the heading stays 'Suggested hosts', without the explaining sentence", async () => {
    invokeMock.mockImplementation(scriptedInvoke({ suggest_hosts: Promise.resolve([JUMP]) }));

    const { container } = mount();
    await flush();

    expect(container.querySelector(".first-run-card > .first-run-section-label")?.textContent).toBe("Suggested hosts (from ~/.ssh/config)");
    expect(container.querySelector<HTMLElement>(".first-run-intro")?.hidden).toBe(true);
    expect(container.querySelector<HTMLElement>(".first-run-suggested-list")?.hidden).toBe(false);
  });

  // The "Add host" dialog has its own title and speaks to someone who already
  // has a host: there the short line stays.
  it("in the 'Add host' dialog without suggestions, the line 'No hosts found' stays, without heading and sentence", async () => {
    invokeMock.mockImplementation(scriptedInvoke({ suggest_hosts: Promise.resolve([]) }));

    const { container } = mount(undefined, true);
    await flush();

    expect(container.querySelector<HTMLElement>(".first-run-card > .first-run-section-label")?.hidden).toBe(true);
    expect(container.querySelector<HTMLElement>(".first-run-intro")?.hidden).toBe(true);
    const list = container.querySelector<HTMLElement>(".first-run-suggested-list")!;
    expect(list.hidden).toBe(false);
    expect(list.textContent).toContain("No hosts found in ~/.ssh/config");
  });

  // Android has no ~/.ssh/config (Android spec 2026-10-27 §5.3): the list
  // and its line "No hosts found" are left out there, and the sentence does
  // not name the file (first-run spec 2026-11-15 §5.1).
  it("names no ~/.ssh/config on Android: heading and sentence without the file, no list", async () => {
    const agent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Mozilla/5.0 (Linux; Android 16; Pixel 7; wv) AppleWebKit/537.36 Chrome/141.0.0.0 Mobile Safari/537.36");
    try {
      invokeMock.mockImplementation(scriptedInvoke({ suggest_hosts: Promise.resolve([]) }));

      const { container } = mount();
      await flush();

      expect(container.querySelector<HTMLElement>(".first-run-suggested-list")?.hidden).toBe(true);
      expect(container.querySelector(".first-run-card > .first-run-section-label")?.textContent).toBe("Add your first host");
      expect(container.querySelector(".first-run-intro")?.textContent).toBe(
        "A host is a machine you reach over SSH — Linux, macOS or Windows — the one your agents run on.",
      );
      expect(container.querySelector(".host-form-view")).not.toBeNull();
    } finally {
      agent.mockRestore();
    }
  });

  it("leaves out the empty suggestion section of the 'Add host' dialog on Android (Android spec 2026-10-27 §5.3)", async () => {
    const agent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Mozilla/5.0 (Linux; Android 16; Pixel 7; wv) AppleWebKit/537.36 Chrome/141.0.0.0 Mobile Safari/537.36");
    try {
      invokeMock.mockImplementation(scriptedInvoke({ suggest_hosts: Promise.resolve([]) }));

      const { container } = mount(undefined, true);
      await flush();

      expect(container.querySelector<HTMLElement>(".first-run-suggested-list")?.hidden).toBe(true);
      expect(container.querySelector<HTMLElement>(".first-run-card > .first-run-section-label")?.hidden).toBe(true);
      expect(container.querySelector<HTMLElement>(".first-run-intro")?.hidden).toBe(true);
      expect(container.querySelector(".host-form-view")).not.toBeNull();
    } finally {
      agent.mockRestore();
    }
  });

  // The key path of a suggestion with an `identity_file` reaches
  // `connect_host` unchanged as `key_path`. This path does not go through the
  // authentication menu of the form, so the key that `list_ssh_keys` offers
  // here (`id_rsa`) plays no part.
  it("passes the identity_file of a clicked suggestion directly to connect_host as key_path", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({
        suggest_hosts: Promise.resolve([
          {
            alias: "vm-build-01",
            hostname: "192.0.2.10",
            user: "u",
            port: null,
            identity_file: "C:\\Users\\U\\.ssh\\id_ed25519",
          },
        ]),
        list_ssh_keys: Promise.resolve([
          { path: "C:\\Users\\U\\.ssh\\id_rsa", file_name: "id_rsa", key_type: "rsa", comment: "" },
        ]),
      }),
    );

    const { container } = mount();
    await flush();

    const button = container.querySelector(".first-run-suggested-list button") as HTMLButtonElement;
    button.dispatchEvent(new Event("click", { bubbles: true }));
    await flush();

    expect(invokeMock).toHaveBeenCalledWith(
      "connect_host",
      expect.objectContaining({
        spec: expect.objectContaining({ key_path: "C:\\Users\\U\\.ssh\\id_ed25519", port: 22 }),
      }),
    );
  });
});

// UX spec §7.7: the field "Name" applies when a host is added too, with the
// same rule: left empty, the hostname becomes the label.
describe("mountFirstRun: the field 'Name' in the form for a new host (UX spec §7.7)", () => {
  async function addThroughForm(name: string): Promise<{ label: unknown }> {
    invokeMock.mockImplementation(scriptedInvoke());
    const { container } = mount();
    await flush();
    (container.querySelector("input[name=label]") as HTMLInputElement).value = name;
    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();
    Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Save host")!.click();
    await flush();
    const call = invokeMock.mock.calls.find(([command]) => command === "add_host")!;
    return (call[1] as { entry: { label: unknown } }).entry;
  }

  it("saves an entered name as the label", async () => {
    expect((await addThroughForm("Build VM")).label).toBe("Build VM");
  });

  it("saves the hostname as the label when no name is entered", async () => {
    expect((await addThroughForm("")).label).toBe("192.0.2.10");
  });
});

describe("mountFirstRun: connecting and the host check", () => {
  it("lets a passed check continue: add_host is called and onHostReady fires with the runtime ID AND the saved entry", async () => {
    invokeMock.mockImplementation(scriptedInvoke());

    const onHostReady = vi.fn();
    const { container } = mount(onHostReady);
    await flush();

    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();

    expect(container.textContent).toContain("✓ base64 command");
    expect(container.textContent).toContain("✓ tmux 3.0 or newer");
    expect(container.textContent).toContain("✓ Writable folder for the tmux socket");

    const continueButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Save host",
    ) as HTMLButtonElement;
    expect(continueButton.hidden).toBe(false);

    continueButton.click();
    await flush();

    expect(invokeMock).toHaveBeenCalledWith(
      "add_host",
      expect.objectContaining({
        entry: expect.objectContaining({ hostname: "192.0.2.10", user: "u", port: 22 }),
      }),
    );
    expect(onHostReady).toHaveBeenCalledWith(
      "h0",
      expect.objectContaining({ id: "host_1", hostname: "192.0.2.10" }),
      // ssh-agent: the connection needed no secret (UX spec §5.4).
      false,
    );
  });

  it("saves the key path with the host when a key was chosen", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({
        list_ssh_keys: Promise.resolve([
          { path: "~/.ssh/id_ed25519", file_name: "id_ed25519", key_type: "ed25519", comment: "" },
        ]),
      }),
    );

    const { container } = mount();
    await flush();

    // The preselection already picks the only key found (see
    // `applyPreselection` in `host-form.ts`), so no `chooseAuth` is needed.
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();

    const continueButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Save host",
    ) as HTMLButtonElement;
    continueButton.click();
    await flush();

    expect(invokeMock).toHaveBeenCalledWith(
      "add_host",
      expect.objectContaining({
        entry: expect.objectContaining({ key_path: "~/.ssh/id_ed25519" }),
      }),
    );
  });

  // The counterpart of the test above: a chosen ssh-agent must not silently
  // become a GUESSED path; `null`, not an empty string.
  it("saves key_path as null when ssh-agent was chosen", async () => {
    invokeMock.mockImplementation(scriptedInvoke());

    const { container } = mount();
    await flush();

    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();

    const continueButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Save host",
    ) as HTMLButtonElement;
    continueButton.click();
    await flush();

    expect(invokeMock).toHaveBeenCalledWith(
      "add_host",
      expect.objectContaining({ entry: expect.objectContaining({ key_path: null }) }),
    );
  });

  it("does NOT let a blocked check continue", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({
        run_preflight: Promise.resolve({
          platform: "linux",
          platform_ok: true,
          tools_checked: true,
          tmux_version: null,
          tmux_ok: false,
          has_base64: true,
          socket_dir_writable: true,
          blocking_problem: "tmux is not installed on this host (need >= 3.0)",
        }),
      }),
    );

    const onHostReady = vi.fn();
    const { container } = mount(onHostReady);
    await flush();

    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();

    expect(container.textContent).toContain(
      "Cannot continue: tmux is not installed on this host (need >= 3.0)",
    );
    const continueButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Save host",
    ) as HTMLButtonElement;
    expect(continueButton.hidden).toBe(true);
    expect(invokeMock).not.toHaveBeenCalledWith("add_host", expect.anything());
    expect(onHostReady).not.toHaveBeenCalled();
  });

  it("shows an error when connect_host fails, and calls neither run_preflight nor onHostReady", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({ connect_host: Promise.reject("connection refused") }),
    );

    const onHostReady = vi.fn();
    const { container } = mount(onHostReady);
    await flush();

    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();

    // UX spec §10: an error without a code of its own (like `other`) names
    // the host and appends the backend's message.
    expect(errorText(container)).toBe("Couldn't connect to 192.0.2.10: connection refused");
    expect(invokeMock.mock.calls.some(([command]) => command === "run_preflight")).toBe(false);
    expect(onHostReady).not.toHaveBeenCalled();
  });

  // The form is hidden only AFTER `connect_host` resolves, so its submit
  // button is still there while the call runs. An ordinary double click (or
  // a second Enter) must not start a second, overlapping attempt: the older
  // one would be dropped, and its `finally` would enable the form again while
  // the newer one runs.
  it("starts only ONE connect_host for two submits right after each other", async () => {
    invokeMock.mockImplementation(scriptedInvoke());

    const { container } = mount();
    await flush();

    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    // Two submits without any `await` in between, which is the double click:
    // the second meets the `submitButton.disabled` guard of `host-form.ts`,
    // because `connect()` disables the button SYNCHRONOUSLY, before the first
    // submit even reaches its first `await`.
    submitForm(container);
    submitForm(container);
    await flush();

    expect(
      invokeMock.mock.calls.filter(([command]) => command === "connect_host"),
    ).toHaveLength(1);
  });

  // Three layers keep a second attempt from starting while `connect_host`
  // runs: ALL Connect buttons are disabled, the button handler checks
  // `connectInFlight`, and a form that the toggle "Add a host manually"
  // mounts fresh in the middle of the attempt starts with its submit button
  // disabled (a mount is no boundary of an attempt).
  it("starts no second attempt from a suggestion or a freshly mounted form IN THE MIDDLE of a running connect_host", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({
        suggest_hosts: Promise.resolve([
          JUMP,
          // Has a `user`, so it would really connect. A suggestion without a
          // `user` would only open the form, and the test would pass for the
          // wrong reason.
          { alias: "vm-build-01", hostname: "192.0.2.10", user: "u", port: 22, identity_file: null },
        ]),
        // NEVER resolves: keeps open the window in which the second
        // suggestion is clicked.
        connect_host: new Promise<string>(() => {}),
      }),
    );

    const { container } = mount();
    await flush();

    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>("li.first-run-suggestion button"),
    );
    expect(buttons).toHaveLength(2);
    buttons[0].click();
    await flush();
    expect(invokeMock.mock.calls.filter(([command]) => command === "connect_host")).toHaveLength(1);

    // First layer: ALL Connect buttons are disabled while the attempt runs;
    // `click()` on a disabled control fires no event in jsdom (as in the
    // browser).
    expect(buttons.every((b) => b.disabled)).toBe(true);
    buttons[1].click();
    await flush();
    expect(invokeMock.mock.calls.filter(([command]) => command === "connect_host")).toHaveLength(1);

    // Second layer: an event that bypasses the disabled state (dispatched
    // directly) meets `connectInFlight`, a guard outside the DOM that
    // outlives every remount of the form.
    buttons[1].dispatchEvent(new Event("click", { bubbles: true }));
    await flush();
    expect(invokeMock.mock.calls.filter(([command]) => command === "connect_host")).toHaveLength(1);

    // Third layer: the toggle mounts the form fresh IN THE MIDDLE of the
    // running attempt, and its submit button must start disabled: a mount is
    // no boundary of an attempt.
    container.querySelector<HTMLButtonElement>(".first-run-manual-toggle")!.click();
    await flush();
    const submitButton = container.querySelector<HTMLButtonElement>(
      ".first-run-host-form button[type=submit]",
    )!;
    expect(submitButton.disabled).toBe(true);

    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();

    expect(invokeMock.mock.calls.filter(([command]) => command === "connect_host")).toHaveLength(1);
  });

  it("enables the submit button again after a failed connect_host, so a typo does not leave the form dead", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({ connect_host: Promise.reject("connection refused") }),
    );

    const { container } = mount();
    await flush();

    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();

    const submitButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Connect",
    ) as HTMLButtonElement;
    expect(submitButton.disabled).toBe(false);
  });
});

describe("mountFirstRun: password and passphrase through the authentication menu", () => {
  it("sends the passphrase to connect_host when a key is chosen", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({
        list_ssh_keys: Promise.resolve([
          { path: "~/.ssh/id_ed25519", file_name: "id_ed25519", key_type: "ed25519", comment: "" },
        ]),
      }),
    );

    const { container } = mount();
    await flush();

    fillForm(container, "192.0.2.10", "u", "22");
    (container.querySelector("input[name=passphrase]") as HTMLInputElement).value = "hunter2";
    submitForm(container);
    await flush();

    expect(invokeMock).toHaveBeenCalledWith(
      "connect_host",
      expect.objectContaining({
        spec: expect.objectContaining({ key_path: "~/.ssh/id_ed25519", passphrase: "hunter2" }),
      }),
    );
  });

  // UX spec §5.4: after a transport loss, the app reconnects by itself only a
  // host whose last connection needed no secret. For a host just added, only
  // this view knows that.
  it.each([
    ["hunter2", true],
    ["", false],
  ])("tells onHostReady whether the connection needed a secret (passphrase %j)", async (passphrase, usedSecret) => {
    invokeMock.mockImplementation(
      scriptedInvoke({
        list_ssh_keys: Promise.resolve([
          { path: "~/.ssh/id_ed25519", file_name: "id_ed25519", key_type: "ed25519", comment: "" },
        ]),
      }),
    );
    const onHostReady = vi.fn();
    const { container } = mount(onHostReady);
    await flush();

    fillForm(container, "192.0.2.10", "u", "22");
    (container.querySelector("input[name=passphrase]") as HTMLInputElement).value = passphrase;
    submitForm(container);
    await flush();
    Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Save host")!.click();
    await flush();

    expect(onHostReady).toHaveBeenCalledWith("h0", expect.objectContaining({ id: "host_1" }), usedSecret);
  });

  it("sends NO passphrase and NO password when ssh-agent is chosen", async () => {
    invokeMock.mockImplementation(scriptedInvoke());

    const { container } = mount();
    await flush();

    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();

    expect(invokeMock).toHaveBeenCalledWith(
      "connect_host",
      expect.objectContaining({
        spec: expect.objectContaining({ key_path: null, passphrase: null, password: null }),
      }),
    );
  });

  it("sends the password to connect_host when Password is chosen", async () => {
    invokeMock.mockImplementation(scriptedInvoke());

    const { container } = mount();
    await flush();

    chooseAuth(container, "password");
    fillForm(container, "192.0.2.10", "u", "22");
    (container.querySelector("input[name=password]") as HTMLInputElement).value = "hunter2";
    submitForm(container);
    await flush();

    expect(invokeMock).toHaveBeenCalledWith(
      "connect_host",
      expect.objectContaining({
        spec: expect.objectContaining({ key_path: null, password: "hunter2" }),
      }),
    );
  });

  // Without a password `connect_host` would sign in with ssh-agent, and the
  // host would then be saved as a password host. The same guard as for a
  // saved host in main.ts (`connectHost`): no attempt, a message instead.
  it("starts no connection when Password is chosen with an empty field", async () => {
    invokeMock.mockImplementation(scriptedInvoke());

    const { container } = mount();
    await flush();

    chooseAuth(container, "password");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();

    const commands = invokeMock.mock.calls.map(([command]) => command);
    expect(commands).not.toContain("begin_connect");
    expect(commands).not.toContain("connect_host");
    expect(errorText(container)).toBe("Password required. Enter it above, then use 'Connect'.");
    expect(document.activeElement).toBe(container.querySelector("input[name=password]"));
    const submitButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent === "Connect",
    )!;
    expect(submitButton.disabled).toBe(false);
  });
});

describe("mountFirstRun: the way back from a blocked check", () => {
  it("after a blocking problem, 'Back' returns to the form and closes the connection already open", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({
        run_preflight: Promise.resolve({
          platform: "linux",
          platform_ok: true,
          tools_checked: true,
          tmux_version: null,
          tmux_ok: false,
          has_base64: true,
          socket_dir_writable: true,
          blocking_problem: "tmux is not installed on this host (need >= 3.0)",
        }),
      }),
    );

    const onHostReady = vi.fn();
    const { container } = mount(onHostReady);
    await flush();

    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();

    const hostFormContainer = container.querySelector(".first-run-host-form") as HTMLElement;
    const preflightSection = container.querySelector("section") as HTMLElement;
    expect(hostFormContainer.hidden).toBe(true);
    expect(preflightSection.hidden).toBe(false);

    const backButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Back",
    ) as HTMLButtonElement;
    expect(backButton).toBeDefined();
    backButton.click();
    await flush();

    expect(hostFormContainer.hidden).toBe(false);
    expect(preflightSection.hidden).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "h0" });
    expect(onHostReady).not.toHaveBeenCalled();
  });

  it("offers the same way back after a failed check (run_preflight throws)", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({ run_preflight: Promise.reject("preflight probe crashed") }),
    );

    const onHostReady = vi.fn();
    const { container } = mount(onHostReady);
    await flush();

    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();

    const hostFormContainer = container.querySelector(".first-run-host-form") as HTMLElement;
    const preflightSection = container.querySelector("section") as HTMLElement;
    expect(hostFormContainer.hidden).toBe(true);
    expect(preflightSection.hidden).toBe(false);
    expect(container.textContent).toContain("preflight probe crashed");

    const backButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Back",
    ) as HTMLButtonElement;
    expect(backButton).toBeDefined();
    backButton.click();
    await flush();

    expect(hostFormContainer.hidden).toBe(false);
    expect(preflightSection.hidden).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "h0" });
    expect(onHostReady).not.toHaveBeenCalled();
  });

  // "Back" restores the entry as it was at mount, also without suggestions;
  // only the toggle (`manualToggle`) depends on suggestions. Without
  // suggestions the entry is the heading and the sentence in the welcome, and
  // the line "No hosts found" in the "Add host" dialog (first-run spec
  // 2026-11-15 §5.1).
  const BLOCKED_TMUX = {
    platform: "linux",
    platform_ok: true,
    tools_checked: true,
    tmux_version: null,
    tmux_ok: false,
    has_base64: true,
    socket_dir_writable: true,
    blocking_problem: "tmux is not installed on this host (need >= 3.0)",
  };
  async function connectThenBack(container: HTMLElement): Promise<void> {
    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();
    const backButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Back",
    ) as HTMLButtonElement;
    expect(backButton).toBeDefined();
    backButton.click();
    await flush();
  }

  it("'Back' without suggestions shows the heading and the sentence of the welcome again", async () => {
    invokeMock.mockImplementation(scriptedInvoke({ run_preflight: Promise.resolve(BLOCKED_TMUX) }));

    const { container } = mount();
    await flush();

    const heading = container.querySelector(".first-run-card > .first-run-section-label") as HTMLElement;
    const intro = container.querySelector(".first-run-intro") as HTMLElement;
    expect(heading.hidden).toBe(false);
    expect(intro.hidden).toBe(false);

    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();

    expect(heading.hidden).toBe(true);
    expect(intro.hidden).toBe(true);

    (Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Back") as HTMLButtonElement).click();
    await flush();

    expect(heading.hidden).toBe(false);
    expect(heading.textContent).toBe("Add your first host");
    expect(intro.hidden).toBe(false);
  });

  it("'Back' without suggestions shows the list with the line 'No hosts found' in the 'Add host' dialog again", async () => {
    invokeMock.mockImplementation(scriptedInvoke({ run_preflight: Promise.resolve(BLOCKED_TMUX) }));

    const { container } = mount(undefined, true);
    await flush();

    const suggestedList = container.querySelector(".first-run-suggested-list") as HTMLElement;
    expect(suggestedList.hidden).toBe(false);
    expect(suggestedList.textContent).toContain("No hosts found");

    await connectThenBack(container);

    expect(suggestedList.hidden).toBe(false);
    expect(suggestedList.textContent).toContain("No hosts found");
    expect(container.querySelector<HTMLElement>(".first-run-intro")?.hidden).toBe(true);
  });

  // --- The ways out of the overlay, its close button and Escape on the
  // document, do not go through "Back": they run through `closeDialog()` in
  // `dialog.ts`, which calls `FirstRunHandle.dispose()`. Dispose has to
  // release the connection as well.

  it("closes the open connection also when the view is disposed without 'Back'", async () => {
    invokeMock.mockImplementation(scriptedInvoke());

    const onHostReady = vi.fn();
    const { container, handle } = mount(onHostReady);
    await flush();

    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();

    // The precondition, checked explicitly: there IS an open connection here,
    // otherwise the assertion below would check nothing.
    expect(invokeMock).toHaveBeenCalledWith("connect_host", expect.anything());
    expect(invokeMock).not.toHaveBeenCalledWith("disconnect_host", expect.anything());

    // What Escape or the close button of the overlay does (`closeDialog()`
    // in `dialog.ts`).
    handle.dispose();
    await flush();

    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "h0" });
    expect(onHostReady).not.toHaveBeenCalled();
  });

  it("does NOT disconnect a host already handed over when the caller disposes the view from onHostReady", async () => {
    invokeMock.mockImplementation(scriptedInvoke());

    // Stands for BOTH ways `main.ts` disposes the view: `closeDialog()` (the
    // "Add host" overlay) and `ensureGridMounted()` (the first run in the
    // grid area) both dispose it SYNCHRONOUSLY from `handleHostReady`.
    // Without the handover of ownership in `finishAndPersist`, `dispose()`
    // would close the very connection the caller has just taken over: the
    // sidebar would show the host as connected while its russh session is
    // already dead.
    let mounted: FirstRunHandle | null = null;
    const onHostReady = vi.fn(() => {
      mounted?.dispose();
    });
    const { container, handle } = mount(onHostReady);
    mounted = handle;
    await flush();

    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();

    const continueButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Save host",
    ) as HTMLButtonElement;
    continueButton.click();
    await flush();

    expect(onHostReady).toHaveBeenCalledWith("h0", expect.objectContaining({ id: "host_1" }), false);
    expect(invokeMock).not.toHaveBeenCalledWith("disconnect_host", expect.anything());
  });

  // --- Dispose while `connect_host` is still running: open "Add host", press
  // Connect, press Escape before `connect_host` resolves. The view owns the
  // runtime ID from `begin_connect` on, so `dispose()` releases it at once.
  // The connection that `connect_host` returns late must then be closed as
  // well, and must neither reach `onHostReady` nor start the check: on the
  // Rust side it would exist, but nothing in the interface could reach it.
  it("closes a connection whose connect_host resolves only AFTER dispose()", async () => {
    // The default of `scriptedInvoke` for `connect_host` resolves at once;
    // this test needs a promise it holds itself, to resolve it AFTER
    // `dispose()`.
    let resolveConnect!: (id: string) => void;
    const pendingConnect = new Promise<string>((resolve) => {
      resolveConnect = resolve;
    });
    invokeMock.mockImplementation(scriptedInvoke({ connect_host: pendingConnect }));

    const onHostReady = vi.fn();
    const { container, handle } = mount(onHostReady);
    await flush();

    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();

    // The precondition, checked explicitly: `connect_host` really is still
    // pending (no `disconnect_host` yet), otherwise the assertion below would
    // check nothing.
    expect(invokeMock).toHaveBeenCalledWith("connect_host", expect.anything());
    expect(invokeMock).not.toHaveBeenCalledWith("disconnect_host", expect.anything());

    // What Escape does while `connect_host` is pending.
    handle.dispose();
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "h0" });

    // `connect_host` resolves only NOW, after `dispose()`.
    resolveConnect("h0");
    await flush();

    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "h0" });
    expect(onHostReady).not.toHaveBeenCalled();
    // `run_preflight` must never follow for a view already disposed: it would
    // be one more call against a connection that no longer exists.
    expect(invokeMock.mock.calls.some(([command]) => command === "run_preflight")).toBe(false);
  });

  it("releases the connection on dispose() after add_host has failed: until then the view keeps ownership", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({ add_host: Promise.reject("settings.toml read-only") }),
    );

    const onHostReady = vi.fn();
    const { container, handle } = mount(onHostReady);
    await flush();

    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();

    const continueButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Save host",
    ) as HTMLButtonElement;
    continueButton.click();
    await flush();

    expect(onHostReady).not.toHaveBeenCalled();
    handle.dispose();
    await flush();

    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "h0" });
  });
});

// --- Attempts, the check and who owns the connection while the host is saved:
// a check or a save belongs to one attempt, and a late result of an earlier
// one changes nothing.
describe("first run: attempt, check and ownership while saving", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }
  const ok = { platform: "linux", platform_ok: true, tools_checked: true, tmux_version: "3.4", tmux_ok: true, has_base64: true, socket_dir_writable: true, blocking_problem: null };
  const blocked = { ...ok, blocking_problem: "tmux missing on B" };
  const saved: HostEntry = {
    id: "saved_A", label: "A", hostname: "a.example", user: "ops", port: 22,
    tmux_socket: "agentbridge", history_limit: 10000, key_path: null, auth_kind: "agent",
  };
  function actions(container: HTMLElement) {
    return {
      back: container.querySelector<HTMLButtonElement>(".first-run-preflight-actions .btn--secondary")!,
      next: container.querySelector<HTMLButtonElement>(".first-run-preflight-actions .btn--primary:not(.first-run-recheck)")!,
      recheck: container.querySelector<HTMLButtonElement>(".first-run-preflight-actions .first-run-recheck")!,
    };
  }
  async function start(container: HTMLElement, hostname: string) {
    chooseAuth(container, "agent");
    fillForm(container, hostname, "ops", "22");
    submitForm(container);
    await flush();
  }

  it("after Back, requires a new passed check for B even though A had passed", async () => {
    const preflightB = deferred<typeof ok>();
    let connects = 0;
    const script = scriptedInvoke();
    invokeMock.mockImplementation((command, args) => {
      if (command === "begin_connect") return Promise.resolve(connects === 0 ? "runtime_A" : "runtime_B");
      if (command === "connect_host") return Promise.resolve(++connects === 1 ? "runtime_A" : "runtime_B");
      if (command === "run_preflight") return connects === 1 ? Promise.resolve(ok) : preflightB.promise;
      return script(command, args);
    });
    const ready = vi.fn();
    const { container } = mount(ready);
    await flush();
    await start(container, "a.example");
    const { back, next } = actions(container);
    expect(next.hidden).toBe(false);
    back.click();
    await start(container, "b.example");
    expect(next.hidden).toBe(true);
    // The handler has to keep the same invariant as the display.
    next.dispatchEvent(new MouseEvent("click"));
    await flush();
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "add_host")).toHaveLength(0);
    preflightB.reject("B preflight failed");
    await flush();
    expect(next.hidden).toBe(true);
    expect(container.textContent).toContain("B preflight failed");
    expect(ready).not.toHaveBeenCalled();
  });

  it.each(["success", "error"])("ignores a late %s of A's check after Back and a blocked B", async (outcome) => {
    const preflightA = deferred<typeof ok>();
    let connects = 0;
    const script = scriptedInvoke();
    invokeMock.mockImplementation((command, args) => {
      if (command === "begin_connect") return Promise.resolve(connects === 0 ? "runtime_A" : "runtime_B");
      if (command === "connect_host") return Promise.resolve(++connects === 1 ? "runtime_A" : "runtime_B");
      if (command === "run_preflight") return connects === 1 ? preflightA.promise : Promise.resolve(blocked);
      return script(command, args);
    });
    const { container } = mount();
    await flush();
    await start(container, "a.example");
    const { back, next } = actions(container);
    back.click();
    await start(container, "b.example");
    const before = container.textContent;
    const focus = document.activeElement;
    if (outcome === "success") preflightA.resolve(ok);
    else preflightA.reject("old A error");
    await flush();
    expect(container.textContent).toBe(before);
    expect(next.hidden).toBe(true);
    expect(document.activeElement).toBe(focus);
    next.dispatchEvent(new MouseEvent("click"));
    await flush();
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "add_host")).toHaveLength(0);
  });

  it("binds the running save to A and locks Back and a second save until the handover", async () => {
    const save = deferred<HostEntry>();
    invokeMock.mockImplementation(scriptedInvoke({ begin_connect: Promise.resolve("runtime_A"), connect_host: Promise.resolve("runtime_A"), add_host: save.promise }));
    const ready = vi.fn();
    const { container, handle } = mount(ready);
    await flush();
    await start(container, "a.example");
    const { back, next } = actions(container);
    next.click();
    expect(back.disabled).toBe(true);
    expect(next.disabled).toBe(true);
    back.dispatchEvent(new MouseEvent("click"));
    next.dispatchEvent(new MouseEvent("click"));
    await flush();
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "disconnect_host")).toHaveLength(0);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "add_host")).toHaveLength(1);
    save.resolve(saved);
    await flush();
    expect(ready).toHaveBeenCalledExactlyOnceWith("runtime_A", saved, false);
    handle.dispose();
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "disconnect_host")).toHaveLength(0);
  });

  it("on dispose during the save, closes exactly its own connection and hands nothing over later", async () => {
    const save = deferred<HostEntry>();
    invokeMock.mockImplementation(scriptedInvoke({ begin_connect: Promise.resolve("runtime_A"), connect_host: Promise.resolve("runtime_A"), add_host: save.promise }));
    const ready = vi.fn();
    const { container, handle } = mount(ready);
    await flush();
    await start(container, "a.example");
    actions(container).next.click();
    handle.dispose();
    save.resolve(saved);
    await flush();
    expect(ready).not.toHaveBeenCalled();
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "disconnect_host")).toEqual([["disconnect_host", { hostId: "runtime_A" }]]);
  });

  /** Mounts with `onHostSaved`, which `mount()` above does not pass on. */
  function mountWithSaved(): { container: HTMLElement; handle: FirstRunHandle; ready: ReturnType<typeof vi.fn>; savedHost: ReturnType<typeof vi.fn> } {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const ready = vi.fn();
    const savedHost = vi.fn();
    const handle = mountFirstRun(container, { onHostReady: ready, onHostSaved: savedHost });
    activeHandles.push(handle);
    return { container, handle, ready, savedHost };
  }

  // `add_host` has already written settings.toml: without the report nobody
  // would see the host until the next start.
  it("reports a host saved during dispose as saved, without a connection", async () => {
    const save = deferred<HostEntry>();
    invokeMock.mockImplementation(scriptedInvoke({ begin_connect: Promise.resolve("runtime_A"), connect_host: Promise.resolve("runtime_A"), add_host: save.promise }));
    const { container, handle, ready, savedHost } = mountWithSaved();
    await flush();
    await start(container, "a.example");
    actions(container).next.click();
    handle.dispose();
    expect(savedHost).not.toHaveBeenCalled();

    save.resolve(saved);
    await flush();

    expect(savedHost).toHaveBeenCalledExactlyOnceWith(saved);
    expect(ready).not.toHaveBeenCalled();
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "disconnect_host")).toEqual([["disconnect_host", { hostId: "runtime_A" }]]);
  });

  it("reports nothing when the save fails after dispose", async () => {
    const save = deferred<HostEntry>();
    invokeMock.mockImplementation(scriptedInvoke({ begin_connect: Promise.resolve("runtime_A"), connect_host: Promise.resolve("runtime_A"), add_host: save.promise }));
    const { container, handle, ready, savedHost } = mountWithSaved();
    await flush();
    await start(container, "a.example");
    actions(container).next.click();
    handle.dispose();

    save.reject("settings read-only");
    await flush();

    expect(savedHost).not.toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();
  });

  it("without dispose, hands over through onHostReady and does not report the save as well", async () => {
    invokeMock.mockImplementation(scriptedInvoke({ begin_connect: Promise.resolve("runtime_A"), connect_host: Promise.resolve("runtime_A"), add_host: Promise.resolve(saved) }));
    const { container, ready, savedHost } = mountWithSaved();
    await flush();
    await start(container, "a.example");
    actions(container).next.click();
    await flush();

    expect(ready).toHaveBeenCalledExactlyOnceWith("runtime_A", saved, false);
    expect(savedHost).not.toHaveBeenCalled();
  });

  it("after a failed save, enables Back and 'Save host' again, and a second save hands over the same connection", async () => {
    const save = deferred<HostEntry>();
    const script = scriptedInvoke({ begin_connect: Promise.resolve("runtime_A"), connect_host: Promise.resolve("runtime_A") });
    let saves = 0;
    invokeMock.mockImplementation((command, args) => command === "add_host"
      ? ++saves === 1 ? save.promise : Promise.resolve(saved)
      : script(command, args));
    const ready = vi.fn();
    const { container } = mount(ready);
    await flush();
    await start(container, "a.example");
    const { back, next } = actions(container);
    next.click();
    save.reject("settings read-only");
    await flush();
    expect(back.disabled).toBe(false);
    expect(next.disabled).toBe(false);
    expect(container.textContent).toContain("settings read-only");
    expect(ready).not.toHaveBeenCalled();
    next.click();
    await flush();
    expect(ready).toHaveBeenCalledExactlyOnceWith("runtime_A", saved, false);
    expect(container.textContent).not.toContain("settings read-only");
  });
});

// --- UI v2 spec §9.2, §9.5 and §9.6: the first run is a welcome with a brand
// block, a card of suggestion rows (ONE Connect button each), a collapsed
// form and a footer with the requirements; in the "Add host" dialog
// (`compact`) everything the dialog head already says is left out.
describe("UI v2 first run, structure (UI v2 spec §9.2, §9.5, §9.6)", () => {
  it("welcome: logo, name, tagline; card; requirements line with a disclosure", async () => {
    invokeMock.mockImplementation(scriptedInvoke({ suggest_hosts: Promise.resolve([JUMP]) }));
    const { container } = mount();
    await flush();
    expect(container.querySelector(".first-run-heading")).toBeNull();
    expect(container.querySelector(".first-run-brand .first-run-logo")?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector(".first-run-brand .first-run-name")?.textContent).toBe("aidevbridge");
    expect(container.querySelector(".first-run-brand .first-run-tagline")?.textContent).toBe(
      "Your coding agents in tmux, on your machines. Nothing gets installed on the host.",
    );
    expect(container.querySelector(".first-run-footer .first-run-requirements")?.textContent).toBe(
      "Linux, macOS or Windows host · OpenSSH · tmux 3.0+ or psmux",
    );
    const disclosure = container.querySelector<HTMLButtonElement>(".first-run-disclosure")!;
    expect(disclosure.textContent).toBe("What gets checked");
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    const list = container.querySelector<HTMLElement>(`#${disclosure.getAttribute("aria-controls")}`)!;
    expect(list.hidden).toBe(true);
    disclosure.click();
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    expect(list.hidden).toBe(false);
    const items = Array.from(list.querySelectorAll("li"));
    expect(items).toHaveLength(4);
    // Host platforms spec 2026-12-12 §4.2: the system is checked first.
    expect(items[0].textContent).toContain("The host's operating system");
  });

  it("each suggestion is an <li> with initials, text and exactly one Connect button; the start focus is on the first", async () => {
    invokeMock.mockImplementation(scriptedInvoke({ suggest_hosts: Promise.resolve([JUMP, NO_USER]) }));
    const { container } = mount();
    await flush();
    const items = Array.from(container.querySelectorAll<HTMLLIElement>("li.first-run-suggestion"));
    expect(items).toHaveLength(2);
    expect(items[0].querySelector(".sb-avatar")?.textContent).toBe("JU");
    expect(items[0].querySelector(".sb-avatar")?.getAttribute("aria-hidden")).toBe("true");
    expect(items[0].querySelector(".first-run-suggestion-alias")?.textContent).toBe("jump");
    expect(items[0].querySelector(".first-run-suggestion-detail")?.textContent).toBe("ops@bastion.example:2222");
    expect(items[1].querySelector(".sb-avatar")?.textContent).toBe("10");
    const buttons = items[0].querySelectorAll("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0].getAttribute("aria-label")).toBe("Connect jump");
    expect(buttons[0].textContent).toBe("Connect");
    expect(document.activeElement).toBe(buttons[0]);
  });

  it("with suggestions the form is collapsed; the toggle expands it and focuses the hostname field", async () => {
    invokeMock.mockImplementation(scriptedInvoke({ suggest_hosts: Promise.resolve([JUMP]) }));
    const { container } = mount();
    await flush();
    const form = container.querySelector<HTMLElement>(".first-run-host-form")!;
    const toggle = container.querySelector<HTMLButtonElement>(".first-run-manual-toggle")!;
    expect(form.hidden).toBe(true);
    expect(toggle.textContent).toBe("Add a host manually");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    toggle.click();
    await flush();
    expect(form.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(container.querySelector("input[name=hostname]"));
  });

  it("without suggestions the form is open, the toggle is hidden, and the start focus is in the hostname field", async () => {
    invokeMock.mockImplementation(scriptedInvoke({ suggest_hosts: Promise.resolve([]) }));
    const { container } = mount();
    await flush();
    expect(container.querySelector<HTMLElement>(".first-run-host-form")?.hidden).toBe(false);
    expect(container.querySelector<HTMLElement>(".first-run-manual-toggle")?.hidden).toBe(true);
    expect(container.querySelector<HTMLElement>(".first-run-suggested-list")?.hidden).toBe(true);
    expect(container.querySelector<HTMLElement>(".first-run-intro")?.hidden).toBe(false);
    expect(document.activeElement).toBe(container.querySelector("input[name=hostname]"));
  });

  it("Connect on a suggestion connects directly with its values and disables the button meanwhile", async () => {
    let resolveConnect: (id: string) => void = () => {};
    const pending = new Promise<string>((r) => { resolveConnect = r; });
    invokeMock.mockImplementation(scriptedInvoke({ suggest_hosts: Promise.resolve([JUMP]), connect_host: pending }));
    const { container } = mount();
    await flush();
    const li = container.querySelector<HTMLLIElement>("li.first-run-suggestion")!;
    const button = li.querySelector<HTMLButtonElement>("button")!;
    button.click();
    await flush();
    expect(button.disabled).toBe(true);
    expect(li.querySelector(".first-run-suggestion-detail")?.textContent).toBe("Connecting…");
    expect(invokeMock).toHaveBeenCalledWith("connect_host", {
      hostId: "h0",
      spec: { hostname: "bastion.example", port: 2222, user: "ops", key_path: null, passphrase: null, password: null },
    });
    resolveConnect("h0");
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("run_preflight", { hostId: "h0" });
  });

  it("a click on the row (not the button) is passed on to the button: exactly one connect_host", async () => {
    invokeMock.mockImplementation(scriptedInvoke({ suggest_hosts: Promise.resolve([JUMP]) }));
    const { container } = mount();
    await flush();
    container.querySelector<HTMLElement>(".first-run-suggestion-text")!.click();
    await flush();
    expect(invokeMock.mock.calls.filter((c) => c[0] === "connect_host")).toHaveLength(1);
  });

  it("a suggestion without a user opens the prefilled form with the focus in the user field instead of connecting", async () => {
    invokeMock.mockImplementation(scriptedInvoke({ suggest_hosts: Promise.resolve([NO_USER]) }));
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    expect(invokeMock.mock.calls.filter((c) => c[0] === "connect_host")).toHaveLength(0);
    expect((container.querySelector("input[name=hostname]") as HTMLInputElement).value).toBe("192.0.2.10");
    expect(document.activeElement).toBe(container.querySelector("input[name=user]"));
  });

  // As when a suggestion connects directly (`valueFromSuggestion`), the alias
  // is the name; without it the saved host would be named after its hostname.
  it("a suggestion without a user puts its alias into the form as the name, and the host is saved under it", async () => {
    const aliased = { alias: "build-box", hostname: "192.0.2.10", user: null, port: null, identity_file: null };
    invokeMock.mockImplementation(scriptedInvoke({ suggest_hosts: Promise.resolve([aliased]) }));
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    expect((container.querySelector("input[name=label]") as HTMLInputElement).value).toBe("build-box");

    (container.querySelector("input[name=user]") as HTMLInputElement).value = "ops";
    chooseAuth(container, "agent");
    submitForm(container);
    await flush();
    Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Save host")!.click();
    await flush();

    const added = invokeMock.mock.calls.find(([command]) => command === "add_host")?.[1] as { entry: { label: string; hostname: string } };
    expect(added.entry.label).toBe("build-box");
    expect(added.entry.hostname).toBe("192.0.2.10");
  });

  it("the detail line of a suggestion with a key names the key's file name (UI v2 spec §9.2)", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({ suggest_hosts: Promise.resolve([{ ...JUMP, identity_file: "C:/Users/x/.ssh/id_ed25519" }]) }),
    );
    const { container } = mount();
    await flush();
    expect(container.querySelector(".first-run-suggestion-detail")?.textContent).toBe(
      "ops@bastion.example:2222 · id_ed25519",
    );
  });

  it("compact hides the brand and the footer", async () => {
    invokeMock.mockImplementation(scriptedInvoke({ suggest_hosts: Promise.resolve([JUMP]) }));
    const { container } = mount(() => {}, true);
    await flush();
    expect(container.querySelector(".first-run-view")?.classList.contains("first-run-view--compact")).toBe(true);
    expect(container.querySelector<HTMLElement>(".first-run-brand")?.hidden).toBe(true);
    expect(container.querySelector<HTMLElement>(".first-run-footer")?.hidden).toBe(true);
    expect(container.querySelector(".first-run-card")).not.toBeNull();
  });

  // Only the form shows the duplicate warning, so a suggestion for a host that
  // is already saved must not connect directly: the host could be saved a
  // SECOND time without the user ever seeing the warning.
  // `bastion.example`, `ops` and `2222` are in `JUMP` AND in the scripted
  // `list_hosts` entry `h9` on purpose.
  it("a suggestion for a host that is already saved opens the prefilled form instead of connecting blindly", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({
        suggest_hosts: Promise.resolve([JUMP]),
        list_hosts: Promise.resolve([
          {
            id: "h9",
            label: "jump",
            hostname: "bastion.example",
            user: "ops",
            port: 2222,
            tmux_socket: "agentbridge",
            history_limit: 10000,
            key_path: null,
            auth_kind: "agent",
          },
        ]),
      }),
    );
    const { container } = mount();
    await flush();

    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();

    expect(invokeMock.mock.calls.filter((c) => c[0] === "connect_host")).toHaveLength(0);
    expect(container.querySelector<HTMLElement>(".first-run-host-form")?.hidden).toBe(false);
    expect((container.querySelector("input[name=hostname]") as HTMLInputElement).value).toBe(
      "bastion.example",
    );
    expect((container.querySelector("input[name=user]") as HTMLInputElement).value).toBe("ops");
    expect(document.activeElement).toBe(container.querySelector("input[name=hostname]"));
    // `host-form.ts` shows the duplicate warning only on submit (its `submit`
    // listener), not when it mounts, so the `[role=alert]` text is still
    // empty here. An assertion on it would check nothing and is left out.
  });

  // The lock DURING an attempt is tested above; this is the release AFTER a
  // failed one, done by the `finally` block of `connect()`.
  it("enables the buttons again after a failed connect from a suggestion and shows the detail line again", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({
        suggest_hosts: Promise.resolve([JUMP]),
        connect_host: Promise.reject({ code: "other", message: "boom" }),
      }),
    );
    const { container } = mount();
    await flush();

    const li = container.querySelector<HTMLLIElement>("li.first-run-suggestion")!;
    const button = li.querySelector<HTMLButtonElement>("button")!;
    button.click();
    await flush();

    for (const b of container.querySelectorAll<HTMLButtonElement>("li.first-run-suggestion button")) {
      expect(b.disabled).toBe(false);
    }
    expect(li.querySelector(".first-run-suggestion-detail")?.textContent).toBe("ops@bastion.example:2222");
    expect(li.classList.contains("is-connecting")).toBe(false);
  });
});

// --- UI v2 spec §9.3 to §9.5: what happens AFTER Connect. `ConnectError.code`
// decides between a secret field under the clicked row (passphrase or
// password, from `credential-field.ts`) and an error box with Retry, Edit
// details and Copy diagnostics. The check list is headed "Checking {alias}"
// during the check and names the result afterwards ("{alias} is ready" or
// "is not ready yet", first-run spec 2026-11-15 §4.2); its rows have an icon
// and a hidden state word, and the focus moves on to "Save host" or "Check
// again".
describe("UI v2 first run, sign-in branch and check list (UI v2 spec §9.3 to §9.5)", () => {
  const KEYED = { ...JUMP, identity_file: "C:/Users/x/.ssh/id_ed25519" };

  /** Makes the FIRST `connect_host` call fail and every later one succeed:
   * the sequence "error, enter the secret, success". Build it ONCE per mount
   * whose calls it counts: the counter lives in this closure. */
  function rejectOnce(code: string, message: string) {
    let calls = 0;
    return (command: string, args?: unknown) => {
      if (command === "connect_host") {
        calls++;
        return calls === 1 ? Promise.reject({ code, message }) : Promise.resolve("h0");
      }
      return scriptedInvoke()(command, args);
    };
  }

  it("password_required shows the password field under the row; Connect again sends the password; Save host saves auth_kind password", async () => {
    const onHostReady = vi.fn();
    const script = rejectOnce("password_required", "auth failed"); // built ONCE: the counter lives in the closure
    invokeMock.mockImplementation((command: string, args?: unknown) =>
      command === "suggest_hosts" ? Promise.resolve([JUMP]) : script(command, args),
    );
    const { container } = mount(onHostReady);
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    const followup = container.querySelector<HTMLElement>(".first-run-suggestion-followup")!;
    const input = followup.querySelector<HTMLInputElement>("input[name=password]")!;
    expect(followup.querySelector(".first-run-followup-message")?.textContent).toBe("auth failed");
    expect(document.activeElement).toBe(input);
    input.value = "pw";
    followup.querySelector<HTMLButtonElement>("button.btn--primary")!.click();
    await flush();
    const calls = invokeMock.mock.calls.filter((c) => c[0] === "connect_host");
    expect(calls).toHaveLength(2);
    expect(calls[1][1]).toEqual({
      hostId: "h0",
      spec: { hostname: "bastion.example", port: 2222, user: "ops", key_path: null, passphrase: null, password: "pw" },
    });
    expect(container.querySelector(".first-run-preflight .first-run-section-label")?.textContent).toBe("jump is ready");
    const cont = container.querySelector<HTMLButtonElement>(".first-run-preflight-actions .btn--primary:not(.first-run-recheck)")!;
    expect(cont.textContent).toBe("Save host");
    expect(document.activeElement).toBe(cont);
    cont.click();
    await flush();
    const addCall = invokeMock.mock.calls.find((c) => c[0] === "add_host")!;
    expect((addCall[1] as { entry: { auth_kind: string; key_path: string | null } }).entry.auth_kind).toBe("password");
    expect(onHostReady).toHaveBeenCalledTimes(1);
  });

  it("passphrase_required for a suggestion with a key shows the passphrase field; Enter sends", async () => {
    const script = rejectOnce("passphrase_required", "locked key");
    invokeMock.mockImplementation((command: string, args?: unknown) =>
      command === "suggest_hosts" ? Promise.resolve([KEYED]) : script(command, args),
    );
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    const input = container.querySelector<HTMLInputElement>(".first-run-suggestion-followup input[name=passphrase]")!;
    input.value = "pp";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
    const calls = invokeMock.mock.calls.filter((c) => c[0] === "connect_host");
    expect(calls[1][1]).toEqual({
      hostId: "h0",
      spec: { hostname: "bastion.example", port: 2222, user: "ops", key_path: KEYED.identity_file, passphrase: "pp", password: null },
    });
  });

  it("auth_rejected without a key opens the password field, with a key the error box", async () => {
    const script = rejectOnce("auth_rejected", "agent not reachable");
    invokeMock.mockImplementation((command: string, args?: unknown) =>
      command === "suggest_hosts" ? Promise.resolve([JUMP, KEYED]) : script(command, args),
    );
    const { container } = mount();
    await flush();
    const [plain, keyed] = Array.from(container.querySelectorAll<HTMLButtonElement>("li.first-run-suggestion > .first-run-suggestion-row > button"));
    plain.click();
    await flush();
    expect(container.querySelector(".first-run-suggestion-followup input[name=password]")).not.toBeNull();
    invokeMock.mockImplementation((command: string, args?: unknown) =>
      command === "suggest_hosts" ? Promise.resolve([]) : command === "connect_host" ? Promise.reject({ code: "auth_rejected", message: "key unreadable" }) : scriptedInvoke()(command, args),
    );
    keyed.click();
    await flush();
    const error = container.querySelectorAll<HTMLElement>(".first-run-suggestion")[1].querySelector(".first-run-suggestion-followup--error")!;
    expect(error.querySelector(".first-run-followup-message")?.textContent).toBe("key unreadable");
    expect(Array.from(error.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Retry", "Edit details", "Copy diagnostics"]);
  });

  // First-run spec 2026-11-15 §3.3: the label of the field says what is asked
  // HERE. The sidebar's "Key passphrase (only needed if the stored key has
  // one)" would contradict the message "This key is passphrase-protected.
  // Enter the passphrase." right above it.
  it("the passphrase field under a suggestion is labelled 'Passphrase for this key'", async () => {
    const script = rejectOnce("passphrase_required", "This key is passphrase-protected. Enter the passphrase.");
    invokeMock.mockImplementation((command: string, args?: unknown) =>
      command === "suggest_hosts" ? Promise.resolve([KEYED]) : script(command, args),
    );
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    const input = container.querySelector<HTMLInputElement>(".first-run-suggestion-followup input[name=passphrase]")!;
    expect(input.closest("label")?.textContent).toBe("Passphrase for this key");
  });

  it("after a rejected agent the password field is labelled 'Or enter the password for {user}'; for password_required it stays 'Password'", async () => {
    const rejected = rejectOnce("auth_rejected", "ssh-agent not reachable.");
    invokeMock.mockImplementation((command: string, args?: unknown) =>
      command === "suggest_hosts" ? Promise.resolve([JUMP]) : rejected(command, args),
    );
    const first = mount();
    await flush();
    first.container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    expect(first.container.querySelector("input[name=password]")?.closest("label")?.textContent).toBe(
      "Or enter the password for ops",
    );

    const required = rejectOnce("password_required", "auth failed");
    invokeMock.mockImplementation((command: string, args?: unknown) =>
      command === "suggest_hosts" ? Promise.resolve([JUMP]) : required(command, args),
    );
    const second = mount();
    await flush();
    second.container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    expect(second.container.querySelector("input[name=password]")?.closest("label")?.textContent).toBe("Password");
  });

  // The server offers no password sign-in for the account: under that message
  // the field "Or enter the password for …" must not appear again.
  it("when the server then refuses password sign-in as well, the error box appears, not the field again", async () => {
    let calls = 0;
    invokeMock.mockImplementation((command: string, args?: unknown) => {
      if (command === "suggest_hosts") return Promise.resolve([JUMP]);
      if (command === "connect_host") {
        return ++calls === 1
          ? Promise.reject({ code: "auth_rejected", message: "ssh-agent not reachable." })
          : Promise.reject({ code: "auth_rejected", message: "This server doesn't accept password sign-in for this account. Sign in with an SSH key instead." });
      }
      return scriptedInvoke()(command, args);
    });
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    const input = container.querySelector<HTMLInputElement>(".first-run-suggestion-followup input[name=password]")!;
    input.value = "pw";
    container.querySelector<HTMLButtonElement>(".first-run-suggestion-followup button.btn--primary")!.click();
    await flush();

    expect(calls).toBe(2);
    expect(container.querySelector(".first-run-suggestion-followup input[name=password]")).toBeNull();
    const error = container.querySelector(".first-run-suggestion-followup--error")!;
    expect(error.querySelector(".first-run-followup-message")?.textContent).toBe(
      "This server doesn't accept password sign-in for this account. Sign in with an SSH key instead.",
    );
    expect(Array.from(error.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Retry", "Edit details", "Copy diagnostics"]);
  });

  // After the follow-up field, the last attempt carries the typed secret and
  // the sign-in method of that field. Only what the suggestion had belongs
  // in the form (first-run spec 2026-11-15 §3.2); otherwise a rejected
  // password would appear prefilled, with "Password" as the chosen method.
  it("Edit details after a typed password carries neither the password nor its sign-in method into the form", async () => {
    let calls = 0;
    invokeMock.mockImplementation((command: string, args?: unknown) => {
      if (command === "suggest_hosts") return Promise.resolve([JUMP]);
      if (command === "connect_host") {
        return ++calls === 1
          ? Promise.reject({ code: "auth_rejected", message: "ssh-agent not reachable." })
          : Promise.reject({ code: "auth_rejected", message: "This server doesn't accept password sign-in for this account. Sign in with an SSH key instead." });
      }
      return scriptedInvoke()(command, args);
    });
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    container.querySelector<HTMLInputElement>(".first-run-suggestion-followup input[name=password]")!.value = "pw";
    container.querySelector<HTMLButtonElement>(".first-run-suggestion-followup button.btn--primary")!.click();
    await flush();
    expect(calls).toBe(2);

    container.querySelector<HTMLButtonElement>(".first-run-suggestion-followup--error .first-run-followup-edit")!.click();
    await flush();

    const form = container.querySelector<HTMLElement>(".host-form-view")!;
    expect(form.querySelector<HTMLInputElement>("input[name=user]")!.value).toBe("ops");
    expect(form.querySelector<HTMLSelectElement>("select[name=auth]")!.value).not.toBe("password");
    // The form shows only the field of the chosen method; none of them holds a value.
    expect(Array.from(form.querySelectorAll<HTMLInputElement>("input[type=password]")).map((input) => input.value).join("")).toBe("");
  });

  // The same with a suggestion that names a key: the suggestion's path stays
  // chosen, and the typed passphrase does not come along.
  it("Edit details after a typed passphrase keeps the suggestion's key, without the passphrase", async () => {
    let calls = 0;
    invokeMock.mockImplementation((command: string, args?: unknown) => {
      if (command === "suggest_hosts") return Promise.resolve([KEYED]);
      if (command === "connect_host") {
        return ++calls === 1
          ? Promise.reject({ code: "passphrase_required", message: "Enter the passphrase." })
          : Promise.reject({ code: "host_unreachable", message: "Host not reachable. Check hostname, port and network." });
      }
      return scriptedInvoke()(command, args);
    });
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    container.querySelector<HTMLInputElement>(".first-run-suggestion-followup input[type=password]")!.value = "secret";
    container.querySelector<HTMLButtonElement>(".first-run-suggestion-followup button.btn--primary")!.click();
    await flush();
    expect(calls).toBe(2);

    container.querySelector<HTMLButtonElement>(".first-run-suggestion-followup--error .first-run-followup-edit")!.click();
    await flush();

    const form = container.querySelector<HTMLElement>(".host-form-view")!;
    expect(form.querySelector<HTMLSelectElement>("select[name=auth]")!.value).toBe(`key:${KEYED.identity_file}`);
    expect(form.querySelector<HTMLInputElement>("input[name=passphrase]")!.value).toBe("");
    expect(Array.from(form.querySelectorAll<HTMLInputElement>("input[type=password]")).map((input) => input.value).join("")).toBe("");
  });

  // First-run spec 2026-11-15 §3.2: without "Edit details", a suggestion that
  // does not connect would leave only "Retry", with the same wrong user or
  // port. "Edit details" carries its values into the form.
  it("Edit details on the error box opens the form with the suggestion's values and removes the box", async () => {
    invokeMock.mockImplementation((command: string, args?: unknown) =>
      command === "suggest_hosts" ? Promise.resolve([KEYED]) : command === "connect_host" ? Promise.reject({ code: "host_unreachable", message: "Host not reachable. Check hostname, port and network." }) : scriptedInvoke()(command, args),
    );
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    const edit = container.querySelector<HTMLButtonElement>(".first-run-suggestion-followup--error .first-run-followup-edit")!;
    expect(edit.textContent).toBe("Edit details");

    edit.click();
    await flush();

    expect(container.querySelector(".first-run-suggestion-followup")).toBeNull();
    expect(container.querySelector<HTMLElement>(".first-run-host-form")?.hidden).toBe(false);
    expect(container.querySelector<HTMLButtonElement>(".first-run-manual-toggle")?.getAttribute("aria-expanded")).toBe("true");
    const field = (name: string) => container.querySelector<HTMLInputElement>(`.host-form-view input[name=${name}]`)!;
    expect(field("hostname").value).toBe("bastion.example");
    expect(field("user").value).toBe("ops");
    expect(field("port").value).toBe("2222");
    expect(field("label").value).toBe("jump");
    expect(container.querySelector<HTMLSelectElement>(".host-form-view select[name=auth]")!.value).toBe(`key:${KEYED.identity_file}`);
    expect(document.activeElement).toBe(field("hostname"));
  });

  it("Edit details also appears next to the field for a password or passphrase", async () => {
    const script = rejectOnce("password_required", "auth failed");
    invokeMock.mockImplementation((command: string, args?: unknown) =>
      command === "suggest_hosts" ? Promise.resolve([JUMP]) : script(command, args),
    );
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    const followup = container.querySelector<HTMLElement>(".first-run-suggestion-followup")!;
    expect(Array.from(followup.querySelectorAll(".acts button")).map((b) => b.textContent)).toEqual(["Connect", "Edit details"]);

    followup.querySelector<HTMLButtonElement>(".first-run-followup-edit")!.click();
    await flush();

    expect(container.querySelector<HTMLInputElement>(".host-form-view input[name=user]")!.value).toBe("ops");
    // Opening the form does not connect again.
    expect(invokeMock.mock.calls.filter((c) => c[0] === "connect_host")).toHaveLength(1);
  });

  it("host_unreachable shows the error box; Retry tries again; no run_preflight", async () => {
    invokeMock.mockImplementation((command: string, args?: unknown) =>
      command === "suggest_hosts" ? Promise.resolve([JUMP]) : command === "connect_host" ? Promise.reject({ code: "host_unreachable", message: "timeout" }) : scriptedInvoke()(command, args),
    );
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    const retry = container.querySelector<HTMLButtonElement>(".first-run-suggestion-followup--error .btn--secondary")!;
    expect(document.activeElement).toBe(retry);
    retry.click();
    await flush();
    expect(invokeMock.mock.calls.filter((c) => c[0] === "connect_host")).toHaveLength(2);
    expect(invokeMock.mock.calls.filter((c) => c[0] === "run_preflight")).toHaveLength(0);
    expect(container.querySelector("[role=alert]")?.textContent ?? "").toBe("");
  });

  // Design 2026-12-19 §6: the error box offers "Remove old key" for a
  // changed host key, asks first, and tries again after a removal.
  describe("Remove old key in the error box", () => {
    function changedKeyWorld(removed: number | Error, attempts = { n: 0 }) {
      invokeMock.mockImplementation((command: string, args?: unknown) => {
        if (command === "suggest_hosts") return Promise.resolve([JUMP]);
        if (command === "connect_host") {
          attempts.n += 1;
          return Promise.reject({ code: "host_key_changed", message: "The host key of [bastion.example]:2222 has changed." });
        }
        if (command === "forget_host_key") return removed instanceof Error ? Promise.reject(removed.message) : Promise.resolve({ removed });
        return scriptedInvoke()(command, args);
      });
    }
    async function openBox(container: HTMLElement): Promise<HTMLElement> {
      container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
      await flush();
      return container.querySelector<HTMLElement>(".first-run-suggestion-followup--error")!;
    }
    const buttonIn = (root: HTMLElement, label: string) =>
      Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === label && !b.closest("[hidden]"));

    it("asks, removes the entries and connects again", async () => {
      changedKeyWorld(1);
      const { container } = mount();
      await flush();
      const box = await openBox(container);
      expect(Array.from(box.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Retry", "Remove old key…", "Edit details", "Copy diagnostics"]);
      buttonIn(box, "Remove old key…")!.click();
      await flush();
      expect(box.textContent).toContain("Remove the old host key of jump ([bastion.example]:2222)?");
      expect(document.activeElement?.textContent).toBe("Cancel");
      expect(invokeMock.mock.calls.filter((c) => c[0] === "forget_host_key")).toHaveLength(0);
      buttonIn(box, "Remove key")!.click();
      await flush();
      expect(invokeMock.mock.calls.filter((c) => c[0] === "forget_host_key").map((c) => c[1])).toEqual([{ hostname: "bastion.example", port: 2222 }]);
      expect(invokeMock.mock.calls.filter((c) => c[0] === "connect_host")).toHaveLength(2);
    });

    it("Tab closes the question like Cancel; the focus stays on Remove key while the call runs", async () => {
      let answer: (value: { removed: number }) => void = () => {};
      invokeMock.mockImplementation((command: string, args?: unknown) => {
        if (command === "suggest_hosts") return Promise.resolve([JUMP]);
        if (command === "connect_host") return Promise.reject({ code: "host_key_changed", message: "changed" });
        if (command === "forget_host_key") return new Promise((resolve) => { answer = resolve; });
        return scriptedInvoke()(command, args);
      });
      const { container } = mount();
      await flush();
      const box = await openBox(container);
      buttonIn(box, "Remove old key…")!.click();
      await flush();
      box.querySelector(".first-run-forget-key")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      expect(box.querySelector(".first-run-forget-key")).toBeNull();

      buttonIn(box, "Remove old key…")!.click();
      await flush();
      const confirm = buttonIn(box, "Remove key")!;
      confirm.focus();
      confirm.click();
      confirm.click();
      expect(document.activeElement).toBe(confirm);
      expect(invokeMock.mock.calls.filter((c) => c[0] === "forget_host_key")).toHaveLength(1);
      answer({ removed: 0 });
      await flush();
      expect(box.querySelector(".first-run-forget-key")).toBeNull();
    });

    it("Android can remove a changed key before the host was saved and reconnect to check it", async () => {
      const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Linux; Android 16; wv)");
      try {
        invokeMock.mockImplementation((command: string, args?: unknown) => {
          if (command === "connect_host") return Promise.reject({ code: "host_key_changed", message: "changed" });
          if (command === "forget_host_key") return Promise.resolve({ removed: 1 });
          return scriptedInvoke()(command, args);
        });
        const { container } = mount();
        await flush();
        chooseAuth(container, "password");
        fillForm(container, "192.0.2.10", "ops", "22");
        container.querySelector<HTMLInputElement>('input[type="password"]')!.value = "fixture";
        submitForm(container);
        await flush();
        const area = container.querySelector<HTMLElement>(".first-run-form-key-removal")!;
        buttonIn(area, "Remove old key…")!.click();
        expect(area.textContent).toContain("Compare the new fingerprint");
        expect(area.textContent).not.toContain("known_hosts");
        expect(invokeMock.mock.calls.some(([cmd]) => cmd === "forget_host_key")).toBe(false);
        buttonIn(area, "Remove key")!.click();
        await flush();
        expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "forget_host_key")).toEqual([
          ["forget_host_key", { hostname: "192.0.2.10", port: 22 }],
        ]);
        expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "connect_host")).toHaveLength(2);
      } finally {
        ua.mockRestore();
      }
    });

    it("editing the form retires the confirmation for the previous address, even with the same label", async () => {
      changedKeyWorld(1);
      const { container } = mount();
      await flush();
      container.querySelector<HTMLButtonElement>(".first-run-manual-toggle")!.click();
      chooseAuth(container, "agent");
      fillForm(container, "192.0.2.10", "ops", "2222");
      container.querySelector<HTMLInputElement>("input[name=label]")!.value = "build";
      submitForm(container);
      await flush();
      const area = container.querySelector<HTMLElement>(".first-run-form-key-removal")!;
      buttonIn(area, "Remove old key…")!.click();
      expect(area.textContent).toContain("build ([192.0.2.10]:2222)");
      const confirm = buttonIn(area, "Remove key")!;
      const field = container.querySelector<HTMLInputElement>("input[name=hostname]")!;
      field.value = "192.0.2.11";
      field.dispatchEvent(new Event("input", { bubbles: true }));
      expect(area.childElementCount).toBe(0);
      expect(errorText(container)).toBe("");
      confirm.click();
      await flush();
      expect(invokeMock.mock.calls.some(([cmd]) => cmd === "forget_host_key")).toBe(false);
    });

    it("a changed key reported after switching forms never offers removal on the new form", async () => {
      let rejectConnect!: (reason: unknown) => void;
      invokeMock.mockImplementation((command: string, args?: unknown) => {
        if (command === "suggest_hosts") return Promise.resolve([JUMP]);
        if (command === "connect_host") return new Promise((_resolve, reject) => { rejectConnect = reject; });
        return scriptedInvoke()(command, args);
      });
      const { container } = mount();
      await flush();
      const toggle = container.querySelector<HTMLButtonElement>(".first-run-manual-toggle")!;
      toggle.click();
      chooseAuth(container, "agent");
      fillForm(container, "192.0.2.10", "ops", "22");
      submitForm(container);
      await flush();
      toggle.click();
      toggle.click();
      fillForm(container, "192.0.2.11", "ops", "22");
      rejectConnect({ code: "host_key_changed", message: "old error" });
      await flush();
      expect(buttonIn(container, "Remove old key…")).toBeUndefined();
      expect(errorText(container)).toBe("");
      expect(container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.disabled).toBe(false);
    });

    it("an edit while the key is being removed prevents an automatic retry with the old credentials", async () => {
      let finish!: (value: { removed: number }) => void;
      invokeMock.mockImplementation((command: string, args?: unknown) => {
        if (command === "connect_host") return Promise.reject({ code: "host_key_changed", message: "changed" });
        if (command === "forget_host_key") return new Promise((resolve) => { finish = resolve; });
        return scriptedInvoke()(command, args);
      });
      const { container } = mount();
      await flush();
      chooseAuth(container, "password");
      fillForm(container, "192.0.2.10", "ops", "22");
      container.querySelector<HTMLInputElement>('input[type="password"]')!.value = "old";
      submitForm(container);
      await flush();
      buttonIn(container, "Remove old key…")!.click();
      buttonIn(container, "Remove key")!.click();
      chooseAuth(container, "agent");
      finish({ removed: 1 });
      await flush();
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "connect_host")).toHaveLength(1);
      expect(buttonIn(container, "Remove old key…")).toBeUndefined();
      submitForm(container);
      await flush();
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "connect_host")).toHaveLength(2);
    });

    it("the form offers the button under its error too", async () => {
      invokeMock.mockImplementation((command: string, args?: unknown) => {
        if (command === "connect_host") return Promise.reject({ code: "host_key_changed", message: "The host key of 192.0.2.10 has changed." });
        if (command === "forget_host_key") return Promise.resolve({ removed: 1 });
        return scriptedInvoke()(command, args);
      });
      const { container } = mount();
      await flush();
      chooseAuth(container, "agent");
      fillForm(container, "192.0.2.10", "ops", "22");
      submitForm(container);
      await flush();
      const area = container.querySelector<HTMLElement>(".first-run-form-key-removal")!;
      buttonIn(area, "Remove old key…")!.click();
      await flush();
      buttonIn(area, "Remove key")!.click();
      await flush();
      expect(invokeMock.mock.calls.filter((c) => c[0] === "forget_host_key").map((c) => c[1])).toEqual([{ hostname: "192.0.2.10", port: 22 }]);
      expect(invokeMock.mock.calls.filter((c) => c[0] === "connect_host")).toHaveLength(2);
    });

    it("the form starts no attempt while the removal runs; the removal then connects itself", async () => {
      let answer: (value: { removed: number }) => void = () => {};
      invokeMock.mockImplementation((command: string, args?: unknown) => {
        if (command === "connect_host") return Promise.reject({ code: "host_key_changed", message: "The host key of 192.0.2.10 has changed." });
        if (command === "forget_host_key") return new Promise((resolve) => { answer = resolve; });
        return scriptedInvoke()(command, args);
      });
      const { container } = mount();
      await flush();
      chooseAuth(container, "agent");
      fillForm(container, "192.0.2.10", "ops", "22");
      submitForm(container);
      await flush();
      const area = container.querySelector<HTMLElement>(".first-run-form-key-removal")!;
      buttonIn(area, "Remove old key…")!.click();
      await flush();
      buttonIn(area, "Remove key")!.click();
      submitForm(container);
      await flush();
      expect(invokeMock.mock.calls.filter((c) => c[0] === "connect_host")).toHaveLength(1);
      answer({ removed: 1 });
      await flush();
      expect(invokeMock.mock.calls.filter((c) => c[0] === "connect_host")).toHaveLength(2);
    });

    it("the form's button goes with its error, also when an empty password stops the next attempt", async () => {
      invokeMock.mockImplementation((command: string, args?: unknown) => {
        if (command === "connect_host") return Promise.reject({ code: "host_key_changed", message: "The host key of 192.0.2.10 has changed." });
        return scriptedInvoke()(command, args);
      });
      const { container } = mount();
      await flush();
      chooseAuth(container, "agent");
      fillForm(container, "192.0.2.10", "ops", "22");
      submitForm(container);
      await flush();
      const area = container.querySelector<HTMLElement>(".first-run-form-key-removal")!;
      expect(buttonIn(area, "Remove old key…")).toBeDefined();
      chooseAuth(container, "password");
      submitForm(container);
      await flush();
      expect(area.childElementCount).toBe(0);
    });

    it("Cancel brings the buttons back without removing anything", async () => {
      changedKeyWorld(1);
      const { container } = mount();
      await flush();
      const box = await openBox(container);
      buttonIn(box, "Remove old key…")!.click();
      await flush();
      buttonIn(box, "Cancel")!.click();
      expect(box.querySelector(".first-run-forget-key")).toBeNull();
      expect(document.activeElement?.textContent).toBe("Remove old key…");
      expect(invokeMock.mock.calls.filter((c) => c[0] === "forget_host_key")).toHaveLength(0);
    });

    it("says so when nothing was removed, and shows an error", async () => {
      for (const [answer, text] of [
        [0, "known_hosts has no entry for [bastion.example]:2222 that aidevbridge can remove."],
        [new Error("Couldn't remove the old host key of [bastion.example]:2222: denied"), "denied"],
      ] as const) {
        changedKeyWorld(answer);
        const { container } = mount();
        await flush();
        const box = await openBox(container);
        buttonIn(box, "Remove old key…")!.click();
        await flush();
        buttonIn(box, "Remove key")!.click();
        await flush();
        expect(box.querySelector(".first-run-followup-message")!.textContent).toContain(text);
        expect(invokeMock.mock.calls.filter((c) => c[0] === "connect_host")).toHaveLength(1);
        expect(buttonIn(box, "Retry")).toBeDefined();
        // Nothing left to remove: the button goes and Retry has the focus.
        // After an error it stays, to try again.
        if (answer === 0) {
          expect(box.textContent).not.toContain("~/.ssh/known_hosts");
          expect(buttonIn(box, "Remove old key…")).toBeUndefined();
          expect(document.activeElement?.textContent).toBe("Retry");
        } else {
          expect(document.activeElement?.textContent).toBe("Remove old key…");
        }
        // The removal is over either way, so it no longer holds back an attempt.
        buttonIn(box, "Retry")!.click();
        await flush();
        expect(invokeMock.mock.calls.filter((c) => c[0] === "connect_host")).toHaveLength(2);
        container.remove();
        invokeMock.mockClear();
      }
    });
  });

  it("check rows: icon, hidden state word and text; a blocked check focuses Check again", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({
        suggest_hosts: Promise.resolve([JUMP]),
        run_preflight: Promise.resolve({ platform: "linux", platform_ok: true, tools_checked: true, tmux_version: null, tmux_ok: false, has_base64: true, socket_dir_writable: true, blocking_problem: "tmux missing" }),
      }),
    );
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    const rows = Array.from(container.querySelectorAll<HTMLElement>(".preflight-check"));
    expect(rows).toHaveLength(4);
    // Host platforms spec 2026-12-12 §4.2: the system comes first. First-run
    // spec 2026-11-15 §4.2: among the tools tmux comes first; it is the row
    // on which a new host most often fails.
    expect(rows[0].textContent).toContain("✓ Operating system — Linux");
    expect(rows[1].querySelector(".icon-box[data-icon='x']")).not.toBeNull();
    expect(rows[1].querySelector(".preflight-check-glyph")?.classList.contains("ab-visually-hidden")).toBe(true);
    expect(rows[1].textContent).toContain("✗ tmux 3.0 or newer");
    expect(rows[2].textContent).toContain("✓ base64 command");
    expect(rows[3].textContent).toContain("✓ Writable folder for the tmux socket");
    expect(container.querySelector(".first-run-preflight .first-run-section-label")?.textContent).toBe("jump is not ready yet");
    // First-run spec 2026-11-15 §4.1: the next step is to check again, not
    // to go back.
    const recheck = container.querySelector<HTMLButtonElement>(".first-run-preflight-actions .first-run-recheck")!;
    expect(recheck.hidden).toBe(false);
    expect(recheck.textContent).toBe("Check again");
    expect(document.activeElement).toBe(recheck);
    expect(container.querySelector<HTMLButtonElement>(".first-run-preflight-actions .btn--secondary")?.hidden).toBe(false);
  });

  // Host platforms spec 2026-12-12 §4.2: the system row comes first.
  it("the system row comes before the tool rows", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({
        suggest_hosts: Promise.resolve([JUMP]),
        run_preflight: Promise.resolve({
          platform: "linux",
          platform_ok: true,
          tools_checked: true,
          tmux_version: "3.4",
          tmux_ok: true,
          has_base64: true,
          socket_dir_writable: true,
          blocking_problem: null,
        }),
      }),
    );
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    const rows = Array.from(container.querySelectorAll<HTMLElement>(".preflight-check"));
    expect(rows).toHaveLength(4);
    expect(rows[0].textContent).toContain("✓ Operating system — Linux");
    expect(rows[1].textContent).toContain("✓ tmux 3.0 or newer — found 3.4");
  });

  // No tool probe runs on a Windows host: its rows would show three crosses
  // that say nothing. psmux and the account's rights take their place.
  it("a Windows host shows the system row, the psmux row and the account row", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({
        suggest_hosts: Promise.resolve([JUMP]),
        run_preflight: Promise.resolve({
          platform: "windows",
          platform_ok: true,
          tools_checked: false,
          tmux_version: null,
          tmux_ok: false,
          has_base64: false,
          socket_dir_writable: false,
          psmux_version: "3.4.0",
          psmux_ok: true,
          account_ok: true,
          blocking_problem: null,
        }),
      }),
    );
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    const rows = Array.from(container.querySelectorAll<HTMLElement>(".preflight-check"));
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain("✓ Operating system — Windows");
    expect(rows[1].textContent).toContain("✓ psmux 3.4.0 — found 3.4.0");
    expect(rows[2].textContent).toContain("✓ Account without administrator rights");
    expect(document.activeElement?.textContent).toBe("Save host");
  });

  // An administrator's SSH login gets a warning with its reason, and the host
  // can be saved: any program of the account could gain full rights through
  // psmux, but the maintainer chose a warning over a block (2026-12-14).
  it("a Windows host with an administrator account warns and can be saved", async () => {
    const message =
      "this account has administrator rights on the Windows host. Through psmux, any program of the account could then run commands with full rights, without a UAC prompt. Use an account without administrator rights for aidevbridge";
    invokeMock.mockImplementation(
      scriptedInvoke({
        suggest_hosts: Promise.resolve([JUMP]),
        run_preflight: Promise.resolve({
          platform: "windows",
          platform_ok: true,
          tools_checked: false,
          tmux_version: null,
          tmux_ok: false,
          has_base64: false,
          socket_dir_writable: false,
          psmux_version: "3.4.0",
          psmux_ok: true,
          account_ok: false,
          blocking_problem: null,
          warning: message,
        }),
      }),
    );
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    const rows = Array.from(container.querySelectorAll<HTMLElement>(".preflight-check"));
    expect(rows).toHaveLength(3);
    expect(rows[1].classList.contains("preflight-check-fail")).toBe(false);
    expect(rows[2].classList.contains("preflight-check-fail")).toBe(false);
    expect(rows[2].classList.contains("preflight-check-warn")).toBe(true);
    expect(rows[2].textContent).toContain("⚠ Account without administrator rights");
    expect(container.querySelector(".first-run-preflight [role=status]")?.textContent).toBe(
      `Warning: ${message}`,
    );
    expect(container.querySelector<HTMLElement>(".first-run-preflight [role=alert]")?.hidden).toBe(true);
    expect(document.activeElement?.textContent).toBe("Save host");
  });

  // A Windows host without psmux blocks with the backend's reason.
  it("a Windows host without psmux blocks with its reason", async () => {
    const message =
      "psmux is not installed on this host, or not on the PATH of its SSH sessions; aidevbridge needs psmux on a Windows host";
    invokeMock.mockImplementation(
      scriptedInvoke({
        suggest_hosts: Promise.resolve([JUMP]),
        run_preflight: Promise.resolve({
          platform: "windows",
          platform_ok: true,
          tools_checked: false,
          tmux_version: null,
          tmux_ok: false,
          has_base64: false,
          socket_dir_writable: false,
          psmux_version: null,
          psmux_ok: false,
          account_ok: true,
          blocking_problem: message,
        }),
      }),
    );
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    const rows = Array.from(container.querySelectorAll<HTMLElement>(".preflight-check"));
    expect(rows).toHaveLength(3);
    expect(rows[1].classList.contains("preflight-check-fail")).toBe(true);
    expect(rows[1].textContent).toContain("✗ psmux 3.4.0");
    expect(container.querySelector(".first-run-preflight [role=alert]")?.textContent).toBe(
      `Cannot continue: ${message}`,
    );
    expect(document.activeElement?.textContent).toBe("Check again");
  });

  // An unrecognized system keeps the old check: no system row, since a tick
  // before "not recognized" would read as a contradiction.
  it("an unknown system has no system row", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({
        suggest_hosts: Promise.resolve([JUMP]),
        run_preflight: Promise.resolve({
          platform: "unknown",
          platform_ok: true,
          tools_checked: true,
          tmux_version: "3.4",
          tmux_ok: true,
          has_base64: true,
          socket_dir_writable: true,
          blocking_problem: null,
        }),
      }),
    );
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    const rows = Array.from(container.querySelectorAll<HTMLElement>(".preflight-check"));
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain("tmux 3.0 or newer");
  });

  // A version that was read is not yet a passed check: whether it is new
  // enough is the backend's rule, sent as `tmux_ok`.
  it("a tmux version that is too old shows no tick, but still names the version found", async () => {
    invokeMock.mockImplementation(
      scriptedInvoke({
        suggest_hosts: Promise.resolve([JUMP]),
        run_preflight: Promise.resolve({
          platform: "linux",
          platform_ok: true,
          tools_checked: true,
          tmux_version: "2.8",
          tmux_ok: false,
          has_base64: true,
          socket_dir_writable: true,
          blocking_problem: "tmux 2.8 is too old (need >= 3.0). Update it with the host's package manager.",
        }),
      }),
    );
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    const tmuxRow = container.querySelectorAll<HTMLElement>(".preflight-check")[1];
    expect(tmuxRow.classList.contains("preflight-check-fail")).toBe(true);
    expect(tmuxRow.querySelector(".icon-box[data-icon='check']")).toBeNull();
    expect(tmuxRow.querySelector(".icon-box[data-icon='x']")).not.toBeNull();
    expect(tmuxRow.textContent).toContain("✗ tmux 3.0 or newer — found 2.8");
  });
});


describe("mountFirstRun: reservation ownership", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((yes) => { resolve = yes; });
    return { promise, resolve };
  }
  it("announces owned runtime before connect can emit events and releases it on dispose", async () => {
    const connecting = deferred<string>();
    const ownership = vi.fn();
    const script = scriptedInvoke({ connect_host: connecting.promise });
    invokeMock.mockImplementation((command, args) => {
      if (command === "connect_host") expect(ownership.mock.calls).toEqual([["h0", true]]);
      return script(command, args);
    });
    const onReady = vi.fn();
    const { container, handle } = mount(onReady, false, undefined, ownership);
    await flush();
    chooseAuth(container, "agent");
    fillForm(container, "test-host", "test-user", "22");
    submitForm(container);
    await flush();
    expect(ownership.mock.calls).toEqual([["h0", true]]);
    handle.dispose();
    expect(ownership.mock.calls).toEqual([["h0", true], ["h0", false]]);
    connecting.resolve("h0");
    await flush();
    expect(onReady).not.toHaveBeenCalled();
    expect(ownership.mock.calls).toEqual([["h0", true], ["h0", false]]);
  });

  it("releases a reservation delivered after dispose without starting connect", async () => {
    const begin = deferred<string>();
    invokeMock.mockImplementation(scriptedInvoke({ begin_connect: begin.promise }));
    const onReady = vi.fn();
    const { container, handle } = mount(onReady);
    await flush();
    chooseAuth(container, "agent");
    fillForm(container, "test-host", "test-user", "22");
    submitForm(container);
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("begin_connect", {});
    handle.dispose();
    begin.resolve("late-reservation");
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "late-reservation" });
    expect(invokeMock).not.toHaveBeenCalledWith("connect_host", expect.anything());
    expect(onReady).not.toHaveBeenCalled();
  });

  it("releases the failed reservation before allowing a credential retry", async () => {
    invokeMock.mockImplementation(scriptedInvoke({ connect_host: Promise.reject({ code: "connect_timeout", message: "Connection timed out." }) }));
    const { container } = mount();
    await flush();
    chooseAuth(container, "agent");
    fillForm(container, "test-host", "test-user", "22");
    submitForm(container);
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("connect_host", expect.objectContaining({ hostId: "h0" }));
    expect(invokeMock).toHaveBeenCalledWith("disconnect_host", { hostId: "h0" });
    expect(invokeMock).not.toHaveBeenCalledWith("run_preflight", expect.anything());
    expect(container.textContent).toContain("Connection timed out.");
    expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
  });

  it("does not reserve when disposed while the connection listeners are still being installed", async () => {
    const ready = deferred<void>();
    invokeMock.mockImplementation(scriptedInvoke());
    const { container, handle } = mount(undefined, false, () => ready.promise);
    await flush();
    chooseAuth(container, "agent");
    fillForm(container, "test-host", "test-user", "22");
    submitForm(container);
    await flush();
    expect(invokeMock).not.toHaveBeenCalledWith("begin_connect", expect.anything());
    handle.dispose();
    ready.resolve();
    await flush();
    expect(invokeMock).not.toHaveBeenCalledWith("begin_connect", expect.anything());
  });
});

// UX spec §10: "What happened. What to do." `connect.error` names the host
// before the message only for the code `other` (or without a code); every
// other code already carries the backend's message for the user. The check
// has its own text, and a failed save shows the backend's sentence in full.
describe("UX spec §10: texts when connecting, checking and saving", () => {
  async function submitWith(overrides: Record<string, unknown>): Promise<HTMLElement> {
    invokeMock.mockImplementation(scriptedInvoke(overrides));
    const { container } = mount();
    await flush();
    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();
    return container;
  }

  it("Code other: Couldn't connect to {host}: {message}", async () => {
    const container = await submitWith({ connect_host: Promise.reject({ code: "other", message: "resolver crashed" }) });
    expect(errorText(container)).toBe("Couldn't connect to 192.0.2.10: resolver crashed");
  });

  it("any other code: only the backend's message for the user", async () => {
    const message = "The host key wasn't confirmed in time, so aidevbridge didn't connect.";
    const container = await submitWith({ connect_host: Promise.reject({ code: "connect_timeout", message }) });
    expect(errorText(container)).toBe(message);
  });

  it("after connecting: Connected to {alias}. Checking the host…", async () => {
    const container = await submitWith({ run_preflight: new Promise(() => {}) });
    // The status line of the card, not the loading notice before it (same class).
    expect(container.querySelector('.first-run-card > .first-run-notice[aria-live="polite"]')?.textContent).toBe(
      "Connected to 192.0.2.10. Checking the host…",
    );
  });

  it("a failed check has its own text", async () => {
    const container = await submitWith({ run_preflight: Promise.reject("preflight probe crashed") });
    expect(checkText(container)).toBe(
      "Connected, but the host check failed: preflight probe crashed. Check again, or go back.",
    );
    // It appears under the heading of the check, not in the error line of the
    // card above.
    expect(errorText(container)).toBe("");
    const section = container.querySelector<HTMLElement>(".first-run-preflight")!;
    const heading = section.querySelector("h3")!;
    const message = section.querySelector("p[role=alert]")!;
    expect(heading.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // First-run spec 2026-11-15 §4.3: the backend's sentences end with a
  // period, and the text of the interface puts its own after them, which
  // would give "…reason).. Check again".
  it("a failed check puts no second period after a sentence of the backend", async () => {
    const container = await submitWith({ run_preflight: Promise.reject("The SSH command failed (exec, channel closed).") });
    expect(checkText(container)).toBe(
      "Connected, but the host check failed: The SSH command failed (exec, channel closed). Check again, or go back.",
    );
  });

  // Nothing runs any more: "Running checks…" and "Checking {alias}" above the
  // error message would claim the opposite.
  it("a failed check leaves neither the running line nor the heading with the host", async () => {
    const container = await submitWith({ run_preflight: Promise.reject("preflight probe crashed") });
    const section = container.querySelector<HTMLElement>(".first-run-preflight")!;

    expect(section.querySelector(".first-run-preflight-list")!.childElementCount).toBe(0);
    expect(section.textContent).not.toContain("Running checks…");
    expect(section.querySelector("h3")?.textContent).toBe("Host check");
    // "Back" is still there.
    expect(section.hidden).toBe(false);
    expect(Array.from(section.querySelectorAll("button")).find((b) => b.textContent === "Back")?.hidden).toBe(false);
  });

  // First-run spec 2026-11-15 §4.1: "Back" releases the connection, so
  // someone who has just installed tmux on the host would have to connect
  // again. "Check again" asks on the same connection.
  it("a failed check can be repeated on the same connection", async () => {
    let runs = 0;
    const script = scriptedInvoke();
    invokeMock.mockImplementation((command: string, args?: unknown) => {
      if (command === "run_preflight") {
        return ++runs === 1
          ? Promise.reject("preflight probe crashed")
          : Promise.resolve({ platform: "linux", platform_ok: true, tools_checked: true, tmux_version: "3.4", tmux_ok: true, has_base64: true, socket_dir_writable: true, blocking_problem: null });
      }
      return script(command, args);
    });
    const { container } = mount();
    await flush();
    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();
    const recheck = container.querySelector<HTMLButtonElement>(".first-run-preflight-actions .first-run-recheck")!;
    expect(recheck.hidden).toBe(false);
    expect(document.activeElement).toBe(recheck);

    recheck.click();
    await flush();

    expect(runs).toBe(2);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "connect_host")).toHaveLength(1);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "disconnect_host")).toHaveLength(0);
    expect(checkText(container)).toBe("");
    expect(recheck.hidden).toBe(true);
    expect(container.querySelector(".first-run-preflight .first-run-section-label")?.textContent).toBe("192.0.2.10 is ready");
    const save = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Save host")!;
    expect(save.hidden).toBe(false);
    expect(document.activeElement).toBe(save);
  });

  it("a second click while the repeated check runs does not ask the host twice", async () => {
    let runs = 0;
    let resolveSecond: (report: unknown) => void = () => {};
    const script = scriptedInvoke();
    invokeMock.mockImplementation((command: string, args?: unknown) => {
      if (command === "run_preflight") {
        return ++runs === 1
          ? Promise.reject("preflight probe crashed")
          : new Promise((resolve) => { resolveSecond = resolve; });
      }
      return script(command, args);
    });
    const { container } = mount();
    await flush();
    chooseAuth(container, "agent");
    fillForm(container, "192.0.2.10", "u", "22");
    submitForm(container);
    await flush();
    const recheck = container.querySelector<HTMLButtonElement>(".first-run-preflight-actions .first-run-recheck")!;
    recheck.click();
    await flush();
    expect(recheck.hidden).toBe(true);
    // The handler has to keep the same invariant as the display.
    recheck.dispatchEvent(new MouseEvent("click"));
    await flush();
    expect(runs).toBe(2);

    resolveSecond({ platform: "linux", platform_ok: true, tools_checked: true, tmux_version: null, tmux_ok: false, has_base64: true, socket_dir_writable: true, blocking_problem: "tmux missing" });
    await flush();
    // Once the result is in, the check can be repeated again.
    expect(recheck.hidden).toBe(false);
    recheck.click();
    await flush();
    expect(runs).toBe(3);
  });

  // First-run spec 2026-11-15 §4.2: after the check nothing runs any more, so
  // the status line must not keep saying "Checking the host…".
  it("after the check the status line no longer says 'Checking the host…'", async () => {
    const container = await submitWith({});
    expect(container.querySelector('.first-run-card > .first-run-notice[aria-live="polite"]')?.textContent).toBe("");
    expect(container.querySelectorAll(".first-run-preflight .preflight-check")[1]?.textContent).toContain("found 3.4");
  });

  it("a failed save shows the backend's sentence in full, without a connection text", async () => {
    const sentence = "could not write C:\\Users\\x\\settings.toml.tmp: Access is denied. (os error 5)";
    const container = await submitWith({ add_host: Promise.reject(sentence) });
    Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Save host")!.click();
    await flush();
    expect(errorText(container)).toBe(sentence);
  });

  it("a suggestion with the code other names the host before the message too", async () => {
    invokeMock.mockImplementation((command: string, args?: unknown) =>
      command === "suggest_hosts"
        ? Promise.resolve([JUMP])
        : command === "connect_host"
          ? Promise.reject({ code: "other", message: "resolver crashed" })
          : scriptedInvoke()(command, args),
    );
    const { container } = mount();
    await flush();
    container.querySelector<HTMLButtonElement>("li.first-run-suggestion button")!.click();
    await flush();
    expect(container.querySelector(".first-run-followup-message")?.textContent).toBe(
      "Couldn't connect to jump: resolver crashed",
    );
  });
});
