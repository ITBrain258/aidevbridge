// The session dialog (UX spec §7.6, session dialog spec 2026-12-06): asks for
// the working directory on the host before EVERY new session, filled in with
// the one used last (`initialCwd`; empty means the home directory). Below the
// field stands a directory tree (`directory-tree.ts`): the field stays the
// first way to a path, and the tree is the second, for everyone who does not
// know what is on the host (session dialog spec 2026-12-06 §4). Between the
// two stands the list "Recent" with the last directories, and every choice of
// a directory suggests a session name from the folder name
// (`suggestSessionName`, UX spec §7.6).
//
// This file does NOT know where the initial value and the list come from, or
// where the used path is recorded: `mountSessionDialog` knows neither `Host`
// nor `AppState` nor the workspace, only `initialCwd`, `recentDirs` and
// `onSubmit`. Both are up to the caller (`main.ts`).
//
// The working directory has to be an absolute path: it reaches tmux on the
// host as the argument of `new-session -c`, and an absolute path can never
// start with `-` and be read as an option (spec 2026-07-25 §8.2). The backend
// refuses anything else before it contacts the host (`create_session_impl`
// in `commands.rs`), but by then the dialog has closed, and the message
// appears in the general error banner. This view refuses it at the field,
// before the value ever reaches the backend.
//
// A tilde is refused as well, but through NO rule of its own: arguments
// travel base64-encoded (spec 2026-07-25 §8.2), so `~` would arrive literally
// on the host, and the absolute check below already refuses it (no string
// starts with both `/` and `~`; see `isAcceptableRemotePath`). Unlike an
// `IdentityFile` in the SSH config, a LOCAL path that the app expands itself
// (`ssh/config_parser.rs`), a working directory lives on the REMOTE host and
// has to arrive absolute.
//
// This file also holds the helpers for "Edit" on a saved host (UX spec §7.7):
// `changesConnection`, `reconnectSecret` and `editHost`. They mount nothing:
// the "Edit…" item of the sidebar's host menu calls `onEditHost(hostId)`, and
// `main.ts` opens `mountHostForm` with the saved values and manages the form
// and the runtime connection. `editHost` only saves the new host values.

import { invoke } from "@tauri-apps/api/core";
import { mountDirectoryTree } from "./directory-tree";
import type { HostFormValue } from "./host-form";
import type { Host } from "../state/app-state";
import { RECENT_DIRS_LIMIT } from "../state/workspace";
import type { HostEntry } from "./types";
import { t } from "../i18n/t";
import { isAbsoluteRemotePath, isWindowsPath, segmentsOf } from "../state/remote-path";

export interface SessionDialogOptions {
  /** The host's RUNTIME ID (`Host.runtimeId`), NOT the ID stored in
   * `settings.toml`: `list_directories` and `create_directory` look the host
   * up in the same table as `create_session` and `open_terminal`
   * (`ready_host` in `commands.rs`). With the settings ID every request of
   * the tree would fail with "host not connected", and the tree would read
   * no folder at all. `main.ts` passes the value through and explains the
   * two ID spaces. */
  hostId: string;
  initialCwd: string;
  /** The session names KNOWN on this host, for the duplicate check in the
   * form. The caller names those of the app's own socket: the new session is
   * created there, and only there can its name be taken.
   *
   * Explicitly BEST EFFORT: the list is what the app knew when the dialog
   * opened, and another tmux client can create a session of the same name at
   * any time. It saves a round trip to the host in the common case; it does
   * not replace the host's own check. The binding check is the backend's,
   * which answers with the `duplicate` error kind. */
  existingSessions: string[];
  /** More names known on this host that do NOT count as taken: the sessions
   * on tmux's default socket. The suggestion avoids them too, so that it never
   * proposes two sidebar rows of the same name; typed, such a name stays
   * allowed. */
  otherSessions?: readonly string[];
  /** This host's last directories, newest first (UX spec §7.6). The dialog
   * shows at most five as the list "Recent" above the tree; with no entry,
   * the list is left out. */
  recentDirs: readonly string[];
  /** `name` is `null` when the user left the field empty (or typed only
   * spaces); the backend then creates `ab_<6 hex>`. */
  onSubmit: (cwd: string, name: string | null) => void;
  onCancel: () => void;
}

export interface SessionDialogHandle {
  /** Puts the focus into the name field (UX spec §7.6). Call it only after
   * `openDialog` has returned: the shell moves its own focus to the close
   * button AFTER `build`. */
  focusName(): void;
  dispose(): void;
}

