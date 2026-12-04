/**
 * Startup auto-spawn scoped to the tasks a pty host loss took down.
 *
 * When the host dies mid-run, the recovery resumes every lost session it can
 * and then calls `autoSpawnTasks` with a `lostScope` (`{ taskIds,
 * lostSessionIds }`) for the rest, the way a startup runs resume and then
 * auto-spawn. Three things make the scoped pass different from a startup one.
 * It must not touch a task outside `taskIds`: an unscoped pass would also
 * restart a task whose agent exited earlier this run. The lost rows are still
 * in the registry, exited, so `hasSessionForTask` would report every lost task
 * as covered and nothing would ever restart. And a task counts as having a
 * session for ANY registry row whose id is not in `lostSessionIds`, whatever its
 * status: a resume whose spawn failed leaves an exited row under a NEW id, which
 * a fresh agent must not replace.
 *
 * Red-green: drop the `taskIds.has` filter and the first test fails; use
 * `hasSessionForTask` in scoped mode and the second fails; count only rows that
 * are not `exited` (the rule before `lostSessionIds`) and the failed-resume and
 * second-loss tests fail. The lone-lost-row test is the positive control: it
 * keeps the rule from collapsing into "any row at all counts".
 */

import fs from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

const mockPrepareAgentSpawn = vi.fn(async () => ({ ok: false as const, reason: 'cli-not-found' as const }));
const mockTaskList = vi.fn();
/** The task row as the database holds it now; unset, the row discovery listed. */
const mockTaskGetById = vi.fn((_id: string): unknown => undefined);
const mockSwimlaneList = vi.fn();
/** The tasks in limited columns, with when each entered; none unless a test says so. */
const mockCappedColumnTasks = vi.fn((): unknown[] => []);
/** The spawn pass's writes: the task's new session, and the session row. */
const mockTaskUpdate = vi.fn();
const mockSessionInsert = vi.fn();
const mockMarkAgentNeverRan = vi.fn(() => true);

vi.mock('node:fs', () => ({ default: { existsSync: vi.fn(() => true) } }));
vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));

vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {
    listCappedColumnTasks() { return mockCappedColumnTasks(); }
    // The spawn pass re-reads its task under the task lock: answer with what the
    // discovery pass was handed.
    listed = new Map<string, unknown>();
    list = (...args: unknown[]) => {
      const rows = (mockTaskList(...args) ?? []) as Array<{ id: string }>;
      for (const row of rows) this.listed.set(row.id, row);
      return rows;
    };
    getById = (id: string) => mockTaskGetById(id) ?? this.listed.get(id);
    update = (...args: unknown[]) => mockTaskUpdate(...args);
  },
}));

vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    // Every lost task had an agent: its lost session is a record. A task with
    // none goes to the board path, which a scoped pass never takes.
    getLatestForTask = vi.fn(() => ({ id: 'record-earlier', status: 'exited' }));
    getHeldPausedTaskIds = () => new Set<string>();
    insert = (...args: unknown[]) => mockSessionInsert(...args);
    markAgentNeverRan = (...args: unknown[]) => mockMarkAgentNeverRan(...args);
    updateAppliedSettings = vi.fn();
  },
}));

vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class {
    list = (...args: unknown[]) => mockSwimlaneList(...args);
  },
}));

vi.mock('../../src/main/pty/session-manager', () => ({ SessionManager: class {} }));
vi.mock('../../src/main/config/config-manager', () => ({ ConfigManager: class {} }));
vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: vi.fn(() => false) }));
vi.mock('../../src/main/transition-engine/session-startup/timing', () => ({
  startStartupTimer: vi.fn(() => vi.fn()),
}));
vi.mock('../../src/main/transition-engine/session-startup/prepare-spawn', () => ({
  prepareAgentSpawn: (...args: unknown[]) => mockPrepareAgentSpawn(...(args as [never])),
}));

import { autoSpawnTasks, type LostSessionScope } from '../../src/main/transition-engine/session-startup/auto-spawn';
// The real registries: a move or a resume in flight is read off them.
import { registerMoveController, releaseMoveController } from '../../src/main/ipc/handlers/task-move-controllers';
import { registerResumeController, releaseResumeController } from '../../src/main/ipc/handlers/session-resume-controllers';
// The mocked flag (see the shutdown-state mock above), so a test can raise it mid-pass.
import { isShuttingDown } from '../../src/main/shutdown-state';

const ACTIVE_LANE = 'lane-active';

interface RegistryRow {
  id: string;
  taskId: string;
  status: string;
}

function activeLane() {
  return {
    id: ACTIVE_LANE,
    name: ACTIVE_LANE,
    role: null,
    auto_spawn: true,
    session_target: 'main',
    session_spawn_strategy: 'create_or_resume',
    agent_override: null,
    model_override: null,
    effort_override: null,
    permission_mode: null,
    auto_command: null,
    handoff_context: false,
    plan_exit_target_id: null,
  };
}

function task(id: string) {
  return { id, swimlane_id: ACTIVE_LANE, profile_id: null, worktree_path: null };
}

