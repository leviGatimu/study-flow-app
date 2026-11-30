'use server';

import { cache } from 'react';

import { prisma, containsInsensitive } from '@/lib/prisma';
import { softDelete, INCLUDE_DELETED } from '@/lib/soft-delete';
import { startOfDay, endOfDay, addDays, isSameDay, differenceInDays, format } from 'date-fns';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { bumpSessionVersion, getUserId, login, logout } from '@/lib/auth';
import { saveUpload } from '@/lib/upload';
import { removeStoredFile, storeResourceFile } from '@/lib/library-store';
import { headers } from 'next/headers';
import { makeRestoreFilter } from '@/lib/backup-scope';
import {
  DUMMY_HASH,
  clearFailures,
  clientAddress,
  lockedFor,
  lockedMessage,
  recordFailure,
  throttleKeys,
} from '@/lib/auth-throttle';
import { deleteResourceItem } from '@/lib/library-actions';
import { libraryEnabled } from '@/lib/library';
import { subjectFolderPath } from '@/lib/library-reconcile';
import { rm } from 'node:fs/promises';
import { extname } from 'node:path';
import bcrypt from 'bcryptjs';
import { registrationInput } from './registration';
import { getZonedNow, getTimeZoneOffsetMinutes, DEFAULT_TIMEZONE } from './utils';
import { grantXp, recomputeXp } from './gamification';
import { recordFocus, type FocusMeasurement } from './focus-record';
import { randomUUID } from 'node:crypto';
import { computeWeeklyPerformance, computeDailyPerformance, type WeeklyPerformance } from './grading';
import { getScheduleState, ensureDefaultClass } from './term';
import { taskEndsAt } from './task-times';
import { validateExamTimes } from './exam-time';
import { normaliseCategory } from './exam-category';
import { isDateKey, isTime, validateQuickTask } from './task-input';
import { decideSlot, type ClashInfo, type ClashResolution, type DayBlocks } from './schedule-clash';
import { clearBlocks, examDaysFor, examPeriodsFor, followRoutineEdit, openBlocksAround, repairOutOfStep, taskDateFromKey, taskDayKey, todayKey, withdrawAfterTermEnd, withdrawRoutineOnDays } from './schedule-placement';
import { examDaysBetween, freedDays, validatePeriod } from './exam-periods';
import { computeStreak, plannedDays } from './streak';
import { isDailySummaryDue } from './daily-summary-time';
import { holidaysBetween } from './holidays';
import {
  getViewScope,
  getActiveScope,
  byClass,
  byTerm,
  requireClassStamp,
  requireTermStamp,
  requireWritableScope,
  isViewingArchive,
  assertWritableScope,
  ARCHIVE_WRITE_ERROR,
} from './scope';

/**
 * Resolve the IANA timezone the given user has chosen, falling back to the
 * default (Africa/Kigali) so existing users keep their original behavior.
 */
const getUserTimezone = cache(async function getUserTimezone(userId: string): Promise<string> {
  const progress = await prisma.userProgress.findUnique({
    where: { userId },
    select: { timezone: true }
  });
  return progress?.timezone || DEFAULT_TIMEZONE;
});

/**
 * Server action: the current logged-in user's timezone (for display components).
 */
export async function getCurrentUserTimezone(): Promise<string> {
  const userId = await getUserId();
  if (!userId) return DEFAULT_TIMEZONE;
  return getUserTimezone(userId);
}

/**
 * AUTH: Login user
 */
export async function loginUser(formData: FormData) {
  try {
    const rawUsername = formData.get('username');
    const rawPassword = formData.get('password');
    const username = typeof rawUsername === 'string' ? rawUsername.trim() : '';
    const password = typeof rawPassword === 'string' ? rawPassword : '';

    if (!username || !password) return { error: 'Username and password are required' };

    // Guessing is throttled per username and per address (lib/auth-throttle.ts).
    const keys = throttleKeys(username, clientAddress(await headers()));
    const wait = await lockedFor(prisma, keys);
    if (wait > 0) return { error: lockedMessage(wait) };

    // An unknown username is checked against a dummy hash, so it takes as long
    // as a wrong password and the timing does not reveal which usernames exist.
    const user = await prisma.user.findUnique({ where: { username } });
    // Not a student: maybe a mentor sign-in a student made. Either way exactly
    // one bcrypt comparison runs, so timing tells nothing about which it was.
    const mentor = user
      ? null
      : await prisma.mentorAccess.findFirst({
          where: { username, revokedAt: null },
          select: { id: true, studentId: true, passwordHash: true },
        });
    const valid = await bcrypt.compare(password, user?.passwordHash ?? mentor?.passwordHash ?? DUMMY_HASH);
    if ((!user && !mentor) || !valid) {
      await recordFailure(prisma, keys);
      return { error: 'Invalid credentials' };
    }

    await clearFailures(prisma, username);
    if (mentor) {
      await login(mentor.studentId, mentor.id);
      return { success: true };
    }
    await login(user!.id);
    return { success: true };
  } catch {
    console.error('Login failed');
    return { error: 'Sign-in is unavailable right now. Please try again.' };
  }
}

/**
 * AUTH: Register user
 */
export async function registerUser(formData: FormData) {
  try {
    const input = registrationInput(formData);
    if ('error' in input) return { error: input.error };
    const { username, password, profile } = input;

    const existing = await prisma.user.findUnique({ where: { username } });
    // Mentor sign-ins share the login box, so they share the names too.
    const mentorName = existing ? null : await prisma.mentorAccess.findUnique({ where: { username }, select: { id: true } });
    if (existing || mentorName) return { error: 'Username already taken' };

    const passwordHash = await bcrypt.hash(password, 10);
    const user = await prisma.user.create({
      data: { username, passwordHash, progress: { create: profile } }
    });

    // Without a class and an active term the schedule gate below would leave a
    // brand-new account with a silently dead timetable.
    await ensureDefaultClass(user.id);

    await login(user.id);
    return { success: true };
  } catch (error: unknown) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') {
      return { error: 'Username already taken' };
    }
    console.error('Registration failed');
    return { error: 'Your account could not be created. Please try again.' };
  }
}

/**
 * AUTH: Update user password
 */
export async function updatePassword(formData: FormData) {
  try {
    const userId = await getUserId();
    if (!userId) return { error: 'Unauthorized' };

    const currentPassword = formData.get('currentPassword') as string;
    const newPassword = formData.get('newPassword') as string;
    const confirmPassword = formData.get('confirmPassword') as string;

    if (!currentPassword || !newPassword || !confirmPassword) {
      return { error: 'All fields are required' };
    }

    if (newPassword !== confirmPassword) {
      return { error: 'New passwords do not match' };
    }

    // The same minimum as registration (lib/registration.ts).
    if (newPassword.length < 8) {
      return { error: 'New password must be at least 8 characters' };
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return { error: 'User not found' };

    // Wrong current passwords count against the sign-in throttle too, so a
    // stolen session cannot be used to guess the password behind it.
    const keys = throttleKeys(user.username, clientAddress(await headers()));
    const wait = await lockedFor(prisma, keys);
    if (wait > 0) return { error: lockedMessage(wait) };

    const valid = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!valid) {
      await recordFailure(prisma, keys);
      return { error: 'Current password is incorrect' };
    }

    const newPasswordHash = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({
      where: { id: userId },
      data: { passwordHash: newPasswordHash }
    });

    // Every other session and desktop sync token stops working; this device
    // gets a fresh session so changing the password does not sign you out here.
    await bumpSessionVersion(userId);
    await login(userId);

    return { success: true };
  } catch (error: any) {
    console.error('Update password error:', error);
    return { error: error.message || 'An unexpected error occurred' };
  }
}

/**
 * AUTH: Logout user
 */
export async function logoutUser() {
  await logout();
  redirect('/welcome');
}

/**
 * Sign out of every browser and desktop app on the account, this one included.
 * For a lost phone, a shared computer or a password you think someone has.
 */
export async function logoutEverywhere() {
  const userId = await getUserId();
  if (userId) await bumpSessionVersion(userId);
  await logout();
  redirect('/welcome');
}

/**
 * Normalization Utility: Clean subject names to group them correctly
 */
