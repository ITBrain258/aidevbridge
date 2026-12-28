# Changelog

Format follows Keep a Changelog, versions follow SemVer. Before 1.0, any
minor version can break things. 0.1.1 and 0.1.2 were only released
privately, still under the name agentbridge.

## [Unreleased]

## [0.4.0] - 2026-12-28

### Changed

- Changing the address, port or user of a saved host closes its local tiles and clears its remembered folders. Sessions keep running on the previous host. Renaming a host or changing how you sign in preserves the workspace.
- Android can forget an old key after a mismatch while adding a host, even if the previous setup ended before you saved the host. Verify the replacement fingerprint before accepting it.
- The developer window test uses its own host key file. For a Linux test host, supply the independently checked host key as described in CONTRIBUTING.md.
- The sidebar shows the three oldest waiting sessions first, with host, reason and a highlight for the active session. Use **Show all** for the full queue. The count and **Next** stay visible while scrolling. The magnifying glass opens Quick open.
- Each host has a single row with its primary action and a menu for other commands, including Reload sessions and Disconnect. A session keeps its name and status visible while its menu offers Close terminal and End session separately. Ending still asks for confirmation.

### Fixed

- A delayed click in the waiting list cannot open a replacement host. Choosing a waiting session while a menu is open keeps focus in the terminal.
- End session keeps the original session identity across list updates and cancels the confirmation if another session takes its name.
- Closing or replacing a terminal while the app detects the host platform no longer leaves a hidden connection behind. A refused selection leaves the existing terminal open.
- Quick Open and New session check the latest session list before replacing a tile. Turning off the default tmux socket hides its rows and tiles even if the next reload fails.
- A late status failure can no longer mark a newer list as stale. Preferences you change during startup survive the initial settings read.
- Windows hosts keep the previous list when the app cannot read the installed psmux version reliably. If session creation might have succeeded, check the list before trying again. Session names that start with a dash are rejected in the dialog.
- Stale status symbols use a neutral fill. Windows contrast mode keeps the filled shapes and all three dots of the busy indicator visible.
- Two open windows can detect that a saved host now points to a different target. A stale window asks you to restart before it can replace that workspace.
- The release workflow reports unfinished asset uploads so a retry cannot silently skip a broken package.

- Windows hosts: what you typed right after a terminal opened could get lost. psmux 3.4.0 throws input away while it asks the terminal for its colours, for the first tenths of a second. The app now keeps typed text until psmux reads it, for up to ten seconds. A paste in that moment is still dropped.
- Windows hosts: where PowerShell on the host refuses the app's helper, for example in Constrained Language Mode, an action fails as soon as PowerShell has answered, with its reason. Until now each one waited 15 seconds or longer first. After a refusal the app tries again after 15 seconds at the earliest. A block by a virus protection should end the same way; that was not tried.

## [0.3.21] - 2026-12-24

Microsoft Defender on a Windows host could block the app's helper there; the app now hands the helper over in a readable form. Ctrl+C ends a program in a new session on a Windows host, and a key no longer waits as long beside a terminal that prints without end.

### Fixed

- Windows hosts: Microsoft Defender on the host could block the app's helper there. The app still connected, but the host check failed with "The SSH command failed (send, rejected).", the session list did not load (the same text is behind "Details"), and new sessions, "End session" and the folder tree failed too. Defender took the encoded command line with which 0.3.14 to 0.3.20 start the helper for malware (`Trojan:Win32/Commando.B!ml`). Seen on one test host on 2026-12-24; the day before, the same line had still run there. The app now hands over the helper as plain text, so the host's virus protection can read its code. In this form the helper ran on the same host with Defender's protection on, from an administrator and from a standard account. What Defender or another virus protection says on other hosts is not measured.
- Windows hosts: Ctrl+C did not end a program such as `ping -t` in a session the app had created. psmux 3.4.0 takes over from the SSH server that Ctrl+C is ignored, and hands it on to every program. The app now clears this before it creates a session. If the host refuses that, the session is created all the same and keeps the problem. A session from before keeps it until it is ended.
- Terminals: while one terminal printed without end, a key in another one took a moment to appear, and with three such terminals the window froze for seconds at a time. The flooding terminal itself lagged seconds behind. The app now joins small pieces of output while the window is behind. Measured with debug builds beside one flooding terminal, from the key to the screen (median): 40 ms instead of 190 ms with a Linux host, 190 ms instead of 360 ms with a Mac as the host. With a Windows host it was 35 ms before and stays there.

## [0.3.20] - 2026-12-23

russh 0.67.1 closes two security gaps in the connection to a host. Sessions that finished are listed in the sidebar, Windows can notify when a session starts to wait, and a terminal on a Linux or macOS host opens faster.

### Added

- Sidebar: sessions that finished while you looked elsewhere are listed under "Finished", below the waiting ones and the newest first, until you open them, they get new work, or you choose "Clear". The icon rail of the collapsed sidebar shows their count, and a screen reader hears when a session finishes (not tried with one). "Finished" means that the agent went from Busy to Idle, not that it succeeded. Window title, taskbar and Ctrl+Shift+A stay with the waiting sessions. Grok takes no part, and a Codex that was only just started can appear once ([why](docs/guide/agents.md)).
- Windows: a silent notification with the name of the session and its host when a session starts to wait while the window is not in front. Off by default: Settings → General → "Notify when a session starts waiting". Several sessions share one notification. A click on it restores the window and brings it to the front, if Windows allows it. Windows receives the names for it ([PRIVACY.md](PRIVACY.md)). It needs the Start menu entry of the setup EXE or the MSI; with the ZIP nothing appears.

### Changed

- Linux and macOS hosts: a terminal opens faster, and the status poll keeps the host less busy. Every argument of a command used to be decoded by processes of its own on the host; now one decodes them all. Measured on one Linux host in the local network: 0.5 s instead of 2.1 s for an open, 0.5 s instead of 1.3 s of commands for a poll of eight sessions. On a macOS host, one command with many arguments takes about 60 ms instead of 300 ms.
- Accessibility: a row in the waiting lane names its host for a screen reader, and its tooltip shows the full name of the session and of the host.

### Fixed

- Terminals: when the connection broke while a terminal was opening, the app said that tmux had not confirmed the terminal and pointed at `~/.bashrc`. The message stayed on screen after the app had reconnected. When the app notices the loss at once, the host and the tile now show only that the connection was lost. When the network goes silent without closing the connection, the general message "Couldn't open …" can still appear.
- The taskbar flashes (on macOS the Dock icon bounces) also when the session in the focused tile starts to wait while the window is not in front. Until now exactly this one was left out.

### Security

- russh 0.67.1 instead of 0.66.0. It fixes eight advisories; two of them reach the app: a malicious host could fill the app's memory with channels it opened itself after sign-in (GHSA-m769-ww2m-fh88), and a host key that changes while a connection renews its keys went unnoticed (GHSA-2g9f-8rqf-xc75); it now ends the connection ([SECURITY.md](SECURITY.md)).

## [0.3.19] - 2026-12-22

A session that another device starts appears in the list by itself, the suggestions from `~/.ssh/config` follow `Include` and `Host *`, and the Android app contains Jackson 2.18.13.

### Added

- Welcome page: the suggestions from `~/.ssh/config` follow `Include`, the defaults under `Host *` and in other patterns, the lines before the first `Host`, and several `IdentityFile` lines (the first file that exists). Compared with `ssh -G` of OpenSSH 10.6 and 9.5 on random configurations: no difference. `Match` blocks and some forms of `Include` stay unread, so a default under `Host *` can take the place of a value that only they set ([limits](docs/guide/limits.md)).

### Changed

- Sessions: a session that another device starts on the app's own socket appears in the list by itself, usually within about 15 seconds, on hosts whose tmux version gives the agent status. No tile opens for it. On both sockets a list that loads for such a session is left out if it would close a tile, for example that of a session that was renamed; "Reload sessions" loads it. It shows no error when it fails.
- Host keys: the fields of a `known_hosts` line are split at space and tab only, as OpenSSH does (measured with 10.6p2 and 9.5p2). A line with a no-break space after the host name, for example from a web page, is no entry for the host any more, and the app asks. A `@revoked` line counts as before, whatever whitespace is in it.
- Log file: a crash is written with the source file's path in the repository instead of its name alone, because some names occur more than once. Of a file outside the repository only the name is written, as before.
- Android: the key bar with Esc, Tab and Ctrl is hidden while no terminal is open. Not tried on a device.
- Accessibility: every tile and the buttons of every host and session are in a group with the name of that host or session. Before, "Disconnect" or "End session…" sounded the same on every card. Checked in the accessibility tree of a browser, not with a screen reader.

### Fixed

- Remove old key: the host does not connect while the app rewrites `known_hosts`. A second Enter landed on "Retry"; that attempt still read the old key and was refused, and the next removal found nothing.
- Remove old key: another saved host with the same name and port kept a button that could only answer "connect first". Its notice now says that the old key was removed.
- Sign-in with a key: an encrypted key in the old PEM format that the app cannot read (such as DES-EDE3-CBC or AES-256-CBC) got "Check the path and permissions". The message now names the format and the command that converts the key.
- Host check on the welcome page: after the connection was lost, "Check again" could only fail. The check now says that the connection was lost and offers "Back".
- Log file: on macOS and Android a log file that already existed with other rights is set to 0600, too.
- Windows contrast themes: the focused tile is marked, and the names in the waiting lane are no longer cut off. Checked with a browser's emulation, not with a real contrast theme.
- Android: the open terminals are fitted again when the view changes between narrow and wide. Not tried on a device.

### Security

- Android: Jackson 2.18.13 instead of 2.15.3, which Tauri asks for. It closes the 15 advisories GitHub lists for 2.15.3 and four that only Jackson's own repositories list, one of them critical; two medium ones stay open. By the code, the app reaches none of them ([SECURITY.md](SECURITY.md)). The audit now also checks the Android libraries, against OSV.
- parse5 8.1.1 for GHSA-wp8c-jm64-5g84. It is only in the environment of the tests, not in the app.

## [0.3.18] - 2026-12-21

"Remove old key" removes a host's old key in the app, a log file helps with bug reports, host keys follow OpenSSH more closely, and every tmux release from 3.5a on is measured.

### Added

- tmux 3.5a, 3.6a, 3.6b and 3.7 to 3.7c: Sessions on a host with one of these versions get their numeric identity, the history when a terminal opens and the agent status, as with 3.6 and 3.8, and the app attaches to them on tmux's default socket. With these, every tmux release from 3.5a on is measured, and the tmux package of Debian 13 (3.5a) gets the status for the first time. The packages of Debian 13, Ubuntu 24.04 and 26.04, Fedora 44, Alpine 3.25 and Arch all answered with a measured version. Measured with upstream builds of each release on a Linux CI runner: only the exact answers, such as `tmux 3.5a` or `tmux 3.7c`, count; 3.5, 3.2a and a package that answers with more than its version still list by name. The app does not ask these versions for links (OSC 8) yet; that was measured with 3.6 only.
- A log file: the app writes `aidevbridge.log` into the folder of `settings.toml` (Settings → About shows it) and keeps the previous one as `aidevbridge.log.1`, at most 1 MiB each. Each line has the time, an event and fixed codes: the start with the app version and system, connecting and disconnecting, changes of a connection's state, a command that failed with its error code (`text` where the window gets only a message), a tmux socket that could not be read or lists its sessions by name only, a blocked host check with the host's kind of system, a lost connection, a host key that could not be saved and the source line of a crash. Hosts appear only by the app's internal ID, such as `h0`; no host name, address, user name, path or message reaches the file, because the writer takes only text written in the source and host IDs in their exact form. A failure that a poll repeats is written at most once a minute and then counts the ones left out; a change of state is always written. On macOS only your account can read the file; on Android it lies in the app's private storage. Nothing sends the file anywhere; the bug report form asks for it. The privacy policy names it.
- Remove old key: when the app refuses a host's key as changed, for example after the server was set up again, the notice on Windows and macOS offers "Remove old key…", also on the first-run screen (in the error box of a suggestion and under the form). It removes entries only for a host whose changed key the app refused in this run of the app. After you confirm, the app removes the host's entries from `~/.ssh/known_hosts` as `ssh-keygen -R` does (plain, hashed and alias lines, the whole line), keeps the file as it was as `known_hosts.old`, and connects again; a saved host that signs in with a password asks for the password first (the first-run screen sends the one typed into it again). The new key still gets the host key question, which then says that you removed the old key and asks you to compare the fingerprint with the server's. Comments, `@revoked` and `@cert-authority` lines, lines with an invalid marker (with such a line `ssh-keygen -R` rewrites nothing; the app keeps the line and removes the rest), lines that name the host only by a pattern, and other hosts' lines stay byte for byte, line endings included; a file that changed in the meantime keeps its content (`known_hosts.old` then holds what the app had read), and a symbolic link is left alone. If nothing was left to remove, the notice says where else the refusal may come from; screen readers hear the result. A key refused because of a `@revoked` line, for that key or for another key of the same type, gets a message of its own and no button, because the removal keeps that line and so would not let the key in. Temporary copies at least ten minutes old that an aborted write left beside `known_hosts` are removed with the next removal. A changed key now has an error code of its own, `host_key_changed`. Measured first: what `ssh-keygen -R` of OpenSSH 10.6p2 and OpenSSH for Windows 9.5p2 removes and keeps. On Android removing and adding the host still forgets the key.

### Changed

