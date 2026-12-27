// @vitest-environment node
// Whether an OSC 8 link shows its target, also over several rows. The rows
// follow the shapes measured with Claude Code at 80 columns
// (`messung-2026-12-12-umbrochene-links.md`): the break at the right edge, the
// next row indented, every piece carrying the full target.

import { describe, expect, it } from "vitest";
import { linkShowsTarget, type LinkBuffer, type LinkRange } from "./terminal-links";

/** A buffer of plain rows, one cell per character, as xterm's `getLine`
 * reads them: `translateToString(trimRight, start, end)` in columns. */
function buffer(rows: string[]): LinkBuffer {
  return {
    length: rows.length,
    getLine: (y) => {
      const text = rows[y];
      if (text === undefined) return undefined;
      return {
        translateToString: (trimRight = false, start = 0, end = text.length) => {
          const part = text.slice(start, end);
          return trimRight ? part.trimEnd() : part;
        },
      };
    },
  };
}

/** The range xterm reports for `piece` in row `y` (0-based): 1-based columns,
 * the end inclusive, on that one row. */
function rangeOf(rows: string[], y: number, piece: string): LinkRange {
  const x = rows[y].indexOf(piece);
  if (x < 0) throw new Error(`"${piece}" is not in row ${y}`);
  return { start: { x: x + 1, y: y + 1 }, end: { x: x + piece.length, y: y + 1 } };
}

/** Breaks `url` at column 80 the way Claude Code does: `lead` before the
 * first piece, `indent` before every later one. */
function wrapped(lead: string, url: string, indent: string, after = ""): { rows: string[]; pieces: string[] } {
  const pieces = [url.slice(0, 80 - lead.length)];
  for (let rest = url.slice(pieces[0].length); rest; rest = rest.slice(80 - indent.length)) {
    pieces.push(rest.slice(0, 80 - indent.length));
  }
  const rows = pieces.map((piece, i) => (i === 0 ? lead : indent) + piece);
  rows[rows.length - 1] += after;
  return { rows, pieces };
}

const shows = (rows: string[], target: string, y: number, piece: string) =>
  linkShowsTarget(buffer(rows), target, rangeOf(rows, y, piece));

describe("linkShowsTarget on one row", () => {
  it("counts the same address in another spelling, any other text not", () => {
    expect(shows(["https://EXAMPLE.com"], "https://example.com/", 0, "https://EXAMPLE.com")).toBe(true);
    expect(shows(["Click here"], "https://evil.example/login", 0, "Click here")).toBe(false);
  });
});