/** The longest name suggestion, the suffix (`-2`, `-3` ...) included
 * (UX spec §7.6). Only the suggestion: neither this dialog nor the backend
 * limits a typed name. */
export const SESSION_NAME_SUGGESTION_MAX = 40;

/** The list "Recent" needs an ID for `aria-labelledby`, one per dialog. */
let recentLists = 0;

/** So does the message that a field with an error points to through
 * `aria-describedby` (UX spec §11). */
let errorMessages = 0;

function trimSuggestionEdges(value: string): string {
  return value.replace(/^[- ]+|[- ]+$/g, "");
}

/** The name suggestion for a session in `dir` (UX spec §7.6). It starts
 * from the folder name, the last component of the path. Every character
 * outside the rule of `isAcceptableSessionName` becomes `-`, runs of `-`
 * become one, and `-` and spaces at the edges are dropped, so a suggestion is
 * always a valid name or empty (for the root `/`). If `taken` already holds
 * it, `-2`, `-3` ... is added. At most `SESSION_NAME_SUGGESTION_MAX`
 * characters, the suffix included. */
export function suggestSessionName(dir: string, taken: ReadonlySet<string>): string {
  const segments = segmentsOf(dir);
  const folder = segments[segments.length - 1] ?? "";
  const base = trimSuggestionEdges(folder.replace(/[^A-Za-z0-9 _-]/g, "-").replace(/-+/g, "-"));
  if (base === "") return "";
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? "" : `-${n}`;
    // Cut first, then trim the edges again: the cut can fall on a space or a
    // `-`. This way the suffix always fits.
    const candidate = trimSuggestionEdges(base.slice(0, SESSION_NAME_SUGGESTION_MAX - suffix.length)) + suffix;
    if (!taken.has(candidate)) return candidate;
  }
}

/** An absolute path on the remote host (see the header comment): `/...` on
 * a POSIX host, `C:\...` or `\\server\share` on a Windows host; the host
 * refuses the kind it does not have. There is NO separate
 * `!value.startsWith("~")` clause: this condition already refuses a tilde. A
 * tilde clause could never refuse anything more, and dead code would make a
 * reader believe it guards a rule of its own. The refusal of `~/repo`
 * FOLLOWS from the demand for an absolute path. The test "refuses a tilde"
 * stays all the same: it keeps a promise the user sees, even with no line of
 * code of its own behind it. */
function isAcceptableRemotePath(value: string): boolean {
  return isAbsoluteRemotePath(value);
}

/** The same ALLOWLIST as `tmux::names::session_name_is_acceptable` in the
 * backend: `A-Z`, `a-z`, `0-9`, space, `_`, `-`.
 *
 * Written twice on purpose instead of fetched through a command: the rule
 * has to act at submit without a call to the backend. The reason for exactly
 * THESE characters is written once, in the backend, next to the measured
 * table. That both sides apply the same rule is therefore a promise of this
 * comment and of the tests, not of the type system.
 *
 * Why check here at all, when the backend checks anyway: the user should READ
 * the rule at the field while the dialog is open, not get a banner after it
 * has closed. */
function isAcceptableSessionName(value: string): boolean {
  return /^[A-Za-z0-9 _-]+$/.test(value);
}

