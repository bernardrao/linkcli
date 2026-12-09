import assert from 'node:assert/strict';
import test from 'node:test';

import type { CliEnvironment, CliOutput } from '@/shared/types.js';

import { createCliService } from '../cli.service.js';

function createHarness(files: Record<string, string> = {}) {
  const logMessages: string[] = [];
  const errorMessages: string[] = [];
  const environment: CliEnvironment = {};
  const output: CliOutput = {
    log: (message = '') => logMessages.push(message),
    error: (message = '') => errorMessages.push(message),
  };
  let serverStarts = 0;
  let sandboxArguments: string[] = [];
  const service = createCliService({
    applicationRoot: '/application',
    defaultDatabasePath: '/home/user/.cloudcli/auth.db',
    homeDirectory: '/home/user',
    packageMetadata: {
      version: '1.2.3',
      homepage: 'https://cloudcli.example',
      bugsUrl: 'https://cloudcli.example/issues',
    },
    environment,
    fileSystem: {
      pathExists: (filePath) => filePath in files,
      getFileStats: () => ({ size: 0, modifiedAt: new Date(0) }),
      readTextFile: (filePath) => {
        if (!(filePath in files)) {
          throw Object.assign(new Error(`ENOENT: no such file or directory, open '${filePath}'`), { code: 'ENOENT' });
        }
        return files[filePath];
      },
    },
    output,
    sandboxService: {
      execute: async (argumentsList) => {
        sandboxArguments = argumentsList;
        return 7;
      },
    },
    getLatestPackageVersion: async () => '1.2.3',
    updateGlobalPackage: () => undefined,
    startServer: async () => {
      serverStarts += 1;
    },
    startBrowserUseMcp: async () => undefined,
    attachToSession: async () => 0,
  });

  return {
    service,
    environment,
    logMessages,
    errorMessages,
    getServerStarts: () => serverStarts,
    getSandboxArguments: () => sandboxArguments,
  };
}

test('applies CLI options to the injected environment before starting the server', async () => {
  const harness = createHarness();

  const exitCode = await harness.service.run([
    '--port',
    '8080',
    '--database-path=/data/app.db',
    '--https',
  ]);

  assert.equal(exitCode, 0);
  assert.equal(harness.environment.SERVER_PORT, '8080');
  assert.equal(harness.environment.DATABASE_PATH, '/data/app.db');
  assert.equal(harness.environment.HTTPS, 'true');
  assert.equal(harness.getServerStarts(), 1);
});

test('--http turns the default HTTPS off', async () => {
  const harness = createHarness();

  const exitCode = await harness.service.run(['--http']);

  assert.equal(exitCode, 0);
  assert.equal(harness.environment.HTTPS, 'false');
});

test('passes only sandbox arguments to the injected sandbox service', async () => {
  const harness = createHarness();

  const exitCode = await harness.service.run(['sandbox', 'ls']);

  assert.equal(exitCode, 7);
  assert.deepEqual(harness.getSandboxArguments(), ['ls']);
});

test('returns a failure code for an unknown command without exiting the process', async () => {
  const harness = createHarness();

  const exitCode = await harness.service.run(['unknown']);

  assert.equal(exitCode, 1);
  assert.match(harness.errorMessages[0], /Unknown command: unknown/);
});

test('refuses an unknown option instead of starting the server', async () => {
  const harness = createHarness();

  const exitCode = await harness.service.run(['--status']);

  assert.equal(exitCode, 1);
  assert.equal(harness.getServerStarts(), 0);
  assert.match(harness.errorMessages[0], /Unknown option: --status/);
  assert.ok(harness.logMessages.some((line) => line.includes('linkcli status')));
});

async function makeCertificate(commonName: string) {
  const { default: selfsigned } = await import('selfsigned');
  const now = Date.now();
  return selfsigned.generate([{ name: 'commonName', value: commonName }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    notBeforeDate: new Date(now - 86_400_000),
    notAfterDate: new Date(now + 90 * 86_400_000),
    extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: commonName }] }],
  });
}

test('status checks an operator-supplied certificate and its key', async () => {
  const site = await makeCertificate('example.test');
  const harness = createHarness({ '/certs/fullchain.pem': site.cert, '/certs/privkey.pem': site.private });
  harness.environment.HTTPS_CERT_FILE = '/certs/fullchain.pem';
  harness.environment.HTTPS_KEY_FILE = '/certs/privkey.pem';

  assert.equal(await harness.service.run(['status']), 0);

  const report = harness.logMessages.join('\n');
  assert.match(report, /DNS:example\.test/);
  assert.match(report, /\(8[89] days left\)/);
  assert.match(report, /matches the certificate/);
});

test('status flags a key that belongs to another certificate, and a missing file', async () => {
  const site = await makeCertificate('example.test');
  const other = await makeCertificate('other.test');
  const harness = createHarness({ '/certs/fullchain.pem': site.cert, '/certs/privkey.pem': other.private });
  harness.environment.HTTPS_CERT_FILE = '/certs/fullchain.pem';
  harness.environment.HTTPS_KEY_FILE = '/certs/privkey.pem';
  await harness.service.run(['status']);
  assert.match(harness.logMessages.join('\n'), /Does not belong to the certificate/);

  const missing = createHarness();
  missing.environment.HTTPS_CERT_FILE = '/certs/fullchain.pem';
  missing.environment.HTTPS_KEY_FILE = '/certs/privkey.pem';
  await missing.service.run(['status']);
  assert.match(missing.logMessages.join('\n'), /file not found/);
});
