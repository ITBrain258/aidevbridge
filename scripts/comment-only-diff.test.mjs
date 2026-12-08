import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareFile, commentsOf, hasCommentReader, jsDocTags, kindOf, rustCode } from './comment-only-diff.mjs';

/** @param {string} file @param {string} before @param {string} after */
const status = (file, before, after) => compareFile(file, before, after).status;

// ---------------------------------------------------------------------------
// Rust
// ---------------------------------------------------------------------------

const RUST = `//! Modul-Doku.
use std::fmt; // Kommentar hinter Code

/// Liest einen Wert.
/// \`\`\`
/// assert_eq!(1 + 1, 2);
/// \`\`\`
pub fn read<'a>(x: &'a str) -> &'a str {
    /* aussen /* innen */ wieder aussen */
    let s = r#"kein // Kommentar und kein /* Block */"#;
    let t = br##"auch "# nicht"##;
    let c = '"'; // ein Anfuehrungszeichen als Zeichen
    let q = '\\''; let b = b'\\\\'; let u = '\\u{1F600}';
    let r#type = c"c-string // bleibt";
    let range = 1..2; let f = 1.5e-3; let h = 0xE-1;
    'outer: loop { break 'outer; }
    if a && b || !c { x } else { y }
    s
}
`;

const RUST_TRANSLATED = `//! Module docs.
use std::fmt; // comment after code

/// Reads a value.
/// \`\`\`
/// assert_eq!(1 + 1, 2);
/// \`\`\`
pub fn read<'a>(x: &'a str) -> &'a str {
    /* outer /* inner */ outer again */
    let s = r#"kein // Kommentar und kein /* Block */"#;
    let t = br##"auch "# nicht"##;
    let c = '"';
    let q = '\\''; let b = b'\\\\'; let u = '\\u{1F600}';
    let r#type = c"c-string // bleibt";
    let range = 1..2; let f = 1.5e-3; let h = 0xE-1;
    'outer: loop { break 'outer; }
    if a && b || !c { x } else { y }
    s
}
`;

test('Rust: translated and removed comments are comments only', () => {
  assert.equal(status('a.rs', RUST, RUST_TRANSLATED), 'ok');
});

test('Rust: a reflow by rustfmt is no code change', () => {
  const after = RUST_TRANSLATED.replace('let range = 1..2; let f', 'let range = 1..2;\n    let f');
  assert.equal(status('a.rs', RUST, after), 'ok');
});

test('Rust: every one-token change is caught', () => {
  const mutations = [
    ['1 + 1, 2', '1 + 1, 3'],
    ['r#"kein // Kommentar', 'r#"kein  // Kommentar'],
    ['"auch "# nicht"', '"auch "# Nicht"'],
    ["let c = '\"';", "let c = '\\'';"],
    ['c"c-string // bleibt"', 'c"c-string // geht"'],
    ['a && b', 'a & &b'],
    ["break 'outer;", 'break;'],
    ['1..2', '1..=2'],
    ['0xE-1', '0xE+1'],
    ['1.5e-3', '1.5e-4'],
    ['let r#type', 'let r#kind'],
    ['-> &\'a str {', '-> &str {'],
    ['    s\n}', '    s;\n}'],
  ];
  for (const [from, to] of mutations) {
    assert.ok(RUST_TRANSLATED.includes(from), from);
    const verdict = compareFile('a.rs', RUST, RUST_TRANSLATED.replace(from, to));
    assert.equal(verdict.status, 'code', `${from} -> ${to}: ${verdict.detail}`);
  }
});

test('Rust: a changed doctest is caught, a removed doc fence too', () => {
  assert.equal(status('a.rs', RUST, RUST_TRANSLATED.replace('assert_eq!(1 + 1, 2);\n/// ```', 'assert_eq!(2, 2);\n/// ```')), 'code');
  assert.equal(status('a.rs', RUST, RUST_TRANSLATED.replace('/// ```\n/// assert_eq!(1 + 1, 2);\n/// ```\n', '')), 'code');
});

test('Rust: code hidden in a comment by the rewrite is caught', () => {
  assert.equal(status('a.rs', 'let a = 1; // x\nlet b = 2;\n', 'let a = 1; // x let b = 2;\n'), 'code');
  assert.equal(status('a.rs', 'f(); /* a */ g();\n', 'f(); /* a g(); */\n'), 'code');
});

