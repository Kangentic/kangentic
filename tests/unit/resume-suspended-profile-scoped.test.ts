/**
 * Board Profiles at startup RECOVERY (resumeSuspendedSessions), distinct from
 * auto-spawn-profile-scoped.test.ts which covers the same contract for FRESH
 * spawns (autoSpawnTasks). Both functions gained their own `laneForTask`
 * profile-fold, so both need their own regression lock - a fix to one does
 * not imply the other stayed correct, and historically (auto_command) a
 * profile-scoped behavior shipped correct on one spawn path and silently
 * missing on the other.
 *
 * Feature intent (see resume-suspended.ts step 4 comment):
 *   `auto_spawn` is resolved PER TASK via its folded lane, not per raw
 *   column, because auto_spawn is one of the ten profile-scoped strategy
 *   fields. A lane-keyed exclusion set built before any task is in hand
 *   (the pre-profile design) cannot see a profile that flips the flag.
 *
 * Also locks the preserved "lane missing means not excluded" semantics
 * (`resolvedLane &&` before the auto_spawn check): the pre-profile lane-keyed
 * exclusion set could only ever contain lanes that EXIST, so a task whose
 * column was deleted was never excluded from recovery. Folding a profile over
 * `laneMap.get(task.swimlane_id)` must preserve that - a missing base lane has
 * nothing to fold onto and must resolve to "undefined lane", not "excluded".
 *
 * Red-green: reverting resume-suspended.ts's `laneForTask` back to
 * `laneMap.get(task.swimlane_id)` (module-scope, ignoring profiles) makes the
 * two profile-scoped tests below fail.
 *
 * Harness mirrors session-recovery-isolation.test.ts (mock set + helpers) to
 * keep resume-suspended.ts's test patterns consistent; column-strategy.ts and
 * session-isolation.ts are left UNMOCKED so the real profile fold runs.
 */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import fs from 'node:fs';
import type { BoardProfile, SessionRecord, SwimlaneRole, Task } from '../../src/shared/types';

// ---------------------------------------------------------------------------
// Module-level mock fns shared across all Fake*Repository instances.
// Reconfigured per-test in beforeEach.
// ---------------------------------------------------------------------------

const sessionRepoGetResumable = vi.fn(() => [] as SessionRecord[]);
const sessionRepoGetOrphaned = vi.fn(() => [] as SessionRecord[]);
const sessionRepoGetInterruptedExited = vi.fn(() => [] as SessionRecord[]);
const sessionRepoMarkAllRunningAsOrphaned = vi.fn();
const sessionRepoMarkRunningAsOrphanedExcluding = vi.fn();
const sessionRepoInsertMock = vi.fn();
/**
 * The database's view of a record that changed after the gather, keyed by id:
 * the row as it reads now, or `undefined` for a row that is gone. A record not
 * in here reads back as it was gathered. Cleared by the describe that uses it.
 */
const recordsNow = new Map<string, SessionRecord | undefined>();

const taskRepoList = vi.fn(() => [] as Task[]);
const taskRepoUpdateMock = vi.fn();

// ---------------------------------------------------------------------------
// Hoisted mocks: must appear before any import that loads the module under test.
// ---------------------------------------------------------------------------

vi.mock('electron', () => ({
  app: { isPackaged: false },
}));

vi.mock('node:fs', () => ({
  default: { existsSync: vi.fn(() => true) },
  existsSync: vi.fn(() => true),
}));

// The missing-worktree demotion captures the surviving local branch's tip
// before dropping the name. Mocked so no real git runs against the mock path.
const readLocalBranchShaMock = vi.fn(async (): Promise<string | null> => null);
vi.mock('../../src/main/git/worktree-head', () => ({
  readLocalBranchSha: (...args: unknown[]) => readLocalBranchShaMock(...(args as [])),
}));

vi.mock('../../src/main/db/database', () => ({
  getProjectDb: vi.fn(() => ({}) as never),
}));

// Whether a missing worktree can be made again asks whether this is a plain repo.
vi.mock('../../src/main/git/git-checks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-checks')>()),
  isGitRepo: () => true,
  isInsideWorktree: () => false,
}));

vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: vi.fn(() => false),
}));

const markRecordSuspendedMock = vi.fn(() => true);
const retireRecordMock = vi.fn(() => true);
vi.mock('../../src/main/transition-engine/session-lifecycle', () => ({
  markRecordSuspended: (...args: unknown[]) => markRecordSuspendedMock(...args),
  retireRecord: (...args: unknown[]) => retireRecordMock(...args),
}));

