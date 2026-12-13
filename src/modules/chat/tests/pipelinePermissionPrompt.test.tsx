import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { test } from 'vitest';

import '@/modules/i18n';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';

/**
 * A pipeline_submit request shows its commit and each step's runner and
 * command on the card itself, since those commands are what the user approves.
 */

const renderRequest = (input: Record<string, unknown>) => render(
  <PermissionRequestsBanner
    pendingPermissionRequests={[{ requestId: 'r1', toolName: 'mcp__linkcli__pipeline_submit', input }]}
    handlePermissionDecision={() => undefined}
    handleGrantToolPermission={() => ({ success: true })}
  />,
);

test('the steps and commands are shown without opening the tool input', () => {
  const { getByTestId } = renderRequest({
    commit: '1a2b3c4d5e6f7a8b9c0d1a2b3c4d5e6f7a8b9c0d',
    steps: [
      { step: 'build', runner: 'box-builder', run: 'make -j8' },
      { step: 'test', runner: 'box-tester', run: 'make test' },
    ],
  });
  const text = getByTestId('pipeline-request').textContent ?? '';
  assert.match(text, /Commit 1a2b3c4d5e6f/);
  assert.match(text, /1\. build @ box-builder: make -j8/);
  assert.match(text, /2\. test @ box-tester: make test/);
});

test('a pipeline that cannot run says why', () => {
  const { getByTestId } = renderRequest({ commit: 'abc', problem: 'Commit abc has no .linkcli/pipeline.json.' });
  assert.match(getByTestId('pipeline-request').textContent ?? '', /has no \.linkcli\/pipeline\.json/);
});
