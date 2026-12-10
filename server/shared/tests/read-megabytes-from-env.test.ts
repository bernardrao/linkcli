import assert from 'node:assert/strict';
import test from 'node:test';

import { readMegabytesFromEnv } from '@/shared/utils.js';

const NAME = 'LINKCLI_TEST_SIZE_MB';
const MB = 1024 * 1024;

function withValue(value: string | undefined, check: () => void): void {
  const previous = process.env[NAME];
  if (value === undefined) delete process.env[NAME];
  else process.env[NAME] = value;
  try {
    check();
  } finally {
    if (previous === undefined) delete process.env[NAME];
    else process.env[NAME] = previous;
  }
}

test('unset or blank uses the default', () => {
  withValue(undefined, () => assert.equal(readMegabytesFromEnv(NAME, 8), 8 * MB));
  withValue('  ', () => assert.equal(readMegabytesFromEnv(NAME, 8), 8 * MB));
});

test('whole and fractional megabytes are converted to bytes', () => {
  withValue('32', () => assert.equal(readMegabytesFromEnv(NAME, 8), 32 * MB));
  withValue(' 0.5 ', () => assert.equal(readMegabytesFromEnv(NAME, 8), MB / 2));
});

test('zero, negative or non-numeric values fall back to the default with a warning', (t) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  for (const value of ['0', '-4', 'abc', '8MB']) {
    withValue(value, () => assert.equal(readMegabytesFromEnv(NAME, 8), 8 * MB));
  }
  assert.equal(warn.mock.callCount(), 4);
  assert.match(String(warn.mock.calls[0].arguments[0]), /LINKCLI_TEST_SIZE_MB=0/);
});
