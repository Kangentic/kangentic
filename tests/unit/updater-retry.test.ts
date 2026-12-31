/**
 * Tests for updater.ts retry logic and error-handler decision tree.
 *
 * isTransientUpdaterError classifier tests live in updater-error-classifier.test.ts.
 * This file covers:
 *   - checkWithRetry(): flag transitions, retry call count, error logging
 *   - downloadWithRetry(): flag transitions, retry call count, error logging
 *   - autoUpdater.on('error') handler branches:
 *       1. checkRetrying || downloadRetrying in-flight - no trackEvent, no reportHandledError
 *       2. isTransientUpdaterError - no trackEvent, no reportHandledError, console.log suppression message
 *       3. hasTransientNetworkCause - trackEvent YES, reportHandledError NO. The only branch
 *          where the two split. A rewrapped feed failure (DESKTOP-F: GitHub 504 arriving as
 *          ERR_UPDATER_INVALID_RELEASE_FEED) is un-actionable as an issue but still worth
 *          counting, so its gate sits BETWEEN the two reporters. Moving that gate above
 *          trackEvent would delete the volume signal; moving it below reportHandledError
 *          would do nothing at all. Both regressions are pinned here.
 *       4. isElevationDeniedError - trackEvent YES, reportHandledError NO. The same split as
 *          branch 3, for the Linux install path: the user dismissed the polkit prompt
 *          (DESKTOP-R), which is their own choice rather than a defect, so it is counted but
 *          never filed. Its gate sits directly below branch 3's, between the two reporters,
 *          and the same two position regressions are pinned here.
 *      4b. isAuthorizationRefusedError - trackEvent YES, reportHandledError NO. The macOS
 *          twin of branch 4 (DESKTOP-4M): ShipIt's administrator prompt was refused
 *          (OSStatus -60005) or cancelled (-60006). A denial also gets the
 *          blocked status, since it repeats on every "Restart to update"; a Cancel
 *          is the user's own answer and says nothing.
 *       5. isReadOnlyVolumeError - trackEvent YES, reportHandledError NO, PLUS one
 *          blocked status. The same split again for the macOS install path
 *          (DESKTOP-1A), and one of six branches in the handler that say anything to
 *          the user: an app running from a read-only volume never updates again,
 *          silently, until someone moves it. It is state, not a notice, so a
 *          condition every 15-minute check rediscovers only sets the same status again.
 *      5b. isNoSpaceError - trackEvent YES (once per episode), reportHandledError NO,
 *          PLUS the blocked status. Squirrel.Mac's unpack, or a Node download write,
 *          ran out of disk (DESKTOP-6P). A repeat while still blocked for it is not
 *          counted again; how the block ends is in updater-init-guard.test.ts.
 *       6. isPackageManagerMissingError - trackEvent YES, reportHandledError NO, PLUS the
 *          same blocked status, whose body is the error's own text. A .deb install
 *          on a host with neither dpkg nor apt (DESKTOP-R's second failure shape) refuses
 *          on every "Restart to update" click, and each click only sets the same
 *          blocked status again.
 *      6b. isSudoFallbackFailure - a `Command sudo exited with code 1`, which means
 *          electron-updater found no graphical elevator and fell back to sudo, probed with
 *          `sudo -n true`. A failing probe (sudo needs a terminal prompt a GUI app cannot
 *          show, DESKTOP-44) is trackEvent YES, reportHandledError NO, PLUS the
 *          blocked status. A passing or inconclusive probe reports as structural,
 *          tagged `sudo_probe` (`can-elevate`, `unknown`), and an inconclusive one also
 *          `sudo_probe_failure`, how the probe failed.
 *       7. isResourceUnavailableError - trackEvent YES, reportHandledError NO. EAGAIN
 *          (DESKTOP-1B) reaching us through macOS's NSError rendering rather than
 *          through Node, which is the only reason branch 2's errno list misses it.
 *       8. isPrereleaseWithNoMatchingRelease - trackEvent YES, reportHandledError NO,
 *          and ONLY on a prerelease build. A prerelease asking for a channel we do not
 *          publish (DESKTOP-17) is its normal state; the identical error on a STABLE
 *          build means our releases feed is empty and still reports. Both pinned here.
 *       9. isSignatureRequirementError - trackEvent YES, reportHandledError YES, PLUS the
 *          blocked status unless the running copy is signed by our team. Squirrel.Mac refused the download because its signature
 *          does not satisfy the running copy's designated requirement (DESKTOP-2R, -2T).
 *          Still reported, because a release signed by the wrong identity looks the same,
 *          but under a fixed fingerprint with ShipIt's staging folder scrubbed, and tagged
 *          with the running bundle's own signing.
 *      10. structural error - trackEvent('app_error', ...) AND reportHandledError(error, { source: 'updater' })
 *          called, gated identically (reportHandledError sits after every early return
 *          above, so a regression that moves it above any guard would page Sentry
 *          for a transient, declined, or in-flight-retry error)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// vi.hoisted() values are initialized before vi.mock() factories run,
// which lets the factories close over mutable references without the
// "Cannot access before initialization" TDZ error that afflicts top-level
// const declarations referenced inside vi.mock() factories.
const mocks = vi.hoisted(() => ({
  checkForUpdates: vi.fn(),
  downloadUpdate: vi.fn(),
  autoUpdaterOn: vi.fn(),
  trackEvent: vi.fn(),
  sanitizeErrorMessage: vi.fn((message: string) => message),
  reportHandledError: vi.fn(),
  // initUpdater() now guards on the presence of app-update.yml; force the
  // guard to pass so the full wiring path (including the `error` listener
  // these tests target) is executed.
  existsSync: vi.fn(() => true),
  getVersion: vi.fn(() => '0.42.0'),
  // Shared across every BrowserWindow the tests construct, so a push can be
  // asserted without reaching back into the instance initUpdater captured.
  webContentsSend: vi.fn(),
  // The running bundle's signing, read once per run for the DESKTOP-2R report.
  readRunningAppSigning: vi.fn(async () => 'adhoc'),
  // Overridable per test so a throwing getPath can be exercised.
  getPath: vi.fn(() => '/Applications/Kangentic.app/Contents/MacOS/Kangentic'),
  // Wraps main's real translator (set in the mock factory below) so one test
  // can swap in a marker and prove the body is translated at send time.
  translateText: vi.fn(),
  // The DESKTOP-44 gate's `sudo -n true` probe. Never real sudo: CI runners
  // have passwordless sudo and a Windows host has none.
  execFileAsync: vi.fn(),
}));

vi.mock('electron', () => ({
  // getVersion feeds the DESKTOP-17 gate, whose whole point is that a stable
  // version and a prerelease version take different branches. Default to a
  // stable one so every OTHER test in this file exercises the reporting path,
  // and let the prerelease tests override it.
  app: {
    isPackaged: true,
    getVersion: mocks.getVersion,
    getPath: mocks.getPath,
    on: vi.fn(),
  },
  BrowserWindow: class {
    isDestroyed() { return false; }
    webContents = { send: mocks.webContentsSend };
  },
  ipcMain: { handle: vi.fn() },
}));

vi.mock('electron-updater', () => ({
  autoUpdater: {
    on: mocks.autoUpdaterOn,
    checkForUpdates: mocks.checkForUpdates,
    downloadUpdate: mocks.downloadUpdate,
    quitAndInstall: vi.fn(),
    autoDownload: false,
    autoInstallOnAppQuit: false,
    disableDifferentialDownload: false,
  },
}));

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: mocks.trackEvent,
  sanitizeErrorMessage: mocks.sanitizeErrorMessage,
}));

vi.mock('../../src/main/analytics/error-reporting', () => ({
  reportHandledError: mocks.reportHandledError,
}));

vi.mock('../../src/main/updater-mac-signing', async () => {
  const actual = await vi.importActual<typeof import('../../src/main/updater-mac-signing')>(
    '../../src/main/updater-mac-signing',
  );
  return { ...actual, readRunningAppSigning: mocks.readRunningAppSigning };
});

vi.mock('../../src/main/i18n/main-i18n', async () => {
  const actual = await vi.importActual<typeof import('../../src/main/i18n/main-i18n')>(
    '../../src/main/i18n/main-i18n',
  );
  mocks.translateText.mockImplementation(actual.translateText);
  return { ...actual, translateText: mocks.translateText };
});

// The real execRunFailureOf stays: the probe reads its rejection through it.
vi.mock('../../src/main/utility-process/off-main-exec', async () => {
  const actual = await vi.importActual<typeof import('../../src/main/utility-process/off-main-exec')>(
    '../../src/main/utility-process/off-main-exec',
  );
  return { ...actual, execFileAsync: mocks.execFileAsync };
});

// Which package managers a host has is a file check, so pin it: this machine
// may have apt or not, and the blocked status's remedy depends on the answer.
vi.mock('../../src/main/updater-linux-command', async () => {
  const actual = await vi.importActual<typeof import('../../src/main/updater-linux-command')>(
    '../../src/main/updater-linux-command',
  );
  return {
    ...actual,
    linuxInstallCommand: (downloadedFile: string) =>
      actual.linuxInstallCommand(downloadedFile, (name) => name === 'apt'),
  };
});

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return { ...actual, existsSync: mocks.existsSync };
});

// initUpdater() no longer short-circuits on Linux, but it still picks
// per-platform branches (autoInstallOnAppQuit on Linux, disableDifferentialDownload
// on macOS). Pin the platform so these tests exercise one deterministic wiring
// path whether they run on a Windows dev host or Ubuntu CI. The Linux-specific
// branch has its own coverage in updater-init-guard.test.ts.
Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

// initUpdater() reads process.resourcesPath via manifestPath(). It is
// undefined under vitest, which would throw `path` argument errors before
// the existsSync stub above is consulted.
Object.defineProperty(process, 'resourcesPath', {
  value: '/fake/resources',
  configurable: true,
});

// Import after mocks are registered.
import { checkWithRetry, downloadWithRetry, getUpdateStatus, initUpdater, updateUpdaterWindow } from '../../src/main/updater';
import type { UpdateStatus } from '../../src/shared/types';
import { BrowserWindow } from 'electron';
import { PtyHostTimeoutError } from '../../src/main/pty/host/pty-host-request-errors';
import appleTeamId from '../../src/shared/release/apple-team-id.json';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeError(message: string, code?: string): Error {
  const error = new Error(message);
  if (code !== undefined) {
    (error as NodeJS.ErrnoException).code = code;
  }
  return error;
}

/**
 * After initUpdater() has been called, extract the callback registered for
 * a specific autoUpdater event name from mocks.autoUpdaterOn.mock.calls.
 */
