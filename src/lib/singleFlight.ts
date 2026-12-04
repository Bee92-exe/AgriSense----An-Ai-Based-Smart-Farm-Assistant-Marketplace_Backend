/**
 * Runs one background task at a time.
 *
 * The admin can press "ingest" twice, and the daily timer can fire while a
 * manual run is still fetching, so a second caller is told the first is already
 * running instead of duplicating every request to the news site.
 */
export interface SingleFlight<T> {
  /** Returns false when a run is already in flight; never queues. */
  start(task: () => Promise<T>): boolean;
  isRunning(): boolean;
}

export function singleFlight<T>(): SingleFlight<T> {
  let running = false;

  return {
    isRunning: () => running,
    start(task) {
      if (running) return false;
      running = true;
      void Promise.resolve()
        .then(task)
        // The task reports its own failures. This catch only stops a rejected
        // background promise from becoming an unhandled rejection, and the
        // finally releases the flag on every path.
        .catch(() => {})
        .finally(() => {
          running = false;
        });
      return true;
    },
  };
}
