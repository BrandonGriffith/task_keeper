import assert from 'node:assert/strict';
import test from 'node:test';
import nodemailer from 'nodemailer';
import {
  classifyEmailSendError,
  emailSendTimeoutMs,
  emailTransport,
  processClaimedDelivery,
  processDeliveryOutbox,
  sendDelivery,
} from '../src/delivery.js';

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

const fakeTransaction = (callback) => callback({});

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
        return {
          findOne: async () => ({ _id: 'u1', email: 'user@example.test', notificationPreferences: { emailEnabled: true } }),
          updateOne: async () => ({ matchedCount: 1 }),
        };
      }
      if (name === 'emailSendLog') {
        return {
          countDocuments: async () => sendLog.length,
          insertOne: async (entry) => { sendLog.push(entry); },
          deleteOne: async () => {},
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
    await processDeliveryOutbox({ database: outbox.database, transaction: fakeTransaction });
    assert.equal(outbox.row.status, 'sending');
    assert.equal(outbox.row.sendStartedAt, undefined);
    assert.equal(outbox.row.priorSendStartedAt, firstSendStartedAt);
    assert.equal(outbox.row.attempts, 2);

    outbox.recover();
    outbox.makeStale();
    await processDeliveryOutbox({ database: outbox.database, transaction: fakeTransaction });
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

    await processDeliveryOutbox({ database: outbox.database, transaction: fakeTransaction });
    assert.equal(outbox.row.status, 'failed');
    assert.equal(outbox.row.priorSendStartedAt, firstSendStartedAt);

    // The retry is an ordinary (non-stale) claim; it must not clear the marker either.
    outbox.row.retryAfter = new Date(Date.now() - 1000);
    await processDeliveryOutbox({ database: outbox.database, transaction: fakeTransaction });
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
    await processDeliveryOutbox({ database: outbox.database, transaction: fakeTransaction });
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

    await processDeliveryOutbox({ database: outbox.database, transaction: fakeTransaction });
    assert.equal(sends.length, 1);
    assert.match(sends[0].text, /To stop reminder emails, turn off Email/);
    assert.equal(outbox.row.status, 'sending', 'not recorded as a retryable failure');
    assert.ok(outbox.row.sendStartedAt instanceof Date, 'still marked as possibly sent');
    assert.equal(outbox.sendLog.length, 1);

    outbox.makeStale();
    await processDeliveryOutbox({ database: outbox.database, transaction: fakeTransaction });
    assert.equal(sends.length, 1, 'the reclaim does not resend');
    assert.equal(outbox.row.status, 'cancelled');
  });
});

// Shaped like nodemailer's SMTP errors (code, command, response, timeoutType).
function smtpError(message, fields) {
  return Object.assign(new Error(message), fields);
}

