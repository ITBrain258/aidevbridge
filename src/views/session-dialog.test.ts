// Tests for `session-dialog.ts` (UX spec §7.6 and §7.7, session dialog spec
// 2026-12-06). The dialog mounts the directory tree, which calls
// `list_directories`, so the `@tauri-apps/api/core` mock (`vi.mock` is
// hoisted) serves the whole file and answers from a small file system.
//
// Two mount helpers, the same pair as `open` and `mount` in
// `directory-tree.test.ts`: `openDialog` mounts synchronously, and
// `mountDialog` waits until the tree has loaded.
//
// Besides `mountSessionDialog`, the file tests `suggestSessionName` and the
// helpers for "Edit": `editHost`, `changesConnection` and `reconnectSecret`.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  changesConnection,
  editHost,
  mountSessionDialog,
  reconnectSecret,
  suggestSessionName,
  type SessionDialogHandle,
} from "./session-dialog";
import type { Host } from "../state/app-state";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invokeMock(...a) }));

/** The mock's file system, kept small: the tree itself is covered in
 * `directory-tree.test.ts`. What counts here is only what the DIALOG does
 * with it. */
const FS: Record<string, string[]> = {
  "/": ["home", "srv", "tmp"],
  "/home": ["u"],
  "/home/u": ["repo"],
  "/home/u/repo": [],
  "/srv": ["projekt"],
  "/srv/projekt": [],
  "/tmp": [],
};

/** What `list_directories` resolves an empty path to: the home directory.
 *
 * On purpose NOT the start path (`initialCwd`) of any test: otherwise a tree
 * that wrongly starts with an empty `initialPath` would happen to land in the
 * same place, and the check of the ancestor chain would catch it only by the
 * one extra request. */
const HOME = "/srv/projekt";

interface Call {
  hostId: string;
  path: string;
}

let calls: Call[] = [];
let handles: SessionDialogHandle[] = [];

/** One macrotask: the mock resolves at once, so afterwards the whole
 * microtask queue has run, including the ancestor chain that the tree awaits
 * link by link. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  calls = [];
  handles = [];
  document.body.replaceChildren();
  invokeMock.mockReset();
  invokeMock.mockImplementation((cmd: string, params?: Record<string, unknown>) => {
    if (cmd !== "list_directories") return Promise.resolve(null);
    const path = params?.path as string;
    calls.push({ hostId: params?.hostId as string, path });
    const resolved = path === "" ? HOME : path;
    return Promise.resolve({ path: resolved, entries: FS[resolved] ?? [] });
  });
});

afterEach(() => {
  // Every mounted view is disposed of BEFORE the next test resets the mock. A
  // tree left standing would later run into an `invoke` that returns no
  // promise any more: an unhandled rejection that turns another test red.
  for (const handle of handles) handle.dispose();
});

interface DialogArgs {
  initialCwd?: string;
  hostId?: string;
  existingSessions?: string[];
  otherSessions?: string[];
  recentDirs?: string[];
}

interface Parts {
  el: HTMLElement;
  handle: SessionDialogHandle;
  onSubmit: ReturnType<typeof vi.fn>;
  onCancel: ReturnType<typeof vi.fn>;
  calls: Call[];
}

/** Mounts WITHOUT waiting, for the tests that need the state before the
 * first answer. */
function openDialog(args: DialogArgs = {}): Parts {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const onSubmit = vi.fn();
  const onCancel = vi.fn();
  const handle = mountSessionDialog(el, {
    hostId: args.hostId ?? "h1",
    initialCwd: args.initialCwd ?? "/tmp",
    existingSessions: args.existingSessions ?? [],
    ...(args.otherSessions ? { otherSessions: args.otherSessions } : {}),
    recentDirs: args.recentDirs ?? [],
    onSubmit,
    onCancel,
  });
  handles.push(handle);
  return { el, handle, onSubmit, onCancel, calls };
}

async function mountDialog(args: DialogArgs = {}): Promise<Parts> {
  const parts = openDialog(args);
  await flush();
  return parts;
}

it("rejects a leading hyphen in a session name on Windows paths only", async () => {
  const { el, onSubmit } = await mountDialog();
  const name = el.querySelector<HTMLInputElement>("input[name=sessionName]")!;
  name.value = "-work";
  cwdInput(el).value = "C:/work";
  submit(el);
  expect(onSubmit).not.toHaveBeenCalled();
  expect(name.getAttribute("aria-invalid")).toBe("true");
  cwdInput(el).value = "/work";
  submit(el);
  expect(onSubmit).toHaveBeenCalledOnce();
});

function cwdInput(el: HTMLElement): HTMLInputElement {
  // By name, not by position: the name field comes first, and the tree
  // brings inputs of its own (the hidden toggle, the "New folder" field).
  return el.querySelector("input[name=cwd]") as HTMLInputElement;
}

function submit(el: HTMLElement): void {
  (el.querySelector("form") as HTMLFormElement).dispatchEvent(
    new Event("submit", { cancelable: true, bubbles: true }),
  );
}

function hiddenToggle(el: HTMLElement): HTMLInputElement {
  return el.querySelector('input[type="checkbox"]') as HTMLInputElement;
}

function alertText(el: HTMLElement): string {
  return el.querySelector("[role=alert]")?.textContent ?? "";
}

/** Compared through the property rather than an attribute selector: a
 * directory name may hold any character (the same approach as in
 * `directory-tree.test.ts`). */
function selectInTree(el: HTMLElement, path: string): void {
  const row = Array.from(el.querySelectorAll<HTMLElement>("[data-path]")).find(
    (node) => node.dataset.path === path,
  );
  if (row === undefined) throw new Error(`no tree row for ${path}`);
  row.click();
}

