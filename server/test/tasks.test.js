import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpError } from '../src/errors.js';
import {
  clearHistoryBatch,
  historyClearFilter,
  historyCursorFilter,
  historyDeletionPlan,
  historyStatusFilter,
  loadHistoryPage,
  parseHistoryPagination,
} from '../src/history.js';
import {
  activeTaskForOccurrence,
  buildCompletionUpdate,
  buildHistoryRestoreUpdate,
  buildSnoozeUpdate,
  buildSupersedeOccurrenceUpdate,
  cancelOccurrenceNotificationDeliveries,
  cancelTaskNotificationDeliveries,
  assertOneTimeNotInPast,
  completeOccurrence,
  deleteArchivedTaskBatch,
  firstOccurrenceForTaskEdit,
  loadAgendaOccurrences,
  calendarOutcomes,
  loadCalendarOccurrences,
  occurrenceCanBeActedOn,
  restoreArchivedTask,
  saveTask,
  snoozeOccurrence,
  sortTasksByDue,
  toApiOccurrence,
  toApiTask,
} from '../src/tasks.js';

test('calendar schedule projection includes only active tasks owned by the user', async () => {
  let filter;
  let occurrenceFilter;
  const database = {
    collection(name) {
      if (name === 'occurrences') {
        return {
          find: (query) => {
            occurrenceFilter = query;
            return {
              toArray: async () => [{
                taskId: 'task-1', dueAt: new Date('2026-02-28T09:00:00.000Z'), status: 'completed',
              }],
            };
          },
        };
      }
      assert.equal(name, 'tasks');
      return {
        find: (query) => {
          filter = query;
          return {
            toArray: async () => [{
              _id: 'task-1',
              title: 'Month end review',
              frequency: 'monthly',
              monthlyDay: 31,
              dueTime: '09:00',
              timezone: 'UTC',
            }],
          };
        },
      };
    },
  };
  const occurrences = await loadCalendarOccurrences(
    database,
    'user-1',
    new Date('2026-02-01T00:00:00.000Z'),
    new Date('2026-03-01T00:00:00.000Z'),
  );

  assert.deepEqual(filter, { userId: 'user-1', archived: false });
  assert.deepEqual(occurrenceFilter, {
    userId: 'user-1',
    dueAt: {
      $gte: new Date('2026-02-01T00:00:00.000Z'),
      $lt: new Date('2026-03-01T00:00:00.000Z'),
    },
  });
  assert.equal(occurrences[0].status, 'completed');
  assert.deepEqual(occurrences.map((occurrence) => ({
    task_id: occurrence.task_id,
    title: occurrence.title,
    due_at: occurrence.due_at.toISOString(),
    date_adjusted: occurrence.date_adjusted,
  })), [{
    task_id: 'task-1',
    title: 'Month end review',
    due_at: '2026-02-28T09:00:00.000Z',
    date_adjusted: true,
  }]);
});

test('calendar outcomes keep expired misses and let reopened occurrences win', () => {
  const dueAt = new Date('2026-02-28T09:00:00.000Z');
  const outcome = (...rows) => calendarOutcomes(
    rows.map((row) => ({ taskId: 'task', dueAt, ...row })),
  ).get(`task:${dueAt.toISOString()}`);
  const supersededAt = new Date('2026-03-01T00:00:00.000Z');

  assert.equal(outcome({ status: 'missed', supersededAt }), 'missed');
  assert.equal(outcome({ status: 'missed', supersededAt }, { status: 'completed' }), 'completed');
  assert.equal(outcome({ status: 'completed' }, { status: 'pending' }), null);
  assert.equal(outcome({ status: 'completed' }, { status: 'pending', supersededAt }), 'completed');
  assert.equal(outcome({ status: 'pending', supersededAt }), undefined);
});

test('calendar keeps results recorded before a schedule edit, without ghosts of rescheduled misses', async () => {
  const at = (value) => new Date(value);
  const collections = {
    tasks: [{
      _id: 'task', title: 'Walk', frequency: 'daily', dueTime: '10:00', timezone: 'UTC',
      createdAt: at('2026-03-01T00:00:00.000Z'), scheduleChangedAt: at('2026-03-04T09:30:00.000Z'),
    }],
    occurrences: [
      { taskId: 'task', dueAt: at('2026-03-02T09:00:00.000Z'), status: 'completed', dateAdjusted: false },
      {
        taskId: 'task', dueAt: at('2026-03-03T09:00:00.000Z'), status: 'missed',
        missedExpiresAt: at('2026-03-04T00:00:00.000Z'), supersededAt: at('2026-03-04T00:00:10.000Z'),
      },
      // Still actionable when the task was moved to 10:00 the same day.
      {
        taskId: 'task', dueAt: at('2026-03-04T09:00:00.000Z'), status: 'missed',
        missedExpiresAt: at('2026-03-05T00:00:00.000Z'), supersededAt: at('2026-03-04T09:30:00.000Z'),
      },
      { taskId: 'task', dueAt: at('2026-03-04T10:00:00.000Z'), status: 'pending' },
      { taskId: 'archived-task', dueAt: at('2026-03-02T09:00:00.000Z'), status: 'completed' },
    ],
  };
  const database = {
    collection: (name) => ({ find: () => ({ toArray: async () => collections[name] }) }),
  };
  const entries = await loadCalendarOccurrences(
    database, 'user-1', at('2026-03-01T00:00:00.000Z'), at('2026-03-06T00:00:00.000Z'),
  );
  assert.deepEqual(entries.map((entry) => [entry.due_at.toISOString(), entry.status]), [
    ['2026-03-02T09:00:00.000Z', 'completed'],
    ['2026-03-03T09:00:00.000Z', 'missed'],
    ['2026-03-04T10:00:00.000Z', null],
    ['2026-03-05T10:00:00.000Z', null],
  ]);
  assert.ok(entries.every((entry) => entry.task_id === 'task'));
});

function occurrenceDatabase(rows) {
  return {
    collection(name) {
      assert.equal(name, 'occurrences');
      return {
        findOne: async (filter) => rows.find((row) => (
          row.taskId === filter.taskId
          && row.userId === filter.userId
          && row.dueAt.getTime() === filter.dueAt.getTime()
          && (typeof filter.status === 'string'
            ? row.status === filter.status
            : filter.status.$in.includes(row.status))
          && (!filter.supersededAt || !Object.hasOwn(row, 'supersededAt'))
        )) ?? null,
      };
    },
  };
}

test('editing after early completion does not recreate the completed occurrence', async () => {
  const task = {
    _id: 'task', userId: 'user', frequency: 'daily', dueTime: '15:00', timezone: 'UTC',
    nextDueAt: new Date('2026-11-30T15:00:00Z'),
  };
  const now = new Date('2026-11-29T12:00:00Z');
  const completed = {
    taskId: 'task', userId: 'user', status: 'completed',
    dueAt: new Date('2026-11-29T15:00:00Z'),
  };
  const selected = await firstOccurrenceForTaskEdit(
    occurrenceDatabase([completed]), task, task, now, {},
  );
  assert.equal(selected.dueAt.toISOString(), '2026-11-30T15:00:00.000Z');
});

