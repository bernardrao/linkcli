import { memo, useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ActivityIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { ClaudePlanUsage, ClaudePlanUsageWindow } from '@/shared/types';
import { cn } from '@/shared/utils';
import { useComposerMenuAnchor } from '@/modules/chat/hooks/useComposerMenuAnchor';
import { ComposerMenuHeading, ComposerMenuSeparator, ComposerMenuSurface } from '@/modules/chat/composer/ComposerMenuPrimitives';

type TokenUsageSummaryProps = {
  usage: Record<string, unknown> | null;
  onClick?: () => void;
  /**
   * `button` shows the token count and opens the breakdown directly; `menu`
   * (Claude, on phones and desktop) shows the 5-hour plan window and opens a
   * popover listing plan limits and the context detail.
   */
  layout?: 'button' | 'menu';
  /** The account's Claude 5h / 7d plan usage, listed under the context row in the `menu` layout. */
  planUsage?: ClaudePlanUsage | null;
  /** Which edge of the trigger the `menu` popover lines up with: `right` above the phone input, `left` in the desktop footer. */
  menuAlign?: 'left' | 'right';
};

const formatTokenCount = (value: number) => {
  if (!Number.isFinite(value) || value <= 0) {
    return '0';
  }

  // Thresholds sit where rounding would carry into the next unit, so 9,960 reads "10K", not "10.0K".
  if (value >= 999_500) {
    return `${(value / 1_000_000).toFixed(value >= 9_950_000 ? 0 : 1)}M`;
  }

  if (value >= 9_950) {
    return `${Math.round(value / 1_000)}K`;
  }

  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}K`;
  }

  return value.toLocaleString();
};

const readUsageNumber = (value: unknown) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

// Same bands as the CLI status line: green while there is plenty of room,
// orange past a fifth of the window, red past half.
const getUsageToneClass = (percent: number) => {
  if (percent > 50) return 'text-red-600 dark:text-red-400';
  if (percent > 20) return 'text-orange-600 dark:text-orange-400';
  return 'text-green-600 dark:text-green-400';
};

// Shown in place of a reading that has not arrived yet.
const PENDING_VALUE = '…';

const FIVE_HOUR_WINDOW_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** How far through its window a plan limit is, 0-100, or null without a reset time. */
const getWindowElapsedPercent = (window: ClaudePlanUsageWindow, windowMs: number, now: number) => {
  const resetsAtMs = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  if (!Number.isFinite(resetsAtMs)) return null;
  const elapsedMs = windowMs - Math.max(0, resetsAtMs - now);
  return Math.max(0, Math.min(100, (elapsedMs / windowMs) * 100));
};

// As in the CLI status line, a plan limit is judged against how much of its
// window has passed: ahead of the clock is orange, half again ahead is red.
const getPlanUsageToneClass = (utilization: number, elapsedPercent: number | null) => {
  if (elapsedPercent === null) return 'text-foreground';
  const pace = Math.max(elapsedPercent, 0.01);
  if (utilization > 1.5 * pace) return 'text-red-600 dark:text-red-400';
  if (utilization > pace) return 'text-orange-600 dark:text-orange-400';
  return 'text-green-600 dark:text-green-400';
};

// Bar fills matching the tone classes above.
const getToneBarClass = (toneClass: string) => {
  if (toneClass.includes('red')) return 'bg-red-500';
  if (toneClass.includes('orange')) return 'bg-orange-500';
  if (toneClass.includes('green')) return 'bg-green-500';
  return 'bg-muted-foreground/40';
};

type UsageRowProps = {
  label: string;
  value: string;
  valueClassName: string;
  detail: string;
  /** 0-100: draws a bar under the row, filled to this share. */
  percent?: number | null;
  /** 0-100: a tick on the bar for how much of the window has passed, so usage can be read against the clock. */
  markerPercent?: number | null;
};

function UsageRow({ label, value, valueClassName, detail, percent, markerPercent }: UsageRowProps) {
  const hasBar = percent !== undefined;
  return (
    <div className={cn('px-2.5 text-sm', hasBar ? 'pb-2 pt-1.5' : 'py-1')}>
      <div className="flex items-baseline gap-3">
        <span className="min-w-0 flex-1 text-foreground/90">{label}</span>
        <span className={cn('font-medium tabular-nums', valueClassName)}>{value}</span>
        <span className="min-w-[4.5rem] text-right text-xs tabular-nums text-muted-foreground">{detail}</span>
      </div>
      {hasBar && (
        <div className="relative mt-1.5 h-1 rounded-full bg-muted">
          {percent !== null && (
            <div
              className={cn('absolute inset-y-0 left-0 rounded-full', getToneBarClass(valueClassName))}
              style={{ width: `${Math.max(0, Math.min(100, percent))}%` }}
            />
          )}
          {markerPercent !== null && markerPercent !== undefined && (
            <div
              className="absolute -top-0.5 h-2 w-0.5 -translate-x-1/2 rounded-full bg-foreground/50"
              style={{ left: `${markerPercent}%` }}
            />
          )}
        </div>
      )}
    </div>
  );
}

type TokenUsageMenuProps = {
  usedTokens: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  planUsage: ClaudePlanUsage | null;
  align: 'left' | 'right';
};

/** The `menu` layout of TokenUsageSummary: the 5-hour plan window (reset time, usage), opening a popover of every usage row. */
function TokenUsageMenu({ usedTokens, totalTokens, inputTokens, outputTokens, planUsage, align }: TokenUsageMenuProps) {
  const { t } = useTranslation('chat');
  // Whether the usage popover is showing; the trigger toggles it.
  const [isOpen, setIsOpen] = useState(false);
  // When the popover opened: the plan rows' pace colours and elapsed share are
  // measured against it, which keeps the clock read out of render.
  const [openedAt, setOpenedAt] = useState(0);
  const close = useCallback(() => setIsOpen(false), []);
  const { triggerRef, menuRef, anchor, updateAnchor } = useComposerMenuAnchor(isOpen, close, 16 * 16, align);

  // "…" means waiting for a reading rather than a number: nothing has been
  // reported yet, or the usage runs past the total, which happens when the
  // server is still measuring against its 160K fallback because the model's
  // real window only arrives with a turn's result (Opus 5.5 holds far more).
  const isContextPending = usedTokens <= 0 || totalTokens <= 0 || usedTokens > totalTokens;
  const contextPercent = isContextPending ? null : (usedTokens / totalTokens) * 100;
  const contextValue = contextPercent === null ? PENDING_VALUE : `${Math.round(contextPercent)}%`;
  const contextToneClass = contextPercent === null ? 'text-muted-foreground' : getUsageToneClass(contextPercent);
  const ariaLabel = t('misc.showTokenUsage');

  // The trigger's pace colour needs the clock; a minute's resolution is plenty
  // for a five-hour window and keeps the read out of render.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const fiveHourWindow = planUsage?.fiveHour ?? null;
  const fiveHourValue = fiveHourWindow ? `${Math.round(fiveHourWindow.utilization)}%` : PENDING_VALUE;
  const fiveHourResetsAt = fiveHourWindow?.resetsAt ? new Date(fiveHourWindow.resetsAt) : null;
  const fiveHourResetTime = fiveHourResetsAt && !Number.isNaN(fiveHourResetsAt.getTime())
    ? fiveHourResetsAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
    : null;
  const fiveHourToneClass = fiveHourWindow
    ? getPlanUsageToneClass(fiveHourWindow.utilization, getWindowElapsedPercent(fiveHourWindow, FIVE_HOUR_WINDOW_MS, now))
    : 'text-muted-foreground';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          updateAnchor();
          setOpenedAt(Date.now());
          setIsOpen((current) => !current);
        }}
        className={cn(
          'inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-border/70 bg-background/90 px-2 text-xs shadow-sm backdrop-blur-sm transition-colors hover:border-primary/25',
          isOpen && 'border-primary/25 bg-accent',
        )}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-label={ariaLabel}
        title={t('composer.usage.fiveHour', { defaultValue: '5-hour limit' })}
      >
        {/* When the 5-hour window resets, then how much of it is used. */}
        {fiveHourResetTime && <span className="tabular-nums text-muted-foreground">{fiveHourResetTime}</span>}
        <span className={cn('font-medium tabular-nums', fiveHourToneClass)}>{fiveHourValue}</span>
      </button>

      {isOpen && anchor && createPortal(
        <ComposerMenuSurface anchor={anchor} menuRef={menuRef} ariaLabel={ariaLabel}>
          {/* Plan limits first, matching the trigger; the bars mark how much of each window has passed. */}
          <ComposerMenuHeading>{t('composer.usage.heading', { defaultValue: 'Usage' })}</ComposerMenuHeading>
          {/* Until the first Claude turn reports the plan usage, both rows wait. */}
          {!planUsage && (
            <>
              <UsageRow label={t('composer.usage.fiveHour', { defaultValue: '5-hour limit' })} value={PENDING_VALUE} valueClassName="text-muted-foreground" detail="" percent={null} />
              <UsageRow label={t('composer.usage.sevenDay', { defaultValue: '7-day limit' })} value={PENDING_VALUE} valueClassName="text-muted-foreground" detail="" percent={null} />
            </>
          )}
          {planUsage?.fiveHour && (() => {
            const window = planUsage.fiveHour;
            const resetsAt = window.resetsAt ? new Date(window.resetsAt) : null;
            const elapsedPercent = getWindowElapsedPercent(window, FIVE_HOUR_WINDOW_MS, openedAt);
            return (
              <UsageRow
                label={t('composer.usage.fiveHour', { defaultValue: '5-hour limit' })}
                value={`${Math.round(window.utilization)}%`}
                valueClassName={getPlanUsageToneClass(window.utilization, elapsedPercent)}
                // The 5-hour window is short enough that its reset time reads better than a share.
                detail={resetsAt && !Number.isNaN(resetsAt.getTime())
                  ? t('composer.usage.resetsAt', {
                    defaultValue: 'resets {{time}}',
                    time: resetsAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }),
                  })
                  : ''}
                percent={window.utilization}
                markerPercent={elapsedPercent}
              />
            );
          })()}
          {planUsage?.sevenDay && (() => {
            const window = planUsage.sevenDay;
            const resetsAt = window.resetsAt ? new Date(window.resetsAt) : null;
            const elapsedPercent = getWindowElapsedPercent(window, SEVEN_DAY_WINDOW_MS, openedAt);
            return (
              <UsageRow
                label={t('composer.usage.sevenDay', { defaultValue: '7-day limit' })}
                value={`${Math.round(window.utilization)}%`}
                valueClassName={getPlanUsageToneClass(window.utilization, elapsedPercent)}
                // When it resets, as for the 5-hour window; days away, so with the weekday.
                // How much of the week has passed stays visible as the bar's marker.
                detail={resetsAt && !Number.isNaN(resetsAt.getTime())
                  ? t('composer.usage.resetsAt', {
                    defaultValue: 'resets {{time}}',
                    time: resetsAt.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }),
                  })
                  : ''}
                percent={window.utilization}
                markerPercent={elapsedPercent}
              />
            );
          })()}
          {/* The context window and what filled it, listed in place rather than one click away. */}
          <ComposerMenuSeparator />
          <ComposerMenuHeading>{t('composer.usage.details', { defaultValue: 'Context Detail' })}</ComposerMenuHeading>
          <UsageRow
            label={t('composer.usage.context', { defaultValue: 'Context' })}
            value={contextValue}
            valueClassName={contextToneClass}
            detail={isContextPending
              ? (usedTokens > 0 ? formatTokenCount(usedTokens) : '')
              : `${formatTokenCount(usedTokens)} / ${formatTokenCount(totalTokens)}`}
            percent={contextPercent}
          />
          <UsageRow
            label={t('composer.usage.inputTokens', { defaultValue: 'Input' })}
            value={inputTokens > 0 ? formatTokenCount(inputTokens) : PENDING_VALUE}
            valueClassName={inputTokens > 0 ? 'text-foreground' : 'text-muted-foreground'}
            detail=""
          />
          <UsageRow
            label={t('composer.usage.outputTokens', { defaultValue: 'Output' })}
            value={outputTokens > 0 ? formatTokenCount(outputTokens) : PENDING_VALUE}
            valueClassName={outputTokens > 0 ? 'text-foreground' : 'text-muted-foreground'}
            detail=""
          />
        </ComposerMenuSurface>,
        document.body,
      )}
    </>
  );
}

/**
 * Rendered by chat's ChatComposer: for Claude a usage popover (context, plan
 * limits, context detail); for other providers the token count, opening the
 * breakdown dialog.
 */
function TokenUsageSummary({ usage, onClick, layout = 'button', planUsage = null, menuAlign = 'right' }: TokenUsageSummaryProps) {
  const { t } = useTranslation();
  const breakdown =
    usage?.breakdown && typeof usage.breakdown === 'object'
      ? usage.breakdown as Record<string, unknown>
      : null;
  const inputTokens = readUsageNumber(usage?.inputTokens ?? breakdown?.input);
  const outputTokens = readUsageNumber(usage?.outputTokens ?? breakdown?.output);
  const usedTokens = readUsageNumber(usage?.used) || inputTokens + outputTokens;

  if (layout === 'menu') {
    return (
      <TokenUsageMenu
        usedTokens={usedTokens}
        totalTokens={readUsageNumber(usage?.total)}
        inputTokens={inputTokens}
        outputTokens={outputTokens}
        planUsage={planUsage}
        align={menuAlign}
      />
    );
  }

  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-background/70 px-2 text-xs text-muted-foreground shadow-sm transition-colors hover:border-primary/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 sm:gap-2 sm:px-2.5"
      title={t('chat:misc.tokensUsed', { count: usedTokens })}
      aria-label={t('chat:misc.showTokenUsage')}
    >
      <span className="hidden h-5 w-5 place-items-center rounded-md bg-primary/10 text-primary sm:grid">
        <ActivityIcon className="h-3.5 w-3.5" />
      </span>
      <span className="font-medium text-foreground">{formatTokenCount(usedTokens)}</span>
      <span className="hidden text-muted-foreground/70 sm:inline">
        {t('chat:misc.tokensLabel', { count: usedTokens })}
      </span>
    </button>
  );
}

/** Memoized: the composer re-renders on every keystroke and this row's numbers only move when a turn ends. */
export default memo(TokenUsageSummary);
