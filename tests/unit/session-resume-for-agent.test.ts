/**
 * `resumeTaskForAgent` (src/main/ipc/handlers/session-resume-for-agent.ts), the
 * body of `kangentic_resume_task`. Without these an agent acting on its own
 * wakes a task the owner paused, a refused call leaves a held copy that goes
 * out later as a duplicate, or a resume in flight is aborted by a second one.
 *
 * Runs the REAL resumeTaskForAgent, isOwnersCall and the eligibility checks;
 * resumeTaskSession (the Resume button's own path, covered by
 * session-resume-on-open.test.ts), the owner's-turn transcript read and the
 * workflow lookups stand in.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Session, Task } from '../../src/shared/types';
import type { HoldOutcome } from '../../src/main/held-messages/held-messages';

const TASK_ID = 'task-paused';
const PROJECT_ID = 'proj-1';
const CALLER_ID = 'caller-session';

const EXECUTING = { id: 'lane-executing', role: null };
const TODO = { id: 'lane-todo', role: 'todo' };
const DONE = { id: 'lane-done', role: 'done' };
const LANES = new Map<string, { id: string; role: string | null }>([[EXECUTING.id, EXECUTING], [TODO.id, TODO], [DONE.id, DONE]]);

type RegistryRow = Pick<Session, 'id' | 'taskId' | 'status' | 'transient'> & { workflowId?: string | null };

let storedTask: Task;
let registryRows: RegistryRow[];
let writableIds: Set<string>;
let ownerTurn: boolean;
let workflowHeld: boolean;
let underRecovery: boolean;
let resumeInFlight: boolean;
/** Runs inside the owner's-turn read, to change the world while it is awaited. */
let onOwnerRead: (() => void) | undefined;

const mockResumeTaskSession = vi.hoisted(() => vi.fn());
const mockNotifySpawnBlocked = vi.hoisted(() => vi.fn());

vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  getProjectRepos: () => ({
    tasks: { getById: (id: string) => (id === storedTask.id ? storedTask : undefined) },
    swimlanes: { getById: (id: string) => LANES.get(id) },
  }),
}));
vi.mock('../../src/main/ipc/helpers/task-git', () => ({ notifySpawnBlocked: mockNotifySpawnBlocked }));
vi.mock('../../src/main/ipc/helpers/idle-pause-lift', () => ({ isHeldByWorkflow: () => workflowHeld }));
vi.mock('../../src/main/workflows/workflow-recovery-state', () => ({ isUnderWorkflowRecovery: () => underRecovery }));
vi.mock('../../src/main/ipc/handlers/session-resume-controllers', () => ({ isResumeInFlight: () => resumeInFlight }));
vi.mock('../../src/main/ipc/handlers/session-resume', () => ({ resumeTaskSession: mockResumeTaskSession }));
vi.mock('../../src/main/automations/turn-end/owner-turn', () => ({
  turnStartedByOwner: vi.fn(async () => {
    onOwnerRead?.();
    return ownerTurn;
  }),
}));
const mockHandOver = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/held-messages/held-messages', () => ({ handOverHeldMessages: mockHandOver }));

import { resumeTaskForAgent, START_SETTLE_POLL_MS, START_SETTLE_WAIT_MS, type ResumeTaskForAgentInput } from '../../src/main/ipc/handlers/session-resume-for-agent';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

function fakeContext(): IpcContext {
  const sessionManager = {
    getSession: (id: string) => {
      if (id === CALLER_ID) return callerSession;
      return registryRows.find((row) => row.id === id);
    },
    currentTurnAnchor: () => null,
    listSessions: () => registryRows,
    findLiveSessionByTaskId: (taskId: string) => registryRows.find((row) => row.taskId === taskId && (row.status === 'running' || row.status === 'queued')),
    isWritable: (id: string) => writableIds.has(id),
  };
  return { sessionManager } as unknown as IpcContext;
}