- Host keys: a known host that presents a key of a type `known_hosts` does not list for it is now refused as a changed key, as OpenSSH does, instead of getting the first-contact question with a sentence naming the known type. Someone on the network who offers only a key of a new type therefore meets the refusal, not the question. Measured with OpenSSH 10.6p2 and OpenSSH for Windows 9.5p2: both refuse such a key with "REMOTE HOST IDENTIFICATION HAS CHANGED". The app still asks the server first for the key types it already knows for the host, so a server that keeps its known key connects as before. A host known only by its RSA key whose server signs with it only as `ssh-rsa` and also has another key is now refused too, as by OpenSSH 8.8 and newer; remove its old line and confirm the new key once (on Android: remove the host and add it again).
- Host key question: "Trust and continue" can be chosen 0.7 seconds after a question appears, also when the next waiting question follows, so that the second click of a double click doesn't trust a question unread. "Reject" works at once.
- Host keys: a `known_hosts` line whose first field starts with an `@` that is not `@revoked` or `@cert-authority`, such as `@revoked,host`, is now skipped, as OpenSSH 10.6p2 and 9.5p2 skip it ("invalid marker", measured). Before, the app read it as a plain entry, so `@revoked,host KEY` trusted KEY without a question.
- Host keys: before it appends a key you trusted, the app reads `known_hosts` again. If OpenSSH or another window wrote the host there while the question was open, the same key is not written twice, and another key refuses the connection as a changed key.

## [0.3.17] - 2026-12-19

Shift+Enter starts a new line in Claude Code and Codex instead of sending the message. Vite 8.3.8 closes a flaw in Vite's development server, which the released app does not contain.

### Fixed

- Terminal: Shift+Enter sent the message in Claude Code and Codex, because the terminal sent a plain Enter whether Shift was held or not. Shift+Enter now sends Escape and Return (`ESC CR`), the bytes of Alt+Enter, which Claude Code's own `/terminal-setup` makes other terminals send for Shift+Enter; Claude Code and Codex start a new line on it. Measured outside the app, through a tmux or psmux client over SSH: with Claude Code 2.1.353 on a Linux host and 2.1.346 on a macOS and a Windows host, and with Codex 0.93.0 on a Linux host; Codex on macOS and Windows hosts was not measured. In other programs Shift+Enter no longer acts as Enter but as Alt+Enter. With their default key bindings, bash and Windows PowerShell 5.1 do nothing, zsh starts a second line of the command, cmd runs the line, nano reports a key it cannot bind, and vi leaves insert mode, so the next letters you type run as vi commands. Shift+Enter with Ctrl, Alt, Meta or AltGr as well does what it did before. Settings → Shortcuts lists Shift+Enter under "Inside a terminal". In the app window it was checked on Windows against a Windows host, with key presses sent by a script over the Chrome DevTools Protocol, and Claude Code 2.1.353 kept two lines unsent; it was not checked with a physical keyboard, nor in the window on macOS or Android.
- Windows hosts: psmux 3.4.0 drops the Escape of `ESC CR` when it arrives together with other input before it, and the program then gets a plain Enter. The app now sends `ESC CR` as an input of its own, also for Alt+Enter and for the key bar's Alt before Enter, which give the same bytes. Sent on its own, it arrived as Alt+Enter in every try: ten times over plain SSH, also 2 ms after the input before it, and seven times in the app window. If the network still delivers it together with the keys before it, Shift+Enter acts as Enter and Claude Code sends the message. Input typed before the terminal has attached still goes out in one piece.

### Security

- Vite 8.3.8, with rolldown 1.2.19, for GHSA-p4f5-76q4-ffq7. The flaw is in Vite's development server, which runs only while the app is developed and is reachable from the network only while `TAURI_DEV_HOST` is set, as `tauri android dev` does. The released app contains no Vite server. A build of the same source gave the same interface files, byte for byte, with Vite 8.3.6 and 8.3.8 (checked on Windows).

## [0.3.16] - 2026-12-15

The six backgrounds are now themes: a theme sets the surfaces, the terminal colours and an accent colour, and the seven accent colours stay as a second choice. Changing the theme now changes the accent too, unless you picked one that is not the theme's own. With Slate, Midnight, Mocha, Plum or Pine the terminal colours look different after the update; with Graphite, the default, they stay. A colour that a program picks itself stays in every theme.

### Changed

- Appearance: The six backgrounds are now themes. A theme sets the surfaces, the terminal colours and an accent colour: Graphite and Pine bring Turquoise, Slate brings Blue, Midnight Violet, Mocha Orange and Plum Pink. Each theme is a card with a small picture of the window in that theme. The seven accent colours stay as a second choice in the same card.
- Appearance: Changing the theme now changes the accent as well, to the one the new theme brings; before, a change of the background never touched the accent. An accent you pick that is not the theme's own stays when you change the theme, and while Appearance stays open also past the theme that brings it. The swatch of the theme's own accent leads back; it carries a dot while another accent is chosen. Whether the accent follows the theme is not stored: when Appearance opens, an accent that equals its theme's own counts as the theme's. So after the update, whoever had chosen Blue on Slate, Violet on Midnight, Orange on Mocha, Pink on Plum or Turquoise on Pine gets the new theme's accent at the next change of the theme. Your theme and your accent themselves stay as they are after the update: `settings.toml` holds the same values as before.
- Appearance: For screen readers, each theme is described by the accent that choosing it gives. This was not run with a screen reader.
- Terminal: Slate, Midnight, Mocha, Plum and Pine each have terminal colours of their own for the default text and the 16 ANSI colours; until now every background shared one palette. With one of these five the terminal looks different after the update, and no setting keeps the old colours. Graphite keeps its colours. By calculation, the text, white and the twelve hues of every palette have a contrast of at least 7:1 on the terminal background, and bright black 4:1; no two of the six hues are closer to each other than the closest two of Graphite, and the same holds among the six bright ones. A colour that a program takes from the indices 16 to 255 of the 256-colour table or as RGB stays the same in every theme. In four short captured sessions, Claude Code 2.1.346 took nearly all of its colours from there, so in its sessions a theme changes only the default text, the links and the background.
- Settings: The settings window is 40 px higher. At the default window size Appearance fits without scrolling; in a lower window it scrolls as before.

## [0.3.15] - 2026-12-14

Five fixes for macOS and Windows hosts, found in a final check of the support for them. On a Windows host, "Check again" finds psmux once it is on the `PATH` of the account's SSH sessions, without connecting again, and a program that is ended at its time limit while its own child runs on no longer makes the app start its PowerShell on the host again. On a Mac, the status of Codex and Grok stays current with more sessions, measured up to sixteen, and opening a session no longer depends on which `date` comes first on the `PATH` an SSH command gets.

### Fixed

- Windows hosts: After "psmux is not installed", "Check again" on the open connection still named psmux missing after it had been put on the `PATH`, although the connection stays open for exactly that. On the host, the app's PowerShell remembered a program as missing for as long as it ran, and it searched the `PATH` it got at its own start. It no longer keeps a miss: the next request searches again and takes up the folders that the registry names for the machine's and the account's `PATH` by then. Measured by taking psmux's folder off the account's `PATH` and putting it back, not by an install. The same code finds `claude.exe` once it is on that `PATH`, so Claude Code installed while the app is connected should get its status without connecting again; that was not measured with Claude Code, and a `claude.cmd` still gives no status.
- Windows hosts: A program that the app ended at its time limit, and whose own child went on running, could make the app take its PowerShell on the host for lost and start a new one, which takes some seconds. After ending the program, that PowerShell waited two seconds for each of the program's two outputs, four in all, and the app waits three for the answer; it now waits two seconds for both together. Measured with the script on the development PC; a restart in the app was not provoked.
- macOS hosts: The app found `ps`, `date` and `lsof` on a Mac through the `PATH` an SSH command gets. If the account's startup files put another `date` first there, as the `gnubin` folder of GNU coreutils does, the app's line `date -j …` ends with an error, and by the code opening a session then fails with "tmux didn't confirm the terminal". The app now calls the programs macOS comes with, by their paths. Not produced in the app: with a stand-in that rejects `-j`, as GNU `date` does, the line ended with exit 1.
- macOS hosts: With about eight sessions or more on a Mac, the status of Codex and Grok could go stale, because reading the title and the programs of each session's active pane took longer than the second the read has: about 1 s for eight sessions whose pane runs four processes on the test Mac, an Intel one, and 1.7 to 2.2 s for sixteen. It now takes 0.2 s and 0.41 to 0.47 s; more than sixteen sessions are not measured. The times are those of the read on the Mac; a stale status in the app was not provoked. The status of a running Claude does not come from this read.
- Host check: The check for a writable tmux socket folder tested `TMPDIR` before `/tmp`. tmux never uses `TMPDIR`, and macOS sets it for every SSH command, so on a Mac the check tested a folder tmux does not use. It now tests `$TMUX_TMPDIR` or `/tmp`, as its text says. A wrong answer of the check was not seen: no host with a `/tmp` that cannot be written was at hand.

## [0.3.14] - 2026-12-14

The app works with macOS and Windows hosts as well as Linux hosts. A Mac with tmux from Homebrew or MacPorts works as a Linux host does, with the history and the agent status; measured on an Intel Mac with MacPorts' tmux 3.8. A Windows host needs psmux 3.4.0; its sessions open by name and show Claude's status, and the host check warns about an account with administrator rights. tmux 3.8 and 3.8a count as measured versions.

### Added

- Windows hosts: The app works with Windows hosts that have psmux 3.4.0, a tmux for Windows. It lists their sessions with Claude's status, creates a session in a folder, opens and ends it, and the folder tree of "New session" shows the host's drives and folders, also for an account without admin rights. The host check of a Windows host checks psmux instead of tmux, base64 and the socket folder, and warns when the SSH account has administrator rights: through psmux, any program of that account can then run commands with full rights, without a UAC prompt. The host can still be saved and used. On the host, the app runs one Windows PowerShell per connection and starts only programs found on the account's PATH; it installs nothing there. A session on a Windows host opens by name, without the history the terminal shows first on Linux. Codex and Grok show "Unknown" there, and sessions started with plain psmux are not listed.
- macOS hosts: The app works with macOS hosts that have tmux from Homebrew or MacPorts, as with a Linux host: it lists their sessions with the agent status, creates a session in a folder, opens it with its history and ends it, and the folder tree of "New session" shows the host's folders. Sessions on tmux's default socket are listed too. Which tmux versions give the status and the history is the same as on Linux. On the host, the app reads the process facts it reads from `/proc` on Linux from `ps` and `lsof`, which come with macOS. The app finds tmux in `/opt/homebrew/bin`, `/usr/local/bin` and `/opt/local/bin`, which an SSH command on a Mac does not have on its PATH. Without tmux, the host check names Homebrew and MacPorts. Measured on an Intel Mac with macOS 26.7.3 and MacPorts' tmux 3.8, also with the app itself; not measured yet: Homebrew's tmux (its installer stops on an Intel Mac), Apple silicon, and the guard against a stalled session on a Mac.
- tmux 3.8 and 3.8a: Sessions on a host with tmux 3.8 or 3.8a get their numeric identity, the history when a terminal opens and the agent status, as with 3.6, and the app attaches to them on tmux's default socket. Measured with upstream builds of both releases: only the exact answers `tmux 3.8` and `tmux 3.8a` count. The app does not ask these versions for links (OSC 8) yet; that was measured with 3.6 only.
- Hosts: The welcome page, the host check and the README name Linux, macOS and Windows hosts. The [host guide](docs/guide/hosts.md) has a section on macOS and one on Windows hosts.

### Fixed

- Terminal: A history of blank lines only no longer appears above the screen when a session opens. zsh leaves such a line in tmux's history when it starts (measured on macOS), and the app took it for history to show first.

## [0.3.13] - 2026-12-13

The host check and the session list tell Linux, macOS and Windows hosts apart and block a Windows or macOS host with a message that names it: a Windows host's list no longer fails with a general error, and a macOS host is stopped before opening a terminal there could fail. Neither is supported yet; support for Windows hosts is in the works. On hosts with tmux 3.6, Ctrl+click on any row of a link that Claude Code, or another program that sends links, breaks over several rows opens the whole address, or asks first.

### Fixed

- Terminal: A link that an agent breaks over several rows, as Claude Code does at the right edge, was underlined only in its top row, and Ctrl+click there opened only the part of the address in that row. On hosts with tmux 3.6 (the exact answer `tmux 3.6`, as Ubuntu 26.04 packages it; an unmodified 3.6a answers `tmux 3.6a` and is not included) the app now gets the link itself from tmux, if the program sends it as a link (Claude Code does): Ctrl+click on any of its rows opens the whole address at once if the rows spell it exactly, and otherwise asks first. Only the row under the pointer is underlined, and its tooltip names the full address when that row shows only part of it. On other tmux versions nothing changes yet.

### Changed

- Host check: The first row names the host's operating system if the app recognizes it: Linux, Linux in WSL, macOS, Windows or Unix. For a Windows host the check stops with the message that it is one, instead of "base64 is not available on this host", and leaves out the three tool rows (tmux, base64, socket folder), since they cannot be checked there. A macOS host is blocked with the message that aidevbridge doesn't support macOS hosts yet; before, the check could pass and opening a terminal could fail later. Support for Windows hosts is in the works.
- Session list: For a saved Windows or macOS host, the box of its session list says which system it is, and "New session" is blocked there with that reason; before, a Windows host's list failed with a general error, and on a macOS host opening a terminal could fail. The app finds out a host's system once per connection. Outside the host check it sends such a host no command beyond that probe: not for the list, the status, the folder list, a new session, opening a terminal or ending a session.

## [0.3.12] - 2026-12-12

p521 0.14.1 closes a published flaw in P-521 signing that the app's sign-in does not reach. Sign-in names a wrong passphrase for a key in the old encrypted PEM format, key import on Android explains an encrypted PKCS#8 or PuTTY key, a password sign-in no longer starts with an empty field, and the host check shows a cross for a tmux that is too old. Smaller fixes for the folder tree, the terminal search count and the reason on a blocked "New session".

### Changed

