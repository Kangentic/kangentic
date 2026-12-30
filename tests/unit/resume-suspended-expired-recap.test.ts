/**
 * Startup recovery of a session that opens on a prompt: one whose conversation
 * the agent deleted, and a queued resume that still owes its column message
 * (`resumeSuspendedSessions`, src/main/transition-engine/session-startup/resume-suspended.ts).
 * `prepareAgentSpawn` decides the start-over and builds the recap
 * (`startOver: 'expired'`, a `prompt`, `expiredLastActiveAt`); this file pins
 * what the SPAWN PASS does with that prepared spawn, which nothing else covers
 * because every other recovery test mocks the preparation to fail or to resume:
 *
 * - `resuming` is what the preparation decided (`resumed`), never a stand-in
 *   for the activity seed: a resume is registered as one whether or not
 *   it carries a prompt. The seed is asked for by name. A recap is a fresh
 *   start that opens on a prompt and seeds thinking (`resuming: false,
 *   seedIdle: false`). A never-started fresh spawn with no prompt waits at a
 *   blank one and seeds idle (`resuming: false, seedIdle: true`). A resume
 *   seeds idle through `resuming`, with or without a prompt.
 * - The inserted session record keeps the recap as its `prompt`.
 * - `onConversationExpired` is told once, with the task and the date the deleted
 *   conversation last ran. A never-started or ordinary resume never calls it.
 * - The new session is marked a recap session (`markRecapSession`), so its first
 *   turn end runs no On agent turn end rows. Main and isolated sessions alike:
 *   startup builds the recap as the whole prompt for both.
 * - The project's team-shared default base branch reaches `prepareAgentSpawn`,
 *   where it picks the recap's base ref.
 * - A queued resume that a quit, a crash or a pause ended before its command
 *   ran owes the column message that command carried (#1235). Its owed prompt
 *   reaches the preparation only in the column it was written for, a spawn that
 *   replays it is registered as the resume it is and records it, a requeued one
 *   is stamped again, the caller is told so it can settle held messages, and
 *   one whose command cannot carry it is kept for Resume rather than resumed
 *   quiet.
 * - A resume that fails to spawn, or whose preparation throws, keeps its record
 *   for Resume and for the next launch. Only a fresh start's record is retired.
 * - The recap's sources are the project's own (`createExpiredRecapSources(projectId)`),
 *   built once per pass and handed to every record's preparation, so a recap
 *   reads the old conversation's tail and the branch state for real. A
 *   preparation handed none would build every recap bare.
 *
 * `recap-turns` is left real and read back through `isRecapTurn`, so the mark is
 * observed rather than assumed; its module-level map is cleared before each test.
 * `expired-recap-sources` is wrapped, not replaced: the real factory still runs,
 * and the wrapper only records the project id it was asked for and what it built.
 *
 * Red-green: each change below fails the matching test.
 * - Change `resuming: input.resumed` back to `!input.prompt`, or drop
 *   `seedIdle: !input.prompt`.
 * - Take `input.resumed` out of the failed spawn's keep condition.
 * - Move the `getLatestForTaskByTypeAndIsolation` lookup back under the cwd
 *   check.
 * - Delete the `markRecapSession(newSession.id)` line, or delete the
 *   `onConversationExpired?.(...)` call or change its fields.
 * - Drop `prompt: input.prompt ?? null` from the insert.
 * - Delete `boardDefaultBaseBranch,` or `recapSources,` from the
 *   `prepareAgentSpawn` input.
 * - Change `createExpiredRecapSources(projectId)` to another id, or move it
 *   inside the per-record loop.
 * - For an owed column message: drop the `owedPrompt` field from the startup
 *   resume, the `markPromptOwed` re-stamp, the `onOwedPromptReplayed` call or
 *   the `recordKangenticTypedInProject` call.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import type { SessionRecord, Swimlane, Task } from '../../src/shared/types';

const sessionRepoGetResumable = vi.fn(() => [] as SessionRecord[]);
const sessionRepoGetOrphaned = vi.fn(() => [] as SessionRecord[]);
const sessionRepoGetInterruptedExited = vi.fn(() => [] as SessionRecord[]);
const sessionRepoInsertMock = vi.fn();
const sessionRepoMarkAgentNeverRanMock = vi.fn(() => true);
const sessionRepoMarkPromptOwedMock = vi.fn(() => true);
const taskRepoList = vi.fn(() => [] as Task[]);
const taskRepoUpdateMock = vi.fn();
const swimlaneRepoList = vi.fn(() => [] as Swimlane[]);
// The record a resume would continue, so the recovered record has a conversation.
const latestForTaskByTypeAndIsolation = vi.fn((): SessionRecord | null => null);

vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('node:fs', () => ({
  default: { existsSync: vi.fn(() => true) },
  existsSync: vi.fn(() => true),
}));
vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({}) as never) }));
vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: vi.fn(() => false) }));

// What Kangentic typed into a session, which the turn-end read leaves out of
// the owner's messages (#1078). Observed, so the replayed prompt's entry is seen.
const recordKangenticTypedMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/automations/turn-end/typed-message-ledger', () => ({
  recordKangenticTypedInProject: (...args: unknown[]) => recordKangenticTypedMock(...args),
}));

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
    getOrphaned = () => sessionRepoGetOrphaned();
    getInterruptedExited = () => sessionRepoGetInterruptedExited();
    markAllRunningAsOrphaned = vi.fn();
    markRunningAsOrphanedExcluding = vi.fn();
    getLatestForTaskByTypeAndIsolation = () => latestForTaskByTypeAndIsolation();
    // The spawn pass confirms the record is unchanged: answers with the gathered one.
    findByAnyId = (recordId: string): SessionRecord | undefined => (
      [...sessionRepoGetResumable(), ...sessionRepoGetOrphaned(), ...sessionRepoGetInterruptedExited()]
        .find((record) => record.id === recordId)
    );
    insert = (...args: unknown[]) => sessionRepoInsertMock(...args);
    markAgentNeverRan = (...args: unknown[]) => sessionRepoMarkAgentNeverRanMock(...args);
    markPromptOwed = (...args: unknown[]) => sessionRepoMarkPromptOwedMock(...args);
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

// The REAL factory still runs (so the sources are the shipped ones); the wrapper
// only records which project it was asked for and what it built.
const recapSourcesFactory = vi.hoisted(() => ({
  projectIds: [] as string[],
  built: [] as unknown[],
}));
vi.mock('../../src/main/transition-engine/expired-recap-sources', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/transition-engine/expired-recap-sources')>();
  return {
    ...actual,
    createExpiredRecapSources: (projectId: string) => {
      const sources = actual.createExpiredRecapSources(projectId);
      recapSourcesFactory.projectIds.push(projectId);
      recapSourcesFactory.built.push(sources);
      return sources;
    },
  };
});

// column-strategy, session-isolation and recap-turns are deliberately left UNMOCKED.
import { resumeSuspendedSessions } from '../../src/main/transition-engine/session-startup/resume-suspended';
import { isRecapTurn, resetRecapSessionsForTests } from '../../src/main/automations/turn-end/recap-turns';

const RECAP = 'The agent deleted this task\'s earlier conversation. Summarize where the work stands, then wait.';
const EXPIRED_LAST_ACTIVE_AT = '2026-07-01T09:30:00.000Z';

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
    title: 'Resume after the cleanup window',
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

function makeLane(overrides: Partial<Swimlane> = {}): Swimlane {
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
    ...overrides,
  } as Swimlane;
}

/** A prepared spawn as `prepareAgentSpawn` returns it, ready for the spawn pass. */
function preparedSpawn(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    data: {
      adapter: { name: 'claude', sessionType: 'claude_agent', removeHooks: vi.fn(), getExitSequence: () => ['\x03'] },
      agent: 'claude',
      command: 'claude --session-id agent-session-new',
      cwd: '/project/cwd',
      sessionRecordId: 'prepared-session',
      agentSessionId: 'agent-session-new',
      permissionMode: 'default',
      statusOutputPath: '/project/.kangentic/sessions/prepared-session/status.json',
      eventsOutputPath: '/project/.kangentic/sessions/prepared-session/events.jsonl',
      extraEnv: null,
      appliedModel: null,
      appliedEffort: null,
      resumed: false,
      rematchedRecordId: null,
      prompt: null,
      startOver: null,
      expiredLastActiveAt: null,
      ...overrides,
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

function makeConfigManager() {
  return {
    load: vi.fn(() => ({ agent: { autoResumeSessionsOnRestart: true } })),
    getEffectiveConfig: vi.fn(() => ({ agent: {} })),
  };
}

async function runRecovery(
  sessionManager: ReturnType<typeof makeSessionManager>,
  options?: Parameters<typeof resumeSuspendedSessions>[9],
): Promise<void> {
  await resumeSuspendedSessions(
    'proj-1',
    '/project',
    sessionManager as never,
    makeConfigManager() as never,
    null,
    null,
    null,
    null,
    [],
    options,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  recapSourcesFactory.projectIds.length = 0;
  recapSourcesFactory.built.length = 0;
  resetRecapSessionsForTests();
  prepareAgentSpawnMock.mockReset();
  retireRecordMock.mockReturnValue(true);
  sessionRepoGetResumable.mockReturnValue([makeRecord()]);
  sessionRepoGetOrphaned.mockReturnValue([]);
  sessionRepoGetInterruptedExited.mockReturnValue([]);
  taskRepoList.mockReturnValue([makeTask()]);
  swimlaneRepoList.mockReturnValue([makeLane()]);
  latestForTaskByTypeAndIsolation.mockReturnValue(makeRecord());
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  latestForTaskByTypeAndIsolation.mockReturnValue(null);
  vi.restoreAllMocks();
  resetRecapSessionsForTests();
});

describe('resumeSuspendedSessions: a recovered session whose conversation expired', () => {
  const expiredSpawn = () => preparedSpawn({
    startOver: 'expired',
    prompt: RECAP,
    expiredLastActiveAt: EXPIRED_LAST_ACTIVE_AT,
  });

  it('spawns as a prompted session, not an idle resume', async () => {
    prepareAgentSpawnMock.mockResolvedValue(expiredSpawn());
    const sessionManager = makeSessionManager();

    await runRecovery(sessionManager);

    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({
      id: 'prepared-session',
      taskId: 'task-1',
      resuming: false,
      seedIdle: false,
    }));
  });

  it('records the recap as the new session\'s prompt', async () => {
    prepareAgentSpawnMock.mockResolvedValue(expiredSpawn());

    await runRecovery(makeSessionManager());

    // Kangentic's own text, so the first turn's move is not counted as the owner's.
    expect(recordKangenticTypedMock).toHaveBeenCalledWith('proj-1', 'prepared-session', RECAP);

    expect(sessionRepoInsertMock).toHaveBeenCalledTimes(1);
    expect(sessionRepoInsertMock).toHaveBeenCalledWith(expect.objectContaining({
      id: 'prepared-session',
      task_id: 'task-1',
      prompt: RECAP,
      status: 'running',
    }));
  });

  it('tells the caller once, with the task and when the deleted conversation last ran', async () => {
    prepareAgentSpawnMock.mockResolvedValue(expiredSpawn());
    const onConversationExpired = vi.fn();

    await runRecovery(makeSessionManager(), { onConversationExpired });

    expect(onConversationExpired).toHaveBeenCalledTimes(1);
    // Exact, so a field added, dropped or renamed fails.
    expect(onConversationExpired).toHaveBeenCalledWith({
      projectId: 'proj-1',
      taskId: 'task-1',
      taskTitle: 'Resume after the cleanup window',
      lastActiveAt: EXPIRED_LAST_ACTIVE_AT,
    });
  });

  it('marks the new session a recap session, so its first turn end runs no turn-end rows', async () => {
    prepareAgentSpawnMock.mockResolvedValue(expiredSpawn());

    await runRecovery(makeSessionManager());

    // The session's opening turn began at the spawn, before it first went idle.
    expect(isRecapTurn('prepared-session', 1)).toBe(true);
    // The old record's id is not the session that carries the recap.
    expect(isRecapTurn('record-1', 1)).toBe(false);
  });

  it('marks an isolated session too, because startup builds the recap as the whole prompt for both', async () => {
    swimlaneRepoList.mockReturnValue([makeLane({ session_target: 'isolated' })]);
    sessionRepoGetResumable.mockReturnValue([makeRecord({ isolated_swimlane_id: 'lane-1' })]);
    latestForTaskByTypeAndIsolation.mockReturnValue(makeRecord({ isolated_swimlane_id: 'lane-1' }));
    prepareAgentSpawnMock.mockResolvedValue(expiredSpawn());
    const sessionManager = makeSessionManager();
    const onConversationExpired = vi.fn();

    await runRecovery(sessionManager, { onConversationExpired });

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({
      isolatedSwimlaneId: 'lane-1',
      resuming: false,
    }));
    expect(isRecapTurn('prepared-session', 1)).toBe(true);
    expect(onConversationExpired).toHaveBeenCalledTimes(1);
  });

  it('still marks the session when the caller passed no callback', async () => {
    prepareAgentSpawnMock.mockResolvedValue(expiredSpawn());

    await expect(runRecovery(makeSessionManager())).resolves.toBeUndefined();

    expect(isRecapTurn('prepared-session', 1)).toBe(true);
  });
});