/** The caller's own session: another task's agent unless a test says otherwise. */
let callerSession: { projectId: string; transient?: boolean } | undefined;

function holdSpy(outcome: HoldOutcome = { status: 'held', displayId: 7, rowId: 'row-1' }) {
  return vi.fn((): HoldOutcome => outcome);
}

function run(overrides: Partial<ResumeTaskForAgentInput> = {}) {
  return resumeTaskForAgent(fakeContext(), { projectId: PROJECT_ID, taskId: TASK_ID, callerSessionId: CALLER_ID, ...overrides });
}

beforeEach(() => {
  storedTask = { id: TASK_ID, display_id: 7, swimlane_id: EXECUTING.id, archived_at: null } as unknown as Task;
  registryRows = [{ id: 'sess-paused', taskId: TASK_ID, status: 'suspended', transient: false }];
  writableIds = new Set();
  ownerTurn = false;
  workflowHeld = false;
  underRecovery = false;
  resumeInFlight = false;
  onOwnerRead = undefined;
  callerSession = { projectId: PROJECT_ID, transient: true };
  mockResumeTaskSession.mockReset();
  mockResumeTaskSession.mockResolvedValue({ id: 'sess-new', taskId: TASK_ID, status: 'running' });
  mockNotifySpawnBlocked.mockReset();
  mockHandOver.mockReset();
});

describe('who may resume', () => {
  it('a Command Terminal resumes the paused agent through the Resume path, holding the message first', async () => {
    const holdMessage = holdSpy();
    const outcome = await run({ holdMessage });

    expect(outcome).toEqual({ kind: 'resumed', displayId: 7, held: true });
    expect(holdMessage).toHaveBeenCalledTimes(1);
    expect(mockResumeTaskSession).toHaveBeenCalledWith(expect.anything(), TASK_ID, expect.objectContaining({ projectId: PROJECT_ID, startPath: 'agent' }));
    expect(holdMessage.mock.invocationCallOrder[0]).toBeLessThan(mockResumeTaskSession.mock.invocationCallOrder[0]);
    // The message rides the opening as a held row, never as a resume prompt.
    expect(mockResumeTaskSession.mock.calls[0][2]).not.toHaveProperty('resumePrompt');
  });

  it('a client outside Kangentic (no caller session) counts as the owner', async () => {
    const outcome = await run({ callerSessionId: undefined });
    expect(outcome.kind).toBe('resumed');
  });

  it('another task\'s agent acting on its own is refused, and nothing is held', async () => {
    callerSession = { projectId: PROJECT_ID, transient: false };
    const holdMessage = holdSpy();
    const outcome = await run({ holdMessage });

    expect(outcome).toEqual({ kind: 'refused', displayId: 7, refusal: { reason: 'not_owner' } });
    expect(holdMessage).not.toHaveBeenCalled();
    expect(mockResumeTaskSession).not.toHaveBeenCalled();
  });

  it('another task\'s agent in a turn the owner started may resume', async () => {
    callerSession = { projectId: PROJECT_ID, transient: false };
    ownerTurn = true;
    const outcome = await run();
    expect(outcome.kind).toBe('resumed');
  });
});

