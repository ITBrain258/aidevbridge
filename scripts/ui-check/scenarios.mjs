// The scenarios of `run.mjs`. Each one opens the app with its scene, brings it
// into a state and returns what differs from what it expects. They wait for
// states and never for a time.
import { everyState, noHosts, sevenWaiting, twoHosts, twoWaitingFourFinished } from "./scenes.mjs";

/** @typedef {import("../headless-browser.mjs").Page} Page */
/** @typedef {{ what: string, expected: string, seen: string }} Problem */
/** @typedef {{ problems: Problem[], known?: string[] }} Result */
/** @typedef {{ name: string, scene: object, run: (page: Page) => Promise<Result> }} Scenario */

const quote = JSON.stringify;

/** @param {string} what @param {unknown} expected @param {unknown} seen @returns {Problem[]} */
const compare = (what, expected, seen) =>
  quote(expected) === quote(seen) ? [] : [{ what, expected: quote(expected), seen: quote(seen) }];

/** One problem for each field that differs.
 * @param {Record<string, unknown>} expected @param {Record<string, unknown>} seen */
const compareFields = (expected, seen) => Object.keys(expected).flatMap((key) => compare(key, expected[key], seen[key]));

/** Clicks with the mouse on the element that `expression` finds in the page,
 * as soon as it is there.
 * @param {Page} page @param {string} expression */
async function click(page, expression) {
  await page.waitFor(`!!(${expression})`);
  const { x, y } = await page.evaluate(`uiCheck.target(${expression})`);
  await page.click(x, y);
}

/** @param {string} selector */
const one = (selector) => `document.querySelector(${quote(selector)})`;
/** @param {string} name */
const named = (name) => `uiCheck.named(${quote(name)})`;
/** @param {string} host @param {string} name */
const onCard = (host, name) => `uiCheck.onCard(${quote(host)}, ${quote(name)})`;

/** Both hosts of `twoHosts` are connected and have their list. */
const TWO_SESSIONS = `document.querySelectorAll(".row-session").length === 2`;

// ---- Which host an action hits --------------------------------------------

/** @typedef {{ name: string, command: string, act: (page: Page, host: string) => Promise<void> }} HostAction */

/** @type {HostAction[]} */
const hostActions = [
  {
    name: "Reload sessions",
    command: "list_sessions",
    async act(page, host) {
      await click(page, onCard(host, "More actions"));
      await click(page, named("Reload sessions"));
    },
  },
  {
    name: "Reload sessions by keyboard",
    command: "list_sessions",
    async act(page, host) {
      await page.press("E", "KeyE", 69, 10);
      const row = "document.activeElement.dataset.hostId";
      await page.waitFor(row);
      for (let i = 0; i < 5 && (await page.evaluate(row)) !== host; i++) await page.press("ArrowDown", "ArrowDown", 40);
      await page.press("Tab", "Tab", 9);
      await page.press("End", "End", 35);
      await page.press("ArrowDown", "ArrowDown", 40);
      await page.waitFor('document.activeElement.textContent === "Reload sessions"');
      await page.press(" ", "Space", 32);
    },
  },
  {
    name: "New session",
    command: "create_session",
    async act(page, host) {
      await click(page, onCard(host, "New session"));
      await page.waitFor(`${one("input[name=cwd]")}?.value === "/home/dev"`);
      await click(page, named("Create session"));
    },
  },
  {
    name: "Open a session",
    command: "open_terminal",
    act: (page, host) => click(page, `${onCard(host, "More actions")}.closest(".sb-host-block").querySelector(".row-session")`),
  },
  {
    name: "End session",
    command: "kill_session",
    async act(page, host) {
      const row = `${onCard(host, "More actions")}.closest(".sb-host-block").querySelector(".sb-session-row")`;
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...await page.evaluate(`uiCheck.target(${row})`) });
      await click(page, `${row}.querySelector(".session-menu-btn")`);
      await click(page, named("End session…"));
      await click(page, onCard(host, "End session"));
    },
  },
  {
    name: "Disconnect",
    command: "disconnect_host",
    async act(page, host) {
      await click(page, onCard(host, "More actions"));
      await click(page, named("Disconnect"));
    },
  },
  {
    name: "Remove",
    command: "remove_host",
    async act(page, host) {
      await click(page, onCard(host, "More actions"));
      await click(page, named("Remove…"));
      await click(page, onCard(host, "Remove"));
    },
  },
];