- Status: If `claude agents --json` fails on a host, the reason that the status of its Claude pane shows on hover ends with the first non-empty line of its error output, without control characters and cut after 80 characters.
- Sidebar: If a shell that prints on standard output blocks "New session", the button stays reachable with the keyboard and a screen reader reads its reason; before, the reason was only in the tooltip. In Windows contrast themes the button is drawn in the system's colour for disabled controls.
- Session list: The hints for a shell that prints on every SSH command end with "then use 'Retry'", the banner with "then use 'Reload sessions'": each names the button it means.

### Fixed

- Sign-in: A wrong passphrase for a key in the old encrypted PEM format (`ssh-keygen -m PEM`, AES-128-CBC) gave "Key file could not be read"; it now gives "Wrong passphrase for this key." A damaged file in this format can give the same message, even with the right passphrase. A PuTTY file without its `Private-MAC` line now counts as unreadable instead of a wrong passphrase.
- Android, key import: An encrypted PKCS#8 or PuTTY key was refused as "The file is not a private key". The import now says that the key is encrypted and how to convert it: with `ssh-keygen -p` for PKCS#8, and in PuTTYgen with "Conversions > Export OpenSSH key (force new file format)" for PuTTY.
- First run and "Add host": With "Password" chosen and an empty field, "Connect" started a sign-in that the app treated as ssh-agent, while the host would be saved for password sign-in. Now the card asks for the password and starts nothing.
- Restoring live updates: With "Password" chosen and an empty field, "Restore updates" tried a password sign-in with an empty password. Now the form asks for the password and starts nothing.
- New session: If reading a loaded folder again failed (for example after "New folder"), expanding it again sent no request and showed its old entries next to the error. The folder is now read again.
- Terminal search: With 1000 matches or more, the counter showed 1000 as the total, because the search marks at most 1000. It now shows "1000+".
- First run and "Add host": The host check showed a tick on the tmux line whenever the host answered with a version text, also for a tmux older than 3.0 or a text without a version number, both of which block the host. The line now shows a cross in these cases and still names what was found.

### Security

- Dependencies: p521 0.14.1 and ecdsa 0.17.1 fix RUSTSEC-2026-0662: with ecdsa 0.17.0, deterministic ECDSA signing of a prehash of 66 bytes or more with a P-521 key could reveal the private key. The app signs with a P-521 key only for an SSH sign-in with such a key file (with a key in an agent, the agent signs), and ssh-key signs there with the ordinary SHA-512 path, for which the advisory says such keys can stay in use; the update closes the flaw anyway.

## [0.3.11] - 2026-12-09

A security update: serde_json 1.0.157 fixes two published vulnerabilities; through one of them, a host that returned a crafted agent list could crash the app. The messages for a shell that prints messages or empty lines say what is going on, and the code comments, the changelog and the developer guides are in English.

### Changed

- Project: The changelog, the developer guides and the code comments are in English, and the release text no longer says that the changelog is German.
- Shell with messages or empty lines: If a host's shell prints messages on standard error or only empty lines on every SSH command, the messages now say what is going on. "New session" reports that the session was probably created and that the app cannot read tmux's answer because of the shell, instead of only "may have taken effect". If the verification list fails after a session is ended, the app asks `tmux -V` once, then says that the session may already be gone and that the host's shell prints messages or empty lines. The session list says "messages or empty lines" instead of "text", and the raw message says "messages" or "empty lines" instead of "text". Status and history still need a silent shell.

### Security

- serde_json 1.0.157 instead of 1.0.154: fixes RUSTSEC-2026-0650 (a stack overflow when a `Value` is parsed from untrusted input; the app parses the agent list a host returns as JSON) and RUSTSEC-2026-0649 (`RawValue` read from a map).

## [0.3.10] - 2026-12-06

The "New session" dialog is tidied up and creates a folder on the host on request. The directory picker no longer fails on a shell that prints empty lines on every SSH command.

### Added

- New session: "New folder" above the directory picker creates a folder on the host, inside the folder that was last clicked in the tree or reached with the arrow keys (not necessarily the selected one), and selects it unless another choice was made in the meantime: it then appears in the field, and the session name is suggested from it unless the name was changed by hand. A single folder name is allowed (no `/`, not `.` or `..`, no control characters, at most 255 bytes, no `;` at the end); several levels are created one after another. If the name already exists, write permission is missing or the folder above it is gone in the meantime, the line under the name field says so, and the folder's listing is read again. If the app cannot confirm the creation, it says so and does not repeat it on its own. A name with a leading dot turns on "Show hidden entries", also when the folder already exists or the creation stays unconfirmed. On the host this runs exactly one `mkdir` without `-p`; apart from that, no file is created there.
- New session: "Home" above the directory picker jumps to the home directory and selects it.

### Changed

- New session: The directory picker is tidied up. "Home", "New folder" and "Show hidden entries" sit in a bar above the tree, and every folder carries a folder icon. The folder in the field is tinted in the tree; before, the choice was visible only in the field. The tree is ten rows high (seven in a window up to 720 px high, five in the compact view) instead of at most 240 px: the buttons below it no longer move with every expanded level, and on opening, the selected folder sits in the middle instead of at the bottom edge. In the compact view the rows of the tree and of the "Recent" list are 40 px high instead of 26, and "Home" shows only its icon there.
- New session: The arrow keys scroll the tree row by row. Before, the view jumped by half a box as soon as the focus ran past its edge.
- Privacy policy: "What the app sends, and to whom" now also lists the folder listing and the creation of a folder.
- Repository: New text in the repository is in English (`CONTRIBUTING.md`, "Language" and "Comments"). `scripts/comment-only-diff.mjs` proves that a rewrite changes only comments; the first three files are converted. This changes nothing in the app.

### Fixed

- New session: If a host's shell printed empty lines on every SSH command (for example an `echo` in `~/.bashrc`), the directory picker showed only "Could not be read", without a reason. Empty lines before the answer are now skipped, also for "New folder". An answer with shell text before it still cannot be read.

## [0.3.9] - 2026-12-06

A security update with small fixes: russh 0.66.0 and `curve25519-dalek` 5.1.0 fix three published vulnerabilities, none of which reaches the app. "New session" no longer creates anything on a host whose shell prints text on standard output, also right after connecting; if tmux does not confirm opening a session, the message names as a common cause a shell that prints only when it has a terminal; and the confirmation for "Kill" stays with its session.

### Changed

- Dependencies: Tauri 2.12.7 instead of 2.12.5 (`tauri-runtime-wry` 2.12.5, `tauri-utils` 2.10.4). The fixes concern Linux, macOS, development mode on phones, event tracing, screen readers on frameless windows and absolute paths to resources and sidecar programs on Windows, as well as the MIME type of served files, which now goes by the extension. The app's files get the same type as before; no fix changes what the app does.
- CI: Before changing the release text, both publishing steps ask which release carries the "Latest" label. An error in this query used to count as "none" and could take the label from the current release; now only "HTTP 404" means none, and any other error stops the step. `android.yml`, like `packages.yml`, does not build on a push or pull request that changes only prose; a tag always builds.
- Terminal: If tmux does not confirm opening a session although there was still time, the message names as a common cause a shell that prints text as soon as it has a terminal (for example `[ -t 1 ]` in `~/.bashrc`). The host check and the session list do not notice such a shell; before, the message only said that the session might have ended.

### Fixed

- Session list: "New session" on a host whose shell prints text on standard output still created a session that no list showed, right after connecting or after a list error of another kind; the block depended only on the last list. Now the app checks for itself before creating, creates nothing and blocks "New session" from then on.
- Session list: If the shell printed only empty lines, every session gave an unmeasured tmux version as the reason. Now it names the shell, also when the empty lines are only on standard error. With "Show tmux sessions", the tmux section of such a host shows the note about the shell instead of a general loading error.
- Session list: Ending the last session under load reported "Couldn't confirm that the session ... ended" when the verification list still reached the tmux server while it was shutting down. The app then asks once more after 250 ms; only this second answer counts.
- Sidebar: The confirmation for "Kill" reappeared by itself after reconnecting if it was open when the connection dropped, and after a fresh list it applied to a new session of the same name. Now it disappears in both cases. "Kill" ends the session that the confirmation showed, also when it waited behind another change on the same host.

### Security

- SSH: russh 0.66.0 instead of 0.65.4, with the same four local changes (`vendor/russh/AGENTBRIDGE-PATCH.md`). It fixes the two vulnerabilities reported on 4 December; neither reaches the app. GHSA-x27v-4rm5-89m6 (high): russh did not check the role of an OpenSSH certificate, so a client that trusts a certificate authority could accept a user certificate as a host key; the app trusts no certificate authority and rejects every host certificate. GHSA-x28r-6p66-v6mv (low) concerns the agent server, which the app does not use. Since 0.66.0, russh builds in the optional algorithms only on request; the app picks exactly the previous ones, not the new post-quantum algorithms, and a test pins the offered lists.
- `curve25519-dalek` 5.1.0 instead of 5.0.0, through russh: fixes RUSTSEC-2026-0620 (wrong results when multiplying in the AVX-512 part of the library). It does not reach the app: this part is built only when the build turns on the CPU features `avx512ifma` and `avx512vl` statically or selects it explicitly; the app's builds do neither.

## [0.3.8] - 2026-11-24

The app says more precisely why something fails: a Claude session names the reason when `claude agents --json` fails, and on a host whose shell prints text on standard output, "New session" is blocked instead of creating a session that no list shows. Plus three fixes: when saving the settings on Windows, for a damaged key file and in `known_hosts`.

### Changed

- Status: If `claude agents --json` answers with an exit code other than 0 or with something that is not agent JSON, a session whose active pane runs Claude according to its program path, and for which neither the title nor an agent row provides a status, names this reason instead of "no agent source is attached yet": "claude was not found for SSH commands (exit 127)" (claude is not on the search path that the host sets for SSH commands), "claude agents --json failed (exit N)" or "gave an answer the app cannot read". Other sessions keep their reason; a missing `claude` is normal on many hosts.
- Session list: If a host's shell prints text on standard output before every SSH command, "New session" is blocked there and says why, also through Ctrl+Shift+N, quick open and a dialog that is already open. Before, tmux created the session, the app reported an error, and no list showed it. Once the output is removed, "Reload sessions" lifts the block. Messages only on standard error block nothing.
- Sidebar: In the confirmation for "Remove" (host), the arrow keys stop at the first and the last button, as for "Kill" and in the list. Before, they wrapped around in both directions: Left arrow on "Cancel", which has the focus on opening, jumped to the red "Remove".

### Fixed

- Sign-in: A damaged key file without a passphrase reported "Wrong passphrase for this key." and asked for a passphrase that does not exist. Now it says "Key file could not be read."
- Windows: Saving `settings.toml` failed at once when another process briefly held the freshly written file open, as a virus scanner does. The app now retries for up to 310 ms and checks before each attempt whether another window of the app has saved in the meantime; if the lock lasts longer, the error message stays.
- `known_hosts`: If reading the file failed for a reason other than its absence, a new entry could join onto the last line and make both unusable. Now a line break goes before it in this case.

## [0.3.7] - 2026-11-23

A security update: the SSH library russh and three more dependencies come in versions that fix published vulnerabilities. For users, the only other change is that an RSA key with prime factors of unequal length is rejected.

### Security

- SSH: russh 0.65.4 instead of 0.65.1, with the same four local changes; russh now itself handles the reply to a received Close while data is still unsent (`vendor/russh/AGENTBRIDGE-PATCH.md`). It fixes the six vulnerabilities reported on 21 November. Three concern the client: GHSA-ppq4-8rhp-9xrq (medium; a server whose host key the app had accepted could make memory grow with error messages), GHSA-66vf-xq4p-pg7q (host key and signature must match the negotiated algorithm) and GHSA-7qgr-cjxw-6vjf (replies to opening a channel apply only to a channel that is waiting for one), both low. GHSA-m6v5-wqxv-mffh (medium) concerns the server; the local Close change has covered the same path in the client since 0.2.0. The two others concern the agent server, which the app does not use.
- `rsa` 0.10.0 instead of the pre-release 0.10.0-rc.18, with `pkcs1` 0.8.0 and `ssh-key` 0.7.0-rc.12: fixes RUSTSEC-2023-0071, which the app had so far accepted with a reason (`SECURITY.md`); the audit workflow no longer exempts it. `rsa` 0.10.0 checks an RSA key more strictly: if one of its two prime factors is longer than half the modulus, the app rejects it with "invalid RSA key components". `ssh-keygen` makes the factors the same length.
- `url` 2.5.9 and `cookie` 0.18.3, both through Tauri: fix RUSTSEC-2026-0592 (stack overflow in `Url::origin()` with nested `blob:` URLs) and RUSTSEC-2026-0594 (nonces of private cookies can repeat in processes that split with `fork`).

## [0.3.6] - 2026-11-16

The first run is clearer, and the app says when a host's shell writes into the answers: a host whose shell prints text on standard output before every SSH command no longer shows a session list until the output is removed.

### Added

- First run: If the host check is blocked or has failed, "Check again" repeats it on the same connection. Before, only "Back" was left, which drops the connection; anyone who had installed tmux on the host in the meantime had to connect again and retype the passphrase or password.
- First run: Under a suggestion that does not connect, "Edit details" opens the form with its values, to correct the user or the port. Before, there was only "Retry" with the same values.
- Sidebar: Under an empty session list of a connected host there is a labelled "New session" button, and a host that was just saved is shown expanded. On the phone, the host list covered the button of the empty grid after the first connection; what remained were three icons without a word.

### Changed

