/**
 * A suspended session in a non-auto-spawn CUSTOM column keeps its Resume button.
 *
 * The renderer decides both the click target and the Resume control from whether
 * a session exists in its store, and that store is fed from the in-memory
 * registry, not the DB. A session that exists only as a DB row is invisible
 * unless startup registers a placeholder for it.
 *
 * `resumeSuspendedSessions`' `!auto_spawn` branch fires BEFORE either of the two
 * placeholder branches, and its `status === 'suspended'` case used to do nothing
 * at all: no CAS, no retire, no placeholder. The record silently vanished. The
 * task then presented exactly like a To Do card - clicking it opened the edit
 * form, and there was no Resume anywhere - even though `SESSION_RESUME` is
 * perfectly willing to resume there (it rejects only role 'todo').
 *
 * This is independent of any column edit: it strands ANY task with a suspended
 * session in ANY non-auto-spawn custom column, after any restart.
 *
 * The guard is the column's ROLE, not its auto_spawn flag: To Do and Done are
 * both auto_spawn=0 by default and both deliberately hide Resume, and a To Do
 * card additionally relies on having NO session so it opens straight into the
 * edit form.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SessionRecord, Swimlane, Task } from '../../src/shared/types';

const sessionRepoGetResumable = vi.fn(() => [] as SessionRecord[]);
const sessionRepoGetOrphaned = vi.fn(() => [] as SessionRecord[]);
const sessionRepoGetInterruptedExited = vi.fn(() => [] as SessionRecord[]);
const taskRepoList = vi.fn(() => [] as Task[]);
const taskRepoUpdateMock = vi.fn();
// The task as it is stored NOW. A give-up re-reads it under the task lock, so a
// test that changes the task during the preparation overrides this one, and the
// file's beforeEach puts the default back.
const storedTaskDefault = (taskId: string): Task | null => taskRepoList().find((task) => task.id === taskId) ?? null;
const taskRepoGetById = vi.fn(storedTaskDefault);
// The record as it is stored NOW, read the same way. Defaults to the gathered one.
const storedRecordDefault = (recordId: string): SessionRecord | null => (
  [...sessionRepoGetResumable(), ...sessionRepoGetOrphaned(), ...sessionRepoGetInterruptedExited()]
    .find((record) => record.id === recordId) ?? null
);
const sessionRepoFindByAnyId = vi.fn(storedRecordDefault);
const swimlaneRepoList = vi.fn(() => [] as Swimlane[]);
// The tasks in limited columns, with when each entered; none unless a test says so.
const cappedColumnTasks = vi.fn((): unknown[] => []);
// The record a resume would continue. None by default, so a record that reaches
// the preparation pass has no conversation to resume there.
const latestForTaskByTypeAndIsolation = vi.fn((): SessionRecord | null => null);

const mockReportPreflightFailure = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/pty/agent-launch-report', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/pty/agent-launch-report')>()),
  reportPreflightFailure: mockReportPreflightFailure,
}));

vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('node:fs', () => ({
  default: { existsSync: vi.fn(() => true) },
  existsSync: vi.fn(() => true),
}));
vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({}) as never) }));
vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: vi.fn(() => false) }));

// The workflow a task is in. None unless a test says so.
const workflowOfTaskMock = vi.fn((): { state: string } | null => null);
vi.mock('../../src/main/workflows/workflow-home', () => ({
  workflowOfTask: (...args: unknown[]) => workflowOfTaskMock(...(args as [])),
}));

const markRecordSuspendedMock = vi.fn(() => true);
const retireRecordMock = vi.fn(() => true);
// The turn a restart cut off, carried to the record a resume writes (carried-owner-turn.ts).
const carryOpenTurnMock = vi.fn((_fromRecordId: string, _toRecordId: string) => null);
vi.mock('../../src/main/transition-engine/session-lifecycle', () => ({
  markRecordSuspended: (...args: unknown[]) => markRecordSuspendedMock(...args),
  retireRecord: (...args: unknown[]) => retireRecordMock(...args),
}));

vi.mock('../../src/main/db/repositories/session-repository', () => {
  class FakeSessionRepository {
    getResumable = () => sessionRepoGetResumable();
    getOrphaned = () => sessionRepoGetOrphaned();
    getInterruptedExited = () => sessionRepoGetInterruptedExited();
    markAllRunningAsOrphaned = vi.fn();
    markRunningAsOrphanedExcluding = vi.fn();
    getLatestForTaskByTypeAndIsolation = () => latestForTaskByTypeAndIsolation();
    findByAnyId = (recordId: string) => sessionRepoFindByAnyId(recordId);
    // The spawn pass's writes after a resume spawns.
    insert = vi.fn();
    updateAppliedSettings = vi.fn();
    carryOpenTurn = (fromRecordId: string, toRecordId: string) => carryOpenTurnMock(fromRecordId, toRecordId);
  }
  return { SessionRepository: FakeSessionRepository };
});

vi.mock('../../src/main/db/repositories/task-repository', () => {
  class FakeTaskRepository {
    listCappedColumnTasks() { return cappedColumnTasks(); }
    list = () => taskRepoList();
    getById = (taskId: string) => taskRepoGetById(taskId);
    update = (...args: unknown[]) => taskRepoUpdateMock(...args);
  }
  return { TaskRepository: FakeTaskRepository };
});

vi.mock('../../src/main/db/repositories/swimlane-repository', () => {
  class FakeSwimlaneRepository {
    listAll = () => swimlaneRepoList();
    getById = vi.fn(() => swimlaneRepoList()[0]);
  }
  return { SwimlaneRepository: FakeSwimlaneRepository };
});

// Returns undefined, so any record that reaches the preparation pass fails
// there. Records under test are all filtered out before it; the one exception
// asserts on this mock precisely to prove it got that far.
const prepareAgentSpawnMock = vi.fn();
vi.mock('../../src/main/transition-engine/session-startup/prepare-spawn', () => ({
  prepareAgentSpawn: (...args: unknown[]) => prepareAgentSpawnMock(...args),
}));
vi.mock('../../src/main/transition-engine/spawn-intent', () => ({
  // The real rule's core: a record with an agent session id can be resumed.
  isResumeEligible: (record: SessionRecord | null | undefined) => !!record?.agent_session_id,
}));

// column-strategy and session-isolation are deliberately left UNMOCKED: the
// profile fold and the isolation key are part of what this branch must get right.
import { resumeSuspendedSessions } from '../../src/main/transition-engine/session-startup/resume-suspended';
// The mocked flag (see the shutdown-state mock above), so a test can raise it mid-pass.
import { isShuttingDown } from '../../src/main/shutdown-state';
// The real lock, which the file leaves unmocked: one test holds it as a Resume does.
import { withTaskLock } from '../../src/main/ipc/task-lifecycle-lock';

function makeRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 'record-1',
    task_id: 'task-1',
    session_type: 'claude',
    isolated_swimlane_id: null,
    agent_session_id: 'agent-session-1',
    command: 'claude --task test',
    cwd: '/project/cwd',
    permission_mode: 'default',
    prompt: null,
    status: 'suspended',
    exit_code: null,
    started_at: '2026-07-30T10:00:00.000Z',
    suspended_at: '2026-07-30T11:00:00.000Z',
    exited_at: null,
    suspended_by: 'system',
    total_cost_usd: null,
    total_input_tokens: null,
    total_output_tokens: null,
    model_id: null,
    model_display_name: null,
    total_duration_ms: null,
    tool_call_count: null,
    lines_added: null,
    lines_removed: null,
    files_changed: null,
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    display_id: 1,
    title: 'Test task',
    description: '',
    swimlane_id: 'lane-1',
    position: 0,
    agent: null,
    session_id: null,
    worktree_path: null,
    branch_name: null,
    pr_number: null,
    pr_url: null,
    base_branch: null,
    use_worktree: null,
    labels: [],
    priority: 0,
    attachment_count: 0,
    archived_at: null,
    created_at: '2026-07-30T10:00:00.000Z',
    updated_at: '2026-07-30T10:00:00.000Z',
    ...overrides,
  };
}

/** A column with auto_spawn off. `role: null` is a CUSTOM column. */
function makeLane(overrides: Partial<Swimlane> = {}): Swimlane {
  return {
    id: 'lane-1',
    name: 'Planning',
    role: null,
    auto_spawn: false,
    model_override: null,
    effort_override: null,
    agent_override: null,
    permission_mode: null,
    auto_command: null,
    handoff_context: false,
    session_target: 'main',
    session_spawn_strategy: 'create_or_resume',
    plan_exit_target_id: null,
    ...overrides,
  } as Swimlane;
}

