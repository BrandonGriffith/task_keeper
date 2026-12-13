import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cachedFormatterCount,
  firstOccurrence,
  localDateParts,
  missedOccurrenceExpiresAt,
  nextOccurrence,
  occurrenceDayHasArrived,
  occurrenceDateAdjusted,
  scheduledOccurrencesBetween,
} from '../src/recurrence.js';

test('calendar projections include all monthly dates and flag dates clamped to month end', () => {
  const occurrences = scheduledOccurrencesBetween({
    frequency: 'monthly',
    timezone: 'UTC',
    dueTime: '09:00',
    monthlyDay: 31,
  }, new Date('2026-02-01T00:00:00.000Z'), new Date('2026-04-01T00:00:00.000Z'));

  assert.deepEqual(occurrences.map(({ dueAt, dateAdjusted }) => ({
    dueAt: dueAt.toISOString(),
    dateAdjusted,
  })), [
    { dueAt: '2026-02-28T09:00:00.000Z', dateAdjusted: true },
    { dueAt: '2026-03-31T09:00:00.000Z', dateAdjusted: false },
  ]);
});

test('calendar projections preserve daily local times through daylight-saving changes', () => {
  const occurrences = scheduledOccurrencesBetween({
    frequency: 'daily',
    timezone: 'America/New_York',
    dueTime: '09:00',
  }, new Date('2026-03-07T05:00:00.000Z'), new Date('2026-03-10T04:00:00.000Z'));

  assert.deepEqual(occurrences.map(({ dueAt }) => dueAt.toISOString()), [
    '2026-03-07T14:00:00.000Z',
    '2026-03-08T13:00:00.000Z',
    '2026-03-09T13:00:00.000Z',
  ]);
});

test('calendar projections include only dates within the instant range', () => {
  const occurrences = scheduledOccurrencesBetween({
    frequency: 'once',
    dueDate: '2026-11-30',
    dueTime: '09:00',
    timezone: 'America/New_York',
  }, new Date('2026-11-30T14:00:00.001Z'), new Date('2026-12-01T14:00:00.000Z'));

  assert.deepEqual(occurrences, []);
});

test('calendar projections do not show recurring dates before a task was created', () => {
  const occurrences = scheduledOccurrencesBetween({
    frequency: 'daily',
    dueTime: '09:00',
    timezone: 'UTC',
    createdAt: new Date('2026-03-02T10:00:00.000Z'),
  }, new Date('2026-03-01T00:00:00.000Z'), new Date('2026-03-05T00:00:00.000Z'));

  assert.deepEqual(occurrences.map(({ dueAt }) => dueAt.toISOString()), [
    '2026-03-03T09:00:00.000Z',
    '2026-03-04T09:00:00.000Z',
  ]);
});

test('calendar projections do not apply an edited recurring schedule retroactively', () => {
  const occurrences = scheduledOccurrencesBetween({
    frequency: 'daily',
    dueTime: '09:00',
    timezone: 'UTC',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    scheduleChangedAt: new Date('2026-03-02T10:00:00.000Z'),
  }, new Date('2026-03-01T00:00:00.000Z'), new Date('2026-03-05T00:00:00.000Z'));

  assert.deepEqual(occurrences.map(({ dueAt }) => dueAt.toISOString()), [
    '2026-03-03T09:00:00.000Z',
    '2026-03-04T09:00:00.000Z',
  ]);
});

test('monthly recurrence clamps a selected day to the end of shorter months', () => {
  const occurrence = nextOccurrence({
    frequency: 'monthly',
    timezone: 'UTC',
    dueTime: '09:00',
    monthlyDay: 31,
  }, '2026-01-31T09:00:00.000Z');

  assert.equal(occurrence.dueAt.toISOString(), '2026-02-28T09:00:00.000Z');
  assert.equal(occurrence.dateAdjusted, true);
});

test('daily recurrence keeps its local due hour through a daylight-saving transition', () => {
  const occurrence = nextOccurrence({
    frequency: 'daily',
    timezone: 'America/New_York',
    dueTime: '09:00',
  }, '2026-03-07T14:00:00.000Z');

  assert.equal(occurrence.dueAt.toISOString(), '2026-03-08T13:00:00.000Z');
});

test('a nonexistent spring-forward due time shifts forward by the DST gap', () => {
  const occurrence = firstOccurrence({
    frequency: 'daily',
    timezone: 'America/New_York',
    dueTime: '02:30',
  }, new Date('2026-03-08T05:00:00.000Z'));

  assert.equal(occurrence.dueAt.toISOString(), '2026-03-08T07:30:00.000Z');
});

