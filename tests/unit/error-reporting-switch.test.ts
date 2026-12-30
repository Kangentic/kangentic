import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ErrorEvent } from '@sentry/electron/main';
import type { PreviousRun } from '../../src/main/analytics/run-uptime';
import { DESCRIPTOR_BUCKETS, DESCRIPTOR_KINDS, UPTIME_BUCKET_LABELS } from '../../src/main/diagnostics/descriptor-table';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const mocks = vi.hoisted(() => {
  const setTagSpy = vi.fn();
  const setContextSpy = vi.fn();
  const setLevelSpy = vi.fn();
  const setFingerprintSpy = vi.fn();
  // The mocked install must be native to the HOST, not always Windows.
  // resolveNativeCrashContext derives the install root with node:path, so on
  // CI's Linux runner path.dirname of a backslash path returns '.', every one
  // of our own images then fails the ownership check, and a real crash is
  // misread as foreign. That is green on Windows and red on CI.
  const executablePath =
    process.platform === 'win32'
      ? 'C:\\Users\\dev\\AppData\\Local\\Programs\\Kangentic\\Kangentic.exe'
      : process.platform === 'darwin'
        ? '/Applications/Kangentic.app/Contents/MacOS/Kangentic'
        : '/opt/Kangentic/kangentic';
  const userDataPath =
    process.platform === 'win32' ? 'C:\\Users\\dev\\AppData\\Roaming\\kangentic' : '/home/dev/.config/kangentic';
  return {
    // setShuttingDown() has no reset, so a real one would leak into every later
    // test. Each test that flips this puts it back.
    shutdownState: { shuttingDown: false },
    electronMock: {
      app: {
        isPackaged: true,
        // beforeSend resolves the install root and the reporting build from
        // these, but only once an event actually carries a minidump.
        getPath: (name: string) => (name === 'exe' ? executablePath : userDataPath),
        getVersion: () => '0.39.0',
      },
    },
    setTagSpy,
    setContextSpy,
    setLevelSpy,
    setFingerprintSpy,
    sentryMock: {
      init: vi.fn(),
      // Stands in for the SDK's factory, so the integrations case below can see
      // which options main passed. The real integration runs in
      // sentry-power-monitor-breadcrumbs.test.ts.
      electronBreadcrumbsIntegration: vi.fn((options: Record<string, unknown>) => ({ name: 'ElectronBreadcrumbs', options })),
      setUser: vi.fn(),
      // Top-level Sentry.setContext, distinct from the scope-level setContextSpy
      // passed into withScope's callback below (used only by reportHandledError's
      // per-error contexts). setHostMemoryContext calls the top-level one.
      setContext: vi.fn(),
      captureException: vi.fn(),
      captureMessage: vi.fn(),
      // The crash notice hook reads the client; each test says what it returns.
      getClient: vi.fn(),
      withScope: vi.fn(
        (
          callback: (scope: {
            setTag: (key: string, value: string) => void;
            setContext: (name: string, value: Record<string, unknown>) => void;
            setLevel: (level: string) => void;
            setFingerprint: (fingerprint: string[]) => void;
          }) => void
        ) => {
          callback({ setTag: setTagSpy, setContext: setContextSpy, setLevel: setLevelSpy, setFingerprint: setFingerprintSpy });
        }
      ),
    },
  };
});

vi.mock('electron', () => ({ app: mocks.electronMock.app }));
vi.mock('@sentry/electron/main', () => mocks.sentryMock);
vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: () => mocks.shutdownState.shuttingDown,
  setShuttingDown: () => {
    mocks.shutdownState.shuttingDown = true;
  },
}));

import {
  beforeSendEvent,
  resolveErrorReportingEnabled,
  SENTRY_STACK_FRAME_LIMIT,
  tagTruncatedStack,
} from '../../src/main/analytics/error-reporting';
import {
  buildMinidump,
  FFPROBE_MODULES,
  HEADLESS_SHELL_MODULES,
  LINUX_APP_MODULES,
  MACOS_APP_MODULES,
  WINDOWS_APP_MODULES,
} from '../fixtures/minidump-fixture';

/** The image list of one of our own crashes, on whichever host runs the suite. */
const OUR_APP_MODULES =
  process.platform === 'win32'
    ? WINDOWS_APP_MODULES
    : process.platform === 'darwin'
      ? MACOS_APP_MODULES
      : LINUX_APP_MODULES;

describe('resolveErrorReportingEnabled', () => {
  it('KANGENTIC_TELEMETRY=0/false is the superset kill switch: disables Sentry regardless of the error-reporting switch', () => {
    expect(resolveErrorReportingEnabled('0', undefined, true)).toBe(false);
    expect(resolveErrorReportingEnabled('false', undefined, true)).toBe(false);
    expect(resolveErrorReportingEnabled('0', '1', true)).toBe(false);
    expect(resolveErrorReportingEnabled('false', 'true', true)).toBe(false);
  });

  it('KANGENTIC_ERROR_REPORTING=0/false disables Sentry alone', () => {
    expect(resolveErrorReportingEnabled(undefined, '0', true)).toBe(false);
    expect(resolveErrorReportingEnabled(undefined, 'false', true)).toBe(false);
    expect(resolveErrorReportingEnabled('1', '0', true)).toBe(false);
  });

  it('KANGENTIC_ERROR_REPORTING=1/true force-enables (dev), unless the superset switch is off', () => {
    expect(resolveErrorReportingEnabled(undefined, '1', false)).toBe(true);
    expect(resolveErrorReportingEnabled(undefined, 'true', false)).toBe(true);
    expect(resolveErrorReportingEnabled('0', '1', false)).toBe(false);
  });

  it('unset inherits the analytics default: telemetry force-on wins, else what the build does by default', () => {
    expect(resolveErrorReportingEnabled('1', undefined, false)).toBe(true);
    expect(resolveErrorReportingEnabled('true', undefined, false)).toBe(true);
    expect(resolveErrorReportingEnabled(undefined, undefined, true)).toBe(true);
    expect(resolveErrorReportingEnabled(undefined, undefined, false)).toBe(false);
  });
});

describe('telemetryOnByDefault', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    { packaged: true, official: true, onByDefault: true },
    { packaged: true, official: false, onByDefault: false },
    { packaged: false, official: true, onByDefault: false },
    { packaged: false, official: false, onByDefault: false },
  ])('is $onByDefault for packaged=$packaged official=$official', async ({ packaged, official, onByDefault }) => {
    vi.stubGlobal('__KANGENTIC_OFFICIAL_BUILD__', official);
    vi.resetModules();
    const { telemetryOnByDefault } = await import('../../src/main/analytics/build-origin');

    expect(telemetryOnByDefault(packaged)).toBe(onByDefault);
  });
});

/** Runs `body` with process.platform reading `platform`, for the one call whose behavior is per platform. */
function onPlatform<T>(platform: NodeJS.Platform, body: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return body();
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
}

/** A descriptor_kinds context holds one bucket per kind and nothing else. The
 *  real listing runs here, so on Windows it reads unavailable and on CI fresh. */
function expectDescriptorKindsContext(context: Record<string, string>): void {
  expect(Object.keys(context).sort()).toEqual([...DESCRIPTOR_KINDS.map((kind) => 'kind_' + kind), 'kinds_at', 'source'].sort());
  for (const kind of DESCRIPTOR_KINDS) expect(DESCRIPTOR_BUCKETS).toContain(context['kind_' + kind]);
  expect(UPTIME_BUCKET_LABELS).toContain(context.kinds_at);
  expect(['fresh', 'cached', 'unavailable']).toContain(context.source);
}

/**
 * `active` (the opt-out promise gate) is module-scoped with no exported
 * reset helper, unlike usage.ts's resetUsageAnalyticsForTests(). Isolating
 * it between cases needs vi.resetModules() + a dynamic re-import per case,
 * the same pattern tests/unit/announcements-init-guard.test.ts uses for its
 * own module-scoped state. The hoisted `mocks.sentryMock` fn instances are
 * stable across resets (same object reference returned by the mock
 * factory), so call history is inspected via those, cleared per test below.
 */
async function importFreshErrorReporting() {
  vi.resetModules();
  return import('../../src/main/analytics/error-reporting');
}

