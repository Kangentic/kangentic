import { useEffect, useMemo, useRef, useState } from 'react';
import { resolveBoardPrompts, type BoardPrompt } from '../../shared/board/board-prompts';
import { reportRendererFailure } from '../utils/renderer-failure';

/**
 * A project's saved prompts, built-in included, in menu order. Every Prompts
 * menu reads them here: the board toolbar, a task's header and kebab, and a
 * Command Terminal's menu.
 *
 * It reads the overrides of the project it is given rather than the Settings
 * panel's, because Settings may be editing another board, and reads again on
 * every config change so a save in Settings or through an MCP tool shows at once.
 *
 * `active` is false for a menu that stays mounted while shut (the Prompts
 * buttons): it reads once, then follows config changes only while open and
 * reads again as it opens, so a dozen shut menus cost no IPC per config write.
 */
export function useProjectBoardPrompts(projectPath: string | null | undefined, active = true): BoardPrompt[] {
  // Keyed by the path it was read for, so a changed or cleared path shows no stale list.
  const [read, setRead] = useState<{ path: string; library: unknown } | null>(null);
  // What was last read and for which path. It outlives the effect, so a menu
  // that closes does not read again, and one that reopens on unchanged prompts
  // keeps the list it had.
  const lastReadRef = useRef<{ path: string; serialized: string } | null>(null);

  useEffect(() => {
    if (!projectPath) return;
    let revision = 0;
    const readPrompts = (): void => {
      const requested = ++revision;
      void window.electronAPI.config.getProjectOverridesByPath(projectPath).then((overrides) => {
        if (requested !== revision) return;
        // Every config change fires this, most of them for other keys: keep the
        // list's identity unless the prompts themselves changed, so no menu rebuilds.
        const serialized = JSON.stringify(overrides?.boardPrompts ?? null);
        const lastRead = lastReadRef.current;
        if (lastRead && lastRead.path === projectPath && lastRead.serialized === serialized) return;
        lastReadRef.current = { path: projectPath, serialized };
        setRead({ path: projectPath, library: overrides?.boardPrompts });
      }).catch((error: unknown) => {
        reportRendererFailure('board_prompts', 'read', error);
      });
    };
    const unsubscribe = active ? window.electronAPI.config.onChanged(readPrompts) : undefined;
    // A shut menu that already read this project has nothing new to learn: it reads again as it opens.
    if (active || lastReadRef.current?.path !== projectPath) readPrompts();
    return () => {
      revision++;
      unsubscribe?.();
    };
  }, [projectPath, active]);

  const library = read && read.path === projectPath ? read.library : undefined;
  return useMemo(() => resolveBoardPrompts(library), [library]);
}
