import { ApiError } from './api.js';

export function applicationServerKeyFromBase64Url(value) {
  const padded = value + '='.repeat((4 - value.length % 4) % 4);
  const base64 = padded.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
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