test('editing preserves generated slots after completed history is deleted', async () => {
  const task = {
    _id: 'task', userId: 'user', frequency: 'daily', dueTime: '15:00', timezone: 'UTC',
    nextDueAt: new Date('2026-12-01T15:00:00Z'),
  };
  const pending = {
    taskId: 'task', userId: 'user', status: 'pending',
    dueAt: new Date('2026-11-30T15:00:00Z'),
  };
  const now = new Date('2026-11-29T12:00:00Z');
  const selected = await firstOccurrenceForTaskEdit(
    occurrenceDatabase([pending]), task, task, now, {},
  );
  assert.equal(selected.dueAt.toISOString(), '2026-11-30T15:00:00.000Z');

  const newSchedule = { ...task, dueTime: '16:00' };
  const rescheduled = await firstOccurrenceForTaskEdit(
    occurrenceDatabase([pending]), task, newSchedule, now, {},
  );
  assert.equal(rescheduled.dueAt.toISOString(), '2026-11-29T16:00:00.000Z');
});

test('saving a one-time task stores its selected date and creates only that occurrence', async () => {
  const savedTasks = [];
  const insertedOccurrences = [];
  const quotaTouches = [];
  const database = {
    collection(name) {
      if (name === 'users') {
        return { updateOne: async (filter, update, options) => quotaTouches.push({ filter, update, options }) };
      }
      assert.equal(name, 'tasks');
      return { insertOne: async (task) => savedTasks.push(task), countDocuments: async () => 0 };
    },
  };
  const session = {};
  const saved = await saveTask('user', null, {
    title: 'Call the dentist',
    description: '',
    frequency: 'once',
    dueDate: '2026-11-30',
    dueTime: '09:00',
    timezone: 'America/New_York',
  }, {
    database,
    transaction: (callback) => callback(session),
    clock: () => new Date('2026-11-29T12:00:00.000Z'),
    insert: async (task, dueAt, dateAdjusted, actualSession) => {
      insertedOccurrences.push({ task, dueAt, dateAdjusted, actualSession });
      return { occurrence: {}, created: true };
    },
    insertAdjustment: async () => {},
  });

  assert.equal(saved.frequency, 'once');
  assert.equal(saved.dueDate, '2026-11-30');
  assert.equal(saved.nextDueAt.toISOString(), '2026-11-30T14:00:00.000Z');
  assert.equal(savedTasks.length, 1);
  assert.equal(insertedOccurrences.length, 1);
  assert.equal(insertedOccurrences[0].dueAt.toISOString(), '2026-11-30T14:00:00.000Z');
  assert.equal(insertedOccurrences[0].actualSession, session);
  // Creating a task writes the user document in the same transaction, so concurrent creates conflict.
  assert.equal(quotaTouches.length, 1);
  assert.deepEqual(quotaTouches[0].filter, { _id: 'user' });
  assert.equal(quotaTouches[0].options.session, session);
});

test('one-time task API responses include the saved date and completion time', () => {
  const completedAt = new Date('2026-11-30T15:50:00.000Z');
  const task = toApiTask({
    _id: 'task',
    title: 'Call the dentist',
    description: '',
    frequency: 'once',
    dueDate: '2026-11-30',
    dueTime: '10:50',
    oneTimeCompletedAt: completedAt,
    timezone: 'America/New_York',
    archived: false,
    nextDueAt: null,
  });

  assert.equal(task.due_date, '2026-11-30');
  assert.equal(task.one_time_completed_at, completedAt);
});

test('tasks without a due date sort after scheduled tasks', () => {
  const tasks = [
    { id: 'completed-once', due_at: null, next_due_at: null },
    { id: 'later', due_at: '2026-03-02T09:00:00.000Z', next_due_at: null },
    { id: 'sooner', due_at: '2026-03-01T09:00:00.000Z', next_due_at: null },
  ];

  assert.deepEqual(sortTasksByDue(tasks).map(({ id }) => id), [
    'sooner',
    'later',
    'completed-once',
  ]);
});

test('editing a consumed one-time task without changing its schedule does not reopen it', async () => {
  const task = {
    _id: 'task',
    userId: 'user',
    frequency: 'once',
    dueDate: '2026-11-30',
    dueTime: '09:00',
    timezone: 'America/New_York',
    nextDueAt: null,
  };
  const database = {
    collection() {
      assert.fail('A consumed one-time schedule must not be queried for another occurrence');
    },
  };

  assert.equal(
    await firstOccurrenceForTaskEdit(database, task, task, new Date('2026-12-01T00:00:00Z'), {}),
    null,
  );
});

test('editing a one-time task does not reopen its occurrence after the local due day ends', async () => {
  const task = {
    _id: 'task',
    userId: 'user',
    frequency: 'once',
    dueDate: '2026-11-30',
    dueTime: '09:00',
    timezone: 'America/New_York',
    nextDueAt: new Date('2026-11-30T14:00:00.000Z'),
  };
  const openOccurrence = {
    taskId: task._id,
    userId: task.userId,
    status: 'missed',
    dueAt: task.nextDueAt,
  };
  const database = occurrenceDatabase([openOccurrence]);
  const dueDayEnd = new Date('2026-12-01T05:00:00.000Z');

  const beforeDueDayEnd = await firstOccurrenceForTaskEdit(
    database,
    task,
    task,
    new Date(dueDayEnd.getTime() - 1),
    {},
  );
  const afterDueDayEnd = await firstOccurrenceForTaskEdit(
    database,
    task,
    task,
    dueDayEnd,
    {},
  );

  assert.equal(beforeDueDayEnd.dueAt.toISOString(), task.nextDueAt.toISOString());
  assert.equal(afterDueDayEnd, null);
});

test('editing a one-time task preserves completion until its schedule changes', async () => {
  const completedAt = new Date('2026-11-30T15:50:00.000Z');
  const existing = {
    _id: 'task',
    userId: 'user',
    title: 'Before',
    description: '',
    frequency: 'once',
    dueDate: '2026-11-30',
    dueTime: '10:50',
    timezone: 'America/New_York',
    oneTimeCompletedAt: completedAt,
    nextDueAt: null,
    archived: false,
  };
  const savedTasks = [];
  const insertedOccurrences = [];
  const database = {
    collection(name) {
      if (name === 'tasks') {
        return {
          findOne: async () => existing,
          replaceOne: async (_filter, replacement) => savedTasks.push(replacement),
        };
      }
      assert.equal(name, 'occurrences');
      return {
        find: () => ({ toArray: async () => [] }),
        updateMany: async () => {},
      };
    },
  };
  const options = {
    database,
    transaction: (callback) => callback({}),
    clock: () => new Date('2026-11-30T16:00:00.000Z'),
    insert: async (occurrence) => insertedOccurrences.push(occurrence),
    insertAdjustment: async () => {},
  };

  await saveTask('user', 'task', {
    title: 'After',
    description: '',
    frequency: 'once',
    dueDate: '2026-11-30',
    dueTime: '10:50',
    timezone: 'America/New_York',
  }, options);
  assert.equal(savedTasks[0].oneTimeCompletedAt, completedAt);
  assert.equal(savedTasks[0].nextDueAt, null);
  assert.equal(insertedOccurrences.length, 0);

  await saveTask('user', 'task', {
    title: 'Rescheduled',
    description: '',
    frequency: 'once',
    dueDate: '2026-12-01',
    dueTime: '11:15',
    timezone: 'America/New_York',
  }, options);
  assert.equal(savedTasks[1].oneTimeCompletedAt, null);
  assert.equal(savedTasks[1].nextDueAt.toISOString(), '2026-12-01T16:15:00.000Z');
  assert.equal(insertedOccurrences.length, 1);
});

