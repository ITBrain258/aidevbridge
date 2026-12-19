// Tests for `host-key-prompt.ts`: the prompt shows ONLY the fingerprint (never
// the raw base64 key), `respond_host_key` is NEVER called by itself (no
// automatic accept), a failed answer stays visible, and an expired question
// closes itself, silently, because the connection error carries the one
// sentence for it (UX spec §10), also with two questions at once. Further:
// close events from the backend, which response owns which request, the
// persist failure banner and the listener registrations.

// `node:fs` and `node:path` are Node built-in modules and `process` is a Node
// global; `tsc` does not know them here: `tsconfig.json` loads no Node types
// (only `tsconfig.node.json` does, for the scripts). Vitest runs the tests
// under Node, where they exist. The same pattern as in `src/terminal.test.ts`.
// @ts-expect-error 'node:fs' is a Node built-in module, see the comment above
import { readFileSync } from "node:fs";
// @ts-expect-error 'node:path' is a Node built-in module, see the comment above
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { mountHostKeyPrompt, TRUST_DELAY_MS, type HostKeyPromptHandle } from "./host-key-prompt";

const invokeMock = vi.mocked(invoke);
const listenMock = vi.mocked(listen);

interface Payload {
  request_id: number;
  host: string;
  port: number;
  key_type: string;
  fingerprint: string;
  expires_at_unix_ms: number;
  after_removal?: boolean;
}

interface PersistFailurePayload {
  host: string;
  port: number;
  message: string;
}

const activeHandles: HostKeyPromptHandle[] = [];
/** Without the lock of "Trust and continue", which only the tests in
 * "the brief lock of Trust and continue" are about. */
function mount(root: HTMLElement, trustDelayMs = 0): HostKeyPromptHandle {
  const handle = mountHostKeyPrompt(root, { trustDelayMs });
  activeHandles.push(handle);
  return handle;
}

function samplePayload(overrides: Partial<Payload> = {}): Payload {
  return {
    request_id: 1,
    host: "192.0.2.10",
    port: 22,
    key_type: "ssh-ed25519",
    fingerprint: "SHA256:cd4xJCbJywoyJ+atpjT31411tIy9KUZajEpme8VfVOc",
    // By default comfortably far in the future; tests that check the expiry
    // set this field themselves.
    expires_at_unix_ms: Date.now() + 60_000,
    ...overrides,
  };
}

// `mountHostKeyPrompt` registers THREE `listen()` calls ("hostkey://request",
// "hostkey://request-closed" and "hostkey://persist-failed"): a single "last
// call wins" mapping would silently overwrite the earlier handlers. So route
// by event name instead, ONCE, in `beforeEach`.
const listeners = new Map<string, (event: { payload: unknown }) => void>();

function emitRequest(payload: Payload): void {
  (listeners.get("hostkey://request") as ((event: { payload: Payload }) => void) | undefined)?.({
    payload,
  });
}

function emitPersistFailure(payload: PersistFailurePayload): void {
  (
    listeners.get("hostkey://persist-failed") as
      | ((event: { payload: PersistFailurePayload }) => void)
      | undefined
  )?.({ payload });
}

/** Depth of `flush()`: far more steps than any await chain of the production
 * code needs. A fixed depth instead of a number per call, so that an extra
 * `await` in the production code breaks no test and lets no negative check
 * pass too early. */
const MICROTASK_DRAIN_DEPTH = 300;

/** Runs pending microtasks (promise continuations) up to the depth
 * `MICROTASK_DRAIN_DEPTH`. Timers and macrotasks stay put: under fake timers
 * only advancing the fake clock (`vi.advanceTimersByTime[Async]`) moves them
 * on, under real ones they run only after this call. */
async function flush(): Promise<void> {
  for (let i = 0; i < MICROTASK_DRAIN_DEPTH; i++) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  listenMock.mockReset();
  listeners.clear();
  listenMock.mockImplementation((eventName, handler) => {
    listeners.set(eventName, handler as (event: { payload: unknown }) => void);
    return Promise.resolve(vi.fn());
  });
});