function normalizeSubject(subject: string) {
  if (!subject) return '';
  return subject
    .replace(/\s*\(revision\)\s*/gi, '') 
    .replace(/'/g, '')                    
    .trim();
}

/**
 * Utility: Generate tasks for a specific date range based on templates
 */
/** Memoised: the same timetable is read by each generation pass in a render. */
const getTemplatesForUser = cache(async function getTemplatesForUser(userId: string) {
  // Scoped to the year you are IN. A new academic year starts with a blank
  // timetable by design - last year's Monday 8pm Networking is not this year's
  // schedule. Without this, every read ignored the class and Year 2 silently
  // inherited, and kept generating, Year 1's blocks.
  // Generation follows the ACTIVE year, never the archive being browsed:
  // opening last year must not start manufacturing tasks from its timetable.
  const scope = await getActiveScope(userId);
  return prisma.scheduleTemplate.findMany({
    where: { userId, ...byClass(scope) },
  });
});

export async function ensureTasksGenerated(startDate: Date, endDate: Date) {
  const userId = await getUserId();
  if (!userId) return;

  // Tasks are generated ONLY while a term is actually running. Before this
  // gate existed the app manufactured work straight through school holidays and
  // then marked every one of those tasks missed.
  const schedule = await getScheduleState(userId);
  if (!schedule.isRunning) return;

  const tz = await getUserTimezone(userId);
  const tzOffsetMinutes = getTimeZoneOffsetMinutes(tz);

  // Nothing is planned after the term's last day. Callers clamp their ranges
  // too, but not all of them (tomorrow's list, clash checks, revision plans),
  // so the rule lives here; blocks made before the end date was set or moved
  // earlier are withdrawn.
  const lastDay = schedule.termEndDate ? taskDayKey(schedule.termEndDate, tz) : null;
  if (schedule.termEndDate && schedule.termId) {
    await withdrawAfterTermEnd(userId, schedule.termId, schedule.termEndDate, tz);
  }

  const templates = await getTemplatesForUser(userId);
  // Blocks made from an older version of a routine block follow it, so Week
  // shows what Study routine says.
  await repairOutOfStep(userId, templates, tz);
  const start = startOfDay(startDate);
  const end = endOfDay(endDate);

  const dateKeyOf = (date: Date) => {
    const d = new Date(date);
    d.setUTCMinutes(d.getUTCMinutes() + tzOffsetMinutes);
    return d.toISOString().split('T')[0];
  };

  // Deliberately NOT year-scoped. This is the dedupe key for generation, and
  // its only job is "has a task already been made from this template on this
  // day". A task whose termId was never set - a one-off from before the scope
  // columns were populated - must still block a duplicate, so narrowing this
  // could only ever manufacture the double timetable it exists to prevent.
  // INCLUDE_DELETED because a task you deleted must keep blocking its slot. Let
  // the tombstone filter apply here and tomorrow's generation cheerfully
  // recreates every block the user removed.
  const existingTasks = await prisma.task.findMany({
    where: {
      userId,
      ...INCLUDE_DELETED,
      date: { gte: start, lte: end }
    },
    select: { templateId: true, date: true }
  });

  const lookup = new Set(
    existingTasks
      .filter(t => t.templateId !== null)
      .map(t => `${t.templateId}|${dateKeyOf(t.date)}`)
  );

  // The routine is off on public holidays. A block made before this knew
  // about a holiday (the month view generates weeks ahead) is withdrawn too -
  // but only one the student never touched: anything done, written up or
  // added by hand stays theirs. Callers only generate from today onward, so
  // this never rewrites a past day's record.
  const holidays = holidaysBetween(tz, dateKeyOf(start), dateKeyOf(end));
  if (holidays.size > 0) {
    const stale = await prisma.task.findMany({
      where: {
        userId,
        date: { gte: start, lte: end },
        templateId: { not: null },
        isDone: false,
        workDescription: null,
        proofPdfUrl: null,
      },
      select: { id: true, date: true },
    });
    const ids = stale.filter(t => holidays.has(dateKeyOf(t.date))).map(t => t.id);
    if (ids.length > 0) await softDelete(prisma, 'task', { id: { in: ids } });
  }

  // Exam periods: the student plans these days themselves, so the routine is
  // off on every day inside one (exam-free days and weekends included). Blocks
  // made before the period was marked are withdrawn from today on; anything
  // done, written up or added by hand stays.
  const examDays = await examDaysFor(userId, dateKeyOf(start), dateKeyOf(end));
  if (examDays.size > 0) await withdrawRoutineOnDays(userId, examDays.keys(), tz);

  const tasksToCreate = [];
  let currentDate = start;

  while (currentDate <= end) {
    const dateKey = dateKeyOf(currentDate);
    if (lastDay && dateKey > lastDay) break;
    if (holidays.has(dateKey) || examDays.has(dateKey)) {
      currentDate = addDays(currentDate, 1);
      continue;
    }

    const dayOfWeek = currentDate.getDay();
    const dayTemplates = templates.filter(t => t.dayOfWeek === dayOfWeek);

    for (const template of dayTemplates) {
      const compositeKey = `${template.id}|${dateKey}`;
      if (!lookup.has(compositeKey)) {
        tasksToCreate.push({
          userId,
          templateId: template.id,
          termId: schedule.termId,
          date: currentDate,
          startTime: template.startTime,
          endTime: template.endTime,
          subject: template.subject,
          type: template.type,
          isMissed: false,
          isDeleted: false
        });
        lookup.add(compositeKey);
      }
    }
    currentDate = addDays(currentDate, 1);
  }

  if (tasksToCreate.length > 0) {
    await prisma.task.createMany({ data: tasksToCreate });
  }
}

/**
 * Utility: Find and mark tasks as missed if their scheduled time is past and they have no proof
 */
export async function checkAndMarkMissedTasks(userId: string) {
  // Same gate as generation: a paused or finished term must not accumulate
  // "missed" work while the user is legitimately not studying.
  const schedule = await getScheduleState(userId);
  if (!schedule.isRunning) return;

  const tz = await getUserTimezone(userId);
  const now = getZonedNow(tz);

  // Scoped to the ACTIVE year, like the generation gate above it. A finished
  // year's leftovers are history and must not start being marked missed
  // because the user opened the app in a new one.
  const scope = await getActiveScope(userId);

  // Find all active tasks of today or earlier that are not done, not missed, have no proof, and are not deleted
  const activeTasks = await prisma.task.findMany({
    where: {
      userId,
      ...byTerm(scope),
      isDone: false,
      isMissed: false,
      isDeleted: false,
      workDescription: null,
      proofPdfUrl: null,
      date: { lte: endOfDay(now) }
    }
  });

  const tasksToMark = [];

  for (const task of activeTasks) {
    if (!task.endTime || !task.endTime.includes(':')) continue;
    if (!task.startTime || !task.startTime.includes(':')) continue;

    if (now.getTime() > taskEndsAt(task.date, task.startTime, task.endTime).getTime()) {
      tasksToMark.push(task.id);
    }
  }

  if (tasksToMark.length === 0) return;

  // A block you focused on was not missed, whatever happened to its tick: a
  // session can end on a screen that saves the time but not the tick, or be
  // finished after the block's end time. Recorded focus time is the evidence.
  const focused = await prisma.xpEvent.findMany({
    where: { userId, source: 'FOCUS', taskId: { in: tasksToMark }, focusSeconds: { gt: 0 } },
    select: { taskId: true },
  });
  const studied = new Set(focused.map((event) => event.taskId));
  const missed = tasksToMark.filter((id) => !studied.has(id));

  if (missed.length > 0) {
    await prisma.task.updateMany({
      where: {
        id: { in: missed }
      },
      data: {
        isMissed: true
      }
    });
  }
}

/**
 * Fetch today's tasks with priority logic
 */
export async function getTodayTasks() {
  const userId = await getUserId();
  if (!userId) return [];

  const tz = await getUserTimezone(userId);
  const today = getZonedNow(tz);
  await ensureTasksGenerated(today, today);
  await checkAndMarkMissedTasks(userId);

  const start = startOfDay(today);
  const end = endOfDay(today);
  const scope = await getViewScope(userId);

  const tasks = await prisma.task.findMany({
    where: {
      userId,
      ...byTerm(scope),
      date: { gte: start, lte: end },
      isDeleted: false
    },
    include: { template: true },
    orderBy: { startTime: 'asc' }
  });

  const upcomingExams = await prisma.examEvent.findMany({
    where: {
      userId,
      ...byTerm(scope),
      date: { gte: start, lte: addDays(start, 7) }
    }
  });

  const urgentSubjects = new Set(upcomingExams.map(e => normalizeSubject(e.title)));

  return tasks.map(task => ({
    ...task,
    isUrgent: urgentSubjects.has(normalizeSubject(task.subject))
  })).sort((a, b) => {
    if (a.isUrgent && !b.isUrgent) return -1;
    if (!a.isUrgent && b.isUrgent) return 1;
    
    // Within groups, sort by startTime
    const [ah, am] = a.startTime.split(':').map(Number);
    const [bh, bm] = b.startTime.split(':').map(Number);
    return (ah * 60 + am) - (bh * 60 + bm);
  });
}

/**
 * Fetch tomorrow's tasks
 */
export async function getTomorrowTasks() {
  const userId = await getUserId();
  if (!userId) return [];

  const tz = await getUserTimezone(userId);
  const tomorrow = addDays(getZonedNow(tz), 1);
  await ensureTasksGenerated(tomorrow, tomorrow);

  const start = startOfDay(tomorrow);
  const end = endOfDay(tomorrow);

  return prisma.task.findMany({
    where: {
      userId,
      ...byTerm(await getViewScope(userId)),
      date: { gte: start, lte: end },
      isDeleted: false
    },
    include: { template: true },
    orderBy: { startTime: 'asc' }
  });
}

/**
 * Fetch yesterday's tasks (completed ones)
 */
export async function getYesterdayTasks() {
  const userId = await getUserId();
  if (!userId) return [];

  const tz = await getUserTimezone(userId);
  const yesterday = addDays(getZonedNow(tz), -1);
  const start = startOfDay(yesterday);
  const end = endOfDay(yesterday);

  return prisma.task.findMany({
    where: {
      userId,
      ...byTerm(await getViewScope(userId)),
      date: { gte: start, lte: end },
      isDeleted: false,
      isDone: true
    },
    include: { template: true },
    orderBy: { startTime: 'asc' }
  });
}

/**
 * Tasks for a date range (the Month grid, and the AI's schedule summary).
 *
 * This used to generate up to a hard-coded 2026-06-30 and return every task
 * the user had ever had: months after that date showed nothing, and the read
 * grew forever. It now reads only the requested range, and generates only the
 * part of it that lies between today and the running term's end - generating
 * past days would manufacture blocks that are instantly marked missed, and
 * days after the term ends belong to no term.
 *
 * Without a range it covers last week to four weeks ahead, which is what the
 * AI summary needs to talk about "my schedule".
 */
export async function getAllTasks(range?: { from: Date; to: Date }) {
  const userId = await getUserId();
  if (!userId) return [];

  const tz = await getUserTimezone(userId);
  const today = startOfDay(getZonedNow(tz));
  const from = startOfDay(range?.from ?? addDays(today, -7));
  const to = endOfDay(range?.to ?? addDays(today, 28));

  const schedule = await getScheduleState(userId);
  const generateFrom = from > today ? from : today;
  const termEnd = schedule.termEndDate ? endOfDay(schedule.termEndDate) : null;
  const generateTo = termEnd && termEnd < to ? termEnd : to;
  if (generateFrom <= generateTo) {
    await ensureTasksGenerated(generateFrom, generateTo);
  }
  await checkAndMarkMissedTasks(userId);

  return prisma.task.findMany({
    where: {
      userId,
      ...byTerm(await getViewScope(userId)),
      isDeleted: false,
      date: { gte: from, lte: to },
    },
    include: { template: true },
    orderBy: { startTime: 'asc' }
  });
}

/**
 * Toggle task completion status
 */
export async function toggleTaskDone(taskId: string, isDone: boolean) {
  const userId = await getUserId();
  if (!userId) return;

  // A finished year is a record, not a workspace. The UI hides these
  // controls inside an archive; this is the guarantee behind that, because
  // hidden is not the same as prevented.
  await assertWritableScope(userId);

  await prisma.task.updateMany({
    where: { id: taskId, userId },
    data: {
      isDone,
      isMissed: isDone ? false : undefined
    }
  });

  if (isDone) {
    // Keyed on the task, so unticking and reticking cannot pay twice. This
    // used to grant +100 unconditionally on every call.
    await grantXp(userId, 100, 'TASK', `task:${taskId}`);
  }

  revalidatePath('/');
  revalidatePath('/history');
  revalidatePath('/calendar');
  revalidatePath('/timetable');
}

/**
 * Toggle task missed status
 */
export async function toggleTaskMissed(taskId: string, isMissed: boolean) {
  const userId = await getUserId();
  if (!userId) return;

  await assertWritableScope(userId);

  await prisma.task.updateMany({
    where: { id: taskId, userId },
    data: { 
      isMissed,
      isDone: isMissed ? false : undefined 
    }
  });
  revalidatePath('/');
  revalidatePath('/history');
  revalidatePath('/calendar');
  revalidatePath('/timetable');
}

export async function updateTaskProof(formData: FormData) {
  const userId = await getUserId();
  if (!userId) return { error: 'Unauthorized' };

  // A finished year is a record, not a workspace. This action reports failure
  // by returning it, so the refusal is returned rather than thrown.
  if (await isViewingArchive(userId)) return { error: ARCHIVE_WRITE_ERROR };

  const taskId = formData.get('taskId') as string;
  const description = formData.get('description') as string;
  const file = formData.get('file') as File;

  let proofPdfUrl = undefined;

  if (file && file.size > 0) {
    try {
      proofPdfUrl = await saveUpload(file, 'proof');
    } catch (e: any) {
      return { error: e.message || 'Failed to upload file.' };
    }
  }

  await prisma.task.updateMany({
    where: { id: taskId, userId },
    data: { 
      workDescription: description,
      ...(proofPdfUrl ? { proofPdfUrl } : {})
    }
  });

  revalidatePath('/');
  revalidatePath('/history');
  return { success: true };
}

export async function getSubjectStats(subject: string) {
  const userId = await getUserId();
  if (!userId) return null;

  const normalized = normalizeSubject(subject);
  const tasks = await prisma.task.findMany({
    where: {
      userId,
      ...byTerm(await getViewScope(userId)),
      subject: { contains: normalized },
      isDeleted: false
    }
  });

  const doneTasks = tasks.filter(t => t.isDone);
  const totalMinutes = doneTasks.reduce((acc, t) => {
    const [sH, sM] = t.startTime.split(':').map(Number);
    const [eH, eM] = t.endTime.split(':').map(Number);
    let mins = (eH * 60 + eM) - (sH * 60 + sM);
    if (mins < 0) mins += 1440;
    return acc + mins;
  }, 0);

  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;

  return {
    totalSessions: tasks.length,
    completedSessions: doneTasks.length,
    completionRate: tasks.length > 0 ? Math.round((doneTasks.length / tasks.length) * 100) : 0,
    timeSpent: hours > 0 ? `${hours}h ${mins}m` : `${mins}m`,
    totalMinutes
  };
}

/**
 * Logic-based Deletion
 */
export async function deleteTask(taskId: string) {
  const userId = await getUserId();
  if (!userId) return { success: false };

  // Outside the try, so the refusal reaches the caller as itself rather than
  // being flattened into the generic { success: false } below.
  if (await isViewingArchive(userId)) {
    return { success: false, error: ARCHIVE_WRITE_ERROR };
  }

  try {
    await prisma.task.updateMany({
      where: { id: taskId, userId },
      data: { isDeleted: true }
    });
    await prisma.homework.updateMany({ where: { taskId, userId }, data: { taskId: null, plannedDate: null } });
    revalidatePath('/');
    revalidatePath('/calendar');
    revalidatePath('/history');
    revalidatePath('/homeworks');
    revalidatePath('/timetable');
    return { success: true };
  } catch (error) {
    return { success: false };
  }
}

/**
 * Fetch history tasks
 */
export async function getHistoryTasks() {
  const userId = await getUserId();
  if (!userId) return [];

  return prisma.task.findMany({
    where: {
      userId,
      ...byTerm(await getViewScope(userId)),
      isDeleted: false,
      OR: [ { isDone: true }, { isMissed: true } ]
    },
    include: { template: true },
    orderBy: { date: 'desc' }
  });
}

/**
 * Fetch all templates
 */
export async function getTemplates() {
  const userId = await getUserId();
  if (!userId) return [];

  // The timetable of the year being VIEWED, so an archived year still shows
  // the schedule it was actually run on.
  return prisma.scheduleTemplate.findMany({
    where: { userId, ...byClass(await getViewScope(userId)) },
    orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }]
  });
}

/**
 * Delete a template
 */
/**
 * What deleting a timetable block would actually destroy.
 *
 * Task.template is ON DELETE CASCADE, so removing a block takes every task
 * ever generated from it - including finished ones carrying a written
 * description and an uploaded proof of work. The UI has to be able to say so
 * before the user commits.
 */
export async function getTemplateDeletionImpact(id: string) {
  const userId = await getUserId();
  if (!userId) return { completed: 0, pending: 0, subject: '' };

  const [template, completed, pending] = await Promise.all([
    prisma.scheduleTemplate.findFirst({ where: { id, userId }, select: { subject: true } }),
    prisma.task.count({ where: { templateId: id, userId, isDeleted: false, isDone: true } }),
    prisma.task.count({ where: { templateId: id, userId, isDeleted: false, isDone: false } }),
  ]);

  return { completed, pending, subject: template?.subject ?? '' };
}

/**
 * Delete a recurring timetable block WITHOUT taking finished work with it.
 *
 * This used to be a bare deleteMany fired straight from an unconfirmed icon
 * button, and the cascade did the rest: one click removed the block and every
 * task it had ever produced, completed history included.
 *
 * Completed tasks are detached first - templateId set to null, which is the
 * same shape a one-off task has - so they survive as history. Only the undone
 * instances go, which is what removing a block from your timetable should mean.
 */
