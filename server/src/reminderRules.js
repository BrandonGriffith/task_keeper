import { emailConfigured, pushConfigured } from './config.js';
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

// Single source of defaults for notification preferences. Addresses are not verified, so email
// stays off (for new and legacy accounts alike) until the user turns it on.
export const defaultNotificationPreferences = Object.freeze({
  inAppEnabled: true,
  systemEnabled: true,
  emailEnabled: false,
});

export function notificationPreferences(user) {
  const preferences = user?.notificationPreferences ?? {};
  return {
    inAppEnabled: preferences.inAppEnabled ?? defaultNotificationPreferences.inAppEnabled,
    systemEnabled: preferences.systemEnabled ?? defaultNotificationPreferences.systemEnabled,
    emailEnabled: preferences.emailEnabled ?? defaultNotificationPreferences.emailEnabled,
  };
}

// Delivery channels a reminder should create rows for. Channels whose transport is not
// configured are skipped so they cannot pile up forever, and 10-minute repeats skip email.
export function reminderDeliveryChannels(preferences, {
  repeated = false,
  emailAvailable = emailConfigured(),
  pushAvailable = pushConfigured(),
} = {}) {
  const channels = [];
  if (preferences.systemEnabled && pushAvailable) channels.push('system');
  if (preferences.emailEnabled && emailAvailable && !repeated) channels.push('email');
  return channels;
}