describe('refusals hold nothing', () => {
  const cases: Array<[string, () => void, unknown]> = [
    ['a task in Done', () => { storedTask = { ...storedTask, swimlane_id: DONE.id }; }, { reason: 'column', column: 'done' }],
    ['a task in To Do', () => { storedTask = { ...storedTask, swimlane_id: TODO.id }; }, { reason: 'column', column: 'todo' }],
    ['an archived task', () => { storedTask = { ...storedTask, archived_at: '2026-12-18T10:00:00.000Z' } as Task; }, { reason: 'column', column: 'archived' }],
    ['a task in a paused workflow', () => { workflowHeld = true; }, { reason: 'workflow_paused' }],
    ['a task a workflow recovery is about to start', () => { underRecovery = true; }, { reason: 'workflow_recovery' }],
    ['a task whose agent never started', () => { registryRows = []; }, { reason: 'not_paused' }],
    ['a task whose agent exited', () => { registryRows = [{ id: 'sess-exited', taskId: TASK_ID, status: 'exited', transient: false }]; }, { reason: 'not_paused' }],
  ];

  for (const [name, arrange, refusal] of cases) {
    it(name, async () => {
      arrange();
      const holdMessage = holdSpy();
      const outcome = await run({ holdMessage });

      expect(outcome).toEqual({ kind: 'refused', displayId: 7, refusal });
      expect(holdMessage).not.toHaveBeenCalled();
      expect(mockResumeTaskSession).not.toHaveBeenCalled();
    });
  }

  it('a hold the task refuses ends the call before any resume', async () => {
    const outcome = await run({ holdMessage: holdSpy({ status: 'refused', error: 'Too many held messages.' }) });

    expect(outcome).toEqual({ kind: 'refused', displayId: 7, refusal: { reason: 'hold_refused', error: 'Too many held messages.' } });
    expect(mockResumeTaskSession).not.toHaveBeenCalled();
  });
});