/** The focus is in a tile of the other host: an action that went by the
 * active host instead of the card it is on would hit that one.
 * @param {HostAction} action @param {string} host @param {string} other @returns {Scenario} */
const hitsItsHost = ({ name, command, act }, host, other) => ({
  name: `host of an action: ${name} on ${host}`,
  scene: twoHosts(other),
  async run(page) {
    await page.waitFor(TWO_SESSIONS);
    await click(page, one(".tile-terminal"));
    await page.waitFor(`${one(".tile.focused .tile-host")}?.textContent === ${quote(other)}`);
    await page.waitFor(`__CALLS__.some((call) => call.command === "open_terminal" && call.host === ${quote(other)})`);
    const before = await page.evaluate("__CALLS__.length");
    await act(page, host);
    // The app sends these two for both hosts at any time: the status poll,
    // and the new size of a tile a moment after the layout has changed.
    const calls = `__CALLS__.slice(${before}).filter((call) => call.host && !["poll_status", "resize_terminal"].includes(call.command))`;
    await page.waitFor(`${calls}.some((call) => call.command === ${quote(command)})`, `a call of ${command}`);
    return { problems: compare("hosts called", [host], await page.evaluate(`[...new Set(${calls}.map((call) => call.host))]`)) };
  },
});

// ---- The waiting lane at narrow widths ------------------------------------

/** @param {number} width @returns {Scenario} */
const laneAt = (width) => ({
  name: `waiting lane at ${width} px`,
  scene: sevenWaiting(width),
  async run(page) {
    const read = () =>
      page.evaluate(`(() => {
        const [title, count, more] = [".sb-lane-title", ".sb-lane-count", ".row-lane-more"].map((selector) => document.querySelector(selector));
        const head = document.querySelector("button.sb-lane-head");
        const next = head.querySelector(".sb-lane-next span");
        const heading = document.querySelector(".sb-head h1");
        const row = document.querySelector(".row-lane");
        const stem = row.querySelector(".row-name-stem");
        const suffix = row.querySelector(".row-name-suffix");
        return {
          "sessions heading readable": uiCheck.readable(heading, heading.parentElement),
          "host readable": uiCheck.readable(row.querySelector(".row-lane-host"), row),
          "suffix readable": uiCheck.readable(suffix, row),
          "aligned name": Math.abs(stem.getBoundingClientRect().bottom - suffix.getBoundingClientRect().bottom) < 1,
          "no horizontal scrolling": document.querySelector(".sb-list").scrollWidth <= document.querySelector(".sb-list").clientWidth,
          "width of the sidebar": document.querySelector("#sidebar").offsetWidth,
          title: title.textContent, "title readable": uiCheck.readable(title, head),
          count: count.textContent, "count readable": uiCheck.readable(count, head),
          next: next.textContent, "next readable": uiCheck.readable(next, head),
          rows: document.querySelectorAll(".row-lane").length,
          "last row": more.textContent, "last row readable": uiCheck.readable(more),
        };
      })()`);
    const expected = {
      "width of the sidebar": width,
      "sessions heading readable": true,
      "host readable": true, "suffix readable": true, "aligned name": true, "no horizontal scrolling": true,
      title: "Waiting for you", "title readable": true,
      count: "7", "count readable": true,
      next: "Next", "next readable": true,
      rows: 3,
      "last row": "Show all 7", "last row readable": true,
    };
    await page.waitFor(`!!${one(".row-lane-more")}`);
    const problems = compareFields(expected, await read());
    await click(page, one(".row-lane-more"));
    await page.waitFor(`${one(".row-lane-more")}.ariaExpanded === "true"`);
    problems.push(...compareFields({ ...expected, rows: 7, "last row": "Show fewer" }, await read()));
    // Scroll beyond the last waiting row even on a tall desktop.
    const scrolled = await page.evaluate(`(() => {
      const list = document.querySelector(".sb-list");
      list.style.maxHeight = "160px";
      list.scrollTop = list.scrollHeight;
      // Exercise a three-digit badge with the scrollbar present.
      const count = list.querySelector(".sb-lane-count");
      count.textContent = "119";
      const header = list.querySelector("button.sb-lane-head");
      const readable = (selector) => uiCheck.readable(header.querySelector(selector), header);
      const rect = (selector) => list.querySelector(selector).getBoundingClientRect();
      const head = rect("button.sb-lane-head");
      const at = (a, b) => Math.abs(a - b) < 1;
      return {
        "three-digit heading readable": readable(".sb-lane-title") && readable(".sb-lane-count") && readable(".sb-lane-next span"),
        "past waiting rows": rect(".row-lane-more").bottom < head.top,
        "waiting pinned": at(head.top, list.getBoundingClientRect().top),
        "host pinned below waiting": at(rect(".row-host").top, head.bottom),
        "actions pinned beside host": at(rect(".host-actions").top, head.bottom),
      };
    })()`);
    problems.push(...compareFields({
      "three-digit heading readable": true, "past waiting rows": true, "waiting pinned": true,
      "host pinned below waiting": true, "actions pinned beside host": true,
    }, scrolled));
    return { problems };
  },
});

