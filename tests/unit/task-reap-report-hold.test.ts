/**
 * A Command Terminal reaper holds its reap failure reports until its later reap
 * settles them (src/main/pty/task-reap-failure-report.ts, `TaskReapReportHold`,
 * Sentry DESKTOP-71). A failure the later reap fixes broke nothing, so it is
 * counted in usage analytics and never sent to Sentry. These tests drive the real
 * hold; only the two sinks (Sentry and usage analytics) are stand-ins.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { reportHandledError, trackEvent } = vi.hoisted(() => ({ reportHandledError: vi.fn(), trackEvent: vi.fn() }));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));
vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent, sanitizeErrorMessage: (message: string) => message }));

import {
  TaskReapReportHold,
  holdOutcomeAfterReap,
  reportOrHoldTaskReapFailure,
  reportTaskReapFailure,
  resetTaskReapFailureReports,
  type HeldTaskReapReport,
} from '../../src/main/pty/task-reap-failure-report';

const PROCESS_LIST_REPORT: HeldTaskReapReport = { stage: 'reap', code: 'process_list', caller: 'lost_command_terminal', pass: 'first' };

/** The tags of every report Sentry was sent, in order. */
function sentTags(): Array<Record<string, string>> {
  return reportHandledError.mock.calls.map((call) => call[1] as Record<string, string>);
}

/** The `app_error` counts for a reason, as the properties usage analytics got. */
function countsFor(reason: string): Array<Record<string, unknown>> {
  return trackEvent.mock.calls
    .filter(([name, properties]) => name === 'app_error' && (properties as Record<string, unknown>).reason === reason)
    .map(([, properties]) => properties as Record<string, unknown>);
}

