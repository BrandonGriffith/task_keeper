export const defaultCleanupStepTimeoutMs = 30_000;

export function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function runCleanupSteps(steps, onError, {
  stepTimeoutMs = defaultCleanupStepTimeoutMs,
} = {}) {
  let succeeded = true;

  for (const { name, run, timeoutMs } of steps) {
    try {
      // A hung step must not prevent later resources from closing.
      await withTimeout(Promise.resolve().then(run), timeoutMs ?? stepTimeoutMs, `Shutdown step ${name}`);
    } catch (error) {
      succeeded = false;
      onError(name, error);
    }
  }

  return succeeded;
}
