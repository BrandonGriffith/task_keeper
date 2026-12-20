import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { getDatabase, withMongoTransaction } from './db.js';
import { HttpError } from './errors.js';
import { insertOccurrence, insertScheduleAdjustment } from './occurrences.js';
import {
  firstOccurrence,
  missedOccurrenceExpiresAt,
  nextOccurrence,
  occurrenceDayHasArrived,
  scheduledOccurrencesBetween,
} from './recurrence.js';
import { getCachedJsonResponse, invalidateUserReadCache } from './redis.js';
import { taskSchedule } from './reminderRules.js';
import {
  cancelOccurrenceNotificationDeliveries,
  linkedOccurrenceNotificationIds,
} from './notificationDeliveries.js';
import { ensureNextOpenOccurrence } from './scheduler.js';
import { parseCalendarRange, parseTaskInput } from './validation.js';

const router = Router();
const agendaHorizonMs = 7 * 24 * 60 * 60 * 1000;

export function toApiTask(task, occurrence = null) {
  return {
    id: task._id,
    title: task.title,
    description: task.description,
    frequency: task.frequency,
    due_time: task.dueTime,
    due_date: task.dueDate ?? null,
    one_time_completed_at: task.oneTimeCompletedAt ?? null,
    timezone: task.timezone,
    weekly_day: task.weeklyDay ?? null,
    monthly_day: task.monthlyDay ?? null,
    yearly_month: task.yearlyMonth ?? null,
    yearly_day: task.yearlyDay ?? null,
    archived: task.archived,
    created_at: task.createdAt,
    updated_at: task.updatedAt,
    next_due_at: task.nextDueAt,
    occurrence_id: occurrence?._id ?? null,
    due_at: occurrence?.dueAt ?? null,
    occurrence_status: occurrence?.status ?? null,
    date_adjusted: occurrence?.dateAdjusted ?? false,
    missed_at: occurrence?.missedAt ?? null,
    completed_at: occurrence?.completedAt ?? null,
    snoozed_until: occurrence?.snoozedUntil ?? null,
  };
}

export function sortTasksByDue(tasks) {
  return [...tasks].sort((left, right) => {
    const leftDueAt = left.due_at ?? left.next_due_at;
    const rightDueAt = right.due_at ?? right.next_due_at;
    if (leftDueAt === null || leftDueAt === undefined) {
      return rightDueAt === null || rightDueAt === undefined ? 0 : 1;
    }
    if (rightDueAt === null || rightDueAt === undefined) return -1;
    return new Date(leftDueAt) - new Date(rightDueAt);
  });
}

export function toApiOccurrence(occurrence, timezone) {
  return {
    id: occurrence._id,
    task_id: occurrence.taskId,
    title: occurrence.taskTitle,
    timezone,
    due_at: occurrence.dueAt,
    status: occurrence.status,
    date_adjusted: occurrence.dateAdjusted,
    missed_at: occurrence.missedAt ?? null,
    completed_at: occurrence.completedAt ?? null,
    snooze_history: occurrence.snoozeHistory ?? [],
  };
}

export function toApiAgendaOccurrence(occurrence, task) {
  return {
    id: occurrence._id,
    task_id: occurrence.taskId,
    title: task.title,
    description: task.description ?? '',
    timezone: occurrence.timezone ?? task.timezone,
    due_at: occurrence.dueAt,
    status: occurrence.status,
    date_adjusted: occurrence.dateAdjusted ?? false,
    missed_at: occurrence.missedAt ?? null,
    snoozed_until: occurrence.snoozedUntil ?? null,
  };
}

function taskDocument(
  userId,
  input,
  nextDueAt,
  existing = {},
  oneTimeCompletedAt = null,
  scheduleChangedAt,
) {
  const now = new Date();
  const createdAt = existing.createdAt ?? now;
  return {
    ...existing,
    userId,
    title: input.title,
    description: input.description,
    frequency: input.frequency,
    dueTime: input.dueTime,
    dueDate: input.frequency === 'once' ? input.dueDate : null,
    oneTimeCompletedAt: input.frequency === 'once' ? oneTimeCompletedAt : null,
    timezone: input.timezone,
    weeklyDay: input.weeklyDay ?? null,
    monthlyDay: input.monthlyDay ?? null,
    yearlyMonth: input.yearlyMonth ?? null,
    yearlyDay: input.yearlyDay ?? null,
    nextDueAt,
    archived: existing.archived ?? false,
    createdAt,
    scheduleChangedAt: scheduleChangedAt ?? existing.scheduleChangedAt ?? createdAt,
    updatedAt: now,
  };
}

