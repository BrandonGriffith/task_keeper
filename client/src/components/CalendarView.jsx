import { useState } from 'react';
import { TaskCard } from './TaskCard.jsx';
import {
  calendarDaysForMonth,
  dateKeyInTimezone,
  formatAgendaDate,
  formatAgendaTime,
  formatCalendarTime,
  localCalendarDate,
  localDateKey,
  localDateString,
  localTimezone,
} from '../lib/format.js';

// Stable ref callback: runs once when the day view mounts, so focus moves to its heading.
// Skipped for a day view restored from the saved view after a reload (focusDayHeading).
function focusOnMount(element) {
  element?.focus();
}

export function CalendarView({
  month,
  occurrences,
  tasks = [],
  // Task actions in the day view need the task list; while it is missing the day view
  // explains why (loading, or failed with Retry) instead of quietly hiding the actions.
  tasksLoaded = true,
  tasksError = false,
  onRetryTasks,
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
  // False while the selected day was restored rather than opened by the user here.
  focusDayHeading = true,
  now = new Date(),
  busy = false,
  loading = false,
  pendingActions,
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
        onBack={() => {
          setSelectedDate(null);
          // Return focus to that day's button once the grid has rendered again.
          window.setTimeout(() => {
            document.querySelector(`.calendar-grid [data-date="${selectedDate}"]`)?.focus();
          }, 0);
        }}
        onEdit={onEdit}
        onComplete={onComplete}
        onSnooze={onSnooze}
        onArchive={onArchive}
        onRestore={onRestore}
        onDelete={onDelete}
        onCreateTask={onCreateTask}
        pendingActions={pendingActions}
        loading={loading}
        focusHeadingOnMount={focusDayHeading}
        tasksLoaded={tasksLoaded}
        tasksError={tasksError}
        onRetryTasks={onRetryTasks}
        now={now}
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
        <p className="muted calendar-empty-note">No tasks are scheduled for the dates shown.</p>
      )}
      <div className="calendar-grid" aria-busy={busy || undefined}>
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
                data-date={localDateString(day)}
                aria-label={`View tasks for ${dayLabel}${dayOccurrences.length
                  ? `: ${dayOccurrences.map((occurrence) => (
                    occurrence.status ? `${occurrence.title} (${occurrence.status})` : occurrence.title
                  )).join(', ')}`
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
                          className={`calendar-event ${occurrence.status ? `calendar-event-${occurrence.status}` : ''}`}
                          key={occurrence.id}
                          title={`${occurrence.title} · ${formatAgendaTime(dueAt, occurrence.timezone)}`}
                          aria-label={`${occurrence.title}, ${formatAgendaTime(dueAt, occurrence.timezone)}`}
                        >
                          <time dateTime={dueAt.toISOString()}>
                            {formatCalendarTime(dueAt, occurrence.timezone)}
                          </time>
                          <span>{occurrence.title}</span>
                          {occurrence.status && (
                            <small className="calendar-event-status">
                              {occurrence.status === 'completed' ? '✓ Done' : 'Missed'}
                            </small>
                          )}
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
  pendingActions,
  // True while the selected day's month range is still loading (for example right after
  // Today from another month); the day then shows a loading status, not "No tasks".
  loading = false,
  // Move focus to the day heading when the view mounts (the user just opened this day).
  focusHeadingOnMount = true,
  tasksLoaded = true,
  tasksError = false,
  onRetryTasks,
  now = new Date(),
}) {
  const timezone = localTimezone();
  const showLoading = loading && occurrences.length === 0;
  const isPastDay = localDateString(date) < localDateString(now);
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
          <h2 ref={focusHeadingOnMount ? focusOnMount : undefined} tabIndex={-1}>{label}</h2>
          <p className="muted">
            {showLoading
              ? 'Loading tasks…'
              : `${occurrences.length} ${occurrences.length === 1 ? 'task' : 'tasks'} scheduled`}
          </p>
        </div>
        {!isPastDay && (
          <button
            type="button"
            className="primary-button add-button"
            onClick={() => onCreateTask(localDateString(date))}
          >
            ＋ New task
          </button>
        )}
      </div>
      {occurrences.length > 0 && !tasksLoaded && (
        tasksError ? (
          <div className="calendar-day-actions-note">
            <p>Task actions are unavailable until your tasks load.</p>
            {onRetryTasks && (
              <button type="button" className="secondary-button small-button" onClick={onRetryTasks}>
                Retry
              </button>
            )}
          </div>
        ) : (
          <p className="calendar-day-actions-note" role="status">Loading task actions…</p>
        )
      )}
      {occurrences.length > 0 ? (
        <div className="calendar-day-task-list" data-focus-list>
          {occurrences.map((occurrence) => {
            if (occurrence.task) {
              return (
                <TaskCard
                  key={occurrence.id}
                  task={{
                    ...occurrence.task,
                    due_at: occurrence.due_at,
                    occurrence_id: occurrence.open_occurrence_id,
                    occurrence_status: occurrence.open_occurrence_status ?? occurrence.status ?? null,
                    snoozed_until: occurrence.open_snoozed_until,
                    date_adjusted: occurrence.date_adjusted,
                  }}
                  showDisabledComplete
                  busy={Boolean(pendingActions && (
                    pendingActions.has(occurrence.task.id)
                    || (occurrence.open_occurrence_id && pendingActions.has(occurrence.open_occurrence_id))
                  ))}
                  onEdit={() => onEdit(occurrence.task)}
                  onComplete={onComplete}
                  onSnooze={onSnooze}
                  onArchive={onArchive}
                  onRestore={onRestore}
                  onDelete={onDelete}
                  now={now}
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
      ) : showLoading ? (
        <div className="empty-state calendar-day-empty" role="status">
          <h2>Loading…</h2>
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
