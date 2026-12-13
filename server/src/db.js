import { MongoClient } from 'mongodb';
import { DatabaseUnavailableError } from './errors.js';
import { maxDeliveryAttempts } from './deliveryRetry.js';

let client;
let database;
let connectionPromise;

export function databaseForUri(mongoClient, uri, explicitName) {
  const hasDatabaseInUri = /^mongodb(?:\+srv)?:\/\/[^/?]+\/[^/?]+/i.test(uri);
  const name = explicitName || (hasDatabaseInUri ? undefined : 'task_keeper');
  return mongoClient.db(name);
}

const day = 24 * 60 * 60;

// Extra indexes for lookups by source occurrence / notification, plus retention (TTL) rules.
// Delivery TTLs use equality partial filters (valid on every MongoDB version; $in is not). They
// match terminal states plus pending/waiting deliveries untouched for 30 days; sending and
// still-retrying (failed, attempts left) deliveries are never expired.
export const retentionIndexes = [
  { collection: 'notifications', key: { userId: 1, sourceOccurrenceId: 1 }, options: { name: 'userId_sourceOccurrenceId' } },
  { collection: 'notificationDeliveries', key: { userId: 1, notificationId: 1 }, options: { name: 'userId_notificationId' } },
  {
    collection: 'notificationDeliveries',
    key: { resendRequested: 1 },
    options: { name: 'resendRequested_partial', partialFilterExpression: { resendRequested: true } },
  },
  {
    collection: 'notifications',
    key: { createdAt: 1 },
    options: { name: 'createdAt_ttl_90d', expireAfterSeconds: 90 * day },
  },
  // The email send log backs EMAIL_DAILY_LIMIT (a rolling 24 hours); keep rows a little longer.
  { collection: 'emailSendLog', key: { userId: 1, sentAt: 1 }, options: { name: 'userId_sentAt' } },
  {
    collection: 'emailSendLog',
    key: { sentAt: 1 },
    options: { name: 'sentAt_ttl_25h', expireAfterSeconds: day + 60 * 60 },
  },
  ...[
    ['sent', { status: 'sent' }],
    ['cancelled', { status: 'cancelled' }],
    ['failed_exhausted', { status: 'failed', attempts: { $gte: maxDeliveryAttempts } }],
    // Deliveries nothing has picked up for 30 days (a channel that was never configured, or a
    // backlog from before channels were checked) are dropped; live ones are touched far sooner.
    ['pending', { status: 'pending' }],
    ['waiting_for_configuration', { status: 'waiting_for_configuration' }],
  ].map(([name, partialFilterExpression]) => ({
    collection: 'notificationDeliveries',
    key: { updatedAt: 1 },
    options: { name: `updatedAt_ttl_30d_${name}`, expireAfterSeconds: 30 * day, partialFilterExpression },
  })),
];

export const reminderUniqueIndex = {
  key: { userId: 1, sourceOccurrenceId: 1 },
  options: {
    name: 'userId_sourceOccurrenceId_reminder_unique',
    unique: true,
    partialFilterExpression: { kind: 'reminder' },
  },
};

// Older versions inserted a new reminder on every snooze expiry, so existing data can hold
// several reminders per occurrence. Building the unique index would then fail and block startup.
// Instead of deleting user data at boot, try to build it and, on a duplicate-key failure, log a
// warning and carry on: the scheduler refreshes (never inserts) once a reminder exists, so no new
// duplicates appear, and the index is built on a later start after the old rows expire (90 days).
export async function ensureReminderUniqueIndex(collection, logger = console) {
  try {
    await collection.createIndex(reminderUniqueIndex.key, reminderUniqueIndex.options);
    return true;
  } catch (error) {
    if (error?.code !== 11000) throw error;
    logger.warn('Skipped the unique reminder index because duplicate reminder notifications already exist; it will be created once they expire.');
    return false;
  }
}

export function isLegacyActiveOccurrenceIndex(index) {
  return index.unique
    && index.key.taskId === 1
    && index.key.dueAt === 1
    && index.key.activeSlot !== 1;
}

export function assertTransactionCapable(hello) {
  if (hello?.setName || hello?.msg === 'isdbgrid') return;
  throw new Error(
    'MongoDB must be a replica set (or MongoDB Atlas cluster) because task_keeper uses multi-document transactions; a standalone server is not supported.',
  );
}

export const transactionOptions = {
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
};

