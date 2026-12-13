import { useCallback, useEffect, useState } from 'react';

import { refreshRemoteRunRunners } from '@/modules/remote-run/hooks/useRemoteRunRunners';
import { api } from '@/shared/api';
import type { RemoteRunRegisteredRunner, RemoteRunServerKey } from '@/shared/types';

type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };

async function readJson<T>(response: Response): Promise<Outcome<T>> {
  const data = await response.json().catch(() => ({})) as T & { error?: string };
  return response.ok ? { ok: true, value: data } : { ok: false, error: data.error ?? `HTTP ${response.status}` };
}

const failure = (error: unknown): { ok: false; error: string } => ({ ok: false, error: error instanceof Error ? error.message : String(error) });

/**
 * Used by the Runners settings tab: the server's runner key (created on first
 * load), checking and adding a runner from its registration line, and
 * removing page-added runners. Changes refresh every runner list on the page.
 */
export function useRunnerRegistration() {
  const [serverKey, setServerKey] = useState<RemoteRunServerKey | null>(null);
  const [serverKeyError, setServerKeyError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api.remoteRun.serverKey()
      .then((response) => readJson<RemoteRunServerKey>(response))
      .catch(failure)
      .then((outcome) => {
        if (cancelled) return;
        if (outcome.ok) setServerKey(outcome.value);
        else setServerKeyError(outcome.error);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const check = useCallback(async (registration: string, host?: string): Promise<Outcome<RemoteRunRegisteredRunner>> => {
    try {
      const outcome = await readJson<{ runner: RemoteRunRegisteredRunner }>(
        await api.remoteRun.registerRunner(registration, { host, dryRun: true }),
      );
      return outcome.ok ? { ok: true, value: outcome.value.runner } : outcome;
    } catch (error) {
      return failure(error);
    }
  }, []);

  const register = useCallback(async (registration: string, host?: string): Promise<Outcome<RemoteRunRegisteredRunner>> => {
    try {
      const outcome = await readJson<{ runner: RemoteRunRegisteredRunner }>(await api.remoteRun.registerRunner(registration, { host }));
      if (!outcome.ok) return outcome;
      await refreshRemoteRunRunners();
      return { ok: true, value: outcome.value.runner };
    } catch (error) {
      return failure(error);
    }
  }, []);

  const remove = useCallback(async (name: string): Promise<Outcome<string>> => {
    try {
      const outcome = await readJson<{ removed: string }>(await api.remoteRun.removeRunner(name));
      if (!outcome.ok) return outcome;
      await refreshRemoteRunRunners();
      return { ok: true, value: outcome.value.removed };
    } catch (error) {
      return failure(error);
    }
  }, []);

  return { serverKey, serverKeyError, check, register, remove };
}
