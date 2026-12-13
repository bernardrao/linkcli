import { Play, Square } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useRemoteRunJobs } from '@/modules/remote-run/hooks/useRemoteRunJobs';
import { useRemoteRunRunners } from '@/modules/remote-run/hooks/useRemoteRunRunners';
import { describeJobTiming, isFinished, type Translate } from '@/modules/remote-run/jobTiming';
import { Button, Input } from '@/shared/ui';
import type { Project, RemoteRunJob } from '@/shared/types';
import { cn } from '@/shared/utils';

const STATUS_STYLES: Record<RemoteRunJob['status'], string> = {
  queued: 'bg-muted text-muted-foreground',
  syncing: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  running: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  succeeded: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  failed: 'bg-red-500/15 text-red-700 dark:text-red-300',
  cancelled: 'bg-muted text-muted-foreground',
  lost: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
};

function formatTime(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** The text in the output box before any output arrives. */
/** "build @ 1a2b3c4" for a pipeline step (pipeline_submit), nothing for a plain job. */
function PipelineBadge({ job }: { job: RemoteRunJob }) {
  if (!job.pipelineStep) return null;
  return (
    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground" title={job.commit ?? undefined}>
      {job.pipelineStep}{job.commit ? ` @ ${job.commit.slice(0, 7)}` : ''}
    </span>
  );
}

function placeholderFor(job: RemoteRunJob, t: Translate): string {
  if (isFinished(job)) return t('remoteRun.noOutput');
  if (job.status === 'queued') return t('remoteRun.waitingInQueue');
  if (job.status === 'syncing') return t('remoteRun.syncingProject');
  return t('remoteRun.waitingForOutput');
}

type RemoteRunPanelProps = {
  selectedProject: Project;
  isVisible: boolean;
};

/**
 * Used by the project workspace's Runner tab: the project's Remote Run jobs
 * (started by Claude's remote_run tool or from here), the selected job's live
 * output, and a box to run a command on a runner by hand.
 */
export function RemoteRunPanel({ selectedProject, isVisible }: RemoteRunPanelProps) {
  const { t } = useTranslation('common');
  const { runners, defaultRunner } = useRemoteRunRunners();
  const { jobs, selectedJob, selectJob, logText, error, submit, cancel } = useRemoteRunJobs(selectedProject.projectId, isVisible);
  const [command, setCommand] = useState('');
  const [runner, setRunner] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const logRef = useRef<HTMLPreElement>(null);
  const stickToBottomRef = useRef(true);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const selectedIsLive = Boolean(selectedJob && !isFinished(selectedJob));

  // Tick once a second while the selected job is going, so its phase timer moves.
  useEffect(() => {
    if (!selectedIsLive || !isVisible) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [selectedIsLive, isVisible]);

  useEffect(() => {
    const element = logRef.current;
    if (element && stickToBottomRef.current) element.scrollTop = element.scrollHeight;
  }, [logText]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!command.trim() || submitting) return;
    setSubmitting(true);
    try {
      if (await submit(command.trim(), runner || undefined)) {
        stickToBottomRef.current = true;
        setCommand('');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <form onSubmit={handleSubmit} className="flex flex-wrap items-center gap-2 border-b border-border p-3">
        {runners.length > 1 && (
          <select
            value={runner}
            onChange={(event) => setRunner(event.target.value)}
            className="h-9 rounded-md border border-input bg-background px-2 text-sm"
            aria-label={t('remoteRun.runner')}
          >
            <option value="">{t('remoteRun.defaultRunner', { name: defaultRunner ?? '' })}</option>
            {runners.map((entry) => (
              <option key={entry.name} value={entry.name}>{entry.role ? `${entry.name} (${entry.role})` : entry.name}</option>
            ))}
          </select>
        )}
        <Input
          value={command}
          onChange={(event) => setCommand(event.target.value)}
          placeholder={t('remoteRun.commandPlaceholder', { name: runners.length === 1 ? runners[0].name : (runner || defaultRunner || '') })}
          className="h-9 min-w-0 flex-1 font-mono text-sm"
          aria-label={t('remoteRun.command')}
        />
        <Button type="submit" size="sm" disabled={!command.trim() || submitting}>
          <Play />
          {t('remoteRun.run')}
        </Button>
      </form>

      {error && <div className="border-b border-border bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-300">{error}</div>}

      <div className="max-h-[35%] shrink-0 overflow-y-auto border-b border-border">
        {jobs.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">{t('remoteRun.empty')}</p>
        ) : (
          <ul>
            {jobs.map((job) => (
              <li key={job.jobId}>
                <button
                  type="button"
                  onClick={() => {
                    stickToBottomRef.current = true;
                    selectJob(job.jobId);
                  }}
                  className={cn(
                    'flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-accent',
                    selectedJob?.jobId === job.jobId && 'bg-accent',
                  )}
                >
                  <span className={cn('shrink-0 rounded px-1.5 py-0.5 text-xs font-medium', STATUS_STYLES[job.status])}>
                    {t(`remoteRun.status.${job.status}`)}{job.exitCode !== null && job.status !== 'succeeded' ? ` ${job.exitCode}` : ''}
                  </span>
                  <PipelineBadge job={job} />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs" title={job.command}>{job.command}</span>
                  <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">{job.runner}</span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{formatTime(job.createdAt)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {selectedJob && (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs text-muted-foreground">
            <PipelineBadge job={selectedJob} />
            <span className="font-mono text-foreground">{selectedJob.command}</span>
            <span>{t('remoteRun.onRunner', { name: selectedJob.runner })}</span>
            <span className="tabular-nums" data-testid="remote-run-timing">
              {describeJobTiming(selectedJob, jobs, nowMs, t).join(' · ')}
            </span>
            {selectedJob.note && <span className="text-amber-700 dark:text-amber-300">{selectedJob.note}</span>}
            {selectedJob.error && <span className="text-red-700 dark:text-red-300">{selectedJob.error}</span>}
            {!isFinished(selectedJob) && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="ml-auto h-7 px-2 text-xs"
                disabled={selectedJob.cancelRequested}
                onClick={() => void cancel(selectedJob.jobId)}
              >
                <Square />
                {t('remoteRun.cancel')}
              </Button>
            )}
          </div>
          <pre
            ref={logRef}
            onScroll={(event) => {
              const element = event.currentTarget;
              stickToBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
            }}
            className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all bg-muted/40 px-3 py-2 font-mono text-xs leading-relaxed"
          >
            {logText || placeholderFor(selectedJob, t)}
          </pre>
        </div>
      )}
    </div>
  );
}