describe('error reporting runtime behavior (module-state gated)', () => {
  const originalTelemetry = process.env.KANGENTIC_TELEMETRY;
  const originalErrorReporting = process.env.KANGENTIC_ERROR_REPORTING;

  beforeEach(() => {
    mocks.sentryMock.init.mockClear();
    mocks.sentryMock.setUser.mockClear();
    mocks.sentryMock.setContext.mockClear();
    mocks.sentryMock.captureException.mockClear();
    mocks.sentryMock.withScope.mockClear();
    mocks.setTagSpy.mockClear();
    mocks.setContextSpy.mockClear();
    mocks.setLevelSpy.mockClear();
    mocks.setFingerprintSpy.mockClear();
    mocks.sentryMock.captureMessage.mockReset();
    mocks.sentryMock.captureException.mockReset();
    mocks.sentryMock.getClient.mockReset();
    mocks.electronMock.app.isPackaged = true;
    delete process.env.KANGENTIC_TELEMETRY;
    // Force the switch ON regardless of packaged state, so initErrorReporting
    // actually activates in every case below unless a test deliberately
    // skips calling it.
    process.env.KANGENTIC_ERROR_REPORTING = '1';
  });

  afterEach(() => {
    if (originalTelemetry === undefined) delete process.env.KANGENTIC_TELEMETRY;
    else process.env.KANGENTIC_TELEMETRY = originalTelemetry;
    if (originalErrorReporting === undefined) delete process.env.KANGENTIC_ERROR_REPORTING;
    else process.env.KANGENTIC_ERROR_REPORTING = originalErrorReporting;
  });

  describe('reportHandledError', () => {
    it('forwards to Sentry.withScope/captureException and sets each provided tag once initErrorReporting ran with the switch ON', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      const error = new Error('spawn failed');
      errorReporting.reportHandledError(error, { source: 'pty', component: 'spawn' });

      expect(mocks.sentryMock.withScope).toHaveBeenCalledTimes(1);
      expect(mocks.sentryMock.captureException).toHaveBeenCalledTimes(1);
      expect(mocks.sentryMock.captureException).toHaveBeenCalledWith(error);
      expect(mocks.setTagSpy).toHaveBeenCalledWith('source', 'pty');
      expect(mocks.setTagSpy).toHaveBeenCalledWith('component', 'spawn');
      // No context was given, so none is set: the SDK would otherwise show an
      // empty block on every handled error.
      expect(mocks.setContextSpy).not.toHaveBeenCalled();
    });

    // Sentry sets a new issue's priority from the level: error is high and
    // emails the owner, warning is medium and does not.
    it('sets the scope level to error by default and to warning when asked', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      errorReporting.reportHandledError(new Error('shown'), { source: 'pty' });
      errorReporting.reportHandledError(new Error('recovered'), { source: 'pty' }, {}, undefined, 'warning');

      expect(mocks.setLevelSpy.mock.calls).toEqual([['error'], ['warning']]);
    });

    it('sets each provided context on the scope alongside the tags (content goes in a context, never a tag)', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      const error = new Error('kangentic-embeddings worker exited repeatedly (exit code 1)');
      errorReporting.reportHandledError(
        error,
        { source: 'utility_process' },
        { utility_process: { exitCode: 1, stderrTail: "Error: Cannot find module 'sharp'" } }
      );

      expect(mocks.sentryMock.captureException).toHaveBeenCalledWith(error);
      expect(mocks.setTagSpy).toHaveBeenCalledWith('source', 'utility_process');
      expect(mocks.setTagSpy).toHaveBeenCalledTimes(1);
      expect(mocks.setContextSpy).toHaveBeenCalledWith('utility_process', {
        exitCode: 1,
        stderrTail: "Error: Cannot find module 'sharp'",
      });
    });

    it('adds a descriptor_table context of fixed buckets to an EMFILE report (Sentry DESKTOP-59)', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      errorReporting.reportHandledError(new Error('EMFILE: open failed'), { source: 'config', errno: 'EMFILE', syscall: 'open' });

      const descriptorCall = mocks.setContextSpy.mock.calls.find(([name]) => name === 'descriptor_table');
      expect(descriptorCall).toBeDefined();
      const context = descriptorCall?.[1] as Record<string, string>;
      expect(Object.keys(context).sort()).toEqual(['at_report', 'descriptor_latest', 'descriptor_peak', 'pty_host_in_main', 'uptime']);
      expect(DESCRIPTOR_BUCKETS).toContain(context.at_report);
      // No probe has started in this test, so its own readings are unknown.
      expect(context.descriptor_latest).toBe('unknown');
      expect(context.descriptor_peak).toBe('unknown');
      expect(UPTIME_BUCKET_LABELS).toContain(context.uptime);
      expect(context.pty_host_in_main).toBe('false');
    });

    it('sends the descriptor table high mark as one fixed info message, grouped by its own fingerprint, with bucket tags only', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      onPlatform('win32', () => errorReporting.reportDescriptorTableHigh({
        descriptor_latest: '2048-4095',
        descriptor_peak: '2048-4095',
        uptime: '4-12h',
        pty_host_in_main: 'true',
      }));

      expect(mocks.sentryMock.captureMessage).toHaveBeenCalledTimes(1);
      expect(mocks.sentryMock.captureMessage).toHaveBeenCalledWith('Main process descriptor table high');
      expect(mocks.setLevelSpy).toHaveBeenCalledWith('info');
      expect(mocks.setFingerprintSpy).toHaveBeenCalledWith(['descriptor-table-high']);
      expect(mocks.setTagSpy.mock.calls).toEqual([
        ['descriptor_latest', '2048-4095'],
        ['descriptor_peak', '2048-4095'],
        ['uptime', '4-12h'],
        ['pty_host_in_main', 'true'],
      ]);
      // Windows has no listing to break down, so it carries no context.
      expect(mocks.setContextSpy).not.toHaveBeenCalled();
    });

    // Sentry DESKTOP-5W: on Linux and macOS the table holds sockets, pipes and
    // kernel objects too, so the high report says which kind filled it.
    it('adds a descriptor_kinds context of fixed buckets to the high report on Linux and macOS', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      onPlatform('linux', () => errorReporting.reportDescriptorTableHigh({
        descriptor_latest: '2048-4095',
        descriptor_peak: '2048-4095',
        uptime: '1-3d',
        pty_host_in_main: 'false',
      }));

      expect(mocks.setContextSpy.mock.calls.map(([name]) => name)).toEqual(['descriptor_kinds']);
      expectDescriptorKindsContext(mocks.setContextSpy.mock.calls[0][1] as Record<string, string>);
    });

    // Sentry DESKTOP-5P: the low-memory census as one fixed info message. Its
    // event is rated (DESKTOP-62), so it sets no context: every spell's buckets
    // reach the scope through setHostMemoryCensusContext instead.
    it('sends the low-memory census as one fixed info message with bucket tags, and says it was sent', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();
      const tags = { census: 'ok', other_same_user_gb: '16-32', mid_board_no_session_gb: '4-8' };

      expect(errorReporting.reportHostMemoryCensus(tags)).toBe(true);

      expect(mocks.sentryMock.captureMessage).toHaveBeenCalledWith('Host memory census at low commit');
      expect(mocks.setLevelSpy).toHaveBeenCalledWith('info');
      expect(mocks.setFingerprintSpy).toHaveBeenCalledWith(['host-memory-census']);
      expect(mocks.setTagSpy.mock.calls).toEqual(Object.entries(tags));
      expect(mocks.sentryMock.setContext).not.toHaveBeenCalledWith('host_memory_census', expect.anything());
    });

    it('keeps a census on the ambient scope without sending an event', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();
      const tags = { census: 'ok', other_same_user_gb: '16-32' };

      errorReporting.setHostMemoryCensusContext(tags);

      expect(mocks.sentryMock.setContext).toHaveBeenCalledWith('host_memory_census', tags);
      expect(mocks.sentryMock.captureMessage).not.toHaveBeenCalled();
    });

    it('sends no census and says so while error reporting is inactive', async () => {
      const errorReporting = await importFreshErrorReporting();
      // initErrorReporting is deliberately not called: an opted-out install.

      expect(errorReporting.reportHostMemoryCensus({ census: 'ok' })).toBe(false);

      expect(mocks.sentryMock.withScope).not.toHaveBeenCalled();
      expect(mocks.sentryMock.captureMessage).not.toHaveBeenCalled();
    });

    it('keeps no census context while error reporting is inactive', async () => {
      const errorReporting = await importFreshErrorReporting();

      errorReporting.setHostMemoryCensusContext({ census: 'ok' });

      expect(mocks.sentryMock.setContext).not.toHaveBeenCalled();
    });

    it('does not throw when the SDK throws while keeping the census context', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();
      mocks.sentryMock.setContext.mockImplementationOnce(() => {
        throw new Error('sentry scope exploded');
      });

      expect(() => errorReporting.setHostMemoryCensusContext({ census: 'ok' })).not.toThrow();
      expect(mocks.sentryMock.setContext).toHaveBeenCalledTimes(1);
    });

    it('adds no descriptor_table context to a report with another errno', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      errorReporting.reportHandledError(new Error('ENOSPC: write failed'), { source: 'config', errno: 'ENOSPC' });

      expect(mocks.setContextSpy).not.toHaveBeenCalled();
    });

    describe('a SQLITE_BUSY report (Sentry DESKTOP-5V)', () => {
      afterEach(() => {
        vi.useRealTimers();
      });

      it('adds a sqlite_busy context of the holder buckets, built when the report is sent', async () => {
        vi.useFakeTimers();
        const errorReporting = await importFreshErrorReporting();
        const holders = await import('../../src/main/diagnostics/sqlite-busy-holders');
        holders.resetRetrievalWriteHolds();
        errorReporting.initErrorReporting();
        holders.recordRetrievalWriteHold(9_800);
        errorReporting.setSqliteBusyContextSource(() => holders.buildSqliteBusyContext('no'));

        expect(errorReporting.reportHandledError(new Error('database is locked'), { source: 'session_handlers', errno: 'SQLITE_BUSY' })).toBe(true);
        vi.advanceTimersByTime(holders.SQLITE_BUSY_REPORT_DELAY_MS);

        expect(mocks.setContextSpy.mock.calls).toEqual([
          ['sqlite_busy', { retrieval_longest_hold: '5-10s', pty_host_held: 'no' }],
        ]);
      });

      // The worker posts a hold when it commits. A report built at the throw, the moment
      // main's busy wait ended, read `none` while the hold that blocked it was still open.
      it('names a retrieval hold that was still open when the report was made and committed after it', async () => {
        vi.useFakeTimers();
        const errorReporting = await importFreshErrorReporting();
        const holders = await import('../../src/main/diagnostics/sqlite-busy-holders');
        holders.resetRetrievalWriteHolds();
        errorReporting.initErrorReporting();
        errorReporting.setSqliteBusyContextSource(() => holders.buildSqliteBusyContext('no'));

        errorReporting.reportHandledError(new Error('database is locked'), { source: 'metrics_snapshot', errno: 'SQLITE_BUSY' });
        expect(mocks.sentryMock.captureException).not.toHaveBeenCalled();
        vi.advanceTimersByTime(2_000);
        holders.recordRetrievalWriteHold(9_800);
        vi.advanceTimersByTime(holders.SQLITE_BUSY_REPORT_DELAY_MS);

        expect(mocks.sentryMock.captureException).toHaveBeenCalledTimes(1);
        expect(mocks.setContextSpy.mock.calls).toEqual([
          ['sqlite_busy', { retrieval_longest_hold: '5-10s', pty_host_held: 'no' }],
        ]);
      });

      // `tagRunState` keeps an event's own tags over its later read at the send, so the
      // run-state tags read when the report is made are the ones that stay.
      it('puts the run-state tags on the event itself, under the caller\'s tags', async () => {
        vi.useFakeTimers();
        const errorReporting = await importFreshErrorReporting();
        const holders = await import('../../src/main/diagnostics/sqlite-busy-holders');
        const runState = await import('../../src/main/analytics/run-state-tags');
        errorReporting.initErrorReporting();
        // The window is visible and focused at the report, then minimized and unfocused at the send.
        let windowMinimized = false;
        let appFocused = true;
        runState.setRunStateSource({
          mainWindow: () => ({ isDestroyed: () => false, isMinimized: () => windowMinimized, isVisible: () => true }),
          appFocused: () => appFocused,
        });
        try {
          const atReport = runState.runStateTags();
          expect(atReport).toMatchObject({ main_window: 'visible', app_focused: 'yes' });

          errorReporting.reportHandledError(new Error('database is locked'), { source: 'metrics_snapshot', errno: 'SQLITE_BUSY' });
          windowMinimized = true;
          appFocused = false;
          expect(runState.runStateTags()).toMatchObject({ main_window: 'minimized', app_focused: 'no' });
          vi.advanceTimersByTime(holders.SQLITE_BUSY_REPORT_DELAY_MS);

          const sentTags = Object.fromEntries(mocks.setTagSpy.mock.calls as Array<[string, string]>);
          expect(sentTags).toMatchObject({ ...atReport, source: 'metrics_snapshot', errno: 'SQLITE_BUSY' });
          expect(sentTags.main_window).toBe('visible');
          expect(sentTags.app_focused).toBe('yes');
        } finally {
          runState.setRunStateSource(null);
        }
      });

      it('lets a caller tag win over a run-state tag of the same key', async () => {
        vi.useFakeTimers();
        const errorReporting = await importFreshErrorReporting();
        const holders = await import('../../src/main/diagnostics/sqlite-busy-holders');
        errorReporting.initErrorReporting();

        errorReporting.reportHandledError(new Error('database is locked'), { source: 'metrics_snapshot', errno: 'SQLITE_BUSY', main_window: 'caller_value' });
        vi.advanceTimersByTime(holders.SQLITE_BUSY_REPORT_DELAY_MS);

        const sentTags = Object.fromEntries(mocks.setTagSpy.mock.calls as Array<[string, string]>);
        expect(sentTags.main_window).toBe('caller_value');
      });

      it('sends without the context when the holder source throws or is unset', async () => {
        vi.useFakeTimers();
        const errorReporting = await importFreshErrorReporting();
        const holders = await import('../../src/main/diagnostics/sqlite-busy-holders');
        errorReporting.initErrorReporting();

        errorReporting.reportHandledError(new Error('database is locked'), { source: 'session_handlers', errno: 'SQLITE_BUSY' });
        errorReporting.setSqliteBusyContextSource(() => { throw new Error('transport gone'); });
        errorReporting.reportHandledError(new Error('database is locked'), { source: 'session_handlers', errno: 'SQLITE_BUSY' });
        vi.advanceTimersByTime(holders.SQLITE_BUSY_REPORT_DELAY_MS);

        expect(mocks.sentryMock.captureException).toHaveBeenCalledTimes(2);
        expect(mocks.setContextSpy).not.toHaveBeenCalled();
      });

      it('does not throw when the SDK throws at the delayed send', async () => {
        vi.useFakeTimers();
        const errorReporting = await importFreshErrorReporting();
        const holders = await import('../../src/main/diagnostics/sqlite-busy-holders');
        errorReporting.initErrorReporting();
        mocks.sentryMock.captureException.mockImplementationOnce(() => {
          throw new Error('sentry transport exploded');
        });

        errorReporting.reportHandledError(new Error('database is locked'), { source: 'metrics_snapshot', errno: 'SQLITE_BUSY' });

        expect(() => vi.advanceTimersByTime(holders.SQLITE_BUSY_REPORT_DELAY_MS)).not.toThrow();
      });

      // A busy global database at startup shows a Retry or Quit dialog, and a Quit inside the
      // delay would drop a report the user saw fail. No other process writes that database.
      it('sends a busy report about the global database at once', async () => {
        vi.useFakeTimers();
        const errorReporting = await importFreshErrorReporting();
        errorReporting.initErrorReporting();

        errorReporting.reportHandledError(new Error('database is locked'), { source: 'db_open', database: 'global', errno: 'SQLITE_BUSY' });

        expect(mocks.sentryMock.captureException).toHaveBeenCalledTimes(1);
      });

      it('leaves every other report synchronous', async () => {
        vi.useFakeTimers();
        const errorReporting = await importFreshErrorReporting();
        errorReporting.initErrorReporting();

        errorReporting.reportHandledError(new Error('ENOSPC: write failed'), { source: 'config', errno: 'ENOSPC' });

        expect(mocks.sentryMock.captureException).toHaveBeenCalledTimes(1);
      });
    });

    it('adds no sqlite_busy context to an EMFILE report', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();
      errorReporting.setSqliteBusyContextSource(() => ({ retrieval_longest_hold: 'none', pty_host_held: 'no' }));

      onPlatform('win32', () => errorReporting.reportHandledError(new Error('EMFILE: open failed'), { source: 'config', errno: 'EMFILE' }));

      expect(mocks.setContextSpy.mock.calls.map(([name]) => name)).toEqual(['descriptor_table']);
    });

    it('adds the descriptor_kinds context beside descriptor_table to an EMFILE report on Linux and macOS', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      onPlatform('darwin', () => errorReporting.reportHandledError(new Error('EMFILE: open failed'), { source: 'config', errno: 'EMFILE' }));

      expect(mocks.setContextSpy.mock.calls.map(([name]) => name)).toEqual(['descriptor_table', 'descriptor_kinds']);
      expectDescriptorKindsContext(mocks.setContextSpy.mock.calls[1][1] as Record<string, string>);
    });

    it('makes ZERO Sentry calls when the module was never initialized (the opt-out promise gate)', async () => {
      const errorReporting = await importFreshErrorReporting();
      // Deliberately do NOT call initErrorReporting() - this is the
      // fresh-module, never-activated state a fully opted-out install stays
      // in for its whole run.
      errorReporting.reportHandledError(new Error('spawn failed'), { source: 'pty' });

      expect(mocks.sentryMock.withScope).not.toHaveBeenCalled();
      expect(mocks.sentryMock.captureException).not.toHaveBeenCalled();
      expect(mocks.setTagSpy).not.toHaveBeenCalled();
    });

    it('drops a UserConfigurationError even when fully active', async () => {
      // A missing agent CLI is the user's environment, not a defect we can ship
      // a fix for, so it is surfaced in-app and counted in usage analytics instead of
      // becoming an un-actionable issue. The exclusion lives inside
      // reportHandledError so every catch site inherits it.
      // Import the error class AFTER importFreshErrorReporting, never before:
      // that helper calls vi.resetModules(), so a class imported first comes
      // from the discarded registry and `instanceof` fails against the copy
      // error-reporting.ts actually holds. Production bundles main into one
      // file, so there is only ever one class there.
      const errorReporting = await importFreshErrorReporting();
      const { UserConfigurationError } = await import(
        '../../src/shared/error-reporting/user-configuration-error'
      );
      errorReporting.initErrorReporting();

      errorReporting.reportHandledError(
        new UserConfigurationError('Codex CLI not found on PATH.'),
        { source: 'spawn', reason: 'resume' },
      );

      expect(mocks.sentryMock.captureException).not.toHaveBeenCalled();
      expect(mocks.setTagSpy).not.toHaveBeenCalled();
    });

    it('drops an AgentCliNotFoundError, the concrete case this exclusion exists for', async () => {
      const errorReporting = await importFreshErrorReporting();
      const { AgentCliNotFoundError } = await import(
        '../../src/main/agent/shared/agent-cli-not-found'
      );
      errorReporting.initErrorReporting();

      errorReporting.reportHandledError(new AgentCliNotFoundError('codex', 'Codex CLI'), {
        source: 'spawn',
        reason: 'resume',
      });

      expect(mocks.sentryMock.captureException).not.toHaveBeenCalled();
    });

    it('still forwards an ordinary spawn failure, so the exclusion is not a blanket mute', async () => {
      // The passthrough half: a genuine engine failure on the same code path
      // must keep reporting. Without this, a broadened predicate would silently
      // blind the whole spawn surface.
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      const error = new Error('worktree is locked');
      errorReporting.reportHandledError(error, { source: 'spawn', reason: 'resume' });

      expect(mocks.sentryMock.captureException).toHaveBeenCalledTimes(1);
      expect(mocks.sentryMock.captureException).toHaveBeenCalledWith(error);
    });
  });

  // #1188: a failure toast says the issue was reported only when this returns true.
  describe('reportHandledError return value', () => {
    it('is true once the report went to Sentry', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();
      expect(errorReporting.reportHandledError(new Error('spawn failed'), { source: 'pty' })).toBe(true);
    });

    it('is false while error reporting is inactive', async () => {
      const errorReporting = await importFreshErrorReporting();
      expect(errorReporting.reportHandledError(new Error('spawn failed'), { source: 'pty' })).toBe(false);
    });

    it('is false for a user configuration error', async () => {
      const errorReporting = await importFreshErrorReporting();
      const { UserConfigurationError } = await import('../../src/shared/error-reporting/user-configuration-error');
      errorReporting.initErrorReporting();
      expect(errorReporting.reportHandledError(new UserConfigurationError('Codex CLI not found on PATH.'), { source: 'spawn' })).toBe(false);
    });

    it('is false, and does not throw, when the SDK call throws', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();
      mocks.sentryMock.captureException.mockImplementationOnce(() => {
        throw new Error('sentry transport exploded');
      });
      let returned: boolean | undefined;
      expect(() => {
        returned = errorReporting.reportHandledError(new Error('spawn failed'), { source: 'pty' });
      }).not.toThrow();
      expect(returned).toBe(false);
    });
  });

  describe('the crash notice hook', () => {
    type AfterSend = (event: unknown, response: unknown) => void;

    it('subscribes to afterSendEvent when init runs with reporting on, and forwards to the holder', async () => {
      const on = vi.fn();
      mocks.sentryMock.getClient.mockReturnValue({ on });
      const errorReporting = await importFreshErrorReporting();
      const { crashNoticeHolder } = await import('../../src/main/analytics/crash-notice');
      errorReporting.initErrorReporting();

      expect(on).toHaveBeenCalledTimes(1);
      expect(on.mock.calls[0][0]).toBe('afterSendEvent');
      const forward = on.mock.calls[0][1] as AfterSend;
      forward(
        { level: 'fatal', contexts: { native_crash: { found_at_startup: true, previous_run_exit: 'abrupt' } } },
        { statusCode: 200 },
      );
      expect(crashNoticeHolder.take()).toEqual({ kind: 'app', crashedAt: null });
    });

    it('does not subscribe when error reporting is off', async () => {
      process.env.KANGENTIC_ERROR_REPORTING = '0';
      const on = vi.fn();
      mocks.sentryMock.getClient.mockReturnValue({ on });
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      expect(on).not.toHaveBeenCalled();
      expect(errorReporting.isErrorReportingActive()).toBe(false);
    });

    it('leaves init active when the client has no on, or there is no client', async () => {
      mocks.sentryMock.getClient.mockReturnValue({});
      const withoutOn = await importFreshErrorReporting();
      expect(() => withoutOn.initErrorReporting()).not.toThrow();
      expect(withoutOn.isErrorReportingActive()).toBe(true);

      mocks.sentryMock.getClient.mockReturnValue(undefined);
      const withoutClient = await importFreshErrorReporting();
      expect(() => withoutClient.initErrorReporting()).not.toThrow();
      expect(withoutClient.isErrorReportingActive()).toBe(true);
    });
  });

  describe('reportHandledMessage', () => {
    it('captures the message at level info with the given tags and fingerprint once active', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      const handedToSentry = errorReporting.reportHandledMessage(
        'Unrecognised artifact domain',
        { artifact_domain: 'example.org', artifact_source: 'agent' },
        ['unrecognised-artifact-domain', 'example.org'],
      );

      expect(handedToSentry).toBe(true);
      expect(mocks.sentryMock.withScope).toHaveBeenCalledTimes(1);
      expect(mocks.setLevelSpy).toHaveBeenCalledWith('info');
      expect(mocks.setTagSpy).toHaveBeenCalledWith('artifact_domain', 'example.org');
      expect(mocks.setTagSpy).toHaveBeenCalledWith('artifact_source', 'agent');
      expect(mocks.setFingerprintSpy).toHaveBeenCalledWith(['unrecognised-artifact-domain', 'example.org']);
      expect(mocks.sentryMock.captureMessage).toHaveBeenCalledTimes(1);
      expect(mocks.sentryMock.captureMessage).toHaveBeenCalledWith('Unrecognised artifact domain');
      expect(mocks.sentryMock.captureException).not.toHaveBeenCalled();
    });

    it('sets no fingerprint when none is given', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      errorReporting.reportHandledMessage('Something happened');

      expect(mocks.sentryMock.captureMessage).toHaveBeenCalledWith('Something happened');
      expect(mocks.setFingerprintSpy).not.toHaveBeenCalled();
    });

    it('makes ZERO Sentry calls while error reporting is inactive', async () => {
      const errorReporting = await importFreshErrorReporting();
      // initErrorReporting is deliberately not called: an opted-out install.
      const handedToSentry = errorReporting.reportHandledMessage('Unrecognised artifact domain', { artifact_domain: 'example.org' }, ['x']);

      expect(handedToSentry).toBe(false);
      expect(mocks.sentryMock.withScope).not.toHaveBeenCalled();
      expect(mocks.sentryMock.captureMessage).not.toHaveBeenCalled();
      expect(mocks.setTagSpy).not.toHaveBeenCalled();
    });

    it('swallows a throw from the SDK instead of cascading into the caller', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();
      mocks.sentryMock.captureMessage.mockImplementationOnce(() => {
        throw new Error('sentry transport exploded');
      });

      expect(() => errorReporting.reportHandledMessage('Unrecognised artifact domain')).not.toThrow();
      expect(mocks.sentryMock.captureMessage).toHaveBeenCalledTimes(1);
    });

    it('says nothing was sent when the SDK throws', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();
      mocks.sentryMock.captureMessage.mockImplementationOnce(() => {
        throw new Error('sentry transport exploded');
      });

      expect(errorReporting.reportHandledMessage('Unrecognised artifact domain')).toBe(false);
    });
  });

  describe('initErrorReporting respects the switch (the state a real opted-out user is actually in)', () => {
    // index.ts always calls initErrorReporting() unconditionally at startup;
    // an opted-out user's real runtime state is "init WAS called, the switch
    // resolved OFF, initErrorReporting bails before touching Sentry.init".
    // That is a different code path than "init was never called" above, and
    // it is the one production actually exercises for an opted-out install.
    it('does not call Sentry.init, active stays false, and reportHandledError stays inert when the superset kill switch is OFF - even in a packaged build', async () => {
      mocks.electronMock.app.isPackaged = true;
      process.env.KANGENTIC_TELEMETRY = '0';

      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      expect(mocks.sentryMock.init).not.toHaveBeenCalled();
      expect(errorReporting.isErrorReportingActive()).toBe(false);

      errorReporting.reportHandledError(new Error('spawn failed'), { source: 'pty' });
      expect(mocks.sentryMock.captureException).not.toHaveBeenCalled();
    });

    it('does not call Sentry.init when KANGENTIC_ERROR_REPORTING alone is OFF', async () => {
      process.env.KANGENTIC_ERROR_REPORTING = '0';

      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      expect(mocks.sentryMock.init).not.toHaveBeenCalled();
      expect(errorReporting.isErrorReportingActive()).toBe(false);
    });
  });

  // GitHub #1401: a copy someone packaged from source reported as a release.
  // The build constant is false under vitest, as it is in such a copy.
  describe('which builds report by default', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('reports from a packaged build our release workflow made, as production', async () => {
      delete process.env.KANGENTIC_ERROR_REPORTING;
      vi.stubGlobal('__KANGENTIC_OFFICIAL_BUILD__', true);

      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      expect(mocks.sentryMock.init).toHaveBeenCalledWith(expect.objectContaining({ environment: 'production' }));
    });

    it.each(['KANGENTIC_TELEMETRY', 'KANGENTIC_ERROR_REPORTING'])('never starts Sentry in that build when %s=0', async (variable) => {
      delete process.env.KANGENTIC_ERROR_REPORTING;
      process.env[variable] = '0';
      vi.stubGlobal('__KANGENTIC_OFFICIAL_BUILD__', true);

      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      expect(mocks.sentryMock.init).not.toHaveBeenCalled();
    });

    it('never starts Sentry in a packaged copy our release workflow did not build', async () => {
      delete process.env.KANGENTIC_ERROR_REPORTING;

      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      expect(mocks.sentryMock.init).not.toHaveBeenCalled();
      expect(errorReporting.isErrorReportingActive()).toBe(false);
    });

    it('marks that copy development when a switch turns reporting on', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      expect(mocks.sentryMock.init).toHaveBeenCalledWith(expect.objectContaining({ environment: 'development' }));
    });
  });

  describe('setErrorReportingUser', () => {
    it('calls Sentry.setUser({ id }) only when active', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();
      errorReporting.setErrorReportingUser('client-abc-123');

      expect(mocks.sentryMock.setUser).toHaveBeenCalledTimes(1);
      expect(mocks.sentryMock.setUser).toHaveBeenCalledWith({ id: 'client-abc-123' });
    });

    it('makes no call when the module was never initialized', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.setErrorReportingUser('client-abc-123');

      expect(mocks.sentryMock.setUser).not.toHaveBeenCalled();
    });
  });

  describe('setHostMemoryContext (Sentry DESKTOP-16)', () => {
    const sample = {
      ts: '2026-09-16T14:24:24.000Z',
      platform: 'win32' as const,
      commitLimitBytes: 96_432_717_824,
      commitRemainingBytes: 2_256_896,
      physicalTotalBytes: 34_060_931_072,
      physicalFreeBytes: 5_005_045_760,
      physicalAvailableBytes: null,
    };

    it('forwards the sample to Sentry.setContext("host_memory", ...) only when active', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();

      errorReporting.setHostMemoryContext(sample);

      expect(mocks.sentryMock.setContext).toHaveBeenCalledTimes(1);
      expect(mocks.sentryMock.setContext).toHaveBeenCalledWith('host_memory', sample);
    });

    it('makes no call when the module was never initialized', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.setHostMemoryContext(sample);

      expect(mocks.sentryMock.setContext).not.toHaveBeenCalled();
    });

    it('swallows a throw from Sentry.setContext instead of propagating - this runs on a 60s timer, so a propagating throw would recur for the life of the process', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();
      mocks.sentryMock.setContext.mockImplementationOnce(() => {
        throw new Error('sentry transport exploded');
      });

      expect(() => errorReporting.setHostMemoryContext(sample)).not.toThrow();
    });
  });

  describe('initErrorReporting Sentry.init option shape', () => {
    it('turns every dataCollection field off, filters MainProcessSession out of integrations, swaps in an ElectronBreadcrumbs that skips speed-limit-change while keeping others, and ignores the known-benign write errors', async () => {
      const errorReporting = await importFreshErrorReporting();
      // Imported after the reset, so it is the same module instance
      // error-reporting.ts just loaded.
      const { keepPowerMonitorBreadcrumb } = await import('../../src/shared/error-reporting/sentry-breadcrumbs');
      mocks.sentryMock.electronBreadcrumbsIntegration.mockClear();
      errorReporting.initErrorReporting();

      expect(mocks.sentryMock.init).toHaveBeenCalledTimes(1);
      const options = mocks.sentryMock.init.mock.calls[0][0] as {
        dataCollection: unknown;
        attachStacktrace: unknown;
        integrations: (defaultIntegrations: Array<{ name: string }>) => Array<{ name: string }>;
        ignoreErrors: Array<string | RegExp>;
      };

      // Spelled out here rather than read back from the shared constant: Sentry 8
      // collects every field left out, so a field that drops off or flips back on
      // has to fail this test, not pass along with the constant.
      expect(options.dataCollection).toEqual({
        userInfo: false,
        cookies: false,
        httpHeaders: { request: false, response: false },
        httpBodies: [],
        urlQueryParams: false,
        graphQL: { document: false, variables: false },
        genAI: { inputs: false, outputs: false },
        mcp: { inputs: false, outputs: false },
        databaseQueryData: false,
        queues: false,
        stackFrameVariables: false,
      });
      // The v7 switch is gone in Sentry 8; passing it would only read as a guard.
      expect(options).not.toHaveProperty('sendDefaultPii');
      // Sentry 8 defaults this to true. The SDK's own process-exit messages
      // would then group by its handler's stack instead of by their message.
      expect(options.attachStacktrace).toBe(false);
      expect(options.ignoreErrors).toContain('write EAGAIN');
      expect(options.ignoreErrors).toContain('write EPIPE');

      const matches = (message: string) =>
        options.ignoreErrors.some((pattern) =>
          typeof pattern === 'string' ? message.includes(pattern) : pattern.test(message),
        );

      // Two shapes carry the same benign EPIPE/EAGAIN write artifact: Node's
      // errnoException (asserted above via the string literals) and a
      // packaged Windows GUI build's uvException, which reads
      // "EPIPE: broken pipe, write" instead. Neither string literal matches
      // that second shape, which is why the two RegExp entries exist.
      expect(matches('EPIPE: broken pipe, write')).toBe(true);
      expect(matches('EAGAIN: resource temporarily unavailable, write')).toBe(true);
      // The errnoException shape must still match through the same helper,
      // so the two shapes coexist rather than one displacing the other.
      expect(matches('write EPIPE')).toBe(true);
      expect(matches('write EAGAIN')).toBe(true);
      // Narrowness guard: a message that merely mentions EPIPE outside the
      // benign stdio-write shape must not match. A loosened pattern like
      // /EPIPE/ would wrongly swallow a real connection error such as this.
      expect(matches('connect EPIPE 127.0.0.1:5432')).toBe(false);

      // The SDK's childProcessIntegration reports every utility-process exit
      // with only the process TYPE, so the event can never say WHICH process
      // died (serviceName/exitCode land in a breadcrumb added after capture).
      // Our own two workers report themselves from their exit handlers instead.
      expect(matches("'Utility' process exited with 'abnormal-exit'")).toBe(true);
      // Scoped to utility processes: renderer crashes come through the SAME
      // integration and array, and must keep reporting.
      expect(matches("'renderer' process exited with 'crashed'")).toBe(false);

      // The same SDK integration's GPU variant (DESKTOP-15): a lone GPU
      // crash Chromium recovers from on its own is un-attributable noise.
      expect(matches("'GPU' process exited with 'abnormal-exit'")).toBe(true);
      // Deliberately narrower than the Utility filter (unanchored, matches
      // any reason): a GPU 'launch-failed' keeps reporting as a backstop,
      // because gpu-health.ts's own next-boot report of the same class
      // cannot be verified to fire when LOG(FATAL) kills the process first.
      // A later broadening to match every GPU reason is a deliberate act,
      // not a silent side effect of some other change.
      expect(matches("'GPU' process exited with 'launch-failed'")).toBe(false);
      expect(matches("'GPU' process exited with 'crashed'")).toBe(false);
      // Our own next-boot self-report must not collide with the filter it
      // exists to replace: no quotes around GPU, so the pattern above cannot
      // match it even loosely.
      expect(matches("GPU process exited repeatedly (reason abnormal-exit, exit code 1)")).toBe(false);

      // The benign-renderer-error registry is spread in, so a pattern added
      // there is filtered here too. The monaco funnel normally swallows these
      // first; this is the backstop for anything that escapes it.
      expect(matches('ruby: trying to pop an empty stack in rule: (unknown)')).toBe(true);
      // Monaco re-throws as `message + '\n\n' + stack`, so the patterns must
      // match a message that carries a stack suffix.
      expect(
        matches('ruby: trying to pop an empty stack in rule: (unknown)\n\n    at kw.tokenizeHeuristically'),
      ).toBe(true);
      expect(matches('TypeError: cannot read properties of undefined')).toBe(false);

      const defaultElectronBreadcrumbs = { name: 'ElectronBreadcrumbs' };
      const syntheticDefaultIntegrations = [
        { name: 'MainProcessSession' },
        { name: 'Console' },
        defaultElectronBreadcrumbs,
        { name: 'FunctionToString' },
      ];
      const filtered = options.integrations(syntheticDefaultIntegrations);
      expect(filtered.map((integration) => integration.name)).toEqual([
        'Console',
        'FunctionToString',
        'ElectronBreadcrumbs',
      ]);
      // The default is replaced, not kept beside a second copy, and the copy
      // skips speed-limit-change through the shared policy's predicate.
      expect(filtered).not.toContain(defaultElectronBreadcrumbs);
      expect(mocks.sentryMock.electronBreadcrumbsIntegration).toHaveBeenCalledWith({
        powerMonitor: keepPowerMonitorBreadcrumb,
      });
    });

    it('installs the shared breadcrumb policy as beforeBreadcrumb', async () => {
      const errorReporting = await importFreshErrorReporting();
      // Imported after the reset, so it is the same module instance
      // error-reporting.ts just loaded.
      const { filterBreadcrumb } = await import('../../src/shared/error-reporting/sentry-breadcrumbs');
      errorReporting.initErrorReporting();

      const options = mocks.sentryMock.init.mock.calls[0][0] as { beforeBreadcrumb: unknown };
      // Console stays in the integrations above on purpose: the tagged lines it
      // records are the triage trail, and this hook is what trims the rest.
      expect(options.beforeBreadcrumb).toBe(filterBreadcrumb);
    });
  });

  /**
   * The native crash class cannot go in ignoreErrors: that matcher reads an
   * event's message and exception value, and a minidump event has neither. What
   * says whether the crash was even ours is in the attached dump, so it is
   * split in beforeSend instead. These cases pin the wiring; the decision
   * itself is covered in tests/unit/native-crash-event.test.ts, and the dump
   * staying off the real envelope in tests/unit/foreign-crash-real-client.test.ts.
   */
  describe('beforeSend, for native crash events', () => {
    type BeforeSend = (
      event: Record<string, unknown>,
      hint: Record<string, unknown>
    ) => Record<string, unknown> | null;

    async function initAndGetBeforeSend(
      initOptions: { previousRun?: PreviousRun | null } = {}
    ): Promise<BeforeSend> {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting(initOptions);
      const options = mocks.sentryMock.init.mock.calls[0][0] as { beforeSend: BeforeSend };
      expect(typeof options.beforeSend).toBe('function');
      return options.beforeSend;
    }

    function minidumpHint(modules: string[], annotations: Record<string, string> = {}, timeDateStamp?: number) {
      return {
        attachments: [
          {
            attachmentType: 'event.minidump',
            filename: 'crash.dmp',
            data: buildMinidump({ modules, simpleAnnotations: annotations, timeDateStamp }),
          },
        ],
      };
    }

    type Attachment = { attachmentType?: string; filename: string };

    function minidumpCount(hint: { attachments?: Attachment[] }): number {
      return (hint.attachments ?? []).filter((attachment) => attachment.attachmentType === 'event.minidump').length;
    }

    it('turns a crash in a process that merely inherited our crash handler into the grouped warning, and keeps its dump off the upload', async () => {
      const beforeSend = await initAndGetBeforeSend();
      const hint = minidumpHint(FFPROBE_MODULES);

      const result = beforeSend(
        { level: 'fatal', platform: 'native', release: 'Kangentic@0.39.0' },
        hint
      );

      expect(result).toMatchObject({
        level: 'warning',
        message: "Foreign process crash reached Kangentic's crash database",
        fingerprint: ['foreign-process-crash'],
        tags: { module: 'ffprobe' },
      });
      // The SDK builds the envelope from this same hint after beforeSend returns.
      expect(minidumpCount(hint)).toBe(0);
    });

    it('keeps our own crash, and its dump, and reattributes it to the build that actually crashed', async () => {
      const beforeSend = await initAndGetBeforeSend();
      const hint = minidumpHint(OUR_APP_MODULES, { _version: '0.38.0' });

      const result = beforeSend(
        { platform: 'native', release: 'Kangentic@0.39.0', breadcrumbs: [{ message: 'later run' }] },
        hint
      );

      expect(result?.release).toBe('Kangentic@0.38.0');
      expect(result?.breadcrumbs).toBeUndefined();
      expect(result?.level).not.toBe('warning');
      expect(minidumpCount(hint)).toBe(1);
    });

    // DESKTOP-W: the previous run's record reaches the startup-found dump only
    // through initErrorReporting's option, which index.ts reads before
    // initRunUptimeTracking overwrites the file. The decision itself is covered in
    // native-crash-event.test.ts; this pins that the record gets there.
    it('judges a startup-found dump against the previous run handed to initErrorReporting', async () => {
      const crashTimeSeconds = Math.floor(Date.parse('2026-11-12T00:30:09.000Z') / 1000);
      const beforeSend = await initAndGetBeforeSend({
        previousRun: { exit: 'clean', uptimeSeconds: 204, lastAliveAt: '2026-11-12T00:30:05.000Z' },
      });
      const hint = minidumpHint(OUR_APP_MODULES, { _version: '0.57.0' }, crashTimeSeconds);

      const result = beforeSend({ level: 'fatal', platform: 'native', release: 'Kangentic@0.57.0' }, hint);

      expect(result?.contexts).toMatchObject({
        native_crash: { found_at_startup: true, quit_begun: true, previous_run_exit: 'clean' },
      });
    });

    // DESKTOP-W: a live crash (the SDK stamps exit.reason) reads quit_begun from
    // the shutdown state that resolveNativeCrashContext wires in.
    it('reports quit_begun from the shutdown state for a live native crash', async () => {
      try {
        const liveEvent = () => ({
          level: 'fatal',
          platform: 'native',
          release: 'Kangentic@0.57.0',
          tags: { 'event.process': 'GPU', 'exit.reason': 'crashed' },
        });

        mocks.shutdownState.shuttingDown = true;
        const quittingBeforeSend = await initAndGetBeforeSend();
        const quitting = quittingBeforeSend(liveEvent(), minidumpHint(OUR_APP_MODULES, { _version: '0.57.0' }));
        expect(quitting?.contexts).toMatchObject({ native_crash: { found_at_startup: false, quit_begun: true } });

        mocks.shutdownState.shuttingDown = false;
        mocks.sentryMock.init.mockClear();
        const runningBeforeSend = await initAndGetBeforeSend();
        const running = runningBeforeSend(liveEvent(), minidumpHint(OUR_APP_MODULES, { _version: '0.57.0' }));
        expect(running?.contexts).toMatchObject({ native_crash: { found_at_startup: false, quit_begun: false } });
      } finally {
        mocks.shutdownState.shuttingDown = false;
      }
    });

    // A Browser pane page runs as Kangentic.exe, so its dump reads as ours, but its content is the
    // user's page. The SDK stamps it through getRendererName (renderer-classification.ts).
    it('reduces a Browser pane page crash to a warning without the page, and keeps its dump off the upload', async () => {
      const beforeSend = await initAndGetBeforeSend();
      const hint = minidumpHint(OUR_APP_MODULES, { _version: '0.39.0' });
      const guestCrash = {
        level: 'fatal',
        platform: 'native',
        release: 'Kangentic@0.39.0',
        tags: { 'event.process': 'browser-guest', 'exit.reason': 'oom' },
        exception: {
          values: [{ type: 'OutOfMemoryError', value: 'Renderer reached heap limit', stacktrace: { frames: [{ function: 'leakyDevAppLoop' }] } }],
        },
        contexts: {
          electron: {
            crashed_url: 'https://intranet.example/private/report?id=42',
            details: { reason: 'oom', exitCode: -536870904 },
            'crashpad.url-chunk': 'https://intranet.example/private/report?id=42',
            'crashpad.process_type': 'renderer',
          },
        },
      };

      const result = beforeSend(guestCrash, hint);

      expect(result).toMatchObject({
        level: 'warning',
        message: 'A Browser pane page crashed',
        fingerprint: ['browser-guest-crash', 'oom'],
        tags: { 'event.process': 'browser-guest', 'exit.reason': 'oom' },
      });
      expect(result?.exception).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('intranet.example');
      expect(JSON.stringify(result)).not.toContain('leakyDevAppLoop');
      // The exit reason and code survive, so the warning still says how the page died.
      expect((result?.contexts as { electron: { details: unknown } }).electron.details).toEqual({
        reason: 'oom',
        exitCode: -536870904,
      });
      expect(minidumpCount(hint)).toBe(0);
    });

    // The viewer is our page drawing an artifact, so its crash is told apart and still drops the content.
    it('files an artifact viewer crash under its own title, without the page or its dump', async () => {
      const beforeSend = await initAndGetBeforeSend();
      const hint = minidumpHint(OUR_APP_MODULES, { _version: '0.39.0' });
      const viewerCrash = {
        level: 'fatal',
        platform: 'native',
        release: 'Kangentic@0.39.0',
        tags: { 'event.environment': 'native', 'event.process': 'artifact-viewer', 'exit.reason': 'oom' },
        exception: {
          values: [{ type: 'OutOfMemoryError', value: 'Renderer reached heap limit', stacktrace: { frames: [{ function: 'drawAcmeBilling' }] } }],
        },
        contexts: {
          electron: {
            crashed_url: 'http://127.0.0.1:51234/viewer/index.html?token=abcdef',
            details: { reason: 'oom', exitCode: -536870904 },
            'crashpad.process_type': 'renderer',
          },
        },
      };

      const result = beforeSend(viewerCrash, hint);

      expect(result).toMatchObject({
        level: 'warning',
        message: 'An artifact viewer page crashed',
        fingerprint: ['artifact-viewer-crash', 'oom'],
        tags: { 'event.process': 'artifact-viewer', 'exit.reason': 'oom' },
      });
      expect(result?.exception).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('127.0.0.1');
      expect(JSON.stringify(result)).not.toContain('drawAcmeBilling');
      expect(minidumpCount(hint)).toBe(0);
    });

    it('leaves our own renderer crash, its stack, and its dump alone', async () => {
      const beforeSend = await initAndGetBeforeSend();
      const hint = minidumpHint(OUR_APP_MODULES, { _version: '0.39.0' });
      const ownRendererCrash = {
        level: 'fatal',
        platform: 'native',
        release: 'Kangentic@0.39.0',
        tags: { 'event.process': 'renderer', 'exit.reason': 'oom' },
        exception: { values: [{ type: 'OutOfMemoryError', value: 'Renderer reached heap limit' }] },
      };

      const result = beforeSend(ownRendererCrash, hint);

      expect(result?.level).toBe('fatal');
      expect(result?.exception).toBeDefined();
      expect(minidumpCount(hint)).toBe(1);
    });

    // initErrorReporting sets getRendererName, which our own windows answer with undefined. The SDK's
    // live renderer-crash path turns that into 'unknown' (not 'renderer'), so a crash of our own UI
    // would otherwise land in the issue stream under event.process 'unknown', the tag a dump with
    // unreadable annotations gets. The dump's process_type annotation (copied into contexts.electron
    // under 'crashpad.') still says renderer, and beforeSend puts the tag back. This is the SDK's
    // own event shape, not one derived from the code under test; sentry-guest-crash-contract.test.ts
    // pins each SDK fact it rests on.
    it('tags our own window renderer crash renderer again when the SDK stamped it unknown, and keeps the event and its dump', async () => {
      const beforeSend = await initAndGetBeforeSend();
      const hint = minidumpHint(OUR_APP_MODULES, { _version: '0.39.0' });
      const ownWindowCrash = {
        level: 'fatal',
        platform: 'native',
        release: 'Kangentic@0.39.0',
        tags: { 'event.environment': 'native', 'event.process': 'unknown', 'exit.reason': 'crashed' },
        contexts: {
          electron: {
            details: { reason: 'crashed', exitCode: -1073741819 },
            'crashpad.process_type': 'renderer',
          },
        },
      };

      const result = beforeSend(ownWindowCrash, hint);

      expect(result).toMatchObject({
        level: 'fatal',
        tags: { 'event.environment': 'native', 'event.process': 'renderer', 'exit.reason': 'crashed' },
      });
      expect(result?.message).toBeUndefined();
      expect(minidumpCount(hint)).toBe(1);
    });

    it('tags it renderer again even when no dump rode along to read, since the tag does not depend on one', async () => {
      const beforeSend = await initAndGetBeforeSend();
      const ownWindowCrash = {
        level: 'fatal',
        platform: 'native',
        tags: { 'event.environment': 'native', 'event.process': 'unknown', 'exit.reason': 'crashed' },
        contexts: { electron: { 'crashpad.process_type': 'renderer' } },
      };

      const result = beforeSend(ownWindowCrash, {});

      expect((result?.tags as Record<string, string>)['event.process']).toBe('renderer');
    });

    it('leaves a crash tagged unknown alone when the dump does not say renderer, as for DESKTOP-E', async () => {
      const beforeSend = await initAndGetBeforeSend();
      const hint = minidumpHint(OUR_APP_MODULES, { _version: '0.39.0' });
      const unreadableAnnotationsCrash = {
        level: 'fatal',
        platform: 'native',
        release: 'Kangentic@0.39.0',
        tags: { 'event.environment': 'native', 'event.process': 'unknown', 'exit.reason': 'crashed' },
      };

      const result = beforeSend(unreadableAnnotationsCrash, hint);

      expect((result?.tags as Record<string, string>)['event.process']).toBe('unknown');
      expect(minidumpCount(hint)).toBe(1);
    });

    // The same event shape as the own-window case above, down to the native environment tag and a
    // renderer process_type annotation (a guest is a renderer too), changing only the name the SDK
    // got from getRendererName. A guest is a user's page: it is reduced, never put back as our own.
    it('still reduces a Browser pane page crash to its warning and never tags it renderer, though its dump says renderer', async () => {
      const beforeSend = await initAndGetBeforeSend();
      const hint = minidumpHint(OUR_APP_MODULES, { _version: '0.39.0' });
      const guestCrash = {
        level: 'fatal',
        platform: 'native',
        release: 'Kangentic@0.39.0',
        tags: { 'event.environment': 'native', 'event.process': 'browser-guest', 'exit.reason': 'crashed' },
        contexts: {
          electron: {
            crashed_url: 'https://intranet.example/private/report?id=42',
            details: { reason: 'crashed', exitCode: -1073741819 },
            'crashpad.process_type': 'renderer',
          },
        },
      };

      const result = beforeSend(guestCrash, hint);

      expect(result).toMatchObject({
        level: 'warning',
        message: 'A Browser pane page crashed',
        fingerprint: ['browser-guest-crash', 'crashed'],
        tags: { 'event.process': 'browser-guest' },
      });
      expect(JSON.stringify(result)).not.toContain('intranet.example');
      // The scrub took the annotation the restore would have read, along with the rest.
      expect((result?.contexts as { electron: Record<string, unknown> }).electron['crashpad.process_type']).toBeUndefined();
      expect(minidumpCount(hint)).toBe(0);
    });

    it('names Browser pane renderers for the SDK, and drops their un-attributable exit messages', async () => {
      const errorReporting = await importFreshErrorReporting();
      errorReporting.initErrorReporting();
      const options = mocks.sentryMock.init.mock.calls[0][0] as {
        getRendererName: (contents: { id: number; getType: () => string }) => string | undefined;
        ignoreErrors: Array<string | RegExp>;
      };
      expect(options.getRendererName({ id: 1, getType: () => 'webview' })).toBe('browser-guest');
      expect(options.getRendererName({ id: 2, getType: () => 'window' })).toBeUndefined();

      const matches = (message: string) =>
        options.ignoreErrors.some((pattern) => (typeof pattern === 'string' ? message.includes(pattern) : pattern.test(message)));
      expect(matches("'browser-guest' process exited with 'abnormal-exit'")).toBe(true);
      expect(matches("'artifact-viewer' process exited with 'abnormal-exit'")).toBe(true);
      // Our own renderer's exit keeps reporting, as before.
      expect(matches("'renderer' process exited with 'crashed'")).toBe(false);
    });

    it('leaves a live-reported error alone: it carries no minidump', async () => {
      const beforeSend = await initAndGetBeforeSend();
      const liveError = {
        release: 'Kangentic@0.39.0',
        breadcrumbs: [{ message: 'the crashed session own trail' }],
        exception: { values: [{ type: 'TypeError', value: 'boom' }] },
      };

      // DESKTOP-J's shape: mechanism generic, its own breadcrumbs, correct tag.
      expect(beforeSend(liveError, {})).toBe(liveError);
      expect(liveError.breadcrumbs).toHaveLength(1);
    });

    it('keeps the event and its dump when the dump cannot be read, so a parser fault cannot delete the stream', async () => {
      const beforeSend = await initAndGetBeforeSend();
      const event = { platform: 'native', release: 'Kangentic@0.39.0' };
      const hint = {
        attachments: [
          { attachmentType: 'event.minidump', filename: 'crash.dmp', data: Buffer.alloc(20000, 0x5a) },
        ],
      };

      const result = beforeSend(event, hint);

      expect(result).toBe(event);
      expect(minidumpCount(hint)).toBe(1);
    });

    it('finds the minidump among several attachments, including one that carries no attachmentType at all, and removes only the dump', async () => {
      // Sentry's other attachment kinds (view-hierarchy, screenshots) do not
      // all carry an attachmentType, and the minidump is not always first in
      // the array. This pins the .find() picking the RIGHT one by type, not
      // by position or by "has Uint8Array data", and the removal leaving the
      // others in place.
      const beforeSend = await initAndGetBeforeSend();
      const hint = {
        attachments: [
          { filename: 'view-hierarchy.json', data: new Uint8Array([1, 2, 3]) },
          { attachmentType: 'event.screenshot', filename: 'screenshot.png', data: new Uint8Array([4, 5, 6]) },
          { attachmentType: 'event.minidump', filename: 'crash.dmp', data: buildMinidump({ modules: FFPROBE_MODULES }) },
        ],
      };

      const result = beforeSend({ platform: 'native', release: 'Kangentic@0.39.0' }, hint);

      expect(result).toMatchObject({ level: 'warning', tags: { module: 'ffprobe' } });
      expect(hint.attachments.map((attachment) => attachment.filename)).toEqual([
        'view-hierarchy.json',
        'screenshot.png',
      ]);
    });

    it('removes EVERY event.minidump attachment on a foreign crash, not only the one .find() read for identity, and leaves the non-minidump attachment alone', async () => {
      // filterNativeCrashEvent reads identity from the first dump only, but no
      // dump may survive a foreign decision. A filter keyed on the single
      // reference .find() returned would leave the second dump in place.
      const beforeSend = await initAndGetBeforeSend();
      const hint = {
        attachments: [
          { attachmentType: 'event.minidump', filename: 'crash.dmp', data: buildMinidump({ modules: FFPROBE_MODULES }) },
          { attachmentType: 'event.minidump', filename: 'crash-2.dmp', data: buildMinidump({ modules: HEADLESS_SHELL_MODULES }) },
          { attachmentType: 'event.screenshot', filename: 'screenshot.png', data: new Uint8Array([4, 5, 6]) },
        ],
      };

      const result = beforeSend({ platform: 'native', release: 'Kangentic@0.39.0' }, hint);

      expect(result).toMatchObject({ level: 'warning', tags: { module: 'ffprobe' } });
      expect(minidumpCount(hint)).toBe(0);
      expect(hint.attachments.map((attachment) => attachment.filename)).toEqual(['screenshot.png']);
    });

    it('tags a frame-capped stack through the REAL Sentry.init() wiring, not only via a direct import of beforeSendEvent', async () => {
      // Every other case in this describe block would stay green even if
      // initErrorReporting() pointed `beforeSend` back at plain
      // filterNativeCrashEvent - none of them touch tagging, and
      // tagTruncatedStack/beforeSendEvent are separate exports nothing here
      // calls. Going through initAndGetBeforeSend (the function Sentry.init
      // actually received) is what makes reverting that one line in
      // initErrorReporting() go red.
      const beforeSend = await initAndGetBeforeSend();

      const cappedStackEvent = {
        exception: {
          values: [
            {
              type: 'Error',
              value: 'Illegal value for lineNumber',
              stacktrace: {
                frames: Array.from({ length: SENTRY_STACK_FRAME_LIMIT }, (_unused, index) => ({
                  filename: 'node_modules/monaco-editor/esm/vs/editor/common/model/textModel.js',
                  function: `frame${index}`,
                  in_app: false,
                })),
              },
            },
          ],
        },
      };

      const result = beforeSend(cappedStackEvent, {});
      const tags = (result as { tags?: Record<string, string> } | null)?.tags;

      expect(tags?.stack_truncated).toBe('true');
    });

    it('rewrites this machine\'s home directory through the REAL Sentry.init() wiring, not only via a direct import of beforeSendEvent', async () => {
      // The direct-import cases at the end of this file stay green if
      // initErrorReporting() were pointed at a hand-rolled chain that tags and
      // splits but forgets the redaction. Only the function Sentry.init actually
      // received can catch that. The path comes from the real os.homedir(), which
      // is exactly what the rewrite matches, so no personal path is hardcoded.
      const beforeSend = await initAndGetBeforeSend();
      const homePath = path.join(os.homedir(), 'project', 'file.js');

      const result = beforeSend(
        {
          exception: { values: [{ type: 'Error', value: `Illegal value in ${homePath}` }] },
          tags: { source: 'diff_viewer' },
        },
        {}
      ) as ErrorEvent | null;

      const exceptionValue = result?.exception?.values?.[0].value;
      expect(exceptionValue).not.toContain(os.homedir());
      expect(exceptionValue).toContain('~');
      expect(result?.tags?.source).toBe('diff_viewer');
    });

    it('scrubs a home path in a field the foreign-crash rewrite KEEPS, and still removes the dump', async () => {
      // toForeignCrashWarning keeps the tags (minus event.process and exit.reason)
      // and the non-crashpad contexts. A home path in either survives the split
      // and must be rewritten after it. Removing the dump stays the split's job:
      // the redaction pass must not disturb the hint.
      const beforeSend = await initAndGetBeforeSend();
      const hint = minidumpHint(FFPROBE_MODULES);
      const homePath = path.join(os.homedir(), 'project');

      const result = beforeSend(
        {
          level: 'fatal',
          platform: 'native',
          release: 'Kangentic@0.39.0',
          tags: { working_directory: homePath },
          contexts: { app: { app_path: homePath } },
        },
        hint
      ) as ErrorEvent | null;

      expect(result).toMatchObject({
        level: 'warning',
        fingerprint: ['foreign-process-crash'],
        tags: { module: 'ffprobe' },
      });
      expect(result?.tags?.working_directory).not.toContain(os.homedir());
      expect(result?.tags?.working_directory).toContain('~');
      expect((result?.contexts?.app as { app_path: string }).app_path).not.toContain(os.homedir());
      expect(minidumpCount(hint)).toBe(0);
    });

    it('still returns the event when a value inside it throws on read, with the fields before it already scrubbed', async () => {
      // A throwing beforeSend makes the SDK drop the event, so the redaction
      // pass failing must surface as a half-scrubbed event, never as a lost one.
      const beforeSend = await initAndGetBeforeSend();
      const hostile = {};
      Object.defineProperty(hostile, 'boom', {
        enumerable: true,
        get() {
          throw new Error('getter exploded');
        },
      });
      const event = { message: `failed in ${os.homedir()}`, extra: hostile };

      let result: Record<string, unknown> | null = null;
      expect(() => {
        result = beforeSend(event, {});
      }).not.toThrow();

      expect(result).toBe(event);
      expect(event.message).toBe('failed in ~');
    });

    it('rewrites a registered project root on another drive through the REAL Sentry.init() wiring (DESKTOP-21)', async () => {
      // A project off the home directory's drive was out of the home rewrite's
      // reach, so a spawn's session directory reached Sentry whole. The ledger
      // is imported AFTER initAndGetBeforeSend's module reset, so this writes
      // the same instance the hook reads.
      const beforeSend = await initAndGetBeforeSend();
      const { rememberProjectRoots } = await import('../../src/main/shared/project-roots');
      rememberProjectRoots(['D:\\work\\client-app']);
      const sessionDirectory = 'D:\\work\\client-app\\.kangentic\\sessions\\abc';

      const result = beforeSend(
        {
          exception: {
            values: [{ type: 'Error', value: `Cannot create session directory at ${sessionDirectory}: ENOSPC` }],
          },
          tags: { source: 'spawn' },
        },
        {}
      ) as ErrorEvent | null;

      const exceptionValue = result?.exception?.values?.[0].value;
      expect(exceptionValue).not.toContain('client-app');
      expect(exceptionValue).toContain('[project]\\.kangentic\\sessions\\abc');
      expect(result?.tags?.source).toBe('spawn');
    });
  });
});

