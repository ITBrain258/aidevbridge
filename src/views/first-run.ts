// The first-run view: the start page while no host is saved, and the content
// of the "Add host" dialog. It shows suggestions from `~/.ssh/config`
// (`suggest_hosts`) and the host form, connects, runs the host check
// (`run_preflight`) visibly with a mark for each check, and saves the host.
// A blocking problem shows the message from `blocking_problem` and offers no
// way to save (spec 2026-07-25 §7.6, UI v2 spec §9, first-run spec
// 2026-11-15).
//
// UI v2 spec §9.2, §9.5 and §9.6: the welcome is a brand block, a card and a
// footer. In the "Add host" dialog, `compact` leaves out what the dialog head
// already says. A suggestion is a row with exactly one Connect button and
// connects DIRECTLY (`valueFromSuggestion`). It opens the prefilled form
// instead in the two cases where it must not connect blindly: without
// `user` (`connect_host` requires one), and for a host that is already saved
// (only the form shows the duplicate warning). The form is collapsed behind
// "Add a host manually" and is open from the start only when there are no
// suggestions.
//
// The form is `host-form.ts` with its authentication menu. When a suggestion
// opens the form (no user, a saved host, Edit details), its `identity_file`
// goes in as `initial.auth`. Without it the menu would preselect the first key
// found in `~/.ssh` or the placeholder, and the key the suggestion named would
// be lost.
//
// UI v2 spec §9.3 to §9.5, with the changes of first-run spec 2026-11-15: what
// happens AFTER Connect stays in the same card. The `code` of a failed
// `connect_host` decides whether a secret field (`credential-field.ts`) or an
// error box with Retry, Edit details and Copy diagnostics appears under the
// clicked suggestion row. The check list is headed "Checking {alias}" while it
// runs and names the result afterwards; each row has an icon and a hidden
// state word. The focus moves from the row to the field and on to "Save host"
// or "Check again".
//
// Every verdict comes from the backend (see the doc comment of
// `PreflightReportDto` in `commands/hosts.rs`): whether the tmux row passes
// from `tmux_ok`, the other two rows from their fields, and whether the host
// is blocked from `blocking_problem` alone. `tmux_version` is only shown. A
// second evaluation here, such as a version comparison of its own, could
// drift from the rules of `preflight.rs` (tmux builds from Git `master`
// report themselves as "next-3.5", for example).

import { invoke } from "@tauri-apps/api/core";
import { t, type TranslationKey } from "../i18n/t";
import { icon } from "../icons";
import { appVersionLine } from "../version";
import { isAndroid } from "../platform";
import { buildCredentialField } from "./credential-field";
import {
  matchesExistingHost,
  mountHostForm,
  type AuthChoice,
  type HostFormHandle,
  type HostFormValue,
} from "./host-form";
import { hostInitials } from "./initials";
import { knownHostsName } from "./known-hosts-name";
import type { HostEntry, SshConfigHost } from "./types";

/** The codes of `platform::HostPlatform` (host platforms spec 2026-12-12). */
type HostPlatformCode = "linux" | "wsl" | "macos" | "windows" | "other_unix" | "unknown";

/** The name of each system the host check shows. "unknown" has none: the
 * system row is left out then, as a tick before "not recognized" would read
 * as a contradiction. */
const PLATFORM_NAMES: Partial<Record<HostPlatformCode, TranslationKey>> = {
  linux: "firstRun.platform.linux",
  wsl: "firstRun.platform.wsl",
  macos: "firstRun.platform.macos",
  windows: "firstRun.platform.windows",
  other_unix: "firstRun.platform.otherUnix",
};

interface PreflightReportPayload {
  platform: HostPlatformCode;
  /** The system does not block; the tick of the system row. */
  platform_ok: boolean;
  /** The tool probes ran. On a Windows host they did not, and the three
   * rows would say nothing. */
  tools_checked: boolean;
  tmux_version: string | null;
  /** tmux was found and is new enough; the same rule as the tmux part of
   * `blocking_problem`. */
  tmux_ok: boolean;
  has_base64: boolean;
  socket_dir_writable: boolean;
  /** On a Windows host, the psmux version the host shell found and whether
   * the app was measured with it; it takes the place of the three tool
   * rows. */
  psmux_version?: string | null;
  psmux_ok?: boolean;
  /** On a Windows host, the SSH account has no administrator rights (host
   * platforms spec 2026-12-12 §5). */
  account_ok?: boolean;
  blocking_problem: string | null;
  /** What the check warns about without blocking: on a Windows host, an
   * account with administrator rights, or rights it could not read. */
  warning?: string | null;
}

/** UX spec §10: every `ConnectError` code except `other` already carries the
 * backend's message for the user, which is shown alone. Only `other`, and an
 * error without a code (a failed `beforeConnect`, say), names the host before
 * it. */
function connectErrorText(code: unknown, host: string, message: string): string {
  return typeof code === "string" && code !== "other" ? message : t("connect.error", { host, message });
}

export interface FirstRunHandle {
  dispose(): void;
}

export interface FirstRunOptions {
  /** A host is connected, has passed the host check AND is saved in
   * `settings.toml`. The caller (main.ts) takes over the connection under
   * `hostId` and shows the host. `entry` is the full `HostEntry` the backend
   * returned. Its `id` is the settings ID, which differs from `hostId`, the
   * runtime ID that `begin_connect` reserved (see the comment on the two ID
   * spaces before `stopBackgroundWork` in main.ts): editing and removing
   * the host use the settings ID, every call on the live connection the
   * runtime ID.
   *
   * `usedSecret`: the connection needed a passphrase or a password. main.ts
   * does not reconnect such a host by itself after a transport loss (UX spec
   * §5.4), and only this view knows it. */
  onHostReady: (hostId: string, entry: HostEntry, usedSecret: boolean) => void;
  /** The host is saved in `settings.toml`, but the view was disposed while
   * `add_host` ran (Escape, the close button, another host that finished
   * first). `dispose()` has already released the connection, so
   * `onHostReady` does not come; the caller shows the host as saved and
   * disconnected. Without this call nobody would see it until the next
   * start. */
  onHostSaved?: (entry: HostEntry) => void;
  /** UI v2 spec §9.6: in the "Add host" dialog, without logo, name, tagline
   * and requirements line. */
  compact?: boolean;
  /** Resolves once the app listens for host key prompts, transport losses and
   * control events. Awaited before `begin_connect`, so that no event of the
   * attempt arrives unheard. */
  beforeConnect?: () => Promise<void>;
  /** `true` right after `begin_connect`, before `connect_host` can emit events
   * for the runtime ID, so that the caller can hold them; `false` when the
   * view releases the ID. A handover goes through `onHostReady` instead. */
  onRuntimeOwnershipChange?: (runtimeId: string, owned: boolean) => void;
  /** Has the connection behind this runtime ID been lost? Asked when a check
   * fails: the check's own error does not tell. */
  isConnectionLost?: (runtimeId: string) => boolean;
}

// `label` names a NEUTRAL subject of the check ("tmux 3.0 or newer"), not a
// positive claim ("tmux is installed"): a "✗" before a positive claim reads
// as a contradiction. Before a neutral subject both symbols read as what they
// are, the result of THIS check (see the `firstRun.preflight.*` strings in
// `en.json`).
/** A row of the check: passed, failed, or `"warn"` for a finding that does
 * not block (an account with administrator rights on a Windows host). */
