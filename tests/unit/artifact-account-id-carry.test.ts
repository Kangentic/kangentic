/**
 * Where an artifact link's `account_id` (task #1248) travels and where it never enters.
 *   - A move to another project carries it, so the new row still names who can open the link.
 *   - The MCP artifact parser drops an `accountId` an agent sends: only a publish claims one.
 * Real in-memory SQLite through the project migrations.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleMoveTaskToProject } from '../../src/main/agent/commands/task-commands';
import { parseArtifactInputs } from '../../src/main/agent/commands/artifact-params';
import type { CommandContext } from '../../src/main/agent/commands/types';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';

function makeContext(db: Database.Database, projectPath: string): CommandContext {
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

describe('a move to another project carries each artifact account_id', () => {
  let sourceDb: Database.Database;
  let targetDb: Database.Database;
  let sourcePath: string;
  let targetPath: string;

  beforeEach(() => {
    sourceDb = new Database(':memory:');
    targetDb = new Database(':memory:');
    runProjectMigrations(sourceDb);
    runProjectMigrations(targetDb);
    sourcePath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-acct-src-'));
    targetPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-acct-dst-'));
  });

  afterEach(() => {
    sourceDb.close();
    targetDb.close();
    fs.rmSync(sourcePath, { recursive: true, force: true });
    fs.rmSync(targetPath, { recursive: true, force: true });
  });

  const todoOf = (db: Database.Database) => {
    const todo = new SwimlaneRepository(db).listAll().find((lane) => lane.role === 'todo');
    if (!todo) throw new Error('Seeded To Do swimlane not found');
    return todo;
  };

  it('keeps the account on a publish row and leaves a row with none without one', () => {
    const publishedLink = 'https://claude.ai/artifact/WpdicMm97cV1F6AUGU3RFA';
    const chosenLink = 'https://miro.com/app/board/uXjVabc123=/';
    const sourceTaskRepo = new TaskRepository(sourceDb);
    const created = sourceTaskRepo.create({
      title: 'Published task',
      description: '',
      swimlane_id: todoOf(sourceDb).id,
      artifacts: [{ url: chosenLink, name: 'Chosen' }],
    });
    sourceTaskRepo.applyArtifactChanges(created.id, {
      add: [{ url: publishedLink, name: 'Published', accountId: 'account-a' }],
      source: 'publish',
    });
    const before = sourceTaskRepo.getById(created.id)?.artifacts ?? [];
    expect(before.find((artifact) => artifact.url === publishedLink)?.account_id).toBe('account-a');

    const response = handleMoveTaskToProject(
      { taskId: created.id },
      makeContext(sourceDb, sourcePath),
      makeContext(targetDb, targetPath),
    );
    expect(response.success).toBe(true);

    const [newTask] = new TaskRepository(targetDb).list(todoOf(targetDb).id);
    const moved = new Map(newTask.artifacts.map((artifact) => [artifact.url, artifact.account_id]));
    expect(moved.get(publishedLink)).toBe('account-a');
    expect(moved.get(chosenLink) ?? null).toBeNull();
  });
});

describe('parseArtifactInputs and accountId', () => {
  it('drops an accountId the caller sends, in an object entry', () => {
    const parsed = parseArtifactInputs(
      [{ url: 'https://www.figma.com/design/abc/Checkout', name: 'Checkout', accountId: 'account-a' }],
      'addArtifacts',
    );
    expect(parsed).toEqual([{ url: 'https://www.figma.com/design/abc/Checkout', name: 'Checkout' }]);
    expect(parsed).not.toBeNull();
    expect(Object.keys((parsed as Array<Record<string, unknown>>)[0])).not.toContain('accountId');
  });
});
