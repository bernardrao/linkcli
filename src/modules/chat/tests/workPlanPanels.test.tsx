import assert from 'node:assert/strict';

import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import '@/modules/i18n';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';

/**
 * plan_propose and decision_request are drawn as their own cards: what the
 * person approves is on the card, there is no "always allow", and rejecting
 * asks for the reason the agent gets back.
 */

afterEach(() => cleanup());

const renderRequest = (toolName: string, input: Record<string, unknown>) => {
  const onDecision = vi.fn();
  const view = render(
    <PermissionRequestsBanner
      pendingPermissionRequests={[{ requestId: 'r1', toolName, input }]}
      handlePermissionDecision={onDecision}
      handleGrantToolPermission={() => ({ success: true })}
    />,
  );
  return { ...view, onDecision };
};

const planInput = {
  goal: 'Fix the login bug',
  scope: ['server/auth'],
  maxRuns: 5,
  expiresInHours: 24,
  baseCommit: '1a2b3c4d5e6f7a8b9c0d1a2b3c4d5e6f7a8b9c0d',
  steps: [
    { step: 'build', role: 'builder', runner: 'box-builder', run: 'npm ci && npm run build' },
    { step: 'test', role: 'tester', runner: 'box-tester', run: 'npm test' },
  ],
};

test('a plan shows its goal, steps with commands and run budget, without "always allow"', () => {
  const { getByTestId, getByText, queryByText, onDecision } = renderRequest('mcp__linkcli__plan_propose', planInput);
  const text = getByTestId('plan-proposal').textContent ?? '';
  assert.match(text, /Fix the login bug/);
  assert.match(text, /1\. build \(builder\) @ box-builder: npm ci && npm run build/);
  assert.match(text, /2\. test \(tester\) @ box-tester: npm test/);
  assert.match(text, /up to 5 runs/);
  assert.equal(queryByText(/Always allow|Allow & remember/), null);

  fireEvent.click(getByText('Approve plan'));
  assert.deepEqual(onDecision.mock.calls[0], ['r1', { allow: true }]);
});

test('a plan keeps the goal\'s line breaks and lists the scope one entry per line', () => {
  const { getByTestId, getByText } = renderRequest('mcp__linkcli__plan_propose', {
    ...planInput,
    goal: 'Mailbox.\n1) outbox\n2) inbox',
    scope: ['server/a.ts', 'src/b.tsx'],
  });
  const goal = getByText(/Mailbox\./);
  assert.equal(goal.textContent, 'Mailbox.\n1) outbox\n2) inbox');
  assert.match(goal.className, /whitespace-pre-wrap/);
  const items = [...getByTestId('plan-proposal').querySelectorAll('li')].map((item) => item.textContent);
  assert.deepEqual(items, ['server/a.ts', 'src/b.tsx']);
});

test('a plan that cannot run cannot be approved', () => {
  const { getByText } = renderRequest('mcp__linkcli__plan_propose', { goal: 'x', maxRuns: 5, problem: 'HEAD has no .linkcli/pipeline.json.' });
  assert.ok(getByText(/no \.linkcli\/pipeline\.json/));
  assert.equal((getByText('Approve plan') as HTMLButtonElement).disabled, true);
});

test('sending a decision back carries the reason to the agent', () => {
  const { getByTestId, getByText, getByRole, onDecision } = renderRequest('mcp__linkcli__decision_request', {
    pipelineId: 'pipe1',
    summary: 'Login now retries once.',
    commit: '1a2b3c4d5e6f7a8b9c0d1a2b3c4d5e6f7a8b9c0d',
    subject: 'fix(auth): retry login',
    stat: ' server/auth.ts | 4 +++-\n 1 file changed',
    succeeded: true,
    steps: [
      { step: 'build', runner: 'box-builder', status: 'succeeded', exitCode: 0, seconds: 70 },
      { step: 'test', runner: 'box-tester', status: 'succeeded', exitCode: 0, seconds: 80, tests: { passed: 12, failed: 0, skipped: 1 } },
    ],
    plan: { planId: 'p1', goal: 'Fix the login bug', runsUsed: 2, maxRuns: 5 },
  });
  const text = getByTestId('decision-card').textContent ?? '';
  assert.match(text, /1a2b3c4d5e6f.*fix\(auth\): retry login/);
  assert.match(text, /build @ box-builder: succeeded · 1m 10s/);
  assert.match(text, /12 passed, 0 failed, 1 skipped/);
  assert.match(text, /2 of 5 runs used/);
  assert.match(text, /Login now retries once\./);

  fireEvent.click(getByText('Send back…'));
  fireEvent.change(getByRole('textbox'), { target: { value: 'add a test for the retry' } });
  fireEvent.keyDown(getByRole('textbox'), { key: 'Enter' });
  assert.equal(onDecision.mock.calls.length, 1);
  const [ids, decision] = onDecision.mock.calls[0];
  assert.equal(ids, 'r1');
  assert.equal(decision.allow, false);
  assert.equal(decision.reason, 'add a test for the retry');
  assert.match(decision.message, /add a test for the retry/);
});
