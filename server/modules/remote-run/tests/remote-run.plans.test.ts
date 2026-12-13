import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DECISION_REQUEST_TOOL_NAME,
  PIPELINE_SUBMIT_TOOL_NAME,
  PLAN_PROPOSE_TOOL_NAME,
} from '@/modules/remote-run/remote-run.names.js';
import {
  createWorkPlans,
  describeDecisionRequest,
  describePipelineSubmit,
  describePlanProposal,
  readTestCounts,
} from '@/modules/remote-run/remote-run.plans.js';
import type { PipelineGit } from '@/modules/remote-run/remote-run.pipeline.js';
import type { RemoteRunService } from '@/modules/remote-run/remote-run.service.js';
import type { ChannelEvent, ChannelEventInput, RemoteRunJob, WorkPlan, WorkPlanStore } from '@/shared/types.js';

/**
 * Plan-level approval: a plan is recorded only from a person's answer; while it
 * is open, a pipeline_submit of exactly its steps passes without asking (and is
 * logged); a rejected decision keeps the plan, an approved one closes it.
 */

function memoryStore(): WorkPlanStore & { plans: Map<string, WorkPlan> } {
  const plans = new Map<string, WorkPlan>();
  return {
    plans,
    insertActive(plan) {
      for (const other of plans.values()) {
        if (other.sessionId === plan.sessionId && other.projectPath === plan.projectPath && other.status === 'active') {
          plans.set(other.planId, { ...other, status: 'closed', closeReason: 'superseded' });
        }
      }
      plans.set(plan.planId, { ...plan });
    },
    get: (planId) => plans.get(planId) ?? null,
    getActive(sessionId, projectPath, now) {
      return [...plans.values()].find((plan) => plan.sessionId === sessionId && plan.projectPath === projectPath
        && plan.status === 'active' && plan.expiresAt > now) ?? null;
    },
    useRun(planId, now) {
      const plan = plans.get(planId);
      if (!plan || plan.status !== 'active' || plan.expiresAt <= now || plan.runsUsed >= plan.maxRuns) return false;
      plans.set(planId, { ...plan, runsUsed: plan.runsUsed + 1 });
      return true;
    },
    close(planId, reason) {
      const plan = plans.get(planId);
      if (!plan || plan.status !== 'active') return false;
      plans.set(planId, { ...plan, status: 'closed', closeReason: reason });
      return true;
    },
  };
}

function setup() {
  const store = memoryStore();
  const events: ChannelEventInput[] = [];
  let id = 0;
  const plans = createWorkPlans({
    store,
    channel: { append: (input) => { events.push(input); return null as ChannelEvent | null; } },
    now: () => new Date('2026-12-13T10:00:00.000Z'),
    newId: () => `id-${++id}`,
  });
  return { store, events, plans };
}

const run = { sessionId: 's1', projectPath: '/work/app' };
const COMMIT = 'c'.repeat(40);
const shownPlan = {
  goal: 'Fix the parser',
  scope: ['src/parser.ts'],
  maxRuns: 2,
  baseCommit: 'b'.repeat(40),
  steps: [
    { step: 'build', role: 'builder', runner: 'box-builder', run: 'npm ci && npm run build' },
    { step: 'test', role: 'tester', runner: 'box-tester', run: 'npm test' },
  ],
};
const shownPipeline = (overrides: Partial<{ run: string }> = {}) => ({
  commit: COMMIT,
  steps: [
    { step: 'build', role: 'builder', runner: 'box-builder', run: 'npm ci && npm run build' },
    { step: 'test', role: 'tester', runner: 'box-tester', run: overrides.run ?? 'npm test' },
  ],
});

test('an approved plan is stored with its steps, logged, and handed to the tool as its approval id', () => {
  const { store, events, plans } = setup();
  const updated = plans.recordAnswer(PLAN_PROPOSE_TOOL_NAME, shownPlan, { allow: true }, run);
  assert.deepEqual(updated, { approval_id: 'id-1' });
  const plan = store.get('id-1');
  assert.equal(plan?.status, 'active');
  assert.deepEqual(plan?.steps.map((step) => step.run), ['npm ci && npm run build', 'npm test']);
  assert.equal(plan?.maxRuns, 2);
  assert.equal(plan?.expiresAt, '2026-12-14T10:00:00.000Z');
  assert.equal(events.at(-1)?.kind, 'plan.approved');
  assert.equal(events.at(-1)?.fromRole, 'decider');
  assert.equal(plans.confirmPlan('id-1', run)?.planId, 'id-1');
  assert.equal(plans.confirmPlan('id-1', { ...run, sessionId: 's2' }), null, 'another session cannot claim it');
  assert.equal(plans.confirmPlan(undefined, run), null, 'a call nobody approved has no plan');
});

