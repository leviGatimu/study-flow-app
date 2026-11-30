-- Additive: exam periods, stretches of days where the weekly routine is off and
-- the student plans the days themselves. A new table only; no existing row or
-- column changes. Forward-only: old app code never reads it.
CREATE TABLE "ExamPeriod" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT,
    "startDay" TEXT NOT NULL,
    "endDay" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),
    "syncedAt" TIMESTAMP(3),
    "termId" TEXT,

    CONSTRAINT "ExamPeriod_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ExamPeriod_userId_idx" ON "ExamPeriod"("userId");
CREATE INDEX "ExamPeriod_termId_idx" ON "ExamPeriod"("termId");
CREATE INDEX "ExamPeriod_syncedAt_idx" ON "ExamPeriod"("syncedAt");
ALTER TABLE "ExamPeriod" ADD CONSTRAINT "ExamPeriod_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ExamPeriod" ADD CONSTRAINT "ExamPeriod_termId_fkey" FOREIGN KEY ("termId") REFERENCES "Term"("id") ON DELETE CASCADE ON UPDATE CASCADE;