- Host check and session list: If the host's shell prints text before every SSH command (for example an `echo` at the start of `~/.bashrc` or in `~/.zshenv`), the app says so and names the first line. If the text is on standard output, the host check stops, and the session list is not shown. Such a host used to show a list in which the shell's lines appeared as sessions, and depending on the text the check called tmux too old; now it shows no list until the output is removed. If there are only messages on standard error, the list still lists sessions by name; the status "Unknown" then names the shell as the reason instead of an unmeasured tmux version, and the default socket is not read.
- Sign-in: If the host does not accept a key, the message says so and names what to check: the user name and the public key in `~/.ssh/authorized_keys`. For ssh-agent and for a password that the server does not offer for the account, there is a separate sentence for each. Before, all three cases said "The server does not offer this authentication method.", even when only the user name was wrong.
- First run: The host check names its result in the heading ("build-box is ready" / "is not ready yet"), the rows are in words ("tmux 3.0 or newer — found 3.4") with tmux first, and the button after it is called "Save host" instead of "Continue". The line "Checking the host…" no longer stays after the check. "What gets checked" says what each requirement is for.
- First run: Without suggestions, the start page is called "Add your first host" and says in one sentence what a host is; before, "Suggested hosts … No hosts found" was shown above a form without a title. In the form the field is called "Name (optional)", "Hostname or IP" and "User" show an example, under "Show tmux sessions" it says what the switch does, and when no key was found the hint says so instead of showing "Found in …" above an empty list.
- Host key prompt: On the first contact with a host, a sentence under the fingerprint says that the question is expected and what to compare the fingerprint with.
- First run: The field under a suggestion has a fitting label ("Passphrase for this key", "Or enter the password for …"). Before, the label under the message "Enter the passphrase" said "only needed if the stored key has one".

### Fixed

- New session: A working directory that ends in `;` is rejected, with the reason at the field. tmux reads such an argument as a separator and started the session silently in another folder (measured on tmux 3.3a and 3.6). A `;` inside the name is still allowed.
- Session list: A host with many sessions on a slow connection never listed. The list asks the host twice per session, one command after the other, and had 15 seconds for all of it; with 20 sessions that was not enough once a command took about 350 ms, on every load alike. Now each command has 15 seconds and the whole list 60. The same applies to the check after ending a session.
- First run: In the list of suggestions, the name and the address line below it ran into each other. The bug had been in the list since 0.2.0, also in the "Add host" dialog.
- First run: The message of a failed host check ended in two full stops and sat above an empty heading. It now appears under the heading "Host check", above the buttons.

## [0.3.5] - 2026-11-14

The sidebar with a new look: a button bar on every host, a calmer status display, an icon rail when collapsed and four more backgrounds.

### Added

- Sidebar: A button in the footer collapses it, the same path as Ctrl+Shift+B. When collapsed, a narrow icon rail stays: at the top the number of waiting sessions (a click jumps to the next one), below it each host's badge with its state shape and a diamond when a session waits there, at the bottom Settings, About and the button to expand. A click on a host expands the sidebar and puts the focus on its row. Before, the sidebar disappeared completely, and only the shortcut brought it back. Anyone who wants to keep that turns off "Icon rail when collapsed" (Settings, Appearance, card "Sidebar"); then the button in the footer is not shown either, because without the icon rail only the shortcut leads back; saved as `sidebar_rail` under `[ui]` in `settings.toml`, on by default. On the phone the sidebar stays the drawer of the header bar (spec of 14 November).
- Appearance: four more backgrounds next to Graphite and Slate: Midnight (neutral, almost black), Mocha (warm brownish grey), Plum (tinted violet) and Pine (tinted green). With the seven accent colours that makes 42 combinations instead of 14; the same test as before checks the contrasts of every combination. An older build does not know the new names and shows Turquoise on Graphite with a notice instead.

### Changed

- Sidebar: Every host shows its button bar (Connect or Disconnect, "New session", "Reload sessions", the menu), expanded or collapsed. Before, it was shown only on the active host; with several hosts expanded, you first had to click a row of the other host to do anything there. Every host card is therefore 38 px taller, the collapsed one too. Only the toggle still has a frame. On a connected host, "Disconnect" has its border and text in the green of "Online": if the button glows, the connection is up. While connecting and as "Connect" it stays calm. For the keyboard there is still one tab stop for the bars (spec of 14 November, status display).
- Status display: calmer; only what needs the user is still loud. Only "Waiting", "Ended" and "Failed" are tinted; "Online", "Offline", "Busy", "Idle" and "Unknown" sit on a neutral surface, and only their mark carries colour ("Connecting" stays as it was). Green now means only "connected", a working agent has blue dots, a resting one a grey mark (before, "Online" and "Busy" were both green and "Idle" a strong blue). Words and shapes are unchanged. A session without a tile carries a small dot instead of the ring of "Offline". The row of the focused tile shows the mark of its status next to its buttons; before, the status disappeared there.
- Waiting lane: a card with a tinted header "Waiting for you", the number of waiting sessions and the shortcut Ctrl+Shift+A (before, a loose line "Waiting · 2"). The rows no longer carry a diamond of their own; it appears once in the header. Order and behaviour are unchanged.
- Sidebar: Instead of the line "aidevbridge 0.3.4 (Commit)", the footer shows the brand: the prompt sign in the chosen accent, the name and the version number. A click opens the settings at About. The commit ID is still under About and in "Copy diagnostics".

## [0.3.4] - 2026-11-14

Clicks in the sidebar are no longer lost, browser keys stay blocked with a screen reader, and on Android a way inside the app leads back to the host after a new server key.

### Changed

- Android: When you remove a host, the app now also forgets the host key it saved for its name and port; other saved hosts with the same address then ask once more. If a server got a new key (set up again, VM created again), it could no longer be reached under its name: the message pointed to `ssh-keygen -R`, but on Android `known_hosts` lives in the app's private storage, and the only ways left were to delete the app data including the generated keys or to add the host under another name. Now "remove the host and add it again" leads to the first-contact prompt with the new fingerprint; the message and the confirmation "Remove ...?" say so. Only the lines the app writes itself are dropped; the file is replaced atomically. On the desktop everything stays as it was: there the app only appends to the file it shares with OpenSSH (addendum of 13 November to the Android spec).

### Fixed

- Sidebar: A click on a row was lost when the list was rebuilt between press and release, for example because an agent status was just changing. Chromium then sends no click (measured with Edge 157). When the keyboard focus was in the waiting lane, the first click on another row was even lost every time: the lane re-sorted as soon as the focus left it. During a press, redrawing now waits until after the click, at most 2 s.
- Terminal: With "Screen reader support", a screen reader can put the focus on a row of the terminal. There the app let the browser keys through: Ctrl+R reloaded the app, and all terminals and connections were gone; Ctrl+P, F, S and Alt+arrow opened functions of a web page. Only xterm's input field still passes these keys on to the program.

## [0.3.3] - 2026-11-11

Screen readers can read the content of the terminals, many hosts connect at the same time without errors, and dialogs are easier to use on the phone. Plus tools for the version places and the NDK evidence in the release process.

### Added

- Terminal: New setting "Screen reader support" (Settings, Terminal, card "Accessibility", off). It puts the text of the terminals into the DOM for screen readers such as NVDA, Narrator, VoiceOver or TalkBack (`screenReaderMode` of xterm.js); before, the content was invisible to them. Saved as `screen_reader_mode` under `[ui]` in `settings.toml`; it applies at once to every open tile. Not yet tested with a real screen reader.

### Changed

- Android: In the compact view, input fields, select lists and buttons in dialogs (host, session, settings, host key prompt) and on the first run are also 40 px high instead of 32 px, like the other touch targets since 0.3.2. Checked in a rendering, not on a device.
- Release: `npm run bump` also sets the version of the app's own package at its eight places in the Windows license selection; before, that was done by hand. `scripts/release-version.mjs` lists every place that does not yet carry the version from `package.json` (version files, all three selections, changelog, English summary, store texts, head of `docs/stand.md`, `SECURITY.md`), and its test runs on every push.
- Android license selection: After the build, every run of `android.yml` reads from each built `libaidevbridge_lib.so` which libraries it needs and whether libunwind and the NDK's CRT objects are inside (`scripts/android-native-evidence.mjs`, artifact `android-native-evidence`), and fails when that no longer matches the bound NDK evidence. For this, `licenses:derive` no longer reads a local library under `target/`, which used to deliver old values or `null` and had to be restored by hand: it keeps the bound evidence or, with `--native-evidence <file>`, takes that of a release run.

### Fixed

- Connecting: More than eight hosts connecting at the same time (for example a restored workspace or waking from standby) failed from the ninth on at once with "Too many key preparations are already pending" or "Too many hostname resolutions are already pending". Now an attempt waits up to 5 s for one of the eight slots; cancelling and the attempt's deadlines end the wait.
- Stability: If a command aborted with a panic while holding the lock of one of the internal registries (hosts, terminals, open prompts), every further command failed until the app was restarted, including disconnecting and closing. The registries now stay usable.

## [0.3.2] - 2026-11-10

Findings of a review of 10 November: a short network stall no longer costs the control connection, the phone view adapts the settings, the error strip and the touch targets, unexpected errors reach the user, and connection outcomes are announced. Plus guards in the release process and in the audit.

### Changed

- Control connection: If a command's deadline runs out while its channel is being opened, the control connection stays up for now. If the answer comes within 2 s after that, the app closes the late channel; only without an answer does it drop the connection. Before, a short network stall during a read with a 0.5 to 1 s deadline cost the control connection and, for password hosts, a new sign-in (UX spec §5.1, addendum of 10 November). If the connection does end afterwards, the message still names the cause ("open, timeout").
- Android: The compact view now also adapts what lies outside the columns. The settings put their sections as a row above the panel (before, at 360 px width the panel was left with 128 px), the error strip reaches from edge to edge, the session actions "Close terminal" and "End session" always sit in the row (without a pointer they were only on the row of the focused tile), and the drawer's rows and buttons, the dialogs' close cross and the settings tabs are 40 px high. Checked in a rendering at 360 x 800 and in landscape, not on a device.
- Screen readers: Connected, failed and connection lost are announced through the existing live region, once per change. The content of the terminal stays invisible to screen readers (`stand.md`, point 15).
- Release: A release is built only from a commit that is on `main` (`scripts/release-on-main.mjs`), and it gets the "Latest" label only when all six files are attached to it (`scripts/release-latest.mjs`); before, `/releases/latest` showed only the APK or only the desktop packages for minutes. The Android build checks the package name, versionName and versionCode of the built APK (`scripts/android-apk-identity.mjs`). The text of a GitHub release starts with an English summary of the version under "What's new" (`docs/release/notes/<Version>.md`, required by the test `scripts/release-notes.test.mjs` for the version in `package.json`) and says that the changelog is in German. The NSIS archive and plugin are also bound by SHA-256, and the release builds reject more inherited variables that change the compiler or the profile.
- Audit: `cargo audit` also fails on advisories of the kind unsound (the one for `glib`, which is in no shipped package, is exempted), a second `npm audit` also checks the development packages from level high, and `scripts/audit-workflow.test.mjs` fails when an exception has lost its reason in `Cargo.lock`. `scripts/vendored-russh.test.mjs` checks `vendor/russh` against `UPSTREAM-SHA256SUMS`. Dependabot groups a week's action updates into one pull request; `.gitignore` covers Apple signing material and the key of a Play service account.
- Docs: `SECURITY.md` names as a limit accepted for now that a known host with a key of another type gets the first-contact prompt (OpenSSH rejects; a comment and the limits guide claimed both behave the same), and describes more precisely when the app signs with an RSA key. `CONTRIBUTING.md` names the two variables that separate a development instance from the real settings and the real socket; the hosts guide names the 60 s of the fingerprint question.

### Fixed

- Unexpected errors: A start that failed after loading the hosts, an unhandled rejected promise or a throw in a callback left the interface hanging without a message. Now the app shows the startup error box or the error strip, each raw text once per run. Where the WebView offers no WebGL2, the terminal does not load the WebGL renderer at all; otherwise its failure on opening would show up as such an error on every start.
- Error strip: Its background was translucent, and the text of the tile header and the terminal showed through in the message. It is now opaque.
- "New session" rejected a name that exists only on tmux's default socket, although the session is created on the app's own socket.
- When a host lost its terminal connection, the app locked an open session of the default socket by name and hit a closed one of the same name on its own socket.
- Edit host: Saving a host with a key file before the key list had arrived silently replaced the saved key with ssh-agent.
- "Add host": A host that was saved while the dialog was closing appeared only after a restart. A failed check left "Running checks" on screen, and a suggestion without `User` was saved under its host name instead of its alias.
- New session: The late answer with the home directory overwrote a folder that had been selected in the tree in the meantime.
- Keyboard: Shortcuts and Escape took effect behind the host key question; Escape closed a dialog even during an IME composition.
- Settings: A switch that was set back while its write was still running stayed at the first value in the file. Disabled buttons lit up on hover.
- Key file: The app now reads only a regular file of up to 64 KiB as a key file. An `IdentityFile` from `~/.ssh/config` that names a device or a very large file used to fill memory or stall the preparation. On Windows this also applies to the path of a named pipe (`\\.\pipe\...`).
- Settings on Unix: `settings.toml` and a missing folder are created for the user only (0600, 0700); before, they were created with the default permissions. This mainly concerns a build from source on Linux.
- Android: The comment of a key generated in the app must not contain control characters; it appears verbatim in the line for `authorized_keys`.

## [0.3.1] - 2026-11-09

Findings of a check of 9 November: on Android the app no longer asks a second time for "Nearby devices" while the dialog is open, and a pending Ctrl or Alt on the key bar no longer changes pasted text; host suggestions from `~/.ssh/config` cut off comments at the end of the line. Plus sturdier downloads in CI, a check of the Play note before the release and an assessment of `rsa` 0.10.0.

### Changed

