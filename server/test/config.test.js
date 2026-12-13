import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import {
  assertRuntimeConfig,
  configureProxyTrust,
  emailConfigured,
  securityWarnings,
} from '../src/config.js';

const emailVariables = [
  'EMAIL_SMTP_HOST',
  'EMAIL_SMTP_PORT',
  'EMAIL_SMTP_SECURE',
  'EMAIL_SMTP_USER',
  'EMAIL_SMTP_PASSWORD',
  'EMAIL_FROM',
];

test('proxy trust is opt-in and limited to the configured addresses', () => {
  const direct = express();
  configureProxyTrust(direct, '');
  assert.equal(direct.get('trust proxy fn')('127.0.0.1', 0), false);

  const proxied = express();
  configureProxyTrust(proxied, 'loopback');
  assert.equal(proxied.get('trust proxy fn')('127.0.0.1', 0), true);
  assert.equal(proxied.get('trust proxy fn')('192.0.2.5', 0), false);
});

test('the development proxy flag trusts loopback unless TRUST_PROXY is explicitly set', () => {
  const original = process.env.TRUST_PROXY;
  const flag = '--trust-local-dev-proxy';

  try {
    delete process.env.TRUST_PROXY;
    process.argv.push(flag);
    const development = express();
    configureProxyTrust(development);
    assert.equal(development.get('trust proxy fn')('127.0.0.1', 0), true);
    assert.equal(development.get('trust proxy fn')('192.0.2.5', 0), false);

    process.env.TRUST_PROXY = '';
    const disabled = express();
    configureProxyTrust(disabled);
    assert.equal(disabled.get('trust proxy fn')('127.0.0.1', 0), false);

    process.env.TRUST_PROXY = '192.0.2.1';
    const overridden = express();
    configureProxyTrust(overridden);
    assert.equal(overridden.get('trust proxy fn')('127.0.0.1', 0), false);
    assert.equal(overridden.get('trust proxy fn')('192.0.2.1', 0), true);
  } finally {
    process.argv.pop();
    if (original === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = original;
  }
});

test('email configuration requires username and password together', () => {
  const original = Object.fromEntries(
    emailVariables.map((name) => [name, process.env[name]]),
  );

  try {
    process.env.EMAIL_SMTP_HOST = 'smtp.example.com';
    process.env.EMAIL_SMTP_PORT = '587';
    process.env.EMAIL_FROM = 'tasks@example.com';

    delete process.env.EMAIL_SMTP_USER;
    delete process.env.EMAIL_SMTP_PASSWORD;
    assert.equal(emailConfigured(), true);

    process.env.EMAIL_SMTP_PASSWORD = 'password';
    assert.equal(emailConfigured(), false);

    process.env.EMAIL_SMTP_USER = 'mailer';
    assert.equal(emailConfigured(), true);

    delete process.env.EMAIL_SMTP_PASSWORD;
    assert.equal(emailConfigured(), false);
  } finally {
    for (const name of emailVariables) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  }
});

test('warns once in production when forwarded headers arrive without TRUST_PROXY', async () => {
  const { warnIfUntrustedProxy, resetProxyWarning } = await import('../src/config.js');
  resetProxyWarning();
  const warnings = [];
  const logger = { warn: (message) => warnings.push(message) };
  const request = { headers: { 'x-forwarded-for': '1.2.3.4' } };
  warnIfUntrustedProxy(request, { env: { NODE_ENV: 'production' }, logger, trusted: undefined });
  warnIfUntrustedProxy(request, { env: { NODE_ENV: 'production' }, logger, trusted: undefined });
  assert.equal(warnings.length, 1);
  resetProxyWarning();
  warnIfUntrustedProxy(request, { env: { NODE_ENV: 'production', TRUST_PROXY: '1' }, logger, trusted: '1' });
  warnIfUntrustedProxy(request, { env: { NODE_ENV: 'development' }, logger, trusted: undefined });
  warnIfUntrustedProxy({ headers: {} }, { env: { NODE_ENV: 'production' }, logger, trusted: undefined });
  assert.equal(warnings.length, 1);
  resetProxyWarning();
});

test('security warnings flag weak secrets, an unsafe production flag, and a blanket proxy trust', () => {
  const strong = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(36))).toString('base64');
  assert.deepEqual(securityWarnings({ env: { JWT_SECRET: strong, NODE_ENV: 'production' } }), []);
  assert.equal(securityWarnings({ env: { JWT_SECRET: 'a'.repeat(40) } }).length, 1);
  assert.equal(securityWarnings({ env: { JWT_SECRET: 'please-change-me-to-something-random-1234' } }).length, 1);
  assert.equal(securityWarnings({ env: { JWT_SECRET: strong }, servingBuild: true }).length, 1);
  assert.equal(securityWarnings({ env: { JWT_SECRET: strong, NODE_ENV: 'production' }, servingBuild: true }).length, 0);
  assert.equal(securityWarnings({ env: { JWT_SECRET: strong, TRUST_PROXY: 'true' } }).length, 1);
  assert.equal(securityWarnings({ env: { JWT_SECRET: strong, TRUST_PROXY: '1' } }).length, 0);
});

