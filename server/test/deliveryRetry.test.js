import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDeliveryFailureUpdate, maxDeliveryAttempts } from '../src/deliveryRetry.js';

test('missing configuration waits without consuming a delivery attempt', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const update = buildDeliveryFailureUpdate({
    attempts: 1,
    errorMessage: 'SMTP settings are incomplete',
    missingConfiguration: true,
    now,
  });

  assert.equal(update.$set.status, 'waiting_for_configuration');
  assert.equal(update.$set.retryAfter.toISOString(), '2026-01-01T00:05:00.000Z');
  assert.equal(update.$inc.attempts, -1);
});

test('delivery failures use exponential backoff and cap the attempt count', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const update = buildDeliveryFailureUpdate({
    attempts: maxDeliveryAttempts,
    errorMessage: 'Temporary provider failure',
    missingConfiguration: false,
    now,
  });

  assert.equal(update.$set.status, 'failed');
  assert.equal(update.$set.retryAfter.toISOString(), '2026-01-01T00:16:00.000Z');
  assert.equal(Object.hasOwn(update, '$inc'), false);
});

test('delivery failure details are bounded before storage', () => {
  const update = buildDeliveryFailureUpdate({
    attempts: 1,
    errorMessage: 'x'.repeat(1001),
    missingConfiguration: false,
    now: new Date('2026-01-01T00:00:00.000Z'),
  });

  assert.equal(update.$set.lastError.length, 1000);
});

test('runWithConcurrency never exceeds the limit and runs every item', async () => {
  const { runWithConcurrency } = await import('../src/delivery.js');
  let running = 0;
  let peak = 0;
  const done = [];
  await runWithConcurrency([1, 2, 3, 4, 5, 6, 7], 3, async (item) => {
    running += 1;
    peak = Math.max(peak, running);
    await Promise.resolve();
    await Promise.resolve();
    running -= 1;
    done.push(item);
  });
  assert.equal(peak, 3);
  assert.deepEqual(done.sort(), [1, 2, 3, 4, 5, 6, 7]);
  await runWithConcurrency([], 5, async () => assert.fail('no items'));
});

test('runWithConcurrency waits for every item before rejecting with an escaped error', async () => {
  const { runWithConcurrency } = await import('../src/delivery.js');
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  const done = [];
  let settled = false;
  const run = runWithConcurrency(['fails', 'slow', 'after-failure'], 2, async (item) => {
    if (item === 'fails') throw new Error('worker failed');
    if (item === 'slow') await slow;
    done.push(item);
  }).finally(() => { settled = true; });
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  assert.equal(settled, false, 'must not settle while another worker is still running');
  release();
  await assert.rejects(run, /worker failed/);
  assert.deepEqual(done.sort(), ['after-failure', 'slow']);
});