test('a rejected plan is logged with the reason and stores nothing; a plan that could not be described is not stored', () => {
  const { store, events, plans } = setup();
  assert.equal(plans.recordAnswer(PLAN_PROPOSE_TOOL_NAME, shownPlan, { allow: false, reason: 'Too broad' }, run), null);
  assert.equal(events.at(-1)?.kind, 'plan.rejected');
  assert.equal(events.at(-1)?.body?.reason, 'Too broad');
  assert.equal(plans.recordAnswer(PLAN_PROPOSE_TOOL_NAME, { ...shownPlan, problem: 'No pipeline config' }, { allow: true }, run), null);
  assert.equal(store.plans.size, 0);
  assert.equal(plans.recordAnswer(PLAN_PROPOSE_TOOL_NAME, shownPlan, { allow: true }, { ...run, sessionId: null }), null, 'no session, no plan');
});

test('inside the plan a pipeline with exactly its steps passes and is counted; changed steps, another session or the limit ask again', () => {
  const { events, plans } = setup();
  plans.recordAnswer(PLAN_PROPOSE_TOOL_NAME, shownPlan, { allow: true }, run);
  assert.equal(plans.autoApprove(PIPELINE_SUBMIT_TOOL_NAME, shownPipeline({ run: 'npm test -- --bail' }), run), null, 'a changed command is not covered');
  assert.equal(plans.autoApprove(PIPELINE_SUBMIT_TOOL_NAME, shownPipeline(), { ...run, sessionId: 's2' }), null);
  assert.equal(plans.autoApprove(PIPELINE_SUBMIT_TOOL_NAME, { ...shownPipeline(), problem: 'bad' }, run), null);
  assert.equal(plans.autoApprove('mcp__linkcli__remote_run', shownPipeline(), run), null, 'only pipeline_submit');

  assert.equal(plans.autoApprove(PIPELINE_SUBMIT_TOOL_NAME, shownPipeline(), run)?.runsUsed, 1);
  const logged = events.at(-1);
  assert.equal(logged?.kind, 'job.auto_approved');
  assert.equal(logged?.correlationId, 'id-1');
  assert.equal(logged?.body?.commit, COMMIT);
  assert.equal(plans.autoApprove(PIPELINE_SUBMIT_TOOL_NAME, shownPipeline(), run)?.runsUsed, 2);
  assert.equal(plans.autoApprove(PIPELINE_SUBMIT_TOOL_NAME, shownPipeline(), run), null, 'the plan allows two runs');
});

test('a rejected decision keeps the plan open; an approved one closes it and can be confirmed once', () => {
  const { store, events, plans } = setup();
  plans.recordAnswer(PLAN_PROPOSE_TOOL_NAME, shownPlan, { allow: true }, run);
  const decision = { pipelineId: 'pipe-1', commit: COMMIT, steps: [], succeeded: true };

  assert.equal(plans.recordAnswer(DECISION_REQUEST_TOOL_NAME, decision, { allow: false, reason: 'The error message is unclear' }, run), null);
  assert.equal(events.at(-1)?.kind, 'decision');
  assert.deepEqual(
    { verdict: events.at(-1)?.body?.verdict, reason: events.at(-1)?.body?.reason, planId: events.at(-1)?.body?.planId },
    { verdict: 'rejected', reason: 'The error message is unclear', planId: 'id-1' },
  );
  assert.equal(store.get('id-1')?.status, 'active');

  const updated = plans.recordAnswer(DECISION_REQUEST_TOOL_NAME, decision, { allow: true }, run);
  assert.deepEqual(updated, { approval_id: 'id-2' });
  assert.equal(events.at(-1)?.body?.verdict, 'approved');
  assert.equal(store.get('id-1')?.status, 'closed');
  assert.equal(store.get('id-1')?.closeReason, 'approved');
  assert.equal(plans.confirmDecision('id-2', { ...run, pipelineId: 'pipe-2' }), false, 'bound to its pipeline');
  assert.equal(plans.confirmDecision('id-2', { ...run, pipelineId: 'pipe-1' }), true);
  assert.equal(plans.confirmDecision('id-2', { ...run, pipelineId: 'pipe-1' }), false, 'used once');
  assert.equal(plans.confirmDecision(undefined, { ...run, pipelineId: 'pipe-1' }), false);
  assert.equal(plans.recordAnswer(DECISION_REQUEST_TOOL_NAME, { ...decision, problem: 'still running' }, { allow: true }, run), null);
});

test('test counts are read from node --test and vitest summaries', () => {
  assert.deepEqual(readTestCounts('ok 1\n# tests 1193\n# pass 1192\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n'), { passed: 1192, failed: 0, skipped: 1 });
  assert.deepEqual(readTestCounts(' Test Files  2 failed | 40 passed (42)\n      Tests  3 failed | 120 passed | 2 skipped (125)\n'), { passed: 120, failed: 3, skipped: 2 });
  assert.deepEqual(readTestCounts('# pass 10\n# fail 1\n...\n      Tests  5 passed (5)\n'), { passed: 15, failed: 1, skipped: 0 });
  assert.equal(readTestCounts('make: *** [all] Error 2'), null);
});

