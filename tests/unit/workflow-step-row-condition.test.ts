/**
 * A forward row's Agent evaluation outranks the workflow step's yes
 * (src/main/workflows/workflow-step.ts, `stepExitVerdict`).
 *
 * Executing's On to Code Review moves a task on `Findings: applied`. Give it an
 * Agent evaluation, and a reply that ends on the line with work still listed
 * above it matches the Text match while the Condition answers no, so the row
 * skips. No row messaged the agent, so the step runs, and its own check can say
 * yes. Before this fix the step then moved the card to Code Review against the
 * row's no. Now it reads the reply as not done, and the turn-end pass's answer
 * is the one it uses: no second model call.
 *
 * A row the pass did not ask (a resume's catch-up, recovery, a failed check) is
 * held too while the runner would still ask it at the next turn end: the nudge
 * ends a turn, and that pass asks it. A row that can no longer run this visit
 * (its Frequency spent) leaves the step standing in for it, as before, or the
 * card would never leave.
 *
 * Everything the step reads from the database is a fake, as in
 * workflow-step-turn-identity.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { TurnEndedPayload } from '../../src/main/pty/session-manager';
import type { ColumnAutomation } from '../../src/shared/types';
import type { RowConditionAnswer } from '../../src/main/workflows/workflow-step';

const hoisted = vi.hoisted(() => ({
  checkAutomationConditions: vi.fn(),
  handleTaskMove: vi.fn(),
  recordWorkflowStep: vi.fn(),
  task: {} as Record<string, unknown>,
  turnEndRows: [] as ColumnAutomation[],
  /** Executed runs of each row on the task, keyed by row id (`countRuns`). */
  runCounts: new Map<string, number>(),
  /** Rows that ran this visit (`hasRunSince`). */
  ranThisVisit: new Set<string>(),
  /** Whether the Executing column starts agents (`auto_spawn`), reset each test. */
  executingAutoSpawn: true,
}));

const COLUMN_TEMPLATES = [
  { id: 'lane-todo', name: 'To Do', position: 0, role: 'todo', is_archived: false, is_ghost: false, description: null, auto_spawn: false },
  { id: 'lane-executing', name: 'Executing', position: 1, role: null, is_archived: false, is_ghost: false, description: null, auto_spawn: true },
  { id: 'lane-review', name: 'Code Review', position: 2, role: null, is_archived: false, is_ghost: false, description: null, auto_spawn: true },
  { id: 'lane-done', name: 'Done', position: 3, role: 'done', is_archived: false, is_ghost: false, description: null, auto_spawn: false },
];

/** The columns as this test sees them: Executing's `auto_spawn` follows the hoisted flag. */
function currentColumns(): typeof COLUMN_TEMPLATES {
  return COLUMN_TEMPLATES.map((column) => (
    column.id === 'lane-executing' ? { ...column, auto_spawn: hoisted.executingAutoSpawn } : column
  ));
}

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})), getExistingProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/workflow-repository', () => ({
  WorkflowRepository: class {
    getById = vi.fn(() => ({ id: 'workflow-1', state: 'running' }));
  },
}));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  getProjectRepos: vi.fn(() => ({
    tasks: { getById: () => hoisted.task, list: () => [] },
    swimlanes: {
      getById: (id: string) => currentColumns().find((column) => column.id === id) ?? null,
      listAll: () => currentColumns(),
    },
    automationRuns: {
      recordWorkflowStep: hoisted.recordWorkflowStep,
      hasWorkflowStepDetailSince: () => false,
      countRuns: (automationId: string) => hoisted.runCounts.get(automationId) ?? 0,
      hasRunSince: (automationId: string) => hoisted.ranThisVisit.has(automationId),
    },
    automations: { getForTrigger: () => hoisted.turnEndRows },
    taskMoves: { visitStartedAt: () => '2026-12-08T06:00:00.000Z' },
  })),
}));
vi.mock('../../src/main/ipc/helpers/agent-spawn', () => ({ conditionCheckDeps: vi.fn(() => ({})) }));
vi.mock('../../src/main/ipc/handlers/task-move', () => ({ handleTaskMove: hoisted.handleTaskMove }));
vi.mock('../../src/main/automations/condition-check/condition-check', () => ({
  checkAutomationConditions: hoisted.checkAutomationConditions,
}));

