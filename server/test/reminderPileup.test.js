import assert from 'node:assert/strict';
import test from 'node:test';
import { insertReminder } from '../src/scheduler.js';

function mockDatabase(events) {
  return {
    collection: (name) => ({
      findOneAndUpdate: async () => (name === 'occurrences' ? { _id: 'o1' } : { notificationSequence: 7 }),
      find: () => ({ toArray: async () => [{ _id: 'old-notification' }] }),
      insertOne: async () => events.push('insert notification'),
      updateOne: async () => events.push(`create delivery`),
      updateMany: async (filter, update) => {
        events.push('cancel');
        assert.equal(name, 'notificationDeliveries');
        assert.equal(filter.userId, 'u1');
        assert.deepEqual(filter.notificationId, { $in: ['old-notification'] });
        assert.deepEqual(filter.sendStartedAt, { $exists: false });
        assert.ok(filter.status.$in.includes('waiting_for_configuration'));
        assert.equal(update.$set.status, 'cancelled');
      },
    }),
  };
}

const occurrence = { _id: 'o1', userId: 'u1', dueAt: new Date('2026-01-01T09:00:00Z') };
const task = { _id: 't1', title: 'Water plants', frequency: 'daily', timezone: 'UTC', dueTime: '09:00' };
const user = { _id: 'u1', notificationPreferences: { emailEnabled: true, systemEnabled: true } };
const now = new Date('2026-01-01T09:30:00Z');

test('a repeat reminder cancels earlier unsent deliveries before queuing its own', async () => {
  const events = [];
  const ok = await insertReminder(occurrence, task, user, {}, { repeated: true, now, database: mockDatabase(events) });
  assert.equal(ok, true);
  assert.deepEqual(events, ['cancel', 'insert notification', 'create delivery', 'create delivery']);
});

test('the first reminder does not cancel anything', async () => {
  const events = [];
  await insertReminder(occurrence, task, user, {}, { now, database: mockDatabase(events) });
  assert.ok(!events.includes('cancel'));
});
