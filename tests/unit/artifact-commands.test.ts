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
import { handleArtifactDelete, handleArtifactKit, handleArtifactList, handleArtifactNotes, handleArtifactOpen, handleArtifactOriginal, handleArtifactPicture, handleArtifactRead, handleArtifactRename, handleArtifactSave, localArtifactsMoveRefusal, MAX_CARD_NAME_LENGTH } from '../../src/main/agent/commands/artifact-commands';
import { closeArtifactsView } from '../../src/main/artifacts/artifacts-view-state';
import { artifactPicture, draftPicture, motionStrip, PictureCaptureFailed, PictureSelectorMiss } from '../../src/main/artifacts/local/artifact-still';
import { MotionStepMiss } from '../../src/main/artifacts/local/motion-steps';
import { closeArtifactServer } from '../../src/main/artifacts/local/artifact-server';
import { LocalArtifactRefusal, LocalArtifactStore } from '../../src/main/artifacts/local/local-artifact-store';
import { drawingsFsFor, hostUnavailableRefusal, localArtifactEvents } from '../../src/main/artifacts/local/local-artifact-service';
import { localArtifactFs } from '../../src/main/artifacts/local/artifact-fs';
import { closeArtifactBuild } from '../../src/main/artifacts/local/artifact-builds';
import { RefusalError } from '../../src/shared/error-reporting/refusal';
import {
  ARTIFACT_ROUTING_LINE,
  DESIGN_SEND_REFUSALS,
  DESIGN_SAVED_ROUTING_LINE,
  OUTSIDE_ARTIFACT_ROUTING_LINE,
  OUTSIDE_DESIGN_SAVED_ROUTING_LINE,
  OUTSIDE_READ_ROUTING_LINE,
  READ_ROUTING_LINE,
} from '../../src/main/artifacts/design-roles';
import { linkBoardManifest } from '../../src/main/artifacts/local/artifact-originals';
import { MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_VERSION_BYTES } from '../../src/shared/artifacts/local-artifacts';
import { MAX_BOARD_TITLE_LENGTH } from '../../src/shared/artifacts/canvas-manifest';
import { agentPathsForProject } from '../../src/main/remote/host-paths';
import { MAX_KIT_FRAGMENTS, type PageKit } from '../../src/main/artifacts/local/page-serializer';
import type { CommandContext } from '../../src/main/agent/commands/types';
import type { LocalArtifactsChangedEvent, Task } from '../../src/shared/types';

const reports = vi.hoisted(() => ({ reportHandledError: vi.fn((..._reportArguments: unknown[]) => true) }));
vi.mock('../../src/main/analytics/error-reporting', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/analytics/error-reporting')>(),
  reportHandledError: reports.reportHandledError,
}));

// The picture is drawn in a hidden Electron page; here it is a stand-in whose calls are read back.
vi.mock('../../src/main/artifacts/local/artifact-still', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/artifacts/local/artifact-still')>(),
  artifactPicture: vi.fn(),
  draftPicture: vi.fn(),
  // The strip joins Electron images; here none is drawn, so the answer names the files.
  motionStrip: vi.fn(() => null),
}));
vi.mock('../../src/main/artifacts/local/artifact-actions', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/artifacts/local/artifact-actions')>(),
  servedViewerUrl: vi.fn(async () => (query: Record<string, string>) => `http://127.0.0.1/viewer?${new URLSearchParams(query)}`),
}));

// What Kangentic serves for a task is another subsystem's state (design-serve); here it is read back from a stand-in.
const designServe = vi.hoisted(() => ({
  servedBuildFor: vi.fn(),
  servedBuilds: vi.fn(),
  hasServeCommand: vi.fn(),
  NO_SERVE_LINE: 'This project names no serve command, so Kangentic serves no page to capture. '
    + 'Draw Current from a screenshot of the app, added with kangentic_artifact_original and path, and the options as wireframes beside it.',
}));
vi.mock('../../src/main/design-serve/design-serve', () => designServe);
// The picture thread encodes a real image's pixels (image-png.test.ts). These pictures are stand-ins with bytes of their own.
vi.mock('../../src/main/artifacts/local/image-png', () => ({ imagePng: async (image: { toPNG(): Buffer }) => image.toPNG() }));

