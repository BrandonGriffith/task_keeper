import assert from 'node:assert/strict';
import test from 'node:test';
import { keepIfSame, sameData } from '../src/lib/equality.js';

test('sameData compares plain API payloads by value', () => {
  assert.equal(sameData([{ id: 'a', due_at: 'x' }], [{ id: 'a', due_at: 'x' }]), true);
  assert.equal(sameData([{ id: 'a', due_at: 'x' }], [{ id: 'a', due_at: 'y' }]), false);
  assert.equal(sameData([], [{ id: 'a' }]), false);
});

test('keepIfSame returns the current reference when data is unchanged', () => {
  const current = [{ id: 'a' }];
  assert.equal(keepIfSame([{ id: 'a' }])(current), current);
  const next = [{ id: 'b' }];
  assert.equal(keepIfSame(next)(current), next);
});
