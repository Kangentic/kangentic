/**
 * An issue link travels with its task (#1317) through the MCP promote and the MCP
 * move to another project, on real migrated databases. The IPC promote and demote
 * are pinned beside their other cases (backlog-import-promote-dedup.test.ts and
 * backlog-demote-project-scoped.test.ts), where their handlers are already driven.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleMoveTaskToProject } from '../../src/main/agent/commands/task-commands';
import { handlePromoteBacklog } from '../../src/main/agent/commands/backlog-commands';
import type { CommandContext } from '../../src/main/agent/commands/types';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { BacklogRepository } from '../../src/main/db/repositories/backlog-repository';
import type { TaskIssueLink } from '../../src/shared/types';

function issueLink(number: number, title: string | null): TaskIssueLink {
  return {
    url: `https://github.com/acme/web/issues/${number}`,
    tracker: 'github', issue_id: String(number), display_id: `#${number}`, repository: 'acme/web', title,
  };
}

const LINKS = [issueLink(7, 'Seven'), issueLink(9, null)];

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

function todoOf(db: Database.Database) {
  const todo = new SwimlaneRepository(db).listAll().find((lane) => lane.role === 'todo');
  if (!todo) throw new Error('Seeded To Do swimlane not found');
  return todo;
}

describe('issue links travel with a task', () => {
  let sourceDb: Database.Database;
  let targetDb: Database.Database;
  let sourcePath: string;
  let targetPath: string;

  beforeEach(() => {
    sourceDb = new Database(':memory:');
    targetDb = new Database(':memory:');
    runProjectMigrations(sourceDb);
    runProjectMigrations(targetDb);
    sourcePath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-links-src-'));
    targetPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-links-dst-'));
  });

  afterEach(() => {
    sourceDb.close();
    targetDb.close();
    fs.rmSync(sourcePath, { recursive: true, force: true });
    fs.rmSync(targetPath, { recursive: true, force: true });
  });

  it('a promote from the backlog gives the new task the item\'s links', () => {
    const backlog = new BacklogRepository(sourceDb);
    const item = backlog.createFromTask('Linked item', 'desc', 1, [], undefined, LINKS);
    expect(backlog.listIssueLinks(item.id)).toEqual(LINKS);

    const response = handlePromoteBacklog({ itemIds: [item.id] }, makeContext(sourceDb, sourcePath));
    expect(response.success).toBe(true);

    const [promoted] = new TaskRepository(sourceDb).list(todoOf(sourceDb).id);
    expect(promoted.issue_links).toEqual(LINKS);
  });

  it('a move to another project gives the new task the old one\'s links', () => {
    const created = new TaskRepository(sourceDb).create({
      title: 'Linked task',
      description: '',
      swimlane_id: todoOf(sourceDb).id,
      issueLinks: LINKS,
    });
    expect(new TaskRepository(sourceDb).getById(created.id)?.issue_links).toEqual(LINKS);

    const response = handleMoveTaskToProject(
      { taskId: created.id },
      makeContext(sourceDb, sourcePath),
      makeContext(targetDb, targetPath),
    );
    expect(response.success).toBe(true);

    const [moved] = new TaskRepository(targetDb).list(todoOf(targetDb).id);
    expect(moved.issue_links).toEqual(LINKS);
  });
});
