import { useEffect, useRef, useState } from 'react';
import { ApiError, friendlyErrorMessage } from '../api.js';
import {
  foregroundReminderToast,
  loadNewUnreadNotifications,
  loadNotificationPages,
} from '../feeds.js';
import {
  applicationServerKeyFromBase64Url,
  removeCurrentPushSubscription,
} from '../push.js';
import { createSessionGuard } from '../sessionGuard.js';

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

// Owns notification list/settings state, the polling loop, toasts, foreground browser
// alerts and browser/background push setup. Cross-slice inputs are passed as arguments.
export function useNotifications({
  api,
  user,
  activeUserId,
  sessionGeneration,
  refreshGeneration,
  setPageError,
  tab,
  agendaSection,
  refreshTasks,
  refreshHistory,
  refreshAgenda,
  refreshCalendar,
  refreshSavedData,
}) {
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [notificationNextCursor, setNotificationNextCursor] = useState(null);
  const [loadingOlderNotifications, setLoadingOlderNotifications] = useState(false);
  const [settings, setSettings] = useState(null);
  const settingsLoaded = settings !== null;
  const [toast, setToast] = useState('');
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsNotice, setSettingsNotice] = useState('');
  const [clearingNotifications, setClearingNotifications] = useState(false);
  const [browserPermission, setBrowserPermission] = useState(() => (
    'Notification' in window ? Notification.permission : 'unsupported'
  ));
  const [browserAlertsReady, setBrowserAlertsReady] = useState(false);
  const [backgroundPushReady, setBackgroundPushReady] = useState(false);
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
    setSettings(null);
    setSettingsBusy(false);
    setSettingsNotice('');
  }

  function clearNotificationData() {
    setNotifications([]);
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
    }, 3200);
  }

  // The poll body is rebuilt every render so it always sees the latest tab/settings,
  // while the interval below depends only on the signed-in user and never resets.
  pollNotificationsRef.current = async (isActive) => {
    if (notificationPollInFlight.current) return;
    const token = {};
    notificationPollInFlight.current = token;
    const requestUserId = activeUserId.current;
    if (!requestUserId) {
      notificationPollInFlight.current = null;
      return;
    }
    const active = () => isActive() && activeUserId.current === requestUserId;
    try {
      void refreshTasks().catch((error) => {
        if (active()) console.error('Task refresh failed; it will retry automatically.', error);
      });
      void refreshHistory().catch((error) => {
        if (active()) console.error('History refresh failed; it will retry automatically.', error);
      });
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
      setNotificationNextCursor(result.next_cursor);
      setUnreadCount(result.unread_count);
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
                  icon: '/icon.svg',
                  badge: '/icon.svg',
                  tag: notification.id,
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
      if (active()) console.error('Notification polling failed; it will retry automatically.', error);
    } finally {
      if (notificationPollInFlight.current === token) notificationPollInFlight.current = null;
    }
  };

  useEffect(() => {
    if (!user) return undefined;
    let active = true;
    const run = () => pollNotificationsRef.current?.(() => active);
    const initial = window.setTimeout(run, 0);
    const interval = window.setInterval(run, 15_000);
    return () => {
      active = false;
      window.clearTimeout(initial);
      window.clearInterval(interval);
    };
  }, [user]);

  useEffect(() => {
    let active = true;
    const updatePermission = async () => {
      const permission = 'Notification' in window ? Notification.permission : 'unsupported';
      setBrowserPermission(permission);
      if (permission !== 'granted' || !('serviceWorker' in navigator)) {
        setBrowserAlertsReady(false);
        return;
      }
      try {
        const registration = await navigator.serviceWorker.getRegistration();
        if (active) setBrowserAlertsReady(Boolean(registration));
      } catch (error) {
        if (active) console.error('Could not check browser notification setup.', error);
      }
    };
    void updatePermission();
    window.addEventListener('focus', updatePermission);
    return () => {
      active = false;
      window.removeEventListener('focus', updatePermission);
    };
  }, []);

  useEffect(() => {
    let active = true;
    const updatePushSubscription = async () => {
      if (!user || !('serviceWorker' in navigator) || !('PushManager' in window)) {
        setBackgroundPushReady(false);
        return;
      }
      try {
        const registration = await navigator.serviceWorker.getRegistration();
        const subscription = await registration?.pushManager.getSubscription();
        if (active) setBackgroundPushReady(Boolean(subscription));
      } catch (error) {
        if (active) console.error('Could not check browser push setup.', error);
      }
    };
    void updatePushSubscription();
    window.addEventListener('focus', updatePushSubscription);
    return () => {
      active = false;
      window.removeEventListener('focus', updatePushSubscription);
    };
  }, [user]);

  useEffect(() => {
    document.title = unreadCount > 0 ? `(${unreadCount}) task_keeper` : 'task_keeper';
  }, [unreadCount]);

  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  async function updatePreferences(next) {
    const isCurrentSession = createSessionGuard(activeUserId, sessionGeneration);
    if (!isCurrentSession) return false;
    setSettingsBusy(true);
    setSettingsNotice('');
    try {
      const updated = await saveNotificationPreferences(next);
      if (!isCurrentSession()) return false;
      setSettings(updated);
      return true;
    } catch (error) {
      if (isCurrentSession()) setSettingsNotice(friendlyErrorMessage(error));
      return false;
    } finally {
      if (isCurrentSession()) setSettingsBusy(false);
    }
  }

  async function saveNotificationPreferences(next) {
    const result = await api('/settings/notifications', {
      method: 'PUT',
      body: JSON.stringify({
        inAppEnabled: next.inAppEnabled ?? next.in_app_enabled,
        systemEnabled: next.systemEnabled ?? next.system_enabled,
        emailEnabled: next.emailEnabled ?? next.email_enabled,
      }),
    });
    return { ...settings, preferences: result.preferences };
  }

  async function enableBrowserNotifications() {
    const isCurrentSession = createSessionGuard(activeUserId, sessionGeneration);
    if (!isCurrentSession) return;
    setSettingsBusy(true);
    setSettingsNotice('');
    try {
      if (!('Notification' in window) || !('serviceWorker' in navigator)) {
        throw new ApiError('This browser does not support browser notifications.');
      }
      if (!window.isSecureContext) {
        throw new ApiError('Browser notifications require HTTPS or localhost.');
      }
      const permission = await Notification.requestPermission();
      if (!isCurrentSession()) return;
      setBrowserPermission(permission);
      if (permission !== 'granted') {
        throw new ApiError('Allow notifications in your browser to enable task alerts.');
      }
      await navigator.serviceWorker.register('/sw.js');
      if (!isCurrentSession()) return;
      await navigator.serviceWorker.ready;
      if (!isCurrentSession()) return;
      setBrowserAlertsReady(true);
      setSettingsNotice('Browser notifications are enabled while task_keeper is open.');
    } catch (error) {
      if (isCurrentSession()) setSettingsNotice(friendlyErrorMessage(error));
    } finally {
      if (isCurrentSession()) setSettingsBusy(false);
    }
  }

  async function enableBackgroundPush() {
    const isCurrentSession = createSessionGuard(activeUserId, sessionGeneration);
    if (!isCurrentSession) return;
    setSettingsBusy(true);
    setSettingsNotice('');
    try {
      if (!settings?.availability.system || !settings.publicKey) {
        throw new ApiError('Background push is not configured on the server.');
      }
      if (
        !('Notification' in window)
        || !('serviceWorker' in navigator)
        || !('PushManager' in window)
      ) {
        throw new ApiError('This browser does not support background push.');
      }
      if (!window.isSecureContext) {
        throw new ApiError('Background push requires HTTPS or localhost.');
      }
      const permission = await Notification.requestPermission();
      if (!isCurrentSession()) return;
      setBrowserPermission(permission);
      if (permission !== 'granted') {
        throw new ApiError('Allow notifications in your browser to enable background push.');
      }

      const registration = await navigator.serviceWorker.register('/sw.js');
      if (!isCurrentSession()) return;
      await navigator.serviceWorker.ready;
      if (!isCurrentSession()) return;
      setBrowserAlertsReady(true);
      let subscription = await registration.pushManager.getSubscription();
      if (!isCurrentSession()) return;
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: applicationServerKeyFromBase64Url(settings.publicKey),
        });
        if (!isCurrentSession()) return;
      }
      await api('/push-subscriptions', {
        method: 'POST',
        body: JSON.stringify(subscription.toJSON()),
      });
      if (!isCurrentSession()) return;
      setBackgroundPushReady(true);

      const updatedSettings = settings.preferences.system_enabled
        ? settings
        : await saveNotificationPreferences({
          ...settings.preferences,
          systemEnabled: true,
        });
      if (!isCurrentSession()) return;
      setSettings(updatedSettings);
      setSettingsNotice('Background push is set up for this browser.');
    } catch (error) {
      if (isCurrentSession()) setSettingsNotice(friendlyErrorMessage(error));
    } finally {
      if (isCurrentSession()) setSettingsBusy(false);
    }
  }

  async function disableBackgroundPush() {
    const isCurrentSession = createSessionGuard(activeUserId, sessionGeneration);
    if (!isCurrentSession) return;
    setSettingsBusy(true);
    setSettingsNotice('');
    try {
      await removeCurrentPushSubscription(
        navigator.serviceWorker,
        (endpoint) => api('/push-subscriptions', {
          method: 'DELETE',
          body: JSON.stringify({ endpoint }),
        }),
      );
      if (!isCurrentSession()) return;
      setBackgroundPushReady(false);
      setSettingsNotice('Background push was removed from this browser.');
    } catch (error) {
      if (isCurrentSession()) setSettingsNotice(friendlyErrorMessage(error));
    } finally {
      if (isCurrentSession()) setSettingsBusy(false);
    }
  }

  async function deleteNotification(notification) {
    if (!window.confirm(`Delete the "${notification.title}" notification?`)) return;
    const requestUserId = activeUserId.current;
    refreshGeneration.current += 1;
    notificationGeneration.current += 1;
    try {
      await api(`/notifications/${notification.id}`, { method: 'DELETE' });
      if (activeUserId.current !== requestUserId) return;
      await refreshSavedData();
      notify('Notification deleted.');
    } catch (error) {
      if (activeUserId.current === requestUserId) setPageError(friendlyErrorMessage(error));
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
    setClearingNotifications(true);
    try {
      await api('/notifications', { method: 'DELETE' });
      if (activeUserId.current !== requestUserId) return;
      notificationPageCount.current = 1;
      await refreshSavedData();
      notify('Notifications cleared.');
    } catch (error) {
      if (activeUserId.current === requestUserId) setPageError(friendlyErrorMessage(error));
    } finally {
      setClearingNotifications(false);
    }
  }

  async function markRead(notification) {
    if (notification.read_at) return;
    const requestUserId = activeUserId.current;
    notificationGeneration.current += 1;
    try {
      await api(`/notifications/${notification.id}/read`, { method: 'PATCH', body: '{}' });
      if (activeUserId.current !== requestUserId) return;
      await refreshSavedData();
    } catch (error) {
      if (activeUserId.current === requestUserId) setPageError(friendlyErrorMessage(error));
    }
  }

  async function loadOlderNotifications() {
    if (!notificationNextCursor || notificationLoadInFlight.current) return;
    const requestUserId = activeUserId.current;
    const requestGeneration = ++notificationGeneration.current;
    const request = {};
    notificationLoadInFlight.current = request;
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
        setPageError(friendlyErrorMessage(error));
      }
    } finally {
      if (notificationLoadInFlight.current === request) {
        notificationLoadInFlight.current = false;
        setLoadingOlderNotifications(false);
      }
    }
  }

  return {
    notifications,
    unreadCount,
    notificationNextCursor,
    loadingOlderNotifications,
    settings,
    settingsBusy,
    settingsNotice,
    clearingNotifications,
    browserPermission,
    browserAlertsReady,
    backgroundPushReady,
    toast,
    notify,
    setSettings,
    resetForActivation,
    clearNotificationData,
    beginNotificationRefresh,
    applyNotificationRefresh,
    updatePreferences,
    enableBrowserNotifications,
    enableBackgroundPush,
    disableBackgroundPush,
    markRead,
    deleteNotification,
    clearNotifications,
    loadOlderNotifications,
  };
}
