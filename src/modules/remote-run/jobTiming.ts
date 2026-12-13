import type { RemoteRunJob } from '@/shared/types';

/** i18next's t, narrowed to what these helpers use. */
export type Translate = (key: string, options?: Record<string, unknown>) => string;

/** Used by RemoteRunPanel: a job that has ended, whatever the outcome. */
export const isFinished = (job: RemoteRunJob) => ['succeeded', 'failed', 'cancelled', 'lost'].includes(job.status);

/** "0.8s", "13s", "4m 41s": tenths only while short, where they still say something. */
function formatSpan(fromIso: string | null, toMs: number | null): string | null {
  if (!fromIso || toMs === null) return null;
  const milliseconds = Math.max(0, toMs - Date.parse(fromIso));
  if (milliseconds < 10_000) return `${(milliseconds / 1000).toFixed(1)}s`;
  const seconds = Math.round(milliseconds / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const toMs = (iso: string | null) => (iso ? Date.parse(iso) : null);

/**
 * Used by RemoteRunPanel's job header. Where the time went. While the job is going: the phase it is in and how long
 * it has been there (plus, when queued, how many of the project's jobs are
 * ahead). Once it ended: the total, split into queue wait, sync and run. Jobs
 * from before the sync start was recorded show only the total and the run.
 */
export function describeJobTiming(job: RemoteRunJob, jobs: RemoteRunJob[], nowMs: number, t: Translate): string[] {
  if (job.status === 'queued') {
    const ahead = jobs.filter(
      (other) => other.jobId !== job.jobId && !isFinished(other) && other.createdAt < job.createdAt,
    ).length;
    const parts = [t('remoteRun.phase.queued', { time: formatSpan(job.createdAt, nowMs) })];
    if (ahead > 0) parts.push(t('remoteRun.phase.ahead', { count: ahead }));
    return parts;
  }
  if (job.status === 'syncing') {
    return [t('remoteRun.phase.syncing', { time: formatSpan(job.syncStartedAt ?? job.createdAt, nowMs) })];
  }
  if (job.status === 'running') {
    return [t('remoteRun.phase.running', { time: formatSpan(job.startedAt, nowMs) })];
  }
  const end = toMs(job.finishedAt);
  const parts: string[] = [];
  const total = formatSpan(job.createdAt, end);
  if (total) parts.push(t('remoteRun.phase.total', { time: total }));
  if (job.syncStartedAt) {
    parts.push(t('remoteRun.phase.wait', { time: formatSpan(job.createdAt, toMs(job.syncStartedAt)) }));
    const sync = formatSpan(job.syncStartedAt, toMs(job.startedAt) ?? end);
    if (sync) parts.push(t('remoteRun.phase.sync', { time: sync }));
  }
  const run = formatSpan(job.startedAt, end);
  if (run) parts.push(t('remoteRun.phase.run', { time: run }));
  return parts;
}
