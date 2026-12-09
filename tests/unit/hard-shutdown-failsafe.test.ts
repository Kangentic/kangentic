/**
 * Executing unit tests for startHardShutdownFailsafe (src/main/shutdown.ts).
 *
 * tests/unit/before-quit-drain-wiring.test.ts pins that src/main/index.ts arms the failsafe with
 * a callback that runs `recordRunExit('failsafe')`, but it is a
 * static source-text scan by design (see that file's own header) - it never imports
 * startHardShutdownFailsafe, never trips the timer, and never checks that the callback ran.
 * This file drives the real function on fake timers instead, so a deleted or throwing
 * `onFired?.()` call inside startHardShutdownFailsafe would actually fail a test.
 *
 * Importing anything from shutdown.ts evaluates its whole module graph, which reaches
 * better-sqlite3 (src/main/db/database.ts) at module scope. The mocks below are the same
 * set shutdown-history-wiring.test.ts uses to load that graph safely under vitest; this file
 * never calls syncShutdownCleanup, so it does not need to assert through them.
 *
 * process.platform is pinned to 'linux' for every test (Object.defineProperty, restored in
 * afterEach) rather than left to the host OS, per .claude/rules/cross-platform-parity.md: this
 * suite must behave identically on a Windows dev machine and CI's Linux runner. That routes
 * every test through the process.kill(-pid, 'SIGKILL') branch, which is mocked below; process.exit
 * is mocked on both branches, so it doubles as the platform-independent "the kill proceeded"
 * signal regardless of which branch a given test takes.
 *
 * Tier: Unit.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks (must appear before any import of the modules they mock)
// ---------------------------------------------------------------------------

vi.mock('../../src/main/db/database', () => ({
  getProjectDb: vi.fn(() => ({})),
  closeAll: vi.fn(),
}));

vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    findByAnyId = vi.fn(() => null);
    compareAndUpdateStatus = vi.fn(() => true);
    updateMetrics = vi.fn();
    updateStatus = vi.fn();
  },
}));

vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {
    update = vi.fn();
  },
}));

vi.mock('../../src/main/db/repositories/usage-history-repository', () => ({
  UsageHistoryRepository: class {
    recordSessionUsage = vi.fn();
    updateGitStats = vi.fn();
  },
}));

vi.mock('../../src/main/ipc/handlers/session-metrics', () => ({
  captureSessionMetrics: vi.fn(),
  refineTranscriptTokens: vi.fn(),
  refineTranscriptToolCounts: vi.fn(),
}));

vi.mock('../../src/main/transition-engine/session-lifecycle', () => ({
  markRecordExited: vi.fn(),
  markRecordSuspended: vi.fn(),
}));

vi.mock('../../src/main/browser/browser-lane-manager', () => ({
  destroyAllLanes: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Import under test (after all mocks)
// ---------------------------------------------------------------------------

import { startHardShutdownFailsafe } from '../../src/main/shutdown';

// This suite intentionally does not pin the failsafe deadline's exact value
// (HARD_SHUTDOWN_DEADLINE_MS in shutdown-deadline.ts) - that is a separate concern from what this
// file covers. Advancing well past any deadline in that neighborhood is enough to prove the
// timer trips and the callback fires; it does not claim to prove the deadline is exactly 6000ms.
const FAILSAFE_ADVANCE_MS = 20_000;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

describe('startHardShutdownFailsafe', () => {
  const originalPlatform = process.platform;
  let processExitSpy: ReturnType<typeof vi.spyOn>;
  let processKillSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    setPlatform('linux');
    processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    processKillSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    setPlatform(originalPlatform);
    processExitSpy.mockRestore();
    processKillSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('fires the onFired callback once the failsafe timer trips', () => {
    const onFired = vi.fn();

    startHardShutdownFailsafe(onFired);
    expect(onFired).not.toHaveBeenCalled();

    vi.advanceTimersByTime(FAILSAFE_ADVANCE_MS);

    expect(onFired).toHaveBeenCalledTimes(1);
  });

  it('runs onFired BEFORE the kill, so the exit record lands before the process dies', () => {
    const callOrder: string[] = [];
    const onFired = vi.fn(() => {
      callOrder.push('onFired');
    });
    processExitSpy.mockImplementation(() => {
      callOrder.push('processExit');
      return undefined as never;
    });

    startHardShutdownFailsafe(onFired);
    vi.advanceTimersByTime(FAILSAFE_ADVANCE_MS);

    expect(callOrder).toEqual(['onFired', 'processExit']);
  });

  it('still proceeds to kill the process when onFired throws, with nothing escaping', () => {
    const onFired = vi.fn(() => {
      throw new Error('recordRunExit failed');
    });

    startHardShutdownFailsafe(onFired);

    expect(() => {
      vi.advanceTimersByTime(FAILSAFE_ADVANCE_MS);
    }).not.toThrow();

    expect(onFired).toHaveBeenCalledTimes(1);
    expect(processKillSpy).toHaveBeenCalledTimes(1);
    expect(processExitSpy).toHaveBeenCalledTimes(1);
    expect(processExitSpy).toHaveBeenCalledWith(1);
  });

  // DESKTOP-W on 0.71.0: a Linux main that did not lead its process group survived its own
  // failsafe. kill(-pid) found no group (ESRCH, measured under WSL Ubuntu with a child that does
  // not lead its group), and process.exit's teardown then hit Chromium's GPU fatal. Red-green:
  // before the self-kill, the only kill after the throw was the group one.
  it('kills main itself, before process.exit, when the group kill finds no group', () => {
    const callOrder: string[] = [];
    processKillSpy.mockImplementation((pid: number, signal?: string | number) => {
      callOrder.push(`kill ${pid === process.pid ? 'self' : pid === -process.pid ? 'group' : 'other'} ${String(signal)}`);
      if (pid === -process.pid) {
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      }
      return true;
    });
    processExitSpy.mockImplementation(() => {
      callOrder.push('processExit');
      return undefined as never;
    });

    startHardShutdownFailsafe();
    vi.advanceTimersByTime(FAILSAFE_ADVANCE_MS);

    expect(callOrder).toEqual(['kill group SIGKILL', 'kill self SIGKILL', 'processExit']);
  });

  // When the self-kill also fails (for example EPERM), the inner catch must swallow it so the
  // last-resort process.exit(1) still runs and nothing escapes the timer callback.
  it('still reaches process.exit when both the group kill and the self kill throw', () => {
    const callOrder: string[] = [];
    processKillSpy.mockImplementation((pid: number, signal?: string | number) => {
      callOrder.push(`kill ${pid === process.pid ? 'self' : pid === -process.pid ? 'group' : 'other'} ${String(signal)}`);
      if (pid === -process.pid) {
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      }
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    });
    processExitSpy.mockImplementation(() => {
      callOrder.push('processExit');
      return undefined as never;
    });

    startHardShutdownFailsafe();

    expect(() => {
      vi.advanceTimersByTime(FAILSAFE_ADVANCE_MS);
    }).not.toThrow();
    expect(callOrder).toEqual(['kill group SIGKILL', 'kill self SIGKILL', 'processExit']);
  });

  it('sends only the group kill when it lands, since that group holds main', () => {
    startHardShutdownFailsafe();
    vi.advanceTimersByTime(FAILSAFE_ADVANCE_MS);

    expect(processKillSpy).toHaveBeenCalledTimes(1);
    expect(processKillSpy).toHaveBeenCalledWith(-process.pid, 'SIGKILL');
  });

  it('does not throw when called with no callback at all', () => {
    expect(() => {
      startHardShutdownFailsafe();
    }).not.toThrow();

    expect(() => {
      vi.advanceTimersByTime(FAILSAFE_ADVANCE_MS);
    }).not.toThrow();

    // The kill still proceeds with no callback to run - it was never conditional on one.
    expect(processExitSpy).toHaveBeenCalledTimes(1);
  });
});
