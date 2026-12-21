# aidevbridge: status and open points

**Status:** Version `0.3.18` of 2026-12-21 (tag `v0.3.18` on `c409791`, PR #166).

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
| 5 | M3 and Windows polish | open | Log file (Z3.10) built in train D ([spec](specs/2026-12-19-log-file-design.md)), shipped with 0.3.18; winget (Z3.11): the manifests for 0.3.18 are written and validated, those for 0.3.17 were tested by a silent install on the Windows test host ([publishing](winget-publishing.md)); left are the install from the README alone and the submission to `winget-pkgs`, which runs under the maintainer's account. Notes of the release review of 2026-12-21: the log's mode 0600 is set only when the file is created; two app instances rotating at the same moment can lose the previous file, and their lines cannot be told apart; a crash's `at=` names only the file, and a few file names occur twice. |
| 6 | Delivery and licenses | waived | The check of the setup EXE built with NSIS 3.13 is waived (note 7). |
| 7 | Real acceptance runs | waived | Closed by the maintainer on 2026-12-19 without a detailed run (note 7). The automated window run (P5) takes the appointment's place (D3 of the roadmap after 0.3.16). |
| 8 | Grid | open | The motion step (step 2) is still open and needs its own plan. |
| 9 | macOS | waived | The acceptance at the window of a Mac (macOS spec §9) is waived (note 7); the Mac parts of Z3.4 and Z3.7 would get the CI build and install test only, the window stays unverified. |
| 10 | Review of 2026-10-26 | done | Hand acceptance §10 is waived (note 7); U1 and U2 stand. The `#` rule and U5 stay as built (D4 of the roadmap after 0.3.16, 2026-12-19). |
| 11 | Android | deferred | The device test of `STALL_TIMEOUT` is waived (note 7); the Play Console steps wait for testers. |
| 12 | Dependencies | open | Vite 8.3.8 for GHSA-p4f5-76q4-ffq7 shipped with 0.3.17 (PR #152, train A1); Dependabot #23 is fixed. Jackson 2.18.11 (Z1.5) comes without a device test (D5). |
| 13 | Review of 2026-11-03, deferred | deferred | None until `IdentityAgent` (Z3.4) or Linux packages (Z4.8) bring it back; the macOS part is hand acceptance §11 step 5. |
| 14 | Review of 2026-11-07 | open | Removing an old host key in the desktop app is built ("Remove old key", Z3.8, train D, PR #159, [spec](specs/2026-12-19-remove-old-host-key-design.md)); shipped with 0.3.18. The wildcards come next; the removal keeps pattern lines until then. Lines with an invalid marker (`@revoked,host`) are skipped as in OpenSSH since 2026-12-20 ([measurement](messungen/messung-2026-12-20-openssh-invalid-marker.md)), and a refusal by a `@revoked` line offers no removal. Open: a host known only by a `@revoked` line of the presented type for another key is refused, where OpenSSH asks (older design, the maintainer decides). Notes of the release review of 2026-12-21: the refusal reason looks only at the key type presented, so with a `@revoked` line next to a plain line a removal can help where no button is offered, or the button helps nothing; lines are split on any whitespace, also Unicode spaces, where OpenSSH splits on space and tab (unmeasured, older than 0.3.18); the symbolic-link test runs only on Unix; two saved hosts with the same host and port share one refusal mark, so the second removal says to connect first; a double Enter after "Remove key" can start a connection before the rewrite, and the next removal then finds nothing. |
| 15 | Review of 2026-11-10 | open | A host key of another type is refused as by OpenSSH, "Trust and continue" is locked for 0.7 s, and `known_hosts` is read again before the append (Z3.12, train D, [measurement](messungen/messung-2026-12-19-openssh-other-key-type.md)); shipped with 0.3.18. The GitHub setting "Keep my email addresses private" is on since 2026-12-08. Note of the release review of 2026-12-21: the `sk-*` key types count as known for the refusal but are never negotiated, so a host known only by such a line is refused instead of asked. |
| 16 | Review of 2026-11-13 | open | Shift+F10 with "Screen reader support" stays as it behaves today (D4); the screen reader test is waived (note 7). Left: the low-priority items of the note. |
| 17 | Sidebar and backgrounds (spec 2026-11-14) | waived | The six window checks of spec §7 (hand acceptance §12) are waived (note 7). |
| 18 | Status display and host toolbar (spec 2026-11-14) | waived | The window checks of spec §8 are waived (note 7). |
| 19 | First run (spec 2026-11-15) | waived | The five window checks of spec §10 (hand acceptance §12) are waived (note 7). |
| 20 | CodeQL for Rust | done | Own workflow since PR #130 (2026-12-10); of the first 19 Rust alerts, PR #132 fixed the one in shipped code and the other 18 are closed with a reason (see the note). |
| 21 | Review of 2026-11-28 | open | Two test gaps and a latent Windows case are left; option C needs its own spec. |
| 22 | "New session" dialog (spec 2026-12-06) | open | The checks at the real window, on an Android device and with a screen reader are waived (note 7); the dot-name rule (spec §9 item 5) stays as built (D4). Left: the test gaps of the note. |
| 23 | Hosts on macOS and Windows (spec 2026-12-12) | open | Shipped with 0.3.14. Windows hosts work through psmux 3.4.0 and one PowerShell worker per connection (PR #139, spec §10): the session list with Claude's status, folders, a new folder, a new session, a terminal by name, ending a session, and the host check. Since PR #146 the host check warns about an SSH account with administrator rights instead of blocking it, and no command refuses such an account (spec §5, §10.5; the maintainer's decision of 2026-12-14). macOS hosts work as Linux hosts do, with the process facts from `ps` and `lsof` (PR #140 and #145, spec §11 and §12); the start time to the second was accepted on 2026-12-14. tmux 3.8 and 3.8a are measured versions (PR #144). The texts, the README and the host guide name all three systems (PR #146). A final check on 2026-12-14 (PR #148, spec §13, [report](messungen/messung-2026-12-14-host-platforms-final-check.md)) ran everything again on all four test hosts, also on the tmux 3.3a VM that was missing for phases 3b and 4, and fixed six findings, five in the app and one in a test, shipped with 0.3.15: on Windows a program installed after the connection began was not found (psmux after "Check again"), and an ended program whose child kept its output open could cost the worker; on macOS the scripts found `ps`, `date` and `lsof` through the account's `PATH`, the pane details took longer than their second from about eight panes on, and the host check tested `TMPDIR` for the socket folder; the stall test now fills the ack window on a Mac, where the guard works. The hand acceptance with keyboard and screen reader on both systems is waived (note 7). Open: the attach confirmation and the history when a Windows terminal opens; Codex and Grok on Windows; Apple silicon and Homebrew's tmux; a password or ssh-agent sign-in on a Mac or a Windows host; the review notes at the report's end (the worker's own operations without a time limit on the host, the worker's slot, its start line, session options set once). Since 2026-12-19 the social preview, the Play feature graphic, the store descriptions and the repository description name all three systems as well; the social preview is uploaded by hand in the repository settings. See the [plan](plans/2026-12-12-host-platforms.md). |
| 24 | Links over several rows | waived | OSC 8 links on tmux 3.6, shipped with 0.3.13; the Ctrl+click on a wrapped link in the app window by hand is waived (note 7). |
| 25 | Appearance: six themes (spec 2026-12-14) | done | Shipped with 0.3.16 (PR #150). The decisions of [spec](specs/2026-12-14-appearance-themes-design.md) §2 are the author's; the maintainer let the work merge and ship without answering them one by one, and kept them as shipped on 2026-12-19 (D4). The hand check of the page and the five new terminal palettes (hand acceptance §1 and the Narrator step) is waived (note 7). |
| 26 | Shift+Enter | done | Shift+Enter sends `ESC CR`, so Claude Code and Codex start a new line (PR #153, shipped with 0.3.17). Measured on all four test hosts; the maintainer chose `ESC CR` (see the note). |
| 27 | Newest tmux versions (train B) | open | tmux 3.5a, 3.6a, 3.6b and 3.7 to 3.7c are measured on a fresh CI runner and admitted, each for its exact `tmux -V` answer (PR #156, [report](messungen/messung-2026-12-19-tmux-newest.md)); with them every release from 3.5a on counts. The tmux packages of Debian 13, Ubuntu 24.04 and 26.04, Fedora 44, Alpine and Arch answer with a measured version. Shipped with 0.3.18. The live run of main on all four test hosts and in the app passed on 2026-12-20 ([report](messungen/messung-2026-12-20-live-run-main.md)). Open: OSC 8 links with these versions. Note of the release review of 2026-12-21: the attach asks for links by the installed `tmux -V`, so an installed 3.6 asks a default-socket server of 3.5a to 3.7c for them, as it has asked a 3.8 or 3.3a server since 0.3.17. |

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
  2 × 1 MB, host IDs and error codes only) is built
  ([spec](specs/2026-12-19-log-file-design.md)): it logs codes, connects and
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
  not used by this workspace) still names the old versions. Dependabot #23
  of 2026-12-17: Vite 8.3.6, GHSA-p4f5-76q4-ffq7, critical. It hit only a
  Vite dev server that the network can reach, here only while
  `TAURI_DEV_HOST` is set (`tauri android dev`). PR #152 (2026-12-19)
  updated Vite to 8.3.8 and rolldown to 1.2.19, with the license records
  rebound; the built frontend stayed byte for byte the same, and Dependabot
  marked #23 fixed. Open:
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
- **15.** Since train D the app refuses a host key of another type as a
  changed key, as OpenSSH does (`check_hostkeys_by_key_or_type`, measured
  with OpenSSH 10.6p2 and 9.5p2); the limit is gone from
  [`SECURITY.md`](../SECURITY.md). The session list has 60 s per walk and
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
    3DES ones as "won't fix", each with a comment that points here. The
    two that PR #145 brought on 2026-12-14 (#53 and #54, fixed nonces in
    `russh_transport/operation_tests.rs`, a `#[cfg(test)]` module) were
    closed as "used in tests" on 2026-12-15 by the rule below. No alert is
    open.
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
  after "denied" that nothing was created. Spec §9 item 5, a leading dot
  that switches on "Show hidden entries" by itself, stays as built (D4 of
  the roadmap after 0.3.16, 2026-12-19).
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
  - **Still to check:** a Ctrl+click in the app window, by hand (waived on
    2026-12-19, note 7).
- **26.** Reported by the maintainer on 2026-12-19: in a session, Shift+Enter
  sends the message, where a native terminal starts a new line.
  - **Cause:** xterm.js 6.0.0 encodes Enter as CR whether Shift is held or
    not; only Alt gives `ESC CR`. The key handler in `src/terminal.ts`
    (`attachCustomKeyEventHandler`) passed Shift+Enter on unchanged, so the
    agent saw a plain Enter.
  - **Measured** on the Linux VMs (tmux 3.3a, 3.6), the test Mac (tmux 3.8)
    and the Windows test host (psmux 3.4.0), see
    `docs/messungen/messung-2026-12-19-shift-enter.md`. `ESC CR` and a line
    feed both start a new line in Claude Code and Codex; elsewhere neither
    is harmless everywhere (vi leaves insert mode on `ESC CR`, nano runs
    Justify on a line feed, bash runs the line on a line feed).
  - **Decided:** the maintainer chose `ESC CR` everywhere on 2026-12-19, the
    sequence Claude Code's `/terminal-setup` binds.
  - **psmux:** 3.4.0 drops the ESC of an `ESC CR` that follows other bytes
    of the same write, so the app sends `ESC CR` as an input of its own.
  - **App window:** a debug build against the Windows host, with CDP key
    events: seven Shift+Enter presses right after typed letters all arrived
    as Alt+Enter, and Claude Code kept two lines unsent.
  - **Still to check:** a physical keyboard, WKWebView and Android; Codex on
    the Mac and on Windows.

## Last check

At release 0.3.18 (2026-12-21, tag `v0.3.18` on `c409791`, PR #166):
- The content is #156 (tmux 3.5a to 3.7c, point 27), #157 (the log file,
  point 5), #158 (a host key of another type, point 15), #159 ("Remove old
  key", point 14) and #160 (invalid markers). The maintainer gave the go for
  the release and the tag on 2026-12-21, after a final review.
- The live run of `main` at `2490b76` on all four test hosts and in the app
  window passed on 2026-12-20 (`docs/messungen/messung-2026-12-20-live-run-main.md`);
  after it only the version, texts, a test and the fix below changed.
- Four independent reviewers read `v0.3.17..993b500`, one area each:
  `known_hosts.rs` (#158, #159 and #160 together), the flow from refusal to
  removal to the next question, the log file, and the tmux admission with
  the update from 0.3.17. None found a blocker. One finding was fixed before
  the tag: after "Remove old key" a password host started no attempt and
  its notice said only "Password required"; it now says that the old key
  was removed and asks for the password. The removal tests now also check
  the backup and that no temporary copy is left. The other findings are
  notes in points 5, 14, 15 and 27.
- On the release head `89c1672` cargo fmt, clippy, 869 library tests,
  5459 unit tests, 290 script tests, the version check and the license
  check were green, and so were the dry runs with **release** (Packages
  50844295855, Android 50844301732) and the audit (50844307999). The
  Packages dry run got no macOS arm64 runner within 15 minutes and passed
  at its second attempt unchanged. The merge commit has the same tree as
  that head. Both tag runs (Packages 50851033353, Android 50851033350)
  were green at the first attempt.
- The six release assets are consistent: the checksums in the text, the
  API and the `.sha256` file match the downloaded files, the attestations
  name the tag and `c409791`, the APK has versionCode 3018 and the known
  certificate. The Play upload was skipped (no service account).
- Two fact checks of the release texts on 2026-12-20 found no false
  sentence about the app; the imprecise ones were fixed in the release
  pull request.
- Not checked: the password and agent sign-in and an RSA key in the live
  run, so the fix for password hosts ran only in a unit test and never in
  a window; the acceptance suite against the Windows host; the app window
  on macOS and Android; the install from the README alone; OSC 8 links
  with tmux 3.5a to 3.7c. The texts changed on 2026-12-21 (the sentence on
  password hosts, 1 MiB) had no fact check; the sentence on password hosts
  was made exact afterwards, and the published "What's new" still says "a
  password host asks for its password first", which holds for saved
  hosts.

At release 0.3.17 (2026-12-19, tag `v0.3.17` on `fb84233`, PR #154):
- The content is #152, Vite 8.3.8 for GHSA-p4f5-76q4-ffq7 (point 12), and
  #153, Shift+Enter as `ESC CR` (point 26). The maintainer gave the go for
  the release and the tag on 2026-12-19.
- On the release branch the typecheck, 5441 unit tests, 290 script tests and
  the build were green. #153 was measured on four test hosts and in the app
  window on Windows (`docs/messungen/messung-2026-12-19-shift-enter.md`).
- The audit and the dry runs with **release** on the head `9c3ed0c`
  (Packages 50495111917, Android 50495114207, Audit 50495116845) were
  green. The merge commit has the same tree as that head. The tag runs
  (Packages 50497513676, Android 50497513674) and every run on `main` at
  `fb84233` were green. Both Android dry runs and the Android tag run first
  failed because Maven Central answered 429 (too many requests) while Gradle
  resolved the Kotlin plugin; each passed at its second attempt unchanged.
- The six release assets are consistent: checksums in the text, the API and
  the `.sha256` file match the downloaded files, five attestations for the
  tag and `fb84233`, APK versionCode 3017 with the known certificate. The
  Play upload was skipped (no service account).
- Two neutral fact checks of the release texts, one against the code, the
  tests and the fixtures and one as a reader, found one false sentence:
  that Shift+Enter with Ctrl went to the terminal as before. Ctrl+Shift+Enter
  is an app chord and never reached it; the changelog, the spec addendum and
  the report were corrected. Sentences that said more than the evidence now
  name which Claude Code version ran on which host, that the hosts were
  measured outside the app, the gap left on Windows hosts and what vi does
  next; the store texts no longer claim a native terminal or a tried Android
  device.
- Not checked: a physical keyboard, the window of the 0.3.17 packages on
  macOS and Android, Codex on macOS and Windows hosts.

At release 0.3.16 (2026-12-15, tag `v0.3.16` on `cf55434`, PR #151):
- The content is #150, the six appearance themes (point 25). The
  maintainer asked on 2026-12-14 to plan a new release with it and gave the
  go for the tag on 2026-12-15.
- Before the release pull request was merged, on `main` after #150
  (`f599c62`): the typecheck, 5423 unit tests, 290 script tests and the
  build were green.
  No Rust file changed, so there was no live run against a host; CI ran the
  cargo checks.
- The audit and the dry runs with **release** on the head `9091cfe`
  (Packages 49398258480, Android 49398265353, Audit 49398272081) were
  green. The merge commit has the same tree as that head, so the dry runs
  cover the tagged content. The tag runs (Packages 49475979240, Android
  49475979334) and every run on `main` at `cf55434` were green at the first
  attempt.
- The six release assets are consistent: checksums in the text, the API and
  the `.sha256` file match the downloaded files, five attestations for the
  tag and `cf55434`, APK versionCode 3016 with the known certificate. The
  Play upload was skipped (no service account).
- Two neutral fact checks of the release texts, one against the code and
  the tests and one as a user, found nothing false about what ships, but
  sentences that said more than the evidence: the texts now say that a
  change of theme also changes the accent, that the contrast figures are
  calculated, that the screen reader line was not run with a screen reader,
  that the page fits without scrolling only at the default window size,
  and which part of Claude Code's colours a theme does not reach.
- Not checked: the real window with the 0.3.16 packages (WebView2,
  WKWebView, Android), the maintainer's look at the Appearance page, a
  screen reader, a Windows contrast theme, real agents in the new palettes.

At release 0.3.15 (2026-12-14, tag `v0.3.15` on `d737a0c`, PR #149):
- The content is #148, the final check of macOS and Windows hosts described
  below, with its five fixes in the app. The maintainer asked for this
  release on 2026-12-14.
- The audit and the dry runs with **release** on the head `29f666c`
  (Packages 49361736143, Android 49361742608) were green, and so were the
  tag runs (Android 49371226878 at the first attempt, Packages 49371226899
  at the fourth). GitHub had no macOS runner for a job several times that
  evening and cancelled it after a quarter of an hour: the macOS build of
  the dry run once, the macOS build of the tag run twice and its install
  test on Apple silicon once, and `rust (macos)` on `main`. Each time
  only the jobs that had not run were repeated, so every package was built
  once. The Android build stopped three times earlier that day on "429 Too
  Many Requests" from Maven Central and passed when repeated.
- The six release assets are consistent: checksums in the text, the API and
  the `.sha256` file, five attestations for the tag and `d737a0c`, APK
  versionCode 3015 with the known certificate. The Play upload was skipped
  (no service account).
- Two neutral fact checks of the release texts, one against the code and
  the measurements and one as a reader, found claims that said more than
  was measured or read, fixed before the dry runs: the read of titles and
  programs covers each session's active pane, not all panes; only the
  status of a running Claude is independent of it; the Windows worker
  searches again after a miss, not on every request; what was shown with a
  stand-in or on the development PC is named as such; the store texts leave
  out Claude Code, which was not measured.
- No new live run for the release head: it differs from the code validated
  in #148 only in the version places, the texts, the license selections,
  the pictures and one comment.
- Not checked: the real window with the 0.3.15 packages, an Android device,
  a screen reader.

After release 0.3.14, a final check of the macOS and Windows hosts
(2026-12-14, PR #148, on `c8c5854` and then on the PR's code):
- Before any change: the seven live suites and the acceptance suite on the
  Linux VMs with tmux 3.3a and 3.6, 49 of 49 and 11 of 11 each; on the test
  Mac 48 of 49 (the stall test) and 11 of 11, and Claude's status; on the
  Windows test host the live suite as the standard account, with Claude's
  status "idle" for the first time, and as the administrator account.
- Two neutral reviews, one per system, read the code. Each finding was
  measured before it was acted on; six led to a change (point 23), the rest
  are in the [report](messungen/messung-2026-12-14-host-platforms-final-check.md).
- After the changes: 49 of 49 and 11 of 11 on each of the three Unix hosts,
  Claude's status on the Mac, 2 of 2 for each Windows account; `cargo fmt`,
  clippy and the whole hermetic suite on the development PC.
- The app itself ran in its real window against the Windows test host:
  first run with psmux off the account's `PATH`, "Check again" after it
  was back, Save host, folder tree, new folder, new session, Claude's
  status "Idle", close and reopen, End session, and the administrator
  account's warning with "Save host" still offered.
- Not checked: a password or ssh-agent sign-in, Apple silicon and
  Homebrew's tmux as hosts, "Busy" on Windows in the app, a screen reader,
  an Android device.

At release 0.3.14 (2026-12-14, tag `v0.3.14` on `a30914b`, PR #147):
- The content is #144 (tmux 3.8 and 3.8a), #145 (macOS phase 3b) and #146
  (texts, and a warning instead of a block for Windows administrator
  accounts). The maintainer decided the four open points of point 23 on
  2026-12-14: the start-second check on macOS, the texts, warn only, and
  this release.
- The audit on the release head, the dry runs with **release** on the head
  `87b16c0` (Packages 49287251361, Android 49287258196) and the tag runs
  (Packages 49290569309, Android 49290569180) were green at the first
  attempt. The six release assets are consistent: checksums in the text,
  the API and the `.sha256` file, five attestations for the tag and
  `a30914b`, APK versionCode 3014 with the known certificate. The Play
  upload was skipped (no service account).
- Two neutral fact checks of the release texts, one against the code and
  one against the measurement reports, found real gaps, fixed before the
  dry runs: Homebrew's tmux, Apple silicon, other logins and the stall guard
  on a Mac were not named as unmeasured; the winget line did not pin psmux
  3.4.0; the texts did not say that a Windows host shows only Claude's
  status and no plain psmux sessions.
- Live runs: on the test Mac (tmux 3.8) every live suite but the stall test,
  the acceptance 11 of 11 and the new Claude status test; on the tmux 3.6
  VM all live suites and the acceptance 11 of 11; on the Windows test host
  the live suite as the standard and the admin account. The tmux 3.3a VM
  could not be reached, so nothing ran there.
- The app itself ran against the test Mac (spec §12.7): first run, host
  check, Save host, folder tree, new session, Claude's status, close and
  reopen with the history above the screen, End session.
- Not checked: the real window with 0.3.14, an Android device, a screen
  reader, Apple silicon and Homebrew's tmux. `docs/images/social-preview.png`
  still says "Linux hosts". Earlier checks are in the
  [archive](plans/2026-12-08-stand-archiv.md) and the history of this page.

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