test('task saves preserve the schedule effective time until the schedule changes', async () => {
  const scheduleChangedAt = new Date('2026-01-01T00:00:00.000Z');
  const now = new Date('2026-03-01T00:00:00.000Z');
  const existing = {
    _id: 'task',
    userId: 'user',
    title: 'Daily task',
    description: '',
    frequency: 'daily',
    dueTime: '09:00',
    timezone: 'UTC',
    nextDueAt: new Date('2026-03-01T09:00:00.000Z'),
    archived: false,
    createdAt: scheduleChangedAt,
    scheduleChangedAt,
  };
  const savedTasks = [];
  const database = {
    collection(name) {
      if (name === 'tasks') {
        return {
          findOne: async () => existing,
          replaceOne: async (_filter, replacement) => savedTasks.push(replacement),
        };
      }
      if (name === 'occurrences') {
        return {
          findOne: async () => null,
          find: () => ({ toArray: async () => [] }),
          updateMany: async () => {},
        };
      }
      throw new Error(`Unexpected collection: ${name}`);
    },
  };
  const options = {
    database,
    transaction: (callback) => callback({}),
    clock: () => now,
    insert: async () => ({ occurrence: {}, created: true }),
    insertAdjustment: async () => {},
  };
  const input = {
    title: 'Updated title',
    description: '',
    frequency: 'daily',
    dueTime: '09:00',
    timezone: 'UTC',
  };

  await saveTask('user', 'task', input, options);
  await saveTask('user', 'task', { ...input, dueTime: '10:00' }, options);

  assert.equal(savedTasks[0].scheduleChangedAt.toISOString(), '2026-01-01T00:00:00.000Z');
  assert.equal(savedTasks[1].scheduleChangedAt.toISOString(), '2026-03-01T00:00:00.000Z');
});

test('saving an edited task schedules the next slot after an early completion', async () => {
  const task = {
    _id: 'task', userId: 'user', frequency: 'daily', dueTime: '15:00', timezone: 'UTC',
    title: 'Before', description: '', archived: false,
    nextDueAt: new Date('2026-12-01T15:00:00Z'),
  };
  const completed = {
    _id: 'completed', taskId: 'task', userId: 'user', status: 'completed',
    dueAt: new Date('2026-11-29T15:00:00Z'),
  };
  const pending = {
    _id: 'pending', taskId: 'task', userId: 'user', status: 'pending',
    dueAt: new Date('2026-11-30T15:00:00Z'),
  };
  const occurrenceLookup = occurrenceDatabase([completed, pending]).collection('occurrences');
  const calls = [];
  const database = {
    collection(name) {
      if (name === 'tasks') return {
        findOne: async () => task,
        replaceOne: async (_filter, replacement) => { calls.push(['saved', replacement]); },
      };
      if (name === 'occurrences') return {
        ...occurrenceLookup,
        updateMany: async () => {},
        find: (filter) => ({ toArray: async () => filter.status === 'missed' ? [] : [pending] }),
        deleteMany: async () => {},
      };
      if (name === 'notifications') return {
        find: () => ({ toArray: async () => [] }),
      };
      throw new Error(`Unexpected collection: ${name}`);
    },
  };
  const session = {};
  const saved = await saveTask('user', 'task', { ...task, title: 'After' }, {
    database,
    transaction: (callback) => callback(session),
    clock: () => new Date('2026-11-29T12:00:00Z'),
    insert: async (_task, dueAt, _adjusted, actualSession) => {
      assert.equal(actualSession, session);
      calls.push(['inserted', dueAt]);
      return { occurrence: {}, created: true };
    },
    insertAdjustment: async () => {},
  });
  assert.equal(saved.title, 'After');
  assert.equal(saved.nextDueAt.toISOString(), '2026-12-01T15:00:00.000Z');
  assert.equal(calls.find(([kind]) => kind === 'inserted')[1].toISOString(), '2026-11-30T15:00:00.000Z');
});

test('editing preserves actionable missed occurrences only when the schedule is unchanged', async () => {
  const now = new Date('2026-11-29T23:00:00Z');
  const task = {
    _id: 'task', userId: 'user', frequency: 'daily', dueTime: '09:00',
    timezone: 'America/New_York', title: 'Before', description: '', archived: false,
    nextDueAt: new Date('2026-12-01T14:00:00Z'),
  };
  for (const changedSchedule of [false, true]) {
    const active = {
      _id: 'active', taskId: 'task', userId: 'user', status: 'missed',
      dueAt: new Date('2026-11-29T14:00:00Z'), timezone: task.timezone,
      snoozedUntil: new Date('2026-11-29T23:30:00Z'), historyDeletedAt: now,
    };
    const expired = {
      _id: 'expired', taskId: 'task', userId: 'user', status: 'missed',
      dueAt: new Date('2026-11-28T14:00:00Z'), timezone: task.timezone,
    };
    const pending = {
      _id: 'pending', taskId: 'task', userId: 'user', status: 'pending',
      dueAt: new Date('2026-11-30T14:00:00Z'),
    };
    const rows = [active, expired, pending];
    const lookup = occurrenceDatabase(rows).collection('occurrences');
    const database = {
      collection(name) {
        if (name === 'tasks') return { findOne: async () => task, replaceOne: async () => {} };
        if (name === 'notifications') return { find: () => ({ toArray: async () => [] }) };
        assert.equal(name, 'occurrences');
        return {
          ...lookup,
          find: (filter) => ({ toArray: async () => (
            filter.status === 'missed' ? [active, expired] : [pending]
          ) }),
          updateMany: async (filter, update) => {
            for (const row of rows) {
              const statusMatches = typeof filter.status === 'string'
                ? row.status === filter.status : filter.status.$in.includes(row.status);
              if (!statusMatches || (filter.dueAt && row.dueAt > filter.dueAt.$lte)
                || filter._id?.$nin?.includes(row._id)
                || (filter._id?.$in && !filter._id.$in.includes(row._id))) continue;
              Object.assign(row, update.$set);
              if (update.$unset?.historyDeletedAt !== undefined) delete row.historyDeletedAt;
            }
          },
          deleteMany: async () => {},
        };
      },
    };
    await saveTask('user', 'task', {
      ...task, title: 'After', dueTime: changedSchedule ? '10:00' : task.dueTime,
    }, {
      database,
      transaction: (callback) => callback({}),
      clock: () => now,
      insert: async () => ({ occurrence: {}, created: true }),
      insertAdjustment: async () => {},
    });
    assert.equal(active.supersededAt, changedSchedule ? now : undefined);
    assert.equal(active.snoozedUntil, null);
    assert.equal(active.historyDeletedAt, undefined);
    assert.equal(expired.supersededAt, now);
  }
});

test('saving an archived task is rejected before changing its schedule', async () => {
  const task = { _id: 'task', userId: 'user', archived: true };
  const database = {
    collection(name) {
      assert.equal(name, 'tasks');
      return {
        findOne: async () => task,
        replaceOne: async () => assert.fail('An archived task must not be changed'),
      };
    },
  };
  await assert.rejects(saveTask('user', 'task', {
    frequency: 'daily', dueTime: '15:00', timezone: 'UTC', title: 'Edited',
  }, {
    database,
    transaction: (callback) => callback({}),
    insert: async () => assert.fail('An archived task must not receive occurrences'),
  }), { statusCode: 409 });
});

test('occurrence actions lock only an active task belonging to the caller', async () => {
  const now = new Date('2026-11-29T12:00:00Z');
  const session = {};
  const task = { _id: 'task', userId: 'user', archived: false };
  const calls = [];
  const database = {
    collection: () => ({
      findOneAndUpdate: async (...args) => {
        calls.push(args);
        return task;
      },
    }),
  };
  assert.equal(await activeTaskForOccurrence(database, { taskId: 'task' }, 'user', now, session), task);
  assert.deepEqual(calls[0], [
    { _id: 'task', userId: 'user', archived: false },
    { $set: { updatedAt: now } },
    { returnDocument: 'after', session },
  ]);
});

