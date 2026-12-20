import { useEffect, useRef, useState } from 'react';
import { friendlyErrorMessage, savedButNotLoadedMessage } from '../api.js';
import {
  foregroundReminderToast,
  loadNewUnreadNotifications,
  loadNotificationPages,
} from '../feeds.js';
import { captureFocusTarget, focusHeadingIfLost, restoreFocus } from '../lib/focus.js';
import { keepIfSame } from '../lib/equality.js';
import { useNotificationSettings } from './useNotificationSettings.js';

// Tab title: unread count prefix first, then the current page, then the app name.
export function documentTitleFor(unreadCount, pageLabel) {
  const page = pageLabel ? `${pageLabel} – ` : '';
  return `${unreadCount > 0 ? `(${unreadCount}) ` : ''}${page}task_keeper`;
}

// Short confirmations stay 3.2 seconds; longer messages such as reminders get reading time,
// up to 10 seconds.
export function toastDurationMs(message) {
  return Math.min(Math.max(3_200, 1_000 + String(message).length * 65), 10_000);
}

export function sameNotifications(current, next) {
  return current.length === next.length && current.every((notification, index) => {
    const candidate = next[index];
    return notification.id === candidate.id
      && notification.occurrence_id === candidate.occurrence_id
      && notification.kind === candidate.kind
      && notification.title === candidate.title
      && notification.body === candidate.body
      && notification.read_at === candidate.read_at
      && notification.created_at === candidate.created_at;
  });
}

// The open view as one key: 'tasks', 'agenda', 'calendar', 'history' or 'notifications'.
export function openViewName(tab, agendaSection) {
  return tab === 'agenda' ? agendaSection : tab;
}

// Decides what a background reload of the open view means for its Loading/Retry panel.
// My tasks, History and Notifications use that panel. Agenda and the Calendar month
// report their own outcome (App's view effect), so a reload there never clears it; the
// Calendar day view's task actions do need the task list, so a failed task reload while
// tasks are still missing brings back Retry there too.
//   'loaded': the view's data was applied, so the panel and load alert can clear.
//   'failed': the reload failed while the view still has no data, so Retry must show.
//   null: nothing to report (skipped, superseded, or earlier data is still on screen).
export function openViewLoadOutcome({ view, applied = false, failed = false, viewLoaded = false }) {
  if (view === 'calendar') return failed && !viewLoaded ? 'failed' : null;
  if (view !== 'tasks' && view !== 'history' && view !== 'notifications') return null;
  if (failed) return viewLoaded ? null : 'failed';
  return applied ? 'loaded' : null;
}

