/**
 * How an adapter reports a failure in setup it does for the agent before a launch,
 * such as Hermes preparing Kangentic's own profile.
 *
 * Every adapter is in the pty host's graph through the agent registry, so an
 * adapter module cannot import a chokepoint reporter: that would pull Sentry into
 * a process that cannot load it (`tests/unit/pty-host-boundary.test.ts`). Adapters
 * report through this slot, which main fills at startup. In the pty host the slot
 * stays empty and a report does nothing, which costs nothing there: setup runs only
 * in main.
 */

/** The part of a chokepoint reporter a caller here uses. */
export interface AdapterSetupFailureSink {
  report(error: unknown, options?: { tags?: Record<string, string> }): boolean;
}

let failureSink: AdapterSetupFailureSink | null = null;

/** Main's reporter, or null to empty the slot (a test). */
export function setAdapterSetupFailureSink(sink: AdapterSetupFailureSink | null): void {
  failureSink = sink;
}

/** Reports through main's reporter when one is set. False when none is, or it skipped the error. */
export const adapterSetupReporter: AdapterSetupFailureSink = {
  report: (error, options) => failureSink?.report(error, options) ?? false,
};
