/**
 * Runs an async task for the latest value only: while one run is in flight,
 * a new value waits, and a newer one replaces it. Mark mode's hover outline
 * uses it, so a fast pointer asks the page one question at a time and the
 * outline always ends on where the pointer stopped.
 */
export function createLatestOnlyRunner<Value>(run: (value: Value) => Promise<unknown>): (value: Value) => void {
  let busy = false;
  let waiting: { value: Value } | null = null;
  const pump = (): void => {
    if (busy || waiting === null) return;
    const next = waiting.value;
    waiting = null;
    busy = true;
    void run(next)
      // report-ok: the runner only orders the calls; `run` owns its own failures.
      .catch(() => undefined)
      .finally(() => {
        busy = false;
        pump();
      });
  };
  return (value: Value) => {
    waiting = { value };
    pump();
  };
}
