import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useStalledSessionRecovery } from '@/modules/chat/hooks/useStalledSessionRecovery';
import { CHAT_CATCH_UP_REQUESTED_EVENT } from '@/shared/constants';
import type { ServerEvent } from '@/shared/types';

function createBus() {
  const listeners = new Set<(event: ServerEvent) => void>();
  return {
    subscribe: (listener: (event: ServerEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (event: ServerEvent) => listeners.forEach((listener) => listener(event)),
  };
}

describe('useStalledSessionRecovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('catches up once a running session has been silent for a minute', () => {
    const bus = createBus();
    const onRecover = vi.fn();
    renderHook(() => useStalledSessionRecovery({ sessionId: 's1', isProcessing: true, subscribe: bus.subscribe, onRecover }));

    act(() => { vi.advanceTimersByTime(50_000); });
    expect(onRecover).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(20_000); });
    expect(onRecover).toHaveBeenCalledTimes(1);
    // Not again right away: the next attempt waits another silent minute.
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(onRecover).toHaveBeenCalledTimes(1);
  });

  it('stays quiet while events for the session keep arriving', () => {
    const bus = createBus();
    const onRecover = vi.fn();
    renderHook(() => useStalledSessionRecovery({ sessionId: 's1', isProcessing: true, subscribe: bus.subscribe, onRecover }));

    for (let i = 0; i < 6; i += 1) {
      act(() => {
        vi.advanceTimersByTime(30_000);
        bus.emit({ kind: 'stream_delta', sessionId: 's1' });
      });
    }
    expect(onRecover).not.toHaveBeenCalled();
  });

  it('ignores other sessions and idle sessions', () => {
    const bus = createBus();
    const onRecover = vi.fn();
    const { rerender } = renderHook(
      ({ isProcessing }) => useStalledSessionRecovery({ sessionId: 's1', isProcessing, subscribe: bus.subscribe, onRecover }),
      { initialProps: { isProcessing: false } },
    );
    act(() => { vi.advanceTimersByTime(120_000); });
    expect(onRecover).not.toHaveBeenCalled();

    rerender({ isProcessing: true });
    act(() => {
      vi.advanceTimersByTime(30_000);
      bus.emit({ kind: 'stream_delta', sessionId: 'other' });
      vi.advanceTimersByTime(40_000);
    });
    expect(onRecover).toHaveBeenCalledTimes(1);
  });

  it('catches up on demand from the refresh button, even when idle', () => {
    const bus = createBus();
    const onRecover = vi.fn();
    const { unmount } = renderHook(() => useStalledSessionRecovery({ sessionId: 's1', isProcessing: false, subscribe: bus.subscribe, onRecover }));

    act(() => { window.dispatchEvent(new Event(CHAT_CATCH_UP_REQUESTED_EVENT)); });
    expect(onRecover).toHaveBeenCalledTimes(1);
    unmount();
    window.dispatchEvent(new Event(CHAT_CATCH_UP_REQUESTED_EVENT));
    expect(onRecover).toHaveBeenCalledTimes(1);
  });
});
