/**
 * The board files' `prompts` lists (#1403): `getPromptEntriesForPath` and
 * `setPrompts` in BoardConfigManager, and `assembleBoardConfig`, which rebuilds
 * `kangentic.json` from the database and must carry the Team list across.
 *
 * What a user loses if this goes: a Team prompt wiped the first time anyone
 * edits a column, a prompt list written over a merge conflict or a newer file,
 * a hand-edited bad list that throws out of every prompt menu, or a Personal
 * list that forgets it already took over the prompts saved before #1403.
 *
 * Same boundary as board-config-malformed-lists.test.ts: the database modules
 * are mocked, the files are real files in a temp folder.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn() }));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class { listAll() { return []; } listHome() { return []; } },
}));
vi.mock('../../src/main/db/repositories/action-repository', () => ({
  ActionRepository: class { list() { return []; } listTransitions() { return []; } },
}));
vi.mock('../../src/main/db/repositories/automation-repository', () => ({
  AutomationRepository: class { listAll() { return []; } listForColumn() { return []; } },
}));

import { BoardConfigManager } from '../../src/main/config/board-config-manager';
import { assembleBoardConfig } from '../../src/main/config/board-config/build-config';
import {
  TEAM_FILE, LOCAL_FILE, CURRENT_VERSION, FORMAT_WITH_PROMPTS, BoardConfigUnreadableError,
} from '../../src/main/config/board-config/config-helpers';
import type { BoardPromptEntry } from '../../src/shared/board/board-prompts';
import type { BoardConfig } from '../../src/shared/types';

const TEAM_ENTRIES: BoardPromptEntry[] = [
  { id: 'daily', name: 'Daily', icon: 'layers', message: 'Summarize today.' },
  { starter: 'review-board', name: 'Our review' },
];
const LOCAL_ENTRIES: BoardPromptEntry[] = [{ id: 'mine', name: 'Mine', message: 'Only me.' }];

describe('board config prompts', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-config-prompts-'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const write = (fileName: string, content: string) => fs.writeFileSync(path.join(tempDir, fileName), content);
  const read = (fileName: string) => fs.readFileSync(path.join(tempDir, fileName), 'utf-8');
  const readJson = (fileName: string) => JSON.parse(read(fileName)) as Record<string, unknown>;
  const teamFile = (extra: object = {}) => JSON.stringify({ version: 1, columns: [{ id: 'lane-1', name: 'To Do', role: 'todo' }], ...extra });

  function manager(): BoardConfigManager {
    const instance = new BoardConfigManager({ ephemeral: false });
    const internals = instance as unknown as { activeProjectId: string | null; activeProjectPath: string | null };
    internals.activeProjectId = 'project-1';
    internals.activeProjectPath = tempDir;
    return instance;
  }

  describe('reading', () => {
    it('reads each file\'s own list, and the Personal list is undefined while its file has no prompts key', () => {
      write(TEAM_FILE, teamFile({ prompts: TEAM_ENTRIES }));
      write(LOCAL_FILE, JSON.stringify({ shortcuts: [] }));

      expect(manager().getPromptEntriesForPath(tempDir)).toEqual({ team: TEAM_ENTRIES, local: undefined });
    });

    it('reads a Personal list even when the file has no Team file beside it', () => {
      write(LOCAL_FILE, JSON.stringify({ prompts: LOCAL_ENTRIES }));

      expect(manager().getPromptEntriesForPath(tempDir)).toEqual({ team: [], local: LOCAL_ENTRIES });
    });

    it('tells an empty Personal list from a missing one: it records that the old prompts already moved', () => {
      write(TEAM_FILE, teamFile());
      write(LOCAL_FILE, JSON.stringify({ prompts: [] }));

      expect(manager().getPromptEntriesForPath(tempDir).local).toEqual([]);
    });

    it('drops a list that is not a list, and an entry that is not an object, instead of throwing', () => {
      write(TEAM_FILE, teamFile({ prompts: {} }));
      write(LOCAL_FILE, JSON.stringify({ prompts: [null, 'text', { id: 'ok', name: 'Ok', message: 'x' }] }));

      const entries = manager().getPromptEntriesForPath(tempDir);

      expect(entries.team).toEqual([]);
      expect(entries.local).toEqual([{ id: 'ok', name: 'Ok', message: 'x' }]);
    });

    it('reads a project that is not the active one', () => {
      write(TEAM_FILE, teamFile({ prompts: TEAM_ENTRIES }));
      const other = new BoardConfigManager({ ephemeral: false });

      expect(other.getPromptEntriesForPath(tempDir).team).toEqual(TEAM_ENTRIES);
    });
  });

  describe('writing', () => {
    it('writes the Team list into kangentic.json at format 5, keeping every other key', () => {
      write(TEAM_FILE, teamFile({ defaultBaseBranch: 'develop', shortcuts: [{ id: 's1', label: 'Open', command: 'code .' }] }));

      manager().setPrompts(TEAM_ENTRIES, 'team', tempDir);

      const saved = readJson(TEAM_FILE);
      expect(saved.prompts).toEqual(TEAM_ENTRIES);
      expect(saved.version).toBe(FORMAT_WITH_PROMPTS);
      expect(saved.defaultBaseBranch).toBe('develop');
      expect(saved.shortcuts).toEqual([{ id: 's1', label: 'Open', command: 'code .' }]);
      expect(fs.existsSync(path.join(tempDir, LOCAL_FILE))).toBe(false);
    });

    it('creates the team file when there is none', () => {
      manager().setPrompts(TEAM_ENTRIES, 'team', tempDir);

      expect(readJson(TEAM_FILE).version).toBe(FORMAT_WITH_PROMPTS);
    });

    it('lifts an older team file to format 5 once it holds a prompt', () => {
      write(TEAM_FILE, teamFile({ version: 3 }));

      manager().setPrompts(TEAM_ENTRIES, 'team', tempDir);

      expect(readJson(TEAM_FILE).version).toBe(FORMAT_WITH_PROMPTS);
    });

    it('keeps an older version when the list is empty, so a board with no prompts stays readable by an older build', () => {
      write(TEAM_FILE, teamFile({ version: 1 }));

      manager().setPrompts([], 'team', tempDir);

      const saved = readJson(TEAM_FILE);
      expect(saved.version).toBe(1);
      expect(saved).not.toHaveProperty('prompts');
    });

    it('drops the Team key when the list empties, so a board with no prompts stays byte-identical', () => {
      write(TEAM_FILE, teamFile({ prompts: TEAM_ENTRIES }));

      manager().setPrompts([], 'team', tempDir);

      expect(readJson(TEAM_FILE)).not.toHaveProperty('prompts');
    });

    it('writes the Personal list into kangentic.local.json and keeps an empty one as []', () => {
      write(TEAM_FILE, teamFile());
      write(LOCAL_FILE, JSON.stringify({ shortcuts: [{ id: 's1', label: 'Mine', command: 'ls' }] }));

      manager().setPrompts(LOCAL_ENTRIES, 'local', tempDir);
      expect(readJson(LOCAL_FILE).prompts).toEqual(LOCAL_ENTRIES);
      expect(readJson(LOCAL_FILE).shortcuts).toHaveLength(1);

      manager().setPrompts([], 'local', tempDir);
      expect(readJson(LOCAL_FILE).prompts).toEqual([]);
      // The team file was never touched by a Personal write.
      expect(readJson(TEAM_FILE)).not.toHaveProperty('prompts');
    });

    it('writes to the project it is given, not the active one', () => {
      const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-config-prompts-other-'));
      try {
        manager().setPrompts(LOCAL_ENTRIES, 'local', otherDir);
        expect(JSON.parse(fs.readFileSync(path.join(otherDir, LOCAL_FILE), 'utf-8')).prompts).toEqual(LOCAL_ENTRIES);
        expect(fs.existsSync(path.join(tempDir, LOCAL_FILE))).toBe(false);
      } finally {
        fs.rmSync(otherDir, { recursive: true, force: true });
      }
    });

    it('leaves the file byte for byte as it is when the list is what it already holds', () => {
      // No _modifiedBy in the fixture: any real Team write would add one.
      const content = JSON.stringify({ version: FORMAT_WITH_PROMPTS, columns: [], prompts: TEAM_ENTRIES });
      write(TEAM_FILE, content);

      manager().setPrompts(TEAM_ENTRIES, 'team', tempDir);

      expect(read(TEAM_FILE)).toBe(content);
    });
  });

  describe('refusals', () => {
    const conflicted = '<<<<<<< HEAD\n{ "version": 1, "columns": [] }\n=======\n{ "version": 1 }\n>>>>>>> theirs\n';

    it('refuses a Team write over a file that cannot be read, and leaves it as it is', () => {
      write(TEAM_FILE, conflicted);

      expect(() => manager().setPrompts(TEAM_ENTRIES, 'team', tempDir)).toThrow(BoardConfigUnreadableError);

      expect(read(TEAM_FILE)).toBe(conflicted);
    });

    it('refuses a Personal write over a local file that cannot be read, and leaves it as it is', () => {
      write(TEAM_FILE, teamFile());
      write(LOCAL_FILE, '{ "prompts": [ }');

      expect(() => manager().setPrompts(LOCAL_ENTRIES, 'local', tempDir)).toThrow(/kangentic\.local\.json/);

      expect(read(LOCAL_FILE)).toBe('{ "prompts": [ }');
    });

    it('refuses a Team write to a file a newer Kangentic saved, yet still writes the Personal list', () => {
      const newer = JSON.stringify({ version: CURRENT_VERSION + 1, columns: [{ id: 'lane-1', name: 'To Do', role: 'todo' }] });
      write(TEAM_FILE, newer);

      expect(() => manager().setPrompts(TEAM_ENTRIES, 'team', tempDir)).toThrow(BoardConfigUnreadableError);
      expect(read(TEAM_FILE)).toBe(newer);

      manager().setPrompts(LOCAL_ENTRIES, 'local', tempDir);
      expect(readJson(LOCAL_FILE).prompts).toEqual(LOCAL_ENTRIES);
    });
  });

  describe('rebuilding the team file from the database (assembleBoardConfig)', () => {
    const existing = (extra: Partial<BoardConfig>): BoardConfig => ({ version: 1, columns: [], ...extra });

    it('carries the Team prompts across and stamps format 5, so a column edit does not delete them', () => {
      const rebuilt = assembleBoardConfig([], existing({ prompts: TEAM_ENTRIES }), 'fingerprint');

      expect(rebuilt.prompts).toEqual(TEAM_ENTRIES);
      expect(rebuilt.version).toBe(FORMAT_WITH_PROMPTS);
    });

    it('writes no prompts key and stays at format 1 for a board that has none', () => {
      for (const prompts of [undefined, []]) {
        const rebuilt = assembleBoardConfig([], existing({ prompts }), 'fingerprint');
        expect(rebuilt).not.toHaveProperty('prompts');
        expect(rebuilt.version).toBe(1);
      }
      expect(assembleBoardConfig([], null, 'fingerprint')).not.toHaveProperty('prompts');
    });
  });
});