describe('what the resume answers', () => {
  it('a running agent that takes input is live: nothing held, no resume', async () => {
    registryRows = [{ id: 'sess-live', taskId: TASK_ID, status: 'running', transient: false }];
    writableIds.add('sess-live');
    const holdMessage = holdSpy();
    const outcome = await run({ holdMessage });

    expect(outcome).toEqual({ kind: 'live', displayId: 7, sessionId: 'sess-live' });
    expect(holdMessage).not.toHaveBeenCalled();
    expect(mockResumeTaskSession).not.toHaveBeenCalled();
  });

  it('a full column answers queued, with the message held for the start', async () => {
    mockResumeTaskSession.mockResolvedValue({ id: 'sess-new', taskId: TASK_ID, status: 'queued' });
    const outcome = await run({ holdMessage: holdSpy() });
    expect(outcome).toEqual({ kind: 'queued', displayId: 7, held: true });
  });

  it('a start already waiting for a slot is not resumed again; the message rides it', async () => {
    registryRows = [{ id: 'sess-queued', taskId: TASK_ID, status: 'queued', transient: false }];
    const holdMessage = holdSpy();
    const outcome = await run({ holdMessage });

    expect(outcome).toEqual({ kind: 'queued', displayId: 7, held: true });
    expect(holdMessage).toHaveBeenCalledTimes(1);
    expect(mockResumeTaskSession).not.toHaveBeenCalled();
  });

  describe('a message held while a start is under way', () => {
    // Fake timers fake Date too, which the hand-over's deadline reads. Each
    // test lets its hand-over wait end, since one wait per task runs at a time.
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('a resume already under way is never aborted by a second one', async () => {
      resumeInFlight = true;
      const holdMessage = holdSpy();
      const outcome = await run({ holdMessage });

      expect(outcome).toEqual({ kind: 'in_flight', displayId: 7, held: true });
      expect(holdMessage).toHaveBeenCalledTimes(1);
      expect(mockResumeTaskSession).not.toHaveBeenCalled();

      resumeInFlight = false;
      await vi.advanceTimersByTimeAsync(START_SETTLE_POLL_MS);
      expect(vi.getTimerCount()).toBe(0);
    });

    // Red-green: without the hand-over, a message held during an open's resume
    // waits for a turn end that an agent resumed with nothing to do never has.
    it('is handed to the agent the start brought up, as a send to that session', async () => {
      resumeInFlight = true;
      await run({ holdMessage: holdSpy() });

      await vi.advanceTimersByTimeAsync(START_SETTLE_POLL_MS * 3);
      expect(mockHandOver).not.toHaveBeenCalled();

      resumeInFlight = false;
      registryRows = [{ id: 'sess-up', taskId: TASK_ID, status: 'running', transient: false }];
      writableIds.add('sess-up');
      await vi.advanceTimersByTimeAsync(START_SETTLE_POLL_MS);

      expect(mockHandOver).toHaveBeenCalledTimes(1);
      expect(mockHandOver).toHaveBeenCalledWith(expect.anything(), { projectId: PROJECT_ID, taskId: TASK_ID, sentToSession: 'sess-up' });
    });

    it('stays held for the next start when the start ends with no agent', async () => {
      resumeInFlight = true;
      await run({ holdMessage: holdSpy() });

      resumeInFlight = false;
      registryRows = [{ id: 'sess-paused', taskId: TASK_ID, status: 'suspended', transient: false }];
      await vi.advanceTimersByTimeAsync(START_SETTLE_POLL_MS * 2);

      expect(mockHandOver).not.toHaveBeenCalled();
    });

    it('stops waiting at its bound', async () => {
      resumeInFlight = true;
      await run({ holdMessage: holdSpy() });

      await vi.advanceTimersByTimeAsync(START_SETTLE_WAIT_MS + START_SETTLE_POLL_MS * 2);
      expect(vi.getTimerCount()).toBe(0);
      expect(mockHandOver).not.toHaveBeenCalled();
    });

    it('watches nothing when the call held no message', async () => {
      resumeInFlight = true;
      await run();
      expect(vi.getTimerCount()).toBe(0);
    });

    // Red-green: without the "live row that takes no input" half of the
    // in-flight check, this task is refused as not paused.
    it('a running agent that takes no input yet is a start coming up: held, then handed over', async () => {
      registryRows = [{ id: 'sess-starting', taskId: TASK_ID, status: 'running', transient: false }];
      const holdMessage = holdSpy();
      const outcome = await run({ holdMessage });

      expect(outcome).toEqual({ kind: 'in_flight', displayId: 7, held: true });
      expect(holdMessage).toHaveBeenCalledTimes(1);
      expect(mockResumeTaskSession).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(START_SETTLE_POLL_MS);
      expect(mockHandOver).not.toHaveBeenCalled();

      writableIds.add('sess-starting');
      await vi.advanceTimersByTimeAsync(START_SETTLE_POLL_MS);

      expect(mockHandOver).toHaveBeenCalledTimes(1);
      expect(mockHandOver).toHaveBeenCalledWith(expect.anything(), { projectId: PROJECT_ID, taskId: TASK_ID, sentToSession: 'sess-starting' });
      expect(vi.getTimerCount()).toBe(0);
    });

    // Red-green: without the one-wait-per-task guard, two holds start two polls.
    it('two holds during the same start share one wait and one hand-over', async () => {
      resumeInFlight = true;
      await run({ holdMessage: holdSpy() });
      await run({ holdMessage: holdSpy() });
      expect(vi.getTimerCount()).toBe(1);

      resumeInFlight = false;
      registryRows = [{ id: 'sess-up', taskId: TASK_ID, status: 'running', transient: false }];
      writableIds.add('sess-up');
      await vi.advanceTimersByTimeAsync(START_SETTLE_POLL_MS);

      expect(mockHandOver).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('a running agent that never takes input is given up on at the bound, with nothing handed over', async () => {
      registryRows = [{ id: 'sess-stuck', taskId: TASK_ID, status: 'running', transient: false }];
      await run({ holdMessage: holdSpy() });

      await vi.advanceTimersByTimeAsync(START_SETTLE_WAIT_MS + START_SETTLE_POLL_MS * 2);
      expect(vi.getTimerCount()).toBe(0);
      expect(mockHandOver).not.toHaveBeenCalled();
    });

    it('at the bound, a resume still in flight but an agent that takes input is handed the messages once', async () => {
      registryRows = [{ id: 'sess-late', taskId: TASK_ID, status: 'running', transient: false }];
      resumeInFlight = true;
      await run({ holdMessage: holdSpy() });

      writableIds.add('sess-late');
      await vi.advanceTimersByTimeAsync(START_SETTLE_POLL_MS * 3);
      // The resume is still in flight, so the wait keeps going.
      expect(mockHandOver).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(START_SETTLE_WAIT_MS + START_SETTLE_POLL_MS * 2);
      expect(mockHandOver).toHaveBeenCalledTimes(1);
      expect(mockHandOver).toHaveBeenCalledWith(expect.anything(), { projectId: PROJECT_ID, taskId: TASK_ID, sentToSession: 'sess-late' });
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  // Red-green: reading the task once, before the owner read, would resume a
  // task that moved to Done while the read was awaited.
  it('a task moved to Done during the owner read is refused on the fresh row', async () => {
    callerSession = { projectId: PROJECT_ID, transient: false };
    ownerTurn = true;
    onOwnerRead = () => { storedTask = { ...storedTask, swimlane_id: DONE.id }; };
    const holdMessage = holdSpy();
    const outcome = await run({ holdMessage });

    expect(outcome).toEqual({ kind: 'refused', displayId: 7, refusal: { reason: 'column', column: 'done' } });
    expect(holdMessage).not.toHaveBeenCalled();
    expect(mockResumeTaskSession).not.toHaveBeenCalled();
  });

  it('a resume a Pause or a move took over answers superseded, with the message still held', async () => {
    mockResumeTaskSession.mockResolvedValue(null);
    const outcome = await run({ holdMessage: holdSpy() });
    expect(outcome).toEqual({ kind: 'superseded', displayId: 7, held: true });
  });

  it('a failed resume answers its own error, with the message still held', async () => {
    mockResumeTaskSession.mockRejectedValue(new Error('Worktree setup failed'));
    const outcome = await run({ holdMessage: holdSpy() });
    expect(outcome).toEqual({ kind: 'failed', displayId: 7, held: true, error: 'Worktree setup failed' });
  });

  it('a failed start is shown on the board under the agent start path', async () => {
    await run();
    const { onFailed } = mockResumeTaskSession.mock.calls[0][2] as { onFailed: (step: string, error: unknown, task: Task) => void };
    const failure = new Error('spawn failed');
    onFailed('agent', failure, storedTask);
    expect(mockNotifySpawnBlocked).toHaveBeenCalledWith(expect.anything(), storedTask, 'agent', failure, PROJECT_ID, 'agent');
  });

  // A remote project's stand-in folder on this computer is empty, so a path
  // read here would answer about the wrong machine (mcp-tool-host-values.md).
  // The resume reaches the host only through resumeTaskSession.
  it('a remote project resumes through the Resume path and reads no path of its own', async () => {
    const remoteProject = { id: PROJECT_ID, path: 'C:\\Users\\dev\\shell-folder', remote: { host: 'build-box', path: '/home/dev/app' } };
    const pathReads: string[] = [];
    const context = new Proxy(fakeContext() as unknown as Record<string, unknown>, {
      get(target, property: string) {
        if (property === 'currentProjectPath' || property === 'projectRepo') pathReads.push(property);
        if (property === 'projectRepo') return { getById: () => remoteProject };
        return target[property];
      },
    }) as unknown as IpcContext;

    const outcome = await resumeTaskForAgent(context, { projectId: PROJECT_ID, taskId: TASK_ID, callerSessionId: CALLER_ID, holdMessage: holdSpy() });

    expect(outcome).toEqual({ kind: 'resumed', displayId: 7, held: true });
    expect(mockResumeTaskSession).toHaveBeenCalledWith(context, TASK_ID, expect.objectContaining({ projectId: PROJECT_ID, startPath: 'agent' }));
    expect(pathReads).toEqual([]);
  });

  it('a resume with no message holds nothing and still resumes', async () => {
    const outcome = await run();
    expect(outcome).toEqual({ kind: 'resumed', displayId: 7, held: false });
  });
});
