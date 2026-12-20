import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { emailConfigured, pushConfigured } from './config.js';
import { getDatabase, withMongoTransaction } from './db.js';
import { HttpError } from './errors.js';
import { getCachedJsonResponse, invalidateUserReadCache } from './redis.js';
import { notificationPreferences } from './reminderRules.js';

const router = Router();
const settingsSchema = z.object({
  inAppEnabled: z.boolean(),
  systemEnabled: z.boolean(),
  emailEnabled: z.boolean(),
});
const directPushHosts = new Set([
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
  'push.services.mozilla.com',
  'web.push.apple.com',
]);

export function isTrustedPushEndpoint(value) {
  let endpoint;
  try {
    endpoint = new URL(value);
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
  const trustedHost = directPushHosts.has(endpoint.hostname)
    || endpoint.hostname.endsWith('.notify.windows.com');
  return endpoint.protocol === 'https:'
    && !endpoint.username
    && !endpoint.password
    && !endpoint.hash
    && trustedHost
    && (!endpoint.port || endpoint.port === '443');
}

// The browser proved possession of the subscription by sending its endpoint and keys, so an
// endpoint registered to another account (for example after signing out and into a different
// account) is reassigned to the caller. Deliveries look subscriptions up by user at send time,
// so the previous owner's unsent deliveries simply stop finding it; nothing needs cancelling.
export async function upsertPushSubscription(collection, userId, subscription, now = new Date()) {
  const alreadyOwned = await collection.findOne(
    { endpoint: subscription.endpoint, userId },
    { projection: { _id: 1 } },
  );
  // Only a subscription new to this account counts toward the cap; refreshing one does not.
  if (!alreadyOwned
    && await collection.countDocuments({ userId }) >= maxPushSubscriptionsPerUser) {
    throw new HttpError(409, `You can register up to ${maxPushSubscriptionsPerUser} browsers for push notifications. Remove one to add another`);
  }
  const write = () => collection.updateOne(
    { endpoint: subscription.endpoint },
    {
      $set: { subscription, userId, updatedAt: now },
      $setOnInsert: { _id: randomUUID(), createdAt: now },
    },
    { upsert: true },
  );
  try {
    await write();
  } catch (error) {
    if (error.code !== 11000) throw error;
    // A concurrent registration of the same endpoint won the insert; the retry updates it.
    await write();
  }
}

const base64UrlKey = /^[A-Za-z0-9_-]+={0,2}$/;
export const maxPushSubscriptionsPerUser = 20;

const subscriptionSchema = z.object({
  endpoint: z.string().url().max(2048).refine(isTrustedPushEndpoint, {
    message: 'Push endpoint must be a supported secure browser notification service',
  }),
  keys: z.object({
    p256dh: z.string().min(1).max(128).regex(base64UrlKey, 'Invalid push key'),
    auth: z.string().min(1).max(64).regex(base64UrlKey, 'Invalid push key'),
  }),
});

function toApiPreferences(preferences) {
  const resolved = notificationPreferences({ notificationPreferences: preferences });
  return {
    in_app_enabled: resolved.inAppEnabled,
    system_enabled: resolved.systemEnabled,
    email_enabled: resolved.emailEnabled,
  };
}

export async function reserveNotificationSequence(database, userId, session) {
  if (!session) throw new Error('Notification sequence allocation requires a transaction');
  const user = await database.collection('users').findOneAndUpdate(
    { _id: userId },
    { $inc: { notificationSequence: 1 } },
    { returnDocument: 'after', session },
  );
  if (!user) throw new Error(`Notification recipient ${userId} no longer exists`);
  return user.notificationSequence;
}

export async function loadNotificationPage(database, userId, { limit, cursor, afterSequence, unreadOnly }) {
  const user = await database.collection('users').findOne(
    { _id: userId },
    { projection: { 'notificationPreferences.inAppEnabled': 1, notificationSequence: 1 } },
  );
  const sequence = user?.notificationSequence ?? 0;
  if (!(user?.notificationPreferences?.inAppEnabled ?? true)) {
    return {
      notifications: [], unread_count: afterSequence === undefined ? 0 : null,
      next_cursor: null, next_sequence: null,
      notification_sequence: sequence,
    };
  }
  const collection = database.collection('notifications');
  const filter = { userId, ...(unreadOnly ? { readAt: null } : {}) };
  if (afterSequence !== undefined) {
    filter.sequence = { $gt: afterSequence, $type: 'number' };
  } else if (cursor) {
    filter.$or = [
      { createdAt: { $lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, _id: { $lt: cursor.id } },
    ];
  }
  const [rows, unreadCount] = await Promise.all([
    collection.find(filter)
      .sort(afterSequence !== undefined ? { sequence: 1 } : { createdAt: -1, _id: -1 })
      .limit(limit + 1).toArray(),
    afterSequence === undefined
      ? collection.countDocuments({ userId, readAt: null })
      : Promise.resolve(null),
  ]);
  const hasMore = rows.length > limit;
  const notifications = rows.slice(0, limit);
  const last = notifications.at(-1);
  return {
    notifications: notifications.map((notification) => ({
      id: notification._id,
      occurrence_id: notification.occurrenceId ?? notification.sourceOccurrenceId ?? null,
      kind: notification.kind,
      title: notification.title,
      body: notification.body,
      read_at: notification.readAt ?? null,
      created_at: notification.createdAt,
      sequence: notification.sequence ?? null,
    })),
    unread_count: unreadCount,
    next_cursor: hasMore && afterSequence === undefined
      ? { created_at: last.createdAt, id: last._id } : null,
    next_sequence: hasMore && afterSequence !== undefined ? last.sequence : null,
    notification_sequence: sequence,
  };
}

export function parseNotificationQuery(query) {
  const limit = Number(query.limit ?? 100);
  const beforeCreatedAt = query.before_created_at;
  const beforeId = query.before_id;
  const afterSequence = query.after_sequence;
  const hasCursor = beforeCreatedAt !== undefined || beforeId !== undefined;
  const hasAfter = afterSequence !== undefined;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new HttpError(400, 'Notification page size must be between 1 and 200');
  }
  if (query.unread_only !== undefined && !['true', 'false'].includes(query.unread_only)) {
    throw new HttpError(400, 'Notification filter is invalid');
  }
  if ((hasCursor && hasAfter) || (hasCursor && (
    typeof beforeCreatedAt !== 'string'
    || Number.isNaN(new Date(beforeCreatedAt).getTime())
    || typeof beforeId !== 'string'
    || !beforeId
    || beforeId.length > 128
  )) || (hasAfter && (
    typeof afterSequence !== 'string'
    || !/^\d+$/.test(afterSequence)
    || !Number.isSafeInteger(Number(afterSequence))
  ))) {
    throw new HttpError(400, 'Notification cursor is invalid');
  }
  return {
    limit,
    cursor: hasCursor ? { createdAt: new Date(beforeCreatedAt), id: beforeId } : null,
    afterSequence: hasAfter ? Number(afterSequence) : undefined,
    unreadOnly: query.unread_only === 'true',
  };
}

router.get('/notifications', async (request, response) => {
  const { limit, cursor, afterSequence, unreadOnly } = parseNotificationQuery(request.query);
  const key = `notifications:${limit}:${unreadOnly}:${afterSequence !== undefined ? `after:${afterSequence}` : cursor ? `${cursor.createdAt.toISOString()}:${cursor.id}` : 'first'}`;
  const result = await getCachedJsonResponse(request.user.id, key, () => (
    loadNotificationPage(getDatabase(), request.user.id, { limit, cursor, afterSequence, unreadOnly })
  ));
  return response.json(result);
});

export const notificationClearBatchSize = 1000;

// Clears one batch of a user's notifications and their deliveries inside its own transaction;
// returns how many notifications it removed.
export async function clearNotificationsBatch(
  database,
  userId,
  session,
  batchSize = notificationClearBatchSize,
) {
  const notifications = database.collection('notifications');
  const batch = await notifications.find(
    { userId },
    { projection: { _id: 1 }, limit: batchSize, session },
  ).toArray();
  if (!batch.length) return 0;
  const notificationIds = batch.map((notification) => notification._id);
  await database.collection('notificationDeliveries').deleteMany(
    { userId, notificationId: { $in: notificationIds } },
    { session },
  );
  await notifications.deleteMany(
    { userId, _id: { $in: notificationIds } },
    { session },
  );
  return batch.length;
}

export async function clearNotifications(
  database,
  userId,
  { transaction = withMongoTransaction, batchSize = notificationClearBatchSize } = {},
) {
  // Every batch deletes the rows it found, so the loop always ends.
  let cleared;
  do {
    cleared = await transaction((session) => (
      clearNotificationsBatch(database, userId, session, batchSize)
    ));
  } while (cleared === batchSize);
}

router.delete('/notifications', async (request, response) => {
  try {
    await clearNotifications(getDatabase(), request.user.id);
  } finally {
    await invalidateUserReadCache(request.user.id);
  }
  return response.status(204).end();
});

// Marks everything up to the newest notification the user has on screen, so a reminder that
// arrives in the meantime stays unread.
export function parseMarkAllRead(body) {
  const { through } = z.object({ through: z.iso.datetime() }).parse(body);
  return new Date(through);
}

export async function markAllNotificationsRead(database, userId, through, now = new Date()) {
  await database.collection('notifications').updateMany(
    { userId, readAt: null, createdAt: { $lte: through } },
    { $set: { readAt: now } },
  );
}

router.patch('/notifications/read', async (request, response) => {
  await markAllNotificationsRead(getDatabase(), request.user.id, parseMarkAllRead(request.body));
  await invalidateUserReadCache(request.user.id);
  return response.status(204).end();
});

router.patch('/notifications/:id/read', async (request, response) => {
  const notifications = getDatabase().collection('notifications');
  const now = new Date();
  let notification = await notifications.findOneAndUpdate(
    { _id: request.params.id, userId: request.user.id, readAt: null },
    { $set: { readAt: now } },
    { returnDocument: 'after' },
  );
  if (!notification) {
    notification = await notifications.findOne({
      _id: request.params.id,
      userId: request.user.id,
    });
  }
  if (!notification) throw new HttpError(404, 'Notification not found');
  await invalidateUserReadCache(request.user.id);
  return response.json({
    notification: { id: request.params.id, read_at: notification.readAt },
  });
});

router.delete('/notifications/:id', async (request, response) => {
  const database = getDatabase();
  await withMongoTransaction(async (session) => {
    const notifications = database.collection('notifications');
    const notification = await notifications.findOne(
      { _id: request.params.id, userId: request.user.id },
      { projection: { _id: 1 }, session },
    );
    if (!notification) throw new HttpError(404, 'Notification not found');
    await database.collection('notificationDeliveries').deleteMany(
      { notificationId: notification._id, userId: request.user.id },
      { session },
    );
    await notifications.deleteOne(
      { _id: notification._id, userId: request.user.id },
      { session },
    );
  });
  await invalidateUserReadCache(request.user.id);
  return response.status(204).end();
});

router.get('/settings/notifications', async (request, response) => {
  const result = await getCachedJsonResponse(request.user.id, 'notification-settings', async () => {
    const user = await getDatabase().collection('users').findOne(
      { _id: request.user.id },
      { projection: { notificationPreferences: 1 } },
    );
    const preferences = toApiPreferences(user?.notificationPreferences);
    return {
      preferences,
      availability: { inApp: true, system: pushConfigured(), email: emailConfigured() },
      publicKey: pushConfigured() ? process.env.VAPID_PUBLIC_KEY : null,
    };
  });
  return response.json(result);
});

router.put('/settings/notifications', async (request, response) => {
  const input = settingsSchema.parse(request.body);
  const preferences = {
    inAppEnabled: input.inAppEnabled,
    systemEnabled: input.systemEnabled,
    emailEnabled: input.emailEnabled,
  };
  const database = getDatabase();
  await withMongoTransaction(async (session) => {
    const result = await database.collection('users').updateOne(
      { _id: request.user.id },
      { $set: { notificationPreferences: preferences } },
      { session },
    );
    if (!result.matchedCount) throw new HttpError(404, 'User not found');
    if (!preferences.inAppEnabled) {
      await database.collection('notifications').updateMany(
        { userId: request.user.id, readAt: null },
        { $set: { readAt: new Date() } },
        { session },
      );
    }
  });
  await invalidateUserReadCache(request.user.id);
  return response.json({ preferences: toApiPreferences(preferences) });
});

router.post('/push-subscriptions', async (request, response) => {
  if (!pushConfigured()) throw new HttpError(503, 'Browser push is not configured on the server');
  const input = subscriptionSchema.parse(request.body);
  await upsertPushSubscription(
    getDatabase().collection('pushSubscriptions'),
    request.user.id,
    input,
  );
  return response.status(201).json({ subscribed: true });
});

router.delete('/push-subscriptions', async (request, response) => {
  const parsed = z.object({ endpoint: z.string().url().max(2048) }).parse(request.body);
  await getDatabase().collection('pushSubscriptions').deleteOne({
    userId: request.user.id,
    endpoint: parsed.endpoint,
  });
  return response.status(204).end();
});

export default router;
