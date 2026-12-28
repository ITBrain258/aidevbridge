// Renders the images for the README, GitHub and the store listing from the
// real UI with sample data (`scenes.mjs`), without a host and without the
// backend (`tauri-stub.js`):
//
//   node scripts/readme-images/render.mjs [hero details phones how-it-works social]
//
// Vite serves the frontend, and Microsoft Edge (or the browser in
// AIDEVBRIDGE_BROWSER) renders it through the DevTools protocol; there are no
// new dependencies. The version in the image comes from package.json, the
// commit from the tag of that version (from HEAD if there is no tag yet).
// Run it again after a release that changes the UI.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, preview } from "vite";
import { openPage, startBrowser } from "../headless-browser.mjs";
import { desktopScene, phoneScene, waitingSteps } from "./scenes.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const images = join(root, "docs", "images");
const stores = join(root, "fastlane", "metadata", "android");
const stubSource = readFileSync(join(here, "tauri-stub.js"), "utf8");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

function tagCommit() {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "--quiet", "--short", `v${version}^{commit}`], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const rect = (page, selector) =>
  page.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);

/** `outScale` 0.5 gives an image in CSS pixels instead of double density. */
async function shot(page, target, clip, outScale = 1) {
  const { data } = await page.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
    ...(clip ? { clip: { ...clip, scale: outScale } } : {}),
  });
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, Buffer.from(data, "base64"));
  if (target.startsWith(root)) console.log(target.slice(root.length + 1).replaceAll("\\", "/"));
}

function appInit(scene) {
  return `window.__SCENE__ = ${JSON.stringify(scene)};\ntry { localStorage.setItem("ab.theme", ${JSON.stringify(scene.settings.theme)}); } catch {}\n${stubSource}`;
}

function sessionName(scene, id) {
  for (const host of scene.hosts) {
    const found = host.sessions.find((session) => session.id === id);
    if (found) return found.name;
  }
  throw new Error(`Session ${id} fehlt`);
}

/** Opens the app and brings the waiting sessions into the scene's order: the
 * clock moves forward between the steps, and the next poll picks up the status. */
async function openApp(browser, url, scene, viewport) {
  const page = await openPage(browser, { ...viewport, init: appInit(scene) });
  await page.goto(url);
  await page.waitFor(`document.querySelectorAll('.xterm-screen').length >= ${scene.settings.workspace.tiles.length}`, "Terminals offen");
  await page.waitFor(`document.querySelectorAll('.st').length > 0`, "Statuspillen");
  let clock = 0;
  const latest = Math.max(...waitingSteps.map((step) => step.minutesAgo));
  for (const step of [...waitingSteps].sort((a, b) => b.minutesAgo - a.minutesAgo)) {
    const target = latest - step.minutesAgo;
    await page.evaluate(`window.__sceneControl.advance(${(target - clock) * 60000})`);
    clock = target;
    await page.evaluate(`window.__sceneControl.setStatus(${step.id}, "waiting", ${JSON.stringify(step.reason)})`);
    const inLane = `[...document.querySelectorAll('.row-lane .row-label')].some((el) => el.textContent === ${JSON.stringify(sessionName(scene, step.id))})`;
    await page.waitFor(inLane, `Wartet-Spur ${step.id}`);
  }
  await page.evaluate(`window.__sceneControl.advance(${(latest - clock) * 60000 + 5000})`);
  return page;
}

/** Focuses the first tile; the redraw also shows the waiting times in the lane. */
async function focusFirstTile(page) {
  const box = await rect(page, ".tile .xterm-screen");
  await page.click(box.x + box.width / 2, box.y + box.height - 40);
  await sleep(500);
}

const clickByText = (selector, text) =>
  `(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((node) => node.textContent.includes(${JSON.stringify(text)})); el.click(); return true; })()`;

const DESKTOP = { width: 1560, height: 960 };
const PHONE = {
  width: 484,
  height: 960,
  touch: true,
  userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36",
};

/** Renders a source image in a template from this folder. */
async function renderTemplate(browser, template, viewport, target, query = {}, outScale = 1) {
  const page = await openPage(browser, viewport);
  const search = new URLSearchParams(query).toString();
  await page.goto(`${pathToFileURL(join(here, template)).href}${search ? `?${search}` : ""}`);
  await page.waitFor(`document.readyState === 'complete' && [...document.images].every((img) => img.complete && img.naturalWidth > 0)`, template);
  await page.evaluate(`document.fonts.ready.then(() => true)`);
  await sleep(200);
  await shot(page, target, { x: 0, y: 0, width: viewport.width, height: viewport.height }, outScale);
  await page.close();
}

