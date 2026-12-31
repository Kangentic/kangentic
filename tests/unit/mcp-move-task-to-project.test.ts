/**
 * Unit tests for handleMoveTaskToProject (the kangentic_move_task_to_project
 * MCP tool's core logic), which relocates a task from one project's
 * per-project SQLite DB to another's, and for the tool's question before it
 * moves a started one.
 *
 * Uses two real in-memory better-sqlite3 DBs (':memory:') run through the
 * actual project migrations, so INSERT/UPDATE column alignment and the
 * to-do-role guard are exercised against real SQL, not mocks.
 *
 * Covers:
 *   - happy path: source task removed, target gets a new To Do task with
 *     preserved title/description/labels/priority/created_at, and a seeded
 *     attachment file is copied to the target project's attachments dir
 *   - a task whose automations are disabled arrives with the switch still on;
 *     an ordinary one arrives with it off
 *   - optional `column` lands in a named target column
 *   - unknown target column -> error, nothing mutated
 *   - a Done task -> error; an unstarted one in any other column moves
 *   - a started task moves only after the owner's yes, and never when what it
 *     would lose changed since, when it is the caller's own, or when an
 *     attachment fails to copy
 *   - task not found -> error
 *   - task with an active session and no yes -> error, nothing mutated
 *   - task with a live worktree on disk and no yes -> error; a stale worktree_path
 *     (directory already deleted) does NOT block the move
 *   - an attachment that fails to copy -> the newly-created target task is
 *     rolled back and the source task/attachment are left intact
 *   - a task with a local artifact -> error, whether the row lists it or only
 *     the disk holds it (the registered tool asks the disk first)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
const approval = vi.hoisted(() => ({ resolveDeedApproval: vi.fn() }));
vi.mock('../../src/main/running-work-approval/owner-approval', () => ({ resolveDeedApproval: approval.resolveDeedApproval }));

import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { AttachmentRepository } from '../../src/main/db/repositories/attachment-repository';
import { handleMoveTaskToProject } from '../../src/main/agent/commands/task-commands';
import { handleArtifactSave } from '../../src/main/agent/commands/artifact-commands';
import { registerTaskTools } from '../../src/main/agent/mcp-http/task-tools';
import type { CommandContext, TaskRunningWork } from '../../src/main/agent/commands/types';
import { SessionRepository } from '../../src/main/db/repositories/session-repository';
import type { ApprovalDeed } from '../../src/main/running-work-approval/owner-approval';
import type { Task } from '../../src/shared/types';
import { verdictsOfYes } from './helpers/deed-verdicts';

function makeContext(db: Database.Database, projectPath: string): CommandContext & {
  onTaskCreated: ReturnType<typeof vi.fn>;
  onTaskDeleted: ReturnType<typeof vi.fn>;
} {
  return {
    getProjectDb: () => db as unknown as ReturnType<CommandContext['getProjectDb']>,
    getProjectPath: () => projectPath,
    onTaskCreated: vi.fn(),
    onTaskUpdated: vi.fn(),
    onTaskDeleted: vi.fn(),
    onTaskMove: vi.fn(async () => {}),
    onTasksReordered: vi.fn(),
    onSwimlaneUpdated: vi.fn(),
    onSwimlaneDeleted: vi.fn(),
    onBacklogChanged: vi.fn(),
    onLabelColorsChanged: vi.fn(),
  };
}

describe('handleMoveTaskToProject', () => {
  let sourceDb: Database.Database;
  let targetDb: Database.Database;
  let sourcePath: string;
  let targetPath: string;
  let source: ReturnType<typeof makeContext>;
  let target: ReturnType<typeof makeContext>;
  let sourceTodo: { id: string; name: string };
  let targetTodo: { id: string; name: string };

  beforeEach(() => {
    sourceDb = new Database(':memory:');
    targetDb = new Database(':memory:');
    runProjectMigrations(sourceDb);
    runProjectMigrations(targetDb);

    sourcePath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-move-src-'));
    targetPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-move-dst-'));

    // runProjectMigrations seeds the default swimlane set (including a To Do
    // column with role 'todo') when the swimlanes table is empty - use those
    // rather than creating a second 'todo'-role lane, which would make
    // resolveColumn's role lookup ambiguous.
    const findTodo = (db: Database.Database) => {
      const todo = new SwimlaneRepository(db).listAll().find((lane) => lane.role === 'todo');
      if (!todo) throw new Error('Seeded To Do swimlane not found');
      return todo;
    };
    sourceTodo = findTodo(sourceDb);
    targetTodo = findTodo(targetDb);

    source = makeContext(sourceDb, sourcePath);
    target = makeContext(targetDb, targetPath);
  });

  afterEach(() => {
    sourceDb?.close();
    targetDb?.close();
    fs.rmSync(sourcePath, { recursive: true, force: true });
    fs.rmSync(targetPath, { recursive: true, force: true });
  });

  it('moves a To Do task to the target project, preserving fields and copying attachments', () => {
    const sourceTaskRepo = new TaskRepository(sourceDb);
    const created = sourceTaskRepo.create({
      title: 'Retrack core submodule',
      description: 'Point the core submodule at main.',
      swimlane_id: sourceTodo.id,
      labels: ['infra', 'urgent'],
      priority: 3,
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    const sourceAttachmentRepo = new AttachmentRepository(sourceDb);
    sourceAttachmentRepo.add(sourcePath, created.id, 'handoff.txt', Buffer.from('hello').toString('base64'), 'text/plain');

    const response = handleMoveTaskToProject({ taskId: created.id }, source, target);

    expect(response.success).toBe(true);

    // Source task is gone.
    expect(sourceTaskRepo.getById(created.id)).toBeUndefined();
    expect(source.onTaskDeleted).toHaveBeenCalledTimes(1);

    // Target has a new task with preserved fields.
    const targetTaskRepo = new TaskRepository(targetDb);
    const targetTasks = targetTaskRepo.list(targetTodo.id);
    expect(targetTasks).toHaveLength(1);
    const newTask: Task = targetTasks[0];
    expect(newTask.id).not.toBe(created.id);
    expect(newTask.title).toBe('Retrack core submodule');
    expect(newTask.description).toBe('Point the core submodule at main.');
    expect(newTask.labels).toEqual(['infra', 'urgent']);
    expect(newTask.priority).toBe(3);
    expect(newTask.created_at).toBe('2026-01-01T00:00:00.000Z');
    expect(target.onTaskCreated).toHaveBeenCalledTimes(1);

    // Attachment file was copied under the target project path.
    const targetAttachmentRepo = new AttachmentRepository(targetDb);
    const copiedAttachments = targetAttachmentRepo.list(newTask.id);
    expect(copiedAttachments).toHaveLength(1);
    expect(copiedAttachments[0].filename).toBe('handoff.txt');
    expect(fs.readFileSync(copiedAttachments[0].file_path, 'utf8')).toBe('hello');
  });

  // A relocation makes a new row, so the links and the removed links go with it.
  // Red: drop either field from the target's create call and the matching
  // assertion fails (without the dismissed list the description's own link is
  // detected back onto the new task).
  // Red: drop `nameFrom` from the target's create input and the publish title
  // arrives as a chosen name, which the next publish there would never retitle.
  it('carries where a name came from, so a publish title stays retitleable and a chosen name stays chosen', () => {
    const publishedLink = 'https://claude.ai/artifact/WpdicMm97cV1F6AUGU3RFA';
    const chosenLink = 'https://miro.com/app/board/uXjVabc123=/';
    const sourceTaskRepo = new TaskRepository(sourceDb);
    const created = sourceTaskRepo.create({
      title: 'Published task',
      description: '',
      swimlane_id: sourceTodo.id,
      artifacts: [{ url: publishedLink, name: 'Published title', nameFrom: 'publish' }, { url: chosenLink, name: 'Chosen name' }],
    });
    expect(sourceTaskRepo.getById(created.id)?.artifacts.map((artifact) => artifact.name_from)).toEqual(['publish', undefined]);

    const response = handleMoveTaskToProject({ taskId: created.id }, source, target);
    expect(response.success).toBe(true);

    const targetTaskRepo = new TaskRepository(targetDb);
    const [newTask] = targetTaskRepo.list(targetTodo.id);
    expect(newTask.artifacts.map((artifact) => [artifact.url, artifact.name, artifact.name_from])).toEqual([
      [publishedLink, 'Published title', 'publish'],
      [chosenLink, 'Chosen name', undefined],
    ]);

    targetTaskRepo.applyArtifactChanges(newTask.id, {
      add: [{ url: publishedLink, name: 'Retitled' }, { url: chosenLink, name: 'Republished' }],
      source: 'publish',
    });
    expect(targetTaskRepo.getById(newTask.id)?.artifacts.map((artifact) => artifact.name)).toEqual(['Retitled', 'Chosen name']);
  });

  it('carries the task\'s artifacts (link and name) and its removed links to the target project', () => {
    const removedLink = 'https://www.figma.com/design/AbC123xyz/Old-File';
    const keptLink = 'https://miro.com/app/board/uXjVabc123=/';
    const sourceTaskRepo = new TaskRepository(sourceDb);
    const created = sourceTaskRepo.create({
      title: 'Linked task',
      description: `Design is at ${removedLink}`,
      swimlane_id: sourceTodo.id,
      artifacts: [{ url: keptLink, name: 'Flow' }],
    });
    sourceTaskRepo.update({ id: created.id, artifactChanges: { remove: [removedLink] } });
    const dismissed = sourceTaskRepo.getDismissedArtifacts(created.id);
    expect(dismissed).toHaveLength(1);

    const response = handleMoveTaskToProject({ taskId: created.id }, source, target);

    expect(response.success).toBe(true);
    const targetTaskRepo = new TaskRepository(targetDb);
    const [newTask] = targetTaskRepo.list(targetTodo.id);
    expect(newTask.artifacts.map((artifact) => [artifact.url, artifact.name])).toEqual([[keptLink, 'Flow']]);
    expect(targetTaskRepo.getDismissedArtifacts(newTask.id)).toEqual(dismissed);
  });

  // The switch is a user setting, like the labels: a task the user held is still
  // held in the project it was relocated to.
  it('carries a held task\'s automations_disabled switch to the target project', () => {
    const sourceTaskRepo = new TaskRepository(sourceDb);
    const created = sourceTaskRepo.create({
      title: 'Held task',
      description: '',
      swimlane_id: sourceTodo.id,
      automations_disabled: true,
    });
    expect(sourceTaskRepo.getById(created.id)?.automations_disabled).toBe(true);

    const response = handleMoveTaskToProject({ taskId: created.id }, source, target);

    expect(response.success).toBe(true);
    const targetTasks = new TaskRepository(targetDb).list(targetTodo.id);
    expect(targetTasks).toHaveLength(1);
    // Red: dropping the field from the target's create call leaves it false.
    expect(targetTasks[0].automations_disabled).toBe(true);
  });

  // The control for the test above. It stays green when the field is dropped from
  // the create call, since false is the default; what it guards is a relocation
  // that turns the switch ON for a task nobody held.
  it('leaves automations enabled on the target copy of an ordinary task', () => {
    const sourceTaskRepo = new TaskRepository(sourceDb);
    const created = sourceTaskRepo.create({ title: 'Ordinary task', description: '', swimlane_id: sourceTodo.id });
    expect(sourceTaskRepo.getById(created.id)?.automations_disabled).toBe(false);

    const response = handleMoveTaskToProject({ taskId: created.id }, source, target);

    expect(response.success).toBe(true);
    const targetTasks = new TaskRepository(targetDb).list(targetTodo.id);
    expect(targetTasks).toHaveLength(1);
    expect(targetTasks[0].automations_disabled).toBe(false);
  });

  it('lands in an explicit target column when `column` is provided', () => {
    const targetSwimlanes = new SwimlaneRepository(targetDb);
    const review = targetSwimlanes.create({ name: 'Review', auto_spawn: false });

    const sourceTaskRepo = new TaskRepository(sourceDb);
    const created = sourceTaskRepo.create({ title: 'Task to review', description: '', swimlane_id: sourceTodo.id });

    const response = handleMoveTaskToProject({ taskId: created.id, column: 'review' }, source, target);

    expect(response.success).toBe(true);
    const targetTaskRepo = new TaskRepository(targetDb);
    const reviewTasks = targetTaskRepo.list(review.id);
    expect(reviewTasks).toHaveLength(1);
    expect(reviewTasks[0].title).toBe('Task to review');
  });

  it('errors on an unknown target column and mutates nothing', () => {
    const sourceTaskRepo = new TaskRepository(sourceDb);
    const created = sourceTaskRepo.create({ title: 'Task', description: '', swimlane_id: sourceTodo.id });

    const response = handleMoveTaskToProject({ taskId: created.id, column: 'Nonexistent' }, source, target);

    expect(response.success).toBe(false);
    expect(sourceTaskRepo.getById(created.id)).toBeDefined();
    expect(new TaskRepository(targetDb).list()).toHaveLength(0);
    expect(source.onTaskDeleted).not.toHaveBeenCalled();
    expect(target.onTaskCreated).not.toHaveBeenCalled();
  });

  it('moves a task that was never started from any column but Done', () => {
    const lanes = new SwimlaneRepository(sourceDb);
    const executing = lanes.create({ name: 'Someday', auto_spawn: false });
    const done = lanes.listAll().find((lane) => lane.role === 'done')!;
    const sourceTaskRepo = new TaskRepository(sourceDb);
    const waiting = sourceTaskRepo.create({ title: 'Never started', description: '', swimlane_id: executing.id });
    const finished = sourceTaskRepo.create({ title: 'Finished', description: '', swimlane_id: done.id });
    sourceTaskRepo.archive(finished.id);

    expect(handleMoveTaskToProject({ taskId: waiting.id }, source, target).success).toBe(true);
    const refused = handleMoveTaskToProject({ taskId: finished.id, mayEndWork: true }, source, target);

    expect(refused.error).toContain('is Done and cannot be moved');
    expect(new TaskRepository(targetDb).list().map((task) => [task.title, task.swimlane_id])).toEqual([['Never started', targetTodo.id]]);
  });

  it('errors when the task is not found', () => {
    const response = handleMoveTaskToProject({ taskId: 'does-not-exist' }, source, target);

    expect(response.success).toBe(false);
    expect(target.onTaskCreated).not.toHaveBeenCalled();
  });

  it('moves no task with a session that nobody agreed to, and mutates nothing', () => {
    const sourceTaskRepo = new TaskRepository(sourceDb);
    const created = sourceTaskRepo.create({ title: 'Task with a session', description: '', swimlane_id: sourceTodo.id });
    sourceTaskRepo.update({ id: created.id, session_id: 'some-session-id' });

    const response = handleMoveTaskToProject({ taskId: created.id }, source, target);

    expect(response.success).toBe(false);
    if (!response.success) {
      expect(response.error).toContain('was started meanwhile');
    }
    expect(sourceTaskRepo.getById(created.id)).toBeDefined();
    expect(new TaskRepository(targetDb).list()).toHaveLength(0);
    expect(source.onTaskDeleted).not.toHaveBeenCalled();
    expect(target.onTaskCreated).not.toHaveBeenCalled();
  });

  it('moves no task with a worktree on disk that nobody agreed to, but allows a stale worktree_path', () => {
    const sourceTaskRepo = new TaskRepository(sourceDb);

    // (a) A worktree_path pointing at a directory that is actually still on
    // disk must block the move.
    const liveTask = sourceTaskRepo.create({ title: 'Task with a live worktree', description: '', swimlane_id: sourceTodo.id });
    const liveWorktreePath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-move-wt-'));
    sourceTaskRepo.update({ id: liveTask.id, worktree_path: liveWorktreePath });

    try {
      const liveResponse = handleMoveTaskToProject({ taskId: liveTask.id }, source, target);

      expect(liveResponse.success).toBe(false);
      if (!liveResponse.success) {
        expect(liveResponse.error).toContain('was started meanwhile');
      }
      expect(sourceTaskRepo.getById(liveTask.id)).toBeDefined();
      expect(new TaskRepository(targetDb).list()).toHaveLength(0);
      expect(source.onTaskDeleted).not.toHaveBeenCalled();
      expect(target.onTaskCreated).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(liveWorktreePath, { recursive: true, force: true });
    }

    // (b) A stale worktree_path (directory no longer on disk) must NOT block
    // the move - the guard is `worktree_path && fs.existsSync(worktree_path)`.
    const staleTask = sourceTaskRepo.create({ title: 'Task with a stale worktree path', description: '', swimlane_id: sourceTodo.id });
    const staleWorktreePath = path.join(os.tmpdir(), `kangentic-move-wt-gone-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    sourceTaskRepo.update({ id: staleTask.id, worktree_path: staleWorktreePath });

    const staleResponse = handleMoveTaskToProject({ taskId: staleTask.id }, source, target);

    expect(staleResponse.success).toBe(true);
    expect(sourceTaskRepo.getById(staleTask.id)).toBeUndefined();
    expect(new TaskRepository(targetDb).list()).toHaveLength(1);
  });

  // A local artifact lives in the source project's folder under the task's id, and
  // the move makes a new task, so a task that has one stays where it is (#1370).
  it('rejects a task whose row lists a local artifact and mutates nothing', () => {
    const sourceTaskRepo = new TaskRepository(sourceDb);
    const created = sourceTaskRepo.create({ title: 'Task with an artifact', description: '', swimlane_id: sourceTodo.id });
    sourceTaskRepo.setLocalArtifacts(created.id, [
      { id: 'aaaaaaaaaaaa', name: 'Pricing', kind: 'page', latestVersion: 1, originalKind: null, originalUrl: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    ]);

    const response = handleMoveTaskToProject({ taskId: created.id }, source, target);

    expect(response.success).toBe(false);
    expect(response.error).toContain('has local artifacts');
    expect(sourceTaskRepo.getById(created.id)).toBeDefined();
    expect(new TaskRepository(targetDb).list()).toHaveLength(0);
    expect(source.onTaskDeleted).not.toHaveBeenCalled();
  });

  // The row's list can lag the disk (an index write that failed after a save), so
  // the registered tool asks the disk before it calls the handler above.
  it('the registered tool rejects a task whose artifact is on disk but not yet on its row', async () => {
    const sourceTaskRepo = new TaskRepository(sourceDb);
    const created = sourceTaskRepo.create({ title: 'Task with an unindexed artifact', description: '', swimlane_id: sourceTodo.id });
    const page = path.join(sourcePath, 'page.html');
    fs.writeFileSync(page, '<p>draft</p>');
    const saved = await handleArtifactSave({ path: page, name: 'Draft', taskId: created.id }, source);
    expect(saved.success).toBe(true);
    sourceTaskRepo.setLocalArtifacts(created.id, []);

    type ToolResult = { content: Array<{ text: string }>; isError?: boolean };
    const tools = new Map<string, (args: Record<string, unknown>) => Promise<ToolResult>>();
    const server = {
      registerTool: (name: string, _config: unknown, handler: (args: Record<string, unknown>) => Promise<ToolResult>) => {
        tools.set(name, handler);
      },
    };
    const resolver = {
      withFolderIfNameShared: (resolved: unknown) => resolved,
      resolveProject: (selector?: string) => (selector === 'target'
        ? { projectId: 'target', context: target }
        : { projectId: 'source', context: source }),
    };
    registerTaskTools(server as never, resolver as never, {} as never);

    const result = await tools.get('kangentic_move_task_to_project')!({ taskId: created.id, targetProject: 'target' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('has local artifacts');
    expect(sourceTaskRepo.getById(created.id)).toBeDefined();
    expect(new TaskRepository(targetDb).list()).toHaveLength(0);
  });

  it('rolls back the target task and leaves the source intact when an attachment fails to copy', () => {
    const sourceTaskRepo = new TaskRepository(sourceDb);
    const created = sourceTaskRepo.create({ title: 'Task with a vanished attachment', description: '', swimlane_id: sourceTodo.id });

    const sourceAttachmentRepo = new AttachmentRepository(sourceDb);
    sourceAttachmentRepo.add(sourcePath, created.id, 'gone.txt', Buffer.from('data').toString('base64'), 'text/plain');
    const [attachmentRow] = sourceAttachmentRepo.list(created.id);
    // Delete the underlying file so the copy loop's fs.readFileSync throws.
    fs.rmSync(attachmentRow.file_path, { force: true });

    const response = handleMoveTaskToProject({ taskId: created.id }, source, target);

    expect(response.success).toBe(false);
    if (!response.success) {
      expect(response.error).toContain('gone.txt');
    }

    // Source task and its attachment row survive the aborted move.
    expect(sourceTaskRepo.getById(created.id)).toBeDefined();
    expect(sourceAttachmentRepo.list(created.id)).toHaveLength(1);

    // The just-created target task must be rolled back, not left dangling.
    expect(new TaskRepository(targetDb).list()).toHaveLength(0);

    expect(source.onTaskDeleted).not.toHaveBeenCalled();
    expect(target.onTaskCreated).not.toHaveBeenCalled();
  });

  describe('a started task', () => {
    const work: TaskRunningWork = {
      liveAgent: true,
      worktree: { readable: true, branch: 'task/login', baseBranch: 'main', commitsNotOnBase: 3, uncommittedFiles: 2 },
    };
    let task: Task;
    let current: TaskRunningWork;

    beforeEach(() => {
      const executing = new SwimlaneRepository(sourceDb).listAll().find((lane) => lane.name === 'Executing')!;
      const repository = new TaskRepository(sourceDb);
      task = repository.create({ title: 'Login fails', description: 'Steps', swimlane_id: executing.id });
      new SessionRepository(sourceDb).insert({
        task_id: task.id, session_type: 'claude_agent', agent_session_id: 'conversation-1', command: 'claude', cwd: sourcePath,
        permission_mode: null, prompt: null, status: 'suspended', exit_code: null, started_at: '2026-01-01T00:00:00.000Z',
        suspended_at: null, exited_at: null,
      } as never);
      current = work;
      source.readTaskRunningWork = async () => current;
      Object.assign(source, { projectId: 'source' });
      Object.assign(target, { projectId: 'target' });
      approval.resolveDeedApproval.mockReset().mockResolvedValue({ kind: 'approved' });
    });

    let folderIfNameShared: string | undefined;
    beforeEach(() => { folderIfNameShared = undefined; });

    async function moves(callerTaskId: string | null = null): Promise<{ text: string; isError?: boolean }> {
      type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
      const tools = new Map<string, Handler>();
      const server = { registerTool: (name: string, _config: unknown, handler: Handler) => { tools.set(name, handler); } };
      const resolver = {
        resolveProject: (selector?: string) => (selector === 'mobile'
          ? { projectId: 'target', projectName: 'mobile', context: target }
          : { projectId: 'source', projectName: 'storefront', context: source }),
        withFolderIfNameShared: (resolved: { projectId: string }) => (resolved.projectId === 'target' ? { ...resolved, folderIfNameShared } : resolved),
        changePlaces: (change: (context: unknown) => unknown) => change({ sessionManager: {} }),
      };
      registerTaskTools(server as never, resolver as never, {} as never, undefined, callerTaskId, 'session-1');
      const result = await tools.get('kangentic_move_task_to_project')!({ taskId: String(task.display_id), targetProject: 'mobile' });
      return { text: result.content[0].text, isError: result.isError };
    }
    const stays = (): void => {
      expect(new TaskRepository(sourceDb).getById(task.id)).toBeDefined();
      expect(new TaskRepository(targetDb).list()).toEqual([]);
      expect(source.onTaskDeleted).not.toHaveBeenCalled();
    };

    it('stays until the owner says yes to a question that names what is lost and where it goes', async () => {
      approval.resolveDeedApproval.mockResolvedValue({ kind: 'unapproved', reply: 'Ask them.' });
      expect(await moves()).toEqual({ text: 'Ask them.', isError: true });
      stays();
      const deed = approval.resolveDeedApproval.mock.calls[0][2] as ApprovalDeed;
      expect(deed.question).toContain(`This moves task #${task.display_id} "Login fails" from the project "storefront" to the project "mobile".`);
      expect(deed.question).toContain('a live agent, 3 commits on task/login not on main and 2 uncommitted files, which would be lost');
      expect(deed.verb).toBe('move');
      expect(deed.names).toEqual([{ kind: 'task', displayId: task.display_id }, { kind: 'project', name: 'storefront' }, { kind: 'project', name: 'mobile' }]);
      expect(verdictsOfYes(deed)).toEqual(['approved', 'approved']);
    });

    it('is asked about while its session is only starting, which its row does not say yet', async () => {
      const starting = new TaskRepository(sourceDb).create({ title: 'Starting', description: '', swimlane_id: sourceTodo.id });
      source.hasLiveOrStartingSession = (taskId) => taskId === starting.id;
      task = starting;
      approval.resolveDeedApproval.mockResolvedValue({ kind: 'unapproved', reply: 'Ask them.' });
      expect((await moves()).text).toBe('Ask them.');
      stays();
    });

    it('says before and after that the pull request link stays behind', async () => {
      const url = 'https://github.com/example/storefront/pull/12';
      new TaskRepository(sourceDb).update({ id: task.id, pr_number: 12, pr_url: url });
      expect((await moves()).text).toContain(`Its link to ${url} does not go with it.`);
      expect((approval.resolveDeedApproval.mock.calls[0][2] as ApprovalDeed).question).toContain(`Its link to ${url} does not go with it.`);
    });

    it('names the folder when another project is called the same', async () => {
      folderIfNameShared = 'C:\\Users\\dev\\second\\mobile';
      await moves();
      const deed = approval.resolveDeedApproval.mock.calls[0][2] as ApprovalDeed;
      expect(deed.question).toContain('to the project "mobile" at C:\\Users\\dev\\second\\mobile.');
      expect(deed.names).toContainEqual({ kind: 'folder', path: folderIfNameShared });
      expect(verdictsOfYes(deed)).toEqual(['approved', 'approved']);
    });

    it('is made again there and deleted here once they did', async () => {
      const { text, isError } = await moves();
      expect(isError).toBeUndefined();
      expect(text).toContain('Moved "Login fails"');
      expect(new TaskRepository(targetDb).list()).toMatchObject([{ title: 'Login fails', description: 'Steps', session_id: null, worktree_path: null, swimlane_id: targetTodo.id }]);
      expect(new TaskRepository(sourceDb).getById(task.id)).toBeUndefined();
      expect(source.onTaskDeleted).toHaveBeenCalledOnce();
    });

    it('is asked about again when it did more work while the answer was read', async () => {
      approval.resolveDeedApproval
        .mockImplementationOnce(async () => {
          current = { ...work, worktree: { ...work.worktree, commitsNotOnBase: 4 } as TaskRunningWork['worktree'] };
          return { kind: 'approved' };
        })
        .mockResolvedValueOnce({ kind: 'unapproved', reply: 'Ask about 4 commits.' });
      expect((await moves()).text).toBe('Ask about 4 commits.');
      stays();
    });

    it('stays when it is the caller\'s own, or the caller\'s user cannot be asked', async () => {
      expect((await moves(task.id)).text).toContain('the move would end your session');
      expect(approval.resolveDeedApproval).not.toHaveBeenCalled();
      approval.resolveDeedApproval.mockResolvedValue({ kind: 'refused' });
      expect((await moves()).text).toContain('ask for this move in a Command Terminal');
      stays();
    });

    it('keeps its agent and worktree when an attachment cannot be copied', async () => {
      const attachments = new AttachmentRepository(sourceDb);
      attachments.add(sourcePath, task.id, 'gone.txt', Buffer.from('data').toString('base64'), 'text/plain');
      fs.rmSync(attachments.list(task.id)[0].file_path, { force: true });
      expect((await moves()).text).toContain('gone.txt');
      stays();
    });
  });
});
