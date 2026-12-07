// Comments in the paths listed in ENGLISH are in English and carry no work
// history (CONTRIBUTING.md, "Comments"). Each step of the rewrite (roadmap,
// train 2) adds its paths, until the list covers the code base. A path
// ending in `/` stands for everything below it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { commentsOf, kindOf } from './comment-only-diff.mjs';

const ENGLISH = [
  'scripts/comment-only-diff.mjs',
  'scripts/comment-only-diff.test.mjs',
  'scripts/comment-language.test.mjs',
  'src-tauri/build.rs',
  'src-tauri/src/',
  'src-tauri/tests/integration_default_socket.rs',
  'src-tauri/tests/integration_preflight.rs',
  'src-tauri/tests/integration_pty.rs',
  'src-tauri/tests/integration_status_title.rs',
  'src-tauri/tests/integration_transport.rs',
  'src/globals.d.ts',
  'src/i18n/',
  'src/icons.test.ts',
  'src/icons.ts',
  'src/keyboard.test.ts',
  'src/keyboard.ts',
  'src/keymap.test.ts',
  'src/keymap.ts',
  'src/platform.test.ts',
  'src/platform.ts',
  'src/random-id.test.ts',
  'src/random-id.ts',
  'src/state/',
  'src/terminal-clipboard.test.ts',
  'src/terminal-clipboard.ts',
  'src/terminal-fit.test.ts',
  'src/terminal-fit.ts',
  'src/terminal-open-queue.test.ts',
  'src/terminal-open-queue.ts',
  'src/terminal-prefs.test.ts',
  'src/terminal-prefs.ts',
  'src/theme.test.ts',
  'src/theme.ts',
  'src/touch-keys.test.ts',
  'src/touch-keys.ts',
  'src/touch-scroll.test.ts',
  'src/touch-scroll.ts',
  'src/version.test.ts',
  'src/version.ts',
  'src/views/brand-mark.ts',
  'src/views/capacity-errors.contract.test.ts',
  'src/views/compact-shell.test.ts',
  'src/views/compact-shell.ts',
  'src/views/credential-field.test.ts',
  'src/views/credential-field.ts',
  'src/views/dialog.test.ts',
  'src/views/dialog.ts',
  'src/views/directory-tree.test.ts',
  'src/views/directory-tree.ts',
  'src/views/first-run.test.ts',
  'src/views/first-run.ts',
  'src/views/host-form.android.test.ts',
  'src/views/host-form.test.ts',
  'src/views/host-form.ts',
  'src/views/host-key-prompt.test.ts',
  'src/views/host-key-prompt.ts',
  'src/views/initials.test.ts',
  'src/views/initials.ts',
  'src/views/menu-position.test.ts',
  'src/views/menu-position.ts',
  'src/views/quick-open.test.ts',
  'src/views/quick-open.ts',
  'src/views/session-dialog.test.ts',
  'src/views/session-dialog.ts',
  'src/views/shortcut-title.test.ts',
  'src/views/shortcut-title.ts',
  'src/views/status-pill.test.ts',
  'src/views/status-pill.ts',
  'src/views/switch.test.ts',
  'src/views/switch.ts',
  'src/views/terminal-menu.test.ts',
  'src/views/terminal-menu.ts',
  'src/views/terminal-search.addon.test.ts',
  'src/views/terminal-search.test.ts',
  'src/views/terminal-search.ts',
  'src/views/tile-drag.test.ts',
  'src/views/tile-drag.ts',
  'src/views/tile-layout.test.ts',
  'src/views/tile-layout.ts',
  'src/views/tile-number.test.ts',
  'src/views/tile-number.ts',
  'src/views/tile-reattach.test.ts',
  'src/views/tile-reattach.ts',
  'src/views/touch-keys-bar.test.ts',
  'src/views/touch-keys-bar.ts',
  'src/views/types.ts',
  'src/views/waiting-lane.test.ts',
  'src/views/waiting-lane.ts',
];

// Words that are common in German and do not occur in English prose.
const GERMAN =
  /[äöüÄÖÜß]|\b(?:und|nicht|ist|wird|werden|wenn|weil|oder|auch|noch|sonst|schon|eine[nmr]?|dass|sind|keine?n?|bleibt|nur|gibt|wie|beim|ueber|fuer|muss|kann|darf|soll|sich|wir|zum|zur|vom|ohne|gegen|aber|dann|dort|hier|jede[rs]?|alle|wieder|immer|damit|sondern|bzw|seit|dem)\b/i;

// Work history: when and in which round something changed. Specs and
// measurement reports may be cited; they are what a reader can look up. A
// date in the German form day.month. is history, a version number is not.
const HISTORY =
  /\bPR #\d+|\bPunkt \d+|\bBefund\b|\bDurchsicht\b|\b\d{1,2}\.\d{1,2}\.(?:20\d\d)?(?![\w.])|\bPhase [A-D]\b|\bZ\d\.\d+\b|\breview round\b|\bfinding \d+/i;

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
  ]) {
    assert.deepEqual(problems(comment), [], comment);
  }
});

test('the comments of the converted paths are English and free of work history', () => {
  const files = execFileSync('git', ['ls-files'], { encoding: 'utf8' })
    .split('\n')
    .filter((file) => ENGLISH.some((entry) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry)))
    .filter((file) => ['ts', 'js', 'rust', 'css', 'html'].includes(kindOf(file)));
  /** @type {string[]} */
  const found = [];
  for (const file of files) {
    for (const comment of commentsOf(file, fs.readFileSync(file, 'utf8'))) {
      for (const problem of problems(comment)) found.push(`${file}: ${problem}`);
    }
  }
  assert.deepEqual(found, []);
});
