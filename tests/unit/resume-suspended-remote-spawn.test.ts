/**
 * The recovery respawn of a task on an SSH host (#913), the parts
 * `remote-link-down-no-mutation.test.ts` leaves out:
 *
 * - `sessionManager.spawn` receives the prepared `remote` descriptor, and none for a local task. Without
 *   it the agent would start on this computer.
 * - A spawn that throws an ABORT for a remote task still retires the record: a teardown took the task
 *   over, which is not a host fault, so only a non-abort failure keeps the record resumable.
 * - A non-abort failure for a remote task keeps it resumable through the placeholder and retires nothing.
 *
 * What a user loses if it breaks: a remote task recovered onto the wrong machine, or a cancelled spawn
 * that leaves a record no teardown will ever retire.
 *
 * Same harness as `remote-link-down-no-mutation.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SessionRecord, Swimlane, Task } from '../../src/shared/types';

const sessionRepoGetResumable = vi.fn(() => [] as SessionRecord[]);
const sessionRepoInsertMock = vi.fn();
const taskRepoList = vi.fn(() => [] as Task[]);
const taskRepoUpdateMock = vi.fn();
const swimlaneRepoList = vi.fn(() => [] as Swimlane[]);
const latestForTaskByTypeAndIsolation = vi.fn((): SessionRecord | null => null);

vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('node:fs', () => ({
  default: { existsSync: vi.fn(() => true) },
  existsSync: vi.fn(() => true),
}));
vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({}) as never) }));
vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: vi.fn(() => false) }));

const retireRecordMock = vi.fn(() => true);
vi.mock('../../src/main/transition-engine/session-lifecycle', () => ({
  markRecordSuspended: vi.fn(() => true),
  retireRecord: (...args: unknown[]) => retireRecordMock(...args),
}));

vi.mock('../../src/main/db/repositories/session-repository', () => {
  class FakeSessionRepository {
    // No turn to carry across the restart (carried-owner-turn.ts).
    carryOpenTurn = () => null;
    getResumable = () => sessionRepoGetResumable();
    getOrphaned = () => [] as SessionRecord[];
    getInterruptedExited = () => [] as SessionRecord[];
    markAllRunningAsOrphaned = vi.fn();
    markRunningAsOrphanedExcluding = vi.fn();
    getLatestForTaskByTypeAndIsolation = () => latestForTaskByTypeAndIsolation();
    findByAnyId = (recordId: string): SessionRecord | undefined => sessionRepoGetResumable().find((record) => record.id === recordId);
    insert = (...args: unknown[]) => sessionRepoInsertMock(...args);
    updateAppliedSettings = vi.fn();
  }
  return { SessionRepository: FakeSessionRepository };
});

vi.mock('../../src/main/db/repositories/task-repository', () => {
  class FakeTaskRepository {
    listCappedColumnTasks() { return []; }
    list = () => taskRepoList();
    getById = (taskId: string) => taskRepoList().find((task) => task.id === taskId) ?? null;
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

const prepareAgentSpawnMock = vi.fn();
vi.mock('../../src/main/transition-engine/session-startup/prepare-spawn', () => ({
  prepareAgentSpawn: (...args: unknown[]) => prepareAgentSpawnMock(...args),
}));
vi.mock('../../src/main/transition-engine/spawn-intent', () => ({
  isResumeEligible: (record: SessionRecord | null | undefined) => !!record?.agent_session_id,
}));

import { resumeSuspendedSessions } from '../../src/main/transition-engine/session-startup/resume-suspended';

function makeRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 'record-1',
    task_id: 'task-1',
    session_type: 'claude',
    isolated_swimlane_id: null,
    agent_session_id: 'agent-session-1',
    command: 'claude --task test',
    cwd: '/shell/remote-project',
    permission_mode: 'default',
    prompt: null,
    status: 'suspended',
    exit_code: null,
    started_at: '2026-11-03T10:00:00.000Z',
    suspended_at: '2026-11-03T11:00:00.000Z',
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

function makeTask(): Task {
  return {
    id: 'task-1',
    display_id: 1,
    title: 'Fix the build on the host',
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
    created_at: '2026-11-03T10:00:00.000Z',
    updated_at: '2026-11-03T10:00:00.000Z',
  } as Task;
}

function makeLane(): Swimlane {
  return {
    id: 'lane-1',
    name: 'Executing',
    role: null,
    auto_spawn: true,
    model_override: null,
    effort_override: null,
    agent_override: null,
    permission_mode: null,
    auto_command: null,
    handoff_context: false,
    session_target: 'main',
    session_spawn_strategy: 'create_or_resume',
    plan_exit_target_id: null,
  } as Swimlane;
}

function preparedSpawn(remote: boolean) {
  return {
    ok: true,
    data: {
      adapter: { name: 'claude', sessionType: 'claude_agent', removeHooks: vi.fn(), getExitSequence: () => ['\x03'] },
      agent: 'claude',
      command: 'claude --resume agent-session-1',
      cwd: '/shell/remote-project',
      sessionRecordId: 'prepared-session',
      agentSessionId: 'agent-session-1',
      permissionMode: 'default',
      statusOutputPath: '/shell/status.json',
      eventsOutputPath: '/shell/events.jsonl',
      extraEnv: null,
      appliedModel: null,
      appliedEffort: null,
      resumed: true,
      rematchedRecordId: null,
      prompt: null,
      startOver: null,
      expiredLastActiveAt: null,
      ...(remote ? { remote: { hostId: 'host-1', cwd: '/home/dev/api' } } : {}),
    },
  };
}

function makeSessionManager() {
  return {
    listSessions: vi.fn(() => []),
    registerSuspendedPlaceholder: vi.fn(),
    spawn: vi.fn(async () => ({ id: 'prepared-session', status: 'running' })),
    getShell: vi.fn(async () => '/bin/sh'),
    findLiveSessionByTaskId: vi.fn((): { id: string } | undefined => undefined),
  };
}

async function runRecovery(sessionManager: ReturnType<typeof makeSessionManager>): Promise<void> {
  await resumeSuspendedSessions(
    'proj-1',
    '/shell',
    sessionManager as never,
    { load: vi.fn(() => ({ agent: { autoResumeSessionsOnRestart: true } })), getEffectiveConfig: vi.fn(() => ({ agent: {} })) } as never,
    null,
    null,
    null,
    null,
    [],
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  prepareAgentSpawnMock.mockReset();
  retireRecordMock.mockReturnValue(true);
  sessionRepoGetResumable.mockReturnValue([makeRecord()]);
  taskRepoList.mockReturnValue([makeTask()]);
  swimlaneRepoList.mockReturnValue([makeLane()]);
  latestForTaskByTypeAndIsolation.mockReturnValue(makeRecord());
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  latestForTaskByTypeAndIsolation.mockReturnValue(null);
  vi.restoreAllMocks();
});

describe('recovery respawn of a task on a host', () => {
  it('hands spawn the remote descriptor', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn(true));
    const sessionManager = makeSessionManager();

    await runRecovery(sessionManager);

    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
    const spawnInput = sessionManager.spawn.mock.calls[0] as unknown[];
    expect(spawnInput[0]).toMatchObject({ remote: { hostId: 'host-1', cwd: '/home/dev/api' } });
  });

  it('hands spawn no remote key for a task on this computer', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn(false));
    const sessionManager = makeSessionManager();

    await runRecovery(sessionManager);

    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
    expect(sessionManager.spawn.mock.calls[0][0]).not.toHaveProperty('remote');
  });

  it('retires the record when a remote spawn is aborted, and keeps no placeholder', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn(true));
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockRejectedValue(new DOMException('cancelled', 'AbortError'));

    await runRecovery(sessionManager);

    expect(retireRecordMock).toHaveBeenCalledWith(expect.anything(), 'record-1');
    expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalled();
  });

  it('keeps a remote record resumable, and retires nothing, when the spawn fails for another reason', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn(true));
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockRejectedValue(new Error('ssh: connection refused'));

    await runRecovery(sessionManager);

    expect(retireRecordMock).not.toHaveBeenCalled();
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1' }));
  });

  it('retires the record when a spawn on this computer is aborted', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn(false));
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockRejectedValue(new DOMException('cancelled', 'AbortError'));

    await runRecovery(sessionManager);

    expect(retireRecordMock).toHaveBeenCalledWith(expect.anything(), 'record-1');
  });
});
