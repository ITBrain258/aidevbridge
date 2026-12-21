// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appClaude, appCodex, codexChanges, documentedChanges, packageChanges, report } from './check-agent-signals.mjs';

const RUST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src-tauri/src');
/** @param {string} file */
const rust = file => fs.readFileSync(path.join(RUST, file), 'utf8');
const claude = appClaude(rust('status.rs'));
const codex = appCodex(rust('status/title.rs'));

// When this fails, the Rust sources have another value (enter it here) or
// another shape (repair how the script reads them).
test('the expected values come from the Rust sources', () => {
  assert.deepEqual(claude, {
    fields: ['kind', 'pid', 'status', 'waitingFor'],
    kind: ['interactive'],
    status: ['busy', 'idle', 'waiting'],
    waitingFor: ['permission prompt', 'input needed', 'sandbox request', 'worker request', 'dialog open', 'goal proposal'],
  });
  assert.deepEqual(codex, {
    items: ['activity', 'thread-name', 'project-name'],
    waiting: ['[ ! ] Action Required', '[ . ] Action Required'],
    microphone: ['●'],
    separators: [' ', ' | '],
    spinner: [0x2800, 0x28ff],
    settings: ['effects', 'animations', 'terminal_title'],
    effects: ['progress'],
  });
});

// The parts of Codex the script reads, in its shape, without its text.
const SURFACES = `
pub(super) const DEFAULT_TERMINAL_TITLE_ITEMS: [&str; 3] =
    ["activity", "thread-name", "project-name"];
pub(super) const TERMINAL_TITLE_SPINNER_FRAMES: [&str; 2] =
    ["⠋", "⠙"];
const TERMINAL_TITLE_ACTION_REQUIRED_PREFIX: &str = "[ ! ] Action Required";
const TERMINAL_TITLE_ACTION_REQUIRED_PREFIX_HIDDEN: &str = "[ . ] Action Required";
fn title(&self) -> String {
    if self.realtime_microphone_is_listening() {
        format!("● {title}")
    } else {
        format!("{} other", 1)
    }
}
`;
const SETUP = `
impl TerminalTitleItem {
    fn separator_from_previous(self, previous: Option<Self>) -> &'static str {
        match previous {
            None => "",
            Some(Self::Spinner) => " ",
            Some(_) => " | ",
        }
    }
}
fn other() -> &'static str { "other" }
`;
const SCHEMA = JSON.stringify({ definitions: {
  Tui: { properties: { animations: { default: true, type: 'boolean' }, effects: { allOf: [{ $ref: '#/definitions/TuiEffects' }] }, terminal_title: { default: null, type: 'array' }, other: {} } },
  TuiEffects: { properties: { progress: { default: true, type: 'boolean' } } },
} });
const SOURCE = { surfaces: SURFACES, setup: SETUP, schema: SCHEMA };

test('Codex: each value the app reads is compared', () => {
  assert.deepEqual(codexChanges(codex, SOURCE), []);
  /** @type {[keyof typeof SOURCE, string, string, string[]][]} */
  const cases = [
    ['surfaces', '"activity", "thread-name"', '"thread-name", "activity"', ['default title items "activity, thread-name, project-name" is gone', 'default title items "thread-name, activity, project-name" is new']],
    ['surfaces', '"[ . ] Action Required"', '"[ . ] Input Required"', ['waiting prefix "[ . ] Action Required" is gone', 'waiting prefix "[ . ] Input Required" is new']],
    ['surfaces', '● {title}', '◉ {title}', ['microphone mark "●" is gone', 'microphone mark "◉" is new']],
    ['surfaces', '"⠙"', '"/"', ['spinner frame "/" is new, outside the range of is_spinner']],
    ['setup', '" | "', '" - "', ['separator " | " is gone', 'separator " - " is new']],
    ['schema', 'terminal_title', 'window_title', ['setting "tui.terminal_title" is gone']],
    ['schema', '"terminal_title":{"default":null,"type":"array"', '"terminal_title":{"default":null,"type":"object"', ['setting "tui.terminal_title" has another type: "object", not "array"']],
    ['schema', '"effects":', '"looks":', ['setting "tui.effects" is gone']],
    ['schema', '"progress":{"default":true', '"progress":{"default":false', ['setting "tui.effects.progress" has another default: false, not true']],
    ['schema', '"animations":{"default":true,"type":"boolean"', '"animations":{"default":true,"type":["boolean","null"]', ['setting "tui.animations" has another type: ["boolean","null"], not "boolean"']],
  ];
  for (const [file, from, to, expected] of cases) {
    assert.deepEqual(codexChanges(codex, { ...SOURCE, [file]: SOURCE[file].replace(from, to) }), expected);
  }
  // A plain value instead of the table takes the definition with it.
  const schema = SCHEMA.replace(/"allOf":\[.*?\]/, '"type":"boolean"').replace('"TuiEffects"', '"Other"');
  assert.deepEqual(codexChanges(codex, { ...SOURCE, schema }), ['setting "tui.effects" has another allOf: undefined, not [{"$ref":"#/definitions/TuiEffects"}]']);
});

