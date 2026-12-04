import type { TaskIssueLink } from '../../../shared/types';

/**
 * The Issues field's lookup in flight, per task (#1317). Leaving the field
 * with text in it starts a lookup, and a click on Save is what leaves it: the
 * blur lands on mousedown, so Save runs before the lookup answers. Save waits
 * here for its task's lookup and adds the link the lookup found.
 *
 * A lookup never rejects: it settles with the link it added, or null.
 */
// hmr-safe: a lookup lives for one IPC round trip; losing it across a refresh only lets that one Save skip the wait.
const pendingLookups = new Map<string, Promise<TaskIssueLink | null>>();

export function trackIssueLookup(taskId: string, lookup: Promise<TaskIssueLink | null>): void {
  pendingLookups.set(taskId, lookup);
  void lookup.finally(() => {
    if (pendingLookups.get(taskId) === lookup) pendingLookups.delete(taskId);
  });
}

/** The task's lookup in flight, or null when the field is not looking anything up. */
export function pendingIssueLookup(taskId: string): Promise<TaskIssueLink | null> | null {
  return pendingLookups.get(taskId) ?? null;
}