afterEach(() => {
  activeHandles.splice(0).forEach((handle) => handle.dispose());
  // Safety net: a test that switches to fake timers without switching back
  // (the in-flight expiry test in "backend closure and response ownership"
  // has no `finally`) must not leave them to the tests after it. A no-op when
  // real timers are active already.
  vi.useRealTimers();
});

describe("mountHostKeyPrompt: shows the fingerprint, never the raw key", () => {
  it("renders the SHA256 fingerprint from the payload", () => {
    const root = document.createElement("div");
    mount(root);

    emitRequest(samplePayload());

    expect(root.textContent).toContain("SHA256:cd4xJCbJywoyJ+atpjT31411tIy9KUZajEpme8VfVOc");
  });

  // A structural guarantee, not only discipline: the payload
  // (`HostKeyRequest` in `commands.rs`) has no field for the raw base64 key
  // at all. This test still checks that a raw key does not show: its sample
  // payload CARRIES a `key_b64` field, which `mountHostKeyPrompt` must ignore
  // because its type does not know it. Were `render()` to show such an extra
  // field by mistake, this test would catch it.
  it("never shows a raw key field, even when the payload carries one", () => {
    const root = document.createElement("div");
    mount(root);

    const rawKey = "AAAAC3NzaC1lZDI1NTE5AAAAIGnfcsdz52gqKOHZgB/zulihJmeJX1n9qFxHiNvGwoE4";
    emitRequest({ ...samplePayload(), key_b64: rawKey } as Payload & { key_b64: string });

    expect(root.textContent).not.toContain(rawKey);
  });
});

describe("mountHostKeyPrompt: no automatic answer", () => {
  it("does NOT call respond_host_key while no button was clicked", () => {
    const root = document.createElement("div");
    mount(root);
    emitRequest(samplePayload());

    expect(
      invokeMock.mock.calls.some(([command]) => command === "respond_host_key"),
    ).toBe(false);
  });

  it("calls respond_host_key with accept:true when 'Trust and continue' is clicked", () => {
    const root = document.createElement("div");
    mount(root);
    emitRequest(samplePayload({ request_id: 42 }));

    const buttons = root.querySelectorAll("button");
    const acceptButton = Array.from(buttons).find((b) => b.textContent === "Trust and continue");
    acceptButton?.click();

    expect(invokeMock).toHaveBeenCalledWith("respond_host_key", {
      requestId: 42,
      accept: true,
    });
  });

  it("calls respond_host_key with accept:false when 'Reject' is clicked", () => {
    const root = document.createElement("div");
    mount(root);
    emitRequest(samplePayload({ request_id: 7 }));

    const buttons = root.querySelectorAll("button");
    const rejectButton = Array.from(buttons).find((b) => b.textContent === "Reject");
    rejectButton?.click();

    expect(invokeMock).toHaveBeenCalledWith("respond_host_key", {
      requestId: 7,
      accept: false,
    });
  });

  it("clears the view after an answer and then shows a second request that arrived later", async () => {
    const root = document.createElement("div");
    mount(root);
    emitRequest(samplePayload({ request_id: 1, host: "host-a" }));
    emitRequest(samplePayload({ request_id: 2, host: "host-b" }));

    // Only the FIRST request may be visible while it is unanswered: a second
    // arriving request must not push it out.
    expect(root.textContent).toContain("host-a");
    expect(root.textContent).not.toContain("host-b");

    const acceptButton = Array.from(root.querySelectorAll("button")).find(
      (b) => b.textContent === "Trust and continue",
    );
    acceptButton?.click();
    await flush();

    expect(root.textContent).toContain("host-b");
  });
});

