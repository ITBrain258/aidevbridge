// Stands in for the app's Rust backend in the browser and notes every call,
// so that a scenario can tell which host it went to. It answers from
// `window.__SCENE__` (`scenes.mjs`) and knows only what the scenarios need;
// any other command answers `null`. Only for `run.mjs`; no build of the app
// includes it.
(() => {
  const scene = window.__SCENE__;
  /** The saved host behind each runtime ID. */
  const connected = new Map();
  let settings = {
    ...scene.settings,
    workspace_targets: Object.fromEntries(scene.hosts.map(({ id, hostname, port, user }) => [id, { hostname, port, user }])),
  };
  let nextId = 1;

  const hostOf = (runtimeId) => connected.get(runtimeId);
  const failure = (code) => ({ code, message: `${code} (sample)`, control_generation: 0 });

  const commands = {
    ui_settings: ({ patch }) => (settings = { ...settings, ...patch }),
    list_hosts: () => scene.hosts.map(({ sessions: _s, connect: _c, list: _l, poll: _p, ...entry }) => entry),
    begin_connect: () => `runtime-${nextId++}`,
    connect_host: ({ hostId, spec }) => {
      const host = scene.hosts.find((candidate) => candidate.hostname === spec.hostname);
      connected.set(hostId, host);
      if (host.connect === "pending") return new Promise(() => {});
      if (host.connect) throw failure(host.connect);
      return hostId;
    },
    list_sessions: ({ hostId }) => ({
      own: {
        sessions: hostOf(hostId).sessions.map((session) => ({
          display_name: session.name,
          session_id: session.id,
          server_pid: 4000,
          server_start_time: 1700000000,
          window_id: session.id,
          pane_id: session.id,
          pane_pid: 5000 + session.id,
          unverified: null,
          status: session.status,
          status_reason: session.status,
          session_attached: 0,
        })),
        error: hostOf(hostId).list ? failure(hostOf(hostId).list) : null,
        unsupported_version: null,
      },
      default: null,
    }),
    poll_status: ({ hostId }) => ({
      own: hostOf(hostId).poll
        ? { poll: null, error: failure(hostOf(hostId).poll) }
        : {
            poll: {
              complete: true,
              server_pid: 4000,
              server_start_time: 1700000000,
              sessions: hostOf(hostId).sessions.map(({ id, status, then = status }) => ({ session_id: id, status: then, status_reason: then })),
              agents_ok: true,
              titles_ok: true,
            },
            error: null,
          },
      default: null,
    }),
    list_directories: ({ path }) => ({ path: path || "/home/dev", entries: ["src", "notes"] }),
    create_session: ({ name }) => name,
    list_ssh_keys: () => [],
    suggest_hosts: () => [],
    "plugin:event|listen": ({ handler }) => handler,
  };

  const calls = [];
  window.__CALLS__ = calls;
  window.__ERRORS__ = [];
  window.addEventListener("error", ({ message }) => window.__ERRORS__.push(message));
  window.addEventListener("unhandledrejection", ({ reason }) => window.__ERRORS__.push(String(reason?.stack ?? reason)));
  window.isTauri = true;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
    transformCallback: () => nextId++,
    unregisterCallback() {},
    convertFileSrc: (path) => path,
    invoke: async (command, args = {}) => {
      const { hostId, id = hostId } = args;
      calls.push({ command, host: hostOf(id)?.id ?? id });
      return commands[command] ? commands[command](args) : null;
    },
  };
})();