test('a repeated local due time uses its first occurrence', () => {
  const london = { frequency: 'daily', timezone: 'Europe/London', dueTime: '01:30' };
  assert.equal(
    nextOccurrence(london, '2026-10-24T00:30:00.000Z').dueAt.toISOString(),
    '2026-10-25T00:30:00.000Z',
  );
  assert.equal(
    firstOccurrence(london, new Date('2026-10-25T00:45:00.000Z')).dueAt.toISOString(),
    '2026-10-26T01:30:00.000Z',
  );

  const lordHowe = { frequency: 'daily', timezone: 'Australia/Lord_Howe', dueTime: '01:45' };
  assert.equal(
    nextOccurrence(lordHowe, '2026-04-03T14:45:00.000Z').dueAt.toISOString(),
    '2026-04-04T14:45:00.000Z',
  );
});

test('one-time schedules resolve the selected local date and never produce a next occurrence', () => {
  const schedule = {
    frequency: 'once',
    dueDate: '2026-11-30',
    dueTime: '09:00',
    timezone: 'America/New_York',
  };
  const first = firstOccurrence(schedule, new Date('2027-01-01T00:00:00.000Z'));

  assert.equal(first.dueAt.toISOString(), '2026-11-30T14:00:00.000Z');
  assert.equal(first.dateAdjusted, false);
  assert.equal(nextOccurrence(schedule, first.dueAt), null);
});

test('low four-digit years remain intact during one-time and monthly scheduling', () => {
  const oneTime = firstOccurrence({
    frequency: 'once',
    dueDate: '0099-01-01',
    dueTime: '09:00',
    timezone: 'UTC',
  }, new Date('2026-01-01T00:00:00.000Z'));
  const monthly = nextOccurrence({
    frequency: 'monthly',
    timezone: 'UTC',
    dueTime: '09:00',
    monthlyDay: 31,
  }, '0099-01-31T09:00:00.000Z');

  assert.equal(oneTime.dueAt.toISOString(), '0099-01-01T09:00:00.000Z');
  assert.equal(monthly.dueAt.toISOString(), '0099-02-28T09:00:00.000Z');
});

test('calendar projection handles month grids that begin in year zero', () => {
  const occurrences = scheduledOccurrencesBetween({
    frequency: 'once',
    dueDate: '0001-01-01',
    dueTime: '09:00',
    timezone: 'UTC',
  }, new Date('0000-12-31T00:00:00.000Z'), new Date('0001-02-05T00:00:00.000Z'));

  assert.deepEqual(occurrences.map(({ dueAt }) => dueAt.toISOString()), [
    '0001-01-01T09:00:00.000Z',
  ]);
});

test('calendar projection and expiry handle dates at the upper supported year boundary', () => {
  const occurrences = scheduledOccurrencesBetween({
    frequency: 'daily',
    timezone: 'UTC',
    dueTime: '09:00',
  }, new Date('9999-12-30T00:00:00.000Z'), new Date('9999-12-31T00:00:00.000Z'));

  assert.deepEqual(occurrences.map(({ dueAt }) => dueAt.toISOString()), [
    '9999-12-30T09:00:00.000Z',
  ]);
  assert.equal(
    missedOccurrenceExpiresAt({ timezone: 'UTC' }, new Date('9999-12-31T09:00:00.000Z')).toISOString(),
    '+010000-01-01T00:00:00.000Z',
  );
});

test('a skipped local calendar date shifts forward and daily recurrence advances', () => {
  const task = { frequency: 'daily', timezone: 'Pacific/Apia', dueTime: '12:00' };
  const next = nextOccurrence(task, '2011-12-29T22:00:00.000Z');

  assert.equal(next.dueAt.toISOString(), '2011-12-30T22:00:00.000Z');
  assert.equal(nextOccurrence(task, next.dueAt).dueAt.toISOString(), '2011-12-31T22:00:00.000Z');
  assert.equal(
    missedOccurrenceExpiresAt(task, '2011-12-29T22:00:00.000Z').toISOString(),
    '2011-12-30T10:00:00.000Z',
  );
});