/**
 * The GPU and Utility `ignoreErrors` entries both match a third-party SDK's
 * message template by hand, so either goes quietly blind if @sentry/electron
 * reformats it or changes which reasons it captures by default. Every
 * hand-written case above would stay green through either change. This reads
 * the installed package and fails instead - the same trap
 * updater-error-classifier.test.ts's "against the installed electron-updater
 * source" block exists for.
 */
describe('against the installed @sentry/electron source', () => {
  const requireFromTest = createRequire(import.meta.url);
  // The package's `exports` map only publishes the `main` entry point itself
  // (the subpath error-reporting.ts imports), not the integrations/ folder
  // underneath it - so resolve relative to that entry's directory instead of
  // requiring the internal file directly.
  const mainEntryDir = path.dirname(requireFromTest.resolve('@sentry/electron/main'));
  const childProcessSource = fs.readFileSync(
    path.join(mainEntryDir, 'integrations', 'child-process.js'),
    'utf-8',
  );

  it('still formats the message as `\'<process>\' process exited with \'<reason>\'`, the shape both filters match', () => {
    expect(childProcessSource).toContain(
      "const message = `'${process}' process exited with '${reason}'`;",
    );
  });

  it('still captures exactly abnormal-exit, launch-failed, and integrity-failure by default', () => {
    const eventsMatch = /events:\s*\[([^\]]*)\]/.exec(childProcessSource);
    expect(eventsMatch).not.toBeNull();
    const capturedReasons = (eventsMatch as RegExpExecArray)[1]
      .split(',')
      .map((entry) => entry.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);

    // If this ever fails because a new reason was added, the ignoreErrors
    // filter above needs a deliberate decision about that reason too, not a
    // silent pass-through - see error-reporting.ts's comment on why the GPU
    // filter is scoped to 'abnormal-exit' alone.
    expect(capturedReasons.sort()).toEqual(['abnormal-exit', 'integrity-failure', 'launch-failed']);
  });
});