/**
 * `taskIds` are the lost sessions' tasks; `lostSessionIds` are the lost rows
 * themselves, which stay in the registry, exited. Any other row of a task in the
 * registry counts as the task having a session.
 */
async function runScopedAutoSpawn(
  registry: RegistryRow[],
  taskIds: ReadonlySet<string>,
  lostSessionIds: ReadonlySet<string>,
  spawn: (input: { id: string }) => Promise<{ id: string }> = async (input) => ({ id: input.id }),
) {
  const lostScope: LostSessionScope = { taskIds, lostSessionIds };
  const sessionManager = {
    // Any row counts here, exited or not, which is why scoped mode cannot use it.
    hasSessionForTask: vi.fn((taskId: string) => registry.some((row) => row.taskId === taskId)),
    listSessions: vi.fn(() => registry),
    getShell: vi.fn(async () => 'powershell'),
    registerSuspendedPlaceholder: vi.fn(),
    spawn: vi.fn(spawn),
    reannounceOpenTurn: vi.fn(),
  };
  await autoSpawnTasks(
    'proj-1',
    '/mock/project',
    sessionManager as never,
    { getEffectiveConfig: vi.fn(() => ({ agent: { permissionMode: 'acceptEdits', cliPaths: {} } })) } as never,
    'claude',
    null,
    null,
    null,
    [],
    { lostScope },
  );
  return sessionManager;
}

function preparedTaskIds(): string[] {
  return mockPrepareAgentSpawn.mock.calls.map((call) => (call[0] as unknown as { task: { id: string } }).task.id);
}

describe('autoSpawnTasks: lostScope scopes the pass to the lost tasks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSwimlaneList.mockReturnValue([activeLane()]);
  });

  it('leaves a task outside the set alone, even with no session at all', async () => {
    mockTaskList.mockReturnValue([task('task-lost'), task('task-exited-earlier')]);

    await runScopedAutoSpawn(
      [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }],
      new Set(['task-lost']),
      new Set(['session-lost']),
    );

    expect(preparedTaskIds()).toEqual(['task-lost']);
  });

  it('restarts a lost task whose only row is the exited one the loss left behind', async () => {
    mockTaskList.mockReturnValue([task('task-lost')]);

    const sessionManager = await runScopedAutoSpawn(
      [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }],
      new Set(['task-lost']),
      new Set(['session-lost']),
    );

    expect(preparedTaskIds()).toEqual(['task-lost']);
    expect(sessionManager.hasSessionForTask).not.toHaveBeenCalled();
  });

  it('skips a lost task the resume already took back, or left a paused placeholder for', async () => {
    mockTaskList.mockReturnValue([task('task-resumed'), task('task-paused'), task('task-lost')]);

    await runScopedAutoSpawn(
      [
        { id: 'session-resumed', taskId: 'task-resumed', status: 'running' },
        { id: 'session-paused', taskId: 'task-paused', status: 'suspended' },
        { id: 'session-lost', taskId: 'task-lost', status: 'exited' },
      ],
      new Set(['task-resumed', 'task-paused', 'task-lost']),
      new Set(['session-lost']),
    );

    expect(preparedTaskIds()).toEqual(['task-lost']);
  });

  it('does nothing for an empty set, not even a lane scan', async () => {
    await runScopedAutoSpawn([], new Set(), new Set());

    expect(mockSwimlaneList).not.toHaveBeenCalled();
    expect(mockPrepareAgentSpawn).not.toHaveBeenCalled();
  });

  // A resume whose spawn failed (handleSpawnFailure) leaves an exited row under a
  // NEW session id, next to the lost row it replaced. The agent on that task is
  // for the user to retry, not for a fresh start to cover.
  //
  // Red-green: count only rows whose status is not 'exited' (the rule before
  // `lostSessionIds`) and the task has no session, so it is prepared.
  it('does not start a fresh agent over a resume whose spawn failed and left an exited row of its own', async () => {
    mockTaskList.mockReturnValue([task('task-lost')]);

    await runScopedAutoSpawn(
      [
        { id: 'session-lost', taskId: 'task-lost', status: 'exited' },
        { id: 'session-resume-failed', taskId: 'task-lost', status: 'exited' },
      ],
      new Set(['task-lost']),
      new Set(['session-lost']),
    );

    // Discovery found a session, so nothing reached the preparation.
    expect(preparedTaskIds()).toEqual([]);
  });

  // The row's identity decides, not its status. Task A's only row is the lost
  // one. Task B's only row is exited too, but is not in this pass's
  // `lostSessionIds`: it is a session the earlier recovery resumed that the host
  // then lost a second time, which that later recovery owns.
  //
  // Red-green: same revert as above; both tasks are then prepared, not just A.
  it('counts an exited row that is not in this pass\'s lost set as a session, so a second loss is not started twice', async () => {
    mockTaskList.mockReturnValue([task('task-lost-now'), task('task-lost-again')]);

    await runScopedAutoSpawn(
      [
        { id: 'session-lost-now', taskId: 'task-lost-now', status: 'exited' },
        { id: 'session-resumed-then-lost-again', taskId: 'task-lost-again', status: 'exited' },
      ],
      new Set(['task-lost-now', 'task-lost-again']),
      new Set(['session-lost-now']),
    );

    expect(preparedTaskIds()).toEqual(['task-lost-now']);
  });
});

