/**
 * A task leftover reap that fails tells Sentry once per stage and code per launch
 * (src/main/pty/task-reap-failure-report.ts), with a fixed message and code and
 * never the failure's own text, and SessionManager reports every way a reap
 * or a Stop can fail. The WSL cases fake `process.platform` as win32 and answer
 * `wsl.exe` from a fake off-main executor, so they run on every OS. The last
 * group pins the worktree path SessionManager hands the host: the real path of a
 * link, or the stored path when it does not resolve.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('../../src/main/pty/spawn/shell-resolver', () => {
  class MockShellResolver {
    async getDefaultShell() { return '/bin/bash'; }
  }
  return { ShellResolver: MockShellResolver };
});
vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: (message: string) => message.replace(/[A-Z]:\\[^\s:;,)]+/gi, '<path>').replace(/\/(?:home|Users)\/[^\s:;,)]+/g, '<path>'),
}));
const { reportHandledError } = vi.hoisted(() => ({ reportHandledError: vi.fn() }));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));
const { isShuttingDown, sessionManagerReport } = vi.hoisted(() => ({ isShuttingDown: vi.fn(() => false), sessionManagerReport: vi.fn() }));
vi.mock('../../src/main/shutdown-state', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/main/shutdown-state')>()), isShuttingDown }));
vi.mock('../../src/main/pty/session-manager-report', () => ({ sessionManagerReporter: { report: sessionManagerReport } }));

import { countTaskReapHostNotScheduled, reportTaskReapFailure, resetTaskReapFailureReports, settleTaskReapFailure, type TaskReapFailureToSettle } from '../../src/main/pty/task-reap-failure-report';
import { SessionManager } from '../../src/main/pty/session-manager';
import type { LeftoverProcessEntry, StopProcessResult, TaggedReapRequest, TaggedReapResult } from '../../src/main/pty/process-tag/tagged-reap';
import { setOffMainExecutor } from '../../src/main/utility-process/off-main-exec';
import { PtyHostExitedError, PtyHostTimeoutError } from '../../src/main/pty/host/pty-host-request-errors';
import type { HostExecRequest } from '../../src/main/pty/host/protocol';
import { setHostSchedulingGapSource, type HostSchedulingGap, type HostSchedulingGapMark } from '../../src/main/pty/host/host-scheduling-gap';
import { trackEvent } from '../../src/main/analytics/analytics';
import { EventEmitter } from 'node:events';
import type { Session } from '../../src/shared/types';
import { COMMAND_TERMINAL_REAP_RETRY_DELAY_MS, CommandTerminalLeftoverReaper } from '../../src/main/ipc/helpers/command-terminal-leftovers';

const TASK = '7a1f2c3d-4b5e-4f60-8a71-92b3c4d5e6f7';
const EMPTY_REAP: TaggedReapResult = { killedPids: [], unreadableCount: 0, failureReason: null, failureCode: null, failurePass: null, failureCause: null, entries: [] };
const realPlatform = process.platform;

beforeEach(() => {
  reportHandledError.mockReset();
  sessionManagerReport.mockReset();
  isShuttingDown.mockReset();
  isShuttingDown.mockReturnValue(false);
  resetTaskReapFailureReports();
});

type HostStub = {
  reapTaggedProcesses: (request: TaggedReapRequest, timeoutMs: number, onLateResult?: (result: TaggedReapResult) => void) => Promise<TaggedReapResult>;
  stopReportedProcess: (request: unknown, timeoutMs: number, onLateResult?: (result: StopProcessResult) => void) => Promise<StopProcessResult>;
};

/** Let every settle already under way finish: a report that waits on the gap, a retry's request. */
function settled(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function managerWithHost(host: Partial<HostStub>): SessionManager {
  const manager = new SessionManager();
  Object.assign((manager as unknown as { host: HostStub }).host, host);
  return manager;
}

describe('reportTaskReapFailure', () => {
  it('reports each stage and code once per launch, under a fixed message', () => {
    reportTaskReapFailure({ stage: 'reap', code: 'empty_scan', caller: 'task_cleanup' });
    reportTaskReapFailure({ stage: 'reap', code: 'empty_scan', caller: 'task_cleanup' });
    reportTaskReapFailure({ stage: 'reap', code: 'host_error', caller: 'task_cleanup' });
    reportTaskReapFailure({ stage: 'stop', code: 'host_error', caller: 'leftover_list' });
    expect(reportHandledError).toHaveBeenCalledTimes(3);
    const [error, tags, contexts] = reportHandledError.mock.calls[0];
    expect((error as Error).message).toBe('Task leftover reap failed: empty_scan');
    expect(tags).toEqual({ source: 'task_reap', stage: 'reap', code: 'empty_scan', caller: 'task_cleanup' });
    expect(contexts).toEqual({});
  });

  it('carries a reader load error, paths stripped, in a context and never in the message', () => {
    reportTaskReapFailure({ stage: 'reap', code: 'reader_load', caller: 'task_cleanup', loadError: 'dlopen(/Users/dev/app/node_modules/koffi/build/koffi.node): image not found' });
    const [error, tags, contexts] = reportHandledError.mock.calls[0];
    expect((error as Error).message).toBe('Task leftover reap failed: reader_load');
    expect(tags).toEqual({ source: 'task_reap', stage: 'reap', code: 'reader_load', caller: 'task_cleanup' });
    expect(contexts).toEqual({ task_reap: { loadError: 'dlopen(<path>): image not found' } });
  });

  it('strips a load error path whose profile folder holds a space', () => {
    reportTaskReapFailure({
      stage: 'reap',
      code: 'reader_load',
      caller: 'task_cleanup',
      loadError: 'dlopen(C:\\Users\\First Last\\AppData\\Local\\Programs\\kangentic\\resources\\app.asar.unpacked\\node_modules\\koffi\\build\\koffi.node): not a valid Win32 application',
    });
    const [, , contexts] = reportHandledError.mock.calls[0];
    expect(contexts).toEqual({ task_reap: { loadError: 'dlopen(<path>): not a valid Win32 application' } });
    expect(JSON.stringify(contexts)).not.toContain('Last');
  });

  it('carries a scan step\'s code and the failing pass as tags, under the fixed message, without splitting by pass', () => {
    reportTaskReapFailure({ stage: 'reap', code: 'window_list', caller: 'task_cleanup', pass: 'second' });
    reportTaskReapFailure({ stage: 'reap', code: 'window_list', caller: 'task_cleanup', pass: 'first' });
    reportTaskReapFailure({ stage: 'reap', code: 'process_list', caller: 'task_cleanup', pass: 'first' });
    expect(reportHandledError).toHaveBeenCalledTimes(2);
    const [error, tags, contexts] = reportHandledError.mock.calls[0];
    expect((error as Error).message).toBe('Task leftover reap failed: window_list');
    expect(tags).toEqual({ source: 'task_reap', stage: 'reap', code: 'window_list', pass: 'second', caller: 'task_cleanup' });
    expect(contexts).toEqual({});
    expect(reportHandledError.mock.calls[1][1]).toEqual({ source: 'task_reap', stage: 'reap', code: 'process_list', pass: 'first', caller: 'task_cleanup' });
  });

  it('carries how the step\'s tool failed as a cause tag, under the fixed message, without splitting by cause', () => {
    reportTaskReapFailure({ stage: 'reap', code: 'window_list', caller: 'task_cleanup', pass: 'first', cause: 'timeout' });
    reportTaskReapFailure({ stage: 'reap', code: 'window_list', caller: 'task_cleanup', pass: 'first', cause: 'exit_code' });
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const [error, tags, contexts] = reportHandledError.mock.calls[0];
    expect((error as Error).message).toBe('Task leftover reap failed: window_list');
    expect(tags).toEqual({ source: 'task_reap', stage: 'reap', code: 'window_list', pass: 'first', cause: 'timeout', caller: 'task_cleanup' });
    expect(contexts).toEqual({});
  });

  it('sends no cause tag for a failure that names none', () => {
    reportTaskReapFailure({ stage: 'reap', code: 'process_list', caller: 'task_cleanup', pass: 'first', cause: null });
    expect(reportHandledError.mock.calls[0][1]).toEqual({ source: 'task_reap', stage: 'reap', code: 'process_list', pass: 'first', caller: 'task_cleanup' });
  });

  it('drops the text of any other failure: it can come from a process scan', () => {
    reportTaskReapFailure({ stage: 'reap', code: 'reap_error', caller: 'task_cleanup', loadError: 'API_TOKEN=secret in a parse error' });
    const call = JSON.stringify(reportHandledError.mock.calls[0]);
    expect(call).not.toContain('secret');
  });
});

describe('SessionManager reports a failed reap and a failed Stop', () => {
  const failed = (
    failureCode: TaggedReapResult['failureCode'],
    failureReason: string,
    failurePass: TaggedReapResult['failurePass'] = null,
    failureCause: TaggedReapResult['failureCause'] = null,
  ): TaggedReapResult => ({
    killedPids: [], unreadableCount: 0, failureReason, failureCode, failurePass, failureCause, entries: [],
  });

  it('reports the reap\'s code, and the load error only for a reader that would not load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = managerWithHost({ reapTaggedProcesses: async () => failed('reader_load', 'Cannot find module koffi') });
    await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: false });
    expect(reportHandledError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Task leftover reap failed: reader_load' }),
      { source: 'task_reap', stage: 'reap', code: 'reader_load', caller: 'task_cleanup' },
      { task_reap: { loadError: 'Cannot find module koffi' } },
      ['task-reap', 'reap', 'reader_load'],
      'warning',
    );

    const scanFailure = managerWithHost({ reapTaggedProcesses: async () => failed('reap_error', 'parse failed near SECRET=1') });
    await scanFailure.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: false });
    expect(reportHandledError).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'Task leftover reap failed: reap_error' }), expect.anything(), {}, ['task-reap', 'reap', 'reap_error'], 'warning');
    warn.mockRestore();
  });

  it('reports a macOS window list that failed, with the pass it failed in and never the failure\'s text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = managerWithHost({ reapTaggedProcesses: async () => failed('window_list', 'lsappinfo list did not run: timeout', 'second', 'timeout') });
    await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: false });
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(reportHandledError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Task leftover reap failed: window_list' }),
      { source: 'task_reap', stage: 'reap', code: 'window_list', pass: 'second', cause: 'timeout', host_gap: 'unknown', caller: 'task_cleanup' },
      {},
      ['task-reap', 'reap', 'window_list'],
      'warning',
    );
    expect(JSON.stringify(reportHandledError.mock.calls[0])).not.toContain('lsappinfo');
    // The text stays in the local log.
    expect(warn).toHaveBeenCalledWith('[TASK-REAP] reap failed (non-fatal): lsappinfo list did not run: timeout');
    warn.mockRestore();
  });

  it('reports a connection read that failed under its own code, with its pass, and never the failure\'s text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = managerWithHost({ reapTaggedProcesses: async () => failed('connection_list', 'GetExtendedTcpTable failed with 87', 'first') });
    await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true });
    expect(reportHandledError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Task leftover reap failed: connection_list' }),
      { source: 'task_reap', stage: 'reap', code: 'connection_list', pass: 'first', caller: 'task_cleanup' },
      {},
      ['task-reap', 'reap', 'connection_list'],
      'warning',
    );
    expect(JSON.stringify(reportHandledError.mock.calls[0])).not.toContain('GetExtendedTcpTable');
    warn.mockRestore();
  });

  it('reports a Stop the host ran but could not finish, with its code and pass and never its text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = managerWithHost({
      stopReportedProcess: async () => ({ outcome: 'failed', failureCode: 'window_list', failurePass: 'second', failureCause: 'signal', failureReason: 'lsappinfo list did not run: signal' }),
    });
    expect(await manager.stopReportedProcess(4242, 'start-4242')).toBe('failed');
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(reportHandledError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Task leftover stop failed: window_list' }),
      { source: 'task_reap', stage: 'stop', code: 'window_list', pass: 'second', cause: 'signal', caller: 'leftover_list' },
      {},
      ['task-reap', 'stop', 'window_list'],
      'error',
    );
    expect(JSON.stringify(reportHandledError.mock.calls[0])).not.toContain('lsappinfo');
    expect(warn).toHaveBeenCalledWith('[TASK-REAP] stop failed (non-fatal): lsappinfo list did not run: signal');
    warn.mockRestore();
  });

  it('gives the host 30 s to answer a reap and 30 s to answer a Stop', async () => {
    // The literal is the point: the budget is not imported, so a change to it must change this test.
    const reapBudgets: number[] = [];
    const stopBudgets: number[] = [];
    const manager = managerWithHost({
      reapTaggedProcesses: async (_request, timeoutMs) => {
        reapBudgets.push(timeoutMs);
        return EMPTY_REAP;
      },
      stopReportedProcess: async (_request, timeoutMs) => {
        stopBudgets.push(timeoutMs);
        return { outcome: 'stopped', failureCode: null, failurePass: null, failureCause: null, failureReason: null };
      },
    });
    await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: false });
    expect(await manager.stopReportedProcess(4242, 'start-4242')).toBe('stopped');
    expect(reapBudgets).toEqual([30_000]);
    expect(stopBudgets).toEqual([30_000]);
  });

  it('asks the host to stop a worktree holder by its creation time, within 5 s, since the removal waits inside its project\'s git queue', async () => {
    // The literal is the point, as for the reap's budget above.
    const requests: unknown[] = [];
    const budgets: number[] = [];
    const manager = managerWithHost({
      stopReportedProcess: async (request, timeoutMs) => {
        requests.push(request);
        budgets.push(timeoutMs);
        return { outcome: 'stopped', failureCode: null, failurePass: null, failureCause: null, failureReason: null };
      },
    });
    expect(await manager.stopProcessByCreationTime(4242, 1_792_057_142_367)).toBe('stopped');
    expect(requests).toEqual([{ pid: 4242, startKey: '', startedAtMs: 1_792_057_142_367, mainPid: process.pid }]);
    expect(budgets).toEqual([5_000]);
  });

  it('keeps a worktree holder stop that failed in the local log, since it is not a Stop the user asked for', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unfinished = managerWithHost({
      stopReportedProcess: async () => ({ outcome: 'failed', failureCode: 'process_list', failurePass: 'first', failureCause: null, failureReason: 'the snapshot failed' }),
    });
    expect(await unfinished.stopProcessByCreationTime(4242, 1)).toBe('failed');
    const timedOut = managerWithHost({ stopReportedProcess: async () => { throw new PtyHostTimeoutError('stopReportedProcess'); } });
    expect(await timedOut.stopProcessByCreationTime(4242, 1)).toBe('failed');
    expect(reportHandledError).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[REAPER] worktree holder stop failed (pid=4242): the snapshot failed');
    warn.mockRestore();
  });

  it('reports nothing for a Stop that answered, a refusal or a survivor included', async () => {
    const manager = managerWithHost({
      stopReportedProcess: async () => ({ outcome: 'failed', failureCode: null, failurePass: null, failureCause: null, failureReason: null }),
    });
    expect(await manager.stopReportedProcess(4242, 'start-4242')).toBe('failed');
    const stopped = managerWithHost({
      stopReportedProcess: async () => ({ outcome: 'stopped', failureCode: null, failurePass: null, failureCause: null, failureReason: null }),
    });
    expect(await stopped.stopReportedProcess(4242, 'start-4242')).toBe('stopped');
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('names how the host request failed: a timeout, a lost host, or anything else, for a reap and for a Stop, once each per launch', async () => {
    // DESKTOP-1X arrived as `host_error`, which could not say which of the three it was.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rejections: Error[] = [
      new PtyHostTimeoutError('reapTaggedProcesses'),
      new PtyHostExitedError(),
      // A host error reply is rebuilt as a plain Error. Its text says "timed out", and is still not read.
      new Error('pty host request timed out'),
    ];
    for (const rejection of [...rejections, ...rejections]) {
      const manager = managerWithHost({
        reapTaggedProcesses: async () => { throw rejection; },
        stopReportedProcess: async () => { throw rejection; },
      });
      expect(await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: false })).toEqual([]);
      expect(await manager.stopReportedProcess(4242, 'start-4242')).toBe('failed');
    }
    expect(reportHandledError.mock.calls.map((call) => call[1])).toEqual([
      { source: 'task_reap', stage: 'reap', code: 'host_timeout', host_gap: 'unknown', caller: 'task_cleanup' },
      { source: 'task_reap', stage: 'stop', code: 'host_timeout', host_gap: 'unknown', caller: 'leftover_list' },
      { source: 'task_reap', stage: 'reap', code: 'host_exited', caller: 'task_cleanup' },
      { source: 'task_reap', stage: 'stop', code: 'host_exited', caller: 'leftover_list' },
      { source: 'task_reap', stage: 'reap', code: 'host_error', caller: 'task_cleanup' },
      { source: 'task_reap', stage: 'stop', code: 'host_error', caller: 'leftover_list' },
    ]);
    expect(reportHandledError.mock.calls.map((call) => (call[0] as Error).message)).toEqual([
      'Task leftover reap failed: host_timeout',
      'Task leftover stop failed: host_timeout',
      'Task leftover reap failed: host_exited',
      'Task leftover stop failed: host_exited',
      'Task leftover reap failed: host_error',
      'Task leftover stop failed: host_error',
    ]);
    warn.mockRestore();
  });

  it('hands the caller the answer of a reap it stopped waiting for, reported and logged as an answer in time would be', async () => {
    // A timeout does not cancel the host's reap. Its kills used to land with no
    // report and no toast.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    let deliverLate: ((result: TaggedReapResult) => void) | undefined;
    const manager = managerWithHost({
      reapTaggedProcesses: async (_request, _timeoutMs, onLateResult) => {
        deliverLate = onLateResult;
        throw new PtyHostTimeoutError('reapTaggedProcesses');
      },
    });
    const lateEntries: LeftoverProcessEntry[][] = [];
    const entries = await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], {
      caller: 'task_cleanup',
      stop: true,
      onLateEntries: (late) => { lateEntries.push(late); },
    });
    expect(entries).toEqual([]);
    expect(reportHandledError.mock.calls.map((call) => call[1])).toEqual([{ source: 'task_reap', stage: 'reap', code: 'host_timeout', host_gap: 'unknown', caller: 'task_cleanup' }]);
    expect(deliverLate).toBeTypeOf('function');

    const stopped: LeftoverProcessEntry = { taskId: TASK, pid: 4242, startKey: 'start-4242', label: 'node (vite)', outcome: 'stopped', reason: null, place: 'project' };
    deliverLate!({ ...EMPTY_REAP, killedPids: [4242], unreadableCount: 2, entries: [stopped], failureCode: 'connection_list', failureReason: 'GetExtendedTcpTable failed with 87', failurePass: 'last' });

    expect(lateEntries).toEqual([[stopped]]);
    // The count of processes the scan could not read is logged for a late answer too, as for one in time.
    expect(log).toHaveBeenCalledWith('[TASK-REAP] 2 same-user process(es) had an unreadable environment and were not checked');
    expect(reportHandledError.mock.calls.map((call) => call[1])).toEqual([
      { source: 'task_reap', stage: 'reap', code: 'host_timeout', host_gap: 'unknown', caller: 'task_cleanup' },
      { source: 'task_reap', stage: 'reap', code: 'connection_list', pass: 'last', caller: 'task_cleanup' },
    ]);
    expect(JSON.stringify(reportHandledError.mock.calls)).not.toContain('GetExtendedTcpTable');
    expect(log).toHaveBeenCalledWith('[TASK-REAP] a reap that timed out finished later: killed 1 leftover process(es) for 1 task(s): 4242');

    // An answer with nothing to report reaches no caller.
    deliverLate!(EMPTY_REAP);
    expect(lateEntries).toHaveLength(1);
    warn.mockRestore();
    log.mockRestore();
  });

  it('hands the caller the outcome of a Stop it stopped waiting for, reported as an answer in time would be', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let deliverLate: ((result: StopProcessResult) => void) | undefined;
    const manager = managerWithHost({
      stopReportedProcess: async (_request, _timeoutMs, onLateResult) => {
        deliverLate = onLateResult;
        throw new PtyHostTimeoutError('stopReportedProcess');
      },
    });
    const lateOutcomes: string[] = [];
    expect(await manager.stopReportedProcess(4242, 'start-4242', (outcome) => { lateOutcomes.push(outcome); })).toBe('failed');
    expect(reportHandledError.mock.calls.map((call) => call[1])).toEqual([{ source: 'task_reap', stage: 'stop', code: 'host_timeout', host_gap: 'unknown', caller: 'leftover_list' }]);

    deliverLate!({ outcome: 'stopped', failureCode: null, failurePass: null, failureCause: null, failureReason: null });
    deliverLate!({ outcome: 'failed', failureCode: 'window_list', failurePass: 'second', failureCause: 'timeout', failureReason: 'lsappinfo list did not run: timeout' });
    // A timeout's report waits on the host's scheduling gap, which with no host reads `unknown` a turn later.
    await settled();

    expect(lateOutcomes).toEqual(['stopped', 'failed']);
    expect(reportHandledError.mock.calls.map((call) => call[1])).toEqual([
      { source: 'task_reap', stage: 'stop', code: 'host_timeout', host_gap: 'unknown', caller: 'leftover_list' },
      { source: 'task_reap', stage: 'stop', code: 'window_list', pass: 'second', cause: 'timeout', host_gap: 'unknown', caller: 'leftover_list' },
    ]);
    expect(JSON.stringify(reportHandledError.mock.calls)).not.toContain('lsappinfo');
    warn.mockRestore();
  });

  // The WSL reap runs only on Windows. `process.platform` is faked as win32 and `wsl.exe`
  // is answered by a fake off-main executor, so these run on every OS, CI's Linux included.
  describe('the in-distro WSL reap', () => {
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    });

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
      setOffMainExecutor(null);
    });

    it('reports a WSL reap that failed, which used to be swallowed without a log line', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const manager = managerWithHost({ reapTaggedProcesses: async () => ({ killedPids: [], unreadableCount: 0, failureReason: null, failureCode: null, failurePass: null, failureCause: null, entries: [] }) });
      Object.assign(manager, { getShell: async () => 'wsl -d Ubuntu' });
      setOffMainExecutor(async () => { throw new Error('the pty host is not reachable'); });
      let incompleteCalls = 0;
      await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true, onIncomplete: () => { incompleteCalls += 1; } });
      expect(reportHandledError.mock.calls.map((call) => call[1])).toEqual([{ source: 'task_reap', stage: 'reap', code: 'wsl_error', caller: 'task_cleanup' }]);
      expect(warn).toHaveBeenCalledWith('[TASK-REAP] WSL reap failed (non-fatal):', expect.any(Error));
      // A Command Terminal on a WSL shell is reaped once more later, as for a failed host reap.
      expect(incompleteCalls).toBe(1);
      warn.mockRestore();
    });

    it('signals onIncomplete once when the host reap and the in-distro reap both failed', async () => {
      // The caller schedules ONE later reap per signal, so two failures must not schedule two.
      // Red-green: drop the `noteIncomplete` latch and this sees 2.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const manager = managerWithHost({
        reapTaggedProcesses: async () => ({ ...EMPTY_REAP, failureCode: 'connection_list', failureReason: 'GetExtendedTcpTable failed with 87', failurePass: 'first' }),
      });
      Object.assign(manager, { getShell: async () => 'wsl -d Ubuntu' });
      setOffMainExecutor(async () => { throw new Error('the pty host is not reachable'); });
      let incompleteCalls = 0;
      await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true, onIncomplete: () => { incompleteCalls += 1; } });
      expect(incompleteCalls).toBe(1);
      warn.mockRestore();
    });

    it('hands wsl.exe its bound as the child timeout, 5 s for the running-distro listing and 10 s for the script, with WSL_UTF8 set', async () => {
      const manager = managerWithHost({ reapTaggedProcesses: async () => ({ killedPids: [], unreadableCount: 0, failureReason: null, failureCode: null, failurePass: null, failureCause: null, entries: [] }) });
      Object.assign(manager, { getShell: async () => 'wsl -d Ubuntu' });
      const requests: HostExecRequest[] = [];
      setOffMainExecutor(async (request) => {
        requests.push(request);
        const isRunningListing = request.kind === 'execFile' && request.args.includes('--running');
        return { ok: true, stdout: isRunningListing ? 'Ubuntu\n' : '', stderr: '' };
      });
      await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true });

      // With `-d Ubuntu` in the shell there is no `-l -v` lookup: the listing, then the script.
      const wslRequests = requests.filter((request): request is Extract<HostExecRequest, { kind: 'execFile' }> => request.kind === 'execFile' && request.file === 'wsl.exe');
      expect(wslRequests).toHaveLength(2);
      const [listing, script] = wslRequests;
      expect(listing.args).toEqual(['-l', '--running', '-q']);
      expect(listing.options.timeout).toBe(5_000);
      expect(listing.options.env).toMatchObject({ WSL_UTF8: '1' });
      expect(script.args.slice(0, 5)).toEqual(['-d', 'Ubuntu', '-e', 'sh', '-c']);
      expect(script.options.timeout).toBe(10_000);
      expect(script.options.env).toMatchObject({ WSL_UTF8: '1' });
      expect(script.options.windowsHide).toBe(true);
      expect(reportHandledError).not.toHaveBeenCalled();
    });
  });

  it('asks the host nothing for a task with no usable directory: no scan can find anything to kill', async () => {
    const reapTaggedProcesses = vi.fn(async (): Promise<TaggedReapResult> => ({ killedPids: [], unreadableCount: 0, failureReason: null, failureCode: null, failurePass: null, failureCause: null, entries: [] }));
    const manager = managerWithHost({ reapTaggedProcesses });
    expect(await manager.reapTaskProcesses(null, [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true })).toEqual([]);
    expect(await manager.reapTaskProcesses(os.homedir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true })).toEqual([]);
    expect(reapTaggedProcesses).not.toHaveBeenCalled();
  });

  it('reports nothing for a reap that worked', async () => {
    const manager = managerWithHost({ reapTaggedProcesses: async () => ({ killedPids: [], unreadableCount: 0, failureReason: null, failureCode: null, failurePass: null, failureCause: null, entries: [] }) });
    await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: false });
    expect(reportHandledError).not.toHaveBeenCalled();
  });
});

