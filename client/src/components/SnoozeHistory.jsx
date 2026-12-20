import { formatDue } from '../lib/format.js';

// A History entry lists up to two snoozes in full. More are summed up as a count that opens to
// the full list, so a task snoozed many times does not fill the page.
export function SnoozeHistory({ snoozes, timezone }) {
  if (!snoozes?.length) return null;
  const lines = snoozes.map((snoozedAt, index) => (
    <p key={`${snoozedAt}-${index}`}>Snoozed {formatDue(snoozedAt, timezone)}</p>
  ));
  if (snoozes.length <= 2) return lines;
  return (
    <details className="snooze-history">
      <summary>Snoozed {snoozes.length} times</summary>
      {lines}
    </details>
  );
}
