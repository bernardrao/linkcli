import { ChevronRight } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useChannelEvents } from '@/modules/channel/hooks/useChannelEvents';
import type { ChannelEvent, ChannelRole } from '@/shared/types';
import { cn } from '@/shared/utils';

const ROLE_STYLES: Record<ChannelRole, string> = {
  architect: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
  builder: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  tester: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  decider: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  system: 'bg-muted text-muted-foreground',
};

const ROLE_BORDERS: Record<ChannelRole, string> = {
  architect: 'border-l-violet-500',
  builder: 'border-l-sky-500',
  tester: 'border-l-amber-500',
  decider: 'border-l-emerald-500',
  system: 'border-l-border',
};

const STATUS_STYLES: Record<string, string> = {
  succeeded: 'text-emerald-700 dark:text-emerald-300',
  failed: 'text-red-700 dark:text-red-300',
  lost: 'text-amber-700 dark:text-amber-300',
};

type EventGroup = { key: string; events: ChannelEvent[] };

/** One group per piece of work (same correlationId), in the order each started. */
function groupEvents(events: ChannelEvent[]): EventGroup[] {
  const groups: EventGroup[] = [];
  const byKey = new Map<string, EventGroup>();
  for (const event of events) {
    const key = event.correlationId ?? `seq:${event.seq}`;
    let group = byKey.get(key);
    if (group === undefined) {
      group = { key, events: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.events.push(event);
  }
  return groups;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const numberOrNull = (value: unknown): number | null => (typeof value === 'number' ? value : null);
const find = (group: EventGroup, kind: string) => group.events.find((event) => event.kind === kind);

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatDuration(ms: number | null): string {
  if (ms === null) return '';
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function summarize(value: unknown, limit = 300): string {
  if (value === null || value === undefined) return '';
  let result: string;
  if (typeof value === 'string') result = value;
  else {
    const record = value as Record<string, unknown>;
    // The fields that say what a tool call does, before falling back to JSON.
    const headline = text(record.command) || text(record.file_path) || text(record.path) || text(record.url) || text(record.pattern);
    result = headline || JSON.stringify(value);
  }
  return result.length > limit ? `${result.slice(0, limit)}…` : result;
}

function RoleBadge({ role }: { role: ChannelRole }) {
  const { t } = useTranslation('common');
  return (
    <span className={cn('rounded px-1.5 py-0.5 text-[11px] font-medium', ROLE_STYLES[role] ?? ROLE_STYLES.system)}>
      {t(`channel.roles.${role}`, { defaultValue: role })}
    </span>
  );
}

/**
 * One entry of a card: who wrote it, when and from which machine on a header
 * row, and what it says below at the card's full width (phones are narrow).
 */
function EventLine({ event, children }: { event: ChannelEvent; children: ReactNode }) {
  return (
    <div className="py-1 text-sm">
      <div className="flex items-center gap-2">
        <RoleBadge role={event.fromRole} />
        <span className="ml-auto truncate text-xs text-muted-foreground" title={`#${event.seq}`}>
          {formatTime(event.ts)}{event.fromNode ? ` · ${event.fromNode}` : ''}
        </span>
      </div>
      <div className="mt-0.5 break-words">{children}</div>
    </div>
  );
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return '?';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

type MailFileView = { name: string; size: number | null; sha256: string };

function mailFiles(value: unknown): MailFileView[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
    .map((entry) => ({ name: text(entry.name), size: numberOrNull(entry.size), sha256: text(entry.sha256) }));
}

/** The files a step sent: name, size and the start of the sha256 (the full hash on hover). */
function MailFileList({ files }: { files: MailFileView[] }) {
  return (
    <ul className="mt-0.5 space-y-0.5 text-xs">
      {files.map((file) => (
        <li key={file.name} className="flex flex-wrap gap-x-2 font-mono">
          <span className="break-all">{file.name}</span>
          <span className="text-muted-foreground">{formatBytes(file.size)}</span>
          <span className="text-muted-foreground" title={file.sha256}>sha256 {file.sha256.slice(0, 12)}…</span>
        </li>
      ))}
    </ul>
  );
}

function JobCard({ group }: { group: EventGroup }) {
  const { t } = useTranslation('common');
  const [showOutput, setShowOutput] = useState(false);
  const requested = find(group, 'job.requested');
  const started = find(group, 'job.started');
  const finished = find(group, 'job.finished');
  // Pipeline steps: the mailbox (D6) and the builder's conclusion.
  const received = find(group, 'mail.received');
  const sent = find(group, 'mail.sent');
  const buildResult = find(group, 'build.result');
  const sentFiles = mailFiles(sent?.body.files);
  const first = requested ?? group.events[0];
  const request = requested?.body ?? {};
  const approval = request.approval && typeof request.approval === 'object' ? request.approval as Record<string, unknown> : null;
  const result = finished?.body ?? {};
  const status = text(result.status);
  const exitCode = numberOrNull(result.exitCode);
  const outputTail = text(result.outputTail);
  const command = text(request.command) || text(started?.body.command);

  return (
    <div className={cn('rounded-md border border-l-4 border-border bg-card p-3', ROLE_BORDERS[first.fromRole])}>
      <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground">
        <span className="font-medium uppercase tracking-wide">{t('channel.job')}</span>
        {text(request.runner) && <span>→ {text(request.runner)}</span>}
      </div>
      {command && <pre className="mb-2 whitespace-pre-wrap break-all rounded bg-muted px-2 py-1 font-mono text-xs">{command}</pre>}
      {requested && (
        <EventLine event={requested}>
          {t('channel.jobRequested')}
          {approval?.auto
            ? ` · ${t('channel.autoApproved', { plan: text(approval.planId).slice(0, 8) || '?' })}`
            : approval
            ? ` · ${t('channel.approvedBy', { user: text(approval.answeredBy) || '?', device: text(approval.device) || '?' })}${text(approval.ts) ? ` (${formatTime(text(approval.ts))})` : ''}`
            : ` · ${t('channel.noApproval')}`}
        </EventLine>
      )}
      {started && <EventLine event={started}>{t('channel.jobStarted')}</EventLine>}
      {received && (
        <EventLine event={received}>
          {t('channel.mailReceived', {
            count: numberOrNull(received.body.files) ?? 0,
            size: formatBytes(numberOrNull(received.body.totalBytes)),
          })}
        </EventLine>
      )}
      {finished && (
        <EventLine event={finished}>
          <span className={cn('font-medium', STATUS_STYLES[status])}>{t(`channel.status.${status}`, { defaultValue: status })}</span>
          {exitCode !== null && ` · ${t('channel.exitCode', { code: exitCode })}`}
          {numberOrNull(result.durationMs) !== null && ` · ${formatDuration(numberOrNull(result.durationMs))}`}
          {text(result.error) && <span className="block text-xs text-red-700 dark:text-red-300">{text(result.error)}</span>}
        </EventLine>
      )}
      {sent && (
        <EventLine event={sent}>
          {t('channel.mailSent', {
            count: sentFiles.length,
            size: formatBytes(numberOrNull(sent.body.totalBytes)),
            to: t(`channel.roles.${text(sent.body.toRole)}`, { defaultValue: text(sent.body.toRole) || '?' }),
          })}
          <MailFileList files={sentFiles} />
        </EventLine>
      )}
      {buildResult && (
        <EventLine event={buildResult}>
          {t('channel.buildResult', {
            status: t(`channel.status.${text(buildResult.body.status)}`, { defaultValue: text(buildResult.body.status) }),
            count: mailFiles(buildResult.body.artifacts).length,
          })}
        </EventLine>
      )}
      {!finished && <p className="py-0.5 text-xs text-muted-foreground">{t('channel.inProgress')}</p>}
      {outputTail && (
        <div className="mt-1">
          <button
            type="button"
            onClick={() => setShowOutput((value) => !value)}
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            aria-expanded={showOutput}
          >
            <ChevronRight className={cn('h-3 w-3 transition-transform', showOutput && 'rotate-90')} />
            {t('channel.outputTail')}
          </button>
          {showOutput && (
            <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-muted px-2 py-1 font-mono text-xs">{outputTail}</pre>
          )}
        </div>
      )}
    </div>
  );
}

function InputCard({ group }: { group: EventGroup }) {
  const { t } = useTranslation('common');
  const requested = find(group, 'input.requested');
  const answered = find(group, 'input.answered');
  const cancelled = find(group, 'input.cancelled');
  // Allowed after a server restart: whether the new turn that redoes the step started.
  const retried = find(group, 'input.retried');
  const first = requested ?? group.events[0];
  const toolName = text(first.body.toolName);
  const input = summarize(requested?.body.input ?? answered?.body.input);

  return (
    <div className={cn('rounded-md border border-l-4 border-border bg-card p-3', ROLE_BORDERS[first.fromRole])}>
      <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground">
        <span className="font-medium uppercase tracking-wide">{t('channel.input')}</span>
        {toolName && <span className="font-mono">{toolName}</span>}
      </div>
      {input && <pre className="mb-2 whitespace-pre-wrap break-all rounded bg-muted px-2 py-1 font-mono text-xs">{input}</pre>}
      {requested && (
        <EventLine event={requested}>
          {t('channel.inputRequested')}
          {text(requested.body.reason) && <span className="block text-xs text-muted-foreground">{text(requested.body.reason)}</span>}
        </EventLine>
      )}
      {answered && (
        <EventLine event={answered}>
          <span className={cn('font-medium', answered.body.allow ? STATUS_STYLES.succeeded : STATUS_STYLES.failed)}>
            {answered.body.allow ? t('channel.allowed') : t('channel.denied')}
          </span>
          {` · ${t('channel.answeredBy', { user: text(answered.body.answeredBy) || '?', device: text(answered.body.device) || '?' })}`}
          {text(answered.body.reason) && <span className="block text-xs text-muted-foreground">{t('channel.reasonLabel', { reason: text(answered.body.reason) })}</span>}
        </EventLine>
      )}
      {retried && (
        <EventLine event={retried}>
          {retried.body.started
            ? t('channel.retried')
            : t('channel.retryFailed', { error: text(retried.body.error) || '?' })}
        </EventLine>
      )}
      {cancelled && <EventLine event={cancelled}>{t('channel.cancelled', { reason: text(cancelled.body.reason) })}</EventLine>}
      {!answered && !cancelled && <p className="py-0.5 text-xs text-amber-700 dark:text-amber-300">{t('channel.waiting')}</p>}
    </div>
  );
}

/**
 * A work plan: approved (goal, scope, steps, run budget) or rejected with the
 * reason, followed by each pipeline run it let through without asking.
 */
function PlanCard({ group }: { group: EventGroup }) {
  const { t } = useTranslation('common');
  const approved = find(group, 'plan.approved');
  const rejected = find(group, 'plan.rejected');
  const autoRuns = group.events.filter((event) => event.kind === 'job.auto_approved');
  const first = group.events[0];
  const body = (approved ?? rejected ?? first).body;
  const scope = Array.isArray(body.scope) ? body.scope.filter((entry): entry is string => typeof entry === 'string') : [];
  const steps = Array.isArray(body.steps)
    ? body.steps.map((entry) => (entry && typeof entry === 'object' ? text((entry as Record<string, unknown>).name) : '')).filter(Boolean)
    : [];

  return (
    <div className={cn('rounded-md border border-l-4 border-border bg-card p-3', ROLE_BORDERS[first.fromRole])} data-testid="channel-plan-card">
      <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground">
        <span className="font-medium uppercase tracking-wide">{t('channel.plan')}</span>
        {text(body.planId) && <span className="font-mono">{text(body.planId).slice(0, 8)}</span>}
      </div>
      {text(body.goal) && <p className="mb-1 whitespace-pre-wrap break-words text-sm font-medium">{text(body.goal)}</p>}
      {scope.length > 0 && <p className="mb-1 text-xs text-muted-foreground">{t('channel.planScope', { scope: scope.join(', ') })}</p>}
      {approved && (
        <EventLine event={approved}>
          <span className={cn('font-medium', STATUS_STYLES.succeeded)}>{t('channel.planApproved')}</span>
          {` · ${t('channel.planBudget', { steps: steps.join(' → ') || '?', runs: numberOrNull(body.maxRuns) ?? '?' })}`}
          {text(body.expiresAt) && <span className="block text-xs text-muted-foreground">{t('channel.planUntil', { time: formatTime(text(body.expiresAt)) })}</span>}
        </EventLine>
      )}
      {rejected && (
        <EventLine event={rejected}>
          <span className={cn('font-medium', STATUS_STYLES.failed)}>{t('channel.planRejected')}</span>
          {text(rejected.body.reason) && <span className="block text-xs text-muted-foreground">{t('channel.reasonLabel', { reason: text(rejected.body.reason) })}</span>}
        </EventLine>
      )}
      {autoRuns.map((event) => (
        <EventLine key={event.seq} event={event}>
          {t('channel.planRun', { run: numberOrNull(event.body.run) ?? '?', max: numberOrNull(event.body.maxRuns) ?? '?' })}
          {text(event.body.commit) && <code className="ml-1 rounded bg-muted px-1 font-mono text-xs">{text(event.body.commit).slice(0, 12)}</code>}
        </EventLine>
      ))}
    </div>
  );
}

/** The person's verdict on a finished pipeline: approved, or sent back with the reason the architect got. */
function DecisionCard({ group }: { group: EventGroup }) {
  const { t } = useTranslation('common');
  return (
    <div className={cn('rounded-md border border-l-4 border-border bg-card p-3', ROLE_BORDERS[group.events[0].fromRole])} data-testid="channel-decision-card">
      <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground">
        <span className="font-medium uppercase tracking-wide">{t('channel.decision')}</span>
        {text(group.events[0].body.commit) && <code className="font-mono">{text(group.events[0].body.commit).slice(0, 12)}</code>}
      </div>
      {group.events.map((event) => {
        const approved = event.body.verdict === 'approved';
        return (
          <EventLine key={event.seq} event={event}>
            <span className={cn('font-medium', approved ? STATUS_STYLES.succeeded : STATUS_STYLES.failed)}>
              {approved ? t('channel.decisionApproved') : t('channel.decisionRejected')}
            </span>
            {text(event.body.reason) && <span className="block text-xs text-muted-foreground">{t('channel.reasonLabel', { reason: text(event.body.reason) })}</span>}
          </EventLine>
        );
      })}
    </div>
  );
}

function OtherCard({ group }: { group: EventGroup }) {
  return (
    <div className={cn('rounded-md border border-l-4 border-border bg-card p-3', ROLE_BORDERS[group.events[0].fromRole])}>
      {group.events.map((event) => (
        <EventLine key={event.seq} event={event}>
          <span className="font-mono text-xs">{event.kind}</span>
          <span className="block text-xs text-muted-foreground">{summarize(event.body)}</span>
        </EventLine>
      ))}
    </div>
  );
}

function GroupCard({ group }: { group: EventGroup }) {
  const kind = group.events[0].kind;
  if (kind.startsWith('plan.') || kind === 'job.auto_approved') return <PlanCard group={group} />;
  if (kind.startsWith('job.')) return <JobCard group={group} />;
  if (kind.startsWith('input.')) return <InputCard group={group} />;
  if (kind === 'decision') return <DecisionCard group={group} />;
  return <OtherCard group={group} />;
}

type ChannelTimelineProps = {
  sessionId: string | null;
  isVisible: boolean;
};

/**
 * Used by the project workspace's Channel tab: the selected session's channel
 * log as a collaboration record — each Remote Run job and each permission request
 * folded into one card (work plans and decisions too), every line tagged with the role that wrote it, when,
 * and from which machine. Follows new events live.
 */
export function ChannelTimeline({ sessionId, isVisible }: ChannelTimelineProps) {
  const { t } = useTranslation('common');
  const { events, loaded, error } = useChannelEvents(sessionId, isVisible);
  const groups = groupEvents(events);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);

  useEffect(() => {
    const element = scrollRef.current;
    if (element && stickToBottomRef.current) element.scrollTop = element.scrollHeight;
  }, [events, isVisible]);

  if (!sessionId) {
    return <p className="p-4 text-sm text-muted-foreground">{t('channel.noSession')}</p>;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {error && <div className="border-b border-border bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-300">{error}</div>}
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const element = event.currentTarget;
          stickToBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
        }}
        className="min-h-0 flex-1 overflow-y-auto p-3"
      >
        {groups.length === 0 ? (
          <p className="text-sm text-muted-foreground">{loaded ? t('channel.empty') : t('channel.loading')}</p>
        ) : (
          <div className="mx-auto flex max-w-3xl flex-col gap-2">
            {groups.map((group) => <GroupCard key={group.key} group={group} />)}
          </div>
        )}
      </div>
    </div>
  );
}
