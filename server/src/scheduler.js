import { randomUUID } from 'node:crypto';
import { getDatabase, withMongoTransaction } from './db.js';
import { cancelOccurrenceNotificationDeliveries } from './notificationDeliveries.js';
import { processDeliveryOutbox } from './delivery.js';
import { maxDeliveryAttempts } from './deliveryRetry.js';
import { withTimeout } from './shutdown.js';
import { reserveNotificationSequence } from './notifications.js';
import { insertOccurrence, insertScheduleAdjustment } from './occurrences.js';
import {
  missedOccurrenceExpiresAt,
  nextOccurrence,
  occurrenceDateAdjusted,
} from './recurrence.js';
import { invalidateUserReadCache } from './redis.js';
import {
  missedOccurrenceReminderEligible,
  notificationPreferences,
  reminderDeliveryChannels,
  taskSchedule,
} from './reminderRules.js';

const intervalMs = 15_000;
const missedReminderRepeatMs = 10 * 60 * 1000;
const occurrenceHorizonMs = 7 * 24 * 60 * 60 * 1000;
const schedulerLeaseMs = 2 * 60 * 1000;
let timer;
let activeTick;
let deliveryTimer;
let activeDeliveryTick;
let expiryRecheckCursor;
let schedulerStopping = false;

const stopWaitTimeoutMs = 60_000;
// Shutdown must wait at least this long for scheduler ticks before closing the database.
export const schedulerStopWaitMs = stopWaitTimeoutMs;
const failedItemBackoffMs = 5 * 60_000;
const failedItems = new Map();

// A record that keeps failing must not starve the oldest-first batches: remember it
// for a while and exclude it from the next queries, then retry it.
function backedOffIds(kind, now = new Date()) {
  const ids = [];
  for (const [key, until] of failedItems) {
    if (until <= now.getTime()) failedItems.delete(key);
    else if (key.startsWith(`${kind}:`)) ids.push(key.slice(kind.length + 1));
  }
  return ids;
}

