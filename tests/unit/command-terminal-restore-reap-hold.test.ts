/**
 * The lost-terminal reaper in src/main/ipc/handlers/command-terminal-restore.ts
 * settles the report hold it shares between its first and later reap
 * (`reapLostCommandTerminal`, Sentry DESKTOP-71). The hold here is the real
 * `TaskReapReportHold`: the stand-in `reapTaskLeftovers` holds one failure report
 * through the `reportHold` it is handed, and the test reads what reached Sentry
 * (`reportHandledError`) and usage analytics (`trackEvent`) once the reaper has
 * settled it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  reportHandledError: vi.fn(),
  trackEvent: vi.fn(),
  reapTaskLeftovers: vi.fn(async (..._args: unknown[]) => ({ tasksLeftRunningInWorktree: new Set<string>() })),
  isCommandTerminalSlotStarting: vi.fn((_projectId: string, _slot: string) => false),
  shuttingDown: false,
}));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError: hoisted.reportHandledError }));
vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: hoisted.trackEvent, sanitizeErrorMessage: (message: string) => message }));
vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: () => hoisted.shuttingDown }));
vi.mock('../../src/main/ipc/helpers/task-cleanup', () => ({ reapTaskLeftovers: hoisted.reapTaskLeftovers }));
vi.mock('../../src/main/ipc/helpers/command-terminal-background-session', () => ({
  stopEndedCommandTerminalBackgroundSession: vi.fn(async () => undefined),
}));
vi.mock('../../src/main/ipc/helpers/command-terminal-browser', () => ({ endCommandTerminalBrowserIfSlotEmpty: vi.fn() }));
vi.mock('../../src/main/ipc/helpers/remote-command-terminals', () => ({
  listRemoteCommandTerminals: vi.fn(() => []),
  recoverRemoteCommandTerminals: vi.fn(async () => undefined),
  isRemoteCommandTerminalLaunching: vi.fn(() => false),
}));
vi.mock('../../src/main/ipc/handlers/transient-sessions', () => ({
  CommandTerminalStartError: class CommandTerminalStartError extends Error {},
  startCommandTerminal: vi.fn(),
  isCommandTerminalSlotStarting: hoisted.isCommandTerminalSlotStarting,
}));

import {
  claimLostCommandTerminal,
  restoreLostCommandTerminals,
  type LostCommandTerminal,
} from '../../src/main/ipc/handlers/command-terminal-restore';
import { resetTaskReapFailureReports, type TaskReapReportHold } from '../../src/main/pty/task-reap-failure-report';
import { PTY_HOST_LOST_EXIT_CODE } from '../../src/shared/pty/pty-host';
import type { Session } from '../../src/shared/types';

const PROJECT_ID = 'project-1';
const TAG = 'tag-1';
const RETRY_DELAY_MS = 60_000;
const flush = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

const liveTags = new Set<string>();

function makeContext() {
  return {
    configManager: { load: () => ({ agent: { autoResumeSessionsOnRestart: true } }) },
    sessionManager: {
      getSessionAgentName: () => 'claude',
      getSessionCliTarget: () => null,
      hasLiveOrStartingSession: (taskId: string) => liveTags.has(taskId),
    },
    // No row for the conversation, so the restore starts nothing and the reaper takes the terminal.
    commandTerminalHistory: {
      claimResume: () => false,
      find: () => null,
      settleResume: vi.fn(),
    },
  } as never;
}

function claimedLostTerminal(context: never): LostCommandTerminal {
  const lost = claimLostCommandTerminal(context, {
    id: 'terminal-1',
    taskId: TAG,
    projectId: PROJECT_ID,
    status: 'exited',
    exitCode: PTY_HOST_LOST_EXIT_CODE,
    transient: true,
    agentSessionId: 'conversation-a',
    hasUserInput: true,
    commandTerminalSlot: 'slot-2',
    cwd: '/projects/demo',
    shell: 'bash',
  } as Session);
  if (!lost) throw new Error('expected the terminal to be claimed');
  return lost;
}

/** What each reap does, in order: hold one failure report, and say whether it finished. */
function scriptReaps(...reaps: Array<{ finished: boolean; holds: boolean }>): void {
  for (const reap of reaps) {
    hoisted.reapTaskLeftovers.mockImplementationOnce(async (...args: unknown[]) => {
      const options = args[3] as { reportHold: TaskReapReportHold; onIncomplete: () => void };
      if (reap.holds) options.reportHold.hold({ stage: 'reap', code: 'process_list', caller: 'lost_command_terminal', pass: 'first' });
      if (!reap.finished) options.onIncomplete();
      return { tasksLeftRunningInWorktree: new Set<string>() };
    });
  }
}