function makeSessionManager() {
  return {
    listSessions: vi.fn(() => []),
    registerSuspendedPlaceholder: vi.fn(),
    spawn: vi.fn(),
    getShell: vi.fn(async () => '/bin/sh'),
    // No live session holds the task, unless a test says one does.
    findLiveSessionByTaskId: vi.fn((): { id: string } | undefined => undefined),
  };
}

/** Auto-resume ON by default, so the placeholder cannot come from that branch. */
function makeConfigManager(autoResumeSessionsOnRestart = true) {
  return {
    load: vi.fn(() => ({ agent: { autoResumeSessionsOnRestart } })),
    getEffectiveConfig: vi.fn(() => ({ agent: {} })),
  };
}

async function runResume(sessionManager: ReturnType<typeof makeSessionManager>, autoResume = true) {
  await resumeSuspendedSessions(
    'proj-1',
    '/project',
    sessionManager as never,
    makeConfigManager(autoResume) as never,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  markRecordSuspendedMock.mockReturnValue(true);
  retireRecordMock.mockReturnValue(true);
  sessionRepoGetResumable.mockReturnValue([]);
  sessionRepoGetOrphaned.mockReturnValue([]);
  sessionRepoGetInterruptedExited.mockReturnValue([]);
  taskRepoList.mockReturnValue([makeTask()]);
  taskRepoGetById.mockImplementation(storedTaskDefault);
  sessionRepoFindByAnyId.mockImplementation(storedRecordDefault);
  swimlaneRepoList.mockReturnValue([makeLane()]);
});

