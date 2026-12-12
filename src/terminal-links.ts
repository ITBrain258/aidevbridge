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
 * `translateToString` counts columns. */
export interface LinkBuffer {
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
 *   row. A row in between is the link from its first character to its
 *   last.
 * - **Below:** a row whose text, after its indentation, starts with the rest
 *   of the end is the last row. A row in between is again all link.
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
  for (let at = target.indexOf(piece); at >= 0; at = target.indexOf(piece, at + 1)) {
    const head = target.slice(0, at);
    const tail = target.slice(at + piece.length);
    if (!head && !tail) return false;
    if ((head && before) || (tail && after)) continue;
    const above = head ? rowsAbove(buffer, y, head) : [];
    const below = tail ? rowsBelow(buffer, y, tail) : [];
    if (!above || !below) continue;
    const pieces = [...above, piece, ...below];
    if (sameOrigin(pieces[0], target) && pieces.slice(1).every((p) => !/:[/\\]/.test(p))) return true;
  }
  return false;
}

/** The pieces above row `y` that spell `head`, top first, or `undefined`. */
function rowsAbove(buffer: LinkBuffer, y: number, head: string): string[] | undefined {
  const pieces: string[] = [];
  let rest = head;
  for (let row = y - 1; rest; row--) {
    const text = buffer.getLine(row)?.translateToString(true);
    if (text === undefined) return undefined;
    if (text.endsWith(rest)) {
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
function rowsBelow(buffer: LinkBuffer, y: number, tail: string): string[] | undefined {
  const pieces: string[] = [];
  let rest = tail;
  for (let row = y + 1; rest; row++) {
    const text = buffer.getLine(row)?.translateToString(true).trimStart();
    if (text === undefined) return undefined;
    if (text.startsWith(rest)) {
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
