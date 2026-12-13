import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { reserveEmailSendAttempt, sendDelivery } from '../src/delivery.js';
import { closeDatabase } from '../src/db.js';

process.env.REDIS_URL = '';
const { default: authRouter, newUserNotificationPreferences } = await import('../src/auth.js');

function registerHandler() {
  const layer = authRouter.stack.find((item) => item.route?.path === '/register');
  return layer.route.stack.at(-1).handle;
}

function mockResponse() {
  return { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; }, cookie() {} };
}

test('registration is refused with a friendly message when sign-ups are closed', async () => {
  const saved = process.env.REGISTRATION_ENABLED;
  process.env.REGISTRATION_ENABLED = 'false';
  try {
    await assert.rejects(
      registerHandler()({ body: { email: 'a@example.test', password: randomBytes(12).toString('hex') } }, mockResponse()),
      (error) => error.statusCode === 403 && error.message === 'New sign-ups are closed.',
    );
  } finally {
    if (saved === undefined) delete process.env.REGISTRATION_ENABLED;
    else process.env.REGISTRATION_ENABLED = saved;
  }
});

// Runs transactions one at a time, which is what MongoDB's write conflict on the user document
// (plus the driver's automatic retry) produces for two concurrent reservations.
function serializedTransactions() {
  let queue = Promise.resolve();
  const sessions = [];
  const transaction = (callback) => {
    const session = { id: sessions.length + 1 };
    sessions.push(session);
    const run = queue.then(() => callback(session));
    queue = run.catch(() => {});
    return run;
  };
  return { transaction, sessions };
}

function sendLogDatabase(rows = [], events = []) {
  return {
    rows,
    collection: (name) => {
      if (name === 'users') {
        return {
          updateOne: async (filter, update, options) => {
            events.push(['users', filter, update, options?.session]);
            return { matchedCount: filter._id === 'gone' ? 0 : 1 };
          },
        };
      }
      assert.equal(name, 'emailSendLog');
      return {
        countDocuments: async (filter, options) => {
          events.push(['count', filter, options?.session]);
          // Yield so concurrent reservations interleave unless the transaction serializes them.
          await new Promise((resolve) => { setImmediate(resolve); });
          return rows.filter((row) => row.userId === filter.userId && row.sentAt >= filter.sentAt.$gte).length;
        },
        insertOne: async (row, options) => {
          events.push(['insert', row._id, options?.session]);
          rows.push(row);
        },
      };
    },
  };
}

test('the daily email limit counts this user\'s logged send attempts from the last 24 hours', async () => {
  const saved = process.env.EMAIL_DAILY_LIMIT;
  process.env.EMAIL_DAILY_LIMIT = '3';
  const now = new Date('2026-01-02T00:00:00Z');
  const { transaction } = serializedTransactions();
  try {
    const events = [];
    const database = sendLogDatabase([
      { userId: 'u1', sentAt: new Date('2026-01-01T12:00:00Z') },
      { userId: 'u1', sentAt: new Date('2026-01-01T18:00:00Z') },
      { userId: 'u1', sentAt: new Date('2025-12-31T23:00:00Z') },
      { userId: 'u2', sentAt: new Date('2026-01-01T18:00:00Z') },
    ], events);
    const delivery = { _id: 'd1', userId: 'u1' };
    const first = await reserveEmailSendAttempt(delivery, database, { transaction, now });
    assert.equal(typeof first, 'string');
    assert.deepEqual(events.map(([kind]) => kind), ['users', 'count', 'insert'], 'the user write anchors the transaction');
    assert.deepEqual(events[1][1], { userId: 'u1', sentAt: { $gte: new Date('2026-01-01T00:00:00.000Z') } });
    assert.equal(await reserveEmailSendAttempt(delivery, database, { transaction, now }), null);
    assert.equal(database.rows.length, 5, 'a refused reservation logs nothing');
    await assert.rejects(
      reserveEmailSendAttempt({ _id: 'd2', userId: 'gone' }, database, { transaction, now }),
      (error) => error.name === 'PermanentDeliveryError',
    );
  } finally {
    if (saved === undefined) delete process.env.EMAIL_DAILY_LIMIT;
    else process.env.EMAIL_DAILY_LIMIT = saved;
  }
});

