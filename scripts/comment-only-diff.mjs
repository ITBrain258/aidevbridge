#!/usr/bin/env node
// Checks that a change touches only comments, and in test files only comments
// and test titles. Comments across the code base are rewritten in English
// (roadmap, train 2), and this check is what keeps that rewrite from changing
// code.
//
// It fails closed. A file type it cannot read, a parse error, an added or
// removed file, or anything it is unsure about counts as a code change.
//
//   node scripts/comment-only-diff.mjs [--base <rev>] [--manual <path>]... [<path>...]
//
// Without paths it checks every file that differs between <base> and the
// working tree. <base> defaults to the merge base with origin/main.
//
// What counts as code:
// - TypeScript and JavaScript: the token stream of the TypeScript parser. Only
//   parsed tokens count, so `//` in a string, a regular expression or a
//   template is never a comment.
//   - Directive comments (@ts-expect-error, eslint-disable, @vite-ignore,
//     /*! ... */ and the like) must keep their keyword and position.
//   - In checked JavaScript, the JSDoc tags carry types, so their tags, types
//     and names must stay.
//   - In test files, the title of it/test/describe may change, as long as its
//     placeholders (%s, $name, ...) stay.
// - Rust: the tokens of a small lexer with nested block comments, raw strings,
//   byte and C strings, chars and lifetimes. Code blocks in doc comments are
//   doctests, so they must stay as they are.
// - CSS and HTML: everything but the comments, with runs of whitespace
//   collapsed.
// - YAML, TOML, shell, PowerShell, Kotlin and Gradle are not read: they fail
//   until a reviewer names them with --manual.
// - Markdown and plain text are prose and are only listed.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

/** Paths no comment rewrite may touch. */
const FORBIDDEN = ['vendor/', 'docs/messungen/fixtures/', 'docs/release/licenses/', 'node_modules/'];

/** @typedef {'ts' | 'js' | 'rust' | 'css' | 'html' | 'prose' | 'manual' | 'unknown'} Kind */

/** @param {string} file @returns {Kind} */
export function kindOf(file) {
  const name = file.toLowerCase();
  if (/\.(ts|tsx|mts|cts)$/.test(name)) return 'ts';
  if (/\.(js|mjs|cjs)$/.test(name)) return 'js';
  if (name.endsWith('.rs')) return 'rust';
  if (name.endsWith('.css')) return 'css';
  if (name.endsWith('.html')) return 'html';
  if (/\.(md|txt)$/.test(name)) return 'prose';
  if (/\.(ya?ml|toml|sh|ps1|kt|kts|gradle)$/.test(name)) return 'manual';
  return 'unknown';
}

/** A test file may change its test titles. @param {string} file */
export function isTestFile(file) {
  return /\.test\.(ts|mts|js|mjs|cjs)$/.test(file);
}

// ---------------------------------------------------------------------------
// TypeScript and JavaScript
// ---------------------------------------------------------------------------

const DIRECTIVE =
  /@ts-(?:expect-error|ignore|nocheck|check)\b|\beslint-(?:disable|enable)(?:-next-line|-line)?\b|\bprettier-ignore\b|@vitest-environment\b|^\/\/\/\s*<reference\b|@vite-ignore\b|[@#]__(?:PURE|NO_SIDE_EFFECTS|INLINE)__|\b(?:istanbul|c8|v8)\s+ignore\b|@jsx\w*\b|@license\b|@preserve\b|\bbiome-ignore\b|\bsourceMappingURL=|^\/\*!/g;

const TEST_FUNCTIONS = new Set(['it', 'test', 'describe', 'suite', 'bench']);
/** Calls whose first argument is a table or a condition, not a title. */
const TABLE_CALLS = new Set(['each', 'for', 'skipIf', 'runIf', 'extend']);
const PLACEHOLDER = /%[sdifjoOc#%]|\$[A-Za-z_$][\w$]*(?:\.[\w$]+)*/g;

/** @param {ts.Node} node */
function isJsDoc(node) {
  return node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode;
}

/** The title argument of a test call, if `node` is one. @param {ts.Node} node */
function testTitleArgument(node) {
  if (!ts.isCallExpression(node) || node.arguments.length === 0) return undefined;
  const callee = node.expression;
  if (ts.isPropertyAccessExpression(callee) && TABLE_CALLS.has(callee.name.text)) return undefined;
  /** @type {ts.Node} */
  let root = callee;
  while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root)) root = root.expression;
  if (!ts.isIdentifier(root) || !TEST_FUNCTIONS.has(root.text)) return undefined;
  const title = node.arguments[0];
  return ts.isStringLiteral(title) || ts.isNoSubstitutionTemplateLiteral(title) || ts.isTemplateExpression(title)
    ? title
    : undefined;
}

