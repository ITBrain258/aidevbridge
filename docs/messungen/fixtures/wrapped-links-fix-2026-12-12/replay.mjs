// Replays a recording in @xterm/headless 6.0.0, finds every run of cells that
// carries an OSC 8 link (as xterm's OscLinkProvider reports it: one row, 1-based,
// end inclusive) and asks the app's linkShowsTarget about it. Then scrolls the
// rows into the scrollback and asks again.
// Usage: node replay.mjs <file.bin> <rows> <terminal-links.ts>
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const require = createRequire(import.meta.url);
const { Terminal } = require(process.env.XTERM_HEADLESS);
const { linkShowsTarget } = await import(pathToFileURL(process.argv[4]).href);
const rows = Number(process.argv[3]);
const term = new Terminal({ cols: 80, rows, scrollback: 5000, allowProposedApi: true });
const bytes = readFileSync(process.argv[2]).toString("latin1").replace(/^W\|[^\n]*\n/, "");
await new Promise((r) => term.write(Buffer.from(bytes, "latin1"), r));
function runs() {
  const core = term._core;
  const lines = core._bufferService.buffer.lines;
  const found = [];
  for (let y = 0; y < lines.length; y++) {
    const line = lines.get(y);
    let last;
    for (let x = 0; x < line.length; x++) {
      const cell = { content: 0, fg: 0, bg: 0, extended: undefined, combinedData: "" };
      line.loadCell(x, cell);
      const id = (cell.bg & 0x10000000) && cell.extended ? cell.extended.urlId : 0;
      if (id && last && last.id === id && last.end === x - 1) last.end = x;
      else if (id) found.push((last = { y, id, start: x, end: x }));
      else last = undefined;
    }
  }
  return found.map((r) => ({ ...r, uri: core._oscLinkService.getLinkData(r.id)?.uri }));
}
function check(label) {
  const all = runs();
  let ok = 0;
  for (const r of all) {
    const range = { start: { x: r.start + 1, y: r.y + 1 }, end: { x: r.end + 1, y: r.y + 1 } };
    const shows = linkShowsTarget(term.buffer.active, r.uri, range);
    if (shows) ok++;
    console.log(`${label} row ${r.y + 1} cols ${r.start + 1}..${r.end + 1} len ${r.end - r.start + 1} -> ${shows}`);
  }
  console.log(`${label}: ${ok}/${all.length} pieces open at once; baseY ${term.buffer.active.baseY}`);
}
check("screen");
await new Promise((r) => term.write("\r\n".repeat(rows + 10), r));
check("scrollback");
