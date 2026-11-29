import assert from 'node:assert/strict';
import test from 'node:test';
import { insertScheduleAdjustment } from '../src/occurrences.js';

test('schedule adjustments created while in-app reminders are disabled are already read', async () => {
  let update;
  const database = {
    collection(name) {
      if (name === 'users') {
        return {
          findOne: async () => ({ notificationPreferences: { inAppEnabled: false } }),
          findOneAndUpdate: async () => ({ notificationSequence: 1 }),
        };
      }
      return { updateOne: async (...args) => { update = args; } };
    },
  };
  await insertScheduleAdjustment(
    { userId: 'user', timezone: 'UTC', title: 'Task' },
    { _id: 'occurrence', dateAdjusted: true, dueAt: new Date('2026-02-28T09:00:00Z') },
    true,
    {},
    { database },
  );
  assert.ok(update[1].$setOnInsert.readAt instanceof Date);
  assert.equal(update[1].$setOnInsert.readAt, update[1].$setOnInsert.createdAt);
  assert.equal(update[1].$setOnInsert.sequence, 1);
});
