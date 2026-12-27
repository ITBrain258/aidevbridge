# Hosts and tmux

[Back to the README](../../README.md)

## Host requirements

aidevbridge installs nothing on a host and changes no configuration there.
A host runs Linux, macOS or Windows; macOS and Windows have their own
sections below. Each Linux or macOS host needs:

- SSH access with a key file, ssh-agent or password, and a POSIX login shell
  such as bash, zsh or dash. fish and csh are not supported. The shell must
  print nothing in non-interactive SSH commands. The host check names text on
  standard output; messages on standard error, and output that appears only
  with a terminal, pass it and show later (see "Shell startup output" under
  [Limits](limits.md)).
- `tmux` 3.0 or newer on the non-interactive SSH `PATH`. Numeric session
  identity and agent status work with the measured versions 3.0, 3.3a, 3.4
  and 3.5a to 3.8a, that is every release from 3.5a on: 3.5a, 3.6, 3.6a,
  3.6b, 3.7, 3.7a, 3.7b, 3.7c, 3.8 and 3.8a. Other versions, such as 3.5 and
  3.2a, list sessions by name and show "Unknown". Debian 12 ships 3.3a,
  Debian 13 3.5a, Ubuntu 24.04 3.4, Ubuntu 26.04 3.6, Fedora 44 3.8, and
  Alpine 3.25 and Arch 3.8a; the packages of the last six answered exactly
  so on 2026-12-19. Ubuntu 22.04 ships 3.2a, which runs without status. A version counts only when `tmux -V` answers exactly with it, such
  as `tmux 3.5a` or `tmux 3.7c`. The releases from 3.5a on were measured as
  built from their release archives; `tmux 3.6` was also measured on Ubuntu
  26.04.1, whose package `tmux 3.6a-2ubuntu0.1` answers that way. A package
  that answers with more than the version is shown as "Unknown".
- `base64` and a writable tmux socket directory (`$TMUX_TMPDIR` or `/tmp`).
  Both are present on common distributions.

Install tmux with the host's package manager, for example:

```sh
sudo apt install tmux      # Debian, Ubuntu
sudo dnf install tmux      # Fedora, RHEL, Rocky, Alma
sudo pacman -S tmux        # Arch
sudo zypper install tmux   # openSUSE
sudo apk add tmux          # Alpine
```

When a host is added, aidevbridge checks these requirements and names the
missing one. Agent status also needs the agent started by hand in a session;
see [Agents and status](agents.md).

## macOS hosts

A Mac works as a host the way a Linux host does: sessions with their
numeric identity, the history when a terminal opens, the agent status and
the default socket. It needs:

- **Remote Login** turned on in System Settings, under General, Sharing.
  That is the Mac's own SSH server.
- **tmux from Homebrew or MacPorts:** `brew install tmux` or
  `sudo port install tmux`. An SSH command on a Mac does not have their
  folders on its `PATH`, so the app also looks for tmux in
  `/opt/homebrew/bin`, `/usr/local/bin` and `/opt/local/bin`. The status
  needs one of the measured versions above. On the test Mac, MacPorts gave
  `tmux 3.8`. Homebrew supports Apple silicon only: its installer stops on
  an Intel Mac, so use MacPorts there. Homebrew's formula gives 3.8a, which
  was not measured on a Mac.
- **Nothing else:** the app reads the processes with `ps` and `lsof`, which
  come with macOS. zsh, the default shell, works. As on Linux, it must
  print nothing in non-interactive SSH commands.

For Claude's status, install Claude Code on the Mac with its installer
(`~/.local/bin/claude`) and log in once. Over SSH the login keychain is
locked; Claude Code's documentation says it then keeps the login in
`~/.claude/.credentials.json`.

Measured on an Intel Mac with macOS 26.7.3 and MacPorts' tmux 3.8, with a
key file login. Not measured yet: Apple silicon, Homebrew's tmux, and a
password or ssh-agent login on a Mac.

## Windows hosts

A Windows host runs psmux, a tmux for Windows, in place of tmux. It needs:

- **The OpenSSH server of Windows,** an optional feature of Windows, with
  its service running.
- **psmux 3.4.0** for the SSH account, from PowerShell:
  `winget install --id marlocarlo.psmux --exact --version 3.4.0 --scope user --source winget`.
  Other versions are not tested yet and block the host check.
- **Preferably an account without administrator rights.** With
  administrator rights, any program of the account could run commands with
  full rights through psmux, without a UAC prompt. The host check warns
  about such an account, and when it cannot read the account's rights; the
  app works with it all the same.

An account that has only ever logged on over SSH has no `winget` at first.
Two registrations, in PowerShell over SSH, made it work on the test host,
where another account had used winget before; on a machine where no account
has, this is not measured:

