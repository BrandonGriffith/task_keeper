import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const serviceWorkerSource = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');

function clickHandler(clients) {
  let handler;
  vm.runInNewContext(serviceWorkerSource, {
    self: {
      location: { origin: 'https://tasks.example.test' },
      addEventListener: (type, callback) => { if (type === 'notificationclick') handler = callback; },
    },
    clients,
    URL,
  });
  return handler;
}

function clickEvent(url) {
  let work;
  return {
    notification: { data: { url }, close() {} },
    waitUntil: (promise) => { work = promise; },
    get work() { return work; },
  };
}

test('notification click navigates and focuses an open same-origin window', async () => {
  const calls = [];
  const windowClient = {
    url: 'https://tasks.example.test/old',
    navigate: async (url) => { calls.push(`navigate:${url}`); },
    focus: async () => { calls.push('focus'); },
  };
  const handler = clickHandler({
    matchAll: async () => [windowClient],
    openWindow: async () => assert.fail('Should reuse the open window'),
  });
  const event = clickEvent('/tasks/today');

  handler(event);
  await event.work;

  assert.deepEqual(calls, ['navigate:/tasks/today', 'focus']);
});

test('notification click opens the saved URL when no app window exists', async () => {
  const calls = [];
  const handler = clickHandler({
    matchAll: async () => [],
    openWindow: async (url) => { calls.push(url); },
  });
  const event = clickEvent('/tasks/today');

  handler(event);
  await event.work;

  assert.deepEqual(calls, ['/tasks/today']);
});

for (const unsafe of [
  'https://evil.example.test/phish',
  '//evil.example.test/phish',
  '/\\evil.example.test',
  'javascript:alert(1)',
  'tasks/today',
  '/ok\nbad',
  42,
  null,
]) {
  test(`notification click falls back to / for unsafe URL ${JSON.stringify(unsafe)}`, async () => {
    const calls = [];
    const handler = clickHandler({
      matchAll: async () => [],
      openWindow: async (url) => { calls.push(url); },
    });
    const event = clickEvent(unsafe);

    handler(event);
    await event.work;

    assert.deepEqual(calls, ['/']);
  });
}

test('notification click focuses the window when navigate rejects', async () => {
  const calls = [];
  const windowClient = {
    url: 'https://tasks.example.test/old',
    navigate: async () => { throw new Error('uncontrolled client'); },
    focus: async () => { calls.push('focus'); },
  };
  const handler = clickHandler({ matchAll: async () => [windowClient], openWindow: async () => {} });
  const event = clickEvent('/tasks/today');
  handler(event);
  await event.work;
  assert.deepEqual(calls, ['focus']);
});

test('notification click skips navigate when already at the target URL', async () => {
  const calls = [];
  const windowClient = {
    url: 'https://tasks.example.test/tasks/today',
    navigate: async () => { calls.push('navigate'); },
    focus: async () => { calls.push('focus'); },
  };
  const handler = clickHandler({ matchAll: async () => [windowClient], openWindow: async () => {} });
  const event = clickEvent('/tasks/today');
  handler(event);
  await event.work;
  assert.deepEqual(calls, ['focus']);
});

test('service worker claims clients on activate', async () => {
  let activate;
  let claimed = false;
  vm.runInNewContext(serviceWorkerSource, {
    self: {
      location: { origin: 'https://tasks.example.test' },
      clients: { claim: async () => { claimed = true; } },
      addEventListener: (type, callback) => { if (type === 'activate') activate = callback; },
    },
    URL,
  });
  let work;
  activate({ waitUntil: (promise) => { work = promise; } });
  await work;
  assert.equal(claimed, true);
});