async function ownedTask(userId, taskId, session, database = getDatabase()) {
  const task = await database.collection('tasks').findOne(
    { _id: taskId, userId },
    session ? { session } : {},
  );
  if (!task) throw new HttpError(404, 'Task not found');
  return task;
}

// Permanent delete runs in several transactions. Once the first one has marked the task
// (deletingAt) it can no longer be edited, restored or re-archived, only deleted further.
function assertNotBeingDeleted(task) {
  if (task.deletingAt) throw new HttpError(409, 'This task is being deleted permanently');
}

export async function activeTaskForOccurrence(database, occurrence, userId, now, session) {
  const task = await database.collection('tasks').findOneAndUpdate(
    { _id: occurrence.taskId, userId, archived: false },
    { $set: { updatedAt: now } },
    { returnDocument: 'after', session },
  );
  if (!task) throw new HttpError(409, 'This task is archived or no longer available');
  return task;
}

export { cancelOccurrenceNotificationDeliveries };

export async function deleteOccurrenceNotifications(database, userId, occurrenceIds, session) {
  const notificationIds = await linkedOccurrenceNotificationIds(
    database,
    userId,
    occurrenceIds,
    session,
  );
  if (!notificationIds.length) return;

  const notifications = database.collection('notifications');
  await database.collection('notificationDeliveries').deleteMany(
    { userId, notificationId: { $in: notificationIds } },
    { session },
  );
  await notifications.deleteMany({ _id: { $in: notificationIds }, userId }, { session });
}

export async function cancelTaskNotificationDeliveries(database, userId, taskId, session) {
  const occurrences = await database.collection('occurrences').find(
    {
      taskId,
      userId,
      status: { $in: ['pending', 'missed'] },
      supersededAt: { $exists: false },
    },
    { projection: { _id: 1 }, ...(session ? { session } : {}) },
  ).toArray();
  const occurrenceIds = occurrences.map((occurrence) => occurrence._id);
  await cancelOccurrenceNotificationDeliveries(database, userId, occurrenceIds, session);
}

export function buildHistoryRestoreUpdate() {
  return { $unset: { historyDeletedAt: '' } };
}

// Brings a task's current missed occurrences back into History (clears any
// historyDeletedAt) when the task is archived or restored.
async function restoreMissedOccurrencesToHistory(database, userId, taskId, session) {
  await database.collection('occurrences').updateMany(
    {
      taskId,
      userId,
      status: 'missed',
      supersededAt: { $exists: false },
    },
    buildHistoryRestoreUpdate(),
    { session },
  );
}

export function buildSupersedeOccurrenceUpdate(now) {
  return {
    $set: { snoozedUntil: null, supersededAt: now, activeSlot: randomUUID() },
    ...buildHistoryRestoreUpdate(),
  };
}

export function buildCompletionUpdate(now) {
  return {
    $set: { status: 'completed', completedAt: now, snoozedUntil: null },
    ...buildHistoryRestoreUpdate(),
  };
}

export const maxSnoozeHistory = 50;
export const maxTasksPerUser = 500;

export const maxSnoozeAheadMs = 24 * 60 * 60_000;
// Shown when Complete or Snooze targets an occurrence that is no longer open, for example
// one already completed on another device.
export const staleOccurrenceMessage = 'This task was already completed or has moved on';