test('runtime configuration rejects short and low-entropy JWT secrets', () => {
  const original = {
    MONGODB_URI: process.env.MONGODB_URI,
    JWT_SECRET: process.env.JWT_SECRET,
  };
  process.env.MONGODB_URI = 'mongodb://localhost/task_keeper';

  try {
    process.env.JWT_SECRET = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(36))).toString('base64');
    assert.doesNotThrow(assertRuntimeConfig);

    process.env.JWT_SECRET = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString('hex');
    assert.doesNotThrow(assertRuntimeConfig);

    process.env.JWT_SECRET = 'short';
    assert.throws(assertRuntimeConfig, /at least 32 characters/);

    process.env.JWT_SECRET = 'a'.repeat(40);
    assert.throws(assertRuntimeConfig, /at least 128 estimated bits/);

    process.env.JWT_SECRET = 'abcdefghij'.repeat(4);
    assert.throws(assertRuntimeConfig, /at least 128 estimated bits/);

    process.env.JWT_SECRET = '0123456789abcdef'.repeat(2);
    assert.throws(assertRuntimeConfig, /at least 128 estimated bits/);

    process.env.JWT_SECRET = 'please-change-me-to-something-random-1234';
    assert.throws(assertRuntimeConfig, /at least 128 estimated bits/);

    // Digit-only strings are not credited as random hex.
    process.env.JWT_SECRET = '12345678901234567890123456789012';
    assert.throws(assertRuntimeConfig, /at least 128 estimated bits/);

    // Long sequential runs are weak even when the rest looks varied.
    const randomHex = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString('hex');
    process.env.JWT_SECRET = `${randomHex}87654321`;
    assert.throws(assertRuntimeConfig, /at least 128 estimated bits/);
    process.env.JWT_SECRET = `${randomHex}abcdefgh`;
    assert.throws(assertRuntimeConfig, /at least 128 estimated bits/);
  } finally {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('TRUST_PROXY strings are converted to values Express understands', () => {
  const trustFn = (value) => {
    const app = express();
    configureProxyTrust(app, value);
    return app.get('trust proxy fn');
  };

  const hop = trustFn('1');
  assert.equal(hop('203.0.113.9', 0), true);
  assert.equal(hop('203.0.113.9', 1), false);

  let everything;
  assert.doesNotThrow(() => { everything = trustFn('true'); });
  assert.equal(everything('203.0.113.9', 5), true);

  assert.equal(trustFn('loopback')('127.0.0.1', 0), true);
  assert.equal(trustFn('loopback')('203.0.113.9', 0), false);
  assert.equal(trustFn('203.0.113.0/24')('203.0.113.9', 0), true);
  assert.equal(trustFn('203.0.113.0/24')('198.51.100.1', 0), false);
  assert.equal(trustFn('')('127.0.0.1', 0), false);
  assert.equal(trustFn('false')('127.0.0.1', 0), false);
  assert.equal(securityWarnings({ env: { TRUST_PROXY: 'true' } }).some((w) => w.includes('TRUST_PROXY=true')), true);
});

test('EMAIL_DAILY_LIMIT defaults to 50 and only accepts positive integers', async () => {
  const { emailDailyLimit } = await import('../src/config.js');
  assert.equal(emailDailyLimit({}), 50);
  assert.equal(emailDailyLimit({ EMAIL_DAILY_LIMIT: '5' }), 5);
  for (const bad of ['0', '-3', '1.5', 'abc', '']) {
    assert.equal(emailDailyLimit({ EMAIL_DAILY_LIMIT: bad }), 50, bad);
  }
});

test('REGISTRATION_ENABLED only disables sign-ups when set to false', async () => {
  const { registrationEnabled } = await import('../src/config.js');
  assert.equal(registrationEnabled({}), true);
  assert.equal(registrationEnabled({ REGISTRATION_ENABLED: 'true' }), true);
  assert.equal(registrationEnabled({ REGISTRATION_ENABLED: 'false' }), false);
  assert.equal(registrationEnabled({ REGISTRATION_ENABLED: 'FALSE' }), false);
});
