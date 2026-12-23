# Maintaining the licenses

The release packages carry the license texts of their third-party software
from three selections: `docs/release/license-selection.windows-x64.json`,
`…macos-universal.json` and `…android-universal.json`. Each one binds its
inputs by SHA-256: own sources, lockfiles, files from `node_modules`, Cargo
packages with their license files, stored license texts and source archives.
When a bound input changes, `prepare` and `check` refuse the notices until the
change has been reviewed and bound again. The macOS and Android selections are
derived from the Windows selection.

## Commands

| Command | Effect |
| --- | --- |
| `npm run licenses:status` | Lists all differences of all three selections at once, own sources apart from third-party code and evidence. |
| `npm run licenses:rebind-own` | Rebinds changed, new and deleted own sources (the trees `src/`, `src-tauri/src/` …, own single files, the manifest of the own package). It does not touch third-party code. |
| `npm run licenses:check` | `prepare` and `check` for all three platforms, once nothing differs any more. |
| `npm run licenses:derive` | Derives macOS and Android again from the Windows selection (needs `NDK_HOME`, on Windows also for the macOS derivation). |

Third-party code and evidence are the lockfiles (`Cargo.lock`,
`package-lock.json`, `gradle.lockfile`), everything under `node_modules/`,
`vendor/` and `docs/release/`, `THIRD_PARTY_LICENSES.md` and every Cargo
package from the registry.

The CI job `licenses` (`.github/workflows/ci.yml`) runs
`release-license-status.mjs --ci`. It fails as soon as third-party code
differs, because a changed dependency needs its license review in the same
pull request. Own sources that differ do not make it fail; it only reports
them. When nothing differs, it checks all three platforms in full.

<a id="eigene-quellen"></a>
## Own sources

Own changes are rebound before a release at the latest:
`npm run licenses:rebind-own`, read the diff of the three selections,
`npm run licenses:check`, commit. Third-party code copied into an own file is
third-party code and needs a decision of its own.

Two cases stay manual, and the tool reports them under `manual`: a bound
input that is missing, and a build variable under `inputs.absent` that has
appeared.

Each selection names the version of the own package at eight places:
`scope.product_version`, the package entry and the manifest, the component
`cargo:aidevbridge@…` with its `version`, and the documents under
`tests/fixtures/rsa-signing/`. In the Windows selection, `npm run bump` also
sets them at the release; in the other two, `npm run licenses:derive` does.
Until then, the tool reports for macOS and Android the new package under
`inputs.cargo_packages` as `added` and the old one as `missing`, under
`manual`; `rebind-own` leaves both as they are.
`node scripts/release-version.mjs` shows where the version is still missing.

At the release, `npm run bump` also changes the version line of the own
package in `Cargo.lock` and `package-lock.json`. The selections bind both
files as third-party code, and `rebind-own` does not touch them. If the diff
shows only this line,
`node scripts/release-license-rebind.mjs --write --third-party Cargo.lock package-lock.json`
rebinds them in all three selections; then run `npm run licenses:derive`.

## Rust dependencies

1. `cargo update` (or a targeted `-p`), tests and Clippy.
2. On Windows x64, `node scripts/release-license-update-cargo.mjs`
   shows the plan. A package moves to the new version without review only if
   its declared license, its role in the release graph, its set of license
   files and the bytes of every bound file stay the same and every selected
   text is one of the package's own files. Everything under `review` needs an
   entry in `REVIEWED` with a note:
   - `changed`, `renames`, `added` and `declared` describe what changed; the
     script checks these facts.
   - `external` records how a text from outside the crate (its repository, a
     sibling crate, a shared text) was checked for the new version, for
     example by comparing it with the license file at the publish commit
     (`.cargo_vcs_info.json`).
     This also covers a source notice file of our own, such as
     `crypto-bigint-0.7.11-SOURCE-NOTICES.txt`,
     `futures-channel-0.3.34-SOURCE-NOTICES.txt` or
     `crypto-primes-0.7.2-SOURCE-NOTICES.txt`: look up the quoted lines in
     the new archive, create the file again for the new version and record
     under `external` how it was checked. Which notices ship this way, and
     why, is recorded in
     `license-crypto-bigint-notices-2026-11-05.json`,
     `license-source-notices-2026-11-06.json` and, for all components,
     `license-source-notices-2026-11-06-scan.json` (which also holds the
     rules for checking a new package). A `+` in the version becomes `-` in
     the file name (`toml-1.1.8-spec-1.1.0-SOURCE-NOTICES.txt`).
     A package that is only in the Android graph names its file under
     `notices` in `NEW_CRATES` of `scripts/release-license-select-android.mjs`.
   - `reason` replaces a reason whose evidence names the old version.
   - `new` decides a new package (MIT only), `role` a new role.

   Remove the entries of an earlier update from the table; its record keeps
   them.