const { runWorkflowStep, WORKFLOW_STEP_CHECK_ID } = await import('../../src/main/workflows/workflow-step');

const SESSION_ID = 'session-1';
const PROJECT_ID = 'project-1';
const TURN_WORK_SERIAL = 41;

const PAYLOAD: TurnEndedPayload = {
  sessionId: SESSION_ID,
  taskId: 'task-1',
  projectId: PROJECT_ID,
  agentSessionId: 'agent-session-1',
  isolatedSwimlaneId: null,
  turnStartedAt: null,
  workSerial: TURN_WORK_SERIAL,
  transcriptAnchor: null,
};

/** Executing's On to Code Review, with an Agent evaluation on its Text match. */
const ON_TO_CODE_REVIEW = {
  id: 'row-on-to-review',
  swimlane_id: 'lane-executing',
  name: 'On to Code Review',
  type: 'move_to_column',
  trigger: 'turn_end',
  position: 0,
  enabled: true,
  config: { targetColumn: 'Code Review' },
  condition: 'The reply says every part of this task\'s work is built and lists nothing still to build.',
  final_line: 'Findings: applied',
  max_runs: null,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
} as unknown as ColumnAutomation;

/** A checkpoint that ends on the exit line with most of the plan still to build. */
const MID_PLAN_REPLY = 'Milestone 1 is built and committed.\n\nStill to build in this card: milestones 2 to 7.\n\nFindings: applied';

const ROW_SAID_NO = new Map([[ON_TO_CODE_REVIEW.id, { met: false, reason: 'Milestones 2 to 7 are listed as still to build.' }]]);

