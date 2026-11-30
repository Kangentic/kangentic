/**
 * Why a request to the pty host got no answer, as a type, so a caller tells a
 * slow host from a lost one without reading the message
 * (`hostRequestCauseOf` maps them to `host_timeout` and `host_exited`). An
 * error the host sends back is neither: it arrives as a plain `Error` rebuilt
 * by `fromPtyHostError`.
 *
 * No imports, so a module that classifies these loads neither electron nor the
 * host core.
 */

/** A running host did not answer within the request's budget. */
export class PtyHostTimeoutError extends Error {
  constructor(readonly method: string) {
    super(`The pty host did not answer ${method} in time`);
    this.name = 'PtyHostTimeoutError';
  }
}

/** The host exited before it answered, or was still down when the budget ran out. */
export class PtyHostExitedError extends Error {
  constructor(message = 'The pty host exited') {
    super(message);
    this.name = 'PtyHostExitedError';
  }
}

/**
 * How long a reader waits before it reads the host's stderr for a hold. Main
 * resumes with its overdue timers before it reads the pipe, so a watchdog line
 * written during the hold lands after them.
 */
export const HOST_STDERR_SETTLE_MS = 1_000;

/** Why a request to the pty host got no answer, as a report's fixed word. */
export type PtyHostRequestCause = 'host_timeout' | 'host_exited';

/** The cause of a request the pty host did not answer, read from the error or its `cause` one level down. */
export function hostRequestCauseOf(error: unknown): PtyHostRequestCause | null {
  for (const candidate of [error, (error as { cause?: unknown } | null | undefined)?.cause]) {
    if (candidate instanceof PtyHostTimeoutError) return 'host_timeout';
    if (candidate instanceof PtyHostExitedError) return 'host_exited';
  }
  return null;
}

/**
 * How a request that timed out ended after main gave up on it. `late`: the host
 * answered after the budget. `late_error`: it answered late with an error.
 * `host_exited`: the host died first. `none`: no answer within the caller's bound.
 */
export interface PtyHostLateAnswer {
  outcome: 'late' | 'late_error' | 'host_exited' | 'none';
  /** From the request's send, or null when it was never answered. */
  answeredAfterMs: number | null;
}

/**
 * What main knew when a request timed out (Sentry DESKTOP-69): which request, how
 * late main's own timer fired, whether the host's watchdog wrote a held line since
 * the send, and, for a caller that waits for it, how the request ended.
 */
export interface PtyHostTimeoutFacts {
  /** A `PtyHostMethod`, a fixed word. */
  method: string;
  /** How late the timer that rejected it fired, by the wall clock. */
  timerLateMs: number;
  /** True when the host's watchdog wrote a held line after the send; null with no stderr to read. Read when the report sends. */
  hostHeld: () => boolean | null;
  /** Set by a caller that waits for the late answer before it reports. */
  lateAnswer: Promise<PtyHostLateAnswer> | null;
  /**
   * For an `exec`: the other execs main had waiting on the host when this one
   * was sent, and when it timed out. The host runs them on one spawn worker, so
   * a deep queue is a wait no synchronous-spawn reasoning covers (DESKTOP-2P).
   * Null for any other method.
   */
  execQueue: { atSend: number; atTimeout: number } | null;
}

const TIMEOUT_FACTS = Symbol('ptyHostTimeoutFacts');

type WithTimeoutFacts = Error & { [TIMEOUT_FACTS]?: PtyHostTimeoutFacts };

/** Stamp a timeout with what main knew. Symbol-keyed, so nothing that copies an error's own fields sends it. */
export function noteTimeoutFacts(error: PtyHostTimeoutError, facts: PtyHostTimeoutFacts): void {
  (error as WithTimeoutFacts)[TIMEOUT_FACTS] = facts;
}

/** The facts stamped on a timeout, or on its `cause` one level down. */
export function ptyHostTimeoutFactsOf(error: unknown): PtyHostTimeoutFacts | null {
  for (const candidate of [error, (error as { cause?: unknown } | null | undefined)?.cause]) {
    if (candidate instanceof PtyHostTimeoutError) {
      const facts = (candidate as WithTimeoutFacts)[TIMEOUT_FACTS];
      if (facts) return facts;
    }
  }
  return null;
}
