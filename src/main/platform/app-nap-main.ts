/**
 * Main's half of the App Nap opt-out: the chokepoint main's activity reports
 * through, and the self-check that runs once the launch settles.
 *
 * The self-check begins and ends one activity in main and asks the pty host to
 * do the same (`appNapSelfCheck`), then logs one fixed line for each. The
 * packaged smoke (`scripts/package-smoke.mjs`) starts no agent, so on macOS
 * those lines are its only proof that each process can make the native call,
 * and it fails on a missing pass or any failure. Each line carries the error's
 * class name at most, never its message.
 *
 * Main-only: imports analytics.
 */

import { createChokepointReporter, type ChokepointReporter } from '../analytics/handled-report';
import { noteAppNapHostFailure } from '../analytics/run-state-tags';
import { errorNameOf } from '../../shared/handled-error-copy';
import type { AppNapActivity, AppNapCheckResult } from './app-nap-activity';

/** Every App Nap failure main has, tagged with its `AppNapFailureStage`. */
export const appNapReporter: ChokepointReporter = createChokepointReporter('app_nap');

/** The lines the self-check logs. `package-smoke.mjs` matches them, and its test pins them here. */
export const APP_NAP_CHECK_LINES = {
  main: {
    passed: '[APP-NAP] main activity check passed',
    failed: '[APP-NAP] main activity check failed',
    skipped: '[APP-NAP] main activity check skipped',
  },
  ptyHost: {
    passed: '[APP-NAP] pty host activity check passed',
    failed: '[APP-NAP] pty host activity check failed',
    skipped: '[APP-NAP] pty host activity check skipped',
  },
} as const;

/** How long main waits for the host's check. Its first koffi load is inside it. */
export const PTY_HOST_APP_NAP_CHECK_TIMEOUT_MS = 20_000;

export type PtyHostAppNapCheckRequester = (timeoutMs: number) => Promise<AppNapCheckResult>;

let ptyHostCheckRequester: PtyHostAppNapCheckRequester | null = null;

/** Register the host request. Called once from `register-all.ts`, which holds the transport. */
export function setPtyHostAppNapCheckRequester(next: PtyHostAppNapCheckRequester | null): void {
  ptyHostCheckRequester = next;
}

function lineFor(lines: (typeof APP_NAP_CHECK_LINES)[keyof typeof APP_NAP_CHECK_LINES], result: AppNapCheckResult): string {
  if (result.outcome === 'passed') return lines.passed;
  if (result.outcome === 'unsupported') return `${lines.skipped}: unsupported`;
  return `${lines.failed}: ${result.errorName ?? 'Error'}`;
}

/**
 * Run both checks and log a line for each. Never throws. A host that did not
 * answer logs a failure with the error's class name, so a host that never took
 * the request fails the smoke rather than passing it silently.
 */
export async function runAppNapSelfChecks(mainActivity: Pick<AppNapActivity, 'selfCheck'>, log: (line: string) => void = (line) => console.log(line)): Promise<void> {
  log(lineFor(APP_NAP_CHECK_LINES.main, await mainActivity.selfCheck()));
  const requester = ptyHostCheckRequester;
  if (!requester) {
    log(`${APP_NAP_CHECK_LINES.ptyHost.skipped}: no pty host`);
    return;
  }
  let hostResult: AppNapCheckResult;
  try {
    hostResult = await requester(PTY_HOST_APP_NAP_CHECK_TIMEOUT_MS);
  } catch (error) {
    appNapReporter.report(error, { tags: { stage: 'check' } });
    hostResult = { outcome: 'failed', errorName: errorNameOf(error) };
  }
  if (hostResult.outcome === 'failed') noteAppNapHostFailure();
  log(lineFor(APP_NAP_CHECK_LINES.ptyHost, hostResult));
}
