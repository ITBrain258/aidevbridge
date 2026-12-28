#!/usr/bin/env node
// The platform parts of a GitHub release text, made from the
// release-manifest.json of each build. The release workflow writes every part
// between its own markers, replaces an earlier part of the same platform and
// leaves every other line of a hand-written text as it is. A release that the
// workflow creates starts with the English summary of its version
// (docs/release/notes/<version>.md) and the link to the changelog.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPOSITORY = 'https://github.com/ITBrain258/aidevbridge';

/**
 * @typedef {'windows' | 'macos' | 'android'} Platform
 * @typedef {[Platform, string]} ReleasePart
 * @typedef {{path: string, sha256: string}} ReleaseFile
 * @typedef {{status: string, contract: {version: string, signing?: {mode: string}, certificate?: string}, artifacts: (ReleaseFile & {kind: string})[]}} ReleaseManifest
 */

const ensure = (condition, message) => { if (!condition) throw new Error(message); };
/** @param {Platform} platform */
export const markers = platform => [`<!-- aidevbridge:${platform}:start -->`, `<!-- aidevbridge:${platform}:end -->`];
const checkVersion = version => ensure(/^\d+\.\d+\.\d+$/.test(version), `Invalid version: ${version}`);
const checkSha = sha256 => ensure(/^[a-f0-9]{64}$/.test(sha256), 'Invalid SHA-256');

/** @param {{version: string, setup: ReleaseFile, msi: ReleaseFile, zip: ReleaseFile}} input */
export function windowsSection({ version, setup, msi, zip }) {
  checkVersion(version);
  /** @type {[ReleaseFile, string][]} */
  const files = [[setup, '-setup.exe'], [msi, '.msi'], [zip, '.zip']];
  for (const [file, suffix] of files) {
    ensure(file?.path === `aidevbridge-${version}-windows-x64${suffix}`, `Unexpected file name: ${file?.path}`);
    checkSha(file.sha256);
  }
  const [start, end] = markers('windows');
  return [
    start,
    '## Windows',
    '',
    'Windows 10 and 11, x64. All three files contain the same program; pick one.',
    '',
    '| File | What it is |',
    '| --- | --- |',
    `| \`${setup.path}\` | Setup program. Installs for your Windows account, no administrator rights needed. |`,
    `| \`${msi.path}\` | Windows Installer package. Installs for all users and asks for administrator rights. |`,
    `| \`${zip.path}\` | No installation: extract the whole ZIP into a folder and start \`aidevbridge.exe\`. |`,
    '',
    'Both installers download and install Microsoft Edge WebView2 if it is missing; the ZIP expects it to be installed (current Windows 10 and 11 include it).',
    '',
    '- **The packages are not code-signed.** Windows SmartScreen therefore warns with "Windows protected your PC". Check the file first (see below), then choose **More info** → **Run anyway**.',
    '- **Smart App Control blocks it.** If Smart App Control is set to On, Windows does not start unsigned apps such as this one.',
    '- The release workflow installed each package on a fresh Windows runner and started the app.',
    '',
    'SHA-256, from the `release-manifest.json` of the build:',
    '',
    '```text',
    ...files.map(([file]) => `${file.sha256}  ${file.path}`),
    '```',
    '',
    'In PowerShell, `Get-FileHash .\\<file> -Algorithm SHA256` must print the same value (letter case does not matter).',
    end,
  ].join('\n');
}

/** @param {{version: string, file: string, sha256: string, signing: string}} input */
export function macosSection({ version, file, sha256, signing }) {
  checkVersion(version);
  ensure(file === `aidevbridge-${version}-macos-universal.dmg`, `Unexpected file name: ${file}`);
  checkSha(sha256);
  ensure(signing === 'ad-hoc' || signing === 'developer-id', `Unknown signing mode: ${signing}`);
  const opening = signing === 'developer-id'
    ? ['- **Signed and notarized.** The app carries a Developer ID signature and Apple\'s notarization, so it opens without a warning.']
    : ['- **Not notarized yet.** macOS therefore refuses the first start ("Apple could not verify …"). Check the file first (see below), then open **System Settings** → **Privacy & Security**, choose **Open Anyway** next to the message about aidevbridge and confirm. Alternatively, in Terminal: `xattr -dr com.apple.quarantine /Applications/aidevbridge.app`.'];
  const [start, end] = markers('macos');
  return [
    start,
    '## macOS',
    '',
    'macOS 12.4 or newer, Apple silicon and Intel: one universal disk image.',
    '',
    '| File | What it is |',
    '| --- | --- |',
    `| \`${file}\` | Disk image. Open it and drag **aidevbridge** onto **Applications**. |`,
    '',
    ...opening,
    '- **Local network.** From macOS 15 on, the app asks once for access to the local network when it connects to a host there. Allow it, or hosts on your network stay unreachable.',
    '- The macOS build has passed an automated installation and start test, not yet a test by hand on a Mac. Please report problems as an issue.',
    '',
    'SHA-256, from the `release-manifest.json` of the build:',
    '',
    '```text',
    `${sha256}  ${file}`,
    '```',
    '',
    `In Terminal, \`shasum -a 256 ~/Downloads/${file}\` must print the same value.`,
    end,
  ].join('\n');
}

