import assert from 'node:assert/strict';
import test from 'node:test';
import { loadHistoryPages, loadNotificationPages } from '../src/feeds.js';

test('history refresh preserves the number of loaded pages', async () => {
  const calls = [];
  const result = await loadHistoryPages(async (path) => {
    calls.push(path);
    return calls.length === 1
      ? { occurrences: [{ id: 'new' }], next_cursor: { due_at: '2026-01-01', id: 'new' } }
      : { occurrences: [{ id: 'old' }], next_cursor: null };
  }, 2);
  assert.deepEqual(result.occurrences.map((entry) => entry.id), ['new', 'old']);
  assert.match(calls[1], /before_id=new/);
});

test('unread notification scan continues beyond the first page', async () => {
  const calls = [];
  const result = await loadNotificationPages(async (path) => {
    calls.push(path);
    return calls.length === 1
      ? {
        notifications: [{ id: 'new' }],
        unread_count: 101,
        next_cursor: { created_at: '2026-01-01', id: 'new' },
      }
      : { notifications: [{ id: 'old' }], unread_count: 101, next_cursor: null };
  }, { unreadOnly: true, pageCount: Infinity });
  assert.deepEqual(result.notifications.map((entry) => entry.id), ['new', 'old']);
  assert.equal(result.unread_count, 101);
  assert.match(calls[1], /unread_only=true/);
  assert.match(calls[1], /before_id=new/);
});
