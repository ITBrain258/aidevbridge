import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

test('the Node typecheck includes every script and allows no file-wide opt-outs', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const config = ts.readConfigFile(path.join(root, 'tsconfig.node.json'), ts.sys.readFile);
  assert.ifError(config.error);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  assert.equal(parsed.options.checkJs, true);
  const checked = new Set(parsed.fileNames.map(file => path.normalize(file)));
  const scripts = fs.readdirSync(import.meta.dirname, { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('.mjs'));
  assert.ok(scripts.length > 0);
  for (const name of scripts) {
    const file = path.join(import.meta.dirname, name);
    assert.ok(checked.has(file), name + ' is missing from tsconfig.node.json');
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /^\s*\/\/\/?\s*@ts-nocheck\b/m, name);
  }
});