// The Android part (docs/specs/2026-10-27-android-design.md): one universal
// APK for arm64, armv7 and x86_64, signed with the project's release key.
// Google Play builds its own APKs from the App Bundle and signs them with
// Google's key, so the two cannot replace each other.
/** @param {{version: string, file: string, sha256: string, certificate: string}} input */
export function androidSection({ version, file, sha256, certificate }) {
  checkVersion(version);
  ensure(file === `aidevbridge-${version}-android.apk`, `Unexpected file name: ${file}`);
  checkSha(sha256);
  ensure(/^([A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(certificate ?? ''), 'Invalid certificate digest');
  const [start, end] = markers('android');
  return [
    start,
    '## Android',
    '',
    'Android 7.0 or newer with Android System WebView 105 or newer, phones and tablets (arm64, armv7, x86_64).',
    '',
    '| File | What it is |',
    '| --- | --- |',
    `| \`${file}\` | App package. Open it on the device and allow the installation from this source. |`,
    '',
    '- **Google Play or this file, not both.** The Play Store version is signed by Google; this file is signed with the project\'s own key. Android refuses to update one with the other; switching means uninstalling first, which removes the saved hosts and keys.',
    '- **Local network.** From Android 17 on, the app asks for **Nearby devices** before it connects to a host on your local network. Allow it, or hosts on your Wi-Fi stay unreachable; hosts on the internet need no permission.',
    '- Apps such as Obtainium can install and update this file directly from the releases page.',
    '',
    'SHA-256 of the file and of the signing certificate:',
    '',
    '```text',
    `${sha256}  ${file}`,
    `certificate SHA-256: ${certificate}`,
    '```',
    '',
    `\`apksigner verify --print-certs ${file}\` from the Android SDK prints the certificate digest.`,
    end,
  ].join('\n');
}

// Replaces the marked part of `platform` or appends it after a blank line.
/** @param {string | null} body @param {Platform} platform @param {string} section */
export function mergeSection(body, platform, section) {
  const [START, END] = markers(platform);
  ensure(section.startsWith(START) && section.endsWith(END), `Not a marked ${platform} section`);
  const text = (body ?? '').replace(/\r\n/g, '\n');
  const start = text.indexOf(START), end = text.indexOf(END);
  ensure((start < 0) === (end < 0) && start <= end && text.lastIndexOf(START) === start && text.lastIndexOf(END) === end,
    `The release text has a damaged ${platform} section; repair it by hand`);
  if (start >= 0) return `${text.slice(0, start)}${section}${text.slice(end + END.length)}`;
  const trimmed = text.trimEnd();
  return trimmed ? `${trimmed}\n\n${section}\n` : `${section}\n`;
}

// Sections from the manifests of release-windows-artifacts.mjs and
// release-macos-artifacts.mjs, and from the one the Android workflow writes.
/** @param {{version: string, windows?: ReleaseManifest, macos?: ReleaseManifest, android?: ReleaseManifest}} input */
export function sections({ version, windows, macos, android }) {
  /** @type {ReleasePart[]} */
  const result = [];
  if (windows) {
    ensure(windows.contract?.version === version && windows.status === 'artifacts_built_and_zip_verified', 'The Windows manifest is not a release build of this version');
    const kind = name => windows.artifacts?.find(a => a.kind === name);
    result.push(['windows', windowsSection({ version, setup: kind('nsis'), msi: kind('msi'), zip: kind('zip') })]);
  }
  if (macos) {
    ensure(macos.contract?.version === version && macos.status === 'artifacts_built_and_verified', 'The macOS manifest is not a release build of this version');
    const dmg = macos.artifacts?.find(a => a.kind === 'dmg');
    result.push(['macos', macosSection({ version, file: dmg?.path, sha256: dmg?.sha256, signing: macos.contract.signing?.mode })]);
  }
  if (android) {
    ensure(android.contract?.version === version && android.status === 'signed_and_verified', 'The Android manifest is not a release build of this version');
    const apk = android.artifacts?.find(a => a.kind === 'apk');
    result.push(['android', androidSection({ version, file: apk?.path, sha256: apk?.sha256, certificate: android.contract.certificate })]);
  }
  ensure(result.length > 0, 'No platform to describe');
  return result;
}

// Where the English summary of a release lives: one Markdown file per
// version, written with the release pull request
// (scripts/release-notes.test.mjs requires it for the version in package.json).
export const NOTE_DIRECTORY = 'docs/release/notes';
export const NOTE_LIMIT = 2000;

// Why a summary cannot be used, or null. It is Markdown that goes into the
// release text as it is, so it must not carry one of the section markers: the
// workflow would take the text after it for a platform part and replace it.
/** @param {unknown} text */
export function noteProblem(text) {
  if (typeof text !== 'string' || !text.trim()) return 'it is empty';
  if (text.includes('<!-- aidevbridge:')) return 'it contains a section marker of the release text';
  if (text.trim().length > NOTE_LIMIT) return `it has more than ${NOTE_LIMIT} characters`;
  if (/^#{1,2} /m.test(text)) return 'it has a heading of the first or second level, which belong to the release text';
  return null;
}

// The summary of a version from this checkout, or null if there is none or
// it cannot be used: a missing summary never stops a release, the text then
// only links the changelog.
/** @param {string} root @param {string} version */
export function releaseNote(root, version) {
  try {
    const text = fs.readFileSync(path.join(root, ...NOTE_DIRECTORY.split('/'), `${version}.md`), 'utf8').replace(/\r\n?/g, '\n').trim();
    return noteProblem(text) ? null : text;
  } catch { return null; }
}

// The first lines of a release text the workflow creates: the summary of the
// version under "What's new", then the link to the full list in the
// changelog. Without a summary only that line remains.
/** @param {{version: string, note?: string | null}} input */
export function introduction({ version, note }) {
  checkVersion(version);
  const changelog = `[CHANGELOG](${REPOSITORY}/blob/v${version}/CHANGELOG.md)`;
  if (!note || noteProblem(note)) return `aidevbridge ${version}. All changes are in the ${changelog}.\n`;
  return `## What's new\n\n${note.replace(/\r\n?/g, '\n').trim()}\n\nAll changes are in the ${changelog}.\n`;
}

// The release text: the current one, or for a release the workflow creates
// the introduction; then the platform parts. Whichever workflow creates the
// release writes the introduction, and the other one keeps it with the rest of
// the current text, so it stands there once.
/** @param {{version: string, body?: string, parts: ReleasePart[], note?: string | null}} input */
export function releaseBody({ version, body, parts, note }) {
  let text = body ?? introduction({ version, note });
  for (const [platform, section] of parts) text = mergeSection(text, platform, section);
  return text;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const usage = 'Usage: node scripts/release-notes.mjs <version> [--body <current release text>] [--windows <release-manifest.json>] [--macos <release-manifest.json>] [--android <android-manifest.json>]';
    const [version, ...rest] = process.argv.slice(2);
    const options = {};
    for (let i = 0; i < rest.length; i += 2) {
      ensure(['--body', '--windows', '--macos', '--android'].includes(rest[i]) && rest[i + 1] && !options[rest[i]], usage);
      options[rest[i]] = rest[i + 1];
    }
    ensure(version, usage);
    const manifest = file => file && JSON.parse(fs.readFileSync(file, 'utf8'));
    const parts = sections({ version, windows: manifest(options['--windows']), macos: manifest(options['--macos']), android: manifest(options['--android']) });
    // The summary is read from this checkout, and only for a release that is
    // being created: an existing text is never given an introduction.
    const note = options['--body'] ? null : releaseNote(ROOT, version);
    if (!options['--body'] && !note) process.stderr.write(`::warning::No usable English summary for ${version} (${NOTE_DIRECTORY}/${version}.md): the release text only links the changelog.\n`);
    process.stdout.write(releaseBody({ version, body: options['--body'] && fs.readFileSync(options['--body'], 'utf8'), parts, note }));
  } catch (error) { process.stderr.write(`release-notes: ${error.message}\n`); process.exitCode = 1; }
}
