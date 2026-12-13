// Cheap deep-equality for API payloads (plain JSON from the server, stable key order).
// Used so a poll that returns unchanged data does not trigger a re-render.
export function sameData(current, next) {
  if (current === next) return true;
  try {
    return JSON.stringify(current) === JSON.stringify(next);
  } catch {
    return false;
  }
}

// For React state setters: keep the existing reference when nothing changed.
export function keepIfSame(next) {
  return (current) => (sameData(current, next) ? current : next);
}