export async function deleteTemplate(id: string) {
  const userId = await getUserId();
  if (!userId) return;

  await assertWritableScope(userId);

  await prisma.task.updateMany({
    where: {
      templateId: id,
      userId,
      OR: [
        { isDone: true },
        { proofPdfUrl: { not: null } },
        { workDescription: { not: null } },
      ],
    },
    data: { templateId: null },
  });

  await softDelete(prisma, 'scheduleTemplate', { id, userId });

  revalidatePath('/manage');
  revalidatePath('/history');
  revalidatePath('/');
}

/**
 * Create a new template
 */
export async function createTemplate(data: {
  dayOfWeek: number;
  subject: string;
  startTime: string;
  endTime: string;
  deadlineDay: string;
  type: string;
}, onClash?: ClashResolution): Promise<{ success: true } | { error: string } | { clash: ClashInfo }> {
  const userId = await getUserId();
  if (!userId) return { error: 'You are signed out. Sign in and try again.' };

  const decision = decideSlot(data, await routineDay(userId, data.dayOfWeek), onClash);
  if (!('slot' in decision)) return decision;

  const scope = await requireWritableScope(userId);
  for (const block of decision.clear) await deleteTemplate(block.id);
  await prisma.scheduleTemplate.create({
    data: { ...data, ...decision.slot, userId, ...byClass(scope) }
  });
  revalidatePath('/manage');
  return { success: true };
}

/** The routine blocks on a weekday, shaped for a clash check. */
async function routineDay(userId: string, dayOfWeek: number, exceptId?: string): Promise<DayBlocks> {
  const templates = await getTemplatesForUser(userId);
  const on = (day: number) => templates.filter((t) => t.dayOfWeek === day && t.id !== exceptId);
  return { today: on(dayOfWeek), yesterday: on((dayOfWeek + 6) % 7), tomorrow: on((dayOfWeek + 1) % 7) };
}

/**
 * Update an existing task (move day or change time)
 */
export async function updateTask(
  taskId: string,
  data: { dateKey?: string; startTime?: string; endTime?: string },
  onClash?: ClashResolution
): Promise<{ success: true } | { error: string } | { clash: ClashInfo }> {
  const userId = await getUserId();
  if (!userId) return { error: 'You are signed out. Sign in and try again.' };

  const existing = await prisma.task.findUnique({
    where: { id: taskId }
  });

  if (!existing || existing.userId !== userId) return { error: 'That block no longer exists.' };

  await assertWritableScope(userId);

  if (data.dateKey !== undefined && !isDateKey(data.dateKey)) return { error: 'Pick a valid date.' };
  if (data.startTime !== undefined && !isTime(data.startTime)) return { error: 'Enter a start time like 19:30.' };
  if (data.endTime !== undefined && !isTime(data.endTime)) return { error: 'Enter an end time like 21:00.' };

  const tz = await getUserTimezone(userId);
  const currentKey = taskDayKey(existing.date, tz);
  const targetKey = data.dateKey ?? currentKey;
  const moved = targetKey !== currentKey;
  let slot = { startTime: data.startTime ?? existing.startTime, endTime: data.endTime ?? existing.endTime };
  if (slot.startTime === slot.endTime) return { error: 'The block needs to end at a different time from when it starts.' };

  // A finished block is a record of what happened, so correcting it clashes with nothing.
  const changed = moved || slot.startTime !== existing.startTime || slot.endTime !== existing.endTime;
  if (changed && !existing.isDone) {
    const decision = decideSlot(slot, await openBlocksAround(userId, targetKey, tz, taskId), onClash);
    if (!('slot' in decision)) return decision;
    await clearBlocks(userId, decision.clear.map((block) => block.id));
    slot = decision.slot;
  }

  const date = taskDateFromKey(targetKey);

  if (moved && existing.templateId) {
    await prisma.task.updateMany({
      where: { id: taskId, userId },
      data: { isDeleted: true }
    });

    await prisma.task.create({
      data: {
        userId,
        // Moving a block keeps the year it belonged to; it is the same piece
        // of work on a different day, not new work in the current year.
        termId: existing.termId,
        templateId: existing.templateId,
        subject: existing.subject,
        type: existing.type,
        ...slot,
        date,
        isDone: existing.isDone,
        isMissed: existing.isMissed,
        isDeleted: false
      }
    });
  } else {
    await prisma.task.updateMany({
      where: { id: taskId, userId },
      data: { ...slot, ...(moved ? { date } : {}) }
    });
    if (moved) await prisma.homework.updateMany({ where: { taskId, userId }, data: { plannedDate: date } });
  }

  revalidatePath('/');
  revalidatePath('/calendar');
  revalidatePath('/timetable');
  revalidatePath('/homeworks');
  return { success: true };
}

/**
 * Fetch marked days
 */
export async function getMarkedDays() {
  const userId = await getUserId();
  if (!userId) return [];

  const marked = await prisma.markedDay.findMany({
    where: { userId, ...byTerm(await getViewScope(userId)) },
  });
  return marked.map(m => m.date);
}

/**
 * Toggle marked day
 */
export async function toggleMarkedDay(date: Date, isMarked: boolean) {
  const userId = await getUserId();
  if (!userId) return;

  const normalizedDate = startOfDay(date);
  if (isMarked) {
    // The (userId, date) unique key predates academic years, so a day can only
    // ever belong to one of them - which is true anyway, since two years never
    // cover the same calendar day.
    const stamp = await requireTermStamp(userId);
    await prisma.markedDay.upsert({
      where: { userId_date: { userId, date: normalizedDate } },
      update: {},
      create: { userId, date: normalizedDate, ...stamp }
    });
  } else {
    await softDelete(prisma, 'markedDay', { userId, date: normalizedDate });
  }
  revalidatePath('/calendar');
}

/**
 * Exam periods: stretches of days where the weekly routine is off and the
 * student plans each day themselves.
 */
export async function getExamPeriods() {
  const userId = await getUserId();
  if (!userId) return [];
  return examPeriodsFor(userId);
}

function revalidatePlanViews() {
  revalidatePath('/');
  revalidatePath('/calendar');
  revalidatePath('/timetable');
}

export async function saveExamPeriod(input: { id?: string; name?: string | null; startDay: string; endDay: string }): Promise<{ success: true; id: string } | { error: string }> {
  const userId = await getUserId();
  if (!userId) return { error: 'You are signed out. Sign in and try again.' };

  const periods = await examPeriodsFor(userId);
  const existing = input.id ? periods.find((p) => p.id === input.id) : null;
  if (input.id && !existing) return { error: 'That exam period no longer exists.' };

  const checked = validatePeriod(input, periods.filter((p) => p.id !== input.id));
  if (!checked.ok) return { error: checked.error };

  let id: string;
  if (existing) {
    await prisma.examPeriod.update({ where: { id: existing.id }, data: checked.value });
    id = existing.id;
  } else {
    let stamp: { termId?: string };
    try {
      stamp = await requireTermStamp(userId);
    } catch {
      return { error: 'You are viewing a finished year. Switch back to this year to plan exams.' };
    }
    id = (await prisma.examPeriod.create({ data: { userId, ...checked.value, ...stamp }, select: { id: true } })).id;
  }

  // At once, not the next time each day comes into view: the routine blocks
  // already made for upcoming days in the period go now. Days a shortened
  // period no longer covers get the routine back when they are next shown.
  const tz = await getUserTimezone(userId);
  await withdrawRoutineOnDays(userId, examDaysBetween([checked.value], checked.value.startDay, checked.value.endDay).keys(), tz);
  if (existing && freedDays(existing, checked.value).length > 0) {
    const freed = freedDays(existing, checked.value).filter((day) => day >= todayKey(tz));
    if (freed.length > 0) await ensureTasksGenerated(taskDateFromKey(freed[0]), taskDateFromKey(freed[freed.length - 1]));
  }
  revalidatePlanViews();
  return { success: true, id };
}

export async function deleteExamPeriod(id: string): Promise<{ success: true } | { error: string }> {
  const userId = await getUserId();
  if (!userId) return { error: 'You are signed out. Sign in and try again.' };

  const period = (await examPeriodsFor(userId)).find((p) => p.id === id);
  if (!period) return { success: true };
  await softDelete(prisma, 'examPeriod', { id, userId });

  // The routine comes back on the period's days from today on.
  const tz = await getUserTimezone(userId);
  const freed = freedDays(period, null).filter((day) => day >= todayKey(tz));
  if (freed.length > 0) await ensureTasksGenerated(taskDateFromKey(freed[0]), taskDateFromKey(freed[freed.length - 1]));
  revalidatePlanViews();
  return { success: true };
}

/**
 * Sync and fetch user streak
 */
export async function syncStreak() {
  const userId = await getUserId();
  if (!userId) return null;
  return syncStreakFor(userId);
}

/**
 * Memoised per request.
 *
 * The app layout calls syncStreak on every navigation and the dashboard calls
 * it again for its own render, so this ran twice per page - about twelve
 * sequential round trips, which at ~165ms each is two seconds of pure
 * duplication. It also WRITES (streak advance, XP), so running it once per
 * request is more correct, not just faster.
 */
/**
 * Every UserProgress column except geminiApiKey and openaiApiKey.
 *
 * Written as an explicit allowlist rather than an omit, so a NEW secret column
 * added to the schema is excluded by default instead of silently leaking the
 * day it is introduced.
 */
const PROGRESS_WITHOUT_KEYS = {
  id: true,
  userId: true,
  name: true,
  bio: true,
  school: true,
  avatarUrl: true,
  // Not a secret: the app celebrates on it (components/birthday).
  birthday: true,
  currentStreak: true,
  longestStreak: true,
  lastActiveDate: true,
  schoolEndDate: true,
  primaryAiProvider: true,
  ollamaEnabled: true,
  ollamaBaseUrl: true,
  ollamaModel: true,
  ollamaVisionModel: true,
  focusSessions: true,
  totalFocusMinutes: true,
  xp: true,
  level: true,
  dailySummaryTime: true,
  timezone: true,
  // Not a secret and needed by the chrome: AppShell decides whether to open the
  // welcome tour from it, so it has to reach the client.
  onboardedAt: true,
  // Same reason: whether first-run setup is still outstanding.
  setupCompletedAt: true,
  updatedAt: true,
  deletedAt: true,
} as const;

