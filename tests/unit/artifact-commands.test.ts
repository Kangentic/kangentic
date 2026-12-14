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
import { handleArtifactDelete, handleArtifactList, handleArtifactOpen, handleArtifactOriginal, handleArtifactPicture, handleArtifactRead, handleArtifactRename, handleArtifactSave, localArtifactsMoveRefusal, MAX_CARD_NAME_LENGTH } from '../../src/main/agent/commands/artifact-commands';
import { artifactPicture, PictureSelectorMiss } from '../../src/main/artifacts/local/artifact-still';
import { LocalArtifactRefusal, LocalArtifactStore } from '../../src/main/artifacts/local/local-artifact-store';
import { drawingsFsFor, localArtifactEvents } from '../../src/main/artifacts/local/local-artifact-service';
import { localArtifactFs } from '../../src/main/artifacts/local/artifact-fs';
import { closeArtifactBuild } from '../../src/main/artifacts/local/artifact-builds';
import { linkBoardManifest } from '../../src/main/artifacts/local/artifact-originals';
import { MAX_BOARD_TITLE_LENGTH } from '../../src/shared/artifacts/canvas-manifest';
import { agentPathsForProject } from '../../src/main/remote/host-paths';
import type { CommandContext } from '../../src/main/agent/commands/types';
import type { LocalArtifactsChangedEvent, Task } from '../../src/shared/types';