describe('the workflow step and a forward row\'s Agent evaluation', () => {
  let context: IpcContext;

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.turnEndRows = [ON_TO_CODE_REVIEW];
    hoisted.runCounts = new Map();
    hoisted.ranThisVisit = new Set();
    hoisted.executingAutoSpawn = true;
    hoisted.task = {
      id: 'task-1',
      title: 'Build the seven milestones',
      description: '',
      labels: [],
      pr_url: null,
      pr_state: null,
      pr_merge_readiness: null,
      archived_at: null,
      session_id: SESSION_ID,
      swimlane_id: 'lane-executing',
      workflow_id: 'workflow-1',
      workflow_project_id: null,
      route_start_swimlane_id: null,
      route_last_swimlane_id: null,
      skipped_swimlane_ids: [],
      wait_swimlane_ids: [],
      priority: 0,
    };
    // The step's own check says yes. Its second ask (what a stall is stuck on)
    // gets the same map, which names no blocker.
    hoisted.checkAutomationConditions.mockReset();
    hoisted.checkAutomationConditions.mockImplementation(async () => ({
      ok: true,
      answers: new Map([[WORKFLOW_STEP_CHECK_ID, { met: true, reason: 'The agent reports its findings applied.' }]]),
    }));
    hoisted.handleTaskMove.mockImplementation(async (_context: unknown, input: { targetSwimlaneId: string }) => {
      hoisted.task = { ...hoisted.task, swimlane_id: input.targetSwimlaneId };
    });
    context = {
      sessionManager: {
        getActivityCache: () => ({ [SESSION_ID]: 'idle' }),
        isLatestTurn: (sessionId: string, workSerial: number) => sessionId === SESSION_ID && workSerial === TURN_WORK_SERIAL,
        getOpenWork: () => ({ toolCalls: [], backgroundShells: [], backgroundSubagents: [] }),
        getHeldBackgroundShellIds: () => [],
      },
      projectRepo: { getById: () => ({ path: '/mock/project' }) },
    } as unknown as IpcContext;
  });

  function runStep(rowConditionAnswers?: ReadonlyMap<string, RowConditionAnswer>): ReturnType<typeof runWorkflowStep> {
    return runWorkflowStep(context, {
      payload: PAYLOAD,
      columnId: 'lane-executing',
      signal: new AbortController().signal,
      readAgentReply: async () => MID_PLAN_REPLY,
      rowConditionAnswers,
    });
  }

  it('keeps the card in Executing when the row\'s Condition answered no this pass, and nudges with that answer', async () => {
    const step = await runStep(ROW_SAID_NO);

    expect(hoisted.handleTaskMove).not.toHaveBeenCalled();
    expect(step).toMatchObject({
      verdict: 'stopped',
      reason: 'the final line, "Findings: applied", matches On to Code Review, but its Condition answered no: Milestones 2 to 7 are listed as still to build.',
    });
    // The row's own question is not asked again.
    const askedRows = hoisted.checkAutomationConditions.mock.calls.flatMap((call) => (call[1] as { rows: Array<{ automationId: string }> }).rows);
    expect(askedRows.map((row) => row.automationId)).not.toContain(ON_TO_CODE_REVIEW.id);
  });

  it('moves the card on when the row\'s Condition answered yes this pass', async () => {
    const step = await runStep(new Map([[ON_TO_CODE_REVIEW.id, { met: true, reason: 'Every milestone is built.' }]]));

    expect(step).toMatchObject({ verdict: 'done' });
    expect(hoisted.handleTaskMove).toHaveBeenCalledWith(
      context,
      expect.objectContaining({ targetSwimlaneId: 'lane-review' }),
      'workflow',
      PROJECT_ID,
      '/mock/project',
      expect.anything(),
    );
  });

  it('keeps the card when the pass did not ask the row and the next turn end still will (catch-up, recovery)', async () => {
    const step = await runStep();

    expect(hoisted.handleTaskMove).not.toHaveBeenCalled();
    expect(step).toMatchObject({
      verdict: 'stopped',
      reason: 'the final line, "Findings: applied", moves the task on through On to Code Review only once its Condition is checked at a turn end',
    });
  });

  it('stands in for a row whose Frequency is spent, as before, so the card is not stranded', async () => {
    hoisted.turnEndRows = [{ ...ON_TO_CODE_REVIEW, max_runs: 1 } as ColumnAutomation];
    hoisted.runCounts.set(ON_TO_CODE_REVIEW.id, 1);

    const step = await runStep();

    expect(step).toMatchObject({ verdict: 'done' });
    expect(hoisted.handleTaskMove).toHaveBeenCalledTimes(1);
  });

  it('stands in for a row that already ran this visit without moving the card', async () => {
    hoisted.ranThisVisit.add(ON_TO_CODE_REVIEW.id);

    const step = await runStep();

    expect(step).toMatchObject({ verdict: 'done' });
    expect(hoisted.handleTaskMove).toHaveBeenCalledTimes(1);
  });

  it('stands in for an unasked row whose Task lines leave this task out', async () => {
    hoisted.turnEndRows = [{
      ...ON_TO_CODE_REVIEW,
      filter: { priorities: { with: [], without: [] }, labels: { with: ['urgent'], without: [] } },
    } as unknown as ColumnAutomation];

    const step = await runStep();

    expect(step).toMatchObject({ verdict: 'done' });
    expect(hoisted.handleTaskMove).toHaveBeenCalledTimes(1);
  });

  it('stands in for an unasked row in a column that cannot run it at a turn end (auto_spawn off)', async () => {
    hoisted.executingAutoSpawn = false;

    const step = await runStep();

    expect(step).toMatchObject({ verdict: 'done' });
    expect(hoisted.handleTaskMove).toHaveBeenCalledTimes(1);
  });

  it('moves the card on a row with no Condition, as before', async () => {
    hoisted.turnEndRows = [{ ...ON_TO_CODE_REVIEW, condition: null } as ColumnAutomation];

    const step = await runStep();

    expect(step).toMatchObject({ verdict: 'done' });
    expect(hoisted.handleTaskMove).toHaveBeenCalledTimes(1);
  });
});
