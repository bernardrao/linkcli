import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, test } from 'vitest';

import '@/modules/i18n';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';

/**
 * A long pasted message used to stretch the user's bubble far down the page.
 * It now starts folded with a "Show all" toggle; short messages are untouched.
 */

afterEach(() => cleanup());

const renderUser = (content: string) =>
  render(
    <UiPreferencesProvider>
      <MessageComponent
        message={{ type: 'user', content, timestamp: '2026-12-11T12:00:00.000Z' }}
        prevMessage={null}
        createDiff={() => []}
        provider="claude"
      />
    </UiPreferencesProvider>,
  );

test('a long pasted message starts folded and can be unfolded', () => {
  const pasted = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join('\n');
  const { container } = renderUser(pasted);

  assert.ok(container.querySelector('.max-h-64'), 'a long message starts folded');
  fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
  assert.equal(container.querySelector('.max-h-64'), null);
  fireEvent.click(screen.getByRole('button', { name: 'Show less' }));
  assert.ok(container.querySelector('.max-h-64'));
});

test('a short message is shown whole, with no toggle', () => {
  const { container } = renderUser('Plan the refactor.');
  assert.equal(container.querySelector('.max-h-64'), null);
  assert.equal(screen.queryByRole('button', { name: 'Show all' }), null);
});
