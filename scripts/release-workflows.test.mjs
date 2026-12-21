import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// packages.yml and android.yml publish only for a release, and their steps for
// that run in no pull request. This test reads the two files as text, without
// a YAML library, and pins down what has to be there:
// - Every job that builds for a release checks before the build that the
//   commit is on main (scripts/release-on-main.mjs), and only in runs that can
//   publish. The step consists of exactly this call, and the job checks out
//   exactly once, before it.
// - The jobs that sign, install or publish depend on the jobs before them
//   through `needs`.
// - A release is never created as "Latest"; only the step after the check for
//   completeness (scripts/release-latest.mjs) sets the mark, and only that
//   script writes the check's result. A step before it that writes the text of
//   the release leaves the mark where it is.
// - The build job of android.yml asks the built APK for its identity and
//   records the evidence of its native libraries.
// - Every script a workflow runs exists. CRLF counts as LF, and a line
//   continued with `\` as a single one.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOWS = '.github/workflows';
const PUBLISHING = "if: env.PUBLISH_TAG != ''";
const GATE = 'run: node scripts/release-on-main.mjs';
const COMPLETE = "if: steps.complete.outputs.latest == 'true'";
const MARK = 'run: gh release edit "$PUBLISH_TAG" --latest';
// The two lines before `gh release edit ... "$keep"`: they make the call keep
// the mark as the release has it now. Only "HTTP 404" means that no release
// carries the mark; any other error stops the step instead of taking the mark
// away.
const KEEP = [
  `latest=$(gh api "repos/$GH_REPO/releases/latest" --jq .tag_name 2> "$RUNNER_TEMP/latest-tag.err") || { grep -qF '(HTTP 404)' "$RUNNER_TEMP/latest-tag.err" || { cat "$RUNNER_TEMP/latest-tag.err" >&2; exit 1; }; latest=; }`,
  'if [ "$latest" = "$tag" ]; then keep=--latest; else keep=--latest=false; fi',
];
const KEEP_LINES = KEEP.join('\n            ');
// A one-line form in which a failed query counts as "no release is the latest
// one"; the check refuses it.
const KEEP_BEFORE_0_3_9 = 'if [ "$(gh api "repos/$GH_REPO/releases/latest" --jq .tag_name 2> /dev/null || true)" = "$tag" ]; then keep=--latest; else keep=--latest=false; fi';
// For each workflow: the jobs that build for a release, with their build
// command; the job that publishes; and the jobs that wait for others, with
// exactly those.
const RELEASE = {
  'packages.yml': {
    builds: { 'macos-package': 'npm run build:macos', 'windows-package': 'npm run build:windows' },
    publish: 'publish',
    needs: { 'macos-install': ['macos-package'], 'windows-install': ['windows-package'], publish: ['macos-package', 'macos-install', 'windows-package', 'windows-install'] },
  },
  'android.yml': { builds: { build: 'npm run tauri -- android build' }, publish: 'publish', needs: { sign: ['build'], publish: ['sign'], play: ['sign'] } },
};

