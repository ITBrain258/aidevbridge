// The directory tree of the "New session" dialog. It knows the host and a
// path, nothing else -- no sessions, no `AppState`.
//
// The bookkeeping (which node is expanded, loaded, failed) lives without the
// DOM in `../state/dir-tree`; this file is the view on it and the only place
// that calls `list_directories`. Three duties that the state layer rightly
// leaves to its caller are met here, each named at its place in the code:
//
//  1. The ancestor chain is fetched concurrently but applied from the ROOT
//     DOWN (`openOn`). `setChildren` silently drops a path it does not know
//     yet.
//  2. The hidden-entries switch invalidates EVERY loaded node but reloads
//     only the expanded ones (`setIncludeHidden`).
//  3. A raw `Err(String)` of `list_directories` is translated with
//     `errorKind` only, never with a `switch` of its own (`request`).
//
// The roving tab stop (design system spec 2026-07-27 §5.2) has the same shape
// here as the sidebar's (list, toolbar and host menu): one `apply…` as the
// only writer of the `0`, one `move…To`, one keyboard listener. There is no
// shared module for these copies of one rule.
//
// FOR THE DIALOG THAT EMBEDS IT: the TREE is one tab stop, and the toolbar
// above it holds three more ("Home", "New folder", the hidden-entries
// switch), so this module takes four places in the tab order. While the
// input row of "New folder" is open, its field and its two buttons join them.
//
// "New folder" (session dialog spec 2026-12-06 §2) is the module's second
// backend call and the only one that changes the host: `create_directory`
// creates exactly one folder. The input row stands INSIDE the box of rows,
// below the row of its parent folder, and survives every redraw (`render`).

import { invoke } from "@tauri-apps/api/core";
import {
  DirTree,
  ancestry,
  createErrorKind,
  errorKind,
  folderNameProblem,
  type DirNode,
} from "../state/dir-tree";
import { icon, type IconName } from "../icons";
import { t } from "../i18n/t";

export interface DirectoryTreeOptions {
  hostId: string;
  /** The path on whose ancestor chain the tree starts expanded. Empty means
   *  the home directory.
   *
   *  A path that no longer exists on the host is NOT an error for the
   *  caller: the tree falls back to the home directory by itself and says so
   *  in a line above its rows. */
  initialPath: string;
  /** Fires AT MOST ONCE and ONLY when `initialPath` was empty: with the home
   * directory the tree resolved for it. It does not fire when that request
   * fails, after `dispose()`, or after `reveal` or "Home" started a new
   * expansion first.
   *
   * Kept apart from `onSelect`, although both report a path, because they
   * mean different things: `onSelect` means "the user has chosen", this one
   * means "this is the start path you could not name". The difference is not
   * cosmetic: the caller may react to a choice unconditionally, but not to
   * this report. It arrives only after an SSH round trip
   * (`list_directories("")`), and by then the user may long have typed
   * something themselves. A caller that takes both through the same callback
   * can no longer tell the two cases apart at the receiving end and wipes the
   * input away. */
  onInitialPath?: (path: string) => void;
  /** Fires on EVERY click on a row and on `Enter` -- so also while merely
   * browsing, not only on a final choice.
   *
   * On purpose: a row is ONE `<button>` (a `<button>` inside a `<button>`
   * would be invalid), so there is no separate chevron to click. The same
   * click has to expand AND choose, otherwise one of the two would be left
   * to the keyboard alone. A connected text field therefore follows the
   * navigation; a caller that does not want that needs a confirm step of its
   * own.
   *
   * Also fires after "Home" (with the home directory) and after "New folder"
   * (with the created folder): both are a choice. Neither fires if the user
   * chose something else while the host was answering. */
  onSelect: (path: string) => void;
}

export interface DirectoryTreeHandle {
  /** Expands the tree on `path`, as at the start on a start path -- for a
   * choice outside the tree (the list "Recent" in the session dialog, UX spec
   * §7.6). An expansion still under way applies nothing after that. Reports
   * nothing to `onSelect`: the caller has already chosen. The selection mark
   * moves to `path` as well. */
  reveal(path: string): void;
  /** Tells the tree which path is in the caller's field; the row of this
   * path carries the selection mark (`aria-current`), and no other row does.
   *
   * The mark means "this folder is in the field", not "this is where the
   * tree is". The tree sets it itself where it reports the choice
   * (`onSelect`), on `reveal` and on a given `initialPath`. But it cannot see
   * what the user types into the field, or whether the caller adopted the
   * home directory from `onInitialPath`: this call tells it both. Costs no
   * backend call and moves neither the focus nor the scroll position. */
  mark(path: string): void;
  /** MUST run when the dialog closes. Empties the container, removes the
   * handlers of the rows, the switch, "Home" and "New folder", and sets the
   * lock behind which a late answer does no more work.
   *
   * Without this call the handlers stay on the (then orphaned) elements, and
   * every pending `list_directories` answer builds the tree again, although
   * nobody sees it any more. Nothing survives `dispose()`: a dialog opened
   * again fetches afresh, since the host's answer is the truth, not a local
   * copy (spec 2026-07-25 §5.3). */
  dispose(): void;
}

interface DirectoryListingDto {
  path: string;
  entries: string[];
}

interface DirectoryCreatedDto {
  path: string;
}

type Reply =
  | { ok: true; path: string; entries: string[] }
  | { ok: false; kind: NonNullable<DirNode["error"]> };

/** The open input row of "New folder". Its elements are made once when it
 * opens and stay the same until it closes. */
interface CreateRow {
  /** The folder to create in. */
  parent: string;
  /** Between the submit and the reload of the parent folder. */
  busy: boolean;
  node: HTMLDivElement;
  input: HTMLInputElement;
  create: HTMLButtonElement;
  cancel: HTMLButtonElement;
  message: HTMLParagraphElement;
}

/** Counts the trees of the page: the message of the input row needs an `id`
 * for `aria-describedby` to point to. */
let treeCount = 0;

/** A path without a trailing slash, the root excepted: that is how the
 * tree's nodes are named. `/home/u/` in the field means the row `/home/u`. */
function plainPath(path: string): string {
  const cut = path.replace(/\/+$/, "");
  return cut === "" && path.startsWith("/") ? "/" : cut;
}

