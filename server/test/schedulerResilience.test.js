import assert from 'node:assert/strict';
import test from 'node:test';
import { PermanentDeliveryError } from '../src/deliveryRetry.js';
import { NoPushSubscriptionError } from '../src/pushDelivery.js';
import { runCleanupSteps } from '../src/shutdown.js';
import {
  processClaimedDelivery,
  sendDelivery,
} from '../src/delivery.js';
import {
  createUpcomingOccurrences,
  ensureNextOpenOccurrence,
  loadOccurrencesForExpiry,
} from '../src/scheduler.js';

function silenceConsole() {
  const original = console.error;
  const logged = [];
  console.error = (message) => logged.push(String(message));
  return { logged, restore: () => { console.error = original; } };
}

test('one failing task does not stop others and is excluded from the next batch', async () => {
  const now = new Date('2030-01-02T10:00:00.000Z');
  const tasks = ['bad', 'good'].map((id) => ({
    _id: id,
    userId: `user-${id}`,
    archived: false,
    frequency: 'daily',
    dueTime: '09:00',
    timezone: 'UTC',
    nextDueAt: new Date('2030-01-09T09:00:00.000Z'),
  }));
  const filters = [];
  const database = {
    collection: () => ({
      find(filter) {
        filters.push(filter);
        return { sort() { return this; }, limit() { return this; }, toArray: async () => tasks };
      },
      findOne: async ({ _id }) => tasks.find((task) => task._id === _id),
      updateOne: async () => ({}),
    }),
  };
  const log = silenceConsole();
  const changed = new Set();
  try {
    await createUpcomingOccurrences(changed, {
      database,
      now,
      transaction: async (callback) => callback({}),
      insert: async (task) => {
        if (task._id === 'bad') throw new Error('poison');
        return { occurrence: {}, created: false };
      },
      insertAdjustment: async () => {},
    });
    await createUpcomingOccurrences(new Set(), {
      database,
      now,
      transaction: async (callback) => callback({}),
      insert: async () => ({ occurrence: {}, created: false }),
      insertAdjustment: async () => {},
    });
  } finally {
    log.restore();
  }
  assert.deepEqual([...changed], ['user-good']);
  assert.match(log.logged[0], /task bad failed: poison/);
  assert.equal(filters[0]._id, undefined);
  assert.deepEqual(filters[1]._id, { $nin: ['bad'] });
});

test('a stopped lease halts occurrence creation', async () => {
  let queried = false;
  const database = {
    collection: () => ({
      find() {
        queried = true;
        return {
          sort() { return this; },
          limit() { return this; },
          toArray: async () => [{ _id: 'late', userId: 'u' }],
        };
      },
    }),
  };
  await createUpcomingOccurrences(new Set(), {
    database,
    isActive: () => false,
    transaction: async () => assert.fail('no work after the lease is lost'),
  });
  assert.equal(queried, true);
});

test('expiry batches can exclude backed-off ids', async () => {
  const filters = [];
  const occurrences = {
    find(filter) {
      filters.push(filter);
      return { sort() { return this; }, limit() { return this; }, toArray: async () => [] };
    },
  };
  await loadOccurrencesForExpiry(occurrences, new Date(), null, ['x']);
  assert.ok(filters.every((filter) => filter._id.$nin[0] === 'x'));
});

test('catching up a long-idle recurring task skips expired slots instead of inserting each', async () => {
  const task = {
    _id: 'task-1',
    userId: 'user-1',
    archived: false,
    frequency: 'daily',
    dueTime: '09:00',
    timezone: 'UTC',
    nextDueAt: new Date(Date.now() - 300 * 24 * 60 * 60_000),
  };
  const inserted = [];
  const database = {
    collection: (name) => (name === 'occurrences'
      ? { findOne: async () => null }
      : { updateOne: async () => ({}) }),
  };
  await ensureNextOpenOccurrence(task, undefined, {
    database,
    insert: async (_task, dueAt) => { inserted.push(dueAt); return { occurrence: {}, created: true }; },
    insertAdjustment: async () => {},
  });
  assert.ok(inserted.length <= 3, `inserted ${inserted.length}`);
  assert.ok(inserted.at(-1) > new Date());
});

function claimedDelivery(channel = 'system') {
  return { _id: 'd1', notificationId: 'n1', userId: 'u1', status: 'sending', attempts: 3, channel };
}

