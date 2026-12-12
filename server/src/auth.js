import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { getDatabase } from './db.js';
import { HttpError } from './errors.js';
import { createAuthRateLimitStore } from './redis.js';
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
  async revoke(userId) {
    await getDatabase().collection('users').updateOne({ _id: userId }, { $inc: { tokenVersion: 1 } });
  },
};

function tokenFor(user) {
  return jwt.sign(
    { sub: user._id, email: user.email, tv: user.tokenVersion ?? 0 },
    process.env.JWT_SECRET,
    { expiresIn: '7d' },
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

router.post('/register', authLimiter, async (request, response) => {
  const input = parseCredentials(request.body);
  const user = {
    _id: randomUUID(),
    email: input.email,
    passwordHash: await bcrypt.hash(input.password, 12),
    notificationPreferences: {
      inAppEnabled: true,
      systemEnabled: true,
      emailEnabled: true,
    },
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

router.post('/login', authLimiter, async (request, response) => {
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
      const claims = jwt.verify(token, process.env.JWT_SECRET);
      await sessionStore.revoke(claims.sub);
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
    const claims = jwt.verify(token, process.env.JWT_SECRET);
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

router.get('/me', requireAuth, (request, response) => response.json({ user: request.user }));

export default router;
