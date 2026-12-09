// Tests for `directory-tree.ts`. Besides the basic cases they check the three
// duties named in its header on their own (the hidden-entries switch,
// `errorKind` instead of a `switch` of its own, the concurrent ancestor
// chain): a requirement that is built right but asserted by no test
// disappears as easily as one never built.
//
// The mock of `@tauri-apps/api/core` follows `host-form.test.ts`, but it does
// NOT resolve by itself: it queues every request in `pending`. Only so can two
// things be checked that a mock resolving at once would hide: that all four
// requests of the ancestor chain are sent BEFORE the first is answered, and
// that the answers are applied from the root down even when they arrive in
// reverse order.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { mountDirectoryTree, type DirectoryTreeHandle } from "./directory-tree";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invokeMock(...a) }));

/** The mock's file system. `.cache` lies under `/home/u` on purpose: the
 * hidden-entries switch needs a dot entry on a level that the tree expands
 * by itself. */
const FS: Record<string, string[]> = {
  "/": ["home", "root", "tmp"],
  "/home": ["u"],
  "/home/u": [".cache", "repo"],
  "/home/u/repo": ["src"],
  "/home/u/repo/src": [],
  "/home/u/.cache": [],
  "/root": ["secret"],
  "/root/secret": [],
  "/tmp": [],
};

/** The login user's home directory, which `list_directories` resolves for an
 * empty `path`. On purpose NOT `/`: the tree is always rooted at `/` (the
 * ancestor chain starts there, and `setChildren` drops every path that is
 * not a child of a known node), and the assertion `row(el, "/")` in the
 * fallback test only tells something when the home directory is not the root
 * itself. */
const HOME = "/home/u";

interface Call {
  hostId: string;
  path: string;
  includeHidden: boolean;
}

interface Pending {
  path: string;
  settle: () => void;
}

let calls: Call[] = [];
let pending: Pending[] = [];
let order: "as-called" | "deepest-first" = "as-called";
/** Paths of the rows `scrollIntoView` was called on. jsdom does NOT
 * implement the method (`typeof … === "undefined"`), so it has to be created
 * here -- without this mock the assertion would check nothing, because the
 * optional call in `applyRoving` would simply do nothing. */
let scrolled: string[] = [];

/** A macrotask: drains the whole microtask queue without counting it out
 * (`await Promise.resolve()` per segment of the chain would be, with four
 * answers awaited one after another, a sum that has to be redone on every
 * code change). */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Answers what is pending now -- and then what came out of it (an expanded
 * level can trigger the next one).
 *
 * On purpose it does not walk over a COPY of the queue: an implementation
 * that sends its requests one after another would otherwise have nobody left
 * after the first pass to answer its second request, and the test would run
 * into the timeout instead of a readable assertion. */
async function flush(): Promise<void> {
  await tick();
  for (let guard = 0; guard < 50 && pending.length > 0; guard += 1) {
    const batch = pending;
    pending = [];
    if (order === "deepest-first") batch.sort((a, b) => b.path.length - a.path.length);
    for (const entry of batch) {
      entry.settle();
      await tick();
    }
  }
}

interface MountArgs {
  initialPath: string;
  onSelect?: (path: string) => void;
  denyFor?: string;
  notFoundFor?: string;
  /** Path -> a raw `Err(String)` that is NOT one of the three codes. */
  failFor?: { path: string; raw: string };
  resolveOrder?: "as-called" | "deepest-first";
  /** What `create_directory` answers: `"OK"` (the default) creates the
   * folder in the mock's file system, anything else is the raw
   * `Err(String)`. */
  createAnswer?: (parent: string, name: string) => string;
}

interface CreateCall {
  hostId: string;
  parent: string;
  name: string;
}

/** The calls of `create_directory` and their pending answers. As with
 * `pending`, nothing resolves by itself, so that the state WHILE creating
 * can be checked. */
let creates: CreateCall[] = [];
let pendingCreates: Array<() => void> = [];

/** Answers the pending create and then everything that comes out of it (the
 * reload of the parent folder). */
async function settleCreate(): Promise<void> {
  const batch = pendingCreates;
  pendingCreates = [];
  for (const settle of batch) settle();
  await flush();
}

interface Parts {
  el: HTMLElement;
  calls: Call[];
  onSelect: (path: string) => void;
  handle: DirectoryTreeHandle;
}

beforeEach(() => {
  calls = [];
  pending = [];
  creates = [];
  pendingCreates = [];
  scrolled = [];
  order = "as-called";
  document.body.replaceChildren();
  invokeMock.mockReset();
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push((this as HTMLElement).dataset.path ?? "");
  };
});

/** Mounts without waiting -- for the checks that need the state BEFORE the
 * first answer. */
function open(args: MountArgs): Parts {
  order = args.resolveOrder ?? "as-called";
  const errors = new Map<string, string>();
  if (args.denyFor !== undefined) errors.set(args.denyFor, "denied");
  if (args.notFoundFor !== undefined) errors.set(args.notFoundFor, "notfound");
  if (args.failFor !== undefined) errors.set(args.failFor.path, args.failFor.raw);

  // A copy of its own per tree: `create_directory` creates folders in it,
  // and the next case should see none of them.
  const fs: Record<string, string[]> = Object.fromEntries(
    Object.entries(FS).map(([path, entries]) => [path, [...entries]]),
  );

  invokeMock.mockImplementation((cmd: string, params: Record<string, unknown>) => {
    if (cmd === "create_directory") {
      const parent = params.parent as string;
      const name = params.name as string;
      creates.push({ hostId: params.hostId as string, parent, name });
      return new Promise((resolve, reject) => {
        pendingCreates.push(() => {
          const answer = args.createAnswer?.(parent, name) ?? "OK";
          if (answer !== "OK") {
            reject(answer);
            return;
          }
          const path = parent === "/" ? `/${name}` : `${parent}/${name}`;
          fs[parent] = [...(fs[parent] ?? []), name].sort();
          fs[path] = [];
          resolve({ path });
        });
      });
    }
    if (cmd !== "list_directories") return Promise.resolve(null);
    const path = params.path as string;
    const includeHidden = params.includeHidden as boolean;
    calls.push({ hostId: params.hostId as string, path, includeHidden });
    // The empty path resolves to the home directory, and the result says
    // which one it was.
    const resolved = path === "" ? HOME : path;
    // The state WHEN THE REQUEST IS SENT, as on a host: a list read before
    // the create does not know the new folder, even if its answer arrives
    // only afterwards.
    const entries = [...(fs[resolved] ?? [])];
    return new Promise((resolve, reject) => {
      pending.push({
        path,
        settle: () => {
          const raw = errors.get(path);
          if (raw !== undefined) {
            reject(raw);
            return;
          }
          resolve({
            path: resolved,
            entries: includeHidden ? entries : entries.filter((n) => !n.startsWith(".")),
          });
        },
      });
    });
  });

  const el = document.createElement("div");
  document.body.appendChild(el);
  const onSelect = args.onSelect ?? vi.fn();
  const handle = mountDirectoryTree(el, { hostId: "h1", initialPath: args.initialPath, onSelect });
  return { el, calls, onSelect, handle };
}

async function mount(args: MountArgs): Promise<Parts> {
  const parts = open(args);
  await flush();
  return parts;
}

