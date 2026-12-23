// The app under test: a debug build with its own settings folder, its own
// sockets and its own WebView2 profile, driven through DevTools with real
// mouse and key events.
import { execFile, spawn } from "node:child_process";
import { existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { attachPage, connectBrowser } from "../headless-browser.mjs";

/** @param {number} ms @returns {Promise<void>} */
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Whether a Windows program is a debug build of the app. `main.rs` links only
 * release builds for the "windows" subsystem (2); a debug build keeps the
 * console (3). The variables that name the test folder and sockets are in both.
 * @param {Buffer} program */
export function isDebugBuild(program) {
  if (program.length < 0x40 || program.toString("latin1", 0, 2) !== "MZ") return false;
  const header = program.readUInt32LE(0x3c);
  // Signature (4), file header (20), then the subsystem at 68.
  const subsystem = header + 4 + 20 + 68;
  if (program.length < subsystem + 2 || program.toString("latin1", header, header + 4) !== "PE\0\0") return false;
  return program.readUInt16LE(subsystem) === 3;
}

/** Runs in the page: what the steps look for. Only what is on screen and not
 * behind an open dialog counts. */
const IN_PAGE = `window.windowRun = (() => {
  const shown = (el) => {
    if (!el || el.closest("[inert]") || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const { width, height } = el.getBoundingClientRect();
    return width > 1 && height > 1;
  };
  const words = (el) => (el?.textContent ?? "").replace(/\\s+/g, " ").trim();
  const all = (selector, root = document) => [...root.querySelectorAll(selector)].filter(shown);
  const at = (el, x = 0.5) => {
    el.scrollIntoView({ block: "nearest" });
    const box = el.getBoundingClientRect();
    return [box.x + box.width * x, box.y + box.height / 2];
  };
  const host = (name) => [...document.querySelectorAll(".sb-host-block")].find((block) => words(block.querySelector(".row-host")).includes(name));
  const row = (name) => all(".row-session").find((el) => words(el.querySelector(".row-label")) === name);
  const tile = (name) => [...document.querySelectorAll(".tile")].find((el) => words(el.querySelector(".tile-title")) === name);
  const pill = (el) => words(el?.querySelector(".st .st-word"));
  return {
    words: (selector) => all(selector).map(words).join(" / "),
    has: (selector) => all(selector).length > 0,
    button(text, scope) {
      const root = scope ? document.querySelector(scope) : document;
      const found = root && all("button, [role=menuitem]", root).find((el) => !el.disabled && (words(el) === text || el.getAttribute("aria-label") === text));
      return found ? at(found) : null;
    },
    hostButton(name, text) {
      const found = host(name) && all("button, [role=menuitem]", host(name)).find((el) => !el.disabled && (words(el) === text || el.getAttribute("aria-label") === text));
      return found ? at(found) : null;
    },
    row: (name) => (row(name) ? at(row(name), 0.3) : null),
    terminal: (name) => (shown(tile(name)?.querySelector(".tile-terminal")) ? at(tile(name).querySelector(".tile-terminal")) : null),
    input: (selector) => (all(selector)[0] ? at(all(selector)[0]) : null),
    value: (selector) => all(selector)[0]?.value ?? null,
    choose(selector, ending) {
      const select = all(selector)[0];
      const option = [...(select?.options ?? [])].find(({ value }) => value.replaceAll("\\\\", "/").endsWith(ending));
      if (!option) return false;
      select.value = option.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    },
    hostState: (name) => host(name)?.querySelector(".row-host")?.dataset.state ?? null,
    hostText: (name) => words(host(name)),
    rows: () => all(".row-session").map((el) => words(el.querySelector(".row-label"))),
    status: (name) => ({ row: pill(row(name)), tile: pill(tile(name)) }),
    lane: () => all(".sb-lane .row-lane").map((el) => words(el.querySelector(".row-label"))),
    tiles: () =>
      [...document.querySelectorAll(".tile")]
        .sort((a, b) => Number(a.dataset.position) - Number(b.dataset.position))
        .map((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return { name: words(el.querySelector(".tile-title")), box: [x, y, width, height].map(Math.round), ready: !!el.querySelector(".tile-terminal .xterm") && !shown(el.querySelector(".tile-lock")) && !shown(el.querySelector(".tile-quiet")) };
        }),
    focusIn: (name) => !!tile(name)?.contains(document.activeElement),
  };
})(); 0`;

/** @typedef {Awaited<ReturnType<typeof startApp>>} App */

/** Starts the app and waits for its page.
 * @param {{ exe: string, dir: string, sockets: { app: string, plain: string }, onProblem: (text: string) => void }} options */
export async function startApp({ exe, dir, sockets, onProblem }) {
  // A release build ignores the test folder and sockets: it would connect to
  // the user's own hosts and open the user's own sessions.
  if (!isDebugBuild(readFileSync(exe))) throw new Error(`${exe} is not a debug build; it would run with your own settings and sessions`);
  const profile = join(dir, "webview2");
  const portFile = join(profile, "EBWebView", "DevToolsActivePort");
  rmSync(portFile, { force: true });
  // The window-state plugin writes the size of the window into the folder of
  // the installed app, whatever AIDEVBRIDGE_SETTINGS_DIR says.
  const windowState = join(process.env.APPDATA ?? "", "io.github.itbrain258.aidevbridge", ".window-state.json");
  const windowBefore = existsSync(windowState) ? readFileSync(windowState) : null;
  const child = spawn(exe, [], {
    cwd: dir,
    env: {
      ...process.env,
      AIDEVBRIDGE_SETTINGS_DIR: join(dir, "settings"),
      AIDEVBRIDGE_TMUX_SOCKET: sockets.app,
      AIDEVBRIDGE_TMUX_DEFAULT_SOCKET: sockets.plain,
      WEBVIEW2_USER_DATA_FOLDER: profile,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=0",
    },
    stdio: ["ignore", openSync(join(dir, "stdout.txt"), "a"), openSync(join(dir, "stderr.txt"), "a")],
  });
  const readPort = () => (existsSync(portFile) ? readFileSync(portFile, "utf8").split("\n")[0].trim() : "");
  for (let i = 0; i < 200 && !readPort() && child.exitCode === null; i++) await sleep(100);
  if (!readPort()) {
    child.kill();
    throw new Error("the app opened no DevTools port within 20 s (stderr.txt)");
  }
  const browser = await connectBrowser(readPort(), (method, params) => {
    if (method === "Runtime.exceptionThrown") onProblem(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    if (method === "Runtime.consoleAPICalled" && params.type === "error") onProblem(params.args.map((/** @type {any} */ arg) => arg.value ?? arg.description).join(" "));
    // A debug build opens the devtools, and these ask the page for a file of
    // their own.
    if (method === "Log.entryAdded" && params.entry.level === "error" && !params.entry.text.includes("/com.chrome.devtools.json")) onProblem(`${params.entry.source}: ${params.entry.text}`);
  });
  let target;
  for (let i = 0; i < 100 && !target; i++) {
    const { targetInfos } = await browser.send("Target.getTargets");
    target = targetInfos.find((/** @type {any} */ info) => info.type === "page" && info.url.startsWith("http://tauri.localhost/"));
    if (!target) await sleep(100);
  }
  if (!target) throw new Error("the app's page did not open within 10 s");
  const page = await attachPage(browser, target.targetId);
  // Both replay what was reported before this moment.
  await page.send("Runtime.enable");
  await page.send("Log.enable");
  // The window may be behind others, and the page then counts as unfocused.
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await page.waitFor(`document.readyState === "complete" && !!document.querySelector("#app")?.children.length`, "the interface");
  await page.evaluate(IN_PAGE);

  /** Asks one of the functions of IN_PAGE.
   * @param {string} name @param {...unknown} args @returns {Promise<any>} */
  const ask = (name, ...args) => page.evaluate(`windowRun.${name}(...${JSON.stringify(args)})`);

  /** Waits until `look` gives something, and gives that.
   * @template T @param {string} what @param {() => Promise<T>} look @param {number} [ms] @returns {Promise<T>} */
  async function until(what, look, ms = 15000) {
    const end = Date.now() + ms;
    for (;;) {
      const seen = await look();
      if (seen) return seen;
      if (Date.now() > end) throw new Error(`not within ${ms / 1000} s: ${what}`);
      await sleep(50);
    }
  }

  /** Clicks a place once it has stopped moving: while a list still loads, a
   * click would hit what has moved there.
   * @param {string} what @param {() => Promise<any>} look */
  async function click(what, look) {
    let last = "";
    const [x, y] = await until(what, async () => {
      const at = await look();
      const still = !!at && String(at) === last;
      last = String(at);
      return still ? at : null;
    });
    await page.click(x, y);
  }

  const MODIFIERS = /** @type {Record<string, number>} */ ({ Alt: 1, Ctrl: 2, Shift: 8 });
  const KEYS = /** @type {Record<string, [string, number]>} */ ({ Enter: ["Enter", 13], Escape: ["Escape", 27], PageUp: ["PageUp", 33], PageDown: ["PageDown", 34] });

  return {
    ask,
    until,
    pid: child.pid,
    clickButton: (/** @type {string} */ text, scope = "") => click(`the button "${text}"`, () => ask("button", text, scope)),
    clickHostButton: (/** @type {string} */ host, /** @type {string} */ text) => click(`the button "${text}" of ${host}`, () => ask("hostButton", host, text)),
    clickRow: (/** @type {string} */ name) => click(`the row of ${name}`, () => ask("row", name)),
    clickTerminal: (/** @type {string} */ name) => click(`the terminal of ${name}`, () => ask("terminal", name)),
    /** @param {string} text */
    type: (text) => page.send("Input.insertText", { text }),
    /** Like "Ctrl+Shift+F" or "Enter". @param {string} combo */
    async press(combo) {
      const parts = combo.split("+");
      const last = /** @type {string} */ (parts.pop());
      const modifiers = parts.reduce((sum, part) => sum + MODIFIERS[part], 0);
      const [code, keyCode] = KEYS[last] ?? [`Key${last}`, last.charCodeAt(0)];
      const base = { key: last, code, windowsVirtualKeyCode: keyCode, modifiers };
      await page.send("Input.dispatchKeyEvent", { type: last === "Enter" ? "keyDown" : "rawKeyDown", ...(last === "Enter" && { text: "\r" }), ...base });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    },
    /** Replaces what is in the field. @param {string} selector @param {string} text */
    async fill(selector, text) {
      // The page can move between the look and the click, for example while a
      // list loads; then the click hits something else.
      await until(`the focus in the field ${selector}`, async () => {
        const at = await ask("input", selector);
        if (at) await page.click(at[0], at[1]);
        return page.evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`);
      });
      await page.evaluate(`document.activeElement.select?.()`);
      await page.send("Input.insertText", { text });
      await until(`the text in the field ${selector}`, () => page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(text)}`));
    },
    title: () => page.evaluate("document.title"),
    /** @param {string} file */
    async picture(file) {
      const { data } = await page.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(file, Buffer.from(data, "base64"));
    },
    /** Closes the window as a user does, so that the app saves its state. */
    /** Closes the window as its close button does; `true` when the app then
     * ended by itself and without an error. */
    async close() {
      await promisify(execFile)("powershell.exe", ["-NoProfile", "-Command", `(Get-Process -Id ${child.pid}).CloseMainWindow()`]).catch(() => {});
      for (let i = 0; i < 50 && child.exitCode === null; i++) await sleep(100);
      const clean = child.exitCode === 0;
      if (child.exitCode === null) child.kill();
      browser.disconnect();
      if (windowBefore && existsSync(windowState)) writeFileSync(windowState, windowBefore);
      else rmSync(windowState, { force: true });
      return clean;
    },
  };
}
