/**
 * The shortcut `display` key is retired (file format 5, #1403): every shortcut
 * shows in the header and the menu. Three places hold that line, and a revert of
 * any one brings the key back into a file the team reviews, or loses the warning
 * a newer file earns for still carrying it:
 *
 *   - `BoardConfigManager.setShortcuts` writes only id, label, icon and command,
 *     and no `shortcuts` key at all for an empty list (#1415).
 *   - `assembleBoardConfig` strips `display` from shortcuts it carries across a
 *     rebuild of the Team file, and passes an entry that is not an object through.
 *   - `applyBoardConfigToDb` reads a format 4 (or unversioned) `display` quietly
 *     and warns for a format 5 file that still has one.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const hoisted = vi.hoisted(() => ({
  currentDb: null as unknown,
}));

vi.mock('../../src/main/db/database', () => ({
  getProjectDb: () => hoisted.currentDb,
}));

import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { BoardConfigManager } from '../../src/main/config/board-config-manager';
import { assembleBoardConfig } from '../../src/main/config/board-config/build-config';
import { applyBoardConfigToDb } from '../../src/main/config/board-config/apply-config';
import { TEAM_FILE, LOCAL_FILE } from '../../src/main/config/board-config/config-helpers';
import type { BoardConfig, ShortcutConfig } from '../../src/shared/types';

describe('setShortcuts drops a retired display key', () => {
  let projectPath: string;

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-shortcut-display-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(projectPath, { recursive: true, force: true });
  });

  function managerForProject(): BoardConfigManager {
    const instance = new BoardConfigManager({ ephemeral: false });
    const internals = instance as unknown as { activeProjectId: string | null; activeProjectPath: string | null };
    internals.activeProjectId = 'project-1';
    internals.activeProjectPath = projectPath;
    return instance;
  }

  // A format 4 shortcut, carrying the key this build no longer has on the type.
  const legacyShortcut = {
    id: 'shortcut-1',
    label: 'Run tests',
    icon: 'play',
    command: 'npm test',
    display: 'menu',
  } as ShortcutConfig;

  for (const [target, fileName] of [['team', TEAM_FILE], ['local', LOCAL_FILE]] as const) {
    it(`writes no display to the ${target} file and keeps id, label, icon and command`, () => {
      managerForProject().setShortcuts([legacyShortcut], target);

      const written = JSON.parse(fs.readFileSync(path.join(projectPath, fileName), 'utf8')) as {
        shortcuts: Array<Record<string, unknown>>;
      };
      expect(written.shortcuts).toHaveLength(1);
      expect(written.shortcuts[0]).not.toHaveProperty('display');
      expect(written.shortcuts[0]).toEqual({
        id: 'shortcut-1',
        label: 'Run tests',
        icon: 'play',
        command: 'npm test',
      });
    });

    it(`leaves no shortcuts key in the ${target} file once its list is empty`, () => {
      const filePath = path.join(projectPath, fileName);
      fs.writeFileSync(filePath, JSON.stringify({
        version: 1,
        columns: [],
        shortcuts: [{ id: 'shortcut-1', label: 'Run tests', command: 'npm test' }],
        defaultBaseBranch: 'develop',
      }));

      managerForProject().setShortcuts([], target);

      const written = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
      expect(written).not.toHaveProperty('shortcuts');
      expect(written.defaultBaseBranch).toBe('develop');
    });
  }
});

describe('assembleBoardConfig and a carried-across shortcut display', () => {
  function teamWithShortcuts(shortcuts: unknown[]): BoardConfig {
    return { version: 4, columns: [], shortcuts } as unknown as BoardConfig;
  }

  it('strips display from a shortcut it carries across a rebuild', () => {
    const rebuilt = assembleBoardConfig(
      [],
      teamWithShortcuts([{ id: 'a', label: 'A', command: 'echo a', display: 'menu' }]),
      'fingerprint',
    );

    expect(rebuilt.shortcuts).toHaveLength(1);
    expect(rebuilt.shortcuts![0]).not.toHaveProperty('display');
    expect(rebuilt.shortcuts![0]).toEqual({ id: 'a', label: 'A', command: 'echo a' });
  });

  it('passes an entry that is not an object through untouched, and leaves a clean shortcut alone', () => {
    const clean = { id: 'b', label: 'B', command: 'echo b' };
    const rebuilt = assembleBoardConfig(
      [],
      teamWithShortcuts(['not an object', null, 7, clean]),
      'fingerprint',
    );

    expect(rebuilt.shortcuts).toEqual(['not an object', null, 7, clean]);
    expect(rebuilt.shortcuts![3]).toBe(clean);
  });
});

describe('applyBoardConfigToDb and the retired shortcutDisplay key', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    runProjectMigrations(db);
    // An empty board, so the config's own columns are all created.
    db.exec('DELETE FROM swimlanes');
    hoisted.currentDb = db;
  });

  afterEach(() => {
    db?.close();
    hoisted.currentDb = null;
  });

  function warningsFor(version: number, shortcuts: unknown[]): string[] {
    const config = {
      version,
      columns: [
        { name: 'To Do', role: 'todo' },
        { name: 'Done', role: 'done' },
      ],
      shortcuts,
    } as unknown as BoardConfig;
    const result = applyBoardConfigToDb('project-x', config);
    expect(result.applied).toBe(true);
    return result.warnings;
  }

  const withDisplay = [{ id: 'a', label: 'A', command: 'echo a', display: 'menu' }];
  const withoutDisplay = [{ id: 'a', label: 'A', command: 'echo a' }];

  it('reads a format 4 file\'s display quietly', () => {
    expect(warningsFor(4, withDisplay)).toEqual([]);
  });

  it('warns, naming the retired key and the format, for a format 5 file that still has one', () => {
    const warnings = warningsFor(5, withDisplay);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(TEAM_FILE);
    expect(warnings[0]).toContain('a shortcut display');
    expect(warnings[0]).toContain('no longer reads');
  });

  it('does not warn for a format 5 file with no display', () => {
    expect(warningsFor(5, withoutDisplay)).toEqual([]);
  });
});
