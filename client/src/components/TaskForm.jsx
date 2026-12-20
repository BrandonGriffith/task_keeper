import { useLayoutEffect, useRef, useState } from 'react';
import { friendlyErrorMessage } from '../api.js';
import {
  characterCountText,
  dateStringInTimezone,
  localTimezone,
  weekdays,
} from '../lib/format.js';

export function defaultTaskSchedule(now = new Date()) {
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

export function hasUnsavedChanges(initial, current) {
  return Object.keys(initial).some((key) => String(initial[key]) !== String(current[key]));
}

// A prefilled date (for example from the Calendar) can never start in the past.
export function clampNewDueDate(initialDueDate, fallback, today) {
  if (!initialDueDate) return fallback;
  return initialDueDate < today ? today : initialDueDate;
}

// Date and time for a new task. The default time is ten minutes from now; late in the
// evening that wraps past midnight, so the default date is tomorrow. If a prefilled date
// (from the Calendar) is today, keep the date the user picked and use 23:59 instead of
// the wrapped early-morning time, which would already be past today.
export function newTaskDueDateTime(initialDueDate, defaults, today) {
  const dueDate = clampNewDueDate(initialDueDate, defaults.dueDate, today);
  const wrappedPastMidnight = defaults.dueDate > today;
  return {
    dueDate,
    dueTime: dueDate === today && wrappedPastMidnight ? '23:59' : defaults.dueTime,
  };
}

export function TaskForm({ task, onClose, onSave, initialFrequency = 'daily', initialDueDate }) {
  const dialogRef = useRef(null);
  const previousFocus = useRef(document.activeElement);
  const [busy, setBusy] = useState(false);
  const closeRef = useRef(onClose);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const returnFocusTo = previousFocus.current;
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
      if (returnFocusTo?.isConnected) returnFocusTo.focus();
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
  const [form, setForm] = useState(() => {
    const initialDue = newTaskDueDateTime(initialDueDate, defaults, dateStringInTimezone(now, localTimezone()));
    return {
      title: task?.title ?? '',
      description: task?.description ?? '',
      frequency: task?.frequency ?? initialFrequency,
      dueDate: task?.due_date ?? initialDue.dueDate,
      dueTime: task?.due_time?.slice(0, 5) ?? initialDue.dueTime,
      timezone: task?.timezone ?? localTimezone(),
      weeklyDay: task?.weekly_day ?? defaults.weeklyDay,
      monthlyDay: task?.monthly_day ?? Math.min(defaults.monthlyDay, monthLength),
      yearlyMonth: task?.yearly_month ?? defaults.yearlyMonth,
      yearlyDay: task?.yearly_day ?? defaults.yearlyDay,
    };
  });
  const initialForm = useRef(form);
  closeRef.current = () => {
    if (busy) return;
    if (hasUnsavedChanges(initialForm.current, form) && !window.confirm('Discard your changes?')) return;
    onClose();
  };
  const [error, setError] = useState('');
  const today = dateStringInTimezone(now, form.timezone);
  // Offer this device's zone when the task uses another one (for example after moving), and a
  // way back to the saved zone before saving.
  const deviceTimezone = localTimezone();
  const otherTimezone = form.timezone !== deviceTimezone ? deviceTimezone : initialForm.current.timezone;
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
    if (!form.title.trim()) {
      setError('Please enter a task name.');
      return;
    }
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
          <button className="icon-button" aria-label="Close" disabled={busy} onClick={() => closeRef.current()}>×</button>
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
              {characterCountText(form.title, 120) && (
                <small className="character-count">{characterCountText(form.title, 120)}</small>
              )}
            </label>
            <label>
              Notes <span className="optional">(optional)</span>
              <textarea
                rows="3"
                maxLength="2000"
                value={form.description}
                onChange={(event) => setForm({ ...form, description: event.target.value })}
              />
              {characterCountText(form.description, 2000) && (
                <small className="character-count">{characterCountText(form.description, 2000)}</small>
              )}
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
                  min={!task ? today : undefined}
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
          <div className="timezone-note">
            <p>Times follow this task's timezone: <strong>{form.timezone}</strong></p>
            {otherTimezone !== form.timezone && (
              <>
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => setForm({ ...form, timezone: otherTimezone })}
                >
                  {otherTimezone === deviceTimezone ? 'Use my timezone' : 'Keep the original timezone'} ({otherTimezone})
                </button>
                <p>The due time stays {form.dueTime || 'the same'} on the clock, in the timezone you choose.</p>
              </>
            )}
          </div>
          {error && <p id="task-form-error" className="error-message" role="alert">{error}</p>}
          <div className="form-actions">
            <button type="button" className="secondary-button" disabled={busy} onClick={() => closeRef.current()}>Cancel</button>
            <button className="primary-button" disabled={busy}>
              {busy ? 'Saving…' : task ? 'Save changes' : 'Create task'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