test('concurrent reservations for one user never exceed the daily email limit', async () => {
  const saved = process.env.EMAIL_DAILY_LIMIT;
  process.env.EMAIL_DAILY_LIMIT = '2';
  const { transaction, sessions } = serializedTransactions();
  const events = [];
  const database = sendLogDatabase([], events);
  try {
    const results = await Promise.all(Array.from({ length: 5 }, (_, index) => (
      reserveEmailSendAttempt({ _id: `d${index}`, userId: 'u1' }, database, { transaction })
    )));
    assert.equal(results.filter(Boolean).length, 2);
    assert.equal(database.rows.length, 2);
    assert.equal(sessions.length, 5);
    assert.ok(events.every((event) => event.at(-1)?.id), 'every read and write runs in the transaction');
  } finally {
    if (saved === undefined) delete process.env.EMAIL_DAILY_LIMIT;
    else process.env.EMAIL_DAILY_LIMIT = saved;
  }
});

test('a send attempt is logged after the claim is marked and before the email is sent', async () => {
  const saved = { ...process.env };
  Object.assign(process.env, {
    EMAIL_SMTP_HOST: 'smtp.example.test',
    EMAIL_SMTP_PORT: '587',
    EMAIL_FROM: 'a@example.test',
    EMAIL_DAILY_LIMIT: '5',
  });
  const nodemailer = (await import('nodemailer')).default;
  const oldCreateTransport = nodemailer.createTransport;
  const events = [];
  nodemailer.createTransport = () => ({ sendMail: async () => events.push('send') });
  const database = {
    collection: (name) => {
      if (name === 'users') {
        return {
          findOne: async () => ({ _id: 'u1', email: 'u@example.test', notificationPreferences: { emailEnabled: true } }),
          updateOne: async () => ({ matchedCount: 1 }),
        };
      }
      if (name === 'notificationDeliveries') {
        return { updateOne: async () => { events.push('mark send started'); return { matchedCount: 1 }; } };
      }
      assert.equal(name, 'emailSendLog');
      return {
        countDocuments: async () => 0,
        insertOne: async (row) => {
          assert.equal(row.userId, 'u1');
          assert.equal(row.deliveryId, 'd1');
          assert.ok(row.sentAt instanceof Date);
          events.push('log attempt');
        },
      };
    },
  };
  try {
    await sendDelivery({ _id: 'd1', userId: 'u1', channel: 'email', notification: {} }, database, {
      transaction: (callback) => callback({}),
    });
    assert.deepEqual(events, ['mark send started', 'log attempt', 'send']);
  } finally {
    nodemailer.createTransport = oldCreateTransport;
    process.env = saved;
  }
});

test('new accounts start with email notifications off', () => {
  assert.deepEqual({ ...newUserNotificationPreferences }, {
    inAppEnabled: true,
    systemEnabled: true,
    emailEnabled: false,
  });
});

test('an email over the daily limit is cancelled permanently without sending', async () => {
  const saved = { ...process.env };
  Object.assign(process.env, {
    EMAIL_SMTP_HOST: 'smtp.example.test',
    EMAIL_SMTP_PORT: '587',
    EMAIL_FROM: 'a@example.test',
    EMAIL_DAILY_LIMIT: '1',
  });
  const nodemailer = (await import('nodemailer')).default;
  const oldCreateTransport = nodemailer.createTransport;
  nodemailer.createTransport = () => ({ sendMail: async () => assert.fail('an email over the limit must not be sent') });
  const database = {
    collection: (name) => {
      if (name === 'users') {
        return {
          findOne: async () => ({ _id: 'u1', email: 'u@example.test', notificationPreferences: { emailEnabled: true } }),
          updateOne: async () => ({ matchedCount: 1 }),
        };
      }
      if (name === 'notificationDeliveries') return { updateOne: async () => ({ matchedCount: 1 }) };
      assert.equal(name, 'emailSendLog');
      return { countDocuments: async () => 1, insertOne: async () => assert.fail('nothing is logged') };
    },
  };
  try {
    await assert.rejects(
      sendDelivery({ _id: 'd1', userId: 'u1', channel: 'email', notification: {} }, database, {
        transaction: (callback) => callback({}),
      }),
      (error) => error.name === 'PermanentDeliveryError' && error.message === 'Daily email limit reached',
    );
  } finally {
    nodemailer.createTransport = oldCreateTransport;
    process.env = saved;
  }
});