/** @param {string} text */
function placeholders(text) {
  return (text.match(PLACEHOLDER) ?? []).join(',');
}

/**
 * The code of a TypeScript or JavaScript file as a list of tokens, plus what
 * of its comments still counts: directives and, in JavaScript, JSDoc types.
 * @param {string} file @param {string} text @param {{ testTitles: boolean }} options
 */
export function scriptCode(file, text, { testTitles }) {
  const kind = /\.(js|mjs|cjs)$/i.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  // parseDiagnostics is internal to TypeScript, but it is the only place the
  // parser leaves its syntax errors without a full program.
  const diagnostics = /** @type {{ parseDiagnostics?: ts.Diagnostic[] }} */ (/** @type {unknown} */ (source))
    .parseDiagnostics;
  if (diagnostics === undefined) throw new Error('TypeScript no longer exposes parseDiagnostics');
  if (diagnostics.length > 0) {
    const first = diagnostics[0];
    throw new Error(`syntax error: ${ts.flattenDiagnosticMessageText(first.messageText, '\n')}`);
  }

  /** @type {Set<ts.Node>} */
  const titles = new Set();
  if (testTitles) {
    /** @param {ts.Node} node */
    const find = (node) => {
      const title = testTitleArgument(node);
      if (title) titles.add(title);
      ts.forEachChild(node, find);
    };
    find(source);
  }

  /** @type {string[]} */
  const tokens = [];
  // Where comments can sit: the trivia before a token (leading ranges, from
  // the first line break on) and the rest of the line after it (trailing
  // ranges). `index` is the token the comment stands before.
  /** @type {Array<{ pos: number, index: number, trailing: boolean }>} */
  const anchors = [];
  /** @type {Array<[number, number]>} */
  const spans = [];
  /** @param {ts.Node} node */
  const visit = (node) => {
    if (isJsDoc(node)) return;
    if (titles.has(node)) {
      spans.push([node.getStart(source), node.end]);
      anchors.push({ pos: node.pos, index: tokens.length, trailing: false });
      if (ts.isTemplateExpression(node)) {
        const literal = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join('${}');
        tokens.push(`TITLE[${placeholders(literal)}]`);
        for (const span of node.templateSpans) visit(span.expression);
      } else {
        tokens.push(`TITLE[${placeholders(/** @type {ts.StringLiteral} */ (node).text)}]`);
      }
      anchors.push({ pos: node.end, index: tokens.length, trailing: true });
      return;
    }
    const children = node.getChildren(source);
    if (children.length === 0) {
      if (node.kind === ts.SyntaxKind.SyntaxList) return;
      anchors.push({ pos: node.pos, index: tokens.length, trailing: false });
      if (node.kind !== ts.SyntaxKind.EndOfFileToken) {
        spans.push([node.getStart(source), node.end]);
        tokens.push(`${node.kind}:${node.getText(source)}`);
        anchors.push({ pos: node.end, index: tokens.length, trailing: true });
      }
      return;
    }
    for (const child of children) visit(child);
  };
  visit(source);

  /** @type {Map<number, { text: string, index: number }>} */
  const comments = new Map();
  for (const { pos, index, trailing } of anchors) {
    const ranges = trailing ? ts.getTrailingCommentRanges(text, pos) : ts.getLeadingCommentRanges(text, pos);
    for (const range of ranges ?? []) {
      if (!comments.has(range.pos)) comments.set(range.pos, { text: text.slice(range.pos, range.end), index });
    }
  }
  // Cross-check: without its tokens and the comments found, the file must be
  // whitespace. Anything else is a comment this reader missed.
  const rest = text.split('');
  const blank = (/** @type {number} */ from, /** @type {number} */ to) => {
    for (let k = from; k < to; k++) rest[k] = ' ';
  };
  for (const [start, end] of spans) blank(start, end);
  for (const [pos, comment] of comments) blank(pos, pos + comment.text.length);
  if (text.startsWith('#!')) blank(0, text.indexOf('\n') < 0 ? text.length : text.indexOf('\n'));
  const missed = rest.join('').search(/\S/);
  if (missed >= 0) throw new Error(`text outside tokens and comments at offset ${missed}: ${JSON.stringify(text.slice(missed, missed + 40))}`);
  const sorted = [...comments.entries()].sort((a, b) => a[0] - b[0]).map(([, comment]) => comment);

  /** @type {string[]} */
  const directives = [];
  for (const comment of sorted) {
    for (const match of comment.text.matchAll(DIRECTIVE)) directives.push(`${match[0]}@${comment.index}`);
  }
  const shebang = text.startsWith('#!') ? text.slice(0, text.indexOf('\n') + 1 || text.length) : '';
  const jsdoc = kind === ts.ScriptKind.JS ? sorted.filter((c) => c.text.startsWith('/**')).flatMap((c) => jsDocTags(c.text)) : [];
  return { tokens, directives, shebang, jsdoc, comments: sorted.map((c) => c.text) };
}

