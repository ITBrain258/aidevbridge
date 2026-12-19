// The host key prompt (trust on first use): shows the question the backend
// reports with `hostkey://request` and answers it with `respond_host_key`.
// Mounted ONCE and GLOBALLY (see `main.ts`), whatever view is visible,
// because a connect can start from many places (for example the first run,
// "Add host", the sidebar, a tile's "Reconnect", "Save" in "Edit host", quick
// open, the app start, an automatic reconnect) and the question waits in the
// middle of the SSH handshake on the Rust side for an explicit decision
// (`TofuPolicy` in `commands.rs`).
//
// Shows ONLY the fingerprint (`SHA256:...`), NEVER a raw base64 key: the
// payload of `hostkey://request` (`HostKeyRequest` in `commands.rs`) does not
// even carry the raw key, only `fingerprint`. So this view cannot show a raw
// key by its structure, not only by discipline (see the tests).
//
// NEVER calls `respond_host_key` by itself: only a click on "Trust and
// continue" or "Reject" sends it (see the tests: no invoke() before a click).
//
// Two promises about how a question ends:
//
// (a) A failed `respond_host_key` for the question still on screen (the
// backend no longer knows it, say, and its close event has not arrived yet)
// is shown through `showNotice` AND stays until the user clicks "Dismiss".
// Hence no `finally { renderNext() }` in `respond`: in the same synchronous
// pass it would remove the notice from the DOM before the browser ever
// painted it. A failure that arrives after the question was closed or expired
// shows nothing: by then the view has moved on, and for an expired question
// the connection error says what happened.
//
// (b) Every request carries `expires_at_unix_ms`, a Unix time in ms that
// mirrors the backend's deadline for THIS request (the backend itself decides
// on a monotonic clock; see the doc comment of `HostKeyRequest`). This view
// shows a live countdown from it (a hidden clock is a bad property for a
// security decision with a time limit) AND closes itself once the deadline
// passes, without the user having to click. Why it closed is said by the one
// sentence of UX spec §10 that the backend sends with the connection error
// (`connect_timeout`); it shows where every connection error shows. A
// sentence of its own here would be a second, different text for the same
// expired question. A request that expired BEFORE it was rendered (a second
// one, say, whose own deadline ran on in the backend while it waited behind
// an open first question) is never built as an interactive dialog: a
// `respond_host_key` for it would only hit the error path, because the
// backend has already forgotten it.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { t } from "../i18n/t";

/** Matches `commands::HostKeyRequest` (`serde::Serialize`). `fingerprint` is
 * already the finished `SHA256:...` string, no raw key material.
 * `expires_at_unix_ms`: see (b) in the comment at the top of this file. */
interface HostKeyRequestPayload {
  request_id: number;
  host: string;
  port: number;
  key_type: string;
  fingerprint: string;
  expires_at_unix_ms: number;
  /** The user removed the host's old key in this run ("Remove old key",
   * design 2026-12-19 §7). Optional: an older backend sends no field. */
  after_removal?: boolean;
}

/** Matches `commands::HostKeyPersistFailure`. */
interface HostKeyPersistFailurePayload {
  host: string;
  port: number;
  message: string;
}

interface HostKeyRequestClosedPayload {
  request_id: number;
  expires_at_unix_ms: number;
  reason: "cancelled" | "expired" | "answered" | "unavailable";
}

export interface HostKeyPromptHandle {
  readonly ready: Promise<void>;
  dispose(): void;
}

