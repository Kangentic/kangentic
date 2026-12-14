/**
 * Sentry DESKTOP-6E: `git:taskChanges` and `git:diffFiles` met a folder that was
 * gone (a project moved or on a drive not connected, a worktree a full disk never
 * let be made). The read rejected with simple-git's sentence, the IPC wrap sent it
 * as a defect, and the Changes view showed that sentence beside Retry.
 *
 * Sentry DESKTOP-6V and DESKTOP-6W: the same reads on a folder that is there but
 * is not a git repository, which reported git's own refusal the same way.
 *
 * Each read here runs the real handler through the real IPC wrap, with the real
 * DiffService and task-changes resolver, against real folders this file removes.
 * Only the database, the index and the window are stood in for.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { Task } from '../../src/shared/types';

type Listener = (event: unknown, ...args: unknown[]) => unknown;

const hoisted = vi.hoisted(() => {
  const registered = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  return {
    registered,
    ipcMain: {
      handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => { registered.set(channel, listener); },
      on: () => undefined,
    },
    reportHandledError: vi.fn(),
    projectPath: { value: '' },
    resolveFailure: { value: null as Error | null },
    hostProjectPaths: new Set<string>(),
  };
});

vi.mock('electron', () => ({ ipcMain: hoisted.ipcMain }));
vi.mock('../../src/main/git/remote-git', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/git/remote-git')>();
  return {
    ...actual,
    remoteGitRunnerFor: (directory: string) => (hoisted.hostProjectPaths.has(directory) ? ({} as never) : actual.remoteGitRunnerFor(directory)),
  };
});
// The real resolver, except in the one test that sets `resolveFailure`. On a plain
// folder it answers an empty task, since every git step inside it swallows a failed
// ref lookup, so git's refusal can only reach the handler's wrap from a later step.
vi.mock('../../src/main/git/task-changes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/git/task-changes')>();
  return {
    ...actual,
    resolveTaskChanges: (...args: Parameters<typeof actual.resolveTaskChanges>) => {
      if (hoisted.resolveFailure.value) return Promise.reject(hoisted.resolveFailure.value);
      return actual.resolveTaskChanges(...args);
    },
  };
});
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError: hoisted.reportHandledError }));
vi.mock('../../src/main/pop-out/window-broadcast', () => ({ broadcast: vi.fn() }));
vi.mock('../../src/main/retrieval/retrieval-client', () => ({ retrievalClient: { call: vi.fn(async () => new Map()) } }));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  resolveProjectContext: (_context: unknown, projectId: string) => ({ projectId, projectPath: hoisted.projectPath.value }),
  getProjectRepos: () => ({
    tasks: {
      getById: () => ({ id: 'task-1', branch_name: 'fix-acme-billing', head_sha: null, base_branch: null, resolved_base_branch: null } as unknown as Task),
      getForkPointSha: () => null,
    },
  }),
}));

const { installIpcHandlerReporting, resetIpcHandlerReportingForTests } = await import('../../src/main/analytics/ipc-handler-report');
const {
  registerGitDiffHandlers,
  refusalForUnusableFolder,
  WORKTREE_FOLDER_MISSING_MESSAGE,
  PROJECT_NOT_A_REPOSITORY_MESSAGE,
  WORKTREE_NOT_A_REPOSITORY_MESSAGE,
} = await import('../../src/main/ipc/handlers/git-diff');
const { GitDirectoryMissingError } = await import('../../src/main/git/git-client');
const { GitCommandError } = await import('../../src/main/git/git-command-error');
const { PROJECT_FOLDER_MISSING_MESSAGE } = await import('../../src/main/git/worktree-errors');
const { RefusalError } = await import('../../src/shared/error-reporting/refusal');

let workspace: string;

const context = {
  configManager: {
    load: () => ({ knowledgeGraph: { indexingEnabled: false } }),
    getEffectiveConfig: () => ({ git: { defaultBaseBranch: 'main' } }),
  },
  diffWatcher: { subscribe: vi.fn() },
} as unknown as IpcContext;

beforeAll(() => {
  installIpcHandlerReporting(hoisted.ipcMain as never);
  registerGitDiffHandlers(context);
});

beforeEach(() => {
  hoisted.reportHandledError.mockReset();
  resetIpcHandlerReportingForTests();
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-gone-read-')));
});

afterEach(() => {
  // Retries: Windows can hold a handle a moment after a real git child exits.
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** A folder path under the workspace that does not exist. */
function gone(name: string): string {
  return path.join(workspace, name);
}

