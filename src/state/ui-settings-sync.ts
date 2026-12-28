// Writes the [ui] fields of settings.toml (UX spec §6.7, §9.2): the terminal
// settings (`terminal-prefs`), "Restore hosts and terminals", the sidebar
// width (UX spec §7.8), "Icon rail when collapsed" (sidebar spec 2026-11-14
// §2.3) and "Notify when a session starts waiting" (notification spec
// 2026-12-23). The theme has its own path (`persistTheme` in
// `state/ui-settings.ts`), and the workspace has its own writer
// (`state/workspace.ts`).
//
// One field table decides everything about fields: which exist, how a value
// is checked (numbers as integers -- `ui_settings` refuses fractions) and
// where a field lives in `terminal-prefs`. The write is sent 500 ms after the
// last change, as a patch with only the fields that settings.toml does not
// hold yet as far as we know (`stored`: from loading and from every successful
// write). That keeps out the echo of loading and every change that is undone
// before the write, and without a loaded state no untouched field is
// included -- its default would overwrite the file.
import { clampFontSize, type TerminalPrefs } from "../terminal-prefs";
import type { UiSettingsDto } from "../views/types";

/** UX spec §6.7, §9.2: quiet time before the write -- one turn of the wheel
 * with Ctrl or a held Ctrl+= writes once, not once per step. */
export const UI_SETTINGS_PERSIST_MS = 500;

/** The [ui] fields of this writer. */
export type UiField =
  | "terminal_font_size"
  | "copy_on_select"
  | "ctrl_cv_clipboard"
  | "right_click"
  | "restore_workspace"
  | "sidebar_width"
  | "screen_reader_mode"
  | "sidebar_rail"
  | "notify_waiting";

/** A part of the [ui] fields, as `ui_settings` accepts it as a patch. */
export type UiFieldsPatch = { [F in UiField]?: UiSettingsDto[F] };

interface FieldSpec<F extends UiField> {
  /** Checks a value from an answer or from a caller; `undefined` means
   * unusable. */
  accept(value: unknown): UiSettingsDto[F] | undefined;
  /** Only for fields from `terminal-prefs`: how to read and write them
   * there. */
  pref?: {
    read(prefs: Readonly<TerminalPrefs>): UiSettingsDto[F];
    write(value: UiSettingsDto[F]): Partial<TerminalPrefs>;
  };
}

function acceptBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/** The one table of the fields. */
const FIELDS: { readonly [F in UiField]: FieldSpec<F> } = {
  terminal_font_size: {
    // An integer from 10 to 20, as `setTerminalPrefs` keeps it.
    accept: (value) => (typeof value === "number" ? clampFontSize(value) : undefined),
    pref: { read: (prefs) => prefs.fontSize, write: (value) => ({ fontSize: value }) },
  },
  copy_on_select: {
    accept: acceptBoolean,
    pref: { read: (prefs) => prefs.copyOnSelect, write: (value) => ({ copyOnSelect: value }) },
  },
  ctrl_cv_clipboard: {
    accept: acceptBoolean,
    pref: { read: (prefs) => prefs.ctrlCvClipboard, write: (value) => ({ ctrlCvClipboard: value }) },
  },
  right_click: {
    accept: (value) => (value === "menu" || value === "paste" ? value : undefined),
    pref: { read: (prefs) => prefs.rightClick, write: (value) => ({ rightClick: value }) },
  },
  restore_workspace: { accept: acceptBoolean },
  sidebar_rail: { accept: acceptBoolean },
  notify_waiting: { accept: acceptBoolean },
  screen_reader_mode: {
    accept: acceptBoolean,
    pref: { read: (prefs) => prefs.screenReaderMode, write: (value) => ({ screenReaderMode: value }) },
  },
  // Integers only; the resize handle keeps the bounds of the display (208 to
  // 480, `views/sidebar-resize.ts`). Rust sets anything outside 200 to 480 to
  // 240.
  sidebar_width: {
    accept: (value) => (typeof value === "number" && Number.isFinite(value) ? Math.round(value) : undefined),
  },
};

const FIELD_NAMES = Object.keys(FIELDS) as UiField[];

function put<F extends UiField>(target: UiFieldsPatch, field: F, value: UiSettingsDto[F]): void {
  target[field] = value;
}

/** What an answer of `ui_settings` holds for this writer. */
export interface StoredUi {
  /** The usable [ui] fields. */
  fields: UiFieldsPatch;
  /** The same values as a patch for `setTerminalPrefs`. */
  prefs: Partial<TerminalPrefs>;
}

