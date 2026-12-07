/**
 * `BoardConfigManager.applyConfigFromContent`: the board config of a project whose
 * `kangentic.json` and `kangentic.local.json` live on an SSH host, applied once from
 * their text when `kangentic_register_project` registers it.
 *
 * What a user loses if it breaks: a remote project registered with the default
 * columns instead of the team's board, a malformed file that silently applies half
 * a board (or nothing and says nothing), a local override that loses to the team
 * file, an older file's columns registered without their permission mode, or a
 * base branch that is reported blank.
 *
 * Parsing and merging run for real. Only the database write is stubbed (same
 * pattern as board-config-on-applied.test.ts), so each test reads the config that
 * WOULD reach the database from the stub's first argument.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const hoisted = vi.hoisted(() => ({
  applyBoardConfigToDb: vi.fn(),
}));

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn() }));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class { list() { return []; } },
}));
vi.mock('../../src/main/db/repositories/action-repository', () => ({
  ActionRepository: class { list() { return []; } listTransitions() { return []; } },
}));
vi.mock('../../src/main/db/repositories/automation-repository', () => ({
  AutomationRepository: class { listAll() { return []; } listForColumn() { return []; } },
}));
vi.mock('../../src/main/config/board-config/apply-config', () => ({
  applyBoardConfigToDb: (...args: unknown[]) => hoisted.applyBoardConfigToDb(...args),
}));

import { BoardConfigManager } from '../../src/main/config/board-config-manager';

interface AppliedColumn {
  id: string;
  name: string;
  color?: string;
  permissionMode?: string;
}
interface AppliedConfig {
  defaultBaseBranch?: string;
  columns: AppliedColumn[];
}

const TODO_ID = '7f8d1c0a-1111-4111-8111-000000000001';
const BUILD_ID = '7f8d1c0a-1111-4111-8111-000000000002';
const DONE_ID = '7f8d1c0a-1111-4111-8111-000000000003';

function teamBoard(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    defaultBaseBranch: 'trunk',
    columns: [
      { id: TODO_ID, name: 'To Do', role: 'todo', color: '#6b7280' },
      { id: BUILD_ID, name: 'Build', color: '#3b82f6' },
      { id: DONE_ID, name: 'Done', role: 'done', color: '#22c55e' },
    ],
    ...overrides,
  });
}

function appliedConfig(): AppliedConfig {
  expect(hoisted.applyBoardConfigToDb).toHaveBeenCalledTimes(1);
  return hoisted.applyBoardConfigToDb.mock.calls[0][1] as AppliedConfig;
}

describe('BoardConfigManager.applyConfigFromContent', () => {
  let manager: BoardConfigManager;

  beforeEach(() => {
    hoisted.applyBoardConfigToDb.mockReset();
    hoisted.applyBoardConfigToDb.mockReturnValue({ warnings: [], applied: true });
    manager = new BoardConfigManager({ ephemeral: false });
  });

  it('applies nothing for a missing or whitespace-only team file', () => {
    for (const teamRaw of [null, '', '  \n\t ']) {
      const result = manager.applyConfigFromContent('project-1', teamRaw, teamBoard());
      expect(result).toEqual({ warnings: [], applied: false, defaultBaseBranch: undefined });
    }
    expect(hoisted.applyBoardConfigToDb).not.toHaveBeenCalled();
  });

  it('warns naming kangentic.json and keeps the default columns for an unparsable team file', () => {
    const result = manager.applyConfigFromContent('project-1', '{ "version": 1, "columns": [', null);

    expect(result.applied).toBe(false);
    expect(result.defaultBaseBranch).toBeUndefined();
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('kangentic.json');
    expect(result.warnings[0]).not.toContain('kangentic.local.json');
    expect(hoisted.applyBoardConfigToDb).not.toHaveBeenCalled();
  });

  it('applies a valid team file\'s columns and returns its default base branch', () => {
    const result = manager.applyConfigFromContent('project-1', teamBoard(), null);

    expect(result).toEqual({ warnings: [], applied: true, defaultBaseBranch: 'trunk' });
    expect(hoisted.applyBoardConfigToDb.mock.calls[0][0]).toBe('project-1');
    expect(appliedConfig().columns.map((column) => [column.id, column.name])).toEqual([
      [TODO_ID, 'To Do'],
      [BUILD_ID, 'Build'],
      [DONE_ID, 'Done'],
    ]);
  });

  it('lets the local file override the default base branch and a column field', () => {
    const localRaw = JSON.stringify({
      version: 1,
      defaultBaseBranch: 'develop',
      columns: [{ id: BUILD_ID, color: '#ef4444' }],
    });

    const result = manager.applyConfigFromContent('project-1', teamBoard(), localRaw);

    expect(result.defaultBaseBranch).toBe('develop');
    expect(result.warnings).toEqual([]);
    const columns = appliedConfig().columns;
    expect(columns.find((column) => column.id === BUILD_ID)?.color).toBe('#ef4444');
    expect(columns.find((column) => column.id === TODO_ID)?.color).toBe('#6b7280');
    expect(columns).toHaveLength(3);
  });

  it('warns naming kangentic.local.json for an unparsable local file and still applies the team file', () => {
    const result = manager.applyConfigFromContent('project-1', teamBoard(), '{ not json');

    expect(result.applied).toBe(true);
    expect(result.defaultBaseBranch).toBe('trunk');
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('kangentic.local.json');
    expect(appliedConfig().columns.map((column) => column.name)).toEqual(['To Do', 'Build', 'Done']);
  });

  it('reads an older file\'s permission keys in both files, as a file on this computer is read', () => {
    const olderTeam = teamBoard({
      columns: [
        { id: TODO_ID, name: 'To Do', role: 'todo' },
        { id: BUILD_ID, name: 'Build', permissionStrategy: 'bypass-permissions' },
        { id: DONE_ID, name: 'Done', role: 'done' },
      ],
    });
    const olderLocal = JSON.stringify({ columns: [{ id: DONE_ID, permissionMode: 'manual' }] });

    manager.applyConfigFromContent('project-1', olderTeam, olderLocal);

    const columns = appliedConfig().columns;
    expect(columns.find((column) => column.id === BUILD_ID)?.permissionMode).toBe('bypassPermissions');
    expect(columns.find((column) => column.id === DONE_ID)?.permissionMode).toBe('default');
  });

  it('returns undefined for a blank default base branch', () => {
    const result = manager.applyConfigFromContent('project-1', teamBoard({ defaultBaseBranch: '   ' }), null);

    expect(result.applied).toBe(true);
    expect(result.defaultBaseBranch).toBeUndefined();
  });
});
