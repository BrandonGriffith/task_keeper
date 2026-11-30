import assert from 'node:assert/strict';
import test from 'node:test';
import { sendPendingPushSubscriptions } from '../src/pushDelivery.js';

test('push retries skip subscriptions already recorded as delivered', async () => {
  const subscriptions = [{ _id: 'first' }, { _id: 'second' }];
  const deliveredSubscriptionIds = [];
  const sent = [];
  let failSecond = true;
  const callbacks = {
    send: async (subscription) => {
      sent.push(subscription._id);
      if (subscription._id === 'second' && failSecond) {
        failSecond = false;
        throw new Error('Temporary push failure');
      }
    },
    markDelivered: async (subscriptionId) => deliveredSubscriptionIds.push(subscriptionId),
  };

  await assert.rejects(
    sendPendingPushSubscriptions({ subscriptions, deliveredSubscriptionIds, ...callbacks }),
    /Temporary push failure/,
  );
  await sendPendingPushSubscriptions({ subscriptions, deliveredSubscriptionIds, ...callbacks });

  assert.deepEqual(sent, ['first', 'second', 'second']);
  assert.deepEqual(deliveredSubscriptionIds, ['first', 'second']);
});

test('a failing subscription does not prevent delivery to other browsers', async () => {
  const deliveredSubscriptionIds = [];
  const sent = [];
  const failure = new Error('Temporary push failure');

  await assert.rejects(sendPendingPushSubscriptions({
    subscriptions: [{ _id: 'first' }, { _id: 'second' }],
    deliveredSubscriptionIds,
    send: async (subscription) => {
      sent.push(subscription._id);
      if (subscription._id === 'first') throw failure;
      return true;
    },
    markDelivered: async (id) => deliveredSubscriptionIds.push(id),
  }), (error) => error === failure);

  assert.deepEqual(sent, ['first', 'second']);
  assert.deepEqual(deliveredSubscriptionIds, ['second']);
});

test('expired subscriptions are not reported as successfully delivered', async () => {
  const options = {
    subscriptions: [{ _id: 'expired' }],
    send: async () => false,
    markDelivered: async () => assert.fail('Expired subscriptions cannot be delivered'),
  };
  await assert.rejects(sendPendingPushSubscriptions(options), /No browser push subscription/);
  await sendPendingPushSubscriptions({ ...options, deliveredSubscriptionIds: ['already-delivered'] });
});