test('Rust: broken input fails closed', () => {
  assert.equal(status('a.rs', 'let a = 1;\n', 'let a = 1; /* offen\n'), 'error');
  assert.equal(status('a.rs', 'let a = "x";\n', 'let a = "x;\n'), 'error');
  assert.equal(status('a.rs', 'let a = r#"x"#;\n', 'let a = r#"x"\n'), 'error');
});

test('Rust: the lexer keeps lifetimes, chars and byte literals apart', () => {
  const { tokens } = rustCode("fn f<'a>(x: &'a u8) -> u8 { let c = 'x'; let b = b'y'; *x }");
  assert.ok(tokens.includes("'a"));
  assert.ok(tokens.includes("'x'"));
  assert.ok(tokens.includes("b'y'"));
});

// ---------------------------------------------------------------------------
// TypeScript and JavaScript
// ---------------------------------------------------------------------------

const TS = `// @ts-expect-error 'node:fs' ist ein Node-Global
import { readFileSync } from "node:fs";
/** Liest die Datei. */
export function read(path: string): string {
  const re = /\\/\\/ kein Kommentar/g; // regulaerer Ausdruck
  const tpl = \`\${path}// auch kein Kommentar\`;
  /* Block */ return readFileSync(path, "utf8") + re.source + tpl; /* danach */
}
`;

test('TypeScript: translated comments and a translated directive reason are comments only', () => {
  const after = TS.replace("ist ein Node-Global", 'is a Node global')
    .replace('Liest die Datei.', 'Reads the file.')
    .replace('// regulaerer Ausdruck', '')
    .replace('/* Block */ ', '')
    .replace(' /* danach */', '');
  assert.equal(status('a.ts', TS, after), 'ok');
});

test('TypeScript: changes in strings, regular expressions and templates are caught', () => {
  for (const [from, to] of [
    ['kein Kommentar/g', 'kein Kommentar/gi'],
    ['// auch kein Kommentar`', '// auch kein Kommentar!`'],
    ['"utf8"', "'utf8'"],
    ['+ tpl;', '+ tpl + "";'],
  ]) {
    assert.equal(status('a.ts', TS, TS.replace(from, to)), 'code', from);
  }
});

test('TypeScript: a removed or moved directive is caught', () => {
  assert.equal(status('a.ts', TS, TS.replace("// @ts-expect-error 'node:fs' ist ein Node-Global\n", '')), 'code');
  assert.equal(status('a.ts', TS, TS.replace('@ts-expect-error', '@ts-ignore')), 'code');
  const moved = TS.replace("// @ts-expect-error 'node:fs' ist ein Node-Global\n", '').replace('export function', "// @ts-expect-error moved\nexport function");
  assert.equal(status('a.ts', TS, moved), 'code');
  assert.equal(status('a.ts', 'f();\n/*! Lizenz */\n', 'f();\n/* Lizenz */\n'), 'code');
});

test('TypeScript: a syntax error fails closed', () => {
  assert.equal(status('a.ts', 'f();\n', 'f(;\n'), 'error');
  assert.equal(status('a.ts', 'f(); // a\n', 'f(); /* a\n'), 'error');
});

const TEST_FILE = `describe("Sitzungsdialog", () => {
  it("zeigt den Ordner %s", () => {});
  it.each([["a", 1]])("liest $0 und %s", (a, b) => {});
  test.skipIf(process.env.CI)("nur lokal", () => {});
  it(\`mit \${name} im Titel\`, () => {});
  expect("bleibt").toBe("bleibt");
});
`;

