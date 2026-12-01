import assert from 'node:assert/strict';
import test from 'node:test';
import {
  shouldShowBackgroundPushControls,
  shouldShowBrowserAlertsSetup,
} from '../src/notificationSettings.js';

const availableSetup = {
  inAppEnabled: true,
  browserAlertsReady: false,
  browserPermission: 'default',
  browserAlertsSupported: true,
};

test('browser alert setup is shown when the user can enable it', () => {
  assert.equal(shouldShowBrowserAlertsSetup(availableSetup), true);
});

test('browser alert setup is hidden after it is enabled', () => {
  assert.equal(shouldShowBrowserAlertsSetup({
    ...availableSetup,
    browserAlertsReady: true,
  }), false);
});

test('browser alert setup is hidden when it cannot be enabled', () => {
  for (const unavailableState of [
    { inAppEnabled: false },
    { browserPermission: 'denied' },
    { browserAlertsSupported: false },
  ]) {
    assert.equal(shouldShowBrowserAlertsSetup({
      ...availableSetup,
      ...unavailableState,
    }), false);
  }
});

test('browser push controls remain available to remove an existing subscription', () => {
  assert.equal(shouldShowBackgroundPushControls({
    systemAvailable: true,
    browserPushReady: false,
  }), true);
  assert.equal(shouldShowBackgroundPushControls({
    systemAvailable: false,
    browserPushReady: true,
  }), true);
  assert.equal(shouldShowBackgroundPushControls({
    systemAvailable: false,
    browserPushReady: false,
  }), false);
});
