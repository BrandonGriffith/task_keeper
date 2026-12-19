import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import test from 'node:test';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { createServer } from 'vite';
import viteConfig from '../../client/vite.config.js';
import { configureProxyTrust } from '../src/config.js';

function requestWithContinue(url, headers) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, {
      method: 'POST',
      headers: { ...headers, expect: '100-continue', 'content-length': '2' },
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve(new Response(body, { status: response.statusCode })));
      response.on('error', reject);
    });
    request.on('continue', () => request.end('{}'));
    request.on('error', reject);
    request.setTimeout(5_000, () => request.destroy(new Error('Expect request timed out')));
    request.flushHeaders();
  });
}

test('the development proxy supplies a trustworthy client IP for authentication limits', async (t) => {
  const app = express();
  configureProxyTrust(app, 'loopback');
  // Read each body before replying, as the real API does. Replying first closes the socket with
  // unread data, which can reset it and make the proxy answer 502.
  app.use(express.raw({ type: () => true }));
  app.use('/api', rateLimit({ windowMs: 60_000, limit: 10 }));
  app.use('/api', (request, response) => {
    response.json({
      ip: request.ip,
      forwardedFor: request.get('x-forwarded-for'),
      forwardedHost: request.get('x-forwarded-host'),
      forwardedProto: request.get('x-forwarded-proto'),
      forwardedPort: request.get('x-forwarded-port'),
      forwarded: request.get('forwarded'),
    });
  });

  const api = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => {
    api.close((error) => (error ? reject(error) : resolve()));
  }));
  await once(api, 'listening');

  const vite = await createServer({
    appType: 'custom',
    configFile: false,
    logLevel: 'silent',
    server: {
      middlewareMode: true,
      hmr: false,
      proxy: {
        '/api': {
          ...viteConfig.server.proxy['/api'],
          target: `http://127.0.0.1:${api.address().port}`,
        },
      },
    },
  });
  t.after(() => vite.close());
  const web = createHttpServer(vite.middlewares).listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => {
    web.close((error) => (error ? reject(error) : resolve()));
  }));
  await once(web, 'listening');
  const host = `127.0.0.1:${web.address().port}`;

  for (let attempt = 0; attempt < 11; attempt += 1) {
    const headers = {
      'x-forwarded-for': `192.0.2.${attempt + 1}`,
      'x-forwarded-host': 'spoofed.example',
      'x-forwarded-proto': 'https',
      'x-forwarded-port': '443',
      forwarded: 'for=192.0.2.1',
    };
    const url = `http://${host}/api/login`;
    const response = attempt % 2 === 0
      ? await requestWithContinue(url, headers)
      : await fetch(url, { headers });
    assert.equal(response.status, attempt < 10 ? 200 : 429);
    if (attempt < 2) {
      assert.deepEqual(await response.json(), {
        ip: '127.0.0.1',
        forwardedFor: '127.0.0.1',
        forwardedHost: host,
        forwardedProto: 'http',
      });
    } else {
      await response.text();
    }
  }
});

test('the development flag prevents the forwarded-header warning on the real auth route', async (t) => {
  const originalTrustProxy = process.env.TRUST_PROXY;
  const originalRedisUrl = process.env.REDIS_URL;
  const originalError = console.error;
  const errors = [];
  process.argv.push('--trust-local-dev-proxy');
  delete process.env.TRUST_PROXY;
  process.env.REDIS_URL = '';
  console.error = (...args) => {
    errors.push(...args);
    originalError(...args);
  };
  t.after(() => {
    console.error = originalError;
    if (originalTrustProxy === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = originalTrustProxy;
    if (originalRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = originalRedisUrl;
  });

  let app;
  try {
    ({ default: app } = await import('../src/app.js'));
  } finally {
    process.argv.pop();
  }
  const api = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => {
    api.close((error) => (error ? reject(error) : resolve()));
  }));
  await once(api, 'listening');
  const origin = `http://127.0.0.1:${api.address().port}`;
  const response = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers: {
      origin,
      'content-type': 'application/json',
      'x-forwarded-for': '192.0.2.1',
    },
    body: '{}',
  });

  assert.equal(response.status, 400);
  assert.equal(errors.some((error) => error?.code === 'ERR_ERL_UNEXPECTED_X_FORWARDED_FOR'), false);
});