// dueDayEndsAt is the end of the occurrence's scheduled local due day, computed by the caller:
// a pending occurrence has no missedExpiresAt yet, so the stored field alone cannot cap it.
export function buildSnoozeUpdate(now, dueDayEndsAt) {
  return [
    {
      $set: {
        // Each snooze adds 30 minutes, but never past the end of the scheduled local due day
        // (dueDayEndsAt, and missedExpiresAt when set; $min ignores a missing value) or more than
        // 24 hours ahead.
        snoozedUntil: {
          $min: [
            {
              $add: [
                { $max: [{ $ifNull: ['$snoozedUntil', '$$NOW'] }, '$$NOW'] },
                30 * 60_000,
              ],
            },
            { $add: ['$$NOW', maxSnoozeAheadMs] },
            '$missedExpiresAt',
            ...(dueDayEndsAt ? [{ $literal: dueDayEndsAt }] : []),
          ],
        },
        snoozeHistory: {
          $slice: [
            { $concatArrays: [{ $ifNull: ['$snoozeHistory', []] }, [now]] },
            -maxSnoozeHistory,
          ],
        },
        historyDeletedAt: '$$REMOVE',
      },
    },
  ];
}

export async function restoreArchivedTask(database, task, now, session, ensure = ensureNextOpenOccurrence) {
  const first = firstOccurrence(task, now);
  const expiredOneTimeSlot = task.frequency === 'once'
    && task.nextDueAt != null
    && missedOccurrenceExpiresAt(task, first.dueAt) <= now;
  const skippedOneTimeSlot = task.frequency === 'once'
    && (expiredOneTimeSlot || (
      task.archivedAt
      && first.dueAt > task.archivedAt
      && first.dueAt <= now
    ));
  const nextDueAt = task.frequency === 'once'
    ? (skippedOneTimeSlot ? null : task.nextDueAt)
    : (task.nextDueAt > first.dueAt ? task.nextDueAt : first.dueAt);
  await database.collection('occurrences').updateMany(
    {
      taskId: task._id,
      userId: task.userId,
      status: 'pending',
      supersededAt: { $exists: false },
      dueAt: {
        $lte: now,
        ...(task.archivedAt && !expiredOneTimeSlot ? { $gt: task.archivedAt } : {}),
      },
    },
    buildSupersedeOccurrenceUpdate(now),
    { session },
  );
  await database.collection('tasks').updateOne(
    { _id: task._id, userId: task.userId, archived: true },
    {
      $set: { archived: false, nextDueAt, updatedAt: now },
      $unset: { archivedAt: '' },
    },
    { session },
  );
  if (task.frequency !== 'once') {
    await ensure({ ...task, archived: false, nextDueAt }, session);
  }
}

function occurrenceHasNotExpired(occurrence, timezone, now) {
  return missedOccurrenceExpiresAt({ timezone }, occurrence.dueAt) > now;
}

export function occurrenceCanBeActedOn(occurrence, timezone, now = new Date()) {
  if (!occurrenceDayHasArrived(occurrence.dueAt, timezone, now)) return false;
  return occurrenceHasNotExpired(occurrence, timezone, now);
}

export async function loadAgendaOccurrences(database, userId, now = new Date()) {
  const end = new Date(now.getTime() + agendaHorizonMs);
  const tasks = await database.collection('tasks')
    .find(
      { userId, archived: false },
      { projection: { _id: 1, title: 1, description: 1, timezone: 1 } },
    )
    .toArray();
  if (!tasks.length) return [];

  const tasksById = new Map(tasks.map((task) => [task._id, task]));
  const occurrences = await database.collection('occurrences')
    .find({
      userId,
      taskId: { $in: tasks.map((task) => task._id) },
      status: { $in: ['pending', 'missed'] },
      supersededAt: { $exists: false },
      dueAt: { $lt: end },
    })
    .sort({ dueAt: 1, _id: 1 })
    .toArray();

  return occurrences.flatMap((occurrence) => {
    const task = tasksById.get(occurrence.taskId);
    const timezone = occurrence.timezone ?? task.timezone;
    const isUpcoming = occurrence.dueAt >= now && occurrence.dueAt < end;
    if (!isUpcoming && !occurrenceCanBeActedOn(occurrence, timezone, now)) return [];
    return [toApiAgendaOccurrence(occurrence, task)];
  });
}

// What became of each scheduled time that already has an occurrence row: 'completed', 'missed',
// or null while it is still open. Expired missed rows are superseded but still count as missed;
// a reopened (pending) row outranks an earlier outcome for the same time.
export function calendarOutcomes(occurrences) {
  const rank = { missed: 1, completed: 2, pending: 3 };
  const statuses = new Map();
  for (const occurrence of occurrences) {
    if (occurrence.status === 'pending' && occurrence.supersededAt) continue;
    const key = `${occurrence.taskId}:${occurrence.dueAt.toISOString()}`;
    const known = statuses.get(key);
    if (!known || rank[occurrence.status] > rank[known]) statuses.set(key, occurrence.status);
  }
  return new Map([...statuses].map(([key, status]) => [key, status === 'pending' ? null : status]));
}

