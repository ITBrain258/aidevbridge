import { describe, expect, it } from "vitest";
import { buildCredentialField } from "./credential-field";

describe("credential-field (UI v2 spec §9.3, §11.3)", () => {
  it("builds a password field without autofill, with a label and a focus key", () => {
    const field = buildCredentialField({ kind: "password", focusKey: "host:h1:password" });
    expect(field.kind).toBe("password");
    expect(field.root.tagName).toBe("LABEL");
    expect(field.root.classList.contains("host-notice-passphrase")).toBe(true);
    expect(field.root.textContent).toBe("Password");
    expect(field.input.type).toBe("password");
    expect(field.input.name).toBe("password");
    expect(field.input.autocomplete).toBe("off");
    expect(field.input.dataset.focusKey).toBe("host:h1:password");
    expect(field.root.contains(field.input)).toBe(true);
  });

  it("passphrase: its own label and name; no data attribute without focusKey", () => {
    const field = buildCredentialField({ kind: "passphrase" });
    expect(field.root.textContent).toBe("Key passphrase (only needed if the stored key has one)");
    expect(field.input.name).toBe("passphrase");
    expect(field.input.dataset.focusKey).toBeUndefined();
  });

  // First-run spec 2026-11-15 §3.3: a caller that shows the field where the
  // default label would contradict the message above it passes its own.
  it("a label passed in replaces the one for the kind; the field keeps its name and type", () => {
    const field = buildCredentialField({ kind: "passphrase", label: "Passphrase for this key" });
    expect(field.root.textContent).toBe("Passphrase for this key");
    expect(field.input.name).toBe("passphrase");
    expect(field.input.type).toBe("password");
  });

  it("value() is undefined for an empty field and the text otherwise", () => {
    const field = buildCredentialField({ kind: "password" });
    expect(field.value()).toBeUndefined();
    field.input.value = "s3cret";
    expect(field.value()).toBe("s3cret");
  });
});
