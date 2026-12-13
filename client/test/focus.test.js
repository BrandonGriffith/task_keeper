import assert from 'node:assert/strict';
import test from 'node:test';
import { pickFocusKey } from '../src/lib/focus.js';

test('pickFocusKey prefers the next item, then the previous, then nothing', () => {
  assert.equal(pickFocusKey(['a', 'b', 'c'], 'b'), 'c');
  assert.equal(pickFocusKey(['a', 'b', 'c'], 'c'), 'b');
  assert.equal(pickFocusKey(['a'], 'a'), null);
  assert.equal(pickFocusKey(['a'], 'x'), null);
});
