// Does the visible text of an OSC 8 link show its target? With OSC 8 the text
// is free, and an attacker can shape terminal output (spec 2026-07-25 §8.3):
// "docs" can point to a foreign page. `terminal.ts` opens a link at once only
// when this says yes, and asks first otherwise.
//
// An agent that breaks a long URL into rows itself (Claude Code at the right
// edge, `messung-2026-12-12-umbrochene-links.md`) gives every piece the full
// target, but xterm reports only the hovered row as the link. So the rows
// around it are read as text: they have to spell the target exactly.

/** The part of xterm's `buffer.active` read here: `getLine(y)` is 0-based,
 * `translateToString` counts columns. `getLine` does not check its bounds: a
 * row outside `0 ..< length` can be another row of the ring, such as the
 * bottom row of the alternate screen for `-1`. */
export interface LinkBuffer {
  readonly length: number;
  getLine(y: number):
    | { translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string }
    | undefined;
}

/** The range xterm reports for an OSC 8 link: 1-based, the end inclusive. */
export interface LinkRange {
  start: { x: number; y: number };
  end: { x: number; y: number };
}

/** `open_link` refuses longer addresses (`MAX_LINK_CHARS` in `commands.rs`).
 * The bound also keeps the search over the rows short. */
const MAX_LINK_CHARS = 2048;

/** Rows read for one link at most. A link of `MAX_LINK_CHARS` needs about 70
 * rows at 30 columns; a screen made of many places where the piece fits gives
 * up and asks first, instead of holding up the click. */
const MAX_ROW_READS = 1024;

/** What may stand right before a link's first character on its row, or
 * right after its last one: a space, a bracket or a quote, and after it also
 * punctuation that ends there. Anything else would make the row read as a
 * different address. */