/**
 * What a successful `prepareAgentSpawn` hands the spawn pass. Its `cwd` is the
 * one the real preparation was given: the task's worktree, or the project path
 * for a task with none.
 */
function preparedSpawn(taskId: string, cwd = '/mock/project') {
  return {
    ok: true as const,
    data: {
      sessionRecordId: `session-new-${taskId}`,
      command: 'claude',
      cwd,
      extraEnv: null,
      statusOutputPath: '/mock/status.json',
      eventsOutputPath: '/mock/events.jsonl',
      adapter: { name: 'claude', sessionType: 'claude_agent' },
      agentSessionId: 'agent-1',
      agent: 'claude',
      permissionMode: 'acceptEdits',
      appliedModel: null,
      appliedEffort: null,
    },
  };
}

/**
 * The preparation awaits the shell and the agent's detection, seconds on a
 * real machine, and the user can act on the task meanwhile. The spawn re-reads
 * the task under its lifecycle lock and leaves one a user action took over.
 *
 * Red-green: drop the re-check in the spawn pass and every negative test below
 * fails (a user's session, a failed spawn, a move, a cleared session_id, a
 * cleared or gained worktree, a missing cwd).
 */
describe('autoSpawnTasks: the spawn re-checks its task under the task lock', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockTaskGetById.mockReset();
    mockTaskGetById.mockImplementation(() => undefined);
    mockSwimlaneList.mockReturnValue([activeLane()]);
    mockTaskList.mockReturnValue([task('task-lost')]);
  });

  it('spawns the lost task when nothing took it over during the preparation', async () => {
    mockPrepareAgentSpawn.mockImplementationOnce(async () => preparedSpawn('task-lost') as never);

    const sessionManager = await runScopedAutoSpawn(
      [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }],
      new Set(['task-lost']),
      new Set(['session-lost']),
    );

    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
  });

  // kangentic.com #173: the seeded first turn is announced inside the spawn, before the record
  // exists, so it is announced again once the record is written.
  it('announces the new session\'s open turn again after its record is written', async () => {
    mockPrepareAgentSpawn.mockImplementationOnce(async () => preparedSpawn('task-lost') as never);

    const sessionManager = await runScopedAutoSpawn(
      [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }],
      new Set(['task-lost']),
      new Set(['session-lost']),
    );

    const insertedId = (mockSessionInsert.mock.calls[0][0] as { id: string }).id;
    expect(sessionManager.reannounceOpenTurn).toHaveBeenCalledWith(insertedId);
    expect(mockSessionInsert.mock.invocationCallOrder[0]).toBeLessThan(sessionManager.reannounceOpenTurn.mock.invocationCallOrder[0]);
  });

  // The launch report's command_head tag reads the CLI path off the session row,
  // so a startup respawn that drops it loses the tag for every recovered task.
  //
  // Red-green: drop `agentCliPath: input.agentCliPath` from the fresh spawn call
  // in auto-spawn.ts and this fails.
  it('hands spawn the CLI path the command was built with', async () => {
    mockPrepareAgentSpawn.mockImplementationOnce(async () => {
      const prepared = preparedSpawn('task-lost');
      return { ...prepared, data: { ...prepared.data, agentCliVersion: '2.1.0', agentCliPath: '/opt/bin/claude' } } as never;
    });

    const sessionManager = await runScopedAutoSpawn(
      [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }],
      new Set(['task-lost']),
      new Set(['session-lost']),
    );

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({
      agentCliVersion: '2.1.0',
      agentCliPath: '/opt/bin/claude',
    }));
  });

  // The launch report's opening_prompt tag reads how the prompt was delivered off
  // the session row: a prompt preparation kept was built into the command.
  //
  // Red-green: change the `openingPrompt` expression in auto-spawn.ts's spawn call
  // and one of these fails.
  it.each([
    { label: 'a prompt', prompt: 'Fix the login flow', expected: 'command_line' },
    { label: 'no prompt', prompt: null, expected: 'none' },
  ])('hands spawn openingPrompt $expected for $label', async ({ prompt, expected }) => {
    mockPrepareAgentSpawn.mockImplementationOnce(async () => {
      const prepared = preparedSpawn('task-lost');
      return { ...prepared, data: { ...prepared.data, prompt } } as never;
    });

    const sessionManager = await runScopedAutoSpawn(
      [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }],
      new Set(['task-lost']),
      new Set(['session-lost']),
    );

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ openingPrompt: expected }));
  });

  // Sentry DESKTOP-2M: a fresh start that waited for a slot was written
  // `running`, so a quit suspended it with its minted id and the next launch
  // resumed a conversation no CLI wrote.
  it.each([
    { label: 'queued', status: 'queued', inserted: 'queued', minted: true, marked: true },
    { label: 'running', status: 'running', inserted: 'running', minted: true, marked: false },
    { label: 'queued with no minted id', status: 'queued', inserted: 'queued', minted: false, marked: false },
    // A terminal that failed to start returns 'exited': the row is written running, and marked.
    { label: 'exited (terminal failed to start)', status: 'exited', inserted: 'running', minted: true, marked: true },
  ])('writes a $label fresh start as the spawn left it, and marks it only while its minted id never ran', async ({ status, inserted, minted, marked }) => {
    mockPrepareAgentSpawn.mockImplementationOnce(async () => {
      const prepared = preparedSpawn('task-lost');
      return { ...prepared, data: { ...prepared.data, mintedAgentSessionId: minted } } as never;
    });

    const sessionManager = await runScopedAutoSpawn(
      [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }],
      new Set(['task-lost']),
      new Set(['session-lost']),
      async (input) => ({ id: input.id, status }),
    );

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ mintedAgentSessionId: minted }));
    expect(mockSessionInsert).toHaveBeenCalledWith(expect.objectContaining({ id: 'session-new-task-lost', status: inserted }));
    if (marked) expect(mockMarkAgentNeverRan).toHaveBeenCalledWith('session-new-task-lost');
    else expect(mockMarkAgentNeverRan).not.toHaveBeenCalled();
  });

  // The session-id report's create_chat tag reads the outcome off the session row.
  //
  // Red-green: drop `sessionIdCreation: input.sessionIdCreation` from the spawn call
  // in auto-spawn.ts and this fails.
  it('hands spawn the session id creation outcome preparation recorded', async () => {
    mockPrepareAgentSpawn.mockImplementationOnce(async () => {
      const prepared = preparedSpawn('task-lost');
      return { ...prepared, data: { ...prepared.data, sessionIdCreation: 'timeout' } } as never;
    });

    const sessionManager = await runScopedAutoSpawn(
      [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }],
      new Set(['task-lost']),
      new Set(['session-lost']),
    );

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ sessionIdCreation: 'timeout' }));
  });

  // The launch report's resume tags read the evidence off the session row, so a
  // startup respawn that drops it sends a resume failure with nothing to triage.
  //
  // Red-green: drop `resumeEvidence: input.resumeEvidence` from the spawn call in
  // auto-spawn.ts and this fails.
  it('hands spawn the evidence the resume check read', async () => {
    const resumeEvidence = { turns: 'yes', agentReport: 'status', transcript: 'on_disk', cwd: 'same', account: 'none' } as const;
    mockPrepareAgentSpawn.mockImplementationOnce(async () => {
      const prepared = preparedSpawn('task-lost');
      return { ...prepared, data: { ...prepared.data, resumeEvidence } } as never;
    });

    const sessionManager = await runScopedAutoSpawn(
      [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }],
      new Set(['task-lost']),
      new Set(['session-lost']),
    );

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ resumeEvidence }));
  });

  // The launch report's account_kind tag reads it off the session row (Sentry
  // DESKTOP-2J), so a startup respawn that drops it reports a folder account as none.
  //
  // Red-green: drop `accountKind: input.accountKind` from the spawn call in
  // auto-spawn.ts and this fails.
  it('hands spawn the kind of the account preparation resolved', async () => {
    mockPrepareAgentSpawn.mockImplementationOnce(async () => {
      const prepared = preparedSpawn('task-lost');
      return { ...prepared, data: { ...prepared.data, accountId: 'account-2', accountKind: 'folder' } } as never;
    });

    const sessionManager = await runScopedAutoSpawn(
      [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }],
      new Set(['task-lost']),
      new Set(['session-lost']),
    );

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'account-2', accountKind: 'folder' }));
  });

  it('does not spawn over a session the user started while the agent was being prepared', async () => {
    const registry: RegistryRow[] = [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }];
    mockPrepareAgentSpawn.mockImplementationOnce(async () => {
      registry.push({ id: 'session-user', taskId: 'task-lost', status: 'running' });
      return preparedSpawn('task-lost') as never;
    });

    const sessionManager = await runScopedAutoSpawn(registry, new Set(['task-lost']), new Set(['session-lost']));

    expect(sessionManager.spawn).not.toHaveBeenCalled();
  });

  // The same rule as the discovery pass, at the lock: a session the user started
  // while the agent was prepared, and whose spawn failed, is an exited row under
  // a new id, which still means the task is no longer this pass's to start.
  //
  // Red-green: count only rows whose status is not 'exited' in `hasSession` and
  // the spawn goes ahead over the failed one.
  it('does not spawn over a session whose own spawn failed while the agent was being prepared', async () => {
    const registry: RegistryRow[] = [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }];
    mockPrepareAgentSpawn.mockImplementationOnce(async () => {
      registry.push({ id: 'session-user-failed', taskId: 'task-lost', status: 'exited' });
      return preparedSpawn('task-lost') as never;
    });

    const sessionManager = await runScopedAutoSpawn(registry, new Set(['task-lost']), new Set(['session-lost']));

    expect(mockPrepareAgentSpawn).toHaveBeenCalledTimes(1);
    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockSessionInsert).not.toHaveBeenCalled();
  });

  it('does not spawn a task moved to another column while the agent was being prepared', async () => {
    mockPrepareAgentSpawn.mockImplementationOnce(async () => {
      mockTaskGetById.mockImplementation((id) => (id === 'task-lost' ? { ...task('task-lost'), swimlane_id: 'lane-todo' } : undefined));
      return preparedSpawn('task-lost') as never;
    });

    const sessionManager = await runScopedAutoSpawn(
      [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }],
      new Set(['task-lost']),
      new Set(['session-lost']),
    );

    expect(sessionManager.spawn).not.toHaveBeenCalled();
  });

  describe('a reset that only clears the task\'s session_id', () => {
    // A Reset leaves the task's lane unchanged and starts no live session (the
    // registry still holds only the exited row), so the lane and session checks
    // both still pass. What it changes is `task.session_id`, which it clears.
    //
    // Red-green: drop `current.session_id !== input.task.session_id` from the
    // re-check in auto-spawn.ts and the first test spawns over the reset.
    const gatheredTask = () => ({ ...task('task-lost'), session_id: 'session-lost' });

    it('does not spawn a task whose session_id was cleared while the agent was being prepared, and writes nothing', async () => {
      mockTaskList.mockReturnValue([gatheredTask()]);
      mockPrepareAgentSpawn.mockImplementationOnce(async () => {
        mockTaskGetById.mockImplementation((id) => (id === 'task-lost' ? { ...gatheredTask(), session_id: null } : undefined));
        return preparedSpawn('task-lost') as never;
      });

      const sessionManager = await runScopedAutoSpawn(
        [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }],
        new Set(['task-lost']),
        new Set(['session-lost']),
      );

      expect(mockPrepareAgentSpawn).toHaveBeenCalledTimes(1);
      expect(sessionManager.spawn).not.toHaveBeenCalled();
      expect(mockTaskUpdate).not.toHaveBeenCalled();
      expect(mockSessionInsert).not.toHaveBeenCalled();
    });

    it('still spawns a task whose non-null session_id is unchanged, so the check is not just refusing every such task', async () => {
      mockTaskList.mockReturnValue([gatheredTask()]);
      mockPrepareAgentSpawn.mockImplementationOnce(async () => preparedSpawn('task-lost') as never);

      const sessionManager = await runScopedAutoSpawn(
        [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }],
        new Set(['task-lost']),
        new Set(['session-lost']),
      );

      expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
      // The write spies are wired: the spawn records the new session on the task.
      expect(mockTaskUpdate).toHaveBeenCalledWith({ id: 'task-lost', session_id: 'session-new-task-lost', agent: 'claude' });
      expect(mockSessionInsert).toHaveBeenCalledTimes(1);
    });
  });

  describe('a move to To Do and back inside the preparation', () => {
    // The round trip leaves the task's lane and `session_id` as they were and
    // starts no live session, so those checks all still pass. What it changes is
    // the worktree: To Do's cleanup removes it, and the move back makes it again
    // (its own spawn follows when it has). The agent was prepared in the old one.
    const WORKTREE = '/mock/project/.kangentic/worktrees/task-lost';
    const worktreeTask = () => ({ ...task('task-lost'), worktree_path: WORKTREE });
    const lostRegistry = (): RegistryRow[] => [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }];

    // Restore the shared fs mock: a test below flips it to "missing".
    afterEach(() => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
    });

    // Red-green: drop `(current.worktree_path || projectPath) !== input.cwd` from
    // the re-check in auto-spawn.ts and the lane, session_id, session and
    // existsSync checks all pass, so the agent starts in the removed worktree.
    it('does not spawn a task whose worktree_path was cleared while the agent was being prepared in it, and writes nothing', async () => {
      mockTaskList.mockReturnValue([worktreeTask()]);
      mockPrepareAgentSpawn.mockImplementationOnce(async () => {
        // To Do's cleanup: lane and session_id unchanged, worktree_path null.
        mockTaskGetById.mockImplementation((id) => (id === 'task-lost' ? { ...worktreeTask(), worktree_path: null } : undefined));
        return preparedSpawn('task-lost', WORKTREE) as never;
      });

      const sessionManager = await runScopedAutoSpawn(lostRegistry(), new Set(['task-lost']), new Set(['session-lost']));

      // The fixture is faithful: the preparation was handed the worktree.
      expect(mockPrepareAgentSpawn).toHaveBeenCalledTimes(1);
      expect(mockPrepareAgentSpawn).toHaveBeenCalledWith(expect.objectContaining({ cwd: WORKTREE }));
      expect(sessionManager.spawn).not.toHaveBeenCalled();
      expect(mockTaskUpdate).not.toHaveBeenCalled();
      expect(mockSessionInsert).not.toHaveBeenCalled();
    });

    // Red-green: same revert as above. The task had none and the move back gave it
    // one, so the project path the agent was prepared in is no longer its cwd.
    it('does not spawn a task into the project path when the move back gave it a worktree meanwhile, and writes nothing', async () => {
      mockTaskList.mockReturnValue([task('task-lost')]);
      mockPrepareAgentSpawn.mockImplementationOnce(async () => {
        mockTaskGetById.mockImplementation((id) => (id === 'task-lost' ? worktreeTask() : undefined));
        return preparedSpawn('task-lost') as never;
      });

      const sessionManager = await runScopedAutoSpawn(lostRegistry(), new Set(['task-lost']), new Set(['session-lost']));

      expect(mockPrepareAgentSpawn).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/mock/project' }));
      expect(sessionManager.spawn).not.toHaveBeenCalled();
      expect(mockTaskUpdate).not.toHaveBeenCalled();
      expect(mockSessionInsert).not.toHaveBeenCalled();
    });

    // Red-green: drop `!fs.existsSync(input.cwd)` from the re-check and the spawn
    // goes ahead into a directory that is gone. The worktree_path is unchanged
    // here, so only the existence check can refuse it.
    it('does not spawn a task whose worktree directory is gone by the time the spawn takes its lock, and writes nothing', async () => {
      mockTaskList.mockReturnValue([worktreeTask()]);
      mockPrepareAgentSpawn.mockImplementationOnce(async () => {
        // The discovery pass already found the directory; it goes during the preparation.
        vi.mocked(fs.existsSync).mockReturnValue(false);
        return preparedSpawn('task-lost', WORKTREE) as never;
      });

      const sessionManager = await runScopedAutoSpawn(lostRegistry(), new Set(['task-lost']), new Set(['session-lost']));

      expect(fs.existsSync).toHaveBeenLastCalledWith(WORKTREE);
      expect(sessionManager.spawn).not.toHaveBeenCalled();
      expect(mockTaskUpdate).not.toHaveBeenCalled();
      expect(mockSessionInsert).not.toHaveBeenCalled();
    });

    it('still spawns a task in its worktree when the worktree_path is unchanged and the directory is there, so the check is not just refusing every worktree task', async () => {
      mockTaskList.mockReturnValue([worktreeTask()]);
      mockPrepareAgentSpawn.mockImplementationOnce(async () => preparedSpawn('task-lost', WORKTREE) as never);

      const sessionManager = await runScopedAutoSpawn(lostRegistry(), new Set(['task-lost']), new Set(['session-lost']));

      expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
      expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ cwd: WORKTREE }));
      expect(mockSessionInsert).toHaveBeenCalledWith(expect.objectContaining({ cwd: WORKTREE }));
      // The spawn analytics event reads the mode off the session, before this
      // record exists, so the spawn and the record carry the same one.
      expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'acceptEdits' }));
      expect(mockSessionInsert).toHaveBeenCalledWith(expect.objectContaining({ permission_mode: 'acceptEdits' }));
    });
  });
});

