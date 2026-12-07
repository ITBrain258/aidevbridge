// Tests for `src/views/quick-open.ts` (UX spec §7.5): the items from
// `AppState`, the filter, and the dialog in the real dialog shell
// (`mountDialogShell`, not a stand-in) -- focus, arrow keys, Enter, click,
// Escape and the ARIA references. What an action does afterwards is tested in
// `main.test.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppState, type Host, type HostState } from "../state/app-state";
import { DEFAULT_KEYMAP } from "../keymap";
import { focusableElements, mountDialogShell, type DialogShell } from "./dialog";
import { filterQuickOpen, openQuickOpen, quickOpenItems, quickOpenLabels, type QuickOpenItem } from "./quick-open";

function makeHost(id: string, label: string, state: HostState, hostname = `${id}.example`): Host {
  return {
    id,
    runtimeId: state === "connected" ? `r-${id}` : null,
    label,
    hostname,
    user: "root",
    port: 22,
    keyPath: null,
    authKind: "agent",
    state,
    error: null,
    sessions: [],
    expanded: true,
    lastCwd: "",
  };
}

/** Three hosts in sidebar order: alpha connected ("db" is waiting), beta
 * disconnected (its waiting session must NOT appear), gamma connected (one
 * waiting session). */
function world(): AppState {
  const state = new AppState();
  state.upsertHost(makeHost("a", "alpha", "connected", "192.0.2.20"));
  state.upsertHost(makeHost("b", "beta", "disconnected", "192.0.2.21"));
  state.upsertHost(makeHost("g", "gamma", "connected", "192.0.2.22"));
  state.setSessionRecords("a", [
    { name: "web-api", status: "busy" },
    { name: "db", status: "waiting" },
    { name: "web-ui", status: "idle" },
  ]);
  state.setSessionRecords("b", [{ name: "offline-one", status: "waiting" }]);
  state.setSessionRecords("g", [{ name: "agent", status: "waiting" }]);
  return state;
}

/** A short form of an item, for readable assertions about the order. */
function summary(item: QuickOpenItem): string {
  switch (item.kind) {
    case "session":
      return `session ${item.hostLabel}/${item.name}`;
    case "connect":
      return `connect ${item.hostLabel}`;
    case "newSession":
      return `new ${item.hostLabel}`;
    case "action":
      return `action ${item.id}`;
  }
}

const ACTIONS = ["action settings", "action toggleSidebar"];

describe("quickOpenItems (UX spec §7.5)", () => {
  it("waiting sessions first, then the other sessions of connected hosts, then hosts, then actions", () => {
    const items = quickOpenItems(world(), quickOpenLabels());
    expect(items.map(summary)).toEqual([
      "session alpha/db",
      "session gamma/agent",
      "session alpha/web-api",
      "session alpha/web-ui",
      "new alpha",
      "connect beta",
      "new gamma",
      ...ACTIONS,
    ]);
  });

  it("a stale 'waiting' is not current: no place at the front, and the pill says so", () => {
    const state = world();
    state.markStatusStale("g");
    const items = quickOpenItems(state, quickOpenLabels());
    expect(items.map(summary).slice(0, 4)).toEqual([
      "session alpha/db",
      "session alpha/web-api",
      "session alpha/web-ui",
      "session gamma/agent",
    ]);
    const agent = items[3];
    if (agent.kind !== "session") throw new Error("expected a session");
    expect(agent.status).toBe("waiting");
    // The same rule as in the sidebar and the tile (`agentStatusView`).
    expect(agent.pill?.kind).toBe("stale");
  });

  it("host offline or failed: 'Connect'; connected: 'New session'; while connecting: nothing", () => {
    const state = world();
    state.upsertHost(makeHost("c", "delta", "connecting"));
    state.upsertHost(makeHost("f", "epsilon", "failed"));
    const hosts = quickOpenItems(state, quickOpenLabels())
      .filter((item) => item.kind === "connect" || item.kind === "newSession")
      .map(summary);
    expect(hosts).toEqual(["new alpha", "connect beta", "new gamma", "connect epsilon"]);
  });

  it("actions with their label, a shortcut only for Settings and Toggle sidebar", () => {
    const actions = quickOpenItems(new AppState(), quickOpenLabels());
    expect(actions).toEqual([
      { kind: "action", id: "settings", label: "Settings", shortcut: "Ctrl+," },
      { kind: "action", id: "toggleSidebar", label: "Toggle sidebar", shortcut: "Ctrl+Shift+B" },
    ]);
  });

  it("the shortcuts come from the table passed in, not from a literal", () => {
    const labels = quickOpenLabels({ ...DEFAULT_KEYMAP, "settings.open": "Ctrl+Shift+O", "sidebar.toggle": "Ctrl+Shift+J" });
    const shortcuts = quickOpenItems(new AppState(), labels).map((item) => (item.kind === "action" ? item.shortcut : null));
    expect(shortcuts).toEqual(["Ctrl+Shift+O", "Ctrl+Shift+J"]);
  });
});