export interface UiSettingsSync {
  /** Records an answer of `ui_settings` as the stored state. Call
   * `setTerminalPrefs(prefs)` only after it; then its echo writes nothing. */
  applyStored(dto: Partial<UiSettingsDto>): StoredUi;
  /** Plans the fields from `terminal-prefs` in which `next` differs from
   * `previous`. */
  prefsChanged(previous: Readonly<TerminalPrefs>, next: Readonly<TerminalPrefs>): void;
  /** Plans a single field; numbers are sent as integers, an unusable value
   * is dropped. */
  schedule<F extends UiField>(field: F, value: UiSettingsDto[F]): void;
  /** Drops a pending write. */
  dispose(): void;
}

/** `write` sends a patch (in the app, `invoke("ui_settings", { patch })`). */
export function createUiSettingsSync(
  write: (patch: UiFieldsPatch) => Promise<unknown>,
  delayMs = UI_SETTINGS_PERSIST_MS,
): UiSettingsSync {
  // Controls are live while the initial read is in flight. A field stays
  // local even when its first write finishes before the read comes back.
  const chosen = new Set<UiField>();
  let stored: UiFieldsPatch = {};
  let pending: UiFieldsPatch = {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The write in progress; at most one at a time. */
  let writing: Promise<void> | null = null;

  function queue(patch: UiFieldsPatch): void {
    if (Object.keys(patch).length === 0) return;
    for (const field of FIELD_NAMES) if (patch[field] !== undefined) chosen.add(field);
    pending = { ...pending, ...patch };
    clearTimeout(timer);
    timer = setTimeout(flush, delayMs);
  }

  function copyIfUnsaved<F extends UiField>(patch: UiFieldsPatch, field: F): void {
    const value = pending[field];
    if (value !== undefined && value !== stored[field]) put(patch, field, value);
  }

  function flush(): void {
    timer = undefined;
    // Wait for the write in progress first, then compare with its result, as
    // the workspace writer does (`createWorkspaceWriter`): `stored` changes
    // only with the answer. A field set back to the old value meanwhile would
    // otherwise equal `stored` and never be written -- the file would keep
    // the value of the write in progress. If a new change has set the timer
    // meanwhile, that timer writes.
    if (writing !== null) {
      void writing.then(() => {
        if (timer === undefined) flush();
      });
      return;
    }
    const patch: UiFieldsPatch = {};
    for (const field of FIELD_NAMES) copyIfUnsaved(patch, field);
    pending = {};
    if (Object.keys(patch).length === 0) return;
    const done = write(patch).then(
      () => {
        stored = { ...stored, ...patch };
      },
      (error: unknown) => {
        // As with the theme: no banner, the setting holds until the next start.
        console.warn(`[settings] ui_settings write failed: ${String(error)}`);
      },
    );
    writing = done;
    void done.then(() => {
      if (writing === done) writing = null;
    });
  }

  function acceptStored<F extends UiField>(
    field: F,
    dto: Partial<UiSettingsDto>,
    result: StoredUi,
  ): void {
    const spec: FieldSpec<F> = FIELDS[field];
    const value = spec.accept(dto[field]);
    if (value === undefined) return;
    put(result.fields, field, value);
    if (spec.pref) Object.assign(result.prefs, spec.pref.write(value));
  }

  function diffPref<F extends UiField>(
    field: F,
    previous: Readonly<TerminalPrefs>,
    next: Readonly<TerminalPrefs>,
    patch: UiFieldsPatch,
  ): void {
    const pref = FIELDS[field].pref;
    if (!pref) return;
    const value = pref.read(next);
    if (value !== pref.read(previous)) put(patch, field, value);
  }

  return {
    applyStored(dto) {
      const result: StoredUi = { fields: {}, prefs: {} };
      for (const field of FIELD_NAMES) {
        if (!chosen.has(field)) acceptStored(field, dto, result);
      }
      stored = { ...stored, ...result.fields };
      return result;
    },
    prefsChanged(previous, next) {
      const patch: UiFieldsPatch = {};
      for (const field of FIELD_NAMES) diffPref(field, previous, next, patch);
      queue(patch);
    },
    schedule(field, value) {
      const accepted = FIELDS[field].accept(value);
      if (accepted === undefined) return;
      const patch: UiFieldsPatch = {};
      put(patch, field, accepted);
      queue(patch);
    },
    dispose() {
      clearTimeout(timer);
      timer = undefined;
      pending = {};
    },
  };
}
