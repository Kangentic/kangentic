/**
 * Unit coverage for where TASK_SWITCH_BRANCH records a task's new base branch
 * (src/main/ipc/handlers/task-branch.ts).
 *
 * Both switch paths (A: the task already has a worktree, B: the switch enables
 * one) write `kangentic.baseBranch` through `writeWorktreeBaseBranch`, which runs
 * `git config --worktree` so the value lands in THAT worktree's own config. They
 * used to call `addConfig`, which writes the repo's SHARED config from a linked
 * worktree, so switching one task's base silently changed every other task's.
 *
 * Both write sites sit inside try/catch, so "the handler resolved" proves
 * nothing: a regression to `addConfig` (absent from the worktree git double's
 * `raw`) is swallowed. The assertions therefore read the exact git command the
 * worktree's git received. The helper's own behavior against real git, including
 * which config file the value lands in and the shared fallback, is pinned by
 * write-worktree-base-branch.test.ts.
 *
 * Pattern mirrors task-update-from-base.test.ts: capture the function registered
 * with ipcMain.handle and invoke it directly. The real writeWorktreeBaseBranch
 * runs (worktree-manager is NOT mocked); only gitAt is replaced.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const capturedHandlers = new Map<string, (...args: unknown[]) => unknown>();

const {
  mockGetProjectRepos,
  mockResolveProjectContext,
  mockEnsureTaskWorktree,
  mockProjectGit,
  mockWorktreeGit,
  worktreeLocation,
} = vi.hoisted(() => ({
  mockGetProjectRepos: vi.fn(),
  mockResolveProjectContext: vi.fn(),
  mockEnsureTaskWorktree: vi.fn(),
  mockProjectGit: { status: vi.fn(), diff: vi.fn(), raw: vi.fn() },
  // `addConfig` is what the handler used to call. It exists here, as a spy, so a
  // regression shows up as a failed assertion rather than as a swallowed TypeError.
  mockWorktreeGit: { raw: vi.fn(), addConfig: vi.fn() },
  // Filled in beforeAll with a real directory: Path A checks it exists on disk.
  worktreeLocation: { path: '' },
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      capturedHandlers.set(channel, handler);
    }),
  },
  app: { getPath: vi.fn(), getVersion: vi.fn(() => '0.0.0'), isPackaged: false, getLocale: vi.fn(() => 'en') },
}));

// Every git call (the worktree's config write, Path B's carried changes) runs
// through gitAt, so the two mocks answer there.
vi.mock('../../src/main/git/git-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-client')>()),
  gitAt: vi.fn((cwd: string) => (cwd === worktreeLocation.path ? mockWorktreeGit : mockProjectGit)),
}));

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    getLatestForTask(): null { return null; }
    updateCwd(): void { /* no suspended record in these tests */ }
  },
}));

vi.mock('../../src/main/ipc/helpers', () => ({
  getProjectRepos: (...args: unknown[]) => mockGetProjectRepos(...args),
  ensureTaskWorktree: (...args: unknown[]) => mockEnsureTaskWorktree(...args),
}));

vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  resolveProjectContext: (...args: unknown[]) => mockResolveProjectContext(...args),
}));

vi.mock('../../src/main/ipc/helpers/task-git', () => ({
  resolveEffectiveBaseBranch: vi.fn(),
  findLiveSessionInDirectory: vi.fn(),
}));

import { registerTaskBranchHandlers } from '../../src/main/ipc/handlers/task-branch';
import { IPC } from '../../src/shared/ipc-channels';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { TaskSwitchBranchInput } from '../../src/shared/types';

import { RefusalError } from '../../src/shared/error-reporting/refusal';
import { WORKTREE_REFUSALS } from '../../src/shared/git/worktree-refusals';
import { isExpectedFailure } from '../../src/main/analytics/handled-report';
import type { WorktreeSkipReason } from '../../src/shared/types';

interface MockTask {
  id: string;
  title: string;
  session_id: string | null;
  worktree_path: string | null;
  base_branch: string | null;
  branch_name: string | null;
  use_worktree?: number | null;
  worktree_skip_reason?: WorktreeSkipReason | null;
}

