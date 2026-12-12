// Local-timezone calendar date helpers shared by the calendar data hook.
export function localCalendarDate(year, monthIndex, day) {
  const date = new Date(0);
  date.setFullYear(year, monthIndex, day);
  date.setHours(0, 0, 0, 0);
  return date;
}

export function currentCalendarMonth() {
  const now = new Date();
  return localCalendarDate(now.getFullYear(), now.getMonth(), 1);
}

export function calendarDaysForMonth(month) {
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const firstDay = localCalendarDate(year, monthIndex, 1).getDay();
  const daysInMonth = localCalendarDate(year, monthIndex + 1, 0).getDate();
  const dayCount = Math.ceil((firstDay + daysInMonth) / 7) * 7;

  return Array.from(
    { length: dayCount },
    (_value, index) => localCalendarDate(year, monthIndex, index - firstDay + 1),
  );
}

export function calendarRangeForGrid(grid) {
  const first = grid[0];
  const last = grid.at(-1);
  return {
    startAt: localCalendarDate(first.getFullYear(), first.getMonth(), first.getDate()),
    endAt: localCalendarDate(last.getFullYear(), last.getMonth(), last.getDate() + 1),
  };
}