// Sentry DESKTOP-71: on a Mac the OS stopped running the pty host for 4 to 15 s, and both
// `lsappinfo` attempts of a Command Terminal's reap ran out of time in pass `first`, so the
// reap failed and nothing ever reaped that terminal's leftovers. The host's watchdog line is
// faked through the same seam `agent-launch-report.test.ts` uses for DESKTOP-4C.
describe('a reap that ran out of time while the OS did not run the pty host', () => {
  const HOST_STDERR = {};
  let gap: HostSchedulingGap = 'yes';
  let marks: HostSchedulingGapMark[] = [];

  beforeEach(() => {
    gap = 'yes';
    marks = [];
    vi.mocked(trackEvent).mockClear();
    setHostSchedulingGapSource({
      mark: () => {
        const mark = { tail: HOST_STDERR, seen: marks.length };
        marks.push(mark);
        return mark;
      },
      since: () => gap,
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    setHostSchedulingGapSource(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const STOPPED: LeftoverProcessEntry = { taskId: TASK, pid: 4242, startKey: 'start-4242', label: 'node (vite)', outcome: 'stopped', reason: null, place: 'project' };

  function windowListTimedOut(pass: TaggedReapResult['failurePass']): TaggedReapResult {
    return { ...EMPTY_REAP, failureCode: 'window_list', failureReason: 'lsappinfo list did not run: timeout', failurePass: pass, failureCause: 'timeout' };
  }

  function hostNotScheduledCounts(): Array<Record<string, unknown>> {
    return vi.mocked(trackEvent).mock.calls
      .filter(([name, properties]) => name === 'app_error' && (properties as Record<string, unknown>).reason === 'reap_tool_timeout_host_not_scheduled')
      .map(([, properties]) => properties as Record<string, unknown>);
  }

  /** A host that answers each reap request with the next answer in line, the last one from then on. */
  function managerAnswering(...answers: TaggedReapResult[]): { manager: SessionManager; requests: TaggedReapRequest[] } {
    const requests: TaggedReapRequest[] = [];
    const manager = managerWithHost({
      reapTaggedProcesses: async (request) => {
        requests.push(request);
        return answers[Math.min(requests.length, answers.length) - 1];
      },
    });
    return { manager, requests };
  }

  it('reaps once more as a new host request when nothing was signalled yet, and a retry that works reports nothing', async () => {
    const { manager, requests } = managerAnswering(windowListTimedOut('first'), { ...EMPTY_REAP, killedPids: [4242], entries: [STOPPED] });

    const entries = await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true });

    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    // Each request takes its own mark as it goes out, so the retry's window is its own.
    expect(marks).toHaveLength(2);
    expect(entries).toEqual([STOPPED]);
    await settled();
    expect(reportHandledError).not.toHaveBeenCalled();
    expect(hostNotScheduledCounts()).toEqual([]);
  });

  it('counts a retry that ran out of time again, asks no third time, and leaves the report for a failure with no gap', async () => {
    const { manager, requests } = managerAnswering(windowListTimedOut('first'));

    expect(await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true })).toEqual([]);
    await settled();

    expect(requests).toHaveLength(2);
    expect(reportHandledError).not.toHaveBeenCalled();
    expect(hostNotScheduledCounts()).toEqual([{
      source: 'task_reap',
      message: 'A task leftover reap ran out of time while the OS did not run the pty host',
      reason: 'reap_tool_timeout_host_not_scheduled',
      stage: 'reap',
      code: 'window_list',
      platform: process.platform,
    }]);

    // The same failure with no gap, later in the run, is retried too, and its retry's failure still
    // reports: the count spent no latch. A `no` is asked again after the 1 s settle, since the host
    // writes its line only once it runs.
    gap = 'no';
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const later = managerAnswering(windowListTimedOut('first'));
    const reaping = later.manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true });
    // The reap resolves its folders on real I/O first: advance only once the retry's answer is in and the settle's timer is set.
    while (later.requests.length < 2) await settled();
    await settled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await reaping).toEqual([]);

    expect(later.requests).toHaveLength(2);
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(reportHandledError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Task leftover reap failed: window_list' }),
      { source: 'task_reap', stage: 'reap', code: 'window_list', pass: 'first', cause: 'timeout', host_gap: 'no', retried: 'yes', caller: 'task_cleanup' },
      {},
      ['task-reap', 'reap', 'window_list'],
      'warning',
    );
  });

  // Sentry DESKTOP-71 on 0.70.0: `lsappinfo` ran out of time twice with the app in front and
  // `host_gap: no`, and the reap was reported and never run again. Pass `first` signalled
  // nothing, so a second request is as safe without a gap as with one.
  describe('settleTaskReapFailure, without a gap', () => {
    const FIRST_PASS_TIMEOUT: TaskReapFailureToSettle = {
      stage: 'reap',
      code: 'window_list',
      pass: 'first',
      cause: 'timeout',
      hostGapMark: { tail: HOST_STDERR, seen: 0 },
      mayRetry: true,
      caller: 'task_cleanup',
    };

    async function settleWithoutGap(failure: TaskReapFailureToSettle): Promise<string> {
      gap = 'no';
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      const settling = settleTaskReapFailure(failure);
      await vi.advanceTimersByTimeAsync(1_000);
      return settling;
    }

    it('asks for one retry of a first-pass timeout whatever the gap, and reports nothing for it', async () => {
      expect(await settleWithoutGap(FIRST_PASS_TIMEOUT)).toBe('retry');
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('still reports a host request that timed out, a later pass, a Stop and a retry\'s own failure', async () => {
      expect(await settleWithoutGap({ stage: 'reap', code: 'host_timeout', hostGapMark: FIRST_PASS_TIMEOUT.hostGapMark, mayRetry: true, caller: 'task_cleanup' })).toBe('reported');
      expect(await settleWithoutGap({ ...FIRST_PASS_TIMEOUT, pass: 'second' })).toBe('reported');
      expect(await settleWithoutGap({ ...FIRST_PASS_TIMEOUT, stage: 'stop' })).toBe('reported');
      resetTaskReapFailureReports();
      expect(await settleWithoutGap({ ...FIRST_PASS_TIMEOUT, mayRetry: false, retried: true })).toBe('reported');
      expect(reportHandledError.mock.calls.at(-1)?.[1]).toEqual({ source: 'task_reap', stage: 'reap', code: 'window_list', pass: 'first', cause: 'timeout', host_gap: 'no', retried: 'yes', caller: 'task_cleanup' });
    });
  });

  // A Command Terminal is reaped once at its end and never by the startup sweep, so its caller
  // runs it again later when nothing confirmed the reap finished.
  describe('onIncomplete', () => {
    async function incompleteCalls(manager: SessionManager): Promise<number> {
      let calls = 0;
      await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true, onIncomplete: () => { calls += 1; } });
      await settled();
      return calls;
    }

    it('is called once for a failure its retry did not cure, a failure with no retry, and a host request that got no answer', async () => {
      expect(await incompleteCalls(managerAnswering(windowListTimedOut('first')).manager)).toBe(1);
      expect(await incompleteCalls(managerAnswering({ ...EMPTY_REAP, failureCode: 'connection_list', failureReason: 'GetExtendedTcpTable failed with 87', failurePass: 'first' }).manager)).toBe(1);
      expect(await incompleteCalls(managerWithHost({ reapTaggedProcesses: async () => { throw new PtyHostTimeoutError('reapTaggedProcesses'); } }))).toBe(1);
    });

    it('is never called for a reap that worked, or a failure its retry cured', async () => {
      expect(await incompleteCalls(managerAnswering({ ...EMPTY_REAP, entries: [STOPPED] }).manager)).toBe(0);
      expect(await incompleteCalls(managerAnswering(windowListTimedOut('first'), { ...EMPTY_REAP, entries: [STOPPED] }).manager)).toBe(0);
    });
  });

  it('counts a timeout in a later pass and never reaps again: the graceful kills already went out', async () => {
    const { manager, requests } = managerAnswering(windowListTimedOut('second'));

    await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true });
    await settled();

    expect(requests).toHaveLength(1);
    expect(reportHandledError).not.toHaveBeenCalled();
    expect(hostNotScheduledCounts().map((properties) => properties.code)).toEqual(['window_list']);
  });

  it('counts a host request that ran out of time and never retries it, then retries from its late answer', async () => {
    const requests: TaggedReapRequest[] = [];
    let deliverLate: ((result: TaggedReapResult) => void) | undefined;
    const manager = managerWithHost({
      reapTaggedProcesses: async (request, _timeoutMs, onLateResult) => {
        requests.push(request);
        if (requests.length === 1) {
          deliverLate = onLateResult;
          throw new PtyHostTimeoutError('reapTaggedProcesses');
        }
        return { ...EMPTY_REAP, killedPids: [4242], entries: [STOPPED] };
      },
    });
    const lateEntries: LeftoverProcessEntry[][] = [];

    expect(await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], {
      caller: 'task_cleanup',
      stop: true,
      onLateEntries: (late) => { lateEntries.push(late); },
    })).toEqual([]);
    await settled();
    // The host still runs that reap, and its answer still comes: a second one now would queue behind it.
    expect(requests).toHaveLength(1);
    expect(hostNotScheduledCounts().map((properties) => properties.code)).toEqual(['host_timeout']);

    // Its late answer ran out of time on `lsappinfo` in pass `first`: reaped once more, and what
    // that reap stopped reaches the caller as a late answer's would.
    deliverLate!(windowListTimedOut('first'));
    await settled();

    expect(requests).toHaveLength(2);
    expect(lateEntries).toEqual([[STOPPED]]);
    expect(reportHandledError).not.toHaveBeenCalled();
    expect(hostNotScheduledCounts().map((properties) => properties.code)).toEqual(['host_timeout']);
  });

  it('counts a Stop that ran out of time and never stops again: the user can press Stop once more', async () => {
    let stops = 0;
    const manager = managerWithHost({
      stopReportedProcess: async () => {
        stops += 1;
        return { outcome: 'failed', failureCode: 'window_list', failurePass: 'first', failureCause: 'timeout', failureReason: 'lsappinfo list did not run: timeout' };
      },
    });

    expect(await manager.stopReportedProcess(4242, 'start-4242')).toBe('failed');
    await settled();

    expect(stops).toBe(1);
    expect(reportHandledError).not.toHaveBeenCalled();
    expect(hostNotScheduledCounts().map((properties) => [properties.stage, properties.code])).toEqual([['stop', 'window_list']]);
  });

  it('reports a failure that did not run out of time at once, with no gap read', async () => {
    const { manager, requests } = managerAnswering({ ...EMPTY_REAP, failureCode: 'connection_list', failureReason: 'GetExtendedTcpTable failed with 87', failurePass: 'first' });

    await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true });

    expect(requests).toHaveLength(1);
    expect(reportHandledError.mock.calls.map((call) => call[1])).toEqual([{ source: 'task_reap', stage: 'reap', code: 'connection_list', pass: 'first', caller: 'task_cleanup' }]);
    expect(hostNotScheduledCounts()).toEqual([]);
  });

  it('counts a first-pass timeout and never retries while the app is shutting down', async () => {
    isShuttingDown.mockReturnValue(true);
    const { manager, requests } = managerAnswering(windowListTimedOut('first'));

    expect(await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true })).toEqual([]);
    await settled();

    expect(requests).toHaveLength(1);
    expect(reportHandledError).not.toHaveBeenCalled();
    expect(hostNotScheduledCounts().map((properties) => properties.code)).toEqual(['window_list']);
  });

  describe('a failure that may not retry never holds the caller on the gap settle', () => {
    /** Resolves true when the reap returned while the settle timer was still pending. */
    async function returnsBeforeSettle(manager: SessionManager): Promise<boolean> {
      let returned = false;
      const reaping = manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true }).then(() => { returned = true; });
      // The reap resolves its folders on real I/O first: wait for the host request, which takes its mark as it goes out.
      while (marks.length === 0) await settled();
      for (let turn = 0; turn < 20 && !returned; turn += 1) await settled();
      const returnedWithoutTimer = returned;
      expect(reportHandledError).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      await reaping;
      return returnedWithoutTimer;
    }

    beforeEach(() => {
      gap = 'no';
      vi.useFakeTimers({ toFake: ['setTimeout'] });
    });

    it('for a timeout in a later pass', async () => {
      const { manager } = managerAnswering(windowListTimedOut('second'));

      expect(await returnsBeforeSettle(manager)).toBe(true);

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toEqual({ source: 'task_reap', stage: 'reap', code: 'window_list', pass: 'second', cause: 'timeout', host_gap: 'no', caller: 'task_cleanup' });
    });

    it('for a host request that timed out', async () => {
      const manager = managerWithHost({ reapTaggedProcesses: async () => { throw new PtyHostTimeoutError('reapTaggedProcesses'); } });

      expect(await returnsBeforeSettle(manager)).toBe(true);

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toEqual({ source: 'task_reap', stage: 'reap', code: 'host_timeout', host_gap: 'no', caller: 'task_cleanup' });
    });
  });

  it('hands back the kills of both attempts but only the retry\'s entries when the retry runs in time, and says it reaps once more', async () => {
    const retriedEntry: LeftoverProcessEntry = { ...STOPPED, pid: 5151, startKey: 'start-5151' };
    const { manager, requests } = managerAnswering(
      { ...windowListTimedOut('first'), killedPids: [4242], entries: [STOPPED] },
      { ...EMPTY_REAP, killedPids: [5151], entries: [retriedEntry] },
    );

    const entries = await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true });

    expect(requests).toHaveLength(2);
    // The retry's scan lists every process again, so the first answer's entry is not repeated.
    expect(entries).toEqual([retriedEntry]);
    const reapOnceMoreLogs = vi.mocked(console.log).mock.calls.filter(([line]) => String(line).includes('reaping once more'));
    expect(reapOnceMoreLogs).toHaveLength(1);
    expect(console.log).toHaveBeenCalledWith(`[TASK-REAP] killed 2 leftover process(es) for 1 task(s): 4242, 5151`);
  });

  it('never retries the retry of a late answer, counts its failure, and logs what a late retry killed', async () => {
    const requests: TaggedReapRequest[] = [];
    let deliverLate: ((result: TaggedReapResult) => void) | undefined;
    const manager = managerWithHost({
      reapTaggedProcesses: async (request, _timeoutMs, onLateResult) => {
        requests.push(request);
        if (requests.length === 1) {
          deliverLate = onLateResult;
          throw new PtyHostTimeoutError('reapTaggedProcesses');
        }
        // The retry ran out of time in pass `first` again, after killing one process.
        return { ...windowListTimedOut('first'), killedPids: [4242], entries: [STOPPED] };
      },
    });
    const lateEntries: LeftoverProcessEntry[][] = [];
    await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true, onLateEntries: (late) => { lateEntries.push(late); } });
    await settled();

    deliverLate!(windowListTimedOut('first'));
    await settled();
    await settled();

    // One request, the late answer's one retry, and no third.
    expect(requests).toHaveLength(2);
    expect(reportHandledError).not.toHaveBeenCalled();
    expect(hostNotScheduledCounts().map((properties) => properties.code)).toEqual(['host_timeout', 'window_list']);
    expect(lateEntries).toEqual([[STOPPED]]);
    expect(console.log).toHaveBeenCalledWith('[TASK-REAP] a reap that timed out finished later: killed 1 leftover process(es) for 1 task(s): 4242');
  });

  it('makes no second request for a late answer whose task has a live or starting session again, and counts the failure once', async () => {
    const requests: TaggedReapRequest[] = [];
    let deliverLate: ((result: TaggedReapResult) => void) | undefined;
    const manager = managerWithHost({
      reapTaggedProcesses: async (request, _timeoutMs, onLateResult) => {
        requests.push(request);
        deliverLate = onLateResult;
        throw new PtyHostTimeoutError('reapTaggedProcesses');
      },
    });
    const liveTaskIds: string[] = [];
    Object.assign(manager, { hasLiveOrStartingSession: (taskId: string) => { liveTaskIds.push(taskId); return taskId === TASK; } });
    await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true });
    await settled();

    deliverLate!(windowListTimedOut('first'));
    await settled();
    await settled();

    expect(liveTaskIds).toContain(TASK);
    expect(requests).toHaveLength(1);
    expect(reportHandledError).not.toHaveBeenCalled();
    expect(hostNotScheduledCounts().map((properties) => properties.code)).toEqual(['host_timeout', 'window_list']);
  });

  it('reports, not counts, a late answer it could not retry for a live task when the OS ran the host', async () => {
    gap = 'no';
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const requests: TaggedReapRequest[] = [];
    let deliverLate: ((result: TaggedReapResult) => void) | undefined;
    const manager = managerWithHost({
      reapTaggedProcesses: async (request, _timeoutMs, onLateResult) => {
        requests.push(request);
        deliverLate = onLateResult;
        throw new PtyHostTimeoutError('reapTaggedProcesses');
      },
    });
    Object.assign(manager, { hasLiveOrStartingSession: () => true });
    await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true });
    await vi.advanceTimersByTimeAsync(1_000);

    deliverLate!(windowListTimedOut('first'));
    await settled();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(requests).toHaveLength(1);
    expect(hostNotScheduledCounts()).toEqual([]);
    expect(reportHandledError.mock.calls.map((call) => call[1])).toEqual([
      { source: 'task_reap', stage: 'reap', code: 'host_timeout', host_gap: 'no', caller: 'task_cleanup' },
      { source: 'task_reap', stage: 'reap', code: 'window_list', pass: 'first', cause: 'timeout', host_gap: 'no', caller: 'task_cleanup' },
    ]);
  });

  it('counts the same stage and code in usage analytics once per run, warns every time, and counts again after a reset', () => {
    countTaskReapHostNotScheduled('reap', 'window_list');
    countTaskReapHostNotScheduled('reap', 'window_list');

    expect(hostNotScheduledCounts()).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledTimes(2);

    resetTaskReapFailureReports();
    countTaskReapHostNotScheduled('reap', 'window_list');

    expect(hostNotScheduledCounts()).toHaveLength(2);
    expect(console.warn).toHaveBeenCalledTimes(3);
  });

  it('still returns the reap and runs no retry when the failure report itself throws', async () => {
    reportHandledError.mockImplementationOnce(() => { throw new Error('the reporter is down'); });
    const { manager, requests } = managerAnswering({ ...EMPTY_REAP, killedPids: [4242], entries: [STOPPED], failureCode: 'connection_list', failureReason: 'GetExtendedTcpTable failed with 87', failurePass: 'first' });

    const entries = await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: true });
    await settled();

    expect(entries).toEqual([STOPPED]);
    expect(requests).toHaveLength(1);
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith('[TASK-REAP] a reap failure report failed:', expect.objectContaining({ message: 'the reporter is down' }));
  });

  it('reports a late answer\'s handler that throws through the session reporter, with no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      let deliverLate: ((result: TaggedReapResult) => void) | undefined;
      const manager = managerWithHost({
        reapTaggedProcesses: async (_request, _timeoutMs, onLateResult) => {
          deliverLate = onLateResult;
          throw new PtyHostTimeoutError('reapTaggedProcesses');
        },
      });
      const handlerError = new Error('the caller\'s late handler threw');
      await manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], {
        caller: 'task_cleanup',
        stop: true,
        onLateEntries: () => { throw handlerError; },
      });
      await settled();

      deliverLate!({ ...EMPTY_REAP, entries: [STOPPED] });
      await settled();
      await settled();

      expect(sessionManagerReport).toHaveBeenCalledTimes(1);
      expect(sessionManagerReport).toHaveBeenCalledWith(handlerError, { tags: { stage: 'late_reap_answer' } });
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  // Sentry DESKTOP-71 on 0.72.0: a Command Terminal's reap ran out of time, retried inline and
  // failed again, and was reported before the reaper's own later reap ran a minute after. A
  // later reap that finishes means the cleanup worked, so the report waits for it. These run the
  // real reaper over the real SessionManager reap, with the OS running the host the whole time.
  describe('a Command Terminal reap the reaper runs again a minute later', () => {
    function removedTerminal(): Session {
      return {
        id: 'session-1',
        taskId: TASK,
        projectId: 'project-1',
        pid: 4242,
        status: 'exited',
        shell: '/bin/bash',
        cwd: os.tmpdir(),
        startedAt: '2026-12-14T10:00:00.000Z',
        exitCode: 0,
        resuming: false,
        transient: true,
        commandTerminalSlot: 'slot-1',
        commandTerminalLabel: 'Start the dev server',
      } as Session;
    }

    /** The real reaper, whose reap is the real SessionManager reap over a host answering in line. */
    function reaperOver(manager: SessionManager, options: { tagIsLive?: () => boolean; onReaper?: (reaper: CommandTerminalLeftoverReaper) => void } = {}): EventEmitter {
      const sessionManager = new EventEmitter();
      const reaper = new CommandTerminalLeftoverReaper({
        sessionManager: sessionManager as never,
        reap: async (projectPath, task, _wslDistros, reportHold) => {
          let incomplete = false;
          await manager.reapTaskProcesses(projectPath, [{ id: task.id, worktreePath: task.worktree_path }], {
            stop: true,
            caller: 'command_terminal',
            reportHold,
            onIncomplete: () => { incomplete = true; },
          });
          return incomplete ? 'failed' : 'done';
        },
        tagIsLive: options.tagIsLive ?? (() => false),
        isShuttingDown: () => false,
        delayMs: 0,
      });
      reaper.start();
      options.onReaper?.(reaper);
      return sessionManager;
    }

    /** Run real I/O and the given timers until `condition` holds. */
    async function until(condition: () => boolean): Promise<void> {
      // The reap resolves its folders on real I/O, which can outlast any count of loop turns on a
      // busy runner. Only setTimeout is faked, so this deadline is real time.
      const deadline = Date.now() + 4_000;
      while (!condition() && Date.now() < deadline) {
        await settled();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(condition()).toBe(true);
    }

    /** Past the gap's settle, so a failure that settles behind the caller has landed. */
    async function pastGapSettle(): Promise<void> {
      await settled();
      await vi.advanceTimersByTimeAsync(1_000);
      await settled();
    }

    function laterReapCounts(): Array<Record<string, unknown>> {
      return vi.mocked(trackEvent).mock.calls
        .filter(([name, properties]) => name === 'app_error' && String((properties as Record<string, unknown>).reason).startsWith('reap_failed_later_reap'))
        .map(([, properties]) => properties as Record<string, unknown>);
    }

    beforeEach(() => {
      gap = 'no';
      vi.useFakeTimers({ toFake: ['setTimeout'] });
    });

    it('sends nothing for a reap that failed inline when the reap a minute later finishes, and counts it', async () => {
      const { manager, requests } = managerAnswering(windowListTimedOut('first'), windowListTimedOut('first'), EMPTY_REAP);
      reaperOver(manager).emit('session-removed', 'session-1', removedTerminal());

      // The first reap and its inline retry both time out; the retry's failure settles behind it.
      await until(() => requests.length === 2);
      await pastGapSettle();
      expect(reportHandledError).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_RETRY_DELAY_MS);
      await until(() => requests.length === 3);
      await pastGapSettle();

      expect(reportHandledError).not.toHaveBeenCalled();
      expect(laterReapCounts()).toEqual([{
        source: 'task_reap',
        message: 'A task leftover reap failed and the later reap finished',
        reason: 'reap_failed_later_reap_done',
        stage: 'reap',
        code: 'window_list',
        caller: 'command_terminal',
        platform: process.platform,
      }]);
    });

    it('sends one report, naming the caller and that the later reap failed too, when both fail', async () => {
      const { manager, requests } = managerAnswering(windowListTimedOut('first'));
      reaperOver(manager).emit('session-removed', 'session-1', removedTerminal());

      await until(() => requests.length === 2);
      await pastGapSettle();
      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_RETRY_DELAY_MS);
      await until(() => requests.length === 4);
      await pastGapSettle();

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Task leftover reap failed: window_list' }),
        {
          source: 'task_reap',
          stage: 'reap',
          code: 'window_list',
          pass: 'first',
          cause: 'timeout',
          host_gap: 'no',
          retried: 'yes',
          caller: 'command_terminal',
          later_reap: 'failed',
        },
        {},
        ['task-reap', 'reap', 'window_list'],
        'warning',
      );
      expect(laterReapCounts()).toEqual([]);
    });

    it('counts, not reports, a failure whose later reap never ran because a terminal runs under the tag again', async () => {
      let tagLive = false;
      const { manager, requests } = managerAnswering(windowListTimedOut('first'));
      reaperOver(manager, { tagIsLive: () => tagLive }).emit('session-removed', 'session-1', removedTerminal());

      await until(() => requests.length === 2);
      await pastGapSettle();
      tagLive = true;
      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_RETRY_DELAY_MS);
      await pastGapSettle();

      expect(requests).toHaveLength(2);
      expect(reportHandledError).not.toHaveBeenCalled();
      expect(laterReapCounts()).toEqual([expect.objectContaining({ reason: 'reap_failed_later_reap_skipped', caller: 'command_terminal' })]);
    });

    it('counts, not reports, a failure whose later reap a dispose dropped', async () => {
      const built: { reaper?: CommandTerminalLeftoverReaper } = {};
      const { manager, requests } = managerAnswering(windowListTimedOut('first'));
      reaperOver(manager, { onReaper: (reaper) => { built.reaper = reaper; } }).emit('session-removed', 'session-1', removedTerminal());

      await until(() => requests.length === 2);
      await pastGapSettle();
      if (!built.reaper) throw new Error('the reaper was never built');
      built.reaper.dispose();
      await vi.advanceTimersByTimeAsync(COMMAND_TERMINAL_REAP_RETRY_DELAY_MS);
      await pastGapSettle();

      expect(requests).toHaveLength(2);
      expect(reportHandledError).not.toHaveBeenCalled();
      expect(laterReapCounts()).toEqual([expect.objectContaining({ reason: 'reap_failed_later_reap_skipped', caller: 'command_terminal' })]);
    });

    it('reports a Done move\'s failure at once, naming its caller, since nothing reaps that task again', async () => {
      const { manager } = managerAnswering({ ...EMPTY_REAP, failureCode: 'connection_list', failureReason: 'GetExtendedTcpTable failed with 87', failurePass: 'first' });

      const reaping = manager.reapTaskProcesses(os.tmpdir(), [{ id: TASK, worktreePath: null }], { stop: true, caller: 'done_move' });
      await until(() => reportHandledError.mock.calls.length > 0);
      await reaping;

      expect(reportHandledError.mock.calls[0][1]).toEqual({ source: 'task_reap', stage: 'reap', code: 'connection_list', pass: 'first', caller: 'done_move' });
    });
  });
});

