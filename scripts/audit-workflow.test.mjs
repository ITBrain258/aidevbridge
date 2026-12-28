import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTree, EXCEPTIONS as REASONS, targets } from './check-audit-targets.mjs';
import { compareVersions } from './check-vendored-advisories.mjs';

// .github/workflows/audit.yml exempts single advisories from `cargo audit`
// (`--ignore RUSTSEC-...`). Such an exemption goes stale without a sound: once
// the package is updated or gone from Cargo.lock, the exemption stays and
// later covers nothing, or the wrong thing. This test binds each exemption to its reason in
// Cargo.lock: it may stay only while Cargo.lock lists the affected package in
// an affected version. It reads both files as text only, without a TOML or
// YAML library. CRLF counts as LF, and a command continued over several lines
// with `\` as one line.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW = '.github/workflows/audit.yml';
const LOCKFILE = 'Cargo.lock';
const SELF = 'scripts/audit-workflow.test.mjs';

/** @param {string} text */
const lines = text => text.replaceAll('\r\n', '\n').split('\n');
// Removes a comment from `#` on, but not inside quotes.
/** @param {string} line */
const stripComment = line => (/^((?:[^#"']|"[^"]*"|'[^']*')*)/.exec(line) ?? ['', ''])[1];

// The lines without comments. The shell continues a line that ends with `\`
// in the next one; here both count as one. Otherwise a wrapped command would
// lose the flags of its following lines. A `\` in a comment continues
// nothing.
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
    if (open) joined[joined.length - 1] += ` ${part.trim()}`;
    else joined.push(part);
    open = continues;
  }
  return joined;
}

// The workflow's one `cargo audit ...` line: its exemptions (--ignore) and
// what makes it fail (--deny). `cargo install cargo-audit` and the comments
// that name the command do not count.
/**
 * @param {string} text
 * @returns {{ ignored: string[], denied: string[], errors: string[] }}
 */
function auditCommand(text) {
  const commands = logicalLines(text).filter(line => /\bcargo audit\b/.test(line));
  if (commands.length !== 1) {
    return { ignored: [], denied: [], errors: [`${WORKFLOW}: expected exactly 1 "cargo audit" line, found ${commands.length}`] };
  }
  const words = commands[0].trim().split(/\s+/);
  /** @param {string} flag @param {string} [short] */
  const values = (flag, short) => words.flatMap((word, index) => {
    if (word === flag || word === short) return [words[index + 1] ?? ''];
    return word.startsWith(`${flag}=`) ? [word.slice(flag.length + 1)] : [];
  });
  const ignored = values('--ignore');
  const errors = ignored.filter(id => !/^RUSTSEC-\d{4}-\d{4}$/.test(id)).map(id => `${WORKFLOW}: --ignore without an advisory id: ${JSON.stringify(id)}`);
  return { ignored, denied: values('--deny', '-D'), errors };
}

// The versions Cargo.lock lists for a package (several when it holds two
// major versions at once).
/**
 * @param {string} text
 * @param {string} crate
 * @returns {string[]}
 */
function lockedVersions(text, crate) {
  const versions = [];
  for (const block of lines(text).join('\n').split(/^\[\[package\]\]$/m).slice(1)) {
    const name = /^name = "([^"]+)"$/m.exec(block)?.[1];
    const version = /^version = "([^"]+)"$/m.exec(block)?.[1];
    if (name === crate && version) versions.push(version);
  }
  return versions;
}

// Each deviation as one line: an exemption without a reason, a stale
// exemption, a reason without an exemption, and a command that no longer
// fails on unsound.
/**
 * @param {string} workflowText
 * @param {string} lockText
 * @param {Record<string, { crate: string, fixed: string }>} reasons
 * @returns {string[]}
 */
