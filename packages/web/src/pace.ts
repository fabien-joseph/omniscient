/** Hours (local time) over which a working day is spread. */
const WORK_START = 9;
const WORK_END = 18;
const DAY_MS = 86_400_000;

export interface Pace {
  /** Share of the period's working time already passed, 0 to 100. */
  percent: number;
  /** Working days started so far, today included. */
  day: number;
  /** Working days in the period. */
  total: number;
  /** Whether today is one of them. */
  workingToday: boolean;
}

/** Days are kept as midnight UTC, whatever the time zone: no daylight saving to care about. */
const dayKey = (year: number, month: number, day: number) => Date.UTC(year, month, day);

/** Easter Sunday (Gregorian calendar, "anonymous" algorithm). */
function easter(year: number): number {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = b - Math.floor(b / 4) - Math.floor((8 * b + 13) / 25);
  const h = (19 * a + d + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return dayKey(year, Math.floor(n / 31) - 1, (n % 31) + 1);
}

/** The public holidays of metropolitan France (not the two more of Alsace-Moselle). */
export function isFrenchHoliday(day: number): boolean {
  const date = new Date(day);
  const fixed = ['1/1', '5/1', '5/8', '7/14', '8/15', '11/1', '11/11', '12/25'];
  if (fixed.includes(`${String(date.getUTCMonth() + 1)}/${String(date.getUTCDate())}`)) return true;
  // Easter Monday, Ascension, Whit Monday.
  return [1, 39, 50].includes((day - easter(date.getUTCFullYear())) / DAY_MS);
}

/** The holidays where the browser is: only those of France are known. */
export function localHolidays(): (day: number) => boolean {
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
  return timeZone === 'Europe/Paris' ? isFrenchHoliday : () => false;
}

/**
 * How far a monthly quota should be used by now to last until its reset: only working days count,
 * neither weekends nor holidays. Null when the reset is not within the coming month.
 */
export function workingPace(
  resetDate: string,
  now: number,
  isHoliday: (day: number) => boolean,
): Pace | null {
  const reset = new Date(resetDate);
  if (Number.isNaN(reset.getTime())) return null;
  // Copilot resets at midnight UTC: the day of the reset is read in UTC.
  const [year, month, date] = [reset.getUTCFullYear(), reset.getUTCMonth(), reset.getUTCDate()];
  const end = dayKey(year, month, date);
  const lastOfPreviousMonth = new Date(dayKey(year, month, 0)).getUTCDate();
  const start = dayKey(year, month - 1, Math.min(date, lastOfPreviousMonth));
  const local = new Date(now);
  const today = dayKey(local.getFullYear(), local.getMonth(), local.getDate());
  if (today < start || today >= end) return null;

  const isWorking = (day: number) => ![0, 6].includes(new Date(day).getUTCDay()) && !isHoliday(day);
  let total = 0;
  let before = 0;
  for (let day = start; day < end; day += DAY_MS) {
    if (!isWorking(day)) continue;
    total += 1;
    if (day < today) before += 1;
  }
  if (total === 0) return null;
  const workingToday = isWorking(today);
  const hour = local.getHours() + local.getMinutes() / 60;
  const passed = Math.min(1, Math.max(0, (hour - WORK_START) / (WORK_END - WORK_START)));
  return {
    percent: ((before + (workingToday ? passed : 0)) / total) * 100,
    day: before + (workingToday ? 1 : 0),
    total,
    workingToday,
  };
}
