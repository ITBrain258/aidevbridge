import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppState, type Host } from "../state/app-state";
import { waitingKey } from "../state/attention";
import { mountSidebar, type SidebarHandle } from "./sidebar";
import { appVersionLine } from "../version";
import { appCss as css } from "../test-support/app-css";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue([]) }));

function host(id: string, sessions: string[] = []): Host {
  return {
    id, runtimeId: `r-${id}`, label: id, hostname: "10.0.0.1", user: "u", port: 22, keyPath: null,
    authKind: "agent",
    state: "connected", error: null, expanded: true, lastCwd: "/tmp",
    sessions: sessions.map((name) => ({ name, hostId: id, open: false, inputLocked: false })),
  };
}

function handlers() {
  return {
    onConnectHost: vi.fn(), onDisconnectHost: vi.fn(), onEditHost: vi.fn(),
    onRemoveHost: vi.fn(), onReloadSessions: vi.fn(), onNewSession: vi.fn(),
    onOpenSession: vi.fn(), onCloseSession: vi.fn(), onKillSession: vi.fn(),
    onAddHost: vi.fn(),
    onQuickOpen: vi.fn(),
    onNextWaiting: vi.fn(),
    onOpenSettings: vi.fn(),
    onCollapse: vi.fn(),
  };
}

const handles: SidebarHandle[] = [];

/** Mounts the sidebar INTO THE DOCUMENT, not into a detached tree: a click in
 * a detached tree never reaches the document, and every test of a "click
 * outside" would pass without testing anything. `focus()` would do nothing
 * there either, so the roving tests need this helper too. */
function mount(s: AppState, h = handlers()): { el: HTMLElement; h: ReturnType<typeof handlers> } {
  const el = document.createElement("div");
  document.body.appendChild(el);
  handles.push(mountSidebar(el, s, h));
  return { el, h };
}

/** The `⋯` button of a host, for the menu tests and the confirmation tests,
 * which open through the menu. */
function moreButton(el: HTMLElement, hostId: string): HTMLButtonElement {
  const block = el.querySelector(`[data-host-id="${hostId}"]`)!.parentElement as HTMLElement;
  return block.querySelector(".host-menu-btn") as HTMLButtonElement;
}

function endCommand(el: HTMLElement): HTMLButtonElement {
  el.querySelector<HTMLButtonElement>(".session-menu-btn")!.click();
  return el.querySelector<HTMLButtonElement>(".session-kill-btn")!;
}

afterEach(() => {
  while (handles.length) handles.pop()!.dispose();
  document.body.replaceChildren();
});

describe("mountSidebar", () => {
  it("shows a host's state with shape AND text, never with colour alone", () => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost({ ...host("h1"), state: "failed", error: "agent unavailable" });
    mountSidebar(el, s, handlers());

    const row = el.querySelector('[data-host-id="h1"]') as HTMLElement;
    // The text is what really guards the rule that no state lives in colour
    // alone. A check of the colour would make no sense here: colour is exactly
    // what must not be enough.
    expect(row.textContent).toContain("Failed");
    expect(row.querySelector(".ind-fail")).not.toBeNull();
  });

  // Design system §8.4: a locked input has a shape of its OWN (a triangle, not
  // the small dot of an open session); its word is "Disconnected"
  // (`sidebar.state.inputLocked`), checked by text, not colour, for the same
  // reason as the test above.
  it("shows a locked session with a triangle and the word 'Disconnected', not with the open indicator", () => {
    const el = document.createElement("div");
    const s = new AppState();
    const h = host("h1", ["a"]);
    h.sessions[0].open = true;
    h.sessions[0].inputLocked = true;
    s.upsertHost(h);
    mountSidebar(el, s, handlers());

    const row = el.querySelector('[data-session-key="h1/a"]') as HTMLElement;
    expect(row.textContent).toContain("Disconnected");
    expect(row.querySelector(".ind-warn")).not.toBeNull();
    expect(row.querySelector(".ind-on")).toBeNull();
  });

  // `sessionIndicator` checks `inputLocked` BEFORE `open`: if closing the tile
  // left `inputLocked` set, the closed session would keep the warning
  // triangle.
  it("shows a locked session as 'Not open' again after closing; the lock does not survive the close", () => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.openSession("h1", "a");
    s.lockInput("h1", "a");
    mountSidebar(el, s, handlers());

    // Precondition: the locked state is really shown; otherwise the check
    // below would only test a starting state that was never reached.
    const before = el.querySelector('[data-session-key="h1/a"]') as HTMLElement;
    expect(before.textContent).toContain("Disconnected");

    s.closeTile(s.tiles[0].id);

    // Queried again: `render()` rebuilds the rows on every change.
    const row = el.querySelector('[data-session-key="h1/a"]') as HTMLElement;
    expect(row.textContent).toContain("Not open");
    expect(row.textContent).not.toContain("Disconnected");
    // Design system §8.4: the sign of "Not open", not the triangle; geometry,
    // not only text (the same pairing as in the two tests above). A dot of its
    // own (`ind-closed`), not the ring of "Offline" (status display spec
    // 2026-11-14 §3.3).
    expect(row.querySelector(".ind-warn")).toBeNull();
    expect(row.querySelector(".ind-closed")).not.toBeNull();
    expect(row.querySelector(".ind-off")).toBeNull();
  });

  it("reports the host-qualified key on a click on a session", () => {
    const el = document.createElement("div");
    const s = new AppState();
    // Sessions of the same name on two hosts: exactly the case in which a
    // name without its host would be ambiguous.
    s.upsertHost(host("h1", ["gleich"]));
    s.upsertHost(host("h2", ["gleich"]));
    const h = handlers();
    mountSidebar(el, s, h);

    const row = el.querySelector('[data-session-key="h2/gleich"]') as HTMLButtonElement;
    expect(row).not.toBeNull();
    row.click();

    expect(h.onOpenSession).toHaveBeenCalledWith("h2", "gleich", { replace: false });
    expect(h.onOpenSession).not.toHaveBeenCalledWith("h1", "gleich", expect.anything());
  });

  it("Ctrl+click replaces the focused tile (grid spec 2026-10-19 §5.2)", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el, h } = mount(s);
    el.querySelector<HTMLElement>('[data-session-key="h1/a"]')!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }),
    );
    expect(h.onOpenSession).toHaveBeenCalledWith("h1", "a", { replace: true });
  });

  it("the tooltip says what click and Ctrl+click do", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    s.openSession("h1", "a");
    const { el } = mount(s);
    expect(el.querySelector<HTMLElement>('[data-session-key="h1/a"]')!.title).toBe("Click: show its terminal");
    expect(el.querySelector<HTMLElement>('[data-session-key="h1/b"]')!.title).toBe(
      "Click: open as a new terminal · Ctrl+click: replace the focused terminal",
    );
  });

  it("can be reached by keyboard: every row is a button", () => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    mountSidebar(el, s, handlers());

    const rows = el.querySelectorAll(".ab-row");
    expect(rows.length).toBeGreaterThan(0);
    rows.forEach((r) => expect(r.tagName).toBe("BUTTON"));
  });

  it("redraws when the state changes", () => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost(host("h1"));
    mountSidebar(el, s, handlers());
    expect(el.querySelectorAll('[data-session-key]')).toHaveLength(0);

    s.setSessions("h1", ["neu"]);
    expect(el.querySelectorAll('[data-session-key]')).toHaveLength(1);
  });

  it("unsubscribes from the state on dispose()", () => {
    // The test watches THE SUBSCRIBER ITSELF, not the DOM. The DOM would stay
    // empty even without `unsubscribe()`, because `render()` returns at
    // `if (disposed) return;`. If the subscriber still runs after dispose,
    // the view has not unsubscribed, whatever it does then.
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost(host("h1"));

    let subscriberRuns = 0;
    const realSubscribe = s.subscribe.bind(s);
    s.subscribe = (fn: () => void) =>
      realSubscribe(() => {
        subscriberRuns++;
        fn();
      });

    const handle = mountSidebar(el, s, handlers());
    // Precondition: the subscriber runs at all; otherwise the check below
    // would also hold if the view had never subscribed.
    s.setSessions("h1", ["vorher"]);
    expect(subscriberRuns).toBeGreaterThan(0);
    const runsBeforeDispose = subscriberRuns;

    handle.dispose();
    s.setSessions("h1", ["neu"]);

    // Without unsubscribing, the disposed view would keep running on EVERY
    // state change: a leak that shows only with many hosts.
    expect(subscriberRuns).toBe(runsBeforeDispose);
  });

  // The actions on EVERY host have to report their OWN host, not any host or
  // the first one: a click at h2 must not reach h1. "Remove" is in the host
  // menu, so this test goes through a button of the toolbar; the menu has its
  // own test, "reports the right host for a menu item, not the first one".
  it("reports the right host for a toolbar button, not the first one", () => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.upsertHost(host("h2"));
    const h = handlers();
    mountSidebar(el, s, h);

    const h2Block = el.querySelector('[data-host-id="h2"]')!.parentElement as HTMLElement;
    const newSessionButton = Array.from(h2Block.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-label") === "New session",
    ) as HTMLButtonElement;
    newSessionButton.click();

    expect(h.onNewSession).toHaveBeenCalledWith("h2");
    expect(h.onNewSession).not.toHaveBeenCalledWith("h1");
  });

  it("has a gear in the head with title and aria-label that opens the settings", () => {
    const s = new AppState();
    const h = handlers();
    const { el } = mount(s, h);
    const gear = el.querySelector<HTMLButtonElement>(".sb-head .sb-settings");
    expect(gear?.getAttribute("aria-label")).toBe("Settings");
    // UX spec §8.4: the tooltip names the shortcut, the name stays plain.
    expect(gear?.title).toBe("Settings (Ctrl+,)");
    expect(gear?.querySelector("svg[aria-hidden='true']")).not.toBeNull();
    gear!.click();
    expect(h.onOpenSettings).toHaveBeenCalledTimes(1);
  });

  // In the host toolbar "New session" is an icon button `plus`, so that the
  // toolbar fits in one line from 208 px on (UX spec §7.8). The name is in
  // `aria-label`; the tooltip names the shortcut from the active table (UX
  // spec §8.4).
  it("New session at the host is an icon button with a name, and the shortcut in the tooltip", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el } = mount(s);
    const button = Array.from(el.querySelectorAll<HTMLButtonElement>(".host-action-btn")).find(
      (candidate) => candidate.getAttribute("aria-label") === "New session",
    )!;

    expect(button.classList.contains("host-icon-btn")).toBe(true);
    expect(button.title).toBe("New session (Ctrl+Shift+N)");
    expect(button.textContent).toBe("");
    const box = button.querySelector<HTMLElement>(".icon-box")!;
    expect(box.dataset.icon).toBe("plus");
    expect(box.getAttribute("aria-hidden")).toBe("true");
    expect(box.querySelector("svg")).not.toBeNull();
    expect(button.tabIndex).toBe(0);
  });
});

// =====================================================================
// A retry with a stored key that has a passphrase needs a field for the
// passphrase in the sidebar. On Windows 11 that is the usual case: the
// ssh-agent service is disabled out of the box.
// =====================================================================

describe("mountSidebar: the passphrase on a retry", () => {
  function failedHostWithKey(id: string) {
    return {
      ...host(id),
      state: "failed" as const,
      error: "This key is passphrase-protected. Enter the passphrase.",
      errorCode: "passphrase_required",
      keyPath: "C:\\Users\\U\\.ssh\\id_ed25519",
      authKind: "key" as const,
    };
  }

  it("drops a focused credential draft when the account changes", () => {
    const s = new AppState();
    s.upsertHost(failedHostWithKey("h1"));
    const { el } = mount(s);
    const input = el.querySelector<HTMLInputElement>("input[name=passphrase]")!;
    input.focus();
    input.value = "previous account";
    input.dispatchEvent(new Event("input"));
    s.upsertHost({ ...failedHostWithKey("h1"), user: "another-user" });
    expect(el.querySelector<HTMLInputElement>("input[name=passphrase]")!.value).toBe("");
  });

  it("offers a passphrase field for a failed host with a stored key and passes it on with Retry", () => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost(failedHostWithKey("h1"));
    const h = handlers();
    mountSidebar(el, s, h);

    const input = el.querySelector(".host-notice input[name=passphrase]") as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.type).toBe("password");

    input.value = "geheim";
    const retry = Array.from(el.querySelectorAll("button")).find(
      (b) => b.textContent === "Retry",
    ) as HTMLButtonElement;
    retry.click();

    expect(h.onConnectHost).toHaveBeenCalledWith("h1", { passphrase: "geheim" });
  });

  it("reports NO passphrase with an empty field, the same call as without a field", () => {
    // On the Rust side an empty string would be a GIVEN (empty) passphrase,
    // not a missing one: `resolve_auth_method` passes it on to the key
    // loading (`load_key` in `ssh/auth.rs`).
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost(failedHostWithKey("h1"));
    const h = handlers();
    mountSidebar(el, s, h);

    const retry = Array.from(el.querySelectorAll("button")).find(
      (b) => b.textContent === "Retry",
    ) as HTMLButtonElement;
    retry.click();

    expect(h.onConnectHost).toHaveBeenCalledWith("h1", undefined);
  });

  it("shows no passphrase field without a stored key path", () => {
    // Without `keyPath` the host connects with ssh-agent or a password; a
    // passphrase means nothing there (`resolve_auth_method` drops it).
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost({ ...host("h1"), state: "failed", error: "ssh-agent not reachable.", errorCode: "auth_rejected" });
    mountSidebar(el, s, handlers());

    expect(el.querySelector(".host-notice")).not.toBeNull();
    expect(el.querySelector("input[name=passphrase]")).toBeNull();
  });
});

// =====================================================================
// A secret helps only after a sign-in error. After a network, host key or
// other error only "Retry" and "Details" are there; a field would make the
// password or passphrase look like the cause.
// =====================================================================

describe("mountSidebar: a field for the secret only after a sign-in error", () => {
  const AUTH_KINDS = {
    key: { authKind: "key" as const, keyPath: "C:\\Users\\U\\.ssh\\id_ed25519" },
    password: { authKind: "password" as const, keyPath: null },
    agent: { authKind: "agent" as const, keyPath: null },
  };

  function noticeButtons(el: HTMLElement): string[] {
    return Array.from(el.querySelectorAll<HTMLButtonElement>(".host-notice button"))
      .filter((b) => !b.hidden)
      .map((b) => b.textContent ?? "");
  }

  it.each([
    ["host_unreachable", "key"], ["host_unreachable", "password"], ["host_unreachable", "agent"],
    ["connect_timeout", "key"], ["connect_timeout", "password"], ["connect_timeout", "agent"],
    ["host_key_rejected", "key"], ["host_key_rejected", "agent"],
    ["other", "key"], [null, "password"], [null, "key"],
  ] as const)("shows no field after %s on a %s host, only Retry and Details", (code, kind) => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost({ ...host("h1"), ...AUTH_KINDS[kind], state: "failed", error: "SSH connection timed out.", errorCode: code });
    const h = handlers();
    mountSidebar(el, s, h);

    const notice = el.querySelector(".host-notice")!;
    expect(notice.textContent).toContain("SSH connection timed out.");
    expect(notice.querySelector("input")).toBeNull();
    expect(noticeButtons(el)).toEqual(["Retry", "Details"]);
    Array.from(el.querySelectorAll<HTMLButtonElement>(".host-notice button")).find((b) => b.textContent === "Retry")!.click();
    expect(h.onConnectHost).toHaveBeenCalledWith("h1", undefined);
  });

  // Design 2026-12-19 §6: a changed host key gets "Remove old key…", which
  // asks first; only the bar's "Remove key" calls the handler.
  describe("Remove old key", () => {
    function failedWithChangedKey(code: string | null = "host_key_changed") {
      const el = document.createElement("div");
      document.body.appendChild(el);
      const s = new AppState();
      s.upsertHost({ ...host("h1"), ...AUTH_KINDS.key, state: "failed", error: "The host key of h1 has changed.", errorCode: code });
      const h = { ...handlers(), onForgetHostKey: vi.fn() };
      mountSidebar(el, s, h);
      return { el, s, h };
    }
    const button = (el: HTMLElement, label: string) =>
      Array.from(el.querySelectorAll<HTMLButtonElement>(".host-notice button")).find((b) => b.textContent === label);

    it("offers the button only for a changed key", () => {
      const { el } = failedWithChangedKey();
      expect(noticeButtons(el)).toEqual(["Retry", "Remove old key…", "Details"]);
      el.remove();
      for (const code of ["host_key_rejected", "host_unreachable", null]) {
        const other = failedWithChangedKey(code);
        expect(noticeButtons(other.el)).not.toContain("Remove old key…");
        other.el.remove();
      }
    });

    it("offers no button without a handler or on Android", () => {
      const el = document.createElement("div");
      const s = new AppState();
      s.upsertHost({ ...host("h1"), state: "failed", error: "changed", errorCode: "host_key_changed" });
      mountSidebar(el, s, handlers());
      expect(noticeButtons(el)).not.toContain("Remove old key…");
      const agent = vi
        .spyOn(navigator, "userAgent", "get")
        .mockReturnValue("Mozilla/5.0 (Linux; Android 16; Pixel 7; wv) AppleWebKit/537.36 Chrome/141.0.0.0 Mobile Safari/537.36");
      try {
        const android = failedWithChangedKey();
        expect(noticeButtons(android.el)).not.toContain("Remove old key…");
        android.el.remove();
      } finally {
        agent.mockRestore();
      }
    });

    it("asks before it removes, with the focus on Cancel", () => {
      const { el, h } = failedWithChangedKey();
      button(el, "Remove old key…")!.click();
      const bar = el.querySelector<HTMLElement>(".host-confirm-forget-key")!;
      expect(bar.textContent).toContain("Remove the old host key of h1?");
      expect(bar.textContent).toContain("known_hosts.old");
      expect(document.activeElement?.textContent).toBe("Cancel");
      expect(h.onForgetHostKey).not.toHaveBeenCalled();

      Array.from(bar.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Remove key")!.click();
      expect(h.onForgetHostKey).toHaveBeenCalledExactlyOnceWith("h1");
      expect(el.querySelector(".host-confirm-forget-key")).toBeNull();
      el.remove();
    });

    it("closes with Cancel or Escape and gives the focus back to the button", () => {
      const { el, h } = failedWithChangedKey();
      button(el, "Remove old key…")!.click();
      Array.from(el.querySelectorAll<HTMLButtonElement>(".host-confirm-forget-key button")).find((b) => b.textContent === "Cancel")!.click();
      expect(el.querySelector(".host-confirm-forget-key")).toBeNull();
      expect(document.activeElement?.textContent).toBe("Remove old key…");

      button(el, "Remove old key…")!.click();
      el.querySelector(".host-confirm-forget-key")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(el.querySelector(".host-confirm-forget-key")).toBeNull();
      expect(document.activeElement?.textContent).toBe("Remove old key…");
      expect(h.onForgetHostKey).not.toHaveBeenCalled();
      el.remove();
    });

    it("drops the question when the host leaves the refused state", () => {
      const { el, s } = failedWithChangedKey();
      button(el, "Remove old key…")!.click();
      expect(el.querySelector(".host-confirm-forget-key")).not.toBeNull();
      s.setHostState("h1", "connecting");
      s.setHostState("h1", "failed", "changed again", "host_key_changed");
      expect(el.querySelector(".host-confirm-forget-key")).toBeNull();
      el.remove();
    });
  });

  it.each([
    ["passphrase_required", "key", "passphrase"],
    ["auth_rejected", "key", "passphrase"],
    ["password_required", "password", "password"],
    ["auth_rejected", "agent", "password"],
  ] as const)("after %s on a %s host shows the field %s before Retry", (code, kind, field) => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost({ ...host("h1"), ...AUTH_KINDS[kind], state: "failed", error: "Authentication failed.", errorCode: code });
    mountSidebar(el, s, handlers());

    const inputs = Array.from(el.querySelectorAll<HTMLInputElement>(".host-notice input"));
    expect(inputs.map((input) => input.name)).toEqual([field]);
    // The field comes before the buttons: it is the first control.
    expect(el.querySelector(".host-notice")!.querySelector("input, button")).toBe(inputs[0]);
  });

  it("a later network error takes the field away again", () => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost({ ...host("h1"), ...AUTH_KINDS.password, state: "disconnected" });
    mountSidebar(el, s, handlers());
    s.setHostState("h1", "failed", "Password required. Enter it below and retry.", "password_required");
    expect(el.querySelector(".host-notice input[name=password]")).not.toBeNull();
    s.setHostState("h1", "connecting");
    s.setHostState("h1", "failed", "SSH connection timed out.", "connect_timeout");
    expect(el.querySelector(".host-notice input")).toBeNull();
  });
});

// =====================================================================
// MVP spec §4.8: `host.authKind` tells a host saved with a password from an
// agent host, and the notice shows the right field (or none) for EVERY auth
// kind.
// =====================================================================

describe("mountSidebar: the password on a retry", () => {
  it("offers a password field for a failed password host and passes it on with Retry", () => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost({
      ...host("h1"),
      state: "failed",
      error: "Wrong password for this account.",
      errorCode: "password_required",
      authKind: "password",
    });
    const h = handlers();
    mountSidebar(el, s, h);

    const input = el.querySelector(".host-notice input[name=password]") as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.type).toBe("password");
    expect(el.querySelector("input[name=passphrase]")).toBeNull();

    input.value = "geheim";
    const retry = Array.from(el.querySelectorAll("button")).find(
      (b) => b.textContent === "Retry",
    ) as HTMLButtonElement;
    retry.click();

    expect(h.onConnectHost).toHaveBeenCalledWith("h1", { password: "geheim" });
  });

  it("offers the passphrase field, not the password field, for a failed key host and passes it on with Retry", () => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost({
      ...host("h1"),
      state: "failed",
      error: "Wrong passphrase for this key.",
      errorCode: "passphrase_required",
      authKind: "key",
      keyPath: "C:\\Users\\U\\.ssh\\id_ed25519",
    });
    const h = handlers();
    mountSidebar(el, s, h);

    const input = el.querySelector(".host-notice input[name=passphrase]") as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(el.querySelector("input[name=password]")).toBeNull();

    input.value = "geheim";
    const retry = Array.from(el.querySelectorAll("button")).find(
      (b) => b.textContent === "Retry",
    ) as HTMLButtonElement;
    retry.click();

    expect(h.onConnectHost).toHaveBeenCalledWith("h1", { passphrase: "geheim" });
  });

  // A host with no saved auth kind AND no `key_path` counts as "agent"
  // through `effective_auth_kind()` (settings.rs). That covers every host
  // created with a password before `settings.toml` stored the auth kind: its
  // entry has no `auth_kind`. Without the password field its notice would
  // show only the agent's error message and no way to the password.
  it("also offers a password field for a failed agent host and passes it on with Retry", () => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost({
      ...host("h1"),
      state: "failed",
      error: "ssh-agent not reachable.",
      errorCode: "auth_rejected",
      authKind: "agent",
    });
    const h = handlers();
    mountSidebar(el, s, h);

    const input = el.querySelector(".host-notice input[name=password]") as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.type).toBe("password");
    expect(el.querySelector("input[name=passphrase]")).toBeNull();

    input.value = "geheim";
    const retry = Array.from(el.querySelectorAll("button")).find(
      (b) => b.textContent === "Retry",
    ) as HTMLButtonElement;
    retry.click();

    expect(h.onConnectHost).toHaveBeenCalledWith("h1", { password: "geheim" });
  });

  it("reports NO password for a failed agent host without input; the attempt stays with the agent", () => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost({
      ...host("h1"),
      state: "failed",
      error: "ssh-agent not reachable.",
      errorCode: "auth_rejected",
      authKind: "agent",
    });
    const h = handlers();
    mountSidebar(el, s, h);

    const retry = Array.from(el.querySelectorAll("button")).find(
      (b) => b.textContent === "Retry",
    ) as HTMLButtonElement;
    retry.click();

    expect(h.onConnectHost).toHaveBeenCalledWith("h1", undefined);
  });
});

// =====================================================================
// A redraw (say, from a change of state on ANOTHER host) must not drop the
// value already typed into the field of a notice, whether the field has the
// focus or not.
// =====================================================================

