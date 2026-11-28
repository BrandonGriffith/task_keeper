export async function loadHistoryPages(api, pageCount) {
  let cursor = null;
  const occurrences = [];
  for (let page = 0; page < pageCount; page += 1) {
    const query = new URLSearchParams({ limit: '100' });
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

export async function loadNotificationPages(api, { pageCount = 1, unreadOnly = false } = {}) {
  let cursor = null;
  let unreadCount = 0;
  const notifications = [];
  for (let page = 0; page < pageCount; page += 1) {
    const query = new URLSearchParams({ limit: '100' });
    if (unreadOnly) query.set('unread_only', 'true');
    if (cursor) {
      query.set('before_created_at', cursor.created_at);
      query.set('before_id', cursor.id);
    }
    const result = await api(`/notifications?${query}`);
    if (page === 0) unreadCount = result.unread_count;
    notifications.push(...result.notifications);
    cursor = result.next_cursor;
    if (!cursor) break;
  }
  return { notifications, unread_count: unreadCount, next_cursor: cursor };
}
