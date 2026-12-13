import assert from 'node:assert/strict';
import test from 'node:test';

import type { RemoteRunService } from '@/modules/remote-run/remote-run.service.js';
import type { PipelineGit } from '@/modules/remote-run/remote-run.pipeline.js';
import type { WorkPlans } from '@/modules/remote-run/remote-run.plans.js';
import { chooseToolRunner, createRemoteRunMcpServer, runnersForTools } from '@/modules/remote-run/remote-run.tools.js';
import type { RemoteRunner } from '@/shared/types.js';

/**
 * Until the pipeline hands builder/tester runners only a commit or artifacts,
 * Claude's remote_run keeps off them: a sync would copy the whole working
 * folder. Claude reaches them through pipeline_submit, which sends a commit.
 */

const runner = (name: string, role: RemoteRunner['role'] = null): RemoteRunner => ({
  name,
  role,
  destination: `linkcli@${name}`,
  root: '/srv/linkcli',
});

const serviceWith = (runners: RemoteRunner[], defaultRunner: string | null) =>
  ({ getRunners: () => ({ runners, defaultRunner }) }) as unknown as RemoteRunService;

test('builder and tester runners are not offered to Claude', () => {
  const service = serviceWith([runner('box-builder', 'builder'), runner('gpu'), runner('box-tester', 'tester')], 'box-builder');
  const open = runnersForTools(service);
  assert.deepEqual(open.runners.map((entry) => entry.name), ['gpu']);
  // The configured default is a builder, so the tools fall back to a general runner.
  assert.equal(open.defaultRunner, 'gpu');
  assert.deepEqual(chooseToolRunner(service, undefined), { runnerName: 'gpu' });
});

test('naming a builder or tester runner is refused with a pointer to pipeline_submit', () => {
  const service = serviceWith([runner('box-builder', 'builder'), runner('gpu')], 'gpu');
  const choice = chooseToolRunner(service, 'box-builder');
  assert.ok('refusal' in choice);
  assert.match(choice.refusal, /builder role/);
  assert.match(choice.refusal, /use "gpu"/);
  assert.match(choice.refusal, /pipeline_submit/);
  // An unknown name is passed on: the service reports it.
  assert.deepEqual(chooseToolRunner(service, 'nope'), { runnerName: 'nope' });
});

test('with only builder and tester runners, remote_run has no runner at all', () => {
  const service = serviceWith([runner('box-builder', 'builder'), runner('box-tester', 'tester')], 'box-builder');
  assert.deepEqual(runnersForTools(service), { runners: [], defaultRunner: null });
  // Leaving the name out does not fall through to the configured (builder) default.
  const choice = chooseToolRunner(service, undefined);
  assert.ok('refusal' in choice);
  assert.match(choice.refusal, /No runner is open/);
  assert.ok('refusal' in chooseToolRunner(service, 'box-tester'));
});

const toolNames = (runners: RemoteRunner[]) => {
  const server = createRemoteRunMcpServer(serviceWith(runners, null), {} as PipelineGit, { projectPath: '/p' });
  // The SDK keeps the registered tools on its McpServer instance.
  return Object.keys((server.instance as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
};

test('Claude reaches builder and tester runners only through pipeline_submit', () => {
  assert.deepEqual(toolNames([runner('box-builder', 'builder'), runner('box-tester', 'tester')]),
    ['pipeline_submit', 'pipeline_status', 'remote_job', 'remote_cancel']);
  assert.deepEqual(toolNames([runner('gpu')]), ['remote_run', 'remote_job', 'remote_cancel']);
  assert.deepEqual(toolNames([runner('gpu'), runner('box-builder', 'builder')]),
    ['remote_run', 'pipeline_submit', 'pipeline_status', 'remote_job', 'remote_cancel']);
});

test('with plan bookkeeping, pipeline runners also bring plan_propose and decision_request', () => {
  const plans = {} as WorkPlans;
  const names = (runners: RemoteRunner[]) => Object.keys((createRemoteRunMcpServer(
    serviceWith(runners, null), {} as PipelineGit, { projectPath: '/p' }, plans,
  ).instance as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
  assert.deepEqual(names([runner('box-builder', 'builder')]),
    ['pipeline_submit', 'pipeline_status', 'plan_propose', 'decision_request', 'remote_job', 'remote_cancel']);
  assert.deepEqual(names([runner('gpu')]), ['remote_run', 'remote_job', 'remote_cancel'], 'no pipeline, no plan');
});
