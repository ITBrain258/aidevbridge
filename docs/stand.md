# aidevbridge: status and open points

**Status:** Version `0.3.10` of 2026-12-06 (tag `v0.3.10` on the merge commit of the release pull request).

What each release brought is in the [CHANGELOG](../CHANGELOG.md). `main` is
protected by a ruleset; pure docs may go straight to `main` since 2026-11-15.
Push, tag and release are the maintainer's decision each time. The repository
has been public since 2026-10-22 and starts with a single initial commit;
versions 0.1.1 and 0.1.2 were private, under the name agentbridge.

## Open points

The numbers stay: code, workflows and other documents cite them. Status is
one of `open`, `decision` (waits for the maintainer's decision), `hands`
(waits for the maintainer's hands: a hand check, a console click, an admin
step), `deferred`, `upstream` (waits for a project outside) or `done`.
Train 2 (comments and docs in English, with a code freeze since 2026-12-07)
is tracked in the [train 2 ledger](plans/2026-12-07-train-2-ledger.md); the
packages Z3.x and Z4.x are in the [roadmap](plans/2026-11-23-fahrplan.md).
The full German text of each point, as of 2026-12-08, is in the
[archive](plans/2026-12-08-stand-archiv.md), with the decisions and checks.

| No. | Topic | Status | Next step |
| --- | --- | --- | --- |
| 1 | M1 gate | done | Passed automatically on 2026-10-23, reported at the window on 2026-10-24. |
| 2 | First release and repository security | done | `v0.2.0` on 2026-10-22; nothing open. |
| 3 | Status source | done | Grok is measured again only if it comes back. |
| 4 | M2 gate (reconnect) | done | Accepted on 2026-10-24; self-healing only for keys and ssh-agent. |
| 5 | M3 and Windows polish | open | Log file (Z3.10) and winget (Z3.11) in train 3. |
| 6 | Delivery and licenses | hands | The maintainer checks the setup EXE built with NSIS 3.13; `rebind-own` before the next release. |
| 7 | Real acceptance runs | hands | The hand check appointment (roadmap section 5), hand acceptance §12 first. |
| 8 | Grid | open | The motion step (step 2) is still open and needs its own plan. |
| 9 | macOS | hands | The acceptance at the window of a Mac (macOS spec §9). |
| 10 | Review of 2026-10-26 | hands | Hand acceptance §10; the maintainer may still object to U1 and U2 and confirm the `#` rule. |
| 11 | Android | hands | A device test of `STALL_TIMEOUT`; the Play Console steps wait for testers. |
| 12 | Dependencies | open | Merge serde_json 1.0.157 (PR #119); Jackson 2.18.11 (Z1.5) waits for a device test of the APK. |
| 13 | Review of 2026-11-03, deferred | deferred | Hand acceptance §11 step 5 checks the macOS storage list of `PRIVACY.md`. |
| 14 | Review of 2026-11-07 | open | Removing an old host key in the desktop app (Z3.8) comes before the wildcards. |
| 15 | Review of 2026-11-10 | open | The strict rule for a host key of another type (Z3.12) comes before winget. |
| 16 | Review of 2026-11-13 | decision | The maintainer decides Shift+F10 with "Screen reader support", best after a real screen reader test. |
| 17 | Sidebar and backgrounds (spec 2026-11-14) | hands | The six window checks of spec §7 (hand acceptance §12). |
| 18 | Status display and host toolbar (spec 2026-11-14) | open | After the code freeze, remove the unstyled classes from `sidebar.ts`; window checks of spec §8. |
| 19 | First run (spec 2026-11-15) | hands | The five window checks of spec §10 (hand acceptance §12). |
| 20 | CodeQL for Rust | hands | One click in the repository settings (see the note). |
| 21 | Review of 2026-11-28 | open | After train 2: the small items and test gaps; option C needs its own spec. |
| 22 | "New session" dialog (spec 2026-12-06) | hands | Check it at the real window, on an Android device and with a screen reader. |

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
  bound ([license guide](lizenzen-pflegen.md)). The installer acceptance is
  due again with NSIS 3.13; until then each manifest reports five installer
  checks as `pending`. Train 2 changed bound files: rebind before the release.
- **7.** The [hand acceptance](abnahme-handarbeit.md) on Windows (keyboard,
  right click, 100 and 150 % scaling, standby, network change, screen reader,
  42 colour themes, §10 to §12); the UI v2 gate
  ([spec](specs/2026-09-05-ui-v2-design.md) §17; density is given up, see 18);
  a second computer: install from the README only, sign in with `id_rsa`,
  ed25519 and password, a session with status, uninstall.
- **8.** Step 3 (eight tiles per host) is
  [accepted](messungen/messung-2026-10-21-acht-kacheln.md). Step 2, the
  motion ([grid spec](specs/2026-10-19-dynamisches-raster-design.md) §6 and
  §9), is still open; `src/views/grid.ts` cites this. Known bugs: a host
  listed after the 5 s start window resizes the other tiles
  ([limits](guide/limits.md); Z4.4), eight flooding tiles make the interface
  sluggish (Z4.5), a large paste stalls the page for about 0.33 s per MB.
- **9.** CI builds and test-installs on Apple silicon and Intel. Open at a
  Mac window ([macOS spec §9](specs/2026-10-25-macos-lieferung-design.md#9-offen)):
  key, ssh-agent and password, the local network prompt, copy and paste,
  fonts, window position, restart, shortcuts with ⌘, Ctrl+V and Ctrl+click.
  Developer ID and notarization only after U2 and once there are users.
- **10.** [Hand acceptance §10](abnahme-handarbeit.md#10-änderungen-aus-dem-code-review-vom-2610)
  also settles U5. U1 (the ZIP keeps the WiX and NSIS sources) and U2 (Apple
  signing in a job of its own) stand unless the maintainer objects. The `#`
  rule in the start folder ([measurement](messungen/messung-2026-10-26-tmux-cwd-format.md))
  awaits his confirmation; tmux 3.1 to 3.3 are unmeasured (Z3.1).
  `integration_default_socket.rs` needs tmux 3.3a or 3.6 (CI has 3.4).
- **11.** Play Console: the closed test with 12 testers over 14 days
  (testers are missing, likely for months; until then the app is an APK on
  GitHub for own use), the privacy URL, the first App Bundle upload
  ([Android guide](android-veroeffentlichung.md)). The signed App Bundle of
  0.3.10 is the artifact `android-signed` of run 47668714026 until 2027-03-06.
  On a device: `STALL_TIMEOUT` (before Z4.6), the old WebView hint, the local
  network points of 2026-11-06.
- **12.** Each update is its own pull request (build provenance and license
  records bind it). Open: serde_json for RUSTSEC-2026-0649 and -0650 (PR #119,
  an exception to the freeze; audit red until merged); Jackson 2.15.3 on
  Android (not reachable, [`SECURITY.md`](../SECURITY.md)); Tauri v3 and
  TypeScript 7 (upstream); Rust 1.99 when a crate needs it; 22 scripts with
  `// @ts-nocheck`. A comment on Eugeny/russh#806 (the second close case of
  our [patch](../vendor/russh/AGENTBRIDGE-PATCH.md)) is held back since 2026-11-15.
- **13.** Writing hashed `known_hosts` entries is deferred since 2026-11-05;
  the app reads them, the [limits](guide/limits.md) name `ssh-keygen -H`.
  After a start without a connection, `~/Library` holds only
  `WebKit/<id>/WebsiteData` and `Caches/<id>/WebKit`, as `PRIVACY.md` says;
  `packages.yml` lists it on each run, and [hand acceptance §11](abnahme-handarbeit.md#11-änderungen-aus-dem-code-review-vom-0311)
  step 5 checks what connections and use add.
- **14.** Hosts known only through a pattern or `/etc/ssh/ssh_known_hosts`
  are asked about as on first contact; this is deferred (2026-11-07) until the
  desktop app can remove a host's old key entry (Android can since
  2026-11-13). Also open: build target `safari15.5`/`chrome105`, the full
  license check on own sources, approval for `android-release`, `main.ts` in
  controllers, one error type for the commands, `IdentityAgent` (Z3.4), Linux
  packages (Z4.8), more tmux versions.
- **15.** The app asks about a host key of another type where OpenSSH
  refuses (`check_hostkeys_by_key_or_type`; a limit in
  [`SECURITY.md`](../SECURITY.md)). The session list has 60 s per walk and
  15 s per command since 2026-11-16
  ([measurement](messungen/messung-2026-11-16-shell-ausgabe-und-listenfrist.md));
  the concurrent call (Z3.2) needs a measurement on tmux 3.0, 3.3a, 3.4 and
  3.6. "Screen reader support" and the phone view are not checked on real
  hardware. Smaller backend, release, frontend and docs items: see the archive.
- **16.** Low priority: the poisoned-lock helper for the inner locks; whether
  the fix of `tests/socket_abort_probe.rs` holds on macOS (watch CI); moving
  the tests of `settings.rs`. Done: the IPC contract test (Z1.4), no package
  builds on prose-only pushes (Z1.6; `android.yml` since 0.3.9).
- **17.** Shipped with 0.3.5 ([spec](specs/2026-11-14-seitenleiste-und-grundtoene-design.md)),
  before the release seen only in a headless browser. Deferred (spec §6): a
  light theme, actions in the icon rail, more display options.
- **18.** Shipped with 0.3.5 ([spec](specs/2026-11-14-statusanzeige-design.md)).
  The classes `sb-host-block--active`, `sb-host-block--held` and
  `sb-list--pressing` have no styling any more and can go; `frozenHostId`
  stays as the flag "a press is running" for the held-back redraw.
  `src/styles.css` and `src/views/sidebar.ts` cite this. In `sidebar-rail.ts`
  the host state mapping duplicates `hostIndicator`.
- **19.** Shipped with 0.3.6 ([spec](specs/2026-11-15-erststart-design.md)).
  The phone key bar without an open terminal is Z3.9. Small items: the tmux
  line of the host check ticks a too old version (`tmux_ok`, Z3.1); "Check
  again" on a dead connection should offer only "Back"; `MethodNotOffered`
  compares strings; the password field shows after any agent `auth_rejected`.
- **20.** Settings → Advanced Security → Code scanning → CodeQL analysis →
  "⋯" → View CodeQL configuration → Edit → tick Rust → Save. Then
  `gh api "repos/ITBrain258/aidevbridge/code-scanning/analyses?ref=refs/heads/main"`
  must list `/language:rust` (on 2026-12-08 only `actions` and
  `javascript-typescript`). Without Rust in the dialog, a workflow of its own
  replaces the default setup. New Rust findings: fix them in `src-tauri/src`;
  in tests close them as "used in tests"; in `vendor/russh` fix only the lines
  of our patch, else report upstream or close as a false positive.
- **21.** PR #76 (0.3.9) and PR #80 (0.3.10) fixed the findings with an
  effect for users. For a shell with messages or empty lines the maintainer
  chose way A on 2026-12-07: only the messages change (PR #85, ships with the
  next release); option C, a start marker before each answer, gets a spec
  after train 2. The `rename` retry, test gaps and small items: see the archive.
- **22.** Variant A and "New folder"
  ([spec](specs/2026-12-06-sitzungsdialog-design.md) §10) shipped with 0.3.10;
  the maintainer accepted it in a browser preview, and it was checked at a
  real host on 2026-12-06. The `denied` branch runs only in the Ubuntu CI job.
  Not built: variant B, the other dialogs, the app's key on the host (§7).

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
- The repository is public (decision of 2026-10-31). Details of machines,
  accounts and test VMs go to the git-ignored `docs/lokal/`; the repository
  carries placeholders (test hosts are 192.0.2.x), and pictures show sample
  data. The maintainer's name stays where license and package data name the
  author. Commits already published are not rewritten, because tags, releases
  and build provenance depend on them.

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
  decision reports and inventories it binds, the shipped license texts, the
  source archives of the installer tools and the installer and ZIP texts;
  also `THIRD_PARTY_LICENSES.md` in the root folder. The dated records of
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