vi.mock('../../src/main/db/repositories/session-repository', () => {
  class FakeSessionRepository {
    // No turn to carry across the restart (carried-owner-turn.ts).
    carryOpenTurn = () => null;
    getResumable = () => sessionRepoGetResumable();
    getOrphaned = () => sessionRepoGetOrphaned();
    getInterruptedExited = () => sessionRepoGetInterruptedExited();
    markAllRunningAsOrphaned = () => sessionRepoMarkAllRunningAsOrphaned();
    markRunningAsOrphanedExcluding = (...args: unknown[]) =>
      sessionRepoMarkRunningAsOrphanedExcluding(...args);
    getLatestForTaskByTypeAndIsolation = vi.fn(() => null);
    getLatestForTask = vi.fn(() => undefined);
    getHeldPausedTaskIds = vi.fn(() => new Set<string>());
    insert = (...args: unknown[]) => sessionRepoInsertMock(...args);
    updateAppliedSettings = vi.fn();
    // The resume pass confirms under the task lock that its record still exists
    // and has the status it was gathered in. Answers with the stored record, as
    // a copy the way a database read does: never the gathered object itself, or
    // a change to the row would show on both sides of that comparison.
    findByAnyId = (id: string): SessionRecord | undefined => {
      if (recordsNow.has(id)) return recordsNow.get(id);
      const stored = [
        ...sessionRepoGetResumable(),
        ...sessionRepoGetOrphaned(),
        ...sessionRepoGetInterruptedExited(),
      ].find((record) => record.id === id);
      return stored ? { ...stored } : undefined;
    };
  }
  return { SessionRepository: FakeSessionRepository };
});

const taskRepoSetWorktreeSkipReasonMock = vi.fn();
vi.mock('../../src/main/db/repositories/task-repository', () => {
  class FakeTaskRepository {
    list = () => taskRepoList();
    update = (...args: unknown[]) => taskRepoUpdateMock(...args);
    // The spawn pass re-reads its task under the task lock.
    getById = vi.fn((id: string) => taskRepoList().find((task: Task) => task.id === id));
    setWorktreeSkipReason = (...args: unknown[]) => taskRepoSetWorktreeSkipReasonMock(...args);
    listCappedColumnTasks = () => [];
  }
  return { TaskRepository: FakeTaskRepository };
});

const swimlaneListMock = vi.fn(() => [] as unknown[]);
vi.mock('../../src/main/db/repositories/swimlane-repository', () => {
  class FakeSwimlaneRepository {
    listAll = () => swimlaneListMock();
  }
  return { SwimlaneRepository: FakeSwimlaneRepository };
});

vi.mock('../../src/main/transition-engine/session-startup/prepare-spawn', () => ({
  prepareAgentSpawn: vi.fn(),
}));

vi.mock('../../src/main/transition-engine/spawn-intent', () => ({
  isResumeEligible: vi.fn(() => false),
}));

// ---------------------------------------------------------------------------
// Import module under test AFTER all mocks are registered.
// ---------------------------------------------------------------------------

import { resumeSuspendedSessions } from '../../src/main/transition-engine/session-startup/resume-suspended';
import { prepareAgentSpawn } from '../../src/main/transition-engine/session-startup/prepare-spawn';
import {
  ActivityIntervalStore,
  resetIntervalSweepForTests,
} from '../../src/main/activity-engine/activity-interval-store';

// ---------------------------------------------------------------------------
// Test data helpers
// ---------------------------------------------------------------------------

const TASK_ID = 'task-001';
const QUIET_LANE = 'lane-quiet';
const LOUD_LANE = 'lane-loud';

/** A full LaneStrategyFields-shaped lane, matching auto-spawn-profile-scoped.test.ts's helper. */
function lane(id: string, autoSpawn: boolean, role: SwimlaneRole | null = null) {
  return {
    id,
    name: id,
    // A CUSTOM column by default. Load-bearing for the placeholder branch,
    // which keys off the role rather than auto_spawn so it can skip To Do
    // and Done. A caller after the never-auto-spawn-role tests passes a real
    // role explicitly.
    role,
    auto_spawn: autoSpawn,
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

function makeRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 'record-1',
    task_id: TASK_ID,
    session_type: 'claude_agent',
    isolated_swimlane_id: null,
    agent_session_id: null,
    command: 'claude --session-id new-agent-uuid',
    cwd: '/project/cwd',
    permission_mode: 'default',
    prompt: null,
    status: 'suspended',
    exit_code: null,
    started_at: '2026-01-01T10:00:00.000Z',
    suspended_at: '2026-01-01T11:00:00.000Z',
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
    id: TASK_ID,
    display_id: 1,
    title: 'Test task',
    description: '',
    swimlane_id: LOUD_LANE,
    position: 0,
    agent: null,
    agent_override: null,
    model_override: null,
    effort_override: null,
    permission_mode: null,
    auto_command: null,
    profile_id: null,
    session_id: null,
    worktree_path: null,
    branch_name: null,
    pr_number: null,
    pr_url: null,
    pr_state: null,
    head_sha: null,
    external_id: null,
    external_source: null,
    external_url: null,
    base_branch: null,
    use_worktree: null,
    labels: [],
    priority: 0,
    attachment_count: 0,
    detail_view_state: null,
    archived_at: null,
    created_at: '2026-01-01T10:00:00.000Z',
    updated_at: '2026-01-01T10:00:00.000Z',
    ...overrides,
  };
}