const syncStreakFor = cache(async function syncStreakFor(userId: string) {

  const tz = await getUserTimezone(userId);
  const today = startOfDay(getZonedNow(tz));

  // Every field EXCEPT the API keys.
  //
  // This used to be a bare findUnique, so the row came back complete - and
  // syncStreak's result is handed to client components on /ai, /history,
  // /ranks, /streak and /exams. That put the user's live, billing-linked
  // Gemini and OpenAI keys into the RSC payload of five pages, readable by any
  // browser extension or injected script. Nothing outside lib/ai-actions.ts
  // needs them, and that reads them directly.
  let progress = await prisma.userProgress.findUnique({
    where: { userId },
    select: PROGRESS_WITHOUT_KEYS,
  });
  if (!progress) {
    progress = await prisma.userProgress.create({
      data: { userId },
      select: PROGRESS_WITHOUT_KEYS,
    });
  }

  // The streak now lives on the Class: it resets each academic year, while XP
  // and level stay lifetime on UserProgress. Legacy accounts and brand-new ones
  // both need a container before any of this can work.
  await ensureDefaultClass(userId);
  const schedule = await getScheduleState(userId);

  // Worked out from what was actually finished, so it cannot drift from the
  // record. The longest run covers every year; the current one belongs to this
  // year, because the streak resets with each academic year.
  const [allTasks, routine, terms] = await Promise.all([
    prisma.task.findMany({
      where: { userId, isDeleted: false },
      select: { date: true, isDone: true, termId: true },
    }),
    schedule.classId
      ? prisma.scheduleTemplate.findMany({ where: { userId, classId: schedule.classId }, select: { dayOfWeek: true } })
      : [],
    schedule.classId
      ? prisma.term.findMany({
          where: { classId: schedule.classId, status: { not: 'UPCOMING' } },
          select: { id: true, status: true, startDate: true, endDate: true, createdAt: true, updatedAt: true },
        })
      : [],
  ]);

  const todayStr = format(today, 'yyyy-MM-dd');
  const keyed = allTasks.map((t) => ({ day: taskDayKey(t.date, tz), isDone: t.isDone, termId: t.termId }));
  const firstDay = keyed.reduce((first, t) => (t.day < first ? t.day : first), todayStr);
  const holidays = new Set(holidaysBetween(tz, firstDay, todayStr).keys());
  const routineOff = new Set(examDaysBetween(await examPeriodsFor(userId), firstDay, todayStr).keys());
  const termWindows = terms.map((term) => ({
    from: taskDayKey(term.startDate ?? term.createdAt, tz),
    to: term.endDate ? taskDayKey(term.endDate, tz) : term.status === 'ACTIVE' ? todayStr : taskDayKey(term.updatedAt, tz),
  }));
  const routineWeekdays = routine.map((t) => t.dayOfWeek);
  const streakOver = (tasks: typeof keyed) =>
    computeStreak({
      studied: tasks.filter((t) => t.isDone).map((t) => t.day),
      planned: plannedDays({ taskDays: tasks.map((t) => t.day), routineWeekdays, termWindows, holidays, routineOff }),
      today: todayStr,
    });

  const termIds = new Set(terms.map((term) => term.id));
  const inThisYear = streakOver(keyed.filter((t) => t.termId !== null && termIds.has(t.termId)));
  const longest = Math.max(streakOver(keyed).longest, inThisYear.longest);

  const activeClass = schedule.classId
    ? await prisma.class.findUnique({ where: { id: schedule.classId } })
    : null;

  // Time off costs nothing by itself: with no term running nothing is planned,
  // so those days neither add to the streak nor end it.
  if (!activeClass || !schedule.isRunning) {
    if (activeClass && activeClass.currentStreak !== inThisYear.current) {
      await prisma.class.update({ where: { id: activeClass.id }, data: { currentStreak: inThisYear.current } });
    }
    if (progress.currentStreak !== inThisYear.current || progress.longestStreak !== longest) {
      await prisma.userProgress.updateMany({ where: { userId }, data: { currentStreak: inThisYear.current, longestStreak: longest } });
    }
    return {
      ...progress,
      currentStreak: inThisYear.current,
      longestStreak: longest,
      streakIncreased: false,
      yesterdayStats: null,
      streakPaused: true,
      scheduleReason: schedule.reason,
    };
  }

  const cls = activeClass;
  let streakIncreased = false;
  let yesterdayStats: {
    tasksCompleted: number;
    totalTasks: number;
    focusMinutes: number;
    xpEarned: number;
  } | null = null;

  const lastDate = cls.lastActiveDate ? startOfDay(cls.lastActiveDate) : null;
  const firstVisitToday = !lastDate || !isSameDay(lastDate, today);
  const yesterday = addDays(today, -1);
  const yesterdayKey = format(yesterday, 'yyyy-MM-dd');

  // The first visit of a day celebrates yesterday, only if yesterday earned it.
  if (firstVisitToday && inThisYear.current > 0 && keyed.some((t) => t.isDone && t.day === yesterdayKey)) {
    streakIncreased = true;
    // Keyed on the class and the day that was studied, so re-running the sync -
    // or a second device working out the same streak - cannot pay it twice.
    await grantXp(userId, 50 * inThisYear.current, 'STREAK', `streak:${cls.id}:${yesterdayKey}`);

    const yesterdayTasks = await prisma.task.findMany({
      where: {
        userId,
        // The streak belongs to this class, so the day it reports on does too.
        ...byTerm(await getActiveScope(userId)),
        date: { gte: startOfDay(yesterday), lte: endOfDay(yesterday) },
        isDeleted: false
      }
    });

    const completed = yesterdayTasks.filter(t => t.isDone).length;
    const totalTime = yesterdayTasks
      .filter(t => t.isDone)
      .reduce((acc, t) => {
        const [sH, sM] = t.startTime.split(':').map(Number);
        const [eH, eM] = t.endTime.split(':').map(Number);
        let mins = (eH * 60 + eM) - (sH * 60 + sM);
        if (mins < 0) mins += 1440;
        return acc + mins;
      }, 0);

    yesterdayStats = {
      tasksCompleted: completed,
      totalTasks: yesterdayTasks.length,
      focusMinutes: totalTime,
      xpEarned: 50 * inThisYear.current + (completed * 100) + (totalTime * 10)
    };
  }

  // Only when something changed: this runs on every page.
  if (firstVisitToday || cls.currentStreak !== inThisYear.current) {
    await prisma.class.update({
      where: { id: cls.id },
      data: { currentStreak: inThisYear.current, lastActiveDate: today },
    });
  }
  if (progress.currentStreak !== inThisYear.current || progress.longestStreak !== longest) {
    await prisma.userProgress.updateMany({ where: { userId }, data: { currentStreak: inThisYear.current, longestStreak: longest } });
  }

  // The XP grant changed xp and level, so the row read earlier is stale.
  if (streakIncreased) {
    progress = (await prisma.userProgress.findUnique({ where: { userId }, select: PROGRESS_WITHOUT_KEYS })) ?? progress;
  }

  return {
    ...progress,
    currentStreak: inThisYear.current,
    longestStreak: longest,
    streakIncreased,
    yesterdayStats,
    streakPaused: false,
    scheduleReason: schedule.reason,
  };
});

/**
 * Fetch the user's marked last day of school (or null).
 */
export async function getSchoolEndDate() {
  const userId = await getUserId();
  if (!userId) return null;

  const progress = await prisma.userProgress.findUnique({
    where: { userId },
    select: { schoolEndDate: true },
  });
  return progress?.schoolEndDate ?? null;
}

/**
 * Resume the streak after a school break: clear the break and roll the active
 * day forward to today so the streak continues from its frozen value.
 */
export async function resumeStreak() {
  const userId = await getUserId();
  if (!userId) return;

  const tz = await getUserTimezone(userId);
  const today = startOfDay(getZonedNow(tz));

  // Clears both the new Class-level pause and the legacy schoolEndDate flag,
  // so a user paused either way is properly resumed.
  await prisma.class.updateMany({
    where: { userId, status: 'ACTIVE', deletedAt: null },
    data: { pausedAt: null, lastActiveDate: today },
  });
  await prisma.userProgress.updateMany({
    where: { userId },
    data: { schoolEndDate: null, lastActiveDate: today },
  });
  revalidatePath('/');
  revalidatePath('/calendar');
  revalidatePath('/streak');
}

/**
 * Fetch full settings data for a user
 */
export async function getSettingsData() {
  const userId = await getUserId();
  if (!userId) return null;

  const [user, progress] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        createdAt: true,
        currentTerm: true,
      }
    }),
    syncStreak()
  ]);

  if (!user) return null;

  // Whether a key is set, and its last four characters - never the key itself.
  // The settings form used to receive the real keys and hold them in React
  // state, which put live billing-linked credentials in the page payload.
  const stored = await prisma.userProgress.findUnique({
    where: { userId },
    select: { geminiApiKey: true, openaiApiKey: true },
  });

  const hint = (key: string | null | undefined) =>
    key ? { configured: true as const, last4: key.slice(-4) } : { configured: false as const, last4: null };

  return {
    id: user.id,
    username: user.username,
    createdAt: user.createdAt,
    currentTerm: user.currentTerm,
    progress,
    aiKeys: {
      gemini: hint(stored?.geminiApiKey),
      openai: hint(stored?.openaiApiKey),
    },
  };
}

/**
 * Update current term
 */
export async function updateCurrentTerm(term: string) {
  const userId = await getUserId();
  if (!userId) return { error: "Unauthorized" };

  try {
    await prisma.user.update({
      where: { id: userId },
      data: { currentTerm: term }
    });
    revalidatePath('/settings');
    revalidatePath('/marks');
    return { success: true };
  } catch (error) {
    return { error: "Failed to update term." };
  }
}

/**
 * Update the user's timezone. Validated against the runtime's known IANA zones
 * so "today" math, the clock, and greetings all line up with where they study.
 */
/**
 * Record that this account has been shown the welcome tour.
 *
 * On the ACCOUNT, deliberately. The flag used to be a localStorage key, and the
 * desktop app binds the first free port from 3000 - so an install that started
 * on :3000 and later on :3001 was a different origin with different storage,
 * and the tour introduced itself again to somebody who had dismissed it a dozen
 * times. An account-level timestamp survives that, survives a new browser, and
 * travels to the user's other devices through sync.
 *
 * Called when the tour is finished AND when it is skipped, because from the
 * user's side those are the same statement: I have seen this.
 *
 * Idempotent, and the first answer wins - re-running the tour from the "Take a
 * tour" button must not rewrite the date the user actually first saw it.
 */
export async function markOnboarded() {
  const userId = await getUserId();
  if (!userId) return { error: 'Unauthorized' };

  await prisma.userProgress.updateMany({
    where: { userId, onboardedAt: null },
    data: { onboardedAt: new Date() },
  });
  return { success: true };
}

export async function updateTimezone(timezone: string) {
  const userId = await getUserId();
  if (!userId) return { error: "Unauthorized" };

  // Reject anything the platform can't actually resolve.
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    return { error: "Invalid timezone." };
  }

  try {
    await prisma.userProgress.update({
      where: { userId },
      data: { timezone }
    });
    // Timezone changes which calendar day tasks belong to, so refresh views.
    revalidatePath('/settings');
    revalidatePath('/');
    revalidatePath('/calendar');
    revalidatePath('/time');
    return { success: true };
  } catch (error) {
    return { error: "Failed to update timezone." };
  }
}


/**
 * Update an existing template
 */
export async function updateTemplate(id: string, data: {
  dayOfWeek?: number;
  subject?: string;
  startTime?: string;
  endTime?: string;
  deadlineDay?: string;
  type?: string;
}, onClash?: ClashResolution): Promise<{ success: true } | { error: string } | { clash: ClashInfo }> {
  const userId = await getUserId();
  if (!userId) return { error: 'You are signed out. Sign in and try again.' };

  await assertWritableScope(userId);

  const existing = await prisma.scheduleTemplate.findFirst({ where: { id, userId } });
  if (!existing) return { error: 'That block no longer exists.' };

  const dayOfWeek = data.dayOfWeek ?? existing.dayOfWeek;
  const slot = { startTime: data.startTime ?? existing.startTime, endTime: data.endTime ?? existing.endTime };
  const changed = dayOfWeek !== existing.dayOfWeek || slot.startTime !== existing.startTime || slot.endTime !== existing.endTime;
  const decision = changed
    ? decideSlot(slot, await routineDay(userId, dayOfWeek, id), onClash)
    : { slot, clear: [] };
  if (!('slot' in decision)) return decision;

  for (const block of decision.clear) await deleteTemplate(block.id);
  await prisma.scheduleTemplate.updateMany({
    where: { id, userId },
    data: { ...data, ...decision.slot }
  });
  // The blocks already made from it follow, or Week keeps the old times
  // (and shows clashes Study routine no longer has).
  await followRoutineEdit(userId, {
    id,
    dayOfWeek,
    startTime: decision.slot.startTime,
    endTime: decision.slot.endTime,
    subject: data.subject ?? existing.subject,
    type: data.type ?? existing.type,
  }, { dayOfWeek: existing.dayOfWeek, startTime: existing.startTime, endTime: existing.endTime }, await getUserTimezone(userId));
  revalidatePath('/manage');
  revalidatePath('/timetable');
  revalidatePath('/calendar');
  revalidatePath('/');
  return { success: true };
}

/**
 * Fetch unique subjects from templates, resources and mastery items
 */
export async function getUniqueSubjects() {
  const userId = await getUserId();
  if (!userId) return [];

  const scope = await getViewScope(userId);

  const [templates, resources, mastery, grades] = await Promise.all([
    prisma.scheduleTemplate.findMany({
      where: { userId, ...byClass(scope) },
      select: { subject: true }
    }),
    prisma.resource.findMany({
      where: { userId, ...byClass(scope) },
      select: { subject: true }
    }),
    prisma.masteryItem.findMany({
      where: { userId, ...byClass(scope) },
      select: { subject: true }
    }),
    prisma.subjectGrade.findMany({
      where: { reportCard: { userId, ...byTerm(scope) } },
      select: { subject: true }
    })
  ]);

  const allSubjectNames = [
    ...templates.map(t => t.subject),
    ...resources.map(r => r.subject),
    ...mastery.map(m => m.subject),
    ...grades.map(g => g.subject)
  ];

  const normalizedSet = new Set(allSubjectNames.map(s => normalizeSubject(s)));
  return Array.from(normalizedSet).sort();
}
/**
 * Delete all materials for a subject (Resources & Mastery)
 */
export async function deleteSubject(subject: string) {
  const userId = await getUserId();
  if (!userId) return;

  const normalized = normalizeSubject(subject);
  // Only this year's materials. Clearing a subject in Year 2 must not reach
  // back and delete the files and checklists from Year 1.
  const scoped = byClass(await requireWritableScope(userId));

  // 1. Delete all resources (and files)
  const resources = await prisma.resource.findMany({
    where: { userId, ...scoped, subject: normalized }
  });

  for (const res of resources) {
    if (res.type === 'FILE') {
      await removeStoredFile(res.url);
    }
  }

  await softDelete(prisma, 'resource', { userId, ...scoped, subject: normalized });

  // On the desktop the subject is also a folder. Clearing the subject clears
  // it, empty sub-folders included; otherwise the reconciler would rebuild
  // the rows from whatever was left behind on the next visit.
  if (libraryEnabled()) {
    const dir = subjectFolderPath(await getViewScope(userId), normalized);
    if (dir) await rm(dir, { recursive: true, force: true });
  }

  // 2. Delete all mastery items
  await softDelete(prisma, 'masteryItem', { userId, ...scoped, subject: normalized });

  revalidatePath('/resources');
  revalidatePath(`/resources/${encodeURIComponent(normalized)}`);
}

/**
 * Fetch resources for a subject
 */