/**
 * SENTRY_STACK_FRAME_LIMIT is a hand-copied duplicate of the number the SDK
 * itself enforces, not a value this project controls. A dependency bump that
 * moves the real cap would leave every other test in this file green - they
 * all derive their frame counts from our own constant - while the tag it
 * drives quietly stopped meaning the SDK's actual cap. This runs the installed
 * parser and compares what it keeps to the imported constant, rather than
 * asserting a bare literal 50, so a failure states the coupling instead of
 * just restating the magic number: it means SENTRY_STACK_FRAME_LIMIT must be
 * updated to the new upstream number, not that this test is wrong.
 */
describe('SENTRY_STACK_FRAME_LIMIT against the installed Sentry SDK', () => {
  const requireFromTest = createRequire(import.meta.url);

  it("still matches the frames @sentry/core's parser keeps, which is the array this code counts", () => {
    // @sentry/node's defaultStackParser is core's createStackParser over the
    // node line parser, the one main's events go through. Running it on a
    // stack deeper than any plausible cap reads the cap off real code; the
    // file that used to hold the constant (build/cjs/utils/stacktrace.js) went
    // away when core moved to a rolldown build in 11.13.0. @sentry/node is not a
    // direct dependency, so it resolves from @sentry/electron's own install:
    // that is the copy main ships, wherever npm places it.
    const requireFromSentryElectron = createRequire(requireFromTest.resolve('@sentry/electron/main'));
    const { defaultStackParser } = requireFromSentryElectron('@sentry/node') as typeof import('@sentry/node');
    const stackDepth = SENTRY_STACK_FRAME_LIMIT * 3;
    const stack = ['Error: deep'];
    for (let frameIndex = 0; frameIndex < stackDepth; frameIndex++) {
      stack.push(`    at frame${frameIndex} (/app/src/module${frameIndex}.js:${frameIndex + 1}:5)`);
    }

    const parsedFrames = defaultStackParser(stack.join('\n'));

    expect(parsedFrames.length).toBe(SENTRY_STACK_FRAME_LIMIT);
    // The parser keeps the innermost frames and drops the outer ones, which is
    // what the truncation tag below tells the reader.
    expect(parsedFrames[parsedFrames.length - 1].function).toBe('frame0');
  });

  // The other half of the cap, and the lesser one: @sentry/core's parser above
  // is what actually slices the frames array this code counts, so it is the
  // load-bearing pin. This one catches an upstream that moved only the capture
  // depth.
  it("still matches @sentry/browser's globalHandlers Error.stackTraceLimit", () => {
    // Derived from the resolved entry's own directory rather than a
    // hardcoded dev/prod path, so this follows whichever build condition
    // Node actually selected for @sentry/browser instead of guessing at it.
    const browserEntryDir = path.dirname(requireFromTest.resolve('@sentry/browser'));
    const globalHandlersSource = fs.readFileSync(
      path.join(browserEntryDir, 'integrations', 'globalhandlers.js'),
      'utf-8',
    );

    const limitMatch = /Error\.stackTraceLimit = (\d+);/.exec(globalHandlersSource);
    expect(limitMatch).not.toBeNull();
    const installedLimit = Number((limitMatch as RegExpExecArray)[1]);

    expect(installedLimit).toBe(SENTRY_STACK_FRAME_LIMIT);
  });
});

