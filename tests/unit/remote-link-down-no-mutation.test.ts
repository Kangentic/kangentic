/**
 * Startup recovery of a task whose agent runs on an SSH host, with the host or its link down (#913).
 * `ssh-remote.md` says nothing is pruned, demoted, retired or deleted for want of a host, and this is
 * where that is tested for the cold-open recovery pass (`resumeSuspendedSessions`):
 *
 * - A resume that cannot be prepared because the host cannot be asked keeps the conversation resumable.
 *   This is the case a link that is down reaches: preparation needs the host's details first.
 * - A spawn that THROWS for a remote task keeps the record resumable, whether it was a resume or a
 *   fresh start: the host may hold what this computer cannot see. On this computer a resume that throws
 *   is kept too, and only a fresh start, which has no conversation to keep, is still retired.
 *   A PTY spawn that reaches the host and fails does not throw: it resolves with an exited session
 *   (`handleSpawnFailure`), which is the same for a local task and not covered here.
 * - Neither touches the task row, spawns an agent beside the paused one, or demotes a worktree.
 * - A worktree folder that is another installation's task's on the host gets no agent, and one the host
 *   cannot answer for gets none either (#1194).
 *
 * What a user loses if it breaks: they close the laptop on a train, reopen Kangentic with the host out of
 * reach, and every remote task's paused card is now an ended one, or a fresh agent starts beside the
 * conversation that is still running on the host.
 *
 * The harness mocks the repositories like `resume-suspended-expired-recap.test.ts`, which pins the
 * spawn pass for a local project; the sessions and the lock are the real code.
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
import { setRemoteWorktreeResolver, type RemoteWorktreeBackend } from '../../src/main/git/remote-worktree';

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

function preparedSpawn(remote: boolean, resumed = true) {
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
      resumed,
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

describe('startup recovery of a task on a host that cannot be reached', () => {
  it('keeps the conversation resumable when the resume cannot be prepared, and changes nothing else', async () => {
    prepareAgentSpawnMock.mockRejectedValue(new Error('Kangentic has no connection to host-1 right now'));
    const sessionManager = makeSessionManager();

    await runRecovery(sessionManager);

    expect(retireRecordMock).not.toHaveBeenCalled();
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1' }));
    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(sessionRepoInsertMock).not.toHaveBeenCalled();
    expect(taskRepoUpdateMock).not.toHaveBeenCalled();
  });

  it('keeps the conversation resumable when the spawn onto the host throws', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn(true));
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockRejectedValue(new Error('Kangentic has no connection to host-1 right now'));

    await runRecovery(sessionManager);

    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
    expect(retireRecordMock).not.toHaveBeenCalled();
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1' }));
    expect(sessionRepoInsertMock).not.toHaveBeenCalled();
    expect(taskRepoUpdateMock).not.toHaveBeenCalled();
  });

  it('keeps a fresh start on the host resumable when its spawn throws, where one on this computer is retired', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn(true, false));
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockRejectedValue(new Error('Kangentic has no connection to host-1 right now'));

    await runRecovery(sessionManager);

    expect(retireRecordMock).not.toHaveBeenCalled();
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1' }));
  });

  it('still retires the record when a fresh start on this computer throws: it has no conversation to keep', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn(false, false));
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockRejectedValue(new Error('spawn ENOENT'));

    await runRecovery(sessionManager);

    expect(retireRecordMock).toHaveBeenCalledWith(expect.anything(), 'record-1');
    expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalled();
  });
});

describe('startup recovery of a task whose worktree folder on the host may be another task\'s', () => {
  const WORKTREE = '/shell/.kangentic/worktrees/7';
  const worktreeOwnership = vi.fn<RemoteWorktreeBackend['worktreeOwnership']>();

  beforeEach(() => {
    worktreeOwnership.mockReset();
    setRemoteWorktreeResolver(() => ({ worktreeOwnership } as unknown as RemoteWorktreeBackend));
    sessionRepoGetResumable.mockReturnValue([makeRecord({ cwd: WORKTREE })]);
    taskRepoList.mockReturnValue([{ ...makeTask(), worktree_path: WORKTREE, branch_name: 'mine-7' }]);
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn(true));
  });
  afterEach(() => setRemoteWorktreeResolver(null));

  // Without a conversation too: retired, the record would hand the task to auto-spawn in the same folder.
  it.each([['a conversation', 'agent-session-1'], ['no conversation', null]])('starts nothing in it, keeps the record with %s, and says why on the card', async (_label, agentSessionId) => {
    sessionRepoGetResumable.mockReturnValue([makeRecord({ cwd: WORKTREE, agent_session_id: agentSessionId })]);
    latestForTaskByTypeAndIsolation.mockReturnValue(makeRecord({ cwd: WORKTREE, agent_session_id: agentSessionId }));
    worktreeOwnership.mockResolvedValue('not-ours');
    const sessionManager = makeSessionManager();

    await runRecovery(sessionManager);

    expect(worktreeOwnership).toHaveBeenCalledWith(WORKTREE, { id: 'task-1', branch: 'mine-7' });
    expect(prepareAgentSpawnMock).not.toHaveBeenCalled();
    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(retireRecordMock).not.toHaveBeenCalled();
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1', startBlockedReason: 'worktree-taken' }));
  });

  it('starts nothing, and keeps the conversation, when the host cannot say whose it is', async () => {
    worktreeOwnership.mockRejectedValue(new Error('Kangentic has no connection to host-1 right now'));
    const sessionManager = makeSessionManager();

    await runRecovery(sessionManager);

    expect(prepareAgentSpawnMock).not.toHaveBeenCalled();
    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(retireRecordMock).not.toHaveBeenCalled();
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1', startBlockedReason: undefined }));
  });

  // Nothing is lost with the record: it names no conversation. Auto-spawn then asks the same host, and
  // starts nothing without an answer either.
  it('starts nothing, and retires a record that names no conversation, when the host cannot say', async () => {
    sessionRepoGetResumable.mockReturnValue([makeRecord({ cwd: WORKTREE, agent_session_id: null })]);
    latestForTaskByTypeAndIsolation.mockReturnValue(makeRecord({ cwd: WORKTREE, agent_session_id: null }));
    worktreeOwnership.mockRejectedValue(new Error('Kangentic has no connection to host-1 right now'));
    const sessionManager = makeSessionManager();

    await runRecovery(sessionManager);

    expect(prepareAgentSpawnMock).not.toHaveBeenCalled();
    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(retireRecordMock).toHaveBeenCalledTimes(1);
  });

  // Worktrees off, or a folder that is no repository: the task works in the project folder, which every
  // task shares. Asking whose it is would throw, and no such task would ever resume.
  it('resumes a task that works in the project folder without asking whose the folder is', async () => {
    sessionRepoGetResumable.mockReturnValue([makeRecord({ cwd: '/shell' })]);
    taskRepoList.mockReturnValue([{ ...makeTask(), worktree_path: null }]);
    const sessionManager = makeSessionManager();

    await runRecovery(sessionManager);

    expect(worktreeOwnership).not.toHaveBeenCalled();
    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
  });

  it('resumes as before in a folder that is the task\'s', async () => {
    worktreeOwnership.mockResolvedValue('ours');
    const sessionManager = makeSessionManager();

    await runRecovery(sessionManager);

    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
  });
});
