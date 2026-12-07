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
   - The ratchet in `scripts/comment-language.test.mjs` gets the paths, as
     the last commit after syncing with `main`.
   - TS: `tsc` and the affected vitest files.
   - Rust: `cargo fmt --check` locally. Clippy and `cargo test` run in CI.
   - Frontend: `dist` is byte-identical to `main` except the commit id
     (`__APP_COMMIT__`) and the comments in `index.html`.
5. **Merge:** green CI, CLEAN, `--match-head-commit`.

A pull request holds the batches of one area.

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
| R1 | `src-tauri/src/tmux/`, `src-tauri/src/remote/` | 520 | | writing |
| R2 | `ssh/auth.rs`, `ssh/keys.rs`, `ssh/key_files.rs`, `ssh/rsa_signer/` | 300 | | |
| R3 | `ssh/known_hosts.rs`, `ssh/config_parser.rs` | 370 | | |
| R4 | `transport/`, `connection.rs`, `connection/`, `status.rs`, `paths.rs`, `lib.rs`, `build.rs`, `preflight.rs` | 590 | | |
| R5 | `commands/inventory.rs`, `commands/hosts.rs`, `commands/*_tests.rs` | 540 | | |
| R6 | `commands.rs` | 620 | | |
| R7 | `commands/tests.rs`, `tests/integration_{preflight,default_socket,status_title,transport,pty}.rs` | 460 | | |
| R8 | `settings.rs` | 510 | | |
| R9 | `tests/acceptance_vm.rs`, `tests/common/`, `tests/acl_runtime.rs`, `tests/capabilities_acl.rs` | 520 | | |
| R10 | `tests/integration_commands.rs`, `tests/integration_tmux.rs` | 430 | | |
| T1 | `src/state/app-state*`, `attention`, `retry-schedule`, `tile-assignment*` | 400 | | writing |
| T2 | `src/state/workspace*`, `dir-tree*`, `reconnect*`, `ui-settings-sync*` | 430 | | |
| T3 | `keyboard*`, `keymap.ts`, `touch-*`, `platform`, `icons*`, `i18n/`, `random-id*`, `version`, `globals.d.ts`, `theme*` | 430 | | |
| T4 | `terminal-{clipboard,fit,open-queue,prefs}*`, `views/terminal-menu*`, `views/terminal-search*` | 410 | | |
| T5 | `main.ts` | 830 | | |
| T6 | `main.test.ts` | 1050 | | |
| T7 | `terminal.ts` | 610 | | |
| T8 | `terminal.test.ts` | 590 | | |
| T9 | `views/sidebar.ts` | 830 | | |
| T10 | `views/sidebar.test.ts` | 510 | | |
| T11 | `views/grid.ts` | 700 | | |
| T12 | `views/grid.test.ts` | 480 | | |
| T13 | `styles.css` | 940 | | |
| T14 | `views/dialog*`, `views/session-dialog*` | 480 | | |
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

## Findings: comment against code

Code that looks wrong, found while rewriting. Each one needs a decision; none
is fixed in this train.

(none yet)