test('occurrence actions reject an archived or unavailable task', async () => {
  const database = { collection: () => ({ findOneAndUpdate: async () => null }) };
  await assert.rejects(
    activeTaskForOccurrence(database, { taskId: 'task' }, 'user', new Date(), {}),
    { statusCode: 409 },
  );
});

test('restoring an archived task skips paused slots without recreating missed history', async () => {
  const now = new Date('2026-11-29T12:00:00Z');
  const archivedAt = new Date('2026-11-20T08:00:00Z');
  const task = {
    _id: 'task', userId: 'user', archived: true, archivedAt,
    frequency: 'daily', dueTime: '09:00', timezone: 'UTC',
    nextDueAt: new Date('2026-11-21T09:00:00Z'),
  };
  const calls = [];
  const database = {
    collection(name) {
      return {
        updateMany: async (...args) => calls.push([name, ...args]),
        updateOne: async (...args) => calls.push([name, ...args]),
      };
    },
  };
  let ensured;
  const session = {};
  await restoreArchivedTask(database, task, now, session, async (updated) => { ensured = updated; });
  assert.deepEqual(calls[0][1].dueAt, { $lte: now, $gt: archivedAt });
  assert.equal(calls[0][2].$set.supersededAt, now);
  assert.equal(calls[0][2].$set.status, undefined);
  assert.equal(ensured.nextDueAt.toISOString(), '2026-11-30T09:00:00.000Z');
  assert.equal(ensured.archived, false);
  assert.equal(calls[1][2].$unset.archivedAt, '');
});

test('restoring a one-time task after its date was skipped does not reschedule it', async () => {
  const now = new Date('2026-11-29T12:00:00Z');
  const archivedAt = new Date('2026-11-20T08:00:00Z');
  const task = {
    _id: 'task',
    userId: 'user',
    archived: true,
    archivedAt,
    frequency: 'once',
    dueDate: '2026-11-25',
    dueTime: '09:00',
    timezone: 'UTC',
    nextDueAt: new Date('2026-11-25T09:00:00Z'),
  };
  const calls = [];
  const database = {
    collection(name) {
      return {
        updateMany: async (...args) => calls.push([name, ...args]),
        updateOne: async (...args) => calls.push([name, ...args]),
      };
    },
  };
  let ensured = false;

  await restoreArchivedTask(database, task, now, {}, async () => { ensured = true; });

  assert.equal(calls[1][2].$set.nextDueAt, null);
  assert.equal(ensured, false);
});

test('restoring an expired one-time task after its due time leaves the slot closed', async () => {
  const now = new Date('2026-11-26T12:00:00Z');
  const task = {
    _id: 'task',
    userId: 'user',
    archived: true,
    archivedAt: new Date('2026-11-25T10:00:00Z'),
    frequency: 'once',
    dueDate: '2026-11-25',
    dueTime: '09:00',
    timezone: 'UTC',
    nextDueAt: new Date('2026-11-25T09:00:00Z'),
  };
  const calls = [];
  const database = {
    collection: () => ({
      updateMany: async (...args) => calls.push(args),
      updateOne: async (...args) => calls.push(args),
    }),
  };
  let ensured = false;

  await restoreArchivedTask(database, task, now, {}, async () => { ensured = true; });

  assert.deepEqual(calls[0][0].dueAt, { $lte: now });
  assert.equal(calls[1][1].$set.nextDueAt, null);
  assert.equal(ensured, false);
});

test('restoring a one-time task on its due day preserves a slot due before archival', async () => {
  const now = new Date('2026-11-25T12:00:00Z');
  const dueAt = new Date('2026-11-25T09:00:00Z');
  const archivedAt = new Date('2026-11-25T10:00:00Z');
  const task = {
    _id: 'task',
    userId: 'user',
    archived: true,
    archivedAt,
    frequency: 'once',
    dueDate: '2026-11-25',
    dueTime: '09:00',
    timezone: 'UTC',
    nextDueAt: dueAt,
  };
  const calls = [];
  const database = {
    collection: () => ({
      updateMany: async (...args) => calls.push(args),
      updateOne: async (...args) => calls.push(args),
    }),
  };

  await restoreArchivedTask(database, task, now, {}, async () => {});

  assert.deepEqual(calls[0][0].dueAt, { $lte: now, $gt: archivedAt });
  assert.equal(calls[1][1].$set.nextDueAt, dueAt);
});

test('restoring preserves a later generated schedule and handles legacy archive records', async () => {
  const task = {
    _id: 'task', userId: 'user', archived: true,
    frequency: 'weekly', weeklyDay: 0, dueTime: '15:00', timezone: 'UTC',
    nextDueAt: new Date('2026-12-13T15:00:00Z'),
  };
  const calls = [];
  const database = {
    collection: () => ({
      updateMany: async (...args) => calls.push(args),
      updateOne: async () => {},
    }),
  };
  let restored;
  const now = new Date('2026-11-29T12:00:00Z');
  await restoreArchivedTask(database, task, now, {}, async (updated) => { restored = updated; });
  assert.deepEqual(calls[0][0].dueAt, { $lte: now });
  assert.equal(restored.nextDueAt, task.nextDueAt);
});

test('history occurrence responses include completion and recorded snooze times', () => {
  const completedAt = new Date('2026-11-17T18:30:00.000Z');
  const snoozeHistory = [
    new Date('2026-11-17T17:00:00.000Z'),
    new Date('2026-11-17T17:30:00.000Z'),
  ];

  assert.deepEqual(toApiOccurrence({
    _id: 'occurrence-1',
    taskId: 'task-1',
    taskTitle: 'Stretch',
    dueAt: new Date('2026-11-17T16:00:00.000Z'),
    status: 'completed',
    dateAdjusted: false,
    completedAt,
    snoozeHistory,
  }, 'America/New_York'), {
    id: 'occurrence-1',
    task_id: 'task-1',
    title: 'Stretch',
    timezone: 'America/New_York',
    due_at: new Date('2026-11-17T16:00:00.000Z'),
    status: 'completed',
    date_adjusted: false,
    missed_at: null,
    completed_at: completedAt,
    snooze_history: snoozeHistory,
  });
});

test('history occurrence responses support records created before snooze tracking', () => {
  assert.deepEqual(toApiOccurrence({
    _id: 'occurrence-1',
    taskId: 'task-1',
    taskTitle: 'Stretch',
    dueAt: new Date('2026-11-17T16:00:00.000Z'),
    status: 'missed',
    dateAdjusted: false,
  }, 'America/New_York').snooze_history, []);
});

test('history cursor continues after the last row in the same due-time group', () => {
  const dueAt = new Date('2026-11-17T16:00:00.000Z');

  assert.deepEqual(historyCursorFilter('user-1', dueAt, 'occurrence-2'), {
    userId: 'user-1',
    status: { $in: ['completed', 'missed'] },
    historyDeletedAt: { $exists: false },
    $or: [
      { dueAt: { $lt: dueAt } },
      { dueAt, _id: { $lt: 'occurrence-2' } },
    ],
  });
});

