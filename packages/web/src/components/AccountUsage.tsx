import type { AccountQuota, AccountUsage as Usage } from '@omniscient/shared';
import { useCallback, useId, useRef, useState } from 'react';
import { formatRelativeTime, usageLevel } from '../format.ts';
import { localHolidays, workingPace, type Pace } from '../pace.ts';
import { Popover } from './Popover.tsx';
import { Tooltip } from './Tooltip.tsx';

const LABELS: Record<string, string> = {
  chat: 'Chat',
  completions: 'Completions',
  premium_interactions: 'Premium requests',
};

const RADIUS = 7;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

function quotaLabel(id: string): string {
  return LABELS[id] ?? id.charAt(0).toUpperCase() + id.slice(1).replace(/_/g, ' ');
}

/** Share of the quota used, 0 to 100 (from what remains: more precise than the counts). */
function usedPercent(quota: AccountQuota): number {
  return Math.min(100, Math.max(0, 100 - quota.remainingPercent));
}

function formatNumber(n: number): string {
  return n.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

function formatReset(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function paceLabel({ percent, day, total, workingToday }: Pace): string {
  const days = `${String(day)} of ${String(total)}`;
  const now = workingToday ? `working day ${days}` : `day off, ${days} working days passed`;
  return `Now: ${now} · ${String(Math.round(percent))}% expected`;
}

function ringLabel(quota: AccountQuota): string {
  return `${quotaLabel(quota.id)}: ${formatNumber(usedPercent(quota))}% used`;
}

/**
 * The account's usage, for every conversation and every tool using the same
 * account (bottom left, like the plan usage in Claude): a small ring for the
 * most used limited quota, the details on click. Unlimited quotas are left out:
 * there is nothing to watch. The context usage of one conversation stays in its
 * composer.
 */
export function AccountUsage({ usage }: { usage: Usage }) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => {
    setOpen(false);
  }, []);

  const limited = usage.quotas.filter((q) => !q.unlimited);
  const shown = limited.reduce<AccountQuota | undefined>(
    (most, q) => (most === undefined || usedPercent(q) > usedPercent(most) ? q : most),
    undefined,
  );
  // Copilot dates only some quotas, but resets them together.
  const resetDate = limited.find((q) => q.resetDate)?.resetDate;
  const percent = shown ? usedPercent(shown) : 0;
  const titleId = `${uid}-title`;

  return (
    <section className="account-usage" aria-label="Account usage" data-testid="account-usage">
      <span className="account-name">
        <span className="account-title">Copilot</span>
      </span>
      {shown ? (
        <Tooltip content={open ? null : ringLabel(shown)}>
          <button
            ref={trigger}
            type="button"
            className={`account-ring usage-${usageLevel(percent)}`}
            data-testid="account-ring"
            aria-label={`Account usage. ${ringLabel(shown)}`}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => {
              setNow(Date.now());
              setOpen(!open);
            }}
          >
            <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" focusable="false">
              <circle className="usage-track" cx="9" cy="9" r={RADIUS} />
              <circle
                className="usage-value"
                cx="9"
                cy="9"
                r={RADIUS}
                strokeDasharray={CIRCUMFERENCE}
                strokeDashoffset={CIRCUMFERENCE * (1 - percent / 100)}
                transform="rotate(-90 9 9)"
              />
            </svg>
          </button>
        </Tooltip>
      ) : null}
      {open ? (
        <Popover
          anchor={trigger}
          onClose={close}
          labelledBy={titleId}
          className="account-pop"
          testId="account-popover"
        >
          <h3 id={titleId} className="account-pop-title">
            Copilot usage
            {usage.login ? <span className="account-login">{usage.login}</span> : null}
          </h3>
          <ul className="account-quotas">
            {limited.map((quota) => (
              <QuotaDetail
                key={quota.id}
                quota={quota}
                pace={paceOf(quota.resetDate ?? resetDate, now)}
              />
            ))}
          </ul>
          <p className="account-foot">Updated {formatRelativeTime(usage.updatedAt, now)}</p>
        </Popover>
      ) : null}
    </section>
  );
}

function paceOf(resetDate: string | undefined, now: number): Pace | null {
  return resetDate ? workingPace(resetDate, now, localHolidays()) : null;
}

/** `pace`: where the usage should be by now, marked on the bar. */
function QuotaDetail({ quota, pace }: { quota: AccountQuota; pace: Pace | null }) {
  const percent = usedPercent(quota);
  const left = Math.max(0, quota.entitlement - quota.used);
  return (
    <li className={`account-quota usage-${usageLevel(percent)}`} data-testid="account-quota">
      <div className="account-quota-line">
        <span className="account-quota-label">{quotaLabel(quota.id)}</span>
        <span className="account-quota-left">{formatNumber(left)} left</span>
      </div>
      <div className="account-bar" aria-hidden="true">
        <div className="account-bar-fill" style={{ width: `${String(percent)}%` }} />
        {pace ? (
          <div
            className="account-bar-now"
            data-testid="account-pace"
            style={{ left: `${String(pace.percent)}%` }}
          />
        ) : null}
      </div>
      {pace ? <div className="account-quota-meta">{paceLabel(pace)}</div> : null}
      <div className="account-quota-meta">
        {formatNumber(quota.used)} of {formatNumber(quota.entitlement)} used ·{' '}
        {formatNumber(quota.remainingPercent)}% left
        {quota.overage > 0 ? ` · ${formatNumber(quota.overage)} over the quota` : ''}
        {quota.resetDate ? ` · resets ${formatReset(quota.resetDate)}` : ''}
      </div>
    </li>
  );
}
