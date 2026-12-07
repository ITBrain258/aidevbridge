// @vitest-environment node

// Comments in the production code say what holds and why (CONTRIBUTING.md,
// "Comments"). This test keeps umlauts out of them, and references to private
// work steps that a reader of the repository cannot look up anywhere:
// numbered tasks, fix rounds, expert reports, and the numbered findings of
// the assessment (the assessment is not in the repository; the MVP spec names
// the topics itself). Public references stay allowed. The bare German word
// for a finding is not flagged: it also names a result of the host check
// (`run_preflight`). The TypeScript and CSS files under `src/` are checked;
// test files are left out.

// `node:fs`, `node:path` and `process` come from Node, and the type check of
// `src/` (tsconfig.json) loads no Node types: the same pattern as in
// `terminal.test.ts`.
// @ts-expect-error 'node:fs' is a Node module without types here, see the comment above
import { readdirSync, readFileSync } from "node:fs";
// @ts-expect-error 'node:path' is a Node module without types here, see the comment above
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const UMLAUT = /[äöüÄÖÜß]/;
const HISTORY_MARKER =
  /Shell-Task|\bTask \d+|Fix-?[Rr]unde|Gutachten|Paket \d+|Review-Befund|Aufgaben? \d+|Aufgabentext|Review[- ]Runde|Gesamtreview|Abschlussreview|Nachtrag [A-C]\b|Befund \d+ der Bewertung/;

/** All comments of a source file, also those after code on the same line.
 * Through the parser instead of line patterns, so that `//` in a string or a
 * regular expression does not count as a comment. */
function comments(fileName: string, text: string): Array<{ line: number; text: string }> {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const seen = new Set<number>();
  const found: Array<{ line: number; text: string }> = [];
  const collect = (ranges: ts.CommentRange[] | undefined): void => {
    for (const range of ranges ?? []) {
      if (seen.has(range.pos)) continue;
      seen.add(range.pos);
      found.push({
        line: source.getLineAndCharacterOfPosition(range.pos).line + 1,
        text: text.slice(range.pos, range.end),
      });
    }
  };
  const visit = (node: ts.Node): void => {
    collect(ts.getLeadingCommentRanges(text, node.getFullStart()));
    collect(ts.getTrailingCommentRanges(text, node.getEnd()));
    for (const child of node.getChildren(source)) visit(child);
  };
  visit(source);
  return found.sort((a, b) => a.line - b.line);
}

/** The comments of a CSS file with their line. CSS has only block comments,
 * and the file has no strings that contain their delimiters, so a pattern is
 * enough. */
function cssComments(text: string): Array<{ line: number; text: string }> {
  return Array.from(text.matchAll(/\/\*[\s\S]*?\*\//g), (match) => ({
    line: text.slice(0, match.index).split("\n").length,
    text: match[0],
  }));
}

/** What is wrong with a comment, with the line inside the comment (0 for
 * the first). */
function problems(comment: string): Array<{ offset: number; text: string }> {
  return comment.split("\n").flatMap((line, offset) => {
    const found: Array<{ offset: number; text: string }> = [];
    const umlaut = UMLAUT.exec(line);
    if (umlaut) found.push({ offset, text: `Umlaut "${umlaut[0]}"` });
    const marker = HISTORY_MARKER.exec(line);
    if (marker) found.push({ offset, text: `Marker "${marker[0]}"` });
    return found;
  });
}

/** The production sources under `src/`, relative to `cwd` as in
 * `terminal.test.ts`; `vitest run` runs from the project root. */
function productionSources(): Array<{ file: string; text: string }> {
  // @ts-expect-error 'process' is a Node global without types here, see the comment above
  const root: string = path.resolve(process.cwd(), "src");
  return (readdirSync(root, { recursive: true }) as string[])
    .filter((file) => (file.endsWith(".ts") && !file.endsWith(".test.ts")) || file.endsWith(".css"))
    .sort()
    .map((file) => ({ file, text: readFileSync(path.join(root, file), "utf-8") as string }));
}

describe("comment hygiene of the production sources", () => {
  it.each([
    ["// Shell-Task 11: Umbau", 'Marker "Shell-Task"'],
    ["/** Task 16, Punkt B */", 'Marker "Task 16"'],
    ["// Fix-Runde 1, Befund 2", 'Marker "Fix-Runde"'],
    ["// (Fixrunde 3)", 'Marker "Fixrunde"'],
    ["// Gutachten zu diesem Schritt", 'Marker "Gutachten"'],
    ["// Zusage aus Paket 1", 'Marker "Paket 1"'],
    [" * Review-Befund M-1", 'Marker "Review-Befund"'],
    ["/* von #app (Aufgabe 19) */", 'Marker "Aufgabe 19"'],
    ["/* die Aufgaben 11 bis 13 */", 'Marker "Aufgaben 11"'],
    ['/* (Aufgabentext: "x") */', 'Marker "Aufgabentext"'],
    ["/* Review Runde 1, Befund 2 */", 'Marker "Review Runde"'],
    ["// Gesamtreview M0", 'Marker "Gesamtreview"'],
    ["// Abschlussreview, Important 1", 'Marker "Abschlussreview"'],
    ["/* Nachtrag B, Punkt 3 */", 'Marker "Nachtrag B"'],
    ["// MVP-Spec M0.1, Befund 9 der Bewertung 2026-09-04", 'Marker "Befund 9 der Bewertung"'],
    ["// ein bloßes String(error)", 'Umlaut "ß"'],
    ["// Schnellöffnen", 'Umlaut "ö"'],
  ])("flags %s", (comment, expected) => {
    expect(problems(comment).map((problem) => problem.text)).toEqual([expected]);
  });

  it.each([
    "// MVP-Spec M0.1 (Banner bei Kanalende)",
    "// ein blockierender Befund der Vorabpruefung",
    "// Spec 2026-10-19 §8.4, Nachtrag vom 24.10.",
    "// Waechter-Task der Pumpe",
  ])("lets %s pass", (comment) => {
    expect(problems(comment)).toEqual([]);
  });

  it("reports the line inside a comment of several lines", () => {
    expect(problems("/** Kopf\n * Paket 2 */")).toEqual([{ offset: 1, text: 'Marker "Paket 2"' }]);
  });

  it("finds the comments of a CSS file with their line", () => {
    const text = ".a { color: red; } /* Task 1 */\n.b {\n  /* zwei\n     Zeilen */\n}\n";
    expect(cssComments(text)).toEqual([
      { line: 1, text: "/* Task 1 */" },
      { line: 3, text: "/* zwei\n     Zeilen */" },
    ]);
  });

  it("finds comments after code, but not in strings", () => {
    const text = 'const a = "// Task 1"; // Schnellöffnen\nconst b = /\\/\\/ Paket 2/;\n';
    expect(comments("probe.ts", text)).toEqual([{ line: 1, text: "// Schnellöffnen" }]);
  });

  const sources = productionSources();

  it("finds the production sources", () => {
    expect(sources.map((source) => source.file)).toContain("main.ts");
    expect(sources.map((source) => source.file)).toContain("styles.css");
    expect(sources.some((source) => source.file.endsWith(".test.ts"))).toBe(false);
  });

  it.each(sources)("$file", ({ file, text }) => {
    const all = file.endsWith(".css") ? cssComments(text) : comments(file, text);
    const found = all.flatMap((comment) =>
      problems(comment.text).map((problem) => `${file}:${comment.line + problem.offset}: ${problem.text}`),
    );
    expect(found).toEqual([]);
  });
});
