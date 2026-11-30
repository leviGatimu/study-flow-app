import { test } from 'node:test';
import assert from 'node:assert/strict';

import { addDayKey, examDaysBetween, freedDays, isDayKey, periodLength, periodName, periodOn, validatePeriod } from '../lib/exam-periods.ts';
import { routineBlocksOnDays } from '../lib/schedule-sync.ts';
import { plannedDays } from '../lib/streak.ts';

const midterms = { id: 'a', name: 'Midterm exams', startDay: '2026-12-01', endDay: '2026-12-14' };

test('every day of the period is an exam day, weekends and exam-free days included', () => {
  const days = examDaysBetween([midterms], '2026-11-28', '2026-12-20');
  assert.equal(days.size, 14);
  assert.equal(days.get('2026-12-01'), 'Midterm exams');
  assert.equal(days.get('2026-12-05'), 'Midterm exams'); // a Saturday
  assert.equal(days.get('2026-12-14'), 'Midterm exams');
  assert.equal(days.has('2026-11-30'), false);
  assert.equal(days.has('2026-12-15'), false);
});

test('the range is clipped to what was asked for, across month and year ends', () => {
  const finals = { name: '', startDay: '2026-12-28', endDay: '2027-01-03' };
  const days = examDaysBetween([finals], '2026-12-30', '2027-01-31');
  assert.deepEqual([...days.keys()], ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03']);
  assert.equal(days.get('2027-01-01'), 'Exams');
  assert.equal(examDaysBetween([finals], '2027-02-01', '2027-01-01').size, 0);
});

test('day keys and lengths', () => {
  assert.equal(addDayKey('2026-02-28', 1), '2026-03-01');
  assert.equal(addDayKey('2028-02-28', 1), '2028-02-29');
  assert.equal(periodLength('2026-12-01', '2026-12-14'), 14);
  assert.equal(periodLength('2026-12-01', '2026-12-01'), 1);
  assert.equal(isDayKey('2026-02-30'), false);
  assert.equal(isDayKey('2026-2-3'), false);
  assert.equal(periodName({ name: '  ' }), 'Exams');
  assert.equal(periodOn([midterms], '2026-12-07')?.id, 'a');
  assert.equal(periodOn([midterms], '2026-12-15'), null);
});

test('validatePeriod checks order, length and overlap', () => {
  assert.deepEqual(validatePeriod({ name: ' Finals ', startDay: '2027-01-10', endDay: '2027-01-20' }, [midterms]), {
    ok: true,
    value: { name: 'Finals', startDay: '2027-01-10', endDay: '2027-01-20' },
  });
  assert.equal(validatePeriod({ startDay: '2026-12-10', endDay: '2026-12-01' }, []).ok, false);
  assert.equal(validatePeriod({ startDay: '', endDay: '2026-12-01' }, []).ok, false);
  assert.equal(validatePeriod({ startDay: '2026-01-01', endDay: '2026-03-15' }, []).ok, false);

  const clash = validatePeriod({ startDay: '2026-12-14', endDay: '2026-12-20' }, [midterms]);
  assert.equal(clash.ok, false);
  assert.match(clash.error, /Midterm exams/);
  // Touching but not overlapping is fine.
  assert.equal(validatePeriod({ startDay: '2026-12-15', endDay: '2026-12-20' }, [midterms]).ok, true);
});

test('freedDays: the days the routine comes back on', () => {
  assert.equal(freedDays(midterms, null).length, 14);
  assert.deepEqual(freedDays(midterms, { startDay: '2026-12-01', endDay: '2026-12-12' }), ['2026-12-13', '2026-12-14']);
  assert.deepEqual(freedDays(midterms, { startDay: '2026-11-25', endDay: '2026-12-20' }), []);
});

test('only untouched routine blocks from today on are withdrawn', () => {
  const block = (id, day, extra = {}) => ({ id, day, templateId: 't', examId: null, isDone: false, isMissed: false, hasWork: false, hasHomework: false, ...extra });
  const blocks = [
    block('past', '2026-12-01'),
    block('today', '2026-12-03'),
    block('later', '2026-12-06'),
    block('done', '2026-12-06', { isDone: true }),
    block('written', '2026-12-06', { hasWork: true }),
    block('homework', '2026-12-06', { hasHomework: true }),
    block('mine', '2026-12-06', { templateId: null }),
    block('revision', '2026-12-06', { templateId: null, examId: 'e' }),
    block('outside', '2026-12-20'),
  ];
  const days = new Set(examDaysBetween([midterms], '2026-12-01', '2026-12-31').keys());
  assert.deepEqual(routineBlocksOnDays(blocks, days, '2026-12-03'), ['today', 'later']);
});

test('streak: an exam day counts only when the student planned something on it', () => {
  const planned = plannedDays({
    taskDays: ['2026-11-30', '2026-12-02'],
    routineWeekdays: [0, 1, 2, 3, 4, 5, 6],
    termWindows: [{ from: '2026-09-01', to: '2026-12-31' }],
    holidays: new Set(),
    routineOff: new Set(examDaysBetween([midterms], '2026-12-01', '2026-12-31').keys()),
  });
  assert.equal(planned('2026-12-01'), false); // exam day, nothing planned: not a missed day
  assert.equal(planned('2026-12-02'), true); // exam day with the student's own block
  assert.equal(planned('2026-12-20'), true); // routine is back after the period
});
