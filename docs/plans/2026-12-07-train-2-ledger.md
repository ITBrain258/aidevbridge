# Train 2 ledger: comments in English

The plan is the section "Zug 2" of the [roadmap](2026-11-23-fahrplan.md). The
rules are "Language" and "Comments" in [CONTRIBUTING](../../CONTRIBUTING.md).
This file tracks the batches and what they find.

- **Started:** 2026-12-07, on the maintainer's word. The code freeze runs from
  then for about 1.5 weeks; measurements and hand checks go on (decision Z).
- **Finished:** 2026-12-08 with C2 (#126). What is left is under "Left for
  a later decision" and in the findings; the freeze holds until the
  maintainer ends it.
- **Done before:** the rules and tools (PR #81) and the pilot (PR #82).
- **Release:** PR #85 gets no release of its own; it ships with the next one
  (maintainer, 2026-12-07).
- **Exception to the freeze:** serde_json 1.0.157 for RUSTSEC-2026-0649 and
  -0650 (PR #119, maintainer, 2026-12-08, merged the same day as
  41b364f); whether a release follows is decided separately. #113 and #117
  were rebased onto it, so their audit job runs on the new lock file.

## How a batch runs

1. **Writer:** an agent rewrites the comments of a few files in its own
   worktree. In test files it also rewrites the test titles. It does not change
   code. It lists:
   - `it.each` labels and German identifiers, for a separate code commit;
   - comments that were wrong, and how it fixed them;
   - code that looks wrong; the code stays as it is.
2. **Reviewer:** a second agent reads the diff against the code, without the
   writer's notes. It reads every changed and deleted comment.
3. **Fixes:** the writer applies the findings that hold.
4. **Checks:**
   - `node scripts/comment-only-diff.mjs` reports comments only, except the
     declared code commit.
   - The batch checks its paths against the ratchet in
     `scripts/comment-language.test.mjs` locally. From wave 3 on, the paths
     of a whole wave go into the ratchet in one list pull request after its
     batches are merged, so the batch pull requests do not conflict there.
   - TS: `tsc` and the affected vitest files.
   - Rust: `cargo fmt --check` locally. Clippy and `cargo test` run in CI.
   - Frontend: `dist` is byte-identical to `main` except the commit id
     (`__APP_COMMIT__`) and the comments in `index.html`.
5. **Merge:** green CI, CLEAN, `--match-head-commit`.

A pull request holds the batches of one area.

## Lessons

- `comment-only-diff.mjs` takes files, not directories: pass
  `$(git ls-files <dir>)`.
- The ratchet reads a version at the end of a sentence ("tmux 3.0.") as a
  German date. Rephrase the sentence. With #126 a dotted version such as
  "v0.2.4." passes; a two-part one such as "3.0." still does not.
- The ratchet flags "und" inside a file name such as
  `messung-2026-11-16-shell-ausgabe-und-listenfrist.md`; the writers cite
  that report by description. Exempt file names in the closing pass.
- Two specs share the date 2026-10-25 (standard socket, macOS delivery).
  Name the topic when citing them.
- A text block in a Rust doc comment counts as code for the checker; change
  it in the code commit.
- Spelling: British "-our" but "-ize" ("behaviour", "serialize",
  "recognize"), as in the existing English docs.
- A file that a script generates (`src/icons.ts` from
  `scripts/gen-icons.mjs`) changes together with its generator, and
  regenerating must reproduce it.
- Finding rate of the first wave: one false claim (inherited from the German)
  and a handful of wording and pointer issues per batch.

## Text that tests read

Comments in these files are bound: change them only with the test run.
- `src/styles.css`: read by `styles.test.ts`, `main.test.ts`,
  `terminal.test.ts`, `views/sidebar.test.ts`, `views/terminal-menu.test.ts`,
  `views/terminal-search.test.ts` and `views/host-key-prompt.test.ts`.
- `src-tauri/src/lib.rs`, `src-tauri/build.rs`, `src-tauri/tests/acl_runtime.rs`:
  read by `src-tauri/tests/capabilities_acl.rs`. `lib.rs` is also read by
  `src/ipc.contract.test.ts`.
- The files that `src/ipc.contract.test.ts`, `src/source-hygiene.test.ts` and
  `src/views/capacity-errors.contract.test.ts` scan.
- Workflows and scripts: read by `scripts/*.test.mjs`.

## Batches

German comment lines are a heuristic count on `d1f44a9`; test titles come on
top.

| Id | Files | German lines | PR | Status |
| --- | --- | ---: | --- | --- |
| R1 | `src-tauri/src/tmux/`, `src-tauri/src/remote/` | 520 | #87 | merged |
| R2 | `ssh/auth.rs`, `ssh/keys.rs`, `ssh/key_files.rs`, `ssh/rsa_signer/` | 300 | #88 | merged |
| R3 | `ssh/known_hosts.rs`, `ssh/config_parser.rs` | 370 | #88 | merged |
| R4 | `transport/`, `connection.rs`, `connection/`, `status.rs`, `paths.rs`, `lib.rs`, `build.rs`, `preflight.rs` | 590 | #94 | merged |
| R5 | `commands/inventory.rs`, `commands/hosts.rs`, `commands/*_tests.rs` | 540 | #93 | merged |
| R6 | `commands.rs` | 620 | #98 | merged |
| R7 | `commands/tests.rs`, `tests/integration_{preflight,default_socket,status_title,transport,pty}.rs` | 460 | #101 | merged |
| R8 | `settings.rs` | 510 | #95 | merged |
| R9 | `tests/acceptance_vm.rs`, `tests/common/`, `tests/acl_runtime.rs`, `tests/capabilities_acl.rs` | 520 | #104 | merged |
| R10 | `tests/integration_commands.rs`, `tests/integration_tmux.rs` | 430 | #109 | merged |
| T1 | `src/state/app-state*`, `attention`, `retry-schedule`, `tile-assignment*` | 400 | #86 | merged |
| T2 | `src/state/workspace*`, `dir-tree*`, `reconnect*`, `ui-settings-sync*` | 430 | #89 | merged |
| T3 | `keyboard*`, `keymap.ts`, `touch-*`, `platform`, `icons*`, `i18n/`, `random-id*`, `version`, `globals.d.ts`, `theme*` | 430 | #90 | merged |
| T4 | `terminal-{clipboard,fit,open-queue,prefs}*`, `views/terminal-menu*`, `views/terminal-search*` | 410 | #91 | merged |
| T5 | `main.ts` | 830 | #103 | merged |
| T6 | `main.test.ts` | 1050 | #106 | merged |
| T7 | `terminal.ts` | 610 | #105 | merged |
| T8 | `terminal.test.ts` | 590 | #110 | merged |
| T9 | `views/sidebar.ts` | 830 | #107 | merged |
| T10 | `views/sidebar.test.ts`, `views/sidebar-resize*`, `views/sidebar-rail*` | 640 | #116 | merged |
| T11 | `views/grid.ts` | 700 | #111 | merged |
| T12 | `views/grid.test.ts` | 480 | #115 | merged |
| T13 | `styles.css` | 940 | #112 | merged |
| T14 | `views/dialog*`, `views/session-dialog*` | 480 | #92 | merged |
| T15 | `views/first-run*` | 450 | #96 | merged |
| T16 | `views/host-form*`, `views/host-key-prompt*` | 460 | #97 | merged |
| T17 | `views/directory-tree*` | 560 | #100 | merged |
| T18 | the other small views, `views/types.ts`, `views/quick-open.test.ts`, `views/capacity-errors.contract.test.ts` | 390 | #99 | merged |
| T19 | `views/settings-*`, `styles.test.ts`, `ipc.contract.test.ts`, `source-hygiene.test.ts`, `index.html`, `vite.config.ts`, `vitest.config.ts` | 440 | #114 | merged |
| S1 | `scripts/`, `fastlane/store-graphics/` | 410 | #113 | merged |
| M1 | workflows, `dependabot.yml`, `.gitignore`, PowerShell, Python | 170 | #117 | merged |
| M2 | `src-tauri/Cargo.toml`, the Android project (Gradle, Kotlin, XML, properties) | 110 | #118 | merged |
| P1 | `CHANGELOG.md`, the release text in `scripts/release-notes.mjs` | 290 | #122 | merged |
| P2 | `docs/lizenzen-pflegen.md`, `docs/android-veroeffentlichung.md` | 440 | #120 | merged |
| P3 | `docs/abnahme-handarbeit.md` | 910 | #121 | merged |
| P4 | `docs/stand.md` as a status table, the German text archived as `docs/plans/2026-12-08-stand-archiv.md` | 1390 | #123 | merged |
| C1 | closing pass: the comments known to be wrong | – | #125 | merged |
| C2 | the ratchet over every kind of file, the umlaut rule, labels and identifiers in tests | – | #126 | merged |

Files without German lines still get the pass for work history and join the
ratchet with their directory.

The list pull requests: list 1 (#102) and list 2 (#108) are merged. List 3
(#124) replaces the single paths by whole folders, now that all waves are
merged: `src/`, `src-tauri/src/`, `src-tauri/tests/`, `scripts/`,
`fastlane/store-graphics/`, plus `index.html` and the Vite configs.

**Then by hand:** workflows, shell, PowerShell, Kotlin and Gradle.

**Then the prose:** CHANGELOG, the developer guides, `docs/release` and
`stand.md` as a status table. Before translating the CHANGELOG, check what
parses it (`scripts/store-changelog.test.mjs`, the release scripts).
- P1 to P3 are translations with a fidelity review. The file names stay;
  linked headings keep their old slugs as `<a id>` anchors.
- `docs/release/` stays German: every file there is a dated record, and
  the license selections or the release scripts bind most of them. It
  belongs to the archive, like specs, plans and measurement reports.
- P4 makes `stand.md` an English status table with the point numbers
  kept (code, workflows and `.gitignore` cite points 8, 13 and 18). The
  release scripts read its header line, now `**Status:** Version`.

**At the end:** the umlaut rule in `src/source-hygiene.test.ts` falls, and the
ratchet covers the whole code base (C2, #126): every tracked file outside
`docs/`, `vendor/` and the files tools write.

**Left for a later decision:** German runtime strings and assert or expect
messages (about 440 string literals in Rust, mostly in the integration and
acceptance tests, `commands/tests.rs` and `remote/dirs.rs`; the PowerShell
and script messages), German test data that is German on purpose, the
identifier `KEEP_BEFORE_0_3_9` and the dated lines in the license selection
scripts.

## Comments known to be wrong

The closing pass (C1, #125) checked every item below on the merged code.
Most were fixed by their batches; C1 fixed the rest that are comments in
code, C2 the capability description. Still open: the items marked "Spec
text, not code", the runtime strings and the dated lines in the license
selection scripts.

- `src/views/directory-tree.ts` says `.dir-tree-rows` holds about eight
  rows. `src/styles.css` sets ten (`--dir-rows`), seven for windows at most
  720 px high, five in the compact view. Batch T17.
- `src/views/status-pill.ts` says `current` is `AppState.isStatusCurrent`;
  `grid.ts` passes `isSessionStatusCurrent`. Batch T18.
- `src/state/dir-tree.test.ts` names the Rust test
  `die_namensregel_lehnt_ab_…`; R1 renamed it to
  `the_name_rule_refuses_what_is_not_one_component_or_fails`. Batch T2.
- `src/views/directory-tree.ts` cites drafts that are not in the repository
  ("Entwurf 2026-07-29", "Entwurf 2026-07-31", "Abnahmekriterium N"). Batch
  T17; the session dialog spec of 2026-12-06 may carry the rules now.
- `main.ts`, `styles.test.ts` and `icons.test.ts` cite a bare "Spec
  2026-11-14", which matches two specs. `settings.rs` cites a bare "Spec
  §7.1" and "Spec §9.2".
- `src-tauri/src/commands/tests.rs` (about line 801) points to the doc
  comment of `AuthMethod` for a `PartialEq` reason that the doc does not
  give. Batch R7.
- `src/terminal.ts` (about line 128) speaks of three Ctrl+Shift chords;
  check against `keymap.ts`. Batch T7.
- `scripts/gen-icons.mjs` line 2 says 18 names; there are 24. Batch S1.
- `scripts/release-license-inventory-frontend.mjs`: the text on "16 SVG
  geometries … 1.41.0" is out of date. Batch S1.
- `src/views/directory-tree.ts` (about line 64) speaks of two SSH round
  trips; the dialog makes one `list_directories("")` call. Batch T17.
- `src/main.ts` (about line 2640) cites "Design §6.4", which is not in the
  repository. Batch T5.
- `index.html`: a comment lists only three dialogs. Batch T19.
- `src/views/sidebar.ts` (about line 452): says `main.ts` checks neither
  menus nor this bar on Escape; the listener is `onMaximizedEscapeKeydown`
  in `keyboard.ts` and skips an Escape whose default is prevented. Batch T9.
- `src/terminal.ts` `hasSelectedText`: a blank selection gives "" only
  within one line. Batch T7.
- `src/styles.css`: the scrollbar block carries a date. Batch T13.
- `src-tauri/src/commands/tests.rs` (about line 3198) cites a management
  shell spec that is not in the repository. Batch R7.
- `src/terminal.test.ts` (about line 18) says `@types/node` is not
  installed; it is, only `tsconfig.json` loads no Node types. Batch T8.
- `src/styles.css` (about lines 1014-1019) says `.sb-head h1` uses
  `--ab-fs-sm`; the rule uses `--ab-fs-md`. Batch T13.
- `src-tauri/tests/integration_commands.rs` (about line 1419) says
  `create_session_impl` creates on `settings::default_socket()`; it uses
  `state.own_socket`. Batch R10.
- `src-tauri/src/commands/tests.rs` cites "Design §2.1/§2.2/§2.4/§4.2/§4.5"
  (no such document in the repository), "H5, Kritikrunde" and a bare
  "Spec §4.8". Batch R7.
- `index.html` carries "Task 13" and "Shell-Task 11"; `sidebar.ts` carries
  "Sichtpruefung 2026-09-07, Punkt B" and "Spec vom 14.11.2026";
  `grid.ts` (about line 233) carries "Gemessen am 16.11.". Batches T19,
  T9, T11.
- Spec text, not code: UI v2 spec §7.3 gives the example 192.0.2.20 → 10,
  which the code does not do; Android spec §5.1 says the back gesture
  puts the app in the background.
- `src-tauri/tests/integration_commands.rs` (about lines 1141-1150) says a
  stalled pump blocks russh's single dispatch loop through an
  `mpsc::channel(64)`; that channel no longer exists, each channel has its
  own window (`pty_output`). Batch R10.
- For batch T6, `main.test.ts`: "Entwurf §1.2" (about line 473),
  "Abschlussreview Task 5" and "Entwurf (§1.5)" (about 3072-3076), titles
  with review history (about 2018 and 2335), and a grid spec §7 quote
  about tile numbers used to justify focus behaviour (about 7240).
- `views/grid.ts` (about lines 78 and 505) cites "Design §11.2", not in the
  repository. Batch T11.
- `src-tauri/capabilities/default.json`: its description says the back
  gesture closes "the sidebar"; it closes the session drawer. Closing
  pass.
- `src/styles.css` (about line 2148) says an empty `.session-acts` means
  "disconnected host, closed session"; a foreign closed session is empty
  too. Batch T13.
- Spec text, not code: status display spec 2026-11-14 §2 says the toolbar
  tab stop follows `activeHostId()`; the code uses `owningHostId()`, and
  the two can differ when the focus is outside the list. UI v2 spec places
  the host notice's submit in `credential-field.ts`; Retry is built in
  `sidebar.ts`.
- `src-tauri/src/tmux/client.rs` (about line 390): the `prepare_server`
  doc says `set -g remain-on-exit` kills the server (measured); spec
  2026-07-25 V21 says this could not be reproduced. Closing pass.
- `src/styles.test.ts`: German text outside the comment scope stays for a
  code pass: `" auf "` inside `${...}` of the contrast title, the `throw`
  texts of the helpers. `src/source-hygiene.test.ts` turns its German
  fixture rows into test titles through `%s`.
- Dated lines in the license selection scripts
  (`release-license-select-android.mjs`, `-macos.mjs`: "New with activity
  1.13 (2026-11-05)" and similar). They pass the ratchet; decide in the
  closing pass whether they are pointers to the dated release records or
  history.
- `styles.css` (T13 review, unsure): the scrollbar contrast rule stays,
  though the terminal scrollbar is hidden; the host key banner and the
  global banner overlap; the pointer to `docs/stand.md` point 18 can go
  stale. `grid.ts` (T11): "not built yet … point 8" will go stale too;
  grid spec §9 is the more durable pointer. During an automatic host
  reconnect a tile shows "Reconnecting…", not the lock strip (inherited
  claim near `lockedAtMount`).
- Grid spec 2026-10-19 §8.4 (addendum) calls the tile a size container;
  the code uses the `tile--narrow` class, and a test asserts there is no
  container query. Spec text.
- German `throw` and `Write-Host` texts stay in
  `scripts/android-github-secrets.ps1` and `android-store-graphics.ps1`;
  `gradle/wrapper/gradle-wrapper.properties` keeps a comment with a CI run
  number and a date (generated file); the `proguard-rules.pro` header is
  the Android template's.
- Files that the license selections bind and train 2 changed (own drift,
  rebinding before the next release): among them `src-tauri/Cargo.toml`,
  `app/build.gradle.kts`, `AndroidManifest.xml`, `android.yml`,
  `release-windows.ps1`.
- Runtime strings of the scripts stay German for now (error messages and
  usage lines in `gen-icons.mjs`, `bump-version.mjs` with its test,
  `readme-images/render.mjs`), as does the identifier `KEEP_BEFORE_0_3_9`
  in `release-workflows.test.mjs`. Out of the comment scope; a later
  decision.
- `.github/workflows/packages.yml` (about line 91) and `android.yml` say
  main takes only pull requests with green checks; an admin can bypass
  the ruleset. `audit.yml`, `vendored.yml` (history dates) and
  `dependabot.yml` still have German comments. Manual workflow pass.
- The R1 files under `src-tauri/src/tmux/` (`attach_confirmation*`,
  `client*`, `inventory.rs`, `socket.rs`) cite "spec 2026-10-25 §6.x"
  without naming the topic; it is the standard-socket spec. Fix in the
  closing pass.

## Findings: comment against code

Code that looks wrong, found while rewriting. Each one needs a decision; none
is fixed in this train.

**Fixed after 0.3.11** (the code freeze ended on 2026-12-09): findings 2, 3
and 5 by PR #128; findings 6, 9 and 14 by PR #129, which also closed the same
empty-password gap in control repair that its review found. Each fix has a
test that failed before it.

1. **`known_hosts.rs` `lookup`, revoked lines** (R3): a host whose only entry
   is a literal `@revoked` line gives `Mismatch` for another key of that
   type; a hashed `@revoked` line for the host gives `Unknown`, so the app
   asks. Not unsafe: OpenSSH ignores marker lines when it decides a key has
   changed, so the literal case is only stricter than OpenSSH. The
   difference is not documented.
2. **Legacy encrypted PEM with a wrong passphrase** (R2, read from the
   source, not run): a key from `ssh-keygen -m PEM` (`DEK-Info:
   AES-128-CBC`) fails with "Padding error", which none of the texts in
   `auth.rs` `classify_key_error` matches. The user sees "Key file could not
   be read" instead of a wrong-passphrase message. No fixture covers it.
3. **`key_files::public_key_of` and encrypted PKCS#8 or PuTTY files** (R2,
   read from the source): such a file gets "The file is not a private key"
   instead of the hint for an encrypted key. `auth.rs` has
   `is_encrypted_pkcs8` for this; `key_files` does not use it.
4. **`key_files::write_pair`, the `.pub` file** (R2, low risk): it is written
   with `fs::write` after an `exists()` check, which races; on a write error
   the code deletes a `.pub` it may not have created. The folder is private
   to the app.
5. **`classify_key_error` matches `"mac"`** (R2, speculative): any loader
   text that contains "mac" reads as a wrong passphrase.
6. **Directory tree after a failed reread** (T2): the reread after "New
   folder" (`load()` in `views/directory-tree.ts`) can fail on a level that
   is already loaded. `setError` then collapses the node but keeps
   `loaded=true` and the old children. Expanding it again sends no request,
   and the old children show next to the error hint.
7. **Touch keys with Alt** (T3): `touch-keys.ts` sends Alt with Tab and with
   Page Up/Down without Ctrl, where xterm.js 6 drops it. Android spec
   2026-10-27 §5.2 asks for the bytes of the real keys. It may be intended;
   the comment states the difference.
8. **Escape in a maximized tile** (T3, a question): the Escape guard covers
   the whole `.xterm` subtree, so Escape does not restore a maximized tile
   while the focus is on a screen reader row. Is that intended?
9. **Search counter beyond 1000 matches** (T4, read from the source):
   `addon-search` stops highlighting at its limit of 1000, and the counter
   counts only those. With more matches it shows "n/1000", or "1000" when
   the active match lies beyond the limit, not the real total. "1000+" may
   be meant.
10. **A desktop test that does not test the import** (R5):
    `the_desktop_neither_generates_nor_imports_keys` in `commands/hosts.rs`
    calls only `android_only()` and `generate_ssh_key`. The import is
    covered only because `import_ssh_key` calls `android_only()` first; the
    test never calls it.
11. **The opener plugin** (R4, unsure): `lib.rs` registers the opener plugin,
    but `open_link` calls the free function `open_url`; the registration may
    not be needed. No comment gives a reason for it.
12. **Leftover temp files of `known_hosts`** (R8): `ssh/known_hosts.rs`
    writes through `replace_durably`, but `remove_stale_temp_files` looks
    only beside `settings.toml`, so a leftover `known_hosts.*.tmp` is never
    removed. Low risk.
13. **Spec text, not code** (R8): UX spec §9.3 still names the old
    `AGENTBRIDGE_*` variables; spec 2026-07-25 §12.1 still says the app
    starts read-only with a newer settings file, which it does not (loading
    fails with a message).
14. **An empty password in first run** (T15, read from the code):
    "Password" chosen with an empty field sends `password: null`, which
    `resolve_auth_method` reads as ssh-agent, while the host is saved with
    `auth_kind` "password". `main.ts` `connectHost` guards this for saved
    hosts; first run does not (`first-run.ts` `specFieldsFromAuth`,
    `host-form.ts` `buildAuth`).
15. **Typing clears more than the duplicate warning** (T16):
    `clearDuplicateWarning` in `host-form.ts` runs on input in hostname,
    user or port and also clears the "choose an authentication method"
    error, its `aria-invalid`, and a key import or generation failure,
    although the authentication did not change. Low impact.
16. **Two guards in the directory tree that no test pins** (T17): each of
    the two `disposed` guards in `load()` (`src/views/directory-tree.ts`)
    is redundant only while the other stands. With both removed, a level
    pending while the hidden switch is toggled and the dialog then closes
    sends one more `list_directories` after `dispose()`; all tests stay
    green. Tried on a throwaway copy.
17. **The waiting lane tells a screen reader little** (T18, read from the
    code): a lane row's tile number is `aria-hidden`, and the row has no
    state word and no `aria-current` (`src/views/waiting-lane.ts`). Only
    the title hint says open or closed; nothing says which session is
    focused.
18. **Initials of two IP hosts without an alias** (T18, read from the
    code): the IPv4 last-octet rule in `src/views/initials.ts` applies only
    to the alias, so two such hosts both show "19". Rare: the host form
    fills the label with the hostname.
19. **Test gaps in the PTY tests** (R7, read from the code):
    - `closing_frees_the_channel_slot` runs 20 cycles; with CI's
      `MaxSessions 100` a leak cannot fill the limit, so CI does not see
      one.
    - No test guards the pump loop (`TerminalPump::forward`) against a
      deadline per session: `a_stalled_session_…` never acks, and
      `two_terminals_…_stall_timeout` (`acceptance_vm.rs`) only holds idle
      channels open.
    - `sessions_of_the_default_socket_…` skips on the CI runner (tmux 3.4),
      so CI never covers attaching on the default socket.
20. **Dead code in `main.ts`** (T5, read from the code): no caller reads
    the `SessionRefresh` result of `refreshSessions`, and `offThemeApplied`
    is never called, not even by `stopBackgroundWork` (harmless outside
    tests: a disposed grid guards itself).
21. **Stale branches in the acceptance suite** (R9, read from the code,
    `src-tauri/tests/acceptance_vm.rs`):
    - the arm `msg == method_not_offered_message` (about line 788) can no
      longer match, and its skip text claims the same message as case 7;
    - `connect_succeeds_via_ssh_agent_when_available` turns any error into
      a skip;
    - the edit test (about line 1618) drives disconnect, remove, add, an
      order the frontend no longer uses (`editHost` saves with one
      `update_host`);
    - the test named "while connect is in flight" has nothing in flight;
      "survive beyond the stall timeout" promises more than the test shows;
    - `create_directory` is registered but never called;
    - several assert texts are stale ("Input locked", "Gesamtentwurf §13",
      "IPC-Event-Pfad", "Spec §3.2", "Abnahmekriterium 4").
22. **`main.test.ts` assertions that cannot fail** (T6, read from the code):
    - `not.toHaveBeenCalledWith("list_sessions", { hostId: "s1" })` (about
      lines 4074 and 4265) can never fail: the real call also carries
      `includeDefault: true`.
    - Three probe tests (about 3619, 3685, 3791) check only the host
      indicator; no probe changes `host.state` any more, so they pass
      without the guards they describe.
    - The final `disconnect_host "r1"` check of the Edit test (about 2034)
      is already met when the edit is saved, and that of the cancel test
      (about 1510) by the cancel itself, so neither isolates the close after
      the late resolve. Counting the calls before and after the resolve
      would.
    - `setupTwoHostsThreeSessions`: its `connect_host` answer is never used.
23. **A redundant guard in `terminal.ts`** (T7): the second
    `if (disposed) return;` before `onOpenFailed` (about line 1455) cannot
    matter, since nothing between the two checks can dispose the view.
    Harmless.
24. **Two integration tests check less than their names say** (R10, read
    from the code, `src-tauri/tests/integration_commands.rs`):
    - the stall test's control check and its second assertion run
      `create_session` on the control connection, while the stalled channel
      is on the terminal connection; a second terminal open would show
      whether the terminal connection is held up;
    - `killing_an_absent_session_is_success_not_a_failed_exit_code` never
      reaches the `can't find session` case on a running server (the test
      socket has no server), and its expect message still claims it.
25. **Two script checks that need a decision** (S1, read from the code):
    - `scripts/release-license-inventory-frontend.mjs`: the string F2 in
      `historicalFindings` ("16 SVG geometries … 1.41.0") is the pinned
      snapshot of 2026-09-12 and part of the output contract; the script
      itself reads 24 names from `src/icons.ts` and lucide-static 1.69.0.
      Whether F2 changes is a decision about that contract.
    - `scripts/rust-toolchain.test.mjs`: the dependabot rule has no `min`,
      and its regex `/Branches (\d+\.\d+\.\d+)/` matches the German
      comment in `.github/dependabot.yml` ("Kopf des Branches 1.97.1"). Once
      that comment is English, the check stops matching and passes
      silently. Fix the rule together with the manual workflow pass.
26. **The Node check of the Windows release** (T19, read from the code):
    `scripts/release-windows-artifacts.mjs` (about line 448) checks only that
    the major version is at least 24. `engines.node` in `package.json` is
    `^24.15.0 || >=26`, so the script lets Node 25 and 24.0 to 24.14 through.
27. **`refit()` after `dispose()`** (T12, read from the code, not proven
    reachable): in `src/terminal.ts` the handle's `refit()` calls
    `scheduleRefit()` without the `disposed` check that `setFontSize`,
    `setHidden` and `setTheme` have. A call after `dispose()` would start a
    timer that `dispose()` no longer clears, and it would call `fit.fit()` on
    a disposed terminal. Whether the grid ever does that is open.
28. **Build settings that look wrong** (M1, M2, read from the code, not
    changed):
    - `dirs` is a dependency for every target in `src-tauri/Cargo.toml`,
      but it is used only under `cfg(not(mobile))`.
    - `RustPlugin.kt` (lines 20-26) still lists x86 among the default ABIs,
      which Android spec 2026-10-27 §4.1 drops; the CLI passes its own list.
    - `scripts/m1-error-profile.py` (lines 31-32) names
      `m1-probe-agents.py` and `m1-snapshot-session.py` as inputs, and
      `m1-claude-hooks.py` points to the first; neither is in the
      repository.
    - A manual run of `android.yml` from a branch would have `sign` and
      `play` refused, because `android-release` allows tags v* only
      (inferred from the policy, not observed).
29. **Guides that were already out of date in German** (P2, P3, read from
    the code; translated as they stood):
    - `docs/android-veroeffentlichung.md` E4 says the required checks do
      not compare the product version; `scripts` is a required check and
      `release-version.test.mjs` compares `scope.product_version` of all
      three selections. E2 says every selection binds workflows; only the
      Android selection binds one (`android.yml`). Its "As of" date
      predates later changes.
    - `docs/abnahme-handarbeit.md`: §9 reads the commit from the sidebar,
      which no longer shows it; §10 step 12 expects crypto-bigint 0.7.10,
      ctutils 0.4.6 and tokio 1.53.3 (now 0.7.11, 0.4.8, 1.54.1); §12 B1
      disconnects "through `⋯`", but Disconnect is a button of its own;
      §12 A5 warns not to press New session, which the app now disables
      on such a host; §9 quotes "Capacity", which is not a UI string.
30. **A grid test that skips the reconnect flag** (C1, read from the
    code): in `src/views/grid.test.ts` (about lines 3980-3999) the test
    "without a press, when the failed host reconnects by itself" goes
    failed → connecting → connected without setting the reconnect flag,
    so its tile shows the lock strip. In the app an automatic reconnect
    runs the series in `state/reconnect.ts`, which sets the flag, so the
    tile shows "Reconnecting…". The test's comment is true for the test,
    not for the app.
