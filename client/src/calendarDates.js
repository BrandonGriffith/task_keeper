// Local-timezone calendar date helpers shared by the calendar data hook.
import { calendarDaysForMonth, localCalendarDate } from './lib/format.js';

export { calendarDaysForMonth, localCalendarDate };

export function currentCalendarMonth() {
  const now = new Date();
  return localCalendarDate(now.getFullYear(), now.getMonth(), 1);
}

export function calendarRangeForGrid(grid) {
  const first = grid[0];
  const last = grid.at(-1);
  return {
    startAt: localCalendarDate(first.getFullYear(), first.getMonth(), first.getDate()),
    endAt: localCalendarDate(last.getFullYear(), last.getMonth(), last.getDate() + 1),
  };
}
