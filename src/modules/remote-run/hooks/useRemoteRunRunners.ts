import { useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type { RemoteRunRunners } from '@/shared/types';

const NO_RUNNERS: RemoteRunRunners = { enabled: false, defaultRunner: null, runners: [] };

// Runners come from the server's environment and only change with a restart,
// so one request serves every component for the life of the page.
let runnersRequest: Promise<RemoteRunRunners> | null = null;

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

/** Used by the project workspace (whether to show the Runner tab) and the Remote Run panel (the runner picker). */
export function useRemoteRunRunners(): RemoteRunRunners {
  const [runners, setRunners] = useState<RemoteRunRunners>(NO_RUNNERS);
  useEffect(() => {
    let cancelled = false;
    void loadRunners().then((loaded) => {
      if (!cancelled) setRunners(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return runners;
}
