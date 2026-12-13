// Helpers shared by tasks.js and scheduler.js (kept apart because tasks.js imports the scheduler).

export async function linkedOccurrenceNotificationIds(database, userId, occurrenceIds, session) {
  if (!occurrenceIds.length) return [];

  const filter = {
    userId,
    $or: [
      { occurrenceId: { $in: occurrenceIds } },
      { sourceOccurrenceId: { $in: occurrenceIds } },
    ],
  };
  const notifications = database.collection('notifications');
  const linked = await notifications.find(filter, {
    projection: { _id: 1 },
    ...(session ? { session } : {}),
  }).toArray();
  return linked.map((notification) => notification._id);
}

export async function cancelOccurrenceNotificationDeliveries(
  database,
  userId,
  occurrenceIds,
  session,
) {
  if (!occurrenceIds.length) return;
  const notificationIds = await linkedOccurrenceNotificationIds(
    database,
    userId,
    occurrenceIds,
    session,
  );
  if (!notificationIds.length) return;

  await database.collection('notificationDeliveries').updateMany(
    {
      userId,
      notificationId: { $in: notificationIds },
      status: { $in: ['pending', 'failed', 'waiting_for_configuration', 'sending'] },
      sendStartedAt: { $exists: false },
    },
    { $set: { status: 'cancelled', updatedAt: new Date() } },
    session ? { session } : {},
  );
}
