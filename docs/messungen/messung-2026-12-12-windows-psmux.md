# Measurement: psmux as the tmux of a Windows host, and a first look at a macOS host

As of 2026-12-12. This is the first spike for native Windows hosts: can psmux take
tmux's place on a Windows machine that the app reaches over SSH?

The Windows side ran over `localhost` on a Windows 11 PC (build 26300):
- **SSH server:** the PC's own Win32-OpenSSH server, banner
  `SSH-2.0-OpenSSH_for_Windows_9.5`, default shell `cmd.exe`.
- **Login:** a key of an account in the Administrators group.
- **psmux:** 3.4.0 (`20aa1d7`, 2026-10-13), installed for the user with
  `winget install --id marlocarlo.psmux --scope user`.
- **Isolation:** the test used its own namespace `-L abtest_win`. All
  sessions and the warm server of that namespace were ended afterwards; no
  psmux process and no file of the namespace was left.

A `localhost` login takes the same path through sshd as a login from the LAN.
A control run shows that the job object of Win32-OpenSSH applies here (finding
2). The scripts and the console output, with `<host>` for the machine name and
`<user>` for the account, are in `fixtures/windows-psmux-2026-12-12/`.

## Results on Windows

1. **A session survives the end of the SSH session that started it.** Over
   SSH, `psmux -L abtest_win new-session -d -s m1` returned 0. The SSH session
   then ended, and a second SSH session listed `m1` with its pane shell still
   alive.
2. **Without psmux, a background process dies with the SSH session.** The
   SSH command `start "" /b ping -n 60 127.0.0.1` ran next to a foreground
   `ping` that lasted 6 s. Two `PING` processes ran while the session was
   open, none after it ended. So psmux's survival really escapes the job
   object. Plain background processes do not.
3. **A session survives a hard disconnect of an attached client.** For this
   test, `ssh -tt … psmux -L abtest_win new-session -s m2` ran with stdin held
   open, and the ssh client was then killed with SIGKILL. The session stayed,
   with `#{session_attached}` back at 0. With stdin at EOF the attached
   client ended at once and created no session. The app keeps its PTY
   channel open, so that case does not arise there.
4. **psmux runs one server per session.** This is the biggest difference to
   tmux:
   - Every session has its own `#{pid}` and `#{start_time}`.
   - Window and pane IDs restart in each session: two sessions both had `@1`
     and `%1`. Session IDs (`$0`, `$1`, `$3`, `$4`) were unique within the
     namespace.
   - A command without a target is answered by one session's server: the
     `B|#{pid}|#{start_time}` probe returned `m2`'s server. The `B…E`
     envelope of the inventory can therefore not frame a snapshot of the
     namespace.
   - A pane target `%1` is ambiguous as soon as several sessions exist. With
     three sessions, `capture-pane -t %1` returned nothing; with one session
     it worked. `$0:%1` was refused ("can't find window"). Session names and
     `$id` worked as targets.
   - The app's binding model (`ServerIdentity`, `PaneId` and the guards in
     `tmux/session_binding.rs`) assumes one server per socket with unique
     pane IDs. That does not hold here.
5. **These command forms of the app gave the expected output:**
   - `display-message -p` with `#{pid}`, `#{start_time}`, `#{version}` and
     `#{socket_path}`.
   - `list-sessions -F` with `LIST_FORMAT` and the `Q|` form.
   - `list-windows -t $0 -F` with `RESOLVE_FORMAT`.
   - `list-panes -a -F` with the full inventory format.
   - `if-shell -F -t … '#{==:…}'`, correct in both branches.
   - Command chains with `;`.
   - The global `-u` flag.
   - `new-session -d -s -c … -P -F` with `CREATE_FORMAT`.
   - User options (`@x`).
   - `has-session -t =name`: rc 0 for an existing session, rc 1 for a
     missing one.
   - `resize-window -x 100 -y 25`, which read back as `100x25`.
   - The options `exit-empty off`, `status off`, `history-limit` and
     `terminal-overrides ,*:smcup@:rmcup@`, which read back as set.
   - `capture-pane -p -e -J -S -5000 -E -1`. With 200 numbered lines, the
     history held lines 1 to 176 and the visible part lines 177 to 200: no
     gap and no overlap. With `-e`, every line carries SGR codes
     (`\e[0mLINE_1\e[0m`).

   These differ from tmux:
   - `list-commands -F` ignores the format and prints the whole command help,
     so `GUARD_REJECT` and the tmux 3.0 envelope would not work as written.
   - `#{version}` gives psmux's own version, `3.4.0`, which passes the
     app's tmux 3.0 gate. The app has to recognize psmux some other way:
     `psmux -V` prints `tmux 3.4.0`, then `psmux 3.4.0 (…)`.
   - `list-clients -F` with a client attached gave `client_pid`,
     `client_created`, `client_tty` = `/dev/pts/<client pid>` (a made-up
     name), `client_flags` = `attached,UTF-8`, and `client_readonly` and
     `client_control_mode` = 0. **`#{client_uid}` was empty**, and the
     app's attach confirmation needs it.
   - Options set with `-g` after other `set` calls showed up only for the
     session's own server: `show -g` showed `status off` once it had been
     set with `-t c1`. This fits finding 4. `history-limit` read back as
     2000 in the new session after 12345 had been set with `-g` for an
     earlier one.
