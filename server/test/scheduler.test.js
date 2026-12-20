import assert from 'node:assert/strict';
import test from 'node:test';
import nodemailer from 'nodemailer';
import { missedOccurrenceExpiresAt } from '../src/recurrence.js';
import { PermanentDeliveryError } from '../src/deliveryRetry.js';
import { cancelOccurrenceNotificationDeliveries } from '../src/tasks.js';
import {
  emailTransport,
  processClaimedDelivery,
  processDeliveryOutbox,
  sendDelivery,
} from '../src/delivery.js';
import {
  advanceExpiredTask,
  buildReminderNotification,
  createUpcomingOccurrences,
  ensureNextOpenOccurrence,
  expireMissedOccurrences,
  isSchedulerHealthy,
  loadReminderCandidates,
  loadOccurrencesForExpiry,
  startScheduler,
  stopScheduler,
} from '../src/scheduler.js';
import {
  missedOccurrenceReminderEligible,
  notificationPreferences,
  taskSchedule,
} from '../src/reminderRules.js';

const task = {
  frequency: 'daily',
  timezone: 'America/New_York',
  dueTime: '11:59',
};

test('partial notification preferences default in-app and system on, email off', () => {
  assert.deepEqual(notificationPreferences({
    notificationPreferences: { inAppEnabled: false },
  }), {
    inAppEnabled: false,
    systemEnabled: true,
    emailEnabled: false,
  });
});

test('reminders created while in-app notifications are disabled are already read', () => {
  const now = new Date('2026-11-12T05:00:00.000Z');
  const occurrence = { _id: 'occurrence-1', userId: 'user-1', dueAt: new Date('2026-11-12T14:00:00.000Z') };
  const notification = buildReminderNotification(
    occurrence,
    { title: 'Water plants', timezone: 'UTC' },
    { now, inAppEnabled: false },
  );

  assert.equal(notification.readAt, now);
  assert.equal(notification.createdAt, now);
});

test('reminders remain unread when in-app notifications are enabled', () => {
  const notification = buildReminderNotification(
    { _id: 'occurrence-1', userId: 'user-1', dueAt: new Date('2026-11-12T14:00:00.000Z') },
    { title: 'Water plants', timezone: 'UTC' },
    { now: new Date('2026-11-12T05:00:00.000Z') },
  );

  assert.equal(notification.readAt, null);
});

test('SMTP transport requires STARTTLS unless implicit TLS is configured', () => {
  const originalCreateTransport = nodemailer.createTransport;
  const originalSecure = process.env.EMAIL_SMTP_SECURE;
  const options = [];
  nodemailer.createTransport = (transportOptions) => {
    options.push(transportOptions);
    return transportOptions;
  };

  try {
    delete process.env.EMAIL_SMTP_SECURE;
    emailTransport();
    assert.equal(options.at(-1).secure, false);
    assert.equal(options.at(-1).requireTLS, true);

    process.env.EMAIL_SMTP_SECURE = 'true';
    emailTransport();
    assert.equal(options.at(-1).secure, true);
    assert.equal(options.at(-1).requireTLS, false);
  } finally {
    nodemailer.createTransport = originalCreateTransport;
    if (originalSecure === undefined) delete process.env.EMAIL_SMTP_SECURE;
    else process.env.EMAIL_SMTP_SECURE = originalSecure;
  }
});

test('missed occurrences cannot receive reminders after their local due day expires', () => {
  const dueAt = new Date('2026-11-11T16:59:00.000Z');

  assert.equal(
    missedOccurrenceReminderEligible({
      status: 'missed',
      dueAt,
      missedExpiresAt: new Date('2026-11-12T05:00:00.000Z'),
    }, task, new Date('2026-11-12T05:00:00.000Z')),
    false,
  );
});

test('missed occurrence remains eligible before expiry even if a repeated reminder is due', () => {
  const dueAt = new Date('2026-11-11T16:59:00.000Z');

  assert.equal(
    missedOccurrenceReminderEligible({
      status: 'missed',
      dueAt,
      missedExpiresAt: new Date('2026-11-12T05:00:00.000Z'),
    }, task, new Date('2026-11-12T04:59:59.000Z')),
    true,
  );
});

test('stale stored expiry is ignored in favor of the schedule calculation', () => {
  const dueAt = new Date('2026-11-11T16:59:00.000Z');

  assert.equal(
    missedOccurrenceReminderEligible({
      status: 'missed',
      dueAt,
      missedExpiresAt: new Date('2026-11-12T00:00:00.000Z'),
    }, task, new Date('2026-11-12T03:44:00.000Z')),
    true,
  );
});

test('a pending snoozed occurrence is not marked missed after its due day expires', () => {
  const dueAt = new Date('2026-11-11T16:59:00.000Z');

  assert.equal(
    missedOccurrenceReminderEligible({
      status: 'pending',
      dueAt,
      snoozedUntil: new Date('2026-11-12T05:00:00.000Z'),
    }, task, new Date('2026-11-12T05:00:00.000Z')),
    false,
  );
});