const NAMED_TAGS = new Set(['param', 'arg', 'argument', 'property', 'prop', 'typedef', 'callback', 'template']);

/**
 * The tags of a JSDoc comment with their types and names, without the prose.
 * @param {string} comment
 */
export function jsDocTags(comment) {
  /** @type {string[]} */
  const tags = [];
  const tag = /(^|[\s*{])@([A-Za-z]+)/g;
  let match;
  while ((match = tag.exec(comment))) {
    let i = match.index + match[0].length;
    let type = '';
    while (/[ \t]/.test(comment[i] ?? '')) i++;
    if (comment[i] === '{') {
      let depth = 0;
      const start = i;
      for (; i < comment.length; i++) {
        if (comment[i] === '{') depth++;
        if (comment[i] === '}' && --depth === 0) break;
      }
      if (depth !== 0) throw new Error(`unbalanced braces in JSDoc tag @${match[2]}`);
      type = comment.slice(start, i + 1).replace(/\s*\n\s*\*?\s*/g, ' ');
      i++;
    }
    let name = '';
    if (NAMED_TAGS.has(match[2])) {
      const rest = /^[ \t]*(\[[^\]]*\]|[\w$.]+)/.exec(comment.slice(i));
      if (rest) name = rest[1];
    }
    tags.push(`@${match[2]}${type}${name ? ` ${name}` : ''}`);
    tag.lastIndex = i;
  }
  return tags;
}

// ---------------------------------------------------------------------------
// Rust
// ---------------------------------------------------------------------------

const RUST_PUNCT = ['<<=', '>>=', '...', '..=', '::', '->', '=>', '==', '!=', '<=', '>=', '&&', '||', '+=', '-=', '*=', '/=', '%=', '^=', '&=', '|=', '<<', '>>', '..'];
const IDENT_START = /[\p{XID_Start}_]/u;
const IDENT_CONTINUE = /[\p{XID_Continue}]/u;

/**
 * The tokens of a Rust file without its comments, and the code blocks of its
 * doc comments.
 * @param {string} text
 */
