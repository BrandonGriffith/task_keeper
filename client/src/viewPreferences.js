const viewPreferenceKeyPrefix = 'task_keeper_active_view';

function viewPreferenceKey(userId) {
  return `${viewPreferenceKeyPrefix}:${userId}`;
}
const validTabs = new Set(['tasks', 'agenda', 'history', 'notifications']);
const validAgendaSections = new Set(['agenda', 'calendar']);

function isValidMonth(value) {
  return typeof value === 'string'
    && /^\d{4}-(0[1-9]|1[0-2])$/.test(value)
    && Number(value.slice(0, 4)) >= 1;
}

function isValidDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  if (Number(value.slice(0, 4)) < 1) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function defaultViewPreference() {
  return {
    tab: 'tasks',
    agendaSection: 'agenda',
    calendarMonth: null,
    calendarSelectedDate: null,
    showArchived: false,
  };
}

export function readViewPreference(userId, getStorage = () => window.sessionStorage) {
  if (!userId) return defaultViewPreference();
  try {
    const saved = getStorage().getItem(viewPreferenceKey(userId));
    if (!saved) return defaultViewPreference();

    const value = JSON.parse(saved);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return defaultViewPreference();
    }

    return {
      tab: validTabs.has(value.tab) ? value.tab : 'tasks',
      agendaSection: validAgendaSections.has(value.agendaSection) ? value.agendaSection : 'agenda',
      calendarMonth: isValidMonth(value.calendarMonth) ? value.calendarMonth : null,
      calendarSelectedDate: isValidDate(value.calendarSelectedDate) ? value.calendarSelectedDate : null,
      showArchived: value.showArchived === true,
    };
  } catch (error) {
    console.error('Could not read saved active view.', error);
    return defaultViewPreference();
  }
}

export function saveViewPreference(userId, view, getStorage = () => window.sessionStorage) {
  if (!userId) return;
  try {
    getStorage().setItem(viewPreferenceKey(userId), JSON.stringify(view));
  } catch (error) {
    console.error('Could not save active view.', error);
  }
}
