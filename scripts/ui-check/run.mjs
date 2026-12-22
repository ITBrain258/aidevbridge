// Checks the built frontend in a headless Edge or Chrome, without a host and
// without the backend (`stub.js`):
//
//   node scripts/ui-check/run.mjs [part of a scenario name]
//
// It builds the frontend itself, prints one line per scenario (`scenarios.mjs`)
// and, below a failed one, what was expected and what was seen.
// AIDEVBRIDGE_BROWSER names another browser.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build, preview } from "vite";
import { openPage, startBrowser } from "../headless-browser.mjs";
import { KNOWN, scenarios } from "./scenarios.mjs";

const root = resolve(import.meta.dirname, "..", "..");
const inPage = ["stub.js", "page.js"].map((file) => readFileSync(join(import.meta.dirname, file), "utf8")).join("\n");

const wanted = process.argv[2] ?? "";
const chosen = scenarios.filter(({ name }) => name.includes(wanted));
if (chosen.length === 0) throw new Error(`no scenario has "${wanted}" in its name`);

const outDir = mkdtempSync(join(tmpdir(), "aidevbridge-ui-check-"));
// Also when the build or the browser fails.
process.on("exit", () => rmSync(outDir, { recursive: true, force: true }));
const config = { root, logLevel: /** @type {const} */ ("error"), build: { outDir, emptyOutDir: true } };
await build(config);
const server = await preview({ ...config, preview: { host: "127.0.0.1", port: 0 } });
const browser = await startBrowser();
console.log(browser.version);

let failed = 0;
/** The known findings that came up. @type {Set<string>} */
const seen = new Set();
for (const { name, scene, run } of chosen) {
  const start = Date.now();
  /** @type {import("./scenarios.mjs").Result} */
  let result;
  try {
    const page = await openPage(browser, { width: 1400, height: 1500, init: `window.__SCENE__ = ${JSON.stringify(scene)};\n${inPage}` });
    // Otherwise the page counts as a window in the background.
    await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await page.goto(server.resolvedUrls.local[0]);
    result = await run(page);
    const errors = await page.evaluate("window.__ERRORS__");
    if (errors.length > 0) result.problems.push({ what: "errors in the page", expected: "none", seen: errors.join("; ") });
    await page.close();
  } catch (error) {
    result = { problems: [{ what: "the scenario", expected: "to run to its end", seen: error.message }] };
  }
  const { problems, known = [] } = result;
  for (const id of new Set(known)) {
    if (KNOWN[id]) seen.add(id);
    else problems.push({ what: "a finding without an entry in KNOWN (scenarios.mjs)", expected: "none", seen: id });
  }
  if (problems.length > 0) failed++;
  console.log(`${problems.length > 0 ? "FAIL " : "ok   "} ${name} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
  for (const { what, expected, seen } of problems) console.log(`        ${what}\n          expected: ${expected}\n          seen:     ${seen}`);
}
for (const id of seen) console.log(`known: ${KNOWN[id]}`);
// A scenario that failed may not have got as far as its known findings.
const gone = wanted || failed > 0 ? [] : Object.keys(KNOWN).filter((id) => !seen.has(id));
if (gone.length > 0) {
  failed++;
  console.log(`FAIL  no longer seen, take it out of KNOWN (scenarios.mjs): ${gone.join(", ")}`);
}
console.log(failed > 0 ? `${failed} of ${chosen.length} scenarios failed` : `${chosen.length} scenarios passed`);
process.exitCode = failed > 0 ? 1 : 0;

await browser.close();
await server.close();
