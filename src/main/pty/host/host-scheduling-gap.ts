/**
 * Whether the pty host's own watchdog wrote a `process not scheduled` line
 * while something waited on it: the OS did not run the host. A caller takes a
 * mark when its work starts and asks about it when the work ends, so only a
 * line written inside that window counts.
 *
 * A usage read's CLI run goes through the host's spawn worker
 * (`off-main-exec.ts`). On a hidden Mac with no agent working, no App Nap
 * activity is held, and two such runs passed their 30 s timeout on a run that
 * takes about 1.2 s (Sentry DESKTOP-4E on 0.67.0). This tells that apart from a
 * CLI that hung while the host ran.
 *
 * Main-only. `register-all.ts` sets the source over the utility transport once
 * it constructs it.
 */

/** `unknown`: no host stderr to read (the in-process fallback, no host yet), or the host restarted since the mark. */
export type HostSchedulingGap = 'yes' | 'no' | 'unknown';

/** The host's stderr and its not-scheduled line count when the work started. */
export interface HostSchedulingGapMark {
  /** The tail the count belongs to. A restart replaces it and starts its count from zero. */
  readonly tail: object | null;
  readonly seen: number;
}

export interface HostSchedulingGapSource {
  mark(): HostSchedulingGapMark;
  since(mark: HostSchedulingGapMark): HostSchedulingGap;
}

const NO_HOST_MARK: HostSchedulingGapMark = { tail: null, seen: 0 };

let currentSource: HostSchedulingGapSource | null = null;

/** Set by the transport's owner. Null clears it. */
export function setHostSchedulingGapSource(next: HostSchedulingGapSource | null): void {
  currentSource = next;
}

/** Reads whichever source is set when asked, `unknown` with none. */
export const hostSchedulingGap: HostSchedulingGapSource = {
  mark: () => currentSource?.mark() ?? NO_HOST_MARK,
  since: (mark) => (currentSource && mark.tail !== null ? currentSource.since(mark) : 'unknown'),
};
