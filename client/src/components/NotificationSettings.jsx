import {
  shouldShowBackgroundPushControls,
  shouldShowBrowserAlertsSetup,
} from '../notificationSettings.js';

export function NotificationSettings({
  settings,
  browserPermission,
  browserAlertsReady,
  backgroundPushReady,
  onChange,
  onEnableBrowser,
  onEnablePush,
  onDisablePush,
  notice,
  busy,
}) {
  if (!settings) return null;
  const { preferences } = settings;
  const supportsBackgroundPush = 'Notification' in window
    && 'serviceWorker' in navigator
    && 'PushManager' in window
    && window.isSecureContext;
  const showBrowserAlertsSetup = shouldShowBrowserAlertsSetup({
    inAppEnabled: preferences.in_app_enabled,
    browserAlertsReady,
    browserPermission,
    browserAlertsSupported: 'Notification' in window
      && 'serviceWorker' in navigator
      && window.isSecureContext,
  });
  let browserAlertStatus = 'Permission is needed to show task reminders';
  if (!('Notification' in window) || !('serviceWorker' in navigator)) {
    browserAlertStatus = 'Not supported by this browser';
  } else if (!window.isSecureContext) {
    browserAlertStatus = 'Browsers allow alerts only on HTTPS or localhost addresses, so they are blocked at this address';
  } else if (browserPermission === 'granted') {
    browserAlertStatus = browserAlertsReady
      ? 'Allowed; task reminders appear as browser alerts while this app is open'
      : 'Permission granted; browser alerts still need setup';
  } else if (browserPermission === 'denied') {
    browserAlertStatus = 'Blocked in browser site settings';
  }
  let backgroundPushStatus = browserPermission === 'granted'
    ? 'No push subscription is set up in this browser'
    : 'Permission is needed to set up background push';
  if (!supportsBackgroundPush) {
    backgroundPushStatus = window.isSecureContext
      ? 'Not supported by this browser'
      : 'Browsers allow push only on HTTPS or localhost addresses, so it is blocked at this address';
  } else if (browserPermission === 'denied') {
    backgroundPushStatus = 'Blocked in browser site settings';
  } else if (backgroundPushReady) {
    backgroundPushStatus = preferences.system_enabled
      ? 'A push subscription is present in this browser'
      : 'This browser has a subscription, but background push is disabled for the account';
  }
  return (
    <section className="settings-card">
      <div className="section-heading compact-heading">
        <div>
          <p className="eyebrow">Stay in the loop</p>
          <h2>Reminders</h2>
        </div>
      </div>
      {showBrowserAlertsSetup && (
        <div className="preference-row browser-alert-row">
          <span>
            <strong>Browser alerts while open</strong>
            <small>{browserAlertStatus}. Requires In-app reminders to be enabled.</small>
          </span>
          <button
            type="button"
            className="secondary-button"
            onClick={onEnableBrowser}
            disabled={busy}
          >
            Enable browser notifications
          </button>
        </div>
      )}
      <label className="preference-row">
        <span><strong>In-app</strong><small>Keep a record in Notifications</small></span>
        <input
          type="checkbox"
          checked={preferences.in_app_enabled}
          disabled={busy}
          onChange={(event) => onChange({ ...preferences, inAppEnabled: event.target.checked })}
        />
      </label>
      {settings.availability.system && (
        <label className="preference-row">
          <span>
            <strong>Background push</strong>
            <small>Allow push reminders on subscribed browsers, even when the app is closed</small>
          </span>
          <input
            type="checkbox"
            checked={preferences.system_enabled}
            disabled={busy}
            onChange={(event) => onChange({
              ...preferences,
              systemEnabled: event.target.checked,
            })}
          />
        </label>
      )}
      {settings.availability.email && (
        <label className="preference-row">
          <span>
            <strong>Email</strong>
            <small>Send reminders to your account email address</small>
          </span>
          <input
            type="checkbox"
            checked={preferences.email_enabled}
            disabled={busy}
            onChange={(event) => onChange({
              ...preferences,
              emailEnabled: event.target.checked,
            })}
          />
        </label>
      )}
      {shouldShowBackgroundPushControls({
        systemAvailable: settings.availability.system,
        browserPushReady: backgroundPushReady,
      }) && (
        <div className="preference-row browser-alert-row">
          <span>
            <strong>This browser</strong>
            <small>{backgroundPushStatus}.</small>
          </span>
          <div className="push-actions">
            {settings.availability.system && (
              <button
                type="button"
                className="secondary-button"
                onClick={onEnablePush}
                disabled={
                  busy
                  || !supportsBackgroundPush
                  || browserPermission === 'denied'
                }
              >
                {backgroundPushReady ? 'Set up / sync this browser' : 'Set up this browser'}
              </button>
            )}
            {backgroundPushReady && (
              <button
                type="button"
                className="quiet-button"
                onClick={onDisablePush}
                disabled={busy}
              >
                Remove this browser
              </button>
            )}
          </div>
        </div>
      )}
      {notice && <p className="settings-notice" role="status">{notice}</p>}
    </section>
  );
}
