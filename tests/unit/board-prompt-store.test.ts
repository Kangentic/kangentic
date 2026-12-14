/**
 * applyProjectBoardPromptChange (src/main/board-prompts/prompt-store.ts): the
 * order the two board files are written in, what a failed second write leaves,
 * that a refusal writes nothing, and how the first edit moves prompts saved
 * before #1403 out of the project settings.
 *
 * What a user loses if this goes: a prompt moved between Team and Personal that
 * vanishes when the second write fails, a refused edit that still touches
 * files, or old prompts cleared from settings before they were saved anywhere.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { BrowserWindow } from 'electron';

vi.mock('../../src/main/pop-out/window-broadcast', () => ({ broadcast: vi.fn() }));

import { broadcast } from '../../src/main/pop-out/window-broadcast';
import { applyProjectBoardPromptChange, type PromptStoreHost } from '../../src/main/board-prompts/prompt-store';
import type { BoardPromptEntry, BoardPromptInput } from '../../src/shared/board/board-prompts';
import { IPC } from '../../src/shared/ipc-channels';
import { englishText } from '../../src/shared/i18n/english';
import type { AppConfig } from '../../src/shared/types';

const PROJECT_PATH = '/mock/project';
const broadcastMock = vi.mocked(broadcast);

function prompt(id: string): BoardPromptInput {
  return { id, name: `Prompt ${id}`, body: `Body ${id}`, icon: 'layers' };
}

function entry(id: string): BoardPromptEntry {
  return { id, name: `Prompt ${id}`, icon: 'layers', message: `Body ${id}` };
}

interface HostOptions {
  team?: BoardPromptEntry[];
  /** undefined means the Personal file has no prompts key (the legacy case). */
  local?: BoardPromptEntry[];
  overrides?: Partial<AppConfig> | null;
}

function makeHost(options: HostOptions) {
  const setPrompts = vi.fn();
  const saveProjectOverrides = vi.fn(() => true);
  const host: PromptStoreHost = {
    boardConfigManager: {
      getPromptEntriesForPath: () => ({ team: options.team ?? [], local: options.local }),
      setPrompts,
    },
    configManager: {
      loadProjectOverrides: () => options.overrides ?? null,
      saveProjectOverrides,
    },
    mainWindow: {} as BrowserWindow,
  };
  return { host, setPrompts, saveProjectOverrides };
}

function targetsWritten(setPrompts: ReturnType<typeof vi.fn>): string[] {
  return setPrompts.mock.calls.map((call) => call[1] as string);
}

