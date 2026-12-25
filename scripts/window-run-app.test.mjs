import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isDebugBuild } from "./window-run/app.mjs";
import { fingerprint } from "./window-run/host.mjs";

/** The smallest head of a Windows program with this subsystem.
 * @param {number} subsystem */
function program(subsystem) {
  const bytes = Buffer.alloc(0x200);
  bytes.write("MZ", 0, "latin1");
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write("PE\0\0", 0x80, "latin1");
  bytes.writeUInt16LE(subsystem, 0x80 + 4 + 20 + 68);
  return bytes;
}

test("the window run takes a debug build and refuses a release build", () => {
  assert.equal(isDebugBuild(program(3)), true);
  assert.equal(isDebugBuild(program(2)), false);
});

test("the window run refuses what is no Windows program", () => {
  assert.equal(isDebugBuild(Buffer.alloc(0)), false);
  assert.equal(isDebugBuild(Buffer.from("MZ")), false);
  assert.equal(isDebugBuild(Buffer.alloc(0x200)), false);
  const cut = program(3).subarray(0, 0x90);
  assert.equal(isDebugBuild(cut), false);
});

test("the window run names a host key as ssh-keygen does", () => {
  // A key pair made for this test and thrown away; the answer of `ssh-keygen -l`.
  assert.equal(
    fingerprint("AAAAC3NzaC1lZDI1NTE5AAAAIBo0Xr5lo0masuRooP/OMTnMVRZciWxRnkW1kPwiMeF5"),
    "SHA256:eHAfBiw5sN9kegIDht22QgVLyfUoE1sHmi6cAttptCo",
  );
});

test("only release builds of the app leave out the console", () => {
  const main = readFileSync(join(import.meta.dirname, "..", "src-tauri", "src", "main.rs"), "utf8");
  assert.match(main, /^#!\[cfg_attr\(not\(debug_assertions\), windows_subsystem = "windows"\)\]$/m);
});