export function rustCode(text) {
  /** @type {string[]} */
  const tokens = [];
  /** @type {string[]} */
  const docs = [];
  /** @type {string[]} */
  const comments = [];
  let i = 0;
  const at = (/** @type {number} */ k) => text[k] ?? '';
  const fail = (/** @type {string} */ why) => {
    const line = text.slice(0, i).split('\n').length;
    throw new Error(`${why} (line ${line})`);
  };

  /** Escaped string from the quote at i; returns the index after it. @param {number} start */
  const quoted = (start) => {
    let k = start + 1;
    while (k < text.length) {
      if (text[k] === '\\') k += 2;
      else if (text[k] === '"') return k + 1;
      else k++;
    }
    i = start;
    return fail('unterminated string');
  };
  /** Raw string: i at the first `#` or `"`; returns the index after it. @param {number} start */
  const raw = (start) => {
    let k = start;
    let hashes = 0;
    while (text[k] === '#') { hashes++; k++; }
    if (text[k] !== '"') { i = start; return fail('malformed raw string'); }
    const end = text.indexOf(`"${'#'.repeat(hashes)}`, k + 1);
    if (end < 0) { i = start; return fail('unterminated raw string'); }
    return end + 1 + hashes;
  };
  /** Char literal from the quote at i, or undefined for a lifetime. @param {number} start */
  const char = (start) => {
    if (text[start + 1] === '\\') {
      let k = start + 2;
      if (text[k] === 'u' && text[k + 1] === '{') k = text.indexOf('}', k) + 1;
      else if (text[k] === 'x') k += 3;
      else k += 1;
      if (k <= 0 || text[k] !== "'") { i = start; return fail('malformed char literal'); }
      return k + 1;
    }
    const code = text.codePointAt(start + 1);
    if (code === undefined) { i = start; return fail('quote at end of file'); }
    const width = code > 0xffff ? 2 : 1;
    if (text[start + 1 + width] === "'") return start + 2 + width;
    if (!IDENT_START.test(String.fromCodePoint(code))) { i = start; return fail('quote that is neither a char nor a lifetime'); }
    return undefined;
  };
  /** Doc comment lines, without their markers, feed the doctest check. @param {string} body */
  const doc = (body) => docs.push(body);

  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && at(i + 1) === '/') {
      const end = text.indexOf('\n', i);
      const stop = end < 0 ? text.length : end;
      const comment = text.slice(i, stop);
      comments.push(comment);
      if ((/^\/\/\/(?!\/)/.test(comment) || comment.startsWith('//!'))) doc(comment.slice(3));
      i = stop;
      continue;
    }
    if (c === '/' && at(i + 1) === '*') {
      let depth = 0;
      let k = i;
      while (k < text.length) {
        if (text[k] === '/' && text[k + 1] === '*') { depth++; k += 2; }
        else if (text[k] === '*' && text[k + 1] === '/') { depth--; k += 2; if (depth === 0) break; }
        else k++;
      }
      if (depth !== 0) fail('unterminated block comment');
      const comment = text.slice(i, k);
      comments.push(comment);
      if ((/^\/\*\*(?![*/])/.test(comment) || comment.startsWith('/*!'))) {
        for (const line of comment.slice(3, -2).split('\n')) doc(line.replace(/^\s*\*?/, ''));
      }
      i = k;
      continue;
    }
    if (c === '"') {
      const end = quoted(i);
      tokens.push(text.slice(i, end));
      i = end;
      continue;
    }
    if (c === "'") {
      const end = char(i);
      if (end !== undefined) {
        tokens.push(text.slice(i, end));
        i = end;
        continue;
      }
      let k = i + 1;
      while (k < text.length && IDENT_CONTINUE.test(String.fromCodePoint(/** @type {number} */ (text.codePointAt(k))))) k++;
      tokens.push(text.slice(i, k));
      i = k;
      continue;
    }
    if (IDENT_START.test(String.fromCodePoint(/** @type {number} */ (text.codePointAt(i))))) {
      let k = i;
      while (k < text.length && IDENT_CONTINUE.test(String.fromCodePoint(/** @type {number} */ (text.codePointAt(k))))) {
        k += /** @type {number} */ (text.codePointAt(k)) > 0xffff ? 2 : 1;
      }
      const word = text.slice(i, k);
      const next = at(k);
      if ((word === 'r' || word === 'br' || word === 'cr') && (next === '"' || (next === '#' && /[#"]/.test(at(k + 1))))) {
        const end = raw(k);
        tokens.push(text.slice(i, end));
        i = end;
        continue;
      }
      if (word === 'r' && next === '#' && IDENT_START.test(at(k + 1))) {
        let m = k + 1;
        while (m < text.length && IDENT_CONTINUE.test(text[m])) m++;
        tokens.push(text.slice(i, m));
        i = m;
        continue;
      }
      if ((word === 'b' || word === 'c') && next === '"') {
        const end = quoted(k);
        tokens.push(text.slice(i, end));
        i = end;
        continue;
      }
      if (word === 'b' && next === "'") {
        const end = char(k);
        if (end === undefined) { i = k; fail('malformed byte literal'); }
        tokens.push(text.slice(i, end));
        i = /** @type {number} */ (end);
        continue;
      }
      tokens.push(word);
      i = k;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let k = i + 1;
      for (;;) {
        if (/[\w]/.test(at(k))) k++;
        else if (at(k) === '.' && /[0-9]/.test(at(k + 1))) k++;
        else if ((at(k) === '+' || at(k) === '-') && /[eE]/.test(at(k - 1)) && !/^0[xob]/i.test(text.slice(i, k))) k++;
        else break;
      }
      tokens.push(text.slice(i, k));
      i = k;
      continue;
    }
    const punct = RUST_PUNCT.find((p) => text.startsWith(p, i));
    tokens.push(punct ?? c);
    i += punct ? punct.length : 1;
  }

  // Code blocks in doc comments are compiled as doctests.
  /** @type {string[]} */
  const doctests = [];
  /** @type {string[] | undefined} */
  let block;
  for (const line of docs) {
    const fence = /^\s?```(.*)$/.exec(line);
    if (fence && block === undefined) { block = [`lang:${fence[1].trim()}`]; continue; }
    if (fence && block !== undefined) { doctests.push(block.join('\n')); block = undefined; continue; }
    if (block !== undefined) block.push(line.replace(/^ /, ''));
  }
  if (block !== undefined) throw new Error('unterminated code block in a doc comment');
  return { tokens, doctests, comments };
}

// ---------------------------------------------------------------------------
// CSS and HTML
// ---------------------------------------------------------------------------

/**
 * CSS without comments: strings verbatim, whitespace collapsed, and no
 * whitespace around `{ } ; ,`, where CSS ignores it.
 * @param {string} text
 */
export function cssCode(text) {
  let out = '';
  /** @type {string[]} */
  const comments = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) throw new Error('unterminated comment');
      comments.push(text.slice(i, end + 2));
      out += ' ';
      i = end + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      let k = i + 1;
      while (k < text.length && text[k] !== c) k += text[k] === '\\' ? 2 : 1;
      if (k >= text.length) throw new Error('unterminated string');
      out += `\u0000${text.slice(i, k + 1)}\u0000`;
      i = k + 1;
      continue;
    }
    out += c;
    i++;
  }
  const code = out
    .split('\u0000')
    .map((part, n) => (n % 2 === 1 ? part : part.replace(/\s+/g, ' ').replace(/\s*([{};,])\s*/g, '$1')))
    .join('\u0000')
    .trim();
  return { code, comments };
}

/** HTML without `<!-- -->` comments, whitespace collapsed. @param {string} text */
export function htmlCode(text) {
  if (/<(pre|textarea)\b/i.test(text)) throw new Error('<pre> or <textarea>: whitespace matters, check by hand');
  /** @type {string[]} */
  const comments = [];
  const code = text
    .replace(/<!--[\s\S]*?-->/g, (comment) => {
      comments.push(comment);
      return ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();
  if (code.includes('<!--')) throw new Error('unterminated comment');
  return { code, comments };
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

/** @typedef {{ status: 'ok' | 'code' | 'error' | 'manual' | 'prose', detail: string }} Verdict */

/** @param {string[]} a @param {string[]} b @param {string} what */
function firstDifference(a, b, what) {
  const n = Math.min(a.length, b.length);
  let k = 0;
  while (k < n && a[k] === b[k]) k++;
  if (k === n && a.length === b.length) return undefined;
  const show = (/** @type {string[]} */ list) => JSON.stringify(list.slice(Math.max(0, k - 2), k + 3));
  return `${what} differ at #${k}: before ${show(a)}, after ${show(b)}`;
}

/**
 * Compares two versions of one file.
 * @param {string} file @param {string | undefined} before @param {string | undefined} after
 * @param {{ manual?: Set<string> }} [options]
 * @returns {Verdict}
 */
export function compareFile(file, before, after, options = {}) {
  const normalized = file.replace(/\\/g, '/');
  if (FORBIDDEN.some((prefix) => normalized.startsWith(prefix))) return { status: 'error', detail: 'must not be touched' };
  const kind = kindOf(normalized);
  if (kind === 'prose') return { status: 'prose', detail: 'prose, not checked' };
  if (before === undefined) return { status: 'error', detail: 'added file' };
  if (after === undefined) return { status: 'error', detail: 'removed file' };
  if (before === after) return { status: 'ok', detail: 'unchanged' };
  if (kind === 'manual') {
    return options.manual?.has(normalized)
      ? { status: 'manual', detail: 'checked by hand (--manual)' }
      : { status: 'error', detail: 'no comment check for this type; review by hand and pass --manual' };
  }
  if (kind === 'unknown') return { status: 'error', detail: 'no comment check for this type' };
  try {
    /** @type {string | undefined} */
    let difference;
    if (kind === 'ts' || kind === 'js') {
      const testTitles = isTestFile(normalized);
      const a = scriptCode(normalized, before, { testTitles });
      const b = scriptCode(normalized, after, { testTitles });
      difference =
        (a.shebang !== b.shebang ? 'shebang differs' : undefined) ??
        firstDifference(a.tokens, b.tokens, 'tokens') ??
        firstDifference(a.directives, b.directives, 'directive comments') ??
        firstDifference(a.jsdoc, b.jsdoc, 'JSDoc tags');
    } else if (kind === 'rust') {
      const a = rustCode(before);
      const b = rustCode(after);
      difference = firstDifference(a.tokens, b.tokens, 'tokens') ?? firstDifference(a.doctests, b.doctests, 'doc code blocks');
    } else {
      const a = kind === 'css' ? cssCode(before) : htmlCode(before);
      const b = kind === 'css' ? cssCode(after) : htmlCode(after);
      if (a.code !== b.code) {
        let k = 0;
        while (a.code[k] === b.code[k]) k++;
        difference = `code differs at character ${k}: before ${JSON.stringify(a.code.slice(Math.max(0, k - 30), k + 30))}, after ${JSON.stringify(b.code.slice(Math.max(0, k - 30), k + 30))}`;
      }
    }
    return difference ? { status: 'code', detail: difference } : { status: 'ok', detail: 'comments only' };
  } catch (error) {
    return { status: 'error', detail: /** @type {Error} */ (error).message };
  }
}

/** The comments of a file, for the language check. @param {string} file @param {string} text */
export function commentsOf(file, text) {
  const kind = kindOf(file);
  if (kind === 'ts' || kind === 'js') return scriptCode(file, text, { testTitles: false }).comments;
  if (kind === 'rust') return rustCode(text).comments;
  if (kind === 'css') return cssCode(text).comments;
  if (kind === 'html') return htmlCode(text).comments;
  throw new Error(`no comment reader for ${file}`);
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

/** @param {string[]} args */
function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

/** @param {string} base @param {string} file */
function atBase(base, file) {
  try {
    return execFileSync('git', ['show', `${base}:${file}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
}

/** @param {string[]} argv */
export function main(argv) {
  let base = '';
  /** @type {Set<string>} */
  const manual = new Set();
  /** @type {string[]} */
  let files = [];
  for (let k = 0; k < argv.length; k++) {
    if (argv[k] === '--base') base = argv[++k];
    else if (argv[k] === '--manual') manual.add(argv[++k].replace(/\\/g, '/'));
    else files.push(argv[k].replace(/\\/g, '/'));
  }
  if (!base) base = git(['merge-base', 'HEAD', 'origin/main']).trim();
  if (files.length === 0) {
    const changed = git(['diff', '--name-only', '--no-renames', base]).split('\n').filter(Boolean);
    const untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean);
    files = [...new Set([...changed, ...untracked])].sort();
  }
  let failed = 0;
  for (const file of files) {
    const before = atBase(base, file);
    const after = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
    const verdict = compareFile(file, before, after, { manual });
    if (verdict.status === 'code' || verdict.status === 'error') failed++;
    console.log(`${verdict.status.padEnd(6)} ${file}: ${verdict.detail}`);
  }
  console.log(failed ? `${failed} of ${files.length} files change more than comments.` : `${files.length} files: comments only.`);
  return failed ? 1 : 0;
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? '')).href) {
  process.exitCode = main(process.argv.slice(2));
}
