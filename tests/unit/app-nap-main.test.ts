/**
 * Main's App Nap self-check (`src/main/platform/app-nap-main.ts`). The packaged
 * smoke starts no agent, so on macOS the lines this logs are its only proof
 * that main, the pty host and the retrieval worker can each begin and end an
 * activity: it requires every pass line and fails on any failure line. These
 * pin the line for every outcome, that a process that did not answer is a
 * failure rather than silence, and that its failure turns every event's
 * `app_nap_activity` to `failed`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APP_NAP_CHECK_LINES,
  appNapReporter,
  mirrorAppNapHold,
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

/**
 * index.ts cannot be imported here, and the packaged smoke starts no agent and
 * never reads a tag, so it cannot see these lines go. Without the holder's,
 * main never holds the activity while an agent works; without the mirror's,
 * the retrieval worker never holds one; without the source's, every event
 * reads `unsupported` on a Mac.
 */
describe('main\'s App Nap wiring in index.ts', () => {
  const indexSource = fs.readFileSync(path.join(__dirname, '../../src/main/index.ts'), 'utf8');

  it('feeds main\'s holder from the session manager', () => {
    expect(indexSource).toMatch(/new AppNapHolder\(\{\s*activity:\s*heldActivity\b/);
    expect(indexSource).toMatch(/attachToSessionManager\(\s*appNapHolder\s*,\s*getSessionManager\(\)\s*\)/);
  });

  // Sentry DESKTOP-63 on 0.66.0: without this line the retrieval worker never hears main's
  // begins and ends, and holds no activity of its own.
  it('mirrors main\'s held activity to the retrieval worker', () => {
    expect(indexSource).toMatch(/const heldActivity = mirrorAppNapHold\(\s*appNapActivity\s*,\s*\(held\)\s*=>\s*retrievalClient\.setAppNapHeld\(held\)\s*\)/);
    expect(indexSource).toMatch(/runAppNapSelfChecks\(\s*appNapActivity\s*,\s*undefined\s*,\s*requestRetrievalWorkerAppNapCheck\s*\)/);
  });

  it('registers main\'s activity state as the tag\'s source', () => {
    expect(indexSource).toMatch(/setAppNapActivitySource\(\s*\(\)\s*=>\s*appNapActivity\.state\(\)\s*\)/);
  });
});

describe('mirrorAppNapHold when the follower throws', () => {
  // Red-green: swallow the catch without reporting and the spy is never called.
  it('reports it as stage holder and does not undo main\'s own begin or end', () => {
    const report = vi.spyOn(appNapReporter, 'report').mockImplementation(() => false);
    const failure = new Error('the worker is gone');
    const mainActivity = { begin: vi.fn(), end: vi.fn() };
    const mirrored = mirrorAppNapHold(mainActivity, () => {
      throw failure;
    });
    mirrored.begin();
    mirrored.end();
    expect(report).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledWith(failure, { tags: { stage: 'holder' } });
    expect(mainActivity.begin).toHaveBeenCalledTimes(1);
    expect(mainActivity.end).toHaveBeenCalledTimes(1);
    report.mockRestore();
  });
});

describe('runAppNapSelfChecks', () => {
  it('logs a pass for main, the pty host and the retrieval worker', async () => {
    setPtyHostAppNapCheckRequester(async () => PASSED);
    const lines: string[] = [];
    await runAppNapSelfChecks(mainActivity(PASSED), (line) => lines.push(line), async () => PASSED);
    expect(lines).toEqual([
      APP_NAP_CHECK_LINES.main.passed,
      APP_NAP_CHECK_LINES.ptyHost.passed,
      APP_NAP_CHECK_LINES.retrievalWorker.passed,
    ]);
    expect(runStateTags().app_nap_activity).toBe('none');
  });

  it('logs each failure with the error class name, and still asks the host after main failed', async () => {
    const requester = vi.fn(async (): Promise<AppNapCheckResult> => ({ outcome: 'failed', errorName: 'TypeError' }));
    setPtyHostAppNapCheckRequester(requester);
    const lines: string[] = [];
    await runAppNapSelfChecks(mainActivity({ outcome: 'failed', errorName: 'Error' }), (line) => lines.push(line), async () => PASSED);
    expect(lines).toEqual([
      `${APP_NAP_CHECK_LINES.main.failed}: Error`,
      `${APP_NAP_CHECK_LINES.ptyHost.failed}: TypeError`,
      APP_NAP_CHECK_LINES.retrievalWorker.passed,
    ]);
    expect(requester).toHaveBeenCalledTimes(1);
    // A host that answered failed leaves its terminals uncovered, whatever main holds.
    expect(runStateTags().app_nap_activity).toBe('failed');
  });

  it('logs the retrieval worker\'s failure by class name, and every event then reads failed', async () => {
    setPtyHostAppNapCheckRequester(async () => PASSED);
    const lines: string[] = [];
    await runAppNapSelfChecks(mainActivity(PASSED), (line) => lines.push(line), async () => ({ outcome: 'failed', errorName: 'TypeError' }));
    expect(lines[2]).toBe(`${APP_NAP_CHECK_LINES.retrievalWorker.failed}: TypeError`);
    expect(runStateTags().app_nap_activity).toBe('failed');
  });

  it('fails the retrieval worker\'s check when asking it throws, and skips it when it cannot answer', async () => {
    setPtyHostAppNapCheckRequester(async () => PASSED);
    const thrown: string[] = [];
    await runAppNapSelfChecks(mainActivity(PASSED), (line) => thrown.push(line), async () => {
      throw new RangeError('/private/path/that/must/not/leak');
    });
    expect(thrown[2]).toBe(`${APP_NAP_CHECK_LINES.retrievalWorker.failed}: RangeError`);

    const unavailable: string[] = [];
    await runAppNapSelfChecks(mainActivity(PASSED), (line) => unavailable.push(line), async () => null);
    expect(unavailable[2]).toBe(`${APP_NAP_CHECK_LINES.retrievalWorker.skipped}: no retrieval worker`);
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
