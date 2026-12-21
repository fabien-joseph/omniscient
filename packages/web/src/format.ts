import type { Usage } from '@omniscient/shared';

export function usagePercent(usage: Usage): number {
  if (usage.contextSize <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((usage.usedTokens / usage.contextSize) * 100)));
}

export function formatCost(cost: { amount: number; currency: string }): string {
  const digits = cost.amount > 0 && cost.amount < 0.01 ? 4 : 2;
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: cost.currency,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(cost.amount);
  } catch {
    return `${cost.amount.toFixed(digits)} ${cost.currency}`;
  }
}

const compact = new Intl.NumberFormat('en-US', { notation: 'compact' });

/** A rounded count of tokens: "812", "4.3k", "128k", "1.5M". */
export function formatTokens(tokens: number): string {
  return compact.format(tokens).replace('K', 'k');
}

/** Tooltip, e.g. `15k of 128k tokens used (12%) · cost $0.02`. */
export function usageTitle(usage: Usage): string {
  const base = `${formatTokens(usage.usedTokens)} of ${formatTokens(usage.contextSize)} tokens used (${String(usagePercent(usage))}%)`;
  return usage.cost ? `${base} · cost ${formatCost(usage.cost)}` : base;
}

export type UsageLevel = 'ok' | 'warn' | 'danger';

export function usageLevel(percent: number): UsageLevel {
  return percent >= 90 ? 'danger' : percent >= 70 ? 'warn' : 'ok';
}

export const MINUTE = 60_000;

/** "just now", "5 min ago", "2 h ago", or a short date. */
export function formatRelativeTime(timestamp: number, now: number): string {
  const elapsed = Math.max(0, now - timestamp);
  if (elapsed < MINUTE) return 'just now';
  const minutes = Math.floor(elapsed / MINUTE);
  if (minutes < 60) return `${String(minutes)} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${String(hours)} h ago`;
  return new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** A file size: "812 B", "4.2 KB", "13 MB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const rounded = value < 10 ? value.toFixed(1).replace(/\.0$/, '') : String(Math.round(value));
  return `${rounded} ${units[unit] ?? 'GB'}`;
}