function makeSessionManager() {
  return {
    listSessions: vi.fn(() => []),
    registerSuspendedPlaceholder: vi.fn(),
    spawn: vi.fn(async () => ({ id: 'new-pty-session-1' })),
    getShell: vi.fn(async () => '/bin/sh'),
    hasSessionForTask: vi.fn(() => false),
    findLiveSessionByTaskId: vi.fn(() => undefined),
  };
}

let worktreesEnabled = true;

function makeConfigManager(autoResumeSessionsOnRestart = true) {
  return {
    load: vi.fn(() => ({ agent: { autoResumeSessionsOnRestart } })),
    getEffectiveConfig: vi.fn(() => ({ agent: { execution: {} }, git: { worktreesEnabled } })),
  };
}

/** Returns the session manager it constructed, so a caller can assert on its calls. */
async function runResume(boardProfiles?: BoardProfile[]) {
  const sessionManager = makeSessionManager();
  await resumeSuspendedSessions(
    'proj-1',
    '/project',
    sessionManager as never,
    makeConfigManager(true) as never,
    'claude',
    null,
    null,
    null,
    boardProfiles,
  );
  return sessionManager;
}

describe('resumeSuspendedSessions: auto_spawn is resolved per task, not per lane', () => {
  beforeEach(() => {
    markRecordSuspendedMock.mockClear();
    markRecordSuspendedMock.mockReturnValue(true);
    retireRecordMock.mockClear();
    sessionRepoGetResumable.mockClear();
    sessionRepoGetResumable.mockReturnValue([]);
    sessionRepoGetOrphaned.mockClear();
    sessionRepoGetOrphaned.mockReturnValue([]);
    sessionRepoGetInterruptedExited.mockClear();
    sessionRepoGetInterruptedExited.mockReturnValue([]);
    sessionRepoMarkAllRunningAsOrphaned.mockClear();
    sessionRepoMarkRunningAsOrphanedExcluding.mockClear();
    taskRepoList.mockClear();
    taskRepoList.mockReturnValue([]);
    taskRepoUpdateMock.mockClear();
    vi.mocked(prepareAgentSpawn).mockClear();
    vi.mocked(prepareAgentSpawn).mockResolvedValue({ ok: false, reason: 'unknown-agent' });
    swimlaneListMock.mockReturnValue([lane(LOUD_LANE, true)]);
  });

  it('recovers a profiled task whose column has auto_spawn OFF but the profile turns it ON', async () => {
    swimlaneListMock.mockReturnValue([lane(QUIET_LANE, false)]);
    sessionRepoGetResumable.mockReturnValue([makeRecord({ isolated_swimlane_id: null })]);
    taskRepoList.mockReturnValue([makeTask({ swimlane_id: QUIET_LANE, profile_id: 'p1' })]);

    await runResume([{ id: 'p1', name: 'Eager', columns: { [QUIET_LANE]: { autoSpawn: true } } }]);

    // Not skipped by the auto_spawn exclusion check: entered the preparation
    // pass and reached prepareAgentSpawn. (The mock then fails with
    // 'unknown-agent', which retires the record, since this file's mocks offer
    // no conversation to keep. That is not what this test is about.)
    expect(prepareAgentSpawn).toHaveBeenCalledTimes(1);
  });

  it('preserves (does not resume) an orphaned record whose column has auto_spawn ON but the profile turns it OFF', async () => {
    swimlaneListMock.mockReturnValue([lane(LOUD_LANE, true)]);
    const orphaned = makeRecord({ id: 'record-orphaned', isolated_swimlane_id: null, status: 'orphaned' });
    sessionRepoGetOrphaned.mockReturnValue([orphaned]);
    taskRepoList.mockReturnValue([makeTask({ swimlane_id: LOUD_LANE, profile_id: 'p1' })]);

    await runResume([{ id: 'p1', name: 'Manual', columns: { [LOUD_LANE]: { autoSpawn: false } } }]);

    // Excluded before the preparation pass: never reaches prepareAgentSpawn.
    expect(prepareAgentSpawn).not.toHaveBeenCalled();
    // Orphaned + excluded-by-profile mirrors the pre-existing orphaned-lane
    // retire behavior (see resume-suspended.ts step 4's else-if branch).
    expect(retireRecordMock).toHaveBeenCalledWith(expect.anything(), 'record-orphaned');
  });

  it("leaves an unprofiled task's recovery on its column's own auto_spawn flag, in both directions", async () => {
    swimlaneListMock.mockReturnValue([lane(LOUD_LANE, true), lane(QUIET_LANE, false)]);
    const loudRecord = makeRecord({ id: 'record-loud', task_id: 'task-loud', isolated_swimlane_id: null });
    const quietRecord = makeRecord({ id: 'record-quiet', task_id: 'task-quiet', isolated_swimlane_id: null });
    sessionRepoGetResumable.mockReturnValue([loudRecord, quietRecord]);
    taskRepoList.mockReturnValue([
      makeTask({ id: 'task-loud', swimlane_id: LOUD_LANE, profile_id: null }),
      makeTask({ id: 'task-quiet', swimlane_id: QUIET_LANE, profile_id: null }),
    ]);

    await runResume([]);

    // Only the loud-lane task's record reaches preparation.
    expect(prepareAgentSpawn).toHaveBeenCalledTimes(1);
  });

  it("a task whose column has been deleted is NOT treated as excluded (missing lane means 'not excluded', preserved from the pre-profile design)", async () => {
    // 'lane-deleted' is not in the swimlane list at all - the base lane lookup
    // (laneMap.get) misses, and applyProfileToLane(undefined, ...) returns
    // null, so laneForTask falls back to `?? lane` (undefined). The
    // `resolvedLane &&` guard must treat that as "not excluded", exactly as
    // the pre-profile lane-keyed exclusion set (which could only ever contain
    // lanes that exist) did.
    swimlaneListMock.mockReturnValue([lane(LOUD_LANE, true)]);
    sessionRepoGetResumable.mockReturnValue([makeRecord({ isolated_swimlane_id: null })]);
    taskRepoList.mockReturnValue([makeTask({ swimlane_id: 'lane-deleted', profile_id: null })]);

    await runResume();

    // Not skipped by the auto_spawn exclusion check (same caveat re: the
    // mock's own 'unknown-agent' failure as the test above).
    expect(prepareAgentSpawn).toHaveBeenCalledTimes(1);
  });

  it('routes a suspended, auto_spawn=true todo-role record into the skip branch (never-auto-spawn invariant)', async () => {
    const TODO_LANE = 'lane-todo';
    swimlaneListMock.mockReturnValue([lane(TODO_LANE, true, 'todo')]);
    sessionRepoGetResumable.mockReturnValue([makeRecord({ isolated_swimlane_id: null, status: 'suspended' })]);
    taskRepoList.mockReturnValue([makeTask({ swimlane_id: TODO_LANE, profile_id: null })]);

    const sessionManager = await runResume();

    // Diverted before the preparation pass: never reaches prepareAgentSpawn.
    expect(prepareAgentSpawn).not.toHaveBeenCalled();
    // todo is also in RESUME_HIDDEN_ROLES, so the skip branch's own
    // placeholder registration is itself skipped: the card must open with no
    // session at all, not a Resume affordance the role explicitly hides.
    expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalled();
    expect(taskRepoUpdateMock).not.toHaveBeenCalled();
  });

  it('preserves an exited done-role record as suspended instead of resuming it (never-auto-spawn invariant)', async () => {
    const DONE_LANE = 'lane-done';
    swimlaneListMock.mockReturnValue([lane(DONE_LANE, true, 'done')]);
    sessionRepoGetInterruptedExited.mockReturnValue([
      makeRecord({ id: 'record-exited', isolated_swimlane_id: null, status: 'exited' }),
    ]);
    taskRepoList.mockReturnValue([makeTask({ swimlane_id: DONE_LANE, profile_id: null })]);

    const sessionManager = await runResume();

    // Diverted before the preparation pass: never reaches prepareAgentSpawn.
    expect(prepareAgentSpawn).not.toHaveBeenCalled();
    // The pre-existing OS-killed-exited carve-out still applies once diverted:
    // preserved as resumable ('suspended'), not silently retired.
    expect(markRecordSuspendedMock).toHaveBeenCalledWith(expect.anything(), 'record-exited', 'system');
    // done is also in RESUME_HIDDEN_ROLES (same as todo above), so the skip
    // branch's own placeholder registration must be skipped too: a Done card
    // must not grow a Resume affordance the role explicitly hides just
    // because a profile flipped auto_spawn on for it.
    expect(sessionManager.registerSuspendedPlaceholder).not.toHaveBeenCalled();
  });
});

