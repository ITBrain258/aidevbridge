# Limits and known gaps

[Back to the README](../../README.md)

- **Not built yet:** status for agy, OpenCode and Gemini CLI; `git worktree`
  when creating a session; code signing, automatic updates and winget.
- **Shortcuts are fixed:** Settings → Shortcuts lists them; choosing your
  own is not planned. (macOS variants with ⌘ are a separate point, below.)
- **Shift+Enter** sends `ESC CR`, the bytes of Alt+Enter, in every tile, so
  that Claude Code and Codex start a new line (Codex was measured on Linux
  hosts only). In other programs it acts as Alt+Enter: bash and Windows
  PowerShell 5.1 do nothing, cmd runs the line, and vi leaves insert mode, so
  the next letters run as vi commands. On Windows hosts (psmux 3.4.0) it can
  still arrive as a plain Enter, and send the message, if the network
  delivers it together with the input before it.
- **Themes and a program's own colours:** a theme sets the terminal's default
  text, its background and the 16 ANSI colours. A colour that a program takes
  from the indices 16 to 255 of the 256-colour table or as RGB stays the same
  in every theme. In four short captured sessions, Claude Code 2.1.346 took
  nearly all of its colours from there, so in its sessions a theme changes
  only the default text, the links and the background. The app has dark
  themes only and does not follow the system.
- **Installers:** `npm run build:windows` builds and checks MSI, setup EXE
  and ZIP, `npm run build:macos` the macOS disk image. They are unsigned (the
  disk image ad-hoc signed). For every release the packages workflow installs
  each one on a fresh runner and starts the app.
