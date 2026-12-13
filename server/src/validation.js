import { z } from 'zod';
import { HttpError } from './errors.js';

const loginCredentialsSchema = z.object({
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(10).max(128),
});
const credentialsSchema = loginCredentialsSchema.refine(
  ({ password }) => Buffer.byteLength(password, 'utf8') <= 72,
  { message: 'Password must not exceed 72 UTF-8 bytes', path: ['password'] },
);

function isCalendarRangeDateTime(value) {
  if (z.iso.datetime().safeParse(value).success) return true;
  if (!/^[+-]\d{6}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

const calendarRangeSchema = z.object({
  start_at: z.string().refine(isCalendarRangeDateTime),
  end_at: z.string().refine(isCalendarRangeDateTime),
});

const baseTask = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).default(''),
  frequency: z.enum(['once', 'daily', 'weekly', 'monthly', 'yearly']),
  dueTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  timezone: z.string().min(1).max(100),
  dueDate: z.string().optional(),
  weeklyDay: z.number().int().min(0).max(6).optional(),
  monthlyDay: z.number().int().min(1).max(31).optional(),
  yearlyMonth: z.number().int().min(1).max(12).optional(),
  yearlyDay: z.number().int().min(1).max(31).optional(),
});

export function parseCredentials(body) {
  return credentialsSchema.parse(body);
}

export function parseLoginCredentials(body) {
  return loginCredentialsSchema.parse(body);
}

export function parseCalendarRange(query) {
  const input = calendarRangeSchema.parse(query);
  const startAt = new Date(input.start_at);
  const endAt = new Date(input.end_at);
  if (endAt <= startAt) throw new HttpError(400, 'Choose a valid calendar range');
  if (endAt - startAt > 43 * 24 * 60 * 60 * 1000) {
    throw new HttpError(400, 'Choose a shorter calendar range');
  }
  return { startAt, endAt };
}

function validCalendarDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  if (Number(value.slice(0, 4)) < 1) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function parseTaskInput(body) {
  const input = baseTask.parse(body);
  if (input.frequency === 'once' && !input.dueDate) {
    throw new HttpError(400, 'Choose a date for a one-time task');
  }
  if (input.frequency === 'once' && !validCalendarDate(input.dueDate)) {
    throw new HttpError(400, 'Choose a valid date');
  }
  if (input.frequency === 'weekly' && input.weeklyDay === undefined) {
    throw new HttpError(400, 'Choose a weekday for a weekly task');
  }
  if (input.frequency === 'monthly' && input.monthlyDay === undefined) {
    throw new HttpError(400, 'Choose a day for a monthly task');
  }
  if (input.frequency === 'yearly' && (input.yearlyMonth === undefined || input.yearlyDay === undefined)) {
    throw new HttpError(400, 'Choose a month and day for a yearly task');
  }
  if (
    input.frequency === 'yearly'
    && input.yearlyMonth === 2
    && input.yearlyDay === 29
  ) {
    throw new HttpError(400, 'February 29 is not available for yearly tasks');
  }

  const isValidDate = input.frequency !== 'yearly'
    || input.yearlyDay <= new Date(Date.UTC(2000, input.yearlyMonth, 0)).getUTCDate();
  if (!isValidDate) throw new HttpError(400, 'That date does not exist in the selected month');

  try {
    // One canonical spelling per zone ('america/new_york' becomes 'America/New_York').
    input.timezone = new Intl.DateTimeFormat('en', { timeZone: input.timezone })
      .resolvedOptions().timeZone;
  } catch (error) {
    if (error instanceof RangeError) throw new HttpError(400, 'Choose a valid timezone');
    throw error;
  }

  return input;
}