export function mountSessionDialog(el: HTMLElement, opts: SessionDialogOptions): SessionDialogHandle {
  let disposed = false;
  el.replaceChildren();

  const root = document.createElement("div");
  root.className = "session-dialog-view";

  const form = document.createElement("form");

  // ABOVE the working directory: the name is what the user remembers, and the
  // directory is filled in already. Not `required`: empty means "make one up
  // for me".
  const nameLabel = document.createElement("label");
  nameLabel.textContent = t("sessionDialog.name.label");
  const nameInput = document.createElement("input");
  nameInput.name = "sessionName";
  nameInput.autocomplete = "off";
  nameInput.placeholder = t("sessionDialog.name.placeholder");
  nameLabel.appendChild(nameInput);
  form.appendChild(nameLabel);

  const cwdLabel = document.createElement("label");
  cwdLabel.textContent = t("sessionDialog.cwd.label");
  const cwdInput = document.createElement("input");
  cwdInput.name = "cwd";
  cwdInput.required = true;
  cwdInput.autocomplete = "off";
  cwdInput.value = opts.initialCwd;
  /** Has the user chosen the directory themselves, typed or picked in the
   * tree? Decides below whether the home directory, resolved late, may still
   * be filled in. Read in the tree's `onInitialPath`, set in its `onSelect`
   * and in the field's `input` handler. */
  let cwdEdited = false;
  cwdLabel.appendChild(cwdInput);
  form.appendChild(cwdLabel);

  // UX spec §7.6: the last directories as a compact list between the field
  // and the tree. With no entry it is left out entirely: a heading over
  // nothing would say nothing. Its rows are `type="button"`: a click chooses,
  // it does not submit.
  const recentDirs = opts.recentDirs.slice(0, RECENT_DIRS_LIMIT);
  if (recentDirs.length > 0) {
    const recent = document.createElement("div");
    recent.className = "session-dialog-recent";
    const caption = document.createElement("p");
    caption.className = "session-dialog-recent-label";
    caption.id = `session-dialog-recent-${++recentLists}`;
    caption.textContent = t("sessionDialog.recent.label");
    const list = document.createElement("ul");
    list.setAttribute("aria-labelledby", caption.id);
    for (const dir of recentDirs) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "ab-row session-dialog-recent-row";
      // A long path is cut off; the tooltip carries all of it.
      row.title = dir;
      const label = document.createElement("span");
      label.className = "row-label";
      label.textContent = dir;
      row.appendChild(label);
      row.addEventListener("click", () => {
        if (!disposed) chooseRecent(dir);
      });
      const item = document.createElement("li");
      item.appendChild(row);
      list.appendChild(item);
    }
    recent.append(caption, list);
    form.appendChild(recent);
  }

  // The tree stands INSIDE the form, right below the field (and the list
  // "Recent"). The tab order then runs name field -> directory field ->
  // recent directories -> the tree's four stops ("Home", "New folder", the
  // hidden toggle, the tree; see its header comment) -> "Cancel" -> "Create
  // session", without a single `tabindex` set here. Harmless for submitting:
  // its buttons are `type="button"`, and it stops `Enter` itself.
  const treeHost = document.createElement("div");
  form.appendChild(treeHost);

  const actions = document.createElement("div");
  actions.className = "session-dialog-actions";

  const cancelButton = document.createElement("button");
  // `type="button"`, NOT the default "submit": otherwise a click on "Cancel"
  // would fire the same `submit` event as "Create session".
  cancelButton.type = "button";
  cancelButton.className = "btn btn--secondary";
  cancelButton.textContent = t("sessionDialog.cancel");
  cancelButton.addEventListener("click", () => {
    if (!disposed) opts.onCancel();
  });
  actions.appendChild(cancelButton);

  const submitButton = document.createElement("button");
  submitButton.type = "submit";
  submitButton.className = "btn btn--primary";
  submitButton.textContent = t("sessionDialog.submit");
  actions.appendChild(submitButton);

  form.appendChild(actions);
  root.appendChild(form);

  // Exactly ONE [role=alert] node in the dialog (the same pattern as
  // `warningEl` in `host-form.ts`). The tree's message for "New folder" is a
  // `status` for that reason (session dialog spec 2026-12-06 §2.5):
  // `querySelector("[role=alert]")` returns the FIRST match, and a second
  // alert node would mislead every check that looks this one up.
  const errorEl = document.createElement("p");
  errorEl.setAttribute("role", "alert");
  errorEl.id = `session-dialog-error-${++errorMessages}`;
  root.appendChild(errorEl);

  el.appendChild(root);

  /** UX spec §11: a field error marks exactly its field, with `aria-invalid`
   * and `aria-describedby` pointing to the dialog's one message. */
  function showFieldError(field: HTMLInputElement, text: string): void {
    clearFieldError();
    errorEl.textContent = text;
    field.setAttribute("aria-invalid", "true");
    field.setAttribute("aria-describedby", errorEl.id);
  }

  /** Empties the message and removes the mark from both fields. */
  function clearFieldError(): void {
    errorEl.textContent = "";
    for (const field of [nameInput, cwdInput]) {
      field.removeAttribute("aria-invalid");
      field.removeAttribute("aria-describedby");
    }
  }

  // UX spec §7.6: every choice of a directory (tree, list "Recent", typed
  // path) puts the suggestion into the name field while it is empty or still
  // holds the last suggestion. Opening the dialog chooses nothing: a user who
  // submits right away gets a generated name. "Taken" means what the dialog
  // knows: the list of the duplicate check at submit, plus the names of the
  // default socket (`otherSessions`).
  const taken = new Set([...opts.existingSessions, ...(opts.otherSessions ?? [])]);
  let lastSuggestion = "";
  function suggestFor(dir: string): void {
    if (nameInput.value !== "" && nameInput.value !== lastSuggestion) return;
    lastSuggestion = suggestSessionName(dir, taken);
    nameInput.value = lastSuggestion;
  }

  /** A click in "Recent" chooses like a click in the tree, and the tree
   * opens there. */
  function chooseRecent(dir: string): void {
    cwdInput.value = dir;
    // By hand, as in `onSelect` below: setting `.value` fires no `input`.
    clearFieldError();
    suggestFor(dir);
    tree.reveal(dir);
  }

  const tree = mountDirectoryTree(treeHost, {
    hostId: opts.hostId,
    // The FIELD VALUE is the start path: the tree opens expanded on its
    // ancestor chain (UX spec §7.6). It is read here exactly ONCE, at mount,
    // on purpose; see the `input` handler below.
    initialPath: cwdInput.value,
    // The tree resolves an EMPTY start path to the home directory and
    // reports it here. Without this the field would stay empty while the tree
    // already shows the right folder, and the submit check
    // (`isAcceptableRemotePath`) would block "Create session".
    //
    // Adopted CONDITIONALLY, unlike `onSelect`: the report arrives only
    // after a round trip to the host. A user who typed or chose in the tree in
    // the meantime has decided, and wiping that choice away would be the
    // worse surprise, all the more for a directory on another machine. A
    // choice in "Recent" needs no guard: `reveal` ends the tree's start, and
    // the report then never comes.
    onInitialPath: (path) => {
      if (cwdEdited) return;
      cwdInput.value = path;
      clearFieldError();
      // The tree does not know whether its path reached the field; only
      // this call puts the selection mark on the home directory's row.
      tree.mark(path);
    },
    onSelect: (path) => {
      // The root row is there before the answer arrives; a click there (and
      // further down from there) is a choice, like typing in the field.
      cwdEdited = true;
      cwdInput.value = path;
      // Done by hand, because assigning `.value` fires NO `input` event:
      // without this line an earlier refusal would stay, though the value has
      // just changed.
      clearFieldError();
      suggestFor(path);
    },
    // No `disposed` guard of its own on `onSelect`: `dispose()` below
    // disposes of the tree, and the tree calls no callback after that. It
    // removes its handlers and empties its container, and its asynchronous
    // paths check `disposed`.
  });

  // Changing the value clears an earlier refusal: the same rule as
  // `clearDuplicateWarning` in `host-form.ts`, here for a hard refusal instead
  // of a warning.
  //
  // The tree does NOT follow: if it tracked the field, every character would
  // cost an SSH round trip (session dialog spec 2026-12-06 §4). It is not a
  // display of the field value but a second way to one. Only its selection
  // mark follows (`mark`, no call to the host;
  // session dialog spec 2026-12-06 §10.1, item 1): it stands on the row whose
  // path is in the field, and on none while something else is there.
  cwdInput.addEventListener("input", () => {
    // Remembers that the user chose themselves, for `onInitialPath` above.
    // Never reset, on purpose: typed once is typed, even if the field is
    // empty again afterwards.
    cwdEdited = true;
    clearFieldError();
    tree.mark(cwdInput.value.trim());
    // Every input is a choice; the folder name is the last component.
    suggestFor(cwdInput.value.trim());
  });

  // The same rule for the name field: a user who changes the name has
  // answered its refusal, so the input clears it. An error of the directory
  // field stays: it concerns another field.
  nameInput.addEventListener("input", () => {
    if (nameInput.getAttribute("aria-invalid") === "true") clearFieldError();
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (disposed) return;

    // Trimmed BEFORE any check, and empty means "no name": the backend trims
    // the same way, and `list_session_names` drops empty lines, so a name of
    // only spaces would vanish from the list entirely.
    const typedName = nameInput.value.trim();
    if (typedName !== "" && !isAcceptableSessionName(typedName)) {
      showFieldError(nameInput, t("sessionDialog.error.nameChars"));
      return;
    }
    if (typedName.startsWith("-") && isWindowsPath(cwdInput.value.trim())) {
      showFieldError(nameInput, t("sessionDialog.error.windowsName"));
      return;
    }
    if (typedName !== "" && opts.existingSessions.includes(typedName)) {
      showFieldError(nameInput, t("sessionDialog.error.nameTaken", { name: typedName }));
      return;
    }

    const value = cwdInput.value.trim();
    if (!isAcceptableRemotePath(value)) {
      showFieldError(cwdInput, t("sessionDialog.error.absolute"));
      return;
    }
    // tmux reads an argument that ends in `;` as a separator and starts the
    // session in another folder without a word
    // (docs/messungen/messung-2026-11-16-tmux-cwd-semikolon.md). The backend
    // refuses the same case (`start_directory_ends_in_separator`); here the
    // message stands at the field instead of in the general error banner.
    if (value.endsWith(";")) {
      showFieldError(cwdInput, t("sessionDialog.error.endsInSemicolon"));
      return;
    }

    opts.onSubmit(value, typedName === "" ? null : typedName);
  });

  return {
    focusName() {
      nameInput.focus();
    },
    dispose() {
      disposed = true;
      // The CALL is required, on every way out of the dialog: the tree's
      // `dispose()` sets the lock behind which a late `list_directories`
      // answer starts no further requests. `el.replaceChildren()` alone only
      // detaches the DOM and would let the ancestor chain run on (doc comment
      // of `DirectoryTreeHandle.dispose`; the test "disposes of the tree with
      // the dialog" counts the requests).
      //
      // The ORDER of the two lines, on the other hand, has no effect, and no
      // test holds it: `tree.dispose()` empties `treeHost`, which does not
      // care whether an ancestor was emptied already. It comes first because
      // it is the only one of the two with consequences, not because the
      // other order would break anything.
      //
      // That every way out really ends here is up to the caller: the shell's
      // `closeDialog()` (`dialog.ts`) calls `dispose()` of the content, and in
      // `main.ts` "Cancel", Escape, the close button in the head and a submit
      // that passes the form's checks all lead there. This file does NOT close
      // itself (see `onCancel`).
      tree.dispose();
      el.replaceChildren();
    },
  };
}

