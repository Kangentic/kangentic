/**
 * Attachments across a project relocation, on a real migrated database and real
 * folders (Sentry DESKTOP-5S, #1108).
 *
 * An attachment row stores an absolute path under the project's `.kangentic/`.
 * Relocation used to rewrite worktree and session paths but not these, so after
 * a Move or Locate Folder every earlier attachment pointed at a folder that was
 * gone: no preview, no Open, and a move to another project or a promote dropped
 * the file. These pin that:
 *
 *   - a `repoint` relocate rewrites both attachment tables, so `getDataUrl` reads
 *     each file from the new folder;
 *   - rows written before that fix heal at project open (`healMovedFiles`), and a
 *     row whose file is in neither folder is left alone;
 *   - a file deleted by hand is a `RefusalError`, which the IPC wrap never reports.
 *
 * Only the relocation's side effects (sessions, git, agents, analytics) are
 * mocked. The repositories, the path rewrite and the disk are real.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';

const harness = vi.hoisted(() => ({ db: null as unknown }));
const reportHandledError = vi.hoisted(() => vi.fn());

vi.mock('../../src/main/db/database', () => ({
  getProjectDb: () => {
    if (!harness.db) throw new Error('No test database');
    return harness.db;
  },
}));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));
vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/main/git/worktree-manager', () => ({ WorktreeManager: class { static clearQueue = vi.fn(); } }));
vi.mock('../../src/main/git/git-checks', () => ({ isGitRepo: () => false }));
vi.mock('../../src/main/git/git-spawn', () => ({ runGitWithTimeout: vi.fn(async () => ({ stdout: '', stderr: '' })) }));
vi.mock('../../src/main/ipc/handlers/session-reconcile', () => ({ applySuspendDbWrites: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/session-resume-controllers', () => ({ abortInFlightResume: vi.fn() }));
vi.mock('../../src/main/fs/directory-move', () => ({ moveDirectory: vi.fn(), removeDirectoryTree: vi.fn() }));
vi.mock('../../src/main/git/removed-worktrees', () => ({ stopRemovedWorktreeDeletion: vi.fn(async () => {}) }));
vi.mock('../../src/main/ipc/helpers/spare-worktrees', () => ({ discardProjectSpares: vi.fn(async () => {}) }));
vi.mock('../../src/main/agent/agent-registry', () => ({ agentRegistry: { list: () => [], get: () => undefined } }));

const { relocateProject } = await import('../../src/main/ipc/handlers/project-relocate');
const { runProjectMigrations } = await import('../../src/main/db/migrations');
const { TaskRepository } = await import('../../src/main/db/repositories/task-repository');
const { SwimlaneRepository } = await import('../../src/main/db/repositories/swimlane-repository');
const { BacklogRepository } = await import('../../src/main/db/repositories/backlog-repository');
const { AttachmentRepository } = await import('../../src/main/db/repositories/attachment-repository');
const { BacklogAttachmentRepository } = await import('../../src/main/db/repositories/backlog-attachment-repository');
const { installIpcHandlerReporting, resetIpcHandlerReportingForTests } = await import('../../src/main/analytics/ipc-handler-report');
const { RefusalError } = await import('../../src/shared/error-reporting/refusal');

import { openTestDatabase } from './helpers/test-database';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { Project } from '../../src/shared/types';

const TASK_BYTES = Buffer.from('task screenshot bytes');
const BACKLOG_BYTES = Buffer.from('backlog screenshot bytes');

let workspace: string;
let oldPath: string;
let newPath: string;
let database: Database.Database;
let project: Project;

function dataUrlOf(mediaType: string, bytes: Buffer): string {
  return `data:${mediaType};base64,${bytes.toString('base64')}`;
}

function relocationContext(): IpcContext {
  const context = {
    projectRepo: {
      getById: (id: string) => (id === project.id ? project : undefined),
      list: () => [project],
      updatePath: (_id: string, resolved: string) => {
        project = { ...project, path: resolved };
        return project;
      },
    },
    sessionManager: { listSessions: () => [], suspend: vi.fn(), kill: vi.fn(), awaitExit: vi.fn() },
    recoveredProjects: new Set<string>([project.id]),
    currentProjectId: null,
    currentProjectPath: null,
    boardConfigManager: { detach: vi.fn() },
    diffWatcher: { releaseUnder: vi.fn() },
    mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } },
  };
  return context as unknown as IpcContext;
}

/** A task with one attachment and a backlog item with one, all saved at the old folder. */
function addAttachments(): { taskId: string; taskAttachmentId: string; backlogAttachmentId: string } {
  const swimlaneId = new SwimlaneRepository(database).listAll()[0].id;
  const task = new TaskRepository(database).create({ title: 'Fix the header', description: '', swimlane_id: swimlaneId });
  const backlogItem = new BacklogRepository(database).create({ title: 'Later idea' });
  const taskAttachment = new AttachmentRepository(database)
    .add(oldPath, task.id, 'screenshot.png', TASK_BYTES.toString('base64'), 'image/png');
  const backlogAttachment = new BacklogAttachmentRepository(database)
    .add(oldPath, backlogItem.id, 'sketch.png', BACKLOG_BYTES.toString('base64'), 'image/png');
  return { taskId: task.id, taskAttachmentId: taskAttachment.id, backlogAttachmentId: backlogAttachment.id };
}

