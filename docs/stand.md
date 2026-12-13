# aidevbridge: status and open points

**Status:** Version `0.3.13` of 2026-12-13 (tag `v0.3.13` on the merge commit of the release pull request).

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
step), `deferred` or `done`.
Train 2 (comments and docs in English) finished on 2026-12-08; the
[train 2 ledger](plans/2026-12-07-train-2-ledger.md) keeps what is left for
a later decision and its findings 1 to 30. The code freeze that began on
2026-12-07 ended on 2026-12-09 after release 0.3.11, on the maintainer's word. The packages Z3.x and Z4.x
are in the [roadmap](plans/2026-11-23-fahrplan.md).
The full German text of each point, as of 2026-12-08, is in the
[archive](plans/2026-12-08-stand-archiv.md), with the decisions and checks.

| No. | Topic | Status | Next step |
| --- | --- | --- | --- |
| 1 | M1 gate | done | Passed automatically on 2026-10-23, reported at the window on 2026-10-24. |
| 2 | First release and repository security | done | `v0.2.0` on 2026-10-22; nothing open. |
| 3 | Status source | done | Grok is measured again only if it comes back. |
| 4 | M2 gate (reconnect) | done | Accepted on 2026-10-24; self-healing only for keys and ssh-agent. |
| 5 | M3 and Windows polish | open | Log file (Z3.10) and winget (Z3.11) in train 3. |
| 6 | Delivery and licenses | hands | The maintainer checks the setup EXE built with NSIS 3.13. |
| 7 | Real acceptance runs | hands | The hand check appointment (roadmap section 5), hand acceptance §12 first. |
| 8 | Grid | open | The motion step (step 2) is still open and needs its own plan. |
| 9 | macOS | hands | The acceptance at the window of a Mac (macOS spec §9). |
| 10 | Review of 2026-10-26 | hands | Hand acceptance §10; the maintainer may still object to U1 and U2 and confirm the `#` rule. |
| 11 | Android | hands | A device test of `STALL_TIMEOUT`; the Play Console steps wait for testers. |
| 12 | Dependencies | open | p521 0.14.1 (RUSTSEC-2026-0662) shipped with 0.3.12; Jackson 2.18.11 (Z1.5) waits for a device test of the APK. |
| 13 | Review of 2026-11-03, deferred | deferred | None until `IdentityAgent` (Z3.4) or Linux packages (Z4.8) bring it back; the macOS part is hand acceptance §11 step 5. |
| 14 | Review of 2026-11-07 | open | Removing an old host key in the desktop app (Z3.8) comes before the wildcards. |
| 15 | Review of 2026-11-10 | open | The strict rule for a host key of another type (Z3.12) comes before winget. The GitHub setting "Keep my email addresses private" is on since 2026-12-08. |
| 16 | Review of 2026-11-13 | decision | The maintainer decides Shift+F10 with "Screen reader support", best after a real screen reader test. |
| 17 | Sidebar and backgrounds (spec 2026-11-14) | hands | The six window checks of spec §7 (hand acceptance §12). |
| 18 | Status display and host toolbar (spec 2026-11-14) | hands | The window checks of spec §8. |
| 19 | First run (spec 2026-11-15) | hands | The five window checks of spec §10 (hand acceptance §12). |
| 20 | CodeQL for Rust | done | Own workflow since PR #130 (2026-12-10); of the first 19 Rust alerts, PR #132 fixed the one in shipped code and the other 18 are closed with a reason (see the note). |
| 21 | Review of 2026-11-28 | open | Two test gaps and a latent Windows case are left; option C needs its own spec. |
| 22 | "New session" dialog (spec 2026-12-06) | hands | Check it at the real window, on an Android device and with a screen reader; the dot-name rule (spec §9 item 5) awaits a decision. |
| 23 | Hosts on macOS and Windows (spec 2026-12-12) | open | Step 1a (detection in the host check) merged as PR #134; step 1b (the session list per connection) merged as PR #135; the [measurement of the Windows command layer](messungen/messung-2026-12-12-windows-command-layer.md) merged as PR #136. Since PR #139 (merged as 57af2d9 on 2026-12-13, not released yet), Windows hosts work through psmux: session list, status with Claude, folders, new folder, new session, terminal, end, and the host check, each through a PowerShell worker per connection (spec §10). Instead of the traits of step 1c, each command branches after the probe, so the Linux lines stay as they are. Live on the Windows test host as the admin account and as a standard account, and the Linux live and acceptance suites on both VMs (spec §10.6). The host check blocks an SSH account with administrator rights (spec §5), and since PR #142 (merged as bc6c0f8 on 2026-12-13) every other Windows command refuses such an account too, also on a host saved without a passing check (spec §10.5). A run in the app itself passed from the first run to ending a session (spec §10.6). Open: the attach confirmation, the hand acceptance with keyboard and screen reader, README and guide (phase 4). Since PR #140 (merged as 45cf1e4 on 2026-12-13, not released yet), macOS hosts work by name only, with the macOS `PATH` in front of every line (spec §11); phase 3b (attach identity, history, status) is open. The [gaps measurement](messungen/messung-2026-12-13-platform-gaps.md) (PR #141, fixture fix #143) gives the `ps` source for each field of the `/proc` stamp on the Mac, tmux 3.8's client row, the keychain over SSH, and psmux 3.4.0's literal `-c` folder and targets by `$id`. Open decisions for the maintainer: block or warn for administrator accounts, the design of phase 3b, how to release newer tmux versions, the history when a Windows terminal opens, and Claude Code on the test Mac and for the standard Windows account. The first run text `firstRun.checked.system` still says that macOS hosts are not supported; its new wording is the maintainer's decision and is needed before a release. On 2026-12-13 the maintainer chose the wording of 0.3.13: Windows "in the works", macOS "not supported yet". See the [plan](plans/2026-12-12-host-platforms.md). |
| 24 | Links over several rows | hands | OSC 8 links on tmux 3.6, shipped with 0.3.13: Ctrl+click on a wrapped link in the app window by hand (see the note). |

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
  ([limits](guide/limits.md)). Open: the log file (E12: settings folder,
  2 × 1 MB, host IDs and error codes only), a global diagnostic text, winget,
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
  42 colour themes, §10 to §12). The open points of the UI v2 gate
  ([spec](specs/2026-09-05-ui-v2-design.md) §17): WebGL under 10 minutes of
  flooding, 125 and 150 % scaling, a colour change with running tiles, a real
  first run, the keyboard in the fingerprint and session dialogs; its density
  point is given up (see 18). A second computer: install from the README only,
  sign in with `id_rsa`, ed25519 and password, a session started by hand with
  status, uninstall.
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
  ([measurement](messungen/messung-2026-10-26-tmux-cwd-format.md)) awaits his
  confirmation; tmux 3.1 to 3.3 are unmeasured (Z3.1), and the hand acceptance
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
  not used by this workspace) still names the old versions. Open:
  Jackson 2.15.3 on Android (not reachable,
  [`SECURITY.md`](../SECURITY.md)); Tauri v3 and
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
  CHANGELOG entries per pull request; the approval for `android-release`;
  split `main.ts` into controllers with teardown; one error type for the
  commands; `IdentityAgent` (Z3.4); Linux packages (Z4.8); test hosts with
  more tmux versions and shells (Z3.1).