/**
 * The blocked message each status push carried, in order, with a repeat of the
 * one before it collapsed. A blocked install is a status the Updates page header
 * shows, not a toast (task #1264), and any later status change (a check that
 * settles) pushes the same blocked state again.
 */
function blockedMessages(): string[] {
  const messages = mocks.webContentsSend.mock.calls
    .filter(([channel, payload]) => channel === 'updater:status' && (payload as UpdateStatus).phase === 'blocked')
    .map(([, payload]) => (payload as UpdateStatus).blocked?.message ?? '');
  return messages.filter((message, index) => index === 0 || messages[index - 1] !== message);
}

function getRegisteredListener(eventName: string): ((...args: unknown[]) => void) {
  const callEntry = mocks.autoUpdaterOn.mock.calls.find(
    (callArgs) => callArgs[0] === eventName,
  );
  if (!callEntry) throw new Error(`No autoUpdater.on('${eventName}') call found`);
  return callEntry[1] as (...args: unknown[]) => void;
}

// ---------------------------------------------------------------------------
// checkWithRetry
// ---------------------------------------------------------------------------

describe('checkWithRetry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves immediately when the first check succeeds', async () => {
    mocks.checkForUpdates.mockResolvedValueOnce(undefined);

    const promise = checkWithRetry();
    await vi.runAllTimersAsync();
    await promise;

    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('retries after RETRY_DELAY_MS when the first check fails', async () => {
    mocks.checkForUpdates
      .mockRejectedValueOnce(makeError('DNS failure'))
      .mockResolvedValueOnce(undefined);

    const promise = checkWithRetry();
    // First attempt fails in the microtask queue; advance past the 30-second
    // retry delay to trigger the second attempt.
    await vi.advanceTimersByTimeAsync(30_000);
    await promise;

    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it('logs a retry message and a console.error when both attempts fail', async () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    mocks.checkForUpdates
      .mockRejectedValueOnce(makeError('first failure'))
      .mockRejectedValueOnce(makeError('second failure'));

    const promise = checkWithRetry();
    await vi.advanceTimersByTimeAsync(30_000);
    await promise; // must not throw

    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('[UPDATER] Check failed, retrying in 30s...'),
    );
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('[UPDATER] Check failed after retry:'),
      expect.any(Error),
    );

    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// downloadWithRetry
// ---------------------------------------------------------------------------

describe('downloadWithRetry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves immediately when the first download succeeds', async () => {
    mocks.downloadUpdate.mockResolvedValueOnce(undefined);

    const promise = downloadWithRetry();
    await vi.runAllTimersAsync();
    await promise;

    expect(mocks.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it('retries after RETRY_DELAY_MS when the first download fails', async () => {
    mocks.downloadUpdate
      .mockRejectedValueOnce(makeError('ECONNRESET', 'ECONNRESET'))
      .mockResolvedValueOnce(undefined);

    const promise = downloadWithRetry();
    await vi.advanceTimersByTimeAsync(30_000);
    await promise;

    expect(mocks.downloadUpdate).toHaveBeenCalledTimes(2);
  });

  it('logs a retry message and a console.error when both attempts fail', async () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    mocks.downloadUpdate
      .mockRejectedValueOnce(makeError('first download failure'))
      .mockRejectedValueOnce(makeError('second download failure'));

    const promise = downloadWithRetry();
    await vi.advanceTimersByTimeAsync(30_000);
    await promise; // must not throw

    expect(mocks.downloadUpdate).toHaveBeenCalledTimes(2);
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('[UPDATER] Download failed, retrying in 30s:'),
      expect.any(Error),
    );
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('[UPDATER] Download failed after retry:'),
      expect.any(Error),
    );

    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// autoUpdater.on('error') listener decision tree
//
// initUpdater() wires the listener. app.isPackaged is mocked as true above
// so initUpdater() does not return early.
//
// Module-level checkRetrying and downloadRetrying flags start as false.
// We set them to true by starting a retry cycle (first call rejects, fake
// timer not yet advanced) and assert before advancing the clock.
// ---------------------------------------------------------------------------

describe("autoUpdater.on('error') listener", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    // clearAllMocks clears calls, not implementations, so a mockReturnValue
    // set by one test would leak into the next. Re-assert the stable default
    // here: every test that is not about DESKTOP-17 must take the reporting
    // branch, and that depends on the version NOT being a prerelease.
    mocks.getVersion.mockReturnValue('0.42.0');
    // Wire up listeners fresh for each test. This also resets the updater's
    // status, which initUpdater owns, and drops init's own status push.
    const window = new BrowserWindow();
    initUpdater(window as unknown as import('electron').BrowserWindow);
    mocks.webContentsSend.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('calls trackEvent for a structural (non-transient) error when not retrying', () => {
    mocks.sanitizeErrorMessage.mockReturnValue('sanitized message');

    const errorListener = getRegisteredListener('error');
    const structuralError = makeError('ERR_UPDATER_INVALID_SIGNATURE', 'ERR_UPDATER_INVALID_SIGNATURE');
    errorListener(structuralError);

    expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
    expect(mocks.trackEvent).toHaveBeenCalledWith('app_error', {
      source: 'updater',
      message: 'sanitized message',
    });
    expect(mocks.sanitizeErrorMessage).toHaveBeenCalledWith(structuralError.message);
    // reportHandledError forwards the REAL error (not the sanitized message
    // trackEvent gets), so a structural updater failure is diagnosable in
    // Sentry beyond a bare count.
    expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
    expect(mocks.reportHandledError).toHaveBeenCalledWith(
      structuralError,
      { source: 'updater' },
      {},
      ['updater', 'Error', 'ERR_UPDATER_INVALID_SIGNATURE'],
    );

    // The updater retries every interval: the same name and code report once.
    errorListener(makeError('ERR_UPDATER_INVALID_SIGNATURE', 'ERR_UPDATER_INVALID_SIGNATURE'));
    expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
  });

  describe('a download failure, which arrives with a signed URL and no code (DESKTOP-24)', () => {
    const signedUrl = 'https://assets.example.test/app.zip?sig=fake&jwt=fake';
    const bareUrl = 'https://assets.example.test/app.zip';
    const downloadFailure = (status: number): Error => makeError(
      `Cannot download "${signedUrl}", status ${status}: Status text`,
    );

    beforeEach(() => {
      // mockReset, because an earlier test's mockReturnValue outranks a plain
      // mockImplementation and would hide the text under test.
      mocks.sanitizeErrorMessage.mockReset();
      mocks.sanitizeErrorMessage.mockImplementation((message: string) => message);
    });

    it('reports a 403 with no query in its title, its stack or its count', () => {
      const failure = downloadFailure(403);
      const frames = (failure.stack as string).split('\n').slice(1);
      expect(frames.length).toBeGreaterThan(0);

      getRegisteredListener('error')(failure);

      expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
      const [reported, tags] = mocks.reportHandledError.mock.calls[0] as unknown as [Error, Record<string, string>];
      expect(tags).toEqual({ source: 'updater' });
      expect(reported.message).toBe(`Cannot download "${bareUrl}", status 403: Status text`);
      expect(reported.stack).not.toContain('sig=');
      expect(reported.stack).not.toContain('jwt=');
      // The issue groups on these, so a fresh Error's stack would split it.
      expect((reported.stack as string).split('\n').slice(1)).toEqual(frames);

      expect(mocks.trackEvent).toHaveBeenCalledWith('app_error', {
        source: 'updater',
        message: `Cannot download "${bareUrl}", status 403: Status text`,
      });
    });

    it('leaves the thrown error as upstream built it', () => {
      const failure = downloadFailure(404);
      getRegisteredListener('error')(failure);
      expect(failure.message).toContain('sig=');
    });

    it('strips a URL that only the stack holds, so the claim that nothing leaves with a query is not message-only', () => {
      const failure = makeError('Update failed');
      failure.stack = `Error: Update failed\n    at fetch (${signedUrl}:1:1)`;

      getRegisteredListener('error')(failure);

      const reported = mocks.reportHandledError.mock.calls[0][0] as unknown as Error;
      expect(reported.message).toBe('Update failed');
      expect(reported.stack).toContain(bareUrl);
      expect(reported.stack).not.toContain('sig=');
    });

    it('carries a code onto the copy, so a coded failure keeps it', () => {
      const failure = makeError(`Cannot fetch ${signedUrl}`, 'ERR_SOMETHING');
      getRegisteredListener('error')(failure);
      const reported = mocks.reportHandledError.mock.calls[0][0] as unknown as NodeJS.ErrnoException;
      expect(reported.code).toBe('ERR_SOMETHING');
      expect(reported.message).toBe(`Cannot fetch ${bareUrl}`);
    });

    it.each([618, 503])('reports and counts nothing at status %s', (status) => {
      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      getRegisteredListener('error')(downloadFailure(status));

      expect(mocks.trackEvent).not.toHaveBeenCalled();
      expect(mocks.reportHandledError).not.toHaveBeenCalled();
      consoleLogSpy.mockRestore();
    });

    it.each([618, 503])('logs the bare URL, never the signed query, when suppressing status %s', (status) => {
      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      getRegisteredListener('error')(downloadFailure(status));

      // A suppressed download failure has no code, so the logged preview is the
      // message itself. It is the one place the query could still leak, because
      // nothing reaches telemetry on this path.
      const suppressionCall = consoleLogSpy.mock.calls.find(
        (callArguments) => callArguments[0] === '[UPDATER] Suppressing transient error telemetry:',
      );
      consoleLogSpy.mockRestore();

      expect(suppressionCall, 'the suppression branch must log its preview').toBeDefined();
      const loggedPreview = String(suppressionCall?.[1]);
      expect(loggedPreview).toContain(bareUrl);
      expect(loggedPreview).not.toContain('sig=');
      expect(loggedPreview).not.toContain('jwt=');
    });
  });

  it('does NOT call trackEvent for a transient error when not retrying', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const errorListener = getRegisteredListener('error');
    const transientError = makeError('network reset', 'ECONNRESET');
    errorListener(transientError);

    expect(mocks.trackEvent).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('[UPDATER] Suppressing transient error telemetry:'),
      expect.any(String),
    );
    // A transient error must never reach Sentry either - it shares the same
    // early return as the trackEvent suppression above.
    expect(mocks.reportHandledError).not.toHaveBeenCalled();

    consoleLogSpy.mockRestore();
  });

  it('counts a rewrapped transient feed failure but does NOT report it to Sentry', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mocks.sanitizeErrorMessage.mockReturnValue('sanitized feed failure');

    const errorListener = getRegisteredListener('error');
    // DESKTOP-F's shape: a GitHub 504 that electron-updater's double rewrap has
    // relabelled as a structural feed error, so isTransientUpdaterError misses it.
    const wrapped = makeError(
      'Cannot parse releases feed: Error: Unable to find latest version on GitHub'
        + ' (https://github.com/Kangentic/kangentic/releases/latest),'
        + ' please ensure a production release exists: HttpError: 504',
      'ERR_UPDATER_INVALID_RELEASE_FEED',
    );
    errorListener(wrapped);

    // The volume view survives: this is still "an update check failed".
    expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
    expect(mocks.trackEvent).toHaveBeenCalledWith('app_error', {
      source: 'updater',
      message: 'sanitized feed failure',
    });
    // But it never becomes an issue - there is nothing to ship a fix for.
    expect(mocks.reportHandledError).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('[UPDATER] Counting but not reporting a transient feed failure:'),
      expect.any(String),
    );

    consoleLogSpy.mockRestore();
  });

  it('counts a denied elevation prompt but does NOT report it to Sentry', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mocks.sanitizeErrorMessage.mockReturnValue('sanitized elevation failure');

    const errorListener = getRegisteredListener('error');
    // DESKTOP-R's shape, verbatim from the Sentry event. BaseUpdater.spawnSyncLog
    // throws a BARE Error here, so no code argument: the predicate has nothing
    // but the message to work with.
    const declined = makeError('Command pkexec exited with code 126');
    errorListener(declined);

    // The volume view survives: "how often is a Linux update declined".
    expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
    expect(mocks.trackEvent).toHaveBeenCalledWith('app_error', {
      source: 'updater',
      message: 'sanitized elevation failure',
    });
    // But it never becomes an issue - the user dismissed the polkit prompt.
    expect(mocks.reportHandledError).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('[UPDATER] Counting but not reporting a denied elevation prompt:'),
      expect.any(String),
    );

    consoleLogSpy.mockRestore();
  });

  // DESKTOP-4M: ShipIt asked macOS for admin rights to replace an app the user
  // cannot write, and the request was denied. Squirrel.Mac raises it natively,
  // so it arrives with the NSError's code and no stack. The sentence holds a
  // U+2019 apostrophe, kept as the real character because it is data.
  const authorizationFailure = (status: number): Error => {
    const error = makeError(`The operation couldn’t be completed. (OSStatus error ${status}.)`);
    (error as Error & { code?: number }).code = status;
    return error;
  };

  it('counts a denied macOS authorization, never reports it, and shows it as blocked', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mocks.sanitizeErrorMessage.mockReturnValue('sanitized authorization failure');

    const errorListener = getRegisteredListener('error');
    errorListener(authorizationFailure(-60005));
    errorListener(authorizationFailure(-60005));

    expect(mocks.trackEvent).toHaveBeenCalledTimes(2);
    expect(mocks.trackEvent).toHaveBeenCalledWith('app_error', {
      source: 'updater',
      message: 'sanitized authorization failure',
    });
    expect(mocks.reportHandledError).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('[UPDATER] Counting but not reporting a refused macOS authorization:'),
      expect.any(String),
    );
    // Every "Restart to update" fails the same way, so the page says why.
    expect(new Set(blockedMessages())).toEqual(new Set(['macOS needs an administrator to install this update.']));
    expect(getUpdateStatus().phase).toBe('blocked');

    consoleLogSpy.mockRestore();
  });

  it('counts a cancelled macOS authorization prompt, never reports it, and says nothing', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const errorListener = getRegisteredListener('error');
    errorListener(authorizationFailure(-60006));

    expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
    expect(mocks.reportHandledError).not.toHaveBeenCalled();
    // The user pressed Cancel themselves.
    expect(blockedMessages()).toEqual([]);

    consoleLogSpy.mockRestore();
  });

  it('counts a read-only volume but does NOT report it, and shows it as blocked', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mocks.sanitizeErrorMessage.mockReturnValue('sanitized read-only volume');

    const errorListener = getRegisteredListener('error');
    // DESKTOP-1A's shape, verbatim from the Sentry event. Squirrel.Mac raises
    // it and MacUpdater only forwards it, so there is no code and no stack.
    const readOnly = makeError(
      'Cannot update while running on a read-only volume.'
        + ' The application is on a read-only volume.'
        + ' Please move the application and try again.'
        + " If you're on macOS Sierra or later, you'll need to move the application"
        + ' out of the Downloads directory.'
        + ' See https://github.com/Squirrel/Squirrel.Mac/issues/182 for more information.',
    );
    errorListener(readOnly);

    // The volume view survives: "how many installs cannot update at all".
    expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
    expect(mocks.trackEvent).toHaveBeenCalledWith('app_error', {
      source: 'updater',
      message: 'sanitized read-only volume',
    });
    // But it never becomes an issue - no build of ours would behave differently.
    expect(mocks.reportHandledError).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('[UPDATER] Counting but not reporting a read-only volume:'),
      expect.any(String),
    );

    // Unlike every other suppressed branch, this one is also told to the user,
    // because the install silently never updates again until someone acts. The
    // Updates page header shows the one move that fixes it.
    expect(blockedMessages()).toEqual(['Move Kangentic to Applications to keep it updated.']);

    consoleLogSpy.mockRestore();
  });

  // DESKTOP-6P: Squirrel.Mac's unpack ran out of room. It was filed as a defect
  // and the page kept offering a Restart to update that did nothing.
  const NO_SPACE_TEXT = 'Free up disk space to install this update.';
  const dittoOutOfSpace = (): Error => makeError(
    'ditto: /Users/dev/Library/Caches/com.kangentic.app.ShipIt/update.4kPqZ2/Kangentic.app/Contents/Info.plist:'
      + ' No space left on device\nditto: Couldn’t read pkzip signature.',
  );

  it('counts a full disk but does NOT report it, and shows it as blocked', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mocks.sanitizeErrorMessage.mockReturnValue('sanitized full disk');

    getRegisteredListener('error')(dittoOutOfSpace());

    expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
    expect(mocks.trackEvent).toHaveBeenCalledWith('app_error', {
      source: 'updater',
      message: 'sanitized full disk',
    });
    expect(mocks.reportHandledError).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('[UPDATER] Counting but not reporting a full disk:'),
      expect.any(String),
    );
    expect(getUpdateStatus()).toMatchObject({ phase: 'blocked', blocked: { message: NO_SPACE_TEXT } });

    consoleLogSpy.mockRestore();
  });

  it('counts one full disk once, though electron-updater dispatches it twice', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorListener = getRegisteredListener('error');

    // MacUpdater re-emits Squirrel's error, then the download's rejection
    // dispatches it again. A Node write on Windows carries ENOSPC instead.
    errorListener(dittoOutOfSpace());
    errorListener(dittoOutOfSpace());
    errorListener(makeError('write failed', 'ENOSPC'));

    expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
    expect(mocks.reportHandledError).not.toHaveBeenCalled();
    expect(blockedMessages()).toEqual([NO_SPACE_TEXT]);

    consoleLogSpy.mockRestore();
  });

  it('counts a full disk again once a different cause replaced it', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorListener = getRegisteredListener('error');

    errorListener(dittoOutOfSpace());
    errorListener(makeError('Cannot update while running on a read-only volume.'));
    errorListener(dittoOutOfSpace());

    expect(mocks.trackEvent).toHaveBeenCalledTimes(3);
    expect(getUpdateStatus().blocked?.message).toBe(NO_SPACE_TEXT);

    consoleLogSpy.mockRestore();
  });

  it('keeps one blocked state however often the checks rediscover a read-only volume', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const errorListener = getRegisteredListener('error');
    const readOnly = makeError('Cannot update while running on a read-only volume.');
    // Every check rediscovers a permanent condition; DESKTOP-1A produced 11
    // events from one install. It is page state, so each only sets it again.
    errorListener(readOnly);
    errorListener(readOnly);
    errorListener(readOnly);

    // Counted every time - the volume signal is the honest one.
    expect(mocks.trackEvent).toHaveBeenCalledTimes(3);
    expect(new Set(blockedMessages())).toEqual(new Set(['Move Kangentic to Applications to keep it updated.']));
    expect(mocks.reportHandledError).not.toHaveBeenCalled();

    consoleLogSpy.mockRestore();
  });

  // The page shows one blocked reason at a time: the latest cause the updater met.
  it.each([
    ['a denied authorization, then a read-only volume', true],
    ['a read-only volume, then a denied authorization', false],
  ])('shows the latest cause for %s', (_label, denialFirst) => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorListener = getRegisteredListener('error');
    const readOnly = makeError('Cannot update while running on a read-only volume.');
    const denial = authorizationFailure(-60005);

    if (denialFirst) {
      errorListener(denial);
      errorListener(readOnly);
    } else {
      errorListener(readOnly);
      errorListener(denial);
    }

    expect(getUpdateStatus().blocked?.message).toBe(denialFirst
      ? 'Move Kangentic to Applications to keep it updated.'
      : 'macOS needs an administrator to install this update.');
    // Both are still counted, and neither is filed.
    expect(mocks.trackEvent).toHaveBeenCalledTimes(2);
    expect(mocks.reportHandledError).not.toHaveBeenCalled();

    consoleLogSpy.mockRestore();
  });

  it('keeps the blocked state for a window that opens later', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    // On macOS every window can be closed while the app keeps running, and a
    // scheduled check can land in that gap. The status is kept in main, so the
    // next window reads it on load (`updater.getStatus`).
    const destroyed = { isDestroyed: () => true, webContents: { send: mocks.webContentsSend } };
    initUpdater(destroyed as unknown as import('electron').BrowserWindow);
    mocks.webContentsSend.mockClear();

    const errorListener = getRegisteredListener('error');
    const readOnly = makeError('Cannot update while running on a read-only volume.');
    errorListener(readOnly);
    expect(blockedMessages()).toEqual([]);
    expect(getUpdateStatus()).toMatchObject({
      phase: 'blocked',
      blocked: { message: 'Move Kangentic to Applications to keep it updated.' },
    });

    consoleLogSpy.mockRestore();
  });

  it('pushes the blocked state to a window rebuilt via updateUpdaterWindow', () => {
    // rebuildMainWindow() (src/main/index.ts) re-points the updater at a new
    // window through updateUpdaterWindow, NOT initUpdater, so a status change
    // after the rebuild must reach the new window.
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorListener = getRegisteredListener('error');
    const readOnly = makeError('Cannot update while running on a read-only volume.');

    const rebuiltWindowSend = vi.fn();
    const rebuiltWindow = {
      isDestroyed: () => false,
      webContents: { send: rebuiltWindowSend },
    } as unknown as import('electron').BrowserWindow;
    updateUpdaterWindow(rebuiltWindow);

    errorListener(readOnly);
    expect(rebuiltWindowSend).toHaveBeenCalledWith('updater:status', expect.objectContaining({ phase: 'blocked' }));
    expect(blockedMessages()).toEqual([]);

    consoleLogSpy.mockRestore();
  });

  it('counts a host with no dpkg or apt per click, never reports it, and shows the raw error with a download link', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const errorListener = getRegisteredListener('error');
    // The real DESKTOP-R text. DebUpdater.doInstall dispatches it with no code,
    // and quitAndInstall resets its own latch, so each click emits it again.
    const message = 'Neither dpkg nor apt command found. Cannot install .deb package.';
    errorListener(makeError(message));
    errorListener(makeError(message));

    // Counted per click, so "how many installs cannot update" stays answerable.
    expect(mocks.trackEvent).toHaveBeenCalledTimes(2);
    // Never filed: no build of ours can give that host a package manager.
    expect(mocks.reportHandledError).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('[UPDATER] Counting but not reporting a missing package manager:'),
      expect.any(String),
    );
    // The page shows the error word for word, and a way to install by hand.
    expect(new Set(blockedMessages())).toEqual(new Set([message]));
    expect(getUpdateStatus().blocked?.downloadUrl).toBe('https://github.com/Kangentic/kangentic/releases');

    consoleLogSpy.mockRestore();
  });

  describe('a sudo fallback that exits 1 (DESKTOP-44)', () => {
    // The DESKTOP-44 text, verbatim. The command name is the elevator
    // electron-updater picked, so `sudo` means none of the four graphical ones
    // was on PATH. One click produces two of these: dpkg -i, then apt-get -f.
    const SUDO_FALLBACK_MESSAGE = 'Command sudo exited with code 1';
    const NO_ELEVATOR_TEXT = 'No graphical password prompt, such as pkexec, is installed.';

    const probeExit = (exitCode: number, killed = false): Error => {
      const failure = new Error('Command failed: sudo -n true') as Error & { code?: number; killed?: boolean };
      failure.code = exitCode;
      failure.killed = killed;
      return failure;
    };

    beforeEach(() => {
      mocks.execFileAsync.mockReset();
    });

    it('counts it, never reports it, and shows it as blocked when sudo needs a terminal prompt', async () => {
      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      mocks.execFileAsync.mockRejectedValue(probeExit(1));

      const errorListener = getRegisteredListener('error');
      errorListener(makeError(SUDO_FALLBACK_MESSAGE));
      errorListener(makeError(SUDO_FALLBACK_MESSAGE));
      await vi.advanceTimersByTimeAsync(0);

      // The probe is bounded, so a hung sudo cannot hold the failure handler open.
      expect(mocks.execFileAsync).toHaveBeenCalledWith(
        'sudo',
        ['-n', 'true'],
        expect.objectContaining({ timeout: 5_000 }),
      );
      expect(mocks.trackEvent).toHaveBeenCalledTimes(2);
      expect(consoleLogSpy).toHaveBeenCalledWith(
        expect.stringContaining('[UPDATER] Counting but not reporting a sudo fallback that cannot prompt:'),
        expect.any(String),
      );
      // Two failed calls, or two clicks, leave one blocked state.
      expect(new Set(blockedMessages())).toEqual(new Set([NO_ELEVATOR_TEXT]));
      expect(mocks.reportHandledError).not.toHaveBeenCalled();

      consoleLogSpy.mockRestore();
    });

    it('still reports it when sudo -n succeeds, because then the package manager itself failed', async () => {
      mocks.execFileAsync.mockResolvedValue({ stdout: '', stderr: '' });

      const errorListener = getRegisteredListener('error');
      const installFailure = makeError(SUDO_FALLBACK_MESSAGE);
      errorListener(installFailure);
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
      expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
      expect(mocks.reportHandledError).toHaveBeenCalledWith(
        installFailure,
        { source: 'updater', sudo_probe: 'can-elevate' },
        {},
        undefined,
      );
      expect(blockedMessages()).toEqual([]);
    });

    it('still reports it when the probe was killed, since that answers nothing, and says so', async () => {
      mocks.execFileAsync.mockRejectedValue(probeExit(1, true));

      const errorListener = getRegisteredListener('error');
      errorListener(makeError(SUDO_FALLBACK_MESSAGE));
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
      expect(mocks.reportHandledError.mock.calls[0][1]).toEqual({
        source: 'updater',
        sudo_probe: 'unknown',
        sudo_probe_failure: 'timeout',
      });
      expect(blockedMessages()).toEqual([]);
    });

    // DESKTOP-44 on v0.60.0: the gate shipped, the report still came, and it
    // could not say whether sudo worked or the probe got no answer at all.
    it('reports a probe the pty host never answered with sudo_probe unknown and host_unavailable', async () => {
      mocks.execFileAsync.mockRejectedValue(new PtyHostTimeoutError('exec'));

      const errorListener = getRegisteredListener('error');
      const installFailure = makeError(SUDO_FALLBACK_MESSAGE);
      errorListener(installFailure);
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
      expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
      expect(mocks.reportHandledError).toHaveBeenCalledWith(
        installFailure,
        { source: 'updater', sudo_probe: 'unknown', sudo_probe_failure: 'host_unavailable' },
        {},
        undefined,
      );
      // Unchanged for the user: an inconclusive probe shows no notice.
      expect(blockedMessages()).toEqual([]);
    });

    // Chosen shape: two distinct error objects from the same makeError site, so they share a
    // name and first frame (the latch key) but are not the same object (markReported would
    // not be what dedupes them). The probe answers differently each time, so the extra
    // sudo_probe tags differ. If they were part of the latch key, this would report twice.
    it('latches on the error alone, so a different probe answer does not report it again', async () => {
      const errorListener = getRegisteredListener('error');

      mocks.execFileAsync.mockResolvedValueOnce({ stdout: '', stderr: '' });
      errorListener(makeError(SUDO_FALLBACK_MESSAGE));
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
      expect(mocks.reportHandledError.mock.calls[0][1]).toEqual({ source: 'updater', sudo_probe: 'can-elevate' });

      mocks.execFileAsync.mockRejectedValueOnce(probeExit(1, true));
      errorListener(makeError(SUDO_FALLBACK_MESSAGE));
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.execFileAsync).toHaveBeenCalledTimes(2);
      expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
    });

    it('probes once and reports once for two failures in one click on a host whose sudo works', async () => {
      mocks.execFileAsync.mockResolvedValue({ stdout: '', stderr: '' });

      const errorListener = getRegisteredListener('error');
      // Same message from the same makeError call site, so both share a first
      // frame and therefore a dedupe key.
      errorListener(makeError(SUDO_FALLBACK_MESSAGE));
      errorListener(makeError(SUDO_FALLBACK_MESSAGE));
      await vi.advanceTimersByTimeAsync(0);

      // One probe answers both failures, and the second report is deduped.
      expect(mocks.execFileAsync).toHaveBeenCalledTimes(1);
      expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
      expect(mocks.trackEvent).toHaveBeenCalledTimes(2);
    });

    it('runs a fresh probe for a failure that arrives after the first probe settled', async () => {
      // A user can add a sudoers rule mid-run, so a stale answer must not outlive its click.
      mocks.execFileAsync.mockResolvedValue({ stdout: '', stderr: '' });

      const errorListener = getRegisteredListener('error');
      errorListener(makeError(SUDO_FALLBACK_MESSAGE));
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.execFileAsync).toHaveBeenCalledTimes(1);

      errorListener(makeError(SUDO_FALLBACK_MESSAGE));
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.execFileAsync).toHaveBeenCalledTimes(2);
    });

    it('reports a throw on the toast path instead of losing it', async () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const toastFailure = new Error('send failed');
      mocks.execFileAsync.mockRejectedValue(probeExit(1));
      // The blocked status push is the first send after the outer beforeEach.
      mocks.webContentsSend.mockImplementationOnce(() => {
        throw toastFailure;
      });

      const errorListener = getRegisteredListener('error');
      errorListener(makeError(SUDO_FALLBACK_MESSAGE));
      await vi.advanceTimersByTimeAsync(0);

      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Could not classify a sudo install failure'),
        toastFailure,
      );
      expect(mocks.reportHandledError).toHaveBeenCalledWith(toastFailure, { source: 'updater' });

      consoleWarnSpy.mockRestore();
      consoleLogSpy.mockRestore();
    });

    // The blocked page offers the one move that fits what the updater has on disk.
    it('offers the install command when the package is already downloaded', async () => {
      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      mocks.execFileAsync.mockRejectedValue(probeExit(1));
      getRegisteredListener('update-downloaded')({
        version: '0.43.0',
        releaseNotes: '',
        downloadedFile: '/tmp/kangentic_0.43.0_amd64.deb',
      });

      getRegisteredListener('error')(makeError(SUDO_FALLBACK_MESSAGE));
      await vi.advanceTimersByTimeAsync(0);

      expect(getUpdateStatus().phase).toBe('blocked');
      expect(getUpdateStatus().blocked?.installCommand).toBe('sudo apt install /tmp/kangentic_0.43.0_amd64.deb');
      expect(getUpdateStatus().blocked?.downloadUrl).toBeUndefined();

      consoleLogSpy.mockRestore();
    });

    it('offers the release page of the pending version when no package is known', async () => {
      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      mocks.execFileAsync.mockRejectedValue(probeExit(1));
      getRegisteredListener('update-downloaded')({ version: '0.43.0', releaseNotes: '' });

      getRegisteredListener('error')(makeError(SUDO_FALLBACK_MESSAGE));
      await vi.advanceTimersByTimeAsync(0);

      expect(getUpdateStatus().phase).toBe('blocked');
      expect(getUpdateStatus().blocked?.downloadUrl).toMatch(/\/tag\/v0\.43\.0$/);
      expect(getUpdateStatus().blocked?.installCommand).toBeUndefined();

      consoleLogSpy.mockRestore();
    });

    it('never probes for pkexec, whose exit 1 is the package manager failing', async () => {
      const errorListener = getRegisteredListener('error');
      errorListener(makeError('Command pkexec exited with code 1'));
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
      expect(mocks.execFileAsync).not.toHaveBeenCalled();
    });
  });

  it('counts an EAGAIN install failure but does NOT report it to Sentry', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mocks.sanitizeErrorMessage.mockReturnValue('sanitized eagain');

    const errorListener = getRegisteredListener('error');
    // DESKTOP-1B's shape, verbatim. macOS renders EAGAIN through NSError, so
    // the errno never reaches us as a `code` and the six errno branches in
    // isTransientUpdaterError all miss it. U+2019 apostrophe is the real one.
    const eagain = makeError(
      'The operation couldn’t be completed. Resource temporarily unavailable',
    );
    errorListener(eagain);

    expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
    expect(mocks.trackEvent).toHaveBeenCalledWith('app_error', {
      source: 'updater',
      message: 'sanitized eagain',
    });
    expect(mocks.reportHandledError).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('[UPDATER] Counting but not reporting a transient EAGAIN:'),
      expect.any(String),
    );
    // Transient, not permanent: nothing for the user to do, so nothing is said.
    expect(blockedMessages()).toEqual([]);

    consoleLogSpy.mockRestore();
  });

  describe('a downloaded update Squirrel refuses on signature (DESKTOP-2R, DESKTOP-2T)', () => {
    const signatureFailure = (stagingFolder: string): Error => makeError(
      `Code signature at URL file:///Users/dev/Library/Caches/com.kangentic.app.ShipIt/${stagingFolder}/Kangentic.app/`
        + ' did not pass validation: code failed to satisfy specified code requirement(s)',
    );

    beforeEach(() => {
      mocks.readRunningAppSigning.mockReset();
      mocks.readRunningAppSigning.mockResolvedValue('adhoc');
    });

    it('reports every attempt as one issue, tagged with the running copy signing', async () => {
      const errorListener = getRegisteredListener('error');
      errorListener(signatureFailure('update.1VC5jWG'));
      errorListener(signatureFailure('update.Qz8pLr2'));
      await vi.advanceTimersByTimeAsync(0);

      // Counted and reported each time: a release signed by the wrong identity
      // would produce exactly this on every Mac, so it must stay loud.
      expect(mocks.trackEvent).toHaveBeenCalledTimes(2);
      expect(mocks.reportHandledError).toHaveBeenCalledTimes(2);
      const [firstCall, secondCall] = mocks.reportHandledError.mock.calls as unknown as Array<
        [Error, Record<string, string>, Record<string, unknown>, string[]]
      >;
      expect(firstCall[1]).toEqual({ source: 'updater', running_signing: 'adhoc' });
      expect(firstCall[2]).toEqual({});
      // The fingerprint itself, not only that the two calls agree: two calls
      // that both dropped it would agree on undefined.
      expect(firstCall[3]).toEqual(['updater', 'signature-requirement']);
      expect(secondCall[3]).toEqual(firstCall[3]);
      expect(firstCall[0].message).toBe(secondCall[0].message);
      expect(firstCall[0].message).not.toContain('1VC5jWG');

      // The bundle does not change during a run, so codesign runs once.
      expect(mocks.readRunningAppSigning).toHaveBeenCalledTimes(1);
      expect(mocks.readRunningAppSigning.mock.calls[0][0]).toBe('/Applications/Kangentic.app');
      // The committed Team ID is what separates our-team from other-team. A
      // wrong value here labels every copy another team's and toasts our own
      // users, and the stubbed reader above would never notice.
      expect(mocks.readRunningAppSigning.mock.calls[0][1]).toBe(appleTeamId.teamId);
    });

    it('shows one blocked state, with a download link, whatever the checks rediscover', async () => {
      const errorListener = getRegisteredListener('error');
      errorListener(signatureFailure('update.aaaaaaa'));
      errorListener(signatureFailure('update.bbbbbbb'));
      errorListener(signatureFailure('update.ccccccc'));
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.trackEvent).toHaveBeenCalledTimes(3);
      expect(new Set(blockedMessages())).toEqual(new Set(['Download Kangentic again to keep it updated.']));
      expect(getUpdateStatus().blocked?.downloadUrl).toBe('https://github.com/Kangentic/kangentic/releases/latest');
    });

    it('still reports when the signing cannot be read', async () => {
      mocks.readRunningAppSigning.mockRejectedValue(new Error('host gone'));
      getRegisteredListener('error')(signatureFailure('update.1VC5jWG'));
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
      const tags = mocks.reportHandledError.mock.calls[0][1] as unknown as Record<string, string>;
      expect(tags).toEqual({ source: 'updater', running_signing: 'unreadable' });
    });

    const readOnlyFailure = (): Error => makeError('Cannot update while running on a read-only volume.');
    const READ_ONLY_TEXT = 'Move Kangentic to Applications to keep it updated.';
    const SIGNATURE_TEXT = 'Download Kangentic again to keep it updated.';

    // A user on a copy we signed gets a pointless "download again" nag, and a later real read-only warning is lost.
    it('reports but does not block a copy signed by our team, and a later read-only volume still shows', async () => {
      mocks.readRunningAppSigning.mockResolvedValue('our-team');
      getRegisteredListener('error')(signatureFailure('update.1VC5jWG'));
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
      const tags = mocks.reportHandledError.mock.calls[0][1] as unknown as Record<string, string>;
      expect(tags).toEqual({ source: 'updater', running_signing: 'our-team' });
      expect(blockedMessages()).toEqual([]);

      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      getRegisteredListener('error')(readOnlyFailure());
      expect(blockedMessages()).toEqual([READ_ONLY_TEXT]);
      consoleLogSpy.mockRestore();
    });

    // A throwing getPath must not lose the report that tells us a release is refused.
    it('still reports as unreadable when app.getPath throws, with no unhandled rejection', async () => {
      mocks.getPath.mockImplementationOnce(() => { throw new Error('no exe path'); });
      getRegisteredListener('error')(signatureFailure('update.1VC5jWG'));
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.readRunningAppSigning).not.toHaveBeenCalled();
      expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
      const tags = mocks.reportHandledError.mock.calls[0][1] as unknown as Record<string, string>;
      expect(tags).toEqual({ source: 'updater', running_signing: 'unreadable' });
    });

    // A non-English user would be told to act in English, or see a raw descriptor, if the body skipped the translator.
    it('translates the signature and read-only bodies at send time', async () => {
      const marker = (text: unknown): string =>
        typeof text === 'string' ? text : `translated:${(text as { message: string }).message}`;
      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      mocks.translateText.mockImplementationOnce(marker);
      getRegisteredListener('error')(readOnlyFailure());
      expect(blockedMessages()).toEqual([`translated:${READ_ONLY_TEXT}`]);

      mocks.webContentsSend.mockClear();
      mocks.translateText.mockImplementationOnce(marker);
      getRegisteredListener('error')(signatureFailure('update.1VC5jWG'));
      await vi.advanceTimersByTimeAsync(0);
      expect(blockedMessages()).toEqual([`translated:${SIGNATURE_TEXT}`]);

      consoleLogSpy.mockRestore();
    });

    // The page shows one reason at a time, the latest the updater met.
    it('shows the read-only volume after a signature refusal, and files only the refusal', async () => {
      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errorListener = getRegisteredListener('error');
      errorListener(signatureFailure('update.1VC5jWG'));
      await vi.advanceTimersByTimeAsync(0);
      errorListener(readOnlyFailure());

      expect(blockedMessages()).toEqual([SIGNATURE_TEXT, READ_ONLY_TEXT]);
      expect(getUpdateStatus().blocked?.message).toBe(READ_ONLY_TEXT);
      // Only the signature refusal is filed.
      expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
      consoleLogSpy.mockRestore();
    });

    it('shows the signature refusal after a read-only volume, and still files it', async () => {
      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errorListener = getRegisteredListener('error');
      errorListener(readOnlyFailure());
      errorListener(signatureFailure('update.1VC5jWG'));
      await vi.advanceTimersByTimeAsync(0);

      expect(blockedMessages()).toEqual([READ_ONLY_TEXT, SIGNATURE_TEXT]);
      expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
      consoleLogSpy.mockRestore();
    });
  });

  it('counts a prerelease with no matching release but does NOT report it', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mocks.sanitizeErrorMessage.mockReturnValue('sanitized no published versions');
    // The release DESKTOP-17 arrived from.
    mocks.getVersion.mockReturnValue('0.41.0-dev.1');

    const errorListener = getRegisteredListener('error');
    const noVersions = makeError(
      'No published versions on GitHub',
      'ERR_UPDATER_NO_PUBLISHED_VERSIONS',
    );
    errorListener(noVersions);

    expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
    expect(mocks.trackEvent).toHaveBeenCalledWith('app_error', {
      source: 'updater',
      message: 'sanitized no published versions',
    });
    expect(mocks.reportHandledError).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        '[UPDATER] Counting but not reporting a prerelease with no matching release:',
      ),
      expect.any(String),
    );
    // A prerelease build asking for a channel we do not publish is that
    // build's normal state; there is nothing to tell its user.
    expect(blockedMessages()).toEqual([]);

    consoleLogSpy.mockRestore();
  });

  it('STILL reports no-published-versions on a stable build (an empty feed)', () => {
    // The case the DESKTOP-17 gate must not swallow, and the reason the
    // predicate takes the version at all. GitHubProvider throws this same
    // sentence when the Atom feed has no entries, which on a stable build
    // means our releases feed is broken. getVersion is the stable default.
    const errorListener = getRegisteredListener('error');
    const noVersions = makeError(
      'No published versions on GitHub',
      'ERR_UPDATER_NO_PUBLISHED_VERSIONS',
    );
    errorListener(noVersions);

    expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
    expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
    expect(mocks.reportHandledError).toHaveBeenCalledWith(noVersions, { source: 'updater' }, {}, expect.any(Array));
  });

  it('still reports a genuine install failure on a prerelease build', () => {
    // The version conjunct gates ONE message, not the whole handler. A
    // prerelease build must stay as diagnosable as a stable one for
    // everything else.
    mocks.getVersion.mockReturnValue('0.41.0-dev.1');

    const errorListener = getRegisteredListener('error');
    const signatureFailure = makeError(
      'ERR_UPDATER_INVALID_SIGNATURE',
      'ERR_UPDATER_INVALID_SIGNATURE',
    );
    errorListener(signatureFailure);

    expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
    expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
    expect(mocks.reportHandledError).toHaveBeenCalledWith(signatureFailure, { source: 'updater' }, {}, expect.any(Array));
  });

  it('still reports an install failure that came back through the same front-end', () => {
    const errorListener = getRegisteredListener('error');
    // Same front-end name, different exit code: pkexec authorized fine and the
    // package manager underneath it failed, so pkexec handed back that
    // program's own code. The exit-code restriction is what has to do the work
    // here, since the name alone matches. This is the case the gate must NOT
    // swallow.
    const installFailure = makeError('Command pkexec exited with code 1');
    errorListener(installFailure);

    expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
    expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
    // No code, so no custom fingerprint: Sentry groups it by its stack.
    expect(mocks.reportHandledError).toHaveBeenCalledWith(installFailure, { source: 'updater' }, {}, undefined);
  });

  describe('a structural error with no code latches on where it was thrown', () => {
    // Built in two named functions so the first stack frame differs, with the same
    // name and message, which is all a code-less error has to key on.
    function failInCheck(): Error {
      return new Error('Update state is inconsistent');
    }
    function failInInstall(): Error {
      return new Error('Update state is inconsistent');
    }

    it('reports two code-less errors thrown from different places, each with no fingerprint', () => {
      const fromCheck = failInCheck();
      const fromInstall = failInInstall();
      // The premise: nothing but the frame tells them apart.
      expect(fromCheck.message).toBe(fromInstall.message);
      expect(fromCheck.stack?.split('\n')[1]).not.toBe(fromInstall.stack?.split('\n')[1]);

      const errorListener = getRegisteredListener('error');
      errorListener(fromCheck);
      errorListener(fromInstall);

      expect(mocks.reportHandledError).toHaveBeenCalledTimes(2);
      const calls = mocks.reportHandledError.mock.calls as unknown as Array<
        [Error, Record<string, string>, Record<string, unknown>, string[] | undefined]
      >;
      // No code, so no custom fingerprint: Sentry groups each on its own stack.
      expect(calls[0][3]).toBeUndefined();
      expect(calls[1][3]).toBeUndefined();
      expect(calls[0][1]).toEqual({ source: 'updater' });
    });

    it('reports the same code-less error once, however often the scheduled check rediscovers it', () => {
      const errorListener = getRegisteredListener('error');
      const rediscovered = failInCheck();
      errorListener(rediscovered);
      errorListener(rediscovered);
      // A second error from the same place is the same cause.
      errorListener(failInCheck());

      expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
      expect(mocks.reportHandledError.mock.calls[0][3]).toBeUndefined();
    });

    it('keeps a coded error on its name and code, whatever frame threw it', () => {
      const errorListener = getRegisteredListener('error');
      const coded = (): Error => Object.assign(new Error('refused'), { code: 'ERR_UPDATER_X' });
      const otherCoded = (): Error => Object.assign(new Error('refused again'), { code: 'ERR_UPDATER_X' });
      errorListener(coded());
      errorListener(otherCoded());

      expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
      expect(mocks.reportHandledError.mock.calls[0][3]).toEqual(['updater', 'Error', 'ERR_UPDATER_X']);
    });
  });

  it('still reports a feed error with no transient cause (a real broken feed)', () => {
    const errorListener = getRegisteredListener('error');
    // Same wrapper code, but the nested text is a parse failure rather than a
    // network blip. This is the case the new gate must NOT swallow.
    const malformed = makeError(
      'Cannot parse releases feed: Error: Unexpected token < in JSON at position 0',
      'ERR_UPDATER_INVALID_RELEASE_FEED',
    );
    errorListener(malformed);

    expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
    expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
    expect(mocks.reportHandledError).toHaveBeenCalledWith(malformed, { source: 'updater' }, {}, expect.any(Array));
  });

  it('classifies the FIRST download failure, before downloadRetrying is set', async () => {
    // Load-bearing for DESKTOP-1A reaching the user at all. On macOS the
    // read-only error arrives on the download/install path, and gate 1
    // swallows anything that lands while a retry is in flight. It only
    // escapes because MacUpdater's CONSTRUCTOR-registered forward emits
    // synchronously inside the rejecting call, while downloadRetrying is not
    // set until downloadWithRetry's catch runs a microtask later.
    //
    // Emit-then-reject is hand-written here, so what this proves is that OUR
    // handler classifies and notifies given that order, not that upstream
    // produces it. The other half - that the constructor's forward really is
    // registered before doDownloadUpdate's once("error", reject) - is read off
    // the installed MacUpdater.js in updater-error-classifier.test.ts.
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const errorListener = getRegisteredListener('error');
    const readOnly = makeError('Cannot update while running on a read-only volume.');

    mocks.downloadUpdate.mockImplementationOnce(() => {
      // What electron-updater does: emit, then reject with the same error.
      errorListener(readOnly);
      return Promise.reject(readOnly);
    });
    mocks.downloadUpdate.mockResolvedValueOnce(undefined);

    const downloadPromise = downloadWithRetry();
    await vi.advanceTimersByTimeAsync(31_000);
    await downloadPromise;

    // The emit beat the flag, so the error was classified rather than dropped.
    expect(mocks.trackEvent).toHaveBeenCalledTimes(1);
    expect(blockedMessages()).toEqual(['Move Kangentic to Applications to keep it updated.']);

    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('does NOT call trackEvent while checkRetrying is true (in-flight guard)', async () => {
    // Start a check retry cycle. First call rejects, setting checkRetrying=true
    // while the 30-second setTimeout is pending. We assert before advancing.
    mocks.checkForUpdates.mockRejectedValueOnce(makeError('DNS failure'));

    const retryPromise = checkWithRetry();
    // Flush microtasks so the rejection is processed and checkRetrying is set
    // to true before the retry timer starts waiting.
    await vi.advanceTimersByTimeAsync(0);

    const errorListener = getRegisteredListener('error');
    const structuralError = makeError('ERR_UPDATER_INVALID_SIGNATURE', 'ERR_UPDATER_INVALID_SIGNATURE');
    errorListener(structuralError);

    // The in-flight guard returned early - no trackEvent should have fired.
    expect(mocks.trackEvent).not.toHaveBeenCalled();
    expect(mocks.reportHandledError).not.toHaveBeenCalled();

    // Clean up: advance past the retry delay and resolve the pending promise.
    mocks.checkForUpdates.mockResolvedValueOnce(undefined);
    await vi.advanceTimersByTimeAsync(30_000);
    await retryPromise;
  });

  it('does NOT call trackEvent while downloadRetrying is true (in-flight guard)', async () => {
    mocks.downloadUpdate.mockRejectedValueOnce(makeError('ECONNRESET', 'ECONNRESET'));

    const retryPromise = downloadWithRetry();
    await vi.advanceTimersByTimeAsync(0);

    const errorListener = getRegisteredListener('error');
    const structuralError = makeError('ERR_UPDATER_INVALID_SIGNATURE', 'ERR_UPDATER_INVALID_SIGNATURE');
    errorListener(structuralError);

    expect(mocks.trackEvent).not.toHaveBeenCalled();
    expect(mocks.reportHandledError).not.toHaveBeenCalled();

    mocks.downloadUpdate.mockResolvedValueOnce(undefined);
    await vi.advanceTimersByTimeAsync(30_000);
    await retryPromise;
  });
});