test('expiry batches prioritize rows already past their stored expiry', async () => {
  const now = new Date('2026-11-12T05:00:00.000Z');
  const expired = [{ _id: 'expired' }];
  const needingRecheck = [{ _id: 'still-active' }];
  const queries = [];
  const occurrences = {
    find(filter) {
      const query = { filter };
      queries.push(query);
      return {
        sort(sort) {
          query.sort = sort;
          return this;
        },
        limit(limit) {
          query.limit = limit;
          return this;
        },
        async toArray() {
          return queries.length === 1 ? expired : needingRecheck;
        },
      };
    },
  };

  const result = await loadOccurrencesForExpiry(occurrences, now);

  assert.deepEqual(result.occurrences, [...expired, ...needingRecheck]);
  assert.deepEqual(queries[0].filter.missedExpiresAt, { $lte: now });
  assert.deepEqual(queries[1].filter.$or, [
    { missedExpiresAt: null },
    { missedExpiresAt: { $gt: now } },
  ]);
  assert.equal(queries[1].limit, 99);
});

test('expiry rechecks advance past a full batch of active occurrences', async () => {
  const now = new Date('2026-11-12T05:00:00.000Z');
  const dueAt = new Date('2026-11-11T12:00:00.000Z');
  const active = Array.from({ length: 100 }, (_, index) => ({
    _id: String(index).padStart(3, '0'), dueAt,
  }));
  const stale = { _id: 'stale', dueAt: new Date('2026-11-11T13:00:00.000Z') };
  const occurrences = {
    find(filter) {
      return {
        sort() { return this; },
        limit(count) { this.count = count; return this; },
        async toArray() {
          if (filter.missedExpiresAt) return [];
          return (filter.$and ? [stale] : [...active, stale]).slice(0, this.count);
        },
      };
    },
  };
  const first = await loadOccurrencesForExpiry(occurrences, now);
  const second = await loadOccurrencesForExpiry(occurrences, now, first.recheckCursor);

  assert.equal(first.occurrences.length, 100);
  assert.deepEqual(second.occurrences, [stale]);
  assert.equal(second.recheckCursor, null);
});

test('archived tasks are filtered before reminder batch limits', async () => {
  let pipeline;
  const occurrences = {
    aggregate(stages) {
      pipeline = stages;
      return { toArray: async () => [{ _id: 'active' }] };
    },
  };
  assert.deepEqual(await loadReminderCandidates(occurrences, { status: 'pending' }, { dueAt: 1 }), [
    { _id: 'active' },
  ]);
  const activeFilter = pipeline.findIndex((stage) => stage.$match?.['activeTask.0']);
  const limit = pipeline.findIndex((stage) => stage.$limit);
  assert.ok(activeFilter >= 0 && activeFilter < limit);
  assert.equal(pipeline.find((stage) => stage.$lookup).$lookup.pipeline[0].$match.archived, false);
});

test('ensuring the next occurrence scopes its task lookup and update to the owner', async () => {
  const task = {
    _id: 'task-1',
    userId: 'user-1',
    archived: false,
    frequency: 'daily',
    dueTime: '09:00',
    timezone: 'UTC',
    nextDueAt: new Date(Date.now() + 24 * 60 * 60_000),
  };
  const session = {};
  const occurrenceQueries = [];
  const taskUpdates = [];
  const database = {
    collection(name) {
      if (name === 'occurrences') {
        return {
          findOne: async (...args) => {
            occurrenceQueries.push(args);
            return null;
          },
        };
      }
      assert.equal(name, 'tasks');
      return { updateOne: async (...args) => taskUpdates.push(args) };
    },
  };

  await ensureNextOpenOccurrence(task, session, {
    database,
    insert: async () => ({ occurrence: {}, created: false }),
  });

  assert.equal(occurrenceQueries[0][0].userId, task.userId);
  assert.deepEqual(occurrenceQueries[0][0].supersededAt, { $exists: false });
  assert.deepEqual(taskUpdates[0][0], {
    _id: task._id,
    userId: task.userId,
    archived: false,
  });
  assert.equal(taskUpdates[0][2].session, session);
});

test('one-time tasks do not receive another occurrence after expiry', async () => {
  const now = new Date('2026-11-29T12:00:00Z');
  let taskUpdate;
  let inserted = false;
  const database = {
    collection(name) {
      assert.equal(name, 'tasks');
      return {
        updateOne: async (...args) => { taskUpdate = args; },
      };
    },
  };

  await advanceExpiredTask(
    database,
    { _id: 'task-1', userId: 'user-1', frequency: 'once' },
    { dueAt: new Date('2026-11-28T09:00:00Z') },
    now,
    {},
    { insert: async () => { inserted = true; } },
  );

  assert.deepEqual(taskUpdate[0], { _id: 'task-1', userId: 'user-1', archived: false });
  assert.equal(taskUpdate[1].$set.nextDueAt, null);
  assert.equal(inserted, false);
});

test('ensuring a one-time task never generates a following occurrence', async () => {
  await ensureNextOpenOccurrence(
    { _id: 'task-1', userId: 'user-1', frequency: 'once' },
    {},
    { database: { collection: () => assert.fail('One-time tasks have no next occurrence') } },
  );
});