/**
 * A teardown that ends a session while it spawns (a move, a reset, a project
 * close) rejects the spawn with an AbortError: the canceller took the task over.
 * The pass logs that as a cancellation. "Spawn failed" read as a crash.
 *
 * Red-green: drop the `isAbortError` branch in auto-spawn.ts and the first test
 * sees console.error.
 */
describe('autoSpawnTasks: a spawn a teardown cancelled', () => {
  let consoleError: MockInstance<typeof console.error>;
  let consoleLog: MockInstance<typeof console.log>;
  const lostRegistry = (): RegistryRow[] => [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }];

  beforeEach(() => {
    vi.clearAllMocks();
    mockTaskGetById.mockReset();
    mockTaskGetById.mockImplementation(() => undefined);
    mockSwimlaneList.mockReturnValue([activeLane()]);
    mockTaskList.mockReturnValue([task('task-lost')]);
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
    consoleLog.mockRestore();
  });

  it('logs a spawn a teardown cancelled as cancelled, not as a failure, and writes nothing', async () => {
    mockPrepareAgentSpawn.mockImplementationOnce(async () => preparedSpawn('task-lost') as never);
    const sessionManager = await runScopedAutoSpawn(lostRegistry(), new Set(['task-lost']), new Set(['session-lost']), async () => {
      throw new DOMException('The session was ended while it was being spawned', 'AbortError');
    });

    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('Spawn cancelled for task task-lost'));
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockSessionInsert).not.toHaveBeenCalled();
  });

  it('still reports any other rejection as a failure', async () => {
    mockPrepareAgentSpawn.mockImplementationOnce(async () => preparedSpawn('task-lost') as never);
    const failure = new Error('the pty host refused the spawn');
    await runScopedAutoSpawn(lostRegistry(), new Set(['task-lost']), new Set(['session-lost']), async () => {
      throw failure;
    });

    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('Spawn failed for task task-lost'), failure);
  });
});