/**
 * The preparation pass's CWD-missing branch (resume-suspended.ts, step 5): a
 * recoverable record's `cwd` (the worktree directory it was spawned in) is gone.
 * Where Resume can make that worktree again, the record stays resumable and the
 * task stays as it is, so the card reads not running and keeps its branch.
 *
 * The fallback is for a task nothing can recreate one for: the record is retired
 * rather than resumed. If the task's own `worktree_path` matches that same
 * missing directory, it too is cleared, and the reason is persisted via
 * `taskRepo.setWorktreeSkipReason(task.id, 'worktree-missing')` so the board
 * can say the task's next spawn will run in the shared project checkout, and
 * why.
 */
describe('resumeSuspendedSessions: stale worktree_path fallback (CWD-missing branch)', () => {
  const STALE_WORKTREE_PATH = '/project/worktrees/task-001';

  beforeEach(() => {
    markRecordSuspendedMock.mockClear();
    markRecordSuspendedMock.mockReturnValue(true);
    retireRecordMock.mockClear();
    sessionRepoGetResumable.mockClear();
    sessionRepoGetResumable.mockReturnValue([]);
    sessionRepoGetOrphaned.mockClear();
    sessionRepoGetOrphaned.mockReturnValue([]);
    sessionRepoGetInterruptedExited.mockClear();
    sessionRepoGetInterruptedExited.mockReturnValue([]);
    sessionRepoMarkAllRunningAsOrphaned.mockClear();
    sessionRepoMarkRunningAsOrphanedExcluding.mockClear();
    taskRepoList.mockClear();
    taskRepoList.mockReturnValue([]);
    taskRepoUpdateMock.mockClear();
    taskRepoSetWorktreeSkipReasonMock.mockClear();
    vi.mocked(prepareAgentSpawn).mockClear();
    vi.mocked(prepareAgentSpawn).mockResolvedValue({ ok: false, reason: 'unknown-agent' });
    swimlaneListMock.mockReturnValue([lane(LOUD_LANE, true)]);
    // Worktrees off: nothing can recreate this one, so the fallback applies.
    worktreesEnabled = false;
  });

  afterEach(() => {
    // Restore the file-level default so tests declared earlier in the file
    // (and any `--repeat-each` rerun) see every path as existing again.
    vi.mocked(fs.existsSync).mockReturnValue(true);
    worktreesEnabled = true;
  });

  it('keeps a task whose worktree can be made again: its record stays resumable and its branch stays on the row', async () => {
    worktreesEnabled = true;
    sessionRepoGetResumable.mockReturnValue([
      makeRecord({ isolated_swimlane_id: null, cwd: STALE_WORKTREE_PATH }),
    ]);
    taskRepoList.mockReturnValue([
      makeTask({ swimlane_id: LOUD_LANE, profile_id: null, worktree_path: STALE_WORKTREE_PATH, branch_name: 'stale-branch' }),
    ]);
    vi.mocked(fs.existsSync).mockReturnValue(false);

    const sessionManager = await runResume();

    expect(taskRepoSetWorktreeSkipReasonMock).not.toHaveBeenCalled();
    expect(taskRepoUpdateMock).not.toHaveBeenCalled();
    expect(retireRecordMock).not.toHaveBeenCalled();
    expect(prepareAgentSpawn).not.toHaveBeenCalled();
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith({
      taskId: TASK_ID,
      projectId: 'proj-1',
      cwd: STALE_WORKTREE_PATH,
      startBlockedReason: 'worktree-missing',
      suspendedBy: 'system',
    });
  });

  it('carries a recorded reason onto the placeholder, so a card still says why after a restart', async () => {
    worktreesEnabled = true;
    sessionRepoGetResumable.mockReturnValue([
      makeRecord({ isolated_swimlane_id: null, suspended_by: 'user', start_blocked_reason: 'never-started' }),
    ]);
    taskRepoList.mockReturnValue([makeTask({ swimlane_id: LOUD_LANE, profile_id: null })]);

    const sessionManager = await runResume();

    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({
      startBlockedReason: 'never-started',
    }));
  });

  it('carries a recorded reason onto the placeholder of a custom column that does not auto-spawn', async () => {
    swimlaneListMock.mockReturnValue([lane(QUIET_LANE, false)]);
    sessionRepoGetResumable.mockReturnValue([
      makeRecord({ isolated_swimlane_id: null, status: 'suspended', suspended_by: 'system', start_blocked_reason: 'spawn-failed' }),
    ]);
    taskRepoList.mockReturnValue([makeTask({ swimlane_id: QUIET_LANE, profile_id: null })]);

    const sessionManager = await runResume();

    expect(prepareAgentSpawn).not.toHaveBeenCalled();
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({
      startBlockedReason: 'spawn-failed',
    }));
  });

  it('carries a recorded reason onto the placeholder kept while auto-resume on restart is off', async () => {
    sessionRepoGetResumable.mockReturnValue([
      makeRecord({ isolated_swimlane_id: null, status: 'suspended', suspended_by: 'system', start_blocked_reason: 'folder-missing' }),
    ]);
    taskRepoList.mockReturnValue([makeTask({ swimlane_id: LOUD_LANE, profile_id: null })]);
    const sessionManager = makeSessionManager();

    await resumeSuspendedSessions(
      'proj-1',
      '/project',
      sessionManager as never,
      makeConfigManager(false) as never,
      'claude',
      null,
      null,
      null,
    );

    expect(prepareAgentSpawn).not.toHaveBeenCalled();
    expect(sessionManager.registerSuspendedPlaceholder).toHaveBeenCalledWith(expect.objectContaining({
      startBlockedReason: 'folder-missing',
    }));
  });

  it('detects a stale worktree_path with worktrees off, clears it, and records worktree-missing', async () => {
    sessionRepoGetResumable.mockReturnValue([
      makeRecord({ isolated_swimlane_id: null, cwd: STALE_WORKTREE_PATH }),
    ]);
    taskRepoList.mockReturnValue([
      makeTask({ swimlane_id: LOUD_LANE, profile_id: null, worktree_path: STALE_WORKTREE_PATH, branch_name: 'stale-branch' }),
    ]);
    // Both the record's cwd and the task's worktree_path point at the same
    // now-deleted directory.
    vi.mocked(fs.existsSync).mockReturnValue(false);

    await runResume();

    // `pushed_branch` is never in the patch: a remote fact and a PR anchor
    // that outlives the checkout (see pushed-branch-cleanup-parity).
    expect(taskRepoUpdateMock).toHaveBeenCalledWith({ id: TASK_ID, worktree_path: null, branch_name: null, resolved_base_branch: null });
    expect(taskRepoSetWorktreeSkipReasonMock).toHaveBeenCalledWith(TASK_ID, 'worktree-missing');
    // The record itself is still retired (unresumable cwd), regardless of
    // the task-level fallback.
    expect(retireRecordMock).toHaveBeenCalledWith(expect.anything(), 'record-1');
    expect(prepareAgentSpawn).not.toHaveBeenCalled();
  });

  it('captures the surviving local branch tip into head_sha before dropping the branch name', async () => {
    sessionRepoGetResumable.mockReturnValue([
      makeRecord({ isolated_swimlane_id: null, cwd: STALE_WORKTREE_PATH }),
    ]);
    taskRepoList.mockReturnValue([
      makeTask({ swimlane_id: LOUD_LANE, profile_id: null, worktree_path: STALE_WORKTREE_PATH, branch_name: 'stale-branch' }),
    ]);
    vi.mocked(fs.existsSync).mockReturnValue(false);
    readLocalBranchShaMock.mockResolvedValueOnce('abc123def456');

    await runResume();

    expect(readLocalBranchShaMock).toHaveBeenCalledWith(expect.any(String), 'stale-branch');
    expect(taskRepoUpdateMock).toHaveBeenCalledWith({
      id: TASK_ID, worktree_path: null, branch_name: null, resolved_base_branch: null, head_sha: 'abc123def456',
    });
  });

  it('leaves worktree_path and the skip reason untouched when only the record cwd is stale (task worktree_path already null)', async () => {
    sessionRepoGetResumable.mockReturnValue([
      makeRecord({ isolated_swimlane_id: null, cwd: STALE_WORKTREE_PATH }),
    ]);
    taskRepoList.mockReturnValue([
      makeTask({ swimlane_id: LOUD_LANE, profile_id: null, worktree_path: null, branch_name: null }),
    ]);
    vi.mocked(fs.existsSync).mockReturnValue(false);

    await runResume();

    expect(taskRepoUpdateMock).not.toHaveBeenCalled();
    expect(taskRepoSetWorktreeSkipReasonMock).not.toHaveBeenCalled();
    expect(retireRecordMock).toHaveBeenCalledWith(expect.anything(), 'record-1');
  });
});