test('test titles may change in test files, with their placeholders and count', () => {
  const after = TEST_FILE.replace('"Sitzungsdialog"', '"session dialog"')
    .replace('"zeigt den Ordner %s"', '"shows the folder %s"')
    .replace('"liest $0 und %s"', '"reads $0 and %s"')
    .replace('"nur lokal"', '"local only"')
    .replace('`mit ${name} im Titel`', '`with ${name} in the title`');
  assert.equal(status('a.test.ts', TEST_FILE, after), 'ok');
  assert.equal(status('a.ts', TEST_FILE, after), 'code', 'not in a file that is no test');
  assert.equal(status('a.test.ts', TEST_FILE, TEST_FILE.replace('"zeigt den Ordner %s"', '"zeigt den Ordner"')), 'code');
  assert.equal(status('a.test.ts', TEST_FILE, TEST_FILE.replace('[["a", 1]]', '[["b", 1]]')), 'code', 'the table is code');
  assert.equal(status('a.test.ts', TEST_FILE, TEST_FILE.replace('process.env.CI', 'process.env.X')), 'code');
  assert.equal(status('a.test.ts', TEST_FILE, TEST_FILE.replace('${name}', '${other}')), 'code');
  assert.equal(status('a.test.ts', TEST_FILE, TEST_FILE.replace('expect("bleibt")', 'expect("geht")')), 'code', 'assertions are code');
  assert.equal(status('a.test.ts', TEST_FILE, TEST_FILE.replace('  test.skipIf(process.env.CI)("nur lokal", () => {});\n', '')), 'code');
});

test('a string that is a condition or a table, not a title, stays code', () => {
  const file = 'it.runIf("ja")("Titel", () => {});\nit.for("ab")("Titel %s", (x) => {});\n';
  assert.equal(status('a.test.ts', file, file.replace('"ja"', '"nein"')), 'code');
  assert.equal(status('a.test.ts', file, file.replace('"ab"', '"ac"')), 'code');
  assert.equal(status('a.test.ts', file, file.replace('"Titel"', '"title"').replace('"Titel %s"', '"title %s"')), 'ok');
});

const MJS = `#!/usr/bin/env node
// @ts-check
/**
 * Liest die Liste.
 * @param {string[]} items Eintraege
 * @param {{ strict?: boolean }} [options] Optionen
 * @returns {number} Anzahl
 */
export function count(items, options) { return items.length; }
`;

test('checked JavaScript: JSDoc prose may change, tags, types and names may not', () => {
  assert.equal(status('a.mjs', MJS, MJS.replace('Liest die Liste.', 'Reads the list.').replace('Eintraege', 'entries').replace('Optionen', 'options')), 'ok');
  assert.equal(status('a.mjs', MJS, MJS.replace('{string[]}', '{unknown[]}')), 'code');
  assert.equal(status('a.mjs', MJS, MJS.replace('[options]', 'options')), 'code');
  assert.equal(status('a.mjs', MJS, MJS.replace(' * @returns {number} Anzahl\n', '')), 'code');
  assert.equal(status('a.mjs', MJS, MJS.replace('#!/usr/bin/env node', '#!/usr/bin/node')), 'code');
});

test('JSDoc tags keep nested braces', () => {
  assert.deepEqual(jsDocTags('/** @param {{ a: { b: string } }} x Text @returns {void} */'), ['@param{{ a: { b: string } }} x', '@returns{void}']);
});

// ---------------------------------------------------------------------------
// CSS, HTML and the rest
// ---------------------------------------------------------------------------

const CSS = `/* Kopf */
.a > .b, .c { content: "/* kein Kommentar */"; color: red; } /* hinten */
.d:hover { margin: 0 auto }
`;

test('CSS: comments only, and code changes caught', () => {
  assert.equal(status('a.css', CSS, CSS.replace('/* Kopf */\n', '').replace(' /* hinten */', ' /* back */')), 'ok');
  assert.equal(status('a.css', CSS, CSS.replace('kein Kommentar', 'no comment')), 'code');
  assert.equal(status('a.css', CSS, CSS.replace('.d:hover', '.d :hover')), 'code');
  assert.equal(status('a.css', CSS, CSS.replace('0 auto', '0  auto')), 'ok');
});

test('HTML: comments only, and code changes caught', () => {
  const html = '<!-- Kopf -->\n<div id="a">Text</div>\n';
  assert.equal(status('a.html', html, html.replace('Kopf', 'head')), 'ok');
  assert.equal(status('a.html', html, html.replace('Text', 'text')), 'code');
});

