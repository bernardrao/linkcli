import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readRemoteRunConfig } from '@/modules/remote-run/remote-run.config.js';
import { createRunnerRegistration, decodeRegistration, isValidHostKey } from '@/modules/remote-run/remote-run.registration.js';
import type { AppError } from '@/shared/utils.js';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'runner-registration-test-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

let keyCount = 0;
/** A real host key line (`type base64`), as the install script reads it. */
function makeHostKey(): string {
  keyCount += 1;
  const file = path.join(scratch, `host-${keyCount}`);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file]);
  return readFileSync(`${file}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ');
}

function encode(fields: Record<string, unknown>): string {
  return `linkcli-runner:${Buffer.from(JSON.stringify(fields)).toString('base64')}`;
}

const HOST_KEY = makeHostKey();
const BUILDER = {
  v: 1, name: 'homepc-builder', role: 'builder', user: 'linkcli-builder', host: '100.64.0.156', root: '/srv/linkcli/builder', hostKey: HOST_KEY,
};

function setup(env: Record<string, string> = {}) {
  const stateDir = mkdtempSync(path.join(scratch, 'state-'));
  const envConfig = readRemoteRunConfig(env);
  const registration = createRunnerRegistration({ stateDir, envConfig, now: () => new Date('2026-12-13T08:00:00Z') });
  return { stateDir, envConfig, registration };
}

function statusOf(error: unknown): number {
  return (error as AppError).statusCode;
}

test('a registration line becomes a runner, its host key is pinned and the list updates', async () => {
  const { stateDir, registration } = setup({ LINKCLI_RUNNERS: 'old=linkcli@10.0.0.1:/projects' });
  const seen: string[][] = [];
  registration.onChange((next) => seen.push(next.runners.map((runner) => runner.name)));

  const runner = await registration.register(encode(BUILDER));
  assert.deepEqual(
    { name: runner.name, role: runner.role, destination: runner.destination, root: runner.root },
    { name: 'homepc-builder', role: 'builder', destination: 'linkcli-builder@100.64.0.156', root: '/srv/linkcli/builder' },
  );
  assert.deepEqual(seen, [['old', 'homepc-builder']]);
  assert.equal(registration.merged().defaultRunner, 'old');
  assert.equal(readFileSync(path.join(stateDir, 'known_hosts'), 'utf8'), `100.64.0.156 ${HOST_KEY}\n`);

  // A restart reads runners.json back.
  const reloaded = createRunnerRegistration({ stateDir, envConfig: readRemoteRunConfig({}) });
  assert.deepEqual(reloaded.listRegistered().map((entry) => entry.name), ['homepc-builder']);
  assert.equal(reloaded.merged().defaultRunner, 'homepc-builder');
});

test('a line wrapped by the terminal still decodes, and the page may correct the address', () => {
  const line = encode(BUILDER);
  const wrapped = `  ${line.slice(0, 30)}\n${line.slice(30, 77)}\r\n${line.slice(77)}  `;
  const runner = decodeRegistration(wrapped, 'homepc.tailnet.ts.net');
  assert.equal(runner.destination, 'linkcli-builder@homepc.tailnet.ts.net');
});

test('registrations that could loosen ssh or escape the rules are refused', () => {
  const refused = (fields: Record<string, unknown>, host?: string) => assert.throws(
    () => decodeRegistration(encode(fields), host),
    (error) => statusOf(error) === 400,
  );
  refused({ ...BUILDER, hostKey: `@cert-authority * ${HOST_KEY}` });
  refused({ ...BUILDER, hostKey: `${HOST_KEY}\n@cert-authority * ${HOST_KEY}` });
  refused({ ...BUILDER, hostKey: `ssh-rsa ${HOST_KEY.split(' ')[1]}` });
  refused({ ...BUILDER, hostKey: 'ssh-ed25519 AAAA' });
  refused({ ...BUILDER, name: '-oProxyCommand=x' });
  refused({ ...BUILDER, name: 'a:tester' });
  refused({ ...BUILDER, role: 'deployer' });
  refused({ ...BUILDER, role: '' });
  refused({ ...BUILDER, user: 'root@evil' });
  refused({ ...BUILDER, root: '/srv/../etc' });
  refused({ ...BUILDER, root: '/' });
  refused(BUILDER, '-oProxyCommand=sh');
  refused(BUILDER, 'host name');
  refused({ ...BUILDER, v: 2 });
  assert.throws(() => decodeRegistration('ssh-ed25519 AAAA'), (error) => statusOf(error) === 400);
  assert.throws(() => decodeRegistration('linkcli-runner:not*base64'), (error) => statusOf(error) === 400);
  assert.equal(isValidHostKey(HOST_KEY), true);
});

test('a name set in LINKCLI_RUNNERS cannot be taken from the page', async () => {
  const { registration } = setup({ LINKCLI_RUNNERS: 'homepc-builder=linkcli@10.0.0.1:/projects' });
  await assert.rejects(registration.register(encode(BUILDER)), (error) => statusOf(error) === 409);
  assert.equal(await registration.remove('homepc-builder'), false);
});

test('registering again replaces the runner and its pinned key; remove takes it out', async () => {
  const { stateDir, registration } = setup();
  await registration.register(encode(BUILDER));
  const newKey = makeHostKey();
  await registration.register(encode({ ...BUILDER, hostKey: newKey, root: '/srv/linkcli/builder2' }));
  await registration.register(encode({ ...BUILDER, name: 'homepc-tester', role: 'tester', user: 'linkcli-tester', root: '/srv/linkcli/tester', hostKey: newKey }));

  assert.deepEqual(registration.listRegistered().map((entry) => [entry.name, entry.root]), [
    ['homepc-builder', '/srv/linkcli/builder2'],
    ['homepc-tester', '/srv/linkcli/tester'],
  ]);
  // One line per host: the old key is gone, the shared machine key written once more is harmless.
  const knownHosts = readFileSync(path.join(stateDir, 'known_hosts'), 'utf8');
  assert.equal(knownHosts.includes(HOST_KEY), false);
  assert.equal(knownHosts, `100.64.0.156 ${newKey}\n`);
  assert.equal(existsSync(path.join(stateDir, 'known_hosts.old')), false);

  assert.equal(await registration.remove('homepc-builder'), true);
  assert.deepEqual(registration.merged().runners.map((runner) => runner.name), ['homepc-tester']);
  assert.equal(await registration.remove('homepc-builder'), false);
});

test('a dry run checks without storing anything', async () => {
  const { stateDir, registration } = setup();
  const runner = await registration.register(encode(BUILDER), { dryRun: true });
  assert.equal(runner.name, 'homepc-builder');
  assert.equal(existsSync(path.join(stateDir, 'runners.json')), false);
  assert.equal(existsSync(path.join(stateDir, 'known_hosts')), false);
});

test('the server key is created once by the service user and then used for ssh', async () => {
  const { stateDir, registration } = setup();
  assert.equal(registration.sshKeyPath(), null);
  const first = await registration.serverKey();
  assert.equal(first.keyPath, path.join(stateDir, 'runner_ed25519'));
  assert.equal(first.fromEnvironment, false);
  assert.match(first.publicKey, /^ssh-ed25519 [A-Za-z0-9+/]+=* linkcli@/);
  assert.equal(registration.sshKeyPath(), first.keyPath);
  assert.equal((await registration.serverKey()).publicKey, first.publicKey);
});

test('a configured key wins, and an unreadable one is reported', async () => {
  const keyFile = path.join(scratch, 'configured_key');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyFile]);
  const { registration } = setup({ LINKCLI_RUNNER_SSH_KEY: keyFile });
  assert.equal(registration.sshKeyPath(), keyFile);
  const key = await registration.serverKey();
  assert.equal(key.fromEnvironment, true);
  assert.equal(key.publicKey, readFileSync(`${keyFile}.pub`, 'utf8').trim());

  const { registration: missing } = setup({ LINKCLI_RUNNER_SSH_KEY: '/nonexistent/key' });
  await assert.rejects(missing.serverKey(), (error) => statusOf(error) === 500 && /cannot read/.test((error as Error).message));
});
