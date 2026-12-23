// The window run: the real app on Windows against a real test host, step by
// step (steps.mjs) and without a person. It stands in for the hand checks
// that a machine can do (docs/abnahme-handarbeit.md) and runs before a
// release:
//
//   node scripts/window-run/run.mjs [path of the app]
//
// The app is a debug build with the interface in it:
//   npm run build
//   cargo build --locked --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol
// A release build ignores the test variables; the run notices that and stops.
//
// The host and the accounts come from the variables of the live tests
// (CONTRIBUTING.md): AIDEVBRIDGE_TEST_HOST, AIDEVBRIDGE_TEST_USER and, for
// the password step, AIDEVBRIDGE_VM_PASSWORD_USER and AIDEVBRIDGE_VM_PASSWORD.
// AIDEVBRIDGE_TEST_KEY names the key file, which must be in ~/.ssh with its
// .pub file. Use an account that is there for tests only.
//
// The run makes its own tmux sockets and removes them, and it takes its
// entries out of ~/.ssh/known_hosts again. After a failed step a picture of
// the window and the app's log stay in the folder it prints.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startApp } from "./app.mjs";
import { guardKnownHosts, sshTo, startProxy } from "./host.mjs";
import { steps } from "./steps.mjs";

const { env } = process;
const root = resolve(import.meta.dirname, "..", "..");
const exe = resolve(process.argv[2] ?? join(root, "target", "debug", "aidevbridge.exe"));

/** @param {string} name */
function required(name) {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set (see the head of this file)`);
  return value;
}

if (process.platform !== "win32") throw new Error("the window run drives WebView2 and needs Windows");
if (!existsSync(exe)) throw new Error(`no app at ${exe}`);
const account = {
  host: required("AIDEVBRIDGE_TEST_HOST"),
  user: required("AIDEVBRIDGE_TEST_USER"),
  key: (env.AIDEVBRIDGE_TEST_KEY ?? join(homedir(), ".ssh", "id_ed25519")).replaceAll("\\", "/"),
  password: env.AIDEVBRIDGE_VM_PASSWORD,
  passwordUser: env.AIDEVBRIDGE_VM_PASSWORD_USER,
};

const id = `abwindow_${randomBytes(4).toString("hex")}`;
const sockets = { app: `${id}_app`, plain: `${id}_plain` };
const remoteDir = `/tmp/${id}`;
const dir = mkdtempSync(join(tmpdir(), "aidevbridge-window-"));
mkdirSync(join(dir, "settings"));

const ssh = sshTo(account);
await ssh(`mkdir -m 700 ${remoteDir}`);
const proxies = { first: await startProxy(account.host), second: await startProxy(account.host) };
const knownHosts = guardKnownHosts([proxies.first.port, proxies.second.port]);
/** @type {string[]} */
const problems = [];
const start = () => startApp({ exe, dir, sockets, onProblem: (text) => problems.push(text) });

let failed = 0;
let skipped = 0;
let app = await start().catch((error) => {
  console.log(`FAIL  the start of the app\n        ${error.message}`);
  failed++;
  return null;
});

/** Everything that must happen however the run ends. */
async function cleanUp() {
  await app?.close();
  app = null;
  const known = knownHosts.restore();
  proxies.first.close();
  proxies.second.close();
  if (!known) console.log("note: ~/.ssh/known_hosts got other new lines during the run; they are kept");
  // The run's own names only.
  await ssh(
    [
      ...Object.values(sockets).flatMap((name) => [`tmux -L ${name} kill-server 2>/dev/null`, `rm -f /tmp/tmux-$(id -u)/${name}`]),
      `rm -rf ${remoteDir}`,
      "true",
    ].join("; "),
  );
}

process.once("SIGINT", () => void cleanUp().finally(() => process.exit(130)));

try {
  if (app) {
    const run = {
      app,
      ssh,
      account,
      sockets,
      remoteDir,
      proxies,
      knownHosts,
      dir,
      problems,
      async restart() {
        const clean = await run.app.close();
        app = null;
        if (!clean) throw new Error("the app did not end by itself after its window was closed");
        app = run.app = await start();
      },
    };
    for (const [i, step] of steps.entries()) {
      const began = Date.now();
      const seconds = () => `${((Date.now() - began) / 1000).toFixed(1)} s`;
      try {
        const reason = await step.run(run);
        // A message nobody expected fails the step it came up in.
        const banner = await run.app.ask("words", ".global-error-banner");
        if (banner) throw new Error(`the app shows an error: ${banner}`);
        if (reason) skipped++;
        console.log(reason ? `skip  ${step.name}\n        ${reason}` : `ok    ${step.name} (${seconds()})`);
      } catch (error) {
        failed++;
        console.log(`FAIL  ${step.name} (${seconds()})\n        ${String(error.message).replaceAll("\n", "\n        ")}`);
        if (problems.length > 0) console.log(`        errors in the page: ${problems.join("; ")}`);
        await run.app.picture(join(dir, "failed.png")).catch(() => {});
        // Each step builds on the one before it.
        console.log(`not run: ${steps.length - i - 1} later steps`);
        break;
      }
    }
  }
} finally {
  await cleanUp();
}
if (failed > 0) console.log(`FAILED; picture and log in ${dir}`);
else {
  console.log(`passed${skipped > 0 ? `, ${skipped} skipped` : ""}`);
  // The processes of WebView2 end a moment after the app.
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}
process.exit(failed > 0 ? 1 : 0);