export async function getResources(subject: string) {
  const userId = await getUserId();
  if (!userId) return [];

  const normalized = normalizeSubject(subject);
  // Materials only. FOLDER rows are the explorer's structure, not something
  // the focus page or the studio can open.
  return prisma.resource.findMany({
    where: { userId, ...byClass(await getViewScope(userId)), subject: normalized, type: { not: 'FOLDER' } },
    orderBy: { createdAt: 'desc' }
  });
}

/**
 * Add a new resource
 */
export async function addResource(formData: FormData) {
  const userId = await getUserId();
  if (!userId) return;

  const rawSubject = formData.get('subject') as string;
  const subject = normalizeSubject(rawSubject);
  const title = formData.get('title') as string;
  const type = formData.get('type') as 'LINK' | 'FILE';
  let url = '';

  const scope = await requireWritableScope(userId);
  let storedTitle = title;

  if (type === 'LINK') {
    url = formData.get('url') as string;
  } else {
    const file = formData.get('file') as File;
    if (!file) throw new Error('No file uploaded');
    // On the desktop the file is written under its subject's folder, and the
    // title the user typed becomes its name there - so the folder reads the
    // way the app does.
    const named = title.trim()
      ? new File([file], `${title.trim()}${extname(file.name)}`, { type: file.type })
      : file;
    const stored = await storeResourceFile(scope, subject, '', named);
    url = stored.url;
    storedTitle = stored.title;
  }

  await prisma.resource.create({
    data: { userId, subject, title: storedTitle, type, url, ...byClass(scope) }
  });
  
  revalidatePath('/resources');
  revalidatePath(`/resources/${encodeURIComponent(subject)}`);
  revalidatePath(`/focus`);
}

/**
 * Delete a resource
 */
export async function deleteResource(id: string, subject: string) {
  const userId = await getUserId();
  if (!userId) return;

  // Folders, library files and the flat store are all handled there; this
  // stays as the older call sites' entry point.
  const result = await deleteResourceItem(id);
  if (!result.success) throw new Error(result.error);

  const normalized = normalizeSubject(subject);
  revalidatePath('/resources');
  revalidatePath(`/resources/${encodeURIComponent(normalized)}`);
  revalidatePath(`/focus`);
}

/**
 * Fetch a specific task
 */
export async function getTaskById(id: string) {
  const userId = await getUserId();
  if (!userId) {
    console.error("getTaskById: No userId found");
    return null;
  }

  try {
    const task = await prisma.task.findFirst({ 
      where: { 
        id: id.trim(),
        userId: userId 
      }, 
      include: { template: true } 
    });

    if (!task) {
      console.error(`getTaskById: Task not found or ownership mismatch. ID: ${id}, UserID: ${userId}`);
      return null;
    }
    
    return task;
  } catch (error) {
    console.error("getTaskById error:", error);
    return null;
  }
}

/**
 * Fetch upcoming exam events
 */
export async function getEvents() {
  const userId = await getUserId();
  if (!userId) return [];

  return prisma.examEvent.findMany({
    where: { userId, ...byTerm(await getViewScope(userId)) },
    include: { subject: { select: { id: true, name: true } } },
    orderBy: { date: 'asc' }
  });
}

/**
 * Fetch a single exam event by id (ownership-checked)
 */
export async function getEventById(id: string) {
  const userId = await getUserId();
  if (!userId) return null;

  return prisma.examEvent.findFirst({
    where: { id, userId },
    include: { subject: { select: { id: true, name: true } } },
  });
}

/**
 * Fetch the study/revision sessions logged for a subject (most recent first).
 * Matches any task whose subject contains the normalized subject name, so
 * "Math" picks up both "Math" and "Math (revision)".
 */
export async function getSubjectSessions(subject: string) {
  const userId = await getUserId();
  if (!userId) return [];

  const normalized = normalizeSubject(subject);
  return prisma.task.findMany({
    where: {
      userId,
      ...byTerm(await getViewScope(userId)),
      subject: { contains: normalized },
      isDeleted: false,
    },
    orderBy: { date: 'desc' },
    take: 30,
  });
}

/**
 * Create an exam event
 */
export async function createEvent(data: { title?: string, subjectId?: string | null, date: Date, priority: string, startTime?: string | null, endTime?: string | null, category?: string | null }) {
  const userId = await getUserId();
  if (!userId) throw new Error('Sign in to add an exam.');

  const invalid = validateExamTimes(data.startTime, data.endTime);
  if (invalid) throw new Error(invalid);
  if (!Number.isFinite(new Date(data.date).getTime())) throw new Error('Pick a valid date.');

  // The subject names the exam; the category says which sitting it was.
  const subject = data.subjectId ? await prisma.subject.findFirst({ where: { id: data.subjectId, userId }, select: { id: true, name: true } }) : null;
  if (data.subjectId && !subject) throw new Error('That subject no longer exists. Pick another one.');
  const title = subject?.name ?? data.title?.trim();
  if (!title) throw new Error('Pick a subject for this exam.');

  await prisma.examEvent.create({
    data: {
      title,
      subjectId: subject?.id ?? null,
      priority: data.priority,
      startTime: data.startTime || null,
      endTime: data.endTime || null,
      category: normaliseCategory(data.category),
      userId,
      date: new Date(`${data.date.toISOString().slice(0, 10)}T00:00:00Z`),
      ...(await requireTermStamp(userId)),
    }
  });
  revalidatePath('/');
  revalidatePath('/exams');
  revalidatePath('/calendar');
}

/**
 * Delete an exam event
 */
export async function deleteEvent(id: string) {
  const userId = await getUserId();
  if (!userId) return;

  await assertWritableScope(userId);

  await softDelete(prisma, 'examEvent', { id, userId });
  revalidatePath('/');
}

/**
 * Create a quick task
 */
/**
 * Add a one-off study block. Times are saved exactly as entered (there used
 * to be a hidden 3-minute "prep buffer" that turned 23:57 into "24:00") and
 * every field is validated here, at the boundary (audit D09). Returns the new
 * task's id, or an error the form can show - callers must check it.
 *
 * `date` is "YYYY-MM-DD"; without it the block goes on today in the user's
 * own timezone.
 */
export async function createQuickTask(data: {
  subject: string;
  startTime: string;
  endTime: string;
  type: string;
  date?: string;
}, onClash?: ClashResolution): Promise<{ success: true; id: string } | { error: string } | { clash: ClashInfo }> {
  const userId = await getUserId();
  if (!userId) return { error: 'You are signed out. Sign in and try again.' };

  const checked = validateQuickTask(data);
  if (!checked.ok) return { error: checked.error };
  const { subject, startTime, endTime, type, dateKey } = checked.value;

  let date: Date;
  if (dateKey) {
    const [y, m, d] = dateKey.split('-').map(Number);
    date = new Date(y, m - 1, d);
  } else {
    date = startOfDay(getZonedNow(await getUserTimezone(userId)));
  }

  let stamp: { termId?: string };
  try {
    stamp = await requireTermStamp(userId);
  } catch {
    return { error: 'You are viewing a finished year. Switch back to this year to add tasks.' };
  }

  const tz = await getUserTimezone(userId);
  const decision = decideSlot({ startTime, endTime }, await openBlocksAround(userId, dateKey ?? todayKey(tz), tz), onClash);
  if (!('slot' in decision)) return decision;
  await clearBlocks(userId, decision.clear.map((block) => block.id));

  const task = await prisma.task.create({
    data: {
      userId,
      subject,
      ...decision.slot,
      type,
      date,
      isDone: false,
      isMissed: false,
      isDeleted: false,
      ...stamp,
    },
    select: { id: true },
  });
  revalidatePath('/');
  revalidatePath('/calendar');
  revalidatePath('/timetable');
  return { success: true, id: task.id };
}

/**
 * Weekly Summaries Logic
 * ----------------------------------------------------------------------
 * The stored WeeklySummary keeps the canonical grade + totals for the PDF
 * transcript, but the page is rendered from a richer, recomputed metrics
 * object (study hours, consistency, completion, streaks, improvement and a
 * daily breakdown) so the analytics dashboard always reflects real data.
 */

/** Duration of a single task in minutes, handling past-midnight blocks. */
function taskMinutes(t: { startTime: string; endTime: string }): number {
  const [sH, sM] = t.startTime.split(':').map(Number);
  const [eH, eM] = t.endTime.split(':').map(Number);
  let mins = (eH * 60 + eM) - (sH * 60 + sM);
  if (mins < 0) mins += 1440;
  return Math.max(0, mins);
}

type WeekTask = {
  date: Date;
  startTime: string;
  endTime: string;
  subject: string;
  isDone: boolean;
};

/**
 * Computes all per-week analytics from the week's tasks.
 *
 * "Study hours" = SCHEDULED time (every block on the timetable). This is the
 * headline effort metric and what drives the grade's hours floor. Completion
 * (done vs. scheduled) is tracked separately as a quality factor.
 */
function computeWeekMetrics(weekTasks: WeekTask[], start: Date, prevScheduledMinutes: number | null) {
  const completed = weekTasks.filter(t => t.isDone);

  const scheduledMinutes = weekTasks.reduce((acc, t) => acc + taskMinutes(t), 0);
  const completedMinutes = completed.reduce((acc, t) => acc + taskMinutes(t), 0);

  // Effort distribution across subjects (all scheduled study time).
  const breakdown: Record<string, number> = {};
  weekTasks.forEach(t => {
    const s = normalizeSubject(t.subject);
    breakdown[s] = (breakdown[s] || 0) + taskMinutes(t);
  });

  // Daily scheduled minutes, Monday(0) .. Sunday(6).
  const dailyMinutes = [0, 0, 0, 0, 0, 0, 0];
  const activeDaySet = new Set<number>();
  weekTasks.forEach(t => {
    const idx = Math.min(6, Math.max(0, differenceInDays(startOfDay(new Date(t.date)), start)));
    dailyMinutes[idx] += taskMinutes(t);
    activeDaySet.add(idx);
  });

  // Longest run of consecutive active days within the week.
  let weekStreak = 0;
  let run = 0;
  for (let d = 0; d < 7; d++) {
    if (activeDaySet.has(d)) { run++; weekStreak = Math.max(weekStreak, run); }
    else run = 0;
  }

  const performance = computeWeeklyPerformance({
    studiedMinutes: scheduledMinutes,
    scheduledMinutes,
    completedSessions: completed.length,
    totalSessions: weekTasks.length,
    activeDays: activeDaySet.size,
    weekStreak,
    prevStudiedMinutes: prevScheduledMinutes,
  });

  return {
    performance,
    scheduledMinutes,
    completedMinutes,
    breakdown,
    dailyMinutes,
    activeDays: activeDaySet.size,
    weekStreak,
    completedSessions: completed.length,
    totalSessions: weekTasks.length,
  };
}

export type EnrichedWeeklySummary = {
  id: string;
  startDate: Date;
  endDate: Date;
  grade: string;
  score: number;
  totalMinutes: number;       // scheduled study minutes (headline hours)
  completedMinutes: number;   // minutes actually marked done
  scheduledMinutes: number;
  subjectBreakdown: string;   // JSON: subject -> scheduled minutes
  performance: WeeklyPerformance;
  dailyMinutes: number[];     // Mon..Sun scheduled minutes
  activeDays: number;
  weekStreak: number;
  completedSessions: number;
  totalSessions: number;
  currentStreak: number;
  longestStreak: number;
};

/**
 * Builds an enriched summary for a legacy week that has no surviving tasks,
 * by reusing the values stored on the WeeklySummary row (sanitized). Prevents
 * old cards from rendering blank.
 */
function enrichFromStored(
  s: { id: string; startDate: Date; endDate: Date; grade: string; totalMinutes: number; subjectBreakdown: string },
  currentStreak: number,
  longestStreak: number,
): EnrichedWeeklySummary {
  const storedMinutes = Math.max(0, s.totalMinutes || 0);
  let breakdown: Record<string, number> = {};
  try { breakdown = JSON.parse(s.subjectBreakdown) || {}; } catch { /* ignore */ }
  // Drop any corrupt (negative) entries.
  breakdown = Object.fromEntries(Object.entries(breakdown).filter(([, v]) => Number(v) > 0));
  const breakdownTotal = Object.values(breakdown).reduce((a, v) => a + Number(v), 0);
  const minutes = storedMinutes > 0 ? storedMinutes : breakdownTotal;

  const performance = computeWeeklyPerformance({
    studiedMinutes: minutes,
    scheduledMinutes: minutes,
    completedSessions: 0,
    totalSessions: 0,
    activeDays: 0,
    weekStreak: 0,
    prevStudiedMinutes: null,
  });

  return {
    id: s.id,
    startDate: s.startDate,
    endDate: s.endDate,
    grade: performance.grade,
    score: performance.score,
    totalMinutes: minutes,
    completedMinutes: minutes,
    scheduledMinutes: minutes,
    subjectBreakdown: JSON.stringify(breakdown),
    performance,
    dailyMinutes: [0, 0, 0, 0, 0, 0, 0],
    activeDays: 0,
    weekStreak: 0,
    completedSessions: 0,
    totalSessions: 0,
    currentStreak,
    longestStreak,
  };
}

