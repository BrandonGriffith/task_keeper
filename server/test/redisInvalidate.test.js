import assert from 'node:assert/strict';
import test from 'node:test';
import { createRateLimitStore, invalidateUserReadCache } from '../src/redis.js';

test('cache invalidation never throws, even for unencodable ids or no Redis client', async () => {
  await invalidateUserReadCache('user');
  await invalidateUserReadCache('\ud800');
});

test('rate limit stores use memory fallback and accept distinct prefixes', async () => {
  const store = createRateLimitStore('task_keeper:test:');
  store.init({ windowMs: 1000 });
  const first = (await store.increment('k')).totalHits;
  const second = (await store.increment('k')).totalHits;
  assert.equal(first, 1);
  assert.equal(second, 2);
});
