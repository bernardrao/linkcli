import { useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type { RemoteRunRunners } from '@/shared/types';

const NO_RUNNERS: RemoteRunRunners = { enabled: false, defaultRunner: null, runners: [] };

// The runner list changes only when one is added or removed on the settings
// page (or the server restarts), so one request serves every component until
// refreshRemoteRunRunners() asks again.
let runnersRequest: Promise<RemoteRunRunners> | null = null;
const subscribers = new Set<(runners: RemoteRunRunners) => void>();

function loadRunners(): Promise<RemoteRunRunners> {
  runnersRequest ??= api.remoteRun.runners()
    .then(async (response) => (response.ok ? (await response.json()) as RemoteRunRunners : NO_RUNNERS))
    .catch(() => {
      // Let a later mount try again rather than caching a network blip.
      runnersRequest = null;
      return NO_RUNNERS;
    });
  return runnersRequest;
}

/** Used by the Runners settings after adding or removing a runner, so the Runner tab and pickers follow. */
export async function refreshRemoteRunRunners(): Promise<void> {
  runnersRequest = null;
  const loaded = await loadRunners();
  for (const subscriber of subscribers) subscriber(loaded);
}

/** Used by the project workspace (whether to show the Runner tab), the Remote Run panel (the runner picker) and the Runners settings. */
export function useRemoteRunRunners(): RemoteRunRunners {
  const [runners, setRunners] = useState<RemoteRunRunners>(NO_RUNNERS);
  useEffect(() => {
    let cancelled = false;
    void loadRunners().then((loaded) => {
      if (!cancelled) setRunners(loaded);
    });
    subscribers.add(setRunners);
    return () => {
      cancelled = true;
      subscribers.delete(setRunners);
    };
  }, []);
  return runners;
}