export async function getWeeklySummaries(): Promise<EnrichedWeeklySummary[]> {
  const userId = await getUserId();
  if (!userId) return [];

  // Auto-sync persisted summaries for the last few weeks (for PDF/history).
  await syncWeeklySummaries();

  const scope = await getViewScope(userId);

  const [summaries, progress] = await Promise.all([
    prisma.weeklySummary.findMany({
      where: { userId, ...byTerm(scope) },
      orderBy: { startDate: 'desc' },
    }),
    prisma.userProgress.findUnique({ where: { userId } }),
  ]);

  if (summaries.length === 0) return [];

  // Fetch every task across the full span of summaries in one query.
  const earliest = summaries[summaries.length - 1].startDate;
  const latest = summaries[0].endDate;
  const tasks = await prisma.task.findMany({
    where: { userId, ...byTerm(scope), date: { gte: earliest, lte: latest }, isDeleted: false },
    select: { date: true, startTime: true, endTime: true, subject: true, isDone: true },
  });

  // Scheduled minutes per week start (ISO date key) for improvement comparisons.
  const scheduledByWeek = new Map<string, number>();
  for (const s of summaries) {
    const start = startOfDay(new Date(s.startDate));
    const end = endOfDay(new Date(s.endDate));
    const wt = tasks.filter(t => {
      const d = new Date(t.date);
      return d >= start && d <= end;
    });
    scheduledByWeek.set(start.toISOString(), wt.reduce((acc, t) => acc + taskMinutes(t), 0));
  }

  const currentStreak = progress?.currentStreak ?? 0;
  const longestStreak = progress?.longestStreak ?? 0;

  return summaries.map((s): EnrichedWeeklySummary => {
    const start = startOfDay(new Date(s.startDate));
    const end = endOfDay(new Date(s.endDate));
    const weekTasks = tasks.filter(t => {
      const d = new Date(t.date);
      return d >= start && d <= end;
    });

    // Legacy week with no surviving tasks: fall back to the stored row so the
    // card never renders blank.
    if (weekTasks.length === 0) {
      return enrichFromStored(s, currentStreak, longestStreak);
    }

    const prevKey = startOfDay(addDays(start, -7)).toISOString();
    const prevScheduled = scheduledByWeek.has(prevKey) ? scheduledByWeek.get(prevKey)! : null;

    const m = computeWeekMetrics(weekTasks, start, prevScheduled);

    return {
      id: s.id,
      startDate: s.startDate,
      endDate: s.endDate,
      grade: m.performance.grade,
      score: m.performance.score,
      totalMinutes: m.scheduledMinutes,
      completedMinutes: m.completedMinutes,
      scheduledMinutes: m.scheduledMinutes,
      subjectBreakdown: JSON.stringify(m.breakdown),
      performance: m.performance,
      dailyMinutes: m.dailyMinutes,
      activeDays: m.activeDays,
      weekStreak: m.weekStreak,
      completedSessions: m.completedSessions,
      totalSessions: m.totalSessions,
      currentStreak,
      longestStreak,
    };
  });
}

export async function syncWeeklySummaries() {
  const userId = await getUserId();
  if (!userId) return;

  // Generating a summary WRITES, and it is triggered by simply opening the
  // page. Reading a finished year must not write to it, so this is a no-op
  // while an archive is open - the snapshots taken when the term ended are
  // what that year shows.
  if (await isViewingArchive(userId)) return;

  const tz = await getUserTimezone(userId);
  const now = getZonedNow(tz);
  const currentMonday = startOfDay(addDays(now, -(now.getDay() === 0 ? 6 : now.getDay() - 1)));

  // Generate summaries for the last 4 weeks (excluding current week if it hasn't ended)
  for (let i = 1; i <= 4; i++) {
    const monday = addDays(currentMonday, -7 * i);
    await generateWeeklySummary(monday);
  }
}

export async function generateWeeklySummary(mondayDate: Date) {
  const userId = await getUserId();
  if (!userId) return null;

  const start = startOfDay(mondayDate);
  const end = endOfDay(addDays(start, 6));

  // A summary is generated for the year you are in, from that year's tasks.
  const stamp = await requireTermStamp(userId);
  const scope = await getActiveScope(userId);

  const weekTasks = await prisma.task.findMany({
    where: { userId, ...byTerm(scope), date: { gte: start, lte: end }, isDeleted: false },
    select: { date: true, startTime: true, endTime: true, subject: true, isDone: true },
  });
  if (weekTasks.length === 0) return null;

  // Compare against previous week's scheduled study time for the improvement signal.
  const prevStart = startOfDay(addDays(start, -7));
  const prevEnd = endOfDay(addDays(prevStart, 6));
  const prevTasks = await prisma.task.findMany({
    where: { userId, ...byTerm(scope), date: { gte: prevStart, lte: prevEnd }, isDeleted: false },
    select: { startTime: true, endTime: true },
  });
  const prevScheduledMinutes = prevTasks.length > 0
    ? prevTasks.reduce((acc, t) => acc + taskMinutes(t), 0)
    : null;

  const m = computeWeekMetrics(weekTasks, start, prevScheduledMinutes);

  return prisma.weeklySummary.upsert({
    where: { userId_startDate_endDate: { userId, startDate: start, endDate: end } },
    update: { grade: m.performance.grade, totalMinutes: m.scheduledMinutes, subjectBreakdown: JSON.stringify(m.breakdown) },
    create: { userId, startDate: start, endDate: end, grade: m.performance.grade, totalMinutes: m.scheduledMinutes, subjectBreakdown: JSON.stringify(m.breakdown), ...stamp },
  });
}

/**
 * Daily Summaries Logic
 * ----------------------------------------------------------------------
 * Mirrors the weekly summary engine above but scoped to a single calendar
 * day. A summary is auto-generated once the user's chosen
 * `dailySummaryTime` has passed for "today"; recent days that have tasks
 * but no stored summary yet are backfilled the same way.
 */

type DayTask = {
  startTime: string;
  endTime: string;
  subject: string;
  isDone: boolean;
};

function computeDayMetrics(dayTasks: DayTask[], prevDayMinutes: number | null, currentStreak: number) {
  const completed = dayTasks.filter(t => t.isDone);

  const scheduledMinutes = dayTasks.reduce((acc, t) => acc + taskMinutes(t), 0);
  const completedMinutes = completed.reduce((acc, t) => acc + taskMinutes(t), 0);

  const breakdown: Record<string, number> = {};
  dayTasks.forEach(t => {
    const s = normalizeSubject(t.subject);
    breakdown[s] = (breakdown[s] || 0) + taskMinutes(t);
  });

  const performance = computeDailyPerformance({
    studiedMinutes: scheduledMinutes,
    completedSessions: completed.length,
    totalSessions: dayTasks.length,
    currentStreak,
    prevDayMinutes,
  });

  return {
    performance,
    scheduledMinutes,
    completedMinutes,
    breakdown,
    completedSessions: completed.length,
    totalSessions: dayTasks.length,
  };
}

export type EnrichedDailySummary = {
  id: string;
  date: Date;
  grade: string;
  score: number;
  totalMinutes: number;
  completedMinutes: number;
  subjectBreakdown: string;
  performance: WeeklyPerformance;
  completedSessions: number;
  totalSessions: number;
  currentStreak: number;
  tasks: { subject: string; startTime: string; endTime: string; isDone: boolean }[];
};

export async function getDailySummaries(): Promise<EnrichedDailySummary[]> {
  const userId = await getUserId();
  if (!userId) return [];

  await syncDailySummaries();

  const scope = await getViewScope(userId);

  const [summaries, progress] = await Promise.all([
    prisma.dailySummary.findMany({
      where: { userId, ...byTerm(scope) },
      orderBy: { date: 'desc' },
      take: 14,
    }),
    prisma.userProgress.findUnique({ where: { userId } }),
  ]);

  if (summaries.length === 0) return [];

  const currentStreak = progress?.currentStreak ?? 0;

  const earliest = summaries[summaries.length - 1].date;
  const latest = summaries[0].date;
  const tasks = await prisma.task.findMany({
    where: { userId, ...byTerm(scope), date: { gte: startOfDay(earliest), lte: endOfDay(latest) }, isDeleted: false },
    select: { date: true, startTime: true, endTime: true, subject: true, isDone: true },
    orderBy: { startTime: 'asc' },
  });

  const minutesByDay = new Map<string, number>();
  for (const t of tasks) {
    const key = startOfDay(new Date(t.date)).toISOString();
    minutesByDay.set(key, (minutesByDay.get(key) || 0) + taskMinutes(t));
  }

  return summaries.map((s): EnrichedDailySummary => {
    const dayStart = startOfDay(new Date(s.date));
    const dayEnd = endOfDay(dayStart);
    const dayTasks = tasks.filter(t => {
      const d = new Date(t.date);
      return d >= dayStart && d <= dayEnd;
    });

    // Legacy day with no surviving tasks: fall back to the stored row so the
    // card never renders blank.
    if (dayTasks.length === 0) {
      const performance = computeDailyPerformance({
        studiedMinutes: s.totalMinutes, completedSessions: 0, totalSessions: 0, currentStreak, prevDayMinutes: null,
      });
      return {
        id: s.id, date: s.date, grade: performance.grade, score: performance.score,
        totalMinutes: s.totalMinutes, completedMinutes: s.completedMinutes, subjectBreakdown: s.subjectBreakdown,
        performance, completedSessions: 0, totalSessions: 0, currentStreak, tasks: [],
      };
    }

    const prevKey = startOfDay(addDays(dayStart, -1)).toISOString();
    const prevMinutes = minutesByDay.has(prevKey) ? minutesByDay.get(prevKey)! : null;

    const m = computeDayMetrics(dayTasks, prevMinutes, currentStreak);

    return {
      id: s.id,
      date: s.date,
      grade: m.performance.grade,
      score: m.performance.score,
      totalMinutes: m.scheduledMinutes,
      completedMinutes: m.completedMinutes,
      subjectBreakdown: JSON.stringify(m.breakdown),
      performance: m.performance,
      completedSessions: m.completedSessions,
      totalSessions: m.totalSessions,
      currentStreak,
      tasks: dayTasks.map(t => ({ subject: t.subject, startTime: t.startTime, endTime: t.endTime, isDone: t.isDone })),
    };
  });
}

export async function syncDailySummaries() {
  const userId = await getUserId();
  if (!userId) return;

  // Same reason as syncWeeklySummaries: this is a write on a read path.
  if (await isViewingArchive(userId)) return;

  const progress = await prisma.userProgress.findUnique({ where: { userId }, select: { dailySummaryTime: true, timezone: true } });
  const now = getZonedNow(progress?.timezone || DEFAULT_TIMEZONE);
  const today = startOfDay(now);
  const includeToday = isDailySummaryDue(now, progress?.dailySummaryTime);

  // Backfill the last two weeks, plus today once its generation time has passed.
  for (let i = includeToday ? 0 : 1; i <= 13; i++) {
    await generateDailySummary(addDays(today, -i));
  }
}

export async function generateDailySummary(date: Date) {
  const userId = await getUserId();
  if (!userId) return null;

  const start = startOfDay(date);
  const end = endOfDay(start);

  const stamp = await requireTermStamp(userId);
  const scope = await getActiveScope(userId);

  const [dayTasks, prevTasks, progress] = await Promise.all([
    prisma.task.findMany({
      where: { userId, ...byTerm(scope), date: { gte: start, lte: end }, isDeleted: false },
      select: { startTime: true, endTime: true, subject: true, isDone: true },
    }),
    prisma.task.findMany({
      where: { userId, ...byTerm(scope), date: { gte: startOfDay(addDays(start, -1)), lte: endOfDay(addDays(start, -1)) }, isDeleted: false },
      select: { startTime: true, endTime: true },
    }),
    prisma.userProgress.findUnique({ where: { userId }, select: { currentStreak: true } }),
  ]);
  if (dayTasks.length === 0) return null;

  const prevMinutes = prevTasks.length > 0 ? prevTasks.reduce((acc, t) => acc + taskMinutes(t), 0) : null;
  const m = computeDayMetrics(dayTasks, prevMinutes, progress?.currentStreak ?? 0);

  return prisma.dailySummary.upsert({
    where: { userId_date: { userId, date: start } },
    update: { grade: m.performance.grade, totalMinutes: m.scheduledMinutes, completedMinutes: m.completedMinutes, subjectBreakdown: JSON.stringify(m.breakdown) },
    create: { userId, date: start, grade: m.performance.grade, totalMinutes: m.scheduledMinutes, completedMinutes: m.completedMinutes, subjectBreakdown: JSON.stringify(m.breakdown), ...stamp },
  });
}

/**
 * Updates the local time-of-day ("HH:MM") at which the daily summary should
 * auto-generate. Validated as a strict 24h time string.
 */
export async function updateDailySummaryTime(time: string) {
  const userId = await getUserId();
  if (!userId) return;
  if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(time)) return;

  await prisma.userProgress.upsert({
    where: { userId },
    update: { dailySummaryTime: time },
    create: { userId, dailySummaryTime: time },
  });
  revalidatePath('/summaries');
}

/**
 * Overall (lifetime) Summary
 * ----------------------------------------------------------------------
 * Computed on demand (not persisted) when the user clicks "Generate Overall
 * Summary". The grade reflects the AVERAGE weekly performance across the
 * user's entire tracked history, so the existing weekly grading scale stays
 * meaningful instead of needing a third set of thresholds.
 */
