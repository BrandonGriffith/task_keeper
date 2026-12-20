export const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const dueFormatters = new Map();
export const dueZonedFormatters = new Map();
export const viewerTimeFormatters = new Map();
export const dateKeyFormatters = new Map();
export const agendaDateFormatters = new Map();
export const agendaTimeFormatters = new Map();
export const calendarTimeFormatters = new Map();
export const oneTimeDateFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeZone: 'UTC',
});
export const oneTimeTimeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'UTC',
});
export const notificationDateFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

export function formatterFor(cache, timezone, options, locale) {
  if (!cache.has(timezone)) {
    cache.set(timezone, new Intl.DateTimeFormat(locale, { ...options, timeZone: timezone }));
  }
  return cache.get(timezone);
}

export function localTimezone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export const monthNames = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

export function frequencyLabel(task) {
  if (task.frequency === 'once') return 'One time';
  if (task.frequency === 'weekly') return `Weekly · ${weekdays[task.weekly_day]}`;
  if (task.frequency === 'monthly') return `Monthly · day ${task.monthly_day}`;
  if (task.frequency === 'yearly') {
    const month = monthNames[task.yearly_month - 1];
    return month ? `Yearly · ${month} ${task.yearly_day}` : `Yearly · ${task.yearly_month}/${task.yearly_day}`;
  }
  return 'Daily';
}

export function filterTasksByQuery(tasks, query) {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return tasks;
  return tasks.filter((task) => (
    `${task.title ?? ''}\n${task.description ?? ''}`.toLowerCase().includes(normalizedQuery)
  ));
}

export function isForeignTimezone(timezone) {
  return Boolean(timezone) && timezone !== localTimezone();
}

// Shows the time in the task's own zone, naming the zone only when it differs from the viewer's.
export function formatDue(instant, timezone) {
  if (!instant) return 'No open occurrence';
  const foreign = isForeignTimezone(timezone);
  // dateStyle/timeStyle cannot be combined with timeZoneName, so spell out the same fields.
  const options = foreign
    ? {
      year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    }
    : { dateStyle: 'medium', timeStyle: 'short' };
  return formatterFor(foreign ? dueZonedFormatters : dueFormatters, timezone, options).format(new Date(instant));
}

// A saved HH:MM time, naming the task's zone only when it differs from the viewer's.
export function formatScheduleTime(time, timezone) {
  if (!time) return 'No open occurrence';
  const text = oneTimeTimeFormatter.format(new Date(`2000-01-01T${time.slice(0, 5)}:00.000Z`));
  return isForeignTimezone(timezone) ? `${text} (${timezone})` : text;
}

export function formatOneTimeSchedule(date, time, timezone) {
  if (!date || !time) return 'No open occurrence';
  return `${oneTimeDateFormatter.format(new Date(`${date}T00:00:00.000Z`))} · ${formatScheduleTime(time, timezone)}`;
}

export function dateKeyInTimezone(instant, timezone) {
  const values = Object.fromEntries(
    formatterFor(dateKeyFormatters, timezone, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }, 'en')
      .formatToParts(instant)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, Number(part.value)]),
  );
  return values.year * 10_000 + values.month * 100 + values.day;
}

export function formatAgendaDate(instant, timezone) {
  return formatterFor(agendaDateFormatters, timezone, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(instant);
}

// Agenda and Calendar group items by the viewer's local day, so they show viewer-local times.
// When the task lives in another zone its own time is appended for reference.
export function formatAgendaTime(instant, timezone) {
  const viewerZone = localTimezone();
  const date = new Date(instant);
  const local = formatterFor(agendaTimeFormatters, viewerZone, {
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(date);
  if (!isForeignTimezone(timezone)) return local;
  const taskTime = formatterFor(viewerTimeFormatters, timezone, {
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(date);
  return `${local} (${taskTime} task time)`;
}

export function formatCalendarTime(instant) {
  return formatterFor(calendarTimeFormatters, localTimezone(), {
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(instant));
}

// How a History entry ended. A task completed after being marked missed is a success, so only
// the label (not the missed icon or color) says it was late.
export function historyOutcome({ status, missed_at: missedAt }) {
  if (status === 'completed') return { missed: false, label: missedAt ? 'Completed late' : 'Completed' };
  if (status === 'missed') return { missed: true, label: 'Missed' };
  return { missed: false, label: 'Upcoming' };
}

// Snoozing again extends the current snooze, and a snooze never runs past the due day, so the
// confirmation names the actual time instead of assuming 30 minutes.
export function snoozeMessage(snoozedUntil, now = new Date()) {
  if (!snoozedUntil) return 'Reminder snoozed.';
  const until = new Date(snoozedUntil);
  const day = localDateKey(until) === localDateKey(now)
    ? ''
    : ` on ${new Intl.DateTimeFormat(undefined, { weekday: 'long' }).format(until)}`;
  return `Reminder snoozed until ${formatCalendarTime(until)}${day}.`;
}

export function localCalendarDate(year, monthIndex, day) {
  const date = new Date(0);
  date.setFullYear(year, monthIndex, day);
  date.setHours(0, 0, 0, 0);
  return date;
}

export function calendarDaysForMonth(month) {
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const firstDay = localCalendarDate(year, monthIndex, 1).getDay();
  const daysInMonth = localCalendarDate(year, monthIndex + 1, 0).getDate();
  const dayCount = Math.ceil((firstDay + daysInMonth) / 7) * 7;

  return Array.from(
    { length: dayCount },
    (_value, index) => localCalendarDate(year, monthIndex, index - firstDay + 1),
  );
}

// YYYY-MM-DD for an instant in a timezone (the format date inputs use).
export function dateStringInTimezone(instant, timezone) {
  const key = String(dateKeyInTimezone(instant, timezone)).padStart(8, '0');
  return `${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6, 8)}`;
}

export function localDateKey(date) {
  return date.getFullYear() * 10_000 + (date.getMonth() + 1) * 100 + date.getDate();
}

export function localDateString(date) {
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function localMonthString(date) {
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

// "Today" or "Tomorrow" for a viewer-local date key (see localDateKey), otherwise null.
export function relativeDayLabel(dateKey, now = new Date()) {
  if (dateKey === localDateKey(now)) return 'Today';
  const tomorrow = localCalendarDate(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return dateKey === localDateKey(tomorrow) ? 'Tomorrow' : null;
}

export function groupAgendaOccurrences(occurrences) {
  const viewerTimezone = localTimezone();
  const groups = new Map();
  const sorted = [...occurrences].sort((left, right) => (
    new Date(left.due_at) - new Date(right.due_at) || left.id.localeCompare(right.id)
  ));

  for (const occurrence of sorted) {
    const dueAt = new Date(occurrence.due_at);
    const dateKey = dateKeyInTimezone(dueAt, viewerTimezone);
    if (!groups.has(dateKey)) {
      groups.set(dateKey, {
        dateKey,
        label: formatAgendaDate(dueAt, viewerTimezone),
        occurrences: [],
      });
    }
    groups.get(dateKey).occurrences.push(occurrence);
  }

  return [...groups.values()];
}

// Notes this long are clamped on task cards behind a Show more button.
export function isLongNote(text) {
  return Boolean(text) && (text.length > 320 || text.split('\n').length > 4);
}

// "96/120" once a field is within 20% of its limit; null before that.
export function characterCountText(value, max) {
  const length = value?.length ?? 0;
  return length >= max * 0.8 ? `${length}/${max}` : null;
}