function deviations(workflowText, lockText, reasons) {
  const command = auditCommand(workflowText);
  const problems = [...command.errors];
  if (problems.length) return problems;
  if (!command.denied.includes('unsound') && !command.denied.includes('warnings')) {
    problems.push(`${WORKFLOW}: cargo audit lacks --deny unsound, so a new unsound notice would pass as a warning`);
  }
  for (const id of command.ignored) {
    const reason = reasons[id];
    if (!reason) {
      problems.push(`${WORKFLOW}: --ignore ${id} has no reason in ${SELF}`);
      continue;
    }
    const versions = lockedVersions(lockText, reason.crate);
    if (versions.length === 0) {
      problems.push(`${WORKFLOW}: --ignore ${id} is stale, ${LOCKFILE} no longer contains ${reason.crate}`);
    } else if (!versions.some(version => compareVersions(version, reason.fixed) < 0)) {
      problems.push(`${WORKFLOW}: --ignore ${id} is stale, ${LOCKFILE} has ${reason.crate} ${versions.join(' and ')} and the advisory is fixed in ${reason.fixed}`);
    }
  }
  for (const id of Object.keys(reasons)) {
    if (!command.ignored.includes(id)) problems.push(`${SELF}: reason for ${id}, which ${WORKFLOW} does not ignore`);
  }
  return problems;
}

/** @param {string} relative */
const read = relative => fs.readFileSync(path.join(ROOT, ...relative.split('/')), 'utf8');

test('audit checks the shipped graphs before applying any exception', () => {
  const workflow = read(WORKFLOW).replaceAll('\r\n', '\n');
  assert.match(workflow, /- run: node scripts\/check-audit-targets\.mjs\n      - run: cargo audit --deny unsound /);
  assert.deepEqual([...targets].sort(), [
    'aarch64-apple-darwin', 'aarch64-linux-android', 'armv7-linux-androideabi',
    'x86_64-apple-darwin', 'x86_64-linux-android', 'x86_64-pc-windows-msvc',
  ]);
});

test('an absent tree or a dependency in any shipped graph stops audit exemptions', () => {
  const clean = 'aidevbridge v0.1.0 (app)\r\ntauri v2.0.0\r\nglib-sys v0.18.0\r\nzbus_names v4.0.0\r\n';
  assert.throws(() => checkTree('test', ''), /Incomplete/);
  assert.doesNotThrow(() => checkTree('test', clean));
  for (const [advisory, { crate }] of Object.entries(REASONS)) {
    assert.throws(() => checkTree('test', clean + crate + ' v1.2.3 (*)\r\n'), new RegExp(advisory));
  }
});

test('every advisory that audit.yml ignores still has its reason in Cargo.lock', () => {
  const problems = deviations(read(WORKFLOW), read(LOCKFILE), REASONS);
  assert.equal(problems.length, 0, `${WORKFLOW} disagrees with ${LOCKFILE}:\n${problems.join('\n')}`);
});

// npm: the runtime packages on any advisory, and all packages from the level
// high on, because the development packages (Vite, rolldown, @tauri-apps/cli)
// build what is shipped. Both without installing, from package-lock.json
// only: --package-lock-only is how the two lines are recognized. Another call
// such as `npm audit signatures` checks something else and does not count.
/** @param {string} text */
function assertNpmAudits(text) {
  const commands = logicalLines(text).filter(line => /\bnpm audit\b/.test(line)).map(line => line.trim().split(/\s+/)).filter(words => words.includes('--package-lock-only'));
  assert.equal(commands.length, 2, `expected two "npm audit --package-lock-only" lines in ${WORKFLOW}`);
  const runtime = commands.filter(words => words.includes('--omit=dev')), all = commands.filter(words => !words.some(word => word.startsWith('--omit')));
  assert.equal(runtime.length, 1, 'expected one audit of the runtime packages (--omit=dev)');
  assert.ok(!runtime[0].some(word => word.startsWith('--audit-level')), 'every advisory for a runtime package must fail the audit');
  assert.equal(all.length, 1, 'expected one audit of all packages');
  assert.ok(all[0].includes('--audit-level=high'), 'the audit of all packages fails from high on');
}

test('audit.yml audits the runtime packages at every level and all packages from high on', () => {
  assertNpmAudits(read(WORKFLOW));
});

