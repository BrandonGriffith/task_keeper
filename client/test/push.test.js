import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applicationServerKeyFromBase64Url,
  notificationNavigationPath,
  removeCurrentPushSubscription,
  signOutWithPushCleanup,
  subscriptionUsesKey,
  unsubscribeCurrentPushSubscription,
} from '../src/push.js';

test('VAPID public keys decode from unpadded base64url', () => {
  assert.deepEqual(
    applicationServerKeyFromBase64Url('AQIDBA'),
    new Uint8Array([1, 2, 3, 4]),
  );
  assert.deepEqual(
    applicationServerKeyFromBase64Url('-_8'),
    new Uint8Array([0xfb, 0xff]),
  );
});

test('push subscription is removed from the account before unsubscribing the browser', async () => {
  const calls = [];
  const serviceWorkerContainer = {
    getRegistration: async () => ({
      pushManager: {
        getSubscription: async () => ({
          endpoint: 'https://push.example.test/subscription',
          unsubscribe: async () => {
            calls.push('unsubscribe');
            return true;
          },
        }),
      },
    }),
  };

  await removeCurrentPushSubscription(serviceWorkerContainer, async (endpoint) => {
    calls.push(`remove:${endpoint}`);
  });

  assert.deepEqual(calls, [
    'remove:https://push.example.test/subscription',
    'unsubscribe',
  ]);
});

test('push cleanup reports a failed browser unsubscribe', async () => {
  const serviceWorkerContainer = {
    getRegistration: async () => ({
      pushManager: {
        getSubscription: async () => ({
          endpoint: 'https://push.example.test/subscription',
          unsubscribe: async () => false,
        }),
      },
    }),
  };
  await assert.rejects(
    removeCurrentPushSubscription(serviceWorkerContainer, async () => {}),
    /Could not unsubscribe this browser/,
  );
});

for (const [failure, unsubscribe] of [
  ['returns false', async () => false],
  ['throws', async () => { throw new Error('Browser unsubscribe failed'); }],
]) {
  test(`sign-out continues after browser unsubscribe ${failure}`, async () => {
    const calls = [];
    const errors = [];
    await signOutWithPushCleanup({
      getRegistration: async () => ({
        pushManager: {
          getSubscription: async () => ({
            endpoint: 'https://push.example.test/subscription',
            unsubscribe: async () => {
              calls.push('unsubscribe');
              return unsubscribe();
            },
          }),
        },
      }),
    }, async (endpoint) => {
      calls.push(`remove:${endpoint}`);
    }, async () => {
      calls.push('logout');
    }, (...error) => errors.push(error));

    assert.deepEqual(calls, [
      'remove:https://push.example.test/subscription',
      'unsubscribe',
      'logout',
    ]);
    assert.equal(errors.length, 1);
    assert.match(errors[0][0], /continuing sign-out/);
  });
}

test('sign-out still logs out when server push-subscription deletion fails', async () => {
  const calls = [];
  const errors = [];
  await signOutWithPushCleanup({
    getRegistration: async () => ({
      pushManager: {
        getSubscription: async () => ({
          endpoint: 'https://push.example.test/subscription',
          unsubscribe: async () => {
            calls.push('unsubscribe');
            return true;
          },
        }),
      },
    }),
  }, async () => {
    calls.push('remove');
    throw new Error('Offline');
  }, async () => {
    calls.push('logout');
  }, (...error) => errors.push(error));

  assert.deepEqual(calls, ['remove', 'logout']);
  assert.equal(errors.length, 1);
  assert.match(errors[0][0], /continuing sign-out/);
});

test('sign-out still logs out when the service worker lookup fails', async () => {
  const calls = [];
  await signOutWithPushCleanup({
    getRegistration: async () => { throw new Error('No service worker'); },
  }, async () => {}, async () => { calls.push('logout'); }, () => {});
  assert.deepEqual(calls, ['logout']);
});

test('push cleanup is a no-op when this browser has no subscription', async () => {
  let removeCalled = false;
  const result = await removeCurrentPushSubscription({
    getRegistration: async () => undefined,
  }, async () => {
    removeCalled = true;
  });

  assert.equal(result, false);
  assert.equal(removeCalled, false);
});

test('push cleanup is a no-op when a service worker has no Push API', async () => {
  const result = await removeCurrentPushSubscription({
    getRegistration: async () => ({}),
  }, async () => assert.fail('No subscription should be removed'));
  assert.equal(result, false);
});

test('expired sessions unsubscribe the local browser without an authenticated request', async () => {
  let unsubscribed = false;
  assert.equal(await unsubscribeCurrentPushSubscription({
    getRegistration: async () => ({
      pushManager: { getSubscription: async () => ({
        unsubscribe: async () => { unsubscribed = true; return true; },
      }) },
    }),
  }), true);
  assert.equal(unsubscribed, true);
});

test('notificationNavigationPath accepts only same-origin navigate requests to another path', () => {
  const location = { origin: 'https://tasks.example.test', pathname: '/', search: '', hash: '' };
  const message = (url) => ({ type: 'task_keeper:navigate', url });
  assert.equal(notificationNavigationPath(message('/tasks/today'), location), '/tasks/today');
  assert.equal(notificationNavigationPath(message('/'), location), null);
  for (const unsafe of ['//evil.example.test', '/\\evil.example.test', 'https://evil.example.test/', 42]) {
    assert.equal(notificationNavigationPath(message(unsafe), location), null);
  }
  assert.equal(notificationNavigationPath({ type: 'other', url: '/x' }, location), null);
  assert.equal(notificationNavigationPath(null, location), null);
});

test('a push subscription made with an earlier server key is recognised', () => {
  const subscription = (bytes) => ({ options: { applicationServerKey: new Uint8Array(bytes).buffer } });
  assert.equal(subscriptionUsesKey(subscription([1, 2, 3, 4]), 'AQIDBA'), true);
  assert.equal(subscriptionUsesKey(subscription([1, 2, 3, 5]), 'AQIDBA'), false);
  assert.equal(subscriptionUsesKey(subscription([1, 2, 3]), 'AQIDBA'), false);
  // A browser that does not report the key is left alone.
  assert.equal(subscriptionUsesKey({ options: {} }, 'AQIDBA'), true);
  assert.equal(subscriptionUsesKey({}, 'AQIDBA'), true);
});
