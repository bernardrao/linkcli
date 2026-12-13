import assert from 'node:assert/strict';
import test from 'node:test';

import { readRemoteRunConfig } from '@/modules/remote-run/remote-run.config.js';
import { buildSyncFilterRules } from '@/modules/remote-run/remote-run.service.js';
import { remoteJobDir, remoteProjectDir, rsyncShellCommand } from '@/modules/remote-run/remote-run.transport.js';

test('no LINKCLI_RUNNERS means the feature is off', () => {
  const config = readRemoteRunConfig({});
  assert.deepEqual(config.runners, []);
  assert.equal(config.defaultRunner, null);
  assert.deepEqual(config.problems, []);
});

test('parses several runners and the default', () => {
  const config = readRemoteRunConfig({
    LINKCLI_RUNNERS: 'bkk156=linkcli@100.64.0.156:/projects/runner/, gpu=gpubox:/srv/jobs',
    LINKCLI_RUNNER_DEFAULT: 'gpu',
    LINKCLI_RUNNER_SSH_KEY: '/root/.ssh/id_runner',
  });
  assert.deepEqual(config.runners, [
    { name: 'bkk156', role: null, destination: 'linkcli@100.64.0.156', root: '/projects/runner' },
    { name: 'gpu', role: null, destination: 'gpubox', root: '/srv/jobs' },
  ]);
  assert.equal(config.defaultRunner, 'gpu');
  assert.equal(config.sshKeyPath, '/root/.ssh/id_runner');
  assert.deepEqual(config.problems, []);
});

test('rejects unsafe or malformed entries and keeps the good ones', () => {
  const config = readRemoteRunConfig({
    LINKCLI_RUNNERS: [
      'ok=host:/data/run',
      'noequals',
      'root=host:/',
      'dots=host:/data/../etc',
      'rel=host:data',
      'opt=-oProxyCommand=x:/data',
      'quote=host:/data/it\'s',
      'ok=other:/x',
    ].join(' '),
    LINKCLI_RUNNER_DEFAULT: 'missing',
    LINKCLI_RUNNER_SSH_KEY: 'relative/key',
  });
  assert.deepEqual(config.runners.map((runner) => runner.name), ['ok']);
  assert.equal(config.defaultRunner, 'ok');
  assert.equal(config.sshKeyPath, null);
  assert.equal(config.problems.length, 9);
});

test('a runner may name the pipeline role it serves', () => {
  const config = readRemoteRunConfig({
    LINKCLI_RUNNERS: [
      'homepc-builder:builder=linkcli-builder@100.64.0.156:/srv/linkcli/builder',
      'homepc-tester:tester=linkcli-tester@100.64.0.156:/srv/linkcli/tester',
      'odd:deployer=host:/srv/x',
      'empty:=host:/srv/y',
      '-bad:builder=host:/srv/z',
      'twice:builder:tester=host:/srv/w',
    ].join(','),
  });
  assert.deepEqual(config.runners, [
    { name: 'homepc-builder', role: 'builder', destination: 'linkcli-builder@100.64.0.156', root: '/srv/linkcli/builder' },
    { name: 'homepc-tester', role: 'tester', destination: 'linkcli-tester@100.64.0.156', root: '/srv/linkcli/tester' },
  ]);
  assert.equal(config.problems.length, 4);
  assert.match(config.problems[0], /unknown role "deployer"/);
});

test('a project syncs to <root>/<name>-<hash>, distinct for same-named folders', () => {
  const runner = { name: 'r', role: null, destination: 'h', root: '/projects/runner' };
  const first = remoteProjectDir(runner, '/home/a/my app');
  const second = remoteProjectDir(runner, '/home/b/my app');
  assert.match(first, /^\/projects\/runner\/my_app-[0-9a-f]{8}$/);
  assert.notEqual(first, second);
  assert.match(remoteProjectDir(runner, '/home/a/..hidden'), /^\/projects\/runner\/hidden-[0-9a-f]{8}$/);
  assert.equal(remoteJobDir(runner, 'abc-123'), '/projects/runner/.linkcli-jobs/abc-123');
  assert.throws(() => remoteJobDir(runner, '../x'));
});

test('project ignore lines become rsync rules ahead of .gitignore, last line first', () => {
  assert.deepEqual(buildSyncFilterRules(['# comment', 'data/', '', '!data/keep.txt']), [
    '- .git/', '- node_modules/', '- .svn/', '- .hg/',
    '+ data/keep.txt',
    '- data/',
    ':- .gitignore',
  ]);
});

test('commit exports send every file; ignore rules only protect runner paths', () => {
  assert.deepEqual(buildSyncFilterRules(['data/', '!data/keep.txt'], { receiverOnly: true }), [
    '-r .git/', '-r node_modules/', '-r .svn/', '-r .hg/',
    '+r data/keep.txt',
    '-r data/',
    ':-r .gitignore',
  ]);
});

test('the rsync ssh command quotes options that contain spaces', () => {
  const command = rsyncShellCommand({ stateDir: '/var/lib/linkcli/remote-run', sshKeyPath: '/k/id' });
  assert.match(command, /^ssh -o BatchMode=yes /);
  assert.match(command, / 'UserKnownHostsFile=\/var\/lib\/linkcli\/remote-run\/known_hosts ~\/.ssh\/known_hosts' /);
  assert.match(command, / -i \/k\/id -o IdentitiesOnly=yes$/);
});