export type OverallSummary = {
  grade: string;
  score: number;
  totalMinutes: number;
  completedMinutes: number;
  subjectBreakdown: string;
  performance: WeeklyPerformance;
  weekdayMinutes: number[]; // Mon..Sun, lifetime totals
  activeDays: number;
  totalDaysSpanned: number;
  completedSessions: number;
  totalSessions: number;
  currentStreak: number;
  longestStreak: number;
  firstDate: Date;
  lastDate: Date;
};

export async function getOverallSummary(): Promise<OverallSummary | null> {
  const userId = await getUserId();
  if (!userId) return null;

  // DELIBERATELY NOT YEAR-SCOPED. This is the lifetime view - "everything you
  // have ever tracked", spanning every academic year - and it is the companion
  // to the per-year term and class summaries in lib/summary.ts. Scoping it
  // would leave the app with two identical per-year summaries and no all-time
  // one. See also getInsightsData's 'lifetime' scope.
  const [tasks, progress] = await Promise.all([
    prisma.task.findMany({
      where: { userId, isDeleted: false },
      select: { date: true, startTime: true, endTime: true, subject: true, isDone: true },
      orderBy: { date: 'asc' },
    }),
    prisma.userProgress.findUnique({ where: { userId } }),
  ]);
  if (tasks.length === 0) return null;

  const completed = tasks.filter(t => t.isDone);
  const scheduledMinutes = tasks.reduce((acc, t) => acc + taskMinutes(t), 0);
  const completedMinutes = completed.reduce((acc, t) => acc + taskMinutes(t), 0);

  const breakdown: Record<string, number> = {};
  const weekdayMinutes = [0, 0, 0, 0, 0, 0, 0]; // Mon..Sun
  const activeDaySet = new Set<string>();
  tasks.forEach(t => {
    const s = normalizeSubject(t.subject);
    breakdown[s] = (breakdown[s] || 0) + taskMinutes(t);

    const d = new Date(t.date);
    const jsDay = d.getDay(); // 0=Sun..6=Sat
    weekdayMinutes[jsDay === 0 ? 6 : jsDay - 1] += taskMinutes(t);
    activeDaySet.add(startOfDay(d).toISOString());
  });

  const firstDate = tasks[0].date;
  const lastDate = tasks[tasks.length - 1].date;
  const totalDaysSpanned = Math.max(1, differenceInDays(startOfDay(new Date(lastDate)), startOfDay(new Date(firstDate))) + 1);
  const weeks = Math.max(1, totalDaysSpanned / 7);

  const currentStreak = progress?.currentStreak ?? 0;
  const longestStreak = progress?.longestStreak ?? 0;

  const performance = computeWeeklyPerformance({
    studiedMinutes: scheduledMinutes / weeks,
    scheduledMinutes: scheduledMinutes / weeks,
    completedSessions: completed.length,
    totalSessions: tasks.length,
    activeDays: Math.min(7, Math.round(activeDaySet.size / weeks)),
    weekStreak: Math.min(7, longestStreak),
    prevStudiedMinutes: null,
  });

  return {
    grade: performance.grade,
    score: performance.score,
    totalMinutes: scheduledMinutes,
    completedMinutes,
    subjectBreakdown: JSON.stringify(breakdown),
    performance,
    weekdayMinutes,
    activeDays: activeDaySet.size,
    totalDaysSpanned,
    completedSessions: completed.length,
    totalSessions: tasks.length,
    currentStreak,
    longestStreak,
    firstDate,
    lastDate,
  };
}

/**
 * Fetch mastery items for a subject
 */
export async function getMasteryItems(subject: string) {
  const userId = await getUserId();
  if (!userId) return [];

  const normalized = normalizeSubject(subject);
  return prisma.masteryItem.findMany({
    where: { userId, ...byClass(await getViewScope(userId)), subject: normalized },
    orderBy: { createdAt: 'asc' }
  });
}

/**
 * Add a new mastery item
 */
export async function addMasteryItem(subject: string, title: string) {
  const userId = await getUserId();
  if (!userId) return;

  const normalized = normalizeSubject(subject);
  await prisma.masteryItem.create({
    data: {
      userId,
      ...(await requireClassStamp(userId)),
      subject: normalized,
      title,
      isCompleted: false
    }
  });
  revalidatePath('/resources');
  revalidatePath('/subjects');
  revalidatePath(`/resources/${encodeURIComponent(normalized)}`);
  revalidatePath('/exams/[examId]', 'page');
}

/**
 * Toggle mastery item completion
 */
export async function toggleMasteryItem(id: string, isCompleted: boolean, subject: string) {
  const userId = await getUserId();
  if (!userId) return;

  await assertWritableScope(userId);

  const normalized = normalizeSubject(subject);
  await prisma.masteryItem.updateMany({
    where: { id, userId },
    data: { isCompleted }
  });
  revalidatePath('/resources');
  revalidatePath('/subjects');
  revalidatePath(`/resources/${encodeURIComponent(normalized)}`);
  revalidatePath('/exams/[examId]', 'page');
}

/**
 * Delete a mastery item
 */
export async function deleteMasteryItem(id: string, subject: string) {
  const userId = await getUserId();
  if (!userId) return;

  await assertWritableScope(userId);

  const normalized = normalizeSubject(subject);
  await softDelete(prisma, 'masteryItem', { id, userId });
  revalidatePath('/resources');
  revalidatePath('/subjects');
  revalidatePath(`/resources/${encodeURIComponent(normalized)}`);
  revalidatePath('/exams/[examId]', 'page');
}

/**
 * Update user profile name
 */
export async function updateUserName(name: string) {
  const userId = await getUserId();
  if (!userId) return;

  await prisma.userProgress.upsert({
    where: { userId },
    update: { name },
    create: { userId, name }
  });
  revalidatePath('/');
}

/**
 * Update Gemini API Key
 */
export async function updateGeminiKey(key: string) {
  const userId = await getUserId();
  if (!userId) return;

  await prisma.userProgress.upsert({
    where: { userId },
    update: { geminiApiKey: key },
    create: { userId, geminiApiKey: key }
  });
  revalidatePath('/settings');
  revalidatePath('/ai');
}

/**
 * DEBUG/MAINTENANCE: Clear all tasks
 */
export async function clearAllTasks() {
  const userId = await getUserId();
  if (!userId) return;

  // "Clear all tasks" means this year's, not every year you have ever studied.
  await softDelete(prisma, 'task', { userId, ...byTerm(await requireWritableScope(userId)) });
  revalidatePath('/');
  revalidatePath('/calendar');
}

/**
 * Log a focus session completion
 */
export async function logFocusSession(durationMinutes: number, earnedXp: number, measurement?: FocusMeasurement) {
  const userId = await getUserId();
  if (!userId) throw new Error('Sign in to save your focus session.');
  await recordFocus(prisma, userId, durationMinutes, earnedXp, measurement ?? {
    sessionId: randomUUID(), seconds: Math.round(durationMinutes * 60),
  });
  await recomputeXp(userId);
  revalidatePath('/history');
  if (measurement?.taskId && measurement.taskId !== 'free') revalidatePath(`/history/${measurement.taskId}`);
}

/**
 * Sticky Notes Actions
 */
export async function getStickyNotes() {
  const userId = await getUserId();
  if (!userId) return [];

  return prisma.stickyNote.findMany({
    where: { userId, ...byClass(await getViewScope(userId)) },
    orderBy: { createdAt: 'desc' }
  });
}

export async function createStickyNote(title: string, content: string, color: string) {
  const userId = await getUserId();
  if (!userId) return null;

  const note = await prisma.stickyNote.create({
    data: { userId, title, content, color, ...(await requireClassStamp(userId)) }
  });
  revalidatePath('/notes');
  return note;
}

export async function updateStickyNote(id: string, data: { title?: string, content?: string, color?: string, isDone?: boolean }) {
  const userId = await getUserId();
  if (!userId) return;

  await assertWritableScope(userId);

  await prisma.stickyNote.updateMany({
    where: { id, userId },
    data
  });
  revalidatePath('/notes');
}

export async function toggleStickyNoteDone(id: string, isDone: boolean) {
  const userId = await getUserId();
  if (!userId) return;

  await assertWritableScope(userId);

  await prisma.stickyNote.updateMany({
    where: { id, userId },
    data: { isDone }
  });
  revalidatePath('/notes');
}

export async function updateStickyNotePosition(id: string, x: number, y: number) {
  const userId = await getUserId();
  if (!userId) return;

  // Dragging a note persists its position, so it is an edit like any other.
  await assertWritableScope(userId);

  await prisma.stickyNote.updateMany({
    where: { id, userId },
    data: { x, y }
  });
  // Note: We don't revalidatePath here to avoid jarring UI resets during active dragging.
  // The UI is optimistic.
}

export async function deleteStickyNote(id: string) {
  const userId = await getUserId();
  if (!userId) return;

  await assertWritableScope(userId);

  await softDelete(prisma, 'stickyNote', { id, userId });
  revalidatePath('/notes');
}

export async function clearAllStickyNotes() {
  const userId = await getUserId();
  if (!userId) return;

  // This year's board only - the same reasoning as clearAllTasks.
  await softDelete(prisma, 'stickyNote', { userId, ...byClass(await requireWritableScope(userId)) });
  revalidatePath('/notes');
}

/**
 * Universal Search Action
 *
 * Every filter goes through containsInsensitive(): plain `contains` is
 * case-sensitive on Postgres and case-insensitive on SQLite, so searching
 * "physics" found nothing on the web and everything on the desktop build.
 *
 * Soft-deleted rows are excluded. Search was previously happy to offer a task
 * you had already deleted.
 */
export async function universalSearch(query: string) {
  const empty = {
    tasks: [], stickyNotes: [], tutorModules: [], projects: [], homeworks: [],
    subjects: [], exams: [], resources: [], notes: [], marks: [],
  };

  const userId = await getUserId();
  if (!userId || !query || query.length < 2) return empty;

  const like = containsInsensitive(query);

  // Search covers the year you are looking at. Offering a result from a
  // finished year would link to a page that, correctly, no longer shows it.
  const scope = await getViewScope(userId);
  const inClass = byClass(scope);
  const inTerm = byTerm(scope);

  const [
    tasks, stickyNotes, tutorModules, projects, homeworks,
    subjects, exams, resources, notes, marks,
  ] = await Promise.all([
    prisma.task.findMany({
      where: { userId, ...inTerm, isDeleted: false, deletedAt: null, subject: like },
      orderBy: { date: 'desc' },
      take: 5
    }),
    prisma.stickyNote.findMany({
      where: {
        userId,
        ...inClass,
        OR: [{ title: like }, { content: like }]
      },
      take: 5
    }),
    prisma.tutorModule.findMany({
      where: {
        userId,
        ...inClass,
        deletedAt: null,
        OR: [{ title: like }, { subject: like }, { notes: like }]
      },
      take: 5
    }),
    prisma.project.findMany({
      where: { userId, ...inClass, deletedAt: null, title: like },
      take: 5
    }),
    prisma.homework.findMany({
      where: {
        userId,
        ...inTerm,
        deletedAt: null,
        OR: [{ title: like }, { subject: like }]
      },
      take: 5
    }),
    prisma.subject.findMany({
      where: { userId, ...inClass, deletedAt: null, name: like },
      take: 5
    }),
    prisma.examEvent.findMany({
      where: {
        userId,
        ...inTerm,
        deletedAt: null,
        OR: [{ title: like }, { notes: like }, { subject: { name: like } }]
      },
      include: { subject: { select: { name: true } } },
      orderBy: { date: 'desc' },
      take: 5
    }),
    prisma.resource.findMany({
      where: {
        userId,
        ...inClass,
        deletedAt: null,
        type: { not: 'FOLDER' },
        OR: [{ title: like }, { subject: like }]
      },
      take: 5
    }),
    prisma.studioNote.findMany({
      where: {
        userId,
        ...inClass,
        deletedAt: null,
        OR: [{ subject: like }, { content: like }]
      },
      take: 5
    }),
    // Marks live on the report card's grades, so match the grade rows and
    // carry the card back for the link target. SubjectGrade has no term of its
    // own - it reaches the year through the card it is printed on.
    prisma.subjectGrade.findMany({
      where: {
        deletedAt: null,
        reportCard: { userId, ...inTerm, deletedAt: null },
        OR: [{ subject: like }, { grade: like }, { status: like }]
      },
      include: { reportCard: { select: { id: true, term: true } } },
      take: 5
    }),
  ]);

  return {
    tasks, stickyNotes, tutorModules, projects, homeworks,
    subjects, exams, resources, notes, marks,
  };
}

/**
 * DATA PORTABILITY: Export all user-specific data to JSON format
 */