async function processWithError(error) {
  const updates = [];
  const log = silenceConsole();
  try {
    await processClaimedDelivery(claimedDelivery(), {
      database: { collection: () => ({ findOne: async () => ({ title: 't', body: 'b' }) }) },
      collection: { updateOne: async (...args) => updates.push(args) },
      send: async () => { throw error; },
    });
  } finally {
    log.restore();
  }
  return updates[0];
}

test('a missing push subscription waits without consuming an attempt', async () => {
  const [filter, update] = await processWithError(new NoPushSubscriptionError());
  assert.equal(filter.userId, 'u1');
  assert.equal(update.$set.status, 'waiting_for_configuration');
  assert.deepEqual(update.$inc, { attempts: -1 });
});

test('a deleted recipient cancels the delivery permanently', async () => {
  const [, update] = await processWithError(new PermanentDeliveryError('Notification recipient no longer exists'));
  assert.equal(update.$set.status, 'cancelled');
  assert.equal(update.$inc, undefined);
});

test('sendDelivery treats a missing recipient as permanent and an interrupted email as not resendable', async () => {
  const noUser = { collection: () => ({ findOne: async () => null }) };
  await assert.rejects(
    sendDelivery({ userId: 'gone', channel: 'system', notification: {} }, noUser),
    PermanentDeliveryError,
  );

  const saved = { ...process.env };
  Object.assign(process.env, {
    EMAIL_SMTP_HOST: 'smtp.example.test',
    EMAIL_SMTP_PORT: '587',
    EMAIL_FROM: 'a@example.test',
  });
  const log = silenceConsole();
  try {
    const database = { collection: () => ({ findOne: async () => ({ _id: 'u1', email: 'u@example.test' }) }) };
    const result = await sendDelivery({
      _id: 'd1',
      userId: 'u1',
      channel: 'email',
      notification: {},
      priorSendStartedAt: new Date(),
    }, database);
    assert.equal(result, false);
  } finally {
    log.restore();
    process.env = saved;
  }
});

test('a hung shutdown step times out and later steps still run', async () => {
  const calls = [];
  const failures = [];
  const ok = await runCleanupSteps([
    { name: 'Hung', run: () => new Promise(() => {}) },
    { name: 'MongoDB', run: async () => calls.push('MongoDB') },
  ], (name, error) => failures.push([name, error.message]), { stepTimeoutMs: 20 });
  assert.equal(ok, false);
  assert.deepEqual(calls, ['MongoDB']);
  assert.equal(failures[0][0], 'Hung');
  assert.match(failures[0][1], /timed out/);
});

test('backfilling a stale task skips slots whose missed window already ended', async () => {
  const now = new Date('2030-03-10T12:00:00.000Z');
  const task = {
    _id: 'stale',
    userId: 'user-1',
    archived: false,
    frequency: 'daily',
    dueTime: '09:00',
    timezone: 'UTC',
    nextDueAt: new Date('2029-01-01T09:00:00.000Z'),
  };
  const updates = [];
  const database = {
    collection: () => ({
      find: () => ({ sort() { return this; }, limit() { return this; }, toArray: async () => [task] }),
      findOne: async () => task,
      updateOne: async (...args) => { updates.push(args); return {}; },
    }),
  };
  const inserted = [];
  await createUpcomingOccurrences(new Set(), {
    database,
    now,
    transaction: async (callback) => callback({}),
    insert: async (_task, dueAt) => {
      inserted.push(dueAt.toISOString());
      return { occurrence: {}, created: true };
    },
    insertAdjustment: async () => {},
  });
  // Today's 09:00 slot is missed but still actionable until the end of the local day.
  assert.deepEqual(inserted, [
    '2030-03-10T09:00:00.000Z',
    '2030-03-11T09:00:00.000Z',
    '2030-03-12T09:00:00.000Z',
    '2030-03-13T09:00:00.000Z',
    '2030-03-14T09:00:00.000Z',
    '2030-03-15T09:00:00.000Z',
    '2030-03-16T09:00:00.000Z',
    '2030-03-17T09:00:00.000Z',
  ]);
  assert.equal(updates[0][1].$set.nextDueAt.toISOString(), '2030-03-18T09:00:00.000Z');
});
