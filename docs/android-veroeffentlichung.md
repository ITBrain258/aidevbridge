# aidevbridge on the Google Play Store: a guide

As of 2026-11-06. This guide leads from the finished Android project in `main`
to the app on the Play Store and to every later update. The decisions behind
it are in the [Android spec 2026-10-27](specs/2026-10-27-android-design.md),
the state of the steps in the
[Android plan 2026-10-27](plans/2026-10-27-android.md).

In short: **A** is done. **B** and **D** each take about a quarter of an hour
at the PC. **C** is the Play Console, with waiting times at Google: the account
check (days), for a new personal account a closed test with 12 testers over 14
days, then the review of the app (usually 1 to 7 days). **E** is every later
update: a tag, nothing else.

---

## A What is already done

Everything here is in `main`; since 0.2.4 the APK is attached to every release.

- **Android project** under `src-tauri/gen/android`: target Android 17 (API
  37), from Android 7.0 with Android System WebView 105 or newer (otherwise a
  notice at start with a way into the Play Store), app icon, dark theme,
  edge-to-edge display with room for the system bars and the keyboard, no
  cloud backup of the keys, the permissions Internet and, from Android 17,
  "Nearby devices" for hosts on the local network.
- **Backend**: runs on Android (the app's own folders instead of `~/.ssh`),
  generates or imports keys on the device.
- **Phone interface**: compact view with a session drawer, key bar (Esc, Tab,
  Ctrl, Alt, arrows …), Android back gesture.
- **CI** `.github/workflows/android.yml`: builds AAB and APK on every tag,
  signs them in a job of its own, attaches the APK to the GitHub release and
  uploads the AAB to Google Play once a service account is set up (D2).
- **Store listing** in `fastlane/metadata/android/` (German and English):
  title, short and full description, release notes, icon 512 × 512, feature
  graphic 1024 × 500. Privacy policy `PRIVACY.md`.
- **License selection for Android** (`docs/release/license-selection.android-universal.json`):
  Rust crates, NDK parts and all Java/Kotlin libraries; the release run puts
  the texts into the app and checks them (Android spec 2026-10-27 §8).

What is missing, and only you can do: create and verify the accounts, take
screenshots on a real device, and test on the phone.

---

## B At the PC, once

### B1 Tools and signing key

For local builds: the Android SDK (platform `platforms;android-37.0`, build
tools, NDK r29) in `%LOCALAPPDATA%\Android\Sdk`, JDK 21 in
`%USERPROFILE%\.jdks\jdk-21.0.12.1+1` and the Rust targets for Android. The
signing key lives outside the repository; `scripts/android-github-secrets.ps1`
looks for it in `%USERPROFILE%\aidevbridge-android-signing\`. The secrets for
signing in CI live in the environment `android-release` (D1).

### B2 Windows Developer Mode (for local Android builds)

`tauri android build` links the built library in through a symlink, and
Windows allows symlinks only in Developer Mode:
**Settings → System → For developers → Developer Mode: On.**
Without it, a local build stops after compiling with "Creation symbolic
link is not allowed". CI does not need it.

After that, this builds in the repository:

```powershell
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:NDK_HOME     = "$env:LOCALAPPDATA\Android\Sdk\ndk\29.0.14206865"
$env:JAVA_HOME    = "$env:USERPROFILE\.jdks\jdk-21.0.12.1+1"
npm run tauri -- android build --apk --aab --target aarch64
```

The result, signed with your key:
`src-tauri\gen\android\app\build\outputs\apk\universal\release\app-universal-release.apk`
and `...\bundle\universalRelease\app-universal-release.aab`.

A locally built package contains the license texts only if they are in the
assets before the build. For a package that you pass on or upload, run this
before the build:

```powershell
node scripts/release-licenses.mjs prepare android-universal
New-Item -ItemType Directory -Force src-tauri\gen\android\app\src\main\assets\licenses | Out-Null
Copy-Item -Recurse -Force out\release-notices-android\* src-tauri\gen\android\app\src\main\assets\licenses\
node scripts/release-licenses.mjs check android-universal
```

`prepare` refuses a changed input (then rebind the selection first, see E2)
and does not overwrite an old folder `out\release-notices-android` that
differs; delete that folder first. The release runs of CI do all of this on
their own.

**Android Studio** (optional): at the first start, choose "Custom" and give
`%LOCALAPPDATA%\Android\Sdk` as the SDK, then open
`src-tauri\gen\android`. As the Gradle JDK it takes Java 21 from
`~\.jdks` (the project asks for it in `gradle/gradle-daemon-jvm.properties`).
The build is not tested with the bundled Java 25.

### B3 Test on your own phone

The browser can only approximate the phone view. On a real phone:

1. Download `aidevbridge-<version>-android.apk` from the release page, copy it
   to the phone (cable, cloud, mail to yourself) and open it there;
   Android asks once whether this source may install apps.
   Or by cable: turn on "USB debugging" in the phone's developer options,
   then run `& "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe" install -r <apk>`.
2. Test (checklist):
   - Add a host with **Generate new key…**, append the line it shows to
     `~/.ssh/authorized_keys` on the host (for example through aidevbridge on
     the desktop), connect, and confirm the host key.
   - Alternatively **Choose file…** with a private key file, or
     **Password**.
   - Open a session: the terminal fills the screen, the keyboard opens when
     you tap the terminal, the key bar sits above the keyboard, Ctrl then C
     interrupts, and the arrows work in the shell and in `less`.
   - "Sessions" at the top: open and close the drawer, the back gesture
     closes it, open a second session and switch between the two.
   - Send the app to the background and return after a few minutes: the
     host reconnects.
   - Rotate to landscape.
   - Only with Android 17 or newer and a host on the local network (such as
     `192.168.x.x`): before the first connection, Android asks for "Nearby
     devices"; after "Allow" the app connects. Then set Settings → Apps →
     aidevbridge → Permissions → Nearby devices to "Don't allow", connect
     again and decline in the dialog: instead of a timeout, the message with
     the way into the settings appears, and the app does not keep trying on
     its own. Allow it again in the settings: the next connection works
     without a dialog. A host on the internet connects without a dialog. With
     several local hosts and the permission declined, the app asks only once
     at start. On Android 16 and older, no dialog appears. If you have a VPN
     into your own network (such as WireGuard): connect over the VPN with the
     permission declined; the connection works, and after an interruption
     the app reconnects on its own, without a message about the permission.
3. **Screenshots:** under
   `fastlane/metadata/android/<language>/images/phoneScreenshots/` there are
   already three provisional ones (terminal, host list, new key). They show
   the real interface with sample data, rendered in the browser with
   `scripts/readme-images/render.mjs phones`; fonts and system bars differ
   from the phone. Better: take your own on the phone during the test
   (Power + Volume down) and replace the files `1.png` and so on. Do not show
   real host names or content that you do not want to publish.

Note errors and anything odd, and fix them before the next release.

### B4 Back up the signing key

Copy the folder with the key and the password (default
`%USERPROFILE%\aidevbridge-android-signing\`) to a second place:
a password manager with a file attachment, or an encrypted USB stick. Never
into the repository, never into a chat or a mail.

---

## C Google Play Console

### C1 Create the developer account

1. <https://play.google.com/console/signup> with the Google account under
   which the app is to appear.
2. **Account type:** personal (for yourself) or an organization (needs a
   D-U-N-S number). For an open source project of one person: personal.
3. One-time fee of 25 US dollars.
4. **Verify your identity:** ID document, address, phone number, contact
   email. In addition, the Play Console app on an Android phone confirms that
   you have access to a real device. The check takes from hours to a few
   days.
5. The developer name and a contact email are public. Feel free to use a
   separate address for this; the private postal address stays hidden for a
   personal account without sales.

### C2 Create the app

**All apps → Create app**

| Field | Entry |
| --- | --- |
| App name | `aidevbridge` |
| Default language | English (United States) – en-US |
| App or game | App |
| Free or paid | Free |
| Declarations | Confirm the Developer Program Policies and US export laws |

The package name is fixed from the first upload on:
`io.github.itbrain258.aidevbridge`.

### C3 Store listing

**Grow → Store presence → Main store listing**

- App name: the content of `fastlane/metadata/android/en-US/title.txt`
- Short description: `.../en-US/short_description.txt`
- Full description: `.../en-US/full_description.txt`
  (Play accepts the `<b>` markup)
- App icon: `.../en-US/images/icon.png`
- Feature graphic: `.../en-US/images/featureGraphic.png`
- Phone screenshots: `.../en-US/images/phoneScreenshots/1.png` to `3.png`
  or your own from B3 (at least 2)
- Optional tablet screenshots (7 and 10 inch); without them, the app appears
  on tablets with the note that it is not designed for them.

Then **Add translation → German (de-DE)** with the files from `de-DE`.

**Store settings:** app category **Tools**, tags (for example one for
developers), contact email (public), website
`https://github.com/ITBrain258/aidevbridge`.

### C4 Privacy policy

**Policy → App content → Privacy policy:**
`https://github.com/ITBrain258/aidevbridge/blob/main/PRIVACY.md`.

### C5 App content (questionnaires)

**Policy → App content**, "Start" for each:

| Section | Answer |
| --- | --- |
| Ads | No, no ads |
| App access | "All or some functionality is restricted" → instructions below |
| Content rating | Questionnaire, category "All Other App Types"; every question No (no violence, no sexuality, no gambling, no user-to-user interaction, no location sharing, no digital purchases) → PEGI 3 / USK 0 |
| Target audience | 18 and over; appeals to children: No |
| News app | No |
| Data safety | see below |
| Advertising ID | No, the app does not use an advertising ID |
| Government app | No |
| Financial features | None |
| Health | No health features |

**App access, text for the reviewers** (English):

> aidevbridge is an SSH client. It needs no account. To try the main
> function, add any Linux host that you can reach over SSH and that has tmux
> 3.0 or newer installed: tap "Add host", enter host name, user and port,
> choose "Password" or "Generate new key…" (then add the shown public key to
> ~/.ssh/authorized_keys on the host), and tap Connect. The host's tmux
> sessions appear in the list; tap one to open its terminal.

If you want to provide a test host (it speeds up the review, but is not
needed): set up a small VPS with a user of its own and only tmux, and enter
its credentials here.

**Data safety:**

1. "Does your app collect or share any of the required user data types?" →
   **No**. The reason, for you: the app sends data only to servers that
   users enter themselves, and only end-to-end encrypted over SSH; Google
   exempts data sent this way from the disclosure requirement. Nothing goes
   to you or to third parties.
2. That completes the questionnaire: Play asks the questions about
   encryption and deletion only after a "Yes".

The permission `ACCESS_LOCAL_NETWORK` ("Nearby devices", from target SDK
37) changes none of these answers: the app does not search for devices and
collects nothing, it only connects to the hosts entered. Google's
documentation names no separate declaration form for this permission; with
the first App Bundle for target SDK 37, check anyway whether the Play Console
flags anything.

The log file (`aidevbridge.log`, [spec](specs/2026-12-19-log-file-design.md))
changes none of them either: it stays in the app's private storage and the
app sends it nowhere, and Google counts as collected only data that leaves
the device.

### C6 Upload the first version (internal testing)

The very first version must be uploaded by hand; after that, CI takes over.

1. **Test and release → Testing → Internal testing → Create new
   release.**
2. **App signing:** accept "Play App Signing" with a key created by Google
   (the default). From then on, your key is the upload key.
3. Upload the App Bundle: the signed AAB from the run of a tag (section E,
   artifact `android-signed`).
4. Release name such as `0.2.5`, release notes from `changelogs/default.txt`.
5. **Save → Review release → Start rollout to Internal testing.**
6. **Testers:** create an email list (up to 100), and send the join link to
   yourself and the testers. The app then reaches the phone through Play.

Play may warn that there is no deobfuscation file and that native debug
symbols are missing. Both are notices, not errors; CI uploads the R8 mapping
(`mapping.txt`) from the second upload on.

### C7 Closed test with 12 testers (new personal accounts only)

New personal developer accounts may go to production only after a closed test
with **at least 12 testers** has run for **14 days in a row**.

1. **Testing → Closed testing → track "Alpha" → Testers:** a Google
   Group or email list with at least 12 people (colleagues, friends; each
   needs a Google account and an Android device).
2. Move the release from internal testing to the closed test ("Promote
   release"), or set the track to `alpha` for good (D3).
3. Each tester opens the join link, opts in, installs the app and keeps it
   for 14 days. If the number of testers drops below 12, the period starts
   again.
4. After that, the **Dashboard** shows **"Apply for production access"**:
   answer a few questions about the test. Google usually answers within a
   week.

An organization account does not need this step.

### C8 Production

**Production → Create new release** (or promote the release from the
closed test) → choose the countries (all) → **Send for
review.** The first review usually takes 1 to 7 days. After that, the app is
public at
<https://play.google.com/store/apps/details?id=io.github.itbrain258.aidevbridge>.

---

## D Set up automation, once

### D1 Signing key into CI

Once, in the repository (done on 2026-10-29):

```powershell
pwsh -File scripts/android-github-secrets.ps1
```

This creates the GitHub environment `android-release`, allows it only for tags
`v*` and sets the four secrets `ANDROID_KEYSTORE_BASE64`,
`ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD` in
it. Only the jobs `sign` and `play` of a tag run see them. The rule "tags only"
is the actual protection: without it, any workflow of any branch in the
repository could name the environment and read the key. In addition, the
ruleset "Release tags v*" (Settings → Rules → Rulesets, since 2026-10-29) lets
only an admin create, move or delete such tags.

With `-RequireApproval`, each of these runs also waits for your approval under
**Actions → the run → Review deployments**, twice per release (signing, upload
to Play). You can check both under **GitHub → Settings → Environments →
android-release**.

### D2 CI access to Google Play

1. <https://console.cloud.google.com> → new project "aidevbridge-play".
2. **APIs & Services → Library → "Google Play Android Developer API" →
   Enable.**
3. **IAM & Admin → Service accounts → Create service account**, name
   `github-release`, assign no role → done. Then, at the service account,
   **Keys → Add key → JSON** → the file is downloaded.
4. **Play Console → Users and permissions → Invite new users:** the
   email address of the service account
   (`github-release@…iam.gserviceaccount.com`). Under **App permissions**,
   add aidevbridge with "Release apps to testing tracks" and, if CI should also
   release straight to production, "Release to production …".
   **Invite user.**
5. In the repository:

   ```powershell
   pwsh -File scripts/android-github-secrets.ps1 -SkipKeystore -PlayServiceAccountJson "$HOME\Downloads\<file>.json"
   ```

   Then delete the JSON file.

### D3 Choose the track (optional)

Without further settings, every tag uploads to **internal testing**; from
there you promote it in the Play Console. To publish directly:
**GitHub → Settings → Secrets and variables → Actions → Variables:**
`PLAY_TRACK` = `production` (or `alpha` for the closed test).
As long as the app has never been reviewed, Play requires drafts: then set
`PLAY_RELEASE_STATUS` = `draft` and release the draft in the Console. A
manual run takes this variable with the choice `variable` (the default), or
another track that you choose there.

---

## E Every new version

1. Raise the version as before: `npm run bump 0.3.0`, update `CHANGELOG.md`.
2. **Rebind the license selections**, after raising the version: each
   selection (Windows, macOS, Android) binds the sources, lockfiles and
   workflows by their hashes; after any change to them, the release run
   refuses that selection, and `licenses:derive` asks for the new version in
   the Windows selection. The steps are in
   [Maintaining the licenses](lizenzen-pflegen.md#own-sources) and in
   `CONTRIBUTING.md`, section "Releases".
3. The store text for this version in both languages:
   `fastlane/metadata/android/<language>/changelogs/<versionCode>.txt`, with
   versionCode = major × 1,000,000 + minor × 1,000 + patch (0.2.8 → 2008,
   0.3.0 → 3000; at most 500 characters). Without the file,
   `scripts/store-changelog.test.mjs` fails (job `scripts`, required before
   the merge); if a tag uploads to Google Play without it, `android.yml`
   takes `default.txt` with a warning, and Play shows "First Android
   release". In addition, the short English summary for the release page on
   GitHub, `docs/release/notes/<version>.md`, written for all platforms;
   without it, `scripts/release-notes.test.mjs` fails.
4. **Trial run without a tag**, before every tag: on the release branch,
   **Actions → Android → Run workflow → release ✓**, and the same for
   **Packages → release ✓**. This builds everything like a release and checks
   the license texts and the product version of the selections, but signs and
   publishes nothing. The required checks of the pull request do not check
   the product version.
5. Merge the release branch into `main` through a pull request. Until the tag,
   merge nothing else that changes a bound file, such as `android.yml` or an
   Actions update from Dependabot. Then check that `package.json` carries the
   new version on the merge commit, and set the tag on `main`: both workflows
   build a release only from a commit that is on `main`.
   Only an admin may create tags `v*` (D1):

   ```powershell
   git tag v0.3.0
   git push origin v0.3.0
   ```

6. Automatically: `packages.yml` builds Windows and macOS; `android.yml`
   builds, signs, attaches `aidevbridge-0.3.0-android.apk` to the release and
   uploads the AAB to the Play track. With `-RequireApproval` (D1), the
   Android run waits for your approval. The release gets the "Latest" mark
   only when the APK and the desktop packages are attached to it; until then,
   `/releases/latest` points to the previous one.
7. In the Play Console, promote the release (unless the track is
   `production`).

If a job fails, use **Re-run failed jobs** in the run of the tag: it takes
the files that are already signed. A new manual run (**Run workflow**, tag
`v0.3.0`) must select the tag under "Use workflow from", not `main`; otherwise
the environment does not let it at the key. Such a run builds and signs
again. Play does not accept an uploaded version a second time; in that case,
make a new patch version.

---

## F When something goes wrong

| Message | Cause and fix |
| --- | --- |
| `Creation symbolic link is not allowed for this system` | Windows Developer Mode is off (B2). |
| `Unsupported class file major version 69` | Gradle or a plugin runs on Java 25; set `JAVA_HOME` to JDK 21, or choose Gradle JDK 21 in Android Studio. |
| `Dependency verification failed` | A dependency is new or has a different checksum than in `gradle/verification-metadata.xml`; after an intended change, write the file again ([Maintaining the licenses](lizenzen-pflegen.md#android-libraries)). |
| `SDK location not found` | Set `ANDROID_HOME`, or put `sdk.dir=C\:\\Users\\<name>\\AppData\\Local\\Android\\Sdk` in `src-tauri/gen/android/local.properties`. |
| Play: "Version code … has already been used" | Raise the version (E1). |
| Play: "Only releases with status draft may be created on draft app" | `PLAY_RELEASE_STATUS` = `draft` (D3). |
| Play: "The caller does not have permission" | The service account is not invited in the Play Console, or has no rights for the app (D2 step 4); after the invitation, it can take up to a day. |
| Build job of a tag: "… is not on main" | The tag points to a commit that is not on `main`. Put the tag on the merge commit of the release pull request (E5). |
| Build job: "The built APK is not aidevbridge …" | The package name, versionName or versionCode of the built APK do not match `package.json`. versionCode 1 and versionName 1.0 mean that `tauri.properties` was missing at build time. |
| Job `sign`: "Secret … is missing" | Run D1. |
| Job `sign` of a manual run: "… is not allowed to deploy to android-release" | The environment applies only to tags; set "Use workflow from" to the tag (E). |
| Build job of a tag: "release-licenses: Input changed or missing" | The license selection was not rebound (E2). The tag itself cannot be repaired: rebind, and make a new patch version. |
| The app starts but stays black | `adb logcat -s RustStdoutStderr Tauri chromium` shows the cause; please send it along. |
| The Play version cannot be installed over the GitHub APK | Intended: different signatures (Android spec 2026-10-27 §3). Uninstall first. |
