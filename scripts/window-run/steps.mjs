// The steps of the window run, in their order; each one goes on where the
// step before it stopped. A step throws when something is not as expected. It
// returns a text when it could not check its subject, and the run then counts
// it as skipped, not as passed.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sleep } from "./app.mjs";

export const HOST = "window-host";
const PASSWORD_HOST = "password-host";
const FORM = ".host-form-view";

/** What the steps share.
 * @typedef {object} Run
 * @property {import("./app.mjs").App} app
 * @property {() => Promise<void>} restart closes the app and starts it again
 * @property {(line: string) => Promise<string>} ssh
 * @property {() => Promise<string>} hostKeys fingerprints of the host's keys
 * @property {{ host: string, user: string, key: string, password?: string, passwordUser?: string }} account
 * @property {{ app: string, plain: string }} sockets
 * @property {string} remoteDir a folder of the run on the host
 * @property {{ first: Proxy, second: Proxy }} proxies
 * @property {ReturnType<typeof import("./host.mjs").guardKnownHosts>} knownHosts
 * @property {string} dir the run's folder on this computer
 * @property {string[]} problems errors the page reported
 */
/** @typedef {Awaited<ReturnType<typeof import("./host.mjs").startProxy>>} Proxy */

/** @param {Run} run */
const tmux = (run) => (/** @type {string} */ line, socket = run.sockets.app) => run.ssh(`tmux -L ${socket} ${line}`);

/** Fills the host form and sends it off.
 * @param {Run} run @param {{ name: string, port: number, user: string, auth: string, password?: string }} values */
async function submitHost({ app }, { name, port, user, auth, password }) {
  await app.fill(`${FORM} [name=label]`, name);
  await app.fill(`${FORM} [name=hostname]`, "127.0.0.1");
  await app.fill(`${FORM} [name=user]`, user);
  await app.fill(`${FORM} [name=port]`, String(port));
  await app.until(`"${auth}" in the authentication menu`, () => app.ask("choose", `${FORM} [name=auth]`, auth));
  if (password) await app.fill(`${FORM} [name=password]`, password);
  await app.clickButton("Connect", FORM);
}

/** Answers the host key question after comparing the fingerprint with the
 * host's own keys. @param {Run} run */
async function trustHostKey({ app, hostKeys }) {
  const seen = await app.until("the host key question", () => app.ask("words", ".host-key-prompt-fingerprint-value"));
  const keys = await hostKeys();
  assert.ok(keys.includes(seen), `the app shows ${seen}, the host has\n${keys}`);
  await app.clickButton("Trust and continue", ".host-key-prompt");
}

/** Types a sum into a terminal and reads the answer on the host. A character
 * that arrives twice or not at all changes the answer.
 * @param {Run} run @param {string} session @param {number} number */
async function typeAndRead(run, session, number, socket = run.sockets.app) {
  await run.app.clickTerminal(session);
  await run.app.type(`echo "answer-$((${number} * 2))-end"`);
  await run.app.press("Enter");
  const answer = `answer-${number * 2}-end`;
  await run.app.until(`${answer} in ${session} on the host`, async () => {
    const screen = await tmux(run)(`capture-pane -p -t =${session}:`, socket);
    return screen.split("\n").filter((line) => line.trim() === answer).length === 1;
  });
  return answer;
}

/** @param {Run} run @param {string[]} names */
export const tilesReady = (run, names, ms = 20000) =>
  run.app.until(
    `ready terminals of ${names.join(", ")}`,
    async () => {
      const tiles = await run.app.ask("tiles");
      return tiles.length === names.length && tiles.every((/** @type {any} */ { name, ready }, /** @type {number} */ i) => ready && name === names[i]) ? tiles : null;
    },
    ms,
  );

/** Waits for the first host, and until its session list is the one of this
 * connection: the notice above an older list moves the rows when it goes.
 * @param {Run} run */
export const connected = ({ app }, ms = 40000) =>
  app.until("the host as connected, with a fresh list", async () => (await app.ask("hostState", HOST)) === "connected" && !(await app.ask("hostText", HOST)).includes("last session list"), ms);

