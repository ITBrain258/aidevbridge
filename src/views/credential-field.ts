// The password or passphrase field (UI v2 spec §9.3, §11.3) for the host
// notice in the sidebar (sidebar.ts) and for the first run (first-run.ts).
// One module, so that both paths share the same field, the same default
// labels and the same rule for an empty field. Only the field is shared:
// unlike UI v2 spec §9.3, error text and submit stay with each caller
// (`buildHostNotice` in sidebar.ts, `showCredentialFollowup` in
// first-run.ts).
import { t } from "../i18n/t";
import type { TranslationKey } from "../i18n/t";

export type CredentialKind = "passphrase" | "password";

export interface CredentialFieldOptions {
  kind: CredentialKind;
  /** `data-focus-key` for the sidebar's focus restore; the first run leaves it out. */
  focusKey?: string;
  /** A label instead of the sidebar's default. The first run knows why it
   * asks and says so (first-run spec 2026-11-15 §3.3). */
  label?: string;
}

export interface CredentialField {
  readonly kind: CredentialKind;
  readonly root: HTMLLabelElement;
  readonly input: HTMLInputElement;
  /** The typed value, or `undefined` for an empty field -- an empty string
   * would be a GIVEN empty secret on the Rust side, not an omitted one. */
  value(): string | undefined;
}

const LABEL: Record<CredentialKind, TranslationKey> = {
  passphrase: "sidebar.notice.passphrase.label",
  password: "sidebar.notice.password.label",
};

export function buildCredentialField(opts: CredentialFieldOptions): CredentialField {
  const root = document.createElement("label");
  root.className = "host-notice-passphrase credential-field";
  root.textContent = opts.label ?? t(LABEL[opts.kind]);

  const input = document.createElement("input");
  input.type = "password";
  input.name = opts.kind;
  // No browser autofill for SSH secrets -- the WebView's password manager has
  // no business here.
  input.autocomplete = "off";
  if (opts.focusKey !== undefined) input.dataset.focusKey = opts.focusKey;
  root.appendChild(input);

  return {
    kind: opts.kind,
    root,
    input,
    value() {
      return input.value.length > 0 ? input.value : undefined;
    },
  };
}