/**
 * The preparation built the command, and a folder-shared adapter (Gemini,
 * Cursor, ...) took its hold on the file it wrote under the prepared session's
 * id. A task the spawn pass skips never becomes that session, so the pass
 * releases the hold: one never released keeps the folder's file in place for
 * the rest of the run. Once spawn() has the command, the pass leaves the hold
 * alone (a running session owns it, and SessionManager releases a spawn that
 * never ran).
 *
 * Red-green: drop the `finally` release in auto-spawn.ts and the skip test
 * fails; release unconditionally and the two controls fail.
 */
describe('autoSpawnTasks: a skipped spawn releases its command\'s hold', () => {
  const lostRegistry = (): RegistryRow[] => [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }];
  const removeHooks = vi.fn();

  function preparedHoldingSpawn(taskId = 'task-lost') {
    const prepared = preparedSpawn(taskId);
    return { ...prepared, data: { ...prepared.data, adapter: { ...prepared.data.adapter, removeHooks } } };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockTaskGetById.mockReset();
    mockTaskGetById.mockImplementation(() => undefined);
    mockSwimlaneList.mockReturnValue([activeLane()]);
    mockTaskList.mockReturnValue([task('task-lost')]);
  });

  afterEach(() => {
    // `clearAllMocks` leaves a `mockReturnValue` in place, and a flag left raised
    // would make every later pass return at its first check.
    vi.mocked(isShuttingDown).mockReturnValue(false);
  });

  it('releases with the prepared session id and cwd when the task changed during the preparation', async () => {
    mockPrepareAgentSpawn.mockImplementationOnce(async () => {
      mockTaskGetById.mockImplementation((id) => (id === 'task-lost' ? { ...task('task-lost'), swimlane_id: 'lane-todo' } : undefined));
      return preparedHoldingSpawn() as never;
    });

    const sessionManager = await runScopedAutoSpawn(lostRegistry(), new Set(['task-lost']), new Set(['session-lost']));

    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(removeHooks).toHaveBeenCalledTimes(1);
    expect(removeHooks).toHaveBeenCalledWith('/mock/project', 'session-new-task-lost');
  });

  // The pass checks the flag at its top, then again after the preparation, which
  // awaits the shell and every agent's detection: a quit can begin in between.
  // Every prepared command took a hold by then, and no spawn will run.
  //
  // Red-green: drop the release loop in auto-spawn.ts's shutdown branch and this fails.
  it('releases every prepared command\'s hold when the app begins to quit during the preparation', async () => {
    mockTaskList.mockReturnValue([task('task-a'), task('task-b')]);
    mockPrepareAgentSpawn.mockImplementationOnce(async () => {
      // Raised once the pass is past its first check, while it prepares its first task.
      vi.mocked(isShuttingDown).mockReturnValue(true);
      return preparedHoldingSpawn('task-a') as never;
    });
    mockPrepareAgentSpawn.mockImplementationOnce(async () => preparedHoldingSpawn('task-b') as never);

    const sessionManager = await runScopedAutoSpawn(
      [
        { id: 'session-lost-a', taskId: 'task-a', status: 'exited' },
        { id: 'session-lost-b', taskId: 'task-b', status: 'exited' },
      ],
      new Set(['task-a', 'task-b']),
      new Set(['session-lost-a', 'session-lost-b']),
    );

    expect(mockPrepareAgentSpawn).toHaveBeenCalledTimes(2);
    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(removeHooks).toHaveBeenCalledTimes(2);
    expect(removeHooks).toHaveBeenCalledWith('/mock/project', 'session-new-task-a');
    expect(removeHooks).toHaveBeenCalledWith('/mock/project', 'session-new-task-b');
  });

  it('control: a spawned task keeps its hold for its session', async () => {
    mockPrepareAgentSpawn.mockImplementationOnce(async () => preparedHoldingSpawn() as never);

    const sessionManager = await runScopedAutoSpawn(lostRegistry(), new Set(['task-lost']), new Set(['session-lost']));

    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
    expect(removeHooks).not.toHaveBeenCalled();
  });

  it('control: a spawn that rejects is SessionManager\'s to release, not the pass\'s', async () => {
    mockPrepareAgentSpawn.mockImplementationOnce(async () => preparedHoldingSpawn() as never);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await runScopedAutoSpawn(lostRegistry(), new Set(['task-lost']), new Set(['session-lost']), async () => {
        throw new Error('the pty host refused the spawn');
      });
    } finally {
      consoleError.mockRestore();
    }

    expect(removeHooks).not.toHaveBeenCalled();
  });
});

