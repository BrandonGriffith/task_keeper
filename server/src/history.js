import { Router } from 'express';
import { getDatabase, withMongoTransaction } from './db.js';
import { HttpError } from './errors.js';
import { getCachedJsonResponse, invalidateUserReadCache } from './redis.js';
import { deleteOccurrenceNotifications, toApiOccurrence } from './tasks.js';

// History routes, mounted under /api/tasks ahead of the task router so that
// /history is not taken for a task id.
const historyRouter = Router();

export function historyClearFilter(userId) {
  return {
    userId,
    status: { $in: ['completed', 'missed'] },
    historyDeletedAt: { $exists: false },
  };
}

export function historyCursorFilter(userId, dueAt, occurrenceId) {
  return {
    ...historyClearFilter(userId),
    $or: [
      { dueAt: { $lt: dueAt } },
      { dueAt, _id: { $lt: occurrenceId } },
    ],
  };
}

// Deep offsets force Mongo to scan and skip every earlier row; clients page with cursors.
const maxHistoryOffset = 10_000;

export function parseHistoryPagination(query) {
  const limit = Number(query.limit ?? 100);
  const offset = Number(query.offset ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new HttpError(400, 'History page size must be between 1 and 200');
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new HttpError(400, 'History offset must be a non-negative integer');
  }
  if (offset > maxHistoryOffset) throw new HttpError(400, 'History offset is too large');
  return { limit, offset };
}

// Optional ?status= narrows the list to completed or missed entries.
export function historyStatusFilter(status) {
  if (status === undefined) return {};
  if (status !== 'completed' && status !== 'missed') {
    throw new HttpError(400, 'History status must be completed or missed');
  }
  return { status };
}

export async function loadHistoryPage(query, limit, offset) {
  const rows = await query.limit(limit + 1).toArray();
  const occurrences = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  const last = occurrences.at(-1);
  return {
    occurrences,
    nextOffset: hasMore ? offset + occurrences.length : null,
    next_cursor: hasMore ? { due_at: last.dueAt, id: last._id } : null,
  };
}

export function historyDeletionPlan(occurrences) {
  const retainedOccurrenceIds = occurrences
    .filter((occurrence) => (
      occurrence.status === 'missed' && !Object.hasOwn(occurrence, 'supersededAt')
    ))
    .map((occurrence) => occurrence._id);
  const retainedIds = new Set(retainedOccurrenceIds);
  return {
    retainedOccurrenceIds,
    deletedOccurrenceIds: occurrences
      .filter((occurrence) => !retainedIds.has(occurrence._id))
      .map((occurrence) => occurrence._id),
  };
}

export const historyClearBatchSize = 1000;

// Clears one batch inside its own transaction; returns how many history rows it handled.
export async function clearHistoryBatch(database, userId, session, batchSize = historyClearBatchSize) {
  const occurrences = database.collection('occurrences');
  const history = await occurrences.find(
    historyClearFilter(userId),
    { projection: { _id: 1, status: 1, supersededAt: 1 }, limit: batchSize, session },
  ).toArray();
  if (!history.length) return 0;
  const { retainedOccurrenceIds, deletedOccurrenceIds } = historyDeletionPlan(history);
  await deleteOccurrenceNotifications(
    database,
    userId,
    history.map((occurrence) => occurrence._id),
    session,
  );
  if (retainedOccurrenceIds.length) {
    await occurrences.updateMany(
      { _id: { $in: retainedOccurrenceIds }, userId },
      { $set: { historyDeletedAt: new Date() } },
      { session },
    );
  }
  if (deletedOccurrenceIds.length) {
    await occurrences.deleteMany(
      { _id: { $in: deletedOccurrenceIds }, userId },
      { session },
    );
  }
  return history.length;
}

historyRouter.delete('/history', async (request, response) => {
  const database = getDatabase();
  try {
    // Every batch removes or hides its rows from the history filter, so the loop always ends.
    let handled;
    do {
      handled = await withMongoTransaction((session) => (
        clearHistoryBatch(database, request.user.id, session)
      ));
    } while (handled === historyClearBatchSize);
  } finally {
    await invalidateUserReadCache(request.user.id);
  }
  return response.status(204).end();
});

historyRouter.get('/history', async (request, response) => {
  const { limit: parsedLimit, offset: parsedOffset } = parseHistoryPagination(request.query);
  const statusFilter = historyStatusFilter(request.query.status);
  const beforeDueAt = request.query.before_due_at;
  const beforeId = request.query.before_id;
  const hasCursor = beforeDueAt !== undefined || beforeId !== undefined;
  if (hasCursor && (
    typeof beforeDueAt !== 'string'
    || Number.isNaN(new Date(beforeDueAt).getTime())
    || typeof beforeId !== 'string'
    || !beforeId
    || beforeId.length > 128
  )) {
    throw new HttpError(400, 'History cursor is invalid');
  }
  const cursorDueAt = hasCursor ? new Date(beforeDueAt) : null;
  const keyPrefix = `history:${statusFilter.status ?? 'all'}:${parsedLimit}`;
  const responseKey = hasCursor
    ? `${keyPrefix}:before:${cursorDueAt.toISOString()}:${beforeId}`
    : `${keyPrefix}:offset:${parsedOffset}`;

  const result = await getCachedJsonResponse(
    request.user.id,
    responseKey,
    async () => {
      const database = getDatabase();
      let query = database.collection('occurrences')
        .find({
          ...(hasCursor
            ? historyCursorFilter(request.user.id, cursorDueAt, beforeId)
            : historyClearFilter(request.user.id)),
          ...statusFilter,
        })
        .sort({ dueAt: -1, _id: -1 });
      if (!hasCursor) query = query.skip(parsedOffset);
      const historyPage = await loadHistoryPage(query, parsedLimit, parsedOffset);
      const { occurrences } = historyPage;
      const taskIds = [...new Set(occurrences.map((occurrence) => occurrence.taskId))];
      const tasks = await database.collection('tasks')
        .find({ _id: { $in: taskIds }, userId: request.user.id }, { projection: { _id: 1, timezone: 1 } })
        .toArray();
      const timezones = new Map(tasks.map((task) => [task._id, task.timezone]));
      return {
        occurrences: occurrences.map((occurrence) => (
          toApiOccurrence(occurrence, occurrence.timezone ?? timezones.get(occurrence.taskId))
        )),
        nextOffset: historyPage.nextOffset,
        next_cursor: historyPage.next_cursor,
      };
    },
  );
  return response.json(result);
});

historyRouter.delete('/history/:id', async (request, response) => {
  const database = getDatabase();
  await withMongoTransaction(async (session) => {
    const occurrences = database.collection('occurrences');
    const occurrence = await occurrences.findOne(
      {
        ...historyClearFilter(request.user.id),
        _id: request.params.id,
      },
      { session },
    );
    if (!occurrence) throw new HttpError(404, 'History entry not found');
    await deleteOccurrenceNotifications(database, request.user.id, [occurrence._id], session);
    const { retainedOccurrenceIds } = historyDeletionPlan([occurrence]);
    if (retainedOccurrenceIds.length) {
      await occurrences.updateOne(
        { _id: occurrence._id, userId: request.user.id },
        { $set: { historyDeletedAt: new Date() } },
        { session },
      );
    } else {
      await occurrences.deleteOne(
        { _id: occurrence._id, userId: request.user.id },
        { session },
      );
    }
  });
  await invalidateUserReadCache(request.user.id);
  return response.status(204).end();
});

export default historyRouter;
