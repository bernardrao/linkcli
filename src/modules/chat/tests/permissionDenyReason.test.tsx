import assert from 'node:assert/strict';

import { fireEvent, render } from '@testing-library/react';
import { test } from 'vitest';

import '@/modules/i18n';
import type { PendingPermissionRequest } from '@/shared/types';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';

/**
 * "Deny with reason…" in the chat's permission banner: the typed reason goes
 * to the agent inside the deny message and separately (as `reason`) for the
 * collaboration log; a plain Deny sends no reason.
 */

const request: PendingPermissionRequest = {
  requestId: 'r1',
  toolName: 'Bash',
  input: { command: 'rm -rf build' },
};

const renderBanner = () => {
  const decisions: Record<string, unknown>[] = [];
  const view = render(
    <PermissionRequestsBanner
      pendingPermissionRequests={[request]}
      handlePermissionDecision={(_ids, decision) => decisions.push(decision)}
      handleGrantToolPermission={() => ({ success: true })}
    />,
  );
  return { ...view, decisions };
};

test('deny with a reason sends the reason', () => {
  const { getByRole, queryByRole, decisions } = renderBanner();
  fireEvent.click(getByRole('button', { name: 'Deny with reason…' }));
  assert.equal(queryByRole('button', { name: 'Allow once' }) === null, true);
  fireEvent.change(getByRole('textbox'), { target: { value: 'use make clean' } });
  fireEvent.keyDown(getByRole('textbox'), { key: 'Enter' });
  assert.deepEqual(decisions, [{ allow: false, reason: 'use make clean', message: 'User denied tool use: use make clean' }]);
});

test('a plain deny, or an empty reason, sends no reason', () => {
  const { getByRole, decisions } = renderBanner();
  fireEvent.click(getByRole('button', { name: 'Deny' }));
  fireEvent.click(getByRole('button', { name: 'Deny with reason…' }));
  fireEvent.click(getByRole('button', { name: 'Deny' }));
  assert.deepEqual(decisions, [
    { allow: false, message: 'User denied tool use' },
    { allow: false, message: 'User denied tool use' },
  ]);
});