/** Invoke `channel` through the wrap and return what it rejected with. */
async function rejectionOf(channel: string, ...args: unknown[]): Promise<unknown> {
  const listener = hoisted.registered.get(channel) as Listener;
  return Promise.resolve(listener({}, ...args)).then(() => null, (error: unknown) => error);
}

describe('a git read whose folder is gone', () => {
  it('refuses git:taskChanges with the project sentence, and reports nothing', async () => {
    hoisted.projectPath.value = gone('acme-project');

    const rejection = await rejectionOf('git:taskChanges', { projectId: 'project-1', taskId: 'task-1' });

    expect(rejection).toBeInstanceOf(RefusalError);
    expect((rejection as Error).message).toBe(PROJECT_FOLDER_MISSING_MESSAGE);
    expect(hoisted.reportHandledError).not.toHaveBeenCalled();
  });

  it('refuses git:diffFiles for a worktree never made, naming the worktree, and reports nothing', async () => {
    const rejection = await rejectionOf('git:diffFiles', { projectPath: workspace, worktreePath: gone('1'), baseBranch: 'main' });

    expect(rejection).toBeInstanceOf(RefusalError);
    expect((rejection as Error).message).toBe(WORKTREE_FOLDER_MISSING_MESSAGE);
    expect(hoisted.reportHandledError).not.toHaveBeenCalled();
  });

  it('names the project folder when the worktree went with it', async () => {
    const projectPath = gone('acme-project');
    const rejection = await rejectionOf('git:diffFiles', { projectPath, worktreePath: path.join(projectPath, '.kangentic', 'worktrees', '1'), baseBranch: 'main' });

    expect((rejection as Error).message).toBe(PROJECT_FOLDER_MISSING_MESSAGE);
    expect(hoisted.reportHandledError).not.toHaveBeenCalled();
  });

  it.each(['git:fileContent', 'git:fileImage'])('refuses %s the same way', async (channel) => {
    const rejection = await rejectionOf(channel, { projectPath: gone('acme-project'), baseBranch: 'main', filePath: 'README.md', status: 'modified' });

    expect((rejection as Error).message).toBe(PROJECT_FOLDER_MISSING_MESSAGE);
    expect(hoisted.reportHandledError).not.toHaveBeenCalled();
  });

  it('leaves a host project\'s error as it was, since the folder here is only a stand-in', async () => {
    const projectPath = gone('acme-on-host');
    hoisted.hostProjectPaths.add(projectPath);
    const missing = new GitDirectoryMissingError();

    try {
      expect(await refusalForUnusableFolder(missing, { projectPath, worktreePath: path.join(projectPath, 'wt') })).toBe(missing);
    } finally {
      hoisted.hostProjectPaths.delete(projectPath);
    }
  });

  it('still reports any other failure of the same read', async () => {
    const rejection = await rejectionOf('git:diffFiles', { projectPath: workspace, baseBranch: 'main', commitOid: 'not a hash' });

    expect(rejection).not.toBeInstanceOf(RefusalError);
    expect(hoisted.reportHandledError).toHaveBeenCalledTimes(1);
    expect(hoisted.reportHandledError.mock.calls[0][1]).toMatchObject({ source: 'ipc_handler', channel: 'git:diffFiles' });
  });
});

/**
 * Sentry DESKTOP-6V and DESKTOP-6W: one Changes panel load on a folder that is
 * there but is not a git repository, reported twice. Outside a repository `git
 * diff` prints its `--no-index` usage and exits 129 (6V) and `git status` says
 * `fatal: not a git repository` (6W), and the read rejects with whichever fails
 * first. Each read here runs real git in a real plain folder.
 */
