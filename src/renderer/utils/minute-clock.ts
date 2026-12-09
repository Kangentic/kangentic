import { useSyncExternalStore } from 'react';

/**
 * One clock for every Activity cell's wait chip and "Finished 5 minutes ago".
 *
 * The value is the current wall-clock minute, so every caller reads the same
 * number and it changes once, on the minute: a table of waits ticks together
 * rather than each row on its own timer. The timer runs only while something
 * subscribes, and a first read after a quiet spell is already current because
 * the snapshot is computed, not stored.
 */

const MINUTE_MS = 60 * 1000;

// hmr-safe: each mounted subscriber re-subscribes against the new module on refresh.
const listeners = new Set<() => void>();
// hmr-safe: a refresh hands React a new `subscribe`, so it unsubscribes every old
// listener, and the last one out clears this module's timer.
let timer: ReturnType<typeof setTimeout> | null = null;

function scheduleNextTick(): void {
  const untilNextMinute = MINUTE_MS - (Date.now() % MINUTE_MS);
  timer = setTimeout(() => {
    for (const listener of listeners) listener();
    scheduleNextTick();
  }, untilNextMinute);
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) scheduleNextTick();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

/** The start of the current minute: stable for the whole minute, as a snapshot must be. */
function getSnapshot(): number {
  return Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;
}

/** The current minute in epoch ms, shared by every caller and updated on the minute. */
export function useMinuteNow(): number {
  return useSyncExternalStore(subscribe, getSnapshot);
}
