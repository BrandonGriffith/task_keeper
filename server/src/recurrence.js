const dateFormatterCache = new Map();
const maxCachedFormatters = 200;

export function cachedFormatterCount() {
  return dateFormatterCache.size;
}

function formatterFor(timeZone) {
  if (!dateFormatterCache.has(timeZone)) {
    // Bound memory: time zone strings come from user input.
    if (dateFormatterCache.size >= maxCachedFormatters) dateFormatterCache.clear();
    dateFormatterCache.set(
      timeZone,
      new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
        era: 'short',
      }),
    );
  }
  return dateFormatterCache.get(timeZone);
}

function localDateTimeParts(instant, timeZone) {
  const parts = formatterFor(timeZone).formatToParts(instant);
  const values = Object.fromEntries(
    parts
      .filter((part) => part.type !== 'literal' && part.type !== 'era')
      .map((part) => [part.type, Number(part.value)]),
  );
  if (parts.find((part) => part.type === 'era')?.value === 'BC') {
    values.year = 1 - values.year;
  }
  return values;
}

export function localDateParts(instant, timeZone) {
  const { year, month, day } = localDateTimeParts(instant, timeZone);
  return { year, month, day };
}

export function occurrenceDayHasArrived(dueAt, timeZone, now = new Date()) {
  const dueDate = dateString(localDateParts(new Date(dueAt), timeZone));
  const today = dateString(localDateParts(now, timeZone));
  return dueDate <= today;
}

