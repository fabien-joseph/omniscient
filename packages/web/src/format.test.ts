import { describe, expect, it } from 'vitest';
import { formatBytes, formatCost, formatTokens, usageLevel, usagePercent } from './format.ts';

describe('format', () => {
  it('computes a clamped percentage', () => {
    expect(usagePercent({ usedTokens: 15_360, contextSize: 128_000 })).toBe(12);
    expect(usagePercent({ usedTokens: 200, contextSize: 100 })).toBe(100);
    expect(usagePercent({ usedTokens: 5, contextSize: 0 })).toBe(0);
  });

  it('shortens token counts', () => {
    expect([0, 812, 4_300, 100_000, 999_999, 1_500_000].map(formatTokens)).toEqual([
      ...['0', '812', '4.3k', '100k', '1M', '1.5M'],
    ]);
  });

  it('formats cost', () => {
    expect(formatCost({ amount: 0.0213, currency: 'USD' })).toBe('$0.02');
    expect(formatCost({ amount: 0.0004, currency: 'USD' })).toBe('$0.0004');
    expect(formatCost({ amount: 1.5, currency: 'not a currency' })).toBe('1.50 not a currency');
  });

  it('maps percentages to levels', () => {
    expect(usageLevel(69)).toBe('ok');
    expect(usageLevel(70)).toBe('warn');
    expect(usageLevel(90)).toBe('danger');
  });
});

describe('formatBytes', () => {
  it('reads like a file size', () => {
    expect(formatBytes(812)).toBe('812 B');
    expect(formatBytes(1024)).toBe('1 KB');
    expect(formatBytes(4300)).toBe('4.2 KB');
    expect(formatBytes(13 * 1024 * 1024)).toBe('13 MB');
    expect(formatBytes(25 * 1024 * 1024 - 1)).toBe('25 MB');
  });
});
