// Feed recorded tmux client bytes into a headless xterm 6.0.0, print which
// rows carry text and `isWrapped`, and ask the real WebLinks addon 0.12.0
// what link it finds on each row that holds "https".
// Usage: node analyze.mjs <file.bin> <cols> <rows> [<file.bin> ...]
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
// `XTERM_HEADLESS` names where @xterm/headless 6.0.0 is installed.
const { Terminal } = require(process.env.XTERM_HEADLESS ?? "@xterm/headless");
// The app's own addon, from the repository's node_modules.
const addonUrl = new URL("../../../../node_modules/@xterm/addon-web-links/lib/addon-web-links.mjs", import.meta.url);
const { WebLinksAddon } = await import(addonUrl.href);

async function analyze(file, cols, rows, historyFirst) {
  const term = new Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
  let provider;
  const fake = { registerLinkProvider: (p) => { provider = p; return { dispose() {} }; }, buffer: term.buffer };
  const addon = new WebLinksAddon(() => {});
  addon.activate(fake);
  if (historyFirst) await new Promise((r) => term.write(historyFirst, r));
  await new Promise((r) => term.write(readFileSync(file), r));
  const buf = term.buffer.active;
  console.log(`\n=== ${file} (${cols}x${rows}), buffer length ${buf.length}`);
  for (let y = 0; y < buf.length; y++) {
    const line = buf.getLine(y);
    const text = line.translateToString(true);
    if (!text.includes("http") && !text.includes("abcdefghij") && !line.isWrapped) continue;
    console.log(`${String(y + 1).padStart(3)} wrapped=${line.isWrapped ? 1 : 0} len=${text.length} |${text}|`);
    if (text.includes("http")) {
      const links = await new Promise((r) => provider.provideLinks(y + 1, r));
      for (const l of links ?? []) {
        console.log(`      link ${l.range.start.y}:${l.range.start.x}..${l.range.end.y}:${l.range.end.x} len=${l.text.length} ${l.text}`);
      }
    }
  }
}

const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 3) {
  await analyze(args[i], Number(args[i + 1]), Number(args[i + 2]));
}
