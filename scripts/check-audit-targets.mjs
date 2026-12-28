// The root lockfile also covers Linux development builds. A RustSec
// exception for those builds is valid only while the affected crates stay
// out of every release target, including its build dependencies.
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PLATFORMS } from './release-licenses.mjs';

export const EXCEPTIONS = {
  'RUSTSEC-2024-0429': { crate: 'glib', fixed: '0.20.0' },
  'RUSTSEC-2026-0724': { crate: 'zbus', fixed: '6.9.0' },
};

export const targets = Object.values(PLATFORMS).flatMap(platform => platform.cargo_targets);

/** @param {string} target @param {string} tree */
export function checkTree(target, tree) {
  const names = new Set(tree.split(/\r?\n/).map(line => /^(\S+) v\d/.exec(line)?.[1]));
  if (!names.has('aidevbridge') || !names.has('tauri')) {
    throw new Error(`Incomplete Cargo dependency tree for ${target}`);
  }
  for (const [advisory, { crate }] of Object.entries(EXCEPTIONS)) {
    if (names.has(crate)) {
      throw new Error(`${target} includes ${crate}. Remove the exception for ${advisory} and review the dependency.`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!targets.length) throw new Error('No release targets configured');
  for (const target of targets) {
    const tree = execFileSync('cargo', [
      'tree', '--locked', '--package', 'aidevbridge', '--target', target,
      '--features', 'tauri/custom-protocol', '--edges', 'normal,build',
      '--prefix', 'none', '--format', '{p}',
    ], { cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', windowsHide: true });
    checkTree(target, tree);
    console.log(`${target} excludes ${Object.values(EXCEPTIONS).map(entry => entry.crate).join(', ')}`);
  }
}