/**
 * The SDK parses a V8 stack innermost-first and stops at 50 frames, so an event
 * that hits the cap has lost its OUTER frames: the app code that called into
 * the library and the timer it ran under. Such an event reads as a pure
 * third-party failure with no in-app frame, which is exactly how DESKTOP-19's
 * six events read. The tag makes "no app frames survived" distinguishable from
 * "no app frames".
 */
describe('tagTruncatedStack', () => {
  function eventWithFrameCount(frameCount: number): ErrorEvent {
    return {
      exception: {
        values: [
          {
            type: 'Error',
            value: 'Illegal value for lineNumber',
            stacktrace: {
              frames: Array.from({ length: frameCount }, (_unused, index) => ({
                filename: 'node_modules/monaco-editor/esm/vs/editor/common/model/textModel.js',
                function: `frame${index}`,
                in_app: false,
              })),
            },
          },
        ],
      },
    };
  }

  it('tags an event whose stack sits exactly on the SDK frame cap', () => {
    const tagged = tagTruncatedStack(eventWithFrameCount(SENTRY_STACK_FRAME_LIMIT));
    expect(tagged.tags?.stack_truncated).toBe('true');
  });

  it('leaves a shorter stack untagged, so the tag means truncation and not merely "deep"', () => {
    const tagged = tagTruncatedStack(eventWithFrameCount(SENTRY_STACK_FRAME_LIMIT - 1));
    expect(tagged.tags?.stack_truncated).toBeUndefined();
  });

  it('leaves an event with no exception values untouched', () => {
    const event: ErrorEvent = { message: 'no stack here' };
    expect(tagTruncatedStack(event).tags?.stack_truncated).toBeUndefined();
  });

  it('preserves tags the event already carried', () => {
    const event = eventWithFrameCount(SENTRY_STACK_FRAME_LIMIT);
    event.tags = { source: 'pty_spawn' };
    const tagged = tagTruncatedStack(event);
    expect(tagged.tags?.source).toBe('pty_spawn');
    expect(tagged.tags?.stack_truncated).toBe('true');
  });

  it('beforeSendEvent tags a capped stack and still returns the event', () => {
    const returned = beforeSendEvent(eventWithFrameCount(SENTRY_STACK_FRAME_LIMIT), {});
    expect(returned).not.toBeNull();
    expect(returned?.tags?.stack_truncated).toBe('true');
  });

  it('beforeSendEvent leaves an ordinary event untagged as truncated', () => {
    const returned = beforeSendEvent(eventWithFrameCount(3), {});
    expect(returned).not.toBeNull();
    expect(returned?.tags?.stack_truncated).toBeUndefined();
  });
});

