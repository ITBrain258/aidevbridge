# Roadmap after 0.3.16 (plan of 2026-12-19)

This plan sets the order of the work from here on. On 2026-12-19 the
maintainer took the recommendations of section 5 (D1 to D6) and left the
website out of it: the maintainer looks after it separately and later, and
until then the work is on the product alone. The package numbers of the
[roadmap of 2026-11-23](2026-11-23-fahrplan.md) (Z3.x, Z4.x, P1 to P6) and
its decisions E1 to E12 stay. Where this plan says nothing, the old one
applies. The open points are numbered as in [`stand.md`](../stand.md).

## 1. Where we stand

- **Release:** 0.3.16 of 2026-12-15. Every run on `main` is green; CodeQL and
  secret scanning have nothing open.
- **One alert:** Dependabot #23 of 2026-12-17, Vite 8.3.6,
  GHSA-p4f5-76q4-ffq7, critical.
  - It hits a Vite dev server that the network can reach. Here that is only
    the case while `TAURI_DEV_HOST` is set, as `tauri android dev` does.
  - The shipped app holds no Vite: `npm audit --omit=dev` finds nothing.
  - The weekly run of `audit.yml` (Mondays) fails on it from 2026-12-21.
- **A bug the maintainer reported:** Shift+Enter sends the message instead of
  starting a new line (point 26).
- **Usage:** 2 stars, no fork, no issue or pull request from outside.
  - 0.3.13 to 0.3.16 have 2 to 4 downloads per asset, and the release check
    itself downloads each asset once.
  - The app is still the maintainer's own tool.
- **Hand checks:** closed by the maintainer on 2026-12-19, without a detailed
  run (section 2).

## 2. What the closed hand checks change

**The decision.** On 2026-12-19 the maintainer wrote (translated): the hand
checks are done; if something is wrong, they will report it; there is no time
to test in detail.

**What it is and what it is not.**
- It is a decision, not a result: the checks were closed without a detailed
  run, no result was recorded, and the log of the
  [hand acceptance](../abnahme-handarbeit.md) gets no row.
- `stand.md` marks the points it closes with the new status `waived`.
- It did not settle the five small decisions of section 5; D4 settled them.

**The release rule (D3).** Without the appointment of the old roadmap's §5
and its step in the cadence of E2, a release needs:
- green CI and the dry runs with **release**
- the live suites against the test hosts whenever Rust changed
- from train C on, the automated window run (P5)

The tag stays the maintainer's go each time. Section 6 names what this rule
leaves unchecked.

**The gates that needed a person:**

| Gate | It held back | Decided (D3 to D6) |
| --- | --- | --- |
| Device test of `STALL_TIMEOUT` and of the APK (point 11) | Jackson 2.18.11 (Z1.5); Android in the background (Z4.6) | Jackson is updated without the device test (D5). Z4.6 stays parked until Play has testers. |
| Acceptance at a Mac window (point 9) | the Mac parts of Z3.4 (`IdentityAgent`) and Z3.7 (Dock badge) | Both are client features at the window. They get the CI build and install test only; the window stays unverified, and so does Apple silicon. |
| A second computer, installed from the README only (point 7) | winget (Z3.11) | The Windows test host takes its place (D6). The winget pull request stays under the maintainer's account. |
| A real screen reader | Shift+F10 (point 16) | Decided without it (D4). |
| The social preview | the picture still says "Linux hosts" | Claude renders the new picture; the upload stays a click of the maintainer. |
| Play Console | the closed test | Parked until there are testers. |

## 3. Recommended order

Each train is a set of pull requests. A release follows when a train is done
and the maintainer gives the go.

### Train A: two fixes, then 0.3.17

- **A1 Vite 8.3.7 or later**, before 2026-12-21 if possible. Done:
  Vite 8.3.8 in PR #152, merged on 2026-12-19; Dependabot #23 is fixed.
  - It gets its own pull request (point 12).
  - `package-lock.json` is bound in all three license selections, so the
    licenses are rebound.
