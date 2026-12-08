// The comments of the repository are in English and carry no work history
// (CONTRIBUTING.md, "Comments"). This test reads every file git tracks,
// except the paths in EXCLUDED; a path ending in `/` stands for everything
// below it. A file of a kind it has no comment reader for fails, unless the
// kind holds no comments (NO_COMMENTS).
//
// Not read, so not guarded here:
// - the text in JSON values, such as the `description` of a capability file
// - `<!-- -->` comments in Markdown, and inline `<script>` code in HTML
// - Python docstrings
// - the bodies of here-documents, and the code in a quoted string that runs
//   over several lines, such as `node -e '...'` in the `run` script of a
//   workflow: its lines are read as shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { commentsOf, hasCommentReader } from './comment-only-diff.mjs';

/** The paths left out, each with its reason. @type {Array<[string, string]>} */
const EXCLUDED = [
  ['docs/', 'prose and dated records (specs, plans, measurement reports) with their fixtures, scripts and mockups, which keep the language they were written in'],
  ['vendor/', 'upstream code, kept as upstream wrote it'],
  ['Cargo.lock', 'written by Cargo'],
  ['src-tauri/gen/android/app/gradle.lockfile', 'written by Gradle (--write-locks)'],
  ['src-tauri/gen/android/buildSrc/gradle.lockfile', 'written by Gradle (--write-locks)'],
  ['src-tauri/gen/android/buildscript-gradle.lockfile', 'written by Gradle (--write-locks)'],
  ['src-tauri/gen/android/gradlew', 'written by Gradle (`gradle wrapper`)'],
  ['src-tauri/gen/android/gradlew.bat', 'written by Gradle (`gradle wrapper`)'],
  ['src-tauri/gen/android/gradle/wrapper/gradle-wrapper.jar', 'written by Gradle (`gradle wrapper`)'],
];

// Kinds without comments: data, keys, images and license texts. Markdown and
// the store texts under fastlane/metadata/ are prose, not code:
// CONTRIBUTING.md ("Language") sets their language, and no test reads them.
// Any other plain text file needs a reader or an entry here.
const NO_COMMENTS = /\.(json|jsonl|md|png|ico|icns|pem|key|pub|ppk)$|^fastlane\/metadata\/.+\.txt$|(^|\/)(LICENSE|NOTICE)[^/]*$/;

/** @param {string} file @param {string} entry */
const under = (file, entry) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry);

const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const checked = tracked.filter((file) => !EXCLUDED.some(([entry]) => under(file, entry)));

// Words that are common in German and do not occur in English prose.
const GERMAN =
  /[äöüÄÖÜß]|\b(?:und|nicht|ist|wird|werden|wenn|weil|oder|auch|noch|sonst|schon|eine[nmr]?|dass|sind|keine?n?|bleibt|nur|gibt|wie|beim|ueber|fuer|muss|kann|darf|soll|sich|wir|zum|zur|vom|ohne|gegen|aber|dann|dort|hier|jede[rs]?|alle|wieder|immer|damit|sondern|bzw|seit|dem)\b/i;

// Work history: when and in which round something changed. Specs and
// measurement reports may be cited; they are what a reader can look up. A
// date in the German form day.month. is history, a version number is not,
// also where it ends a sentence (`v0.2.4.`).
const HISTORY =
  /\bPR #\d+|\bPunkt \d+|\bBefund\b|\bDurchsicht\b|(?<![\d.])\b\d{1,2}\.\d{1,2}\.(?:20\d\d)?(?![\w.])|\bPhase [A-D]\b|\bZ\d\.\d+\b|\breview round\b|\bfinding \d+/i;

// A cited file name keeps its German words (`messung-...-und-...md`); only
// the prose around it has to be English.
const FILE_NAME = /[\w./-]+\.(?:md|jsonl?|rs|ts|mjs|css|html|toml|ya?ml)\b/g;

/** @param {string} comment @returns {string[]} */
export function problems(comment) {
  /** @type {string[]} */
  const found = [];
  for (const line of comment.split('\n')) {
    const german = GERMAN.exec(line.replace(FILE_NAME, ''));
    if (german) found.push(`German "${german[0]}" in ${JSON.stringify(line.trim())}`);
    const history = HISTORY.exec(line);
    if (history) found.push(`history "${history[0]}" in ${JSON.stringify(line.trim())}`);
  }
  return found;
}

test('German words and work history are found', () => {
  assert.equal(problems('// Liest die Datei, wenn sie da ist').length, 1);
  assert.equal(problems('// Schnellöffnen').length, 1);
  assert.equal(problems('/* changed in PR #12 */').length, 1);
  assert.equal(problems('// seit dem 05.11. so').length, 2);
  assert.equal(problems('// changed on 05.11. for good').length, 1);
  assert.equal(problems('// see Punkt 15').length, 1);
  assert.equal(problems('// Messung in messung-2026-10-25-m31-abnahme.md, und mehr').length, 1);
  assert.deepEqual(problems('// works with tmux 3.3a and version 1.2.10 since 0.3.9'), []);
});

test('English comments pass, also with words German shares', () => {
  for (const comment of [
    '// The process may die here; we will also retry once.',
    '/** Reads the file (spec 2026-10-25 §6.3). */',
    '// tmux 3.3a and 3.6 answer the same; see messung-2026-11-16-shell.md.',
    '// An empty name is refused before the host is asked.',
    '// Measured on a real host (`messung-2026-11-16-shell-ausgabe-und-listenfrist.md`).',
    '# To them, refs/tags/V0.2.4 is the tag v0.2.4. The rest follows.',
  ]) {
    assert.deepEqual(problems(comment), [], comment);
  }
});

test('every exclusion names a tracked path', () => {
  assert.deepEqual(EXCLUDED.filter(([entry]) => !tracked.some((file) => under(file, entry))), []);
});

test('every file has a comment reader, or is of a kind without comments', () => {
  assert.deepEqual(checked.filter((file) => !hasCommentReader(file) && !NO_COMMENTS.test(file)), []);
});

test('the comments of the repository are English and free of work history', () => {
  /** @type {string[]} */
  const found = [];
  for (const file of checked.filter(hasCommentReader)) {
    for (const comment of commentsOf(file, fs.readFileSync(file, 'utf8'))) {
      for (const problem of problems(comment)) found.push(`${file}: ${problem}`);
    }
  }
  assert.deepEqual(found, []);
});