test('history pagination only returns a cursor when an extra row exists', async () => {
  const rows = Array.from({ length: 101 }, (_, index) => ({
    _id: `occurrence-${index}`,
    dueAt: new Date(`2026-11-${String(30 - Math.floor(index / 24)).padStart(2, '0')}T16:00:00.000Z`),
  }));
  let requestedLimit;
  const query = {
    limit(value) {
      requestedLimit = value;
      return this;
    },
    toArray: async () => rows.slice(0, requestedLimit),
  };

  const page = await loadHistoryPage(query, 100, 0);

  assert.equal(requestedLimit, 101);
  assert.equal(page.occurrences.length, 100);
  assert.equal(page.nextOffset, 100);
  assert.deepEqual(page.next_cursor, {
    due_at: rows[99].dueAt,
    id: rows[99]._id,
  });

  const lastPage = await loadHistoryPage({
    limit(value) {
      return {
        toArray: async () => rows.slice(0, value - 1),
      };
    },
  }, 100, 100);
  assert.equal(lastPage.occurrences.length, 100);
  assert.equal(lastPage.nextOffset, null);
  assert.equal(lastPage.next_cursor, null);
});

test('history offset rejects integers outside the safe numeric range', () => {
  assert.deepEqual(parseHistoryPagination({}), { limit: 100, offset: 0 });
  assert.throws(
    () => parseHistoryPagination({ offset: '9007199254740992' }),
    { statusCode: 400 },
  );
});

test('archiving cancels undelivered notifications for the task open occurrences', async () => {
  const calls = [];
  const database = {
    collection(name) {
      if (name === 'occurrences') {
        return {
          find: (filter, options) => {
            calls.push(['occurrences', filter, options]);
            return { toArray: async () => [{ _id: 'occurrence-1' }] };
          },
        };
      }
      if (name === 'notifications') {
        return {
          find: (filter, options) => {
            calls.push(['notifications', filter, options]);
            return { toArray: async () => [{ _id: 'notification-1' }] };
          },
        };
      }
      return {
        updateMany: async (...args) => calls.push(['deliveries', ...args]),
      };
    },
  };
  const session = { id: 'transaction-session' };

  await cancelTaskNotificationDeliveries(database, 'user-1', 'task-1', session);

  assert.deepEqual(calls[0], [
    'occurrences',
    {
      taskId: 'task-1',
      userId: 'user-1',
      status: { $in: ['pending', 'missed'] },
      supersededAt: { $exists: false },
    },
    { projection: { _id: 1 }, session },
  ]);
  assert.equal(calls[1][0], 'notifications');
  assert.equal(calls[2][0], 'deliveries');
  assert.deepEqual(calls[2][1], {
    userId: 'user-1',
    notificationId: { $in: ['notification-1'] },
    status: { $in: ['pending', 'failed', 'waiting_for_configuration', 'sending'] },
    sendStartedAt: { $exists: false },
  });
  assert.equal(calls[2][2].$set.status, 'cancelled');
  assert.deepEqual(calls[2][3], { session });
});

test('superseding an occurrence cancels only deliveries that have not started sending', async () => {
  const calls = [];
  const database = {
    collection(name) {
      if (name === 'notifications') {
        return {
          find: (filter, options) => {
            calls.push(['notifications', filter, options]);
            return { toArray: async () => [{ _id: 'notification-1' }] };
          },
        };
      }
      return {
        updateMany: async (...args) => calls.push(['deliveries', ...args]),
      };
    },
  };

  await cancelOccurrenceNotificationDeliveries(
    database,
    'user-1',
    ['occurrence-1'],
    { id: 'transaction-session' },
  );

  assert.equal(calls[1][0], 'deliveries');
  assert.deepEqual(calls[1][1], {
    userId: 'user-1',
    notificationId: { $in: ['notification-1'] },
    status: { $in: ['pending', 'failed', 'waiting_for_configuration', 'sending'] },
    sendStartedAt: { $exists: false },
  });
  assert.equal(calls[1][2].$set.status, 'cancelled');
  assert.deepEqual(calls[1][3], { session: { id: 'transaction-session' } });
});

test('history reads and clears exclude entries already deleted from history', () => {
  assert.deepEqual(historyClearFilter('user-1'), {
    userId: 'user-1',
    status: { $in: ['completed', 'missed'] },
    historyDeletedAt: { $exists: false },
  });
});

test('deleting history hides active missed occurrences without deleting them', () => {
  assert.deepEqual(historyDeletionPlan([
    { _id: 'active-missed', status: 'missed' },
    { _id: 'past-missed', status: 'missed', supersededAt: new Date() },
    { _id: 'closed-missed', status: 'missed', supersededAt: null },
    { _id: 'completed', status: 'completed' },
  ]), {
    retainedOccurrenceIds: ['active-missed'],
    deletedOccurrenceIds: ['past-missed', 'closed-missed', 'completed'],
  });
});

test('snoozing a history-deleted occurrence restores its history and records the snooze', () => {
  const snoozedAt = new Date('2026-11-17T17:00:00.000Z');
  const update = buildSnoozeUpdate(snoozedAt);

  assert.equal(update[0].$set.historyDeletedAt, '$$REMOVE');
  const [step, ahead, expiry] = update[0].$set.snoozedUntil.$min;
  assert.equal(step.$add[1], 30 * 60_000, 'a plain snooze still adds 30 minutes');
  assert.deepEqual(ahead, { $add: ['$$NOW', 24 * 60 * 60_000] });
  assert.equal(expiry, '$missedExpiresAt');
  assert.deepEqual(update[0].$set.snoozeHistory, {
    $slice: [
      { $concatArrays: [{ $ifNull: ['$snoozeHistory', []] }, [snoozedAt]] },
      -50,
    ],
  });
});

test('completing a history-deleted occurrence restores its history', () => {
  const completedAt = new Date('2026-11-17T17:00:00.000Z');

  assert.deepEqual(buildCompletionUpdate(completedAt), {
    $set: {
      status: 'completed',
      completedAt,
      snoozedUntil: null,
    },
    $unset: { historyDeletedAt: '' },
  });
});

test('history restore and supersede updates clear the deletion marker', () => {
  const supersededAt = new Date('2026-11-17T17:00:00.000Z');
  const update = buildSupersedeOccurrenceUpdate(supersededAt);

  assert.deepEqual(update, {
    $set: {
      snoozedUntil: null,
      supersededAt,
      activeSlot: update.$set.activeSlot,
    },
    $unset: { historyDeletedAt: '' },
  });
  assert.match(update.$set.activeSlot, /^[0-9a-f-]{36}$/);
  assert.deepEqual(buildHistoryRestoreUpdate(), {
    $unset: { historyDeletedAt: '' },
  });
});

test('missed occurrences are actionable only until expiry', () => {
  const dueAt = new Date('2026-11-12T16:59:00.000Z');
  const timezone = 'America/New_York';

  assert.equal(
    occurrenceCanBeActedOn(
      { status: 'missed', dueAt, missedExpiresAt: new Date('2026-11-13T05:00:00.000Z') },
      timezone,
      new Date('2026-11-13T04:59:59.000Z'),
    ),
    true,
  );
  assert.equal(
    occurrenceCanBeActedOn(
      { status: 'missed', dueAt, missedExpiresAt: new Date('2026-11-13T05:00:00.000Z') },
      timezone,
      new Date('2026-11-13T05:00:00.000Z'),
    ),
    false,
  );
});

test('pending occurrences are not actionable after their scheduled local due day', () => {
  const dueAt = new Date('2026-11-12T16:59:00.000Z');
  const timezone = 'America/New_York';

  assert.equal(
    occurrenceCanBeActedOn(
      { status: 'pending', dueAt },
      timezone,
      new Date('2026-11-13T04:59:59.000Z'),
    ),
    true,
  );
  assert.equal(
    occurrenceCanBeActedOn(
      { status: 'pending', dueAt },
      timezone,
      new Date('2026-11-13T05:00:00.000Z'),
    ),
    false,
  );
});