describe("mountSidebar: the field of the notice survives a redraw", () => {
  it("keeps value and cursor position when a redraw happens during input", () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    const s = new AppState();
    s.upsertHost({
      ...host("h1"),
      state: "failed",
      error: "Wrong password for this account.",
      errorCode: "password_required",
      authKind: "password",
    });
    s.upsertHost({ ...host("h2"), state: "connected" });
    mountSidebar(el, s, handlers());

    const input = el.querySelector(".host-notice input[name=password]") as HTMLInputElement;
    input.focus();
    input.value = "abc";
    input.setSelectionRange(3, 3);
    expect(document.activeElement).toBe(input);

    // Trigger a redraw that has NOTHING to do with the typed value: a change
    // of state on ANOTHER host.
    s.setHostState("h2", "disconnected");

    const after = el.querySelector(".host-notice input[name=password]") as HTMLInputElement;
    expect(after).not.toBeNull();
    expect(after.value).toBe("abc");
    expect(after.selectionStart).toBe(3);
    expect(after.selectionEnd).toBe(3);
    expect(document.activeElement).toBe(after);
  });

  function failedPasswordHost(): { el: HTMLDivElement; s: AppState; h: ReturnType<typeof handlers> } {
    const el = document.createElement("div");
    document.body.appendChild(el);
    const s = new AppState();
    s.upsertHost({
      ...host("h1"),
      state: "failed",
      error: "Wrong password for this account.",
      errorCode: "password_required",
      authKind: "password",
    });
    s.upsertHost({ ...host("h2"), state: "connected" });
    const h = handlers();
    mountSidebar(el, s, h);
    return { el, s, h };
  }

  function typeInto(input: HTMLInputElement, value: string): void {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  const passwordField = (el: HTMLElement) => el.querySelector(".host-notice input[name=password]") as HTMLInputElement;
  const retry = (el: HTMLElement) => el.querySelector(".host-notice .host-notice-link") as HTMLButtonElement;

  // The keyboard path without Enter: type, Tab to "Retry". The field then
  // has no focus any more, and a redraw from ANOTHER host must still keep
  // the value (`credentialDrafts`).
  it("keeps the typed value also when the focus is already on Retry", () => {
    const { el, s, h } = failedPasswordHost();
    typeInto(passwordField(el), "geheim");
    retry(el).focus();

    s.setHostState("h2", "disconnected");

    expect(passwordField(el).value).toBe("geheim");
    expect(document.activeElement).toBe(retry(el));
    retry(el).click();
    expect(h.onConnectHost).toHaveBeenCalledWith("h1", { password: "geheim" });
    el.remove();
  });

  it("Enter in the field tries again like Retry", () => {
    const { el, h } = failedPasswordHost();
    const input = passwordField(el);
    typeInto(input, "geheim");

    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    input.dispatchEvent(enter);

    expect(enter.defaultPrevented).toBe(true);
    expect(h.onConnectHost).toHaveBeenCalledExactlyOnceWith("h1", { password: "geheim" });
    el.remove();
  });

  it("Enter during an input method composition tries nothing", () => {
    const { el, h } = failedPasswordHost();
    const input = passwordField(el);
    typeInto(input, "geheim");

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));

    expect(h.onConnectHost).not.toHaveBeenCalled();
    el.remove();
  });

  it("does not keep the value beyond the attempt", () => {
    const { el, s } = failedPasswordHost();
    typeInto(passwordField(el), "geheim");
    retry(el).click();

    // As `onConnectHost` in main.ts would: connect, and fail again.
    s.setHostState("h1", "connecting");
    s.setHostState("h1", "failed", "Wrong password for this account.", "password_required");

    expect(passwordField(el).value).toBe("");
    el.remove();
  });

  it("drops the value as soon as the notice disappears without an attempt", () => {
    const { el, s } = failedPasswordHost();
    typeInto(passwordField(el), "geheim");

    s.setHostState("h1", "disconnected");
    s.setHostState("h1", "failed", "Wrong password for this account.", "password_required");

    expect(passwordField(el).value).toBe("");
    el.remove();
  });
});

// =====================================================================
// `render()` rebuilds everything on EVERY notification, and the focused
// element leaves the DOM. Without the restore the focus would fall to
// `<body>`, and the Tab path would start at the top again after every
// action.
// =====================================================================

describe("mountSidebar: the keyboard focus survives a redraw", () => {
  it("keeps the focus on the host row when a click on it collapses the host and redraws", () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    mountSidebar(el, s, handlers());

    const row = el.querySelector('[data-host-id="h1"]') as HTMLButtonElement;
    row.focus();
    expect(el.contains(document.activeElement)).toBe(true);

    row.click(); // collapses; the redraw comes from the state notification

    expect(el.contains(document.activeElement)).toBe(true);
    expect((document.activeElement as HTMLElement).dataset.hostId).toBe("h1");
    el.remove();
  });

  it("keeps the focus on the toggle button although its label changes from Connect to Disconnect", () => {
    // The focus key must NOT contain the label: this very change of state is
    // the one it has to survive.
    const el = document.createElement("div");
    document.body.appendChild(el);
    const s = new AppState();
    s.upsertHost({ ...host("h1"), state: "disconnected" });
    mountSidebar(el, s, handlers());

    const toggle = Array.from(el.querySelectorAll("button")).find(
      (b) => b.textContent === "Connect",
    ) as HTMLButtonElement;
    toggle.focus();

    s.setHostState("h1", "connecting");

    expect(el.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.textContent).toBe("Disconnect");
    el.remove();
  });

  // Every host shows its toolbar (status display spec 2026-11-14 §2), so a
  // `focus()` on one of its buttons needs no detour.
  it.each([
    ["the toggle when its host connects", "host:h1:toggle", false, (s: AppState) => s.setHostState("h1", "connecting")],
    ["the ⋯ button when another host collapses", "host:h1:more", false, (s: AppState) => s.setHostExpanded("h2", false)],
    [
      "the toggle while a tile of another host is the focused one",
      "host:h1:toggle",
      true,
      (s: AppState) => s.setHostState("h1", "connecting"),
    ],
  ] as const)("the restore focuses %s again, and its host is the active one", (_label, key, tileOfOtherHost, change) => {
    const s = new AppState();
    s.upsertHost({ ...host("h1", ["a"]), state: "disconnected" });
    s.upsertHost(host("h2", ["b"]));
    if (tileOfOtherHost) s.openSession("h2", "b");
    const { el } = mount(s);
    const byKey = (wanted: string) =>
      Array.from(el.querySelectorAll<HTMLElement>("[data-focus-key]")).find((node) => node.dataset.focusKey === wanted)!;
    // Like a keyboard user: first the host row, then the button.
    byKey("host:h1:row").focus();
    byKey(key).focus();
    expect(document.activeElement).toBe(byKey(key));

    // One `focus()` on the target and no detour through another element.
    let targetFocusCalls = 0;
    const nativeFocus = HTMLElement.prototype.focus;
    const spy = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options) {
      if (this.dataset.focusKey === key) targetFocusCalls += 1;
      nativeFocus.call(this, options);
    });
    try {
      change(s);
    } finally {
      spy.mockRestore();
    }

    expect(document.activeElement).toBe(byKey(key));
    expect(targetFocusCalls).toBe(1);
    expect(handles[handles.length - 1].activeHostId()).toBe("h1");
  });

  it("does NOT grab the focus when it is outside the sidebar", () => {
    // More important than the restore itself: `render()` runs on every state
    // change, also while a terminal or a dialog has the focus. Focusing
    // without that condition would be worse than losing the focus in the
    // sidebar.
    const el = document.createElement("div");
    document.body.appendChild(el);
    const outside = document.createElement("button");
    document.body.appendChild(outside);

    const s = new AppState();
    s.upsertHost(host("h1"));
    mountSidebar(el, s, handlers());

    outside.focus();
    expect(document.activeElement).toBe(outside);

    s.setHostState("h1", "connecting");

    expect(document.activeElement).toBe(outside);
    el.remove();
    outside.remove();
  });

  it("falls back to the host row if New session disappears during a disconnect", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el } = mount(s);
    el.querySelector<HTMLButtonElement>('[aria-label="New session"]')!.focus();
    s.setHostState("h1", "disconnected");
    expect(el.querySelector('[aria-label="New session"]')).toBeNull();
    expect(document.activeElement).toBe(el.querySelector('[data-host-id="h1"]'));
  });

  it.each([
    ["Retry in a notice that goes away", "notice"],
    ["a session row whose session goes away", "session"],
  ] as const)("falls back to the host row when %s had the focus", (_label, kind) => {
    const s = new AppState();
    s.upsertHost(kind === "notice" ? { ...host("h1"), state: "failed", error: "boom" } : host("h1", ["a", "b"]));
    const { el } = mount(s);
    const focused = kind === "notice"
      ? Array.from(el.querySelectorAll<HTMLButtonElement>(".host-notice button")).find((b) => b.textContent === "Retry")!
      : el.querySelector<HTMLElement>('[data-session-key="h1/b"]')!;
    focused.focus();
    expect(document.activeElement).toBe(focused);

    if (kind === "notice") s.setHostState("h1", "connected");
    else s.setSessions("h1", ["a"]);

    expect(el.contains(focused)).toBe(false);
    expect(document.activeElement).toBe(el.querySelector('[data-host-id="h1"]'));
  });

  it("focuses nothing when the host of the focused element disappears without a Remove in this sidebar", () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.upsertHost(host("h2"));
    mountSidebar(el, s, handlers());

    const row = el.querySelector('[data-host-id="h2"]') as HTMLButtonElement;
    row.focus();

    s.removeHost("h2");

    // No guessed neighbour: the focus must not land on a button the user
    // never chose, with "Remove" within reach. Only a Remove confirmed in
    // this sidebar sends the focus to "Add host".
    expect(el.contains(document.activeElement)).toBe(false);
    el.remove();
  });
});

describe("mountSidebar and the session count", () => {
  it("shows the session count on a collapsed host", () => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost({ ...host("h1", ["a", "b", "c"]), expanded: false });
    mountSidebar(el, s, handlers());
    const row = el.querySelector('[data-host-id="h1"]') as HTMLElement;
    // Design system §5.2: a collapsed group shows "7 sessions" on the right.
    expect(row.textContent).toContain("3 sessions");
  });

  it("does NOT show it when the host is expanded", () => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b", "c"]));
    mountSidebar(el, s, handlers());
    const row = el.querySelector('[data-host-id="h1"]') as HTMLElement;
    // Expanded, the sessions are listed below it; the count would be noise.
    expect(row.textContent).not.toContain("3 sessions");
  });

  it("says 'session', not 'sessions', for a single session", () => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost({ ...host("h1", ["a"]), expanded: false });
    mountSidebar(el, s, handlers());
    const row = el.querySelector('[data-host-id="h1"]') as HTMLElement;
    expect(row.textContent).toContain("1 session");
    // The sharp half: "1 sessions" contains "1 session" as a substring, and
    // the check above alone would pass both.
    expect(row.textContent).not.toContain("1 sessions");
  });

  it("shows no count on a collapsed host without sessions", () => {
    const el = document.createElement("div");
    const s = new AppState();
    s.upsertHost({ ...host("h1"), expanded: false });
    mountSidebar(el, s, handlers());
    const row = el.querySelector('[data-host-id="h1"]') as HTMLElement;
    // "0 sessions" fills a place with words that say nothing.
    expect(row.querySelector(".row-session-count")).toBeNull();
  });
});

// UX spec §7.8: a collapsed host shows a Waiting pill with a count instead of
// "N sessions", counted by the same rule as the window title and quick open:
// only a current `waiting` status that is not stale.
describe("mountSidebar: waiting sessions on a collapsed host (UX spec §7.8)", () => {
  /** A collapsed, connected host with a fresh status observation. */
  function collapsedHost(statuses: Array<[name: string, status: string]>): AppState {
    const s = new AppState();
    s.upsertHost({ ...host("h1", statuses.map(([name]) => name)), expanded: false });
    s.setSessionRecords("h1", statuses.map(([name, status]) => ({ name, status, statusReason: "" })), Date.now());
    return s;
  }

  function hostRowOf(el: HTMLElement): HTMLElement {
    return el.querySelector('[data-host-id="h1"]') as HTMLElement;
  }

  /** The state pill of the host row ("Online", "Offline", ...), or `null`. */
  function statePill(el: HTMLElement): HTMLElement | null {
    return hostRowOf(el).querySelector<HTMLElement>(".row-meta .state-pill");
  }

  it("shows a Waiting pill with the count instead of 'N sessions'", () => {
    const { el } = mount(collapsedHost([["a", "waiting"], ["b", "busy"], ["c", "waiting"]]));
    const row = hostRowOf(el);
    const pill = row.querySelector<HTMLElement>(".row-meta .st.st-waiting")!;
    expect(pill.textContent).toBe("2 waiting");
    // In the style of the status pill: the same diamond in the 14 px box.
    expect(pill.querySelector(".icon-box .ag.ag-waiting")).not.toBeNull();
    expect(row.querySelector(".row-session-count")).toBeNull();
    expect(row.textContent).not.toContain("3 sessions");
  });

  // The Waiting pill takes the place of the state pill: a current waiting
  // status implies "Online". The row keeps its `data-state`.
  it("replaces the state pill with the Waiting pill; the row keeps data-state", () => {
    const { el } = mount(collapsedHost([["a", "waiting"], ["b", "busy"]]));
    const row = hostRowOf(el);
    expect(statePill(el)).toBeNull();
    expect(row.textContent).not.toContain("Online");
    expect(row.querySelector(".row-meta")!.children).toHaveLength(1);
    expect(row.dataset.state).toBe("connected");
  });

  it("shows the session count and the state pill as usual without waiting sessions", () => {
    const { el } = mount(collapsedHost([["a", "busy"], ["b", "idle"], ["c", "busy"]]));
    const row = hostRowOf(el);
    expect(row.querySelector(".st")).toBeNull();
    expect(row.querySelector(".row-session-count")!.textContent).toBe("3 sessions");
    expect(statePill(el)!.textContent).toBe("Online");
    expect(row.dataset.state).toBe("connected");
  });

  it("does not count a stale status", () => {
    const s = collapsedHost([["a", "waiting"], ["b", "waiting"]]);
    s.markStatusStale("h1");
    const { el } = mount(s);
    const row = hostRowOf(el);
    expect(row.querySelector(".st")).toBeNull();
    expect(row.querySelector(".row-session-count")!.textContent).toBe("2 sessions");
    expect(statePill(el)!.textContent).toBe("Online");
  });

  it("does not count a value kept after its source failed", () => {
    const s = collapsedHost([["a", "waiting"], ["b", "waiting"]]);
    s.keepStatusStale("h1", ["b"]);
    const { el } = mount(s);
    expect(hostRowOf(el).querySelector(".st-waiting")!.textContent).toBe("1 waiting");
  });

  it("counts nothing on a disconnected host", () => {
    const s = collapsedHost([["a", "waiting"]]);
    s.setHostState("h1", "disconnected");
    const { el } = mount(s);
    const row = hostRowOf(el);
    expect(row.querySelector(".st")).toBeNull();
    expect(row.querySelector(".row-session-count")!.textContent).toBe("1 session");
    expect(statePill(el)!.textContent).toBe("Offline");
  });

  it("follows the status: when the last one stops waiting, the session count and the state pill come back", () => {
    const s = collapsedHost([["a", "waiting"], ["b", "idle"]]);
    const { el } = mount(s);
    expect(hostRowOf(el).querySelector(".st-waiting")!.textContent).toBe("1 waiting");
    expect(statePill(el)).toBeNull();
    s.setSessionRecords("h1", [{ name: "a", status: "busy" }, { name: "b", status: "idle" }], Date.now());
    const row = hostRowOf(el);
    expect(row.querySelector(".st")).toBeNull();
    expect(row.querySelector(".row-session-count")!.textContent).toBe("2 sessions");
    expect(statePill(el)!.textContent).toBe("Online");
  });

  it("does not show the pill on an expanded host; there the session rows carry their own", () => {
    const s = collapsedHost([["a", "waiting"], ["b", "waiting"]]);
    s.setHostExpanded("h1", true);
    const { el } = mount(s);
    expect(hostRowOf(el).querySelector(".st")).toBeNull();
    expect(statePill(el)!.textContent).toBe("Online");
    expect(el.querySelectorAll(".row-session .st-waiting")).toHaveLength(2);
  });
});

