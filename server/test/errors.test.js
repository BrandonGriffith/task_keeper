import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseUnavailableError, errorHandler, HttpError } from '../src/errors.js';

function responseRecorder() {
  return {
    statusCode: null,
    body: null,
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    headers: {},
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function handle(error) {
  const response = responseRecorder();
  errorHandler(error, {}, response, () => {});
  return response;
}

test('validation failures return a generic client-safe message', () => {
  const response = handle({
    name: 'ZodError',
    message: 'Sensitive field details',
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.body, { error: 'Request validation failed' });
});

test('validation failures name the first invalid field without echoing values', () => {
  const response = handle({
    name: 'ZodError',
    issues: [{ path: ['title'], message: 'Too small: submitted value' }],
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.body, { error: 'Check the title and try again' });
  const unknown = handle({ name: 'ZodError', issues: [{ path: ['__proto__'] }] });
  assert.deepEqual(unknown.body, { error: 'Request validation failed' });
});

test('HTTP errors preserve their status and friendly message', () => {
  const response = handle(new HttpError(409, 'Task is no longer available'));

  assert.equal(response.statusCode, 409);
  assert.deepEqual(response.body, { error: 'Task is no longer available' });
});

test('malformed and oversized request bodies have distinct responses', () => {
  const malformed = handle({ type: 'entity.parse.failed' });
  const oversized = handle({ type: 'entity.too.large' });

  assert.equal(malformed.statusCode, 400);
  assert.deepEqual(malformed.body, { error: 'Request body must contain valid JSON' });
  assert.equal(oversized.statusCode, 413);
  assert.deepEqual(oversized.body, { error: 'Request body is too large' });
});

test('unexpected server errors do not expose internal messages', () => {
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    const response = handle(new Error('database connection details'));
    assert.equal(response.statusCode, 500);
    assert.deepEqual(response.body, { error: 'An unexpected server error occurred' });
  } finally {
    console.error = originalConsoleError;
  }
});

test('validationMessage names each user-fixable field and falls back safely', async () => {
  const { validationMessage } = await import('../src/errors.js');
  const labels = {
    email: 'email address', password: 'password', title: 'title', description: 'description',
    dueTime: 'due time', dueDate: 'due date', timezone: 'time zone', weeklyDay: 'weekday',
    monthlyDay: 'day of the month', yearlyMonth: 'month', yearlyDay: 'day of the month',
  };
  for (const [field, label] of Object.entries(labels)) {
    assert.equal(validationMessage({ issues: [{ path: [field] }] }), `Check the ${label} and try again`);
  }
  for (const error of [{}, { issues: [] }, { issues: [{ path: [] }] }, { issues: [{ path: ['constructor'] }] }, { issues: [{ path: [0] }] }]) {
    assert.equal(validationMessage(error), 'Request validation failed');
  }
});

test('database outages become a 503 with Retry-After and a one-line log', () => {
  const original = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    for (const error of [
      new DatabaseUnavailableError(),
      Object.assign(new Error('Server selection timed out'), { name: 'MongoServerSelectionError' }),
      Object.assign(new Error('socket closed'), { name: 'MongoNetworkError' }),
      Object.assign(new Error('not connected'), { name: 'MongoNotConnectedError' }),
    ]) {
      const response = handle(error);
      assert.equal(response.statusCode, 503);
      assert.equal(response.headers['Retry-After'], '5');
      assert.match(response.body.error, /temporarily unavailable/);
    }
    assert.equal(logged.length, 4);
    assert.ok(logged.every(([message, ...rest]) => typeof message === 'string' && rest.length === 0));
  } finally {
    console.error = original;
  }
});

test('MongoDB outage and failover errors map to a retryable 503', async () => {
  const mongodb = await import('mongodb');
  const { isDatabaseUnavailableError } = await import('../src/errors.js');
  const serverError = (code, extra = {}) => new mongodb.MongoServerError({ code, errmsg: 'server said no', ...extra });
  const pooled = new mongodb.MongoServerError({ code: 1, errmsg: 'pool reset' });
  pooled.addErrorLabel('ResetPool');
  const outages = [
    new mongodb.MongoNetworkError('socket closed'),
    new mongodb.MongoNetworkTimeoutError('socket timed out'),
    new mongodb.MongoServerSelectionError('no primary', {}),
    new mongodb.MongoTopologyClosedError(),
    new mongodb.MongoNotConnectedError('not connected'),
    new mongodb.MongoClientClosedError(),
    new mongodb.MongoOperationTimeoutError('timed out'),
    serverError(10107),
    serverError(13435),
    serverError(11602),
    serverError(189),
    serverError(91),
    serverError(11600),
    pooled,
    new DatabaseUnavailableError(),
  ];
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    for (const error of outages) {
      assert.equal(isDatabaseUnavailableError(error), true, error.constructor.name);
      const response = handle(error);
      assert.equal(response.statusCode, 503, error.constructor.name);
      assert.equal(response.headers['Retry-After'], '5');
    }
    for (const error of [
      serverError(11000),
      serverError(112, { errorLabels: ['TransientTransactionError'] }),
      new Error('MongoNetworkError lookalike message'),
      null,
    ]) {
      assert.equal(isDatabaseUnavailableError(error), false, String(error?.code));
    }
    assert.equal(handle(serverError(11000)).statusCode, 500);
  } finally {
    console.error = originalConsoleError;
  }
});

test('the driver pool-cleared error is a network error and maps to 503', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { isDatabaseUnavailableError } = await import('../src/errors.js');
  let PoolClearedError;
  try {
    ({ PoolClearedError } = require(require.resolve('mongodb/lib/cmap/errors.js')));
  } catch {
    return; // Internal path not reachable in this driver version.
  }
  const error = new PoolClearedError({ address: 'db.example.test:27017', serviceId: undefined });
  assert.equal(isDatabaseUnavailableError(error), true);
});
