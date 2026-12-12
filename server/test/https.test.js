import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

const originalEnvironment = {
  NODE_ENV: process.env.NODE_ENV,
  TRUST_PROXY: process.env.TRUST_PROXY,
};
process.env.NODE_ENV = 'production';
process.env.TRUST_PROXY = 'loopback';
const { default: app } = await import('../src/app.js');

test('production rejects plain HTTP and accepts HTTPS forwarded by a trusted proxy', async (t) => {
  t.after(() => {
    for (const [name, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  }));
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/api/auth/me`;

  const plainHttpResponse = await fetch(url);
  assert.equal(plainHttpResponse.status, 426);
  assert.deepEqual(await plainHttpResponse.json(), { error: 'HTTPS is required' });

  const proxiedHttpsResponse = await fetch(url, {
    headers: { 'x-forwarded-proto': 'https' },
  });
  assert.equal(proxiedHttpsResponse.status, 401);
  assert.equal(
    proxiedHttpsResponse.headers.get('strict-transport-security'),
    'max-age=15552000; includeSubDomains',
  );
});