/** The arrangement the user made; the later steps must find it again.
 * @type {{ name: string, box: number[] }[]} */
let arrangement = [];
/** @param {Run} run @param {string} when */
async function sameArrangement(run, when) {
  const now = await tilesReady(run, arrangement.map(({ name }) => name), 40000);
  for (const [i, { name, box }] of arrangement.entries()) {
    const moved = box.map((value, side) => Math.abs(value - now[i].box[side]));
    assert.ok(Math.max(...moved) <= 2, `${when}, ${name} is at ${now[i].box}, before at ${box}`);
  }
}

/** @typedef {{ name: string, run: (run: Run) => Promise<string | void> }} Step */
/** The first step of every run.
 * @type {Step} */
export const addHost = {
  name: "first start: a host added by hand, its key compared and trusted, the host check, saved",
  async run(run) {
    const { app, proxies, account, knownHosts } = run;
    await app.until("the welcome page", () => app.ask("has", ".first-run-card"));
    // With hosts in ~/.ssh/config the page offers these first.
    await app.until("the form for a host", async () => {
      const button = await app.ask("button", "Add a host manually");
      if (button) await app.clickButton("Add a host manually");
      return app.ask("has", `${FORM} [name=hostname]`);
    });
    await submitHost(run, { name: HOST, port: proxies.first.port, user: account.user, auth: account.key.split("/").at(-1) ?? "" });
    await trustHostKey(run);
    await app.until("the result of the host check", async () => (await app.ask("words", ".first-run-preflight")).includes("is ready"));
    assert.equal(knownHosts.entries().length, 1, "one line for the host in known_hosts");
    await app.clickButton("Save host");
    await app.until("the host as connected", async () => (await app.ask("hostState", HOST)) === "connected");
  },
};

/** The last step of every run.
 * @type {Step} */
export const checkLog = {
  name: "the log file names no host, account or session; the page reported no error",
  async run({ dir, account, problems }) {
    const file = join(dir, "settings", "aidevbridge.log");
    assert.ok(existsSync(file), `${file} is missing`);
    const log = readFileSync(file, "utf8");
    for (const word of [account.host, account.user, HOST, PASSWORD_HOST, "127.0.0.1", "byhand"]) assert.ok(!log.includes(word), `the log file holds "${word}"`);
    assert.deepEqual(problems, []);
  },
};

