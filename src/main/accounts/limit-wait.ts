/**
 * Whether a session is stopped at its account's usage limit and the continuation
 * (`account-continuation.ts`) will continue it when an account frees. The idle timeout and the
 * workflow recovery ask before they act on an agent that sits idle: a pause would end the session
 * the continuation waits for, and a step check or a nudge would only meet the same limit
 * (task #1541). Imports nothing, so either can ask without the accounts code.
 */

let isWaiting: ((sessionId: string) => boolean) | null = null;

/** Set once by the accounts handler; null in a process that never set one (unit tests). */
export function setLimitWaitLookup(next: ((sessionId: string) => boolean) | null): void {
  isWaiting = next;
}

/** False for a session that waits because its account was refused: no reset ends that wait. */
export function isWaitingAtLimit(sessionId: string): boolean {
  return isWaiting?.(sessionId) ?? false;
}
