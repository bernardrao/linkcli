import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { APP_DATA_DIR_ENV, copyLegacyDataDir, getAppDataDir } from '../app-data-dir.js';

/**
 * The data folder moved from ~/.cloudcli (then briefly ~/.vlink) to ~/.linkcli.
 * The first start copies the newest old folder (login, certificates,
 * settings) and never touches it.
 */

function makeHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'linkcli-home-'));
}

test('copies the old folder once, leaves it alone, and skips the unpack cache', () => {
  const home = makeHome();
  const legacy = path.join(home, '.cloudcli');
  fs.mkdirSync(path.join(legacy, 'tls'), { recursive: true });
  fs.mkdirSync(path.join(legacy, 'runtime', 'abc'), { recursive: true });
  fs.writeFileSync(path.join(legacy, 'auth.db'), 'db');
  fs.writeFileSync(path.join(legacy, 'tls', 'ca.key'), 'key', { mode: 0o600 });
  fs.writeFileSync(path.join(legacy, 'runtime', 'abc', 'big'), 'cache');
  fs.chmodSync(legacy, 0o700);

  const result = copyLegacyDataDir(home);

  assert.equal(result.status, 'copied');
  const target = path.join(home, '.linkcli');
  assert.equal(fs.readFileSync(path.join(target, 'auth.db'), 'utf8'), 'db');
  assert.equal(fs.statSync(path.join(target, 'tls', 'ca.key')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(target).mode & 0o777, 0o700);
  assert.equal(fs.existsSync(path.join(target, 'runtime')), false);
  assert.equal(fs.readFileSync(path.join(legacy, 'auth.db'), 'utf8'), 'db', 'the old folder is untouched');
  assert.deepEqual(fs.readdirSync(home).sort(), ['.cloudcli', '.linkcli'], 'no staging folder is left behind');

  // A second start finds ~/.linkcli and copies nothing, even if the old one changed.
  fs.writeFileSync(path.join(legacy, 'auth.db'), 'newer');
  assert.equal(copyLegacyDataDir(home).status, 'skipped');
  assert.equal(fs.readFileSync(path.join(target, 'auth.db'), 'utf8'), 'db');
});

test('a fresh home gets ~/.linkcli; a failed copy keeps using ~/.cloudcli', () => {
  const previous = process.env[APP_DATA_DIR_ENV];
  delete process.env[APP_DATA_DIR_ENV];
  try {
    const fresh = makeHome();
    assert.equal(copyLegacyDataDir(fresh).status, 'skipped');
    assert.equal(getAppDataDir(fresh), path.join(fresh, '.linkcli'));

    const stuck = makeHome();
    fs.mkdirSync(path.join(stuck, '.cloudcli'));
    // No ~/.linkcli (as after a failed copy): the old login beats an empty folder.
    assert.equal(getAppDataDir(stuck), path.join(stuck, '.cloudcli'));
  } finally {
    if (previous === undefined) delete process.env[APP_DATA_DIR_ENV];
    else process.env[APP_DATA_DIR_ENV] = previous;
  }
});

test('~/.vlink is copied in preference to ~/.cloudcli when both exist', () => {
  const home = makeHome();
  fs.mkdirSync(path.join(home, '.cloudcli'));
  fs.writeFileSync(path.join(home, '.cloudcli', 'auth.db'), 'older');
  fs.mkdirSync(path.join(home, '.vlink'));
  fs.writeFileSync(path.join(home, '.vlink', 'auth.db'), 'newer');

  const result = copyLegacyDataDir(home);
  assert.equal(result.status, 'copied');
  assert.equal(fs.readFileSync(path.join(home, '.linkcli', 'auth.db'), 'utf8'), 'newer');
  assert.deepEqual(fs.readdirSync(home).sort(), ['.cloudcli', '.linkcli', '.vlink']);
});
