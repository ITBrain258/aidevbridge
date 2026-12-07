# Train 2 ledger: comments in English

The plan is the section "Zug 2" of the [roadmap](2026-11-23-fahrplan.md). The
rules are "Language" and "Comments" in [CONTRIBUTING](../../CONTRIBUTING.md).
This file tracks the batches and what they find.

- **Started:** 2026-12-07, on the maintainer's word. The code freeze runs from
  then for about 1.5 weeks; measurements and hand checks go on (decision Z).
- **Done before:** the rules and tools (PR #81) and the pilot (PR #82).
- **Release:** PR #85 gets no release of its own; it ships with the next one
  (maintainer, 2026-12-07).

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
  German date. Rephrase the sentence.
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
| R4 | `transport/`, `connection.rs`, `connection/`, `status.rs`, `paths.rs`, `lib.rs`, `build.rs`, `preflight.rs` | 590 | | review fixes |
| R5 | `commands/inventory.rs`, `commands/hosts.rs`, `commands/*_tests.rs` | 540 | | review fixes |
| R6 | `commands.rs` | 620 | | |
| R7 | `commands/tests.rs`, `tests/integration_{preflight,default_socket,status_title,transport,pty}.rs` | 460 | | |
| R8 | `settings.rs` | 510 | | |
| R9 | `tests/acceptance_vm.rs`, `tests/common/`, `tests/acl_runtime.rs`, `tests/capabilities_acl.rs` | 520 | | |
| R10 | `tests/integration_commands.rs`, `tests/integration_tmux.rs` | 430 | | |
| T1 | `src/state/app-state*`, `attention`, `retry-schedule`, `tile-assignment*` | 400 | #86 | merged |
| T2 | `src/state/workspace*`, `dir-tree*`, `reconnect*`, `ui-settings-sync*` | 430 | #89 | CI |
| T3 | `keyboard*`, `keymap.ts`, `touch-*`, `platform`, `icons*`, `i18n/`, `random-id*`, `version`, `globals.d.ts`, `theme*` | 430 | #90 | CI |
| T4 | `terminal-{clipboard,fit,open-queue,prefs}*`, `views/terminal-menu*`, `views/terminal-search*` | 410 | #91 | CI |
| T5 | `main.ts` | 830 | | |
| T6 | `main.test.ts` | 1050 | | |
| T7 | `terminal.ts` | 610 | | |
| T8 | `terminal.test.ts` | 590 | | |
| T9 | `views/sidebar.ts` | 830 | | |
| T10 | `views/sidebar.test.ts` | 510 | | |
| T11 | `views/grid.ts` | 700 | | |
| T12 | `views/grid.test.ts` | 480 | | |
| T13 | `styles.css` | 940 | | |
| T14 | `views/dialog*`, `views/session-dialog*` | 480 | #92 | CI |
| T15 | `views/first-run*` | 450 | | |
| T16 | `views/host-form*`, `views/host-key-prompt*` | 460 | | |
| T17 | `views/directory-tree*` | 560 | | |
| T18 | the other small views, `views/types.ts`, `views/quick-open.test.ts`, `views/capacity-errors.contract.test.ts` | 390 | | |
| T19 | `views/settings-*`, `styles.test.ts`, `ipc.contract.test.ts`, `source-hygiene.test.ts`, `index.html`, `vite.config.ts`, `vitest.config.ts` | 440 | | |
| S1 | `scripts/`, `fastlane/store-graphics/` | 410 | | |

Files without German lines still get the pass for work history and join the
ratchet with their directory.

**Then by hand:** workflows, shell, PowerShell, Kotlin and Gradle.

**Then the prose:** CHANGELOG, the developer guides, `docs/release` and
`stand.md` as a status table. Before translating the CHANGELOG, check what
parses it (`scripts/store-changelog.test.mjs`, the release scripts).

**At the end:** the umlaut rule in `src/source-hygiene.test.ts` falls, and the
ratchet covers the whole code base.

## Comments known to be wrong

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
- `src-tauri/src/commands.rs` carries the review labels "H6/H9" and a bare
  "Spec §10" (about line 857). Batch R6.
- `src-tauri/src/settings.rs` cites a bare "Spec §7.1/§9.2"; it is the UX
  spec. Batch R8.

## Findings: comment against code

Code that looks wrong, found while rewriting. Each one needs a decision; none
is fixed in this train.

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