- CI: The apt step in `rust (ubuntu)` has its own deadline per attempt and up to three attempts; twice it hung for about 25 minutes until the job hit its limit. The Gradle wrapper waits 60 s instead of 10 s when downloading Gradle and retries three times; Gradle itself retries a failed download of a dependency five times starting at 2 s instead of three times starting at 1 s. Twice the Android build had failed on the wrapper's deadline and on answers 429 and 504 behind Maven Central.
- Release: `scripts/store-changelog.test.mjs` requires, for the version in `package.json`, the note `changelogs/<versionCode>.txt` in every language of the store listing, not empty and at most 500 characters; without it Google Play showed "First Android release". `android.yml` warns when a tag uploads to Google Play without it. The release steps in `CONTRIBUTING.md` also start the audit run before the tag.
- Docs: `SECURITY.md` names `rsa` 0.10.0 of 8 November as the first version that fixes RUSTSEC-2023-0071, and why the app does not take it yet: the app and the vendored russh 0.65.1 pin the pre-release, the app requires the feature `sha2`, which 0.10.0 no longer has, and needs the new feature `pkcs1v15` for PKCS#1 v1.5 signatures; russh also pins `ssh-key` 0.7.0-rc.11, which requires `sha2` as well, and `pkcs1` 0.8.0-rc.4, while `rsa` 0.10.0 needs `pkcs1` 0.8.0. The install guide says that macOS does not start the app below 12.4; the limits guide names the system-wide `/etc/ssh/ssh_known_hosts`, which is not read, and broadcast addresses as local network; the bug report template asks for the WebView version on Android. The comments in `src/styles.css` no longer carry references to private work steps, and `src/source-hygiene.test.ts` also checks CSS.

### Fixed

- Android: A Ctrl or Alt pending on the key bar also applied to a paste and turned its first character into a control character, already after the control characters had been removed, for example "m" into an Enter, when the program does not use Bracketed Paste. Now it applies only to the next key.
- Android: If the dialog for "Nearby devices" stayed open longer than 120 s, the next host asked again. Android answers a second request while the dialog is open at once and empty; the app took that as a denial, named it as the cause of the error and no longer reconnected, even after "Allow". Now no further host asks again while the dialog is open: only the connection attempt that opened it waits for it, at most 120 s, and the others then carry on without an answer. A denial that arrives while nobody waits applies without a new dialog.
- Host suggestions from `~/.ssh/config`: A `#` at the start of a word begins a comment up to the end of the line, as in OpenSSH. Before, `Host web # prod` gave three suggestions (`web`, `#`, `prod`) and `HostName h # lab` the name `h # lab`.

## [0.3.0] - 2026-11-07

New minimum versions (macOS 12.4 instead of 11, on Android an Android System WebView 105 or newer), Android 17 as the target with the permission for hosts on the local network, pasted text without control characters and the findings of a check of 7 November: a tile that is closed while it opens no longer tears down the control connection, input goes out in order, and hosts with several addresses connect faster. Plus the license notices from a scan of all components.

### Changed

- macOS: The app needs macOS 12.4 or newer instead of 11; below that, macOS itself refuses the start (`LSMinimumSystemVersion`). The interface uses CSS `:has()` and `:focus-visible` and the attribute `inert`, which the WebKit of macOS 11 does not know: there, focus rings and the session buttons were missing, and dialogs did not block the background. On macOS 11 and 12 an app's WebKit comes only with macOS updates; a newer Safari changes nothing about that. 0.2.7 is therefore the last version for macOS 11. The narrow tile header below 260 px now follows the width that the grid sets instead of a container query, which Safari supports only from version 16 on.
- Android: The app needs Android System WebView 105 or newer (on Android 7 to 9, Chrome serves as the WebView). With an older one it says so at start and offers the Play Store; it keeps running anyway. README, install guide, store text and release text name the requirement, and `SECURITY.md` lists the WebView on systems without updates as a known limit.
- Android: The target is Android 17 (API 37). For such apps Android 17 blocks the local network until the user allows "Nearby devices"; while the permission is missing, the app asks for it before connecting to a host on the local network (private IPv4 and IPv6 addresses, link-local, multicast and broadcast, names under `.local` and names that resolve to such an address; not: loopback, `100.64.0.0/10` (carrier-grade NAT, also Tailscale) and `fd7a:115c:a1e0::/48`). If the permission is denied and the host does not answer, the message names the reason and the way to the settings instead of a timeout; automatic reconnecting then stops. If the host answers despite the denial, for example over a VPN that Android does not block, the app no longer asks for that host until it is closed, and later errors stay as they are. Hosts on the internet need no permission. `PRIVACY.md`, the install guide, the limits guide and the release text name the new permission.
- Licenses: The `licenses` folders of all three packages carry the origin lines from the source of crypto-bigint 0.7.10 (`crypto-bigint-0.7.10-SOURCE-NOTICES.txt`), notices of the Privacy Scaling Explorations Team, the Rust Project Developers and Sam Kumar, plus the BSD header by Dmitry Vyukov from futures-channel 0.3.34 and the fdlibm notice by Sun Microsystems from crypto-primes 0.7.2, whose terms require keeping the notice (`docs/release/license-source-notices-2026-11-06.json`). A scan of all 405 components of the three selections for copyright lines in the source adds to the license folders the W3C license and the W3C notice of the key names in tao, the notices of Oleg Andreev (curve25519-dalek), the Deno authors (tauri, tauri-plugin-fs), the HPCrypt Contributors and Thomas Pornin (polyval), the humantime Developers (der), the Serde Developers (toml), Nikolai Vazquez (cookie) and Tencent and Milo Yip (dtoa), and on Android also those of Siyu Wang (is-wsl) and Eric Kidd (cesu8) (`docs/release/license-source-notices-2026-11-06-scan.json`). The `manifest.json` of the Android license texts names the minimum and target SDK from `app/build.gradle.kts` instead of fixed values. The Windows runtime notice no longer names a fixed MSVC toolset; the release EXE, built with Visual Studio 2026, links the same parts of the Microsoft runtime as before (`docs/release/license-windows-runtime-2026-11-05.md`).
- CI: `packages.yml` keeps the PDB of the Windows build for 90 days as the artifact `windows-symbols`, for checking the linked Microsoft runtime after a tool change. It does not go into the release.
- Docs: `SECURITY.md` assesses the advisories for Jackson 2.15.3, which Tauri's Android library brings along, and lists the warnings of `cargo audit` as of the state of `Cargo.lock`. The release steps in `CONTRIBUTING.md`, the license guide and the Android guide name rebinding `Cargo.lock` and `package-lock.json` after raising the version, and the dry run before every tag.
- Connection: If a host has several addresses, the attempt to the next one starts as soon as one fails or stays without an answer for 250 ms (Happy Eyeballs, RFC 8305); the first one to connect wins. Before, the app tried the addresses one after another, and a silently dropped first address (for example broken IPv6 or a VPN route) used up the whole network budget of 15 s before the next one got its turn.
- macOS: With tmux's `mouse on`, Option+drag selects text, like Shift+drag on Windows; the terminal menu and the settings name Option on the Mac. Option+Left and Right arrow jump by word in text fields again: the block on the browser's Back and Forward now applies only outside macOS. The message about an unreachable ssh-agent names `SSH_AUTH_SOCK` and `ssh-add -l` on macOS and Linux instead of a PowerShell command, and the host form names `~/.ssh` instead of `%USERPROFILE%\.ssh`.

### Fixed

- Terminal: Closing a tile while a command for opening it was still opening its channel on the control connection tore down the control connection of the whole host. The session list, status dots, new sessions and ending sessions then stood still until the repair, and with password sign-in until the password was entered again. Now the app closes the late channel as soon as the host confirms it, and gives up the connection only if no answer comes within two seconds. If a command's deadline runs out while the channel is opening, the behaviour is as before.
- Input: Keystrokes and small pastes go out in order per terminal, each only after the answer to the previous one; what is typed in between follows, collected. Before, two inputs in flight at the same time could overtake each other in the backend, for example an Enter overtaking the last characters before it.
- Notice bar: A typed password or passphrase stays until the connection attempt, even when the focus is already on "Retry" and another host changes its state meanwhile. Before, the field was empty afterwards, and the attempt ran without the secret. Enter in the field tries it like "Retry".
- Session list: If even the query for the tmux version fails, for example without a free command slot at a start with many tiles, the list fails with this reason, and the next one reads again. Before, it showed the app's own sessions until then without binding, status and history, under the reason "tmux version is not a measured …".
- tmux: Attaching by name (servers without a measured version, for example tmux 3.2a on Ubuntu 22.04) runs with `tmux -u`, like the queries. On hosts without a UTF-8 locale for non-interactive SSH commands, tmux otherwise showed every non-ASCII character as `_`, including the agents' frames.

### Security

- Pasting: The app removes the control characters (C0 except TAB, LF and CR, plus DEL and C1) from everything pasted from the clipboard, on every path of the system and the app: Ctrl+V, Ctrl+Shift+V, Shift+Insert, menu and right click, on Android also "Paste" in the system menu. What a keyboard app on Android inserts from its own clipboard arrives as typed input and stays unfiltered. Before, xterm only wrapped a paste in Bracketed Paste; an `ESC [201~` in the text closed the bracket early, and the rest ran as typed input. Such text can come from a web page, from a displayed file or via OSC 52 from another host. Ordinary text stays unchanged.
- `~/.ssh`: If the folder is missing at the first confirmed host key, the app creates it on macOS for the user only (0700), like OpenSSH. Before, it was created with 0755, and other accounts on the computer could read `known_hosts` and with it the hosts.

## [0.2.7] - 2026-11-05

russh 0.65.1, the dependency steps of 5 November (Vite 8, TypeScript 6, Gradle 9 with Android Gradle Plugin 9 and Kotlin 2, `dirs`, `toml` and `sha2`), the next agent key after a refused signature, and host keys ordered by `known_hosts`; plus the findings of a check before the release.

### Added

- CI: After the start, the test install on macOS lists what the app has created under `~/Library` and keeps the list as an artifact; an error while listing does not hold up the release. The first measurement on Apple silicon and Intel confirms `PRIVACY.md`: only the WebView's data under `~/Library/WebKit` and `~/Library/Caches`.

### Changed

- CI: The live tests, which otherwise only ran against a test host, run in the Ubuntu job against an SSH server on the runner itself, with ed25519 and RSA keys generated for it and a tmux socket of their own. All workflows name fixed runner images (`windows-2025`, `macos-26`, `ubuntu-24.04`) instead of `*-latest`; the Rust jobs are called `rust (windows)`, `rust (ubuntu)` and `rust (macos)`.
- CI: Besides the library tests, `vendored.yml` also runs the integration tests of the embedded russh; since 0.65.1 they compile unchanged.
- Icons: `lucide-static` 1.69.0 instead of 1.41.0. The app's 19 icons have the same geometry, and `src/icons.ts` stays the same. The license inventory now compares embedded icons with all SVG files of lucide, also with alias names such as `triangle-alert` that `icon-nodes.json` no longer lists.
- Windows release: Static linking of the VC runtime is set as `build.windows.staticVCRuntime` in `tauri.release.windows.json`. The release script no longer sets the environment variable `STATIC_VCRUNTIME`, which `tauri-build` reports as deprecated, and still rejects an inherited one.
- Rust dependencies: `dirs` 7, `toml` 1 and `sha2` 0.11 instead of 5, 0.8 and 0.10, the same major versions as Tauri and russh. With that, `dirs` 5, `toml` 0.8 together with `toml_edit` 0.20 and the `windows-sys` 0.48 family drop out of the Windows package. `settings.toml` is written identically, character for character, and stays readable for older versions; a broken file names the same place, only with different wording.
- Frontend check tools: TypeScript 6.0, Vitest 5 and jsdom 30 instead of 5.6, 4.1 and 29. The built interface stays the same byte for byte. New is `npm run typecheck`, which also checks the Vite configurations and the scripts under `scripts/` (`tsconfig.node.json`, with `@types/node`); CI runs it. 22 scripts are still exempted there because they lack JSDoc types.
- Frontend build: Vite 8 instead of 6. Vite 8 builds with rolldown instead of Rollup and esbuild; the interface is still built for Safari 14 and Chrome 87, as with Vite 6, and keeps its license notices (the xterm headers in the JS, the xterm notice in the CSS); `npm run build` then checks that they are in the bundle. The check tools require Node.js 24.15 or newer, but not 25 (`engines` in `package.json`). Instead of the esbuild helpers, the interface contains Babel helpers for private class members, whose MIT texts `THIRD_PARTY_LICENSES.md` now carries, plus the text of rolldown.
- Android build: Gradle 9.6, Android Gradle Plugin 9.3 and Kotlin 2.2 instead of 8.14, 8.11 and 1.9, following the template of the Tauri CLI 2.12.4; plus webkit 1.18, appcompat 1.8, activity 1.13, material 1.14 and lifecycle 2.11. The target SDK stays 36. New: locks bind the versions of the Gradle plugins, and `verification-metadata.xml` binds the checksums of all artifacts that Gradle downloads; CI also runs Clippy for the Android target. The license texts in the APK list the new libraries and the BSD text of ThreeTen-Backport, from which `kotlin.time` of the Kotlin standard library comes. The license derivation now picks a library's archive like Gradle, through the Android runtime variant of the module metadata, instead of taking the first file in the Gradle cache.
- Host keys: Like OpenSSH, the app prefers during negotiation the key types under which a host is already in `known_hosts`. A host that is listed there only with its ECDSA or RSA key connects with it without a prompt, even when it also has an ed25519 key. Before, the app negotiated ed25519 and asked. `ssh-rsa` with SHA-1 remains the last fallback. If the known key has changed, the app rejects it as a changed key like OpenSSH, instead of negotiating another type and asking.

### Fixed

