import assert from 'node:assert/strict';
import test from 'node:test';
import { MongoClient } from 'mongodb';
import { databaseForUri } from '../src/db.js';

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