describe("mountSidebar: the waiting lane (grid spec 2026-10-19 §7)", () => {
  const NOW = new Date("2026-10-19T12:00:00Z").getTime();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A connected host whose sessions are waiting; `ago` in ms per name. */
  function waiting(ago: Record<string, number>, reason: string | null = null) {
    const names = Object.keys(ago);
    const s = new AppState();
    s.upsertHost(host("h1", [...names, "idle"]));
    s.setSessionRecords("h1", names.map((name) => ({ name, status: "waiting", statusReason: reason })), Date.now());
    const since = new Map(
      s.hosts[0].sessions.filter((row) => row.name in ago).map((row) => [waitingKey(row), NOW - ago[row.name]]),
    );
    const h = { ...handlers(), waitingSince: (key: string) => since.get(key) };
    const { el } = mount(s, h);
    return { s, el, h, since };
  }

  it("ignores a delayed waiting row click after replacing the host", () => {
    const { s, el, h } = waiting({ a: 1000 });
    const old = el.querySelector<HTMLButtonElement>(".row-lane")!;
    s.upsertHost({ ...host("h1"), hostname: "other.example" });
    s.setSessionRecords("h1", [{ name: "a", status: "waiting" }], NOW);

    old.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    expect(h.onOpenSession).not.toHaveBeenCalled();
    el.querySelector<HTMLButtonElement>(".row-lane")!.click();
    expect(h.onOpenSession).toHaveBeenCalledTimes(1);
  });

  it("leaves focus with the terminal when a waiting row closes a menu", () => {
    const { el, h } = waiting({ a: 1000 });
    const terminal = document.createElement("input");
    document.body.appendChild(terminal);
    h.onOpenSession.mockImplementation(() => terminal.focus());
    moreButton(el, "h1").click();
    expect(el.querySelector('[role="menu"]')).not.toBeNull();

    el.querySelector<HTMLButtonElement>(".row-lane")!.click();
    expect(el.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(terminal);
  });

  function laneNames(el: HTMLElement): string[] {
    return Array.from(el.querySelectorAll<HTMLElement>(".row-lane .row-label")).map((label) => label.textContent ?? "");
  }

  function laneTimes(el: HTMLElement): string[] {
    return Array.from(el.querySelectorAll<HTMLElement>(".row-lane .row-lane-time")).map((time) => time.textContent ?? "");
  }

  // Status display spec 2026-11-14 §4: the head says who is waiting for whom
  // and carries the count as a badge of its own.
  it("is there only while a session waits, at the very top; the head names the count and Ctrl+Shift+A", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    const { el } = mount(s);
    expect(el.querySelector(".sb-lane")).toBeNull();
    s.setSessionRecords("h1", [{ name: "a", status: "waiting" }], Date.now());
    expect(el.querySelector(".sb-list")!.firstElementChild?.classList.contains("sb-lane")).toBe(true);
    const head = el.querySelector<HTMLElement>(".sb-lane-head")!;
    expect(Array.from(head.children).map((child) => child.className || child.tagName.toLowerCase())).toEqual([
      "icon-box icon-box--sm",
      "sb-lane-title",
      "sb-lane-count",
      "sb-lane-next",
    ]);
    expect(head.querySelector(".icon-box .ag.ag-waiting")).not.toBeNull();
    expect(el.querySelector(".sb-lane-title")?.textContent).toBe("Waiting for you");
    expect(el.querySelector(".sb-lane-count")?.textContent).toBe("1");
    expect(head.querySelector(".sb-lane-next")?.textContent).toBe("Next");
    expect(head.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+A");
    expect(head.title).toBe("Jump to the next waiting session (Ctrl+Shift+A)");

    s.setSessionRecords("h1", [{ name: "a", status: "waiting" }, { name: "b", status: "waiting" }], Date.now());
    expect(el.querySelector(".sb-lane-count")?.textContent).toBe("2");
  });

  it("distinguishes waiting sessions with the same name by visible host and reason", () => {
    const { s, el } = waiting({ a: 0 }, "permission prompt");
    s.upsertHost(host("h2", ["a"]));
    s.setSessionRecords("h2", [{ name: "a", status: "waiting", statusReason: "dialog open" }], Date.now());
    const rows = Array.from(el.querySelectorAll(".row-lane"));
    expect(rows.map((row) => row.querySelector(".row-lane-host")?.textContent)).toEqual(["h1", "h2"]);
    expect(rows.map((row) => row.querySelector(".row-lane-reason")?.textContent)).toEqual(["Needs approval", "Dialog open"]);
    expect(rows[1].querySelector(".ag-waiting")).toBeNull();
    expect(rows[1].getAttribute("title")).toContain("dialog open");
    s.openSession("h2", "a");
    const currentHost = () => el.querySelector<HTMLElement>('.row-lane[aria-current="true"]')?.dataset.ownerHostId;
    expect(currentHost()).toBe("h2");
    s.openSession("h1", "a");
    expect(currentHost()).toBe("h1");
  });

  it("puts the oldest at the top, with waiting times now, 12m and 2h, updated every minute", () => {
    const { el } = waiting({ a: 30_000, b: 2 * 3_600_000 + 5_000, c: 12 * 60_000 });
    expect(laneNames(el)).toEqual(["b", "c", "a"]);
    expect(laneTimes(el)).toEqual(["2h", "12m", "now"]);
    vi.advanceTimersByTime(60_000);
    expect(laneTimes(el)).toEqual(["2h", "13m", "1m"]);
  });

  it("keeps a numeric suffix outside the part that truncates in both lists", () => {
    const name = "international-payments-staging-worker-12";
    const { el } = waiting({ [name]: 0 });
    for (const selector of [".row-lane", ".row-session"]) {
      const label = el.querySelector(`${selector} .row-label`)!;
      expect(label.textContent).toBe(name);
      expect(label.querySelector(".row-name-stem")?.textContent).toBe("international-payments-staging-worker");
      expect(label.lastChild?.textContent).toBe("-12");
    }
  });

  it.each([
    ["action required (Codex title)", "Action required"],
    ["question open (Grok title)", "Question open"],
    ["approval required (Grok title)", "Needs approval"],
    ["permission prompt", "Needs approval"],
    ["input needed", "Needs input"],
    ["dialog open", "Dialog open"],
    ["sandbox request", "Sandbox request"],
    ["worker request", "Worker request"],
    ["goal proposal", "Proposed goal"],
    ["another request", "another request"],
  ])("labels %s in the second line and keeps the original tooltip", (reason, label) => {
    const { el } = waiting({ a: 0 }, reason);
    expect(el.querySelector(".row-lane .row-lane-reason")?.textContent).toBe(label);
    expect(el.querySelector(".row-lane")?.getAttribute("title")).toContain(reason);
  });

  it("shows three rows and expands to the total named on the button", () => {
    const { el } = waiting({ a: 7, b: 6, c: 5, d: 4, e: 3, f: 2, g: 1 });
    expect(laneNames(el)).toEqual(["a", "b", "c"]);
    const more = el.querySelector<HTMLButtonElement>(".row-lane-more")!;
    expect([more.textContent, more.getAttribute("aria-expanded")]).toEqual(["Show all 7", "false"]);
    more.click();
    expect(laneNames(el)).toHaveLength(7);
    expect(el.querySelector(".row-lane-more")?.textContent).toBe("Show fewer");
    expect(el.querySelector(".row-lane-more")?.getAttribute("aria-expanded")).toBe("true");
  });

  it("starts compact again once the queue has dropped to three", () => {
    const { s, el } = waiting({ a: 4, b: 3, c: 2, d: 1 });
    el.querySelector<HTMLButtonElement>(".row-lane-more")!.click();
    const update = (names: string[]) =>
      s.setSessionRecords("h1", names.map((name) => ({ name, status: "waiting" })), Date.now());
    update(["a", "b", "c"]);
    expect(el.querySelector(".row-lane-more")).toBeNull();
    update(["a", "b", "c", "d"]);
    expect(el.querySelector(".row-lane-more")?.getAttribute("aria-expanded")).toBe("false");
    expect(laneNames(el)).toEqual(["a", "b", "c"]);
  });

  it("a click opens, Ctrl+click replaces; the lane opens nothing by itself", () => {
    const { s, el, h } = waiting({ a: 0 });
    expect(s.tiles).toEqual([]);
    expect(h.onOpenSession).not.toHaveBeenCalled();
    const row = el.querySelector<HTMLElement>(".row-lane")!;
    row.click();
    expect(h.onOpenSession).toHaveBeenLastCalledWith("h1", "a", { replace: false });
    el.querySelector<HTMLElement>(".row-lane")!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }),
    );
    expect(h.onOpenSession).toHaveBeenLastCalledWith("h1", "a", { replace: true });
  });

  // With the focus in the lane and the pointer outside it, the lane sorts
  // again as soon as the focus leaves it, so a press on another row sorts it
  // in the middle of the press. If the pressed row left the document,
  // Chromium would send no click, and every first click would be lost
  // (measured, see sidebar spec 2026-11-14 §2.2).
  it("when a press on a host row takes the focus out of the lane, that row stays until after the click", () => {
    const { s, el, h, since } = waiting({ a: 20_000, b: 10_000 });
    const laneRow = el.querySelector<HTMLElement>(".row-lane")!;
    laneRow.focus();
    expect(laneNames(el)).toEqual(["a", "b"]);
    // Change the order that a sort on leaving the lane would produce.
    since.set(waitingKey(s.hosts[0].sessions[1]), NOW - 90_000);

    const hostRow = el.querySelector<HTMLElement>('.row-host[data-host-id="h1"]')!;
    hostRow.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    hostRow.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    hostRow.focus();
    expect(hostRow.isConnected).toBe(true);
    expect(laneNames(el)).toEqual(["a", "b"]);

    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0 }));
    vi.advanceTimersByTime(0);
    expect(laneNames(el)).toEqual(["b", "a"]);
    expect(h.onOpenSession).not.toHaveBeenCalled();
  });

  it("an open session shows its tile number", () => {
    const { s, el } = waiting({ a: 0, b: 0 });
    s.openSession("h1", "b");
    const row = Array.from(el.querySelectorAll<HTMLElement>(".row-lane")).find(
      (candidate) => candidate.querySelector(".row-label")?.textContent === "b",
    )!;
    expect(row.querySelector(".tile-number.tile-number--focused")?.textContent).toBe("1");
  });

  it("keeps the order while the pointer is in the lane, and sorts again afterwards", () => {
    const { s, el, since } = waiting({ a: 20_000, b: 10_000 });
    expect(laneNames(el)).toEqual(["a", "b"]);
    el.querySelector<HTMLElement>(".row-lane")!.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    since.set(waitingKey(s.hosts[0].sessions[1]), NOW - 90_000);
    s.setHostExpanded("h1", false);
    expect(laneNames(el)).toEqual(["a", "b"]);
    el.querySelector<HTMLElement>(".sb-list")!.dispatchEvent(new PointerEvent("pointerleave"));
    expect(laneNames(el)).toEqual(["b", "a"]);
  });

  it("without a focused tile, the first host row has the tab stop and is the active host, not the lane", () => {
    const { el } = waiting({ a: 0 });
    expect(el.querySelector<HTMLElement>(".row-lane")!.dataset.ownerHostId).toBe("h1");
    // The roving tab stop is on the first host row, not on the first row of
    // the lane.
    expect(el.querySelector<HTMLElement>(".row-host")!.tabIndex).toBe(0);
    expect(el.querySelector<HTMLElement>(".row-lane")!.tabIndex).toBe(-1);
    expect(handles[handles.length - 1].activeHostId()).toBe("h1");
  });

  // --- Beyond the spec: cases the tests above leave open ---

  function rowOf(el: HTMLElement, name: string): HTMLElement {
    return Array.from(el.querySelectorAll<HTMLElement>(".row-lane")).find(
      (candidate) => candidate.querySelector(".row-label")?.textContent === name,
    )!;
  }

  function press(key: string): void {
    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  }

  it("without waitingSince every waiting session counts as now, in the order of the sidebar", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    s.setSessionRecords("h1", [{ name: "a", status: "waiting" }, { name: "b", status: "waiting" }], Date.now());
    const { el } = mount(s);
    expect(laneNames(el)).toEqual(["a", "b"]);
    expect(laneTimes(el)).toEqual(["now", "now"]);
  });

  it("shows only sessions that wait now: a stale status is not in the lane", () => {
    const { s, el } = waiting({ a: 0 });
    expect(laneNames(el)).toEqual(["a"]);
    s.markStatusStale("h1");
    expect(el.querySelector(".sb-lane")).toBeNull();
  });

  it("keeps the order and the focus on its row while the focus is in the lane, and sorts again afterwards", () => {
    const { s, el, since } = waiting({ a: 20_000, b: 10_000 });
    rowOf(el, "b").focus();
    since.set(waitingKey(s.hosts[0].sessions[1]), NOW - 90_000);
    s.setHostExpanded("h1", false);
    expect(laneNames(el)).toEqual(["a", "b"]);
    // The sidebar rebuilt the row and brought the focus back.
    expect(document.activeElement).toBe(rowOf(el, "b"));
    (document.activeElement as HTMLElement).blur();
    vi.advanceTimersByTime(1);
    expect(laneNames(el)).toEqual(["b", "a"]);
  });

  it("Show fewer collapses the lane to three rows and the focus stays on the button", () => {
    const { el } = waiting({ a: 7, b: 6, c: 5, d: 4, e: 3, f: 2, g: 1 });
    el.querySelector<HTMLButtonElement>(".row-lane-more")!.focus();
    el.querySelector<HTMLButtonElement>(".row-lane-more")!.click();
    expect(laneNames(el)).toHaveLength(7);
    expect((document.activeElement as HTMLElement).dataset.focusKey).toBe("lane:more:toggle");
    el.querySelector<HTMLButtonElement>(".row-lane-more")!.click();
    expect(laneNames(el)).toEqual(["a", "b", "c"]);
    expect(el.querySelector(".row-lane-more")?.textContent).toBe("Show all 7");
    expect((document.activeElement as HTMLElement).dataset.focusKey).toBe("lane:more:toggle");
  });

  it("the arrow keys move from the lane into the host list and back", () => {
    const { el } = waiting({ a: 20_000, b: 10_000 });
    const rows = Array.from(el.querySelectorAll<HTMLElement>(".sb-list .ab-row"));
    expect(rows.slice(0, 2).map((row) => row.classList.contains("row-lane"))).toEqual([true, true]);
    expect(rows[2].classList.contains("row-host")).toBe(true);
    // By the focus key, not by the element: when the focus leaves the lane,
    // the lane sorts again and the sidebar rebuilds the rows.
    const focused = () => (document.activeElement as HTMLElement).dataset.focusKey;
    rows[0].focus();
    press("ArrowDown");
    expect(focused()).toBe("lane:h1/b:row");
    press("ArrowDown");
    expect(focused()).toBe("host:h1:row");
    press("ArrowUp");
    expect(focused()).toBe("lane:h1/b:row");
    press("Home");
    expect(focused()).toBe("lane:h1/a:row");
  });

  it("with the focus on a row of the lane, the toolbar's tab stop belongs to the host of that row", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["x"]));
    s.upsertHost(host("h2", ["a"]));
    s.setSessionRecords("h2", [{ name: "a", status: "waiting" }], Date.now());
    const { el } = mount(s);
    const handle = handles[handles.length - 1];
    const barStops = (hostId: string) =>
      Array.from(
        el.querySelector<HTMLElement>(`[data-host-id="${hostId}"]`)!.parentElement!.querySelectorAll<HTMLElement>(
          ".host-actions button",
        ),
      ).filter((button) => button.tabIndex === 0);
    // Without focus in the list, the first host is the active one.
    expect(handle.activeHostId()).toBe("h1");
    el.querySelector<HTMLElement>(".row-lane")!.focus();
    expect(handle.activeHostId()).toBe("h2");
    expect(barStops("h2")).toHaveLength(1);
    expect(barStops("h1")).toHaveLength(0);
  });

  it("runs the minute timer only while a session waits, and stops it on dispose", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el } = mount(s);
    expect(vi.getTimerCount()).toBe(0);
    s.setSessionRecords("h1", [{ name: "a", status: "waiting" }], Date.now());
    expect(vi.getTimerCount()).toBe(1);
    s.setSessionRecords("h1", [{ name: "a", status: "busy" }], Date.now());
    expect(el.querySelector(".sb-lane")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    s.setSessionRecords("h1", [{ name: "a", status: "waiting" }], Date.now());
    expect(vi.getTimerCount()).toBe(1);
    handles.pop()!.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("when the session of the focused row stops waiting, its host row takes the focus, and the order is no longer kept", () => {
    const { s, el, since } = waiting({ a: 20_000, b: 10_000, c: 5_000 });
    rowOf(el, "b").focus();
    // b stops waiting, and c has waited longest of all. The sidebar does not
    // find b's row again, and the focus goes to b's host row instead of to
    // <body>.
    since.set(waitingKey(s.hosts[0].sessions[2]), NOW - 90_000);
    s.setSessionRecords(
      "h1",
      [{ name: "a", status: "waiting" }, { name: "b", status: "busy" }, { name: "c", status: "waiting" }],
      Date.now(),
    );
    expect((document.activeElement as HTMLElement).dataset.focusKey).toBe("host:h1:row");
    // The focus has left the lane, so the lane sorts again at once.
    expect(laneNames(el)).toEqual(["c", "a"]);
    vi.advanceTimersByTime(1);
    expect(laneNames(el)).toEqual(["c", "a"]);
    expect((document.activeElement as HTMLElement).dataset.focusKey).toBe("host:h1:row");
  });

  it("if Show all disappears while it has the focus, the host row takes the focus", () => {
    const { s, el } = waiting({ a: 4, b: 3, c: 2, d: 1 });
    el.querySelector<HTMLButtonElement>(".row-lane-more")!.focus();
    s.setSessionRecords(
      "h1",
      [...["a", "b", "c"].map((name) => ({ name, status: "waiting" })), { name: "d", status: "busy" }],
      Date.now(),
    );
    expect(el.querySelector(".row-lane-more")).toBeNull();
    expect((document.activeElement as HTMLElement).dataset.focusKey).toBe("host:h1:row");
  });

  it("if the lane empties while the focus is in it, the host row of the focused row takes the focus", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["x"]));
    s.upsertHost(host("h2", ["a"]));
    s.setSessionRecords("h2", [{ name: "a", status: "waiting" }], Date.now());
    const { el } = mount(s);
    rowOf(el, "a").focus();
    s.setSessionRecords("h2", [{ name: "a", status: "busy" }], Date.now());
    expect(el.querySelector(".sb-lane")).toBeNull();
    expect((document.activeElement as HTMLElement).dataset.focusKey).toBe("host:h2:row");
  });

  it("the lane is a named group; the row's tooltip says what click and Ctrl+click do (grid spec 2026-10-19 §5.2)", () => {
    const { s, el } = waiting({ a: 0, b: 0 });
    const lane = el.querySelector(".sb-lane > .sb-lane-group")!;
    expect([lane.getAttribute("role"), lane.getAttribute("aria-label")]).toEqual(["group", "Waiting sessions"]);
    expect(rowOf(el, "a").title).toBe("a on h1\nClick: open as a new terminal · Ctrl+click: replace the focused terminal");
    s.openSession("h1", "b");
    expect(rowOf(el, "b").title).toBe("b on h1\nClick: show its terminal");
  });

  it("includes the host in the accessible text even without a reason", () => {
    const { el } = waiting({ a: 0 });
    expect(rowOf(el, "a").querySelector(".row-lane-host")?.textContent).toBe("h1");
  });

  // Spec 2026-12-22 §3.
  describe("the finished sessions", () => {
    /** One host; `waits` and `done` map names to the time since when. */
    function both(waits: Record<string, number>, done: Record<string, number>, working: string[] = []) {
      const s = new AppState();
      const names = [...Object.keys(waits), ...Object.keys(done), ...working];
      s.upsertHost(host("h1", names));
      const show = (waitingNow: string[]) =>
        s.setSessionRecords(
          "h1",
          names.map((name) => ({
            name,
            status: waitingNow.includes(name) ? "waiting" : name in done ? "idle" : "busy",
            statusReason: "some reason",
          })),
          Date.now(),
        );
      show(Object.keys(waits));
      const times = new Map(
        s.hosts[0].sessions.map((row) => [waitingKey(row), NOW - (waits[row.name] ?? done[row.name])]),
      );
      const isDone = (key: string) => [...Object.keys(done)].some((name) => key.startsWith(`h1/${name}`));
      const h = {
        ...handlers(),
        waitingSince: (key: string) => times.get(key),
        finishedSince: (key: string) => (isDone(key) ? times.get(key) : undefined),
        onClearFinished: vi.fn(() => {
          times.clear();
          s.refresh();
        }),
      };
      const { el } = mount(s, h);
      const groups = () =>
        Array.from(el.querySelectorAll<HTMLElement>(".sb-lane > .sb-lane-group")).map((group) => ({
          label: group.getAttribute("aria-label"),
          title: group.querySelector(".sb-lane-title")?.textContent,
          count: group.querySelector(".sb-lane-count")?.textContent,
          rows: Array.from(group.querySelectorAll(".row-label")).map((label) => label.textContent),
          more: group.querySelector(".row-lane-more")?.textContent ?? null,
        }));
      return { s, el, h, groups, show };
    }

    it("stand below the waiting ones, newest first, in rows without a reason", () => {
      const { el, groups } = both({ w: 60_000 }, { a: 9 * 60_000, b: 2 * 60_000 });
      expect(groups()).toEqual([
        { label: "Waiting sessions", title: "Waiting for you", count: "1", rows: ["w"], more: null },
        { label: "Finished sessions", title: "Finished", count: "2", rows: ["b", "a"], more: null },
      ]);
      expect(laneTimes(el)).toEqual(["1m", "2m", "9m"]);
      const row = rowOf(el, "b");
      expect(row.querySelector(".row-lane-reason")).toBeNull();
      expect(row.title).toMatch(/^b on h1\nIdle, first seen \d{1,2}:\d\d.*\nClick: open/);
    });

    it("share the three rows, and the waiting ones take theirs first", () => {
      const { el, groups } = both({ w: 2 }, { a: 1, b: 2, c: 3, d: 4 });
      expect(groups()[1]).toMatchObject({ count: "4", rows: ["a", "b"], more: "Show all 4" });
      el.querySelector<HTMLButtonElement>("[data-focus-key='lane:more:finished']")!.click();
      expect(groups()[0].rows).toHaveLength(1);
      expect(groups()[1]).toMatchObject({ rows: ["a", "b", "c", "d"], more: "Show fewer" });
    });

    it("keeps both groups expandable even when only waiting sessions fit", () => {
      const { groups } = both({ u: 1, v: 2, w: 3, x: 4, y: 5, z: 6 }, { a: 1, b: 2 });
      expect(groups()[0]).toMatchObject({ count: "6", more: "Show all 6" });
      expect(groups()[1]).toMatchObject({ count: "2", rows: [], more: "Show all 2" });
    });

    it("alone, their head has no tint, no diamond and no shortcut", () => {
      const { el, groups } = both({}, { a: 0 });
      expect(groups().map(({ title }) => title)).toEqual(["Finished"]);
      const head = el.querySelector<HTMLElement>(".sb-lane-head")!;
      expect(head.classList.contains("sb-lane-head--finished")).toBe(true);
      expect(head.querySelector(".ag, kbd")).toBeNull();
    });

    it("a click opens the session; the pill in the tree still says Idle", () => {
      const { el, h } = both({}, { a: 0 });
      rowOf(el, "a").click();
      expect(h.onOpenSession).toHaveBeenCalledExactlyOnceWith("h1", "a", { replace: false });
      expect(el.querySelector(".row-session .st-word")?.textContent).toBe("Idle");
    });

    it("Clear empties the group; it is reached with the arrow keys, and its host row then takes the focus", () => {
      const { el, h } = both({ w: 0 }, { a: 0 });
      rowOf(el, "w").focus();
      press("ArrowDown");
      expect(document.activeElement?.textContent).toBe("Clear");
      (document.activeElement as HTMLElement).click();
      expect(h.onClearFinished).toHaveBeenCalledOnce();
      expect(el.querySelectorAll(".sb-lane-group")).toHaveLength(1);
      expect((document.activeElement as HTMLElement).dataset.focusKey).toBe("host:h1:row");
    });

    it("retains a focused finished row until focus leaves the lane", () => {
      const { el, groups, show } = both({ w: 1 }, { a: 1, b: 2 }, ["x"]);
      rowOf(el, "b").focus();
      show(["w", "x"]);
      expect(groups()[0]).toMatchObject({ count: "2", rows: ["w", "x"] });
      expect(groups()[1]).toMatchObject({ rows: ["a", "b"], more: null });
      expect(document.activeElement).toBe(rowOf(el, "b"));

      el.querySelector<HTMLElement>("[data-focus-key='host:h1:row']")!.focus();
      expect(groups()[1]).toMatchObject({ rows: ["a"], more: "Show all 2" });
    });

    it("run the minute timer as well", () => {
      const { el, h } = both({}, { a: 30_000 });
      expect(laneTimes(el)).toEqual(["now"]);
      vi.advanceTimersByTime(60_000);
      expect(laneTimes(el)).toEqual(["1m"]);
      h.onClearFinished();
      expect(el.querySelector(".sb-lane")).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe("mountSidebar: Reload sessions in the host menu", () => {
  function reloadButton(el: HTMLElement, hostId: string): HTMLButtonElement {
    const more = moreButton(el, hostId);
    if (more.getAttribute("aria-expanded") !== "true") more.click();
    return Array.from(el.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
      (b) => b.textContent === "Reload sessions",
    )!;
  }

  it("closes a live menu on disconnect and invalidates a delayed click", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el, h } = mount(s);
    const reload = reloadButton(el, "h1");
    expect(document.activeElement).toBe(reload);
    s.setHostState("h1", "disconnected");
    expect(el.querySelector(".sb-menu")).toBeNull();
    expect(document.activeElement).toBe(moreButton(el, "h1"));
    reload.click();
    expect(h.onReloadSessions).not.toHaveBeenCalled();
  });

  it("calls onReloadSessions for its own host, not the first one", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.upsertHost(host("h2"));
    const { el, h } = mount(s);
    reloadButton(el, "h2").click();
    expect(h.onReloadSessions).toHaveBeenCalledExactlyOnceWith("h2");
  });

  it("keeps the focus across a redraw", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el } = mount(s);
    reloadButton(el, "h1").focus();
    s.setSessions("h1", ["a", "b"]); // rebuilds the toolbar
    expect(document.activeElement).toBe(reloadButton(el, "h1"));
  });

  it.each(["disconnected", "connecting", "failed"] as const)("is absent on a host in the state %s", (hostState) => {
    const s = new AppState();
    s.upsertHost({ ...host("h1"), state: hostState, error: hostState === "failed" ? "boom" : null });
    const { el, h } = mount(s);
    expect(reloadButton(el, "h1")).toBeUndefined();
    expect(h.onReloadSessions).not.toHaveBeenCalled();

    s.setHostState("h1", "connected");
    expect(reloadButton(el, "h1").hasAttribute("aria-disabled")).toBe(false);
  });

  it.each(["degraded", "reconnecting", "authentication_required"] as const)(
    "is disabled while the control connection is %s", (control) => {
      const s = new AppState();
      s.upsertHost(host("h1"));
      s.setControlState("h1", { generation: 1, state: control, message: null });
      const { el, h } = mount(s);
      const button = reloadButton(el, "h1");
      expect(button.getAttribute("aria-disabled")).toBe("true");
      button.click();
      expect(h.onReloadSessions).not.toHaveBeenCalled();

      s.setControlState("h1", { generation: 2, state: "ready", message: null });
      expect(reloadButton(el, "h1").hasAttribute("aria-disabled")).toBe(false);
    },
  );

  it("is disabled during the self-repair of the control connection", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setControlState("h1", { generation: 1, state: "degraded", message: null });
    s.setControlSelfRepairing("h1", true);
    const { el } = mount(s);
    expect(el.querySelector(".control-quiet")).not.toBeNull();
    expect(reloadButton(el, "h1").getAttribute("aria-disabled")).toBe("true");
  });
});

