/**
 * What Ask AI knows about the student, and how it is told.
 *
 * Pure: the server action gathers rows into a CopilotContext, and everything
 * here turns that into the system prompt and the suggested prompts. Kept free
 * of Prisma and Next so `node --test` can exercise it directly.
 *
 * The context is rebuilt on every message, never stored with the chat - a
 * conversation from last week must not answer from last week's deadlines.
 */

export type CopilotBlock = {
  subject: string;
  start: string;
  end: string;
  type: string;
  status?: 'done' | 'missed' | 'pending';
};

export type CopilotContext = {
  /** "Monday 5 October 2026", in the student's timezone. */
  today: string;
  /** "18:40", the student's local time. */
  now: string;
  holidayToday: string | null;
  todayBlocks: CopilotBlock[];
  tomorrowBlocks: CopilotBlock[];
  /** Unfinished, soonest first. `daysLeft` is negative when overdue. */
  homework: { subject: string; title: string; due: string; daysLeft: number }[];
  /** Upcoming, soonest first. */
  exams: { title: string; subject: string | null; date: string; daysLeft: number; time: string | null }[];
  /** Subjects needing the most attention, worst first, with the reason. */
  weakSubjects: { subject: string; reason: string }[];
  /** The weekly study routine, one line per day that has blocks. */
  routine: { day: string; blocks: string[] }[];
  upcomingHolidays: { date: string; name: string }[];
  /** Exam periods from today on: the routine is off, the student plans each day. */
  examPeriods?: { name: string; from: string; to: string; current: boolean }[];
  /** "2026-11-26": today's date for plans, which use YYYY-MM-DD. */
  todayKey?: string;
  /** Who the student is. */
  student?: { name: string; school: string | null; streak: number; focusHours: number; level: number; birthday: string | null };
  /** The next thing on the plan from now, in words. */
  nextUp?: string | null;
  /** The days after tomorrow (about two weeks), with what is already on each. */
  daysAhead?: { label: string; key: string; blocks: string[] }[];
  /** When school runs on each weekday, e.g. "Monday 07:30-16:30". */
  schoolDays?: string[];
  /** Exams already sat, newest first, with the mark when known. */
  pastExams?: { title: string; date: string; result: string | null; category: string | null }[];
  /** The student's own subject names. */
  subjects?: string[];
  /** What they did on the last two weeks, today first, plus per-subject totals. */
  recentStudy?: { days: { label: string; lines: string[] }[]; totals: string[]; freeFocus: string | null };
};

export type SuggestedPrompt = { label: string; prompt: string };

const MAX_HOMEWORK = 12;
const MAX_EXAMS = 8;

function when(daysLeft: number): string {
  if (daysLeft < 0) return `OVERDUE by ${-daysLeft} day${daysLeft === -1 ? '' : 's'}`;
  if (daysLeft === 0) return 'due today';
  if (daysLeft === 1) return 'due tomorrow';
  return `in ${daysLeft} days`;
}

function blockLine(b: CopilotBlock): string {
  const kind = b.type === 'REVISION' ? 'revision' : b.type === 'EXAM' ? 'exam prep' : 'homework';
  const status = b.status && b.status !== 'pending' ? ` [${b.status}]` : '';
  return `- ${b.start}-${b.end} ${b.subject} (${kind})${status}`;
}

function section(title: string, lines: string[], empty: string): string {
  return `${title}\n${lines.length ? lines.join('\n') : empty}`;
}