describe('resumeSuspendedSessions: a recovered session that did not expire', () => {
  // Both seed idle, each by its own name: a resume through `resuming`, a fresh
  // start with nothing to work on through `seedIdle`. Neither borrows the
  // other's flag, which is what registered a prompted resume as a fresh start.
  it.each([
    ['a conversation that never started', { startOver: 'never-started' }, { resuming: false, seedIdle: true }],
    ['an ordinary resume', { startOver: null, resumed: true }, { resuming: true, seedIdle: true }],
  ])('seeds %s idle, with no prompt, no notice and no recap mark', async (_label, overrides, registeredAs) => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn(overrides));
    const sessionManager = makeSessionManager();
    const onConversationExpired = vi.fn();

    await runRecovery(sessionManager, { onConversationExpired });

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ id: 'prepared-session', ...registeredAs }));
    expect(sessionRepoInsertMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'prepared-session', prompt: null }));
    expect(recordKangenticTypedMock).not.toHaveBeenCalled();
    expect(onConversationExpired).not.toHaveBeenCalled();
    expect(isRecapTurn('prepared-session', 1)).toBe(false);
  });
});

// Sentry DESKTOP-2M (the Fedora event): a recovery that waited for a slot was
// written `running`, so a quit suspended it with its minted id instead of
// settling a queued record, and the next launch resumed a conversation no CLI wrote.
describe('resumeSuspendedSessions: a recovered spawn that waits for a slot', () => {
  function queuedSessionManager() {
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockResolvedValue({ id: 'prepared-session', status: 'queued' });
    return sessionManager;
  }

  it('writes its record queued, and marks a fresh start that minted its id as not run yet', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn({ startOver: 'never-started', mintedAgentSessionId: true }));
    const sessionManager = queuedSessionManager();

    await runRecovery(sessionManager);

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ mintedAgentSessionId: true }));
    expect(sessionRepoInsertMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'prepared-session', status: 'queued' }));
    expect(sessionRepoMarkAgentNeverRanMock).toHaveBeenCalledWith('prepared-session');
  });

  it('writes a queued resume queued, and marks nothing: its conversation is an earlier launch\'s', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn({ resumed: true, mintedAgentSessionId: false }));

    await runRecovery(queuedSessionManager());

    expect(sessionRepoInsertMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'queued' }));
    expect(sessionRepoMarkAgentNeverRanMock).not.toHaveBeenCalled();
  });

  it('marks nothing on a fresh start that is running, whose exit decides', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn({ startOver: 'never-started', mintedAgentSessionId: true }));

    await runRecovery(makeSessionManager());

    expect(sessionRepoInsertMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'running' }));
    expect(sessionRepoMarkAgentNeverRanMock).not.toHaveBeenCalled();
  });

  it('writes a fresh start whose terminal failed to start running, and marks it as not run', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn({ startOver: 'never-started', mintedAgentSessionId: true }));
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockResolvedValue({ id: 'prepared-session', status: 'exited' });

    await runRecovery(sessionManager);

    expect(sessionRepoInsertMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'prepared-session', status: 'running' }));
    expect(sessionRepoMarkAgentNeverRanMock).toHaveBeenCalledWith('prepared-session');
  });
});

