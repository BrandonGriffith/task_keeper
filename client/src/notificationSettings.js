export function shouldShowBrowserAlertsSetup({
  inAppEnabled,
  browserAlertsReady,
  browserPermission,
  browserAlertsSupported,
}) {
  return inAppEnabled
    && !browserAlertsReady
    && browserPermission !== 'denied'
    && browserAlertsSupported;
}

export function shouldShowBackgroundPushControls({ systemAvailable, browserPushReady }) {
  return systemAvailable || browserPushReady;
}