test('upcoming recurrence fills the seven-day horizon when a future occurrence already exists', async () => {
  const now = new Date('2030-01-02T10:00:00.000Z');
  const task = {
    _id: 'task-1',
    userId: 'user-1',
    archived: false,
    frequency: 'daily',
    dueTime: '09:00',
    timezone: 'UTC',
    nextDueAt: new Date('2030-01-04T09:00:00.000Z'),
  };
  const inserted = [];
  const taskUpdates = [];
  const session = {};
  const tasks = {
    find: () => ({
      sort() { return this; },
      limit() { return this; },
      toArray: async () => [task],
    }),
    findOne: async () => task,
    updateOne: async (...args) => taskUpdates.push(args),
  };
  const occurrences = {
    findOne: async () => ({
      _id: 'existing-future',
      dueAt: new Date('2030-01-03T09:00:00.000Z'),
    }),
  };
  const database = {
    collection(name) {
      if (name === 'tasks') return tasks;
      assert.equal(name, 'occurrences');
      return occurrences;
    },
  };
  const changedUserIds = new Set();

  await createUpcomingOccurrences(changedUserIds, {
    database,
    now,
    transaction: (callback) => callback(session),
    insert: async (_task, dueAt) => {
      inserted.push(dueAt);
      return { occurrence: {}, created: true };
    },
    insertAdjustment: async () => {},
  });

  assert.deepEqual(
    inserted.map((dueAt) => dueAt.toISOString()),
    [
      '2030-01-04T09:00:00.000Z',
      '2030-01-05T09:00:00.000Z',
      '2030-01-06T09:00:00.000Z',
      '2030-01-07T09:00:00.000Z',
      '2030-01-08T09:00:00.000Z',
      '2030-01-09T09:00:00.000Z',
    ],
  );
  assert.equal(taskUpdates[0][1].$set.nextDueAt.toISOString(), '2030-01-10T09:00:00.000Z');
  assert.deepEqual([...changedUserIds], ['user-1']);
});

test('expiry does not invent missed history for pending archived occurrences', async () => {
  await stopScheduler();
  const now = new Date('2026-11-29T12:00:00Z');
  const updates = [];
  const rows = ['pending', 'missed'].map((status) => ({
    _id: status, taskId: 'task', userId: 'user', status,
    dueAt: new Date('2026-11-28T09:00:00Z'),
    ...(status === 'missed' ? { missedAt: new Date('2026-11-28T09:01:00Z') } : {}),
  }));
  const database = {
    collection(name) {
      if (name === 'tasks') return { findOne: async () => ({
        _id: 'task', userId: 'user', archived: true,
        frequency: 'daily', dueTime: '09:00', timezone: 'UTC',
      }) };
      return {
        find(filter) {
          return {
            sort() { return this; },
            limit() { return this; },
            toArray: async () => filter.missedExpiresAt ? [] : rows,
          };
        },
        updateOne: async (filter, update) => {
          updates.push({ filter, update });
          return { modifiedCount: 1 };
        },
      };
    },
  };
  try {
    await expireMissedOccurrences(new Set(), {
      database, now, transaction: async (callback) => callback({}),
    });
    assert.equal(updates[0].update.$set.status, undefined);
    assert.equal(updates[0].update.$set.missedAt, undefined);
    assert.equal(updates[0].update.$set.supersededAt, now);
    assert.equal(updates[1].update.$set.status, 'missed');
    assert.equal(updates[1].update.$set.missedAt, rows[1].missedAt);
  } finally {
    await stopScheduler();
  }
});

test('expiry does not recreate a completed or previously generated next occurrence', async () => {
  const dueAt = new Date('2026-11-11T09:00:00.000Z');
  const nextDueAt = new Date('2026-11-12T09:00:00.000Z');
  const afterNext = new Date('2026-11-13T09:00:00.000Z');
  const schedule = {
    _id: 'task-1', userId: 'user-1', frequency: 'daily', timezone: 'UTC', dueTime: '09:00',
  };
  const session = { id: 'transaction' };
  const calls = [];
  let completed = null;
  const database = {
    collection(name) {
      if (name === 'occurrences') {
        return { findOne: async (filter, options) => {
          calls.push(['find', filter, options]);
          return completed;
        } };
      }
      return { updateOne: async (...args) => calls.push(['update', ...args]) };
    },
  };
  const options = {
    insert: async (_task, date) => {
      calls.push(['insert', date]);
      return { occurrence: { _id: 'new' }, created: true };
    },
    insertAdjustment: async () => calls.push(['adjustment']),
  };
  const now = new Date('2026-11-14T00:00:00.000Z');

  await advanceExpiredTask(database, { ...schedule, nextDueAt: afterNext }, { dueAt }, now, session, options);
  assert.deepEqual(calls, [], 'a generated slot must not be recreated even if its history was deleted');

  completed = { _id: 'completed-next' };
  await advanceExpiredTask(database, { ...schedule, nextDueAt }, { dueAt }, now, session, options);
  assert.equal(calls.some(([kind]) => kind === 'insert'), false);
  assert.deepEqual(calls[0][1], {
    taskId: 'task-1', userId: 'user-1', dueAt: nextDueAt, status: 'completed',
  });
  assert.equal(calls[1][2].$max.nextDueAt.toISOString(), afterNext.toISOString());

  calls.length = 0;
  completed = null;
  await advanceExpiredTask(database, { ...schedule, nextDueAt }, { dueAt }, now, session, options);
  assert.equal(calls.filter(([kind]) => kind === 'insert').length, 1);
  assert.equal(calls.find(([kind]) => kind === 'insert')[1].toISOString(), nextDueAt.toISOString());
  assert.equal(calls.find(([kind]) => kind === 'update')[2].$max.nextDueAt.toISOString(), afterNext.toISOString());
});

