# aidevbridge: status and open points

**Status:** Version `0.4.0` was released on 2026-12-28.

The [release notes](release/notes/0.4.0.md) cover the new sidebar, safer host
edits and session handling. The [release page](https://github.com/ITBrain258/aidevbridge/releases/tag/v0.4.0)
has the downloads. The [documentation index](README.md) lists the remaining
work by area.

What each release brought is in the [CHANGELOG](../CHANGELOG.md). `main` is
protected by a ruleset. Since 2026-11-15 pure prose may go straight to `main`;
code and files that a license selection binds, a script generates or a test
reads still go through a pull request. Push, tag and release are the
maintainer's decision each time. The repository
has been public since 2026-10-22 and starts with a single initial commit;
versions 0.1.1 and 0.1.2 were private, under the name agentbridge.

## Open points

The numbers stay: code, workflows and other documents cite them. Status is
one of `open`, `decision` (waits for the maintainer's decision), `hands`
(waits for the maintainer's hands: a hand check, a console click, an admin
step), `waived` (a hand check the maintainer closed on 2026-12-19 without a
detailed run and without a recorded result, see note 7), `deferred` or
`done`.
Train 2 (comments and docs in English) finished on 2026-12-08; the
[train 2 ledger](plans/2026-12-07-train-2-ledger.md) keeps what is left for
a later decision and its findings 1 to 30. The code freeze that began on
2026-12-07 ended on 2026-12-09 after release 0.3.11, on the maintainer's word. The packages Z3.x and Z4.x
are in the [roadmap of 2026-11-23](plans/2026-11-23-fahrplan.md). The
[roadmap after 0.3.16](plans/2026-12-19-roadmap-after-0.3.16.md) of
2026-12-19 sets their order: the maintainer took its recommendations D1 to
D6 the same day. The website is not part of it; the maintainer looks after
it separately and later.
The full German text of each point, as of 2026-12-08, is in the
[archive](plans/2026-12-08-stand-archiv.md), with the decisions and checks.

| No. | Topic | Status | Next step |
| --- | --- | --- | --- |
| 1 | M1 gate | done | Passed automatically on 2026-10-23, reported at the window on 2026-10-24. |
| 2 | First release and repository security | done | `v0.2.0` on 2026-10-22; nothing open. |
| 3 | Status source | done | Grok is measured again only if it comes back. |
| 4 | M2 gate (reconnect) | done | Accepted on 2026-10-24; self-healing only for keys and ssh-agent. |
| 5 | M3 and Windows polish | open | The log file (Z3.10, [spec](specs/2026-12-19-log-file-design.md)) shipped with 0.3.18; its mode 0600 and the file name of a crash were corrected on 2026-12-22 (PR #175). winget (Z3.11): the manifests for 0.4.0 are written and validated ([publishing](winget-publishing.md)); left are the install from the README alone and the submission to `winget-pkgs`, which runs under the maintainer's account. Accepted: two app instances that rotate the log at the same moment can lose the previous file, and their lines cannot be told apart. |
| 6 | Delivery and licenses | waived | The check of the setup EXE built with NSIS 3.13 is waived (note 7). |
| 7 | Real acceptance runs | waived | Closed by the maintainer on 2026-12-19 without a detailed run (note 7). The [window run](../CONTRIBUTING.md#the-window-run) takes the appointment's place (D3 of the roadmap after 0.3.16); it runs before every release. |
| 8 | Grid | open | The motion step (step 2) is still open and needs its own plan. |
| 9 | macOS | waived | The acceptance at the window of a Mac (macOS spec §9) is waived (note 7); the Mac parts of Z3.4 and Z3.7 would get the CI build and install test only, the window stays unverified. |
| 10 | Review of 2026-10-26 | done | Hand acceptance §10 is waived (note 7); U1 and U2 stand. The `#` rule and U5 stay as built (D4 of the roadmap after 0.3.16, 2026-12-19). |
| 11 | Android | deferred | The device test of `STALL_TIMEOUT` is waived (note 7); the Play Console steps wait for testers. |
| 12 | Dependencies | open | Jackson on Android is at 2.18.13 since 0.3.19 (PR #176, Z1.5, without a device test, D5), and `audit.yml` checks the Android libraries against OSV. parse5 8.1.1 for GHSA-wp8c-jm64-5g84 (PR #177) is only in the test environment. russh 0.67.1 fixes the eight advisories of 2026-12-22 (PR #193), shipped with 0.3.20. Open: whether to leave the 2.18 line, see the note. |
| 13 | Review of 2026-11-03, deferred | deferred | None until `IdentityAgent` (Z3.4) or Linux packages (Z4.8) bring it back; the macOS part is hand acceptance §11 step 5. |
| 14 | Review of 2026-11-07 | open | Removing an old host key in the desktop app ("Remove old key", Z3.8, [spec](specs/2026-12-19-remove-old-host-key-design.md)) shipped with 0.3.18; the wildcards come next, and the removal keeps pattern lines until then. PR #175 and #172 settled most notes of the release review of 2026-12-21. Left for the maintainer: a host known only by a `@revoked` line of the presented type for another key is refused, where OpenSSH asks; with it hangs that the refusal reason looks only at the key type presented, so the button can be missing where a removal would help. Also left: the symbolic-link test runs only on Unix, and a removal in the "Add host" dialog does not settle a saved host with the same address. |
| 15 | Review of 2026-11-10 | open | A host key of another type is refused as by OpenSSH, "Trust and continue" is locked for 0.7 s, and `known_hosts` is read again before the append (Z3.12, train D, [measurement](messungen/messung-2026-12-19-openssh-other-key-type.md)); shipped with 0.3.18. The GitHub setting "Keep my email addresses private" is on since 2026-12-08. Note of the release review of 2026-12-21: the `sk-*` key types count as known for the refusal but are never negotiated, so a host known only by such a line is refused instead of asked. |
| 16 | Review of 2026-11-13 | open | Shift+F10 with "Screen reader support" stays as it behaves today (D4); the screen reader test is waived (note 7). Left: the low-priority items of the note. |
| 17 | Sidebar and backgrounds (spec 2026-11-14) | waived | The six window checks of spec §7 (hand acceptance §12) are waived (note 7). |
| 18 | Status display and host toolbar (spec 2026-11-14) | waived | The window checks of spec §8 are waived (note 7). |
| 19 | First run (spec 2026-11-15) | waived | The five window checks of spec §10 (hand acceptance §12) are waived (note 7). |
| 20 | CodeQL for Rust | done | Own workflow since PR #130 (2026-12-10); of the first 19 Rust alerts, PR #132 fixed the one in shipped code and the other 18 are closed with a reason (see the note). |
| 21 | Review of 2026-11-28 | open | One test gap and a latent Windows case are left; option C needs its own spec. |
| 22 | "New session" dialog (spec 2026-12-06) | open | The checks at the real window, on an Android device and with a screen reader are waived (note 7); the dot-name rule (spec §9 item 5) stays as built (D4). Left: the test gaps of the note. |
| 23 | Hosts on macOS and Windows (spec 2026-12-12) | open | Shipped with 0.3.14. Windows hosts work through psmux 3.4.0 and one PowerShell worker per connection (PR #139, spec §10): the session list with Claude's status, folders, a new folder, a new session, a terminal by name, ending a session, and the host check. Since PR #146 the host check warns about an SSH account with administrator rights instead of blocking it, and no command refuses such an account (spec §5, §10.5; the maintainer's decision of 2026-12-14). macOS hosts work as Linux hosts do, with the process facts from `ps` and `lsof` (PR #140 and #145, spec §11 and §12); the start time to the second was accepted on 2026-12-14. tmux 3.8 and 3.8a are measured versions (PR #144). The texts, the README and the host guide name all three systems (PR #146). A final check on 2026-12-14 (PR #148, spec §13, [report](messungen/messung-2026-12-14-host-platforms-final-check.md)) ran everything again on all four test hosts, also on the tmux 3.3a VM that was missing for phases 3b and 4, and fixed six findings, five in the app and one in a test, shipped with 0.3.15: on Windows a program installed after the connection began was not found (psmux after "Check again"), and an ended program whose child kept its output open could cost the worker; on macOS the scripts found `ps`, `date` and `lsof` through the account's `PATH`, the pane details took longer than their second from about eight panes on, and the host check tested `TMPDIR` for the socket folder; the stall test now fills the ack window on a Mac, where the guard works. The hand acceptance with keyboard and screen reader on both systems is waived (note 7). Open: the attach confirmation and the history when a Windows terminal opens; Codex and Grok on Windows; Apple silicon and Homebrew's tmux; a password or ssh-agent sign-in on a Mac or a Windows host; the review notes at the report's end (the worker's own operations without a time limit on the host, the worker's slot, its start line, session options set once). Since 2026-12-19 the social preview, the Play feature graphic, the store descriptions and the repository description name all three systems as well; the social preview is uploaded by hand in the repository settings. See the [plan](plans/2026-12-12-host-platforms.md). |
| 24 | Links over several rows | waived | OSC 8 links on tmux 3.6, shipped with 0.3.13; the Ctrl+click on a wrapped link in the app window by hand is waived (note 7). |
| 25 | Appearance: six themes (spec 2026-12-14) | done | Shipped with 0.3.16 (PR #150). The decisions of [spec](specs/2026-12-14-appearance-themes-design.md) §2 are the author's; the maintainer let the work merge and ship without answering them one by one, and kept them as shipped on 2026-12-19 (D4). The hand check of the page and the five new terminal palettes (hand acceptance §1 and the Narrator step) is waived (note 7). |
| 26 | Shift+Enter | done | Shift+Enter sends `ESC CR`, so Claude Code and Codex start a new line (PR #153, shipped with 0.3.17). Measured on all four test hosts; the maintainer chose `ESC CR` (see the note). |
| 27 | Newest tmux versions (train B) | open | Every tmux release from 3.5a to 3.8a is measured and admitted, each for its exact `tmux -V` answer (PR #156, [report](messungen/messung-2026-12-19-tmux-newest.md)), shipped with 0.3.18; the live run of 2026-12-20 on all four test hosts passed ([report](messungen/messung-2026-12-20-live-run-main.md)). Open: OSC 8 links with these versions. The attach asks for links by the installed `tmux -V`, so an installed 3.6 also asks a default-socket server of another version for them. |
| 28 | Safety net in place of the hand checks (train C) | open | Built on 2026-12-22: a weekly early warning that compares the measured agent signals with the newest releases (PR #171), and a check of the built interface in a headless browser in CI (P4, PR #173). Since 2026-12-23 the [window run](../CONTRIBUTING.md#the-window-run) (P5) drives the real app against a real Linux host, and since 2026-12-25 with `--windows-host` against a Windows host (PR #205). Open: the new measurement of the signals on a host. |
| 29 | CI without reruns by hand | open | Since 2026-12-22 a workflow reruns jobs that never got a runner, and the Android build caches its Gradle modules (PR #169). Both work: the rerun first helped PR #172, and `main` loads the cache. Left: after four attempts without a runner a hand is needed again (PR #176), and a cold cache still downloads, so issue #163 (HTTP 429 from Maven Central) is rarer but not gone. |
| 30 | Hosts from `~/.ssh/config` (Z3.5) | done | The suggestions follow `Include`, `Host *`, the lines before the first `Host` and several `IdentityFile` lines (PR #174); `Match` stays unread ([limits](guide/limits.md)). |
| 31 | Sessions of other devices (Z3.6) | done | A session started elsewhere on the own socket appears by itself, without opening or closing a tile (PR #181, addendum to UX spec §5.2). Shipped with 0.3.19, after a check in the app window against all four test hosts ([report](messungen/messung-2026-12-22-live-run-main.md)); small limits in the note. |
| 32 | Finished sessions in the waiting lane (Z4.2) | done | Built on 2026-12-23 ([spec](specs/2026-12-22-done-hint-design.md)), after a measurement on a host: Claude Code and Codex show no "Idle" in the middle of a task ([report](messungen/messung-2026-12-23-finished-hint.md)). Shipped with 0.3.20. |
| 33 | Notification for a waiting session | done | Windows only, off by default ([spec](specs/2026-12-23-waiting-notification-design.md)). Checked with a real agent in a debug build. Shipped with 0.3.20. Open: a look with the installed setup EXE and the MSI, because Windows takes the app's name from their Start menu entry. |
| 34 | Faster open on Linux and macOS hosts | done | Since 2026-12-23 one payload carries all arguments of a command (PR #191): an open takes 0.5 s instead of 2.1 s in the local network ([report](messungen/messung-2026-12-23-open-and-poll.md)). Shipped with 0.3.20. Left: the commands still run one after the other, which counts on a slow connection. |
| 35 | Input beside endless output | done | Output went to the page in hundreds of tiny events, and input waited behind them: a key beside a flooding tile took 0.2 s, with the devtools open 2 s, and three flooding tiles froze the window for up to 20 s at a time. Since 2026-12-24 the pump joins small output while the page is behind; a key takes 0.04 s, on a Mac as the host 0.2 s ([report](messungen/messung-2026-12-24-input-beside-flood.md)). Shipped with 0.3.21; not measured with a released build. |
| 36 | Windows hosts: readable helper, tests at GitHub | done | Since 2026-12-24 the helper's start line carries no encoded command, and its script goes to the host as plain text instead of base64 ([spec](specs/2026-12-12-host-platforms-design.md) §3.1). The workflow "Windows hosts" runs the live tests on a Windows runner, as an admin, as a standard account and with PowerShell as sshd's default shell. Shipped with 0.3.21. The reason: Microsoft Defender on the Windows test host blocked the encoded line on 2026-12-24 (`Trojan:Win32/Commando.B!ml`), after it had let it run the day before. The new helper ran there with the protection on. A verdict on other hosts is not known, and the runner at GitHub has the protection off. |
| 37 | Ctrl+C on Windows hosts | done | psmux 3.4.0 hands on that sshd ignores Ctrl+C, so it ended no program. The app clears that before it creates a session. If the host refuses that, the session is created all the same and keeps the problem. Sessions from before keep it until they are ended, and so can one created with an SSH command in the app's psmux namespace. Shipped with 0.3.21. Open: psmux has its own fix after 3.4.0; measure the next version. |
| 38 | Input right after a terminal opens on a Windows host | done | psmux 3.4.0 throws away what reaches it while it asks the terminal for its colours: here until 0.1 to 0.2 s after the first output, by its source for up to 0.5 s ([measurement](messungen/messung-2026-12-25-psmux-early-input.md)). Since 2026-12-25 (PR #204) the app holds typed input until psmux turns bracketed paste on, which it does right after that, or for ten seconds. Shipped with 0.4.0. Not measured: other versions of psmux and of Windows, and a slow connection. |
| 39 | A Windows host that refuses the helper's script | done | Until 0.3.21 the helper's shell then waited for input, and every action on that host failed only after 15 s or longer. Since 2026-12-25 (PR #203) a last line ends the shell when the script did not run, and the message names the reason instead of its place in the script. The app then waits 15 s before it hands the host the script again, for the status poll comes every 2 s. Tried on a PC with Constrained Language Mode and with a script that does not parse, not with a real block by a virus protection. The changed helper ran on the Windows test host with both accounts, with Defender's protection on, no exclusion and no new detection. Shipped with 0.4.0. |
| 40 | Preview of the waiting question (Z4.1) | decision | Proposal of 2026-12-25 ([spec](specs/2026-12-25-waiting-preview-design.md)): a card with the end of the session's screen when you point at a row of the waiting lane; it only reads. Nothing is built. The maintainer answers the four questions in its §7; then comes the measurement of §6. |

## Notes

- **2.** A private route for security reports, Dependabot, secret scanning
  with push protection, CodeQL and the rulesets "Release tags v*" and "main";
  outside contributors' workflows run only after approval. The keys under
  `src-tauri/tests/fixtures/rsa-signing/`, in `src-tauri/src/ssh/auth.rs` and
  `vendor/russh`, and the one in `scripts/m1-error-profile.py` are test data.
- **3.** [Measurement of 2026-10-23](messungen/messung-2026-10-23-agentversionen.md);
  Codex project files and `-c` options stay unread.
- **5.** M3.1 (standard socket) shipped with 0.2.2 and is
  [accepted](messungen/messung-2026-10-25-m31-abnahme.md); the status query
  reads the default socket in the form of the tmux in `PATH`
  ([limits](guide/limits.md)). The log file (E12: settings folder,
  2 × 1 MB, host IDs and error codes only) logs codes, connects and
  disconnects, not russh's own output, and the commands that answer with
  plain text log `code=text`. Open: a global diagnostic text, winget,
  signing once there are users (E11, Z4.9). A new logo waits on `feat/new-logo`.
- **6.** The [Windows](release/license-selection.windows-x64.json),
  [macOS](release/license-selection.macos-universal.json) and
  [Android](release/license-selection.android-universal.json) selections are
  bound ([license guide](lizenzen-pflegen.md)). The installer acceptance
  (passed on 0.2.0) is due again with NSIS 3.13. Each manifest reports its
  five installer checks as `pending` by design, because a build cannot know
  them (`scripts/release-windows-artifacts.mjs`). The own files that #134,
  #135 and #137 changed were rebound with 0.3.13.
- **7.** The [hand acceptance](abnahme-handarbeit.md) on Windows (keyboard,
  right click, 100 and 150 % scaling, standby, network change, screen reader,
  the six themes and seven accents, §10 to §12). The open points of the
  UI v2 gate ([spec](specs/2026-09-05-ui-v2-design.md) §17): WebGL under 10 minutes of
  flooding, 125 and 150 % scaling, a colour change with running tiles, a real
  first run, the keyboard in the fingerprint and session dialogs; its density
  point is given up (see 18). A second computer: install from the README only,
  sign in with `id_rsa`, ed25519 and password, a session started by hand with
  status, uninstall.
  - **Closed on 2026-12-19.** The maintainer wrote (translated) that the hand
    checks are done, that they will report anything wrong, and that there is
    no time to test in detail. No result was recorded, and the log of the
    hand acceptance gets no row. The points whose only open step was such a
    check say `waived`. The same day the maintainer took the
    recommendations of the
    [roadmap after 0.3.16](plans/2026-12-19-roadmap-after-0.3.16.md): its
    open small decisions stay as built (D4), and a release no longer waits
    for a hand appointment; from train C on, the automated window run (P5)
    takes its place (D3). WKWebView, an Android device and a screen reader
    stay unchecked.
- **8.** Step 3 (eight tiles per host) is
  [accepted](messungen/messung-2026-10-21-acht-kacheln.md). Step 2, the
  motion ([grid spec](specs/2026-10-19-dynamisches-raster-design.md) §6 and
  §9), is still open; `src/views/grid.ts` cites this. Not seen at the window:
  150 %, a second screen (spec §8.6), docking and undocking, the waiting lane
  with a Claude session that really waits, whether the Windows animation
  effects are off; the sidebar click fix of 2026-11-13 is not reproduced in
  the running app. Known bugs: a host listed after the 5 s start window
  resizes the other tiles and Codex loses its history
  ([limits](guide/limits.md); Z4.4); eight flooding tiles make the interface
  sluggish (Z4.5; candidate F2, the lock in `TerminalPump::forward`, in the
  [plan of 2026-10-26](plans/2026-10-26-review-umsetzung.md)); a large paste
  stalls the page for about 0.33 s per MB.
- **9.** CI builds and test-installs on Apple silicon and Intel. Open at a
  Mac window ([macOS spec §9](specs/2026-10-25-macos-lieferung-design.md#9-offen)):
  key, ssh-agent and password, the local network prompt, copy and paste,
  fonts, window position, restart, shortcuts with ⌘, Ctrl+V and Ctrl+click.
  Developer ID and notarization only after U2 and once there are users.
- **10.** [Hand acceptance §10](abnahme-handarbeit.md#10-änderungen-aus-dem-code-review-vom-2610)
  also settles U5. U1 (the ZIP keeps the WiX and NSIS sources) and U2 (Apple
  signing in a job of its own) stand unless the maintainer objects. The `#`
  rule for the working directory
  ([measurement](messungen/messung-2026-10-26-tmux-cwd-format.md)) stays as
  built (D4); tmux 3.1 to 3.3 are unmeasured (Z3.1), and the hand acceptance
  has no case with `[`. `integration_default_socket.rs` needs tmux 3.3a or 3.6
  (CI has 3.4).
- **11.** Play Console: the closed test with 12 testers over 14 days
  (testers are missing, likely for months; until then the app is an APK on
  GitHub for own use), the privacy URL, the first App Bundle upload
  ([Android guide](android-veroeffentlichung.md)). The signed App Bundle of
  0.3.13 is the artifact `android-signed` of run 49099991819 until 2027-03-13;
  after that a manual `android.yml` run with the input `tag` rebuilds (and,
  with a service account, uploads) it. On a device: `STALL_TIMEOUT` in the
  background (before Z4.6), the old WebView hint, the local network points of
  2026-11-06. In code: the `prepare` name lookup runs outside the bounded
  pool, is abandoned after 10 s but keeps running, and ignores cancellation.
- **12.** Each update is its own pull request (build provenance and license
  records bind it). serde_json 1.0.157 for RUSTSEC-2026-0649 and -0650
  shipped with 0.3.11 (PR #119, an exception to the freeze). p521 0.14.1
  and ecdsa 0.17.1 for RUSTSEC-2026-0662 shipped with 0.3.12 inside the
  release pull request #133, an exception to this rule: the audit found the
  advisory during the release. `vendor/russh/Cargo.lock` (upstream's file,
  not used by this workspace) still names the old versions. Jackson
  2.18.13 instead of the 2.18.11 of D5, because 2.18.12 and 2.18.13 fix
  advisories. Two medium ones, GHSA-wvjw-39xc-4jxc and GHSA-qfgh-52x5-cx93,
  are fixed in 2.21.10 and 2.23.1 but not in the 2.18 line; the new audit
  job turns red once OSV lists them for 2.18.13. Open: that decision;
  Tauri v3 and
  TypeScript 7 (upstream); Rust 1.99 when a crate needs it; 22 scripts with
  `// @ts-nocheck`. A comment on Eugeny/russh#806 (the second close case of
  our [patch](../vendor/russh/AGENTBRIDGE-PATCH.md)) is held back since 2026-11-15.
- **13.** Writing hashed `known_hosts` entries is deferred since 2026-11-05;
  the app reads them, the [limits](guide/limits.md) name `ssh-keygen -H`. If
  it comes back: write hashed when the file already has hashed entries,
  without a setting (recommendation of 2026-11-08, closed PR #36).
  After a start without a connection, `~/Library` holds only
  `WebKit/<id>/WebsiteData` and `Caches/<id>/WebKit`, as `PRIVACY.md` says;
  `packages.yml` lists it on each run, and
  [hand acceptance §11](abnahme-handarbeit.md#11-änderungen-aus-dem-code-review-vom-0311)
  step 5 checks what connections and use add.
- **14.** Hosts known only through a pattern or `/etc/ssh/ssh_known_hosts`
  are asked about as on first contact; this is deferred (2026-11-07) until the
  desktop app can remove a host's old key entry (Android can since
  2026-11-13). Also open: build target `safari15.5`/`chrome105` with a new
  license record; the full license check also when own sources change;
  the approval for `android-release`;
  split the rest of `main()` (five pieces are out since PR #180; connecting,
  creating and ending sessions, the dialogs, the keyboard actions and the
  sidebar are left); one error type for the
  commands; `IdentityAgent` (Z3.4); Linux packages (Z4.8); test hosts with
  more tmux versions and shells (Z3.1). Low priority: while "Remove old key"
  rewrites the file, only that saved host is locked, not another one with the
  same address; its "Retry" can be refused once more for the old key.
- **15.** Since train D the app refuses a host key of another type as a
  changed key, as OpenSSH does (`check_hostkeys_by_key_or_type`, measured
  with OpenSSH 10.6p2 and 9.5p2); the limit is gone from
  [`SECURITY.md`](../SECURITY.md). The session list has 60 s per walk and
  15 s per command since 2026-11-16
  ([measurement](messungen/messung-2026-11-16-shell-ausgabe-und-listenfrist.md));
  the concurrent call (Z3.2) needs a measurement on tmux 3.0, 3.3a, 3.4 and
  3.6. "Screen reader support" and the phone view are not checked on real
  hardware. Parked:
  - Second connection and repair resolve the host name again (round-robin DNS).
  - `close_terminal` may overtake its `open_terminal` (suspected, narrow window).
  - No `[profile.release]`; a change would touch every release EXE.
  - The Windows packages wait for the macOS jobs (`publish` needs all four).
  - No APK start test in an emulator (Android 17 runner image, `e4f5444`).
  - `release-manifest.json` is kept 90 days as an artifact, not on the release.
  - The Play secret would share the signing key's environment; split it first.
  - Node is pinned only to `24`.
  - `main()` does not tear down everything (sidebar, dialog shell, prompt).
- **16.** Low priority: the poisoned-lock helper for the inner locks; whether
  the fix of `tests/socket_abort_probe.rs` holds on macOS (watch CI); moving
  the tests of `settings.rs`. Done: the IPC contract test (Z1.4), no package
  builds on prose-only pushes (Z1.6; `android.yml` since 0.3.9).
- **17.** Shipped with 0.3.5 ([spec](specs/2026-11-14-seitenleiste-und-grundtoene-design.md)),
  before the release seen only in a headless browser. Deferred (spec §6): a
  light theme, actions in the icon rail, more display options.
- **18.** Shipped with 0.3.5 ([spec](specs/2026-11-14-statusanzeige-design.md)).
  The rail and the sidebar share one source for a host's state since PR
  #172; `frozenHostId` stays as the flag "a press is running" for the
  held-back redraw. Also open:
  - Given up: the UI v2 density gate (four hosts, twenty sessions under
    760 px); with a toolbar per host it takes about 850 px (spec §5).
  - Contrast theme: the word carries the state; the focused tile's row shows
    only the shape, so there only "Idle" and "Unknown" stay visible.
  - Not built (spec §7): other words ("Needs input", "Working"), motion on
    "Busy", a stripe on waiting tiles, an overview row, a status filter.
- **19.** Shipped with 0.3.6 ([spec](specs/2026-11-15-erststart-design.md)).
  The tmux line of the host check follows the backend's rule since PR #131
  (`tmux_ok`). "Check again" on a lost connection offers only "Back", and
  the phone key bar hides without an open terminal (Z3.9), both since PR
  #172. Left: `MethodNotOffered` compares strings; the password field
  shows after any agent `auth_rejected`, also where a password cannot help,
  because the backend has one code for both.
- **20.** `.github/workflows/codeql.yml` analyses actions,
  JavaScript/TypeScript and Rust without a build (PR #130, 2026-12-10); the
  default setup cannot take Rust and is off. The Rust extractor reads
  `vendor/russh` without semantic analysis. Alerts #55 to #57
  (`js/bad-code-sanitization`) in `scripts/ui-check` and
  `scripts/readme-images`, which put their own constants into code for their
  own headless page, are closed as "used in tests" since 2026-12-22.
  - Rule for new Rust findings: fix in `src-tauri/src`; in tests close as
    "used in tests"; in `vendor/russh` fix only our patch lines, else report
    upstream or close as a false positive.
  - Way back, if the workflow turns out not to be worth it: first revert
    `codeql.yml` by PR, then switch the default setup on again with
    `languages[]=actions` and `languages[]=javascript-typescript`. In the
    other order GitHub refuses the workflow's uploads again.
- **21.** PR #76 (0.3.9) and PR #80 (0.3.10) fixed the findings with an
  effect for users, PR #76 also the two latent "Kill" bugs. For a shell with
  messages or empty lines the maintainer chose way A on 2026-12-07: only the
  messages change (PR #85, shipped with 0.3.11); option C, a start marker
  before each answer, gets a spec. PR #128 keeps Claude's stderr in the reason
  and closes the test gaps of the Claude reason in the list path and of the
  code `shell_output`; PR #129 makes the reason on the blocked "New session"
  reachable with the keyboard and a screen reader, and each hint names the
  button it means ("Retry", "Reload sessions"; no button renamed, the
  maintainer's choice of 2026-12-09). Still open:
  - Latent: the `rename` retry on Windows does not help when another process
    also locks the file for reading (no regression).
  - Test gap: `a_stalled_session_does_not_take_the_whole_connection_down`.
    The IPC contract test checks the fields of object arguments since PR
    #170, except for the patch of `ui_settings`.
- **22.** Variant A and "New folder"
  ([spec](specs/2026-12-06-sitzungsdialog-design.md) §10) shipped with 0.3.10;
  the maintainer accepted it in a browser preview, and it was checked at a
  real host on 2026-12-06. The `denied` branch runs only in Ubuntu CI. Not
  built: variant B, the other dialogs, placing the app's key on the host (§7).
  The host test cleans up only when all assertions hold and does not check
  after "denied" that nothing was created. Spec §9 item 5, a leading dot
  that switches on "Show hidden entries" by itself, stays as built (D4 of
  the roadmap after 0.3.16, 2026-12-19).
- **24.** Claude Code breaks a long URL into rows itself, and sends an OSC 8
  link with the full URL; tmux 3.6 forwards it to a client with the feature
  `hyperlinks`, which the app asks for
  ([measurement](messungen/messung-2026-12-12-umbrochene-links.md)). A guess
  from the text is not built (the maintainer's decision of 2026-12-12).
  Limits:
  - Only a host whose `tmux -V` says 3.6 gets `-T hyperlinks`; the attach by
    name, used when the list could not bind a session, stays without it.
  - xterm underlines only the row under the pointer; its tooltip names the
    full target. A break inside the host name asks first.
  - A later row that reads like a host name without a scheme still counts;
    the first row shows the real host.
- **26.** Shift+Enter sends `ESC CR` everywhere, the maintainer's choice of
  2026-12-19 after a measurement on all four test hosts
  ([report](messungen/messung-2026-12-19-shift-enter.md)). psmux 3.4.0 drops
  the ESC of an `ESC CR` that follows other bytes of the same write, so the
  app sends it as an input of its own. Not checked: a physical keyboard,
  WKWebView and Android; Codex on the Mac and on Windows.
- **28.** What the two checks found, on 2026-12-22:
  - No drift: Claude Code 2.1.354 and Codex 0.179.0 still have every word the
    app compares. That proves the words, not when an agent shows them. To
    look at in the next measurement: Codex 0.177.0 and later skip the title
    refresh in some views, and with `STY` set (GNU screen) Codex draws its
    spinner in ASCII, which the app may read as "Idle".
  - The buttons of every card, row and tile had the same names without their
    host or session; groups name them since PR #178.
  - In 0.4.0 a stale status uses a neutral fill and the existing time label.
    It keeps the original shape without the dashed outline rejected in PR
    #179. The browser check now requires 3:1 for every status sign, including
    stale values and the filled shapes in forced colors.
  - Contrast mode is emulated; a real contrast theme and a screen reader were
    not tried. Not covered: the phone layout, a tile
    with locked input, the host key question, the terminal search, the
    right-click menu, the error banner and sessions of the default socket.
  - The window run found on its first day that a connection lost during an
    open left a message with a wrong cause on screen (PR #188). Seen as well,
    not changed: after a reconnect a notice of three lines stands above the
    session rows until the new list is there, and the rows jump when it goes.
    The Windows app window was checked against Linux and Windows hosts
    for 0.4.0. A sign-in through the ssh-agent, a Mac as the host and a
    silent network outage remain outside that run.
  - The run refuses a release build since 2026-12-23. Such a build ignores
    the test folder; started by mistake, it connected to a saved host and
    attached to a session there for a few seconds, without any input.
- **31.** Known limits of the list that loads by itself:
  - In 0.4.0 an unsupported psmux version keeps the last list as stale.
    Polling and creation stop until a supported response is available.
  - When only the default socket's part is written, because a tile holds back
    the other one, saved tiles of the default socket wait for the next full
    list.
  - The reloads after a lost terminal connection and after a repair of the
    control connection still close the tile of a renamed session, as before.
- **35.** The suspicion of 2026-12-23, the locks in `forward`, was wrong:
  they take a few milliseconds. Debug builds open the devtools, which make
  every event about ten times as expensive. The brake of 1 MiB
  (`ACK_WINDOW_BYTES`) stays as it is; it counts bytes and could not see many
  small events. Open: with a Mac as the host, output sometimes pauses, for up
  to 0.8 s before the change and 1.4 s after it; the reason is not known.

## Last check

[PR #207](https://github.com/ITBrain258/aidevbridge/pull/207) included the sidebar from
[#206](https://github.com/ITBrain258/aidevbridge/pull/206). The tag
[`v0.4.0`](https://github.com/ITBrain258/aidevbridge/releases/tag/v0.4.0) points to
[`ddec312`](https://github.com/ITBrain258/aidevbridge/commit/ddec31268727e90c1fb0636eb9e1e3a39c6cedde).
Its tree matches the tested release branch.

- All 36 PR checks passed, including 15 tmux variants. The
  [release audit](https://github.com/ITBrain258/aidevbridge/actions/runs/52344567825)
  and the three platform license checks passed. The frontend suite ran
  5,620 tests, the scripts ran 312 and the browser ran 36 scenarios.
- The Windows app passed 12 steps on each Linux host (Ubuntu and Debian)
  and [nine against psmux 3.4.0](https://github.com/ITBrain258/aidevbridge/actions/runs/52344558334).
  The optional Linux password dialog was skipped. The
  [Ubuntu SSH job](https://github.com/ITBrain258/aidevbridge/actions/runs/52344563735)
  covered password and agent authentication.
- Two launches with a settings fixture based on 0.3.21 preserved the host
  order, sign-in choices, theme and sidebar width. An in-place installer
  upgrade and a notification from the installed app remain unchecked.
- The [desktop workflow](https://github.com/ITBrain258/aidevbridge/actions/runs/52371790110)
  launched the app from all three Windows packages and from the macOS
  disk image on Intel and Apple Silicon. The
  [Android workflow](https://github.com/ITBrain258/aidevbridge/actions/runs/52371790254)
  signed the APK and App Bundle. It skipped the Google Play upload.
- All six downloads matched their GitHub SHA-256 digests and build
  attestations. The DMG matched its checksum file. The APK passed v2 and
  v3 signature verification with the same certificate as 0.3.21.

See the [archive](plans/2026-12-08-stand-archiv.md) and this file’s history
for checks on earlier releases.

## Standing rules

From the specs and their addenda; where they differ, the spec applies.

- Windows client: only the app, no Python, no further installer.
- On the hosts only SSH, tmux and an agent started by hand. No hook, no
  watcher, no configuration change, no start dialog of our own. The user sets
  up tmux and the other requirements; the app installs nothing, not even at
  the press of a button (decision of 2026-09-15, see
  [Hosts and tmux](guide/hosts.md#host-requirements)).
- Status: the inventory yields "Unknown" and "Ended". `claude agents --json`
  is only read and binds to `pid == pane_pid` or a direct child of the pane
  shell, never by name. Codex and Grok count through the pane title, only in
  measured forms. agy, OpenCode and Gemini CLI stay "Unknown" until there is
  a sound signal.
- The poll does not manage the session list: it adds, removes, renames and
  closes no tiles.
- Passwords and passphrases are not stored, not even in memory beyond one
  connection attempt. Self-healing therefore exists only for keys and
  ssh-agent.
- Own tmux server options on the app socket are allowed (`history-limit`,
  `remain-on-exit`, `terminal-overrides`, since 2026-10-22 `status off`
  before every attach, see the [UX spec](specs/2026-10-11-ux-ueberarbeitung-design.md)
  §6.8); the app does not set `mouse` and `set-clipboard`. The app socket is
  called `agentbridge`, also after the rename.
- Tests against real hosts only with an own test socket, never with
  production sessions
  ([CONTRIBUTING](../CONTRIBUTING.md#live-tests-against-a-test-host)).
- Every copy passed on carries the license notices (point 6).
- The gate is the local checks of the [build guide](guide/building.md#tests);
  `.github/workflows/ci.yml` runs them on every push and pull request.
- Because the repository is public, details of machines, accounts and test
  VMs go to the git-ignored `docs/lokal/`; the repository carries
  placeholders (decision of 2026-10-31). Test hosts are 192.0.2.x, and
  pictures show sample data. The maintainer's name stays where license and
  package data name the author. Commits already published are not rewritten,
  because tags, releases and build provenance depend on them.

<a id="wo-was-steht"></a>
## Where things are

- What the app does is in the [README](../README.md#what-it-does), the
  details for users in the English guides under [`guide/`](guide/install.md).
- [MVP and status spec](specs/2026-09-05-mvp-und-statuspunkt-design.md):
  scope, gates, status design, addenda of 2026-09-13, 2026-09-14 and
  2026-09-15.
- [UX overhaul](specs/2026-10-11-ux-ueberarbeitung-design.md) of 2026-10-11:
  clipboard, connection and self-healing, workspace, keyboard, settings, tmux
  3.6. It takes precedence over the older specs where it contradicts them
  (§4); §14 lists what is left out on purpose.
- [Dynamic grid and waiting lane](specs/2026-10-19-dynamisches-raster-design.md)
  of 2026-10-19: up to 9 tiles, limits per host, swapping, gap, motion,
  waiting lane, the load measurement (§12). It takes precedence over the
  older specs where it contradicts them (§11).
- [Standard socket spec](specs/2026-10-25-standard-socket-design.md) of
  2026-10-25: sessions on tmux's default socket (M3.1, since 0.2.2).
- [Android spec](specs/2026-10-27-android-design.md) of 2026-10-27 with its
  addenda: Android 7.0 and up, compact view and touch bar, target SDK 37.
- [Overall spec](specs/2026-07-25-agentbridge-design.md): transport, tmux,
  channel model; it applies where the MVP spec says nothing else.
- [UI v2 spec](specs/2026-09-05-ui-v2-design.md) with mockup, and the specs on
  [settings](specs/2026-09-14-einstellungen-geruest-design.md) and
  [colour choice](specs/2026-09-14-farbwahl-design.md). For behaviour (focus,
  resize, maximize, empty and error states) the
  [design system v1](specs/2026-07-27-agent-management-shell-designsystem.md)
  still applies.
- Plans under `plans/`: the [roadmap of 2026-11-23](plans/2026-11-23-fahrplan.md)
  with the trains after 0.3.6, the [train 2 ledger](plans/2026-12-07-train-2-ledger.md),
  the [implementation plan of 2026-10-26](plans/2026-10-26-review-umsetzung.md)
  (batch 9 done with PR #67) and the [Android plan](plans/2026-10-27-android.md)
  (device acceptance, Play). The [archive of this page](plans/2026-12-08-stand-archiv.md)
  keeps the decisions up to 2026-12-07 and the earlier checks. Finished
  plans, such as the roadmap of 2026-09-05 and the standard socket plan, are
  in the Git history.
- [Hand acceptance](abnahme-handarbeit.md): what only the real window can
  show, with a log.
- Measurement reports `messungen/messung-*.md`: those that specs, code and
  tests cite; raw data under `messungen/fixtures/`, the measuring helpers
  `scripts/m1-*` (evidence tools, not part of the product). Raw data and
  measuring scripts sometimes name commits of the private development
  history; this repository starts with an initial commit.
- Delivery under `release/`: the
  [license selection](release/license-selection.windows-x64.json) with the
  reports and inventories it binds, the shipped license texts, the installer
  tools' source archives and the installer and ZIP texts; also
  `THIRD_PARTY_LICENSES.md` in the root folder. The dated records of
  2026-09-12, the license selection and the inventory scripts under
  `scripts/` name commits of the private history as their origin; they are
  hash-bound and stay as they are.
- macOS delivery: [spec](specs/2026-10-25-macos-lieferung-design.md), the
  [macOS license selection](release/license-selection.macos-universal.json)
  with [report](release/license-macos-universal-2026-10-25.json) and inventory
  of 2026-10-25 (`scripts/release-license-select-macos.mjs`), built with
  `scripts/release-macos-artifacts.mjs`. `.github/workflows/packages.yml`
  builds, tests and publishes all installers; `scripts/release-notes.mjs`
  writes the release text.
- russh patch: [origin, scope and license](../vendor/russh/AGENTBRIDGE-PATCH.md)
  and the [patch report](reviews/2026-09-11-neutral/russh-channel-close-patch.md)
  on channel close. The library and integration tests of the embedded russh
  run in `.github/workflows/vendored.yml`.
- Pictures in the README, the link preview and the phone pictures of the
  store listing: `scripts/readme-images/render.mjs` renders the real
  interface with sample data into `docs/images/` and `fastlane/`, without a
  host and without a new dependency. The maintainer uploads the preview
  picture by hand under Settings → General → Social preview; there is no API.
- [`SECURITY.md`](../SECURITY.md): the reporting route and the assessment of
  known advisories. [`CONTRIBUTING.md`](../CONTRIBUTING.md): building, tests,
  live tests and the language rule.