// A result that still stands after its schedule was edited: anything completed, or a miss whose
// due day ended before the edit. A missed occurrence replaced by an edit on its own due day was
// rescheduled, not missed, so it must not come back as a ghost.
function isLastingOutcome({ status, supersededAt, missedExpiresAt }) {
  if (status === 'completed') return true;
  return status === 'missed'
    && Boolean(supersededAt && missedExpiresAt)
    && supersededAt >= missedExpiresAt;
}

export async function loadCalendarOccurrences(database, userId, startAt, endAt) {
  const tasks = await database.collection('tasks')
    .find({ userId, archived: false })
    .toArray();
  if (!tasks.length) return [];
  const recorded = await database.collection('occurrences')
    .find(
      { userId, dueAt: { $gte: startAt, $lt: endAt } },
      {
        projection: {
          taskId: 1, dueAt: 1, status: 1, supersededAt: 1, missedExpiresAt: 1, dateAdjusted: 1, timezone: 1,
        },
      },
    )
    .toArray();
  const outcomes = calendarOutcomes(recorded);
  const scheduled = tasks
    .flatMap((task) => scheduledOccurrencesBetween(task, startAt, endAt)
      .map(({ dueAt, dateAdjusted }) => ({
        id: `${task._id}:${dueAt.toISOString()}`,
        task_id: task._id,
        title: task.title,
        timezone: task.timezone,
        due_at: dueAt,
        date_adjusted: dateAdjusted,
        status: outcomes.get(`${task._id}:${dueAt.toISOString()}`) ?? null,
      })));

  // The projection starts when the current schedule took effect, so add the results recorded
  // under earlier schedules; otherwise editing a task would wipe its past from the Calendar.
  const tasksById = new Map(tasks.map((task) => [task._id, task]));
  const entries = new Map(scheduled.map((entry) => [entry.id, entry]));
  for (const occurrence of recorded) {
    const task = tasksById.get(occurrence.taskId);
    const id = `${occurrence.taskId}:${occurrence.dueAt.toISOString()}`;
    const status = outcomes.get(id);
    if (!task || !status || entries.has(id) || !isLastingOutcome(occurrence)) continue;
    entries.set(id, {
      id,
      task_id: task._id,
      title: task.title,
      timezone: occurrence.timezone ?? task.timezone,
      due_at: occurrence.dueAt,
      date_adjusted: occurrence.dateAdjusted ?? false,
      status,
    });
  }
  return [...entries.values()]
    .sort((left, right) => (
      left.due_at - right.due_at || left.id.localeCompare(right.id)
    ));
}

function hasSameSchedule(task, schedule) {
  return task.frequency === schedule.frequency
    && task.dueTime === schedule.dueTime
    && task.timezone === schedule.timezone
    && (task.frequency !== 'once' || task.dueDate === schedule.dueDate)
    && (task.frequency !== 'weekly' || task.weeklyDay === schedule.weeklyDay)
    && (task.frequency !== 'monthly' || task.monthlyDay === schedule.monthlyDay)
    && (task.frequency !== 'yearly' || (
      task.yearlyMonth === schedule.yearlyMonth && task.yearlyDay === schedule.yearlyDay
    ));
}

