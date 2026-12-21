// Shape and word of a host's state, the same in the pill of the host row
// (`sidebar.ts`) and on the icon rail (`sidebar-rail.ts`).
import type { HostState } from "../state/app-state";
import { t } from "../i18n/t";

export interface HostIndicator {
  /** The state to show: while the app reconnects the host by itself,
   * "Offline" stands between two attempts instead of the red "Failed" (UX
   * spec §5.4). */
  shown: HostState;
  /** The classes of the shape. */
  cls: string;
  label: string;
}

/** The words are "Online" and "Offline", not "Connected" and "Disconnected":
 * next to the long words the host name would have too little room in a
 * sidebar of 240 px, and IP addresses would be cut off (implementation
 * addendum of the UI v2 spec). The keys `sidebar.pill.*` contain them;
 * "Connecting…" and "Failed" are short already and keep their own keys.
 * `small` is the small size of the two dots, for the badge on the rail. */
export function hostIndicator(state: HostState, reconnecting: boolean, small = false): HostIndicator {
  const shown = reconnecting && state === "failed" ? "disconnected" : state;
  const dot = small ? "ind ind-sm" : "ind";
  switch (shown) {
    case "connected":
      return { shown, cls: `${dot} ind-on`, label: t("sidebar.pill.connected") };
    case "disconnected":
      return { shown, cls: `${dot} ind-off`, label: t("sidebar.pill.disconnected") };
    case "connecting":
      return { shown, cls: "ind ind-connecting", label: t("sidebar.state.connecting") };
    case "failed":
      return { shown, cls: "ind ind-fail", label: t("sidebar.state.failed") };
  }
}
