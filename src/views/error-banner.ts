// The global error banner, and the errors nobody caught, which it shows.

import { t } from "../i18n/t";
import { appVersionLine } from "../version";

/** How long a neutral notice such as the limit (spec 2026-10-19 §5.3) stays
 * before it closes itself (`mountGlobalErrorBanner`). */
export const NEUTRAL_NOTICE_MS = 6000;

/** Spec 2026-10-19 §5.3: neutral for a notice that is not an error. */
type BannerTone = "danger" | "neutral";

/** Shows a message in the banner; `details` is the raw text behind "Copy
 * details". */
export type ShowGlobalError = (message: string, details?: string, tone?: BannerTone) => void;

/** The banner for messages that have no host- or tile-specific place:
 * `GridOptions.onTerminalError` (which passes no tile ID), failed session
 * creation, kills and edits, the tile limits and other notices. A global
 * notice the user can dismiss is the one place that carries all of them.
 * The same pattern as `host-key-prompt.ts`'s `persistFailureBanner`: its
 * own node, directly in `document.body`.
 *
 * UX spec §10: the sentence says what happened and what to do; the
 * backend's raw text (`details`) is only behind "Copy details", with the
 * version line before it as for "Copy diagnostics". Without raw text the
 * button is hidden. */
export function mountGlobalErrorBanner(grid: HTMLElement): ShowGlobalError {
  const banner = document.createElement("div");
  banner.className = "global-error-banner";
  banner.setAttribute("role", "alert");
  banner.hidden = true;

  const text = document.createElement("span");
  banner.appendChild(text);

  let currentDetails: string | null = null;
  const copyButton = document.createElement("button");
  copyButton.type = "button";
  copyButton.className = "btn btn--text btn--row";
  copyButton.textContent = t("app.copyDetails");
  copyButton.hidden = true;
  copyButton.addEventListener("click", () => {
    // Best effort like "Copy diagnostics": without a clipboard nothing
    // happens.
    if (currentDetails === null || !navigator.clipboard) return;
    void navigator.clipboard.writeText(`${appVersionLine()}\n${currentDetails}`).catch(() => {});
  });
  banner.appendChild(copyButton);

  const dismissButton = document.createElement("button");
  dismissButton.type = "button";
  // A row button in the strip (UI v2 spec §11.2): secondary, 26 px high; a
  // 32 px button would not fit the narrow banner strip.
  dismissButton.className = "btn btn--secondary btn--row";
  dismissButton.textContent = t("app.dismiss");
  banner.appendChild(dismissButton);

  document.body.appendChild(banner);

  // Spec 2026-10-19 §5.3: the neutral notice (the limit) closes itself
  // after `NEUTRAL_NOTICE_MS` and on the next press in a tile; staying, it
  // would cover the headers of the first two tiles at 9 tiles. An error
  // stays until the user closes it.
  let neutral = false;
  let hideTimer: number | undefined;
  // An error covered by a neutral notice comes back as soon as the notice
  // closes (timer, press in a tile, or "Dismiss"): an error stays until the
  // user closes it (spec 2026-10-19 §5.3). A new error replaces older
  // ones.
  let coveredError: { message: string; details: string | null } | null = null;

  const show = (message: string, details: string | null, tone: BannerTone) => {
    text.textContent = message;
    currentDetails = details;
    copyButton.hidden = currentDetails === null;
    neutral = tone === "neutral";
    banner.classList.toggle("global-error-banner--neutral", neutral);
    window.clearTimeout(hideTimer);
    hideTimer = neutral ? window.setTimeout(hide, NEUTRAL_NOTICE_MS) : undefined;
    banner.hidden = false;
  };
  const hide = () => {
    window.clearTimeout(hideTimer);
    hideTimer = undefined;
    if (neutral && coveredError !== null) {
      const covered = coveredError;
      coveredError = null;
      show(covered.message, covered.details, "danger");
      return;
    }
    banner.hidden = true;
  };
  dismissButton.addEventListener("click", hide);
  grid.addEventListener(
    "pointerdown",
    (event) => {
      if (neutral && !banner.hidden && event.target instanceof Element && event.target.closest(".tile")) hide();
    },
    true,
  );

  return (message: string, details?: string, tone: BannerTone = "danger") => {
    if (tone === "neutral") {
      // A notice over a notice keeps the error already covered.
      if (!banner.hidden && !neutral) coveredError = { message: text.textContent ?? "", details: currentDetails };
    } else {
      coveredError = null;
    }
    show(message, details ?? null, tone);
  };
}

export interface UnexpectedErrors {
  /** Shows an unexpected error in the banner. */
  report(error: unknown): void;
  /** Removes the listeners. */
  dispose(): void;
}

/** A rejected promise without `catch`, or a throw in a callback, would
 * otherwise show only in a console nobody has open, and the interface
 * would stall without saying why. The global banner shows both, with the
 * raw text behind "Copy details". */
export function watchUnexpectedErrors(showGlobalError: ShowGlobalError): UnexpectedErrors {
  /** The raw texts of errors already shown: each appears once per run.
   * Otherwise an error that comes back with every poll would bring the
   * banner back after every "Dismiss". */
  const reportedUnexpectedErrors = new Set<string>();
  /** At most this many different errors per run. If each carries another
   * raw text (a counter, a time), the set above does not help, and the
   * banner would come back without end. */
  const UNEXPECTED_ERROR_LIMIT = 20;

  function unexpectedErrorDetails(error: unknown): string {
    if (error instanceof Error) {
      // Chromium starts `stack` with the name and message; WebKit leaves
      // them out.
      const head = String(error);
      const stack = error.stack ?? "";
      return stack === "" || stack.startsWith(head) ? stack || head : `${head}\n${stack}`;
    }
    // The backend's errors are objects like `{ code, message }`.
    if (typeof error === "object" && error !== null) return JSON.stringify(error) ?? String(error);
    return String(error);
  }

  /** Shows an unexpected error in the banner. Never throws itself: a throw
   * here would arrive at the same listeners as a new error. */
  function reportUnexpectedError(error: unknown): void {
    try {
      let details = "";
      try {
        details = unexpectedErrorDetails(error);
      } catch {
        // A value that cannot be described: the banner without raw text.
      }
      if (reportedUnexpectedErrors.has(details) || reportedUnexpectedErrors.size >= UNEXPECTED_ERROR_LIMIT) return;
      reportedUnexpectedErrors.add(details);
      showGlobalError(t("app.unexpectedError"), details === "" ? undefined : details);
    } catch {
      // See above: nothing to do that could not throw again.
    }
  }

  function onUnhandledRejection(event: PromiseRejectionEvent): void {
    reportUnexpectedError(event.reason);
  }

  function onWindowError(event: ErrorEvent): void {
    try {
      const message = typeof event.message === "string" ? event.message : "";
      // This is how Chromium reports that a ResizeObserver did not finish
      // in one pass; it catches up in the next. Not an error.
      if (message.startsWith("ResizeObserver loop")) return;
      // Without an error object: "Script error." from a foreign origin,
      // about which the browser reveals nothing; there would be nothing to
      // show.
      if (event.error == null && (message === "" || message.startsWith("Script error"))) return;
      reportUnexpectedError(event.error ?? message);
    } catch {
      // Like `reportUnexpectedError`: the listener never throws.
    }
  }

  window.addEventListener("unhandledrejection", onUnhandledRejection);
  window.addEventListener("error", onWindowError);

  return {
    report: reportUnexpectedError,
    dispose() {
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
      window.removeEventListener("error", onWindowError);
    },
  };
}
