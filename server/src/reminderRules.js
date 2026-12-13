import { missedOccurrenceExpiresAt } from './recurrence.js';

// Small rules shared by the scheduler (which creates reminders) and the
// delivery outbox (which re-checks them right before sending).

export function taskSchedule(task) {
  return {
    frequency: task.frequency,
    dueTime: task.dueTime,
    dueDate: task.dueDate,
    timezone: task.timezone,
    weeklyDay: task.weeklyDay,
    monthlyDay: task.monthlyDay,
    yearlyMonth: task.yearlyMonth,
    yearlyDay: task.yearlyDay,
  };
}

export function missedOccurrenceReminderEligible(occurrence, task, now = new Date()) {
  if (!task) return false;
  const expiresAt = missedOccurrenceExpiresAt(taskSchedule(task), occurrence.dueAt);
  return expiresAt > now;
}

export function notificationPreferences(user) {
  const preferences = user?.notificationPreferences ?? {};
  return {
    inAppEnabled: preferences.inAppEnabled ?? true,
    systemEnabled: preferences.systemEnabled ?? true,
    emailEnabled: preferences.emailEnabled ?? true,
  };
}