/**
 * Sentry DESKTOP-46 took three releases to learn whether the machine had just
 * woken, the window was covered and the CPU was held down, one tag at a time on
 * one reporter. `beforeSendEvent` is the one hook every main and renderer event
 * passes, so the state rides every event from here (`run-state-tags.ts`, whose
 * own values `run-state-tags.test.ts` pins).
 */
describe('beforeSendEvent: the run-state tags', () => {
  const RUN_STATE_TAGS = ['since_wake', 'cpu_speed_limit', 'run_uptime', 'main_window', 'app_focused', 'background_for', 'focused_for', 'app_nap_activity'];

  it('puts all eight on an ordinary event, handled or not', () => {
    const returned = beforeSendEvent({ message: 'Handled ipc_handler failure: TypeError', tags: { source: 'ipc_handler' } }, {});
    for (const tag of RUN_STATE_TAGS) expect(returned?.tags, tag).toHaveProperty(tag);
    expect(returned?.tags?.source).toBe('ipc_handler');
    expect(Object.keys(beforeSendEvent({ message: 'uncaught' }, {})?.tags ?? {})).toEqual(expect.arrayContaining(RUN_STATE_TAGS));
  });

  it('keeps the value a reporter read itself, at the moment its failure happened', () => {
    const returned = beforeSendEvent({ message: 'x', tags: { source: 'browser_driver', since_wake: 'under_30s', cpu_speed_limit: '<50' } }, {});
    expect(returned?.tags).toMatchObject({ since_wake: 'under_30s', cpu_speed_limit: '<50' });
  });

  // A dump can be one the next launch found, so the state read now would
  // describe the uploading run, not the crashed one.
  it('leaves a native crash event without them', () => {
    const hint = {
      attachments: [{ attachmentType: 'event.minidump', filename: 'crash.dmp', data: buildMinidump({ modules: OUR_APP_MODULES }) }],
    };
    const returned = beforeSendEvent({ platform: 'native', release: 'Kangentic@0.39.0' }, hint);
    expect(returned).not.toBeNull();
    for (const tag of RUN_STATE_TAGS) expect(returned?.tags ?? {}, tag).not.toHaveProperty(tag);
  });
});