- ssh-agent: If the agent refuses the signature for a key, for example after a declined confirmation (`ssh-add -c`) or with a security key that was not touched, the app tries the agent's next key, like OpenSSH. Before, the sign-in stopped at the first one. Only when none fits does it report a signature error and stop trying to restore the connection by itself. This also applies when the server ends the session after the refusal (for example after `MaxAuthTries`); the app then does not report "Host not reachable".

### Security

- SSH: russh 0.65.1 instead of 0.65.0, with the same four local changes (`vendor/russh/AGENTBRIDGE-PATCH.md`). It fixes the two low-rated vulnerabilities GHSA-9264-jvgf-6w2f and GHSA-736f-c93q-9fwx reported on 3 November, which did not affect the app; the audit workflow no longer lists any advisory as accepted. In addition, russh accepts ECDSA signatures from servers that pad the values with zeros (for example Huawei VRP), like OpenSSH.

## [0.2.6] - 2026-11-03

Result of a code review: the SSH connection turns off Nagle's algorithm, two small bugs in the interface are fixed, the docs on clipboard, privacy and contributing are corrected, and CI also checks the embedded russh.

### Added

- CI: The workflow `vendored.yml` runs the library tests of the embedded russh, on every change to `vendor/russh/`, `Cargo.lock`, `Cargo.toml`, `src-tauri/Cargo.toml` or `rust-toolchain.toml`, and on demand. Before, they ran in no CI. A script test checks every place that names the Rust version against `rust-toolchain.toml`, also the pinned commits of `dtolnay/rust-toolchain`; another one checks the workflow's features against the russh line in `src-tauri/Cargo.toml`.
- Contributing: a pull request template with the rules from `CONTRIBUTING.md`. `CONTRIBUTING.md` says that the Rust checks, the frontend tests and the build also run on Linux and what they need there, and sums up in English what a pull request with a changed dependency needs for the license check.

### Changed

- README and guides: The README is a short introduction with new pictures; the details are in English guides under `docs/guide/`. `scripts/readme-images/render.mjs` renders all pictures from the real interface with sample data, also the phone pictures of the store listing. `SECURITY.md`, `CONTRIBUTING.md` and the bug template name Android and the current release process. Below the download table it says that there are no packages for Linux desktops and iOS.
- Privacy policy (`PRIVACY.md`): names all storage locations on Windows and macOS, also `known_hosts` in `~/.ssh` and the WebView's data, and how to delete them. Added are the WebView2 bootstrapper, which the setup EXE and the MSI download when WebView2 is missing, and the system WebView with its own data practices. The guide on stored data (`docs/guide/data.md`) also says that the app reads tmux's default socket on the hosts and attaches as one more client when opening such a session.
- Clipboard: The limits guide and `SECURITY.md` now say correctly that `set-clipboard` from your own `~/.tmux.conf` decides whether programs write to the local clipboard via OSC 52, also on the app's socket: with the default `external` they do not, as long as tmux's `allow-passthrough` is off (from tmux 3.3; older versions always pass such sequences through), with `on` they do. Before, the docs said such copies were always discarded. `SECURITY.md` lists this as an accepted risk with a remedy; the app's behaviour stays the same.
- `known_hosts`: The limits guide says that the app appends a host key confirmed on first contact with the host name in clear text, also with `HashKnownHosts yes`, and that `ssh-keygen -H` hashes the file afterwards.

### Fixed

- An error banner stays until you close it, even when a neutral notice covers it, for example the notice at the tile limit: when the notice closes after 6 s, on the next press in a tile or with "Dismiss", the error is there again. Before, it disappeared with the notice.
- If the system clock is set back while a status query is running, for example by a time sync, the next query of that host still comes after at most 2 s. Before, it additionally waited by the amount of the change, and status dots, waiting lane and window title stood still for that long.
- SSH: The app turns off Nagle's algorithm on every connection (`TCP_NODELAY`), like OpenSSH for interactive sessions. Keystrokes and other small packets no longer wait for the acknowledgement of the previous packet, which slowed things down above all on high-latency connections.

### Security

- russh 0.65.0: Two low-rated advisories published on 3 November do not affect the app. GHSA-9264-jvgf-6w2f only hits clients that use the callback `kex_done`, which the app does not implement; GHSA-736f-c93q-9fwx hits russh's SSH agent server, which the app never runs. `SECURITY.md` gives the reasons, the audit workflow lists both as accepted, and the next update to russh 0.65.1 fixes them.

## [0.2.5] - 2026-10-31

Security release: russh 0.65.0 fixes three vulnerabilities in the SSH client that affect 0.2.4 and earlier (see Security). Plus Tauri 2.12, NSIS 3.13 for the Windows installer and a hardened CI.

### Added

- Licenses: `npm run licenses:status` lists all deviations of the three license selections at once, split into own sources and third-party code; `licenses:rebind-own` rebinds changed, new and deleted own sources, `licenses:check` checks all three platforms, `licenses:derive` derives macOS and Android. The new CI job `licenses` fails as soon as a pull request changes third-party code without updating its licenses, and otherwise checks all three platforms; before, this only showed up in the release dry run. `docs/lizenzen-pflegen.md` describes the process.

### Changed

- Dependencies: Tauri 2.12 (`tauri` 2.12.5, wry 0.57.1, tao 0.37.2, `@tauri-apps/api` 2.12.4, `plugin-dialog` 2.8.4, `plugin-opener` 2.7.2) and all semver-compatible Rust crates (`cargo update`, among them tokio 1.54.1). The license selections for Windows, macOS and Android have moved to the new versions; every changed, new or dropped license file is documented in `docs/release/license-rust-update-2026-10-29.json` and `docs/release/license-frontend-tauri-2.12-2026-10-29.json`. New is `scripts/release-license-update-cargo.mjs`, which carries the Windows selection over to a changed `Cargo.lock`; the macOS derivation now also runs on Windows.
- Installer: The release builds for Windows and macOS run with the Tauri CLI 2.12.4. It builds the setup EXE with NSIS 3.13 instead of 3.11, the MSI still with WiX 3.14.1; `nsis_tauri_utils` 0.5.3 stays. Plugins, wizard image and the WiX UI parts are the pinned originals as before (checked byte for byte on the newly built installers), the NSIS license texts only carry a new copyright year, and the bundled NSIS source archive is now `v313` (`docs/release/windows-installer-nsis-3.13-2026-10-30.md`).
- CI: `ci.yml`, `packages.yml` and `audit.yml` now run on a push only on `main`; a branch runs through its pull request. Before, every commit of a pull request ran twice, which tied up the macOS runners (waits of up to 111 minutes, aborted install tests). A new commit in the same pull request cancels the CI run of the previous one.

### Security

- SSH: russh 0.65.0 instead of 0.63.2, with the four local changes (`vendor/russh/AGENTBRIDGE-PATCH.md`). It fixes three vulnerabilities that hit the SSH client of 0.2.4 and earlier: GHSA-3hm4-p7h4-rvwp (high: a host key with nested certificates overflows the stack, even before the host key is checked; also an attacker on the network), GHSA-4p9f-7p9m-5vfg (repeated `EXT_INFO` messages make memory grow without limit) and GHSA-fw5c-8223-6h42 (a maximum packet size of 0 makes writing to a channel hang). A server could use them to crash or stall the app, but not to read or change any data.
- Audit: Neither `cargo audit` nor Dependabot sees the embedded russh, so these advisories went unnoticed for five days. The audit workflow now checks embedded crates separately against the GitHub Advisory Database and the advisories of the upstream repository (`scripts/check-vendored-advisories.mjs`), weekly and on every change under `vendor/`.
- Vite 6.4.5 (GHSA-8g5g-mxqh-grgj: `server.fs.deny` could be bypassed with query parameters, only in the development server). The built app is byte for byte the same as with 6.4.4 (`docs/release/license-frontend-vite-6.4.5-2026-10-29.json`).
- Android build: The Gradle distribution is bound to the official checksum by `distributionSha256Sum`, and before every build `android.yml` checks that `gradle-wrapper.jar` is a jar published by Gradle (`gradle/actions/wrapper-validation`).
- Repository: Only an admin may create, move or delete tags `v*` (ruleset "Release tags v*"). So no workflow and no token without admin rights can reach the Android signing key through a tag of its own.

## [0.2.4] - 2026-10-29

First release with Android (APK on the release, App Bundle for Google Play) and with the fixes from the review of 26 October.

### Added

- Android: aidevbridge runs on phones and tablets from Android 7.0 (spec `docs/specs/2026-10-27-android-design.md`). Up to 720 px width the app shows a compact view: at the top a bar with "Sessions" and the focused session, below it exactly one terminal; the sidebar is a drawer above it, and the back gesture closes it. Under the grid there is a key bar with Esc, Tab, Ctrl, Alt, arrows, Home/End, PgUp/PgDn and `| ~ / -`; Ctrl and Alt apply to the next key, also from the on-screen keyboard. Swiping scrolls the terminal and coasts on after a quick release; with tmux with `mouse on` it goes to tmux as the mouse wheel. Instead of ssh-agent, the sign-in menu offers "Generate new key..." (ed25519 in the app, with the line for `authorized_keys` to copy) and with "Choose file..." takes a private key file into the app. Hosts, keys and `known_hosts` live in the app's private storage and go into no Android backup. The desktop does not change.
- CI: The workflow `android.yml` builds an unsigned preview APK on every push to `main` and every pull request. A tag `v*` builds the App Bundle and APK for arm64, armv7 and x86_64, signs them in a separate job, the only one that gets the key from the environment `android-release`, attaches `aidevbridge-<version>-android.apk` with build provenance to the release and writes an "Android" section into its text; with the secret `PLAY_SERVICE_ACCOUNT_JSON` it uploads the App Bundle to Google Play. Store texts and graphics are under `fastlane/metadata/android/`, the privacy policy in `PRIVACY.md`, the guide for publishing in `docs/android-veroeffentlichung.md`.
- Licenses: The Android app ships the license texts of its third-party software as `assets/licenses/`, from the new selection `docs/release/license-selection.android-universal.json` (`scripts/release-license-select-android.mjs`): the Rust crates and the Rust standard library of the three Android targets, the linked-in parts of the NDK (libunwind, compiler-rt, Bionic start objects) and every Java and Kotlin library of the Gradle lock file together with the NOTICE files of Jackson, Kotlin and kotlinx. cssparser, selectors and dtoa-short are under MPL-2.0 and are part of the app on Android; their entry names the unchanged source. The release run of `android.yml` checks every file in the APK and the App Bundle. `THIRD_PARTY_LICENSES.md` describes the Android set next to those for Windows and macOS.

- CI: The workflow `audit.yml` checks `Cargo.lock` and `package-lock.json` for known security advisories weekly, on every change to a lockfile and on demand. RUSTSEC-2023-0071 (`rsa`) is exempted with a reason, see `SECURITY.md`.
- Releases: The files that a tag's run attaches to the release carry a build provenance from GitHub. `gh attestation verify <file> --repo ITBrain258/aidevbridge --signer-workflow ITBrain258/aidevbridge/.github/workflows/packages.yml --source-ref refs/tags/v<Version>` checks it together with workflow and tag (GitHub CLI 2.68 or newer); the Android APK is attested by `android.yml`, so that workflow goes into `--signer-workflow` there. On the push of a tag, the provenance names the built commit, even if the tag is moved during the run. Earlier releases have none.

### Changed

- Android: The native library goes into the app without a symbol table (12.9 instead of 19.8 MB for arm64, the APK is about a third smaller); the symbol table is in the App Bundle, so that Google Play shows crashes in the Rust part with function names. Before, the release app also kept the symbols, because `keepDebugSymbols` from the Tauri template applied to all build types.
- Terminal: The scrollbar on the right of the terminal is gone, on the desktop as on Android. Scrolling works with the mouse wheel, by swiping or in tmux; every terminal gains the 14 px of the bar, almost two columns at font size 13.
- CI: The workflow `packages.yml` replaces `macos.yml` and on a tag `v*` builds all installers: MSI, setup EXE and ZIP with `npm run build:windows` on Windows and the DMG on macOS. Every package is installed on a fresh runner and started until the window appears; then the workflow attaches them all to the tag's release and writes one section each for Windows and macOS into its text (`scripts/release-notes.mjs`). A manual run with an existing tag attaches what its release still lacks.
- CI: All actions are pinned by commit, Dependabot keeps them current, except `dtolnay/rust-toolchain`, which is raised by hand, and checkouts keep no credentials. Publishing no longer replaces any file: if a platform lacks part of its files and a file already attached differs from the new build or has no digest, the run stops before it attaches anything. If a platform already has all files with exactly the bytes of the run, it writes its section in the release text once more, even when there is nothing left to upload; so its hashes are not missing when an earlier attempt broke off after uploading. A manual run that names a tag waits for that tag's run, and the other way round.
- Adding, changing and removing hosts and saving the interface settings no longer write `settings.toml` on the main thread: the window does not freeze while the file is written to disk. The saves of one window still run one after another.
- `SECURITY.md` lists known limits and accepted risks in one place, each with a reason and a way to a solution: the SHA-1 fallback for servers that offer only `ssh-rsa`, the missing re-check of the host key on rekey, RUSTSEC-2023-0071, the russh server code, the unsigned packages and several windows at once. It also describes the macOS delivery.

### Fixed

