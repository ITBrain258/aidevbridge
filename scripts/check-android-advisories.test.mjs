import test from 'node:test';
import assert from 'node:assert/strict';
import { findings } from './check-android-advisories.mjs';

test('an advisory is reported with its library, an incomplete answer fails', () => {
  const libraries = ['g:a:1.0', 'g:b:2.0'];
  assert.deepEqual(findings(libraries, { results: [{}, { vulns: [{ id: 'GHSA-x' }, { id: 'GHSA-y' }] }] }), ['g:b:2.0: https://osv.dev/GHSA-x', 'g:b:2.0: https://osv.dev/GHSA-y']);
  assert.deepEqual(findings(libraries, { results: [{}, {}] }), []);
  assert.throws(() => findings(libraries, { results: [{}] }), /OSV answered 1 of 2 queries/);
  assert.throws(() => findings(libraries, {}), /OSV answered undefined of 2 queries/);
  assert.throws(() => findings(libraries, { results: [{}, { next_page_token: 'x' }] }), /OSV answered only the first page/);
});
