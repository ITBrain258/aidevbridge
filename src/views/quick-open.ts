// Quick open (UX spec §7.5): the "Quick open" dialog with a field and a result
// list -- sessions, hosts and actions in one place, all reachable from the
// keyboard. This file builds the items from `AppState`, filters them and shows
// them in the dialog shell. `main()` creates the shell for each run, so
// `openDialog` is passed in (no module state, see `views/dialog.ts`). What an
// item does is up to `main.ts` through `onRun`: the same paths as the sidebar
// and the keyboard, not a second one.
import { socketOf, type AppState, type SessionSocket } from "../state/app-state";
import { DEFAULT_KEYMAP, type KeymapAction } from "../keymap";
import type { DialogShell } from "./dialog";
import { agentStatusView, buildStatusPill, type AgentStatusView } from "./status-pill";
import { t } from "../i18n/t";
import { tmuxMark } from "./waiting-lane";

/** The actions at the end of the list (UX spec §7.5, item 3). */
export type QuickOpenActionId = "settings" | "toggleSidebar";

/** The order of the actions in the list. */
const ACTION_IDS: readonly QuickOpenActionId[] = ["settings", "toggleSidebar"];

/** The list shows at most this many items (UX spec §7.5). */
const QUICK_OPEN_LIMIT = 50;

/** An item of the list. Every host-bound item carries `hostname`, because
 * the filter checks it (text AND hostname, not only the label). `pill` is the
 * status pill by the same rule as in the sidebar and the tile
 * (`agentStatusView`): a held value shows "As of …" instead of "Waiting".
 * `status` stays the session's raw value. */
export type QuickOpenItem =
  | {
      kind: "session";
      hostId: string;
      name: string;
      /** Only for a session on the default socket (standard-socket spec
       * 2026-10-25 §7). */
      socket?: SessionSocket;
      hostLabel: string;
      hostname: string;
      status: string | null;
      pill: AgentStatusView | null;
    }
  | { kind: "connect"; hostId: string; hostLabel: string; hostname: string }
  | { kind: "newSession"; hostId: string; hostLabel: string; hostname: string }
  | { kind: "action"; id: QuickOpenActionId; label: string; shortcut?: string };

/** The label of each action and, where an action has one, its shortcut. */
export interface QuickOpenLabels {
  actions: Readonly<Record<QuickOpenActionId, string>>;
  shortcuts: Readonly<Partial<Record<QuickOpenActionId, string>>>;
}

/** The labels come from en.json and the shortcuts from `keymap`, never as a
 * literal (UX spec §8.4) -- the same pattern as `titleWithShortcut`: a later
 * editor for custom shortcuts only has to pass its table in here. "Settings"
 * and "Toggle sidebar" show a shortcut (§7.5). */
export function quickOpenLabels(keymap: Readonly<Record<KeymapAction, string>> = DEFAULT_KEYMAP): QuickOpenLabels {
  return {
    actions: {
      settings: t("quickOpen.action.settings"),
      toggleSidebar: t("quickOpen.action.toggleSidebar"),
    },
    shortcuts: { settings: keymap["settings.open"], toggleSidebar: keymap["sidebar.toggle"] },
  };
}

/** The items in the order of UX spec §7.5:
 *  1. waiting sessions, then the others -- of connected hosts only, each in
 *     the sidebar's order (hosts, and their sessions within them). "Waiting"
 *     by the same rule as the window title and Ctrl+Shift+A
 *     (`isSessionStatusCurrent`): a held value is not current.
 *  2. one item per host: "New session on {host}" when connected, "Connect
 *     {host}" when disconnected or failed. A host that is connecting gets
 *     none -- the sidebar offers no "Connect" there either, and choosing it
 *     would only end a running series of reconnect attempts.
 *  3. the actions. */