test('stale missed expiry timestamps do not override the scheduled local-day boundary', () => {
  const dueAt = new Date('2026-11-12T16:59:00.000Z');
  const timezone = 'America/New_York';

  assert.equal(
    occurrenceCanBeActedOn({
      status: 'missed',
      dueAt,
      missedExpiresAt: new Date('2026-11-13T00:00:00.000Z'),
    }, timezone, new Date('2026-11-13T03:44:00.000Z')),
    true,
  );
  assert.equal(
    occurrenceCanBeActedOn({
      status: 'missed',
      dueAt,
      missedExpiresAt: new Date('2026-11-13T08:00:00.000Z'),
    }, timezone, new Date('2026-11-13T05:00:00.000Z')),
    false,
  );
});

test('future occurrences cannot be acted on', () => {
  assert.equal(
    occurrenceCanBeActedOn(
      { status: 'pending', dueAt: new Date('2026-11-18T16:00:00.000Z') },
      'America/New_York',
      new Date('2026-11-17T16:00:00.000Z'),
    ),
    false,
  );
});

test('agenda includes upcoming slots and actionable same-day occurrences for active owned tasks', async () => {
  const now = new Date('2026-11-30T17:00:00.000Z');
  const end = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  const task = {
    _id: 'task-1',
    title: 'Water the plants',
    timezone: 'America/New_York',
  };
  const rows = [
    {
      _id: 'actionable-today',
      taskId: task._id,
      userId: 'user-1',
      taskTitle: 'Water the plants',
      dueAt: new Date('2026-11-30T16:00:00.000Z'),
      status: 'missed',
      missedAt: new Date('2026-11-30T16:01:00.000Z'),
      snoozedUntil: new Date('2026-11-30T17:30:00.000Z'),
    },
    {
      _id: 'upcoming',
      taskId: task._id,
      userId: 'user-1',
      taskTitle: 'Old plant name',
      dueAt: new Date('2026-12-02T16:00:00.000Z'),
      status: 'pending',
    },
    {
      _id: 'expired',
      taskId: task._id,
      userId: 'user-1',
      dueAt: new Date('2026-11-29T16:00:00.000Z'),
      status: 'missed',
    },
  ];
  let taskFilter;
  let occurrenceFilter;
  let occurrenceSort;
  const database = {
    collection(name) {
      if (name === 'tasks') {
        return {
          find(filter, options) {
            taskFilter = filter;
            // The notes shown in the Agenda must be part of what is loaded.
            assert.equal(options.projection.description, 1);
            return { toArray: async () => [task] };
          },
        };
      }
      assert.equal(name, 'occurrences');
      return {
        find(filter) {
          occurrenceFilter = filter;
          return {
            sort(sort) {
              occurrenceSort = sort;
              return this;
            },
            toArray: async () => rows,
          };
        },
      };
    },
  };

  const result = await loadAgendaOccurrences(database, 'user-1', now);

  assert.deepEqual(taskFilter, { userId: 'user-1', archived: false });
  assert.deepEqual(occurrenceFilter, {
    userId: 'user-1',
    taskId: { $in: ['task-1'] },
    status: { $in: ['pending', 'missed'] },
    supersededAt: { $exists: false },
    dueAt: { $lt: end },
  });
  assert.deepEqual(occurrenceSort, { dueAt: 1, _id: 1 });
  assert.deepEqual(result.map((occurrence) => occurrence.id), ['actionable-today', 'upcoming']);
  assert.equal(result[0].snoozed_until, rows[0].snoozedUntil);
  assert.equal(result[0].timezone, task.timezone);
  assert.equal(result[0].task_id, task._id);
  assert.equal(result[1].title, task.title);
});

test('creating a task is refused once the per-user task limit is reached', async () => {
  const database = {
    collection: () => ({
      updateOne: async () => {},
      countDocuments: async () => 500,
      insertOne: async () => assert.fail('must not insert'),
    }),
  };
  await assert.rejects(saveTask('user', null, {
    title: 'One too many',
    description: '',
    frequency: 'once',
    dueDate: '2026-11-30',
    dueTime: '09:00',
    timezone: 'America/New_York',
  }, { database, transaction: (callback) => callback({}) }), (error) => error.statusCode === 409
    && /up to 500 tasks/.test(error.message));
});

// A mock database for completeOccurrence/snoozeOccurrence. Records the filter the
// occurrence update used and any task-level update.
function occurrenceActionDatabase(occurrence, task, { updateResult } = {}) {
  const calls = { occurrenceFilter: null, occurrenceUpdate: null, taskUpdate: null, taskLookups: 0 };
  const database = {
    collection(name) {
      if (name === 'occurrences') {
        return {
          findOne: async () => occurrence,
          findOneAndUpdate: async (filter, update) => {
            calls.occurrenceFilter = filter;
            calls.occurrenceUpdate = update;
            return updateResult === undefined ? { ...occurrence, status: 'completed' } : updateResult;
          },
        };
      }
      if (name === 'tasks') {
        return {
          findOneAndUpdate: async () => {
            calls.taskLookups += 1;
            return task;
          },
          updateOne: async (filter, update) => {
            calls.taskUpdate = [filter, update];
          },
        };
      }
      return assert.fail(`Unexpected collection: ${name}`);
    },
  };
  return { database, calls };
}

const actionDueAt = new Date('2026-11-12T16:59:00.000Z'); // 11:59 in New York
function actionOccurrence(overrides = {}) {
  return {
    _id: 'occ',
    taskId: 'task',
    userId: 'user',
    timezone: 'America/New_York',
    dueAt: actionDueAt,
    status: 'pending',
    ...overrides,
  };
}
const runInline = (work) => work({});

test('completing a missed occurrence pins missedExpiresAt and marks a one-time task completed', async () => {
  const missedExpiresAt = new Date('2026-11-13T05:00:00.000Z');
  const now = new Date('2026-11-13T03:00:00.000Z');
  const { database, calls } = occurrenceActionDatabase(
    actionOccurrence({ status: 'missed', missedExpiresAt }),
    { _id: 'task', frequency: 'once' },
  );
  await completeOccurrence('user', 'occ', { database, transaction: runInline, now });
  assert.deepEqual(calls.occurrenceFilter, {
    _id: 'occ',
    userId: 'user',
    status: { $in: ['pending', 'missed'] },
    supersededAt: { $exists: false },
    missedExpiresAt,
  });
  assert.deepEqual(calls.taskUpdate, [
    { _id: 'task', userId: 'user' },
    { $set: { nextDueAt: null, oneTimeCompletedAt: now, updatedAt: now } },
  ]);

  const legacy = occurrenceActionDatabase(
    actionOccurrence({ status: 'missed' }),
    { _id: 'task', frequency: 'once' },
  );
  await completeOccurrence('user', 'occ', { database: legacy.database, transaction: runInline, now });
  assert.deepEqual(legacy.calls.occurrenceFilter.missedExpiresAt, { $exists: false });

  const pending = occurrenceActionDatabase(actionOccurrence(), { _id: 'task', frequency: 'once' });
  await completeOccurrence('user', 'occ', { database: pending.database, transaction: runInline, now });
  assert.equal(Object.hasOwn(pending.calls.occurrenceFilter, 'missedExpiresAt'), false);
});

