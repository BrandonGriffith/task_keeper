// Not a delivery failure: the user has no browser subscription (yet). Callers wait
// without consuming a delivery attempt so a later-registered browser still gets the reminder.
export class NoPushSubscriptionError extends Error {
  constructor() {
    super('No browser push subscription is registered');
    this.name = 'NoPushSubscriptionError';
  }
}

export async function sendPendingPushSubscriptions({
  subscriptions,
  deliveredSubscriptionIds = [],
  send,
  markDelivered,
}) {
  const delivered = new Set(deliveredSubscriptionIds);
  const failures = [];

  for (const subscription of subscriptions) {
    if (delivered.has(subscription._id)) continue;

    let result;
    try {
      result = await send(subscription);
    } catch (error) {
      failures.push(error);
      continue;
    }
    if (result === false) continue;
    await markDelivered(subscription._id);
    delivered.add(subscription._id);
  }

  if (failures.length) throw failures[0];
  if (!delivered.size) throw new NoPushSubscriptionError();
}