// The self-tests show with synthetic text that the check catches what it
// should. They use a fixed table, with an rsa exemption that the real table
// does not have, so that they do not depend on the real table above.
const SAMPLE = {
  'RUSTSEC-2023-0071': { crate: 'rsa', fixed: '0.10.0' },
  'RUSTSEC-2024-0429': { crate: 'glib', fixed: '0.20.0' },
};
const workflow =(command ='cargo audit --deny unsound --ignore RUSTSEC-2023-0071 --ignore RUSTSEC-2024-0429') =>
  `name: Audit\njobs:\n  rust:\n    steps:\n      - run: cargo install cargo-audit --locked --version 0.22.2\n      # RUSTSEC-2023-0071: ein lokales \`cargo audit\` meldet sie weiter.\n      - run: ${command}\n`;
const lock =({ rsa = ['0.10.0-rc.18'], glib = ['0.18.5'] } = {}) => [
  '# This file is automatically @generated by Cargo.\nversion = 4\n',
  '[[package]]\nname = "aidevbridge"\nversion = "0.3.1"\ndependencies = [\n "rsa",\n]\n',
  ...rsa.map(version => `[[package]]\nname = "rsa"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`),
  ...glib.map(version => `[[package]]\nname = "glib"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`),
  '[[package]]\nname = "glib-sys"\nversion = "0.18.1"\n',
].join('\n');

test('the check passes while every ignored advisory still affects Cargo.lock, with LF and with CRLF', () => {
  for (const eol of ['\n', '\r\n']) {
    assert.deepEqual(deviations(workflow().replaceAll('\n', eol), lock().replaceAll('\n', eol), SAMPLE), []);
  }
  // The `=` form, another order and --deny warnings count the same.
  assert.deepEqual(deviations(workflow('cargo audit --ignore=RUSTSEC-2024-0429 -D warnings --ignore RUSTSEC-2023-0071'), lock(), SAMPLE), []);
  // One affected version is enough when Cargo.lock holds two.
  assert.deepEqual(deviations(workflow(), lock({ glib: ['0.18.5', '0.21.0'] }), SAMPLE), []);
});

test('a cargo audit line continued with a backslash keeps the flags of its following lines', () => {
  const continued = '|\n          cargo audit --deny unsound \\\n            --ignore RUSTSEC-2023-0071 \\\n            --ignore RUSTSEC-2024-0429';
  for (const eol of ['\n', '\r\n']) {
    assert.deepEqual(deviations(workflow(continued).replaceAll('\n', eol), lock().replaceAll('\n', eol), SAMPLE), []);
  }
  assert.deepEqual(auditCommand(workflow(continued)), { ignored: ['RUSTSEC-2023-0071', 'RUSTSEC-2024-0429'], denied: ['unsound'], errors: [] });
  // An exemption without a reason on a following line is caught, and so is a
  // missing --deny.
  assert.deepEqual(deviations(workflow(`${continued} \\\n            --ignore RUSTSEC-2026-9999`), lock(), SAMPLE), [
    `${WORKFLOW}: --ignore RUSTSEC-2026-9999 has no reason in ${SELF}`,
  ]);
  assert.deepEqual(deviations(workflow('|\n          cargo audit --ignore RUSTSEC-2023-0071 \\\n            --ignore RUSTSEC-2024-0429'), lock(), SAMPLE), [
    `${WORKFLOW}: cargo audit lacks --deny unsound, so a new unsound notice would pass as a warning`,
  ]);
  // A `\` in a comment continues nothing: the next line is a command of its
  // own.
  assert.deepEqual(logicalLines('a \\\n  b\nc # d \\\ne').map(line => line.trim()), ['a b', 'c', 'e']);
});

test('the check reports an ignore whose package is fixed or gone', () => {
  assert.deepEqual(deviations(workflow(), lock({ rsa: ['0.10.0'] }), SAMPLE), [
    `${WORKFLOW}: --ignore RUSTSEC-2023-0071 is stale, ${LOCKFILE} has rsa 0.10.0 and the advisory is fixed in 0.10.0`,
  ]);
  assert.deepEqual(deviations(workflow(), lock({ rsa: ['0.10.2'], glib: ['0.20.0'] }), SAMPLE), [
    `${WORKFLOW}: --ignore RUSTSEC-2023-0071 is stale, ${LOCKFILE} has rsa 0.10.2 and the advisory is fixed in 0.10.0`,
    `${WORKFLOW}: --ignore RUSTSEC-2024-0429 is stale, ${LOCKFILE} has glib 0.20.0 and the advisory is fixed in 0.20.0`,
  ]);
  // glib-sys is another package: without glib itself the exemption is stale.
  assert.deepEqual(deviations(workflow(), lock({ glib: [] }), SAMPLE), [
    `${WORKFLOW}: --ignore RUSTSEC-2024-0429 is stale, ${LOCKFILE} no longer contains glib`,
  ]);
});

