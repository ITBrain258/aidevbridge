// The sample hosts and sessions of the scenarios. All of it is made up; the
// addresses come from the documentation range 192.0.2.0/24 (RFC 5737).
// `connect` is the error code of a failed connection, or "pending" for one
// that never answers; `list` and `poll` are the error codes of the session list
// and of the status poll.

/** `then` is the status from the first poll on, when it is another than the one
 * in the list. @typedef {{ id: number, name: string, status: string, then?: string }} Session */
/** @typedef {{ id: string, sessions: Session[], connect?: string, list?: string, poll?: string }} SampleHost */

/** @param {SampleHost[]} hosts @param {{ tiles?: Array<[string, string]>, collapsed?: string[], offline?: string[], sidebarWidth?: number }} [options] */
function scene(hosts, { tiles = [], collapsed = [], offline = [], sidebarWidth = 320 } = {}) {
  const ids = hosts.map(({ id }) => id);
  return {
    hosts: hosts.map((host, index) => ({
      port: 22,
      tmux_socket: "agentbridge",
      history_limit: 10000,
      auth_kind: "key",
      show_default_socket: false,
      key_path: "~/.ssh/id_ed25519",
      user: "dev",
      label: host.id,
      hostname: `192.0.2.${index + 1}`,
      ...host,
    })),
    settings: {
      theme: "turquoise",
      terminal_font_size: 13,
      copy_on_select: false,
      ctrl_cv_clipboard: true,
      right_click: "menu",
      restore_workspace: true,
      screen_reader_mode: false,
      sidebar_rail: true,
      sidebar_width: sidebarWidth,
      settings_path: "settings.toml",
      workspace: {
        layout: 4,
        tiles_version: 2,
        sidebar_collapsed: false,
        expanded: ids.filter((id) => !collapsed.includes(id)),
        connected: ids.filter((id) => !offline.includes(id)),
        tiles: tiles.map(([host_id, session], slot) => ({ slot, host_id, session })),
        dirs: {},
      },
    },
  };
}

/** Two connected hosts with a session of the same name, open in a tile on one
 * of them.
 * @param {string} openOn */
export const twoHosts = (openOn) =>
  scene(
    [
      { id: "alpha", sessions: [{ id: 1, name: "main", status: "idle" }] },
      { id: "beta", sessions: [{ id: 2, name: "main", status: "idle" }] },
    ],
    { tiles: [[openOn, "main"]] },
  );

/** Seven waiting sessions, four more than the lane shows.
 * @param {number} sidebarWidth */
export const sevenWaiting = (sidebarWidth) =>
  scene(
    [{ id: "alpha", sessions: Array.from({ length: 7 }, (_, i) => ({ id: i + 1, name: `a-long-running-agent-with-a-shared-prefix-${i + 1}`, status: "waiting" })) }],
    { sidebarWidth },
  );

/** Two waiting sessions and four that finished, three more than the lane shows
 * next to them.
 * @param {number} sidebarWidth */
export const twoWaitingFourFinished = (sidebarWidth) =>
  scene(
    [
      {
        id: "alpha",
        sessions: [
          ...["api-refactor", "train-eval"].map((name, i) => ({ id: i + 1, name, status: "waiting" })),
          ...["docs-site", "data-import", "release-notes", "a-session-with-a-long-name"].map((name, i) => ({ id: i + 11, name, status: "busy", then: "idle" })),
        ],
      },
    ],
    { sidebarWidth },
  );

/** Every state of a host and of a session at once. */
export const everyState = scene(
  [
    {
      id: "online",
      sessions: [
        { id: 1, name: "chosen", status: "busy" },
        { id: 2, name: "busy", status: "busy" },
        { id: 3, name: "idle", status: "idle" },
        { id: 4, name: "waiting", status: "waiting" },
        { id: 5, name: "ended", status: "ended" },
        { id: 6, name: "unknown", status: "unknown" },
      ],
    },
    { id: "stale", poll: "control_unavailable", sessions: [{ id: 11, name: "stale", status: "idle" }] },
    { id: "empty", sessions: [] },
    { id: "collapsed", sessions: [{ id: 21, name: "hidden", status: "waiting" }] },
    { id: "counted", sessions: [{ id: 31, name: "hidden", status: "idle" }] },
    { id: "blocked", list: "shell_stdout", sessions: [] },
    { id: "offline", sessions: [] },
    { id: "failed", connect: "passphrase_required", sessions: [] },
    { id: "connecting", connect: "pending", sessions: [] },
  ],
  {
    tiles: [["online", "chosen"], ["online", "waiting"], ["online", "ended"], ["stale", "stale"]],
    collapsed: ["collapsed", "counted"],
    offline: ["offline"],
  },
);

export const noHosts = scene([]);
