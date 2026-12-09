// The host form with ONE authentication menu (the keys found, `ssh-agent`,
// `Password` and `Choose file…`) instead of three fields for key path,
// passphrase and password.
//
// Why: `resolve_auth_method` (commands.rs) gives a key path SILENT precedence
// over a password, and with neither it signs in with ssh-agent, a service
// that Windows 11 ships DISABLED. With three fields on screen at once, that
// rule is invisible to the user, and a host saved that way may never connect.
// `resolve_auth_method` stays the fallback in case several fields do arrive.
//
// `initial.auth` is the preselection a caller passes in: the stored
// authentication of a saved host (`storedAuthChoice`, for the edit form in
// `main.ts` and the control repair in `sidebar.ts`), or the `IdentityFile` of
// a suggestion from the SSH config, which `first-run.ts` passes as `{kind:
// "key", path: identity_file, passphrase: ""}`. `applyPreselection()` below
// gives it precedence over the detection order. This file does NOT read
// `SshConfigHost.identity_file` from `suggest_hosts` itself.

import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { t } from "../i18n/t";
import { isAndroid, isMacOS } from "../platform";

export type AuthChoice =
  | { kind: "key"; path: string; passphrase: string }
  | { kind: "agent" }
  | { kind: "password"; password: string };

/** The stored authentication of a host as the form's preselection, without
 * passphrase or password. A key host without a path falls back to ssh-agent.
 * The `switch` without a `default` makes `tsc` report a new authentication
 * kind that has no branch. The parameter type is structural so that this view
 * does not import from `state/`. */
export function storedAuthChoice(stored: { authKind: "key" | "agent" | "password"; keyPath: string | null }): AuthChoice {
  switch (stored.authKind) {
    case "key":
      return stored.keyPath ? { kind: "key", path: stored.keyPath, passphrase: "" } : { kind: "agent" };
    case "password":
      return { kind: "password", password: "" };
    case "agent":
      return { kind: "agent" };
  }
}

export interface HostFormValue {
  label: string;
  hostname: string;
  user: string;
  port: number;
  auth: AuthChoice;
  /** The "Show tmux sessions" switch (standard socket spec 2026-10-25 §10,
   * decision 1). The control repair does not show it and leaves the field
   * out. */
  showDefaultSocket?: boolean;
}

/** Matches `ssh::keys::SshKeyDto` (`serde::Serialize`). `list_ssh_keys`
 * returns the list already sorted: ed25519, ecdsa, rsa, then other types, and
 * by file name within a type. This view does NOT sort again: a second sort
 * here could drift from the Rust side. */
interface SshKeyDto {
  path: string;
  file_name: string;
  key_type: string;
  comment: string;
}

export interface HostFormOptions {
  /** `control-repair`: reuse the authentication controls without editable
   * endpoint metadata. `edit`: a saved host is edited; the submit button
   * says "Save" (UX spec §7.7). Without a mode the form adds a host. */
  mode?: "control-repair" | "edit";
  /** The menu for Android (Android spec 2026-10-27 §5.3): no ssh-agent, a
   * "Generate new key…" entry, and a "Choose file…" that copies the chosen
   * file into the app. Without a value, `isAndroid()` decides. */
  android?: boolean;
  initial?: Partial<HostFormValue>;
  existing: { hostname: string; user: string; port: number }[];
  onSubmit: (value: HostFormValue) => void;
}

export interface HostFormHandle {
  dispose(): void;
  /** The caller (`first-run.ts`) disables the submit button with this while
   * a connect runs, so the button looks unavailable and a second submit does
   * not reach `opts.onSubmit`. A second guard: `connectInFlight` in
   * `first-run.ts` already stops a second connect before the first `await`. */
  setSubmitDisabled(disabled: boolean): void;
}

/** Counter for the ids of the nodes `aria-describedby` points to: each form
 * gets its own, because several can be mounted at once (a control repair
 * form in a host's notice in the sidebar, next to the form of the first run
 * or of a dialog). */
let hostForms = 0;