/**
 * Startup fires a project's spawns together, and whichever spawned first would
 * take a limited column's slot. The pass hands its batch to the spawns in the
 * order the tasks entered their column, not the order discovery found them.
 *
 * Red-green: drop the `orderByColumnEntry` wrapper at the spawn pass in
 * auto-spawn.ts and the first test spawns in discovery order.
 */
describe('autoSpawnTasks: a limited column\'s tasks spawn in the order they entered it', () => {
  const lostRegistry = (): RegistryRow[] => [
    { id: 'session-lost-late', taskId: 'task-late', status: 'exited' },
    { id: 'session-lost-early', taskId: 'task-early', status: 'exited' },
  ];
  const capped = (taskId: string, enteredAt: string) => ({ taskId, swimlaneId: ACTIVE_LANE, swimlaneName: ACTIVE_LANE, maxAgents: 1, enteredAt });
  const spawnedTaskIds = (sessionManager: Awaited<ReturnType<typeof runScopedAutoSpawn>>): string[] => (
    sessionManager.spawn.mock.calls.map((call) => (call[0] as unknown as { taskId: string }).taskId)
  );

  beforeEach(() => {
    vi.clearAllMocks();
    mockTaskGetById.mockReset();
    mockTaskGetById.mockImplementation(() => undefined);
    mockCappedColumnTasks.mockReset();
    mockCappedColumnTasks.mockReturnValue([]);
    mockSwimlaneList.mockReturnValue([activeLane()]);
    // Discovery lists the later entrant first, so entry order is not list order.
    mockTaskList.mockReturnValue([task('task-late'), task('task-early')]);
    mockPrepareAgentSpawn.mockImplementationOnce(async () => preparedSpawn('task-late') as never);
    mockPrepareAgentSpawn.mockImplementationOnce(async () => preparedSpawn('task-early') as never);
  });

  afterEach(() => {
    mockCappedColumnTasks.mockReturnValue([]);
  });

  it('spawns the task that entered the column first before the one that entered later', async () => {
    mockCappedColumnTasks.mockReturnValue([
      capped('task-late', '2026-01-02T00:00:00.000Z'),
      capped('task-early', '2026-01-01T00:00:00.000Z'),
    ]);

    const sessionManager = await runScopedAutoSpawn(
      lostRegistry(),
      new Set(['task-late', 'task-early']),
      new Set(['session-lost-late', 'session-lost-early']),
    );

    expect(spawnedTaskIds(sessionManager)).toEqual(['task-early', 'task-late']);
  });

  // The control for the test above: with no limited column the batch keeps the
  // order discovery gave it, so the reorder there is the entry order's doing.
  it('control: tasks in no limited column keep the order discovery found them in', async () => {
    const sessionManager = await runScopedAutoSpawn(
      lostRegistry(),
      new Set(['task-late', 'task-early']),
      new Set(['session-lost-late', 'session-lost-early']),
    );

    expect(spawnedTaskIds(sessionManager)).toEqual(['task-late', 'task-early']);
  });
});