/** What a successful `prepareAgentSpawn` hands the spawn pass. */
function preparedSpawn() {
  return {
    ok: true as const,
    data: {
      sessionRecordId: 'new-pty-session-1',
      command: 'claude --resume agent-session-1',
      cwd: '/project/cwd',
      extraEnv: null,
      statusOutputPath: '/project/status.json',
      eventsOutputPath: '/project/events.jsonl',
      adapter: { name: 'claude', sessionType: 'claude_agent' },
      agentSessionId: 'agent-session-1',
      agent: 'claude',
      permissionMode: 'default',
      appliedModel: null,
      appliedEffort: null,
    },
  };
}

/**
 * The spawn pass re-checks under the task lock, after the preparation awaited
 * the shell and the agent's detection. The gathered record has to still exist
 * AND still be in the status it was gathered in. A user's Resume retires a
 * suspended record (its status becomes 'exited'), so a Resume then a Pause in
 * that window leaves no live session and the lane unchanged: neither of those
 * checks sees it, and the status is the only sign the record is spent.
 *
 * Red-green: drop `&& recordNow.status === input.record.status` from
 * `recordUnchanged` in resume-suspended.ts and the retired-record test spawns
 * over it. Remove `!recordUnchanged` from the condition altogether and the
 * vanished-record test spawns too; the status clause rejects a missing row as a
 * side effect, so it has no clause of its own to revert. The first test is the
 * positive control: it keeps the check from being "refuse every record".
 */