- **15.** The app asks about a host key of another type where OpenSSH
  refuses (`check_hostkeys_by_key_or_type`; a limit in
  [`SECURITY.md`](../SECURITY.md)). The session list has 60 s per walk and
  15 s per command since 2026-11-16
  ([measurement](messungen/messung-2026-11-16-shell-ausgabe-und-listenfrist.md));
  the concurrent call (Z3.2) needs a measurement on tmux 3.0, 3.3a, 3.4 and
  3.6. "Screen reader support" and the phone view are not checked on real
  hardware. Merge commits carry the maintainer's own address. Parked:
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
  The three unstyled classes went with PR #129; `frozenHostId` stays as the
  flag "a press is running" for the held-back redraw. Also open:
  - `sidebar-rail.ts` repeats the host state mapping of `hostIndicator` and,
    a third time, the focused tile's host lookup; and it still renders in the
    compact view, where the stylesheet hides it.
  - Given up: the UI v2 density gate (four hosts, twenty sessions under
    760 px); with a toolbar per host it takes about 850 px (spec §5).
  - Contrast theme: the word carries the state; the focused tile's row shows
    only the shape, so there only "Idle" and "Unknown" stay visible.
  - Not built (spec §7): other words ("Needs input", "Working"), motion on
    "Busy", a stripe on waiting tiles, an overview row, a status filter.
