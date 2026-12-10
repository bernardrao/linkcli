import { fireEvent, render, screen } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import SidebarFooter from '@/modules/sidebar/SidebarFooter';

const logout = vi.fn();
let currentUser: { id: number; username: string } | null = { id: 1, username: 'alice' };

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({ user: currentUser, logout }),
}));

vi.mock('@/modules/command-palette', () => ({
  usePaletteOps: () => ({ openQuickSettings: vi.fn() }),
}));

const t = ((key: string) => key) as unknown as TFunction;

function renderFooter() {
  return render(
    <SidebarFooter
      updateAvailable={false}
      restartRequired={false}
      releaseInfo={null}
      latestVersion={null}
      currentVersion="26.1209.1617"
      onShowVersionModal={vi.fn()}
      onShowSettings={vi.fn()}
      t={t}
    />,
  );
}

describe('SidebarFooter logout', () => {
  beforeEach(() => {
    currentUser = { id: 1, username: 'alice' };
    logout.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs out after the user confirms', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderFooter();

    // Desktop and mobile layouts each render one button.
    const buttons = screen.getAllByRole('button', { name: 'actions.logout (alice)' });
    expect(buttons).toHaveLength(2);

    fireEvent.click(buttons[0]);
    expect(window.confirm).toHaveBeenCalledWith('actions.logoutConfirm');
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it('stays signed in when the confirmation is cancelled', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderFooter();

    fireEvent.click(screen.getAllByRole('button', { name: 'actions.logout (alice)' })[1]);
    expect(logout).not.toHaveBeenCalled();
  });

  it('shows no logout button without a signed-in user', () => {
    currentUser = null;
    renderFooter();

    expect(screen.queryByRole('button', { name: /actions\.logout/ })).toBeNull();
  });
});
