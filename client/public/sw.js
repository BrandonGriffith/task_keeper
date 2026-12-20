// A new worker takes over right away instead of waiting for every open tab to close.
self.addEventListener('install', () => {
  self.skipWaiting();
});

// Browsers do not reliably draw SVG notification icons, so use a PNG. No badge is set: it must
// be a one-color silhouette, and without one the browser shows its own.
const notificationIcon = '/brand-icons/metal.png';

const fallbackNotificationTitle = 'task_keeper reminder';

// Every push shows a notification (browsers require it for push subscriptions); a payload
// without a usable title gets a generic one, keeping its body when there is one.
self.addEventListener('push', (event) => {
  let payload = null;
  if (event.data) {
    try {
      payload = event.data.json();
    } catch (error) {
      console.error('Invalid push notification payload', error);
    }
  }
  if (!payload || typeof payload !== 'object') payload = {};
  const title = typeof payload.title === 'string' && payload.title.trim()
    ? payload.title
    : fallbackNotificationTitle;
  event.waitUntil(
    self.registration.showNotification(title, {
      ...(typeof payload.body === 'string' ? { body: payload.body } : {}),
      data: { url: typeof payload.url === 'string' ? payload.url : '/' },
      icon: notificationIcon,
      // A repeat reminder reuses its tag; renotify makes it pop up again instead of swapping silently.
      ...(typeof payload.tag === 'string' && payload.tag ? { tag: payload.tag, renotify: true } : {}),
    }),
  );
});

function safeNotificationUrl(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return '/';
  if (value.includes('\\') || /[\u0000-\u001f]/.test(value)) return '/';
  try {
    const parsed = new URL(value, self.location.origin);
    if (parsed.origin !== self.location.origin) return '/';
    return parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return '/';
  }
}

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Prefers the window the user is looking at: focused first, then visible, then any.
function preferredWindow(windows) {
  const sameOrigin = windows.filter((window) => window.url.startsWith(`${self.location.origin}/`)
    || window.url === self.location.origin);
  return sameOrigin.find((window) => window.focused)
    ?? sameOrigin.find((window) => window.visibilityState === 'visible')
    ?? sameOrigin[0]
    ?? null;
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = safeNotificationUrl(event.notification.data?.url);
  event.waitUntil((async () => {
    const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    const current = preferredWindow(windows);
    if (!current) return clients.openWindow(url);
    const target = new URL(url, self.location.origin).href;
    if (current.url === target) return current.focus();
    let navigated;
    try {
      navigated = await current.navigate(url);
    } catch {
      // navigate() rejects for a window this worker does not control (for example one
      // opened before the worker was installed): focus it and ask it to navigate itself,
      // or open a new window if it cannot be focused either.
      let focused;
      try {
        focused = await current.focus();
      } catch {
        return clients.openWindow(url);
      }
      try {
        current.postMessage({ type: 'task_keeper:navigate', url });
      } catch (error) {
        console.error('Could not ask the app window to open the notification link', error);
      }
      return focused;
    }
    // navigate() resolves null when the window left this origin; focus it as it is.
    return (navigated ?? current).focus();
  })());
});