3. `node scripts/release-license-update-cargo.mjs --write --date=YYYY-MM-DD`
   writes the Windows selection and the record
   `docs/release/license-rust-update-<date>.json`. A second update on the
   same day needs `--label=<name>` (record
   `license-rust-update-<date>-<name>.json`); the script does not overwrite an
   existing record. Then bind:
   `node scripts/release-license-rebind.mjs --write --add --platform=windows-x64 docs/release/license-rust-update-<date>.json`
   and `node scripts/release-license-rebind.mjs --write --third-party Cargo.lock`.
4. `npm run licenses:derive`. If the macOS or Android derivation asks for a
   decision (`No macOS decision for …`, `No Android decision for …`,
   `Stale … decision`), it goes into the tables of
   `scripts/release-license-select-macos.mjs` or
   `scripts/release-license-select-android.mjs`, with the same care as in
   step 2.
5. `npm run licenses:status` (no differences), `npm run licenses:check`,
   `npm run test:scripts`.

Example: `docs/release/license-rust-update-2026-10-29.json` and pull request
#15.

## npm dependencies

The selections bind what goes into the frontend bundle (the Tauri API modules,
xterm, `tslib`, Vite's modulepreload polyfill, the Babel helpers that oxc
inserts for private class members), with its license texts and notices. Since
Vite 8, rolldown's native library generates the polyfill and the helpers;
after an update of Vite or rolldown, check both again, as in
`license-frontend-vite-8-2026-11-05.json`. `vite.config.ts` keeps the license
comments in the bundle (`comments.legal` for JS, a plugin for CSS);
`scripts/check-dist-notices.mjs` checks them after every build. For an update,
move the affected `npm:` components of the Windows selection by hand
(version, URLs, reason), create a record under `docs/release/`
(examples: `license-frontend-tauri-2.12-2026-10-29.json`,
`license-frontend-vite-8-2026-11-05.json`) and add it to `decision_reports` of
the Windows selection, rebind the changed files with `--third-party`, update
`THIRD_PARTY_LICENSES.md`, then run `npm run licenses:derive` and the checks
as above. `scripts/release-license-inventory-frontend.mjs` reads the polyfill
from the rolldown library of the platform it runs on: the path, hash and byte
offset hold only for that platform, the hash of the polyfill text holds
everywhere.

## Vendored crates (`vendor/`)

`vendor/russh` is russh with our own changes. Cargo sees it as a path
package; `cargo audit` and Dependabot do not see it (the job `vendored` in
`audit.yml` covers it instead). An upstream change, such as the ones to 0.65.0
on 2026-10-30, to 0.65.1 on 2026-11-05, to 0.65.4 on 2026-11-23, to 0.66.0
on 2026-12-06 and to 0.67.1 on 2026-12-23:

1. Download the old and the new package from crates.io and check them against
   the checksum in the index, the old one also against `UPSTREAM-SHA256SUMS`.
2. Carry the own changes over with a three-way merge (`git merge-file`: own
   version, old package, new package), resolve conflicts by hand, write
   `UPSTREAM-SHA256SUMS` and `AGENTBRIDGE-PATCH.md` again, and update the
   exact version in `src-tauri/Cargo.toml` and the comment in the root
   manifest. Remove accepted advisories that the new version fixes from
   `ACCEPTED` in `scripts/check-vendored-advisories.mjs` and from
   `SECURITY.md`. Since 0.66.0, russh builds an algorithm only with its
   feature, and the app turns the default features off: add new or renamed
   features to the russh line of `src-tauri/Cargo.toml` and to
   `.github/workflows/vendored.yml`
   (`scripts/vendored-workflow.test.mjs` compares the two). The test
   `the_app_offers_the_algorithms_it_negotiated_before` pins the
   negotiated algorithms; if it changes, that is a decision.
3. Test the app (`--test-threads=4`), and run the tests of the crate in a
   temporary workspace with a copy and the production features, as described
   in `AGENTBRIDGE-PATCH.md`. The same library and integration tests also run
   in `.github/workflows/vendored.yml`, in the pull request of the update and
   afterwards on every change to the crate.
4. Licenses: `node scripts/release-license-update-cargo.mjs --write --date=…`
   moves the component (declared license and license file unchanged). Bind
   the record with `--add`, `Cargo.lock` with `--third-party`, and the
   reviewed tree with `node scripts/release-license-rebind.mjs --write --tree vendor/russh`,
   then run `npm run licenses:rebind-own`, `npm run licenses:derive` and
   `npm run licenses:check`.

<a id="android-bibliotheken"></a>
## Android libraries

Each library of the release runtime from
`src-tauri/gen/android/app/gradle.lockfile` needs a decision in the table
`MAVEN` of `scripts/release-license-select-android.mjs` (license, texts from
the archive, source repository). Gradle writes the lockfile with CRLF;
convert it to LF before binding.

An update of the Android libraries or the Gradle plugins, such as the one to
AGP 9.3 and Kotlin 2.2 on 2026-11-05:

