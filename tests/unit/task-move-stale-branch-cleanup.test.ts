/**
 * `handleTaskMove`'s stale-resource cleanup must never delete work the task had
 * before the attempt.
 *
 * When worktree creation fails, task-move.ts clears what the attempt left, so
 * the next drag succeeds. Its branch step is `git branch -D`, which destroys
 * commits nobody pushed. Task #538 nearly lost commit 4261ff1e that way on a
 * custom branch, and a task leaving Done kept the same risk on a generated one:
 * its branch is on the row, its worktree is gone, and ANY failure deleted it.
 * So a branch the row named before the attempt always stays, and one under the
 * generated name goes only through `removeBranchIfNothingLost`, whose git half
 * runs on a real repository in worktree-recreate-after-folder-gone.test.ts.
 *
 * The worktree has the same rule: a folder the task already had is its work, not
 * a leftover.
 *
 * Mocks mirror abort-task-move.test.ts, with one change: WorktreeManager's
 * methods are HOISTED `vi.fn()`s rather than per-instance fields, because
 * task-move constructs `new WorktreeManager(...)` inside the catch block, so
 * per-instance spies are unreachable from the test.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Task, Swimlane } from '../../src/shared/types';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const {
  mockWithLock,
  mockRemoveWorktree,
  mockPruneWorktrees,
  mockRemoveBranch,
} = vi.hoisted(() => ({
  mockWithLock: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  mockRemoveWorktree: vi.fn(async () => true),
  mockPruneWorktrees: vi.fn(async () => {}),
  mockRemoveBranch: vi.fn(async () => true),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
}));

vi.mock('../../src/main/git/git-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-client')>()),
  gitAt: vi.fn(() => ({
    diffSummary: vi.fn(async () => ({ insertions: 0, deletions: 0, changed: 0 })),
  })),
}));

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {},
}));
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    getLatestForTask = vi.fn(() => null);
    updateGitStats = vi.fn();
  },
}));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class {},
}));
vi.mock('../../src/main/db/repositories/action-repository', () => ({
  ActionRepository: class {},
}));
vi.mock('../../src/main/db/repositories/attachment-repository', () => ({
  AttachmentRepository: class {},
}));

vi.mock('../../src/main/git/worktree-manager', () => ({
  GitQueuePriority: { USER: 0, BACKGROUND: 10 },
  WorktreeManager: class {
    withLock = mockWithLock;
    removeWorktree = mockRemoveWorktree;
    pruneWorktrees = mockPruneWorktrees;
    removeBranchIfNothingLost = mockRemoveBranch;
    static scheduleBackgroundPrune = vi.fn();
  },
}));

vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: vi.fn() }));

vi.mock('../../src/main/transition-engine/session-lifecycle', () => ({
  markRecordExited: vi.fn(),
  markRecordSuspended: vi.fn(),
}));

vi.mock('../../src/main/transition-engine/spawn-progress', () => ({
  emitSpawnProgress: vi.fn(),
  emitSpawnWaiting: vi.fn(),
  clearSpawnProgress: vi.fn(),
  createProgressCallback: vi.fn(() => vi.fn()),
  getInFlightSpawnProgress: vi.fn(() => ({})),
}));

vi.mock('../../src/main/transition-engine/agent-resolver', () => ({
  resolveTargetAgent: vi.fn(() => ({ agent: 'claude', isHandoff: false })),
}));

vi.mock('../../src/main/ipc/handlers/backlog', () => ({
  abortBacklogPromotion: vi.fn(),
}));

vi.mock('../../src/main/ipc/handlers/session-metrics', () => ({
  captureSessionMetrics: vi.fn(),
  refineTranscriptTokens: vi.fn(),
  refineTranscriptToolCounts: vi.fn(),
}));

vi.mock('../../src/main/agent/shared', () => ({
  interpolateTemplate: vi.fn((template: string) => template),
  resolveBridgeScript: vi.fn(() => '/mock/bridge.js'),
  execVersion: vi.fn(async () => '1.0.0'),
}));

vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: vi.fn(() => false),
  setShuttingDown: vi.fn(),
}));

const mockEnsureTaskWorktree = vi.fn(async () => null);
const mockEnsureTaskBranchCheckout = vi.fn(async () => {});
const mockSpawnAgent = vi.fn(async () => {});

vi.mock('../../src/main/ipc/helpers/index', () => ({
  getProjectRepos: (...args: unknown[]) => mockGetProjectRepos(...args),
  ensureTaskWorktree: (...args: unknown[]) => mockEnsureTaskWorktree(...args),
  ensureTaskBranchCheckout: (...args: unknown[]) => mockEnsureTaskBranchCheckout(...args),
  spawnAgent: (...args: unknown[]) => mockSpawnAgent(...args),
  createTransitionEngine: vi.fn(() => ({})),
  cleanupTaskResources: vi.fn(async () => {}),
  deleteTaskWorktree: vi.fn(async () => true),
  autoSpawnForTask: vi.fn(async () => {}),
}));
vi.mock('../../src/main/pr/pr-linking', () => ({
  autoLinkPRForTask: vi.fn(),
}));

const mockGetProjectRepos = vi.fn();

// ---------------------------------------------------------------------------
// Import under test
// ---------------------------------------------------------------------------

import { handleTaskMove } from '../../src/main/ipc/handlers/task-move';
import { legacyAutoBranchNameFor, taskWorktreePathFor } from '../../src/main/git/task-worktree-folder';
import { runWorktreeCreation } from '../../src/main/git/worktree-creation-registry';
import { WorktreeNotOursError } from '../../src/main/git/remote-worktree';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TASK_ID = 'task-branchguard-0001';
const SOURCE_LANE_ID = 'lane-todo';
const TARGET_LANE_ID = 'lane-doing';
const TASK_TITLE = 'Rework notifications';
/** The exact branch #538 carried, and the shape of any agent-supplied name. */
const CUSTOM_BRANCH = 'rework-notifications-desktop-push';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    display_id: 1,
    title: TASK_TITLE,
    description: '',
    swimlane_id: SOURCE_LANE_ID,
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
    created_at: '2025-01-01T00:00:00.000Z',
    updated_at: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeSwimlane(id: string, overrides: Partial<Swimlane> = {}): Swimlane {
  return {
    id,
    name: `Lane ${id}`,
    role: null,
    position: 0,
    color: '#888',
    icon: null,
    is_archived: false,
    is_ghost: false,
    permission_mode: null,
    auto_spawn: true,
    auto_command: null,
    plan_exit_target_id: null,
    agent_override: null,
    model_override: null,
    effort_override: null,
    handoff_context: false,
    created_at: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeContext(projectPath: string = '/mock/branchguard-project') {
  return {
    currentProjectId: 'proj-branchguard',
    currentProjectPath: projectPath,
    boardEvents: { emitBoardChanged: vi.fn() },
    mainWindow: {
      isDestroyed: vi.fn(() => false),
      webContents: { send: vi.fn() },
    },
    sessionManager: {
      drainQueue: vi.fn(),
      columnBlocks: vi.fn(() => false),
      holdColumnSlot: vi.fn(() => () => undefined),
      removeByTaskId: vi.fn(),
      killByTaskId: vi.fn(),
      listSessions: vi.fn(() => []),
      suspend: vi.fn(async () => {}),
      // Phase 1 reconciles task.session_id against the registry before the
      // Priority ladder; a live row for the pointed-at id keeps these
      // fixtures on the branches they exercise.
      getSession: vi.fn((id: string) => ({ id, status: 'running' })),
      findLiveSessionByTaskId: vi.fn(() => null),
    },
    configManager: {
      getEffectiveConfig: vi.fn(() => ({ git: { defaultBaseBranch: 'main' } })),
    },
    boardConfigManager: { getDefaultBaseBranch: vi.fn(() => null) },
    terminalSubmitScheduler: { cancel: vi.fn(), scheduleKeystrokes: vi.fn() },
    projectRepo: { getById: vi.fn(() => ({ id: 'proj-branchguard', default_agent: 'claude' })) },
  };
}

/**
 * Drive a move whose worktree creation fails, so the stale-resource cleanup
 * runs. The move rejects by design (`Worktree setup failed: ...`), which is what
 * the renderer turns into its toast.
 */
async function runFailingMove(
  task: Task,
  creationError: Error = new Error("fatal: 'branch' is already used by worktree at '/repo'"),
  projectPath?: string,
): Promise<void> {
  const sourceLane = makeSwimlane(SOURCE_LANE_ID, { role: 'todo' });
  const targetLane = makeSwimlane(TARGET_LANE_ID, { role: null, auto_spawn: true });

  mockGetProjectRepos.mockReturnValue({
    tasks: {
      getById: vi.fn(() => ({ ...task })),
      move: vi.fn(),
      update: vi.fn(),
      list: vi.fn(() => [{ ...task }]),
      archive: vi.fn(),
    },
    swimlanes: {
      getById: vi.fn((id: string) => {
        if (id === SOURCE_LANE_ID) return sourceLane;
        if (id === TARGET_LANE_ID) return targetLane;
        return null;
      }),
      listAll: vi.fn(() => [sourceLane, targetLane]),
    },
    actions: { getTransitionsFor: vi.fn(() => []) },
    attachments: { deleteByTaskId: vi.fn() },
  });

  mockEnsureTaskWorktree.mockRejectedValue(creationError);

  await expect(
    handleTaskMove(makeContext(projectPath) as never, {
      taskId: task.id,
      targetSwimlaneId: TARGET_LANE_ID,
      targetPosition: 0,
    }, 'renderer'),
  ).rejects.toThrow(/Worktree setup failed/);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockWithLock.mockImplementation(async (fn: () => Promise<unknown>) => fn());
  mockRemoveWorktree.mockResolvedValue(true);
  mockPruneWorktrees.mockResolvedValue(undefined);
  mockRemoveBranch.mockResolvedValue(true);
  mockEnsureTaskBranchCheckout.mockResolvedValue(undefined);
  mockSpawnAgent.mockResolvedValue(undefined);
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('handleTaskMove stale-resource cleanup: branch deletion', () => {
  it('does NOT delete a custom, agent-supplied branch when worktree creation fails', async () => {
    await runFailingMove(makeTask({ branch_name: CUSTOM_BRANCH }));

    // The data-loss guard. Pre-fix this was `git branch -D
    // rework-notifications-desktop-push` with the error swallowed, destroying
    // commit 4261ff1e on an unpushed branch.
    expect(mockRemoveBranch).not.toHaveBeenCalled();
    // The rest of the cleanup must still have run - the guard is scoped to the
    // branch deletion, not the whole block.
    expect(mockPruneWorktrees).toHaveBeenCalledTimes(1);
  });

  it('does NOT delete a generated branch the task already had, as when it leaves Done', async () => {
    await runFailingMove(makeTask({ branch_name: legacyAutoBranchNameFor(makeTask()) }));

    expect(mockRemoveBranch).not.toHaveBeenCalled();
    expect(mockPruneWorktrees).toHaveBeenCalledTimes(1);
  });

  it('still clears a branch under the generated name when the row named none', async () => {
    const task = makeTask({ branch_name: null });

    await runFailingMove(task);

    // The null case falls back to `legacyAutoBranchNameFor`, which is
    // auto-generated by construction, so it stays deletable.
    expect(mockRemoveBranch).toHaveBeenCalledWith(legacyAutoBranchNameFor(task));
  });

  it('cleans the stale worktree with the moderate profile, not the default thorough', async () => {
    // Creation just failed on this same path, so a second full-budget grind
    // re-proves what we already know while the user waits on a failure toast
    // and the git queue stays held. Measured in a preview: two thorough passes
    // put the toast ~62s out against ~34s with this profile.
    //
    // The removal loop is gated on the candidate existing on disk, and this
    // suite otherwise runs against the real fs with fixture paths, so the gate
    // is opened for this case only.
    const existsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    try {
      await runFailingMove(makeTask());

      expect(mockRemoveWorktree).toHaveBeenCalled();
      for (const call of mockRemoveWorktree.mock.calls) {
        expect(call[1]).toEqual({
          owner: { id: TASK_ID, branch: legacyAutoBranchNameFor(makeTask()) },
          removalProfile: 'moderate',
          caller: 'stale_cleanup',
        });
      }
    } finally {
      existsSpy.mockRestore();
    }
  });

  // An SSH host that does not answer in time fails the attempt while the task's worktree is whole there, and
  // the removal that followed reached the host again a moment later. Red-green: drop `hadWorktreeFolder`.
  it('leaves the worktree a task already had alone, with its uncommitted files, when the attempt fails', async () => {
    const existsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    try {
      await runFailingMove(
        makeTask({ worktree_path: '/mock/branchguard-project/.kangentic/worktrees/1', branch_name: legacyAutoBranchNameFor(makeTask()) }),
        new Error('The connection to the host dropped and its answer was lost.'),
      );
    } finally {
      existsSpy.mockRestore();
    }

    expect(mockRemoveWorktree).not.toHaveBeenCalled();
    expect(mockRemoveBranch).not.toHaveBeenCalled();
  });

  // On an SSH host another installation's task can hold the folder (#1194). The start is refused, nothing
  // was left behind, and the task's branch there may hold commits nobody pushed. Red-green: drop the
  // isWorktreeNotOurs guard and the branch is deleted.
  it.each([
    ['as thrown', new WorktreeNotOursError('Worktree folder 7 on the host belongs to another task.')],
    ['wrapped with its cause', new Error('Worktree setup failed', { cause: new WorktreeNotOursError('Worktree folder 7 on the host belongs to another task.') })],
  ])('cleans nothing, and keeps the auto-generated branch, when the start was refused because the folder is another task\'s (%s)', async (_label, refusal) => {
    const existsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    try {
      await runFailingMove(makeTask({ branch_name: legacyAutoBranchNameFor(makeTask()) }), refusal);
    } finally {
      existsSpy.mockRestore();
    }

    expect(mockRemoveWorktree).not.toHaveBeenCalled();
    expect(mockPruneWorktrees).not.toHaveBeenCalled();
    expect(mockRemoveBranch).not.toHaveBeenCalled();
  });
});

// Two installations can share a project folder, so the numeric folder a failed creation would probe
// can be another's. Real folders: the mocked manager's removal deletes what it is given.
describe('handleTaskMove stale-resource cleanup: a folder marked for another task', () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-branchguard-'));
    mockRemoveWorktree.mockImplementation(async (...args: unknown[]) => {
      fs.rmSync(String(args[0]), { recursive: true, force: true });
      return true;
    });
  });

  afterEach(() => {
    fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it.each([
    ['leaves a folder marked for another task', 'another-task', true],
    ['removes an unmarked folder', null, false],
  ])('%s at the task\'s number', async (_label, mark, folderStays) => {
    const folder = taskWorktreePathFor(makeTask(), projectPath);
    const adminFolder = path.join(projectPath, 'admin');
    fs.mkdirSync(folder, { recursive: true });
    fs.mkdirSync(adminFolder);
    fs.writeFileSync(path.join(folder, '.git'), `gitdir: ${adminFolder}\n`);
    fs.writeFileSync(path.join(folder, 'uncommitted.txt'), 'their work');
    if (mark !== null) fs.writeFileSync(path.join(adminFolder, 'kangentic-task'), `${mark}\n`);

    await runFailingMove(makeTask(), undefined, projectPath);

    // The cleanup reached the folders: its prune runs after them.
    expect(mockPruneWorktrees).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(folder, 'uncommitted.txt'))).toBe(folderStays);
  });
});