describe("mountSidebar and the host menu", () => {
  function menu(): HTMLElement | null {
    return document.querySelector('[role="menu"]');
  }

  function items(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
  }

  it("keeps the toolbar to a primary command and a menu", () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1"), state: "disconnected" });
    const { el } = mount(s);
    const actions = el.querySelector(".host-actions") as HTMLElement;
    const labels = Array.from(actions.querySelectorAll("button")).map(
      (b) => b.getAttribute("aria-label") ?? b.textContent,
    );
    expect(labels).toEqual(["Connect", "More actions"]);
  });

  it("has no menu in the DOM while it is closed", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    mount(s);
    // Checked for ABSENCE, not for `hidden` or a CSS class: `focusableElements`
    // (dialog.ts) skips only elements that are `hidden`, `inert` or disabled,
    // so it would still count the items of a menu hidden by CSS, and an item
    // with `tabindex="0"` would be one more tab stop.
    expect(menu()).toBeNull();
  });

  it("opens on a click on ⋯ and stays open", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    moreButton(el, "h1").click();
    // The opening click bubbles up to the document, and the listener for a
    // click outside is already registered there by then (it is registered
    // synchronously, checked). Only the `.host-menu-btn` half of the guard in
    // `onDocumentPointerDown` keeps the menu open all the same.
    expect(menu()).not.toBeNull();
    expect(items().map((i) => i.textContent)).toEqual(["Reload sessions", "Edit…", "Disconnect", "Remove…"]);
  });

  it("attaches the menu to the sidebar, not to the list", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    moreButton(el, "h1").click();
    const list = el.querySelector(".sb-list") as HTMLElement;
    // Only so does it survive the redraw: `render()` replaces only the
    // children of `.sb-list`.
    expect(list.contains(menu())).toBe(false);
    expect(menu()!.parentElement).toBe(el.querySelector(".sidebar"));
  });

  it("survives the sidebar's redraw", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el } = mount(s);
    moreButton(el, "h1").click();
    s.setSessions("h1", ["a", "b"]); // a synchronous redraw
    expect(menu()).not.toBeNull();
    expect(items()).toHaveLength(4);
  });

  it("sets aria-expanded and has an accessible name", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    const btn = moreButton(el, "h1");
    expect(btn.getAttribute("aria-label")).toBe("More actions");
    expect(btn.getAttribute("aria-haspopup")).toBe("menu");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(btn.querySelector("[aria-hidden='true']")?.textContent).toBe("⋯");
    btn.click();
    expect(btn.getAttribute("aria-expanded")).toBe("true");
  });

  it("sets aria-expanded again after a redraw", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    moreButton(el, "h1").click();
    s.setSessions("h1", ["a"]); // rebuilds the button
    // Query AGAIN: a reference kept from before the redraw points to a
    // removed node, which would carry the attribute anyway.
    expect(moreButton(el, "h1").getAttribute("aria-expanded")).toBe("true");
  });

  it("reports the right host for a menu item, not the first one", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.upsertHost(host("h2"));
    const { el, h } = mount(s);
    moreButton(el, "h2").click();
    items().find((i) => i.textContent === "Edit…")!.click();
    expect(h.onEditHost).toHaveBeenCalledWith("h2");
    expect(h.onEditHost).not.toHaveBeenCalledWith("h1");
  });

  it("closes and gives the focus back BEFORE the item acts", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const h = handlers();
    let menuAtCall: Element | null = null;
    let activeAtCall: Element | null = null;
    h.onEditHost = vi.fn(() => {
      menuAtCall = menu();
      activeAtCall = document.activeElement;
    });
    const { el } = mount(s, h);
    const btn = moreButton(el, "h1");
    btn.click();
    items().find((i) => i.textContent === "Edit…")!.click();
    // When it opens, `openDialog` keeps `document.activeElement` as the place
    // to return to (`views/dialog.ts`). If the item acted BEFORE the focus
    // went back, the dialog would keep a menu item that is gone by then.
    expect(menuAtCall).toBeNull();
    expect(activeAtCall).toBe(btn);
  });

  it("closes on Escape and focuses the ⋯ button", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    const btn = moreButton(el, "h1");
    btn.click();
    items()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(btn);
  });

  it("does NOT let Escape through to the document", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    const spy = vi.fn();
    document.addEventListener("keydown", spy);
    moreButton(el, "h1").click();
    items()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    document.removeEventListener("keydown", spy);
    // The menu's Escape is for the menu alone. The listener on the document
    // that restores a maximized tile (`onMaximizedEscapeKeydown` in
    // keyboard.ts) already skips an Escape whose default is prevented;
    // `stopPropagation()` keeps it from every other listener there as well.
    expect(spy).not.toHaveBeenCalled();
  });

  it("gives the focus to the NEW ⋯ button also after a redraw", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    moreButton(el, "h1").click();
    s.setSessions("h1", ["a"]); // rebuilds the button
    items()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    // A kept element reference would point to a removed node here; `.focus()`
    // on it does nothing, and the focus would land on <body>.
    expect(document.activeElement).toBe(moreButton(el, "h1"));
  });

  it("closes on a click outside", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    moreButton(el, "h1").click();
    outside.click();
    expect(menu()).toBeNull();
  });

  // A right or middle click produces no `click`, so the listener on `click`
  // never sees it. A right click into the terminal would otherwise leave this
  // menu open next to the terminal's menu (`terminal.ts` keeps the right
  // button away from `auxclick` too). The terminal stops the button at its
  // element in the capture phase, so the host menu has to see it before that.
  it.each([1, 2])("closes on a mouse press with button %i outside, even when an ancestor stops the propagation", (button) => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    const terminalLike = document.createElement("div");
    terminalLike.addEventListener("mousedown", (e) => e.stopPropagation(), true);
    const inner = document.createElement("div");
    terminalLike.appendChild(inner);
    document.body.appendChild(terminalLike);
    moreButton(el, "h1").click();
    expect(menu()).not.toBeNull();

    inner.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button }));

    expect(menu()).toBeNull();
  });

  it("does NOT close on a right click in the menu or on the ⋯ button", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    const btn = moreButton(el, "h1");
    btn.click();

    items()[0].dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));
    btn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));

    expect(menu()).not.toBeNull();
  });

  it("closes on a press of the left button only at its click", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    moreButton(el, "h1").click();

    // The left button produces a `click`; its path (with the focus going back
    // to the ⋯ button) stays the only one.
    outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(menu()).not.toBeNull();
    outside.click();
    expect(menu()).toBeNull();
  });

  it("does NOT close on a click in the menu next to an item", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    moreButton(el, "h1").click();
    menu()!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(menu()).not.toBeNull();
  });

  it("closes when the list scrolls", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    moreButton(el, "h1").click();
    const list = el.querySelector(".sb-list") as HTMLElement;
    // WITHOUT `bubbles`: `scroll` does not bubble. A bubbling synthetic event
    // would also pass with a listener on the window; this one reaches only
    // listeners on exactly this element.
    list.dispatchEvent(new Event("scroll"));
    expect(menu()).toBeNull();
  });

  it("closes when the window is resized", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    moreButton(el, "h1").click();
    window.dispatchEvent(new Event("resize"));
    expect(menu()).toBeNull();
  });

  it("closes when the host disappears, and focuses nothing", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.upsertHost(host("h2"));
    const { el } = mount(s);
    moreButton(el, "h2").click();
    s.removeHost("h2");
    expect(menu()).toBeNull();
    // No guessed neighbour: the same rule as in the focus restore, which
    // focuses NOTHING for the same reason.
    expect(el.contains(document.activeElement)).toBe(false);
  });

  it("closes on Tab without swallowing it", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    moreButton(el, "h1").click();
    const ev = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    items()[0].dispatchEvent(ev);
    expect(menu()).toBeNull();
    // jsdom does not move the focus on Tab, so it cannot be checked here that
    // Tab moves on. `defaultPrevented` is the one visible difference from a
    // version that would trap it in a real browser.
    expect(ev.defaultPrevented).toBe(false);
  });

  it("opens by keyboard with the focus on the first or the last item", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    const btn = moreButton(el, "h1");
    btn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(items()[0]);
    items()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    btn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(items()[items().length - 1]);
  });

  it("moves through the items with the arrow keys, wrapping around", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    moreButton(el, "h1").click();
    const press = (key: string) =>
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    press("End");
    expect(document.activeElement).toBe(items()[items().length - 1]);
    press("ArrowDown");
    expect(document.activeElement).toBe(items()[0]);
    press("ArrowUp");
    expect(document.activeElement).toBe(items()[items().length - 1]);
    press("Home");
    expect(document.activeElement).toBe(items()[0]);
    press("ArrowDown");
    expect(document.activeElement).toBe(items()[1]);
    // Exactly ONE item is a tab stop.
    expect(items().filter((i) => i.tabIndex === 0)).toHaveLength(1);
  });

  it("removes all FOUR listeners on document, window and list on dispose()", () => {
    // ON `EventTarget.prototype`, NOT on `document`: `vi.spyOn(document, …)`
    // puts an OWN property on the `document` object, and
    // `window.addEventListener` and `list.addEventListener` resolve through
    // their own prototypes, so they would never be recorded. The loop below
    // would then run empty for `resize` and `scroll`, of all things the two
    // that survive `el.replaceChildren()`.
    //
    // And ON `window` AS WELL, because the prototype alone is not enough:
    // `window` here is no jsdom `Window` but Node's `globalThis`, to which
    // Vitest copies the properties of the jsdom window when it sets up the
    // environment. So `addEventListener` is an OWN property of the global
    // object, and the call does not go through `EventTarget.prototype`.
    // Checked in this very environment: `window === globalThis` is `true`,
    // `Object.getOwnPropertyNames(window).includes("addEventListener")` is
    // `true`, and the prototype of `window` does NOT have the name. (In plain
    // jsdom `window` is a `Window` instance, and the method would come from
    // the prototype.) Without this second mock `resize` would be missing, the
    // listener that outlives a disposed sidebar longest.
    //
    // Each mock passes on to ITS own original, not to the prototype's:
    // jsdom's `window` method is not the same function, and
    // `EventTarget.prototype.removeEventListener.call(window, …)` throws
    // ("called on an object that is not a valid instance of EventTarget").
    type Rec = { target: EventTarget; type: string; fn: unknown; capture: boolean };
    type Listen = (type: string, fn: unknown, opts?: unknown) => void;
    const added: Rec[] = [];
    const removed: Rec[] = [];
    // The capture flag is part of a registration's key: a removal without it
    // would miss a capture listener and leave it in place.
    const captureOf = (opts: unknown): boolean =>
      typeof opts === "boolean" ? opts : Boolean((opts as { capture?: boolean } | undefined)?.capture);
    function passThrough(into: Rec[], real: Listen): Listen {
      return function (this: EventTarget, type: string, fn: unknown, opts?: unknown): void {
        into.push({ target: this, type, fn, capture: captureOf(opts) });
        // PASSED ON, not swallowed: otherwise no real listener would ever be
        // registered, and the removal in `closeMenu` would run against
        // nothing.
        real.call(this, type, fn, opts);
      };
    }
    const realProtoAdd = EventTarget.prototype.addEventListener as unknown as Listen;
    const realProtoRemove = EventTarget.prototype.removeEventListener as unknown as Listen;
    const realWindowAdd = window.addEventListener as unknown as Listen;
    const realWindowRemove = window.removeEventListener as unknown as Listen;

    const s = new AppState();
    s.upsertHost(host("h1"));
    const el = document.createElement("div");
    document.body.appendChild(el);
    const handle = mountSidebar(el, s, handlers());
    const list = el.querySelector(".sb-list") as HTMLElement;

    // Recorded only AFTER the mount: the test is about the listeners that
    // OPENING the menu registers. The lasting listeners on `list` from
    // `mountSidebar` are not among them; they are never removed, on purpose.
    const spies = [
      vi.spyOn(EventTarget.prototype, "addEventListener")
        .mockImplementation(passThrough(added, realProtoAdd) as never),
      vi.spyOn(EventTarget.prototype, "removeEventListener")
        .mockImplementation(passThrough(removed, realProtoRemove) as never),
      vi.spyOn(window, "addEventListener")
        .mockImplementation(passThrough(added, realWindowAdd) as never),
      vi.spyOn(window, "removeEventListener")
        .mockImplementation(passThrough(removed, realWindowRemove) as never),
    ];

    try {
      moreButton(el, "h1").click();
      handle.dispose();
    } finally {
      // ALWAYS: `EventTarget.prototype` and `window` are global. If a mock
      // stayed after a failed check, `afterEach` (and every test after it)
      // would run into it, and the failure would have nothing to do with its
      // cause any more.
      for (const spy of spies) spy.mockRestore();
    }

    // Only the targets that outlive the clearing of `el` carry the risk: a
    // listener left behind later closes the menu of ANOTHER test, the kind of
    // failure that shows up as an order dependency.
    const survivors: EventTarget[] = [document, window, list];
    const relevant = added.filter((r) => survivors.includes(r.target));
    // The count first: a loop over an empty set passes without checking
    // anything.
    expect(relevant.map((r) => r.type).sort()).toEqual(["click", "mousedown", "resize", "scroll"]);
    for (const rec of relevant) {
      // By identity, not by deep equality: `target` is a DOM node, and the
      // comparison is about exactly THIS registration.
      expect(
        removed.some(
          (r) => r.target === rec.target && r.type === rec.type && r.fn === rec.fn && r.capture === rec.capture,
        ),
      ).toBe(true);
    }
  });
});

// =====================================================================
// The list is ONE tab stop with a roving tabindex. With a tab stop on every
// row, three hosts with 60 sessions together would make over 70 stops.
// =====================================================================

describe("mountSidebar: the list as one tab stop", () => {
  function rows(el: HTMLElement): HTMLElement[] {
    return Array.from(el.querySelectorAll<HTMLElement>(".sb-list .ab-row"));
  }
  function press(key: string): void {
    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  }

  it("gives the tab stop to exactly ONE row and -1 to all others", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    const { el } = mount(s);
    const r = rows(el);
    expect(r.filter((x) => x.tabIndex === 0)).toHaveLength(1);
    expect(r.filter((x) => x.tabIndex === -1)).toHaveLength(r.length - 1);
  });

  it("keeps session menu triggers out of the tab order", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.openSession("h1", "a");
    const { el } = mount(s);
    const more = el.querySelector<HTMLButtonElement>(".session-menu-btn")!;
    expect(more.tabIndex).toBe(-1);
    expect(el.querySelector(".session-close-btn")).toBeNull();
  });

  it("moves with Up and Down across host AND session rows", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    s.upsertHost(host("h2", ["c"]));
    const { el } = mount(s);
    const r = rows(el);
    r[0].focus();
    press("ArrowDown");
    expect(document.activeElement).toBe(r[1]); // Session a
    press("ArrowDown");
    press("ArrowDown");
    // Host row h2, across the host boundary.
    expect(document.activeElement).toBe(r[3]);
    press("End");
    expect(document.activeElement).toBe(r[r.length - 1]);
    press("Home");
    expect(document.activeElement).toBe(r[0]);
  });

  it("expands with Right and steps in with a second Right", () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1", ["a"]), expanded: false });
    const { el } = mount(s);
    rows(el)[0].focus();
    press("ArrowRight");
    expect((el.querySelector('[data-host-id="h1"]') as HTMLElement).getAttribute("aria-expanded")).toBe("true");
    press("ArrowRight");
    expect((document.activeElement as HTMLElement).classList.contains("row-session")).toBe(true);
  });

  it("collapses with Left and does nothing on a collapsed row", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el } = mount(s);
    const row = rows(el)[0];
    row.focus();
    press("ArrowLeft");
    expect((el.querySelector('[data-host-id="h1"]') as HTMLElement).getAttribute("aria-expanded")).toBe("false");
    const before = document.activeElement;
    press("ArrowLeft");
    expect(document.activeElement).toBe(before);
  });

  // UX spec §7.1: the expanded hosts are stored, so every change has to go
  // through AppState for the workspace to learn of it.
  it("expands and collapses by click and arrow keys through AppState", () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1", ["a"]), expanded: false });
    const { el } = mount(s);
    const notified = vi.fn();
    s.subscribe(notified);

    rows(el)[0].click();
    expect(s.hosts[0].expanded).toBe(true);
    expect(notified).toHaveBeenCalledTimes(1);

    rows(el)[0].focus();
    press("ArrowLeft");
    expect(s.hosts[0].expanded).toBe(false);
    press("ArrowRight");
    expect(s.hosts[0].expanded).toBe(true);
    expect(notified).toHaveBeenCalledTimes(3);
    // The focus stays on the host row, although the redraw comes from the
    // notification.
    expect((document.activeElement as HTMLElement).dataset.hostId).toBe("h1");
  });

  it("steps into the close button with Right and back with Left", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.openSession("h1", "a");
    const { el } = mount(s);
    const sessionRow = rows(el).find((r) => r.classList.contains("row-session"))!;
    sessionRow.focus();
    press("ArrowRight");
    expect((document.activeElement as HTMLElement).classList.contains("session-close-btn")).toBe(true);
    press("ArrowLeft");
    expect(document.activeElement).toBe(sessionRow);
  });

  // "End session…" appears whatever `session.open` says, and that is the
  // point: the orphaned sessions it is for are never open.
  it("reaches the End session button on a session that is NOT open, and back", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el } = mount(s);
    const sessionRow = rows(el).find((r) => r.classList.contains("row-session"))!;
    sessionRow.focus();
    press("ArrowRight");
    expect((document.activeElement as HTMLElement).classList.contains("session-kill-btn")).toBe(
      true,
    );
    press("ArrowLeft");
    expect(document.activeElement).toBe(sessionRow);
  });

  // On an OPEN session there are two buttons. The order is a decision, not a
  // detail: the destructive one comes last, so that `→` from the row does not
  // land on it first.
  it("moves across both buttons on an OPEN session, the destructive one last", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.openSession("h1", "a");
    const { el } = mount(s);
    const sessionRow = rows(el).find((r) => r.classList.contains("row-session"))!;
    sessionRow.focus();

    press("ArrowRight");
    const first = document.activeElement as HTMLElement;
    expect(first.classList.contains("session-close-btn")).toBe(true);

    press("ArrowDown");
    expect((document.activeElement as HTMLElement).classList.contains("session-kill-btn")).toBe(
      true,
    );

    press("ArrowUp");
    expect(document.activeElement).toBe(first);
    press("ArrowLeft");
    expect(document.activeElement).toBe(sessionRow);
  });

  it("ends a session only after the confirmation", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el, h } = mount(s);

    endCommand(el).click();

    // The check is that the ACTION has not happened yet, not only that a bar
    // appeared. A button that asks AND acts would look right by the bar
    // alone.
    expect(h.onKillSession).not.toHaveBeenCalled();
    const bar = el.querySelector(".session-confirm-kill");
    expect(bar).not.toBeNull();
    // The sentence has to say what really happens: "Close terminal" next to
    // it closes only the view.
    expect(bar!.textContent).toContain("terminated on the host");

    const confirm = el.querySelector<HTMLButtonElement>(
      ".session-confirm-kill .host-confirm-btn-danger",
    )!;
    confirm.click();
    expect(h.onKillSession).toHaveBeenCalledWith("h1", "a", "app", {
      sessionId: null,
      serverPid: null,
      serverStartTime: null,
    });
    expect(el.querySelector(".session-confirm-kill")).toBeNull();
  });

  it("the arrow keys stop at the ends of the bar", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el } = mount(s);
    endCommand(el).click();
    const bar = el.querySelector<HTMLElement>(".session-confirm-kill")!;
    const [cancel, confirm] = Array.from(bar.querySelectorAll<HTMLButtonElement>("button"));
    const arrow = (key: string) =>
      bar.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    cancel.focus();
    arrow("ArrowLeft");
    expect(document.activeElement).toBe(cancel);
    arrow("ArrowRight");
    expect(document.activeElement).toBe(confirm);
    arrow("ArrowRight");
    expect(document.activeElement).toBe(confirm);
  });

  it("leaves everything as it was on Cancel", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el, h } = mount(s);

    endCommand(el).click();
    const cancel = el.querySelector<HTMLButtonElement>(
      ".session-confirm-kill .host-confirm-btn:not(.host-confirm-btn-danger)",
    )!;
    cancel.click();

    expect(h.onKillSession).not.toHaveBeenCalled();
    expect(el.querySelector(".session-confirm-kill")).toBeNull();
    // The row is still there, and the focus is back where the question came
    // from; otherwise it would be on <body>.
    expect(el.querySelectorAll(".row-session")).toHaveLength(1);
    expect(document.activeElement).toBe(el.querySelector(".session-menu-btn"));
  });

  it("jumps by first letter, from the entry AFTER the current one, wrapping around", () => {
    const s = new AppState();
    s.upsertHost(host("alpha"));
    s.upsertHost(host("beta"));
    s.upsertHost(host("bravo"));
    const { el } = mount(s);
    rows(el)[0].focus();
    press("b");
    expect((document.activeElement as HTMLElement).textContent).toContain("beta");
    press("b");
    expect((document.activeElement as HTMLElement).textContent).toContain("bravo");
    press("b");
    expect((document.activeElement as HTMLElement).textContent).toContain("beta");
    press("B"); // case does not matter
    expect((document.activeElement as HTMLElement).textContent).toContain("bravo");
  });

  it("takes exactly ONE character, without a buffer", () => {
    // Two key presses, and the third host is the witness: a single key press
    // cannot tell a buffered version from an unbuffered one, both would end
    // on the same row.
    const s = new AppState();
    s.upsertHost(host("beta"));
    s.upsertHost(host("bravo"));
    s.upsertHost(host("rho"));
    const { el } = mount(s);
    rows(el)[0].focus();
    press("b");
    // LOAD-BEARING, not an aside: only this jump puts the pointer on "bravo",
    // where a buffered version would stay on the next press.
    expect((document.activeElement as HTMLElement).textContent).toContain("bravo");
    press("r");
    // Unbuffered: "r" -> "rho". Buffered, the sequence would be "br", and the
    // pointer would stay on "bravo": it is the ONLY match for "br", and the
    // wrap-around finds the current entry again. A buffer would also need a
    // timer to clear it.
    expect((document.activeElement as HTMLElement).textContent).toContain("rho");
  });

  it("keeps the list reachable after the pointer's entry is removed", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.upsertHost(host("h2"));
    const { el } = mount(s);
    rows(el)[1].focus(); // pointer on h2
    s.removeHost("h2");
    // The POINTER falls on a survivor; otherwise the list would have no tab
    // stop at all and could not be reached with Tab.
    expect(el.querySelector('.sb-list [tabindex="0"]')).not.toBeNull();
    // The FOCUS does NOT follow it, on purpose: a guessed neighbour, with
    // "Remove" within reach.
    expect(el.contains(document.activeElement)).toBe(false);
  });

  it("takes a row focused from outside as the pointer", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.upsertHost(host("h2"));
    // A THIRD host, so that there is a row below the entered one at all:
    // `moveListTo` stops at the ends and does not wrap (like
    // `directory-tree.ts`, unlike the menu), so `↓` on the last row would do
    // nothing, and the check below could not hold.
    s.upsertHost(host("h3"));
    const { el } = mount(s);
    const r = rows(el);
    r[1].focus(); // as `focusSidebar()` does, whatever the tabindex
    // THE load-bearing check: without the `focusin` sync the tab stop would
    // stay on h1 while the focus is on h2, and every redraw would put it
    // there again.
    expect(r[1].tabIndex).toBe(0);
    press("ArrowDown");
    // Only confirms that the list moves on from the ENTERED row.
    expect(document.activeElement).not.toBe(r[1]);
  });
});

// =====================================================================
// The toolbar of the OWNING host, the host of the list's current row, is
// the second tab stop; the other toolbars have none (status display spec
// 2026-11-14 §2: one tab stop for all toolbars).
// =====================================================================

describe("mountSidebar: the toolbar as the second tab stop", () => {
  /** The selector of `focusableElements` (dialog.ts), minus what has
   * `tabindex="-1"`. NOT counted through `[tabindex="0"]`: a `<button>`
   * WITHOUT a `tabindex` attribute is a tab stop but does not match that
   * selector, so the count would come out too low. */
  function tabStops(el: HTMLElement): HTMLElement[] {
    const candidates = Array.from(
      el.querySelectorAll<HTMLElement>(
        'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      ),
    );
    // Hidden elements are no tab stops, such as "Copy diagnostics" until
    // "Details" shows it (UX spec §5.7).
    return candidates.filter((c) => c.tabIndex !== -1 && !c.closest("[hidden]"));
  }

  it("has exactly seven tab stops with healthy hosts", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    s.upsertHost(host("h2", ["c"]));
    s.openSession("h1", "a"); // adds a close button, which must have -1
    const { el } = mount(s);
    const stops = tabStops(el);
    expect(stops).toHaveLength(7);
    expect(stops[0].classList.contains("sb-search")).toBe(true);
    expect(stops[1].classList.contains("sb-btn")).toBe(true);
    expect(stops[2].classList.contains("sb-settings")).toBe(true);
    expect(stops[3].classList.contains("ab-row")).toBe(true);
    expect(stops[4].closest(".host-actions")).not.toBeNull();
    expect(stops[5].classList.contains("sb-brand")).toBe(true);
    expect(stops[6].classList.contains("sb-collapse")).toBe(true);
  });

  it("gives the stop to the toolbar of the host that the current row belongs to", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.upsertHost(host("h2", ["b"]));
    const { el } = mount(s);
    const rows = Array.from(el.querySelectorAll<HTMLElement>(".sb-list .ab-row"));
    const sessionOfH2 = rows[3];
    sessionOfH2.focus();
    const blocks = Array.from(el.querySelectorAll<HTMLElement>(".host-actions"));
    // A SESSION row belongs to its host.
    expect(tabStops(blocks[1])).toHaveLength(1);
    expect(tabStops(blocks[0])).toHaveLength(0);
    rows[0].focus();
    expect(tabStops(blocks[0])).toHaveLength(1);
    expect(tabStops(blocks[1])).toHaveLength(0);
  });

  it("moves through the toolbar with Left and Right", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    const actions = el.querySelector(".host-actions") as HTMLElement;
    const buttons = Array.from(actions.querySelectorAll("button"));
    buttons[0].focus();
    const press = (key: string) =>
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    press("ArrowRight");
    expect(document.activeElement).toBe(buttons[1]);
    press("End");
    expect(document.activeElement).toBe(buttons[1]);
    press("Home");
    expect(document.activeElement).toBe(buttons[0]);
  });

  // The two halves of the place kept WITHIN a toolbar (the owning host, by
  // contrast, is never kept but derived). Without these two tests both would
  // be uncovered: "never reset" would carry the place across hosts, and
  // "reset on every redraw" would keep forgetting it, since `render()` runs
  // on EVERY state change.
  it("keeps the place in the toolbar across a redraw", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    const actions = () => el.querySelector(".host-actions") as HTMLElement;
    const buttons = () => Array.from(actions().querySelectorAll<HTMLElement>("button"));
    buttons()[0].focus();
    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(buttons()[1]);

    s.setHostState("h1", "connecting"); // rebuilds the whole toolbar

    // Queried AGAIN: the old buttons are removed from the document.
    const stops = tabStops(actions());
    expect(stops).toHaveLength(1);
    expect(stops[0]).toBe(buttons()[1]);
  });

  it("starts again at the first button of the new toolbar when the host changes", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.upsertHost(host("h2"));
    const { el } = mount(s);
    const blocks = () => Array.from(el.querySelectorAll<HTMLElement>(".host-actions"));
    const buttonsOf = (b: HTMLElement) => Array.from(b.querySelectorAll<HTMLElement>("button"));
    buttonsOf(blocks()[0])[0].focus();
    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(buttonsOf(blocks()[0])[1]);

    // The host row of h2: the owning host changes.
    Array.from(el.querySelectorAll<HTMLElement>(".sb-list .ab-row"))[1].focus();

    const stops = tabStops(blocks()[1]);
    expect(stops).toHaveLength(1);
    // The sharp half: without the reset, index 3 would survive the change,
    // and the stop would sit on the ⋯ button of the new toolbar.
    expect(stops[0]).toBe(buttonsOf(blocks()[1])[0]);
  });

  // If `moveToolbarTo` bounded against the FOCUSED toolbar while
  // `applyToolbarRoving` then focused the OWNING host's, there would be two
  // sources for the same question. Where they differed, the focus would jump
  // to the wrong host, where Connect/Disconnect is one button away from "New
  // session".
  //
  // The way there is an everyday one: open a host's menu and close it with
  // Escape. `closeMenu` gives the focus to that host's `⋯` button without
  // moving the LIST's pointer, which still points at the first host
  // afterwards.
  it("stays with Left in the toolbar of the host whose button has the focus", () => {
    const s = new AppState();
    // h1 with a session, and the pointer starts on its SESSION row: the
    // sharper starting point. The test also takes the path through the reset
    // in `setRovingKey` (the owning host changes from h1 to h2, `toolbarIndex`
    // falls to 0 and must then be set to the place taken over: the order
    // within the sync).
    s.upsertHost(host("h1", ["a"]));
    s.upsertHost(host("h2"));
    const { el } = mount(s);
    const sessionOfH1 = Array.from(el.querySelectorAll<HTMLElement>(".sb-list .ab-row"))
      .find((r) => r.classList.contains("row-session"))!;
    sessionOfH1.focus();
    // Precondition: the list's pointer is at h1; otherwise the test would
    // check a case in which the two sources agree anyway. A session row
    // belongs to its host, so h1's toolbar has the stop.
    const blocks = Array.from(el.querySelectorAll<HTMLElement>(".host-actions"));
    expect(blocks[0].querySelector('[tabindex="0"]')).not.toBeNull();
    expect(blocks[1].querySelector('[tabindex="0"]')).toBeNull();

    moreButton(el, "h2").click();
    document.querySelector<HTMLElement>('[role="menuitem"]')!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    // The focus is now on h2's `⋯` button (`closeMenu` gives it back).
    expect(document.activeElement).toBe(moreButton(el, "h2"));

    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
    );

    const landed = document.activeElement as HTMLElement;
    expect(landed.closest(".sb-host-block")!.querySelector(".row-host")!
      .getAttribute("data-host-id")).toBe("h2");
    expect(landed.getAttribute("aria-label")).toBe("New session");
  });

  // The other side of the sync: it may move the pointer ONLY on a real
  // change of host. A session row belongs to its host, and whoever steps from
  // it into the toolbar and back has to come out where they started.
  it("leaves the pointer on the session row when the focus goes into the toolbar of the SAME host", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el } = mount(s);
    const sessionRow = Array.from(el.querySelectorAll<HTMLElement>(".sb-list .ab-row"))
      .find((r) => r.classList.contains("row-session"))!;
    sessionRow.focus();
    expect(sessionRow.tabIndex).toBe(0);

    const actions = el.querySelector(".host-actions") as HTMLElement;
    Array.from(actions.querySelectorAll<HTMLElement>("button"))[1].focus();

    // The LIST's pointer is still on the session row ...
    expect(sessionRow.tabIndex).toBe(0);
    // ... and the place IN the toolbar was taken over all the same.
    expect(tabStops(actions)).toEqual([
      Array.from(actions.querySelectorAll<HTMLElement>("button"))[1],
    ]);
  });

  it("keeps the controls of a failed host as tab stops of their own", () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1"), state: "failed", error: "agent unavailable", errorCode: "auth_rejected" });
    const { el } = mount(s);
    // An agent host (the default of the `host()` factory) after a sign-in
    // error: password field, Retry and Details; "Copy diagnostics" appears
    // only with Details (UX spec §5.7). The password field is there for
    // `authKind === "agent"` too: a host with no saved auth kind and no
    // `key_path` counts as "agent", and so do password hosts saved before the
    // auth kind was stored.
    expect(tabStops(el)).toHaveLength(7 + 3);
  });

  it("counts the passphrase field for a failed key host", () => {
    const s = new AppState();
    s.upsertHost({
      ...host("h1"),
      state: "failed",
      error: "bad passphrase",
      errorCode: "passphrase_required",
      keyPath: "/home/m/.ssh/id_ed25519",
      authKind: "key",
    });
    const { el } = mount(s);
    expect(tabStops(el)).toHaveLength(7 + 3);
  });

  it("counts only Retry and Details after a network error", () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1"), state: "failed", error: "SSH connection timed out.", errorCode: "connect_timeout" });
    const { el } = mount(s);
    expect(tabStops(el)).toHaveLength(7 + 2);
  });
});

