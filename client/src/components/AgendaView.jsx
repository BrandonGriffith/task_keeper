import {
  dateKeyInTimezone,
  formatAgendaTime,
  groupAgendaOccurrences,
  relativeDayLabel,
} from '../lib/format.js';

export function AgendaView({ occurrences, onComplete, onSnooze, pendingActions, now = new Date() }) {
  const groups = groupAgendaOccurrences(occurrences).map((group) => {
    const relativeDay = relativeDayLabel(group.dateKey, now);
    return relativeDay ? { ...group, label: `${relativeDay} · ${group.label}` } : group;
  });
  if (!groups.length) {
    return (
      <div className="empty-state">
        <h2>Nothing on the agenda</h2>
        <p>Upcoming task occurrences will appear here.</p>
      </div>
    );
  }

  return (
    <div className="agenda-list" data-focus-list>
      {groups.map((group) => (
        <section className="agenda-day" key={group.dateKey} aria-label={group.label}>
          <h2 className="agenda-day-heading">{group.label}</h2>
          <div className="agenda-day-items">
            {group.occurrences.map((occurrence) => {
              const dueAt = new Date(occurrence.due_at);
              const dueToday = dateKeyInTimezone(dueAt, occurrence.timezone)
                === dateKeyInTimezone(now, occurrence.timezone);
              const dueNow = dueAt <= now;
              const busy = Boolean(pendingActions?.has(occurrence.id));
              const isMissed = occurrence.status === 'missed';
              const isSnoozed = occurrence.snoozed_until
                && new Date(occurrence.snoozed_until) > now;
              return (
                <article
                  className={`agenda-item ${isMissed ? 'agenda-item-missed' : ''}`}
                  key={occurrence.id}
                  data-focus-item={occurrence.id}
                >
                  <span className="agenda-indicator" aria-hidden="true" />
                  <div className="agenda-item-copy">
                    <h3>{occurrence.title}</h3>
                    <div className="agenda-item-meta">
                      <time dateTime={dueAt.toISOString()}>
                        {formatAgendaTime(dueAt, occurrence.timezone)}
                      </time>
                      <span className={`agenda-status ${isMissed ? 'agenda-status-missed' : ''}`}>
                        {isMissed ? 'Missed' : isSnoozed ? 'Snoozed' : dueNow ? 'Due' : 'Upcoming'}
                      </span>
                    </div>
                    {occurrence.description && (
                      <p className="agenda-notes">{occurrence.description}</p>
                    )}
                    {isSnoozed && (
                      <p className="agenda-snooze-note">
                        Snoozed until {formatAgendaTime(occurrence.snoozed_until, occurrence.timezone)}
                      </p>
                    )}
                    {!dueToday && (
                      <p className="helper-text" id={`complete-help-${occurrence.id}`}>
                        Can be completed on the due day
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
                      aria-describedby={dueToday ? undefined : `complete-help-${occurrence.id}`}
                      onClick={() => onComplete(occurrence.id)}
                      disabled={busy || !dueToday}
                    >
                      Complete
                    </button>
                    {dueToday && (isMissed || dueNow) && (
                      <button
                        type="button"
                        className="quiet-button"
                        aria-label={`Snooze ${occurrence.title} for 30 minutes`}
                        onClick={() => onSnooze(occurrence.id)}
                        disabled={busy}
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
