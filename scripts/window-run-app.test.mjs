import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertWindowBuild, isDebugBuild, startApp, windowRunEnvironment } from "./window-run/app.mjs";
import { fingerprint, helperKnownHosts, runKnownHosts, sshTo } from "./window-run/host.mjs";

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

test("the window run refuses an old debug build before the app can use the user's host keys", () => {
  const marker = Buffer.from("AIDEVBRIDGE_KNOWN_HOSTS");
  assert.throws(() => assertWindowBuild(program(3)), /AIDEVBRIDGE_KNOWN_HOSTS/);
  assert.throws(() => assertWindowBuild(Buffer.concat([program(2), marker])), /debug build/);
  assert.doesNotThrow(() => assertWindowBuild(Buffer.concat([program(3), marker])));
});

test("start and restart reject an incompatible app before creating logs or changing its profile", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "window-build-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exe = join(dir, "old-build.bin");
  writeFileSync(exe, program(3));
  const profile = join(dir, "webview2", "EBWebView");
  mkdirSync(profile, { recursive: true });
  const port = join(profile, "DevToolsActivePort");
  writeFileSync(port, "unchanged");
  await assert.rejects(startApp({ exe, dir, sockets: { app: "testapp", plain: "testplain" }, onProblem: assert.fail }), /AIDEVBRIDGE_KNOWN_HOSTS/);
  assert.equal(readFileSync(port, "utf8"), "unchanged");
  assert.equal(existsSync(join(dir, "stdout.txt")), false);
});

test("the app and the SSH helper have separate host files across restarts, including a key change", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "window run "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "settings"));
  const unrelated = join(dir, "other_known_hosts");
  const previous = "[127.0.0.1]:49153 key-type previous\n";
  writeFileSync(unrelated, previous);
  writeFileSync(`${unrelated}.old`, "previous backup");
  const inherited = {
    AIDEVBRIDGE_KNOWN_HOSTS: unrelated,
    aidevbridge_known_hosts: unrelated,
    AIDEVBRIDGE_LEGACY_SETTINGS_DIR: dir,
    AIDEVBRIDGE_VM_PASSWORD: "test password",
    PATH: "bin",
  };
  const env = windowRunEnvironment(dir, { app: "testapp", plain: "testplain" }, inherited);
  assert.equal(env.AIDEVBRIDGE_SETTINGS_DIR, join(dir, "settings"));
  assert.equal(env.AIDEVBRIDGE_KNOWN_HOSTS, join(dir, "settings", "known_hosts"));
  assert.equal(env.PATH, "bin");
  assert.ok(!("aidevbridge_known_hosts" in env));
  assert.ok(!("AIDEVBRIDGE_VM_PASSWORD" in env));
  assert.ok(!("AIDEVBRIDGE_LEGACY_SETTINGS_DIR" in env));
  const helper = helperKnownHosts(dir, "test-host", "host-key");
  assert.equal(existsSync(env.AIDEVBRIDGE_KNOWN_HOSTS), false);
  writeFileSync(env.AIDEVBRIDGE_KNOWN_HOSTS, "[127.0.0.1]:49153 key-type first\n[127.0.0.1]:49154 key-type second\n");
  const hosts = runKnownHosts(dir);
  hosts.replaceKey(49153, "key-type changed");
  assert.deepEqual(runKnownHosts(dir).entries(), ["[127.0.0.1]:49153 key-type changed", "[127.0.0.1]:49154 key-type second"]);
  assert.throws(() => hosts.replaceKey(49155, "key-type other"), /49155/);
  assert.equal(readFileSync(helper, "utf8"), "test-host ssh-ed25519 host-key\n");
  assert.equal(readFileSync(unrelated, "utf8"), previous);
  assert.equal(readFileSync(`${unrelated}.old`, "utf8"), "previous backup");
  assert.throws(() => runKnownHosts("relative"), /absolute/);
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

test("the SSH helper bounds the command after login and never needs stdin", async () => {
  const account = { host: "test.invalid", user: "tester", key: "test-key" };
  const ssh = sshTo(account, "test-pin", async (file, args, options) => {
    assert.equal(file, "ssh");
    assert.ok(args.includes("-n"));
    assert.ok(args.includes("StrictHostKeyChecking=yes"));
    assert.equal(args.at(-1), "tmux -V");
    assert.equal(options.timeout, 15_000);
    return { stdout: "tmux 3.6\n" };
  });
  assert.equal(await ssh("tmux -V"), "tmux 3.6");
});

test("SSH failures report the remote command without dumping the local invocation", async () => {
  for (const killed of [true, false]) {
    const ssh = sshTo({ host: "test.invalid", user: "tester", key: "test-key" }, "test-pin", async () => {
      throw Object.assign(new Error("ssh -i test-key tester@test.invalid"), { killed });
    });
    const detail = killed ? "SSH command timed out after 15 s" : "SSH command failed";
    await assert.rejects(ssh("tmux -V"), { message: "on the host: tmux -V\n" + detail });
  }
});