/** @param {number} width @returns {Scenario} */
const finishedAt = (width) => ({
  name: `finished sessions at ${width} px`,
  scene: twoWaitingFourFinished(width),
  async run(page) {
    await page.waitFor(`!!${one(".sb-lane-clear")}`);
    const seen = await page.evaluate(`(() => {
      const [waiting, finished] = document.querySelectorAll(".sb-lane-group");
      const head = finished.querySelector(".sb-lane-head");
      const readable = (selector) => uiCheck.readable(finished.querySelector(selector), head);
      return {
        "waiting rows": waiting.querySelectorAll(".row-lane").length,
        "title readable": readable(".sb-lane-title"), "count readable": readable(".sb-lane-count"), "Clear readable": readable(".sb-lane-clear"),
        "finished rows": finished.querySelectorAll(".row-lane").length,
        count: finished.querySelector(".sb-lane-count").textContent,
        "last row": finished.querySelector(".row-lane-more").textContent,
      };
    })()`);
    const problems = compareFields(
      {
        "waiting rows": 2,
        "title readable": true, "count readable": true, "Clear readable": true,
        "finished rows": 1,
        count: "4",
        "last row": "Show all 4",
      },
      seen,
    );
    await click(page, one(".sb-lane-clear"));
    await page.waitFor(`document.querySelectorAll(".sb-lane-group").length === 1`, "only the waiting sessions");
    return { problems };
  },
});

// ---- The views -------------------------------------------------------------

/** Every pill there is and a New session that is blocked; the scene shows
 * each of them. */
const STATES = [
  ".st-waiting", ".st-busy", ".st-idle", ".st-ended", ".st-unknown", ".st-stale",
  ".state-pill--connected", ".state-pill--connecting", ".state-pill--disconnected", ".state-pill--failed",
  '.host-action-btn[aria-disabled="true"]',
];

/** @param {Page} page */
async function showEveryState(page) {
  await page.waitFor(`${quote(STATES)}.every((state) => document.querySelector(state))`, "every state");
  await click(page, one(".tile-terminal"));
  await page.waitFor(`!!${one('.row-session[aria-current="true"]')}`);
}

/** @typedef {{ name: string, scene?: object, open: (page: Page) => Promise<void>, chosen?: Record<string, string> }} View */

/** The views of the app. `chosen`: what is chosen there, and all it was
 * chosen from; contrast mode drops the tint, so it has to be marked in
 * another way. @type {View[]} */
