# Contributing to aidevbridge

Thank you for your interest. aidevbridge has a single maintainer who reviews
issues and pull requests as time allows; there is no response deadline.

Start with the [architecture overview](ARCHITECTURE.md) for a map of the
code and the [documentation index](docs/README.md) for current work, test
fixtures and maintainer guides.

## Before you start

- **Questions:** ask in the
  [Discussions](https://github.com/ITBrain258/aidevbridge/discussions), so
  that the answer stays findable for the next person.
- **Bugs:** open an issue with the bug report template. It asks for the line
  from Settings → About → **Copy version info**.
- **Larger changes:** open an issue first and describe the idea, so that we
  can agree on the approach before you write code.
- **Security problems:** never in a public issue; see [SECURITY.md](SECURITY.md).
- **Scope:** aidevbridge installs nothing on a host and changes no
  configuration there. It writes only what the user asks for in the app, such
  as a tmux session or a new folder, and reads agent status only from
  read-only sources. Changes that need a hook, a
  daemon or a configuration change on the host are out of scope.

## Build and test

You need Windows 10 or 11 (x64) or macOS 13.5 or newer (for Node.js 24; the
app itself runs from macOS 12.4), the Rust toolchain
from `rust-toolchain.toml` (installed by `rustup` on first use), Node.js
24.15 or newer (not 25) and, on Windows, the Microsoft C++ Build Tools (MSVC) and the
WebView2 Runtime, on macOS the Xcode Command Line Tools; see the
[build guide](docs/guide/building.md).

```sh
npm ci
npm run tauri -- dev
```

An app started this way uses your real `settings.toml`, `~/.ssh/known_hosts`
and the app's usual tmux socket `agentbridge`. To keep settings, host keys
and sessions separate in development, start it with these variables set.

```sh
AIDEVBRIDGE_SETTINGS_DIR=/absolute/path/to/an/empty/folder \
AIDEVBRIDGE_KNOWN_HOSTS=/absolute/path/to/an/empty/folder/known_hosts \
AIDEVBRIDGE_TMUX_SOCKET=abdev_yourname \
AIDEVBRIDGE_TMUX_DEFAULT_SOCKET=abdev_yourname_plain \
  npm run tauri -- dev
```

```powershell
$env:AIDEVBRIDGE_SETTINGS_DIR = 'C:\absolute\path\to\an\empty\folder'
$env:AIDEVBRIDGE_KNOWN_HOSTS = Join-Path $env:AIDEVBRIDGE_SETTINGS_DIR 'known_hosts'
$env:AIDEVBRIDGE_TMUX_SOCKET = 'abdev_yourname'
$env:AIDEVBRIDGE_TMUX_DEFAULT_SOCKET = 'abdev_yourname_plain'
npm run tauri -- dev
```

The host key override must name `known_hosts` inside that settings folder.
The file can be absent on first use. With this override the app also
leaves the desktop window's saved size and position alone.

Only debug builds read these variables. Use an absolute folder path and
two distinct socket names, one for the app and one for plain tmux sessions.
Each name takes 1 to 48 characters from `A-Z`, `a-z`, `0-9`, `_` and `-`.
The names `default` and `agentbridge` are reserved. An invalid override
raises an error. An unset variable leaves the usual path or socket in use.

Before you open a pull request, all of these must pass:

```sh
npm run typecheck
npm test
npm run test:scripts
npm run build
cd src-tauri
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked --all
```

`npm run typecheck` checks `src/` and, through `tsconfig.node.json`, the
Vite configs and every `.mjs` file under `scripts/`. The script tests
check that new files are included and reject `// @ts-nocheck`.

These checks need no SSH host. Tests that would need one return early, print
a line starting with `SKIP` (visible with `-- --nocapture`) and still count
as passed, so a green run does not prove a real SSH connection.

If you change the interface, also run

```sh
node scripts/ui-check/run.mjs
```

It builds the frontend and checks it in a headless Microsoft Edge or Google
Chrome (or the browser in `AIDEVBRIDGE_BROWSER`), with sample data and without
a host: which host an action hits, the waiting lane at narrow widths, the
contrast in every theme and accent, Windows contrast mode and the names in the
accessibility tree. The CI job `ui` runs it on Linux.

There are no packages for Linux desktops, but the Rust checks, the frontend
tests and the build from these checks also run on Linux, as in the CI. The
Rust checks need the packages that the step "Install Linux dependencies for
Tauri" in `.github/workflows/ci.yml` installs; the frontend tests and the
build need only Node.js. The CI runs `npm run test:scripts` on Windows only;
some of these tests check Windows behaviour and are skipped elsewhere.

`.github/workflows/audit.yml` checks `Cargo.lock` with `cargo audit` and
`package-lock.json` with `npm audit` against known security advisories (the
runtime packages at every severity, all packages, also the build tools, from
`high` on), and the libraries of the Android app in `gradle.lockfile` with
`scripts/check-android-advisories.mjs` against OSV: weekly, on every change of
one of the lockfiles or of `vendor/`, and when started by hand. It is not part of the checks above, which `ci.yml` runs
(see [Tests](docs/guide/building.md#tests)), and a new advisory can turn it red without
any change here. `cargo audit` checks only packages that `Cargo.lock`
records with a registry source and never matches advisories against a path
dependency such as the vendored russh in `vendor/russh`; another job runs
`scripts/check-vendored-advisories.mjs` for those, against GitHub's advisory
database and the upstream repository's own advisories
([SECURITY.md](SECURITY.md)). The `cargo audit` job fails on vulnerabilities
and on `unsound` notices and ignores one advisory, RUSTSEC-2024-0429
(`glib`): no shipped package contains it. SECURITY.md explains it and lists
the `unmaintained` and `yanked` warnings `cargo audit`
prints without failing. `scripts/audit-workflow.test.mjs` fails when an
ignored advisory has lost its reason in `Cargo.lock`, so that an ignore goes
with the update that fixes it.

`.github/workflows/vendored.yml` runs whenever `vendor/russh`, `Cargo.lock`,
`Cargo.toml`, `src-tauri/Cargo.toml` or `rust-toolchain.toml` change, and when
started by hand. The vendored russh is not a workspace member, so
`cargo test --all` skips it; this workflow copies it into a temporary
workspace and runs its library and integration tests
(`cargo test -p russh --lib --tests`) with the app's features. The workflow step repeats the features of the russh line in
`src-tauri/Cargo.toml`; `scripts/vendored-workflow.test.mjs` checks that the
list in the workflow still matches. Like `audit.yml`, the workflow is not
part of the checks above.

`.github/workflows/agent-signals.yml` runs `scripts/check-agent-signals.mjs`
weekly, on a change to either of them and when started by hand. It compares
what the app reads of Claude Code and Codex (`src-tauri/src/status.rs` and
`status/title.rs`) with their newest releases. `SIGNAL CHANGED` (exit code 1)
means that a value differs: measure it on a host before you change the app.
`SOURCE NOT READABLE` (exit code 2) means that the script could not compare.
Green means that the words are the same, not that the agents still show them
at the same moment. The workflow is not part of the checks above either.

## Live tests against a test host

Some integration tests and the VM acceptance suite
(`src-tauri/tests/acceptance_vm.rs`) talk to a real Linux host over SSH. Use
a disposable test host, never a machine with sessions you care about.

- Set `AIDEVBRIDGE_TEST_HOST` to the host and `AIDEVBRIDGE_TEST_USER` to the
  SSH account on it; there is no built-in account. Tests that check the
  host's real key also need `AIDEVBRIDGE_TEST_HOST_KEY`: the base64 part of
  `ssh-keyscan -t ed25519 <host>`, compared with a trusted source such as
  your own `known_hosts`. Without it they fail instead of skipping.
- The acceptance suite is ignored by default. For it also set
  `AIDEVBRIDGE_VM_HOST`, `AIDEVBRIDGE_VM_USER` (the account for key
  authentication) and `AIDEVBRIDGE_VM_PASSWORD_USER` (a disposable account
  without `authorized_keys`), and pass `--include-ignored`. The password
  branch also needs `AIDEVBRIDGE_VM_PASSWORD`; without it that branch is
  skipped.
- Always set `AIDEVBRIDGE_TEST_SOCKET` to a tmux socket name reserved for this
  run, for example `abtest_20261020_run1`. Both suites reject a missing or
  invalid name before they connect; there is no fallback to the app's socket.
- A valid name has 1 to 48 ASCII letters, digits, `_` or `-`. `agentbridge`
  (the app's socket), `default`, paths and whitespace are rejected. The PTY
  and tmux tests derive further names such as `<socket>_pty2` and
  `<socket>_tmux3`: reserve the base name and all its suffixes for the run.
  The check cannot tell whether someone else on the host already uses a name.
- The CI runs these tests on Ubuntu against an SSH server on the runner
  itself (`.github/workflows/ci.yml`, step "Local SSH test host for the live
  tests"), with an ed25519 and an RSA key. Starting CI by hand also runs the
  VM acceptance tests on this runner, with an SSH agent and a temporary
  password account that only accepts connections from the runner itself.
- The tests against a Windows host (`src-tauri/tests/integration_winhost.rs`,
  its variables are named there) run in the workflow "Windows hosts" on a
  Windows runner that is its own SSH host. Microsoft Defender's real-time
  protection is off there, so a green run says nothing about it.
- Run with `--no-fail-fast` and `--nocapture` and keep the output: skipped
  branches (RSA key, password, SSH agent) are only visible there.
- Run with `--test-threads=4`: OpenSSH accepts ten connections at once that
  have not logged in yet (`MaxStartups 10:30:100`) and drops the rest; with
  the default thread count about nine live command tests fail there as "Host
  not reachable" (seen on OpenSSH 10.2). The app's own limit of eight key
  preparations and name resolutions at once waits up to 5 s for a place
  since 0.3.3 and no longer fails these tests.

```sh
AIDEVBRIDGE_TEST_HOST=<test host> AIDEVBRIDGE_TEST_USER=<account> \
AIDEVBRIDGE_TEST_HOST_KEY=<base64 key> AIDEVBRIDGE_TEST_SOCKET=abtest_20261020_run1 \
  cargo test --locked --manifest-path src-tauri/Cargo.toml --all --no-fail-fast -- --nocapture --test-threads=4
```

- tmux leaves the socket file behind when its server ends. After the run, end
  the servers of your own test sockets (`tmux -L <socket> kill-server`, for
  the base name and each suffix) and delete their leftover socket files.
  Never touch the `agentbridge` socket or anyone else's.
- Against a Mac, also set `AIDEVBRIDGE_TEST_HOST_MACOS=1`: the tests' own
  lines then get the `PATH` the app puts in front of its lines there
  (`platform::MACOS_PATH`), so they find tmux from Homebrew or MacPorts.
  Tests that need a bound session fail there, because a macOS host lists by
  name only.
- The remaining variables (`AIDEVBRIDGE_TEST_RSA_KEY` for the RSA branch,
  `AIDEVBRIDGE_VM_KEY_PATH` for a key file other than `~/.ssh/id_ed25519`)
  and the setup are documented in `src-tauri/tests/common/mod.rs` and
  `src-tauri/tests/acceptance_vm.rs`.
  `cargo test --locked --test test_environment` checks these rules without
  connecting anywhere.

## The window run

`scripts/window-run/run.mjs` drives the real app window on Windows against a
real Linux host, with real mouse and key events and without a person: a host
added by hand with the comparison of its key, a new session, typed text and
the search, sessions started elsewhere, the agent status with the waiting
lane, moving and maximizing tiles, a lost connection, a password host, a
changed host key, a restart and "End session". It takes about a minute. Run it
before a release and after a change to connections, terminals or tiles:

```powershell
npm run build
cargo build --locked --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol
$env:AIDEVBRIDGE_TEST_HOST = 'test.example.com'
$env:AIDEVBRIDGE_TEST_USER = 'tester'
$env:AIDEVBRIDGE_TEST_HOST_KEY = '<verified base64 key>'
node scripts/window-run/run.mjs
```

- The key is `~/.ssh/id_ed25519` or the file in `AIDEVBRIDGE_TEST_KEY`; it
  must be in `~/.ssh`, with its `.pub` file and without a passphrase. The
  password step needs `AIDEVBRIDGE_VM_PASSWORD_USER` and
  `AIDEVBRIDGE_VM_PASSWORD`; without them the run counts it as skipped.
- Use the host's verified Ed25519 key as described under
  [live tests](#live-tests-against-a-test-host). The SSH helper connects
  directly to the host on port 22 with that key in its own file. Use a
  hostname or address that resolves without your SSH configuration.
- The run refuses release builds and older debug builds that lack
  `AIDEVBRIDGE_KNOWN_HOSTS` support. It uses its own tmux sockets and a
  temporary folder for settings, WebView2 data and host keys. The app
  connects through local proxy ports and records those keys separately
  from the SSH helper. Successful runs remove the temporary folder.
- The steps build on each other, so the run stops at the first one that fails
  and names the folder with a picture of the window and the app's log.
- With `--windows-host` the run drives a Windows host with psmux: a host added
  by hand, new sessions, text typed while a terminal opens, Ctrl+C, a session
  that prints without end, a lost connection, a restart and "End session". It
  takes the variables of the Windows live tests: `AIDEVBRIDGE_TEST_WINDOWS_HOST`,
  `_USER`, `_KEY` (a file in `~/.ssh`) and `_HOST_KEY`. Run it as well after a
  change to what only Windows hosts use. A manual run of the **Windows hosts**
  workflow includes this window run against the runner's own SSH server and
  psmux. Both the client and the SSH login use standard accounts. Run the
  app as a standard user locally too. [WebView2 ignores the test environment
  in elevated processes](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/security#recommended-privilege-level-for-webview2-host-applications).
- Signing in through the ssh-agent, a host on macOS, and what needs a person's
  eyes are not part of it
  ([hand acceptance](docs/abnahme-handarbeit.md)).

## Pull requests

- One topic per pull request. Changed behaviour comes with a test that fails
  without the change.
- Commit messages are in English: `type(scope): summary`, for example
  `fix(sidebar): keep focus on the host bar after a reload`.
- Say in the description what you changed, why, and how you tested it. Review
  aims for one round.
- A change that someone using the app notices comes with its line under
  `[Unreleased]` in [CHANGELOG.md](CHANGELOG.md), written in the same pull
  request while the code is at hand. Say only what the code guarantees, and
  name what was not tried. Tests, CI and documents need no line.
- All text of the frontend lives in `src/i18n/en.json`. Messages that come
  from the backend are English literals in the Rust sources.
- The three release license selections
  (`docs/release/license-selection.*.json`) bind the app's sources by hash. For
  a change to your own code you do not need to update them; the maintainer
  rebinds them before a release. A pull request that changes a dependency
  needs its license review in the same pull request: the CI job `licenses` fails
  otherwise ([guide](docs/lizenzen-pflegen.md)). The packages workflow
  builds a preview disk image of your pull request, which does not need them.
- **Changing a dependency.** Third-party code here means the lockfiles
  (`Cargo.lock`, `package-lock.json`, `src-tauri/gen/android/app/gradle.lockfile`),
  everything under `node_modules/`, `vendor/` and `docs/release/`,
  `THIRD_PARTY_LICENSES.md` and every crate from the registry.
  `npm run licenses:status` lists the differences of all three selections, own
  sources and third-party code apart. On Windows x64,
  `node scripts/release-license-update-cargo.mjs` shows the plan for Rust crates:
  a crate moves without review only if its declared license, its role in the
  release graph, its set of license files and the bytes of every bound file stay
  the same and every selected text is one of the crate's own files; anything
  under `review` needs a reviewed entry, and a selected text from outside the
  crate (its repository, a sibling crate, a shared text) an `external` entry
  that records how it was checked for the new version. The
  [guide](docs/lizenzen-pflegen.md) has the steps for Rust, npm,
  vendored crates, Android libraries and installer tools; at the end
  `npm run licenses:check` must pass.

## Releases

1. `npm run bump <version>`, the date over the CHANGELOG lines that the pull
   requests left under `[Unreleased]`, the store text
   `fastlane/metadata/android/{de-DE,en-US}/changelogs/<versionCode>.txt`
   (without it Google Play shows `default.txt`, "First Android release", and
   `scripts/store-changelog.test.mjs` fails), the English summary of the
   release `docs/release/notes/<version>.md` (the summary heads the GitHub
   release as "What's new", and `scripts/release-notes.test.mjs` fails
   without it) and the header of `docs/stand.md`; for a new minor version
   also the supported versions in `SECURITY.md`. If the interface changed,
   render the pictures again ([Images](docs/guide/building.md#images)) in the
   same pull request.
   `node scripts/release-version.mjs` lists every place that does not carry the
   new version yet; `scripts/release-version.test.mjs` runs the same check on
   every push, so it stays red until steps 1 and 2 are done.
2. Bring the three license selections up to date: the bump has set the
   version at its places in the Windows selection; run
   `npm run licenses:rebind-own`. The
   bump also changes the version line of the own package in `Cargo.lock` and
   `package-lock.json`, which the selections bind as third-party files: check
   that nothing else changed in them, then rebind them with
   `node scripts/release-license-rebind.mjs --write --third-party Cargo.lock package-lock.json`.
   Then run `npm run licenses:derive` for macOS and Android (it needs
   `NDK_HOME` and keeps the bound evidence of the native libraries; the
   Android workflow compares it with every build), and confirm with
   `npm run licenses:status` and `npm run licenses:check`.
   [The license guide](docs/lizenzen-pflegen.md) describes every case.
3. Start the packages and Android workflows by hand with **release** on, on the
   head of the release pull request: they make the release builds without
   publishing them. The required checks compare the version places, but only
   warn about own files that are not rebound; these runs are the last check
   before the tag. Start the audit workflow by hand as well
   (**Audit → Run workflow**): its weekly run may be days old, and it must be
   green. From then on, merge nothing that changes a
   bound file, such as `android.yml` or an Actions update from Dependabot,
   until the tag is pushed.
4. Check that `package.json` on the merge commit carries the new version, then
   push the tag `v<version>` on that merge commit: both workflows refuse to
   build a release from a commit that is not on `main`. Only an administrator
   can create tags `v*`. The
   packages workflow builds MSI, setup EXE, ZIP and the disk image, installs and
   starts each one, and attaches them to the release of the tag, creating it if
   needed; the Android workflow signs and attaches the APK. Do not use a draft,
   which the workflows cannot find, and do not create the release by hand, which
   GitHub would mark as the latest one at once and which would get no "What's
   new" paragraph: the workflows create it without
   that mark, and the one that attaches last sets it when all six files are there
   (setup EXE, MSI, ZIP, the disk image with its `.sha256` file, the APK). Until
   then `/releases/latest` stays on the previous release. If a release goes out
   without one platform on purpose, set the mark with
   `gh release edit v<version> --latest`. A manual run naming the tag attaches only the
   files the release still lacks; for a tag up to 0.3.2, start it on the tag
   itself (**Use workflow from**), because those tags lack scripts the workflows
   of `main` call (0.3.2 lacks `scripts/android-native-evidence.mjs`). A published file is never replaced by different
   content: a platform whose files are all attached stays as it is, and if a
   platform is only partly attached, an attached file whose digest differs from
   the new build, or that has no digest, stops the run before anything is attached.
   To rebuild such a file on purpose, delete it from the release by hand and run
   the workflow again.

## Language

Everything in the repository is written in English: code, comments, test
titles, the guides and the project documents. You may write issues and pull
requests in English or German.

Two things stay German:
- The specs, plans, measurement reports and reviews under `docs/specs/`,
  `docs/plans/`, `docs/messungen/` and `docs/reviews/` written before
  December 2026, and the old status text archived as
  `docs/plans/2026-12-08-stand-archiv.md`. They are dated records. New ones
  are written in English.
- The German store texts under `fastlane/metadata/android/de-DE/`.

`scripts/comment-language.test.mjs` keeps the comments of every file outside
`docs/`, `vendor/` and the files tools write English and free of work
history; its header names what it cannot read. Some test data and
some messages of tests and scripts are still German; write new ones in
English.

## Comments

A comment says what the code cannot say itself: why it is the way it is.

Keep:
- the reason for a decision that is not obvious, a constraint or an invariant
- what a caller has to know: preconditions, units, ownership, ordering, what
  an error means
- security reasons, and quirks of a protocol or platform (tmux versions,
  shells, Android, the WebView)
- a pointer to a spec section or a measurement report, when a reader needs it
  to trust a constant or a rule

Leave out:
- history: when or in which pull request something changed, what the code did
  before, review rounds, findings, numbered tasks
- comments that retell the code
- pointers to documents that are gone, or to open points that are closed

A comment that no longer matches the code is a bug. Before you fix either,
check which of the two is wrong.

Keep comments short; doc comments on public items stay.
- `src/source-hygiene.test.ts` keeps references to private work steps
  (numbered tasks, fix rounds, expert reports) out of the comments of the
  production code under `src/`; `scripts/comment-language.test.mjs` keeps
  German words and work history out of the comments everywhere else too.
- A pull request that only rewrites comments runs
  `node scripts/comment-only-diff.mjs`. It shows that no code changed, and in
  test files nothing but the titles.

## License of contributions

aidevbridge is licensed under either of the Apache License, Version 2.0, or
the MIT license, at your option. Unless you explicitly state otherwise, any
contribution intentionally submitted for inclusion in this work by you, as
defined in the Apache-2.0 license, shall be dual licensed as above, without
any additional terms or conditions.
