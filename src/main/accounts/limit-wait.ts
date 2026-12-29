/**
 * Whether a session is stopped at its account's usage limit and the continuation
 * (`account-continuation.ts`) will continue it when an account frees (task #1541). Four callers ask
 * before they act on an agent that does nothing. The idle timeout would end the session the
 * continuation waits for. The workflow recovery and a resume's step check would only meet the same
 * limit. The hang check would take a session that shows working for a hung one. This file imports
 * nothing, so each can ask without the accounts code.
 */

let isWaiting: ((sessionId: string) => boolean) | null = null;

/** Set when the accounts handler registers and cleared when accounts stop. Null in a unit test that set none. */
export function setLimitWaitLookup(next: ((sessionId: string) => boolean) | null): void {
  isWaiting = next;
}

/** False for a session that waits because its account was refused: no reset ends that wait. */
export function isWaitingAtLimit(sessionId: string): boolean {
  return isWaiting?.(sessionId) ?? false;
}
