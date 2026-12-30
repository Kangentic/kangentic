/**
 * An agent's column, automation or Board Profile change in a project nobody has
 * open, after a git pull changed its kangentic.json (GitHub #1075).
 *
 * What a user loses if this breaks: the whole board, or the column, a teammate
 * added. The write-back puts the database in the file, and the database of a
 * closed project has not seen the pull.
 *
 * Real commands, context, BoardConfigManager, SQLite and files.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ databases: new Map<string, unknown>() }));
vi.mock('../../src/main/db/database', () => ({
  getProjectDb: (projectId: string) => hoisted.databases.get(projectId),
  getExistingProjectDb: (projectId: string) => hoisted.databases.get(projectId) ?? null,
}));

import { BoardConfigManager } from '../../src/main/config/board-config-manager';
import { TEAM_FILE } from '../../src/main/config/board-config/config-helpers';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { commandHandlers } from '../../src/main/agent/commands';
import { buildCommandContextForProject } from '../../src/main/agent/mcp-project-context';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { BoardConfig } from '../../src/shared/types';
import { openTestDatabase } from './helpers/test-database';

describe('a board command in a project that is not open', () => {
  let root: string;
  let db: Database.Database;
  let manager: BoardConfigManager;
  let context: IpcContext;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'closed-project-files-'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    db = openTestDatabase();
    runProjectMigrations(db);
    hoisted.databases.set('storefront', db);
    manager = new BoardConfigManager({ ephemeral: false });
    manager.applyConfig('storefront', root);
    manager.writeBackForProject('storefront', root);
    context = {
      currentProjectId: 'another-project',
      projectRepo: { getById: () => ({ id: 'storefront', name: 'storefront', path: root }) },
      boardConfigManager: manager,
      configManager: { getEffectiveConfig: () => ({}) },
      sessionManager: { drainQueue: () => undefined },
      boardEvents: Object.assign(new EventEmitter(), { emitBoardChanged: () => undefined }),
      mainWindow: { isDestroyed: () => true },
    } as unknown as IpcContext;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    manager.detach();
    db.close();
    hoisted.databases.clear();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const readTeam = (): BoardConfig => JSON.parse(fs.readFileSync(path.join(root, TEAM_FILE), 'utf-8')) as BoardConfig;

  it.each([
    ['update_column', { column: 'Planning', color: '#abcdef' }],
    ['create_column', { name: 'QA' }],
    ['delete_column', { column: 'Code Review' }],
    ['set_automations', { column: 'Planning', automations: [] }],
    ['create_board_profile', { name: 'Heavy', columns: { Pulled: { modelOverride: 'big' } } }],
  ])('%s keeps the board and the column a git pull added', async (command, params) => {
    const pulled = readTeam();
    pulled.columns.splice(1, 0, { id: 'pulled-column', name: 'Pulled', color: '#123456' });
    pulled.boards = [{
      id: 'pulled-board', name: 'Spike',
      columns: [{ id: 'spike-todo', name: 'To Do', role: 'todo' }, { id: 'spike-done', name: 'Done', role: 'done' }],
    }];
    fs.writeFileSync(path.join(root, TEAM_FILE), JSON.stringify(pulled, null, 2));

    const commandContext = buildCommandContextForProject(context, 'storefront');
    if (!commandContext) throw new Error('No context');
    const response = await commandHandlers[command]({ ...params, board: 'Default' }, commandContext);
    expect(response).toMatchObject({ success: true });

    expect(readTeam().columns.map((column) => column.id)).toContain('pulled-column');
    expect(readTeam().boards?.map((board) => board.id)).toEqual(['pulled-board']);
  });
});