const views = [
  {
    name: "the main window",
    async open(page) {
      // Exercise the session menu trigger on a row without the selection colour.
      await showEveryState(page);
      const row = await page.evaluate(`uiCheck.target(${one('.row-session:not([aria-current])')})`);
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...row });
      await page.waitFor('document.querySelectorAll(".session-menu-btn").length > 1');
    },
    chosen: { ".row-session": '[aria-current="true"]', ".tile": ".focused" },
  },
  {
    name: "the menu of a session",
    async open(page) {
      await showEveryState(page);
      await click(page, one('.row-session[aria-current="true"] + .session-menu-btn'));
      await page.waitFor(`!!${named("End session…")}`);
    },
  },
  {
    name: "the menu of a host",
    async open(page) {
      await showEveryState(page);
      await click(page, onCard("online", "More actions"));
      await page.waitFor(`!!${named("Remove…")}`);
    },
  },
  {
    name: "the question before Remove",
    async open(page) {
      await showEveryState(page);
      await click(page, onCard("online", "More actions"));
      await click(page, named("Remove…"));
      await page.waitFor(`!!${onCard("online", "Cancel")}`);
    },
  },
  {
    name: "the icon rail",
    async open(page) {
      await showEveryState(page);
      await click(page, named("Collapse sidebar"));
      await page.waitFor(`!!${named("Expand sidebar")}`);
    },
    chosen: { ".sb-rail-host": '[aria-current="true"]' },
  },
  {
    name: "the finished sessions",
    scene: twoWaitingFourFinished(240),
    open: (page) => page.waitFor(`!!${one(".sb-lane-clear")}`),
  },
  {
    name: "the finished sessions in the icon rail",
    scene: twoWaitingFourFinished(240),
    async open(page) {
      await page.waitFor(`!!${one(".sb-lane-clear")}`);
      await click(page, named("Collapse sidebar"));
      await page.waitFor(`!!${one(".sb-rail-finished")}`);
    },
  },
  {
    name: "quick open",
    scene: twoHosts("alpha"),
    async open(page) {
      await page.waitFor(TWO_SESSIONS);
      await page.press("P", "KeyP", 80, 10);
      await page.waitFor(`!!${one(".quick-open-option")}`);
    },
    chosen: { ".quick-open-option": '[aria-selected="true"]' },
  },
  {
    name: "the dialog New session",
    scene: twoHosts("alpha"),
    async open(page) {
      await page.waitFor(TWO_SESSIONS);
      await click(page, onCard("alpha", "New session"));
      await click(page, one(".dir-row"));
      await page.waitFor(`!!${one('.dir-row[aria-current="true"]')}`);
    },
    chosen: { ".dir-row": '[aria-current="true"]' },
  },
  {
    name: "the dialog Add host",
    scene: twoHosts("alpha"),
    async open(page) {
      await click(page, named("Add host"));
      await page.waitFor(`!!${one("select[name=auth]")}`);
    },
  },
  ...["General", "Appearance", "Terminal", "Shortcuts", "About"].map((section) => ({
    name: `settings, ${section}`,
    scene: twoHosts("alpha"),
    async open(/** @type {Page} */ page) {
      await click(page, named("Settings"));
      await click(page, named(section));
      await page.waitFor(`${one('.settings-tab[aria-selected="true"]')}.textContent === ${quote(section)}`);
    },
    chosen: {
      ".settings-tab": '[aria-selected="true"]',
      ...(section === "Appearance" ? { ".theme-card": ":has(input:checked)", ".accent-option .accent-dot": ":is(input:checked + *)" } : {}),
    },
  })),
  {
    name: "the first run",
    scene: noHosts,
    open: (page) => page.waitFor(`!!${one("#grid input[name=hostname]")}`),
  },
];

/** The dimmed sign of an out-of-date status. Its worst contrast today is
 * 2.0:1; anything lower is a new finding.
 * @param {{ name: string, ratio: number }} found */
const isStaleSign = ({ name, ratio }) => name.includes("ag-stale") && ratio >= 1.9;

