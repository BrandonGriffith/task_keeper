import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  api as rawApi,
  createAuthenticatedApi,
  friendlyErrorMessage,
  refreshAfterMutation,
} from './api.js';
import {
  foregroundReminderToast,
  loadHistoryPages,
  loadNewUnreadNotifications,
  loadNotificationPages,
} from './feeds.js';
import {
  applicationServerKeyFromBase64Url,
  removeCurrentPushSubscription,
  signOutWithPushCleanup,
  unsubscribeCurrentPushSubscription,
} from './push.js';
import { createSessionGuard } from './sessionGuard.js';
import {
  shouldShowBackgroundPushControls,
  shouldShowBrowserAlertsSetup,
} from './notificationSettings.js';
import { applyTheme, readThemePreference, saveThemePreference } from './theme.js';
import { readUserEmailVisibility, saveUserEmailVisibility } from './userPreferences.js';
import { readViewPreference, saveViewPreference } from './viewPreferences.js';

const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const authRetryDelaysMs = [250, 500, 1000, 2000, 4000];
const dueFormatters = new Map();
const dateKeyFormatters = new Map();
const agendaDateFormatters = new Map();
const agendaTimeFormatters = new Map();
const calendarTimeFormatters = new Map();
const oneTimeDateFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeZone: 'UTC',
});
const oneTimeTimeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'UTC',
});
const notificationDateFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

function formatterFor(cache, timezone, options, locale) {
  if (!cache.has(timezone)) {
    cache.set(timezone, new Intl.DateTimeFormat(locale, { ...options, timeZone: timezone }));
  }
  return cache.get(timezone);
}

function localTimezone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function frequencyLabel(task) {
  if (task.frequency === 'once') return 'One time';
  if (task.frequency === 'weekly') return `Weekly · ${weekdays[task.weekly_day]}`;
  if (task.frequency === 'monthly') return `Monthly · day ${task.monthly_day}`;
  if (task.frequency === 'yearly') return `Yearly · ${task.yearly_month}/${task.yearly_day}`;
  return 'Daily';
}

export function filterTasksByQuery(tasks, query) {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return tasks;
  return tasks.filter((task) => (
    `${task.title ?? ''}\n${task.description ?? ''}`.toLowerCase().includes(normalizedQuery)
  ));
}

