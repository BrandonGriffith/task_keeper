import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
import * as webPush from 'web-push';
import { emailConfigured, pushConfigured } from './config.js';
import {
  buildDeliveryFailureUpdate,
  maxDeliveryAttempts,
  PermanentDeliveryError,
} from './deliveryRetry.js';
import { getDatabase, withMongoTransaction } from './db.js';
import { NoPushSubscriptionError, sendPendingPushSubscriptions } from './pushDelivery.js';
import { withTimeout } from './shutdown.js';
import { reserveNotificationSequence } from './notifications.js';
import { insertOccurrence, insertScheduleAdjustment } from './occurrences.js';
import {
  missedOccurrenceExpiresAt,
  nextOccurrence,
  occurrenceDateAdjusted,
} from './recurrence.js';
import { invalidateUserReadCache } from './redis.js';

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

const sendTimeoutMs = 30_000;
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

function taskSchedule(task) {
  return {
    frequency: task.frequency,
    dueTime: task.dueTime,
    dueDate: task.dueDate,
    timezone: task.timezone,
    weeklyDay: task.weeklyDay,
    monthlyDay: task.monthlyDay,
    yearlyMonth: task.yearlyMonth,
    yearlyDay: task.yearlyDay,
  };
}

export function missedOccurrenceReminderEligible(occurrence, task, now = new Date()) {
  if (!task) return false;
  const expiresAt = missedOccurrenceExpiresAt(taskSchedule(task), occurrence.dueAt);
  return expiresAt > now;
}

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

export function notificationPreferences(user) {
  const preferences = user?.notificationPreferences ?? {};
  return {
    inAppEnabled: preferences.inAppEnabled ?? true,
    systemEnabled: preferences.systemEnabled ?? true,
    emailEnabled: preferences.emailEnabled ?? true,
  };
}

export function buildReminderNotification(
  occurrence,
  task,
  { now = new Date(), repeated = false, inAppEnabled = true } = {},
) {
  return {
    _id: randomUUID(),
    userId: occurrence.userId,
    sourceOccurrenceId: occurrence._id,
    kind: 'reminder',
    title: repeated ? 'Task still missed' : 'Task due',
    body: repeated
      ? `“${task.title}” is still missed. Complete it or snooze it for 30 minutes.`
      : `“${task.title}” is due. Mark it complete or snooze it for 30 minutes.`,
    readAt: inAppEnabled ? null : now,
    createdAt: now,
  };
}

