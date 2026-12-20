import { ApiError } from './api.js';

export function applicationServerKeyFromBase64Url(value) {
  const padded = value + '='.repeat((4 - value.length % 4) % 4);
  const base64 = padded.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

// Whether a browser push subscription was made with this server key. After the server's keys
// change, the push service refuses an old subscription, so it must be replaced. A browser that
// does not report its key is treated as matching, so it is never resubscribed needlessly.
export function subscriptionUsesKey(subscription, publicKey) {
  const key = subscription?.options?.applicationServerKey;
  if (!key || !publicKey) return true;
  const current = new Uint8Array(key);
  const expected = applicationServerKeyFromBase64Url(publicKey);
  return current.length === expected.length && current.every((byte, index) => byte === expected[index]);
}

export class BrowserPushUnsubscribeError extends ApiError {
  constructor(cause) {
    super('Could not unsubscribe this browser.');
    this.name = 'BrowserPushUnsubscribeError';
    this.cause = cause;
  }
}

export async function removeCurrentPushSubscription(serviceWorkerContainer, removeSubscription) {
  const registration = await serviceWorkerContainer.getRegistration();
  const subscription = await registration?.pushManager?.getSubscription();
  if (!subscription) return false;

  await removeSubscription(subscription.endpoint);
  try {
    if (!await subscription.unsubscribe()) throw new Error('Could not unsubscribe this browser.');
  } catch (error) {
    throw new BrowserPushUnsubscribeError(error);
  }
  return true;
}

export async function signOutWithPushCleanup(
  serviceWorkerContainer,
  removeSubscription,
  logout,
  logError = console.error,
) {
  if (serviceWorkerContainer) {
    try {
      await removeCurrentPushSubscription(serviceWorkerContainer, removeSubscription);
    } catch (error) {
      logError(
        error instanceof BrowserPushUnsubscribeError
          ? 'Could not unsubscribe from push reminders after removing the server subscription; continuing sign-out.'
          : 'Could not remove the push subscription before sign-out; continuing sign-out.',
        error,
      );
    }
  }
  await logout();
}

export async function unsubscribeCurrentPushSubscription(serviceWorkerContainer) {
  const registration = await serviceWorkerContainer.getRegistration();
  const subscription = await registration?.pushManager?.getSubscription();
  if (!subscription) return false;
  if (!await subscription.unsubscribe()) throw new Error('Could not unsubscribe this browser.');
  return true;
}

// The service worker asks an app window it does not control to open a notification's link
// (see public/sw.js). Returns the same-origin path to open, or null when the message is not
// such a request, is unsafe, or the window is already there.
export function notificationNavigationPath(data, location) {
  if (!data || data.type !== 'task_keeper:navigate' || typeof data.url !== 'string') return null;
  const { url } = data;
  if (!url.startsWith('/') || url.startsWith('//') || url.includes('\\')) return null;
  let target;
  try {
    target = new URL(url, location.origin);
  } catch {
    return null;
  }
  if (target.origin !== location.origin) return null;
  const path = target.pathname + target.search + target.hash;
  return path === location.pathname + location.search + location.hash ? null : path;
}

export function listenForNotificationNavigation(serviceWorkerContainer, win) {
  serviceWorkerContainer?.addEventListener?.('message', (event) => {
    if (event.origin && event.origin !== win.location.origin) return;
    const path = notificationNavigationPath(event.data, win.location);
    if (path) win.location.assign(path);
  });
}
