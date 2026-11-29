/**
 * Main's App Nap self-check (`src/main/platform/app-nap-main.ts`). The packaged
 * smoke starts no agent, so on macOS the lines this logs are its only proof
 * that main and the pty host can each begin and end an activity: it requires
 * both pass lines and fails on either failure line. These pin the line for
 * every outcome, that a host that did not answer is a failure rather than
 * silence, and that a host failure turns every event's `app_nap_activity` to
 * `failed`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APP_NAP_CHECK_LINES,
  runAppNapSelfChecks,
  setPtyHostAppNapCheckRequester,
} from '../../src/main/platform/app-nap-main';
import type { AppNapCheckResult } from '../../src/main/platform/app-nap-activity';
import { runStateTags, setAppNapActivitySource } from '../../src/main/analytics/run-state-tags';

const PASSED: AppNapCheckResult = { outcome: 'passed', errorName: null };

function mainActivity(result: AppNapCheckResult) {
  return { selfCheck: vi.fn(async () => result) };
}

beforeEach(() => {
  setPtyHostAppNapCheckRequester(null);
  setAppNapActivitySource(null);
  setAppNapActivitySource(() => 'none');
});

afterEach(() => {
  setPtyHostAppNapCheckRequester(null);
  setAppNapActivitySource(null);
});

describe('runAppNapSelfChecks', () => {
  it('logs a pass for main and for the pty host', async () => {
    setPtyHostAppNapCheckRequester(async () => PASSED);
    const lines: string[] = [];
    await runAppNapSelfChecks(mainActivity(PASSED), (line) => lines.push(line));
    expect(lines).toEqual([APP_NAP_CHECK_LINES.main.passed, APP_NAP_CHECK_LINES.ptyHost.passed]);
    expect(runStateTags().app_nap_activity).toBe('none');
  });

  it('logs each failure with the error class name, and still asks the host after main failed', async () => {
    const requester = vi.fn(async (): Promise<AppNapCheckResult> => ({ outcome: 'failed', errorName: 'TypeError' }));
    setPtyHostAppNapCheckRequester(requester);
    const lines: string[] = [];
    await runAppNapSelfChecks(mainActivity({ outcome: 'failed', errorName: 'Error' }), (line) => lines.push(line));
    expect(lines).toEqual([`${APP_NAP_CHECK_LINES.main.failed}: Error`, `${APP_NAP_CHECK_LINES.ptyHost.failed}: TypeError`]);
    expect(requester).toHaveBeenCalledTimes(1);
  });

  it('fails the host check when the host does not answer, and every event then reads failed', async () => {
    const timeout = new Error('The pty host did not answer appNapSelfCheck in time');
    timeout.name = 'PtyHostTimeoutError';
    setPtyHostAppNapCheckRequester(async () => { throw timeout; });
    const lines: string[] = [];
    await runAppNapSelfChecks(mainActivity(PASSED), (line) => lines.push(line));
    expect(lines[1]).toBe(`${APP_NAP_CHECK_LINES.ptyHost.failed}: PtyHostTimeoutError`);
    expect(runStateTags().app_nap_activity).toBe('failed');
  });

  it('says a host it cannot reach was skipped, which is no pass', async () => {
    const lines: string[] = [];
    await runAppNapSelfChecks(mainActivity(PASSED), (line) => lines.push(line));
    expect(lines[1]).toBe(`${APP_NAP_CHECK_LINES.ptyHost.skipped}: no pty host`);
  });

  it('says an in-process host was skipped as unsupported', async () => {
    setPtyHostAppNapCheckRequester(async () => ({ outcome: 'unsupported', errorName: null }));
    const lines: string[] = [];
    await runAppNapSelfChecks(mainActivity(PASSED), (line) => lines.push(line));
    expect(lines[1]).toBe(`${APP_NAP_CHECK_LINES.ptyHost.skipped}: unsupported`);
  });
});
