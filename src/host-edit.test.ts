import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import { hostFromEntry, saveHostEdit } from "./host-edit";
import { AppState } from "./state/app-state";
import type { HostEntry } from "./views/types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it.each([{ user: "second" }, { hostname: "second.example" }])("isolates both sockets after a target change %o", async (change) => {
  const entry: HostEntry = {
    id: "h", label: "H", hostname: "first.example", port: 22, user: "first", tmux_socket: "app",
    auth_kind: "agent", key_path: null, history_limit: 10000,
  };
  const state = new AppState();
  const host = hostFromEntry(entry);
  host.lastCwd = "/old";
  host.expanded = true;
  state.upsertHost(host);
  state.setRuntimeId("h", "old");
  state.setHostState("h", "connected");
  state.setSessionRecords("h", [{ name: "same" }], 1);
  state.setSessionRecords("h", [{ name: "same" }], 1, "default");
  state.openSession("h", "same");
  state.openSession("h", "same", "default");

  const next = { ...entry, ...change };
  vi.mocked(invoke).mockResolvedValueOnce(next);
  const forgetTarget = vi.fn();
  const reconnect = await saveHostEdit(host, { ...next, auth: { kind: "agent" } }, {
    state, forgetTarget, cancelDefaultOpen: vi.fn(), refreshSessions: vi.fn(),
    workspaceSync: { changeTarget: (_, save) => save() },
    disconnectHost: (id) => {
      state.setRuntimeId(id, null);
      state.setHostState(id, "disconnected");
    },
  });
  expect(reconnect).toBe(true);
  expect(forgetTarget).toHaveBeenCalledWith("h");
  expect(state.hosts[0]).not.toBe(host);
  expect(state.hosts[0]).toMatchObject({ ...change, expanded: true, sessions: [], lastCwd: "" });
  expect(state.sessionListForHost("h").status).toBe("never_loaded");
  expect(state.sessionListForHost("h", "default").status).toBe("never_loaded");
  expect(state.tiles).toEqual([]);
});
