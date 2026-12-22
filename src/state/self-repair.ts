// Self-repair of the control connection (UX spec §5.3).
//
// Hosts with a key or ssh-agent repair a broken control connection
// themselves while their terminal connection lives: attempts after 2, 5,
// 15, 30 and 60 s (each +-20 %), at most five per outage, by the same path
// as "Restore updates" but without a secret. The series ends with `ready`
// (the outage is over), with `authentication_required` (the form appears),
// after the fifth failure (the box appears), on a host key error, and when
// the connection ends. No new outage begins before `ready`: further
// `degraded` events of the same outage start no second series.

import { invoke } from "@tauri-apps/api/core";
import type { AuthChoice } from "../views/host-form";
import type { AppState, Host } from "./app-state";
import { retryDelay } from "./retry-schedule";

/** What a repair call means for the self-repair: `started` when it reached
 * the backend (only then does it count as an attempt), and the error code
 * of a refusal. On a host key error the series stops by this code, even
 * when the error's event came first. */
export interface RepairOutcome {
  started: boolean;
  failure: string | null;
}

export interface SessionConnection {
  host: Host;
  runtimeId: string;
  generation: number;
}

export interface SelfRepairDeps {
  state: AppState;
  /** The host's live connection; `null` without one. */
  sessionConnection: (hostId: string) => SessionConnection | null;
  isCurrentConnection: (connection: SessionConnection) => boolean;
  /** An attempt: the path of "Restore updates". */
  onRepairControl: (hostId: string, auth: AuthChoice) => Promise<RepairOutcome>;
  onCancelControlRepair: (hostId: string) => void;
  /** Opens the form of "Restore updates" at the host. */
  openControlRepair: (hostId: string) => void;
}

export interface SelfRepairs {
  /** Follows the control state an event has just applied. */
  follow(host: Host): void;
  /** Window focus: a waiting attempt starts at once. */
  wake(): void;
  /** Ends the host's series: its connection ends, or a new one starts. */
  cancel(hostId: string): void;
  /** Clears all timers (the run of `main()` ends). */
  dispose(): void;
}

interface SelfRepair {
  connection: SessionConnection;
  /** Attempts of this outage that reached the backend. */
  attempts: number;
  /** waiting: the timer runs; running: an attempt is in flight; settling:
   * the attempt has returned and its result is still to come as an event;
   * stopped: the series is over, and the box or the form stays until
   * `ready`. */
  phase: "waiting" | "running" | "settling" | "stopped";
  /** The delay before the next attempt, or the deadline for "settling". */
  timer: ReturnType<typeof setTimeout> | null;
}

