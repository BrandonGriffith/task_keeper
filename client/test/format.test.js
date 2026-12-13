import assert from 'node:assert/strict';
import test from 'node:test';
import { frequencyLabel } from '../src/lib/format.js';

test('yearly schedules are labelled with the month name, not an ambiguous m/d', () => {
  assert.equal(
    frequencyLabel({ frequency: 'yearly', yearly_month: 3, yearly_day: 5 }),
    'Yearly · March 5',
  );
  assert.equal(
    frequencyLabel({ frequency: 'yearly', yearly_month: 12, yearly_day: 31 }),
    'Yearly · December 31',
  );
});

test('other frequency labels are unchanged', () => {
  assert.equal(frequencyLabel({ frequency: 'daily' }), 'Daily');
  assert.equal(frequencyLabel({ frequency: 'once' }), 'One time');
  assert.equal(frequencyLabel({ frequency: 'weekly', weekly_day: 1 }), 'Weekly · Monday');
  assert.equal(frequencyLabel({ frequency: 'monthly', monthly_day: 31 }), 'Monthly · day 31');
});