/**
 * A move, a resume or an `autoSpawnForTask` working on the task owns its spawn.
 * Each can sit in an unlocked gap where the task row is already in its new
 * column with no session and no worktree yet, so nothing on the row tells this
 * pass to keep out: its registered controller does. On 2026-10-27 a startup pass
 * ran while a workflow's moves were making their worktrees and started four
 * agents with no prompt in the project root.
 *
 * Red-green: drop `boardSpawnInFlight` from the discovery pass and the two
 * discovery tests prepare and spawn; drop it from the locked re-check and the
 * two preparation tests spawn.
 */
describe('autoSpawnTasks: a board path working on the task owns its spawn', () => {
  const lostRegistry = (): RegistryRow[] => [{ id: 'session-lost', taskId: 'task-lost', status: 'exited' }];
  const removeHooks = vi.fn();
  const registered: Array<{ kind: 'move' | 'resume'; controller: AbortController }> = [];

  function preparedHoldingSpawn() {
    const prepared = preparedSpawn('task-lost');
    return { ...prepared, data: { ...prepared.data, adapter: { ...prepared.data.adapter, removeHooks } } };
  }

  function startBoardPath(kind: 'move' | 'resume'): void {
    const controller = new AbortController();
    if (kind === 'move') registerMoveController('task-lost', controller);
    else registerResumeController('task-lost', controller);
    registered.push({ kind, controller });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockTaskGetById.mockReset();
    mockTaskGetById.mockImplementation(() => undefined);
    mockSwimlaneList.mockReturnValue([activeLane()]);
    mockTaskList.mockReturnValue([task('task-lost')]);
  });

  afterEach(() => {
    for (const { kind, controller } of registered.splice(0)) {
      if (kind === 'move') releaseMoveController('task-lost', controller);
      else releaseResumeController('task-lost', controller);
    }
  });

  it.each(['move', 'resume'] as const)('prepares nothing for a task a %s is already working on', async (kind) => {
    startBoardPath(kind);

    const sessionManager = await runScopedAutoSpawn(lostRegistry(), new Set(['task-lost']), new Set(['session-lost']));

    expect(mockPrepareAgentSpawn).not.toHaveBeenCalled();
    expect(sessionManager.spawn).not.toHaveBeenCalled();
  });

  it.each(['move', 'resume'] as const)('does not spawn a task a %s took while its agent was prepared, and releases the hold', async (kind) => {
    mockPrepareAgentSpawn.mockImplementationOnce(async () => {
      startBoardPath(kind);
      return preparedHoldingSpawn() as never;
    });

    const sessionManager = await runScopedAutoSpawn(lostRegistry(), new Set(['task-lost']), new Set(['session-lost']));

    expect(mockPrepareAgentSpawn).toHaveBeenCalledTimes(1);
    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockSessionInsert).not.toHaveBeenCalled();
    expect(removeHooks).toHaveBeenCalledWith('/mock/project', 'session-new-task-lost');
  });

  it('control: spawns once the move has settled, so the check reads the registry and not a leftover', async () => {
    startBoardPath('move');
    const { controller } = registered.splice(0)[0];
    releaseMoveController('task-lost', controller);
    mockPrepareAgentSpawn.mockImplementationOnce(async () => preparedHoldingSpawn() as never);

    const sessionManager = await runScopedAutoSpawn(lostRegistry(), new Set(['task-lost']), new Set(['session-lost']));

    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
  });
});