describe('resumeSuspendedSessions: the locked re-check keeps the gathered record\'s status', () => {
  beforeEach(() => {
    markRecordSuspendedMock.mockClear();
    markRecordSuspendedMock.mockReturnValue(true);
    retireRecordMock.mockClear();
    sessionRepoGetResumable.mockClear();
    sessionRepoGetResumable.mockReturnValue([]);
    sessionRepoGetOrphaned.mockClear();
    sessionRepoGetOrphaned.mockReturnValue([]);
    sessionRepoGetInterruptedExited.mockClear();
    sessionRepoGetInterruptedExited.mockReturnValue([]);
    sessionRepoInsertMock.mockClear();
    recordsNow.clear();
    taskRepoList.mockClear();
    taskRepoList.mockReturnValue([]);
    taskRepoUpdateMock.mockClear();
    vi.mocked(prepareAgentSpawn).mockReset();
    vi.mocked(prepareAgentSpawn).mockResolvedValue(preparedSpawn() as never);
    swimlaneListMock.mockReturnValue([lane(LOUD_LANE, true)]);
  });

  afterEach(() => {
    recordsNow.clear();
  });

  /** A suspended record the pass gathers, for a task in an auto_spawn column. */
  function gatherSuspendedRecord(): SessionRecord {
    const record = makeRecord({ id: 'record-gathered', isolated_swimlane_id: null, status: 'suspended' });
    sessionRepoGetResumable.mockReturnValue([record]);
    taskRepoList.mockReturnValue([makeTask({ swimlane_id: LOUD_LANE, profile_id: null })]);
    return record;
  }

  it('resumes a gathered record that is still suspended when the lock is taken', async () => {
    gatherSuspendedRecord();

    const sessionManager = await runResume();

    expect(prepareAgentSpawn).toHaveBeenCalledTimes(1);
    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
    expect(retireRecordMock).toHaveBeenCalledWith(expect.anything(), 'record-gathered');
    expect(sessionRepoInsertMock).toHaveBeenCalledTimes(1);
    expect(taskRepoUpdateMock).toHaveBeenCalledWith({ id: TASK_ID, session_id: 'new-pty-session-1' });
  });

  it('does not resume a record a user\'s Resume retired while the agent was being prepared, and writes nothing', async () => {
    const record = gatherSuspendedRecord();
    // The Resume retired this record; a Pause then left no live session and the
    // task in the same column, so only the record's own status shows it.
    vi.mocked(prepareAgentSpawn).mockImplementationOnce(async () => {
      recordsNow.set(record.id, { ...record, status: 'exited' });
      return preparedSpawn() as never;
    });

    const sessionManager = await runResume();

    expect(prepareAgentSpawn).toHaveBeenCalledTimes(1);
    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(taskRepoUpdateMock).not.toHaveBeenCalled();
    expect(sessionRepoInsertMock).not.toHaveBeenCalled();
    expect(retireRecordMock).not.toHaveBeenCalled();
  });

  it('does not resume a record that was deleted while the agent was being prepared, and writes nothing', async () => {
    const record = gatherSuspendedRecord();
    vi.mocked(prepareAgentSpawn).mockImplementationOnce(async () => {
      recordsNow.set(record.id, undefined);
      return preparedSpawn() as never;
    });

    const sessionManager = await runResume();

    expect(prepareAgentSpawn).toHaveBeenCalledTimes(1);
    expect(sessionManager.spawn).not.toHaveBeenCalled();
    expect(taskRepoUpdateMock).not.toHaveBeenCalled();
    expect(sessionRepoInsertMock).not.toHaveBeenCalled();
    expect(retireRecordMock).not.toHaveBeenCalled();
  });
});

