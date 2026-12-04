/**
 * A request, by task id, for a field of a task's edit form to scroll into view
 * and open its add input when it next mounts. A menu click asks, and the field
 * mounts later, in a window that may not be open yet, so the request waits here.
 *
 * A request does not wait for ever. One that its form never took (the form
 * closed before the frame that takes it ran, as it can in a window that is not
 * showing) used to sit until that task's form next opened, however much later,
 * and opened it scrolled to the field with the add input up. Artifacts and
 * Issues each keep one set (`artifacts-focus.ts`, `issue-links-focus.ts`).
 */

export interface FieldFocusRequests {
  /** Ask the task's field to take focus when it next mounts. */
  request(taskId: string): void;
  /** Whether a fresh request waits for this task. A stale one is dropped. */
  has(taskId: string): boolean;
  /** Whether a fresh request waits for this task, clearing it. */
  take(taskId: string): boolean;
}

/** A set of requests that each wait at most `maxWaitMs`. */
export function createFieldFocusRequests(maxWaitMs: number): FieldFocusRequests {
  const pending = new Map<string, number>();
  const has = (taskId: string): boolean => {
    const requestedAt = pending.get(taskId);
    if (requestedAt === undefined) return false;
    if (Date.now() - requestedAt <= maxWaitMs) return true;
    pending.delete(taskId);
    return false;
  };
  return {
    request: (taskId) => { pending.set(taskId, Date.now()); },
    has,
    take: (taskId) => {
      const waiting = has(taskId);
      pending.delete(taskId);
      return waiting;
    },
  };
}
