#!/usr/bin/env node
// @ts-check
// Early warning for the agent status, without a host
// (.github/workflows/agent-signals.yml). The app counts only measured forms
// of `claude agents --json` and of Codex's terminal title. This script reads
// those forms from the Rust sources and compares them with the newest release
// of each agent, or with the two versions given as arguments:
//   node scripts/check-agent-signals.mjs [<Claude Code version> <Codex version>]
//
// SIGNAL CHANGED (exit code 1): an agent has another value than the app.
// SOURCE NOT READABLE (exit code 2): a source could not be fetched or has
// another layout; that says nothing about the signals.
//
// Green means that the words are the same, not that the agent still shows
// them at the same moment: only a measurement on a host tells that. Not
// compared: "spinner", Codex's other name for the title item "activity".
//
// Everything fetched is untrusted. It is only read as text, never written to
// disk, installed or run.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const RUST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src-tauri/src');
const QUOTED = /"([^"]*)"/g;
const TICKED = /`([^`]+)`/g;

// How codex_title reads each setting. A switch that is not set counts as on.
const SWITCH = { type: 'boolean', default: true };
/** @type {Record<string, object>} */
const READ_AS = {
  animations: SWITCH,
  effects: { allOf: [{ $ref: '#/definitions/TuiEffects' }] },
  progress: SWITCH,
  terminal_title: { type: 'array' },
};

/** @param {string} name @returns {never} */
const missing = name => { throw new Error(`${name} not found`); };
/** @param {string} text @param {RegExp} pattern @param {string} name */
const part = (text, pattern, name) => pattern.exec(text)?.[1] ?? missing(name);
/** @param {string} text @param {RegExp} pattern @param {string} name */
const all = (text, pattern, name) => {
  const found = [...new Set([...text.matchAll(pattern)].map(match => match[1]))];
  return found.length ? found : missing(name);
};

/** @param {string} what @param {string[]} app @param {string[]} agent */
const gone = (what, app, agent) => app.filter(value => !agent.includes(value)).map(value => `${what} ${JSON.stringify(value)} is gone`);
/** @param {string} what @param {string[]} app @param {string[]} agent */
const added = (what, app, agent) => agent.filter(value => !app.includes(value)).map(value => `${what} ${JSON.stringify(value)} is new`);
/** @param {string} what @param {string[]} app @param {string[]} agent */
const differences = (what, app, agent) => [...gone(what, app, agent), ...added(what, app, agent)];

// What the app reads of `claude agents --json`.
/** @param {string} rust status.rs */
export function appClaude(rust) {
  const parse = part(rust, /fn parse_agents\(([\s\S]*?)\n\}/, 'fn parse_agents in status.rs');
  const row = part(rust, /fn agent_row\(([\s\S]*?)\n\}/, 'fn agent_row in status.rs');
  return {
    fields: all(parse, /\bmap\s*\.get\("(\w+)"\)/g, 'the fields in parse_agents'),
    kind: all(parse, /!= Some\("(\w+)"\)/g, 'the kind in parse_agents'),
    status: all(row, /\(Some\("(\w+)"\), /g, 'the status values in agent_row'),
    waitingFor: all(part(rust, /const WAITING: [^=]*= &\[([^\]]*)\]/, 'WAITING in status.rs'), QUOTED, 'the values of WAITING'),
  };
}

// What the app reads of a Codex title and of Codex's `tui` settings.
/** @param {string} rust status/title.rs */
export function appCodex(rust) {
  const title = part(rust, /fn codex\(([\s\S]*?)\n\}/, 'fn codex in title.rs');
  const settings = part(rust, /fn codex_title\(([\s\S]*?)\n\}/, 'fn codex_title in title.rs');
  const spinner = part(rust, /fn is_spinner\(([\s\S]*?)\n\}/, 'fn is_spinner in title.rs');
  return {
    items: all(part(rust, /const DEFAULT_TERMINAL_TITLE: [^=]*= \[([^\]]*)\]/, 'DEFAULT_TERMINAL_TITLE in title.rs'), QUOTED, 'the default title items'),
    waiting: all(title, /title\.starts_with\("([^"]+)"\)/g, 'the waiting prefixes in fn codex'),
    microphone: all(title, /title\.starts_with\(\['\[', '([^']+)'\]\)/g, 'the microphone mark in fn codex'),
    separators: all(title, /(?:after_spinner\(title, |&& title\.contains\()"([^"]+)"\)/g, 'the separators in fn codex'),
    spinner: all(spinner, /\\u\{(\w+)\}/g, 'the range in is_spinner').map(hex => parseInt(hex, 16)),
    settings: all(settings, /\btui\.get\("(\w+)"\)/g, 'the tui keys in codex_title'),
    effects: all(settings, /\beffects\.get\("(\w+)"\)/g, 'the effects keys in codex_title'),
  };
}

/**
 * @param {ReturnType<typeof appCodex>} app
 * @param {{ surfaces: string, setup: string, schema: string }} source files of Codex at one tag
 */
export function codexChanges(app, { surfaces, setup, schema }) {
  /** @param {string} name */
  const list = name => all(part(surfaces, new RegExp(`const ${name}: [^=]*=\\s*\\[([^\\]]*)\\]`), name), QUOTED, name);
  const { Tui, TuiEffects } = JSON.parse(schema).definitions ?? {};
  /** @param {string} table @param {string[]} keys @param {Record<string, any>} properties */
  const settings = (table, keys, properties = missing(`the ${table} settings`)) => keys.flatMap(key => {
    if (!properties[key]) return [`setting "${table}.${key}" is gone`];
    return Object.entries(READ_AS[key])
      .filter(([name, value]) => !isDeepStrictEqual(properties[key][name], value))
      .map(([name, value]) => `setting "${table}.${key}" has another ${name}: ${JSON.stringify(properties[key][name])}, not ${JSON.stringify(value)}`);
  });
  return [
    // One string each: the app compares the whole list, order included.
    ...differences('default title items', [app.items.join(', ')], [list('DEFAULT_TERMINAL_TITLE_ITEMS').join(', ')]),
    ...differences('waiting prefix', app.waiting, all(surfaces, /const TERMINAL_TITLE_ACTION_REQUIRED_PREFIX\w*: &str = "([^"]+)"/g, 'TERMINAL_TITLE_ACTION_REQUIRED_PREFIX')),
    ...differences('microphone mark', app.microphone, all(surfaces, /realtime_microphone_is_listening\(\) \{[^"]*format!\("(\S+) \{/g, 'the microphone mark')),
    // Without the empty one in front of the first item.
    ...differences('separator', app.separators, all(part(setup, /fn separator_from_previous\(([\s\S]*?)\n {4}\}/, 'fn separator_from_previous'), QUOTED, 'the separators').filter(Boolean)),
    ...list('TERMINAL_TITLE_SPINNER_FRAMES')
      .filter(frame => [...frame].length !== 1 || frame.codePointAt(0) < app.spinner[0] || frame.codePointAt(0) > app.spinner[1])
      .map(frame => `spinner frame ${JSON.stringify(frame)} is new, outside the range of is_spinner`),
    ...settings('tui', app.settings, Tui?.properties),
    // A "tui.effects" that is gone or no table is a change of its own, listed above.
    ...(Tui.properties.effects?.allOf ? settings('tui.effects', app.effects, TuiEffects?.properties) : []),
  ];
}

// The package holds one executable. Up to 2.1.337 it carried its source in
// readable form, since 2.1.339 only the words, packed next to each other. So
// a renamed field or a new value does not show here (the documented table
// stands in for that), only that a value the app knows is no longer there.
// Prose does not count: there a space or a bracket stands before the words or
// a space behind them. A value that only got longer ("dialog opened") is not
// noticed, as nothing separates it from the word packed behind it.
/** @param {ReturnType<typeof appClaude>} app @param {AsyncIterable<Uint8Array>} unpacked */
export async function packageChanges(app, unpacked) {
  const left = new Set(app.waitingFor);
  let tail = '';
  for await (const chunk of unpacked) {
    const text = tail + Buffer.from(chunk).toString('latin1');
    for (const value of left) if (new RegExp(`[^ (]${value}[^ ]`).test(text)) left.delete(value);
    if (left.size === 0) return [];
    tail = text.slice(-100);
  }
  if (left.size === app.waitingFor.length) missing('any of the waitingFor values');
  return [...left].map(value => `waitingFor ${JSON.stringify(value)} is gone`);
}

// The table under "List sessions as JSON". The page has no version and can
// lag behind a release, so a waitingFor value that only the app knows is no
// change here.
/** @param {ReturnType<typeof appClaude>} app @param {string} page */
export function documentedChanges(app, page) {
  const table = part(page, /\| Field \| Present \| Description \|\n\|[^\n]*\n((?:\|[^\n]*\n)+)/, 'the field table');
  /** @type {Map<string, string>} */
  const descriptions = new Map();
  for (const row of table.trim().split('\n')) {
    const [, fields, , ...description] = row.split('|');
    for (const [, field] of fields.matchAll(TICKED)) descriptions.set(field, description.join('|'));
  }
  const goneFields = gone('field', app.fields, [...descriptions.keys()]);
  if (goneFields.length) return goneFields;
  /** @param {string} field */
  const values = field => all(descriptions.get(field), TICKED, `the values of ${field}`);
  return [
    ...gone('kind', app.kind, values('kind')),
    ...differences('status', app.status, values('status')),
    ...added('waitingFor', app.waitingFor, values('waitingFor')),
  ];
}

/** @param {string} url */
async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
}
/** @param {string} url */
const text = async url => (await get(url)).text();

/** @param {string} name */
async function newest(name) {
  const { version } = JSON.parse(await text(`https://registry.npmjs.org/${name}/latest`));
  return /^\d+\.\d+\.\d+$/.test(version) ? version : missing(`the newest version of ${name}`);
}