test.after(() => closeDatabase());

test('sign-in failure keys separate IPs for one email and hash the address', async () => {
  const { loginEmailIpKey, loginEmailKey } = await import('../src/auth.js');
  const request = (email, ip) => ({ body: { email }, ip });
  const a = loginEmailIpKey(request('User@Example.test', '203.0.113.1'));
  const b = loginEmailIpKey(request('user@example.test', '203.0.113.2'));
  assert.notEqual(a, b);
  assert.equal(a, loginEmailIpKey(request(' user@example.test ', '203.0.113.1')));
  assert.ok(!a.includes('example.test'));
  assert.equal(
    loginEmailKey(request('User@Example.test', '203.0.113.1')),
    loginEmailKey(request('user@example.test', '203.0.113.2')),
  );
  assert.match(loginEmailKey({ body: {}, ip: '203.0.113.1' }), /^ip:/);
});

test('logout revokes only the version the token carries', async () => {
  const { sessionStore } = await import('../src/auth.js');
  const jwt = (await import('jsonwebtoken')).default;
  const layer = authRouter.stack.find((item) => item.route?.path === '/logout');
  const secret = randomBytes(32).toString('hex');
  const saved = { secret: process.env.JWT_SECRET, revoke: sessionStore.revoke };
  process.env.JWT_SECRET = secret;
  const calls = [];
  sessionStore.revoke = async (...args) => { calls.push(args); };
  try {
    const token = jwt.sign({ sub: 'u1', tv: 2 }, secret);
    let cleared = false;
    const response = { clearCookie() { cleared = true; }, status() { return this; }, end() { return this; } };
    await layer.route.stack.at(-1).handle({ cookies: { task_keeper_session: token } }, response);
    assert.deepEqual(calls, [['u1', 2]]);
    assert.equal(cleared, true);
  } finally {
    process.env.JWT_SECRET = saved.secret;
    sessionStore.revoke = saved.revoke;
  }
});

test('only rejected credentials count against the sign-in limits', async () => {
  const { EventEmitter } = await import('node:events');
  const { loginAttemptNotCounted, loginFailureLimiter, loginEmailCeilingLimiter } = await import('../src/auth.js');
  assert.equal(loginAttemptNotCounted({}, { statusCode: 401 }), false);
  for (const status of [200, 400, 429, 500, 503]) {
    assert.equal(loginAttemptNotCounted({}, { statusCode: status }), true, String(status));
  }

  const email = `limit-${randomBytes(6).toString('hex')}@example.test`;
  const attempt = async (limiter, status) => {
    const request = { body: { email }, ip: '203.0.113.9', headers: {}, app: { get: () => false } };
    const response = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      setHeader() {},
      getHeader() {},
      status(code) { this.statusCode = code; return this; },
      json() { this.writableEnded = true; this.emit('finish'); return this; },
      send() { return this.json(); },
    });
    let passed = false;
    await limiter(request, response, () => { passed = true; });
    if (passed) {
      response.statusCode = status;
      response.writableEnded = true;
      response.emit('finish');
      for (let i = 0; i < 10; i += 1) await new Promise((resolve) => { setImmediate(resolve); });
    }
    return passed ? status : response.statusCode;
  };
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    for (const limiter of [loginFailureLimiter, loginEmailCeilingLimiter]) {
      // Many outage responses do not lock the account.
      for (let i = 0; i < 60; i += 1) assert.equal(await attempt(limiter, 503), 503);
    }
    for (let i = 0; i < 10; i += 1) assert.equal(await attempt(loginFailureLimiter, 401), 401);
    assert.equal(await attempt(loginFailureLimiter, 200), 429, 'ten wrong passwords still lock sign-in');
  } finally {
    console.warn = originalWarn;
  }
});

