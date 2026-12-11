import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The registry resolves its folders on first use from HOME and the data
// folder, so both point at a fixture before it is imported. Each test file runs
// in its own process, so the registry's cached paths start empty here.
const fixtureHome = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-paths-home-'));
const savedEnvironment = Object.fromEntries(
  ['HOME', 'USERPROFILE', 'LINKCLI_DATA_DIR'].map((name) => [name, process.env[name]]),
);
process.env.HOME = fixtureHome;
process.env.USERPROFILE = fixtureHome;
delete process.env.LINKCLI_DATA_DIR;

const legacyHome = path.join(fixtureHome, '.claude-code-ui');
fs.mkdirSync(path.join(legacyHome, 'plugins', 'demo'), { recursive: true });
fs.writeFileSync(path.join(legacyHome, 'plugins', 'demo', 'manifest.json'), '{"name":"demo"}');
fs.writeFileSync(path.join(legacyHome, 'plugins.json'), JSON.stringify({ demo: { enabled: false } }));

const { getPluginsConfig, getPluginsDir, savePluginsConfig } = await import(
  '@/modules/plugins/plugin-registry.service.js'
);

process.on('exit', () => {
  for (const [name, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(fixtureHome, { recursive: true, force: true });
});

test('plugins move to ~/.linkcli and the old ~/.claude-code-ui copy is left alone', () => {
  const pluginsDir = getPluginsDir();
  assert.equal(pluginsDir, path.join(fixtureHome, '.linkcli', 'plugins'));
  assert.equal(fs.readFileSync(path.join(pluginsDir, 'demo', 'manifest.json'), 'utf-8'), '{"name":"demo"}');
  assert.deepEqual(getPluginsConfig(), { demo: { enabled: false } });

  savePluginsConfig({ demo: { enabled: true } });
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(fixtureHome, '.linkcli', 'plugins.json'), 'utf-8')),
    { demo: { enabled: true } },
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(legacyHome, 'plugins.json'), 'utf-8')),
    { demo: { enabled: false } },
  );
  assert.ok(fs.existsSync(path.join(legacyHome, 'plugins', 'demo', 'manifest.json')));
  assert.deepEqual(fs.readdirSync(path.join(fixtureHome, '.linkcli')).sort(), ['plugins', 'plugins.json']);
});