const KEY_VALUE_PREFIX = "key:";
const AGENT_VALUE = "agent";
const PASSWORD_VALUE = "password";
const CHOOSE_FILE_VALUE = "choose-file";
/** Android only (Android spec 2026-10-27 §5.3). */
const GENERATE_VALUE = "generate-key";
/** Not an entry but the absence of a choice; see `ensurePlaceholderOption`. */
const PLACEHOLDER_VALUE = "";

function authChoiceToValue(auth: AuthChoice): string {
  switch (auth.kind) {
    case "key":
      return `${KEY_VALUE_PREFIX}${auth.path}`;
    case "agent":
      return AGENT_VALUE;
    case "password":
      return PASSWORD_VALUE;
  }
}

/** The last path segment, split at `\` AND `/`. Windows paths in this app use
 * `\`, but neither `list_ssh_keys` nor the native file dialog promises that
 * (the dialog returns what the operating system returns). */
function baseName(path: string): string {
  const normalised = path.replace(/\\/g, "/");
  const segments = normalised.split("/");
  return segments[segments.length - 1] || path;
}

/** `first-run.ts` needs the same triple check (hostname, user, port) a second
 * time, for the direct connect of a suggestion that has a `user`.
 * `mountHostForm`'s own `isDuplicate` below closes over `opts.existing` and
 * cannot be exported; this module-level version takes the list as a parameter
 * and serves both. */
export function matchesExistingHost(
  entry: { hostname: string; user: string; port: number },
  existing: { hostname: string; user: string; port: number }[],
): boolean {
  return existing.some(
    (candidate) =>
      candidate.hostname === entry.hostname && candidate.user === entry.user && candidate.port === entry.port,
  );
}

