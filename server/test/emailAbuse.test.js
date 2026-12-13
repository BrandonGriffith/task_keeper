import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { emailLimitReached, sendDelivery } from '../src/delivery.js';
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

test('the daily email limit counts this user\'s logged send attempts from the last 24 hours', async () => {
  const saved = process.env.EMAIL_DAILY_LIMIT;
  process.env.EMAIL_DAILY_LIMIT = '3';
  const now = new Date('2026-01-02T00:00:00Z');
  let seen;
  const databaseWith = (count) => ({
    collection: (name) => {
      assert.equal(name, 'emailSendLog');
      return { countDocuments: async (filter) => { seen = filter; return count; } };
    },
  });
  try {
    assert.equal(await emailLimitReached('u1', databaseWith(2), now), false);
    assert.equal(await emailLimitReached('u1', databaseWith(3), now), true);
    assert.deepEqual(seen, { userId: 'u1', sentAt: { $gte: new Date('2026-01-01T00:00:00.000Z') } });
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
        return { findOne: async () => ({ _id: 'u1', email: 'u@example.test', notificationPreferences: { emailEnabled: true } }) };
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
    await sendDelivery({ _id: 'd1', userId: 'u1', channel: 'email', notification: {} }, database);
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
  const database = {
    collection: (name) => (name === 'users'
      ? { findOne: async () => ({ _id: 'u1', email: 'u@example.test', notificationPreferences: { emailEnabled: true } }) }
      : { countDocuments: async () => 1 }),
  };
  try {
    await assert.rejects(
      sendDelivery({ _id: 'd1', userId: 'u1', channel: 'email', notification: {} }, database),
      (error) => error.name === 'PermanentDeliveryError' && error.message === 'Daily email limit reached',
    );
  } finally {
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