test('completing a repeating task schedules its next occurrence instead of a completion marker', async () => {
  const now = new Date('2026-11-12T18:00:00.000Z');
  const task = { _id: 'task', frequency: 'daily' };
  const { database, calls } = occurrenceActionDatabase(actionOccurrence(), task);
  const ensured = [];
  await completeOccurrence('user', 'occ', {
    database,
    transaction: runInline,
    now,
    ensureNext: async (nextTask, _session, options) => ensured.push([nextTask, options.database]),
  });
  assert.deepEqual(ensured, [[task, database]]);
  assert.equal(calls.taskUpdate, null);
});

test('complete refuses before the due day, after expiry, and when the update loses the race', async () => {
  const task = { _id: 'task', frequency: 'once' };
  const early = occurrenceActionDatabase(actionOccurrence(), task);
  await assert.rejects(
    completeOccurrence('user', 'occ', {
      database: early.database, transaction: runInline, now: new Date('2026-11-11T20:00:00.000Z'),
    }),
    { statusCode: 409, message: 'Task occurrence cannot be completed before its due day' },
  );
  assert.equal(early.calls.occurrenceFilter, null);

  const expired = occurrenceActionDatabase(actionOccurrence({ status: 'missed' }), task);
  await assert.rejects(
    completeOccurrence('user', 'occ', {
      database: expired.database, transaction: runInline, now: new Date('2026-11-13T05:00:00.000Z'),
    }),
    { statusCode: 409, message: 'This missed task is no longer actionable' },
  );

  const lostRace = occurrenceActionDatabase(actionOccurrence(), task, { updateResult: null });
  await assert.rejects(
    completeOccurrence('user', 'occ', {
      database: lostRace.database, transaction: runInline, now: new Date('2026-11-12T18:00:00.000Z'),
    }),
    { statusCode: 404 },
  );
  assert.equal(lostRace.calls.taskUpdate, null);

  // Earlier on the due day, before the due time, completion is allowed.
  const sameDay = occurrenceActionDatabase(actionOccurrence(), task);
  const result = await completeOccurrence('user', 'occ', {
    database: sameDay.database, transaction: runInline, now: new Date('2026-11-12T14:00:00.000Z'),
  });
  assert.equal(result.timezone, 'America/New_York');
});

test('snooze refuses a not-yet-due pending occurrence before locking the task', async () => {
  const task = { _id: 'task', frequency: 'daily' };
  const early = occurrenceActionDatabase(actionOccurrence(), task);
  await assert.rejects(
    snoozeOccurrence('user', 'occ', {
      database: early.database, transaction: runInline, now: new Date('2026-11-12T16:00:00.000Z'),
    }),
    { statusCode: 409, message: 'Task occurrence cannot be snoozed before it is due' },
  );
  assert.equal(early.calls.taskLookups, 0);

  const expired = occurrenceActionDatabase(actionOccurrence({ status: 'missed' }), task);
  await assert.rejects(
    snoozeOccurrence('user', 'occ', {
      database: expired.database, transaction: runInline, now: new Date('2026-11-13T05:30:00.000Z'),
    }),
    { statusCode: 409, message: 'This missed task is no longer actionable' },
  );

  const missedExpiresAt = new Date('2026-11-13T05:00:00.000Z');
  const inTime = occurrenceActionDatabase(
    actionOccurrence({ status: 'missed', missedExpiresAt }),
    task,
    { updateResult: { snoozedUntil: new Date('2026-11-12T19:30:00.000Z') } },
  );
  await snoozeOccurrence('user', 'occ', {
    database: inTime.database, transaction: runInline, now: new Date('2026-11-12T19:00:00.000Z'),
  });
  assert.deepEqual(inTime.calls.occurrenceFilter.missedExpiresAt, missedExpiresAt);

  const lostRace = occurrenceActionDatabase(actionOccurrence(), task, { updateResult: null });
  await assert.rejects(
    snoozeOccurrence('user', 'occ', {
      database: lostRace.database, transaction: runInline, now: new Date('2026-11-12T19:00:00.000Z'),
    }),
    { statusCode: 404 },
  );
});

// Evaluates the snoozedUntil expression the way MongoDB would for one stored occurrence.
function evaluateSnoozedUntil(update, stored, now) {
  const value = (expression) => {
    if (expression === '$$NOW') return now;
    if (typeof expression === 'string' && expression.startsWith('$')) return stored[expression.slice(1)];
    if (expression instanceof Date || typeof expression === 'number') return expression;
    if ('$literal' in expression) return expression.$literal;
    if ('$ifNull' in expression) return value(expression.$ifNull[0]) ?? value(expression.$ifNull[1]);
    if ('$add' in expression) return new Date(expression.$add.reduce((sum, item) => sum + Number(value(item)), 0));
    const items = (expression.$min ?? expression.$max).map(value).filter((item) => item != null);
    const pick = expression.$min ? Math.min : Math.max;
    return new Date(pick(...items.map(Number)));
  };
  return value(update[0].$set.snoozedUntil);
}

test('snoozing a pending occurrence late on its due day stops at the end of that day', async () => {
  const task = { _id: 'task', frequency: 'daily', timezone: 'America/New_York' };
  const now = new Date('2026-11-13T04:50:00.000Z'); // 23:50 in New York on the due day
  const dayEnd = new Date('2026-11-13T05:00:00.000Z');
  const pending = occurrenceActionDatabase(actionOccurrence(), task, { updateResult: { snoozedUntil: dayEnd } });
  await snoozeOccurrence('user', 'occ', { database: pending.database, transaction: runInline, now });

  const update = pending.calls.occurrenceUpdate;
  assert.deepEqual(update[0].$set.snoozedUntil.$min.at(-1), { $literal: dayEnd });
  assert.deepEqual(evaluateSnoozedUntil(update, actionOccurrence(), now), dayEnd);

  // Earlier in the day the 30-minute step still stacks on an existing snooze.
  const earlier = new Date('2026-11-12T20:00:00.000Z');
  const stacked = occurrenceActionDatabase(actionOccurrence(), task, { updateResult: {} });
  await snoozeOccurrence('user', 'occ', { database: stacked.database, transaction: runInline, now: earlier });
  assert.deepEqual(
    evaluateSnoozedUntil(
      stacked.calls.occurrenceUpdate,
      actionOccurrence({ snoozedUntil: new Date('2026-11-12T20:30:00.000Z') }),
      earlier,
    ),
    new Date('2026-11-12T21:00:00.000Z'),
  );

  // The 24-hour cap still applies, and a stored missedExpiresAt still caps a missed occurrence.
  const capped = buildSnoozeUpdate(earlier, new Date('2026-11-20T05:00:00.000Z'));
  assert.deepEqual(
    evaluateSnoozedUntil(capped, { snoozedUntil: new Date('2026-11-13T19:50:00.000Z') }, earlier),
    new Date('2026-11-13T20:00:00.000Z'),
  );
  assert.deepEqual(
    evaluateSnoozedUntil(capped, { missedExpiresAt: dayEnd, snoozedUntil: new Date('2026-11-13T04:45:00.000Z') }, earlier),
    dayEnd,
  );
});

test('history page size rejects out-of-range or non-integer limits', () => {
  for (const query of [{ limit: '0' }, { limit: '201' }, { limit: '1.5' }, { limit: 'abc' }, { offset: '-1' }]) {
    assert.throws(() => parseHistoryPagination(query), { statusCode: 400 }, JSON.stringify(query));
  }
  assert.deepEqual(parseHistoryPagination({ limit: '200' }), { limit: 200, offset: 0 });
});