function dateString({ year, month, day }) {
  const yearString = year < 0
    ? `-${String(Math.abs(year)).padStart(6, '0')}`
    : String(year).padStart(4, '0');
  return `${yearString}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseDate(value) {
  const match = /^(-\d{6}|\d{4,6})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new RangeError(`Invalid calendar date ${value}`);
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function addDays(value, count) {
  const { year, month, day } = parseDate(value);
  const date = utcDate(year, month - 1, day + count);
  return dateString({
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  });
}

function utcDate(year, month = 0, day = 1, hour = 0, minute = 0, second = 0) {
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, second);
  return date;
}

function daysInMonth(year, month) {
  return utcDate(year, month, 0).getUTCDate();
}

function addMonths(year, month, count) {
  const date = utcDate(year, month - 1 + count, 1);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1 };
}

function addYears(year, count) {
  return year + count;
}

function weekday(value) {
  const { year, month, day } = parseDate(value);
  return utcDate(year, month - 1, day).getUTCDay();
}

function representedUtc(instant, timeZone) {
  const actual = localDateTimeParts(instant, timeZone);
  return utcDate(
    actual.year,
    actual.month - 1,
    actual.day,
    actual.hour,
    actual.minute,
    actual.second,
  ).getTime();
}

function toUtcInstant(date, dueTime, timeZone) {
  const { year, month, day } = parseDate(date);
  const [hour, minute] = dueTime.split(':').map(Number);
  const target = utcDate(year, month - 1, day, hour, minute).getTime();
  let candidate = new Date(target);
  const seen = new Map();
  const candidates = [];

  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (seen.has(candidate.getTime())) {
      const shiftedForward = candidates.slice(seen.get(candidate.getTime()))
        .filter((entry) => entry.represented > target)
        .sort((left, right) => left.represented - right.represented)[0];
      if (shiftedForward) return shiftedForward.candidate;
      break;
    }
    seen.set(candidate.getTime(), candidates.length);

    const represented = representedUtc(candidate, timeZone);
    const difference = target - represented;
    if (difference === 0) {
      // Check the previous offset for an earlier match in a repeated local time.
      const previousDay = new Date(candidate.getTime() - 24 * 60 * 60 * 1000);
      const previousOffset = representedUtc(previousDay, timeZone) - previousDay.getTime();
      const earlier = new Date(target - previousOffset);
      if (earlier < candidate && representedUtc(earlier, timeZone) === target) return earlier;
      return candidate;
    }
    candidates.push({ candidate, represented });
    candidate = new Date(candidate.getTime() + difference);
  }

  throw new Error(`Could not resolve local time ${date} ${dueTime} in ${timeZone}`);
}

function dueForDate(config, date) {
  return {
    dueAt: toUtcInstant(date, config.dueTime, config.timezone),
    dateAdjusted: false,
  };
}

function monthlyDue(config, year, month) {
  const selectedDay = config.monthlyDay;
  const actualDay = Math.min(selectedDay, daysInMonth(year, month));
  const date = dateString({ year, month, day: actualDay });
  return {
    dueAt: toUtcInstant(date, config.dueTime, config.timezone),
    dateAdjusted: actualDay !== selectedDay,
  };
}

function candidateForDate(config, date) {
  if (config.frequency === 'monthly') {
    const { year, month } = parseDate(date);
    return monthlyDue(config, year, month);
  }
  return dueForDate(config, date);
}

function followingOccurrence(config, previousDueAt) {
  if (config.frequency === 'once') return null;

  const previous = localDateParts(previousDueAt, config.timezone);
  const previousDate = dateString(previous);

  if (config.frequency === 'daily') {
    return candidateForDate(config, addDays(previousDate, 1));
  }
  if (config.frequency === 'weekly') {
    const daysUntil = ((config.weeklyDay - weekday(previousDate) + 7) % 7) || 7;
    return candidateForDate(config, addDays(previousDate, daysUntil));
  }
  if (config.frequency === 'monthly') {
    const current = monthlyDue(config, previous.year, previous.month);
    if (current.dueAt > previousDueAt) return current;
    const next = addMonths(previous.year, previous.month, 1);
    return monthlyDue(config, next.year, next.month);
  }

  const current = dueForDate(
    config,
    dateString({ year: previous.year, month: config.yearlyMonth, day: config.yearlyDay }),
  );
  if (current.dueAt > previousDueAt) return current;
  const year = addYears(previous.year, 1);
  return dueForDate(
    config,
    dateString({ year, month: config.yearlyMonth, day: config.yearlyDay }),
  );
}

export function firstOccurrence(config, now = new Date()) {
  if (config.frequency === 'once') return dueForDate(config, config.dueDate);

  const today = dateString(localDateParts(now, config.timezone));
  const { year, month } = parseDate(today);
  let first;

  if (config.frequency === 'daily') {
    first = candidateForDate(config, today);
  } else if (config.frequency === 'weekly') {
    const daysUntil = (config.weeklyDay - weekday(today) + 7) % 7;
    first = candidateForDate(config, addDays(today, daysUntil));
  } else if (config.frequency === 'monthly') {
    first = monthlyDue(config, year, month);
  } else {
    first = dueForDate(
      config,
      dateString({ year, month: config.yearlyMonth, day: config.yearlyDay }),
    );
  }

  if (first.dueAt <= now) {
    first = followingOccurrence(config, first.dueAt);
  }

  return first;
}

export function nextOccurrence(config, previousDueAt) {
  return followingOccurrence(config, new Date(previousDueAt));
}

export function scheduledOccurrencesBetween(config, rangeStart, rangeEnd) {
  const start = new Date(rangeStart);
  const end = new Date(rangeEnd);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start) {
    throw new RangeError('Choose a valid calendar range');
  }

  const firstLocalDate = parseDate(dateString(localDateParts(start, config.timezone)));
  const lastLocalDate = parseDate(dateString(
    localDateParts(new Date(end.getTime() - 1), config.timezone),
  ));
  const firstDate = utcDate(firstLocalDate.year, firstLocalDate.month - 1, firstLocalDate.day - 1);
  const lastDate = utcDate(lastLocalDate.year, lastLocalDate.month - 1, lastLocalDate.day + 1);
  const scheduleStartAt = config.frequency !== 'once'
    && (config.scheduleChangedAt || config.createdAt)
    ? new Date(config.scheduleChangedAt ?? config.createdAt)
    : null;
  const scheduled = [];
  const seenDueTimes = new Set();

  for (
    let timestamp = firstDate.getTime();
    timestamp <= lastDate.getTime();
    timestamp += 24 * 60 * 60 * 1000
  ) {
    const utcDay = new Date(timestamp);
    const parts = {
      year: utcDay.getUTCFullYear(),
      month: utcDay.getUTCMonth() + 1,
      day: utcDay.getUTCDate(),
    };
    if (parts.year < 1 || parts.year > 9999) continue;
    const date = dateString(parts);
    let candidate = null;

    if (config.frequency === 'once' && date === config.dueDate) {
      candidate = dueForDate(config, date);
    } else if (config.frequency === 'daily') {
      candidate = dueForDate(config, date);
    } else if (config.frequency === 'weekly' && weekday(date) === config.weeklyDay) {
      candidate = dueForDate(config, date);
    } else if (config.frequency === 'monthly') {
      const actualDay = Math.min(config.monthlyDay, daysInMonth(parts.year, parts.month));
      if (parts.day === actualDay) candidate = monthlyDue(config, parts.year, parts.month);
    } else if (
      config.frequency === 'yearly'
      && parts.month === config.yearlyMonth
      && parts.day === config.yearlyDay
    ) {
      candidate = dueForDate(config, date);
    }

    if (
      candidate
      && candidate.dueAt >= start
      && candidate.dueAt < end
      && (!scheduleStartAt || candidate.dueAt >= scheduleStartAt)
      && !seenDueTimes.has(candidate.dueAt.getTime())
    ) {
      scheduled.push(candidate);
      seenDueTimes.add(candidate.dueAt.getTime());
    }
  }

  return scheduled.sort((left, right) => left.dueAt - right.dueAt);
}

export function missedOccurrenceExpiresAt(config, dueAt) {
  const dueDate = dateString(localDateParts(new Date(dueAt), config.timezone));
  return toUtcInstant(addDays(dueDate, 1), '00:00', config.timezone);
}

export function occurrenceDateAdjusted(config, dueAt) {
  if (config.frequency !== 'monthly') return false;
  const { year, month, day } = localDateParts(new Date(dueAt), config.timezone);
  const lastDay = daysInMonth(year, month);
  return config.monthlyDay > lastDay && day === lastDay;
}
