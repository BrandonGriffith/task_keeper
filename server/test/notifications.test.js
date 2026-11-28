import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpError } from '../src/errors.js';
import { isTrustedPushEndpoint, loadNotificationPage, upsertPushSubscription } from '../src/notifications.js';

const subscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/subscription-token',
  keys: { p256dh: 'public-key', auth: 'auth-key' },
};

test('push subscription registration scopes updates to the current account', async () => {
  let update;
  const collection = {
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
    async updateOne() {
      throw Object.assign(new Error('duplicate endpoint'), { code: 11000 });
    },
  };

  await assert.rejects(
    upsertPushSubscription(collection, 'user-2', subscription),
    (error) => error instanceof HttpError && error.statusCode === 409,
  );
});

test('push subscription endpoints must use an allowed secure notification host', () => {
  assert.equal(isTrustedPushEndpoint(subscription.endpoint), true);
  assert.equal(isTrustedPushEndpoint('http://fcm.googleapis.com/fcm/send/token'), false);
  assert.equal(isTrustedPushEndpoint('https://fcm.googleapis.com.attacker.example/token'), false);
  assert.equal(isTrustedPushEndpoint('https://127.0.0.1/token'), false);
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