describe("filterQuickOpen (UX spec §7.5)", () => {
  const items = quickOpenItems(world(), quickOpenLabels());

  it("every term must occur, ignoring case", () => {
    expect(filterQuickOpen(items, "WEB ui").map(summary)).toEqual(["session alpha/web-ui"]);
    expect(filterQuickOpen(items, "web").map(summary)).toEqual(["session alpha/web-api", "session alpha/web-ui"]);
    expect(filterQuickOpen(items, "web zzz")).toEqual([]);
    expect(filterQuickOpen(items, "TOGGLE SIDE").map(summary)).toEqual(["action toggleSidebar"]);
  });

  it("checks the text with the host next to it and the hostname, not only the label", () => {
    expect(filterQuickOpen(items, "gamma agent").map(summary)).toEqual(["session gamma/agent"]);
    expect(filterQuickOpen(items, "192.0.2.22").map(summary)).toEqual(["session gamma/agent", "new gamma"]);
    expect(filterQuickOpen(items, "connect").map(summary)).toEqual(["connect beta"]);
    expect(filterQuickOpen(items, "192.0.2.21").map(summary)).toEqual(["connect beta"]);
    expect(filterQuickOpen(items, "new session").map(summary)).toEqual(["new alpha", "new gamma"]);
  });

  it("an empty query returns everything in the order of the items", () => {
    expect(filterQuickOpen(items, "   ")).toEqual(items);
  });

  it("at most 50 items unless another limit is asked for", () => {
    const state = new AppState();
    state.upsertHost(makeHost("a", "alpha", "connected"));
    state.setSessions("a", Array.from({ length: 60 }, (_, i) => `s${i}`));
    const many = quickOpenItems(state, quickOpenLabels());
    expect(many).toHaveLength(63);
    const shown = filterQuickOpen(many, "");
    expect(shown).toHaveLength(50);
    expect(summary(shown[49])).toBe("session alpha/s49");
    expect(filterQuickOpen(many, "s", 3)).toHaveLength(3);
  });
});