/** The tree is ALWAYS rooted here, also when it falls back to the home
 * directory: `ancestry()` starts its chain at `/` without exception, and
 * `setChildren` drops every path that is not a child of a known node. A tree
 * rooted at `/home/u` would have its first `setChildren("/")` dropped
 * silently. The home directory decides what is EXPANDED, not where the root
 * is. */
const ROOT = "/";

export function mountDirectoryTree(
  el: HTMLElement,
  opts: DirectoryTreeOptions,
): DirectoryTreeHandle {
  let disposed = false;
  let includeHidden = false;
  /** The row that wants the single tab stop (see `effectiveFocus`). */
  let focusPath = ROOT;
  /** Paths with a pending request; their rows show the loading note. */
  const loading = new Set<string>();
  /** The sequence number of the latest request of `load`, per path. */
  const loadTurn = new Map<string, number>();
  let fallback: { path: string; home: string } | null = null;
  let unreachable: { path: string; name: string; parent: string } | null = null;
  /** Counts the expansion runs: the start is run 0, and each `reveal` and
   * each "Home" begins a new one. An older run applies no answer from then
   * on -- otherwise a late start would expand the tree on its own path again,
   * over the user's choice. */
  let navigation = 0;
  /** The path in the caller's field (see `mark`); its row carries the
   * selection mark. Empty, or without a row in the tree: no mark. */
  let selectedPath = plainPath(opts.initialPath);
  /** "Home" has failed; the notice stands above the tree until a click on a
   * row, "Home" again or `reveal` clears it. */
  let homeFailed = false;
  /** Counts the user's choices (click, Enter, "Home", a created folder). An
   * answer to "Home" after which the user has chosen again chooses nothing:
   * the later choice stands. */
  let choice = 0;
  let creating: CreateRow | null = null;
  treeCount += 1;
  const messageId = `dir-new-msg-${treeCount}`;

  const tree = new DirTree(ROOT);

  el.replaceChildren();

  const root = document.createElement("div");
  root.className = "dir-tree";

  /** A toolbar button: icon and word. The word has an element of its own so
   * that the compact view can hide it. */
  function toolButton(name: IconName, text: string): HTMLButtonElement {
    const button = document.createElement("button");
    // Explicitly: the tree sits in the `<form>` of the session dialog, and a
    // `<button>` without a type submits it.
    button.type = "button";
    button.className = "btn btn--secondary btn--row dir-tree-tool";
    button.appendChild(icon(name, 14));
    const label = document.createElement("span");
    label.className = "dir-tree-tool-label";
    label.textContent = text;
    button.appendChild(label);
    return button;
  }

  const tools = document.createElement("div");
  tools.className = "dir-tree-tools";

  const homeButton = toolButton("house", t("dirTree.home"));
  homeButton.classList.add("dir-tree-home");
  // The name is on the button itself: the compact view hides the word, and
  // "Home" alone would not say whose.
  homeButton.setAttribute("aria-label", t("dirTree.home.label"));
  homeButton.title = t("dirTree.home.label");
  tools.appendChild(homeButton);

  const newButton = toolButton("folder-plus", t("dirTree.new"));
  newButton.classList.add("dir-tree-new");
  tools.appendChild(newButton);

  const hiddenLabel = document.createElement("label");
  hiddenLabel.className = "dir-tree-hidden";
  const hiddenBox = document.createElement("input");
  hiddenBox.type = "checkbox";
  hiddenBox.name = "includeHidden";
  hiddenLabel.appendChild(hiddenBox);
  hiddenLabel.appendChild(document.createTextNode(t("dirTree.hidden.label")));
  tools.appendChild(hiddenLabel);
  root.appendChild(tools);

  // `role="status"`, because the fallback to the home directory is nothing
  // the user triggered: it has to be announced without interrupting the work
  // (no `alert` -- it is not an error).
  const notice = document.createElement("p");
  notice.className = "dir-tree-notice";
  notice.setAttribute("role", "status");
  notice.hidden = true;
  root.appendChild(notice);

  const rows = document.createElement("div");
  rows.className = "dir-tree-rows";
  root.appendChild(rows);

  el.appendChild(root);

  /** ONE place translates the raw `Err(String)` of `list_directories`, and
   * it is `errorKind`: the same return value carries the machine-readable
   * codes of the remote script AND transport prose. A `switch` of its own
   * here would bring back the defect the Rust side avoids
   * (`ListError::Failed`): a default branch that claims a reason it does not
   * know.
   *
   * The error branch is attached to the promise SYNCHRONOUSLY when the
   * request is sent, not when it is awaited: `openOn` sends one request per
   * segment of the chain and awaits them one after another. Until then a
   * rejected promise would have no handler and surface as an unhandled
   * rejection. */
  function request(path: string): Promise<Reply> {
    return invoke<DirectoryListingDto>("list_directories", {
      hostId: opts.hostId,
      path,
      includeHidden,
    }).then(
      (dto) => ({ ok: true, path: dto.path, entries: dto.entries }) as Reply,
      (err: unknown) => ({ ok: false, kind: errorKind(String(err)) }) as Reply,
    );
  }

  function errorText(kind: NonNullable<DirNode["error"]>): string {
    switch (kind) {
      case "denied":
        return t("dirTree.error.denied");
      case "notfound":
        return t("dirTree.error.notfound");
      case "notdir":
        return t("dirTree.error.notdir");
      case "failed":
        return t("dirTree.error.failed");
    }
  }

  /** Loading and errors carry TEXT, not only colour (spec 2026-07-25 §7.7).
   * The class adds the colour; it is never the only channel. */
  function noteFor(node: DirNode): { cls: string; text: string } | null {
    if (loading.has(node.path)) return { cls: "dir-row-note", text: t("dirTree.loading") };
    if (node.error !== null) {
      return { cls: "dir-row-note dir-row-error", text: errorText(node.error) };
    }
    return null;
  }

  function buildRow(node: DirNode): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ab-row dir-row";
    button.dataset.path = node.path;
    // The indent goes to the row as a COUNT; the step width stays in the
    // stylesheet, so no pixel value stands in the TypeScript.
    button.style.setProperty("--dir-depth", String(node.depth));
    // Only on nodes that CAN be expanded at all. A loaded, empty directory is
    // a leaf: `aria-expanded="false"` on it would report to assistive
    // technology an expandability that does not exist, and the user would
    // look for children that never come. As long as the node is not loaded,
    // the opposite is unknown, so the attribute stays.
    if (!node.loaded || node.children.length > 0) {
      button.setAttribute("aria-expanded", String(node.expanded));
    }
    button.tabIndex = -1;

    // An icon instead of the characters "▾"/"▸" (UI v2 spec §11.5 and
    // §13.1): the box keeps its 16 pixels whatever the font, and `data-icon`
    // makes the state checkable without comparing the SVG content.
    const chev = document.createElement("span");
    chev.className = "chev icon-box";
    chev.setAttribute("aria-hidden", "true");
    const chevName = node.expanded ? "chevron-down" : "chevron-right";
    chev.dataset.icon = chevName;
    chev.appendChild(icon(chevName));
    button.appendChild(chev);

    // The folder icon says what a row IS; the chevron before it only says
    // whether it is expanded. A class of its own instead of `.chev`, so that
    // each of the two can be styled by itself.
    const folder = document.createElement("span");
    folder.className = "dir-row-icon icon-box";
    folder.setAttribute("aria-hidden", "true");
    folder.appendChild(icon("folder", 14));
    button.appendChild(folder);

    // The selection mark: `aria-current` as on the chosen session row of the
    // sidebar, plus the tint from the stylesheet. Not `aria-selected`: the
    // rows are buttons, not options of a list box.
    if (node.path === selectedPath) button.setAttribute("aria-current", "true");

    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = node.name;
    button.appendChild(label);

    const note = noteFor(node);
    if (note !== null) {
      const span = document.createElement("span");
      span.className = note.cls;
      span.textContent = note.text;
      button.appendChild(span);
    }

    button.addEventListener("click", () => {
      if (!disposed) activate(node.path);
    });
    return button;
  }

  function parentPath(path: string): string | null {
    if (path === ROOT) return null;
    const cut = path.lastIndexOf("/");
    return cut <= 0 ? ROOT : path.slice(0, cut);
  }

  function nameOf(path: string): string {
    const cut = path.lastIndexOf("/");
    return cut < 0 ? path : path.slice(cut + 1);
  }

  /** Does the path have a segment that starts with a dot?
   *
   * Then the backend filters exactly this segment out of its parent's list
   * while `include_hidden` is false. The node would never come into being,
   * and the tree could not open on the path; `openOn` could only say so. A
   * saved working path with a dot segment is no exotic case: folders such as
   * `.git` are what the switch is for. */
  function hasHiddenSegment(path: string): boolean {
    return path.split("/").some((segment) => segment.startsWith("."));
  }

  /** Which row CARRIES the tab stop right now.
   *
   * Kept apart from `focusPath`, and that is the core: `focusPath` is the
   * remembered WISH and is NEVER overwritten here. Otherwise every brief
   * shrinking of `visible()` would destroy the memory for good -- on the
   * hidden-entries switch (`invalidate` empties `children` until the new list
   * is there), but just as much when a node really disappears from the remote
   * machine between two listings. A keyboard user would lose their place
   * every time.
   *
   * Never being overwritten is strictly more than "keep it while the node is
   * in `nodes`" asks for, and it has to be more: `nodes` never deletes
   * (`dir-tree.ts` only adds), but `openTarget()` sets the wish to the
   * fallback target BEFORE that target's node even exists. A rule tied to
   * `nodes.has()` would strike exactly there.
   *
   * While the wish is not visible, the tab stop moves to the nearest visible
   * ancestor; the chain always ends at `/`, which `visible()` contains
   * without exception. So ALWAYS exactly one row has `tabindex="0"`; without
   * this fallback the tree would have no tab stop at all while a level
   * reloads. */
  function effectiveFocus(list: DirNode[]): string {
    if (list.some((node) => node.path === focusPath)) return focusPath;
    for (let p = parentPath(focusPath); p !== null; p = parentPath(p)) {
      if (list.some((node) => node.path === p)) return p;
    }
    return list[0]?.path ?? ROOT;
  }

  /** EXACTLY one row has `tabindex="0"`, all others `-1`. */
  function applyRoving(takeFocus: boolean): void {
    const current = effectiveFocus(tree.visible());
    let target: HTMLElement | null = null;
    for (const button of rows.querySelectorAll<HTMLElement>("[data-path]")) {
      const isFocus = button.dataset.path === current;
      button.tabIndex = isFocus ? 0 : -1;
      if (isFocus) target = button;
    }
    if (target === null) return;
    // The focus does not scroll by itself: Chromium would put a row outside
    // the visible part into its middle, and the `scrollIntoView` call below
    // would find nothing left to do. This way the keyboard scrolls row by
    // row, the same in both directions.
    if (takeFocus) target.focus({ preventScroll: true });
    // ALSO without taking the focus: the first run calls `applyRoving(false)`
    // -- it must not take the focus from the text field next to the tree, but
    // it has to bring the expanded row into view. `.dir-tree-rows` shows ten
    // rows (seven in a window at most 720 px high, five in the compact view);
    // without this the tree would open on its target and leave the row out of
    // sight. `block: "nearest"` scrolls only when the row really is outside.
    //
    // Called optionally because jsdom does not implement the method -- the
    // same caution as with `navigator.clipboard` in `sidebar.ts`.
    target.scrollIntoView?.({ block: "nearest" });
  }

  function render(): void {
    if (disposed) return;

    // Only if the focus was on a ROW BEFORE: `render()` also runs while the
    // user types in the text field next to the tree or in the input row of
    // "New folder" (an answer arrives), and the tree must not take the focus
    // away then. The input row lies in `rows`, so `rows.contains` is not
    // enough.
    const active = document.activeElement;
    const hadFocus =
      active instanceof HTMLElement && rows.contains(active) && active.dataset.path !== undefined;

    if (homeFailed) {
      notice.hidden = false;
      notice.textContent = t("dirTree.home.failed");
    } else if (unreachable !== null) {
      notice.hidden = false;
      notice.textContent = t("dirTree.unreachable", unreachable);
    } else if (fallback !== null) {
      notice.hidden = false;
      notice.textContent = t("dirTree.fallbackToHome", fallback);
    } else {
      notice.hidden = true;
      notice.textContent = "";
    }

    // The rows are built anew, the input row is NOT: it stays in the
    // document, and the new rows are placed around it. A `replaceChildren()`
    // would take it out for a moment, and the field would lose the focus and
    // a running IME composition.
    const held = creating !== null && creating.node.parentElement === rows ? creating.node : null;
    for (const old of Array.from(rows.children)) {
      if (old !== held) old.remove();
    }
    const list = tree.visible();
    const anchor = creating === null ? null : createAnchor(list, creating.parent);
    let before = held !== null;
    for (const node of list) {
      const button = buildRow(node);
      if (before) rows.insertBefore(button, held);
      else rows.appendChild(button);
      if (node.path === anchor) before = false;
    }
    // Just opened, the input row is not in the document yet: it goes right
    // below the row of its folder.
    if (creating !== null && held === null && anchor !== null) rowOf(anchor)?.after(creating.node);
    applyRoving(hadFocus);
  }

  function rowOf(path: string): HTMLElement | null {
    for (const button of rows.querySelectorAll<HTMLElement>("[data-path]")) {
      if (button.dataset.path === path) return button;
    }
    return null;
  }

  /** Moves the selection mark on the existing rows without a redraw: `mark`
   * runs on every keystroke in the caller's field. */
  function applySelection(): void {
    for (const button of rows.querySelectorAll<HTMLElement>("[data-path]")) {
      if (button.dataset.path === selectedPath) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
  }

  /** Puts the row of `path` in the middle of the box (session dialog spec
   * 2026-12-06 §3.2): about half the visible rows stand above it (four of
   * ten, three of seven in a window at most 720 px high, two of five in the
   * compact view), and its children follow below. Only after expanding on a
   * target (start, `reveal`, "Home"); every other move only brings the row
   * into view (`applyRoving`), otherwise the list would jump on every click.
   *
   * The scroll position ends on a multiple of the row height, so that no row
   * is cut in half at the top or bottom. The row height is measured, not
   * assumed: it depends on the view (26 or 40 px). jsdom measures 0
   * everywhere; there this step does nothing. */
  function centerOn(path: string): void {
    const row = rowOf(path);
    if (row === null) return;
    const rowBox = row.getBoundingClientRect();
    if (rowBox.height <= 0) return;
    const style = getComputedStyle(rows);
    const padTop = Number.parseFloat(style.paddingTop) || 0;
    const padBottom = Number.parseFloat(style.paddingBottom) || 0;
    const visibleRows = Math.floor((rows.clientHeight - padTop - padBottom) / rowBox.height);
    if (visibleRows < 1) return;
    const offset = rowBox.top - rows.getBoundingClientRect().top - rows.clientTop + rows.scrollTop;
    const index = Math.round((offset - padTop) / rowBox.height);
    const above = Math.floor((visibleRows - 1) / 2);
    rows.scrollTop = Math.max(0, index - above) * rowBox.height;
  }

  /** Fetches ONE level.
   *
   * The two `disposed` guards here are defence in depth, and no test pins
   * them: with both removed, `directory-tree.test.ts` stays green. Each one
   * is redundant only while the other stands:
   *
   *  - The upper one never fires today. Every caller checks `disposed`
   *    itself (`activate` through the click handler, `onKeyDown`,
   *    `openCreate`, `submitCreate`, `setIncludeHidden` through its callers),
   *    with no `await` between its check and the call; the retry below
   *    comes after the lower guard.
   *  - The lower one saves `setChildren`/`setError`/`render()`, but
   *    `render()` checks by itself, and `dispose()` removes the subtree with
   *    `el.replaceChildren()` anyway.
   *
   * Without BOTH, a level whose request is pending when the switch is
   * toggled and the dialog then closes would take the retry below and send
   * one more `list_directories` after `dispose()`. No test covers that
   * sequence. */
  async function load(path: string): Promise<void> {
    if (disposed) return;
    // Set synchronously before the first await, so that the caller's
    // `render()` already shows the loading note.
    loading.add(path);
    // Per path only the latest request counts. The reload after "New
    // folder" can hit a level whose first request is still under way; if
    // that older answer arrived last, the folder just created would vanish
    // from the list again.
    const turn = (loadTurn.get(path) ?? 0) + 1;
    loadTurn.set(path, turn);
    // WHICH filter state made this request. `request()` captures it when the
    // request is sent; without this note nobody knows afterwards which one it
    // was.
    const askedWith = includeHidden;
    const reply = await request(path);
    if (disposed) return;
    // Overtaken: the newer request clears the loading note itself.
    if (loadTurn.get(path) !== turn) return;

    if (askedWith !== includeHidden) {
      // The switch was toggled WHILE this request ran. The answer carries the
      // old state; applying it now would set `loaded = true` with the wrong
      // children, and `expand()` would report `false` for the level from then
      // on -- collapsing and expanding again would not fetch it again either,
      // only a second toggle would. `setIncludeHidden` cannot catch it: there
      // the level is not `loaded` yet and is skipped. So drop the answer and
      // fetch again with the current state. `loading` stays set: to the user,
      // the row keeps loading without a break. Awaited, so that a caller
      // waiting for the end (the reload after "New folder") finds the list
      // that counts.
      await load(path);
      return;
    }

    loading.delete(path);
    if (reply.ok) {
      // A successful navigation clears the notice. Otherwise it would
      // survive every later expansion: the user works their way to the right
      // folder by hand, and the notice still says the tree could not get
      // there.
      unreachable = null;
      tree.setChildren(path, reply.entries);
    } else {
      tree.setError(path, reply.kind);
    }
    render();
  }

  /** A click does BOTH: toggle and choose.
   *
   * A row is ONE `<button>` -- a `<button>` inside a `<button>` would be
   * invalid HTML, so there is no separate chevron to click (the same
   * reasoning as in `sidebar.ts`). Only toggling would leave choosing to the
   * keyboard alone; only choosing would leave expanding to the keyboard
   * alone. Both on one click is also what folder pickers usually do. */
  function activate(path: string): void {
    const node = tree.nodes.get(path);
    if (node === undefined) return;
    // At most one input row, and it belongs to the folder it was opened at:
    // a click on a row is a new choice.
    closeCreate(false);
    homeFailed = false;
    choice += 1;
    focusPath = path;
    selectedPath = path;
    if (node.expanded) {
      tree.collapse(path);
    } else if (tree.expand(path)) {
      // `expand()` reports the need to load -- THE cache contract of
      // `DirTree`. Collapsing and expanding again therefore costs no call.
      void load(path);
    }
    render();
    opts.onSelect(path);
  }

  function moveTo(node: DirNode | undefined): void {
    if (node === undefined) return;
    focusPath = node.path;
    applyRoving(true);
  }

  /** The nearest visible node ABOVE with a smaller depth. Taken from the
   * visible list instead of by splitting the path string: the parent node is
   * exactly the one the row is drawn under. */
  function parentOf(list: DirNode[], index: number): DirNode | undefined {
    for (let i = index - 1; i >= 0; i -= 1) {
      if (list[i].depth < list[index].depth) return list[i];
    }
    return undefined;
  }

  function onKeyDown(ev: KeyboardEvent): void {
    if (disposed) return;
    // The input row lies in `rows`: its keys would arrive here and move the
    // tab stop (arrows, Home, End) or choose (Enter).
    if (creating !== null && ev.target instanceof Node && creating.node.contains(ev.target)) return;
    const list = tree.visible();
    // From the row that CARRIES the tab stop, not from the remembered wish:
    // while a level reloads, the wish is not visible, and a `findIndex` on it
    // would return `-1`, a dead keyboard.
    const index = list.findIndex((node) => node.path === effectiveFocus(list));
    if (index < 0) return;
    const node = list[index];

    switch (ev.key) {
      case "ArrowDown":
        moveTo(list[index + 1]);
        break;
      case "ArrowUp":
        moveTo(list[index - 1]);
        break;
      case "Home":
        moveTo(list[0]);
        break;
      case "End":
        moveTo(list[list.length - 1]);
        break;
      case "ArrowRight":
        if (!node.expanded) {
          if (tree.expand(node.path)) void load(node.path);
          render();
        } else {
          const next = list[index + 1];
          if (next !== undefined && next.depth > node.depth) moveTo(next);
        }
        break;
      case "ArrowLeft":
        if (node.expanded) {
          tree.collapse(node.path);
          render();
        } else {
          moveTo(parentOf(list, index));
        }
        break;
      case "Enter":
        // A choice by keyboard closes the input row, as a click does.
        closeCreate(false);
        choice += 1;
        selectedPath = node.path;
        applySelection();
        opts.onSelect(node.path);
        break;
      default:
        return;
    }
    // Has to run for `Enter` too: a real browser turns `Enter` on a
    // `<button>` into an extra click, which would toggle here AND choose a
    // second time. jsdom does not, so no test in this file would see the
    // double action.
    ev.preventDefault();
  }

  rows.addEventListener("keydown", onKeyDown);

  /** Invalidates EVERY loaded node but reloads only the EXPANDED ones.
   *
   * Both are needed; neither is enough alone. Reloading only the expanded
   * ones would leave a level that was expanded, collapsed again and not
   * touched since: it would still carry the old filter state, `expand()`
   * would report `false` for it, and on the next expand the dot entries
   * would be back. Reloading every invalidated level at once would be the
   * opposite mistake: an SSH round trip per collapsed level.
   *
   * Invalidating is free; the collapsed levels fetch themselves on their next
   * expand, because `expand()` then reports a need to load again. */
  function setIncludeHidden(next: boolean, except?: string): void {
    if (next === includeHidden) return;
    includeHidden = next;
    // The switch ALWAYS shows the state in force -- also when the user did
    // not toggle it, but `openTarget()` did because of a dot segment in its
    // target, or "New folder" because of a dot name. A switch on "off" while
    // the tree shows hidden entries would be a display that lies.
    hiddenBox.checked = next;
    const open: string[] = [];
    for (const node of tree.nodes.values()) {
      // Levels with a PENDING request are left out on purpose: they are not
      // `loaded` yet, there is nothing to invalidate, and their answer is
      // caught where it was requested (`askedWith` in `load()` and `openOn`).
      if (!node.loaded) continue;
      // `invalidate` leaves `expanded` alone -- otherwise the tree would
      // collapse before the user's eyes on every toggle.
      if (node.expanded) open.push(node.path);
      tree.invalidate(node.path);
    }
    // The caller fetches `except` itself and waits for it (the reload after
    // "New folder"); fetched here as well, the same level would run twice.
    for (const path of open) {
      if (path !== except) void load(path);
    }
    render();
  }

  function onHiddenToggle(): void {
    if (disposed) return;
    setIncludeHidden(hiddenBox.checked);
  }

  hiddenBox.addEventListener("change", onHiddenToggle);

  /** Stops `Enter` on the switch.
   *
   * Not cosmetic: this tree sits INSIDE the `<form>` of the session dialog,
   * and a real browser turns `Enter` on a form control into an implicit
   * submit. A keyboard user tabs to "Show hidden entries", presses `Enter` to
   * toggle it -- and creates the session instead, with whatever path is in
   * the field.
   *
   * It does NOT toggle here, on purpose: a checkbox does not react to
   * `Enter` anywhere else either; that is what the space bar is for (which
   * still passes through untouched). Only what must not happen is stopped.
   *
   * jsdom does not model the implicit submit, so a test for "the dialog does
   * not submit" would be empty here. What is asserted is therefore the
   * DEFENCE (`defaultPrevented`), and where the danger arises:
   * `session-dialog.test.ts`. */
  function onHiddenKeyDown(ev: KeyboardEvent): void {
    if (disposed || ev.key !== "Enter") return;
    ev.preventDefault();
  }

  hiddenBox.addEventListener("keydown", onHiddenKeyDown);

  // ----- "New folder": the input row (session dialog spec 2026-12-06 §2.1) --

  /** The row the input row stands below: that of its parent folder. While
   * that row is not visible (an ancestor reloads), the row of the nearest
   * visible ancestor: the input row stays instead of vanishing with what was
   * typed, and its field still names the folder. */
  function createAnchor(list: DirNode[], parent: string): string {
    for (let path: string | null = parent; path !== null; path = parentPath(path)) {
      const candidate = path;
      if (list.some((node) => node.path === candidate)) return candidate;
    }
    return ROOT;
  }

  /** The message below the field. It is tied to the field
   * (`aria-describedby`) and is a `status`, not an `alert`: the dialog keeps
   * exactly one alert node, and that belongs to its own submit (session
   * dialog spec 2026-12-06 §2.5). */
  function showCreateMessage(text: string): void {
    if (creating === null) return;
    const { input, message } = creating;
    message.textContent = text;
    message.classList.remove("dir-new-msg--busy");
    if (text === "") {
      input.removeAttribute("aria-invalid");
      input.removeAttribute("aria-describedby");
    } else {
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-describedby", messageId);
      // The row grows with the message; at the bottom edge of the box the
      // text would otherwise be out of view.
      creating.node.scrollIntoView?.({ block: "nearest" });
    }
  }

  function setCreateBusy(busy: boolean): void {
    if (creating === null) return;
    creating.busy = busy;
    // Read-only instead of disabled: a disabled field would lose the focus,
    // and after a refusal the user keeps typing there.
    creating.input.readOnly = busy;
    creating.create.disabled = busy || creating.input.value.trim() === "";
    creating.cancel.disabled = busy;
    // No second request while the first is open.
    newButton.disabled = busy;
    if (busy) {
      creating.input.removeAttribute("aria-invalid");
      creating.input.removeAttribute("aria-describedby");
      creating.message.textContent = t("dirTree.new.creating");
      creating.message.classList.add("dir-new-msg--busy");
    }
  }

  /** Removes the input row, also while a request runs. */
  function dropCreate(): void {
    if (creating === null) return;
    creating.node.remove();
    creating = null;
    newButton.disabled = false;
  }

  /** Closes the input row. While a request runs it stays: the answer needs a
   * place to appear. */
  function closeCreate(returnFocus: boolean): void {
    if (creating === null || creating.busy) return;
    dropCreate();
    if (returnFocus) newButton.focus();
  }

  function onCreateInput(): void {
    if (creating === null || creating.busy) return;
    // The message was about the name that stood there a moment ago.
    showCreateMessage("");
    creating.create.disabled = creating.input.value.trim() === "";
  }

  function onCreateKeyDown(ev: KeyboardEvent): void {
    if (disposed || creating === null) return;
    // During an IME composition, Enter and Escape belong to the input method
    // (229 is the key code WebKit reports then).
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.key === "Escape") {
      // The dialog shell listens for Escape at `document` (`dialog.ts`) and
      // would close the whole dialog; here the key only cancels the create.
      // Stopped while a request runs too, and then without effect.
      ev.preventDefault();
      ev.stopPropagation();
      closeCreate(true);
    } else if (ev.key === "Enter" && ev.target === creating.input) {
      // The field sits in the dialog's `<form>`: without this, Enter would
      // create the session. On the two buttons, Enter stays their click.
      ev.preventDefault();
      void submitCreate();
    }
  }

  /** Opens the input row below the row that carries the tab stop: after a
   * click that is the clicked folder, when the dialog opens the start folder.
   * Not below the row with the selection mark: the mark follows the caller's
   * field, and what is typed there need not exist. A second click on "New
   * folder" starts the row anew. */
  function openCreate(): void {
    if (disposed || (creating !== null && creating.busy)) return;
    dropCreate();
    const parent = effectiveFocus(tree.visible());
    const target = tree.nodes.get(parent);
    if (target === undefined) return;
    // The input row is the first child of its folder, so the folder expands.
    // If it cannot be read, it stays collapsed and the row still stands below
    // it: read and write permission are two different things.
    if (!target.expanded && tree.expand(parent)) void load(parent);

    const node = document.createElement("div");
    node.className = "dir-new";
    node.style.setProperty("--dir-depth", String(target.depth + 1));

    const line = document.createElement("div");
    line.className = "dir-new-line";

    const mark = document.createElement("span");
    mark.className = "dir-new-icon icon-box";
    mark.setAttribute("aria-hidden", "true");
    mark.appendChild(icon("folder-plus", 14));
    line.appendChild(mark);

    const input = document.createElement("input");
    input.type = "text";
    input.className = "dir-new-input";
    input.name = "newFolderName";
    input.placeholder = t("dirTree.new.placeholder");
    input.setAttribute("aria-label", t("dirTree.new.field", { parent }));
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("autocapitalize", "off");
    line.appendChild(input);

    const create = document.createElement("button");
    create.type = "button";
    create.className = "btn btn--primary btn--row dir-new-create";
    create.textContent = t("dirTree.new.create");
    create.disabled = true;
    line.appendChild(create);

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn btn--text btn--row dir-new-cancel";
    cancel.textContent = t("dirTree.new.cancel");
    line.appendChild(cancel);

    const message = document.createElement("p");
    message.className = "dir-new-msg";
    message.id = messageId;
    message.setAttribute("role", "status");

    node.appendChild(line);
    node.appendChild(message);

    input.addEventListener("input", onCreateInput);
    node.addEventListener("keydown", onCreateKeyDown);
    create.addEventListener("click", () => void submitCreate());
    cancel.addEventListener("click", () => closeCreate(true));

    creating = { parent, busy: false, node, input, create, cancel, message };
    render();
    // As in `applyRoving`: the `scrollIntoView` call below picks the visible
    // part.
    input.focus({ preventScroll: true });
    node.scrollIntoView?.({ block: "nearest" });
  }

  /** Creates the folder and then reads the parent folder again -- after
   * EVERY answer, also after a refusal and after a transport error: the list
   * should show what holds on the host now, not what the app assumes. After
   * `outcome_unknown` it is the only source of truth.
   *
   * On success the new folder is chosen as after a click: mark, tab stop and
   * focus go to its row, and the caller learns of it through `onSelect`,
   * unless the user chose something else meanwhile (that choice wins, and a
   * focus moved elsewhere stays there). On failure the input row stays with
   * the name, and the message below it. */
  async function submitCreate(): Promise<void> {
    const row = creating;
    if (disposed || row === null || row.busy) return;
    const name = row.input.value.trim();
    if (name === "") return;
    const problem = folderNameProblem(name);
    if (problem !== null && problem !== "empty") {
      showCreateMessage(t(`dirTree.new.error.${problem}`));
      row.input.focus({ preventScroll: true });
      return;
    }

    const parent = row.parent;
    // A choice made while the host answers wins over the new folder: a click,
    // Enter, "Home" or Recent (each counts in `choice` or `navigation`), or
    // typing in the field (`mark`).
    const asked = choice;
    const run = navigation;
    const markedBefore = selectedPath;
    setCreateBusy(true);
    let created: string | null = null;
    let failure = "";
    try {
      const dto = await invoke<DirectoryCreatedDto>("create_directory", {
        hostId: opts.hostId,
        parent,
        name,
      });
      created = dto.path;
    } catch (err: unknown) {
      failure = String(err);
    }
    if (disposed) return;

    const kind = createErrorKind(failure);
    // Before the reload: a dot name would not be in the list otherwise. That
    // holds for a folder that may exist as well ("exists", or an outcome the
    // app could not confirm), since the message asks to look for it there.
    const mayExist = created !== null || kind === "exists" || kind === "outcome_unknown";
    if (mayExist && name.startsWith(".")) setIncludeHidden(true, parent);
    tree.expand(parent);
    await load(parent);
    if (disposed) return;

    const movedOn = asked !== choice || run !== navigation || selectedPath !== markedBefore;
    // While busy, the focus stays in the read-only input. Anywhere else, the
    // user moved it there, and it stays.
    const active = document.activeElement;
    const focusIsFree = active === null || active === document.body || row.node.contains(active);

    if (created !== null) {
      row.busy = false;
      dropCreate();
      if (movedOn) {
        render();
        return;
      }
      choice += 1;
      focusPath = created;
      selectedPath = created;
      render();
      applyRoving(focusIsFree);
      opts.onSelect(created);
      return;
    }

    setCreateBusy(false);
    const reread = tree.nodes.get(parent)?.error === null;
    showCreateMessage(
      kind === null
        ? t("dirTree.new.error.other", { message: failure })
        : kind === "outcome_unknown" && !reread
          ? t("dirTree.new.error.outcome_unknown_unread", { name, parent })
          : t(`dirTree.new.error.${kind}`, { name, parent }),
    );
    if (focusIsFree) row.input.focus({ preventScroll: true });
  }

  newButton.addEventListener("click", openCreate);

  /** Expands the tree on the ancestor chain of `target`.
   *
   * The calls run CONCURRENTLY (four levels cost one round-trip time, not
   * four): `chain.map` sends all of them before the first is answered. But
   * they are applied strictly from the ROOT DOWN, and that is what the loop
   * is for instead of a `Promise.all(...).then`: `new DirTree("/")` knows
   * only `/` at first, nodes come into being only as children of their
   * parent, and `setChildren` drops an unknown path SILENTLY. If the answer
   * for `/home/u` arrived before the one for `/home` and were applied at
   * once, it would be lost -- the tree would not open on its target, and
   * nothing would report it.
   *
   * Returns `true` when exactly the TARGET path no longer exists; only that
   * triggers the fallback to the home directory.
   *
   * `run` is the expansion run (see `navigation`): if a newer one has begun
   * in the meantime, this one stops without applying further answers. */
  async function openOn(target: string, run: number): Promise<boolean> {
    // BEFORE `chain.map`: after it the calls would be sent, and a guard
    // behind the first `await` would come too late -- the SSH round trips
    // would already be running.
    if (disposed || run !== navigation) return false;

    // A new attempt to open clears the notice of the previous one.
    // Reachable through `reveal` and "Home": the start may have set the
    // notice, and a later choice opens somewhere else.
    unreachable = null;

    const chain = ancestry(target);
    for (const path of chain) loading.add(path);
    render();

    // The same bookkeeping as in `load()`, for the same reason: a segment of
    // the chain is not `loaded` while its request is in flight, so
    // `setIncludeHidden` skips it -- neither invalidated nor reloaded.
    // Without this note the answers would land with the old state,
    // `setChildren` would set `loaded = true`, and `expand()` would report
    // `false` for the level from then on. "`setIncludeHidden` may skip
    // `!loaded`" holds only if EVERY pending request catches itself; `openOn`
    // is the other place that sends requests into the tree.
    const askedWith = includeHidden;
    const replies = chain.map((path) => request(path));

    for (let i = 0; i < chain.length; i += 1) {
      const path = chain[i];
      const reply = await replies[i];
      loading.delete(path);
      if (disposed) return false;

      if (run !== navigation) {
        // A newer run has taken over and fetches its own chain. The loading
        // notes of this chain go with it.
        for (const rest of chain.slice(i)) loading.delete(rest);
        render();
        return false;
      }

      if (askedWith !== includeHidden) {
        // Overtaken. Fetch the chain from the start instead of applying the
        // remaining answers -- `setIncludeHidden` invalidated the segments
        // already applied when the switch was toggled, and the new pass
        // overwrites them anyway.
        //
        // WHAT THIS COSTS, so that nobody later takes it for a defect:
        // `setIncludeHidden` reloads every loaded AND expanded node with
        // `void load()`, and a segment already applied is both -- so it is
        // fetched once from there and once by this restart, on top of its
        // first request. The price is justified here (the case is real, and
        // the alternative would be a tree in the wrong filter state); by the
        // same argument, the fallback branch of `openTarget()` does without
        // the toggle, where the case is contrived.
        for (const rest of chain.slice(i)) loading.delete(rest);
        return openOn(target, run);
      }

      // The fallback to the home directory comes FIRST: that the target path
      // is gone is a more precise answer than "not listed in its parent", and
      // only that answer may trigger the fallback.
      if (!reply.ok && path === target && reply.kind === "notfound") {
        for (const rest of chain.slice(i)) loading.delete(rest);
        return true;
      }

      // The safety net for the silent drop -- BEFORE the error branch, not
      // after it: `setChildren` AND `setError` silently drop a path that
      // `nodes` does not know. Behind the error branch, the check would miss
      // exactly the case it is there for: a `denied` on a segment without a
      // node would vanish, and the tree would stand one level too high
      // without a word. `expand()`'s `false` means "no need to load", not
      // "does not exist". The rule: the tree opens on its target OR says that
      // it cannot.
      if (tree.nodes.get(path) === undefined) {
        unreachable = { path: target, name: nameOf(path), parent: parentPath(path) ?? ROOT };
        for (const rest of chain.slice(i)) loading.delete(rest);
        render();
        return false;
      }

      if (!reply.ok) {
        for (const rest of chain.slice(i)) loading.delete(rest);
        tree.setError(path, reply.kind);
        render();
        // The deeper segments cannot arrive without this one anyway -- their
        // nodes never come into being.
        return false;
      }

      tree.expand(path);
      tree.setChildren(path, reply.entries);
      // The tab stop follows the segment expanded last, so it ends on the
      // target path. A Tab then lands where the tree has opened, and
      // `applyRoving` brings exactly this row into view. Without this the tab
      // stop would stay on `/`, and the target would stay out of sight.
      focusPath = path;
      render();
    }
    return false;
  }

  /** The ONLY way to the home directory: `list_directories` with an empty
   * path resolves it and says in its result which one it was. The app never
   * resolves a tilde in a remote path: arguments reach the host
   * base64-encoded, so `~` would arrive literally, and the backend accepts
   * only absolute paths besides the empty one (`is_acceptable_remote_path`).
   *
   * The chain that follows lists the home directory a second time; so does
   * the chain after "Home" (`goHome`, which asks the same way). Accepted on
   * purpose: a shortcut that feeds the first answer into the chain would be
   * a second branch to save a single SSH round trip, and only for an empty
   * start path, a fallback or "Home". */
  async function requestHome(): Promise<string | null> {
    const reply = await request("");
    // BEFORE the evaluation: a disposed tree returns no home path, so no
    // caller can start the ancestor chain of a closed dialog from it.
    // `start()` and `openTarget()` check `disposed` again themselves.
    if (disposed) return null;
    if (reply.ok) return reply.path;
    // The root node is the one row sure to exist at this point -- without
    // this note the tree would stand there without a word.
    tree.setError(ROOT, reply.kind);
    render();
    return null;
  }

  async function start(): Promise<void> {
    // Every `await` here is a point where the dialog may close; each one has
    // its own guard. The guards in `requestHome`, `openTarget` and
    // `openOn` cover the same ground -- twice, because a forgotten one here
    // costs an SSH round trip, not just a needless assignment.
    const run = navigation;
    let target = opts.initialPath;
    if (target === "") {
      const home = await requestHome();
      // A choice from outside (`reveal`) or "Home" ends the start as well:
      // the resolved start path then belongs neither in the field nor in the
      // tree.
      if (home === null || disposed || run !== navigation) return;
      target = home;
      // ONLY in this branch: with a given path the caller knows it already,
      // and a report would be a second writer to the same field. Here,
      // though, it is the only place where the resolved start path becomes
      // known at all -- without it the tree would show the right folder
      // while a connected text field stayed empty.
      opts.onInitialPath?.(target);
    }
    await openTarget(target, run);
  }

  /** Expands on `target`; if the path no longer exists on the host, the tree
   * falls back to the home directory and says so. Used by the start, by
   * `reveal` and by "Home". */
  async function openTarget(target: string, run: number): Promise<void> {
    // BEFORE the first request of the chain: `request()` captures
    // `includeHidden` when it sends, so a later toggle would come too late
    // for the chain. The user saved this path themselves (or created a
    // session there), so it is no guess that they want to see it.
    if (hasHiddenSegment(target)) setIncludeHidden(true);

    const gone = await openOn(target, run);
    if (disposed || run !== navigation) return;
    if (!gone) {
      // The row with the tab stop: the target, or the deepest segment the
      // tree got to.
      centerOn(effectiveFocus(tree.visible()));
      return;
    }

    const home = await requestHome();
    if (home === null || disposed || run !== navigation) return;
    fallback = { path: target, home };
    focusPath = home;
    // On purpose NO `hasHiddenSegment` toggle here: at this point the levels
    // of the failed chain are loaded and expanded, the toggle would
    // invalidate and reload each of them, and `openOn(home)` would fetch the
    // ones on its own chain again right after -- one call more per expanded
    // level, for a home directory with a dot segment, which practically does
    // not exist.
    //
    // Should it have one after all, the safety net in `openOn` reports that
    // the tree cannot open there -- but about the WRONG SUBJECT: `render()`
    // puts `unreachable` before `fallback`, so the user learns that
    // `/home/.u` is not listed, and NO LONGER that their saved path was gone
    // in the first place. Saying both at once would take a second notice line
    // for a case nobody ever reaches; swallowing one is the better trade, but
    // it is a trade.
    render();
    await openOn(home, run);
    if (disposed || run !== navigation) return;
    centerOn(effectiveFocus(tree.visible()));
  }

  /** "Home": requests the home directory again, expands on it and chooses
   * it like a click on its row.
   *
   * If the request fails, the notice stands above the tree and the tree
   * stays as it is. NOT `requestHome()`: that puts the error on the root and
   * collapses it -- at the start the only row, here the whole tree the user
   * has in front of them. */
  async function goHome(): Promise<void> {
    if (disposed) return;
    closeCreate(false);
    navigation += 1;
    const run = navigation;
    choice += 1;
    const asked = choice;
    fallback = null;
    homeFailed = false;
    const reply = await request("");
    if (disposed || run !== navigation || asked !== choice) return;
    if (!reply.ok) {
      homeFailed = true;
      render();
      return;
    }
    selectedPath = reply.path;
    applySelection();
    opts.onSelect(reply.path);
    await openTarget(reply.path, run);
  }

  function onHome(): void {
    void goHome();
  }

  homeButton.addEventListener("click", onHome);

  void start();
  render();

  return {
    reveal(path) {
      if (disposed) return;
      closeCreate(false);
      navigation += 1;
      // A fallback notice of the previous run does not apply to this path;
      // `openOn` clears the notice of its safety net itself.
      fallback = null;
      homeFailed = false;
      selectedPath = plainPath(path);
      applySelection();
      void openTarget(path, navigation);
    },
    mark(path) {
      if (disposed) return;
      selectedPath = plainPath(path);
      applySelection();
    },
    dispose() {
      disposed = true;
      rows.removeEventListener("keydown", onKeyDown);
      hiddenBox.removeEventListener("change", onHiddenToggle);
      hiddenBox.removeEventListener("keydown", onHiddenKeyDown);
      homeButton.removeEventListener("click", onHome);
      newButton.removeEventListener("click", openCreate);
      creating = null;
      el.replaceChildren();
    },
  };
}
