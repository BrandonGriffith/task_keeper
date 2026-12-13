import assert from 'node:assert/strict';
import test from 'node:test';
import bcrypt from 'bcryptjs';
import { HttpError } from '../src/errors.js';
import {
  parseCalendarRange,
  parseCredentials,
  parseLoginCredentials,
  parseTaskInput,
} from '../src/validation.js';

const dailyTask = {
  title: '  Stretch  ',
  frequency: 'daily',
  dueTime: '09:30',
  timezone: 'America/New_York',
};

function assertHttpError(callback, message) {
  assert.throws(callback, (error) => (
    error instanceof HttpError
    && error.statusCode === 400
    && error.message === message
  ));
}

test('credentials trim and normalize email addresses', () => {
  assert.deepEqual(parseCredentials({
    email: '  User@Example.com ',
    password: 'a secure password',
  }), {
    email: 'user@example.com',
    password: 'a secure password',
  });
});

test('calendar range requires a valid positive range of no more than 43 days', () => {
  const range = parseCalendarRange({
    start_at: '2030-01-01T00:00:00.000Z',
    end_at: '2030-02-12T00:00:00.000Z',
  });
  assert.equal(range.startAt.toISOString(), '2030-01-01T00:00:00.000Z');
  assert.equal(range.endAt.toISOString(), '2030-02-12T00:00:00.000Z');

  assertHttpError(() => parseCalendarRange({
    start_at: '2030-02-12T00:00:00.000Z',
    end_at: '2030-01-01T00:00:00.000Z',
  }), 'Choose a valid calendar range');
  assertHttpError(() => parseCalendarRange({
    start_at: '2030-01-01T00:00:00.000Z',
    end_at: '2030-02-14T00:00:00.000Z',
  }), 'Choose a shorter calendar range');
  assert.throws(() => parseCalendarRange({
    start_at: 'not-a-date',
    end_at: '2030-01-02T00:00:00.000Z',
  }));
});

test('calendar range accepts native ISO timestamps just beyond year 9999', () => {
  const range = parseCalendarRange({
    start_at: '9999-12-01T00:00:00.000Z',
    end_at: '+010000-01-08T00:00:00.000Z',
  });

  assert.equal(range.startAt.toISOString(), '9999-12-01T00:00:00.000Z');
  assert.equal(range.endAt.toISOString(), '+010000-01-08T00:00:00.000Z');
  assert.throws(() => parseCalendarRange({
    start_at: '9999-12-01T00:00:00.000Z',
    end_at: '+010000-02-30T00:00:00.000Z',
  }));
});

test('credentials enforce the minimum password length', () => {
  assert.throws(() => parseCredentials({
    email: 'user@example.com',
    password: '123456789',
  }));
});

test('credentials enforce bcrypt byte limits for multibyte passwords', () => {
  assert.equal(parseCredentials({
    email: 'user@example.com',
    password: 'é'.repeat(36),
  }).password, 'é'.repeat(36));

  assert.throws(() => parseCredentials({
    email: 'user@example.com',
    password: 'é'.repeat(37),
  }));
});

test('legacy passwords over the bcrypt byte limit remain usable for sign-in', async () => {
  const password = `${'a'.repeat(71)}é-old-password`;
  const hash = await bcrypt.hash(password, 4);
  const input = parseLoginCredentials({ email: 'User@Example.com', password });

  assert.equal(input.email, 'user@example.com');
  assert.equal(await bcrypt.compare(input.password, hash), true);
  assert.throws(() => parseCredentials({ email: input.email, password }));
  assert.throws(() => parseLoginCredentials({ email: input.email, password: 'x'.repeat(129) }));
});

test('credentials reject malformed or overlong email addresses', () => {
  for (const email of ['not-an-email', `${'a'.repeat(245)}@example.com`]) {
    assert.throws(() => parseCredentials({ email, password: 'long-enough-password' }));
  }
});

