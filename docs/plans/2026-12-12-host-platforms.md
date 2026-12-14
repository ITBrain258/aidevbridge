# Hosts on Linux, macOS and Windows (plan of 2026-12-12)

This plan carries out the [host platforms spec](../specs/2026-12-12-host-platforms-design.md),
whose phases are in its §6. On 2026-12-12 the maintainer asked for a worktree
of its own (branch `feat/host-platforms`) and for phase 1 to start. Windows
comes before macOS.

Each step is a pull request of its own, unless it says otherwise. Code goes
through a pull request, as always. The status column is kept current.

## Phase 1: shared groundwork

| Step | Content | Done when | Status |
| --- | --- | --- | --- |
| 1a | New module `src-tauri/src/platform.rs`: `HostPlatform` (Linux, WSL, macOS, Windows, other Unix, unknown), the two probe lines as constants, their parsing and `detect`. `preflight::check` detects first and then runs the unchanged `preflight::run`, except on Windows. `HostCheck::blocking_problem` gives the platform messages of spec §4.2 before all others. `PreflightReportDto` carries the system, `platform_ok` and `tools_checked`. The host check shows the system as its first row. | Unit tests for every probe answer (spec §7). The Linux preflight lines are unchanged and come after the probe. `cargo test`, `npm test` and `typecheck` are green. Live: this PC (Windows) and the test Mac. | merged as PR #134 |
| 1b | `HostConnection::platform` probes once per connection and keeps the answer; the host check uses it. The session list asks for it before `tmux -V`: a Windows host fails with `windows_host`, a macOS host with `macos_host`. The sidebar names the system in the list's box, without "Retry", and blocks "New session" with its own reason. The system next to every host name is not built (spec §4.3). | Fixture tests for Windows, macOS and one probe per connection; the existing list tests script the probe first. Frontend tests for the box, the blocked button and the blocked shortcut. | merged as PR #135 |
| 1c | Seams as traits (spec §3): host shell, host facts and multiplexer, each with the Linux code as its only implementation. | Command lines byte for byte unchanged: the existing tests stay as they are, plus an acceptance run on both Linux VMs. | replaced: phase 2 branches per command after the probe instead (spec §10.1), on `feat/host-platforms-1c` |

## Phase 2: Windows

1. **Measure the host shell** (spec §3.1): the PowerShell worker, psmux
   control mode and the restricted alphabet. For each, record the latency of
   one status round with 1, 4 and 8 sessions, how it handles the injection
   cases of `remote/command.rs`, and its behaviour under cmd and under
   PowerShell as the `DefaultShell`. Write a measurement report and a spec
   addendum.
   - Status: on the maintainer's word of 2026-12-12 this came before step
     1c. Done for cmd as the default shell and an elevated login: see the
     [report](../messungen/messung-2026-12-12-windows-command-layer.md) and
     spec §3.1. It recommends the worker. A key login of an account without
     administrator rights on a second machine changed one thing: the
     process table is planned from Toolhelp, because WMI refuses that
     account over SSH (report, findings 23 to 31). Toolhelp with the full
     path found Claude Code under its pane (findings 32 and 33). With
     Windows PowerShell as the `DefaultShell`, set and removed again on the
     second machine, the worker ran unchanged, while cmd lines became
     PowerShell code and each exec cost about 1 s more (findings 34 to 39).
     Still open: a password login without administrator rights, and
     concurrent exec channels over russh.
2. **Implement the host shell for Windows.** Done: the worker per
   connection (spec §10.2).
3. **psmux backend** (spec §3.3, as built in §10.3):
   - inventory: one list call for the namespace (done)
   - binding on session and pane: not possible, sessions open by name
   - attach by `=name` (done); the check after the attach is open
   - history: none on open, as for a Linux session opened by name
   - version gate (done)
4. **Windows facts** (spec §3.2, as built in §10.4):
   - the attach identity: open
   - parent pids for Claude rows (done, Toolhelp); the title status of
     Codex and Grok is open
   - folder listing (done)
   - path rule (done)
5. **Host check:** psmux present and measured, and the account's
   integrity level (spec §5, §10.5): done.
6. **Acceptance** on the Windows test host, as the admin account and as
   an account without administrator rights. The integration tests cover
   surviving a disconnect, opening, resizing, New session in a folder and
   ending a session (spec §10.6); of the Claude statuses "waiting" was
   seen as the admin account and "idle" as the standard account (spec
   §13), "busy" not yet. History on open is not built. A run
   in the app itself, driven through its WebView, passed the same steps
   (spec §10.6); the hand acceptance with keyboard and screen reader is
   open. It covers:
   - sessions surviving a disconnect
   - Claude status (waiting, busy, idle)
   - opening, resizing, history
   - New session in a folder
   - ending a session

   A Windows column joins the hand acceptance.

## Phase 3: macOS

1. **Install tmux on the test Mac:** Homebrew and tmux, on the
   maintainer's yes. Done 2026-12-13 with MacPorts instead: Homebrew's
   installer stops on an Intel Mac, and the maintainer chose MacPorts. The
   Mac has the Xcode Command Line Tools, MacPorts 2.12.7 and tmux 3.8.
2. **Measure:**
   - the `PATH` of SSH commands, and whether tmux and Claude are found there
   - which socket folder tmux uses
   - `ps` fields for the attach identity
   - the keychain and Claude Code over SSH
3. **Implement:** the `PATH`, the macOS facts and the host check message.
   Phase 3a (spec §11, branch `feat/host-platforms-3-macos`) built the
   `PATH`, names only and the host check message, and lifted the block.
   Phase 3b (spec §12, PR #145) built the attach identity and with it the
   history, ending by numeric identity, titles and the Claude status. The
   maintainer accepted it on 2026-12-14.
4. **Acceptance on the Mac**, and a guide covering Remote Login, full disk
   access for remote users and Claude's keychain. Done with 0.3.14: the
   live suites, the acceptance suite and a run of the app itself (spec
   §12.7), and the [host guide](../guide/hosts.md) with Remote Login and
   Claude's login over SSH. Full disk access for remote users is not in the
   guide: on the test Mac an SSH command listed Documents, Desktop and
   Downloads, and the switch's state there was not read.

## Phase 4: wording and release

README and the first run text say "Linux host" today. Each system gets a
guide under `docs/guide/`, and the changes go into `CHANGELOG.md`. The release
version is decided by the maintainer. Done with PR #146 and release 0.3.14;
the two systems have their sections in the [host guide](../guide/hosts.md).

## After release 0.3.14

A final check on 2026-12-14 ran everything again on all four test hosts and
fixed six findings, five in the app and one in a test (PR #148, spec §13,
[report](../messungen/messung-2026-12-14-host-platforms-final-check.md)).
They shipped with 0.3.15.
What stays open is in [`stand.md`](../stand.md), point 23.

## Notes

- **Test hosts:** see the spec §7. Tests use only their own sockets and
  namespaces (`abtest_*`).
