import assert from 'node:assert/strict';
import test from 'node:test';
import { createAuthenticatedApi, refreshAfterMutation } from '../src/api.js';

test('a failed refresh is reported without turning a successful mutation into a failure', async () => {
  const failure = new Error('offline');
  let reported;
  await refreshAfterMutation(async () => { throw failure; }, (error) => { reported = error; });
  assert.equal(reported, failure);
});

test('unauthorized responses expire only the session that started the request', async () => {
  let session = 1;
  let expired = 0;
  let rejectRequest;
  const api = createAuthenticatedApi(
    () => new Promise((_resolve, reject) => { rejectRequest = reject; }),
    () => session,
    () => { expired += 1; },
  );
  const oldRequest = api('/tasks');
  session = 2;
  rejectRequest(Object.assign(new Error('expired'), { status: 401 }));
  await assert.rejects(oldRequest);
  assert.equal(expired, 0);

  const currentRequest = api('/tasks');
  rejectRequest(Object.assign(new Error('expired'), { status: 401 }));
  await assert.rejects(currentRequest);
  assert.equal(expired, 1);
});
