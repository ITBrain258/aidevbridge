// worker-miss.mjs <worker.ps1> -- runs the worker locally through the product's boot line and
// asks twenty times for a program that is not there, after a warm-up: the time of each answer.
import { spawn } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = readFileSync(process.argv[2], 'utf8');
const BOOT = '$e=$input;[void]$e.MoveNext();& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($e.Current)))) $e';
const encoded = Buffer.from(BOOT, 'utf16le').toString('base64');
const root = process.env.SystemRoot;
const dir = mkdtempSync(join(tmpdir(), 'abworker-'));
// A PATH without the PowerShell folder: the registry's machine PATH has it.
const env = { ...process.env, PATH: `${root}\\System32;${dir}`, Path: undefined };
delete env.Path;
const ps = `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
const child = spawn(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { env });
let buffer = '';
const waiting = [];
child.stdout.on('data', (d) => {
  buffer += d.toString('latin1');
  let i;
  while ((i = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, i).replace(/\r$/, '');
    buffer = buffer.slice(i + 1);
    const w = waiting.shift();
    if (w) w(line);
  }
});
child.stderr.on('data', (d) => process.stderr.write(`[stderr] ${d}`));
const nextLine = () => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('no answer in 30 s')), 30000);
  waiting.push((line) => { clearTimeout(t); resolve(line); });
});
let id = 0;
async function call(request) {
  request.id = ++id;
  if (!('ms' in request)) request.ms = 5000;
  const started = performance.now();
  child.stdin.write(Buffer.from(JSON.stringify(request)).toString('base64') + '\n');
  const answer = JSON.parse(Buffer.from(await nextLine(), 'base64').toString('utf8'));
  answer.ms = Math.round(performance.now() - started);
  answer.out = Buffer.from(answer.out, 'base64').toString('utf8');
  answer.err = Buffer.from(answer.err, 'base64').toString('utf8');
  return answer;
}
const show = (label, a) => console.log(`${label}: fault=${a.fault} code=${a.code} ${a.ms} ms out=${JSON.stringify(a.out.slice(0, 80))} err=${JSON.stringify(a.err.slice(0, 80))}`);

try {
  child.stdin.write(Buffer.from(script).toString('base64') + '\n');
  console.log('ready line:', await nextLine());
  show('whoami (warm-up)', await call({ file: 'whoami', args: '' }));
  show('first miss', await call({ file: 'abprobe-missing', args: '' }));
  const times = [];
  for (let i = 0; i < 20; i++) {
    const a = await call({ file: 'abprobe-missing', args: '' });
    if (a.fault !== 'missing') throw new Error(`fault ${a.fault}`);
    times.push(a.ms);
  }
  times.sort((x, y) => x - y);
  console.log(`twenty more misses, ms: least ${times[0]}, middle ${times[10]}, most ${times[19]}`);
  show('whoami (found, for comparison)', await call({ file: 'whoami', args: '' }));
} catch (e) {
  console.log('FAILED:', e.message);
} finally {
  child.stdin.end();
  await new Promise((r) => child.on('exit', r));
  rmSync(dir, { recursive: true, force: true });
  console.log('worker exited with', child.exitCode);
}