export const renderers = {
  async hero({ browser, url, temp }) {
    const page = await openApp(browser, url, desktopScene, DESKTOP);
    await focusFirstTile(page);
    const raw = join(temp, "hero-raw.png");
    await shot(page, raw);
    const title = await page.evaluate("document.title");
    await page.close();
    await renderTemplate(browser, "window-frame.html", { width: DESKTOP.width + 2, height: DESKTOP.height + 38 }, join(images, "hero.png"), {
      src: pathToFileURL(raw).href,
      title,
    });
  },

  async details({ browser, url }) {
    const page = await openApp(browser, url, desktopScene, DESKTOP);
    await focusFirstTile(page);
    const sidebar = await rect(page, "#sidebar");
    // Down to below the last host block: every host shows its row of action
    // buttons (`.host-actions`, status display spec 2026-11-14 §2), so a fixed
    // height would cut through the middle of a block.
    const lastHost = await page.evaluate(`Math.max(...[...document.querySelectorAll("#sidebar .sb-host-block")].map((block) => block.getBoundingClientRect().bottom))`);
    await shot(page, join(images, "waiting-lane.png"), { x: sidebar.x, y: sidebar.y, width: sidebar.width + 2, height: Math.ceil(lastHost - sidebar.y) + 10 });

    await page.press("P", "KeyP", 80, 10);
    await page.waitFor(`document.querySelector('.quick-open-input') !== null`, "Schnelloeffnen");
    await page.send("Input.insertText", { text: "build" });
    await sleep(300);
    const quick = await rect(page, ".quick-open");
    const margin = 10;
    await shot(page, join(images, "quick-open.png"), { x: quick.x - margin, y: quick.y - margin, width: quick.width + 2 * margin, height: quick.height + 2 * margin });
    await page.press("Escape", "Escape", 27);
    await sleep(200);

    await page.press(",", "Comma", 188, 2);
    await page.waitFor(`document.querySelector('.settings-view') !== null`, "Einstellungen");
    await page.evaluate(clickByText(".settings-tab", "Appearance"));
    await page.waitFor(`document.querySelector('.settings-appearance') !== null`, "Darstellung");
    await sleep(200);
    // Down to below the "Theme" card with the six themes and the accent row
    // (appearance spec 2026-12-14 §5); the "Sidebar" card below it is left
    // out.
    const dialog = await rect(page, ".settings-view");
    const themes = await rect(page, ".settings-appearance > .settings-card:first-child");
    await shot(page, join(images, "themes.png"), { ...dialog, height: themes.y + themes.height - dialog.y + 12 });
    await page.close();
  },

  async phones({ browser, url, temp }) {
    const shots = [join(temp, "phone-1.png"), join(temp, "phone-2.png"), join(temp, "phone-3.png")];
    const page = await openApp(browser, url, phoneScene, PHONE);
    await focusFirstTile(page);
    await shot(page, shots[0]);
    await page.evaluate(`document.querySelector('.compact-bar-toggle').click()`);
    await sleep(500);
    await shot(page, shots[1]);
    await page.evaluate(clickByText("button", "Add host"));
    await page.waitFor(`document.querySelector('select[name=auth]') !== null`, "Hostformular");
    await page.evaluate(`(() => {
      const set = (name, value) => {
        const el = document.querySelector('[name=' + name + ']');
        el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      set('label', 'build-box');
      set('hostname', '192.0.2.10');
      set('user', 'dev');
      const auth = document.querySelector('select[name=auth]');
      auth.value = 'generate-key';
      auth.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(500);
    await page.evaluate(`document.activeElement?.blur()`);
    await sleep(200);
    await shot(page, shots[2]);
    await page.close();
    for (const locale of readdirSync(stores)) {
      shots.forEach((shot, index) => {
        const target = join(stores, locale, "images", "phoneScreenshots", `${index + 1}.png`);
        writeFileSync(target, readFileSync(shot));
        console.log(target.slice(root.length + 1).replaceAll("\\", "/"));
      });
    }
    await renderTemplate(browser, "phones.html", { width: 760, height: 780 }, join(images, "phones.png"), {
      a: pathToFileURL(shots[0]).href,
      b: pathToFileURL(shots[1]).href,
    });
  },

  async "how-it-works"({ browser }) {
    await renderTemplate(browser, "how-it-works.html", { width: 1200, height: 420 }, join(images, "how-it-works.png"));
  },

  async social({ browser }) {
    await renderTemplate(browser, "social-preview.html", { width: 1280, height: 640 }, join(images, "social-preview.png"), {}, 0.5);
  },
};

async function main() {
  const wanted = process.argv.slice(2);
  const unknown = wanted.filter((name) => !(name in renderers));
  if (unknown.length > 0) throw new Error(`Unbekannte Bilder: ${unknown.join(", ")}`);
  // Use the same production bundle as the UI checks. Starting a dev server
  // in a worktree with build artifacts can delay the first terminal for
  // longer than the screenshot timeout.
  const temp = mkdtempSync(join(tmpdir(), "aidevbridge-readme-shots-"));
  const config = {
    root,
    logLevel: /** @type {const} */ ("error"),
    define: { __APP_VERSION__: JSON.stringify(version), __APP_COMMIT__: JSON.stringify(tagCommit()) },
    build: { outDir: join(temp, "dist"), emptyOutDir: true },
  };
  let server;
  let browser;
  try {
    await build(config);
    server = await preview({ ...config, preview: { host: "127.0.0.1", port: 0 } });
    const url = server.resolvedUrls.local[0];
    // Pass the scale to the browser. Device emulation doubles xterm's WebGL output.
    browser = await startBrowser(["--hide-scrollbars", "--force-device-scale-factor=2"]);
    for (const [name, render] of Object.entries(renderers)) {
      if (wanted.length === 0 || wanted.includes(name)) await render({ browser, url, temp });
    }
  } finally {
    await browser?.close();
    await server?.close();
    rmSync(temp, { recursive: true, force: true });
  }
}

await main();
