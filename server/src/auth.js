import { createHash, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { Router } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { registrationEnabled } from './config.js';
import { getDatabase } from './db.js';
import { HttpError } from './errors.js';
import { createAuthRateLimitStore, createRateLimitStore } from './redis.js';
import { defaultNotificationPreferences } from './reminderRules.js';
import { parseCredentials, parseLoginCredentials } from './validation.js';

const router = Router();

// Compared against when the email is unknown so login timing does not reveal registered emails.
const dummyPasswordHash = bcrypt.hashSync('task-keeper-timing-placeholder', 12);

// Session revocation: `tv` claim must equal the user's tokenVersion (missing means 0).
export const sessionStore = {
  async getTokenVersion(userId) {
    const user = await getDatabase().collection('users').findOne(
      { _id: userId },
      { projection: { tokenVersion: 1 } },
    );
    return user ? (user.tokenVersion ?? 0) : undefined;
  },
  // Only bumps the version when it still equals the token's, so a stale token cannot sign out
  // the user's current session.
  async revoke(userId, expectedVersion = 0) {
    await getDatabase().collection('users').updateOne(
      { _id: userId, tokenVersion: { $in: expectedVersion === 0 ? [0, null] : [expectedVersion] } },
      { $inc: { tokenVersion: 1 } },
    );
  },
};

function tokenFor(user) {
  return jwt.sign(
    { sub: user._id, email: user.email, tv: user.tokenVersion ?? 0 },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '7d' },
  );
}

function setToken(response, user) {
  response.cookie('task_keeper_session', tokenFor(user), {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: '/',
  });
}

const authLimiter = rateLimit({
  windowMs: 60_000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  store: createAuthRateLimitStore(),
});

function emailHash(request) {
  const email = request.body?.email;
  if (typeof email !== 'string' || !email.trim()) return undefined;
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
}

// Keyed on email plus client IP so a stranger's failed guesses cannot lock the real owner out.
export function loginEmailIpKey(request) {
  const ip = ipKeyGenerator(request.ip ?? '');
  const hash = emailHash(request);
  return hash ? `email-ip:${hash}:${ip}` : `ip:${ip}`;
}

// Looser per-email ceiling that still stops guessing spread across many IPs.
export function loginEmailKey(request) {
  const hash = emailHash(request);
  return hash ? `email:${hash}` : `ip:${ipKeyGenerator(request.ip ?? '')}`;
}

// Only a rejected credential (401) counts against the sign-in limits; outages (503), validation
// errors and other responses are given back so they cannot lock an account owner out.
export function loginAttemptNotCounted(_request, response) {
  return response.statusCode !== 401;
}

// Failed sign-ins only (successful ones are not counted). Keys are hashed so raw emails never
// reach the store.
export const loginFailureLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: loginAttemptNotCounted,
  store: createRateLimitStore('task_keeper:login-email-ip:'),
  message: { error: 'Too many sign-in attempts; please wait a few minutes and try again' },
  keyGenerator: loginEmailIpKey,
});

export const loginEmailCeilingLimiter = rateLimit({
  windowMs: 60 * 60_000,
  limit: 50,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: loginAttemptNotCounted,
  store: createRateLimitStore('task_keeper:login-email:'),
  message: { error: 'Too many sign-in attempts for this account; please try again later' },
  keyGenerator: loginEmailKey,
});

const meLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  store: createRateLimitStore('task_keeper:me:'),
  message: { error: 'Too many requests; please wait a moment and try again' },
});

// Addresses are not verified, so email stays off until the user turns it on.
export const newUserNotificationPreferences = defaultNotificationPreferences;

router.post('/register', authLimiter, async (request, response) => {
  if (!registrationEnabled()) throw new HttpError(403, 'New sign-ups are closed.');
  const input = parseCredentials(request.body);
  const user = {
    _id: randomUUID(),
    email: input.email,
    passwordHash: await bcrypt.hash(input.password, 12),
    notificationPreferences: { ...newUserNotificationPreferences },
    createdAt: new Date(),
  };

  try {
    await getDatabase().collection('users').insertOne(user);
  } catch (error) {
    if (error.code === 11000) throw new HttpError(409, 'An account with this email already exists');
    throw error;
  }

  setToken(response, user);
  return response.status(201).json({ user: { id: user._id, email: user.email } });
});

router.post('/login', authLimiter, loginFailureLimiter, loginEmailCeilingLimiter, async (request, response) => {
  const input = parseLoginCredentials(request.body);
  const user = await getDatabase().collection('users').findOne({ email: input.email });
  const passwordMatches = await bcrypt.compare(input.password, user?.passwordHash ?? dummyPasswordHash);
  if (!user || !passwordMatches) {
    throw new HttpError(401, 'Email or password is incorrect');
  }
  setToken(response, user);
  return response.json({ user: { id: user._id, email: user.email } });
});

router.post('/logout', async (request, response) => {
  const token = request.cookies?.task_keeper_session;
  if (token) {
    try {
      const claims = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
      await sessionStore.revoke(claims.sub, claims.tv ?? 0);
    } catch (error) {
      // Invalid or expired tokens need no revocation; still clear the cookie.
      if (!(error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError)) {
        console.error('Could not revoke session on logout', error);
      }
    }
  }
  response.clearCookie('task_keeper_session', {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
  });
  return response.status(204).end();
});

export async function requireAuth(request, _response, next) {
  const token = request.cookies?.task_keeper_session;
  if (!token) return next(new HttpError(401, 'Sign in to continue'));
  try {
    const claims = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    const currentVersion = await sessionStore.getTokenVersion(claims.sub);
    if (currentVersion === undefined || (claims.tv ?? 0) !== currentVersion) {
      return next(new HttpError(401, 'Your session has expired; sign in again'));
    }
    request.user = { id: claims.sub, email: claims.email };
    return next();
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return next(new HttpError(401, 'Your session has expired; sign in again'));
    }
    return next(error);
  }
}

router.get('/me', meLimiter, requireAuth, (request, response) => response.json({ user: request.user }));

export default router;
