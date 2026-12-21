/**
 * The `removeProject` dependency `createSshHostAdmin` hands the admin (src/main/ipc/handlers/ssh-hosts.ts).
 *
 * Clear data on a host deletes each project through it. The project's row must be gone before any
 * folder wait, which can last 30 seconds, or a list read meanwhile brings back a project with no database.
 * So the dependency runs `cleanupProject`, then `projectRepo.delete`, and hands back only the folder
 * removal `cleanupProject` returned. It removes no folder itself.
 *
 * What a user loses if this breaks: a deleted project reappearing in the list while its folder is
 * still being removed, or a folder removed before the project's processes and files are cleaned up.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const callOrder = vi.hoisted(() => [] as string[]);
const cleanupProjectMock = vi.hoisted(() => vi.fn());
const adminConstructorArgs = vi.hoisted(() => [] as unknown[]);

vi.mock('electron', () => ({
  app: { getVersion: () => '0.0.0' },
  ipcMain: { handle: vi.fn() },
}));

vi.mock('../../src/main/ipc/handlers/projects', () => ({
  cleanupProject: cleanupProjectMock,
  revealHostProjects: vi.fn(),
}));

vi.mock('../../src/main/remote/ssh-host-admin', () => ({
  SshHostAdmin: class {
    constructor(deps: unknown) { adminConstructorArgs.push(deps); }
  },
}));

vi.mock('../../src/main/ipc/helpers/hide-project', () => ({
  suspendProjectForHiding: vi.fn(),
  takeHiddenProjectOutOfApp: vi.fn(),
}));

vi.mock('../../src/main/ipc/helpers/project-list-changed', () => ({
  notifyProjectListChanged: vi.fn(),
}));

vi.mock('../../src/main/db/database', () => ({
  getExistingProjectDb: vi.fn(() => null),
}));

vi.mock('../../src/main/remote/ssh-setup', () => ({
  defaultSshSetupDeps: vi.fn(() => ({})),
}));

import { createSshHostAdmin } from '../../src/main/ipc/handlers/ssh-hosts';
import type { SshHostAdminDeps } from '../../src/main/remote/ssh-host-admin';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

function makeContext(): IpcContext {
  return {
    remoteHosting: {},
    projectRepo: {
      listOnHost: vi.fn(() => []),
      delete: vi.fn((id: string) => { callOrder.push(`delete:${id}`); }),
    },
    sessionManager: { listSessions: vi.fn(() => []) },
  } as unknown as IpcContext;
}

function removeProjectDependency(context: IpcContext): SshHostAdminDeps['removeProject'] {
  createSshHostAdmin(context);
  const deps = adminConstructorArgs.at(-1) as SshHostAdminDeps | undefined;
  if (!deps) throw new Error('the admin was not built');
  return deps.removeProject;
}

const PROJECT = { id: 'p1', path: '/mock/remote-shell-p1' } as Parameters<SshHostAdminDeps['removeProject']>[0];

beforeEach(() => {
  callOrder.length = 0;
  adminConstructorArgs.length = 0;
  cleanupProjectMock.mockReset();
});

describe('the removeProject dependency of the SSH host admin', () => {
  it('cleans the project up, then deletes its row, and hands back cleanupProject\'s own folder removal unrun', async () => {
    const folderRemoval = vi.fn(async () => {
      callOrder.push('folderRemoval');
      return null;
    });
    cleanupProjectMock.mockImplementation(async () => {
      callOrder.push('cleanupProject');
      return folderRemoval;
    });
    const context = makeContext();

    const returned = await removeProjectDependency(context)(PROJECT);

    expect(cleanupProjectMock).toHaveBeenCalledWith(context, 'p1', '/mock/remote-shell-p1');
    // The row is gone before any folder wait, and the folder has not been touched yet.
    expect(callOrder).toEqual(['cleanupProject', 'delete:p1']);
    expect(returned).toBe(folderRemoval);
    expect(folderRemoval).not.toHaveBeenCalled();
  });

  it('keeps the row when the cleanup fails', async () => {
    cleanupProjectMock.mockRejectedValue(new Error('the pty host did not answer'));
    const context = makeContext();

    await expect(removeProjectDependency(context)(PROJECT)).rejects.toThrow('the pty host did not answer');

    expect(callOrder).toEqual([]);
  });
});