async function insertReminder(occurrence, task, user, session, { repeated = false, now = new Date() } = {}) {
  const database = getDatabase();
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
  notification.sequence = await reserveNotificationSequence(database, occurrence.userId, session);
  await database.collection('notifications').insertOne(
    notification,
    session ? { session } : {},
  );
  const channels = [];
  if (preferences.systemEnabled) channels.push('system');
  if (preferences.emailEnabled) channels.push('email');
  for (const channel of channels) {
    await database.collection('notificationDeliveries').updateOne(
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
      return insertReminder(updated, task, user, session, { now });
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
    await runItem('expiry', occurrence._id, () => transaction(async (session) => {
      const task = await database.collection('tasks').findOne({
        _id: occurrence.taskId,
        userId: occurrence.userId,
      }, { session });
      const expectedExpiry = task
        ? missedOccurrenceExpiresAt(taskSchedule(task), occurrence.dueAt)
        : now;
      const storedExpiryFilter = occurrence.missedExpiresAt
        ? { missedExpiresAt: occurrence.missedExpiresAt }
        : { missedExpiresAt: null };
      const filter = {
        _id: occurrence._id,
        userId: occurrence.userId,
        status: occurrence.status,
        supersededAt: { $exists: false },
        ...storedExpiryFilter,
      };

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
    }), now);
  }
  expiryRecheckCursor = batch.recheckCursor;
}

export function emailTransport() {
  const secure = process.env.EMAIL_SMTP_SECURE === 'true';
  return nodemailer.createTransport({
    host: process.env.EMAIL_SMTP_HOST,
    port: Number(process.env.EMAIL_SMTP_PORT),
    secure,
    requireTLS: !secure,
    auth: process.env.EMAIL_SMTP_USER
      ? { user: process.env.EMAIL_SMTP_USER, pass: process.env.EMAIL_SMTP_PASSWORD }
      : undefined,
    connectionTimeout: sendTimeoutMs,
    greetingTimeout: sendTimeoutMs,
    socketTimeout: sendTimeoutMs,
  });
}

const connectFailureCodes = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN']);

// True only when nodemailer definitely never handed the message to the SMTP server (DNS or
// connection failure, rejected login). Anything that could have happened after DATA is
// ambiguous and must not be retried, to avoid sending a duplicate email.
export function isUnsentEmailError(error) {
  if (!error || error.response) return false;
  if (error.code === 'EDNS' || error.code === 'EAUTH') return true;
  if (error.code !== 'ECONNECTION' && error.code !== 'ESOCKET') return false;
  if (connectFailureCodes.has(error.originalCode)) return true;
  // A socket reset or close mid-session may have happened after the message body was sent.
  return error.code === 'ECONNECTION'
    && !error.originalCode
    && !/unexpected|closed|reset|ended|timed? ?out/i.test(String(error.message));
}

export async function sendDelivery(delivery, database = getDatabase()) {
  const occurrenceId = delivery.notification?.sourceOccurrenceId
    ?? delivery.notification?.occurrenceId;
  if (occurrenceId) {
    const occurrence = await database.collection('occurrences').findOne({
      _id: occurrenceId,
      userId: delivery.userId,
    });
    const task = occurrence && await database.collection('tasks').findOne({
      _id: occurrence.taskId,
      userId: delivery.userId,
    });
    if (
      !occurrence
      || occurrence.status !== 'missed'
      || occurrence.supersededAt
      || occurrence.snoozedUntil
      || !task
      || task.archived
      || !missedOccurrenceReminderEligible(occurrence, task, new Date())
    ) return false;
  }
  const user = await database.collection('users').findOne({ _id: delivery.userId });
  if (!user) throw new PermanentDeliveryError('Notification recipient no longer exists');
  const preferences = notificationPreferences(user);
  if (!preferences[delivery.channel === 'email' ? 'emailEnabled' : 'systemEnabled']) return false;

  if (delivery.channel === 'email') {
    if (!emailConfigured()) throw new Error('Email SMTP settings are incomplete');
    if (delivery.priorSendStartedAt) {
      // A previous worker started this send and then lost its claim; it may have gone out.
      // Prefer a possibly missed email over a duplicate (missed reminders repeat anyway).
      console.error(`Notification delivery ${delivery._id} was interrupted mid-send; not resending email`);
      return false;
    }
    if (!await markDeliverySendStarted(delivery, database)) return false;
    try {
      await withTimeout(emailTransport().sendMail({
        from: process.env.EMAIL_FROM,
        to: user.email,
        subject: delivery.title,
        text: delivery.body,
      }), sendTimeoutMs, 'Email send');
    } catch (error) {
      // Nothing reached the server: fail normally so the retry path clears sendStartedAt.
      if (isUnsentEmailError(error)) throw error;
      const message = error instanceof Error ? error.message : 'SMTP send failed';
      console.error(
        `Email delivery ${delivery._id} has an uncertain send outcome; not retrying to avoid a duplicate: ${message}`,
      );
      throw new PermanentDeliveryError(
        'Email send outcome is uncertain; delivery was cancelled to prevent a duplicate',
      );
    }
    return;
  }

  if (!pushConfigured()) throw new Error('Browser push VAPID keys are not configured');
  const subscriptions = await database.collection('pushSubscriptions')
    .find({ userId: delivery.userId }).toArray();
  const deliveredSubscriptionIds = delivery.deliveredSubscriptionIds ?? [];
  if (!subscriptions.length && !deliveredSubscriptionIds.length) {
    throw new NoPushSubscriptionError();
  }
  webPush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:admin@example.com',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY,
  );
  const payload = JSON.stringify({
    title: delivery.title,
    body: delivery.body,
    url: '/',
    tag: delivery.notificationId,
  });
  if (!await markDeliverySendStarted(delivery, database)) return false;
  await sendPendingPushSubscriptions({
    subscriptions,
    deliveredSubscriptionIds,
    send: async (subscription) => {
      try {
        await withTimeout(
          webPush.sendNotification(subscription.subscription, payload, { timeout: sendTimeoutMs }),
          sendTimeoutMs + 5_000,
          'Push send',
        );
        return true;
      } catch (error) {
        if (error.statusCode === 404 || error.statusCode === 410) {
          await database.collection('pushSubscriptions').deleteOne({
            _id: subscription._id,
            userId: delivery.userId,
          });
          return false;
        }
        throw error;
      }
    },
    markDelivered: async (subscriptionId) => {
      const result = await database.collection('notificationDeliveries').updateOne(
        deliveryClaimFilter(delivery),
        {
          $addToSet: { deliveredSubscriptionIds: subscriptionId },
          $set: { updatedAt: new Date() },
        },
      );
      if (!result.matchedCount) {
        throw new Error(`Notification delivery ${delivery._id} is no longer being processed`);
      }
    },
  });
}