const PROJECT_PATH = '/project';
const WORKTREE_CONFIG_WRITE = ['config', '--worktree', 'kangentic.baseBranch', 'develop'];

let worktreeDirectory: string;

beforeAll(() => {
  worktreeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-switch-branch-'));
  worktreeLocation.path = worktreeDirectory;
});

afterAll(() => {
  fs.rmSync(worktreeDirectory, { recursive: true, force: true });
});

function makeTask(overrides: Partial<MockTask> = {}): MockTask {
  return {
    id: 'task-1',
    title: 'A task',
    session_id: null,
    worktree_path: null,
    base_branch: null,
    branch_name: null,
    ...overrides,
  };
}

const emitBoardChanged = vi.fn();

function makeContext(): IpcContext {
  return {
    currentProjectId: 'ambient-project',
    currentProjectPath: PROJECT_PATH,
    sessionManager: { listSessions: () => [] },
    boardEvents: { emitBoardChanged },
  } as unknown as IpcContext;
}

async function switchBranch(input: TaskSwitchBranchInput): Promise<unknown> {
  capturedHandlers.clear();
  registerTaskBranchHandlers(makeContext());
  const handler = capturedHandlers.get(IPC.TASK_SWITCH_BRANCH);
  expect(handler).toBeDefined();
  return handler!(null, input, 'explicit-project');
}

describe('TASK_SWITCH_BRANCH records the base in the worktree\'s own git config', () => {
  let currentTask: MockTask;

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveProjectContext.mockImplementation((_context: IpcContext, projectId?: string | null) => ({
      projectId: projectId ?? 'ambient-project',
      projectPath: PROJECT_PATH,
    }));
    mockWorktreeGit.raw.mockResolvedValue('');
    // Nothing to carry: the project checkout is clean.
    mockProjectGit.status.mockResolvedValue({ files: [], not_added: [] });
  });

  it('Path A (the task already has a worktree) writes `config --worktree` through the worktree\'s git', async () => {
    currentTask = makeTask({ worktree_path: worktreeDirectory });
    mockGetProjectRepos.mockReturnValue({ tasks: { getById: vi.fn(() => currentTask), update: vi.fn(), setWorktreeSkipReason: vi.fn() } });

    await switchBranch({ taskId: 'task-1', newBaseBranch: 'develop' });

    expect(mockWorktreeGit.raw).toHaveBeenCalledWith(WORKTREE_CONFIG_WRITE);
    expect(mockWorktreeGit.addConfig).not.toHaveBeenCalled();
    // And never through the project checkout's git, whose config is the shared one.
    expect(mockProjectGit.raw).not.toHaveBeenCalled();
  });

  it('Path B (the switch enables a worktree) writes `config --worktree` through the new worktree\'s git', async () => {
    currentTask = makeTask();
    mockGetProjectRepos.mockReturnValue({ tasks: { getById: vi.fn(() => currentTask), update: vi.fn(), setWorktreeSkipReason: vi.fn() } });
    // ensureTaskWorktree is what stamps the created worktree's path on the task row.
    mockEnsureTaskWorktree.mockImplementation(async () => {
      currentTask.worktree_path = worktreeDirectory;
    });

    await switchBranch({ taskId: 'task-1', newBaseBranch: 'develop', enableWorktree: true });

    expect(mockEnsureTaskWorktree).toHaveBeenCalledTimes(1);
    expect(mockWorktreeGit.raw).toHaveBeenCalledWith(WORKTREE_CONFIG_WRITE);
    expect(mockWorktreeGit.addConfig).not.toHaveBeenCalled();
    expect(mockProjectGit.raw).not.toHaveBeenCalled();
  });
});

