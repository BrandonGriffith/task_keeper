import assert from 'node:assert/strict';
import test from 'node:test';
import { characterCountText, frequencyLabel, isLongNote } from '../src/lib/format.js';

test('yearly schedules are labelled with the month name, not an ambiguous m/d', () => {
  assert.equal(
    frequencyLabel({ frequency: 'yearly', yearly_month: 3, yearly_day: 5 }),
    'Yearly · March 5',
  );
  assert.equal(
    frequencyLabel({ frequency: 'yearly', yearly_month: 12, yearly_day: 31 }),
    'Yearly · December 31',
  );
});

test('other frequency labels are unchanged', () => {
  assert.equal(frequencyLabel({ frequency: 'daily' }), 'Daily');
  assert.equal(frequencyLabel({ frequency: 'once' }), 'One time');
  assert.equal(frequencyLabel({ frequency: 'weekly', weekly_day: 1 }), 'Weekly · Monday');
  assert.equal(frequencyLabel({ frequency: 'monthly', monthly_day: 31 }), 'Monthly · day 31');
});

test('calendarDaysForMonth pads to whole weeks starting on Sunday', async () => {
  const { calendarDaysForMonth, localDateString } = await import('../src/lib/format.js');
  // February 2026 starts on a Sunday and has 28 days: exactly four weeks.
  const feb = calendarDaysForMonth(new Date(2026, 1, 1));
  assert.equal(feb.length, 28);
  assert.equal(localDateString(feb[0]), '2026-02-01');
  // March 2026 starts on a Sunday with 31 days: five weeks.
  assert.equal(calendarDaysForMonth(new Date(2026, 2, 1)).length, 35);
  // August 2026 starts on a Saturday, so the grid begins in July and spans six weeks.
  const aug = calendarDaysForMonth(new Date(2026, 7, 1));
  assert.equal(aug.length, 42);
  assert.equal(localDateString(aug[0]), '2026-07-26');
  assert.equal(aug.length % 7, 0);
});

test('agenda occurrences are sorted by due time and grouped by the viewer\'s local day', async () => {
  const { groupAgendaOccurrences, localTimezone, dateKeyInTimezone } = await import('../src/lib/format.js');
  const day = (offsetDays, hour) => {
    const date = new Date();
    date.setHours(hour, 0, 0, 0);
    date.setDate(date.getDate() + offsetDays);
    return date.toISOString();
  };
  const groups = groupAgendaOccurrences([
    { id: 'c', due_at: day(2, 9) },
    { id: 'b', due_at: day(1, 15) },
    { id: 'a', due_at: day(1, 8) },
  ]);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].occurrences.map((item) => item.id), ['a', 'b']);
  assert.deepEqual(groups[1].occurrences.map((item) => item.id), ['c']);
  assert.equal(groups[0].dateKey, dateKeyInTimezone(new Date(day(1, 8)), localTimezone()));
  assert.deepEqual(groupAgendaOccurrences([]), []);
});

test('dateKeyInTimezone uses the calendar day in the given time zone', async () => {
  const { dateKeyInTimezone, formatDue, formatOneTimeSchedule } = await import('../src/lib/format.js');
  const instant = new Date('2026-03-01T02:30:00.000Z');
  assert.equal(dateKeyInTimezone(instant, 'UTC'), 20260301);
  assert.equal(dateKeyInTimezone(instant, 'America/Los_Angeles'), 20260228);
  assert.equal(dateKeyInTimezone(instant, 'Pacific/Auckland'), 20260301);
  assert.equal(formatDue(null, 'UTC'), 'No open occurrence');
  assert.equal(formatOneTimeSchedule('', '09:00'), 'No open occurrence');
  assert.equal(formatOneTimeSchedule('2026-03-01', null), 'No open occurrence');
});

test('local date helpers zero-pad and agree with each other', async () => {
  const { localCalendarDate, localDateKey, localDateString, localMonthString } = await import('../src/lib/format.js');
  const date = localCalendarDate(2026, 0, 5);
  assert.equal(localDateString(date), '2026-01-05');
  assert.equal(localMonthString(date), '2026-01');
  assert.equal(localDateKey(date), 20260105);
  const old = localCalendarDate(987, 11, 31);
  assert.equal(localDateString(old), '0987-12-31');
  // Day overflow rolls into the next month rather than producing an invalid date.
  assert.equal(localDateString(localCalendarDate(2026, 0, 32)), '2026-02-01');
});

