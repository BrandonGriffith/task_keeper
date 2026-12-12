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

  saveViewPreference('user-a', view, getStorage);
  assert.deepEqual(readViewPreference('user-a', getStorage), view);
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

  assert.deepEqual(readViewPreference('user-a', getStorage), {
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

  const view = readViewPreference('user-a', getStorage);
  assert.equal(view.calendarMonth, null);
  assert.equal(view.calendarSelectedDate, null);
});

test('saved view is scoped to the signed-in user', () => {
  const store = new Map();
  const getStorage = () => ({
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => { store.set(key, value); },
  });
  saveViewPreference('user-a', {
    tab: 'agenda',
    agendaSection: 'calendar',
    calendarMonth: '2026-12',
    calendarSelectedDate: '2026-12-26',
    showArchived: true,
  }, getStorage);

  const other = readViewPreference('user-b', getStorage);
  assert.equal(other.tab, 'tasks');
  assert.equal(other.calendarSelectedDate, null);
  assert.equal(other.showArchived, false);
  assert.equal(readViewPreference(null, getStorage).tab, 'tasks');
  assert.equal(readViewPreference('user-a', getStorage).tab, 'agenda');
});