/** Does the edit change how the app reaches the host (UX spec §7.7)?
 * Hostname, user, port, auth method or key path; not the name, and not a
 * typed password or passphrase either (neither is ever saved). Only then does
 * `main.ts`, after a successful save, disconnect a host that wants a
 * connection and connect it again. */
export function changesConnection(host: Host, values: HostFormValue): boolean {
  const keyPath = values.auth.kind === "key" ? values.auth.path : null;
  return (
    values.hostname !== host.hostname ||
    values.user !== host.user ||
    values.port !== host.port ||
    values.auth.kind !== host.authKind ||
    keyPath !== host.keyPath
  );
}

/** The secret typed in the edit form, a password or a passphrase (an empty
 * field is none), for exactly the one connection attempt after "Save"
 * (UX spec §7.7). It is never saved; `main.ts` only passes it to that
 * attempt. */
export function reconnectSecret(values: HostFormValue): { password?: string; passphrase?: string } | undefined {
  if (values.auth.kind === "password" && values.auth.password !== "") return { password: values.auth.password };
  if (values.auth.kind === "key" && values.auth.passphrase !== "") return { passphrase: values.auth.passphrase };
  return undefined;
}

/** Saves an edit with a single command (`update_host`) and keeps the
 * `settings.toml` ID. The caller fills the form with the saved name and auth
 * method and leaves this host out of the duplicate check; it also decides
 * whether the runtime connection is closed and made again after a successful
 * save (`changesConnection`, UX spec §7.7). The host's own socket and history
 * values stay as they are, the auth method is the one chosen in the form, and
 * passwords and passphrases never reach the save command. */
export async function editHost(host: Host, newValues: HostFormValue): Promise<HostEntry> {
  return invoke<HostEntry>("update_host", {
    id: host.id,
    expected: { hostname: host.hostname, port: host.port, user: host.user },
    entry: {
      label: newValues.label,
      hostname: newValues.hostname,
      user: newValues.user,
      port: newValues.port,
      tmux_socket: host.tmuxSocket ?? null,
      history_limit: host.historyLimit ?? null,
      key_path: newValues.auth.kind === "key" ? newValues.auth.path : null,
      auth_kind: newValues.auth.kind,
      ...(newValues.showDefaultSocket === undefined ? {} : { show_default_socket: newValues.showDefaultSocket }),
    },
  });
}
