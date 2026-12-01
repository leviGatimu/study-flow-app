/**
 * What the student actually did on the last few days, in words the AI can
 * quote: each past block with done / missed / not marked, the focus timer
 * time on it, their work note, and per-subject totals.
 *
 * Pure and node-testable. Callers key everything by "YYYY-MM-DD" in the
 * student's timezone first.
 */

export type LogBlock = {
  id: string;
  day: string;
  subject: string;
  startTime: string;
  endTime: string;
  type: string;
  isDone: boolean;
  isMissed: boolean;
  note?: string | null;
  hasPdf?: boolean;
  /** Title of the exam this block was planned as revision for. */
  forExam?: string | null;
};

/** One focus timer session. `taskId` null = a free session, not on a block. */
export type LogFocus = { day: string; seconds: number; taskId: string | null };

export type RecentDay = { key: string; lines: string[] };
export type SubjectTotal = { subject: string; doneBlocks: number; doneMinutes: number; focusMinutes: number; missedBlocks: number };
export type RecentStudy = { days: RecentDay[]; totals: SubjectTotal[]; freeFocusMinutes: number };

const NOTE_MAX = 140;

/** Minutes from start to end; an end before the start runs past midnight. */
export function blockMinutes(start: string, end: string): number {
  if (!/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end)) return 0;
  const toMin = (t: string) => {
    const [h, m] = t.split(':').map(Number);
    return h * 60 + m;
  };
  const diff = toMin(end) - toMin(start);
  return diff >= 0 ? diff : diff + 24 * 60;
}

export function hoursText(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (!h) return `${rest}m`;
  return rest ? `${h}h ${rest}m` : `${h}h`;
}

function status(b: LogBlock): string {
  if (b.isDone) return 'DONE';
  if (b.isMissed) return 'MISSED';
  return 'not marked done';
}

/**
 * Build the log for `days` (newest first). Blocks and focus outside those
 * days are ignored, so callers can over-fetch.
 */
export function buildRecentStudy(blocks: LogBlock[], focus: LogFocus[], days: string[]): RecentStudy {
  const wanted = new Set(days);
  const focusByTask = new Map<string, number>();
  const freeByDay = new Map<string, number>();
  for (const f of focus) {
    if (!wanted.has(f.day) || f.seconds <= 0) continue;
    if (f.taskId) focusByTask.set(f.taskId, (focusByTask.get(f.taskId) ?? 0) + f.seconds);
    else freeByDay.set(f.day, (freeByDay.get(f.day) ?? 0) + f.seconds);
  }

  const totals = new Map<string, SubjectTotal>();
  const total = (subject: string) => {
    const key = subject.trim().toLowerCase();
    let row = totals.get(key);
    if (!row) totals.set(key, (row = { subject: subject.trim(), doneBlocks: 0, doneMinutes: 0, focusMinutes: 0, missedBlocks: 0 }));
    return row;
  };

  const kept = blocks.filter((b) => wanted.has(b.day));
  const result: RecentDay[] = days.map((key) => {
    const lines = kept
      .filter((b) => b.day === key)
      .sort((a, b) => a.startTime.localeCompare(b.startTime))
      .map((b) => {
        const minutes = blockMinutes(b.startTime, b.endTime);
        const focused = Math.round((focusByTask.get(b.id) ?? 0) / 60);
        const row = total(b.subject);
        if (b.isDone) {
          row.doneBlocks += 1;
          row.doneMinutes += minutes;
        } else if (b.isMissed) row.missedBlocks += 1;
        row.focusMinutes += focused;

        const kind = b.forExam ? `revision for the ${b.forExam} exam` : b.type === 'REVISION' ? 'revision' : 'homework';
        const parts = [`${b.startTime}-${b.endTime} ${b.subject} (${kind}, ${hoursText(minutes)}): ${status(b)}`];
        if (focused > 0) parts.push(`${hoursText(focused)} on the focus timer`);
        const note = b.note?.trim().replace(/\s+/g, ' ');
        if (note) parts.push(`their note: "${note.length > NOTE_MAX ? `${note.slice(0, NOTE_MAX)}…` : note}"`);
        if (b.hasPdf) parts.push('work PDF attached');
        return parts.join(', ');
      });
    const free = Math.round((freeByDay.get(key) ?? 0) / 60);
    if (free > 0) lines.push(`free focus timer sessions (not on a block): ${hoursText(free)}`);
    return { key, lines };
  });

  let freeSeconds = 0;
  for (const seconds of freeByDay.values()) freeSeconds += seconds;

  return {
    days: result,
    totals: [...totals.values()]
      .filter((t) => t.doneBlocks || t.focusMinutes || t.missedBlocks)
      .sort((a, b) => b.doneMinutes + b.focusMinutes - (a.doneMinutes + a.focusMinutes)),
    freeFocusMinutes: Math.round(freeSeconds / 60),
  };
}