// Owns the notification list, the polling loop, toasts and foreground browser alerts.
// Preferences and push setup come from useNotificationSettings. Cross-slice inputs are
// passed as arguments.
export function useNotifications({
  api,
  user,
  activeUserId,
  sessionGeneration,
  refreshGeneration,
  dataRefreshInFlight = { current: 0 },
  showActionError,
  clearActionError,
  tab,
  agendaSection,
  pageLabel = '',
  refreshTasks,
  tasksLoaded = false,
  historyLoaded = false,
  showArchived = false,
  archivedLoaded = false,
  refreshArchivedTasks = () => Promise.resolve(),
  pollHistory,
  refreshAgenda,
  refreshCalendar,
  refreshSavedData,
  onViewLoaded = () => {},
  onViewLoadFailed = () => {},
}) {
  const [notifications, setNotifications] = useState([]);
  const [notificationsLoaded, setNotificationsLoaded] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [notificationNextCursor, setNotificationNextCursor] = useState(null);
  const [loadingOlderNotifications, setLoadingOlderNotifications] = useState(false);
  const notificationSettings = useNotificationSettings({ api, user, activeUserId, sessionGeneration });
  const { settings, setSettings, browserAlertsReady, resetSettings } = notificationSettings;
  const settingsLoaded = settings !== null;
  const [toast, setToast] = useState('');
  const [clearingNotifications, setClearingNotifications] = useState(false);
  // Notification ids with a delete or mark-read request running (ref guards re-entry,
  // state disables the row's buttons).
  const pendingNotificationKeys = useRef(new Set());
  const [pendingNotificationIds, setPendingNotificationIds] = useState(() => new Set());
  const notificationCursor = useRef(null);
  const pollNotificationsRef = useRef(null);
  const notificationPollInFlight = useRef(null);
  const toastTimer = useRef(null);
  const notificationGeneration = useRef(0);
  const notificationPageCount = useRef(1);
  const notificationLoadInFlight = useRef(false);

  // Called when a user is activated or cleared (see useAuthSession).
  function resetForActivation() {
    notificationGeneration.current += 1;
    notificationPageCount.current = 1;
    notificationLoadInFlight.current = false;
    notificationCursor.current = null;
    notificationPollInFlight.current = null;
    setLoadingOlderNotifications(false);
    setNotificationsLoaded(false);
    resetSettings();
  }

  function clearNotificationData() {
    setNotifications([]);
    setNotificationsLoaded(false);
    setUnreadCount(0);
    setNotificationNextCursor(null);
    setSettings(null);
  }

  // Used by the combined data refresh: begin() claims a generation, apply() commits it.
  function beginNotificationRefresh() {
    return {
      request: ++notificationGeneration.current,
      pageCount: notificationPageCount.current,
    };
  }

  function applyNotificationRefresh(notificationData, request) {
    if (notificationGeneration.current === request) {
      setNotifications(notificationData.notifications);
      setNotificationNextCursor(notificationData.next_cursor);
      setUnreadCount(notificationData.unread_count);
      setNotificationsLoaded(true);
    }
    if (notificationCursor.current === null) {
      notificationCursor.current = notificationData.notification_sequence;
    }
  }

  function notify(message) {
    window.clearTimeout(toastTimer.current);
    setToast(message);
    toastTimer.current = window.setTimeout(() => {
      toastTimer.current = null;
      setToast('');
    }, toastDurationMs(message));
  }

  // Reports a background reload of `requestView` to App, but only while that view is still
  // open: the Loading/Retry state is shared, so another view's result must not change it.
  const openView = openViewName(tab, agendaSection);
  const viewStateRef = useRef(null);
  viewStateRef.current = {
    view: openView,
    tasks: tasksLoaded,
    // The Calendar reloads the task list for its day view's actions.
    calendar: tasksLoaded,
    history: historyLoaded,
    notifications: notificationsLoaded,
  };
  const viewCallbacksRef = useRef(null);
  viewCallbacksRef.current = { onViewLoaded, onViewLoadFailed };
  function reportViewLoad(requestView, isCurrent, result) {
    const state = viewStateRef.current;
    if (!isCurrent() || state.view !== requestView) return;
    const outcome = openViewLoadOutcome({ view: requestView, ...result, viewLoaded: Boolean(state[requestView]) });
    if (outcome === 'loaded') viewCallbacksRef.current.onViewLoaded();
    else if (outcome === 'failed') viewCallbacksRef.current.onViewLoadFailed();
  }

  // The poll body is rebuilt every render so it always sees the latest tab/settings,
  // while the interval below depends only on the signed-in user and never resets.
  pollNotificationsRef.current = async (isActive, { notificationsOnly = false } = {}) => {
    if (notificationPollInFlight.current) return;
    // The combined refresh already reloads tasks, history, notifications and settings;
    // polling alongside it would discard its results (newer generations) for nothing.
    if (dataRefreshInFlight.current > 0) return;
    const token = {};
    notificationPollInFlight.current = token;
    const requestUserId = activeUserId.current;
    if (!requestUserId) {
      notificationPollInFlight.current = null;
      return;
    }
    const active = () => isActive() && activeUserId.current === requestUserId;
    const requestView = openView;
    // A reload that applied the open view's data clears its load failure; a failed one
    // on a view with no data yet brings back its Retry panel.
    const reportApplied = (applied) => reportViewLoad(requestView, active, { applied });
    const reportFailed = (message) => (error) => {
      if (!active()) return;
      console.error(message, error);
      reportViewLoad(requestView, active, { failed: true });
    };
    function refreshViews() {
      // Only the data behind the current view is reloaded; other views reload when opened.
      if (tab === 'tasks' || (tab === 'agenda' && agendaSection === 'calendar')) {
        void refreshTasks().then(reportApplied, reportFailed('Task refresh failed; it will retry automatically.'));
      }
      // An archived list that has loaded is refreshed quietly; an unloaded one is still
      // being opened (with its own loading panel) by useTasks.
      if (tab === 'tasks' && showArchived && archivedLoaded) {
        void refreshArchivedTasks().catch((error) => {
          if (active()) console.error('Archived task refresh failed; it will retry automatically.', error);
        });
      }
      if (tab === 'history') {
        void pollHistory().then(reportApplied, reportFailed('History refresh failed; it will retry automatically.'));
      }
      // Agenda and Calendar loads report their own outcome in App's view effect.
      if (tab === 'agenda') {
        const refresh = agendaSection === 'calendar' ? refreshCalendar : refreshAgenda;
        void refresh().catch((error) => {
          if (active()) console.error('Agenda refresh failed; it will retry automatically.', error);
        });
      }
      if (!settingsLoaded) {
        void api('/settings/notifications').then((result) => {
          if (active()) setSettings(result);
        }).catch((error) => {
          if (active()) console.error('Notification settings refresh failed; it will retry automatically.', error);
        });
      }
    }
    try {
      // A hidden tab only checks for new notifications (so browser alerts still fire);
      // tasks, history and views reload once the tab is visible again.
      if (!notificationsOnly) refreshViews();
      if (notificationLoadInFlight.current) return;
      const notificationRequest = ++notificationGeneration.current;
      const cursor = notificationCursor.current;
      const [result, unread] = await Promise.all([
        loadNotificationPages(api, { pageCount: notificationPageCount.current }),
        cursor !== null ? loadNewUnreadNotifications(api, cursor) : Promise.resolve(null),
      ]);
      if (!active() || notificationGeneration.current !== notificationRequest) return;
      const unseen = unread?.notifications ?? [];
      setNotifications((current) => (
        sameNotifications(current, result.notifications) ? current : result.notifications
      ));
      setNotificationNextCursor(keepIfSame(result.next_cursor));
      setUnreadCount(result.unread_count);
      setNotificationsLoaded(true);
      if (requestView === 'notifications') reportApplied(true);
      // Advance the cursor before delivering so a failed delivery is attempted once,
      // not re-fetched and re-alerted on every poll.
      if (notificationCursor.current === null) {
        notificationCursor.current = result.notification_sequence;
      } else if (unread) {
        notificationCursor.current = unread.cursor;
      }
      if (unseen.length) {
        const reminderToast = foregroundReminderToast(unseen);
        let shownNatively = false;
        if (browserAlertsReady) {
          const reminders = unseen.filter((notification) => notification.kind === 'reminder');
          if (reminders.length) {
            try {
              const registration = await navigator.serviceWorker.getRegistration();
              if (!registration) throw new Error('No service worker is registered for browser alerts.');
              if (!active()) return;
              const results = await Promise.allSettled(reminders.map((notification) => registration.showNotification(
                notification.title,
                {
                  body: notification.body,
                  // A PNG without a badge, for the same reasons as in public/sw.js.
                  icon: '/brand-icons/metal.png',
                  tag: notification.id,
                  renotify: true,
                  data: { url: '/' },
                },
              )));
              const failure = results.find((item) => item.status === 'rejected');
              if (failure) throw failure.reason;
              shownNatively = true;
            } catch (error) {
              console.error('Could not display a task reminder browser notification.', error);
            }
          }
        }
        if (!shownNatively && document.visibilityState === 'visible' && reminderToast) {
          notify(reminderToast);
        }
      }
    } catch (error) {
      if (active()) {
        console.error('Notification polling failed; it will retry automatically.', error);
        if (requestView === 'notifications') reportViewLoad(requestView, active, { failed: true });
      }
    } finally {
      if (notificationPollInFlight.current === token) notificationPollInFlight.current = null;
    }
  };

  useEffect(() => {
    if (!user) return undefined;
    let active = true;
    const run = () => pollNotificationsRef.current?.(() => active);
    // Hidden tabs poll notifications only; everything reloads when the tab or network returns.
    const runIfVisible = () => {
      if (document.visibilityState === 'hidden') {
        pollNotificationsRef.current?.(() => active, { notificationsOnly: true });
      } else {
        run();
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') run();
    };
    // No immediate run: signing in starts the combined refresh, which loads the same
    // data. The first poll happens on the interval (or when the tab or network returns).
    const interval = window.setInterval(runIfVisible, 15_000);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', run);
    return () => {
      active = false;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', run);
    };
  }, [user]);

  // Data for a view is not polled while it is hidden, so reload it when the view opens.
  // The ref is rebuilt every render; the effect depends only on what identifies the view.
  // It resolves true only when the open view's own data was applied.
  const refreshOpenViewRef = useRef(null);
  refreshOpenViewRef.current = () => {
    if (tab === 'tasks' && showArchived && archivedLoaded) {
      // The archived list has its own error panel; a failure here is only logged.
      void refreshArchivedTasks().catch((error) => {
        console.error('Archived task refresh failed; it will retry automatically.', error);
      });
    }
    if (tab === 'tasks' || (tab === 'agenda' && agendaSection === 'calendar')) return refreshTasks();
    if (tab === 'history') return pollHistory();
    // Notifications are otherwise loaded only by the poll; load them now if still missing.
    if (tab === 'notifications' && !notificationsLoaded) return refreshNotificationsOnly();
    return Promise.resolve(false);
  };
  const openViewKey = useRef(`${tab}|${agendaSection}`);
  const openViewUserId = useRef(null);
  useEffect(() => {
    const key = `${tab}|${agendaSection}`;
    const userId = user?.id ?? null;
    // Signing in (or switching users) restores the saved view in the same render; the
    // startup combined refresh loads its data, so only record the view here. This effect
    // runs before App's startup effect, so dataRefreshInFlight cannot tell yet.
    if (openViewUserId.current !== userId) {
      openViewUserId.current = userId;
      openViewKey.current = key;
      return;
    }
    if (openViewKey.current === key) return;
    openViewKey.current = key;
    // A running combined refresh is already loading this data.
    if (!user || dataRefreshInFlight.current > 0) return;
    const requestUserId = activeUserId.current;
    const isCurrent = () => activeUserId.current === requestUserId;
    refreshOpenViewRef.current().then((applied) => {
      reportViewLoad(openView, isCurrent, { applied });
    }, (error) => {
      if (!isCurrent()) return;
      console.error('View refresh failed; it will retry automatically.', error);
      reportViewLoad(openView, isCurrent, { failed: true });
    });
  }, [user, tab, agendaSection, openView, activeUserId, dataRefreshInFlight]);

  const [online, setOnline] = useState(() => navigator.onLine !== false);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine !== false);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    update();
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  useEffect(() => {
    document.title = documentTitleFor(unreadCount, user ? pageLabel : '');
  }, [unreadCount, pageLabel, user]);

  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  // Reloads the list after a successful mark-read or delete. A failed reload must not look
  // like a failed action, so it shows the "saved, but not loaded" warning instead.
  async function refreshAfterNotificationChange(requestUserId) {
    try {
      await refreshNotificationsOnly();
    } catch (error) {
      if (activeUserId.current !== requestUserId) return;
      console.error('Could not refresh notifications after a successful change.', error);
      showActionError(savedButNotLoadedMessage);
    }
  }

  // Reloads only the notification list (used after mark-read and delete). Resolves true
  // when the response was applied, false when it was superseded.
  async function refreshNotificationsOnly() {
    const requestUserId = activeUserId.current;
    if (!requestUserId) return false;
    const requestGeneration = ++notificationGeneration.current;
    const result = await loadNotificationPages(api, { pageCount: notificationPageCount.current });
    if (activeUserId.current !== requestUserId || notificationGeneration.current !== requestGeneration) return false;
    setNotifications((current) => (
      sameNotifications(current, result.notifications) ? current : result.notifications
    ));
    setNotificationNextCursor(keepIfSame(result.next_cursor));
    setUnreadCount(result.unread_count);
    setNotificationsLoaded(true);
    return true;
  }

  function beginNotificationRequest(id) {
    if (pendingNotificationKeys.current.has(id)) return false;
    clearActionError();
    pendingNotificationKeys.current.add(id);
    setPendingNotificationIds(new Set(pendingNotificationKeys.current));
    return true;
  }

  function endNotificationRequest(id) {
    pendingNotificationKeys.current.delete(id);
    setPendingNotificationIds(new Set(pendingNotificationKeys.current));
  }

  async function deleteNotification(notification) {
    if (pendingNotificationKeys.current.has(notification.id)) return;
    if (!window.confirm(`Delete the "${notification.title}" notification?`)) return;
    if (!beginNotificationRequest(notification.id)) return;
    const focusTarget = captureFocusTarget(document.activeElement);
    const requestUserId = activeUserId.current;
    // Only the notification slice is superseded; an in-flight combined refresh keeps the
    // rest of its results (its stale notification page is dropped by this generation).
    notificationGeneration.current += 1;
    try {
      try {
        await api(`/notifications/${notification.id}`, { method: 'DELETE' });
      } catch (error) {
        if (activeUserId.current === requestUserId) showActionError(friendlyErrorMessage(error));
        return;
      }
      if (activeUserId.current !== requestUserId) return;
      // The delete succeeded, so confirm it even if the reload afterwards failed.
      await refreshAfterNotificationChange(requestUserId);
      if (activeUserId.current !== requestUserId) return;
      notify('Notification deleted.');
      restoreFocus(focusTarget);
    } finally {
      endNotificationRequest(notification.id);
    }
  }

  async function clearNotifications() {
    if (!window.confirm('Clear all notifications and their pending deliveries? This cannot be undone.')) {
      return;
    }
    const requestUserId = activeUserId.current;
    refreshGeneration.current += 1;
    notificationGeneration.current += 1;
    notificationLoadInFlight.current = false;
    setLoadingOlderNotifications(false);
    clearActionError();
    setClearingNotifications(true);
    try {
      await api('/notifications', { method: 'DELETE' });
      if (activeUserId.current !== requestUserId) return;
      notificationPageCount.current = 1;
      if (await refreshSavedData()) notify('Notifications cleared.');
      focusHeadingIfLost();
    } catch (error) {
      if (activeUserId.current === requestUserId) showActionError(friendlyErrorMessage(error));
    } finally {
      setClearingNotifications(false);
    }
  }

  async function markRead(notification) {
    if (notification.read_at || !beginNotificationRequest(notification.id)) return;
    // The row stays but its Mark as read button is disabled; move focus to its Delete button.
    const focusTarget = captureFocusTarget(document.activeElement, { preferSelector: '.notification-delete' });
    const requestUserId = activeUserId.current;
    notificationGeneration.current += 1;
    try {
      try {
        await api(`/notifications/${notification.id}/read`, { method: 'PATCH', body: '{}' });
      } catch (error) {
        if (activeUserId.current === requestUserId) showActionError(friendlyErrorMessage(error));
        return;
      }
      if (activeUserId.current !== requestUserId) return;
      await refreshAfterNotificationChange(requestUserId);
      if (activeUserId.current === requestUserId) restoreFocus(focusTarget);
    } finally {
      endNotificationRequest(notification.id);
    }
  }

  async function markAllRead() {
    const newest = notifications[0];
    const key = 'all';
    if (!newest || !beginNotificationRequest(key)) return;
    const requestUserId = activeUserId.current;
    notificationGeneration.current += 1;
    try {
      try {
        await api('/notifications/read', {
          method: 'PATCH',
          body: JSON.stringify({ through: newest.created_at }),
        });
      } catch (error) {
        if (activeUserId.current === requestUserId) showActionError(friendlyErrorMessage(error));
        return;
      }
      if (activeUserId.current !== requestUserId) return;
      await refreshAfterNotificationChange(requestUserId);
      if (activeUserId.current !== requestUserId) return;
      notify('All notifications marked as read.');
      // The button goes away once nothing is unread.
      focusHeadingIfLost();
    } finally {
      endNotificationRequest(key);
    }
  }

  async function loadOlderNotifications() {
    if (!notificationNextCursor || notificationLoadInFlight.current) return;
    const requestUserId = activeUserId.current;
    const requestGeneration = ++notificationGeneration.current;
    const request = {};
    notificationLoadInFlight.current = request;
    clearActionError();
    setLoadingOlderNotifications(true);
    try {
      const query = new URLSearchParams({
        limit: '100',
        before_created_at: notificationNextCursor.created_at,
        before_id: notificationNextCursor.id,
      });
      const page = await api(`/notifications?${query}`);
      if (activeUserId.current !== requestUserId || notificationGeneration.current !== requestGeneration) return;
      setNotifications((items) => [...items, ...page.notifications]);
      setNotificationNextCursor(page.next_cursor);
      setUnreadCount(page.unread_count);
      notificationPageCount.current += 1;
    } catch (error) {
      if (activeUserId.current === requestUserId && notificationGeneration.current === requestGeneration) {
        showActionError(friendlyErrorMessage(error));
      }
    } finally {
      if (notificationLoadInFlight.current === request) {
        notificationLoadInFlight.current = false;
        setLoadingOlderNotifications(false);
      }
    }
  }

  return {
    ...notificationSettings,
    notifications,
    notificationsLoaded,
    unreadCount,
    notificationNextCursor,
    loadingOlderNotifications,
    clearingNotifications,
    pendingNotificationIds,
    toast,
    online,
    notify,
    resetForActivation,
    clearNotificationData,
    beginNotificationRefresh,
    applyNotificationRefresh,
    markRead,
    markAllRead,
    deleteNotification,
    clearNotifications,
    loadOlderNotifications,
  };
}
