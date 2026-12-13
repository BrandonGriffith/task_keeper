import assert from 'node:assert/strict';
import test from 'node:test';
import nodemailer from 'nodemailer';
import { processDeliveryOutbox } from '../src/delivery.js';

// A tiny in-memory notificationDeliveries collection that understands the update forms the
// outbox uses: classic $set/$unset/$inc/$addToSet and the reclaim's aggregation pipeline.
function evaluate(expression, doc) {
  if (typeof expression === 'string' && expression.startsWith('$')) return doc[expression.slice(1)];
  if (expression && typeof expression === 'object' && !(expression instanceof Date)) {
    if ('$ifNull' in expression) {
      for (const item of expression.$ifNull) {
        const value = evaluate(item, doc);
        if (value !== undefined && value !== null) return value;
      }
      return undefined;
    }
    if ('$add' in expression) {
      return expression.$add.reduce((sum, item) => sum + evaluate(item, doc), 0);
    }
  }
  return expression;
}

function applyUpdate(doc, update) {
  if (Array.isArray(update)) {
    for (const stage of update) {
      if (stage.$set) {
        const values = Object.entries(stage.$set).map(([key, value]) => [key, evaluate(value, doc)]);
        for (const [key, value] of values) {
          if (value === undefined) delete doc[key];
          else doc[key] = value;
        }
      }
      if (stage.$unset) for (const key of [stage.$unset].flat()) delete doc[key];
    }
    return;
  }
  Object.assign(doc, update.$set ?? {});
  for (const key of Object.keys(update.$unset ?? {})) delete doc[key];
  for (const [key, value] of Object.entries(update.$inc ?? {})) doc[key] = (doc[key] ?? 0) + value;
  for (const [key, value] of Object.entries(update.$addToSet ?? {})) {
    doc[key] = [...new Set([...(doc[key] ?? []), value])];
  }
}

function matches(doc, filter) {
  return Object.entries(filter).every(([key, condition]) => {
    if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
      if ('$exists' in condition) return (doc[key] !== undefined) === condition.$exists;
      if ('$lt' in condition) return doc[key] < condition.$lt;
      if ('$lte' in condition) return doc[key] <= condition.$lte;
      if ('$in' in condition) return condition.$in.includes(doc[key]);
      return assert.fail(`Unsupported condition on ${key}`);
    }
    return doc[key] === condition;
  });
}

function fakeOutbox(row, { notificationLookup, failStatusWrites = 0 } = {}) {
  let crashed = false;
  let statusWriteFailures = failStatusWrites;
  const deliveries = {
    updateMany: async () => ({ matchedCount: 0 }),
    find: () => ({ sort() { return this; }, limit() { return this; }, toArray: async () => [{ ...row }] }),
    findOneAndUpdate: async (filter, update) => {
      if (!matches(row, filter)) return null;
      applyUpdate(row, update);
      return { ...row };
    },
    updateOne: async (filter, update) => {
      // A crashed worker's writes never reach the database.
      if (crashed || !matches(row, filter)) return { matchedCount: 0 };
      if (update.$set?.status === 'sent' && statusWriteFailures > 0) {
        statusWriteFailures -= 1;
        throw new Error('Temporary database failure');
      }
      applyUpdate(row, update);
      return { matchedCount: 1 };
    },
    deleteOne: async () => assert.fail('the delivery must not be deleted'),
  };
  const sendLog = [];
  const database = {
    collection(name) {
      if (name === 'notificationDeliveries') return deliveries;
      if (name === 'notifications') {
        return { findOne: notificationLookup ?? (async () => ({ _id: 'n1', title: 'Reminder', body: 'Task due' })) };
      }
      if (name === 'users') {
        return { findOne: async () => ({ _id: 'u1', email: 'user@example.test', notificationPreferences: { emailEnabled: true } }) };
      }
      if (name === 'emailSendLog') {
        return {
          countDocuments: async () => sendLog.length,
          insertOne: async (entry) => { sendLog.push(entry); },
          deleteOne: async () => {},
          find: () => ({ sort() { return this; }, limit() { return this; }, project() { return this; }, toArray: async () => sendLog }),
        };
      }
      return assert.fail(`Unexpected collection: ${name}`);
    },
  };
  return {
    database,
    row,
    sendLog,
    crash() { crashed = true; },
    recover() { crashed = false; },
    makeStale() { row.updatedAt = new Date(Date.now() - 10 * 60_000); },
  };
}