6. **A pane's shell is the shell psmux was started from.** A session created
   over SSH ran `cmd`, and one created from PowerShell ran PowerShell.
7. **Pane titles:**
   - **Default:** The default title is the machine name, and a program's title
     is ignored while `allow-set-title` is off.
   - **With `-g`:** `set -g allow-set-title on` did not change the title of
     an existing session.
   - **With the session option:** After `set -t <session> allow-set-title on`,
     the title from cmd's `title` command arrived decorated by Windows:
     `Administrator:  <title> - <command line>`. The agents' title shapes
     (`status/title.rs`) need a new measurement with real agents.
   - **Not tested:** An OSC 0/2 sequence written by a program could not be
     read, because the pane was still busy with the previous command.
8. **`#{pane_current_command}` names the foreground program.** While
   `ping` ran it said `PING`; at the prompt it said `cmd`. This is a
   starting point for detecting agents without `/proc`.
9. **A key login of an administrator gets a full administrator token.**
   `whoami /groups` over SSH showed `Mandatory Label\High Mandatory Level`
   and `BUILTIN\Administrators` as an enabled group, with no UAC prompt.
   Agents on a Windows host should run under an account without
   administrator rights.
10. **Cost of one call, measured locally on the same PC:** median of 8 runs
    after one warm-up, for `list-sessions` through each route.

    | Route | Median | Min | Max |
    |---|---|---|---|
    | `psmux` directly | 108 ms | 94 ms | 148 ms |
    | `cmd /c psmux` | 148 ms | 128 ms | 161 ms |
    | `powershell` 5.1 `-EncodedCommand` | 528 ms | 494 ms | 538 ms |
    | `pwsh` 7 `-EncodedCommand` | 738 ms | 674 ms | 859 ms |

    `-EncodedCommand` would be the safe way to pass arguments, the Windows
    counterpart of the base64 prelude in `remote/command.rs`. A status round,
    however, gives one exec at most 1 s (`commands/inventory.rs`), and one
    psmux call alone costs about 0.1 s. Each extra session adds a server
    that `list-sessions` has to ask. Measuring that growth, and the quoting
    rules of `cmd.exe` for direct calls, are still to do.

psmux writes a diagnostic log, `~\.psmux\ssh_input.log`, when a client runs
over SSH: the Windows build, console modes and the `SSH_CONNECTION` addresses.
It does not record keystrokes (`verbose=false`).

## Second run: Claude Code in a psmux pane, and the terminal

Same day, same setup. Claude Code 2.1.346 was started over SSH in a psmux
session:
- **Session:** `new-session -d -s cc -c <empty test folder>`, then
  `set -t cc allow-set-title on`.
- **Agent:** `claude --permission-mode default`, with `DISABLE_AUTOUPDATER=1`
  set.
- **Sampling:** `sample.ps1` read
  `#{pane_title}|#{pane_current_command}|#{alternate_on}` every 0.2 to 1 s.
- **Ending:** Claude ended with `/exit`, then the namespace was ended. No
  agent or psmux process was left, and the declined `mkdir` created
  nothing.

11. **Claude Code found its login after the SSH key login.** Its banner
    showed the subscription; there was no new sign-in.
12. **Claude's titles:**
    - The shapes were `claude` on the folder trust dialog, `✳ Claude Code`
      when idle, and `✳ <topic>` after the first prompt, when Claude named
      the session.
    - The title did not change while Claude waited at a permission prompt.
    - No spinner title showed with 0.2 s sampling during a 3 s turn.
    - Claude's titles arrived without the `Administrator:` decoration that
      cmd's `title` got (finding 7).
    - As on Linux, the title alone cannot tell waiting from idle, and the
      app takes Claude's status from `claude agents --json`.
13. **`#{pane_current_command}` followed the foreground program:**
    `claude` while Claude ran, `bash` while its tool ran a shell command
    (Git Bash), briefly `git` at start, and `cmd` after `/exit`.
    `#{alternate_on}` stayed 0, because Claude renders inline.
14. **`claude agents --json` over SSH listed the agent** as `kind=interactive`,
    `status=waiting`, `waitingFor=permission prompt`, with `pid` = its
    `claude.exe`. These are the fields `status.rs` reads.
    - From a process without administrator rights on the desktop, the same
      call left this agent out and gave no `status` for the other rows. The
      likely reason is that it cannot inspect the elevated process; this
      was not measured further.
    - The query has to run in the same security context as the agents.
