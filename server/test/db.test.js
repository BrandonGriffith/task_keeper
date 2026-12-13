import assert from 'node:assert/strict';
import test from 'node:test';
import { MongoClient } from 'mongodb';
import { ensureReminderUniqueIndex, assertTransactionCapable, databaseForUri, transactionOptions, isLegacyActiveOccurrenceIndex, retentionIndexes } from '../src/db.js';

test('database selection supports replica-set URIs and preserves the documented default', () => {
  for (const [uri, explicitName, expected] of [
    ['mongodb://host1:27017,host2:27017/tasks', undefined, 'tasks'],
    ['mongodb://host1:27017,host2:27017/', undefined, 'task_keeper'],
    ['mongodb://localhost/test%20db', undefined, 'test db'],
    ['mongodb://localhost/uri-name', 'override', 'override'],
    ['mongodb://localhost/uri-name', 'override%20name', 'override%20name'],
    ['mongodb://localhost/uri-name', 'discount%data', 'discount%data'],
    ['mongodb+srv://cluster.example/', undefined, 'task_keeper'],
  ]) {
    const client = new MongoClient(uri);
    assert.equal(databaseForUri(client, uri, explicitName).databaseName, expected);
  }
});

test('occurrence index migration replaces uniqueness that does not distinguish superseded slots', () => {
  assert.equal(isLegacyActiveOccurrenceIndex({
    unique: true,
    key: { taskId: 1, dueAt: 1 },
  }), true);
  assert.equal(isLegacyActiveOccurrenceIndex({
    unique: true,
    key: { taskId: 1, dueAt: 1, activeSlot: 1 },
  }), false);
  assert.equal(isLegacyActiveOccurrenceIndex({
    unique: false,
    key: { taskId: 1, dueAt: 1 },
  }), false);
});

test('retention indexes expire only finished data and never in-progress deliveries', () => {
  const day = 24 * 60 * 60;
  const ttl = retentionIndexes.filter(({ options }) => options.expireAfterSeconds);
  const names = retentionIndexes.map(({ options }) => options.name);
  assert.equal(new Set(names).size, names.length);

  const notificationTtl = ttl.find(({ collection }) => collection === 'notifications');
  assert.deepEqual(notificationTtl.key, { createdAt: 1 });
  assert.equal(notificationTtl.options.expireAfterSeconds, 90 * day);

  const deliveryTtl = ttl.filter(({ collection }) => collection === 'notificationDeliveries');
  assert.equal(deliveryTtl.length, 5);
  for (const { key, options } of deliveryTtl) {
    assert.deepEqual(key, { updatedAt: 1 });
    assert.equal(options.expireAfterSeconds, 30 * day);
    assert.ok(['sent', 'cancelled', 'failed', 'pending', 'waiting_for_configuration'].includes(options.partialFilterExpression.status));
  }
  const failed = deliveryTtl.find(({ options }) => options.partialFilterExpression.status === 'failed');
  assert.deepEqual(failed.options.partialFilterExpression.attempts, { $gte: 5 });

  const sendLogTtl = ttl.find(({ collection }) => collection === 'emailSendLog');
  assert.deepEqual(sendLogTtl.key, { sentAt: 1 });
  assert.ok(sendLogTtl.options.expireAfterSeconds > day);

  const keys = retentionIndexes.map(({ collection, key }) => `${collection}:${Object.keys(key)}`);
  assert.ok(keys.includes('notifications:userId,sourceOccurrenceId'));
  assert.ok(keys.includes('notificationDeliveries:userId,notificationId'));
  assert.ok(keys.includes('emailSendLog:userId,sentAt'));
});

test('startup check accepts replica sets and mongos but rejects standalone servers', () => {
  assert.doesNotThrow(() => assertTransactionCapable({ setName: 'rs0' }));
  assert.doesNotThrow(() => assertTransactionCapable({ msg: 'isdbgrid' }));
  assert.throws(() => assertTransactionCapable({ isWritablePrimary: true }), /replica set/);
});

test('transactions use majority durability', () => {
  assert.equal(transactionOptions.writeConcern.w, 'majority');
  assert.equal(transactionOptions.readConcern.level, 'snapshot');
});

test('the unique reminder index tolerates existing duplicates without crashing startup', async () => {
  const warnings = [];
  const logger = { warn: (message) => warnings.push(message) };
  const duplicates = { createIndex: async () => { throw Object.assign(new Error('dup'), { code: 11000 }); } };
  assert.equal(await ensureReminderUniqueIndex(duplicates, logger), false);
  assert.equal(warnings.length, 1);
  assert.equal(await ensureReminderUniqueIndex({ createIndex: async () => 'ok' }, logger), true);
  const broken = { createIndex: async () => { throw Object.assign(new Error('boom'), { code: 1 }); } };
  await assert.rejects(ensureReminderUniqueIndex(broken, logger), /boom/);
});
