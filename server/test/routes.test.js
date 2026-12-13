import assert from 'node:assert/strict';
import test from 'node:test';

const originalRedisUrl = process.env.REDIS_URL;
process.env.REDIS_URL = '';
const { default: app, healthHandler } = await import('../src/app.js');
const { default: historyRouter } = await import('../src/history.js');
const { default: tasksRouter } = await import('../src/tasks.js');
if (originalRedisUrl === undefined) delete process.env.REDIS_URL;
else process.env.REDIS_URL = originalRedisUrl;

function routes(router) {
  return router.stack
    .filter((layer) => layer.route)
    .flatMap((layer) => Object.keys(layer.route.methods).map((method) => `${method} ${layer.route.path}`));
}

test('history routes are mounted before the task router so /history is never a task id', () => {
  const handlers = app.router.stack.map((layer) => layer.handle);
  const historyIndex = handlers.indexOf(historyRouter);
  const tasksIndex = handlers.indexOf(tasksRouter);
  assert.notEqual(historyIndex, -1);
  assert.notEqual(tasksIndex, -1);
  assert.ok(historyIndex < tasksIndex, `history router at ${historyIndex}, task router at ${tasksIndex}`);

  // The task router would otherwise treat DELETE /history as archiving a task named "history".
  assert.ok(routes(tasksRouter).includes('delete /:id'));
  assert.deepEqual(
    routes(historyRouter).sort(),
    ['delete /history', 'delete /history/:id', 'get /history'],
  );
});

test('health reports degraded instead of throwing when the database ping fails', async () => {
  const original = console.error;
  console.error = () => {};
  const reply = () => ({
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  });
  try {
    const failed = reply();
    await healthHandler({}, failed, { ping: async () => { throw new Error('down'); }, schedulerHealthy: async () => true });
    assert.deepEqual([failed.statusCode, failed.body], [503, { status: 'degraded' }]);
    const stale = reply();
    await healthHandler({}, stale, { ping: async () => {}, schedulerHealthy: async () => false });
    assert.deepEqual([stale.statusCode, stale.body], [503, { status: 'degraded' }]);
    const ok = reply();
    await healthHandler({}, ok, { ping: async () => {}, schedulerHealthy: async () => true });
    assert.deepEqual([ok.statusCode, ok.body], [200, { status: 'ok' }]);
  } finally {
    console.error = original;
  }
});