export function createSelfRepair(deps: SelfRepairDeps): SelfRepairs {
  const { state, sessionConnection, isCurrentConnection, onRepairControl, onCancelControlRepair, openControlRepair } = deps;
  let disposed = false;
  const selfRepairs = new Map<string, SelfRepair>();
  /** If the deciding event does not arrive after an attempt, the attempt
   * counts as failed after this deadline. The call has returned by then, and
   * its event otherwise comes at the same moment. */
  const SELF_REPAIR_SETTLE_MS = 20_000;

  function selfRepairAuth(host: Host): AuthChoice {
    // The same choice as the form, without passphrase and without password.
    // Deliberately not `storedAuthChoice`: the self-repair never takes a
    // password (`startSelfRepair` skips password hosts).
    return host.authKind === "key" && host.keyPath
      ? { kind: "key", path: host.keyPath, passphrase: "" }
      : { kind: "agent" };
  }

  /** Follows the control state an event has just applied. */
  function followControlForSelfRepair(host: Host): void {
    const stale = selfRepairs.get(host.id);
    if (stale && !isCurrentConnection(stale.connection)) cancelSelfRepair(host.id);
    const repair = selfRepairs.get(host.id);
    const control = state.controlForHost(host.id).state;
    if (control === "ready") finishSelfRepair(host.id);
    else if (!repair) {
      if (control === "degraded") startSelfRepair(host);
    } else if (control === "authentication_required" && repair.phase !== "stopped") {
      stopSelfRepair(host.id, repair, true);
    } else if (repair.phase === "settling") {
      settleSelfRepair(host.id, repair);
    }
  }

  function startSelfRepair(host: Host): void {
    const connection = sessionConnection(host.id);
    if (!connection || (host.authKind !== "agent" && host.authKind !== "key")) return;
    const repair: SelfRepair = { connection, attempts: 0, phase: "waiting", timer: null };
    selfRepairs.set(host.id, repair);
    state.setControlSelfRepairing(host.id, true);
    scheduleSelfRepair(host.id, repair);
  }

  function clearSelfRepairTimer(repair: SelfRepair): void {
    if (repair.timer !== null) clearTimeout(repair.timer);
    repair.timer = null;
  }

  /** Waits for the next attempt, or ends the series after the fifth. */
  function scheduleSelfRepair(hostId: string, repair: SelfRepair): void {
    clearSelfRepairTimer(repair);
    const delay = retryDelay(repair.attempts);
    if (delay === null) {
      stopSelfRepair(hostId, repair, false);
      return;
    }
    repair.phase = "waiting";
    if (!disposed) repair.timer = setTimeout(() => void runSelfRepair(hostId, repair), delay);
  }

  async function runSelfRepair(hostId: string, repair: SelfRepair): Promise<void> {
    if (disposed || selfRepairs.get(hostId) !== repair || repair.phase !== "waiting") return;
    clearSelfRepairTimer(repair);
    if (!isCurrentConnection(repair.connection)) {
      cancelSelfRepair(hostId);
      return;
    }
    repair.phase = "running";
    const outcome = await onRepairControl(hostId, selfRepairAuth(repair.connection.host));
    if (selfRepairs.get(hostId) !== repair || repair.phase !== "running") return;
    // Only an attempt that reached the backend uses up one of the five.
    if (outcome.started) repair.attempts += 1;
    // Never go on after a host key error: the backend reports it as degraded,
    // but it must not cause another attempt.
    if (outcome.failure === "host_key_rejected") stopSelfRepair(hostId, repair, false);
    else settleSelfRepair(hostId, repair);
  }

  /** Evaluates the control state after an attempt. */
  function settleSelfRepair(hostId: string, repair: SelfRepair): void {
    const control = state.controlForHost(hostId).state;
    if (control === "ready") finishSelfRepair(hostId);
    else if (control === "authentication_required") stopSelfRepair(hostId, repair, true);
    else if (control === "degraded") scheduleSelfRepair(hostId, repair);
    else {
      // reconnecting: the call returned before its event, or another repair
      // is still running. The next event decides; if it does not come, the
      // attempt counts as failed after the deadline.
      clearSelfRepairTimer(repair);
      repair.phase = "settling";
      if (!disposed) repair.timer = setTimeout(() => giveUpSettling(hostId, repair), SELF_REPAIR_SETTLE_MS);
    }
  }

  /** The deciding event did not come: the attempt counts as failed. A
   * `reconnecting` state left behind is ended; otherwise the next attempt
   * could not start, would not count, and the series would never end. */
  function giveUpSettling(hostId: string, repair: SelfRepair): void {
    if (disposed || selfRepairs.get(hostId) !== repair || repair.phase !== "settling") return;
    repair.timer = null;
    if (!isCurrentConnection(repair.connection)) {
      cancelSelfRepair(hostId);
      return;
    }
    // A repair still running releases its ownership (no effect without an
    // owner).
    onCancelControlRepair(hostId);
    const control = state.controlForHost(hostId);
    if (control.state === "reconnecting") {
      void invoke("cancel_control_repair", { hostId: repair.connection.runtimeId, controlGeneration: control.generation })
        .catch(() => {});
      state.setControlState(hostId, { ...control, state: "degraded", message: null });
    }
    scheduleSelfRepair(hostId, repair);
  }

  /** Ends the series within the outage; the entry stays until `ready`, so
   * that the same outage starts no new series. */
  function stopSelfRepair(hostId: string, repair: SelfRepair, showForm: boolean): void {
    clearSelfRepairTimer(repair);
    repair.phase = "stopped";
    state.setControlSelfRepairing(hostId, false);
    // No focus change: the event comes in the background, and the user may
    // be typing in a terminal.
    if (showForm) openControlRepair(hostId);
  }

  /** The outage is over. */
  function finishSelfRepair(hostId: string): void {
    cancelSelfRepair(hostId);
    state.setControlSelfRepairing(hostId, false);
  }

  /** Clears the timer and the entry. When the connection ends, AppState takes
   * the display back itself (`setRuntimeId`, `setHostState`, `removeHost`). */
  function cancelSelfRepair(hostId: string): void {
    const repair = selfRepairs.get(hostId);
    if (!repair) return;
    clearSelfRepairTimer(repair);
    selfRepairs.delete(hostId);
  }

  return {
    follow: followControlForSelfRepair,
    wake() {
      for (const [hostId, repair] of selfRepairs) {
        if (repair.phase === "waiting") void runSelfRepair(hostId, repair);
      }
    },
    cancel: cancelSelfRepair,
    dispose() {
      disposed = true;
      for (const hostId of [...selfRepairs.keys()]) cancelSelfRepair(hostId);
    },
  };
}