test('a failing expiry item is logged and skipped while the recheck cursor still advances', async () => {
  await stopScheduler();
  const now = new Date('2026-12-01T11:00:00.000Z');
  const validExpiry = new Date('2026-12-01T12:00:00.000Z');
  const futureExpiry = new Date('2026-12-02T00:00:00.000Z');
  const rows = Array.from({ length: 100 }, (_, index) => ({
    _id: String(index).padStart(3, '0'),
    taskId: index === 1 ? 'expired-task' : 'active-task',
    userId: 'user-1',
    status: 'missed',
    dueAt: new Date(index === 0 ? '2026-12-01T00:00:00.000Z' : '2026-12-01T02:00:00.000Z'),
    missedExpiresAt: index === 1 ? futureExpiry : validExpiry,
  }));
  const recheckFilters = [];
  let fail = true;
  const occurrences = {
    find(filter) {
      return {
        sort() { return this; },
        limit() { return this; },
        async toArray() {
          if (filter.missedExpiresAt) return [];
          recheckFilters.push(filter);
          return filter.$and ? [] : rows;
        },
      };
    },
    async updateOne(filter) {
      if (filter._id === '001' && fail) {
        fail = false;
        throw new Error('transaction failed');
      }
      return { modifiedCount: 1 };
    },
  };
  const database = {
    collection(name) {
      if (name === 'occurrences') return occurrences;
      return {
        findOne: async ({ _id }) => ({
          _id,
          userId: 'user-1',
          archived: true,
          frequency: 'daily',
          dueTime: '09:00',
          timezone: _id === 'expired-task' ? 'Pacific/Kiritimati' : 'Etc/GMT+12',
        }),
      };
    },
  };
  const options = { database, now, transaction: async (callback) => callback({}) };
  try {
    const logged = [];
    const originalConsoleError = console.error;
    console.error = (message) => logged.push(String(message));
    const changed = new Set();
    try {
      await expireMissedOccurrences(changed, options);
    } finally {
      console.error = originalConsoleError;
    }
    assert.match(logged[0], /expiry 001 failed: transaction failed/);
    await expireMissedOccurrences(new Set(), options);
    assert.equal(recheckFilters.length, 2);
    assert.ok(recheckFilters[1].$and, 'cursor advanced past the full batch');
    assert.deepEqual(recheckFilters[1]._id, { $nin: ['001'] }, 'the failed item is backed off');
  } finally {
    await stopScheduler();
  }
});

test('a claimed delivery is removed when its notification no longer exists', async () => {
  const deletes = [];
  const lookups = [];
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await processClaimedDelivery({
      _id: 'delivery-1',
      notificationId: 'notification-1',
      userId: 'user-1',
      status: 'sending',
      attempts: 1,
      channel: 'email',
    }, {
      database: {
        collection: () => ({
          findOne: async (...args) => {
            lookups.push(args);
            return null;
          },
        }),
      },
      collection: {
        deleteOne: async (...args) => deletes.push(args),
        updateOne: async () => assert.fail('orphaned delivery must not be retried'),
      },
    });
  } finally {
    console.error = originalConsoleError;
  }

  assert.deepEqual(lookups, [[{ _id: 'notification-1', userId: 'user-1' }]]);
  assert.deepEqual(deletes, [[{ _id: 'delivery-1', userId: 'user-1', status: 'sending' }]]);
});

test('notification lookup failures schedule a delivery retry', async () => {
  const updates = [];
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await processClaimedDelivery({
      _id: 'delivery-1',
      notificationId: 'notification-1',
      status: 'sending',
      attempts: 1,
      channel: 'email',
    }, {
      database: {
        collection: () => ({
          findOne: async () => {
            throw new Error('Temporary database failure');
          },
        }),
      },
      collection: {
        updateOne: async (...args) => updates.push(args),
      },
    });
  } finally {
    console.error = originalConsoleError;
  }

  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0][0], { _id: 'delivery-1', status: 'sending' });
  assert.equal(updates[0][1].$set.status, 'failed');
  assert.equal(updates[0][1].$set.lastError, 'Temporary database failure');
});

test('a delivery skipped as stale is marked cancelled instead of sent', async () => {
  const updates = [];
  await processClaimedDelivery({
    _id: 'delivery-1',
    notificationId: 'notification-1',
    status: 'sending',
    attempts: 1,
    channel: 'email',
  }, {
    database: {
      collection: () => ({
        findOne: async () => ({ _id: 'notification-1', title: 'Reminder', body: 'Task due' }),
      }),
    },
    collection: {
      updateOne: async (...args) => updates.push(args),
    },
    send: async () => false,
  });

  assert.equal(updates[0][1].$set.status, 'cancelled');
});

test('a delivery disabled by the user preference is marked cancelled', async () => {
  const updates = [];
  const database = {
    collection(name) {
      if (name === 'notifications') {
        return {
          findOne: async () => ({ _id: 'notification-1', title: 'Reminder', body: 'Task due' }),
        };
      }
      if (name === 'users') {
        return {
          findOne: async () => ({ notificationPreferences: { emailEnabled: false } }),
        };
      }
      assert.fail(`Unexpected collection: ${name}`);
    },
  };

  await processClaimedDelivery({
    _id: 'delivery-1',
    notificationId: 'notification-1',
    userId: 'user-1',
    status: 'sending',
    attempts: 1,
    channel: 'email',
  }, {
    database,
    collection: { updateOne: async (...args) => updates.push(args) },
    send: (delivery) => sendDelivery(delivery, database),
  });

  assert.equal(updates[0][1].$set.status, 'cancelled');
});