- **19.** Shipped with 0.3.6 ([spec](specs/2026-11-15-erststart-design.md)).
  The phone key bar without an open terminal is Z3.9. The tmux line of the
  host check follows the backend's rule since PR #131 (`tmux_ok`). Small
  items: "Check again" on a dead connection should offer only
  "Back"; `MethodNotOffered` compares strings; the password field shows after
  any agent `auth_rejected`.
- **20.** The default setup cannot take Rust (the API allows only actions,
  c-cpp, csharp, go, java-kotlin, javascript-typescript, python, ruby and
  swift). On 2026-12-10, on the maintainer's yes ("test and validate, take it
  back if it was not sensible"), the default setup was switched off and PR
  #130 merged (d165e6b): `.github/workflows/codeql.yml` analyses actions,
  JavaScript/TypeScript and Rust without a build, with the default setup's
  categories and query suite. Checked on the first run on `main`: all three
  analyses uploaded without error; JavaScript/TypeScript kept its 27 results,
  and the 27 dismissed alerts stayed dismissed; Rust took 9 minutes. The Rust
  extractor reads 63 of the 65 files under `src-tauri` without error (2 with
  one unexpanded `println!` each); the 94 files of `vendor/russh` only
  without semantic analysis, because their `Cargo.toml` is not a workspace
  member.
  - The first Rust run opened 19 alerts (#34–#52), 18 of them in tests or
    in code our build does not compile:
    12 in our tests (cleartext logging of test passwords and panic
    messages, test nonces, the deliberately wrong VM password); 6 in
    `vendor/russh`: 2 register 3DES behind the feature `cipher-3des`, which
    our build does not enable (`cargo tree -i des --target all` finds no
    `des`), 4 are in its tests (3DES, fixed keys and IVs). The one in shipped
    code is #34, `fresh_attach_nonce` in `commands.rs`, on the path that
    opens a terminal: the value is a correlation tag for the attach
    wrapper's `W` line, not a secret (the app passes it to the host as an
    argument of the wrapper), and the flagged hard-coded value is the `0`
    fallback for a clock before 1970. On 2026-12-12, on the maintainer's
    yes: PR #132 takes the tag from 128 random bits, and CodeQL closed #34
    as fixed; the 16 test alerts are closed as "used in tests", the two
    3DES ones as "won't fix", each with a comment that points here. No
    alert is open.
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
  - Test gaps: object fields in the IPC contract test,
    `a_stalled_session_does_not_take_the_whole_connection_down`.
  - Found in the review of PR #128 (older): russh reads only AES-128-CBC in a
    legacy encrypted PEM key; a key with DES-EDE3-CBC or AES-256-CBC (for
    example PuTTYgen's plain RSA export) is parsed as plain PKCS#1 and gets a
    misleading message.
- **22.** Variant A and "New folder"
  ([spec](specs/2026-12-06-sitzungsdialog-design.md) §10) shipped with 0.3.10;
  the maintainer accepted it in a browser preview, and it was checked at a
  real host on 2026-12-06. The `denied` branch runs only in Ubuntu CI. Not
  built: variant B, the other dialogs, placing the app's key on the host (§7).
  The host test cleans up only when all assertions hold and does not check
  after "denied" that nothing was created. Open decision (spec §9 item 5): a
  leading dot switches on "Show hidden entries" by itself, never discussed.
- **24.** Reported by the maintainer on 2026-12-12 and
  [measured](messungen/messung-2026-12-12-umbrochene-links.md) the same day.
  - **Cause:** Claude Code breaks a long URL into rows itself, so xterm sees
    separate rows, and the WebLinks addon finds only the piece in the row
    under the pointer. A soft wrap is not affected.
  - **What Claude Code already sends:** an OSC 8 link with the full URL. tmux
    3.6 forwards it only to a client with the terminal feature `hyperlinks`,
    which the app does not request yet.
  - **The ways to choose from:**
    - OSC 8: the client asks tmux for `hyperlinks`, and `linkShowsTarget`
      joins the pieces of a link over several rows. This works only on tmux
      3.4 or later.
    - Also a guess from the text for tmux 3.3a and programs without OSC 8.
      It can join a URL with the next row's first word.
  - **Chosen:** the OSC 8 way, the same day, measured on both hosts with
    the change (addendum of the note). The text guess is not built: the
    maintainer decided on 2026-12-12 that tmux 3.3a needs no way of its own
    and that the app aims at the newest tmux versions.
  - **Limits of the change:**
    - Only a host whose `tmux -V` says 3.6 gets `-T hyperlinks`. 3.4 also
      forwards OSC 8, but is not measured with it. Versions the app has not
      measured (`docs/guide/hosts.md`) list their sessions by name only and
      so never use the bound attach.
    - The attach by name, used only when the list could not bind a session,
      stays without `-T`.
    - xterm still underlines only the row under the pointer; its tooltip
      names the full target.
    - A break inside the host name asks first.
    - A later row that reads like a host name without a scheme still
      counts; the first row shows the real host.
  - **Still to check:** a Ctrl+click in the app window, by hand.

## Last check

At release 0.3.13 (2026-12-13, tag `v0.3.13` on `a227c93`, PR #138):
- Windows hosts do not connect yet (step 1c and phase 2 of point 23 are
  still to come); 0.3.13 recognizes and refuses them. The wording of point
  23, decided on 2026-12-13 (Windows "in the works", macOS "not supported
  yet"), went into the release pull request.
- The audit on the release head, the dry runs with **release** on the head
  `31ad743` (Packages 49098627653, Android 49098630682) and the tag runs
  (Packages 49099991839, Android 49099991819) were green at the first
  attempt. The six release assets are consistent: checksums in the text, the
  API and the `.sha256` file, five attestations for the tag and `a227c93`,
  APK versionCode 3013 with the known certificate. The Play upload was
  skipped (no service account).
- Two neutral fact checks of the release texts found real errors and were
  fixed before the dry runs: a macOS host's list worked before and a terminal
  there could fail, not did; the host check still sends `tmux -V` to a macOS
  host; "tmux 3.6" means the exact answer; the link fix needs a program that
  sends links. The store texts leave out the link fix, which needs Ctrl+click.
- Live run of the release head's code on both test VMs: 863 of 863 and the
  acceptance 11 of 11 on each. Skipped: password (no password set) and
  ssh-agent (service not running). The test sockets were removed by literal
  path; the tests touched no session outside their own sockets.
- Not checked: the real window with 0.3.13 (point 24's Ctrl+click), an
  Android device, a screen reader. The app's macOS sentence says terminals
  can't open there, but a tmux the app has not measured (such as Homebrew's)
  would open by name; the wording is a follow-up for point 23. Earlier
  checks are in the [archive](plans/2026-12-08-stand-archiv.md) and the
  history of this page.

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