function checkRow(label: string, ok: boolean | "warn", detail?: string): HTMLLIElement {
  if (ok === "warn") {
    const li = document.createElement("li");
    li.className = "preflight-check preflight-check-warn";
    const box = document.createElement("span");
    box.className = "icon-box";
    box.dataset.icon = "triangle-alert";
    box.setAttribute("aria-hidden", "true");
    box.appendChild(icon("triangle-alert"));
    li.appendChild(box);
    const glyph = document.createElement("span");
    glyph.className = "preflight-check-glyph ab-visually-hidden";
    glyph.textContent = "⚠";
    li.appendChild(glyph);
    li.appendChild(document.createTextNode(detail ? ` ${label} — ${detail}` : ` ${label}`));
    return li;
  }
  const li = document.createElement("li");
  li.className = ok ? "preflight-check preflight-check-ok" : "preflight-check preflight-check-fail";
  // UI v2 spec §9.4: an icon in a 16 px box. The state word for assistive
  // technology is the visually hidden glyph, not an `aria-label` (a decision
  // in the implementation addendum of the UI v2 spec), so the text of a row
  // still reads "✓ base64 command".
  const box = document.createElement("span");
  box.className = "icon-box";
  box.dataset.icon = ok ? "check" : "x";
  box.setAttribute("aria-hidden", "true");
  box.appendChild(icon(ok ? "check" : "x"));
  li.appendChild(box);
  const glyph = document.createElement("span");
  glyph.className = "preflight-check-glyph ab-visually-hidden";
  glyph.textContent = ok ? "✓" : "✗";
  li.appendChild(glyph);
  li.appendChild(document.createTextNode(detail ? ` ${label} — ${detail}` : ` ${label}`));
  return li;
}

/** The backend's raw text without its final period: the sentence it is put
 * into brings its own (first-run spec 2026-11-15 §4.3). */
function withoutFinalPeriod(message: string): string {
  return message.replace(/\.\s*$/, "");
}

/** Turns the choice in the menu of `host-form.ts` into the three raw fields of
 * `HostSpecDto`, for exactly one way to sign in: `key_path` (with
 * `passphrase` if one was typed), `password`, or none of them for ssh-agent.
 * An `AuthChoice` carries only the values of its own kind, so a value left in
 * a hidden field cannot come along. An empty passphrase or password becomes
 * `null`. `resolve_auth_method` in commands.rs reads the fields in the same
 * order: `key_path` first, then `password`, otherwise ssh-agent. */
function specFieldsFromAuth(
  auth: AuthChoice,
): { key_path: string | null; passphrase: string | null; password: string | null } {
  switch (auth.kind) {
    case "key":
      return {
        key_path: auth.path,
        passphrase: auth.passphrase.length > 0 ? auth.passphrase : null,
        password: null,
      };
    case "agent":
      return { key_path: null, passphrase: null, password: null };
    case "password":
      return { key_path: null, passphrase: null, password: auth.password.length > 0 ? auth.password : null };
  }
}

/** A running number per mount, only for the `id` of the list behind "What
 * gets checked". The view can be in the document TWICE at once: the welcome
 * in `#grid` and a compact "Add host" dialog over it. A fixed `id` would then
 * exist twice, and the `aria-controls` of both disclosure buttons would
 * point to the same (the first) element. */
let checksIdCounter = 0;
/** The same for the IDs of the question before "Remove old key". */
let forgetKeyQuestions = 0;