```powershell
Add-AppxPackage -RegisterByFamilyName -MainPackage Microsoft.DesktopAppInstaller_8wekyb3d8bbwe
Add-AppxPackage -RegisterByFamilyName -MainPackage Microsoft.Winget.Source_8wekyb3d8bbwe
```

What differs from a Linux host:

- A session opens by name, without the history above the screen.
- The status comes from Claude Code only. Codex and Grok show "Unknown".
  Claude reports a session once you have trusted its folder in Claude. The
  app starts `claude.exe` from the `PATH` of the account's SSH sessions;
  Claude Code's installer put it in `%USERPROFILE%\.local\bin` on the test
  host. The app starts no `.cmd` file, so a `claude.cmd` gives no status.
- The folder tree of **New session** starts at the drives, such as `C:\`.
- Sessions started with plain `psmux` don't appear: the app lists only the
  sessions in its own psmux namespace.

## The first connection

The welcome page suggests the hosts from your `~/.ssh/config`
(`%USERPROFILE%\.ssh\config` on Windows), with the host name, user, port and
key file OpenSSH would use for them. Files named by `Include` and defaults for
several hosts, such as those under `Host *`, count too; the exceptions are in
[Limits](limits.md). On the first connection the app shows
the fingerprint of the host key. Compare it with the host, for example with
`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`, and choose **Trust and
continue**; it can be chosen a moment after the question appears, so that a
double click on one question doesn't trust the next one unread. The question
waits 60 seconds for your answer, so look up the fingerprint on the host
before you connect.

If the host was set up again and the app refuses its new key as a changed
key, choose **Remove old key…** in the notice (on Windows and macOS). After
you confirm, the app removes the host's old entries from `known_hosts`,
keeps the file as it was as `known_hosts.old`, and connects again (a saved
host that signs in with a password asks for the password first); the question then shows
the new fingerprint, which you compare as above. Choose
it only if you know the server changed: a changed key can also mean that
someone intercepts the connection.

On **Android**, remove a saved host and add it again after verifying the
change. If you accepted a key but left setup before saving the host, use
**Remove old key…** when adding it again after a key change. This removes
the old entry for that address and port in the private file. The next
connection asks for confirmation again. Compare the new fingerprint with
the server owner before you accept it.

The app then checks tmux, `base64`
and the tmux socket directory on the host; on a Windows host, psmux and the
account's rights instead.

If something is missing, the app names it. Fix it on the host and choose
**Check again**; the connection stays open meanwhile, so you neither connect
again nor retype a passphrase or password. **Save host** then adds the host to
the sidebar, and
**New session** under it starts the first session.

If the app answers "The server didn't accept this key for this user", check the
user name first, then that the public half of the key is a line in
`~/.ssh/authorized_keys` of that user on the host. **Edit details** under a
suggested host opens the form with its values, to correct the user or the port.

## Editing a saved host

Changing the address, SSH port or user closes the local tiles for that
host and clears the folders saved for it. Sessions keep running on the
old host. Add another host instead if you need both workspaces. Editing
just the label or sign-in method keeps the tiles.

## Which sessions the app shows

The sidebar lists the sessions on the app's own tmux socket, `agentbridge`.
To start one from an SSH shell instead, run `tmux -L agentbridge new -s work`
on the host. Sessions you started with plain `tmux` appear below them as
**tmux sessions**.

## Sessions on tmux's default socket

Sessions on tmux's default socket, the ones plain `tmux` and `tmux new`
create, are listed under each host as **tmux sessions** and marked **tmux**
in the terminal's head, the waiting lane and quick open. Opening one attaches
the app as one more client of that session:

- **The app never ends them.** There is no **End session…** for them; end
  them in tmux.
- **The app changes nothing on that server.** It sets no option, hook or
  environment, and it attaches with `attach-session -E`, so your session
  keeps its `SSH_AUTH_SOCK`, `DISPLAY` and the other variables of
  `update-environment`. Your configuration applies as it is: prefix, mouse,
  colours, the status line (the terminal shows it and has one row less) and
  your hooks, which run when the app attaches, resizes and detaches. With
  `destroy-unattached`, a session ends when the app was its last client.
- **Window size:** from tmux 3.1, `window-size` is `latest`. Opening the
  terminal and every resize give the window the terminal's size, also in
  your other client; when you use that client again, the window follows it.
  When another client is already attached, the app says so once per run.
- **Versions:** the app attaches to servers running tmux 3.3a or 3.5a to
  3.8a, the versions its checks were measured on. For a server running another version
  the sidebar names the version and lists nothing. Sessions of a session
  group (`tmux new -t`) are listed but cannot be opened.
- **Where the app looks:** where tmux puts the default socket for a
  non-interactive SSH command, normally `/tmp/tmux-<uid>/default`. A server
  started with `TMUX_TMPDIR` set only in an interactive shell, or with
  `-S`, is not found.
- **Switching it off:** **Edit host** → **Show tmux sessions**. Off, the app
  does not read the default socket of that host at all.
