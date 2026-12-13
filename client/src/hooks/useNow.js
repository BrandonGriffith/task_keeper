import { useEffect, useState } from 'react';

// Milliseconds until the next whole local minute (plus a small cushion so the timer never
// fires just before the boundary). Local midnight is also a minute boundary, so a clock
// ticking on this schedule updates date-based text as soon as the day changes.
export function msUntilNextTick(now = new Date(), cushionMs = 50) {
  const intoMinute = now.getSeconds() * 1000 + now.getMilliseconds();
  return 60_000 - intoMinute + cushionMs;
}

// A Date that refreshes on the minute while the page is visible, and immediately when a
// hidden page becomes visible again, so time-based labels do not go stale.
export function useNow() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let timer = null;
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        setNow(new Date());
        schedule();
      }, msUntilNextTick(new Date()));
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        window.clearTimeout(timer);
        timer = null;
      } else {
        setNow(new Date());
        schedule();
      }
    };
    if (document.visibilityState !== 'hidden') schedule();
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);
  return now;
}
