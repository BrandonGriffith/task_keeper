import { useState } from 'react';
import {
  dateKeyInTimezone,
  formatDue,
  formatOneTimeSchedule,
  formatScheduleTime,
  frequencyLabel,
  isLongNote,
} from '../lib/format.js';

export function TaskCard({
  task,
  onEdit,
  onComplete,
  onSnooze,
  onArchive,
  onRestore,
  onDelete,
  showDisabledComplete = false,
  busy = false,
  now = new Date(),
}) {
  // Archiving pauses a task but keeps its open occurrence, whose date soon goes stale. An
  // archived card therefore shows the saved schedule instead of that occurrence's state.
  const isOpen = !task.archived && Boolean(task.occurrence_id);
  const occurrenceStatus = task.archived ? null : task.occurrence_status;
  const dueNow = task.due_at && new Date(task.due_at) <= now;
  const dueDay = task.due_at && task.timezone
    ? dateKeyInTimezone(new Date(task.due_at), task.timezone)
    : null;
  const canComplete = dueDay !== null
    && dueDay === dateKeyInTimezone(now, task.timezone);
  const completeHelpId = `complete-help-${task.id}-${task.occurrence_id ?? task.due_at ?? 'none'}`;
  // Past Calendar entries carry their outcome without an open occurrence to act on.
  const isFinished = !isOpen && (occurrenceStatus === 'completed' || occurrenceStatus === 'missed');
  const completeHelp = task.archived || isFinished || canComplete && isOpen ? null
    : isOpen ? 'Can be completed on the due day'
      : showDisabledComplete ? 'Only the current occurrence can be completed' : null;
  const isMissed = occurrenceStatus === 'missed';
  const isSnoozed = !task.archived && task.snoozed_until && new Date(task.snoozed_until) > now;
  const dueLabel = isSnoozed
    ? 'Snoozed until'
    : isMissed ? 'Missed occurrence'
      : occurrenceStatus === 'completed' ? 'Completed'
      : task.archived && (task.frequency !== 'once' || (task.next_due_at && !task.one_time_completed_at))
        ? 'Schedule paused'
      : isOpen ? 'Next due'
        : task.frequency === 'once'
          ? task.one_time_completed_at ? 'Completed' : task.next_due_at ? 'Scheduled for' : 'No upcoming occurrence'
          : 'Schedule';
  const displayedDue = isSnoozed ? task.snoozed_until : task.due_at;
  // A finished entry may come from an earlier date of a one-time task, so show its own due time.
  const dueText = task.frequency === 'once' && !isOpen && !isFinished
    ? formatOneTimeSchedule(task.due_date, task.due_time, task.timezone)
    : task.archived
      ? formatScheduleTime(task.due_time, task.timezone)
      : formatDue(displayedDue, task.timezone);
  const [notesExpanded, setNotesExpanded] = useState(false);
  const longNote = isLongNote(task.description);
  const notesId = `task-notes-${task.id}-${task.occurrence_id ?? task.due_at ?? 'none'}`;
  return (
    <article className={`task-card ${isMissed ? 'task-card-missed' : ''}`} data-focus-item={task.id}>
      <div className="task-card-top">
        <div className="task-title-wrap">
          <span className={`status-dot ${isMissed ? 'status-dot-missed' : ''}`} aria-hidden="true" />
          <div>
            <h3>{task.title}</h3>
            <p className="task-meta">{frequencyLabel(task)}</p>
          </div>
        </div>
        <button
          className="quiet-button"
          aria-label={`Edit ${task.title}`}
          onClick={() => onEdit(task)}
          disabled={task.archived}
        >
          Edit
        </button>
      </div>
      {task.description && (
        <>
          <p
            id={notesId}
            className={`task-description ${longNote && !notesExpanded ? 'task-description-clamped' : ''}`}
          >
            {task.description}
          </p>
          {longNote && (
            <button
              type="button"
              className="text-button notes-toggle"
              aria-expanded={notesExpanded}
              aria-controls={notesId}
              onClick={() => setNotesExpanded((expanded) => !expanded)}
            >
              {notesExpanded ? 'Show less' : 'Show more'}
            </button>
          )}
        </>
      )}
      <div className="task-card-bottom">
        <div>
          <p className="due-label">{dueLabel}</p>
          <p className="due-date">{dueText}</p>
          {task.date_adjusted && !task.archived && (
            <p className="adjustment-note">Moved to this month’s last day; see notification history.</p>
          )}
          {completeHelp && <p className="helper-text" id={completeHelpId}>{completeHelp}</p>}
        </div>
        <div className="task-actions">
          {!task.archived && (isOpen || (showDisabledComplete && !isFinished)) && (
            <>
              <button
                className="secondary-button small-button"
                title={isOpen && !canComplete ? 'Available on the due day' : undefined}
                aria-label={`Complete ${task.title}`}
                aria-describedby={completeHelp ? completeHelpId : undefined}
                onClick={() => onComplete(task.occurrence_id)}
                disabled={busy || !isOpen || !canComplete}
              >
                Complete
              </button>
              {isOpen && (isMissed || dueNow) && canComplete && (
                <button
                  className="quiet-button"
                  aria-label={`Snooze ${task.title} for 30 minutes`}
                  onClick={() => onSnooze(task.occurrence_id)}
                  disabled={busy}
                >
                  Snooze 30m
                </button>
              )}
            </>
          )}
          {task.archived ? (
            <>
              <button
                className="quiet-button"
                aria-label={`Restore ${task.title}`}
                onClick={() => onRestore(task.id)}
                disabled={busy}
              >
                Restore
              </button>
              <button
                className="quiet-button danger-button"
                aria-label={`Delete ${task.title} permanently`}
                onClick={() => onDelete(task)}
                disabled={busy}
              >
                Delete permanently
              </button>
            </>
          ) : <button
            className="quiet-button danger-button"
            aria-label={`Archive ${task.title}`}
            onClick={() => onArchive(task.id)}
            disabled={busy}
          >
            Archive
          </button>}
        </div>
      </div>
    </article>
  );
}