export interface HostKeyPromptOptions {
  /** Reports EVERY change between "this view shows something" and "it is
   * empty", and ONLY a real change, not every rebuild of the content
   * (`renderNext` first empties `root` and fills it again in the same
   * synchronous pass; a signal derived from `root.childElementCount` at both
   * points would flicker false/true and let the caller act in the middle of a
   * transition).
   *
   * Why this callback exists: the prompt can appear over an open overlay
   * (`openDialog` in `dialog.ts`, "Add host" for example). It lies above it
   * (stacking ladder in `styles.css`), but the overlay brings two things no
   * z-index undoes: its focus trap and its reachability with Tab. The caller
   * has to switch both off while the prompt shows something, and it can do
   * that only if it is told.
   *
   * Deliberately NO state the caller can query: an `isOpen()` method would
   * have to be polled, and the moment of the change is exactly what the
   * caller has to react to. */
  onOpenChange?(open: boolean): void;
  /** A question expired and disappears silently (UX spec §10). The sentence
   * for it comes with the connection error; only the path that connected
   * knows whether it has to be announced, so this view reports only the host
   * and port of the question (`host` is the hostname the connect used). */
  onExpired?(request: { host: string; port: number }): void;
  /** How long "Trust and continue" stays locked after a question appears;
   * [`TRUST_DELAY_MS`] by default, 0 for none. */
  trustDelayMs?: number;
}

/** How long "Trust and continue" stays locked when a question appears, also
 * the next waiting one: the second click of a double click on the first
 * question must not trust the next one unread (point 15 of the review of
 * 2026-11-10). "Reject" stays active: rejecting by mistake only fails the
 * connection. */
export const TRUST_DELAY_MS = 700;

/**
 * Mounts the host key prompt view into `root`. `root` stays empty while no
 * question is pending: a request fills it, an answer (a click) empties it
 * again, or shows the next waiting request if several arrived in the meantime
 * (a queue instead of overwriting, so that no question is lost silently).
 *
 * Also mounts a notice banner INDEPENDENT of `root`, directly in
 * `document.body`, for `hostkey://persist-failed`. The request dialog in
 * `root` uses `root.childElementCount === 0` as its "nothing shown right now"
 * signal, to decide whether a newly arriving request may be rendered at once
 * (see below). A persist failure notice inside `root` would break that
 * signal and leave a WAITING, real question stuck in the queue while the user
 * sees only an unrelated notice.
 */