- **A2 Shift+Enter** (point 26). Measured on all four test hosts on
  2026-12-19; the maintainer chose `ESC CR`. Done: PR #153, merged on
  2026-12-19.
  - First a measurement on the test hosts, each with its own test socket:
    what `ESC CR` and a line feed do in Claude Code, Codex, bash, zsh and
    PowerShell under psmux.
  - Then one pull request. The key handler in `src/terminal.ts` sends the
    chosen sequence for Shift+Enter.
  - It comes with a unit test and an addendum to UX spec §6.1, because one
    more key no longer reaches the terminal unchanged.
- **A3 Texts that still say "Linux hosts":** done on 2026-12-19, on the
  maintainer's yes. The store texts and the Play feature graphic said it
  too.
  - the repository description, a GitHub setting changed on the
    maintainer's yes
  - `docs/images/social-preview.png`, rendered by
    `scripts/readme-images/render.mjs` and uploaded by the maintainer
  - the short and full store descriptions in both locales, and the feature
    graphic from `fastlane/store-graphics/feature-graphic.html`, rendered by
    `scripts/android-store-graphics.ps1`
- **Release 0.3.17** with A1 and A2.

### Train B: the newest tmux versions (Z3.1, re-scoped)

Measured on 2026-12-19 in PR #156
([report](../messungen/messung-2026-12-19-tmux-newest.md)): all seven
versions behave as 3.6 and 3.8 and are admitted. The same day, the tmux
packages of Debian 13 (3.5a), Ubuntu 24.04 and 26.04, Fedora 44 (3.8, not
3.7), Alpine and Arch answered with a measured version.

This is the largest barrier for anyone else. A host whose `tmux -V` is not
exactly 3.0, 3.3a, 3.4, 3.6, 3.8 or 3.8a lists its sessions by name only,
with the status "Unknown". The core of the app is missing there.

- **Scope:** the maintainer decided on 2026-12-12 to aim at the newest
  versions only. That means 3.5a, 3.6a and 3.6b, and 3.7 to 3.7c; Debian 13
  ships 3.5a and Fedora 44 ships 3.7, as noted on 2026-12-12 and not
  re-checked here.
- **Dropped:** 3.2a, which the [Z3.1 plan](2026-12-09-z3-1-tmux-versions.md)
  still names, because it is old.
- **How:** each version gets a matrix line in
  `.github/workflows/tmux-versions.yml` (E5: a runner measurement counts),
  then a measurement report and a pull request, per version or per group.
- **Then:** the matrix of Z3.2 (the concurrent session list) shrinks to the
  measured new versions.

### Train C: a safety net in place of the appointment

- **P5 the automated window run** on the development PC, over CDP and
  against a test host with its own socket. It covers the logic steps of hand
  acceptance §12 and the CSP of §10.
- **P4 a UI scenario check in CI**, without a new dependency. It checks:
  - contrast in every theme and accent
  - `forced-colors`
  - the names in the accessibility tree
  - "+n more" at narrow widths
  - which host an action hits
- **Z3.3 agent signals:**
  - a weekly early warning in CI that compares Claude Code's field table and
    Codex's constants with the measured values
  - a new measurement of the status signals with the current Claude Code and
    Codex on the test hosts

### Train D: before the app reaches more people

- **Z3.10 a log file** (E12: in the settings folder, 2 × 1 MB, host IDs and
  error codes only). Without it, someone else's bug report has nothing to go
  on.
  Merged as PR #157 ([spec](../specs/2026-12-19-log-file-design.md)).
- **Z3.12 a host key of another type**, refused as strictly as OpenSSH does
  (E10: before winget).
  Measured first with OpenSSH 10.6p2 and 9.5p2, which refuse such a key as
  changed ([measurement](../messungen/messung-2026-12-19-openssh-other-key-type.md)).
  Merged as PR #158.