describe('SessionManager hands the host the worktree as its real path', () => {
  const temporaryRoots: string[] = [];

  afterEach(() => {
    for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  function makeTemporaryDirectory(prefix: string): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    temporaryRoots.push(directory);
    return directory;
  }

  /** A manager whose host records each reap request. The project is a usable root, so no task is filtered out. */
  function capturingManager(): { manager: SessionManager; project: string; requests: TaggedReapRequest[] } {
    const requests: TaggedReapRequest[] = [];
    const manager = managerWithHost({
      reapTaggedProcesses: async (request) => {
        requests.push(request);
        return EMPTY_REAP;
      },
    });
    return { manager, project: makeTemporaryDirectory('kng-reap-project-'), requests };
  }

  it('sends the real path of a worktree reached through a link, never the link', async () => {
    const { manager, project, requests } = capturingManager();
    const realWorktree = makeTemporaryDirectory('kng-reap-real-');
    const linkParent = makeTemporaryDirectory('kng-reap-link-');
    const linkedWorktree = path.join(linkParent, 'worktree');
    // A junction needs no privilege on Windows; elsewhere a plain directory link.
    fs.symlinkSync(realWorktree, linkedWorktree, process.platform === 'win32' ? 'junction' : 'dir');
    const realPath = await fs.promises.realpath(realWorktree);
    // Positive control: the link resolves to the real directory and reads differently, so a
    // reap that passed the stored path through would send something else.
    expect(await fs.promises.realpath(linkedWorktree)).toBe(realPath);
    expect(linkedWorktree).not.toBe(realPath);

    await manager.reapTaskProcesses(project, [{ id: TASK, worktreePath: linkedWorktree }], { caller: 'task_cleanup', stop: false });

    expect(requests).toHaveLength(1);
    expect(requests[0].tasks).toHaveLength(1);
    const [sentTask] = requests[0].tasks;
    expect(sentTask.taskId).toBe(TASK);
    expect(sentTask.worktreePath).toBe(realPath);
    expect(sentTask.worktreePath).not.toBe(linkedWorktree);
  });

  it('sends a worktree path that does not resolve as stored, and still reaps', async () => {
    const { manager, project, requests } = capturingManager();
    const missingWorktree = path.join(project, '.kangentic', 'worktrees', 'gone');
    // Positive control: nothing is there, so the real path lookup fails.
    expect(fs.existsSync(missingWorktree)).toBe(false);

    await manager.reapTaskProcesses(project, [{ id: TASK, worktreePath: missingWorktree }], { caller: 'task_cleanup', stop: false });

    expect(requests).toHaveLength(1);
    expect(requests[0].tasks).toHaveLength(1);
    expect(requests[0].tasks[0].worktreePath).toBe(missingWorktree);
  });

  it('sends no worktree for a task that has none', async () => {
    const { manager, project, requests } = capturingManager();

    await manager.reapTaskProcesses(project, [{ id: TASK, worktreePath: null }], { caller: 'task_cleanup', stop: false });

    expect(requests).toHaveLength(1);
    expect(requests[0].tasks[0].worktreePath).toBeNull();
  });
});
