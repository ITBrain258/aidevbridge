#!/usr/bin/env node
// When a release gets the "Latest" mark. packages.yml and android.yml attach
// their packages to the same release separately; whichever finishes first
// creates it. GitHub would list it as "Latest" at once, and the README's
// download link points at /releases/latest: for minutes, or until a failed
// workflow is repaired, it would offer only the APK or only the desktop
// packages. So the workflows create the release with --latest=false, and
// after its own upload each one asks this script whether the release now has
// every package of its version. Only then does it set the mark.
//
// The publish jobs of both workflows share a concurrency group per tag and so
// run one after the other: the second one sees the files of the first and
// sets the mark; a repeated run for a complete release sets the mark if it is
// still missing. An older release never takes the mark from a newer one.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** @param {unknown} condition @param {string} message */
const ensure = (condition, message) => { if (!condition) throw new Error(message); };
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

// The files of a complete release, under the names the builds write them
// with: MSI, setup EXE and ZIP from release-windows-artifacts.mjs, the disk
// image from release-macos-artifacts.mjs (artifactName) with the file
// <dmg>.sha256 next to it (packages.yml, release-attach.mjs), and the signed
// APK from the sign job of android.yml. release-notes.mjs requires the same
// names; the test compares them.
/**
 * @param {string} version
 * @returns {string[]}
 */
export function expectedAssets(version) {
  ensure(VERSION.test(version), `Invalid version: ${version}`);
  return [
    `aidevbridge-${version}-windows-x64-setup.exe`,
    `aidevbridge-${version}-windows-x64.msi`,
    `aidevbridge-${version}-windows-x64.zip`,
    `aidevbridge-${version}-macos-universal.dmg`,
    `aidevbridge-${version}-macos-universal.dmg.sha256`,
    `aidevbridge-${version}-android.apk`,
  ];
}

/** An aborted upload can leave an asset with a name and a state of "open".
 * @param {{state?: unknown}} asset */
export function isUploadedAsset(asset) {
  return asset?.state === 'uploaded';
}

// Which files the release still lacks, given the assets from the release API.
/**
 * @param {string} version
 * @param {{ name?: unknown, state?: unknown }[]} assets
 * @returns {string[]}
 */
export function missingAssets(version, assets) {
  ensure(Array.isArray(assets), 'The release assets are missing');
  const uploaded = new Set(assets.filter(isUploadedAsset).map(asset => asset.name));
  return expectedAssets(version).filter(name => !uploaded.has(name));
}

/** @param {string} a @param {string} b */
function compareVersions(a, b) {
  const x = (VERSION.exec(a) ?? []).slice(1).map(Number), y = (VERSION.exec(b) ?? []).slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// Whether the run marks the release as "Latest" now, with the reason for the
// log. `release` is the response of
// GET /repos/{owner}/{repo}/releases/tags/v<version>, `latestTag` the tag of
// the release GitHub lists as "Latest" now, or null if there is none.
/**
 * @param {{ version: string, release: { tag_name?: unknown, draft?: unknown, prerelease?: unknown, assets?: any }, latestTag?: string | null }} state
 * @returns {{ latest: boolean, missing: string[], reason: string }}
 */
export function latestDecision({ version, release, latestTag = null }) {
  ensure(VERSION.test(version), `Invalid version: ${version}`);
  const tag = `v${version}`;
  ensure(release && typeof release === 'object' && release.tag_name === tag, `The release data is not that of ${tag}`);
  const missing = missingAssets(version, release.assets);
  /** @param {boolean} latest @param {string} reason */
  const result = (latest, reason) => ({ latest, missing, reason });
  if (missing.length > 0) return result(false, `${tag} is not marked as the latest release yet: it still lacks ${missing.join(', ')}.`);
  if (release.draft || release.prerelease) return result(false, `${tag} has every package, but GitHub cannot mark a draft or pre-release as the latest release.`);
  if (latestTag === tag) return result(false, `${tag} has every package and is the latest release already.`);
  if (latestTag === null) return result(true, `${tag} has every package and becomes the latest release.`);
  const other = /^v(\d+\.\d+\.\d+)$/.exec(latestTag)?.[1];
  if (!other) return result(false, `${tag} has every package, but the latest release ${latestTag} has no version to compare it with: set the latest release by hand.`);
  if (compareVersions(other, version) > 0) return result(false, `${tag} has every package; ${latestTag} is newer and stays the latest release.`);
  return result(true, `${tag} has every package and becomes the latest release instead of ${latestTag}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const usage = 'Usage: node scripts/release-latest.mjs <version> --release <release.json> --latest <latest release.json, {} if there is none> [--output <file for latest=true|false>]';
    const [version, ...rest] = process.argv.slice(2);
    /** @type {Record<string, string>} */
    const options = {};
    for (let i = 0; i < rest.length; i += 2) {
      ensure(['--release', '--latest', '--output'].includes(rest[i]) && rest[i + 1] && !options[rest[i]], usage);
      options[rest[i]] = rest[i + 1];
    }
    ensure(version && options['--release'] && options['--latest'], usage);
    const release = JSON.parse(fs.readFileSync(options['--release'], 'utf8'));
    const latest = JSON.parse(fs.readFileSync(options['--latest'], 'utf8'));
    ensure(latest && typeof latest === 'object' && (latest.tag_name === undefined || typeof latest.tag_name === 'string'), `${options['--latest']} is not a release`);
    const decision = latestDecision({ version, release, latestTag: latest.tag_name ?? null });
    console.log(decision.reason);
    if (options['--output']) fs.appendFileSync(options['--output'], `latest=${decision.latest}\n`);
  } catch (error) { process.stderr.write(`release-latest: ${/** @type {Error} */ (error).message}\n`); process.exitCode = 1; }
}
