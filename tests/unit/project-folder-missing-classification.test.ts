/**
 * What counts as "the project folder is gone" (Sentry DESKTOP-4N and DESKTOP-6E).
 *
 * A start and a git read share one test of "gone" (`isFolderGoneError`), so the
 * two cannot disagree. Gone is ENOENT, ENOTDIR or a path that is no directory.
 * Any other stat failure (EACCES, EPERM) is the user's permissions and still
 * reports, so it must come back unchanged, never as a "folder is missing" refusal.
 *
 * Real code throughout: the error classes, the classifiers, the real
 * `refusalForUnusableFolder` against real folders and files under the temp
 * directory, and the real `ensureTaskWorktree` against a removed folder.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { Task } from '../../src/shared/types';

const hoisted = vi.hoisted(() => ({
  hostProjectPaths: new Set<string>(),
  reportHandledError: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/mock', isPackaged: false },
  ipcMain: { handle: () => undefined, on: () => undefined },
}));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError: hoisted.reportHandledError }));
vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: () => false }));
vi.mock('../../src/main/pop-out/window-broadcast', () => ({ broadcast: vi.fn() }));
vi.mock('../../src/main/retrieval/retrieval-client', () => ({ retrievalClient: { call: vi.fn(async () => new Map()) } }));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  resolveProjectContext: (_context: unknown, projectId: string) => ({ projectId, projectPath: '' }),
  getProjectRepos: () => ({ tasks: {} }),
}));
vi.mock('../../src/main/git/remote-git', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/git/remote-git')>();
  return {
    ...actual,
    remoteGitRunnerFor: (directory: string) => (hoisted.hostProjectPaths.has(directory) ? ({} as never) : actual.remoteGitRunnerFor(directory)),
  };
});
vi.mock('../../src/main/git/remote-worktree', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/git/remote-worktree')>();
  return {
    ...actual,
    remoteWorktreeBackendFor: (projectPath: string) => (hoisted.hostProjectPaths.has(projectPath) ? ({} as never) : actual.remoteWorktreeBackendFor(projectPath)),
  };
});

const { GitDirectoryMissingError } = await import('../../src/main/git/git-client');
const {
  PROJECT_FOLDER_MISSING_MESSAGE,
  ProjectFolderMissingError,
  isFolderGoneError,
  isProjectFolderMissing,
  projectFolderMissingOr,
} = await import('../../src/main/git/worktree-errors');
const { refusalForUnusableFolder, WORKTREE_FOLDER_MISSING_MESSAGE } = await import('../../src/main/ipc/handlers/git-diff');
const { ensureTaskWorktree } = await import('../../src/main/ipc/helpers/task-git');
const { RefusalError } = await import('../../src/shared/error-reporting/refusal');
const { DEFAULT_CONFIG } = await import('../../src/shared/types');

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: stat failed`), { code });
}

describe('isFolderGoneError and projectFolderMissingOr', () => {
  it.each(['ENOENT', 'ENOTDIR'])('treats a directory whose stat failed %s as gone', (code) => {
    const missing = new GitDirectoryMissingError({ cause: errno(code) });

    expect(isFolderGoneError(missing)).toBe(true);
    const converted = projectFolderMissingOr(missing);
    expect(converted).toBeInstanceOf(ProjectFolderMissingError);
    expect((converted as Error).cause).toBe(missing);
  });

  it.each(['EACCES', 'EPERM'])('does not treat %s as gone, and hands the same error back', (code) => {
    const missing = new GitDirectoryMissingError({ cause: errno(code) });

    expect(isFolderGoneError(missing)).toBe(false);
    expect(projectFolderMissingOr(missing)).toBe(missing);
  });

  it('treats a path that is no directory (no stat error) as gone', () => {
    const missing = new GitDirectoryMissingError();

    expect(isFolderGoneError(missing)).toBe(true);
    expect(projectFolderMissingOr(missing)).toBeInstanceOf(ProjectFolderMissingError);
  });

  it('never treats an error of another name as gone, whatever its cause says', () => {
    const impostor = new Error('stat failed', { cause: errno('ENOENT') });

    expect(isFolderGoneError(impostor)).toBe(false);
    expect(projectFolderMissingOr(impostor)).toBe(impostor);
    expect(isFolderGoneError('ENOENT')).toBe(false);
  });
});

describe('isProjectFolderMissing', () => {
  it('finds a ProjectFolderMissingError through two levels of wrapping', () => {
    const wrapped = new Error('outer', { cause: new Error('middle', { cause: new ProjectFolderMissingError() }) });

    expect(isProjectFolderMissing(wrapped)).toBe(true);
  });

  it('is false for a chain with none, and ends on a cause that points at itself', () => {
    const cyclic = new Error('loops');
    cyclic.cause = cyclic;

    expect(isProjectFolderMissing(cyclic)).toBe(false);
    expect(isProjectFolderMissing(new Error('plain'))).toBe(false);
  });
});

describe('refusalForUnusableFolder', () => {
  let workspace: string;

  beforeEach(() => {
    workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-folder-class-')));
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('hands back an EACCES error as it was, though the project folder exists and a worktree is named', async () => {
    const denied = new GitDirectoryMissingError({ cause: errno('EACCES') });

    const result = await refusalForUnusableFolder(denied, { projectPath: workspace, worktreePath: path.join(workspace, 'wt') });

    expect(result).toBe(denied);
  });

  it('hands back a gone error as it was when the project folder exists and no worktree is named', async () => {
    const missing = new GitDirectoryMissingError();

    expect(await refusalForUnusableFolder(missing, { projectPath: workspace })).toBe(missing);
  });

  it('names the worktree when the project folder exists and the worktree is the one missing', async () => {
    const missing = new GitDirectoryMissingError();

    const result = await refusalForUnusableFolder(missing, { projectPath: workspace, worktreePath: path.join(workspace, 'wt') });

    expect(result).toBeInstanceOf(RefusalError);
    expect((result as Error).message).toBe(WORKTREE_FOLDER_MISSING_MESSAGE);
  });

  it('names the project folder when the project path is a regular file', async () => {
    const filePath = path.join(workspace, 'acme-project');
    fs.writeFileSync(filePath, 'not a folder');

    const result = await refusalForUnusableFolder(new GitDirectoryMissingError(), { projectPath: filePath });

    expect(result).toBeInstanceOf(RefusalError);
    expect((result as Error).message).toBe(PROJECT_FOLDER_MISSING_MESSAGE);
  });
});

describe('ensureTaskWorktree with the project folder gone', () => {
  const task = { id: 'task-1', title: 'Fix Acme billing', agent: 'claude', agent_override: null } as unknown as Task;
  const taskRepository = {
    getById: () => task,
    update: vi.fn(),
    recordWorktree: vi.fn(),
    setWorktreeSkipReason: vi.fn(),
    recoverLegacyWorktreeFolder: () => null,
  };
  let goneProjectPath: string;

  function startContext(): IpcContext {
    return {
      currentProjectPath: null,
      configManager: { getEffectiveConfig: () => DEFAULT_CONFIG },
      boardConfigManager: { getDefaultBaseBranchForPath: () => undefined },
      projectRepo: { list: () => [] },
      mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } },
    } as unknown as IpcContext;
  }

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    goneProjectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-gone-class-'));
    fs.rmSync(goneProjectPath, { recursive: true, force: true });
  });

  afterEach(() => {
    hoisted.hostProjectPaths.delete(goneProjectPath);
    vi.restoreAllMocks();
  });

  it('refuses a local project with ProjectFolderMissingError', async () => {
    const failure = await ensureTaskWorktree(startContext(), { ...task } as Task, taskRepository as never, goneProjectPath)
      .then(() => null, (error: unknown) => error);

    expect(failure).toBeInstanceOf(ProjectFolderMissingError);
  });

  it('leaves the original error for a project on an SSH host, whose folder here is only a stand-in', async () => {
    hoisted.hostProjectPaths.add(goneProjectPath);

    const failure = await ensureTaskWorktree(startContext(), { ...task } as Task, taskRepository as never, goneProjectPath)
      .then(() => null, (error: unknown) => error);

    expect(failure).not.toBeInstanceOf(ProjectFolderMissingError);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).name).toBe('GitDirectoryMissingError');
  });
});
