/**
 * A project's saved prompts, read from and written to its two board files:
 * Team prompts in `kangentic.json`, Personal ones in `kangentic.local.json`
 * (#1403). Settings, the MCP prompt tools and the send path all come through
 * here, so they read the same list and write by the same rules
 * (`applyBoardPromptChange` in `src/shared/board/board-prompts.ts`).
 *
 * Prompts saved before #1403 live in this computer's project settings
 * (`.kangentic/config.json`, `boardPrompts`). While `kangentic.local.json` has
 * no `prompts` key they are read as Personal prompts, and nothing is written on
 * read. The first prompt edit writes them into `kangentic.local.json` and clears
 * the old key.
 *
 * Every write is synchronous on main's thread, so two edits never interleave.
 */

import type { BrowserWindow } from 'electron';
import {
  applyBoardPromptChange,
  normalizeBoardPromptEntries,
  type BoardPromptChange,
  type BoardPromptChangeResult,
  type BoardPromptEntry,
  type BoardPromptFiles,
  type PromptTextResolver,
} from '../../shared/board/board-prompts';
import { legacyLibraryToEntries } from '../../shared/board/board-prompts-legacy';
import { IPC } from '../../shared/ipc-channels';
import type { AppConfig } from '../../shared/types';
import { broadcast } from '../pop-out/window-broadcast';

/** What the store needs from main: the two board files, the old per-machine settings, and the windows to tell. */
export interface PromptStoreHost {
  boardConfigManager: {
    getPromptEntriesForPath(projectPath: string): { team: unknown[]; local: unknown[] | undefined };
    setPrompts(entries: BoardPromptEntry[], target: 'team' | 'local', projectPath: string): void;
  };
  configManager: {
    loadProjectOverrides(projectPath: string): Partial<AppConfig> | null;
    saveProjectOverrides(projectPath: string, overrides: Partial<AppConfig>): boolean;
  };
  mainWindow: BrowserWindow | null;
}

export interface ProjectPromptFiles {
  files: BoardPromptFiles;
  /** The Personal list came from the settings saved before #1403. */
  fromLegacy: boolean;
}

/** Both prompt lists of a project, cleaned. */
export function readProjectPromptFiles(host: PromptStoreHost, projectPath: string): ProjectPromptFiles {
  const raw = host.boardConfigManager.getPromptEntriesForPath(projectPath);
  const team = normalizeBoardPromptEntries(raw.team);
  if (raw.local !== undefined) return { files: { team, local: normalizeBoardPromptEntries(raw.local) }, fromLegacy: false };
  const legacy = legacyLibraryToEntries(host.configManager.loadProjectOverrides(projectPath)?.boardPrompts);
  return { files: { team, local: legacy ?? [] }, fromLegacy: legacy !== null };
}

function sameEntries(left: BoardPromptEntry[], right: BoardPromptEntry[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Tell every window this project's prompts changed. */
export function notifyBoardPromptsChanged(host: PromptStoreHost, projectPath: string): void {
  if (host.mainWindow) broadcast(host.mainWindow, IPC.BOARD_CONFIG_PROMPTS_CHANGED, projectPath);
}

/**
 * Apply one edit and save the files it changed. A refusal writes nothing. A
 * file that cannot be written throws its refusal (`BoardConfigUnreadableError`)
 * to the caller. Of the two files, the one that gains entries is written first,
 * so a failed second write leaves a prompt listed twice rather than lost.
 */
export function applyProjectBoardPromptChange(
  host: PromptStoreHost,
  projectPath: string,
  change: BoardPromptChange,
  text: PromptTextResolver,
): BoardPromptChangeResult {
  const { files, fromLegacy } = readProjectPromptFiles(host, projectPath);
  const result = applyBoardPromptChange(files, change, text);
  if (!result.ok) return result;

  const writes: { target: 'team' | 'local'; entries: BoardPromptEntry[]; growth: number }[] = [];
  if (!sameEntries(files.team, result.files.team)) {
    writes.push({ target: 'team', entries: result.files.team, growth: result.files.team.length - files.team.length });
  }
  // Moving the old prompts here is itself a change to the Personal file.
  if (fromLegacy || !sameEntries(files.local, result.files.local)) {
    writes.push({ target: 'local', entries: result.files.local, growth: result.files.local.length - files.local.length });
  }
  writes.sort((left, right) => right.growth - left.growth);
  for (const write of writes) host.boardConfigManager.setPrompts(write.entries, write.target, projectPath);

  if (fromLegacy) {
    const overrides = host.configManager.loadProjectOverrides(projectPath);
    if (overrides && overrides.boardPrompts !== undefined) {
      const { boardPrompts: _moved, ...rest } = overrides;
      host.configManager.saveProjectOverrides(projectPath, rest);
    }
  }
  if (writes.length > 0) notifyBoardPromptsChanged(host, projectPath);
  return result;
}
