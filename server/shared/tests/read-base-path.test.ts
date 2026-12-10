import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_BASE_PATH, readBasePath } from '@/shared/utils.js';

test('readBasePath defaults to /linkcli when BASE_PATH is unset', () => {
  assert.equal(readBasePath(undefined), DEFAULT_BASE_PATH);
  assert.equal(DEFAULT_BASE_PATH, '/linkcli');
});

test('readBasePath maps "" and "/" to the domain root', () => {
  assert.equal(readBasePath(''), '');
  assert.equal(readBasePath('/'), '');
  assert.equal(readBasePath('  /  '), '');
});

test('readBasePath normalizes slashes', () => {
  assert.equal(readBasePath('linkcli'), '/linkcli');
  assert.equal(readBasePath('/tools/linkcli/'), '/tools/linkcli');
  assert.equal(readBasePath('//a//b'), '/a/b');
});

test('readBasePath rejects anything that is not a plain path', () => {
  for (const value of ['/a b', '/../x', '/a?b', '/a#b', '/%2e', 'http://x']) {
    assert.throws(() => readBasePath(value), /not a valid URL path/, value);
  }
});