// The picture is drawn in a hidden Electron page; here it is a stand-in whose calls are read back.
vi.mock('../../src/main/artifacts/local/artifact-still', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/artifacts/local/artifact-still')>(),
  artifactPicture: vi.fn(),
}));
vi.mock('../../src/main/artifacts/local/artifact-actions', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/artifacts/local/artifact-actions')>(),
  servedViewerUrl: vi.fn(async () => (query: Record<string, string>) => `http://127.0.0.1/viewer?${new URLSearchParams(query)}`),
}));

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
  let todoLaneId: string;
  let doneLaneId: string;
  let events: LocalArtifactsChangedEvent[];
  const listen = (event: LocalArtifactsChangedEvent): void => { events.push(event); };

  beforeEach(() => {
    db = new Database(':memory:');
    runProjectMigrations(db);
    const lanes = new SwimlaneRepository(db).list();
    const todo = lanes.find((lane) => lane.role === 'todo');
    const done = lanes.find((lane) => lane.role === 'done');
    // An agent saves from a column that runs one.
    const agentLane = lanes.find((lane) => lane.role !== 'todo' && lane.role !== 'done');
    if (!todo || !done || !agentLane) throw new Error('Seeded swimlanes not found');
    todoLaneId = todo.id;
    doneLaneId = done.id;
    task = new TaskRepository(db).create({ title: 'Pricing page', description: '', swimlane_id: agentLane.id });
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-artifact-commands-'));
    projectPath = path.join(root, 'project');
    fs.mkdirSync(projectPath);
    events = [];
    localArtifactEvents.on('changed', listen);
  });

  afterEach(() => {
    localArtifactEvents.off('changed', listen);
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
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

  it('makes one version per turn: a save in the turn that already saved replaces it, the next turn adds one', async () => {
    let turnStartedAt = 1000;
    const context: CommandContext = { ...makeContext(db, projectPath, task.id), callerSessionId: 'session-a', getSessionTurnStartedAt: () => turnStartedAt };
    const first = await handleArtifactSave({ path: writeCanvas('turn-1a', 'Draft'), name: 'Pricing page' }, context);
    const artifactId = (first.data as { artifactId: string }).artifactId;
    expect(first.message).toContain('Until your turn ends');

    const again = await handleArtifactSave({ path: writeCanvas('turn-1b', 'Finished'), artifactId }, context);
    expect(again.message).toContain('Saved over v1 of "Pricing page"');
    expect((again.data as { version: number }).version).toBe(1);
    const board = (version: number) => path.join(projectPath, '.kangentic', 'artifacts', task.id, artifactId, `v${version}`, 'boards', 'pricing.html');
    expect(fs.readFileSync(board(1), 'utf8')).toBe('<h1>Finished</h1>');
    // The board hears each save, so the view follows the build.
    expect(events.map((event) => event.version)).toEqual([1, 1]);

    turnStartedAt = 2000;
    const nextTurn = await handleArtifactSave({ path: writeCanvas('turn-2', 'Second build'), artifactId }, context);
    expect(nextTurn.message).toContain('Saved v2 of "Pricing page"');
    expect(fs.readFileSync(board(1), 'utf8')).toBe('<h1>Finished</h1>');
    expect(fs.readFileSync(board(2), 'utf8')).toBe('<h1>Second build</h1>');
  });

  it('makes a new version when the owner\'s notes close the build while the save copies its files', async () => {
    const context: CommandContext = { ...makeContext(db, projectPath, task.id), callerSessionId: 'session-a', getSessionTurnStartedAt: () => 1000 };
    const first = await handleArtifactSave({ path: writeCanvas('copy-1', 'Draft'), name: 'Pricing page' }, context);
    const artifactId = (first.data as { artifactId: string }).artifactId;
    // The store reads the artifact as it stages the copy: the notes land then.
    const realGet = LocalArtifactStore.prototype.get;
    let notesSent = false;
    const get = vi.spyOn(LocalArtifactStore.prototype, 'get').mockImplementation(function (this: LocalArtifactStore, ...args) {
      if (!notesSent) {
        notesSent = true;
        closeArtifactBuild('project-1', task.id, artifactId);
      }
      return realGet.apply(this, args);
    });
    try {
      const during = await handleArtifactSave({ path: writeCanvas('copy-2', 'After the notes'), artifactId }, context);
      expect((during.data as { version: number }).version).toBe(2);
    } finally {
      get.mockRestore();
    }
    const board = (version: number) => path.join(projectPath, '.kangentic', 'artifacts', task.id, artifactId, `v${version}`, 'boards', 'pricing.html');
    // The version the notes were written on is left as it was.
    expect(fs.readFileSync(board(1), 'utf8')).toBe('<h1>Draft</h1>');
  });

  it('opens the task\'s Artifacts view on its first artifact only, and keeps the rest of the window\'s saved state', async () => {
    const tasks = new TaskRepository(db);
    const context = makeContext(db, projectPath, task.id);
    const savedView = () => JSON.parse(tasks.getById(task.id)?.detail_view_state ?? 'null') as unknown;
    tasks.setDetailViewState(task.id, JSON.stringify({ dividerRatio: 0.4, changesOpen: true, browserOpen: true }));

    const first = await handleArtifactSave({ path: writeCanvas('first', 'Pricing'), name: 'Pricing page' }, context);
    const artifactId = (first.data as { artifactId: string }).artifactId;
    expect(events[0].opens).toBe(true);
    expect(savedView()).toEqual({ dividerRatio: 0.4, artifactsOpen: true, artifactsSelected: artifactId });

    // Hidden since: neither a new version nor a second artifact opens it again.
    tasks.setDetailViewState(task.id, JSON.stringify({ dividerRatio: 0.4 }));
    await handleArtifactSave({ path: writeCanvas('again', 'Pricing v2'), artifactId }, context);
    await handleArtifactSave({ path: writeCanvas('second', 'Checkout'), name: 'Checkout' }, context);
    expect(events.map((event) => event.opens)).toEqual([true, undefined, undefined]);
    expect(savedView()).toEqual({ dividerRatio: 0.4 });
  });

  it('opens nothing for a To Do task\'s first artifact, now or on its next open', async () => {
    const tasks = new TaskRepository(db);
    const todoTask = tasks.create({ title: 'Unstarted', description: '', swimlane_id: todoLaneId });
    tasks.setDetailViewState(todoTask.id, JSON.stringify({ dividerRatio: 0.4 }));
    const answer = await handleArtifactSave({ path: writeCanvas('todo', 'Pricing'), name: 'Pricing page' }, makeContext(db, projectPath, todoTask.id));
    expect(answer.success).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0].opens).toBeUndefined();
    expect(tasks.getById(todoTask.id)?.detail_view_state).toBe(JSON.stringify({ dividerRatio: 0.4 }));
  });

  it('opens a window that has no saved state, and leaves one that does not parse alone', async () => {
    const tasks = new TaskRepository(db);
    const answer = await handleArtifactSave({ path: writeCanvas('draft', 'Pricing'), name: 'Pricing' }, makeContext(db, projectPath, task.id));
    expect(tasks.getById(task.id)?.detail_view_state).toBe(JSON.stringify({ artifactsOpen: true, artifactsSelected: (answer.data as { artifactId: string }).artifactId }));

    const other = tasks.create({ title: 'Other', description: '', swimlane_id: task.swimlane_id });
    tasks.setDetailViewState(other.id, '{not json');
    await handleArtifactSave({ path: writeCanvas('other', 'Other'), name: 'Other' }, makeContext(db, projectPath, other.id));
    expect(tasks.getById(other.id)?.detail_view_state).toBe('{not json');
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

  it('says what to fix for a missing name, an unknown id and a canvas missing a board', async () => {
    const context = makeContext(db, projectPath, task.id);
    const noName = await handleArtifactSave({ path: writeCanvas('draft', 'Pricing') }, context);
    expect(noName.error).toContain('needs a name');

    const unknown = await handleArtifactSave({ path: writeCanvas('draft-2', 'Pricing'), artifactId: 'zzzzzzzzzzzz' }, context);
    expect(unknown.success).toBe(false);
    expect(unknown.error).toContain('kangentic_artifact_list');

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

  it('refuses a version given as text instead of reading the latest one', async () => {
    const context = makeContext(db, projectPath, task.id);
    const saved = await handleArtifactSave({ path: writeCanvas('draft', 'Pricing'), name: 'Pricing page' }, context);
    const artifactId = (saved.data as { artifactId: string }).artifactId;

    for (const version of ['2', '1', 'latest', true, {}]) {
      const answer = await handleArtifactRead({ artifactId, version }, context);
      expect(answer.success, `version ${JSON.stringify(version)}`).toBe(false);
      expect(answer.error).toContain('version number');
    }
    // Control: omitting it, or passing null, still reads the latest.
    expect((await handleArtifactRead({ artifactId }, context)).success).toBe(true);
    expect((await handleArtifactRead({ artifactId, version: null }, context)).success).toBe(true);
  });

  describe('handleArtifactOriginal', () => {
    const CAPTURED = {
      name: 'Pricing', kind: 'web' as const, url: 'http://localhost:3000/pricing', captured: true as const,
      files: [{ path: 'index.html', bytes: Buffer.from('<h1>The real page</h1>') }],
    };

    it('saves the page its pane showed, names where to draw, and the next save builds v1 on it', async () => {
      const context: CommandContext = { ...makeContext(db, projectPath, task.id), capturedOriginal: CAPTURED };
      const answer = await handleArtifactOriginal({}, context);
      expect(answer.success).toBe(true);
      const { artifactId, folder, drawingFolder } = answer.data as { artifactId: string; folder: string; drawingFolder: string };
      expect(fs.readFileSync(path.join(folder, 'index.html'), 'utf8')).toBe('<h1>The real page</h1>');
      expect(drawingFolder).toBe(path.join(projectPath, '.kangentic', 'drawings', task.id));
      // The answer is all an agent reads, so both folders and the id are in it.
      for (const value of [artifactId, folder, drawingFolder]) expect(answer.message).toContain(value);
      expect(events).toEqual([{ projectId: 'project-1', taskId: task.id, artifactId, version: null, opens: true }]);

      fs.cpSync(folder, drawingFolder, { recursive: true });
      fs.writeFileSync(path.join(drawingFolder, 'index.html'), '<h1>Changed</h1>');
      const saved = await handleArtifactSave({ path: drawingFolder, artifactId }, context);
      expect(saved.message).toContain('v1');
      expect(new TaskRepository(db).getById(task.id)?.local_artifacts).toEqual([
        expect.objectContaining({ id: artifactId, name: 'Pricing', originalKind: 'web', latestVersion: 1 }),
      ]);
    });

    it('draws in the task\'s worktree when it has one', async () => {
      const worktree = path.join(projectPath, '.kangentic', 'worktrees', '7');
      new TaskRepository(db).update({ id: task.id, worktree_path: worktree });
      const answer = await handleArtifactOriginal({}, { ...makeContext(db, projectPath, task.id), capturedOriginal: CAPTURED });
      expect((answer.data as { drawingFolder: string }).drawingFolder).toBe(path.join(worktree, '.kangentic', 'drawings', task.id));
    });

    it('saves a screenshot under its own name or the one given, and refuses any other file', async () => {
      const context = makeContext(db, projectPath, task.id);
      const picture = path.join(root, 'home-screen.png');
      fs.writeFileSync(picture, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const answer = await handleArtifactOriginal({ path: picture }, context);
      expect(answer.message).toContain('"home-screen"');
      expect(fs.existsSync(path.join((answer.data as { folder: string }).folder, 'home-screen.png'))).toBe(true);
      expect((await handleArtifactOriginal({ path: picture, name: 'Home' }, context)).message).toContain('"Home"');

      const page = path.join(root, 'page.html');
      fs.writeFileSync(page, '<p>hello</p>');
      const refused = await handleArtifactOriginal({ path: page }, context);
      expect(refused.error).toContain('screenshot of the app');
      expect((await handleArtifactOriginal({}, context)).error).toContain('Browser pane');
    });

    it('asks for a short card name in place of a long page heading, and saves nothing until it has one', async () => {
      const heading = 'Issues and artifacts on Agents cards, a draft for review';
      const context: CommandContext = { ...makeContext(db, projectPath, task.id), capturedOriginal: { ...CAPTURED, name: heading } };
      const untitled = await handleArtifactOriginal({}, context);
      expect(untitled.success).toBe(false);
      expect(untitled.error).toContain('too long for the card');
      expect(untitled.error).toContain('Pass name.');
      const named = await handleArtifactOriginal({ name: heading }, context);
      expect(named.error).toContain(`${MAX_CARD_NAME_LENGTH} characters at most`);
      expect(named.error).not.toContain('Pass name.');
      const save = await handleArtifactSave({ path: writeCanvas('long', 'Pricing'), name: heading }, context);
      expect(save.error).toContain('too long for the card');
      expect(new TaskRepository(db).getById(task.id)?.local_artifacts ?? []).toEqual([]);

      // Control: the same calls with a short name save.
      expect((await handleArtifactOriginal({ name: 'Card links review' }, context)).success).toBe(true);
      expect((await handleArtifactSave({ path: writeCanvas('short', 'Pricing'), name: 'Card links review' }, context)).success).toBe(true);
    });

    describe('with artifactId: another screen of a canvas the agent already has (#1448)', () => {
      // The manifest is the pane capture's own producer's (pane-original.ts), so a drift in its shape fails here.
      const CAPTURED_SCREEN = {
        ...CAPTURED,
        name: 'Checkout',
        files: [
          { path: 'index.html', bytes: Buffer.from('<h1>The checkout page</h1>') },
          linkBoardManifest('Checkout', 1440),
        ],
      };

      async function savedCanvas(context: CommandContext): Promise<string> {
        const saved = await handleArtifactSave({ path: writeCanvas('first-screen', 'Pricing'), name: 'Pricing page' }, context);
        events.length = 0;
        return (saved.data as { artifactId: string }).artifactId;
      }

      it('writes the pane\'s page into the drawing folder as a board file, and makes no artifact', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), capturedOriginal: CAPTURED_SCREEN };
        const artifactId = await savedCanvas(context);
        const answer = await handleArtifactOriginal({ artifactId, name: 'Checkout page' }, context);
        expect(answer.success).toBe(true);
        const drawingFolder = path.join(projectPath, '.kangentic', 'drawings', task.id);
        const data = answer.data as { artifactId: string; file: string; drawingFolder: string; board: unknown; location: string };
        expect(data).toEqual({
          artifactId,
          file: path.join(drawingFolder, 'checkout-page.html'),
          drawingFolder,
          board: { file: 'checkout-page.html', title: 'Checkout page', width: 1440 },
          location: 'local',
        });
        expect(fs.readFileSync(data.file, 'utf8')).toBe('<h1>The checkout page</h1>');
        // The capture's own one-board manifest is not written: the agent's canvas.json is the list.
        expect(fs.readdirSync(drawingFolder)).toEqual(['checkout-page.html']);
        // The answer is all an agent reads: the file, the folder, the entry to add and the id to save with.
        for (const value of [data.file, drawingFolder, JSON.stringify(data.board), artifactId]) expect(answer.message).toContain(value);

        expect((await new LocalArtifactStore(localArtifactFs(projectPath)).list(task.id)).map((artifact) => artifact.id)).toEqual([artifactId]);
        expect(new TaskRepository(db).getById(task.id)?.local_artifacts).toHaveLength(1);
        expect(events).toEqual([]);
      });

      it('names the file after the page\'s own title when no name is given, in the task\'s worktree when it has one', async () => {
        const worktree = path.join(projectPath, '.kangentic', 'worktrees', '7');
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), capturedOriginal: CAPTURED_SCREEN };
        const artifactId = await savedCanvas(context);
        new TaskRepository(db).update({ id: task.id, worktree_path: worktree });
        const answer = await handleArtifactOriginal({ artifactId }, context);
        expect((answer.data as { file: string }).file).toBe(path.join(worktree, '.kangentic', 'drawings', task.id, 'checkout.html'));
      });

      it('refuses a file name the drawing already has, a path, an artifact the task lacks and a pane with no page', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), capturedOriginal: CAPTURED_SCREEN };
        const artifactId = await savedCanvas(context);
        const drawingFolder = path.join(projectPath, '.kangentic', 'drawings', task.id);
        fs.mkdirSync(drawingFolder, { recursive: true });
        fs.writeFileSync(path.join(drawingFolder, 'Checkout.html'), '<h1>Drawn already</h1>');

        const taken = await handleArtifactOriginal({ artifactId }, context);
        expect(taken.error).toContain('already has checkout.html');
        expect(fs.readFileSync(path.join(drawingFolder, 'Checkout.html'), 'utf8')).toBe('<h1>Drawn already</h1>');

        const picture = path.join(root, 'shot.png');
        fs.writeFileSync(picture, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        expect((await handleArtifactOriginal({ artifactId, path: picture }, context)).error).toContain('takes no path');
        expect((await handleArtifactOriginal({ artifactId: 'abcdefghijkl' }, context)).error).toContain('has no artifact abcdefghijkl');
        expect((await handleArtifactOriginal({ artifactId }, makeContext(db, projectPath, task.id))).error).toContain('Browser pane');
        expect(fs.readdirSync(drawingFolder)).toEqual(['Checkout.html']);
        expect(new TaskRepository(db).getById(task.id)?.local_artifacts).toHaveLength(1);
      });

      it('names the file from the title: screen for a title with no Latin letter, and a stem of 60 characters with no trailing dash', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), capturedOriginal: CAPTURED_SCREEN };
        const artifactId = await savedCanvas(context);
        const japanese = await handleArtifactOriginal({ artifactId, name: 'チェックアウト' }, context);
        expect((japanese.data as { board: { file: string } }).board.file).toBe('screen.html');

        // The 60th character is the separator, so the cut leaves a dash that must go. 70 < MAX_BOARD_TITLE_LENGTH, so the title cut leaves it whole.
        const title = `${'a'.repeat(59)} ${'b'.repeat(10)}`;
        expect(title).toHaveLength(70);
        expect(title.length).toBeLessThan(MAX_BOARD_TITLE_LENGTH);
        const long = await handleArtifactOriginal({ artifactId, name: title }, context);
        const file = (long.data as { board: { file: string } }).board.file;
        expect(file).toBe(`${'a'.repeat(59)}.html`);
        expect(file.replace(/\.html$/, '').length).toBeLessThanOrEqual(60);

        // No dash to trim: a title of one long word is cut at 60 exactly.
        const word = await handleArtifactOriginal({ artifactId, name: 'c'.repeat(100) }, context);
        expect((word.data as { board: { file: string } }).board.file).toBe(`${'c'.repeat(60)}.html`);
      });

      it('cuts a captured page\'s own long title to the board title limit and does not refuse it as a card name', async () => {
        const heading = 'Checkout '.repeat(30);
        expect(heading.length).toBeGreaterThan(MAX_BOARD_TITLE_LENGTH);
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), capturedOriginal: { ...CAPTURED_SCREEN, name: heading } };
        const artifactId = await savedCanvas(context);
        const answer = await handleArtifactOriginal({ artifactId }, context);
        expect(answer.success).toBe(true);
        expect((answer.data as { board: { title: string } }).board.title).toHaveLength(MAX_BOARD_TITLE_LENGTH);
        expect((answer.data as { board: { title: string } }).board.title).toBe(heading.slice(0, MAX_BOARD_TITLE_LENGTH));
      });

      it('rejects, writing nothing, when the capture came without its width', async () => {
        const withoutWidth = { ...CAPTURED_SCREEN, files: CAPTURED_SCREEN.files.filter((file) => file.path !== 'canvas.json') };
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), capturedOriginal: withoutWidth };
        const artifactId = await savedCanvas(context);
        await expect(handleArtifactOriginal({ artifactId }, context)).rejects.toThrow('without its page or its width');
        expect(fs.existsSync(path.join(projectPath, '.kangentic', 'drawings', task.id))).toBe(false);
      });

      it('writes a remote project\'s board file on the host, through the host access, and answers with host paths', async () => {
        const shellFolder = path.join(root, 'shell');
        const commands: Array<{ file: string; args: string[]; stdin?: string }> = [];
        const runCommand = vi.fn(async (request: { file: string; args: string[]; stdin?: string }) => {
          commands.push(request);
          // The folder listing finds no board file yet; every other script (the write) succeeds.
          const listing = request.args[2] === 'kangentic-artifacts';
          return { code: 0, stdout: listing ? 'KG:missing\n' : 'KG:ok\n', stderr: '', timedOut: false };
        });
        const context: CommandContext = {
          ...makeContext(db, shellFolder, task.id),
          capturedOriginal: CAPTURED_SCREEN,
          agentPaths: () => agentPathsForProject({ path: shellFolder, remote: { hostId: 'host-1', path: '/home/dev/app' } as never }),
          hostAccess: () => ({ runCommand }) as never,
        };
        const get = vi.spyOn(LocalArtifactStore.prototype, 'get').mockResolvedValue({ id: 'abcdefghijkl', name: 'Pricing page' } as never);
        try {
          const answer = await handleArtifactOriginal({ artifactId: 'abcdefghijkl', name: 'Checkout page' }, context);
          expect(answer.success).toBe(true);
          const drawingFolder = `/home/dev/app/.kangentic/drawings/${task.id}`;
          expect(answer.data).toEqual({
            artifactId: 'abcdefghijkl',
            file: `${drawingFolder}/checkout-page.html`,
            drawingFolder,
            board: { file: 'checkout-page.html', title: 'Checkout page', width: 1440 },
            location: 'host',
          });
          expect(answer.message).not.toContain(shellFolder);
          // The bytes went to the host as a base64 chunk for that path, and nothing was written on this disk.
          const written = commands.find((request) => request.args.includes(`${drawingFolder}/checkout-page.html`) && request.args.includes('first'));
          expect(Buffer.from(written?.stdin ?? '', 'base64').toString('utf8')).toBe('<h1>The checkout page</h1>');
          expect(fs.existsSync(shellFolder)).toBe(false);
        } finally {
          get.mockRestore();
        }
      });

      it('roots a remote project\'s drawings on the host, in the folder the agent draws in there', () => {
        const shellFolder = path.join(root, 'shell');
        const agentPaths = agentPathsForProject({ path: shellFolder, remote: { hostId: 'host-1', path: '/home/dev/app' } as never });
        const place = { projectPath: shellFolder, agentPaths, hostAccess: () => ({}) as never };
        const drawings = drawingsFsFor(place, path.join(shellFolder, '.kangentic', 'worktrees', '7'));
        expect(drawings.location).toBe('host');
        expect(drawings.root).toBe('/home/dev/app/.kangentic/worktrees/7/.kangentic/drawings');
        expect(drawingsFsFor(place, shellFolder).root).toBe('/home/dev/app/.kangentic/drawings');
        // A host that is gone is refused, never answered from this computer's stand-in folder.
        expect(() => drawingsFsFor({ ...place, hostAccess: () => null }, shellFolder)).toThrow(LocalArtifactRefusal);
      });
    });

    it('reads a remote project\'s screenshot on the host and answers with the host\'s folders', async () => {
      const shellFolder = path.join(root, 'shell');
      const requested: string[] = [];
      const context: CommandContext = {
        ...makeContext(db, shellFolder, task.id),
        agentPaths: () => agentPathsForProject({ path: shellFolder, remote: { hostId: 'host-1', path: '/home/dev/app' } as never }),
        hostAccess: () => ({
          runCommand: async (request: { args: string[] }) => {
            requested.push(...request.args);
            return { code: 0, stdout: 'KG:missing\n', stderr: '', timedOut: false };
          },
        }) as never,
      };
      const missing = await handleArtifactOriginal({ path: '/home/dev/shot.png' }, context);
      expect(missing.error).toContain('Nothing is at /home/dev/shot.png on the host');
      expect(requested).toContain('/home/dev/shot.png');

      const saveOriginal = vi.spyOn(LocalArtifactStore.prototype, 'saveOriginal').mockImplementation(async (input) => ({ id: 'abcdefghijkl', name: input.name }) as never);
      try {
        const answer = await handleArtifactOriginal({}, { ...context, capturedOriginal: CAPTURED });
        expect(answer.message).toContain(`/home/dev/app/.kangentic/artifacts/${task.id}/abcdefghijkl/original`);
        expect(answer.message).toContain(`/home/dev/app/.kangentic/drawings/${task.id}`);
        expect(answer.message).not.toContain(shellFolder);
        expect((answer.data as { location: string }).location).toBe('host');
      } finally {
        saveOriginal.mockRestore();
      }
    });
  });

  describe('localArtifactsMoveRefusal', () => {
    it('refuses a task whose folder holds an artifact even when its index is empty', async () => {
      const context = makeContext(db, projectPath, task.id);
      await handleArtifactSave({ path: writeCanvas('draft', 'Pricing'), name: 'Pricing page' }, context);
      // The index lags a refresh that failed after a save; the disk still has the artifact.
      new TaskRepository(db).setLocalArtifacts(task.id, []);
      expect(new TaskRepository(db).getById(task.id)?.local_artifacts).toEqual([]);

      const answer = await localArtifactsMoveRefusal(task.id, context);
      expect(answer).toContain(`Task #${task.display_id} has local artifacts`);
      expect(await localArtifactsMoveRefusal(`#${task.display_id}`, context)).toBe(answer);
    });

    it('answers null for a task with no artifacts and for an unknown task', async () => {
      const context = makeContext(db, projectPath, task.id);
      expect(await localArtifactsMoveRefusal(task.id, context)).toBeNull();
      expect(await localArtifactsMoveRefusal('00000000-0000-4000-8000-000000000000', context)).toBeNull();
    });

    it('says the artifacts could not be checked when the store refuses', async () => {
      const refusingList = vi.spyOn(LocalArtifactStore.prototype, 'list').mockRejectedValue(new LocalArtifactRefusal('The host is not available.'));
      try {
        const answer = await localArtifactsMoveRefusal(task.id, makeContext(db, projectPath, task.id));
        expect(answer).toContain('could not be checked');
        expect(answer).toContain('The host is not available.');
      } finally {
        refusingList.mockRestore();
      }
    });
  });
  describe('picture, rename, delete and open', () => {
    async function savedCanvas(context: CommandContext, versions = 1): Promise<string> {
      const first = await handleArtifactSave({ path: writeCanvas('draft-1', 'Pricing'), name: 'Pricing page' }, context);
      const artifactId = (first.data as { artifactId: string }).artifactId;
      for (let index = 2; index <= versions; index += 1) await handleArtifactSave({ path: writeCanvas(`draft-${index}`, `Pricing ${index}`), artifactId }, context);
      return artifactId;
    }

    it('writes the picture through the caller\'s capture hook, passing the board and the selector', async () => {
      const png = Buffer.from('png-bytes');
      vi.mocked(artifactPicture).mockResolvedValueOnce({ toPNG: () => png, getSize: () => ({ width: 1280, height: 640 }) } as unknown as Awaited<ReturnType<typeof artifactPicture>>);
      const savePicture = vi.fn(async (bytes: Buffer) => ({ filePath: '/work/.kangentic/captures/s/artifact-1.png', fileUri: 'file:///work', bytes: bytes.byteLength, location: 'local' as const }));
      const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture };
      const artifactId = await savedCanvas(context);

      const answer = await handleArtifactPicture({ artifactId, selector: '#plans' }, context);
      expect(answer.success).toBe(true);
      expect(answer.message).toContain('/work/.kangentic/captures/s/artifact-1.png');
      expect(answer.message).toContain('board 0 "Pricing"');
      expect(answer.data).toMatchObject({ filePath: '/work/.kangentic/captures/s/artifact-1.png', location: 'local', width: 1280, height: 640 });
      expect(savePicture).toHaveBeenCalledWith(png);
      expect(vi.mocked(artifactPicture).mock.calls[0]?.slice(2)).toEqual([1, 0, { selector: '#plans' }]);
    });

    it('refuses a board past the canvas, both a crop and a selector, a missing selector, and a connection with no capture folder', async () => {
      const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn() };
      const artifactId = await savedCanvas(context);
      expect((await handleArtifactPicture({ artifactId, board: 1 }, context)).error).toContain('has 1 board');
      expect((await handleArtifactPicture({ artifactId, selector: 'h1', crop: { x: 0, y: 0, width: 5, height: 5 } }, context)).error).toContain('not both');
      vi.mocked(artifactPicture).mockRejectedValueOnce(new PictureSelectorMiss('missing'));
      expect((await handleArtifactPicture({ artifactId, selector: '.gone' }, context)).error).toContain('Nothing on the board matches');
      expect((await handleArtifactPicture({ artifactId }, makeContext(db, projectPath, task.id))).error).toContain('cannot save pictures');
    });

    it('renames without a new version, and refuses a name too long for the card', async () => {
      const context = makeContext(db, projectPath, task.id);
      const artifactId = await savedCanvas(context);
      const renamed = await handleArtifactRename({ artifactId, name: 'Plans review' }, context);
      expect(renamed.success).toBe(true);
      const stored = new TaskRepository(db).getById(task.id)?.local_artifacts?.[0];
      expect(stored).toMatchObject({ name: 'Plans review', latestVersion: 1 });
      expect((await handleArtifactRename({ artifactId, name: 'x'.repeat(MAX_CARD_NAME_LENGTH + 1) }, context)).error).toContain('too long');
    });

    it('deletes one version, the versions before one, then the whole artifact, and refuses the last version alone', async () => {
      const context = makeContext(db, projectPath, task.id);
      const artifactId = await savedCanvas(context, 4);
      expect((await handleArtifactDelete({ artifactId, version: 2 }, context)).data).toMatchObject({ deleted: [2] });
      expect((await handleArtifactDelete({ artifactId, olderThan: 4 }, context)).data).toMatchObject({ deleted: [1, 3] });
      expect((await handleArtifactDelete({ artifactId, version: 4 }, context)).error).toContain('Omit version to delete the whole artifact');
      expect((await handleArtifactDelete({ artifactId, version: 9 }, context)).error).toContain('has no v9');
      const whole = await handleArtifactDelete({ artifactId }, context);
      expect(whole.data).toMatchObject({ deleted: 'artifact' });
      expect(fs.existsSync(path.join(projectPath, '.kangentic', 'artifacts', task.id, artifactId))).toBe(false);
      expect(new TaskRepository(db).getById(task.id)?.local_artifacts ?? []).toEqual([]);
    });

    it('reads an artifact the way picture does: the task is refused first, then an unknown or malformed id in the picture tool\'s words', async () => {
      const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn() };
      await savedCanvas(context);
      const badTask = await handleArtifactRead({ taskId: '#9999', artifactId: 'not an id' }, context);
      expect(badTask.success).toBe(false);
      expect(badTask.error).toContain('No task #9999');
      for (const artifactId of ['zzzzzzzzzzzz', 'not an id', '', undefined, 7]) {
        const read = await handleArtifactRead({ artifactId }, context);
        const picture = await handleArtifactPicture({ artifactId }, context);
        expect(read.success, `artifactId ${String(artifactId)}`).toBe(false);
        expect(read.error, `artifactId ${String(artifactId)}`).toBe(picture.error);
      }
    });

    it('refuses a delete that names a version and olderThan together, or a version that is not a whole number from 1', async () => {
      const context = makeContext(db, projectPath, task.id);
      const artifactId = await savedCanvas(context, 3);
      expect((await handleArtifactDelete({ artifactId, version: 2, olderThan: 3 }, context)).error).toContain('not both');
      for (const version of [0, '2', 1.5, -1]) {
        const answer = await handleArtifactDelete({ artifactId, version }, context);
        expect(answer.success, `version ${JSON.stringify(version)}`).toBe(false);
        expect(answer.error).toContain('version is a version number');
      }
      for (const olderThan of [1.5, 0, '2']) {
        const answer = await handleArtifactDelete({ artifactId, olderThan }, context);
        expect(answer.success, `olderThan ${JSON.stringify(olderThan)}`).toBe(false);
        expect(answer.error).toContain('olderThan is a version number');
      }
      // Nothing was deleted by any refusal.
      expect(new TaskRepository(db).getById(task.id)?.local_artifacts?.[0]).toMatchObject({ latestVersion: 3 });
    });

    it('refuses a crop that is off the board or not made of numbers, and a board that is not a whole place from 0', async () => {
      const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn() };
      const artifactId = await savedCanvas(context);
      vi.mocked(artifactPicture).mockClear();
      const crops: Array<[string, unknown]> = [
        ['negative x', { x: -1, y: 0, width: 5, height: 5 }],
        ['negative y', { x: 0, y: -1, width: 5, height: 5 }],
        ['zero width', { x: 0, y: 0, width: 0, height: 5 }],
        ['zero height', { x: 0, y: 0, width: 5, height: 0 }],
        ['negative width', { x: 0, y: 0, width: -5, height: 5 }],
        ['text width', { x: 0, y: 0, width: '5', height: 5 }],
        ['not finite', { x: 0, y: 0, width: Infinity, height: 5 }],
        ['missing height', { x: 0, y: 0, width: 5 }],
        ['not an object', 'big'],
      ];
      for (const [label, crop] of crops) {
        const answer = await handleArtifactPicture({ artifactId, crop }, context);
        expect(answer.success, label).toBe(false);
        expect(answer.error, label).toMatch(/^crop (needs|must sit)/);
      }
      for (const board of [-1, 0.5, '0', NaN]) {
        const answer = await handleArtifactPicture({ artifactId, board }, context);
        expect(answer.success, `board ${String(board)}`).toBe(false);
        expect(answer.error, `board ${String(board)}`).toContain('counted from 0');
      }
      expect(vi.mocked(artifactPicture)).not.toHaveBeenCalled();
    });

    it('opens the view on an artifact and version by an event, and saves it onto the window\'s state', async () => {
      const context = makeContext(db, projectPath, task.id);
      const artifactId = await savedCanvas(context, 2);
      events = [];
      const answer = await handleArtifactOpen({ artifactId, version: 1 }, context);
      expect(answer.success).toBe(true);
      expect(answer.message).toContain('No window was opened');
      expect(events).toEqual([expect.objectContaining({ artifactId, shows: { version: 1 } })]);
      const state = JSON.parse(new TaskRepository(db).getById(task.id)?.detail_view_state ?? '{}');
      expect(state).toMatchObject({ artifactsOpen: true, artifactsSelected: artifactId });
      expect((await handleArtifactOpen({ artifactId, version: 7 }, context)).error).toContain('has no v7');
    });

    it('refuses to show an artifact of a task in To Do or Done, and changes nothing', async () => {
      const tasks = new TaskRepository(db);
      const context = makeContext(db, projectPath, task.id);
      const artifactId = await savedCanvas(context, 1);
      for (const laneId of [todoLaneId, doneLaneId]) {
        db.prepare('UPDATE tasks SET swimlane_id = ? WHERE id = ?').run(laneId, task.id);
        tasks.setDetailViewState(task.id, JSON.stringify({ dividerRatio: 0.4 }));
        events = [];
        const answer = await handleArtifactOpen({ artifactId }, context);
        expect(answer.success).toBe(false);
        expect(answer.error).toContain('runs no agent');
        expect(answer.error).toContain('Artifacts chip');
        expect(events).toEqual([]);
        expect(tasks.getById(task.id)?.detail_view_state).toBe(JSON.stringify({ dividerRatio: 0.4 }));
      }
    });
  });
});
