import assert from 'node:assert/strict';
import test from 'node:test';
import { insertReminder } from '../src/scheduler.js';
import { reminderDeliveryChannels } from '../src/reminderRules.js';

function mockDatabase(events, { existingNotification = null, title = 'Task still missed' } = {}) {
  return {
    collection: (name) => ({
      findOneAndUpdate: async (filter, update) => {
        if (name === 'occurrences') return { _id: 'o1' };
        if (name === 'notifications') {
          events.push('refresh notification');
          assert.equal(filter.userId, 'u1');
          assert.equal(filter.sourceOccurrenceId, 'o1');
          assert.equal(update.$set.title, title);
          assert.equal(update.$set.readAt, null);
          assert.equal(update.$set.sequence, 7);
          return existingNotification;
        }
        return { notificationSequence: 7 };
      },
      deleteMany: async (filter) => {
        events.push('clear finished deliveries');
        assert.equal(filter.userId, 'u1');
        assert.equal(filter.notificationId, 'old-notification');
      },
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
const transports = { emailAvailable: true, pushAvailable: true };

test('a repeat reminder refreshes the existing notification instead of inserting another', async () => {
  const events = [];
  const database = mockDatabase(events, { existingNotification: { _id: 'old-notification' } });
  const ok = await insertReminder(occurrence, task, user, {}, { repeated: true, now, database, ...transports });
  assert.equal(ok, true);
  assert.deepEqual(events, [
    'cancel', 'refresh notification', 'clear finished deliveries', 'create delivery',
  ]);
});

test('a repeat reminder inserts a notification when none exists yet', async () => {
  const events = [];
  const ok = await insertReminder(occurrence, task, user, {}, { repeated: true, now, database: mockDatabase(events), ...transports });
  assert.equal(ok, true);
  assert.deepEqual(events, ['cancel', 'refresh notification', 'insert notification', 'create delivery']);
});

test('the first reminder does not cancel or look up anything', async () => {
  const events = [];
  await insertReminder(occurrence, task, user, {}, { now, refresh: false, database: mockDatabase(events), ...transports });
  assert.ok(!events.includes('cancel'));
  assert.ok(!events.includes('refresh notification'));
  assert.ok(events.includes('insert notification'));
});

test('a snooze-expiry reminder refreshes the existing notification with the due wording', async () => {
  const events = [];
  const database = mockDatabase(events, { existingNotification: { _id: 'old-notification' }, title: 'Task due' });
  await insertReminder(occurrence, task, user, {}, { now, database, ...transports });
  assert.ok(!events.includes('insert notification'));
  assert.deepEqual(events.slice(0, 3), ['cancel', 'refresh notification', 'clear finished deliveries']);
});

test('repeat reminders create only the system delivery while snooze expiry also emails', async () => {
  const channels = async (options) => {
    const created = [];
    const base = mockDatabase([], { title: options.repeated ? 'Task still missed' : 'Task due' });
    const database = {
      collection: (name) => ({
        ...base.collection(name),
        updateOne: async (filter) => created.push(filter.channel),
      }),
    };
    await insertReminder(occurrence, task, user, {}, { now, database, ...transports, ...options });
    return created;
  };
  assert.deepEqual(await channels({ repeated: true }), ['system']);
  assert.deepEqual(await channels({}), ['system', 'email']);
});

test('channels without a configured transport get no delivery rows', () => {
  const preferences = { systemEnabled: true, emailEnabled: true };
  const both = { emailAvailable: true, pushAvailable: true };
  assert.deepEqual(reminderDeliveryChannels(preferences, both), ['system', 'email']);
  assert.deepEqual(reminderDeliveryChannels(preferences, { ...both, emailAvailable: false }), ['system']);
  assert.deepEqual(reminderDeliveryChannels(preferences, { ...both, pushAvailable: false }), ['email']);
  assert.deepEqual(reminderDeliveryChannels(preferences, { emailAvailable: false, pushAvailable: false }), []);
  assert.deepEqual(reminderDeliveryChannels(preferences, { ...both, repeated: true }), ['system']);
});

test('a push-only repeat leaves the pending or finished email delivery alone', async () => {
  const filters = { cancel: [], clear: [] };
  const base = mockDatabase([], { existingNotification: { _id: 'old-notification' } });
  const database = {
    collection: (name) => ({
      ...base.collection(name),
      updateMany: async (filter) => filters.cancel.push(filter),
      deleteMany: async (filter) => filters.clear.push(filter),
    }),
  };
  await insertReminder(occurrence, task, user, {}, { repeated: true, now, database, ...transports });
  assert.deepEqual(filters.cancel.map((filter) => filter.channel), [{ $in: ['system'] }]);
  assert.deepEqual(filters.clear.map((filter) => filter.channel), [{ $in: ['system'] }]);

  filters.cancel.length = 0;
  filters.clear.length = 0;
  await insertReminder(occurrence, task, user, {}, {
    repeated: true, now, database, emailAvailable: true, pushAvailable: false,
  });
  assert.equal(filters.cancel.length, 0, 'a repeat with no channel to recreate cancels nothing');
  assert.equal(filters.clear.length, 0);

  const snoozeExpiry = mockDatabase([], { existingNotification: { _id: 'old-notification' }, title: 'Task due' });
  const all = { cancel: [], clear: [] };
  await insertReminder(occurrence, task, user, {}, {
    now,
    ...transports,
    database: {
      collection: (name) => ({
        ...snoozeExpiry.collection(name),
        updateMany: async (filter) => all.cancel.push(filter),
        deleteMany: async (filter) => all.clear.push(filter),
      }),
    },
  });
  assert.equal(all.cancel[0].channel, undefined, 'a snooze-expiry reminder replaces every channel');
  assert.equal(all.clear[0].channel, undefined);
});

test('a refresh that finds a delivery mid-send asks for it to be sent again', async () => {
  const writes = [];
  const base = mockDatabase([], { existingNotification: { _id: 'old-notification' }, title: 'Task due' });
  const database = {
    collection: (name) => ({
      ...base.collection(name),
      updateOne: async (filter, update, options) => {
        writes.push({ filter, update, options });
        // The system row is mid-send (it survived the cleanup), the email row is new.
        if (options?.upsert) return filter.channel === 'system' ? { matchedCount: 1 } : { matchedCount: 0, upsertedCount: 1 };
        return { matchedCount: 1 };
      },
    }),
  };
  await insertReminder(occurrence, task, user, {}, { now, database, ...transports });
  const flags = writes.filter(({ update }) => update.$set?.resendRequested);
  assert.equal(flags.length, 1);
  assert.deepEqual(flags[0].filter, {
    notificationId: 'old-notification', channel: 'system', userId: 'u1', status: 'sending',
  });
});
