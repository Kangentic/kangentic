/**
 * `resumeTaskSession`'s start-over branch (src/main/ipc/handlers/session-resume.ts):
 * the engine is told whether to skip the column's first message, and is handed
 * the column's first-message template. A column whose message is reworded
 * passes its text, a column with the row off passes no template and skips, and
 * an untouched column passes the default and leaves the skip argument unset.
 * A failed launch or an owed column prompt already decided the opening, so
 * they skip whatever the column holds.
 *
 * Runs the REAL resumeTaskSession; the repositories and engine stand in.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AutomationTaskFilter, Task } from '../../src/shared/types';
import type { SpawnOutcome } from '../../src/main/transition-engine/transition-engine';
import { DEFAULT_FIRST_MESSAGE } from '../../src/shared/automations/first-message';

const TASK_ID = 'task-first-message';
const PROJECT_ID = 'proj-1';

interface LaneDouble {
  id: string;
  name: string;
  role: null;
  permission_mode: null;
  auto_spawn: boolean;
  is_ghost: boolean;
  first_message_enabled?: boolean;
  first_message?: string | null;
  first_message_filter?: AutomationTaskFilter | null;
  first_message_condition?: string | null;
}

const BASE_LANE: LaneDouble = { id: 'lane-executing', name: 'Executing', role: null, permission_mode: null, auto_spawn: true, is_ghost: false };

let lane: LaneDouble;
let storedTask: Task;
let latestRecordFields: { launch_failed_at?: string; prompt?: string | null; prompt_owed_swimlane_id?: string | null } = {};
const outcome: SpawnOutcome = { startOver: null, recapOnly: false, unsentPrompt: null };

const engine = {
  resumeSuspendedSession: vi.fn(async (..._callArguments: unknown[]): Promise<SpawnOutcome> => {
    storedTask = { ...storedTask, session_id: 'sess-resumed', agent: 'codex' };
    return outcome;
  }),
  // The Evaluation asked on its own: a Resume runs no enter group to carry it.
  checkRowConditions: vi.fn(async (_task: unknown, _lane: unknown, _trigger: string, rows: Array<{ id: string; condition: string | null }>) => (
    evaluationAnswer === null
      ? { ok: false as const, reason: 'No answer.', callId: null }
      : { ok: true as const, answers: new Map([[rows[0].id, evaluationAnswer]]) }
  )),
};
let evaluationAnswer: { met: boolean; reason: string | null } | null = null;

const repos = {
  tasks: { getById: vi.fn(() => storedTask), update: vi.fn() },
  swimlanes: { getById: vi.fn(() => lane), listAll: vi.fn(() => [lane]) },
  automations: {},
  automationRuns: {},
  attachments: {},
};

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    getLatestForTask() {
      return { id: 'record-latest', agent_session_id: 'agent-1', status: 'suspended', suspended_at: '2026-10-28T13:00:00.000Z', ...latestRecordFields };
    }
    listForTaskNewestFirst() { return [this.getLatestForTask()]; }
  },
}));
vi.mock('../../src/main/db/repositories/task-move-repository', () => ({
  TaskMoveRepository: class {
    currentVisit() { return { at: '2026-10-28T03:00:00.000Z', origin: 'user', from_swimlane_id: null }; }
  },
}));
vi.mock('../../src/main/ipc/helpers', () => ({
  getProjectRepos: () => repos,
  ensureTaskWorktree: vi.fn(async (): Promise<void> => {}),
  createTransitionEngine: () => engine,
  resolveSpawnOverrides: () => ({}),
  spawnAgent: vi.fn(),
}));
vi.mock('../../src/main/ipc/helpers/agent-spawn', () => ({
  resolveInjectionVerifier: vi.fn(() => null),
}));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  resolveProjectContext: (_context: unknown, projectId: string | null | undefined) => ({ projectId: projectId ?? null, projectPath: '/mock/project' }),
}));
vi.mock('../../src/main/ipc/handlers/session-reconcile', () => ({
  reconcileTaskSessionRef: () => (storedTask.session_id === 'sess-resumed'
    ? { task: storedTask, liveSession: { id: 'sess-resumed', taskId: TASK_ID, status: 'running' } }
    : { task: { ...storedTask, session_id: null }, liveSession: null }),
}));
vi.mock('../../src/main/transition-engine/column-strategy', () => ({
  applyProfileToLane: (laneArgument: unknown) => laneArgument,
}));
vi.mock('../../src/main/ipc/helpers/task-profile', () => ({
  loadTaskProfile: () => null,
}));
vi.mock('../../src/main/held-messages/held-messages', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/held-messages/held-messages')>();
  return {
    composeOpeningMessage: original.composeOpeningMessage,
    claimHeldMessages: vi.fn(() => null),
    deliverOpeningRemainder: vi.fn(),
    deferHeldUntilTurnEnd: vi.fn(),
  };
});

import { resumeTaskSession } from '../../src/main/ipc/handlers/session-resume';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

function fakeContext(): IpcContext {
  return {
    currentProjectId: PROJECT_ID,
    currentProjectPath: '/mock/project',
    mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } },
    projectRepo: { getById: vi.fn(() => ({ id: PROJECT_ID, path: '/mock/project' })) },
    sessionManager: {
      getSession: (id: string) => (id === 'sess-resumed' ? { id, taskId: TASK_ID, status: 'running' } : undefined),
    },
  } as unknown as IpcContext;
}

/** What the engine was called with: the skip argument and the overrides. */
async function resumeAndRead(): Promise<{ skipFirstMessage: unknown; firstMessage: unknown }> {
  await resumeTaskSession(fakeContext(), TASK_ID, { projectId: PROJECT_ID });
  const call = engine.resumeSuspendedSession.mock.calls[0] as unknown[];
  const overrides = call[7] as { firstMessage?: string };
  return { skipFirstMessage: call[2], firstMessage: overrides.firstMessage };
}

