/**
 * Sentry DESKTOP-6E: `git:taskChanges` and `git:diffFiles` met a folder that was
 * gone (a project moved or on a drive not connected, a worktree a full disk never
 * let be made). The read rejected with simple-git's sentence, the IPC wrap sent it
 * as a defect, and the Changes view showed that sentence beside Retry.
 *
 * Each read here runs the real handler through the real IPC wrap, with the real
 * DiffService and task-changes resolver, against real folders this file removes.
 * Only the database, the index and the window are stood in for.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
const { registerGitDiffHandlers, refusalForMissingFolder, WORKTREE_FOLDER_MISSING_MESSAGE } = await import('../../src/main/ipc/handlers/git-diff');
const { GitDirectoryMissingError } = await import('../../src/main/git/git-client');
const { PROJECT_FOLDER_MISSING_MESSAGE } = await import('../../src/main/git/worktree-errors');
const { RefusalError } = await import('../../src/shared/refusal');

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
      expect(await refusalForMissingFolder(missing, { projectPath, worktreePath: path.join(projectPath, 'wt') })).toBe(missing);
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