describe('resumeSuspendedSessions: a suspended record in a non-auto-spawn column', () => {
  it('registers a placeholder in a CUSTOM column, so Resume is reachable', async () => {
    sessionRepoGetResumable.mockReturnValue([makeRecord()]);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledTimes(1);
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith({
      taskId: 'task-1',
      projectId: 'proj-1',
      cwd: '/project/cwd',
      suspendedBy: 'system',
    });
    // Never a fresh spawn: this column does not want agents, it just must not
    // hide the session that is already there.
    expect(sessionManager.spawn).not.toHaveBeenCalled();
  });

  it('clears task.session_id so SESSION_RESUME can spawn rather than hand back a stale ref', async () => {
    sessionRepoGetResumable.mockReturnValue([makeRecord()]);
    taskRepoList.mockReturnValue([makeTask({ session_id: 'stale-session' })]);

    await runResume(makeSessionManager());

    expect(taskRepoUpdateMock).toHaveBeenCalledWith({ id: 'task-1', session_id: null });
  });

  it('registers a placeholder for a user-paused record too', async () => {
    // The reporter's own task was user-paused. The pause stays sticky against
    // an auto-spawn, but it must still be visible and resumable by hand.
    sessionRepoGetResumable.mockReturnValue([makeRecord({ suspended_by: 'user' })]);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledTimes(1);
    // Carried so the restored card and window say which pause it is (#1104).
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({ suspendedBy: 'user' }));
  });

  // Red-green: drop the `record.status === 'suspended'` guard in
  // placeholderSuspendedBy and the stale 'auto' / 'user' is carried instead of 'system'.
  it.each(['auto', 'user'] as const)('registers an orphaned or exited record carrying a stale %s as the system\'s pause', async (staleSuspendedBy) => {
    swimlaneRepoList.mockReturnValue([makeLane({ auto_spawn: true })]);
    latestForTaskByTypeAndIsolation.mockReturnValue(makeRecord());
    prepareAgentSpawnMock.mockResolvedValue({ ok: false, reason: 'cli-not-found' });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      for (const [gather, record] of [
        [sessionRepoGetOrphaned, makeRecord({ id: 'record-orphan', status: 'orphaned', suspended_by: staleSuspendedBy })],
        [sessionRepoGetInterruptedExited, makeRecord({ id: 'record-exited', status: 'exited', exit_code: 1, suspended_by: staleSuspendedBy })],
      ] as const) {
        sessionRepoGetOrphaned.mockReturnValue([]);
        sessionRepoGetInterruptedExited.mockReturnValue([]);
        gather.mockReturnValue([record]);
        const sessionManager = makeSessionManager();

        await runResume(sessionManager);

        expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({ suspendedBy: 'system' }));
      }
    } finally {
      vi.mocked(console.warn).mockRestore();
      prepareAgentSpawnMock.mockReset();
      latestForTaskByTypeAndIsolation.mockReturnValue(null);
    }
  });

  it('registers a suspended record paused by auto as auto', async () => {
    sessionRepoGetResumable.mockReturnValue([makeRecord({ suspended_by: 'auto' })]);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({ suspendedBy: 'auto' }));
  });

  it('registers nothing in To Do', async () => {
    // To Do hides Resume by design, and a To Do card relies on having no session
    // so that clicking it opens the edit form (TaskCard's initialEdit).
    sessionRepoGetResumable.mockReturnValue([makeRecord()]);
    swimlaneRepoList.mockReturnValue([makeLane({ role: 'todo', name: 'To Do' })]);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalled();
  });

  it('registers nothing in Done', async () => {
    // Done is NOT excluded by the renderer: `canToggle` gates on isInTodo only,
    // and SESSION_RESUME throws only for role 'todo'. So a placeholder here
    // WOULD surface a Resume button on a Done card. The guard has to be here.
    sessionRepoGetResumable.mockReturnValue([makeRecord()]);
    swimlaneRepoList.mockReturnValue([makeLane({ role: 'done', name: 'Done' })]);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalled();
  });

  it('upgrades an OS-killed record and registers a placeholder for it', async () => {
    // An 'exited' record already became resumable here; it was just as invisible
    // as the suspended one afterwards.
    sessionRepoGetInterruptedExited.mockReturnValue([
      makeRecord({ status: 'exited', exit_code: 1, suspended_by: null }),
    ]);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(markRecordSuspendedMock).toHaveBeenCalledWith(expect.anything(), 'record-1', 'system');
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledTimes(1);
  });

  it('registers nothing when the OS-killed upgrade loses its CAS', async () => {
    // A concurrent retire won the race, so there is no longer a resumable record
    // to advertise.
    sessionRepoGetInterruptedExited.mockReturnValue([
      makeRecord({ status: 'exited', exit_code: 1, suspended_by: null }),
    ]);
    markRecordSuspendedMock.mockReturnValue(false);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalled();
  });

  it('still retires a crashed record, with no placeholder (regression guard)', async () => {
    // Pre-existing behavior that the fix must not widen: an orphaned record in a
    // non-auto-spawn column is not resumable, so it is retired, not advertised.
    sessionRepoGetOrphaned.mockReturnValue([makeRecord({ status: 'orphaned', suspended_by: null })]);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(retireRecordMock).toHaveBeenCalledWith(expect.anything(), 'record-1');
    expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalled();
  });

  it('still processes a record whose column is missing (regression guard)', async () => {
    // The `resolvedLane &&` short-circuit: a task whose column no longer exists
    // was never excluded, so it must fall through to the normal resume path
    // rather than being caught by the new placeholder branch.
    sessionRepoGetResumable.mockReturnValue([makeRecord()]);
    swimlaneRepoList.mockReturnValue([]);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    // Reaching the preparation pass is the proof it was not caught by the
    // !auto_spawn branch at all. (The mocked preparation fails, and a failed
    // preparation keeps the record resumable, so a placeholder may follow it,
    // never precede it.)
    expect(prepareAgentSpawnMock).toHaveBeenCalledTimes(1);
    expectNoPlaceholderBeforePreparation(sessionManager);
  });

  it('leaves an auto-spawn column to the normal resume path', async () => {
    sessionRepoGetResumable.mockReturnValue([makeRecord()]);
    swimlaneRepoList.mockReturnValue([makeLane({ auto_spawn: true })]);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(prepareAgentSpawnMock).toHaveBeenCalledTimes(1);
    expectNoPlaceholderBeforePreparation(sessionManager);
  });
});

/** No placeholder came from a branch ahead of the preparation pass. */
function expectNoPlaceholderBeforePreparation(sessionManager: ReturnType<typeof makeSessionManager>): void {
  const preparedAt = prepareAgentSpawnMock.mock.invocationCallOrder[0];
  expect(preparedAt).toBeDefined();
  expect(sessionManager.registerSuspendedPlaceholder.mock.invocationCallOrder.every((order) => order > preparedAt)).toBe(true);
}

/**
 * A resume that cannot be prepared keeps its conversation: the record stays
 * resumable (suspended, by the system), the card shows Resume, and the next
 * launch tries again. Retired, it let the auto-spawn pass start a fresh agent
 * over the task, after a crash and at startup alike.
 *
 * Red-green: put `retireRecord(sessionRepo, record.id)` back in either
 * preparation-failure branch of resume-suspended.ts and the retire and
 * placeholder assertions go red.
 */