// kangentic.com #173: a fresh start's seeded first turn is announced inside the spawn, before its
// record exists, so the open turn a later restart would carry found no row to land on.
describe('resumeSuspendedSessions: the new record\'s open turn', () => {
  it('is announced again once the record is written', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn({ startOver: 'never-started', mintedAgentSessionId: true }));
    const sessionManager = Object.assign(makeSessionManager(), { reannounceOpenTurn: vi.fn() });

    await runRecovery(sessionManager);

    expect(sessionManager.reannounceOpenTurn).toHaveBeenCalledWith('prepared-session');
    expect(sessionRepoInsertMock.mock.invocationCallOrder[0]).toBeLessThan(sessionManager.reannounceOpenTurn.mock.invocationCallOrder[0]);
  });
});

describe('resumeSuspendedSessions: the default base branch for the recap', () => {
  it('hands the project\'s board default base branch to the spawn preparation', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn());

    await runRecovery(makeSessionManager(), { boardDefaultBaseBranch: 'develop' });

    expect(prepareAgentSpawnMock).toHaveBeenCalledTimes(1);
    expect(prepareAgentSpawnMock).toHaveBeenCalledWith(expect.objectContaining({ boardDefaultBaseBranch: 'develop' }));
  });

  it('passes none when the caller supplied none, leaving the config\'s default to decide', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn());

    await runRecovery(makeSessionManager());

    expect(prepareAgentSpawnMock).toHaveBeenCalledTimes(1);
    const preparationInput = prepareAgentSpawnMock.mock.calls[0][0] as { boardDefaultBaseBranch?: string | null };
    expect(preparationInput.boardDefaultBaseBranch ?? null).toBeNull();
  });
});

