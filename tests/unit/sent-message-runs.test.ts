/**
 * An enter message's run row revised from its delivery's outcome
 * (src/main/automations/sent-message-runs.ts).
 *
 * An enter row records "Sent" (or "Sent with the move.") once its message is
 * handed off, because the move cannot wait for it. On 2026-12-05 a card pulled
 * back out of a column had its message cancelled, and the run log went on
 * saying it was sent. The delivery's outcome now revises the row: a cancel
 * reads `interrupted`, a failure `failed` with its reason. The outcome can
 * arrive before the runner has written the row, so that order is covered too.
 *
 * Drives a REAL engine over a real database, so the rows asserted are what
 * `kangentic_get_automation_runs` reads.
 *
 * Tier: Unit (real better-sqlite3, in memory).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type DatabaseType from 'better-sqlite3';
import { openTestDatabase } from './helpers/test-database';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { AutomationRepository } from '../../src/main/db/repositories/automation-repository';
import { AutomationRunRepository } from '../../src/main/db/repositories/automation-run-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { TransitionEngine } from '../../src/main/transition-engine/transition-engine';
import { SENT_WITH_THE_MOVE } from '../../src/main/automations/automation-runner';
import {
  applyParkedRevision,
  reviseSentRun,
  SUPERSEDED_BEFORE_SENT,
  SUPERSEDED_WHILE_SENDING,
} from '../../src/main/automations/sent-message-runs';
import type { InjectionReport } from '../../src/main/transition-engine/terminal-submit-scheduler';
import type { ColumnAutomation, Swimlane, Task } from '../../src/shared/types';

function reportOf(outcome: InjectionReport['outcome'], extra: Partial<InjectionReport> = {}): InjectionReport {
  return {
    taskId: 'task',
    sessionId: 'session',
    commands: ['Start on this'],
    outcome,
    unconfirmedCommands: [],
    discardedDraft: null,
    interruptedTurn: false,
    escalated: false,
    ...extra,
  };
}

describe('an enter message whose delivery never arrived', () => {
  let database: DatabaseType.Database;
  let tasks: TaskRepository;
  let runs: AutomationRunRepository;
  let column: Swimlane;
  let messageRow: ColumnAutomation;
  let engine: TransitionEngine;

  beforeEach(() => {
    database = openTestDatabase();
    database.exec('PRAGMA foreign_keys = ON');
    runProjectMigrations(database);
    const executing = new SwimlaneRepository(database).listAll().find((lane) => lane.name === 'Executing');
    if (!executing) throw new Error('The seeded board has no Executing column');
    column = executing;
    tasks = new TaskRepository(database);
    runs = new AutomationRunRepository(database);
    const automations = new AutomationRepository(database);
    [messageRow] = automations.replaceForColumn(column.id, [
      { name: 'Enter message', type: 'send_message', trigger: 'enter', enabled: true, config: { message: 'Start on this', mode: 'immediate' } },
    ]);
    engine = new TransitionEngine(
      {} as never,
      {} as never,
      tasks,
      () => ({ projectId: 'project-1', projectPath: '/mock/project', projectName: 'Mock', gitConfig: { defaultBaseBranch: 'main' } }) as never,
      undefined,
      { getPathsForTask: vi.fn(() => []) } as never,
      automations,
      runs,
    );
  });

  afterEach(() => {
    database.close();
  });

  function createTask(): Task {
    return tasks.create({ title: 'Pulled back', description: '', swimlane_id: column.id });
  }

  function groupOptions(extra: Record<string, unknown> = {}) {
    return {
      signal: new AbortController().signal,
      startAgent: vi.fn(async (): Promise<void> => undefined),
      deliverToAgent: vi.fn(async (): Promise<void> => undefined),
      showNotification: vi.fn(),
      ...extra,
    };
  }

  function onlyRun(task: Task) {
    const recorded = runs.listForTask(task.id).filter((run) => run.automation_id === messageRow.id);
    expect(recorded).toHaveLength(1);
    return recorded[0];
  }

  it('a move superseding the warm move\'s message turns its "Sent with the move." row interrupted', async () => {
    const task = createTask();
    await engine.executeTransition(task, column, 'enter', groupOptions({ alreadyDelivered: new Map([[messageRow.id, 'run-warm']]) }));
    expect(onlyRun(task)).toMatchObject({ id: 'run-warm', status: 'succeeded', detail: SENT_WITH_THE_MOVE });

    reviseSentRun(runs, 'run-warm', reportOf('cancelled', { textReachedAgent: false }));

    // Red: without the revision the row still says the message was sent.
    expect(onlyRun(task)).toMatchObject({ id: 'run-warm', status: 'interrupted', detail: SUPERSEDED_BEFORE_SENT });
  });

  it('applies an outcome that arrived before the runner wrote the row', async () => {
    const task = createTask();
    reviseSentRun(runs, 'run-early', reportOf('failed', { reason: 'The session was no longer running.', textReachedAgent: false }));

    await engine.executeTransition(task, column, 'enter', groupOptions({ alreadyDelivered: new Map([[messageRow.id, 'run-early']]) }));

    expect(onlyRun(task)).toMatchObject({ id: 'run-early', status: 'failed', detail: 'The session was no longer running.' });
  });

  it('revises a row the enter group sent itself, even when the outcome comes back before the row finishes', async () => {
    const task = createTask();
    // The delivery fails at once, inside the row's own execute: the row is still `running`.
    const deliverToAgent = vi.fn(async (_message: string, _mode: string, _signal: AbortSignal, runId: string): Promise<void> => {
      reviseSentRun(runs, runId, reportOf('cancelled'));
    });

    await engine.executeTransition(task, column, 'enter', groupOptions({ deliverToAgent }));

    expect(deliverToAgent).toHaveBeenCalledTimes(1);
    expect(onlyRun(task)).toMatchObject({ status: 'interrupted', detail: SUPERSEDED_WHILE_SENDING });
  });

  it('leaves a delivered message as sent, and still counts a revised row as a run', async () => {
    const task = createTask();
    await engine.executeTransition(task, column, 'enter', groupOptions({ alreadyDelivered: new Map([[messageRow.id, 'run-ok']]) }));
    reviseSentRun(runs, 'run-ok', reportOf('unconfirmed'));
    reviseSentRun(runs, 'run-ok', reportOf('confirmed'));
    expect(onlyRun(task)).toMatchObject({ status: 'succeeded', detail: SENT_WITH_THE_MOVE });

    reviseSentRun(runs, 'run-ok', reportOf('failed', { reason: 'The message was pasted, but the agent showed no sign of taking it.' }));
    expect(onlyRun(task)).toMatchObject({ status: 'failed', detail: 'The message was pasted, but the agent showed no sign of taking it.' });
    // A revised row is still a run: its Frequency does not re-arm.
    expect(runs.hasRunSince(messageRow.id, task.id, '2000-01-01T00:00:00.000Z')).toBe(true);
  });
});

describe('revising a sent row on a real database', () => {
  let database: DatabaseType.Database;
  let tasks: TaskRepository;
  let runs: AutomationRunRepository;
  let task: Task;
  let messageRow: ColumnAutomation;

  beforeEach(() => {
    database = openTestDatabase();
    database.exec('PRAGMA foreign_keys = ON');
    runProjectMigrations(database);
    const executing = new SwimlaneRepository(database).listAll().find((lane) => lane.name === 'Executing');
    if (!executing) throw new Error('The seeded board has no Executing column');
    tasks = new TaskRepository(database);
    runs = new AutomationRunRepository(database);
    [messageRow] = new AutomationRepository(database).replaceForColumn(executing.id, [
      { name: 'Enter message', type: 'send_message', trigger: 'enter', enabled: true, config: { message: 'Start on this', mode: 'immediate' } },
    ]);
    task = tasks.create({ title: 'Pulled back', description: '', swimlane_id: executing.id });
  });

  afterEach(() => {
    database.close();
  });

  function startInput(id: string) {
    return { id, automation: messageRow, taskId: task.id };
  }

  function rowOf(id: string) {
    const found = runs.listForTask(task.id).find((run) => run.id === id);
    if (!found) throw new Error(`No run row ${id}`);
    return found;
  }

  describe('reviseOutcome', () => {
    it('revises a succeeded row and says so', () => {
      runs.recordDeliveredByCaller(startInput('rev-ok'), 'Sent.');
      expect(runs.reviseOutcome('rev-ok', 'failed', 'It broke.')).toBe('revised');
      expect(rowOf('rev-ok')).toMatchObject({ status: 'failed', detail: 'It broke.' });
    });

    it('says not_finished for a row that was never written', () => {
      expect(runs.reviseOutcome('rev-missing', 'failed', 'It broke.')).toBe('not_finished');
    });

    it('says not_finished for a row still running, and leaves it', () => {
      runs.start(startInput('rev-running'));
      expect(runs.reviseOutcome('rev-running', 'interrupted', 'Superseded.')).toBe('not_finished');
      expect(rowOf('rev-running').status).toBe('running');
    });

    it.each(['failed', 'interrupted', 'skipped'] as const)('says settled for a row already %s, and leaves it', (status) => {
      runs.start(startInput(`rev-${status}`));
      runs.finish(`rev-${status}`, status, 'Original detail.', 1);
      expect(runs.reviseOutcome(`rev-${status}`, 'failed', 'Later detail.')).toBe('settled');
      expect(rowOf(`rev-${status}`)).toMatchObject({ status, detail: 'Original detail.' });
    });
  });

  it('keeps the first outcome and does not park a revision for a settled row', () => {
    runs.recordDeliveredByCaller(startInput('first-wins'), 'Sent.');
    reviseSentRun(runs, 'first-wins', reportOf('failed', { reason: 'First failure.' }));
    reviseSentRun(runs, 'first-wins', reportOf('cancelled', { textReachedAgent: false }));
    expect(rowOf('first-wins')).toMatchObject({ status: 'failed', detail: 'First failure.' });

    // Observable only through the parking map: put the row back to succeeded
    // by hand. A second revision wrongly parked would now apply to it.
    database.prepare("UPDATE automation_runs SET status = 'succeeded', detail = 'Sent.' WHERE id = ?").run('first-wins');
    applyParkedRevision(runs, 'first-wins');
    expect(rowOf('first-wins')).toMatchObject({ status: 'succeeded', detail: 'Sent.' });
  });

  it('parks a revision for a row not written yet and applies it when the row finishes', () => {
    reviseSentRun(runs, 'parked-ok', reportOf('cancelled', { textReachedAgent: false }));
    runs.recordDeliveredByCaller(startInput('parked-ok'), 'Sent.');
    applyParkedRevision(runs, 'parked-ok');
    expect(rowOf('parked-ok')).toMatchObject({ status: 'interrupted', detail: SUPERSEDED_BEFORE_SENT });
  });

  it('holds at most 50 parked revisions, dropping the oldest first', () => {
    const ids = Array.from({ length: 51 }, (_unused, index) => `cap-${index}`);
    for (const id of ids) reviseSentRun(runs, id, reportOf('failed', { reason: `Reason for ${id}.` }));
    for (const id of [ids[0], ids[50]]) runs.recordDeliveredByCaller(startInput(id), 'Sent.');

    applyParkedRevision(runs, ids[0]);
    applyParkedRevision(runs, ids[50]);

    expect(rowOf(ids[0])).toMatchObject({ status: 'succeeded', detail: 'Sent.' });
    expect(rowOf(ids[50])).toMatchObject({ status: 'failed', detail: 'Reason for cap-50.' });
  });
});
