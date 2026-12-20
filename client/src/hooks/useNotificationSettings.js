import { useEffect, useState } from 'react';
import { ApiError, friendlyErrorMessage } from '../api.js';
import {
  applicationServerKeyFromBase64Url,
  removeCurrentPushSubscription,
  subscriptionUsesKey,
} from '../push.js';
import { createSessionGuard } from '../sessionGuard.js';

// Owns notification preferences and browser/background push setup for the
// Notifications page. useNotifications composes it and passes its values on.
export function useNotificationSettings({ api, user, activeUserId, sessionGeneration }) {
  const [settings, setSettings] = useState(null);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsNotice, setSettingsNotice] = useState('');
  const [browserPermission, setBrowserPermission] = useState(() => (
    'Notification' in window ? Notification.permission : 'unsupported'
  ));
  const [browserAlertsReady, setBrowserAlertsReady] = useState(false);
  const [backgroundPushReady, setBackgroundPushReady] = useState(false);
  const publicKey = settings?.publicKey ?? null;

  // Called when a user is activated or cleared (through useNotifications).
  function resetSettings() {
    setSettings(null);
    setSettingsBusy(false);
    setSettingsNotice('');
  }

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
        // A subscription made with an earlier server key no longer receives pushes.
        if (active) setBackgroundPushReady(Boolean(subscription) && subscriptionUsesKey(subscription, publicKey));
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
  }, [user, publicKey]);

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
      if (subscription && !subscriptionUsesKey(subscription, settings.publicKey)) {
        // Made with an earlier server key, so the push service would refuse it: replace it.
        await api('/push-subscriptions', {
          method: 'DELETE',
          body: JSON.stringify({ endpoint: subscription.endpoint }),
        });
        await subscription.unsubscribe();
        if (!isCurrentSession()) return;
        subscription = null;
      }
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

  return {
    settings,
    setSettings,
    settingsBusy,
    settingsNotice,
    browserPermission,
    browserAlertsReady,
    backgroundPushReady,
    resetSettings,
    updatePreferences,
    enableBrowserNotifications,
    enableBackgroundPush,
    disableBackgroundPush,
  };
}