/**
 * An OS username is often a real name, and an exception message is free text that the SDK's path
 * normalization never rewrites. DESKTOP-19's Monaco rethrow put about 48 home paths in the exception
 * value. `beforeSendEvent` is the one hook every main and renderer event passes, so the rewrite
 * lives there. The path is built from this machine's real home directory at run time, which is
 * exactly what the rewrite matches, so the case holds on every platform without a hardcoded path.
 */
describe('beforeSendEvent: home directory in an event', () => {
  it('rewrites this machine\'s home directory in the exception value and still returns the event', () => {
    const homePath = path.join(os.homedir(), 'AppData', 'x.js');
    const event: ErrorEvent = {
      exception: { values: [{ type: 'Error', value: `Illegal value in ${homePath}` }] },
      tags: { source: 'diff_viewer' },
    };
    const returned = beforeSendEvent(event, {});
    expect(returned).not.toBeNull();
    expect(returned?.exception?.values?.[0].value).not.toContain(os.homedir());
    expect(returned?.exception?.values?.[0].value).toContain('~');
    expect(returned?.tags?.source).toBe('diff_viewer');
  });

  it('rewrites after the native crash split, so a foreign-crash rewrite is scrubbed too', () => {
    const event: ErrorEvent = { message: `crashed under ${os.homedir()}` };
    expect(beforeSendEvent(event, {})?.message).toBe('crashed under ~');
  });
});

