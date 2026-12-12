import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