function sentTags(): Array<Record<string, string>> {
  return hoisted.reportHandledError.mock.calls.map((call) => call[1] as Record<string, string>);
}

function countedReasons(): unknown[] {
  return hoisted.trackEvent.mock.calls
    .filter(([name]) => name === 'app_error')
    .map(([, properties]) => (properties as Record<string, unknown>).reason);
}

async function restoreOneLostTerminal(): Promise<void> {
  const context = makeContext();
  await restoreLostCommandTerminals(context, PROJECT_ID, [claimedLostTerminal(context)]);
  await flush();
  await flush();
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  hoisted.reportHandledError.mockReset();
  hoisted.trackEvent.mockReset();
  hoisted.reapTaskLeftovers.mockReset();
  hoisted.reapTaskLeftovers.mockResolvedValue({ tasksLeftRunningInWorktree: new Set<string>() });
  hoisted.isCommandTerminalSlotStarting.mockReset();
  hoisted.isCommandTerminalSlotStarting.mockReturnValue(false);
  hoisted.shuttingDown = false;
  liveTags.clear();
  resetTaskReapFailureReports();
  // Only setTimeout is faked: promises and setImmediate stay real, so `flush` settles a reap.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the lost-terminal reaper settles its report hold', () => {
  it('sends a held failure plainly when the first reap finished, since no later reap is due', async () => {
    scriptReaps({ finished: true, holds: true });

    await restoreOneLostTerminal();

    expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(1);
    expect(sentTags()).toEqual([
      { source: 'task_reap', stage: 'reap', code: 'process_list', pass: 'first', caller: 'lost_command_terminal' },
    ]);
    expect(countedReasons()).toEqual([]);
  });

  it('keeps the first failure back, then sends it with later_reap failed when the later reap fails too', async () => {
    scriptReaps({ finished: false, holds: true }, { finished: false, holds: false });

    await restoreOneLostTerminal();
    expect(hoisted.reportHandledError).not.toHaveBeenCalled();
    expect(countedReasons()).toEqual([]);

    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    await flush();

    expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(2);
    expect(sentTags()).toEqual([
      { source: 'task_reap', stage: 'reap', code: 'process_list', pass: 'first', caller: 'lost_command_terminal', later_reap: 'failed' },
    ]);
    expect(countedReasons()).toEqual([]);
  });

  it('counts the first failure as done, and sends nothing, when the later reap finished', async () => {
    scriptReaps({ finished: false, holds: true }, { finished: true, holds: false });

    await restoreOneLostTerminal();
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    await flush();

    expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(2);
    expect(hoisted.reportHandledError).not.toHaveBeenCalled();
    expect(countedReasons()).toEqual(['reap_failed_later_reap_done']);
  });

  it('counts the first failure as skipped, and sends nothing, when a live session holds the tag', async () => {
    scriptReaps({ finished: false, holds: true });

    await restoreOneLostTerminal();
    liveTags.add(TAG);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    await flush();

    expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(1);
    expect(hoisted.reportHandledError).not.toHaveBeenCalled();
    expect(countedReasons()).toEqual(['reap_failed_later_reap_skipped']);
  });

  it('counts the first failure as skipped when a start still holds the terminal\'s slot', async () => {
    scriptReaps({ finished: false, holds: true });
    hoisted.isCommandTerminalSlotStarting.mockImplementation((projectId: string, slot: string) => projectId === PROJECT_ID && slot === 'slot-2');

    await restoreOneLostTerminal();
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    await flush();

    expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(1);
    expect(hoisted.reportHandledError).not.toHaveBeenCalled();
    expect(countedReasons()).toEqual(['reap_failed_later_reap_skipped']);
  });

  it('drops the held failure without a report or a count when the app quits before the later reap', async () => {
    scriptReaps({ finished: false, holds: true });

    await restoreOneLostTerminal();
    hoisted.shuttingDown = true;
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    await flush();

    expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(1);
    expect(hoisted.reportHandledError).not.toHaveBeenCalled();
    expect(countedReasons()).toEqual([]);
  });
});
