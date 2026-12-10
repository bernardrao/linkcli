import assert from 'node:assert/strict';

import { afterEach, test } from 'vitest';

import { getAppBasePath, withBasePath } from '@/shared/utils';

type BaseWindow = Window & { __LINKCLI_BASE_PATH__?: unknown };

afterEach(() => {
  delete (window as BaseWindow).__LINKCLI_BASE_PATH__;
});

test('without an injected base path URLs are left alone', () => {
  assert.equal(getAppBasePath(), '');
  assert.equal(withBasePath('/api/projects'), '/api/projects');
});

test('the injected base path prefixes root-relative URLs once', () => {
  (window as BaseWindow).__LINKCLI_BASE_PATH__ = '/linkcli';
  assert.equal(getAppBasePath(), '/linkcli');
  assert.equal(withBasePath('/api/projects?x=1'), '/linkcli/api/projects?x=1');
  assert.equal(withBasePath('/sw.js'), '/linkcli/sw.js');
  assert.equal(withBasePath('/linkcli/api/projects'), '/linkcli/api/projects');
});

test('absolute and relative URLs are not touched', () => {
  (window as BaseWindow).__LINKCLI_BASE_PATH__ = '/linkcli';
  assert.equal(withBasePath('https://example.com/api'), 'https://example.com/api');
  assert.equal(withBasePath('//cdn.example.com/x.js'), '//cdn.example.com/x.js');
  assert.equal(withBasePath('logo.svg'), 'logo.svg');
});

test('an injected empty base path means the domain root', () => {
  (window as BaseWindow).__LINKCLI_BASE_PATH__ = '';
  assert.equal(withBasePath('/api/projects'), '/api/projects');
});