1. Change the versions in `app/build.gradle.kts` or in the root and
   `buildSrc` manifests, and run `tauri android build` once
   (on Windows without Developer Mode, then copy the `.so` files to
   `app/src/main/jniLibs/<abi>/` and call `gradlew` directly).
2. In `src-tauri/gen/android`, write the locks again:
   `gradlew :app:dependencies --write-locks` (the app) and
   `gradlew buildEnvironment --write-locks` (`buildscript-gradle.lockfile`,
   `buildSrc/gradle.lockfile`), all with LF.
3. Write the checksums again, after `gradlew --stop` and without the folders
   `.gradle`, `build`, `buildSrc/.gradle`, `buildSrc/build` and `app/build`:
   `gradlew --no-configuration-cache --refresh-dependencies
   --write-verification-metadata sha256 buildEnvironment :app:dependencies
   assembleUniversalRelease bundleUniversalRelease assembleUniversalDebug`
   (with `-PabiList=arm64-v8a -ParchList=arm64 -PtargetList=aarch64` and
   without the Rust tasks). `aapt2` is a separate artifact for each build
   platform: add the entries for Linux, macOS and Windows by hand, with the
   SHA-256 of the files from Google Maven. Keep the file at LF. Without
   `--refresh-dependencies`, Gradle takes what it has already resolved from
   its cache and does not record it; CI then fails at the verification.
4. For each new or changed library of the runtime classpath, add an entry to
   `MAVEN`; new texts from an upstream repository (such as Kotlin's
   `license/`) go under `docs/release/licenses/` with the version in the
   name. Then run `npm run licenses:derive`, `licenses:status` and
   `licenses:check`.

The derivation picks the archive of a library as Gradle does: through the
Android runtime variant of the module metadata (`.module`), otherwise
`<artifact>-<version>.aar` or `.jar`. If the variant redirects to another
module, `MAVEN` needs a `redirect` to exactly that module.

The NDK evidence (`evidence.ndk.targets.<target>.built_library` in
`license-android-universal-2026-10-28.json`) states for each ABI which
libraries `libaidevbridge_lib.so` needs (only Android system libraries) and
whether the NDK's libunwind and CRT objects are in it, along with the SHA-256
of the build it was read from. Since 2026-11-11, every run of `android.yml`
reads this after the build from `target/<target>/release/`
(`scripts/android-native-evidence.mjs`, artifact `android-native-evidence`),
a release run for all three ABIs, and fails when one of these statements no
longer matches the bound evidence. It does not compare the SHA-256, which
changes with every version.

The derivation keeps the bound evidence instead of reading a local library
under `target/`: the builds that ship are those of CI, and up to 0.3.2 a local
build gave old values or `null`, which had to be restored by hand. It takes
new evidence from the file of a release run (a trial run with **release** or a
tag run), for example when the step in `android.yml` fails: download the
artifact `android-native-evidence`, then run
`npm run licenses:derive -- --native-evidence <file>`. It refuses a file that
lacks an ABI (a preview build builds only arm64). The bound evidence comes
from trial run 43005268807 on `4243ed2` (0.3.3). Its SHA-256 belongs to that
build, not to the shipped one: the frontend inside the library carries the
commit, and the tag is on the merge commit.

At the release, the version in the Windows selection (see above) is followed
by the derivation `npm run licenses:derive`: only the derivation writes the
version into the macOS and Android selections and into their evidence and
inventories, and writes their reference to the Windows selection
(`base_selection`) again. `scripts/release-version.test.mjs` checks the
version in all three selections on every push; no tool checks the reference
to the Windows selection.

## Tauri CLI and installer tools

The release scripts bind the bundler to a CLI version
(`CLI_VERSION`, `BUNDLER_DOWNLOADS` and `DOWNLOAD_SOURCE` in
`scripts/release-windows-artifacts.mjs`, `CLI_VERSION` in
`scripts/release-macos-artifacts.mjs`); tests compare them with
`package-lock.json`. A CLI update means: read the Windows part of the bundler
between the two tags, check new downloads against the bundler's checksums,
compare the license texts, verify a new source archive against its git tree,
build locally with `npm run build:windows`, and read out the setup and the
MSI and compare them with the last release. Example:
`docs/release/windows-installer-nsis-3.13-2026-10-30.md` and pull request
#16.

## Rust toolchain

The toolchain is part of the standard library evidence
(`docs/release/licenses/rust-1.97.1-*`, the `STDLIB` tables of the two
derivations, the `rust-toolchain:*` components of the Windows selection) and
of the check `scope.rust_toolchain` in `scripts/release-licenses.mjs`; a
change of toolchain is a stage of its own. `scripts/rust-toolchain.test.mjs`
lists the places that name the version and must move with a change, from the
release scripts through the license selections to the workflows and the build
guide; it reports each one that differs from `rust-toolchain.toml`. The
standard library evidence is not among them.

## Before the merge

No differences, `check` green for all three, and for changes to third-party
code or release tools, the trial runs of `android.yml` and `packages.yml` with
`release=true` on the branch.
