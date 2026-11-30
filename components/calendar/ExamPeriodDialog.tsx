'use client';

import { useMemo, useState, useTransition } from 'react';
import { motion } from 'framer-motion';
import { CalendarRange, GraduationCap, Pencil, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { deleteExamPeriod, saveExamPeriod } from '@/lib/actions';
import { addDayKey, isDayKey, periodLength, periodName, validatePeriod, type ExamPeriodRange } from '@/lib/exam-periods';
import { cn } from '@/lib/utils';

export type ExamPeriodRow = ExamPeriodRange & { id: string };

/** What the dialog opens on: a new period from a day, or an existing one. */
export type PeriodDraft = { id?: string; name: string; startDay: string; endDay: string };

const WEEKDAYS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

const pretty = (day: string, withWeekday = true) =>
  new Date(`${day}T12:00:00`).toLocaleDateString('en-GB', {
    ...(withWeekday ? { weekday: 'short' } : {}),
    day: 'numeric',
    month: 'short',
  });

export function draftFrom(period: ExamPeriodRow): PeriodDraft {
  return { id: period.id, name: period.name ?? '', startDay: period.startDay, endDay: period.endDay };
}

/** Two weeks from `day`: the usual length of an exam season. */
export function newDraft(day: string): PeriodDraft {
  return { name: '', startDay: day, endDay: addDayKey(day, 13) };
}

/**
 * Mark a stretch of days as an exam period. Every day inside it, exam-free days
 * and weekends included, runs only what the student plans; the weekly routine
 * stops there. A small month preview shows the stretch in the period colour and
 * takes clicks: the first sets the start, the second the end.
 */
export function ExamPeriodDialog({
  draft,
  periods,
  onClose,
  onEdit,
}: {
  draft: PeriodDraft | null;
  periods: ExamPeriodRow[];
  onClose: () => void;
  /** Switch the dialog to another existing period. */
  onEdit: (draft: PeriodDraft) => void;
}) {
  return (
    <Dialog open={!!draft} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-lg">
        {draft && <PeriodForm key={draft.id ?? `new-${draft.startDay}`} draft={draft} periods={periods} onClose={onClose} onEdit={onEdit} />}
      </DialogContent>
    </Dialog>
  );
}

function PeriodForm({
  draft,
  periods,
  onClose,
  onEdit,
}: {
  draft: PeriodDraft;
  periods: ExamPeriodRow[];
  onClose: () => void;
  onEdit: (draft: PeriodDraft) => void;
}) {
  const [name, setName] = useState(draft.name);
  const [startDay, setStartDay] = useState(draft.startDay);
  const [endDay, setEndDay] = useState(draft.endDay);
  // Clicking the preview: true while waiting for the end day.
  const [pickingEnd, setPickingEnd] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [isPending, startTransition] = useTransition();

  const others = periods.filter((p) => p.id !== draft.id);
  const checked = validatePeriod({ name, startDay, endDay }, others);
  const length = isDayKey(startDay) && isDayKey(endDay) && endDay >= startDay ? periodLength(startDay, endDay) : 0;

  const setLength = (days: number) => {
    if (!isDayKey(startDay)) return;
    setEndDay(addDayKey(startDay, days - 1));
    setPickingEnd(false);
  };

  const pick = (day: string) => {
    if (!pickingEnd || day < startDay) {
      setStartDay(day);
      if (!isDayKey(endDay) || endDay < day) setEndDay(day);
      setPickingEnd(true);
    } else {
      setEndDay(day);
      setPickingEnd(false);
    }
  };

  const save = () => {
    if (!checked.ok) return;
    startTransition(async () => {
      const result = await saveExamPeriod({ id: draft.id, ...checked.value });
      if ('error' in result) {
        toast.error(result.error);
        return;
      }
      toast.success(
        `${periodName(checked.value)} is set: ${pretty(checked.value.startDay, false)} – ${pretty(checked.value.endDay, false)}. Your routine is off on those days.`
      );
      onClose();
    });
  };

  const remove = () => {
    if (!draft.id) return;
    startTransition(async () => {
      const result = await deleteExamPeriod(draft.id!);
      if ('error' in result) {
        toast.error(result.error);
        return;
      }
      toast.success('Exam period removed. Your routine is back on those days.');
      onClose();
    });
  };

  return (
    <div className="space-y-5">
      <div className="flex items-start gap-3">
        <span className="flex size-11 shrink-0 items-center justify-center rounded-2xl bg-violet-500/15 text-violet-600 dark:text-violet-400">
          <GraduationCap className="size-5" />
        </span>
        <div className="min-w-0">
          <DialogTitle className="font-heading text-xl font-bold tracking-tight">{draft.id ? 'Edit exam period' : 'New exam period'}</DialogTitle>
          <DialogDescription className="mt-1 text-sm text-muted-foreground">
            Your weekly routine stops on every day in it, days without an exam and weekends too. Only what you plan yourself shows.
          </DialogDescription>
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor="exam-period-name">Name</Label>
        <Input id="exam-period-name" value={name} maxLength={60} placeholder="Midterm exams" onChange={(e) => setName(e.target.value)} />
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-2">
          <Label htmlFor="exam-period-start">First day</Label>
          <Input
            id="exam-period-start"
            type="date"
            value={startDay}
            onChange={(e) => {
              setStartDay(e.target.value);
              setPickingEnd(false);
            }}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="exam-period-end">Last day</Label>
          <Input
            id="exam-period-end"
            type="date"
            value={endDay}
            min={startDay}
            onChange={(e) => {
              setEndDay(e.target.value);
              setPickingEnd(false);
            }}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {[7, 14, 21].map((days) => (
          <Button key={days} type="button" size="sm" variant={length === days ? 'default' : 'outline'} onClick={() => setLength(days)}>
            {days / 7} {days === 7 ? 'week' : 'weeks'}
          </Button>
        ))}
        {length > 0 && (
          <span className="ml-auto text-xs font-semibold tabular-nums text-violet-700 dark:text-violet-300">
            {length} {length === 1 ? 'day' : 'days'}
          </span>
        )}
      </div>

      <RangePreview startDay={startDay} endDay={endDay} others={others} pickingEnd={pickingEnd} onPick={pick} />

      {!checked.ok && length > 0 && <p className="text-sm font-medium text-destructive">{checked.error}</p>}

      {confirmDelete ? (
        <div className="space-y-3 rounded-xl border border-destructive/30 bg-destructive/5 p-4">
          <p className="text-sm font-medium text-foreground">Remove this exam period? Your weekly routine comes back on its days from today on. Blocks you planned yourself stay.</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="destructive" onClick={remove} disabled={isPending}>
              {isPending ? 'Removing…' : 'Remove'}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)} disabled={isPending}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={save} disabled={!checked.ok || isPending} className="bg-violet-600 text-white hover:bg-violet-600/90">
            {isPending ? 'Saving…' : draft.id ? 'Save changes' : 'Set exam period'}
          </Button>
          <Button variant="ghost" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          {draft.id && (
            <Button variant="ghost" className="ml-auto text-destructive hover:text-destructive" onClick={() => setConfirmDelete(true)} disabled={isPending}>
              <Trash2 /> Remove
            </Button>
          )}
        </div>
      )}

      {others.length > 0 && (
        <div className="space-y-2 border-t border-border/60 pt-4">
          <p className="text-xs font-semibold text-muted-foreground">Your other exam periods</p>
          <ul className="space-y-1.5">
            {others.map((p) => (
              <li key={p.id} className="flex items-center gap-3 rounded-xl border border-border/60 px-3 py-2">
                <span className="size-2.5 shrink-0 rounded-full bg-violet-500" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold">{periodName(p)}</span>
                  <span className="block text-xs tabular-nums text-muted-foreground">
                    {pretty(p.startDay)} – {pretty(p.endDay)} · {periodLength(p.startDay, p.endDay)} days
                  </span>
                </span>
                <Button size="icon-sm" variant="ghost" aria-label={`Edit ${periodName(p)}`} onClick={() => onEdit(draftFrom(p))}>
                  <Pencil />
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** The weeks the period touches, Monday first; days in it filled violet. */
function RangePreview({
  startDay,
  endDay,
  others,
  pickingEnd,
  onPick,
}: {
  startDay: string;
  endDay: string;
  others: ExamPeriodRow[];
  pickingEnd: boolean;
  onPick: (day: string) => void;
}) {
  const valid = isDayKey(startDay) && isDayKey(endDay) && endDay >= startDay && periodLength(startDay, endDay) <= 70;

  const weeks = useMemo(() => {
    if (!isDayKey(startDay)) return [];
    const first = new Date(`${startDay}T12:00:00`);
    const monday = addDayKey(startDay, -((first.getDay() + 6) % 7));
    const last = valid ? endDay : startDay;
    const rows: string[][] = [];
    for (let day = monday; day <= last || rows.length < 3; ) {
      const row = Array.from({ length: 7 }, (_, i) => addDayKey(day, i));
      rows.push(row);
      day = addDayKey(day, 7);
      if (rows.length >= 11) break;
    }
    return rows;
  }, [startDay, endDay, valid]);

  if (weeks.length === 0) return null;

  return (
    <div className="rounded-2xl border border-border/60 bg-muted/20 p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
          <CalendarRange className="size-3.5" />
          {pickingEnd ? 'Now tap the last day' : 'Tap a day to start there'}
        </span>
        {valid && (
          <span className="text-xs font-medium tabular-nums text-muted-foreground">
            {pretty(startDay)} – {pretty(endDay)}
          </span>
        )}
      </div>
      <div className="grid grid-cols-7 gap-1 text-center">
        {WEEKDAYS.map((d, i) => (
          <span key={i} className="text-[10px] font-semibold text-muted-foreground">
            {d}
          </span>
        ))}
        {weeks.flat().map((day, i) => {
          const inside = valid && day >= startDay && day <= endDay;
          const edge = inside && (day === startDay || day === endDay);
          const taken = others.some((p) => day >= p.startDay && day <= p.endDay);
          return (
            <motion.button
              key={day}
              type="button"
              onClick={() => onPick(day)}
              initial={false}
              animate={{ scale: edge ? 1.06 : 1 }}
              transition={{ type: 'spring', stiffness: 400, damping: 25 }}
              aria-pressed={inside}
              aria-label={`${pretty(day)}${inside ? ', in this exam period' : ''}${taken ? ', in another exam period' : ''}`}
              className={cn(
                'relative flex h-8 items-center justify-center rounded-lg text-xs font-semibold tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60',
                edge
                  ? 'bg-violet-600 text-white shadow-sm'
                  : inside
                    ? 'bg-violet-500/20 text-violet-800 dark:text-violet-200'
                    : taken
                      ? 'bg-muted text-muted-foreground line-through'
                      : 'text-foreground hover:bg-muted',
                i % 7 >= 5 && !inside && !taken && 'text-muted-foreground'
              )}
            >
              {Number(day.slice(8))}
            </motion.button>
          );
        })}
      </div>
    </div>
  );
}
