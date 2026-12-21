import { describe, expect, it } from 'vitest';
import { isFrenchHoliday, workingPace } from './pace.ts';

const RESET = '2027-01-01T00:00:00.000Z';
const at = (day: number, hour: number, month = 11) => new Date(2026, month, day, hour).getTime();

describe('isFrenchHoliday', () => {
  it.each([
    ...['2026-01-01', '2026-04-06', '2026-05-01', '2026-05-08', '2026-05-14', '2026-05-25'],
    ...['2026-07-14', '2026-08-15', '2026-11-01', '2026-11-11', '2026-12-25'],
    // Easter Mondays of other years.
    ...['2024-04-01', '2025-04-21', '2027-03-29', '2038-04-26'],
  ])('%s is one', (day) => {
    expect(isFrenchHoliday(Date.parse(day))).toBe(true);
  });

  it('counts 11 in a year', () => {
    const days = Array.from({ length: 365 }, (_, i) => Date.UTC(2026, 0, 1 + i));
    expect(days.filter(isFrenchHoliday)).toHaveLength(11);
  });
});

describe('workingPace', () => {
  it('leaves out weekends and holidays', () => {
    // December 2026: 23 weekdays, minus Christmas. The 21st is the 15th of them.
    expect(workingPace(RESET, at(21, 18), isFrenchHoliday)).toEqual({
      percent: (15 / 22) * 100,
      day: 15,
      total: 22,
      workingToday: true,
    });
    expect(workingPace(RESET, at(21, 18), () => false)?.total).toBe(23);
  });

  it('moves during the working day, and not on days off', () => {
    const percent = (day: number, hour: number) =>
      workingPace(RESET, at(day, hour), isFrenchHoliday)?.percent;
    expect(percent(1, 8)).toBe(0);
    expect(percent(21, 13.5)).toBeGreaterThan(percent(21, 9) ?? 100);
    expect(percent(18, 20)).toBe(percent(21, 7));
    expect(workingPace(RESET, at(25, 14), isFrenchHoliday)).toEqual({
      percent: (18 / 22) * 100,
      day: 18,
      total: 22,
      workingToday: false,
    });
    expect(percent(31, 23)).toBe(100);
  });

  it('handles a reset in the middle or at the end of a month', () => {
    expect(workingPace('2026-12-15T00:00:00Z', at(16, 9, 10), () => false)?.day).toBe(1);
    expect(workingPace('2026-03-31T00:00:00Z', at(28, 9, 1), () => false)).not.toBeNull();
  });

  it('gives nothing outside the period', () => {
    expect(workingPace(RESET, at(30, 12, 10), isFrenchHoliday)).toBeNull();
    expect(workingPace('2026-12-01T00:00:00Z', at(21, 12), isFrenchHoliday)).toBeNull();
    expect(workingPace('soon', at(21, 12), isFrenchHoliday)).toBeNull();
  });
});
