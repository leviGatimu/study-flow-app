import Link from "next/link";
import { GraduationCap } from "lucide-react";

import { Button } from "@/components/ui/button";
import { periodLength, periodName, type ExamPeriodRange } from "@/lib/exam-periods";

/**
 * Today is inside an exam period: say so, so a day without routine blocks reads
 * as "you plan this one" and not as a routine that broke. Violet, the exam
 * period colour on Month and Week.
 */
export function ExamPeriodBanner({ period, todayKey }: { period: ExamPeriodRange | null; todayKey: string }) {
  if (!period) return null;

  const day = periodLength(period.startDay, todayKey);
  const total = periodLength(period.startDay, period.endDay);

  return (
    <div className="flex flex-col gap-4 rounded-2xl border border-violet-500/30 bg-violet-500/[0.06] p-5 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-violet-500/15 text-violet-600 dark:text-violet-400">
          <GraduationCap className="size-5" />
        </span>
        <div className="space-y-0.5">
          <p className="font-heading text-base font-semibold text-foreground">
            {periodName(period)}: day {day} of {total}
          </p>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Your weekly routine is off until the period ends. Only the blocks you plan yourself show, so add today&apos;s on the Month page.
          </p>
        </div>
      </div>
      <Button asChild variant="outline" className="shrink-0">
        <Link href="/calendar">Plan on Month</Link>
      </Button>
    </div>
  );
}