/** The parts of a served build the kit tool reads. */
interface ServedBuildStub {
  taskId: string;
  url: string;
  buildKey: string;
  commit: string;
  dirty: boolean;
  startedAt: string;
  state: 'starting' | 'ready' | 'failed';
}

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
    const lanes = new SwimlaneRepository(db).listAll();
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

  it('says so when a save holds the same files as the version before it, over it or after it', async () => {
    let turnStartedAt = 1000;
    const context: CommandContext = { ...makeContext(db, projectPath, task.id), callerSessionId: 'session-a', getSessionTurnStartedAt: () => turnStartedAt };
    const first = await handleArtifactSave({ path: writeCanvas('same-1', 'Draft'), name: 'Pricing page' }, context);
    expect(first.message).not.toContain('Every file is the same');
    const artifactId = (first.data as { artifactId: string }).artifactId;

    const again = await handleArtifactSave({ path: writeCanvas('same-2', 'Draft'), artifactId }, context);
    expect(again.success).toBe(true);
    expect(again.message).toContain('Every file is the same as the save it replaced, so nothing changed');

    // The same length with other text, so only the bytes tell the two apart.
    const edited = await handleArtifactSave({ path: writeCanvas('same-3', 'Other'), artifactId }, context);
    expect(edited.message).not.toContain('Every file is the same');

    turnStartedAt = 2000;
    const nextTurn = await handleArtifactSave({ path: writeCanvas('same-4', 'Other'), artifactId }, context);
    expect(nextTurn.message).toContain('so v2 changes nothing');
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

  it('a move that closes the view clears only its open flag, and tells the windows even when the saved state is closed or broken', () => {
    const tasks = new TaskRepository(db);
    const kept = { dividerRatio: 0.4, artifactsSelected: 'art-1', artifactsNotes: { 'art-1': { version: 1, notes: [] } } };
    const closed = { projectId: 'project-1', taskId: task.id, artifactId: null, version: null, closes: true };
    for (const [saved, after] of [
      [JSON.stringify({ ...kept, artifactsOpen: true }), JSON.stringify(kept)],
      [JSON.stringify(kept), JSON.stringify(kept)],
      ['{not json', '{not json'],
    ]) {
      events.length = 0;
      tasks.setDetailViewState(task.id, saved);
      closeArtifactsView(tasks, 'project-1', task.id);
      expect(tasks.getById(task.id)?.detail_view_state).toBe(after);
      expect(events).toEqual([closed]);
    }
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
      expect((await handleArtifactOriginal({}, context)).error).toContain('kangentic_browser_open_pane');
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

    it('puts the canvas sheet in the drawing folder beside a screenshot Original, which is no board', async () => {
      const picture = path.join(root, 'home-screen.png');
      fs.writeFileSync(picture, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const answer = await handleArtifactOriginal({ path: picture }, makeContext(db, projectPath, task.id));
      expect(answer.success).toBe(true);
      const { drawingFolder } = answer.data as { drawingFolder: string };
      expect(fs.readdirSync(drawingFolder)).toEqual(['kangentic-canvas.css']);
    });

    it('still saves the Original when the canvas sheet cannot be written, and says nothing of it', async () => {
      // A file where the drawings folder belongs, so nothing can be written under it.
      fs.mkdirSync(path.join(projectPath, '.kangentic'), { recursive: true });
      fs.writeFileSync(path.join(projectPath, '.kangentic', 'drawings'), 'not a folder');
      const picture = path.join(root, 'home-screen.png');
      fs.writeFileSync(picture, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const answer = await handleArtifactOriginal({ path: picture }, makeContext(db, projectPath, task.id));
      expect(answer.success).toBe(true);
      expect(answer.error).toBeUndefined();
      const { folder } = answer.data as { folder: string };
      expect(fs.existsSync(path.join(folder, 'home-screen.png'))).toBe(true);
      expect(new TaskRepository(db).getById(task.id)?.local_artifacts).toHaveLength(1);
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
        // The canvas sheet the guide names is put beside it (#1488).
        expect(fs.readdirSync(drawingFolder).sort()).toEqual(['checkout-page.html', 'kangentic-canvas.css']);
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
        expect((await handleArtifactOriginal({ artifactId }, makeContext(db, projectPath, task.id))).error).toContain('kangentic_browser_open_pane');
        expect(fs.readdirSync(drawingFolder)).toEqual(['Checkout.html']);
        expect(new TaskRepository(db).getById(task.id)?.local_artifacts).toHaveLength(1);
      });

      it('writes no canvas sheet when the capture is refused for a file name the drawing already has', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), capturedOriginal: CAPTURED_SCREEN };
        const artifactId = await savedCanvas(context);
        const drawingFolder = path.join(projectPath, '.kangentic', 'drawings', task.id);
        fs.mkdirSync(drawingFolder, { recursive: true });
        fs.writeFileSync(path.join(drawingFolder, 'checkout.html'), '<h1>Drawn already</h1>');

        const refused = await handleArtifactOriginal({ artifactId }, context);
        expect(refused.success).toBe(false);
        expect(fs.existsSync(path.join(drawingFolder, 'kangentic-canvas.css'))).toBe(false);

        // Control: a capture that lands puts the sheet beside its board.
        const landed = await handleArtifactOriginal({ artifactId, name: 'Checkout again' }, context);
        expect(landed.success).toBe(true);
        expect(fs.existsSync(path.join(drawingFolder, 'kangentic-canvas.css'))).toBe(true);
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

  describe('handleArtifactKit (#1488)', () => {
    const KIT_URL = 'http://localhost:3000/settings';
    const STYLES = '/* KIT-STYLES-MARKER */\nbody { color: red; }\n';
    // The kit a page nobody serves is filed under: its origin.
    const ORIGIN_KEY = 'origin-localhost-3000';
    const COMMIT = `7d41e09${'a'.repeat(33)}`;
    const kitOf = (overrides: Partial<PageKit> = {}): PageKit => ({
      sheets: [STYLES],
      page: '<html><body>THE-PAGE</body></html>',
      fragments: [],
      assets: new Map<string, Buffer>(),
      ...overrides,
    });
    const designKitFolder = (key: string = ORIGIN_KEY): string => path.join(projectPath, '.kangentic', 'design-kit', 'builds', key);
    const drawingFolderOf = (): string => path.join(projectPath, '.kangentic', 'drawings', task.id);
    const kitContext = (capturedKit: CommandContext['capturedKit']): CommandContext => ({ ...makeContext(db, projectPath, task.id), capturedKit });
    const servedBuild = (overrides: Partial<ServedBuildStub> = {}): ServedBuildStub => ({
      taskId: task.id, url: 'http://localhost:3000/', buildKey: '7d41e09', commit: COMMIT, dirty: false, startedAt: new Date().toISOString(), state: 'ready', ...overrides,
    });

    beforeEach(() => {
      designServe.servedBuildFor.mockReset().mockReturnValue(null);
      designServe.servedBuilds.mockReset().mockReturnValue([]);
      designServe.hasServeCommand.mockReset().mockReturnValue(true);
    });

    it('asks for the page in the agent\'s own browser when nothing was captured and the project has no kit, and writes nothing', async () => {
      const answer = await handleArtifactKit({ picks: [] }, kitContext(undefined));
      expect(answer.success).toBe(false);
      // "Your browser", never "your Browser pane": a Design agent's is a hidden page of its own (#1517).
      expect(answer.error).toContain('in your browser first (kangentic_browser_open_pane)');
      expect(answer.error).not.toContain('Browser pane');
      expect(answer.error).not.toContain('last captured');
      expect(fs.existsSync(path.join(projectPath, '.kangentic', 'design-kit'))).toBe(false);
      expect(fs.existsSync(drawingFolderOf())).toBe(false);
    });

    it('says a project that names no serve command serves no page, and sends the agent to a screenshot', async () => {
      designServe.hasServeCommand.mockReturnValue(false);
      const answer = await handleArtifactKit({ picks: [] }, kitContext(undefined));
      expect(answer.success).toBe(false);
      expect(answer.error).toContain('names no serve command');
      expect(answer.error).toContain('kangentic_artifact_original');
    });

    it('appends the pane\'s detail to the no-serve-command line when the capture failed and no kit exists', async () => {
      designServe.hasServeCommand.mockReturnValue(false);
      const withDetail = await handleArtifactKit({ picks: [] }, kitContext({ ok: false, detail: 'The Browser pane shows no web page.' }));
      expect(withDetail.success).toBe(false);
      expect(withDetail.error).toBe(`${designServe.NO_SERVE_LINE} The Browser pane shows no web page.`);

      const withoutDetail = await handleArtifactKit({ picks: [] }, kitContext({ ok: false }));
      expect(withoutDetail.error).toBe(designServe.NO_SERVE_LINE);
    });

    it('treats a served build that failed as no served build, so a capture of its page is filed under the origin', async () => {
      designServe.servedBuildFor.mockReturnValue(servedBuild({ state: 'failed', buildKey: '' }));
      const answer = await handleArtifactKit({ picks: [] }, kitContext({ ok: true, url: KIT_URL, kit: kitOf() }));

      expect(answer.success, answer.error).toBe(true);
      expect(answer.data).toMatchObject({ captured: true, kit: ORIGIN_KEY });
      expect(fs.existsSync(designKitFolder())).toBe(true);
      expect(answer.message).toContain('Kangentic did not serve this page');
    });

    it('looks for no served kit when the served build failed and nothing was captured', async () => {
      // The served build's kit, saved first, then a newer kit of another task's build.
      designServe.servedBuildFor.mockReturnValue(servedBuild());
      await handleArtifactKit({ picks: [] }, kitContext({ ok: true, url: KIT_URL, kit: kitOf() }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      designServe.servedBuildFor.mockReturnValue(null);
      designServe.servedBuilds.mockReturnValue([servedBuild({ taskId: 'another-task', url: 'http://localhost:4000/', buildKey: '1234abc' })]);
      await handleArtifactKit({ picks: [] }, kitContext({ ok: true, url: 'http://localhost:4000/', kit: kitOf({ sheets: ['.other{}'] }) }));
      fs.rmSync(drawingFolderOf(), { recursive: true, force: true });

      // The served build failed: its key names no kit, so the newest build's kit is copied, not the served one.
      designServe.servedBuildFor.mockReturnValue(servedBuild({ state: 'failed', buildKey: '7d41e09' }));
      const answer = await handleArtifactKit({ picks: [] }, kitContext(undefined));

      expect(answer.success, answer.error).toBe(true);
      expect(answer.data).toMatchObject({ captured: false, kit: '1234abc', onBranch: false });
    });

    it('asks the agent to call again while Kangentic still starts the task\'s serve command', async () => {
      designServe.servedBuildFor.mockReturnValue(servedBuild({ state: 'starting' }));
      const answer = await handleArtifactKit({ picks: [] }, kitContext(undefined));
      expect(answer.success).toBe(false);
      expect(answer.error).toContain('still starting');
      expect(answer.error).toContain('http://localhost:3000/');
      expect(fs.existsSync(path.join(projectPath, '.kangentic', 'design-kit'))).toBe(false);
    });

    it('copies the saved kit as it is when the capture failed, saying how old it is, and leaves the kit untouched', async () => {
      const first = await handleArtifactKit({ picks: [] }, kitContext({ ok: true, url: KIT_URL, kit: kitOf() }));
      expect(first.success).toBe(true);
      const record = fs.readFileSync(path.join(designKitFolder(), 'kit.json'), 'utf8');
      const styles = fs.readFileSync(path.join(designKitFolder(), 'styles.css'), 'utf8');
      fs.rmSync(drawingFolderOf(), { recursive: true, force: true });

      const failed = await handleArtifactKit({ picks: [] }, kitContext({ ok: false, detail: 'The page in the Browser pane could not be read.' }));

      expect(failed.success, failed.error).toBe(true);
      expect(failed.message).toContain('nothing was captured');
      expect(failed.message).toContain('It was captured just now');
      expect(failed.message).toContain(KIT_URL);
      expect(failed.data).toMatchObject({ captured: false, kit: ORIGIN_KEY, onBranch: false });
      expect(fs.readFileSync(path.join(drawingFolderOf(), 'kit', 'styles.css'), 'utf8')).toBe(STYLES);
      expect(fs.readFileSync(path.join(designKitFolder(), 'kit.json'), 'utf8')).toBe(record);
      expect(fs.readFileSync(path.join(designKitFolder(), 'styles.css'), 'utf8')).toBe(styles);
    });

    it('copies the kit of the build served for the task when no page is open, and says it is on the task\'s branch', async () => {
      designServe.servedBuildFor.mockReturnValue(servedBuild());
      await handleArtifactKit({ picks: [] }, kitContext({ ok: true, url: 'http://localhost:3000/settings', kit: kitOf() }));
      // A newer kit of another build must not win over the served one.
      designServe.servedBuildFor.mockReturnValue(null);
      await handleArtifactKit({ picks: [] }, kitContext({ ok: true, url: 'http://localhost:4000/', kit: kitOf({ sheets: ['.other{}'] }) }));
      fs.rmSync(drawingFolderOf(), { recursive: true, force: true });

      designServe.servedBuildFor.mockReturnValue(servedBuild());
      const answer = await handleArtifactKit({ picks: [] }, kitContext(undefined));

      expect(answer.success, answer.error).toBe(true);
      expect(answer.data).toMatchObject({ captured: false, kit: '7d41e09', onBranch: true });
      expect(fs.readFileSync(path.join(drawingFolderOf(), 'kit', 'styles.css'), 'utf8')).toBe(STYLES);
      expect(answer.message).toContain('a build of 7d41e09');
      expect(answer.message).not.toContain('not from this task\'s branch');
    });

    it('files a page of the build Kangentic serves for the task under that build, and says so', async () => {
      designServe.servedBuildFor.mockReturnValue(servedBuild({ startedAt: new Date(Date.now() - 5 * 60_000).toISOString() }));
      const answer = await handleArtifactKit({ picks: [] }, kitContext({ ok: true, url: KIT_URL, kit: kitOf() }));

      expect(answer.success, answer.error).toBe(true);
      expect(answer.data).toMatchObject({ captured: true, kit: '7d41e09' });
      expect(fs.readFileSync(path.join(designKitFolder('7d41e09'), 'styles.css'), 'utf8')).toBe(STYLES);
      expect(fs.existsSync(designKitFolder())).toBe(false);
      expect(answer.message).toContain('which Kangentic serves from this task\'s worktree (started 5 minutes ago)');
      const record = JSON.parse(fs.readFileSync(path.join(designKitFolder('7d41e09'), 'kit.json'), 'utf8')) as { build: unknown };
      expect(record.build).toEqual({ commit: COMMIT, dirty: false });
    });

    it('files a page of another task\'s served build under that build, never under this task\'s own', async () => {
      designServe.servedBuilds.mockReturnValue([servedBuild({ taskId: 'another-task', buildKey: '1234abc' })]);
      const answer = await handleArtifactKit({ picks: [] }, kitContext({ ok: true, url: KIT_URL, kit: kitOf() }));

      expect(answer.success, answer.error).toBe(true);
      expect(answer.data).toMatchObject({ kit: '1234abc' });
      expect(fs.existsSync(designKitFolder('1234abc'))).toBe(true);
      expect(fs.existsSync(designKitFolder('7d41e09'))).toBe(false);
      expect(answer.message).toContain('serves for another task, not this task\'s branch');
    });

    it('files a page nobody serves under its origin, and says Kangentic could not tell the build', async () => {
      const answer = await handleArtifactKit({ picks: [] }, kitContext({ ok: true, url: KIT_URL, kit: kitOf() }));
      expect(answer.data).toMatchObject({ kit: ORIGIN_KEY });
      expect(answer.message).toContain('Kangentic did not serve this page');
    });

    it('copies the kit into the drawing folder and answers with an index of paths and sizes, never the stylesheet', async () => {
      const fontBytes = Buffer.from([1, 2, 3, 4]);
      const kit = kitOf({ fragments: ['<div class="card">CARD-MARKUP</div>'], assets: new Map([['font.woff2', fontBytes]]) });
      const answer = await handleArtifactKit({ picks: [{ name: 'task-card', selector: '.card' }] }, kitContext({ ok: true, url: KIT_URL, kit }));

      expect(answer.success).toBe(true);
      const drawingFolder = drawingFolderOf();
      expect(fs.readFileSync(path.join(drawingFolder, 'kit', 'styles.css'), 'utf8')).toBe(STYLES);
      expect(fs.readFileSync(path.join(drawingFolder, 'kit', 'assets', 'font.woff2'))).toEqual(fontBytes);
      expect(fs.readFileSync(path.join(drawingFolder, 'kit-markup', 'pages', 'settings.html'), 'utf8')).toBe(kit.page);
      expect(fs.readFileSync(path.join(drawingFolder, 'kit-markup', 'fragments', 'task-card.html'), 'utf8')).toContain('CARD-MARKUP');
      expect(fs.existsSync(path.join(drawingFolder, 'kangentic-canvas.css'))).toBe(true);

      expect(answer.message).toContain(`kit/styles.css (${Buffer.byteLength(STYLES)} B)`);
      expect(answer.message).toContain('kit-markup/pages/settings.html (');
      expect(answer.message).toContain('kit-markup/fragments/task-card.html (');
      expect(answer.message).toContain(drawingFolder);
      expect(answer.message).not.toContain('KIT-STYLES-MARKER');
      expect(answer.message).not.toContain('THE-PAGE');
      expect(answer.message).not.toContain('CARD-MARKUP');
      expect(answer.data).toMatchObject({ drawingFolder, url: KIT_URL, location: 'local' });
    });

    it('drops a pick that is not an object with a name and a selector, and takes the rest', async () => {
      const kit = kitOf({ fragments: ['<div>ONLY-ONE</div>'] });
      const picks = ['task-card', null, { name: 'no-selector' }, { selector: '.no-name' }, { name: 'task-card', selector: '.card' }];

      const answer = await handleArtifactKit({ picks }, kitContext({ ok: true, url: KIT_URL, kit }));

      expect(answer.success, answer.error).toBe(true);
      expect(fs.readdirSync(path.join(drawingFolderOf(), 'kit-markup', 'fragments'))).toEqual(['task-card.html']);
    });

    it.each(['../x', 'con', 'Card', 'a b', ''])('refuses a fragment named %j, writing nothing', async (name) => {
      const answer = await handleArtifactKit({ picks: [{ name, selector: '.card' }] }, kitContext({ ok: true, url: KIT_URL, kit: kitOf({ fragments: ['<div></div>'] }) }));

      expect(answer.success).toBe(false);
      expect(answer.error).toContain('is not a fragment name');
      expect(fs.existsSync(path.join(projectPath, '.kangentic', 'design-kit'))).toBe(false);
      expect(fs.existsSync(drawingFolderOf())).toBe(false);
    });

    it('refuses more fragments than one capture may take, writing nothing', async () => {
      const picks = Array.from({ length: MAX_KIT_FRAGMENTS + 1 }, (_unused, index) => ({ name: `part-${index}`, selector: '.x' }));
      const answer = await handleArtifactKit({ picks }, kitContext({ ok: true, url: KIT_URL, kit: kitOf() }));

      expect(answer.success).toBe(false);
      expect(answer.error).toContain(`at most ${MAX_KIT_FRAGMENTS}`);
      expect(fs.existsSync(path.join(projectPath, '.kangentic', 'design-kit'))).toBe(false);

      // Control: the limit itself is taken.
      const atLimit = await handleArtifactKit({ picks: picks.slice(0, MAX_KIT_FRAGMENTS) }, kitContext({ ok: true, url: KIT_URL, kit: kitOf() }));
      expect(atLimit.success, atLimit.error).toBe(true);
    });
  });

  describe('saving a drawing folder that holds the design kit (#1488)', () => {
    it('saves the kit files a board names, copied by path with their bytes intact, and leaves out the ones none does', async () => {
      const folder = path.join(root, 'kit-drawing');
      fs.mkdirSync(path.join(folder, 'kit', 'assets'), { recursive: true });
      fs.writeFileSync(path.join(folder, 'canvas.json'), JSON.stringify({ boards: [{ file: 'board.html', title: 'Settings', width: 1280 }] }));
      fs.writeFileSync(path.join(folder, 'board.html'), '<link rel="stylesheet" href="kit/styles.css"><img src="kit/assets/used.png">');
      fs.writeFileSync(path.join(folder, 'kit', 'styles.css'), 'body { margin: 0; }');
      const usedBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10]);
      fs.writeFileSync(path.join(folder, 'kit', 'assets', 'used.png'), usedBytes);
      fs.writeFileSync(path.join(folder, 'kit', 'assets', 'unused.png'), Buffer.from([1, 2, 3]));

      const answer = await handleArtifactSave({ path: folder, name: 'Settings page' }, makeContext(db, projectPath, task.id));

      expect(answer.success, answer.error).toBe(true);
      const { artifactId } = answer.data as { artifactId: string };
      const saved = path.join(projectPath, '.kangentic', 'artifacts', task.id, artifactId, 'v1', 'kit');
      expect(fs.readFileSync(path.join(saved, 'assets', 'used.png'))).toEqual(usedBytes);
      expect(fs.existsSync(path.join(saved, 'assets', 'unused.png'))).toBe(false);
      expect(fs.readFileSync(path.join(saved, 'styles.css'), 'utf8')).toBe('body { margin: 0; }');
    });

    // The framing is in the task's drawing folder, so a canvas saved from anywhere else would lose it.
    it('adds the canvas sheet to a version whose board links it, from a folder that holds none', async () => {
      const folder = writeCanvas('framed', 'Pricing');
      fs.writeFileSync(path.join(folder, 'boards', 'pricing.html'), '<link rel="stylesheet" href="kangentic-canvas.css"><h1>Pricing</h1>');

      const answer = await handleArtifactSave({ path: folder, name: 'Framed' }, makeContext(db, projectPath, task.id));

      expect(answer.success, answer.error).toBe(true);
      const { artifactId } = answer.data as { artifactId: string };
      const sheet = path.join(projectPath, '.kangentic', 'artifacts', task.id, artifactId, 'v1', 'boards', 'kangentic-canvas.css');
      expect(fs.readFileSync(sheet, 'utf8')).toContain('.kng-board');
    });
  });

  /**
   * Who draws a design (#1449). Where a task has a Design agent, its own agent may still save, so
   * the answer is what tells it the next design change is not its own. An owner loses the split
   * between "my coding agent" and "my drawing agent" if these lines stop reaching the right caller.
   */
  describe('the line that sends a design to the task\'s Design agent', () => {
    function writeReport(folderName: string): string {
      const folder = path.join(root, folderName);
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, 'report.html');
      fs.writeFileSync(file, '<h1>Test run</h1>');
      return file;
    }
    const lastLine = (message: string | undefined): string => (message ?? '').split('\n').at(-1) ?? '';

    it('ends each answer to the task\'s own agent, and says it more firmly after a canvas save', async () => {
      const context: CommandContext = { ...makeContext(db, projectPath, task.id), designRole: 'task_agent' };

      const report = await handleArtifactSave({ path: writeReport('report'), name: 'Test run' }, context);
      const canvas = await handleArtifactSave({ path: writeCanvas('drawn', 'Pricing'), name: 'Pricing page' }, context);
      const list = await handleArtifactList({}, context);
      const read = await handleArtifactRead({ artifactId: (canvas.data as { artifactId: string }).artifactId }, context);

      // Its own work is filed with no complaint: the line only says where a design goes.
      expect(report.success).toBe(true);
      expect(lastLine(report.message)).toBe(ARTIFACT_ROUTING_LINE);
      expect(lastLine(canvas.message)).toBe(DESIGN_SAVED_ROUTING_LINE);
      expect(lastLine(list.message)).toBe(ARTIFACT_ROUTING_LINE);
      // A read never tells it to copy the canvas and change it.
      expect(lastLine(read.message)).toBe(READ_ROUTING_LINE);
      expect(read.message).not.toContain('Copy the folder');
      expect(read.message).not.toContain(ARTIFACT_ROUTING_LINE);
      // How an answer was classed stays inside the handler.
      for (const answer of [report, canvas, list, read]) expect(answer).not.toHaveProperty('routing');
    });

    // #1501: a Command Terminal is sent to the task's own agent, never to its Design agent.
    it('ends each answer to a session outside the task on the task\'s own agent', async () => {
      const context: CommandContext = { ...makeContext(db, projectPath, task.id), designRole: 'outside' };

      const report = await handleArtifactSave({ path: writeReport('report'), name: 'Test run' }, context);
      const canvas = await handleArtifactSave({ path: writeCanvas('drawn', 'Pricing'), name: 'Pricing page' }, context);
      const list = await handleArtifactList({}, context);
      const read = await handleArtifactRead({ artifactId: (canvas.data as { artifactId: string }).artifactId }, context);

      expect(lastLine(report.message)).toBe(OUTSIDE_ARTIFACT_ROUTING_LINE);
      expect(lastLine(canvas.message)).toBe(OUTSIDE_DESIGN_SAVED_ROUTING_LINE);
      expect(lastLine(list.message)).toBe(OUTSIDE_ARTIFACT_ROUTING_LINE);
      expect(lastLine(read.message)).toBe(OUTSIDE_READ_ROUTING_LINE);
      expect(read.message).not.toContain('Copy the folder');
      for (const answer of [report, canvas, list, read]) {
        expect(answer.message).toContain('agent: "task"');
        expect(answer.message).not.toContain('agent: "design"');
      }
    });

    it.each([
      ['a Design agent', 'drawer' as const],
      ['an agent where no Design agent is set', 'unset' as const],
      ['the phone, which names no role', undefined],
    ])('never reaches %s, which draws and is told how to change a copy', async (_caller, designRole) => {
      const context: CommandContext = { ...makeContext(db, projectPath, task.id), designRole };

      const canvas = await handleArtifactSave({ path: writeCanvas('drawn', 'Pricing'), name: 'Pricing page' }, context);
      const list = await handleArtifactList({}, context);
      const read = await handleArtifactRead({ artifactId: (canvas.data as { artifactId: string }).artifactId }, context);

      for (const answer of [canvas, list, read]) expect(answer.message).not.toContain('Design agent');
      expect(lastLine(read.message)).toContain('Copy the folder somewhere of your own to change it');
    });

    describe('an Original, and a picture', () => {
      const PANE_PAGE = {
        name: 'Checkout', kind: 'web' as const, url: 'http://localhost:3000/checkout', captured: true as const,
        files: [
          { path: 'index.html', bytes: Buffer.from('<h1>The checkout page</h1>') },
          linkBoardManifest('Checkout', 1440),
        ],
      };
      const delivered = async (bytes: Buffer) => ({ filePath: '/work/.kangentic/captures/s/artifact-1.png', fileUri: 'file:///work', bytes: bytes.byteLength, location: 'local' as const });

      it('ends an Original with the saved-design line for the task\'s own agent, new or added to a canvas, and for no other caller', async () => {
        const taskAgent: CommandContext = { ...makeContext(db, projectPath, task.id), designRole: 'task_agent', capturedOriginal: PANE_PAGE };
        const screenshot = path.join(root, 'home-screen.png');
        fs.writeFileSync(screenshot, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

        const fromPath = await handleArtifactOriginal({ path: screenshot }, taskAgent);
        const fromPane = await handleArtifactOriginal({ name: 'Checkout page' }, taskAgent);
        const saved = await handleArtifactSave({ path: writeCanvas('first-screen', 'Pricing'), name: 'Pricing page' }, taskAgent);
        const artifactId = (saved.data as { artifactId: string }).artifactId;
        const intoCanvas = await handleArtifactOriginal({ artifactId, name: 'Checkout screen' }, taskAgent);

        for (const answer of [fromPath, fromPane, intoCanvas]) {
          expect(answer.success).toBe(true);
          expect(lastLine(answer.message)).toBe(DESIGN_SAVED_ROUTING_LINE);
          expect(answer).not.toHaveProperty('routing');
        }

        for (const designRole of ['drawer' as const, 'unset' as const, undefined]) {
          const other: CommandContext = { ...taskAgent, designRole };
          const answers = [
            await handleArtifactOriginal({ path: screenshot, name: `Shot ${String(designRole)}` }, other),
            await handleArtifactOriginal({ artifactId, name: `Screen ${String(designRole)}` }, other),
          ];
          for (const answer of answers) {
            expect(answer.success).toBe(true);
            expect(answer.message).not.toContain('Design agent');
          }
        }
      });

      it('ends a picture with the line that sends a design to the Design agent for the task\'s own agent only', async () => {
        const picture = { image: { toPNG: () => Buffer.from('png'), getSize: () => ({ width: 1280, height: 640 }) }, failedFrames: [] } as unknown as Awaited<ReturnType<typeof artifactPicture>>;
        const base: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
        const saved = await handleArtifactSave({ path: writeCanvas('drawn', 'Pricing'), name: 'Pricing page' }, base);
        const artifactId = (saved.data as { artifactId: string }).artifactId;

        vi.mocked(artifactPicture).mockResolvedValueOnce(picture);
        const fromTaskAgent = await handleArtifactPicture({ artifactId }, { ...base, designRole: 'task_agent' });
        expect(fromTaskAgent.success).toBe(true);
        expect(lastLine(fromTaskAgent.message)).toBe(ARTIFACT_ROUTING_LINE);

        // A caller outside the task routes its designs too: no inline picture, and its own routing line.
        vi.mocked(artifactPicture).mockResolvedValueOnce(picture);
        const fromOutside = await handleArtifactPicture({ artifactId }, { ...base, designRole: 'outside' });
        expect(fromOutside.success).toBe(true);
        expect(fromOutside.picture).toBeUndefined();
        expect(fromOutside.message).toContain('Read it with your own Read tool');
        expect(lastLine(fromOutside.message)).toBe(OUTSIDE_ARTIFACT_ROUTING_LINE);

        for (const designRole of ['drawer' as const, 'unset' as const, undefined]) {
          vi.mocked(artifactPicture).mockResolvedValueOnce(picture);
          const answer = await handleArtifactPicture({ artifactId }, { ...base, designRole });
          expect(answer.success).toBe(true);
          expect(answer.message).not.toContain('Design agent');
        }
      });
    });

    it('leaves an error as it is', async () => {
      const context: CommandContext = { ...makeContext(db, projectPath, task.id), designRole: 'task_agent' };
      const refused = await handleArtifactRead({ artifactId: 'not an id' }, context);
      expect(refused.success).toBe(false);
      expect(refused.error).not.toContain('Design agent');
      expect(refused.message).toBeUndefined();
    });
  });

  /**
   * The owner's picks and notes reach the task's agent as text (#1495): a read lists which boards
   * are settled and what was picked, a list and a read carry the notes behind each version, and the
   * task's agent relays the owner's words back to its Design agent. Without these the task's agent
   * plans from a drawing it has to read by eye.
   */
  describe('picks and notes between the task\'s agent and its Design agent (#1495)', () => {
    const store = (): LocalArtifactStore => new LocalArtifactStore(localArtifactFs(projectPath));

    function writeDecisionCanvas(folderName: string): string {
      const folder = path.join(root, folderName);
      fs.mkdirSync(path.join(folder, 'boards'), { recursive: true });
      for (const name of ['copy', 'layout', 'plain', 'notes']) fs.writeFileSync(path.join(folder, 'boards', `${name}.html`), `<h1>${name}</h1>`);
      fs.writeFileSync(path.join(folder, 'canvas.json'), JSON.stringify({
        boards: [
          { file: 'boards/copy.html', title: 'Copy', width: 1280, options: [{ label: 'B1 Keep the kit' }, { label: 'B2 Drop it', recommended: true }] },
          // A settled board moves to the end of the canvas and keeps its letter.
          { file: 'boards/layout.html', title: 'Layout', width: 1280, options: [{ label: 'A1 Tabs', picked: true }, { label: 'A2 Rail' }] },
          { file: 'boards/plain.html', title: 'Plain', width: 1280, options: [{ label: 'Light' }, { label: 'Dark' }] },
          { file: 'boards/notes.html', title: 'Notes', width: 960 },
        ],
      }));
      return folder;
    }

    it('reads each decision board as open or settled, lettered by its options\' codes', async () => {
      const context = makeContext(db, projectPath, task.id);
      const saved = await handleArtifactSave({ path: writeDecisionCanvas('decisions'), name: 'Settings page' }, context);
      const read = await handleArtifactRead({ artifactId: (saved.data as { artifactId: string }).artifactId }, context);
      const lines = (read.message ?? '').split('\n');

      expect(lines).toContain('- boards/copy.html: "Copy", 1280px wide. Board B, open: "B1 Keep the kit", "B2 Drop it" (recommended)');
      expect(lines).toContain('- boards/layout.html: "Layout", 1280px wide. Board A, settled: picked "A1 Tabs"');
      // Labels with no code fall back to the board's place.
      expect(lines).toContain('- boards/plain.html: "Plain", 1280px wide. Board C, open: "Light", "Dark"');
      expect(lines).toContain('- boards/notes.html: "Notes", 960px wide');
    });

    it('lists the notes behind each version cut short, reads them whole, and marks the ones the task\'s agent relayed', async () => {
      const context = makeContext(db, projectPath, task.id);
      const first = await handleArtifactSave({ path: writeCanvas('notes-1', 'Pricing'), name: 'Pricing page' }, context);
      const artifactId = (first.data as { artifactId: string }).artifactId;
      const longNote = 'Make the plan cards line up with the header grid, and give the annual toggle more room so the savings badge never wraps under it';
      await store().addPendingPrompt(task.id, artifactId, [longNote]);
      await store().addPendingPrompt(task.id, artifactId, ['Option 2'], 'task_agent');
      await handleArtifactSave({ path: writeCanvas('notes-2', 'Pricing v2'), artifactId }, context);

      const list = await handleArtifactList({}, context);
      expect(list.message).toContain('notes "Make the plan cards line up with the header grid, and give the annual toggle..."');
      expect(list.message).toContain('"Option 2" (from the task\'s agent)');
      expect(list.message).not.toContain(longNote);

      const read = await handleArtifactRead({ artifactId }, context);
      const lines = (read.message ?? '').split('\n');
      expect(lines).toContain('The owner\'s notes behind v2:');
      expect(lines).toContain(`1. ${longNote}`);
      expect(lines).toContain('2. Option 2 (from the task\'s agent)');

      const older = await handleArtifactRead({ artifactId, version: 1 }, context);
      expect(older.message).not.toContain('notes behind');
    });

    describe('kangentic_artifact_notes', () => {
      async function savedArtifact(): Promise<string> {
        const saved = await handleArtifactSave({ path: writeCanvas('relay-1', 'Pricing'), name: 'Pricing page' }, makeContext(db, projectPath, task.id));
        const artifactId = (saved.data as { artifactId: string }).artifactId;
        await handleArtifactSave({ path: writeCanvas('relay-2', 'Pricing v2'), artifactId }, makeContext(db, projectPath, task.id));
        return artifactId;
      }

      it('relays the owner\'s words on the newest version for the task\'s own agent', async () => {
        const artifactId = await savedArtifact();
        const relay = vi.fn(async () => 'sent' as const);
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), designRole: 'task_agent', relayArtifactNotes: relay };

        const answer = await handleArtifactNotes({ artifactId, notes: '  Option 2, with the badge in green  ' }, context);
        expect(answer.success).toBe(true);
        expect(relay).toHaveBeenCalledWith(expect.objectContaining({ id: task.id }), { artifactId, version: 2, notes: 'Option 2, with the badge in green' });
        expect(answer.data).toEqual({ artifactId, version: 2, arrival: 'sent' });
        expect(answer).not.toHaveProperty('routing');

        relay.mockResolvedValueOnce('starting' as never);
        const onOlder = await handleArtifactNotes({ artifactId, version: 1, notes: 'Go back to this one' }, context);
        expect(onOlder.data).toEqual({ artifactId, version: 1, arrival: 'starting' });
      });

      it('refuses a Design agent, a task with none set, an outside caller with no evaluation, and a version that is not there', async () => {
        const artifactId = await savedArtifact();
        const relay = vi.fn(async () => 'sent' as const);
        const base: CommandContext = { ...makeContext(db, projectPath, task.id), relayArtifactNotes: relay };

        expect((await handleArtifactNotes({ artifactId, notes: 'x' }, { ...base, designRole: 'drawer' })).error).toBe(DESIGN_SEND_REFUSALS.fromDesignAgent);
        expect((await handleArtifactNotes({ artifactId, notes: 'x' }, { ...base, designRole: 'unset' })).error).toBe(DESIGN_SEND_REFUSALS.noneSet);
        expect((await handleArtifactNotes({ artifactId, notes: 'x' }, { ...base, designRole: undefined })).error).toBe(DESIGN_SEND_REFUSALS.noneSet);
        const outside: CommandContext = { ...base, callerTaskId: undefined, designRole: 'outside' };
        expect((await handleArtifactNotes({ artifactId, notes: 'x' }, outside)).error).toBe(DESIGN_SEND_REFUSALS.noTask);
        expect((await handleArtifactNotes({ artifactId, notes: 'x', taskId: task.id }, outside)).error).toBe(DESIGN_SEND_REFUSALS.notYourTask(task.display_id));

        const taskAgent: CommandContext = { ...base, designRole: 'task_agent' };
        expect((await handleArtifactNotes({ artifactId, notes: '   ' }, taskAgent)).error).toContain('Pass notes');
        expect((await handleArtifactNotes({ artifactId, notes: 'x', version: 9 }, taskAgent)).error).toContain('has no v9');
        expect((await handleArtifactNotes({ artifactId, notes: 'x', version: '2' }, taskAgent)).error).toContain('version number');
        expect(relay).not.toHaveBeenCalled();
      });

      it('relays for an outside caller that says it is measuring a design run, and logs each use', async () => {
        const artifactId = await savedArtifact();
        const relay = vi.fn(async () => 'sent' as const);
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
          const outside: CommandContext = { ...makeContext(db, projectPath, undefined), designRole: 'outside', callerSessionId: 'eval-session-1', relayArtifactNotes: relay };
          const answer = await handleArtifactNotes({ artifactId, notes: 'Option 1', taskId: task.id, forEvaluation: true }, outside);
          expect(answer.success).toBe(true);
          expect(relay).toHaveBeenCalledTimes(1);
          expect(log).toHaveBeenCalledWith(expect.stringContaining(`outside notes relay for evaluation (task #${task.display_id}, session eval-ses)`));
        } finally {
          log.mockRestore();
        }
      });

      it('answers the relay\'s refusal as an error, and a connection with no relay as one too', async () => {
        const artifactId = await savedArtifact();
        const refusing: CommandContext = {
          ...makeContext(db, projectPath, task.id),
          designRole: 'task_agent',
          relayArtifactNotes: vi.fn(async () => { throw new RefusalError(DESIGN_SEND_REFUSALS.inToDo(task.display_id)); }),
        };
        expect((await handleArtifactNotes({ artifactId, notes: 'Option 1' }, refusing)).error).toBe(DESIGN_SEND_REFUSALS.inToDo(task.display_id));
        const noRelay: CommandContext = { ...makeContext(db, projectPath, task.id), designRole: 'task_agent' };
        expect((await handleArtifactNotes({ artifactId, notes: 'Option 1' }, noRelay)).success).toBe(false);
      });
    });

    it('tells the task\'s agent when the Design agent saves a new version after the task left v1\'s column, and only then', async () => {
      const lanes = new SwimlaneRepository(db).listAll();
      const nextLane = lanes.find((lane) => lane.role !== 'todo' && lane.role !== 'done' && lane.id !== task.swimlane_id);
      if (!nextLane) throw new Error('A second agent column was not seeded');
      const notify = vi.fn();
      let turnStartedAt = 1000;
      const drawer: CommandContext = {
        ...makeContext(db, projectPath, task.id), designRole: 'drawer', notifyTaskAgentOfEdit: notify,
        callerSessionId: 'design-session', getSessionTurnStartedAt: () => turnStartedAt,
      };

      const first = await handleArtifactSave({ path: writeCanvas('lane-1', 'Pricing'), name: 'Pricing page' }, drawer);
      const artifactId = (first.data as { artifactId: string }).artifactId;
      turnStartedAt = 2000;
      await handleArtifactSave({ path: writeCanvas('lane-2', 'Pricing v2'), artifactId }, drawer);
      // Still in v1's column: the task's agent reads the new version when it gets there.
      expect(notify).not.toHaveBeenCalled();

      db.prepare('UPDATE tasks SET swimlane_id = ? WHERE id = ?').run(nextLane.id, task.id);
      await store().addPendingPrompt(task.id, artifactId, ['Option 2, please']);
      turnStartedAt = 3000;
      await handleArtifactSave({ path: writeCanvas('lane-3', 'Pricing v3'), artifactId }, drawer);
      expect(notify).toHaveBeenCalledTimes(1);
      const [notifiedTask, note] = notify.mock.calls[0] as [Task, string];
      expect(notifiedTask.swimlane_id).toBe(nextLane.id);
      expect(note).toContain(`The Design agent saved v3 of "Pricing page" while this task is in ${nextLane.name}.`);
      expect(note).toContain('The owner\'s note behind it:\n<owner_note>\nOption 2, please\n</owner_note>');
      expect(note).toContain('kangentic_artifact_read');

      // A save over the same turn's version is the same build, and another caller's save is its own.
      await handleArtifactSave({ path: writeCanvas('lane-3b', 'Pricing v3 again'), artifactId }, drawer);
      await handleArtifactSave({ path: writeCanvas('lane-4', 'Pricing v4'), artifactId }, { ...drawer, designRole: 'task_agent', callerSessionId: undefined });
      expect(notify).toHaveBeenCalledTimes(1);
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
      vi.mocked(artifactPicture).mockResolvedValueOnce({ image: { toPNG: () => png, getSize: () => ({ width: 1280, height: 640 }) }, failedFrames: [] } as unknown as Awaited<ReturnType<typeof artifactPicture>>);
      const savePicture = vi.fn(async (bytes: Buffer) => ({ filePath: '/work/.kangentic/captures/s/artifact-1.png', fileUri: 'file:///work', bytes: bytes.byteLength, location: 'local' as const }));
      const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture };
      const artifactId = await savedCanvas(context);

      const answer = await handleArtifactPicture({ artifactId, selector: '#plans' }, context);
      expect(answer.success).toBe(true);
      expect(answer.message).toContain('/work/.kangentic/captures/s/artifact-1.png');
      expect(answer.message).toContain('board 0 "Pricing"');
      expect(answer.data).toMatchObject({ filePath: '/work/.kangentic/captures/s/artifact-1.png', location: 'local', width: 1280, height: 640 });
      expect(savePicture).toHaveBeenCalledWith(png);
      expect(vi.mocked(artifactPicture).mock.calls[0]?.slice(2)).toEqual([1, 0, 'agent', { selector: '#plans' }, undefined]);
    });

    it('hands the validated steps of a saved version to its drawing as the seventh argument', async () => {
      vi.mocked(artifactPicture).mockClear();
      const picture = { image: { toPNG: () => Buffer.from('png'), getSize: () => ({ width: 1280, height: 640 }) }, failedFrames: [] } as unknown as Awaited<ReturnType<typeof artifactPicture>>;
      vi.mocked(artifactPicture).mockResolvedValueOnce(picture);
      const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(async (bytes: Buffer) => ({ filePath: '/work/a.png', fileUri: 'file:///work', bytes: bytes.byteLength, location: 'local' as const })) };
      const artifactId = await savedCanvas(context);
      const steps = [{ wait: 200 }, { picture: ' rest ' }];
      const answer = await handleArtifactPicture({ artifactId, steps }, context);
      expect(answer.error).toBeUndefined();
      // Validated: the label comes back trimmed.
      expect(vi.mocked(artifactPicture).mock.calls[0]?.[6]).toEqual([{ wait: 200 }, { picture: 'rest' }]);
    });

    it('answers a motion step that missed on a saved version as a failure that names the step', async () => {
      vi.mocked(artifactPicture).mockRejectedValueOnce(new MotionStepMiss(2, 'missing'));
      const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(async (bytes: Buffer) => ({ filePath: '/work/a.png', fileUri: 'file:///work', bytes: bytes.byteLength, location: 'local' as const })) };
      const artifactId = await savedCanvas(context);
      const answer = await handleArtifactPicture({ artifactId, steps: [{ picture: 'a' }, { click: '#x' }, { picture: 'b' }] }, context);
      expect(answer.success).toBe(false);
      expect(answer.error).toContain('step 2');
      expect(answer.error).toContain('kangentic_artifact_read');
    });

    it('shows the picture in the answer to an agent that draws, and only names the file to the task\'s own agent', async () => {
      const base: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(async (bytes: Buffer) => ({ filePath: '/work/a.png', fileUri: 'file:///work', bytes: bytes.byteLength, location: 'local' as const })) };
      const saved = await handleArtifactSave({ path: writeCanvas('shown', 'Pricing'), name: 'Shown page' }, base);
      const { artifactId } = saved.data as { artifactId: string };
      const picture = { image: { toPNG: () => Buffer.from('png'), getSize: () => ({ width: 1280, height: 640 }) }, failedFrames: [] } as unknown as Awaited<ReturnType<typeof artifactPicture>>;

      vi.mocked(artifactPicture).mockResolvedValueOnce(picture);
      const drawer = await handleArtifactPicture({ artifactId }, { ...base, designRole: 'drawer' });
      expect(drawer.picture).toEqual({ base64: Buffer.from('png').toString('base64'), mimeType: 'image/png' });
      expect(drawer.message).toContain('It is shown below.');
      expect(drawer.message).not.toContain('Read tool');

      vi.mocked(artifactPicture).mockResolvedValueOnce(picture);
      const taskAgent = await handleArtifactPicture({ artifactId }, { ...base, designRole: 'task_agent' });
      expect(taskAgent.picture).toBeUndefined();
      expect(taskAgent.message).toContain('Read it with your own Read tool');
    });

    it('reads and pictures an Original saved from a claude.ai canvas board by board', async () => {
      const store = new LocalArtifactStore(localArtifactFs(projectPath));
      const original = await store.saveOriginal({
        taskId: task.id,
        name: 'Checkout',
        kind: 'claude',
        url: 'https://claude.ai/artifact/x',
        files: [
          { path: 'index.html', bytes: Buffer.from('<h1>Pay</h1>') },
          { path: 'board-02.html', bytes: Buffer.from('<h1>Receipt</h1>') },
          { path: 'canvas.json', bytes: Buffer.from(JSON.stringify({ boards: [{ file: 'index.html', title: 'Pay', width: 900 }, { file: 'board-02.html', title: 'Receipt', width: 600 }] })) },
        ],
      });
      vi.mocked(artifactPicture).mockClear();
      vi.mocked(artifactPicture).mockResolvedValueOnce({ image: { toPNG: () => Buffer.from('png'), getSize: () => ({ width: 600, height: 300 }) }, failedFrames: [] } as unknown as Awaited<ReturnType<typeof artifactPicture>>);
      const context: CommandContext = {
        ...makeContext(db, projectPath, task.id),
        savePicture: vi.fn(async (bytes: Buffer) => ({ filePath: '/work/a.png', fileUri: 'file:///work', bytes: bytes.byteLength, location: 'local' as const })),
      };
      const read = await handleArtifactRead({ artifactId: original.id }, context);
      expect(read.message).toContain('- board-02.html: "Receipt", 600px wide');
      // The record says page until a version is saved. An agent is told what the Original is.
      expect(read.message).toContain('"Checkout" (canvas), the Original');
      const list = await handleArtifactList({}, context);
      expect(list.message).toContain('"Checkout" (canvas)');
      expect((list.data as { artifacts: { kind: string }[] }).artifacts[0].kind).toBe('canvas');
      const answer = await handleArtifactPicture({ artifactId: original.id, board: 1 }, context);
      expect(answer.message).toContain('board 1 "Receipt"');
      expect(vi.mocked(artifactPicture).mock.calls[0]?.slice(2, 4)).toEqual(['original', 1]);
    });

    it('reads and pictures an Original saved as one page as one board, whether its canvas.json lists one board or cannot be read', async () => {
      const store = new LocalArtifactStore(localArtifactFs(projectPath));
      const context: CommandContext = {
        ...makeContext(db, projectPath, task.id),
        savePicture: vi.fn(async (bytes: Buffer) => ({ filePath: '/work/a.png', fileUri: 'file:///work', bytes: bytes.byteLength, location: 'local' as const })),
      };
      const picture = { image: { toPNG: () => Buffer.from('png'), getSize: () => ({ width: 1280, height: 640 }) }, failedFrames: [] } as unknown as Awaited<ReturnType<typeof artifactPicture>>;
      const manifests = {
        'one listed board': JSON.stringify({ boards: [{ file: 'index.html', title: 'Pricing page', width: 1280 }] }),
        'a canvas.json that does not parse': '{ not json',
      };
      for (const [name, manifest] of Object.entries(manifests)) {
        const original = await store.saveOriginal({
          taskId: task.id,
          name: `Page, ${name}`,
          kind: 'web',
          url: 'https://example.test/page',
          files: [{ path: 'index.html', bytes: Buffer.from('<h1>Pricing</h1>') }, { path: 'canvas.json', bytes: Buffer.from(manifest) }],
        });
        // Only a copy with several boards lists them. A page's one board is not announced.
        const read = await handleArtifactRead({ artifactId: original.id }, context);
        expect(read.success, name).toBe(true);
        expect(read.message, name).not.toContain('boards:');
        expect(read.message, name).toContain(`"Page, ${name}" (page)`);
        expect(read.message, name).toContain('The Original is web from https://example.test/page, file index.html.');

        vi.mocked(artifactPicture).mockClear();
        vi.mocked(artifactPicture).mockResolvedValueOnce(picture);
        const first = await handleArtifactPicture({ artifactId: original.id }, context);
        expect(first.success, name).toBe(true);
        // A page has no board title to name, so the picture's message names none.
        expect(first.message, name).not.toContain('"Pricing page"');
        expect(vi.mocked(artifactPicture).mock.calls[0]?.slice(2, 4)).toEqual(['original', 0]);
        expect((await handleArtifactPicture({ artifactId: original.id, board: 1 }, context)).error, name).toContain('has 1 board');
      }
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

    // #1447's agent got Chromium's bare "UnknownVizError" and could not tell what to do next.
    it('answers a capture Chromium failed with what to do next, never with Chromium\'s own error', async () => {
      const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn() };
      const artifactId = await savedCanvas(context);
      reports.reportHandledError.mockClear();
      vi.mocked(artifactPicture).mockRejectedValueOnce(new PictureCaptureFailed(new Error('UnknownVizError')));
      const answer = await handleArtifactPicture({ artifactId }, context);
      expect(answer.success).toBe(false);
      expect(answer.error).toBe('The picture could not be drawn this time. Call kangentic_artifact_picture again for this board.');
      expect(context.savePicture).not.toHaveBeenCalled();
      // The report says why in a fixed word, and carries none of Chromium's text (DESKTOP-8E).
      expect(reports.reportHandledError).toHaveBeenCalledTimes(1);
      const [reported, tags] = reports.reportHandledError.mock.calls[0];
      expect(tags).toMatchObject({ source: 'artifact_tools', stage: 'picture_capture', capture_cause: 'unknown_viz_error' });
      // A warning: only the agent's tool call saw it, and nothing on the user's screen changed.
      expect(reports.reportHandledError.mock.calls[0]?.[4]).toBe('warning');
      const sent = reported as Error;
      expect(sent.cause).toBeUndefined();
      expect(`${sent.message}\n${sent.stack}`).not.toContain('UnknownVizError');
      expect(JSON.stringify(tags)).not.toContain('UnknownVizError');
    });

    // #1447 saved 15 scratch frames as boards only to look at them: a picture now takes files as they are.
    describe('of files that are not a saved board (#1449)', () => {
      const picture = { image: { toPNG: () => Buffer.from('png'), getSize: () => ({ width: 1280, height: 640 }) }, failedFrames: [] } as unknown as Awaited<ReturnType<typeof draftPicture>>;
      const delivered = async (bytes: Buffer) => ({ filePath: '/work/.kangentic/captures/s/artifact-1.png', fileUri: 'file:///work', bytes: bytes.byteLength, location: 'local' as const });
      /** What the one-off address served while the picture was being drawn, and its address for after. */
      let served: { manifest: unknown; files: Record<string, string | null>; fileUrl: (file: string) => string } | null;

      /** Stands in for the hidden page: reads the files it would load, over the real loopback server. */
      function drawFrom(files: string[], outcome: () => Awaited<ReturnType<typeof draftPicture>> = () => picture): void {
        vi.mocked(draftPicture).mockImplementationOnce(async (urlFor) => {
          const viewer = new URL(urlFor({ v: '1' }));
          const fileUrl = (file: string): string => `${viewer.origin}/a/${viewer.searchParams.get('a')}/v1/${file}`;
          const manifest: unknown = await (await fetch(fileUrl('canvas.json'))).json().catch(() => null);
          const read: Record<string, string | null> = {};
          for (const file of files) {
            const response = await fetch(fileUrl(file));
            read[file] = response.ok ? await response.text() : null;
          }
          served = { manifest, files: read, fileUrl };
          return outcome();
        });
      }

      beforeEach(() => {
        served = null;
        vi.mocked(draftPicture).mockReset();
      });
      afterEach(() => closeArtifactServer());

      it('pictures a board of a folder that is not saved, for a session with no task, and stops serving it after', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, undefined), savePicture: vi.fn(delivered) };
        const folder = writeCanvas('unsaved', 'Pricing');
        drawFrom(['boards/pricing.html']);

        const answer = await handleArtifactPicture({ path: folder, selector: '#plans' }, context);

        expect(answer.error).toBeUndefined();
        expect(answer.message).toContain(`Saved a picture of ${folder}, board 0 "Pricing", the element #plans finds, to /work/.kangentic/captures/s/artifact-1.png`);
        expect(answer.message).toContain('Nothing was saved');
        expect(vi.mocked(draftPicture).mock.calls[0]?.slice(1)).toEqual([0, { selector: '#plans' }, undefined]);
        expect(served?.manifest).toMatchObject({ boards: [{ file: 'boards/pricing.html', title: 'Pricing' }] });
        // The reporter the server adds rides after the agent's own HTML.
        expect(served?.files['boards/pricing.html']).toContain('<h1>Pricing</h1>');
        expect(new TaskRepository(db).getById(task.id)?.local_artifacts ?? []).toEqual([]);
        expect(fs.existsSync(path.join(projectPath, '.kangentic', 'artifacts'))).toBe(false);
        expect((await fetch(served?.fileUrl('boards/pricing.html') ?? '')).status).toBe(404);
      });

      // #1508: a prototype is checked in the hidden page, never a Browser pane, with one file per moment.
      it('runs steps on a folder that is not saved, and saves one picture per picture step in order', async () => {
        let saved = 0;
        const context: CommandContext = {
          ...makeContext(db, projectPath, task.id),
          savePicture: vi.fn(async (bytes: Buffer) => ({ filePath: `/work/.kangentic/captures/s/artifact-${++saved}.png`, fileUri: 'file:///work', bytes: bytes.byteLength, location: 'local' as const })),
        };
        const folder = writeCanvas('unsaved', 'Pricing');
        const frame = picture && picture.image;
        drawFrom([], () => picture && { ...picture, frames: [{ label: 'rest', image: frame }, { label: 'B7 panned', image: frame }] });
        const steps = [{ picture: 'rest' }, { click: '#b7' }, { wait: 300 }, { picture: 'B7 panned' }];

        const answer = await handleArtifactPicture({ path: folder, selector: '#view', steps }, context);

        expect(answer.error).toBeUndefined();
        expect(vi.mocked(draftPicture).mock.calls[0]?.slice(1)).toEqual([0, { selector: '#view' }, steps]);
        expect(context.savePicture).toHaveBeenCalledTimes(2);
        expect(answer.message).toContain('saved 2 pictures of the element #view finds: "rest" /work/.kangentic/captures/s/artifact-1.png (1280x640); "B7 panned" /work/.kangentic/captures/s/artifact-2.png (1280x640).');
        expect(answer.data).toMatchObject({ frames: [{ label: 'rest' }, { label: 'B7 panned' }] });
      });

      // A motion check words its own answer, so a blank frame in its pictures is named there too.
      it('names the frames that did not load in a motion check\'s answer', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
        const folder = writeCanvas('unsaved', 'Pricing');
        const frame = picture && picture.image;
        drawFrom([], () => picture && { ...picture, frames: [{ label: 'rest', image: frame }], failedFrames: ['frames/one.html'] });
        const answer = await handleArtifactPicture({ path: folder, steps: [{ picture: 'rest' }] }, context);
        expect(answer.success).toBe(true);
        expect(answer.message).toContain('1 frame on this board did not load: frames/one.html.');
        expect(answer.data).toMatchObject({ failedFrames: ['frames/one.html'] });
      });

      // A late picture shows a later moment than its step, which the agent cannot tell by looking.
      it('names a picture taken late, warns that what follows is late too, and says nothing when none was', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
        const folder = writeCanvas('unsaved', 'Pricing');
        const frame = picture && picture.image;
        const steps = [{ picture: 'rest' }, { picture: 'mid' }, { picture: 'end' }];
        drawFrom([], () => picture && { ...picture, frames: [{ label: 'rest', image: frame }, { label: 'mid', image: frame, lateMs: 300 }, { label: 'end', image: frame }] });
        const late = await handleArtifactPicture({ path: folder, steps }, context);

        expect(late.success).toBe(true);
        expect(late.message).toContain('"rest" /work/.kangentic/captures/s/artifact-1.png (1280x640); "mid" /work/.kangentic/captures/s/artifact-1.png (1280x640, taken 300 ms late); "end" /work/.kangentic/captures/s/artifact-1.png (1280x640).');
        expect(late.message).toContain('so it and every picture after it show a later moment than the steps say');
        const { frames } = late.data as { frames: Array<{ label: string; lateMs?: number }> };
        expect(frames.map((saved) => saved.label)).toEqual(['rest', 'mid', 'end']);
        expect(frames[0]).not.toHaveProperty('lateMs');
        expect(frames[1]?.lateMs).toBe(300);
        expect(frames[2]).not.toHaveProperty('lateMs');

        drawFrom([], () => picture && { ...picture, frames: [{ label: 'rest', image: frame }] });
        const onTime = await handleArtifactPicture({ path: folder, steps: [{ picture: 'rest' }] }, context);
        expect(onTime.success).toBe(true);
        expect(onTime.message).not.toContain('ms late');
        expect(onTime.message).not.toContain('Chromium failed');
      });

      it('refuses steps it cannot run before it draws anything', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
        const folder = writeCanvas('unsaved', 'Pricing');
        const answer = await handleArtifactPicture({ path: folder, steps: [{ click: '#b7' }] }, context);
        expect(answer.success).toBe(false);
        expect(answer.error).toContain('at least one');
        expect(vi.mocked(draftPicture)).not.toHaveBeenCalled();
      });

      it('refuses a step that is not an object with exactly one key, naming the step', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
        const folder = writeCanvas('unsaved', 'Pricing');
        const answer = await handleArtifactPicture({ path: folder, steps: ['click'] }, context);
        expect(answer.success).toBe(false);
        expect(answer.error).toContain('Step 0 needs exactly one of');
        expect(vi.mocked(draftPicture)).not.toHaveBeenCalled();
      });

      it('answers a step whose selector missed with the step number and the selector hint, never a throw', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
        const folder = writeCanvas('unsaved', 'Pricing');
        vi.mocked(draftPicture).mockRejectedValueOnce(new MotionStepMiss(2, 'missing'));
        const answer = await handleArtifactPicture({ path: folder, steps: [{ picture: 'rest' }, { click: '#gone' }, { picture: 'after' }] }, context);
        expect(answer.success).toBe(false);
        expect(answer.error).toContain('step 2');
        expect(answer.error).toContain('Read the board\'s HTML file for a selector.');
        expect(context.savePicture).not.toHaveBeenCalled();
      });

      describe('the strip of a motion check', () => {
        const frameImage = { toPNG: () => Buffer.from('frame'), getSize: () => ({ width: 800, height: 600 }) };
        const drawnFrames = (): Awaited<ReturnType<typeof draftPicture>> => picture && { ...picture, frames: [{ label: 'rest', image: frameImage }, { label: 'after', image: frameImage }] } as unknown as Awaited<ReturnType<typeof draftPicture>>;
        const stripImage = { toPNG: () => Buffer.from('strip-png'), getSize: () => ({ width: 1600, height: 600 }) } as unknown as NonNullable<ReturnType<typeof motionStrip>>;
        const steps = [{ picture: 'rest' }, { click: '#b7' }, { picture: 'after' }];

        beforeEach(() => {
          vi.mocked(motionStrip).mockClear();
        });

        it('shows one strip of every picture to an agent that draws', async () => {
          const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
          const folder = writeCanvas('unsaved', 'Pricing');
          drawFrom([], drawnFrames);
          vi.mocked(motionStrip).mockReturnValueOnce(stripImage);
          const answer = await handleArtifactPicture({ path: folder, steps }, context);
          expect(answer.success).toBe(true);
          expect(answer.picture).toEqual({ base64: Buffer.from('strip-png').toString('base64'), mimeType: 'image/png' });
          expect(answer.message).toContain('shown below side by side');
          expect(answer.message).not.toContain('Read each with your own Read tool');
        });

        it('builds no strip for a role that gets the files alone, and says to read them', async () => {
          const folder = writeCanvas('unsaved', 'Pricing');
          try {
            for (const designRole of ['task_agent' as const, 'outside' as const]) {
              const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered), designRole };
              drawFrom([], drawnFrames);
              vi.mocked(motionStrip).mockReturnValue(stripImage);
              const answer = await handleArtifactPicture({ path: folder, steps }, context);
              expect(answer.success).toBe(true);
              expect(answer.picture).toBeUndefined();
              expect(answer.message).toContain('Read each with your own Read tool');
            }
            expect(vi.mocked(motionStrip)).not.toHaveBeenCalled();
          } finally {
            vi.mocked(motionStrip).mockReset();
            vi.mocked(motionStrip).mockImplementation(() => null);
          }
        });
      });

      it('hands the steps to the drawing of one file of a saved version', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
        const folder = writeCanvas('draft-1', 'Pricing');
        fs.writeFileSync(path.join(folder, 'notes.html'), '<p>notes</p>');
        const saved = await handleArtifactSave({ path: folder, name: 'Pricing page' }, context);
        const { artifactId } = saved.data as { artifactId: string };
        const steps = [{ click: '#open' }, { picture: 'opened' }];
        drawFrom([]);
        const answer = await handleArtifactPicture({ artifactId, file: 'notes.html', steps }, context);
        expect(answer.error).toBeUndefined();
        expect(vi.mocked(draftPicture).mock.calls[0]?.[3]).toEqual(steps);
      });

      // Five boards of #1447 went to the owner with a blank where each framed a sibling file.
      it('names the frames on the board that did not load, and says nothing when all did', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
        const folder = writeCanvas('unsaved', 'Pricing');
        drawFrom([], () => picture && { ...picture, failedFrames: ['frames/one.html', 'frames/two.html'] });
        const blank = await handleArtifactPicture({ path: folder }, context);
        expect(blank.success).toBe(true);
        expect(blank.message).toContain('2 frames on this board did not load: frames/one.html, frames/two.html.');
        expect(blank.data).toMatchObject({ failedFrames: ['frames/one.html', 'frames/two.html'] });
        drawFrom([]);
        expect((await handleArtifactPicture({ path: folder }, context)).message).not.toContain('did not load');

        drawFrom([], () => picture && { ...picture, failedFrames: ['frames/one.html'] });
        expect((await handleArtifactPicture({ path: folder }, context)).message).toContain('1 frame on this board did not load: frames/one.html.');

        // A board that frames many files names five and counts the rest; the data keeps them all.
        const many = [1, 2, 3, 4, 5, 6, 7].map((index) => `frames/${index}.html`);
        drawFrom([], () => picture && { ...picture, failedFrames: many });
        const capped = await handleArtifactPicture({ path: folder }, context);
        expect(capped.message).toContain('7 frames on this board did not load: frames/1.html, frames/2.html, frames/3.html, frames/4.html, frames/5.html and 2 more.');
        expect(capped.message).not.toContain('frames/6.html');
        expect(capped.data).toMatchObject({ failedFrames: many });
      });

      it('pictures one HTML file of the folder as a board of its own, at the width asked for or 1280', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
        const folder = writeCanvas('unsaved', 'Pricing');
        fs.mkdirSync(path.join(folder, 'frames'));
        fs.writeFileSync(path.join(folder, 'frames', 'header.html'), '<header>scratch</header>');

        drawFrom(['frames/header.html']);
        const plain = await handleArtifactPicture({ path: folder, file: 'frames/header.html' }, context);
        expect(plain.message).toContain(`Saved a picture of ${folder}, frames/header.html, the whole board`);
        expect(served?.manifest).toEqual({ boards: [{ file: 'frames/header.html', title: 'frames/header.html', width: 1280 }] });
        expect(served?.files['frames/header.html']).toContain('<header>scratch</header>');
        expect(vi.mocked(draftPicture).mock.calls[0]?.[1]).toBe(0);

        drawFrom([]);
        await handleArtifactPicture({ path: folder, file: 'frames/header.html', width: 390 }, context);
        expect(served?.manifest).toEqual({ boards: [{ file: 'frames/header.html', title: 'frames/header.html', width: 390 }] });

        // A file the canvas lists keeps the title and width its canvas.json gives it.
        drawFrom([]);
        await handleArtifactPicture({ path: folder, file: 'boards/pricing.html' }, context);
        expect(served?.manifest).toEqual({ boards: [{ file: 'boards/pricing.html', title: 'Pricing', width: 1280 }] });
      });

      // A picture that loads no sheet shows the board unframed, which is not what a save keeps (#1488).
      it('serves the canvas sheet to a board that links it, from a folder that holds none', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
        const folder = writeCanvas('framed', 'Pricing');
        fs.writeFileSync(path.join(folder, 'boards', 'pricing.html'), '<link rel="stylesheet" href="kangentic-canvas.css"><h1>Pricing</h1>');
        drawFrom(['boards/kangentic-canvas.css']);

        expect((await handleArtifactPicture({ path: folder }, context)).success).toBe(true);

        expect(served?.files['boards/kangentic-canvas.css']).toContain('.kng-board');
      });

      it('pictures a folder of loose HTML files only by file, and names them when none is picked', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
        const folder = path.join(root, 'loose');
        fs.mkdirSync(folder);
        fs.writeFileSync(path.join(folder, 'b.html'), '<p>b</p>');
        fs.writeFileSync(path.join(folder, 'a.html'), '<p>a</p>');

        const unpicked = await handleArtifactPicture({ path: folder }, context);
        expect(unpicked.error).toBe(`${folder} has no canvas.json and no index.html. Pass file to picture one of its HTML files: a.html, b.html.`);
        const missing = await handleArtifactPicture({ path: folder, file: 'c.html' }, context);
        expect(missing.error).toBe(`${folder} holds no c.html. Its HTML files: a.html, b.html.`);
        expect(vi.mocked(draftPicture)).not.toHaveBeenCalled();

        drawFrom(['a.html']);
        expect((await handleArtifactPicture({ path: folder, file: 'a.html' }, context)).success).toBe(true);
        expect(served?.files['a.html']).toContain('<p>a</p>');
      });

      it('pictures a single HTML file as a page', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
        const page = path.join(root, 'report.html');
        fs.writeFileSync(page, '<h1>Report</h1>');
        drawFrom(['index.html']);

        const answer = await handleArtifactPicture({ path: page }, context);

        expect(answer.message).toContain(`Saved a picture of ${page}, the whole board`);
        expect(served?.manifest).toBeNull();
        expect(served?.files['index.html']).toContain('<h1>Report</h1>');
      });

      it('pictures a file of a saved version that its canvas.json does not list, leaving the version as it was', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
        const folder = writeCanvas('draft-1', 'Pricing');
        fs.writeFileSync(path.join(folder, 'notes.html'), '<p>notes</p>');
        const saved = await handleArtifactSave({ path: folder, name: 'Pricing page' }, context);
        const artifactId = (saved.data as { artifactId: string }).artifactId;
        drawFrom(['notes.html', 'boards/pricing.html']);

        const answer = await handleArtifactPicture({ artifactId, file: 'notes.html', crop: { x: 0, y: 0, width: 50, height: 20 } }, context);

        expect(answer.message).toContain('Saved a picture of "Pricing page" v1, notes.html, the crop you named');
        expect(served?.manifest).toEqual({ boards: [{ file: 'notes.html', title: 'notes.html', width: 1280 }] });
        expect(served?.files['notes.html']).toContain('<p>notes</p>');
        expect(served?.files['boards/pricing.html']).toContain('<h1>Pricing</h1>');
        expect(vi.mocked(artifactPicture)).not.toHaveBeenCalled();
        const store = new LocalArtifactStore(localArtifactFs(projectPath));
        expect(JSON.parse((await store.readFile(task.id, artifactId, 1, 'canvas.json'))?.toString() ?? '{}')).toMatchObject({ boards: [{ file: 'boards/pricing.html' }] });
        expect((await handleArtifactPicture({ artifactId, file: 'gone.html' }, context)).error).toContain('holds no gone.html');
      });

      it('asks a remote project\'s host for the path, never this computer\'s folder of the same name', async () => {
        const shellFolder = path.join(root, 'shell');
        const requested: string[] = [];
        const context: CommandContext = {
          ...makeContext(db, shellFolder, task.id),
          savePicture: vi.fn(delivered),
          agentPaths: () => agentPathsForProject({ path: shellFolder, remote: { hostId: 'host-1', path: '/home/dev/app' } as never }),
          hostAccess: () => ({
            runCommand: async (request: { args: string[] }) => {
              requested.push(...request.args);
              return { code: 0, stdout: 'KG:missing\n', stderr: '', timedOut: false };
            },
          }) as never,
        };

        const answer = await handleArtifactPicture({ path: '/home/dev/app/drawing' }, context);

        expect(answer.error).toContain('Nothing is at /home/dev/app/drawing on the host');
        expect(requested).toContain('/home/dev/app/drawing');
        expect(vi.mocked(draftPicture)).not.toHaveBeenCalled();
        expect((await handleArtifactPicture({ path: '/home/dev/app/drawing' }, { ...context, hostAccess: () => null })).error).toBe(hostUnavailableRefusal().message);
      });

      // A file past a file's limit is copied, never loaded, so a picture reads it whole only when it fits a version.
      describe('a large file beside the board', () => {
        /** A board file of `size` bytes, made without writing them. */
        function writeLarge(folder: string, name: string, size: number): string {
          const file = path.join(folder, name);
          fs.writeFileSync(file, '');
          fs.truncateSync(file, size);
          return file;
        }

        /** The one-off address's answer for `file` while the picture is drawn; `beforeFetch` runs first. */
        function drawFetching(file: string, beforeFetch: () => void = () => {}): { answer: () => { status: number; bytes: number } | null } {
          let result: { status: number; bytes: number } | null = null;
          vi.mocked(draftPicture).mockImplementationOnce(async (urlFor) => {
            const viewer = new URL(urlFor({ v: '1' }));
            beforeFetch();
            const response = await fetch(`${viewer.origin}/a/${viewer.searchParams.get('a')}/v1/${file}`);
            result = { status: response.status, bytes: (await response.arrayBuffer()).byteLength };
            return picture;
          });
          return { answer: () => result };
        }

        it('serves a file past a file\'s limit that still fits a version', async () => {
          const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
          const folder = writeCanvas('unsaved', 'Pricing');
          const size = MAX_ARTIFACT_FILE_BYTES + 1024;
          writeLarge(folder, 'backdrop.bin', size);
          const drawn = drawFetching('backdrop.bin');

          const answer = await handleArtifactPicture({ path: folder, file: 'boards/pricing.html' }, context);

          expect(answer.success).toBe(true);
          expect(drawn.answer()).toEqual({ status: 200, bytes: size });
        });

        it('leaves out a file past a version\'s limit, and still draws the board', async () => {
          const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
          const folder = writeCanvas('unsaved', 'Pricing');
          writeLarge(folder, 'movie.bin', MAX_ARTIFACT_VERSION_BYTES + 1);
          const drawn = drawFetching('movie.bin');

          const answer = await handleArtifactPicture({ path: folder, file: 'boards/pricing.html' }, context);

          expect(answer.success).toBe(true);
          expect(drawn.answer()?.status).toBe(404);
          expect(context.savePicture).toHaveBeenCalledTimes(1);
        });

        it('leaves out a file the agent removed after the folder was listed, and never throws', async () => {
          const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
          const folder = writeCanvas('unsaved', 'Pricing');
          const large = writeLarge(folder, 'backdrop.bin', MAX_ARTIFACT_FILE_BYTES + 1024);
          const drawn = drawFetching('backdrop.bin', () => fs.rmSync(large, { force: true }));

          const answer = await handleArtifactPicture({ path: folder, file: 'boards/pricing.html' }, context);

          expect(answer.success).toBe(true);
          expect(drawn.answer()?.status).toBe(404);
        });

        it('reads a remote project\'s large file through the host, and leaves it out when the host is gone', async () => {
          const shellFolder = path.join(root, 'shell');
          const hostFolder = '/home/dev/app/drawing';
          const largeHostPath = `${hostFolder}/backdrop.bin`;
          const largeSize = MAX_ARTIFACT_FILE_BYTES + 5;
          const page = Buffer.from('<h1>Pricing</h1>');
          const largeBytes = Buffer.from('host-backdrop');
          const reads: Array<{ path: string; max: string }> = [];
          // The listing script and the read script, told apart by their arguments (see host-transfer.ts).
          const runCommand = async (request: { args: string[] }) => {
            const [, , , target, offsetOrMax, , max] = request.args;
            const reply = (stdout: string) => ({ code: 0, stdout, stderr: '', timedOut: false });
            if (target === hostFolder) return reply(['KG:file:boards/pricing.html', 'KG:file:backdrop.bin', 'KG:ok'].join('\n'));
            if (target === `${hostFolder}/boards/pricing.html`) return reply(`KG:size:${page.length}\nKG:out:${page.toString('base64')}`);
            if (target === largeHostPath) {
              reads.push({ path: target, max });
              if (max === String(MAX_ARTIFACT_FILE_BYTES)) return reply(`KG:size:${largeSize}\nKG:toobig`);
              if (max === String(MAX_ARTIFACT_VERSION_BYTES)) return reply(`KG:size:${largeBytes.length}\nKG:out:${largeBytes.toString('base64')}`);
              return reply(`KG:size:${largeSize}\nKG:out:`);
            }
            return reply(`KG:missing ${String(offsetOrMax)}`);
          };
          const context: CommandContext = {
            ...makeContext(db, shellFolder, task.id),
            savePicture: vi.fn(delivered),
            agentPaths: () => agentPathsForProject({ path: shellFolder, remote: { hostId: 'host-1', path: '/home/dev/app' } as never }),
            hostAccess: () => ({ runCommand }) as never,
          };
          const fetched: Array<{ status: number; text: string }> = [];
          vi.mocked(draftPicture).mockImplementationOnce(async (urlFor) => {
            const viewer = new URL(urlFor({ v: '1' }));
            const response = await fetch(`${viewer.origin}/a/${viewer.searchParams.get('a')}/v1/backdrop.bin`);
            fetched.push({ status: response.status, text: await response.text() });
            return picture;
          });

          const answer = await handleArtifactPicture({ path: hostFolder, file: 'boards/pricing.html' }, context);

          expect(answer.error).toBeUndefined();
          expect(fetched).toEqual([{ status: 200, text: 'host-backdrop' }]);
          // The picture read it whole, at a version's limit and not a file's, from the host's path.
          expect(reads).toContainEqual({ path: largeHostPath, max: String(MAX_ARTIFACT_VERSION_BYTES) });
          expect(fs.existsSync(path.join(root, 'shell', 'drawing'))).toBe(false);

          // With no access to the host when the picture reads, the file is left out and the board is still drawn.
          let hostReachable = true;
          const flaky: CommandContext = { ...context, hostAccess: () => (hostReachable ? ({ runCommand }) as never : null) };
          const gone: Array<{ status: number }> = [];
          vi.mocked(draftPicture).mockImplementationOnce(async (urlFor) => {
            // The listing is done; from here the picture's own read finds no host.
            hostReachable = false;
            const viewer = new URL(urlFor({ v: '1' }));
            const response = await fetch(`${viewer.origin}/a/${viewer.searchParams.get('a')}/v1/backdrop.bin`);
            gone.push({ status: response.status });
            return picture;
          });
          const second = await handleArtifactPicture({ path: hostFolder, file: 'boards/pricing.html' }, flaky);
          expect(second.success, second.error).toBe(true);
          expect(gone).toEqual([{ status: 404 }]);
        });
      });

      it('stops serving the files when the picture fails, and says what to do next', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
        drawFrom([], () => { throw new PictureCaptureFailed(new Error('UnknownVizError')); });

        const answer = await handleArtifactPicture({ path: writeCanvas('unsaved', 'Pricing') }, context);

        expect(answer.error).toBe('The picture could not be drawn this time. Call kangentic_artifact_picture again for this board.');
        expect((await fetch(served?.fileUrl('canvas.json') ?? '')).status).toBe(404);
        expect(context.savePicture).not.toHaveBeenCalled();
      });

      it('refuses two things to picture, two boards, a width or a version with nothing to go with, and a path that is not there', async () => {
        const context: CommandContext = { ...makeContext(db, projectPath, task.id), savePicture: vi.fn(delivered) };
        const artifactId = await savedCanvas(context);
        const folder = writeCanvas('unsaved', 'Pricing');
        const refusals: Array<[Record<string, unknown>, string]> = [
          [{ artifactId, path: folder }, 'not both'],
          [{}, 'or path for a file or folder you have not saved'],
          [{ path: folder, board: 0, file: 'boards/pricing.html' }, 'Pass board or file, not both.'],
          [{ path: folder, width: 400 }, 'width goes with file'],
          [{ path: folder, file: 'boards/pricing.html', width: 100 }, 'width is a whole number of pixels from 240 to 3840.'],
          [{ path: folder, file: '../outside.html' }, 'file is an .html file by its path inside the folder'],
          [{ path: folder, file: 'canvas.json' }, 'file is an .html file by its path inside the folder'],
          [{ path: folder, version: 1 }, 'version goes with artifactId'],
          [{ path: folder, board: 1 }, 'has 1 board, counted from 0'],
          [{ path: path.join(root, 'nowhere') }, 'Nothing is at'],
        ];
        for (const [params, expected] of refusals) {
          const answer = await handleArtifactPicture(params, context);
          expect(answer.success, JSON.stringify(params)).toBe(false);
          expect(answer.error, JSON.stringify(params)).toContain(expected);
        }
        expect(vi.mocked(draftPicture)).not.toHaveBeenCalled();
      });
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
      for (const artifactId of ['zzzzzzzzzzzz', 'not an id', 7]) {
        const read = await handleArtifactRead({ artifactId }, context);
        const picture = await handleArtifactPicture({ artifactId }, context);
        expect(read.success, `artifactId ${String(artifactId)}`).toBe(false);
        expect(read.error, `artifactId ${String(artifactId)}`).toBe(picture.error);
      }
      // With no artifact named, a picture has a second thing it can be of, so it names both.
      for (const artifactId of ['', undefined]) {
        expect((await handleArtifactRead({ artifactId }, context)).error).toContain('Pass artifactId');
        expect((await handleArtifactPicture({ artifactId }, context)).error).toContain('or path');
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