test('the check reports an ignore without a reason and a reason without an ignore', () => {
  assert.deepEqual(deviations(workflow('cargo audit --deny unsound --ignore RUSTSEC-2023-0071 --ignore RUSTSEC-2024-0429 --ignore RUSTSEC-2026-9999'), lock(), SAMPLE), [
    `${WORKFLOW}: --ignore RUSTSEC-2026-9999 has no reason in ${SELF}`,
  ]);
  assert.deepEqual(deviations(workflow('cargo audit --deny unsound --ignore RUSTSEC-2023-0071'), lock(), SAMPLE), [
    `${SELF}: reason for RUSTSEC-2024-0429, which ${WORKFLOW} does not ignore`,
  ]);
  assert.deepEqual(deviations(workflow('cargo audit --deny unsound --ignore RUSTSEC-2023-0071 --ignore'), lock(), SAMPLE), [
    `${WORKFLOW}: --ignore without an advisory id: ""`,
  ]);
});

test('the check reports a cargo audit line that lets unsound notices pass, or none at all', () => {
  assert.deepEqual(deviations(workflow('cargo audit --ignore RUSTSEC-2023-0071 --ignore RUSTSEC-2024-0429'), lock(), SAMPLE), [
    `${WORKFLOW}: cargo audit lacks --deny unsound, so a new unsound notice would pass as a warning`,
  ]);
  assert.deepEqual(deviations(workflow('cargo deny check'), lock(), SAMPLE), [
    `${WORKFLOW}: expected exactly 1 "cargo audit" line, found 0`,
  ]);
});

/** @param {string[]} commands */
const npmWorkflow = (...commands) => `name: Audit\njobs:\n  npm:\n    steps:\n${commands.map(command => `      - run: ${command}\n`).join('')}`;
const RUNTIME = 'npm audit --package-lock-only --omit=dev', ALL = 'npm audit --package-lock-only --audit-level=high';

test('the npm check finds its two lines next to another npm audit call and on continued lines', () => {
  for (const eol of ['\n', '\r\n']) {
    assertNpmAudits(npmWorkflow(RUNTIME, ALL).replaceAll('\n', eol));
    assertNpmAudits(npmWorkflow(RUNTIME, 'npm audit signatures', ALL).replaceAll('\n', eol));
    assertNpmAudits(npmWorkflow(RUNTIME, '|\n          npm audit --package-lock-only \\\n            --audit-level=high').replaceAll('\n', eol));
  }
  // Without --package-lock-only it is neither of the two lines.
  assert.throws(() => assertNpmAudits(npmWorkflow('npm audit --omit=dev', ALL)), /expected two "npm audit --package-lock-only" lines/);
  assert.throws(() => assertNpmAudits(npmWorkflow(RUNTIME, 'npm audit signatures')), /expected two "npm audit --package-lock-only" lines/);
  assert.throws(() => assertNpmAudits(npmWorkflow(RUNTIME, ALL, 'npm audit --package-lock-only --audit-level=critical')), /expected two "npm audit --package-lock-only" lines/);
  assert.throws(() => assertNpmAudits(npmWorkflow(`${RUNTIME} --audit-level=high`, ALL)), /every advisory for a runtime package must fail the audit/);
  assert.throws(() => assertNpmAudits(npmWorkflow(RUNTIME, 'npm audit --package-lock-only')), /the audit of all packages fails from high on/);
  // The level is on the following line: there too it has to be high.
  assert.throws(() => assertNpmAudits(npmWorkflow(RUNTIME, '|\n          npm audit --package-lock-only \\\n            --audit-level=low')), /the audit of all packages fails from high on/);
});
