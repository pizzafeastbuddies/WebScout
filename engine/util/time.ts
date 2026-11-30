/**
 * Waits for `work`, but no longer than `ms`. Resolves to `null` when time runs out.
 *
 * With `ms` = Infinity it simply returns `work` and creates no timer, so a run with no
 * time budget behaves exactly as before and stays deterministic. The losing promise is
 * not cancelled; its own timeout (every fetcher and adapter has one) ends it later.
 */
export function withinTime<T>(work: Promise<T>, ms: number): Promise<T | null> {
  if (!Number.isFinite(ms)) {
    return work;
  }
  if (ms <= 0) {
    work.catch(() => undefined); // nobody will read it; keep it from becoming an unhandled rejection
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