/** Compared through the property instead of an attribute selector -- a
 * directory name may contain any character, and a selector string would have
 * to escape it (the same approach as in `sidebar.ts`). */
function row(el: HTMLElement, path: string): HTMLElement | null {
  return (
    Array.from(el.querySelectorAll<HTMLElement>("[data-path]")).find(
      (node) => node.dataset.path === path,
    ) ?? null
  );
}

function toggle(el: HTMLElement, path: string): void {
  row(el, path)!.click();
}

function press(el: HTMLElement, key: string): void {
  const active = document.activeElement;
  const target =
    active instanceof HTMLElement && el.contains(active)
      ? active
      : (el.querySelector('[tabindex="0"]') as HTMLElement);
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

/** Reads the REAL focus, not the roving tab stop: that the two go together
 * is the actual claim. The assertion on `tabindex` stands apart, in the test
 * "is ONE tab stop". */
function focusedPath(el: HTMLElement): string | undefined {
  const active = document.activeElement;
  return active instanceof HTMLElement && el.contains(active) ? active.dataset.path : undefined;
}

function hiddenBox(el: HTMLElement): HTMLInputElement {
  return el.querySelector('input[type="checkbox"]') as HTMLInputElement;
}

function setHidden(el: HTMLElement, on: boolean): void {
  const box = hiddenBox(el);
  box.checked = on;
  box.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("mountDirectoryTree", () => {
  it("requests the ancestor chain of the start path, one call per level from the root", async () => {
    // Four levels, four calls.
    const { calls } = await mount({ initialPath: "/home/u/repo" });
    expect(calls.map((c) => c.path)).toEqual([
      "/", "/home", "/home/u", "/home/u/repo",
    ]);
  });

  it("sends all four requests before the first is answered", async () => {
    // The test above checks the ORDER of the calls -- an implementation that
    // requests each level only after the answer to the previous one passes
    // it. The point, though, is ONE round-trip time instead of four, and
    // this is its assertion: nothing is answered, and all four requests are
    // already out.
    open({ initialPath: "/home/u/repo" });
    await tick();
    expect(calls.map((c) => c.path)).toEqual([
      "/", "/home", "/home/u", "/home/u/repo",
    ]);
  });

  it("does NOT call again when a level is expanded a second time", async () => {
    const { el, calls } = await mount({ initialPath: "/" });
    const before = calls.length;
    toggle(el, "/home");          // expand
    await flush();
    toggle(el, "/home");          // collapse
    toggle(el, "/home");          // expand again
    await flush();
    expect(calls.length).toBe(before + 1);
  });

  it("keeps the tree usable when a node has no read permission", async () => {
    // On a host the user does not administer, this is the normal case.
    const { el } = await mount({ initialPath: "/", denyFor: "/root" });
    toggle(el, "/root");
    await flush();
    expect(row(el, "/root")!.textContent).toContain("Permission denied");
    expect(row(el, "/home")).not.toBeNull();
  });

  it("is ONE tab stop", async () => {
    const { el } = await mount({ initialPath: "/" });
    const tabbable = el.querySelectorAll('[tabindex="0"]');
    expect(tabbable).toHaveLength(1);
  });

  it("moves the focus with the arrow keys instead of Tab", async () => {
    const { el } = await mount({ initialPath: "/" });
    press(el, "ArrowDown");
    expect(focusedPath(el)).toBe("/home");
    press(el, "ArrowRight");      // expand
    await flush();
    press(el, "ArrowLeft");       // collapse
    press(el, "ArrowLeft");       // to the parent node
    expect(focusedPath(el)).toBe("/");
  });

  it("chooses with Enter and reports the path", async () => {
    const onSelect = vi.fn();
    const { el } = await mount({ initialPath: "/", onSelect });
    press(el, "ArrowDown");
    press(el, "Enter");
    expect(onSelect).toHaveBeenCalledWith("/home");
  });

  it("falls back to the home directory when the start path is gone", async () => {
    // A working directory that disappears between two sessions is not the
    // user's mistake -- so the tree must not stand there empty, but it has to
    // SAY that it switched.
    const { el } = await mount({ initialPath: "/weg", notFoundFor: "/weg" });
    expect(el.textContent).toContain("home directory");
    expect(row(el, "/")).not.toBeNull();
  });

  it("applies the ancestor chain from the root down, even when the answers arrive in reverse order", async () => {
    // The test above checks the ORDER OF THE CALLS. This one checks the order
    // in which they are APPLIED -- a `Promise.all` that applies each answer
    // as it arrives passes that test and fails this one.
    //
    // Why it matters: `new DirTree("/")` knows only `/` at first. Nodes come
    // into being only as children of their parent, and `setChildren` drops
    // an unknown path SILENTLY (see the comment at `setChildren`). If the
    // answer for `/home/u` arrives before the one for `/home` and is applied
    // at once, it is lost, the tree does not open on the field value, and
    // nothing reports it.
    const { el } = await mount({
      initialPath: "/home/u/repo",
      resolveOrder: "deepest-first",
    });
    expect(row(el, "/home/u/repo")).not.toBeNull();
  });

  it("draws the chevron as an icon in the 16 px box, changing with the expanded state", async () => {
    const { el } = await mount({ initialPath: "/home" });
    const before = row(el, "/home")!.querySelector<HTMLElement>(".chev")!;
    expect(before.classList.contains("icon-box")).toBe(true);
    expect(before.getAttribute("aria-hidden")).toBe("true");
    expect(before.querySelector("svg[aria-hidden='true']")).not.toBeNull();
    const wasExpanded = row(el, "/home")!.getAttribute("aria-expanded") === "true";
    expect(before.dataset.icon).toBe(wasExpanded ? "chevron-down" : "chevron-right");
    toggle(el, "/home");
    await flush();
    expect(row(el, "/home")!.querySelector<HTMLElement>(".chev")!.dataset.icon).toBe(
      wasExpanded ? "chevron-right" : "chevron-down",
    );
  });
});

// From here on: the hidden-entries switch (duty 2 in the header of
// `directory-tree.ts`) and the filter state it leaves on a level, `errorKind`
// (duty 3), then operation and lifecycle. The chain order (duty 1) is checked
// above.
describe("mountDirectoryTree and the hidden-entries switch", () => {
  it("shows and hides the dot entries on the expanded levels", async () => {
    // Also: `invalidate` must not collapse the expanded levels -- if it did,
    // `.cache` would not be visible after the toggle even when it was
    // reloaded correctly.
    const { el } = await mount({ initialPath: "/home/u" });
    expect(row(el, "/home/u/.cache")).toBeNull();

    setHidden(el, true);
    await flush();
    expect(row(el, "/home/u/.cache")).not.toBeNull();

    setHidden(el, false);
    await flush();
    expect(row(el, "/home/u/.cache")).toBeNull();
  });

  it("reloads ONLY the expanded levels on a toggle", async () => {
    // Fetching every invalidated level at once would cost an SSH round trip
    // per collapsed level, against the point of the cache.
    const { el, calls } = await mount({ initialPath: "/" });
    toggle(el, "/home");
    await flush();
    toggle(el, "/home");          // loaded, but collapsed again
    const before = calls.length;

    setHidden(el, true);
    await flush();

    expect(calls.slice(before).map((c) => c.path)).toEqual(["/"]);
  });

  it("fetches a collapsed level afresh after a toggle instead of from the cache", async () => {
    // The other half of the same duty: EVERY loaded node is invalidated, the
    // collapsed one too. Without that, `expand()` would report `false` for
    // it, nothing would be fetched, and it would go on showing the old state
    // of the switch.
    const { el, calls } = await mount({ initialPath: "/" });
    toggle(el, "/home");
    await flush();
    toggle(el, "/home");
    setHidden(el, true);
    await flush();
    const before = calls.length;

    toggle(el, "/home");
    await flush();

    expect(calls.slice(before).map((c) => c.path)).toEqual(["/home"]);
    expect(calls[calls.length - 1].includeHidden).toBe(true);
  });
});

// No node records WHICH filter state produced its children: `request()`
// captures the current value when it is sent, and afterwards only the request
// itself knows it (`askedWith` in `load` and `openOn`). These tests cover a
// start path below a dot segment, a toggle racing a pending request, and the
// safety net in `openOn` for a segment that its parent does not list.
describe("mountDirectoryTree and the filter state of a level", () => {
  it("opens on a path with a dot segment and turns the switch on visibly", async () => {
    // A saved working path with a dot segment is no oddity: folders such as
    // `.git` are what the switch is for. With `includeHidden: false` the
    // backend filters `.cache` out of the list of `/home/u`, the node never
    // comes into being, and the tree can only report that it cannot open
    // there, although the path exists.
    const { el, calls } = await mount({ initialPath: "/home/u/.cache" });

    expect(row(el, "/home/u/.cache")).not.toBeNull();
    // Turned on visibly: the user saved the path themselves, so it is no
    // guess that they want to see it -- but then the switch has to say so
    // too, otherwise it stands on "off" while hidden entries show.
    expect(hiddenBox(el).checked).toBe(true);
    expect(calls.every((c) => c.includeHidden)).toBe(true);
  });

  it("says so when the tree can NOT open on the field value", async () => {
    // The safety net in `openOn`: if the host does not return a segment of
    // the chain in its parent's list, the node does not come into being, and
    // every `setChildren`/`setError` on it comes to nothing. Standing beside
    // it without a word is the one option ruled out.
    const { el } = await mount({ initialPath: "/home/ghost" });
    expect(el.textContent).toContain("/home/ghost");
    expect(row(el, "/home")).not.toBeNull();
  });

  it("does not leave the ANCESTOR CHAIN in the old filter state when the switch is toggled during its requests", async () => {
    // The same gap as for the reload of a level, here in the requests of the
    // ancestor chain. `openOn` sends its four requests through `request()`
    // directly; a segment of the chain is not `loaded` while in flight, and
    // that is why `setIncludeHidden` skips it. Without bookkeeping of its
    // own, the four answers land with the OLD state, and `expand()` reports
    // `false` for them from then on.
    const { el } = open({ initialPath: "/home/u/repo" });
    setHidden(el, true);          // toggle before any answer of the chain
    await flush();

    expect(row(el, "/home/u/.cache")).not.toBeNull();

    // Here too the cached level holds the new state.
    toggle(el, "/home/u");
    toggle(el, "/home/u");
    await flush();
    expect(row(el, "/home/u/.cache")).not.toBeNull();
  });

  it("also says so when the missing segment of the chain answers with an ERROR", async () => {
    // The node check has to come before the error branch: `setError` drops a
    // path without a node as silently as `setChildren`, and the tree would
    // stand one level too high without a word.
    const { el } = await mount({ initialPath: "/home/ghost", denyFor: "/home/ghost" });
    expect(el.textContent).toContain("/home/ghost");
    expect(row(el, "/home")).not.toBeNull();
  });

  it("clears the notice as soon as a navigation succeeds", async () => {
    // Otherwise it would survive every later successful navigation: the user
    // works their way to the right folder by hand, and the notice still says
    // the tree could not get there.
    const { el } = await mount({ initialPath: "/home/ghost" });
    expect(el.textContent).toContain("/home/ghost");

    toggle(el, "/home/u");
    await flush();

    expect(el.textContent).not.toContain("/home/ghost");
  });

  it("does not leave a level in the old filter state when the switch is toggled during its request", async () => {
    // `setIncludeHidden` skips every node with a pending request through
    // `!node.loaded`: neither invalidated nor reloaded. When the answer lands,
    // `setChildren` would set `loaded = true` with the children of the OLD
    // filter state.
    const { el } = await mount({ initialPath: "/home" });
    toggle(el, "/home/u");   // the request runs with includeHidden=false
    setHidden(el, true);          // toggle BEFORE it is answered
    await flush();

    expect(row(el, "/home/u/.cache")).not.toBeNull();

    // And the cache would not repair a stale level: `expand()` would report
    // `false` for it from then on, so collapsing and expanding again would
    // not fetch it. Only a second toggle would.
    toggle(el, "/home/u");
    toggle(el, "/home/u");
    await flush();
    expect(row(el, "/home/u/.cache")).not.toBeNull();
  });
});

describe("mountDirectoryTree and the error channel", () => {
  it("does not claim a missing read permission for prose from the transport", async () => {
    // The raw error is translated with `errorKind` only. The needle is chosen
    // with care: it CONTAINS "denied" and exposes any comparison by
    // `includes`.
    const { el } = await mount({
      initialPath: "/",
      failFor: { path: "/tmp", raw: "Permission denied (publickey)." },
    });
    toggle(el, "/tmp");
    await flush();

    expect(row(el, "/tmp")!.textContent).toContain("Could not be read");
    expect(row(el, "/tmp")!.textContent).not.toContain("Permission denied");
  });
});

describe("mountDirectoryTree, operation and lifecycle", () => {
  it("also chooses with a mouse click and reports the path", async () => {
    // Choosing has two ways; `Enter` covers only one of them.
    const onSelect = vi.fn();
    const { el } = await mount({ initialPath: "/", onSelect });
    toggle(el, "/home");
    expect(onSelect).toHaveBeenCalledWith("/home");
  });

  it("reports expandability only where there is something to expand", async () => {
    // `/tmp` is loaded and empty -- a leaf. `aria-expanded="false"` on it
    // would send assistive technology looking for children that do not
    // exist. `/home` is not loaded yet; there the opposite is unknown, and
    // the attribute stays.
    const { el } = await mount({ initialPath: "/" });
    expect(row(el, "/home")!.hasAttribute("aria-expanded")).toBe(true);

    toggle(el, "/tmp");
    await flush();

    expect(row(el, "/tmp")!.hasAttribute("aria-expanded")).toBe(false);
  });

  it("jumps to the ends of the visible list with Home and End", async () => {
    const { el } = await mount({ initialPath: "/" });
    press(el, "End");
    expect(focusedPath(el)).toBe("/tmp");
    press(el, "Home");
    expect(focusedPath(el)).toBe("/");
  });

  it("opens on the home directory for an empty start path", async () => {
    // The empty path is the ONLY way there -- the app never resolves a tilde
    // in a remote path.
    const { el, calls } = await mount({ initialPath: "" });
    expect(calls[0].path).toBe("");
    expect(row(el, HOME)).not.toBeNull();
    expect(row(el, "/")).not.toBeNull();
  });

  it("empties the container on dispose", async () => {
    const { el, handle } = await mount({ initialPath: "/" });
    handle.dispose();
    expect(el.textContent).toBe("");
  });

  it("sends not a single further request after dispose", async () => {
    // "Open the dialog, press Esc at once" is no edge case -- and the empty
    // start path is the longest way: the answer to `list_directories("")` is
    // still pending, and only from it does the whole ancestor chain arise.
    // Without a guard that would be three SSH round trips here, for a dialog
    // nobody sees any more.
    const { calls, handle } = open({ initialPath: "" });
    handle.dispose();
    const before = calls.length;

    await flush();

    expect(calls.slice(before).map((c) => c.path)).toEqual([]);
  });

  it("drops a level whose answer arrives only after dispose", async () => {
    // The sequence of `load()` itself: expand a folder, then close the
    // dialog before the answer is there. The same normal case as "open the
    // dialog, press Esc at once", only one click later.
    //
    // WHAT THIS TEST DOES NOT DO: it does NOT turn red when the two
    // `disposed` guards in `load()` are removed. It pins the sequence as a
    // WHOLE -- one round trip per expand, nothing after that, and the
    // container is empty -- not those guards. Why they are not pinned is
    // said at `load()` itself.
    const { el, calls, handle } = await mount({ initialPath: "/" });
    toggle(el, "/home");
    const before = calls.length;

    handle.dispose();
    await flush();

    expect(calls.slice(before).map((c) => c.path)).toEqual([]);
    expect(el.textContent).toBe("");
  });

  it("keeps the keyboard focus across a toggle of the hidden-entries switch", async () => {
    // The switch briefly shrinks `visible()` to the root; if the memory were
    // overwritten then, a keyboard user would lose their place on EVERY
    // toggle.
    //
    // The cause is NOT `invalidate`: every brief shrinking of `visible()`
    // would cost the same -- also a node that really disappears from the
    // remote machine.
    const { el } = await mount({ initialPath: "/home/u/repo" });
    press(el, "Home");
    press(el, "ArrowDown");
    press(el, "ArrowDown");
    press(el, "ArrowDown");
    expect(focusedPath(el)).toBe("/home/u/repo");

    setHidden(el, true);
    await flush();

    expect(focusedPath(el)).toBe("/home/u/repo");
  });

  it("brings the expanded row into view without taking the focus", async () => {
    // Otherwise the tree would open on its target and leave it out of sight
    // -- `.dir-tree-rows` shows ten rows (seven in a window at most 720 px
    // high, five in the compact view), and with a realistic `/` the target
    // stands below them. The first run takes no focus on purpose (it would
    // take it from the text field next to the tree), but it still has to
    // scroll.
    const { el } = await mount({ initialPath: "/home/u/repo" });
    expect(scrolled[scrolled.length - 1]).toBe("/home/u/repo");
    expect(focusedPath(el)).toBeUndefined();
  });
});

// UX spec §7.6: a click in the list "Recent" chooses like a click in the
// tree, and the tree opens there.
describe("mountDirectoryTree: chosen from outside (reveal)", () => {
  it("expands on the chosen path without reporting it and without taking the focus", async () => {
    const onSelect = vi.fn();
    const { el, calls, handle } = await mount({ initialPath: "/", onSelect });
    const before = calls.length;

    handle.reveal("/home/u/repo");
    await flush();

    expect(calls.slice(before).map((c) => c.path)).toEqual(["/", "/home", "/home/u", "/home/u/repo"]);
    expect(row(el, "/home/u/repo")).not.toBeNull();
    expect(el.querySelector<HTMLElement>('[tabindex="0"]')?.dataset.path).toBe("/home/u/repo");
    expect(scrolled[scrolled.length - 1]).toBe("/home/u/repo");
    // A caller choosing from outside has already chosen: no second report.
    expect(onSelect).not.toHaveBeenCalled();
    expect(focusedPath(el)).toBeUndefined();
  });

  it("wins over an expansion still under way", async () => {
    const { el, handle } = open({ initialPath: "/home/u/repo" });
    handle.reveal("/tmp");
    await flush();

    // The answers of the start arrive after the choice and have no effect.
    expect(row(el, "/home/u")).toBeNull();
    expect(el.querySelector<HTMLElement>('[tabindex="0"]')?.dataset.path).toBe("/tmp");
    expect(el.querySelector(".dir-row-note")).toBeNull();
  });

  it("turns the hidden-entries switch on for a dot segment", async () => {
    const { el, handle } = await mount({ initialPath: "/" });
    handle.reveal("/home/u/.cache");
    await flush();
    expect(hiddenBox(el).checked).toBe(true);
    expect(row(el, "/home/u/.cache")).not.toBeNull();
  });

  it("falls back to the home directory when the path is gone", async () => {
    const { el, handle } = await mount({ initialPath: "/", notFoundFor: "/weg" });
    handle.reveal("/weg");
    await flush();
    expect(el.textContent).toContain("'/weg' no longer exists");
    expect(el.querySelector<HTMLElement>('[tabindex="0"]')?.dataset.path).toBe(HOME);
  });

  it("clears the notices of the previous expansion", async () => {
    const gone = await mount({ initialPath: "/weg", notFoundFor: "/weg" });
    expect(gone.el.textContent).toContain("home directory");
    gone.handle.reveal("/tmp");
    await flush();
    expect(gone.el.querySelector<HTMLElement>(".dir-tree-notice")?.hidden).toBe(true);

    document.body.replaceChildren();
    const ghost = await mount({ initialPath: "/home/ghost" });
    expect(ghost.el.textContent).toContain("/home/ghost");
    ghost.handle.reveal("/tmp");
    await flush();
    expect(ghost.el.querySelector<HTMLElement>(".dir-tree-notice")?.hidden).toBe(true);
  });

  it("sends no request after dispose", async () => {
    const { calls, handle } = await mount({ initialPath: "/" });
    handle.dispose();
    const before = calls.length;
    handle.reveal("/home/u/repo");
    await flush();
    expect(calls.slice(before)).toEqual([]);
  });
});

// ---------------------------------------------------------------------
// Toolbar, selection mark and "New folder" (session dialog spec 2026-12-06
// §2 and §3.2).
// ---------------------------------------------------------------------

function homeButton(el: HTMLElement): HTMLButtonElement {
  return el.querySelector(".dir-tree-home") as HTMLButtonElement;
}

function newButton(el: HTMLElement): HTMLButtonElement {
  return el.querySelector(".dir-tree-new") as HTMLButtonElement;
}

function createRow(el: HTMLElement): HTMLElement | null {
  return el.querySelector<HTMLElement>(".dir-new");
}

function nameField(el: HTMLElement): HTMLInputElement {
  return el.querySelector('.dir-new input[type="text"]') as HTMLInputElement;
}

function createButton(el: HTMLElement): HTMLButtonElement {
  return el.querySelector(".dir-new-create") as HTMLButtonElement;
}

function cancelButton(el: HTMLElement): HTMLButtonElement {
  return el.querySelector(".dir-new-cancel") as HTMLButtonElement;
}

function createMessage(el: HTMLElement): HTMLElement {
  return el.querySelector(".dir-new-msg") as HTMLElement;
}

/** Types like a user: the value and an `input` event. */
function type(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function key(target: HTMLElement, name: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

/** The paths of the rows with the selection mark. */
function marked(el: HTMLElement): string[] {
  return Array.from(el.querySelectorAll<HTMLElement>('[data-path][aria-current="true"]')).map(
    (node) => node.dataset.path ?? "",
  );
}

/** The path of the row with the tab stop. */
function station(el: HTMLElement): string | undefined {
  return el.querySelector<HTMLElement>('[data-path][tabindex="0"]')?.dataset.path;
}

function notice(el: HTMLElement): HTMLElement {
  return el.querySelector(".dir-tree-notice") as HTMLElement;
}

describe("mountDirectoryTree: toolbar and selection mark", () => {
  it("the toolbar holds Home, New folder and the switch, in this order", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    const tools = el.querySelector(".dir-tree-tools") as HTMLElement;
    expect(Array.from(tools.children).map((child) => child.className)).toEqual([
      "btn btn--secondary btn--row dir-tree-tool dir-tree-home",
      "btn btn--secondary btn--row dir-tree-tool dir-tree-new",
      "dir-tree-hidden",
    ]);
    expect(homeButton(el).textContent).toBe("Home");
    // The name is on the button: the compact view hides the word.
    expect(homeButton(el).getAttribute("aria-label")).toBe("Home folder");
    expect(newButton(el).textContent).toBe("New folder");
    expect(newButton(el).hasAttribute("aria-label")).toBe(false);
    // The toolbar stands above the notice and above the rows.
    expect(Array.from((el.firstElementChild as HTMLElement).children).map((child) => child.className)).toEqual([
      "dir-tree-tools",
      "dir-tree-notice",
      "dir-tree-rows",
    ]);
  });

  it("no button of the tree can submit a form", async () => {
    // The tree sits in the `<form>` of the session dialog; a `<button>`
    // without a type is a submit button there. The buttons of the input row
    // too.
    const { el } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    const buttons = Array.from(el.querySelectorAll("button"));
    expect(buttons.length).toBeGreaterThan(8);
    for (const button of buttons) expect(button.type, button.className).toBe("button");
  });

  it("every row carries a folder icon after the chevron", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    for (const node of el.querySelectorAll<HTMLElement>("[data-path]")) {
      expect(Array.from(node.children).slice(0, 3).map((child) => child.className)).toEqual([
        "chev icon-box",
        "dir-row-icon icon-box",
        "row-label",
      ]);
      expect(node.querySelector(".dir-row-icon")?.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("the row of the start path carries the mark, and no other row", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    expect(marked(el)).toEqual(["/home/u/repo"]);
  });

  it("a trailing slash on the start path does not change the mark", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo/" });
    expect(marked(el)).toEqual(["/home/u/repo"]);
  });

  it("a click moves the mark", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    toggle(el, "/tmp");
    expect(marked(el)).toEqual(["/tmp"]);
  });

  it("arrow keys move the tab stop, not the mark; Enter then moves the mark to it", async () => {
    const { el, onSelect } = await mount({ initialPath: "/home/u/repo" });
    press(el, "ArrowUp");
    expect(station(el)).toBe("/home/u");
    expect(marked(el)).toEqual(["/home/u/repo"]);
    expect(onSelect).not.toHaveBeenCalled();

    press(el, "Enter");
    expect(marked(el)).toEqual(["/home/u"]);
    expect(onSelect).toHaveBeenLastCalledWith("/home/u");
  });

  it("the focus does not scroll by itself: only the row-by-row scrolling picks the visible part", async () => {
    // Chromium puts a focused element outside the visible part into its
    // middle. An arrow key past the edge would then jump by half a box
    // instead of scrolling by one row (measured in the browser, session
    // dialog spec 2026-12-06 §10.1, item 5).
    const { el } = await mount({ initialPath: "/home/u/repo" });
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    try {
      scrolled = [];
      press(el, "ArrowDown");
      expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
      expect(scrolled).toEqual(["/home/u/repo/src"]);

      // The same for the field of the input row.
      focus.mockClear();
      scrolled = [];
      newButton(el).click();
      expect(focus.mock.instances[focus.mock.instances.length - 1]).toBe(nameField(el));
      expect(focus.mock.calls[focus.mock.calls.length - 1]).toEqual([{ preventScroll: true }]);
      expect(scrolled[scrolled.length - 1]).toBe("");
    } finally {
      focus.mockRestore();
    }
  });

  it("mark() puts the mark on the field's path, without a call, focus or scrolling", async () => {
    const { el, calls, handle } = await mount({ initialPath: "/home/u/repo" });
    const before = calls.length;
    const rowsBefore = Array.from(el.querySelectorAll("[data-path]"));
    scrolled = [];

    handle.mark("/home/u");
    expect(marked(el)).toEqual(["/home/u"]);
    // The field may end in a slash.
    handle.mark("/home/");
    expect(marked(el)).toEqual(["/home"]);
    handle.mark("/");
    expect(marked(el)).toEqual(["/"]);

    // What is in the field need not exist in the tree: then no row carries
    // the mark, instead of the mark staying on the old row.
    handle.mark("/home/u/rep");
    expect(marked(el)).toEqual([]);
    handle.mark("");
    expect(marked(el)).toEqual([]);

    expect(calls.length).toBe(before);
    expect(station(el)).toBe("/home/u/repo");
    expect(scrolled).toEqual([]);
    // The same elements: `mark` runs on every keystroke in the field and does
    // not redraw.
    expect(Array.from(el.querySelectorAll("[data-path]"))).toEqual(rowsBefore);
  });

  it("a mark without a row appears as soon as the row comes into being", async () => {
    const { el, handle } = await mount({ initialPath: "/home/u/repo" });
    handle.mark("/root/secret");
    expect(marked(el)).toEqual([]);
    press(el, "ArrowDown");
    press(el, "ArrowDown");
    expect(station(el)).toBe("/root");
    press(el, "ArrowRight");
    await flush();
    expect(marked(el)).toEqual(["/root/secret"]);
  });

  it("reveal() puts the mark on its target", async () => {
    const { el, handle } = await mount({ initialPath: "/home/u/repo" });
    handle.reveal("/root/secret");
    await flush();
    expect(marked(el)).toEqual(["/root/secret"]);
    expect(station(el)).toBe("/root/secret");
  });

  it("after the fallback to the home directory no row carries the mark", async () => {
    // The caller's field still names the path that no longer exists. The tab
    // stop is on the home directory, the mark nowhere: otherwise it would
    // claim that the field names this folder.
    const { el } = await mount({ initialPath: "/home/u/weg", notFoundFor: "/home/u/weg" });
    expect(notice(el).hidden).toBe(false);
    expect(station(el)).toBe(HOME);
    expect(marked(el)).toEqual([]);
  });

  it("with an empty start path no row carries the mark until the caller sets it", async () => {
    // `onInitialPath` is a suggestion; only the caller knows whether it lands
    // in the field (the user may have typed in the meantime).
    const { el, handle } = await mount({ initialPath: "" });
    expect(station(el)).toBe(HOME);
    expect(marked(el)).toEqual([]);
    handle.mark(HOME);
    expect(marked(el)).toEqual([HOME]);
  });

  it("Home requests the home directory, chooses it and expands on it", async () => {
    const { el, calls, onSelect } = await mount({ initialPath: "/tmp" });
    const before = calls.length;
    homeButton(el).click();
    await flush();

    // The empty path is the only way to the home directory; then the
    // ancestor chain on it.
    expect(calls.slice(before).map((c) => c.path)).toEqual(["", "/", "/home", HOME]);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenLastCalledWith(HOME);
    expect(marked(el)).toEqual([HOME]);
    expect(station(el)).toBe(HOME);
    expect(row(el, "/home/u/repo")).not.toBeNull();
    expect(notice(el).hidden).toBe(true);
  });

  it("when Home fails, the tree stays as it is and the notice says so", async () => {
    const { el, onSelect } = await mount({
      initialPath: "/home/u/repo",
      failFor: { path: "", raw: "host not connected" },
    });
    const before = Array.from(el.querySelectorAll<HTMLElement>("[data-path]")).map((n) => n.dataset.path);
    homeButton(el).click();
    await flush();

    expect(notice(el).hidden).toBe(false);
    expect(notice(el).textContent).toBe(
      "The home folder could not be opened. Try again, or type the path into the field above.",
    );
    // The root carries no error and stays expanded: the tree the user has in
    // front of them does not collapse.
    expect(Array.from(el.querySelectorAll<HTMLElement>("[data-path]")).map((n) => n.dataset.path)).toEqual(before);
    expect(row(el, "/")!.querySelector(".dir-row-error")).toBeNull();
    expect(marked(el)).toEqual(["/home/u/repo"]);
    expect(onSelect).not.toHaveBeenCalled();

    // The next navigation clears the notice.
    toggle(el, "/tmp");
    expect(notice(el).hidden).toBe(true);
  });

  it("a click while Home runs wins: the late answer chooses nothing", async () => {
    const { el, onSelect } = await mount({ initialPath: "/tmp" });
    homeButton(el).click();
    // The answer for the empty path is still pending.
    toggle(el, "/root");
    await flush();
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenLastCalledWith("/root");
    expect(marked(el)).toEqual(["/root"]);
    expect(station(el)).toBe("/root");
  });
});

describe("mountDirectoryTree: New folder", () => {
  it("opens the input row below the row with the tab stop, with the focus in the field", async () => {
    const { el, calls } = await mount({ initialPath: "/home/u/repo" });
    const before = calls.length;
    newButton(el).click();

    const line = createRow(el)!;
    expect(line.previousElementSibling).toBe(row(el, "/home/u/repo"));
    // The first child: the existing children follow below it.
    expect(line.nextElementSibling).toBe(row(el, "/home/u/repo/src"));
    // Indented like the children of its folder.
    expect(line.style.getPropertyValue("--dir-depth")).toBe("4");

    const input = nameField(el);
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-label")).toBe("Name of the new folder in /home/u/repo");
    expect(input.placeholder).toBe("Folder name");
    expect(createButton(el).textContent).toBe("Create");
    expect(createButton(el).disabled).toBe(true);
    expect(cancelButton(el).textContent).toBe("Cancel");
    expect(createMessage(el).getAttribute("role")).toBe("status");
    expect(createMessage(el).textContent).toBe("");
    // A folder already expanded and loaded costs no call.
    expect(calls.length).toBe(before);
    // The row is brought into view.
    expect(scrolled[scrolled.length - 1]).toBe("");
  });

  it("creates in the folder with the tab stop, not in the one with the mark", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    press(el, "ArrowUp");
    expect(marked(el)).toEqual(["/home/u/repo"]);
    newButton(el).click();
    expect(createRow(el)!.previousElementSibling).toBe(row(el, "/home/u"));
    expect(nameField(el).getAttribute("aria-label")).toBe("Name of the new folder in /home/u");
  });

  it("expands and loads a collapsed folder", async () => {
    const { el, calls } = await mount({ initialPath: "/home/u/repo" });
    press(el, "ArrowDown");
    press(el, "ArrowDown");
    expect(station(el)).toBe("/root");
    const before = calls.length;
    newButton(el).click();
    expect(calls.slice(before).map((c) => c.path)).toEqual(["/root"]);
    expect(row(el, "/root")!.getAttribute("aria-expanded")).toBe("true");
    await flush();
    expect(createRow(el)!.previousElementSibling).toBe(row(el, "/root"));
    expect(createRow(el)!.nextElementSibling).toBe(row(el, "/root/secret"));
  });

  it("the input row also opens below a folder that cannot be read", async () => {
    // Read and write permission are two different things; only the host can
    // say whether the create works.
    const { el } = await mount({ initialPath: "/home/u/repo", denyFor: "/root" });
    press(el, "ArrowDown");
    press(el, "ArrowDown");
    newButton(el).click();
    await flush();
    expect(row(el, "/root")!.querySelector(".dir-row-error")?.textContent).toBe("Permission denied");
    expect(createRow(el)!.previousElementSibling).toBe(row(el, "/root"));
    expect(nameField(el).getAttribute("aria-label")).toBe("Name of the new folder in /root");
  });

  it("Create stays disabled while the trimmed name is empty", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    type(nameField(el), "   ");
    expect(createButton(el).disabled).toBe(true);
    // Enter with an empty name creates nothing, but still stops the form.
    expect(key(nameField(el), "Enter").defaultPrevented).toBe(true);
    expect(creates).toEqual([]);
    type(nameField(el), " x ");
    expect(createButton(el).disabled).toBe(false);
  });

  it("Enter creates; then the new folder is chosen as after a click", async () => {
    const { el, calls, onSelect } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    const input = nameField(el);
    type(input, "  neu  ");
    const before = calls.length;

    // The field sits in the dialog's `<form>`: Enter must not submit it.
    expect(key(input, "Enter").defaultPrevented).toBe(true);
    // Trimmed, with the tree's host.
    expect(creates).toEqual([{ hostId: "h1", parent: "/home/u/repo", name: "neu" }]);

    // While creating: nothing can be changed, and no second request.
    expect(input.readOnly).toBe(true);
    expect(createButton(el).disabled).toBe(true);
    expect(cancelButton(el).disabled).toBe(true);
    expect(newButton(el).disabled).toBe(true);
    expect(createMessage(el).textContent).toBe("Creating…");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    key(input, "Enter");
    createButton(el).click();
    newButton(el).click();
    expect(creates).toHaveLength(1);
    expect(el.querySelectorAll(".dir-new")).toHaveLength(1);
    expect(onSelect).not.toHaveBeenCalled();

    await settleCreate();

    expect(createRow(el)).toBeNull();
    // The parent folder was read again, once.
    expect(calls.slice(before).map((c) => c.path)).toEqual(["/home/u/repo"]);
    const fresh = row(el, "/home/u/repo/neu")!;
    expect(marked(el)).toEqual(["/home/u/repo/neu"]);
    expect(station(el)).toBe("/home/u/repo/neu");
    expect(document.activeElement).toBe(fresh);
    // Not expanded, but expandable: its content has not been read.
    expect(fresh.getAttribute("aria-expanded")).toBe("false");
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenLastCalledWith("/home/u/repo/neu");
    expect(newButton(el).disabled).toBe(false);
  });

  it("the Create button creates like Enter", async () => {
    const { el, onSelect } = await mount({ initialPath: "/tmp" });
    newButton(el).click();
    type(nameField(el), "projekt");
    createButton(el).click();
    expect(creates).toEqual([{ hostId: "h1", parent: "/tmp", name: "projekt" }]);
    await settleCreate();
    expect(onSelect).toHaveBeenLastCalledWith("/tmp/projekt");
    expect(marked(el)).toEqual(["/tmp/projekt"]);
  });

  it("below the root no double slash appears", async () => {
    const { el, onSelect } = await mount({ initialPath: "/" });
    newButton(el).click();
    type(nameField(el), "srv");
    key(nameField(el), "Enter");
    expect(creates).toEqual([{ hostId: "h1", parent: "/", name: "srv" }]);
    await settleCreate();
    expect(onSelect).toHaveBeenLastCalledWith("/srv");
    expect(marked(el)).toEqual(["/srv"]);
  });

  it.each([
    ["a/b", "A folder name can't contain a slash (/). Create nested folders one at a time."],
    [".", "'.' and '..' can't be used as a folder name. Pick another name."],
    ["..", "'.' and '..' can't be used as a folder name. Pick another name."],
    ["a\tb", "The name contains a character that can't be used here. Remove it."],
    ["x".repeat(256), "This name is too long. Shorten it."],
    [
      "x;",
      "The name must not end with a semicolon (;): tmux could not start a session in that folder. Pick another name.",
    ],
  ])("refuses the name %j at the field without asking the host", async (name, text) => {
    const { el, calls } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    const input = nameField(el);
    type(input, name);
    const before = calls.length;
    scrolled = [];
    key(input, "Enter");

    expect(creates).toEqual([]);
    expect(calls.length).toBe(before);
    expect(createMessage(el).textContent).toBe(text);
    // The row grows with the message: it is brought into view again.
    expect(scrolled).toEqual([""]);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(createMessage(el).id);
    expect(createMessage(el).id).not.toBe("");
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe(name);

    // With the first character typed, the message no longer applies.
    type(input, "neu");
    expect(createMessage(el).textContent).toBe("");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(input.hasAttribute("aria-describedby")).toBe(false);
  });

  it.each([
    ["exists", "'neu' already exists in /home/u/repo. Pick another name, or choose the existing folder."],
    ["denied", "You don't have permission to create a folder in /home/u/repo. Pick another place."],
    ["notfound", "/home/u/repo no longer exists on the host. Pick another folder."],
    ["notdir", "/home/u/repo is not a folder. Pick another place."],
    [
      "failed",
      "The host could not create 'neu' in /home/u/repo. Check the name and the free space, then try again.",
    ],
    [
      "outcome_unknown",
      "The app could not confirm that 'neu' was created. The list was reloaded; check it before trying again.",
    ],
    // Prose (the backend's name rule, "host not connected", a transport
    // error) appears word for word.
    ["host not connected", "Could not create the folder: host not connected"],
  ])("shows the answer %j at the field and reads the parent folder again", async (raw, text) => {
    const { el, calls, onSelect } = await mount({
      initialPath: "/home/u/repo",
      createAnswer: () => raw,
    });
    newButton(el).click();
    const input = nameField(el);
    type(input, "neu");
    const before = calls.length;
    key(input, "Enter");
    await settleCreate();

    expect(createMessage(el).textContent).toBe(text);
    // The row stays with the name, and the user keeps typing.
    expect(createRow(el)).not.toBeNull();
    expect(input.value).toBe("neu");
    expect(input.readOnly).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(createMessage(el).id);
    expect(createButton(el).disabled).toBe(false);
    expect(cancelButton(el).disabled).toBe(false);
    expect(newButton(el).disabled).toBe(false);
    // After EVERY answer: the list shows what holds on the host.
    expect(calls.slice(before).map((c) => c.path)).toEqual(["/home/u/repo"]);
    expect(onSelect).not.toHaveBeenCalled();
    expect(marked(el)).toEqual(["/home/u/repo"]);
    // It is a `status` at the field, not a second alert node.
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });

  it("a dot name turns Show hidden entries on before the reload", async () => {
    const { el, calls, onSelect } = await mount({ initialPath: "/home/u/repo" });
    expect(hiddenBox(el).checked).toBe(false);
    newButton(el).click();
    type(nameField(el), ".env");
    const before = calls.length;
    key(nameField(el), "Enter");
    await settleCreate();

    expect(hiddenBox(el).checked).toBe(true);
    const after = calls.slice(before);
    // Every level exactly once, and all with hidden entries: the parent
    // folder is not fetched twice (once by the switch, once by the reload).
    expect(after.map((c) => c.path).sort()).toEqual(["/", "/home", "/home/u", "/home/u/repo"]);
    expect(after.every((c) => c.includeHidden)).toBe(true);
    expect(row(el, "/home/u/repo/.env")).not.toBeNull();
    expect(marked(el)).toEqual(["/home/u/repo/.env"]);
    expect(document.activeElement).toBe(row(el, "/home/u/repo/.env"));
    expect(onSelect).toHaveBeenLastCalledWith("/home/u/repo/.env");
  });

  it("Escape closes only the input row and gives the focus back to New folder", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    // The dialog shell listens for Escape at `document` and would close the
    // whole dialog.
    const onDocument = vi.fn();
    document.addEventListener("keydown", onDocument);
    try {
      newButton(el).click();
      type(nameField(el), "halb");
      const escape = key(nameField(el), "Escape");
      expect(escape.defaultPrevented).toBe(true);
      expect(onDocument).not.toHaveBeenCalled();
      expect(createRow(el)).toBeNull();
      expect(document.activeElement).toBe(newButton(el));
      expect(creates).toEqual([]);

      // From one of the two buttons as well.
      newButton(el).click();
      cancelButton(el).focus();
      key(cancelButton(el), "Escape");
      expect(onDocument).not.toHaveBeenCalled();
      expect(createRow(el)).toBeNull();
    } finally {
      document.removeEventListener("keydown", onDocument);
    }
  });

  it("while creating, Escape keeps the dialog open and leaves the row in place", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    const onDocument = vi.fn();
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    // Listening only from here on: Enter passes through (only its default is
    // prevented), Escape does not.
    document.addEventListener("keydown", onDocument);
    try {
      const escape = key(nameField(el), "Escape");
      expect(escape.defaultPrevented).toBe(true);
      expect(onDocument).not.toHaveBeenCalled();
      expect(createRow(el)).not.toBeNull();
      await settleCreate();
      expect(row(el, "/home/u/repo/neu")).not.toBeNull();
    } finally {
      document.removeEventListener("keydown", onDocument);
    }
  });

  it("Cancel closes the input row and gives the focus back", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    type(nameField(el), "halb");
    cancelButton(el).click();
    expect(createRow(el)).toBeNull();
    expect(document.activeElement).toBe(newButton(el));
    expect(creates).toEqual([]);
  });

  it("during an IME composition, Enter and Escape belong to the field", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    type(nameField(el), "にほん");
    const enter = key(nameField(el), "Enter", { isComposing: true });
    const escape = key(nameField(el), "Escape", { isComposing: true });
    expect(enter.defaultPrevented).toBe(false);
    expect(escape.defaultPrevented).toBe(false);
    expect(creates).toEqual([]);
    expect(createRow(el)).not.toBeNull();
  });

  it("at most one input row: a click on a row closes it, New folder starts it anew", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    type(nameField(el), "halb");
    toggle(el, "/tmp");
    expect(createRow(el)).toBeNull();

    newButton(el).click();
    expect(nameField(el).getAttribute("aria-label")).toBe("Name of the new folder in /tmp");
    type(nameField(el), "halb");
    newButton(el).click();
    expect(el.querySelectorAll(".dir-new")).toHaveLength(1);
    // Started anew: empty, with the focus.
    expect(nameField(el).value).toBe("");
    expect(document.activeElement).toBe(nameField(el));
  });

  it("Home and reveal() close the input row", async () => {
    const { el, handle } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    homeButton(el).click();
    expect(createRow(el)).toBeNull();
    await flush();

    newButton(el).click();
    handle.reveal("/tmp");
    expect(createRow(el)).toBeNull();
    await flush();
  });

  it("the input row survives a redraw: the same field, its value, its focus", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    const input = nameField(el);
    type(input, "abc");

    // The switch invalidates every level and reloads the expanded ones; the
    // tree redraws several times, in between without the folder's row.
    setHidden(el, true);
    expect(nameField(el)).toBe(input);
    expect(document.activeElement).toBe(input);
    await flush();

    expect(nameField(el)).toBe(input);
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe("abc");
    expect(document.activeElement).toBe(input);
    expect(createRow(el)!.previousElementSibling).toBe(row(el, "/home/u/repo"));
    // The tab stop is still on exactly one row.
    expect(el.querySelectorAll('[data-path][tabindex="0"]')).toHaveLength(1);
  });

  it("keys in the input row neither move the tab stop nor choose", async () => {
    const { el, onSelect } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    const input = nameField(el);
    for (const name of ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"]) {
      // Not prevented: the cursor in the field should move.
      expect(key(input, name).defaultPrevented, name).toBe(false);
    }
    expect(station(el)).toBe("/home/u/repo");
    expect(document.activeElement).toBe(input);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("an older list does not overwrite the reloaded one", async () => {
    // "New folder" on a collapsed folder sends that folder's first list
    // request. A quick typist creates before it is answered; the reload is
    // then the second request for the same path. If the first one arrives
    // last, it does not know the new folder.
    const { el } = await mount({ initialPath: "/home/u/repo" });
    press(el, "ArrowDown");
    press(el, "ArrowDown");
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");

    const answer = pendingCreates;
    pendingCreates = [];
    for (const settle of answer) settle();
    await tick();
    expect(pending.map((entry) => entry.path)).toEqual(["/root", "/root"]);
    const [stale, fresh] = pending;
    pending = [];
    fresh.settle();
    await tick();
    stale.settle();
    await tick();

    expect(row(el, "/root/neu")).not.toBeNull();
    expect(marked(el)).toEqual(["/root/neu"]);
    expect(row(el, "/root")!.querySelector(".dir-row-note")).toBeNull();
  });

  it("after dispose, the late answer of the create does nothing", async () => {
    const { el, calls, onSelect, handle } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    handle.dispose();
    const before = calls.length;
    await settleCreate();
    expect(calls.length).toBe(before);
    expect(onSelect).not.toHaveBeenCalled();
    expect(el.childElementCount).toBe(0);
  });

  it("a click on a row while the host answers wins over the new folder", async () => {
    const { el, onSelect } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    toggle(el, "/tmp");
    await settleCreate();

    expect(createRow(el)).toBeNull();
    // The folder was created and is in the list, but the later choice stands.
    expect(row(el, "/home/u/repo/neu")).not.toBeNull();
    expect(marked(el)).toEqual(["/tmp"]);
    expect(station(el)).toBe("/tmp");
    expect(onSelect).not.toHaveBeenCalledWith("/home/u/repo/neu");
  });

  it("typing in the field while the host answers wins over the new folder", async () => {
    const { el, onSelect, handle } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    handle.mark("/tmp");
    await settleCreate();

    expect(row(el, "/home/u/repo/neu")).not.toBeNull();
    expect(marked(el)).toEqual(["/tmp"]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("the new folder is chosen, but the focus stays where the user moved it", async () => {
    const { el, onSelect } = await mount({ initialPath: "/home/u/repo" });
    const elsewhere = document.createElement("input");
    document.body.appendChild(elsewhere);
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    elsewhere.focus();
    await settleCreate();

    expect(marked(el)).toEqual(["/home/u/repo/neu"]);
    expect(onSelect).toHaveBeenLastCalledWith("/home/u/repo/neu");
    expect(document.activeElement).toBe(elsewhere);
  });

  it("a failure leaves the focus where the user moved it", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo", createAnswer: () => "denied" });
    const elsewhere = document.createElement("input");
    document.body.appendChild(elsewhere);
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    elsewhere.focus();
    await settleCreate();

    expect(createMessage(el).textContent).toContain("permission");
    expect(document.activeElement).toBe(elsewhere);
  });

  it.each(["exists", "outcome_unknown"])(
    "a dot name the host answers with %s turns Show hidden entries on, so the folder can be found",
    async (answer) => {
      const { el } = await mount({ initialPath: "/home/u/repo", createAnswer: () => answer });
      expect(hiddenBox(el).checked).toBe(false);
      newButton(el).click();
      type(nameField(el), ".venv");
      key(nameField(el), "Enter");
      await settleCreate();

      expect(hiddenBox(el).checked).toBe(true);
      expect(createRow(el)).not.toBeNull();
    },
  );

  it("a refused dot name that cannot exist leaves Show hidden entries off", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo", createAnswer: () => "denied" });
    newButton(el).click();
    type(nameField(el), ".venv");
    key(nameField(el), "Enter");
    await settleCreate();

    expect(hiddenBox(el).checked).toBe(false);
  });

  it("Enter on a row closes the input row, as a click does", async () => {
    const { el, onSelect } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    type(nameField(el), "halb");
    row(el, "/home/u/repo")!.focus();
    press(el, "Enter");

    expect(createRow(el)).toBeNull();
    expect(onSelect).toHaveBeenLastCalledWith("/home/u/repo");
  });

  it("an unconfirmed create whose reload fails does not claim the list was reloaded", async () => {
    const { el } = await mount({
      initialPath: "/home/u/repo",
      denyFor: "/root",
      createAnswer: () => "outcome_unknown",
    });
    press(el, "ArrowDown");
    press(el, "ArrowDown");
    newButton(el).click();
    await flush();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    await settleCreate();

    expect(createMessage(el).textContent).toBe(
      "The app could not confirm that 'neu' was created, and /root could not be read again. Check the folder on the host before trying again.",
    );
  });

  it("an unconfirmed create whose reload works says the list was reloaded", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo", createAnswer: () => "outcome_unknown" });
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    await settleCreate();

    expect(createMessage(el).textContent).toContain("The list was reloaded");
  });

  // The reload after the create hits a level that is already loaded. If it
  // fails, the old list is no longer the truth: expanding the row again asks
  // the host, and the old children do not show beside the error hint.
  it("a failed reload of a loaded level is requested again on the next expand, without its old children", async () => {
    const { el, calls } = await mount({ initialPath: "/home/u/repo" });
    expect(row(el, "/home/u/repo/src")).not.toBeNull();
    // From now on the host refuses to list the folder.
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd: string, params: Record<string, unknown>) => {
      const answer = base(cmd, params) as Promise<unknown>;
      return cmd === "list_directories" && params.path === "/home/u/repo"
        ? answer.then(() => Promise.reject("denied"))
        : answer;
    });
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    await settleCreate();
    expect(row(el, "/home/u/repo")!.querySelector(".dir-row-error")).not.toBeNull();
    expect(row(el, "/home/u/repo")!.getAttribute("aria-expanded")).toBe("false");

    const before = calls.length;
    toggle(el, "/home/u/repo");

    expect(calls.slice(before).map((c) => c.path)).toEqual(["/home/u/repo"]);
    expect(row(el, "/home/u/repo/src")).toBeNull();
  });
});