/** @type {Step[]} */
export const steps = [
  addHost,
  {
    name: "New session: created on the host, opened as a terminal",
    async run(run) {
      const { app } = run;
      await app.clickHostButton(HOST, "New session");
      await app.fill("[name=sessionName]", "one");
      await app.until("the home directory in the dialog", async () => (await app.ask("value", "[name=cwd]")) === (await run.ssh("pwd")));
      await app.clickButton("Create session");
      await tilesReady(run, ["one"]);
      assert.equal(await tmux(run)("list-sessions -F '#{session_name}'"), "one");
    },
  },
  {
    name: "typed text arrives exactly once, and the search finds the answer on screen",
    async run(run) {
      const { app } = run;
      const answer = await typeAndRead(run, "one", 1021);
      await app.press("Ctrl+Shift+F");
      await app.fill(".terminal-search-input", answer);
      await app.until("one match in the terminal", async () => (await app.ask("words", ".terminal-search-count")) === "1/1");
      await app.press("Escape");
      await app.until("a closed search", async () => !(await app.ask("has", ".terminal-search-overlay")));
    },
  },
  {
    name: "sessions started elsewhere appear by themselves, on both sockets, and open no tile",
    async run(run) {
      const { app } = run;
      await tmux(run)("new-session -d -s two");
      await tmux(run)("new-session -d -s agent");
      await tmux(run)("new-session -d -s byhand", run.sockets.plain);
      await app.until("the three sessions in the list", async () => {
        const rows = await app.ask("rows");
        return ["two", "agent", "byhand"].every((name) => rows.includes(name));
      }, 30000);
      assert.equal((await app.ask("tiles")).length, 1);
    },
  },
  {
    name: "status: Busy, Waiting and Idle of an agent; the waiting lane, the title and Ctrl+Shift+A",
    async run(run) {
      const { app, ssh, remoteDir } = run;
      // A stand-in with Codex's program name that sets the titles measured
      // with Codex; no real agent and no account is needed for it.
      await ssh(`cp /bin/bash ${remoteDir}/codex && printf '%s\\n' 'while sleep 0.2; do printf "\\033]2;%s\\007" "$(cat ${remoteDir}/title)"; done' > ${remoteDir}/agent.sh`);
      const title = (/** @type {string} */ text) => ssh(`printf '%s' '${text}' > ${remoteDir}/title`);
      await title("⠋ thread | home");
      await tmux(run)(`send-keys -t =agent: 'CODEX_HOME=${remoteDir} ${remoteDir}/codex ${remoteDir}/agent.sh' Enter`);
      const status = (/** @type {string} */ word) => app.until(`"${word}" in the row of the agent`, async () => (await app.ask("status", "agent")).row === word);
      await status("Busy");
      assert.deepEqual(await app.ask("lane"), []);
      await title("[ ! ] Action Required | thread | home");
      await status("Waiting");
      await app.until("the agent in the waiting lane", async () => (await app.ask("lane")).join() === "agent");
      await app.until("the count in the window title", async () => (await app.title()) === "(1) aidevbridge");
      assert.equal((await app.ask("tiles")).length, 1, "the waiting agent opens no tile by itself");
      await app.press("Ctrl+Shift+A");
      await tilesReady(run, ["one", "agent"]);
      await app.until("the focus in the agent's terminal", () => app.ask("focusIn", "agent"));
      await title("thread | home");
      await status("Idle");
      await app.until("an empty waiting lane", async () => (await app.ask("lane")).length === 0);
      await app.until("the plain window title", async () => (await app.title()) === "aidevbridge");
    },
  },
  {
    name: "tiles: opened by a click, moved and maximized by the keyboard",
    async run(run) {
      const { app } = run;
      await app.clickRow("two");
      await tilesReady(run, ["one", "agent", "two"]);
      await app.clickTerminal("two");
      await app.press("Ctrl+Shift+PageUp");
      await tilesReady(run, ["one", "two", "agent"]);
      const before = await app.ask("tiles");
      await app.press("Ctrl+Shift+M");
      await app.until("a maximized tile", async () => (await app.ask("tiles"))[1].box[2] > before[1].box[2] * 1.5);
      await app.press("Ctrl+Shift+M");
      await sleep(400);
      arrangement = before;
      await sameArrangement(run, "after maximizing");
      // A tile looks the same while its terminal still opens; only an answer
      // shows that it is open.
      await typeAndRead(run, "two", 1022);
    },
  },
  {
    name: "a lost connection: the tiles say so, come back by themselves in the same places, and take input",
    async run(run) {
      const { app, proxies } = run;
      proxies.first.cut();
      await app.until("the host as not connected", async () => (await app.ask("hostState", HOST)) !== "connected");
      await app.until("tiles that are not ready", async () => (await app.ask("tiles")).every((/** @type {any} */ { ready }) => !ready));
      proxies.first.restore();
      await connected(run);
      await sameArrangement(run, "after the reconnect");
      await typeAndRead(run, "one", 1023);
      await typeAndRead(run, "two", 1024);
    },
  },
  {
    name: "a connection lost while a terminal opens: no error stays, and the terminal opens with the new connection",
    async run(run) {
      const { app, proxies } = run;
      await app.clickRow("byhand");
      await app.until("the tile of byhand", async () => (await app.ask("tiles")).length === arrangement.length + 1);
      proxies.first.cut();
      await app.until("the host as not connected", async () => (await app.ask("hostState", HOST)) !== "connected");
      proxies.first.restore();
      await connected(run);
      await tilesReady(run, [...arrangement.map(({ name }) => name), "byhand"], 40000);
      await typeAndRead(run, "byhand", 1027, run.sockets.plain);
      await app.clickButton("Close terminal", ".tile.focused");
      await sameArrangement(run, "after closing the fourth tile");
    },
  },
  {
    name: "a second host with a password: a wrong one is refused, the right one connects",
    async run(run) {
      const { app, proxies, account } = run;
      if (!account.password || !account.passwordUser) return "AIDEVBRIDGE_VM_PASSWORD_USER and AIDEVBRIDGE_VM_PASSWORD are not set";
      await app.clickButton("Add host");
      const values = { name: PASSWORD_HOST, port: proxies.second.port, user: account.passwordUser, auth: "password" };
      await submitHost(run, { ...values, password: "not-the-password" });
      await trustHostKey(run);
      await app.until("the refusal", async () => /password/i.test(await app.ask("words", "#dialog-root [role=alert]")));
      await app.fill("#dialog-root input[type=password]", account.password);
      await app.clickButton("Connect", "#dialog-root");
      await app.until("the result of the host check", async () => (await app.ask("words", ".first-run-preflight")).includes("is ready"));
      await app.clickButton("Save host");
      await app.until("the second host as connected", async () => (await app.ask("hostState", PASSWORD_HOST)) === "connected");
      const settings = readFileSync(join(run.dir, "settings", "settings.toml"), "utf8");
      assert.ok(settings.includes(PASSWORD_HOST) && !settings.includes(account.password), "settings.toml holds the host and not the password");
      await app.clickHostButton(PASSWORD_HOST, "More actions");
      await app.clickButton("Disconnect", ".sb-menu");
      await app.until("the second host as disconnected", async () => (await app.ask("hostState", PASSWORD_HOST)) === "disconnected");
    },
  },
  {
    name: "Disconnect closes the tiles; a changed host key is refused, the old one removed on request, the new one compared again",
    async run(run) {
      const { app, proxies, dir, knownHosts } = run;
      const file = join(dir, "other-key");
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", file]);
      await app.clickHostButton(HOST, "More actions");
      await app.clickButton("Disconnect", ".sb-menu");
      await app.until("the host as disconnected", async () => (await app.ask("hostState", HOST)) === "disconnected");
      assert.deepEqual(await app.ask("tiles"), []);
      knownHosts.replaceKey(proxies.first.port, readFileSync(`${file}.pub`, "utf8").trim());
      await app.clickHostButton(HOST, "Connect");
      await app.clickHostButton(HOST, "Remove old key…");
      assert.notEqual(await app.ask("hostState", HOST), "connected");
      await app.clickHostButton(HOST, "Remove key");
      // The app connects again by itself and asks about the new key.
      await trustHostKey(run);
      await connected(run);
      const names = arrangement.map(({ name }) => name);
      for (const [i, name] of names.entries()) {
        await app.clickRow(name);
        await tilesReady(run, names.slice(0, i + 1));
      }
      await sameArrangement(run, "opened in the same order");
      await typeAndRead(run, "two", 1025);
    },
  },
  {
    name: "after a restart of the app: connected, the same terminals in the same places, the sessions untouched",
    async run(run) {
      const pids = () => tmux(run)("list-panes -a -F '#{session_name} #{pane_pid}'");
      const before = await pids();
      await run.restart();
      await connected(run);
      await sameArrangement(run, "after the restart");
      assert.equal(await pids(), before);
      await typeAndRead(run, "one", 1026);
    },
  },
  {
    name: "End session: asks first, then ends this session and no other",
    async run(run) {
      const { app } = run;
      await app.clickTerminal("two");
      await app.clickHostButton(HOST, `Actions for two on ${HOST}`);
      await app.clickButton("End session…", ".sb-menu");
      assert.ok((await tmux(run)("list-sessions -F '#{session_name}'")).includes("two"), "nothing ends before the answer");
      await app.clickButton("End session", ".sidebar");
      await app.until("one session less on the host", async () => (await tmux(run)("list-sessions -F '#{session_name}'")) === "agent\none");
      await tilesReady(run, ["one", "agent"]);
      assert.equal(await tmux(run)("list-sessions -F '#{session_name}'", run.sockets.plain), "byhand");
    },
  },
  checkLog,
];