- **Z3.8 removing an old host key in the desktop app.** After it come the
  deferred wildcards (point 14).
  Built as "Remove old key" after a measurement of `ssh-keygen -R`
  ([spec](../specs/2026-12-19-remove-old-host-key-design.md),
  [measurement](../messungen/messung-2026-12-19-ssh-keygen-remove.md)),
  PR #159.

### Train E: reach (E1, cheap steps only)

Train E begins after trains B and D. Steps marked H need the maintainer.
The website is not part of this plan (decision of 2026-12-19).

- **winget (Z3.11, H):** first an install from the README alone on the
  Windows test host. The pull request in `winget-pkgs` runs under the
  maintainer's account and token.
  Manifests written and tested on 2026-12-20
  ([publishing](../winget-publishing.md)); the install from the README
  alone and the submission are left.
- **The repository:**
  - a short clip in the README of a session that turns "Waiting"
  - GitHub Discussions
  - a code of conduct, which the community profile lacks
  - a few issues marked "good first issue"
- **Announcements (H):** on the maintainer's own accounts. Their plan is kept
  outside this repository.
- **Signing:** no money for it until there are users (E1, E11). It is looked
  at again after the first reports from outside.

### Train F: larger features, each with its own spec

The packages of the old train 4, in the recommended order:
1. Z4.2: the "done" hint.
2. Z4.1: a preview of the waiting question.
3. Z4.4: placeholder tiles at start.
4. Z4.3: the toast, on its own decision (E9d).
5. Z4.5: eight tiles.
6. Z4.8: Linux as a client.

Z4.6 stays parked (section 2), Z4.7 waits for a measurement, and Z4.9 waits
for E11.

### Alongside the trains

- **Dependencies:** each update is its own pull request.
  - Jackson 2.18.11 on Android (D5).
  - Tauri v3 and TypeScript 7 once they are final.
- **P2:** shorten `stand.md`. It has 517 lines; "Last check" goes down to at
  most ten lines.
- **P3 `release:prepare` and `release:verify`:** every release repeats the
  same steps by hand.
- **Only when the code is touched anyway:**
  - the rest of train 2 (German runtime strings, about 440 in Rust)
  - the list "only when touching the place" in §6 of the old roadmap
- **Between the trains:** Z3.2, Z3.4 to Z3.7 and Z3.9.

## 4. Who does what

- **Claude:** trains A to D, the specs of train F, and P2 to P5, each after
  its decision.
- **The maintainer:**
  - the decisions in section 5
  - the go for each tag
  - a report when something looks wrong
  - the H steps of train E

## 5. Decisions

The maintainer took every recommendation on 2026-12-19.

| No. | Question | Recommendation, taken |
| --- | --- | --- |
| D1 | The order A, B, C, D, E, F (section 3) | Yes. |
| D2 | Release 0.3.17 once A1 and A2 are merged | Yes. |
| D3 | The release rule without the hand appointment (section 2) | Yes. |
| D4 | The five small decisions still open | Keep each as built: the `#` rule as measured and typing ahead while a terminal opens (U5), both point 10; Shift+F10 as it behaves today (point 16); a leading dot switches on "Show hidden entries" (point 22); the choices of the themes spec §2 as shipped (point 25). |
| D5 | Jackson 2.18.11 on Android without a device test | Yes: the APK is for the maintainer's own use, and they report what breaks. |
| D6 | The Windows test host as the second computer for winget | Yes, when train E begins. |

## 6. Limits of this plan

- What stays unchecked under the release rule of D3: P5 drives only the
  Windows window (WebView2). WKWebView on macOS, an Android device and a
  screen reader are checked by nothing in this plan; there the maintainer's
  reports are the only signal.
- The tmux versions of Debian 13 and Fedora 44 come from a note of
  2026-12-12 and were not checked again.
- The usage figures are those of 2026-12-19: stars, forks and the
  `download_count` of the release assets.
- No size was estimated. Each train is as large as its pull requests turn
  out to be.
