import { ApiError } from './api.js';
import { dateKeyInTimezone } from './lib/format.js';

// status is 'all', 'completed' or 'missed'.
export async function loadHistoryPages(api, pageCount, status = 'all') {
  let cursor = null;
  const occurrences = [];
  for (let page = 0; page < pageCount; page += 1) {
    const query = new URLSearchParams({ limit: '100' });
    if (status !== 'all') query.set('status', status);
    if (cursor) {
      query.set('before_due_at', cursor.due_at);
      query.set('before_id', cursor.id);
    }
    const result = await api(`/tasks/history?${query}`);
    occurrences.push(...result.occurrences);
    cursor = result.next_cursor;
    if (!cursor) break;
  }
  return { occurrences, next_cursor: cursor };
}

// The notifications the Notifications page shows for its filter. Marking one read while
// "Unread only" is chosen takes it off the list.
export function visibleNotifications(notifications, filter) {
  return filter === 'unread' ? notifications.filter((notification) => !notification.read_at) : notifications;
}

// A reminder whose task occurrence is still open and due today can be completed (and, once
// due or missed, snoozed) from the Notifications page. Returns null otherwise.
export function reminderTaskActions(notification, tasks, now = new Date()) {
  if (notification.kind !== 'reminder' || !notification.occurrence_id) return null;
  const task = tasks.find((item) => !item.archived && item.occurrence_id === notification.occurrence_id);
  if (!task?.due_at || !task.timezone) return null;
  const dueAt = new Date(task.due_at);
  if (dateKeyInTimezone(dueAt, task.timezone) !== dateKeyInTimezone(now, task.timezone)) return null;
  return { task, canSnooze: task.occurrence_status === 'missed' || dueAt <= now };
}

export async function loadNotificationPages(api, { pageCount = 1, unreadOnly = false } = {}) {
  let cursor = null;
  let unreadCount = 0;
  let notificationSequence = null;
  const notifications = [];
  for (let page = 0; page < pageCount; page += 1) {
    const query = new URLSearchParams({ limit: '100' });
    if (unreadOnly) query.set('unread_only', 'true');
    if (cursor) {
      query.set('before_created_at', cursor.created_at);
      query.set('before_id', cursor.id);
    }
    const result = await api(`/notifications?${query}`);
    if (page === 0) {
      if (!Number.isSafeInteger(result.notification_sequence) || result.notification_sequence < 0) {
        throw new ApiError('The server returned an invalid notification response. Please try again.');
      }
      unreadCount = result.unread_count;
      notificationSequence = result.notification_sequence;
    }
    notifications.push(...result.notifications);
    cursor = result.next_cursor;
    if (!cursor) break;
  }
  return {
    notifications, unread_count: unreadCount, next_cursor: cursor,
    notification_sequence: notificationSequence,
  };
}

export async function loadNewUnreadNotifications(api, after) {
  let cursor = after;
  const notifications = [];
  let more;
  do {
    const query = new URLSearchParams({
      limit: '100',
      unread_only: 'true',
      after_sequence: String(cursor),
    });
    const result = await api(`/notifications?${query}`);
    if (!Number.isSafeInteger(result.notification_sequence) || result.notification_sequence < 0) {
      throw new ApiError('The server returned an invalid notification response. Please try again.');
    }
    let previous = cursor;
    for (const notification of result.notifications) {
      if (!Number.isSafeInteger(notification.sequence) || notification.sequence <= previous) {
        throw new ApiError('The server returned an invalid notification response. Please try again.');
      }
      previous = notification.sequence;
    }
    if (result.next_sequence !== null && (result.next_sequence !== previous || previous <= cursor)) {
      throw new ApiError('The server returned an invalid notification response. Please try again.');
    }
    notifications.push(...result.notifications);
    const last = result.notifications.at(-1);
    if (last) cursor = last.sequence;
    more = result.next_sequence;
    if (more === null) cursor = Math.max(cursor, result.notification_sequence);
  } while (more);
  return { notifications, cursor };
}

export function foregroundReminderToast(notifications) {
  const reminders = notifications.filter((notification) => notification.kind === 'reminder');
  if (!reminders.length) return null;
  return reminders.length === 1
    ? `Reminder: ${reminders[0].body}`
    : `${reminders.length} new reminders`;
}
