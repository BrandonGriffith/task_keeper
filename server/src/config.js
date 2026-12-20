import dotenv from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../');
dotenv.config({ path: process.env.ENV_FILE || resolve(projectRoot, '.env'), quiet: true });
process.env.REDIS_URL ??= 'redis://localhost:6379';

const minimumJwtSecretEntropyBits = 128;
const weakJwtSecretPattern = /change[-_ ]?me|secret|password|example|0123456789|abcdefghijklmnopqrstuvwxyz|qwerty/i;

function estimatedSecretEntropyBits(secret) {
  const characters = [...secret];
  if (!characters.length) return 0;
  // Hex only counts as 4 bits per character when it plausibly is random hex output.
  if (/^[\da-f]+$/i.test(secret) && /[a-f]/i.test(secret) && new Set(characters).size >= 12) {
    return characters.length * 4;
  }

  const counts = new Map();
  for (const character of characters) {
    counts.set(character, (counts.get(character) ?? 0) + 1);
  }

  const entropyPerCharacter = [...counts.values()].reduce((entropy, count) => {
    const probability = count / characters.length;
    return entropy - probability * Math.log2(probability);
  }, 0);
  const smallSampleCorrection = counts.size > 1
    ? (counts.size - 1) / (2 * Math.LN2)
    : 0;
  return entropyPerCharacter * characters.length + smallSampleCorrection;
}

function hasRepeatedJwtSecretBlock(secret) {
  const characters = [...secret];
  if (characters.length < 2) return false;

  const prefixes = new Array(characters.length).fill(0);
  for (let index = 1, prefixLength = 0; index < characters.length; index += 1) {
    while (prefixLength && characters[index] !== characters[prefixLength]) {
      prefixLength = prefixes[prefixLength - 1];
    }
    if (characters[index] === characters[prefixLength]) prefixLength += 1;
    prefixes[index] = prefixLength;
  }

  const period = characters.length - prefixes.at(-1);
  return period < characters.length && characters.length % period === 0;
}

// Eight or more consecutive ascending or descending characters (abcdefgh, 87654321).
function hasSequentialJwtSecretRun(secret, runLength = 8) {
  const codes = [...secret].map((character) => character.codePointAt(0));
  let ascending = 1;
  let descending = 1;
  for (let index = 1; index < codes.length; index += 1) {
    ascending = codes[index] === codes[index - 1] + 1 ? ascending + 1 : 1;
    descending = codes[index] === codes[index - 1] - 1 ? descending + 1 : 1;
    if (ascending >= runLength || descending >= runLength) return true;
  }
  return false;
}

function hasWeakJwtSecret(secret) {
  return new Set(secret).size < 10
    || hasSequentialJwtSecretRun(secret)
    || weakJwtSecretPattern.test(secret)
    || hasRepeatedJwtSecretBlock(secret)
    || estimatedSecretEntropyBits(secret) < minimumJwtSecretEntropyBits;
}

export function configureProxyTrust(
  app,
  trustedProxies = process.env.TRUST_PROXY
    ?? (process.argv.includes('--trust-local-dev-proxy') ? 'loopback' : undefined),
) {
  if (!trustedProxies) return;
  app.set('trust proxy', normalizeTrustProxy(trustedProxies));
}

// Express treats the string '1' as an IP list and throws on 'true', so convert env strings:
// a number is a hop count, 'true' trusts everything, 'false' trusts nothing; addresses, CIDRs,
// 'loopback' and comma lists pass through unchanged.
export function normalizeTrustProxy(value) {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text);
  if (text.toLowerCase() === 'true') return true;
  if (text === '' || text.toLowerCase() === 'false') return false;
  return text;
}

export function assertRuntimeConfig() {
  const missing = ['MONGODB_URI', 'JWT_SECRET'].filter((name) => !process.env[name]);
  if (missing.length) throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  if (process.env.JWT_SECRET.length < 32) {
    throw new Error('JWT_SECRET must contain at least 32 characters');
  }
  if (hasWeakJwtSecret(process.env.JWT_SECRET)) {
    throw new Error(
      'JWT_SECRET must be a high-entropy secret with at least 128 estimated bits; generate one with `openssl rand -base64 48`',
    );
  }
}

// Startup warnings for settings that silently weaken security. Returns the messages it logged.
export function securityWarnings({ env = process.env, servingBuild = false } = {}) {
  const warnings = [];
  const secret = env.JWT_SECRET ?? '';
  if (hasWeakJwtSecret(secret)) {
    warnings.push('JWT_SECRET looks weak or like a placeholder; use a high-entropy value (for example `openssl rand -base64 48`).');
  }
  if (env.NODE_ENV !== 'production' && servingBuild) {
    warnings.push('The built frontend is being served without NODE_ENV=production, so session cookies are not marked Secure. Set NODE_ENV=production for any real deployment.');
  }
  if (String(env.TRUST_PROXY).toLowerCase() === 'true') {
    warnings.push('TRUST_PROXY=true trusts every forwarded header, so clients can spoof their IP and defeat rate limits. Use a hop count (for example 1) or your proxy address range.');
  }
  return warnings;
}

export function logSecurityWarnings(options = {}, logger = console) {
  const warnings = securityWarnings(options);
  for (const warning of warnings) logger.warn(`Security warning: ${warning}`);
  return warnings;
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

// Per-user cap on emails sent in any 24 hours. Positive integer; invalid values use the default.
export function emailDailyLimit(env = process.env) {
  const text = String(env.EMAIL_DAILY_LIMIT ?? '').trim();
  const value = Number(text);
  return /^\d+$/.test(text) && value > 0 && Number.isSafeInteger(value) ? value : 50;
}

// New sign-ups are allowed unless REGISTRATION_ENABLED is exactly 'false' (any case).
export function registrationEnabled(env = process.env) {
  return String(env.REGISTRATION_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
}

// The app's public web address (APP_URL), linked from reminder emails. Only http(s) URLs
// are used; anything else is ignored.
export function appUrl(env = process.env) {
  const value = env.APP_URL?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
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
  trusted = normalizeTrustProxy(env.TRUST_PROXY) || process.argv.includes('--trust-local-dev-proxy'),
} = {}) {
  if (proxyWarningIssued || env.NODE_ENV !== 'production' || trusted) return;
  if (!request.headers?.['x-forwarded-for']) return;
  proxyWarningIssued = true;
  logger.warn(
    'Requests include X-Forwarded-For but TRUST_PROXY is not set; rate limiting treats all clients behind the proxy as one IP. Set TRUST_PROXY to your proxy configuration.',
  );
}