// =====================================================================
// "Remove…" asks in the host's block instead of removing at once. The bar
// comes from the menu item and is the one exception to the rule that a
// closing menu gives the focus back to the ⋯ button.
// =====================================================================

describe("mountSidebar: Remove with a confirmation", () => {
  function openConfirm(el: HTMLElement, hostId: string): HTMLElement {
    moreButton(el, hostId).click();
    Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .find((i) => i.textContent === "Remove…")!.click();
    return el.querySelector(".host-confirm-remove") as HTMLElement;
  }

  it("asks instead of removing at once, and names the host", () => {
    const s = new AppState();
    s.upsertHost(host("vm-build"));
    const { el, h } = mount(s);
    const bar = openConfirm(el, "vm-build");
    expect(h.onRemoveHost).not.toHaveBeenCalled();
    expect(bar.textContent).toContain("Remove vm-build?");
    // Required, not decoration: "Remove" disconnects and removes the entry;
    // it ends NO tmux session.
    expect(bar.textContent).toContain("Sessions on the host keep running.");
    expect(bar.textContent).not.toContain("host key");
  });

  // On Android, Remove also forgets the host key, and the question says so
  // (Android spec 2026-10-27, the addendum on forgetting the host key).
  it("says on Android that the host key is forgotten too", () => {
    const agent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Mozilla/5.0 (Linux; Android 16; Pixel 7; wv) AppleWebKit/537.36 Chrome/141.0.0.0 Mobile Safari/537.36");
    try {
      const s = new AppState();
      s.upsertHost(host("vm-build"));
      const { el } = mount(s);
      const bar = openConfirm(el, "vm-build");
      expect(bar.textContent).toContain(
        "Sessions on the host keep running. Its saved host key is forgotten too, also for other saved hosts with the same address.",
      );
    } finally {
      agent.mockRestore();
    }
  });

  it("puts the focus on Cancel", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    const bar = openConfirm(el, "h1");
    const cancel = Array.from(bar.querySelectorAll("button")).find((b) => b.textContent === "Cancel");
    // Without this the question would be visible but could not be answered
    // with the keyboard: its buttons have `tabindex="-1"`.
    expect(document.activeElement).toBe(cancel);
  });

  it("sits above the notice of a failed host", () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1"), state: "failed", error: "nope" });
    const { el } = mount(s);
    openConfirm(el, "h1");
    const block = el.querySelector('[data-host-id="h1"]')!.parentElement as HTMLElement;
    const kids = Array.from(block.children);
    const bar = kids.findIndex((c) => c.classList.contains("host-confirm-remove"));
    const notice = kids.findIndex((c) => c.classList.contains("host-notice"));
    // Precondition; otherwise the comparison below would pass without a bar
    // too: `findIndex` then returns -1, and -1 is less than any index.
    expect(bar).not.toBe(-1);
    expect(notice).not.toBe(-1);
    expect(bar).toBeLessThan(notice);
  });

  it("keeps at most ONE question open at a time", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.upsertHost(host("h2"));
    const { el } = mount(s);
    openConfirm(el, "h1");
    openConfirm(el, "h2");
    expect(el.querySelectorAll(".host-confirm-remove")).toHaveLength(1);
    expect(el.querySelector(".host-confirm-remove")!.textContent).toContain("h2");
  });

  // The arrow keys move between the two buttons and stop at the ends, as in
  // the list and the toolbar (the same bar as for "End session").
  it("the arrow keys stop at the ends of the bar", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    const bar = openConfirm(el, "h1");
    const [cancel, confirm] = Array.from(bar.querySelectorAll<HTMLButtonElement>("button"));
    const arrow = (key: string) =>
      bar.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(cancel);
    arrow("ArrowLeft");
    expect(document.activeElement).toBe(cancel);
    arrow("ArrowRight");
    expect(document.activeElement).toBe(confirm);
    arrow("ArrowRight");
    expect(document.activeElement).toBe(confirm);
    arrow("ArrowLeft");
    expect(document.activeElement).toBe(cancel);
  });

  it("cancels with Escape and gives the focus back to ⋯", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el, h } = mount(s);
    const bar = openConfirm(el, "h1");
    bar.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(el.querySelector(".host-confirm-remove")).toBeNull();
    expect(h.onRemoveHost).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(moreButton(el, "h1"));
  });

  it("does NOT let Escape through to the document", () => {
    // The counterpart of the test of the same name in the menu group: it
    // covers the bar's `stopPropagation()`. The listener on the document
    // that restores a maximized tile (`onMaximizedEscapeKeydown` in
    // keyboard.ts) already skips an Escape whose default is prevented;
    // `stopPropagation()` keeps it from every other listener there as well.
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    const bar = openConfirm(el, "h1");
    const spy = vi.fn();
    document.addEventListener("keydown", spy);
    bar.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    document.removeEventListener("keydown", spy);
    expect(spy).not.toHaveBeenCalled();
  });

  // On opening, the focus jumps to "Cancel" by script. A screen reader then
  // reads only the button: without `aria-describedby` neither the host name
  // nor the sentence about the sessions that keep running would ever be
  // heard, and that sentence is "required, not decoration".
  it("describes both buttons with the question and the sentence about the sessions", () => {
    const s = new AppState();
    s.upsertHost(host("vm-build"));
    const { el } = mount(s);
    const bar = openConfirm(el, "vm-build");
    const buttons = Array.from(bar.querySelectorAll("button"));
    expect(buttons.map((b) => b.textContent)).toEqual(["Cancel", "Remove"]);

    for (const button of buttons) {
      const tokens = (button.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean);
      expect(tokens).toHaveLength(2);
      // The IDs have to RESOLVE: an `aria-describedby` that points at an ID
      // that does not exist does nothing, and a mere check of the attribute
      // would not see the difference.
      const described = tokens.map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
      expect(described).toContain("Remove vm-build?");
      expect(described).toContain("Sessions on the host keep running.");
    }
  });

  it("focuses Add host after the confirmation when the host is gone", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const h = handlers();
    // Also support a caller that removes the host synchronously.
    h.onRemoveHost = vi.fn((id: string) => s.removeHost(id));
    const { el } = mount(s, h);
    const bar = openConfirm(el, "h1");
    Array.from(bar.querySelectorAll("button")).find((b) => b.textContent === "Remove")!.click();
    expect(h.onRemoveHost).toHaveBeenCalledWith("h1");
    expect((document.activeElement as HTMLElement).classList.contains("sb-btn")).toBe(true);
  });

  it("moves focus after deferred removal without stealing it from another host", async () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.upsertHost(host("h2"));
    const h = handlers();
    let finishRemoval!: () => void;
    h.onRemoveHost = vi.fn(() => new Promise<void>((resolve) => { finishRemoval = resolve; }));
    const { el } = mount(s, h);
    const bar = openConfirm(el, "h1");
    Array.from(bar.querySelectorAll("button")).find((b) => b.textContent === "Remove")!.click();
    expect(el.querySelector(".host-confirm-remove")).toBeNull();
    s.removeHost("h1");
    expect((document.activeElement as HTMLElement).classList.contains("sb-btn")).toBe(true);

    finishRemoval();
    await Promise.resolve();
    s.upsertHost(host("h1"));
    const again = openConfirm(el, "h1");
    Array.from(again.querySelectorAll("button")).find((b) => b.textContent === "Remove")!.click();
    const other = el.querySelector<HTMLElement>('.row-host[data-host-id="h2"]')!;
    other.focus();
    s.removeHost("h1");
    expect((document.activeElement as HTMLElement).dataset.hostId).toBe("h2");
    finishRemoval();
    await Promise.resolve();
  });

  // A press in the list holds the redraw back. If the removal ends during the
  // press, the focus restore still needs the host when the redraw follows;
  // otherwise the focus would fall to <body>.
  it("restores the focus also when the removal ends during a press", async () => {
    vi.useFakeTimers();
    try {
      const s = new AppState();
      s.upsertHost(host("h1"));
      s.upsertHost(host("h2", ["b"]));
      const h = handlers();
      let finishRemoval!: () => void;
      h.onRemoveHost = vi.fn(() => new Promise<void>((resolve) => { finishRemoval = resolve; }));
      const { el } = mount(s, h);
      const bar = openConfirm(el, "h1");
      Array.from(bar.querySelectorAll("button")).find((b) => b.textContent === "Remove")!.click();
      const focused = document.activeElement as HTMLElement;
      expect(focused.closest(".sb-host-block")?.querySelector<HTMLElement>(".row-host")?.dataset.hostId).toBe("h1");

      // A tap on a row of h2: the focus moves only with the click.
      const row = el.querySelector<HTMLElement>('[data-session-key="h2/b"]')!;
      row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "touch" }));
      s.removeHost("h1");
      finishRemoval();
      await Promise.resolve();
      await Promise.resolve();

      window.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, cancelable: true, button: 0, pointerType: "touch" }));
      vi.advanceTimersByTime(600);
      expect(el.querySelector('.row-host[data-host-id="h1"]')).toBeNull();
      expect((document.activeElement as HTMLElement).classList.contains("sb-btn")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the question when the host goes away by another path", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.upsertHost(host("h2"));
    const { el } = mount(s);
    // Precondition: the bar is really there. Without it the test would check
    // only a starting state never reached, and would stay green even if
    // there were no question at all.
    expect(openConfirm(el, "h2")).not.toBeNull();
    s.removeHost("h2");
    expect(el.querySelector(".host-confirm-remove")).toBeNull();
    s.setHostState("h1", "connecting"); // one more redraw
    expect(el.querySelector(".host-confirm-remove")).toBeNull();
  });
});

// Each of these tests covers a path in which the End session question would not
// keep its promise. One of them uses a name with spaces on purpose: most other
// tests in this file use single-letter names, which hide that case.
describe("mountSidebar: the End session question keeps its promise", () => {
  it("keeps aria-describedby resolvable, also for a name with spaces", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["deploy log 2"]));
    const { el } = mount(s);

    endCommand(el).click();

    const cancel = el.querySelector<HTMLButtonElement>(
      ".session-confirm-kill .host-confirm-btn",
    )!;
    const ids = (cancel.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
    expect(ids.length).toBeGreaterThan(0);
    // The real check: EVERY ID resolves. With an ID that contains a space,
    // the list falls apart into pieces that match nothing, and the screen
    // reader then says only "Cancel".
    for (const id of ids) {
      expect(document.getElementById(id), `unresolvable id: ${id}`).not.toBeNull();
    }
    // And the sentence that really counts hangs on one of them.
    const description = ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
    expect(description).toContain("cannot be undone");
  });

  it("closes the question when Tab leaves it", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el, h } = mount(s);

    endCommand(el).click();
    const bar = el.querySelector<HTMLElement>(".session-confirm-kill")!;
    bar.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));

    // Without this branch it would stay and could not be answered: both
    // buttons have tabindex="-1", so the focus would not come back.
    expect(el.querySelector(".session-confirm-kill")).toBeNull();
    expect(h.onKillSession).not.toHaveBeenCalled();
  });

  it("does not let the focus fall to <body> after the confirmation", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el, h } = mount(s);

    endCommand(el).click();
    el.querySelector<HTMLButtonElement>(
      ".session-confirm-kill .host-confirm-btn-danger",
    )!.click();
    expect(h.onKillSession).toHaveBeenCalledWith("h1", "a", "app", { sessionId: null, serverPid: null, serverStartTime: null });

    // In the app the call is ASYNCHRONOUS: the session row goes away only
    // when the fresh list arrives. That is what this line does, and
    // afterwards the focus still has to be in the sidebar.
    s.setSessions("h1", []);
    expect(document.activeElement).not.toBe(document.body);
    expect(el.contains(document.activeElement)).toBe(true);
  });

  it("offers no End session at all on a DISCONNECTED host", () => {
    const s = new AppState();
    const h1 = host("h1", ["a"]);
    h1.state = "disconnected";
    s.upsertHost(h1);
    const { el } = mount(s);

    // `kill_session` needs the runtime ID. If the button were here, the user
    // would read "This cannot be undone", confirm, and get back a sentence
    // about OPENING a session.
    expect(el.querySelector(".session-menu-btn")).toBeNull();
    expect(el.querySelectorAll(".row-session")).toHaveLength(1);
  });

  it("drops an open question when its session goes away", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el } = mount(s);

    endCommand(el).click();
    expect(el.querySelector(".session-confirm-kill")).not.toBeNull();

    // A "Reload sessions", or someone else was quicker.
    s.setSessions("h1", []);
    // And now one with the same name turns up again.
    s.setSessions("h1", ["a"]);

    // Without the cleanup a "This cannot be undone" question would be here
    // that nobody asked for.
    expect(el.querySelector(".session-confirm-kill")).toBeNull();
  });

  it("drops an open question when the connection drops", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el } = mount(s);

    endCommand(el).click();
    expect(el.querySelector(".session-confirm-kill")).not.toBeNull();

    // The session stays in the list; only the connection is gone.
    s.setHostState("h1", "disconnected");
    expect(el.querySelector(".session-confirm-kill")).toBeNull();
    s.setHostState("h1", "connected");

    // After reconnecting, no question is open.
    expect(endCommand(el)).not.toBeNull();
    expect(el.querySelector(".session-confirm-kill")).toBeNull();
  });

  it("drops an open question when a different session has the name", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const bound = (sessionId: number) => [
      { name: "a", sessionId, serverPid: 50, serverStartTime: 1000 },
    ];
    s.setSessionRecords("h1", bound(3));
    const { el } = mount(s);

    endCommand(el).click();
    expect(el.querySelector(".session-confirm-kill")).not.toBeNull();

    // The same session in a fresh list: the question stays.
    s.setSessionRecords("h1", bound(3));
    expect(el.querySelector(".session-confirm-kill")).not.toBeNull();

    // A list that could not read the binding this time: no evidence of a
    // different session, so the question stays.
    s.setSessionRecords("h1", [{ name: "a", sessionId: 3, serverPid: null, serverStartTime: null }]);
    expect(el.querySelector(".session-confirm-kill")).not.toBeNull();

    // Ended and created again under the same name between two lists: the
    // question was for the old session, not this one.
    s.setSessionRecords("h1", bound(4));
    expect(el.querySelector(".session-confirm-kill")).toBeNull();
  });

  it("never confirms a replacement that arrived while the button was pressed", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setSessionRecords("h1", [{ name: "a", sessionId: 7, serverPid: 50, serverStartTime: 1000 }]);
    const { el, h } = mount(s);
    endCommand(el).click();
    const confirm = el.querySelector<HTMLButtonElement>(".session-confirm-kill .host-confirm-btn-danger")!;
    confirm.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    s.setSessionRecords("h1", [{ name: "a", sessionId: 8, serverPid: 50, serverStartTime: 1000 }]);
    expect(confirm.isConnected).toBe(true);
    confirm.click();

    expect(h.onKillSession).not.toHaveBeenCalled();
    expect(el.querySelector(".session-confirm-kill")).toBeNull();
  });

  it("keeps the original binding when a refresh omits part of it", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const target = { sessionId: 7, serverPid: 50, serverStartTime: 1000 };
    s.setSessionRecords("h1", [{ name: "a", ...target }]);
    const { el, h } = mount(s);
    const end = endCommand(el);
    s.setSessionRecords("h1", [{ name: "a", sessionId: 7, serverPid: null, serverStartTime: null }]);
    end.click();
    el.querySelector<HTMLButtonElement>(".session-confirm-kill .host-confirm-btn-danger")!.click();

    expect(h.onKillSession).toHaveBeenCalledWith("h1", "a", "app", target);
  });

  it("passes on confirmation the session that the question shows", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setSessionRecords("h1", [{ name: "a", sessionId: 3, serverPid: 50, serverStartTime: 1000 }]);
    const h = handlers();
    const { el } = mount(s, h);

    endCommand(el).click();
    el.querySelector<HTMLButtonElement>(".session-confirm-kill .host-confirm-btn-danger")!.click();

    expect(h.onKillSession).toHaveBeenCalledWith("h1", "a", "app", {
      sessionId: 3,
      serverPid: 50,
      serverStartTime: 1000,
    });
  });

  it("labels the asking button with an ellipsis, the acting one without", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el } = mount(s);

    // The convention of this file: the ellipsis promises that a question
    // follows. Two buttons with the same wording for the same session, one
    // harmless and one destructive, could not be told apart by a screen
    // reader.
    const kill = endCommand(el);
    expect(kill.textContent).toContain("…");
    kill.click();
    const confirm = el.querySelector<HTMLButtonElement>(
      ".session-confirm-kill .host-confirm-btn-danger",
    )!;
    expect(confirm.textContent).not.toContain("…");
    expect(confirm.textContent).not.toBe(kill.textContent);
  });
});

// The check on `focusByKey`. An attribute selector with the name in it would
// throw a DOMException on a `"` in the name, in the middle of the click
// handler, and leave the question without focus.
//
// Such a name cannot come from this app (`session_name_is_acceptable` in
// src-tauri/src/tmux/names.rs refuses it), but it can come from a FOREIGN
// tmux session on the same socket, and the orphaned foreign sessions are
// exactly what the End session button is for. The other tests use plain
// names, so without this one a return to an attribute selector would go
// unseen.
describe("mountSidebar: session names from foreign sessions do not break the focus", () => {
  it("opens the question also for a name with a quotation mark, and sets the focus", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ['a"b']));
    const { el } = mount(s);

    endCommand(el).click();

    expect(el.querySelector(".session-confirm-kill")).not.toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(el.contains(document.activeElement)).toBe(true);
  });
});

// The version and commit in the diagnostics text that "Copy diagnostics"
// puts on the clipboard: the same line (`appVersionLine()`) that "Copy
// version info" under About copies. jsdom has no `navigator.clipboard` of its
// own, so this uses the same stand-in as `terminal.test.ts`.
describe("mountSidebar: the diagnostics text starts with the version and commit", () => {
  const clipboardWriteText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(globalThis.navigator, "clipboard", {
    value: { writeText: clipboardWriteText },
    configurable: true,
    writable: true,
  });

  afterEach(() => {
    clipboardWriteText.mockClear();
  });

  it("puts the version line before the error message on the clipboard", () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1"), state: "failed", error: "agent unavailable" });
    const { el } = mount(s);

    const copyButton = Array.from(el.querySelectorAll<HTMLButtonElement>(".host-notice-link"))
      .find((b) => b.textContent === "Copy diagnostics")!;
    copyButton.click();

    expect(clipboardWriteText).toHaveBeenCalledTimes(1);
    const [written] = clipboardWriteText.mock.calls[0] as [string];
    expect(written.startsWith(appVersionLine())).toBe(true);
    expect(written).toBe(`${appVersionLine()}\nagent unavailable`);
  });
});

