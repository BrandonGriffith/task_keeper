import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionGuard } from '../src/sessionGuard.js';

test('a pending action cannot update UI state after the account changes', async () => {
  const activeUserId = { current: 'user-a' };
  const sessionGeneration = { current: 1 };
  const isCurrentSession = createSessionGuard(activeUserId, sessionGeneration);
  const updates = [];
  let finishAction;
  const pendingAction = new Promise((resolve) => {
    finishAction = resolve;
  });
  const actionResult = pendingAction.then((result) => {
    if (isCurrentSession()) updates.push(result);
  });

  activeUserId.current = 'user-b';
  sessionGeneration.current += 1;
  finishAction('updated');
  await actionResult;

  assert.deepEqual(updates, []);
});

test('a session guard also rejects a later login to the same account', () => {
  const activeUserId = { current: 'user-a' };
  const sessionGeneration = { current: 1 };
  const isCurrentSession = createSessionGuard(activeUserId, sessionGeneration);

  sessionGeneration.current += 1;

  assert.equal(isCurrentSession(), false);
});