describe("openQuickOpen (UX spec §7.5, §11)", () => {
  let shell: DialogShell;
  let opener: HTMLButtonElement;

  beforeEach(() => {
    document.body.innerHTML = `
      <div id="app"><button type="button" id="opener">Open</button></div>
      <div id="dialog-root"></div>
    `;
    shell = mountDialogShell(document.getElementById("dialog-root")!, document.getElementById("app")!);
    opener = document.getElementById("opener") as HTMLButtonElement;
    opener.focus();
  });

  afterEach(() => {
    // An overlay left open would otherwise keep its Escape listener on
    // `document`.
    shell.closeDialog();
    document.body.replaceChildren();
  });

  function open(items: QuickOpenItem[], initialQuery?: string) {
    const onRun = vi.fn();
    openQuickOpen({ openDialog: shell.openDialog, items, initialQuery, onRun });
    return onRun;
  }

  function input(): HTMLInputElement {
    const el = document.querySelector<HTMLInputElement>(".dialog-panel .quick-open-input");
    if (!el) throw new Error("quick open is not open");
    return el;
  }

  function listbox(): HTMLElement {
    return document.querySelector<HTMLElement>('.dialog-panel [role="listbox"]')!;
  }

  function options(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>('.dialog-panel [role="option"]'));
  }

  function labels(): string[] {
    return options().map((option) => option.querySelector(".quick-open-label")?.textContent ?? "");
  }

  function selected(): HTMLElement[] {
    return options().filter((option) => option.getAttribute("aria-selected") === "true");
  }

  function press(key: string): KeyboardEvent {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    input().dispatchEvent(event);
    return event;
  }

  function type(text: string): void {
    input().value = text;
    input().dispatchEvent(new Event("input", { bubbles: true }));
  }

  /** Exactly one item is selected, and the field points to it. */
  function expectSelected(label: string): void {
    const chosen = selected();
    expect(chosen).toHaveLength(1);
    expect(chosen[0].querySelector(".quick-open-label")?.textContent).toBe(label);
    expect(chosen[0].id).not.toBe("");
    expect(input().getAttribute("aria-activedescendant")).toBe(chosen[0].id);
  }

  // Standard-socket spec 2026-10-25 §7: a session of the default socket
  // carries "tmux" and names its socket when it is chosen.
  it("marks a session of the default socket and runs it with its socket", () => {
    const base = { kind: "session" as const, hostId: "h1", hostLabel: "vm", hostname: "vm.example", status: null, pill: null };
    const onRun = open([
      { ...base, name: "main" },
      { ...base, name: "main", socket: "default" },
    ]);
    const marks = options().map((option) => option.querySelector(".tmux-mark")?.textContent ?? null);
    expect(marks).toEqual([null, "tmux"]);
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ name: "main", socket: "default" }), expect.anything());
  });

  it("opens 'Quick open' through the dialog shell: focus in the field, a listbox with options, the first item selected", () => {
    const items = quickOpenItems(world(), quickOpenLabels());
    open(items);

    expect(document.querySelector(".dialog-panel .dialog-head h2")?.textContent).toBe("Quick open");
    expect(document.getElementById("app")!.inert).toBe(true);
    expect(document.activeElement).toBe(input());
    expect(input().getAttribute("aria-controls")).toBe(listbox().id);
    expect(listbox().id).not.toBe("");
    expect(options()).toHaveLength(items.length);
    expectSelected("db");
    // The items are not tab stops: the focus trap contains only the close button
    // and the field.
    const panel = document.querySelector<HTMLElement>(".dialog-panel")!;
    expect(focusableElements(panel)).toEqual([panel.querySelector(".dialog-close-btn"), input()]);
    // Every option has its own ID.
    expect(new Set(options().map((option) => option.id)).size).toBe(items.length);
  });

  it("arrow down and up move the selection and wrap around; aria-activedescendant follows", () => {
    open(quickOpenItems(world(), quickOpenLabels()));

    expect(press("ArrowDown").defaultPrevented).toBe(true);
    expectSelected("agent");
    press("ArrowUp");
    expectSelected("db");
    expect(press("ArrowUp").defaultPrevented).toBe(true);
    expectSelected("Toggle sidebar");
    press("ArrowDown");
    expectSelected("db");
  });

  it("Enter closes the dialog and then runs the selected item", () => {
    const items = quickOpenItems(world(), quickOpenLabels());
    const onRun = open(items);
    const seen: Array<{ open: boolean; focus: Element | null }> = [];
    onRun.mockImplementation(() => {
      seen.push({ open: document.querySelector(".dialog-panel") !== null, focus: document.activeElement });
    });

    press("ArrowDown");
    expect(press("Enter").defaultPrevented).toBe(true);

    expect(onRun).toHaveBeenCalledTimes(1);
    expect(onRun).toHaveBeenCalledWith(items[1], { replace: false });
    // First close, then the action: it runs in the app, not behind the scrim,
    // and the focus is already back where the dialog came from.
    expect(seen).toEqual([{ open: false, focus: opener }]);
    expect(document.getElementById("app")!.inert).toBe(false);
  });

  it("a click on an item runs it", () => {
    const items = quickOpenItems(world(), quickOpenLabels());
    const onRun = open(items);

    options()[4].click();

    expect(onRun).toHaveBeenCalledTimes(1);
    expect(onRun).toHaveBeenCalledWith(items[4], { replace: false });
    expect(document.querySelector(".dialog-panel")).toBeNull();
  });

  it("Ctrl+Enter and Ctrl+click ask to replace, Enter and click do not (spec 2026-10-19 §5.2)", () => {
    const items = quickOpenItems(world(), quickOpenLabels());
    let onRun = open(items);
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(onRun).toHaveBeenCalledExactlyOnceWith(items[0], { replace: true });

    onRun = open(items);
    options()[1].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
    expect(onRun).toHaveBeenCalledExactlyOnceWith(items[1], { replace: true });
  });

  // A `mousedown` outside a focusable element moves the focus to <body>, and
  // typing and the arrow keys would then go nowhere. jsdom does not move the
  // focus on `mousedown` itself, so the test checks which press is prevented
  // -- that is what keeps the focus in the field in the real app.
  it("a press beside the field leaves the focus in it; only the field and the list itself (scrollbar) keep their press", () => {
    open(quickOpenItems(world(), quickOpenLabels()));
    const prevented = (target: Element): boolean => {
      const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const body = document.querySelector<HTMLElement>(".dialog-panel .dialog-body")!;
    const root = document.querySelector<HTMLElement>(".dialog-panel .quick-open")!;

    // The dialog's padding, the gap between field and list, a row.
    expect(prevented(body)).toBe(true);
    expect(prevented(root)).toBe(true);
    expect(prevented(options()[2].querySelector(".quick-open-label")!)).toBe(true);
    // A press on the scrollbar targets the list itself; Blink passes it on to
    // the scrollbar only when `mousedown` is not prevented.
    expect(prevented(listbox())).toBe(false);
    // In the field, the press places the caret and selects text.
    expect(prevented(input())).toBe(false);

    type("zzz");
    expect(prevented(document.querySelector(".dialog-panel .quick-open-empty")!)).toBe(true);
    expect(document.activeElement).toBe(input());
  });

  it("Escape closes without running anything", () => {
    const onRun = open(quickOpenItems(world(), quickOpenLabels()));

    press("Escape");

    expect(document.querySelector(".dialog-panel")).toBeNull();
    expect(onRun).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(opener);
  });

  it("typing filters; without a match 'No matches' shows, nothing is selected and Enter does nothing", () => {
    const onRun = open(quickOpenItems(world(), quickOpenLabels()));
    const empty = document.querySelector<HTMLElement>(".dialog-panel .quick-open-empty")!;
    expect(empty.textContent).toBe("");

    type("web ui");
    expect(labels()).toEqual(["web-ui"]);
    expectSelected("web-ui");

    type("zzz");
    expect(options()).toHaveLength(0);
    expect(listbox().hidden).toBe(true);
    expect(empty.textContent).toBe("No matches");
    expect(input().hasAttribute("aria-activedescendant")).toBe(false);
    press("Enter");
    press("ArrowDown");
    expect(onRun).not.toHaveBeenCalled();
    expect(document.querySelector(".dialog-panel")).not.toBeNull();

    // A new input starts again at the first match.
    type("");
    expect(empty.textContent).toBe("");
    expect(listbox().hidden).toBe(false);
    expectSelected("db");
  });

  // Screen readers often do not announce a live region that is inserted
  // together with its content. So "No matches" sits in a status region that
  // stays in the tree for the whole dialog and only changes its text.
  it("'No matches' sits in a lasting status region that only changes its text", () => {
    open(quickOpenItems(world(), quickOpenLabels()));
    const status = (): HTMLElement | null => document.querySelector<HTMLElement>('.dialog-panel [role="status"]');
    const region = status()!;
    expect(region.classList.contains("quick-open-empty")).toBe(true);
    expect(region.hidden).toBe(false);
    expect(region.textContent).toBe("");

    type("zzz");
    expect(status()).toBe(region);
    expect(region.textContent).toBe("No matches");

    type("db");
    expect(status()).toBe(region);
    expect(region.textContent).toBe("");
  });

  it("the initial query is in the field and filters at once", () => {
    open(quickOpenItems(world(), quickOpenLabels()), "New session");

    expect(input().value).toBe("New session");
    expect(labels()).toEqual(["New session on alpha", "New session on gamma"]);
    expectSelected("New session on alpha");
  });

  it("shows at most 50 items", () => {
    const state = new AppState();
    state.upsertHost(makeHost("a", "alpha", "connected"));
    state.setSessions("a", Array.from({ length: 60 }, (_, i) => `s${i}`));
    open(quickOpenItems(state, quickOpenLabels()));

    expect(options()).toHaveLength(50);
  });

  it("session: the name, next to it the muted host and the status pill; hosts and actions with their text", () => {
    open(quickOpenItems(world(), quickOpenLabels()));
    const byLabel = (label: string) => options().find((o) => o.querySelector(".quick-open-label")?.textContent === label)!;

    const db = byLabel("db");
    expect(db.querySelector(".quick-open-host")?.textContent).toBe("alpha");
    expect(db.querySelector(".st.st-waiting")?.textContent).toBe("Waiting");

    expect(byLabel("Connect beta").querySelector(".quick-open-host")).toBeNull();
    expect(byLabel("New session on gamma")).toBeDefined();
    expect(byLabel("Settings").querySelector("kbd")?.textContent).toBe("Ctrl+,");
    expect(byLabel("Toggle sidebar").querySelector("kbd")?.textContent).toBe("Ctrl+Shift+B");
  });
});