async function withEmailEnvironment(run) {
  const names = ['EMAIL_SMTP_HOST', 'EMAIL_SMTP_PORT', 'EMAIL_SMTP_USER', 'EMAIL_SMTP_PASSWORD', 'EMAIL_FROM'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  Object.assign(process.env, {
    EMAIL_SMTP_HOST: 'smtp.example.test',
    EMAIL_SMTP_PORT: '587',
    EMAIL_SMTP_USER: '',
    EMAIL_SMTP_PASSWORD: '',
    EMAIL_FROM: 'tasks@example.test',
  });
  const oldCreateTransport = nodemailer.createTransport;
  const originalError = console.error;
  const sends = [];
  nodemailer.createTransport = () => ({ sendMail: async (message) => { sends.push(message); } });
  console.error = () => {};
  try {
    await run(sends);
  } finally {
    nodemailer.createTransport = oldCreateTransport;
    console.error = originalError;
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function interruptedEmailDelivery() {
  return {
    _id: 'd1',
    userId: 'u1',
    notificationId: 'n1',
    channel: 'email',
    status: 'sending',
    attempts: 1,
    claimId: 'crashed-claim',
    sendStartedAt: new Date(Date.now() - 20 * 60_000),
    updatedAt: new Date(Date.now() - 10 * 60_000),
  };
}

test('an email interrupted mid-send is not resent after two stale reclaims', async () => {
  await withEmailEnvironment(async (sends) => {
    const outbox = fakeOutbox(interruptedEmailDelivery());
    const firstSendStartedAt = outbox.row.sendStartedAt;

    // The first reclaiming worker also dies before writing anything back.
    outbox.crash();
    await processDeliveryOutbox({ database: outbox.database });
    assert.equal(outbox.row.status, 'sending');
    assert.equal(outbox.row.sendStartedAt, undefined);
    assert.equal(outbox.row.priorSendStartedAt, firstSendStartedAt);
    assert.equal(outbox.row.attempts, 2);

    outbox.recover();
    outbox.makeStale();
    await processDeliveryOutbox({ database: outbox.database });
    assert.equal(outbox.row.priorSendStartedAt, firstSendStartedAt, 'the marker survives a second reclaim');
    assert.equal(outbox.row.attempts, 3);
    assert.equal(outbox.row.status, 'cancelled');
    assert.equal(sends.length, 0);
  });
});

test('a transient error after a stale reclaim keeps the possibly-sent marker', async () => {
  await withEmailEnvironment(async (sends) => {
    let lookups = 0;
    const outbox = fakeOutbox(interruptedEmailDelivery(), {
      notificationLookup: async () => {
        lookups += 1;
        if (lookups === 1) throw new Error('Temporary database failure');
        return { _id: 'n1', title: 'Reminder', body: 'Task due' };
      },
    });
    const firstSendStartedAt = outbox.row.sendStartedAt;

    await processDeliveryOutbox({ database: outbox.database });
    assert.equal(outbox.row.status, 'failed');
    assert.equal(outbox.row.priorSendStartedAt, firstSendStartedAt);

    // The retry is an ordinary (non-stale) claim; it must not clear the marker either.
    outbox.row.retryAfter = new Date(Date.now() - 1000);
    await processDeliveryOutbox({ database: outbox.database });
    assert.equal(outbox.row.priorSendStartedAt, firstSendStartedAt);
    assert.equal(outbox.row.status, 'cancelled');
    assert.equal(sends.length, 0);
  });
});

test('a stale claim that had not started sending does not invent a marker', async () => {
  await withEmailEnvironment(async () => {
    const outbox = fakeOutbox({
      ...interruptedEmailDelivery(),
      sendStartedAt: undefined,
    }, { notificationLookup: async () => { throw new Error('Temporary database failure'); } });
    await processDeliveryOutbox({ database: outbox.database });
    assert.equal('priorSendStartedAt' in outbox.row, false);
    assert.equal(outbox.row.status, 'failed');
  });
});

test('an email whose sent status cannot be saved is not sent again', async () => {
  await withEmailEnvironment(async (sends) => {
    const outbox = fakeOutbox({
      _id: 'd1',
      userId: 'u1',
      notificationId: 'n1',
      channel: 'email',
      status: 'pending',
      attempts: 0,
      retryAfter: new Date(Date.now() - 1000),
      updatedAt: new Date(Date.now() - 1000),
    }, { failStatusWrites: 1 });

    await processDeliveryOutbox({ database: outbox.database });
    assert.equal(sends.length, 1);
    assert.equal(outbox.row.status, 'sending', 'not recorded as a retryable failure');
    assert.ok(outbox.row.sendStartedAt instanceof Date, 'still marked as possibly sent');
    assert.equal(outbox.sendLog.length, 1);

    outbox.makeStale();
    await processDeliveryOutbox({ database: outbox.database });
    assert.equal(sends.length, 1, 'the reclaim does not resend');
    assert.equal(outbox.row.status, 'cancelled');
  });
});