export function mountFirstRun(container: HTMLElement, options: FirstRunOptions): FirstRunHandle {
  let disposed = false;
  container.replaceChildren();

  const root = document.createElement("div");
  root.className = options.compact ? "first-run-view first-run-view--compact" : "first-run-view";

  // --- Brand (UI v2 spec §9.2, items 1 to 3; hidden in the dialog, §9.6) ---
  // No heading `firstRun.heading` in EITHER variant: in the welcome the name
  // is the heading, in the dialog the dialog head has it (UI v2 spec
  // §13.4). Two titles one above the other would say the same thing twice.
  const brand = document.createElement("div");
  brand.className = "first-run-brand";
  brand.hidden = options.compact === true;
  const logo = document.createElement("div");
  logo.className = "first-run-logo";
  logo.setAttribute("aria-hidden", "true");
  logo.textContent = t("app.title").slice(0, 1);
  brand.appendChild(logo);
  const name = document.createElement("h2");
  name.className = "first-run-name";
  name.textContent = t("app.title");
  brand.appendChild(name);
  const tagline = document.createElement("p");
  tagline.className = "first-run-tagline";
  tagline.textContent = t("firstRun.welcome.tagline");
  brand.appendChild(tagline);
  root.appendChild(brand);

  // --- Card (UI v2 spec §9.2, item 4) ---
  const card = document.createElement("div");
  card.className = "first-run-card";

  const loadingNotice = document.createElement("p");
  loadingNotice.className = "first-run-notice";
  loadingNotice.textContent = t("firstRun.loading");
  card.appendChild(loadingNotice);

  // --- Suggestions from ~/.ssh/config ---
  // The `<h3>` elements are section labels in the sense of design system
  // 2026-07-27 §3.2 (`--ab-fs-xs`, weight 600, upper case, letter spacing),
  // styled by `.first-run-section-label`.
  const suggestedHeading = document.createElement("h3");
  suggestedHeading.className = "first-run-section-label";
  suggestedHeading.textContent = t("firstRun.suggested.heading");
  suggestedHeading.hidden = true;
  card.appendChild(suggestedHeading);

  const suggestedList = document.createElement("ul");
  suggestedList.className = "first-run-suggested-list";
  suggestedList.hidden = true;
  card.appendChild(suggestedList);

  // First-run spec 2026-11-15 §5.1: without suggestions, a sentence above the
  // form in the welcome says what a host is. On the desktop it also names the
  // file the suggestions would have come from; Android has none.
  const manualIntro = document.createElement("p");
  manualIntro.className = "first-run-notice first-run-intro";
  manualIntro.textContent = t(isAndroid() ? "firstRun.manual.intro" : "firstRun.manual.introNoConfig");
  manualIntro.hidden = true;
  card.appendChild(manualIntro);

  // --- The host form (`host-form.ts`), collapsed behind the toggle (UI v2
  // spec §9.2): with suggestions, connecting directly is the rule and the
  // form the exception. Without suggestions there is nothing to toggle; the
  // form is then open and the toggle stays `hidden` (see `loadInitialData`).
  const manualToggle = document.createElement("button");
  manualToggle.type = "button";
  manualToggle.className = "btn btn--secondary first-run-manual-toggle";
  manualToggle.textContent = t("firstRun.manual.toggle");
  manualToggle.setAttribute("aria-expanded", "false");
  manualToggle.hidden = true;
  card.appendChild(manualToggle);

  const hostFormContainer = document.createElement("div");
  hostFormContainer.className = "first-run-host-form";
  hostFormContainer.hidden = true;
  card.appendChild(hostFormContainer);

  const statusEl = document.createElement("p");
  statusEl.className = "first-run-notice";
  statusEl.setAttribute("aria-live", "polite");
  card.appendChild(statusEl);

  const errorEl = document.createElement("p");
  errorEl.setAttribute("role", "alert");
  card.appendChild(errorEl);
  // "Remove old key…" under the form's error, for a changed host key (design
  // 2026-12-19 §6); empty otherwise.
  const formKeyRemoval = document.createElement("div");
  formKeyRemoval.className = "first-run-form-key-removal";
  card.appendChild(formKeyRemoval);
  /** The form's error goes, and the button that belongs to it with it. */
  function clearFormError(): void {
    errorEl.textContent = "";
    formKeyRemoval.replaceChildren();
  }

  // --- The host check ---
  const preflightSection = document.createElement("section");
  preflightSection.className = "first-run-preflight";
  preflightSection.hidden = true;
  const preflightHeading = document.createElement("h3");
  preflightHeading.className = "first-run-section-label";
  preflightHeading.textContent = t("firstRun.preflight.heading");
  preflightSection.appendChild(preflightHeading);
  const preflightList = document.createElement("ul");
  preflightList.className = "first-run-preflight-list";
  preflightSection.appendChild(preflightList);
  const preflightBlocked = document.createElement("p");
  preflightBlocked.setAttribute("role", "alert");
  preflightSection.appendChild(preflightBlocked);
  // A finding that does not block: shown once, at the check, and "Save
  // host" stays (host platforms spec 2026-12-12 §5).
  const preflightWarning = document.createElement("p");
  preflightWarning.setAttribute("role", "status");
  preflightWarning.hidden = true;
  preflightSection.appendChild(preflightWarning);

  // One row for the buttons instead of stacked blocks.
  const preflightActions = document.createElement("div");
  preflightActions.className = "first-run-preflight-actions";
  // WITHOUT this button a blocking problem would be a dead end. Visible
  // whenever `preflightSection` is: there is ALWAYS a way back to where the
  // attempt began, never only a way forward or none at all.
  const backButton = document.createElement("button");
  backButton.type = "button";
  backButton.className = "btn btn--secondary";
  backButton.textContent = t("firstRun.back");
  preflightActions.appendChild(backButton);
  // First-run spec 2026-11-15 §4.1: after a blocking problem or a failed
  // check, this button runs the check again on the connection that is
  // already up. "Back" would release it, and the user would connect again
  // only to ask the same three questions again.
  const recheckButton = document.createElement("button");
  recheckButton.type = "button";
  recheckButton.className = "first-run-recheck btn btn--primary";
  recheckButton.textContent = t("firstRun.preflight.recheck");
  recheckButton.hidden = true;
  preflightActions.appendChild(recheckButton);
  const continueButton = document.createElement("button");
  continueButton.type = "button";
  continueButton.className = "btn btn--primary";
  continueButton.textContent = t("firstRun.continue");
  continueButton.hidden = true;
  preflightActions.appendChild(continueButton);
  preflightSection.appendChild(preflightActions);
  card.appendChild(preflightSection);
  root.appendChild(card);

  // --- Footer (UI v2 spec §9.2, item 5; hidden in the dialog, §9.6) ---
  const footer = document.createElement("div");
  footer.className = "first-run-footer";
  footer.hidden = options.compact === true;
  const requirements = document.createElement("span");
  requirements.className = "first-run-requirements";
  requirements.textContent = t("firstRun.requirements");
  footer.appendChild(requirements);
  const disclosure = document.createElement("button");
  disclosure.type = "button";
  disclosure.className = "btn btn--text btn--row first-run-disclosure";
  disclosure.textContent = t("firstRun.whatGetsChecked");
  disclosure.setAttribute("aria-expanded", "false");
  footer.appendChild(disclosure);
  const checks = document.createElement("ul");
  checks.id = `first-run-checks-${++checksIdCounter}`;
  disclosure.setAttribute("aria-controls", checks.id);
  checks.className = "first-run-checks";
  checks.hidden = true;
  // First-run spec 2026-11-15 §4.4: here each check also says what the app
  // needs it for; the rows of the check itself name only the subject.
  for (const key of [
    "firstRun.checked.system",
    "firstRun.checked.tmux",
    "firstRun.checked.base64",
    "firstRun.checked.socketDir",
  ] as const) {
    const li = document.createElement("li");
    li.textContent = t(key);
    checks.appendChild(li);
  }
  footer.appendChild(checks);
  disclosure.addEventListener("click", () => {
    const open = checks.hidden;
    checks.hidden = !open;
    disclosure.setAttribute("aria-expanded", String(open));
  });
  root.appendChild(footer);

  container.appendChild(root);

  // State outside the DOM, so that the click handler of `continueButton`
  // reaches the host that has just connected.
  // The runtime ID this view owns, from the reservation through the check and
  // the save; null before the reservation and after a release or the
  // handover.
  let connectedHostId: string | null = null;
  let pendingValue: HostFormValue | null = null;
  // A check belongs to exactly one attempt, also after "Back" and a new
  // Connect in the same view.
  let attemptGeneration = 0;
  let preflightReady = false;
  let saveInFlight = false;
  let existingHosts: { hostname: string; user: string; port: number }[] = [];
  let hostFormHandle: HostFormHandle | null = null;
  /** Is a `connect_host` attempt running? If the guard against a second
   * submit lived ONLY in the DOM (`submitButton.disabled`, see `connect()`),
   * a newly mounted form would bring a fresh, ENABLED button, even in the
   * middle of an attempt.
   *
   * The flag covers two cases. (1) A FAST second click: the handlers of the
   * suggestion rows and the follow-up boxes, and `connect()` itself, check it
   * before a second attempt starts, which also stops an event that bypasses
   * the disabled buttons (dispatched directly). (2) A form that the toggle
   * "Add a host manually" mounts fresh in the middle of an attempt (`openForm`
   * calls `mountForm`): `mountForm` passes the flag to `setSubmitDisabled`, so
   * the fresh form starts with its submit button DISABLED. A mount is no
   * boundary of an attempt; this flag is, because it outlives the mount. */
  let connectInFlight = false;
  /** Is "Remove old key" rewriting `known_hosts`? An attempt started
   * meanwhile would still read the old key; the removal connects itself. */
  let keyRemovalInFlight = false;
  // The key removal action holds the submitted host and its credentials.
  // Retire it as soon as the user edits or replaces the form, including
  // while a connection or a key removal is still awaiting a reply.
  let formRevision = 0;
  function invalidateFormKeyRemoval(): void {
    formRevision++;
    if (formKeyRemoval.hasChildNodes()) clearFormError();
  }
  hostFormContainer.addEventListener("input", invalidateFormKeyRemoval, true);
  hostFormContainer.addEventListener("change", invalidateFormKeyRemoval, true);
  /** The suggestions last rendered and the source of the running or last
   * attempt. `goBack()` uses them to restore what the success path hid (list,
   * heading, toggle, form). Without both, "Back" would have to guess whether
   * there was a suggestion list and whether the user came from the form. */
  let lastSuggestions: SshConfigHost[] = [];
  let lastSource: ConnectSource | null = null;

  function mountForm(initial?: Partial<HostFormValue>): void {
    invalidateFormKeyRemoval();
    hostFormHandle?.dispose();
    hostFormHandle = mountHostForm(hostFormContainer, {
      initial,
      existing: existingHosts,
      onSubmit: (value) => {
        void connect(value, { kind: "form" });
      },
    });
    // See `connectInFlight` above: the fresh button takes the state of the
    // RUNNING attempt, not its default.
    hostFormHandle.setSubmitDisabled(connectInFlight || keyRemovalInFlight);
  }

  /** Expands the form, mounts it fresh (prefilled if `initial` is given) and
   * focuses the named field. `hidden` goes BEFORE `focus()`: a hidden field
   * cannot take the focus. */
  function openForm(initial?: Partial<HostFormValue>, focusField = "hostname"): void {
    hostFormContainer.hidden = false;
    manualToggle.setAttribute("aria-expanded", "true");
    mountForm(initial);
    hostFormContainer.querySelector<HTMLElement>(`[name="${focusField}"]`)?.focus();
  }

  manualToggle.addEventListener("click", () => {
    if (disposed) return;
    if (hostFormContainer.hidden) openForm();
    else {
      invalidateFormKeyRemoval();
      hostFormContainer.hidden = true;
      manualToggle.setAttribute("aria-expanded", "false");
    }
  });

  /** Where an attempt comes from. It decides where its state and errors
   * appear: in the card for the form, in the row for a suggestion. */
  type ConnectSource =
    | { kind: "form" }
    | { kind: "suggestion"; host: SshConfigHost; li: HTMLLIElement; button: HTMLButtonElement; meta: HTMLElement };

  /** The values of a suggestion as a form value, or `null` if the suggestion
   * has no `user`: `connect_host` requires one, and a guess (the Windows
   * sign-in name, say) would be made up. */
  function valueFromSuggestion(host: SshConfigHost): HostFormValue | null {
    if (!host.user) return null;
    return {
      label: host.alias,
      hostname: host.hostname ?? host.alias,
      user: host.user,
      port: host.port ?? 22,
      auth: host.identity_file ? { kind: "key", path: host.identity_file, passphrase: "" } : { kind: "agent" },
    };
  }

  /** Each row shows the alias AND `user@host:port`, not a bare button. The
   * second line is built from the optional fields of the DTO without
   * inventing any that are missing (no made-up user name, no made-up port).
   * An `identity_file` appears as the bare FILE NAME after a middle dot (UI v2
   * spec §9.2, as decided in its implementation addendum): the full path would
   * overflow the row, and the word "key" would be a new string that UI v2 spec
   * §13.4 does not list. */
  function suggestionDetail(host: SshConfigHost): string {
    const userPart = host.user ? `${host.user}@` : "";
    const hostPart = host.hostname ?? host.alias;
    const portPart = host.port ? `:${host.port}` : "";
    const keyPart = host.identity_file ? ` · ${host.identity_file.split(/[\\/]/).pop() ?? ""}` : "";
    return `${userPart}${hostPart}${portPart}${keyPart}`;
  }

  function renderSuggestions(hosts: SshConfigHost[]): void {
    suggestedList.replaceChildren();
    if (hosts.length === 0) {
      const li = document.createElement("li");
      li.className = "first-run-suggestion-empty";
      li.textContent = t("firstRun.suggested.empty");
      suggestedList.appendChild(li);
      return;
    }
    for (const host of hosts) {
      const li = document.createElement("li");
      li.className = "first-run-suggestion";
      const row = document.createElement("div");
      row.className = "first-run-suggestion-row";

      const avatar = document.createElement("span");
      avatar.className = "sb-avatar";
      avatar.setAttribute("aria-hidden", "true");
      avatar.textContent = hostInitials(host.alias, host.hostname ?? "");
      row.appendChild(avatar);

      const text = document.createElement("span");
      text.className = "first-run-suggestion-text";
      const alias = document.createElement("span");
      alias.className = "first-run-suggestion-alias";
      alias.textContent = host.alias;
      text.appendChild(alias);
      const detail = document.createElement("span");
      detail.className = "first-run-suggestion-detail";
      detail.textContent = suggestionDetail(host);
      text.appendChild(detail);
      row.appendChild(text);

      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn btn--primary btn--row first-run-suggestion-connect";
      button.textContent = t("connect.submit");
      button.setAttribute("aria-label", t("firstRun.suggested.connect", { alias: host.alias }));
      button.addEventListener("click", () => {
        if (disposed || connectInFlight) return;
        const value = valueFromSuggestion(host);
        if (value === null) {
          // Without a user nothing can connect blindly: open the form,
          // prefilled. This is where `identity_file` is used: if the
          // suggestion has a key path, `initial.auth` puts it before the
          // order of detection (see `applyPreselection` in `host-form.ts`).
          // WITHOUT it the menu falls back to the first key found in `~/.ssh`
          // or the disabled placeholder, and the key named by `IdentityFile`
          // is lost.
          // The alias is the name of the host, as when a suggestion connects
          // directly (`valueFromSuggestion`); without it the saved host would
          // be named after its hostname.
          const initial: Partial<HostFormValue> = { label: host.alias, hostname: host.hostname ?? host.alias };
          if (host.port) initial.port = host.port;
          if (host.identity_file) initial.auth = { kind: "key", path: host.identity_file, passphrase: "" };
          openForm(initial, "user");
          return;
        }
        // `existingHosts` (from `list_hosts`) is checked HERE: the duplicate
        // warning lives only in `host-form.ts`, which this path does not pass
        // through otherwise. A match therefore opens the prefilled form (the
        // same `openForm` as the branch without a user above). ONLY the form
        // shows the warning when it is submitted; a blind `connect()` would
        // have kept it from the user.
        if (
          matchesExistingHost({ hostname: value.hostname, user: value.user, port: value.port }, existingHosts)
        ) {
          openForm(
            { label: value.label, hostname: value.hostname, user: value.user, port: value.port, auth: value.auth },
            "hostname",
          );
          return;
        }
        void connect(value, { kind: "suggestion", host, li, button, meta: detail });
      });
      row.appendChild(button);
      // UI v2 spec §9.2: a click on the row is passed on to its only button.
      // The button handler needs no `event.stopPropagation()`: the filter
      // `event.target.closest("button")` here already stops a loop (row
      // click -> `button.click()` -> row click again). `stopPropagation()`
      // would also swallow the click BEFORE it reaches `document`, where the
      // sidebar listens for clicks outside its menus, and would leave an open
      // sidebar menu open.
      row.addEventListener("click", (event) => {
        if (event.target instanceof Element && event.target.closest("button")) return;
        button.click();
      });
      li.appendChild(row);
      suggestedList.appendChild(li);
    }
  }

  /** What appears above the list or the form when the card shows its entry
   * (first-run spec 2026-11-15 §5.1):
   *
   * - With suggestions: the heading of the suggestions and the list.
   * - Without suggestions, in the welcome: the heading "Add your first host"
   *   and the sentence saying what a host is. A heading "Suggested hosts"
   *   over a line "No hosts found" would tell a new user nothing.
   * - Without suggestions, in the "Add host" dialog: no heading, the dialog
   *   head has one; on the desktop the line "No hosts found". Android has no
   *   `~/.ssh/config` of the user (Android spec 2026-10-27 §5.3), and an empty
   *   list there would only point to a file that does not exist. */
  function showEntry(): void {
    const suggested = lastSuggestions.length > 0;
    const welcome = options.compact !== true;
    suggestedHeading.textContent = t(suggested ? "firstRun.suggested.heading" : "firstRun.manual.heading");
    suggestedHeading.hidden = !suggested && !welcome;
    suggestedList.hidden = !suggested && (welcome || isAndroid());
    manualIntro.hidden = suggested || !welcome;
  }

  async function loadInitialData(): Promise<void> {
    // Both calls are awaited BEFORE the first mount of `host-form.ts`, not
    // one after the other with a mount in between: the form keeps the
    // `existing` list it is mounted with and has no way to update it. An
    // early mount with `existing: []` and a later remount with the real list
    // would throw away what the user has typed.
    const [suggestedResult, existingResult] = await Promise.allSettled([
      invoke<SshConfigHost[]>("suggest_hosts"),
      invoke<HostEntry[]>("list_hosts"),
    ]);
    if (disposed) return;

    // A failed `suggest_hosts` is no error of this view: only the suggestion
    // list stays empty. (A missing or unreadable `~/.ssh/config` is no error
    // at all; the backend then returns an empty list.)
    const hosts = suggestedResult.status === "fulfilled" ? suggestedResult.value : [];
    lastSuggestions = hosts;
    renderSuggestions(hosts);

    // A failed `list_hosts` here falls back to "no known hosts": the
    // duplicate warning just stays silent, and no data is lost. That differs
    // from the start of the app in `main.ts` (`showHostsLoadError`), where an
    // unreadable `settings.toml` must not pass for a first run; that is
    // decided before this view is ever mounted.
    // `Array.isArray` on top of `status === "fulfilled"`: a test double, or
    // a future backend error that returns `null` instead of failing, must not
    // make `.map` below throw.
    existingHosts =
      existingResult.status === "fulfilled" && Array.isArray(existingResult.value)
        ? existingResult.value.map((entry) => ({
            hostname: entry.hostname,
            user: entry.user,
            port: entry.port,
          }))
        : [];

    loadingNotice.hidden = true;
    showEntry();
    // Start focus (UI v2 spec §9.5): with suggestions, the first Connect
    // button is the likeliest next step and the form stays collapsed.
    // Without them the form is the only way; it is then open, and the toggle
    // would have nothing to toggle.
    // The branch comes only HERE (after `existingHosts`), not right after
    // `renderSuggestions`: `mountForm` hands `existingHosts` to the form,
    // and an earlier mount would lose the duplicate warning.
    if (hosts.length > 0) {
      manualToggle.hidden = false;
      suggestedList.querySelector<HTMLButtonElement>("button")?.focus();
    } else {
      openForm();
    }
  }

  async function connect(value: HostFormValue, source: ConnectSource): Promise<void> {
    if (disposed || connectInFlight || saveInFlight || keyRemovalInFlight || connectedHostId !== null) return;
    // "Password" with an empty field starts no attempt, as for a saved host
    // (`connectHost` in main.ts): `resolve_auth_method` would read the missing
    // password as ssh-agent, and a host that signed in that way would be
    // saved as a password host. Only the form gets here with one; the field
    // under a suggestion takes no empty value (`credential-field.ts`). Before
    // anything below, which would lock the buttons or reset the check.
    if (value.auth.kind === "password" && value.auth.password === "") {
      statusEl.textContent = "";
      clearFormError();
      errorEl.textContent = t("firstRun.passwordRequired");
      hostFormContainer.querySelector<HTMLElement>('[name="password"]')?.focus();
      return;
    }
    const attempt = ++attemptGeneration;
    const submittedRevision = formRevision;
    resetPreflight();
    clearFormError();
    lastSource = source;

    const { key_path, passphrase, password } = specFieldsFromAuth(value.auth);

    // Disables the submit button BEFORE the first `await` below yields.
    // Everything up to here runs synchronously in the call that the click or
    // Enter started, so a second submit right after it (an ordinary double
    // click) meets the `submitButton.disabled` guard of `host-form.ts` before
    // any further `connect_host`. Two overlapping attempts must not happen:
    // the newer one bumps `attemptGeneration`, the older one stops at its
    // next check (releasing a reservation it already holds), and its
    // `finally` would enable the buttons and clear `connectInFlight` while
    // the newer one still runs.
    //
    // `connectInFlight` keeps the same state outside the DOM; the button
    // alone keeps it only until the next `mountForm`, see the comment there.
    connectInFlight = true;
    hostFormHandle?.setSubmitDisabled(true);
    // The same lock for the suggestion rows: ALL Connect buttons, not only the
    // clicked one. `connectInFlight` would stop a second suggestion anyway,
    // but a button that can be pressed and does nothing is a silent dead end.
    for (const b of suggestedList.querySelectorAll<HTMLButtonElement>("button")) b.disabled = true;
    if (source.kind === "suggestion") {
      // The error box or field box of the PREVIOUS attempt goes here, not
      // only at the next error; otherwise two boxes would stack under the
      // same row (Retry in the box passes through here too).
      clearFollowup(source.li);
      // The state shows IN the row the user clicked, not in a status line far
      // below (UI v2 spec §9.3).
      source.li.classList.add("is-connecting");
      source.meta.textContent = t("connect.connecting");
      statusEl.textContent = "";
    } else {
      statusEl.textContent = t("connect.connecting");
    }
    let hostId: string | undefined;
    try {
      await options.beforeConnect?.();
      if (disposed || attempt !== attemptGeneration) return;
      hostId = await invoke<string>("begin_connect", {});
      if (disposed || attempt !== attemptGeneration) {
        void invoke("disconnect_host", { hostId }).catch(() => {});
        return;
      }
      // Own the reservation before connect can suspend in TCP/auth/TOFU.
      connectedHostId = hostId;
      options.onRuntimeOwnershipChange?.(hostId, true);
      await invoke<string>("connect_host", {
        hostId,
        spec: {
          hostname: value.hostname,
          port: value.port,
          user: value.user,
          key_path,
          passphrase,
          password,
        },
      });
    } catch (error) {
      if (hostId !== undefined) {
        options.onRuntimeOwnershipChange?.(hostId, false);
        void invoke("disconnect_host", { hostId }).catch(() => {});
        if (connectedHostId === hostId) connectedHostId = null;
      }
      if (disposed || attempt !== attemptGeneration) return;
      // MVP spec §4.8: `connect_host` fails with `ConnectError { code,
      // message }`, not a plain string, and `String(error)` alone would show
      // "[object Object]". The same pattern as the error handling of
      // `connectHost` in `main.ts`: `message` if there is one, otherwise the
      // error itself as text.
      const code = (error as { code?: unknown } | null)?.code;
      const message = String((error as { message?: unknown } | null)?.message ?? error);
      if (source.kind === "suggestion") {
        // UI v2 spec §9.3: the error stays IN the row the user clicked.
        // `code` decides whether a secret is missing there (a field) or
        // something else went wrong (an error box).
        const wantsSecret =
          code === "passphrase_required" ||
          code === "password_required" ||
          // Without a key, a rejected agent is the usual case on Windows (the
          // service ships disabled): offer the password. `auth_rejected`
          // is the right branch for this, not a false match:
          // `classify_connect_error` in `src-tauri/src/commands.rs` maps
          // `AuthError::PassphraseRequired`, `PassphraseWrong` and
          // `PasswordWrong` to `passphrase_required` and `password_required`,
          // and only the other sign-in errors listed there (such as
          // `MethodNotOffered` or `AgentUnavailable`) get `auth_rejected`. A
          // mistyped password therefore never lands in the error box, always
          // in the secret field.
          (code === "auth_rejected" && value.auth.kind === "agent");
        if (wantsSecret) {
          showCredentialFollowup(
            source,
            value,
            code === "passphrase_required" ? "passphrase" : "password",
            message,
            // Only here is the password a DIFFERENT method from the one tried.
            code === "auth_rejected",
          );
        } else {
          showErrorFollowup(source, value, connectErrorText(code, value.label, message), message, code === "host_key_changed");
        }
      } else {
        statusEl.textContent = "";
        if (code === "host_key_changed" && submittedRevision !== formRevision) return;
        errorEl.textContent = connectErrorText(code, value.label, message);
        if (code === "host_key_changed") {
          const acts = document.createElement("div");
          acts.className = "acts";
          formKeyRemoval.appendChild(acts);
          addKeyRemoval(acts, formKeyRemoval, source, value, errorEl, () =>
            hostFormContainer.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus());
        }
      }
      return;
    } finally {
      // ALWAYS enable again, also after an error; otherwise a plain typo
      // (wrong hostname, wrong port) would leave the form dead for good, with
      // no way to correct it. `hostFormHandle` may by now be a DIFFERENT form
      // from the one that started this attempt (the toggle "Add a host
      // manually" clicked while waiting mounts a fresh one through
      // `openForm`). Enabling it is still right: the attempt is over, and the
      // form now visible is the one in front of the user.
      connectInFlight = false;
      hostFormHandle?.setSubmitDisabled(false);
      for (const b of suggestedList.querySelectorAll<HTMLButtonElement>("button")) b.disabled = false;
      if (source.kind === "suggestion") {
        source.li.classList.remove("is-connecting");
        source.meta.textContent = suggestionDetail(source.host);
      }
    }

    if (disposed || attempt !== attemptGeneration) {
      // Disposed while `connect_host` ran. The connection belongs to this
      // view and is closed here; if `releaseConnection` has already closed
      // it, this second call changes nothing (`disconnect_host_impl` is
      // idempotent).
      void invoke("disconnect_host", { hostId }).catch(() => {});
      return;
    }
    connectedHostId = hostId;
    pendingValue = value;
    statusEl.textContent = t("connect.connected", { alias: value.label });
    // From here the card shows ONLY the check: the suggestions, the toggle
    // and the form belong to a step that is over (UI v2 spec §9.3).
    // `goBack()` undoes these lines.
    hostFormContainer.hidden = true;
    manualToggle.hidden = true;
    suggestedHeading.hidden = true;
    suggestedList.hidden = true;
    manualIntro.hidden = true;
    preflightSection.hidden = false;
    await runCheck(hostId, value.label, attempt);
  }

  /** The runtime ID of the host whose check is running. */
  let checkInFlightFor: string | null = null;

  /** Asks the connected host the three questions of the check and shows the
   * result. Called right after connecting and from "Check again" (first-run
   * spec 2026-11-15 §4.1), each time on the same connection. */
  async function runCheck(hostId: string, alias: string, attempt: number): Promise<void> {
    checkInFlightFor = hostId;
    resetPreflight();
    clearFormError();
    statusEl.textContent = t("connect.connected", { alias });
    // UI v2 spec §9.3: the heading names the host being checked; after a
    // connect from a suggestion, the row that showed the name is hidden by
    // now. `goBack()` sets the neutral text again.
    preflightHeading.textContent = t("firstRun.checking", { alias });
    const running = document.createElement("li");
    running.textContent = t("firstRun.preflight.running");
    preflightList.appendChild(running);

    try {
      const report = await invoke<PreflightReportPayload>("run_preflight", { hostId });
      if (disposed || attempt !== attemptGeneration || connectedHostId !== hostId) return;
      renderPreflight(report, alias);
    } catch (error) {
      if (disposed || attempt !== attemptGeneration || connectedHostId !== hostId) return;
      resetPreflight();
      // The host WAS connected, so a "Couldn't connect" text would be wrong.
      // The message goes into the section of the check, under its heading and
      // above the buttons, where the reason of a blocked check appears too
      // (first-run spec 2026-11-15 §4.3). In the error line of the card it
      // would appear ABOVE a heading with nothing under it.
      // "Check again" asks on the same connection, so only "Back" helps once
      // that is gone. "Save host" is not visible here.
      const lost = options.isConnectionLost?.(hostId) === true;
      preflightBlocked.textContent = lost
        ? t("firstRun.preflight.lost", { alias })
        : t("firstRun.preflight.failed", { message: withoutFinalPeriod(String(error)) });
      preflightBlocked.hidden = false;
      statusEl.textContent = "";
      recheckButton.hidden = lost;
      (lost ? backButton : recheckButton).focus();
    } finally {
      // Only the run that set the mark clears it: after "Back" and a new
      // connect it already belongs to the next host.
      if (checkInFlightFor === hostId) checkInFlightFor = null;
    }
  }

  // The button is hidden during a run; the handler keeps the same invariant
  // as the display, in case a click reaches it anyway.
  recheckButton.addEventListener("click", () => {
    if (disposed || saveInFlight || connectInFlight || !connectedHostId || !pendingValue) return;
    if (checkInFlightFor === connectedHostId) return;
    void runCheck(connectedHostId, pendingValue.label, attemptGeneration);
  });

  function clearFollowup(li: HTMLLIElement): void {
    li.querySelector(".first-run-suggestion-followup")?.remove();
  }

  /** Box and message are the same in both follow-up boxes; only the tint and
   * what follows the message differ. `role="status"` and
   * `aria-live="polite"` stay on the message. */
  function followupBox(message: string, danger: boolean): { box: HTMLDivElement; note: HTMLParagraphElement } {
    const box = document.createElement("div");
    box.className = danger
      ? "first-run-suggestion-followup first-run-suggestion-followup--error"
      : "first-run-suggestion-followup";
    const note = document.createElement("p");
    note.className = "first-run-followup-message";
    note.setAttribute("role", "status");
    note.setAttribute("aria-live", "polite");
    note.textContent = message;
    box.appendChild(note);
    return { box, note };
  }

  /** First-run spec 2026-11-15 §3.2: from both follow-up boxes, "Edit
   * details" leads into the form, prefilled with what the suggestion had.
   * Otherwise a wrong user, port or key would leave only "Retry" with the
   * same values, or the empty form to type everything again.
   *
   * ssh-agent is not preselected: it came from the suggestion because the
   * suggestion named no key, not from a choice. The form then preselects as
   * always (the first key found, otherwise the placeholder).
   *
   * The values come from the suggestion itself, not from the last attempt:
   * after an entry in the follow-up field, the attempt carries the typed
   * password or passphrase and the sign-in method of that field. A rejected
   * secret does not belong prefilled in a form. */
  function editDetailsButton(source: Extract<ConnectSource, { kind: "suggestion" }>): HTMLButtonElement {
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "btn btn--text btn--row first-run-followup-edit";
    edit.textContent = t("firstRun.followup.edit");
    edit.addEventListener("click", () => {
      if (disposed || connectInFlight) return;
      clearFollowup(source.li);
      const suggested = valueFromSuggestion(source.host);
      const initial: Partial<HostFormValue> = {};
      if (suggested !== null) {
        initial.label = suggested.label;
        initial.hostname = suggested.hostname;
        initial.user = suggested.user;
        initial.port = suggested.port;
        if (suggested.auth.kind === "key") initial.auth = suggested.auth;
      }
      openForm(initial, "hostname");
    });
    return edit;
  }

  /** UI v2 spec §9.3: a field under the row, and Connect again with the
   * secret. The sign-in method comes from the suggestion, not from a saved
   * host.
   *
   * The label says what is asked here (first-run spec 2026-11-15 §3.3): the
   * passphrase is needed at this point, not "only needed if the stored key
   * has one" as in the sidebar; and after a failed agent (`instead`) the
   * password is another sign-in method, not a missing field. */
  function showCredentialFollowup(
    source: Extract<ConnectSource, { kind: "suggestion" }>,
    value: HostFormValue,
    kind: "passphrase" | "password",
    message: string,
    instead: boolean,
  ): void {
    const { box } = followupBox(message, false);
    const field = buildCredentialField({
      kind,
      label:
        kind === "passphrase"
          ? t("firstRun.followup.passphrase.label")
          : instead
            ? t("firstRun.followup.passwordInstead.label", { user: value.user })
            : undefined,
    });
    box.appendChild(field.root);
    const submit = document.createElement("button");
    submit.type = "button";
    submit.className = "btn btn--primary btn--row";
    submit.textContent = t("connect.submit");
    const go = () => {
      if (disposed || connectInFlight) return;
      const secret = field.value();
      if (secret === undefined) {
        field.input.focus();
        return;
      }
      const next: HostFormValue =
        kind === "passphrase" && value.auth.kind === "key"
          ? { ...value, auth: { ...value.auth, passphrase: secret } }
          : { ...value, auth: { kind: "password", password: secret } };
      void connect(next, source);
    };
    submit.addEventListener("click", go);
    field.input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        go();
      }
    });
    const acts = document.createElement("div");
    acts.className = "acts";
    acts.append(submit, editDetailsButton(source));
    box.appendChild(acts);
    source.li.appendChild(box);
    field.input.focus();
  }

  /** Every failure that does not ask for a secret (`host_unreachable`,
   * `host_key_rejected`, `host_key_changed`, `auth_rejected` after a key or a password, the
   * `connect_*` codes, `other`, an error without a code) gets an error box in
   * the row with Retry, Edit details and Copy diagnostics (UI v2 spec §9.3;
   * Edit details from first-run spec 2026-11-15 §3.2). `text` is the sentence
   * for the user, `message` the backend's raw text for the diagnostics (UX
   * spec §10). */
  function showErrorFollowup(
    source: Extract<ConnectSource, { kind: "suggestion" }>,
    value: HostFormValue,
    text: string,
    message: string,
    keyChanged = false,
  ): void {
    const { box, note } = followupBox(text, true);
    const acts = document.createElement("div");
    acts.className = "acts";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "btn btn--secondary btn--row";
    retry.textContent = t("sidebar.notice.retry");
    retry.addEventListener("click", () => {
      if (disposed || connectInFlight) return;
      void connect(value, source);
    });
    acts.appendChild(retry);
    // A changed host key: "Remove old key", as in the sidebar
    // (design 2026-12-19 §6).
    if (keyChanged) addKeyRemoval(acts, box, source, value, note, () => retry.focus());
    acts.appendChild(editDetailsButton(source));
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "btn btn--text btn--row";
    copy.textContent = t("sidebar.notice.copyDiagnostics");
    copy.addEventListener("click", () => {
      if (!navigator.clipboard) return;
      void navigator.clipboard.writeText(`${appVersionLine()}\n${message}`).catch(() => {});
    });
    acts.appendChild(copy);
    box.appendChild(acts);
    source.li.appendChild(box);
    retry.focus();
  }

  /** "Remove old key…" for a changed host key (design 2026-12-19 §6): the
   * button goes into `acts`, which hides while its question (in `container`)
   * is open. Once there is nothing to remove, the button goes and
   * `fallbackFocus` takes the focus; after Cancel or an error it stays, to
   * try again. */
  function addKeyRemoval(
    acts: HTMLElement,
    container: HTMLElement,
    source: ConnectSource,
    value: HostFormValue,
    note: HTMLElement,
    fallbackFocus: () => void,
  ): void {
    const removeKey = document.createElement("button");
    removeKey.type = "button";
    removeKey.className = "btn btn--secondary btn--row";
    removeKey.textContent = t("hostKeyRemove.open");
    removeKey.addEventListener("click", () => {
      if (disposed || connectInFlight || !card.contains(removeKey) || container.querySelector(".first-run-forget-key")) return;
      acts.hidden = true;
      container.appendChild(forgetKeyConfirm(source, value, note, (outcome) => {
        acts.hidden = false;
        if (outcome !== "nothing") {
          removeKey.focus();
          return;
        }
        removeKey.remove();
        fallbackFocus();
      }));
    });
    acts.appendChild(removeKey);
  }

  /** The question before "Remove old key", the same words as in the
   * sidebar. "Remove key" removes the host's entries; with a line removed the
   * attempt runs again and the host key question follows. While the call
   * runs, a flag and `aria-disabled` hold the bar, not `disabled`: the focus
   * must stay on the button. */
  function forgetKeyConfirm(
    source: ConnectSource,
    value: HostFormValue,
    note: HTMLElement,
    done: (outcome: "cancel" | "error" | "nothing") => void,
  ): HTMLElement {
    const bar = document.createElement("div");
    bar.className = "first-run-forget-key";
    // A number, not the alias: an ID must not contain a space, and the list
    // in `aria-describedby` is split at spaces.
    const n = ++forgetKeyQuestions;
    const question = document.createElement("strong");
    question.id = `ab-first-run-forget-q-${n}`;
    const address = knownHostsName(value.hostname, value.port);
    const host = value.label === value.hostname || value.label === address ? address : `${value.label} (${address})`;
    question.textContent = t("hostKeyRemove.question", { host });
    const explanation = document.createElement("p");
    explanation.id = `ab-first-run-forget-n-${n}`;
    explanation.textContent = t(isAndroid() ? "hostKeyRemove.privateNote" : "hostKeyRemove.note");
    const acts = document.createElement("div");
    acts.className = "acts";
    const describedBy = `${question.id} ${explanation.id}`;
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn btn--secondary btn--row";
    cancel.textContent = t("hostKeyRemove.cancel");
    cancel.setAttribute("aria-describedby", describedBy);
    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "btn btn--danger btn--row";
    confirm.textContent = t("hostKeyRemove.confirm");
    confirm.setAttribute("aria-describedby", describedBy);
    const finish = (outcome: "cancel" | "error" | "nothing") => {
      bar.remove();
      done(outcome);
    };
    cancel.addEventListener("click", () => {
      if (!keyRemovalInFlight) finish("cancel");
    });
    bar.addEventListener("keydown", (event) => {
      if (keyRemovalInFlight) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        finish("cancel");
      } else if (event.key === "Tab") {
        // Leaving the question with Tab answers it with "no", as in the
        // sidebar.
        finish("cancel");
      }
    });
    const revision = formRevision;
    const isCurrent = () => !disposed && card.contains(bar) && (source.kind !== "form" || revision === formRevision);
    confirm.addEventListener("click", async () => {
      if (!isCurrent() || keyRemovalInFlight || connectInFlight) return;
      keyRemovalInFlight = true;
      hostFormHandle?.setSubmitDisabled(true);
      confirm.setAttribute("aria-disabled", "true");
      cancel.setAttribute("aria-disabled", "true");
      let removed: number;
      try {
        ({ removed } = await invoke<{ removed: number }>("forget_host_key", { hostname: value.hostname, port: value.port }));
      } catch (error) {
        if (isCurrent()) {
          note.textContent = String(error);
          finish("error");
        }
        return;
      } finally {
        keyRemovalInFlight = false;
        if (!disposed) hostFormHandle?.setSubmitDisabled(false);
      }
      if (!isCurrent()) return;
      if (removed > 0) {
        bar.remove();
        void connect(value, source);
        return;
      }
      note.textContent = t(isAndroid() ? "hostKeyRemove.privateNothing" : "hostKeyRemove.nothing", { host: address });
      finish("nothing");
    });
    acts.append(cancel, confirm);
    bar.append(question, explanation, acts);
    queueMicrotask(() => cancel.focus());
    return bar;
  }

  function resetPreflight(): void {
    preflightReady = false;
    continueButton.hidden = true;
    recheckButton.hidden = true;
    preflightBlocked.hidden = true;
    preflightBlocked.textContent = "";
    preflightWarning.hidden = true;
    preflightWarning.textContent = "";
    // The list and the heading too: after a failed `run_preflight`, "Running
    // checks…" and "Checking {alias}" would otherwise remain above the error
    // message, though nothing runs any more.
    preflightList.replaceChildren();
    preflightHeading.textContent = t("firstRun.preflight.heading");
  }

  function renderPreflight(report: PreflightReportPayload, alias: string): void {
    preflightReady = !report.blocking_problem;
    // First-run spec 2026-11-15 §4.2: the check is over. "Checking the host…"
    // in the status line and "Checking {alias}" in the heading would
    // otherwise still claim it runs; the heading names the result instead.
    statusEl.textContent = "";
    preflightHeading.textContent = t(preflightReady ? "firstRun.preflight.ready" : "firstRun.preflight.notReady", {
      alias,
    });
    preflightList.replaceChildren();
    // The system comes before the tools: it decides which tools are checked
    // at all (host platforms spec 2026-12-12 §4.2).
    const platformName = PLATFORM_NAMES[report.platform];
    if (platformName) {
      preflightList.appendChild(checkRow(t("firstRun.preflight.system"), report.platform_ok, t(platformName)));
    }
    if (report.tools_checked) {
      // tmux first among the tools: a new host most often fails on it
      // (first-run spec 2026-11-15 §4.2), and the list behind "What gets
      // checked" names it first among them as well.
      preflightList.appendChild(
        checkRow(
          t("firstRun.preflight.tmux"),
          report.tmux_ok,
          report.tmux_version === null ? undefined : t("firstRun.preflight.tmuxFound", { version: report.tmux_version }),
        ),
      );
      preflightList.appendChild(checkRow(t("firstRun.preflight.base64"), report.has_base64));
      preflightList.appendChild(
        checkRow(t("firstRun.preflight.socketDir"), report.socket_dir_writable),
      );
    }
    if (report.platform === "windows") {
      const version = report.psmux_version ?? null;
      preflightList.appendChild(
        checkRow(
          t("firstRun.preflight.psmux"),
          report.psmux_ok === true,
          version === null ? undefined : t("firstRun.preflight.tmuxFound", { version }),
        ),
      );
      preflightList.appendChild(
        checkRow(t("firstRun.preflight.account"), report.account_ok === true ? true : "warn"),
      );
    }
    if (report.warning) {
      preflightWarning.textContent = t("firstRun.preflight.warning", { message: report.warning });
      preflightWarning.hidden = false;
    } else {
      preflightWarning.hidden = true;
      preflightWarning.textContent = "";
    }

    if (report.blocking_problem) {
      preflightBlocked.textContent = t("firstRun.preflight.blocked", {
        message: report.blocking_problem,
      });
      preflightBlocked.hidden = false;
      continueButton.hidden = true;
      recheckButton.hidden = false;
    } else {
      preflightBlocked.hidden = true;
      preflightBlocked.textContent = "";
      continueButton.hidden = false;
      recheckButton.hidden = true;
    }
    // UI v2 spec §9.3 as changed by first-run spec 2026-11-15 §4.1: the focus
    // goes to the button that comes next. After a clean report that is "Save
    // host", after a blocking problem "Check again" (the user fixes the
    // problem on the host and then asks again). Only AFTER the `hidden`
    // changes above: a hidden control takes no focus.
    if (report.blocking_problem) recheckButton.focus();
    else continueButton.focus();
  }

  backButton.addEventListener("click", () => {
    goBack();
  });

  /** Releases this view's reservation or established SSH connection, best
   * effort, the same pattern as `onDisconnectHost()` in `main.ts`.
   *
   * Called from `goBack()` AND `dispose()`: the ways out of the overlay, its
   * close button and the Escape handler on the document (`closeDialog()` in
   * `dialog.ts`), go through `dispose()` only. Escape during the check after
   * a successful `connect_host` would otherwise leave a complete russh
   * session behind, still sending keepalives, and out of reach: no sidebar
   * row and no `AppState` host carries its runtime ID, so nothing else in the
   * frontend could close it. Each repetition would leak another.
   *
   * Fire and forget instead of `await`: `dispose()` is synchronous (the
   * interface of `FirstRunHandle`) and cannot wait, and there is no result to
   * look at anyway; `disconnect_host_impl` is idempotent. */
  function releaseConnection(): void {
    ++attemptGeneration;
    resetPreflight();
    const idToClose = connectedHostId;
    connectedHostId = null;
    pendingValue = null;
    if (!idToClose) return;
    options.onRuntimeOwnershipChange?.(idToClose, false);
    void invoke("disconnect_host", { hostId: idToClose }).catch(() => {});
  }

  /** Leads from the check, whatever its result, back to where the attempt
   * began (the suggestion list or the form) AND closes the SSH connection
   * that is already open. */
  function goBack(): void {
    // The save is the last step of this attempt, and while it runs "Back"
    // does nothing: it must not trade a connection that is being saved for
    // another attempt. Dispose still works and cleans up.
    if (disposed || saveInFlight || connectInFlight) return;
    releaseConnection();

    preflightSection.hidden = true;
    preflightBlocked.hidden = true;
    preflightBlocked.textContent = "";
    preflightList.replaceChildren();
    // The next attempt may check ANOTHER host; until then the heading shows
    // the neutral text again.
    preflightHeading.textContent = t("firstRun.preflight.heading");
    // The reverse of the success path in `connect()`: back to where the
    // attempt began. Heading, list and intro sentence come back as they were
    // at mount (`showEntry`). Only the toggle depends on suggestions: without
    // them there is nothing to toggle, and the form was open from the start.
    // The form itself comes back only if the attempt came from it.
    const hadSuggestions = lastSuggestions.length > 0;
    showEntry();
    manualToggle.hidden = !hadSuggestions;
    hostFormContainer.hidden = lastSource?.kind !== "form";
    // `aria-expanded` follows what is really visible; otherwise the toggle
    // would still claim "expanded" after an attempt from a suggestion, while
    // the form is collapsed.
    manualToggle.setAttribute("aria-expanded", String(!hostFormContainer.hidden));
    statusEl.textContent = "";
    clearFormError();
    // The focus returns to where the attempt began. Only HERE, after the
    // `hidden` changes above: the Connect button is in the suggestion list,
    // which was hidden until `showEntry()`.
    if (lastSource?.kind === "suggestion") lastSource.button.focus();
    else hostFormContainer.querySelector<HTMLElement>("[name=hostname]")?.focus();
  }

  continueButton.addEventListener("click", () => {
    void finishAndPersist();
  });

  async function finishAndPersist(): Promise<void> {
    if (disposed || saveInFlight || !preflightReady || !connectedHostId || !pendingValue) return;
    const attempt = attemptGeneration;
    const handedOverHostId = connectedHostId;
    const value = pendingValue;
    saveInFlight = true;
    continueButton.disabled = true;
    backButton.disabled = true;
    clearFormError();
    try {
      const entry = await invoke<HostEntry>("add_host", {
        entry: {
          label: value.label,
          hostname: value.hostname,
          user: value.user,
          port: value.port,
          tmux_socket: null,
          history_limit: null,
          key_path: value.auth.kind === "key" ? value.auth.path : null,
          // MVP spec §4.8: without this field `add_host_impl` would derive
          // the sign-in method from `key_path`, and a host connected with a
          // password would silently fall back to ssh-agent after the next
          // start. The values of `AuthChoice.kind` (`host-form.ts`) are those
          // of `AuthKind` in Rust.
          auth_kind: value.auth.kind,
          // Standard-socket spec 2026-10-25 §10, item 1: on by default.
          show_default_socket: value.showDefaultSocket ?? true,
        },
      });
      if (disposed || attempt !== attemptGeneration || connectedHostId !== handedOverHostId) {
        // The host is saved all the same: `add_host` has written
        // `settings.toml`. Nothing can be handed over any more, since
        // `releaseConnection()` closed the connection on dispose, so the
        // caller only learns of the entry.
        options.onHostSaved?.(entry);
        return;
      }
      // The handover of ownership, EXACTLY HERE: before the callback, and
      // only on the success path. In main.ts `onHostReady` leads straight to
      // a `dispose()` of this view (through `closeDialog()` for the "Add
      // host" overlay, through `ensureGridMounted()` for the first run in the
      // grid area). If `connectedHostId` were still set then, the
      // `releaseConnection()` in `dispose()` would close the very connection
      // the caller has just taken over: the sidebar would show the host as
      // connected while its russh session is already dead.
      // If `add_host` fails instead (catch below), ownership stays here, and
      // "Back" or Escape still have to release the connection.
      connectedHostId = null;
      pendingValue = null;
      preflightReady = false;
      const secret = specFieldsFromAuth(value.auth);
      options.onHostReady(handedOverHostId, entry, secret.passphrase !== null || secret.password !== null);
    } catch (error) {
      if (disposed) return;
      // An error of the settings file: the backend names the path and the
      // cause in a full sentence (UX spec §9.2), which is shown here without a
      // second sentence, as when the hosts are loaded. A connection text would
      // be wrong: the host is connected.
      errorEl.textContent = String(error);
    } finally {
      saveInFlight = false;
      if (!disposed) {
        continueButton.disabled = false;
        backButton.disabled = false;
      }
    }
  }

  void loadInitialData();

  return {
    dispose() {
      disposed = true;
      // See `releaseConnection()`: the same cleanup as the "Back" button.
      // Without it, every way out of this view that does NOT go through
      // "Back" would leak an open SSH connection.
      releaseConnection();
      hostFormHandle?.dispose();
      container.replaceChildren();
    },
  };
}
