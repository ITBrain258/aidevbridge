// @vitest-environment node

// `GROK_IDLE_REASON` recognizes Grok's Idle by the backend's reason. This test
// checks that the reason appears verbatim in the Rust source. If it changes on
// one side only, it shows here, instead of a Grok session silently counting as
// finished while it still works.

// `node:fs` is a Node built-in module; `tsconfig.json` loads no Node types,
// but Vitest runs the tests under Node. As in `capacity-errors.contract.test.ts`.
// @ts-expect-error 'node:fs' is a Node built-in module, see the comment above
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { GROK_IDLE_REASON } from "./attention";

it("the reason of Grok's Idle is the one the backend gives", () => {
  const rust: string = readFileSync("src-tauri/src/status/title.rs", "utf-8");
  expect(rust).toContain(`(StatusKind::Idle, "${GROK_IDLE_REASON}")`);
});
