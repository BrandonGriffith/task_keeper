import dotenv from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../');
dotenv.config({ path: process.env.ENV_FILE || resolve(projectRoot, '.env'), quiet: true });
process.env.REDIS_URL ??= 'redis://localhost:6379';

export function configureProxyTrust(
  app,
  trustedProxies = process.env.TRUST_PROXY
    ?? (process.argv.includes('--trust-local-dev-proxy') ? 'loopback' : undefined),
) {
  if (trustedProxies) app.set('trust proxy', trustedProxies);
}

export function assertRuntimeConfig() {
  const missing = ['MONGODB_URI', 'JWT_SECRET'].filter((name) => !process.env[name]);
  if (missing.length) throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  if (process.env.JWT_SECRET.length < 32) {
    throw new Error('JWT_SECRET must contain at least 32 characters');
  }
}

export function emailConfigured() {
  const port = Number(process.env.EMAIL_SMTP_PORT);
  const username = process.env.EMAIL_SMTP_USER;
  const password = process.env.EMAIL_SMTP_PASSWORD;
  return Boolean(
    process.env.EMAIL_SMTP_HOST
    && Number.isInteger(port)
    && port > 0
    && port <= 65535
    && process.env.EMAIL_FROM
    && ((!username && !password) || (username && password)),
  );
}

export function pushConfigured() {
  return Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

let proxyWarningIssued = false;

export function resetProxyWarning() {
  proxyWarningIssued = false;
}

// Logs once when a production deployment receives forwarded headers without TRUST_PROXY,
// because rate limits would then key every client on the proxy's address.
export function warnIfUntrustedProxy(request, {
  env = process.env,
  logger = console,
  trusted = env.TRUST_PROXY || process.argv.includes('--trust-local-dev-proxy'),
} = {}) {
  if (proxyWarningIssued || env.NODE_ENV !== 'production' || trusted) return;
  if (!request.headers?.['x-forwarded-for']) return;
  proxyWarningIssued = true;
  logger.warn(
    'Requests include X-Forwarded-For but TRUST_PROXY is not set; rate limiting treats all clients behind the proxy as one IP. Set TRUST_PROXY to your proxy configuration.',
  );
}
