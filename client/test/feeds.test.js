import assert from 'node:assert/strict';
import test from 'node:test';
import {
  foregroundReminderToast,
  loadHistoryPages,
  loadNewUnreadNotifications,
  loadNotificationPages,
} from '../src/feeds.js';

test('foreground reminder toasts ignore schedule adjustment notifications', () => {
  assert.equal(foregroundReminderToast([
    { kind: 'schedule_adjustment', body: 'The date was adjusted.' },
  ]), null);
  assert.equal(foregroundReminderToast([
    { kind: 'reminder', body: 'Water the plants.' },
  ]), 'Reminder: Water the plants.');
});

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
        notification_sequence: 0,
        next_cursor: { created_at: '2026-01-01', id: 'new' },
      }
      : { notifications: [{ id: 'old' }], unread_count: 101, next_cursor: null };
  }, { unreadOnly: true, pageCount: Infinity });
  assert.deepEqual(result.notifications.map((entry) => entry.id), ['new', 'old']);
  assert.equal(result.unread_count, 101);
  assert.match(calls[1], /unread_only=true/);
  assert.match(calls[1], /before_id=new/);
});

test('incremental unread polling follows only new pages and keeps its cursor when empty', async () => {
  const calls = [];
  const result = await loadNewUnreadNotifications(async (path) => {
    calls.push(path);
    return calls.length === 1
      ? {
        notifications: [{ id: 'b', sequence: 2 }],
        next_sequence: 2,
        notification_sequence: 4,
      }
      : { notifications: [{ id: 'c', sequence: 3 }], next_sequence: null, notification_sequence: 4 };
  }, 1);
  assert.deepEqual(result.notifications.map((item) => item.id), ['b', 'c']);
  assert.equal(result.cursor, 4);
  assert.match(calls[0], /after_sequence=1/);
  assert.match(calls[1], /after_sequence=2/);

  const empty = await loadNewUnreadNotifications(async () => ({
    notifications: [], next_sequence: null, notification_sequence: 5,
  }), result.cursor);
  assert.equal(empty.cursor, 5);
});

test('incremental polling rejects invalid or non-advancing cursors', async () => {
  await assert.rejects(loadNewUnreadNotifications(async () => ({
    notifications: [{ id: 'old', sequence: 4 }],
    next_sequence: 4,
    notification_sequence: 4,
  }), 4), /invalid notification response/);
  await assert.rejects(loadNewUnreadNotifications(async () => ({
    notifications: [],
    next_sequence: 4,
    notification_sequence: 4,
  }), 4), /invalid notification response/);
});

test('a history selection is sent with every page, and all entries send none', async () => {
  const load = async (status) => {
    const calls = [];
    await loadHistoryPages(async (path) => {
      calls.push(path);
      return { occurrences: [{ id: 'a' }], next_cursor: { due_at: '2026-01-01', id: 'a' } };
    }, 2, status);
    return calls;
  };
  const missed = await load('missed');
  assert.equal(missed.length, 2);
  for (const path of missed) assert.match(path, /status=missed/);
  for (const path of await load('all')) assert.doesNotMatch(path, /status=/);
});

test('the Unread only filter hides notifications that have been read', async () => {
  const { visibleNotifications } = await import('../src/feeds.js');
  const unread = { id: 'n1', read_at: null };
  const read = { id: 'n2', read_at: '2026-12-20T09:00:00.000Z' };
  assert.deepEqual(visibleNotifications([unread, read], 'unread'), [unread]);
  assert.deepEqual(visibleNotifications([unread, read], 'all'), [unread, read]);
});

test('an open reminder due today offers Complete, and Snooze once due', async () => {
  const { reminderTaskActions } = await import('../src/feeds.js');
  const now = new Date('2026-12-20T15:00:00.000Z');
  const reminder = { id: 'n1', kind: 'reminder', occurrence_id: 'o1' };
  const due = {
    id: 't1', occurrence_id: 'o1', archived: false, timezone: 'UTC',
    due_at: '2026-12-20T14:50:00.000Z', occurrence_status: 'pending',
  };
  assert.deepEqual(reminderTaskActions(reminder, [due], now), { task: due, canSnooze: true });

  const later = { ...due, due_at: '2026-12-20T18:00:00.000Z' };
  assert.deepEqual(reminderTaskActions(reminder, [later], now), { task: later, canSnooze: false });

  // Finished, moved to another day, archived, or not a reminder: no buttons.
  assert.equal(reminderTaskActions(reminder, [], now), null);
  assert.equal(reminderTaskActions(reminder, [{ ...due, due_at: '2026-12-21T14:50:00.000Z' }], now), null);
  assert.equal(reminderTaskActions(reminder, [{ ...due, archived: true }], now), null);
  assert.equal(reminderTaskActions({ ...reminder, kind: 'schedule_adjustment' }, [due], now), null);
});
