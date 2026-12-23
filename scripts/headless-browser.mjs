// A headless Edge or Chrome, driven through the DevTools protocol with what
// Node brings along, so that no script here needs a new dependency.
// `readme-images/render.mjs` and `ui-check/run.mjs` use it.
// `window-run/` uses the connection and the page of it for the app's own
// window.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function findBrowser() {
  const candidates = [
    process.env.AIDEVBRIDGE_BROWSER,
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ];
  const found = candidates.find((path) => path && existsSync(path));
  if (!found) throw new Error("no browser found; set AIDEVBRIDGE_BROWSER");
  return found;
}

/** @param {number} ms @returns {Promise<void>} */
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** @typedef {Awaited<ReturnType<typeof startBrowser>>} Browser */
/** @typedef {Awaited<ReturnType<typeof openPage>>} Page */

/** @param {string[]} args more command line switches */
export async function startBrowser(args = []) {
  const program = findBrowser();
  const profile = mkdtempSync(join(tmpdir(), "aidevbridge-browser-"));
  const child = spawn(
    program,
    ["--headless=new", ...args, "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  let startError = "";
  child.on("error", (error) => {
    startError = error.message;
  });
  const stop = async () => {
    child.kill();
    await sleep(300);
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Edge sometimes holds on to the profile folder for a moment; it is
      // in the temp folder anyway.
    }
  };
  const portFile = join(profile, "DevToolsActivePort");
  // The file exists for a moment before its content does.
  const readPort = () => (existsSync(portFile) ? readFileSync(portFile, "utf8").split("\n")[0] : "");
  for (let i = 0; i < 300 && !readPort() && !startError && child.exitCode === null; i++) await sleep(100);
  const port = readPort();
  if (!port) {
    await stop();
    throw new Error(`the browser did not start: ${startError || stderr || "no DevTools port after 30 s"}`);
  }
  const { version, send, disconnect } = await connectBrowser(port);
  return {
    version,
    send,
    async close() {
      disconnect();
      await stop();
    },
  };
}

/** The DevTools connection of a browser that runs already. `onEvent` gets
 * every event of every attached page.
 * @param {string | number} port
 * @param {(method: string, params: any) => void} [onEvent] */
export async function connectBrowser(port, onEvent = () => {}) {
  /** @type {any} */
  const info = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const socket = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    socket.addEventListener("open", done, { once: true });
    socket.addEventListener("error", fail, { once: true });
  });
  let nextId = 1;
  /** @type {Map<number, { done: (result: any) => void, fail: (error: Error) => void, method: string }>} */
  const waiting = new Map();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data));
    if (message.method) onEvent(message.method, message.params);
    const pending = waiting.get(message.id);
    if (!pending) return;
    waiting.delete(message.id);
    if (message.error) pending.fail(new Error(`${pending.method}: ${message.error.message}`));
    else pending.done(message.result);
  });
  // Without this, a browser that dies leaves the script waiting for ever.
  socket.addEventListener("close", () => {
    for (const { fail, method } of waiting.values()) fail(new Error(`${method}: the browser is gone`));
    waiting.clear();
  });
  /** @param {string} method @param {object} params @param {string} [sessionId] @returns {Promise<any>} */
  const send = (method, params = {}, sessionId) =>
    new Promise((done, fail) => {
      if (socket.readyState !== WebSocket.OPEN) return fail(new Error(`${method}: the browser is gone`));
      const id = nextId++;
      waiting.set(id, { done, fail, method });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  return { version: String(info.Browser), send, disconnect: () => socket.close() };
}

/** Opens a page. `init` runs in it before any script of its own.
 * @param {Browser} browser
 * @param {{ width: number, height: number, userAgent?: string, touch?: boolean, init?: string }} options */
export async function openPage(browser, { width, height, userAgent, touch = false, init = "" }) {
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
  const page = await attachPage(browser, targetId);
  const { send } = page;
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 0, mobile: false });
  if (userAgent) await send("Emulation.setUserAgentOverride", { userAgent });
  if (touch) await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
  if (init) await send("Page.addScriptToEvaluateOnNewDocument", { source: init });
  return { ...page, close: () => browser.send("Target.closeTarget", { targetId }) };
}

/** A page that is open already.
 * @param {Pick<Browser, "send">} browser @param {string} targetId */
export async function attachPage(browser, targetId) {
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  /** @param {string} method @param {object} [params] */
  const send = (method, params) => browser.send(method, params, sessionId);
  return {
    send,
    /** @param {string} url */
    goto: (url) => send("Page.navigate", { url }),
    /** @param {string} expression @returns {Promise<any>} */
    async evaluate(expression) {
      const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw new Error(`${expression}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
      return result.value;
    },
    /** @param {string} expression @param {string} [what] @param {number} [timeoutMs] */
    async waitFor(expression, what = expression, timeoutMs = 20000) {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if (await this.evaluate(expression)) return;
        await sleep(20);
      }
      throw new Error(`timed out: ${what}`);
    },
    /** @param {string} key @param {string} code @param {number} windowsVirtualKeyCode @param {number} [modifiers] */
    async press(key, code, windowsVirtualKeyCode, modifiers = 0) {
      const base = { key, code, windowsVirtualKeyCode, modifiers };
      await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    },
    /** @param {number} x @param {number} y */
    async click(x, y) {
      const base = { x, y, button: "left", clickCount: 1 };
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await send("Input.dispatchMouseEvent", { type: "mousePressed", ...base });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base });
    },
  };
}
