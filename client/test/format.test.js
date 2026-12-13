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

test('calendarDaysForMonth pads to whole weeks starting on Sunday', async () => {
  const { calendarDaysForMonth, localDateString } = await import('../src/lib/format.js');
  // February 2026 starts on a Sunday and has 28 days: exactly four weeks.
  const feb = calendarDaysForMonth(new Date(2026, 1, 1));
  assert.equal(feb.length, 28);
  assert.equal(localDateString(feb[0]), '2026-02-01');
  // March 2026 starts on a Sunday with 31 days: five weeks.
  assert.equal(calendarDaysForMonth(new Date(2026, 2, 1)).length, 35);
  // August 2026 starts on a Saturday, so the grid begins in July and spans six weeks.
  const aug = calendarDaysForMonth(new Date(2026, 7, 1));
  assert.equal(aug.length, 42);
  assert.equal(localDateString(aug[0]), '2026-07-26');
  assert.equal(aug.length % 7, 0);
});
