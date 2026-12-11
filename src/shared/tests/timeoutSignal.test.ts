import { afterEach, describe, expect, it, vi } from 'vitest';

import { timeoutSignal } from '@/shared/utils';

describe('timeoutSignal', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('aborts with a TimeoutError when AbortSignal.timeout is missing (Safari 15)', () => {
    vi.useFakeTimers();
    const original = AbortSignal.timeout;
    // Simulate a browser without AbortSignal.timeout.
    (AbortSignal as { timeout?: unknown }).timeout = undefined;
    try {
      const signal = timeoutSignal(1000);
      expect(signal.aborted).toBe(false);
      vi.advanceTimersByTime(999);
      expect(signal.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(signal.aborted).toBe(true);
      expect((signal.reason as DOMException).name).toBe('TimeoutError');
    } finally {
      AbortSignal.timeout = original;
    }
  });

  it('uses AbortSignal.timeout when the browser has it', () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    timeoutSignal(5);
    expect(spy).toHaveBeenCalledWith(5);
  });
});