describe('resumeSuspendedSessions: a resume whose preparation fails', () => {
  beforeEach(() => {
    swimlaneRepoList.mockReturnValue([makeLane({ auto_spawn: true })]);
    // There is a conversation to resume.
    latestForTaskByTypeAndIsolation.mockReturnValue(makeRecord());
  });

  afterEach(() => {
    // `clearAllMocks` in the file's beforeEach keeps an implementation.
    prepareAgentSpawnMock.mockReset();
    latestForTaskByTypeAndIsolation.mockReturnValue(null);
  });

  // Nothing to keep: a record with no agent session id yet is retired as before,
  // so the auto-spawn pass can start the task fresh, which is all a resume of it
  // could have done. A placeholder there would offer a Resume with nothing behind it.
  //
  // Red-green: keep every record resumable whatever `canResume` says and the
  // retire and no-placeholder assertions go red.
  it('retires a record with no conversation to keep, and registers no placeholder', async () => {
    latestForTaskByTypeAndIsolation.mockReturnValue(null);
    sessionRepoGetOrphaned.mockReturnValue([makeRecord({ status: 'orphaned', suspended_by: null, agent_session_id: null })]);
    prepareAgentSpawnMock.mockResolvedValue({ ok: false, reason: 'cli-not-found' });
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(prepareAgentSpawnMock).toHaveBeenCalledTimes(1);
    expect(retireRecordMock).toHaveBeenCalledWith(expect.anything(), 'record-1');
    expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalled();
    expect(markRecordSuspendedMock).not.toHaveBeenCalled();
  });

  it('keeps an orphaned record resumable when the agent cannot be found, and retires nothing', async () => {
    sessionRepoGetOrphaned.mockReturnValue([makeRecord({ status: 'orphaned', suspended_by: null })]);
    prepareAgentSpawnMock.mockResolvedValue({ ok: false, reason: 'cli-not-found' });
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(markRecordSuspendedMock).toHaveBeenCalledWith(expect.anything(), 'record-1', 'system');
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith({ taskId: 'task-1', projectId: 'proj-1', cwd: '/project/cwd', suspendedBy: 'system' });
    expect(retireRecordMock).not.toHaveBeenCalled();
    expect(sessionManager.spawn).not.toHaveBeenCalled();
  });

  it('keeps a record resumable when the preparation throws', async () => {
    sessionRepoGetInterruptedExited.mockReturnValue([makeRecord({ status: 'exited', exit_code: 1, suspended_by: null })]);
    prepareAgentSpawnMock.mockRejectedValue(new Error('agent detection failed'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sessionManager = makeSessionManager();
    try {
      await runResume(sessionManager);
    } finally {
      consoleError.mockRestore();
    }

    expect(markRecordSuspendedMock).toHaveBeenCalledWith(expect.anything(), 'record-1', 'system');
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledTimes(1);
    expect(retireRecordMock).not.toHaveBeenCalled();
    // A start that failed with nobody watching: the log was its only trace.
    expect(mockReportPreflightFailure).toHaveBeenCalledWith(expect.objectContaining({
      cause: 'recovery_prepare',
      startPath: 'startup_recovery',
    }));
  });

  it('registers a placeholder for an already suspended record with no upgrade, and clears the task\'s stale session ref', async () => {
    sessionRepoGetResumable.mockReturnValue([makeRecord()]);
    taskRepoList.mockReturnValue([makeTask({ session_id: 'stale-session' })]);
    prepareAgentSpawnMock.mockResolvedValue({ ok: false, reason: 'unknown-agent' });
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(markRecordSuspendedMock).not.toHaveBeenCalled();
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledTimes(1);
    expect(taskRepoUpdateMock).toHaveBeenCalledWith({ id: 'task-1', session_id: null });
    expect(retireRecordMock).not.toHaveBeenCalled();
  });

  it('reports an unknown agent as a startup recovery', async () => {
    sessionRepoGetResumable.mockReturnValue([makeRecord()]);
    prepareAgentSpawnMock.mockResolvedValue({ ok: false, reason: 'unknown-agent' });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await runResume(makeSessionManager());

    expect(mockReportPreflightFailure).toHaveBeenCalledTimes(1);
    expect(mockReportPreflightFailure).toHaveBeenCalledWith(expect.objectContaining({
      cause: 'unknown_agent',
      startPath: 'startup_recovery',
    }));
    vi.mocked(console.warn).mockRestore();
  });

  it('registers nothing when the upgrade loses its CAS', async () => {
    sessionRepoGetOrphaned.mockReturnValue([makeRecord({ status: 'orphaned', suspended_by: null })]);
    prepareAgentSpawnMock.mockResolvedValue({ ok: false, reason: 'cli-not-found' });
    markRecordSuspendedMock.mockReturnValue(false);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalled();
  });
});

/**
 * The give-up of a resume that has a conversation awaited the shell and agent
 * detection, so a Resume, a move or a reset may own the task by the time it
 * settles. It settles under the task lock, against the task and record as they
 * are then (`keepResumableIfUnchanged`), and keeps nothing that moved on. Each
 * change below is made INSIDE the mocked preparation, the only moment it can
 * happen, so what the give-up read before it is not what it acts on.
 *
 * Every "keeps nothing" case would otherwise take the keep path, which writes the
 * CAS, the placeholder and the task's `session_id`: the task starts with a stale
 * `session_id` so that last write would show.
 */
describe('resumeSuspendedSessions: a failed preparation settles against what changed meanwhile', () => {
  const consoleSpies: Array<{ mockRestore: () => void }> = [];

  beforeEach(() => {
    swimlaneRepoList.mockReturnValue([makeLane({ auto_spawn: true })]);
    // There is a conversation to resume, so the give-up keeps rather than retires.
    latestForTaskByTypeAndIsolation.mockReturnValue(makeRecord());
    sessionRepoGetOrphaned.mockReturnValue([makeRecord({ status: 'orphaned', suspended_by: null })]);
    taskRepoList.mockReturnValue([makeTask({ session_id: 'stale-session' })]);
    consoleSpies.push(
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
    );
  });

  afterEach(() => {
    prepareAgentSpawnMock.mockReset();
    latestForTaskByTypeAndIsolation.mockReturnValue(null);
    for (const spy of consoleSpies.splice(0)) spy.mockRestore();
  });

  /** A preparation that changes the world, then fails to find the agent CLI. */
  async function runFailedPreparation(
    duringPreparation: (sessionManager: ReturnType<typeof makeSessionManager>) => void,
  ): Promise<ReturnType<typeof makeSessionManager>> {
    const sessionManager = makeSessionManager();
    prepareAgentSpawnMock.mockImplementation(async () => {
      duringPreparation(sessionManager);
      return { ok: false, reason: 'cli-not-found' };
    });

    await runResume(sessionManager);

    // The give-up ran and re-read the task under the lock, so a "nothing kept"
    // result below is the re-check's doing and not a path that never got there.
    expect(prepareAgentSpawnMock).toHaveBeenCalledTimes(1);
    expect(taskRepoGetById).toHaveBeenCalledWith('task-1');
    return sessionManager;
  }

  function expectNothingKept(sessionManager: ReturnType<typeof makeSessionManager>): void {
    expect(markRecordSuspendedMock).not.toHaveBeenCalled();
    expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalled();
    expect(taskRepoUpdateMock).not.toHaveBeenCalled();
    // Nor retired: the record is left exactly as the change left it.
    expect(retireRecordMock).not.toHaveBeenCalled();
    expect(sessionManager.spawn).not.toHaveBeenCalled();
  }

  // Red-green: drop `recordNow.status !== record.status` from
  // keepResumableIfUnchanged and the exited record is CAS'd back to suspended
  // (markRecordSuspended called) and gets a placeholder under the live agent.
  it('keeps nothing when the record changed status, as a Resume leaves it (orphaned, now exited)', async () => {
    const sessionManager = await runFailedPreparation(() => {
      sessionRepoFindByAnyId.mockReturnValue(makeRecord({ status: 'exited', suspended_by: null, exited_at: '2026-07-30T12:00:00.000Z' }));
    });

    expectNothingKept(sessionManager);
  });

  // Red-green: drop `current.session_id !== task.session_id` and the keep path
  // runs: the CAS, the placeholder and a write clearing the new session's ref.
  it('keeps nothing when the task\'s session_id changed (a Resume put a session on it)', async () => {
    const sessionManager = await runFailedPreparation(() => {
      taskRepoGetById.mockReturnValue(makeTask({ session_id: 'resumed-session' }));
    });

    expectNothingKept(sessionManager);
  });

  // Red-green: drop `sessionManager.findLiveSessionByTaskId(task.id)` from the
  // re-check and the live agent's task gets a placeholder and a cleared session_id.
  it('keeps nothing when a live session holds the task', async () => {
    const sessionManager = await runFailedPreparation((manager) => {
      manager.findLiveSessionByTaskId.mockReturnValue({ id: 'live-session' });
    });

    expectNothingKept(sessionManager);
    expect(sessionManager.findLiveSessionByTaskId).toHaveBeenCalledWith('task-1');
  });

  // Done has auto_spawn off, so only the RESUME_HIDDEN_ROLES clause refuses it.
  //
  // Red-green: drop `hidesResume` from the moved-column check and the task is
  // kept in Done, where a placeholder would surface a Resume button.
  it('keeps nothing when the task moved into a Done column', async () => {
    swimlaneRepoList.mockReturnValue([
      makeLane({ id: 'lane-1', auto_spawn: true }),
      makeLane({ id: 'lane-done', name: 'Done', role: 'done', auto_spawn: false }),
    ]);

    const sessionManager = await runFailedPreparation(() => {
      taskRepoGetById.mockReturnValue(makeTask({ swimlane_id: 'lane-done', session_id: 'stale-session' }));
    });

    expectNothingKept(sessionManager);
  });

  // The give-up waits for the task's lock. A Resume holds it while it retires this
  // record and starts its agent, and what it wrote must be there when the give-up
  // reads. Every case above changes the world INSIDE the preparation, before the
  // give-up starts, so each would pass for a give-up that never took the lock. This
  // one changes it from a holder the give-up has to queue behind.
  //
  // Red-green: call `keepResumableIfUnchanged` directly in `giveUpPreparation`
  // (resume-suspended.ts), with no `withTaskLock`. The give-up then reads the
  // record while the holder still owns the task and takes the keep path
  // (markRecordSuspended is called), so the assertions before the release go red.
  it('settles under the task lock: it waits for a holder of the task, then reads what the holder left', async () => {
    let releaseHolder: () => void = () => undefined;
    const holderGate = new Promise<void>((resolve) => { releaseHolder = resolve; });
    const sessionManager = makeSessionManager();
    prepareAgentSpawnMock.mockImplementation(async () => {
      // A Resume takes the lock while this resume is being prepared, and before it
      // lets go it has retired the record.
      void withTaskLock('task-1', async () => {
        await holderGate;
        sessionRepoFindByAnyId.mockReturnValue(makeRecord({ status: 'exited', suspended_by: null, exited_at: '2026-07-30T12:00:00.000Z' }));
      });
      return { ok: false, reason: 'cli-not-found' };
    });

    try {
      const run = runResume(sessionManager);
      await vi.waitFor(() => expect(prepareAgentSpawnMock).toHaveBeenCalledTimes(1));
      // Intentional fixed wait: this asserts a non-occurrence, which cannot be
      // polled. The give-up is microtask work end to end (it makes no timer), so a
      // give-up that was not queued behind the holder has finished by the time one
      // macrotask has passed.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(markRecordSuspendedMock).not.toHaveBeenCalled();
      expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalled();
      expect(taskRepoUpdateMock).not.toHaveBeenCalled();

      releaseHolder();
      await run;

      // It ran once the holder let go, and read the record the holder left.
      expect(taskRepoGetById).toHaveBeenCalledWith('task-1');
      expectNothingKept(sessionManager);
    } finally {
      // A failed assertion above must not leave the lock held for the next test.
      releaseHolder();
    }
  });

  // The positive control for the four above: the same give-up, moved into a
  // column that starts no agent and does not hide Resume, still keeps. Without it
  // those four would also pass against a give-up that never keeps anything.
  //
  // Red-green: make keepResumableIfUnchanged return false for a moved task and
  // the CAS, placeholder and session_id assertions go red.
  it('keeps the record resumable when the task moved into a custom column that starts no agent', async () => {
    swimlaneRepoList.mockReturnValue([
      makeLane({ id: 'lane-1', auto_spawn: true }),
      makeLane({ id: 'lane-manual', name: 'Manual', role: null, auto_spawn: false }),
    ]);

    const sessionManager = await runFailedPreparation(() => {
      taskRepoGetById.mockReturnValue(makeTask({ swimlane_id: 'lane-manual', session_id: 'stale-session' }));
    });

    expect(markRecordSuspendedMock).toHaveBeenCalledWith(expect.anything(), 'record-1', 'system');
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith({ taskId: 'task-1', projectId: 'proj-1', cwd: '/project/cwd', suspendedBy: 'system' });
    expect(taskRepoUpdateMock).toHaveBeenCalledWith({ id: 'task-1', session_id: null });
    expect(retireRecordMock).not.toHaveBeenCalled();
    expect(sessionManager.spawn).not.toHaveBeenCalled();
  });
});

describe('resumeSuspendedSessions scoped to the sessions a pty host crash took down', () => {
  it('recovers only the lost session, not an earlier abnormal exit or a session suspended this run, and orphans nothing', async () => {
    // Mid-run the gather also finds records the host never held. A host crash
    // must not wake them: that spends tokens and changes the board unasked.
    swimlaneRepoList.mockReturnValue([makeLane({ auto_spawn: true })]);
    taskRepoList.mockReturnValue([
      makeTask({ id: 'task-lost' }),
      makeTask({ id: 'task-earlier' }),
      makeTask({ id: 'task-suspended' }),
    ]);
    sessionRepoGetInterruptedExited.mockReturnValue([
      makeRecord({ id: 'lost', task_id: 'task-lost', status: 'exited', exit_code: -2, suspended_by: null }),
      makeRecord({ id: 'earlier', task_id: 'task-earlier', status: 'exited', exit_code: 1, suspended_by: null }),
    ]);
    sessionRepoGetResumable.mockReturnValue([makeRecord({ id: 'suspended', task_id: 'task-suspended' })]);
    const sessionManager = makeSessionManager();

    await resumeSuspendedSessions(
      'proj-1',
      '/project',
      sessionManager as never,
      makeConfigManager(true) as never,
      null,
      null,
      null,
      null,
      [],
      { onlySessionIds: new Set(['lost']) },
    );

    expect(prepareAgentSpawnMock).toHaveBeenCalledTimes(1);
    expect(prepareAgentSpawnMock).toHaveBeenCalledWith(expect.objectContaining({ task: expect.objectContaining({ id: 'task-lost' }) }));
    // The other two records are left exactly as they were. (The mocked
    // preparation fails, so only 'lost' itself is retired.)
    const touchedRecordIds = [...retireRecordMock.mock.calls, ...markRecordSuspendedMock.mock.calls]
      .map((call) => (call as unknown[])[1]);
    expect(touchedRecordIds).not.toContain('earlier');
    expect(touchedRecordIds).not.toContain('suspended');
  });

  it('without a scope recovers all three, as startup always has', async () => {
    swimlaneRepoList.mockReturnValue([makeLane({ auto_spawn: true })]);
    taskRepoList.mockReturnValue([
      makeTask({ id: 'task-lost' }),
      makeTask({ id: 'task-earlier' }),
      makeTask({ id: 'task-suspended' }),
    ]);
    sessionRepoGetInterruptedExited.mockReturnValue([
      makeRecord({ id: 'lost', task_id: 'task-lost', status: 'exited', exit_code: -2, suspended_by: null }),
      makeRecord({ id: 'earlier', task_id: 'task-earlier', status: 'exited', exit_code: 1, suspended_by: null }),
    ]);
    sessionRepoGetResumable.mockReturnValue([makeRecord({ id: 'suspended', task_id: 'task-suspended' })]);

    await runResume(makeSessionManager());

    expect(prepareAgentSpawnMock).toHaveBeenCalledTimes(3);
  });
});

/**
 * The preparation built the command, and a folder-shared adapter (Gemini,
 * Cursor, ...) took its hold on the file it wrote under the prepared session's
 * id. A resume the spawn pass skips never becomes that session, so the pass
 * releases the hold; one never released keeps the folder's file in place for
 * the rest of the run. A resume handed to spawn() leaves it to the session.
 *
 * Red-green: drop the `finally` release in resume-suspended.ts and the skip
 * test fails; release unconditionally and the control fails.
 */
describe('resumeSuspendedSessions: a skipped resume releases its command\'s hold', () => {
  const removeHooks = vi.fn();
  const consoleSpies: Array<{ mockRestore: () => void }> = [];

  function preparedResume() {
    return {
      ok: true,
      data: {
        adapter: { name: 'gemini', sessionType: 'gemini_agent', removeHooks, getExitSequence: () => ['\x03'] },
        agent: 'gemini',
        command: 'gemini --resume',
        cwd: '/project/cwd',
        sessionRecordId: 'prepared-session',
        agentSessionId: 'agent-session-1',
        permissionMode: 'default',
        statusOutputPath: '/project/.kangentic/sessions/prepared-session/status.json',
        eventsOutputPath: '/project/.kangentic/sessions/prepared-session/events.jsonl',
        extraEnv: null,
        appliedModel: null,
        appliedEffort: null,
      },
    };
  }

  beforeEach(() => {
    swimlaneRepoList.mockReturnValue([makeLane({ auto_spawn: true })]);
    latestForTaskByTypeAndIsolation.mockReturnValue(makeRecord());
    sessionRepoGetOrphaned.mockReturnValue([makeRecord({ status: 'orphaned', suspended_by: null })]);
    prepareAgentSpawnMock.mockResolvedValue(preparedResume());
    consoleSpies.push(vi.spyOn(console, 'log').mockImplementation(() => undefined));
  });

  afterEach(() => {
    prepareAgentSpawnMock.mockReset();
    latestForTaskByTypeAndIsolation.mockReturnValue(null);
    // `clearAllMocks` leaves a `mockReturnValue` in place, and a flag left raised
    // would make every later pass return at its first check.
    vi.mocked(isShuttingDown).mockReturnValue(false);
    for (const spy of consoleSpies.splice(0)) spy.mockRestore();
  });

  // The pass checks the flag at its top, then again after the preparation, which
  // awaits the shell and every agent's detection: a quit can begin in between.
  // The prepared command took a hold by then, and no spawn will run.
  //
  // Red-green: drop the release loop in resume-suspended.ts's shutdown branch
  // and this fails.
  it('releases a prepared command\'s hold when the app begins to quit during the preparation', async () => {
    prepareAgentSpawnMock.mockImplementationOnce(async () => {
      // Raised once the pass is past its first check, while it prepares the resume.
      vi.mocked(isShuttingDown).mockReturnValue(true);
      return preparedResume();
    });
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(prepareAgentSpawnMock).toHaveBeenCalledTimes(1);
    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(removeHooks).toHaveBeenCalledTimes(1);
    expect(removeHooks).toHaveBeenCalledWith('/project/cwd', 'prepared-session');
  });

  it('releases with the prepared session id and cwd when a live session took the task meanwhile', async () => {
    const sessionManager = makeSessionManager();
    sessionManager.findLiveSessionByTaskId.mockReturnValue({ id: 'live-session' });

    await runResume(sessionManager);

    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(removeHooks).toHaveBeenCalledTimes(1);
    expect(removeHooks).toHaveBeenCalledWith('/project/cwd', 'prepared-session');
  });

  it('control: a resume handed to spawn keeps its hold for its session', async () => {
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockResolvedValue({ id: 'prepared-session', status: 'running' });

    await runResume(sessionManager);

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ id: 'prepared-session' }));
    expect(removeHooks).not.toHaveBeenCalled();
  });

  // A turn the crash cut off before its Stop may hold the owner's sign-off
  // (kangentic-mobile #160): the resume hands it from the record it replaces to
  // the one it writes, and the new session's first turn end reads it.
  //
  // Red-green: drop the `carryInterruptedTurn` call in resume-suspended.ts and this fails.
  it('carries the turn the restart cut off from the record it replaces to the one it writes', async () => {
    carryOpenTurnMock.mockClear();
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockResolvedValue({ id: 'prepared-session', status: 'running' });

    await runResume(sessionManager);

    expect(carryOpenTurnMock).toHaveBeenCalledTimes(1);
    expect(carryOpenTurnMock).toHaveBeenCalledWith('record-1', 'prepared-session');
  });

  // The launch report's command_head tag and the start bound's ownership of the
  // typed line read the CLI path off the session row, so a recovery spawn that
  // drops it loses both for every resume after a quit or a crash.
  //
  // Red-green: drop `agentCliPath: input.agentCliPath` from the spawn call in
  // resume-suspended.ts and this fails.
  it('hands spawn the CLI path the command was built with', async () => {
    prepareAgentSpawnMock.mockResolvedValue({
      ...preparedResume(),
      data: { ...preparedResume().data, agentCliVersion: '0.1.0', agentCliPath: '/opt/bin/gemini' },
    });
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockResolvedValue({ id: 'prepared-session', status: 'running' });

    await runResume(sessionManager);

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({
      agentCliVersion: '0.1.0',
      agentCliPath: '/opt/bin/gemini',
    }));
  });

  // The launch report's opening_prompt tag reads it off the session row: a recap
  // preparation kept was built into the command.
  //
  // Red-green: change the `openingPrompt` expression in resume-suspended.ts's
  // spawn call and one of these fails.
  it.each([
    { label: 'a recap', prompt: 'Pick up where you left off', expected: 'command_line' },
    { label: 'no prompt', prompt: null, expected: 'none' },
  ])('hands spawn openingPrompt $expected for $label', async ({ prompt, expected }) => {
    prepareAgentSpawnMock.mockResolvedValue({
      ...preparedResume(),
      data: { ...preparedResume().data, prompt },
    });
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockResolvedValue({ id: 'prepared-session', status: 'running' });

    await runResume(sessionManager);

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ openingPrompt: expected }));
  });

  // Red-green: drop `sessionIdCreation: input.sessionIdCreation` from the spawn call
  // in resume-suspended.ts and this fails.
  it('hands spawn the session id creation outcome preparation recorded', async () => {
    prepareAgentSpawnMock.mockResolvedValue({
      ...preparedResume(),
      data: { ...preparedResume().data, sessionIdCreation: 'timeout' },
    });
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockResolvedValue({ id: 'prepared-session', status: 'running' });

    await runResume(sessionManager);

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ sessionIdCreation: 'timeout' }));
  });

  // Red-green: drop `resumeEvidence: input.resumeEvidence` from the spawn call in
  // resume-suspended.ts and this fails.
  it('hands spawn the evidence the resume check read', async () => {
    const resumeEvidence = { turns: 'yes', agentReport: 'status', transcript: 'on_disk', cwd: 'same', account: 'none' } as const;
    prepareAgentSpawnMock.mockResolvedValue({
      ...preparedResume(),
      data: { ...preparedResume().data, resumeEvidence },
    });
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockResolvedValue({ id: 'prepared-session', status: 'running' });

    await runResume(sessionManager);

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ resumeEvidence }));
  });

  // The launch report's account_kind tag reads it off the session row (Sentry
  // DESKTOP-2J), so a recovery spawn that drops it reports a folder account as none.
  //
  // Red-green: drop `accountKind: input.accountKind` from the spawn call in
  // resume-suspended.ts and this fails.
  it('hands spawn the kind of the account preparation resolved', async () => {
    prepareAgentSpawnMock.mockResolvedValue({
      ...preparedResume(),
      data: { ...preparedResume().data, accountId: 'account-2', accountKind: 'folder' },
    });
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockResolvedValue({ id: 'prepared-session', status: 'running' });

    await runResume(sessionManager);

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'account-2', accountKind: 'folder' }));
  });

  it('reports a spawn that failed as a startup recovery, naming the agent', async () => {
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockRejectedValue(new Error('pty host down'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await runResume(sessionManager);
    } finally {
      consoleError.mockRestore();
    }

    expect(mockReportPreflightFailure).toHaveBeenCalledWith(expect.objectContaining({
      cause: 'recovery_spawn',
      agent: 'gemini',
      startPath: 'startup_recovery',
    }));
  });
});

