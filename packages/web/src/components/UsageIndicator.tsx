import type { Usage } from '@omniscient/shared';
import { usageLevel, usagePercent, usageTitle } from '../format.ts';
import { Tooltip } from './Tooltip.tsx';

/**
 * Context-window usage of the conversation: a small bar that fills, the
 * numbers in its tooltip. Empty until the agent reports it. (The account's usage is the
 * ring at the bottom left.)
 */
export function UsageIndicator({ usage }: { usage: Usage | null }) {
  const percent = usage ? usagePercent(usage) : 0;
  const title = usage ? `Context: ${usageTitle(usage)}` : 'Context: no usage reported yet';
  return (
    <Tooltip content={title}>
      <span
        className={`usage usage-${usageLevel(percent)}`}
        data-testid="usage"
        role="meter"
        aria-label="Context usage"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={title}
        tabIndex={0}
      >
        <span className="usage-bar" aria-hidden="true">
          {usage ? (
            <span className="usage-bar-fill" style={{ width: `${String(percent)}%` }} />
          ) : null}
        </span>
      </span>
    </Tooltip>
  );
}
