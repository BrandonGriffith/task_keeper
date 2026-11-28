import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { emailConfigured, pushConfigured } from './config.js';
import { getDatabase, withMongoTransaction } from './db.js';
import { HttpError } from './errors.js';
import { getCachedJsonResponse, invalidateUserReadCache } from './redis.js';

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
    && trustedHost
    && (!endpoint.port || endpoint.port === '443');
}

export async function upsertPushSubscription(collection, userId, subscription, now = new Date()) {
  try {
    await collection.updateOne(
      { endpoint: subscription.endpoint, userId },
      {
        $set: { subscription },
        $setOnInsert: { _id: randomUUID(), userId, createdAt: now },
      },
      { upsert: true },
    );
  } catch (error) {
    if (error.code === 11000) {
      throw new HttpError(409, 'This browser push subscription is already registered to another account');
    }
    throw error;
  }
}

const subscriptionSchema = z.object({
  endpoint: z.string().url().max(2048).refine(isTrustedPushEndpoint, {
    message: 'Push endpoint must be a supported secure browser notification service',
  }),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
});

function toApiPreferences(preferences = {}) {
  return {
    in_app_enabled: preferences.inAppEnabled ?? true,
    system_enabled: preferences.systemEnabled ?? true,
    email_enabled: preferences.emailEnabled ?? true,
  };
}

export async function loadNotificationPage(database, userId, { limit, cursor, unreadOnly }) {
  const user = await database.collection('users').findOne(
    { _id: userId },
    { projection: { 'notificationPreferences.inAppEnabled': 1 } },
  );
  if (!(user?.notificationPreferences?.inAppEnabled ?? true)) {
    return { notifications: [], unread_count: 0, next_cursor: null };
  }
  const collection = database.collection('notifications');
  const filter = { userId, ...(unreadOnly ? { readAt: null } : {}) };
  if (cursor) {
    filter.$or = [
      { createdAt: { $lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, _id: { $lt: cursor.id } },
    ];
  }
  const [rows, unreadCount] = await Promise.all([
    collection.find(filter).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).toArray(),
    collection.countDocuments({ userId, readAt: null }),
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
    })),
    unread_count: unreadCount,
    next_cursor: hasMore ? { created_at: last.createdAt, id: last._id } : null,
  };
}

router.get('/notifications', async (request, response) => {
  const limit = Number(request.query.limit ?? 100);
  const beforeCreatedAt = request.query.before_created_at;
  const beforeId = request.query.before_id;
  const hasCursor = beforeCreatedAt !== undefined || beforeId !== undefined;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new HttpError(400, 'Notification page size must be between 1 and 200');
  }
  if (request.query.unread_only !== undefined && !['true', 'false'].includes(request.query.unread_only)) {
    throw new HttpError(400, 'Notification filter is invalid');
  }
  if (hasCursor && (
    typeof beforeCreatedAt !== 'string'
    || Number.isNaN(new Date(beforeCreatedAt).getTime())
    || typeof beforeId !== 'string'
    || !beforeId
    || beforeId.length > 128
  )) {
    throw new HttpError(400, 'Notification cursor is invalid');
  }
  const cursor = hasCursor ? { createdAt: new Date(beforeCreatedAt), id: beforeId } : null;
  const unreadOnly = request.query.unread_only === 'true';
  const key = `notifications:${limit}:${unreadOnly}:${cursor ? `${cursor.createdAt.toISOString()}:${cursor.id}` : 'first'}`;
  const result = await getCachedJsonResponse(request.user.id, key, () => (
    loadNotificationPage(getDatabase(), request.user.id, { limit, cursor, unreadOnly })
  ));
  return response.json(result);
});

router.delete('/notifications', async (request, response) => {
  const database = getDatabase();
  await withMongoTransaction(async (session) => {
    await database.collection('notificationDeliveries').deleteMany(
      { userId: request.user.id },
      { session },
    );
    await database.collection('notifications').deleteMany(
      { userId: request.user.id },
      { session },
    );
  });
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
