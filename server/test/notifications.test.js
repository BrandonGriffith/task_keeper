import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpError } from '../src/errors.js';
import {
  isTrustedPushEndpoint, loadNotificationPage, maxPushSubscriptionsPerUser, parseNotificationQuery,
  reserveNotificationSequence, upsertPushSubscription,
} from '../src/notifications.js';

const subscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/subscription-token',
  keys: { p256dh: 'public-key', auth: 'auth-key' },
};

test('push subscription registration scopes updates to the current account', async () => {
  let update;
  const collection = {
    async findOne() { return null; },
    async countDocuments() { return 0; },
    async updateOne(...args) {
      update = args;
    },
  };
  const now = new Date('2026-01-01T00:00:00.000Z');

  await upsertPushSubscription(collection, 'user-2', subscription, now);

  assert.deepEqual(update[0], { endpoint: subscription.endpoint, userId: 'user-2' });
  assert.deepEqual(update[1].$set, { subscription });
  assert.deepEqual(update[1].$setOnInsert, {
    _id: update[1].$setOnInsert._id,
    userId: 'user-2',
    createdAt: now,
  });
  assert.equal(typeof update[1].$setOnInsert._id, 'string');
  assert.deepEqual(update[2], { upsert: true });
});

test('push subscription registration reports endpoints owned by another account as a conflict', async () => {
  const collection = {
    async countDocuments() { return 0; },
    async updateOne() {
      throw Object.assign(new Error('duplicate endpoint'), { code: 11000 });
    },
    async findOne(filter) {
      return filter.userId ? null : { userId: 'user-1' };
    },
  };

  await assert.rejects(
    upsertPushSubscription(collection, 'user-2', subscription),
    (error) => error instanceof HttpError && error.statusCode === 409,
  );
});

test('push subscription registration treats a concurrent insert by the same account as success', async () => {
  const collection = {
    async updateOne() {
      throw Object.assign(new Error('duplicate endpoint'), { code: 11000 });
    },
    async countDocuments() { return 0; },
    async findOne(filter) {
      if (filter.userId) return null;
      assert.deepEqual(filter, { endpoint: subscription.endpoint });
      return { userId: 'user-2' };
    },
  };

  await assert.doesNotReject(upsertPushSubscription(collection, 'user-2', subscription));
});

test('push subscription endpoints must use an allowed secure notification host', () => {
  assert.equal(isTrustedPushEndpoint(subscription.endpoint), true);
  assert.equal(isTrustedPushEndpoint('http://fcm.googleapis.com/fcm/send/token'), false);
  assert.equal(isTrustedPushEndpoint('https://fcm.googleapis.com.attacker.example/token'), false);
  assert.equal(isTrustedPushEndpoint('https://127.0.0.1/token'), false);
});

test('push subscription endpoints reject embedded credentials and fragments', () => {
  assert.equal(isTrustedPushEndpoint('https://user:pass@fcm.googleapis.com/fcm/send/token'), false);
  assert.equal(isTrustedPushEndpoint('https://fcm.googleapis.com/fcm/send/token#frag'), false);
});

test('push subscription registration enforces a per-account cap but allows refreshing an existing one', async () => {
  const full = {
    async findOne() { return null; },
    async countDocuments() { return maxPushSubscriptionsPerUser; },
    async updateOne() { throw new Error('must not write past the cap'); },
  };
  await assert.rejects(
    upsertPushSubscription(full, 'user-2', subscription),
    (error) => error instanceof HttpError && error.statusCode === 409,
  );

  let wrote = false;
  const refresh = {
    async findOne() { return { _id: 'existing' }; },
    async countDocuments() { return maxPushSubscriptionsPerUser; },
    async updateOne() { wrote = true; },
  };
  await upsertPushSubscription(refresh, 'user-2', subscription);
  assert.equal(wrote, true);
});

test('notification sequence cursors are validated and cannot be combined with history cursors', () => {
  assert.deepEqual(parseNotificationQuery({ after_sequence: '0', unread_only: 'true' }), {
    limit: 100, cursor: null, afterSequence: 0, unreadOnly: true,
  });
  for (const query of [
    { after_sequence: '-1' },
    { after_sequence: '' },
    { after_sequence: '9007199254740992' },
    { after_sequence: '1', before_created_at: '2026-01-01', before_id: 'a' },
  ]) {
    assert.throws(() => parseNotificationQuery(query), HttpError);
  }
});