/**
 * Startup fires a project's resumes together, and whichever spawned first would
 * take a limited column's slot. The pass hands its batch to the spawns in the
 * order of the column's cards, not the order the records were gathered.
 *
 * Red-green: drop the `orderByColumnLine` wrapper at the spawn pass in
 * resume-suspended.ts and the first test spawns in gathered order.
 */
describe('resumeSuspendedSessions: a limited column\'s tasks resume from its top card down', () => {
  const capped = (taskId: string, position: number) => ({ taskId, swimlaneId: 'lane-1', swimlaneName: 'Planning', maxAgents: 1, position });
  const consoleSpies: Array<{ mockRestore: () => void }> = [];

  function preparedResumeFor(taskId: string) {
    return {
      ok: true,
      data: {
        adapter: { name: 'claude', sessionType: 'claude_agent', removeHooks: vi.fn(), getExitSequence: () => ['\x03'] },
        agent: 'claude',
        command: 'claude --resume',
        cwd: '/project/cwd',
        sessionRecordId: `prepared-${taskId}`,
        agentSessionId: 'agent-session-1',
        permissionMode: 'default',
        statusOutputPath: `/project/.kangentic/sessions/prepared-${taskId}/status.json`,
        eventsOutputPath: `/project/.kangentic/sessions/prepared-${taskId}/events.jsonl`,
        extraEnv: null,
        appliedModel: null,
        appliedEffort: null,
      },
    };
  }

  async function runResumeOfBothTasks(): Promise<string[]> {
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockImplementation(async (input: { id: string }) => ({ id: input.id, status: 'running' }));
    await runResume(sessionManager);
    return sessionManager.spawn.mock.calls.map((call) => (call[0] as unknown as { taskId: string }).taskId);
  }

  beforeEach(() => {
    swimlaneRepoList.mockReturnValue([makeLane({ auto_spawn: true })]);
    latestForTaskByTypeAndIsolation.mockReturnValue(makeRecord());
    // The lower card is gathered first, so the column's order is not gathered order.
    taskRepoList.mockReturnValue([makeTask({ id: 'task-lower' }), makeTask({ id: 'task-upper' })]);
    sessionRepoGetOrphaned.mockReturnValue([
      makeRecord({ id: 'record-late', task_id: 'task-lower', status: 'orphaned', suspended_by: null }),
      makeRecord({ id: 'record-early', task_id: 'task-upper', status: 'orphaned', suspended_by: null }),
    ]);
    prepareAgentSpawnMock.mockImplementationOnce(async () => preparedResumeFor('task-lower'));
    prepareAgentSpawnMock.mockImplementationOnce(async () => preparedResumeFor('task-upper'));
    consoleSpies.push(vi.spyOn(console, 'log').mockImplementation(() => undefined));
  });

  afterEach(() => {
    prepareAgentSpawnMock.mockReset();
    cappedColumnTasks.mockReset();
    cappedColumnTasks.mockReturnValue([]);
    latestForTaskByTypeAndIsolation.mockReturnValue(null);
    for (const spy of consoleSpies.splice(0)) spy.mockRestore();
  });

  it('resumes the higher card before the lower one', async () => {
    cappedColumnTasks.mockReturnValue([
      capped('task-lower', 2),
      capped('task-upper', 1),
    ]);

    const spawnedTaskIds = await runResumeOfBothTasks();

    expect(spawnedTaskIds).toEqual(['task-upper', 'task-lower']);
  });

  // A running card is drawn on top whatever its position, so one dragged to
  // first in line can sit above it in position.
  // What a user loses without it: a restart gives the free slot to the waiting
  // card, and the agent that was working is left paused behind it.
  it.each(['agent_never_ran_at', 'queued_at'] as const)('resumes the agent that was running before a waiting one (%s) whose card is above it', async (waitingMark) => {
    sessionRepoGetOrphaned.mockReturnValue([
      makeRecord({ id: 'record-late', task_id: 'task-lower', status: 'orphaned', suspended_by: null }),
      makeRecord({ id: 'record-early', task_id: 'task-upper', status: 'orphaned', suspended_by: null, [waitingMark]: '2026-01-01T00:00:00.000Z' }),
    ]);
    cappedColumnTasks.mockReturnValue([capped('task-lower', 2), capped('task-upper', 1)]);

    const spawnedTaskIds = await runResumeOfBothTasks();

    expect(spawnedTaskIds).toEqual(['task-lower', 'task-upper']);
  });

  // The control for the test above: with no limited column the batch keeps the
  // order the records were gathered in, so the reorder there is the column's doing.
  it('control: tasks in no limited column keep the order their records were gathered in', async () => {
    const spawnedTaskIds = await runResumeOfBothTasks();

    expect(spawnedTaskIds).toEqual(['task-lower', 'task-upper']);
  });
});