test('monthly and yearly schedules advance after a skipped date crosses a month or year', () => {
  const monthly = {
    frequency: 'monthly', timezone: 'Pacific/Kiritimati', dueTime: '12:00', monthlyDay: 31,
  };
  const yearly = {
    frequency: 'yearly', timezone: 'Pacific/Kiritimati', dueTime: '12:00', yearlyMonth: 12, yearlyDay: 31,
  };
  const shiftedMonthly = nextOccurrence(monthly, '1994-11-30T22:00:00.000Z');
  const shiftedYearly = nextOccurrence(yearly, '1993-12-31T22:00:00.000Z');
  const afterSkippedMonthly = nextOccurrence(monthly, shiftedMonthly.dueAt);
  const clampedMonthly = nextOccurrence(monthly, afterSkippedMonthly.dueAt);
  assert.equal(shiftedMonthly.dueAt.toISOString(), '1994-12-31T22:00:00.000Z');
  assert.equal(shiftedYearly.dueAt.toISOString(), '1994-12-31T22:00:00.000Z');
  assert.equal(afterSkippedMonthly.dueAt.toISOString(), '1995-01-30T22:00:00.000Z');
  assert.equal(clampedMonthly.dueAt.toISOString(), '1995-02-27T22:00:00.000Z');
  assert.equal(nextOccurrence(yearly, shiftedYearly.dueAt).dueAt.toISOString(), '1995-12-30T22:00:00.000Z');
  assert.equal(occurrenceDateAdjusted(monthly, shiftedMonthly.dueAt), false);
  assert.equal(occurrenceDateAdjusted(monthly, clampedMonthly.dueAt), true);
});

test('a daily missed occurrence expires at midnight in its schedule timezone', () => {
  const task = {
    frequency: 'daily',
    timezone: 'America/New_York',
    dueTime: '11:59',
  };
  const dueAt = new Date('2026-11-11T16:59:00.000Z');
  const beforeLocalMidnight = new Date('2026-11-12T03:44:00.000Z');
  const staleStoredExpiry = new Date('2026-11-12T00:00:00.000Z');
  const expiresAt = missedOccurrenceExpiresAt(task, dueAt);

  assert.ok(staleStoredExpiry < beforeLocalMidnight);
  assert.equal(expiresAt.toISOString(), '2026-11-12T05:00:00.000Z');
  assert.ok(expiresAt > beforeLocalMidnight);
});

test('missed weekly, monthly, and yearly occurrences expire after their own due day', () => {
  const cases = [
    {
      task: {
        frequency: 'weekly',
        timezone: 'UTC',
        dueTime: '09:00',
        weeklyDay: 2,
      },
      dueAt: '2026-11-10T09:00:00.000Z',
      expectedExpiry: '2026-11-11T00:00:00.000Z',
    },
    {
      task: {
        frequency: 'monthly',
        timezone: 'UTC',
        dueTime: '09:00',
        monthlyDay: 31,
      },
      dueAt: '2026-01-31T09:00:00.000Z',
      expectedExpiry: '2026-02-01T00:00:00.000Z',
    },
    {
      task: {
        frequency: 'yearly',
        timezone: 'UTC',
        dueTime: '09:00',
        yearlyMonth: 11,
        yearlyDay: 12,
      },
      dueAt: '2026-11-12T09:00:00.000Z',
      expectedExpiry: '2026-11-13T00:00:00.000Z',
    },
  ];

  for (const { task, dueAt, expectedExpiry } of cases) {
    assert.equal(
      missedOccurrenceExpiresAt(task, dueAt).toISOString(),
      expectedExpiry,
      `${task.frequency} occurrence should expire after its own due day`,
    );
  }
});

test('an occurrence cannot be completed before its local due day', () => {
  const dueAt = new Date('2026-11-12T16:59:00.000Z');

  assert.equal(
    occurrenceDayHasArrived(
      dueAt,
      'America/New_York',
      new Date('2026-11-12T04:39:00.000Z'),
    ),
    false,
  );
  assert.equal(
    occurrenceDayHasArrived(
      dueAt,
      'America/New_York',
      new Date('2026-11-12T12:00:00.000Z'),
    ),
    true,
  );
  assert.equal(
    occurrenceDayHasArrived(
      dueAt,
      'America/New_York',
      new Date('2026-11-13T04:00:00.000Z'),
    ),
    true,
  );
});

test('the time zone formatter cache stays bounded', () => {
  const instant = new Date('2026-01-01T00:00:00Z');
  for (let minutes = 0; minutes < 60; minutes += 1) {
    for (let hours = 0; hours < 6; hours += 1) {
      const zone = `+${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
      localDateParts(instant, zone);
    }
  }
  assert.ok(cachedFormatterCount() <= 200, `cache holds ${cachedFormatterCount()}`);
  assert.ok(cachedFormatterCount() > 0);
});
