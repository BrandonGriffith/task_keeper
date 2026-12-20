import assert from 'node:assert/strict';
import test from 'node:test';
import {
  documentTitleFor, openViewLoadOutcome, openViewName, sameNotifications, toastDurationMs,
} from '../src/hooks/useNotifications.js';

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

const { calendarDaysForMonth, calendarRangeForGrid, localCalendarDate } = await import('../src/calendarDates.js');

test('calendar grid covers whole weeks and the range spans it', () => {
  const grid = calendarDaysForMonth(localCalendarDate(2026, 1, 1));
  assert.equal(grid.length % 7, 0);
  assert.equal(grid[0].getDay(), 0);
  const range = calendarRangeForGrid(grid);
  assert.equal(range.startAt.getTime(), grid[0].getTime());
  assert.equal(range.endAt.getTime(), localCalendarDate(2026, 1, 1 + grid.length).getTime());
});

test('documentTitleFor keeps the unread prefix ahead of the page name', () => {
  assert.equal(documentTitleFor(0, ''), 'task_keeper');
  assert.equal(documentTitleFor(0, 'Calendar'), 'Calendar – task_keeper');
  assert.equal(documentTitleFor(3, 'History'), '(3) History – task_keeper');
  assert.equal(documentTitleFor(2, ''), '(2) task_keeper');
});

const { historyPollNeedsReload } = await import('../src/hooks/useHistory.js');

test('historyPollNeedsReload reloads unloaded history and changed first pages only', () => {
  const entry = { id: 'h1', status: 'completed' };
  const emptyPage = { occurrences: [], next_cursor: null };
  // Never loaded: reload even when the first page is empty, so History stops showing Loading.
  assert.equal(historyPollNeedsReload({ loaded: false, shown: [], shownNextCursor: null, firstPage: emptyPage }), true);
  assert.equal(historyPollNeedsReload({ loaded: true, shown: [], shownNextCursor: null, firstPage: emptyPage }), false);
  const page = { occurrences: [entry], next_cursor: null };
  assert.equal(historyPollNeedsReload({ loaded: true, shown: [entry], shownNextCursor: null, firstPage: page }), false);
  assert.equal(historyPollNeedsReload({ loaded: true, shown: [], shownNextCursor: null, firstPage: page }), true);
  assert.equal(historyPollNeedsReload({
    loaded: true,
    shown: [{ ...entry, status: 'missed' }],
    shownNextCursor: null,
    firstPage: page,
  }), true);
  // A changed cursor matters only when no older pages are shown beyond the first.
  const cursorPage = { occurrences: [entry], next_cursor: { id: 'h1' } };
  assert.equal(historyPollNeedsReload({ loaded: true, shown: [entry], shownNextCursor: null, firstPage: cursorPage }), true);
  assert.equal(historyPollNeedsReload({
    loaded: true,
    shown: [entry, { id: 'h2' }],
    shownNextCursor: null,
    firstPage: cursorPage,
  }), false);
});

test('openViewLoadOutcome clears the panel only when the open view applied data', () => {
  for (const view of ['tasks', 'history', 'notifications']) {
    assert.equal(openViewLoadOutcome({ view, applied: true }), 'loaded');
    // Superseded or skipped reloads (the refresh resolved without applying) report nothing.
    assert.equal(openViewLoadOutcome({ view, applied: false }), null);
    assert.equal(openViewLoadOutcome({ view }), null);
    // A failure brings back Retry only while the view has nothing to show.
    assert.equal(openViewLoadOutcome({ view, failed: true, viewLoaded: false }), 'failed');
    assert.equal(openViewLoadOutcome({ view, failed: true, viewLoaded: true }), null);
  }
  // Agenda reports through its own effect.
  assert.equal(openViewLoadOutcome({ view: 'agenda', applied: true }), null);
  assert.equal(openViewLoadOutcome({ view: 'agenda', failed: true }), null);
  // Calendar never clears the shared panel, but a failed task reload without tasks shows Retry.
  assert.equal(openViewLoadOutcome({ view: 'calendar', applied: true }), null);
  assert.equal(openViewLoadOutcome({ view: 'calendar', failed: true, viewLoaded: false }), 'failed');
  assert.equal(openViewLoadOutcome({ view: 'calendar', failed: true, viewLoaded: true }), null);
});

test('openViewName folds the Agenda section into the view key', () => {
  assert.equal(openViewName('agenda', 'calendar'), 'calendar');
  assert.equal(openViewName('agenda', 'agenda'), 'agenda');
  assert.equal(openViewName('history', 'calendar'), 'history');
});

test('long toasts such as reminders stay up long enough to read', () => {
  assert.equal(toastDurationMs('Task added.'), 3_200);
  const reminder = 'Reminder: “Water the plants” was due at 9:00 AM EST. Mark it complete or snooze it for 30 minutes.';
  assert.ok(toastDurationMs(reminder) > 7_000);
  assert.equal(toastDurationMs('x'.repeat(500)), 10_000);
});
