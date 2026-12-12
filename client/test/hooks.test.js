import assert from 'node:assert/strict';
import test from 'node:test';
import { sameNotifications } from '../src/hooks/useNotifications.js';

const base = {
  id: 'n1', occurrence_id: 'o1', kind: 'reminder', title: 't', body: 'b',
  read_at: null, created_at: '2026-01-01T00:00:00Z',
};

test('sameNotifications compares the rendered notification fields', () => {
  assert.equal(sameNotifications([base], [{ ...base }]), true);
  assert.equal(sameNotifications([base], [{ ...base, read_at: 'x' }]), false);
  assert.equal(sameNotifications([base], []), false);
  assert.equal(sameNotifications([], []), true);
});