test('a delivery cancelled after eligibility is checked does not reach the email provider', async () => {
  const occurrence = {
    _id: 'occurrence-1',
    taskId: 'task-1',
    userId: 'user-1',
    status: 'missed',
    dueAt: new Date(),
  };
  const delivery = {
    _id: 'delivery-1',
    notificationId: 'notification-1',
    userId: 'user-1',
    claimId: 'claim-1',
    status: 'sending',
    channel: 'email',
  };
  const notification = {
    _id: 'notification-1',
    sourceOccurrenceId: occurrence._id,
    title: 'Reminder',
    body: 'Task due',
  };
  let providerCalls = 0;
  const oldCreateTransport = nodemailer.createTransport;
  const emailEnv = [
    'EMAIL_SMTP_HOST',
    'EMAIL_SMTP_PORT',
    'EMAIL_SMTP_SECURE',
    'EMAIL_SMTP_USER',
    'EMAIL_SMTP_PASSWORD',
    'EMAIL_FROM',
  ];
  const previousEnv = Object.fromEntries(emailEnv.map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries({
    EMAIL_SMTP_HOST: 'smtp.example.test',
    EMAIL_SMTP_PORT: '25',
    EMAIL_SMTP_USER: '',
    EMAIL_SMTP_PASSWORD: '',
    EMAIL_FROM: 'tasks@example.test',
  })) process.env[name] = value;
  nodemailer.createTransport = () => ({
    sendMail: async () => { providerCalls += 1; },
  });
  const database = {
    collection(name) {
      if (name === 'occurrences') return { findOne: async () => occurrence };
      if (name === 'tasks') {
        return {
          findOne: async () => ({
            _id: 'task-1',
            frequency: 'daily',
            timezone: 'UTC',
            dueTime: '09:00',
          }),
        };
      }
      if (name === 'users') {
        return {
          findOne: async () => {
            occurrence.supersededAt = new Date();
            await cancelOccurrenceNotificationDeliveries(
              database,
              'user-1',
              [occurrence._id],
            );
            return { _id: 'user-1' };
          },
        };
      }
      if (name === 'notifications') {
        return {
          find: (filter) => ({
            toArray: async () => (
              filter.$or.some((clause) => (
                clause.occurrenceId?.$in.includes(occurrence._id)
                || clause.sourceOccurrenceId?.$in.includes(occurrence._id)
              )) ? [notification] : []
            ),
          }),
        };
      }
      if (name === 'notificationDeliveries') {
        return {
          updateMany: async (filter, update) => {
            assert.deepEqual(filter.sendStartedAt, { $exists: false });
            if (delivery.status === 'sending' && !delivery.sendStartedAt) {
              delivery.status = update.$set.status;
            }
            return { matchedCount: 1 };
          },
          countDocuments: async () => 0,
          updateOne: async (filter, update) => {
            assert.deepEqual(filter, {
              _id: delivery._id,
              userId: delivery.userId,
              status: 'sending',
              claimId: delivery.claimId,
              sendStartedAt: { $exists: false },
            });
            if (delivery.status !== filter.status) return { matchedCount: 0 };
            Object.assign(delivery, update.$set);
            return { matchedCount: 1 };
          },
        };
      }
      assert.fail(`Unexpected collection: ${name}`);
    },
  };

  try {
    const sent = await sendDelivery({ ...delivery, notification }, database);
    assert.equal(sent, false);
    assert.equal(providerCalls, 0);
    assert.equal(delivery.sendStartedAt, undefined);
  } finally {
    nodemailer.createTransport = oldCreateTransport;
    for (const name of emailEnv) {
      if (previousEnv[name] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[name];
    }
  }
});

test('an uncertain SMTP send failure is cancelled instead of retried', async () => {
  const oldCreateTransport = nodemailer.createTransport;
  const originalError = console.error;
  const emailEnv = [
    'EMAIL_SMTP_HOST',
    'EMAIL_SMTP_PORT',
    'EMAIL_SMTP_SECURE',
    'EMAIL_SMTP_USER',
    'EMAIL_SMTP_PASSWORD',
    'EMAIL_FROM',
  ];
  const previousEnv = Object.fromEntries(emailEnv.map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries({
    EMAIL_SMTP_HOST: 'smtp.example.test',
    EMAIL_SMTP_PORT: '587',
    EMAIL_SMTP_USER: '',
    EMAIL_SMTP_PASSWORD: '',
    EMAIL_FROM: 'tasks@example.test',
  })) process.env[name] = value;

  let sendAttempts = 0;
  const deliveryUpdates = [];
  const sendLog = [];
  nodemailer.createTransport = () => ({
    sendMail: async () => {
      sendAttempts += 1;
      throw new Error('SMTP response timed out after remote acceptance');
    },
  });
  console.error = () => {};

  const database = {
    collection(name) {
      if (name === 'notifications') {
        return {
          findOne: async () => ({
            _id: 'notification-1',
            title: 'Reminder',
            body: 'Task due',
          }),
        };
      }
      if (name === 'users') {
        return {
          findOne: async () => ({ _id: 'user-1', email: 'user@example.test', notificationPreferences: { emailEnabled: true } }),
          updateOne: async () => ({ matchedCount: 1 }),
        };
      }
      if (name === 'notificationDeliveries') {
        return {
          updateOne: async () => ({ matchedCount: 1 }),
        };
      }
      if (name === 'emailSendLog') {
        return {
          countDocuments: async () => 0,
          insertOne: async (row) => sendLog.push(row),
          deleteOne: async () => assert.fail('an uncertain send must stay counted'),
        };
      }
      assert.fail(`Unexpected collection: ${name}`);
    },
  };
  const claimed = {
    _id: 'delivery-1',
    notificationId: 'notification-1',
    userId: 'user-1',
    claimId: 'claim-1',
    status: 'sending',
    attempts: 1,
    channel: 'email',
  };

  try {
    await processClaimedDelivery(claimed, {
      database,
      collection: {
        updateOne: async (...args) => deliveryUpdates.push(args),
      },
      send: (delivery) => sendDelivery(delivery, database, { transaction: (callback) => callback({}) }),
    });

    assert.equal(sendAttempts, 1, JSON.stringify(deliveryUpdates));
    assert.equal(deliveryUpdates.length, 1);
    assert.equal(deliveryUpdates[0][1].$set.status, 'cancelled');
    assert.match(deliveryUpdates[0][1].$set.lastError, /outcome is uncertain/);
    assert.equal(sendLog.length, 1);
    assert.equal(sendLog[0].userId, 'user-1');
    assert.ok(sendLog[0].sentAt instanceof Date);
  } finally {
    nodemailer.createTransport = oldCreateTransport;
    console.error = originalError;
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('an SMTP failure before the message reached the server is retried with backoff', async () => {
  const oldCreateTransport = nodemailer.createTransport;
  const originalError = console.error;
  const emailEnv = ['EMAIL_SMTP_HOST', 'EMAIL_SMTP_PORT', 'EMAIL_SMTP_USER', 'EMAIL_SMTP_PASSWORD', 'EMAIL_FROM'];
  const previousEnv = Object.fromEntries(emailEnv.map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries({
    EMAIL_SMTP_HOST: 'smtp.example.test',
    EMAIL_SMTP_PORT: '587',
    EMAIL_SMTP_USER: '',
    EMAIL_SMTP_PASSWORD: '',
    EMAIL_FROM: 'tasks@example.test',
  })) process.env[name] = value;
  console.error = () => {};
  const sendLog = new Map();
  const database = {
    collection(name) {
      if (name === 'notifications') return { findOne: async () => ({ _id: 'notification-1', title: 'Reminder', body: 'Task due' }) };
      if (name === 'users') {
        return {
          findOne: async () => ({ _id: 'user-1', email: 'user@example.test', notificationPreferences: { emailEnabled: true } }),
          updateOne: async () => ({ matchedCount: 1 }),
        };
      }
      if (name === 'notificationDeliveries') return { updateOne: async () => ({ matchedCount: 1 }) };
      if (name === 'emailSendLog') {
        return {
          countDocuments: async () => 0,
          insertOne: async (row) => sendLog.set(row._id, row),
          deleteOne: async (filter) => {
            assert.equal(filter.userId, 'user-1');
            sendLog.delete(filter._id);
          },
        };
      }
      return assert.fail(`Unexpected collection: ${name}`);
    },
  };
  const claimed = {
    _id: 'delivery-1',
    notificationId: 'notification-1',
    userId: 'user-1',
    claimId: 'claim-1',
    status: 'sending',
    attempts: 1,
    channel: 'email',
  };
  const run = async (error) => {
    const updates = [];
    nodemailer.createTransport = () => ({ sendMail: async () => { throw error; } });
    await processClaimedDelivery(claimed, {
      database,
      collection: { updateOne: async (...args) => updates.push(args) },
      send: (delivery) => sendDelivery(delivery, database, { transaction: (callback) => callback({}) }),
    });
    return updates;
  };

  try {
    for (const error of [
      Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'EDNS' }),
      Object.assign(new Error('Invalid login'), { code: 'EAUTH' }),
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNECTION', originalCode: 'ECONNREFUSED' }),
    ]) {
      const updates = await run(error);
      assert.equal(updates.length, 1);
      assert.equal(updates[0][1].$set.status, 'failed');
      assert.ok(updates[0][1].$set.retryAfter instanceof Date);
      assert.deepEqual(updates[0][1].$unset, { sendStartedAt: '' });
      assert.equal(sendLog.size, 0, 'a send that never reached the server is not counted');
    }

    for (const error of [
      Object.assign(new Error('read ECONNRESET'), { code: 'ESOCKET', originalCode: 'ECONNRESET' }),
      Object.assign(new Error('Connection closed unexpectedly'), { code: 'ECONNECTION' }),
      Object.assign(new Error('Message failed'), { code: 'ESOCKET', response: '451 try later' }),
    ]) {
      const before = sendLog.size;
      const updates = await run(error);
      assert.equal(updates[0][1].$set.status, 'cancelled');
      assert.equal(sendLog.size, before + 1, 'a possibly sent email stays counted');
    }
  } finally {
    nodemailer.createTransport = oldCreateTransport;
    console.error = originalError;
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('delivery completion only updates the claim that performed the send', async () => {
  const updates = [];
  await processClaimedDelivery({
    _id: 'delivery-1',
    claimId: 'claim-1',
    notificationId: 'notification-1',
    attempts: 1,
    channel: 'email',
  }, {
    database: {
      collection: () => ({ findOne: async () => ({ _id: 'notification-1' }) }),
    },
    collection: { updateOne: async (...args) => updates.push(args) },
    send: async () => true,
  });

  assert.deepEqual(updates[0][0], { _id: 'delivery-1', status: 'sending', claimId: 'claim-1' });
});

test('stale deliveries at the attempt limit fail without another send', async () => {
  const now = new Date('2026-11-12T05:00:00.000Z');
  const updates = [];
  let queryFilter;
  const collection = {
    updateMany: async (...args) => updates.push(args),
    find(filter) {
      queryFilter = filter;
      return {
        sort() { return this; },
        limit() { return this; },
        toArray: async () => [],
      };
    },
  };

  await processDeliveryOutbox({
    database: { collection: () => collection },
    now,
  });

  const staleSendingFilter = queryFilter.$or.find((filter) => filter.status === 'sending');
  assert.deepEqual(staleSendingFilter.attempts, { $lt: 5 });
  assert.deepEqual(updates[0][0], {
    status: 'sending',
    attempts: { $gte: 5 },
    updatedAt: { $lt: new Date(now.getTime() - 5 * 60_000) },
  });
  assert.equal(updates[0][1].$set.status, 'failed');
  assert.deepEqual(updates[0][1].$unset, { claimId: '', sendStartedAt: '', priorSendStartedAt: '' });
});

test('a delivery refreshed mid-send is queued again once that send has finished', async () => {
  const now = new Date('2026-11-12T05:00:00.000Z');
  const updates = [];
  const collection = {
    updateMany: async (...args) => updates.push(args),
    find: () => ({ sort() { return this; }, limit() { return this; }, toArray: async () => [] }),
  };
  await processDeliveryOutbox({ database: { collection: () => collection }, now });
  const resend = updates.find(([filter]) => filter.resendRequested === true);
  assert.deepEqual(resend[0], { resendRequested: true, status: { $ne: 'sending' } });
  assert.equal(resend[1].$set.status, 'pending');
  assert.equal(resend[1].$set.attempts, 0);
  assert.equal(resend[1].$set.retryAfter, now);
  for (const field of ['resendRequested', 'claimId', 'sendStartedAt', 'priorSendStartedAt', 'deliveredSubscriptionIds']) {
    assert.ok(Object.hasOwn(resend[1].$unset, field), field);
  }
});

test('slow delivery does not block scheduling and shutdown waits for delivery', async () => {
  let releaseDelivery;
  const delivery = new Promise((resolve) => { releaseDelivery = resolve; });
  let resolveTicks;
  const twoTicks = new Promise((resolve) => { resolveTicks = resolve; });
  let timeout;
  const watchdog = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error('Scheduler did not tick')), 2000);
  });
  let ticks = 0;
  startScheduler({
    runTick: async () => {
      ticks += 1;
      if (ticks === 2) resolveTicks();
    },
    runDelivery: () => delivery,
    tickIntervalMs: 10,
  });
  try {
    await Promise.race([twoTicks, watchdog]);
    let stopped = false;
    const stopping = stopScheduler().then(() => { stopped = true; });
    await Promise.resolve();
    assert.equal(stopped, false);
    releaseDelivery();
    await stopping;
    assert.equal(stopped, true);
  } finally {
    clearTimeout(timeout);
    releaseDelivery();
    await stopScheduler();
  }
});

function outboxDatabase(deliveries) {
  const claims = [];
  let cleanups = 0;
  const collection = {
    updateMany: async () => { cleanups += 1; },
    find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => deliveries }) }) }),
    // Returning null means another worker won the claim, so nothing is sent.
    findOneAndUpdate: async (filter) => {
      claims.push(filter._id);
      return null;
    },
  };
  return {
    database: { collection: () => collection },
    claims,
    cleanups: () => cleanups,
  };
}