describe('TASK_SWITCH_BRANCH announces the write on the board-changed bus', () => {
  // The base branch lives on the task row, and a paired phone re-reads the board
  // when the bus fires, so the row must already hold the new base at emit time.
  // Recorded inside the mock and asserted outside it, because the announce
  // swallows a listener's throw.
  let storedRow: MockTask;
  let baseBranchAtEmit: string | null | undefined;

  function useStoredRow(row: MockTask): void {
    storedRow = row;
    mockGetProjectRepos.mockReturnValue({
      tasks: {
        getById: vi.fn(() => storedRow),
        update: vi.fn((patch: Partial<MockTask>) => {
          Object.assign(storedRow, patch);
        }),
        setWorktreeSkipReason: vi.fn((_taskId: string, reason: WorktreeSkipReason | null) => {
          storedRow.worktree_skip_reason = reason;
        }),
      },
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    baseBranchAtEmit = undefined;
    mockResolveProjectContext.mockImplementation((_context: IpcContext, projectId?: string | null) => ({
      projectId: projectId ?? 'ambient-project',
      projectPath: PROJECT_PATH,
    }));
    mockWorktreeGit.raw.mockResolvedValue('');
    mockProjectGit.status.mockResolvedValue({ files: [], not_added: [] });
    emitBoardChanged.mockImplementation(() => {
      baseBranchAtEmit = storedRow.base_branch;
    });
  });

  it('Path A (a worktree exists) emits task-updated once for the stamped project, after the write', async () => {
    useStoredRow(makeTask({ worktree_path: worktreeDirectory }));

    await switchBranch({ taskId: 'task-1', newBaseBranch: 'develop' });

    // The stamped project is 'explicit-project', never the ambient one.
    expect(emitBoardChanged.mock.calls).toEqual([
      [{ projectId: 'explicit-project', change: 'task-updated', ids: ['task-1'] }],
    ]);
    expect(baseBranchAtEmit).toBe('develop');
  });

  it('Path B (the switch enables a worktree) emits task-updated once for the stamped project', async () => {
    useStoredRow(makeTask());
    mockEnsureTaskWorktree.mockImplementation(async () => {
      storedRow.worktree_path = worktreeDirectory;
    });

    await switchBranch({ taskId: 'task-1', newBaseBranch: 'develop', enableWorktree: true });

    expect(emitBoardChanged.mock.calls).toEqual([
      [{ projectId: 'explicit-project', change: 'task-updated', ids: ['task-1'] }],
    ]);
    expect(baseBranchAtEmit).toBe('develop');
  });

  it('Path C (no worktree, none requested) emits task-updated once for the stamped project', async () => {
    useStoredRow(makeTask());

    await switchBranch({ taskId: 'task-1', newBaseBranch: 'develop' });

    expect(emitBoardChanged.mock.calls).toEqual([
      [{ projectId: 'explicit-project', change: 'task-updated', ids: ['task-1'] }],
    ]);
    expect(baseBranchAtEmit).toBe('develop');
  });

  it('Path B still emits once when the worktree create fails after the base was written', async () => {
    useStoredRow(makeTask());
    mockEnsureTaskWorktree.mockRejectedValue(new Error('git worktree add failed'));

    await expect(switchBranch({ taskId: 'task-1', newBaseBranch: 'develop', enableWorktree: true }))
      .rejects.toThrow('git worktree add failed');

    expect(emitBoardChanged.mock.calls).toEqual([
      [{ projectId: 'explicit-project', change: 'task-updated', ids: ['task-1'] }],
    ]);
    expect(baseBranchAtEmit).toBe('develop');
  });

  it('a switch refused before any write (unknown task) emits nothing', async () => {
    mockGetProjectRepos.mockReturnValue({ tasks: { getById: vi.fn(() => undefined), update: vi.fn(), setWorktreeSkipReason: vi.fn() } });

    await expect(switchBranch({ taskId: 'task-missing', newBaseBranch: 'develop' })).rejects.toThrow(/not found/);

    expect(emitBoardChanged).not.toHaveBeenCalled();
  });
});

describe('TASK_SWITCH_BRANCH Path B when no worktree can be made (Sentry DESKTOP-70)', () => {
  // The row is a copy the mock repo reads and writes, so the test sees what the
  // handler left in the database after it settled.
  let storedRow: MockTask;

  /** A task past To Do pinned to the project folder, with a reason left from an earlier start. */
  function seedRow(): void {
    storedRow = makeTask({ base_branch: 'main', use_worktree: null, worktree_skip_reason: 'disabled' });
    mockGetProjectRepos.mockReturnValue({
      tasks: {
        // A fresh object per read, as the real repository returns.
        getById: vi.fn(() => ({ ...storedRow })),
        update: vi.fn((patch: Partial<MockTask>) => {
          const { id: _ignoredId, ...fields } = patch;
          Object.assign(storedRow, fields);
        }),
        setWorktreeSkipReason: vi.fn((_taskId: string, reason: WorktreeSkipReason | null) => {
          storedRow.worktree_skip_reason = reason;
        }),
      },
    });
  }

  async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error('expected the switch to reject');
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveProjectContext.mockImplementation((_context: IpcContext, projectId?: string | null) => ({
      projectId: projectId ?? 'ambient-project',
      projectPath: PROJECT_PATH,
    }));
    seedRow();
  });

  it('refuses with the reason ensureTaskWorktree recorded, sends no report, and puts the task back', async () => {
    // What recordWorktreeSkip does: the reason goes on the row and on the task it was handed.
    mockEnsureTaskWorktree.mockImplementation(async (_context: IpcContext, task: MockTask, tasks: { setWorktreeSkipReason: (id: string, reason: WorktreeSkipReason) => void }) => {
      tasks.setWorktreeSkipReason(task.id, 'not-a-repo');
      task.worktree_skip_reason = 'not-a-repo';
      return null;
    });

    const error = await rejectionOf(switchBranch({ taskId: 'task-1', newBaseBranch: 'develop', enableWorktree: true }));

    expect(error).toBeInstanceOf(RefusalError);
    expect((error as Error).message).toBe(WORKTREE_REFUSALS['not-a-repo']);
    // The IPC wrap skips what isExpectedFailure accepts, so nothing reaches Sentry.
    expect(isExpectedFailure(error)).toBe(true);
    // The refusal put the task's worktree fields back.
    expect(storedRow.use_worktree).toBeNull();
    expect(storedRow.base_branch).toBe('main');
    expect(storedRow.worktree_skip_reason).toBe('disabled');
    // Announced once, after the restore, so a re-read sees the row as it was.
    expect(emitBoardChanged.mock.calls).toEqual([
      [{ projectId: 'explicit-project', change: 'task-updated', ids: ['task-1'] }],
    ]);
  });

  it('still throws a reported plain Error when no worktree came back and no reason was recorded', async () => {
    // ensureTaskWorktree's bare `return null`: the handler cleared the reason first, and nothing recorded one.
    mockEnsureTaskWorktree.mockResolvedValue(null);

    const error = await rejectionOf(switchBranch({ taskId: 'task-1', newBaseBranch: 'develop', enableWorktree: true }));

    expect(error).not.toBeInstanceOf(RefusalError);
    expect((error as Error).message).toBe('Failed to create worktree');
    expect(isExpectedFailure(error)).toBe(false);
    // The card still says why the task runs in the project folder.
    expect(storedRow.worktree_skip_reason).toBe('disabled');
  });

  it('treats a recorded worktree-missing as a defect: a plain Error, and the reason it recorded stays', async () => {
    mockEnsureTaskWorktree.mockImplementation(async (_context: IpcContext, task: MockTask, tasks: { setWorktreeSkipReason: (id: string, reason: WorktreeSkipReason) => void }) => {
      tasks.setWorktreeSkipReason(task.id, 'worktree-missing');
      task.worktree_skip_reason = 'worktree-missing';
      return null;
    });

    const error = await rejectionOf(switchBranch({ taskId: 'task-1', newBaseBranch: 'develop', enableWorktree: true }));

    expect(error).not.toBeInstanceOf(RefusalError);
    expect((error as Error).message).toBe('Failed to create worktree');
    expect(isExpectedFailure(error)).toBe(false);
    expect(storedRow.worktree_skip_reason).toBe('worktree-missing');
  });

  it('puts the earlier reason back when the worktree create throws', async () => {
    mockEnsureTaskWorktree.mockRejectedValue(new Error('git worktree add failed'));

    const error = await rejectionOf(switchBranch({ taskId: 'task-1', newBaseBranch: 'develop', enableWorktree: true }));

    expect((error as Error).message).toBe('git worktree add failed');
    expect(storedRow.worktree_skip_reason).toBe('disabled');
  });
});