/**
 * An update of an SSH host's program suspends running agents to bring them straight back (task #1227). Left
 * to the settings, an agent in a column with auto-spawn off, or with "resume sessions on restart" off, would
 * stay paused when nobody asked to stop it.
 *
 * Red-green: drop `resumeRegardless` from either gate in resume-suspended.ts and the first case goes red.
 */
describe('resumeSuspendedSessions: the agents a host program update stopped come back', () => {
  const runScoped = async (sessionManager: ReturnType<typeof makeSessionManager>, options: { onlySessionIds?: ReadonlySet<string>; resumeRegardless?: boolean }) => {
    await resumeSuspendedSessions('proj-1', '/project', sessionManager as never, makeConfigManager(false) as never, null, null, null, null, [], options);
  };

  it('resumes them with auto-resume off and in a column whose auto-spawn is off', async () => {
    sessionRepoGetResumable.mockReturnValue([makeRecord()]);
    const sessionManager = makeSessionManager();

    await runScoped(sessionManager, { onlySessionIds: new Set(['record-1']), resumeRegardless: true });

    expect(prepareAgentSpawnMock).toHaveBeenCalledTimes(1);
    expectNoPlaceholderBeforePreparation(sessionManager);
  });

  it('still starts no agent in Done', async () => {
    sessionRepoGetResumable.mockReturnValue([makeRecord()]);
    swimlaneRepoList.mockReturnValue([makeLane({ role: 'done', name: 'Done' })]);

    await runScoped(makeSessionManager(), { onlySessionIds: new Set(['record-1']), resumeRegardless: true });

    expect(prepareAgentSpawnMock).not.toHaveBeenCalled();
  });

  it('control: without a scope the settings still hold, so no other pass can borrow it', async () => {
    sessionRepoGetResumable.mockReturnValue([makeRecord()]);
    const sessionManager = makeSessionManager();

    await runScoped(sessionManager, { resumeRegardless: true });

    expect(prepareAgentSpawnMock).not.toHaveBeenCalled();
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledTimes(1);
  });
});