describe('resumeTaskSession: the column first message on a start over', () => {
  beforeEach(() => {
    engine.resumeSuspendedSession.mockClear();
    lane = { ...BASE_LANE };
    storedTask = { id: TASK_ID, title: 'Add the export', swimlane_id: BASE_LANE.id, session_id: null, archived_at: null } as Task;
    latestRecordFields = {};
  });

  it('hands a reworded column its message and does not skip it', async () => {
    lane = { ...BASE_LANE, first_message_enabled: true, first_message: '/opsx-apply {{title}}' };

    const read = await resumeAndRead();

    expect(read.firstMessage).toBe('/opsx-apply {{title}}');
    expect(read.skipFirstMessage).toBeUndefined();
  });

  it('skips the first message and hands no template when the column has it off', async () => {
    lane = { ...BASE_LANE, first_message_enabled: false, first_message: null };

    const read = await resumeAndRead();

    expect(read.firstMessage).toBeUndefined();
    expect(read.skipFirstMessage).toBe(true);
  });

  it('hands an untouched column the default message and does not skip it', async () => {
    const read = await resumeAndRead();

    expect(read.firstMessage).toBe(DEFAULT_FIRST_MESSAGE);
    expect(read.skipFirstMessage).toBeUndefined();
  });

  it('skips a reworded column whose launch already failed: the failed launch decided the opening', async () => {
    lane = { ...BASE_LANE, first_message: '/opsx-apply {{title}}' };
    latestRecordFields = { launch_failed_at: '2026-11-05T12:00:00.000Z', prompt: 'Fix the login redirect' };

    const read = await resumeAndRead();

    expect(read.skipFirstMessage).toBe(true);
  });

  it('skips a reworded column when a queued column prompt is owed', async () => {
    lane = { ...BASE_LANE, first_message: '/opsx-apply {{title}}' };
    latestRecordFields = { prompt: '/merge-pull-request', prompt_owed_swimlane_id: BASE_LANE.id };

    const read = await resumeAndRead();

    expect(read.skipFirstMessage).toBe(true);
  });

  // #1303: a start over is a first agent too, so the built-in row's Condition
  // decides it as it does a move: a task it misses gets no first message.
  it('skips a column whose first message Condition misses the task, and hands no template', async () => {
    lane = { ...BASE_LANE, first_message: '/opsx-apply {{title}}', first_message_filter: { priorities: { with: [], without: [] }, labels: { with: [], without: ['bug'] } } };
    storedTask = { ...storedTask, priority: 0, labels: ['bug'] } as Task;

    const read = await resumeAndRead();

    expect(read.firstMessage).toBeUndefined();
    expect(read.skipFirstMessage).toBe(true);
  });

  it('hands the template when the Condition matches the task', async () => {
    lane = { ...BASE_LANE, first_message: '/opsx-apply {{title}}', first_message_filter: { priorities: { with: [], without: [] }, labels: { with: [], without: ['bug'] } } };
    storedTask = { ...storedTask, priority: 0, labels: ['docs'] } as Task;

    const read = await resumeAndRead();

    expect(read.firstMessage).toBe('/opsx-apply {{title}}');
    expect(read.skipFirstMessage).toBeUndefined();
  });

  describe('with an Evaluation', () => {
    const EVALUATION = 'The task is small';

    beforeEach(() => {
      engine.checkRowConditions.mockClear();
      evaluationAnswer = null;
    });

    // Red trigger: stop building the gate with the lane's Evaluation and a Resume
    // hands the template to a task the Evaluation would have skipped.
    it('asks it alone, and a no skips the first message', async () => {
      lane = { ...BASE_LANE, first_message_condition: EVALUATION };
      evaluationAnswer = { met: false, reason: 'Large.' };

      const read = await resumeAndRead();

      expect(engine.checkRowConditions).toHaveBeenCalledTimes(1);
      const call = engine.checkRowConditions.mock.calls[0];
      expect(call[2]).toBe('enter');
      expect(call[3].map((row) => row.condition)).toEqual([EVALUATION]);
      expect(read.firstMessage).toBeUndefined();
      expect(read.skipFirstMessage).toBe(true);
    });

    it('asks it alone, and a yes hands the template', async () => {
      lane = { ...BASE_LANE, first_message_condition: EVALUATION };
      evaluationAnswer = { met: true, reason: 'Small.' };

      const read = await resumeAndRead();

      expect(engine.checkRowConditions).toHaveBeenCalledTimes(1);
      expect(read.firstMessage).toBe(DEFAULT_FIRST_MESSAGE);
      expect(read.skipFirstMessage).toBeUndefined();
    });

    it('treats a call that gave no answer as a miss', async () => {
      lane = { ...BASE_LANE, first_message_condition: EVALUATION };

      const read = await resumeAndRead();

      expect(read.firstMessage).toBeUndefined();
      expect(read.skipFirstMessage).toBe(true);
    });

    // Red trigger: build the gate with `skip: false` and a paid call is made for
    // an opening a failed launch or an owed prompt already decided.
    it.each([
      ['a failed launch', { launch_failed_at: '2026-11-05T12:00:00.000Z', prompt: 'Fix the login redirect' }],
      ['an owed column prompt', { prompt: '/merge-pull-request', prompt_owed_swimlane_id: BASE_LANE.id }],
    ])('makes no Condition call at all after %s', async (_label, recordFields) => {
      lane = { ...BASE_LANE, first_message_condition: EVALUATION };
      latestRecordFields = recordFields;
      evaluationAnswer = { met: true, reason: null };

      const read = await resumeAndRead();

      expect(engine.checkRowConditions).not.toHaveBeenCalled();
      expect(read.skipFirstMessage).toBe(true);
    });
  });
});
