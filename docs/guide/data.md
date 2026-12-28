# Privacy and stored data

[Back to the README](../../README.md)

The short version is in the [privacy policy](../../PRIVACY.md): aidevbridge collects no data. This page lists what the app does on your hosts and what it keeps on your device.

- **Only SSH.** The app connects to your hosts over SSH and to nothing else:
  no telemetry, no update check, no account. Its window is drawn by
  Microsoft Edge WebView2, a Windows component with its own updates and data
  practices, on macOS by the system's WebKit and on Android by the system's
  WebView; the app loads no remote content into it.
- **Links.** A plain click on a link in a terminal does nothing. Ctrl+click
  opens http and https links in your default browser. A link whose text
  doesn't show its address (OSC 8) names the address in its tooltip, and
  Ctrl+click first shows the full address with **Open link**.
- **On your hosts** the app runs tmux on its own socket `agentbridge` and
  sets a few tmux options there (`history-limit`, `remain-on-exit`,
  `terminal-overrides`, and `status off`, which hides tmux's status line on
  that socket because each terminal's head already shows the session). For
  the status it runs the read-only
  `claude agents --json`, reads pane titles and program files from `/proc`
  and, while Codex runs, the `tui` keys of Codex's settings. Unless
  **Show tmux sessions** is switched off for a host, it also lists the
  sessions on tmux's default socket, reads their status the same way and,
  when you open one, attaches to it as one more client; it sets nothing on
  that server
  ([details](hosts.md#sessions-on-tmuxs-default-socket)). When you choose
  **New folder** in the New session dialog, the app creates exactly the one
  folder you name there, with `mkdir`, and no other file. It installs
  nothing and changes no configuration.
- **On your PC or Mac** aidevbridge keeps:
  - `%APPDATA%\io.github.itbrain258.aidevbridge\settings.toml`: your hosts
    (name, address, port, user, key file path, authentication method),
    preferences and the workspace (open terminals, recent folders).
    Settings → About shows the exact path. The window position is stored in
    the same folder.
  - `aidevbridge.log` in the same folder, and `aidevbridge.log.1` for the
    previous one, at most 1 MiB each: when the app started (version and
    system), when it connected to and disconnected from a host and the
    state of that connection, the codes of errors (with the kind of system
    of a host whose check found a blocking problem) and the source file and
    line of a crash, each with its time. Hosts appear only by the app's
    internal ID (`h0`, `host_…`), never by name, address or user name; no
    messages, no paths on your PC or a host and no terminal contents. Nothing
    sends it anywhere; attach it to a bug report if you want to.
  - `%USERPROFILE%\.ssh\known_hosts`: the host keys you accepted. The file is
    shared with OpenSSH; the app appends to it, and rewrites it only for
    "Remove old key", keeping the previous file as `known_hosts.old`.
  - `%LOCALAPPDATA%\io.github.itbrain258.aidevbridge\`: WebView2 data.
  - On macOS, `settings.toml`, the log file and the window position are in
    `~/Library/Application Support/io.github.itbrain258.aidevbridge/`, the
    host keys in `~/.ssh/known_hosts` and the WebKit data under
    `~/Library/WebKit/io.github.itbrain258.aidevbridge/` and
    `~/Library/Caches/io.github.itbrain258.aidevbridge/`.
- **Notifications (Windows).** With "Notify when a session starts waiting",
  which is off by default, Windows gets the names of the waiting sessions and
  their hosts. It shows them on the screen, depending on your Windows settings
  also on the lock screen, and keeps them in the notification center until the
  window comes to the front, none of these sessions waits any more or the app
  ends; after a crash, until you dismiss them or restart Windows.
- **On Android** everything stays in the app's private storage, which other
  apps cannot read: `settings.toml`, the log file, `known_hosts` and the keys
  you generate or import in the app. The app excludes this storage from Google's cloud
  backup and from the transfer to a new device. When you remove a host, the
  app also forgets the host key it saved for that name and port; other saved
  hosts with the same address ask you to confirm the key again.
- **Passwords and key passphrases are never stored.** The app asks again
  when it needs them.
- On Windows and macOS, removing the app keeps `known_hosts`,
  `settings.toml` and the log file; only the uninstaller of the setup EXE can delete the app
  data, and it asks first. Delete the folders by hand if you no longer need
  them, and remove a host key with `ssh-keygen -R <host>` or "Remove old
  key" in the app. On Android,
  uninstalling the app deletes all of it; to forget a single host key, remove
  the host in the app. If you accepted a key before saving a host and then
  left setup, you can also forget it during setup after a key mismatch.
  Android replaces the private file without keeping a backup.