describe('resumeSuspendedSessions: a held pause stays paused across a restart', () => {
  // A column that starts agents, with auto-resume on: the one place a
  // suspended record is resumed by itself. A held pause must not be.
  beforeEach(() => {
    swimlaneRepoList.mockReturnValue([makeLane({ auto_spawn: true })]);
    workflowOfTaskMock.mockReset();
    workflowOfTaskMock.mockReturnValue(null);
  });

  it.each(['user', 'auto', 'low_memory'] as const)('registers a placeholder and resumes nothing for a %s pause', async (suspendedBy) => {
    sessionRepoGetResumable.mockReturnValue([makeRecord({ suspended_by: suspendedBy })]);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledTimes(1);
    // The restored card says who paused it (#1104). This is the held-pause
    // branch, a different call site from the non-auto-spawn column's. Red-green:
    // drop `suspendedBy` from that call and the placeholder carries nothing.
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({ suspendedBy }));
    expect(prepareAgentSpawnMock).not.toHaveBeenCalled();
    expect(sessionManager.spawn).not.toHaveBeenCalled();
  });

  it('resumes a low_memory pause an earlier version left on a running workflow\'s task', async () => {
    workflowOfTaskMock.mockReturnValue({ state: 'running' });
    sessionRepoGetResumable.mockReturnValue([makeRecord({ suspended_by: 'low_memory' })]);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(prepareAgentSpawnMock).toHaveBeenCalledTimes(1);
    expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalled();
  });

  it('keeps a user pause held on a running workflow\'s task', async () => {
    workflowOfTaskMock.mockReturnValue({ state: 'running' });
    sessionRepoGetResumable.mockReturnValue([makeRecord({ suspended_by: 'user' })]);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledTimes(1);
    expect(prepareAgentSpawnMock).not.toHaveBeenCalled();
  });

  it('keeps a low_memory pause held while its workflow is paused', async () => {
    workflowOfTaskMock.mockReturnValue({ state: 'paused' });
    sessionRepoGetResumable.mockReturnValue([makeRecord({ suspended_by: 'low_memory' })]);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledTimes(1);
    expect(prepareAgentSpawnMock).not.toHaveBeenCalled();
  });

  it('keeps a low_memory pause held when its workflow cannot be read', async () => {
    workflowOfTaskMock.mockImplementation(() => { throw new Error('home database unreadable'); });
    sessionRepoGetResumable.mockReturnValue([makeRecord({ suspended_by: 'low_memory' })]);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledTimes(1);
    expect(prepareAgentSpawnMock).not.toHaveBeenCalled();
  });

  it('control: a system suspend from the last quit goes on to be resumed', async () => {
    sessionRepoGetResumable.mockReturnValue([makeRecord({ suspended_by: 'system' })]);
    const sessionManager = makeSessionManager();

    await runResume(sessionManager);

    expect(prepareAgentSpawnMock).toHaveBeenCalledTimes(1);
  });
});