export function quickOpenItems(state: AppState, labels: QuickOpenLabels): QuickOpenItem[] {
  const waiting: QuickOpenItem[] = [];
  const others: QuickOpenItem[] = [];
  const hosts: QuickOpenItem[] = [];
  for (const host of state.hosts) {
    const base = { hostId: host.id, hostLabel: host.label, hostname: host.hostname };
    if (host.state === "connected") {
      for (const session of host.sessions) {
        const socket = socketOf(session);
        const current = state.isSessionStatusCurrent(host.id, session.name, socket);
        const status = session.status ?? null;
        const observedAt = state.sessionStatusObservedAt(host.id, session.name, socket);
        const pill = agentStatusView(status, session.statusReason, current, observedAt);
        const which = socket === "default" ? { socket } : {};
        (status === "waiting" && current ? waiting : others).push({ kind: "session", ...base, name: session.name, ...which, status, pill });
      }
      hosts.push({ kind: "newSession", ...base });
    } else if (host.state !== "connecting") {
      hosts.push({ kind: "connect", ...base });
    }
  }
  const actions = ACTION_IDS.map((id): QuickOpenItem => {
    const shortcut = labels.shortcuts[id];
    const action = { kind: "action" as const, id, label: labels.actions[id] };
    return shortcut === undefined ? action : { ...action, shortcut };
  });
  return [...waiting, ...others, ...hosts, ...actions];
}

/** An item's text as the list shows it -- for a session, the name with the
 * host next to it. The filter checks exactly this text. */
function itemText(item: QuickOpenItem): string {
  switch (item.kind) {
    case "session":
      return `${item.name} ${item.hostLabel}`;
    case "connect":
      return t("quickOpen.connect", { host: item.hostLabel });
    case "newSession":
      return t("quickOpen.newSession", { host: item.hostLabel });
    case "action":
      return item.label;
  }
}

/** UX spec §7.5: case does not matter, and every term separated by whitespace
 * has to occur as a substring of the text or of the hostname. A term never
 * contains whitespace, so it cannot reach across the boundary between the two.
 * An empty query lets everything through. At most `limit` items, in their
 * order. */
export function filterQuickOpen(items: readonly QuickOpenItem[], query: string, limit = QUICK_OPEN_LIMIT): QuickOpenItem[] {
  const terms = query.toLowerCase().split(/\s+/).filter((term) => term !== "");
  const matches: QuickOpenItem[] = [];
  for (const item of items) {
    if (matches.length >= limit) break;
    const text = itemText(item).toLowerCase();
    const hostname = item.kind === "action" ? "" : item.hostname.toLowerCase();
    if (terms.every((term) => text.includes(term) || hostname.includes(term))) matches.push(item);
  }
  return matches;
}

export interface QuickOpenOptions {
  /** The dialog shell of the running `main()` (`mountDialogShell(...).openDialog`). */
  openDialog: DialogShell["openDialog"];
  /** A snapshot taken when the dialog opens: the list does not reorder under
   * the pointer when a status poll arrives in the background. */
  items: readonly QuickOpenItem[];
  /** The initial text of the field, for example "New session" (UX spec §7.9,
   * step 5). */
  initialQuery?: string;
  /** Runs an item. The dialog is already closed by then. With Ctrl
   * (Ctrl+Enter, Ctrl+click) a session replaces the focused tile
   * (spec 2026-10-19 §5.2). */
  onRun(item: QuickOpenItem, options: { replace: boolean }): void;
}

/** A counter for unique IDs: `aria-controls` and `aria-activedescendant`
 * refer by ID, and `main.test.ts` starts many runs on the same document. */
let instances = 0;

/** A row of the list: not a button and not a tab stop -- the focus stays in
 * the field, which points to the chosen row through `aria-activedescendant`
 * (UX spec §11). */
function buildOption(item: QuickOpenItem, id: string, index: number): HTMLLIElement {
  const option = document.createElement("li");
  option.id = id;
  option.className = "quick-open-option";
  option.setAttribute("role", "option");
  option.setAttribute("aria-selected", "false");
  option.dataset.index = String(index);
  const label = document.createElement("span");
  label.className = "quick-open-label";
  option.appendChild(label);
  switch (item.kind) {
    case "session": {
      label.textContent = item.name;
      const host = document.createElement("span");
      host.className = "quick-open-host";
      host.textContent = item.hostLabel;
      option.appendChild(host);
      if (item.socket === "default") option.appendChild(tmuxMark());
      if (item.pill) option.appendChild(buildStatusPill(item.pill));
      break;
    }
    case "action":
      label.textContent = item.label;
      if (item.shortcut !== undefined) {
        const kbd = document.createElement("kbd");
        kbd.textContent = item.shortcut;
        option.appendChild(kbd);
      }
      break;
    default:
      label.textContent = itemText(item);
  }
  return option;
}

/** Shows "Quick open". Controls (UX spec §7.5): typing filters, Down and Up
 * choose and wrap around, Enter or a click runs the item (with Ctrl a session
 * replaces the focused tile, spec 2026-10-19 §5.2), Escape closes (the shell
 * does that, as for every dialog). */