describe("linkShowsTarget over several rows", () => {
  const long = `https://example.com/wrap-test/${"abcdefghij".repeat(11)}`;

  it("a link in an answer (140 = 78 + 62): either row opens", () => {
    const { rows, pieces } = wrapped("● ", long, "  ");
    expect(pieces.map((p) => p.length)).toEqual([78, 62]);
    expect(shows(rows, long, 0, pieces[0])).toBe(true);
    expect(shows(rows, long, 1, pieces[1])).toBe(true);
  });

  it("a link over three rows (75 + 75 + 2): the middle row opens too", () => {
    const url = `https://example.com/${"abcdefghij".repeat(13)}kl`;
    const { rows, pieces } = wrapped("  ⎿  ", url, "     ", "  (tool output)");
    expect(pieces.map((p) => p.length)).toEqual([75, 75, 2]);
    for (const [y, piece] of pieces.entries()) expect(shows(rows, url, y, piece)).toBe(true);
  });

  it("a break between the host and the path, in the middle of a sentence", () => {
    const rows = ["  See https://example.com", "  /docs/guide for the details."];
    expect(shows(rows, "https://example.com/docs/guide", 1, "/docs/guide")).toBe(true);
    expect(shows(rows, "https://example.com/docs/guide", 0, "https://example.com")).toBe(true);
  });

  it("a later row in the scrollback above the screen is read the same way", () => {
    const { rows, pieces } = wrapped("● ", long, "  ");
    const scrolled = [...Array.from({ length: 30 }, (_, i) => `line ${i}`), ...rows];
    expect(shows(scrolled, long, 31, pieces[1])).toBe(true);
  });

  it.each([
    ["the next row does not spell the rest", ["● https://example.com/abc", "  dXf"], "https://example.com/abcdef"],
    ["text after the piece on its row", ["https://example.com/abc tail", "def"], "https://example.com/abcdef"],
    ["a row in between with a space in it", ["https://example.com/abc", "  de f", "  gh"], "https://example.com/abcdefgh"],
    ["the link would go on below the buffer", ["● https://example.com/abc"], "https://example.com/abcdef"],
  ])("rows that do not spell the target: %s", (_, rows, target) => {
    expect(shows(rows, target, 0, "https://example.com/abc")).toBe(false);
  });

  it("text before the piece on its row, when the link goes on above", () => {
    const rows = ["https://example.com", "x /path"];
    expect(shows(rows, "https://example.com/path", 1, "/path")).toBe(false);
  });

  // The first row has to show the target's origin: a break inside the
  // authority leaves a different host or port standing on it alone.
  it.each([
    ["https://bank.example", ".evil.example/x"],
    ["https://bank.example", "@evil.example/x"],
    ["https://example.com:80", "80/x"],
    ["https://exam", "ple.com/x"],
  ])("a break inside the authority asks first: %s | %s", (first, second) => {
    const rows = [`● ${first}`, `  ${second}`];
    const target = first + second;
    expect(shows(rows, target, 0, first)).toBe(false);
    expect(shows(rows, target, 1, second)).toBe(false);
  });

  // xterm underlines only the hovered row: a later row that reads like an
  // address of its own must not stand for another one.
  it("a later row that reads like an address of its own asks first", () => {
    const rows = ["● https://evil.example/r/", "  https://bank.example/login"];
    const target = "https://evil.example/r/https://bank.example/login";
    expect(shows(rows, target, 1, "https://bank.example/login")).toBe(false);
    expect(shows(rows, target, 0, "https://evil.example/r/")).toBe(false);
  });

  // A known limit (stand.md point 24): a later row that reads like a host
  // name without a scheme still counts. The first row shows the real host,
  // and the tooltip names the full target (`showOscLinkHint`).
  it("a later row that reads like a host name without a scheme still opens", () => {
    const rows = ["Visit https://evil.example/", "  bank.example/login"];
    expect(shows(rows, "https://evil.example/bank.example/login", 1, "bank.example/login")).toBe(true);
  });

  // Only the hovered row is underlined: the rows around it must not make the
  // link read as a longer or another address.
  it.each([
    ["text glued before the first row", ["https://bank.example/account?next=https://evil.example/", "login"], "https://evil.example/login", 1, "login"],
    ["a letter before the scheme", ["xhttps://evil.example/", "  bank.example/login"], "https://evil.example/bank.example/login", 1, "bank.example/login"],
    ["text glued after the last row", ["● https://example.com/", "  login.evil.example"], "https://example.com/login", 0, "https://example.com/"],
  ])("%s asks first", (_, rows, target, y, piece) => {
    expect(shows(rows, target, y, piece)).toBe(false);
  });

  it("brackets, quotes and closing punctuation around the link still open", () => {
    const target = "https://example.com/docs/guide";
    expect(shows(["see (https://example.com", "  /docs/guide)."], target, 1, "/docs/guide")).toBe(true);
    expect(shows(['"https://example.com', '  /docs/guide", then'], target, 0, "https://example.com")).toBe(true);
    expect(shows(["at https://example.com", "  /docs/guide."], target, 1, "/docs/guide")).toBe(true);
  });

  // xterm's `getLine` reads a ring without bounds: on the alternate screen
  // after a scroll, `-1` is the bottom row.
  it("rows outside the buffer do not count, even if the ring would give them", () => {
    const rows = ["  www.bank.example/login", "middle", "● https://evil.example/"];
    const ring: LinkBuffer = {
      length: rows.length,
      getLine: (y) => buffer(rows).getLine(((y % rows.length) + rows.length) % rows.length),
    };
    const target = "https://evil.example/www.bank.example/login";
    expect(linkShowsTarget(ring, target, rangeOf(rows, 0, "www.bank.example/login"))).toBe(false);
  });

  it("a screen with many places for the piece gives up after a bounded number of rows", () => {
    const rows = Array.from({ length: 3000 }, () => "a");
    let reads = 0;
    const counted: LinkBuffer = {
      length: rows.length,
      getLine: (y) => {
        reads++;
        return buffer(rows).getLine(y);
      },
    };
    const target = `https://x.example/${"a".repeat(2000)}`;
    expect(linkShowsTarget(counted, target, rangeOf(rows, 2999, "a"))).toBe(false);
    expect(reads).toBeLessThan(1100);
  });

  it("an address longer than open_link takes asks first", () => {
    const url = `https://example.com/${"a".repeat(2048)}`;
    const { rows, pieces } = wrapped("", url, "");
    expect(shows(rows, url, 1, pieces[1])).toBe(false);
  });

  it("a piece that occurs twice in the target is tried at each place", () => {
    const rows = ["● https://example.com/ab-", "  ab"];
    expect(shows(rows, "https://example.com/ab-ab", 1, "ab")).toBe(true);
  });
});
