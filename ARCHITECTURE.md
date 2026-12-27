# How aidevbridge works

A Tauri application shows remote shell sessions as tiles. The TypeScript
frontend renders the workspace and runs xterm.js. Rust owns SSH, host key
verification and the files on the device. Sessions live on the remote host
and can outlast the app.

```mermaid
flowchart TD
    UI[Sidebar, dialogs and grid] --> State[AppState and session lists]
    State -->|Tauri commands| Commands[Rust commands]
    Commands --> Files[Settings and host keys]
    Commands --> Control[SSH control connection]
    UI --> Terminal[xterm.js and input queue]
    Terminal -->|Open, input, resize, close| Registry[Terminal registry]
    Registry --> Transport[SSH terminal connection]
    Transport -->|Output events| Terminal
    Control --> Host[tmux or psmux]
    Transport --> Host
```

## From a saved host to a terminal

1. [Host settings](src-tauri/src/commands/hosts.rs) use a stable ID.
   [Host edits](src/host-edit.ts) distinguish a label change from a new
   address, port or user. A different target invalidates the old local
   tiles and saved folders. A connection has its own runtime ID, which
   changes on reconnect.
2. [Session lists](src/state/session-lists.ts) reconcile control replies
   with the current connection and list version. A failed read can leave a
   stale list. Only a successful empty list proves there are no sessions.
   The app socket and the default tmux socket can have identical names.
3. [AppState](src/state/app-state.ts) assigns sessions to tiles.
   [Tile resolution](src/views/tile-session.ts) looks up the connection and
   pane together. [The grid](src/views/grid.ts) mounts or disposes the
   terminal handle as the selected session or connection changes.
4. [The open queue](src/terminal-open-queue.ts) limits concurrent opens per
   host and serializes repeated requests for the same socket and session.
   [Rust](src-tauri/src/commands/terminal.rs) reserves an attempt before
   querying the platform. Each attempt has an open ID and generation.
   Closing an old attempt must leave its successor alone. A tmux selection
   is checked against the actual pane before replacing a live channel.
   Windows hosts attach by psmux session name.
5. [Terminal input](src/terminal-input.ts) orders typed input and handles
   the psmux startup delay. [Terminal rendering](src/terminal.ts) sends
   output acknowledgements. Closing a tile detaches its terminal. Ending
   the remote session takes a separate, confirmed action.

## Where to test changes

| Change | Start with |
| --- | --- |
| Commands and payloads | [IPC contract](src/ipc.contract.test.ts), [Tauri permissions](src-tauri/tests/capabilities_acl.rs) |
| Workspace persistence | [Workspace tests](src/state/workspace.test.ts), [host edits](src/host-edit.test.ts), [restart scenarios](src/main-workspace.test.ts) |
| Cancellation and reconnect | [Terminal ownership](src-tauri/src/commands/terminal_ownership_tests.rs), [recovery scenarios](src/main-recovery.test.ts) |
| Layout, keyboard or accessibility | Tests beside the view and [browser scenarios](scripts/ui-check/scenarios.mjs) |

The browser scenarios use simulated backend replies. Follow the
[contributor guide](CONTRIBUTING.md) to test a real SSH connection or a
desktop window in an isolated profile. Read the
[local russh changes](vendor/russh/AGENTBRIDGE-PATCH.md) before updating
the vendored library.