- **tmux's default socket:** only servers running tmux 3.3a or 3.5a to
  3.8a are attached to; sessions of a session group are listed but not opened; a
  server outside `/tmp/tmux-<uid>` is not found (see
  [Sessions on tmux's default socket](hosts.md#sessions-on-tmuxs-default-socket)).
  The status poll reads the default socket in the form of the tmux on the
  PATH: if that tmux is not 3.3a, 3.4 or 3.5a to 3.8a while the server is,
  the sessions are listed but their status stays unknown, and sessions
  started later appear only after **Reload sessions**.
- **macOS:** the shortcuts are those of Windows (Ctrl, Ctrl+Shift); ⌘C, ⌘V,
  ⌘W and ⌘Q work through the app menu. While a program uses the mouse (tmux
  `mouse on`), Option+drag selects text, as Shift+drag does on Windows.
  Shortcuts with ⌘ and a check by hand on a Mac (copy and paste, the
  local-network prompt, fonts) are still open.
- **Android:** the system stops the connections when the app has been in the
  background for a while; on return, hosts with a key reconnect by themselves.
  There is no ssh-agent on Android. On a phone the app shows one terminal at a
  time. A Google Play version will follow after a closed test.
- **Android 17 and the local network:** the app asks for **Nearby devices** only
  for hosts it recognizes as local: private IPv4 and IPv6 addresses,
  link-local, multicast and broadcast addresses, names ending in `.local` and
  names that resolve to such an address. Tailscale addresses (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`)
  and loopback don't count. A host on your Wi-Fi with a public IPv6 address gets
  no prompt; until you allow Nearby devices in Android's settings, connecting to
  it times out. If you declined and a connection to a local host fails before the
  host answered, the app names the permission as the likely reason and doesn't
  reconnect by itself. Android doesn't block hosts reached over a VPN: once the
  app has reached a host despite the declined permission, it doesn't ask for that
  host again until it restarts. Whether Android blocks loopback is untested.
- **Authentication:** a key file, the Windows OpenSSH agent (the `ssh-agent`
  service; on macOS the agent of `SSH_AUTH_SOCK`) or a password. No keyboard-interactive or two-factor prompts, no
  Pageant, no jump hosts or proxies. The suggestions from `~/.ssh/config`
  read `Host`, `HostName`, `User`, `Port`, `IdentityFile` and `Include`; other
  keywords such as `ProxyJump` are ignored. So are all `Match` blocks, and an
  `Include` the app cannot resolve, such as one on a network share or with
  `[...]`, `~user/`, a `%` token or an environment variable: a value that only
  they set is missing, or a later default such as that of `Host *` takes its
  place. Of several `IdentityFile` lines the app
  takes the first file that exists and leaves out one with an environment
  variable or a token it does not know. Such a `User` stays empty, and the app
  asks for it. A
  configuration of more than 1 MiB, about 1000 files or several thousand hosts
  gives no suggestions.
- **Two connections per host:** each host opens two SSH connections
  (control and terminals) bound to the same host key. An SSH agent that asks
  for approval may therefore ask twice, and again on every automatic
  reconnect attempt. If you decline one key, or a security key isn't
  touched, the app tries the agent's next key, as OpenSSH does; when none of
  them signs in, it reports that signing failed and stops reconnecting.
- **Several windows:** aidevbridge can run more than once, and all windows
  share `settings.toml`. A window applies only its own change to what
  another one saved, so hosts another window added or removed stay; if two
  windows edit the same host, the later save sets all of that host's
  fields. Each preference keeps the value of the window that changed it
  last, the workspace (open terminals, layout) is that of the window that
  saved it last, and a window shows hosts changed in another one only after
  a restart. Two windows on the same session attach to it as two tmux
  clients. Details in
  [SECURITY.md](../../SECURITY.md#several-windows-at-the-same-time).
- **Automatic recovery** covers hosts with a key file or ssh-agent whose last
  connection needed no passphrase. Password and passphrase hosts reconnect
  by hand; when only the live updates stopped, **Restore updates** in the
  sidebar asks for the password again.
- **History on attach** needs the pane identity that only tmux 3.3a, 3.4
  and 3.5a to 3.8a provide; on tmux 3.0 and unmeasured versions a reopened terminal
  starts without history. While a full-screen program runs (alternate
  screen), no history is loaded.
- **Resizing:** opening or closing a terminal, releasing a dragged gap and
  swapping two terminals of different sizes resize every terminal whose size
  changes. Codex clears its tmux history on each resize. This includes the
  start: the app places the saved terminals in one step once every host it
  connects itself is listed, and waits at most 5 seconds for that. A host
  listed later (slow or unreachable at start, or connected by hand with a
  password or passphrase) adds its terminals then, and the others change
  size.
- **Clipboard:** with tmux's default `set-clipboard external`, only tmux's
  own copies (drag, double-click with `set -g mouse on`) reach the local
  clipboard; tmux drops copies that programs send themselves via OSC 52,
  such as the built-in copy commands of the agents. The app doesn't set
  this option and starts tmux without `-f`, so your `~/.tmux.conf` decides,
  on the app's own socket as on the default socket: with
  `set -g set-clipboard on`, programs can write to the local clipboard too,
  and with `allow-passthrough` set to `on` or `all` (default `off`), or on
  any tmux before 3.3, even with `external`, by wrapping OSC 52 in tmux's
  passthrough sequence (see
  [SECURITY.md](../../SECURITY.md#clipboard-writes-from-programs-when-tmux-passes-them-on)).
- **`known_hosts`:** the app reads and writes `~/.ssh/known_hosts` only; a
  host known only from the system-wide file (`/etc/ssh/ssh_known_hosts`,
  on Windows `%ProgramData%\ssh\ssh_known_hosts`) gets the first-contact
  prompt. Plain and hashed host entries (`|1|…`, as written by
  `HashKnownHosts yes` or `ssh-keygen -H`) are matched alike: a different key
  of the same type behind a hashed entry is refused as a changed key. As in
  OpenSSH, the key types a host already has in `known_hosts` come first when
  the app negotiates the host key: a host known only by its ECDSA or RSA key
  presents that key and connects without a question, even if it also has an
  ed25519 key (for RSA with `rsa-sha2-256` or `rsa-sha2-512`; `ssh-rsa` with
  SHA-1 stays the last resort). If that known key has changed, or the
  server presents a key of a type that `known_hosts` does not list for the
  host, the app refuses it as a changed key, as OpenSSH does (a line of
  another type it cannot read, such as an old DSA key, does not count, as
  in OpenSSH 10; a broken line of the presented type still refuses, which
  is stricter than OpenSSH)
  ([measurement](../messungen/messung-2026-12-19-openssh-other-key-type.md)).
  A host known only by its RSA key whose server signs with it only as
  `ssh-rsa` and also has another key is refused for that reason, as by
  OpenSSH 8.8 and newer. A host
  key you confirm on first contact is added as a plain entry with the host
  name in clear text, also when you use `HashKnownHosts yes`;
  `ssh-keygen -H` hashes the file afterwards (it keeps the old file with
  plain names as `known_hosts.old`, which you may want to delete). After
  a real key change, choose "Remove old key" in the notice of the refused
  host: the app removes the host's entries, hashed ones and alias lines
  included, keeps the file as it was as `known_hosts.old` (replacing an
  older one), and connects again, and you compare the new key's
  fingerprint ([measurement of `ssh-keygen -R`](../messungen/messung-2026-12-19-ssh-keygen-remove.md)).
  An `@revoked` line for the host stays, as with `ssh-keygen -R`. If it
  names the key the server presents, or if it is of the same key type and
  so still refuses a new key of that type (stricter than OpenSSH, which
  asks), the notice says so and offers no removal. Only an edit by hand
  removes such a line. A line whose first field starts with an `@` that is
  not `@revoked` or `@cert-authority` (`@revoked,host`) is skipped, as
  OpenSSH skips it, and the removal keeps it, where `ssh-keygen -R` refuses
  to rewrite such a file
  ([measurement](../messungen/messung-2026-12-20-openssh-invalid-marker.md)). Unlike `ssh-keygen -R`, the
  app also keeps lines that name the host only by a pattern; they never make
  it refuse a key, because it does not evaluate patterns. On Android,
  where nobody can reach the file, remove the host in the app and add it
  again: removing it forgets the key, also for other saved hosts with the
  same address, and the next connection shows the first-contact prompt with
  the new fingerprint. If you left setup before saving the host, you can
  choose "Remove old key" during setup after a mismatch. Verify the new
  fingerprint before you accept it.
  Wildcard and negated host patterns are not evaluated, and CA trust
  (`@cert-authority`) is not supported. A `@revoked` line with a wildcard,
  negated or hashed host field makes the app reject that key for every host
  and port, even where another line trusts it; such a key cannot be accepted
  through the first-contact prompt.
- **Shell startup output:** the app reads the exact answers of its SSH
  commands. A shell startup file that prints in non-interactive SSH commands
  (`~/.bashrc` before its check for an interactive shell, or `~/.zshenv`) gets
  in the way, and the app names it instead of guessing. With text on standard
  output, the host check stops and the session list is not shown; the host
  check quotes the first line of that text, the list under its details.
  **New session** is disabled on such a host and says why: a session created
  there could neither be confirmed nor shown. The app also asks the host
  right before it creates a session, so a dialog sent before the list has
  loaded creates nothing either. Once the output is removed, reloading the
  sessions lifts the block. With messages on standard error only (for
  example `stty` without a terminal), or with nothing but empty lines next
  to the tmux answer, sessions are listed by name with the status "Unknown",
  and tmux's default socket is not read. While such a host has no session, the sidebar shows the notice
  about the shell instead of an empty list; creating a session and ending
  the last one work, but the app reports them as unconfirmed. Opening a
  listed session also expects the app's own marker line first, and the app
  opens sessions through an SSH command with a terminal. Output that appears
  only when there is a terminal (`[ -t 1 ]`, for example) therefore passes
  the host check and the list, and then opening a listed session fails; the
  message names such a shell as a common cause. A startup
  file that waits for input makes opening fail as well, at the latest after
  15 seconds. Remove the output, or print it only in interactive shells; in
  bash that is a test of `$-`, for example `case $- in *i*) echo hello;; esac`.
  Measured on Debian 12 with bash 5.2 and tmux 3.3a; the waiting startup file
  is not measured.
- **Many sessions on a slow connection:** the session list asks the host twice
  per session, one SSH command at a time (2N+3 commands for N sessions, and
  the same again for the sessions on tmux's default socket). Each command has
  15 seconds and the whole list 60. A list that needs longer fails: the
  sidebar says "Couldn't load the session list", and its details name a
  timeout, for example "The SSH command failed (open, timeout).". Measured
  through a link that needed 0.77 seconds per command: 20 sessions on the
  app's own socket listed in 36 seconds, 40 did not. The status display of
  that host pauses while its list loads.
- **Many sessions on a Mac:** the app reads the title and the programs of
  each session's active pane on a socket in one command that has one
  second; if that runs out, the status of Codex and Grok keeps its last
  value, marked as stale. On the test Mac, an Intel one, 16 sessions whose
  pane runs four processes took 0.41 to 0.47 s. More sessions, and Apple
  silicon, are not measured.
- **Working directory of a new session:** a directory whose name ends with a
  semicolon (`;`) is refused: tmux would drop the semicolon and start the
  session somewhere else. A semicolon inside the name is fine. On tmux 3.0a, a
  name with `##` directly before `[` (for example `a##[b]`) starts the session
  in the home directory instead; with 3.3a, 3.4 and 3.5a to 3.8a it starts
  in the directory itself, and the other versions are not measured.
- **Unconfirmed changes:** if creating or ending a session times out after
  the command was sent, the app says that it may already have happened and
  does not repeat it. Reload the session list before trying again. The same
  holds for **New folder** in the New session dialog: it says that it could
  not confirm the folder and reloads the folder's list; check that list
  before trying again.
- **Reserved settings:** the per-host `tmux_socket` and `history_limit` in
  `settings.toml` are loaded and kept, but do not change anything yet. The
  app always uses the `agentbridge` socket and sets a 10,000-line history
  for new panes; the local scrollback holds 5,000 lines.