test('notification click prefers the focused window, then a visible one', async () => {
  const calls = [];
  const make = (name, extra) => ({
    url: 'https://tasks.example.test/old',
    ...extra,
    navigate: async () => { calls.push(`navigate:${name}`); },
    focus: async () => { calls.push(`focus:${name}`); },
  });
  const handler = clickHandler({
    matchAll: async () => [
      make('hidden', { visibilityState: 'hidden' }),
      make('visible', { visibilityState: 'visible' }),
      make('focused', { visibilityState: 'visible', focused: true }),
    ],
    openWindow: async () => assert.fail('Should reuse an open window'),
  });
  let event = clickEvent('/');
  handler(event);
  await event.work;
  assert.deepEqual(calls, ['navigate:focused', 'focus:focused']);

  calls.length = 0;
  const visibleOnly = clickHandler({
    matchAll: async () => [make('hidden', { visibilityState: 'hidden' }), make('visible', { visibilityState: 'visible' })],
    openWindow: async () => assert.fail('Should reuse an open window'),
  });
  event = clickEvent('/');
  visibleOnly(event);
  await event.work;
  assert.deepEqual(calls, ['navigate:visible', 'focus:visible']);
});

test('notification click asks an uncontrolled window to navigate itself', async () => {
  const calls = [];
  const windowClient = {
    url: 'https://tasks.example.test/old',
    navigate: async () => { throw new TypeError('not controlled'); },
    focus: async () => { calls.push('focus'); },
    postMessage: (message) => { calls.push(message); },
  };
  const handler = clickHandler({ matchAll: async () => [windowClient], openWindow: async () => assert.fail('Should reuse') });
  const event = clickEvent('/tasks/today');
  handler(event);
  await event.work;
  // The message object comes from the worker's realm, so compare its JSON form.
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), ['focus', { type: 'task_keeper:navigate', url: '/tasks/today' }]);
});

test('notification click opens a window when the uncontrolled window cannot be focused', async () => {
  const calls = [];
  const windowClient = {
    url: 'https://tasks.example.test/old',
    navigate: async () => { throw new TypeError('not controlled'); },
    focus: async () => { throw new Error('not allowed'); },
  };
  const handler = clickHandler({ matchAll: async () => [windowClient], openWindow: async (url) => { calls.push(url); } });
  const event = clickEvent('/tasks/today');
  handler(event);
  await event.work;
  assert.deepEqual(calls, ['/tasks/today']);
});

function pushHandler() {
  let handler;
  const shown = [];
  vm.runInNewContext(serviceWorkerSource, {
    self: {
      location: { origin: 'https://tasks.example.test' },
      registration: { showNotification: async (title, options) => { shown.push({ title, options }); } },
      addEventListener: (type, callback) => { if (type === 'push') handler = callback; },
    },
    console: { error() {} },
    URL,
  });
  return async (data) => {
    let work;
    handler({ data, waitUntil: (promise) => { work = promise; } });
    await work;
    return shown.pop();
  };
}

test('push shows the payload title, or a fallback reminder when the title is missing', async () => {
  const push = pushHandler();
  const json = (value) => ({ json: () => value });
  const full = await push(json({ title: 'Water plants', body: 'Due now', url: '/', tag: 'n1' }));
  assert.equal(full.title, 'Water plants');
  assert.equal(full.options.body, 'Due now');
  assert.equal(full.options.tag, 'n1');
  assert.equal(full.options.renotify, true);
  assert.match(full.options.icon, /\.png$/);
  assert.ok(existsSync(new URL(`../public${full.options.icon}`, import.meta.url)));
  assert.equal('badge' in full.options, false);
  const untitled = await push(json({ body: 'Due now' }));
  assert.equal(untitled.title, 'task_keeper reminder');
  assert.equal(untitled.options.body, 'Due now');
  assert.equal('renotify' in untitled.options, false);
  const invalid = await push({ json: () => { throw new SyntaxError('bad'); } });
  assert.equal(invalid.title, 'task_keeper reminder');
  assert.equal(invalid.options.body, undefined);
  const empty = await push(null);
  assert.equal(empty.title, 'task_keeper reminder');
});

test('service worker skips waiting on install', () => {
  let install;
  let skipped = false;
  vm.runInNewContext(serviceWorkerSource, {
    self: {
      location: { origin: 'https://tasks.example.test' },
      skipWaiting: () => { skipped = true; return Promise.resolve(); },
      addEventListener: (type, callback) => { if (type === 'install') install = callback; },
    },
    URL,
  });
  install({ waitUntil() {} });
  assert.equal(skipped, true);
});
