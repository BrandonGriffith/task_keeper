import {
  dateKeyInTimezone,
  formatDue,
  formatOneTimeSchedule,
  frequencyLabel,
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
  const isOpen = Boolean(task.occurrence_id);
  const dueNow = task.due_at && new Date(task.due_at) <= now;
  const dueDay = task.due_at && task.timezone
    ? dateKeyInTimezone(new Date(task.due_at), task.timezone)
    : null;
  const canComplete = dueDay !== null
    && dueDay === dateKeyInTimezone(now, task.timezone);
  const completeHelpId = `complete-help-${task.id}-${task.occurrence_id ?? task.due_at ?? 'none'}`;
  // Past Calendar entries carry their outcome without an open occurrence to act on.
  const isFinished = !isOpen && (task.occurrence_status === 'completed' || task.occurrence_status === 'missed');
  const completeHelp = task.archived || isFinished || canComplete && isOpen ? null
    : isOpen ? 'Can be completed on the due day'
      : showDisabledComplete ? 'Only the current occurrence can be completed' : null;
  const isMissed = task.occurrence_status === 'missed';
  const isSnoozed = task.snoozed_until && new Date(task.snoozed_until) > now;
  const dueLabel = isSnoozed
    ? 'Snoozed until'
    : isMissed ? 'Missed occurrence'
      : task.occurrence_status === 'completed' ? 'Completed'
      : isOpen ? 'Next due'
        : task.frequency === 'once'
          ? task.one_time_completed_at ? 'Completed' : task.next_due_at ? 'Scheduled for' : 'No upcoming occurrence'
          : 'Schedule';
  const displayedDue = isSnoozed ? task.snoozed_until : task.due_at;
  // A finished entry may come from an earlier date of a one-time task, so show its own due time.
  const dueText = task.frequency === 'once' && !isOpen && !isFinished
    ? formatOneTimeSchedule(task.due_date, task.due_time)
    : formatDue(displayedDue, task.timezone);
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
      {task.description && <p className="task-description">{task.description}</p>}
      <div className="task-card-bottom">
        <div>
          <p className="due-label">{dueLabel}</p>
          <p className="due-date">{dueText}</p>
          {task.date_adjusted && (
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