test('daily task input trims the title and defaults the description', () => {
  assert.deepEqual(parseTaskInput(dailyTask), {
    title: 'Stretch',
    description: '',
    frequency: 'daily',
    dueTime: '09:30',
    timezone: 'America/New_York',
  });
});

test('one-time task input requires a real local calendar date', () => {
  const input = {
    ...dailyTask,
    frequency: 'once',
    dueDate: '2026-11-30',
  };
  assert.equal(parseTaskInput(input).dueDate, '2026-11-30');

  assertHttpError(() => parseTaskInput({
    ...dailyTask,
    frequency: 'once',
  }), 'Choose a date for a one-time task');

  for (const dueDate of ['0000-01-01', '2026-02-29', '2026-13-01', '2026-11-3']) {
    assertHttpError(() => parseTaskInput({
      ...input,
      dueDate,
    }), 'Choose a valid date');
  }
});

test('task input rejects blank or oversized titles and invalid due times', () => {
  for (const title of ['   ', 'x'.repeat(121)]) {
    assert.throws(() => parseTaskInput({ ...dailyTask, title }));
  }
  for (const dueTime of ['9:30', '24:00', '12:60']) {
    assert.throws(() => parseTaskInput({ ...dailyTask, dueTime }));
  }
});

test('weekly tasks require a weekday in the supported range', () => {
  assertHttpError(() => parseTaskInput({
    ...dailyTask,
    frequency: 'weekly',
  }), 'Choose a weekday for a weekly task');

  for (const weeklyDay of [0, 6]) {
    assert.equal(parseTaskInput({
      ...dailyTask,
      frequency: 'weekly',
      weeklyDay,
    }).weeklyDay, weeklyDay);
  }
  for (const weeklyDay of [-1, 7]) {
    assert.throws(() => parseTaskInput({
      ...dailyTask,
      frequency: 'weekly',
      weeklyDay,
    }));
  }
});

test('monthly tasks require a valid day of month', () => {
  assertHttpError(() => parseTaskInput({
    ...dailyTask,
    frequency: 'monthly',
  }), 'Choose a day for a monthly task');

  assert.equal(parseTaskInput({
    ...dailyTask,
    frequency: 'monthly',
    monthlyDay: 31,
  }).monthlyDay, 31);
  for (const monthlyDay of [0, 32]) {
    assert.throws(() => parseTaskInput({
      ...dailyTask,
      frequency: 'monthly',
      monthlyDay,
    }));
  }
});

test('yearly tasks require both month and day', () => {
  assertHttpError(() => parseTaskInput({
    ...dailyTask,
    frequency: 'yearly',
  }), 'Choose a month and day for a yearly task');
  assertHttpError(() => parseTaskInput({
    ...dailyTask,
    frequency: 'yearly',
    yearlyMonth: 1,
  }), 'Choose a month and day for a yearly task');
});

test('yearly tasks reject February 29 and dates that do not exist', () => {
  assertHttpError(() => parseTaskInput({
    ...dailyTask,
    frequency: 'yearly',
    yearlyMonth: 2,
    yearlyDay: 29,
  }), 'February 29 is not available for yearly tasks');
  assertHttpError(() => parseTaskInput({
    ...dailyTask,
    frequency: 'yearly',
    yearlyMonth: 4,
    yearlyDay: 31,
  }), 'That date does not exist in the selected month');
});

test('task input rejects invalid timezones', () => {
  assertHttpError(() => parseTaskInput({
    ...dailyTask,
    timezone: 'Not/A_Timezone',
  }), 'Choose a valid timezone');
});

test('task input stores the canonical spelling of a timezone', () => {
  for (const spelling of ['america/new_york', 'AMERICA/NEW_YORK', 'America/New_York']) {
    assert.equal(parseTaskInput({ ...dailyTask, timezone: spelling }).timezone, 'America/New_York');
  }
});
