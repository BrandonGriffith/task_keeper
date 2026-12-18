import { existsSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import cookieParser from 'cookie-parser';
import express from 'express';
import authRouter, { requireAuth } from './auth.js';
import { rateLimit } from 'express-rate-limit';
import { configureProxyTrust, warnIfUntrustedProxy } from './config.js';
import { getDatabase } from './db.js';
import { errorHandler, HttpError } from './errors.js';
import { createRateLimitStore } from './redis.js';
import notificationsRouter from './notifications.js';
import { hasTrustedMutationOrigin, trustedForwardedHost } from './requestSecurity.js';
import historyRouter from './history.js';
import tasksRouter from './tasks.js';
import { isSchedulerHealthy } from './scheduler.js';

const clientDist = resolve(fileURLToPath(new URL('../../build/', import.meta.url)));

// Vite puts content-hashed files under assets/, so they never change and can be cached
// for a year. Everything else (index.html, sw.js, icons) is revalidated on each load so a
// new release reaches browsers right away.
export function staticCacheControl(filePath, root = clientDist) {
  const relativePath = relative(root, filePath);
  return relativePath.startsWith(`assets${sep}`)
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';
}

function setStaticCacheHeaders(response, filePath) {
  response.setHeader('Cache-Control', staticCacheControl(filePath));
}

const app = express();

configureProxyTrust(app);
app.disable('x-powered-by');
app.use((request, response, next) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  // Authenticated API responses must never be stored by browsers or shared caches.
  if (request.path.startsWith('/api')) response.setHeader('Cache-Control', 'no-store');
  // Tell browsers to stay on HTTPS once reached that way (TLS itself comes from the reverse proxy).
  if (process.env.NODE_ENV === 'production' && request.secure) {
    response.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  response.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'",
  );
  if (process.env.NODE_ENV === 'production' && !request.secure) {
    return response.status(426).json({ error: 'HTTPS is required' });
  }
  next();
});
app.use((request, _response, next) => {
  warnIfUntrustedProxy(request);
  next();
});
app.use(express.json({ limit: '32kb' }));
app.use(cookieParser());
app.use((request, _response, next) => {
  if (!hasTrustedMutationOrigin(
    request.method,
    request.get('origin'),
    request.get('host'),
    trustedForwardedHost(request),
  )) {
    return next(new HttpError(403, 'Request origin is not allowed'));
  }
  return next();
});

const limiterOptions = { standardHeaders: 'draft-7', legacyHeaders: false };
const apiLimitMessage = { error: 'Too many requests; please wait a moment and try again' };

// Per signed-in user. The UI polls about every 15 s (a few requests each), so 600/min is generous.
export const apiLimiter = rateLimit({
  ...limiterOptions,
  windowMs: 60_000,
  limit: Number(process.env.API_RATE_LIMIT) || 600,
  store: createRateLimitStore('task_keeper:api:'),
  keyGenerator: (request) => `user:${request.user.id}`,
  message: apiLimitMessage,
});

const healthLimiter = rateLimit({
  ...limiterOptions,
  windowMs: 60_000,
  limit: 60,
  store: createRateLimitStore('task_keeper:health:'),
  message: apiLimitMessage,
});

// Reports degraded (503) when the database ping fails or the scheduler has stalled.
export async function healthHandler(_request, response, {
  ping = () => getDatabase().command({ ping: 1 }),
  schedulerHealthy = isSchedulerHealthy,
} = {}) {
  try {
    await ping();
    if (!await schedulerHealthy()) return response.status(503).json({ status: 'degraded' });
  } catch (error) {
    console.error(`Health check failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    return response.status(503).json({ status: 'degraded' });
  }
  return response.json({ status: 'ok' });
}

app.get('/api/health', healthLimiter, (request, response) => healthHandler(request, response));

app.use('/api/auth', authRouter);
app.use('/api/tasks', requireAuth, apiLimiter, historyRouter, tasksRouter);
app.use('/api', requireAuth, apiLimiter, notificationsRouter);

if (existsSync(clientDist)) {
  app.use(express.static(clientDist, { setHeaders: setStaticCacheHeaders }));
  app.get(/^(?!\/api).*/, (_request, response) => {
    response.setHeader('Cache-Control', 'no-cache');
    response.sendFile(resolve(clientDist, 'index.html'));
  });
}

app.use((_request, response) => response.status(404).json({ error: 'Not found' }));
app.use(errorHandler);

export default app;
