import { useEffect, useMemo, useRef, useState } from 'react';
import { resolveBoardPrompts, type BoardPrompt, type BoardPromptFiles } from '../../shared/board/board-prompts';
import { translateText } from '../i18n/translate';
import { reportRendererFailure } from '../utils/renderer-failure';

/**
 * A project's saved prompts, starters included, in menu order and in the UI
 * language. Every Prompts menu reads them here: the board toolbar, a task's
 * header and kebab, a Command Terminal's menu, and Settings > Prompts.
 *
 * It reads the board files of the project it is given rather than the open
 * board's, because a menu or Settings may belong to another project. It reads
 * again when that project's prompts change (a save in Settings or through an MCP
 * tool) and when a board file changed on disk (a teammate's pulled kangentic.json).
 *
 * `active` is false for a menu that stays mounted while shut (the Prompts
 * buttons): it reads once, then follows changes only while open and reads again
 * as it opens, so a dozen shut menus cost no IPC per write.
 */
export function useProjectBoardPrompts(projectPath: string | null | undefined, active = true): BoardPrompt[] {
  const files = useProjectBoardPromptFiles(projectPath, active);
  return useMemo(() => (files ? resolveBoardPrompts(files, translateText) : []), [files]);
}

/** The raw prompt lists of each board file, as `useProjectBoardPrompts` reads them. Null until read. */
export function useProjectBoardPromptFiles(projectPath: string | null | undefined, active = true): BoardPromptFiles | null {
  // Keyed by the path it was read for, so a changed or cleared path shows no stale list.
  const [read, setRead] = useState<{ path: string; files: BoardPromptFiles } | null>(null);
  // What was last read and for which path. It outlives the effect, so a menu
  // that closes does not read again, and one that reopens on unchanged prompts
  // keeps the list it had.
  const lastReadRef = useRef<{ path: string; serialized: string } | null>(null);

  useEffect(() => {
    if (!projectPath) return;
    let revision = 0;
    const readPrompts = (): void => {
      const requested = ++revision;
      void window.electronAPI.boardConfig.getPrompts(projectPath).then((files) => {
        if (requested !== revision) return;
        // Keep the list's identity unless the prompts themselves changed, so no menu rebuilds.
        const serialized = JSON.stringify(files);
        const lastRead = lastReadRef.current;
        if (lastRead && lastRead.path === projectPath && lastRead.serialized === serialized) return;
        lastReadRef.current = { path: projectPath, serialized };
        setRead({ path: projectPath, files });
      }).catch((error: unknown) => {
        reportRendererFailure('board_prompts', 'read', error);
      });
    };
    const unsubscribers = active
      ? [
        window.electronAPI.boardConfig.onPromptsChanged((changedPath) => {
          if (changedPath === projectPath) readPrompts();
        }),
        // A board file changed on disk; the change names a project id, which is
        // cheap to ignore, so any one re-reads this project's prompts.
        window.electronAPI.boardConfig.onChanged(readPrompts),
        window.electronAPI.boardConfig.onLocalApplied(readPrompts),
      ]
      : [];
    // A shut menu that already read this project has nothing new to learn: it reads again as it opens.
    if (active || lastReadRef.current?.path !== projectPath) readPrompts();
    return () => {
      revision++;
      for (const unsubscribe of unsubscribers) unsubscribe();
    };
  }, [projectPath, active]);

  return read && read.path === projectPath ? read.files : null;
}