describe('applyProjectBoardPromptChange', () => {
  beforeEach(() => {
    broadcastMock.mockClear();
  });

  describe('write order', () => {
    it('writes Personal before Team when a prompt moves from Team to Personal', () => {
      const { host, setPrompts } = makeHost({ team: [entry('daily')], local: [] });

      const result = applyProjectBoardPromptChange(host, PROJECT_PATH, { kind: 'update', prompt: prompt('daily'), scope: 'personal' }, englishText);

      expect(result.ok).toBe(true);
      expect(targetsWritten(setPrompts)).toEqual(['local', 'team']);
      expect(setPrompts.mock.calls[0][0]).toEqual([entry('daily')]);
      expect(setPrompts.mock.calls[1][0]).toEqual([]);
    });

    it('writes Team before Personal when a prompt moves from Personal to Team', () => {
      const { host, setPrompts } = makeHost({ team: [], local: [entry('mine')] });

      applyProjectBoardPromptChange(host, PROJECT_PATH, { kind: 'update', prompt: prompt('mine'), scope: 'team' }, englishText);

      expect(targetsWritten(setPrompts)).toEqual(['team', 'local']);
    });

    it('writes only the file that changed, and broadcasts once', () => {
      const { host, setPrompts } = makeHost({ team: [], local: [] });

      applyProjectBoardPromptChange(host, PROJECT_PATH, { kind: 'create', prompt: prompt('new'), scope: 'team' }, englishText);

      expect(targetsWritten(setPrompts)).toEqual(['team']);
      expect(broadcastMock).toHaveBeenCalledTimes(1);
      expect(broadcastMock.mock.calls[0].slice(1)).toEqual([IPC.BOARD_CONFIG_PROMPTS_CHANGED, PROJECT_PATH]);
    });
  });

  describe('a failed second write', () => {
    it('leaves the first file written, rethrows, and clears nothing and tells nobody', () => {
      const overrides = { boardPrompts: { custom: [{ id: 'old', name: 'Old', body: 'Body', icon: 'layers' }] } } as unknown as Partial<AppConfig>;
      // Legacy list plus a Team create: both files are written, Team (it grows) first.
      const { host, setPrompts, saveProjectOverrides } = makeHost({ team: [], local: undefined, overrides });
      setPrompts.mockImplementation((_entries: BoardPromptEntry[], target: string) => {
        if (target === 'local') throw new Error('local file unreadable');
      });

      expect(() => applyProjectBoardPromptChange(host, PROJECT_PATH, { kind: 'create', prompt: prompt('new'), scope: 'team' }, englishText))
        .toThrow('local file unreadable');

      expect(targetsWritten(setPrompts)).toEqual(['team', 'local']);
      expect(saveProjectOverrides).not.toHaveBeenCalled();
      expect(broadcastMock).not.toHaveBeenCalled();
    });

    it('keeps the already-written first file when a Team to Personal move fails on Team', () => {
      const { host, setPrompts } = makeHost({ team: [entry('daily')], local: [] });
      setPrompts.mockImplementation((_entries: BoardPromptEntry[], target: string) => {
        if (target === 'team') throw new Error('team file unreadable');
      });

      expect(() => applyProjectBoardPromptChange(host, PROJECT_PATH, { kind: 'update', prompt: prompt('daily'), scope: 'personal' }, englishText))
        .toThrow('team file unreadable');

      // The prompt is listed twice, never lost: Personal got it before Team failed to drop it.
      expect(setPrompts.mock.calls[0][1]).toBe('local');
      expect(setPrompts.mock.calls[0][0]).toEqual([entry('daily')]);
      expect(broadcastMock).not.toHaveBeenCalled();
    });
  });

  describe('a refused change', () => {
    const overrides = { boardPrompts: { custom: [{ id: 'old', name: 'Old', body: 'Body', icon: 'layers' }] } } as unknown as Partial<AppConfig>;

    it('writes nothing and tells nobody', () => {
      const { host, setPrompts, saveProjectOverrides } = makeHost({ team: [entry('daily')], local: [] });

      const result = applyProjectBoardPromptChange(host, PROJECT_PATH, { kind: 'delete', id: 'missing' }, englishText);

      expect(result).toEqual({ ok: false, reason: 'stale' });
      expect(setPrompts).not.toHaveBeenCalled();
      expect(saveProjectOverrides).not.toHaveBeenCalled();
      expect(broadcastMock).not.toHaveBeenCalled();
    });

    it('moves nothing out of the legacy settings either', () => {
      const { host, setPrompts, saveProjectOverrides } = makeHost({ team: [], local: undefined, overrides });

      const result = applyProjectBoardPromptChange(host, PROJECT_PATH, { kind: 'delete', id: 'missing' }, englishText);

      expect(result.ok).toBe(false);
      expect(setPrompts).not.toHaveBeenCalled();
      expect(saveProjectOverrides).not.toHaveBeenCalled();
      expect(broadcastMock).not.toHaveBeenCalled();
    });
  });

  describe('prompts saved before #1403', () => {
    it('writes the Personal file, then clears boardPrompts from the overrides and keeps the other keys', () => {
      const overrides = {
        boardPrompts: { custom: [{ id: 'old', name: 'Old', body: 'Body', icon: 'layers' }] },
        git: { worktreesEnabled: false },
      } as unknown as Partial<AppConfig>;
      const { host, setPrompts, saveProjectOverrides } = makeHost({ team: [], local: undefined, overrides });

      const result = applyProjectBoardPromptChange(host, PROJECT_PATH, { kind: 'create', prompt: prompt('new'), scope: 'personal' }, englishText);

      expect(result.ok).toBe(true);
      expect(targetsWritten(setPrompts)).toEqual(['local']);
      const written = setPrompts.mock.calls[0][0] as BoardPromptEntry[];
      expect(written.flatMap((item) => ('id' in item ? [item.id] : []))).toEqual(['old', 'new']);

      expect(saveProjectOverrides).toHaveBeenCalledTimes(1);
      expect(saveProjectOverrides).toHaveBeenCalledWith(PROJECT_PATH, { git: { worktreesEnabled: false } });
      expect(saveProjectOverrides.mock.calls[0][1]).not.toHaveProperty('boardPrompts');
      // The clear is after every write, so a failed write leaves the old prompts in place.
      expect(setPrompts.mock.invocationCallOrder[0]).toBeLessThan(saveProjectOverrides.mock.invocationCallOrder[0]);
      expect(broadcastMock).toHaveBeenCalledTimes(1);
    });

    it('writes Personal even when the change only touched Team, since the old prompts must land somewhere', () => {
      const overrides = { boardPrompts: { custom: [{ id: 'old', name: 'Old', body: 'Body', icon: 'layers' }] } } as unknown as Partial<AppConfig>;
      const { host, setPrompts, saveProjectOverrides } = makeHost({ team: [], local: undefined, overrides });

      applyProjectBoardPromptChange(host, PROJECT_PATH, { kind: 'create', prompt: prompt('shared'), scope: 'team' }, englishText);

      expect(targetsWritten(setPrompts).sort()).toEqual(['local', 'team']);
      expect(saveProjectOverrides).toHaveBeenCalledTimes(1);
    });
  });
});