export function mountHostKeyPrompt(
  root: HTMLElement,
  opts: HostKeyPromptOptions = {},
): HostKeyPromptHandle {
  const queue: HostKeyRequestPayload[] = [];
  let disposed = false;
  let currentRequest: HostKeyRequestPayload | null = null;
  let responsePending = false;
  // Close can arrive before request across asynchronous event delivery. Keep
  // only still-relevant IDs; after their original deadline no dialog is usable.
  const closedRequests = new Map<number, number>();
  let closedRequestsTimer: ReturnType<typeof setTimeout> | null = null;

  function pruneClosedRequests(): void {
    if (closedRequestsTimer !== null) clearTimeout(closedRequestsTimer);
    closedRequestsTimer = null;
    const now = Date.now();
    for (const [id, expiry] of closedRequests) {
      if (expiry <= now) closedRequests.delete(id);
    }
    if (closedRequests.size > 0) {
      let nextExpiry = Infinity;
      for (const expiry of closedRequests.values()) nextExpiry = Math.min(nextExpiry, expiry);
      closedRequestsTimer = setTimeout(pruneClosedRequests, Math.min(nextExpiry - now, 2_147_483_647));
    }
  }

  function rememberClosed(req: { request_id: number; expires_at_unix_ms: number }): void {
    closedRequests.set(req.request_id, req.expires_at_unix_ms);
    pruneClosedRequests();
  }

  // The state last REPORTED (see `HostKeyPromptOptions.onOpenChange`), not
  // the current content of `root`, which is empty for a moment during a
  // transition without the view having closed.
  let notifiedOpen = false;
  // Where the focus returns when nothing shows here any more (WAI-ARIA
  // dialog pattern, the same as `lastFocusedBeforeDialog` in `dialog.ts`).
  // Remembered on the change from empty to filled, not on every rebuild:
  // otherwise it would hold the button of the PREVIOUS question, which is
  // about to be gone.
  let focusBeforePrompt: HTMLElement | null = null;

  function rememberFocusIfClosed(): void {
    if (notifiedOpen) return;
    focusBeforePrompt = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }

  /** Reports a REAL change of the display state and returns the focus when
   * the view closes. Called at the END of every transition, never in the
   * middle of one. */
  function syncOpen(): void {
    const open = root.childElementCount > 0;
    if (open === notifiedOpen) return;
    notifiedOpen = open;
    // The order is a correctness condition, not polish: on this report the
    // caller sets `inert` on `#dialog-root` and `#app` (`setHostKeyPromptOpen`
    // in `dialog.ts`). A `focus()` on an element that is still inside an
    // inert subtree does nothing in the browser, so report first (the subtree
    // becomes usable again), then return the focus.
    opts.onOpenChange?.(open);
    if (open) return;
    if (focusBeforePrompt && document.contains(focusBeforePrompt)) {
      focusBeforePrompt.focus();
    }
    focusBeforePrompt = null;
  }

  // Timers bound to the dialog shown in `root` RIGHT NOW: a running countdown
  // (interval) and an expiry timeout. `clear()` ALWAYS clears them first,
  // before new content is built; otherwise a timer left over from an earlier
  // display would later act on content of `root` that has changed since
  // (remove a next request early, say).
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  let countdownTimer: ReturnType<typeof setInterval> | null = null;
  let trustTimer: ReturnType<typeof setTimeout> | null = null;
  const trustDelayMs = opts.trustDelayMs ?? TRUST_DELAY_MS;

  function clearTimers(): void {
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
    if (trustTimer !== null) {
      clearTimeout(trustTimer);
      trustTimer = null;
    }
    if (countdownTimer !== null) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  }

  function clear(): void {
    clearTimers();
    currentRequest = null;
    responsePending = false;
    root.replaceChildren();
  }

  function renderNext(): void {
    clear();
    const next = queue.shift();
    if (!next) {
      // End of the transition: nothing is pending any more. `render()`
      // reports the other outcome itself (through `buildDialog`), so ONLY the
      // empty case reports here; otherwise a needless "closed"/"open" pair
      // would be reported between `clear()` and the refill.
      syncOpen();
      return;
    }
    render(next);
  }

  /** Shows a lasting error message (a) with a "Dismiss" button that moves on
   * to the next waiting request. The message stays until the user clicks it
   * away, because a failed answer has no time limit that would resolve it by
   * itself. */
  function showNotice(message: string): void {
    rememberFocusIfClosed();
    clear();

    const notice = document.createElement("p");
    notice.setAttribute("role", "alert");
    notice.textContent = message;
    root.appendChild(notice);

    const dismissButton = document.createElement("button");
    dismissButton.type = "button";
    dismissButton.className = "btn btn--secondary btn--row";
    dismissButton.textContent = t("hostKeyPrompt.dismiss");
    dismissButton.addEventListener("click", () => {
      renderNext();
    });
    root.appendChild(dismissButton);

    syncOpen();
  }

  /** An expired question disappears silently (b), and the next waiting one
   * comes up. The one sentence for it comes from the backend with the
   * connection error (UX spec §10, see the comment at the top); `onExpired`
   * lets the caller announce it where no alert reads it out anyway. */
  function dropExpired(req: HostKeyRequestPayload): void {
    opts.onExpired?.({ host: req.host, port: req.port });
    renderNext();
  }

  async function respond(requestId: number, accept: boolean): Promise<void> {
    const req = currentRequest;
    if (disposed || !req || req.request_id !== requestId || responsePending) return;
    if (req.expires_at_unix_ms <= Date.now()) {
      dropExpired(req);
      return;
    }
    responsePending = true;
    for (const button of root.querySelectorAll<HTMLButtonElement>("button")) button.disabled = true;
    // Keep the expiry running while the IPC response is pending. Its eventual
    // resolution owns only this request, never a newer dialog or notice.
    try {
      await invoke("respond_host_key", { requestId, accept });
      if (disposed || currentRequest !== req) return;
      rememberClosed(req);
      renderNext();
    } catch (error) {
      if (disposed || currentRequest !== req) return;
      rememberClosed(req);
      // The backend may no longer know the request (answered, timed out or
      // cancelled) while its close event has not arrived yet; the answer then
      // has no effect. The failure is shown anyway, and stays until the user
      // clicks it away, instead of vanishing silently (see (a) at the top).
      showNotice(t("hostKeyPrompt.respondError", { message: String(error) }));
    }
  }

  function buildDialog(req: HostKeyRequestPayload, remainingMs: number): void {
    const dialog = document.createElement("div");
    // The same panel as the generic overlays (UI v2 spec §11.1, `openDialog`
    // in `dialog.ts`): a head with the heading, a scrolling body, the same
    // surface, radius and shadow. `.host-key-prompt` stays next to it: it
    // carries the narrower width (440 instead of 480 px) and is the selector
    // the tests find this dialog by. NO close button in the head: this dialog
    // has no third way out next to "Reject" and "Trust and continue" (the
    // same reason Escape does nothing here).
    dialog.className = "host-key-prompt dialog-panel";
    dialog.setAttribute("role", "alertdialog");
    // The dialog itself is the focus target when it appears (see
    // `dialog.focus()` below): `-1` keeps the node out of the tab order but
    // makes it focusable from code.
    // Deliberately the CONTAINER, not "Reject" or "Trust and continue": a
    // preselected answer would be exactly the wrong convenience for a
    // security question (a reflex Enter would answer it unread). From here,
    // Tab leads into the two buttons.
    dialog.tabIndex = -1;
    // Keyboard and assistive technology: `role="alertdialog"` alone does not
    // make the dialog explicitly MODAL for assistive technology, and without
    // `aria-labelledby` it has no name; both are added here. The heading's id
    // is fixed; it stays unique because `clear()` removes the previous dialog
    // completely before `buildDialog` runs again.
    dialog.setAttribute("aria-modal", "true");

    const heading = document.createElement("h2");
    heading.textContent = t("hostKeyPrompt.heading");
    const head = document.createElement("div");
    head.className = "dialog-head";
    head.appendChild(heading);
    dialog.appendChild(head);
    heading.id = "host-key-prompt-title";
    dialog.setAttribute("aria-labelledby", heading.id);

    // Everything else goes into the scrolling body: a long fingerprint must
    // not push the head away.
    const body = document.createElement("div");
    body.className = "dialog-body";
    dialog.appendChild(body);

    const intro = document.createElement("p");
    intro.textContent = t("hostKeyPrompt.body", {
      host: req.host,
      port: String(req.port),
    });
    body.appendChild(intro);

    const fingerprintLabel = document.createElement("p");
    fingerprintLabel.className = "host-key-prompt-fingerprint-label";
    fingerprintLabel.textContent = t("hostKeyPrompt.fingerprint.label", {
      keyType: req.key_type,
    });
    body.appendChild(fingerprintLabel);

    // A node with a class of its own, so that a test can check THIS text: the
    // fingerprint itself, not the label around it.
    const fingerprintValue = document.createElement("code");
    fingerprintValue.className = "host-key-prompt-fingerprint-value";
    fingerprintValue.textContent = req.fingerprint;
    body.appendChild(fingerprintValue);

    // First-run spec 2026-11-15 §6: one sentence says that the question is
    // expected here and what to compare the fingerprint with; without it a
    // new user is left with blind trust or rejecting. A host `known_hosts`
    // lists with a readable key of another type gets no question: its key
    // is refused as a changed key, as in OpenSSH. Right after "Remove old
    // key" a new key is expected for another reason, a server set up again,
    // and the sentence says that instead (design 2026-12-19 §7).
    const firstContact = document.createElement("p");
    firstContact.className = "host-key-prompt-first-contact";
    firstContact.textContent = t(req.after_removal === true ? "hostKeyPrompt.afterRemoval" : "hostKeyPrompt.firstContact");
    body.appendChild(firstContact);

    // The countdown ((b) at the top): a security decision with a time limit
    // should not hide the limit; otherwise the dialog seems to vanish for no
    // reason once the deadline passes. Recomputed every second from
    // `req.expires_at_unix_ms` (not counted down from a stored start value),
    // so that it stays right when timers were throttled in the background
    // meanwhile.
    const countdown = document.createElement("p");
    countdown.className = "host-key-prompt-countdown";
    body.appendChild(countdown);

    function updateCountdown(): void {
      const remaining = Math.max(0, req.expires_at_unix_ms - Date.now());
      const seconds = Math.ceil(remaining / 1000);
      countdown.textContent = t("hostKeyPrompt.expiresIn", { seconds: String(seconds) });
    }
    updateCountdown();
    countdownTimer = setInterval(updateCountdown, 1000);

    const actions = document.createElement("div");
    actions.className = "host-key-prompt-actions";

    const rejectButton = document.createElement("button");
    rejectButton.type = "button";
    // Rejecting is the destructive way out (the connection fails), trusting
    // the primary one: UI v2 spec §11.4 gives the roles this way round.
    rejectButton.className = "btn btn--danger";
    rejectButton.textContent = t("hostKeyPrompt.reject");
    rejectButton.addEventListener("click", () => {
      void respond(req.request_id, false);
    });

    const acceptButton = document.createElement("button");
    acceptButton.type = "button";
    acceptButton.className = "btn btn--primary";
    acceptButton.textContent = t("hostKeyPrompt.accept");
    acceptButton.addEventListener("click", () => {
      void respond(req.request_id, true);
    });
    if (trustDelayMs > 0) {
      acceptButton.disabled = true;
      trustTimer = setTimeout(() => {
        trustTimer = null;
        if (!responsePending) acceptButton.disabled = false;
      }, trustDelayMs);
    }

    actions.appendChild(rejectButton);
    actions.appendChild(acceptButton);
    body.appendChild(actions);

    root.appendChild(dialog);

    // Closes itself on expiry ((b) at the top): nobody has to click for an
    // expired dialog to go away (see `dropExpired`).
    expiryTimer = setTimeout(() => {
      dropExpired(req);
    }, remainingMs);

    // Report first, then focus (see the comment on the order in `syncOpen`).
    // The focus MUST go here: with an overlay open behind it, the focus is in
    // THAT overlay's focus trap. Covering it by z-index alone would make the
    // prompt visible and clickable but not usable, and the rule that the
    // whole interface works with the keyboard alone would fail at a security
    // decision of all places.
    syncOpen();
    dialog.focus();
  }

  function render(req: HostKeyRequestPayload): void {
    rememberFocusIfClosed();
    currentRequest = req;
    const remainingMs = req.expires_at_unix_ms - Date.now();
    if (remainingMs <= 0) {
      // The deadline passed WHILE this request waited in the queue (a second
      // question, say, whose own deadline in the backend ran on unseen while
      // the first was open; at most `HOST_KEY_PROMPT_TIMEOUT`, 60 s, in
      // `commands.rs`). The backend's `decide()` has already ended its wait
      // and forgotten the entry, so a `respond_host_key` for this
      // `request_id` would only hit the error path. Never build it as an
      // interactive dialog with dead buttons.
      dropExpired(req);
      return;
    }
    buildDialog(req, remainingMs);
  }

  const unlistenPromise = listen<HostKeyRequestPayload>("hostkey://request", (event) => {
    if (disposed) return;
    pruneClosedRequests();
    if (closedRequests.has(event.payload.request_id) ||
      currentRequest?.request_id === event.payload.request_id ||
      queue.some((req) => req.request_id === event.payload.request_id)) return;
    queue.push(event.payload);
    // Render only when NOTHING is shown right now; otherwise a second request
    // arriving while the first is open would push the first out of the DOM
    // unanswered.
    if (root.childElementCount === 0) {
      renderNext();
    }
  });

  const closedUnlistenPromise = listen<HostKeyRequestClosedPayload>("hostkey://request-closed", (event) => {
    if (disposed) return;
    const closed = event.payload;
    rememberClosed(closed);
    const queuedIndex = queue.findIndex((req) => req.request_id === closed.request_id);
    const queued = queuedIndex >= 0 ? queue.splice(queuedIndex, 1)[0] : null;
    // A waiting question that was never shown can expire too; its connection
    // error needs the same report as that of a shown one.
    if (queued && closed.reason === "expired") opts.onExpired?.({ host: queued.host, port: queued.port });
    const current = currentRequest;
    if (current?.request_id !== closed.request_id) return;
    // Every reason closes silently (see `dropExpired`).
    if (closed.reason === "expired") dropExpired(current);
    else renderNext();
  });

  // The persist failure banner: deliberately NOT in `root` (see the doc
  // comment above) but a node of its own directly in `document.body`. Such a
  // notice can arrive AFTER the question for its request was answered and
  // removed from `root` (`decide()` calls `sink.notify_persist_failed` only
  // AFTER the answer, see `commands.rs`), or while `root` shows an ENTIRELY
  // DIFFERENT open question. Neither may push the request dialog out.
  // Look and position live in `src/styles.css`
  // (`.host-key-persist-failure-banner`), NOT inline here, see the comment
  // there: an author rule with `display` beats the `[hidden]` UA rule. So
  // `display: flex` is set only in
  // `.host-key-persist-failure-banner:not([hidden])`, and the global rule
  // `[hidden] { display: none !important }` in styles.css restores `hidden`
  // everywhere.
  const persistFailureBanner = document.createElement("div");
  persistFailureBanner.className = "host-key-persist-failure-banner";
  persistFailureBanner.setAttribute("role", "alert");
  persistFailureBanner.hidden = true;

  const persistFailureText = document.createElement("span");
  persistFailureBanner.appendChild(persistFailureText);

  const persistFailureDismiss = document.createElement("button");
  persistFailureDismiss.type = "button";
  // A row button as in the global error banner (UI v2 spec §11.2): both are
  // narrow strips, no place for a 32 px button.
  persistFailureDismiss.className = "btn btn--secondary btn--row";
  persistFailureDismiss.textContent = t("hostKeyPrompt.dismiss");
  persistFailureDismiss.addEventListener("click", () => {
    persistFailureBanner.hidden = true;
  });
  persistFailureBanner.appendChild(persistFailureDismiss);

  document.body.appendChild(persistFailureBanner);

  const persistFailureUnlistenPromise = listen<HostKeyPersistFailurePayload>(
    "hostkey://persist-failed",
    (event) => {
      if (disposed) return;
      persistFailureText.textContent = t("hostKeyPrompt.persistFailed", {
        host: event.payload.host,
        port: String(event.payload.port),
        message: event.payload.message,
      });
      persistFailureBanner.hidden = false;
    },
  );

  const registrations = [unlistenPromise, closedUnlistenPromise, persistFailureUnlistenPromise];
  const ready = Promise.all(registrations).then(() => {});
  // Consumers surface readiness failures at their connect/startup boundary.
  // Also handle rejection if the view is disposed before a consumer awaits it.
  void ready.catch(() => {});

  return {
    ready,
    dispose() {
      disposed = true;
      for (const registration of registrations) {
        void registration.then((unlisten) => unlisten()).catch(() => {});
      }
      queue.length = 0;
      closedRequests.clear();
      if (closedRequestsTimer !== null) clearTimeout(closedRequestsTimer);
      closedRequestsTimer = null;
      clear();
      // Tearing down is a transition too: if a question was still shown, the
      // caller has to learn that it is gone; otherwise `#dialog-root` and
      // `#app` would stay inert (`setHostKeyPromptOpen` in `dialog.ts`).
      syncOpen();
      persistFailureBanner.remove();
    },
  };
}