const job = (overrides: Partial<RemoteRunJob>): RemoteRunJob => ({
  jobId: 'j', runner: 'box-builder', projectPath: '/work/app', remoteDir: '/srv/app', command: 'make', status: 'succeeded',
  exitCode: 0, error: null, note: null, logBytes: 0, cancelRequested: false, sessionId: 's1',
  createdAt: '2026-12-13T09:00:00.000Z', syncStartedAt: null, startedAt: '2026-12-13T09:00:00.000Z', finishedAt: '2026-12-13T09:01:10.000Z',
  commit: COMMIT, pipelineId: 'pipe-1', pipelineStep: 'build', afterJobId: null,
  ...overrides,
});

test('the decision card shows what the server read: commit, diffstat, step results, test counts and the plan', async () => {
  const jobs = [
    job({ jobId: 'j1' }),
    job({ jobId: 'j2', runner: 'box-tester', pipelineStep: 'test', afterJobId: 'j1', finishedAt: '2026-12-13T09:00:30.000Z' }),
  ];
  const service = {
    listJobs: () => [...jobs].reverse(),
    readLog: async (jobId: string) => ({ text: jobId === 'j2' ? '# pass 12\n# fail 0\n# skipped 1\n' : 'built', totalBytes: 10, nextOffset: 10, truncated: false }),
  } as unknown as RemoteRunService;
  const { store, plans } = setup();
  plans.recordAnswer(PLAN_PROPOSE_TOOL_NAME, shownPlan, { allow: true }, run);
  const shown = await describeDecisionRequest(
    service,
    async () => ({ subject: 'Fix the parser', stat: ' src/parser.ts | 4 ++--' }),
    store,
    { pipeline_id: 'pipe-1', summary: 'Parser handles empty input' },
    { ...run, now: '2026-12-13T10:00:00.000Z' },
  );
  assert.equal(shown.commit, COMMIT);
  assert.equal(shown.subject, 'Fix the parser');
  assert.equal(shown.succeeded, true);
  assert.equal(shown.summary, 'Parser handles empty input');
  assert.deepEqual((shown.steps as Array<Record<string, unknown>>).map((step) => [step.step, step.seconds, step.tests ?? null]), [
    ['build', 70, null],
    ['test', 30, { passed: 12, failed: 0, skipped: 1 }],
  ]);
  assert.equal((shown.plan as Record<string, unknown>).planId, 'id-1');

  const running = await describeDecisionRequest(
    { ...service, listJobs: () => [job({ status: 'running', finishedAt: null })] } as unknown as RemoteRunService,
    async () => ({ subject: '', stat: '' }), store, { pipeline_id: 'pipe-1', summary: 'x' }, { ...run, now: '2026-12-13T10:00:00.000Z' },
  );
  assert.match(String(running.problem), /still running/);
});

test('a plan approved from its real prompt lets the matching pipeline_submit prompt through', async () => {
  const { plans } = setup();
  const service = {
    getRunners: () => ({ runners: [{ name: 'box-builder', role: 'builder' }, { name: 'box-tester', role: 'tester' }] }),
  } as unknown as RemoteRunService;
  let config = JSON.stringify({ steps: [
    { name: 'build', role: 'builder', run: 'npm ci && npm run build' },
    { name: 'test', role: 'tester', run: 'npm test' },
  ] });
  const git: PipelineGit = {
    resolveCommit: async (_projectPath, revision) => (revision === 'HEAD' ? 'b'.repeat(40) : revision),
    readFileAtCommit: async () => config,
    listSubmodules: async () => [],
  };

  const shownProposal = await describePlanProposal(service, git, { goal: 'Fix the parser', scope: ['src'], max_runs: 3 }, run.projectPath);
  assert.equal(shownProposal.problem, undefined);
  assert.deepEqual(plans.recordAnswer(PLAN_PROPOSE_TOOL_NAME, shownProposal, { allow: true }, run), { approval_id: 'id-1' });

  const shownSubmit = await describePipelineSubmit(service, git, { commit: COMMIT }, run.projectPath);
  assert.equal(plans.autoApprove(PIPELINE_SUBMIT_TOOL_NAME, shownSubmit, run)?.runsUsed, 1);

  // A commit whose pipeline.json changed a command is asked about again.
  config = config.replace('npm test', 'npm test -- --bail');
  const changed = await describePipelineSubmit(service, git, { commit: COMMIT }, run.projectPath);
  assert.equal(plans.autoApprove(PIPELINE_SUBMIT_TOOL_NAME, changed, run), null);
});