// Session names: without a name of its own, nobody remembers after two days
// what `ab_64d3b4` was.
describe("mountSessionDialog: a session name of one's own", () => {
  function nameInput(el: HTMLElement): HTMLInputElement {
    return el.querySelector("input[name=sessionName]") as HTMLInputElement;
  }

  it("passes null on when the field stays empty; the backend then makes up a name", async () => {
    const { el, onSubmit } = await mountDialog({ initialCwd: "/tmp" });
    submit(el);
    expect(onSubmit).toHaveBeenCalledWith("/tmp", null);
  });

  it("passes a typed name on unchanged", async () => {
    const { el, onSubmit } = await mountDialog({ initialCwd: "/tmp" });
    nameInput(el).value = "deploy log 2";
    submit(el);
    expect(onSubmit).toHaveBeenCalledWith("/tmp", "deploy log 2");
  });

  it("treats a name that is empty after trimming as 'no name'", async () => {
    // `list_session_names` trims every line and drops empty ones: a name of
    // only spaces would vanish from the session list, and a name with spaces
    // at the edges would be called differently there than at creation.
    const { el, onSubmit } = await mountDialog({ initialCwd: "/tmp" });
    nameInput(el).value = "   ";
    submit(el);
    expect(onSubmit).toHaveBeenCalledWith("/tmp", null);
  });

  it("trims spaces at the edges of an otherwise valid name", async () => {
    const { el, onSubmit } = await mountDialog({ initialCwd: "/tmp" });
    nameInput(el).value = "  deploy  ";
    submit(el);
    expect(onSubmit).toHaveBeenCalledWith("/tmp", "deploy");
  });

  // The check is that NOTHING is submitted, not only that a message appears.
  // A form that refuses AND submits would look right by its message alone.
  //
  // Each case is measured (`tmux::names`, spec 2026-07-25 V13): `#H` becomes
  // the host name, `#(...)` runs a command, a name with `$` is stored so that
  // the app can neither open nor end the session by its name, `.` and `:` are
  // replaced silently, and an umlaut is stored differently depending on the
  // tmux version.
  for (const [description, hostile] of [
    ["a #", "log#H"],
    ["a $", "log$x"],
    ["a dot", "log.1"],
    ["a colon", "log:1"],
    ["an umlaut", "büro"],
  ] as const) {
    it(`refuses ${description} BEFORE submitting`, async () => {
      const { el, onSubmit } = await mountDialog({ initialCwd: "/tmp" });
      nameInput(el).value = hostile;
      submit(el);
      expect(onSubmit).not.toHaveBeenCalled();
      // The message names the RULE, not only "invalid" (UX spec §10).
      expect(alertText(el)).toBe("Use only letters, digits, spaces, _ and -. tmux would change other characters.");
    });
  }

  it("refuses a name that is already taken, BEFORE submitting", async () => {
    const { el, onSubmit } = await mountDialog({
      initialCwd: "/tmp",
      existingSessions: ["deploy", "ab_64d3b4"],
    });
    nameInput(el).value = "deploy";
    submit(el);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(alertText(el)).toContain("deploy");
  });
});