test('an exhausted per-email sign-in ceiling still lets the owner\'s known browsers through', async () => {
  const { EventEmitter } = await import('node:events');
  const jwt = (await import('jsonwebtoken')).default;
  const {
    isKnownLoginDevice, loginEmailCeilingLimit, loginEmailCeilingLimiter, rememberLoginDevice, requireAuth,
  } = await import('../src/auth.js');
  const savedSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = randomBytes(48).toString('base64');
  const email = `owner-${randomBytes(6).toString('hex')}@example.test`;

  const cookies = {};
  rememberLoginDevice({ cookies: {} }, { cookie: (name, value, options) => { cookies[name] = { value, options }; } }, email);
  const deviceCookie = cookies.task_keeper_device;
  assert.equal(deviceCookie.options.httpOnly, true);
  assert.equal(deviceCookie.options.path, '/api/auth');

  const attempt = async (status, { ip = '198.51.100.7', cookieValue, address = email } = {}) => {
    const request = {
      body: { email: address },
      ip,
      headers: {},
      cookies: cookieValue ? { task_keeper_device: cookieValue } : {},
      app: { get: () => false },
    };
    const response = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      setHeader() {},
      getHeader() {},
      status(code) { this.statusCode = code; return this; },
      json() { this.writableEnded = true; this.emit('finish'); return this; },
      send() { return this.json(); },
    });
    let passed = false;
    await loginEmailCeilingLimiter(request, response, () => { passed = true; });
    if (passed) {
      response.statusCode = status;
      response.writableEnded = true;
      response.emit('finish');
      for (let i = 0; i < 10; i += 1) await new Promise((resolve) => { setImmediate(resolve); });
    }
    return passed ? status : response.statusCode;
  };
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(isKnownLoginDevice({ body: { email: ` ${email.toUpperCase()} ` }, cookies: { task_keeper_device: deviceCookie.value } }), true);
    assert.equal(isKnownLoginDevice({ body: { email: 'someone-else@example.test' }, cookies: { task_keeper_device: deviceCookie.value } }), false);

    // A stranger spreads wrong guesses across many IPs until the ceiling is exhausted.
    for (let i = 0; i < loginEmailCeilingLimit; i += 1) {
      assert.equal(await attempt(401, { ip: `203.0.113.${i + 1}` }), 401);
    }
    assert.equal(await attempt(200, { ip: '192.0.2.10' }), 429, 'unknown browsers stay blocked, even with the right password');
    assert.equal(await attempt(401, { ip: '192.0.2.11' }), 429);

    // The owner's browser that signed in before still gets its password checked.
    assert.equal(await attempt(200, { cookieValue: deviceCookie.value }), 200);
    assert.equal(await attempt(401, { cookieValue: deviceCookie.value }), 401);

    // Forged or mismatched cookies do not count as a known browser.
    const { createHash } = await import('node:crypto');
    const ownerHash = createHash('sha256').update(email).digest('hex');
    const forged = jwt.sign({ typ: 'login-device', eh: [ownerHash] }, process.env.JWT_SECRET, { algorithm: 'HS256' });
    assert.equal(await attempt(200, { cookieValue: forged }), 429);
    assert.equal(await attempt(200, { cookieValue: `${deviceCookie.value}x` }), 429);

    // The device cookie is never accepted as a session.
    let authError;
    await requireAuth({ cookies: { task_keeper_session: deviceCookie.value } }, {}, (error) => { authError = error; });
    assert.equal(authError?.statusCode, 401);
  } finally {
    console.warn = originalWarn;
    if (savedSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = savedSecret;
  }
});