const OPENS_LINK = /[\s([{<"'`]$/u;
const CLOSES_LINK = /^(?:[\s)\]}>"'`]|[.,;:!?](?:[\s)\]}>"'`]|$))/u;

/** Does the visible text show exactly `target`? Either the range alone shows
 * it (`rangeShowsTarget`), or the link runs over several rows
 * (`spelledOverRows`). */
export function linkShowsTarget(buffer: LinkBuffer, target: string, range: LinkRange): boolean {
  return rangeShowsTarget(buffer, target, range) || spelledOverRows(buffer, target, range);
}

/** Does the range alone show the address, in any spelling `new URL` treats
 * as the same (host case, an added slash)? */
export function rangeShowsTarget(buffer: LinkBuffer, target: string, range: LinkRange): boolean {
  return sameAddress(visibleLinkText(buffer, range), target);
}

/** The visible text in the range, trimmed. The loop also joins a range over
 * several rows, though xterm 6 reports one row per link. */
function visibleLinkText(buffer: LinkBuffer, range: LinkRange): string {
  let visible = "";
  for (let y = range.start.y; y <= range.end.y; y++) {
    const line = buffer.getLine(y - 1);
    if (!line) return "";
    const start = y === range.start.y ? range.start.x - 1 : 0;
    const end = y === range.end.y ? range.end.x : undefined;
    visible += line.translateToString(true, start, end);
  }
  return visible.trim();
}

function sameAddress(visible: string, target: string): boolean {
  try {
    return new URL(visible).href === new URL(target).href;
  } catch {
    return false;
  }
}

/**
 * The hovered piece and the rows above and below it spell `target` exactly,
 * character by character. The rules:
 * - **Above:** a row whose text ends with the rest of the start is the first
 *   row; before the link it holds nothing, or text that ends in a space, a
 *   bracket or a quote (`OPENS_LINK`). A row in between is the link from its
 *   first character to its last.
 * - **Below:** a row whose text, after its indentation, starts with the rest
 *   of the end is the last row; after the link it holds nothing, or text that
 *   starts with a space, a bracket, a quote or punctuation (`CLOSES_LINK`). A
 *   row in between is again all link.
 * - **Only rows of the buffer** count (`LinkBuffer.length`), and at most
 *   `MAX_ROW_READS` of them.
 * - **The hovered row:** if the link goes on above, nothing but spaces stands
 *   before the piece; if it goes on below, nothing stands after it.
 * - **The first row** shows the target's origin: scheme, host and port.
 *   `https://bank.example` above `.evil.example/` shows a different host than
 *   the one opened.
 * - **No later row** holds `:/` or `:\`. xterm underlines only the hovered
 *   row, so a row that reads like an address of its own must not stand for
 *   another one.
 */
function spelledOverRows(buffer: LinkBuffer, target: string, range: LinkRange): boolean {
  if (target.length > MAX_LINK_CHARS || range.start.y !== range.end.y) return false;
  const y = range.start.y - 1;
  const line = buffer.getLine(y);
  if (!line) return false;
  const piece = line.translateToString(true, range.start.x - 1, range.end.x);
  if (!piece || /\s/.test(piece)) return false;
  const before = line.translateToString(true, 0, range.start.x - 1).trim();
  const after = line.translateToString(true, range.end.x).trim();
  const read = rowReader(buffer);
  for (let at = target.indexOf(piece); at >= 0; at = target.indexOf(piece, at + 1)) {
    const head = target.slice(0, at);
    const tail = target.slice(at + piece.length);
    if (!head && !tail) return false;
    if ((head && before) || (tail && after)) continue;
    const above = head ? rowsAbove(read, y, head) : [];
    const below = tail ? rowsBelow(read, y, tail) : [];
    if (!above || !below) continue;
    const pieces = [...above, piece, ...below];
    if (sameOrigin(pieces[0], target) && pieces.slice(1).every((p) => !/:[/\\]/.test(p))) return true;
  }
  return false;
}

/** Reads a row's text, trimmed on the right: `undefined` outside the buffer
 * and once `MAX_ROW_READS` rows have been read. */
function rowReader(buffer: LinkBuffer): (row: number) => string | undefined {
  let reads = 0;
  return (row) => {
    if (row < 0 || row >= buffer.length || ++reads > MAX_ROW_READS) return undefined;
    return buffer.getLine(row)?.translateToString(true);
  };
}

/** The pieces above row `y` that spell `head`, top first, or `undefined`. */
function rowsAbove(read: (row: number) => string | undefined, y: number, head: string): string[] | undefined {
  const pieces: string[] = [];
  let rest = head;
  for (let row = y - 1; rest; row--) {
    const text = read(row);
    if (text === undefined) return undefined;
    if (text.endsWith(rest)) {
      const lead = text.slice(0, text.length - rest.length);
      if (lead && !OPENS_LINK.test(lead)) return undefined;
      pieces.unshift(rest);
      return pieces;
    }
    const whole = text.trimStart();
    if (!whole || !rest.endsWith(whole)) return undefined;
    pieces.unshift(whole);
    rest = rest.slice(0, rest.length - whole.length);
  }
  return pieces;
}

/** The pieces below row `y` that spell `tail`, top first, or `undefined`. */
function rowsBelow(read: (row: number) => string | undefined, y: number, tail: string): string[] | undefined {
  const pieces: string[] = [];
  let rest = tail;
  for (let row = y + 1; rest; row++) {
    const text = read(row)?.trimStart();
    if (text === undefined) return undefined;
    if (text.startsWith(rest)) {
      const trail = text.slice(rest.length);
      if (trail && !CLOSES_LINK.test(trail)) return undefined;
      pieces.push(rest);
      return pieces;
    }
    if (!text || !rest.startsWith(text)) return undefined;
    pieces.push(text);
    rest = rest.slice(text.length);
  }
  return pieces;
}

function sameOrigin(first: string, target: string): boolean {
  try {
    const origin = new URL(target).origin;
    return origin !== "null" && new URL(first).origin === origin;
  } catch {
    return false;
  }
}