export async function firstOccurrenceForTaskEdit(database, task, schedule, now, session) {
  const sameSchedule = hasSameSchedule(task, schedule);
  let first = firstOccurrence(schedule, now);

  if (
    schedule.frequency === 'once'
    && sameSchedule
    && (
      task.nextDueAt === null
      || task.nextDueAt === undefined
      || missedOccurrenceExpiresAt(schedule, first.dueAt) <= now
    )
  ) return null;

  const occurrences = database.collection('occurrences');
  if (schedule.frequency === 'once') {
    if (sameSchedule) {
      const filter = { taskId: task._id, userId: task.userId, dueAt: first.dueAt };
      const open = await occurrences.findOne(
        { ...filter, status: { $in: ['pending', 'missed'] }, supersededAt: { $exists: false } },
        { projection: { _id: 1 }, session },
      );
      if (open) return first;
      const completed = await occurrences.findOne(
        { ...filter, status: 'completed' },
        { projection: { _id: 1 }, session },
      );
      if (completed) return null;
    }
    return first;
  }

  for (let iterations = 0; iterations < 400; iterations += 1) {
    const filter = { taskId: task._id, userId: task.userId, dueAt: first.dueAt };
    const completed = await occurrences.findOne(
      { ...filter, status: 'completed' },
      { projection: { _id: 1 }, session },
    );
    if (!completed) {
      if (!sameSchedule || !(first.dueAt < task.nextDueAt)) return first;
      const open = await occurrences.findOne(
        { ...filter, status: { $in: ['pending', 'missed'] }, supersededAt: { $exists: false } },
        { projection: { _id: 1 }, session },
      );
      if (open) return first;
    }
    first = nextOccurrence(schedule, first.dueAt);
  }
  throw new Error(`Could not find an occurrence for task ${task._id}`);
}

export const pastDueGraceMs = 60_000;

// A one-time task must not be created (or moved) into the past; an unchanged past schedule is fine.
export function assertOneTimeNotInPast(schedule, now) {
  if (schedule.frequency !== 'once') return;
  if (firstOccurrence(schedule, now).dueAt.getTime() < now.getTime() - pastDueGraceMs) {
    throw new HttpError(400, 'Choose a time in the future.');
  }
}

export async function saveTask(userId, taskId, input, {
  database = getDatabase(),
  transaction = withMongoTransaction,
  insert = insertOccurrence,
  insertAdjustment = insertScheduleAdjustment,
  clock = () => new Date(),
} = {}) {
  const schedule = { ...input };
  return transaction(async (session) => {
    const tasks = database.collection('tasks');
    const now = clock();
    let first;
    let task;

    if (taskId) {
      const existing = await ownedTask(userId, taskId, session, database);
      assertNotBeingDeleted(existing);
      if (existing.archived) throw new HttpError(409, 'Restore this task before editing it');
      if (!hasSameSchedule(existing, schedule)) assertOneTimeNotInPast(schedule, now);
      first = await firstOccurrenceForTaskEdit(database, existing, schedule, now, session);
      const nextDueAt = input.frequency === 'once'
        ? first?.dueAt ?? null
        : nextOccurrence(schedule, first.dueAt).dueAt;
      const oneTimeCompletedAt = input.frequency === 'once' && hasSameSchedule(existing, schedule)
        ? existing.oneTimeCompletedAt ?? null
        : null;
      const scheduleChangedAt = hasSameSchedule(existing, schedule)
        ? existing.scheduleChangedAt ?? existing.createdAt ?? now
        : now;
      task = taskDocument(
        userId,
        input,
        nextDueAt,
        existing,
        oneTimeCompletedAt,
        scheduleChangedAt,
      );
      await tasks.replaceOne({ _id: taskId, userId }, task, { session });

      const occurrences = database.collection('occurrences');
      const activeMissed = hasSameSchedule(existing, schedule)
        ? await occurrences.find(
          {
            taskId,
            userId,
            dueAt: { $lte: now },
            status: 'missed',
            supersededAt: { $exists: false },
          },
          { projection: { _id: 1, dueAt: 1, timezone: 1 }, session },
        ).toArray()
        : [];
      const preservedIds = activeMissed
        .filter((occurrence) => occurrenceCanBeActedOn(
          occurrence, occurrence.timezone ?? existing.timezone, now,
        ))
        .map((occurrence) => occurrence._id);
      const supersedeFilter = {
        taskId,
        userId,
        ...(preservedIds.length ? { _id: { $nin: preservedIds } } : {}),
        dueAt: { $lte: now },
        status: { $in: ['pending', 'missed'] },
        supersededAt: { $exists: false },
      };
      const superseded = await occurrences.find(
        supersedeFilter,
        { projection: { _id: 1 }, session },
      ).toArray();
      await occurrences.updateMany(
        supersedeFilter,
        buildSupersedeOccurrenceUpdate(now),
        { session },
      );
      await cancelOccurrenceNotificationDeliveries(
        database,
        userId,
        superseded.map((occurrence) => occurrence._id),
        session,
      );
      if (preservedIds.length) {
        await occurrences.updateMany(
          { _id: { $in: preservedIds }, taskId, userId, status: 'missed', supersededAt: { $exists: false } },
          { $set: { snoozedUntil: null }, ...buildHistoryRestoreUpdate() },
          { session },
        );
      }
      const removed = await occurrences.find(
        {
          taskId,
          userId,
          dueAt: { $gt: now },
          status: { $in: ['pending', 'missed'] },
          supersededAt: { $exists: false },
        },
        { projection: { _id: 1 }, session },
      ).toArray();
      const occurrenceIds = removed.map((occurrence) => occurrence._id);
      if (occurrenceIds.length) {
        await deleteOccurrenceNotifications(database, userId, occurrenceIds, session);
        await occurrences.deleteMany({ _id: { $in: occurrenceIds }, userId }, { session });
      }
    } else {
      // Touch the user document so concurrent creates for one user write-conflict and retry,
      // which keeps the count below from being read by two transactions at once.
      await database.collection('users').updateOne(
        { _id: userId },
        { $set: { taskQuotaCheckedAt: now } },
        { session },
      );
      const taskCount = await tasks.countDocuments({ userId }, { session });
      if (taskCount >= maxTasksPerUser) {
        throw new HttpError(409, `You can keep up to ${maxTasksPerUser} tasks. Delete some tasks to add more`);
      }
      assertOneTimeNotInPast(schedule, now);
      first = firstOccurrence(schedule, now);
      const nextDueAt = input.frequency === 'once'
        ? first.dueAt
        : nextOccurrence(schedule, first.dueAt).dueAt;
      task = {
        _id: randomUUID(),
        ...taskDocument(userId, input, nextDueAt),
      };
      await tasks.insertOne(task, { session });
    }

    if (first) {
      const { occurrence, created } = await insert(
        task,
        first.dueAt,
        first.dateAdjusted,
        session,
      );
      await insertAdjustment(task, occurrence, created, session);
    }
    return task;
  });
}