15. **Pane to agent through the process tree:** the parent of `claude.exe`
    was the pane process `#{pane_pid}` (cmd). `Win32_Process.ParentProcessId`
    gives the mapping that `/proc` gives on Linux. The agent ran in Windows
    session 0, the session of sshd's children. This holds for an admin
    login only: WMI refuses an account without admin rights over SSH, and
    Toolhelp gives the same mapping (command layer report, findings 23 and
    24).
16. **The terminal over a PTY channel** (`ssh -tt` with stdin held open,
    6 to 8 s of output):
    - **Attaching by name works.** `attach-session -t cc` and `-t =cc` sent a
      full repaint (`ESC[2J`, `ESC[H`), switched on the alternate screen
      (`ESC[?1049h`), mouse modes (`ESC[?100xh`) and bracketed paste
      (`ESC[?2004h`), and showed Claude's screen.
    - **Status line:** psmux's status line showed by default and was gone
      after `set -t cc status off`.
    - **Outer title:** The title sent to the outer terminal was the SSH
      session's console, `C:\WINDOWS\system32\conhost.exe`, not the pane
      title.
    - **Attaching by session ID fails.** `attach-session -t '$6'` failed with
      `psmux: can't find session:abtest_win__cc`, although `$6` was `cc`.
    - **`attach-session` inside `if-shell -F …` attached nothing** and
      printed nothing (90 bytes, only the console setup). A later check
      used a name target (`if-shell -F -t =g1 … "attach-session -t '=g1'"`).
      Its false branch printed `GUARD_REJECT`, so the condition was
      evaluated, but its true branch still attached nothing. The target form
      is not the cause.
    - **Consequence:** The app's guarded attach by session ID
      (`attach_guard` in `tmux/session_binding.rs`) does not work on
      psmux 3.4.0. An attach would have to use the exact name `=name`, and
      the race check before it would need another form.
    - **Not measured:** a resize from the client (ssh without a terminal
      cannot change the window size), mouse input and input latency.

## Later checks the same day

17. **psmux crosses the UAC boundary.** The checks ran in this order:
    - A session `g1` was created over the SSH key login of the
      administrator account.
    - A process of the same user *without* administrator rights (desktop
      shell, not elevated) sent it
      `whoami /groups | findstr /c:"Mandatory Label"` with `send-keys`.
    - The pane printed `Mandatory Label\High Mandatory Level`.

    Any non-elevated process of that user can thus run commands with full
    administrator rights, without a UAC prompt. psmux's only access control
    is the key file in the user profile (`~\.psmux\*.key`), and that profile
    is the same for both. On a Windows host, the SSH account for the app
    must therefore have no administrator rights.
18. **What today's app tells a Windows host.** The three preflight lines of
    `preflight.rs` went unchanged to the Win32-OpenSSH server, with
    `cmd.exe` as its shell: `tmux -V`, `sh -c "command -v base64"` and the
    socket folder test. Each ended with exit code 255 and the cmd error
    `'base64' is not recognized as an internal or external command`.
    `blocking_problem` checks `has_base64` first, so the app reports "base64
    is not available on this host". That message is wrong for a Windows
    host.

## First look at a macOS host

These are read-only checks over SSH on a Mac with macOS 26.6.2 on x86_64,
login shell `/bin/zsh`, uid 501, no zsh startup files:

- `base64 -d`, `base64 -D` and `base64 --decode` all decode on this version.
  The prelude of `remote/command.rs` works as it is here. Older macOS
  versions were not measured.
- The `PATH` of an SSH command is `/usr/bin:/bin:/usr/sbin:/sbin`. Neither
  tmux nor Homebrew nor Claude Code is installed; the probe checked
  `/opt/homebrew/bin`, `/usr/local/bin`, `/opt/local/bin` and
  `~/.local/bin`.
- There is no `/proc`, which confirms that the reads in
  `tmux/attach_confirmation.rs`, `status/title.rs` and `status.rs` need a
  macOS variant.
- `TMPDIR` is a `/var/folders/…/T/` folder and `TMUX_TMPDIR` is unset.

## Still open

- **The terminal:** resize from the client, mouse input and input latency,
  best measured through the app's own SSH transport rather than `ssh -tt`.
- **A race-free attach on psmux:** attaching by ID and attaching inside
  `if-shell` both fail (finding 16).
- **Codex and other agents on Windows:** their titles in a psmux pane.
- **Scale and lifetime:** the cost of a whole status round with several
  sessions, which means several psmux servers, and what happens to psmux
  sessions at logoff and reboot.
- **Accounts and network:** an account without administrator rights as the
  SSH user. The firewall rule of the OpenSSH server can be limited to some
  network profiles, so check it before connecting from the LAN.
- **On the Mac:** tmux from Homebrew and the `PATH` it needs, a replacement
  for `/proc`, the keychain for Claude Code, and full disk access for
  remote users.
