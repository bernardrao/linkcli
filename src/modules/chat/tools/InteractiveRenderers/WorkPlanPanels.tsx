import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ClipboardCheckIcon, GavelIcon } from 'lucide-react';

import type { PermissionPanelProps } from '@/shared/types';
import { ReasonPrompt } from '@/shared/ui';
import { cn } from '@/shared/utils';
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRequest,
  ConfirmationTitle,
} from '@/modules/chat/composer/Confirmation';

type Record_ = Record<string, unknown>;

const asRecord = (value: unknown): Record_ => (value && typeof value === 'object' ? value as Record_ : {});
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const numberOrNull = (value: unknown): number | null => (typeof value === 'number' ? value : null);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);
const records = (value: unknown): Record_[] => (Array.isArray(value) ? value.filter((entry) => entry && typeof entry === 'object') as Record_[] : []);

const STATUS_STYLES: Record<string, string> = {
  succeeded: 'text-emerald-700 dark:text-emerald-300',
  failed: 'text-red-700 dark:text-red-300',
  lost: 'text-amber-700 dark:text-amber-300',
  cancelled: 'text-amber-700 dark:text-amber-300',
};

const formatSeconds = (seconds: number | null): string => {
  if (seconds === null) return '';
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

/**
 * Approve / reject buttons shared by both cards. Rejecting opens a box for the
 * reason, which goes back to the agent as the tool's answer. There is no
 * "always allow": each plan and each decision is answered by a person.
 */
function Answers({
  requestId,
  approveLabel,
  rejectLabel,
  canApprove,
  onDecision,
}: {
  requestId: string;
  approveLabel: string;
  rejectLabel: string;
  canApprove: boolean;
  onDecision: PermissionPanelProps['onDecision'];
}) {
  const { t } = useTranslation('chat');
  const [askingReason, setAskingReason] = useState(false);
  const reject = (reason: string) => {
    onDecision(requestId, reason
      ? { allow: false, reason, message: t('misc.userDeniedToolWithReason', { defaultValue: 'User denied tool use: {{reason}}', reason }) }
      : { allow: false, message: t('misc.userDeniedTool', { defaultValue: 'User denied tool use' }) });
  };

  if (askingReason) {
    return (
      <ReasonPrompt
        className="mt-2"
        placeholder={t('workPlan.reasonPlaceholder', { defaultValue: 'What should change? The agent will see this' })}
        confirmLabel={rejectLabel}
        cancelLabel={t('common:buttons.cancel', { defaultValue: 'Cancel' })}
        onConfirm={reject}
        onCancel={() => setAskingReason(false)}
      />
    );
  }
  return (
    <ConfirmationActions>
      <ConfirmationAction variant="outline" onClick={() => setAskingReason(true)}>
        {rejectLabel}
      </ConfirmationAction>
      <ConfirmationAction variant="default" disabled={!canApprove} onClick={() => onDecision(requestId, { allow: true })}>
        {approveLabel}
      </ConfirmationAction>
    </ConfirmationActions>
  );
}

/**
 * Registered by PermissionRequestsBanner for plan_propose: the work plan the
 * architect proposes (goal, scope, run budget) and the pipeline steps with the
 * exact commands it would then run without asking, read by the server from HEAD.
 */
export const PlanProposalPanel: React.FC<PermissionPanelProps> = ({ request, onDecision }) => {
  const { t } = useTranslation('chat');
  const input = asRecord(request.input);
  const steps = records(input.steps);
  const scope = strings(input.scope);
  const problem = text(input.problem);

  return (
    <Confirmation approval="pending">
      <ConfirmationTitle className="flex items-start gap-3">
        <ClipboardCheckIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <ConfirmationRequest>
          <div className="min-w-0 flex-1 space-y-1" data-testid="plan-proposal">
            <div className="font-medium text-foreground">{t('workPlan.planTitle', { defaultValue: 'Approve a work plan' })}</div>
            {/* The architect's own line breaks (numbered items) keep the goal readable. */}
            {text(input.goal) && <div className="whitespace-pre-wrap break-words text-sm text-foreground">{text(input.goal)}</div>}
            {scope.length > 0 && (
              <div className="text-xs text-muted-foreground">
                {t('workPlan.scope', { defaultValue: 'Scope' })}:
                <ul className="ml-4 list-disc">
                  {scope.map((entry, index) => <li key={`${entry}-${index}`} className="break-all">{entry}</li>)}
                </ul>
              </div>
            )}
            {problem && <div className="text-xs text-red-700 dark:text-red-300">{problem}</div>}
            {steps.length > 0 && (
              <div className="space-y-0.5 text-xs text-muted-foreground">
                {steps.map((step, index) => (
                  <div key={`${text(step.step)}-${index}`} className="break-all">
                    {index + 1}. {text(step.step)}
                    {text(step.role) && ` (${text(step.role)})`}
                    {text(step.runner) && ` @ ${text(step.runner)}`}: <code className="rounded bg-muted px-1 py-0.5 text-foreground">{text(step.run)}</code>
                  </div>
                ))}
              </div>
            )}
            <div className="text-xs text-muted-foreground">
              {t('workPlan.budget', {
                defaultValue: 'Until you approve a decision or {{hours}}h pass, up to {{runs}} runs of exactly these steps start without asking. Anything else still asks.',
                runs: numberOrNull(input.maxRuns) ?? '?',
                hours: numberOrNull(input.expiresInHours) ?? '?',
              })}
            </div>
            {text(input.baseCommit) && (
              <div className="text-xs text-muted-foreground">
                {t('workPlan.baseCommit', { defaultValue: 'From commit' })} <code className="rounded bg-muted px-1 py-0.5">{text(input.baseCommit).slice(0, 12)}</code>
              </div>
            )}
          </div>
        </ConfirmationRequest>
      </ConfirmationTitle>
      <Answers
        requestId={request.requestId}
        approveLabel={t('workPlan.approvePlan', { defaultValue: 'Approve plan' })}
        rejectLabel={t('workPlan.rejectPlan', { defaultValue: 'Reject…' })}
        canApprove={!problem && steps.length > 0}
        onDecision={onDecision}
      />
    </Confirmation>
  );
};

/**
 * Registered by PermissionRequestsBanner for decision_request: the decision
 * card for a finished pipeline. The commit, its diffstat, each step's result
 * and test counts are read by the server; only the summary is the architect's.
 */
export const DecisionPanel: React.FC<PermissionPanelProps> = ({ request, onDecision }) => {
  const { t } = useTranslation('chat');
  const input = asRecord(request.input);
  const steps = records(input.steps);
  const plan = input.plan ? asRecord(input.plan) : null;
  const problem = text(input.problem);
  const stat = text(input.stat);

  return (
    <Confirmation approval="pending">
      <ConfirmationTitle className="flex items-start gap-3">
        <GavelIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <ConfirmationRequest>
          <div className="min-w-0 flex-1 space-y-1" data-testid="decision-card">
            <div className="font-medium text-foreground">{t('workPlan.decisionTitle', { defaultValue: 'Decide on this change' })}</div>
            {text(input.commit) && (
              <div className="text-xs text-muted-foreground">
                <code className="rounded bg-muted px-1 py-0.5">{text(input.commit).slice(0, 12)}</code>
                {text(input.subject) && <span className="ml-1 text-foreground">{text(input.subject)}</span>}
              </div>
            )}
            {problem && <div className="text-xs text-red-700 dark:text-red-300">{problem}</div>}
            {steps.length > 0 && (
              <div className="space-y-0.5 text-xs">
                {steps.map((step, index) => {
                  const status = text(step.status);
                  const tests = step.tests ? asRecord(step.tests) : null;
                  return (
                    <div key={`${text(step.step)}-${index}`} className="break-words text-muted-foreground">
                      {text(step.step)} @ {text(step.runner)}:{' '}
                      <span className={cn('font-medium', STATUS_STYLES[status])}>{status}</span>
                      {numberOrNull(step.seconds) !== null && ` · ${formatSeconds(numberOrNull(step.seconds))}`}
                      {tests && ` · ${t('workPlan.tests', {
                        defaultValue: '{{passed}} passed, {{failed}} failed, {{skipped}} skipped',
                        passed: numberOrNull(tests.passed) ?? 0,
                        failed: numberOrNull(tests.failed) ?? 0,
                        skipped: numberOrNull(tests.skipped) ?? 0,
                      })}`}
                      {text(step.error) && <span className="block text-red-700 dark:text-red-300">{text(step.error)}</span>}
                    </div>
                  );
                })}
              </div>
            )}
            {plan && (
              <div className="text-xs text-muted-foreground">
                {t('workPlan.inPlan', {
                  defaultValue: 'Plan: {{goal}} ({{used}} of {{max}} runs used)',
                  goal: text(plan.goal),
                  used: numberOrNull(plan.runsUsed) ?? '?',
                  max: numberOrNull(plan.maxRuns) ?? '?',
                })}
              </div>
            )}
            {text(input.summary) && (
              <div className="rounded-md border bg-muted/40 p-2 text-xs">
                <div className="mb-0.5 font-medium text-muted-foreground">{t('workPlan.architectSays', { defaultValue: 'The agent says' })}</div>
                <div className="whitespace-pre-wrap text-foreground">{text(input.summary)}</div>
              </div>
            )}
            {stat && (
              <details>
                <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                  {t('workPlan.changedFiles', { defaultValue: 'Changed files' })}
                </summary>
                <pre className="mt-1 max-h-48 overflow-auto whitespace-pre rounded-md bg-muted/50 p-2 text-[11px] text-muted-foreground">{stat}</pre>
              </details>
            )}
          </div>
        </ConfirmationRequest>
      </ConfirmationTitle>
      <Answers
        requestId={request.requestId}
        approveLabel={t('workPlan.approve', { defaultValue: 'Approve' })}
        rejectLabel={t('workPlan.sendBack', { defaultValue: 'Send back…' })}
        canApprove={!problem && steps.length > 0}
        onDecision={onDecision}
      />
    </Confirmation>
  );
};