// First-run spec 2026-11-15 §6: one sentence says that the question is
// expected and what to compare the fingerprint with. Right after "Remove old
// key" another sentence says why a new key comes (design 2026-12-19 §7).
describe("mountHostKeyPrompt: the first-contact sentence (first-run spec 2026-11-15 §6)", () => {
  const SENTENCE =
    "This is expected the first time you connect — to be sure it is your host, compare the fingerprint with the one the host itself shows.";

  it("appears below the fingerprint and above the countdown", () => {
    const root = document.createElement("div");
    mount(root);
    emitRequest(samplePayload());

    const sentence = root.querySelector(".host-key-prompt-first-contact")!;
    expect(sentence.textContent).toBe(SENTENCE);
    const fingerprint = root.querySelector(".host-key-prompt-fingerprint-value")!;
    const countdown = root.querySelector(".host-key-prompt-countdown")!;
    expect(fingerprint.compareDocumentPosition(sentence) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sentence.compareDocumentPosition(countdown) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("says the old key was removed instead, after Remove old key", () => {
    const root = document.createElement("div");
    mount(root);
    emitRequest(samplePayload({ after_removal: true }));
    expect(root.querySelector(".host-key-prompt-first-contact")!.textContent).toBe(
      "You removed the old key of this host. Trust this key only if its fingerprint is the one the server itself shows now.",
    );
  });

  it("keeps the first-contact sentence for after_removal false", () => {
    const root = document.createElement("div");
    mount(root);
    emitRequest(samplePayload({ after_removal: false }));
    expect(root.querySelector(".host-key-prompt-first-contact")!.textContent).toBe(SENTENCE);
  });
});

// Point 15 of the review of 2026-11-10: a question that appears, also the
// next waiting one, must not be trusted by the second click of a double click
// on the one before.
describe("mountHostKeyPrompt: the brief lock of Trust and continue", () => {
  function buttons(root: HTMLElement): { trust: HTMLButtonElement; reject: HTMLButtonElement } {
    const all = Array.from(root.querySelectorAll<HTMLButtonElement>("button"));
    return {
      trust: all.find((b) => b.textContent === "Trust and continue")!,
      reject: all.find((b) => b.textContent === "Reject")!,
    };
  }

  it("locks Trust for TRUST_DELAY_MS when a question appears; Reject stays active", () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    mount(root, TRUST_DELAY_MS);
    emitRequest(samplePayload());

    expect(buttons(root).trust.disabled).toBe(true);
    expect(buttons(root).reject.disabled).toBe(false);
    buttons(root).trust.click();
    expect(invokeMock).not.toHaveBeenCalled();

    vi.advanceTimersByTime(TRUST_DELAY_MS - 1);
    expect(buttons(root).trust.disabled).toBe(true);
    vi.advanceTimersByTime(1);
    expect(buttons(root).trust.disabled).toBe(false);
  });

  it("locks Trust again for the next waiting question", async () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    mount(root, TRUST_DELAY_MS);
    emitRequest(samplePayload({ request_id: 1, host: "host-a" }));
    emitRequest(samplePayload({ request_id: 2, host: "host-b" }));
    vi.advanceTimersByTime(TRUST_DELAY_MS);

    // A double click: the first trusts host-a, the second meets host-b.
    buttons(root).trust.click();
    await flush();
    expect(root.textContent).toContain("host-b");
    buttons(root).trust.click();
    await flush();

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("respond_host_key", { requestId: 1, accept: true });
    expect(buttons(root).trust.disabled).toBe(true);
    vi.advanceTimersByTime(TRUST_DELAY_MS);
    expect(buttons(root).trust.disabled).toBe(false);
  });

  it("is the default", () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    activeHandles.push(mountHostKeyPrompt(root));
    emitRequest(samplePayload());

    expect(buttons(root).trust.disabled).toBe(true);
    vi.advanceTimersByTime(TRUST_DELAY_MS);
    expect(buttons(root).trust.disabled).toBe(false);
  });
});

