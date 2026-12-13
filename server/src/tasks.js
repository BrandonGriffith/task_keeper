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

export async function activeTaskForOccurrence(database, occurrence, userId, now, session) {
  const task = await database.collection('tasks').findOneAndUpdate(
    { _id: occurrence.taskId, userId, archived: false },
    { $set: { updatedAt: now } },
    { returnDocument: 'after', session },
  );
  if (!task) throw new HttpError(409, 'This task is archived or no longer available');
  return task;
}

async function linkedOccurrenceNotificationIds(database, userId, occurrenceIds, session) {
  if (!occurrenceIds.length) return [];

  const filter = {
    userId,
    $or: [
      { occurrenceId: { $in: occurrenceIds } },
      { sourceOccurrenceId: { $in: occurrenceIds } },
    ],
  };
  const notifications = database.collection('notifications');
  const linked = await notifications.find(filter, {
    projection: { _id: 1 },
    ...(session ? { session } : {}),
  }).toArray();
  return linked.map((notification) => notification._id);
}

async function deleteOccurrenceNotifications(database, userId, occurrenceIds, session) {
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

export async function cancelOccurrenceNotificationDeliveries(
  database,
  userId,
  occurrenceIds,
  session,
) {
  if (!occurrenceIds.length) return;
  const notificationIds = await linkedOccurrenceNotificationIds(
    database,
    userId,
    occurrenceIds,
    session,
  );
  if (!notificationIds.length) return;

  await database.collection('notificationDeliveries').updateMany(
    {
      userId,
      notificationId: { $in: notificationIds },
      status: { $in: ['pending', 'failed', 'waiting_for_configuration', 'sending'] },
      sendStartedAt: { $exists: false },
    },
    { $set: { status: 'cancelled', updatedAt: new Date() } },
    session ? { session } : {},
  );
}

export function historyClearFilter(userId) {
  return {
    userId,
    status: { $in: ['completed', 'missed'] },
    historyDeletedAt: { $exists: false },
  };
}

export function historyCursorFilter(userId, dueAt, occurrenceId) {
  return {
    ...historyClearFilter(userId),
    $or: [
      { dueAt: { $lt: dueAt } },
      { dueAt, _id: { $lt: occurrenceId } },
    ],
  };
}

export function parseHistoryPagination(query) {
  const limit = Number(query.limit ?? 100);
  const offset = Number(query.offset ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new HttpError(400, 'History page size must be between 1 and 200');
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new HttpError(400, 'History offset must be a non-negative integer');
  }
  return { limit, offset };
}

export async function loadHistoryPage(query, limit, offset) {
  const rows = await query.limit(limit + 1).toArray();
  const occurrences = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  const last = occurrences.at(-1);
  return {
    occurrences,
    nextOffset: hasMore ? offset + occurrences.length : null,
    next_cursor: hasMore ? { due_at: last.dueAt, id: last._id } : null,
  };
}

export function historyDeletionPlan(occurrences) {
  const retainedOccurrenceIds = occurrences
    .filter((occurrence) => (
      occurrence.status === 'missed' && !Object.hasOwn(occurrence, 'supersededAt')
    ))
    .map((occurrence) => occurrence._id);
  const retainedIds = new Set(retainedOccurrenceIds);
  return {
    retainedOccurrenceIds,
    deletedOccurrenceIds: occurrences
      .filter((occurrence) => !retainedIds.has(occurrence._id))
      .map((occurrence) => occurrence._id),
  };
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

export function buildSnoozeUpdate(now) {
  return [
    {
      $set: {
        snoozedUntil: {
          $add: [
            { $max: [{ $ifNull: ['$snoozedUntil', '$$NOW'] }, '$$NOW'] },
            30 * 60_000,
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
      { projection: { _id: 1, title: 1, timezone: 1 } },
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

export async function loadCalendarOccurrences(database, userId, startAt, endAt) {
  const tasks = await database.collection('tasks')
    .find({ userId, archived: false })
    .toArray();
  return tasks
    .flatMap((task) => scheduledOccurrencesBetween(task, startAt, endAt)
      .map(({ dueAt, dateAdjusted }) => ({
        id: `${task._id}:${dueAt.toISOString()}`,
        task_id: task._id,
        title: task.title,
        timezone: task.timezone,
        due_at: dueAt,
        date_adjusted: dateAdjusted,
      })))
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
      if (existing.archived) throw new HttpError(409, 'Restore this task before editing it');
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

router.delete('/history', async (request, response) => {
  const database = getDatabase();
  const historyFilter = historyClearFilter(request.user.id);
  await withMongoTransaction(async (session) => {
    const history = await database.collection('occurrences').find(
      historyFilter,
      { projection: { _id: 1, status: 1, supersededAt: 1 }, session },
    ).toArray();
    const occurrenceIds = history.map((occurrence) => occurrence._id);
    const { retainedOccurrenceIds, deletedOccurrenceIds } = historyDeletionPlan(history);
    await deleteOccurrenceNotifications(
      database,
      request.user.id,
      occurrenceIds,
      session,
    );
    const occurrences = database.collection('occurrences');
    if (retainedOccurrenceIds.length) {
      await occurrences.updateMany(
        { _id: { $in: retainedOccurrenceIds }, userId: request.user.id },
        { $set: { historyDeletedAt: new Date() } },
        { session },
      );
    }
    if (deletedOccurrenceIds.length) {
      await occurrences.deleteMany(
        { _id: { $in: deletedOccurrenceIds }, userId: request.user.id },
        { session },
      );
    }
  });
  await invalidateUserReadCache(request.user.id);
  return response.status(204).end();
});

router.get('/history', async (request, response) => {
  const { limit: parsedLimit, offset: parsedOffset } = parseHistoryPagination(request.query);
  const beforeDueAt = request.query.before_due_at;
  const beforeId = request.query.before_id;
  const hasCursor = beforeDueAt !== undefined || beforeId !== undefined;
  if (hasCursor && (
    typeof beforeDueAt !== 'string'
    || Number.isNaN(new Date(beforeDueAt).getTime())
    || typeof beforeId !== 'string'
    || !beforeId
    || beforeId.length > 128
  )) {
    throw new HttpError(400, 'History cursor is invalid');
  }
  const cursorDueAt = hasCursor ? new Date(beforeDueAt) : null;
  const responseKey = hasCursor
    ? `history:${parsedLimit}:before:${cursorDueAt.toISOString()}:${beforeId}`
    : `history:${parsedLimit}:offset:${parsedOffset}`;

  const result = await getCachedJsonResponse(
    request.user.id,
    responseKey,
    async () => {
      const database = getDatabase();
      let query = database.collection('occurrences')
        .find(hasCursor
          ? historyCursorFilter(request.user.id, cursorDueAt, beforeId)
          : historyClearFilter(request.user.id))
        .sort({ dueAt: -1, _id: -1 });
      if (!hasCursor) query = query.skip(parsedOffset);
      const historyPage = await loadHistoryPage(query, parsedLimit, parsedOffset);
      const { occurrences } = historyPage;
      const taskIds = [...new Set(occurrences.map((occurrence) => occurrence.taskId))];
      const tasks = await database.collection('tasks')
        .find({ _id: { $in: taskIds }, userId: request.user.id }, { projection: { _id: 1, timezone: 1 } })
        .toArray();
      const timezones = new Map(tasks.map((task) => [task._id, task.timezone]));
      return {
        occurrences: occurrences.map((occurrence) => (
          toApiOccurrence(occurrence, occurrence.timezone ?? timezones.get(occurrence.taskId))
        )),
        nextOffset: historyPage.nextOffset,
        next_cursor: historyPage.next_cursor,
      };
    },
  );
  return response.json(result);
});

router.delete('/history/:id', async (request, response) => {
  const database = getDatabase();
  await withMongoTransaction(async (session) => {
    const occurrences = database.collection('occurrences');
    const occurrence = await occurrences.findOne(
      {
        ...historyClearFilter(request.user.id),
        _id: request.params.id,
      },
      { session },
    );
    if (!occurrence) throw new HttpError(404, 'History entry not found');
    await deleteOccurrenceNotifications(database, request.user.id, [occurrence._id], session);
    const { retainedOccurrenceIds } = historyDeletionPlan([occurrence]);
    if (retainedOccurrenceIds.length) {
      await occurrences.updateOne(
        { _id: occurrence._id, userId: request.user.id },
        { $set: { historyDeletedAt: new Date() } },
        { session },
      );
    } else {
      await occurrences.deleteOne(
        { _id: occurrence._id, userId: request.user.id },
        { session },
      );
    }
  });
  await invalidateUserReadCache(request.user.id);
  return response.status(204).end();
});

router.delete('/:id', async (request, response) => {
  const database = getDatabase();
  await withMongoTransaction(async (session) => {
    const task = await ownedTask(request.user.id, request.params.id, session);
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
    await database.collection('occurrences').updateMany(
      {
        taskId: task._id,
        userId: request.user.id,
        status: 'missed',
        supersededAt: { $exists: false },
      },
      buildHistoryRestoreUpdate(),
      { session },
    );
  });
  await invalidateUserReadCache(request.user.id);
  return response.status(204).end();
});

router.delete('/:id/permanent', async (request, response) => {
  const database = getDatabase();
  await withMongoTransaction(async (session) => {
    const task = await ownedTask(request.user.id, request.params.id, session);
    if (!task.archived) throw new HttpError(409, 'Archive this task before deleting it permanently');

    const occurrences = database.collection('occurrences');
    const taskOccurrences = await occurrences.find(
      { taskId: task._id, userId: request.user.id },
      { projection: { _id: 1 }, session },
    ).toArray();
    const occurrenceIds = taskOccurrences.map((occurrence) => occurrence._id);
    await deleteOccurrenceNotifications(database, request.user.id, occurrenceIds, session);
    await occurrences.deleteMany({ taskId: task._id, userId: request.user.id }, { session });
    await database.collection('tasks').deleteOne(
      { _id: task._id, userId: request.user.id, archived: true },
      { session },
    );
  });
  await invalidateUserReadCache(request.user.id);
  return response.status(204).end();
});

router.post('/:id/restore', async (request, response) => {
  const database = getDatabase();
  await withMongoTransaction(async (session) => {
    const task = await ownedTask(request.user.id, request.params.id, session);
    if (task.archived) {
      await restoreArchivedTask(database, task, new Date(), session);
    }
    await database.collection('occurrences').updateMany(
      {
        taskId: task._id,
        userId: request.user.id,
        status: 'missed',
        supersededAt: { $exists: false },
      },
      buildHistoryRestoreUpdate(),
      { session },
    );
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
async function loadOpenOccurrenceForAction(userId, occurrenceId, now, session, {
  beforeTaskLookup = () => {},
  ensureActionable,
}) {
  const database = getDatabase();
  const filter = {
    _id: occurrenceId,
    userId,
    status: { $in: ['pending', 'missed'] },
    supersededAt: { $exists: false },
  };
  const occurrence = await database.collection('occurrences').findOne(filter, { session });
  if (!occurrence) throw new HttpError(404, 'Open task occurrence not found');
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

router.post('/occurrences/:id/complete', async (request, response) => {
  const database = getDatabase();
  const now = new Date();
  const { completed } = await withMongoTransaction(async (session) => {
    const { task, timezone: occurrenceTimezone, filter } = await loadOpenOccurrenceForAction(
      request.user.id,
      request.params.id,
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
    const updated = await database.collection('occurrences').findOneAndUpdate(
      filter,
      buildCompletionUpdate(now),
      { returnDocument: 'after', session },
    );
    if (!updated) throw new HttpError(404, 'Open task occurrence not found');
    if (task.frequency === 'once') {
      await database.collection('tasks').updateOne(
        { _id: task._id, userId: request.user.id },
        { $set: { nextDueAt: null, oneTimeCompletedAt: now, updatedAt: now } },
        { session },
      );
    } else {
      await ensureNextOpenOccurrence(task, session);
    }
    return { completed: updated, timezone: occurrenceTimezone };
  });
  await invalidateUserReadCache(request.user.id);
  return response.json({
    occurrence: {
      id: completed._id,
      task_id: completed.taskId,
      due_at: completed.dueAt,
      status: completed.status,
      date_adjusted: completed.dateAdjusted,
      missed_at: completed.missedAt,
      completed_at: completed.completedAt,
    },
  });
});

router.post('/occurrences/:id/snooze', async (request, response) => {
  const now = new Date();
  const updated = await withMongoTransaction(async (session) => {
    const { filter } = await loadOpenOccurrenceForAction(
      request.user.id,
      request.params.id,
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
    return getDatabase().collection('occurrences').findOneAndUpdate(
      filter,
      buildSnoozeUpdate(now),
      { returnDocument: 'after', session },
    );
  });
  if (!updated) throw new HttpError(404, 'Open task occurrence not found');
  await invalidateUserReadCache(request.user.id);
  return response.json({
    occurrence: { id: request.params.id, snoozed_until: updated.snoozedUntil },
  });
});

export default router;