/** Where a row says its file is. */
function storedPathOf(table: 'task_attachments' | 'backlog_attachments', id: string): string {
  return (database.prepare(`SELECT file_path FROM ${table} WHERE id = ?`).get(id) as { file_path: string }).file_path;
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-relocate-attachments-'));
  oldPath = path.join(workspace, 'old-app');
  newPath = path.join(workspace, 'new-app');
  fs.mkdirSync(oldPath, { recursive: true });
  database = openTestDatabase(path.join(workspace, 'project.db'));
  database.exec('PRAGMA foreign_keys = ON');
  runProjectMigrations(database);
  harness.db = database;
  project = {
    id: 'project-1',
    name: 'App',
    path: oldPath,
    github_url: null,
    default_agent: 'claude',
    group_id: null,
    position: 0,
    last_opened: '2026-01-01T00:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
  };
  reportHandledError.mockReset();
  resetIpcHandlerReportingForTests();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  harness.db = null;
  database.close();
  await fs.promises.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('relocating a project with attachments', () => {
  it('reads every attachment from the new folder after a repoint', async () => {
    const { taskAttachmentId, backlogAttachmentId } = addAttachments();
    // The user moved the folder outside Kangentic, then used Locate Folder.
    fs.renameSync(oldPath, newPath);

    await relocateProject(relocationContext(), project.id, newPath, { mode: 'repoint' });

    expect(new AttachmentRepository(database).getDataUrl(taskAttachmentId)).toBe(dataUrlOf('image/png', TASK_BYTES));
    expect(new BacklogAttachmentRepository(database).getDataUrl(backlogAttachmentId)).toBe(dataUrlOf('image/png', BACKLOG_BYTES));
    expect(storedPathOf('task_attachments', taskAttachmentId).startsWith(newPath + path.sep)).toBe(true);
    expect(storedPathOf('backlog_attachments', backlogAttachmentId).startsWith(newPath + path.sep)).toBe(true);
  });

  it('rewrites the attachments of an archived task too', async () => {
    const { taskId, taskAttachmentId } = addAttachments();
    new TaskRepository(database).archive(taskId);
    fs.renameSync(oldPath, newPath);

    await relocateProject(relocationContext(), project.id, newPath, { mode: 'repoint' });

    expect(new AttachmentRepository(database).getDataUrl(taskAttachmentId)).toBe(dataUrlOf('image/png', TASK_BYTES));
  });
});

describe('healing rows a relocation before the fix left behind', () => {
  it('points a row at the file in the current folder and reads it from there', () => {
    const { taskId, taskAttachmentId, backlogAttachmentId } = addAttachments();
    new TaskRepository(database).archive(taskId);
    fs.renameSync(oldPath, newPath);
    const attachments = new AttachmentRepository(database);
    const backlogAttachments = new BacklogAttachmentRepository(database);

    expect(attachments.healMovedFiles(newPath)).toBe(1);
    expect(backlogAttachments.healMovedFiles(newPath)).toBe(1);

    expect(storedPathOf('task_attachments', taskAttachmentId).startsWith(newPath + path.sep)).toBe(true);
    expect(storedPathOf('backlog_attachments', backlogAttachmentId).startsWith(newPath + path.sep)).toBe(true);
    expect(attachments.getDataUrl(taskAttachmentId)).toBe(dataUrlOf('image/png', TASK_BYTES));
    expect(backlogAttachments.getDataUrl(backlogAttachmentId)).toBe(dataUrlOf('image/png', BACKLOG_BYTES));
    // A second pass finds nothing left to heal.
    expect(attachments.healMovedFiles(newPath)).toBe(0);
    expect(backlogAttachments.healMovedFiles(newPath)).toBe(0);
  });

  it('leaves a row alone when its file is in neither folder', () => {
    const { taskAttachmentId, backlogAttachmentId } = addAttachments();
    const staleTaskPath = storedPathOf('task_attachments', taskAttachmentId);
    const staleBacklogPath = storedPathOf('backlog_attachments', backlogAttachmentId);
    fs.renameSync(oldPath, newPath);
    fs.rmSync(path.join(newPath, '.kangentic'), { recursive: true, force: true });

    expect(new AttachmentRepository(database).healMovedFiles(newPath)).toBe(0);
    expect(new BacklogAttachmentRepository(database).healMovedFiles(newPath)).toBe(0);

    expect(storedPathOf('task_attachments', taskAttachmentId)).toBe(staleTaskPath);
    expect(storedPathOf('backlog_attachments', backlogAttachmentId)).toBe(staleBacklogPath);
  });

  it('leaves a row alone while its old file is still there', () => {
    const { taskAttachmentId } = addAttachments();
    const storedPath = storedPathOf('task_attachments', taskAttachmentId);
    // A copy of the folder, with the original still in place.
    fs.cpSync(oldPath, newPath, { recursive: true });

    expect(new AttachmentRepository(database).healMovedFiles(newPath)).toBe(0);
    expect(storedPathOf('task_attachments', taskAttachmentId)).toBe(storedPath);
  });

  it('leaves a backlog row alone while its old file is still there', () => {
    const { backlogAttachmentId } = addAttachments();
    const storedPath = storedPathOf('backlog_attachments', backlogAttachmentId);
    fs.cpSync(oldPath, newPath, { recursive: true });

    expect(new BacklogAttachmentRepository(database).healMovedFiles(newPath)).toBe(0);
    expect(storedPathOf('backlog_attachments', backlogAttachmentId)).toBe(storedPath);
  });

  it('skips a row already under the project folder even when its file is missing and a copy sits in the owner folder', () => {
    const { taskId, taskAttachmentId } = addAttachments();
    const fileName = path.basename(storedPathOf('task_attachments', taskAttachmentId));
    fs.renameSync(oldPath, newPath);
    // A worktree's own .kangentic folder, inside the project, where no file is.
    const worktreeStoredPath = path.join(newPath, '.kangentic', 'worktrees', 'x', '.kangentic', 'tasks', taskId, 'attachments', fileName);
    database.prepare('UPDATE task_attachments SET file_path = ? WHERE id = ?').run(worktreeStoredPath, taskAttachmentId);
    expect(fs.existsSync(path.join(newPath, '.kangentic', 'tasks', taskId, 'attachments', fileName))).toBe(true);

    expect(new AttachmentRepository(database).healMovedFiles(newPath)).toBe(0);
    expect(storedPathOf('task_attachments', taskAttachmentId)).toBe(worktreeStoredPath);
  });
});

describe('rewriting only the rows under the old folder', () => {
  /** A task attachment saved under another project folder. */
  function addTaskAttachmentUnder(projectFolder: string, taskId: string, filename: string): string {
    return new AttachmentRepository(database)
      .add(projectFolder, taskId, filename, TASK_BYTES.toString('base64'), 'image/png').id;
  }

  it('leaves a sibling folder that shares the name prefix, and an unrelated folder, untouched', async () => {
    const { taskId, taskAttachmentId } = addAttachments();
    const siblingId = addTaskAttachmentUnder(path.join(workspace, 'old-app-2'), taskId, 'sibling.png');
    const otherId = addTaskAttachmentUnder(path.join(workspace, 'other-app'), taskId, 'other.png');
    const siblingPath = storedPathOf('task_attachments', siblingId);
    const otherPath = storedPathOf('task_attachments', otherId);
    fs.renameSync(oldPath, newPath);

    await relocateProject(relocationContext(), project.id, newPath, { mode: 'repoint' });

    expect(storedPathOf('task_attachments', taskAttachmentId).startsWith(newPath + path.sep)).toBe(true);
    expect(storedPathOf('task_attachments', siblingId)).toBe(siblingPath);
    expect(storedPathOf('task_attachments', otherId)).toBe(otherPath);
  });

  it('counts only the rows it changed when called directly', () => {
    const { taskId, taskAttachmentId, backlogAttachmentId } = addAttachments();
    const siblingId = addTaskAttachmentUnder(path.join(workspace, 'old-app-2'), taskId, 'sibling.png');
    const siblingPath = storedPathOf('task_attachments', siblingId);

    expect(new AttachmentRepository(database).rewritePathPrefix(oldPath, newPath)).toBe(1);
    expect(new BacklogAttachmentRepository(database).rewritePathPrefix(oldPath, newPath)).toBe(1);

    expect(storedPathOf('task_attachments', taskAttachmentId).startsWith(newPath + path.sep)).toBe(true);
    expect(storedPathOf('backlog_attachments', backlogAttachmentId).startsWith(newPath + path.sep)).toBe(true);
    expect(storedPathOf('task_attachments', siblingId)).toBe(siblingPath);
  });
});

describe('reading an attachment file', () => {
  it('rethrows an error that is not a missing file instead of calling it a refusal', () => {
    const { taskAttachmentId, backlogAttachmentId } = addAttachments();
    // A folder where the file should be: reading it fails with EISDIR, not a missing file.
    const folderPath = path.join(workspace, 'a-folder');
    fs.mkdirSync(folderPath);
    database.prepare('UPDATE task_attachments SET file_path = ? WHERE id = ?').run(folderPath, taskAttachmentId);
    database.prepare('UPDATE backlog_attachments SET file_path = ? WHERE id = ?').run(folderPath, backlogAttachmentId);

    const taskRead = (): unknown => new AttachmentRepository(database).getDataUrl(taskAttachmentId);
    const backlogRead = (): unknown => new BacklogAttachmentRepository(database).getDataUrl(backlogAttachmentId);

    expect(taskRead).toThrow();
    expect(backlogRead).toThrow();
    for (const read of [taskRead, backlogRead]) {
      try {
        read();
      } catch (error) {
        expect(error).not.toBeInstanceOf(RefusalError);
        expect((error as NodeJS.ErrnoException).code).toBe('EISDIR');
      }
    }
  });

  it('is a refusal when a folder on the path is really a file', () => {
    const { taskAttachmentId } = addAttachments();
    // ENOTDIR on POSIX, ENOENT on Windows: both mean nothing is at the path.
    const plainFile = path.join(workspace, 'plain-file');
    fs.writeFileSync(plainFile, 'not a folder');
    database.prepare('UPDATE task_attachments SET file_path = ? WHERE id = ?')
      .run(path.join(plainFile, 'attachment.png'), taskAttachmentId);

    expect(() => new AttachmentRepository(database).getDataUrl(taskAttachmentId)).toThrow(RefusalError);
  });
});

describe('an attachment whose file was deleted by hand', () => {
  it('is a refusal for both tables, and the IPC wrap reports nothing', async () => {
    const { taskAttachmentId, backlogAttachmentId } = addAttachments();
    fs.rmSync(path.join(oldPath, '.kangentic'), { recursive: true, force: true });

    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const target = { handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => { handlers.set(channel, listener); } };
    installIpcHandlerReporting(target as never);
    target.handle('attachment:getDataUrl', (_event, id) => new AttachmentRepository(database).getDataUrl(id as string));
    target.handle('backlogAttachment:getDataUrl', (_event, id) => new BacklogAttachmentRepository(database).getDataUrl(id as string));

    await expect(handlers.get('attachment:getDataUrl')?.({}, taskAttachmentId)).rejects.toBeInstanceOf(RefusalError);
    await expect(handlers.get('backlogAttachment:getDataUrl')?.({}, backlogAttachmentId)).rejects.toBeInstanceOf(RefusalError);
    expect(reportHandledError).not.toHaveBeenCalled();
  });
});