beforeEach(() => {
  vi.restoreAllMocks();
  reportHandledError.mockReset();
  trackEvent.mockReset();
  resetTaskReapFailureReports();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

describe('TaskReapReportHold.settle', () => {
  it('keeps a held report back until the hold settles', () => {
    const hold = new TaskReapReportHold();
    hold.hold(PROCESS_LIST_REPORT);
    expect(reportHandledError).not.toHaveBeenCalled();
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it('sends each held report plainly, with no later_reap tag, when no later reap was due', () => {
    const hold = new TaskReapReportHold();
    hold.hold(PROCESS_LIST_REPORT);
    hold.hold({ stage: 'reap', code: 'window_list', caller: 'lost_command_terminal', pass: 'second', cause: 'exit_code' });

    hold.settle('none_due');

    expect(sentTags()).toEqual([
      { source: 'task_reap', stage: 'reap', code: 'process_list', pass: 'first', caller: 'lost_command_terminal' },
      { source: 'task_reap', stage: 'reap', code: 'window_list', pass: 'second', cause: 'exit_code', caller: 'lost_command_terminal' },
    ]);
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it('sends each held report with later_reap failed when the later reap failed too', () => {
    const hold = new TaskReapReportHold();
    hold.hold(PROCESS_LIST_REPORT);

    hold.settle('failed');

    expect(sentTags()).toEqual([
      { source: 'task_reap', stage: 'reap', code: 'process_list', pass: 'first', caller: 'lost_command_terminal', later_reap: 'failed' },
    ]);
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it('sends nothing to Sentry and counts the failure when the later reap finished', () => {
    const hold = new TaskReapReportHold();
    hold.hold(PROCESS_LIST_REPORT);

    hold.settle('done');

    expect(reportHandledError).not.toHaveBeenCalled();
    expect(trackEvent).toHaveBeenCalledTimes(1);
    expect(trackEvent).toHaveBeenCalledWith('app_error', {
      source: 'task_reap',
      message: 'A task leftover reap failed and the later reap finished',
      reason: 'reap_failed_later_reap_done',
      stage: 'reap',
      code: 'process_list',
      platform: process.platform,
      caller: 'lost_command_terminal',
    });
  });

  it('sends nothing to Sentry and counts the failure when the later reap never ran', () => {
    const hold = new TaskReapReportHold();
    hold.hold(PROCESS_LIST_REPORT);

    hold.settle('skipped');

    expect(reportHandledError).not.toHaveBeenCalled();
    expect(trackEvent).toHaveBeenCalledTimes(1);
    expect(trackEvent).toHaveBeenCalledWith('app_error', expect.objectContaining({
      source: 'task_reap',
      message: 'A task leftover reap failed and the later reap did not run',
      reason: 'reap_failed_later_reap_skipped',
      stage: 'reap',
      code: 'process_list',
    }));
  });

  it('lets the first settle win and ignores a later one', () => {
    const hold = new TaskReapReportHold();
    hold.hold(PROCESS_LIST_REPORT);

    hold.settle('done');
    hold.settle('failed');
    hold.settle('none_due');

    expect(reportHandledError).not.toHaveBeenCalled();
    expect(countsFor('reap_failed_later_reap_done')).toHaveLength(1);
    expect(countsFor('reap_failed_later_reap_skipped')).toHaveLength(0);
  });

  it('settles a held report once: a second settle never sends it again', () => {
    const hold = new TaskReapReportHold();
    hold.hold(PROCESS_LIST_REPORT);

    hold.settle('failed');
    hold.settle('failed');

    expect(reportHandledError).toHaveBeenCalledTimes(1);
  });
});

describe('TaskReapReportHold.hold after the outcome', () => {
  it.each([
    ['failed', { later_reap: 'failed' }],
    ['none_due', {}],
  ] as const)('sends a report that arrives after a %s settle, as that outcome says', (outcome, extraTags) => {
    const hold = new TaskReapReportHold();
    hold.settle(outcome);
    expect(reportHandledError).not.toHaveBeenCalled();

    hold.hold(PROCESS_LIST_REPORT);

    expect(sentTags()).toEqual([
      { source: 'task_reap', stage: 'reap', code: 'process_list', pass: 'first', caller: 'lost_command_terminal', ...extraTags },
    ]);
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it('counts a report that arrives after a done settle, and sends nothing', () => {
    const hold = new TaskReapReportHold();
    hold.settle('done');

    hold.hold(PROCESS_LIST_REPORT);

    expect(reportHandledError).not.toHaveBeenCalled();
    expect(countsFor('reap_failed_later_reap_done')).toHaveLength(1);
  });

  it('counts a report that arrives after a skipped settle, and sends nothing', () => {
    const hold = new TaskReapReportHold();
    hold.settle('skipped');

    hold.hold(PROCESS_LIST_REPORT);

    expect(reportHandledError).not.toHaveBeenCalled();
    expect(countsFor('reap_failed_later_reap_skipped')).toHaveLength(1);
  });
});

describe('the count behind a later reap', () => {
  it('counts a stage, code and outcome once per run, however many holds settle it', () => {
    for (let holdNumber = 0; holdNumber < 2; holdNumber += 1) {
      const hold = new TaskReapReportHold();
      hold.hold(PROCESS_LIST_REPORT);
      hold.settle('done');
    }
    expect(countsFor('reap_failed_later_reap_done')).toHaveLength(1);
  });

  it('counts a different code, a different stage and a different outcome separately', () => {
    const settleAlone = (report: HeldTaskReapReport, outcome: 'done' | 'skipped'): void => {
      const hold = new TaskReapReportHold();
      hold.hold(report);
      hold.settle(outcome);
    };
    settleAlone(PROCESS_LIST_REPORT, 'done');
    settleAlone({ ...PROCESS_LIST_REPORT, code: 'window_list' }, 'done');
    settleAlone({ ...PROCESS_LIST_REPORT, stage: 'stop' }, 'done');
    settleAlone(PROCESS_LIST_REPORT, 'skipped');

    expect(countsFor('reap_failed_later_reap_done').map((properties) => [properties.stage, properties.code])).toEqual([
      ['reap', 'process_list'],
      ['reap', 'window_list'],
      ['stop', 'process_list'],
    ]);
    expect(countsFor('reap_failed_later_reap_skipped')).toHaveLength(1);
  });

  it('counts again after the run state is reset', () => {
    const settleDone = (): void => {
      const hold = new TaskReapReportHold();
      hold.hold(PROCESS_LIST_REPORT);
      hold.settle('done');
    };
    settleDone();
    resetTaskReapFailureReports();
    settleDone();
    expect(countsFor('reap_failed_later_reap_done')).toHaveLength(2);
  });

  it('logs every settled failure locally, though it counts a repeat once', () => {
    const hold = new TaskReapReportHold();
    hold.hold(PROCESS_LIST_REPORT);
    hold.hold(PROCESS_LIST_REPORT);
    hold.settle('done');
    expect(console.log).toHaveBeenCalledTimes(2);
    expect(countsFor('reap_failed_later_reap_done')).toHaveLength(1);
  });
});

describe('holding and the once-per-launch report key', () => {
  it('spends no key by holding: the same stage and code still reports plainly after a done settle', () => {
    const hold = new TaskReapReportHold();
    hold.hold(PROCESS_LIST_REPORT);
    hold.settle('done');
    expect(reportHandledError).not.toHaveBeenCalled();

    reportTaskReapFailure({ stage: 'reap', code: 'process_list', caller: 'task_cleanup' });

    expect(sentTags()).toEqual([{ source: 'task_reap', stage: 'reap', code: 'process_list', caller: 'task_cleanup' }]);
  });

  it('spends the key when a held report is finally sent, so a repeat of it does not send twice', () => {
    const hold = new TaskReapReportHold();
    hold.hold(PROCESS_LIST_REPORT);
    hold.settle('failed');

    reportTaskReapFailure({ stage: 'reap', code: 'process_list', caller: 'task_cleanup' });

    expect(reportHandledError).toHaveBeenCalledTimes(1);
  });

  it('sends at once with no hold, and keeps back with one', () => {
    reportOrHoldTaskReapFailure(PROCESS_LIST_REPORT, null);
    expect(reportHandledError).toHaveBeenCalledTimes(1);

    const hold = new TaskReapReportHold();
    reportOrHoldTaskReapFailure({ ...PROCESS_LIST_REPORT, code: 'window_list' }, hold);
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    hold.settle('failed');
    expect(reportHandledError).toHaveBeenCalledTimes(2);
  });
});

describe('holdOutcomeAfterReap', () => {
  it.each([
    ['later', true, 'done'],
    ['later', false, 'failed'],
    ['first', true, 'none_due'],
    ['first', false, 'reap_later'],
  ] as const)('answers %s attempt, finished %s, with %s', (attempt, finished, expected) => {
    expect(holdOutcomeAfterReap(attempt, finished)).toBe(expected);
  });
});