function formatDue(instant, timezone) {
  if (!instant) return 'No open occurrence';
  return formatterFor(dueFormatters, timezone, {
    timeZone: timezone,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(instant));
}

function formatOneTimeSchedule(date, time) {
  if (!date || !time) return 'No open occurrence';
  return `${oneTimeDateFormatter.format(new Date(`${date}T00:00:00.000Z`))} · ${
    oneTimeTimeFormatter.format(new Date(`2000-01-01T${time}:00.000Z`))
  }`;
}

function dateKeyInTimezone(instant, timezone) {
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

function formatAgendaDate(instant, timezone) {
  return formatterFor(agendaDateFormatters, timezone, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(instant);
}

function formatAgendaTime(instant, timezone) {
  return formatterFor(agendaTimeFormatters, timezone, {
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(instant));
}

function formatCalendarTime(instant, timezone) {
  return formatterFor(calendarTimeFormatters, timezone, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(instant));
}

function localCalendarDate(year, monthIndex, day) {
  const date = new Date(0);
  date.setFullYear(year, monthIndex, day);
  date.setHours(0, 0, 0, 0);
  return date;
}

function calendarDaysForMonth(month) {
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

function localDateKey(date) {
  return date.getFullYear() * 10_000 + (date.getMonth() + 1) * 100 + date.getDate();
}

function localDateString(date) {
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function localMonthString(date) {
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function groupAgendaOccurrences(occurrences) {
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

export function CalendarView({
  month,
  occurrences,
  tasks = [],
  onMonthChange,
  onGoToToday,
  onEdit,
  onComplete,
  onSnooze,
  onArchive,
  onRestore,
  onDelete,
  onCreateTask,
  selectedDate: selectedDateProp,
  onSelectedDateChange,
  now = new Date(),
}) {
  const days = calendarDaysForMonth(month);
  const timezone = localTimezone();
  const todayKey = dateKeyInTimezone(now, timezone);
  const [internalSelectedDate, setInternalSelectedDate] = useState(null);
  const selectedDate = selectedDateProp === undefined ? internalSelectedDate : selectedDateProp;
  const setSelectedDate = onSelectedDateChange ?? setInternalSelectedDate;
  const tasksById = new Map(tasks.map((task) => [task.id, task]));
  const eventsByDay = new Map();
  for (const occurrence of occurrences) {
    const task = tasksById.get(occurrence.task_id) ?? null;
    const isOpenOccurrence = task?.occurrence_id
      && task.due_at
      && new Date(task.due_at).getTime() === new Date(occurrence.due_at).getTime();
    const calendarTask = {
      ...occurrence,
      task,
      open_occurrence_id: isOpenOccurrence ? task.occurrence_id : null,
      open_occurrence_status: isOpenOccurrence ? task.occurrence_status : null,
      open_snoozed_until: isOpenOccurrence ? task.snoozed_until : null,
    };
    const dateKey = dateKeyInTimezone(new Date(occurrence.due_at), timezone);
    if (!eventsByDay.has(dateKey)) eventsByDay.set(dateKey, []);
    eventsByDay.get(dateKey).push(calendarTask);
  }
  const monthLabel = new Intl.DateTimeFormat(undefined, {
    month: 'long',
    year: 'numeric',
  }).format(month);
  const firstSupportedMonth = month.getFullYear() === 1 && month.getMonth() === 0;
  const lastSupportedMonth = month.getFullYear() === 9999 && month.getMonth() === 11;
  const weekdayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  function navigateMonth(offset) {
    setSelectedDate(null);
    onMonthChange(offset);
  }

  function goToToday() {
    setSelectedDate(localDateString(now));
    onGoToToday();
  }

  if (selectedDate) {
    const [year, month, day] = selectedDate.split('-').map(Number);
    const selectedDay = localCalendarDate(year, month - 1, day);
    const dayOccurrences = eventsByDay.get(dateKeyInTimezone(selectedDay, timezone)) ?? [];
    return (
      <CalendarDayView
        date={selectedDay}
        occurrences={dayOccurrences}
        onBack={() => setSelectedDate(null)}
        onEdit={onEdit}
        onComplete={onComplete}
        onSnooze={onSnooze}
        onArchive={onArchive}
        onRestore={onRestore}
        onDelete={onDelete}
        onCreateTask={onCreateTask}
      />
    );
  }

  return (
    <section className="calendar-panel" aria-label={`${monthLabel} task calendar`}>
      <div className="calendar-toolbar">
        <div className="calendar-month-navigation">
          <button
            type="button"
            className="quiet-button calendar-nav-button"
            aria-label="Previous month"
            disabled={firstSupportedMonth}
            onClick={() => navigateMonth(-1)}
          >
            ‹
          </button>
          <h2 aria-live="polite">{monthLabel}</h2>
          <button
            type="button"
            className="quiet-button calendar-nav-button"
            aria-label="Next month"
            disabled={lastSupportedMonth}
            onClick={() => navigateMonth(1)}
          >
            ›
          </button>
        </div>
        <button type="button" className="text-button calendar-today-button" onClick={goToToday}>
          Today
        </button>
      </div>
      {occurrences.length === 0 && (
        <p className="muted calendar-empty-note">No tasks are scheduled in these calendar dates.</p>
      )}
      <div className="calendar-grid">
        <div className="calendar-weekdays" aria-hidden="true">
          {weekdayLabels.map((weekday) => <span key={weekday}>{weekday}</span>)}
        </div>
        <div className="calendar-days">
          {days.map((day) => {
            const dateKey = localDateKey(day);
            const dayOccurrences = eventsByDay.get(dateKeyInTimezone(day, timezone)) ?? [];
            const inMonth = day.getMonth() === month.getMonth()
              && day.getFullYear() === month.getFullYear();
            const isToday = dateKeyInTimezone(day, timezone) === todayKey;
            const isSupportedDate = day.getFullYear() >= 1 && day.getFullYear() <= 9999;
            const dayLabel = formatAgendaDate(day, timezone);
            return (
              <button
                type="button"
                className={`calendar-day ${inMonth ? '' : 'calendar-day-outside'} ${isToday ? 'calendar-day-today' : ''}`}
                key={dateKey}
                aria-label={`View tasks for ${dayLabel}${dayOccurrences.length
                  ? `: ${dayOccurrences.map((occurrence) => occurrence.title).join(', ')}`
                  : ': no tasks'}`}
                disabled={!isSupportedDate}
                onClick={() => setSelectedDate(localDateString(day))}
              >
                <span className="calendar-day-heading">
                  <time dateTime={localDateString(day)}>{day.getDate()}</time>
                  {isToday && <span>Today</span>}
                </span>
                {dayOccurrences.length > 0 && (
                  <span className="calendar-events">
                    {dayOccurrences.map((occurrence) => {
                      const dueAt = new Date(occurrence.due_at);
                      return (
                        <span
                          className="calendar-event"
                          key={occurrence.id}
                          title={`${occurrence.title} · ${formatAgendaTime(dueAt, occurrence.timezone)}`}
                          aria-label={`${occurrence.title}, ${formatAgendaTime(dueAt, occurrence.timezone)}`}
                        >
                          <time dateTime={dueAt.toISOString()}>
                            {formatCalendarTime(dueAt, occurrence.timezone)}
                          </time>
                          <span>{occurrence.title}</span>
                          {occurrence.date_adjusted && (
                            <small className="calendar-event-adjusted">Adjusted</small>
                          )}
                        </span>
                      );
                    })}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}

export function CalendarDayView({
  date,
  occurrences,
  onBack,
  onEdit,
  onComplete,
  onSnooze,
  onArchive,
  onRestore,
  onDelete,
  onCreateTask,
}) {
  const timezone = localTimezone();
  const label = formatAgendaDate(date, timezone);
  return (
    <section className="calendar-day-view" aria-label={`${label} tasks`}>
      <button
        type="button"
        className="text-button calendar-back-button"
        onClick={onBack}
      >
        ← Back to calendar
      </button>
      <div className="calendar-day-view-header">
        <div className="calendar-day-view-copy">
          <p className="eyebrow">Tasks for this day</p>
          <h2>{label}</h2>
          <p className="muted">
            {occurrences.length} {occurrences.length === 1 ? 'task' : 'tasks'} scheduled
          </p>
        </div>
        <button
          type="button"
          className="primary-button add-button"
          onClick={() => onCreateTask(localDateString(date))}
        >
          ＋ New task
        </button>
      </div>
      {occurrences.length > 0 ? (
        <div className="calendar-day-task-list">
          {occurrences.map((occurrence) => {
            if (occurrence.task) {
              return (
                <TaskCard
                  key={occurrence.id}
                  task={{
                    ...occurrence.task,
                    due_at: occurrence.due_at,
                    occurrence_id: occurrence.open_occurrence_id,
                    occurrence_status: occurrence.open_occurrence_status,
                    snoozed_until: occurrence.open_snoozed_until,
                    date_adjusted: occurrence.date_adjusted,
                  }}
                  showDisabledComplete
                  onEdit={() => onEdit(occurrence.task)}
                  onComplete={onComplete}
                  onSnooze={onSnooze}
                  onArchive={onArchive}
                  onRestore={onRestore}
                  onDelete={onDelete}
                />
              );
            }
            const dueAt = new Date(occurrence.due_at);
            return (
              <article className="calendar-day-task" key={occurrence.id}>
                <time dateTime={dueAt.toISOString()}>
                  {formatAgendaTime(dueAt, occurrence.timezone)}
                </time>
                <div className="calendar-day-task-copy">
                  <h3>{occurrence.title}</h3>
                  {occurrence.date_adjusted && (
                    <p>Moved to this month’s last day.</p>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <div className="empty-state calendar-day-empty">
          <h2>No tasks scheduled</h2>
          <p>There are no tasks on this date.</p>
        </div>
      )}
    </section>
  );
}

function sameNotifications(current, next) {
  return current.length === next.length && current.every((notification, index) => {
    const candidate = next[index];
    return notification.id === candidate.id
      && notification.occurrence_id === candidate.occurrence_id
      && notification.kind === candidate.kind
      && notification.title === candidate.title
      && notification.body === candidate.body
      && notification.read_at === candidate.read_at
      && notification.created_at === candidate.created_at;
  });
}

function ThemeFooter({ darkMode, onThemeChange }) {
  return (
    <footer className="theme-footer">
      <label className="theme-switch">
        <span>Dark mode</span>
        <input
          type="checkbox"
          role="switch"
          checked={darkMode}
          onChange={(event) => onThemeChange(event.target.checked)}
        />
        <span className="theme-switch-track" aria-hidden="true" />
      </label>
    </footer>
  );
}

function AuthScreen({
  onSignedIn,
  darkMode,
  onThemeChange,
  startupError,
  onRetryStartup,
  onClearStartupError,
}) {
  const [mode, setMode] = useState('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setError('');
    onClearStartupError();
    if (mode === 'signup' && new TextEncoder().encode(password).length > 72) {
      setError('Password cannot exceed 72 UTF-8 bytes.');
      return;
    }
    setBusy(true);
    try {
      const result = await rawApi(`/auth/${mode === 'signup' ? 'register' : 'login'}`, {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      onSignedIn(result.user);
    } catch (cause) {
      setError(friendlyErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-shell">
      <div className="auth-card">
        <div className="brand-mark">t</div>
        <p className="eyebrow">A little more intentional</p>
        <h1>task_keeper</h1>
        <p className="muted">Keep the things you plan from slipping through the cracks.</p>
        <form onSubmit={submit} className="stack-form">
          <label>
            Email
            <input
              autoComplete="email"
              type="email"
              required
              maxLength="254"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>
          <label>
            Password
            <input
              autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
              type="password"
              minLength="10"
              maxLength="128"
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            {mode === 'signup' && (
              <small>Use at least 10 characters and no more than 72 UTF-8 bytes.</small>
            )}
          </label>
          {startupError && (
            <>
              <p className="error-message" role="alert">{startupError}</p>
              <button type="button" className="text-button" onClick={onRetryStartup}>
                Retry connection
              </button>
            </>
          )}
          {error && <p className="error-message" role="alert">{error}</p>}
          <button className="primary-button" disabled={busy}>
            {busy ? 'Please wait…' : mode === 'signup' ? 'Create account' : 'Sign in'}
          </button>
        </form>
        <p className="auth-switch">
          {mode === 'signup' ? 'Already have an account?' : 'New to task_keeper?'}
          {' '}
          <button
            type="button"
            className="text-button"
            onClick={() => {
              setMode(mode === 'signup' ? 'login' : 'signup');
              setError('');
            }}
          >
            {mode === 'signup' ? 'Sign in' : 'Create an account'}
          </button>
        </p>
      </div>
      <ThemeFooter darkMode={darkMode} onThemeChange={onThemeChange} />
    </main>
  );
}

function defaultTaskSchedule(now = new Date()) {
  const suggested = new Date(now.getTime() + 10 * 60_000);
  const yearlyDateIsLeapDay = suggested.getMonth() === 1 && suggested.getDate() === 29;
  return {
    dueDate: `${suggested.getFullYear()}-${String(suggested.getMonth() + 1).padStart(2, '0')}-${String(suggested.getDate()).padStart(2, '0')}`,
    dueTime: `${String(suggested.getHours()).padStart(2, '0')}:${String(suggested.getMinutes()).padStart(2, '0')}`,
    weeklyDay: suggested.getDay(),
    monthlyDay: suggested.getDate(),
    yearlyMonth: yearlyDateIsLeapDay ? 3 : suggested.getMonth() + 1,
    yearlyDay: yearlyDateIsLeapDay ? 1 : suggested.getDate(),
  };
}

export function TaskForm({ task, onClose, onSave, initialFrequency = 'daily', initialDueDate }) {
  const dialogRef = useRef(null);
  const previousFocus = useRef(document.activeElement);
  const [busy, setBusy] = useState(false);
  const closeRef = useRef(onClose);
  closeRef.current = () => {
    if (!busy) onClose();
  };
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const focusable = () => [...dialog.querySelectorAll(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])',
    )].filter((element) => element.getClientRects().length);
    dialog.querySelector('input')?.focus();
    // Make everything outside the dialog inert and hidden from assistive technology.
    const hidden = [];
    for (let node = dialog.parentElement; node && node !== document.body; node = node.parentElement) {
      for (const sibling of node.parentElement?.children ?? []) {
        if (sibling === node || sibling.matches('script, [role="status"]')) continue;
        hidden.push([sibling, sibling.inert, sibling.getAttribute('aria-hidden')]);
        sibling.inert = true;
        sibling.setAttribute('aria-hidden', 'true');
      }
    }
    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeRef.current();
      } else if (event.key === 'Tab') {
        const elements = focusable();
        if (!elements.length) {
          event.preventDefault();
          return;
        }
        const first = elements[0];
        const last = elements[elements.length - 1];
        if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
          event.preventDefault();
          first.focus();
        }
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      for (const [element, wasInert, ariaHidden] of hidden) {
        element.inert = wasInert;
        if (ariaHidden === null) element.removeAttribute('aria-hidden');
        else element.setAttribute('aria-hidden', ariaHidden);
      }
      if (previousFocus.current?.isConnected) previousFocus.current.focus();
    };
  }, []);
  useLayoutEffect(() => {
    if (busy) dialogRef.current?.focus();
  }, [busy]);
  // Freeze "now" while the dialog is open so defaults and min date don't shift mid-edit.
  const openedAt = useRef(null);
  if (openedAt.current === null) openedAt.current = new Date();
  const now = openedAt.current;
  const defaults = defaultTaskSchedule(now);
  const monthLength = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const [form, setForm] = useState(() => ({
    title: task?.title ?? '',
    description: task?.description ?? '',
    frequency: task?.frequency ?? initialFrequency,
    dueDate: task?.due_date ?? initialDueDate ?? defaults.dueDate,
    dueTime: task?.due_time?.slice(0, 5) ?? defaults.dueTime,
    timezone: task?.timezone ?? localTimezone(),
    weeklyDay: task?.weekly_day ?? defaults.weeklyDay,
    monthlyDay: task?.monthly_day ?? Math.min(defaults.monthlyDay, monthLength),
    yearlyMonth: task?.yearly_month ?? defaults.yearlyMonth,
    yearlyDay: task?.yearly_day ?? defaults.yearlyDay,
  }));
  const [error, setError] = useState('');
  const today = dateKeyInTimezone(now, form.timezone);
  const yearDays = new Date(2000, form.yearlyMonth, 0).getDate();
  const allowedYearDays = form.yearlyMonth === 2 ? Math.min(yearDays, 28) : yearDays;

  function changeFrequency(nextFrequency) {
    setForm((current) => ({
      ...current,
      frequency: nextFrequency,
      yearlyDay: Math.min(current.yearlyDay, allowedYearDays),
    }));
  }

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    const payload = {
      title: form.title,
      description: form.description,
      frequency: form.frequency,
      ...(form.frequency === 'once' ? { dueDate: form.dueDate } : {}),
      dueTime: form.dueTime,
      timezone: form.timezone,
      ...(form.frequency === 'weekly' ? { weeklyDay: Number(form.weeklyDay) } : {}),
      ...(form.frequency === 'monthly' ? { monthlyDay: Number(form.monthlyDay) } : {}),
      ...(form.frequency === 'yearly'
        ? { yearlyMonth: Number(form.yearlyMonth), yearlyDay: Number(form.yearlyDay) }
        : {}),
    };
    try {
      await onSave(payload);
      onClose();
    } catch (cause) {
      setError(friendlyErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) closeRef.current();
    }}>
      <section ref={dialogRef} className="modal-card" role="dialog" aria-modal="true" aria-labelledby="task-form-title" aria-describedby={error ? 'task-form-error' : undefined} aria-busy={busy} tabIndex="-1">
        <div className="modal-heading">
          <div>
            <p className="eyebrow">{task ? 'Update your routine' : 'Make room for what matters'}</p>
            <h2 id="task-form-title">{task ? 'Edit task' : 'New task'}</h2>
          </div>
          <button className="icon-button" aria-label="Close" disabled={busy} onClick={onClose}>×</button>
        </div>
        <form className="stack-form" onSubmit={submit} aria-describedby={error ? 'task-form-error' : undefined}>
          <fieldset className="task-form-fields" disabled={busy}>
            <label>
              Task name
              <input
                autoFocus
                required
                maxLength="120"
                value={form.title}
                onChange={(event) => setForm({ ...form, title: event.target.value })}
                placeholder="e.g. Water the plants"
              />
            </label>
            <label>
              Notes <span className="optional">(optional)</span>
              <textarea
                rows="3"
                maxLength="2000"
                value={form.description}
                onChange={(event) => setForm({ ...form, description: event.target.value })}
              />
            </label>
            <div className="form-row">
              <label>
                Repeats
                <select value={form.frequency} onChange={(event) => changeFrequency(event.target.value)}>
                  <option value="once">Doesn't repeat</option>
                  <option value="daily">Every day</option>
                  <option value="weekly">Every week</option>
                  <option value="monthly">Every month</option>
                  <option value="yearly">Every year</option>
                </select>
              </label>
              <label>
                Due time
                <input
                  type="time"
                  required
                  value={form.dueTime}
                  onChange={(event) => setForm({ ...form, dueTime: event.target.value })}
                />
                {!task && form.frequency !== 'once' && (
                  <small>
                    Defaults to 10 minutes from now. The first occurrence is today if this time
                    has not passed; otherwise, it starts at the next scheduled time.
                  </small>
                )}
              </label>
            </div>
            {form.frequency === 'once' && (
              <label>
                Due date
                <input
                  type="date"
                  required
                  min={!task && !initialDueDate ? today : undefined}
                  value={form.dueDate}
                  onChange={(event) => setForm({ ...form, dueDate: event.target.value })}
                />
                <small>This task is scheduled once and will not repeat.</small>
              </label>
            )}
            {form.frequency === 'weekly' && (
              <label>
                Due weekday
                <select
                  value={form.weeklyDay}
                  onChange={(event) => setForm({ ...form, weeklyDay: Number(event.target.value) })}
                >
                  {weekdays.map((day, index) => <option key={day} value={index}>{day}</option>)}
                </select>
              </label>
            )}
            {form.frequency === 'monthly' && (
              <label>
                Day of month
                <select
                  required
                  value={form.monthlyDay}
                  onChange={(event) => setForm({ ...form, monthlyDay: Number(event.target.value) })}
                >
                  {Array.from({ length: 31 }, (_, index) => index + 1)
                    .map((day) => <option key={day} value={day}>{day}</option>)}
                </select>
                <small>
                  In a shorter month, the task moves to its last day and a notice is added.
                </small>
              </label>
            )}
            {form.frequency === 'yearly' && (
              <div className="form-row">
                <label>
                  Month
                  <select
                    value={form.yearlyMonth}
                    onChange={(event) => {
                      const yearlyMonth = Number(event.target.value);
                      const maxDays = yearlyMonth === 2
                        ? 28
                        : new Date(2000, yearlyMonth, 0).getDate();
                      setForm({
                        ...form,
                        yearlyMonth,
                        yearlyDay: Math.min(form.yearlyDay, maxDays),
                      });
                    }}
                  >
                    {Array.from({ length: 12 }, (_, index) => (
                      <option key={index + 1} value={index + 1}>
                        {new Date(2000, index, 1).toLocaleString(undefined, { month: 'long' })}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Day
                  <select
                    value={form.yearlyDay}
                    onChange={(event) => setForm({ ...form, yearlyDay: Number(event.target.value) })}
                  >
                    {Array.from({ length: allowedYearDays }, (_, index) => index + 1)
                      .map((day) => <option key={day} value={day}>{day}</option>)}
                  </select>
                </label>
              </div>
            )}
          </fieldset>
          <p className="timezone-note">
            Times follow this task's timezone: <strong>{form.timezone}</strong>
          </p>
          {error && <p id="task-form-error" className="error-message" role="alert">{error}</p>}
          <div className="form-actions">
            <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>Cancel</button>
            <button className="primary-button" disabled={busy}>
              {busy ? 'Saving…' : task ? 'Save changes' : 'Create task'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

export function TaskCard({
  task,
  onEdit,
  onComplete,
  onSnooze,
  onArchive,
  onRestore,
  onDelete,
  showDisabledComplete = false,
}) {
  const isOpen = Boolean(task.occurrence_id);
  const dueNow = task.due_at && new Date(task.due_at) <= new Date();
  const dueDay = task.due_at && task.timezone
    ? dateKeyInTimezone(new Date(task.due_at), task.timezone)
    : null;
  const canComplete = dueDay !== null
    && dueDay === dateKeyInTimezone(new Date(), task.timezone);
  const isMissed = task.occurrence_status === 'missed';
  const isSnoozed = task.snoozed_until && new Date(task.snoozed_until) > new Date();
  const dueLabel = isSnoozed
    ? 'Snoozed until'
    : isMissed ? 'Missed occurrence'
      : isOpen ? 'Next due'
        : task.frequency === 'once'
          ? task.one_time_completed_at ? 'Completed' : task.next_due_at ? 'Scheduled for' : 'No upcoming occurrence'
          : 'Schedule';
  const displayedDue = isSnoozed ? task.snoozed_until : task.due_at;
  const dueText = task.frequency === 'once' && !isOpen
    ? formatOneTimeSchedule(task.due_date, task.due_time)
    : formatDue(displayedDue, task.timezone);
  return (
    <article className={`task-card ${isMissed ? 'task-card-missed' : ''}`}>
      <div className="task-card-top">
        <div className="task-title-wrap">
          <span className={`status-dot ${isMissed ? 'status-dot-missed' : ''}`} />
          <div>
            <h3>{task.title}</h3>
            <p className="task-meta">{frequencyLabel(task)}</p>
          </div>
        </div>
        <button className="quiet-button" onClick={() => onEdit(task)} disabled={task.archived}>
          Edit
        </button>
      </div>
      {task.description && <p className="task-description">{task.description}</p>}
      <div className="task-card-bottom">
        <div>
          <p className="due-label">{dueLabel}</p>
          <p className="due-date">{dueText}</p>
          {task.date_adjusted && (
            <p className="adjustment-note">Moved to this month’s last day; see notification history.</p>
          )}
        </div>
        <div className="task-actions">
          {!task.archived && (isOpen || showDisabledComplete) && (
            <>
              <button
                className="secondary-button small-button"
                onClick={() => onComplete(task.occurrence_id)}
                disabled={!isOpen || !canComplete}
              >
                Complete
              </button>
              {isOpen && (isMissed || dueNow) && canComplete && (
                <button className="quiet-button" onClick={() => onSnooze(task.occurrence_id)}>
                  Snooze 30m
                </button>
              )}
            </>
          )}
          {task.archived ? (
            <>
              <button className="quiet-button" onClick={() => onRestore(task.id)}>Restore</button>
              <button className="quiet-button danger-button" onClick={() => onDelete(task)}>Delete permanently</button>
            </>
          ) : <button className="quiet-button danger-button" onClick={() => onArchive(task.id)}>Archive</button>}
        </div>
      </div>
    </article>
  );
}

export function AgendaView({ occurrences, onComplete, onSnooze, now = new Date() }) {
  const groups = groupAgendaOccurrences(occurrences);
  if (!groups.length) {
    return (
      <div className="empty-state">
        <h2>Nothing on the agenda</h2>
        <p>Upcoming task occurrences will appear here.</p>
      </div>
    );
  }

  return (
    <div className="agenda-list">
      {groups.map((group) => (
        <section className="agenda-day" key={group.dateKey} aria-label={group.label}>
          <h2 className="agenda-day-heading">{group.label}</h2>
          <div className="agenda-day-items">
            {group.occurrences.map((occurrence) => {
              const dueAt = new Date(occurrence.due_at);
              const dueToday = dateKeyInTimezone(dueAt, occurrence.timezone)
                === dateKeyInTimezone(now, occurrence.timezone);
              const dueNow = dueAt <= now;
              const isMissed = occurrence.status === 'missed';
              const isSnoozed = occurrence.snoozed_until
                && new Date(occurrence.snoozed_until) > now;
              return (
                <article
                  className={`agenda-item ${isMissed ? 'agenda-item-missed' : ''}`}
                  key={occurrence.id}
                >
                  <span className="agenda-indicator" aria-hidden="true" />
                  <div className="agenda-item-copy">
                    <h3>{occurrence.title}</h3>
                    <div className="agenda-item-meta">
                      <time dateTime={dueAt.toISOString()}>
                        {formatAgendaTime(dueAt, occurrence.timezone)}
                      </time>
                      <span className={`agenda-status ${isMissed ? 'agenda-status-missed' : ''}`}>
                        {isMissed ? 'Missed' : dueNow ? 'Due' : 'Upcoming'}
                      </span>
                    </div>
                    {isSnoozed && (
                      <p className="agenda-snooze-note">
                        Snoozed until {formatAgendaTime(occurrence.snoozed_until, occurrence.timezone)}
                      </p>
                    )}
                    {occurrence.date_adjusted && (
                      <p className="agenda-adjustment-note">Moved to this month’s last day.</p>
                    )}
                  </div>
                  <div className="agenda-item-actions">
                    <button
                      type="button"
                      className="secondary-button small-button"
                      aria-label={`Complete ${occurrence.title}`}
                      onClick={() => onComplete(occurrence.id)}
                      disabled={!dueToday}
                    >
                      Complete
                    </button>
                    {dueToday && (isMissed || dueNow) && (
                      <button
                        type="button"
                        className="quiet-button"
                        aria-label={`Snooze ${occurrence.title} for 30 minutes`}
                        onClick={() => onSnooze(occurrence.id)}
                      >
                        Snooze 30m
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

function currentPageDetails(tab, agendaSection, showArchived) {
  if (tab === 'tasks') {
    return showArchived
      ? { label: 'Archived tasks', symbol: '▤', tone: 'archived' }
      : { label: 'My tasks', symbol: '○', tone: 'tasks' };
  }
  if (tab === 'agenda') {
    return agendaSection === 'calendar'
      ? { label: 'Calendar', symbol: '▦', tone: 'calendar' }
      : { label: 'Agenda', symbol: '▦', tone: 'agenda' };
  }
  if (tab === 'history') return { label: 'History', symbol: '↺', tone: 'history' };
  return { label: 'Notifications', symbol: '♧', tone: 'notifications' };
}

function NotificationSettings({
  settings,
  browserPermission,
  browserAlertsReady,
  backgroundPushReady,
  onChange,
  onEnableBrowser,
  onEnablePush,
  onDisablePush,
  notice,
  busy,
}) {
  if (!settings) return null;
  const { preferences } = settings;
  const supportsBackgroundPush = 'Notification' in window
    && 'serviceWorker' in navigator
    && 'PushManager' in window
    && window.isSecureContext;
  const showBrowserAlertsSetup = shouldShowBrowserAlertsSetup({
    inAppEnabled: preferences.in_app_enabled,
    browserAlertsReady,
    browserPermission,
    browserAlertsSupported: 'Notification' in window
      && 'serviceWorker' in navigator
      && window.isSecureContext,
  });
  let browserAlertStatus = 'Permission is needed to show task reminders';
  if (!('Notification' in window) || !('serviceWorker' in navigator)) {
    browserAlertStatus = 'Not supported by this browser';
  } else if (!window.isSecureContext) {
    browserAlertStatus = 'Requires HTTPS or localhost';
  } else if (browserPermission === 'granted') {
    browserAlertStatus = browserAlertsReady
      ? 'Allowed; task reminders appear as browser alerts while this app is open'
      : 'Permission granted; browser alerts still need setup';
  } else if (browserPermission === 'denied') {
    browserAlertStatus = 'Blocked in browser site settings';
  }
  let backgroundPushStatus = browserPermission === 'granted'
    ? 'No push subscription is set up in this browser'
    : 'Permission is needed to set up background push';
  if (!supportsBackgroundPush) {
    backgroundPushStatus = 'Requires a supported browser and HTTPS or localhost';
  } else if (browserPermission === 'denied') {
    backgroundPushStatus = 'Blocked in browser site settings';
  } else if (backgroundPushReady) {
    backgroundPushStatus = preferences.system_enabled
      ? 'A push subscription is present in this browser'
      : 'This browser has a subscription, but background push is disabled for the account';
  }
  return (
    <section className="settings-card">
      <div className="section-heading compact-heading">
        <div>
          <p className="eyebrow">Stay in the loop</p>
          <h2>Reminders</h2>
        </div>
      </div>
      {showBrowserAlertsSetup && (
        <div className="preference-row browser-alert-row">
          <span>
            <strong>Browser alerts while open</strong>
            <small>{browserAlertStatus}. Requires In-app reminders to be enabled.</small>
          </span>
          <button
            type="button"
            className="secondary-button"
            onClick={onEnableBrowser}
            disabled={busy}
          >
            Enable browser notifications
          </button>
        </div>
      )}
      <label className="preference-row">
        <span><strong>In-app</strong><small>Keep a record in Notifications</small></span>
        <input
          type="checkbox"
          checked={preferences.in_app_enabled}
          disabled={busy}
          onChange={(event) => onChange({ ...preferences, inAppEnabled: event.target.checked })}
        />
      </label>
      {settings.availability.system && (
        <label className="preference-row">
          <span>
            <strong>Background push</strong>
            <small>Allow push reminders on subscribed browsers, even when the app is closed</small>
          </span>
          <input
            type="checkbox"
            checked={preferences.system_enabled}
            disabled={busy}
            onChange={(event) => onChange({
              ...preferences,
              systemEnabled: event.target.checked,
            })}
          />
        </label>
      )}
      {shouldShowBackgroundPushControls({
        systemAvailable: settings.availability.system,
        browserPushReady: backgroundPushReady,
      }) && (
        <div className="preference-row browser-alert-row">
          <span>
            <strong>This browser</strong>
            <small>{backgroundPushStatus}.</small>
          </span>
          <div className="push-actions">
            {settings.availability.system && (
              <button
                type="button"
                className="secondary-button"
                onClick={onEnablePush}
                disabled={
                  busy
                  || !supportsBackgroundPush
                  || browserPermission === 'denied'
                }
              >
                {backgroundPushReady ? 'Set up / sync this browser' : 'Set up this browser'}
              </button>
            )}
            {backgroundPushReady && (
              <button
                type="button"
                className="quiet-button"
                onClick={onDisablePush}
                disabled={busy}
              >
                Remove this browser
              </button>
            )}
          </div>
        </div>
      )}
      {notice && <p className="settings-notice" role="status">{notice}</p>}
    </section>
  );
}

function currentCalendarMonth() {
  const now = new Date();
  return localCalendarDate(now.getFullYear(), now.getMonth(), 1);
}

export default function App() {
  const [user, setUser] = useState(null);
  const [showUserEmail, setShowUserEmail] = useState(() => readUserEmailVisibility());
  const [authChecked, setAuthChecked] = useState(false);
  const [authRetryKey, setAuthRetryKey] = useState(0);
  const [darkMode, setDarkMode] = useState(() => {
    const savedTheme = readThemePreference();
    return savedTheme === null || savedTheme === 'dark';
  });
  const [tab, setTab] = useState('tasks');
  const [agendaSection, setAgendaSection] = useState('agenda');
  const [tasks, setTasks] = useState([]);
  const [taskSearch, setTaskSearch] = useState('');
  const [agenda, setAgenda] = useState([]);
  const [agendaLoaded, setAgendaLoaded] = useState(false);
  const [calendarMonth, setCalendarMonth] = useState(() => currentCalendarMonth());
  const [calendarSelectedDate, setCalendarSelectedDate] = useState(null);
  const [calendarOccurrences, setCalendarOccurrences] = useState([]);
  const [calendarLoaded, setCalendarLoaded] = useState(false);
  const [archivedTasks, setArchivedTasks] = useState([]);
  const [history, setHistory] = useState([]);
  const [historyNextCursor, setHistoryNextCursor] = useState(null);
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false);
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [notificationNextCursor, setNotificationNextCursor] = useState(null);
  const [loadingOlderNotifications, setLoadingOlderNotifications] = useState(false);
  const [settings, setSettings] = useState(null);
  const settingsLoaded = settings !== null;
  const [modalTask, setModalTask] = useState(undefined);
  const [newTaskDefaults, setNewTaskDefaults] = useState(null);
  const [pageError, setPageError] = useState('');
  const [toast, setToast] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [archivedLoaded, setArchivedLoaded] = useState(false);
  const [loadingArchived, setLoadingArchived] = useState(false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsNotice, setSettingsNotice] = useState('');
  const [clearingHistory, setClearingHistory] = useState(false);
  const [clearingNotifications, setClearingNotifications] = useState(false);
  const [browserPermission, setBrowserPermission] = useState(() => (
    'Notification' in window ? Notification.permission : 'unsupported'
  ));
  const [browserAlertsReady, setBrowserAlertsReady] = useState(false);
  const [backgroundPushReady, setBackgroundPushReady] = useState(false);
  const notificationCursor = useRef(null);
  const pollNotificationsRef = useRef(null);
  const notificationPollInFlight = useRef(null);
  const toastTimer = useRef(null);
  const activeUserId = useRef(null);
  const sessionGeneration = useRef(0);
  const refreshGeneration = useRef(0);
  const historyLoadInFlight = useRef(false);
  const historyGeneration = useRef(0);
  const historyPageCount = useRef(1);
  const notificationGeneration = useRef(0);
  const notificationPageCount = useRef(1);
  const notificationLoadInFlight = useRef(false);
  const taskGeneration = useRef(0);
  const agendaGeneration = useRef(0);
  const archivedRestoreRequested = useRef(false);
  const calendarGeneration = useRef(0);
  const calendarGrid = useMemo(() => calendarDaysForMonth(calendarMonth), [calendarMonth]);
  const calendarRange = useMemo(() => {
    const first = calendarGrid[0];
    const last = calendarGrid.at(-1);
    return {
      startAt: localCalendarDate(first.getFullYear(), first.getMonth(), first.getDate()),
      endAt: localCalendarDate(last.getFullYear(), last.getMonth(), last.getDate() + 1),
    };
  }, [calendarGrid]);

  function activateUser(nextUser) {
    activeUserId.current = nextUser?.id ?? null;
    sessionGeneration.current += 1;
    refreshGeneration.current += 1;
    historyGeneration.current += 1;
    notificationGeneration.current += 1;
    taskGeneration.current += 1;
    agendaGeneration.current += 1;
    calendarGeneration.current += 1;
    setAgenda([]);
    setAgendaLoaded(false);
    setCalendarOccurrences([]);
    setCalendarLoaded(false);
    historyPageCount.current = 1;
    notificationPageCount.current = 1;
    historyLoadInFlight.current = false;
    notificationLoadInFlight.current = false;
    notificationCursor.current = null;
    notificationPollInFlight.current = null;
    setLoadingOlderHistory(false);
    setLoadingOlderNotifications(false);
    setSettings(null);
    setSettingsBusy(false);
    setSettingsNotice('');
    if (nextUser) {
      const saved = readViewPreference(nextUser.id);
      setTab(saved.tab);
      setAgendaSection(saved.agendaSection);
      if (saved.calendarMonth) {
        const [year, month] = saved.calendarMonth.split('-').map(Number);
        setCalendarMonth(localCalendarDate(year, month - 1, 1));
      } else {
        setCalendarMonth(currentCalendarMonth());
      }
      setCalendarSelectedDate(saved.calendarSelectedDate);
      setShowArchived(saved.showArchived);
      setLoadingArchived(saved.showArchived && saved.tab === 'tasks');
    }
    setUser(nextUser);
  }

  function clearUserData(message = '') {
    activateUser(null);
    setTasks([]);
    setAgenda([]);
    setAgendaLoaded(false);
    setArchivedTasks([]);
    setArchivedLoaded(false);
    setHistory([]);
    setHistoryNextCursor(null);
    setNotifications([]);
    setUnreadCount(0);
    setNotificationNextCursor(null);
    setSettings(null);
    setModalTask(undefined);
    setPageError(message);
    setShowArchived(false);
    setLoadingArchived(false);
    setAgendaSection('agenda');
    setTab('tasks');
    setCalendarSelectedDate(null);
    setCalendarMonth(currentCalendarMonth());
  }

  const api = useMemo(() => createAuthenticatedApi(
    rawApi,
    () => activeUserId.current ? sessionGeneration.current : null,
    () => {
      clearUserData('Your session has expired; sign in again.');
      if ('serviceWorker' in navigator) {
        setAuthChecked(false);
        void unsubscribeCurrentPushSubscription(navigator.serviceWorker).catch((cause) => {
          console.error('Could not remove the expired session’s browser push subscription.', cause);
          if (!activeUserId.current) {
            setPageError('Your session expired, and this browser could not unsubscribe from push reminders. Sign in again to remove it.');
          }
        }).finally(() => {
          setAuthChecked(true);
        });
      }
    },
  ), []);

  useLayoutEffect(() => {
    applyTheme(darkMode ? 'dark' : 'light');
    saveThemePreference(darkMode ? 'dark' : 'light');
  }, [darkMode]);

  const refreshData = useCallback(async () => {
    const requestUserId = activeUserId.current;
    if (!requestUserId) return;
    const requestGeneration = ++refreshGeneration.current;
    const historyRequest = ++historyGeneration.current;
    const notificationRequest = ++notificationGeneration.current;
    const taskRequest = ++taskGeneration.current;
    const [taskData, historyData, notificationData, settingsData] = await Promise.all([
      api('/tasks'),
      loadHistoryPages(api, historyPageCount.current),
      loadNotificationPages(api, { pageCount: notificationPageCount.current }),
      api('/settings/notifications'),
    ]);
    if (
      !requestUserId
      || activeUserId.current !== requestUserId
      || refreshGeneration.current !== requestGeneration
    ) return;

    if (taskGeneration.current === taskRequest) setTasks(taskData.tasks);
    if (historyGeneration.current === historyRequest) {
      setHistory(historyData.occurrences);
      setHistoryNextCursor(historyData.next_cursor);
    }
    if (notificationGeneration.current === notificationRequest) {
      setNotifications(notificationData.notifications);
      setNotificationNextCursor(notificationData.next_cursor);
      setUnreadCount(notificationData.unread_count);
    }
    if (notificationCursor.current === null) {
      notificationCursor.current = notificationData.notification_sequence;
    }
    setSettings(settingsData);
  }, [api]);

  const refreshTasks = useCallback(async () => {
    const requestUserId = activeUserId.current;
    if (!requestUserId) return;
    const requestGeneration = ++taskGeneration.current;
    const result = await api('/tasks');
    if (activeUserId.current === requestUserId && taskGeneration.current === requestGeneration) {
      setTasks(result.tasks);
    }
  }, [api]);

  const refreshAgenda = useCallback(async () => {
    const requestUserId = activeUserId.current;
    if (!requestUserId) return;
    const requestGeneration = ++agendaGeneration.current;
    const result = await api('/tasks/agenda');
    if (activeUserId.current === requestUserId && agendaGeneration.current === requestGeneration) {
      setAgenda(result.occurrences);
      setAgendaLoaded(true);
    }
  }, [api]);

  const refreshCalendar = useCallback(async () => {
    const requestUserId = activeUserId.current;
    if (!requestUserId) return;
    const requestGeneration = ++calendarGeneration.current;
    const query = new URLSearchParams({
      start_at: calendarRange.startAt.toISOString(),
      end_at: calendarRange.endAt.toISOString(),
    });
    const result = await api(`/tasks/calendar?${query}`);
    if (activeUserId.current === requestUserId && calendarGeneration.current === requestGeneration) {
      setCalendarOccurrences(result.occurrences);
      setCalendarLoaded(true);
    }
  }, [api, calendarRange]);

  const refreshHistory = useCallback(async () => {
    const requestUserId = activeUserId.current;
    if (!requestUserId || historyLoadInFlight.current) return;
    const requestGeneration = ++historyGeneration.current;
    const result = await loadHistoryPages(api, historyPageCount.current);
    if (activeUserId.current === requestUserId && historyGeneration.current === requestGeneration) {
      setHistory(result.occurrences);
      setHistoryNextCursor(result.next_cursor);
    }
  }, [api]);

  useEffect(() => {
    let active = true;
    let retryTimer;

    async function checkSession() {
      let attempt = 0;
      while (active) {
        try {
          const result = await rawApi('/auth/me');
          if (active) {
            setPageError('');
            activateUser(result.user);
          }
          break;
        } catch (error) {
          if (!active) return;
          if (error.status === 401) break;
          if (error.status !== undefined && error.status < 500) {
            if (active) setPageError(friendlyErrorMessage(error));
            break;
          }
          if (attempt >= authRetryDelaysMs.length) {
            if (active) setPageError(friendlyErrorMessage(error));
            break;
          }
          await new Promise((resolve) => {
            retryTimer = window.setTimeout(resolve, authRetryDelaysMs[attempt]);
          });
          attempt += 1;
        }
      }
      if (active) setAuthChecked(true);
    }

    void checkSession();
    return () => {
      active = false;
      window.clearTimeout(retryTimer);
    };
  }, [authRetryKey]);

  useEffect(() => {
    if (!user) return;
    const requestUserId = user.id;
    refreshData().catch((error) => {
      if (activeUserId.current === requestUserId) setPageError(friendlyErrorMessage(error));
    });
  }, [user, refreshData]);

  useEffect(() => {
    if (!showArchived) {
      archivedRestoreRequested.current = false;
      return;
    }
    if (!user || tab !== 'tasks' || archivedLoaded || archivedRestoreRequested.current) return;
    archivedRestoreRequested.current = true;
    void openArchivedTasks();
  }, [user, tab, showArchived, archivedLoaded]);

  useEffect(() => {
    if (!user || tab !== 'agenda') return;
    const requestUserId = user.id;
    if (agendaSection === 'calendar') {
      setCalendarLoaded(false);
      refreshCalendar().catch((error) => {
        if (activeUserId.current === requestUserId) setPageError(friendlyErrorMessage(error));
      });
    } else {
      refreshAgenda().catch((error) => {
        if (activeUserId.current === requestUserId) setPageError(friendlyErrorMessage(error));
      });
    }
  }, [user, tab, agendaSection, refreshAgenda, refreshCalendar]);

  // The poll body is rebuilt every render so it always sees the latest tab/settings,
  // while the interval below depends only on the signed-in user and never resets.
  pollNotificationsRef.current = async (isActive) => {
    if (notificationPollInFlight.current) return;
    const token = {};
    notificationPollInFlight.current = token;
    const requestUserId = activeUserId.current;
    if (!requestUserId) {
      notificationPollInFlight.current = null;
      return;
    }
    const active = () => isActive() && activeUserId.current === requestUserId;
    try {
      void refreshTasks().catch((error) => {
        if (active()) console.error('Task refresh failed; it will retry automatically.', error);
      });
      void refreshHistory().catch((error) => {
        if (active()) console.error('History refresh failed; it will retry automatically.', error);
      });
      if (tab === 'agenda') {
        const refresh = agendaSection === 'calendar' ? refreshCalendar : refreshAgenda;
        void refresh().catch((error) => {
          if (active()) console.error('Agenda refresh failed; it will retry automatically.', error);
        });
      }
      if (!settingsLoaded) {
        void api('/settings/notifications').then((result) => {
          if (active()) setSettings(result);
        }).catch((error) => {
          if (active()) console.error('Notification settings refresh failed; it will retry automatically.', error);
        });
      }
      if (notificationLoadInFlight.current) return;
      const notificationRequest = ++notificationGeneration.current;
      const cursor = notificationCursor.current;
      const [result, unread] = await Promise.all([
        loadNotificationPages(api, { pageCount: notificationPageCount.current }),
        cursor !== null ? loadNewUnreadNotifications(api, cursor) : Promise.resolve(null),
      ]);
      if (!active() || notificationGeneration.current !== notificationRequest) return;
      const unseen = unread?.notifications ?? [];
      setNotifications((current) => (
        sameNotifications(current, result.notifications) ? current : result.notifications
      ));
      setNotificationNextCursor(result.next_cursor);
      setUnreadCount(result.unread_count);
      // Advance the cursor before delivering so a failed delivery is attempted once,
      // not re-fetched and re-alerted on every poll.
      if (notificationCursor.current === null) {
        notificationCursor.current = result.notification_sequence;
      } else if (unread) {
        notificationCursor.current = unread.cursor;
      }
      if (unseen.length) {
        const reminderToast = foregroundReminderToast(unseen);
        let shownNatively = false;
        if (browserAlertsReady) {
          const reminders = unseen.filter((notification) => notification.kind === 'reminder');
          if (reminders.length) {
            try {
              const registration = await navigator.serviceWorker.getRegistration();
              if (!registration) throw new Error('No service worker is registered for browser alerts.');
              if (!active()) return;
              const results = await Promise.allSettled(reminders.map((notification) => registration.showNotification(
                notification.title,
                {
                  body: notification.body,
                  icon: '/icon.svg',
                  badge: '/icon.svg',
                  tag: notification.id,
                  data: { url: '/' },
                },
              )));
              const failure = results.find((item) => item.status === 'rejected');
              if (failure) throw failure.reason;
              shownNatively = true;
            } catch (error) {
              console.error('Could not display a task reminder browser notification.', error);
            }
          }
        }
        if (!shownNatively && document.visibilityState === 'visible' && reminderToast) {
          notify(reminderToast);
        }
      }
    } catch (error) {
      if (active()) console.error('Notification polling failed; it will retry automatically.', error);
    } finally {
      if (notificationPollInFlight.current === token) notificationPollInFlight.current = null;
    }
  };

  useEffect(() => {
    if (!user) return undefined;
    let active = true;
    const run = () => pollNotificationsRef.current?.(() => active);
    const initial = window.setTimeout(run, 0);
    const interval = window.setInterval(run, 15_000);
    return () => {
      active = false;
      window.clearTimeout(initial);
      window.clearInterval(interval);
    };
  }, [user]);

  useEffect(() => {
    let active = true;
    const updatePermission = async () => {
      const permission = 'Notification' in window ? Notification.permission : 'unsupported';
      setBrowserPermission(permission);
      if (permission !== 'granted' || !('serviceWorker' in navigator)) {
        setBrowserAlertsReady(false);
        return;
      }
      try {
        const registration = await navigator.serviceWorker.getRegistration();
        if (active) setBrowserAlertsReady(Boolean(registration));
      } catch (error) {
        if (active) console.error('Could not check browser notification setup.', error);
      }
    };
    void updatePermission();
    window.addEventListener('focus', updatePermission);
    return () => {
      active = false;
      window.removeEventListener('focus', updatePermission);
    };
  }, []);

  useEffect(() => {
    let active = true;
    const updatePushSubscription = async () => {
      if (!user || !('serviceWorker' in navigator) || !('PushManager' in window)) {
        setBackgroundPushReady(false);
        return;
      }
      try {
        const registration = await navigator.serviceWorker.getRegistration();
        const subscription = await registration?.pushManager.getSubscription();
        if (active) setBackgroundPushReady(Boolean(subscription));
      } catch (error) {
        if (active) console.error('Could not check browser push setup.', error);
      }
    };
    void updatePushSubscription();
    window.addEventListener('focus', updatePushSubscription);
    return () => {
      active = false;
      window.removeEventListener('focus', updatePushSubscription);
    };
  }, [user]);

  useEffect(() => {
    document.title = unreadCount > 0 ? `(${unreadCount}) task_keeper` : 'task_keeper';
  }, [unreadCount]);

  useEffect(() => {
    if (!user) return;
    saveViewPreference(user.id, {
      tab,
      agendaSection,
      calendarMonth: localMonthString(calendarMonth),
      calendarSelectedDate,
      showArchived,
    });
  }, [user, tab, agendaSection, calendarMonth, calendarSelectedDate, showArchived]);

  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  function notify(message) {
    window.clearTimeout(toastTimer.current);
    setToast(message);
    toastTimer.current = window.setTimeout(() => {
      toastTimer.current = null;
      setToast('');
    }, 3200);
  }

  function openNewTask(defaults = null) {
    setNewTaskDefaults(defaults);
    setModalTask(null);
  }

  async function refreshSavedData() {
    const requestUserId = activeUserId.current;
    const reportRefreshFailure = (error) => {
      if (activeUserId.current === requestUserId) {
        console.error('Could not refresh data after a successful change.', error);
        setPageError('Your change was saved, but the latest data could not be loaded. Please refresh.');
      }
    };
    await refreshAfterMutation(refreshData, reportRefreshFailure);
    if (tab === 'agenda') {
      const refresh = agendaSection === 'calendar' ? refreshCalendar : refreshAgenda;
      await refreshAfterMutation(refresh, reportRefreshFailure);
    }
  }

  async function saveTask(payload) {
    const path = modalTask?.id ? `/tasks/${modalTask.id}` : '/tasks';
    await api(path, {
      method: modalTask?.id ? 'PATCH' : 'POST',
      body: JSON.stringify(payload),
    });
    await refreshSavedData();
    notify(modalTask?.id ? 'Task updated.' : 'Task added.');
  }

  async function completeOccurrence(id) {
    try {
      await api(`/tasks/occurrences/${id}/complete`, { method: 'POST', body: '{}' });
      await refreshSavedData();
      notify('Nice work. That occurrence is complete.');
    } catch (error) {
      setPageError(friendlyErrorMessage(error));
    }
  }

  async function snoozeOccurrence(id) {
    try {
      await api(`/tasks/occurrences/${id}/snooze`, { method: 'POST', body: '{}' });
      await refreshSavedData();
      notify('Reminder snoozed for 30 minutes.');
    } catch (error) {
      setPageError(friendlyErrorMessage(error));
    }
  }

  async function archiveTask(id) {
    if (!window.confirm('Archive this task? Its history will be kept.')) return;
    try {
      await api(`/tasks/${id}`, { method: 'DELETE' });
      await refreshSavedData();
      notify('Task archived. Its history is still available.');
    } catch (error) {
      setPageError(friendlyErrorMessage(error));
    }
  }

  async function restoreTask(id) {
    try {
      await api(`/tasks/${id}/restore`, { method: 'POST', body: '{}' });
      setArchivedTasks((items) => items.filter((task) => task.id !== id));
      await refreshSavedData();
      notify('Task restored.');
    } catch (error) {
      setPageError(friendlyErrorMessage(error));
    }
  }

  async function deleteArchivedTask(task) {
    if (!window.confirm(`Permanently delete "${task.title}" and all of its history and notifications? This cannot be undone.`)) {
      return;
    }
    try {
      await api(`/tasks/${task.id}/permanent`, { method: 'DELETE' });
      setArchivedTasks((items) => items.filter((item) => item.id !== task.id));
      await refreshSavedData();
      notify('Archived task and its history deleted.');
    } catch (error) {
      setPageError(friendlyErrorMessage(error));
    }
  }

  async function deleteHistoryItem(item) {
    if (!window.confirm(`Delete this history entry for "${item.title}"? Its linked notifications will also be deleted. Any active missed task will remain in My tasks.`)) {
      return;
    }
    const requestUserId = activeUserId.current;
    refreshGeneration.current += 1;
    historyGeneration.current += 1;
    historyLoadInFlight.current = false;
    setLoadingOlderHistory(false);
    try {
      await api(`/tasks/history/${item.id}`, { method: 'DELETE' });
      if (activeUserId.current !== requestUserId) return;
      await refreshSavedData();
      notify('History entry deleted.');
    } catch (error) {
      setPageError(friendlyErrorMessage(error));
    }
  }

  async function clearHistory() {
    if (!window.confirm('Clear all completed and missed history entries? Active missed tasks will remain in My tasks. Linked notifications and delivery records will also be deleted. This cannot be undone.')) {
      return;
    }
    const requestUserId = activeUserId.current;
    refreshGeneration.current += 1;
    historyGeneration.current += 1;
    historyLoadInFlight.current = false;
    setLoadingOlderHistory(false);
    setClearingHistory(true);
    try {
      await api('/tasks/history', { method: 'DELETE' });
      if (activeUserId.current !== requestUserId) return;
      historyPageCount.current = 1;
      await refreshSavedData();
      notify('History cleared.');
    } catch (error) {
      setPageError(friendlyErrorMessage(error));
    } finally {
      setClearingHistory(false);
    }
  }

  async function deleteNotification(notification) {
    if (!window.confirm(`Delete the "${notification.title}" notification?`)) return;
    const requestUserId = activeUserId.current;
    refreshGeneration.current += 1;
    notificationGeneration.current += 1;
    try {
      await api(`/notifications/${notification.id}`, { method: 'DELETE' });
      if (activeUserId.current !== requestUserId) return;
      await refreshSavedData();
      notify('Notification deleted.');
    } catch (error) {
      setPageError(friendlyErrorMessage(error));
    }
  }

  async function clearNotifications() {
    if (!window.confirm('Clear all notifications and their pending deliveries? This cannot be undone.')) {
      return;
    }
    const requestUserId = activeUserId.current;
    refreshGeneration.current += 1;
    notificationGeneration.current += 1;
    notificationLoadInFlight.current = false;
    setLoadingOlderNotifications(false);
    setClearingNotifications(true);
    try {
      await api('/notifications', { method: 'DELETE' });
      if (activeUserId.current !== requestUserId) return;
      notificationPageCount.current = 1;
      await refreshSavedData();
      notify('Notifications cleared.');
    } catch (error) {
      setPageError(friendlyErrorMessage(error));
    } finally {
      setClearingNotifications(false);
    }
  }

  async function updatePreferences(next) {
    const isCurrentSession = createSessionGuard(activeUserId, sessionGeneration);
    if (!isCurrentSession) return false;
    setSettingsBusy(true);
    setSettingsNotice('');
    try {
      const updated = await saveNotificationPreferences(next);
      if (!isCurrentSession()) return false;
      setSettings(updated);
      return true;
    } catch (error) {
      if (isCurrentSession()) setSettingsNotice(friendlyErrorMessage(error));
      return false;
    } finally {
      if (isCurrentSession()) setSettingsBusy(false);
    }
  }

  async function saveNotificationPreferences(next) {
    const result = await api('/settings/notifications', {
      method: 'PUT',
      body: JSON.stringify({
        inAppEnabled: next.inAppEnabled ?? next.in_app_enabled,
        systemEnabled: next.systemEnabled ?? next.system_enabled,
        emailEnabled: next.emailEnabled ?? next.email_enabled,
      }),
    });
    return { ...settings, preferences: result.preferences };
  }

  async function enableBrowserNotifications() {
    const isCurrentSession = createSessionGuard(activeUserId, sessionGeneration);
    if (!isCurrentSession) return;
    setSettingsBusy(true);
    setSettingsNotice('');
    try {
      if (!('Notification' in window) || !('serviceWorker' in navigator)) {
        throw new ApiError('This browser does not support browser notifications.');
      }
      if (!window.isSecureContext) {
        throw new ApiError('Browser notifications require HTTPS or localhost.');
      }
      const permission = await Notification.requestPermission();
      if (!isCurrentSession()) return;
      setBrowserPermission(permission);
      if (permission !== 'granted') {
        throw new ApiError('Allow notifications in your browser to enable task alerts.');
      }
      await navigator.serviceWorker.register('/sw.js');
      if (!isCurrentSession()) return;
      await navigator.serviceWorker.ready;
      if (!isCurrentSession()) return;
      setBrowserAlertsReady(true);
      setSettingsNotice('Browser notifications are enabled while task_keeper is open.');
    } catch (error) {
      if (isCurrentSession()) setSettingsNotice(friendlyErrorMessage(error));
    } finally {
      if (isCurrentSession()) setSettingsBusy(false);
    }
  }

  async function enableBackgroundPush() {
    const isCurrentSession = createSessionGuard(activeUserId, sessionGeneration);
    if (!isCurrentSession) return;
    setSettingsBusy(true);
    setSettingsNotice('');
    try {
      if (!settings?.availability.system || !settings.publicKey) {
        throw new ApiError('Background push is not configured on the server.');
      }
      if (
        !('Notification' in window)
        || !('serviceWorker' in navigator)
        || !('PushManager' in window)
      ) {
        throw new ApiError('This browser does not support background push.');
      }
      if (!window.isSecureContext) {
        throw new ApiError('Background push requires HTTPS or localhost.');
      }
      const permission = await Notification.requestPermission();
      if (!isCurrentSession()) return;
      setBrowserPermission(permission);
      if (permission !== 'granted') {
        throw new ApiError('Allow notifications in your browser to enable background push.');
      }

      const registration = await navigator.serviceWorker.register('/sw.js');
      if (!isCurrentSession()) return;
      await navigator.serviceWorker.ready;
      if (!isCurrentSession()) return;
      setBrowserAlertsReady(true);
      let subscription = await registration.pushManager.getSubscription();
      if (!isCurrentSession()) return;
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: applicationServerKeyFromBase64Url(settings.publicKey),
        });
        if (!isCurrentSession()) return;
      }
      await api('/push-subscriptions', {
        method: 'POST',
        body: JSON.stringify(subscription.toJSON()),
      });
      if (!isCurrentSession()) return;
      setBackgroundPushReady(true);

      const updatedSettings = settings.preferences.system_enabled
        ? settings
        : await saveNotificationPreferences({
          ...settings.preferences,
          systemEnabled: true,
        });
      if (!isCurrentSession()) return;
      setSettings(updatedSettings);
      setSettingsNotice('Background push is set up for this browser.');
    } catch (error) {
      if (isCurrentSession()) setSettingsNotice(friendlyErrorMessage(error));
    } finally {
      if (isCurrentSession()) setSettingsBusy(false);
    }
  }

  async function disableBackgroundPush() {
    const isCurrentSession = createSessionGuard(activeUserId, sessionGeneration);
    if (!isCurrentSession) return;
    setSettingsBusy(true);
    setSettingsNotice('');
    try {
      await removeCurrentPushSubscription(
        navigator.serviceWorker,
        (endpoint) => api('/push-subscriptions', {
          method: 'DELETE',
          body: JSON.stringify({ endpoint }),
        }),
      );
      if (!isCurrentSession()) return;
      setBackgroundPushReady(false);
      setSettingsNotice('Background push was removed from this browser.');
    } catch (error) {
      if (isCurrentSession()) setSettingsNotice(friendlyErrorMessage(error));
    } finally {
      if (isCurrentSession()) setSettingsBusy(false);
    }
  }

  async function markRead(notification) {
    if (notification.read_at) return;
    const requestUserId = activeUserId.current;
    notificationGeneration.current += 1;
    try {
      await api(`/notifications/${notification.id}/read`, { method: 'PATCH', body: '{}' });
      if (activeUserId.current !== requestUserId) return;
      await refreshSavedData();
    } catch (error) {
      setPageError(friendlyErrorMessage(error));
    }
  }

  async function loadOlderHistory() {
    if (historyNextCursor === null || historyLoadInFlight.current) return;
    const requestUserId = activeUserId.current;
    const requestGeneration = ++historyGeneration.current;
    const request = {};
    historyLoadInFlight.current = request;
    setLoadingOlderHistory(true);
    try {
      const query = new URLSearchParams({
        limit: '100',
        before_due_at: historyNextCursor.due_at,
        before_id: historyNextCursor.id,
      });
      const page = await api(`/tasks/history?${query}`);
      if (activeUserId.current !== requestUserId || historyGeneration.current !== requestGeneration) return;
      setHistory((items) => [...items, ...page.occurrences]);
      setHistoryNextCursor(page.next_cursor);
      historyPageCount.current += 1;
    } catch (error) {
      if (activeUserId.current === requestUserId && historyGeneration.current === requestGeneration) {
        setPageError(friendlyErrorMessage(error));
      }
    } finally {
      if (historyLoadInFlight.current === request) {
        historyLoadInFlight.current = false;
        setLoadingOlderHistory(false);
      }
    }
  }

  async function loadOlderNotifications() {
    if (!notificationNextCursor || notificationLoadInFlight.current) return;
    const requestUserId = activeUserId.current;
    const requestGeneration = ++notificationGeneration.current;
    const request = {};
    notificationLoadInFlight.current = request;
    setLoadingOlderNotifications(true);
    try {
      const query = new URLSearchParams({
        limit: '100',
        before_created_at: notificationNextCursor.created_at,
        before_id: notificationNextCursor.id,
      });
      const page = await api(`/notifications?${query}`);
      if (activeUserId.current !== requestUserId || notificationGeneration.current !== requestGeneration) return;
      setNotifications((items) => [...items, ...page.notifications]);
      setNotificationNextCursor(page.next_cursor);
      setUnreadCount(page.unread_count);
      notificationPageCount.current += 1;
    } catch (error) {
      if (activeUserId.current === requestUserId && notificationGeneration.current === requestGeneration) {
        setPageError(friendlyErrorMessage(error));
      }
    } finally {
      if (notificationLoadInFlight.current === request) {
        notificationLoadInFlight.current = false;
        setLoadingOlderNotifications(false);
      }
    }
  }

  async function openArchivedTasks() {
    const requestUserId = activeUserId.current;
    if (!requestUserId) return;
    setLoadingArchived(true);
    try {
      const result = await api('/tasks?archived=true');
      if (activeUserId.current !== requestUserId) return;
      setArchivedTasks(result.tasks.map((task) => ({ ...task, archived: true })));
      setArchivedLoaded(true);
      setShowArchived(true);
    } catch (error) {
      if (activeUserId.current === requestUserId) setPageError(friendlyErrorMessage(error));
    } finally {
      if (activeUserId.current === requestUserId) setLoadingArchived(false);
    }
  }

  async function signOut() {
    try {
      await signOutWithPushCleanup(
        'serviceWorker' in navigator ? navigator.serviceWorker : null,
        (endpoint) => api('/push-subscriptions', {
          method: 'DELETE',
          body: JSON.stringify({ endpoint }),
        }),
        () => api('/auth/logout', { method: 'POST', body: '{}' }),
      );
      clearUserData();
    } catch (error) {
      setPageError(friendlyErrorMessage(error));
    }
  }

  function navigateToPage(page) {
    if (page === 'calendar') {
      setCalendarSelectedDate(null);
      setTab('agenda');
      setAgendaSection('calendar');
    } else if (page === 'agenda') {
      setCalendarSelectedDate(null);
      setTab('agenda');
      setAgendaSection('agenda');
    } else if (page === 'tasks' || page === 'history' || page === 'notifications') {
      setCalendarSelectedDate(null);
      setTab(page);
    }
  }

  if (!authChecked) {
    return <main className="loading-screen"><div className="brand-mark">t</div><p>Getting things ready…</p></main>;
  }
  if (!user) {
    return (
      <AuthScreen
        onSignedIn={(account) => {
          setPageError('');
          activateUser(account);
        }}
        darkMode={darkMode}
        onThemeChange={setDarkMode}
        startupError={pageError}
        onClearStartupError={() => setPageError('')}
        onRetryStartup={() => {
          setPageError('');
          setAuthChecked(false);
          setAuthRetryKey((current) => current + 1);
        }}
      />
    );
  }

  const currentTasks = showArchived ? archivedTasks : tasks;
  const visibleTasks = filterTasksByQuery(currentTasks, taskSearch);
  const currentPage = currentPageDetails(tab, agendaSection, showArchived);
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a
          className="brand"
          href="/"
          aria-label="task_keeper home"
          onClick={(event) => {
            event.preventDefault();
            setCalendarSelectedDate(null);
            setShowArchived(false);
            setAgendaSection('agenda');
            setTab('tasks');
          }}
        >
          <span className="brand-mark small-mark">t</span>
          <span>task_keeper</span>
        </a>
        <p className="sidebar-caption">YOUR SPACE</p>
        <nav className="main-nav" aria-label="Main navigation">
          <div className="desktop-nav">
            <button
              className={tab === 'tasks' ? 'nav-item nav-tasks active' : 'nav-item nav-tasks'}
              aria-current={tab === 'tasks' ? 'page' : undefined}
              onClick={() => navigateToPage('tasks')}
            >
              <span>○</span> My tasks
            </button>
            <div className="nav-group">
              <button
                className={tab === 'agenda' && agendaSection === 'agenda'
                  ? 'nav-item nav-agenda active'
                  : 'nav-item nav-agenda'}
                aria-current={tab === 'agenda' && agendaSection === 'agenda' ? 'page' : undefined}
                onClick={() => navigateToPage('agenda')}
              >
                <span>▦</span> Agenda
              </button>
              <button
                className={tab === 'agenda' && agendaSection === 'calendar'
                  ? 'nav-item nav-subitem nav-calendar active'
                  : 'nav-item nav-subitem nav-calendar'}
                aria-current={tab === 'agenda' && agendaSection === 'calendar' ? 'page' : undefined}
                onClick={() => navigateToPage('calendar')}
              >
                <span aria-hidden="true">↳</span> Calendar
              </button>
            </div>
            <button
              className={tab === 'history' ? 'nav-item nav-history active' : 'nav-item nav-history'}
              aria-current={tab === 'history' ? 'page' : undefined}
              onClick={() => navigateToPage('history')}
            >
              <span>↺</span> History
            </button>
            <button
              className={tab === 'notifications' ? 'nav-item nav-notifications active' : 'nav-item nav-notifications'}
              aria-current={tab === 'notifications' ? 'page' : undefined}
              onClick={() => navigateToPage('notifications')}
            >
              <span>♧</span> Notifications
              {unreadCount > 0 && <span className="count-badge">{unreadCount}</span>}
            </button>
          </div>
          <label className={`mobile-page-picker mobile-page-picker-${currentPage.tone}`}>
            <span className="mobile-page-picker-mark" aria-hidden="true">{currentPage.symbol}</span>
            <select
              aria-label="Navigate to page"
              value={tab === 'agenda' ? agendaSection : tab}
              onChange={(event) => navigateToPage(event.currentTarget.value)}
            >
              <option value="tasks">My tasks</option>
              <option value="agenda">Agenda</option>
              <option value="calendar">Calendar</option>
              <option value="history">History</option>
              <option value="notifications">
                Notifications{unreadCount > 0 ? ` (${unreadCount})` : ''}
              </option>
            </select>
            <span className="mobile-page-picker-arrow" aria-hidden="true">⌄</span>
          </label>
        </nav>
        <div className="sidebar-bottom">
          <div className="user-chip">
            <button
              className="avatar avatar-toggle"
              type="button"
              aria-label={showUserEmail ? 'Hide email address' : 'Show email address'}
              aria-expanded={showUserEmail}
              aria-controls="user-email-display"
              title={showUserEmail ? 'Hide email address' : 'Show email address'}
              onClick={() => {
                const nextVisibility = !showUserEmail;
                setShowUserEmail(nextVisibility);
                saveUserEmailVisibility(nextVisibility);
              }}
            >
              {user.email.slice(0, 1).toUpperCase()}
            </button>
            <span className="user-email" id="user-email-display" hidden={!showUserEmail}>{user.email}</span>
          </div>
          <button className="nav-item signout-button" onClick={signOut}>↗ Sign out</button>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className={`page-indicator page-indicator-${currentPage.tone}`}>
            <span className="page-indicator-mark" aria-hidden="true">{currentPage.symbol}</span>
            <span className="page-indicator-copy">
              <span>Current view</span>
              <strong>{currentPage.label}</strong>
            </span>
          </div>
          {tab === 'tasks' && !showArchived && (
            <button className="primary-button add-button" onClick={() => openNewTask()}>＋ New task</button>
          )}
        </header>

        {pageError && (
          <div className="page-alert" role="alert">
            <span>{pageError}</span>
            <button onClick={() => setPageError('')} aria-label="Dismiss">×</button>
          </div>
        )}

        {tab === 'tasks' && (
          <div className="page-content">
            <div className="page-intro">
              <div>
                <p className="eyebrow">{new Intl.DateTimeFormat(undefined, { dateStyle: 'full' }).format(new Date())}</p>
                <h1>{showArchived ? 'Archived tasks' : 'Your tasks'}</h1>
                <p className="muted">
                  {showArchived ? 'Past schedules stay here, with their history intact.' : 'One-time tasks and recurring routines, all in view.'}
                </p>
              </div>
              <div className="page-intro-actions">
                <button
                  className="text-button archive-toggle"
                  disabled={loadingArchived}
                  onClick={() => {
                    if (showArchived) setShowArchived(false);
                    else void openArchivedTasks();
                  }}
                >
                  {loadingArchived ? 'Loading archived tasks…' : showArchived ? '← Back to active tasks' : 'View archived'}
                </button>
              </div>
            </div>
            {showArchived && loadingArchived ? (
              <div className="empty-state" role="status">
                <h2>Loading archived tasks…</h2>
              </div>
            ) : showArchived && !archivedLoaded ? (
              <div className="empty-state">
                <h2>Archived tasks could not be loaded</h2>
                <p>Try again or return to active tasks.</p>
                <button className="secondary-button" onClick={() => void openArchivedTasks()}>
                  Retry
                </button>
              </div>
            ) : currentTasks.length ? (
              <>
                <label className="task-search-control">
                  Search tasks by title or notes
                  <input
                    type="search"
                    value={taskSearch}
                    onChange={(event) => setTaskSearch(event.currentTarget.value)}
                    placeholder="Search tasks"
                  />
                </label>
                {visibleTasks.length ? (
                  <div className="task-list">
                    {visibleTasks.map((task) => (
                      <TaskCard
                        key={task.id}
                        task={task}
                        onEdit={(value) => setModalTask(value)}
                        onComplete={completeOccurrence}
                        onSnooze={snoozeOccurrence}
                        onArchive={archiveTask}
                        onRestore={restoreTask}
                        onDelete={deleteArchivedTask}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="empty-state" role="status">
                    <h2>No tasks match your search</h2>
                    <p>Try a different title or note.</p>
                    <button className="secondary-button" onClick={() => setTaskSearch('')}>
                      Clear search
                    </button>
                  </div>
                )}
              </>
            ) : (
              <div className="empty-state">
                <div className="empty-illustration">✳</div>
                <h2>{showArchived ? 'No archived tasks' : 'Start with one small task'}</h2>
                <p>{showArchived ? 'Archived tasks will appear here.' : 'Add a one-time task or recurring routine and we’ll help you keep it in view.'}</p>
                {!showArchived && <button className="primary-button" onClick={() => openNewTask()}>Create your first task</button>}
              </div>
            )}
            <NotificationSettings
              settings={settings}
              browserPermission={browserPermission}
              browserAlertsReady={browserAlertsReady}
              backgroundPushReady={backgroundPushReady}
              onChange={updatePreferences}
              onEnableBrowser={enableBrowserNotifications}
              onEnablePush={enableBackgroundPush}
              onDisablePush={disableBackgroundPush}
              notice={settingsNotice}
              busy={settingsBusy}
            />
          </div>
        )}

        {tab === 'history' && (
          <div className="page-content">
            <div className="page-intro">
              <div>
                <p className="eyebrow">Every attempt counts</p>
                <h1>Task history</h1>
                <p className="muted">Completed and missed occurrences stay here.</p>
              </div>
              {history.length > 0 && (
                <button
                  className="quiet-button danger-button clear-all-button"
                  onClick={clearHistory}
                  disabled={clearingHistory}
                >
                  {clearingHistory ? 'Clearing…' : 'Clear history'}
                </button>
              )}
            </div>
            {history.length ? (
              <>
                <div className="history-list">
                  {history.map((item) => (
                    <article key={item.id} className="history-item">
                      <span className={`history-icon ${item.missed_at ? 'history-missed' : 'history-complete'}`}>
                        {item.missed_at ? '!' : '✓'}
                      </span>
                      <div className="history-main">
                        <h3>{item.title}</h3>
                        <p>Due {formatDue(item.due_at, item.timezone)}</p>
                        {item.snooze_history.map((snoozedAt, index) => (
                          <p key={`${snoozedAt}-${index}`}>
                            Snoozed {formatDue(snoozedAt, item.timezone)}
                          </p>
                        ))}
                        {item.completed_at && (
                          <p>Completed {formatDue(item.completed_at, item.timezone)}</p>
                        )}
                      </div>
                      <span className={`history-status ${item.status === 'missed' ? 'missed-text' : ''}`}>
                        {item.status === 'completed'
                          ? item.missed_at ? 'Completed late' : 'Completed'
                          : item.status === 'missed' ? 'Missed' : 'Upcoming'}
                      </span>
                      <button
                        className="quiet-button danger-button history-delete"
                        aria-label={`Delete history entry for ${item.title}`}
                        onClick={() => deleteHistoryItem(item)}
                      >
                        Delete
                      </button>
                    </article>
                  ))}
                </div>
                {historyNextCursor !== null && (
                  <button
                    className="secondary-button load-more"
                    onClick={loadOlderHistory}
                    disabled={loadingOlderHistory}
                  >
                    {loadingOlderHistory ? 'Loading older history…' : 'Load older history'}
                  </button>
                )}
              </>
            ) : <div className="empty-state"><h2>Your history starts here</h2><p>Task occurrences will appear as they come due.</p></div>}
          </div>
        )}

        {tab === 'agenda' && (
          <div className={agendaSection === 'calendar' ? 'page-content calendar-page-content' : 'page-content'}>
            <div className="page-intro">
              <div>
                <p className="eyebrow">{agendaSection === 'calendar' ? 'Plan the month ahead' : 'Plan the week ahead'}</p>
                <h1>{agendaSection === 'calendar' ? 'Calendar' : 'Upcoming agenda'}</h1>
                <p className="muted">
                  {agendaSection === 'calendar'
                    ? 'Browse scheduled tasks by month; task times follow their saved timezones.'
                    : 'The next seven days, with times shown in each task’s timezone.'}
                </p>
              </div>
            </div>
            {agendaSection === 'agenda' ? (
              agendaLoaded ? (
                <AgendaView
                  occurrences={agenda}
                  onComplete={completeOccurrence}
                  onSnooze={snoozeOccurrence}
                />
              ) : (
                <div className="empty-state" role="status">
                  <h2>Loading your agenda…</h2>
                </div>
              )
            ) : calendarLoaded ? (
              <CalendarView
                month={calendarMonth}
                occurrences={calendarOccurrences}
                tasks={tasks}
                onEdit={(task) => setModalTask(task)}
                onComplete={completeOccurrence}
                onSnooze={snoozeOccurrence}
                onArchive={archiveTask}
                onRestore={restoreTask}
                onDelete={deleteArchivedTask}
                onCreateTask={(dueDate) => openNewTask({ frequency: 'once', dueDate })}
                onMonthChange={(offset) => {
                  setCalendarLoaded(false);
                  setCalendarMonth((current) => localCalendarDate(
                    current.getFullYear(),
                    current.getMonth() + offset,
                    1,
                  ));
                }}
                onGoToToday={() => {
                  const now = new Date();
                  setCalendarLoaded(false);
                  setCalendarMonth(localCalendarDate(now.getFullYear(), now.getMonth(), 1));
                }}
                selectedDate={calendarSelectedDate}
                onSelectedDateChange={setCalendarSelectedDate}
              />
            ) : (
              <div className="empty-state" role="status">
                <h2>Loading your calendar…</h2>
              </div>
            )}
          </div>
        )}

        {tab === 'notifications' && (
          <div className="page-content">
            <div className="page-intro">
              <div>
                <p className="eyebrow">A gentle nudge</p>
                <h1>Notifications</h1>
                <p className="muted">Reminders and schedule updates from your tasks.</p>
              </div>
              {notifications.length > 0 && (
                <button
                  className="quiet-button danger-button clear-all-button"
                  onClick={clearNotifications}
                  disabled={clearingNotifications}
                >
                  {clearingNotifications ? 'Clearing…' : 'Clear notifications'}
                </button>
              )}
            </div>
            {notifications.length ? (
              <>
                <div className="notification-list">
                  {notifications.map((notification) => (
                    <article
                      key={notification.id}
                      className={`notification-item ${notification.read_at ? '' : 'notification-unread'}`}
                    >
                      <button
                        className="notification-content"
                        onClick={() => markRead(notification)}
                        aria-label={notification.read_at ? notification.title : `Mark ${notification.title} as read`}
                        disabled={Boolean(notification.read_at)}
                      >
                        <span className="notification-indicator" />
                        <span className="notification-copy">
                          <strong>{notification.title}</strong>
                          <span>{notification.body}</span>
                          <small>{notificationDateFormatter.format(new Date(notification.created_at))}</small>
                        </span>
                        {!notification.read_at && <span className="unread-label">New</span>}
                      </button>
                      <button
                        className="quiet-button danger-button notification-delete"
                        aria-label={`Delete notification: ${notification.title}`}
                        onClick={() => deleteNotification(notification)}
                      >
                        Delete
                      </button>
                    </article>
                  ))}
                </div>
                {notificationNextCursor !== null && (
                    <button
                      className="secondary-button load-more"
                      onClick={loadOlderNotifications}
                      disabled={loadingOlderNotifications}
                    >
                      {loadingOlderNotifications ? 'Loading older notifications…' : 'Load older notifications'}
                    </button>
                )}
              </>
            ) : <div className="empty-state"><h2>All quiet for now</h2><p>Your reminders and schedule notices will show up here.</p></div>}
          </div>
        )}
        <ThemeFooter darkMode={darkMode} onThemeChange={setDarkMode} />
      </main>
      {toast && <div className="toast" role="status">{toast}</div>}
      {modalTask !== undefined && (
        <TaskForm
          key={modalTask?.id ?? 'new'}
          task={modalTask}
          initialFrequency={newTaskDefaults?.frequency ?? 'daily'}
          initialDueDate={newTaskDefaults?.dueDate}
          onClose={() => {
            setModalTask(undefined);
            setNewTaskDefaults(null);
          }}
          onSave={saveTask}
        />
      )}
    </div>
  );
}