export async function connectToDatabase() {
  if (database) return database;
  if (connectionPromise) return connectionPromise;

  connectionPromise = (async () => {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('Missing required environment variable: MONGODB_URI');
    const connectingClient = new MongoClient(uri, {
      maxPoolSize: Number(process.env.DB_POOL_MAX || 10),
      serverSelectionTimeoutMS: Number(process.env.DB_SERVER_SELECTION_TIMEOUT_MS) || 10_000,
    });

    try {
      await connectingClient.connect();
      assertTransactionCapable(await connectingClient.db('admin').command({ hello: 1 }));
      const connectingDatabase = databaseForUri(connectingClient, uri, process.env.MONGODB_DATABASE);
      const occurrences = connectingDatabase.collection('occurrences');
      const hasOccurrences = await connectingDatabase
        .listCollections({ name: 'occurrences' }, { nameOnly: true })
        .hasNext();
      if (hasOccurrences) {
        const indexes = await occurrences.listIndexes().toArray();
        const legacyIndexes = indexes.filter(isLegacyActiveOccurrenceIndex);
        for (const index of legacyIndexes) await occurrences.dropIndex(index.name);
      }

      await Promise.all([
        connectingDatabase.collection('users').createIndex({ email: 1 }, { unique: true }),
        connectingDatabase.collection('tasks').createIndex({ userId: 1, archived: 1, nextDueAt: 1 }),
        connectingDatabase.collection('tasks').createIndex({ archived: 1, nextDueAt: 1 }),
        occurrences.createIndex(
          { taskId: 1, dueAt: 1, activeSlot: 1 },
          {
            unique: true,
            partialFilterExpression: {
              $or: [{ status: 'pending' }, { status: 'missed' }],
            },
          },
        ),
        occurrences.createIndex({ taskId: 1, status: 1, dueAt: 1 }),
        occurrences.createIndex({ userId: 1, dueAt: -1, _id: -1 }),
        occurrences.createIndex({ status: 1, dueAt: 1, initialNotifiedAt: 1 }),
        occurrences.createIndex({ status: 1, missedExpiresAt: 1 }),
        occurrences.createIndex({ status: 1, snoozedUntil: 1 }),
        occurrences.createIndex({ status: 1, lastReminderAt: 1 }),
        connectingDatabase.collection('notifications').createIndex({ userId: 1, createdAt: -1 }),
        connectingDatabase.collection('notifications').createIndex({ userId: 1, createdAt: -1, _id: -1 }),
        connectingDatabase.collection('notifications').createIndex({ userId: 1, readAt: 1, createdAt: -1, _id: -1 }),
        connectingDatabase.collection('notifications').createIndex(
          { userId: 1, sequence: 1 },
          { unique: true, partialFilterExpression: { sequence: { $type: 'number' } } },
        ),
        connectingDatabase.collection('notifications').createIndex(
          { occurrenceId: 1, kind: 1 },
          {
            unique: true,
            partialFilterExpression: { occurrenceId: { $type: 'string' } },
          },
        ),
        ensureReminderUniqueIndex(connectingDatabase.collection('notifications')),
        connectingDatabase.collection('pushSubscriptions').createIndex({ endpoint: 1 }, { unique: true }),
        connectingDatabase.collection('pushSubscriptions').createIndex({ userId: 1 }),
        connectingDatabase.collection('notificationDeliveries').createIndex(
          { notificationId: 1, channel: 1 },
          { unique: true },
        ),
        connectingDatabase.collection('notificationDeliveries').createIndex({
          userId: 1,
          channel: 1,
          status: 1,
          updatedAt: -1,
        }),
        connectingDatabase.collection('notificationDeliveries').createIndex({
          status: 1,
          retryAfter: 1,
          updatedAt: 1,
        }),
        ...retentionIndexes.map(({ collection, key, options }) => (
          connectingDatabase.collection(collection).createIndex(key, options)
        )),
      ]);

      client = connectingClient;
      database = connectingDatabase;
      return database;
    } catch (error) {
      try {
        await connectingClient.close();
      } catch (closeError) {
        console.error('Failed to close MongoDB client after connection failure', closeError);
      }
      throw error;
    }
  })();

  try {
    return await connectionPromise;
  } finally {
    connectionPromise = undefined;
  }
}

export function getDatabase() {
  if (!database) throw new DatabaseUnavailableError();
  return database;
}

export function getMongoClient() {
  if (!client) throw new DatabaseUnavailableError();
  return client;
}

export async function withMongoTransaction(callback) {
  const session = getMongoClient().startSession();
  try {
    return await session.withTransaction(() => callback(session), transactionOptions);
  } finally {
    await session.endSession();
  }
}

export async function closeDatabase() {
  if (client) await client.close();
  client = undefined;
  database = undefined;
}