async function markDeliverySendStarted(delivery, database) {
  // This atomic write is the linearization point between cancellation and dispatch.
  const result = await database.collection('notificationDeliveries').updateOne(
    {
      _id: delivery._id,
      ...(delivery.userId ? { userId: delivery.userId } : {}),
      status: 'sending',
      ...(delivery.claimId ? { claimId: delivery.claimId } : {}),
      sendStartedAt: { $exists: false },
    },
    { $set: { sendStartedAt: new Date(), updatedAt: new Date() } },
  );
  return result.matchedCount > 0;
}

function deliveryClaimFilter(delivery) {
  return {
    _id: delivery._id,
    ...(delivery.userId ? { userId: delivery.userId } : {}),
    status: 'sending',
    ...(delivery.claimId ? { claimId: delivery.claimId } : {}),
  };
}

async function recordDeliveryFailure(claimed, collection, error, missingConfiguration) {
  const message = error instanceof Error ? error.message : 'Notification delivery failed';
  if (!missingConfiguration) {
    console.error(`Notification delivery ${claimed._id} failed: ${message}`);
  }
  const update = buildDeliveryFailureUpdate({
    attempts: claimed.attempts,
    errorMessage: message,
    missingConfiguration,
  });
  await collection.updateOne(
    deliveryClaimFilter(claimed),
    {
      ...update,
      $unset: { ...update.$unset, sendStartedAt: '', priorSendStartedAt: '' },
    },
  );
}

export async function processClaimedDelivery(
  claimed,
  { database, collection, send = sendDelivery },
) {
  let notification;
  try {
    notification = await database.collection('notifications')
      .findOne({ _id: claimed.notificationId, userId: claimed.userId });
  } catch (error) {
    await recordDeliveryFailure(claimed, collection, error, false);
    return;
  }

  if (!notification) {
    console.error(`Notification delivery ${claimed._id} has no linked notification; removing it`);
    await collection.deleteOne(deliveryClaimFilter(claimed));
    return;
  }

  try {
    const delivered = await send({
      ...claimed,
      title: notification.title,
      body: notification.body,
      notification,
    });
    await collection.updateOne(
      deliveryClaimFilter(claimed),
      {
        $set: {
          status: delivered === false ? 'cancelled' : 'sent',
          lastError: null,
          updatedAt: new Date(),
        },
      },
    );
  } catch (error) {
    if (error instanceof PermanentDeliveryError) {
      await collection.updateOne(deliveryClaimFilter(claimed), {
        $set: { status: 'cancelled', lastError: error.message.slice(0, 1000), updatedAt: new Date() },
        $unset: { sendStartedAt: '', priorSendStartedAt: '' },
      });
      return;
    }
    // Missing configuration or a not-yet-registered browser waits without using attempts.
    const missingConfiguration = error instanceof NoPushSubscriptionError
      || (claimed.channel === 'email' ? !emailConfigured() : !pushConfigured());
    await recordDeliveryFailure(claimed, collection, error, missingConfiguration);
  }
}