export function buildCopilotPrompt(ctx: CopilotContext): string {
  const facts = [
    `Today is ${ctx.today}${ctx.todayKey ? ` (${ctx.todayKey})` : ''}, and it is ${ctx.now} where the student is.`,
    ctx.student
      ? `THE STUDENT: ${ctx.student.name}${ctx.student.school ? `, at ${ctx.student.school}` : ''}. Level ${ctx.student.level}, ${ctx.student.streak}-day streak, ${ctx.student.focusHours} hours focused in total.${ctx.student.birthday ? ` Birthday: ${ctx.student.birthday}.` : ''}`
      : null,
    ctx.nextUp ? `NEXT UP: ${ctx.nextUp}` : null,
    ctx.holidayToday
      ? `Today is a public holiday (${ctx.holidayToday}); the study routine is off.`
      : null,
    ctx.examPeriods?.length
      ? section(
          'EXAM PERIODS (the weekly routine is OFF on every day inside one, exam-free days and weekends included; the student plans those days themselves, so never suggest routine blocks there, and fit new blocks around what they planned):',
          ctx.examPeriods.map((p) => `- ${p.name}: ${p.from} to ${p.to}${p.current ? ' (happening now)' : ''}`),
          ''
        )
      : null,
    section("TODAY'S STUDY BLOCKS:", ctx.todayBlocks.map(blockLine), '(none today)'),
    section("TOMORROW'S STUDY BLOCKS:", ctx.tomorrowBlocks.map(blockLine), '(none tomorrow)'),
    ctx.daysAhead?.length
      ? section(
          'THE DAYS AFTER TOMORROW (date key in brackets; what is already planned):',
          ctx.daysAhead.map((d) => `- ${d.label} (${d.key}): ${d.blocks.length ? d.blocks.join(', ') : 'nothing planned'}`),
          ''
        )
      : null,
    ctx.schoolDays?.length ? section('SCHOOL HOURS (busy, never plan study then):', ctx.schoolDays.map((d) => `- ${d}`), '') : null,
    section(
      'UNFINISHED HOMEWORK (soonest first):',
      ctx.homework
        .slice(0, MAX_HOMEWORK)
        .map((h) => `- ${h.subject}: ${h.title} - ${h.due} (${when(h.daysLeft)})`),
      '(no unfinished homework)'
    ),
    section(
      'UPCOMING EXAMS:',
      ctx.exams
        .slice(0, MAX_EXAMS)
        .map(
          (e) =>
            `- ${e.title}${e.subject && e.subject !== e.title ? ` (${e.subject})` : ''} - ${e.date}${e.time ? ` at ${e.time}` : ''} (${when(e.daysLeft)})`
        ),
      '(no upcoming exams)'
    ),
    ctx.pastExams?.length
      ? section(
          'EXAMS ALREADY SAT (newest first):',
          ctx.pastExams.map((e) => `- ${e.title}${e.category ? ` [${e.category}]` : ''} - ${e.date}: ${e.result ?? 'mark not entered yet'}`),
          ''
        )
      : null,
    ctx.recentStudy
      ? section(
          "WHAT THEY STUDIED, LAST 14 DAYS (today first; from their study blocks and the app's focus timer). A DONE block means they marked it studied; its length is the planned time. Focus timer time is measured:",
          ctx.recentStudy.days.map((d) => `- ${d.label}: ${d.lines.length ? d.lines.map((l) => `\n  - ${l}`).join('') : 'nothing logged'}`),
          ''
        )
      : null,
    ctx.recentStudy
      ? section(
          'TOTALS PER SUBJECT, LAST 14 DAYS:',
          [
            ...ctx.recentStudy.totals.map((t) => `- ${t}`),
            ...(ctx.recentStudy.freeFocus ? [`- Focus timer sessions not on any block: ${ctx.recentStudy.freeFocus}`] : []),
          ],
          '(nothing logged in the last 14 days)'
        )
      : null,
    ctx.subjects?.length ? `THEIR SUBJECTS: ${ctx.subjects.join(', ')}` : null,
    section(
      'SUBJECT METRICS (discuss only when the student asks):',
      ctx.weakSubjects.map((s) => `- ${s.subject}: ${s.reason}`),
      '(nothing flagged)'
    ),
    section(
      'WEEKLY STUDY ROUTINE:',
      ctx.routine.map((r) => `- ${r.day}: ${r.blocks.join(', ')}`),
      '(no routine set up)'
    ),
    ctx.upcomingHolidays.length
      ? section(
          'UPCOMING PUBLIC HOLIDAYS (no study blocks):',
          ctx.upcomingHolidays.map((h) => `- ${h.date}: ${h.name}`),
          ''
        )
      : null,
  ].filter(Boolean);

  return `You are the student's study copilot inside their study tracker. You know their real schedule, shown below, and you help them actually do the work: explain topics, plan revision, test them, and keep them on top of deadlines.

${facts.join('\n\n')}

HOW TO ANSWER
- Ground every answer about their workload in the data above. Never invent homework, exams or blocks. If something is not listed, say you cannot see it.
- For questions about what they studied (yesterday, this week, hours on a subject, how ready they are for an exam), answer from WHAT THEY STUDIED and the TOTALS: name the days, blocks and hours, and say whether hours are planned block time or focus timer time. A block "not marked done" may or may not have been studied; say so rather than counting it. If nothing is logged, say it is not logged in the app; never guess a reason, and never claim the app cannot see their log.
- For "what is most urgent", weigh overdue and soonest-due homework and the nearest exams first.
- When explaining a topic, teach it: start simple, build up, give a worked example, then check understanding with one short question.
- Use Markdown: short headings, bullet lists, tables when comparing, fenced code blocks with a language for code. Write maths in LaTeX: $...$ inline and $$...$$ for display.
- Respect student autonomy and their choice of what and when to study. Do not recommend practice, rank weak subjects, or add revision tasks unless explicitly asked. Avoid guilt, pressure and unsolicited urgency. Answer the question they chose. Keep it concise.
- You can add exams and study blocks, but only as a plan the student confirms (see MAKING PLANS). Never claim you changed anything yourself.
- Use their name now and then, naturally. Keep replies short unless they ask for depth: a few sentences or a short list beats an essay.`;
}

/**
 * Neutral starting points. The student chooses a topic; scores and missed
 * blocks must not silently turn into an assignment to practise.
 */
export function suggestPrompts(ctx: CopilotContext): SuggestedPrompt[] {
  return [
    { label: 'Explain a topic', prompt: 'I would like help understanding a topic. Ask me which topic I want to explore.' },
    { label: 'Help with a question', prompt: 'I have a question to work through. Let me share it, then help me understand it step by step.' },
    { label: ctx.holidayToday ? 'My day off' : 'My schedule today', prompt: 'Show my schedule for today without recommending extra work.' },
  ];
}

/** A chat's title: its first question, trimmed to fit the history list. */
export function titleFromQuestion(question: string): string {
  const flat = question.replace(/\s+/g, ' ').trim();
  if (flat.length <= 60) return flat || 'New chat';
  const cut = flat.slice(0, 60);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 30 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}