router.get('/', async (request, response) => {
  const archived = request.query.archived === 'true';
  const result = await getCachedJsonResponse(
    request.user.id,
    `tasks:${archived ? 'archived' : 'active'}`,
    async () => {
      const database = getDatabase();
      const tasks = await database.collection('tasks')
        .find({ userId: request.user.id, archived })
        .sort({ nextDueAt: 1, createdAt: 1 })
        .toArray();
      if (!tasks.length) return { tasks: [] };

      const occurrences = await database.collection('occurrences')
        .find({
          userId: request.user.id,
          taskId: { $in: tasks.map((task) => task._id) },
          status: { $in: ['pending', 'missed'] },
          supersededAt: { $exists: false },
        })
        .sort({ dueAt: 1 })
        .toArray();
      const nextByTask = new Map();
      for (const occurrence of occurrences) {
        if (!nextByTask.has(occurrence.taskId)) nextByTask.set(occurrence.taskId, occurrence);
      }
      return {
        tasks: sortTasksByDue(
          tasks.map((task) => toApiTask(task, nextByTask.get(task._id))),
        ),
      };
    },
  );
  return response.json(result);
});

router.get('/agenda', async (request, response) => {
  const result = await getCachedJsonResponse(
    request.user.id,
    'agenda',
    async () => ({
      occurrences: await loadAgendaOccurrences(getDatabase(), request.user.id),
    }),
  );
  return response.json(result);
});

router.get('/calendar', async (request, response) => {
  const { startAt, endAt } = parseCalendarRange(request.query);
  const result = await getCachedJsonResponse(
    request.user.id,
    `calendar:${startAt.toISOString()}:${endAt.toISOString()}`,
    async () => ({
      occurrences: await loadCalendarOccurrences(
        getDatabase(),
        request.user.id,
        startAt,
        endAt,
      ),
    }),
  );
  return response.json(result);
});

router.post('/', async (request, response) => {
  const input = parseTaskInput(request.body);
  const task = await saveTask(request.user.id, null, input);
  await invalidateUserReadCache(request.user.id);
  return response.status(201).json({ task: toApiTask(task) });
});