test('a claim error for one delivery is logged and the user\'s next delivery still runs', async () => {
  const pending = [
    { _id: 'd1', userId: 'u1', status: 'pending' },
    { _id: 'd2', userId: 'u1', status: 'pending' },
  ];
  const outbox = outboxDatabase(pending);
  const collection = outbox.database.collection();
  const claim = collection.findOneAndUpdate;
  collection.findOneAndUpdate = async (filter) => {
    if (filter._id === 'd1') {
      outbox.claims.push('d1');
      throw new Error('connection reset');
    }
    return claim(filter);
  };
  const originalError = console.error;
  const logged = [];
  console.error = (message) => logged.push(String(message));
  try {
    await processDeliveryOutbox({ database: outbox.database });
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(outbox.claims, ['d1', 'd2']);
  assert.ok(logged.some((line) => line.includes('d1') && line.includes('connection reset')));
});

test('processDeliveryOutbox stops claiming once isActive turns false', async () => {
  const pending = [{ _id: 'd1', status: 'pending' }, { _id: 'd2', status: 'pending' }];
  const stopping = outboxDatabase(pending);
  let checks = 0;
  await processDeliveryOutbox({
    database: stopping.database,
    isActive: () => {
      checks += 1;
      return checks === 1;
    },
  });
  assert.deepEqual(stopping.claims, ['d1']);

  const stopped = outboxDatabase(pending);
  await processDeliveryOutbox({ database: stopped.database, isActive: () => false });
  assert.deepEqual(stopped.claims, []);
  assert.equal(stopped.cleanups(), 2);
});

test('sendDelivery cancels missed reminders made stale by snooze, edit, completion or archive', async () => {
  const delivery = {
    _id: 'delivery-1',
    userId: 'user-1',
    channel: 'email',
    notification: { sourceOccurrenceId: 'occ' },
  };
  const dailyTask = { _id: 'task', frequency: 'daily', dueTime: '00:00', timezone: 'UTC' };
  const missed = () => ({ _id: 'occ', taskId: 'task', status: 'missed', dueAt: new Date() });
  const databaseFor = (occurrence, task, users = { findOne: async () => assert.fail('must not reach the user check') }) => ({
    collection(name) {
      if (name === 'occurrences') return { findOne: async () => occurrence };
      if (name === 'tasks') return { findOne: async () => task };
      if (name === 'users') return users;
      return assert.fail(`Unexpected collection: ${name}`);
    },
  });

  const stale = [
    ['snoozed', { ...missed(), snoozedUntil: new Date() }, dailyTask],
    ['superseded by an edit', { ...missed(), supersededAt: new Date() }, dailyTask],
    ['completed', { ...missed(), status: 'completed' }, dailyTask],
    ['task archived', missed(), { ...dailyTask, archived: true }],
    ['task gone', missed(), null],
    ['occurrence gone', null, dailyTask],
  ];
  for (const [label, occurrence, task] of stale) {
    assert.equal(await sendDelivery(delivery, databaseFor(occurrence, task)), false, label);
  }

  // Control: a still-actionable missed reminder passes the gate and reaches the user check.
  await assert.rejects(
    sendDelivery(delivery, databaseFor(missed(), dailyTask, { findOne: async () => null })),
    PermanentDeliveryError,
  );
});

test('reminder rules handle a missing task or user and copy only schedule fields', () => {
  assert.equal(missedOccurrenceReminderEligible({ dueAt: new Date() }, null), false);
  const allOn = { inAppEnabled: true, systemEnabled: true, emailEnabled: false };
  assert.deepEqual(notificationPreferences(undefined), allOn);
  assert.deepEqual(notificationPreferences(null), allOn);

  const schedule = {
    frequency: 'yearly',
    dueTime: '09:00',
    dueDate: null,
    timezone: 'UTC',
    weeklyDay: null,
    monthlyDay: null,
    yearlyMonth: 3,
    yearlyDay: 14,
  };
  assert.deepEqual(taskSchedule({ ...schedule, _id: 'task', title: 'Taxes', userId: 'user' }), schedule);
});

test('expiry rechecks only open a transaction when the occurrence has really expired', async () => {
  const now = new Date('2026-11-29T12:00:00Z');
  const dueAt = new Date('2026-11-29T09:00:00Z');
  const schedule = { _id: 'task', userId: 'user', frequency: 'daily', dueTime: '09:00', timezone: 'UTC' };
  const futureExpiry = missedOccurrenceExpiresAt(taskSchedule(schedule), dueAt);
  const updates = [];
  let transactions = 0;
  const run = async (row) => {
    const database = {
      collection: (name) => (name === 'tasks'
        ? { findOne: async () => schedule }
        : {
          find: (filter) => ({
            sort() { return this; },
            limit() { return this; },
            toArray: async () => (filter.missedExpiresAt?.$lte ? [] : [row]),
          }),
          updateOne: async (filter, update) => { updates.push({ filter, update }); return { modifiedCount: 1 }; },
        }),
    };
    await expireMissedOccurrences(new Set(), {
      database, now, transaction: async (callback) => { transactions += 1; return callback({}); },
    });
  };
  try {
    await stopScheduler();
    await run({ _id: 'a', taskId: 'task', userId: 'user', status: 'missed', dueAt, missedExpiresAt: futureExpiry });
    assert.equal(transactions, 0);
    assert.equal(updates.length, 0);
    await run({ _id: 'b', taskId: 'task', userId: 'user', status: 'missed', dueAt, missedExpiresAt: null });
    assert.equal(transactions, 0);
    assert.equal(updates[0].filter.missedExpiresAt, null);
    assert.deepEqual(updates[0].update, { $set: { missedExpiresAt: futureExpiry } });
  } finally {
    await stopScheduler();
  }
});

test('scheduler health is judged only after startup grace and when a tick is stale', async () => {
  const startedAt = new Date('2026-11-29T12:00:00Z');
  const databaseWith = (lastTickAt) => ({
    collection: () => ({ findOne: async () => (lastTickAt ? { lastTickAt } : null) }),
  });
  const at = (seconds) => new Date(startedAt.getTime() + seconds * 1000);
  assert.equal(await isSchedulerHealthy({ database: databaseWith(null), now: at(30), startedAt }), true);
  assert.equal(await isSchedulerHealthy({ database: databaseWith(null), now: at(200), startedAt: undefined }), true);
  assert.equal(await isSchedulerHealthy({ database: databaseWith(null), now: at(200), startedAt }), false);
  assert.equal(await isSchedulerHealthy({ database: databaseWith(at(190)), now: at(200), startedAt }), true);
  assert.equal(await isSchedulerHealthy({ database: databaseWith(at(10)), now: at(200), startedAt }), false);
});

test('reminders say when the task was due, in the timezone the occurrence was scheduled in', () => {
  const occurrence = {
    _id: 'occurrence-1', userId: 'user-1', dueAt: new Date('2026-11-12T14:00:00.000Z'),
  };
  const body = (extra, options) => buildReminderNotification(
    { ...occurrence, ...extra }, { title: 'Water plants', timezone: 'UTC' }, options,
  ).body;

  assert.match(body({ timezone: 'America/New_York' }), /^“Water plants” was due at 9:00 AM EST\. Mark it complete/);
  assert.match(body({}), /was due at 2:00 PM UTC\./);
  assert.match(body({}, { repeated: true }), /was due at 2:00 PM UTC and is still missed\./);
});