describe("mountSessionDialog", () => {
  it("shows the initial value", async () => {
    const { el } = await mountDialog({ initialCwd: "/home/u/repo" });
    expect(cwdInput(el).value).toBe("/home/u/repo");
  });

  it("writes a choice in the tree into the field", async () => {
    // Session dialog spec 2026-12-06 §4: the tree is the second way to a
    // path, and the field stays the first.
    const { el } = await mountDialog({ initialCwd: "/home/u" });
    selectInTree(el, "/home/u/repo");
    expect(cwdInput(el).value).toBe("/home/u/repo");
  });

  it("opens the tree on the field value and with the caller's host ID", async () => {
    // The two values this file passes through, and both can be wrong without
    // a sign. A tree that opens on the home directory instead of the field
    // value (UX spec §7.6) looks usable; a settings ID passed through instead
    // of the RUNTIME ID (`main.ts`, the comment on the two ID spaces) shows
    // only on a real host, where the tree then reads no folder at all.
    const { calls } = await mountDialog({ initialCwd: "/home/u", hostId: "h7" });
    expect(calls.map((c) => c.path)).toEqual(["/", "/home", "/home/u"]);
    expect(calls.map((c) => c.hostId)).toEqual(["h7", "h7", "h7"]);
  });

  it("leaves the tree alone while the field is typed in", async () => {
    // A tree that tracked the field would cost an SSH round trip PER
    // CHARACTER. The field stays the way for everyone who knows the path; it
    // does not steer the tree.
    const { el, calls } = await mountDialog({ initialCwd: "/tmp" });
    const before = calls.length;

    cwdInput(el).value = "/home/u/repo";
    cwdInput(el).dispatchEvent(new Event("input", { bubbles: true }));
    await flush();

    expect(calls.slice(before)).toEqual([]);
  });

  it("clears the refusal when the tree replaces the path", async () => {
    // The second half of `onSelect`: the tree writes PAST the `input` event
    // (assigning `.value` fires none), so the field's own clearing on `input`
    // does not run here. Without that line the red refusal would stay above a
    // path the user has just replaced with a valid one.
    const { el } = await mountDialog({ initialCwd: "/home/u" });
    cwdInput(el).value = "repo/unterordner";
    submit(el);
    expect(alertText(el)).not.toBe("");

    selectInTree(el, "/home/u/repo");

    expect(alertText(el)).toBe("");
  });

  it("stops Enter on the hidden toggle", async () => {
    // The toggle stands IN the `<form>`, and a real browser turns `Enter` on
    // a form control into an implicit submission: Tab to "Show hidden
    // entries", `Enter` expecting to toggle, and the session is created.
    // jsdom does NOT model implicit submission, so a check for "has not
    // submitted" would be empty here. The check is on the guard that
    // prevents it (the handler sits in `directory-tree.ts`; the danger comes
    // from this embedding).
    const { el } = await mountDialog({ initialCwd: "/home/u" });
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });

    hiddenToggle(el).dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
  });

  it("lets Space through on the hidden toggle", async () => {
    // The other half of the same guard, and without it the first is
    // dangerous: ONLY `Enter` is stopped. `Space` is the one key that works a
    // checkbox at all. A guard without a key check (`if (disposed) return`)
    // would lock keyboard users out of the toggle, and the test above would
    // stay green.
    const { el } = await mountDialog({ initialCwd: "/home/u" });
    const event = new KeyboardEvent("keydown", {
      key: " ",
      bubbles: true,
      cancelable: true,
    });

    hiddenToggle(el).dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
  });

  it("keeps the focus in the field while the tree opens", async () => {
    // The other half of "the field stays the first way": it is not enough
    // that the typed value stays; the field has to stay typable too.
    // Meanwhile the tree expands itself and calls `applyRoving`, which CAN
    // focus a row. This case arises only because the tree stands next to a
    // text field; `directory-tree.test.ts` mounts it alone.
    //
    // In the app the focus starts in the name field (`focusName` after
    // `openDialog` in `main.ts`). This test puts it into the directory field,
    // where the user may be typing while the ancestor chain is still on its
    // way.
    const { el } = openDialog({ initialCwd: "/home/u" });
    cwdInput(el).focus();
    expect(document.activeElement).toBe(cwdInput(el));

    await flush();

    expect(document.activeElement).toBe(cwdInput(el));
  });

  it("passes a typed path through unchanged", async () => {
    // The field stays the first way to a path (session dialog spec
    // 2026-12-06 §4): the tree must not touch a typed path.
    const { el, onSubmit } = await mountDialog();
    cwdInput(el).value = "/srv/projekt";
    submit(el);
    // The second argument is the session name, not set here.
    expect(onSubmit).toHaveBeenCalledWith("/srv/projekt", null);
  });

  it("refuses a relative path", async () => {
    // The backend refuses a relative path too (`create_session_impl`), but
    // only after the dialog has closed, in the general error banner. The
    // dialog refuses it at the field, before anything is sent.
    const { el, onSubmit } = await mountDialog();
    cwdInput(el).value = "repo/unterordner";
    submit(el);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(el.querySelector("[role=alert]")?.textContent ?? "").not.toBe("");
  });

  // tmux reads a `;` at the end of the argument as a separator and starts the
  // session in another folder, with no error
  // (docs/messungen/messung-2026-11-16-tmux-cwd-semikolon.md). A `;`
  // elsewhere in the path is literal and stays allowed.
  it("refuses a folder that ends in ; and gives the reason at the field", async () => {
    const { el, onSubmit } = await mountDialog();
    cwdInput(el).value = "/srv/job;";
    submit(el);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(el.querySelector("[role=alert]")?.textContent).toBe(
      "The working directory must not end with a semicolon (;): tmux would drop it and start the session somewhere else. Pick another directory, or rename this one on the host.",
    );
    expect(cwdInput(el).getAttribute("aria-invalid")).toBe("true");

    cwdInput(el).value = "/srv/a;b";
    submit(el);
    expect(onSubmit).toHaveBeenCalledWith("/srv/a;b", null);
  });

  it("refuses a tilde", async () => {
    // `~` is expanded nowhere: arguments travel base64-encoded (spec
    // 2026-07-25 §8.2), so a tilde would arrive LITERALLY on the host, and
    // the backend refuses a path without a leading `/` anyway. There is NO
    // tilde rule of its own in the code: the refusal FOLLOWS from
    // `startsWith("/")` (no string starts with both), see
    // `isAcceptableRemotePath` in `session-dialog.ts`.
    const { el, onSubmit } = await mountDialog();
    cwdInput(el).value = "~/repo";
    submit(el);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("calls onCancel on the Cancel button without submitting the form", async () => {
    // Limited to `.session-dialog-actions`: the FIRST `type="button"` in the
    // dialog is a button of the tree, not "Cancel".
    const { el, onSubmit, onCancel } = await mountDialog();
    const cancelButton = Array.from(
      el.querySelectorAll<HTMLButtonElement>(".session-dialog-actions button"),
    ).find((b) => b.type === "button") as HTMLButtonElement;
    cancelButton.click();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("disposes of the tree with the dialog", async () => {
    // The tree's `dispose()` stops the requests a late answer would still
    // start (see its doc comment). The EMPTY start path is the longest way
    // there: at mount only `list_directories("")` is pending, and only its
    // answer starts the whole ancestor chain. With "/tmp" both requests would
    // already be out before the dispose, and the test would have no teeth.
    //
    // In `main.ts` EVERY way out of the dialog ("Cancel", Escape, the close
    // button in the head, a submit that passes the form's checks) leads
    // through `closeDialog()` and so through exactly this `dispose()`.
    const { handle, calls } = openDialog({ initialCwd: "" });
    handle.dispose();
    const before = calls.length;

    await flush();

    expect(calls.slice(before)).toEqual([]);
  });
});

function host(overrides: Partial<Host> = {}): Host {
  return {
    id: "h1",
    runtimeId: "r-h1",
    label: "alt",
    hostname: "10.0.0.1",
    user: "u",
    port: 22,
    keyPath: null,
    authKind: "agent",
    state: "connected",
    error: null,
    sessions: [],
    expanded: true,
    lastCwd: "/tmp",
    ...overrides,
  };
}

describe("editHost", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  // `editHost` calls `update_host` and nothing else, in every host state.
  // `host.id` is the `settings.toml` ID, under which the backend knows no
  // connection, so a disconnect from here could never work. Disconnecting is
  // the caller's job, where the runtime ID lives (`submitEdit` in `main.ts`
  // through `onDisconnectHost`, tested in `main.test.ts`).
  it("does NOT disconnect by itself, in any host state", async () => {
    for (const state of ["connected", "connecting", "disconnected", "failed"] as const) {
      const calls: string[] = [];
      invokeMock.mockReset();
      invokeMock.mockImplementation((cmd: string) => {
        calls.push(cmd);
        return Promise.resolve();
      });
      await editHost(host({ state }), {
        label: "neu",
        hostname: "10.0.0.2",
        user: "m",
        port: 22,
        auth: { kind: "agent" },
      });
      expect(calls).toEqual(["update_host"]);
    }
  });

  it("updates the existing ID once and returns the saved entry without secrets", async () => {
    const saved = { id: "h1", hostname: "10.0.0.2" };
    invokeMock.mockResolvedValue(saved);
    const result = await editHost(host({ id: "h1", state: "disconnected" }), {
      label: "neu",
      hostname: "10.0.0.2",
      user: "m",
      port: 2222,
      auth: { kind: "key", path: "C:\\Users\\U\\.ssh\\id_ed25519", passphrase: "x" },
    });
    expect(result).toBe(saved);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("update_host", {
      id: "h1",
      expected: { hostname: "10.0.0.1", port: 22, user: "u" },
      entry: {
        label: "neu",
        hostname: "10.0.0.2",
        user: "m",
        port: 2222,
        tmux_socket: null,
        history_limit: null,
        key_path: "C:\\Users\\U\\.ssh\\id_ed25519",
        auth_kind: "key",
      },
    });
  });

  it("passes tmux_socket and history_limit of the saved host through instead of resetting them", async () => {
    // A value set by hand in `settings.toml` has to survive an "Edit";
    // resetting it to the default would lose it without a word.
    invokeMock.mockResolvedValue(undefined);
    await editHost(
      host({ id: "h1", state: "disconnected", tmuxSocket: "custom-sock", historyLimit: 5000 }),
      {
        label: "neu",
        hostname: "10.0.0.2",
        user: "m",
        port: 22,
        auth: { kind: "agent" },
      },
    );
    expect(invokeMock).toHaveBeenCalledWith("update_host", {
      id: "h1",
      expected: { hostname: "10.0.0.1", port: 22, user: "u" },
      entry: {
        label: "neu",
        hostname: "10.0.0.2",
        user: "m",
        port: 22,
        tmux_socket: "custom-sock",
        history_limit: 5000,
        key_path: null,
        auth_kind: "agent",
      },
    });
  });
});

// UX spec §7.7: only hostname, user, port, auth method and key path concern
// the connection, not the name.
describe("changesConnection", () => {
  const saved = host({ hostname: "10.0.0.1", user: "u", port: 22, authKind: "key", keyPath: "C:/keys/a" });
  const same = {
    label: "alt",
    hostname: "10.0.0.1",
    user: "u",
    port: 22,
    auth: { kind: "key", path: "C:/keys/a", passphrase: "" },
  } as const;

  it("no when only the name changes, and not for a typed passphrase either", () => {
    expect(changesConnection(saved, { ...same, label: "Build VM" })).toBe(false);
    expect(changesConnection(saved, { ...same, auth: { kind: "key", path: "C:/keys/a", passphrase: "geheim" } })).toBe(false);
  });

  it("yes for hostname, user, port, auth method or key path", () => {
    expect(changesConnection(saved, { ...same, hostname: "10.0.0.2" })).toBe(true);
    expect(changesConnection(saved, { ...same, user: "root" })).toBe(true);
    expect(changesConnection(saved, { ...same, port: 2222 })).toBe(true);
    expect(changesConnection(saved, { ...same, auth: { kind: "agent" } })).toBe(true);
    expect(changesConnection(saved, { ...same, auth: { kind: "key", path: "C:/keys/b", passphrase: "" } })).toBe(true);
  });
});

// UX spec §7.7: a password or passphrase typed in the edit form carries
// exactly the one connection attempt after "Save"; an empty field is none.
describe("reconnectSecret", () => {
  const base = { label: "alt", hostname: "10.0.0.1", user: "u", port: 22 };

  it("returns a typed password or a typed passphrase", () => {
    expect(reconnectSecret({ ...base, auth: { kind: "password", password: "pw" } })).toEqual({ password: "pw" });
    expect(reconnectSecret({ ...base, auth: { kind: "key", path: "C:/keys/a", passphrase: "pp" } })).toEqual({
      passphrase: "pp",
    });
  });

  it("returns nothing for empty fields and for ssh-agent", () => {
    expect(reconnectSecret({ ...base, auth: { kind: "password", password: "" } })).toBeUndefined();
    expect(reconnectSecret({ ...base, auth: { kind: "key", path: "C:/keys/a", passphrase: "" } })).toBeUndefined();
    expect(reconnectSecret({ ...base, auth: { kind: "agent" } })).toBeUndefined();
  });
});

// --- The home directory as the start path ----------------------------
//
// `main.ts` passes an EMPTY `initialCwd` for a host whose last directory it
// does not know. To the tree and the remote script empty means "home
// directory", but the text field knows nothing of it, and the submit check
// needs a path with a leading `/`. Without the report of the resolved path,
// the tree would already show the right folder while "Create session" stayed
// blocked.
describe("mountSessionDialog: empty start path", () => {
  it("fills the resolved home directory into the field", async () => {
    const { el } = await mountDialog({ initialCwd: "" });
    expect(cwdInput(el).value).toBe(HOME);
  });

  it("then allows submitting without the user typing anything", async () => {
    const { el, onSubmit } = await mountDialog({ initialCwd: "" });
    submit(el);
    expect(onSubmit).toHaveBeenCalledWith(HOME, null);
  });

  it("does not overwrite input that came before the resolution", async () => {
    // The tree knows the home directory only after a round trip to the host.
    // A user who types in the meantime has decided, and a resolution that
    // arrives later must not wipe that away.
    const { el } = openDialog({ initialCwd: "" });
    const input = cwdInput(el);
    // HAS to be a path other than `HOME`, or the check tells nothing apart:
    // with the value the tree is about to report, the test would pass
    // without the guard too.
    input.value = "/home/u/repo";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    expect(input.value).toBe("/home/u/repo");
    expect(input.value).not.toBe(HOME);
  });

  /** Holds back the answer for the home directory until the test releases
   * it; every other request answers at once. */
  function holdHomeAnswer(): () => void {
    let answer: () => void = () => {};
    invokeMock.mockImplementation((cmd: string, params?: Record<string, unknown>) => {
      if (cmd !== "list_directories") return Promise.resolve(null);
      const path = params?.path as string;
      calls.push({ hostId: params?.hostId as string, path });
      if (path === "") {
        return new Promise((resolve) => {
          answer = () => resolve({ path: HOME, entries: FS[HOME] });
        });
      }
      return Promise.resolve({ path, entries: FS[path] ?? [] });
    });
    return () => answer();
  }

  // The root row is there before the tree knows the home directory. A user
  // who chooses from there has decided, as with typed input.
  it("does not overwrite a choice in the tree that came before the resolution", async () => {
    const answerHome = holdHomeAnswer();
    const { el } = openDialog({ initialCwd: "" });
    selectInTree(el, "/");
    await flush();
    selectInTree(el, "/tmp");
    expect(cwdInput(el).value).toBe("/tmp");

    answerHome();
    await flush();

    expect(cwdInput(el).value).toBe("/tmp");
    expect(cwdInput(el).value).not.toBe(HOME);
  });

  // Here the tree itself is the guard: `reveal` ends its start, and the
  // report of the home directory never comes.
  it("does not overwrite a choice in 'Recent' that came before the resolution", async () => {
    const answerHome = holdHomeAnswer();
    const { el } = openDialog({ initialCwd: "", recentDirs: ["/home/u/repo"] });
    el.querySelector<HTMLButtonElement>(".session-dialog-recent button")!.click();
    await flush();
    expect(cwdInput(el).value).toBe("/home/u/repo");

    answerHome();
    await flush();

    expect(cwdInput(el).value).toBe("/home/u/repo");
  });

  it("keeps a given start path in the field", async () => {
    // The field value IS the start path then: a report would at best have no
    // effect and at worst be a second writer on the same field.
    const { el } = await mountDialog({ initialCwd: "/home/u" });
    expect(cwdInput(el).value).toBe("/home/u");
  });
});

// --- UX spec §7.6: name suggestion, the list "Recent", focus -------------

function nameField(el: HTMLElement): HTMLInputElement {
  return el.querySelector("input[name=sessionName]") as HTMLInputElement;
}

/** Types a path into the field: every input fires an `input` event. */
function typePath(el: HTMLElement, value: string): void {
  cwdInput(el).value = value;
  cwdInput(el).dispatchEvent(new Event("input", { bubbles: true }));
}

describe("suggestSessionName", () => {
  it("starts from the folder name and turns characters outside the rule into '-'", () => {
    expect(suggestSessionName("/home/u/Projekt/agent bridge.v2", new Set())).toBe("agent bridge-v2");
    expect(suggestSessionName("/srv/my_app", new Set())).toBe("my_app");
  });

  it("adds -2, -3 when the name already exists on the host", () => {
    expect(suggestSessionName("/home/u/Projekt/agent bridge.v2", new Set(["agent bridge-v2"]))).toBe(
      "agent bridge-v2-2",
    );
    expect(suggestSessionName("/srv/app", new Set(["app", "app-2"]))).toBe("app-3");
  });

  it("returns nothing for the root and for a folder without an allowed character", () => {
    expect(suggestSessionName("/", new Set())).toBe("");
    expect(suggestSessionName("", new Set())).toBe("");
    expect(suggestSessionName("/srv/...", new Set())).toBe("");
  });

  it("merges runs of '-' and drops '-' and spaces at the edges", () => {
    expect(suggestSessionName("/srv/--my..app--", new Set())).toBe("my-app");
    expect(suggestSessionName("/srv/ (draft) ", new Set())).toBe("draft");
    // A trailing slash is not part of the folder name.
    expect(suggestSessionName("/home/u/repo/", new Set())).toBe("repo");
  });

  it("keeps to the limit of 40 characters, the suffix included", () => {
    const long = "a".repeat(50);
    expect(suggestSessionName(`/srv/${long}`, new Set())).toBe("a".repeat(40));
    expect(suggestSessionName(`/srv/${long}`, new Set(["a".repeat(40)]))).toBe(`${"a".repeat(38)}-2`);
    // If the shortened name ends in a space or '-', that is dropped, also
    // when only the suffix moves the cut there.
    expect(suggestSessionName(`/srv/${"x".repeat(39)} yy`, new Set())).toBe("x".repeat(39));
    const taken = new Set([`${"x".repeat(37)}-yy`]);
    expect(suggestSessionName(`/srv/${"x".repeat(37)}-yy`, taken)).toBe(`${"x".repeat(37)}-2`);
  });
});

describe("mountSessionDialog: name suggestion (UX spec §7.6)", () => {
  it("suggests nothing on opening: the directory has not changed yet", async () => {
    const { el } = await mountDialog({ initialCwd: "/home/u/repo" });
    expect(nameField(el).value).toBe("");
  });

  it("choosing a folder in the tree sets the suggestion", async () => {
    const { el, onSubmit } = await mountDialog({ initialCwd: "/home/u" });
    selectInTree(el, "/home/u/repo");
    expect(nameField(el).value).toBe("repo");
    submit(el);
    expect(onSubmit).toHaveBeenCalledWith("/home/u/repo", "repo");
  });

  it("a suggestion in the field follows the next directory, a typed one too", async () => {
    const { el } = await mountDialog({ initialCwd: "/home/u" });
    selectInTree(el, "/home/u/repo");
    typePath(el, "/srv/projekt");
    expect(nameField(el).value).toBe("projekt");
    // Every input counts; the folder name is the last component.
    typePath(el, "/srv/proj");
    expect(nameField(el).value).toBe("proj");
  });

  it("does not overwrite a name of the user's own", async () => {
    const { el, onSubmit } = await mountDialog({ initialCwd: "/home/u" });
    nameField(el).value = "deploy";
    selectInTree(el, "/home/u/repo");
    typePath(el, "/srv/projekt");
    expect(nameField(el).value).toBe("deploy");
    submit(el);
    expect(onSubmit).toHaveBeenCalledWith("/srv/projekt", "deploy");
  });

  it("fills a field the user has emptied again", async () => {
    const { el } = await mountDialog({ initialCwd: "/home/u" });
    nameField(el).value = "deploy";
    selectInTree(el, "/home/u/repo");
    nameField(el).value = "";
    typePath(el, "/srv/projekt");
    expect(nameField(el).value).toBe("projekt");
  });

  it("avoids the names the dialog knows on the host", async () => {
    const { el } = await mountDialog({ initialCwd: "/home/u", existingSessions: ["repo"] });
    selectInTree(el, "/home/u/repo");
    expect(nameField(el).value).toBe("repo-2");
  });

  // A new session is created on the app's own socket. A name that exists
  // only on tmux's default socket (`otherSessions`) is free there: the
  // suggestion avoids it, and typed it is accepted.
  it("avoids the default socket's names in the suggestion but does not refuse them typed", async () => {
    const { el, onSubmit } = await mountDialog({ initialCwd: "/home/u", existingSessions: ["api"], otherSessions: ["repo"] });
    selectInTree(el, "/home/u/repo");
    expect(nameField(el).value).toBe("repo-2");

    nameField(el).value = "repo";
    submit(el);

    expect(alertText(el)).toBe("");
    expect(onSubmit).toHaveBeenCalledWith("/home/u/repo", "repo");
  });

  it("empties a field holding an old suggestion when the new directory yields no name", async () => {
    const { el, onSubmit } = await mountDialog({ initialCwd: "/home/u" });
    selectInTree(el, "/home/u/repo");
    selectInTree(el, "/");
    expect(nameField(el).value).toBe("");
    submit(el);
    expect(onSubmit).toHaveBeenCalledWith("/", null);
  });
});

describe("mountSessionDialog: the list 'Recent' (UX spec §7.6)", () => {
  function recentRows(el: HTMLElement): HTMLButtonElement[] {
    return Array.from(el.querySelectorAll<HTMLButtonElement>(".session-dialog-recent button"));
  }

  it("shows at most five entries in the given order, between the field and the tree", async () => {
    const { el } = await mountDialog({ recentDirs: ["/a", "/b", "/c", "/d", "/e", "/f", "/g"] });
    expect(recentRows(el).map((row) => row.textContent)).toEqual(["/a", "/b", "/c", "/d", "/e"]);
    const list = el.querySelector(".session-dialog-recent")!;
    expect(list.textContent).toContain("Recent");
    expect(cwdInput(el).compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(list.compareDocumentPosition(el.querySelector(".dir-tree")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Inside the form: a click must not submit.
    expect(recentRows(el).every((row) => row.type === "button")).toBe(true);
  });

  it("is left out without last directories", async () => {
    const { el } = await mountDialog({ recentDirs: [] });
    expect(el.querySelector(".session-dialog-recent")).toBeNull();
  });

  it("a click chooses as in the tree: path, suggestion, and the tree opens there", async () => {
    const { el, calls, onSubmit } = await mountDialog({
      initialCwd: "/home/u",
      recentDirs: ["/srv/projekt", "/tmp"],
    });
    cwdInput(el).value = "repo/unterordner";
    submit(el);
    expect(alertText(el)).not.toBe("");
    const before = calls.length;

    recentRows(el)[0].click();
    await flush();

    expect(cwdInput(el).value).toBe("/srv/projekt");
    expect(nameField(el).value).toBe("projekt");
    expect(alertText(el)).toBe("");
    expect(calls.slice(before).map((c) => c.path)).toEqual(["/", "/srv", "/srv/projekt"]);
    expect(el.querySelector<HTMLElement>('.dir-tree-rows [tabindex="0"]')?.dataset.path).toBe("/srv/projekt");
    submit(el);
    expect(onSubmit).toHaveBeenCalledWith("/srv/projekt", "projekt");
  });

  it("a click leaves a name of the user's own in place", async () => {
    const { el } = await mountDialog({ recentDirs: ["/srv/projekt"] });
    nameField(el).value = "deploy";
    recentRows(el)[0].click();
    expect(nameField(el).value).toBe("deploy");
  });
});

describe("mountSessionDialog: focus (UX spec §7.6)", () => {
  it("focusName puts the focus into the name field", async () => {
    const { el, handle } = await mountDialog({ initialCwd: "/home/u" });
    handle.focusName();
    expect(document.activeElement).toBe(nameField(el));
  });
});

// UX spec §11: a field error marks exactly its field, with `aria-invalid` and
// `aria-describedby` pointing to the dialog's one message.
describe("mountSessionDialog: field errors (UX spec §11)", () => {
  function describedText(field: HTMLElement): string | undefined {
    const id = field.getAttribute("aria-describedby");
    return id ? (document.getElementById(id)?.textContent ?? undefined) : undefined;
  }

  it.each([
    ["an invalid character", { name: "log#H" }, "Use only letters, digits, spaces, _ and -. tmux would change other characters."],
    [
      "a name that is taken",
      { name: "deploy", existing: ["deploy"] },
      "A session named 'deploy' already exists on this host. Pick a different name, or open the existing session from the sidebar.",
    ],
  ] as const)("marks the name field for %s", async (_label, args, text) => {
    const { el } = await mountDialog({ initialCwd: "/tmp", existingSessions: "existing" in args ? [...args.existing] : [] });
    nameField(el).value = args.name;
    submit(el);

    expect(nameField(el).getAttribute("aria-invalid")).toBe("true");
    expect(describedText(nameField(el))).toBe(text);
    expect(cwdInput(el).hasAttribute("aria-invalid")).toBe(false);
  });

  it("marks the directory field for a relative path, and the next input removes the mark", async () => {
    const { el } = await mountDialog();
    cwdInput(el).value = "repo";
    submit(el);

    expect(cwdInput(el).getAttribute("aria-invalid")).toBe("true");
    expect(describedText(cwdInput(el))).toContain("must be an absolute path");
    expect(nameField(el).hasAttribute("aria-invalid")).toBe(false);

    cwdInput(el).value = "/srv";
    cwdInput(el).dispatchEvent(new Event("input", { bubbles: true }));

    expect(cwdInput(el).hasAttribute("aria-invalid")).toBe(false);
    expect(cwdInput(el).hasAttribute("aria-describedby")).toBe(false);
  });

  it("a new error removes the mark from the previous field", async () => {
    const { el } = await mountDialog();
    nameField(el).value = "log#H";
    submit(el);
    expect(nameField(el).getAttribute("aria-invalid")).toBe("true");

    nameField(el).value = "log";
    cwdInput(el).value = "repo";
    submit(el);

    expect(nameField(el).hasAttribute("aria-invalid")).toBe(false);
    expect(cwdInput(el).getAttribute("aria-invalid")).toBe("true");
  });

  // As with the directory field: a user who changes the name has decided,
  // and the refusal is moot at once, not only at the next submit.
  it("input in the name field clears its own error but not one of the directory field", async () => {
    const { el } = await mountDialog();
    nameField(el).value = "log#H";
    submit(el);
    expect(nameField(el).getAttribute("aria-invalid")).toBe("true");

    nameField(el).value = "log";
    nameField(el).dispatchEvent(new Event("input", { bubbles: true }));

    expect(nameField(el).hasAttribute("aria-invalid")).toBe(false);
    expect(nameField(el).hasAttribute("aria-describedby")).toBe(false);
    expect(alertText(el)).toBe("");

    cwdInput(el).value = "repo";
    submit(el);
    expect(cwdInput(el).getAttribute("aria-invalid")).toBe("true");
    nameField(el).value = "logs";
    nameField(el).dispatchEvent(new Event("input", { bubbles: true }));
    expect(cwdInput(el).getAttribute("aria-invalid")).toBe("true");
    expect(alertText(el)).not.toBe("");
  });
});

// The tree itself is covered in `directory-tree.test.ts`. Here is what
// arises only in the dialog: the mark follows the field, the created folder
// lands in the field, and nothing in the tree submits the form.
describe("mountSessionDialog: selection mark and New folder (session dialog spec 2026-12-06 §2, §10.1)", () => {
  function marked(el: HTMLElement): string[] {
    return Array.from(el.querySelectorAll<HTMLElement>('[data-path][aria-current="true"]')).map(
      (node) => node.dataset.path ?? "",
    );
  }

  function typeCwd(el: HTMLElement, value: string): void {
    cwdInput(el).value = value;
    cwdInput(el).dispatchEvent(new Event("input", { bubbles: true }));
  }

  function newFolderField(el: HTMLElement): HTMLInputElement {
    return el.querySelector('.dir-new input[type="text"]') as HTMLInputElement;
  }

  function typeFolder(el: HTMLElement, value: string): void {
    newFolderField(el).value = value;
    newFolderField(el).dispatchEvent(new Event("input", { bubbles: true }));
  }

  function enter(target: HTMLElement): KeyboardEvent {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  }

  /** The mock from above, plus `create_directory`: without `refusal` it
   * creates in its own file system, otherwise it refuses with this
   * `Err(String)`. */
  function withCreate(refusal?: string): Array<{ hostId: string; parent: string; name: string }> {
    const fs: Record<string, string[]> = Object.fromEntries(
      Object.entries(FS).map(([path, entries]) => [path, [...entries]]),
    );
    const creates: Array<{ hostId: string; parent: string; name: string }> = [];
    invokeMock.mockImplementation((cmd: string, params?: Record<string, unknown>) => {
      if (cmd === "create_directory") {
        const parent = params?.parent as string;
        const name = params?.name as string;
        creates.push({ hostId: params?.hostId as string, parent, name });
        if (refusal !== undefined) return Promise.reject(refusal);
        const path = parent === "/" ? `/${name}` : `${parent}/${name}`;
        fs[parent] = [...(fs[parent] ?? []), name].sort();
        fs[path] = [];
        return Promise.resolve({ path });
      }
      if (cmd !== "list_directories") return Promise.resolve(null);
      const path = params?.path as string;
      calls.push({ hostId: params?.hostId as string, path });
      const resolved = path === "" ? HOME : path;
      return Promise.resolve({ path: resolved, entries: fs[resolved] ?? [] });
    });
    return creates;
  }

  it("the mark stands on the folder in the field and follows typing, without a call to the host", async () => {
    const { el, calls } = await mountDialog({ initialCwd: "/home/u/repo" });
    expect(marked(el)).toEqual(["/home/u/repo"]);
    const before = calls.length;

    typeCwd(el, "/home/u");
    expect(marked(el)).toEqual(["/home/u"]);
    // Spaces at the edges and a trailing slash mean the same folder.
    typeCwd(el, "  /home/  ");
    expect(marked(el)).toEqual(["/home"]);
    // When the field holds something the tree does not show, no row carries
    // the mark: it would claim a folder the field does not name.
    typeCwd(el, "/home/u/rep");
    expect(marked(el)).toEqual([]);

    expect(calls.length).toBe(before);
  });

  it("a choice in the tree and in Recent sets the mark", async () => {
    const { el } = await mountDialog({ initialCwd: "/home/u/repo", recentDirs: ["/srv/projekt"] });
    selectInTree(el, "/tmp");
    expect(marked(el)).toEqual(["/tmp"]);
    (el.querySelector(".session-dialog-recent-row") as HTMLButtonElement).click();
    await flush();
    expect(marked(el)).toEqual(["/srv/projekt"]);
  });

  it("with an empty start path, the adopted home directory carries the mark", async () => {
    const { el } = await mountDialog({ initialCwd: "" });
    expect(cwdInput(el).value).toBe(HOME);
    expect(marked(el)).toEqual([HOME]);
  });

  it("typing before the resolution leaves no mark on the home directory", async () => {
    // The field keeps the input (see "empty start path" above); the tree
    // still opens on the home directory. The mark belongs to the field.
    const { el } = openDialog({ initialCwd: "" });
    typeCwd(el, "/tmp/neu");
    await flush();
    expect(cwdInput(el).value).toBe("/tmp/neu");
    expect(el.querySelector<HTMLElement>('.dir-tree-rows [tabindex="0"]')?.dataset.path).toBe(HOME);
    expect(marked(el)).toEqual([]);
  });

  it("after New folder the new folder is in the field, with a name suggestion", async () => {
    const creates = withCreate();
    const { el, onSubmit } = await mountDialog({ initialCwd: "/home/u/repo" });
    (el.querySelector(".dir-tree-new") as HTMLButtonElement).click();
    typeFolder(el, "shop-api");
    expect(enter(newFolderField(el)).defaultPrevented).toBe(true);
    await flush();

    expect(creates).toEqual([{ hostId: "h1", parent: "/home/u/repo", name: "shop-api" }]);
    expect(cwdInput(el).value).toBe("/home/u/repo/shop-api");
    expect(nameField(el).value).toBe("shop-api");
    expect(marked(el)).toEqual(["/home/u/repo/shop-api"]);
    expect(el.querySelector(".dir-new")).toBeNull();
    // The folder is created, not the session.
    expect(onSubmit).not.toHaveBeenCalled();

    submit(el);
    expect(onSubmit).toHaveBeenCalledWith("/home/u/repo/shop-api", "shop-api");
  });

  it("the new folder clears a refusal of the directory field", async () => {
    withCreate();
    const { el } = await mountDialog({ initialCwd: "/home/u/repo" });
    cwdInput(el).value = "relativ";
    submit(el);
    expect(alertText(el)).not.toBe("");

    (el.querySelector(".dir-tree-new") as HTMLButtonElement).click();
    typeFolder(el, "neu");
    enter(newFolderField(el));
    await flush();
    expect(cwdInput(el).value).toBe("/home/u/repo/neu");
    expect(alertText(el)).toBe("");
    expect(cwdInput(el).hasAttribute("aria-invalid")).toBe(false);
  });

  it("a refusal stands in the input row; the dialog keeps exactly one alert node, and it stays empty", async () => {
    withCreate("exists");
    const { el, onSubmit } = await mountDialog({ initialCwd: "/home/u/repo" });
    (el.querySelector(".dir-tree-new") as HTMLButtonElement).click();
    typeFolder(el, "repo2");
    enter(newFolderField(el));
    await flush();

    expect(el.querySelector(".dir-new-msg")?.textContent).toBe(
      "'repo2' already exists in /home/u/repo. Pick another name, or choose the existing folder.",
    );
    expect(el.querySelectorAll("[role=alert]")).toHaveLength(1);
    expect(alertText(el)).toBe("");
    // The field and the suggestion stay as they were.
    expect(cwdInput(el).value).toBe("/home/u/repo");
    expect(nameField(el).value).toBe("");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("no button of the tree submits the form", async () => {
    // jsdom submits on a click on a submit button, and a `<button>` without
    // a type is one.
    withCreate();
    const { el, onSubmit } = await mountDialog({ initialCwd: "/home/u/repo" });
    const submitted = vi.fn((event: Event) => event.preventDefault());
    (el.querySelector("form") as HTMLFormElement).addEventListener("submit", submitted);

    (el.querySelector(".dir-tree-home") as HTMLButtonElement).click();
    await flush();
    (el.querySelector(".dir-tree-new") as HTMLButtonElement).click();
    (el.querySelector(".dir-new-cancel") as HTMLButtonElement).click();
    (el.querySelector(".dir-tree-new") as HTMLButtonElement).click();
    typeFolder(el, "neu");
    (el.querySelector(".dir-new-create") as HTMLButtonElement).click();
    await flush();
    selectInTree(el, "/tmp");

    expect(submitted).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("the input row is not one of the fields the dialog checks or submits", async () => {
    // A half-typed folder name does not hold up "Create session".
    withCreate();
    const { el, onSubmit } = await mountDialog({ initialCwd: "/home/u/repo" });
    (el.querySelector(".dir-tree-new") as HTMLButtonElement).click();
    typeFolder(el, "a/b");
    submit(el);
    expect(onSubmit).toHaveBeenCalledWith("/home/u/repo", null);
  });
});