router.patch('/:id', async (request, response) => {
  const input = parseTaskInput(request.body);
  const task = await saveTask(request.user.id, request.params.id, input);
  await invalidateUserReadCache(request.user.id);
  return response.json({ task: toApiTask(task) });
});

router.delete('/:id', async (request, response) => {
  const database = getDatabase();
  await withMongoTransaction(async (session) => {
    const task = await ownedTask(request.user.id, request.params.id, session);
    assertNotBeingDeleted(task);
    if (!task.archived) {
      const now = new Date();
      await database.collection('tasks').updateOne(
        { _id: task._id, userId: request.user.id },
        { $set: { archived: true, archivedAt: now, updatedAt: now } },
        { session },
      );
    }
    await cancelTaskNotificationDeliveries(
      database,
      request.user.id,
      task._id,
      session,
    );
    await restoreMissedOccurrencesToHistory(database, request.user.id, task._id, session);
  });
  await invalidateUserReadCache(request.user.id);
  return response.status(204).end();
});

export const permanentDeleteBatchSize = 1000;

// Deletes up to one batch of the task's occurrences; once none remain it deletes the task itself.
// Returns true when the task is gone. Each call is meant to run in its own transaction.
export async function deleteArchivedTaskBatch(database, userId, taskId, session, batchSize = permanentDeleteBatchSize) {
  const task = await ownedTask(userId, taskId, session, database);
  if (!task.archived) throw new HttpError(409, 'Archive this task before deleting it permanently');
  // Mark the task in the first batch's transaction; a retried delete finds the mark and simply
  // continues with the remaining occurrences.
  if (!task.deletingAt) {
    const now = new Date();
    await database.collection('tasks').updateOne(
      { _id: task._id, userId, archived: true },
      { $set: { deletingAt: now, updatedAt: now } },
      { session },
    );
  }

  const occurrences = database.collection('occurrences');
  const batch = await occurrences.find(
    { taskId: task._id, userId },
    { projection: { _id: 1 }, limit: batchSize, session },
  ).toArray();
  if (batch.length) {
    const occurrenceIds = batch.map((occurrence) => occurrence._id);
    await deleteOccurrenceNotifications(database, userId, occurrenceIds, session);
    await occurrences.deleteMany({ _id: { $in: occurrenceIds }, userId }, { session });
    return false;
  }
  await database.collection('tasks').deleteOne(
    { _id: task._id, userId, archived: true },
    { session },
  );
  return true;
}

router.delete('/:id/permanent', async (request, response) => {
  const database = getDatabase();
  try {
    let done = false;
    while (!done) {
      done = await withMongoTransaction((session) => (
        deleteArchivedTaskBatch(database, request.user.id, request.params.id, session)
      ));
    }
  } finally {
    await invalidateUserReadCache(request.user.id);
  }
  return response.status(204).end();
});

router.post('/:id/restore', async (request, response) => {
  const database = getDatabase();
  await withMongoTransaction(async (session) => {
    const task = await ownedTask(request.user.id, request.params.id, session);
    assertNotBeingDeleted(task);
    if (task.archived) {
      await restoreArchivedTask(database, task, new Date(), session);
    }
    await restoreMissedOccurrencesToHistory(database, request.user.id, task._id, session);
  });
  await invalidateUserReadCache(request.user.id);
  return response.status(204).end();
});

function noLongerActionableError(occurrence) {
  return new HttpError(
    409,
    occurrence.status === 'missed'
      ? 'This missed task is no longer actionable'
      : 'This task occurrence is no longer actionable',
  );
}

// Loads an open occurrence and its active task for complete/snooze, and returns
// the filter the caller's update must use. For a missed occurrence the filter
// also pins missedExpiresAt, so a concurrent expiry recalculation makes the
// update miss instead of acting on stale state.
async function loadOpenOccurrenceForAction(database, userId, occurrenceId, now, session, {
  beforeTaskLookup = () => {},
  ensureActionable,
}) {
  const filter = {
    _id: occurrenceId,
    userId,
    status: { $in: ['pending', 'missed'] },
    supersededAt: { $exists: false },
  };
  const occurrence = await database.collection('occurrences').findOne(filter, { session });
  if (!occurrence) throw new HttpError(404, staleOccurrenceMessage);
  beforeTaskLookup(occurrence);
  const task = await activeTaskForOccurrence(database, occurrence, userId, now, session);
  const timezone = occurrence.timezone ?? task.timezone;
  if (!timezone) throw new HttpError(409, 'Task occurrence has no schedule timezone');
  ensureActionable(occurrence, timezone);
  if (occurrence.status === 'missed') {
    filter.missedExpiresAt = occurrence.missedExpiresAt ?? { $exists: false };
  }
  return { occurrence, task, timezone, filter };
}

