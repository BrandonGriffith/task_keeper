export function createSessionGuard(activeUserId, sessionGeneration) {
  const userId = activeUserId.current;
  if (!userId) return null;

  const generation = sessionGeneration.current;
  return () => (
    activeUserId.current === userId
    && sessionGeneration.current === generation
  );
}