async function runItem(kind, id, work, now = new Date()) {
  try {
    return await work();
  } catch (error) {
    failedItems.set(`${kind}:${id}`, now.getTime() + failedItemBackoffMs);
    console.error(`Scheduler ${kind} ${id} failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    return false;
  }
}

const alwaysActive = () => true;

export async function loadOccurrencesForExpiry(occurrences, now, recheckCursor = null, excludeIds = []) {
  const active = {
    status: { $in: ['missed', 'pending'] },
    supersededAt: { $exists: false },
    dueAt: { $lte: now },
    ...(excludeIds.length ? { _id: { $nin: excludeIds } } : {}),
  };
  const expired = await occurrences.find({
    ...active,
    missedExpiresAt: { $lte: now },
  }).sort({ missedExpiresAt: 1, dueAt: 1 }).limit(100).toArray();
  const remaining = 100 - expired.length;
  if (!remaining) return { occurrences: expired, recheckCursor };

  const recheckFilter = {
    ...active,
    $or: [
      { missedExpiresAt: null },
      { missedExpiresAt: { $gt: now } },
    ],
  };
  if (recheckCursor) {
    recheckFilter.$and = [{
      $or: [
        { dueAt: { $gt: recheckCursor.dueAt } },
        { dueAt: recheckCursor.dueAt, _id: { $gt: recheckCursor.id } },
      ],
    }];
  }
  const needingRecheck = await occurrences.find(recheckFilter)
    .sort({ dueAt: 1, _id: 1 }).limit(remaining).toArray();
  const last = needingRecheck.at(-1);
  return {
    occurrences: [...expired, ...needingRecheck],
    recheckCursor: needingRecheck.length === remaining
      ? { dueAt: last.dueAt, id: last._id }
      : null,
  };
}

export function loadReminderCandidates(occurrences, filter, sort, excludeIds = []) {
  return occurrences.aggregate([
    { $match: excludeIds.length ? { ...filter, _id: { $nin: excludeIds } } : filter },
    { $sort: sort },
    {
      $lookup: {
        from: 'tasks',
        let: { taskId: '$taskId', userId: '$userId' },
        pipeline: [
          {
            $match: {
              archived: false,
              $expr: {
                $and: [
                  { $eq: ['$_id', '$$taskId'] },
                  { $eq: ['$userId', '$$userId'] },
                ],
              },
            },
          },
          { $limit: 1 },
        ],
        as: 'activeTask',
      },
    },
    { $match: { 'activeTask.0': { $exists: true } } },
    { $limit: 100 },
    { $unset: 'activeTask' },
  ]).toArray();
}

export async function createUpcomingOccurrences(changedUserIds, {
  database = getDatabase(),
  transaction = withMongoTransaction,
  now = new Date(),
  insert = insertOccurrence,
  insertAdjustment = insertScheduleAdjustment,
  isActive = alwaysActive,
} = {}) {
  const horizonEnd = new Date(now.getTime() + occurrenceHorizonMs);
  const skipTaskIds = backedOffIds('task', now);
  const tasks = await database.collection('tasks')
    .find({
      archived: false,
      frequency: { $ne: 'once' },
      nextDueAt: { $lte: horizonEnd },
      ...(skipTaskIds.length ? { _id: { $nin: skipTaskIds } } : {}),
    })
    .sort({ nextDueAt: 1 })
    .limit(100)
    .toArray();

  for (const task of tasks) {
    if (!isActive()) return;
    const changed = await runItem('task', task._id, () => transaction(async (session) => {
      const currentTask = await database.collection('tasks').findOne(
        {
          _id: task._id,
          userId: task.userId,
          archived: false,
          nextDueAt: task.nextDueAt,
        },
        { session },
      );
      if (!currentTask) return false;

      const config = taskSchedule(currentTask);
      let scheduledAt = currentTask.nextDueAt;
      let hasFutureOccurrence = false;
      let iterations = 0;
      let steps = 0;
      while (
        (scheduledAt <= horizonEnd || !hasFutureOccurrence)
        && iterations < 400
        && steps < 5000
      ) {
        steps += 1;
        // Slots whose missed window already ended can never be acted on; advance past them
        // without inserting occurrences or schedule-adjustment notifications.
        if (missedOccurrenceExpiresAt(config, scheduledAt) <= now) {
          scheduledAt = nextOccurrence(config, scheduledAt).dueAt;
          continue;
        }
        const adjusted = occurrenceDateAdjusted(config, scheduledAt);
        const { occurrence, created } = await insert(
          currentTask,
          scheduledAt,
          adjusted,
          session,
          { database },
        );
        await insertAdjustment(currentTask, occurrence, created, session, { database });
        hasFutureOccurrence = scheduledAt > now;
        scheduledAt = nextOccurrence(config, scheduledAt).dueAt;
        iterations += 1;
      }
      await database.collection('tasks').updateOne(
        {
          _id: currentTask._id,
          userId: currentTask.userId,
          nextDueAt: currentTask.nextDueAt,
        },
        { $set: { nextDueAt: scheduledAt, updatedAt: new Date() } },
        { session },
      );
      return true;
    }), now);
    if (changed) changedUserIds.add(task.userId);
  }
}

export async function ensureNextOpenOccurrence(task, session, {
  database = getDatabase(),
  insert = insertOccurrence,
  insertAdjustment = insertScheduleAdjustment,
} = {}) {
  if (task.frequency === 'once') return;

  const occurrences = database.collection('occurrences');
  const future = await occurrences.findOne(
    {
      taskId: task._id,
      userId: task.userId,
      status: 'pending',
      dueAt: { $gt: new Date() },
      supersededAt: { $exists: false },
    },
    session ? { session } : {},
  );
  if (future) return;

  const config = taskSchedule(task);
  let scheduledAt = task.nextDueAt;
  let hasFutureOccurrence = false;
  let iterations = 0;
  let steps = 0;
  const startedAt = new Date();
  while (!hasFutureOccurrence && iterations < 400 && steps < 5000) {
    steps += 1;
    // Slots whose missed window already ended can never be acted on; advance past them
    // without writing hundreds of rows in one transaction.
    if (missedOccurrenceExpiresAt(config, scheduledAt) <= startedAt) {
      scheduledAt = nextOccurrence(config, scheduledAt).dueAt;
      continue;
    }
    const adjusted = occurrenceDateAdjusted(config, scheduledAt);
    const { occurrence, created } = await insert(task, scheduledAt, adjusted, session);
    await insertAdjustment(task, occurrence, created, session);
    hasFutureOccurrence = scheduledAt.getTime() > Date.now();
    scheduledAt = nextOccurrence(config, scheduledAt).dueAt;
    iterations += 1;
  }
  if (!hasFutureOccurrence) throw new Error(`Could not find a future occurrence for task ${task._id}`);
  await database.collection('tasks').updateOne(
    { _id: task._id, userId: task.userId, archived: false },
    { $set: { nextDueAt: scheduledAt, updatedAt: new Date() } },
    session ? { session } : {},
  );
}

// The due time in the task's own timezone, for example "9:00 AM EST". A reminder is only sent
// on the due day, so the time is enough.
function reminderDueTime(dueAt, timezone) {
  return new Intl.DateTimeFormat('en-US', {
    hour: 'numeric', minute: '2-digit', timeZone: timezone, timeZoneName: 'short',
  }).format(dueAt).replace(/\s/g, ' ');
}

export function buildReminderNotification(
  occurrence,
  task,
  { now = new Date(), repeated = false, inAppEnabled = true } = {},
) {
  const dueTime = reminderDueTime(occurrence.dueAt, occurrence.timezone ?? task.timezone);
  return {
    _id: randomUUID(),
    userId: occurrence.userId,
    sourceOccurrenceId: occurrence._id,
    kind: 'reminder',
    title: repeated ? 'Task still missed' : 'Task due',
    body: repeated
      ? `“${task.title}” was due at ${dueTime} and is still missed. Complete it or snooze it for 30 minutes.`
      : `“${task.title}” was due at ${dueTime}. Mark it complete or snooze it for 30 minutes.`,
    readAt: inAppEnabled ? null : now,
    createdAt: now,
  };
}

export async function insertReminder(
  occurrence,
  task,
  user,
  session,
  {
    repeated = false,
    refresh = true,
    now = new Date(),
    database = getDatabase(),
    emailAvailable,
    pushAvailable,
  } = {},
) {
  const expiresAt = missedOccurrenceExpiresAt(taskSchedule(task), occurrence.dueAt);
  if (expiresAt <= now) return false;
  const preferences = notificationPreferences(user);
  const notification = buildReminderNotification(occurrence, task, {
    now,
    repeated,
    inAppEnabled: preferences.inAppEnabled ?? true,
  });
  const updated = await database.collection('occurrences').findOneAndUpdate(
    {
      _id: occurrence._id,
      userId: occurrence.userId,
      status: 'missed',
      supersededAt: { $exists: false },
      snoozedUntil: null,
      missedExpiresAt: expiresAt,
      $expr: { $gt: ['$missedExpiresAt', '$$NOW'] },
    },
    { $set: { lastReminderAt: now } },
    { returnDocument: 'after', ...(session ? { session } : {}) },
  );
  if (!updated) return false;
  // 10-minute repeats only re-send the push/system alert; email goes out on the first reminder
  // and on snooze expiry, so repeats cannot exhaust EMAIL_DAILY_LIMIT.
  const channels = reminderDeliveryChannels(preferences, { repeated, emailAvailable, pushAvailable });
  // A repeat only replaces deliveries on the channels it recreates, so a pending first or
  // snooze-expiry email is neither cancelled nor deleted by a later push-only repeat.
  const replacedChannels = repeated ? { channels } : {};
  // A newer reminder replaces older ones that have not been sent yet.
  if (refresh) {
    await cancelOccurrenceNotificationDeliveries(
      database,
      occurrence.userId,
      [occurrence._id],
      session,
      replacedChannels,
    );
  }
  notification.sequence = await reserveNotificationSequence(database, occurrence.userId, session);
  // One reminder notification per occurrence: a snooze expiry or repeat refreshes it (new text,
  // unread, moved to the top) instead of flooding the list with another row. Only the very first
  // reminder inserts.
  const refreshExisting = () => database.collection('notifications').findOneAndUpdate(
    { userId: occurrence.userId, sourceOccurrenceId: occurrence._id, kind: 'reminder' },
    {
      $set: {
        title: notification.title,
        body: notification.body,
        readAt: notification.readAt,
        createdAt: notification.createdAt,
        sequence: notification.sequence,
      },
    },
    { returnDocument: 'after', sort: { createdAt: -1 }, ...(session ? { session } : {}) },
  );
  const existing = refresh ? await refreshExisting() : null;
  // A concurrent first insert for the same occurrence conflicts on the unique index (a transient
  // write conflict or duplicate key). The transaction aborts and the scheduler retries, and the
  // retry finds the row and refreshes it.
  if (!existing) {
    await database.collection('notifications').insertOne(
      notification,
      session ? { session } : {},
    );
  }
  if (existing) notification._id = existing._id;
  if (existing && (!repeated || channels.length)) {
    // Finished deliveries of the refreshed notification are replaced so it is sent again.
    await database.collection('notificationDeliveries').deleteMany(
      {
        userId: occurrence.userId,
        notificationId: existing._id,
        ...(repeated ? { channel: { $in: channels } } : {}),
        $or: [
          { status: { $in: ['sent', 'cancelled'] } },
          { status: 'failed', attempts: { $gte: maxDeliveryAttempts } },
        ],
      },
      session ? { session } : {},
    );
  }
  for (const channel of channels) {
    const upserted = await database.collection('notificationDeliveries').updateOne(
      { notificationId: notification._id, channel },
      {
        $setOnInsert: {
          _id: randomUUID(),
          notificationId: notification._id,
          userId: occurrence.userId,
          channel,
          status: 'pending',
          attempts: 0,
          lastError: null,
          retryAfter: new Date(),
          updatedAt: new Date(),
        },
      },
      { upsert: true, ...(session ? { session } : {}) },
    );
    // The only row left after the cleanup above is one being sent right now. It cannot be
    // replaced mid-send, so ask the outbox to queue it again once that send finishes.
    if (upserted?.matchedCount) {
      await database.collection('notificationDeliveries').updateOne(
        { notificationId: notification._id, channel, userId: occurrence.userId, status: 'sending' },
        { $set: { resendRequested: true } },
        session ? { session } : {},
      );
    }
  }
  return true;
}

async function createDueReminders(changedUserIds, { isActive = alwaysActive } = {}) {
  const database = getDatabase();
  const occurrences = database.collection('occurrences');
  const skipIds = backedOffIds('occurrence');
  const due = await loadReminderCandidates(occurrences, {
    status: 'pending',
    supersededAt: { $exists: false },
    initialNotifiedAt: null,
    lastReminderAt: null,
    snoozedUntil: null,
    dueAt: { $lte: new Date() },
  }, { dueAt: 1 }, skipIds);

  for (const occurrence of due) {
    if (!isActive()) return;
    const changed = await runItem('occurrence', occurrence._id, () => withMongoTransaction(async (session) => {
      const task = await database.collection('tasks').findOne({
        _id: occurrence.taskId,
        userId: occurrence.userId,
        archived: false,
      }, { session });
      if (!task) return false;
      const now = new Date();
      if (!missedOccurrenceReminderEligible(occurrence, task, now)) return false;
      const updated = await occurrences.findOneAndUpdate(
        {
          _id: occurrence._id,
          userId: occurrence.userId,
          status: 'pending',
          supersededAt: { $exists: false },
          initialNotifiedAt: null,
          snoozedUntil: null,
        },
        {
          $set: {
            status: 'missed',
            missedAt: now,
            initialNotifiedAt: now,
            missedExpiresAt: missedOccurrenceExpiresAt(taskSchedule(task), occurrence.dueAt),
          },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) return false;
      const user = await database.collection('users').findOne(
        { _id: occurrence.userId },
        { session },
      );
      return insertReminder(updated, task, user, session, { now, refresh: false });
    }));
    if (changed) changedUserIds.add(occurrence.userId);
  }

  const snoozed = await loadReminderCandidates(occurrences, {
    status: { $in: ['pending', 'missed'] },
    supersededAt: { $exists: false },
    snoozedUntil: { $lte: new Date() },
  }, { snoozedUntil: 1 }, skipIds);
  for (const occurrence of snoozed) {
    if (!isActive()) return;
    const changed = await runItem('occurrence', occurrence._id, () => withMongoTransaction(async (session) => {
      const task = await database.collection('tasks').findOne({
        _id: occurrence.taskId,
        userId: occurrence.userId,
        archived: false,
      }, { session });
      if (!task) return false;
      const now = new Date();
      if (!missedOccurrenceReminderEligible(occurrence, task, now)) return false;
      const becomesMissed = occurrence.status === 'pending' && !occurrence.initialNotifiedAt;
      const updated = await occurrences.findOneAndUpdate(
        {
          _id: occurrence._id,
          userId: occurrence.userId,
          status: { $in: ['pending', 'missed'] },
          supersededAt: { $exists: false },
          snoozedUntil: { $lte: now },
        },
        {
          $set: {
            snoozedUntil: null,
            ...(becomesMissed
              ? {
                status: 'missed',
                missedAt: now,
                initialNotifiedAt: now,
                missedExpiresAt: missedOccurrenceExpiresAt(taskSchedule(task), occurrence.dueAt),
              }
              : {}),
          },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) return false;
      const user = await database.collection('users').findOne(
        { _id: occurrence.userId },
        { session },
      );
      return insertReminder(updated, task, user, session, { now });
    }));
    if (changed) changedUserIds.add(occurrence.userId);
  }

  const now = new Date();
  const repeatBefore = new Date(now.getTime() - missedReminderRepeatMs);
  const repeatable = await loadReminderCandidates(occurrences, {
    status: 'missed',
    supersededAt: { $exists: false },
    snoozedUntil: null,
    dueAt: { $lte: now },
    $or: [
      { lastReminderAt: { $lte: repeatBefore } },
      {
        lastReminderAt: null,
        initialNotifiedAt: { $lte: repeatBefore },
      },
    ],
  }, { lastReminderAt: 1, initialNotifiedAt: 1 }, skipIds);

  for (const occurrence of repeatable) {
    if (!isActive()) return;
    const changed = await runItem('occurrence', occurrence._id, () => withMongoTransaction(async (session) => {
      const current = await occurrences.findOne({
        _id: occurrence._id,
        userId: occurrence.userId,
        status: 'missed',
        supersededAt: { $exists: false },
        snoozedUntil: null,
        dueAt: { $lte: new Date() },
        $or: [
          { lastReminderAt: { $lte: repeatBefore } },
          {
            lastReminderAt: null,
            initialNotifiedAt: { $lte: repeatBefore },
          },
        ],
      }, { session });
      if (!current) return false;
      const task = await database.collection('tasks').findOne({
        _id: current.taskId,
        userId: current.userId,
        archived: false,
      }, { session });
      if (!task) return false;
      if (!missedOccurrenceReminderEligible(current, task, new Date())) return false;
      const user = await database.collection('users').findOne(
        { _id: current.userId },
        { session },
      );
      return insertReminder(current, task, user, session, { repeated: true });
    }));
    if (changed) changedUserIds.add(occurrence.userId);
  }
}

export async function advanceExpiredTask(database, task, occurrence, now, session, {
  insert = insertOccurrence,
  insertAdjustment = insertScheduleAdjustment,
} = {}) {
  if (task.frequency === 'once') {
    await database.collection('tasks').updateOne(
      { _id: task._id, userId: task.userId, archived: false },
      { $set: { nextDueAt: null, updatedAt: now } },
      { session },
    );
    return;
  }

  const next = nextOccurrence(taskSchedule(task), occurrence.dueAt);
  if (!(task.nextDueAt instanceof Date) || Number.isNaN(task.nextDueAt.getTime())) {
    throw new Error(`Task ${task._id} has an invalid next occurrence`);
  }
  // nextDueAt is the first slot not yet generated, even if its history was deleted.
  if (next.dueAt < task.nextDueAt) return;

  const completed = await database.collection('occurrences').findOne(
    { taskId: task._id, userId: task.userId, dueAt: next.dueAt, status: 'completed' },
    { projection: { _id: 1 }, session },
  );
  if (!completed) {
    const inserted = await insert(task, next.dueAt, next.dateAdjusted, session);
    await insertAdjustment(task, inserted.occurrence, inserted.created, session);
  }
  const afterNext = nextOccurrence(taskSchedule(task), next.dueAt);
  await database.collection('tasks').updateOne(
    { _id: task._id, userId: task.userId, archived: false },
    {
      $max: { nextDueAt: afterNext.dueAt },
      $set: { updatedAt: now },
    },
    { session },
  );
}

export async function expireMissedOccurrences(changedUserIds, {
  database = getDatabase(),
  transaction = withMongoTransaction,
  now = new Date(),
  isActive = alwaysActive,
} = {}) {
  const occurrences = database.collection('occurrences');
  const batch = await loadOccurrencesForExpiry(
    occurrences,
    now,
    expiryRecheckCursor,
    backedOffIds('expiry', now),
  );
  const staleOccurrences = batch.occurrences;

  for (const occurrence of staleOccurrences) {
    if (!isActive()) break;
    await runItem('expiry', occurrence._id, async () => {
      const expiryFilter = (storedExpiry) => ({
        _id: occurrence._id,
        userId: occurrence.userId,
        status: occurrence.status,
        supersededAt: { $exists: false },
        missedExpiresAt: storedExpiry ?? null,
      });
      const expectedFor = (task) => (task
        ? missedOccurrenceExpiresAt(taskSchedule(task), occurrence.dueAt)
        : now);
      // Decide outside a transaction; most rechecks change nothing or only refresh the stored expiry.
      const preview = expectedFor(await database.collection('tasks').findOne({
        _id: occurrence.taskId,
        userId: occurrence.userId,
      }));
      if (preview > now) {
        if (occurrence.missedExpiresAt?.getTime() !== preview.getTime()) {
          await occurrences.updateOne(
            expiryFilter(occurrence.missedExpiresAt),
            { $set: { missedExpiresAt: preview } },
          );
        }
        return;
      }
      await transaction(async (session) => {
        // Re-verify inside the transaction; the conditional filter below guards against races.
        const task = await database.collection('tasks').findOne({
          _id: occurrence.taskId,
          userId: occurrence.userId,
        }, { session });
        const expectedExpiry = expectedFor(task);
        const filter = expiryFilter(occurrence.missedExpiresAt);

        if (expectedExpiry > now) {
          if (occurrence.missedExpiresAt?.getTime() !== expectedExpiry.getTime()) {
            await occurrences.updateOne(
              filter,
              { $set: { missedExpiresAt: expectedExpiry } },
              { session },
            );
          }
          return;
        }

        const expired = await occurrences.updateOne(filter, {
          $set: {
            ...(!task?.archived || occurrence.status === 'missed'
              ? {
                status: 'missed',
                missedAt: occurrence.status === 'missed'
                  ? (occurrence.missedAt ?? now)
                  : now,
              }
              : {}),
            missedExpiresAt: expectedExpiry,
            supersededAt: now,
            activeSlot: randomUUID(),
            snoozedUntil: null,
          },
        }, { session });
        if (!expired.modifiedCount) return;

        if (task && !task.archived) {
          await advanceExpiredTask(database, task, occurrence, now, session);
        }
        changedUserIds.add(occurrence.userId);
      });
    }, now);
  }
  expiryRecheckCursor = batch.recheckCursor;
}

async function acquireSchedulerLock() {
  const locks = getDatabase().collection('schedulerLocks');
  try {
    await locks.updateOne(
      { _id: 'reminder-scheduler' },
      { $setOnInsert: { leaseUntil: new Date(0) } },
      { upsert: true },
    );
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
  const owner = randomUUID();
  const now = new Date();
  const acquired = await locks.updateOne(
    { _id: 'reminder-scheduler', leaseUntil: { $lte: now } },
    { $set: { owner, leaseUntil: new Date(now.getTime() + schedulerLeaseMs) } },
  );
  return acquired.modifiedCount ? owner : null;
}

export async function runSchedulerTick() {
  const database = getDatabase();
  const owner = await acquireSchedulerLock();
  if (!owner) return false;
  let leaseLost = false;
  let leaseValidUntil = Date.now() + schedulerLeaseMs;
  // Work stops once the lease is known lost or has run out without a renewal.
  const isActive = () => !schedulerStopping && !leaseLost && Date.now() < leaseValidUntil;
  const heartbeat = setInterval(() => {
    const now = new Date();
    void database.collection('schedulerLocks').updateOne(
      { _id: 'reminder-scheduler', owner },
      { $set: { leaseUntil: new Date(now.getTime() + schedulerLeaseMs) } },
    ).then((result) => {
      if (!result.matchedCount) {
        leaseLost = true;
        console.error('Reminder scheduler lease was lost; stopping this tick');
      } else {
        leaseValidUntil = now.getTime() + schedulerLeaseMs;
      }
    }).catch((error) => console.error('Failed to renew reminder scheduler lease', error));
  }, schedulerLeaseMs / 3);
  heartbeat.unref();
  const changedUserIds = new Set();
  let succeeded = false;
  try {
    const invalidateChanged = async () => {
      const userIds = [...changedUserIds];
      changedUserIds.clear();
      await Promise.allSettled(userIds.map((userId) => invalidateUserReadCache(userId)));
    };
    await createUpcomingOccurrences(changedUserIds, { isActive });
    await invalidateChanged();
    await expireMissedOccurrences(changedUserIds, { isActive });
    await invalidateChanged();
    await createDueReminders(changedUserIds, { isActive });
    succeeded = true;
    return true;
  } finally {
    clearInterval(heartbeat);
    // Committed changes must invalidate caches even if a later phase threw.
    await Promise.allSettled([...changedUserIds].map((userId) => invalidateUserReadCache(userId)));
    changedUserIds.clear();
    await database.collection('schedulerLocks').updateOne(
      { _id: 'reminder-scheduler', owner },
      {
        $set: { leaseUntil: new Date(0), ...(succeeded ? { lastTickAt: new Date() } : {}) },
        $unset: { owner: '' },
      },
    );
  }
}

export const schedulerStaleAfterMs = 2 * 60_000;
let schedulerStartedAt;

// The scheduler is healthy when some instance finished a tick recently. Not judged until this
// process has had time to tick, and not at all where the scheduler is not running.
export async function isSchedulerHealthy({
  database = getDatabase(),
  now = new Date(),
  startedAt = schedulerStartedAt,
} = {}) {
  if (!startedAt || now.getTime() - startedAt.getTime() < schedulerStaleAfterMs) return true;
  const lock = await database.collection('schedulerLocks').findOne(
    { _id: 'reminder-scheduler' },
    { projection: { lastTickAt: 1 } },
  );
  const last = lock?.lastTickAt;
  return Boolean(last) && now.getTime() - last.getTime() <= schedulerStaleAfterMs;
}

async function safeTick(runTick = runSchedulerTick) {
  if (schedulerStopping || activeTick) return;
  activeTick = (async () => {
    try {
      await runTick();
    } catch (error) {
      console.error('Reminder scheduler tick failed', error);
    }
  })();
  try {
    await activeTick;
  } finally {
    activeTick = undefined;
  }
}

async function safeDeliveryTick(runDelivery = processDeliveryOutbox) {
  if (schedulerStopping || activeDeliveryTick) return;
  activeDeliveryTick = (async () => {
    try {
      await runDelivery({ isActive: () => !schedulerStopping });
    } catch (error) {
      console.error('Notification delivery tick failed', error);
    }
  })();
  try {
    await activeDeliveryTick;
  } finally {
    activeDeliveryTick = undefined;
  }
}

export function startScheduler({
  runTick = runSchedulerTick,
  runDelivery = processDeliveryOutbox,
  tickIntervalMs = intervalMs,
} = {}) {
  if (timer) return;
  schedulerStopping = false;
  schedulerStartedAt = new Date();
  void safeTick(runTick);
  void safeDeliveryTick(runDelivery);
  timer = setInterval(() => void safeTick(runTick), tickIntervalMs);
  deliveryTimer = setInterval(() => void safeDeliveryTick(runDelivery), tickIntervalMs);
  timer.unref();
  deliveryTimer.unref();
}

export async function stopScheduler() {
  schedulerStopping = true;
  if (timer) clearInterval(timer);
  if (deliveryTimer) clearInterval(deliveryTimer);
  timer = undefined;
  deliveryTimer = undefined;
  schedulerStartedAt = undefined;
  try {
    await withTimeout(
      Promise.all([activeTick, activeDeliveryTick]),
      stopWaitTimeoutMs,
      'Waiting for scheduler ticks',
    );
  } catch (error) {
    console.error(error.message);
  }
  expiryRecheckCursor = undefined;
}
