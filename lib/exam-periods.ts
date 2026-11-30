/**
 * Exam periods: stretches of days (weekends and exam-free days included) where
 * the weekly routine is off and the student plans each day themselves.
 *
 * Pure and node-testable. Days are "YYYY-MM-DD" keys in the user's timezone,
 * the same keys lib/holidays.ts uses, so callers treat both alike.
 */

export type ExamPeriodRange = {
  id?: string;
  name?: string | null;
  startDay: string;
  endDay: string;
};

/** Longest period allowed. Long enough for any exam season, short enough to catch a typo'd year. */
export const MAX_PERIOD_DAYS = 60;

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

export function periodName(period: Pick<ExamPeriodRange, 'name'>): string {
  return period.name?.trim() || 'Exams';
}

function toUtc(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function fromUtc(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

export function isDayKey(value: string): boolean {
  if (!DAY_KEY.test(value)) return false;
  return fromUtc(toUtc(value)) === value;
}

/** Number of days a period covers, both ends included. */
export function periodLength(startDay: string, endDay: string): number {
  return Math.round((toUtc(endDay) - toUtc(startDay)) / 86_400_000) + 1;
}

export function addDayKey(day: string, days: number): string {
  return fromUtc(toUtc(day) + days * 86_400_000);
}

/**
 * Every exam day from `from` to `to` inclusive, keyed by date, valued by the
 * period's name. Same shape as holidaysBetween.
 */
export function examDaysBetween(periods: ExamPeriodRange[], from: string, to: string): Map<string, string> {
  const result = new Map<string, string>();
  if (from > to) return result;
  for (const period of periods) {
    const start = period.startDay > from ? period.startDay : from;
    const end = period.endDay < to ? period.endDay : to;
    for (let day = start; day <= end; day = addDayKey(day, 1)) {
      if (!result.has(day)) result.set(day, periodName(period));
    }
  }
  return result;
}

/** The period covering `day`, if any. */
export function periodOn<T extends ExamPeriodRange>(periods: T[], day: string): T | null {
  return periods.find((p) => p.startDay <= day && day <= p.endDay) ?? null;
}

/**
 * The days a period stopped covering when it changed from `before` to `after`
 * (`after` null when it was deleted). These are the days the routine comes
 * back on.
 */
export function freedDays(before: ExamPeriodRange, after: ExamPeriodRange | null): string[] {
  const days: string[] = [];
  for (let day = before.startDay; day <= before.endDay; day = addDayKey(day, 1)) {
    if (!after || day < after.startDay || day > after.endDay) days.push(day);
  }
  return days;
}

export type PeriodInput = { name?: string | null; startDay: string; endDay: string };

export type CheckedPeriod =
  | { ok: true; value: { name: string | null; startDay: string; endDay: string } }
  | { ok: false; error: string };

function prettyDay(day: string): string {
  return new Date(toUtc(day)).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

/**
 * Check a period against the others the student has. `others` must not
 * include the period being edited.
 */
export function validatePeriod(input: PeriodInput, others: ExamPeriodRange[]): CheckedPeriod {
  const startDay = String(input.startDay ?? '').trim();
  const endDay = String(input.endDay ?? '').trim();
  if (!isDayKey(startDay) || !isDayKey(endDay)) return { ok: false, error: 'Pick a first and a last day.' };
  if (endDay < startDay) return { ok: false, error: 'The last day is before the first day.' };
  if (periodLength(startDay, endDay) > MAX_PERIOD_DAYS) {
    return { ok: false, error: `An exam period can be at most ${MAX_PERIOD_DAYS} days.` };
  }
  const name = String(input.name ?? '').trim().slice(0, 60) || null;
  const clash = others.find((p) => p.startDay <= endDay && startDay <= p.endDay);
  if (clash) {
    return {
      ok: false,
      error: `This overlaps "${periodName(clash)}" (${prettyDay(clash.startDay)} – ${prettyDay(clash.endDay)}). Change that one instead.`,
    };
  }
  return { ok: true, value: { name, startDay, endDay } };
}