// The structure of the sidebar as UI v2 spec §7 lays it out. These tests
// check the DOM STRUCTURE (order of children, classes, `aria-hidden`), not
// the look; a change to the CSS rules must not touch them.
describe("UI v2 spec §7: head, initials, pill, the active host", () => {
  it("the Add button is in the head and keeps its class and focus key; the foot has the brand and the collapse button", () => {
    const s = new AppState();
    const { el } = mount(s);
    const add = el.querySelector<HTMLButtonElement>(".sb-head .sb-btn");
    expect(add).not.toBeNull();
    expect(add?.dataset.focusKey).toBe("foot::add");
    expect(add?.querySelector("svg[aria-hidden='true']")).not.toBeNull();
    expect(el.querySelector(".sb-foot .sb-btn")).toBeNull();
    expect(el.querySelector(".sb-foot .sb-version")).not.toBeNull();
    const headChildren = Array.from(el.querySelector(".sb-head")!.children).map((c) => c.className);
    expect(headChildren).toEqual(["", "sb-head-btn sb-search", "sb-btn", "sb-head-btn sb-settings"]);
    const footChildren = Array.from(el.querySelector(".sb-foot")!.children).map((c) => c.className);
    expect(footChildren).toEqual(["sb-brand", "sb-head-btn sb-collapse"]);
  });

  // The brand in the foot (sidebar spec 2026-11-14 §3).
  it("the brand shows mark, name and version without the commit, and opens the settings on About", () => {
    const s = new AppState();
    const { el, h } = mount(s);
    const brand = el.querySelector<HTMLButtonElement>(".sb-foot button.sb-brand")!;
    expect(Array.from(brand.children).map((c) => c.className)).toEqual(["sb-brand-mark", "sb-brand-name", "sb-version"]);
    // The mark is decoration; the text next to it carries the name.
    expect(brand.querySelector(".sb-brand-mark")?.getAttribute("aria-hidden")).toBe("true");
    expect(brand.querySelector(".sb-brand-mark svg")).not.toBeNull();
    expect(brand.querySelector(".sb-brand-name")?.textContent).toBe("aidevbridge");
    expect(brand.querySelector(".sb-version")?.textContent).toBe("0.0.0-test");
    // The commit is under About and in "Copy diagnostics", not here.
    expect(brand.textContent).not.toContain("(test)");
    expect(brand.textContent).not.toBe(appVersionLine());
    expect(brand.title).toBe("About aidevbridge");
    expect(brand.getAttribute("aria-label")).toBe("About aidevbridge, version 0.0.0-test");
    expect(brand.dataset.focusKey).toBe("foot::brand");

    brand.click();
    expect(h.onOpenSettings).toHaveBeenCalledTimes(1);
    expect(h.onOpenSettings).toHaveBeenCalledWith("about");
  });

  it("the gear opens the settings without a section", () => {
    const s = new AppState();
    const { el, h } = mount(s);
    el.querySelector<HTMLButtonElement>(".sb-head .sb-settings")!.click();
    expect(h.onOpenSettings).toHaveBeenCalledTimes(1);
    expect(h.onOpenSettings.mock.calls[0]).toEqual([]);
  });

  // Collapsing with the mouse (sidebar spec 2026-11-14 §2.1).
  it("the collapse button names itself and its shortcut, and reports the click", () => {
    const s = new AppState();
    const { el, h } = mount(s);
    const collapse = el.querySelector<HTMLButtonElement>(".sb-foot button.sb-collapse")!;
    expect(collapse.getAttribute("aria-label")).toBe("Collapse sidebar");
    expect(collapse.title).toBe("Collapse sidebar (Ctrl+Shift+B)");
    expect(collapse.querySelector("svg[aria-hidden='true']")).not.toBeNull();
    expect(collapse.dataset.focusKey).toBe("foot::collapse");
    collapse.click();
    expect(h.onCollapse).toHaveBeenCalledTimes(1);
  });

  // The list is rebuilt on every notification; a button in the foot that
  // left the document with it would lose its focus and its click.
  it("the buttons in the foot survive the redraw of the list", () => {
    const s = new AppState();
    const { el } = mount(s);
    const brand = el.querySelector(".sb-brand");
    const collapse = el.querySelector<HTMLButtonElement>(".sb-collapse")!;
    collapse.focus();
    s.upsertHost(host("h1", ["a"]));
    s.setHostState("h1", "disconnected");
    expect(el.querySelector(".sb-brand")).toBe(brand);
    expect(el.querySelector(".sb-collapse")).toBe(collapse);
    expect(document.activeElement).toBe(collapse);
  });

  it("shows the empty hint in the list when there are no hosts", () => {
    const s = new AppState();
    const { el } = mount(s);
    expect(el.querySelector(".sb-list .sb-empty-hint")?.textContent).toBe(
      "Your hosts appear here. Connect the first one on the right.",
    );
    s.upsertHost(host("h1"));
    expect(el.querySelector(".sb-list > .sb-empty-hint")).toBeNull();
  });

  it("shows a chevron, the host name and a status with shape and text", () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1", ["a"]), label: "vm-build-01" });
    s.setHostState("h1", "connected");
    const { el } = mount(s);
    const row = el.querySelector<HTMLElement>(".row-host")!;
    const children = Array.from(row.children);
    expect(children.map((c) => c.className.split(" ")[0])).toEqual(["chev", "row-label", "row-meta"]);
    expect(children[0].getAttribute("aria-hidden")).toBe("true");
    expect(children[0].querySelector("svg")).not.toBeNull();
    expect(children[1].textContent).toBe("vm-build-01");
    expect(row.dataset.state).toBe("connected");
    const pill = row.querySelector<HTMLElement>(".row-meta .state-pill")!;
    expect(pill.classList.contains("state-pill--connected")).toBe(true);
    expect(pill.querySelector(".ind.ind-on")).not.toBeNull();
    // Short pill words: at 240 px, the host name would keep only about 40 px
    // next to "Disconnected".
    expect(pill.textContent).toBe("Online");
  });

  it("the pill and data-state follow every host state", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    const { el } = mount(s);
    for (const [state, text] of [
      ["connecting", "Connecting…"],
      ["failed", "Failed"],
      ["disconnected", "Offline"],
    ] as const) {
      s.setHostState("h1", state, state === "failed" ? "boom" : null);
      const row = el.querySelector<HTMLElement>(".row-host")!;
      expect(row.dataset.state).toBe(state);
      const pill = row.querySelector<HTMLElement>(".state-pill")!;
      expect(pill.classList.contains(`state-pill--${state}`)).toBe(true);
      expect(pill.textContent).toBe(text);
    }
  });

  it("the chevron changes with the expanded state", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el } = mount(s);
    const row = () => el.querySelector<HTMLButtonElement>(".row-host")!;
    expect(row().getAttribute("aria-expanded")).toBe("true");
    expect(row().querySelector<HTMLElement>(".chev")!.dataset.icon).toBe("chevron-down");
    row().click();
    expect(row().getAttribute("aria-expanded")).toBe("false");
    expect(row().querySelector<HTMLElement>(".chev")!.dataset.icon).toBe("chevron-right");
  });

  it("session row: indicator on the left in the 14 px box, word on the right in the meta field", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el } = mount(s);
    const row = el.querySelector<HTMLElement>(".row-session")!;
    const children = Array.from(row.children);
    expect(children.map((c) => c.className.split(" ")[0])).toEqual(["ind-box", "row-label", "row-meta"]);
    expect(children[0].getAttribute("aria-hidden")).toBe("true");
    expect(children[0].querySelector(".ind.ind-closed")).not.toBeNull();
    expect(row.querySelector(".row-meta .row-state-word")?.textContent).toBe("Not open");
    // Without agent data the slot is not rendered and the channel word stays.
    expect(row.querySelector(".row-meta .st")).toBeNull();
    expect(row.querySelector(".row-state-word")!.classList.contains("ab-visually-hidden")).toBe(false);
  });

  it("session row with agent status: pill in the meta field, the channel word only read out and in the tooltip", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.setSessionRecords("h1", [{ name: "a", status: "waiting", statusReason: "permission prompt" }], Date.now());
    const { el } = mount(s);
    const row = el.querySelector<HTMLElement>(".row-session")!;
    const pill = row.querySelector<HTMLElement>(".row-meta .st.st-waiting")!;
    expect(pill.textContent).toBe("Waiting");
    expect(pill.title).toBe("permission prompt");
    // Still read out, still in the tooltip, no longer printed next to the pill.
    const word = row.querySelector<HTMLElement>(".row-meta .row-state-word")!;
    expect(word.textContent).toBe("Not open");
    expect(word.classList.contains("ab-visually-hidden")).toBe(true);
    expect(row.title).toBe("Not open\nClick: open as a new terminal · Ctrl+click: replace the focused terminal");
  });

  it("the session row of a host without a current status shows the last value as stale", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.setSessionRecords("h1", [{ name: "a", status: "busy", statusReason: "agent is busy" }], Date.now());
    s.markStatusStale("h1");
    const { el } = mount(s);
    const pill = el.querySelector<HTMLElement>(".row-session .row-meta .st")!;
    expect(pill.className).toBe("st st-stale");
    expect(pill.textContent).toMatch(/^As of /);
  });

  it("marks the session of the focused tile with aria-current", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b"]));
    s.setHostState("h1", "connected");
    const { el } = mount(s);
    s.openSession("h1", "b");
    s.focusTile(s.tiles[0].id);
    const rows = Array.from(el.querySelectorAll<HTMLElement>(".row-session"));
    expect(rows.map((r) => r.getAttribute("aria-current"))).toEqual([null, "true"]);
  });

  /** The nearest named group around each button of the list, "" for none. */
  const groupsOfButtons = (el: HTMLElement) =>
    Array.from(el.querySelectorAll<HTMLElement>(".sb-list button")).map((button) => [
      (button.getAttribute("aria-label") ?? button.textContent ?? "").trim(),
      button.closest('[role="group"]')?.getAttribute("aria-label") ?? "",
    ]);

  it("names hosts on toolbar groups and sessions on menu buttons, leaving rows ungrouped", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.upsertHost(host("h2", ["a"]));
    s.openSession("h1", "a");
    const { el } = mount(s);
    const card = (id: string) => ["New session", "More actions"].map((name) => [name, id]);
    const groups = groupsOfButtons(el);
    for (const id of ["h1", "h2"]) for (const button of card(id)) expect(groups).toContainEqual(button);
    for (const id of ["h1", "h2"]) expect(groups).toContainEqual([`Actions for a on ${id}`, ""]);
    // A row says its own name; in a group with that name a screen reader
    // would say it twice at every step through the list.
    for (const row of el.querySelectorAll(".row-host, .row-session")) expect(row.closest('[role="group"]')).toBeNull();
  });

  it("the buttons of a notice and of an empty list are in a group with the host's name", () => {
    const s = new AppState();
    s.upsertHost({ ...host("down"), state: "failed", error: "refused" });
    s.upsertHost(host("empty"));
    s.setSessions("empty", []);
    const { el } = mount(s);
    const group = (selector: string) => el.querySelector(selector)!.closest('[role="group"]')?.getAttribute("aria-label");
    expect(group(".host-notice .host-notice-link")).toBe("down");
    expect(group(".session-list-new")).toBe("empty");
  });

  it("the groups follow the host's new name", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el } = mount(s);
    const { hostname, port, user, keyPath, authKind } = s.hosts[0];
    s.updateHostSettings("h1", { label: "renamed", hostname, port, user, keyPath, authKind });
    const groups = groupsOfButtons(el);
    expect(groups).toContainEqual(["More actions", "renamed"]);
    expect(groups).toContainEqual(["Actions for a on renamed", ""]);
  });

  it("a row without buttons has no named group", () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1", ["a"]), state: "disconnected" });
    const { el } = mount(s);
    expect(el.querySelector(".session-menu-btn")).toBeNull();
  });

  it("a session in a tile shows the tile's number instead of the indicator, filled when focused (grid spec 2026-10-19 §7)", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b", "c"]));
    s.openSession("h1", "a");
    s.openSession("h1", "b");
    const { el } = mount(s);
    const box = (name: string) => el.querySelector<HTMLElement>(`[data-session-key="h1/${name}"] .ind-box`)!;
    expect(box("a").querySelector(".tile-number")?.textContent).toBe("1");
    expect(box("a").querySelector(".tile-number--focused")).toBeNull();
    expect(box("b").querySelector(".tile-number.tile-number--focused")?.textContent).toBe("2");
    expect(box("c").querySelector(".tile-number")).toBeNull();
    expect(box("c").querySelector(".ind.ind-closed")).not.toBeNull();
    // The word stays.
    expect(el.querySelector('[data-session-key="h1/a"] .row-state-word')?.textContent).toBe("Open");
  });

  it("a locked channel keeps the warning triangle, also in a tile", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.openSession("h1", "a");
    s.lockInput("h1", "a");
    const { el } = mount(s);
    const row = el.querySelector<HTMLElement>('[data-session-key="h1/a"]')!;
    expect(row.querySelector(".ind-warn")).not.toBeNull();
    expect(row.querySelector(".tile-number")).toBeNull();
  });

  // The number is the position + 1, not the tile's `id`: in the test above
  // the two agree. Swapping and closing separate them, and the list redraws
  // on every change.
  it("the number follows swapping, focusing and closing tiles (position + 1, not the id)", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a", "b", "c"]));
    for (const name of ["a", "b", "c"]) s.openSession("h1", name);
    const { el } = mount(s);
    const chip = (name: string) => el.querySelector<HTMLElement>(`[data-session-key="h1/${name}"] .tile-number`);
    const focusedNames = () =>
      ["a", "b", "c"].filter((name) => chip(name)?.classList.contains("tile-number--focused"));

    s.swapTiles(s.tiles[0].id, s.tiles[2].id);
    expect(["a", "b", "c"].map((name) => chip(name)?.textContent)).toEqual(["3", "2", "1"]);
    expect(focusedNames()).toEqual(["c"]);

    s.focusTile(s.tileForSession("h1/a")!.id);
    expect(focusedNames()).toEqual(["a"]);

    // "b" leaves the middle of [c, b, a]: "a" moves from 3 to 2, "c" stays 1.
    // The ids (a = 1, c = 3) say nothing of this.
    s.closeTile(s.tileForSession("h1/b")!.id);
    expect(chip("b")).toBeNull();
    expect(el.querySelector('[data-session-key="h1/b"] .ind-box .ind.ind-closed')).not.toBeNull();
    expect(["a", "c"].map((name) => chip(name)?.textContent)).toEqual(["2", "1"]);
  });

  it("while a host reconnects, a session in a tile shows its number, and the triangle again afterwards", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.openSession("h1", "a");
    s.lockInput("h1", "a");
    s.setHostState("h1", "failed", "The terminal connection was lost.");
    const { el } = mount(s);
    const row = () => el.querySelector<HTMLElement>('[data-session-key="h1/a"]')!;
    expect(row().querySelector(".ind-warn")).not.toBeNull();
    s.setHostReconnecting("h1", true);
    // Calm like the host row and the tile: the session stays "Open" and shows
    // its number.
    expect(row().querySelector(".ind-warn")).toBeNull();
    expect(row().querySelector(".tile-number")?.textContent).toBe("1");
    s.setHostReconnecting("h1", false);
    expect(row().querySelector(".ind-warn")).not.toBeNull();
    expect(row().querySelector(".tile-number")).toBeNull();
  });

  // Step 3 of the chain that picks the target host of Ctrl+Shift+N (UX spec
  // §7.9): main.ts asks the handle for the active host.
  it("activeHostId: roving focus, otherwise the focused tile, otherwise the pointer", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.upsertHost(host("h2", ["b"]));
    s.upsertHost(host("h3", ["c"]));
    const el = document.createElement("div");
    document.body.appendChild(el);
    const handle = mountSidebar(el, s, handlers());
    handles.push(handle);

    // Without focus and without a tile: the list's pointer, at first the first
    // host.
    expect(handle.activeHostId()).toBe("h1");

    s.openSession("h3", "c");
    expect(handle.activeHostId()).toBe("h3");

    // Roving focus wins (`.focus()` fires `focusin` in jsdom, which the list
    // syncs from, the same path as in the roving tests above).
    const rows = Array.from(el.querySelectorAll<HTMLElement>(".sb-list .row-host"));
    rows[1].focus();
    expect(handle.activeHostId()).toBe("h2");
  });

  // Every host card shows its toolbar (status display spec 2026-11-14 §2).
  // Reaching into the toolbar of ANOTHER host is the ordinary mouse path, not
  // only the way back from a menu: the button's host becomes the active one,
  // the toolbars' tab stop moves with it, and the action hits the host whose
  // card it is on.
  it("a button in another host's toolbar makes that host active and acts on it", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.upsertHost(host("h2", ["b"]));
    s.upsertHost(host("h3", []));
    s.setHostState("h1", "connected");
    s.setHostState("h2", "connected");
    s.setHostState("h3", "disconnected");
    s.setHostExpanded("h3", false);
    const el = document.createElement("div");
    document.body.appendChild(el);
    const h = handlers();
    const handle = mountSidebar(el, s, h);
    handles.push(handle);
    const bar = (hostId: string) =>
      el.querySelector<HTMLElement>(`.row-host[data-host-id="${hostId}"]`)!.closest(".sb-host-block")!
        .querySelector<HTMLElement>(".host-actions")!;
    const buttons = (hostId: string) => Array.from(bar(hostId).querySelectorAll<HTMLButtonElement>("button"));
    const stops = (hostId: string) => buttons(hostId).filter((button) => button.tabIndex === 0);

    // Every card has its toolbar, also the collapsed one without a connection.
    expect(el.querySelectorAll(".sb-host-block")).toHaveLength(3);
    expect(el.querySelectorAll(".sb-host-block > .host-actions")).toHaveLength(3);
    expect(buttons("h3")[0].textContent).toBe("Connect");
    expect(buttons("h1")[0].getAttribute("aria-label")).toBe("New session");

    // The list's pointer is on the session row of h1.
    el.querySelector<HTMLElement>('.row-session[data-session-key="h1/a"]')!.focus();
    expect(handle.activeHostId()).toBe("h1");
    expect(stops("h1")).toHaveLength(1);
    expect(stops("h2")).toHaveLength(0);

    // Press and click on "New session" of h2, as the mouse does it.
    const newSession = buttons("h2")[0];
    newSession.focus();
    newSession.click();

    expect(h.onNewSession).toHaveBeenCalledTimes(1);
    expect(h.onNewSession).toHaveBeenCalledWith("h2");
    expect(handle.activeHostId()).toBe("h2");
    expect(stops("h2")).toEqual([newSession]);
    expect(stops("h1")).toHaveLength(0);
    // The list's tab stop is the host row of h2.
    expect(el.querySelector<HTMLElement>('.row-host[data-host-id="h2"]')!.tabIndex).toBe(0);
    expect(el.querySelector<HTMLElement>('.row-session[data-session-key="h1/a"]')!.tabIndex).toBe(-1);

    // The same on the collapsed card: "Connect" hits h3.
    buttons("h3")[0].focus();
    buttons("h3")[0].click();
    expect(h.onConnectHost).toHaveBeenCalledWith("h3");
    expect(handle.activeHostId()).toBe("h3");
  });

  it("offers one retry path on a failed host and keeps the host menu available", () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1"), state: "failed", error: "Connection lost" });
    const { el, h } = mount(s);
    expect(el.querySelector(".host-actions")!.textContent).not.toContain("Connect");
    expect(moreButton(el, "h1")).not.toBeNull();
    el.querySelector<HTMLButtonElement>(".host-notice .host-notice-link")!.click();
    expect(h.onConnectHost).toHaveBeenCalledExactlyOnceWith("h1", undefined);
  });

  it("offers a primary action appropriate to the host state", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const el = document.createElement("div");
    document.body.appendChild(el);
    handles.push(mountSidebar(el, s, handlers()));
    // Queried again: every change of state rebuilds the toolbar.
    const toggle = () => el.querySelector<HTMLButtonElement>(".sb-host-block > .host-actions button")!;

    for (const [state, word] of [
      ["connecting", "Disconnect"],
      ["connected", "New session"],
      ["failed", "More actions"],
      ["disconnected", "Connect"],
      ["connected", "New session"],
    ] as const) {
      s.setHostState("h1", state);
      expect(toggle().getAttribute("aria-label") ?? toggle().textContent, state).toBe(word);
    }
  });

  // "Edit" and "Remove" must never fall back to the active host: the menu is
  // on every card, also on one that is not active.
  it("Edit and Remove in the menu of a host that is not active hit that host", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.upsertHost(host("h2", ["b"]));
    s.setHostState("h1", "connected");
    s.setHostState("h2", "connected");
    const el = document.createElement("div");
    document.body.appendChild(el);
    const h = handlers();
    const handle = mountSidebar(el, s, h);
    handles.push(handle);
    const menuItem = (label: string) =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) => item.textContent === label)!;
    const focusRowOfH1 = () => el.querySelector<HTMLElement>('.row-session[data-session-key="h1/a"]')!.focus();

    focusRowOfH1();
    expect(handle.activeHostId()).toBe("h1");
    moreButton(el, "h2").click();
    menuItem("Edit…").click();
    expect(h.onEditHost).toHaveBeenCalledTimes(1);
    expect(h.onEditHost).toHaveBeenCalledWith("h2");

    focusRowOfH1();
    expect(handle.activeHostId()).toBe("h1");
    moreButton(el, "h2").click();
    menuItem("Remove…").click();
    const confirm = el.querySelector<HTMLElement>(".host-confirm-remove")!;
    expect(confirm.closest(".sb-host-block")!.querySelector(".row-host")!.getAttribute("data-host-id")).toBe("h2");
    Array.from(confirm.querySelectorAll("button")).find((button) => button.textContent === "Remove")!.click();
    expect(h.onRemoveHost).toHaveBeenCalledTimes(1);
    expect(h.onRemoveHost).toHaveBeenCalledWith("h2");
  });
});