describe('resumeSuspendedSessions: the recap sources handed to the spawn preparation', () => {
  interface PreparationInput {
    recapSources?: {
      readTaskSummary?: unknown;
      readConversationTail?: unknown;
      readGitState?: unknown;
    };
  }
  const preparationInputOf = (callIndex: number): PreparationInput => (
    prepareAgentSpawnMock.mock.calls[callIndex][0] as PreparationInput
  );

  it('builds the sources for the project being recovered and hands that set to the preparation', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn());

    await runRecovery(makeSessionManager());

    // The factory is asked for THIS project: a recap reads the index and the
    // old conversation's saved copy by project id.
    expect(recapSourcesFactory.projectIds).toEqual(['proj-1']);
    expect(prepareAgentSpawnMock).toHaveBeenCalledTimes(1);
    const { recapSources } = preparationInputOf(0);
    // The very set the factory built, not a copy or an empty stand-in.
    expect(recapSources).toBe(recapSourcesFactory.built[0]);
    // The two reads the recap cannot do without once the agent's file is gone.
    expect(recapSources?.readConversationTail).toEqual(expect.any(Function));
    expect(recapSources?.readGitState).toEqual(expect.any(Function));
  });

  it('builds one set per pass and shares it across every recovered task, so one slow worker read is paid once', async () => {
    sessionRepoGetResumable.mockReturnValue([
      makeRecord({ id: 'record-1', task_id: 'task-1' }),
      makeRecord({ id: 'record-2', task_id: 'task-2' }),
    ]);
    taskRepoList.mockReturnValue([
      makeTask({ id: 'task-1', display_id: 1 }),
      makeTask({ id: 'task-2', display_id: 2, title: 'A second task' }),
    ]);
    prepareAgentSpawnMock
      .mockResolvedValueOnce(preparedSpawn({ sessionRecordId: 'prepared-session-1' }))
      .mockResolvedValueOnce(preparedSpawn({ sessionRecordId: 'prepared-session-2' }));

    await runRecovery(makeSessionManager());

    expect(prepareAgentSpawnMock).toHaveBeenCalledTimes(2);
    // Built once, outside the per-record loop: a set per record would restart
    // the worker-wait budget for each expired task in turn.
    expect(recapSourcesFactory.built).toHaveLength(1);
    expect(preparationInputOf(0).recapSources).toBe(recapSourcesFactory.built[0]);
    expect(preparationInputOf(1).recapSources).toBe(recapSourcesFactory.built[0]);
  });
});

