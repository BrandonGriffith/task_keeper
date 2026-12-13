import assert from 'node:assert/strict';
import test from 'node:test';
import { runCleanupSteps } from '../src/shutdown.js';

test('a cleanup failure does not prevent later resources from closing', async () => {
  const calls = [];
  const failures = [];
  const cleanupSucceeded = await runCleanupSteps([
    { name: 'Redis', run: async () => { calls.push('Redis'); throw new Error('close failed'); } },
    { name: 'MongoDB', run: async () => { calls.push('MongoDB'); } },
  ], (name, error) => failures.push({ name, error: error.message }));

  assert.equal(cleanupSucceeded, false);
  assert.deepEqual(calls, ['Redis', 'MongoDB']);
  assert.deepEqual(failures, [{ name: 'Redis', error: 'close failed' }]);
});

test('successful cleanup reports success', async () => {
  const cleanupSucceeded = await runCleanupSteps([
    { name: 'Redis', run: async () => {} },
    { name: 'MongoDB', run: async () => {} },
  ], () => assert.fail('Unexpected cleanup error'));

  assert.equal(cleanupSucceeded, true);
});

test('shutdown waits for scheduler cleanup before closing the database', async () => {
  const calls = [];
  let releaseScheduler;
  const schedulerStopped = new Promise((resolve) => {
    releaseScheduler = resolve;
  });
  const cleanup = runCleanupSteps([
    { name: 'Scheduler', run: async () => {
      calls.push('Scheduler');
      await schedulerStopped;
    } },
    { name: 'MongoDB', run: async () => calls.push('MongoDB') },
  ], () => assert.fail('Unexpected cleanup error'));

  await Promise.resolve();
  assert.deepEqual(calls, ['Scheduler']);
  releaseScheduler();
  assert.equal(await cleanup, true);
  assert.deepEqual(calls, ['Scheduler', 'MongoDB']);
});

test('a step can override the default timeout', async () => {
  const failures = [];
  const slow = () => new Promise((resolve) => { setTimeout(resolve, 40); });
  const succeeded = await runCleanupSteps([
    { name: 'Short', run: slow },
    { name: 'Long', run: slow, timeoutMs: 500 },
  ], (name) => failures.push(name), { stepTimeoutMs: 10 });

  assert.equal(succeeded, false);
  assert.deepEqual(failures, ['Short']);
});