test('Codex: a source with another layout is no changed signal', () => {
  /** @type {[keyof typeof SOURCE, string, RegExp][]} */
  const cases = [
    ['surfaces', 'DEFAULT_TERMINAL_TITLE_ITEMS', /DEFAULT_TERMINAL_TITLE_ITEMS not found/],
    ['surfaces', 'TERMINAL_TITLE_SPINNER_FRAMES', /TERMINAL_TITLE_SPINNER_FRAMES not found/],
    ['surfaces', 'realtime_microphone_is_listening', /the microphone mark not found/],
    ['setup', 'separator_from_previous', /separator_from_previous not found/],
    ['schema', 'TuiEffects', /tui\.effects settings not found/],
  ];
  for (const [file, name, message] of cases) {
    assert.throws(() => codexChanges(codex, { ...SOURCE, [file]: SOURCE[file].replaceAll(name, 'Moved') }), message);
  }
});

const PAGE = `
| Other | Table |
| :- | :- |
| \`waitingFor\` | \`elsewhere\` |

| Field | Present | Description |
| :- | :- | :- |
| \`cwd\`, \`kind\` | Always | The folder, \`interactive\` or \`background\` |
| \`pid\`, \`status\` | While it runs | One of \`busy\`, \`waiting\`, or \`idle\` |
| \`waitingFor\` | When \`status\` is \`waiting\` | \`permission prompt\`, \`input needed\`, or \`dialog open\` |

`;

test('Claude Code: the documented table is compared, and may lack a value the app knows', () => {
  assert.deepEqual(documentedChanges(claude, PAGE), []);
  /** @type {[string, string, string[]][]} */
  const cases = [
    ['| `waitingFor` | When', '| `blockedOn` | When', ['field "waitingFor" is gone']],
    ['`interactive`', '`terminal`', ['kind "interactive" is gone']],
    ['`busy`', '`working`', ['status "busy" is gone', 'status "working" is new']],
    ['`dialog open`', '`plan review`', ['waitingFor "plan review" is new']],
  ];
  for (const [from, to, expected] of cases) assert.deepEqual(documentedChanges(claude, PAGE.replace(from, to)), expected);
  assert.throws(() => documentedChanges(claude, PAGE.replace('| Field |', '| Name |')), /the field table not found/);
  assert.throws(() => documentedChanges(claude, PAGE.replace(/`(busy|waiting|idle)`(?=,| \|\n)/g, '$1')), /the values of status not found/);
});

/** @param {string[]} chunks */
async function* unpacked(...chunks) { for (const chunk of chunks) yield Buffer.from(chunk, 'latin1'); }

test('Claude Code: a value that stands only in prose is gone from the package', async () => {
  const packed = `one${claude.waitingFor.join('')}two`;
  assert.deepEqual(await packageChanges(claude, unpacked(packed)), []);
  // A value may lie across two chunks.
  for (let at = 1; at < packed.length; at++) assert.deepEqual(await packageChanges(claude, unpacked(packed.slice(0, at), packed.slice(at))), []);
  assert.deepEqual(
    await packageChanges(claude, unpacked(packed.replace('dialog open', ''), 'If a dialog opens, (dialog open)')),
    ['waitingFor "dialog open" is gone'],
  );
  await assert.rejects(packageChanges(claude, unpacked('packed in another way')), /any of the waitingFor values not found/);
});

test('a changed signal and an unreadable source have their own line and exit code', async t => {
  /** @type {string[]} */
  const lines = [];
  t.mock.method(console, 'log', (/** @type {string} */ line) => { lines.push(line); });
  assert.equal(await report('Agent', () => '1.2.3', async () => []), 0);
  assert.equal(await report('Agent', () => '1.2.3', async () => ['x is gone', 'y is new']), 1);
  assert.equal(await report('Agent', () => '1.2.3', async () => { throw new Error('HTTP 404'); }), 2);
  assert.equal(await report('Agent', async () => { throw new Error('fetch failed', { cause: new Error('no such host') }); }, async () => []), 2);
  let tries = 0;
  assert.equal(await report('Agent', () => '1.2.3', async () => { if (++tries === 1) throw new Error('terminated'); return []; }), 0);
  assert.deepEqual(lines, [
    'unchanged: Agent 1.2.3',
    'SIGNAL CHANGED: Agent 1.2.3: x is gone',
    'SIGNAL CHANGED: Agent 1.2.3: y is new',
    'SOURCE NOT READABLE: Agent 1.2.3: HTTP 404',
    'SOURCE NOT READABLE: Agent: fetch failed (no such host)',
    'unchanged: Agent 1.2.3',
  ]);
});