- A terminal also opens when another session is just being created or ending on the same tmux server, for example with "New session" twice in quick succession. Before, opening failed with "attach identity changed"; now the confirmation after attaching reads again, at most four times. If the chosen session itself changes, it still fails at once.
- Status query: The app reads tmux's default socket alongside its own socket instead of after it, and the next query starts 2 s after the start of the previous one instead of 2 s after its end, but at the earliest 0.5 s after that end. With four tiles printing at full speed, the sidebar again shows a waiting agent within 4 s (measured at most 3.3 s instead of up to 5.0 s).
- Keystrokes between the click on a session and attaching are no longer lost, nor are the terminal's answers to tmux's queries: the tile buffers them and sends them in the same order after attaching. If opening fails, if the tile is closed or locked before that, or if the connection drops, it discards the buffer. Pasting still works only in the attached tile: before that, it does not know whether the program uses Bracketed Paste, and multi-line text would run line by line.
- An error in one part of the interface no longer stops the others. If listening for terminal events fails, the tile reports an opening error and frees its slot among its host's openings instead of waiting silently.
- Messages insert each value exactly once: a host name or display name such as `a{message}` appears verbatim in the message instead of being replaced a second time.
- A host name that can never be one is rejected with a clear message before connecting and before saving: empty, with spaces, control characters or one of the characters `, * ? ! [ ] | @ # / \`, for example `user@host`. So `~/.ssh/known_hosts` gets no line that OpenSSH reads as a pattern. IPv6 addresses with a zone, `_` and international names still work.
- If the ssh-agent refuses a signature (declined confirmation with `ssh-add -c`, FIDO key not touched), the app reports "Secure signing failed" instead of "Host not reachable" and no longer retries automatically.
- If, after ending a session, the app cannot check whether it really ended, it says so and asks you to reload the session list, instead of showing the session as ended. The message names the cause and the request exactly once each.
- The suggestions from `~/.ssh/config` at first start read the file like OpenSSH: `Match` blocks, `Keyword=Value`, values in quotes (for example an `IdentityFile` path with spaces) and several patterns in one `Host` line. The first value applies; if it is unusable, the field stays empty.
- `settings.toml` is written durably, through a temporary file of its own that is flushed to disk before the rename. Every change reads the file again and applies only itself; if another window of the app wrote in between, it repeats itself on the new content and reports the conflict after three attempts without writing. Hosts of another window are no longer lost this way. The next start removes temporary files of an aborted save that are older than ten minutes.

### Security

- A start folder with `#` (for example `C#Project`) now starts a new session exactly there. tmux evaluated `#` in the start folder as a format: such folders silently started in `$HOME`, and a folder named `#(command)` ran the command on the host.
- Dependencies in the SSH path updated: crypto-bigint 0.7.10, ctutils 0.4.6 and tokio 1.53.3 fix RUSTSEC-2026-0387, RUSTSEC-2026-0385 and RUSTSEC-2026-0386. Licenses and license texts stay the same (`docs/release/license-rust-crypto-tokio-2026-10-26.json`).
- The WebView now has only the permissions the frontend uses (events, window title, attention, file picker) instead of `core:default`. The Content Security Policy no longer allows `blob:` workers and `data:` fonts and sets `base-uri`, `form-action` and `object-src` to `'none'`.

## [0.2.3] - 2026-10-25

Nothing changes in the app itself; new is the delivery for macOS.

### Added

- macOS: a disk image for macOS 11 and newer, a universal binary for Apple silicon and Intel, for now only ad-hoc signed. `npm run build:macos` builds it and checks architectures, linked system libraries, bundle contents, signature and DMG contents; the license texts are in the app under `Contents/Resources/licenses`. On macOS 15 the app asks once for access to the local network when it reaches a host there. Signing with a Developer ID and notarization turn on as soon as the Apple secrets are in the repository.
- CI: The workflow `macos.yml` builds a preview DMG on every push and pull request, installs it on an Apple silicon and an Intel runner and starts the app until its window appears. A tag `v*` builds the release DMG and attaches it together with `.sha256` to the tag's release; if there is no release, it creates one. The Rust checks also run on macOS.
- A license selection of its own for macOS (`docs/release/license-selection.macos-universal.json`), derived from the Windows selection; `release-licenses.mjs` and `release-license-rebind.mjs` know the profiles `windows-x64` and `macos-universal`.

## [0.2.2] - 2026-10-25

### Added

- Sessions on tmux's default socket, that is those from a plain `tmux` or `tmux new`: they are listed under each host below the app's own as the group "tmux sessions" and carry the mark "tmux" in the tile header, waiting lane and quick open. Opening attaches the app as one more client, through the same checked guard as for its own sessions and with `attach-session -E`, so that `SSH_AUTH_SOCK`, `DISPLAY` and the other names from `update-environment` of the session stay. The app sets no option, no hook and no environment there and ends no session; there is no "End session…" for them. Servers with tmux 3.3a and 3.6 are supported; for another one the sidebar names the version. Sessions of a session group (`tmux new -t`) are listed but cannot be opened. New sessions of the default socket appear after the next status query, at most every 10 s per host.
- Switch "Show tmux sessions" in the host dialog, on by default, also for existing hosts (`show_default_socket` in `settings.toml`). When it is off, the app does not read that host's default socket at all.
- If another client is already attached to a session of the default socket, a neutral notice on opening says once per run that tmux now sizes the window to the tile.
- Saved tiles of sessions on the default socket come back after a restart as soon as their host's list is there. 0.2.1 discards such tiles when reading.

### Changed

- List and status query read both sockets separately: an error on the default socket leaves the app's own sessions current, and only its status goes stale.
- The confirmation after attaching now strictly checks only the row of the app's own client. Another client on the same server, for example in control mode or on a console without `/dev/pts/N`, no longer makes opening fail.

## [0.2.1] - 2026-10-25

### Changed

- Agent status measured against the current agent versions: Claude Code 2.1.309, Codex 0.163.0 and 0.164.0 (Grok not measured again). There is no fixed version list: every version counts as long as its output has the measured form; another form still gives unknown.
- Claude Code: The wait reason "goal proposal" (new in 2.1.309, an approval there) gives waiting instead of unknown.
- Codex: The app reads the `tui` keys from `/etc/codex/config.toml` and `$CODEX_HOME/config.toml`, only while Codex runs and only these keys. With `tui.animations` or `tui.effects.progress` off, only waiting still counts, otherwise unknown; with title items of your own (`tui.terminal_title`), unknown. Before, a working Codex with such settings showed idle. A title with "Action Required" or the microphone sign "●" in front never gives idle.
- Title source: A pane's agent is identified by the program file (`/proc/<pid>/exe`) instead of the process name, which a program can set itself; a script named `codex` is not Codex. Titles over 1024 bytes and paths over 4096 bytes are not read. agy, which replaces itself at start and keeps running from `agy.<digits>.old`, still counts as agy.

### Fixed

- After losing its channel, a tile no longer silently attaches to a new session of the same name: if the session was ended and created again under the same name, the tile shows "This session has ended on the host" without Reconnect. Before, the probe after the loss read the list again, and the tile then showed the other session (found in the M1 gate).
- After a restart, the restored tile of an ended session shows only the lock strip with "This session has ended on the host", without the banner "Couldn't open …" next to it. The session list now reports a dead pane as ended, like the status query; before, it reported unknown, and reloading the list reset an already ended status until the next query (found in the M1 gate).
- At a start with saved tiles of several hosts, the tiles of the host that connected first no longer change size when another one joins; Codex lost its history that way. The app now creates the tiles only when every host it connects itself has its list or its attempt has ended, after at most 5 s, and then all at once. If the user opens a session before that, the tiles already listed come at once, ahead of the user's choice. A host that comes later queues its tiles as before.
- A large paste no longer freezes the interface for seconds. Input over 64 KiB goes out in parts, in order per terminal; what is typed meanwhile queues up behind it, and if a part fails, the rest is dropped with a message. Before, the page stood still for about 6 s at 8 MB, and with it input, resizing and closing of all other terminals; now it is about 2.6 s, which the paste itself needs.
- In a tile below 260 px width the title stays readable: the host gives way, the status pill shows only its dot (the word is in the tooltip and for screen readers), and the size chip only the size in warning colour.
- The neutral notice at a limit closes by itself after 6 s and on the next press in a tile; with nine tiles it otherwise covered the headers of the first two. Error messages stay until you close them.
- A locked tile that gets a fresh terminal after its host reconnects measures it without the lock strip and no longer needs a second `resize_terminal`.
- A tap by touch or pen on a session of another host in the sidebar is no longer lost; the highlight now holds still until its click, as with the mouse.
- A saved window below the minimum size of 1100 x 600, for example saved at 100 % and started at 150 %, is raised to it at start.

## [0.2.0] - 2026-10-22

First public version, now under the name aidevbridge.

### Added

