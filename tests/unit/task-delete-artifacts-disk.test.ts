/**
 * Deleting a task takes its `.kangentic/artifacts/<taskId>` folder with it (#1370).
 *
 * Real: `deleteTaskWithCleanup`, `removeTaskArtifacts`, the artifact store and a real
 * temp project folder. Doubled: the repositories and the task cleanup, which need
 * a database, git and a session manager. The removal is fire-and-forget, so the
 * folder is polled for.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const shared = vi.hoisted(() => ({
  getProjectRepos: vi.fn(),
  cleanupTaskResources: vi.fn(),
}));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), on: vi.fn() } }));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  getProjectRepos: (...args: unknown[]) => shared.getProjectRepos(...args),
}));
vi.mock('../../src/main/ipc/helpers/task-cleanup', () => ({
  cleanupTaskResources: (...args: unknown[]) => shared.cleanupTaskResources(...args),
}));

import { deleteTaskWithCleanup } from '../../src/main/ipc/helpers/task-delete';

const TASK_ID = 'e6c16486-2e84-4348-85f6-a36480245a20';
const OTHER_TASK_ID = '22222222-2e84-4348-85f6-a36480245a20';

let projectDirectory: string;
let taskRow: Record<string, unknown> | undefined;

function artifactFolder(taskId: string): string {
  return path.join(projectDirectory, '.kangentic', 'artifacts', taskId);
}

function seedArtifactFolder(taskId: string): void {
  fs.mkdirSync(path.join(artifactFolder(taskId), 'aaaaaaaaaaaa', 'v1'), { recursive: true });
  fs.writeFileSync(path.join(artifactFolder(taskId), 'aaaaaaaaaaaa', 'artifact.json'), '{}');
}

function callDelete(onlyIf?: (task: never) => boolean): Promise<boolean> {
  const context = { configManager: { load: vi.fn(() => ({})), save: vi.fn() } };
  return deleteTaskWithCleanup(context as never, 'project-1', projectDirectory, TASK_ID, onlyIf as never);
}

beforeEach(() => {
  projectDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-task-delete-artifacts-'));
  taskRow = { id: TASK_ID, title: 'Delete me', workflow_id: null, workflow_project_id: null };
  shared.getProjectRepos.mockReturnValue({
    tasks: { getById: vi.fn(() => taskRow), delete: vi.fn() },
    attachments: { deleteByTaskId: vi.fn() },
  });
  shared.cleanupTaskResources.mockReset();
  shared.cleanupTaskResources.mockResolvedValue(undefined);
  seedArtifactFolder(TASK_ID);
  seedArtifactFolder(OTHER_TASK_ID);
});

afterEach(() => {
  fs.rmSync(projectDirectory, { recursive: true, force: true, maxRetries: 3 });
});

describe('deleteTaskWithCleanup and the task\'s artifacts folder', () => {
  it('removes the deleted task\'s folder and leaves another task\'s', async () => {
    await expect(callDelete()).resolves.toBe(true);

    await expect.poll(() => fs.existsSync(artifactFolder(TASK_ID))).toBe(false);
    expect(fs.existsSync(artifactFolder(OTHER_TASK_ID))).toBe(true);
  });

  it('keeps the folder when the task is not found', async () => {
    taskRow = undefined;

    await callDelete();

    // A fixed wait: the absence of a removal cannot be polled for.
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    expect(fs.existsSync(artifactFolder(TASK_ID))).toBe(true);
  });

  it('keeps the folder when the delete is refused', async () => {
    await expect(callDelete(() => false)).resolves.toBe(false);

    // A fixed wait: the absence of a removal cannot be polled for.
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    expect(fs.existsSync(artifactFolder(TASK_ID))).toBe(true);
  });
});
