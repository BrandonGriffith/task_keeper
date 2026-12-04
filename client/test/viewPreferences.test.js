import assert from 'node:assert/strict';
import test from 'node:test';
import { readViewPreference, saveViewPreference } from '../src/viewPreferences.js';

test('active view preference preserves the selected page and calendar position', () => {
  let savedView = null;
  const getStorage = () => ({
    getItem: () => savedView,
    setItem: (_key, value) => { savedView = value; },
  });
  const view = {
    tab: 'agenda',
    agendaSection: 'calendar',
    calendarMonth: '2026-12',
    calendarSelectedDate: '2026-12-26',
    showArchived: true,
  };

  saveViewPreference(view, getStorage);
  assert.deepEqual(readViewPreference(getStorage), view);
});

test('invalid saved view values fall back to safe defaults', () => {
  const getStorage = () => ({
    getItem: () => JSON.stringify({
      tab: 'unknown',
      agendaSection: 'unknown',
      calendarMonth: '2026-13',
      calendarSelectedDate: '2026-02-30',
      showArchived: 'yes',
    }),
  });

  assert.deepEqual(readViewPreference(getStorage), {
    tab: 'tasks',
    agendaSection: 'agenda',
    calendarMonth: null,
    calendarSelectedDate: null,
    showArchived: false,
  });
});

test('saved calendar values reject year zero', () => {
  const getStorage = () => ({
    getItem: () => JSON.stringify({
      calendarMonth: '0000-01',
      calendarSelectedDate: '0000-01-01',
    }),
  });

  const view = readViewPreference(getStorage);
  assert.equal(view.calendarMonth, null);
  assert.equal(view.calendarSelectedDate, null);
});
