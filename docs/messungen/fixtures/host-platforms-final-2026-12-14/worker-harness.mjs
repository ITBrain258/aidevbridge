// harness.mjs <worker.ps1> -- runs the worker locally through the product's boot line and
// speaks its line protocol. Shows: a miss, the same program after it appeared in a PATH
// folder, a program that is only on the registry PATH, and the time of each lookup.
import { spawn } from 'node:child_process';
import { readFileSync, mkdtempSync, copyFileSync, rmSync } from 'node:fs';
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
  show('whoami', await call({ file: 'whoami', args: '' }));
  show('abprobe (not there yet)', await call({ file: 'abprobe', args: '' }));
  show('abprobe (again)', await call({ file: 'abprobe', args: '' }));
  copyFileSync(`${root}\\System32\\whoami.exe`, join(dir, 'abprobe.exe'));
  show('abprobe (copied into a PATH folder)', await call({ file: 'abprobe', args: '' }));
  rmSync(join(dir, 'abprobe.exe'));
  show('abprobe (removed again)', await call({ file: 'abprobe', args: '' }));
  show('powershell (registry PATH only)', await call({ file: 'powershell', args: '-NoProfile -NonInteractive -Command exit 7' }));
  show('missing x5', await call({ file: 'abprobe-missing', args: '' }));
  for (let i = 0; i < 4; i++) await call({ file: 'abprobe-missing', args: '' });
  show('missing (6th)', await call({ file: 'abprobe-missing', args: '' }));
  show('ping deadline', await call({ file: 'ping', args: '-n 30 127.0.0.1', ms: 700 }));
  show('whoami after deadline', await call({ file: 'whoami', args: '' }));
  show('folders of temp', await call({ op: 'folders', path: dir, hidden: false }));
  show('mkdir', await call({ op: 'mkdir', parent: dir, name: 'new one' }));
  show('mkdir again', await call({ op: 'mkdir', parent: dir, name: 'new one' }));
  show('folders of temp', await call({ op: 'folders', path: dir, hidden: false }));
  show('folders missing', await call({ op: 'folders', path: join(dir, 'nope'), hidden: false }));
  show('drives', await call({ op: 'drives' }));
  const p = await call({ op: 'processes' });
  console.log(`processes: fault=${p.fault} ${p.ms} ms, ${p.out.split('\n').length} rows, own child listed=${p.out.includes(`${child.pid}|`)}`);
  const p2 = await call({ op: 'processes' });
  console.log(`processes again: ${p2.ms} ms`);
} catch (e) {
  console.log('FAILED:', e.message);
} finally {
  child.stdin.end();
  await new Promise((r) => child.on('exit', r));
  rmSync(dir, { recursive: true, force: true });
  console.log('worker exited with', child.exitCode);
}