// Completes an open occurrence on or after its local due day and before it
// expires. A one-time task records its completion; a repeat gets its next
// occurrence. Returns the completed occurrence and its timezone.
export async function completeOccurrence(userId, occurrenceId, {
  database = getDatabase(),
  transaction = withMongoTransaction,
  ensureNext = ensureNextOpenOccurrence,
  now = new Date(),
} = {}) {
  return transaction(async (session) => {
    const { task, timezone, filter } = await loadOpenOccurrenceForAction(
      database,
      userId,
      occurrenceId,
      now,
      session,
      {
        ensureActionable(occurrence, zone) {
          if (!occurrenceDayHasArrived(occurrence.dueAt, zone, now)) {
            throw new HttpError(409, 'Task occurrence cannot be completed before its due day');
          }
          if (!occurrenceHasNotExpired(occurrence, zone, now)) throw noLongerActionableError(occurrence);
        },
      },
    );
    const completed = await database.collection('occurrences').findOneAndUpdate(
      filter,
      buildCompletionUpdate(now),
      { returnDocument: 'after', session },
    );
    if (!completed) throw new HttpError(404, staleOccurrenceMessage);
    if (task.frequency === 'once') {
      await database.collection('tasks').updateOne(
        { _id: task._id, userId },
        { $set: { nextDueAt: null, oneTimeCompletedAt: now, updatedAt: now } },
        { session },
      );
    } else {
      await ensureNext(task, session, { database });
    }
    return { completed, timezone };
  });
}

// Snoozes a due (or missed, still actionable) occurrence for 30 minutes.
// Returns the updated occurrence.
export async function snoozeOccurrence(userId, occurrenceId, {
  database = getDatabase(),
  transaction = withMongoTransaction,
  now = new Date(),
} = {}) {
  const updated = await transaction(async (session) => {
    const {
      occurrence,
      task,
      timezone,
      filter,
    } = await loadOpenOccurrenceForAction(
      database,
      userId,
      occurrenceId,
      now,
      session,
      {
        beforeTaskLookup(occurrence) {
          if (occurrence.status === 'pending' && occurrence.dueAt > now) {
            throw new HttpError(409, 'Task occurrence cannot be snoozed before it is due');
          }
        },
        ensureActionable(occurrence, zone) {
          if (!occurrenceCanBeActedOn(occurrence, zone, now)) throw noLongerActionableError(occurrence);
        },
      },
    );
    const dueDayEndsAt = missedOccurrenceExpiresAt(
      { ...taskSchedule(task), timezone },
      occurrence.dueAt,
    );
    // Already snoozed to the end of the due day: another snooze would change nothing but the
    // snooze history, so say so instead of reporting success.
    if (occurrence.snoozedUntil && occurrence.snoozedUntil >= dueDayEndsAt) {
      throw new HttpError(409, 'This task is already snoozed until the end of its due day');
    }
    return database.collection('occurrences').findOneAndUpdate(
      filter,
      buildSnoozeUpdate(now, dueDayEndsAt),
      { returnDocument: 'after', session },
    );
  });
  if (!updated) throw new HttpError(404, staleOccurrenceMessage);
  return updated;
}

router.post('/occurrences/:id/complete', async (request, response) => {
  const { completed, timezone } = await completeOccurrence(request.user.id, request.params.id);
  await invalidateUserReadCache(request.user.id);
  return response.json({ occurrence: toApiOccurrence(completed, timezone) });
});

router.post('/occurrences/:id/snooze', async (request, response) => {
  const updated = await snoozeOccurrence(request.user.id, request.params.id);
  await invalidateUserReadCache(request.user.id);
  return response.json({
    occurrence: { id: request.params.id, snoozed_until: updated.snoozedUntil },
  });
});

export default router;