/**
 * DESKTOP-2Q: the SDK's childProcessIntegration reported the GPU process's
 * launch failure at the same instant Chromium aborted the browser for it
 * (DESKTOP-W), inside an OS shutdown's PTY drain. Once shutdown has begun the
 * message only duplicates the native fatal. Mid-run it is the backstop #725
 * kept, so it must still arrive there.
 */
describe('beforeSendEvent: a GPU launch failure once shutdown has begun', () => {
  // The SDK's own template, whose shape the 'against the installed
  // @sentry/electron source' block above pins.
  const gpuLaunchFailed = (): ErrorEvent => ({
    level: 'fatal',
    message: "'GPU' process exited with 'launch-failed'",
    tags: { 'event.environment': 'javascript', 'event.process': 'GPU', 'exit.reason': 'launch-failed' },
  });

  afterEach(() => {
    mocks.shutdownState.shuttingDown = false;
  });

  it('keeps it while the app is running', () => {
    expect(beforeSendEvent(gpuLaunchFailed(), {})).not.toBeNull();
  });

  it('drops it once shutdown has begun', () => {
    mocks.shutdownState.shuttingDown = true;
    expect(beforeSendEvent(gpuLaunchFailed(), {})).toBeNull();
  });

  it('keeps every other process exit during shutdown', () => {
    mocks.shutdownState.shuttingDown = true;
    const rendererCrash: ErrorEvent = { level: 'fatal', message: "'renderer' process exited with 'crashed'" };
    const gpuIntegrityFailure: ErrorEvent = { level: 'fatal', message: "'GPU' process exited with 'integrity-failure'" };
    expect(beforeSendEvent(rendererCrash, {})).not.toBeNull();
    expect(beforeSendEvent(gpuIntegrityFailure, {})).not.toBeNull();
  });
});
