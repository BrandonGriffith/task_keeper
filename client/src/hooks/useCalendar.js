import { useCallback, useMemo, useRef, useState } from 'react';
import {
  calendarDaysForMonth,
  calendarRangeForGrid,
  currentCalendarMonth,
} from '../calendarDates.js';

export function useCalendar({ api, activeUserId }) {
  const [calendarMonth, setCalendarMonth] = useState(() => currentCalendarMonth());
  const [calendarSelectedDate, setCalendarSelectedDate] = useState(null);
  const [calendarOccurrences, setCalendarOccurrences] = useState([]);
  const [calendarLoaded, setCalendarLoaded] = useState(false);
  const calendarGeneration = useRef(0);
  const calendarGrid = useMemo(() => calendarDaysForMonth(calendarMonth), [calendarMonth]);
  const calendarRange = useMemo(() => calendarRangeForGrid(calendarGrid), [calendarGrid]);

  const refreshCalendar = useCallback(async () => {
    const requestUserId = activeUserId.current;
    if (!requestUserId) return;
    const requestGeneration = ++calendarGeneration.current;
    const query = new URLSearchParams({
      start_at: calendarRange.startAt.toISOString(),
      end_at: calendarRange.endAt.toISOString(),
    });
    const result = await api(`/tasks/calendar?${query}`);
    if (activeUserId.current === requestUserId && calendarGeneration.current === requestGeneration) {
      setCalendarOccurrences(result.occurrences);
      setCalendarLoaded(true);
    }
  }, [api, activeUserId, calendarRange]);

  function resetForActivation() {
    calendarGeneration.current += 1;
    setCalendarOccurrences([]);
    setCalendarLoaded(false);
  }

  return {
    calendarMonth,
    setCalendarMonth,
    calendarSelectedDate,
    setCalendarSelectedDate,
    calendarOccurrences,
    calendarLoaded,
    setCalendarLoaded,
    refreshCalendar,
    resetForActivation,
  };
}
