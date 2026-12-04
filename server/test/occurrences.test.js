import assert from 'node:assert/strict';
import test from 'node:test';
import { insertOccurrence, insertScheduleAdjustment } from '../src/occurrences.js';

test('rescheduling can create an active occurrence at a superseded due instant', async () => {
  const dueAt = new Date('2026-11-30T09:00:00.000Z');
  const superseded = {
    _id: 'old-occurrence',
    taskId: 'task',
    userId: 'user',
    dueAt,
    status: 'missed',
    supersededAt: new Date('2026-11-30T10:00:00.000Z'),
    activeSlot: 'old-slot',
  };
  const rows = [superseded];
  const matches = (filter, row) => (
    row.taskId === filter.taskId
    && row.userId === filter.userId
    && row.dueAt.getTime() === filter.dueAt.getTime()
    && filter.status.$in.includes(row.status)
    && (!filter.supersededAt || !Object.hasOwn(row, 'supersededAt'))
  );
  const database = {
    collection(name) {
      assert.equal(name, 'occurrences');
      return {
        async updateOne(filter, update) {
          assert.equal(rows.some((row) => matches(filter, row)), false);
          const occurrence = { ...update.$setOnInsert };
          rows.push(occurrence);
          return { upsertedCount: 1 };
        },
        async findOne(filter) {
          return rows.find((row) => matches(filter, row)) ?? null;
        },
      };
    },
  };

  const result = await insertOccurrence(
    { _id: 'task', userId: 'user', title: 'Updated task', timezone: 'UTC' },
    dueAt,
    false,
    {},
    { database },
  );

  assert.equal(result.created, true);
  assert.notEqual(result.occurrence._id, superseded._id);
  assert.equal(result.occurrence.status, 'pending');
  assert.equal(result.occurrence.activeSlot, 'active');
  assert.equal(rows.length, 2);
});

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
  assert.deepEqual(update[0], {
    occurrenceId: 'occurrence',
    userId: 'user',
    kind: 'schedule_adjustment',
  });
  assert.ok(update[1].$setOnInsert.readAt instanceof Date);
  assert.equal(update[1].$setOnInsert.readAt, update[1].$setOnInsert.createdAt);
  assert.equal(update[1].$setOnInsert.sequence, 1);
});
