// The steps of the window run against a Windows host with psmux, in their
// order; as in steps.mjs, each one goes on where the step before it stopped.
import { strict as assert } from "node:assert";
import { sleep } from "./app.mjs";
import { HOST, addHost, checkLog, connected, tilesReady } from "./steps.mjs";

/** @typedef {import("./steps.mjs").Run} Run */

/** @param {Run} run */
const psmux = (run) => (/** @type {string} */ line) => run.ssh(`psmux -L ${run.sockets.app} ${line}`);

/** The screen of a session as the host has it.
 * @param {Run} run @param {string} session */
const screen = async (run, session) => (await psmux(run)(`capture-pane -p -t "=${session}"`)).split(/\r?\n/).map((line) => line.trim());

/** @param {Run} run */
const names = async (run) => (await psmux(run)('list-sessions -F "#{session_name}"')).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).sort().join();

/** Types a sum into a terminal and reads the answer on the host. A character
 * that arrives twice or not at all changes the answer.
 * @param {Run} run @param {string} session @param {number} number */
async function typeAndRead(run, session, number) {
  await run.app.clickTerminal(session);
  await run.app.type(`cmd /d /c "set /a ${number}*2 & echo -end"`);
  await run.app.press("Enter");
  await run.app.until(`${number * 2}-end in ${session} on the host`, async () => (await screen(run, session)).filter((line) => line === `${number * 2}-end`).length === 1, 20000);
}

/** Creates a session in the dialog; its terminal opens.
 * @param {Run} run @param {string} name @param {string[]} tiles */
async function create(run, name, tiles) {
  const { app, account } = run;
  await app.clickHostButton(HOST, "New session");
  await app.fill("[name=sessionName]", name);
  const cwd = await app.until("the profile folder in the dialog", () => app.ask("value", "[name=cwd]"));
  assert.ok(cwd.toLowerCase().includes(`\\users\\${account.user.toLowerCase()}`), cwd);
  await app.clickButton("Create session");
  await tilesReady(run, tiles);
}

/** @type {import("./steps.mjs").Step[]} */
export const windowsSteps = [
  addHost,
  {
    name: "New session: created through the helper; text typed while its terminal opens arrives whole",
    async run(run) {
      await create(run, "one", ["one"]);
      await typeAndRead(run, "one", 1021);
      assert.equal(await names(run), "one");
    },
  },
  {
    name: "Ctrl+C ends a program, and the shell takes input again",
    async run(run) {
      const { app } = run;
      await app.clickTerminal("one");
      await app.type("ping -t 127.0.0.1");
      await app.press("Enter");
      await app.until("three replies", async () => (await screen(run, "one")).filter((line) => /127\.0\.0\.1.*(TTL|ms)/i.test(line)).length >= 3);
      await app.press("Ctrl+C");
      await typeAndRead(run, "one", 1022);
    },
  },
  {
    name: "a second session prints without end: the first one still takes input, and Ctrl+C ends the flood",
    async run(run) {
      const { app } = run;
      await create(run, "two", ["one", "two"]);
      await app.clickTerminal("two");
      await app.type(`cmd /d /c "for /L %i in (1,1,100000000) do @echo %i ${"x".repeat(100)}"`);
      await app.press("Enter");
      await app.until("the flood", async () => (await screen(run, "two")).filter((line) => /^\d+ x{20}/.test(line)).length > 5);
      await typeAndRead(run, "one", 1023);
      await app.clickTerminal("two");
      await app.press("Ctrl+C");
      await sleep(1500);
      await typeAndRead(run, "two", 1024);
    },
  },
  {
    name: "a session made by hand appears by itself and opens no tile; text typed right after its click arrives whole",
    async run(run) {
      const { app, sockets } = run;
      // Without PSMUX_NO_WARM psmux leaves a standby server behind.
      await run.ssh(`cmd /d /c "set PSMUX_NO_WARM=1& psmux -L ${sockets.app} new-session -d -s byhand"`);
      await app.until("its row", async () => (await app.ask("rows")).includes("byhand"), 30000);
      assert.equal((await app.ask("tiles")).length, 2);
      await app.clickRow("byhand");
      await tilesReady(run, ["one", "two", "byhand"]);
      await typeAndRead(run, "byhand", 1025);
      await app.clickButton("Close terminal", ".tile.focused");
      await tilesReady(run, ["one", "two"]);
    },
  },
  {
    name: "a lost connection: a new helper starts, the tiles come back and take input",
    async run(run) {
      const { app, proxies } = run;
      proxies.first.cut();
      await app.until("the host as not connected", async () => (await app.ask("hostState", HOST)) !== "connected");
      proxies.first.restore();
      await connected(run);
      await tilesReady(run, ["one", "two"], 40000);
      await typeAndRead(run, "one", 1026);
      await typeAndRead(run, "two", 1027);
    },
  },
  {
    name: "after a restart of the app: connected, the same terminals",
    async run(run) {
      await run.restart();
      await connected(run);
      await tilesReady(run, ["one", "two"], 40000);
      await typeAndRead(run, "one", 1028);
    },
  },
  {
    name: "End session: asks first, then ends this session and no other",
    async run(run) {
      const { app } = run;
      await app.clickTerminal("two");
      await app.clickHostButton(HOST, `Actions for two on ${HOST}`);
      await app.clickButton("End session…", ".sb-menu");
      assert.equal(await names(run), "byhand,one,two", "nothing ends before the answer");
      await app.clickButton("End session", ".sidebar");
      await app.until("one session less on the host", async () => (await names(run)) === "byhand,one");
      await tilesReady(run, ["one"]);
    },
  },
  checkLog,
];
