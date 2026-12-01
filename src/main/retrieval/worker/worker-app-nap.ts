/**
 * The retrieval worker's own App Nap activity (`platform/app-nap-activity.ts`),
 * held exactly while main holds its own.
 *
 * On 0.66.0 main and the pty host held an activity and this worker held none,
 * and it was the process that failed: a backgrounded Mac, main's ready timer on
 * time, a worker that spawned and never said ready, with no stderr (Sentry
 * DESKTOP-63). Main had run and the worker had not.
 *
 * Main's holder already decides when to hold, and keeps the 2-minute tail after
 * the last agent goes idle (`app-nap-holder.ts`), so this runs no holder of its
 * own. Main posts `appNapHeld` on each of its begins and ends, and puts the
 * current value in `init`, since the worker starts lazily and again after each
 * crash. Every change of this worker's state goes to main (`appNapState`),
 * which keeps it for a crash report: by then the worker is not answering.
 *
 * Pure: no `electron`, no analytics, so the worker can bundle it. A failure is
 * relayed as a fixed code once per stage, which main reports.
 */

import type {
  AppNapActivity,
  AppNapActivityState,
  AppNapCheckResult,
  AppNapFailureReporter,
  AppNapFailureStage,
} from '../../platform/app-nap-activity';
import { errorShapeOf, type AppNapStateMessage, type HandledErrorMessage, type RetrievalAppNapFailureCode } from './protocol';

/** The fixed code each stage relays as. The worker runs no holder, so main's holder stage is its own. */
export const WORKER_APP_NAP_FAILURE_CODES: Record<Exclude<AppNapFailureStage, 'holder'>, RetrievalAppNapFailureCode> = {
  load: 'app_nap_load',
  begin: 'app_nap_begin',
  end: 'app_nap_end',
  check: 'app_nap_check',
};

export type WorkerAppNapPost = (message: HandledErrorMessage | AppNapStateMessage) => void;

export interface WorkerAppNapOptions {
  /** Builds the activity, handed the relay reporter and the state callback. */
  createActivity: (reporter: AppNapFailureReporter, onStateChange: (state: AppNapActivityState) => void) => AppNapActivity;
  post: WorkerAppNapPost;
}

export interface WorkerAppNap {
  /** Hold the activity or let it go, as main now does. */
  applyHeld(held: boolean): void;
  /** Begin and end one activity of its own, for main's self-check after boot. */
  selfCheck(): Promise<AppNapCheckResult>;
}

export function createWorkerAppNap(options: WorkerAppNapOptions): WorkerAppNap {
  const relayedCodes = new Set<RetrievalAppNapFailureCode>();
  // Named `*Reporter`: the catch-site scan (`error-reporting-scan.ts`) keys on it.
  const appNapRelayReporter: AppNapFailureReporter = {
    report: (error, reportOptions) => {
      const stage = reportOptions.tags.stage;
      if (stage === 'holder') return false;
      const code = WORKER_APP_NAP_FAILURE_CODES[stage];
      if (relayedCodes.has(code)) return false;
      relayedCodes.add(code);
      options.post({ type: 'handledError', code, ...errorShapeOf(error) });
      return true;
    },
  };
  const activity = options.createActivity(appNapRelayReporter, (state) => options.post({ type: 'appNapState', state }));
  return {
    applyHeld(held) {
      if (held) activity.begin();
      else activity.end();
    },
    selfCheck: () => activity.selfCheck(),
  };
}
