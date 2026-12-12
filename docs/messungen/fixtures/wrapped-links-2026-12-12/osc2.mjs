// Runs of cells that carry the same OSC 8 link id, per row (xterm internals,
// for measuring only). Usage: node osc2.mjs <file.bin> <rows>
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// `XTERM_HEADLESS` names where @xterm/headless 6.0.0 is installed.
const { Terminal } = require(process.env.XTERM_HEADLESS ?? "@xterm/headless");
const term = new Terminal({ cols: 80, rows: Number(process.argv[3] ?? 24), allowProposedApi: true });
await new Promise((r) => term.write(readFileSync(process.argv[2]), r));
const core = term._core;
const lines = core._bufferService.buffer.lines;
for (let y = 0; y < lines.length; y++) {
  const line = lines.get(y);
  const runs = [];
  for (let x = 0; x < line.length; x++) {
    const cell = { content: 0, fg: 0, bg: 0, extended: undefined, combinedData: "" };
    line.loadCell(x, cell);
    const id = (cell.bg & 0x10000000) && cell.extended ? cell.extended.urlId : 0;
    const last = runs[runs.length - 1];
    if (id && last && last.id === id && last.end === x - 1) last.end = x;
    else if (id) runs.push({ id, start: x, end: x });
  }
  for (const r of runs) {
    const uri = core._oscLinkService.getLinkData(r.id)?.uri ?? "?";
    console.log(`row ${y + 1} id ${r.id} cols ${r.start + 1}..${r.end + 1} |${line.translateToString(false, r.start, r.end + 1)}| -> ...${uri.slice(-30)} (${uri.length})`);
  }
}
