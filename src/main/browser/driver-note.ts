import type { DriverResult } from './browser-pane-driver';

/**
 * A driver result's note, for a caller that builds a result of its own from the data.
 * The driver gives a note once per detach, so a caller that drops it leaves the agent
 * untold.
 */
export function noteOf(result: DriverResult<unknown>): { note?: string } {
  return result.ok && result.note ? { note: result.note } : {};
}