describe('resumeSuspendedSessions: a queued resume that still owes its column message (#1235)', () => {
  const OWED = '/merge-pull-request';
  const stampedRecord = (laneId: string) => makeRecord({ prompt: OWED, prompt_owed_swimlane_id: laneId });
  const preparationResumeOf = () => (
    prepareAgentSpawnMock.mock.calls[0][0] as { resume: { owedPrompt?: string | null } | null }
  ).resume;

  it('hands the owed message to the preparation while the task is in the column it was queued for', async () => {
    sessionRepoGetResumable.mockReturnValue([stampedRecord('lane-1')]);
    latestForTaskByTypeAndIsolation.mockReturnValue(stampedRecord('lane-1'));
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn({ resumed: true }));

    await runRecovery(makeSessionManager());

    expect(preparationResumeOf()?.owedPrompt).toBe(OWED);
  });

  // The message was for the column the task left: Merge's command must never
  // reach the column the card sits in now.
  it('hands none once the task is in another column', async () => {
    sessionRepoGetResumable.mockReturnValue([stampedRecord('lane-merge')]);
    latestForTaskByTypeAndIsolation.mockReturnValue(stampedRecord('lane-merge'));
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn({ resumed: true }));

    await runRecovery(makeSessionManager());

    // The record still resumes, so a null here is the lane check, not an ineligible record.
    expect(preparationResumeOf()).not.toBeNull();
    expect(preparationResumeOf()?.owedPrompt ?? null).toBeNull();
  });

  // Registered as a fresh start because it carries a prompt, the replay
  // lost its conversation when a quit settled it queued.
  it('registers the replay as the resume it is, records the message, and tells the caller', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn({ resumed: true, prompt: OWED, owedPromptReplayed: true }));
    const sessionManager = makeSessionManager();
    const onOwedPromptReplayed = vi.fn();

    await runRecovery(sessionManager, { onOwedPromptReplayed });

    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ id: 'prepared-session', resuming: true, seedIdle: false }));
    expect(sessionRepoInsertMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'prepared-session', prompt: OWED, status: 'running' }));
    expect(onOwedPromptReplayed).toHaveBeenCalledWith({ projectId: 'proj-1', taskId: 'task-1', sessionId: 'prepared-session', prompt: OWED });
    // Read back as the owner's message, the replayed turn's move would count
    // as one the owner asked for.
    expect(recordKangenticTypedMock).toHaveBeenCalledWith('proj-1', 'prepared-session', OWED);
    // Running, so its command ran: nothing is owed any more.
    expect(sessionRepoMarkPromptOwedMock).not.toHaveBeenCalled();
  });

  // The incident's recovery queued behind the column's other task a second
  // time; a second quit before its promotion must not lose the message.
  it('stamps the new record again when the replay queues behind the column\'s limit', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn({ resumed: true, prompt: OWED, owedPromptReplayed: true }));
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockResolvedValue({ id: 'prepared-session', status: 'queued' });

    await runRecovery(sessionManager);

    expect(sessionRepoInsertMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'prepared-session', status: 'queued' }));
    expect(sessionRepoMarkPromptOwedMock).toHaveBeenCalledWith('prepared-session', 'lane-1');
  });

  it('tells the caller nothing for a recap, which also carries a prompt', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn({ startOver: 'expired', prompt: RECAP, expiredLastActiveAt: EXPIRED_LAST_ACTIVE_AT }));
    const onOwedPromptReplayed = vi.fn();

    await runRecovery(makeSessionManager(), { onOwedPromptReplayed });

    expect(onOwedPromptReplayed).not.toHaveBeenCalled();
    expect(sessionRepoMarkPromptOwedMock).not.toHaveBeenCalled();
  });

  // A quiet resume would retire the record that holds the message.
  it('keeps the record for Resume when its resume command cannot carry the message', async () => {
    sessionRepoGetResumable.mockReturnValue([stampedRecord('lane-1')]);
    latestForTaskByTypeAndIsolation.mockReturnValue(stampedRecord('lane-1'));
    prepareAgentSpawnMock.mockResolvedValue({ ok: false, reason: 'owed-prompt-typed' });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sessionManager = makeSessionManager();

    await runRecovery(sessionManager);

    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(retireRecordMock).not.toHaveBeenCalled();
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1' }));
    // The log names why the record was kept, not just that it was.
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Owed column message cannot ride the resume command'));
  });

  // The replayed message lives only on the record, so a failed spawn must not
  // retire it.
  it('keeps the record for Resume when the replay\'s spawn is rejected', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn({ resumed: true, prompt: OWED, owedPromptReplayed: true }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockRejectedValue(new Error('pty host gone'));

    await runRecovery(sessionManager);

    expect(retireRecordMock).not.toHaveBeenCalled();
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1' }));
  });

  // So does the conversation. Retired, the record was gathered by no later
  // launch, and the auto-spawn pass started a fresh agent over it.
  it('keeps the record for Resume when a resume that owed no message is rejected', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn({ resumed: true }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockRejectedValue(new Error('pty host gone'));

    await runRecovery(sessionManager);

    expect(retireRecordMock).not.toHaveBeenCalled();
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1' }));
  });

  it('retires the record when a fresh start is rejected, which has no conversation to keep (the control)', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn({ startOver: 'never-started' }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockRejectedValue(new Error('pty host gone'));

    await runRecovery(sessionManager);

    expect(retireRecordMock).toHaveBeenCalledWith(expect.anything(), 'record-1');
    expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalled();
  });

  // A move, a reset or a close took the task over: that path finds the id on the retired row.
  it('retires the record when a resume\'s spawn is cancelled', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn({ resumed: true }));
    const sessionManager = makeSessionManager();
    sessionManager.spawn.mockRejectedValue(new DOMException('cancelled', 'AbortError'));

    await runRecovery(sessionManager);

    expect(retireRecordMock).toHaveBeenCalledWith(expect.anything(), 'record-1');
    expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalled();
  });

  // The cwd probe stands in for anything in the preparation that throws after
  // the record was read. Read later, the record looked like one with no
  // conversation and was retired.
  it('keeps a record that names a conversation when its preparation throws', async () => {
    vi.mocked(fs.existsSync).mockImplementationOnce(() => { throw new Error('EIO'); });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sessionManager = makeSessionManager();

    await runRecovery(sessionManager);

    expect(prepareAgentSpawnMock).not.toHaveBeenCalled();
    expect(retireRecordMock).not.toHaveBeenCalled();
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1' }));
  });

  // Settling the held messages the prompt carries touches the database, and a
  // throw there must not leave a running agent its task does not point at.
  it('tells the caller only after the task names the new session', async () => {
    prepareAgentSpawnMock.mockResolvedValue(preparedSpawn({ resumed: true, prompt: OWED, owedPromptReplayed: true }));
    let taskUpdatesSeenByCallback: unknown[][] = [];
    const onOwedPromptReplayed = vi.fn(() => {
      taskUpdatesSeenByCallback = [...taskRepoUpdateMock.mock.calls];
    });

    await runRecovery(makeSessionManager(), { onOwedPromptReplayed });

    expect(onOwedPromptReplayed).toHaveBeenCalledTimes(1);
    expect(taskUpdatesSeenByCallback).toContainEqual([{ id: 'task-1', session_id: 'prepared-session' }]);
  });
});