test('time labels name the zone only when the task zone differs from the viewer zone', async () => {
  const { formatAgendaTime, formatCalendarTime, formatDue, localTimezone } = await import('../src/lib/format.js');
  const local = localTimezone();
  const other = local === 'Asia/Tokyo' ? 'UTC' : 'Asia/Tokyo';
  const instant = '2026-06-01T12:00:00.000Z';
  const sameZone = formatDue(instant, local);
  const otherZone = formatDue(instant, other);
  assert.equal(sameZone, new Intl.DateTimeFormat(undefined, { timeZone: local, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(instant)));
  assert.match(otherZone, /(GMT|UTC|[A-Z]{2,5})/);
  assert.notEqual(otherZone, new Intl.DateTimeFormat(undefined, { timeZone: other, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(instant)));
  assert.ok(!formatAgendaTime(instant, local).includes('task time'));
  assert.ok(formatAgendaTime(instant, other).includes('task time'));
  assert.equal(formatCalendarTime(instant, other), formatCalendarTime(instant, local));
});

test('snooze confirmation names the actual snooze time, and the day when it is not today', async () => {
  const { snoozeMessage, formatCalendarTime } = await import('../src/lib/format.js');
  const now = new Date(2030, 0, 15, 23, 45);
  const sameDay = new Date(2030, 0, 15, 23, 59);
  const nextDay = new Date(2030, 0, 16, 0, 0);
  assert.equal(snoozeMessage(sameDay.toISOString(), now), `Reminder snoozed until ${formatCalendarTime(sameDay)}.`);
  assert.match(snoozeMessage(nextDay.toISOString(), now), / on \S+\.$/);
  assert.equal(snoozeMessage(undefined, now), 'Reminder snoozed.');
});

test('agenda days are labelled Today and Tomorrow, across month and year ends', async () => {
  const { relativeDayLabel } = await import('../src/lib/format.js');
  const now = new Date(2030, 11, 31, 23, 30);
  assert.equal(relativeDayLabel(20301231, now), 'Today');
  assert.equal(relativeDayLabel(20310101, now), 'Tomorrow');
  assert.equal(relativeDayLabel(20310102, now), null);
  assert.equal(relativeDayLabel(20301230, now), null);
});

test('saved schedule times name the timezone only when it is not the viewer’s', async () => {
  const { formatOneTimeSchedule, formatScheduleTime, localTimezone } = await import('../src/lib/format.js');
  const foreign = localTimezone() === 'Asia/Tokyo' ? 'America/New_York' : 'Asia/Tokyo';
  assert.ok(formatScheduleTime('09:00', foreign).endsWith(` (${foreign})`));
  assert.ok(formatOneTimeSchedule('2026-03-01', '09:00', foreign).endsWith(` (${foreign})`));
  assert.doesNotMatch(formatScheduleTime('09:00', localTimezone()), /\(/);
  assert.doesNotMatch(formatOneTimeSchedule('2026-03-01', '09:00', localTimezone()), /\(/);
});

test('a task completed late counts as completed in History, not missed', async () => {
  const { historyOutcome } = await import('../src/lib/format.js');
  const missedAt = '2026-03-01T09:01:00.000Z';
  assert.deepEqual(historyOutcome({ status: 'completed', missed_at: missedAt }), { missed: false, label: 'Completed late' });
  assert.deepEqual(historyOutcome({ status: 'completed', missed_at: null }), { missed: false, label: 'Completed' });
  assert.deepEqual(historyOutcome({ status: 'missed', missed_at: missedAt }), { missed: true, label: 'Missed' });
});

test('notes over four lines or about 320 characters count as long', () => {
  assert.equal(isLongNote(''), false);
  assert.equal(isLongNote('Buy milk'), false);
  assert.equal(isLongNote('1\n2\n3\n4'), false);
  assert.equal(isLongNote('1\n2\n3\n4\n5'), true);
  assert.equal(isLongNote('x'.repeat(321)), true);
});

test('the character count appears only within 20% of the limit', () => {
  assert.equal(characterCountText('x'.repeat(95), 120), null);
  assert.equal(characterCountText('x'.repeat(96), 120), '96/120');
  assert.equal(characterCountText('x'.repeat(120), 120), '120/120');
  assert.equal(characterCountText(undefined, 120), null);
});
