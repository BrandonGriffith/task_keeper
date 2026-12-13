// Runs independent loads together and applies every one that succeeded, so a single
// failing request does not discard the data the others returned. Stale results (the
// user changed or a newer refresh began) are dropped as a whole. After applying, the
// first failure, if any, is rethrown so the caller can show an error for the missing part.
export async function applySettled(loads, isCurrent = () => true) {
  const results = await Promise.allSettled(loads.map((load) => load.request));
  if (!isCurrent()) return;
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') loads[index].apply(result.value);
  });
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}
