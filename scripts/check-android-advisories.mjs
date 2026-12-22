#!/usr/bin/env node
// Checks the Java and Kotlin libraries in the Android app against OSV
// (osv.dev), which carries GitHub's advisory database. Dependabot doesn't read
// gradle.lockfile, so nothing else reports an advisory for them.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { lockedLibraries } from './release-license-select-android.mjs';

const LOCKFILE = new URL('../src-tauri/gen/android/app/gradle.lockfile', import.meta.url);

/**
 * One line per advisory. OSV answers in the order of the queries, so an answer
 * of another length can't be assigned. Neither that nor a result with further
 * pages must count as "no advisory".
 * @param {string[]} libraries
 * @param {{ results?: { vulns?: { id: string }[], next_page_token?: string }[] }} answer
 */
export function findings(libraries, { results }) {
  if (results?.length !== libraries.length) throw new Error(`OSV answered ${results?.length} of ${libraries.length} queries`);
  if (results.some(result => result.next_page_token)) throw new Error('OSV answered only the first page');
  return libraries.flatMap((library, i) => (results[i].vulns ?? []).map(({ id }) => `${library}: https://osv.dev/${id}`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const libraries = lockedLibraries(fs.readFileSync(LOCKFILE, 'utf8'));
  const queries = libraries.map(library => {
    const [group, artifact, version] = library.split(':');
    return { package: { ecosystem: 'Maven', name: `${group}:${artifact}` }, version };
  });
  const response = await fetch('https://api.osv.dev/v1/querybatch', { method: 'POST', body: JSON.stringify({ queries }) });
  if (!response.ok) throw new Error(`OSV: HTTP ${response.status}`);
  const found = findings(libraries, await response.json());
  for (const line of found) console.log(line);
  console.log(`${libraries.length} libraries checked, ${found.length} advisories`);
  if (found.length) process.exitCode = 1;
}