// A press in the list holds a redraw back until its click (`frozenHostId`
// flags the running press). The tests see the press through that: a
// notification during it changes the list only after its end. jsdom does not
// focus on a press by itself: the tests do what the browser does and call
// `focus()`.
describe("mountSidebar: a press in the list does not move the rows", () => {
  function setup(): {
    el: HTMLElement;
    s: AppState;
    h: ReturnType<typeof handlers>;
    handle: SidebarHandle;
    row: HTMLElement;
  } {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.upsertHost(host("h2", ["b"]));
    s.openSession("h1", "a");
    s.openSession("h2", "b");
    s.focusTile(s.tileForSession("h2/b")!.id);
    const { el, h } = mount(s);
    const handle = handles[handles.length - 1];
    return { el, s, h, handle, row: el.querySelector<HTMLElement>('[data-session-key="h1/a"]')! };
  }

  /** Does the list show the session `key`? After a notification that adds
   * it, `false` means the redraw is still held back by a press. */
  function shows(el: HTMLElement, key: string): boolean {
    return el.querySelector(`[data-session-key="${key}"]`) !== null;
  }

  function pointer(type: string, target: EventTarget, button = 0): void {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button }));
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Every host card shows its toolbar (status display spec 2026-11-14 §2), so
  // a mark of the active host, of the block that held the focus or of the
  // running press would style nothing; the sidebar sets none.
  it("sets no class for the active host, the held block or the running press", () => {
    const { el } = setup();
    const marks = () =>
      Array.from(el.querySelectorAll(".sb-host-block--active, .sb-host-block--held, .sb-list--pressing"));
    el.querySelector<HTMLElement>('[data-session-key="h1/a"]')!.focus();
    const other = el.querySelector<HTMLElement>('[data-session-key="h2/b"]')!;
    pointer("pointerdown", other);
    other.focus();
    expect(marks()).toEqual([]);
    pointer("pointerup", window);
    vi.advanceTimersByTime(0);
    expect(marks()).toEqual([]);
  });

  it("activeHostId follows the focus at once, also during a press", () => {
    const { handle, row } = setup();
    // Precondition: the focused tile belongs to h2.
    expect(handle.activeHostId()).toBe("h2");

    pointer("pointerdown", row);
    row.focus();
    expect(document.activeElement).toBe(row);
    expect(handle.activeHostId()).toBe("h1");
  });

  // The release arrives at the window and the click follows in the same task;
  // only after that does the held-back redraw catch up.
  it("with the mouse the press ends in the timer after the release", () => {
    const { el, s, row } = setup();
    pointer("pointerdown", row);
    row.focus();
    s.setSessions("h2", ["b", "c"]);
    pointer("pointerup", window);
    expect(shows(el, "h2/c")).toBe(false);
    vi.advanceTimersByTime(0);
    expect(shows(el, "h2/c")).toBe(true);
  });

  // Chromium sends no click if the pressed row leaves the document before the
  // release: not to the old row, not to the rebuilt one, not to the list
  // (measured with Edge 157). A redraw during the press therefore waits until
  // after the click. jsdom does not derive the click from the pointer events;
  // the test checks that the pressed row stays in the document until the
  // click is through.
  it("a redraw during the press waits until after the click; the pressed row stays in the document", () => {
    const { el, s, h, row } = setup();
    pointer("pointerdown", row);
    row.focus();

    s.setSessions("h2", ["b", "c"]);
    expect(row.isConnected).toBe(true);
    expect(el.querySelector('[data-session-key="h2/c"]')).toBeNull();

    pointer("pointerup", window);
    row.click();
    expect(h.onOpenSession).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(0);
    // Now the list catches up, and the focus is on the row of h1 again.
    expect(el.querySelector('[data-session-key="h2/c"]')).not.toBeNull();
    expect((document.activeElement as HTMLElement | null)?.dataset.sessionKey).toBe("h1/a");
  });

  it("without a press, a notification redraws at once", () => {
    const { el, s } = setup();
    s.setSessions("h2", ["b", "c"]);
    expect(el.querySelector('[data-session-key="h2/c"]')).not.toBeNull();
  });

  // Otherwise a release that never arrives would keep the list out of date.
  it("a press holds a redraw back for at most two seconds", () => {
    const { el, s, row } = setup();
    pointer("pointerdown", row);
    row.focus();
    s.setSessions("h2", ["b", "c"]);
    vi.advanceTimersByTime(1999);
    expect(el.querySelector('[data-session-key="h2/c"]')).toBeNull();
    vi.advanceTimersByTime(1);
    expect(el.querySelector('[data-session-key="h2/c"]')).not.toBeNull();
    // The press itself goes on: the next notification waits again.
    s.setSessions("h2", ["b", "c", "d"]);
    expect(shows(el, "h2/d")).toBe(false);
  });

  it("several notifications during a press redraw once afterwards", () => {
    const { el, s, row } = setup();
    pointer("pointerdown", row);
    row.focus();
    s.setSessions("h2", ["b", "c"]);
    s.setSessions("h2", ["b", "c", "d"]);
    const list = el.querySelector(".sb-list")!;
    const replace = vi.spyOn(list, "replaceChildren");
    pointer("pointerup", window);
    vi.advanceTimersByTime(0);
    expect(replace).toHaveBeenCalledOnce();
    expect(el.querySelector('[data-session-key="h2/d"]')).not.toBeNull();
  });

  // A tap delivers the focus change and the click only after the `pointerup`;
  // the redraw waits for the click then as well.
  it("on a tap the redraw waits for its click", () => {
    const { el, s, row } = setup();
    row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "touch" }));
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerType: "touch" }));
    row.focus();
    s.setSessions("h2", ["b", "c"]);
    vi.advanceTimersByTime(100);
    expect(row.isConnected).toBe(true);
    row.click();
    vi.advanceTimersByTime(0);
    expect(el.querySelector('[data-session-key="h2/c"]')).not.toBeNull();
  });

  it("after dispose, a held redraw draws nothing", () => {
    const { el, s, handle, row } = setup();
    pointer("pointerdown", row);
    row.focus();
    s.setSessions("h2", ["b", "c"]);
    // The list itself, not `el`: `dispose()` empties `el`, and a late redraw
    // would build into the detached list.
    const list = el.querySelector(".sb-list")!;
    const replace = vi.spyOn(list, "replaceChildren");
    handle.dispose();
    vi.advanceTimersByTime(5000);
    expect(replace).not.toHaveBeenCalled();
  });

  // With touch and pen, Chromium delivers the focus change and the click only
  // from the tap gesture, after the `pointerup`. If the redraw caught up there
  // already, it would move the rows before the click.
  it.each(["touch", "pen"])("a tap by %s catches up only after its click", (pointerType) => {
    const { el, s, h, row } = setup();
    row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType }));
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerType }));
    vi.advanceTimersByTime(0);
    // Only now does the row take the focus: the press still runs.
    row.focus();
    s.setSessions("h2", ["b", "c"]);
    expect(shows(el, "h2/c")).toBe(false);

    row.click();
    expect(h.onOpenSession).toHaveBeenCalled();
    expect(shows(el, "h2/c")).toBe(false);
    vi.advanceTimersByTime(0);
    expect(shows(el, "h2/c")).toBe(true);
  });

  it("a tap without a click, a drag for instance, catches up after a short delay", () => {
    const { el, s, row } = setup();
    row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "touch" }));
    row.focus();
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerType: "touch" }));
    s.setSessions("h2", ["b", "c"]);
    vi.advanceTimersByTime(499);
    expect(shows(el, "h2/c")).toBe(false);
    vi.advanceTimersByTime(1);
    expect(shows(el, "h2/c")).toBe(true);
  });

  it("a press that ends with pointercancel catches up as well", () => {
    const { el, s, row } = setup();
    pointer("pointerdown", row);
    row.focus();
    s.setSessions("h2", ["b", "c"]);
    expect(shows(el, "h2/c")).toBe(false);

    pointer("pointercancel", window);
    vi.advanceTimersByTime(0);
    expect(shows(el, "h2/c")).toBe(true);
  });

  it("drops a pressed kill confirmation if the same host ID now targets another server", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["same"]));
    const { el, h } = mount(s);
    endCommand(el).click();
    const confirm = el.querySelector<HTMLButtonElement>(".session-confirm-kill .host-confirm-btn-danger")!;
    pointer("pointerdown", confirm);
    s.upsertHost({ ...host("h1", ["same"]), hostname: "new.example" });
    expect(el.querySelector(".session-confirm-kill")).toBeNull();
    pointer("pointerup", window);
    confirm.click();
    vi.advanceTimersByTime(0);
    expect(h.onKillSession).not.toHaveBeenCalled();
  });

  it("only the primary button starts a press; after another one a notification redraws at once", () => {
    const { el, s, row } = setup();
    pointer("pointerdown", row, 2);
    row.focus();
    s.setSessions("h2", ["b", "c"]);
    expect(shows(el, "h2/c")).toBe(true);
  });

  /** A click as the browser delivers it: press, focus, release at the window,
   * click, then the timer of the catch-up. */
  function clickLikeBrowser(target: HTMLElement): void {
    pointer("pointerdown", target);
    target.focus();
    pointer("pointerup", window);
    target.click();
    vi.advanceTimersByTime(0);
  }

  // The `⋯` menu is attached to the sidebar, not to the list. When it takes
  // the focus after the click, the active host must not fall back to the
  // host of the focused tile as if there were no focus in the list.
  it("a click on ⋯ leaves the menu's host active after the catch-up, not the tile's", () => {
    const { el, handle } = setup();
    clickLikeBrowser(el.querySelector<HTMLElement>('.row-host[data-host-id="h1"]')!);
    expect(handle.activeHostId()).toBe("h1");

    clickLikeBrowser(moreButton(el, "h1"));
    // The menu is open and has the focus.
    expect(document.activeElement?.closest('[role="menu"]')).not.toBeNull();
    expect(handle.activeHostId()).toBe("h1");
  });

  it("a redraw with the ⋯ menu open also keeps its host active", () => {
    const { el, s, handle } = setup();
    el.querySelector<HTMLElement>('.row-host[data-host-id="h1"]')!.focus();
    moreButton(el, "h1").click();
    expect(document.activeElement?.closest('[role="menu"]')).not.toBeNull();

    s.setSessions("h2", ["b", "c"]);
    expect(el.querySelector('[data-session-key="h2/c"]')).not.toBeNull();
    expect(document.activeElement?.closest('[role="menu"]')).not.toBeNull();
    expect(handle.activeHostId()).toBe("h1");
  });

  // If the release got lost (Alt+Tab in the middle of a press), the redraw
  // would otherwise wait until the next release.
  it("a press also ends when the window loses the focus", () => {
    const { el, s, row } = setup();
    pointer("pointerdown", row);
    row.focus();
    s.setSessions("h2", ["b", "c"]);
    expect(shows(el, "h2/c")).toBe(false);

    window.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(0);
    expect(shows(el, "h2/c")).toBe(true);
  });

  // The press itself moves the focus (from the terminal to the row, say), and
  // the element that gives it up gets a `blur`. If that ended the press, the
  // redraw would catch up before the release.
  it("the focus change of the press itself does not end it, only the window losing the focus does", () => {
    const { el, s, row } = setup();
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();

    pointer("pointerdown", row);
    row.focus();
    vi.advanceTimersByTime(0);
    s.setSessions("h2", ["b", "c"]);
    expect(shows(el, "h2/c")).toBe(false);

    pointer("pointerup", window);
    vi.advanceTimersByTime(0);
    expect(shows(el, "h2/c")).toBe(true);
  });

  // --- A press next to a host notice -----------------------------------------

  /** Three hosts without a tile; h2 has failed and shows its notice with a
   * password field, "Retry" and "Details". h1 has the roving pointer. */
  function setupNotice(): { el: HTMLElement; s: AppState; h: ReturnType<typeof handlers>; block: (id: string) => HTMLElement } {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.upsertHost({
      ...host("h2"),
      state: "failed",
      error: "Wrong password for this account.",
      errorCode: "password_required",
      authKind: "password",
    });
    s.upsertHost(host("h3", ["c"]));
    const { el, h } = mount(s);
    const block = (id: string) =>
      el.querySelector<HTMLElement>(`.row-host[data-host-id="${id}"]`)!.closest<HTMLElement>(".sb-host-block")!;
    return { el, s, h, block };
  }

  function buttonIn(block: HTMLElement, text: string): HTMLButtonElement {
    return Array.from(block.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === text)!;
  }

  // A field of the notice does not move the roving pointer; the press on
  // "Retry" takes the focus from that field to the button.
  it("a press on Retry with the focus in the notice's field reaches its click", () => {
    const { el, s, h, block } = setupNotice();
    block("h2").querySelector<HTMLInputElement>("input[name=password]")!.focus();

    const retry = buttonIn(block("h2"), "Retry");
    pointer("pointerdown", retry);
    retry.focus();

    // The redraw waits until after the click: the pressed button stays.
    s.setSessions("h1", ["a", "a2"]);
    expect(retry.isConnected).toBe(true);
    expect(shows(el, "h1/a2")).toBe(false);

    pointer("pointerup", window);
    retry.click();
    expect(h.onConnectHost).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(0);
    expect(shows(el, "h1/a2")).toBe(true);
  });

  // The focus is in h2's notice, and the press is on a row further down: the
  // redraw waits across the focus change until after the click.
  it("a press below a notice holds a redraw back until after the click; the focus stays on the pressed row", () => {
    const { el, s, block } = setupNotice();
    buttonIn(block("h2"), "Details").focus();

    const below = el.querySelector<HTMLElement>('[data-session-key="h3/c"]')!;
    pointer("pointerdown", below);
    below.focus();

    // The redraw waits until after the click: the pressed row stays.
    s.setSessions("h1", ["a", "a2"]);
    expect(below.isConnected).toBe(true);
    expect(shows(el, "h1/a2")).toBe(false);

    pointer("pointerup", window);
    below.click();
    vi.advanceTimersByTime(0);
    expect(shows(el, "h1/a2")).toBe(true);
    expect((document.activeElement as HTMLElement | null)?.dataset.sessionKey).toBe("h3/c");
  });

  // A press on the list's scroll bar (the target is the list itself) or into
  // a `select` does not reliably get its release to the window; the redraw
  // would then wait the full two seconds.
  it("a press on the list itself, its scroll bar, holds no redraw back", () => {
    const { el, s } = setup();
    pointer("pointerdown", el.querySelector<HTMLElement>(".sb-list")!);
    s.setSessions("h2", ["b", "c"]);
    expect(shows(el, "h2/c")).toBe(true);
  });

  it("a press into a select holds no redraw back", async () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1", ["a"]), authKind: "agent" });
    s.setControlState("h1", { generation: 2, state: "degraded", message: "Control unavailable" });
    // As in "explicit control repair": without this callback there is no
    // button.
    const withRepair = { ...handlers(), onRepairControl: vi.fn() };
    const { el } = mount(s, withRepair);
    el.querySelector<HTMLButtonElement>(".control-notice button")!.click();
    await Promise.resolve();
    await Promise.resolve();
    const select = el.querySelector<HTMLSelectElement>(".sb-list select")!;
    expect(select).not.toBeNull();

    pointer("pointerdown", select);
    s.setSessions("h1", ["a", "b"]);
    expect(shows(el, "h1/b")).toBe(true);
  });

  // Between the two clicks of a double click the held-back redraw catches up,
  // and if the rows moved, the second click would hit the neighbouring row. A second
  // click (detail 2) does nothing in the list; a click from the keyboard has
  // detail 0 and still acts.
  it("a double click acts once; a click from the keyboard still acts", () => {
    const { el, h, row } = setup();
    clickLikeBrowser(row);
    expect(h.onOpenSession).toHaveBeenCalledOnce();

    const other = el.querySelector<HTMLElement>('[data-session-key="h2/b"]')!;
    other.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    expect(h.onOpenSession).toHaveBeenCalledOnce();

    other.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 }));
    expect(h.onOpenSession).toHaveBeenCalledTimes(2);
    expect(h.onOpenSession).toHaveBeenLastCalledWith("h2", "b", { replace: false });
  });

  // --- The second press of a double click ------------------------------------

  /** A `mousedown` as in the browser: without `preventDefault` the target
   * takes the focus. jsdom does not do that by itself. */
  function mousedownLikeBrowser(target: HTMLElement, detail: number): MouseEvent {
    const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail });
    target.dispatchEvent(event);
    if (!event.defaultPrevented) target.focus();
    return event;
  }

  // The second click of a double click does nothing (see above), but its
  // press would still take the focus: the element under it, after the
  // catch-up the neighbouring row or "New session". Typed letters would then
  // move the list's pointer, and Enter would act on that row.
  it("on a double click the second press takes no focus and does not act; the focus stays where the first click put it", () => {
    const { el, h, row } = setup();
    clickLikeBrowser(row);
    expect(h.onOpenSession).toHaveBeenCalledOnce();
    // As in the app: the click puts the focus into the terminal of the chosen
    // tile.
    const terminal = document.createElement("textarea");
    document.body.appendChild(terminal);
    terminal.focus();

    // After the catch-up, the neighbouring row is under the second press.
    const neighbour = el.querySelector<HTMLElement>('[data-session-key="h2/b"]')!;
    pointer("pointerdown", neighbour);
    const press = mousedownLikeBrowser(neighbour, 2);
    pointer("pointerup", window);
    neighbour.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    vi.advanceTimersByTime(0);

    expect(press.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(terminal);
    expect(h.onOpenSession).toHaveBeenCalledOnce();
  });

  it("a second press on a row, another row or a toolbar button takes no focus", () => {
    const { el, row } = setup();
    const bar = el.querySelector<HTMLElement>('.row-host[data-host-id="h2"]')!
      .closest(".sb-host-block")!.querySelector<HTMLButtonElement>(".host-actions button")!;
    for (const target of [row, el.querySelector<HTMLElement>('[data-session-key="h2/b"]')!, bar]) {
      const before = document.activeElement;
      expect(mousedownLikeBrowser(target, 2).defaultPrevented, target.className).toBe(true);
      expect(document.activeElement, target.className).toBe(before);
    }
  });

  it("a first press (detail 1) takes the focus as usual", () => {
    const { row } = setup();
    expect(mousedownLikeBrowser(row, 1).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(row);
  });

  // Text that styles.css keeps selectable (`user-select: text`, in the
  // selector list of the rule after `html, body`) keeps its second press: a
  // double and triple click select the word and the line there. Only the
  // stylesheet has the answer, so the test loads the real one. jsdom computes
  // `user-select` from it but, as the CSS specification says, does not
  // inherit it: an element inside selectable text has `auto` itself, so the
  // check walks upwards.
  it("keeps a second press on selectable text of the notice, but not on a row", () => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.appendChild(style);
    try {
      const s = new AppState();
      s.upsertHost(host("h1", ["a"]));
      s.setControlState("h1", { generation: 2, state: "degraded", message: "Control unavailable" });
      const { el } = mount(s);
      const notice = el.querySelector<HTMLElement>(".control-notice")!;
      buttonIn(notice, "Details").click();
      const detail = notice.querySelector<HTMLElement>(".host-notice-detail")!;
      expect(detail.hidden).toBe(false);
      expect(getComputedStyle(detail).getPropertyValue("user-select")).toBe("text");
      expect(mousedownLikeBrowser(detail, 2).defaultPrevented).toBe(false);

      // An element inside, as markup in the text would be.
      const inner = document.createElement("span");
      inner.textContent = "unavailable";
      detail.appendChild(inner);
      expect(getComputedStyle(inner).getPropertyValue("user-select")).toBe("auto");
      expect(mousedownLikeBrowser(inner, 2).defaultPrevented).toBe(false);

      const row = el.querySelector<HTMLElement>('[data-session-key="h1/a"]')!;
      expect(mousedownLikeBrowser(row, 2).defaultPrevented).toBe(true);
    } finally {
      style.remove();
    }
  });

  // In the field the second press belongs to the text: a double click selects
  // a word.
  it("keeps a second press into the password field of the notice", () => {
    const { block } = setupNotice();
    const password = block("h2").querySelector<HTMLInputElement>("input[name=password]")!;
    expect(mousedownLikeBrowser(password, 2).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(password);
  });

  it("after dispose() the list no longer catches a second press", () => {
    const { row } = setup();
    handles.pop()!.dispose();
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 2 });
    row.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(false);
  });

  it("removes the listeners on the window on dispose()", () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    try {
      const s = new AppState();
      s.upsertHost(host("h1", ["a"]));
      const el = document.createElement("div");
      document.body.appendChild(el);
      mountSidebar(el, s, handlers()).dispose();
      for (const type of ["pointerup", "pointercancel", "blur"]) {
        const registered = add.mock.calls.filter(([t]) => t === type).map(([, fn]) => fn);
        expect(registered, type).toHaveLength(1);
        expect(remove.mock.calls.some(([t, fn]) => t === type && fn === registered[0]), type).toBe(true);
      }
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });
});

describe("mountSidebar: session menu", () => {
  it("names its target, keeps the status and makes closing the first command", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.openSession("h1", "a");
    const { el, h } = mount(s);
    const trigger = el.querySelector<HTMLButtonElement>(".session-menu-btn")!;
    expect(trigger.getAttribute("aria-label")).toBe("Actions for a on h1");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    trigger.click();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const menu = el.querySelector(".sb-menu")!;
    expect(menu.getAttribute("aria-label")).toBe("a on h1");
    const items = Array.from(menu.querySelectorAll("button"));
    expect(items.map((item) => item.textContent)).toEqual(["Close terminal", "End session…"]);
    expect(document.activeElement).toBe(items[0]);
    expect(el.querySelector(".row-session .row-meta")).not.toBeNull();
    items[0].click();
    expect(h.onCloseSession).toHaveBeenCalledExactlyOnceWith("h1", "a", "app");
    expect(h.onKillSession).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });

  it("returns to the right host and session after dismissing a menu with Escape", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["same"]));
    s.upsertHost(host("h2", ["same"]));
    const { el } = mount(s);
    const handle = handles[handles.length - 1];
    const trigger = el.querySelectorAll<HTMLButtonElement>(".session-menu-btn")[1];
    trigger.click();
    expect(handle.activeHostId()).toBe("h2");
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.activeElement).toBe(trigger);
    expect(handle.activeHostId()).toBe("h2");
    expect(el.querySelector<HTMLElement>('[data-session-key="h2/same"]')!.tabIndex).toBe(0);
  });

  it("survives a normal refresh but closes on replacement by a namesake", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.setSessionRecords("h1", [{ name: "a", sessionId: 7 }], Date.now());
    const { el, h } = mount(s);
    const end = endCommand(el);
    s.setSessionRecords("h1", [{ name: "a", sessionId: 7, status: "busy" }], Date.now());
    expect(document.activeElement).toBe(end);
    s.setSessionRecords("h1", [{ name: "a", sessionId: 8 }], Date.now());
    expect(el.querySelector(".sb-menu")).toBeNull();
    end.click();
    expect(el.querySelector(".session-confirm-kill")).toBeNull();
    expect(h.onKillSession).not.toHaveBeenCalled();
  });

  it("gives host and session names a title, so that a cut-off name stays readable", () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1", ["deploy log 2"]), label: "192.0.2.20" });
    const { el } = mount(s);

    expect(el.querySelector<HTMLElement>(".row-host .row-label")!.title).toBe("192.0.2.20");
    // The hint is on the name too, which covers most of the row: its own
    // `title` would otherwise hide the row's.
    expect(el.querySelector<HTMLElement>(".row-session .row-label")!.title).toBe(
      "deploy log 2\nClick: open as a new terminal · Ctrl+click: replace the focused terminal",
    );
  });

  it("keeps the End session question a child of the row, after the actions", () => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    const { el } = mount(s);

    endCommand(el).click();
    const wrap = el.querySelector<HTMLElement>(".sb-session-row")!;
    expect(Array.from(wrap.children).map((c) => c.className.split(" ")[0])).toEqual([
      "ab-row",
      "session-menu-btn",
      "host-confirm-remove",
    ]);
    expect(wrap.querySelector(".session-confirm-kill")).not.toBeNull();
  });
});

describe("mountSidebar: New session only on a connected host", () => {
  function actionButtons(el: HTMLElement): HTMLButtonElement[] {
    return Array.from(el.querySelectorAll<HTMLButtonElement>(".host-actions button"));
  }
  function press(key: string): void {
    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  }

  it("shows New session once connected", () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1"), state: "disconnected" });
    const { el } = mount(s);
    expect(actionButtons(el).some((b) => b.getAttribute("aria-label") === "New session")).toBe(false);
    s.setHostState("h1", "connected");
    expect(actionButtons(el)[0].getAttribute("aria-label")).toBe("New session");
    expect(actionButtons(el)[0].disabled).toBe(false);
  });

  it("moves directly between Connect and More actions with a single tab stop", () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1"), state: "disconnected" });
    const { el } = mount(s);
    const [toggle, more] = actionButtons(el);

    toggle.focus();
    press("ArrowRight");
    expect(document.activeElement).toBe(more);
    press("ArrowLeft");
    expect(document.activeElement).toBe(toggle);
    press("End");
    expect(document.activeElement).toBe(more);
    press("Home");
    expect(document.activeElement).toBe(toggle);

    expect(actionButtons(el).filter((b) => b.tabIndex === 0)).toEqual([toggle]);
  });
});


describe("mountSidebar: inventory freshness", () => {
  const LIST_EXPLANATION = "Couldn't load the session list. Retry — your terminals keep working.";

  it("shows an initial list failure independently of Online and retries only the list", () => {
    const state = new AppState();
    state.upsertHost(host("a"));
    state.setSessionListError("a", { message: "List permission denied" });
    const { el, h } = mount(state);
    const notice = el.querySelector(".session-list-notice")!;
    expect(notice.textContent).toContain("Session list unavailable");
    // UX spec §10: the sentence is visible, the raw text only behind "Details".
    expect(notice.querySelector(".host-notice-message")!.textContent).toBe(LIST_EXPLANATION);
    const detail = notice.querySelector<HTMLElement>(".host-notice-detail")!;
    expect(detail.textContent).toBe("List permission denied");
    expect(detail.hidden).toBe(true);
    expect(el.textContent).not.toContain("No sessions");
    expect(el.querySelector(".state-pill")!.textContent).toContain("Online");
    expect(notice.querySelector("input")).toBeNull();
    notice.querySelector<HTMLButtonElement>("button")!.click();
    expect(h.onReloadSessions).toHaveBeenCalledExactlyOnceWith("a");
    expect(h.onConnectHost).not.toHaveBeenCalled();
    state.setSessions("a", []);
    expect(el.querySelector(".session-list-notice")).toBeNull();
    expect(el.querySelector(".session-list-hint")!.textContent).toBe("No sessions");
  });

  it("keeps last-success time and session rows visible when a reload fails", () => {
    const state = new AppState();
    state.upsertHost(host("a"));
    state.setSessions("a", ["one", "two"]);
    const lastSuccess = state.sessionListForHost("a").lastSuccessAt!;
    const { el } = mount(state);
    state.setSessionListError("a", { message: "Incomplete response" });
    const notice = el.querySelector(".session-list-notice")!;
    expect(notice.textContent).toContain("Session list out of date");
    expect(notice.querySelector("time")!.dateTime).toBe(new Date(lastSuccess).toISOString());
    expect(el.querySelectorAll(".sb-session-row")).toHaveLength(2);
    state.setSessions("a", ["one", "two"]);
    expect(el.querySelector(".session-list-notice")).toBeNull();
  });

  it("does not present an unloaded or reconnected list as confirmed empty", () => {
    const state = new AppState();
    state.upsertHost(host("a"));
    const { el } = mount(state);
    expect(el.querySelector(".session-list-hint")!.textContent).toBe("Sessions have not been loaded yet.");
    state.setSessions("a", []);
    expect(el.querySelector(".session-list-hint")!.textContent).toBe("No sessions");
    state.setRuntimeId("a", "different-runtime");
    expect(el.querySelector(".session-list-hint")!.textContent).not.toBe("No sessions");
  });

  // First-run spec 2026-11-15 §2: under a confirmed empty list the next step
  // is there with its word. On the phone, after the first connect, it is the
  // only labelled way to the first session.
  it("offers 'New session' by name under a confirmed empty list, and only there", () => {
    const state = new AppState();
    state.upsertHost(host("a"));
    const { el, h } = mount(state);
    // Not loaded yet: no offer, the list might have sessions.
    expect(el.querySelector(".session-list-new")).toBeNull();

    state.setSessions("a", []);
    const start = el.querySelector<HTMLButtonElement>(".session-list-empty > .session-list-new")!;
    expect(start.textContent).toBe("New session");
    expect(start.type).toBe("button");
    expect(start.dataset.focusKey).toBe("host:a:startSession");
    expect(start.previousElementSibling?.textContent).toBe("No sessions");
    start.click();
    expect(h.onNewSession).toHaveBeenCalledExactlyOnceWith("a");

    // After a reconnect, the list no longer counts as confirmed empty.
    state.setRuntimeId("a", "different-runtime");
    expect(el.querySelector(".session-list-new")).toBeNull();
  });

  it("drops the 'New session' offer as soon as the host has a session, and for a collapsed host", () => {
    const state = new AppState();
    state.upsertHost(host("a"));
    state.setSessions("a", []);
    const { el } = mount(state);
    expect(el.querySelector(".session-list-new")).not.toBeNull();

    state.setSessions("a", ["one"]);
    expect(el.querySelector(".session-list-new")).toBeNull();

    state.setSessions("a", []);
    state.setHostExpanded("a", false);
    expect(el.querySelector(".session-list-new")).toBeNull();
  });

  it("keeps the backend text of a list failure behind Details and in the diagnostics", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: { writeText }, configurable: true, writable: true,
    });
    const raw = "The SSH command failed (read, timeout).";
    const state = new AppState();
    state.upsertHost(host("a"));
    state.setSessions("a", ["one"]);
    state.setSessionListError("a", { code: "command_timeout", message: raw });
    const { el } = mount(state);
    const notice = el.querySelector<HTMLElement>(".session-list-notice")!;
    expect(notice.querySelector(".host-notice-message")!.textContent).toBe(LIST_EXPLANATION);
    // The raw text is visible nowhere, only in the hidden detail.
    const shown = Array.from(notice.querySelectorAll<HTMLElement>("*"))
      .filter((node) => node.closest("[hidden]") === null && node.childElementCount === 0)
      .map((node) => node.textContent ?? "");
    expect(shown.some((text) => text.includes(raw))).toBe(false);
    const details = Array.from(notice.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Details")!;
    details.click();
    expect(notice.querySelector<HTMLElement>(".host-notice-detail")!.hidden).toBe(false);
    Array.from(notice.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Copy diagnostics")!.click();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`command_timeout\n${raw}`));
  });

  // A shell that writes into every answer makes the backend refuse the list.
  // "Retry" alone never helps then: the sentence says what to do on the host,
  // and the raw text with the quoted line stays behind "Details". Text on
  // standard output and messages or empty lines get different sentences.
  it("names the shell startup file when the host's shell writes into the answers", () => {
    const cases = [
      {
        code: "shell_stdout",
        raw: "The host's shell prints text on every SSH command (it starts with \"Welcome to build-box!\"), so the app cannot read exact answers.",
        quoted: "Welcome to build-box!",
        sentence: "This host's shell prints text on every SSH command, so the session list can't be read. Remove that output from the shell startup file (for example ~/.bashrc or ~/.zshenv), then use 'Retry'.",
      },
      {
        code: "shell_output",
        raw: "The host's shell prints messages on every SSH command (it starts with \"stty: 'standard input': Inappropriate ioctl for device\"), so the app cannot read exact answers.",
        quoted: "Inappropriate ioctl for device",
        sentence: "This host's shell prints messages or empty lines on every SSH command, so the session list can't be read. Remove that output from the shell startup file (for example ~/.bashrc or ~/.zshenv), then use 'Retry'.",
      },
    ];
    for (const { code, raw, quoted, sentence } of cases) {
      for (const socket of ["app", "default"] as const) {
        const state = new AppState();
        state.upsertHost(host("a"));
        state.setSessionListError("a", { code, message: raw }, socket);
        const { el } = mount(state);
        const notice = el.querySelector<HTMLElement>(".session-list-notice")!;
        expect(notice.querySelector(".host-notice-message")!.textContent).toBe(sentence);
        // The sentence names the button below it by its label.
        expect(Array.from(notice.querySelectorAll("button")).map((b) => b.textContent)).toContain("Retry");
        expect(notice.querySelector<HTMLElement>(".host-notice-detail")!.textContent).toContain(quoted);
      }
    }
  });

  // With text on standard output (`shell_stdout`), tmux would create a
  // session whose confirmation the app cannot read: "New session" is blocked
  // and says why. Messages only on standard error (`shell_output`) block
  // nothing: creating works there, and on an empty host it is the only way.
  // An error only on the standard socket blocks nothing either.
  it("blocks New session only while the shell prints on standard output", () => {
    const h = handlers();
    const newSession = (code: string, socket: "app" | "default") => {
      const state = new AppState();
      state.upsertHost(host("a"));
      state.setSessionListError("a", { code, message: "x" }, socket);
      const { el } = mount(state, h);
      return el.querySelector<HTMLButtonElement>('.host-actions [aria-label="New session"]')!;
    };
    const reason = "New session isn't possible while this host's shell prints text on every SSH command.";
    const blocked = newSession("shell_stdout", "app");
    // Blocked, but focusable (`aria-disabled`): the keyboard reaches it, and a
    // screen reader hears the reason through `aria-describedby`; `title`
    // shows it to the pointer.
    expect(blocked.disabled).toBe(false);
    expect(blocked.getAttribute("aria-disabled")).toBe("true");
    expect(blocked.title).toBe(reason);
    expect(document.getElementById(blocked.getAttribute("aria-describedby") ?? "")?.textContent).toBe(reason);
    blocked.click();
    expect(h.onNewSession).not.toHaveBeenCalled();
    for (const open of [newSession("shell_output", "app"), newSession("shell_stdout", "default")]) {
      expect(open.disabled).toBe(false);
      expect(open.hasAttribute("aria-disabled")).toBe(false);
      expect(open.hasAttribute("aria-describedby")).toBe(false);
    }
  });

  // Host platforms spec 2026-12-12 §4.3: a list refused as a Windows host's
  // names the system, "Retry" is left out (the connection keeps the system it
  // found), and "New session" is blocked with its own reason.
  it("names a Windows host and blocks New session there", () => {
    const cases = [
      {
        code: "windows_host",
        sentence:
          "The app sent a command meant for Linux and macOS to this Windows host.",
        reason: "New session isn't possible here: the app sent a command meant for Linux and macOS to this Windows host.",
      },
    ];
    for (const { code, sentence, reason } of cases) {
      const h = handlers();
      const state = new AppState();
      state.upsertHost(host("a"));
      state.setSessionListError("a", { code, message: "this is a … host." });
      const { el } = mount(state, h);
      const notice = el.querySelector<HTMLElement>(".session-list-notice")!;
      expect(notice.querySelector(".host-notice-message")!.textContent).toBe(sentence);
      expect(Array.from(notice.querySelectorAll("button")).map((b) => b.textContent)).not.toContain("Retry");
      const newSession = el.querySelector<HTMLButtonElement>('.host-actions [aria-label="New session"]')!;
      expect(newSession.getAttribute("aria-disabled")).toBe("true");
      expect(newSession.title).toBe(reason);
      const reasonId = newSession.getAttribute("aria-describedby") ?? "";
      expect(newSession.querySelector(`[id="${reasonId}"]`)?.textContent).toBe(reason);
      newSession.click();
      expect(h.onNewSession).not.toHaveBeenCalled();
    }
  });

  it("the arrow keys reach a New session blocked by the shell", () => {
    const state = new AppState();
    state.upsertHost(host("a"));
    state.setSessionListError("a", { code: "shell_stdout", message: "x" });
    const { el } = mount(state);
    const buttons = () => Array.from(el.querySelectorAll<HTMLButtonElement>(".host-actions button"));
    buttons()[1].focus();
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(buttons()[0]);
    expect(buttons()[0].getAttribute("aria-disabled")).toBe("true");
  });

  // UX spec §5.3 and §5.7: while the control is not ready, its quiet line or
  // its box already says that the list is not keeping up. A list error that
  // reports only that gets no box of its own.
  it.each([
    ["self-repairing (quiet line)", (s: AppState) => {
      s.setControlState("a", { generation: 1, state: "degraded", message: "The control connection has ended." });
      s.setControlSelfRepairing("a", true);
    }],
    ["degraded", (s: AppState) => s.setControlState("a", { generation: 1, state: "degraded", message: null })],
    ["reconnecting", (s: AppState) => s.setControlState("a", { generation: 1, state: "reconnecting", message: null })],
    ["authentication_required", (s: AppState) =>
      s.setControlState("a", { generation: 1, state: "authentication_required", message: null })],
  ] as const)("shows no list box for control_unavailable while control is %s", (_label, setup) => {
    const state = new AppState();
    state.upsertHost(host("a"));
    state.setSessions("a", ["one"]);
    setup(state);
    const { el } = mount(state);
    state.setSessionListError("a", {
      code: "control_unavailable", message: "The SSH command failed (admission, unavailable).", controlGeneration: 1,
    });
    expect(el.querySelector(".session-list-notice")).toBeNull();
    expect(el.textContent).not.toContain("The SSH command failed");
    // The session rows stay.
    expect(el.querySelectorAll(".sb-session-row")).toHaveLength(1);
  });

  it("shows no hint either while the quiet control line stands", () => {
    const state = new AppState();
    state.upsertHost(host("a"));
    state.setControlState("a", { generation: 1, state: "degraded", message: null });
    state.setControlSelfRepairing("a", true);
    state.setSessionListError("a", { code: "control_unavailable", message: "unavailable", controlGeneration: 1 });
    const { el } = mount(state);
    expect(el.querySelector(".control-quiet")!.textContent).toBe("Reconnecting live updates…");
    expect(el.querySelector(".session-list-notice")).toBeNull();
    expect(el.querySelector(".session-list-hint")).toBeNull();
  });

  it("shows the list box for control_unavailable once control is ready, and for other codes meanwhile", () => {
    const state = new AppState();
    state.upsertHost(host("a"));
    state.setSessions("a", ["one"]);
    state.setSessionListError("a", { code: "control_unavailable", message: "unavailable" });
    const { el } = mount(state);
    expect(el.querySelector(".session-list-notice .host-notice-message")!.textContent).toBe(LIST_EXPLANATION);

    state.setControlState("a", { generation: 1, state: "degraded", message: null });
    expect(el.querySelector(".session-list-notice")).toBeNull();
    state.setSessionListError("a", { code: "command_timeout", message: "timed out" });
    expect(el.querySelector(".session-list-notice")).not.toBeNull();
  });
});


