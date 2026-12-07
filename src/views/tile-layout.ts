// The placement of the tiles (spec 2026-10-19 §4.2, §4.4): pure functions
// without the DOM, testable with plain numbers -- jsdom measures no sizes.
// `grid.ts` measures the area each time it lays out the tiles and places the
// rectangles absolutely.

/** The gap between two tiles, 8 px (spec 2026-10-19 §4.2). */
export const TILE_GAP = 8;
/** The minimum size of a tile when a split is dragged (a provisional value,
 * spec 2026-10-19 §4.4). */
export const MIN_TILE_WIDTH = 200;
export const MIN_TILE_HEIGHT = 120;

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A split between two tiles of a row (`col`) or between two rows (`row`).
 * `index` is the boundary between share `index - 1` and share `index`; for
 * `col`, `row` names the row, for `row` it is `null`. */
export interface Split {
  kind: "col" | "row";
  row: number | null;
  index: number;
  rect: Rect;
}

/** Shares set by the user; `null` means evenly spread. They apply only
 * while the number of tiles stays the same (spec 2026-10-19 §4.4); `grid.ts`
 * resets them when it changes. */
export interface TileFractions {
  rows: number[] | null;
  cols: Array<number[] | null>;
}

export const EQUAL_FRACTIONS: TileFractions = Object.freeze({ rows: null, cols: [] }) as TileFractions;

/** Tiles per row: 1-2 tiles make one row, 3-6 two, 7-9 three; if the number
 * does not divide evenly, the upper rows get one more (3 = 2 + 1,
 * 7 = 3 + 2 + 2). */
export function rowCounts(count: number): number[] {
  if (count <= 0) return [];
  const rows = count <= 2 ? 1 : count <= 6 ? 2 : 3;
  const base = Math.floor(count / rows);
  const extra = count % rows;
  return Array.from({ length: rows }, (_, row) => base + (row < extra ? 1 : 0));
}

/** The length available to `parts` parts, without the gaps between them. */
export function spaceFor(total: number, parts: number): number {
  return Math.max(0, total - TILE_GAP * Math.max(0, parts - 1));
}

/** Equal shares for `parts` parts. */
export function equalShares(parts: number): number[] {
  return Array.from({ length: parts }, () => 1 / parts);
}

function sharesFor(fractions: readonly number[] | null | undefined, parts: number): readonly number[] {
  return fractions && fractions.length === parts ? fractions : equalShares(parts);
}

/** Start and size of each part in whole pixels: the edges are rounded, not
 * the sizes -- so parts and gaps add up to exactly `total`. */
function spans(total: number, shares: readonly number[]): Array<{ start: number; size: number }> {
  const space = spaceFor(total, shares.length);
  const out: Array<{ start: number; size: number }> = [];
  let position = 0;
  for (const share of shares) {
    const start = Math.round(position);
    const end = Math.round(position + share * space);
    out.push({ start, size: Math.max(0, end - start) });
    position += share * space + TILE_GAP;
  }
  return out;
}

/** A rectangle per position (rows from the top, left to right within a row)
 * and the splits between them, all relative to the grid area. */
export function layoutTiles(
  count: number,
  width: number,
  height: number,
  fractions: TileFractions = EQUAL_FRACTIONS,
): { rects: Rect[]; splits: Split[] } {
  const counts = rowCounts(count);
  const rects: Rect[] = [];
  const splits: Split[] = [];
  const rowSpans = spans(height, sharesFor(fractions.rows, counts.length));
  counts.forEach((tilesInRow, row) => {
    const { start: y, size: rowHeight } = rowSpans[row];
    if (row > 0) {
      const above = rowSpans[row - 1];
      const top = above.start + above.size;
      splits.push({ kind: "row", row: null, index: row, rect: { x: 0, y: top, width, height: y - top } });
    }
    const colSpans = spans(width, sharesFor(fractions.cols[row], tilesInRow));
    colSpans.forEach(({ start: x, size: tileWidth }, col) => {
      if (col > 0) {
        const left = colSpans[col - 1];
        const edge = left.start + left.size;
        splits.push({ kind: "col", row, index: col, rect: { x: edge, y, width: x - edge, height: rowHeight } });
      }
      rects.push({ x, y, width: tileWidth, height: rowHeight });
    });
  });
  // The splits in a fixed order: first the splits within each row, then the
  // splits between rows -- the order the tests expect and the order of the
  // split elements in the DOM.
  splits.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "col" ? -1 : 1));
  return { rects, splits };
}

/** Moves the boundary `index` (between share `index - 1` and share `index`)
 * by `deltaPx`. Both sides keep at least `minPx` as long as the two together
 * have room for it; the other shares stay untouched. */
export function moveBoundary(
  shares: readonly number[],
  index: number,
  deltaPx: number,
  spacePx: number,
  minPx: number,
): number[] {
  const next = [...shares];
  if (spacePx <= 0 || index <= 0 || index >= shares.length) return next;
  const pair = shares[index - 1] + shares[index];
  const min = Math.min(minPx / spacePx, pair / 2);
  const before = Math.max(min, Math.min(pair - min, shares[index - 1] + deltaPx / spacePx));
  next[index - 1] = Math.round(before * 1e9) / 1e9;
  next[index] = Math.round((pair - before) * 1e9) / 1e9;
  return next;
}
