-- Additive: exam periods, stretches of days where the weekly routine is off and
-- the student plans the days themselves. A new table only.
CREATE TABLE "ExamPeriod" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "name" TEXT,
    "startDay" TEXT NOT NULL,
    "endDay" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" DATETIME,
    "syncedAt" DATETIME,
    "termId" TEXT,
    CONSTRAINT "ExamPeriod_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ExamPeriod_termId_fkey" FOREIGN KEY ("termId") REFERENCES "Term" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "ExamPeriod_userId_idx" ON "ExamPeriod"("userId");
CREATE INDEX "ExamPeriod_termId_idx" ON "ExamPeriod"("termId");
CREATE INDEX "ExamPeriod_syncedAt_idx" ON "ExamPeriod"("syncedAt");
