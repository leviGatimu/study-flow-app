import { test } from 'node:test';
import assert from 'node:assert/strict';

import { blockMinutes, buildRecentStudy, hoursText } from '../lib/recent-study.ts';
import { buildCopilotPrompt } from '../lib/copilot-context.ts';

const block = (id, day, subject, start, end, extra = {}) => ({ id, day, subject, startTime: start, endTime: end, type: 'REVISION', isDone: false, isMissed: false, ...extra });

test('minutes and hours read naturally, across midnight too', () => {
  assert.equal(blockMinutes('19:00', '21:30'), 150);
  assert.equal(blockMinutes('22:30', '00:00'), 90);
  assert.equal(blockMinutes('bad', '21:00'), 0);
  assert.equal(hoursText(150), '2h 30m');
  assert.equal(hoursText(120), '2h');
  assert.equal(hoursText(45), '45m');
});

test("yesterday's Entrepreneurship revision shows up with status, timer time and note", () => {
  const log = buildRecentStudy(
    [
      block('a', '2026-11-30', 'Entrepreneurship', '19:00', '21:00', { isDone: true, note: 'Did chapter 4 and 5', forExam: 'Entrepreneurship II' }),
      block('b', '2026-11-30', 'Kinyarwanda', '21:00', '22:00'),
      block('c', '2026-11-29', 'Entrepreneurship', '18:00', '19:00', { isMissed: true }),
      block('old', '2026-11-01', 'Physics', '18:00', '19:00', { isDone: true }),
    ],
    [
      { day: '2026-11-30', seconds: 5400, taskId: 'a' },
      { day: '2026-11-30', seconds: 1800, taskId: null },
    ],
    ['2026-12-01', '2026-11-30', '2026-11-29'],
  );
  assert.deepEqual(log.days[0], { key: '2026-12-01', lines: [] });
  assert.equal(log.days[1].lines.length, 3);
  assert.match(log.days[1].lines[0], /19:00-21:00 Entrepreneurship \(revision for the Entrepreneurship II exam, 2h\): DONE, 1h 30m on the focus timer, their note: "Did chapter 4 and 5"/);
  assert.match(log.days[1].lines[1], /Kinyarwanda .*not marked done/);
  assert.match(log.days[1].lines[2], /free focus timer sessions .*30m/);
  assert.match(log.days[2].lines[0], /MISSED/);
  assert.deepEqual(log.totals[0], { subject: 'Entrepreneurship', doneBlocks: 1, doneMinutes: 120, focusMinutes: 90, missedBlocks: 1 });
  assert.equal(log.totals.some((t) => t.subject === 'Physics'), false, 'days outside the window are left out');
  assert.equal(log.freeFocusMinutes, 30);
});

test('the AI prompt carries the log and the rule against guessing', () => {
  const prompt = buildCopilotPrompt({
    today: 'Tuesday 1 December 2026', now: '07:30', holidayToday: null, todayBlocks: [], tomorrowBlocks: [],
    homework: [], exams: [], weakSubjects: [], routine: [], upcomingHolidays: [],
    recentStudy: {
      days: [{ label: 'Tue 1 Dec (today so far)', lines: [] }, { label: 'Mon 30 Nov (yesterday)', lines: ['19:00-21:00 Entrepreneurship (revision, 2h): DONE'] }],
      totals: ['Entrepreneurship: 1 block done (2h planned time)'],
      freeFocus: null,
    },
  });
  assert.match(prompt, /WHAT THEY STUDIED, LAST 14 DAYS/);
  assert.match(prompt, /- Mon 30 Nov \(yesterday\): \n  - 19:00-21:00 Entrepreneurship/);
  assert.match(prompt, /- Tue 1 Dec \(today so far\): nothing logged/);
  assert.match(prompt, /Entrepreneurship: 1 block done/);
  assert.match(prompt, /never guess a reason/);
});