// Prints what one source shows and returns its exit code.
/** @param {string} agent @param {() => string | Promise<string>} version @param {(version: string) => Promise<string[]>} check */
export async function report(agent, version, check) {
  let source = agent;
  try {
    const checked = await version();
    source = `${agent} ${checked}`;
    // A second try: a connection can be cut in the middle of the package.
    const changes = await check(checked).catch(() => check(checked));
    for (const change of changes) console.log(`SIGNAL CHANGED: ${source}: ${change}`);
    if (changes.length === 0) console.log(`unchanged: ${source}`);
    return changes.length ? 1 : 0;
  } catch (error) {
    console.log(`SOURCE NOT READABLE: ${source}: ${error.message}${error.cause ? ` (${error.cause.message})` : ''}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [claude, codex] = process.argv.slice(2);
  /** @param {string} file */
  const rust = file => fs.readFileSync(path.join(RUST, file), 'utf8');
  const codes = await Promise.all([
    report('Claude Code', () => claude ?? newest('@anthropic-ai/claude-code'), async version => {
      const name = 'claude-code-linux-x64';
      const { body } = await get(`https://registry.npmjs.org/@anthropic-ai/${name}/-/${name}-${version}.tgz`);
      return packageChanges(appClaude(rust('status.rs')), body.pipeThrough(new DecompressionStream('gzip')));
    }),
    report('Claude Code', () => 'documentation', async () => documentedChanges(appClaude(rust('status.rs')), await text('https://code.claude.com/docs/en/agent-view.md'))),
    report('Codex', () => codex ?? newest('@openai/codex'), async version => {
      const [surfaces, setup, schema] = await Promise.all(['tui/src/chatwidget/status_surfaces.rs', 'tui/src/bottom_pane/title_setup.rs', 'core/config.schema.json']
        .map(file => text(`https://raw.githubusercontent.com/openai/codex/rust-v${version}/codex-rs/${file}`)));
      return codexChanges(appCodex(rust('status/title.rs')), { surfaces, setup, schema });
    }),
  ]);
  process.exitCode = codes.includes(1) ? 1 : Math.max(...codes);
}