export async function exportUserData() {
  const userId = await getUserId();
  if (!userId) return { error: "Unauthorized" };

  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        username: true,
        currentTerm: true,
        progress: true,
        templates: true,
        tasks: true,
        resources: true,
        examEvents: true,
        markedDays: true,
        examPeriods: true,
        stickyNotes: true,
        studioNotes: true,
        homeworks: true,
        projects: true,
        tutorModules: true,
      }
    });

    if (!user) return { error: "User not found" };

    // 1.1 names each row's year, so a restore can bring back the year it was
    // made in without copying finished years into it (lib/backup-scope.ts).
    const [scope, terms] = await Promise.all([
      getViewScope(userId),
      prisma.term.findMany({ where: { userId }, select: { id: true, classId: true } }),
    ]);

    return {
      success: true,
      data: {
        exportVersion: "1.1",
        exportedAt: new Date().toISOString(),
        activeClassId: scope?.classId ?? null,
        terms,
        username: user.username,
        currentTerm: user.currentTerm,
        progress: user.progress ? {
          name: user.progress.name,
          focusSessions: user.progress.focusSessions,
          totalFocusMinutes: user.progress.totalFocusMinutes,
          xp: user.progress.xp,
          level: user.progress.level,
          currentStreak: user.progress.currentStreak,
          longestStreak: user.progress.longestStreak,
        } : null,
        templates: user.templates.map(t => ({
          classId: t.classId,
          dayOfWeek: t.dayOfWeek,
          subject: t.subject,
          startTime: t.startTime,
          endTime: t.endTime,
          deadlineDay: t.deadlineDay,
          type: t.type
        })),
        tasks: user.tasks.map(t => ({
          termId: t.termId,
          date: t.date.toISOString(),
          startTime: t.startTime,
          endTime: t.endTime,
          subject: t.subject,
          isDone: t.isDone,
          isMissed: t.isMissed,
          isDeleted: t.isDeleted,
          type: t.type,
          workDescription: t.workDescription,
          proofPdfUrl: t.proofPdfUrl
        })),
        resources: user.resources.map(r => ({
          classId: r.classId,
          subject: r.subject,
          title: r.title,
          type: r.type,
          url: r.url,
          folder: r.folder
        })),
        examEvents: user.examEvents.map(e => ({
          termId: e.termId,
          title: e.title,
          date: e.date.toISOString(),
          priority: e.priority
        })),
        markedDays: user.markedDays.map(m => ({
          termId: m.termId,
          date: m.date.toISOString()
        })),
        examPeriods: user.examPeriods.map(p => ({
          termId: p.termId,
          name: p.name,
          startDay: p.startDay,
          endDay: p.endDay
        })),
        stickyNotes: user.stickyNotes.map(s => ({
          classId: s.classId,
          title: s.title,
          content: s.content,
          color: s.color,
          isDone: s.isDone,
          x: s.x,
          y: s.y
        })),
        studioNotes: user.studioNotes.map(n => ({
          classId: n.classId,
          subject: n.subject,
          content: n.content
        })),
        homeworks: user.homeworks.map(h => ({
          termId: h.termId,
          subject: h.subject,
          title: h.title,
          description: h.description,
          dueDate: h.dueDate.toISOString(),
          plannedDate: h.plannedDate ? h.plannedDate.toISOString() : null,
          isCompleted: h.isCompleted,
          completedAt: h.completedAt ? h.completedAt.toISOString() : null,
          proofUrl: h.proofUrl
        })),
        projects: user.projects.map(p => ({
          classId: p.classId,
          title: p.title,
          description: p.description,
          status: p.status,
          progress: p.progress
        }))
      }
    };
  } catch (error: any) {
    console.error("Export failed:", error);
    return { error: `Export failed: ${error.message}` };
  }
}

/**
 * DATA PORTABILITY: Import and restore all user-specific data from JSON
 */
/**
 * One row of a backup file: untyped JSON from outside, like importData itself.
 * Each create below picks its fields by name and the database checks types.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type BackupRow = Record<string, any>;

export async function importUserData(importData: any) {
  const userId = await getUserId();
  if (!userId) return { error: "Unauthorized" };

  try {
    if (!importData || typeof importData !== 'object') {
      return { error: "Invalid import format." };
    }

    const { 
      currentTerm, 
      progress, 
      templates, 
      tasks, 
      resources, 
      examEvents, 
      markedDays, 
      examPeriods,
      stickyNotes, 
      studioNotes,
      homeworks,
      projects
    } = importData;

    // A restore replaces the year you are in, and only that year. Rows land
    // stamped with it (unstamped rows are invisible to every scoped read), the
    // deletes below are confined to it, and backup rows that belong to a
    // finished year are skipped - finished years stay as they are in the
    // database. Restores used to delete every year and copy all of it into
    // the current one. See lib/backup-scope.ts for which rows are kept.
    const classStamp = await requireClassStamp(userId);
    const termStamp = await requireTermStamp(userId);
    const scope = await requireWritableScope(userId);
    const inYear = byClass(scope);
    const inTerms = byTerm(scope);
    const yearStart = scope
      ? (await prisma.class.findUnique({ where: { id: scope.classId }, select: { startedAt: true } }))?.startedAt ?? null
      : null;
    const keep = makeRestoreFilter(importData, yearStart);
    let skipped = 0;
    const kept = (rows: unknown, dateOf?: (row: BackupRow) => string | null | undefined): BackupRow[] => {
      if (!Array.isArray(rows)) return [];
      return (rows as BackupRow[]).filter((row) => {
        const ok = !!row && typeof row === 'object' && keep({ ...row, date: dateOf ? dateOf(row) : undefined });
        if (!ok) skipped++;
        return ok;
      });
    };

    // The deletes below are the one place left in the app that removes rows
    // outright instead of tombstoning them (lib/soft-delete.ts explains the
    // difference). Restoring a backup means "replace what is here with what is
    // in this file", and tombstoning a whole account's history on every restore
    // would leave the database carrying every generation of every import
    // forever.
    //
    // The cost is that a restore is invisible to sync: the server never learns
    // these rows went away, so a later pull brings the pre-import data back.
    // Restoring a backup should be followed by a full re-sync, not a delta one.
    // Noted in HANDOFF.md rather than solved here.
    await prisma.$transaction(async (tx) => {
      // 1. Update user settings
      if (currentTerm) {
        await tx.user.update({
          where: { id: userId },
          data: { currentTerm }
        });
      }

      // 2. Update UserProgress
      if (progress) {
        await tx.userProgress.upsert({
          where: { userId },
          update: {
            name: progress.name || "Student",
            ...(progress.geminiApiKey ? { geminiApiKey: progress.geminiApiKey } : {}),
            focusSessions: progress.focusSessions || 0,
            totalFocusMinutes: progress.totalFocusMinutes || 0,
            xp: progress.xp || 0,
            level: progress.level || 1,
            currentStreak: progress.currentStreak || 0,
            longestStreak: progress.longestStreak || 0,
          },
          create: {
            userId,
            name: progress.name || "Student",
            ...(progress.geminiApiKey ? { geminiApiKey: progress.geminiApiKey } : {}),
            focusSessions: progress.focusSessions || 0,
            totalFocusMinutes: progress.totalFocusMinutes || 0,
            xp: progress.xp || 0,
            level: progress.level || 1,
            currentStreak: progress.currentStreak || 0,
            longestStreak: progress.longestStreak || 0,
          }
        });
      }

      // 3. Import Templates
      if (Array.isArray(templates)) {
        await tx.scheduleTemplate.deleteMany({ where: { userId, ...inYear } });
        for (const t of kept(templates)) {
          await tx.scheduleTemplate.create({
            data: {
              userId,
              dayOfWeek: t.dayOfWeek,
              subject: t.subject,
              startTime: t.startTime,
              endTime: t.endTime,
              deadlineDay: t.deadlineDay,
              type: t.type,
              ...classStamp
            }
          });
        }
      }

      // 4. Import Tasks
      if (Array.isArray(tasks)) {
        await tx.task.deleteMany({ where: { userId, ...inTerms } });
        for (const t of kept(tasks, (t) => t.date)) {
          await tx.task.create({
            data: {
              userId,
              date: new Date(t.date),
              startTime: t.startTime,
              endTime: t.endTime,
              subject: t.subject,
              isDone: t.isDone || false,
              isMissed: t.isMissed || false,
              isDeleted: t.isDeleted || false,
              type: t.type,
              workDescription: t.workDescription || null,
              proofPdfUrl: t.proofPdfUrl || null,
              ...termStamp
            }
          });
        }
      }

      // 5. Import Resources
      if (Array.isArray(resources)) {
        await tx.resource.deleteMany({ where: { userId, ...inYear } });
        for (const r of kept(resources)) {
          await tx.resource.create({
            data: {
              userId,
              subject: r.subject,
              title: r.title,
              type: r.type,
              url: r.url,
              folder: typeof r.folder === 'string' ? r.folder : '',
              ...classStamp
            }
          });
        }
      }

      // 6. Import ExamEvents
      if (Array.isArray(examEvents)) {
        await tx.examEvent.deleteMany({ where: { userId, ...inTerms } });
        for (const e of kept(examEvents, (e) => e.date)) {
          await tx.examEvent.create({
            data: {
              userId,
              title: e.title,
              date: new Date(e.date),
              priority: e.priority || "NORMAL",
              ...termStamp
            }
          });
        }
      }

      // 7. Import MarkedDays
      if (Array.isArray(markedDays)) {
        await tx.markedDay.deleteMany({ where: { userId, ...inTerms } });
        for (const m of kept(markedDays, (m) => m.date)) {
          await tx.markedDay.create({
            data: {
              userId,
              date: new Date(m.date),
              ...termStamp
            }
          });
        }
      }

      // 7b. Import exam periods. Older backups have none: leave the year's as they are.
      if (Array.isArray(examPeriods)) {
        await tx.examPeriod.deleteMany({ where: { userId, ...inTerms } });
        const accepted: { startDay: string; endDay: string }[] = [];
        for (const p of kept(examPeriods, (p) => (typeof p.startDay === 'string' ? p.startDay : null))) {
          const checked = validatePeriod(
            { name: typeof p.name === 'string' ? p.name : null, startDay: String(p.startDay ?? ''), endDay: String(p.endDay ?? '') },
            accepted
          );
          if (!checked.ok) { skipped++; continue; }
          accepted.push(checked.value);
          await tx.examPeriod.create({ data: { userId, ...checked.value, ...termStamp } });
        }
      }

      // 8. Import StickyNotes
      if (Array.isArray(stickyNotes)) {
        await tx.stickyNote.deleteMany({ where: { userId, ...inYear } });
        for (const s of kept(stickyNotes)) {
          await tx.stickyNote.create({
            data: {
              userId,
              title: s.title,
              content: s.content,
              color: s.color,
              isDone: s.isDone || false,
              x: s.x || 0,
              y: s.y || 0,
              ...classStamp
            }
          });
        }
      }

      // 9. Import StudioNotes
      if (Array.isArray(studioNotes)) {
        await tx.studioNote.deleteMany({ where: { userId, ...inYear } });
        for (const n of kept(studioNotes)) {
          await tx.studioNote.create({
            data: {
              userId,
              subject: n.subject,
              content: n.content,
              ...classStamp
            }
          });
        }
      }

      // 10. Import Homeworks
      if (Array.isArray(homeworks)) {
        await tx.homework.deleteMany({ where: { userId, ...inTerms } });
        for (const h of kept(homeworks, (h) => h.dueDate)) {
          await tx.homework.create({
            data: {
              userId,
              subject: h.subject,
              title: h.title,
              description: h.description || null,
              dueDate: new Date(h.dueDate),
              plannedDate: h.plannedDate ? new Date(h.plannedDate) : null,
              isCompleted: h.isCompleted || false,
              completedAt: h.completedAt ? new Date(h.completedAt) : null,
              proofUrl: h.proofUrl || null,
              ...termStamp
            }
          });
        }
      }

      // 11. Import Projects
      if (Array.isArray(projects)) {
        await tx.project.deleteMany({ where: { userId, ...inYear } });
        for (const p of kept(projects)) {
          await tx.project.create({
            data: {
              userId,
              title: p.title,
              description: p.description || null,
              status: p.status || "ACTIVE",
              progress: p.progress || 0,
              ...classStamp
            }
          });
        }
      }
    });

    revalidatePath('/');
    revalidatePath('/calendar');
    revalidatePath('/manage');
    revalidatePath('/settings');
    revalidatePath('/history');
    revalidatePath('/marks');
    return { success: true, skipped };
  } catch (error: any) {
    console.error("Import failed:", error);
    return { error: `Import failed: ${error.message}` };
  }
}

/**
 * MAINTENANCE: Verify integrity and count objects in SQLite database
 */
export async function verifyDbIntegrity() {
  const userId = await getUserId();
  if (!userId) return { error: "Unauthorized" };

  try {
    const [userCount, taskCount, templateCount, homeworkCount, projectCount] = await Promise.all([
      prisma.user.count(),
      prisma.task.count({ where: { userId } }),
      prisma.scheduleTemplate.count({ where: { userId } }),
      prisma.homework.count({ where: { userId } }),
      prisma.project.count({ where: { userId } }),
    ]);

    return {
      success: true,
      details: {
        connected: true,
        provider: "sqlite",
        users: userCount,
        tasks: taskCount,
        templates: templateCount,
        homeworks: homeworkCount,
        projects: projectCount
      }
    };
  } catch (error: any) {
    console.error("Integrity validation failed:", error);
    return { error: `Integrity verification failed: ${error.message}` };
  }
}