- Dynamic grid: up to nine terminals that arrange themselves by their number, at most eight per host. At most four terminals per host open at the same time; the others wait and show "Opening…". Maximizing only hides the other tiles: their terminals stay connected, restoring reopens only tiles whose terminal no longer has a live channel (for example after the host reconnected), and maximizing or restoring lifts no lock. A click on a session adds a tile or shows the existing one, which lights up briefly; Ctrl+click and Ctrl+Enter in quick open replace the focused one. Dragging a tile header swaps two tiles, dragging the gap resizes them (double-click resets); Ctrl+Shift+PageUp/PageDown and the terminal menu move the focused tile. At a limit a notice appears; nothing is closed. A click that would add a tile checks the limits before it connects a disconnected host; Ctrl+click connects first and shows the notice afterwards if needed.
- Waiting lane at the top of the sidebar: waiting sessions, oldest first, with wait time and reason; open sessions show their tile number in the list and the lane. Ctrl+Shift+A follows the order of the lane. Ctrl+Shift+E still jumps to the first host row; the lane is reached by keyboard with Up arrow or Home.
- Tiles below 80 x 20 show "narrow". A full channel limit says "{host} has no free terminal channel right now. Close a terminal and try again." (raw text behind "Copy details"); if no terminal channel happens to be free right now, opening first waits up to 2 s, for example until the old channel is closed when replacing at the limit. If the very first opening of a new tile fails on this, the tile goes away again; every other tile stays with its lock strip.
- The live region names the tile with "Terminal {index}: {session}" on every session choice, on Ctrl+Shift+1-9 and Ctrl+Shift+Up/Down, when the focus moves to another tile by a click on the tile header, and when it moves to the neighbouring tile after closing; a swap or move says "{session} moved to position {index}".
- Terminal in the settings: "Copy on select" (off), "Use Ctrl+C and Ctrl+V" (on) and "Right click" with "Menu" (terminal menu with Copy, Paste, Select all and Find…) or "Copy/Paste" (copies with a selection, pastes otherwise). Every copy briefly shows "Copied" in the tile header.
- Links: Ctrl+click opens http and https links in the default browser, also OSC 8 links; a click without Ctrl does nothing.
- Search bar in the tile with a match counter, previous and next match and match case; Enter and Shift+Enter jump, Esc closes.
- One font size for all terminals, 10 to 20 px (default 13): Ctrl+mouse wheel over a terminal, Ctrl+= / Ctrl+- / Ctrl+0 or in the settings under Terminal.
- History on attach: opening and reattaching show up to 5000 lines of the tmux pane's history (tmux 3.3a, 3.4 and 3.6; not during a full-screen program).
- Self-healing for hosts with a key file or ssh-agent: a broken control connection is repaired, a lost terminal connection (standby, network change, VPN) is rebuilt, with up to five attempts after 2, 5, 15, 30 and 60 s. A waiting attempt starts at once on window focus, a reconnect also when the network comes back; then the tiles reattach with history. Host key and sign-in errors end the series; password and passphrase hosts stay manual. Meanwhile only a calm line is shown under the host row ("Reconnecting live updates…" or "Reconnecting…"); the tiles of a reconnecting host show "Reconnecting…". A tile whose channel alone broke reattaches by itself up to three times.
- Workspace: tiles, connected and expanded hosts, the sidebar width and the recent directories per host survive restarts. At start, key and agent hosts reconnect (at most three at a time) and fill their tiles; password hosts stay offline. Can be turned off in the settings under General. A click on a session of a disconnected host connects it and opens the session.
- Quick open (Ctrl+Shift+P): sessions (waiting ones first), hosts and actions with a filter. Ctrl+Shift+N creates the session on the host of the focused or last focused tile, otherwise on the active or only connected host, otherwise through quick open. Ctrl+, opens the settings.
- New session: name suggestion from the chosen folder (at most 40 characters, on a collision `-2`, `-3` ...), "Recent" list with the last five folders per host; the focus starts in the name field.
- Hosts have an optional display name. If only it changes, the connection and the tiles stay; changed connection details are saved first, then the host reconnects once and keeps its tiles.
- Sidebar: A collapsed host shows waiting sessions as "N waiting", "Reload sessions" is a button in the host bar, and the width can be dragged between 208 and 480 px (double-click: 240 px); the tiles follow the drag, and the terminals adjust once on release.
- Accessibility: dialogs carry their heading as their name, invalid fields are marked, Windows contrast themes show focus (solid) and selection (dashed) in the system colour. Button tooltips name their shortcut from the active key map.
- Session list with numeric tmux identity on tmux 3.0, 3.3a, 3.4 and 3.6 (of 3.6 only the measured output `tmux 3.6`, Ubuntu 26.04.1 with the package `tmux 3.6a-2ubuntu0.1`); ending and status are bound to it. On 3.3a, 3.4 and 3.6, opening confirms the attached tmux client and the pane before the terminal accepts input; 3.0 and other versions open by name.
- Agent status for Claude Code: about every 2 s, an overlay with five short commands per host (independent of the number of sessions; an unknown Claude row affects only its session) combines the tmux inventory (unknown/ended) with a read-only `claude agents --json` (busy/waiting/idle), bound to the pane process or its direct child. Nothing is installed or written on the host; for Codex and Grok see the next point, agy, OpenCode and Gemini CLI show unknown. Shown as a coloured pill with its own shape in the session row and the tile header (Waiting, Busy, Idle, Ended, Unknown), reason in the tooltip; the session row's channel word then moves into the row's tooltip. After a failed query, a disturbed control connection or a reconnect, the pill shows "As of hh:mm" instead of the last value.
- Agent status for Codex and Grok from the terminal title that tmux keeps per pane: one additional read-only command per poll and list fetch reads the title of the active panes and the program names under the pane shell from `/proc` (no command lines). The title counts only while the agent runs there, and only in the measured forms (Codex 0.154.0, Grok 1.0.30; Grok's approval title `⚠ Action Required` from the measurement with 1.0.13 gives waiting); every other form gives unknown. A bound Claude row takes precedence. agy and OpenCode show no status in the title and stay unknown; Gemini CLI is not measured.
- Attention: number of waiting sessions in the window title, a single taskbar flash when the window is not focused, Ctrl+Shift+A jumps to the next waiting session. Hosts without a current status do not count.
- Separate SSH connections for control commands and terminals, bound to the same host key. A pure control failure keeps usable terminals and the last session list.
- Visible list freshness: failed loading and stale lists show errors and, where applicable, the last successful fetch; never loaded and confirmed empty stay distinguishable.
- **Restore updates** in the sidebar replaces only the control connection, with a fresh sign-in; key and agent hosts first repair it themselves (up to five attempts). Password or passphrase are entered again when needed; no stored credential cache is used for that.
- Settings with navigation on the left and content in cards, sections General, Appearance, Terminal, Shortcuts and About; arrow keys, Home and End switch the section. Shortcuts lists all app shortcuts from the current key map, each key as its own chip; custom shortcuts are prepared but cannot be assigned yet. About shows version, commit, license and the path of the settings file, "Copy version info" copies `aidevbridge <Version> (<Commit>)`.
- Windows delivery run `npm run build:windows`: from a clean, committed checkout with pinned tools it builds MSI, NSIS and ZIP from a native build, adds the selected license texts and the source archives of the installer tools offline and checks the ZIP contents and the manifest; `node scripts/release-windows-artifacts.mjs verify` re-checks a run. Unsigned, without installation and publishing.

### Changed

- New name aidevbridge: window title, program `aidevbridge.exe`, packages `aidevbridge-<Version>-windows-x64.*` and the identifier `io.github.itbrain258.aidevbridge` instead of `dev.agentbridge.app`. The settings now live in the identifier's folder, `%APPDATA%\io.github.itbrain258.aidevbridge\settings.toml`, next to the window position; the NSIS uninstaller removes both when you choose to delete the app data. For the switch see Upgrade. The tmux socket on the hosts is still called `agentbridge`, and running sessions stay visible.
- The switches of the debug build and the live tests read `AIDEVBRIDGE_*` instead of `AGENTBRIDGE_*`. New is `AIDEVBRIDGE_LEGACY_SETTINGS_DIR`: only with it does a test instance with `AIDEVBRIDGE_SETTINGS_DIR` take over settings from an old test folder.
- Toolbar with the 1/2/4 switch and Ctrl+Shift+G removed. Ctrl+Shift+1-9 focus the tile at that position, Ctrl+Shift+Up/Down the previous or next tile. "Reconnect" reattaches the tile at its position and mounts the fresh terminal at its final size right away.
- A click on a session ends the maximizing of another tile instead of replacing its session; Ctrl+Shift+1-9 and Ctrl+Shift+Up/Down end it too.
- settings.toml: `[workspace]` saves up to nine tiles and `tiles_version = 2`; `layout` is written as derived, so that 0.1.2 shows the first four.
- Shortcut rule: app shortcuts use Ctrl+Shift. Exceptions are Ctrl+C with a selection and Ctrl+V (can be turned off in the settings under Terminal) as well as Ctrl+, and Ctrl+= / Ctrl+- / Ctrl+0, for which xterm produces no terminal input.
- Window at least 1100x600 instead of 1100x700, so that it fits at 150 % scaling.
- Status query: a host's next poll starts at the earliest 2 s after the end of the previous one and pauses while the session list loads; optional reads start only with enough time left. The session list reloads only after a repair of the control connection, not on every state change.
- `settings.toml` has new fields under `[ui]` and the section `[workspace]`; the file version stays 1. Older builds still read the file but drop the new fields on the next save.
- The app appends its tmux option `terminal-overrides` to the default list instead of replacing it; it still sets neither `mouse` nor `set-clipboard`.
- No tmux status line in the tiles any more: the same tmux call that attaches a terminal first sets `set -g status off` on the socket `agentbridge`. Session name, host and status are in the tile header, and every tile gains a row. This applies to every session of the socket without a `status` setting of its own, also for a client that attaches by hand.
- If tmux is missing on the host or too old, the preflight message names the way through the package manager. The app still installs nothing on the host.
- Setting up the connection pair reads and decodes a file key once and prepares both RSA sign-ins before the first TCP connect. The whole pair shares the four-minute deadline; each connection has 15 seconds for the network setup and one minute for authentication. An SSH agent that requires confirmation can ask for two approvals.
- `russh` is pinned to exactly 0.63.2, with local patches for closing SSH channels, an observer for the channel end and a manual receive window for terminal channels; crypto code and production features stay unchanged. Origin, scope and license are in [vendor/russh/AGENTBRIDGE-PATCH.md](vendor/russh/AGENTBRIDGE-PATCH.md).
- Targeted dependency patches for Vitest, Nano ID, chacha20, event-listener and wnaf.
- Colour choice instead of two fixed themes: 7 accents (Turquoise, Blue, Violet, Pink, Red, Orange, Green) on 2 dark base tones (Graphite, Slate), so 14 variants, under Appearance. The previous values `turquoise` and `slate` in `settings.toml` stay valid and are still written that way, so that older builds read them; an unknown value falls back to Turquoise with a notice. "Connecting" uses fixed neutral colours so that a green accent does not look connected, and danger buttons carry a warning icon so that they stay distinguishable with a red accent.
- Building from source requires Node.js 24 or newer.

### Fixed

- If the connection ends during sign-in, for example because the server disconnects after too many attempts or the network drops, the app reports a connection error instead of "The server does not offer this authentication method".
- Ctrl+Shift+B (hide the sidebar) shrank the terminals to two columns.
- When a terminal is disposed of, its WebGL context is released.
- The first click on a session or host row of a host whose host bar is currently hidden is no longer lost: the bar appears only after the click. A double-click takes effect only once.
- Copy and paste on Windows as in Windows Terminal: Ctrl+C copies a selection (without a selection ^C still goes to the program), Ctrl+V, Ctrl+Shift+V and Shift+Insert paste natively without asking for permission; Ctrl+Shift+C and Ctrl+Insert copy. On hosts with `set -g mouse on`, dragging selects in tmux, and the copy arrives in the Windows clipboard via OSC 52; Shift+drag selects locally. Before, Ctrl+C interrupted the agent, Ctrl+V arrived as ^V, on such hosts only Shift+drag selected, and copy or paste errors appeared as "Could not open this terminal …".
- No more false connection message in the host row while the terminal runs: only a lost transport counts as a failure of the control connection. Before, a slow or failed status query made the control connection suspect ("Session updates need attention") and, after three failures in a row, unusable ("Control connection interrupted"), although the terminal kept running over the second connection. If the source of a status fails, it no longer jumps to Unknown but stays as "As of hh:mm"; if Waiting returns afterwards, the taskbar does not flash again.
- A tile whose channel broke while the window was minimized no longer stays at "Not attached" but reattaches by itself after the window is restored.
- F5, Ctrl+R and other browser keys no longer reload the app; outside text fields and the terminal no browser menu appears any more. In the terminal these keys still go to the program; browser media keys have no effect anywhere.
- In text fields, Ctrl+Shift+Left/Right, Home, End and Z as well as Ctrl+Shift+V stay with the field; an Esc that closes a field or the search no longer ends a maximized tile.
- The empty grid names only shortcuts that work.
- Messages say what happened and what to do. Raw backend texts are behind "Copy diagnostics" or "Copy details", unless they themselves are the hint what to do.
- A long host list in the sidebar scrolls instead of being cut off; buttons in the host bar keep the focus on redraw.
- At start the window no longer flashes white.
- Remote commands and terminal attach each have a full 15-second deadline across channel setup, requests and replies. Follow-up checks share the same command deadline; channel cleanup does not delay the return.
- Cancelled or superseded terminal opens and late terminal events cannot take over or lock a newer tile; an attach timeout ends no other usable terminals.
- Unconfirmed create/kill outcomes after a possible send are reported as unclear and not repeated automatically. The message asks you to reload the session list; a timeout is not a remote rollback.
- Local RSA file keys are prepared before the connection is set up and sign with random blinding; errors of the randomness source abort the sign-in without an unblinded fallback.
- Encrypted PKCS#8 file keys with a valid PEM/DER wrapper trigger the existing passphrase prompt when the passphrase is missing.
- Revoked SSH host keys (`@revoked`) stay rejected even when their host field contains patterns that the app does not evaluate; the conservative cross-host rule is explained in the README.
- The first run binds preflight and saving to the current connection attempt; late answers and Back during saving cannot hand over a wrong connection.
- Editing a host updates the saved entry atomically with an unchanged ID. Save errors keep the draft; a failed removal keeps the disconnected host visible and reports the error.
- Keyboard focus stays on reachable controls during running or failed host changes and returns reliably on closing.
- Tile reconnect rebuilds failed host connections and leads to the password/passphrase prompt when needed; running connection attempts are not doubled.
- Late session answers after disconnecting, removing or reconnecting no longer overwrite a current session list; creating and ending are processed in order per connection.
- Failed tmux queries no longer count across the board as an empty session list; ending does not report success when the control query failed.
- tmux queries keep Unicode names despite the fixed language for error messages.
- SSH commands without an exit status or exit signal report an unknown outcome instead of success.
- A failed tmux server preparation restores `exit-empty` where possible.
- Ctrl+Shift+1 to 9 also works with the Shift characters of German and US keyboard layouts.
- If a tile's SSH channel ends, the tile locks input and resizing even when output is still queued; last output already received is kept.
- On a host without a running tmux server of the app (fresh host, VM restart, last session ended), the session list shows an empty list again instead of an error, and ending the last session no longer reports an error. The server counts as absent only when tmux 3.3a, 3.4 or 3.6 names exactly the predicted socket path; on tmux 3.0 a failed list stays an error.
- A lot of output no longer disconnects a terminal: with `yes`, a large `cat` or a build with a lot of output, the terminal channel broke after just over a second even with a single tile ("Reconnecting…"). Now every terminal releases its SSH window only once it has taken the output; if it is slower than the output, the host waits, and tmux skips intermediate states for this terminal and redraws.

### Security

- known_hosts: If a host is in it only hashed (`|1|...`, for example after `HashKnownHosts yes`), another key of the same type counts as a key change and is rejected without a prompt, instead of asking the trust question as a first contact; a matching hashed entry counts as known.
- OSC 8 links whose visible text does not show their target do not open at once after Ctrl+click: the full target and "Open link" appear at the pointer. The tooltip names the target already on hover.
- `pageant` 0.2.4 instead of 0.2.1 (GHSA-g4mp-vgx3-xrvm). The app talks to the Windows OpenSSH agent through its pipe and does not call Pageant; the code was in the binary all the same.
- [`SECURITY.md`](SECURITY.md): reporting through GitHub Private Vulnerability Reporting, supported versions, stored data, the reasoning on RUSTSEC-2023-0071 and checking the SHA-256 values.

### Upgrade

- From agentbridge: If there is no `settings.toml` in the identifier's folder at start, aidevbridge takes over the one from `%APPDATA%\agentbridge\`; only this file is carried over, and hosts, tiles and sessions are kept. The old folder stays unchanged and can be deleted after the switch; as long as it is there, a start without a new `settings.toml` fetches it again.
- Window position and size as well as the WebView2 data depend on the identifier and start afresh: the window starts once at the default size, and `%APPDATA%\dev.agentbridge.app\` and `%LOCALAPPDATA%\dev.agentbridge.app\` remain as leftovers. The colour scheme comes from `settings.toml` and stays.

## [0.1.2] - 2026-09-06

### Added
- Two themes (Turquoise on Graphite, Blue on Slate) in the settings dialog (gear in the sidebar header); saved in `settings.toml` under `[ui]`.
- First run as a welcome page with suggestions from `~/.ssh/config`, password/passphrase prompt in the row, checklist.
- Lucide icons (license in THIRD_PARTY_LICENSES.md).
- Window size, position and maximized state survive restarts.
- An app icon of its own (command prompt on an accent surface) instead of the Tauri template.

### Changed
- Interface after the UI v2 spec: sidebar with host cards and badges, tiles as panels with an accent outline, a shared dialog shell, window 1280x800 (at least 1100x700).
- The terminal scrollbar stays visible.
- Sidebar: session actions as icons in the row, short status pill (Online/Offline), badges for IP addresses from the last octet; empty state without a connected host with one sentence; New session only with a connected host.

## [0.1.1] - 2026-09-05

### Fixed
- The lock strip was permanently visible on every tile.
- Output of sessions with the same name on two hosts landed in both tiles.
- RSA keys were offered only with SHA-1 and rejected by OpenSSH from 8.8 on.
- Red error banner for every tmux ended from outside.
- An unreadable known_hosts counted as empty; preflight checked TMPDIR instead of TMUX_TMPDIR; another key type counted as an attack.
- Relative paths and control characters from host data could make the call hang.
- Password hosts could no longer be connected after a restart.
- The TOFU prompt was not modal for keyboard and assistive technology.

### Changed
- russh 0.63.
- Version and commit are shown in the sidebar and in the diagnostics text.
- Content Security Policy set.

### Upgrade
- Hosts that were added with a password before 0.1.1 do not yet carry a saved sign-in method. After a failed attempt, the app shows a password field in the notice bar for them; editing the host and choosing Password fixes it for good.
