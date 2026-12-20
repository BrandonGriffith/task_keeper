import assert from 'node:assert/strict';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import {
  requireAuth, sessionIdleSeconds, sessionMaxSeconds, sessionStore,
} from '../src/auth.js';

sessionStore.getTokenVersion = async () => 0;

const testSecret = 'test-secret-with-at-least-thirty-two-characters';

async function authenticate(token) {
  const request = { cookies: token ? { task_keeper_session: token } : {} };
  let nextError;
  await requireAuth(request, {}, (error) => {
    nextError = error;
  });
  return { request, nextError };
}

async function withJwtSecret(callback) {
  const originalSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = testSecret;
  try {
    await callback();
  } finally {
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  }
}

test('authentication rejects requests without a session cookie', async () => {
  await withJwtSecret(async () => {
    const { nextError } = await authenticate();

    assert.equal(nextError.statusCode, 401);
    assert.equal(nextError.message, 'Sign in to continue');
  });
});

test('authentication attaches verified user claims to the request', async () => {
  await withJwtSecret(async () => {
    const token = jwt.sign(
      { sub: 'user-123', email: 'user@example.com' },
      testSecret,
    );
    const { request, nextError } = await authenticate(token);

    assert.equal(nextError, undefined);
    assert.deepEqual(request.user, {
      id: 'user-123',
      email: 'user@example.com',
    });
  });
});

test('authentication rejects malformed and expired session tokens', async () => {
  await withJwtSecret(async () => {
    const expiredToken = jwt.sign(
      { sub: 'user-123', email: 'user@example.com' },
      testSecret,
      { expiresIn: -1 },
    );

    for (const token of ['not-a-jwt', expiredToken]) {
      const { nextError } = await authenticate(token);

      assert.equal(nextError.statusCode, 401);
      assert.equal(nextError.message, 'Your session has expired; sign in again');
    }
  });
});

test('authentication rejects tokens signed with a different secret', async () => {
  await withJwtSecret(async () => {
    const token = jwt.sign(
      { sub: 'user-123', email: 'user@example.com' },
      'a-different-secret',
    );
    const { nextError } = await authenticate(token);

    assert.equal(nextError.statusCode, 401);
    assert.equal(nextError.message, 'Your session has expired; sign in again');
  });
});

test('authentication rejects tokens whose version was revoked or whose user is gone', async () => {
  await withJwtSecret(async () => {
    const original = sessionStore.getTokenVersion;
    try {
      const old = jwt.sign({ sub: 'u', email: 'e', tv: 0 }, testSecret);
      sessionStore.getTokenVersion = async () => 1;
      assert.equal((await authenticate(old)).nextError.statusCode, 401);
      const current = jwt.sign({ sub: 'u', email: 'e', tv: 1 }, testSecret);
      assert.equal((await authenticate(current)).nextError, undefined);
      sessionStore.getTokenVersion = async () => undefined;
      assert.equal((await authenticate(current)).nextError.statusCode, 401);
    } finally {
      sessionStore.getTokenVersion = original;
    }
  });
});

test('tokens without a version claim work for users without a stored version', async () => {
  await withJwtSecret(async () => {
    const token = jwt.sign({ sub: 'u', email: 'e' }, testSecret);
    assert.equal((await authenticate(token)).nextError, undefined);
  });
});

test('sessions in use are renewed at most daily and never past 30 days after sign-in', async () => {
  await withJwtSecret(async () => {
    const day = 24 * 60 * 60;
    const now = Math.floor(Date.now() / 1000);
    async function renewedClaims({ issuedDaysAgo, signedInDaysAgo }) {
      const iat = now - issuedDaysAgo * day;
      const at = signedInDaysAgo === undefined ? undefined : now - signedInDaysAgo * day;
      const exp = Math.min(iat + sessionIdleSeconds, (at ?? iat) + sessionMaxSeconds);
      const token = jwt.sign({ sub: 'u', email: 'e', tv: 0, iat, exp, ...(at ? { at } : {}) }, testSecret);
      const cookies = [];
      let nextError;
      await requireAuth(
        { cookies: { task_keeper_session: token } },
        { cookie: (name, value, options) => cookies.push({ name, value, options }) },
        (error) => { nextError = error; },
      );
      assert.equal(nextError, undefined);
      if (!cookies.length) return null;
      assert.equal(cookies[0].name, 'task_keeper_session');
      assert.equal(cookies[0].options.httpOnly, true);
      const claims = jwt.verify(cookies[0].value, testSecret);
      assert.equal(cookies[0].options.maxAge, (claims.exp - claims.iat) * 1000);
      return claims;
    }

    assert.equal(await renewedClaims({ issuedDaysAgo: 0.5, signedInDaysAgo: 0.5 }), null);

    const renewed = await renewedClaims({ issuedDaysAgo: 2, signedInDaysAgo: 10 });
    assert.equal(renewed.at, now - 10 * day);
    assert.ok(Math.abs(renewed.exp - (now + sessionIdleSeconds)) <= 2);

    // A session from before sign-in time was recorded counts from when it was issued.
    assert.equal((await renewedClaims({ issuedDaysAgo: 3 })).at, now - 3 * day);

    const capped = await renewedClaims({ issuedDaysAgo: 4, signedInDaysAgo: 26 });
    assert.equal(capped.exp, now - 26 * day + sessionMaxSeconds);
    assert.equal(await renewedClaims({ issuedDaysAgo: 2, signedInDaysAgo: 28 }), null);
  });
});

test('a revoked session is rejected without being renewed', async () => {
  await withJwtSecret(async () => {
    const original = sessionStore.getTokenVersion;
    sessionStore.getTokenVersion = async () => 1;
    try {
      const iat = Math.floor(Date.now() / 1000) - 2 * 24 * 60 * 60;
      const token = jwt.sign({ sub: 'u', email: 'e', tv: 0, iat, exp: iat + sessionIdleSeconds }, testSecret);
      const { nextError } = await authenticate(token);
      assert.equal(nextError.statusCode, 401);
    } finally {
      sessionStore.getTokenVersion = original;
    }
  });
});
