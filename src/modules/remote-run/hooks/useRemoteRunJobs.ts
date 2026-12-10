import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { RemoteRunJob } from '@/shared/types';

const LIST_POLL_MS = 3000;
const ACTIVE_POLL_MS = 1500;
// The panel keeps at most this much of a job's output in memory.
const MAXIMUM_LOG_CHARS = 2_000_000;

const isFinished = (job: RemoteRunJob | undefined) =>
  Boolean(job && ['succeeded', 'failed', 'cancelled', 'lost'].includes(job.status));

type JobLog = { jobId: string; text: string; offset: number; totalBytes: number };

/**
 * The Remote Run panel's data: the project's jobs and the selected job's
 * output, polled while the panel is visible (faster while something runs).
 * The output is read incrementally from the byte offset already shown.
 */
export function useRemoteRunJobs(projectId: string | null, isVisible: boolean) {
  const [jobs, setJobs] = useState<RemoteRunJob[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [log, setLog] = useState<JobLog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const logRef = useRef<JobLog | null>(null);
  logRef.current = log;

  const refreshJobs = useCallback(async () => {
    if (!projectId) return;
    try {
      const response = await api.remoteRun.jobs(projectId);
      const data = await response.json() as { jobs?: RemoteRunJob[]; error?: string };
      if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
      setJobs(data.jobs ?? []);
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    }
  }, [projectId]);

  useEffect(() => {
    setJobs([]);
    setSelectedJobId(null);
  }, [projectId]);

  const anyActive = jobs.some((job) => !isFinished(job));
  useEffect(() => {
    if (!isVisible || !projectId) return undefined;
    void refreshJobs();
    const timer = setInterval(() => void refreshJobs(), anyActive ? ACTIVE_POLL_MS : LIST_POLL_MS);
    return () => clearInterval(timer);
  }, [isVisible, projectId, anyActive, refreshJobs]);

  // Follow the newest job until the user picks one.
  const effectiveJobId = selectedJobId ?? jobs[0]?.jobId ?? null;
  const selectedJob = jobs.find((job) => job.jobId === effectiveJobId);

  const fetchLog = useCallback(async (jobId: string) => {
    const current = logRef.current?.jobId === jobId ? logRef.current : { jobId, text: '', offset: 0, totalBytes: 0 };
    const response = await api.remoteRun.log(jobId, current.offset);
    if (!response.ok) return;
    const data = await response.json() as { log?: { text: string; nextOffset: number; totalBytes: number } | null };
    if (!data.log) return;
    const nextLog = data.log;
    setLog((previous) => {
      const base = previous?.jobId === jobId ? previous : current;
      // A stale reply (the offset moved on meanwhile) is dropped.
      if (base.offset !== current.offset) return previous;
      const text = (base.text + nextLog.text).slice(-MAXIMUM_LOG_CHARS);
      return { jobId, text, offset: nextLog.nextOffset, totalBytes: nextLog.totalBytes };
    });
  }, []);

  const selectedFinished = isFinished(selectedJob);
  const logComplete = Boolean(log && log.jobId === effectiveJobId && log.offset >= log.totalBytes);
  useEffect(() => {
    if (!isVisible || !effectiveJobId) return undefined;
    if (log?.jobId !== effectiveJobId) {
      setLog({ jobId: effectiveJobId, text: '', offset: 0, totalBytes: 0 });
    }
    void fetchLog(effectiveJobId);
    if (selectedFinished && logComplete) return undefined;
    const timer = setInterval(() => void fetchLog(effectiveJobId), ACTIVE_POLL_MS);
    return () => clearInterval(timer);
    // `log` is read through logRef; listing it would restart polling on every chunk.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVisible, effectiveJobId, selectedFinished, logComplete, fetchLog]);

  const submit = useCallback(async (command: string, runner?: string) => {
    if (!projectId) return false;
    const response = await api.remoteRun.submit(projectId, command, runner);
    const data = await response.json() as { job?: RemoteRunJob; error?: string };
    if (!response.ok || !data.job) {
      setError(data.error ?? `HTTP ${response.status}`);
      return false;
    }
    setError(null);
    setSelectedJobId(data.job.jobId);
    await refreshJobs();
    return true;
  }, [projectId, refreshJobs]);

  const cancel = useCallback(async (jobId: string) => {
    await api.remoteRun.cancel(jobId);
    await refreshJobs();
  }, [refreshJobs]);

  return {
    jobs,
    selectedJob,
    selectJob: setSelectedJobId,
    logText: log?.jobId === effectiveJobId ? log.text : '',
    error,
    submit,
    cancel,
  };
}