describe("mountSidebar: explicit control repair", () => {
  async function setupEditor(authKind: "password" | "agent" = "password") {
    const state = new AppState();
    state.upsertHost({ ...host("a"), authKind });
    state.setControlState("a", { generation: 2, state: "degraded", message: "Control unavailable" });
    const onRepairControl = vi.fn();
    const onCancelControlRepair = vi.fn();
    const h = { ...handlers(), onRepairControl, onCancelControlRepair };
    const { el } = mount(state, h);
    el.querySelector<HTMLButtonElement>(".control-notice button")!.click();
    await Promise.resolve(); await Promise.resolve();
    return { state, el, onRepairControl, onCancelControlRepair };
  }

  it("opens an auth-only inline form without starting repair or blocking terminals", async () => {
    const { state, el, onRepairControl } = await setupEditor();
    expect(onRepairControl).not.toHaveBeenCalled();
    expect(el.inert).not.toBe(true);
    const root = el.querySelector<HTMLElement>(".control-repair-form")!;
    for (const name of ["hostname", "user", "port"]) {
      const input = root.querySelector<HTMLInputElement>('input[name="' + name + '"]')!;
      expect(input.disabled).toBe(true);
      expect(input.parentElement!.hidden).toBe(true);
    }
    const password = root.querySelector<HTMLInputElement>('input[name="password"]')!;
    password.value = "fresh-secret";
    state.setSessions("a", ["one"]); // unrelated render retains the same live editor
    expect(el.querySelector('input[name="password"]')).toBe(password);
    expect(password.value).toBe("fresh-secret");
    root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onRepairControl).toHaveBeenCalledExactlyOnceWith("a", { kind: "password", password: "fresh-secret" });
    expect(password.value).toBe("");
    expect(el.querySelector(".control-repair-form")).toBeNull();
  });

  it("retains password focus and selection across a list render after changing authentication", async () => {
    const { state, el } = await setupEditor("agent");
    const select = el.querySelector<HTMLSelectElement>('select[name="auth"]')!;
    select.value = "password";
    select.dispatchEvent(new Event("change"));
    const password = el.querySelector<HTMLInputElement>('input[name="password"]')!;
    password.value = "still-typing";
    password.focus();
    password.setSelectionRange(3, 5);
    state.setSessions("a", ["one"]);
    expect(document.activeElement).toBe(password);
    expect(password.value).toBe("still-typing");
    expect([password.selectionStart, password.selectionEnd]).toEqual([3, 5]);
  });

  it.each(["runtime", "ready", "remove"] as const)("disposes secrets on %s change without needing a key event", async (change) => {
    const { state, el } = await setupEditor();
    const password = el.querySelector<HTMLInputElement>('input[name="password"]')!;
    password.value = "do-not-reuse";
    if (change === "runtime") state.setRuntimeId("a", "replacement-runtime");
    else if (change === "ready") state.setControlState("a", { generation: 2, state: "ready", message: null });
    else state.removeHost("a");
    expect(password.value).toBe("");
    expect(el.querySelector(".control-repair-form")).toBeNull();
    if (change === "remove") state.upsertHost({ ...host("a"), authKind: "password" });
    state.setControlState("a", { generation: 3, state: "degraded", message: "new failure" });
    expect(el.querySelector(".control-repair-form")).toBeNull();
  });
});

describe("mountSidebar: compact notices (UX spec §5.7)", () => {
  const clipboardWriteText = vi.fn().mockResolvedValue(undefined);

  afterEach(() => {
    clipboardWriteText.mockClear();
  });

  function useClipboard(): void {
    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: { writeText: clipboardWriteText },
      configurable: true,
      writable: true,
    });
  }

  function button(notice: Element, text: string): HTMLButtonElement | undefined {
    return Array.from(notice.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === text);
  }

  const LONG = "ssh-agent is not reachable. Start the OpenSSH Authentication Agent service " +
    "(Set-Service ssh-agent -StartupType Automatic; Start-Service ssh-agent) and try again.";
  const EXPLANATION = "The session list and status can't update right now. Your terminals keep working.";
  const LIST_EXPLANATION = "Couldn't load the session list. Retry — your terminals keep working.";

  /** `body`: the message limited to two lines; `detail`: what only "Details"
   * shows. The control and list notices show the backend's raw text only
   * there (UX spec §10); the connection notice limits its own message. */
  const kinds = {
    connection: {
      setup: (s: AppState) => s.upsertHost({ ...host("h1"), state: "failed", error: LONG }),
      body: LONG, detail: null,
    },
    sessionList: {
      setup: (s: AppState) => {
        s.upsertHost(host("h1"));
        s.setSessionListError("h1", { code: "list_failed", message: LONG });
      },
      body: LIST_EXPLANATION, detail: LONG,
    },
    control: {
      setup: (s: AppState) => {
        s.upsertHost(host("h1"));
        s.setControlState("h1", { generation: 3, state: "degraded", message: LONG });
      },
      body: EXPLANATION, detail: LONG,
    },
  } as const;

  it.each(Object.keys(kinds) as Array<keyof typeof kinds>)(
    "%s: the message is limited to two lines, Details expands it and Copy diagnostics",
    (kind) => {
      useClipboard();
      const { setup, body, detail } = kinds[kind];
      const s = new AppState();
      setup(s);
      const { el } = mount(s);
      const notice = () => el.querySelector<HTMLElement>(".host-notice")!;
      const detailText = () => notice().querySelector<HTMLElement>(".host-notice-detail");
      expect(notice().querySelector<HTMLElement>(".host-notice-message")!.textContent).toBe(body);
      if (detail === null) {
        expect(detailText()).toBeNull();
      } else {
        expect(detailText()!.textContent).toBe(detail);
        expect(detailText()!.hidden).toBe(true);
      }
      expect(notice().classList.contains("host-notice--expanded")).toBe(false);
      const copy = () => button(notice(), "Copy diagnostics")!;
      expect(copy().hidden).toBe(true);
      const details = () => button(notice(), "Details")!;
      expect(details().getAttribute("aria-expanded")).toBe("false");
      // The same role as "Copy diagnostics", with the underline on hover.
      expect(details().classList.contains("host-notice-link")).toBe(true);

      details().click();
      expect(notice().classList.contains("host-notice--expanded")).toBe(true);
      expect(details().getAttribute("aria-expanded")).toBe("true");
      expect(copy().hidden).toBe(false);
      if (detail !== null) expect(detailText()!.hidden).toBe(false);
      // The redraw on every change of state collapses nothing.
      s.upsertHost({ ...host("h2") });
      expect(notice().classList.contains("host-notice--expanded")).toBe(true);
      if (detail !== null) expect(detailText()!.hidden).toBe(false);
      copy().click();
      expect(clipboardWriteText).toHaveBeenCalledTimes(1);
      expect((clipboardWriteText.mock.calls[0] as [string])[0]).toContain(LONG);

      details().click();
      expect(notice().classList.contains("host-notice--expanded")).toBe(false);
      expect(copy().hidden).toBe(true);
      if (detail !== null) expect(detailText()!.hidden).toBe(true);
    },
  );

  it("a new notice starts collapsed again", () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1"), state: "failed", error: "first failure" });
    const { el } = mount(s);
    button(el.querySelector(".host-notice")!, "Details")!.click();
    s.setHostState("h1", "connected");
    s.setHostState("h1", "failed", "second failure");
    expect(el.querySelector(".host-notice")!.classList.contains("host-notice--expanded")).toBe(false);
  });

  it("the main buttons come before Details", () => {
    const s = new AppState();
    kinds.control.setup(s);
    const { el } = mount(s, { ...handlers(), onRepairControl: vi.fn() } as ReturnType<typeof handlers>);
    const buttons = Array.from(el.querySelectorAll<HTMLButtonElement>(".control-notice button")).map((b) => b.textContent);
    expect(buttons).toEqual(["Restore updates", "Details", "Copy diagnostics"]);
  });
});

describe("mountSidebar: control and self-repair (UX spec §5.3 and §10)", () => {
  it.each([null, "Host unreachable"])("shows the box with its texts after the series ends (message %j)", (message) => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setControlState("h1", { generation: 5, state: "degraded", message });
    const { el } = mount(s, { ...handlers(), onRepairControl: vi.fn() } as ReturnType<typeof handlers>);
    const notice = el.querySelector(".control-notice")!;
    expect(notice.querySelector("strong")!.textContent).toBe("Live updates stopped");
    // UX spec §10: the explanation carries the box, the raw text is behind
    // "Details".
    expect(notice.querySelector(".host-notice-message")!.textContent).toBe(
      "The session list and status can't update right now. Your terminals keep working.",
    );
    expect(notice.querySelector(".host-notice-detail")?.textContent ?? null).toBe(message);
    expect(Array.from(notice.querySelectorAll("button")).map((b) => b.textContent)).toContain("Restore updates");
    expect(el.querySelector(".control-quiet")).toBeNull();
  });

  it.each(["series", "reconnecting"] as const)("shows no hint about the old session list during %s", (phase) => {
    const s = new AppState();
    s.upsertHost(host("h1", ["a"]));
    s.setSessions("h1", ["a"]);
    s.setControlState("h1", { generation: 1, state: phase === "series" ? "degraded" : "reconnecting", message: null });
    if (phase === "series") s.setControlSelfRepairing("h1", true);
    const { el } = mount(s, { ...handlers(), onRepairControl: vi.fn(), onCancelControlRepair: vi.fn() } as ReturnType<typeof handlers>);
    // The control's line or box carries the state alone; the session rows stay.
    expect(el.querySelector(".session-list-hint")).toBeNull();
    expect(el.querySelectorAll(".sb-session-row")).toHaveLength(1);
    // After the series the box is there, and the list is still out of date.
    s.setControlSelfRepairing("h1", false);
    s.setControlState("h1", { generation: 1, state: "degraded", message: null });
    expect(el.querySelector(".session-list-hint")!.textContent).toBe(
      "Showing the last session list. It has not been refreshed for this connection.",
    );
  });

  it.each(["degraded", "reconnecting"] as const)("shows only the quiet line during the series (%s)", (control) => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setControlState("h1", { generation: 1, state: control, message: "Control connection lost" });
    s.setControlSelfRepairing("h1", true);
    const { el } = mount(s);
    const quiet = el.querySelector<HTMLElement>(".control-quiet")!;
    expect(quiet.textContent).toBe("Reconnecting live updates…");
    expect(quiet.querySelector(".ind-connecting")!.getAttribute("aria-hidden")).toBe("true");
    expect(quiet.querySelector("button")).toBeNull();
    expect(el.querySelector(".control-notice")).toBeNull();
    s.setControlSelfRepairing("h1", false);
    expect(el.querySelector(".control-quiet")).toBeNull();
    expect(el.querySelector(".control-notice")).not.toBeNull();
  });

  it("the quiet line goes away with ready and on a host that is no longer connected", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setControlState("h1", { generation: 1, state: "degraded", message: null });
    s.setControlSelfRepairing("h1", true);
    const { el } = mount(s);
    s.setControlState("h1", { generation: 2, state: "ready", message: null });
    expect(el.querySelector(".control-quiet")).toBeNull();
    s.setControlState("h1", { generation: 2, state: "degraded", message: null });
    s.setControlSelfRepairing("h1", true);
    s.setHostState("h1", "failed", "lost");
    expect(el.querySelector(".control-quiet")).toBeNull();
  });

  it("openControlRepair shows the form without taking the focus", async () => {
    const s = new AppState();
    s.upsertHost({ ...host("h1"), authKind: "key", keyPath: "C:/keys/id_ed25519" });
    s.setControlState("h1", { generation: 1, state: "authentication_required", message: "Passphrase required" });
    const onRepairControl = vi.fn();
    const { el } = mount(s, { ...handlers(), onRepairControl } as ReturnType<typeof handlers>);
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    handles[handles.length - 1].openControlRepair("h1");
    const form = el.querySelector<HTMLElement>(".control-notice .control-repair-form")!;
    expect(form).not.toBeNull();
    // The preselected key (and with it the passphrase field) comes after the
    // key list.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(form.querySelector('input[name="passphrase"]')).not.toBeNull();
    expect(document.activeElement).toBe(outside);
    expect(onRepairControl).not.toHaveBeenCalled();
  });
});

// UX spec §5.4 and §5.7: while the app reconnects a host by itself after the
// terminal connection was lost, the quiet line "Reconnecting…" is under the
// host row instead of the box with "Retry".
describe("mountSidebar: reconnecting a host (UX spec §5.4)", () => {
  function lostHost(): AppState {
    const s = new AppState();
    s.upsertHost({ ...host("h1", ["a"]), state: "failed", error: "The terminal connection was lost." });
    return s;
  }
  function pill(el: HTMLElement): HTMLElement {
    return el.querySelector<HTMLElement>('[data-host-id="h1"] .state-pill')!;
  }

  it("shows the quiet line instead of the box, and Offline instead of Failed between two attempts", () => {
    const s = lostHost();
    const { el } = mount(s);
    expect(el.querySelector(".host-notice")).not.toBeNull();
    s.setHostReconnecting("h1", true);
    const quiet = el.querySelector<HTMLElement>(".host-quiet")!;
    expect(quiet.textContent).toBe("Reconnecting…");
    expect(quiet.querySelector(".ind-connecting")!.getAttribute("aria-hidden")).toBe("true");
    expect(quiet.querySelector("button")).toBeNull();
    expect(el.querySelector(".host-notice")).toBeNull();
    expect(pill(el).textContent).toBe("Offline");
    expect(pill(el).querySelector(".ind-off")).not.toBeNull();
    // Between two attempts, "Connect" is the way by hand.
    expect(Array.from(el.querySelectorAll(".host-action-btn")).map((b) => b.textContent)).toContain("Connect");
  });

  it("shows Connecting… and the quiet line during an attempt", () => {
    const s = lostHost();
    s.setHostReconnecting("h1", true);
    s.setHostState("h1", "connecting");
    const { el } = mount(s);
    expect(el.querySelector(".host-quiet")).not.toBeNull();
    expect(pill(el).textContent).toBe("Connecting…");
    expect(el.querySelector(".host-notice")).toBeNull();
  });

  it("shows the box with Retry again after the series ends", () => {
    const s = lostHost();
    s.setHostReconnecting("h1", true);
    const { el } = mount(s);
    s.setHostReconnecting("h1", false);
    expect(el.querySelector(".host-quiet")).toBeNull();
    expect(el.querySelector(".host-notice")!.textContent).toContain("The terminal connection was lost.");
    expect(Array.from(el.querySelectorAll(".host-notice button")).map((b) => b.textContent)).toContain("Retry");
    expect(pill(el).textContent).toBe("Failed");
  });

  it("shows the open sessions of a reconnecting host without a warning", () => {
    const s = lostHost();
    s.hosts[0].sessions[0].open = true;
    s.lockInput("h1", "a");
    const { el } = mount(s);
    const row = () => el.querySelector<HTMLElement>('[data-session-key="h1/a"]')!;
    // Without a series: the channel is gone, and the row warns "Disconnected".
    expect(row().querySelector(".ind-warn")).not.toBeNull();
    s.setHostReconnecting("h1", true);
    // During the series, calm like the host row and the tile: no warning.
    expect(row().querySelector(".ind-warn")).toBeNull();
    expect(row().querySelector(".row-state-word")!.textContent).toBe("Open");
    // If the series ends without a connection, the row warns again.
    s.setHostReconnecting("h1", false);
    expect(row().querySelector(".ind-warn")).not.toBeNull();
  });

  it("removes the quiet line as soon as the host is connected", () => {
    const s = lostHost();
    s.setHostReconnecting("h1", true);
    const { el } = mount(s);
    s.setHostState("h1", "connected");
    expect(el.querySelector(".host-quiet")).toBeNull();
    expect(pill(el).textContent).toBe("Online");
  });
});

describe("mountSidebar: sessions of the standard socket (standard-socket spec 2026-10-25 §6.2 and §7)", () => {
  const bound = { sessionId: 1, serverPid: 2, serverStartTime: 3, windowId: 4, paneId: 5, panePid: 6 };

  function withForeign(foreign: Array<Record<string, unknown>>): AppState {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setSessionRecords("h1", [{ name: "main" }], 1);
    s.setSessionRecords("h1", foreign as never, 1, "default");
    return s;
  }

  const rows = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLButtonElement>(".row-session"));

  it("shows the group under the app's own sessions, without End session and with the origin in the tooltip", () => {
    const { el } = mount(withForeign([{ name: "main", ...bound }]));
    const group = el.querySelector(".sb-group-label");
    expect(group?.textContent).toBe("tmux sessions");
    const [own, foreign] = rows(el);
    expect(own.dataset.sessionKey).toBe("h1/main");
    expect(foreign.dataset.sessionKey).toBe("h1/default:main");
    // The group is between the two.
    expect(own.compareDocumentPosition(group!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(group!.compareDocumentPosition(foreign) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(foreign.title).toContain("tmux session, started outside aidevbridge. End it in tmux.");
    expect(foreign.parentElement!.querySelector(".session-menu-btn")).toBeNull();
    own.parentElement!.querySelector<HTMLButtonElement>(".session-menu-btn")!.click();
    expect(el.querySelector(".session-kill-btn")).not.toBeNull();
  });

  it("opens a foreign session with its socket, and an unbound one not at all", () => {
    const { el, h } = mount(withForeign([
      { name: "main", ...bound },
      { name: "grouped", sessionId: 7, unverified: "the session shares windows with another session" },
    ]));
    const [, foreign, unbound] = rows(el);
    foreign.click();
    expect(h.onOpenSession).toHaveBeenCalledWith("h1", "main", { replace: false, socket: "default" });
    h.onOpenSession.mockClear();
    expect(unbound.getAttribute("aria-disabled")).toBe("true");
    expect(unbound.title).toContain("the session shares windows with another session");
    unbound.click();
    expect(h.onOpenSession).not.toHaveBeenCalled();
  });

  it("shows no group without foreign sessions, but names an unsupported version", () => {
    const s = withForeign([]);
    const { el } = mount(s);
    expect(el.querySelector(".sb-group-label")).toBeNull();
    s.setUnsupportedDefaultVersion("h1", "3.4");
    expect(el.querySelector(".sb-group-label")?.textContent).toBe("tmux sessions");
    expect(el.querySelector(".tmux-unsupported")?.textContent).toBe(
      "tmux sessions not shown: tmux 3.4 on this host is not supported.",
    );
  });

  it("shows the error of the standard socket in its own box, and the app's own list stays", () => {
    const s = withForeign([]);
    s.setSessionListError("h1", { message: "boom" }, "default");
    const { el } = mount(s);
    const notices = Array.from(el.querySelectorAll(".session-list-notice"));
    expect(notices).toHaveLength(1);
    expect(notices[0].querySelector("strong")?.textContent).toBe("tmux sessions unavailable");
    expect(rows(el).map((row) => row.dataset.sessionKey)).toEqual(["h1/main"]);
  });
});

describe("mountSidebar: the app's own list next to the tmux sessions group", () => {
  it("still shows No sessions for an empty own list", () => {
    const s = new AppState();
    s.upsertHost(host("h1"));
    s.setSessionRecords("h1", [], 1);
    s.setSessionRecords(
      "h1",
      [{ name: "main", sessionId: 1, serverPid: 2, serverStartTime: 3, windowId: 4, paneId: 5, panePid: 6 }],
      1,
      "default",
    );
    const { el } = mount(s);
    expect(el.querySelector(".session-list-hint")?.textContent).toBe("No sessions");
    expect(el.querySelector(".sb-group-label")?.textContent).toBe("tmux sessions");
  });
});
