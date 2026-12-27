import type { AppState, Host, HostSettings } from "./state/app-state";
import type { WorkspaceSync } from "./state/workspace";
import type { HostFormValue } from "./views/host-form";
import { changesConnection, editHost } from "./views/session-dialog";
import type { HostEntry } from "./views/types";

/** Matches `HostEntry` (`views/types.ts`, Rust `settings::HostEntry`).
 * `tmux_socket` and `history_limit` are taken over as they are:
 * `update_host_impl` writes a value that is set (`Some`) and keeps the stored
 * one on `None`, so a loaded host passes its stored values unchanged through
 * `editHost` (`session-dialog.ts`). `state` always starts at
 * `"disconnected"`: `list_hosts` only reads `settings.toml` and opens no
 * connection. */
export function hostFromEntry(entry: HostEntry): Host {
  return {
    id: entry.id,
    ...settingsFromEntry(entry),
    state: "disconnected",
    error: null,
    errorCode: null,
    sessions: [],
    expanded: false,
    // Empty means the home directory: the remote script sets `d=$HOME` for
    // an empty path (`remote/dirs.rs`), and the tree resolves it and reports
    // it back to the session dialog. Not `/tmp`: no login starts there, it is
    // world-writable, and many systems empty it on reboot.
    //
    // Only the START value: once a session has been created, `host.lastCwd`
    // holds the directory this host used last in this run (see
    // `rememberSessionDir` in main.ts). Across a restart the workspace holds it
    // (`dirs[host].last`, UX spec §7.6); only without both does the dialog
    // start in the home directory.
    lastCwd: "",
    runtimeId: null,
  };
}

/** The stored fields of a `HostEntry` in the shape of `AppState`, for
 * `hostFromEntry` and for `updateHostSettings` after a saved edit (UX spec
 * §7.7). */
function settingsFromEntry(entry: HostEntry): HostSettings {
  return {
    label: entry.label,
    hostname: entry.hostname,
    user: entry.user,
    port: entry.port,
    keyPath: entry.key_path,
    authKind: entry.auth_kind,
    tmuxSocket: entry.tmux_socket,
    historyLimit: entry.history_limit,
    showDefaultSocket: entry.show_default_socket ?? true,
  };
}

interface HostEditDeps {
  state: AppState;
  workspaceSync: Pick<WorkspaceSync, "changeTarget">;
  disconnectHost(hostId: string, keepTiles?: boolean): void;
  forgetTarget(hostId: string): void;
  cancelDefaultOpen(hostId: string): void;
  refreshSessions(hostId: string): Promise<unknown>;
}

/** Save first, then apply the edit. The caller reconnects after closing the
 * form if the host still wants a connection at the time the save completes.
 * A failed save leaves the connection and any reconnect in progress alone. */
export async function saveHostEdit(host: Host, values: HostFormValue, deps: HostEditDeps): Promise<boolean> {
  const { state, workspaceSync, disconnectHost, forgetTarget, cancelDefaultOpen, refreshSessions } = deps;
  const targetChanged = host.hostname !== values.hostname || host.port !== values.port || host.user !== values.user;
  if (targetChanged) {
    return workspaceSync.changeTarget(host.id, async () => {
      const saved = await editHost(host, values);
      const reconnect = host.state !== "disconnected";
      disconnectHost(host.id);
      forgetTarget(host.id);
      state.clearSocket(host.id, "app");
      state.clearSocket(host.id, "default");
      state.setUnsupportedDefaultVersion(host.id, null);
      // A new object retires callbacks for the previous endpoint or account,
      // even when a session on the new target happens to share a name.
      state.upsertHost({ ...hostFromEntry(saved), expanded: host.expanded });
      return reconnect;
    });
  }

  const connectionChanged = changesConnection(host, values);
  const showedDefault = host.showDefaultSocket !== false;
  const saved = await editHost(host, values);
  // Keep the host object so outstanding reads still recognize their owner.
  state.updateHostSettings(host.id, settingsFromEntry(saved));
  const showsDefault = host.showDefaultSocket !== false;
  if (showedDefault && !showsDefault) {
    cancelDefaultOpen(host.id);
    state.setUnsupportedDefaultVersion(host.id, null);
    state.clearSocket(host.id, "default");
  }
  const reconnect = connectionChanged && host.state !== "disconnected";
  if (reconnect) disconnectHost(host.id, true);
  else if (showedDefault !== showsDefault && host.state === "connected") void refreshSessions(host.id);
  return reconnect;
}