describe('a git read whose folder is not a repository', () => {
  // Outside the per-test workspace and removed once at the end: the read rejects
  // with the first git child that fails while the other may still run in the
  // folder, and Windows refuses to remove a folder a live process works in.
  let plainRoot: string;

  /** A new plain folder for one read. */
  function plainFolder(name: string): string {
    const folder = path.join(plainRoot, name);
    fs.mkdirSync(folder);
    return folder;
  }

  beforeAll(() => {
    plainRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-plain-read-')));
  });

  afterAll(async () => {
    await fs.promises.rm(plainRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  beforeEach(() => {
    // git stops looking for a repository above the plain folders, so a home
    // folder that is itself a repository cannot answer for them.
    vi.stubEnv('GIT_CEILING_DIRECTORIES', plainRoot);
    // git prints its refusals in the locale's language, and the phrases are English.
    vi.stubEnv('LC_ALL', 'C');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(['staged', 'working', 'branch'])('refuses git:diffFiles in the %s scope with the project sentence, and reports nothing', async (scope) => {
    const projectPath = plainFolder(`project-${scope}`);
    expect(() => execFileSync('git', ['rev-parse', '--git-dir'], { cwd: projectPath, stdio: 'ignore', windowsHide: true })).toThrow();

    const rejection = await rejectionOf('git:diffFiles', { projectPath, baseBranch: 'main', scope });

    expect(rejection).toBeInstanceOf(RefusalError);
    expect((rejection as Error).message).toBe(PROJECT_NOT_A_REPOSITORY_MESSAGE);
    expect(hoisted.reportHandledError).not.toHaveBeenCalled();
  });

  it('refuses git:taskChanges on a plain project folder with the project sentence, and reports nothing', async () => {
    const projectPath = plainFolder('project-task-changes');
    hoisted.projectPath.value = projectPath;
    expect(() => execFileSync('git', ['rev-parse', '--git-dir'], { cwd: projectPath, stdio: 'ignore', windowsHide: true })).toThrow();
    // Git's own refusal, as a diff of the found range raises it in this folder.
    hoisted.resolveFailure.value = new GitCommandError({ stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n', exitCode: 128 });

    try {
      const rejection = await rejectionOf('git:taskChanges', { projectId: 'project-1', taskId: 'task-1' });

      expect(rejection).toBeInstanceOf(RefusalError);
      expect((rejection as Error).message).toBe(PROJECT_NOT_A_REPOSITORY_MESSAGE);
      expect(hoisted.reportHandledError).not.toHaveBeenCalled();
    } finally {
      hoisted.resolveFailure.value = null;
    }
  });

  it('names the worktree when the task reads its own folder', async () => {
    const projectPath = plainFolder('project-with-worktree');
    const worktreePath = path.join(projectPath, 'wt');
    fs.mkdirSync(worktreePath);

    const rejection = await rejectionOf('git:diffFiles', { projectPath, worktreePath, baseBranch: 'main', scope: 'staged' });

    expect((rejection as Error).message).toBe(WORKTREE_NOT_A_REPOSITORY_MESSAGE);
    expect(hoisted.reportHandledError).not.toHaveBeenCalled();
  });

  it('refuses a host project from the host\'s own error, with no look at the stand-in folder here', async () => {
    const projectPath = gone('acme-on-host');
    hoisted.hostProjectPaths.add(projectPath);
    const hostRefusal = new GitCommandError({ stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n', exitCode: 128 });

    try {
      const result = await refusalForUnusableFolder(hostRefusal, { projectPath });
      expect(result).toBeInstanceOf(RefusalError);
      expect((result as Error).message).toBe(PROJECT_NOT_A_REPOSITORY_MESSAGE);
      expect((result as Error).cause).toBe(hostRefusal);
    } finally {
      hoisted.hostProjectPaths.delete(projectPath);
    }
  });
});
