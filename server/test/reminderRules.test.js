import assert from 'node:assert/strict';
import test from 'node:test';
import {
  missedOccurrenceReminderEligible,
  notificationPreferences,
  taskSchedule,
} from '../src/reminderRules.js';

test('notification preferences default email off and respect explicit choices', () => {
  const allOn = { inAppEnabled: true, systemEnabled: true, emailEnabled: false };
  assert.deepEqual(notificationPreferences(undefined), allOn);
  assert.deepEqual(notificationPreferences({}), allOn);
  assert.deepEqual(
    notificationPreferences({ notificationPreferences: { systemEnabled: false } }),
    { ...allOn, systemEnabled: false },
  );
  assert.equal(notificationPreferences({ notificationPreferences: { emailEnabled: true } }).emailEnabled, true);
});

test('taskSchedule copies only schedule fields', () => {
  const schedule = taskSchedule({
    _id: 'task', userId: 'user', title: 'Hidden', frequency: 'weekly', dueTime: '09:00',
    timezone: 'UTC', weeklyDay: 2,
  });
  assert.deepEqual(Object.keys(schedule).sort(), [
    'dueDate', 'dueTime', 'frequency', 'monthlyDay', 'timezone', 'weeklyDay', 'yearlyDay', 'yearlyMonth',
  ]);
  assert.equal(schedule.weeklyDay, 2);
});

test('missed reminders are eligible until the end of the local due day', () => {
  const task = { frequency: 'daily', dueTime: '09:00', timezone: 'UTC' };
  const occurrence = { dueAt: new Date('2026-05-10T09:00:00.000Z') };
  assert.equal(missedOccurrenceReminderEligible(occurrence, task, new Date('2026-05-10T23:59:59.000Z')), true);
  assert.equal(missedOccurrenceReminderEligible(occurrence, task, new Date('2026-05-11T00:00:00.000Z')), false);
  assert.equal(missedOccurrenceReminderEligible(occurrence, null), false);
});