/** @param {Page} page @returns {Promise<Result>} */
async function contrastInEveryVariant(page) {
  const { low, variants } = await page.evaluate(`(() => { const variants = uiCheck.variants(); return { low: uiCheck.lowContrasts(variants), variants: variants.length }; })()`);
  return {
    problems: [...compare("themes x accents", 6 * 7, variants), ...low.filter((found) => !isStaleSign(found)).map(tooLow)],
    known: low.some(isStaleSign) ? ["stale sign"] : [],
  };
}

/** @param {{ kind: string, name: string, least: number, ratio: number, variant: string, count: number }} found @returns {Problem} */
const tooLow = ({ kind, name, least, ratio, variant, count }) => ({
  what: `contrast of the ${kind} ${name}`,
  expected: `at least ${least}:1`,
  seen: `${ratio.toFixed(2)}:1 in ${variant}, too low ${count} times in all`,
});

/** The signs drawn by a fill alone. */
const FILLED_SIGNS = /ag-waiting|ag-busy|ag-ended|ind-on/;

/** @param {Page} page @param {Record<string, string>} chosen @returns {Promise<Result>} */
async function contrastMode(page, chosen) {
  await page.send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
  await page.waitFor(`matchMedia("(forced-colors: active)").matches`);
  const { low, covered, usable, swatches, marks } = await page.evaluate(`(() => {
    // The focus ring has the colour of a selection here.
    document.activeElement.blur();
    const names = (list) => list.map(uiCheck.nameOf);
    const gray = uiCheck.systemColor("GrayText");
    return {
      low: uiCheck.lowContrasts([{ base: "graphite", accent: "turquoise" }]),
      covered: uiCheck.coveredTexts(),
      usable: names([...document.querySelectorAll("button:disabled, button[aria-disabled='true']")].filter((el) => getComputedStyle(el).color !== gray)),
      swatches: [".accent-dot", ".theme-preview"].map((selector) => {
        const colors = [...document.querySelectorAll(selector)].map((el) => getComputedStyle(el).backgroundColor);
        return { what: selector, expected: colors.length, seen: new Set(colors).size };
      }),
      marks: ${quote(Object.entries(chosen))}.map(([selector, one]) => {
        const all = [...document.querySelectorAll(selector)];
        const numbers = (list) => list.map((el) => all.indexOf(el) + 1);
        return { what: selector, expected: numbers(all.filter((el) => el.matches(one))), seen: numbers(uiCheck.outlined(all)) };
      }),
    };
  })()`);
  const signs = low.filter(({ name }) => FILLED_SIGNS.test(name));
  return {
    problems: [
      ...low.filter((found) => !signs.includes(found)).map(tooLow),
      ...compare("covered texts", [], covered),
      ...compare("disabled buttons that look usable", [], usable),
      ...swatches.flatMap(({ what, expected, seen }) => compare(`colours of ${what}`, expected, seen)),
      ...marks.flatMap(({ what, expected, seen }) => [...compare(`${what} marked as chosen, by position`, expected, seen), ...(expected.length === 1 ? [] : compare(`chosen ${what}`, 1, expected.length))]),
    ].map((problem) => ({ ...problem, what: `contrast mode: ${problem.what}` })),
    known: signs.length > 0 ? ["filled signs"] : [],
  };
}

/** Offered twice for one session: in its row and on its tile. */
const TWICE = "button Close terminal, in ";
const CONTROLS = ["button", "link", "textbox", "searchbox", "combobox", "listbox", "option", "checkbox", "radio", "switch", "slider", "spinbutton", "tab", "menuitem"];

/** @param {any} node */
const isControl = ({ ignored, role, properties }) =>
  !ignored && role.value !== "RootWebArea" &&
  (CONTROLS.includes(role.value) || properties?.some((/** @type {any} */ { name, value }) => name === "focusable" && value.value));

/** The accessibility tree, and the tag of each element. The browser answers
 * one after the other, and the app can draw a list anew in between; then the
 * two do not fit and it asks again.
 * @param {Page} page */