test('SMTP errors before the message body are retried, DATA and later are uncertain', () => {
  const cases = [
    [smtpError('getaddrinfo ENOTFOUND', { code: 'EDNS', command: 'CONN' }), 'retry'],
    [smtpError('connect ECONNREFUSED', { code: 'ESOCKET', originalCode: 'ECONNREFUSED', command: 'CONN' }), 'retry'],
    [smtpError('Connection timeout', { code: 'ETIMEDOUT', command: 'CONN', timeoutType: 'CONNECT_TIMEOUT' }), 'retry'],
    [smtpError('Greeting never received', { code: 'ETIMEDOUT', command: 'CONN', timeoutType: 'GREETING_TIMEOUT' }), 'retry'],
    [smtpError('Error initiating TLS', { code: 'ETLS', command: 'CONN' }), 'retry'],
    [smtpError('Error upgrading connection with STARTTLS', { code: 'ETLS', command: 'STARTTLS', response: '454 TLS not available' }), 'retry'],
    [smtpError('Server terminates connection', { code: 'ECONNECTION', command: 'EHLO', response: '421 busy' }), 'retry'],
    [smtpError('Invalid HELO', { code: 'EPROTOCOL', command: 'HELO', response: '500 no' }), 'retry'],
    [smtpError('Invalid LHLO', { code: 'EPROTOCOL', command: 'LHLO', response: '500 no' }), 'retry'],
    [smtpError('Invalid login', { code: 'EAUTH', command: 'AUTH PLAIN', response: '535 bad credentials', responseCode: 535 }), 'retry'],
    [smtpError('Missing credentials', { code: 'EAUTH', command: 'API' }), 'retry'],
    [smtpError('Invalid recipient', { code: 'EENVELOPE', command: 'API' }), 'retry'],
    [smtpError('Mail command failed', { code: 'EENVELOPE', command: 'MAIL FROM', response: '451 try later', responseCode: 451 }), 'retry'],
    [smtpError('Recipient command failed', { code: 'EENVELOPE', command: 'RCPT TO', response: '450 mailbox busy', responseCode: 450 }), 'retry'],
    [smtpError('Mail command failed', { code: 'EENVELOPE', command: 'MAIL FROM', response: '550 sender refused', responseCode: 550 }), 'rejected'],
    [smtpError('All recipients were rejected', { code: 'EENVELOPE', command: 'RCPT TO', response: '550 no such user' }), 'rejected'],
    [smtpError('Data command failed', { code: 'EENVELOPE', command: 'DATA', response: '554 no' }), 'uncertain'],
    [smtpError('Message failed', { code: 'EMESSAGE', command: 'DATA', response: '451 try later' }), 'uncertain'],
    [smtpError('Timeout', { code: 'ETIMEDOUT', command: 'CONN', timeoutType: 'SOCKET_TIMEOUT' }), 'uncertain'],
    [smtpError('Connection closed unexpectedly', { code: 'ECONNECTION', command: 'CONN' }), 'uncertain'],
    [smtpError('read ECONNRESET', { code: 'ESOCKET', originalCode: 'ECONNRESET', command: 'CONN' }), 'uncertain'],
    [smtpError('Unexpected Response', { code: 'EPROTOCOL', command: 'CONN', response: '250 ok' }), 'uncertain'],
    [smtpError('Could not reset session state', { code: 'EPROTOCOL', command: 'RSET' }), 'uncertain'],
    [smtpError('Message failed', { code: 'ESOCKET', response: '451 try later' }), 'uncertain'],
    [new Error('Email send timed out'), 'uncertain'],
    [undefined, 'uncertain'],
  ];
  for (const [error, expected] of cases) {
    assert.equal(classifyEmailSendError(error), expected, `${error?.code} ${error?.command} ${error?.message}`);
  }
});

test('the outer email timeout outlasts nodemailer\'s own connection and socket timeouts', () => {
  const saved = { host: process.env.EMAIL_SMTP_HOST, port: process.env.EMAIL_SMTP_PORT };
  process.env.EMAIL_SMTP_HOST = 'smtp.example.test';
  process.env.EMAIL_SMTP_PORT = '587';
  try {
    const { options } = emailTransport();
    assert.ok(options.greetingTimeout <= options.connectionTimeout);
    assert.ok(emailSendTimeoutMs > options.connectionTimeout + options.socketTimeout);
    assert.ok(emailSendTimeoutMs < 60_000, 'a send finishes within the scheduler shutdown wait');
  } finally {
    for (const [name, value] of [['EMAIL_SMTP_HOST', saved.host], ['EMAIL_SMTP_PORT', saved.port]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('a permanently refused recipient cancels the delivery and is not counted as sent', async () => {
  await withEmailEnvironment(async () => {
    const sendLog = new Map();
    const database = {
      collection(name) {
        if (name === 'users') {
          return {
            findOne: async () => ({ _id: 'u1', email: 'user@example.test', notificationPreferences: { emailEnabled: true } }),
            updateOne: async () => ({ matchedCount: 1 }),
          };
        }
        if (name === 'notificationDeliveries') return { updateOne: async () => ({ matchedCount: 1 }) };
        if (name === 'emailSendLog') {
          return {
            countDocuments: async () => sendLog.size,
            insertOne: async (row) => { sendLog.set(row._id, row); },
            deleteOne: async (filter) => { sendLog.delete(filter._id); },
          };
        }
        return assert.fail(`Unexpected collection: ${name}`);
      },
    };
    nodemailer.createTransport = () => ({
      sendMail: async () => {
        throw smtpError('Recipient command failed', { code: 'EENVELOPE', command: 'RCPT TO', response: '550 no such user', responseCode: 550 });
      },
    });
    const updates = [];
    await processClaimedDelivery({
      _id: 'd1', notificationId: 'n1', userId: 'u1', claimId: 'c1', status: 'sending', attempts: 1, channel: 'email',
    }, {
      database: { collection: (name) => (name === 'notifications' ? { findOne: async () => ({ _id: 'n1', title: 'Reminder', body: 'Task due' }) } : database.collection(name)) },
      collection: { updateOne: async (...args) => updates.push(args) },
      send: (delivery) => sendDelivery(delivery, database, { transaction: fakeTransaction }),
    });
    assert.equal(updates.length, 1);
    assert.equal(updates[0][1].$set.status, 'cancelled');
    assert.match(updates[0][1].$set.lastError, /refused by the mail server/);
    assert.equal(sendLog.size, 0);
  });
});