/** @param {string} text */
const lines = text => text.replaceAll('\r\n', '\n').split('\n');
// Removes a comment: from a `#` at the start of the line or after white space,
// outside quotes. That is how YAML and the shell read it; a `#` inside a word
// (`${tag#v}`, `a#b`) starts none. If a quote stays open in the line (a text
// over several lines), the whole line stays: the check would rather see one
// comment too many than one command too few.
/** @param {string} line */
const stripComment = line => {
  const [, code, rest] = /^((?:(?:[^\s"'#]|"[^"]*"|'[^']*')#*|\s)*)(.*)$/.exec(line) ?? ['', line, ''];
  return (rest.startsWith('#') ? code : line).trimEnd();
};

// The lines without comments. The shell continues a line that ends with `\`
// in the next one; here both count as one, with the indentation of the first.
// A `\` in a comment continues nothing.
/**
 * @param {string} text
 * @returns {string[]}
 */
function logicalLines(text) {
  /** @type {string[]} */
  const joined = [];
  let open = false;
  for (const raw of lines(text)) {
    const line = stripComment(raw);
    const continues = raw.endsWith('\\') && line.endsWith('\\');
    const part = continues ? line.slice(0, -1).trimEnd() : line;
    if (open) joined[joined.length - 1] = `${joined[joined.length - 1]} ${part.trim()}`.trimEnd();
    else joined.push(part);
    open = continues;
  }
  return joined;
}

// The jobs of a workflow: for each job, what it waits for (`needs`, as one
// name, as a list in square brackets or as a list of dashed items), and its
// steps, each as its lines without comments, in the order of the file. Jobs
// are indented by two spaces under `jobs:`, their keys by four, and steps
// begin with `      - ` under `steps:`.
/**
 * @typedef {{ needs: string[], steps: string[][] }} Job
 * @param {string} text
 * @returns {Map<string, Job>}
 */
function workflowJobs(text) {
  /** @type {Map<string, Job>} */
  const jobs = new Map();
  /** @param {string} value */
  const names = value => value.replace(/^\[(.*)\]$/, '$1').split(',').map(name => name.trim().replace(/^(['"])(.*)\1$/, '$2')).filter(Boolean);
  let inJobs = false, key = '';
  /** @type {Job | null} */
  let current = null;
  for (const line of logicalLines(text)) {
    if (!line.trim()) continue;
    if (/^\S/.test(line)) { inJobs = line === 'jobs:'; current = null; continue; }
    if (!inJobs) continue;
    const job = /^ {2}([\w-]+):$/.exec(line);
    if (job) { current = { needs: [], steps: [] }; jobs.set(job[1], current); key = ''; continue; }
    if (!current) continue;
    const entry = /^ {4}([\w-]+):\s*(.*)$/.exec(line);
    if (entry) {
      key = entry[1];
      if (key === 'needs') current.needs.push(...names(entry[2]));
    } else if (key === 'needs') {
      current.needs.push(...names(/^ {6}- (.*)$/.exec(line)?.[1] ?? ''));
    } else if (key === 'steps') {
      if (/^ {6}- /.test(line)) current.steps.push([line]);
      else if (/^ {7,}\S/.test(line) && current.steps.length > 0) current.steps[current.steps.length - 1].push(line);
    }
  }
  return jobs;
}

/** @param {string[][]} steps @param {string} needle */
const stepsWith = (steps, needle) => steps.map((step, index) => ({ step, index })).filter(({ step }) => step.some(line => line.includes(needle)));
// Whether the step has the entry (key and value) exactly like this: as a line
// of its own at the step's level, and without a more deeply indented line
// after it, which YAML would append to the value (`|| true` on the next line).
/** @param {string[]} step @param {string} entry */
const hasEntry = (step, entry) => step.some((line, index) => (line === `        ${entry}` || line === `      - ${entry}`) && !/^ {9,}\S/.test(step[index + 1] ?? ''));

// Each deviation of a workflow as one line.
/**
 * @param {string} name
 * @param {string} text
 * @param {{ builds: Record<string, string>, publish: string, needs: Record<string, string[]> }} expected
 * @returns {string[]}
 */
function deviations(name, text, expected) {
  const jobs = workflowJobs(text);
  const problems = [];
  for (const [job, command] of Object.entries(expected.builds)) {
    const steps = jobs.get(job)?.steps;
    if (!steps) { problems.push(`${name}: no job ${job}`); continue; }
    const gates = stepsWith(steps, 'node scripts/release-on-main.mjs'), builds = stepsWith(steps, command), checkouts = stepsWith(steps, 'actions/checkout');
    if (builds.length === 0) problems.push(`${name}: job ${job} has no step with "${command}"`);
    if (gates.length !== 1) problems.push(`${name}: job ${job} must check once that the commit to publish is on main, found ${gates.length} steps`);
    else {
      const gate = gates[0];
      if (!hasEntry(gate.step, PUBLISHING)) problems.push(`${name}: the main check of job ${job} must run with "${PUBLISHING}"`);
      // `|| true`, continue-on-error, another shell: anything that lets the
      // step pass although the script fails is in the `run` line or in a line
      // of its own.
      if (!hasEntry(gate.step, GATE)) problems.push(`${name}: the main check of job ${job} must be exactly "${GATE}"`);
      const extra = gate.step.map((line, index) => (index === 0 ? line.replace(/^ {6}- /, '        ') : line)).filter(line => !/^ {8}(?:name|if|run): /.test(line));
      if (extra.length > 0) problems.push(`${name}: the main check of job ${job} must have nothing but its name, "if" and "run", found "${extra[0].trim()}"`);
      if (builds.length > 0 && gate.index > builds[0].index) problems.push(`${name}: the main check of job ${job} must come before "${command}"`);
      // The check is about the checked-out commit; a second checkout after it
      // would build a different one.
      if (checkouts.length !== 1) problems.push(`${name}: job ${job} must check out the source once, found ${checkouts.length} checkout steps`);
      else if (checkouts[0].index > gate.index) problems.push(`${name}: job ${job} must check out the source before the main check, which tests the checked-out commit`);
    }
  }
  // Without `needs` a job would run beside the one that checks instead of
  // after it.
  for (const [job, needed] of Object.entries(expected.needs)) {
    const needs = jobs.get(job)?.needs;
    if (!needs) problems.push(`${name}: no job ${job}`);
    else if ([...needs].sort().join(' ') !== [...needed].sort().join(' ')) problems.push(`${name}: job ${job} must need exactly ${needed.join(', ')}, found ${needs.join(', ') || 'none'}`);
  }
  const all = [...jobs.values()].flatMap(job => job.steps), publish = jobs.get(expected.publish)?.steps ?? [];
  const creates = all.flat().filter(line => line.includes('gh release create'));
  if (creates.length === 0) problems.push(`${name}: no "gh release create"`);
  for (const line of creates) {
    if (!/\s--latest=false(\s|$)/.test(line)) problems.push(`${name}: "gh release create" without --latest=false would make a half-finished release the latest one`);
    if (!/\s--verify-tag(\s|$)/.test(line)) problems.push(`${name}: "gh release create" without --verify-tag`);
  }
  const checks = stepsWith(publish, 'node scripts/release-latest.mjs'), marks = publish.map((step, index) => ({ step, index })).filter(({ step }) => hasEntry(step, MARK));
  const uploads = publish.map((step, index) => ({ step, index })).filter(({ step }) => step.some(line => /gh release (create|upload) /.test(line)));
  if (checks.length !== 1 || !hasEntry(checks[0].step, 'id: complete')) problems.push(`${name}: job ${expected.publish} needs one step with id "complete" that runs scripts/release-latest.mjs`);
  else {
    if (uploads.length === 0 || checks[0].index < uploads.at(-1).index) problems.push(`${name}: the check for a complete release must come after the upload`);
    // `|| echo latest=true >> "$GITHUB_OUTPUT"` would turn every failure of
    // the check into a complete release.
    const writers = checks[0].step.filter(line => /GITHUB_OUTPUT|set-output/.test(line));
    if (writers.length !== 1 || !writers[0].includes('node scripts/release-latest.mjs') || writers[0].split('GITHUB_OUTPUT').length !== 2 || !/\s--output "\$GITHUB_OUTPUT"(\s|$)/.test(writers[0])) {
      problems.push(`${name}: in the step with id "complete" only scripts/release-latest.mjs may write the output, with --output "$GITHUB_OUTPUT"`);
    }
  }
  if (marks.length !== 1 || !hasEntry(marks[0].step, COMPLETE)) problems.push(`${name}: job ${expected.publish} must mark the release as latest in one step with "${COMPLETE}" and exactly "${MARK}"`);
  else if (checks.length === 1 && marks[0].index < checks[0].index) problems.push(`${name}: the release is marked as latest before the check for a complete release`);
  const others = all.flat().filter(line => /gh release edit .*\s--latest(?!=false)(?:[\s=]|$)/.test(line)).length - marks.length;
  if (others > 0) problems.push(`${name}: the release is marked as latest outside the step that follows the check`);
  // gh sends make_latest only with --latest, and what GitHub does with the
  // mark of a published release without that field is not guaranteed. So
  // every other call names the mark: --latest=false, or "$keep" from the two
  // lines before it, which look up which release has the mark now.
  for (const step of all) {
    step.forEach((line, index) => {
      if (!line.includes('gh release edit') || /\s--latest(?:[\s=]|$)/.test(line)) return;
      const before = step.slice(Math.max(0, index - KEEP.length), index).map(entry => entry.trim());
      if (!/\s"\$keep"(\s|$)/.test(line) || before.join('\n') !== KEEP.join('\n')) problems.push(`${name}: "gh release edit" must say what becomes of the mark: --latest=false, or "$keep" from the lines before it that ask which release is the latest one now`);
    });
  }
  return problems;
}

/** @param {string} relative */
const read = relative => fs.readFileSync(path.join(ROOT, ...relative.split('/')), 'utf8');

test('the release workflows check main before they build and mark a release as latest only when it is complete', () => {
  const problems = Object.entries(RELEASE).flatMap(([name, expected]) => deviations(name, read(`${WORKFLOWS}/${name}`), expected));
  assert.equal(problems.length, 0, `The release workflows lack a safeguard:\n${problems.join('\n')}`);
});

test('android.yml asks the built APK for its identity in the build job, before anything is signed', () => {
  const jobs = workflowJobs(read(`${WORKFLOWS}/android.yml`));
  const build = jobs.get('build')?.steps ?? [];
  const identity = stepsWith(build, 'node scripts/android-apk-identity.mjs'), built = stepsWith(build, 'npm run tauri -- android build'), collected = stepsWith(build, 'actions/upload-artifact@');
  assert.equal(identity.length, 1);
  assert.ok(identity[0].step.some(line => line.includes('aapt2" dump badging')));
  assert.ok(built.length === 1 && built[0].index < identity[0].index, 'the identity check must follow the build');
  assert.ok(collected.length >= 1 && identity[0].index < collected[0].index, 'the identity check must come before the files leave the job');
  // The job with the key runs nothing but the signing tools.
  assert.deepEqual(stepsWith(jobs.get('sign')?.steps ?? [], 'node scripts/'), []);
});

test('android.yml records the evidence of every native library it builds, in the build job', () => {
  const jobs = workflowJobs(read(`${WORKFLOWS}/android.yml`));
  const build = jobs.get('build')?.steps ?? [];
  const evidence = stepsWith(build, 'node scripts/android-native-evidence.mjs'), built = stepsWith(build, 'npm run tauri -- android build');
  assert.equal(evidence.length, 1);
  assert.ok(built.length === 1 && built[0].index < evidence[0].index, 'the evidence must follow the build');
  // A release builds three ABIs; the list of evidence has to name the same
  // three.
  const release = built[0].step.find(line => line.includes('--aab'));
  assert.match(release ?? '', /--target aarch64 armv7 x86_64$/);
  assert.ok(evidence[0].step.some(line => line.includes('targets=(aarch64-linux-android armv7-linux-androideabi x86_64-linux-android)')));
  const upload = stepsWith(build, 'name: android-native-evidence');
  assert.ok(upload.length === 1 && upload[0].index > evidence[0].index, 'the evidence file must leave the job as its own artifact');
  // When the comparison fails, `npm run licenses:derive` needs exactly this
  // file: the upload runs then too, but only when the file is there.
  assert.ok(
    upload[0].step.some(line => line.trim() === "- if: ${{ !cancelled() && hashFiles('native-evidence.json') != '' }}"),
    'the evidence file must be uploaded after a failed comparison too',
  );
});

test('every script a workflow runs exists', () => {
  const missing = [];
  let found = 0;
  for (const name of fs.readdirSync(path.join(ROOT, ...WORKFLOWS.split('/'))).filter(file => /\.ya?ml$/.test(file)).sort()) {
    for (const line of lines(read(`${WORKFLOWS}/${name}`)).map(stripComment)) {
      for (const match of line.matchAll(/(?:^|[\s"'=])(scripts\/[\w./-]+\.(?:mjs|ps1))/g)) {
        found++;
        if (!fs.existsSync(path.join(ROOT, ...match[1].split('/')))) missing.push(`${name}: ${match[1]}`);
      }
    }
  }
  assert.deepEqual(missing, []);
  assert.ok(found >= 10, `expected the workflows to run scripts, found ${found} calls`);
});

// The self-tests show with synthetic text that the check catches what it
// should.
const CHECKOUT = '      - uses: actions/checkout@0000000000000000000000000000000000000000 # v1\n';
const GATE_STEP = `      - name: The commit to publish is on main\n        ${PUBLISHING}\n        ${GATE}\n`;
const workflow = ({
  checkout = CHECKOUT,
  gateIf = `        ${PUBLISHING}\n`,
  gateRun = `        ${GATE}\n`,
  gate = `      - name: The commit to publish is on main\n${gateIf}${gateRun}`,
  beforeBuild = gate, afterBuild = '',
  signNeeds = '    needs: build\n', publishNeeds = '    needs: sign\n', playNeeds = '    needs: [sign]\n',
  edit = `${KEEP_LINES}\n            gh release edit "$tag" --notes-file notes.md "$keep"`,
  create = 'gh release create "$tag" "$apk" --verify-tag --latest=false --title "x"',
  written = '',
  check = `      - name: Check whether the release has every package\n        id: complete\n        run: |\n          node scripts/release-latest.mjs "\${PUBLISH_TAG#v}" --output "$GITHUB_OUTPUT"${written}\n`,
  markIf = `        ${COMPLETE}\n`,
  markRun = `        ${MARK}\n`,
  mark = `      - name: Mark the release as the latest one\n${markIf}${markRun}`,
  order = (/** @type {string} */ attach, /** @type {string} */ checkStep, /** @type {string} */ markStep) => `${attach}${checkStep}${markStep}`,
} = {}) => [
  'name: Android\n# node scripts/release-on-main.mjs steht auch in diesem Kommentar\non:\n  push:\n    tags: [\'v*\']\njobs:\n',
  `  build:\n    runs-on: ubuntu-24.04\n    steps:\n${checkout}`,
  beforeBuild,
  '      # Der Bau.\n      - name: Build\n        run: |\n          set -euo pipefail\n          npm run tauri -- android build --ci --apk\n',
  afterBuild,
  `  sign:\n${signNeeds}    steps:\n      - run: apksigner sign\n`,
  `  publish:\n${publishNeeds}    steps:\n`,
  order(`      - name: Attach the APK, or create the release\n        run: |\n          if [ "$EXISTS" = true ]; then\n            gh release upload "$tag" "$apk"\n            ${edit}\n          else\n            ${create}\n          fi\n`, check, mark),
  `  play:\n${playNeeds}    steps:\n      - run: upload\n`,
].join('');
const expected = RELEASE['android.yml'];

test('the check passes on a workflow with every safeguard, with LF and with CRLF', () => {
  for (const eol of ['\n', '\r\n']) assert.deepEqual(deviations('android.yml', workflow().replaceAll('\n', eol), expected), []);
  // `needs` as a list of dashed items and with quotes.
  assert.deepEqual(deviations('android.yml', workflow({ signNeeds: '    needs:\n      - build\n', publishNeeds: "    needs: ['sign']\n" }), expected), []);
});

test('a comment starts at a # after white space only, and a line that ends with a backslash continues', () => {
  assert.equal(stripComment('        run: x # node scripts/release-on-main.mjs'), '        run: x');
  assert.equal(stripComment('      # run: x'), '');
  assert.equal(stripComment('          version="${tag#v}" # "quoted" comment'), '          version="${tag#v}"');
  // No comment: a `#` inside a word, and a line with an open quote.
  assert.equal(stripComment('          v=${tag#v}; echo x >> $GITHUB_OUTPUT'), '          v=${tag#v}; echo x >> $GITHUB_OUTPUT');
  assert.equal(stripComment("          node -e ' # kein Kommentar"), "          node -e ' # kein Kommentar");
  assert.deepEqual(logicalLines('a \\\n    b \\\n  c\nd # e \\\nf\r\ng \\\r\n  h'), ['a b c', 'd', 'f', 'g h']);
});

test('the check reports a build job without the main check, with an unconditional one or with one after the build', () => {
  assert.deepEqual(deviations('android.yml', workflow({ beforeBuild: '' }), expected), [
    'android.yml: job build must check once that the commit to publish is on main, found 0 steps',
  ]);
  assert.deepEqual(deviations('android.yml', workflow({ gateIf: '' }), expected), [
    `android.yml: the main check of job build must run with "${PUBLISHING}"`,
  ]);
  assert.deepEqual(deviations('android.yml', workflow({ beforeBuild: '', afterBuild: GATE_STEP }), expected), [
    'android.yml: the main check of job build must come before "npm run tauri -- android build"',
  ]);
  assert.deepEqual(deviations('android.yml', workflow(), { builds: { other: 'make' }, publish: 'publish', needs: {} }), ['android.yml: no job other']);
});

test('the check reports a main check that passes although the script fails', () => {
  const exactly = `android.yml: the main check of job build must be exactly "${GATE}"`;
  /** @param {string} line */
  const nothingBut = line => `android.yml: the main check of job build must have nothing but its name, "if" and "run", found "${line}"`;
  assert.deepEqual(deviations('android.yml', workflow({ gateRun: `        ${GATE} || true\n` }), expected), [exactly]);
  // No comment: YAML and the shell read `#x || true` as part of the command.
  assert.deepEqual(deviations('android.yml', workflow({ gateRun: `        ${GATE}#x || true\n` }), expected), [exactly]);
  assert.deepEqual(deviations('android.yml', workflow({ gateRun: `        ${GATE}\n        continue-on-error: true\n` }), expected), [nothingBut('continue-on-error: true')]);
  assert.deepEqual(deviations('android.yml', workflow({ gateRun: `        ${GATE}\n        shell: bash -c "true" {0}\n` }), expected), [nothingBut('shell: bash -c "true" {0}')]);
  // YAML appends a more deeply indented next line to the value before it.
  assert.deepEqual(deviations('android.yml', workflow({ gateRun: `        ${GATE}\n          || true\n` }), expected), [exactly, nothingBut('|| true')]);
  assert.deepEqual(deviations('android.yml', workflow({ gateIf: `        ${PUBLISHING}\n          && false\n` }), expected), [
    `android.yml: the main check of job build must run with "${PUBLISHING}"`,
    nothingBut('&& false'),
  ]);
  assert.deepEqual(deviations('android.yml', workflow({ gateRun: '        run: |\n          node scripts/release-on-main.mjs || true\n' }), expected), [exactly, nothingBut('node scripts/release-on-main.mjs || true')]);
});

test('the check reports a second checkout, a missing one and one after the main check', () => {
  const other = '      - uses: actions/checkout@0000000000000000000000000000000000000000 # v1\n        with: { ref: refs/heads/other }\n';
  assert.deepEqual(deviations('android.yml', workflow({ beforeBuild: `${GATE_STEP}${other}` }), expected), [
    'android.yml: job build must check out the source once, found 2 checkout steps',
  ]);
  assert.deepEqual(deviations('android.yml', workflow({ afterBuild: other }), expected), [
    'android.yml: job build must check out the source once, found 2 checkout steps',
  ]);
  assert.deepEqual(deviations('android.yml', workflow({ checkout: '' }), expected), [
    'android.yml: job build must check out the source once, found 0 checkout steps',
  ]);
  assert.deepEqual(deviations('android.yml', workflow({ checkout: '', beforeBuild: `${GATE_STEP}${CHECKOUT}` }), expected), [
    'android.yml: job build must check out the source before the main check, which tests the checked-out commit',
  ]);
});

test('the check reports a job that no longer waits for the jobs before it', () => {
  assert.deepEqual(deviations('android.yml', workflow({ signNeeds: '' }), expected), ['android.yml: job sign must need exactly build, found none']);
  assert.deepEqual(deviations('android.yml', workflow({ publishNeeds: '    needs: build\n' }), expected), ['android.yml: job publish must need exactly sign, found build']);
  assert.deepEqual(deviations('android.yml', workflow({ playNeeds: '    needs: [build, sign]\n' }), expected), ['android.yml: job play must need exactly sign, found build, sign']);
  // Several jobs, as for publish in packages.yml: each one counts, their order
  // does not.
  const both = { ...expected, needs: { publish: ['build', 'sign'] } };
  assert.deepEqual(deviations('android.yml', workflow({ publishNeeds: '    needs: [sign, build]\n' }), both), []);
  assert.deepEqual(deviations('android.yml', workflow(), both), ['android.yml: job publish must need exactly build, sign, found sign']);
  assert.deepEqual(deviations('android.yml', workflow(), { ...expected, needs: { other: ['build'] } }), ['android.yml: no job other']);
});

test('the check reports a release that would be created or marked as latest too early', () => {
  const marking = `android.yml: job publish must mark the release as latest in one step with "${COMPLETE}" and exactly "${MARK}"`;
  const outside = 'android.yml: the release is marked as latest outside the step that follows the check';
  assert.deepEqual(deviations('android.yml', workflow({ create: 'gh release create "$tag" "$apk" --verify-tag --title "x"' }), expected), [
    'android.yml: "gh release create" without --latest=false would make a half-finished release the latest one',
  ]);
  assert.deepEqual(deviations('android.yml', workflow({ create: 'gh release create "$tag" "$apk" --latest=false' }), expected), [
    'android.yml: "gh release create" without --verify-tag',
  ]);
  // Continued over two lines, the call counts as if it were on one.
  assert.deepEqual(deviations('android.yml', workflow({ create: 'gh release create "$tag" "$apk" --verify-tag \\\n              --latest=false --title "x"' }), expected), []);
  assert.deepEqual(deviations('android.yml', workflow({ create: 'gh release create "$tag" "$apk" --verify-tag \\\n              --title "x"' }), expected), [
    'android.yml: "gh release create" without --latest=false would make a half-finished release the latest one',
  ]);
  assert.deepEqual(deviations('android.yml', workflow({ check: '' }), expected), [
    'android.yml: job publish needs one step with id "complete" that runs scripts/release-latest.mjs',
  ]);
  assert.deepEqual(deviations('android.yml', workflow({ markIf: '' }), expected), [marking]);
  assert.deepEqual(deviations('android.yml', workflow({ markIf: `        ${COMPLETE}\n          || true\n` }), expected), [marking]);
  // --latest=false is not the mark, even when the call is otherwise the same.
  assert.deepEqual(deviations('android.yml', workflow({ markRun: `        ${MARK}=false\n` }), expected), [marking]);
  assert.deepEqual(deviations('android.yml', workflow({ markRun: `        ${MARK} || true\n` }), expected), [marking, outside]);
  // Setting the mark while writing the text would come before the check;
  // --latest=false there is allowed.
  assert.deepEqual(deviations('android.yml', workflow({ edit: 'gh release edit "$tag" --latest --notes-file notes.md' }), expected), [outside]);
  assert.deepEqual(deviations('android.yml', workflow({ edit: 'gh release edit "$tag" --notes-file notes.md --latest' }), expected), [outside]);
  assert.deepEqual(deviations('android.yml', workflow({ edit: 'gh release edit "$tag" --notes-file notes.md \\\n              --latest' }), expected), [outside]);
  assert.deepEqual(deviations('android.yml', workflow({ edit: 'gh release edit "$tag" --latest=false --notes-file notes.md' }), expected), []);
  assert.deepEqual(deviations('android.yml', workflow({ edit: 'gh release edit "$tag" --notes-file notes.md \\\n              --latest=false' }), expected), []);
  assert.deepEqual(deviations('android.yml', workflow({ order: (attach, check, mark) => `${check}${attach}${mark}` }), expected), [
    'android.yml: the check for a complete release must come after the upload',
  ]);
  assert.deepEqual(deviations('android.yml', workflow({ order: (attach, check, mark) => `${attach}${mark}${check}` }), expected), [
    'android.yml: the release is marked as latest before the check for a complete release',
  ]);
});

test('the check reports a release text written without a word about the mark', () => {
  const unsaid = 'android.yml: "gh release edit" must say what becomes of the mark: --latest=false, or "$keep" from the lines before it that ask which release is the latest one now';
  assert.deepEqual(deviations('android.yml', workflow({ edit: 'gh release edit "$tag" --notes-file notes.md' }), expected), [unsaid]);
  // "$keep" counts only with the two lines that look up the mark right before
  // it.
  assert.deepEqual(deviations('android.yml', workflow({ edit: 'gh release edit "$tag" --notes-file notes.md "$keep"' }), expected), [unsaid]);
  assert.deepEqual(deviations('android.yml', workflow({ edit: 'keep=--latest\n            gh release edit "$tag" --notes-file notes.md "$keep"' }), expected), [unsaid]);
  assert.deepEqual(deviations('android.yml', workflow({ edit: `${KEEP_LINES}\n            keep=--latest\n            gh release edit "$tag" --notes-file notes.md "$keep"` }), expected), [unsaid]);
  assert.deepEqual(deviations('android.yml', workflow({ edit: `${KEEP_LINES}\n            gh release edit "$tag" --notes-file notes.md $flag` }), expected), [unsaid]);
  // A failed query must not take the mark away: refused are the one-line form
  // that swallows errors, the decision without the query before it, and a
  // query that swallows errors.
  assert.deepEqual(deviations('android.yml', workflow({ edit: `${KEEP_BEFORE_0_3_9}\n            gh release edit "$tag" --notes-file notes.md "$keep"` }), expected), [unsaid]);
  assert.deepEqual(deviations('android.yml', workflow({ edit: `${KEEP[1]}\n            gh release edit "$tag" --notes-file notes.md "$keep"` }), expected), [unsaid]);
  assert.deepEqual(deviations('android.yml', workflow({ edit: `latest=$(gh api "repos/$GH_REPO/releases/latest" --jq .tag_name 2> /dev/null || true)\n            ${KEEP[1]}\n            gh release edit "$tag" --notes-file notes.md "$keep"` }), expected), [unsaid]);
});

test('the check reports a second writer of the result of the check for a complete release', () => {
  const writer = 'android.yml: in the step with id "complete" only scripts/release-latest.mjs may write the output, with --output "$GITHUB_OUTPUT"';
  assert.deepEqual(deviations('android.yml', workflow({ written: ' || echo latest=true >> "$GITHUB_OUTPUT"' }), expected), [writer]);
  assert.deepEqual(deviations('android.yml', workflow({ written: '\n          echo latest=true >> "$GITHUB_OUTPUT"' }), expected), [writer]);
  assert.deepEqual(deviations('android.yml', workflow({ written: ' \\\n            || echo latest=true >> "$GITHUB_OUTPUT"' }), expected), [writer]);
  // The `#` of ${...#v} starts no comment that would hide the rest of the
  // line.
  assert.deepEqual(deviations('android.yml', workflow({ written: '\n          v=${PUBLISH_TAG#v}; echo latest=true >> $GITHUB_OUTPUT' }), expected), [writer]);
  assert.deepEqual(deviations('android.yml', workflow({ written: '\n          echo "::set-output name=latest::true"' }), expected), [writer]);
  const elsewhere = '      - name: Check whether the release has every package\n        id: complete\n        run: |\n          node scripts/release-latest.mjs "${PUBLISH_TAG#v}" --output "$RUNNER_TEMP/out"\n          echo latest=true >> "$GITHUB_OUTPUT"\n';
  assert.deepEqual(deviations('android.yml', workflow({ check: elsewhere }), expected), [writer]);
});

// packages.yml and android.yml do not build when a push or pull request
// changes only prose. The exceptions are the inputs the license selections
// bind: docs/release/, without the winget manifests in it, and
// THIRD_PARTY_LICENSES.md. Push and pull request filter the same paths, and so
// do both workflows; a tag always builds, because GitHub does not apply path
// filters to tags.
/** @param {string} text @param {string} event */
const pathsOf = (text, event) => {
  const block = new RegExp(`^  ${event}:\n((?: {4}.*\n)*)`, 'm').exec(lines(text).join('\n') + '\n')?.[1] ?? '';
  const list = /^ {4}paths: \[(.*)\]$/m.exec(block)?.[1];
  return list === undefined ? null : list.split(',').map(entry => entry.trim().replace(/^'(.*)'$/, '$1'));
};

for (const name of ['packages.yml', 'android.yml']) test(`${name} skips prose-only pushes and pull requests but never the bound release inputs`, () => {
  const text = read(`${WORKFLOWS}/${name}`);
  const push = pathsOf(text, 'push'), pullRequest = pathsOf(text, 'pull_request');
  assert.deepEqual(push, pathsOf(read(`${WORKFLOWS}/packages.yml`), 'push'), 'both release workflows filter the same paths');
  assert.ok(push, 'push has a paths list');
  assert.deepEqual(pullRequest, push, 'push and pull_request filter the same paths');
  assert.equal(push[0], '**', 'everything builds unless excluded');
  // Later entries win over earlier ones: the re-inclusion comes after the
  // exclusion that would otherwise hide it.
  assert.ok(push.indexOf('docs/release/**') > push.indexOf('!docs/**'), 'docs/release/** comes back after !docs/**');
  assert.ok(push.indexOf('THIRD_PARTY_LICENSES.md') > push.indexOf('!*.md'), 'THIRD_PARTY_LICENSES.md comes back after !*.md');
  assert.ok(push.indexOf('!docs/release/winget/**') > push.indexOf('docs/release/**'), 'the winget manifests go again after docs/release/** came back');
  assert.deepEqual(push.filter(entry => entry.startsWith('!')).sort(), ['!*.md', '!docs/**', '!docs/release/winget/**'], 'only prose and the winget manifests are excluded');
  assert.match(text, /^ {4}tags: \['v\*'\]$/m, 'a tag v* still triggers the workflow');
});

// workflow_run names the workflows it follows by their `name:`. After a rename
// it would simply never fire again.
test('rerun-unstarted.yml follows workflows that exist', () => {
  const names = fs.readdirSync(path.join(ROOT, ...WORKFLOWS.split('/'))).map(file => /^name: (.+)$/m.exec(read(`${WORKFLOWS}/${file}`))?.[1].trim());
  const followed = /^ {4}workflows: \[(.+)\]$/m.exec(lines(read(`${WORKFLOWS}/rerun-unstarted.yml`)).join('\n'))?.[1].split(', ') ?? [];
  assert.ok(followed.length > 0, 'the list of followed workflows was not found');
  assert.deepEqual(followed.filter(name => !names.includes(name)), []);
});
