/**
 * The local artifact MCP handlers (#1370) on a real project database and a real
 * project folder: an agent's save lands as a version, the task's index follows,
 * the board is told, and every refusal says what to fix.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { handleArtifactList, handleArtifactRead, handleArtifactSave } from '../../src/main/agent/commands/artifact-commands';
import { localArtifactEvents } from '../../src/main/artifacts/local/local-artifact-service';
import type { CommandContext } from '../../src/main/agent/commands/types';
import type { LocalArtifactsChangedEvent, Task } from '../../src/shared/types';

function makeContext(db: Database.Database, projectPath: string, callerTaskId: string | undefined): CommandContext & { onTaskPrLinkChanged: ReturnType<typeof vi.fn> } {
  return {
    projectId: 'project-1',
    getProjectDb: () => db as unknown as ReturnType<CommandContext['getProjectDb']>,
    getProjectPath: () => projectPath,
    callerTaskId,
    onTaskCreated: vi.fn(),
    onTaskUpdated: vi.fn(),
    onTaskDeleted: vi.fn(),
    onTaskMove: vi.fn(async () => {}),
    onTasksReordered: vi.fn(),
    onSwimlaneUpdated: vi.fn(),
    onSwimlaneDeleted: vi.fn(),
    onBacklogChanged: vi.fn(),
    onLabelColorsChanged: vi.fn(),
    onTaskPrLinkChanged: vi.fn(),
  };
}

describe('local artifact MCP handlers', () => {
  let db: Database.Database;
  let root: string;
  let projectPath: string;
  let task: Task;
  let events: LocalArtifactsChangedEvent[];
  const listen = (event: LocalArtifactsChangedEvent): void => { events.push(event); };

  beforeEach(() => {
    db = new Database(':memory:');
    runProjectMigrations(db);
    const todo = new SwimlaneRepository(db).list().find((lane) => lane.role === 'todo');
    if (!todo) throw new Error('Seeded To Do swimlane not found');
    task = new TaskRepository(db).create({ title: 'Pricing page', description: '', swimlane_id: todo.id });
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-artifact-commands-'));
    projectPath = path.join(root, 'project');
    fs.mkdirSync(projectPath);
    events = [];
    localArtifactEvents.on('changed', listen);
  });

  afterEach(() => {
    localArtifactEvents.off('changed', listen);
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeCanvas(folderName: string, title: string): string {
    const folder = path.join(root, folderName);
    fs.mkdirSync(path.join(folder, 'boards'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'boards', 'pricing.html'), `<h1>${title}</h1>`);
    fs.writeFileSync(path.join(folder, 'canvas.json'), JSON.stringify({
      boards: [{ file: 'boards/pricing.html', title, width: 1280, options: [{ label: '1' }, { label: '2', recommended: true }] }],
    }));
    return folder;
  }

  it('saves a canvas as v1, then v2, keeps the task index in step and tells the board', async () => {
    const context = makeContext(db, projectPath, task.id);
    const first = await handleArtifactSave({ path: writeCanvas('draft-1', 'Pricing'), name: 'Pricing page' }, context);
    expect(first.success).toBe(true);
    expect(first.message).toContain('new canvas, v1');
    expect(first.message).toContain('was not published');
    const artifactId = (first.data as { artifactId: string }).artifactId;

    const second = await handleArtifactSave({ path: writeCanvas('draft-2', 'Pricing v2'), artifactId }, context);
    expect(second.success).toBe(true);
    expect(second.message).toContain('Saved v2 of "Pricing page"');

    const stored = new TaskRepository(db).getById(task.id);
    expect(stored?.local_artifacts).toEqual([
      expect.objectContaining({ id: artifactId, name: 'Pricing page', kind: 'canvas', latestVersion: 2, originalKind: null }),
    ]);
    expect(context.onTaskPrLinkChanged).toHaveBeenCalledTimes(2);
    expect(events.map((event) => event.version)).toEqual([1, 2]);
    expect(events[0]).toMatchObject({ projectId: 'project-1', taskId: task.id, artifactId });

    const savedBoard = path.join(projectPath, '.kangentic', 'artifacts', task.id, artifactId, 'v2', 'boards', 'pricing.html');
    expect(fs.readFileSync(savedBoard, 'utf8')).toBe('<h1>Pricing v2</h1>');
  });

  it('saves a single HTML file as a page', async () => {
    const file = path.join(root, 'page.html');
    fs.writeFileSync(file, '<p>hello</p>');
    const answer = await handleArtifactSave({ path: file, name: 'Landing' }, makeContext(db, projectPath, task.id));
    expect(answer.success).toBe(true);
    expect(answer.message).toContain('new page, v1');
  });

  it('lists and reads what was saved, and refuses a version that is not there', async () => {
    const context = makeContext(db, projectPath, task.id);
    const saved = await handleArtifactSave({ path: writeCanvas('draft', 'Pricing'), name: 'Pricing page' }, context);
    const artifactId = (saved.data as { artifactId: string }).artifactId;

    const list = await handleArtifactList({}, context);
    expect(list.success).toBe(true);
    expect(list.message).toContain(`${artifactId}: "Pricing page" (canvas), v1`);

    const read = await handleArtifactRead({ artifactId }, context);
    expect(read.success).toBe(true);
    expect(read.message).toContain('boards/pricing.html: "Pricing", 1280px wide');
    expect((read.data as { folder: string }).folder).toBe(path.join(projectPath, '.kangentic', 'artifacts', task.id, artifactId, 'v1'));

    const missing = await handleArtifactRead({ artifactId, version: 9 }, context);
    expect(missing.success).toBe(false);
    expect(missing.error).toContain('has no v9');
  });

  it('names the task by id when the caller has none, and refuses when neither is given', async () => {
    const noTask = makeContext(db, projectPath, undefined);
    const refused = await handleArtifactSave({ path: writeCanvas('draft', 'Pricing'), name: 'Pricing page' }, noTask);
    expect(refused.success).toBe(false);
    expect(refused.error).toContain('Pass taskId');

    const named = await handleArtifactSave({ path: writeCanvas('draft-2', 'Pricing'), name: 'Pricing page', taskId: `#${task.display_id}` }, noTask);
    expect(named.success).toBe(true);
  });

  it('says what to fix for a missing name, an unknown id, a non-HTML file and a canvas missing a board', async () => {
    const context = makeContext(db, projectPath, task.id);
    const noName = await handleArtifactSave({ path: writeCanvas('draft', 'Pricing') }, context);
    expect(noName.error).toContain('needs a name');

    const unknown = await handleArtifactSave({ path: writeCanvas('draft-2', 'Pricing'), artifactId: 'zzzzzzzzzzzz' }, context);
    expect(unknown.success).toBe(false);
    expect(unknown.error).toContain('kangentic_artifact_list');

    const text = path.join(root, 'notes.txt');
    fs.writeFileSync(text, 'hello');
    const notHtml = await handleArtifactSave({ path: text, name: 'Notes' }, context);
    expect(notHtml.error).toContain('not an .html file');

    const broken = writeCanvas('broken', 'Pricing');
    fs.rmSync(path.join(broken, 'boards', 'pricing.html'));
    const missingBoard = await handleArtifactSave({ path: broken, name: 'Broken' }, context);
    expect(missingBoard.success).toBe(false);
    expect(missingBoard.error).toContain('boards/pricing.html');

    expect(events).toEqual([]);
  });

  it('still succeeds, and still tells the board, when the index write fails after the version is saved', async () => {
    const context = makeContext(db, projectPath, task.id);
    const failingWrite = vi.spyOn(TaskRepository.prototype, 'setLocalArtifacts').mockImplementation(() => {
      throw new Error('index write failed');
    });
    try {
      const answer = await handleArtifactSave({ path: writeCanvas('draft', 'Pricing'), name: 'Pricing page' }, context);
      expect(failingWrite).toHaveBeenCalled();
      expect(answer.success).toBe(true);
      const artifactId = (answer.data as { artifactId: string }).artifactId;
      expect(events).toEqual([expect.objectContaining({ projectId: 'project-1', taskId: task.id, artifactId, version: 1 })]);
      const savedBoard = path.join(projectPath, '.kangentic', 'artifacts', task.id, artifactId, 'v1', 'boards', 'pricing.html');
      expect(fs.existsSync(savedBoard)).toBe(true);
    } finally {
      failingWrite.mockRestore();
    }
  });

  it('lists a task with no artifacts as an empty answer, not an error', async () => {
    const answer = await handleArtifactList({}, makeContext(db, projectPath, task.id));
    expect(answer.success).toBe(true);
    expect(answer.message).toContain('has no local artifacts');
    expect((answer.data as { artifacts: unknown[] }).artifacts).toEqual([]);
  });

  it('reads the newest version by default, and refuses the Original and a version that are not there', async () => {
    const context = makeContext(db, projectPath, task.id);
    const first = await handleArtifactSave({ path: writeCanvas('draft-1', 'Pricing'), name: 'Pricing page' }, context);
    const artifactId = (first.data as { artifactId: string }).artifactId;
    await handleArtifactSave({ path: writeCanvas('draft-2', 'Pricing v2'), artifactId }, context);

    const newest = await handleArtifactRead({ artifactId }, context);
    expect(newest.success).toBe(true);
    expect((newest.data as { version: number }).version).toBe(2);
    expect((newest.data as { folder: string }).folder).toBe(path.join(projectPath, '.kangentic', 'artifacts', task.id, artifactId, 'v2'));

    const noOriginal = await handleArtifactRead({ artifactId, version: 'original' }, context);
    expect(noOriginal.success).toBe(false);
    expect(noOriginal.error).toContain('has no Original');

    const missing = await handleArtifactRead({ artifactId, version: 3 }, context);
    expect(missing.success).toBe(false);
    expect(missing.error).toContain('has no v3');
    expect(missing.error).toContain('v1');
    expect(missing.error).toContain('v2');
  });
});