async function readTree(page) {
  for (let i = 0; i < 10; i++) {
    const tags = tagsIn((await page.send("DOM.getDocument", { depth: -1 })).root);
    const { nodes } = await page.send("Accessibility.getFullAXTree");
    if (nodes.filter(isControl).every((/** @type {any} */ node) => tags.has(node.backendDOMNodeId))) return { tags, nodes };
  }
  throw new Error("the page keeps changing: the accessibility tree does not fit the elements");
}

/** @param {any} root @returns {Map<number, string>} */
function tagsIn(root) {
  const tags = new Map();
  const visit = (/** @type {any} */ node) => {
    // The attributes come as one list: name, value, name, value ...
    const at = (node.attributes ?? []).findIndex((/** @type {string} */ value, /** @type {number} */ i) => i % 2 === 0 && value === "class");
    tags.set(node.backendNodeId, `<${node.localName} class="${at < 0 ? "" : node.attributes[at + 1]}">`);
    (node.children ?? []).forEach(visit);
  };
  visit(root);
  return tags;
}

/** The names in the accessibility tree: what a screen reader gets. A name,
 * together with the nearest named element around it, stands for one action.
 * @param {Page} page @returns {Promise<Result>} */
async function accessibleNames(page) {
  const { tags, nodes } = await readTree(page);
  const byId = new Map(nodes.map((/** @type {any} */ node) => [node.nodeId, node]));
  const nameOf = (/** @type {any} */ node) => (node.ignored ? "" : (node.name?.value ?? "").trim());
  /** @type {Problem[]} */
  const problems = [];
  /** The tags of the controls with this name in this place. @type {Map<string, string[]>} */
  const controls = new Map();
  for (const node of nodes.filter(isControl)) {
    const tag = tags.get(node.backendDOMNodeId) ?? "";
    const name = `${node.role.value} ${nameOf(node)}`;
    if (nameOf(node) === "") problems.push({ what: "name of a control", expected: "a name", seen: `none on ${tag}` });
    // An empty host card offers New session twice: in its toolbar and, with
    // this button, as the next step below "No sessions".
    if (name === "button New session" && tag.includes("session-list-new")) continue;
    let place = byId.get(node.parentId);
    while (place && nameOf(place) === "") place = byId.get(place.parentId);
    const key = `${name}, in ${nameOf(place)}`;
    controls.set(key, [...(controls.get(key) ?? []), tag]);
  }
  for (const [key, found] of controls) {
    if (found.length <= (key.startsWith(TWICE) ? 2 : 1)) continue;
    problems.push({ what: "controls with the same name in one place", expected: "one", seen: `${found.length} x ${key}, on ${[...new Set(found)].join(", ")}` });
  }
  if (controls.size === 0) problems.push({ what: "controls in the accessibility tree", expected: "some", seen: "none" });
  return { problems };
}

/** @param {View} view @returns {Scenario} */
const viewIsReadable = ({ name, scene = everyState, open, chosen = {} }) => ({
  name: `names, contrast and contrast mode: ${name}`,
  scene,
  async run(page) {
    await open(page);
    const results = [await accessibleNames(page), await contrastInEveryVariant(page), await contrastMode(page, chosen)];
    return { problems: results.flatMap(({ problems }) => problems), known: results.flatMap(({ known = [] }) => known) };
  },
});

/** What the views show and the check lets pass, each with its reason. A full
 * run fails when one of them no longer occurs. @type {Record<string, string>} */
export const KNOWN = {
  "stale sign": "the sign of an out-of-date status is dimmed to below 3:1; the words next to it (\"As of ...\") are not",
  "filled signs": "contrast mode drops the signs drawn by a fill; the words next to them stay (docs/abnahme-handarbeit.md)",
};

/** @type {Scenario[]} */
export const scenarios = [
  ...hostActions.flatMap((action) => [hitsItsHost(action, "alpha", "beta"), hitsItsHost(action, "beta", "alpha")]),
  ...[208, 240, 320].flatMap((width) => [laneAt(width), finishedAt(width)]),
  ...views.map(viewIsReadable),
];