describe('handleTaskMove stale-resource cleanup racing a running setup script', () => {
  it('leaves the worktree and branch alone while a newer creation for the task holds the path', async () => {
    // The newer creation's setup script runs outside the git queue, so the
    // queue no longer makes this cleanup wait for it. Deleting here would pull
    // the directory out from under the script and delete the branch the newer
    // move just checked out. This failed creation's own hold ended before its
    // cleanup was queued, so any hold on a candidate path is a newer creation.
    const task = makeTask();
    const existsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    let finishNewerCreation: () => void = () => undefined;
    const newerCreation = runWorktreeCreation(
      taskWorktreePathFor(task, '/mock/branchguard-project'),
      undefined,
      () => new Promise<void>((resolve) => { finishNewerCreation = resolve; }),
    );
    try {
      await runFailingMove(task);

      expect(mockWithLock).toHaveBeenCalled();
      expect(mockRemoveWorktree).not.toHaveBeenCalled();
      expect(mockPruneWorktrees).not.toHaveBeenCalled();
      expect(mockRemoveBranch).not.toHaveBeenCalled();
    } finally {
      finishNewerCreation();
      await newerCreation;
      existsSpy.mockRestore();
    }
  });

  it('cleans up as before once no creation holds the path', async () => {
    const existsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    try {
      await runFailingMove(makeTask());

      expect(mockRemoveWorktree).toHaveBeenCalled();
      expect(mockRemoveBranch).toHaveBeenCalled();
    } finally {
      existsSpy.mockRestore();
    }
  });
});
