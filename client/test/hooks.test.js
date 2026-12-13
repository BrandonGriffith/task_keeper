import assert from 'node:assert/strict';
import test from 'node:test';
import { documentTitleFor, sameNotifications } from '../src/hooks/useNotifications.js';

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