/**
 * What a recovery pass hands the spawn and the new record (task #952): the
 * resume is stamped `resumedBy: 'recovery'` (workflow recovery reads it to know
 * the old process's background commands died), and the recovered record starts
 * where the one it replaces did (`start_head_sha` copied across, so a recovered
 * isolated pass still diffs against the HEAD it began at).
 *
 * Red-green: drop `resumedBy: 'recovery'` from the `sessionManager.spawn` call,
 * or `start_head_sha: input.record.start_head_sha ?? null` from the insert, in
 * resume-suspended.ts, and the matching test below fails.
 */
describe('resumeSuspendedSessions: the spawn and the new record carry the recovery stamp', () => {
  beforeEach(() => {
    markRecordSuspendedMock.mockClear();
    markRecordSuspendedMock.mockReturnValue(true);
    retireRecordMock.mockClear();
    sessionRepoGetResumable.mockClear();
    sessionRepoGetResumable.mockReturnValue([]);
    sessionRepoGetOrphaned.mockClear();
    sessionRepoGetOrphaned.mockReturnValue([]);
    sessionRepoGetInterruptedExited.mockClear();
    sessionRepoGetInterruptedExited.mockReturnValue([]);
    sessionRepoInsertMock.mockClear();
    recordsNow.clear();
    taskRepoList.mockClear();
    taskRepoList.mockReturnValue([]);
    taskRepoUpdateMock.mockClear();
    vi.mocked(prepareAgentSpawn).mockReset();
    vi.mocked(prepareAgentSpawn).mockResolvedValue(preparedSpawn() as never);
    swimlaneListMock.mockReturnValue([lane(LOUD_LANE, true)]);
  });

  function gatherSuspendedRecord(overrides: Partial<SessionRecord> = {}): void {
    sessionRepoGetResumable.mockReturnValue([
      makeRecord({ id: 'record-gathered', isolated_swimlane_id: null, status: 'suspended', ...overrides }),
    ]);
    taskRepoList.mockReturnValue([makeTask({ swimlane_id: LOUD_LANE, profile_id: null })]);
  }

  it('spawns the recovered agent as resumed by recovery', async () => {
    gatherSuspendedRecord();

    const sessionManager = await runResume();

    expect(sessionManager.spawn).toHaveBeenCalledTimes(1);
    expect(sessionManager.spawn).toHaveBeenCalledWith(expect.objectContaining({ resumedBy: 'recovery' }));
  });

  it('copies the replaced record\'s start_head_sha onto the recovered record', async () => {
    gatherSuspendedRecord({ start_head_sha: 'abc123def456' });

    await runResume();

    expect(sessionRepoInsertMock).toHaveBeenCalledTimes(1);
    expect(sessionRepoInsertMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'new-pty-session-1', start_head_sha: 'abc123def456' }),
    );
  });

  it('records a null start_head_sha when the replaced record never had one', async () => {
    // A record from before the column existed reads back with no value at all.
    gatherSuspendedRecord();

    await runResume();

    expect(sessionRepoInsertMock).toHaveBeenCalledWith(expect.objectContaining({ start_head_sha: null }));
  });
});

