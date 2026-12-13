import assert from 'node:assert/strict';
import test from 'node:test';
import { msUntilNextTick } from '../src/hooks/useNow.js';

test('msUntilNextTick aligns the next tick to the following minute', () => {
  assert.equal(msUntilNextTick(new Date(2030, 0, 1, 10, 5, 0, 0), 0), 60_000);
  assert.equal(msUntilNextTick(new Date(2030, 0, 1, 10, 5, 30, 250), 0), 29_750);
  assert.equal(msUntilNextTick(new Date(2030, 0, 1, 10, 5, 59, 999), 50), 51);
});

test('msUntilNextTick lands on local midnight at the end of the day', () => {
  const tick = new Date(new Date(2030, 0, 1, 23, 59, 40).getTime() + msUntilNextTick(new Date(2030, 0, 1, 23, 59, 40), 0));
  assert.equal(tick.getDate(), 2);
  assert.equal(tick.getHours(), 0);
  assert.equal(tick.getMinutes(), 0);
});