test('files the check cannot read, and added or removed files, fail closed', () => {
  assert.equal(status('a.json', '{}', '{ }'), 'error');
  assert.equal(status('.github/workflows/ci.yml', '# a\n', '# b\n'), 'error');
  assert.equal(compareFile('.github/workflows/ci.yml', '# a\n', '# b\n', { manual: new Set(['.github/workflows/ci.yml']) }).status, 'manual');
  assert.equal(compareFile('a.rs', undefined, 'fn a() {}').status, 'error');
  assert.equal(compareFile('a.rs', 'fn a() {}', undefined).status, 'error');
  assert.equal(status('vendor/russh/src/lib.rs', '// a\n', '// b\n'), 'error');
  assert.equal(status('README.md', 'a', 'b'), 'prose');
});

test('the comments of a file are found in every language', () => {
  assert.deepEqual(commentsOf('a.rs', 'let a = "//"; // eins\n/* zwei /* drei */ */'), ['// eins', '/* zwei /* drei */ */']);
  assert.deepEqual(commentsOf('a.ts', 'const a = "//"; // eins\n/** zwei */ f();'), ['// eins', '/** zwei */']);
  assert.deepEqual(commentsOf('a.css', 'a { b: "/*" } /* eins */'), ['/* eins */']);
  assert.equal(kindOf('src/views/a.ts'), 'ts');
});

// ---------------------------------------------------------------------------
// The readers for the language check only
// ---------------------------------------------------------------------------

test('YAML and shell: a # after white space, not inside a word, a quote or a here-document', () => {
  const yaml = [
    'name: CI # one',
    '# two',
    'run: |',
    '  version="${tag#v}" # "three"',
    `  echo '# no' "# no" https://example.org/#no`,
    "  node -e ' # an open quote: no comment",
    "  cat > x <<'EOF'",
    '  # inside a here-document',
    '  EOF',
    '  grep -q x <<< "$a" # four',
  ].join('\n');
  assert.deepEqual(commentsOf('.github/workflows/ci.yml', yaml), ['# one', '# two', '# "three"', '# four']);
  assert.deepEqual(commentsOf('a.sh', '#!/bin/sh\n# one\necho a#b \\# # two\n'), ['# one', '# two']);
});

test('TOML: # outside basic, literal and multi-line strings', () => {
  const toml = 'a = "x # no" # one\nb = \'C:\\\' # two\nc = """\n# no\n"""\n# three\n';
  assert.deepEqual(commentsOf('Cargo.toml', toml), ['# one', '# two', '# three']);
});

test('Python: # outside strings and docstrings, which are not read', () => {
  const py = '#!/usr/bin/env python3\n"""Doc # no."""\nx = "a # no"  # one\ny = \'it\\\'s # no\'\nz = """\n# no\n"""  # two\n';
  assert.deepEqual(commentsOf('scripts/a.py', py), ['# one', '# two']);
});

test('PowerShell: line and block comments, not in strings, here-strings or words', () => {
  const ps = "<#\n.SYNOPSIS\nOne.\n#>\n$a = 'it''s # no' # two\n$b = \"say `\" # no\"; Write-Host a#b\n$c = @'\n# no\n'@\n";
  for (const text of [ps, ps.replaceAll('\n', '\r\n')]) {
    assert.deepEqual(commentsOf('scripts/a.ps1', text), ['<#\n.SYNOPSIS\nOne.\n#>', '# two']);
  }
});

test('Kotlin, Gradle and JSON with comments: // and /* */ outside strings', () => {
  const kt = 'val url = "https://x" // one\nval re = Regex("""a//b""")\nval c = \'"\'\n/* two /* nested */ still */\ninclude("**/*.pro")\n';
  assert.deepEqual(commentsOf('app/build.gradle.kts', kt), ['// one', '/* two /* nested */ still */']);
  assert.deepEqual(commentsOf('settings.gradle', "apply from: 'a//b' // one\n/* two */\n"), ['// one', '/* two */']);
  assert.deepEqual(commentsOf('tsconfig.node.json', '{\n  // one\n  "a": "b/*c" /* two */\n}\n'), ['// one', '/* two */']);
  assert.throws(() => commentsOf('a.kt', '/* open /* nested */'), /unterminated/);
});

test('XML and SVG: <!-- --> outside CDATA sections', () => {
  const xml = '<a>\n  <!-- one\n       two -->\n  <![CDATA[ <!-- no --> ]]>\n</a>\n';
  assert.deepEqual(commentsOf('res/values/a.xml', xml), ['<!-- one\n       two -->']);
  assert.deepEqual(commentsOf('icons/a.svg', '<svg><!-- one --></svg>'), ['<!-- one -->']);
});