test('agenda occurrences use their own timezone and fall back to the task timezone', async () => {
  const { toApiAgendaOccurrence } = await import('../src/tasks.js');
  const dueAt = new Date('2026-05-10T09:00:00.000Z');
  const task = { title: 'Water plants', description: 'Use the blue can', timezone: 'Europe/Paris' };
  const base = { _id: 'o1', taskId: 't1', dueAt, status: 'pending' };

  assert.deepEqual(toApiAgendaOccurrence({ ...base, timezone: 'UTC' }, task), {
    id: 'o1',
    task_id: 't1',
    title: 'Water plants',
    description: 'Use the blue can',
    timezone: 'UTC',
    due_at: dueAt,
    status: 'pending',
    date_adjusted: false,
    missed_at: null,
    snoozed_until: null,
  });
  assert.equal(toApiAgendaOccurrence(base, task).timezone, 'Europe/Paris');
});

test('history offsets above 10000 are rejected', () => {
  assert.deepEqual(parseHistoryPagination({ offset: '10000' }), { limit: 100, offset: 10000 });
  assert.throws(
    () => parseHistoryPagination({ offset: '10001' }),
    (error) => error.statusCode === 400 && error.message === 'History offset is too large',
  );
});

function batchDatabase(state) {
  const taken = (ids) => state.rows.splice(0, state.rows.length, ...state.rows.filter((row) => !ids.includes(row._id)));
  return {
    collection: (name) => ({
      find: (filter, options) => ({
        toArray: async () => {
          if (name === 'tasks') return [];
          if (name === 'notifications') return [];
          return state.rows.slice(0, options.limit);
        },
      }),
      findOne: async () => state.task,
      updateOne: async (filter, update) => { Object.assign(state.task, update.$set); },
      updateMany: async (filter) => { state.retained.push(...filter._id.$in); state.rows = state.rows.filter((row) => !filter._id.$in.includes(row._id)); },
      deleteMany: async (filter) => { if (name === 'occurrences') { state.deleted.push(filter._id.$in.length); taken(filter._id.$in); } },
      deleteOne: async () => { state.taskDeleted = true; },
    }),
  };
}

test('clearing history handles at most one batch of rows per transaction', async () => {
  const state = {
    rows: Array.from({ length: 5 }, (_, i) => ({ _id: `o${i}`, status: 'completed' })),
    deleted: [], retained: [],
  };
  const database = batchDatabase(state);
  const counts = [];
  let handled;
  do {
    handled = await clearHistoryBatch(database, 'u1', {}, 2);
    counts.push(handled);
  } while (handled === 2);
  assert.deepEqual(counts, [2, 2, 1]);
  assert.deepEqual(state.deleted, [2, 2, 1]);
  assert.equal(state.rows.length, 0);
});

test('permanent delete removes occurrences in batches and the task last', async () => {
  const state = {
    rows: Array.from({ length: 3 }, (_, i) => ({ _id: `o${i}` })),
    deleted: [], retained: [], task: { _id: 't1', userId: 'u1', archived: true },
  };
  const database = batchDatabase(state);
  const results = [];
  for (let i = 0; i < 3; i += 1) results.push(await deleteArchivedTaskBatch(database, 'u1', 't1', {}, 2));
  assert.deepEqual(results, [false, false, true]);
  assert.deepEqual(state.deleted, [2, 1]);
  assert.equal(state.taskDeleted, true);
  assert.ok(state.task.deletingAt instanceof Date);
  state.task = { _id: 't1', userId: 'u1', archived: false };
  await assert.rejects(deleteArchivedTaskBatch(database, 'u1', 't1', {}, 2), /Archive this task/);
});

test('a retried permanent delete of a task already marked deleting continues without re-marking', async () => {
  const deletingAt = new Date('2026-01-01T00:00:00Z');
  const state = {
    rows: [{ _id: 'o0' }], deleted: [], retained: [],
    task: { _id: 't1', userId: 'u1', archived: true, deletingAt },
  };
  const database = batchDatabase(state);
  assert.equal(await deleteArchivedTaskBatch(database, 'u1', 't1', {}, 2), false);
  assert.equal(await deleteArchivedTaskBatch(database, 'u1', 't1', {}, 2), true);
  assert.equal(state.task.deletingAt, deletingAt);
});

test('editing a task that is being deleted permanently is rejected', async () => {
  const database = { collection: () => ({ findOne: async () => ({ _id: 't1', userId: 'u1', archived: true, deletingAt: new Date() }) }) };
  await assert.rejects(
    saveTask('u1', 't1', { frequency: 'daily', dueTime: '09:00', timezone: 'UTC', title: 'x' }, {
      database, transaction: (callback) => callback({}),
    }),
    (error) => error instanceof HttpError && error.statusCode === 409 && /being deleted/.test(error.message),
  );
});

test('one-time tasks cannot be scheduled in the past beyond a one-minute grace', () => {
  const once = (dueTime) => ({
    frequency: 'once', dueDate: '2026-11-29', dueTime, timezone: 'UTC',
  });
  const now = new Date('2026-11-29T12:00:30.000Z');
  assert.doesNotThrow(() => assertOneTimeNotInPast(once('12:00'), now));
  assert.doesNotThrow(() => assertOneTimeNotInPast(once('18:00'), now));
  assert.throws(
    () => assertOneTimeNotInPast(once('11:58'), now),
    (error) => error.statusCode === 400 && error.message === 'Choose a time in the future.',
  );
  assert.doesNotThrow(() => assertOneTimeNotInPast({ ...once('11:00'), frequency: 'daily' }, now));
});

test('creating a one-time task in the past is rejected before anything is written', async () => {
  const database = {
    collection: () => ({
      updateOne: async () => {},
      countDocuments: async () => 0,
      insertOne: async () => assert.fail('must not insert'),
    }),
  };
  await assert.rejects(saveTask('user', null, {
    title: 'Late', description: '', frequency: 'once', dueDate: '2026-11-29', dueTime: '09:00', timezone: 'UTC',
  }, {
    database,
    transaction: (callback) => callback({}),
    clock: () => new Date('2026-11-29T12:00:00.000Z'),
  }), (error) => error.statusCode === 400 && /future/.test(error.message));
});

test('snoozing a task already snoozed to the end of its due day is refused and records nothing', async () => {
  const task = { _id: 'task', frequency: 'daily', timezone: 'America/New_York' };
  const now = new Date('2026-11-13T04:50:00.000Z'); // 23:50 in New York on the due day
  const dayEnd = new Date('2026-11-13T05:00:00.000Z');
  const atLimit = occurrenceActionDatabase(actionOccurrence({ snoozedUntil: dayEnd }), task);
  await assert.rejects(
    snoozeOccurrence('user', 'occ', { database: atLimit.database, transaction: runInline, now }),
    { statusCode: 409, message: 'This task is already snoozed until the end of its due day' },
  );
  assert.equal(atLimit.calls.occurrenceUpdate, null);

  const belowLimit = occurrenceActionDatabase(
    actionOccurrence({ snoozedUntil: new Date('2026-11-13T04:55:00.000Z') }), task, { updateResult: {} },
  );
  await snoozeOccurrence('user', 'occ', { database: belowLimit.database, transaction: runInline, now });
  assert.ok(belowLimit.calls.occurrenceUpdate);
});

test('history can be narrowed to completed or missed entries only', () => {
  assert.deepEqual(historyStatusFilter(undefined), {});
  assert.deepEqual(historyStatusFilter('completed'), { status: 'completed' });
  assert.deepEqual(historyStatusFilter('missed'), { status: 'missed' });
  for (const status of ['pending', '', ['missed'], { $ne: 'missed' }]) {
    assert.throws(() => historyStatusFilter(status), { statusCode: 400 });
  }
});