export function openQuickOpen(opts: QuickOpenOptions): void {
  const listId = `quick-open-${++instances}`;
  let field: HTMLInputElement | undefined;
  const dialog = opts.openDialog({ title: t("quickOpen.title") }, (container) => {
    const root = document.createElement("div");
    root.className = "quick-open";

    // The WAI-ARIA "combobox with listbox" pattern: the field owns the list
    // (`aria-controls`) and names the chosen item.
    const input = document.createElement("input");
    input.type = "text";
    input.className = "quick-open-input";
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", listId);
    input.setAttribute("aria-label", t("quickOpen.inputLabel"));
    input.placeholder = t("quickOpen.inputLabel");
    input.autocomplete = "off";
    input.spellcheck = false;
    input.value = opts.initialQuery ?? "";

    const list = document.createElement("ul");
    list.id = listId;
    list.className = "quick-open-list";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", t("quickOpen.title"));

    // A status region (UX spec §11) that stays in the tree for the whole
    // dialog and only changes its text: screen readers often do not announce a
    // live region inserted together with its content. Empty, it takes no room
    // (styles.css, `.quick-open-empty:not(:empty)`).
    const empty = document.createElement("p");
    empty.className = "quick-open-empty";
    empty.setAttribute("role", "status");

    root.append(input, list, empty);
    container.appendChild(root);

    let shown: QuickOpenItem[] = [];
    let selected = 0;

    function select(index: number): void {
      selected = index;
      Array.from(list.children).forEach((option, i) => option.setAttribute("aria-selected", String(i === index)));
      const option = list.children[index];
      if (option) {
        input.setAttribute("aria-activedescendant", option.id);
        // jsdom has no `scrollIntoView` (as in `directory-tree.ts`).
        option.scrollIntoView?.({ block: "nearest" });
      } else {
        input.removeAttribute("aria-activedescendant");
      }
    }

    /** Every input filters again and starts over at the first match. */
    function render(): void {
      shown = filterQuickOpen(opts.items, input.value);
      list.replaceChildren(...shown.map((item, index) => buildOption(item, `${listId}-${index}`, index)));
      list.hidden = shown.length === 0;
      empty.textContent = shown.length === 0 ? t("quickOpen.noMatches") : "";
      input.setAttribute("aria-expanded", String(shown.length > 0));
      select(0);
    }

    /** Close first, then run: the action runs as from the app itself, not
     * behind the scrim (`#app` is no longer `inert` then), and the shell has
     * already returned the focus to where the dialog came from. Otherwise its
     * closing would pull the focus back there later -- for example out of the
     * terminal that choosing the session has just focused. */
    function run(index: number, replace: boolean): void {
      const item = shown[index];
      if (!item) return;
      dialog.close();
      opts.onRun(item, { replace });
    }

    input.addEventListener("input", render);
    input.addEventListener("keydown", (event) => {
      // During IME composition, Enter and the arrows belong to the IME.
      if (event.isComposing) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        // Without `preventDefault` the caret would jump to the start or the
        // end of the field.
        event.preventDefault();
        if (shown.length === 0) return;
        const step = event.key === "ArrowDown" ? 1 : -1;
        select((selected + step + shown.length) % shown.length);
      } else if (event.key === "Enter") {
        event.preventDefault();
        run(selected, event.ctrlKey);
      }
    });
    // The focus stays in the field: a press on a row, on "No matches" or in
    // the dialog's padding would otherwise move it to <body>, and typing and
    // the arrow keys would go nowhere. So the handler sits on the dialog's
    // body, which holds `root` and the padding. Left out: the field itself (placing the caret,
    // selecting text) and the list itself -- a press on its scrollbar targets
    // the list, and Blink passes it on to the scrollbar only when `mousedown`
    // is not prevented.
    container.addEventListener("mousedown", (event) => {
      if (event.target === input || event.target === list) return;
      event.preventDefault();
    });
    list.addEventListener("click", (event) => {
      const option = event.target instanceof Element ? event.target.closest<HTMLElement>('[role="option"]') : null;
      if (option?.dataset.index !== undefined) run(Number(option.dataset.index), event.ctrlKey);
    });

    render();
    field = input;
    return {
      dispose() {
        root.remove();
      },
    };
  });
  // Only now: `openDialog` moves the focus to the close button AFTER `build`
  // (WAI-ARIA dialog pattern, `views/dialog.ts`), so a `focus()` during the
  // build would be lost.
  field?.focus();
}
