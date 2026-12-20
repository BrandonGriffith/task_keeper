import assert from 'node:assert/strict';
import test from 'node:test';
import { appUrl } from '../src/config.js';
import { reminderEmailText } from '../src/delivery.js';
import { staleOccurrenceMessage } from '../src/tasks.js';

test('reminder emails end with a link to the app and how to stop them', () => {
  const text = reminderEmailText('Water the plants is due now.', 'https://tasks.example.com/');
  assert.equal(
    text,
    'Water the plants is due now.\n\n--\nOpen task_keeper: https://tasks.example.com/\n'
      + 'To stop reminder emails, turn off Email under Reminders at the top of the Notifications page.',
  );
});

test('without an app address the email footer only explains how to stop emails', () => {
  const text = reminderEmailText('Water the plants is due now.', null);
  assert.doesNotMatch(text, /Open task_keeper/);
  assert.match(text, /turn off Email under Reminders/);
});

test('APP_URL accepts only http and https addresses', () => {
  assert.equal(appUrl({ APP_URL: ' https://tasks.example.com ' }), 'https://tasks.example.com/');
  assert.equal(appUrl({ APP_URL: 'http://192.168.1.5:5173' }), 'http://192.168.1.5:5173/');
  assert.equal(appUrl({ APP_URL: 'javascript:alert(1)' }), null);
  assert.equal(appUrl({ APP_URL: 'not a url' }), null);
  assert.equal(appUrl({}), null);
});

test('a stale Complete or Snooze gets a plain-language message', () => {
  assert.equal(staleOccurrenceMessage, 'This task was already completed or has moved on');
});