describe("mountHostKeyPrompt: modal for keyboard and assistive technology", () => {
  it("carries aria-modal, and aria-labelledby pointing to the heading", () => {
    const root = document.createElement("div");
    mount(root);
    emitRequest(samplePayload());

    const dialog = root.querySelector(".host-key-prompt")!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const heading = root.querySelector("h2")!;
    expect(heading.id).not.toBe("");
    expect(dialog.getAttribute("aria-labelledby")).toBe(heading.id);
  });

  it("uses the shared dialog panel without a close button; accept is primary, reject is danger (UI v2 spec §11)", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    mount(root);
    emitRequest(samplePayload());
    await flush();
    const dialog = root.querySelector<HTMLElement>(".host-key-prompt")!;
    expect(dialog.classList.contains("dialog-panel")).toBe(true);
    expect(dialog.querySelector(".dialog-head h2#host-key-prompt-title")).not.toBeNull();
    expect(dialog.querySelector(".dialog-body .host-key-prompt-fingerprint-value")).not.toBeNull();
    expect(dialog.querySelector(".dialog-close-btn")).toBeNull();
    const [reject, accept] = Array.from(dialog.querySelectorAll<HTMLButtonElement>(".host-key-prompt-actions button"));
    expect(reject.className).toBe("btn btn--danger");
    expect(accept.className).toBe("btn btn--primary");
  });
});

describe("mountHostKeyPrompt: countdown", () => {
  it("shows the remaining time when rendered -- a security deadline stays visible instead of running out unseen", () => {
    const root = document.createElement("div");
    mount(root);
    emitRequest(samplePayload({ expires_at_unix_ms: Date.now() + 45_000 }));

    const countdown = root.querySelector(".host-key-prompt-countdown");
    expect(countdown).not.toBeNull();
    // Deliberately NO exact number of seconds (that would only test
    // `Math.ceil`, not the behaviour), only that a remaining time in seconds
    // is shown at all.
    expect(countdown?.textContent).toMatch(/\d+s/);
  });
});