export async function processDeliveryOutbox({ database = getDatabase(), now = new Date() } = {}) {
  const collection = database.collection('notificationDeliveries');
  const staleSendingBefore = new Date(now.getTime() - 5 * 60_000);
  const configuredChannels = [
    ...(emailConfigured() ? ['email'] : []),
    ...(pushConfigured() ? ['system'] : []),
  ];
  await collection.updateMany(
    {
      status: 'sending',
      attempts: { $gte: maxDeliveryAttempts },
      updatedAt: { $lt: staleSendingBefore },
    },
    {
      $set: {
        status: 'failed',
        lastError: 'Delivery stopped after reaching the maximum number of attempts',
        updatedAt: now,
      },
      $unset: { claimId: '', sendStartedAt: '', priorSendStartedAt: '' },
    },
  );
  const deliveries = await collection.find({
    $or: [
      {
        status: { $in: ['pending', 'failed'] },
        attempts: { $lt: maxDeliveryAttempts },
        retryAfter: { $lte: now },
      },
      {
        status: 'waiting_for_configuration',
        channel: { $in: configuredChannels },
        attempts: { $lt: maxDeliveryAttempts },
        retryAfter: { $lte: now },
      },
      {
        status: 'sending',
        attempts: { $lt: maxDeliveryAttempts },
        updatedAt: { $lt: staleSendingBefore },
      },
    ],
  }).sort({ updatedAt: 1 }).limit(50).toArray();

  for (const delivery of deliveries) {
    if (schedulerStopping) break;
    const stale = delivery.status === 'sending';
    const filter = stale
      ? {
        _id: delivery._id,
        status: 'sending',
        attempts: { $lt: maxDeliveryAttempts },
        updatedAt: { $lt: staleSendingBefore },
      }
      : {
        _id: delivery._id,
        status: { $in: ['pending', 'failed', 'waiting_for_configuration'] },
        attempts: { $lt: maxDeliveryAttempts },
        retryAfter: { $lte: now },
      };
    // Remember that a stale claim had begun sending so the new claim does not blindly resend.
    const priorSendStartedAt = stale ? delivery.sendStartedAt : undefined;
    const claimed = await collection.findOneAndUpdate(
      filter,
      {
        $set: {
          status: 'sending',
          claimId: randomUUID(),
          updatedAt: new Date(),
          ...(priorSendStartedAt ? { priorSendStartedAt } : {}),
        },
        $unset: { sendStartedAt: '', ...(priorSendStartedAt ? {} : { priorSendStartedAt: '' }) },
        $inc: { attempts: 1 },
      },
      { returnDocument: 'after' },
    );
    if (!claimed) continue;

    const heartbeat = setInterval(() => {
      void collection.updateOne(
        deliveryClaimFilter(claimed),
        { $set: { updatedAt: new Date() } },
      ).catch((error) => console.error('Failed to renew notification delivery claim', error));
    }, schedulerLeaseMs / 3);
    heartbeat.unref();
    try {
      await processClaimedDelivery(claimed, { database, collection });
    } catch (error) {
      console.error(`Notification delivery ${claimed._id} processing failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    } finally {
      clearInterval(heartbeat);
    }
  }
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
    return true;
  } finally {
    clearInterval(heartbeat);
    // Committed changes must invalidate caches even if a later phase threw.
    await Promise.allSettled([...changedUserIds].map((userId) => invalidateUserReadCache(userId)));
    changedUserIds.clear();
    await database.collection('schedulerLocks').updateOne(
      { _id: 'reminder-scheduler', owner },
      { $set: { leaseUntil: new Date(0) }, $unset: { owner: '' } },
    );
  }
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
      await runDelivery();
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
