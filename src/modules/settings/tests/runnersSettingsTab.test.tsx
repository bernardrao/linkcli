import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';

/**
 * The Runners settings show the server key inside ready-to-copy install
 * commands, add a runner from the pasted (or uploaded) registration line after
 * a check, and remove only page-added runners, refreshing the runner list.
 */

const { api, state, SERVER_KEY, REGISTRATION } = vi.hoisted(() => {
  const SERVER_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIServerKey linkcli@la25';
  const REGISTRATION = 'linkcli-runner:eyJ2IjoxfQ==';
  const PREVIEW = {
    name: 'homepc-builder',
    role: 'builder',
    destination: 'linkcli-builder@100.64.0.156',
    root: '/srv/linkcli/builder',
    hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKey',
    registeredAt: '2026-12-13T08:00:00.000Z',
  };

  const state: { runners: { name: string; role: string | null; destination: string; root: string; registeredAt: string | null }[] } = { runners: [] };
  const reply = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body });

  const api = {
    runners: vi.fn(async () => reply({ enabled: state.runners.length > 0, defaultRunner: state.runners[0]?.name ?? null, runners: state.runners })),
    serverKey: vi.fn(async () => reply({ publicKey: SERVER_KEY, keyPath: '/x/runner_ed25519', fromEnvironment: false })),
    registerRunner: vi.fn(async (registration: string, options: { host?: string; dryRun?: boolean }) => {
      if (!registration.startsWith('linkcli-runner:')) return reply({ error: 'Not a runner registration' }, false);
      const runner = { ...PREVIEW, destination: `linkcli-builder@${options.host ?? '100.64.0.156'}` };
      if (!options.dryRun) state.runners = [...state.runners, { ...runner }];
      return reply({ runner });
    }),
    removeRunner: vi.fn(async (name: string) => {
      state.runners = state.runners.filter((runner) => runner.name !== name);
      return reply({ removed: name });
    }),
  };
  return { api, state, SERVER_KEY, REGISTRATION };
});

vi.mock('@/shared/api', () => ({ api: { remoteRun: api } }));

beforeEach(() => {
  state.runners = [{ name: 'old', role: null, destination: 'linkcli@10.0.0.1', root: '/projects', registeredAt: null }];
  vi.clearAllMocks();
});
afterEach(() => cleanup());

async function renderTab() {
  const { default: RunnersSettingsTab } = await import('@/modules/settings/tabs/RunnersSettingsTab');
  render(<RunnersSettingsTab />);
  await screen.findByText(`sudo sh install-builder.sh --key '${SERVER_KEY}'`);
}

test('shows the install command for each role with the server key', async () => {
  await renderTab();
  expect(screen.getByText(`sudo sh install-tester.sh --key '${SERVER_KEY}'`)).toBeTruthy();
  // Runners from the server's settings file cannot be removed from the page.
  expect(await screen.findByText('from /etc/default/linkcli')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
});

test('a pasted line is checked, the address can be corrected, and the runner is added', async () => {
  await renderTab();
  fireEvent.change(screen.getByLabelText('Runner registration'), { target: { value: REGISTRATION } });
  fireEvent.click(screen.getByRole('button', { name: 'Check' }));
  expect(await screen.findByText('homepc-builder')).toBeTruthy();
  expect(api.registerRunner).toHaveBeenLastCalledWith(REGISTRATION, { host: undefined, dryRun: true });

  const address = screen.getByDisplayValue('100.64.0.156');
  fireEvent.change(address, { target: { value: 'homepc.tailnet.ts.net' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add runner' }));

  expect(await screen.findByText(/Added homepc-builder/)).toBeTruthy();
  expect(api.registerRunner).toHaveBeenLastCalledWith(REGISTRATION, { host: 'homepc.tailnet.ts.net' });
  // The list was fetched again and shows the new runner with a remove button.
  await waitFor(() => expect(screen.getByText('linkcli-builder@homepc.tailnet.ts.net:/srv/linkcli/builder')).toBeTruthy());

  fireEvent.click(screen.getByRole('button', { name: /Remove/ }));
  fireEvent.click(screen.getByRole('button', { name: /Really remove/ }));
  await waitFor(() => expect(api.removeRunner).toHaveBeenCalledWith('homepc-builder'));
  await waitFor(() => expect(screen.queryByText('linkcli-builder@homepc.tailnet.ts.net:/srv/linkcli/builder')).toBeNull());
});

test('an uploaded file is checked like a pasted line; a bad one shows the server error', async () => {
  await renderTab();
  const input = screen.getByTestId('runner-registration-file') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File([`${REGISTRATION}\n`], 'linkcli-runner-homepc-builder.txt', { type: 'text/plain' })] } });
  expect(await screen.findByText('homepc-builder')).toBeTruthy();

  fireEvent.change(screen.getByLabelText('Runner registration'), { target: { value: 'ssh-ed25519 AAAA' } });
  fireEvent.click(screen.getByRole('button', { name: 'Check' }));
  expect(await screen.findByText('Not a runner registration')).toBeTruthy();
});