// UX spec §10: for an expired question the user sees exactly ONE text, the
// backend's ("The host key wasn't confirmed in time, so aidevbridge didn't
// connect."). It shows where every connection error shows (the notice in
// the sidebar, the line in the first run). So the prompt closes silently
// instead of showing a second, different sentence.
describe("mountHostKeyPrompt: expiry (UX spec §10)", () => {
  it("closes an open question by itself and silently when its deadline passes, and NEVER calls respond_host_key", async () => {
    vi.useFakeTimers();
    try {
      const root = document.createElement("div");
      mount(root);

      const now = Date.now();
      emitRequest(samplePayload({ request_id: 9, host: "host-timeout", expires_at_unix_ms: now + 5000 }));
      expect(root.querySelector(".host-key-prompt")).not.toBeNull();

      vi.advanceTimersByTime(5000);
      await flush();

      expect(root.querySelector(".host-key-prompt")).toBeNull();
      // No text of its own: the connection error carries the one sentence.
      expect(root.childElementCount).toBe(0);
      expect(
        invokeMock.mock.calls.some(([command]) => command === "respond_host_key"),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("silently skips a waiting request that expired BEFORE it was rendered, without ever building an interactive dialog", async () => {
    // The harder case: a second question arrives while the first is still
    // open. Its OWN deadline in the backend (at most
    // `HOST_KEY_PROMPT_TIMEOUT`, 60 s) ran on unseen while it waited in the
    // frontend's queue, and has passed by the time its turn comes.
    vi.useFakeTimers();
    try {
      const root = document.createElement("div");
      mount(root);

      const now = Date.now();
      emitRequest(
        samplePayload({ request_id: 1, host: "host-a", expires_at_unix_ms: now + 30_000 }),
      );
      emitRequest(
        samplePayload({ request_id: 2, host: "host-b", expires_at_unix_ms: now - 1000 }),
      );
      expect(root.textContent).toContain("host-a");

      const acceptButton = Array.from(root.querySelectorAll("button")).find(
        (b) => b.textContent === "Trust and continue",
      );
      acceptButton?.click();
      await flush();

      // The second request must NEVER appear as an interactive dialog: the
      // backend has already forgotten it (`forget_host_key_request` ran there
      // when the wait in `decide()` timed out).
      expect(root.querySelector(".host-key-prompt")).toBeNull();
      expect(root.childElementCount).toBe(0);
      expect(
        invokeMock.mock.calls.some(
          ([command, args]) =>
            command === "respond_host_key" &&
            (args as { requestId: number }).requestId === 2,
        ),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("mountHostKeyPrompt: a failed answer is shown", () => {
  it("shows the error message instead of removing it again in the same synchronous pass", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "respond_host_key") return Promise.reject(new Error("boom"));
      return Promise.resolve(undefined);
    });

    const root = document.createElement("div");
    mount(root);
    emitRequest(samplePayload({ request_id: 5 }));

    const acceptButton = Array.from(root.querySelectorAll("button")).find(
      (b) => b.textContent === "Trust and continue",
    );
    acceptButton?.click();
    await flush();

    expect(root.textContent).toContain("Could not send the response");
    expect(root.textContent).toContain("boom");
    // The interactive dialog is gone (the decision was made), but the error
    // message stays until the user clicks it away.
    expect(root.querySelector(".host-key-prompt")).toBeNull();
    expect(
      Array.from(root.querySelectorAll("button")).some((b) => b.textContent === "Dismiss"),
    ).toBe(true);
  });

  it("moves on to the next waiting request only after a click on Dismiss", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "respond_host_key") return Promise.reject(new Error("boom"));
      return Promise.resolve(undefined);
    });

    const root = document.createElement("div");
    mount(root);
    emitRequest(samplePayload({ request_id: 5, host: "host-a" }));

    const acceptButton = Array.from(root.querySelectorAll("button")).find(
      (b) => b.textContent === "Trust and continue",
    );
    acceptButton?.click();
    await flush();

    // A second request arrives while the error message is still shown; it
    // must not push the message out.
    emitRequest(samplePayload({ request_id: 6, host: "host-b" }));
    expect(root.textContent).not.toContain("host-b");
    expect(root.textContent).toContain("Could not send the response");

    const dismissButton = Array.from(root.querySelectorAll("button")).find(
      (b) => b.textContent === "Dismiss",
    );
    dismissButton?.click();

    expect(root.textContent).toContain("host-b");
  });
});

describe("mountHostKeyPrompt: the persist failure banner", () => {
  it("shows a banner in document.body when hostkey://persist-failed arrives, WITHOUT touching the prompt itself", () => {
    const root = document.createElement("div");
    mount(root);
    emitRequest(samplePayload({ request_id: 3, host: "still-pending" }));

    emitPersistFailure({ host: "192.0.2.10", port: 22, message: "permission denied" });

    const banner = document.body.querySelector(".host-key-persist-failure-banner");
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("192.0.2.10:22");
    expect(banner?.textContent).toContain("permission denied");

    // The open, unrelated question stays untouched: the banner does NOT hang
    // in `root`, or it would mislead the "nothing shown right now" check for
    // newly arriving requests.
    expect(root.textContent).toContain("still-pending");
  });

  it("hides the banner after a click on its Dismiss button", () => {
    const root = document.createElement("div");
    mount(root);
    emitPersistFailure({ host: "192.0.2.10", port: 22, message: "permission denied" });

    const banner = document.body.querySelector(".host-key-persist-failure-banner") as HTMLElement;
    expect(banner.hidden).toBe(false);

    const dismissButton = Array.from(banner.querySelectorAll("button")).find(
      (b) => b.textContent === "Dismiss",
    );
    dismissButton?.click();

    expect(banner.hidden).toBe(true);
  });

  it("removes the banner from document.body on dispose()", () => {
    const root = document.createElement("div");
    const handle = mount(root);

    expect(document.body.querySelector(".host-key-persist-failure-banner")).not.toBeNull();

    handle.dispose();

    expect(document.body.querySelector(".host-key-persist-failure-banner")).toBeNull();
  });
});

describe("mountHostKeyPrompt: the persist failure banner is not visible at the start", () => {
  // `hidden` alone proves nothing: the UA rule `[hidden] { display: none }`
  // loses to any author rule with `display`, whatever its specificity (author
  // origin beats UA origin in the cascade, before specificity is compared).
  // With such a rule the banner shows, empty and `position: fixed`, over
  // everything although `persistFailureBanner.hidden` is `true`. Only
  // the rendered effect (`getComputedStyle`) counts. Two rules in
  // `src/styles.css` keep it hidden: the global rule
  // `[hidden] { display: none !important }`, and the `:not([hidden])` gate
  // on the banner's `display: flex`.
  //
  // So, like `src/terminal.test.ts`, this loads the REAL content of
  // `src/styles.css`, not a copy of the rule that could drift from the
  // shipped file unnoticed.
  beforeAll(() => {
    // The path is relative to `cwd`, not to `import.meta.url`, as in
    // `src/terminal.test.ts` (see the reason there).
    // @ts-expect-error 'process' is a Node global, see the comment at the imports
    const cssText = readFileSync(path.resolve(process.cwd(), "src/styles.css"), "utf-8");
    const styleEl = document.createElement("style");
    styleEl.textContent = cssText;
    document.head.appendChild(styleEl);
  });

  it("has a computed display:none right after mounting, before any request arrived", () => {
    const root = document.createElement("div");
    mount(root);

    const banner = document.body.querySelector(".host-key-persist-failure-banner") as HTMLElement;
    // Precondition: the attribute is `true`, which alone can pretend that the
    // banner is hidden (see above).
    expect(banner.hidden).toBe(true);
    // The real assertion: the rendered effect, not the attribute.
    expect(getComputedStyle(banner).display).toBe("none");
  });

  // The base rule carries flex properties (`align-items`, `justify-content`,
  // `gap`) that would silently do nothing if the `:not([hidden])` rule were
  // ever lost (a mistyped selector in a later change, say). Without this test
  // only the OTHER half (hidden stays hidden) would be guarded, not the
  // visible layout that is wanted here.
  it("has a computed display:flex once hostkey://persist-failed arrives and the banner shows", () => {
    const root = document.createElement("div");
    mount(root);

    emitPersistFailure({ host: "192.0.2.10", port: 22, message: "permission denied" });

    const banner = document.body.querySelector(".host-key-persist-failure-banner") as HTMLElement;
    expect(banner.hidden).toBe(false);
    expect(getComputedStyle(banner).display).toBe("flex");
  });
});


function emitClosed(req: Payload, reason: "cancelled" | "expired" | "answered" | "unavailable" = "cancelled"): void {
  listeners.get("hostkey://request-closed")?.({ payload: {
    request_id: req.request_id, expires_at_unix_ms: req.expires_at_unix_ms, reason,
  } });
}

function pendingResponse() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  invokeMock.mockReturnValue(promise);
  return { resolve, reject };
}

describe("mountHostKeyPrompt: backend closure and response ownership", () => {
  it("removes only a closed queued request and advances the active request independently", async () => {
    const root = document.createElement("div");
    mount(root);
    const a = samplePayload({ request_id: 10, host: "host-a" });
    const b = samplePayload({ request_id: 11, host: "host-b" });
    const c = samplePayload({ request_id: 12, host: "host-c" });
    emitRequest(a); emitRequest(b); emitRequest(c);
    emitClosed(b);
    expect(root.textContent).toContain("host-a");
    emitClosed(a);
    expect(root.textContent).toContain("host-c");
    emitClosed(c, "unavailable");
    expect(root.childElementCount).toBe(0);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("does not reopen a request when its close event arrived first", () => {
    const root = document.createElement("div");
    mount(root);
    const closed = samplePayload({ request_id: 20, host: "closed-host" });
    emitClosed(closed);
    emitRequest(closed);
    expect(root.childElementCount).toBe(0);
    emitRequest(samplePayload({ request_id: 21, host: "current-host" }));
    expect(root.textContent).toContain("current-host");
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it.each(["resolve", "reject"] as const)("ignores a late response %s after closure has shown another request", async (outcome) => {
    const pending = pendingResponse();
    const root = document.createElement("div");
    mount(root);
    const a = samplePayload({ request_id: 30, host: "host-a" });
    emitRequest(a);
    emitRequest(samplePayload({ request_id: 31, host: "host-b" }));
    root.querySelector<HTMLButtonElement>("button")!.click();
    emitClosed(a, "answered");
    const nextDialog = root.querySelector(".host-key-prompt");
    expect(root.textContent).toContain("host-b");
    if (outcome === "resolve") pending.resolve();
    else pending.reject(new Error("old response failed"));
    await flush();
    expect(root.querySelector(".host-key-prompt")).toBe(nextDialog);
    expect(root.textContent).toContain("host-b");
    expect(root.textContent).not.toContain("old response failed");
  });

  it("does not show a second text when an in-flight response fails after the expiry", async () => {
    vi.useFakeTimers();
    const pending = pendingResponse();
    const root = document.createElement("div");
    mount(root);
    emitRequest(samplePayload({ expires_at_unix_ms: Date.now() + 100 }));
    root.querySelector<HTMLButtonElement>("button")!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(root.childElementCount).toBe(0);
    pending.reject(new Error("late response"));
    await flush();
    expect(root.childElementCount).toBe(0);
    expect(root.textContent).not.toContain("late response");
  });

  it("reports every expiry, shown or still queued, through onExpired with host and port -- and nothing else", async () => {
    vi.useFakeTimers();
    try {
      const onExpired = vi.fn();
      const root = document.createElement("div");
      activeHandles.push(mountHostKeyPrompt(root, { onExpired }));
      const shown = samplePayload({ request_id: 50, host: "shown.example", port: 22, expires_at_unix_ms: Date.now() + 100 });
      const queued = samplePayload({ request_id: 51, host: "queued.example", port: 2222 });
      const cancelled = samplePayload({ request_id: 52, host: "cancelled.example" });
      emitRequest(shown);
      emitRequest(queued);
      emitRequest(cancelled);

      // The waiting question expires in the backend before it was ever shown.
      emitClosed(queued, "expired");
      expect(onExpired).toHaveBeenCalledExactlyOnceWith({ host: "queued.example", port: 2222 });
      // The shown one expires by its own clock.
      await vi.advanceTimersByTimeAsync(100);
      expect(onExpired).toHaveBeenLastCalledWith({ host: "shown.example", port: 22 });
      // Another reason is no expiry.
      emitClosed(cancelled, "cancelled");
      expect(onExpired).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes silently when the backend reports the expiry, and shows the next waiting request", () => {
    const root = document.createElement("div");
    mount(root);
    const a = samplePayload({ request_id: 40, host: "host-a" });
    emitRequest(a);
    emitRequest(samplePayload({ request_id: 41, host: "host-b" }));
    emitClosed(a, "expired");
    expect(root.textContent).toContain("host-b");
    expect(root.textContent).not.toContain("host-a");
  });

  it("does not repopulate a disposed prompt after an in-flight response fails", async () => {
    const pending = pendingResponse();
    const root = document.createElement("div");
    const handle = mount(root);
    emitRequest(samplePayload());
    root.querySelector<HTMLButtonElement>("button")!.click();
    handle.dispose();
    pending.reject(new Error("late response"));
    await flush();
    expect(root.childElementCount).toBe(0);
  });

  it("submits one decision even if both detached button handlers are dispatched", () => {
    pendingResponse();
    const root = document.createElement("div");
    mount(root);
    emitRequest(samplePayload());
    const buttons = root.querySelectorAll("button");
    buttons[0].dispatchEvent(new Event("click"));
    buttons[1].dispatchEvent(new Event("click"));
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it("waits for all listener registrations, including request-closed", async () => {
    let finish!: (unlisten: () => void) => void;
    const closedRegistration = new Promise<() => void>((resolve) => { finish = resolve; });
    listenMock.mockImplementation((name) => name === "hostkey://request-closed"
      ? closedRegistration : Promise.resolve(vi.fn()));
    const handle = mount(document.createElement("div"));
    const ready = vi.fn();
    void handle.ready.then(ready);
    await flush();
    expect(ready).not.toHaveBeenCalled();
    finish(vi.fn());
    await handle.ready;
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("reports failed listener readiness and still unlistens successful registrations on dispose", async () => {
    const unlisten = vi.fn();
    listenMock.mockImplementation((name) => name === "hostkey://request-closed"
      ? Promise.reject(new Error("listen failed")) : Promise.resolve(unlisten));
    const handle = mount(document.createElement("div"));
    await expect(handle.ready).rejects.toThrow("listen failed");
    handle.dispose();
    await flush();
    expect(unlisten).toHaveBeenCalledTimes(2);
  });
});