/**
 * The activity intervals the last quit or crash left open are closed by the
 * first UNSCOPED recovery of a project in a launch (task #952), with the ids of
 * the sessions this launch already runs so their rows are left alone. A scoped
 * pass (`onlySessionIds`, the pty host's crash path) is mid-launch and sweeps
 * nothing: it must not even spend the project's once-per-launch sweep, or the
 * startup recovery that follows would find it already done.
 *
 * Runs the REAL `sweepIntervalsOncePerLaunch` and spies on the store's
 * `closeIntervalsLeftOpen`, so both the call site's wiring and its
 * once-per-project guard are exercised.
 *
 * Red-green: removing the `if (!onlySessionIds)` guard in resume-suspended.ts
 * makes the scoped test fail (the scoped pass sweeps); removing the call makes
 * all four fail.
 */
describe('resumeSuspendedSessions: sweeps the intervals a quit left open', () => {
  let closeIntervalsLeftOpen: MockInstance;

  beforeEach(() => {
    resetIntervalSweepForTests();
    closeIntervalsLeftOpen = vi.spyOn(ActivityIntervalStore.prototype, 'closeIntervalsLeftOpen').mockReturnValue(0);
    sessionRepoGetResumable.mockReset();
    sessionRepoGetResumable.mockReturnValue([]);
    sessionRepoGetOrphaned.mockReset();
    sessionRepoGetOrphaned.mockReturnValue([]);
    sessionRepoGetInterruptedExited.mockReset();
    sessionRepoGetInterruptedExited.mockReturnValue([]);
    taskRepoList.mockReturnValue([]);
    swimlaneListMock.mockReturnValue([lane(LOUD_LANE, true)]);
  });

  afterEach(() => {
    closeIntervalsLeftOpen.mockRestore();
    resetIntervalSweepForTests();
  });

  /** A session in the registry, as `listSessions` reports it. */
  function listed(id: string, status: 'running' | 'queued' | 'exited' | 'suspended') {
    return { id, taskId: `task-of-${id}`, status };
  }

  async function recover(projectId: string, registry: ReturnType<typeof listed>[], onlySessionIds?: ReadonlySet<string>) {
    const sessionManager = makeSessionManager();
    sessionManager.listSessions.mockReturnValue(registry as never);
    await resumeSuspendedSessions(
      projectId,
      '/project',
      sessionManager as never,
      makeConfigManager(true) as never,
      'claude',
      null,
      null,
      null,
      undefined,
      onlySessionIds ? { onlySessionIds } : {},
    );
  }

  it('closes the left-open intervals once, sparing the sessions this launch already runs', async () => {
    await recover('proj-sweep-live', [
      listed('running-session', 'running'),
      listed('queued-session', 'queued'),
      listed('exited-session', 'exited'),
      listed('suspended-session', 'suspended'),
    ]);

    expect(closeIntervalsLeftOpen).toHaveBeenCalledTimes(1);
    // Only the running and queued sessions are live: an exited or suspended one
    // has nothing in progress, so its open interval is exactly what to close.
    expect(closeIntervalsLeftOpen).toHaveBeenCalledWith(new Set(['running-session', 'queued-session']));
  });

  it('sweeps a project once per launch, however many recoveries it runs', async () => {
    await recover('proj-sweep-once', []);
    await recover('proj-sweep-once', []);

    expect(closeIntervalsLeftOpen).toHaveBeenCalledTimes(1);
  });

  it('sweeps each project on its own first recovery', async () => {
    await recover('proj-sweep-first', []);
    await recover('proj-sweep-second', []);

    expect(closeIntervalsLeftOpen).toHaveBeenCalledTimes(2);
  });

  it('sweeps nothing on a scoped recovery and leaves the project\'s sweep for its startup recovery', async () => {
    await recover('proj-sweep-scoped', [listed('running-session', 'running')], new Set(['lost-session']));

    expect(closeIntervalsLeftOpen).not.toHaveBeenCalled();

    // The startup recovery that follows is still the project's first unscoped
    // one, so it sweeps.
    await recover('proj-sweep-scoped', [listed('running-session', 'running')]);

    expect(closeIntervalsLeftOpen).toHaveBeenCalledTimes(1);
    expect(closeIntervalsLeftOpen).toHaveBeenCalledWith(new Set(['running-session']));
  });
});
