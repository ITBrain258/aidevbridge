// @vitest-environment node

// Spec 2026-10-19 §8.3: `CAPACITY_ERRORS` (grid.ts) recognizes the channel
// limits by the backend's raw texts. Rust tests pin their wording
// (`commands/terminal_ownership_tests.rs`, `connection/tests.rs`,
// `transport/operation_control.rs`,
// `transport/russh_transport/operation_tests.rs`). This test checks the other
// side: every entry appears verbatim as a string literal in the Rust sources.
// If a text changes on one side only, it shows here, instead of the message
// silently falling back to the general sentence. The coupling runs in this
// direction only, on purpose: Rust includes no TS files.

// `node:fs` and `node:path` are Node built-in modules and `process` is a Node
// global; `tsc` does not know them here: `tsconfig.json` loads no Node types
// (only `tsconfig.node.json` does, for the scripts and the Vite configs).
// Vitest runs the tests under Node, where they exist. The same pattern as in
// `terminal.test.ts`.
// @ts-expect-error 'node:fs' is a Node built-in module, see the comment above
import { readdirSync, readFileSync } from "node:fs";
// @ts-expect-error 'node:path' is a Node built-in module, see the comment above
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CAPACITY_ERRORS, SHELL_TERMINAL_ERRORS } from "./grid";

/** All Rust sources under `src-tauri/src`, tests included: they hold the
 * generated text the Rust tests compare against. The path is relative to
 * `cwd` as in `terminal.test.ts`; `vitest run` runs from the project root. */
function rustSources(): Array<{ file: string; text: string }> {
  // @ts-expect-error 'process' is a Node global, see the comment above
  const root: string = path.resolve(process.cwd(), "src-tauri/src");
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((file) => file.endsWith(".rs"));
  return files.map((file) => ({ file, text: readFileSync(path.join(root, file), "utf-8") as string }));
}

/** The entry as a Rust literal in double quotes. */
function rustLiteral(text: string): string {
  return `"${text.replace(/[\\"]/g, "\\$&")}"`;
}

describe("CAPACITY_ERRORS against the Rust sources", () => {
  const sources = rustSources();

  it("finds the Rust sources", () => {
    expect(sources.length).toBeGreaterThan(0);
    expect(CAPACITY_ERRORS.length).toBeGreaterThan(0);
  });

  it.each(CAPACITY_ERRORS)("%s appears verbatim in src-tauri/src", (text) => {
    const literal = rustLiteral(text);
    const files = sources.filter((source) => source.text.includes(literal)).map((source) => source.file);
    expect(files, `${literal} in src-tauri/src/**/*.rs`).not.toEqual([]);
  });
});

// The same coupling for the raw texts on which the message for a failed open
// names the host's shell as a possible cause (`SHELL_TERMINAL_ERRORS`,
// grid.ts).
describe("SHELL_TERMINAL_ERRORS against the Rust sources", () => {
  const sources = rustSources();

  it.each(SHELL_TERMINAL_ERRORS)("%s appears verbatim in src-tauri/src", (text) => {
    const literal = rustLiteral(text);
    const files = sources.filter((source) => source.text.includes(literal)).map((source) => source.file);
    expect(files, `${literal} in src-tauri/src/**/*.rs`).not.toEqual([]);
  });
});
