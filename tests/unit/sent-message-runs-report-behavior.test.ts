/**
 * What `sentMessageRunReporter` sends from the real sent-message-runs code: a
 * repository that throws while revising, applying a parked revision, or being
 * read is reported with its stage, never throws out into the delivery's outcome
 * handler, and carries no error text. Each test loads a fresh module so the
 * reporter's latch and the parked-revision map start empty.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutomationRunRepository } from '../../src/main/db/repositories/automation-run-repository';
import type { InjectionReport } from '../../src/main/transition-engine/terminal-submit-scheduler';

const { reportHandledError } = vi.hoisted(() => ({ reportHandledError: vi.fn() }));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));

const SECRET_TEXT = 'secret task title /mock/private/path';

function failedReport(): InjectionReport {
  return {
    taskId: 'task',
    sessionId: 'session',
    commands: ['Start on this'],
    outcome: 'failed',
    reason: 'It broke.',
    unconfirmedCommands: [],
    discardedDraft: null,
    interruptedTurn: false,
    escalated: false,
  };
}

function throwingRuns(): AutomationRunRepository {
  return {
    reviseOutcome: vi.fn(() => {
      throw new TypeError(SECRET_TEXT);
    }),
  } as unknown as AutomationRunRepository;
}

function expectOneReport(stage: string): void {
  expect(reportHandledError).toHaveBeenCalledTimes(1);
  const [copy, tags] = reportHandledError.mock.calls[0];
  expect(copy.message).toBe('Handled sent_message_run failure: TypeError');
  expect(tags).toMatchObject({ source: 'sent_message_run', stage });
  expect(JSON.stringify(reportHandledError.mock.calls[0])).not.toContain('secret task title');
  expect(JSON.stringify(reportHandledError.mock.calls[0])).not.toContain('/mock/private/path');
}

describe('sentMessageRunReporter in the real module', () => {
  beforeEach(() => {
    reportHandledError.mockClear();
    vi.resetModules();
  });

  it('reports stage revise when reviseOutcome throws inside reviseSentRun, and throws nothing out', async () => {
    const { reviseSentRun } = await import('../../src/main/automations/sent-message-runs');
    expect(() => reviseSentRun(throwingRuns(), 'run-revise', failedReport())).not.toThrow();
    expectOneReport('revise');
  });

  it('reports stage revise when reviseOutcome throws inside revisingSentRun, and still runs the outcome handler', async () => {
    const { revisingSentRun } = await import('../../src/main/automations/sent-message-runs');
    const onOutcome = vi.fn();
    const wrapped = revisingSentRun(() => throwingRuns(), 'run-revising', onOutcome);
    const report = failedReport();
    expect(() => wrapped(report)).not.toThrow();
    expectOneReport('revise');
    expect(onOutcome).toHaveBeenCalledWith(report);
  });

  it('reports stage apply_parked when reviseOutcome throws inside applyParkedRevision', async () => {
    const { reviseSentRun, applyParkedRevision } = await import('../../src/main/automations/sent-message-runs');
    const notFinished = { reviseOutcome: vi.fn(() => 'not_finished') } as unknown as AutomationRunRepository;
    reviseSentRun(notFinished, 'run-parked', failedReport());
    expect(reportHandledError).not.toHaveBeenCalled();

    expect(() => applyParkedRevision(throwingRuns(), 'run-parked')).not.toThrow();
    expectOneReport('apply_parked');
  });

  it('reports stage read_runs when the repository getter throws, and still runs the outcome handler', async () => {
    const { revisingSentRun } = await import('../../src/main/automations/sent-message-runs');
    const onOutcome = vi.fn();
    const wrapped = revisingSentRun(() => {
      throw new TypeError(SECRET_TEXT);
    }, 'run-read', onOutcome);
    const report = failedReport();
    expect(() => wrapped(report)).not.toThrow();
    expectOneReport('read_runs');
    expect(onOutcome).toHaveBeenCalledWith(report);
  });

  it('does not read the repository for an outcome that revises nothing', async () => {
    const { revisingSentRun } = await import('../../src/main/automations/sent-message-runs');
    const readRuns = vi.fn(() => throwingRuns());
    const onOutcome = vi.fn();
    revisingSentRun(readRuns, 'run-quiet', onOutcome)({ ...failedReport(), outcome: 'confirmed' });
    expect(readRuns).not.toHaveBeenCalled();
    expect(onOutcome).toHaveBeenCalledTimes(1);
    expect(reportHandledError).not.toHaveBeenCalled();
  });
});
