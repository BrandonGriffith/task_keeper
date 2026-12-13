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