test('notification sequence allocation uses the caller transaction', async () => {
  const session = {};
  const calls = [];
  const database = {
    collection: () => ({
      findOneAndUpdate: async (...args) => {
        calls.push(args);
        return { notificationSequence: 12 };
      },
    }),
  };
  assert.equal(await reserveNotificationSequence(database, 'user', session), 12);
  assert.deepEqual(calls[0], [
    { _id: 'user' },
    { $inc: { notificationSequence: 1 } },
    { returnDocument: 'after', session },
  ]);
  await assert.rejects(reserveNotificationSequence(database, 'user'), /requires a transaction/);
});

test('notification pages retain a stable cursor and count unread entries beyond the page', async () => {
  const createdAt = new Date('2026-11-28T12:00:00Z');
  const rows = ['c', 'b', 'a'].map((_id) => ({
    _id, userId: 'user', createdAt, readAt: null, title: _id, kind: 'reminder',
  }));
  let filter;
  const database = {
    collection(name) {
      if (name === 'users') return { findOne: async () => ({}) };
      return {
        find(value) {
          filter = value;
          return {
            sort() { return this; },
            limit(count) { this.count = count; return this; },
            async toArray() {
              return rows.filter((row) => !value.$or || row._id < value.$or[1]._id.$lt)
                .slice(0, this.count);
            },
          };
        },
        countDocuments: async (value) => {
          assert.deepEqual(value, { userId: 'user', readAt: null });
          return 3;
        },
      };
    },
  };
  const first = await loadNotificationPage(database, 'user', { limit: 2, unreadOnly: false });
  assert.deepEqual(first.notifications.map((row) => row.id), ['c', 'b']);
  assert.equal(first.unread_count, 3);
  assert.deepEqual(first.next_cursor, { created_at: createdAt, id: 'b' });
  const second = await loadNotificationPage(database, 'user', {
    limit: 2, cursor: { createdAt, id: 'b' }, unreadOnly: true,
  });
  assert.deepEqual(second.notifications.map((row) => row.id), ['a']);
  assert.equal(second.next_cursor, null);
  assert.deepEqual(filter, {
    userId: 'user',
    readAt: null,
    $or: [{ createdAt: { $lt: createdAt } }, { createdAt, _id: { $lt: 'b' } }],
  });
});

test('incremental unread notifications use sequence order and avoid recounting old unread rows', async () => {
  const createdAt = new Date('2026-11-28T12:00:00Z');
  let filter;
  let sort;
  const rows = ['b', 'c', 'd'].map((_id, index) => ({
    _id, userId: 'user', createdAt, readAt: null, title: _id, kind: 'reminder', sequence: index + 2,
  }));
  const database = {
    collection(name) {
      if (name === 'users') return { findOne: async () => ({ notificationSequence: 4 }) };
      return {
        find(value) {
          filter = value;
          return {
            sort(value) { sort = value; return this; },
            limit(count) { this.count = count; return this; },
            async toArray() { return rows.slice(0, this.count); },
          };
        },
        countDocuments: async () => assert.fail('incremental polling must not recount unread rows'),
      };
    },
  };
  const result = await loadNotificationPage(database, 'user', {
    limit: 2, afterSequence: 1, unreadOnly: true,
  });
  assert.deepEqual(filter, {
    userId: 'user',
    readAt: null,
    sequence: { $gt: 1, $type: 'number' },
  });
  assert.deepEqual(sort, { sequence: 1 });
  assert.deepEqual(result.notifications.map((row) => row.id), ['b', 'c']);
  assert.equal(result.next_sequence, 3);
  assert.equal(result.notification_sequence, 4);
});

test('disabled in-app notifications preserve the sequence and pagination response shapes', async () => {
  const database = {
    collection(name) {
      assert.equal(name, 'users');
      return {
        findOne: async () => ({
          notificationPreferences: { inAppEnabled: false },
          notificationSequence: 4,
        }),
      };
    },
  };
  const normal = await loadNotificationPage(database, 'user', { limit: 100 });
  const incremental = await loadNotificationPage(database, 'user', {
    limit: 100, afterSequence: 2, unreadOnly: true,
  });
  assert.deepEqual(normal, {
    notifications: [], unread_count: 0, next_cursor: null, next_sequence: null,
    notification_sequence: 4,
  });
  assert.deepEqual(incremental, {
    notifications: [], unread_count: null, next_cursor: null, next_sequence: null,
    notification_sequence: 4,
  });
});