export function mountHostForm(el: HTMLElement, opts: HostFormOptions): HostFormHandle {
  let disposed = false;
  el.replaceChildren();

  const root = document.createElement("div");
  root.className = "host-form-view";

  // The number of this form, for the `id` of the nodes `aria-describedby`
  // points to.
  const formNumber = ++hostForms;

  const form = document.createElement("form");

  // UX spec §7.7: the display name, optional and at the top, when adding and
  // when editing. An empty field makes the hostname the label, so the
  // hostname is the placeholder. `name="label"` like the field in
  // `HostFormValue`; a field named "name" would shadow `form.name`.
  const nameLabel = document.createElement("label");
  nameLabel.textContent = t("hostForm.name.label");
  const nameInput = document.createElement("input");
  nameInput.name = "label";
  nameInput.autocomplete = "off";
  // A label that only repeats the hostname is no name of its own: the field
  // stays empty and the placeholder shows the hostname. Otherwise the hostname
  // would show twice, and a changed hostname would leave the old one behind as
  // the name.
  const initialLabel = opts.initial?.label ?? "";
  nameInput.value = initialLabel === (opts.initial?.hostname ?? "") ? "" : initialLabel;
  nameLabel.appendChild(nameInput);
  form.appendChild(nameLabel);

  const hostnameLabel = document.createElement("label");
  hostnameLabel.textContent = t("connect.hostname.label");
  const hostnameInput = document.createElement("input");
  hostnameInput.name = "hostname";
  hostnameInput.required = true;
  hostnameInput.autocomplete = "off";
  // First-run spec 2026-11-15 §5.2: an example in the empty field, here and
  // in the user field.
  hostnameInput.placeholder = t("connect.hostname.placeholder");
  hostnameInput.value = opts.initial?.hostname ?? "";
  hostnameLabel.appendChild(hostnameInput);
  form.appendChild(hostnameLabel);

  function syncNamePlaceholder(): void {
    nameInput.placeholder = hostnameInput.value.trim();
  }
  syncNamePlaceholder();
  hostnameInput.addEventListener("input", syncNamePlaceholder);

  const userLabel = document.createElement("label");
  userLabel.textContent = t("connect.user.label");
  const userInput = document.createElement("input");
  userInput.name = "user";
  userInput.required = true;
  userInput.autocomplete = "off";
  userInput.placeholder = t("connect.user.placeholder");
  userInput.value = opts.initial?.user ?? "";
  userLabel.appendChild(userInput);
  form.appendChild(userLabel);

  const portLabel = document.createElement("label");
  portLabel.textContent = t("connect.port.label");
  const portInput = document.createElement("input");
  portInput.name = "port";
  portInput.type = "number";
  portInput.min = "1";
  portInput.max = "65535";
  portInput.required = true;
  portInput.value = String(opts.initial?.port ?? 22);
  portLabel.appendChild(portInput);
  form.appendChild(portLabel);
  if (opts.mode === "control-repair") {
    for (const label of [nameLabel, hostnameLabel, userLabel, portLabel]) label.hidden = true;
    for (const input of [nameInput, hostnameInput, userInput, portInput]) input.disabled = true;
  }

  // Read once into a local: it narrows reliably on `.kind` and reads more
  // easily than a repeated `opts.initial?.auth` chain.
  const initialAuth = opts.initial?.auth;

  // --- Authentication menu ---
  const authLabel = document.createElement("label");
  authLabel.textContent = t("hostForm.auth.label");
  const authSelect = document.createElement("select");
  authSelect.name = "auth";
  authLabel.appendChild(authSelect);
  form.appendChild(authLabel);

  const android = opts.android ?? isAndroid();

  const authHint = document.createElement("p");
  authHint.className = "host-form-hint";
  /** The hint below the menu. On the desktop it says where the list of keys
   * comes from or, when `list_ssh_keys` found none, that there are none and
   * what to do instead (first-run spec 2026-11-15 §5.3). Until the answer
   * arrives, the "Found in …" sentence shows: most computers have keys, and a
   * sentence that first says "none" and then changes would be the worse
   * default. On Android it always names the keys stored in the app. */
  function showAuthHint(keysFound: boolean): void {
    if (android) authHint.textContent = t("hostForm.auth.keyHintAndroid");
    else if (!keysFound) {
      authHint.textContent = t("hostForm.auth.keyHintNone", { dir: isMacOS() ? "~/.ssh" : "%USERPROFILE%\\.ssh" });
    } else authHint.textContent = t(isMacOS() ? "hostForm.auth.keyHintMac" : "hostForm.auth.keyHint");
  }
  showAuthHint(true);
  form.appendChild(authHint);

  // Disabled placeholder: inserted ONLY when `applyPreselection()` below has no
  // sensible preselection (see there). Not in the DOM from the start, so that
  // the usual case (keys found, or an `initial.auth`) shows no extra entry
  // that is never chosen.
  const placeholderOption = document.createElement("option");
  placeholderOption.value = PLACEHOLDER_VALUE;
  placeholderOption.disabled = true;
  placeholderOption.textContent = t("hostForm.auth.placeholder");

  // The fixed entries are there at once, however long `list_ssh_keys` takes.
  // The keys found are inserted later, BEFORE `separatorOption` (see
  // `addKeyOption` and `findOrAddKeyOption`).
  const separatorOption = document.createElement("option");
  separatorOption.disabled = true;
  separatorOption.textContent = "──────────";

  const agentOption = document.createElement("option");
  agentOption.value = AGENT_VALUE;
  agentOption.textContent = t("hostForm.auth.agent");

  const passwordOption = document.createElement("option");
  passwordOption.value = PASSWORD_VALUE;
  passwordOption.textContent = t("hostForm.auth.password");

  const chooseFileOption = document.createElement("option");
  chooseFileOption.value = CHOOSE_FILE_VALUE;
  chooseFileOption.textContent = t("hostForm.auth.chooseFile");

  // Android (Android spec 2026-10-27 §5.3): no ssh-agent there, but a key the
  // app generates itself.
  const generateOption = document.createElement("option");
  generateOption.value = GENERATE_VALUE;
  generateOption.textContent = t("hostForm.auth.generate");

  if (android) {
    authSelect.append(separatorOption, passwordOption, chooseFileOption, generateOption);
  } else {
    authSelect.append(separatorOption, agentOption, passwordOption, chooseFileOption);
  }

  // The public key of a key just generated, to copy into `authorized_keys` on
  // the host. Read-only but selectable, in case the clipboard is not
  // available.
  const publicKeyBox = document.createElement("div");
  publicKeyBox.className = "host-form-public-key";
  publicKeyBox.hidden = true;
  const publicKeyLabel = document.createElement("label");
  publicKeyLabel.textContent = t("hostForm.publicKey.label");
  const publicKeyText = document.createElement("textarea");
  publicKeyText.readOnly = true;
  publicKeyText.rows = 3;
  publicKeyText.spellcheck = false;
  publicKeyLabel.appendChild(publicKeyText);
  const copyPublicKey = document.createElement("button");
  copyPublicKey.type = "button";
  copyPublicKey.className = "btn btn--secondary";
  copyPublicKey.textContent = t("hostForm.publicKey.copy");
  copyPublicKey.addEventListener("click", () => {
    publicKeyText.select();
    void navigator.clipboard
      ?.writeText(publicKeyText.value)
      .then(() => {
        if (!disposed) copyPublicKey.textContent = t("hostForm.publicKey.copied");
      })
      .catch(() => {});
  });
  publicKeyBox.append(publicKeyLabel, copyPublicKey);
  // Android only: the desktop does not generate keys, so its form stays
  // without the box.
  if (android) form.appendChild(publicKeyBox);

  // The passphrase and password fields are inserted and removed as needed,
  // never disabled: Tab skips a disabled field, but a screen reader's browse
  // mode still reads it out as noise (design system spec 2026-07-27 §8.6).
  const passphraseLabel = document.createElement("label");
  passphraseLabel.textContent = t("hostForm.passphrase.label");
  const passphraseInput = document.createElement("input");
  passphraseInput.name = "passphrase";
  passphraseInput.type = "password";
  passphraseInput.autocomplete = "off";
  if (initialAuth?.kind === "key") passphraseInput.value = initialAuth.passphrase;
  passphraseLabel.appendChild(passphraseInput);

  const passwordLabel = document.createElement("label");
  passwordLabel.textContent = t("hostForm.auth.password");
  const passwordInput = document.createElement("input");
  passwordInput.name = "password";
  passwordInput.type = "password";
  passwordInput.autocomplete = "off";
  if (initialAuth?.kind === "password") passwordInput.value = initialAuth.password;
  passwordLabel.appendChild(passwordInput);

  const submitButton = document.createElement("button");
  submitButton.type = "submit";
  submitButton.className = "btn btn--primary";
  submitButton.textContent = t(
    opts.mode === "control-repair" ? "control.repairSubmit" : opts.mode === "edit" ? "hostForm.save" : "connect.submit",
  );

  // Whether the app shows the sessions on tmux's default socket of this host
  // (standard socket spec 2026-10-25 §10, decision 1). On by default, also for
  // existing hosts.
  const showDefaultLabel = document.createElement("label");
  showDefaultLabel.className = "host-form-check";
  const showDefaultBox = document.createElement("input");
  showDefaultBox.type = "checkbox";
  showDefaultBox.name = "showDefaultSocket";
  showDefaultBox.checked = opts.initial?.showDefaultSocket !== false;
  showDefaultLabel.append(showDefaultBox, document.createTextNode(t("hostForm.showDefaultSocket")));
  // First-run spec 2026-11-15 §5.4: which sessions the switch means. The
  // sidebar calls the group "tmux sessions"; someone who sees the app for the
  // first time does not know the group yet.
  const showDefaultHint = document.createElement("p");
  showDefaultHint.className = "host-form-hint";
  showDefaultHint.id = `host-form-default-hint-${formNumber}`;
  showDefaultHint.textContent = t("hostForm.showDefaultSocket.hint");
  showDefaultBox.setAttribute("aria-describedby", showDefaultHint.id);
  if (opts.mode !== "control-repair") form.append(showDefaultLabel, showDefaultHint);

  // An actions container of its own, aligned right, instead of a direct child
  // of the form: the form is a column flex box, and a button directly in it
  // would take the full width. The same kind of container as
  // `.host-key-prompt-actions` and `.session-dialog-actions`; one rule in
  // styles.css styles all three.
  const actions = document.createElement("div");
  actions.className = "host-form-actions";
  actions.appendChild(submitButton);
  form.appendChild(actions);
  // The fields of the authentication method go before the switch (in the
  // control repair, before the actions).
  const fieldsEnd = opts.mode === "control-repair" ? actions : showDefaultLabel;

  root.appendChild(form);

  // Exactly ONE [role=alert] node in the subtree: the form's one message, which
  // is the duplicate warning, a missing authentication method, or a failed key
  // import or generation. A second alert node (for a failed `list_ssh_keys`,
  // say) would mislead `el.querySelector("[role=alert]")` in the tests, which
  // returns the FIRST match.
  const warningEl = document.createElement("p");
  warningEl.setAttribute("role", "alert");
  warningEl.id = `host-form-warning-${formNumber}`;
  root.appendChild(warningEl);

  el.appendChild(root);

  /** UX spec §11: a field error of this form, no authentication method
   * chosen. The menu carries it for assistive technology (`aria-invalid`) and
   * points to the message. The duplicate warning in the same node is no field
   * error: a second submit goes through. */
  function showAuthRequired(): void {
    warningEl.textContent = t("hostForm.auth.required");
    authSelect.setAttribute("aria-invalid", "true");
    authSelect.setAttribute("aria-describedby", warningEl.id);
  }

  /** The other field error, only in the control repair: Password chosen and
   * the field empty. The same mechanics as `showAuthRequired`, on the
   * password field. */
  function showPasswordRequired(): void {
    warningEl.textContent = t("control.passwordRequired");
    passwordInput.setAttribute("aria-invalid", "true");
    passwordInput.setAttribute("aria-describedby", warningEl.id);
  }

  /** Does the message say that generating or importing a key failed? That
   * holds only until the next choice in the menu (`clearAuthRequired`). */
  let keyFailureShown = false;

  function clearWarning(): void {
    keyFailureShown = false;
    warningEl.textContent = "";
    authSelect.removeAttribute("aria-invalid");
    authSelect.removeAttribute("aria-describedby");
    passwordInput.removeAttribute("aria-invalid");
    passwordInput.removeAttribute("aria-describedby");
  }

  function updateVisibleFields(value: string): void {
    const isKey = value.startsWith(KEY_VALUE_PREFIX);
    const isPassword = value === PASSWORD_VALUE;

    // `insertBefore(..., fieldsEnd)`: the switch, or in the control repair the
    // actions container. Not `submitButton`: it sits inside that container,
    // not directly in the form, so it is no valid reference node of `form`.
    if (isKey) {
      if (!passphraseLabel.isConnected) form.insertBefore(passphraseLabel, fieldsEnd);
    } else {
      passphraseLabel.remove();
    }

    if (isPassword) {
      if (!passwordLabel.isConnected) form.insertBefore(passwordLabel, fieldsEnd);
    } else {
      passwordLabel.remove();
    }
  }

  function describeKeyOption(option: HTMLOptionElement, key: SshKeyDto): void {
    option.title = key.path;
    option.textContent = key.comment
      ? `${key.file_name} — ${key.key_type} · ${key.comment}`
      : `${key.file_name} — ${key.key_type}`;
  }

  function addKeyOption(key: SshKeyDto, before: HTMLOptionElement = separatorOption): void {
    const value = `${KEY_VALUE_PREFIX}${key.path}`;
    // A key just generated can already be in the menu when the list arrives
    // after it.
    if (Array.from(authSelect.options).some((option) => option.value === value)) return;
    const option = document.createElement("option");
    option.value = value;
    describeKeyOption(option, key);
    authSelect.insertBefore(option, before);
  }

  /** Returns the `<option>` value for `path` and creates the option if it does
   * not exist yet: for an `IdentityFile` outside the `~/.ssh` that
   * `list_ssh_keys` searches, say, or for a file chosen with "Choose file…". */
  function findOrAddKeyOption(path: string): string {
    const value = `${KEY_VALUE_PREFIX}${path}`;
    const exists = Array.from(authSelect.options).some((option) => option.value === value);
    if (!exists) {
      const option = document.createElement("option");
      option.value = value;
      option.title = path;
      option.textContent = baseName(path);
      authSelect.insertBefore(option, separatorOption);
    }
    return value;
  }

  /** Puts the disabled placeholder into the menu (unless it is there already)
   * and returns its value. Called only from the branch of
   * `applyPreselection()` that has no sensible preselection. */
  function ensurePlaceholderOption(): string {
    if (!placeholderOption.isConnected) {
      authSelect.insertBefore(placeholderOption, authSelect.firstChild);
    }
    return PLACEHOLDER_VALUE;
  }

  let discoveredKeys: SshKeyDto[] = [];
  // The first entry that can be chosen: ssh-agent on the desktop, Password on
  // Android (no ssh-agent there).
  let lastSelectedValue = authSelect.value;
  /** Did the user choose in the menu before `list_ssh_keys` answered? Then
   * the preselection no longer overrides that choice. */
  let userChose = false;
  /** The option of a key passed in `initial.auth`; that option is in the menu
   * before `list_ssh_keys` answers. Otherwise `null`. */
  let presetKeyOption: HTMLOptionElement | null = null;

  // Preselection: an `initial.auth` (see the comment at the top of this file)
  // wins over the detection order ed25519, ecdsa, rsa that `list_ssh_keys`
  // already returns. NO SILENT TRYING: this function only PRESELECTS and
  // starts nothing in the background. A key with a passphrase is not touched;
  // only its option is selected.
  //
  // Without the precedence of `initial.auth` below, the test "prefers an
  // IdentityFile over the detection order" fails, among others.
  function applyPreselection(): void {
    let value: string;
    if (initialAuth) {
      value = authChoiceToValue(initialAuth);
      if (value.startsWith(KEY_VALUE_PREFIX)) {
        findOrAddKeyOption(value.slice(KEY_VALUE_PREFIX.length));
      }
    } else if (discoveredKeys.length > 0) {
      value = `${KEY_VALUE_PREFIX}${discoveredKeys[0].path}`;
    } else {
      // Neither an `initial.auth` nor a key found: there is NO sensible
      // preselection. Falling back to `ssh-agent` would make a choice the
      // user did not make, AND steer them to the very service that Windows 11
      // ships disabled, the dead end this menu is meant to prevent. ssh-agent
      // stays an equal entry in the menu: a choice, not a default. The menu
      // shows a disabled placeholder instead; the submit handler below refuses
      // a submit in this state.
      //
      // With `value = AGENT_VALUE;` in place of this branch, the test "leaves
      // the menu on a placeholder when there is neither an identity_file nor
      // a key" fails, among others.
      value = ensurePlaceholderOption();
    }
    authSelect.value = value;
    lastSelectedValue = authSelect.value;
    updateVisibleFields(authSelect.value);
  }

  async function loadKeys(): Promise<void> {
    let keys: SshKeyDto[] = [];
    try {
      keys = await invoke<SshKeyDto[]>("list_ssh_keys");
    } catch (error) {
      // A failed `list_ssh_keys` (no home directory, or the IPC call failed)
      // is no error of this form: the menu keeps its fixed entries, as on a
      // system without keys. A missing or unreadable `~/.ssh` does not get
      // here; the backend lists no keys for it. Deliberately NO second
      // [role=alert] message for this (see the comment on `warningEl`).
      void error;
    }
    if (disposed) return;
    discoveredKeys = keys;
    showAuthHint(keys.length > 0);
    // The option of the passed authentication has been in the menu since the
    // mount (`presetKeyOption`). It stays where it is, so it stays chosen, and
    // afterwards the menu looks as if the list had come first: the keys found
    // in their order and with their labels, a key outside the list after
    // them.
    let before = presetKeyOption ?? separatorOption;
    for (const key of keys) {
      if (presetKeyOption !== null && presetKeyOption.value === `${KEY_VALUE_PREFIX}${key.path}`) {
        describeKeyOption(presetKeyOption, key);
        before = separatorOption;
      } else {
        addKeyOption(key, before);
      }
    }
    if (!userChose) applyPreselection();
  }

  // A passed authentication applies from the mount on, not only once
  // `list_ssh_keys` answers: until then the menu would show its first
  // entry (ssh-agent on the desktop, Password on Android), and a submit in
  // that time would silently replace an edited host's stored key with it.
  if (initialAuth) {
    applyPreselection();
    if (initialAuth.kind === "key") {
      presetKeyOption = Array.from(authSelect.options).find((option) => option.value === authSelect.value) ?? null;
    }
  }
  void loadKeys();

  /** A chosen authentication method clears the field errors and a message
   * about a failed key generation or import; a duplicate warning in the same
   * node stays. */
  function clearAuthRequired(): void {
    if (authSelect.getAttribute("aria-invalid") === "true" || passwordInput.getAttribute("aria-invalid") === "true" ||
      keyFailureShown) clearWarning();
  }

  authSelect.addEventListener("change", () => {
    userChose = true;
    if (authSelect.value === CHOOSE_FILE_VALUE) {
      void handleChooseFile();
      return;
    }
    if (authSelect.value === GENERATE_VALUE) {
      void handleGenerateKey();
      return;
    }
    lastSelectedValue = authSelect.value;
    updateVisibleFields(authSelect.value);
    clearAuthRequired();
  });

  async function handleChooseFile(): Promise<void> {
    const previous = lastSelectedValue;
    let picked: string | string[] | null = null;
    try {
      picked = await open({
        multiple: false,
        directory: false,
        title: t("hostForm.auth.chooseFile"),
      });
    } catch (error) {
      // A failure of the native dialog is no form error: the menu returns to
      // the previous entry, as on a cancel (`picked === null`).
      void error;
    }
    if (disposed) return;
    if (typeof picked === "string" && picked.length > 0 && android) {
      // Android spec 2026-10-27 §5.3: the choice is a `content://` URI that
      // can be read only during this choice; the app copies the file into its
      // `.ssh` folder and answers with the new path.
      await importKey(picked, previous);
      return;
    }
    if (typeof picked === "string" && picked.length > 0) {
      authSelect.value = findOrAddKeyOption(picked);
      clearAuthRequired();
    } else {
      authSelect.value = previous;
    }
    lastSelectedValue = authSelect.value;
    updateVisibleFields(authSelect.value);
  }

  /** Selects a new key of the app in the menu, or else the previous entry,
   * and puts `failure`, if any, into the form's one message. */
  function selectNewKey(key: SshKeyDto | null, previous: string, failure: string | null): void {
    if (disposed) return;
    if (key) {
      addKeyOption(key);
      authSelect.value = `${KEY_VALUE_PREFIX}${key.path}`;
      clearAuthRequired();
    } else {
      authSelect.value = previous;
      if (failure !== null) {
        warningEl.textContent = failure;
        keyFailureShown = true;
      }
    }
    lastSelectedValue = authSelect.value;
    updateVisibleFields(authSelect.value);
  }

  async function importKey(source: string, previous: string): Promise<void> {
    try {
      const key = await invoke<SshKeyDto>("import_ssh_key", { source });
      selectNewKey(key, previous, null);
    } catch (error) {
      selectNewKey(null, previous, t("hostForm.auth.importFailed", { message: String(error) }));
    }
  }

  async function handleGenerateKey(): Promise<void> {
    const previous = lastSelectedValue;
    try {
      const generated = await invoke<{ key: SshKeyDto; public_key: string }>("generate_ssh_key", {
        comment: "aidevbridge@android",
      });
      selectNewKey(generated.key, previous, null);
      if (disposed) return;
      publicKeyText.value = generated.public_key;
      copyPublicKey.textContent = t("hostForm.publicKey.copy");
      publicKeyBox.hidden = false;
    } catch (error) {
      selectNewKey(null, previous, t("hostForm.auth.generateFailed", { message: String(error) }));
    }
  }

  function isDuplicate(hostname: string, user: string, port: number): boolean {
    return matchesExistingHost({ hostname, user, port }, opts.existing);
  }

  let duplicateAcknowledged = false;

  // A change to hostname, user or port makes an earlier warning moot: the
  // next submit is checked again (a warning instead of a refusal, but not
  // "warn once, then silent for good"). `clearWarning()` empties the one
  // message, whatever it says, and takes the field error mark off the menu.
  function clearDuplicateWarning(): void {
    duplicateAcknowledged = false;
    clearWarning();
  }
  hostnameInput.addEventListener("input", clearDuplicateWarning);
  userInput.addEventListener("input", clearDuplicateWarning);
  portInput.addEventListener("input", clearDuplicateWarning);

  function buildAuth(): AuthChoice | null {
    const value = authSelect.value;
    if (value.startsWith(KEY_VALUE_PREFIX)) {
      return {
        kind: "key",
        path: value.slice(KEY_VALUE_PREFIX.length),
        passphrase: passphraseInput.value,
      };
    }
    if (value === AGENT_VALUE) return { kind: "agent" };
    if (value === PASSWORD_VALUE) return { kind: "password", password: passwordInput.value };
    // The placeholder (no key found, no `initial.auth`, nothing chosen yet),
    // the separator, or "choose-file" or "generate-key" while the file dialog
    // or the key command is still pending: no valid state to submit. The
    // submit handler turns this into a visible message
    // (`hostForm.auth.required`).
    return null;
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (disposed) return;
    // While the button is disabled, the caller's call for an earlier submit
    // is still running: a second `submit` (a double click, a second Enter, or
    // dispatched directly as in the test) must not call `opts.onSubmit` again.
    // Checked on the button itself, not on a separate `submitting` flag: the
    // caller sets and clears exactly this attribute through
    // `setSubmitDisabled`, one source of truth.
    if (submitButton.disabled) return;

    const hostname = opts.mode === "control-repair" ? opts.initial?.hostname ?? "" : hostnameInput.value.trim();
    const user = opts.mode === "control-repair" ? opts.initial?.user ?? "" : userInput.value.trim();
    const port = opts.mode === "control-repair" ? opts.initial?.port ?? 22 : Number(portInput.value);

    if (isDuplicate(hostname, user, port) && !duplicateAcknowledged) {
      duplicateAcknowledged = true;
      // From here on the message describes no field.
      clearWarning();
      warningEl.textContent = t("hostForm.duplicate.warning", {
        hostname,
        user,
        port: String(port),
      });
      return;
    }

    const auth = buildAuth();
    if (!auth) {
      // No valid choice (see `buildAuth`): the same mechanics as the
      // duplicate warning, a message instead of a silent non-submit, and no
      // `onSubmit` call.
      showAuthRequired();
      return;
    }
    // Nothing checks the control repair after this form, and the backend
    // takes an empty password as the password method: the server would see
    // a real attempt. `connectHost` and the first run check this themselves.
    if (opts.mode === "control-repair" && auth.kind === "password" && auth.password === "") {
      showPasswordRequired();
      passwordInput.focus();
      return;
    }

    // The secret is in the `auth` object just built, so the fields need not
    // keep it in the DOM any longer. They are cleared HERE, after the local
    // checks pass and BEFORE any connect attempt, not after a successful
    // connection: `onSubmit` is synchronous, and this function never sees
    // the result of a later `connect_host`. If the connection then fails on a
    // wrong password, the user types it again.
    passphraseInput.value = "";
    passwordInput.value = "";

    clearWarning();
    // UX spec §7.7: the entered name, or else the hostname. The control
    // repair does not show the field and keeps the name.
    const label = opts.mode === "control-repair" ? (opts.initial?.label ?? hostname) : nameInput.value.trim() || hostname;
    const showDefault = opts.mode === "control-repair" ? {} : { showDefaultSocket: showDefaultBox.checked };
    opts.onSubmit({ label, hostname, user, port, auth, ...showDefault });
  });

  return {
    dispose() {
      disposed = true;
      passwordInput.value = "";
      passphraseInput.value = "";
      el.replaceChildren();
    },
    setSubmitDisabled(disabled: boolean) {
      submitButton.disabled = disabled;
    },
  };
}
