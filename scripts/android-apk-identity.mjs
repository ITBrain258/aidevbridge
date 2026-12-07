#!/usr/bin/env node
// Checks the identity of the built APK. File names, release text and store
// listing take the version from package.json and the tag; the APK itself
// takes it from tauri.properties, which the Tauri CLI generates during the
// build. Without that file, src-tauri/gen/android/app/build.gradle.kts falls
// back to versionCode 1 and versionName "1.0" without a word. So the build
// job of android.yml asks the APK itself: `aapt2 dump badging` from the SDK's
// build tools names the package name, versionCode and versionName in its
// `package:` line, and this script compares them with package.json (the
// versionCode by Tauri's formula, android-version.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { versionCode } from './android-version.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The application ID: identifier in src-tauri/tauri.conf.json, applicationId
// in build.gradle.kts and PACKAGE_NAME in android.yml (the test compares them).
export const PACKAGE_NAME = 'io.github.itbrain258.aidevbridge';

// The attributes of the one line `package: name='...' versionCode='...' ...`
// in the output of `aapt2 dump badging`. Keys match exactly, so that
// platformBuildVersionName is not taken for versionName. On Windows every line
// of the output ends with CRLF.
/**
 * @param {string} output
 * @returns {Record<string, string>}
 */
export function badgingPackage(output) {
  const found = output.split(/\r?\n/).filter(line => line.startsWith('package:'));
  if (found.length !== 1) throw new Error(`Expected exactly one "package:" line in the aapt2 output, found ${found.length}`);
  return Object.fromEntries([...found[0].matchAll(/\s([A-Za-z][\w-]*)='([^']*)'/g)].map(match => [match[1], match[2]]));
}

// Each way the APK differs from the expected identity, one line each; empty
// when package name, versionName and versionCode match.
/**
 * @param {string} output output of `aapt2 dump badging`
 * @param {{ version: string, packageName?: string }} expected
 * @returns {string[]}
 */
export function identityProblems(output, { version, packageName = PACKAGE_NAME }) {
  const expected = { name: packageName, versionName: version, versionCode: String(versionCode(version)) };
  const actual = badgingPackage(output);
  const problems = Object.entries(expected)
    .filter(([key, value]) => actual[key] !== value)
    .map(([key, value]) => `${key} is ${actual[key] === undefined ? 'missing' : `'${actual[key]}'`}, expected '${value}'`);
  if (problems.length > 0 && actual.versionCode === '1' && actual.versionName === '1.0') {
    problems.push('versionCode 1 and versionName 1.0 are the fallback of build.gradle.kts: the build found no tauri.properties');
  }
  return problems;
}

// Started as a program? The real paths are compared: started through a path
// with a symlink or junction, import.meta.url names the real path and
// process.argv[1] the one given. Comparing the two as text would then skip the
// check with no output and exit 0, and the build job would take the APK as
// checked.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const [file, ...rest] = process.argv.slice(2);
    if (!file || rest.length > 0) throw new Error('Usage: node scripts/android-apk-identity.mjs <output of "aapt2 dump badging <apk>">');
    const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const output = fs.readFileSync(file, 'utf8');
    const problems = identityProblems(output, { version });
    if (problems.length > 0) {
      for (const problem of problems) console.log(`::error::The built APK is not aidevbridge ${version}: ${problem}`);
      process.exitCode = 1;
    } else {
      const { name, versionName, versionCode: code } = badgingPackage(output);
      console.log(`The built APK is ${name}, versionName ${versionName}, versionCode ${code}, as package.json has it.`);
    }
  } catch (error) { process.stderr.write(`android-apk-identity: ${/** @type {Error} */ (error).message}\n`); process.exitCode = 1; }
}