test('properties, git and EditorConfig files: whole-line comments only', () => {
  assert.deepEqual(commentsOf('gradle.properties', '# one\n! two\nkey=value # no\nlong=a\\\n  # continued, no\n'), ['# one', '! two']);
  assert.deepEqual(commentsOf('.gitignore', '# one\n*.log # no\n'), ['# one']);
  assert.deepEqual(commentsOf('src/.gitattributes', '  # one\n*.sh text eol=lf\n'), ['# one']);
  assert.deepEqual(commentsOf('.editorconfig', '# one\n; two\n[*]\n'), ['# one', '; two']);
});

test('ProGuard: a # after white space, also after a rule, not inside quotes', () => {
  const pro = "# one\n-keep class a.B # two\n-injars 'in # no.jar'\n-keep class a.C { *; }\t# three\n";
  assert.deepEqual(commentsOf('app/proguard-rules.pro', pro), ['# one', '# two', '# three']);
});

test('PowerShell: a # after = or , starts a comment', () => {
  assert.deepEqual(commentsOf('a.ps1', '$b=#one\n$c = 1,#two\n$d = a#b\n'), ['#one', '#two']);
});

test('a construct without its end fails instead of hiding the rest of the file', () => {
  // A shift inside (( )) is no here-document, so the comment after it is read.
  assert.deepEqual(commentsOf('ci.yml', 'run: |\n  echo $(( 1 << n ))\n  # still read\n'), ['# still read']);
  assert.throws(() => commentsOf('ci.yml', 'run: |\n  cat <<EOF\n  # lost\n'), /unterminated here-document EOF/);
  // The inner " closes the string for this reader, and the ' after it opens
  // a quote that never closes.
  const ps = "Write-Host \"$($x -join '\"')\" # one\n# two\n$y = 1\n# three\n";
  assert.throws(() => commentsOf('a.ps1', ps), /unterminated '/);
  assert.throws(() => commentsOf('a.py', 'x = """\n# lost\n'), /unterminated """/);
  assert.throws(() => commentsOf('a.kts', 'val x = """\n// lost\n'), /unterminated """/);
});

test('the style of HTML and SVG is read as CSS, Android resource styles are not', () => {
  const html = '<!-- one --><style>a { b: "/*" } /* two */</style><!-- <style>/* no */</style> -->';
  assert.deepEqual(commentsOf('a.html', html), ['<!-- one -->', '<!-- <style>/* no */</style> -->', '/* two */']);
  const svg = '<svg><style><![CDATA[ a { fill: red } /* one */ ]]></style><!-- two --></svg>';
  assert.deepEqual(commentsOf('icons/a.svg', svg), ['<!-- two -->', '/* one */']);
  assert.deepEqual(commentsOf('res/values/themes.xml', '<style name="T"><item name="a">/* no */</item></style>'), []);
  assert.throws(() => commentsOf('a.html', '<style>/* open</style>'), /unterminated comment/);
  assert.throws(() => commentsOf('icons/a.svg', '<svg><style>/* lost */</svg>'), /unterminated <style>/);
  assert.deepEqual(commentsOf('a.html', '<style-x>/* no */</style-x><!-- one -->'), ['<!-- one -->']);
  assert.deepEqual(commentsOf('a.svg', '<sty<style>/* one */</style>le>'), ['/* one */']);
  assert.deepEqual(commentsOf('a.xml', '<!<!-- one -->-- two'), ['<!-- one -->']);
});

test('a file without a comment reader is named as such', () => {
  assert.equal(hasCommentReader('package.json'), false);
  assert.equal(hasCommentReader('tsconfig.json'), true);
  assert.equal(hasCommentReader('jsconfig.json'), true);
  assert.equal(hasCommentReader('.vscode/extensions.json'), true);
  assert.throws(() => commentsOf('gradlew.bat', '@rem one'), /no comment reader/);
  // The readers make no change of these files checkable.
  assert.equal(status('settings.gradle', '// a\n', '// b\n'), 'error');
  assert.equal(status('a.py', '# a\n', '# b\n'), 'error');
});
